export interface SnapshotEntry {
  readonly tick: number;
  readonly data: Uint8Array;
}

export interface SnapshotManagerConfig {
  intervalTicks: number;
  maxSnapshots: number;
  snapshotCreate?: () => Uint8Array;
  snapshotCreateAsync?: () => Promise<Uint8Array | null>;
}

export class SnapshotManager {
  private readonly config: SnapshotManagerConfig;
  private snapshots: SnapshotEntry[] = [];
  private writeIdx = 0;
  private _count = 0;

  constructor(config: SnapshotManagerConfig) {
    this.config = config;
  }

  get count(): number {
    return this._count;
  }

  get minTick(): number | null {
    if (this._count === 0) return null;
    let min = Infinity;
    for (let i = 0; i < this._count; i++) {
      const t = this.snapshots[i].tick;
      if (t < min) min = t;
    }
    return min;
  }

  get maxTick(): number | null {
    if (this._count === 0) return null;
    let max = -Infinity;
    for (let i = 0; i < this._count; i++) {
      const t = this.snapshots[i].tick;
      if (t > max) max = t;
    }
    return max;
  }

  recordSnapshot(tick: number, data: Uint8Array): void {
    if (this.config.maxSnapshots <= 0) return;
    const entry: SnapshotEntry = { tick, data: data.slice() };
    // Replace existing snapshot for the exact same tick if present.
    for (let i = 0; i < this._count; i++) {
      if (this.snapshots[i].tick === tick) {
        this.snapshots[i] = entry;
        return;
      }
    }
    if (this.snapshots.length < this.config.maxSnapshots) {
      this.snapshots.push(entry);
      this._count = this.snapshots.length;
      this.writeIdx = this._count % this.config.maxSnapshots;
    } else {
      this.snapshots[this.writeIdx] = entry;
      this.writeIdx = (this.writeIdx + 1) % this.config.maxSnapshots;
      this._count = this.config.maxSnapshots;
    }
  }

  onTick(tick: number): void {
    if (
      tick > 0
      && this.config.intervalTicks > 0
      && tick % this.config.intervalTicks === 0
      && this.config.snapshotCreate
    ) {
      this.recordSnapshot(tick, this.config.snapshotCreate());
    }
  }

  async onTickAsync(tick: number): Promise<boolean> {
    if (
      tick <= 0
      || this.config.intervalTicks <= 0
      || tick % this.config.intervalTicks !== 0
    ) {
      return false;
    }
    if (this.config.snapshotCreateAsync) {
      const data = await this.config.snapshotCreateAsync();
      if (!data) return false;
      this.recordSnapshot(tick, data);
      return true;
    }
    if (this.config.snapshotCreate) {
      this.recordSnapshot(tick, this.config.snapshotCreate());
      return true;
    }
    return false;
  }

  findNearest(targetTick: number): SnapshotEntry | null {
    let best: SnapshotEntry | null = null;
    for (let i = 0; i < this._count; i++) {
      const entry = this.snapshots[i];
      if (entry.tick <= targetTick) {
        if (!best || entry.tick > best.tick) {
          best = entry;
        }
      }
    }
    return best;
  }

  getAll(): SnapshotEntry[] {
    return this.snapshots.slice(0, this._count).sort((a, b) => a.tick - b.tick);
  }

  clear(): void {
    this.snapshots = [];
    this.writeIdx = 0;
    this._count = 0;
  }
}
