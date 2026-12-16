import { describe, it, expect, vi, afterEach } from 'vitest';
import { createRenderer, wireDeviceLostHandler, type AcquiredWebGpuDevice } from './renderer';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function makeStubDevice() {
  let lostResolve!: (info: { reason: string; message: string }) => void;
  const lost = new Promise<{ reason: string; message: string }>((r) => {
    lostResolve = r;
  });
  const device = {
    lost,
    features: new Set<string>(),
    destroy: vi.fn(),
  } as unknown as GPUDevice;
  return { device, lostResolve };
}

function makeAcquired(device: GPUDevice): AcquiredWebGpuDevice {
  return {
    adapter: { info: { vendor: 'amd', architecture: 'rdna-3' } } as unknown as GPUAdapter,
    device,
    compressedFormat: null,
    useSubgroups: false,
    hasSubgroupId: false,
    timestampSupported: false,
  };
}

describe('createRenderer device.lost & startup error guard (Step 10)', () => {
  it('suppresses spurious device-lost with reason "destroyed" when startup fails after device.lost wiring', async () => {
    const { device, lostResolve } = makeStubDevice();
    const preAcquired = makeAcquired(device);
    const onDeviceLost = vi.fn();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const canvas = { getContext: vi.fn(() => null) } as unknown as OffscreenCanvas;
    await expect(
      createRenderer(canvas, onDeviceLost, undefined, preAcquired),
    ).rejects.toThrow('Failed to acquire WebGPU canvas context');

    // Caller (e.g. Mode A render-worker-runtime) cleans up preAcquired device:
    lostResolve({ reason: 'destroyed', message: '' });
    await Promise.resolve();
    await Promise.resolve();

    expect(onDeviceLost).not.toHaveBeenCalled();
    expect(errSpy).not.toHaveBeenCalled();
  });

  it('destroys self-acquired GPUDevice and suppresses destroyed lost notification when startup fails without preAcquired', async () => {
    const { device, lostResolve } = makeStubDevice();
    (device as unknown as { destroy: ReturnType<typeof vi.fn> }).destroy.mockImplementation(() => {
      lostResolve({ reason: 'destroyed', message: '' });
    });
    const fakeAdapter = {
      info: { vendor: 'amd', architecture: 'rdna-3', device: '', subgroupMinSize: 32, subgroupMaxSize: 64 },
      features: new Set<string>(),
      limits: { maxTextureDimension2D: 8192 },
      requestDevice: vi.fn(async () => device),
    };
    vi.stubGlobal('navigator', {
      gpu: {
        requestAdapter: vi.fn(async () => fakeAdapter),
        getPreferredCanvasFormat: () => 'bgra8unorm',
      },
    });
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onDeviceLost = vi.fn();

    const canvas = { getContext: vi.fn(() => null) } as unknown as OffscreenCanvas;
    await expect(createRenderer(canvas, onDeviceLost)).rejects.toThrow(
      'Failed to acquire WebGPU canvas context',
    );
    await Promise.resolve();
    await Promise.resolve();

    expect((device as unknown as { destroy: ReturnType<typeof vi.fn> }).destroy).toHaveBeenCalledTimes(1);
    expect(onDeviceLost).not.toHaveBeenCalled();
    expect(errSpy).not.toHaveBeenCalled();
    infoSpy.mockRestore();
  });

  it('wireDeviceLostHandler ignores clean destroyed reason only when destroyed() is true and resolves fallback reasons', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    // Case 1: clean destroy -> suppressed
    const d1 = makeStubDevice();
    const cb1 = vi.fn();
    wireDeviceLostHandler(d1.device, cb1, () => true);
    d1.lostResolve({ reason: 'destroyed', message: '' });
    await Promise.resolve();
    expect(cb1).not.toHaveBeenCalled();

    // Case 2: unexpected destroy reason while NOT destroyed -> forwarded
    const d2 = makeStubDevice();
    const cb2 = vi.fn();
    wireDeviceLostHandler(d2.device, cb2, () => false);
    d2.lostResolve({ reason: 'destroyed', message: '' });
    await Promise.resolve();
    expect(cb2).toHaveBeenCalledWith('destroyed');

    // Case 3: message wins over reason; empty message & empty reason falls back to 'unknown'
    const d3 = makeStubDevice();
    const cb3 = vi.fn();
    wireDeviceLostHandler(d3.device, cb3, () => false);
    d3.lostResolve({ reason: '', message: '' });
    await Promise.resolve();
    expect(cb3).toHaveBeenCalledWith('unknown');

    expect(errSpy).toHaveBeenCalledTimes(2);
  });
});

describe('resolveGpuUploadPlan (Phase 6a static skip & scatter branching)', () => {
  it('forces full upload on first uninitialized frame or forceFullUpload, allows none/scatter afterwards, and skips when safeCount === 0', async () => {
    const mod = await import('./renderer');
    const fn = (mod as unknown as {
      resolveGpuUploadPlan?: (
        state: any,
        safeCount: number,
        scatterThreshold: number,
        hasScatterPass: boolean,
        gpuInitialized: boolean,
        forceFullUpload: boolean,
      ) => { mode: string };
    }).resolveGpuUploadPlan;
    expect(typeof fn).toBe('function');

    const staticPlan = { mode: 'none' as const, dirtyCount: 0, dirtyRatio: 0, stagingData: null, dirtyIndices: null };
    const scatterPlan = { mode: 'scatter' as const, dirtyCount: 1, dirtyRatio: 0.1, stagingData: new Uint32Array(32), dirtyIndices: new Uint32Array([0]) };
    let nextPlan: any = staticPlan;
    const state = {
      dirtyCount: 0,
      dirtyRatio: 0,
      stagingData: null,
      dirtyIndices: null,
      consumeGpuUpload: () => nextPlan,
    };

    // Uninitialized GPU overrides 'none' -> 'full'
    expect(fn!(state, 5, 0.3, true, false, false).mode).toBe('full');
    // Initialized GPU with static frame -> 'none' (skips writeBuffer!)
    expect(fn!(state, 5, 0.3, true, true, false).mode).toBe('none');
    // forceFullUpload (ImmediateState active or just cleared) -> 'full'
    expect(fn!(state, 5, 0.3, true, true, true).mode).toBe('full');
    // Initialized GPU with scatter delta -> 'scatter'
    nextPlan = scatterPlan;
    expect(fn!(state, 5, 0.3, true, true, false).mode).toBe('scatter');
    // Without ScatterPass, scatter promotes to 'full'
    expect(fn!(state, 5, 0.3, false, true, false).mode).toBe('full');
    // Empty world always skips upload ('none')
    expect(fn!(state, 0, 0.3, true, true, true).mode).toBe('none');
  });

  it('forwards powerPreference to navigator.gpu.requestAdapter() in acquireWebGpuDevice and createRenderer (R3)', async () => {
    const { device } = makeStubDevice();
    const fakeAdapter = {
      info: { vendor: 'amd', architecture: 'rdna-3', device: '', subgroupMinSize: 32, subgroupMaxSize: 64 },
      features: new Set<string>(),
      limits: { maxTextureDimension2D: 8192 },
      requestDevice: vi.fn(async () => device),
    };
    const requestAdapter = vi.fn(async () => fakeAdapter);
    vi.stubGlobal('navigator', {
      gpu: { requestAdapter, getPreferredCanvasFormat: () => 'bgra8unorm' },
    });
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const { acquireWebGpuDevice } = await import('./renderer');
      await acquireWebGpuDevice('low-power');
      expect(requestAdapter).toHaveBeenLastCalledWith({ powerPreference: 'low-power' });

      await acquireWebGpuDevice();
      expect(requestAdapter).toHaveBeenLastCalledWith(undefined);

      const canvas = { getContext: vi.fn(() => null) } as unknown as OffscreenCanvas;
      await expect(
        createRenderer(canvas, undefined, undefined, undefined, undefined, 'high-performance'),
      ).rejects.toThrow('Failed to acquire WebGPU canvas context');
      expect(requestAdapter).toHaveBeenLastCalledWith({ powerPreference: 'high-performance' });
    } finally {
      infoSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});

describe('createRenderer deviceLost / destroyed render guard (Task 12)', () => {
  function stubWebGpuGlobals() {
    vi.stubGlobal('GPUBufferUsage', {
      MAP_READ: 0x0001, MAP_WRITE: 0x0002,
      COPY_SRC: 0x0004, COPY_DST: 0x0008,
      INDEX: 0x0010, VERTEX: 0x0020, UNIFORM: 0x0040,
      STORAGE: 0x0080, INDIRECT: 0x0100, QUERY_RESOLVE: 0x0200,
    });
    vi.stubGlobal('GPUTextureUsage', {
      COPY_SRC: 0x0001, COPY_DST: 0x0002,
      TEXTURE_BINDING: 0x0004, STORAGE_BINDING: 0x0008,
      RENDER_ATTACHMENT: 0x0010,
    });
    vi.stubGlobal('GPUShaderStage', {
      VERTEX: 0x1, FRAGMENT: 0x2, COMPUTE: 0x4,
    });
    vi.stubGlobal('GPUMapMode', {
      READ: 0x0001, WRITE: 0x0002,
    });
    vi.stubGlobal('navigator', {
      gpu: { getPreferredCanvasFormat: () => 'bgra8unorm' },
    });
  }

  function makeRenderCapableDevice() {
    let lostResolve!: (info: { reason: string; message: string }) => void;
    const lost = new Promise<{ reason: string; message: string }>((r) => {
      lostResolve = r;
    });
    const writeBuffer = vi.fn();
    const writeTexture = vi.fn();
    const submit = vi.fn();
    const makePassEncoder = () => ({
      setPipeline: vi.fn(),
      setBindGroup: vi.fn(),
      setVertexBuffer: vi.fn(),
      setIndexBuffer: vi.fn(),
      setViewport: vi.fn(),
      setScissorRect: vi.fn(),
      draw: vi.fn(),
      drawIndexed: vi.fn(),
      drawIndexedIndirect: vi.fn(),
      dispatchWorkgroups: vi.fn(),
      end: vi.fn(),
    });
    const device = {
      lost,
      features: new Set<string>(),
      limits: { maxTextureDimension2D: 8192 },
      createBuffer: vi.fn((desc: GPUBufferDescriptor) => ({
        size: desc.size,
        usage: desc.usage,
        destroy: vi.fn(),
      })),
      createTexture: vi.fn(() => ({
        createView: vi.fn(() => ({})),
        destroy: vi.fn(),
      })),
      createSampler: vi.fn(() => ({})),
      createShaderModule: vi.fn(() => ({})),
      createBindGroupLayout: vi.fn(() => ({})),
      createPipelineLayout: vi.fn(() => ({})),
      createBindGroup: vi.fn(() => ({})),
      createComputePipeline: vi.fn(() => ({ getBindGroupLayout: () => ({}) })),
      createRenderPipeline: vi.fn(() => ({ getBindGroupLayout: () => ({}) })),
      pushErrorScope: vi.fn(),
      popErrorScope: vi.fn(async () => null),
      createCommandEncoder: vi.fn(() => ({
        beginComputePass: vi.fn(makePassEncoder),
        beginRenderPass: vi.fn(makePassEncoder),
        copyBufferToBuffer: vi.fn(),
        copyTextureToTexture: vi.fn(),
        clearBuffer: vi.fn(),
        finish: vi.fn(() => ({})),
      })),
      queue: { writeBuffer, writeTexture, submit },
      destroy: vi.fn(),
    } as unknown as GPUDevice;
    return { device, lostResolve, writeBuffer, submit };
  }

  function makeSimpleRenderState() {
    return {
      entityCount: 1,
      transforms: new Float32Array(16),
      bounds: new Float32Array(4),
      renderMeta: new Uint32Array(2),
      texIndices: new Uint32Array(1),
      primParams: new Float32Array(8),
      entityIds: new Uint32Array([1]),
      listenerX: 0,
      listenerY: 0,
      listenerZ: 0,
      tickCount: 1,
      dirtyCount: 0,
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

  it('stops calling device.queue.writeBuffer and submit in render() after device.lost resolves (non-destroyed)', async () => {
    stubWebGpuGlobals();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { device, lostResolve, writeBuffer, submit } = makeRenderCapableDevice();
    const preAcquired = makeAcquired(device);
    const getCurrentTexture = vi.fn(() => ({ createView: () => ({}) }));
    const canvas = {
      width: 800,
      height: 600,
      getContext: vi.fn(() => ({
        configure: vi.fn(),
        getCurrentTexture,
      })),
    } as unknown as HTMLCanvasElement;
    const onDeviceLost = vi.fn();

    const renderer = await createRenderer(canvas, onDeviceLost, undefined, preAcquired, 16);
    const state = makeSimpleRenderState();
    const camera = { viewProjection: new Float32Array(16) };

    // Healthy render submits work to the GPU queue.
    writeBuffer.mockClear();
    submit.mockClear();
    renderer.render(state, camera, 1 / 60);
    expect(writeBuffer).toHaveBeenCalled();
    expect(submit).toHaveBeenCalled();

    // Lose the device (reason != 'destroyed').
    writeBuffer.mockClear();
    submit.mockClear();
    getCurrentTexture.mockClear();
    lostResolve({ reason: 'unknown', message: 'GPU process crashed' });
    await Promise.resolve();
    await Promise.resolve();
    expect(onDeviceLost).toHaveBeenCalledWith('GPU process crashed');

    // Subsequent render() must be a complete no-op with zero queue writes/submits.
    renderer.render(state, camera, 1 / 60);
    expect(writeBuffer).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(getCurrentTexture).not.toHaveBeenCalled();

    errSpy.mockRestore();
  });

  it('also makes render() a no-op after renderer.destroy()', async () => {
    stubWebGpuGlobals();
    const { device, writeBuffer, submit } = makeRenderCapableDevice();
    const preAcquired = makeAcquired(device);
    const canvas = {
      width: 800,
      height: 600,
      getContext: vi.fn(() => ({
        configure: vi.fn(),
        getCurrentTexture: vi.fn(() => ({ createView: () => ({}) })),
      })),
    } as unknown as HTMLCanvasElement;

    const renderer = await createRenderer(canvas, undefined, undefined, preAcquired, 16);
    renderer.destroy();
    writeBuffer.mockClear();
    submit.mockClear();

    renderer.render(makeSimpleRenderState(), { viewProjection: new Float32Array(16) }, 1 / 60);
    expect(writeBuffer).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it('merges extraScatterSlots without duplicates via ScatterPass while keeping forceFullUpload = false (C1.5)', async () => {
    const rendererMod = await import('./renderer') as unknown as {
      packExtraScatterSlots?: (
        state: any,
        extraSlots: Uint32Array,
        safeCount: number,
        existingStaging: Uint32Array | null,
        existingIndices: Uint32Array | null,
        existingCount: number,
        scatterThreshold: number,
      ) => { mode: 'scatter' | 'full'; dirtyCount: number; stagingData: Uint32Array | null; dirtyIndices: Uint32Array | null };
    };
    expect(rendererMod.packExtraScatterSlots).toBeTypeOf('function');
    const entityCount = 20;
    const transforms = new Float32Array(entityCount * 16);
    transforms[12] = 42;
    transforms[16 * 3 + 12] = 77;
    const state = {
      entityCount,
      transforms,
      bounds: new Float32Array(entityCount * 4),
      renderMeta: new Uint32Array(entityCount * 2),
      texIndices: new Uint32Array(entityCount),
      primParams: new Float32Array(entityCount * 8),
      entityIds: new Uint32Array(entityCount),
    };
    const merged = rendererMod.packExtraScatterSlots!(
      state,
      new Uint32Array([0, 3]),
      entityCount,
      null,
      new Uint32Array([3]),
      1,
      0.3,
    );
    expect(merged.mode).toBe('scatter');
    expect(merged.dirtyCount).toBe(2);
    expect(Array.from(merged.dirtyIndices!)).toEqual([3, 0]);
  });
});
