import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { MockInstance } from 'vitest';
vi.mock('./worker-bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./worker-bridge')>();
  return {
    ...actual,
    createWorkerBridge: vi.fn(actual.createWorkerBridge),
    createDirectBridge: vi.fn(actual.createDirectBridge),
    createFullIsolationBridge: vi.fn(actual.createFullIsolationBridge),
  };
});
const realRendererRef = vi.hoisted(() => ({
  createRenderer: undefined as unknown as typeof import('./renderer').createRenderer,
}));
vi.mock('./renderer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./renderer')>();
  realRendererRef.createRenderer = actual.createRenderer;
  return {
    ...actual,
    createRenderer: vi.fn(actual.createRenderer),
  };
});
import { Hyperion, WebGpuUnavailableError } from './index';
import {
  type EngineBridge,
  createWorkerBridge,
  createDirectBridge,
  createFullIsolationBridge,
} from './worker-bridge';
import { WasmBuildError, WorkerStartError } from './wasm-loader';
import { createRenderer, type Renderer } from './renderer';
import type { ResolvedConfig } from './types';
import { ExecutionMode } from './capabilities';
import { SelectionManager } from './selection';
import { AudioManager } from './audio-manager';
import { LeakDetector } from './leak-detector';
import { MAX_EXTERNAL_ID, FIXED_TIMESTEP, validateConfig } from './types';
import type { HyperionPlugin } from './plugin';
import { MAX_EXTERNAL_ID as PROTOCOL_MAX_EXTERNAL_ID } from './protocol.generated';
import { EntityIdAllocator } from './entity-id-allocator';
import { BackpressuredProducer } from './backpressure';
import { RingBufferProducer, CommandType, extractUnread } from './ring-buffer';
import type { PhysicsFrame } from './physics-wire';
import { TickSequencer } from './tick-sequencer';
import { makeRenderState } from './render-state.fixture';

function mockBridge(): EngineBridge {
  let recordingTap: ((type: number, entityId: number, payload: Uint8Array) => void) | null = null;
  return {
    mode: ExecutionMode.SingleThread,
    commandBuffer: {
      spawnEntity: vi.fn((id: number) => {
        if (recordingTap) recordingTap(1 /* SpawnEntity */, id, new Uint8Array(0));
        return true;
      }),
      despawnEntity: vi.fn(() => true),
      setPosition: vi.fn(() => true),
      setVelocity: vi.fn(() => true),
      setRotation: vi.fn(() => true),
      setScale: vi.fn(() => true),
      setTextureLayer: vi.fn(() => true),
      setMeshHandle: vi.fn(() => true),
      setRenderPrimitive: vi.fn(() => true),
      setParent: vi.fn(() => true),
      unparentKeepWorld: vi.fn(() => true),
      despawnRecursive: vi.fn(() => true),
      setAnchor: vi.fn(() => true),
      setSkew: vi.fn(() => true),
      setAlpha: vi.fn(() => true),
      setListenerPosition: vi.fn(() => true),
      writeCommand: vi.fn(() => true),
      setAbsentPhysicsHook: vi.fn(),
      flush: vi.fn(),
      setRecordingTap: vi.fn((tap: any) => { recordingTap = tap; }),
      setDespawnWrittenListener: vi.fn(),
      setDespawnRecursiveWrittenListener: vi.fn(),
      setReferenceGuard: vi.fn(),
      pendingCount: 0,
      overflowCount: 0,
      freeSpace: 1000,
    } as any,
    tick: vi.fn(),
    ready: vi.fn(async () => {}),
    destroy: vi.fn(),
    latestRenderState: null,
  };
}

function mockRenderer(): Renderer {
  return {
    render: vi.fn(),
    textureManager: {
      loadTexture: vi.fn(async () => 0),
      getTierView: vi.fn(),
      getSampler: vi.fn(),
      destroy: vi.fn(),
    } as any,
    selectionManager: new SelectionManager(100_000),
    particleSystem: {
      createEmitter: vi.fn(() => 1),
      destroyEmitter: vi.fn(),
      forgetEntity: vi.fn(),
      emitterCount: 0,
      destroy: vi.fn(),
    } as any,
    graph: { addPass: vi.fn(), removePass: vi.fn(), destroy: vi.fn() } as any,
    addPass: vi.fn(),
    removePass: vi.fn(),
    device: {} as any,
    enableOutlines: vi.fn(),
    disableOutlines: vi.fn(),
    outlinesEnabled: false,
    enableBloom: vi.fn(),
    disableBloom: vi.fn(),
    bloomEnabled: false,
    recompileShader: vi.fn(),
    gpuProfilingSupported: false,
    enableGpuProfiling: vi.fn(() => false),
    disableGpuProfiling: vi.fn(),
    getGpuTimings: vi.fn(() => []),
    getGpuFrameTiming: vi.fn(() => null),
    lightingEnabled: false,
    setLightingQuality: vi.fn(),
    setPostProcessing: vi.fn(),
    postProcessing: { fxaa: true, tonemapping: 'none' },
    debugProbe: null,
    sortProbe: null,
    destroy: vi.fn(),
  };
}

function defaultConfig(): ResolvedConfig {
  return {
    canvas: {} as HTMLCanvasElement,
    maxEntities: 100_000,
    commandBufferSize: 64 * 1024,
    backpressure: 'retry-queue',
    preferredMode: 'auto',
    scatterThreshold: 0.3,
    physicsConfig: { unitsPerMeter: 1, gravity: { x: 0, y: -9.81 } },
    physics: false,
    headless: false,
    workerRecovery: true,
    maxWorkerRestarts: 1,
    snapshotCheckpointIntervalTicks: 60,
    deviceLostRecovery: true,
    maxDeviceRecoveryAttempts: 3,
  };
}

// Every engine a test builds is destroyed when the test ends. destroy() is
// idempotent, so the tests that destroy theirs by hand are untouched. An engine
// left alive keeps its LeakDetector armed: the handles it spawned then warn from
// the FinalizationRegistry callback whenever V8 collects them, which can be
// while the worker is torn down, and vitest exits 1 ("Closing rpc while
// onUserConsoleLog was pending") with every test green.
let fromPartsSpy: MockInstance<typeof Hyperion.fromParts>;

beforeEach(() => {
  fromPartsSpy = vi.spyOn(Hyperion, 'fromParts'); // calls through
});

afterEach(() => {
  try {
    for (const call of fromPartsSpy.mock.results) {
      if (call.type === 'return') call.value.destroy();
    }
  } finally {
    fromPartsSpy.mockRestore();
    vi.mocked(createRenderer).mockReset();
    vi.mocked(createRenderer).mockImplementation(realRendererRef.createRenderer);
  }
});

describe('Hyperion', () => {
  it('constructs from dependencies', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    expect(engine).toBeInstanceOf(Hyperion);
  });

  it('has physics property', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
      expect(engine.physics).toBeDefined();
      await expect(engine.physics.raycast(0, 0, 1, 0, 100)).rejects.toThrow(/core.*physics: '2d'/);
    } finally {
      warn.mockRestore();
    }
  });

  it('spawn returns an EntityHandle', () => {
    const bridge = mockBridge();
    const engine = Hyperion.fromParts(defaultConfig(), bridge, mockRenderer());
    const entity = engine.spawn();
    expect(entity.alive).toBe(true);
    expect(bridge.commandBuffer.spawnEntity).toHaveBeenCalled();
  });

  it('spawn() makes a Transform2D entity by default (Decision 1); spawn({ mode: "3d" }) makes a 3D entity', () => {
    const bridge = mockBridge();
    const engine = Hyperion.fromParts(defaultConfig(), bridge, mockRenderer());
    const eDefault = engine.spawn();
    const e2 = engine.spawn({ mode: '2d' });
    const explicit3 = engine.spawn({ mode: '3d' });
    expect(bridge.commandBuffer.spawnEntity).toHaveBeenNthCalledWith(1, eDefault.id, true);
    expect(bridge.commandBuffer.spawnEntity).toHaveBeenNthCalledWith(2, e2.id, true);
    expect(bridge.commandBuffer.spawnEntity).toHaveBeenNthCalledWith(3, explicit3.id, false);
    expect([eDefault.is2D, e2.is2D, explicit3.is2D]).toEqual([true, true, false]);
  });

  it('spawn rejects an unknown mode without spending an id or a slot', () => {
    const bridge = mockBridge();
    const engine = Hyperion.fromParts(defaultConfig(), bridge, mockRenderer());
    expect(() => engine.spawn({ mode: '4d' as never })).toThrow(/mode/);
    expect(bridge.commandBuffer.spawnEntity).not.toHaveBeenCalled();
    expect(engine.stats.entityCount).toBe(0);
    expect(engine.spawn().id).toBe(0);
  });

  it('spawn auto-increments entity IDs', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    const e1 = engine.spawn();
    const e2 = engine.spawn();
    expect(e1.id).not.toBe(e2.id);
  });

  it('destroy calls bridge.destroy and renderer.destroy', () => {
    const bridge = mockBridge();
    const renderer = mockRenderer();
    const engine = Hyperion.fromParts(defaultConfig(), bridge, renderer);
    engine.destroy();
    expect(bridge.destroy).toHaveBeenCalled();
    expect(renderer.destroy).toHaveBeenCalled();
  });

  it('destroy is idempotent', () => {
    const bridge = mockBridge();
    const renderer = mockRenderer();
    const engine = Hyperion.fromParts(defaultConfig(), bridge, renderer);
    engine.destroy();
    engine.destroy();
    expect(bridge.destroy).toHaveBeenCalledTimes(1);
  });

  it('supports Symbol.dispose', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    expect(typeof engine[Symbol.dispose]).toBe('function');
    engine[Symbol.dispose]();
  });

  it('mode getter returns bridge mode string', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    expect(engine.mode).toBe('C');
  });

  it('spawn throws when entity limit is reached', () => {
    const config = defaultConfig();
    config.maxEntities = 2;
    const engine = Hyperion.fromParts(config, mockBridge(), mockRenderer());
    engine.spawn();
    engine.spawn();
    expect(() => engine.spawn()).toThrow('Entity limit reached');
  });

  it('destroy() frees the slot: spawn keeps working past maxEntities cumulative spawns', () => {
    const config = defaultConfig();
    config.maxEntities = 2;
    const engine = Hyperion.fromParts(config, mockBridge(), mockRenderer());
    for (let i = 0; i < 10; i++) engine.spawn().destroy();
    expect(engine.stats.entityCount).toBe(0);
    engine.spawn();
    engine.spawn();
    expect(() => engine.spawn()).toThrow('Entity limit reached');
  });

  it('destroying a handle twice frees its slot once', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    const a = engine.spawn();
    engine.spawn();
    a.destroy();
    a.destroy();
    expect(engine.stats.entityCount).toBe(1);
  });

  it('destroy() unregisters the handle from the leak detector', () => {
    const unregister = vi.spyOn(LeakDetector.prototype, 'unregister');
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    const e = engine.spawn();
    e.destroy();
    expect(unregister).toHaveBeenCalledWith(e);
    unregister.mockRestore();
  });

  it('destroy() switches the leak detector off, once', () => {
    const dispose = vi.spyOn(LeakDetector.prototype, 'dispose');
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    engine.spawn();
    expect(dispose).not.toHaveBeenCalled();
    engine.destroy();
    engine.destroy();
    expect(dispose).toHaveBeenCalledTimes(1);
    dispose.mockRestore();
  });

  // Every step destroy() runs after it switches the leak detector off, as
  // [label, the field that owns the step (null: the engine itself), its method].
  // A step that throws (a worker already gone, a DOM node that misbehaves) aborts
  // destroy(), and the detector must be off whichever one it is. Each case makes
  // ONE step throw, so the suite fails if dispose() ever moves behind any of them,
  // not only behind the bridge.
  const teardownSteps: [label: string, owner: string | null, method: string][] = [
    ['disableProfiler', null, 'disableProfiler'],
    ['pluginRegistry.destroyAll', 'pluginRegistry', 'destroyAll'],
    ['loop.stop', 'loop', 'stop'],
    ['inputManager.destroy', 'inputManager', 'destroy'],
    ['immediateState.clearAll', 'immediateState', 'clearAll'],
    ['eventBus.destroy', 'eventBus', 'destroy'],
    ['audioManager.destroy', 'audioManager', 'destroy'],
    ['physicsApi.destroy', 'physicsApi', 'destroy'],
    ['bridge.destroy', 'bridge', 'destroy'],
    ['renderer.destroy', 'renderer', 'destroy'],
  ];

  it.each(teardownSteps)('destroy() switches the leak detector off before any teardown step: a throwing %s cannot leave it armed', (label, owner, method) => {
    const dispose = vi.spyOn(LeakDetector.prototype, 'dispose');
    try {
      const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
      const target = (owner === null ? engine : (engine as unknown as Record<string, unknown>)[owner]) as
        Record<string, (...args: unknown[]) => unknown>;
      vi.spyOn(target, method).mockImplementation(() => { throw new Error(`${label} failed`); });
      expect(() => engine.destroy()).toThrow(`${label} failed`);
      expect(dispose).toHaveBeenCalledTimes(1);
    } finally {
      dispose.mockRestore();
    }
  });

  it('spawn() refuses, loudly, when every id is live or in quarantine (WASM would drop it silently)', () => {
    const bridge = mockBridge();
    const engine = Hyperion.fromParts(defaultConfig(), bridge, mockRenderer());
    (engine as unknown as { ids: EntityIdAllocator }).ids = new EntityIdAllocator(0);
    engine.spawn();
    expect(() => engine.spawn()).toThrow(/id space exhausted/);
    expect(bridge.commandBuffer.spawnEntity).toHaveBeenCalledTimes(1);
    expect(engine.stats.entityCount).toBe(1);
  });

  it('raw.spawn() draws from the same ids', () => {
    const bridge = mockBridge();
    const engine = Hyperion.fromParts(defaultConfig(), bridge, mockRenderer());
    (engine as unknown as { ids: EntityIdAllocator }).ids = new EntityIdAllocator(0);
    engine.spawn();
    expect(() => engine.raw.spawn()).toThrow(/id space exhausted/);
  });

  it('MAX_EXTERNAL_ID matches the protocol SSOT cap', () => {
    expect(MAX_EXTERNAL_ID).toBe(PROTOCOL_MAX_EXTERNAL_ID);
  });

  it('a destroyed handle is never handed out again (no aliasing)', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    const a = engine.spawn();
    a.destroy();
    const b = engine.spawn();
    expect(b).not.toBe(a);
    expect(a.alive).toBe(false);
  });

  it('spawn throws after engine is destroyed', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    engine.destroy();
    expect(() => engine.spawn()).toThrow('destroyed');
  });

  it('works without a renderer (null)', () => {
    const bridge = mockBridge();
    const engine = Hyperion.fromParts(defaultConfig(), bridge, null);
    engine.destroy();
    expect(bridge.destroy).toHaveBeenCalled();
  });

  it('batch() executes callback synchronously', () => {
    const bridge = mockBridge();
    const engine = Hyperion.fromParts(defaultConfig(), bridge, mockRenderer());
    const spawned: number[] = [];
    engine.batch(() => {
      for (let i = 0; i < 5; i++) {
        spawned.push(engine.spawn().id);
      }
    });
    expect(spawned.length).toBe(5);
    expect(bridge.commandBuffer.spawnEntity).toHaveBeenCalledTimes(5);
  });

  it('loadTexture delegates to textureManager', async () => {
    const renderer = mockRenderer();
    (renderer.textureManager.loadTexture as any).mockResolvedValue(42);
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), renderer);
    const handle = await engine.loadTexture('/test.png');
    expect(handle).toBe(42);
    expect(renderer.textureManager.loadTexture).toHaveBeenCalledWith('/test.png', undefined);
  });

  it('loadTextures loads multiple in parallel', async () => {
    const renderer = mockRenderer();
    let callCount = 0;
    (renderer.textureManager.loadTexture as any).mockImplementation(async () => callCount++);
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), renderer);
    const handles = await engine.loadTextures(['/a.png', '/b.png', '/c.png']);
    expect(handles).toEqual([0, 1, 2]);
  });

  it('Task 20: loadTextures uses concurrent worker pool honoring concurrency and preserving order', async () => {
    const renderer = mockRenderer();
    const deferred = new Map<string, { resolve: (h: number) => void }>();
    const started: string[] = [];
    (renderer.textureManager.loadTexture as any).mockImplementation(
      (url: string) =>
        new Promise<number>((resolve) => {
          started.push(url);
          deferred.set(url, { resolve });
        }),
    );
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), renderer);

    // concurrency: 4 starts all 4 fetches before the first resolves
    const p = engine.loadTextures(['1.png', '2.png', '3.png', '4.png'], { concurrency: 4 });
    expect(started).toEqual(['1.png', '2.png', '3.png', '4.png']);

    // Resolve out of order -> returned handles must match input url order
    deferred.get('4.png')!.resolve(40);
    deferred.get('2.png')!.resolve(20);
    deferred.get('1.png')!.resolve(10);
    deferred.get('3.png')!.resolve(30);
    expect(await p).toEqual([10, 20, 30, 40]);

    // Default concurrency = 6 across 8 URLs -> 6 start immediately, remaining 2 queue behind
    started.length = 0;
    deferred.clear();
    const progress: Array<[number, number]> = [];
    const eight = ['a.png', 'b.png', 'c.png', 'd.png', 'e.png', 'f.png', 'g.png', 'h.png'];
    const p8 = engine.loadTextures(eight, { onProgress: (l, t) => progress.push([l, t]) });
    expect(started).toHaveLength(6);
    deferred.get('a.png')!.resolve(1);
    await vi.waitFor(() => expect(started).toHaveLength(7));
    for (let i = 1; i < eight.length; i++) {
      deferred.get(eight[i])!.resolve(i + 1);
      await vi.waitFor(() => expect(progress.length).toBeGreaterThanOrEqual(i + 1));
    }
    expect(await p8).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(progress).toHaveLength(8);
    expect(progress[7]).toEqual([8, 8]);

    // concurrency: 0 clamps to min 1 (strictly 1 in flight at a time)
    started.length = 0;
    deferred.clear();
    const pMin = engine.loadTextures(['x.png', 'y.png'], { concurrency: 0 });
    expect(started).toEqual(['x.png']);
    deferred.get('x.png')!.resolve(101);
    await vi.waitFor(() => expect(started).toEqual(['x.png', 'y.png']));
    deferred.get('y.png')!.resolve(102);
    expect(await pMin).toEqual([101, 102]);
  });

  it('loadTexture throws when no renderer', async () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), null);
    await expect(engine.loadTexture('/test.png')).rejects.toThrow('no renderer');
  });

  it('stats returns current engine statistics', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    const s = engine.stats;
    expect(s.fps).toBe(0);
    expect(s.entityCount).toBe(0);
    expect(s.mode).toBe('C');
    expect(typeof s.tickCount).toBe('number');
    expect(typeof s.overflowCount).toBe('number');
  });

  it('stats.tickCount reads from render state', () => {
    const bridge = mockBridge();
    bridge.latestRenderState = makeRenderState({ tickCount: 42 });
    const engine = Hyperion.fromParts(defaultConfig(), bridge, mockRenderer());
    expect(engine.stats.tickCount).toBe(42);
  });

  it('stats includes frame timing fields', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    const s = engine.stats;
    expect(s).toHaveProperty('frameDt');
    expect(s).toHaveProperty('frameTimeAvg');
    expect(s).toHaveProperty('frameTimeMax');
  });

  it('stats.entityCount updates after spawn/destroy', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    const e = engine.spawn();
    expect(engine.stats.entityCount).toBe(1);
    e.destroy();
    expect(engine.stats.entityCount).toBe(0);
  });

  it('resize() updates camera orthographic projection', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    engine.resize(1920, 1080);
    expect(engine.cam.zoomLevel).toBe(1.0);
    const vp = engine.cam.viewProjection;
    const expectedWidth = 20 * (1920 / 1080);
    expect(vp[0]).toBeCloseTo(2 / expectedWidth, 6);
    expect(vp[5]).toBeCloseTo(2 / 20, 6);
    expect(vp[10]).toBeCloseTo(-1 / 1001, 6);
    expect(vp[14]).toBeCloseTo(1 / 1001, 6);
  });

  it('resize() preserves custom setOrthographic height, near/far, and zoom while scaling width by aspect', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    engine.cam.setOrthographic(1280, 720, -10, 500);
    engine.cam.zoom(2);
    engine.resize(1920, 1080);

    const vp16x9 = engine.cam.viewProjection;
    const expectedWidth16x9 = 720 * (1920 / 1080);
    expect(vp16x9[0]).toBeCloseTo(2 / (expectedWidth16x9 / 2), 6);
    expect(vp16x9[5]).toBeCloseTo(2 / (720 / 2), 6);
    expect(vp16x9[10]).toBeCloseTo(-1 / 510, 6);
    expect(vp16x9[14]).toBeCloseTo(10 / 510, 6);

    // Non-16:9 aspect scales width from custom height 720 while preserving height, near/far, and zoom
    engine.resize(900, 900);
    const vpSquare = engine.cam.viewProjection;
    expect(vpSquare[0]).toBeCloseTo(2 / (720 / 2), 6);
    expect(vpSquare[5]).toBeCloseTo(2 / (720 / 2), 6);
    expect(vpSquare[10]).toBeCloseTo(-1 / 510, 6);
    expect(vpSquare[14]).toBeCloseTo(10 / 510, 6);
  });

  it('resize() repaints once when paused in Mode B/C with latestRenderState, and skips repaint when unpaused', () => {
    const bridge = mockBridge();
    bridge.latestRenderState = makeRenderState();
    const renderer = mockRenderer();
    const engine = Hyperion.fromParts(defaultConfig(), bridge, renderer);

    engine.resize(1280, 720);
    expect(renderer.render).not.toHaveBeenCalled();

    engine.pause();
    engine.resize(1920, 1080);
    expect(renderer.render).toHaveBeenCalledTimes(1);
    expect(renderer.render).toHaveBeenCalledWith(bridge.latestRenderState, expect.anything(), 0, false);
  });

  it('resize() in Mode A syncs camera-update before posting bridge.resize so paused worker repaint sees updated projection', () => {
    const order: string[] = [];
    const bridge: EngineBridge = {
      ...mockBridge(),
      mode: ExecutionMode.FullIsolation,
      resize: vi.fn(() => { order.push('resize'); }),
      setCameraViewProjection: vi.fn(() => { order.push('camera-update'); }),
    };
    const engine = Hyperion.fromParts(defaultConfig(), bridge, null);
    try {
      engine.pause();
      engine.resize(1920, 1080);
      expect(order).toEqual(['camera-update', 'resize']);
    } finally {
      engine.destroy();
    }
  });

  it('compact() is callable', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    expect(() => engine.compact()).not.toThrow();
  });

  it('compact() accepts options', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    expect(() => engine.compact({ entityMap: true, textures: true })).not.toThrow();
  });

  it('onDeviceLost callback is stored in config', () => {
    const onLost = vi.fn();
    const config = { ...defaultConfig(), onDeviceLost: onLost };
    // Verify the type system accepts it and the callback is preserved.
    expect(config.onDeviceLost).toBe(onLost);
  });

  it('use installs a plugin with PluginContext', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    let receivedCtx: any = null;
    engine.use({
      name: 'test', version: '1.0.0',
      install: (ctx) => { receivedCtx = ctx; },
    });
    expect(engine.plugins.has('test')).toBe(true);
    expect(receivedCtx).toBeDefined();
    expect(receivedCtx.engine).toBe(engine);
    expect(receivedCtx.systems).toBeDefined();
    expect(receivedCtx.events).toBeDefined();
    expect(receivedCtx.rendering).toBeDefined();
    expect(receivedCtx.gpu).toBeDefined();
    expect(receivedCtx.storage).toBeDefined();
  });

  it('unuse calls cleanup returned from install', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    const cleanup = vi.fn();
    engine.use({ name: 'test', version: '1.0.0', install: () => cleanup });
    engine.unuse('test');
    expect(engine.plugins.has('test')).toBe(false);
    expect(cleanup).toHaveBeenCalled();
  });

  it('use with null renderer provides null rendering/gpu', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), null);
    let receivedCtx: any = null;
    engine.use({
      name: 'headless', version: '1.0.0',
      install: (ctx) => { receivedCtx = ctx; },
    });
    expect(receivedCtx.rendering).toBeNull();
    expect(receivedCtx.gpu).toBeNull();
    expect(receivedCtx.storage).toBeDefined();
  });

  it('destroy() cleans up all plugins', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    const cleanup = vi.fn();
    const plugin = { name: 'test', version: '1.0.0', install: () => cleanup };
    engine.use(plugin);
    engine.destroy();
    expect(cleanup).toHaveBeenCalled();
  });

  it('addHook/removeHook delegates to game loop', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    const hook = vi.fn();
    engine.addHook('preTick', hook);
    // Verify it's wired (testing indirectly via the loop is sufficient)
    engine.removeHook('preTick', hook);
  });

  it('selection getter returns SelectionManager from renderer', () => {
    const renderer = mockRenderer();
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), renderer);
    expect(engine.selection).toBe(renderer.selectionManager);
  });

  it('selection returns null when no renderer', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), null);
    expect(engine.selection).toBeNull();
  });

  it('enableOutlines delegates to renderer', () => {
    const renderer = mockRenderer();
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), renderer);
    const opts = { color: [1, 0, 0, 1] as [number, number, number, number], width: 3 };
    engine.enableOutlines(opts);
    expect(renderer.enableOutlines).toHaveBeenCalledWith(opts);
  });

  it('enableOutlines throws when no renderer', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), null);
    expect(() => engine.enableOutlines({ color: [1, 0, 0, 1], width: 3 })).toThrow('no renderer');
  });

  it('disableOutlines is callable without renderer', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), null);
    expect(() => engine.disableOutlines()).not.toThrow();
  });

  it('recompileShader delegates to renderer', () => {
    const renderer = mockRenderer();
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), renderer);
    engine.recompileShader('basic', 'new shader code');
    expect(renderer.recompileShader).toHaveBeenCalledWith('basic', 'new shader code');
  });

  it('recompileShader is safe without renderer', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), null);
    expect(() => engine.recompileShader('basic', 'code')).not.toThrow();
  });

  it('compressionFormat returns null when no renderer', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), null);
    expect(engine.compressionFormat).toBeNull();
  });
});

describe('Hyperion input', () => {
  it('engine.input is available', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    expect(engine.input).toBeDefined();
    expect(typeof engine.input.isKeyDown).toBe('function');
    expect(typeof engine.input.onKey).toBe('function');
    expect(typeof engine.input.onClick).toBe('function');
    engine.destroy();
  });

  it('engine.input.isKeyDown returns false initially', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    expect(engine.input.isKeyDown('Space')).toBe(false);
    engine.destroy();
  });

  it('destroy cleans up InputManager', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    engine.destroy();
    // Should not throw
  });
});

describe('Hyperion picking', () => {
  it('engine.picking exists', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    expect(engine.picking).toBeDefined();
    expect(typeof engine.picking.hitTest).toBe('function');
    engine.destroy();
  });

  it('hitTest returns null with no entities', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    const result = engine.picking.hitTest(400, 300);
    expect(result).toBeNull();
    engine.destroy();
  });

  it('hitTest never returns a light, whose bounding sphere is its range', () => {
    const bridge = mockBridge();
    const state = {
      entityCount: 1,
      transforms: new Float32Array(16),
      bounds: new Float32Array([0, 0, 0, 1e6]), // a light whose range covers the world
      renderMeta: new Uint32Array([0, 6]),     // primType 6 = Light2D
      texIndices: new Uint32Array(1),
      primParams: new Float32Array(8),
      entityIds: new Uint32Array([7]),
      listenerX: 0, listenerY: 0, listenerZ: 0, tickCount: 1,
    };
    Object.defineProperty(bridge, 'latestRenderState', { get: () => state });
    const config = { ...defaultConfig(), canvas: { width: 800, height: 600 } as HTMLCanvasElement };
    const engine = Hyperion.fromParts(config, bridge, mockRenderer());
    expect(engine.picking.hitTest(400, 300)).toBeNull();
    state.renderMeta[1] = 0; // the same sphere as a quad is hit
    expect(engine.picking.hitTest(400, 300)).toBe(7);
    engine.destroy();
  });

  it('hitTest operates in CSS pixel space matching InputManager on HiDPI (dpr = 2) canvases', () => {
    vi.stubGlobal('window', { devicePixelRatio: 2 });
    const bridge = mockBridge();
    const state = {
      entityCount: 1,
      transforms: new Float32Array(16),
      bounds: new Float32Array([0, 0, 0, 0.5]), // centered at world (0, 0)
      renderMeta: new Uint32Array([0, 0]),     // primType 0 = Quad
      texIndices: new Uint32Array(1),
      primParams: new Float32Array(8),
      entityIds: new Uint32Array([42]),
      listenerX: 0, listenerY: 0, listenerZ: 0, tickCount: 1,
    };
    Object.defineProperty(bridge, 'latestRenderState', { get: () => state });
    const canvas = {
      clientWidth: 400,
      clientHeight: 300,
      width: 800,
      height: 600,
    } as unknown as HTMLCanvasElement;
    const engine = Hyperion.fromParts({ ...defaultConfig(), canvas }, bridge, mockRenderer());
    // Set orthographic camera matching 400x300 / 800x600 aspect ratio (4:3)
    engine.resize(800, 600);

    // CSS center (200, 150) — exact coordinates emitted by InputManager pointerX/Y and onClick
    expect(engine.picking.hitTest(200, 150)).toBe(42);
    // Backing-store center (400, 300) is bottom-right edge in CSS space on DPR 2 -> miss
    expect(engine.picking.hitTest(400, 300)).toBeNull();

    // Verify end-to-end with InputManager CSS pointer events
    let clickedHit: number | null = null;
    engine.input.onClick((_button, x, y) => {
      clickedHit = engine.picking.hitTest(x, y);
    });
    engine.input.handlePointerDown(0, 200, 150);
    engine.input.handlePointerUp(0, 200, 150);
    expect(clickedHit).toBe(42);

    engine.destroy();
    vi.unstubAllGlobals();
  });

  it('hitTest falls back to backing-store viewportSize when canvas clientWidth/clientHeight are 0', () => {
    const bridge = mockBridge();
    const state = {
      entityCount: 1,
      transforms: new Float32Array(16),
      bounds: new Float32Array([0, 0, 0, 0.5]),
      renderMeta: new Uint32Array([0, 0]),
      texIndices: new Uint32Array(1),
      primParams: new Float32Array(8),
      entityIds: new Uint32Array([9]),
      listenerX: 0, listenerY: 0, listenerZ: 0, tickCount: 1,
    };
    Object.defineProperty(bridge, 'latestRenderState', { get: () => state });
    const canvas = {
      clientWidth: 0,
      clientHeight: 0,
      width: 800,
      height: 600,
    } as unknown as HTMLCanvasElement;
    const engine = Hyperion.fromParts({ ...defaultConfig(), canvas }, bridge, mockRenderer());
    expect(engine.picking.hitTest(400, 300)).toBe(9);
    engine.destroy();
  });
});

describe('Hyperion empty world', () => {
  it('still renders a frame when every entity is gone, or the last image stays on screen', () => {
    const bridge = mockBridge();
    (bridge as { latestRenderState: unknown }).latestRenderState = {
      entityCount: 0, transforms: new Float32Array(0), bounds: new Float32Array(0),
      renderMeta: new Uint32Array(0), texIndices: new Uint32Array(0), primParams: new Float32Array(0),
      entityIds: new Uint32Array(0), listenerX: 0, listenerY: 0, listenerZ: 0, tickCount: 1,
    };
    const renderer = mockRenderer();
    const engine = Hyperion.fromParts(defaultConfig(), bridge, renderer);
    (engine as unknown as { tick(dt: number): void }).tick(1 / 60);
    expect(renderer.render).toHaveBeenCalledTimes(1);
  });
});

describe('Hyperion immediate mode', () => {
  it('positionImmediate on spawned entity stores shadow state', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    const e = engine.spawn({ mode: '3d' });
    // positionImmediate should not throw and should send position through producer
    e.positionImmediate(10, 20, 30);
    e.destroy();
    engine.destroy();
  });

  it('spawned entity has immediate state wired through spawn', () => {
    const bridge = mockBridge();
    const engine = Hyperion.fromParts(defaultConfig(), bridge, mockRenderer());
    const e = engine.spawn({ mode: '3d' });
    // positionImmediate sends setPosition to the producer (verifies wiring)
    e.positionImmediate(5, 10, 15);
    expect(bridge.commandBuffer.setPosition).toHaveBeenCalledWith(e.id, 5, 10, 15);
    e.destroy();
    engine.destroy();
  });

  it('destroy clears all immediate state', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    const e = engine.spawn({ mode: '3d' });
    e.positionImmediate(1, 2, 3);
    // destroy should not throw even with active immediate overrides
    engine.destroy();
  });
});

describe('Hyperion audio', () => {
  it('audio getter returns AudioManager', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    expect(engine.audio).toBeInstanceOf(AudioManager);
  });

  it('audio getter returns same instance', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    expect(engine.audio).toBe(engine.audio);
  });

  it('forwards spatialConfig from config to AudioManager', () => {
    const cfg = defaultConfig();
    cfg.spatialConfig = { maxDistance: 250, rolloff: 25 };
    const engine = Hyperion.fromParts(cfg, mockBridge(), mockRenderer());
    expect((engine.audio as unknown as { spatialConfig: { maxDistance: number; rolloff: number } }).spatialConfig)
      .toMatchObject({ maxDistance: 250, rolloff: 25 });
  });
});

describe('Hyperion audio lifecycle', () => {
  it('destroy calls audioManager.destroy', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    const spy = vi.spyOn(engine.audio, 'destroy').mockResolvedValue(undefined);
    engine.destroy();
    expect(spy).toHaveBeenCalled();
  });

  it('pause suspends audio', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    const spy = vi.spyOn(engine.audio, 'suspend').mockResolvedValue(undefined);
    engine.pause();
    expect(spy).toHaveBeenCalled();
  });

  it('resume resumes audio', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    const spy = vi.spyOn(engine.audio, 'resume').mockResolvedValue(undefined);
    engine.resume();
    expect(spy).toHaveBeenCalled();
  });

  it('pause and resume forward setPaused to bridge (Task 12)', () => {
    const bridge = mockBridge();
    bridge.setPaused = vi.fn();
    const engine = Hyperion.fromParts(defaultConfig(), bridge, null);
    engine.pause();
    expect(bridge.setPaused).toHaveBeenLastCalledWith(true);
    engine.resume();
    expect(bridge.setPaused).toHaveBeenLastCalledWith(false);
  });
});

describe('Hyperion audio listener auto-update', () => {
  it('audio listener update function exists', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    expect(typeof engine.audio.setListenerPosition).toBe('function');
    engine.destroy();
  });

  function stubAudioContextGlobal() {
    const mockParam = (v: number) => ({
      value: v,
      setValueAtTime: vi.fn(),
      setTargetAtTime: vi.fn(function (this: { value: number }, target: number) {
        this.value = target;
      }),
    });
    const fakeCtx = () => ({
      state: 'running' as AudioContextState,
      currentTime: 0,
      destination: {} as AudioDestinationNode,
      createBufferSource: vi.fn(() => ({
        buffer: null,
        loop: false,
        playbackRate: mockParam(1),
        connect: vi.fn().mockReturnThis(),
        disconnect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
        onended: null,
      })),
      createGain: vi.fn(() => ({
        gain: mockParam(1),
        connect: vi.fn().mockReturnThis(),
        disconnect: vi.fn(),
      })),
      createStereoPanner: vi.fn(() => ({
        pan: mockParam(0),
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
    });
    vi.stubGlobal('AudioContext', vi.fn(function () {
      return fakeCtx();
    }));
  }

  it('tick() does not overwrite manual setListenerPosition(42, 7)', async () => {
    stubAudioContextGlobal();
    try {
      const bridge = mockBridge();
      const state = makeRenderState({ listenerX: 150, listenerY: 250 });
      (bridge as { latestRenderState: unknown }).latestRenderState = state;
      const engine = Hyperion.fromParts(defaultConfig(), bridge, mockRenderer());
      engine.cam.position(150, 250);
      engine.audio.init();
      const syncSpy = vi.spyOn(
        (engine.audio as unknown as { engine: { setListenerPosition: (x: number, y: number) => void } }).engine,
        'setListenerPosition',
      );

      engine.audio.setListenerPosition(42, 7);
      expect(engine.audio.autoFollowCamera).toBe(false);
      expect(syncSpy).toHaveBeenLastCalledWith(42, 7);

      syncSpy.mockClear();
      (bridge.commandBuffer.setListenerPosition as ReturnType<typeof vi.fn>).mockClear();
      (engine as unknown as { tick(dt: number): void }).tick(1 / 60);

      expect(syncSpy).not.toHaveBeenCalled();
      expect(bridge.commandBuffer.setListenerPosition).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('setAutoListenerFollow(false) stops camera overwrite in tick() until re-enabled', () => {
    stubAudioContextGlobal();
    try {
      const bridge = mockBridge();
      const state = makeRenderState({ listenerX: 100, listenerY: 200 });
      (bridge as { latestRenderState: unknown }).latestRenderState = state;
      const engine = Hyperion.fromParts(defaultConfig(), bridge, mockRenderer());
      engine.cam.position(100, 200);
      engine.audio.init();
      const syncSpy = vi.spyOn(
        (engine.audio as unknown as { engine: { setListenerPosition: (x: number, y: number) => void } }).engine,
        'setListenerPosition',
      );

      expect(engine.audio.autoFollowCamera).toBe(true);
      (engine as unknown as { tick(dt: number): void }).tick(1 / 60);
      expect(syncSpy).toHaveBeenLastCalledWith(100, 200);
      expect(engine.audio.autoFollowCamera).toBe(true);

      syncSpy.mockClear();
      (bridge.commandBuffer.setListenerPosition as ReturnType<typeof vi.fn>).mockClear();
      engine.audio.setAutoListenerFollow(false);
      expect(engine.audio.autoFollowCamera).toBe(false);
      (engine as unknown as { tick(dt: number): void }).tick(1 / 60);

      expect(syncSpy).not.toHaveBeenCalled();
      expect(bridge.commandBuffer.setListenerPosition).not.toHaveBeenCalled();

      engine.audio.setAutoListenerFollow(true);
      expect(engine.audio.autoFollowCamera).toBe(true);
      (engine as unknown as { tick(dt: number): void }).tick(1 / 60);
      expect(syncSpy).toHaveBeenLastCalledWith(100, 200);
      expect(bridge.commandBuffer.setListenerPosition).toHaveBeenCalledWith(100, 200, 0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('Hyperion memoryStats', () => {
  it('memoryStats returns defaults when no renderer', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), null);
    const mem = engine.memoryStats;
    expect(mem.wasmHeapBytes).toBe(0);
    expect(mem.gpuBufferBytes).toBe(0);
    expect(mem.entityMapUtilization).toBeGreaterThanOrEqual(0);
    expect(mem.entityMapCapacity).toBe(0);
    expect(mem.tierUtilization).toEqual([]);
  });

  it('memoryStats exposes bridge.entityMapCapacity', () => {
    const bridge = mockBridge();
    Object.defineProperty(bridge, 'entityMapCapacity', { get: () => 2048 });
    const engine = Hyperion.fromParts(defaultConfig(), bridge, null);
    expect(engine.memoryStats.entityMapCapacity).toBe(2048);
    engine.destroy();
  });
});

describe('Hyperion profiler', () => {
  it('enableProfiler/disableProfiler lifecycle', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    // enableProfiler should not throw even with mock canvas (no real parentElement)
    engine.enableProfiler({ position: 'top-right' });
    engine.disableProfiler();
  });

  it('enableProfiler is idempotent', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    engine.enableProfiler();
    engine.enableProfiler(); // second call is a no-op
    engine.disableProfiler();
  });

  it('disableProfiler is safe when not enabled', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    expect(() => engine.disableProfiler()).not.toThrow();
  });

  it('destroy cleans up profiler', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    engine.enableProfiler();
    engine.destroy(); // should not throw
  });
});

describe('Hyperion particles', () => {
  it('createParticleEmitter delegates to renderer.particleSystem', () => {
    const renderer = mockRenderer();
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), renderer);
    const handle = engine.createParticleEmitter({ maxParticles: 500 });
    expect(renderer.particleSystem.createEmitter).toHaveBeenCalled();
    expect(handle).toBe(1);
  });

  it('destroyParticleEmitter delegates to renderer.particleSystem', () => {
    const renderer = mockRenderer();
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), renderer);
    const handle = engine.createParticleEmitter({});
    engine.destroyParticleEmitter(handle);
    expect(renderer.particleSystem.destroyEmitter).toHaveBeenCalledWith(handle);
  });

  it('createParticleEmitter returns null when headless (no renderer)', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), null);
    expect(engine.createParticleEmitter({})).toBeNull();
  });
});

describe('Hyperion SystemViews', () => {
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

  it('sets SystemViews on GameLoop from GPURenderState after tick', () => {
    const bridge = mockBridge();
    const fakeState = {
      entityCount: 3,
      transforms: new Float32Array(48),
      bounds: new Float32Array(12),
      renderMeta: new Uint32Array(6),
      texIndices: new Uint32Array(3),
      primParams: new Float32Array(24),
      entityIds: new Uint32Array([10, 20, 30]),
      listenerX: 0, listenerY: 0, listenerZ: 0, tickCount: 1,
    };
    // Simulate bridge.tick populating latestRenderState (like real Mode C bridge)
    let renderState: any = null;
    (bridge.tick as any).mockImplementation(() => { renderState = fakeState; });
    Object.defineProperty(bridge, 'latestRenderState', { get: () => renderState });

    const engine = Hyperion.fromParts(defaultConfig(), bridge, null);
    const receivedViews: any[] = [];
    engine.addHook('postTick', (_dt, views) => { receivedViews.push(views); });

    engine.start();
    // Frame 1: tickFn sets SystemViews from fakeState.
    // postTick re-reads views after tickFn, so it sees fakeState immediately.
    rafCallbacks.shift()!(16.67);
    expect(receivedViews.length).toBe(1);
    const v = receivedViews[0];
    expect(v).toBeDefined();
    expect(v.entityCount).toBe(3);
    expect(v.transforms).toBe(fakeState.transforms);
    expect(v.bounds).toBe(fakeState.bounds);
    expect(v.texIndices).toBe(fakeState.texIndices);
    expect(v.renderMeta).toBe(fakeState.renderMeta);
    expect(v.primParams).toBe(fakeState.primParams);
    expect(v.entityIds).toBe(fakeState.entityIds);
    engine.destroy();
  });

  it('preTick sees previous frame views, postTick sees current frame views', () => {
    const bridge = mockBridge();
    const state1 = {
      entityCount: 1,
      transforms: new Float32Array(16),
      bounds: new Float32Array(4),
      renderMeta: new Uint32Array(2),
      texIndices: new Uint32Array(1),
      primParams: new Float32Array(8),
      entityIds: new Uint32Array([1]),
      listenerX: 0, listenerY: 0, listenerZ: 0, tickCount: 1,
    };
    const state2 = {
      entityCount: 2,
      transforms: new Float32Array(32),
      bounds: new Float32Array(8),
      renderMeta: new Uint32Array(4),
      texIndices: new Uint32Array(2),
      primParams: new Float32Array(16),
      entityIds: new Uint32Array([1, 2]),
      listenerX: 0, listenerY: 0, listenerZ: 0, tickCount: 2,
    };

    let callCount = 0;
    let renderState: any = null;
    (bridge.tick as any).mockImplementation(() => {
      callCount++;
      renderState = callCount === 1 ? state1 : state2;
    });
    Object.defineProperty(bridge, 'latestRenderState', { get: () => renderState });

    const engine = Hyperion.fromParts(defaultConfig(), bridge, null);
    const preViews: any[] = [];
    const postViews: any[] = [];
    engine.addHook('preTick', (_dt, v) => preViews.push(v));
    engine.addHook('postTick', (_dt, v) => postViews.push(v));

    engine.start();

    // Frame 1: tick sets state1. preTick sees undefined, postTick sees state1.
    rafCallbacks.shift()!(16.67);
    expect(preViews[0]).toBeUndefined();
    expect(postViews[0]?.entityCount).toBe(1);

    // Frame 2: tick sets state2. preTick sees state1, postTick sees state2.
    rafCallbacks.shift()!(33.34);
    expect(preViews[1]?.entityCount).toBe(1);
    expect(postViews[1]?.entityCount).toBe(2);

    // Frame 3: preTick sees state2, postTick also sees state2.
    rafCallbacks.shift()!(50.01);
    expect(preViews[2]?.entityCount).toBe(2);
    expect(postViews[2]?.entityCount).toBe(2);

    engine.destroy();
  });

  it('does not set SystemViews when latestRenderState is null', () => {
    const bridge = mockBridge();
    // latestRenderState stays null (default from mockBridge)
    const engine = Hyperion.fromParts(defaultConfig(), bridge, null);
    const receivedViews: any[] = [];
    engine.addHook('postTick', (_dt, views) => { receivedViews.push(views); });

    engine.start();
    rafCallbacks.shift()!(16.67);

    expect(receivedViews.length).toBe(1);
    expect(receivedViews[0]).toBeUndefined();
    engine.destroy();
  });
});

// LightingAPI.setQuality() is renderer-side only: nothing crosses the ring
// buffer. The facade hands the settings over on the next frame, once, and
// clears the flag — otherwise every frame would re-apply them.
describe('Hyperion lighting quality', () => {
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

  it('hands the quality to the renderer on the next frame, once per setQuality', () => {
    const bridge = mockBridge();
    const state = {
      entityCount: 1,
      transforms: new Float32Array(16),
      bounds: new Float32Array(4),
      renderMeta: new Uint32Array(2),
      texIndices: new Uint32Array(1),
      primParams: new Float32Array(8),
      entityIds: new Uint32Array([1]),
      listenerX: 0, listenerY: 0, listenerZ: 0, tickCount: 1,
    };
    Object.defineProperty(bridge, 'latestRenderState', { get: () => state });
    const renderer = mockRenderer();
    const engine = Hyperion.fromParts(defaultConfig(), bridge, renderer);

    engine.lighting.setQuality({ shadowSteps: 12 });
    engine.start();
    rafCallbacks.shift()!(16.67);
    expect(renderer.setLightingQuality).toHaveBeenCalledTimes(1);
    expect(renderer.setLightingQuality).toHaveBeenCalledWith(expect.objectContaining({ shadowSteps: 12 }));
    expect(engine.lighting._needsRebuild).toBe(false);

    rafCallbacks.shift()!(33.34);
    expect(renderer.setLightingQuality).toHaveBeenCalledTimes(1);
    engine.destroy();
  });

  it('Mode A (no renderer on this thread): hands the quality to the bridge, for the render worker', () => {
    const bridge = mockBridge();
    const toWorker = vi.fn();
    (bridge as EngineBridge).setLightingQuality = toWorker;
    const engine = Hyperion.fromParts(defaultConfig(), bridge, null);

    engine.lighting.setQuality({ shadowSteps: 12 });
    engine.start();
    rafCallbacks.shift()!(16.67);
    rafCallbacks.shift()!(33.34);
    expect(toWorker).toHaveBeenCalledTimes(1);
    expect(toWorker).toHaveBeenCalledWith(expect.objectContaining({ shadowSteps: 12 }));
    expect(engine.lighting._needsRebuild).toBe(false);
    engine.destroy();
  });

  it('enablePostProcessing forwards options to local renderer in Modes B/C and to bridge in Mode A', () => {
    const renderer = mockRenderer();
    const engineB = Hyperion.fromParts(defaultConfig(), mockBridge(), renderer);
    engineB.enablePostProcessing({ fxaa: false, tonemapping: 'aces' });
    expect(renderer.setPostProcessing).toHaveBeenCalledWith({ fxaa: false, tonemapping: 'aces' });
    engineB.destroy();

    const bridge = mockBridge();
    const toWorker = vi.fn();
    (bridge as EngineBridge).setPostProcessing = toWorker;
    const engineA = Hyperion.fromParts(defaultConfig(), bridge, null);
    engineA.enablePostProcessing({ fxaa: true, tonemapping: 'pbr-neutral' });
    expect(toWorker).toHaveBeenCalledWith({ fxaa: true, tonemapping: 'pbr-neutral' });
    engineA.destroy();
  });

  it("engine.lighting.groups reads the main-thread renderer's texture counts: a sprite light at or past its array's used layers is untextured (round step 8)", () => {
    const SPRITE_LIGHT = (6 | (4 << 11) | (0xffff << 16)) >>> 0;  // Light2D, LightType::Sprite, every layer
    const state = makeRenderState({
      entityCount: 1, renderMeta: new Uint32Array([0, SPRITE_LIGHT]), bounds: new Float32Array([0, 0, 0, 1]),
      primParams: new Float32Array(8), texIndices: new Uint32Array([(1 << 16) | 3]),  // primary tier 1, layer 3
    });
    const bridgeWith = (): EngineBridge => {
      const bridge = mockBridge();
      Object.defineProperty(bridge, 'latestRenderState', { get: () => state });
      return bridge;
    };
    const used = [1, 4, 0, 0, 0, 0, 0, 0];
    const renderer = mockRenderer();
    Object.assign(renderer.textureManager, { getLayerCount: (t: number) => used[t], getOverflowLayerCount: (t: number) => used[4 + t] });
    const engine = Hyperion.fromParts(defaultConfig(), bridgeWith(), renderer);
    engine.cam.setOrthographic(20, 20);
    expect(engine.lighting.groups!.untexturedSpriteLight, 'layer 3 below the 4 in use').toBe(false);
    used[1] = 3;
    expect(engine.lighting.groups!.untexturedSpriteLight, 'layer 3 at the count').toBe(true);
    const modeA = Hyperion.fromParts(defaultConfig(), bridgeWith(), null);
    modeA.cam.setOrthographic(20, 20);
    expect(modeA.lighting.groups!.untexturedSpriteLight, 'no renderer on this thread: layer 0 alone').toBe(false);
    engine.destroy();
    modeA.destroy();
  });
});

describe('Hyperion.create', () => {
  it('is an async static factory', () => {
    expect(typeof Hyperion.create).toBe('function');
  });
});

describe('debug API', () => {
  it('returns null when __DEV__ is false or undefined (production / unconfigured runtime)', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), null);
    vi.stubGlobal('__DEV__', false);
    try {
      expect(engine.debug).toBeNull();
      vi.stubGlobal('__DEV__', undefined);
      expect(engine.debug).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('probe and readEntityTransforms reject without a main-thread renderer (Mode A, headless)', async () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), null);
    await expect(engine.debug!.probe({ target: 'scene-hdr', uv: [[0.5, 0.5]] })).rejects.toThrow(/renderer/);
    await expect(engine.debug!.readEntityTransforms()).rejects.toThrow(/renderer/);
  });

  it('probe rejects while the engine is paused: no frame would serve it', async () => {
    const renderer = mockRenderer();
    (renderer as { debugProbe: unknown }).debugProbe = { pixels: vi.fn(), transforms: vi.fn() };
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), renderer);
    engine.pause();
    await expect(engine.debug!.probe({ target: 'scene-hdr', uv: [[0.5, 0.5]] })).rejects.toThrow(/paused/);
    await expect(engine.debug!.readEntityTransforms()).rejects.toThrow(/paused/);
  });

  it('probe and readEntityTransforms delegate to the renderer debug probe', async () => {
    const renderer = mockRenderer();
    const pixels = { values: [[1, 2, 3, 4]] };
    const rows = { entityCount: 0 };
    (renderer as { debugProbe: unknown }).debugProbe = {
      pixels: vi.fn(async () => pixels),
      transforms: vi.fn(async () => rows),
    };
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), renderer);
    const request = { target: 'swapchain' as const, world: [[1, 2]] as [number, number][] };
    expect(await engine.debug!.probe(request)).toBe(pixels);
    expect(renderer.debugProbe!.pixels).toHaveBeenCalledWith(request);
    expect(await engine.debug!.readEntityTransforms()).toBe(rows);
  });

  it('readTransparentSort rejects without a main-thread dev renderer (Mode A, headless, production renderer)', async () => {
    const headless = Hyperion.fromParts(defaultConfig(), mockBridge(), null);
    await expect(headless.debug!.readTransparentSort()).rejects.toThrow(/renderer/);
    // A renderer without the sort probe (a production build) answers the same.
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    await expect(engine.debug!.readTransparentSort()).rejects.toThrow(/renderer/);
  });

  it('readTransparentSort rejects while the engine is paused: no frame would serve it', async () => {
    const renderer = mockRenderer();
    const request = vi.fn();
    (renderer as { sortProbe: unknown }).sortProbe = { request };
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), renderer);
    engine.pause();
    await expect(engine.debug!.readTransparentSort()).rejects.toThrow(/paused/);
    expect(request).not.toHaveBeenCalled();
  });

  it("textureTiers reports the texture manager's layer counts per tier, and null without a main-thread renderer (round step 8)", () => {
    expect(Hyperion.fromParts(defaultConfig(), mockBridge(), null).debug!.textureTiers()).toBeNull();
    const renderer = mockRenderer();
    Object.assign(renderer.textureManager, {
      compressedFormat: 'bc7-rgba-unorm',
      getLayerCount: (t: number) => t,
      getAllocatedLayers: (t: number) => 16 * t,
      getOverflowLayerCount: (t: number) => 2 + t,
      getOverflowAllocatedLayers: (t: number) => (t === 0 ? 16 : 0),
    });
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), renderer);
    expect(engine.debug!.textureTiers()).toEqual({
      compressedFormat: 'bc7-rgba-unorm',
      tiers: [
        { size: 64, layers: 0, allocated: 0, overflowLayers: 2, overflowAllocated: 16 },
        { size: 128, layers: 1, allocated: 16, overflowLayers: 3, overflowAllocated: 0 },
        { size: 256, layers: 2, allocated: 32, overflowLayers: 4, overflowAllocated: 0 },
        { size: 512, layers: 3, allocated: 48, overflowLayers: 5, overflowAllocated: 0 },
      ],
    });
  });

  it('readTransparentSort delegates to the renderer sort probe', async () => {
    const renderer = mockRenderer();
    const readback = { n: 3 };
    (renderer as { sortProbe: unknown }).sortProbe = { request: vi.fn(async () => readback) };
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), renderer);
    expect(await engine.debug!.readTransparentSort()).toBe(readback);
  });

  it('startRecording / stopRecording returns a CommandTape', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), null);
    engine.debug!.startRecording();
    engine.spawn();
    const tape = engine.debug!.stopRecording();
    expect(tape).toBeDefined();
    expect(tape!.version).toBe(2);
    expect(tape!.entries.length).toBeGreaterThanOrEqual(1);
    engine.destroy();
  });

  it('stopRecording returns null when not recording', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), null);
    expect(engine.debug!.stopRecording()).toBeNull();
    engine.destroy();
  });

  it('isRecording reflects state', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), null);
    expect(engine.debug!.isRecording).toBe(false);
    engine.debug!.startRecording();
    expect(engine.debug!.isRecording).toBe(true);
    engine.debug!.stopRecording();
    expect(engine.debug!.isRecording).toBe(false);
    engine.destroy();
  });

  it('startRecording stamps FIXED_TIMESTEP, wasmFeatures, and physicsConfig only when physics2d is enabled (U4)', () => {
    const coreBridge = {
      ...mockBridge(),
      wasmFeatures: { physics2d: false, devTools: true, physicsDebug: false },
    };
    const coreEngine = Hyperion.fromParts(defaultConfig(), coreBridge, null);
    coreEngine.debug!.startRecording();
    const coreTape = coreEngine.debug!.stopRecording()!;
    expect(coreTape.tickRate).toBe(FIXED_TIMESTEP);
    expect(coreTape.wasmFeatures).toEqual({ physics2d: false, devTools: true, physicsDebug: false });
    expect('physicsConfig' in coreTape).toBe(false);
    coreEngine.destroy();

    const physBridge = {
      ...mockBridge(),
      wasmFeatures: { physics2d: true, devTools: true, physicsDebug: true },
    };
    const physEngine = Hyperion.fromParts(
      { ...defaultConfig(), physics: '2d', physicsConfig: { unitsPerMeter: 10, gravity: { x: 1, y: -20 } } },
      physBridge,
      null,
    );
    physEngine.debug!.startRecording();
    const physTape = physEngine.debug!.stopRecording()!;
    expect(physTape.wasmFeatures).toEqual({ physics2d: true, devTools: true, physicsDebug: true });
    expect(physTape.physicsConfig).toEqual({ unitsPerMeter: 10, gravity: { x: 1, y: -20 } });
    physEngine.destroy();
  });

  describe('GPU profiling', () => {
    it('delegates to the renderer when one is present', () => {
      const renderer = mockRenderer();
      renderer.enableGpuProfiling = vi.fn(() => true);
      renderer.getGpuTimings = vi.fn(() => [
        { name: 'forward', averageMs: 1.5, lastMs: 1.4, sampleCount: 120 },
      ]);
      const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), renderer);

      expect(engine.enableGpuProfiling()).toBe(true);
      expect(engine.getGpuTimings()[0].name).toBe('forward');
      engine.disableGpuProfiling();
      expect(renderer.disableGpuProfiling).toHaveBeenCalled();
      engine.destroy();
    });

    it('degrades to a no-op without a renderer (headless, or Mode A main thread)', () => {
      const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), null);
      expect(engine.gpuProfilingSupported).toBe(false);
      expect(engine.enableGpuProfiling()).toBe(false);
      expect(engine.getGpuTimings()).toEqual([]);
      expect(() => engine.disableGpuProfiling()).not.toThrow();
      engine.destroy();
    });

    it('mirrors the renderer\'s support flag in both directions', () => {
      const unsupported = mockRenderer();  // gpuProfilingSupported: false
      const a = Hyperion.fromParts(defaultConfig(), mockBridge(), unsupported);
      expect(a.gpuProfilingSupported).toBe(false);
      a.destroy();

      // gpuProfilingSupported is readonly on the interface, so override it at
      // construction rather than by assignment.
      const supported: Renderer = { ...mockRenderer(), gpuProfilingSupported: true };
      const b = Hyperion.fromParts(defaultConfig(), mockBridge(), supported);
      expect(b.gpuProfilingSupported).toBe(true);
      b.destroy();
    });

    it('reports the GPU frame span from the renderer', () => {
      const renderer = mockRenderer();
      renderer.getGpuFrameTiming = vi.fn(() => ({ averageMs: 3.2, lastMs: 3.1, sampleCount: 120 }));
      const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), renderer);
      expect(engine.getGpuFrameTiming()).toEqual({ averageMs: 3.2, lastMs: 3.1, sampleCount: 120 });
      engine.destroy();
    });

    it('has no frame span without a renderer (headless, or Mode A main thread)', () => {
      const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), null);
      expect(engine.getGpuFrameTiming()).toBeNull();
      engine.destroy();
    });
  });
});

describe('Hyperion entity id reuse (step 1b)', () => {
  /**
   * A bridge with a real producer and ring buffer whose "engine" consumes
   * every written byte on each tick and acknowledges it, like Mode C.
   */
  function fakeEngineBridge() {
    const sab = new SharedArrayBuffer(32 + 64 * 1024);
    const commandBuffer = new BackpressuredProducer(new RingBufferProducer(sab));
    const ticks = new TickSequencer();
    const control = { fixedTicksPerFrame: 1 };
    let fixedTicks = 0;
    const bridge: EngineBridge = {
      mode: ExecutionMode.SingleThread,
      commandBuffer,
      tick: () => {
        commandBuffer.flush();
        const seq = ticks.send();
        extractUnread(sab);
        fixedTicks += control.fixedTicksPerFrame;
        ticks.ack(seq, fixedTicks);
      },
      ready: async () => {},
      destroy: () => {},
      latestRenderState: null,
      get nextTickSeq() { return ticks.nextSeq; },
      get processed() { return ticks.processed; },
    };
    return { bridge, control };
  }

  function engineWithIds(maxId: number) {
    const { bridge, control } = fakeEngineBridge();
    const renderer = mockRenderer();
    const engine = Hyperion.fromParts(defaultConfig(), bridge, renderer);
    (engine as unknown as { ids: EntityIdAllocator }).ids = new EntityIdAllocator(maxId);
    const tick = () => (engine as unknown as { tick(dt: number): void }).tick(1 / 60);
    return { engine, bridge, renderer, control, tick };
  }

  it('hands a destroyed id out again only after its despawn was processed and a later fixed tick ran', () => {
    const { engine, tick } = engineWithIds(1);
    const a = engine.spawn();
    engine.spawn();
    expect(() => engine.spawn()).toThrow(/id space exhausted/);
    a.destroy();
    expect(() => engine.spawn()).toThrow(/id space exhausted/);
    tick(); // despawn written and processed
    expect(() => engine.spawn()).toThrow(/id space exhausted/);
    tick(); // a later fixed tick
    expect(engine.spawn().id).toBe(a.id);
  });

  it('frames without a fixed tick keep the id in quarantine', () => {
    const { engine, control, tick } = engineWithIds(0);
    engine.spawn().destroy();
    tick();
    control.fixedTicksPerFrame = 0;
    tick();
    tick();
    expect(() => engine.spawn()).toThrow(/id space exhausted/);
    control.fixedTicksPerFrame = 1;
    tick();
    expect(engine.spawn().id).toBe(0);
  });

  it('the entity that reuses an id inherits no selection, immediate position, emitter or sensor callback', () => {
    const { engine, renderer, tick } = engineWithIds(0);
    const released = vi.fn();
    (engine as unknown as { eventBus: { on(e: string, f: (d: unknown) => void): void } }).eventBus.on('entity:released', released);
    const forgetSensors = vi.spyOn(engine.physics, '_forgetEntity');
    const a = engine.spawn({ mode: '3d' });
    engine.selection!.select(a.id);
    a.positionImmediate(1, 2, 3);
    engine.createParticleEmitter({}, a.id);
    engine.physics.onSensorEnter(a.id, vi.fn());

    a.destroy();
    expect(engine.selection!.isSelected(a.id)).toBe(false);
    expect((engine as unknown as { immediateState: { has(id: number): boolean } }).immediateState.has(a.id)).toBe(false);
    expect(renderer.particleSystem.forgetEntity).toHaveBeenCalledWith(a.id);
    expect(forgetSensors).not.toHaveBeenCalled(); // the last sensor exit is still to come

    tick();
    tick();
    expect(forgetSensors).toHaveBeenCalledWith(a.id);
    expect(released).toHaveBeenCalledWith(a.id);
    expect(engine.spawn().id).toBe(a.id);
    expect(engine.selection!.isSelected(a.id)).toBe(false);
  });

  it('state set on an id while it is in quarantine does not reach the entity that reuses it', () => {
    const { engine, renderer, tick } = engineWithIds(0);
    const a = engine.spawn();
    a.destroy();
    engine.selection!.select(a.id); // e.g. a hitTest on the previous frame's state
    engine.createParticleEmitter({}, a.id);
    tick();
    tick();
    const b = engine.spawn();
    expect(b.id).toBe(a.id);
    expect(engine.selection!.isSelected(b.id)).toBe(false);
    expect(renderer.particleSystem.forgetEntity).toHaveBeenLastCalledWith(b.id);
    expect(renderer.particleSystem.forgetEntity).toHaveBeenCalledTimes(2);
  });

  it('state set on an id while it waits in the pool does not reach the entity that reuses it', () => {
    const { engine, tick } = engineWithIds(0);
    const a = engine.spawn();
    a.destroy();
    tick();
    tick(); // released: in the pool now
    engine.selection!.select(a.id);
    const b = engine.raw.spawn();
    expect(b).toBe(a.id);
    expect(engine.selection!.isSelected(b)).toBe(false);
  });

  it('raw.despawn: an id owned by a live handle throws, a double despawn is a no-op', () => {
    const { engine, bridge } = engineWithIds(9);
    const despawn = vi.spyOn(bridge.commandBuffer, 'despawnEntity');
    const h = engine.spawn();
    expect(() => engine.raw.despawn(h.id)).toThrow(/EntityHandle/);
    const r = engine.raw.spawn();
    engine.raw.despawn(r);
    engine.raw.despawn(r);
    engine.raw.despawn(7); // never allocated
    expect(despawn).toHaveBeenCalledTimes(1);
    expect(despawn).toHaveBeenCalledWith(r);
  });

  it('a raw id goes through the same quarantine', () => {
    const { engine, tick } = engineWithIds(0);
    const r = engine.raw.spawn();
    engine.raw.despawn(r);
    expect(() => engine.spawn()).toThrow(/id space exhausted/);
    tick();
    tick();
    expect(engine.spawn().id).toBe(r);
  });

  it('refuses a SetParent to an id in quarantine', () => {
    const { engine, bridge } = engineWithIds(9);
    const setParent = vi.spyOn(bridge.commandBuffer, 'setParent');
    const parent = engine.spawn();
    const child = engine.spawn();
    parent.destroy();
    child.parent(parent.id);
    expect(setParent).toHaveLastReturnedWith(false);
  });
});

describe('Hyperion.create build selection, fallback chain, and wasmFeatures (step 8b, Task 7, P3)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.mocked(createWorkerBridge).mockReset();
    vi.mocked(createDirectBridge).mockReset();
    vi.mocked(createFullIsolationBridge).mockReset();
  });

  function stubEnv() {
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('SharedArrayBuffer', SharedArrayBuffer);
  }

  function fakeCanvas(): HTMLCanvasElement {
    return {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as HTMLCanvasElement;
  }

  function okBridge(mode: ExecutionMode, features = { physics2d: false, devTools: false, physicsDebug: false }): EngineBridge {
    const b = mockBridge();
    b.mode = mode;
    (b as { wasmFeatures?: unknown }).wasmFeatures = features;
    return b;
  }

  it('Mode B failing to start (WorkerStartError) falls back to Mode C with the same build and physicsConfig', async () => {
    stubEnv();
    const physicsConfig = { unitsPerMeter: 100, gravity: { x: 0, y: -981 } };
    const bFail = okBridge(ExecutionMode.PartialIsolation);
    bFail.ready = vi.fn(async () => { throw new WorkerStartError('worker dead'); });
    const cOk = okBridge(ExecutionMode.SingleThread, { physics2d: true, devTools: false, physicsDebug: false });

    vi.mocked(createWorkerBridge).mockReturnValueOnce(bFail);
    vi.mocked(createDirectBridge).mockResolvedValueOnce(cOk);

    const engine = await Hyperion.create({
      canvas: fakeCanvas(),
      preferredMode: 'B',
      physics: '2d',
      physicsConfig,
      headless: true,
    });
    try {
      expect(bFail.destroy).toHaveBeenCalledTimes(1);
      expect(createWorkerBridge).toHaveBeenCalledWith(expect.objectContaining({ build: 'physics', physicsConfig }));
      expect(createDirectBridge).toHaveBeenCalledWith(undefined, expect.objectContaining({ build: 'physics', physicsConfig }));
      expect(engine.wasmFeatures).toEqual({ physics2d: true, devTools: false, physicsDebug: false });
    } finally {
      engine.destroy();
    }
  });

  it('rethrows WasmBuildError from Mode B at once and never tries Mode C', async () => {
    stubEnv();
    const bFail = okBridge(ExecutionMode.PartialIsolation);
    const buildErr = new WasmBuildError({
      build: 'physics', reason: 'load', specifier: '../wasm-physics/hyperion_core.wasm', npmScript: 'build:wasm:physics',
    });
    bFail.ready = vi.fn(async () => { throw buildErr; });
    vi.mocked(createWorkerBridge).mockReturnValueOnce(bFail);

    await expect(
      Hyperion.create({ canvas: fakeCanvas(), preferredMode: 'B', physics: '2d', headless: true }),
    ).rejects.toBe(buildErr);
    expect(bFail.destroy).toHaveBeenCalledTimes(1);
    expect(createDirectBridge).not.toHaveBeenCalled();
  });

  it('passes { build, physicsConfig } to the last-resort Mode C bridge as well', async () => {
    stubEnv();
    const physicsConfig = { unitsPerMeter: 2, gravity: { x: 0, y: -19.62 } };
    const bFail = okBridge(ExecutionMode.PartialIsolation);
    bFail.ready = vi.fn(async () => { throw new WorkerStartError('B down'); });
    const cChainFail = okBridge(ExecutionMode.SingleThread);
    cChainFail.ready = vi.fn(async () => { throw new WorkerStartError('C chain down'); });
    const cLast = okBridge(ExecutionMode.SingleThread, { physics2d: true, devTools: false, physicsDebug: false });

    vi.mocked(createWorkerBridge).mockReturnValueOnce(bFail);
    vi.mocked(createDirectBridge)
      .mockResolvedValueOnce(cChainFail)
      .mockResolvedValueOnce(cLast);

    const engine = await Hyperion.create({
      canvas: fakeCanvas(),
      preferredMode: 'B',
      physics: '2d',
      physicsConfig,
      headless: true,
    });
    try {
      expect(createDirectBridge).toHaveBeenNthCalledWith(2, undefined, expect.objectContaining({ build: 'physics', physicsConfig }));
    } finally {
      engine.destroy();
    }
  });

  it('rejects physics: 2d with WasmBuildError missing-feature when physics2d is false, and warns when physics2d loaded unrequested', async () => {
    stubEnv();
    const cCore = okBridge(ExecutionMode.SingleThread, { physics2d: false, devTools: false, physicsDebug: false });
    vi.mocked(createDirectBridge).mockResolvedValueOnce(cCore);

    await expect(
      Hyperion.create({ canvas: fakeCanvas(), preferredMode: 'C', physics: '2d', headless: true }),
    ).rejects.toMatchObject({
      name: 'WasmBuildError',
      build: 'physics',
      reason: 'missing-feature',
      npmScript: 'build:wasm:physics',
    });
    expect(cCore.destroy).toHaveBeenCalledTimes(1);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cPhys = okBridge(ExecutionMode.SingleThread, { physics2d: true, devTools: false, physicsDebug: false });
    vi.mocked(createDirectBridge).mockResolvedValueOnce(cPhys);
    const engine = await Hyperion.create({ canvas: fakeCanvas(), preferredMode: 'C', physics: false, headless: true });
    try {
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      engine.destroy();
    }
  });
});

function makeSensorExitFrame(entityA: number, entityB: number, removed: number): PhysicsFrame {
  const collisions = new ArrayBuffer(12);
  const dv = new DataView(collisions);
  dv.setUint32(0, entityA, true);
  dv.setUint32(4, entityB, true);
  dv.setUint8(8, 1); // stopped
  dv.setUint8(9, 1); // is_sensor
  dv.setUint8(10, removed);
  return {
    collisions,
    contactForces: new ArrayBuffer(0),
    characters: new ArrayBuffer(0),
  };
}

describe('Hyperion physics wiring (Task 8)', () => {
  it('ticks in exact order: drain -> bridge.tick -> drain -> ids.advance (sensor exit before entity:released)', () => {
    const sab = new SharedArrayBuffer(32 + 64 * 1024);
    const commandBuffer = new BackpressuredProducer(new RingBufferProducer(sab));
    const ticks = new TickSequencer();
    const order: string[] = [];
    let pendingFrames: PhysicsFrame[] = [];
    let tickCount = 0;

    const bridge: any = {
      mode: ExecutionMode.SingleThread,
      commandBuffer,
      wasmFeatures: { physics2d: true, devTools: false, physicsDebug: false },
      latestRenderState: null,
      ready: vi.fn(async () => {}),
      destroy: vi.fn(),
      get nextTickSeq() { return ticks.nextSeq; },
      get processed() { return ticks.processed; },
      takePhysicsFrames: vi.fn(() => {
        const out = pendingFrames;
        pendingFrames = [];
        return out;
      }),
      tick: vi.fn(() => {
        order.push('bridge.tick');
        commandBuffer.flush();
        const seq = ticks.send();
        extractUnread(sab);
        tickCount += 1;
        ticks.ack(seq, tickCount);
        // Enqueue post-tick frame produced on the tick that drains before ids.advance releases sensorId
        if (tickCount === 2) {
          pendingFrames.push(makeSensorExitFrame(0, 99, 1));
        }
      }),
    };

    const engine = Hyperion.fromParts(defaultConfig(), bridge, mockRenderer());
    commandBuffer.setDespawnWrittenListener((id) =>
      (engine as any).ids.written(id, ticks.nextSeq));
    const sensor = engine.spawn();
    const other = engine.spawn();
    const sensorId = sensor.id;

    engine.physics.onSensorExit(other.id, () => order.push('pre-drain:other'));
    engine.physics.onSensorExit(sensorId, () => order.push('post-drain:sensor'));
    (engine as unknown as { eventBus: { on(e: string, f: (d: unknown) => void): void } })
      .eventBus.on('entity:released', (id) => order.push(`entity:released:${id}`));

    sensor.destroy();
    // Tick 1 consumes the despawn (sets quarantine target tickCount).
    (engine as any).tick(1 / 60);
    // Queue a pre-tick frame before Tick 2, and Tick 2 produces the post-tick sensor exit before ids.advance releases sensorId.
    pendingFrames.push(makeSensorExitFrame(other.id, 77, 0));
    (engine as any).tick(1 / 60);

    expect(order).toEqual([
      'bridge.tick',
      'pre-drain:other',
      'bridge.tick',
      'post-drain:sensor',
      `entity:released:${sensorId}`,
    ]);
  });

  it('destroy() inside first drain stops before bridge.tick and renderer.render', () => {
    const bridge = mockBridge() as any;
    const renderer = mockRenderer();
    bridge.wasmFeatures = { physics2d: true, devTools: false, physicsDebug: false };
    bridge.latestRenderState = makeRenderState({ entityCount: 0 });
    const pending = [makeSensorExitFrame(1, 2, 0)];
    bridge.takePhysicsFrames = vi.fn(() => pending.splice(0));

    const engine = Hyperion.fromParts(defaultConfig(), bridge, renderer);
    engine.physics.onSensorExit(1, () => {
      engine.destroy();
    });

    (engine as any).tick(1 / 60);
    expect(bridge.tick).not.toHaveBeenCalled();
    expect(renderer.render).not.toHaveBeenCalled();
  });

  it('destroy() inside second drain stops before ids.advance and renderer.render', () => {
    const sab = new SharedArrayBuffer(32 + 64 * 1024);
    const commandBuffer = new BackpressuredProducer(new RingBufferProducer(sab));
    const renderer = mockRenderer();
    const ticks = new TickSequencer();
    const pending: PhysicsFrame[] = [];
    let tickCount = 0;

    const bridge: any = {
      mode: ExecutionMode.SingleThread,
      commandBuffer,
      wasmFeatures: { physics2d: true, devTools: false, physicsDebug: false },
      latestRenderState: makeRenderState({ entityCount: 0 }),
      ready: vi.fn(async () => {}),
      destroy: vi.fn(),
      get nextTickSeq() { return ticks.nextSeq; },
      get processed() { return ticks.processed; },
      takePhysicsFrames: vi.fn(() => pending.splice(0)),
      tick: vi.fn(() => {
        commandBuffer.flush();
        const seq = ticks.send();
        extractUnread(sab);
        tickCount += 1;
        ticks.ack(seq, tickCount);
        if (tickCount === 2) {
          pending.push(makeSensorExitFrame(0, 99, 1));
        }
      }),
    };

    const engine = Hyperion.fromParts(defaultConfig(), bridge, renderer);
    commandBuffer.setDespawnWrittenListener((id) =>
      (engine as any).ids.written(id, ticks.nextSeq));
    const s = engine.spawn();
    const released = vi.fn();
    (engine as unknown as { eventBus: { on(e: string, f: (d: unknown) => void): void } })
      .eventBus.on('entity:released', released);
    engine.physics.onSensorExit(s.id, () => {
      engine.destroy();
    });
    s.destroy();

    // Tick 1 processes despawn and renders normally.
    (engine as any).tick(1 / 60);
    expect(renderer.render).toHaveBeenCalledTimes(1);

    // Tick 2 triggers post-tick sensor exit which calls destroy() before ids.advance and render.
    (engine as any).tick(1 / 60);
    expect(bridge.tick).toHaveBeenCalledTimes(2);
    expect(released).not.toHaveBeenCalled();
    expect(renderer.render).toHaveBeenCalledTimes(1);
  });

  it('P14: core build ignores SetPhysicsDebugRender (47) and emits one dev warning total across all physics uses', async () => {
    const sab = new SharedArrayBuffer(128 + 1024);
    const commandBuffer = new BackpressuredProducer(new RingBufferProducer(sab));
    const bridge: EngineBridge = {
      mode: ExecutionMode.SingleThread,
      commandBuffer,
      wasmFeatures: { physics2d: false, devTools: false, physicsDebug: false },
      tick: vi.fn(),
      ready: vi.fn(async () => {}),
      destroy: vi.fn(),
      latestRenderState: null,
    };

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const engine = Hyperion.fromParts(defaultConfig(), bridge, mockRenderer());

      // Opcode 47 (SetPhysicsDebugRender) and 50 (SetBoundingRadius) must NOT warn.
      commandBuffer.writeCommand(CommandType.SetPhysicsDebugRender, 0, new Uint8Array([1]));
      commandBuffer.writeCommand(CommandType.SetBoundingRadius, 1, new Float32Array([10]));
      expect(warn).not.toHaveBeenCalled();

      // First real physics use: write a PHYSICS_ONLY command -> warns once.
      commandBuffer.writeCommand(CommandType.CreateRigidBody, 1, new Uint8Array([0]));
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toMatch(/core.*physics: 'lite' or '2d'/);

      // Subsequent physics uses of every kind must warn 0 additional times.
      engine.physics.isGrounded(1);
      engine.physics.isSlidingDownSlope(1);
      engine.physics.onCollisionStart(vi.fn());
      engine.physics.enableEvents(1, true, true);
      engine.physics.setGravity(0, -10);
      await expect(engine.physics.raycast(0, 0, 1, 0, 10)).rejects.toThrow(/core.*physics: '2d'/);
      await expect(engine.physics.queryAABB(0, 0, 1, 1)).rejects.toThrow(/core.*physics: '2d'/);
      await expect(engine.physics.queryCircle(0, 0, 1)).rejects.toThrow(/core.*physics: '2d'/);
      expect(warn).toHaveBeenCalledTimes(1);

      // Separate engine whose VERY FIRST use is a rejected query also warns once.
      const sab2 = new SharedArrayBuffer(128 + 1024);
      const bp2 = new BackpressuredProducer(new RingBufferProducer(sab2));
      const engine2 = Hyperion.fromParts(
        defaultConfig(),
        { ...bridge, commandBuffer: bp2 },
        mockRenderer(),
      );
      await expect(engine2.physics.queryCircle(0, 0, 5)).rejects.toThrow(/core.*physics: '2d'/);
      bp2.writeCommand(CommandType.SetGravity, 0, new Float32Array([0, -10]));
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('Hyperion Mode B Task 10 integration', () => {
  it('destroy() settles pending stateHash with null and pending physics query with AbortError', async () => {
    class LocalWorker {
      static instances: LocalWorker[] = [];
      onmessage: ((e: { data: unknown }) => void) | null = null;
      onerror: ((e: unknown) => void) | null = null;
      onmessageerror: ((e: unknown) => void) | null = null;
      postMessage = vi.fn();
      constructor(_u: URL, _o?: unknown) {
        LocalWorker.instances.push(this);
      }
      terminate() {}
      deliver(data: unknown) {
        this.onmessage?.({ data });
      }
    }

    vi.stubGlobal('Worker', LocalWorker);
    vi.stubGlobal('crossOriginIsolated', true);
    try {
      const bridge = createWorkerBridge({ build: 'physics' });
      const worker = LocalWorker.instances.at(-1)!;
      worker.deliver({
        type: 'ready',
        features: { physics2d: true, devTools: true, physicsDebug: false },
      });
      await bridge.ready();

      const engine = Hyperion.fromParts(
        { ...defaultConfig(), physics: '2d' },
        bridge,
        null,
      );

      const pendingHash = engine.debug!.stateHash();
      const pendingQuery = engine.physics.raycast(0, 0, 1, 0, 50);

      engine.destroy();

      await expect(pendingHash).resolves.toBeNull();
      await expect(pendingQuery).rejects.toSatisfy(
        (e: unknown) => e instanceof DOMException && e.name === 'AbortError',
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('dispatches multiple worker tick-done frames FIFO before the next bridge.tick', async () => {
    class LocalWorker {
      static instances: LocalWorker[] = [];
      onmessage: ((e: { data: unknown }) => void) | null = null;
      onerror: ((e: unknown) => void) | null = null;
      onmessageerror: ((e: unknown) => void) | null = null;
      postMessage = vi.fn();
      constructor(_u: URL, _o?: unknown) {
        LocalWorker.instances.push(this);
      }
      terminate() {}
      deliver(data: unknown) {
        this.onmessage?.({ data });
      }
    }

    vi.stubGlobal('Worker', LocalWorker);
    vi.stubGlobal('crossOriginIsolated', true);
    try {
      const bridge = createWorkerBridge({ build: 'physics' });
      const worker = LocalWorker.instances.at(-1)!;
      worker.deliver({
        type: 'ready',
        features: { physics2d: true, devTools: false, physicsDebug: false },
      });
      await bridge.ready();

      const engine = Hyperion.fromParts(
        { ...defaultConfig(), physics: '2d' },
        bridge,
        null,
      );
      const exits: number[] = [];
      engine.physics.onCollisionEnd((a) => exits.push(a));

      // Deliver two tick-done messages ahead of one facade tick
      for (const a of [11, 22]) {
        const buf = new ArrayBuffer(12);
        const dv = new DataView(buf);
        dv.setUint32(0, a, true);
        dv.setUint32(4, 99, true);
        dv.setUint8(8, 1);
        dv.setUint8(9, 0);
        worker.deliver({
          type: 'tick-done',
          dt: 1 / 60,
          seq: a === 11 ? 1 : 2,
          tickCount: a === 11 ? 1 : 2,
          renderState: { entityCount: 0, listenerX: 0, listenerY: 0, listenerZ: 0, ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0, transparentCount: NaN, entityIdsGeneration: NaN },
          physics: { collisions: buf, contactForces: new ArrayBuffer(0), characters: new ArrayBuffer(0) },
        });
      }

      (engine as any).tick(1 / 60);
      expect(exits).toEqual([11, 22]);
      engine.destroy();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('Hyperion.create Mode A onDeviceLost & P16 fallback rules (step 10)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.mocked(createWorkerBridge).mockReset();
    vi.mocked(createDirectBridge).mockReset();
    vi.mocked(createFullIsolationBridge).mockReset();
  });

  function stubModeAEnv() {
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('SharedArrayBuffer', SharedArrayBuffer);
    vi.stubGlobal('OffscreenCanvas', class OffscreenCanvas {});
    vi.stubGlobal('navigator', {
      gpu: { requestAdapter: vi.fn(async () => ({ features: new Set(), info: {} })) },
    });
  }

  function makeBridge(mode: ExecutionMode): EngineBridge {
    const b = mockBridge();
    b.mode = mode;
    return b;
  }

  it('passes config.onDeviceLost to createFullIsolationBridge in Mode A', async () => {
    stubModeAEnv();
    const onDeviceLost = vi.fn();
    const aOk = makeBridge(ExecutionMode.FullIsolation);
    vi.mocked(createFullIsolationBridge).mockReturnValueOnce(aOk);
    const canvas = { addEventListener: vi.fn(), removeEventListener: vi.fn() } as unknown as HTMLCanvasElement;

    const engine = await Hyperion.create({ canvas, preferredMode: 'A', onDeviceLost });
    try {
      expect(createFullIsolationBridge).toHaveBeenCalledWith(
        canvas,
        expect.objectContaining({ onDeviceLost }),
      );
    } finally {
      engine.destroy();
    }
  });

  it('pre-transfer Mode A WorkerStartError (canvasTransferred=false) falls back cleanly to Mode B', async () => {
    stubModeAEnv();
    const aFail = makeBridge(ExecutionMode.FullIsolation);
    aFail.ready = vi.fn(async () => {
      throw new WorkerStartError('No adapter', { canvasTransferred: false });
    });
    const bOk = makeBridge(ExecutionMode.PartialIsolation);
    vi.mocked(createFullIsolationBridge).mockReturnValueOnce(aFail);
    vi.mocked(createWorkerBridge).mockReturnValueOnce(bOk);
    vi.mocked(createRenderer).mockResolvedValueOnce(mockRenderer());
    const canvas = { addEventListener: vi.fn(), removeEventListener: vi.fn() } as unknown as HTMLCanvasElement;

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const engine = await Hyperion.create({ canvas, preferredMode: 'A' });
    try {
      expect(aFail.destroy).toHaveBeenCalledTimes(1);
      expect(createWorkerBridge).toHaveBeenCalledTimes(1);
      expect(engine.mode).toBe(ExecutionMode.PartialIsolation);
    } finally {
      warn.mockRestore();
      engine.destroy();
    }
  });

  it('post-transfer Mode A WorkerStartError (canvasTransferred=true) destroys bridge, rethrows, and NEVER falls back to B or C', async () => {
    stubModeAEnv();
    const aFail = makeBridge(ExecutionMode.FullIsolation);
    const postErr = new WorkerStartError('attach-canvas failed', { canvasTransferred: true });
    aFail.ready = vi.fn(async () => { throw postErr; });
    vi.mocked(createFullIsolationBridge).mockReturnValueOnce(aFail);
    const canvas = { addEventListener: vi.fn(), removeEventListener: vi.fn() } as unknown as HTMLCanvasElement;

    await expect(Hyperion.create({ canvas, preferredMode: 'A' })).rejects.toBe(postErr);
    expect(aFail.destroy).toHaveBeenCalledTimes(1);
    expect(createWorkerBridge).not.toHaveBeenCalled();
    expect(createDirectBridge).not.toHaveBeenCalled();
  });

  it('skips Mode A without touching requestAdapter when SharedArrayBuffer or OffscreenCanvas is unavailable', async () => {
    const requestAdapter = vi.fn(async () => ({ features: new Set(), info: {} }));
    vi.stubGlobal('crossOriginIsolated', false);
    vi.stubGlobal('OffscreenCanvas', class OffscreenCanvas {});
    vi.stubGlobal('navigator', { gpu: { requestAdapter } });
    const cOk = makeBridge(ExecutionMode.SingleThread);
    vi.mocked(createDirectBridge).mockResolvedValueOnce(cOk);
    vi.mocked(createRenderer).mockImplementationOnce(async () => {
      await navigator.gpu.requestAdapter();
      return mockRenderer();
    });
    const canvas = { addEventListener: vi.fn(), removeEventListener: vi.fn() } as unknown as HTMLCanvasElement;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const engine = await Hyperion.create({ canvas, preferredMode: 'A' });
    try {
      expect(createFullIsolationBridge).not.toHaveBeenCalled();
      expect(createWorkerBridge).not.toHaveBeenCalled();
      // Only createRenderer calls requestAdapter() once on Mode C fallback; Mode A skipped before probing.
      expect(requestAdapter).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('SharedArrayBuffer or OffscreenCanvas unavailable, skipping Mode A'));
      expect(engine.mode).toBe(ExecutionMode.SingleThread);
    } finally {
      warn.mockRestore();
      engine.destroy();
    }

    // OffscreenCanvas missing, SharedArrayBuffer present -> skips A cleanly to Mode B
    requestAdapter.mockClear();
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('SharedArrayBuffer', SharedArrayBuffer);
    vi.stubGlobal('OffscreenCanvas', undefined);
    const bOk = makeBridge(ExecutionMode.PartialIsolation);
    vi.mocked(createWorkerBridge).mockReturnValueOnce(bOk);
    vi.mocked(createRenderer).mockImplementationOnce(async () => {
      await navigator.gpu.requestAdapter();
      return mockRenderer();
    });
    const warn2 = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const engine2 = await Hyperion.create({ canvas, preferredMode: 'A' });
    try {
      expect(createFullIsolationBridge).not.toHaveBeenCalled();
      expect(requestAdapter).toHaveBeenCalledTimes(1);
      expect(warn2).toHaveBeenCalledWith(expect.stringContaining('SharedArrayBuffer or OffscreenCanvas unavailable, skipping Mode A'));
      expect(createWorkerBridge).toHaveBeenCalledTimes(1);
      expect(engine2.mode).toBe(ExecutionMode.PartialIsolation);
    } finally {
      warn2.mockRestore();
      engine2.destroy();
    }
  });

  it('resize() ignores non-positive/non-finite dimensions and updates Mode A lighting.groups canvasSize', () => {
    const resizeSpy = vi.fn();
    const bridge: EngineBridge = {
      ...makeBridge(ExecutionMode.FullIsolation),
      latestRenderState: makeRenderState(),
      resize: resizeSpy,
    };
    const canvas = { width: 10, height: 5, addEventListener: vi.fn(), removeEventListener: vi.fn() } as unknown as HTMLCanvasElement;
    const cfg = { ...defaultConfig(), canvas };
    const engine = Hyperion.fromParts(
      cfg,
      bridge,
      null,
    );
    try {
      engine.resize(0, 600);
      engine.resize(800, 0);
      engine.resize(NaN, 600);
      expect(resizeSpy).not.toHaveBeenCalled();
      expect([...engine.cam.viewProjection].every(Number.isFinite)).toBe(true);

      // Same 2:1 aspect so viewProjection stays unchanged, while canvasWidth changes
      // sdfOversize quantization: 10x5 (bufW=5, padX=1 => scaleX=1.4) vs 1000x500 (bufW=500, padX=25 => scaleX=1.1).
      const halfWidth = 1 / engine.cam.viewProjection[0];
      bridge.latestRenderState = makeRenderState({
        entityCount: 1,
        bounds: new Float32Array([1.25 * halfWidth, 0, 0, 0.05]),
        renderMeta: new Uint32Array([0, 1 << 9]),
      });
      engine.lighting.setQuality({ sdfOversize: 1.05 });
      expect(engine.lighting.groups?.occluderMasks).toEqual([0xffff]);

      engine.resize(1000, 500);
      expect(resizeSpy).toHaveBeenCalledWith(1000, 500);
      expect(engine.lighting.groups?.occluderMasks).toEqual([]);
    } finally {
      engine.destroy();
    }
  });

  it('forwards commandBufferSize, backpressure, onOverflow, and scatterThreshold from HyperionConfig to bridges and stats (P5)', async () => {
    stubModeAEnv();
    const onOverflow = vi.fn();
    const aBridge = makeBridge(ExecutionMode.FullIsolation);
    Object.defineProperty(aBridge.commandBuffer, 'overflowCount', { value: 7 });
    vi.mocked(createFullIsolationBridge).mockReturnValueOnce(aBridge);
    const canvas = { addEventListener: vi.fn(), removeEventListener: vi.fn() } as unknown as HTMLCanvasElement;

    const eA = await Hyperion.create({
      canvas,
      preferredMode: 'A',
      commandBufferSize: 128 * 1024,
      backpressure: 'drop',
      onOverflow,
      scatterThreshold: 0.6,
    });
    expect(createFullIsolationBridge).toHaveBeenCalledWith(
      canvas,
      expect.objectContaining({
        commandBufferSize: 128 * 1024,
        backpressure: 'drop',
        onOverflow,
        scatterThreshold: 0.6,
      }),
    );
    expect(eA.stats.overflowCount).toBe(7);
    eA.destroy();

    const bBridge = makeBridge(ExecutionMode.PartialIsolation);
    vi.mocked(createWorkerBridge).mockReturnValueOnce(bBridge);
    const eB = await Hyperion.create({
      canvas,
      preferredMode: 'B',
      commandBufferSize: 32 * 1024,
      backpressure: 'drop',
      onOverflow,
      headless: true,
    });
    expect(createWorkerBridge).toHaveBeenCalledWith(
      expect.objectContaining({
        commandBufferSize: 32 * 1024,
        backpressure: 'drop',
        onOverflow,
      }),
    );
    eB.destroy();

    const cBridge = makeBridge(ExecutionMode.SingleThread);
    vi.mocked(createDirectBridge).mockResolvedValueOnce(cBridge);
    const eC = await Hyperion.create({
      canvas,
      preferredMode: 'C',
      commandBufferSize: 16 * 1024,
      backpressure: 'drop',
      onOverflow,
      headless: true,
    });
    expect(createDirectBridge).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({
        commandBufferSize: 16 * 1024,
        backpressure: 'drop',
        onOverflow,
      }),
    );
    eC.destroy();
  });

  it('invokes onModeChange(from, to, reason) only on actual fallback, never on direct success or thrown create() (P5)', async () => {
    const canvas = { addEventListener: vi.fn(), removeEventListener: vi.fn() } as unknown as HTMLCanvasElement;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // 1. Direct success -> NOT called
      stubModeAEnv();
      const onModeChangeDirect = vi.fn();
      vi.mocked(createFullIsolationBridge).mockReturnValueOnce(makeBridge(ExecutionMode.FullIsolation));
      const directEngine = await Hyperion.create({ canvas, preferredMode: 'A', onModeChange: onModeChangeDirect });
      expect(onModeChangeDirect).not.toHaveBeenCalled();
      directEngine.destroy();

      // 2. Mode A pre-transfer failure -> Mode B fallback
      const onModeChangeAB = vi.fn();
      const aFail = makeBridge(ExecutionMode.FullIsolation);
      aFail.ready = vi.fn(async () => {
        throw new WorkerStartError('adapter lost', { canvasTransferred: false });
      });
      vi.mocked(createFullIsolationBridge).mockReturnValueOnce(aFail);
      vi.mocked(createWorkerBridge).mockReturnValueOnce(makeBridge(ExecutionMode.PartialIsolation));
      vi.mocked(createRenderer).mockResolvedValueOnce(mockRenderer());
      const engAB = await Hyperion.create({ canvas, preferredMode: 'A', onModeChange: onModeChangeAB });
      expect(onModeChangeAB).toHaveBeenCalledTimes(1);
      expect(onModeChangeAB).toHaveBeenCalledWith('A', 'B', expect.stringContaining('adapter lost'));
      engAB.destroy();

      // 3. Mode A without WebGPU adapter -> Mode B fallback (when Mode B renderer succeeds)
      vi.stubGlobal('navigator', { gpu: { requestAdapter: vi.fn(async () => null) } });
      const onModeChangeNoGpu = vi.fn();
      vi.mocked(createWorkerBridge).mockReturnValueOnce(makeBridge(ExecutionMode.PartialIsolation));
      vi.mocked(createRenderer).mockResolvedValueOnce(mockRenderer());
      const engNoGpu = await Hyperion.create({ canvas, preferredMode: 'A', onModeChange: onModeChangeNoGpu });
      expect(onModeChangeNoGpu).toHaveBeenCalledTimes(1);
      expect(onModeChangeNoGpu).toHaveBeenCalledWith('A', 'B', expect.stringContaining('WebGPU'));
      engNoGpu.destroy();

      // 4. Mode A without SAB/OffscreenCanvas -> Mode C fallback
      vi.stubGlobal('crossOriginIsolated', false);
      vi.stubGlobal('OffscreenCanvas', undefined);
      vi.stubGlobal('navigator', {});
      const onModeChangeAC = vi.fn();
      vi.mocked(createDirectBridge).mockResolvedValueOnce(makeBridge(ExecutionMode.SingleThread));
      const engAC = await Hyperion.create({ canvas, preferredMode: 'A', onModeChange: onModeChangeAC, headless: true });
      expect(onModeChangeAC).toHaveBeenCalledTimes(1);
      expect(onModeChangeAC).toHaveBeenCalledWith('A', 'C', expect.stringContaining('SharedArrayBuffer'));
      engAC.destroy();

      // 5. Mode B without SAB -> Mode C fallback
      const onModeChangeBC = vi.fn();
      vi.mocked(createDirectBridge).mockResolvedValueOnce(makeBridge(ExecutionMode.SingleThread));
      const engBC = await Hyperion.create({ canvas, preferredMode: 'B', onModeChange: onModeChangeBC, headless: true });
      expect(onModeChangeBC).toHaveBeenCalledTimes(1);
      expect(onModeChangeBC).toHaveBeenCalledWith('B', 'C', expect.stringContaining('SharedArrayBuffer'));
      engBC.destroy();

      // 6. Post-transfer failure throws -> onModeChange NEVER called
      stubModeAEnv();
      const onModeChangeThrow = vi.fn();
      const postFail = makeBridge(ExecutionMode.FullIsolation);
      const err = new WorkerStartError('boom', { canvasTransferred: true });
      postFail.ready = vi.fn(async () => { throw err; });
      vi.mocked(createFullIsolationBridge).mockReturnValueOnce(postFail);
      await expect(Hyperion.create({ canvas, preferredMode: 'A', onModeChange: onModeChangeThrow })).rejects.toBe(err);
      expect(onModeChangeThrow).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('memoryStats reports real wasmHeapBytes and gpuBufferBytes across main-thread and Mode A renderers (P6b)', async () => {
    const { normalizeMaxEntities } = await import('./renderer');
    expect(normalizeMaxEntities(undefined)).toBe(100_000);
    expect(normalizeMaxEntities(0)).toBe(1);
    expect(normalizeMaxEntities(250_000)).toBe(100_000);
    expect(normalizeMaxEntities(1024)).toBe(1024);

    // Main-thread renderer (Mode B / C): gpuBufferBytes comes from renderer, wasmHeapBytes from bridge
    const bridgeB = mockBridge();
    Object.defineProperty(bridgeB, 'wasmHeapBytes', { get: () => 2_097_152 });
    const rendererB = mockRenderer();
    Object.defineProperty(rendererB, 'gpuBufferBytes', { get: () => 231_652 });
    const engB = Hyperion.fromParts(defaultConfig(), bridgeB, rendererB);
    expect(engB.memoryStats.wasmHeapBytes).toBe(2_097_152);
    expect(engB.memoryStats.gpuBufferBytes).toBe(231_652);
    engB.destroy();

    // Mode A (renderer === null on main thread): falls back to bridge.gpuBufferBytes
    const bridgeA = mockBridge();
    Object.defineProperty(bridgeA, 'wasmHeapBytes', { get: () => 3_145_728 });
    Object.defineProperty(bridgeA, 'gpuBufferBytes', { get: () => 350_000 });
    const engA = Hyperion.fromParts(defaultConfig(), bridgeA, null);
    expect(engA.memoryStats.wasmHeapBytes).toBe(3_145_728);
    expect(engA.memoryStats.gpuBufferBytes).toBe(350_000);
    engA.destroy();
  });

  it('ImmediateState patches non-destructively around renderer.render and emits targeted extraScatterSlots without forceFull (C1-D6)', () => {
    const bridge = mockBridge();
    const transforms = new Float32Array(16);
    transforms[12] = 10; transforms[13] = 20; transforms[14] = -3;
    const bounds = new Float32Array([10, 20, -3, 1]);
    const entityIds = new Uint32Array([42]);
    const seenRenderCalls: Array<{ tx: number; forceFull: boolean | undefined; extraSlots: number[] }> = [];
    const renderer = mockRenderer();
    renderer.render = vi.fn((state, _cam, _dt, forceFull?: boolean, extraSlots?: Uint32Array | null) => {
      seenRenderCalls.push({
        tx: state.transforms[12],
        forceFull,
        extraSlots: extraSlots ? Array.from(extraSlots) : [],
      });
    }) as Renderer['render'];

    (bridge as { latestRenderState: typeof bridge.latestRenderState }).latestRenderState = {
      entityCount: 1,
      transforms,
      bounds,
      renderMeta: new Uint32Array(2),
      texIndices: new Uint32Array(1),
      primParams: new Float32Array(8),
      entityIds,
      listenerX: 0, listenerY: 0, listenerZ: 0,
      ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
      transparentCount: 0, entityIdsGeneration: 1,
      tickCount: 1,
      dirtyCount: 0,
      dirtyRatio: 0,
      stagingData: null,
      dirtyIndices: null,
    };

    const eng = Hyperion.fromParts(defaultConfig(), bridge, renderer);
    const imm = (eng as unknown as {
      immediateState: { set(id: number, x: number, y: number, z: number | null): void; clear(id: number): void };
      tick(dt: number): void;
    });

    // Tick 1: override active -> renderer sees patched value, forceFull=false and targeted extraSlots=[0], shadow restored
    imm.immediateState.set(42, 99, 88, null);
    imm.tick(1 / 60);
    expect(seenRenderCalls[0]).toEqual({ tx: 99, forceFull: false, extraSlots: [0] });
    expect(transforms[12]).toBe(10);
    expect(bounds[0]).toBe(10);

    // Tick 2: override cleared -> first frame after clear still emits extraSlots=[0] with forceFull=false to flush GPU slot
    imm.immediateState.clear(42);
    imm.tick(1 / 60);
    expect(seenRenderCalls[1]).toEqual({ tx: 10, forceFull: false, extraSlots: [0] });

    // Tick 3: steady -> empty extraSlots and forceFull=false
    imm.tick(1 / 60);
    expect(seenRenderCalls[2]).toEqual({ tx: 10, forceFull: false, extraSlots: [] });
    eng.destroy();
  });
});

describe('P8b Mode A facade parity over RenderWorker Command Channel', () => {
  function makeFullModeABridge(): EngineBridge {
    const texInfo = {
      width: 128,
      height: 128,
      tier: 1,
      layer: 2,
      overflow: false,
      nearest: false,
      generation: 0,
      uvRect: [0, 0, 1, 1] as [number, number, number, number],
      mipCount: 8,
    };
    const tiersState = {
      compressedFormat: 'bc7-rgba-unorm' as GPUTextureFormat,
      tiers: [64, 128, 256, 512].map((size, i) => ({
        size,
        layers: i === 1 ? 2 : 0,
        allocated: i === 1 ? 16 : 0,
        overflowLayers: 0,
        overflowAllocated: 0,
      })),
    };
    return {
      ...mockBridge(),
      mode: ExecutionMode.FullIsolation,
      hasRemoteRenderer: true,
      resize: vi.fn(),
      setCameraViewProjection: vi.fn(),
      setLightingQuality: vi.fn(),
      setPostProcessing: vi.fn(),
      setBloom: vi.fn(),
      setOutlines: vi.fn(),
      setSelection: vi.fn(),
      setImmediateOverrides: vi.fn(),
      loadTexture: vi.fn(async () => 42 as never),
      unloadTexture: vi.fn(() => true),
      getTextureInfo: vi.fn(() => texInfo),
      loadTiledTexture: vi.fn(async () => ({
        width: 1024,
        height: 512,
        cols: 2,
        rows: 1,
        tileSize: 512,
        tiles: [{ handle: 99 as never, col: 0, row: 0, width: 512, height: 512, uvRect: [0, 0, 1, 1] as [number, number, number, number] }],
        unload: vi.fn(),
      })),
      unloadTiledTexture: vi.fn(() => true),
      compactTextures: vi.fn(),
      selectKTX2Variant: vi.fn((v) => v.bc7 ?? null),
      compressionFormat: 'bc7-rgba-unorm',
      textureTiers: tiersState,
      tierUtilization: [0, 1 / 16, 0, 0],
      textureLayerCounts: new Uint16Array([0, 2, 0, 0, 0, 0, 0, 0]),
      createParticleEmitter: vi.fn(() => 7 as never),
      destroyParticleEmitter: vi.fn(),
      forgetParticleEntity: vi.fn(),
      recompileShader: vi.fn(),
      gpuProfilingSupported: true,
      enableGpuProfiling: vi.fn(() => true),
      disableGpuProfiling: vi.fn(),
      getGpuTimings: vi.fn(() => [{ pass: 'sprite', gpuTimeMs: 0.25 } as never]),
      getGpuFrameTiming: vi.fn(() => ({ averageMs: 0.25, lastMs: 0.25, sampleCount: 60 })),
      debugProbePixels: vi.fn(async () => ({ values: [[1, 0, 0, 1]], viewProjection: new Float32Array(16) } as never)),
      debugProbeTransforms: vi.fn(async () => ({ entityCount: 0, scatter: false, gpuRows: new Float32Array(0), cpuRows: new Float32Array(0), entityIds: new Uint32Array(0) } as never)),
      debugProbeSort: vi.fn(async () => ({ frame: {}, diag: new Uint32Array(0), gathered: { lo: new Uint32Array(0), hi: new Uint32Array(0), vals: new Uint32Array(0) }, digitBase: new Uint32Array(0), order: new Uint32Array(0) } as never)),
      onGpuUncapturedError: vi.fn(() => () => {}),
    };
  }

  it('initializes viewportSize from clientWidth*dpr, supports picking, selection, forgetId, lighting.groups, textures, FX, particles, profiling, and debug RPCs', async () => {
    vi.stubGlobal('window', { devicePixelRatio: 2 });
    const bridge = makeFullModeABridge();
    const canvas = {
      width: 300,
      height: 150,
      clientWidth: 400,
      clientHeight: 300,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as HTMLCanvasElement;
    const engine = Hyperion.fromParts({ ...defaultConfig(), canvas }, bridge, null);
    try {
      expect(engine.viewportSize).toEqual([800, 600]);
      engine.resize(1024, 512);
      expect(engine.viewportSize).toEqual([1024, 512]);
      expect(bridge.resize).toHaveBeenCalledWith(1024, 512);

      // Picking uses CSS canvas dimensions (clientWidth/clientHeight) and latestRenderState, and lighting.groups reads bridge.textureLayerCounts
      (bridge as { latestRenderState: typeof bridge.latestRenderState }).latestRenderState = makeRenderState({
        entityCount: 1,
        bounds: new Float32Array([0, 0, 0, 2]),
        renderMeta: new Uint32Array([0, 0]),
        entityIds: new Uint32Array([12]),
      });
      expect(engine.picking.hitTest(200, 150)).toBe(12);
      expect(engine.lighting.groups?.untexturedSpriteLight).toBe(false);

      // Remote selection + forgetId cleans selection & remote particle tracking
      engine.selection?.select(12);
      engine.selection?.toggle(12);
      engine.selection?.select(12);
      engine.selection?.clear();
      expect(bridge.setSelection).toHaveBeenCalledWith('select', 12);
      expect(bridge.setSelection).toHaveBeenCalledWith('deselect', 12);
      expect(bridge.setSelection).toHaveBeenCalledWith('clear', undefined);

      const handle = engine.spawn();
      const id = handle.id;
      engine.selection?.select(id);
      handle.destroy();
      expect(bridge.forgetParticleEntity).toHaveBeenCalledWith(id);

      // Textures, tiling, compact, KTX2, stats, and loadStandaloneTexture error
      expect(await engine.loadTexture('/a.png')).toBe(42);
      expect(engine.getTextureInfo(42 as never)?.layer).toBe(2);
      expect(engine.unloadTexture(42 as never)).toBe(true);
      const tiled = await engine.loadTiledTexture('/big.png');
      expect(tiled.cols).toBe(2);
      expect(engine.unloadTiledTexture(tiled)).toBe(true);
      engine.compact({ textures: true });
      expect(bridge.compactTextures).toHaveBeenCalledTimes(1);
      expect(engine.selectKTX2Variant({ bc7: '/a.bc7.ktx2', rgba8: '/a.png' })).toBe('/a.bc7.ktx2');
      expect(engine.compressionFormat).toBe('bc7-rgba-unorm');
      expect(engine.memoryStats.tierUtilization).toEqual([0, 1 / 16, 0, 0]);
      await expect(engine.loadStandaloneTexture('/raw.png')).rejects.toThrow(/Cannot load standalone GPUTexture in Mode A/);

      // FX, shader, particles, GPU profiling
      engine.enableBloom({ threshold: 0.7, intensity: 0.5 });
      engine.disableBloom();
      engine.enableOutlines({ color: [1, 0, 0, 1], width: 2 });
      engine.disableOutlines();
      engine.enablePostProcessing({ tonemapping: 'aces', fxaa: true } as never);
      engine.recompileShader('sprite', '// wgsl');
      expect(bridge.setBloom).toHaveBeenNthCalledWith(1, true, { threshold: 0.7, intensity: 0.5 });
      expect(bridge.setBloom).toHaveBeenNthCalledWith(2, false);
      expect(bridge.setOutlines).toHaveBeenNthCalledWith(1, true, { color: [1, 0, 0, 1], width: 2 });
      expect(bridge.setOutlines).toHaveBeenNthCalledWith(2, false);
      expect(bridge.setPostProcessing).toHaveBeenCalledWith({ tonemapping: 'aces', fxaa: true });
      expect(bridge.recompileShader).toHaveBeenCalledWith('sprite', '// wgsl');

      const pHandle = engine.createParticleEmitter({ maxParticles: 10 }, 12);
      expect(pHandle).toBe(7);
      engine.destroyParticleEmitter(pHandle);
      expect(bridge.destroyParticleEmitter).toHaveBeenCalledWith(7);

      expect(engine.gpuProfilingSupported).toBe(true);
      expect(engine.enableGpuProfiling()).toBe(true);
      expect(engine.getGpuTimings()).toHaveLength(1);
      expect(engine.getGpuFrameTiming()?.averageMs).toBe(0.25);
      engine.disableGpuProfiling();
      expect(bridge.disableGpuProfiling).toHaveBeenCalledTimes(1);

      // Debug RPCs flush camera/immediate/lighting state first
      engine.cam.position(3, 4, 0);
      await engine.debug!.probe({ target: 'swapchain', world: [[0, 0]] });
      expect(bridge.setCameraViewProjection).toHaveBeenCalled();
      await engine.debug!.readEntityTransforms();
      await engine.debug!.readTransparentSort();
      expect(engine.debug!.textureTiers()?.tiers[1].layers).toBe(2);
      const unsub = engine.debug!.onGpuUncapturedError(() => {});
      expect(typeof unsub).toBe('function');
      unsub?.();
    } finally {
      engine.destroy();
      vi.unstubAllGlobals();
    }
  });

  it('Hyperion.create({ preferredMode: "auto" }) selects Mode A when full capabilities are available', async () => {
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('SharedArrayBuffer', SharedArrayBuffer);
    vi.stubGlobal('OffscreenCanvas', class OffscreenCanvas {});
    vi.stubGlobal('Worker', class Worker {});
    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0 Chrome/130.0.0.0',
      gpu: { requestAdapter: vi.fn(async () => ({ features: new Set(), info: {} })) },
    });
    const aOk = makeFullModeABridge();
    vi.mocked(createFullIsolationBridge).mockReset();
    vi.mocked(createFullIsolationBridge).mockReturnValueOnce(aOk);
    const canvas = {
      width: 800,
      height: 600,
      clientWidth: 800,
      clientHeight: 600,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as HTMLCanvasElement;

    const engine = await Hyperion.create({ canvas, preferredMode: 'auto' });
    try {
      expect(engine.mode).toBe(ExecutionMode.FullIsolation);
      expect(createFullIsolationBridge).toHaveBeenCalledTimes(1);
    } finally {
      vi.mocked(createFullIsolationBridge).mockReset();
      engine.destroy();
      vi.unstubAllGlobals();
    }
  });

  it('forwards powerPreference and onWorkerTimeout from Hyperion.create to Mode A & B bridges and adapter pre-check (R2, R3)', async () => {
    const requestAdapter = vi.fn(async () => ({ features: new Set(), info: {} }));
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('SharedArrayBuffer', SharedArrayBuffer);
    vi.stubGlobal('OffscreenCanvas', class OffscreenCanvas {});
    vi.stubGlobal('Worker', class Worker {});
    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0 Chrome/130.0.0.0',
      gpu: { requestAdapter },
    });
    const onWorkerTimeout = vi.fn();
    const aOk = makeFullModeABridge();
    vi.mocked(createFullIsolationBridge).mockReset();
    vi.mocked(createFullIsolationBridge).mockReturnValueOnce(aOk);
    const canvas = {
      width: 800,
      height: 600,
      clientWidth: 800,
      clientHeight: 600,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as HTMLCanvasElement;

    const eA = await Hyperion.create({
      canvas,
      preferredMode: 'A',
      powerPreference: 'high-performance',
      onWorkerTimeout,
    });
    try {
      expect(requestAdapter).toHaveBeenCalledWith({ powerPreference: 'high-performance' });
      expect(createFullIsolationBridge).toHaveBeenCalledWith(
        canvas,
        expect.objectContaining({
          powerPreference: 'high-performance',
          onWorkerTimeout,
        }),
      );
    } finally {
      vi.mocked(createFullIsolationBridge).mockReset();
      eA.destroy();
      vi.unstubAllGlobals();
    }
  });
});

describe('WebGpuUnavailableError & explicit headless mode (Task 11, Decision 5A)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.mocked(createWorkerBridge).mockReset();
    vi.mocked(createDirectBridge).mockReset();
    vi.mocked(createFullIsolationBridge).mockReset();
  });

  function fakeCanvas(getContextImpl?: () => unknown): HTMLCanvasElement {
    return {
      width: 800,
      height: 600,
      clientWidth: 800,
      clientHeight: 600,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      ...(getContextImpl ? { getContext: vi.fn(getContextImpl) } : {}),
    } as unknown as HTMLCanvasElement;
  }

  function makeStubWebGpuGlobals(requestAdapterImpl?: () => Promise<unknown>) {
    const device = {
      features: new Set<string>(),
      lost: new Promise(() => {}),
      destroy: vi.fn(),
    };
    const adapter = {
      info: { vendor: 'amd', architecture: 'rdna-3', device: '', subgroupMinSize: 32, subgroupMaxSize: 64 },
      features: new Set<string>(),
      limits: { maxTextureDimension2D: 8192 },
      requestDevice: vi.fn(async () => device),
    };
    const requestAdapter = vi.fn(requestAdapterImpl ?? (async () => adapter));
    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0 Chrome/130.0.0.0',
      gpu: {
        requestAdapter,
        getPreferredCanvasFormat: () => 'bgra8unorm',
      },
    });
    return { device, adapter, requestAdapter };
  }

  it('rejects with WebGpuUnavailableError(unsupported) when navigator.gpu is missing and headless is omitted, destroying bridge without calling onModeChange', async () => {
    vi.stubGlobal('crossOriginIsolated', false);
    vi.stubGlobal('navigator', { userAgent: 'Node.js/24' });
    const cOk = mockBridge();
    cOk.mode = ExecutionMode.SingleThread;
    vi.mocked(createDirectBridge).mockResolvedValueOnce(cOk);
    const onModeChange = vi.fn();

    const err = await Hyperion.create({
      canvas: fakeCanvas(),
      preferredMode: 'C',
      onModeChange,
    }).catch((e) => e);

    expect(err).toBeInstanceOf(WebGpuUnavailableError);
    expect((err as WebGpuUnavailableError).reason).toBe('unsupported');
    expect(cOk.destroy).toHaveBeenCalledTimes(1);
    expect(onModeChange).not.toHaveBeenCalled();
  });

  it('rejects with WebGpuUnavailableError(adapter-unavailable) when requestAdapter returns null (including Mode A -> B fallback), destroying bridge without calling onModeChange', async () => {
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('SharedArrayBuffer', SharedArrayBuffer);
    vi.stubGlobal('OffscreenCanvas', class OffscreenCanvas {});
    makeStubWebGpuGlobals(async () => null);
    const bOk = mockBridge();
    bOk.mode = ExecutionMode.PartialIsolation;
    vi.mocked(createWorkerBridge).mockReturnValueOnce(bOk);
    const onModeChange = vi.fn();

    const err = await Hyperion.create({
      canvas: fakeCanvas(),
      preferredMode: 'A',
      onModeChange,
    }).catch((e) => e);

    expect(err).toBeInstanceOf(WebGpuUnavailableError);
    expect((err as WebGpuUnavailableError).reason).toBe('adapter-unavailable');
    expect((err as WebGpuUnavailableError).cause).toBeInstanceOf(Error);
    expect(bOk.destroy).toHaveBeenCalledTimes(1);
    expect(onModeChange).not.toHaveBeenCalled();

    // Also when requestDevice() itself rejects with an OperationError
    vi.stubGlobal('crossOriginIsolated', false);
    const { adapter } = makeStubWebGpuGlobals();
    const deviceErr = new DOMException('GPU device creation blocked', 'OperationError');
    adapter.requestDevice.mockRejectedValue(deviceErr);
    const cOk = mockBridge();
    cOk.mode = ExecutionMode.SingleThread;
    vi.mocked(createDirectBridge).mockResolvedValueOnce(cOk);

    const err2 = await Hyperion.create({
      canvas: fakeCanvas(),
      preferredMode: 'C',
    }).catch((e) => e);

    expect(err2).toBeInstanceOf(WebGpuUnavailableError);
    expect((err2 as WebGpuUnavailableError).reason).toBe('adapter-unavailable');
    expect((err2 as WebGpuUnavailableError).cause).toBe(deviceErr);
    expect(cOk.destroy).toHaveBeenCalledTimes(1);
  });

  it('rejects with WebGpuUnavailableError(context-failed) when canvas.getContext("webgpu") returns null, destroying bridge and preserving cause', async () => {
    vi.stubGlobal('crossOriginIsolated', false);
    makeStubWebGpuGlobals();
    const cOk = mockBridge();
    cOk.mode = ExecutionMode.SingleThread;
    vi.mocked(createDirectBridge).mockResolvedValueOnce(cOk);

    const err = await Hyperion.create({
      canvas: fakeCanvas(() => null),
      preferredMode: 'C',
    }).catch((e) => e);

    expect(err).toBeInstanceOf(WebGpuUnavailableError);
    expect((err as WebGpuUnavailableError).reason).toBe('context-failed');
    expect((err as WebGpuUnavailableError).cause).toBeInstanceOf(Error);
    expect(cOk.destroy).toHaveBeenCalledTimes(1);
  });

  it('rejects with WebGpuUnavailableError(canvas-already-transferred) on React StrictMode double-mount in Mode B/C when getContext throws InvalidStateError', async () => {
    vi.stubGlobal('crossOriginIsolated', false);
    makeStubWebGpuGlobals();
    const cOk = mockBridge();
    cOk.mode = ExecutionMode.SingleThread;
    vi.mocked(createDirectBridge).mockResolvedValueOnce(cOk);
    const domErr = new DOMException(
      'Cannot get context from a canvas that has transferred its control to offscreen',
      'InvalidStateError',
    );

    const err = await Hyperion.create({
      canvas: fakeCanvas(() => { throw domErr; }),
      preferredMode: 'C',
    }).catch((e) => e);

    expect(err).toBeInstanceOf(WebGpuUnavailableError);
    expect((err as WebGpuUnavailableError).reason).toBe('canvas-already-transferred');
    expect((err as WebGpuUnavailableError).cause).toBe(domErr);
    expect(cOk.destroy).toHaveBeenCalledTimes(1);
  });

  it('rejects with WebGpuUnavailableError(canvas-already-transferred) on React StrictMode double-mount in Mode A without falling back to B/C', async () => {
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('SharedArrayBuffer', SharedArrayBuffer);
    vi.stubGlobal('OffscreenCanvas', class OffscreenCanvas {});
    makeStubWebGpuGlobals();

    const domErr = new DOMException(
      'Cannot transfer control from a canvas for more than one time.',
      'InvalidStateError',
    );
    const transferErr = new WorkerStartError(
      'Canvas transfer to OffscreenCanvas failed: InvalidStateError',
      { cause: domErr, canvasTransferred: false },
    );
    const aFail = mockBridge();
    aFail.mode = ExecutionMode.FullIsolation;
    aFail.ready = vi.fn(async () => { throw transferErr; });
    vi.mocked(createFullIsolationBridge).mockReturnValueOnce(aFail);
    const onModeChange = vi.fn();

    const err = await Hyperion.create({
      canvas: fakeCanvas(),
      preferredMode: 'A',
      onModeChange,
    }).catch((e) => e);

    expect(err).toBeInstanceOf(WebGpuUnavailableError);
    expect((err as WebGpuUnavailableError).reason).toBe('canvas-already-transferred');
    expect((err as WebGpuUnavailableError).cause).toBe(transferErr);
    expect(aFail.destroy).toHaveBeenCalledTimes(1);
    expect(createWorkerBridge).not.toHaveBeenCalled();
    expect(createDirectBridge).not.toHaveBeenCalled();
    expect(onModeChange).not.toHaveBeenCalled();
  });

  it('succeeds explicitly with engine.hasRenderer === false when headless: true is passed without WebGPU (and skips Mode A RenderWorker)', async () => {
    vi.stubGlobal('crossOriginIsolated', false);
    vi.stubGlobal('navigator', { userAgent: 'Node.js/24' });
    const cOk = mockBridge();
    cOk.mode = ExecutionMode.SingleThread;
    vi.mocked(createDirectBridge).mockResolvedValueOnce(cOk);

    const engineC = await Hyperion.create({
      canvas: fakeCanvas(),
      preferredMode: 'C',
      headless: true,
    });
    expect(engineC.hasRenderer).toBe(false);
    engineC.destroy();

    // Even when full Mode A capabilities are present, headless: true with preferredMode: 'auto' skips Mode A
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('SharedArrayBuffer', SharedArrayBuffer);
    vi.stubGlobal('OffscreenCanvas', class OffscreenCanvas {});
    makeStubWebGpuGlobals();
    const bOk = mockBridge();
    bOk.mode = ExecutionMode.PartialIsolation;
    vi.mocked(createWorkerBridge).mockReturnValueOnce(bOk);

    const engineAuto = await Hyperion.create({
      canvas: fakeCanvas(),
      headless: true,
    });
    expect(createFullIsolationBridge).not.toHaveBeenCalled();
    expect(engineAuto.mode).toBe(ExecutionMode.PartialIsolation);
    expect(engineAuto.hasRenderer).toBe(false);
    engineAuto.destroy();
  });

  it('reports engine.hasRenderer === true for main-thread renderer and Mode A remote renderer, and false for fromParts(..., null)', () => {
    const withLocal = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    expect(withLocal.hasRenderer).toBe(true);
    withLocal.destroy();

    const modeABridge = mockBridge();
    modeABridge.mode = ExecutionMode.FullIsolation;
    (modeABridge as { hasRemoteRenderer?: boolean }).hasRemoteRenderer = true;
    const withRemote = Hyperion.fromParts(defaultConfig(), modeABridge, null);
    expect(withRemote.hasRenderer).toBe(true);
    withRemote.destroy();

    const headlessParts = Hyperion.fromParts(defaultConfig(), mockBridge(), null);
    expect(headlessParts.hasRenderer).toBe(false);
    headlessParts.destroy();
  });
});

describe('Hyperion GameLoop wiring & pause input reset (Task 13)', () => {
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

  it('invokes HyperionConfig.onError when tick() throws', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const onError = vi.fn();
      const bridge = mockBridge();
      const tickErr = new Error('tick failure');
      (bridge.tick as any).mockImplementation(() => { throw tickErr; });
      const engine = Hyperion.fromParts({ ...defaultConfig(), onError }, bridge, null);

      engine.start();
      rafCallbacks[0](16.67);

      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(tickErr);
      engine.destroy();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('pause() resets inputManager scroll accumulators and cancels RAF', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), null);
    engine.start();
    engine.input.handleScroll(12, -34);
    expect(engine.input.scrollDeltaX).toBe(12);
    expect(engine.input.scrollDeltaY).toBe(-34);

    engine.pause();
    expect(engine.input.scrollDeltaX).toBe(0);
    expect(engine.input.scrollDeltaY).toBe(0);
    expect(globalThis.cancelAnimationFrame).toHaveBeenCalledWith(1);
    engine.destroy();
  });
});

describe('Hyperion.compact() WASM + shadow wiring (Task 18)', () => {
  it('routes entityMap and renderState flags to bridge.compactWasm without invoking texture compaction when textures=false', () => {
    const compactWasm = vi.fn();
    const compactTextures = vi.fn();
    const shrinkUnusedTiers = vi.fn();
    const bridge: EngineBridge = {
      ...mockBridge(),
      compactWasm,
      compactTextures,
    };
    const renderer = mockRenderer();
    (renderer.textureManager as unknown as { shrinkUnusedTiers: () => void }).shrinkUnusedTiers = shrinkUnusedTiers;
    const engine = Hyperion.fromParts(defaultConfig(), bridge, renderer);

    engine.compact();
    expect(compactWasm).toHaveBeenNthCalledWith(1, { entityMap: true, renderState: true });
    expect(shrinkUnusedTiers).toHaveBeenCalledTimes(1);

    engine.compact({ entityMap: true, renderState: false, textures: false });
    expect(compactWasm).toHaveBeenNthCalledWith(2, { entityMap: true, renderState: false });
    expect(shrinkUnusedTiers).toHaveBeenCalledTimes(1);

    engine.compact({ entityMap: false, renderState: false, textures: true });
    expect(compactWasm).toHaveBeenCalledTimes(2);
    expect(shrinkUnusedTiers).toHaveBeenCalledTimes(2);
    engine.destroy();
  });

  it('shrinks entityMapCapacity and RenderStateShadow through createDirectBridge after 2000 -> 10 despawns', async () => {
    vi.stubGlobal('crossOriginIsolated', true);
    try {
      const memory = new WebAssembly.Memory({ initial: 5 });
      let entityCount = 0;
      let entityMapCap = 0;
      let compactMapCalls = 0;
      let compactStateCalls = 0;
      let liveIds: number[] = [];
      const tPtr = 4096;
      const bPtr = tPtr + 2048 * 64;
      const rmPtr = bPtr + 2048 * 16;
      const tiPtr = rmPtr + 2048 * 8;
      const ppPtr = tiPtr + 2048 * 4;
      const idsPtr = ppPtr + 2048 * 32;

      const glue: Record<string, unknown> = {
        memory,
        engine_init: () => {},
        engine_push_commands: (bytes: Uint8Array) => {
          const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
          let off = 0;
          while (off + 8 <= bytes.byteLength) {
            const cmd = bytes[off];
            const payloadLen = dv.getUint16(off + 2, true);
            const id = dv.getUint32(off + 4, true);
            const msgSize = 8 + ((payloadLen + 3) & ~3);
            if (cmd === 1) { // SpawnEntity
              liveIds.push(id);
              if (id + 1 > entityMapCap) {
                let p = 1;
                while (p < id + 1) p *= 2;
                entityMapCap = p;
              }
            } else if (cmd === 2) { // DespawnEntity
              liveIds = liveIds.filter((x) => x !== id);
            }
            off += msgSize;
          }
          entityCount = liveIds.length;
          new Uint32Array(memory.buffer, idsPtr, entityCount).set(liveIds);
        },
        engine_update: () => {},
        engine_tick_count: () => 1n,
        engine_gpu_entity_count: () => entityCount,
        engine_gpu_transforms_ptr: () => tPtr,
        engine_gpu_transforms_f32_len: () => entityCount * 16,
        engine_gpu_bounds_ptr: () => bPtr,
        engine_gpu_bounds_f32_len: () => entityCount * 4,
        engine_gpu_render_meta_ptr: () => rmPtr,
        engine_gpu_render_meta_len: () => entityCount * 2,
        engine_gpu_tex_indices_ptr: () => tiPtr,
        engine_gpu_tex_indices_len: () => entityCount,
        engine_gpu_prim_params_ptr: () => ppPtr,
        engine_gpu_prim_params_f32_len: () => entityCount * 8,
        engine_gpu_entity_ids_ptr: () => idsPtr,
        engine_gpu_entity_ids_len: () => entityCount,
        engine_listener_x: () => 0,
        engine_listener_y: () => 0,
        engine_listener_z: () => 0,
        engine_dirty_count: () => 0,
        engine_dirty_ratio: () => 0,
        engine_staging_ptr: () => 0,
        engine_staging_u32_len: () => 0,
        engine_staging_indices_ptr: () => 0,
        engine_staging_indices_len: () => 0,
        engine_entity_map_capacity: () => entityMapCap,
        engine_compact_entity_map: () => {
          compactMapCalls++;
          entityMapCap = liveIds.length === 0 ? 0 : Math.max(...liveIds) + 1;
        },
        engine_compact_render_state: () => {
          compactStateCalls++;
        },
      };

      const bridge = await createDirectBridge(async () => ({ glue, output: {} }));
      const engine = Hyperion.fromParts(defaultConfig(), bridge, null);
      const handles = Array.from({ length: 2000 }, () => engine.spawn({ mode: '2d' }));
      expect(handles[1999].id).toBe(1999);
      bridge.tick(1 / 60);

      expect(engine.memoryStats.entityMapCapacity).toBe(2048);
      expect(bridge.latestRenderState!.transforms.buffer.byteLength).toBe(2048 * 16 * 4);

      for (let i = 10; i < 2000; i++) handles[i].destroy();
      bridge.tick(1 / 60);
      expect(bridge.latestRenderState!.entityCount).toBe(10);
      expect(engine.memoryStats.entityMapCapacity).toBe(2048);

      engine.compact({ entityMap: true, renderState: true, textures: false });
      expect(compactMapCalls).toBe(1);
      expect(compactStateCalls).toBe(1);
      expect(engine.memoryStats.entityMapCapacity).toBe(10);
      expect(bridge.latestRenderState!.transforms.buffer.byteLength).toBe(64 * 16 * 4);

      for (let i = 0; i < 10; i++) handles[i].destroy();
      engine.destroy();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('exposes rejectedCommands and droppedCommandBytes on engine.stats across bridges and emits dev warning on growth (C1.4)', () => {
    const bridge = mockBridge() as ReturnType<typeof mockBridge> & {
      rejectedCommands?: number;
      droppedCommandBytes?: number;
    };
    bridge.rejectedCommands = 0;
    bridge.droppedCommandBytes = 0;

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const engine = Hyperion.fromParts(defaultConfig(), bridge, null);
      expect(engine.stats.rejectedCommands).toBe(0);
      expect(engine.stats.droppedCommandBytes).toBe(0);

      bridge.rejectedCommands = 3;
      bridge.droppedCommandBytes = 24;
      const tickFn = (engine as unknown as { tick(dt: number): void }).tick.bind(engine);
      tickFn(1 / 60);

      expect(engine.stats.rejectedCommands).toBe(3);
      expect(engine.stats.droppedCommandBytes).toBe(24);
      expect(warnSpy).toHaveBeenCalledTimes(1);

      // No repeat warning while counters stay constant
      tickFn(1 / 60);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      engine.destroy();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('tracks RawAPI spawn/despawn in engine.stats.entityCount and enforces maxEntities (C1.5)', () => {
    const cfg = defaultConfig();
    cfg.maxEntities = 3;
    const engine = Hyperion.fromParts(cfg, mockBridge(), null);
    const h0 = engine.spawn();
    const r1 = engine.raw.spawn();
    const r2 = engine.raw.spawn();
    expect(engine.stats.entityCount).toBe(3);

    expect(() => engine.raw.spawn()).toThrow(/Entity limit reached \(3\)/);
    expect(engine.stats.entityCount).toBe(3);

    engine.raw.despawn(r1);
    expect(engine.stats.entityCount).toBe(2);
    const r3 = engine.raw.spawn();
    expect(r3).toBeTypeOf('number');
    expect(engine.stats.entityCount).toBe(3);

    h0.destroy();
    engine.raw.despawn(r2);
    engine.raw.despawn(r3);
    expect(engine.stats.entityCount).toBe(0);
    engine.destroy();
  });

  it('picking.hitTest observes active ImmediateState overrides coherently and restores shadow buffers (C1.5)', () => {
    const bridge = mockBridge();
    const transforms = new Float32Array(16);
    transforms[0] = 1; transforms[5] = 1; transforms[10] = 1; transforms[15] = 1;
    const bounds = new Float32Array([0, 0, -5, 2]);
    const entityIds = new Uint32Array([77]);
    (bridge as { latestRenderState: typeof bridge.latestRenderState }).latestRenderState = {
      entityCount: 1,
      transforms,
      bounds,
      renderMeta: new Uint32Array([0, 0]),
      texIndices: new Uint32Array(1),
      primParams: new Float32Array(8),
      entityIds,
      listenerX: 0, listenerY: 0, listenerZ: 0,
      ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
      transparentCount: 0, entityIdsGeneration: 1,
      tickCount: 1,
      dirtyCount: 0, dirtyRatio: 0, stagingData: null, dirtyIndices: null,
    };
    const cfg = defaultConfig();
    cfg.canvas = {
      width: 100,
      height: 100,
      clientWidth: 100,
      clientHeight: 100,
    } as unknown as HTMLCanvasElement;
    const engine = Hyperion.fromParts(cfg, bridge, null);
    engine.cam.setOrthographic(20, 20, 0.1, 100);
    engine.cam.position(0, 0, 0);

    // Initially centered at (0, 0) -> center pixel (50, 50) hits 77
    expect(engine.picking.hitTest(50, 50)).toBe(77);

    // Move entity immediately to (6, 0) without waiting for WASM
    const imm = (engine as unknown as { immediateState: { set(id: number, x: number, y: number, z: number | null): void } }).immediateState;
    imm.set(77, 6, 0, null);
    expect(engine.picking.hitTest(50, 50)).toBeNull();
    // x = +6 in [-10, +10] maps to cssX = 80
    expect(engine.picking.hitTest(80, 50)).toBe(77);
    // Underlying shadow bounds restored
    expect(bounds[0]).toBe(0);
    engine.destroy();
  });

  it('C2.1: running/paused/stop, loop setters, step/stepTicks, renderMode and requestRender', () => {
    const rafQueue = new Map<number, FrameRequestCallback>();
    let nextRaf = 1;
    vi.stubGlobal('requestAnimationFrame', vi.fn((cb: FrameRequestCallback) => {
      const id = nextRaf++;
      rafQueue.set(id, cb);
      return id;
    }));
    vi.stubGlobal('cancelAnimationFrame', vi.fn((id: number) => {
      rafQueue.delete(id);
    }));

    const setLoopConfig = vi.fn();
    const stepTicks = vi.fn();
    const setRenderMode = vi.fn();
    const requestRender = vi.fn();
    const setPaused = vi.fn();
    const tick = vi.fn();
    const bridge = mockBridge();
    bridge.tick = tick;
    (bridge as { setLoopConfig?: typeof setLoopConfig }).setLoopConfig = setLoopConfig;
    (bridge as { stepTicks?: typeof stepTicks }).stepTicks = stepTicks;
    (bridge as { setRenderMode?: typeof setRenderMode }).setRenderMode = setRenderMode;
    (bridge as { requestRender?: typeof requestRender }).requestRender = requestRender;
    (bridge as { setPaused?: typeof setPaused }).setPaused = setPaused;
    (bridge as { interpolationAlpha?: number }).interpolationAlpha = 0.625;

    const engine = Hyperion.fromParts(defaultConfig(), bridge, null);
    expect(engine.running).toBe(false);
    expect(engine.paused).toBe(false);
    expect(engine.timeScale).toBe(1);
    expect(engine.maxSubSteps).toBe(10);
    expect(engine.interpolation).toBe(true);
    expect(engine.interpolationAlpha).toBe(0.625);
    expect(engine.renderMode).toBe('continuous');

    // start() -> pause() -> stop() clears running & paused cleanly
    engine.start();
    expect(engine.running).toBe(true);
    expect(engine.paused).toBe(false);
    expect(rafQueue.size).toBe(1);

    engine.pause();
    expect(engine.running).toBe(true);
    expect(engine.paused).toBe(true);
    expect(rafQueue.size).toBe(0);

    engine.stop();
    expect(engine.running).toBe(false);
    expect(engine.paused).toBe(false);
    expect(setPaused).toHaveBeenLastCalledWith(true);

    // Timing & interpolation property validation and forwarding
    engine.timeScale = 0.5;
    engine.fixedTimestep = 1 / 120;
    engine.maxSubSteps = 4;
    engine.interpolation = false;
    expect(engine.timeScale).toBe(0.5);
    expect(engine.fixedTimestep).toBeCloseTo(1 / 120, 6);
    expect(engine.maxSubSteps).toBe(4);
    expect(engine.interpolation).toBe(false);
    expect(setLoopConfig).toHaveBeenCalledWith({ timeScale: 0.5 });
    expect(setLoopConfig).toHaveBeenCalledWith({ fixedTimestep: 1 / 120 });
    expect(setLoopConfig).toHaveBeenCalledWith({ maxSubSteps: 4 });
    expect(setLoopConfig).toHaveBeenCalledWith({ interpolation: false });

    expect(() => { engine.timeScale = -1; }).toThrow(RangeError);
    expect(() => { engine.fixedTimestep = Number.NaN; }).toThrow(RangeError);
    expect(() => { engine.maxSubSteps = 0; }).toThrow(RangeError);
    expect(() => { engine.step(-0.1); }).toThrow(RangeError);
    expect(() => { engine.stepTicks(1.5); }).toThrow(RangeError);

    // step() & stepTicks() run hooks synchronously without scheduling RAF
    const phases: string[] = [];
    engine.addHook('preTick', () => phases.push('pre'));
    engine.addHook('postTick', () => phases.push('post'));
    engine.step(0.02);
    expect(tick).toHaveBeenCalledWith(0.02);
    expect(phases).toEqual(['pre', 'post']);

    phases.length = 0;
    engine.stepTicks(5);
    expect(stepTicks).toHaveBeenCalledWith(5);
    expect(phases).toEqual(['pre', 'post']);

    // on-demand renderMode + requestRender forwards to loop & bridge
    engine.renderMode = 'on-demand';
    expect(engine.renderMode).toBe('on-demand');
    expect(setRenderMode).toHaveBeenCalledWith('on-demand');

    engine.start();
    const initialCb = Array.from(rafQueue.values())[0];
    rafQueue.clear();
    initialCb(16);
    // In on-demand mode, frame does NOT self-rearm
    expect(rafQueue.size).toBe(0);

    engine.requestRender();
    expect(requestRender).toHaveBeenCalledTimes(1);
    expect(rafQueue.size).toBe(1);

    engine.destroy();
  });

  it('C2.2: clear(), reset(), createSnapshot()/restoreSnapshot() with texture URLs, and getStateHash()', async () => {
    let activeIds: number[] = [];
    const bridge = mockBridge();
    const resetSpy = vi.fn(async () => {
      activeIds = [];
    });
    let savedBytes: Uint8Array = new Uint8Array(0);
    const snapCreateSpy = vi.fn(async () => ({
      wasmBytes: new Uint8Array([0x48, 0x53, 0x4e, 0x50, 4, 0, 0, 0]),
      entityIds: [...activeIds],
    }));
    const snapRestoreSpy = vi.fn(async (bytes: Uint8Array) => {
      savedBytes = bytes;
      return { ok: true, entityIds: [0, 5] };
    });
    const setLoopConfig = vi.fn();
    (bridge as { reset?: typeof resetSpy }).reset = resetSpy;
    (bridge as { snapshotCreate?: typeof snapCreateSpy }).snapshotCreate = snapCreateSpy;
    (bridge as { snapshotRestore?: typeof snapRestoreSpy }).snapshotRestore = snapRestoreSpy;
    (bridge as { setLoopConfig?: typeof setLoopConfig }).setLoopConfig = setLoopConfig;
    (bridge as { getStateHash?: () => Promise<bigint | null> }).getStateHash = async () => 123456n;

    const engine = Hyperion.fromParts(defaultConfig(), bridge, null);
    engine.timeScale = 0.25;
    engine.cam.position(4, 5, 6);
    const e0 = engine.spawn();
    activeIds.push(e0.id);
    expect(engine.stats.entityCount).toBe(1);

    // clear() resets WASM world & entities while preserving timeScale & camera
    setLoopConfig.mockClear();
    await engine.clear();
    expect(resetSpy).toHaveBeenCalledTimes(1);
    expect(engine.stats.entityCount).toBe(0);
    expect(engine.timeScale).toBe(0.25);
    expect(setLoopConfig).toHaveBeenCalledWith(expect.objectContaining({ timeScale: 0.25 }));

    const e1 = engine.spawn();
    activeIds = [e1.id];
    const snap = await engine.createSnapshot();
    expect(snap.version).toBe(1);
    expect(snap.entityIds).toEqual([e1.id]);

    // reset() also resets loopConfig & camera back to defaults
    await engine.reset();
    expect(resetSpy).toHaveBeenCalledTimes(2);
    expect(engine.timeScale).toBe(1);

    const ok = await engine.restoreSnapshot(snap);
    expect(ok).toBe(true);
    expect(savedBytes).toEqual(snap.wasmBytes);
    expect(engine.stats.entityCount).toBe(2); // entityIds: [0, 5]
    expect(engine.timeScale).toBe(0.25);

    expect(await engine.getStateHash()).toBe(123456n);
    engine.destroy();
  });

  it('C2.3: destroy({ recursive: true }) / despawnRecursive() marks child handles dead, decrements entityCount, and drains descendant quarantine', async () => {
    const { createRingBuffer, RingBufferProducer } = await import('./ring-buffer');
    const { BackpressuredProducer } = await import('./backpressure');
    const sab = createRingBuffer(64 * 1024);
    const bp = new BackpressuredProducer(new RingBufferProducer(sab));
    let nextSeq = 0;
    let processedSeq = 0;
    let tickCount = 0;
    const bridge: EngineBridge = {
      mode: ExecutionMode.SingleThread,
      commandBuffer: bp,
      get nextTickSeq() { return nextSeq; },
      get processed() { return { seq: processedSeq, tickCount }; },
      tick: vi.fn(() => {
        bp.flush();
        nextSeq += 1;
        processedSeq = nextSeq;
        tickCount += 1;
      }),
      ready: vi.fn(async () => {}),
      destroy: vi.fn(),
      latestRenderState: null,
    };

    const engine = Hyperion.fromParts(defaultConfig(), bridge, null);
    (engine as unknown as { ids: EntityIdAllocator }).ids = new EntityIdAllocator(2); // 3 IDs total: reuse requires quarantine release
    const root = engine.spawn();
    const child = engine.spawn();
    const grand = engine.spawn();
    child.parent(root.id);
    grand.parent(child.id);
    expect(engine.stats.entityCount).toBe(3);

    root.despawnRecursive();
    expect(root.alive).toBe(false);
    expect(child.alive).toBe(false);
    expect(grand.alive).toBe(false);
    expect(engine.stats.entityCount).toBe(0);

    // Flush DespawnRecursive & advance two frame ticks so quarantine clears for ALL 3 IDs.
    engine.step(1 / 60);
    engine.step(1 / 60);
    const re1 = engine.spawn();
    const re2 = engine.spawn();
    const re3 = engine.spawn();
    expect([re1.alive, re2.alive, re3.alive]).toEqual([true, true, true]);
    engine.destroy();
  });

  it('C2.4: engine.slotOf(), views.slotOf(), engine.getEntity() (including lazy post-restore), and EntityHandle live readback', async () => {
    const bridge = mockBridge();
    let tickCount = 1;
    let entityIdsGen = 1;
    const renderTransforms = new Float32Array(32);
    // Entity 100 at slot 0: translation (12, 34, -2), scale (2, 3, 1)
    renderTransforms[0] = 2; renderTransforms[5] = 3; renderTransforms[10] = 1; renderTransforms[15] = 1;
    renderTransforms[12] = 12; renderTransforms[13] = 34; renderTransforms[14] = -2;
    // Entity 200 at slot 1: translation (56, 78, 0), scale (1, 1, 1)
    renderTransforms[16] = 1; renderTransforms[21] = 1; renderTransforms[26] = 1; renderTransforms[31] = 1;
    renderTransforms[28] = 56; renderTransforms[29] = 78; renderTransforms[30] = 0;

    const entityIds = new Uint32Array([100, 200]);
    const renderMeta = new Uint32Array([
      (7 & 0xffff) | ((0 << 16) >>> 0), (1 << 8) | 4, // slot 0: mesh 7, alpha 1, visible + transparent, prim=4
      (2 & 0xffff) | ((32768 << 16) >>> 0), (1 << 7), // slot 1: mesh 2, alpha ~0.5, hidden (bit 7), prim=0
    ]);
    const texIndices = new Uint32Array([9, 3]);
    const primParams = new Float32Array(16);
    primParams[0] = 0.1; primParams[1] = 0.2; primParams[2] = 0.8; primParams[3] = 0.9;
    primParams[4] = 0.5; primParams[5] = 0.6; primParams[6] = 0.7; primParams[7] = 1;

    const st: any = {
      entityCount: 2,
      transforms: renderTransforms,
      bounds: new Float32Array(8),
      texIndices,
      renderMeta,
      primParams,
      entityIds,
      tickCount,
      transparentCount: 1,
      entityIdsGeneration: entityIdsGen,
      ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
    };
    (bridge as any).latestRenderState = st;
    (bridge as any).tick = vi.fn(() => {
      tickCount += 1;
      st.tickCount = tickCount;
    });
    (bridge as any).snapshotRestore = vi.fn(async () => ({ ok: true, entityIds: [100, 200] }));

    const engine = Hyperion.fromParts(defaultConfig(), bridge, null);
    expect(engine.slotOf(100)).toBe(0);
    expect(engine.slotOf(200)).toBe(1);
    expect(engine.slotOf(999)).toBe(-1);

    // Swap-remove simulation: bump entityIdsGeneration -> O(1) cache rebuilds
    entityIds[0] = 200;
    entityIds[1] = 100;
    entityIdsGen = 2;
    st.entityIdsGeneration = entityIdsGen;
    expect(engine.slotOf(200)).toBe(0);
    expect(engine.slotOf(100)).toBe(1);

    // SystemViews.slotOf works inside hooks
    let hookSlot200 = -1;
    engine.addHook('postTick', (_dt, views) => {
      hookSlot200 = views?.slotOf(200) ?? -1;
    });
    engine.step(1 / 60);
    expect(hookSlot200).toBe(0);

    // Snapshot restore: getEntity lazily materializes handle backed by live render state
    await engine.restoreSnapshot({
      version: 1,
      wasmBytes: new Uint8Array([0x48, 0x53, 0x4e, 0x50, 5, 0, 0, 0]),
      textures: {},
      entityIds: [100, 200],
      loopConfig: {},
    });
    expect(engine.getEntity(999)).toBeNull();
    const rawId = engine.raw.spawn();
    expect(engine.getEntity(rawId)).toBeNull();

    // Put entity 100 back at slot 0 for handle readback check
    entityIds[0] = 100;
    entityIds[1] = 200;
    st.entityIdsGeneration = 3;
    const h100 = engine.getEntity(100);
    expect(h100).not.toBeNull();
    expect(engine.getEntity(100)).toBe(h100); // Cached identity
    expect(h100!.slot).toBe(0);
    expect(h100!.getWorldPosition()).toEqual([12, 34, -2]);
    expect(h100!.getPosition()).toEqual([12, 34, -2]);
    expect(h100!.getScale()).toEqual([2, 3, 1]);
    expect(h100!.getTexture()).toBe(9);
    expect(h100!.getMesh()).toBe(7);
    expect(h100!.getPrimitive()).toBe(4);
    expect(h100!.getVisible()).toBe(true);
    expect(h100!.getTransparent()).toBe(true);
    expect(h100!.getAlpha()).toBe(1);

    const h200 = engine.getEntity(200)!;
    expect(h200.getVisible()).toBe(false);
    expect(h200.getAlpha()).toBeCloseTo(32767 / 65535, 3);

    // Pre-tick mutation updates shadow immediately
    h100!.position(99, 88);
    expect(h100!.getPosition()).toEqual([99, 88, 0]);
    expect(h100!.position()).toEqual([99, 88, 0]);

    // After tick completes, live WASM transform supersedes pre-tick shadow on root entity
    engine.step(1 / 60);
    expect(h100!.getPosition()).toEqual([12, 34, -2]);

    engine.destroy();
  });

  it('C2.5: RawAPI hierarchy integration (setParent + despawnRecursive + unparent keepWorldTransform)', () => {
    const bridge = mockBridge();
    const engine = Hyperion.fromParts(defaultConfig(), bridge, null);
    const parent = engine.raw.spawn();
    const child = engine.raw.spawn();
    engine.raw.setParent(child, parent);
    expect(engine.stats.entityCount).toBe(2);

    engine.raw.despawnRecursive(parent);
    expect(engine.stats.entityCount).toBe(0);
    expect(bridge.commandBuffer.despawnRecursive).toHaveBeenCalledWith(parent);
    // Child was cascade-freed so commands to child now drop cleanly.
    const callsBefore = (bridge.commandBuffer.setPosition as ReturnType<typeof vi.fn>).mock.calls.length;
    engine.raw.setPosition(child, 5, 6);
    expect((bridge.commandBuffer.setPosition as ReturnType<typeof vi.fn>).mock.calls.length).toBe(callsBefore);
    engine.destroy();
  });

  it('C3.3: exposes createDynamicTexture, updateTexture, and memoryStats.gpuTextureBytes across Modes A and B/C', async () => {
    const bridgeA = mockBridge();
    const createDynA = vi.fn(async () => 0x0004_0001 as any);
    const updateTexA = vi.fn();
    (bridgeA as { createDynamicTexture?: typeof createDynA }).createDynamicTexture = createDynA;
    (bridgeA as { updateTexture?: typeof updateTexA }).updateTexture = updateTexA;
    (bridgeA as { gpuTextureBytes?: number }).gpuTextureBytes = 65_536;

    const engA = Hyperion.fromParts(defaultConfig(), bridgeA, null);
    expect(engA.memoryStats.gpuTextureBytes).toBe(65_536);
    const handleA = await engA.createDynamicTexture(64, 32, { colorSpace: 'linear' });
    expect(handleA).toBe(0x0004_0001);
    const px = new Uint8Array([1, 2, 3, 4]);
    engA.updateTexture(handleA, px, { x: 0, y: 0, width: 1, height: 1 });
    expect(createDynA).toHaveBeenCalledWith(64, 32, { colorSpace: 'linear' });
    expect(updateTexA).toHaveBeenCalledWith(handleA, px, { x: 0, y: 0, width: 1, height: 1 });
    engA.destroy();

    const bridgeB = mockBridge();
    const createDynB = vi.fn(() => 0x0004_0002 as any);
    const updateTexB = vi.fn();
    const rendererB = {
      gpuBufferBytes: 1024,
      gpuTextureBytes: 131_072,
      render: vi.fn(),
      destroy: vi.fn(),
      textureManager: {
        getTierUtilization: () => [0, 0, 0, 0],
        createDynamicTexture: createDynB,
        updateTexture: updateTexB,
        shrinkUnusedTiers: vi.fn(),
      },
    } as any;
    const engB = Hyperion.fromParts(defaultConfig(), bridgeB, rendererB);
    expect(engB.memoryStats.gpuTextureBytes).toBe(131_072);
    const handleB = await engB.createDynamicTexture(32, 32, { colorSpace: 'srgb' });
    expect(handleB).toBe(0x0004_0002);
    engB.updateTexture(handleB, px);
    expect(updateTexB).toHaveBeenCalledWith(handleB, px, undefined);
    engB.destroy();
  });

  it('C4.4: Camera 2.0 resize updates perspective aspect and autoResize ResizeObserver disconnects on destroy', () => {
    let observedCallback: ResizeObserverCallback | null = null;
    const observe = vi.fn();
    const disconnect = vi.fn();
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: ResizeObserverCallback) { observedCallback = cb; }
      observe = observe;
      disconnect = disconnect;
      unobserve = vi.fn();
    });

    try {
      const bridge = mockBridge();
      const canvas = { width: 400, height: 300, clientWidth: 400, clientHeight: 300 } as unknown as HTMLCanvasElement;
      const engine = Hyperion.fromParts({ ...defaultConfig(), canvas, autoResize: true }, bridge, null);
      expect(observe).toHaveBeenCalledWith(canvas);

      engine.cam.setPerspective(Math.PI / 3, 4 / 3, 0.1, 100);
      observedCallback!([{ contentRect: { width: 800, height: 400 } } as ResizeObserverEntry], {} as ResizeObserver);

      expect(engine.viewportSize).toEqual([800, 400]);
      expect(engine.cam.aspect).toBeCloseTo(2, 5);
      expect(canvas.width).toBe(800);
      expect(canvas.height).toBe(400);

      engine.destroy();
      expect(disconnect).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('C4.5: unifies EntityHandle.data() with ctx.storage, emits lifecycle events, evicts storage on release, and installs HyperionConfig.plugins', async () => {
    const installed: string[] = [];
    const autoPlugin: HyperionPlugin = {
      name: 'auto-test',
      version: '1.0.0',
      install(ctx) {
        installed.push(ctx.engine ? 'engine-ok' : 'no-engine');
      },
    };
    expect(validateConfig({ ...defaultConfig(), headless: true, plugins: [autoPlugin] }).plugins).toHaveLength(1);

    const bridge = mockBridge();
    const engine = Hyperion.fromParts(defaultConfig(), bridge, null);
    engine.use(autoPlugin);
    expect(installed).toEqual(['engine-ok']);

    const events: Array<{ type: string; id: number }> = [];
    let sharedMap: Map<number, { hp: number }> | undefined;
    engine.use({
      name: 'storage-plugin',
      version: '1.0.0',
      install(ctx) {
        sharedMap = ctx.storage.createMap<{ hp: number }>('stats');
        ctx.events.on('entity:spawned', (entityId) => events.push({ type: 'spawned', id: entityId }));
      },
    });

    const e = engine.spawn();
    e.data('stats', { hp: 42 });
    expect(sharedMap!.get(e.id)).toEqual({ hp: 42 });
    expect(e.data('stats')).toEqual({ hp: 42 });
    expect(events).toEqual([{ type: 'spawned', id: e.id }]);

    const id = e.id;
    e.destroy();
    expect(sharedMap!.has(id)).toBe(false);

    engine.destroy();
  });

  it('initializes default orthographic camera projection on construction without requiring resize()', () => {
    const canvas = { width: 800, height: 600, clientWidth: 800, clientHeight: 600 } as unknown as HTMLCanvasElement;
    const engine = Hyperion.fromParts({ ...defaultConfig(), canvas }, mockBridge(), mockRenderer());
    expect(engine.cam.height).toBeCloseTo(20, 6);
    expect(engine.cam.width).toBeCloseTo(20 * (800 / 600), 6);
    expect(engine.cam.viewProjection[0]).toBeGreaterThan(0);
    expect(engine.cam.viewProjection[5]).toBeGreaterThan(0);

    const vp0Before = engine.cam.viewProjection[0];
    engine.cam.zoom(2);
    expect(engine.cam.width).toBeCloseTo(10 * (800 / 600), 6);
    expect(engine.cam.viewProjection[0]).toBeCloseTo(vp0Before * 2, 6);
    engine.destroy();
  });
});
