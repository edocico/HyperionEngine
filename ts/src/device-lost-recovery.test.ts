import { describe, it, expect, vi, afterEach } from 'vitest';
vi.mock('./worker-bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./worker-bridge')>();
  return {
    ...actual,
    createWorkerBridge: vi.fn(actual.createWorkerBridge),
    createDirectBridge: vi.fn(actual.createDirectBridge),
    createFullIsolationBridge: vi.fn(actual.createFullIsolationBridge),
  };
});
vi.mock('./renderer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./renderer')>();
  return {
    ...actual,
    createRenderer: vi.fn(actual.createRenderer),
  };
});
import { Hyperion } from './hyperion';
import { ExecutionMode } from './capabilities';
import { createRenderWorkerRuntime, type RenderWorkerOutMessage } from './render-worker-runtime';
import { SelectionManager } from './selection';
import { BackpressuredProducer } from './backpressure';
import { CMD_HEADER_SIZE, CommandType, createRingBuffer, RingBufferReader, RingBufferProducer, alignedPayloadSize } from './ring-buffer';
import {
  createWorkerBridge,
  createDirectBridge,
  createFullIsolationBridge,
  type EngineBridge,
  type BridgeOptions,
  type GPURenderState,
} from './worker-bridge';
import { createRenderer, type Renderer } from './renderer';
import type { ParticleHandle, ParticleEmitterConfig } from './particle-types';
import type { DeviceRecoveredEvent } from './resilience';

function makeRenderStateWithTexturedEntity(texHandle = 1, dirtyCount = 0): GPURenderState {
  const transforms = new Float32Array(16);
  transforms[0] = 1;
  transforms[5] = 1;
  transforms[10] = 1;
  transforms[15] = 1;
  return {
    entityCount: 1,
    transforms,
    bounds: new Float32Array([0, 0, 0, 1]),
    renderMeta: new Uint32Array([0, 0]),
    texIndices: new Uint32Array([texHandle]),
    primParams: new Float32Array(8),
    entityIds: new Uint32Array([42]),
    listenerX: 0,
    listenerY: 0,
    listenerZ: 0,
    tickCount: 5,
    dirtyCount,
    dirtyRatio: 0,
    stagingData: null,
    dirtyIndices: null,
    ambientR: 0,
    ambientG: 0,
    ambientB: 0,
    ambientIntensity: 1,
    lightingBackend: 0,
    transparentCount: 0,
    entityIdsGeneration: 1,
  };
}

function makeMockRenderer(opts: {
  urlTexReturnHandle?: number;
  dynTexReturnHandle?: number;
  captureLost?: (fn: (reason: string) => void) => void;
} = {}) {
  const sel = new SelectionManager(1024);
  const particleSystem = {
    createEmitter: vi.fn((_cfg: ParticleEmitterConfig, _eid?: number) => 1 as ParticleHandle),
    createEmitterWithHandle: vi.fn((h: ParticleHandle, _cfg: ParticleEmitterConfig, _eid?: number) => h),
    updateEmitter: vi.fn(),
    pauseEmitter: vi.fn(),
    resumeEmitter: vi.fn(),
    stopEmitter: vi.fn(),
    destroyEmitter: vi.fn(),
    burst: vi.fn(),
    forgetEntity: vi.fn(),
    syncEntityPositions: vi.fn(),
  };
  const textureManager = {
    compressedFormat: null,
    loadTexture: vi.fn(async () => (opts.urlTexReturnHandle ?? 1) as unknown as number),
    createDynamicTexture: vi.fn(() => (opts.dynTexReturnHandle ?? 2) as unknown as number),
    updateTexture: vi.fn(),
    unloadTexture: vi.fn(() => true),
    getTextureInfo: vi.fn(() => ({
      tier: 0,
      layer: 0,
      width: 16,
      height: 16,
      refCount: 1,
    })),
    getTierCount: vi.fn(() => 1),
    getLayerCount: vi.fn(() => 1),
    getAllocatedLayers: vi.fn(() => 0),
    getOverflowLayerCount: vi.fn(() => 0),
    getOverflowAllocatedLayers: vi.fn(() => 0),
    getTierUtilization: vi.fn(() => [0, 0, 0, 0]),
    getGpuTextureBytes: vi.fn(() => 0),
    shrinkUnusedTiers: vi.fn(),
  };
  let destroyed = false;
  const renderer = {
    device: {
      destroy: vi.fn(() => {
        destroyed = true;
      }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
    textureManager,
    selectionManager: sel,
    particleSystem,
    render: vi.fn(),
    resize: vi.fn(),
    setEntityRenderState: vi.fn(),
    setClearColor: vi.fn(),
    setViewports: vi.fn(),
    clearViewports: vi.fn(),
    setMsaa: vi.fn(),
    setLightingQuality: vi.fn(),
    setPostProcessing: vi.fn(),
    enableBloom: vi.fn(),
    disableBloom: vi.fn(),
    enableOutlines: vi.fn(),
    disableOutlines: vi.fn(),
    registerMaterial: vi.fn(),
    updateMaterialUniforms: vi.fn(),
    unregisterMaterial: vi.fn(),
    registerPrimitiveType: vi.fn(),
    createMesh: vi.fn(),
    updateMesh: vi.fn(),
    destroyMesh: vi.fn(),
    addPostProcessPass: vi.fn(),
    updatePostProcessUniforms: vi.fn(),
    removePostProcessPass: vi.fn(),
    recompileShader: vi.fn(),
    enableGpuProfiling: vi.fn(() => true),
    disableGpuProfiling: vi.fn(),
    destroy: vi.fn(() => {
      destroyed = true;
    }),
    isDestroyed: () => destroyed,
  };
  return renderer as unknown as Renderer & typeof renderer;
}

function makeMockBridge(mode: ExecutionMode, opts?: BridgeOptions, texHandle = 1) {
  const buf = createRingBuffer(8192);
  const producer = new RingBufferProducer(buf);
  const reader = new RingBufferReader(buf);
  const commandBuffer = opts?.existingCommandBuffer
    ? (opts.existingCommandBuffer.rebindInner(producer), opts.existingCommandBuffer)
    : new BackpressuredProducer(producer);
  const state = makeRenderStateWithTexturedEntity(texHandle, 0);
  const bridge: EngineBridge & {
    reader: RingBufferReader;
    destroySpy: ReturnType<typeof vi.fn>;
    recoverSpy: ReturnType<typeof vi.fn<(attempt?: number) => Promise<DeviceRecoveredEvent>>>;
  } = {
    mode,
    transport: mode === ExecutionMode.SingleThread ? 'direct' : 'sab',
    commandBuffer,
    reader,
    wasmFeatures: { physics2d: false, physicsBackend: 'none', devTools: false, physicsDebug: false },
    latestRenderState: state,
    ready: vi.fn(async () => {}),
    tick: vi.fn(() => {
      commandBuffer.flush();
    }),
    destroy: vi.fn(),
    destroySpy: vi.fn(),
    recoverSpy: vi.fn<(attempt?: number) => Promise<DeviceRecoveredEvent>>(async (attempt = 1) => ({
      ok: true,
      attempt,
      mode: 'A',
      texturesRestored: 1,
      textureRemap: [[1, 5]],
    })),
    recoverDevice: mode === ExecutionMode.FullIsolation
      ? vi.fn(async (attempt?: number) => bridge.recoverSpy(attempt))
      : undefined,
  };
  bridge.destroySpy = vi.mocked(bridge.destroy);
  return bridge;
}

describe('C9.3 Transparent WebGPU device.lost recovery', () => {
  afterEach(() => {
    vi.mocked(createRenderer).mockReset();
    vi.mocked(createDirectBridge).mockReset();
    vi.mocked(createWorkerBridge).mockReset();
    vi.mocked(createFullIsolationBridge).mockReset();
    vi.unstubAllGlobals();
  });

  it('recovers Mode C renderer, replays full GPU journal, remaps texture handles, and re-subscribes selection', async () => {
    const lostReasons: string[] = [];
    const recoveredEvents: DeviceRecoveredEvent[] = [];
    const busLost: string[] = [];
    const busRecovered: DeviceRecoveredEvent[] = [];
    let lostCb1: ((reason: string) => void) | undefined;

    const r1 = makeMockRenderer({ urlTexReturnHandle: 1, dynTexReturnHandle: 2 });
    const r2 = makeMockRenderer({ urlTexReturnHandle: 5, dynTexReturnHandle: 2 });
    const bridge = makeMockBridge(ExecutionMode.SingleThread, undefined, 1);

    const spyR = vi.mocked(createRenderer)
      .mockImplementationOnce(async (_c, onLost) => {
        lostCb1 = onLost;
        return r1;
      })
      .mockImplementationOnce(async () => r2);
    vi.mocked(createDirectBridge).mockResolvedValue(bridge);

    vi.stubGlobal('navigator', {
      gpu: { requestAdapter: vi.fn(async () => ({ features: new Set(), info: {} })) },
    });

    const canvas = {
      width: 320,
      height: 240,
      clientWidth: 320,
      clientHeight: 240,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as HTMLCanvasElement;

    const engine = await Hyperion.create({
      canvas,
      preferredMode: 'C',
      deviceLostRecovery: true,
      deviceRecoveryDelayMs: 5,
      onDeviceLost: (r) => lostReasons.push(r),
      onDeviceRecovered: (e) => recoveredEvents.push(e),
    });
    engine.events.on('device:lost', (e) => busLost.push(e.reason));
    engine.events.on('device:recovered', (e) => busRecovered.push(e));

    // Populate diverse GPU state before loss
    const texH = await engine.loadTexture('blob:test-magenta');
    expect(Number(texH)).toBe(1);
    const dynH = await engine.createDynamicTexture(4, 4, { colorSpace: 'srgb' });
    const dynPixels = new Uint8Array([255, 0, 255, 255]);
    engine.updateTexture(dynH, dynPixels);
    engine.registerMaterial(10, { wgslFragment: '/* mat */', texture: texH });
    engine.updateMaterialUniforms(10, [1, 2, 3, 4]);
    engine.registerPrimitiveType(64, '/* custom prim */');
    const meshH = engine.createMesh({
      vertices: new Float32Array([0, 0, 1, 0, 0, 1]),
      indices: new Uint16Array([0, 1, 2]),
    });
    engine.addPostProcessPass('vignette', '/* fx */', [0.5]);
    engine.updatePostProcessUniforms('vignette', [0.75]);
    engine.recompileShader('uber', '/* recompiled */');
    engine.enableBloom({ threshold: 0.9 });
    engine.enableOutlines({ width: 2, color: [1, 1, 0, 1] } as never);
    engine.selection!.select(42, 3);
    engine.setClearColor(0.1, 0.2, 0.3, 1);
    engine.setViewports([{ x: 0, y: 0, width: 160, height: 120 }]);
    engine.setMsaa(4);
    engine.lighting.setQuality({ bufferScale: 0.75 });
    engine.enablePostProcessing({ fxaa: true, tonemapping: 'aces' });
    const pHandle = engine.createParticleEmitter({ maxParticles: 16, emissionRate: 5 });
    engine.pauseParticleEmitter(pHandle);
    engine.enableGpuProfiling();

    expect(meshH).toBeGreaterThan(0);
    expect(lostCb1).toBeTypeOf('function');

    // Trigger simulated device.lost
    lostCb1!('gpu-reset');
    await new Promise((r) => setTimeout(r, 40));

    expect(lostReasons).toEqual(['gpu-reset']);
    expect(busLost).toEqual(['gpu-reset']);
    expect(r1.destroy).toHaveBeenCalledTimes(1);
    expect(spyR).toHaveBeenCalledTimes(2);

    // Verify full GPU journal replay on r2
    expect(r2.textureManager.loadTexture).toHaveBeenCalledWith('blob:test-magenta', undefined);
    expect(r2.textureManager.createDynamicTexture).toHaveBeenCalledWith(4, 4, { colorSpace: 'srgb' });
    expect(r2.textureManager.updateTexture).toHaveBeenCalledWith(2, expect.any(Uint8Array), undefined);
    expect(r2.registerMaterial).toHaveBeenCalledWith(10, expect.objectContaining({ texture: 5, uniforms: [1, 2, 3, 4] }));
    expect(r2.registerPrimitiveType).toHaveBeenCalledWith(64, '/* custom prim */');
    expect(r2.createMesh).toHaveBeenCalledWith(expect.any(Object), meshH);
    expect(r2.addPostProcessPass).toHaveBeenCalledWith('vignette', '/* fx */', [0.75]);
    expect(r2.recompileShader).toHaveBeenCalledWith('uber', '/* recompiled */');
    expect(r2.enableBloom).toHaveBeenCalledWith({ threshold: 0.9 });
    expect(r2.enableOutlines).toHaveBeenCalled();
    expect(r2.selectionManager.getStyle(42)).toBe(3);
    expect(r2.setClearColor).toHaveBeenCalledWith(0.1, 0.2, 0.3, 1);
    expect(r2.setViewports).toHaveBeenCalled();
    expect(r2.setMsaa).toHaveBeenCalledWith(4);
    expect(r2.setLightingQuality).toHaveBeenCalledWith(expect.objectContaining({ bufferScale: 0.75 }));
    expect(r2.setPostProcessing).toHaveBeenCalledWith({ fxaa: true, tonemapping: 'aces' });
    expect(r2.particleSystem.createEmitterWithHandle).toHaveBeenCalledWith(pHandle, expect.objectContaining({ maxParticles: 16 }), undefined);
    expect(r2.particleSystem.pauseEmitter).toHaveBeenCalledWith(pHandle);
    expect(r2.enableGpuProfiling).toHaveBeenCalled();

    // Verify SetTextureLayer remap (1 -> 5) for entity 42 was pushed into command ring
    const { bytes } = bridge.reader.extractUnread();
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 0;
    let foundRemapLayer: number | undefined;
    while (offset + CMD_HEADER_SIZE <= bytes.byteLength) {
      const type = dv.getUint8(offset);
      const entityId = dv.getUint32(offset + 4, true);
      const pLen = alignedPayloadSize(type);
      if (type === CommandType.SetTextureLayer && entityId === 42) {
        foundRemapLayer = dv.getUint32(offset + CMD_HEADER_SIZE, true);
      }
      offset += CMD_HEADER_SIZE + pLen;
    }
    expect(foundRemapLayer).toBe(5);

    expect(recoveredEvents).toHaveLength(1);
    expect(recoveredEvents[0]).toMatchObject({
      ok: true,
      attempt: 1,
      mode: 'C',
      texturesRestored: 2,
      textureRemap: [[1, 5]],
    });
    expect(busRecovered).toEqual(recoveredEvents);

    // Selection change listener stays active on r2
    const selChanges: number[] = [];
    engine.events.on('selection:changed', (ev) => selChanges.push(ev.selected.length));
    r2.selectionManager.clear();
    expect(selChanges.length).toBeGreaterThanOrEqual(1);

    engine.destroy();
  });

  it('retries transient createRenderer failure with linear backoff', async () => {
    const recovered: DeviceRecoveredEvent[] = [];
    let lostCb1: ((reason: string) => void) | undefined;
    const r1 = makeMockRenderer();
    const r2 = makeMockRenderer();
    const bridge = makeMockBridge(ExecutionMode.SingleThread);

    vi.mocked(createRenderer)
      .mockImplementationOnce(async (_c, onLost) => {
        lostCb1 = onLost;
        return r1;
      })
      .mockRejectedValueOnce(new Error('adapter busy'))
      .mockImplementationOnce(async () => r2);
    vi.mocked(createDirectBridge).mockResolvedValue(bridge);

    vi.stubGlobal('navigator', {
      gpu: { requestAdapter: vi.fn(async () => ({ features: new Set(), info: {} })) },
    });

    const canvas = {
      width: 128,
      height: 128,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as HTMLCanvasElement;

    const engine = await Hyperion.create({
      canvas,
      preferredMode: 'C',
      deviceLostRecovery: true,
      maxDeviceRecoveryAttempts: 3,
      deviceRecoveryDelayMs: 5,
      onDeviceRecovered: (e) => recovered.push(e),
    });

    lostCb1!('transient-loss');
    await new Promise((r) => setTimeout(r, 60));

    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toMatchObject({ ok: true, attempt: 2, mode: 'C' });
    engine.destroy();
  });

  it('recovers Mode A RenderWorker runtime on device-lost -> recover-device loopback', async () => {
    const posted: RenderWorkerOutMessage[] = [];
    let capturedOnLost: ((reason: string) => void) | undefined;
    const r1 = makeMockRenderer({ urlTexReturnHandle: 1 });
    const r2 = makeMockRenderer({ urlTexReturnHandle: 7 });
    const acquireDevice = vi.fn(async () => ({
      device: r1.device,
      compressedFormat: null,
      useSubgroups: false,
      hasSubgroupId: false,
      timestampSupported: false,
    }) as never);
    const createRendererFn = vi.fn()
      .mockImplementationOnce(async (_canvas, onLost) => {
        capturedOnLost = onLost;
        return r1;
      })
      .mockImplementationOnce(async (_canvas, onLost) => {
        capturedOnLost = onLost;
        return r2;
      });
    let rafCount = 0;
    const runtime = createRenderWorkerRuntime({
      post: (msg) => posted.push(msg),
      acquireDevice,
      createRenderer: createRendererFn,
      requestFrame: () => ++rafCount,
      cancelFrame: () => {},
    });

    vi.stubGlobal('createImageBitmap', vi.fn());
    const offscreen = { width: 128, height: 128 } as unknown as OffscreenCanvas;
    const ecsPort = { onmessage: null, postMessage: vi.fn() } as unknown as MessagePort;
    await runtime.onMessage({ type: 'prepare' });
    await runtime.onMessage({ type: 'attach-canvas', canvas: offscreen, width: 128, height: 128, ecsPort });
    await runtime.onMessage({ type: 'load-texture', requestId: 1, url: 'blob:worker-tex' });
    await runtime.onMessage({ type: 'set-bloom', enabled: true, config: { threshold: 0.8 } });
    await runtime.onMessage({ type: 'set-outlines', enabled: true, options: { width: 2, color: [1, 0, 0, 1] } as never });
    await runtime.onMessage({ type: 'set-clear-color', r: 0.2, g: 0.3, b: 0.4, a: 1 });
    await runtime.onMessage({ type: 'particle-create', remoteHandle: 9, config: { maxParticles: 8 } as never });
    await runtime.onMessage({ type: 'register-material', id: 3, descriptor: { wgslFragment: '/* wgsl */' } });
    await runtime.onMessage({
      type: 'create-mesh',
      handle: 4,
      vertices: new Float32Array([0, 0, 1, 0, 0, 1]).buffer,
      indices: new Uint16Array([0, 1, 2]).buffer,
      indexFormat: 'uint16',
    });
    await runtime.onMessage({ type: 'add-post-process', name: 'fx1', wgslSource: '/* post */' });

    const rafBeforeLost = rafCount;
    capturedOnLost!('gpu-crash');
    expect(posted.some((m) => m.type === 'device-lost' && m.reason === 'gpu-crash')).toBe(true);

    await runtime.onMessage({ type: 'recover-device', attempt: 1 });

    expect(r1.destroy).toHaveBeenCalledTimes(1);
    expect(acquireDevice).toHaveBeenCalledTimes(2);
    expect(createRendererFn).toHaveBeenCalledTimes(2);
    expect(createRendererFn.mock.calls[1][0]).toBe(offscreen);
    expect(r2.textureManager.loadTexture).toHaveBeenCalledWith('blob:worker-tex', undefined);
    expect(r2.enableBloom).toHaveBeenCalledWith({ threshold: 0.8 });
    expect(r2.enableOutlines).toHaveBeenCalled();
    expect(r2.setClearColor).toHaveBeenCalledWith(0.2, 0.3, 0.4, 1);
    expect(r2.registerMaterial).toHaveBeenCalledWith(3, expect.objectContaining({ wgslFragment: '/* wgsl */' }));
    expect(r2.createMesh).toHaveBeenCalledWith(expect.any(Object), 4);
    expect(r2.addPostProcessPass).toHaveBeenCalledWith('fx1', '/* post */', undefined);
    expect(r2.particleSystem.createEmitter).toHaveBeenCalled();
    expect(posted).toContainEqual({
      type: 'device-recovered',
      ok: true,
      attempt: 1,
      texturesRestored: 1,
      textureRemap: [[1, 7]],
    });
    expect(rafCount).toBeGreaterThan(rafBeforeLost);

    await runtime.onMessage({ type: 'shutdown' });
  });

  it('does not recover when deviceLostRecovery is false', async () => {
    const lostReasons: string[] = [];
    const recovered: DeviceRecoveredEvent[] = [];
    let lostCb1: ((reason: string) => void) | undefined;
    const r1 = makeMockRenderer();
    const bridge = makeMockBridge(ExecutionMode.SingleThread);

    const spyR = vi.mocked(createRenderer).mockImplementation(async (_c, onLost) => {
      lostCb1 = onLost;
      return r1;
    });
    vi.mocked(createDirectBridge).mockResolvedValue(bridge);
    vi.stubGlobal('navigator', {
      gpu: { requestAdapter: vi.fn(async () => ({ features: new Set(), info: {} })) },
    });

    const canvas = { width: 128, height: 128, addEventListener: vi.fn(), removeEventListener: vi.fn() } as unknown as HTMLCanvasElement;
    const engine = await Hyperion.create({
      canvas,
      preferredMode: 'C',
      deviceLostRecovery: false,
      onDeviceLost: (r) => lostReasons.push(r),
      onDeviceRecovered: (e) => recovered.push(e),
    });

    lostCb1!('fatal-loss');
    await new Promise((r) => setTimeout(r, 20));

    expect(lostReasons).toEqual(['fatal-loss']);
    expect(spyR).toHaveBeenCalledTimes(1);
    expect(recovered).toHaveLength(0);
    engine.destroy();
  });

  it('does not trigger recovery on intentional engine.destroy()', async () => {
    const lostReasons: string[] = [];
    const recovered: DeviceRecoveredEvent[] = [];
    const r1 = makeMockRenderer();
    const bridge = makeMockBridge(ExecutionMode.SingleThread);

    const spyR = vi.mocked(createRenderer).mockResolvedValue(r1);
    vi.mocked(createDirectBridge).mockResolvedValue(bridge);
    vi.stubGlobal('navigator', {
      gpu: { requestAdapter: vi.fn(async () => ({ features: new Set(), info: {} })) },
    });

    const canvas = { width: 128, height: 128, addEventListener: vi.fn(), removeEventListener: vi.fn() } as unknown as HTMLCanvasElement;
    const engine = await Hyperion.create({
      canvas,
      preferredMode: 'C',
      deviceLostRecovery: true,
      onDeviceLost: (r) => lostReasons.push(r),
      onDeviceRecovered: (e) => recovered.push(e),
    });

    engine.destroy();
    await new Promise((r) => setTimeout(r, 20));

    expect(lostReasons).toHaveLength(0);
    expect(recovered).toHaveLength(0);
    expect(spyR).toHaveBeenCalledTimes(1);
  });

  it('degrades Mode A -> B when all device recovery attempts fail', async () => {
    const recovered: DeviceRecoveredEvent[] = [];
    const modeChanges: Array<[string, string, string]> = [];
    let internalLost: ((reason: string) => void) | undefined;
    let bridgeA!: ReturnType<typeof makeMockBridge>;
    const bridgeB = makeMockBridge(ExecutionMode.PartialIsolation);
    const rB = makeMockRenderer();

    vi.mocked(createFullIsolationBridge).mockImplementation((_c, opts) => {
      internalLost = opts?.onInternalDeviceLost;
      bridgeA = makeMockBridge(ExecutionMode.FullIsolation, opts);
      bridgeA.recoverSpy.mockResolvedValue({
        ok: false,
        attempt: 1,
        mode: 'A',
        texturesRestored: 0,
        textureRemap: [],
        error: 'context dead',
      });
      return bridgeA;
    });
    vi.mocked(createWorkerBridge).mockReturnValue(bridgeB);
    vi.mocked(createRenderer).mockResolvedValue(rB);

    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('SharedArrayBuffer', SharedArrayBuffer);
    vi.stubGlobal('Worker', class {});
    vi.stubGlobal('OffscreenCanvas', class {});
    vi.stubGlobal('navigator', {
      gpu: { requestAdapter: vi.fn(async () => ({ features: new Set(), info: {} })) },
    });

    const canvas = { width: 128, height: 128, addEventListener: vi.fn(), removeEventListener: vi.fn() } as unknown as HTMLCanvasElement;
    const engine = await Hyperion.create({
      canvas,
      preferredMode: 'A',
      deviceLostRecovery: true,
      maxDeviceRecoveryAttempts: 2,
      deviceRecoveryDelayMs: 5,
      workerRecovery: true,
      onDeviceRecovered: (e) => recovered.push(e),
      onModeChange: (from, to, reason) => modeChanges.push([from, to, reason]),
    });

    expect(internalLost).toBeTypeOf('function');
    internalLost!('gpu-hang');
    await new Promise((r) => setTimeout(r, 60));

    expect(bridgeA.recoverSpy).toHaveBeenCalledTimes(2);
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toMatchObject({ ok: false, attempt: 2, mode: 'A' });
    expect(engine.mode).toBe('B');
    expect(modeChanges).toHaveLength(1);
    expect(modeChanges[0][0]).toBe('A');
    expect(modeChanges[0][1]).toBe('B');
    engine.destroy();
  });
});
