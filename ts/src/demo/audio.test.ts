import { describe, it, expect, vi } from 'vitest';
import audioSection from './audio';
import { createTestReporter } from './types';
import type { Hyperion } from '../hyperion';
import type { SoundHandle, PlaybackId } from '../audio-types';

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
});
