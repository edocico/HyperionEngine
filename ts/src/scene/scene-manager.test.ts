import { describe, it, expect, vi } from 'vitest';
import { Hyperion } from '../hyperion';
import type { EngineBridge } from '../worker-bridge';
import type { Renderer } from '../renderer';
import type { ResolvedConfig } from '../types';
import { ExecutionMode } from '../capabilities';
import { SelectionManager } from '../selection';
import { createFadeTransition, createCrossfadeTransition } from './transitions';

function mockBridge(): EngineBridge {
  return {
    mode: ExecutionMode.SingleThread,
    commandBuffer: {
      setDespawnWrittenListener: vi.fn(),
      setReferenceGuard: vi.fn(),
      spawnEntity: vi.fn(() => true),
      despawnEntity: vi.fn(() => true),
      setPosition: vi.fn(() => true),
      setVelocity: vi.fn(() => true),
      setRotation: vi.fn(() => true),
      setRotation2D: vi.fn(() => true),
      setScale: vi.fn(() => true),
      setDepth: vi.fn(() => true),
      setVisible: vi.fn(() => true),
      setActive: vi.fn(() => true),
      setTransparent: vi.fn(() => true),
      setAlpha: vi.fn(() => true),
      setTextureLayer: vi.fn(() => true),
      setMeshHandle: vi.fn(() => true),
      setRenderPrimitive: vi.fn(() => true),
      setParent: vi.fn(() => true),
      setListenerPosition: vi.fn(() => true),
      setPrimParams0: vi.fn(() => true),
      setPrimParams1: vi.fn(() => true),
      setBlendMode: vi.fn(() => true),
      setAlphaTest: vi.fn(() => true),
      setAnchor: vi.fn(() => true),
      setSkew: vi.fn(() => true),
      setLightingBackend: vi.fn(() => true),
      setAmbientLight: vi.fn(() => true),
      writeCommand: vi.fn(() => true),
      flush: vi.fn(),
      pendingCount: 0,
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
      unloadTexture: vi.fn(() => true),
      selectKTX2Variant: vi.fn((v) => v.rgba8 ?? v.fallback ?? null),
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

function createTestEngine() {
  const cfg: ResolvedConfig = {
    canvas: { width: 800, height: 600 } as HTMLCanvasElement,
    maxEntities: 1000,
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
  return Hyperion.fromParts(cfg, mockBridge(), mockRenderer());
}

describe('SceneManager', () => {
  it('runs full load/unload lifecycle, tracks entities/prefabs/hooks, and emits events', async () => {
    const engine = createTestEngine();
    const events: string[] = [];
    engine.events.on('scene:loading', ({ name }) => events.push(`loading:${name}`));
    engine.events.on('scene:loaded', ({ name }) => events.push(`loaded:${name}`));
    engine.events.on('scene:unloaded', ({ name }) => events.push(`unloaded:${name}`));

    let updateCalls = 0;
    let teardownCalled = false;
    let cleanupCalled = false;

    engine.prefabs.register('crate', { root: { scale: 1 } });
    engine.scenes.register('level1', {
      setup(ctx) {
        ctx.spawn().position(1, 2);
        ctx.spawnPrefab('crate', { x: 3, y: 4 });
        ctx.onCleanup(() => { cleanupCalled = true; });
      },
      onUpdate() {
        updateCalls++;
      },
      teardown() {
        teardownCalled = true;
      },
    });

    await engine.scenes.load('level1');
    expect(engine.scenes.current).toBe('level1');
    expect(engine.scenes.getState('level1')).toBe('active');
    expect(engine.stats.entityCount).toBe(2);

    engine.step(0.016);
    expect(updateCalls).toBe(1);

    await engine.scenes.unload('level1');
    expect(teardownCalled).toBe(true);
    expect(cleanupCalled).toBe(true);
    expect(engine.stats.entityCount).toBe(0);
    expect(engine.scenes.current).toBeNull();
    expect(events).toEqual(['loading:level1', 'loaded:level1', 'unloaded:level1']);

    engine.step(0.016);
    expect(updateCalls).toBe(1);
    engine.destroy();
  });

  it('rolls back spawned entities if setup throws', async () => {
    const engine = createTestEngine();
    engine.scenes.register('broken', {
      setup(ctx) {
        ctx.spawn().position(0, 0);
        throw new Error('setup boom');
      },
    });

    await expect(engine.scenes.load('broken')).rejects.toThrow('setup boom');
    expect(engine.stats.entityCount).toBe(0);
    expect(engine.scenes.current).toBeNull();
    expect(engine.scenes.getState('broken')).toBe('unloaded');
    engine.destroy();
  });

  it('supports additive scenes with pauseUnderlying and automatic resume on unloadAdditive', async () => {
    const engine = createTestEngine();
    let worldUpdates = 0;
    let hudUpdates = 0;

    engine.scenes.register('world', {
      setup(ctx) { ctx.spawn().position(0, 0); },
      onUpdate() { worldUpdates++; },
    });
    engine.scenes.register('pauseMenu', {
      setup(ctx) { ctx.spawn().position(1, 1); },
      onUpdate() { hudUpdates++; },
    });

    await engine.scenes.load('world');
    await engine.scenes.pushAdditive('pauseMenu', { pauseUnderlying: true });

    expect(engine.scenes.activeScenes).toEqual(['world', 'pauseMenu']);
    expect(engine.scenes.getState('world')).toBe('paused');
    expect(engine.scenes.getState('pauseMenu')).toBe('active');
    expect(engine.stats.entityCount).toBe(2);

    engine.step(0.016);
    expect(worldUpdates).toBe(0);
    expect(hudUpdates).toBe(1);

    await engine.scenes.unloadAdditive('pauseMenu');
    expect(engine.scenes.getState('world')).toBe('active');
    expect(engine.stats.entityCount).toBe(1);

    engine.step(0.016);
    expect(worldUpdates).toBe(1);
    engine.destroy();
  });

  it('executes fade and crossfade transitions cleanly without leaking overlay entities', async () => {
    const engine = createTestEngine();
    const order: string[] = [];
    const alphas: number[] = [];
    const weights: Array<[number, number]> = [];

    engine.scenes.register('a', {
      setup(ctx) {
        ctx.spawn().position(-2, 0);
        order.push('setup:a');
      },
      teardown() { order.push('teardown:a'); },
    });
    engine.scenes.register('b', {
      setup(ctx) {
        ctx.spawn().position(2, 0);
        order.push('setup:b');
      },
      teardown() { order.push('teardown:b'); },
    });

    await engine.scenes.load('a');
    await engine.scenes.transitionTo('b', createFadeTransition({
      durationMs: 0,
      steps: 2,
      delay: async () => {},
      onAlpha: (a) => alphas.push(a),
    }));

    expect(engine.scenes.current).toBe('b');
    expect(engine.stats.entityCount).toBe(1); // overlay destroyed
    expect(alphas[0]).toBeGreaterThanOrEqual(0);
    expect(alphas[alphas.length - 1]).toBe(0);
    expect(order).toEqual(['setup:a', 'teardown:a', 'setup:b']);

    await engine.scenes.transitionTo('a', createCrossfadeTransition({
      durationMs: 0,
      steps: 2,
      delay: async () => {},
      onWeight: (from, to) => weights.push([from, to]),
    }));

    expect(engine.scenes.current).toBe('a');
    expect(weights).toEqual([
      [0.5, 0.5],
      [0, 1],
    ]);
    expect(engine.stats.entityCount).toBe(1);
    engine.destroy();
  });
});
