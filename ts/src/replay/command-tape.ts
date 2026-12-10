import type { ResolvedPhysicsConfig } from '../types';
import type { WasmFeatures } from '../wasm-loader';

export interface TapeEntry {
  readonly tick: number;
  readonly timestamp: number;
  readonly type: number;
  readonly entityId: number;
  readonly payload: Uint8Array;
}

export interface CommandTape {
  readonly version: 1;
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
      version: 1,
      tickRate: this.tickRate,
      entries,
      ...(this.wasmFeatures ? { wasmFeatures: { ...this.wasmFeatures } } : {}),
      ...(this.physicsConfig ? { physicsConfig: clonePhysicsConfig(this.physicsConfig) } : {}),
    };
  }
}
