import { describe, it, expect, vi, afterEach } from 'vitest';
import { PlaybackEngine, computeDopplerRatio } from './playback-engine';
import { AudioManager } from './audio-manager';
import { Hyperion } from './hyperion';
import { BackpressuredProducer } from './backpressure';
import { RingBufferProducer } from './ring-buffer';
import { ExecutionMode } from './capabilities';
import { makeRenderState } from './render-state.fixture';
import type { SoundHandle } from './audio-types';
import type { EngineBridge } from './worker-bridge';
import type { ResolvedConfig } from './types';

function mockAudioParam(initial = 0) {
  const param: Record<string, unknown> = {
    value: initial,
    setValueAtTime: vi.fn((v: number) => { param.value = v; }),
    cancelScheduledValues: vi.fn(),
    setTargetAtTime: vi.fn((v: number) => { param.value = v; }),
    linearRampToValueAtTime: vi.fn((v: number) => { param.value = v; }),
    exponentialRampToValueAtTime: vi.fn((v: number) => { param.value = v; }),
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

function mockStereoPanner() {
  return {
    pan: mockAudioParam(0),
    connect: vi.fn().mockReturnThis(),
    disconnect: vi.fn(),
  };
}

function mockPanner3D() {
  return {
    panningModel: 'equalpower' as PanningModelType,
    distanceModel: 'inverse' as DistanceModelType,
    refDistance: 1,
    maxDistance: 10000,
    rolloffFactor: 1,
    coneInnerAngle: 360,
    coneOuterAngle: 360,
    coneOuterGain: 0,
    positionX: mockAudioParam(0),
    positionY: mockAudioParam(0),
    positionZ: mockAudioParam(0),
    orientationX: mockAudioParam(1),
    orientationY: mockAudioParam(0),
    orientationZ: mockAudioParam(0),
    setPosition: vi.fn(),
    setOrientation: vi.fn(),
    connect: vi.fn().mockReturnThis(),
    disconnect: vi.fn(),
  };
}

function mockAudioContext(withPanner = true) {
  const sources: ReturnType<typeof mockSourceNode>[] = [];
  const gains: ReturnType<typeof mockGainNode>[] = [];
  const stereoPanners: ReturnType<typeof mockStereoPanner>[] = [];
  const panners3d: ReturnType<typeof mockPanner3D>[] = [];
  const listener = {
    positionX: mockAudioParam(0),
    positionY: mockAudioParam(0),
    positionZ: mockAudioParam(0),
    forwardX: mockAudioParam(0),
    forwardY: mockAudioParam(0),
    forwardZ: mockAudioParam(-1),
    upX: mockAudioParam(0),
    upY: mockAudioParam(1),
    upZ: mockAudioParam(0),
    setPosition: vi.fn(),
    setOrientation: vi.fn(),
  };
  const ctx: Record<string, unknown> = {
    state: 'running' as AudioContextState,
    currentTime: 0,
    sampleRate: 48000,
    destination: { kind: 'destination' },
    listener,
    sources,
    gains,
    stereoPanners,
    panners3d,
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
    createStereoPanner: vi.fn(() => {
      const p = mockStereoPanner();
      stereoPanners.push(p);
      return p;
    }),
    createBiquadFilter: vi.fn(() => ({
      type: 'lowpass',
      frequency: mockAudioParam(1000),
      Q: mockAudioParam(1),
      gain: mockAudioParam(0),
      detune: mockAudioParam(0),
      connect: vi.fn().mockReturnThis(),
      disconnect: vi.fn(),
    })),
    createConvolver: vi.fn(() => ({
      buffer: null,
      normalize: true,
      connect: vi.fn().mockReturnThis(),
      disconnect: vi.fn(),
    })),
    createDynamicsCompressor: vi.fn(() => ({
      threshold: mockAudioParam(-24),
      knee: mockAudioParam(30),
      ratio: mockAudioParam(12),
      attack: mockAudioParam(0.003),
      release: mockAudioParam(0.25),
      reduction: 0,
      connect: vi.fn().mockReturnThis(),
      disconnect: vi.fn(),
    })),
    decodeAudioData: vi.fn(async () => ({ duration: 2, numberOfChannels: 2, sampleRate: 48000, length: 96000 })),
    resume: vi.fn(async () => { ctx.state = 'running'; }),
    suspend: vi.fn(async () => { ctx.state = 'suspended'; }),
    close: vi.fn(async () => { ctx.state = 'closed'; }),
  };
  if (withPanner) {
    ctx.createPanner = vi.fn(() => {
      const p = mockPanner3D();
      panners3d.push(p);
      return p;
    });
  }
  return ctx as unknown as AudioContext & {
    sources: ReturnType<typeof mockSourceNode>[];
    gains: ReturnType<typeof mockGainNode>[];
    stereoPanners: ReturnType<typeof mockStereoPanner>[];
    panners3d: ReturnType<typeof mockPanner3D>[];
    listener: typeof listener;
  };
}

describe('computeDopplerRatio (C8.4)', () => {
  it('raises pitch when approaching, lowers when receding, returns 1 when stationary/moving together, and clamps supersonic speeds', () => {
    // Source at +10 moving left (-20) toward stationary listener at 0
    const approaching = computeDopplerRatio([10, 0, 0], [-20, 0, 0], [0, 0, 0], [0, 0, 0], 1, 343.3);
    expect(approaching).toBeGreaterThan(1);

    // Source moving away (+20)
    const receding = computeDopplerRatio([10, 0, 0], [20, 0, 0], [0, 0, 0], [0, 0, 0], 1, 343.3);
    expect(receding).toBeLessThan(1);

    // Moving together at same velocity -> no shift
    const together = computeDopplerRatio([10, 0, 0], [30, 0, 0], [0, 0, 0], [30, 0, 0], 1, 343.3);
    expect(together).toBeCloseTo(1, 6);

    // Supersonic clamped cleanly
    const supersonic = computeDopplerRatio([10, 0, 0], [-10000, 0, 0], [0, 0, 0], [10000, 0, 0], 1, 343.3);
    expect(supersonic).toBeGreaterThanOrEqual(0.25);
    expect(supersonic).toBeLessThanOrEqual(4.0);
    expect(Number.isFinite(supersonic)).toBe(true);
  });
});

describe('PlaybackEngine Spatial 2.0 (C8.4)', () => {
  it('applies initial position immediately BEFORE source.start() (zero pop)', () => {
    const ctx = mockAudioContext();
    const eng = new PlaybackEngine(ctx, { panSpread: 20, rolloff: 10, maxDistance: 100 });
    eng.setListenerPosition(0, 0, 0);

    const id = eng.play({ duration: 2 } as AudioBuffer, {
      volume: 1,
      position: [10, 0, 0],
    });
    expect(id).toBeDefined();
    // Before start, gain and pan were already set via setValueAtTime (no ramp from 1 or 0)
    const expectedGain = (1 / (1 + 10 / 10)) * (1 - 10 / 100);
    expect(ctx.gains[1].gain.value).toBeCloseTo(expectedGain, 5);
    expect(ctx.stereoPanners[0].pan.value).toBeCloseTo(0.5, 5);
    expect(ctx.gains[1].gain.setValueAtTime).toHaveBeenCalledWith(expect.closeTo(expectedGain, 5), 0);
    expect(ctx.stereoPanners[0].pan.setValueAtTime).toHaveBeenCalledWith(expect.closeTo(0.5, 5), 0);
    eng.destroy();
  });

  it('uses PannerNode for HRTF/equalpower with cones, distanceModel, and 3D orientation', () => {
    const ctx = mockAudioContext(true);
    const eng = new PlaybackEngine(ctx, { mode: 'hrtf', distanceModel: 'linear', refDistance: 2, maxDistance: 50, rolloff: 1.5 });
    const id = eng.play({ duration: 2 } as AudioBuffer, {
      position: [5, 2, -3],
      orientation: [0, 1, 0],
      spatial: {
        coneInnerAngle: 60,
        coneOuterAngle: 120,
        coneOuterGain: 0.2,
      },
    });
    const p3 = ctx.panners3d[0];
    expect(p3.panningModel).toBe('HRTF');
    expect(p3.distanceModel).toBe('linear');
    expect(p3.refDistance).toBe(2);
    expect(p3.maxDistance).toBe(50);
    expect(p3.rolloffFactor).toBe(1.5);
    expect(p3.coneInnerAngle).toBe(60);
    expect(p3.coneOuterAngle).toBe(120);
    expect(p3.coneOuterGain).toBe(0.2);
    expect(p3.positionX.value).toBe(5);
    expect(p3.positionY.value).toBe(2);
    expect(p3.positionZ.value).toBe(-3);
    expect(p3.orientationY.value).toBe(1);

    eng.setSoundOrientation(id, -1, 0, 0);
    expect(p3.orientationX.value).toBe(-1);
    eng.destroy();
  });

  it('falls back to StereoPannerNode when createPanner is unavailable', () => {
    const ctx = mockAudioContext(false);
    const eng = new PlaybackEngine(ctx, { mode: 'hrtf' });
    eng.play({ duration: 2 } as AudioBuffer, { position: [10, 0] });
    expect(ctx.stereoPanners).toHaveLength(1);
    expect(ctx.stereoPanners[0].pan.value).toBeCloseTo(0.5, 5);
    eng.destroy();
  });

  it('rotates stereo panning with setListenerRotation aligned to Camera 2D', () => {
    const ctx = mockAudioContext();
    const eng = new PlaybackEngine(ctx, { panSpread: 10, maxDistance: 100 });
    const id = eng.play({ duration: 2 } as AudioBuffer, { position: [0, 10] });
    expect(ctx.stereoPanners[0].pan.value).toBeCloseTo(0, 5);

    // Rotate camera/listener by +90 deg CCW -> right axis becomes (0, 1), so +Y is hard right (+1)
    eng.setListenerRotation(Math.PI / 2);
    expect(ctx.stereoPanners[0].pan.value).toBeCloseTo(1, 5);
    eng.stop(id);
    eng.destroy();
  });

  it('supports inverse, linear, and exponential distance models in stereo mode', () => {
    const ctx = mockAudioContext();
    const eng = new PlaybackEngine(ctx, { refDistance: 2, rolloff: 1, maxDistance: 10 });

    const invId = eng.play({ duration: 2 } as AudioBuffer, {
      position: [4, 0],
      spatial: { distanceModel: 'inverse' },
    });
    // ref / (ref + rolloff * (d - ref)) = 2 / (2 + 1 * 2) = 0.5
    expect(ctx.gains[1].gain.value).toBeCloseTo(0.5, 5);

    eng.play({ duration: 2 } as AudioBuffer, {
      position: [6, 0],
      spatial: { distanceModel: 'linear' },
    });
    // 1 - 1 * (6 - 2) / (10 - 2) = 0.5
    expect(ctx.gains[2].gain.value).toBeCloseTo(0.5, 5);

    eng.play({ duration: 2 } as AudioBuffer, {
      position: [4, 0],
      spatial: { distanceModel: 'exponential' },
    });
    // (4 / 2)^(-1) = 0.5
    expect(ctx.gains[3].gain.value).toBeCloseTo(0.5, 5);

    eng.stop(invId);
    eng.destroy();
  });

  it('attaches to entities, derives velocity for Doppler, and respects stopOnDestroy', () => {
    const ctx = mockAudioContext();
    const eng = new PlaybackEngine(ctx, { panSpread: 20, maxDistance: 100, dopplerFactor: 1 });
    let pos: [number, number, number] = [20, 0, 0];
    const resolve = (id: number): readonly [number, number, number] | null => (id === 5 ? pos : null);

    const stopOnDel = eng.play({ duration: 5 } as AudioBuffer, {
      entity: 5,
      stopOnEntityDestroy: true,
    });
    const keepOnDel = eng.play({ duration: 5 } as AudioBuffer);
    eng.attachToEntity(keepOnDel, 5, { offsetX: 2, stopOnDestroy: false });

    // First tick initializes prevPos
    eng.updateSpatial(0.1, resolve);
    // Entity moves toward listener at -50 u/s
    pos = [15, 0, 0];
    eng.updateSpatial(0.1, resolve);
    expect(ctx.sources[0].playbackRate.value).toBeGreaterThan(1);

    eng.forgetEntity(5);
    expect(eng.isPlaying(stopOnDel)).toBe(false);
    expect(eng.isPlaying(keepOnDel)).toBe(true);
    eng.destroy();
  });
});

describe('AudioManager 2.0 pre-init buffering & WebKit autoplay unlock (C8.4)', () => {
  it('buffers custom buses, policies, listener pose, and notifies onStateChange', async () => {
    const ctx = mockAudioContext();
    (ctx as { state: string }).state = 'suspended';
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

    const states: string[] = [];
    const am = new AudioManager({ contextFactory: () => ctx, unlockTarget });
    am.onStateChange((s) => states.push(s));

    am.createBus('sfx/ui', { parent: 'sfx', volume: 0.4 });
    am.setBusMuted('music', true);
    am.setMaxVoices(16, 'quietest');
    am.setSoundPolicy(0 as SoundHandle, { maxVoices: 2, cooldown: 0.1 });
    am.setListenerRotation(Math.PI / 4);

    am.init();
    expect(states).toContain('suspended');
    expect(am.hasBus('sfx/ui')).toBe(true);
    expect(am.getBusVolume('sfx/ui')).toBeCloseTo(0.4, 5);
    expect(am.isBusMuted('music')).toBe(true);
    expect(am.getSoundPolicy(0 as SoundHandle)).toEqual({ maxVoices: 2, cooldown: 0.1 });

    // WebKit 'click' gesture unlocks suspended AudioContext
    expect(listeners.get('click')?.size ?? 0).toBeGreaterThan(0);
    for (const fn of listeners.get('click') ?? []) fn({} as Event);
    await Promise.resolve();
    await Promise.resolve();
    expect(am.state).toBe('running');
    expect(states).toContain('running');
    expect(listeners.get('click')?.size ?? 0).toBe(0);

    await am.destroy();
    expect(states[states.length - 1]).toBe('uninitialized');
  });

  it('exposes full DSP/mixer/transport facade methods safely before init', async () => {
    const am = new AudioManager({ contextFactory: () => mockAudioContext() });
    expect(am.activeCount).toBe(0);
    expect(am.isPlaying(0 as any)).toBe(false);
    expect(am.isPaused(0 as any)).toBe(false);
    expect(am.getPosition(0 as any)).toBe(0);
    expect(am.getDuration(0 as any)).toBe(0);
    expect(am.listBuses()).toEqual(['master', 'music', 'sfx', 'ui']);
    expect(() => am.pauseBus('sfx')).not.toThrow();
    expect(() => am.resumeBus('sfx')).not.toThrow();
    expect(() => am.stopBus('sfx')).not.toThrow();
    expect(am.workletSupported).toBe(false);
    await am.destroy();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('integrates entity tracking, immediate position, step(dt), and destroy cleanup in Hyperion', async () => {
    const ctx = mockAudioContext();
    vi.stubGlobal('AudioContext', function () { return ctx; });
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => new ArrayBuffer(128),
    })));

    const transforms = new Float32Array(16);
    transforms[0] = 1; transforms[5] = 1; transforms[10] = 1; transforms[15] = 1;
    transforms[12] = 10; transforms[13] = 0; transforms[14] = 0;

    let renderState = makeRenderState({
      entityCount: 1,
      transforms,
      bounds: new Float32Array(4),
      renderMeta: new Uint32Array(2),
      texIndices: new Uint32Array(1),
      primParams: new Float32Array(8),
      entityIds: new Uint32Array([0]),
      entityIdsGeneration: 1,
    });

    const sab = new ArrayBuffer(32 + 65536);
    const bridge: EngineBridge = {
      mode: ExecutionMode.SingleThread,
      commandBuffer: new BackpressuredProducer(new RingBufferProducer(sab)),
      tick: vi.fn(() => {
        renderState = { ...renderState, tickCount: renderState.tickCount + 1 };
      }),
      ready: vi.fn(async () => {}),
      get latestRenderState() { return renderState; },
      destroy: vi.fn(),
    };
    const config = {
      canvas: { width: 800, height: 600, clientWidth: 800, clientHeight: 600 } as unknown as HTMLCanvasElement,
      maxEntities: 100,
      commandBufferSize: 65536,
      backpressure: 'retry-queue',
      preferredMode: 'C',
      scatterThreshold: 0.3,
      physics: false,
      physicsConfig: { unitsPerMeter: 1, gravity: { x: 0, y: -9.81 } },
      headless: true,
      alphaMode: 'opaque',
      msaa: 1,
    } as ResolvedConfig;

    const engine = Hyperion.fromParts(config, bridge, null);
    try {
      const entity = engine.spawn();
      const sound = await engine.audio.load('sfx/engine.wav');
      const stopPid = engine.audio.playOnEntity(sound, entity, { stopOnEntityDestroy: true })!;
      const keepPid = engine.audio.playOnEntity(sound, entity, { stopOnEntityDestroy: false })!;
      expect(stopPid).not.toBeNull();
      expect(keepPid).not.toBeNull();

      // Advance entity position in renderState transforms
      transforms[12] = 20;
      engine.step(1 / 60);
      expect(ctx.stereoPanners[0].pan.value).toBeCloseTo(1.0, 4);

      entity.destroy();
      expect(engine.audio.isPlaying(stopPid)).toBe(false);
      expect(engine.audio.isPlaying(keepPid)).toBe(true);
    } finally {
      engine.destroy();
    }
  });
});
