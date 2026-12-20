// ts/src/game-loop.ts

import type { SystemViews } from './system-views.js';
import type { RenderMode } from './types.js';

export type HookPhase = 'preTick' | 'postTick' | 'frameEnd';
export type HookFn = (dt: number, views?: SystemViews) => void;
export type TickFn = (dt: number) => void;

const DEFAULT_DT = 1 / 60;
const DEFAULT_MAX_DELTA_TIME = 0.1;

export interface GameLoopOptions {
  /** Maximum frame delta time in seconds (clamps tab-switch spikes). Default `0.1`. */
  maxDeltaTime?: number;
  /** Optional callback invoked if a frame callback fires while paused. */
  onPauseFrame?: () => void;
  /** Scheduling mode: `'continuous'` (default) or `'on-demand'`. */
  renderMode?: RenderMode;
}

/**
 * A hook that throws on this many calls in a row is removed: about a second at
 * 60 Hz. A hook left on a destroyed EntityHandle fails on every frame forever;
 * one waiting for something to load recovers, and one success resets its count.
 */
export const MAX_CONSECUTIVE_HOOK_FAILURES = 60;
const HOOK_BUDGET_MS = 2;
const HOOK_BUDGET_WARN_THROTTLE_MS = 5000;

/** One registration of a hook; registering the same function twice makes two. */
interface HookEntry {
  readonly fn: HookFn;
  readonly priority: number;
  readonly seq: number;
  /** Throws in a row; a successful call resets it. */
  failures: number;
  /** Last timestamp (ms) when a >2 ms budget warning was emitted for this hook. */
  lastBudgetWarnMs: number;
}

export class GameLoop {
  private readonly tickFn: TickFn;
  private readonly onError?: (err: unknown) => void;
  private readonly maxDeltaTime: number;
  private readonly onPauseFrame?: () => void;
  private tickFailures = 0;
  /**
   * `null` is a registration removed while its phase was running: the list is
   * compacted when the phase ends, so no index shifts under the iteration.
   */
  private readonly hooks: Record<HookPhase, (HookEntry | null)[]> = {
    preTick: [],
    postTick: [],
    frameEnd: [],
  };
  /** The phase whose hooks are running, if any. */
  private runningPhase: HookPhase | null = null;
  /** Phases holding removed registrations to compact. */
  private readonly needsCompaction: Record<HookPhase, boolean> = {
    preTick: false,
    postTick: false,
    frameEnd: false,
  };
  private readonly needsReorder: Record<HookPhase, boolean> = {
    preTick: false,
    postTick: false,
    frameEnd: false,
  };
  private nextHookSeq = 0;

  private _running = false;
  private _paused = false;
  private _renderMode: RenderMode = 'continuous';
  private frameRequested = false;
  private inFrame = false;
  private rafId = 0;
  private rafIsTimer = false;
  private lastTime = -1;
  private _fps = 0;
  private frameCount = 0;
  private fpsAccum = 0;
  private _frameDt = 0;
  private _frameTimeAvg = 0;
  private _frameTimeMax = 0;
  private dtSum = 0;
  private dtMax = 0;
  private _systemViews: SystemViews | null = null;
  private visibilityAttached = false;

  constructor(
    tickFn: TickFn,
    onErrorOrOptions?: ((err: unknown) => void) | GameLoopOptions,
    options?: GameLoopOptions,
  ) {
    this.tickFn = tickFn;
    let resolvedOptions: GameLoopOptions | undefined;
    if (typeof onErrorOrOptions === 'function') {
      this.onError = onErrorOrOptions;
      resolvedOptions = options;
    } else {
      resolvedOptions = onErrorOrOptions ?? options;
    }
    const maxDt = resolvedOptions?.maxDeltaTime ?? DEFAULT_MAX_DELTA_TIME;
    if (!Number.isFinite(maxDt) || maxDt <= 0) {
      throw new Error(`GameLoop maxDeltaTime must be a finite number > 0, got ${String(maxDt)}`);
    }
    this.maxDeltaTime = maxDt;
    this.onPauseFrame = resolvedOptions?.onPauseFrame;
    this._renderMode = resolvedOptions?.renderMode ?? 'continuous';
  }

  get running(): boolean {
    return this._running;
  }

  get paused(): boolean {
    return this._paused;
  }

  get renderMode(): RenderMode {
    return this._renderMode;
  }

  setRenderMode(mode: RenderMode): void {
    if (this._renderMode === mode) return;
    this._renderMode = mode;
    if (mode === 'continuous' && this._running && !this._paused && this.rafId === 0 && !this.inFrame) {
      this.scheduleNextFrame();
    }
  }

  /** Request a single rendered frame when running in `'on-demand'` mode (coalesced). */
  requestFrame(): void {
    if (!this._running || this._paused) return;
    this.frameRequested = true;
    if (!this.inFrame && this.rafId === 0) {
      this.scheduleNextFrame();
    }
  }

  /** Execute one deterministic step with a custom callback synchronously without scheduling RAF. */
  stepWith(dt: number, fn: () => void): void {
    const safeDt = Number.isFinite(dt) && dt >= 0 ? dt : 0;
    const vPre = this._systemViews ?? undefined;
    this.runHooks('preTick', safeDt, vPre);
    fn();
    const vPost = this._systemViews ?? undefined;
    this.runHooks('postTick', safeDt, vPost);
    this.runHooks('frameEnd', safeDt, vPost);
  }

  /** Execute one deterministic step synchronously without scheduling RAF. */
  stepOnce(dt: number): void {
    const safeDt = Number.isFinite(dt) && dt >= 0 ? dt : 0;
    this.stepWith(safeDt, () => this.tickFn(safeDt));
  }

  get fps(): number {
    return this._fps;
  }

  get frameDt(): number {
    return this._frameDt;
  }

  get frameTimeAvg(): number {
    return this._frameTimeAvg;
  }

  get frameTimeMax(): number {
    return this._frameTimeMax;
  }

  start(): void {
    if (this._running) return;
    this._running = true;
    this._paused = false;
    this.frameRequested = false;
    this.lastTime = -1;
    this.frameCount = 0;
    this.fpsAccum = 0;
    this._fps = 0;
    this._frameDt = 0;
    this._frameTimeAvg = 0;
    this._frameTimeMax = 0;
    this.dtSum = 0;
    this.dtMax = 0;
    this.tickFailures = 0;
    this.attachVisibilityListener();
    this.scheduleNextFrame();
  }

  stop(): void {
    if (!this._running) return;
    this._running = false;
    this._paused = false;
    this.frameRequested = false;
    this.detachVisibilityListener();
    this.cancelScheduledFrame();
  }

  pause(): void {
    if (this._paused) return;
    this._paused = true;
    this.cancelScheduledFrame();
  }

  resume(): void {
    if (!this._paused) return;
    this._paused = false;
    this.lastTime = -1;
    if (this._running && this.rafId === 0) {
      this.scheduleNextFrame();
    }
  }

  private readonly onVisibilityChange = (): void => {
    if (
      typeof document !== 'undefined' &&
      (document.visibilityState === 'hidden' || document.hidden === true)
    ) {
      this.lastTime = -1;
    }
  };

  private attachVisibilityListener(): void {
    if (
      !this.visibilityAttached &&
      typeof document !== 'undefined' &&
      typeof document.addEventListener === 'function'
    ) {
      document.addEventListener('visibilitychange', this.onVisibilityChange);
      this.visibilityAttached = true;
    }
  }

  private detachVisibilityListener(): void {
    if (
      this.visibilityAttached &&
      typeof document !== 'undefined' &&
      typeof document.removeEventListener === 'function'
    ) {
      document.removeEventListener('visibilitychange', this.onVisibilityChange);
      this.visibilityAttached = false;
    }
  }

  private scheduleNextFrame(): void {
    if (typeof requestAnimationFrame === 'function') {
      this.rafIsTimer = false;
      this.rafId = requestAnimationFrame((t) => this.frame(t));
      return;
    }
    this.rafIsTimer = true;
    this.rafId = setTimeout(() => {
      const ts = typeof performance !== 'undefined' ? performance.now() : Date.now();
      this.frame(ts);
    }, 16) as unknown as number;
  }

  private cancelScheduledFrame(): void {
    if (this.rafId !== 0) {
      if (this.rafIsTimer) {
        clearTimeout(this.rafId as unknown as ReturnType<typeof setTimeout>);
      } else if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(this.rafId);
      }
      this.rafId = 0;
      this.rafIsTimer = false;
    }
  }

  setSystemViews(views: SystemViews | null): void {
    this._systemViews = views;
  }

  /** A hook added while its phase is running first runs on the next frame. Lower priority runs earlier. */
  addHook(phase: HookPhase, fn: HookFn, priority = 0): void {
    const safePriority = Number.isFinite(priority) ? priority : 0;
    const entry: HookEntry = {
      fn,
      priority: safePriority,
      seq: this.nextHookSeq++,
      failures: 0,
      lastBudgetWarnMs: -Infinity,
    };
    const arr = this.hooks[phase];
    arr.push(entry);
    if (this.runningPhase === phase) {
      this.needsReorder[phase] = true;
    } else if (arr.length > 1) {
      arr.sort((a, b) => ((a!.priority - b!.priority) || (a!.seq - b!.seq)));
    }
  }

  /** Removes the first registration of `fn`; safe from inside any hook. */
  removeHook(phase: HookPhase, fn: HookFn): void {
    const arr = this.hooks[phase];
    const idx = arr.findIndex((entry) => entry?.fn === fn);
    if (idx === -1) return;
    if (this.runningPhase === phase) {
      arr[idx] = null;
      this.needsCompaction[phase] = true;
    } else {
      arr.splice(idx, 1);
    }
  }

  private frame(now: number): void {
    this.rafId = 0;
    if (!this._running) return;
    if (this._paused) {
      this.onPauseFrame?.();
      return;
    }

    this.inFrame = true;
    this.frameRequested = false;
    try {
      const rawDt = this.lastTime < 0 ? DEFAULT_DT : (now - this.lastTime) / 1000;
      const dt = Math.max(0, Math.min(rawDt, this.maxDeltaTime));
      this.lastTime = now;

      this._frameDt = dt;
      this.dtSum += dt;
      if (dt > this.dtMax) this.dtMax = dt;

      this.frameCount++;
      this.fpsAccum += dt;
      if (this.fpsAccum >= 1.0) {
        this._fps = Math.round(this.frameCount / this.fpsAccum);
        this._frameTimeAvg = this.frameCount > 0 ? this.dtSum / this.frameCount : 0;
        this._frameTimeMax = this.dtMax;
        this.dtSum = 0;
        this.dtMax = 0;
        this.frameCount = 0;
        this.fpsAccum = 0;
      }

      const vPre = this._systemViews ?? undefined;
      this.runHooks('preTick', dt, vPre);
      try {
        this.tickFn(dt);
        this.tickFailures = 0;
      } catch (err) {
        this.tickFailures++;
        if (this.tickFailures === 1) {
          console.error('[Hyperion] tickFn threw:', err);
        }
        this.onError?.(err);
        if (this.tickFailures >= MAX_CONSECUTIVE_HOOK_FAILURES) {
          console.error(
            `[Hyperion] GameLoop stopped after ${this.tickFailures} consecutive tick failures. Last error:`,
            err,
          );
          this.stop();
          return;
        }
      }
      // Re-read: tickFn may update _systemViews with current frame data
      const vPost = this._systemViews ?? undefined;
      this.runHooks('postTick', dt, vPost);
      this.runHooks('frameEnd', dt, vPost);
    } finally {
      this.inFrame = false;
    }

    const shouldContinue = this._renderMode === 'continuous' || this.frameRequested;
    if (this._running && !this._paused && shouldContinue && this.rafId === 0) {
      this.scheduleNextFrame();
    }
  }

  /**
   * Runs one phase's hooks, each in isolation. A hook that throws must not
   * skip the tick, the hooks after it, or the next requestAnimationFrame:
   * before this, one hook left on a destroyed EntityHandle stopped the engine
   * for good, with `running` still true. A throwing hook is reported when it
   * starts failing and removed after MAX_CONSECUTIVE_HOOK_FAILURES in a row.
   */
  private runHooks(phase: HookPhase, dt: number, views: SystemViews | undefined): void {
    const arr = this.hooks[phase];
    const count = arr.length; // hooks added from here on wait for the next frame
    this.runningPhase = phase;
    try {
      for (let i = 0; i < count; i++) {
        const entry = arr[i];
        if (entry === null) continue;
        try {
          const t0 = typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : 0;
          entry.fn(dt, views);
          if (t0 > 0) {
            const now = performance.now();
            const elapsed = now - t0;
            if (elapsed > HOOK_BUDGET_MS && (now - entry.lastBudgetWarnMs) >= HOOK_BUDGET_WARN_THROTTLE_MS) {
              entry.lastBudgetWarnMs = now;
              const name = entry.fn.name ? `"${entry.fn.name}"` : '(anonymous)';
              console.warn(`[Hyperion] ${phase} hook ${name} took ${elapsed.toFixed(2)}ms (>${HOOK_BUDGET_MS}ms budget)`);
            }
          }
          entry.failures = 0;
        } catch (err) {
          entry.failures++;
          const name = entry.fn.name ? `"${entry.fn.name}"` : '(anonymous)';
          if (entry.failures === 1) {
            console.error(`[Hyperion] ${phase} hook ${name} threw:`, err);
          }
          // `arr[i] !== entry`: it removed itself during the call.
          if (entry.failures >= MAX_CONSECUTIVE_HOOK_FAILURES && arr[i] === entry) {
            arr[i] = null;
            this.needsCompaction[phase] = true;
            console.error(
              `[Hyperion] ${phase} hook ${name} removed after ${entry.failures} consecutive failures. Last error:`,
              err,
            );
          }
        }
      }
    } finally {
      this.runningPhase = null;
      if (this.needsCompaction[phase]) {
        this.needsCompaction[phase] = false;
        let kept = 0;
        for (const entry of arr) if (entry !== null) arr[kept++] = entry;
        arr.length = kept;
      }
      if (this.needsReorder[phase]) {
        this.needsReorder[phase] = false;
        arr.sort((a, b) => ((a!.priority - b!.priority) || (a!.seq - b!.seq)));
      }
    }
  }
}
