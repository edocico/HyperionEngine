import { describe, it, expect, vi, afterEach } from 'vitest';
import type { LightingQuality } from './lighting-api';
import type { AcquiredWebGpuDevice, Renderer } from './renderer';
import { BoundsVisualizerPass } from './debug/bounds-visualizer';
import { DebugLinePass } from './render/passes/debug-line-pass';
import { RenderPrimitiveType } from './protocol.generated';
import {
  createRenderWorkerRuntime,
} from './render-worker-runtime';
import type { RenderWorkerOutMessage } from './render-worker-protocol';
import { HEARTBEAT_W2_OFFSET } from './ring-buffer';

afterEach(() => {
  vi.unstubAllGlobals();
});

function makeFakeDevice(label = 'gpu'): AcquiredWebGpuDevice {
  return {
    adapter: {} as GPUAdapter,
    device: { label, destroy: vi.fn() } as unknown as GPUDevice,
    compressedFormat: null,
    useSubgroups: false,
    hasSubgroupId: false,
    timestampSupported: false,
  };
}

function makeHarness(overrides?: {
  acquireDevice?: () => Promise<AcquiredWebGpuDevice>;
  createRenderer?: (
    canvas: OffscreenCanvas,
    onDeviceLost?: (reason: string) => void,
    scatterThreshold?: number,
    preAcquired?: AcquiredWebGpuDevice,
    maxEntities?: number,
  ) => Promise<Renderer>;
}) {
  const posted: RenderWorkerOutMessage[] = [];
  const rafQueue: FrameRequestCallback[] = [];
  let lostCb: ((reason: string) => void) | undefined;
  const renderCalls: Array<{ entityCount: number; width: number; height: number; aspect: number }> = [];
  const qualityCalls: LightingQuality[] = [];
  const postProcessingCalls: Array<{ fxaa?: boolean; tonemapping?: 'none' | 'pbr-neutral' | 'aces' }> = [];

  const defaultAcquired = makeFakeDevice();
  const acquireDevice = vi.fn(overrides?.acquireDevice ?? (async () => defaultAcquired));

  const renderer = {
    render: vi.fn((state, camera) => {
      renderCalls.push({
        entityCount: state.entityCount,
        width: camera.viewProjection[0],
        height: camera.viewProjection[5],
        aspect: camera.viewProjection[5] !== 0 ? camera.viewProjection[5] / camera.viewProjection[0] : NaN,
      });
    }),
    setLightingQuality: vi.fn((q: LightingQuality) => qualityCalls.push(q)),
    setPostProcessing: vi.fn((opts: { fxaa?: boolean; tonemapping?: 'none' | 'pbr-neutral' | 'aces' }) => postProcessingCalls.push(opts)),
    destroy: vi.fn(),
  } as unknown as Renderer;

  const createRenderer = vi.fn(
    overrides?.createRenderer
      ?? (async (_canvas, onDeviceLost) => {
        lostCb = onDeviceLost;
        return renderer;
      }),
  );

  const runtime = createRenderWorkerRuntime({
    post: (msg) => posted.push(msg),
    acquireDevice,
    createRenderer,
    requestFrame: (cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    },
  });

  const postedPort: Array<{ msg: any; transfer: any }> = [];
  const ecsPort = {
    onmessage: null as ((ev: { data: { renderState?: unknown; type?: string; liveCount?: number; aggressive?: boolean } }) => void) | null,
    postMessage: vi.fn((msg: any, transfer?: any) => {
      postedPort.push({ msg, transfer });
    }),
  };

  const flushFrame = () => {
    const cb = rafQueue.shift();
    if (cb) cb(0);
  };

  return {
    posted,
    rafQueue,
    renderCalls,
    qualityCalls,
    postProcessingCalls,
    defaultAcquired,
    acquireDevice,
    createRenderer,
    renderer,
    ecsPort,
    runtime,
    flushFrame,
    postedPort,
    triggerDeviceLost: (reason: string) => lostCb?.(reason),
  };
}

describe('createRenderWorkerRuntime (Step 10)', () => {
  it('Phase 1 prepare acquires WebGPU device and posts prepared; errors post error', async () => {
    const ok = makeHarness();
    await ok.runtime.onMessage({ type: 'prepare' });
    expect(ok.acquireDevice).toHaveBeenCalledTimes(1);
    expect(ok.posted).toEqual([{ type: 'prepared' }]);

    const bad = makeHarness({
      acquireDevice: async () => {
        throw new Error('No WebGPU adapter');
      },
    });
    await bad.runtime.onMessage({ type: 'prepare' });
    expect(bad.posted).toEqual([{ type: 'error', error: 'Error: No WebGPU adapter' }]);
  });

  it('Phase 2 attach-canvas creates renderer with preAcquired device, honours pre-attach resize/quality, and guards zero height', async () => {
    const h = makeHarness();
    const quality: LightingQuality = {
      bufferScale: 0.5,
      sdfOversize: 1.2,
      shadowSteps: 24,
      cascades: 6,
      deterministic: true,
    };

    await h.runtime.onMessage({ type: 'lighting-quality', quality });
    await h.runtime.onMessage({ type: 'resize', width: 1280, height: 640 });
    await h.runtime.onMessage({ type: 'prepare' });

    const canvas = { width: 300, height: 150 } as unknown as OffscreenCanvas;
    await h.runtime.onMessage({
      type: 'attach-canvas',
      canvas,
      width: 800,
      height: 600,
      ecsPort: h.ecsPort as unknown as MessagePort,
    });

    // Pre-attach resize (1280x640) takes precedence over initial 800x600 in both canvas and camera.
    expect(canvas.width).toBe(1280);
    expect(canvas.height).toBe(640);
    expect(h.createRenderer).toHaveBeenCalledWith(
      canvas,
      expect.any(Function),
      undefined,
      h.defaultAcquired,
    );
    expect(h.qualityCalls).toEqual([quality]);
    expect(h.posted).toEqual([{ type: 'prepared' }, { type: 'ready' }]);

    h.ecsPort.onmessage?.({
      data: {
        renderState: {
          entityCount: 0,
          listenerX: 0, listenerY: 0, listenerZ: 0,
          ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
          transparentCount: 0, entityIdsGeneration: 1,
        },
      },
    });
    h.flushFrame();
    expect(h.renderCalls[0].aspect).toBeCloseTo(1280 / 640, 5);

    // Zero-height and zero-width resizes afterwards must keep camera finite (no Infinity/NaN) and clamp canvas >= 1.
    await h.runtime.onMessage({ type: 'resize', width: 800, height: 0 });
    h.flushFrame();
    expect(Number.isFinite(h.renderCalls[1].width)).toBe(true);
    expect(Number.isFinite(h.renderCalls[1].height)).toBe(true);

    await h.runtime.onMessage({ type: 'resize', width: 0, height: 600 });
    h.flushFrame();
    expect(Number.isFinite(h.renderCalls[2].width)).toBe(true);
    expect(Number.isFinite(h.renderCalls[2].height)).toBe(true);
    expect(canvas.width).toBeGreaterThanOrEqual(1);
    expect(canvas.height).toBeGreaterThanOrEqual(1);
  });

  it('renderLoop skips null renderState, renders BOTH non-empty and empty-world states', async () => {
    const h = makeHarness();
    await h.runtime.onMessage({ type: 'prepare' });
    const canvas = { width: 300, height: 150 } as unknown as OffscreenCanvas;
    await h.runtime.onMessage({
      type: 'attach-canvas',
      canvas,
      width: 800,
      height: 600,
      ecsPort: h.ecsPort as unknown as MessagePort,
    });

    // First frame while latestRenderState is still null: must not render yet.
    h.flushFrame();
    expect(h.renderCalls).toHaveLength(0);

    // Non-empty frame arrives.
    h.ecsPort.onmessage?.({
      data: {
        renderState: {
          entityCount: 3,
          transforms: new Float32Array(48).buffer,
          bounds: new Float32Array(12).buffer,
          renderMeta: new Uint32Array(6).buffer,
          texIndices: new Uint32Array(3).buffer,
          primParams: new Float32Array(24).buffer,
          entityIds: new Uint32Array([1, 2, 3]).buffer,
          listenerX: 0, listenerY: 0, listenerZ: 0,
          ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
          transparentCount: 0, entityIdsGeneration: 1,
        },
      },
    });
    h.flushFrame();
    expect(h.renderCalls).toHaveLength(1);
    expect(h.renderCalls[0].entityCount).toBe(3);

    // Empty world arrives (omitted SoA buffers, entityCount: 0): MUST still render to clear the canvas!
    h.ecsPort.onmessage?.({
      data: {
        renderState: {
          entityCount: 0,
          listenerX: 0, listenerY: 0, listenerZ: 0,
          ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
          transparentCount: 0, entityIdsGeneration: 2,
        },
      },
    });
    h.flushFrame();
    expect(h.renderCalls).toHaveLength(2);
    expect(h.renderCalls[1].entityCount).toBe(0);
  });

  it('onDeviceLost posts device-lost with reason and halts further renderLoop frames', async () => {
    const h = makeHarness();
    await h.runtime.onMessage({ type: 'prepare' });
    const canvas = { width: 300, height: 150 } as unknown as OffscreenCanvas;
    await h.runtime.onMessage({
      type: 'attach-canvas',
      canvas,
      width: 800,
      height: 600,
      ecsPort: h.ecsPort as unknown as MessagePort,
    });
    h.ecsPort.onmessage?.({
      data: {
        renderState: {
          entityCount: 0,
          listenerX: 0, listenerY: 0, listenerZ: 0,
          ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
          transparentCount: 0, entityIdsGeneration: 1,
        },
      },
    });

    h.flushFrame();
    expect(h.renderCalls).toHaveLength(1);

    h.triggerDeviceLost('GPU process crashed');
    // Second device-lost event must be deduplicated cleanly.
    h.triggerDeviceLost('secondary lost');
    expect(h.posted.filter((m) => m.type === 'device-lost')).toEqual([
      { type: 'device-lost', reason: 'GPU process crashed' },
    ]);

    // First queued RAF fires post-loss: does not render AND stops scheduling future frames.
    h.flushFrame();
    expect(h.rafQueue).toHaveLength(0);
    expect(h.renderCalls).toHaveLength(1);
  });

  it('destroys preAcquired GPUDevice and posts error when attach-canvas fails', async () => {
    const acquired = makeFakeDevice('to-cleanup');
    const h = makeHarness({
      acquireDevice: async () => acquired,
      createRenderer: async () => {
        throw new Error('Failed to acquire WebGPU canvas context');
      },
    });

    await h.runtime.onMessage({ type: 'prepare' });
    const canvas = { width: 300, height: 150 } as unknown as OffscreenCanvas;
    await h.runtime.onMessage({
      type: 'attach-canvas',
      canvas,
      width: 800,
      height: 600,
      ecsPort: h.ecsPort as unknown as MessagePort,
    });

    expect(acquired.device.destroy).toHaveBeenCalledTimes(1);
    expect(h.posted).toEqual([
      { type: 'prepared' },
      { type: 'error', error: 'Error: Failed to acquire WebGPU canvas context' },
    ]);
  });

  it('honours a resize arriving while attach-canvas createRenderer is in flight', async () => {
    let resolveRenderer!: (r: Renderer) => void;
    const rendererPromise = new Promise<Renderer>((r) => {
      resolveRenderer = r;
    });
    let created = false;
    const h = makeHarness({
      createRenderer: async () => {
        created = true;
        return rendererPromise;
      },
    });

    await h.runtime.onMessage({ type: 'prepare' });
    const canvas = { width: 300, height: 150 } as unknown as OffscreenCanvas;
    const attachPromise = h.runtime.onMessage({
      type: 'attach-canvas',
      canvas,
      width: 800,
      height: 600,
      ecsPort: h.ecsPort as unknown as MessagePort,
    });

    // Wait one microtask so createRenderer has started and captured initial width/height (800x600).
    await Promise.resolve();
    expect(created).toBe(true);

    // A resize arrives while createRenderer is still awaiting.
    await h.runtime.onMessage({ type: 'resize', width: 1280, height: 720 });

    resolveRenderer(h.renderer);
    await attachPromise;

    h.ecsPort.onmessage?.({
      data: {
        renderState: {
          entityCount: 0,
          listenerX: 0, listenerY: 0, listenerZ: 0,
          ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
          transparentCount: 0, entityIdsGeneration: 1,
        },
      },
    });
    h.flushFrame();

    expect(canvas.width).toBe(1280);
    expect(canvas.height).toBe(720);
    expect(h.renderCalls).toHaveLength(1);
    expect(h.renderCalls[0].aspect).toBeCloseTo(1280 / 720, 5);
  });

  it('applies post-attach lighting-quality immediately and preserves queue order between async prepare and attach-canvas', async () => {
    let resolveAcquire!: (dev: AcquiredWebGpuDevice) => void;
    const h = makeHarness({
      acquireDevice: () => new Promise<AcquiredWebGpuDevice>((r) => {
        resolveAcquire = r;
      }),
    });

    const pPrepare = h.runtime.onMessage({ type: 'prepare' });
    const canvas = { width: 300, height: 150 } as unknown as OffscreenCanvas;
    const pAttach = h.runtime.onMessage({
      type: 'attach-canvas',
      canvas,
      width: 800,
      height: 600,
      ecsPort: h.ecsPort as unknown as MessagePort,
    });

    // attach-canvas must wait for async prepare so preAcquired reaches createRenderer.
    await Promise.resolve();
    expect(h.createRenderer).not.toHaveBeenCalled();

    resolveAcquire(h.defaultAcquired);
    await pPrepare;
    await pAttach;
    expect(h.createRenderer).toHaveBeenCalledWith(
      canvas,
      expect.any(Function),
      undefined,
      h.defaultAcquired,
    );

    const postAttachQuality: LightingQuality = {
      bufferScale: 0.75,
      sdfOversize: 1.15,
      shadowSteps: 48,
      cascades: 4,
      deterministic: false,
    };
    await h.runtime.onMessage({ type: 'lighting-quality', quality: postAttachQuality });
    expect(h.qualityCalls).toEqual([postAttachQuality]);
  });

  it('buffers post-processing before attach-canvas and forwards post-attach updates immediately', async () => {
    const h = makeHarness();
    const preOpts = { fxaa: false, tonemapping: 'pbr-neutral' as const };
    await h.runtime.onMessage({ type: 'post-processing', options: preOpts });
    expect(h.postProcessingCalls).toEqual([]);

    await h.runtime.onMessage({ type: 'prepare' });
    await h.runtime.onMessage({
      type: 'attach-canvas',
      canvas: { width: 300, height: 150 } as unknown as OffscreenCanvas,
      width: 800,
      height: 600,
      ecsPort: h.ecsPort as unknown as MessagePort,
    });
    expect(h.postProcessingCalls).toEqual([preOpts]);

    const postOpts = { fxaa: true, tonemapping: 'aces' as const };
    await h.runtime.onMessage({ type: 'post-processing', options: postOpts });
    expect(h.postProcessingCalls).toEqual([preOpts, postOpts]);
  });

  it('forwards attach-canvas scatterThreshold to deps.createRenderer (P5)', async () => {
    const h = makeHarness();
    const canvas = { width: 300, height: 150 } as unknown as OffscreenCanvas;
    await h.runtime.onMessage({ type: 'prepare' });
    await h.runtime.onMessage({
      type: 'attach-canvas',
      canvas,
      width: 800,
      height: 600,
      ecsPort: h.ecsPort as unknown as MessagePort,
      scatterThreshold: 0.75,
    });
    expect(h.createRenderer).toHaveBeenCalledWith(
      canvas,
      expect.any(Function),
      0.75,
      h.defaultAcquired,
    );
  });

  it('forwards attach-canvas maxEntities to deps.createRenderer and emits gpu-stats on changes (P6b)', async () => {
    let currentGpuBytes = 250_000;
    const h = makeHarness({
      createRenderer: async (_canvas, _onLost, _st, _pre, _max) => ({
        render: vi.fn(),
        setLightingQuality: vi.fn(),
        setPostProcessing: vi.fn(),
        destroy: vi.fn(),
        get gpuBufferBytes() { return currentGpuBytes; },
      } as unknown as Renderer),
    });
    const canvas = { width: 300, height: 150 } as unknown as OffscreenCanvas;
    await h.runtime.onMessage({ type: 'prepare' });
    await h.runtime.onMessage({
      type: 'attach-canvas',
      canvas,
      width: 800,
      height: 600,
      ecsPort: h.ecsPort as unknown as MessagePort,
      scatterThreshold: 0.3,
      maxEntities: 1024,
    });
    expect(h.createRenderer).toHaveBeenCalledWith(canvas, expect.any(Function), 0.3, h.defaultAcquired, 1024);
    expect(h.posted).toEqual([
      { type: 'prepared' },
      { type: 'ready', gpuBufferBytes: 250_000 },
    ]);

    h.ecsPort.onmessage?.({
      data: {
        renderState: {
          entityCount: 1,
          listenerX: 0, listenerY: 0, listenerZ: 0,
          ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
          transparentCount: 1, entityIdsGeneration: 1,
        },
      },
    });
    currentGpuBytes = 400_000;
    h.flushFrame();
    expect(h.posted.at(-1)).toEqual({ type: 'gpu-stats', gpuBufferBytes: 400_000 });

    // Stable gpuBufferBytes emits no duplicate gpu-stats messages
    const countBefore = h.posted.length;
    h.flushFrame();
    expect(h.posted.length).toBe(countBefore);
  });

  it('maintains RenderStateShadow on scatter deltas and posts recycle buffers on ecsPort (P6a)', async () => {
    const received: Array<{ entityCount: number; uploadMode: string; tx12: number }> = [];
    const h = makeHarness({
      createRenderer: async () => ({
        render: (state: any) => {
          const plan = state.consumeGpuUpload?.(0.3);
          received.push({
            entityCount: state.entityCount,
            uploadMode: plan?.mode ?? 'legacy',
            tx12: state.transforms[1 * 16 + 12] ?? NaN,
          });
        },
        setLightingQuality: vi.fn(),
        setPostProcessing: vi.fn(),
        destroy: vi.fn(),
      } as unknown as Renderer),
    });
    const canvas = { width: 300, height: 150 } as unknown as OffscreenCanvas;
    await h.runtime.onMessage({ type: 'prepare' });
    await h.runtime.onMessage({
      type: 'attach-canvas',
      canvas,
      width: 800,
      height: 600,
      ecsPort: h.ecsPort as unknown as MessagePort,
      scatterThreshold: 0.3,
    });

    const tBuf = new Float32Array(2 * 16).fill(1).buffer;
    const bBuf = new Float32Array(2 * 4).buffer;
    const mBuf = new Uint32Array(2 * 2).buffer;
    const tiBuf = new Uint32Array(2).buffer;
    const ppBuf = new Float32Array(2 * 8).buffer;
    const idsBuf = new Uint32Array([10, 20]).buffer;

    h.ecsPort.onmessage?.({
      data: {
        renderState: {
          kind: 'full', entityCount: 2,
          transforms: tBuf, bounds: bBuf, renderMeta: mBuf, texIndices: tiBuf, primParams: ppBuf, entityIds: idsBuf,
          listenerX: 0, listenerY: 0, listenerZ: 0,
          ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
          transparentCount: 0, entityIdsGeneration: 1,
        },
      },
    });
    expect(h.postedPort).toHaveLength(1);
    expect(h.postedPort[0].msg.type).toBe('recycle');
    expect(h.postedPort[0].msg.buffers).toHaveLength(6);
    h.flushFrame();
    expect(received[0]).toEqual({ entityCount: 2, uploadMode: 'full', tx12: 1 });

    // Scatter delta updating slot 1 translation x = 77
    const staging = new Uint32Array(32);
    staging[12] = new Uint32Array(new Float32Array([77]).buffer)[0];
    const dIdx = new Uint32Array([1]);
    h.ecsPort.onmessage?.({
      data: {
        renderState: {
          kind: 'scatter', entityCount: 2, dirtyCount: 1, dirtyRatio: 0.2,
          stagingData: staging.buffer, dirtyIndices: dIdx.buffer,
          listenerX: 0, listenerY: 0, listenerZ: 0,
          ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
          transparentCount: 0, entityIdsGeneration: 1,
        },
      },
    });
    expect(h.postedPort).toHaveLength(2);
    expect(h.postedPort[1].msg.buffers).toHaveLength(2);
    h.flushFrame();
    expect(received[1]).toEqual({ entityCount: 2, uploadMode: 'scatter', tx12: 77 });
  });

  it('handles full P8b command channel: camera, textures(+bitmap fallback), selection, bloom/outlines, particles, immediate overrides, probes, profiling, uncapturederror, and W2 heartbeat', async () => {
    const postedTransfers: Transferable[][] = [];
    const posted: RenderWorkerOutMessage[] = [];
    const rafQueue: FrameRequestCallback[] = [];
    const listeners = new Map<string, Set<(ev: any) => void>>();

    const loadTexture = vi.fn(async (_url: string) => 0x0001_0002 as any);
    const loadTextureFromBitmap = vi.fn(async (_url: string) => 0x0002_0003 as any);
    const unloadTexture = vi.fn(() => true);
    const shrinkUnusedTiers = vi.fn(() => 1);
    const select = vi.fn();
    const deselect = vi.fn();
    const clear = vi.fn();
    const createEmitter = vi.fn(() => 99 as any);
    const updateEmitter = vi.fn();
    const burst = vi.fn();
    const pauseEmitter = vi.fn();
    const resumeEmitter = vi.fn();
    const stopEmitter = vi.fn();
    const destroyEmitter = vi.fn();
    const forgetEntity = vi.fn();
    const enableBloom = vi.fn();
    const disableBloom = vi.fn();
    const enableOutlines = vi.fn();
    const disableOutlines = vi.fn();
    const recompileShader = vi.fn();
    let profilingEnabled = false;
    let profilingSampleCount = 0;

    const renderLog: Array<{ tx12: number; cam0: number; dt?: number; forceFull?: boolean; extraSlots: number[] }> = [];

    const mockDevice = {
      addEventListener: (type: string, fn: (ev: any) => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: (ev: any) => void) => {
        listeners.get(type)?.delete(fn);
      },
      destroy: vi.fn(),
    } as unknown as GPUDevice;

    const mockRenderer = {
      device: mockDevice,
      textureManager: {
        compressedFormat: null,
        getLayerCount: () => 2,
        getAllocatedLayers: () => 16,
        getOverflowLayerCount: () => 0,
        getOverflowAllocatedLayers: () => 0,
        getTierUtilization: () => [0.1, 0, 0, 0],
        loadTexture,
        loadTextureFromBitmap,
        unloadTexture,
        getTextureInfo: () => ({
          width: 64, height: 64, tier: 1, layer: 2, overflow: false,
          nearest: false, generation: 0, uvRect: [0, 0, 1, 1], mipCount: 1,
        }),
        loadTiledTexture: vi.fn(async () => ({
          width: 600, height: 600, cols: 2, rows: 2, tileSize: 512,
          tiles: [{ handle: 1 as any, col: 0, row: 0, width: 512, height: 512, uvRect: [0, 0, 1, 1] }],
          unload: vi.fn(),
        })),
        shrinkUnusedTiers,
      },
      selectionManager: { select, deselect, clear },
      particleSystem: {
        createEmitter,
        updateEmitter,
        burst,
        pauseEmitter,
        resumeEmitter,
        stopEmitter,
        destroyEmitter,
        forgetEntity,
      },
      gpuProfilingSupported: true,
      enableGpuProfiling: () => { profilingEnabled = true; return true; },
      disableGpuProfiling: () => { profilingEnabled = false; },
      getGpuTimings: () => profilingEnabled
        ? [{ name: 'forward', passMs: 0.4, stageMs: 0.4, averageMs: 0.4, sampleCount: profilingSampleCount }]
        : [],
      getGpuFrameTiming: () => profilingEnabled
        ? { gpuMs: 0.5, averageMs: 0.5, sampleCount: profilingSampleCount }
        : null,
      debugProbe: {
        pixels: vi.fn(async () => ({
          values: [[1, 0, 0, 1]],
          uv: [[0.5, 0.5]],
          targetSize: [100, 100],
          canvasSize: [100, 100],
          viewProjection: new Float32Array(16),
        })),
        transforms: vi.fn(async () => ({
          gpuRows: new Float32Array(16),
          cpuRows: new Float32Array(16),
          entityIds: new Uint32Array([1]),
          entityCount: 1,
          usedScatter: true,
        })),
      },
      sortProbe: {
        request: vi.fn(async () => ({
          frame: {
            tickCount: 1, stamp: 1, entityCount: 1, transparentCount: 1,
            idsGeneration: 1, idsUploaded: true, usedScatter: false,
            viewProjection: new Float32Array(16), bounds: new Float32Array(4),
            entityIds: new Uint32Array(1), renderMeta: new Uint32Array(2), texIndices: new Uint32Array(1),
          },
          n: 1, raw: 1, limit: 1, overflow: false,
          diag: new Uint32Array(1),
          gathered: { lo: new Uint32Array(1), hi: new Uint32Array(1), vals: new Uint32Array(1) },
          digitBase: new Uint32Array(4),
          order: new Uint32Array(1),
        })),
      },
      render: vi.fn((state: any, cam: any, dt?: number, forceFull?: boolean, extraSlots?: Uint32Array | null) => {
        renderLog.push({
          tx12: state.transforms[12] ?? NaN,
          cam0: cam.viewProjection[0],
          dt,
          forceFull,
          extraSlots: extraSlots ? Array.from(extraSlots) : [],
        });
      }),
      setLightingQuality: vi.fn(),
      setPostProcessing: vi.fn(),
      enableBloom,
      disableBloom,
      enableOutlines,
      disableOutlines,
      recompileShader,
      addPass: vi.fn(),
      removePass: vi.fn(),
      gpuBufferBytes: 123_456,
      destroy: vi.fn(),
    } as unknown as Renderer;

    const runtime = createRenderWorkerRuntime({
      post: (msg, transfer = []) => {
        posted.push(msg);
        postedTransfers.push(transfer);
      },
      acquireDevice: async () => ({
        adapter: {} as GPUAdapter,
        device: mockDevice,
        compressedFormat: null,
        useSubgroups: false,
        hasSubgroupId: false,
        timestampSupported: true,
      }),
      createRenderer: async () => mockRenderer,
      requestFrame: (cb) => {
        rafQueue.push(cb);
        return rafQueue.length;
      },
    });

    const sab = new SharedArrayBuffer(64);
    const header = new Int32Array(sab, 0, 8);
    const ecsPort = { onmessage: null as ((ev: any) => void) | null, postMessage: vi.fn() };

    await runtime.onMessage({ type: 'prepare' });
    await runtime.onMessage({
      type: 'attach-canvas',
      canvas: { width: 800, height: 600 } as unknown as OffscreenCanvas,
      width: 800,
      height: 600,
      ecsPort: ecsPort as unknown as MessagePort,
      commandBuffer: sab,
    });

    const readyEvt = posted.find((m) => m.type === 'ready') as Extract<RenderWorkerOutMessage, { type: 'ready' }>;
    expect(readyEvt.gpuBufferBytes).toBe(123_456);
    expect(readyEvt.gpuProfilingSupported).toBe(true);
    expect(readyEvt.textureTiers?.tiers).toHaveLength(4);

    // Camera + Selection + Bloom + Outlines + Particles + Recompile + Immediate + Textures + Profiling
    await runtime.onMessage({
      type: 'camera-update',
      viewProjection: new Float32Array([0.5, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
    });
    await runtime.onMessage({ type: 'set-selection', op: 'select', entityId: 7 });
    await runtime.onMessage({ type: 'set-bloom', enabled: true, config: { threshold: 0.7, intensity: 0.4 } });
    await runtime.onMessage({ type: 'set-outlines', enabled: true, options: { color: [1, 0.5, 0, 1], width: 2 } });
    await runtime.onMessage({ type: 'particle-create', remoteHandle: 1, config: { maxParticles: 10 } as any, entityId: 7 });
    await runtime.onMessage({ type: 'particle-update', remoteHandle: 1, config: { emissionRate: 42 } });
    await runtime.onMessage({ type: 'particle-burst', remoteHandle: 1, count: 16 });
    await runtime.onMessage({ type: 'particle-control', remoteHandle: 1, action: 'pause' });
    await runtime.onMessage({ type: 'particle-control', remoteHandle: 1, action: 'resume' });
    await runtime.onMessage({ type: 'particle-control', remoteHandle: 1, action: 'stop' });
    await runtime.onMessage({ type: 'particle-forget-entity', entityId: 7 });
    await runtime.onMessage({ type: 'particle-destroy', remoteHandle: 1 });
    await runtime.onMessage({ type: 'recompile-shader', passName: 'quad', shaderCode: '// wgsl' });
    await runtime.onMessage({ type: 'immediate-patch', entries: [[7, 99, 88, null]] });
    await runtime.onMessage({ type: 'gpu-profiling', enabled: true });

    expect(select).toHaveBeenCalledWith(7);
    expect(enableBloom).toHaveBeenCalledWith({ threshold: 0.7, intensity: 0.4 });
    expect(enableOutlines).toHaveBeenCalledWith({ color: [1, 0.5, 0, 1], width: 2 });
    expect(createEmitter).toHaveBeenCalledTimes(1);
    expect(updateEmitter).toHaveBeenCalledWith(99, { emissionRate: 42 });
    expect(burst).toHaveBeenCalledWith(99, 16);
    expect(pauseEmitter).toHaveBeenCalledWith(99);
    expect(resumeEmitter).toHaveBeenCalledWith(99);
    expect(stopEmitter).toHaveBeenCalledWith(99);
    expect(forgetEntity).toHaveBeenCalledWith(7);
    expect(destroyEmitter).toHaveBeenCalledWith(99);
    expect(recompileShader).toHaveBeenCalledWith('quad', '// wgsl');

    // Without worker createImageBitmap (e.g. Safari/headless), load-texture asks Main Thread for bitmap fallback
    await runtime.onMessage({ type: 'load-texture', requestId: 9, url: 'fallback.png' });
    const fallbackRes = posted.find((m) => m.type === 'texture-result' && m.requestId === 9) as any;
    expect(fallbackRes.ok).toBe(false);
    expect(fallbackRes.retryWithMainThreadBitmap).toBe(true);

    // Texture load (normal with createImageBitmap), bitmap fallback, unload, compact
    vi.stubGlobal('createImageBitmap', vi.fn());
    await runtime.onMessage({ type: 'load-texture', requestId: 10, url: 'a.png' });
    expect(loadTexture).toHaveBeenCalledWith('a.png', undefined);
    const texRes = posted.find((m) => m.type === 'texture-result' && m.requestId === 10) as any;
    expect(texRes.ok).toBe(true);

    const fakeBmp = { width: 32, height: 32, close: vi.fn() } as unknown as ImageBitmap;
    await runtime.onMessage({ type: 'load-texture', requestId: 11, url: 'b.png', bitmap: fakeBmp });
    expect(loadTextureFromBitmap).toHaveBeenCalledWith('b.png', fakeBmp, undefined);

    await runtime.onMessage({ type: 'unload-texture', handle: 0x0001_0002 as any });
    await runtime.onMessage({ type: 'compact-textures' });
    expect(unloadTexture).toHaveBeenCalled();
    expect(shrinkUnusedTiers).toHaveBeenCalled();
    expect(posted.filter((m) => m.type === 'texture-state').length).toBeGreaterThanOrEqual(2);

    // Deliver render state with entity 7 at x=1 -> immediate overrides to 99 during render() then restores to 1!
    const tArr = new Float32Array(16);
    tArr[12] = 1;
    ecsPort.onmessage?.({
      data: {
        renderState: {
          entityCount: 1,
          transforms: tArr.buffer,
          bounds: new Float32Array(4).buffer,
          renderMeta: new Uint32Array(2).buffer,
          texIndices: new Uint32Array(1).buffer,
          primParams: new Float32Array(8).buffer,
          entityIds: new Uint32Array([7]).buffer,
          listenerX: 0, listenerY: 0, listenerZ: 0,
          ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
          transparentCount: 0, entityIdsGeneration: 1,
        },
      },
    });

    profilingSampleCount = 5;
    rafQueue.shift()?.(16);
    expect(Atomics.load(header, HEARTBEAT_W2_OFFSET)).toBe(1);
    expect(renderLog[0]).toMatchObject({ tx12: 99, cam0: 0.5, forceFull: false, extraSlots: [0] });
    expect(posted.some((m) => m.type === 'gpu-timings')).toBe(true);

    // Probes + transferables
    await runtime.onMessage({ type: 'debug-probe-pixels', requestId: 21, request: { target: 'scene-hdr', uv: [[0.5, 0.5]] } });
    await runtime.onMessage({ type: 'debug-probe-transforms', requestId: 22 });
    await runtime.onMessage({ type: 'debug-probe-sort', requestId: 23 });
    const sortIdx = posted.findIndex((m) => m.type === 'debug-probe-sort-result' && m.requestId === 23);
    expect(sortIdx).toBeGreaterThanOrEqual(0);
    expect(postedTransfers[sortIdx].length).toBeGreaterThan(0);

    // Uncaptured GPU error forwarding
    for (const fn of listeners.get('uncapturederror') ?? []) {
      fn({ error: { message: 'Validation error in worker' }, type: 'uncapturederror' });
    }
    expect(posted.some((m) => m.type === 'gpu-uncaptured-error' && m.message === 'Validation error in worker')).toBe(true);
  });

  it('forwards state.renderMeta to BoundsVisualizerPass.generateFromBounds in Mode A render loop', async () => {
    const addedPasses: Array<BoundsVisualizerPass | DebugLinePass> = [];
    const h = makeHarness({
      createRenderer: async () => ({
        render: vi.fn(),
        setLightingQuality: vi.fn(),
        setPostProcessing: vi.fn(),
        addPass: vi.fn((pass: any) => addedPasses.push(pass)),
        removePass: vi.fn(),
        destroy: vi.fn(),
      } as unknown as Renderer),
    });

    await h.runtime.onMessage({ type: 'prepare' });
    await h.runtime.onMessage({
      type: 'attach-canvas',
      canvas: { width: 800, height: 600 } as unknown as OffscreenCanvas,
      width: 800,
      height: 600,
      ecsPort: h.ecsPort as unknown as MessagePort,
    });

    await h.runtime.onMessage({
      type: 'register-worker-pass',
      name: 'bounds-visualizer',
      moduleUrl: 'hyperion:bounds-visualizer',
      params: { enabled: true, maxItems: 16 },
    });
    const bvPass = addedPasses[0] as BoundsVisualizerPass;

    // Frame contains a Light2D (primType 6, r = f32::MAX) + a visible Quad (primType 0, r = 1)
    h.ecsPort.onmessage?.({
      data: {
        renderState: {
          kind: 'full',
          entityCount: 2,
          transforms: new Float32Array(2 * 16).buffer,
          bounds: new Float32Array([0, 0, 0, 3.4028235e38, 2, 3, 0, 1]).buffer,
          renderMeta: new Uint32Array([0, RenderPrimitiveType.Light2D, 0, RenderPrimitiveType.Quad]).buffer,
          texIndices: new Uint32Array(2).buffer,
          primParams: new Float32Array(2 * 8).buffer,
          entityIds: new Uint32Array([1, 2]).buffer,
          listenerX: 0, listenerY: 0, listenerZ: 0,
          ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
          transparentCount: 0, entityIdsGeneration: 1,
        },
      },
    });
    h.flushFrame();
    expect(bvPass.stagedVertexCount).toBe(32);
  });

  it('removes and destroys bounds-visualizer and physics-debug passes on disable and recreates with new maxItems', async () => {
    const addedPasses: Array<BoundsVisualizerPass | DebugLinePass> = [];
    const addPass = vi.fn((pass: any) => {
      addedPasses.push(pass);
    });
    const removePass = vi.fn();

    const h = makeHarness({
      createRenderer: async () => ({
        render: vi.fn(),
        setLightingQuality: vi.fn(),
        setPostProcessing: vi.fn(),
        addPass,
        removePass,
        destroy: vi.fn(),
      } as unknown as Renderer),
    });

    await h.runtime.onMessage({ type: 'prepare' });
    await h.runtime.onMessage({
      type: 'attach-canvas',
      canvas: { width: 800, height: 600 } as unknown as OffscreenCanvas,
      width: 800,
      height: 600,
      ecsPort: h.ecsPort as unknown as MessagePort,
    });

    // Enable bounds-visualizer with maxItems = 16
    await h.runtime.onMessage({
      type: 'register-worker-pass',
      name: 'bounds-visualizer',
      moduleUrl: 'hyperion:bounds-visualizer',
      params: { enabled: true, maxItems: 16 },
    });
    expect(addPass).toHaveBeenCalledTimes(1);
    const bvPass1 = addedPasses[0] as BoundsVisualizerPass;
    expect(bvPass1).toBeInstanceOf(BoundsVisualizerPass);
    expect((bvPass1 as any).maxVerts).toBe(16 * 32);
    const bvDestroy1 = vi.spyOn(bvPass1, 'destroy');

    // Disable bounds-visualizer -> must removePass('bounds-visualizer') + destroy()
    await h.runtime.onMessage({
      type: 'unregister-worker-pass',
      name: 'bounds-visualizer',
    });
    expect(removePass).toHaveBeenCalledWith('bounds-visualizer');
    expect(bvDestroy1).toHaveBeenCalledTimes(1);

    // Re-enable with new maxItems = 64 -> must create a fresh BoundsVisualizerPass with new capacity
    await h.runtime.onMessage({
      type: 'register-worker-pass',
      name: 'bounds-visualizer',
      moduleUrl: 'hyperion:bounds-visualizer',
      params: { enabled: true, maxItems: 64 },
    });
    expect(addPass).toHaveBeenCalledTimes(2);
    const bvPass2 = addedPasses[1] as BoundsVisualizerPass;
    expect(bvPass2).not.toBe(bvPass1);
    expect((bvPass2 as any).maxVerts).toBe(64 * 32);

    // Enable physics-debug with maxItems = 100
    await h.runtime.onMessage({
      type: 'register-worker-pass',
      name: 'physics-debug',
      moduleUrl: 'hyperion:physics-debug',
      params: { enabled: true, maxItems: 100 },
    });
    expect(addPass).toHaveBeenCalledTimes(3);
    const pdPass1 = addedPasses[2] as DebugLinePass;
    expect(pdPass1).toBeInstanceOf(DebugLinePass);
    expect((pdPass1 as any).maxVerts).toBe(100 * 2);
    const pdDestroy1 = vi.spyOn(pdPass1, 'destroy');

    // Disable physics-debug -> must removePass('physics-debug') + destroy()
    await h.runtime.onMessage({
      type: 'unregister-worker-pass',
      name: 'physics-debug',
    });
    expect(removePass).toHaveBeenCalledWith('physics-debug');
    expect(pdDestroy1).toHaveBeenCalledTimes(1);

    // Re-enable physics-debug with new maxItems = 250 -> must recreate with new capacity
    await h.runtime.onMessage({
      type: 'register-worker-pass',
      name: 'physics-debug',
      moduleUrl: 'hyperion:physics-debug',
      params: { enabled: true, maxItems: 250 },
    });
    expect(addPass).toHaveBeenCalledTimes(4);
    const pdPass2 = addedPasses[3] as DebugLinePass;
    expect(pdPass2).not.toBe(pdPass1);
    expect((pdPass2 as any).maxVerts).toBe(250 * 2);
  });

  it('Task 12: pauses and resumes RAF loop, particle simulation, and heartbeat on set-paused without losing state, and destroys renderer on shutdown', async () => {
    const posted: RenderWorkerOutMessage[] = [];
    const rafQueue = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    const cancelFrame = vi.fn((id: number) => {
      rafQueue.delete(id);
    });
    const particleUpdate = vi.fn();
    const renderSpy = vi.fn((_state: any, _cam: any, dt?: number) => {
      particleUpdate(dt);
    });
    const destroySpy = vi.fn();
    const removePass = vi.fn();
    const addedPasses: Array<BoundsVisualizerPass | DebugLinePass> = [];

    const mockRenderer = {
      render: renderSpy,
      setLightingQuality: vi.fn(),
      setPostProcessing: vi.fn(),
      addPass: vi.fn((p: any) => addedPasses.push(p)),
      removePass,
      destroy: destroySpy,
    } as unknown as Renderer;

    const runtime = createRenderWorkerRuntime({
      post: (msg) => posted.push(msg),
      acquireDevice: async () => makeFakeDevice(),
      createRenderer: async () => mockRenderer,
      requestFrame: (cb) => {
        const id = nextRafId++;
        rafQueue.set(id, cb);
        return id;
      },
      cancelFrame,
    });

    const sab = new SharedArrayBuffer(64);
    const header = new Int32Array(sab, 0, 8);
    const ecsPort = { onmessage: null as ((ev: any) => void) | null, postMessage: vi.fn() };

    await runtime.onMessage({ type: 'prepare' });
    await runtime.onMessage({
      type: 'attach-canvas',
      canvas: { width: 800, height: 600 } as unknown as OffscreenCanvas,
      width: 800,
      height: 600,
      ecsPort: ecsPort as unknown as MessagePort,
      commandBuffer: sab,
    });
    await runtime.onMessage({
      type: 'register-worker-pass',
      name: 'bounds-visualizer',
      moduleUrl: 'hyperion:bounds-visualizer',
      params: { enabled: true, maxItems: 8 },
    });
    const bvDestroySpy = vi.spyOn(addedPasses[0], 'destroy');

    // Deliver render state and run 1 frame before pause
    ecsPort.onmessage?.({
      data: {
        renderState: {
          kind: 'full',
          entityCount: 1,
          transforms: new Float32Array(16).buffer,
          bounds: new Float32Array(4).buffer,
          renderMeta: new Uint32Array(2).buffer,
          texIndices: new Uint32Array(1).buffer,
          primParams: new Float32Array(8).buffer,
          entityIds: new Uint32Array([1]).buffer,
          listenerX: 0, listenerY: 0, listenerZ: 0,
          ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
          transparentCount: 0, entityIdsGeneration: 1,
        },
      },
    });

    const flushNext = (now = 16) => {
      const first = rafQueue.entries().next();
      if (first.done) return false;
      const [id, cb] = first.value;
      rafQueue.delete(id);
      cb(now);
      return true;
    };

    expect(flushNext(16)).toBe(true);
    expect(renderSpy).toHaveBeenCalledTimes(1);
    expect(particleUpdate).toHaveBeenCalledTimes(1);
    expect(Atomics.load(header, HEARTBEAT_W2_OFFSET)).toBe(1);
    expect(rafQueue.size).toBe(1);

    // Pause: cancels pending RAF, stops loop, skips render/particles/heartbeat
    await runtime.onMessage({ type: 'set-paused', paused: true });
    expect(cancelFrame).toHaveBeenCalledTimes(1);
    expect(rafQueue.size).toBe(0);
    expect(flushNext(1000)).toBe(false);
    expect(renderSpy).toHaveBeenCalledTimes(1);
    expect(particleUpdate).toHaveBeenCalledTimes(1);
    expect(Atomics.load(header, HEARTBEAT_W2_OFFSET)).toBe(1);

    // Resume (without new ecsPort frame): restarts RAF and renders preserved shadow state
    await runtime.onMessage({ type: 'set-paused', paused: false });
    expect(rafQueue.size).toBe(1);
    // Duplicate resume must not double-schedule
    await runtime.onMessage({ type: 'set-paused', paused: false });
    expect(rafQueue.size).toBe(1);

    expect(flushNext(1016)).toBe(true);
    expect(renderSpy).toHaveBeenCalledTimes(2);
    expect(particleUpdate).toHaveBeenCalledTimes(2);
    expect(particleUpdate).toHaveBeenLastCalledWith(1 / 60);
    expect(Atomics.load(header, HEARTBEAT_W2_OFFSET)).toBe(2);
    expect(rafQueue.size).toBe(1);

    // Shutdown: stops RAF loop, destroys overlays and renderer
    await runtime.onMessage({ type: 'shutdown' });
    expect(rafQueue.size).toBe(0);
    expect(removePass).toHaveBeenCalledWith('bounds-visualizer');
    expect(bvDestroySpy).toHaveBeenCalledTimes(1);
    expect(destroySpy).toHaveBeenCalledTimes(1);
  });

  it('Task 12: handles pre-attach pause and shutdown while lifecycle attach-canvas is in flight', async () => {
    const rafQueue: FrameRequestCallback[] = [];
    const acquired = makeFakeDevice('in-flight');
    let resolveRenderer!: (r: Renderer) => void;
    const lateRenderer = {
      render: vi.fn(),
      setLightingQuality: vi.fn(),
      setPostProcessing: vi.fn(),
      destroy: vi.fn(),
    } as unknown as Renderer;

    // Case 1: pause before attach-canvas suppresses initial RAF until resumed
    const h1 = makeHarness();
    await h1.runtime.onMessage({ type: 'set-paused', paused: true });
    await h1.runtime.onMessage({ type: 'prepare' });
    await h1.runtime.onMessage({
      type: 'attach-canvas',
      canvas: { width: 300, height: 150 } as unknown as OffscreenCanvas,
      width: 300,
      height: 150,
      ecsPort: h1.ecsPort as unknown as MessagePort,
    });
    expect(h1.rafQueue).toHaveLength(0);
    await h1.runtime.onMessage({ type: 'set-paused', paused: false });
    expect(h1.rafQueue).toHaveLength(1);

    // Case 2: shutdown while createRenderer is awaiting destroys the late renderer cleanly
    const h2 = makeHarness({
      acquireDevice: async () => acquired,
      createRenderer: () => new Promise<Renderer>((r) => {
        resolveRenderer = r;
      }),
    });
    await h2.runtime.onMessage({ type: 'prepare' });
    const attachPromise = h2.runtime.onMessage({
      type: 'attach-canvas',
      canvas: { width: 300, height: 150 } as unknown as OffscreenCanvas,
      width: 300,
      height: 150,
      ecsPort: h2.ecsPort as unknown as MessagePort,
    });
    await Promise.resolve();
    await h2.runtime.onMessage({ type: 'shutdown' });
    resolveRenderer(lateRenderer);
    await attachPromise;
    expect(lateRenderer.destroy).toHaveBeenCalledTimes(1);
    expect(h2.posted.some((m) => m.type === 'ready')).toBe(false);
    void rafQueue;
  });

  it('Task 18: handles compact-shadow over ecsPort to shrink RenderWorker shadow buffers', async () => {
    const h = makeHarness();
    await h.runtime.onMessage({ type: 'prepare' });
    await h.runtime.onMessage({
      type: 'attach-canvas',
      canvas: { width: 800, height: 600 } as unknown as OffscreenCanvas,
      width: 800,
      height: 600,
      ecsPort: h.ecsPort as unknown as MessagePort,
    });

    h.ecsPort.onmessage?.({
      data: {
        renderState: {
          kind: 'full',
          entityCount: 200,
          transforms: new Float32Array(200 * 16).buffer,
          bounds: new Float32Array(200 * 4).buffer,
          renderMeta: new Uint32Array(200 * 2).buffer,
          texIndices: new Uint32Array(200).buffer,
          primParams: new Float32Array(200 * 8).buffer,
          entityIds: new Uint32Array(200).buffer,
          listenerX: 0, listenerY: 0, listenerZ: 0,
          ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
          transparentCount: 0, entityIdsGeneration: 1,
        },
      },
    });
    h.flushFrame();
    const firstState = (h.renderer.render as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0];
    expect(firstState.transforms.buffer.byteLength).toBe(256 * 16 * 4);

    h.ecsPort.onmessage?.({
      data: {
        renderState: {
          kind: 'unchanged',
          entityCount: 4,
          listenerX: 0, listenerY: 0, listenerZ: 0,
          ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
          transparentCount: 0, entityIdsGeneration: 2,
        },
      },
    });
    h.ecsPort.onmessage?.({
      data: { type: 'compact-shadow', liveCount: 4 },
    });
    h.flushFrame();
    const afterState = (h.renderer.render as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0];
    expect(afterState.entityCount).toBe(4);
    expect(afterState.transforms.buffer.byteLength).toBe(64 * 16 * 4);
  });

  it('Task 19: does NOT set retryWithMainThreadBitmap for KTX2/Basis errors containing decode or not supported', async () => {
    vi.stubGlobal('createImageBitmap', vi.fn());
    const loadTexture = vi.fn()
      .mockRejectedValueOnce(new Error('KTX2 supercompression decode failed'))
      .mockRejectedValueOnce(new Error('Basis transcoder not supported on this target'))
      .mockRejectedValueOnce(new Error('BasisTranscoder: failed to decode image'))
      .mockRejectedValueOnce(new Error('Invalid KTX2: vkFormat 157 is not supported'))
      .mockRejectedValueOnce(new Error('The source image could not be decoded.'));

    const posted: RenderWorkerOutMessage[] = [];
    const runtime = createRenderWorkerRuntime({
      post: (msg) => posted.push(msg),
      acquireDevice: async () => makeFakeDevice(),
      createRenderer: async () => ({
        render: vi.fn(),
        setLightingQuality: vi.fn(),
        setPostProcessing: vi.fn(),
        destroy: vi.fn(),
        textureManager: {
          compressedFormat: null,
          getLayerCount: () => 0,
          getAllocatedLayers: () => 0,
          getOverflowLayerCount: () => 0,
          getOverflowAllocatedLayers: () => 0,
          getTierUtilization: () => [0, 0, 0, 0],
          loadTexture,
          getTextureInfo: () => null,
        },
      } as unknown as Renderer),
      requestFrame: () => 1,
    });

    await runtime.onMessage({ type: 'prepare' });
    await runtime.onMessage({
      type: 'attach-canvas',
      canvas: { width: 800, height: 600 } as unknown as OffscreenCanvas,
      width: 800,
      height: 600,
      ecsPort: { onmessage: null, postMessage: vi.fn() } as unknown as MessagePort,
    });

    await runtime.onMessage({ type: 'load-texture', requestId: 1, url: 'a.ktx2' });
    await runtime.onMessage({ type: 'load-texture', requestId: 2, url: 'b.ktx2' });
    await runtime.onMessage({ type: 'load-texture', requestId: 3, url: 'c.ktx2' });
    await runtime.onMessage({ type: 'load-texture', requestId: 4, url: 'd.ktx2' });
    await runtime.onMessage({ type: 'load-texture', requestId: 5, url: 'bad.png' });

    for (const id of [1, 2, 3, 4]) {
      const res = posted.find((m) => m.type === 'texture-result' && m.requestId === id) as Extract<RenderWorkerOutMessage, { type: 'texture-result'; ok: false }>;
      expect(res.ok, `request ${id}`).toBe(false);
      expect(res.retryWithMainThreadBitmap, `request ${id} (${res.error})`).toBeUndefined();
    }
    const pngRes = posted.find((m) => m.type === 'texture-result' && m.requestId === 5) as Extract<RenderWorkerOutMessage, { type: 'texture-result'; ok: false }>;
    expect(pngRes.ok).toBe(false);
    expect(pngRes.retryWithMainThreadBitmap).toBe(true);
  });

  it('Task 19: load-tiled-texture requests main-thread bitmap fallback without createImageBitmap and uploads tiledBitmaps', async () => {
    vi.stubGlobal('createImageBitmap', undefined);
    const posted: RenderWorkerOutMessage[] = [];
    const loadTiledTexture = vi.fn();
    const loadTiledTextureFromBitmaps = vi.fn(async (_url: string, data: any) => ({
      width: data.width,
      height: data.height,
      cols: data.cols,
      rows: data.rows,
      tileSize: data.tileSize,
      tiles: [{ handle: 1 as any, col: 0, row: 0, width: 512, height: 400, uvRect: [0, 0, 1, 400 / 512] }],
      unload: vi.fn(),
    }));

    const runtime = createRenderWorkerRuntime({
      post: (msg) => posted.push(msg),
      acquireDevice: async () => makeFakeDevice(),
      createRenderer: async () => ({
        render: vi.fn(),
        setLightingQuality: vi.fn(),
        setPostProcessing: vi.fn(),
        destroy: vi.fn(),
        textureManager: {
          compressedFormat: null,
          getLayerCount: () => 2,
          getAllocatedLayers: () => 16,
          getOverflowLayerCount: () => 0,
          getOverflowAllocatedLayers: () => 0,
          getTierUtilization: () => [0, 0, 0, 0.1],
          loadTiledTexture,
          loadTiledTextureFromBitmaps,
          getTextureInfo: () => ({
            width: 512, height: 400, tier: 3, layer: 1, overflow: false,
            nearest: false, generation: 0, uvRect: [0, 0, 1, 400 / 512], mipCount: 1,
          }),
        },
      } as unknown as Renderer),
      requestFrame: () => 1,
    });

    await runtime.onMessage({ type: 'prepare' });
    await runtime.onMessage({
      type: 'attach-canvas',
      canvas: { width: 800, height: 600 } as unknown as OffscreenCanvas,
      width: 800,
      height: 600,
      ecsPort: { onmessage: null, postMessage: vi.fn() } as unknown as MessagePort,
    });

    // Step 1: without createImageBitmap, load-tiled-texture asks main thread for fallback instead of failing outright
    await runtime.onMessage({ type: 'load-tiled-texture', requestId: 40, url: 'world.png' });
    expect(loadTiledTexture).not.toHaveBeenCalled();
    const retryRes = posted.find((m) => m.type === 'tiled-texture-result' && m.requestId === 40) as any;
    expect(retryRes.ok).toBe(false);
    expect(retryRes.retryWithMainThreadBitmap).toBe(true);

    // Step 2: main thread sends pre-cropped tiledBitmaps back
    const tileBmp = { width: 512, height: 400, close: vi.fn() } as unknown as ImageBitmap;
    await runtime.onMessage({
      type: 'load-tiled-texture',
      requestId: 40,
      url: 'world.png',
      tiledBitmaps: {
        width: 512,
        height: 400,
        cols: 1,
        rows: 1,
        tileSize: 512,
        tiles: [{ col: 0, row: 0, sw: 512, sh: 400, uvRect: [0, 0, 1, 400 / 512], bitmap: tileBmp }],
      },
    } as any);
    expect(loadTiledTextureFromBitmaps).toHaveBeenCalledTimes(1);
    const okRes = posted.filter((m) => m.type === 'tiled-texture-result' && m.requestId === 40).at(-1) as any;
    expect(okRes.ok).toBe(true);
    expect(okRes.tiles).toHaveLength(1);
  });

  it('Task 19: allows .ktx2 URLs in worker without createImageBitmap and transfers fetched error bytes on bitmap fallback', async () => {
    vi.stubGlobal('createImageBitmap', undefined);
    const posted: RenderWorkerOutMessage[] = [];
    const transfers: Transferable[][] = [];
    const ktx2Handle = 0x0000_0005 as any;
    const rawBytes = new Uint8Array([1, 2, 3, 4]).buffer;

    const { takeFetchedErrorBytes } = await import('./texture-manager');
    void takeFetchedErrorBytes;

    const loadTexture = vi.fn(async (url: string) => {
      if (/\.ktx2(?:[?#]|$)/i.test(url)) return ktx2Handle;
      throw new Error('ImageBitmap decode failed');
    });

    const runtime = createRenderWorkerRuntime({
      post: (msg, transfer = []) => {
        posted.push(msg);
        transfers.push(transfer);
      },
      acquireDevice: async () => makeFakeDevice(),
      createRenderer: async () => ({
        render: vi.fn(),
        setLightingQuality: vi.fn(),
        setPostProcessing: vi.fn(),
        destroy: vi.fn(),
        textureManager: {
          compressedFormat: 'bc7-rgba-unorm',
          getLayerCount: () => 2,
          getAllocatedLayers: () => 16,
          getOverflowLayerCount: () => 0,
          getOverflowAllocatedLayers: () => 0,
          getTierUtilization: () => [0.1, 0, 0, 0],
          loadTexture,
          getTextureInfo: () => null,
        },
      } as unknown as Renderer),
      requestFrame: () => 1,
    });

    await runtime.onMessage({ type: 'prepare' });
    await runtime.onMessage({
      type: 'attach-canvas',
      canvas: { width: 800, height: 600 } as unknown as OffscreenCanvas,
      width: 800,
      height: 600,
      ecsPort: { onmessage: null, postMessage: vi.fn() } as unknown as MessagePort,
    });

    // .ktx2 must bypass the worker !createImageBitmap short-circuit and run in worker
    await runtime.onMessage({ type: 'load-texture', requestId: 50, url: 'https://cdn.example.com/tex/hero.ktx2?v=1' });
    expect(loadTexture).toHaveBeenCalledWith('https://cdn.example.com/tex/hero.ktx2?v=1', undefined);
    const ktx2Res = posted.find((m) => m.type === 'texture-result' && m.requestId === 50) as any;
    expect(ktx2Res.ok).toBe(true);
    expect(ktx2Res.handle).toBe(ktx2Handle);

    // Real TextureManager.loadTexture failing on decode must attach fetched bytes for zero-re-fetch transfer
    vi.stubGlobal('createImageBitmap', vi.fn(async () => {
      throw new Error('EncodingError: The source image could not be decoded.');
    }));
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      arrayBuffer: async () => rawBytes,
    })));
    const { TextureManager } = await import('./texture-manager');
    const mockDev = {
      createSampler: () => ({}),
      createTexture: (d: any) => ({ desc: d, createView: () => ({}), destroy: () => {} }),
      queue: { writeTexture: () => {}, copyExternalImageToTexture: () => {}, submit: () => {} },
      createCommandEncoder: () => ({ copyTextureToTexture: () => {}, finish: () => ({}) }),
    } as unknown as GPUDevice;
    const realTm = new TextureManager(mockDev);
    const runtimeReal = createRenderWorkerRuntime({
      post: (msg, transfer = []) => {
        posted.push(msg);
        transfers.push(transfer);
      },
      acquireDevice: async () => makeFakeDevice(),
      createRenderer: async () => ({
        render: vi.fn(),
        setLightingQuality: vi.fn(),
        setPostProcessing: vi.fn(),
        destroy: vi.fn(),
        textureManager: realTm,
      } as unknown as Renderer),
      requestFrame: () => 1,
    });
    await runtimeReal.onMessage({ type: 'prepare' });
    await runtimeReal.onMessage({
      type: 'attach-canvas',
      canvas: { width: 800, height: 600 } as unknown as OffscreenCanvas,
      width: 800,
      height: 600,
      ecsPort: { onmessage: null, postMessage: vi.fn() } as unknown as MessagePort,
    });
    await runtimeReal.onMessage({ type: 'load-texture', requestId: 51, url: 'sprite.png' });
    const retryIdx = posted.findIndex((m) => m.type === 'texture-result' && m.requestId === 51);
    const retryMsg = posted[retryIdx] as Extract<RenderWorkerOutMessage, { type: 'texture-result'; ok: false }>;
    expect(retryMsg.ok).toBe(false);
    expect(retryMsg.retryWithMainThreadBitmap).toBe(true);
    expect(retryMsg.bytes).toBe(rawBytes);
    expect(transfers[retryIdx]).toEqual([rawBytes]);

    // Real TextureManager.loadTiledTexture failing on decode must also transfer fetched bytes
    await runtimeReal.onMessage({ type: 'load-tiled-texture', requestId: 52, url: 'world.png' });
    const tiledRetryIdx = posted.findIndex((m) => m.type === 'tiled-texture-result' && m.requestId === 52);
    const tiledRetryMsg = posted[tiledRetryIdx] as Extract<RenderWorkerOutMessage, { type: 'tiled-texture-result'; ok: false }>;
    expect(tiledRetryMsg.ok).toBe(false);
    expect(tiledRetryMsg.retryWithMainThreadBitmap).toBe(true);
    expect(tiledRetryMsg.bytes).toBe(rawBytes);
    expect(transfers[tiledRetryIdx]).toEqual([rawBytes]);
  });

  it('repaints once with dt = 0 on resize while paused without re-arming RAF, and skips when uninitialized, deviceLost, or shutDown', async () => {
    const rafQueue = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    let lostCb: ((reason: string) => void) | undefined;
    const renderCalls: Array<{ dt: number | undefined; aspect: number }> = [];
    const mockRenderer = {
      render: vi.fn((_state: any, cam: any, dt?: number) => {
        renderCalls.push({
          dt,
          aspect: cam.viewProjection[5] / cam.viewProjection[0],
        });
      }),
      setLightingQuality: vi.fn(),
      setPostProcessing: vi.fn(),
      destroy: vi.fn(),
    } as unknown as Renderer;

    const createRuntime = () => {
      rafQueue.clear();
      renderCalls.length = 0;
      (mockRenderer.render as ReturnType<typeof vi.fn>).mockClear();
      return createRenderWorkerRuntime({
        post: () => {},
        acquireDevice: async () => makeFakeDevice(),
        createRenderer: async (_canvas, onLost) => {
          lostCb = onLost;
          return mockRenderer;
        },
        requestFrame: (cb) => {
          const id = nextRafId++;
          rafQueue.set(id, cb);
          return id;
        },
        cancelFrame: (id) => {
          rafQueue.delete(id);
        },
      });
    };

    const deliverFrame = (ecsPort: { onmessage: ((ev: any) => void) | null }) => {
      ecsPort.onmessage?.({
        data: {
          renderState: {
            kind: 'full',
            entityCount: 1,
            transforms: new Float32Array(16).buffer,
            bounds: new Float32Array(4).buffer,
            renderMeta: new Uint32Array(2).buffer,
            texIndices: new Uint32Array(1).buffer,
            primParams: new Float32Array(8).buffer,
            entityIds: new Uint32Array([1]).buffer,
            listenerX: 0, listenerY: 0, listenerZ: 0,
            ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
            transparentCount: 0, entityIdsGeneration: 1,
          },
        },
      });
    };

    // Case 1: skip before shadow.hasReceivedFrame, repaint once on resize once frame received, skip after deviceLost
    const runtime1 = createRuntime();
    const sab = new SharedArrayBuffer(64);
    const header = new Int32Array(sab, 0, 8);
    const ecsPort1 = { onmessage: null as ((ev: any) => void) | null, postMessage: vi.fn() };
    const canvas1 = { width: 800, height: 600 } as unknown as OffscreenCanvas;

    await runtime1.onMessage({ type: 'prepare' });
    await runtime1.onMessage({
      type: 'attach-canvas',
      canvas: canvas1,
      width: 800,
      height: 600,
      ecsPort: ecsPort1 as unknown as MessagePort,
      commandBuffer: sab,
    });
    await runtime1.onMessage({ type: 'set-paused', paused: true });
    expect(rafQueue.size).toBe(0);

    // No frame received yet -> resize updates canvas but does not render
    await runtime1.onMessage({ type: 'resize', width: 1024, height: 512 });
    expect(canvas1.width).toBe(1024);
    expect(canvas1.height).toBe(512);
    expect(mockRenderer.render).not.toHaveBeenCalled();
    expect(rafQueue.size).toBe(0);

    // Frame arrives while paused -> still no draw until resize
    deliverFrame(ecsPort1);
    expect(mockRenderer.render).not.toHaveBeenCalled();

    // Resize while paused with received frame -> single render with dt = 0, zero RAF armed, zero heartbeat bump
    await runtime1.onMessage({ type: 'resize', width: 1280, height: 720 });
    expect(canvas1.width).toBe(1280);
    expect(canvas1.height).toBe(720);
    expect(mockRenderer.render).toHaveBeenCalledTimes(1);
    expect(renderCalls[0].dt).toBe(0);
    expect(renderCalls[0].aspect).toBeCloseTo(1280 / 720, 5);
    expect(rafQueue.size).toBe(0);
    expect(Atomics.load(header, HEARTBEAT_W2_OFFSET)).toBe(0);

    // Camera-update followed by resize while paused uses updated remoteCamera projection
    const customVp = new Float32Array([0.25, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    await runtime1.onMessage({ type: 'camera-update', viewProjection: customVp });
    await runtime1.onMessage({ type: 'resize', width: 1600, height: 800 });
    expect(mockRenderer.render).toHaveBeenCalledTimes(2);
    expect(renderCalls[1].dt).toBe(0);
    expect(renderCalls[1].aspect).toBeCloseTo(0.5 / 0.25, 5);
    expect(rafQueue.size).toBe(0);

    // Unpaused resize must NOT paint synchronously; next RAF renders instead
    await runtime1.onMessage({ type: 'set-paused', paused: false });
    expect(rafQueue.size).toBe(1);
    await runtime1.onMessage({ type: 'resize', width: 1024, height: 768 });
    expect(mockRenderer.render).toHaveBeenCalledTimes(2);

    // Re-pause and trigger deviceLost -> resize skips render
    await runtime1.onMessage({ type: 'set-paused', paused: true });
    lostCb?.('GPU lost');
    await runtime1.onMessage({ type: 'resize', width: 640, height: 480 });
    expect(mockRenderer.render).toHaveBeenCalledTimes(2);
    expect(rafQueue.size).toBe(0);

    // Case 2: shutDown while paused -> resize skips render
    const runtime2 = createRuntime();
    const ecsPort2 = { onmessage: null as ((ev: any) => void) | null, postMessage: vi.fn() };
    await runtime2.onMessage({ type: 'prepare' });
    await runtime2.onMessage({
      type: 'attach-canvas',
      canvas: { width: 800, height: 600 } as unknown as OffscreenCanvas,
      width: 800,
      height: 600,
      ecsPort: ecsPort2 as unknown as MessagePort,
    });
    await runtime2.onMessage({ type: 'set-paused', paused: true });
    deliverFrame(ecsPort2);
    await runtime2.onMessage({ type: 'shutdown' });
    await runtime2.onMessage({ type: 'resize', width: 640, height: 480 });
    expect(mockRenderer.render).not.toHaveBeenCalled();
    expect(rafQueue.size).toBe(0);
  });

  it('reads seq-matched camera projection from CameraSyncRing in Mode A while preserving camera-update fallback (C1.5)', async () => {
    const { CameraSyncRing } = await import('./camera-sync-ring');
    const ring = new CameraSyncRing();
    const camSeen: number[] = [];
    const rafQueue: FrameRequestCallback[] = [];
    const mockRenderer = {
      render: vi.fn((_state: any, cam: any) => {
        camSeen.push(cam.viewProjection[0]);
      }),
      destroy: vi.fn(),
      textureManager: null,
      selectionManager: null,
      particleSystem: null,
    } as unknown as Renderer;

    const runtime = createRenderWorkerRuntime({
      post: () => {},
      acquireDevice: async () => ({
        adapter: {} as GPUAdapter,
        device: { addEventListener: vi.fn(), removeEventListener: vi.fn(), destroy: vi.fn() } as unknown as GPUDevice,
        compressedFormat: null,
        useSubgroups: false,
        hasSubgroupId: false,
        timestampSupported: false,
      }),
      createRenderer: async () => mockRenderer,
      requestFrame: (cb) => {
        rafQueue.push(cb);
        return rafQueue.length;
      },
    });

    const ecsPort = { onmessage: null as ((ev: any) => void) | null, postMessage: vi.fn() };
    await runtime.onMessage({ type: 'prepare' });
    await runtime.onMessage({
      type: 'attach-canvas',
      canvas: { width: 800, height: 600 } as unknown as OffscreenCanvas,
      width: 800,
      height: 600,
      ecsPort: ecsPort as unknown as MessagePort,
      cameraSyncSab: ring.buffer,
    });

    const vp1 = new Float32Array(16); vp1[0] = 1.25;
    const vp2 = new Float32Array(16); vp2[0] = 2.5;
    ring.write(1, vp1);
    ring.write(2, vp2);

    // Deliver ECS tickSeq=1: Render Worker must correlate camera vp1 (not newer vp2)
    ecsPort.onmessage?.({
      data: {
        renderState: {
          kind: 'full', entityCount: 1, tickSeq: 1,
          transforms: new Float32Array(16).buffer,
          bounds: new Float32Array(4).buffer,
          renderMeta: new Uint32Array(2).buffer,
          texIndices: new Uint32Array(1).buffer,
          primParams: new Float32Array(8).buffer,
          entityIds: new Uint32Array([1]).buffer,
          listenerX: 0, listenerY: 0, listenerZ: 0,
          ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
          transparentCount: 0, entityIdsGeneration: 1,
        },
      },
    });
    rafQueue.shift()?.(16);
    expect(camSeen[0]).toBe(1.25);

    // Deliver ECS tickSeq=2: correlates vp2
    ecsPort.onmessage?.({
      data: {
        renderState: {
          kind: 'unchanged', entityCount: 1, tickSeq: 2,
          listenerX: 0, listenerY: 0, listenerZ: 0,
          ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
          transparentCount: 0, entityIdsGeneration: 1,
        },
      },
    });
    rafQueue.shift()?.(32);
    expect(camSeen[1]).toBe(2.5);
  });

  it('C2.1: renders only when dirty in on-demand mode and resumes auto-RAF when switched to continuous', async () => {
    const rafQueue: FrameRequestCallback[] = [];
    const renderSpy = vi.fn();
    const mockRenderer = {
      render: renderSpy,
      resize: vi.fn(),
      setLightingQuality: vi.fn(),
      setPostProcessing: vi.fn(),
      particleSystem: { update: vi.fn(), forgetEntity: vi.fn(), destroy: vi.fn() },
      textureManager: { getTierUtilization: () => [], getLayerCount: () => 1, getAllocatedLayers: () => 1, getOverflowLayerCount: () => 0, getOverflowAllocatedLayers: () => 0, compressedFormat: null },
      device: { addEventListener: vi.fn(), removeEventListener: vi.fn(), destroy: vi.fn() },
      destroy: vi.fn(),
    } as unknown as Renderer;

    const runtime = createRenderWorkerRuntime({
      post: vi.fn(),
      acquireDevice: async () => ({
        adapter: {} as GPUAdapter,
        device: mockRenderer.device as unknown as GPUDevice,
        compressedFormat: null,
        useSubgroups: false,
        hasSubgroupId: false,
        timestampSupported: false,
      }),
      createRenderer: async () => mockRenderer,
      requestFrame: (cb) => {
        rafQueue.push(cb);
        return rafQueue.length;
      },
      cancelFrame: () => {},
    });

    const ecsPort = { onmessage: null as ((ev: any) => void) | null, postMessage: vi.fn() };
    await runtime.onMessage({ type: 'set-render-mode', mode: 'on-demand' });
    await runtime.onMessage({ type: 'prepare' });
    await runtime.onMessage({
      type: 'attach-canvas',
      canvas: { width: 400, height: 300 } as unknown as OffscreenCanvas,
      width: 400,
      height: 300,
      ecsPort: ecsPort as unknown as MessagePort,
    });

    // Initial RAF scheduled once; running it does NOT auto-rearm RAF
    expect(rafQueue).toHaveLength(1);
    rafQueue.shift()?.(16);
    expect(rafQueue).toHaveLength(0);

    // request-render schedules 1 coalesced RAF
    await runtime.onMessage({ type: 'request-render' });
    await runtime.onMessage({ type: 'request-render' });
    expect(rafQueue).toHaveLength(1);
    rafQueue.shift()?.(32);
    expect(rafQueue).toHaveLength(0);

    // ECS frame triggers 1 RAF
    ecsPort.onmessage?.({
      data: {
        renderState: {
          kind: 'full', entityCount: 1, tickSeq: 1,
          transforms: new Float32Array(16).buffer,
          bounds: new Float32Array(4).buffer,
          renderMeta: new Uint32Array(2).buffer,
          texIndices: new Uint32Array(1).buffer,
          primParams: new Float32Array(8).buffer,
          entityIds: new Uint32Array([1]).buffer,
          listenerX: 0, listenerY: 0, listenerZ: 0,
          ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
          transparentCount: 0, entityIdsGeneration: 1,
        },
      },
    });
    expect(rafQueue).toHaveLength(1);
    rafQueue.shift()?.(48);
    expect(renderSpy).toHaveBeenCalledTimes(1);
    expect(rafQueue).toHaveLength(0);

    // Switching back to continuous rearms RAF immediately
    await runtime.onMessage({ type: 'set-render-mode', mode: 'continuous' });
    expect(rafQueue).toHaveLength(1);
  });

  it('C3.3: creates and updates dynamic textures inside RenderWorkerRuntime with gpuTextureBytes snapshots', async () => {
    const posted: RenderWorkerOutMessage[] = [];
    const createDynamicTexture = vi.fn(() => 0x0004_0001 as any);
    const updateTexture = vi.fn();
    const mockRenderer = {
      device: {} as unknown as GPUDevice,
      textureManager: {
        compressedFormat: null,
        getLayerCount: () => 0,
        getAllocatedLayers: () => 0,
        getOverflowLayerCount: () => 0,
        getOverflowAllocatedLayers: () => 0,
        getTierUtilization: () => [0, 0, 0, 0],
        getGpuTextureBytes: () => 8192,
        createDynamicTexture,
        updateTexture,
        getTextureInfo: () => ({
          width: 64, height: 32, tier: 4, layer: 1, overflow: false,
          nearest: false, generation: 0, uvRect: [0, 0, 1, 1], mipCount: 1,
        }),
      },
      render: vi.fn(),
      destroy: vi.fn(),
    } as any;

    const runtime = createRenderWorkerRuntime({
      createRenderer: vi.fn(async () => mockRenderer),
      acquireDevice: vi.fn(),
      post: (msg) => { posted.push(msg); },
      requestFrame: () => 1,
      cancelFrame: () => {},
    });

    await runtime.onMessage({
      type: 'attach-canvas',
      canvas: { width: 100, height: 100 } as unknown as OffscreenCanvas,
      width: 100,
      height: 100,
      ecsPort: { onmessage: null, postMessage: vi.fn() } as unknown as MessagePort,
    });

    await runtime.onMessage({
      type: 'create-dynamic-texture',
      requestId: 77,
      width: 64,
      height: 32,
      opts: { colorSpace: 'linear' },
    });
    expect(createDynamicTexture).toHaveBeenCalledWith(64, 32, { colorSpace: 'linear' });
    const res = posted.find((m) => m.type === 'texture-result' && m.requestId === 77) as any;
    expect(res?.ok).toBe(true);
    expect(res?.handle).toBe(0x0004_0001);

    const buf = new Uint8Array([10, 20, 30, 40]).buffer;
    await runtime.onMessage({
      type: 'update-texture',
      handle: 0x0004_0001 as any,
      data: buf,
      region: { x: 1, y: 2, width: 1, height: 1 },
    });
    expect(updateTexture).toHaveBeenCalledTimes(1);
    expect(updateTexture.mock.calls[0][1]).toBeInstanceOf(Uint8Array);
    expect(updateTexture.mock.calls[0][2]).toEqual({ x: 1, y: 2, width: 1, height: 1 });
  });

  it('detaches builtin worker passes by pass.name rather than alias when remounting or unregistering', async () => {
    const activePasses = new Map<string, { destroy: () => void }>();
    const addPass = vi.fn((pass: { name: string; destroy: () => void }) => {
      if (activePasses.has(pass.name)) {
        throw new Error(`RenderPass '${pass.name}' already registered`);
      }
      activePasses.set(pass.name, pass);
    });
    const removePass = vi.fn((name: string) => activePasses.delete(name));

    const runtime = createRenderWorkerRuntime({
      createRenderer: vi.fn(async () => ({
        device: { addEventListener: vi.fn(), removeEventListener: vi.fn() },
        textureManager: { compressedFormat: null, getLayerCount: () => 0, getAllocatedLayers: () => 0, getOverflowLayerCount: () => 0, getOverflowAllocatedLayers: () => 0, getTierUtilization: () => [0, 0, 0, 0] },
        addPass,
        removePass,
        render: vi.fn(),
        destroy: vi.fn(),
      }) as any),
      acquireDevice: vi.fn(),
      post: vi.fn(),
      requestFrame: () => 1,
      cancelFrame: () => {},
    });

    await runtime.onMessage({
      type: 'attach-canvas',
      canvas: { width: 100, height: 100 } as unknown as OffscreenCanvas,
      width: 100,
      height: 100,
      ecsPort: { onmessage: null, postMessage: vi.fn() } as unknown as MessagePort,
    });

    await runtime.onMessage({
      type: 'register-worker-pass',
      name: 'custom-alias',
      moduleUrl: 'hyperion:bounds-visualizer',
      params: { enabled: false, maxItems: 64 },
    });
    expect(addPass).toHaveBeenCalledTimes(1);

    await runtime.onMessage({
      type: 'update-worker-pass',
      name: 'custom-alias',
      params: { enabled: false, maxItems: 32 },
    });
    expect(removePass).toHaveBeenCalledWith('bounds-visualizer');
    expect(addPass).toHaveBeenCalledTimes(2);

    await runtime.onMessage({ type: 'unregister-worker-pass', name: 'custom-alias' });
    expect(removePass).toHaveBeenCalledTimes(2);
    expect(activePasses.size).toBe(0);
  });

  it('replays pending create-mesh/update-mesh/destroy-mesh across attach-canvas (C5.1)', async () => {
    const createMesh = vi.fn();
    const updateMesh = vi.fn();
    const destroyMesh = vi.fn();
    const fakeRenderer = {
      render: vi.fn(),
      setLightingQuality: vi.fn(),
      setPostProcessing: vi.fn(),
      setEntityRenderState: vi.fn(),
      createMesh,
      updateMesh,
      destroyMesh,
      destroy: vi.fn(),
    } as unknown as Renderer;

    const runtime = createRenderWorkerRuntime({
      post: vi.fn(),
      acquireDevice: async () => makeFakeDevice('mesh-test'),
      createRenderer: async () => fakeRenderer,
      requestFrame: () => 1,
      cancelFrame: () => {},
    });

    const v1 = new Float32Array(3 * 8).buffer;
    const i1 = new Uint16Array([0, 1, 2]).buffer;
    await runtime.onMessage({ type: 'create-mesh', handle: 7, vertices: v1, indices: i1, indexFormat: 'uint16' });
    await runtime.onMessage({
      type: 'attach-canvas',
      canvas: { width: 100, height: 100 } as unknown as OffscreenCanvas,
      width: 100,
      height: 100,
      ecsPort: { onmessage: null, postMessage: vi.fn() } as unknown as MessagePort,
    });
    expect(createMesh).toHaveBeenCalledTimes(1);
    expect(createMesh.mock.calls[0][1]).toBe(7);

    const v2 = new Float32Array(4 * 8).buffer;
    const i2 = new Uint32Array([0, 1, 2, 2, 3, 0]).buffer;
    await runtime.onMessage({ type: 'update-mesh', handle: 7, vertices: v2, indices: i2, indexFormat: 'uint32' });
    expect(updateMesh).toHaveBeenCalledTimes(1);
    expect(updateMesh.mock.calls[0][0]).toBe(7);
    expect(updateMesh.mock.calls[0][1].indices).toBeInstanceOf(Uint32Array);

    await runtime.onMessage({ type: 'destroy-mesh', handle: 7 });
    expect(destroyMesh).toHaveBeenCalledWith(7);
  });
});
