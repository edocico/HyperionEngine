import { resolveEasing, type EasingFn, type EasingName } from './easing';

/** Generational handle referencing a slot inside {@link TweenManager}. */
export interface TweenHandle {
  readonly slot: number;
  readonly gen: number;
}

export type TweenEntityProp = 'x' | 'y' | 'rotation' | 'scaleX' | 'scaleY' | 'alpha';

export interface TweenEntityLike {
  position(): [number, number, number];
  position(x: number, y: number, z?: number): unknown;
  rotation(): number | readonly [number, number, number, number];
  rotation(rad: number): unknown;
  scale(): [number, number, number];
  scale(sx: number, sy: number, sz?: number): unknown;
  alpha(): number;
  alpha(a: number): unknown;
}

export interface TweenOptions {
  readonly from: number;
  readonly to: number;
  readonly duration: number;
  readonly delay?: number;
  readonly easing?: EasingName | EasingFn;
  readonly yoyo?: boolean;
  readonly repeat?: number;
  readonly group?: string;
  readonly onUpdate: (value: number, t: number) => void;
  readonly onComplete?: () => void;
}

export interface TweenEntityOptions {
  readonly from?: number;
  readonly delay?: number;
  readonly easing?: EasingName | EasingFn;
  readonly yoyo?: boolean;
  readonly repeat?: number;
  readonly group?: string;
  readonly onComplete?: () => void;
}

const FLAG_ACTIVE = 1 << 0;
const FLAG_PAUSED = 1 << 1;
const FLAG_YOYO = 1 << 2;
const FLAG_REVERSED = 1 << 3;

/**
 * Zero-allocation Structure-of-Arrays pooled tween manager.
 *
 * Pre-allocates flat typed arrays for slot state; `update(dt)` performs zero
 * heap allocations per tick and guards against stale handles via generations.
 */
export class TweenManager {
  private cap: number;
  private flags: Uint8Array;
  private gen: Uint32Array;
  private fromArr: Float64Array;
  private toArr: Float64Array;
  private elapsed: Float64Array;
  private duration: Float64Array;
  private delayLeft: Float64Array;
  private repeatsLeft: Float64Array;
  private easings: Array<EasingFn | null>;
  private updates: Array<((value: number, t: number) => void) | null>;
  private completes: Array<(() => void) | null>;
  private groups: Array<string | null>;
  private freeList: number[] = [];
  private _activeCount = 0;

  private globalPaused = false;
  private globalTimeScale = 1;
  private readonly pausedGroups = new Set<string>();
  private readonly groupTimeScales = new Map<string, number>();

  constructor(initialCapacity = 256) {
    this.cap = Math.max(8, initialCapacity | 0);
    this.flags = new Uint8Array(this.cap);
    this.gen = new Uint32Array(this.cap);
    this.fromArr = new Float64Array(this.cap);
    this.toArr = new Float64Array(this.cap);
    this.elapsed = new Float64Array(this.cap);
    this.duration = new Float64Array(this.cap);
    this.delayLeft = new Float64Array(this.cap);
    this.repeatsLeft = new Float64Array(this.cap);
    this.easings = new Array<EasingFn | null>(this.cap).fill(null);
    this.updates = new Array<((value: number, t: number) => void) | null>(this.cap).fill(null);
    this.completes = new Array<(() => void) | null>(this.cap).fill(null);
    this.groups = new Array<string | null>(this.cap).fill(null);
    for (let i = this.cap - 1; i >= 0; i--) this.freeList.push(i);
  }

  get activeCount(): number {
    return this._activeCount;
  }

  to(opts: TweenOptions): TweenHandle {
    const slot = this.allocSlot();
    const g = (this.gen[slot] + 1) >>> 0;
    this.gen[slot] = g;
    this.flags[slot] = FLAG_ACTIVE | (opts.yoyo ? FLAG_YOYO : 0);
    this.fromArr[slot] = opts.from;
    this.toArr[slot] = opts.to;
    this.elapsed[slot] = 0;
    this.duration[slot] = Math.max(1e-6, opts.duration);
    this.delayLeft[slot] = Math.max(0, opts.delay ?? 0);
    this.repeatsLeft[slot] = opts.repeat ?? 0;
    this.easings[slot] = resolveEasing(opts.easing);
    this.updates[slot] = opts.onUpdate;
    this.completes[slot] = opts.onComplete ?? null;
    this.groups[slot] = opts.group ?? null;
    this._activeCount++;
    return { slot, gen: g };
  }

  fromTo(
    from: number,
    to: number,
    duration: number,
    onUpdate: (value: number, t: number) => void,
    opts: Omit<TweenOptions, 'from' | 'to' | 'duration' | 'onUpdate'> = {},
  ): TweenHandle {
    return this.to({ ...opts, from, to, duration, onUpdate });
  }

  toEntity(
    entity: TweenEntityLike,
    prop: TweenEntityProp,
    target: number,
    duration: number,
    opts: TweenEntityOptions = {},
  ): TweenHandle {
    let start = opts.from;
    if (start === undefined) {
      if (prop === 'x') start = entity.position()[0];
      else if (prop === 'y') start = entity.position()[1];
      else if (prop === 'rotation') {
        const cur = entity.rotation();
        start = typeof cur === 'number' ? cur : Math.atan2(2 * (cur[3] * cur[2] + cur[0] * cur[1]), 1 - 2 * (cur[1] * cur[1] + cur[2] * cur[2]));
      }
      else if (prop === 'scaleX') start = entity.scale()[0];
      else if (prop === 'scaleY') start = entity.scale()[1];
      else start = entity.alpha();
    }

    const onUpdate = (v: number): void => {
      if (prop === 'x') {
        const [, y] = entity.position();
        entity.position(v, y);
      } else if (prop === 'y') {
        const [x] = entity.position();
        entity.position(x, v);
      } else if (prop === 'rotation') {
        entity.rotation(v);
      } else if (prop === 'scaleX') {
        const [, sy] = entity.scale();
        entity.scale(v, sy);
      } else if (prop === 'scaleY') {
        const [sx] = entity.scale();
        entity.scale(sx, v);
      } else {
        entity.alpha(v);
      }
    };

    return this.to({
      from: start,
      to: target,
      duration,
      delay: opts.delay,
      easing: opts.easing,
      yoyo: opts.yoyo,
      repeat: opts.repeat,
      group: opts.group,
      onUpdate,
      onComplete: opts.onComplete,
    });
  }

  /** Run a list of tween factories sequentially, chaining via completion hooks. */
  sequence(steps: ReadonlyArray<() => TweenHandle>, onAllComplete?: () => void): void {
    let idx = 0;
    const runNext = (): void => {
      if (idx >= steps.length) {
        onAllComplete?.();
        return;
      }
      const handle = steps[idx++]();
      if (!this.isActive(handle)) {
        runNext();
        return;
      }
      const prevComplete = this.completes[handle.slot];
      this.completes[handle.slot] = () => {
        prevComplete?.();
        runNext();
      };
    };
    runNext();
  }

  /** Run a list of tween factories in parallel and invoke `onAllComplete` when the last finishes. */
  parallel(steps: ReadonlyArray<() => TweenHandle>, onAllComplete?: () => void): TweenHandle[] {
    if (steps.length === 0) {
      onAllComplete?.();
      return [];
    }
    let remaining = steps.length;
    const handles: TweenHandle[] = [];
    for (let i = 0; i < steps.length; i++) {
      const h = steps[i]();
      handles.push(h);
      if (!this.isActive(h)) {
        remaining--;
        continue;
      }
      const prev = this.completes[h.slot];
      this.completes[h.slot] = () => {
        prev?.();
        remaining--;
        if (remaining === 0) onAllComplete?.();
      };
    }
    if (remaining === 0) onAllComplete?.();
    return handles;
  }

  isActive(h: TweenHandle): boolean {
    if (h.slot < 0 || h.slot >= this.cap) return false;
    return (this.flags[h.slot] & FLAG_ACTIVE) !== 0 && this.gen[h.slot] === h.gen;
  }

  pause(h?: TweenHandle): void {
    if (!h) {
      this.globalPaused = true;
      return;
    }
    if (this.isActive(h)) this.flags[h.slot] |= FLAG_PAUSED;
  }

  resume(h?: TweenHandle): void {
    if (!h) {
      this.globalPaused = false;
      return;
    }
    if (this.isActive(h)) this.flags[h.slot] &= ~FLAG_PAUSED;
  }

  cancel(h: TweenHandle): boolean {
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

  /** Advance all active tweens by `dtSeconds`. Zero heap allocations in the hot loop. */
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

      if (this.delayLeft[i] > 0) {
        if (dt <= this.delayLeft[i]) {
          this.delayLeft[i] -= dt;
          continue;
        }
        dt -= this.delayLeft[i];
        this.delayLeft[i] = 0;
      }

      const dur = this.duration[i];
      let e = this.elapsed[i] + dt;
      let done = false;
      let reversed = (f & FLAG_REVERSED) !== 0;
      const isYoyo = (f & FLAG_YOYO) !== 0;

      if (e >= dur) {
        const rem = this.repeatsLeft[i];
        if (rem > 0) {
          this.repeatsLeft[i] = Number.isFinite(rem) ? rem - 1 : rem;
          e = e % dur;
          if (isYoyo) {
            reversed = !reversed;
            if (reversed) this.flags[i] |= FLAG_REVERSED;
            else this.flags[i] &= ~FLAG_REVERSED;
          }
        } else {
          e = dur;
          done = true;
        }
      }

      this.elapsed[i] = e;
      const rawT = e / dur;
      const evalT = reversed ? 1 - rawT : rawT;
      const easeFn = this.easings[i]!;
      const easedT = easeFn(evalT);
      const val = this.fromArr[i] + (this.toArr[i] - this.fromArr[i]) * easedT;
      const upd = this.updates[i];
      if (upd) upd(val, evalT);

      if (done && (this.flags[i] & FLAG_ACTIVE) !== 0) {
        const doneCb = this.completes[i];
        this.releaseSlot(i);
        if (doneCb) doneCb();
      }
    }
  }

  private allocSlot(): number {
    if (this.freeList.length === 0) {
      this.grow();
    }
    return this.freeList.pop()!;
  }

  private releaseSlot(slot: number): void {
    this.flags[slot] = 0;
    this.easings[slot] = null;
    this.updates[slot] = null;
    this.completes[slot] = null;
    this.groups[slot] = null;
    this.freeList.push(slot);
    this._activeCount--;
  }

  private grow(): void {
    const oldCap = this.cap;
    const newCap = oldCap * 2;
    const growTyped = <T extends Uint8Array | Uint32Array | Float64Array>(arr: T, Ctor: new (n: number) => T): T => {
      const next = new Ctor(newCap);
      next.set(arr);
      return next;
    };
    this.flags = growTyped(this.flags, Uint8Array);
    this.gen = growTyped(this.gen, Uint32Array);
    this.fromArr = growTyped(this.fromArr, Float64Array);
    this.toArr = growTyped(this.toArr, Float64Array);
    this.elapsed = growTyped(this.elapsed, Float64Array);
    this.duration = growTyped(this.duration, Float64Array);
    this.delayLeft = growTyped(this.delayLeft, Float64Array);
    this.repeatsLeft = growTyped(this.repeatsLeft, Float64Array);
    this.easings.length = newCap;
    this.updates.length = newCap;
    this.completes.length = newCap;
    this.groups.length = newCap;
    for (let i = newCap - 1; i >= oldCap; i--) {
      this.easings[i] = null;
      this.updates[i] = null;
      this.completes[i] = null;
      this.groups[i] = null;
      this.freeList.push(i);
    }
    this.cap = newCap;
  }
}
