/** Generational handle referencing a timer slot inside {@link TimerManager}. */
export interface TimerHandle {
  readonly slot: number;
  readonly gen: number;
}

export interface TimerOptions {
  readonly group?: string;
  /** Repeat count for `every()` (`Infinity` by default). */
  readonly repeat?: number;
}

const FLAG_ACTIVE = 1 << 0;
const FLAG_PAUSED = 1 << 1;
const FLAG_REPEAT = 1 << 2;

/**
 * Zero-allocation SoA pool of pausable one-shot and repeating timers with
 * group pause/resume and per-group/global time scales.
 */
export class TimerManager {
  private cap: number;
  private flags: Uint8Array;
  private gen: Uint32Array;
  private remainArr: Float64Array;
  private intervalArr: Float64Array;
  private repeatsLeft: Float64Array;
  private callbacks: Array<(() => void) | null>;
  private groups: Array<string | null>;
  private freeList: number[] = [];
  private _activeCount = 0;

  private globalPaused = false;
  private globalTimeScale = 1;
  private readonly pausedGroups = new Set<string>();
  private readonly groupTimeScales = new Map<string, number>();

  constructor(initialCapacity = 128) {
    this.cap = Math.max(8, initialCapacity | 0);
    this.flags = new Uint8Array(this.cap);
    this.gen = new Uint32Array(this.cap);
    this.remainArr = new Float64Array(this.cap);
    this.intervalArr = new Float64Array(this.cap);
    this.repeatsLeft = new Float64Array(this.cap);
    this.callbacks = new Array<(() => void) | null>(this.cap).fill(null);
    this.groups = new Array<string | null>(this.cap).fill(null);
    for (let i = this.cap - 1; i >= 0; i--) this.freeList.push(i);
  }

  get activeCount(): number {
    return this._activeCount;
  }

  /** Schedule a one-shot callback after `delaySeconds`. */
  after(delaySeconds: number, callback: () => void, opts: { readonly group?: string } = {}): TimerHandle {
    const slot = this.allocSlot();
    const g = (this.gen[slot] + 1) >>> 0;
    this.gen[slot] = g;
    this.flags[slot] = FLAG_ACTIVE;
    this.remainArr[slot] = Math.max(0, delaySeconds);
    this.intervalArr[slot] = 0;
    this.repeatsLeft[slot] = 0;
    this.callbacks[slot] = callback;
    this.groups[slot] = opts.group ?? null;
    this._activeCount++;
    return { slot, gen: g };
  }

  /** Schedule a repeating callback every `intervalSeconds`. */
  every(intervalSeconds: number, callback: () => void, opts: TimerOptions = {}): TimerHandle {
    const slot = this.allocSlot();
    const g = (this.gen[slot] + 1) >>> 0;
    const interval = Math.max(1e-6, intervalSeconds);
    this.gen[slot] = g;
    this.flags[slot] = FLAG_ACTIVE | FLAG_REPEAT;
    this.remainArr[slot] = interval;
    this.intervalArr[slot] = interval;
    this.repeatsLeft[slot] = opts.repeat ?? Infinity;
    this.callbacks[slot] = callback;
    this.groups[slot] = opts.group ?? null;
    this._activeCount++;
    return { slot, gen: g };
  }

  isActive(h: TimerHandle): boolean {
    if (h.slot < 0 || h.slot >= this.cap) return false;
    return (this.flags[h.slot] & FLAG_ACTIVE) !== 0 && this.gen[h.slot] === h.gen;
  }

  remaining(h: TimerHandle): number {
    return this.isActive(h) ? this.remainArr[h.slot] : 0;
  }

  pause(h?: TimerHandle): void {
    if (!h) {
      this.globalPaused = true;
      return;
    }
    if (this.isActive(h)) this.flags[h.slot] |= FLAG_PAUSED;
  }

  resume(h?: TimerHandle): void {
    if (!h) {
      this.globalPaused = false;
      return;
    }
    if (this.isActive(h)) this.flags[h.slot] &= ~FLAG_PAUSED;
  }

  cancel(h: TimerHandle): boolean {
    if (!this.isActive(h)) return false;
    this.releaseSlot(h.slot);
    return true;
  }

  pauseGroup(group: string): void {
    this.pausedGroups.add(group);
  }

  resumeGroup(group: string): void {
    this.pausedGroups.delete(group);
  }

  setTimeScale(scale: number): void {
    this.globalTimeScale = Math.max(0, scale);
  }

  setGroupTimeScale(group: string, scale: number): void {
    this.groupTimeScales.set(group, Math.max(0, scale));
  }

  cancelGroup(group: string): void {
    for (let i = 0; i < this.cap; i++) {
      if ((this.flags[i] & FLAG_ACTIVE) !== 0 && this.groups[i] === group) {
        this.releaseSlot(i);
      }
    }
  }

  clear(): void {
    for (let i = 0; i < this.cap; i++) {
      if ((this.flags[i] & FLAG_ACTIVE) !== 0) {
        this.releaseSlot(i);
      }
    }
  }

  /** Advance all active timers by `dtSeconds`. Zero heap allocations in the hot loop. */
  update(dtSeconds: number): void {
    if (this.globalPaused || dtSeconds <= 0 || this._activeCount === 0) return;
    const baseDt = dtSeconds * this.globalTimeScale;
    if (baseDt <= 0) return;

    const len = this.cap;
    for (let i = 0; i < len; i++) {
      const f = this.flags[i];
      if ((f & FLAG_ACTIVE) === 0 || (f & FLAG_PAUSED) !== 0) continue;

      const group = this.groups[i];
      let dt = baseDt;
      if (group !== null) {
        if (this.pausedGroups.has(group)) continue;
        const gScale = this.groupTimeScales.get(group);
        if (gScale !== undefined) {
          dt *= gScale;
          if (dt <= 0) continue;
        }
      }

      this.remainArr[i] -= dt;
      if (this.remainArr[i] > 1e-9) continue;

      const cb = this.callbacks[i];
      if ((f & FLAG_REPEAT) === 0) {
        this.releaseSlot(i);
        if (cb) cb();
      } else {
        const expectedGen = this.gen[i];
        const interval = this.intervalArr[i];
        const rem = this.repeatsLeft[i];
        this.remainArr[i] += interval;
        if (Number.isFinite(rem)) {
          if (rem <= 1) {
            this.releaseSlot(i);
          } else {
            this.repeatsLeft[i] = rem - 1;
          }
        }
        if (cb) cb();
        // Guard against re-entrant cancel during callback
        if ((this.flags[i] & FLAG_ACTIVE) !== 0 && this.gen[i] === expectedGen && this.remainArr[i] < 0) {
          this.remainArr[i] = interval;
        }
      }
    }
  }

  private allocSlot(): number {
    if (this.freeList.length === 0) {
      const oldCap = this.cap;
      const newCap = oldCap * 2;
      const nextFlags = new Uint8Array(newCap);
      nextFlags.set(this.flags);
      this.flags = nextFlags;
      const nextGen = new Uint32Array(newCap);
      nextGen.set(this.gen);
      this.gen = nextGen;
      const nextRem = new Float64Array(newCap);
      nextRem.set(this.remainArr);
      this.remainArr = nextRem;
      const nextInt = new Float64Array(newCap);
      nextInt.set(this.intervalArr);
      this.intervalArr = nextInt;
      const nextRep = new Float64Array(newCap);
      nextRep.set(this.repeatsLeft);
      this.repeatsLeft = nextRep;
      this.callbacks.length = newCap;
      this.groups.length = newCap;
      for (let i = newCap - 1; i >= oldCap; i--) {
        this.callbacks[i] = null;
        this.groups[i] = null;
        this.freeList.push(i);
      }
      this.cap = newCap;
    }
    return this.freeList.pop()!;
  }

  private releaseSlot(slot: number): void {
    this.flags[slot] = 0;
    this.callbacks[slot] = null;
    this.groups[slot] = null;
    this.freeList.push(slot);
    this._activeCount--;
  }
}
