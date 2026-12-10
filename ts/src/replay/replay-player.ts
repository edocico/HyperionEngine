import type { ResolvedPhysicsConfig } from '../types';
import type { WasmFeatures } from '../wasm-loader';
import type { CommandTape, TapeEntry } from './command-tape';

export interface ReplayCallbacks {
  reset: () => void;
  pushCommands: (data: Uint8Array) => void;
  update: (dt: number) => void;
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

export class ReplayPlayer {
  private readonly tape: CommandTape;
  private readonly callbacks: ReplayCallbacks;
  private readonly options?: ReplayPlayerOptions;

  constructor(tape: CommandTape, callbacks: ReplayCallbacks, options?: ReplayPlayerOptions) {
    this.tape = tape;
    this.callbacks = callbacks;
    this.options = options;
  }

  replayAll(): void {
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

    this.callbacks.reset();

    const { entries } = this.tape;
    if (entries.length === 0) return;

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
        const data = this.serializeBatch(tickEntries);
        this.callbacks.pushCommands(data);
      }

      this.callbacks.update(dt);
    }
  }

  private serializeBatch(entries: TapeEntry[]): Uint8Array {
    let totalSize = 0;
    for (const e of entries) {
      totalSize += 1 + 4 + e.payload.length;
    }

    const buf = new Uint8Array(totalSize);
    const dv = new DataView(buf.buffer);
    let offset = 0;

    for (const e of entries) {
      buf[offset] = e.type;
      offset += 1;
      dv.setUint32(offset, e.entityId, true);
      offset += 4;
      buf.set(e.payload, offset);
      offset += e.payload.length;
    }

    return buf;
  }
}
