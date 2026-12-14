import { Camera } from './camera';
import type { LightingQuality } from './lighting-api';
import type { PostProcessingOptions } from './types';
import type { AcquiredWebGpuDevice, Renderer } from './renderer';
import { RenderStateShadow } from './render-state-shadow';
import { collectRecyclableWorkerBuffers, type WorkerRenderState } from './worker-render-state';

export type RenderWorkerInMessage =
  | { readonly type: 'prepare' }
  | {
      readonly type: 'attach-canvas';
      readonly canvas: OffscreenCanvas;
      readonly width: number;
      readonly height: number;
      readonly ecsPort: MessagePort;
      readonly scatterThreshold?: number;
      readonly maxEntities?: number;
    }
  | {
      readonly type: 'lighting-quality';
      readonly quality: LightingQuality;
    }
  | {
      readonly type: 'post-processing';
      readonly options: PostProcessingOptions;
    }
  | {
      readonly type: 'resize';
      readonly width: number;
      readonly height: number;
    };

export type RenderWorkerOutMessage =
  | { readonly type: 'prepared' }
  | { readonly type: 'ready'; readonly gpuBufferBytes?: number }
  | { readonly type: 'gpu-stats'; readonly gpuBufferBytes: number }
  | { readonly type: 'error'; readonly error: string }
  | { readonly type: 'device-lost'; readonly reason: string };

export interface RenderWorkerRuntimeDeps {
  readonly post: (msg: RenderWorkerOutMessage) => void;
  readonly acquireDevice: () => Promise<AcquiredWebGpuDevice>;
  readonly createRenderer: (
    canvas: OffscreenCanvas,
    onDeviceLost?: (reason: string) => void,
    scatterThreshold?: number,
    preAcquired?: AcquiredWebGpuDevice,
    maxEntities?: number,
  ) => Promise<Renderer>;
  readonly requestFrame?: (cb: FrameRequestCallback) => number;
}

function clampExtent(n: number): number {
  return Number.isFinite(n) ? Math.max(1, Math.floor(n)) : 1;
}

function updateOrtho(camera: Camera, width: number, height: number): void {
  const aspect = width > 0 && height > 0 ? width / height : 1;
  camera.setOrthographic(20 * aspect, 20, -1, 1000);
}

/**
 * Pure message & RAF loop runtime backing `render-worker.ts` and headless tests.
 */
export function createRenderWorkerRuntime(deps: RenderWorkerRuntimeDeps): {
  onMessage(msg: RenderWorkerInMessage): Promise<void>;
} {
  const scheduleFrame = deps.requestFrame ?? ((cb) => requestAnimationFrame(cb));
  const camera = new Camera();
  let preAcquired: AcquiredWebGpuDevice | undefined;
  let renderer: Renderer | null = null;
  let offscreenCanvas: OffscreenCanvas | null = null;
  const shadow = new RenderStateShadow();
  let pendingQuality: LightingQuality | null = null;
  let pendingPostProcessing: PostProcessingOptions | null = null;
  let pendingResize: { width: number; height: number } | null = null;
  let deviceLost = false;
  let loopStarted = false;
  let lastReportedGpuBytes = -1;
  let queue: Promise<void> = Promise.resolve();

  function reportGpuBytesIfChanged(): void {
    if (!renderer || typeof renderer.gpuBufferBytes !== 'number') return;
    const bytes = renderer.gpuBufferBytes;
    if (bytes !== lastReportedGpuBytes) {
      lastReportedGpuBytes = bytes;
      deps.post({ type: 'gpu-stats', gpuBufferBytes: bytes });
    }
  }

  function renderFrame(): void {
    if (deviceLost) return;
    if (renderer && shadow.hasReceivedFrame) {
      renderer.render(shadow.toGPURenderState(), camera);
      reportGpuBytesIfChanged();
    }
    scheduleFrame(renderFrame);
  }

  const handleMessage = async (msg: RenderWorkerInMessage): Promise<void> => {
    switch (msg.type) {
      case 'prepare': {
        try {
          preAcquired = await deps.acquireDevice();
          deps.post({ type: 'prepared' });
        } catch (e) {
          preAcquired = undefined;
          deps.post({ type: 'error', error: String(e) });
        }
        break;
      }

      case 'attach-canvas': {
        const acquired = preAcquired;
        preAcquired = undefined;
        try {
          offscreenCanvas = msg.canvas;
          const width = clampExtent(pendingResize?.width ?? msg.width);
          const height = clampExtent(pendingResize?.height ?? msg.height);
          offscreenCanvas.width = width;
          offscreenCanvas.height = height;

          const onLost = (reason: string) => {
            if (deviceLost) return;
            deviceLost = true;
            deps.post({ type: 'device-lost', reason });
          };
          renderer = msg.maxEntities !== undefined
            ? await deps.createRenderer(offscreenCanvas, onLost, msg.scatterThreshold, acquired, msg.maxEntities)
            : await deps.createRenderer(offscreenCanvas, onLost, msg.scatterThreshold, acquired);
          if (pendingQuality) {
            renderer.setLightingQuality(pendingQuality);
          }
          if (pendingPostProcessing) {
            renderer.setPostProcessing(pendingPostProcessing);
          }

          const finalWidth = pendingResize?.width ?? width;
          const finalHeight = pendingResize?.height ?? height;
          updateOrtho(camera, finalWidth, finalHeight);

          msg.ecsPort.onmessage = (e: MessageEvent) => {
            if (e.data && 'renderState' in e.data && e.data.renderState) {
              const rs = e.data.renderState as WorkerRenderState;
              shadow.applyWorkerState(rs);
              const recyclable = collectRecyclableWorkerBuffers(rs);
              if (recyclable.length > 0 && typeof msg.ecsPort.postMessage === 'function') {
                msg.ecsPort.postMessage({ type: 'recycle', buffers: recyclable }, recyclable);
              }
            }
          };

          if (!loopStarted) {
            loopStarted = true;
            scheduleFrame(renderFrame);
          }
          if (typeof renderer.gpuBufferBytes === 'number') {
            lastReportedGpuBytes = renderer.gpuBufferBytes;
            deps.post({ type: 'ready', gpuBufferBytes: renderer.gpuBufferBytes });
          } else {
            deps.post({ type: 'ready' });
          }
        } catch (e) {
          try { acquired?.device.destroy(); } catch {}
          deps.post({ type: 'error', error: String(e) });
        }
        break;
      }

      case 'lighting-quality': {
        pendingQuality = msg.quality;
        renderer?.setLightingQuality(pendingQuality);
        break;
      }

      case 'post-processing': {
        pendingPostProcessing = msg.options;
        renderer?.setPostProcessing(pendingPostProcessing);
        break;
      }

      case 'resize': {
        const w = clampExtent(msg.width);
        const h = clampExtent(msg.height);
        pendingResize = { width: w, height: h };
        if (offscreenCanvas) {
          offscreenCanvas.width = w;
          offscreenCanvas.height = h;
        }
        updateOrtho(camera, msg.width, msg.height);
        break;
      }
    }
  };

  return {
    onMessage(msg: RenderWorkerInMessage): Promise<void> {
      if (msg.type === 'lighting-quality' || msg.type === 'post-processing' || msg.type === 'resize') {
        return handleMessage(msg);
      }
      const next = queue.then(() => handleMessage(msg));
      queue = next.catch(() => {});
      return next;
    },
  };
}
