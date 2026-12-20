import { describe, it, expect, vi } from 'vitest';
import { Hyperion } from '../hyperion';
import type { EngineBridge } from '../worker-bridge';
import type { Renderer } from '../renderer';
import type { ResolvedConfig, TextureHandle } from '../types';
import { ExecutionMode } from '../capabilities';
import { SelectionManager } from '../selection';
import {
  deserializeScene,
  parseSceneJson,
  saveSceneWithSnapshot,
  serializeScene,
  serializeSceneJson,
  validateSerializedScene,
} from './serializer';

function createEngine() {
  const bridge: EngineBridge = {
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
    snapshotCreate: vi.fn(async () => ({
      wasmBytes: new Uint8Array([1, 2, 3, 4]),
      entityIds: [1],
    })),
    snapshotRestore: vi.fn(async () => ({
      ok: true,
      entityIds: [1],
    })),
    latestRenderState: {
      entityCount: 0,
      entityIds: new Uint32Array(0),
      transforms: new Float32Array(0),
      bounds: new Float32Array(0),
      renderMeta: new Uint32Array(0),
      texIndices: new Uint32Array(0),
      primParams: new Float32Array(0),
      tickCount: 1,
      ambientR: 0.2,
      ambientG: 0.3,
      ambientB: 0.4,
      ambientIntensity: 0.9,
      lightingBackend: 1,
      transparentCount: 0,
      entityIdsGeneration: 1,
    } as any,
  };
  const renderer: Renderer = {
    render: vi.fn(),
    textureManager: {
      loadTexture: vi.fn(async () => 42 as TextureHandle),
      unloadTexture: vi.fn(() => true),
      selectKTX2Variant: vi.fn((v) => v.rgba8 ?? v.fallback ?? null),
      getTierView: vi.fn(),
      getSampler: vi.fn(),
      destroy: vi.fn(),
    } as any,
    selectionManager: new SelectionManager(1000),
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
  return Hyperion.fromParts(cfg, bridge, renderer);
}

describe('SceneSerializer', () => {
  it('round-trips hierarchy, transforms, render state, camera, lighting, prefabs, and JSON-safe data', () => {
    const src = createEngine();
    src.cam.position(12, -4, 0);
    src.cam.zoom(2.5);
    src.cam.setRotation(0.25);
    src.prefabs.register('bullet', { root: { scale: 0.25, depth: 2 } });

    const parent = src.spawn({ mode: '2d' })
      .position(5, 6)
      .scale(2, 3)
      .depth(1.5)
      .transparent()
      .tint(0.9, 0.4, 0.2, 1)
      .alpha(0.75)
      .blendMode('additive')
      .clipRect({ x: 1, y: 2, width: 100, height: 80 })
      .data('tag', 'player')
      .data('fn', () => {});

    const child = src.spawn({ mode: '2d' })
      .position(1, 0)
      .parent(parent.id)
      .data('slot', 1);

    expect(child.parentId).toBe(parent.id);

    const doc = serializeScene(src, { name: 'stage1', includePrefabs: true });
    const json = serializeSceneJson(doc, true);
    const parsed = parseSceneJson(json);

    expect(parsed.version).toBe(1);
    expect(parsed.name).toBe('stage1');
    expect(parsed.entities).toHaveLength(2);
    expect(parsed.entities[0].data).toEqual({ tag: 'player' }); // non-JSON fn stripped
    expect(parsed.camera?.zoom).toBe(2.5);
    expect(parsed.lighting?.backend).toBe('lit');
    expect(parsed.prefabs?.bullet).toBeDefined();

    const dst = createEngine();
    const spawned = deserializeScene(dst, parsed);
    expect(spawned).toHaveLength(2);
    expect(dst.cam.x).toBe(12);
    expect(dst.cam.y).toBe(-4);
    expect(dst.cam.zoomLevel).toBe(2.5);
    expect(dst.prefabs.has('bullet')).toBe(true);
    expect(spawned[0].data('tag')).toBe('player');
    expect(spawned[1].parentId).toBe(spawned[0].id);
    expect(spawned[0].getTransparent()).toBe(true);
    expect(spawned[0].alpha()).toBe(0.75);

    src.destroy();
    dst.destroy();
  });

  it('embeds and validates base64 portable snapshot via saveSceneWithSnapshot and restores via loadFromJson', async () => {
    const engine = createEngine();
    engine.cam.position(7, 9, 0);
    engine.cam.zoom(1.5);
    engine.spawn().position(1, 2);
    const doc = await saveSceneWithSnapshot(engine, { name: 'snap-level' });
    expect(typeof doc.snapshotBase64).toBe('string');
    const json = serializeSceneJson(doc);
    const parsed = parseSceneJson(json);
    expect(parsed.snapshotBase64).toBe(doc.snapshotBase64);

    const dst = createEngine();
    const restoreSpy = (dst as unknown as { bridge: EngineBridge }).bridge.snapshotRestore as ReturnType<typeof vi.fn>;
    await dst.scenes.loadFromJson(json, { restoreSnapshot: true });
    expect(restoreSpy).toHaveBeenCalledTimes(1);
    expect(Array.from(restoreSpy.mock.calls[0][0] as Uint8Array)).toEqual([1, 2, 3, 4]);
    expect(dst.cam.x).toBe(7);
    expect(dst.cam.y).toBe(9);
    expect(dst.cam.zoomLevel).toBe(1.5);

    engine.destroy();
    dst.destroy();
  });

  it('rejects malformed JSON, unsupported version, and parent cycles', () => {
    expect(() => parseSceneJson('{not json')).toThrow();
    expect(() => validateSerializedScene({ version: 99, entities: [] } as any)).toThrow(/version/i);
    expect(() =>
      validateSerializedScene({
        version: 1,
        entities: [
          { id: 'a', mode: '2d', parentId: 'b', node: {} },
          { id: 'b', mode: '2d', parentId: 'a', node: {} },
        ],
      }),
    ).toThrow(/cycle/i);
  });
});
