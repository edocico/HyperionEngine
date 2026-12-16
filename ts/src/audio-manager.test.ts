import { describe, it, expect, vi } from 'vitest';
import { AudioManager } from './audio-manager';
import type { PlaybackId } from './audio-types';

vi.stubGlobal('fetch', vi.fn(async () => ({
  ok: true,
  status: 200,
  arrayBuffer: vi.fn(async () => new ArrayBuffer(1024)),
})));

function mockAudioParam(initial: number) {
  return {
    value: initial,
    setValueAtTime: vi.fn(),
    setTargetAtTime: vi.fn(function(this: { value: number }, target: number) { this.value = target; }),
  };
}

function mockAudioContext() {
  return {
    state: 'running' as AudioContextState,
    currentTime: 0,
    destination: {} as AudioDestinationNode,
    createBufferSource: vi.fn(() => ({
      buffer: null,
      loop: false,
      playbackRate: mockAudioParam(1),
      connect: vi.fn().mockReturnThis(),
      disconnect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
      onended: null,
    })),
    createGain: vi.fn(() => ({
      gain: mockAudioParam(1),
      connect: vi.fn().mockReturnThis(),
      disconnect: vi.fn(),
    })),
    createStereoPanner: vi.fn(() => ({
      pan: mockAudioParam(0),
      connect: vi.fn().mockReturnThis(),
      disconnect: vi.fn(),
    })),
    decodeAudioData: vi.fn(async () => ({
      duration: 1,
      numberOfChannels: 2,
      sampleRate: 44100,
      length: 44100,
    })),
    resume: vi.fn(async () => {}),
    suspend: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  };
}

describe('AudioManager', () => {
  it('constructs without creating AudioContext', () => {
    const factory = vi.fn(() => mockAudioContext() as any);
    new AudioManager({ contextFactory: factory });
    expect(factory).not.toHaveBeenCalled();
  });

  it('isInitialized is false before first use', () => {
    const am = new AudioManager({ contextFactory: () => mockAudioContext() as any });
    expect(am.isInitialized).toBe(false);
  });

  it('init() creates the AudioContext', () => {
    const factory = vi.fn(() => mockAudioContext() as any);
    const am = new AudioManager({ contextFactory: factory });
    am.init();
    expect(factory).toHaveBeenCalledTimes(1);
    expect(am.isInitialized).toBe(true);
  });

  it('init() is idempotent', () => {
    const factory = vi.fn(() => mockAudioContext() as any);
    const am = new AudioManager({ contextFactory: factory });
    am.init();
    am.init();
    expect(factory).toHaveBeenCalledTimes(1);
  });
});

describe('AudioManager load + play', () => {
  function createManager() {
    return new AudioManager({ contextFactory: () => mockAudioContext() as any });
  }

  it('load auto-initializes if needed', async () => {
    const am = createManager();
    expect(am.isInitialized).toBe(false);
    await am.load('test.mp3');
    expect(am.isInitialized).toBe(true);
  });

  it('load returns a SoundHandle', async () => {
    const am = createManager();
    const handle = await am.load('test.mp3');
    expect(typeof handle).toBe('number');
  });

  it('play returns null for unknown handle', () => {
    const am = createManager();
    am.init();
    const id = am.play(999 as any);
    expect(id).toBeNull();
  });

  it('play returns PlaybackId after successful load', async () => {
    const am = createManager();
    const handle = await am.load('test.mp3');
    const id = am.play(handle);
    expect(typeof id).toBe('number');
  });

  it('loadAll loads multiple sounds', async () => {
    const am = createManager();
    const handles = await am.loadAll(['a.mp3', 'b.mp3']);
    expect(handles).toHaveLength(2);
  });
});

describe('AudioManager playback control', () => {
  async function loadedManager() {
    const am = new AudioManager({ contextFactory: () => mockAudioContext() as any });
    const handle = await am.load('test.mp3');
    const id = am.play(handle)!;
    return { am, handle, id };
  }

  it('stop is forwarded to engine', async () => {
    const { am, id } = await loadedManager();
    expect(() => am.stop(id)).not.toThrow();
  });

  it('setVolume is forwarded to engine', async () => {
    const { am, id } = await loadedManager();
    expect(() => am.setVolume(id, 0.5)).not.toThrow();
  });

  it('setPitch is forwarded to engine', async () => {
    const { am, id } = await loadedManager();
    expect(() => am.setPitch(id, 1.5)).not.toThrow();
  });

  it('stopAll stops all playbacks', async () => {
    const am = new AudioManager({ contextFactory: () => mockAudioContext() as any });
    const h = await am.load('test.mp3');
    am.play(h);
    am.play(h);
    expect(() => am.stopAll()).not.toThrow();
  });

  it('control methods are no-op before init', () => {
    const am = new AudioManager({ contextFactory: () => mockAudioContext() as any });
    expect(() => am.stop(0 as PlaybackId)).not.toThrow();
    expect(() => am.setVolume(0 as PlaybackId, 0.5)).not.toThrow();
    expect(() => am.setPitch(0 as PlaybackId, 1)).not.toThrow();
    expect(() => am.stopAll()).not.toThrow();
  });
});

describe('AudioManager spatial', () => {
  it('setSoundPosition delegates to engine', async () => {
    const am = new AudioManager({ contextFactory: () => mockAudioContext() as any });
    const h = await am.load('test.mp3');
    const id = am.play(h)!;
    expect(() => am.setSoundPosition(id, 5, 10)).not.toThrow();
  });

  it('setListenerPosition delegates to engine', async () => {
    const am = new AudioManager({ contextFactory: () => mockAudioContext() as any });
    am.init();
    expect(() => am.setListenerPosition(10, 20)).not.toThrow();
  });

  it('setListenerPosition is no-op before init', () => {
    const am = new AudioManager({ contextFactory: () => mockAudioContext() as any });
    expect(() => am.setListenerPosition(10, 20)).not.toThrow();
  });

  it('setSoundPosition is no-op before init', () => {
    const am = new AudioManager({ contextFactory: () => mockAudioContext() as any });
    expect(() => am.setSoundPosition(0 as PlaybackId, 5, 10)).not.toThrow();
  });

  it('autoFollowCamera defaults to true and is disabled by setListenerPosition or setAutoListenerFollow(false)', () => {
    const am = new AudioManager({ contextFactory: () => mockAudioContext() as any });
    expect(am.autoFollowCamera).toBe(true);

    am.setAutoListenerFollow(false);
    expect(am.autoFollowCamera).toBe(false);

    am.setAutoListenerFollow(true);
    expect(am.autoFollowCamera).toBe(true);

    am.setListenerPosition(42, 7);
    expect(am.autoFollowCamera).toBe(false);
  });

  it('_syncListenerPosition respects autoFollowCamera and does not disable it', () => {
    const am = new AudioManager({ contextFactory: () => mockAudioContext() as any });
    am.init();
    am._syncListenerPosition(10, 20);
    expect(am.autoFollowCamera).toBe(true);
  });
});

describe('AudioManager lifecycle', () => {
  it('suspend calls ctx.suspend()', async () => {
    const ctx = mockAudioContext();
    const am = new AudioManager({ contextFactory: () => ctx as any });
    am.init();
    await am.suspend();
    expect(ctx.suspend).toHaveBeenCalled();
  });

  it('resume calls ctx.resume()', async () => {
    const ctx = mockAudioContext();
    const am = new AudioManager({ contextFactory: () => ctx as any });
    am.init();
    await am.resume();
    expect(ctx.resume).toHaveBeenCalled();
  });

  it('destroy closes context and clears state', async () => {
    const ctx = mockAudioContext();
    const am = new AudioManager({ contextFactory: () => ctx as any });
    await am.load('test.mp3');
    await am.destroy();
    expect(ctx.close).toHaveBeenCalled();
    expect(am.isInitialized).toBe(false);
  });

  it('destroy is no-op before init', async () => {
    const am = new AudioManager({ contextFactory: () => mockAudioContext() as any });
    await am.destroy();
    expect(am.isInitialized).toBe(false);
  });

  it('suspend/resume are no-ops before init', async () => {
    const am = new AudioManager({ contextFactory: () => mockAudioContext() as any });
    await am.suspend();
    await am.resume();
    expect(am.isInitialized).toBe(false);
  });

  it('master volume control delegates to engine', () => {
    const am = new AudioManager({ contextFactory: () => mockAudioContext() as any });
    am.init();
    expect(() => am.setMasterVolume(0.5)).not.toThrow();
    expect(() => am.mute()).not.toThrow();
    expect(() => am.unmute()).not.toThrow();
  });

  it('applies pre-init setMasterVolume and mute when AudioContext is created', async () => {
    const ctx = mockAudioContext();
    const am = new AudioManager({ contextFactory: () => ctx as any });
    am.setMasterVolume(0.3);
    am.mute();

    await am.load('test.mp3');

    const masterGain = ctx.createGain.mock.results[0].value;
    expect(masterGain.gain.value).toBe(0);

    am.unmute();
    expect(masterGain.gain.value).toBe(0.3);
  });

  it('applies pre-init setMasterVolume without mute when AudioContext is created', () => {
    const ctx = mockAudioContext();
    const am = new AudioManager({ contextFactory: () => ctx as any });
    am.setMasterVolume(0.3);
    am.init();

    const masterGain = ctx.createGain.mock.results[0].value;
    expect(masterGain.gain.value).toBe(0.3);
  });

  it('applies setSpatialConfig before and after init', async () => {
    const ctx = mockAudioContext();
    const am = new AudioManager({
      contextFactory: () => ctx as any,
      spatial: { maxDistance: 50 },
    });
    am.setSpatialConfig({ rolloff: 5 });
    const h = await am.load('test.mp3');
    const id = am.play(h)!;
    const soundGain = ctx.createGain.mock.results[1].value;

    am.setListenerPosition(0, 0);
    am.setSoundPosition(id, 25, 0);
    // (1 / (1 + 25/5)) * (1 - 25/50) = (1/6) * 0.5 = 1/12
    expect(soundGain.gain.value).toBeCloseTo(1 / 12, 5);

    am.setSpatialConfig({ maxDistance: 20 });
    expect(soundGain.gain.value).toBe(0);
  });

  it('rejects fetch with non-ok status (e.g. 404) before calling decodeAudioData', async () => {
    const ctx = mockAudioContext();
    const am = new AudioManager({ contextFactory: () => ctx as any });
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: false,
      status: 404,
      arrayBuffer: vi.fn(async () => new ArrayBuffer(0)),
    } as any);

    await expect(am.load('missing.wav')).rejects.toThrow(/404/);
    expect(ctx.decodeAudioData).not.toHaveBeenCalled();
  });

  it('unload delegates to registry', async () => {
    const am = new AudioManager({ contextFactory: () => mockAudioContext() as any });
    const h = await am.load('test.mp3');
    expect(() => am.unload(h)).not.toThrow();
  });

  it('exposes audio.state, skips pre-gesture suspend(), and auto-unlocks on first gesture (R5)', async () => {
    const listeners = new Map<string, Set<EventListener>>();
    const unlockTarget = {
      addEventListener: vi.fn((type: string, fn: EventListener) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      }),
      removeEventListener: vi.fn((type: string, fn: EventListener) => {
        listeners.get(type)?.delete(fn);
      }),
    } as unknown as EventTarget;

    const ctx = mockAudioContext();
    ctx.state = 'suspended';
    ctx.resume = vi.fn(async () => { ctx.state = 'running'; });
    const am = new AudioManager({ contextFactory: () => ctx as any, unlockTarget });

    expect(am.state).toBe('uninitialized');
    am.init();
    expect(am.state).toBe('suspended');

    // Pre-gesture suspend() resolves immediately WITHOUT calling ctx.suspend()
    await am.suspend();
    expect(ctx.suspend).not.toHaveBeenCalled();

    // Gesture does NOT auto-resume while user explicitly requested suspend()
    for (const fn of listeners.get('pointerdown') ?? []) fn({} as Event);
    await Promise.resolve();
    expect(ctx.resume).not.toHaveBeenCalled();

    // After resume() clears userSuspended, first gesture resumes suspended context & detaches listeners
    await am.resume();
    expect(am.state).toBe('running');
    expect(listeners.get('pointerdown')?.size ?? 0).toBe(0);

    // Destroy detaches any armed listeners cleanly
    const ctx2 = mockAudioContext();
    ctx2.state = 'suspended';
    const am2 = new AudioManager({ contextFactory: () => ctx2 as any, unlockTarget });
    am2.init();
    expect((listeners.get('keydown')?.size ?? 0)).toBeGreaterThan(0);
    await am2.destroy();
    expect(listeners.get('keydown')?.size ?? 0).toBe(0);
    expect(am2.state).toBe('uninitialized');
  });
});
