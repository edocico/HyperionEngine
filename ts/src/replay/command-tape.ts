import type { ResolvedPhysicsConfig } from '../types';
import type { WasmFeatures } from '../wasm-loader';

export interface TapeEntry {
  readonly tick: number;
  readonly timestamp: number;
  readonly type: number;
  readonly entityId: number;
  readonly payload: Uint8Array;
  readonly flags?: number;
}

export interface CommandTape {
  readonly version: 1 | 2;
  readonly tickRate: number;
  readonly entries: TapeEntry[];
  readonly wasmFeatures?: WasmFeatures;
  readonly physicsConfig?: ResolvedPhysicsConfig;
}

export interface CommandTapeRecorderConfig {
  maxEntries?: number;
  tickRate?: number;
  wasmFeatures?: WasmFeatures;
  physicsConfig?: ResolvedPhysicsConfig;
}

function clonePhysicsConfig(cfg: ResolvedPhysicsConfig): ResolvedPhysicsConfig {
  return {
    unitsPerMeter: cfg.unitsPerMeter,
    gravity: { x: cfg.gravity.x, y: cfg.gravity.y },
  };
}

export class CommandTapeRecorder {
  private buffer: (TapeEntry | undefined)[];
  private readonly maxEntries: number;
  private readonly tickRate: number;
  private readonly wasmFeatures?: WasmFeatures;
  private readonly physicsConfig?: ResolvedPhysicsConfig;
  private writeIdx = 0;
  private count = 0;

  constructor(config: CommandTapeRecorderConfig = {}) {
    this.maxEntries = config.maxEntries ?? 1_000_000;
    this.tickRate = config.tickRate ?? 1 / 60;
    if (config.wasmFeatures) {
      this.wasmFeatures = { ...config.wasmFeatures };
    }
    if (config.physicsConfig) {
      this.physicsConfig = clonePhysicsConfig(config.physicsConfig);
    }
    this.buffer = new Array(this.maxEntries);
  }

  get entryCount(): number {
    return this.count;
  }

  record(entry: TapeEntry): void {
    this.buffer[this.writeIdx] = entry;
    this.writeIdx = (this.writeIdx + 1) % this.maxEntries;
    if (this.count < this.maxEntries) this.count++;
  }

  clear(): void {
    this.writeIdx = 0;
    this.count = 0;
  }

  stop(): CommandTape {
    const start = this.count < this.maxEntries ? 0 : this.writeIdx;
    const entries: TapeEntry[] = [];
    for (let i = 0; i < this.count; i++) {
      entries.push(this.buffer[(start + i) % this.maxEntries]!);
    }
    return {
      version: 2,
      tickRate: this.tickRate,
      entries,
      ...(this.wasmFeatures ? { wasmFeatures: { ...this.wasmFeatures } } : {}),
      ...(this.physicsConfig ? { physicsConfig: clonePhysicsConfig(this.physicsConfig) } : {}),
    };
  }
}

/**
 * Deserialize a recorded `CommandTape` from a JSON string or parsed object,
 * accepting both `version: 2` and legacy `version: 1` tapes cleanly.
 */
export function deserializeCommandTape(raw: string | unknown): CommandTape {
  const obj = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Record<string, unknown> | null;
  if (!obj || typeof obj !== 'object') {
    throw new Error('Invalid CommandTape: expected an object');
  }
  const version = obj.version;
  if (version !== 1 && version !== 2) {
    throw new Error(`Unsupported CommandTape version: ${String(version)}`);
  }
  if (typeof obj.tickRate !== 'number' || !Number.isFinite(obj.tickRate) || obj.tickRate <= 0) {
    throw new Error('Invalid CommandTape tickRate');
  }
  if (!Array.isArray(obj.entries)) {
    throw new Error('Invalid CommandTape entries array');
  }

  const entries: TapeEntry[] = obj.entries.map((item: unknown) => {
    const rec = item as Record<string, unknown>;
    const rawPayload = rec.payload;
    let payload: Uint8Array;
    if (rawPayload instanceof Uint8Array) {
      payload = new Uint8Array(rawPayload);
    } else if (Array.isArray(rawPayload)) {
      payload = Uint8Array.from(rawPayload as number[]);
    } else if (rawPayload && typeof rawPayload === 'object') {
      const values = Object.values(rawPayload as Record<string, number>);
      payload = Uint8Array.from(values);
    } else {
      payload = new Uint8Array(0);
    }
    return {
      tick: Number(rec.tick),
      timestamp: Number(rec.timestamp),
      type: Number(rec.type),
      entityId: Number(rec.entityId) >>> 0,
      payload,
      ...(typeof rec.flags === 'number' && rec.flags !== 0 ? { flags: rec.flags & 0xFF } : {}),
    };
  });

  const result: {
    version: 1 | 2;
    tickRate: number;
    entries: TapeEntry[];
    wasmFeatures?: WasmFeatures;
    physicsConfig?: ResolvedPhysicsConfig;
  } = {
    version,
    tickRate: obj.tickRate,
    entries,
  };
  if (obj.wasmFeatures && typeof obj.wasmFeatures === 'object') {
    result.wasmFeatures = { ...(obj.wasmFeatures as WasmFeatures) };
  }
  if (obj.physicsConfig && typeof obj.physicsConfig === 'object') {
    result.physicsConfig = clonePhysicsConfig(obj.physicsConfig as ResolvedPhysicsConfig);
  }
  return result;
}
