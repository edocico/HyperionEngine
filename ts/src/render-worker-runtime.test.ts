import { describe, it, expect, vi } from 'vitest';
import type { LightingQuality } from './lighting-api';
import type { AcquiredWebGpuDevice, Renderer } from './renderer';
import {
  createRenderWorkerRuntime,
  type RenderWorkerOutMessage,
} from './render-worker-runtime';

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
    onmessage: null as ((ev: { data: { renderState?: unknown } }) => void) | null,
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
});
