import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PlaybackEngine } from './playback-engine';
import type { PlaybackEndReason, PlaybackId, SoundHandle } from './audio-types';

function mockAudioParam(initial = 1) {
  const param: Record<string, unknown> = {
    value: initial,
    setValueAtTime: vi.fn((v: number) => { param.value = v; }),
    cancelScheduledValues: vi.fn(),
    setTargetAtTime: vi.fn((target: number) => { param.value = target; }),
    linearRampToValueAtTime: vi.fn((target: number) => { param.value = target; }),
    exponentialRampToValueAtTime: vi.fn((target: number) => {
      if (target <= 0) throw new RangeError('exp target <= 0');
      param.value = target;
    }),
  };
  return param;
}

function mockSourceNode() {
  return {
    buffer: null as AudioBuffer | null,
    loop: false,
    loopStart: 0,
    loopEnd: 0,
    playbackRate: mockAudioParam(1),
    connect: vi.fn().mockReturnThis(),
    disconnect: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
    onended: null as (() => void) | null,
  };
}

function mockGainNode() {
  return {
    gain: mockAudioParam(1),
    connect: vi.fn().mockReturnThis(),
    disconnect: vi.fn(),
  };
}

function mockPannerNode() {
  return {
    pan: mockAudioParam(0),
    connect: vi.fn().mockReturnThis(),
    disconnect: vi.fn(),
  };
}

function mockMediaElement(duration = 120) {
  const listeners = new Map<string, Set<EventListener>>();
  const el = {
    src: '',
    currentTime: 0,
    duration,
    loop: false,
    playbackRate: 1,
    paused: true,
    ended: false,
    readyState: 4,
    preload: 'metadata',
    crossOrigin: null as string | null,
    play: vi.fn(async () => { el.paused = false; }),
    pause: vi.fn(() => { el.paused = true; }),
    load: vi.fn(),
    addEventListener: vi.fn((ev: string, fn: EventListener) => {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev)!.add(fn);
    }),
    removeEventListener: vi.fn((ev: string, fn: EventListener) => {
      listeners.get(ev)?.delete(fn);
    }),
    emit(ev: string) {
      for (const fn of [...(listeners.get(ev) ?? [])]) fn(new Event(ev));
    },
  };
  return el;
}

function mockAudioContext() {
  const sources: ReturnType<typeof mockSourceNode>[] = [];
  const gains: ReturnType<typeof mockGainNode>[] = [];
  const ctx = {
    state: 'running' as AudioContextState,
    currentTime: 0,
    destination: { kind: 'destination' } as unknown as AudioDestinationNode,
    sources,
    gains,
    createBufferSource: vi.fn(() => {
      const s = mockSourceNode();
      sources.push(s);
      return s;
    }),
    createGain: vi.fn(() => {
      const g = mockGainNode();
      gains.push(g);
      return g;
    }),
    createStereoPanner: vi.fn(() => mockPannerNode()),
    createMediaElementSource: vi.fn(() => ({
      connect: vi.fn().mockReturnThis(),
      disconnect: vi.fn(),
    })),
    resume: vi.fn(async () => {}),
    suspend: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  };
  return ctx as unknown as AudioContext & {
    currentTime: number;
    sources: ReturnType<typeof mockSourceNode>[];
    gains: ReturnType<typeof mockGainNode>[];
    createMediaElementSource: ReturnType<typeof vi.fn>;
  };
}

function mockBuffer(duration = 10): AudioBuffer {
  return { duration } as AudioBuffer;
}

describe('PlaybackEngine transport (C8.2)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('supports offset, when, delay, loopStart, and loopEnd on buffered playback', () => {
    const ctx = mockAudioContext();
    ctx.currentTime = 5;
    const eng = new PlaybackEngine(ctx);

    eng.play(mockBuffer(10), {
      offset: 2.5,
      delay: 1.5,
      loop: true,
      loopStart: 1,
      loopEnd: 8,
    });
    const src = ctx.sources[0];
    expect(src.loop).toBe(true);
    expect(src.loopStart).toBe(1);
    expect(src.loopEnd).toBe(8);
    expect(src.start).toHaveBeenCalledWith(6.5, 2.5);

    eng.play(mockBuffer(10), { when: 12, offset: 0.5 });
    expect(ctx.sources[1].start).toHaveBeenCalledWith(12, 0.5);
    eng.destroy();
  });

  it('tracks position across pitch changes, pause, resume, seek, and loop wrap', () => {
    const ctx = mockAudioContext();
    ctx.currentTime = 0;
    const eng = new PlaybackEngine(ctx);
    const ended: PlaybackEndReason[] = [];

    const id = eng.play(mockBuffer(10), {
      loop: true,
      loopStart: 2,
      loopEnd: 6,
      offset: 1,
      onEnded: (_id, reason) => ended.push(reason),
    });

    expect(eng.isPlaying(id)).toBe(true);
    expect(eng.isPaused(id)).toBe(false);
    expect(eng.getDuration(id)).toBe(10);

    ctx.currentTime = 2; // 1 + 2 = 3s
    expect(eng.getPosition(id)).toBeCloseTo(3, 5);

    eng.setPitch(id, 2);
    ctx.currentTime = 4; // 3 + 2*2 = 7 -> wraps inside [2, 6) => 3s
    expect(eng.getPosition(id)).toBeCloseTo(3, 5);

    // Pause detaches onended BEFORE stop() so no spurious ended event fires
    eng.pause(id);
    expect(eng.isPaused(id)).toBe(true);
    expect(eng.isPlaying(id)).toBe(false);
    expect(ctx.sources[0].onended).toBeNull();
    expect(ctx.sources[0].stop).toHaveBeenCalledTimes(1);
    expect(ended).toEqual([]);

    // Advancing context time while paused does not advance position
    ctx.currentTime = 20;
    expect(eng.getPosition(id)).toBeCloseTo(3, 5);

    // Seek while paused updates saved position
    eng.seek(id, 4.5);
    expect(eng.getPosition(id)).toBeCloseTo(4.5, 5);

    // Resume creates a fresh AudioBufferSourceNode at the seeked position
    eng.resume(id);
    expect(eng.isPlaying(id)).toBe(true);
    expect(ctx.sources).toHaveLength(2);
    expect(ctx.sources[1].start).toHaveBeenCalledWith(20, 4.5);

    // Seek while playing recreates source without firing onEnded
    ctx.currentTime = 21;
    eng.seek(id, 1.25);
    expect(ctx.sources).toHaveLength(3);
    expect(ctx.sources[2].start).toHaveBeenCalledWith(21, 1.25);
    expect(ended).toEqual([]);

    // Stale source onended is ignored
    ctx.sources[0].onended?.();
    expect(ended).toEqual([]);

    // Real stop fires 'stopped' exactly once
    eng.stop(id);
    expect(ended).toEqual(['stopped']);
    eng.destroy();
  });

  it('supports fadeIn, fadeVolume, fadeOut(stopOnComplete), and crossfadePlaybacks', () => {
    const ctx = mockAudioContext();
    ctx.currentTime = 1;
    const eng = new PlaybackEngine(ctx);

    const a = eng.play(mockBuffer(10), { volume: 0.8 });
    const b = eng.play(mockBuffer(10), { volume: 0.6, fadeIn: 0.2, fadeCurve: 'linear' });
    expect(ctx.gains[2].gain.value).toBeCloseTo(0.6, 5);

    const aEnded: PlaybackEndReason[] = [];
    eng.onEnded(a, (_id, reason) => aEnded.push(reason));

    eng.crossfadePlaybacks(a, b, 0.25, { curve: 'linear', stopFrom: true });
    expect(aEnded).toEqual([]);
    vi.advanceTimersByTime(300);
    expect(aEnded).toEqual(['stopped']);
    expect(eng.activeCount).toBe(1);
    eng.destroy();
  });

  it('handles bus-scoped pauseBus, resumeBus, stopBus, and activeCount queries', () => {
    const ctx = mockAudioContext();
    const eng = new PlaybackEngine(ctx);
    eng.mixer.createBus('sfx/ui', { parent: 'sfx' });
    const h1 = 1 as SoundHandle;
    const h2 = 2 as SoundHandle;

    const p1 = eng.playBuffered(mockBuffer(5), h1, { bus: 'music' })!;
    const p2 = eng.playBuffered(mockBuffer(5), h2, { bus: 'sfx' })!;
    const p3 = eng.playBuffered(mockBuffer(5), h2, { bus: 'sfx/ui' })!;

    expect(eng.getActiveCount(h2)).toBe(2);
    expect(eng.getBusActiveCount('sfx', false)).toBe(1);
    expect(eng.getBusActiveCount('sfx', true)).toBe(2);

    eng.pauseBus('sfx');
    expect(eng.isPaused(p1)).toBe(false);
    expect(eng.isPaused(p2)).toBe(true);
    expect(eng.isPaused(p3)).toBe(true);

    eng.resumeBus('sfx');
    expect(eng.isPlaying(p2)).toBe(true);
    expect(eng.isPlaying(p3)).toBe(true);

    eng.stopBus('sfx');
    expect(eng.activeCount).toBe(1);
    expect(eng.isPlaying(p1)).toBe(true);
    eng.destroy();
  });
});

describe('PlaybackEngine polyphony, voice stealing, cooldown, and streaming (C8.2)', () => {
  it('enforces cooldown using injected monotonic clock', () => {
    let now = 10;
    const ctx = mockAudioContext();
    const eng = new PlaybackEngine(ctx, undefined, { now: () => now });
    const h = 42 as SoundHandle;
    eng.setSoundPolicy(h, { cooldown: 0.2 });

    expect(eng.playBuffered(mockBuffer(1), h)).not.toBeNull();
    now = 10.1;
    expect(eng.playBuffered(mockBuffer(1), h)).toBeNull();
    now = 10.25;
    expect(eng.playBuffered(mockBuffer(1), h)).not.toBeNull();
    eng.destroy();
  });

  it('supports oldest, quietest, lowest-priority, and reject voice stealing policies', () => {
    const ctx = mockAudioContext();
    const eng = new PlaybackEngine(ctx);
    const h = 7 as SoundHandle;
    const reasons: Array<[PlaybackId, PlaybackEndReason]> = [];

    eng.setSoundPolicy(h, { maxVoices: 2, stealPolicy: 'oldest' });
    const p1 = eng.playBuffered(mockBuffer(5), h, { onEnded: (id, r) => reasons.push([id, r]) })!;
    const p2 = eng.playBuffered(mockBuffer(5), h, { onEnded: (id, r) => reasons.push([id, r]) })!;
    const p3 = eng.playBuffered(mockBuffer(5), h)!;
    expect(eng.getActiveCount(h)).toBe(2);
    expect(reasons).toEqual([[p1, 'evicted']]);
    expect(eng.isPlaying(p2)).toBe(true);
    expect(eng.isPlaying(p3)).toBe(true);

    // quietest
    eng.stopAll();
    reasons.length = 0;
    eng.setSoundPolicy(h, { maxVoices: 2, stealPolicy: 'quietest' });
    eng.playBuffered(mockBuffer(5), h, { volume: 0.9 })!;
    const quiet = eng.playBuffered(mockBuffer(5), h, { volume: 0.1, onEnded: (id, r) => reasons.push([id, r]) })!;
    eng.playBuffered(mockBuffer(5), h, { volume: 0.5 })!;
    expect(reasons).toEqual([[quiet, 'evicted']]);

    // lowest-priority (never steals higher-priority voice)
    eng.stopAll();
    reasons.length = 0;
    eng.setSoundPolicy(h, { maxVoices: 2, stealPolicy: 'lowest-priority' });
    const high = eng.playBuffered(mockBuffer(5), h, { priority: 10 })!;
    const low = eng.playBuffered(mockBuffer(5), h, { priority: 1, onEnded: (id, r) => reasons.push([id, r]) })!;
    expect(eng.playBuffered(mockBuffer(5), h, { priority: 0 })).toBeNull();
    expect(eng.isPlaying(high)).toBe(true);
    expect(eng.isPlaying(low)).toBe(true);
    const higher = eng.playBuffered(mockBuffer(5), h, { priority: 5 });
    expect(higher).not.toBeNull();
    expect(reasons).toEqual([[low, 'evicted']]);

    // reject
    eng.setSoundPolicy(h, { maxVoices: 2, stealPolicy: 'reject' });
    expect(eng.playBuffered(mockBuffer(5), h)).toBeNull();
    eng.destroy();
  });

  it('plays streaming elements, enforces loopStart/loopEnd, clamps playbackRate, and retries blocked autoplay', async () => {
    const ctx = mockAudioContext();
    const eng = new PlaybackEngine(ctx);
    const el = mockMediaElement(60);
    const source = ctx.createMediaElementSource(el as unknown as HTMLMediaElement);
    const slot = { element: el as unknown as HTMLAudioElement, source, inUse: true };
    const onRelease = vi.fn(() => { slot.inUse = false; });

    // Simulate NotAllowedError on first play attempt
    el.play.mockRejectedValueOnce(Object.assign(new Error('Autoplay blocked'), { name: 'NotAllowedError' }));

    const id = eng.playStreamSlot(slot, 1 as SoundHandle, onRelease, {
      bus: 'music',
      loop: true,
      loopStart: 5,
      loopEnd: 10,
      pitch: 32, // must clamp to 16
      offset: 6,
    });
    expect(id).not.toBeNull();
    expect(el.playbackRate).toBe(16);
    expect(el.currentTime).toBe(6);

    // Flush rejected promise microtask
    await Promise.resolve();
    el.play.mockResolvedValueOnce(undefined);
    eng.retryBlockedStreams();
    await Promise.resolve();
    expect(el.play).toHaveBeenCalledTimes(2);

    // Loop wrap check in updateStreams()
    el.currentTime = 10.5;
    eng.updateStreams();
    expect(el.currentTime).toBe(5);

    eng.pause(id!);
    expect(el.pause).toHaveBeenCalled();
    eng.seek(id!, 8);
    expect(el.currentTime).toBe(8);
    eng.stop(id!);
    expect(onRelease).toHaveBeenCalledTimes(1);
    eng.destroy();
  });
});
