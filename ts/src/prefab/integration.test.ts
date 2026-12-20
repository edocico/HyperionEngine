import { describe, it, expect, vi } from 'vitest';
import { Hyperion } from '../hyperion';
import type { EngineBridge } from '../worker-bridge';
import type { Renderer } from '../renderer';
import type { ResolvedConfig } from '../types';
import { ExecutionMode } from '../capabilities';
import { SelectionManager } from '../selection';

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
      setScale: vi.fn(() => true),
      setDepth: vi.fn(() => true),
      setVisible: vi.fn(() => true),
      setTextureLayer: vi.fn(() => true),
      setMeshHandle: vi.fn(() => true),
      setRenderPrimitive: vi.fn(() => true),
      setParent: vi.fn(() => true),
      setListenerPosition: vi.fn(() => true),
      setPrimParams0: vi.fn(() => true),
      setPrimParams1: vi.fn(() => true),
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

describe('Prefab facade integration', () => {
  it('engine.prefabs is defined and has register/spawn methods', () => {
    const engine = Hyperion.fromParts(defaultConfig(), mockBridge(), mockRenderer());
    expect(engine.prefabs).toBeDefined();
    expect(typeof engine.prefabs.register).toBe('function');
    expect(typeof engine.prefabs.spawn).toBe('function');
    engine.destroy();
  });

  it('spawns a prefab with children through the facade', () => {
    const bridge = mockBridge();
    const engine = Hyperion.fromParts(defaultConfig(), bridge, mockRenderer());

    engine.prefabs.register('player', {
      mode: '3d',
      root: { position: [10, 20, 0], scale: 2 },
      children: {
        weapon: { position: [1, 0, 0] },
        shield: { position: [-1, 0, 0], scale: [0.5, 0.5, 0.5] },
      },
    });

    const instance = engine.prefabs.spawn('player');
    expect(instance.root.alive).toBe(true);
    expect(instance.child('weapon')?.alive).toBe(true);
    expect(instance.child('shield')?.alive).toBe(true);
    expect(instance.childNames).toEqual(['weapon', 'shield']);

    // 3 entities spawned: root + 2 children
    expect(bridge.commandBuffer.spawnEntity).toHaveBeenCalledTimes(3);

    engine.destroy();
  });

  it('a 2D template spawns its root and children as 2D entities', () => {
    const bridge = mockBridge();
    const engine = Hyperion.fromParts(defaultConfig(), bridge, mockRenderer());
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      engine.prefabs.register('ship', {
        mode: '2d',
        root: { position: [10, 20], scale: 2, rotation: 0.5 },
        children: { gun: { position: [1, 0], scale: [0.5, 0.5] } },
      });
      const instance = engine.prefabs.spawn('ship', { x: 5 });
      const cb = bridge.commandBuffer;
      expect(cb.spawnEntity).toHaveBeenCalledWith(instance.root.id, true);
      expect(cb.spawnEntity).toHaveBeenCalledWith(instance.child('gun')!.id, true);
      expect(instance.root.is2D && instance.child('gun')!.is2D).toBe(true);
      // A uniform scale is (s, s, 1) on a 2D entity: no 3D-only argument.
      expect(cb.setScale).toHaveBeenCalledWith(instance.root.id, 2, 2, 1);
      expect(cb.setPosition).toHaveBeenLastCalledWith(instance.child('gun')!.id, 1, 0, 0);
      instance.moveTo(7, 8);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      engine.destroy();
    }
  });

  it('moveTo keeps the z a spawn override set, not the template z', () => {
    const bridge = mockBridge();
    const engine = Hyperion.fromParts(defaultConfig(), bridge, mockRenderer());
    engine.prefabs.register('layered', { mode: '3d', root: { position: [0, 0, 0] } });
    const instance = engine.prefabs.spawn('layered', { x: 1, y: 1, z: 0.5 });
    instance.moveTo(2, 2);
    expect(bridge.commandBuffer.setPosition).toHaveBeenLastCalledWith(instance.root.id, 2, 2, 0.5);
    engine.destroy();
  });

  it('destroyAll despawns all entities', () => {
    const bridge = mockBridge();
    const engine = Hyperion.fromParts(defaultConfig(), bridge, mockRenderer());

    engine.prefabs.register('npc', {
      root: { position: [0, 0, 0] },
      children: {
        hat: { position: [0, 1, 0] },
      },
    });

    const instance = engine.prefabs.spawn('npc');
    instance.destroyAll();

    // 2 despawnEntity calls: child first, then root
    expect(bridge.commandBuffer.despawnEntity).toHaveBeenCalledTimes(2);

    engine.destroy();
  });

  it('a spawn that fails part-way destroys what it already spawned', () => {
    const bridge = mockBridge();
    const config = defaultConfig();
    config.maxEntities = 2;
    const engine = Hyperion.fromParts(config, bridge, mockRenderer());
    engine.prefabs.register('ship', {
      root: { position: [0, 0, 0] },
      children: { a: { position: [1, 0, 0] }, b: { position: [2, 0, 0] } },
    });

    expect(() => engine.prefabs.spawn('ship')).toThrow(/Entity limit/);
    expect(engine.stats.entityCount).toBe(0);
    expect(bridge.commandBuffer.despawnEntity).toHaveBeenCalledTimes(2);
    expect(() => engine.spawn()).not.toThrow();

    engine.destroy();
  });

  it('spawns nested prefabs recursively through Hyperion facade and cleans up on destroyAll', () => {
    const bridge = mockBridge();
    const engine = Hyperion.fromParts(defaultConfig(), bridge, mockRenderer());

    engine.prefabs.register('wheel', {
      root: { scale: 0.5, depth: 1 },
    });
    engine.prefabs.register('rover', {
      root: {
        position: [0, 0],
        children: {
          front: { prefab: 'wheel', position: [1, -1] },
          rear: { prefab: 'wheel', position: [-1, -1] },
        },
      },
    });

    const inst = engine.prefabs.spawn('rover', {
      x: 4,
      y: 2,
      nodes: { front: { visible: false } },
    });
    expect(inst.allEntities).toHaveLength(3);
    expect(inst.child('front')?.visible()).toBe(false);
    expect(inst.child('rear')?.visible()).toBe(true);
    expect(engine.stats.entityCount).toBe(3);

    inst.destroyAll();
    expect(engine.stats.entityCount).toBe(0);
    engine.destroy();
  });
});
