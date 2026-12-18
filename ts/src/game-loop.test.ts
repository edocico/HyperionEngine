// ts/src/game-loop.test.ts
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { GameLoop, MAX_CONSECUTIVE_HOOK_FAILURES } from './game-loop.js';
import type { SystemViews } from './system-views.js';

describe('GameLoop', () => {
  let rafCallbacks: ((time: number) => void)[];
  let originalRAF: typeof globalThis.requestAnimationFrame;
  let originalCAF: typeof globalThis.cancelAnimationFrame;

  beforeEach(() => {
    rafCallbacks = [];
    originalRAF = globalThis.requestAnimationFrame;
    originalCAF = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = vi.fn((cb) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    }) as unknown as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = vi.fn();
  });

  afterEach(() => {
    globalThis.requestAnimationFrame = originalRAF;
    globalThis.cancelAnimationFrame = originalCAF;
  });

  it('starts and runs tick callback', () => {
    const tickFn = vi.fn();
    const loop = new GameLoop(tickFn);
    loop.start();
    expect(loop.running).toBe(true);
    // Simulate one frame
    rafCallbacks[0](16.67);
    expect(tickFn).toHaveBeenCalled();
  });

  it('stop cancels the loop', () => {
    const loop = new GameLoop(vi.fn());
    loop.start();
    loop.stop();
    expect(loop.running).toBe(false);
  });

  it('pause/resume', () => {
    const tickFn = vi.fn();
    const loop = new GameLoop(tickFn);
    loop.start();
    loop.pause();
    expect(loop.paused).toBe(true);
    // Simulate a queued frame callback arriving while paused — tick should not be called
    rafCallbacks[0](16.67);
    expect(tickFn).not.toHaveBeenCalled();
    loop.resume();
    expect(loop.paused).toBe(false);
  });

  it('calls preTick/postTick/frameEnd hooks in order', () => {
    const order: string[] = [];
    const tickFn = vi.fn(() => order.push('tick'));
    const loop = new GameLoop(tickFn);
    loop.addHook('preTick', () => order.push('pre'));
    loop.addHook('postTick', () => order.push('post'));
    loop.addHook('frameEnd', () => order.push('end'));
    loop.start();
    rafCallbacks[0](16.67);
    expect(order).toEqual(['pre', 'tick', 'post', 'end']);
  });

  it('removeHook removes a hook', () => {
    const called: string[] = [];
    const hook = () => called.push('pre');
    const loop = new GameLoop(vi.fn());
    loop.addHook('preTick', hook);
    loop.removeHook('preTick', hook);
    loop.start();
    rafCallbacks[0](16.67);
    expect(called).toEqual([]);
  });

  it('tracks fps', () => {
    const loop = new GameLoop(vi.fn());
    loop.start();
    // Simulate 60 frames at ~16.67ms
    let t = 0;
    for (let i = 0; i < 61; i++) {
      t += 16.67;
      if (rafCallbacks.length > 0) {
        const cb = rafCallbacks.shift()!;
        cb(t);
      }
    }
    expect(loop.fps).toBeGreaterThan(0);
  });

  describe('frame time tracking', () => {
    it('frameDt starts at 0', () => {
      const loop = new GameLoop(vi.fn());
      expect(loop.frameDt).toBe(0);
    });

    it('frameTimeAvg and frameTimeMax start at 0', () => {
      const loop = new GameLoop(vi.fn());
      expect(loop.frameTimeAvg).toBe(0);
      expect(loop.frameTimeMax).toBe(0);
    });
  });

  describe('SystemViews passing', () => {
    const makeViews = (): SystemViews => ({
      entityCount: 1,
      transforms: new Float32Array(16),
      bounds: new Float32Array(4),
      texIndices: new Uint32Array(1),
      renderMeta: new Uint32Array(2),
      primParams: new Float32Array(8),
      entityIds: new Uint32Array(1),
      slotOf: () => -1,
    });

    it('passes SystemViews as second argument to all hook phases', () => {
      const views = makeViews();
      const receivedPre: (SystemViews | undefined)[] = [];
      const receivedPost: (SystemViews | undefined)[] = [];
      const receivedEnd: (SystemViews | undefined)[] = [];

      const loop = new GameLoop(vi.fn());
      loop.addHook('preTick', (_dt, v) => receivedPre.push(v));
      loop.addHook('postTick', (_dt, v) => receivedPost.push(v));
      loop.addHook('frameEnd', (_dt, v) => receivedEnd.push(v));
      loop.setSystemViews(views);
      loop.start();
      rafCallbacks[0](16.67);

      expect(receivedPre[0]).toBe(views);
      expect(receivedPost[0]).toBe(views);
      expect(receivedEnd[0]).toBe(views);
    });

    it('passes undefined when no SystemViews are set', () => {
      let received: SystemViews | undefined = {} as SystemViews;
      const loop = new GameLoop(vi.fn());
      loop.addHook('preTick', (_dt, v) => { received = v; });
      loop.start();
      rafCallbacks[0](16.67);

      expect(received).toBeUndefined();
    });

    it('reflects updated SystemViews on subsequent frames', () => {
      const views1 = makeViews();
      const views2 = makeViews();
      views2.transforms[0] = 42;

      const received: (SystemViews | undefined)[] = [];
      const loop = new GameLoop(vi.fn());
      loop.addHook('postTick', (_dt, v) => received.push(v));
      loop.setSystemViews(views1);
      loop.start();

      // First frame
      rafCallbacks.shift()!(16.67);
      // Update views
      loop.setSystemViews(views2);
      // Second frame
      rafCallbacks.shift()!(33.34);

      expect(received[0]).toBe(views1);
      expect(received[1]).toBe(views2);
    });

    it('passes undefined after clearing SystemViews with null', () => {
      const views = makeViews();
      const received: (SystemViews | undefined)[] = [];
      const loop = new GameLoop(vi.fn());
      loop.addHook('preTick', (_dt, v) => received.push(v));
      loop.setSystemViews(views);
      loop.start();

      rafCallbacks.shift()!(16.67);
      loop.setSystemViews(null);
      rafCallbacks.shift()!(33.34);

      expect(received[0]).toBe(views);
      expect(received[1]).toBeUndefined();
    });
  });

  it('a hook that removes itself during its call does not skip the hook after it', () => {
    const loop = new GameLoop(vi.fn());
    const next = vi.fn();
    const once = () => loop.removeHook('postTick', once);
    loop.addHook('postTick', once);
    loop.addHook('postTick', next);
    loop.start();

    rafCallbacks[0](16.67);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('a hook that removes an earlier hook during its call does not skip the hook after it', () => {
    const loop = new GameLoop(vi.fn());
    const first = vi.fn();
    const second = vi.fn(() => loop.removeHook('frameEnd', first));
    const third = vi.fn();
    loop.addHook('frameEnd', first);
    loop.addHook('frameEnd', second);
    loop.addHook('frameEnd', third);
    loop.start();

    rafCallbacks[0](16.67);
    expect([first, second, third].map((h) => h.mock.calls.length)).toEqual([1, 1, 1]);
  });

  it('a hook that removes an earlier hook and itself does not skip the hook after it', () => {
    const loop = new GameLoop(vi.fn());
    const a = vi.fn();
    const b = vi.fn();
    const f = () => { loop.removeHook('preTick', a); loop.removeHook('preTick', f); };
    loop.addHook('preTick', a);
    loop.addHook('preTick', f);
    loop.addHook('preTick', b);
    loop.start();

    rafCallbacks[0](16.67);
    expect(b).toHaveBeenCalledTimes(1);
  });

  it('a hook that removes and re-adds itself skips no hook and runs once per frame', () => {
    const loop = new GameLoop(vi.fn());
    const b = vi.fn();
    const c = vi.fn();
    const a = vi.fn(() => { loop.removeHook('preTick', a); loop.addHook('preTick', a); });
    loop.addHook('preTick', a);
    loop.addHook('preTick', b);
    loop.addHook('preTick', c);
    loop.start();

    rafCallbacks[0](16.67);
    expect([a, b, c].map((h) => h.mock.calls.length)).toEqual([1, 1, 1]);
    rafCallbacks[1](33.33);
    expect([a, b, c].map((h) => h.mock.calls.length)).toEqual([2, 2, 2]);
  });

  it('a hook added during a frame first runs on the next frame', () => {
    const loop = new GameLoop(vi.fn());
    const late = vi.fn();
    let added = false;
    loop.addHook('postTick', () => {
      if (!added) { added = true; loop.addHook('postTick', late); }
    });
    loop.start();

    rafCallbacks[0](16.67);
    expect(late).not.toHaveBeenCalled();
    rafCallbacks[1](33.33);
    expect(late).toHaveBeenCalledTimes(1);
  });

  describe('a hook that throws', () => {
    let errorSpy: ReturnType<typeof vi.spyOn>;
    let warnSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    });

    it('does not stop the frame: the tick, the other hooks and the next frame still run', () => {
      const tickFn = vi.fn();
      const loop = new GameLoop(tickFn);
      const nextPre = vi.fn();
      const post = vi.fn();
      const end = vi.fn();
      loop.addHook('preTick', () => { throw new Error('stale handle'); });
      loop.addHook('preTick', nextPre);
      loop.addHook('postTick', post);
      loop.addHook('frameEnd', end);
      loop.start();

      rafCallbacks[0](16.67);

      expect(nextPre).toHaveBeenCalledTimes(1);
      expect(tickFn).toHaveBeenCalledTimes(1);
      expect(post).toHaveBeenCalledTimes(1);
      expect(end).toHaveBeenCalledTimes(1);
      expect(rafCallbacks).toHaveLength(2);
    });

    it('keeps the loop running on every later frame', () => {
      const tickFn = vi.fn();
      const loop = new GameLoop(tickFn);
      loop.addHook('frameEnd', () => { throw new Error('stale handle'); });
      loop.start();

      for (let i = 0; i < 3; i++) rafCallbacks[i](16.67 * (i + 1));

      expect(tickFn).toHaveBeenCalledTimes(3);
      expect(rafCallbacks).toHaveLength(4);
    });

    it('is reported on the console', () => {
      const loop = new GameLoop(vi.fn());
      loop.addHook('postTick', () => { throw new Error('stale handle'); });
      loop.start();

      rafCallbacks[0](16.67);

      expect(errorSpy.mock.calls.length + warnSpy.mock.calls.length).toBeGreaterThan(0);
    });

    /** Runs `n` frames of a started loop. */
    function runFrames(n: number): void {
      for (let i = 0; i < n; i++) rafCallbacks[rafCallbacks.length - 1](16.67 * rafCallbacks.length);
    }

    it(`is removed after ${MAX_CONSECUTIVE_HOOK_FAILURES} consecutive failures`, () => {
      const loop = new GameLoop(vi.fn());
      const broken = vi.fn(() => { throw new Error('stale handle'); });
      loop.addHook('preTick', broken);
      loop.start();

      runFrames(MAX_CONSECUTIVE_HOOK_FAILURES);
      expect(broken).toHaveBeenCalledTimes(MAX_CONSECUTIVE_HOOK_FAILURES);
      runFrames(5);
      expect(broken).toHaveBeenCalledTimes(MAX_CONSECUTIVE_HOOK_FAILURES);
    });

    it('a successful call resets the count', () => {
      const loop = new GameLoop(vi.fn());
      let frame = 0;
      const flaky = vi.fn(() => {
        frame++;
        if (frame !== MAX_CONSECUTIVE_HOOK_FAILURES) throw new Error('not ready');
      });
      loop.addHook('postTick', flaky);
      loop.start();

      runFrames(2 * MAX_CONSECUTIVE_HOOK_FAILURES - 1);
      expect(flaky).toHaveBeenCalledTimes(2 * MAX_CONSECUTIVE_HOOK_FAILURES - 1);
    });

    it('reports when a hook starts failing and when it is removed, not every frame', () => {
      const loop = new GameLoop(vi.fn());
      loop.addHook('frameEnd', () => { throw new Error('stale handle'); });
      loop.start();

      runFrames(MAX_CONSECUTIVE_HOOK_FAILURES);
      expect(errorSpy).toHaveBeenCalledTimes(2);
    });

    it('removing the failing hook itself does not skip the hook after it', () => {
      const loop = new GameLoop(vi.fn());
      const broken = () => { throw new Error('stale handle'); };
      const next = vi.fn();
      loop.addHook('preTick', broken);
      loop.addHook('preTick', next);
      loop.start();

      runFrames(MAX_CONSECUTIVE_HOOK_FAILURES + 1);
      expect(next).toHaveBeenCalledTimes(MAX_CONSECUTIVE_HOOK_FAILURES + 1);
    });

    it('a hook that removes itself and then throws is reported and skips no other hook', () => {
      const loop = new GameLoop(vi.fn());
      const next = vi.fn();
      const selfRemoving = () => {
        loop.removeHook('preTick', selfRemoving);
        throw new Error('stale handle');
      };
      loop.addHook('preTick', selfRemoving);
      loop.addHook('preTick', next);
      loop.start();

      runFrames(1);
      expect(next).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledTimes(1);
    });

    it('each registration of the same function counts its own failures', () => {
      const loop = new GameLoop(vi.fn());
      const broken = vi.fn(() => { throw new Error('stale handle'); });
      loop.addHook('preTick', broken);
      loop.addHook('preTick', broken);
      loop.start();

      runFrames(MAX_CONSECUTIVE_HOOK_FAILURES - 1);
      expect(broken).toHaveBeenCalledTimes(2 * (MAX_CONSECUTIVE_HOOK_FAILURES - 1));
      runFrames(2);
      expect(broken).toHaveBeenCalledTimes(2 * MAX_CONSECUTIVE_HOOK_FAILURES);
    });

    it('a hook removed and added again starts counting from zero', () => {
      const loop = new GameLoop(vi.fn());
      const broken = vi.fn(() => { throw new Error('stale handle'); });
      loop.addHook('preTick', broken);
      loop.start();

      runFrames(MAX_CONSECUTIVE_HOOK_FAILURES - 1);
      loop.removeHook('preTick', broken);
      loop.addHook('preTick', broken);
      runFrames(MAX_CONSECUTIVE_HOOK_FAILURES - 1);
      expect(broken).toHaveBeenCalledTimes(2 * MAX_CONSECUTIVE_HOOK_FAILURES - 2);
      runFrames(1);
      runFrames(1);
      expect(broken).toHaveBeenCalledTimes(2 * MAX_CONSECUTIVE_HOOK_FAILURES - 1);
    });
  });

  describe('tickFn error isolation', () => {
    function runFrames(count: number) {
      let t = 0;
      for (let i = 0; i < count; i++) {
        t += 16.67;
        const cb = rafCallbacks.shift();
        if (!cb) break;
        cb(t);
      }
    }

    it('keeps loop alive on transient tickFn throw, notifies onError, and resets count on success', () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        let shouldThrow = true;
        const onError = vi.fn();
        const tickFn = vi.fn(() => {
          if (shouldThrow) throw new Error('boom');
        });
        const loop = new GameLoop(tickFn, onError);
        loop.start();

        runFrames(3);
        expect(loop.running).toBe(true);
        expect(onError).toHaveBeenCalledTimes(3);

        shouldThrow = false;
        runFrames(1);
        shouldThrow = true;
        // Resetting count means another MAX - 1 errors still do not stop the loop.
        runFrames(MAX_CONSECUTIVE_HOOK_FAILURES - 1);
        expect(loop.running).toBe(true);
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('stops the loop after MAX_CONSECUTIVE_HOOK_FAILURES consecutive tickFn throws', () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const onError = vi.fn();
        const tickFn = vi.fn(() => {
          throw new Error('persistent tick failure');
        });
        const loop = new GameLoop(tickFn, onError);
        loop.start();

        runFrames(MAX_CONSECUTIVE_HOOK_FAILURES);
        expect(tickFn).toHaveBeenCalledTimes(MAX_CONSECUTIVE_HOOK_FAILURES);
        expect(onError).toHaveBeenCalledTimes(MAX_CONSECUTIVE_HOOK_FAILURES);
        expect(loop.running).toBe(false);
        expect(rafCallbacks).toHaveLength(0);
      } finally {
        errorSpy.mockRestore();
      }
    });
  });

  describe('dt clamp, pause RAF lifecycle, and visibilitychange', () => {
    it('clamps dt to maxDeltaTime (default 0.1s) on a 600_000 ms tab-switch jump for tickFn and hooks', () => {
      const tickFn = vi.fn();
      const pre = vi.fn();
      const post = vi.fn();
      const end = vi.fn();
      const loop = new GameLoop(tickFn);
      loop.addHook('preTick', pre);
      loop.addHook('postTick', post);
      loop.addHook('frameEnd', end);

      loop.start();
      rafCallbacks[0](16.67);
      rafCallbacks[1](16.67 + 600_000);

      expect(tickFn).toHaveBeenCalledTimes(2);
      const dt2 = tickFn.mock.calls[1][0];
      expect(dt2).toBeLessThanOrEqual(0.1);
      expect(dt2).toBeCloseTo(0.1, 6);
      expect(pre.mock.calls[1][0]).toBeCloseTo(0.1, 6);
      expect(post.mock.calls[1][0]).toBeCloseTo(0.1, 6);
      expect(end.mock.calls[1][0]).toBeCloseTo(0.1, 6);
    });

    it('pause() cancels RAF and does not re-arm RAF until resume(), which resets lastTime', () => {
      const tickFn = vi.fn();
      const loop = new GameLoop(tickFn);

      loop.start();
      expect(globalThis.requestAnimationFrame).toHaveBeenCalledTimes(1);
      rafCallbacks[0](16.67);
      expect(globalThis.requestAnimationFrame).toHaveBeenCalledTimes(2);

      loop.pause();
      expect(globalThis.cancelAnimationFrame).toHaveBeenCalledWith(2);

      // Even if an already-queued callback arrives while paused, it does not tick or re-arm RAF
      rafCallbacks[1](5000);
      expect(tickFn).toHaveBeenCalledTimes(1);
      expect(globalThis.requestAnimationFrame).toHaveBeenCalledTimes(2);

      // Resuming re-arms RAF and resets lastTime so elapsed pause time does not spike dt
      loop.resume();
      expect(globalThis.requestAnimationFrame).toHaveBeenCalledTimes(3);
      rafCallbacks[2](600_016.67);
      expect(tickFn).toHaveBeenCalledTimes(2);
      expect(tickFn.mock.calls[1][0]).toBeCloseTo(1 / 60, 6);
    });

    it('resets lastTime on document visibilitychange to hidden and removes listener on stop()', () => {
      const target = new EventTarget();
      let visState = 'visible';
      Object.defineProperties(target, {
        visibilityState: { get: () => visState },
        hidden: { get: () => visState === 'hidden' },
      });
      const fakeDoc = target as unknown as Document;
      vi.stubGlobal('document', fakeDoc);
      try {
        const tickFn = vi.fn();
        const loop = new GameLoop(tickFn);
        loop.start();
        rafCallbacks[0](16.67);

        visState = 'hidden';
        target.dispatchEvent(new Event('visibilitychange'));
        visState = 'visible';
        target.dispatchEvent(new Event('visibilitychange'));

        rafCallbacks[1](600_016.67);
        expect(tickFn).toHaveBeenCalledTimes(2);
        expect(tickFn.mock.calls[1][0]).toBeCloseTo(1 / 60, 6);

        const removeSpy = vi.spyOn(target, 'removeEventListener');
        loop.stop();
        expect(removeSpy).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('supports custom maxDeltaTime and onPauseFrame options', () => {
      const tickFn = vi.fn();
      const onPauseFrame = vi.fn();
      const loop = new GameLoop(tickFn, undefined, { maxDeltaTime: 0.05, onPauseFrame });
      loop.start();
      rafCallbacks[0](16.67);
      rafCallbacks[1](1000);
      expect(tickFn.mock.calls[1][0]).toBeCloseTo(0.05, 6);

      loop.pause();
      rafCallbacks[2](1016.67);
      expect(onPauseFrame).toHaveBeenCalledTimes(1);
    });

    it('supports on-demand renderMode, requestFrame coalescing, and stepOnce (C2.1)', () => {
      const tickFn = vi.fn();
      const loop = new GameLoop(tickFn, undefined, { renderMode: 'on-demand' });
      expect(loop.renderMode).toBe('on-demand');

      loop.start();
      // Initial start schedules 1 frame
      expect(rafCallbacks.length).toBe(1);
      rafCallbacks[0](16.67);
      expect(tickFn).toHaveBeenCalledTimes(1);
      // In on-demand mode, no second RAF is auto-scheduled
      expect(rafCallbacks.length).toBe(1);

      // Coalesced requestFrame
      loop.requestFrame();
      loop.requestFrame();
      expect(rafCallbacks.length).toBe(2);
      rafCallbacks[1](33.34);
      expect(tickFn).toHaveBeenCalledTimes(2);
      expect(rafCallbacks.length).toBe(2);

      // stepOnce runs synchronously without scheduling RAF
      loop.stepOnce(1 / 120);
      expect(tickFn).toHaveBeenCalledTimes(3);
      expect(tickFn).toHaveBeenLastCalledWith(1 / 120);
      expect(rafCallbacks.length).toBe(2);
    });

    it('runs hooks in ascending priority order (stable tie-break) and logs throttled >2ms budget warning (C4.5)', () => {
      const order: string[] = [];
      const loop = new GameLoop(vi.fn());
      loop.addHook('postTick', () => order.push('p10'), 10);
      loop.addHook('postTick', () => order.push('p-5'), -5);
      loop.addHook('postTick', () => order.push('p0-a'), 0);
      loop.addHook('postTick', () => order.push('p0-b'), 0);
      loop.stepOnce(1 / 60);
      expect(order).toEqual(['p-5', 'p0-a', 'p0-b', 'p10']);

      let now = 1000;
      const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => now);
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const loop2 = new GameLoop(vi.fn());
        loop2.addHook('preTick', function slowHook() {
          now += 5; // 5 ms > 2 ms budget
        });
        loop2.stepOnce(1 / 60);
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy.mock.calls[0][0]).toMatch(/slowHook.*budget/);

        // Within 5s throttle window -> suppressed
        now += 100;
        loop2.stepOnce(1 / 60);
        expect(warnSpy).toHaveBeenCalledTimes(1);

        // Past 5s throttle window -> emits again
        now += 5000;
        loop2.stepOnce(1 / 60);
        expect(warnSpy).toHaveBeenCalledTimes(2);
      } finally {
        nowSpy.mockRestore();
        warnSpy.mockRestore();
      }
    });
  });
});
