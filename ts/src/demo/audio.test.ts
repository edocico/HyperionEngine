import { describe, it, expect, vi } from 'vitest';
import audioSection from './audio';
import { runC8Checks, teardownC8Checks } from './c8-checks';
import { createTestReporter } from './types';
import type { Hyperion } from '../hyperion';
import type { SoundHandle, PlaybackId, SoundPolicy } from '../audio-types';

function makeDeferred<T = void>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFakeEngine(overrides?: {
  load?: () => Promise<SoundHandle>;
  suspend?: () => Promise<void>;
  resume?: () => Promise<void>;
}): Hyperion {
  return {
    audio: {
      load: vi.fn(overrides?.load ?? (async () => 7 as SoundHandle)),
      play: vi.fn(() => 11 as PlaybackId),
      setSoundPosition: vi.fn(),
      suspend: vi.fn(overrides?.suspend ?? (async () => {})),
      resume: vi.fn(overrides?.resume ?? (async () => {})),
      stopAll: vi.fn(),
    },
  } as unknown as Hyperion;
}

describe('demo/audio (A.1 local fix)', () => {
  it('marks Suspend/resume pending immediately and does not hold setup() when suspend() hangs (WebKit case)', async () => {
    const hanging = makeDeferred<void>();
    const engine = makeFakeEngine({ suspend: () => hanging.promise });
    const reporter = createTestReporter();

    // setup() MUST settle even though suspend() never resolves
    await audioSection.setup(engine, reporter);

    const row = reporter.results().find((r) => r.name === 'Suspend/resume');
    expect(row?.status).toBe('pending');
    expect(reporter.results().find((r) => r.name === 'Load sound')?.status).toBe('pass');
    expect(reporter.results().find((r) => r.name === 'Play sound')?.status).toBe('pass');
    expect(reporter.results().find((r) => r.name === 'Spatial position')?.status).toBe('pass');

    audioSection.teardown?.(engine);
  });

  it('transitions Suspend/resume to pass when cycle completes and fail when suspend/resume rejects', async () => {
    const dOk = makeDeferred<void>();
    const engineOk = makeFakeEngine({ suspend: () => dOk.promise });
    const reporterOk = createTestReporter();

    await audioSection.setup(engineOk, reporterOk);
    expect(reporterOk.results().find((r) => r.name === 'Suspend/resume')?.status).toBe('pending');

    dOk.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(reporterOk.results().find((r) => r.name === 'Suspend/resume')).toMatchObject({
      name: 'Suspend/resume',
      status: 'pass',
    });
    audioSection.teardown?.(engineOk);

    const dErr = makeDeferred<void>();
    const engineErr = makeFakeEngine({ suspend: () => dErr.promise });
    const reporterErr = createTestReporter();
    await audioSection.setup(engineErr, reporterErr);
    dErr.reject(new Error('AudioContext closed'));
    await new Promise((r) => setTimeout(r, 0));
    expect(reporterErr.results().find((r) => r.name === 'Suspend/resume')).toMatchObject({
      name: 'Suspend/resume',
      status: 'fail',
      detail: expect.stringContaining('AudioContext closed'),
    });
    audioSection.teardown?.(engineErr);
  });

  it('ignores stale suspend/resume completion after teardown or re-entrant setup (runToken)', async () => {
    const stale = makeDeferred<void>();
    const staleEngine = makeFakeEngine({ suspend: () => stale.promise });
    const staleReporter = createTestReporter();

    await audioSection.setup(staleEngine, staleReporter);
    expect(staleReporter.results().find((r) => r.name === 'Suspend/resume')?.status).toBe('pending');

    // Teardown invalidates the previous runToken
    audioSection.teardown?.(staleEngine);
    stale.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(staleReporter.results().find((r) => r.name === 'Suspend/resume')?.status).toBe('pending');

    // Re-entering setup also invalidates an earlier in-flight run
    const d1 = makeDeferred<void>();
    const d2 = makeDeferred<void>();
    const rep1 = createTestReporter();
    const rep2 = createTestReporter();
    await audioSection.setup(makeFakeEngine({ suspend: () => d1.promise }), rep1);
    await audioSection.setup(makeFakeEngine({ suspend: () => d2.promise }), rep2);

    d1.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(rep1.results().find((r) => r.name === 'Suspend/resume')?.status).toBe('pending');

    d2.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(rep2.results().find((r) => r.name === 'Suspend/resume')?.status).toBe('pass');
    audioSection.teardown?.(staleEngine);
  });

  it('ignores stale audio.load() completion after teardown (L4-3)', async () => {
    const deferredLoad = makeDeferred<SoundHandle>();
    const engine = makeFakeEngine({ load: () => deferredLoad.promise });
    const reporter = createTestReporter();

    const setupPromise = audioSection.setup(engine, reporter);
    audioSection.teardown?.(engine);
    deferredLoad.resolve(7 as SoundHandle);
    await setupPromise;

    expect(engine.audio.play).not.toHaveBeenCalled();
    expect(engine.audio.suspend).not.toHaveBeenCalled();
    expect(reporter.results()).toHaveLength(0);
  });

  it('invokes C8 checks when loadStream is available and honours runToken cancellation', async () => {
    const deferredStream = makeDeferred<SoundHandle>();
    const engine = {
      audio: {
        load: vi.fn(async () => 7 as SoundHandle),
        loadStream: vi.fn(() => deferredStream.promise),
        unload: vi.fn(),
        play: vi.fn(() => 11 as PlaybackId),
        setSoundPosition: vi.fn(),
        suspend: vi.fn(async () => {}),
        resume: vi.fn(async () => {}),
        stopAll: vi.fn(),
      },
    } as unknown as Hyperion;
    const reporter = createTestReporter();

    const setupPromise = audioSection.setup(engine, reporter);
    await new Promise((r) => setTimeout(r, 0));
    expect(engine.audio.loadStream).toHaveBeenCalled();
    audioSection.teardown?.(engine);
    deferredStream.resolve(8 as SoundHandle);
    await setupPromise;

    expect(engine.audio.suspend).not.toHaveBeenCalled();
  });

  it('clears lastTriggerTime before testing cooldown in C8 Check 3 (mirrors PlaybackEngine semantics)', async () => {
    let nextSound = 1;
    let nextPlay = 1;
    let now = 100;
    const policies = new Map<SoundHandle, SoundPolicy>();
    const lastTriggerTime = new Map<SoundHandle, number>();
    const active = new Map<PlaybackId, { sound: SoundHandle; onEnded?: (id: PlaybackId, r: string) => void }>();
    const buses = new Map<string, { volume: number; effects: unknown[] }>([
      ['master', { volume: 1, effects: [] }],
      ['music', { volume: 1, effects: [] }],
      ['sfx', { volume: 1, effects: [] }],
      ['ui', { volume: 1, effects: [] }],
    ]);
    let soloBus: string | null = null;

    const fakeWorklet = {
      setBypass: vi.fn(),
      waitUntilReady: vi.fn(async () => 'wasm' as const),
      destroy: vi.fn(),
    };

    const audio = {
      workletSupported: true,
      autoFollowCamera: true,
      load: vi.fn(async () => (nextSound++ as SoundHandle)),
      loadStream: vi.fn(async () => (nextSound++ as SoundHandle)),
      unload: vi.fn(),
      isStream: vi.fn(() => true),
      setSoundPolicy: vi.fn((h: SoundHandle, p: SoundPolicy) => {
        policies.set(h, p);
      }),
      clearSoundPolicy: vi.fn((h: SoundHandle) => {
        policies.delete(h);
        lastTriggerTime.delete(h);
      }),
      play: vi.fn((h: SoundHandle, opts?: { onEnded?: (id: PlaybackId, r: string) => void }) => {
        const p = policies.get(h);
        if (p?.cooldown !== undefined && p.cooldown > 0) {
          const last = lastTriggerTime.get(h);
          if (last !== undefined && now - last < p.cooldown) return null;
        }
        if (p?.maxVoices !== undefined && p.maxVoices !== null) {
          const matching = [...active.entries()].filter(([, v]) => v.sound === h);
          if (matching.length >= p.maxVoices) {
            const [victimId, victim] = matching[0];
            active.delete(victimId);
            victim.onEnded?.(victimId, 'evicted');
          }
        }
        const id = nextPlay++ as PlaybackId;
        active.set(id, { sound: h, onEnded: opts?.onEnded });
        lastTriggerTime.set(h, now);
        now += 0.01;
        return id;
      }),
      playOnEntity: vi.fn((h: SoundHandle) => {
        const id = nextPlay++ as PlaybackId;
        active.set(id, { sound: h });
        return id;
      }),
      stop: vi.fn((id: PlaybackId) => {
        active.delete(id);
      }),
      pause: vi.fn(),
      resumePlayback: vi.fn(),
      isPaused: vi.fn(() => true),
      isPlaying: vi.fn((id: PlaybackId) => active.has(id)),
      seek: vi.fn(),
      getPosition: vi.fn(() => 0.2),
      crossfade: vi.fn((from: PlaybackId, h: SoundHandle) => {
        active.delete(from);
        const id = nextPlay++ as PlaybackId;
        active.set(id, { sound: h });
        return id;
      }),
      hasBus: vi.fn((b: string) => buses.has(b)),
      getBusVolume: vi.fn((b: string) => buses.get(b)?.volume ?? 1),
      setBusVolume: vi.fn((b: string, v: number) => {
        const entry = buses.get(b);
        if (entry) entry.volume = v;
      }),
      createBus: vi.fn((b: string, opts?: { volume?: number }) => {
        buses.set(b, { volume: opts?.volume ?? 1, effects: [] });
      }),
      removeBus: vi.fn((b: string) => {
        buses.delete(b);
      }),
      soloBus: vi.fn((b: string, on: boolean) => {
        soloBus = on ? b : null;
      }),
      getBusState: vi.fn((b: string) => ({
        effectiveVolume: soloBus && soloBus !== b ? 0 : (buses.get(b)?.volume ?? 0) * (b.includes('/') ? 0.5 : 1),
      })),
      fadeBus: vi.fn(async (b: string, target: number) => {
        const entry = buses.get(b);
        if (entry) entry.volume = target;
      }),
      addBusFilter: vi.fn((b: string) => {
        const fx = { setBypass: vi.fn() };
        buses.get(b)?.effects.push(fx);
        return fx;
      }),
      addBusReverb: vi.fn((b: string) => {
        const fx = { setBypass: vi.fn() };
        buses.get(b)?.effects.push(fx);
        return fx;
      }),
      addBusCompressor: vi.fn((b: string) => {
        const fx = { getReduction: () => 0 };
        buses.get(b)?.effects.push(fx);
        return fx;
      }),
      createWorkletDsp: vi.fn(async () => fakeWorklet),
      addBusEffect: vi.fn((b: string, fx: unknown) => {
        buses.get(b)?.effects.push(fx);
      }),
      getBusEffects: vi.fn((b: string) => buses.get(b)?.effects ?? []),
      clearBusEffects: vi.fn((b: string) => {
        const entry = buses.get(b);
        if (entry) entry.effects = [];
      }),
      setSoundPosition: vi.fn(),
      setSoundOrientation: vi.fn(),
      setSoundVelocity: vi.fn(),
      setListenerRotation: vi.fn(),
      setAutoListenerFollow: vi.fn(),
    };

    const engine = {
      audio,
      spawn: vi.fn(() => {
        const handle = {
          position: () => handle,
          scale: () => handle,
          destroy: () => {
            for (const [id] of active) active.delete(id);
          },
        };
        return handle;
      }),
    } as unknown as Hyperion;

    const reporter = createTestReporter();
    await runC8Checks(engine, reporter);
    teardownC8Checks(engine);

    const transportRow = reporter.results().find((r) => r.name.startsWith('C8: Transport'));
    expect(transportRow).toMatchObject({
      status: 'pass',
      detail: expect.stringContaining('cooldown=true'),
    });
  });
});
