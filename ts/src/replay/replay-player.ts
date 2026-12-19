import { alignedMessageSize, CMD_HEADER_SIZE } from '../protocol.generated';
import type { ResolvedPhysicsConfig } from '../types';
import type { WasmFeatures } from '../wasm-loader';
import type { CommandTape, TapeEntry } from './command-tape';
import type { SnapshotManager } from './snapshot-manager';

export interface ReplayCallbacks {
  reset: () => void | Promise<void>;
  restoreSnapshot?: (data: Uint8Array) => void | Promise<void>;
  pushCommands: (data: Uint8Array) => void | Promise<void>;
  update: (dt: number) => void | Promise<void>;
}

export interface TapeMismatch {
  readonly field: string;
  readonly recorded: unknown;
  readonly current: unknown;
}

export interface ReplayPlayerOptions {
  wasmFeatures?: WasmFeatures;
  physicsConfig?: ResolvedPhysicsConfig;
  onMismatch?: (mismatches: TapeMismatch[]) => void;
}

/**
 * Compare optional runtime metadata stamped onto `tape` against the target engine configuration.
 * Legacy tapes without stamps return no mismatches.
 */
export function checkTapeCompatibility(
  tape: CommandTape,
  target: { wasmFeatures?: WasmFeatures; physicsConfig?: ResolvedPhysicsConfig },
): TapeMismatch[] {
  const mismatches: TapeMismatch[] = [];
  if (tape.wasmFeatures && target.wasmFeatures) {
    for (const flag of ['physics2d', 'devTools', 'physicsDebug'] as const) {
      if (tape.wasmFeatures[flag] !== target.wasmFeatures[flag]) {
        mismatches.push({
          field: `wasmFeatures.${flag}`,
          recorded: tape.wasmFeatures[flag],
          current: target.wasmFeatures[flag],
        });
      }
    }
  }
  if (tape.physicsConfig && target.physicsConfig) {
    if (tape.physicsConfig.unitsPerMeter !== target.physicsConfig.unitsPerMeter) {
      mismatches.push({
        field: 'physicsConfig.unitsPerMeter',
        recorded: tape.physicsConfig.unitsPerMeter,
        current: target.physicsConfig.unitsPerMeter,
      });
    }
    if (tape.physicsConfig.gravity.x !== target.physicsConfig.gravity.x) {
      mismatches.push({
        field: 'physicsConfig.gravity.x',
        recorded: tape.physicsConfig.gravity.x,
        current: target.physicsConfig.gravity.x,
      });
    }
    if (tape.physicsConfig.gravity.y !== target.physicsConfig.gravity.y) {
      mismatches.push({
        field: 'physicsConfig.gravity.y',
        recorded: tape.physicsConfig.gravity.y,
        current: target.physicsConfig.gravity.y,
      });
    }
  }
  return mismatches;
}

/**
 * Serialize a list of `TapeEntry` records into aligned Binary Protocol v2 bytes.
 */
export function serializeTapeBatch(entries: readonly TapeEntry[]): Uint8Array {
  let totalSize = 0;
  for (const e of entries) {
    totalSize += alignedMessageSize(e.payload.length);
  }

  const buf = new Uint8Array(totalSize);
  const dv = new DataView(buf.buffer);
  let offset = 0;

  for (const e of entries) {
    const payloadLen = e.payload.length;
    const msgSize = alignedMessageSize(payloadLen);
    buf[offset] = e.type & 0xFF;
    buf[offset + 1] = (e.flags ?? 0) & 0xFF;
    dv.setUint16(offset + 2, payloadLen, true);
    dv.setUint32(offset + 4, e.entityId >>> 0, true);
    if (payloadLen > 0) {
      buf.set(e.payload, offset + CMD_HEADER_SIZE);
    }
    offset += msgSize;
  }

  return buf;
}

export class ReplayPlayer {
  private readonly tape: CommandTape;
  private readonly callbacks: ReplayCallbacks;
  private readonly options?: ReplayPlayerOptions;
  private readonly entriesByTick = new Map<number, TapeEntry[]>();
  private readonly _startTick: number;
  private readonly _endTick: number;
  private _currentTick: number;

  constructor(tape: CommandTape, callbacks: ReplayCallbacks, options?: ReplayPlayerOptions) {
    this.tape = tape;
    this.callbacks = callbacks;
    this.options = options;

    let minEntryTick = Infinity;
    let maxEntryTick = -Infinity;
    for (const e of tape.entries) {
      let bucket = this.entriesByTick.get(e.tick);
      if (!bucket) {
        bucket = [];
        this.entriesByTick.set(e.tick, bucket);
      }
      bucket.push(e);
      if (e.tick < minEntryTick) minEntryTick = e.tick;
      if (e.tick > maxEntryTick) maxEntryTick = e.tick;
    }

    this._startTick = tape.startTick ?? (minEntryTick < Infinity ? minEntryTick : 0);
    this._endTick = maxEntryTick > -Infinity ? Math.max(this._startTick, maxEntryTick) : this._startTick;
    this._currentTick = this._startTick;
  }

  get currentTick(): number {
    return this._currentTick;
  }

  get startTick(): number {
    return this._startTick;
  }

  get endTick(): number {
    return this._endTick;
  }

  private checkMetadata(): void {
    if (this.options && (this.options.wasmFeatures || this.options.physicsConfig)) {
      const mismatches = checkTapeCompatibility(this.tape, this.options);
      if (mismatches.length > 0) {
        if (this.options.onMismatch) {
          this.options.onMismatch(mismatches);
        } else {
          const summary = mismatches
            .map((m) => `${m.field} (recorded=${String(m.recorded)}, current=${String(m.current)})`)
            .join('; ');
          console.warn(`[Hyperion] CommandTape runtime mismatch: ${summary}`);
        }
      }
    }
  }

  /** Legacy synchronous replay from tick 0 through the last recorded tick. */
  replayAll(): void {
    this.checkMetadata();
    void this.callbacks.reset();

    const { entries } = this.tape;
    if (entries.length === 0) {
      this._currentTick = this._startTick;
      return;
    }

    const dt = this.tape.tickRate;
    const maxTick = entries[entries.length - 1].tick;

    let entryIdx = 0;

    for (let tick = 0; tick <= maxTick; tick++) {
      const tickEntries: TapeEntry[] = [];
      while (entryIdx < entries.length && entries[entryIdx].tick === tick) {
        tickEntries.push(entries[entryIdx]);
        entryIdx++;
      }

      if (tickEntries.length > 0) {
        const data = serializeTapeBatch(tickEntries);
        void this.callbacks.pushCommands(data);
      }

      void this.callbacks.update(dt);
      this._currentTick = tick;
    }
  }

  /**
   * Restore from the nearest checkpoint `<= targetTick` (or `tape.initialSnapshot`,
   * or `reset()`), then simulate forward cleanly through `targetTick`.
   */
  async seek(targetTick: number, snapshotManager?: SnapshotManager): Promise<number> {
    this.checkMetadata();
    const clampedTarget = Math.max(this._startTick, Math.floor(targetTick));
    const dt = this.tape.tickRate;

    const nearest = snapshotManager?.findNearest(clampedTarget) ?? null;
    let simTick: number;
    let includeCurrentTickCommands = true;

    if (nearest && this.callbacks.restoreSnapshot && nearest.tick >= this._startTick) {
      await this.callbacks.restoreSnapshot(nearest.data);
      simTick = nearest.tick + 1;
      // Snapshot at `nearest.tick` already holds the post-tick state.
      if (nearest.tick === clampedTarget) {
        this._currentTick = clampedTarget;
        return this._currentTick;
      }
      includeCurrentTickCommands = true;
    } else if (this.tape.initialSnapshot && this.callbacks.restoreSnapshot) {
      await this.callbacks.restoreSnapshot(this.tape.initialSnapshot);
      simTick = this._startTick;
    } else {
      await this.callbacks.reset();
      simTick = 0;
    }

    for (let tick = simTick; tick <= clampedTarget; tick++) {
      if (includeCurrentTickCommands) {
        const batch = this.entriesByTick.get(tick);
        if (batch && batch.length > 0) {
          await this.callbacks.pushCommands(serializeTapeBatch(batch));
        }
      }
      await this.callbacks.update(dt);
      this._currentTick = tick;
      if (snapshotManager) {
        await snapshotManager.onTickAsync(tick);
      }
    }

    return this._currentTick;
  }

  /** Replay from `fromTick` through `toTick` (defaults to `endTick`). */
  async replayFromTick(
    fromTick: number,
    toTick: number = this._endTick,
    snapshotManager?: SnapshotManager,
  ): Promise<number> {
    const start = Math.max(this._startTick, Math.floor(fromTick));
    const end = Math.max(start, Math.floor(toTick));
    await this.seek(start, snapshotManager);
    if (end > start) {
      await this.stepForward(end - start, snapshotManager);
    }
    return this._currentTick;
  }

  /** Advance playback by `steps` ticks from the current tick. */
  async stepForward(steps = 1, snapshotManager?: SnapshotManager): Promise<number> {
    const count = Math.max(0, Math.floor(steps));
    if (count === 0) return this._currentTick;
    const dt = this.tape.tickRate;
    for (let i = 0; i < count; i++) {
      const nextTick = this._currentTick + 1;
      const batch = this.entriesByTick.get(nextTick);
      if (batch && batch.length > 0) {
        await this.callbacks.pushCommands(serializeTapeBatch(batch));
      }
      await this.callbacks.update(dt);
      this._currentTick = nextTick;
      if (snapshotManager) {
        await snapshotManager.onTickAsync(nextTick);
      }
    }
    return this._currentTick;
  }

  /** Rewind playback by `steps` ticks (clamped to `startTick`). */
  async stepBackward(steps = 1, snapshotManager?: SnapshotManager): Promise<number> {
    const count = Math.max(0, Math.floor(steps));
    if (count === 0) return this._currentTick;
    const target = Math.max(this._startTick, this._currentTick - count);
    return this.seek(target, snapshotManager);
  }
}
