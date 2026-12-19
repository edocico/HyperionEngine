import { Camera } from './camera';
import { CameraSyncRing } from './camera-sync-ring';
import { BoundsVisualizerPass } from './debug/bounds-visualizer';
import { ImmediateState } from './immediate-state';
import type { LightingQuality } from './lighting-api';
import { DEFAULT_PARTICLE_CONFIG, type ParticleHandle } from './particle-types';
import { RenderStateShadow } from './render-state-shadow';
import { EntityRenderState } from './render/entity-render-state';
import { DebugLinePass } from './render/passes/debug-line-pass';
import type { RenderPass } from './render/render-pass';
import type { BloomConfig } from './render/passes/bloom-pass';
import type { MaterialDescriptor } from './render/material-registry';
import type { AcquiredWebGpuDevice, Renderer } from './renderer';
import {
  collectDebugProbeTransferables,
  type RemoteTextureStateSnapshot,
  type RenderOutlineOptions,
  type RenderWorkerInMessage,
  type RenderWorkerOutMessage,
  type SerializedMaterialDescriptor,
  type TiledTextureBitmapData,
} from './render-worker-protocol';
import { HEARTBEAT_W2_OFFSET } from './ring-buffer';
import { snapshotTextureState, takeFetchedErrorBytes } from './texture-manager';
import type {
  CanvasAlphaMode,
  LoadTextureOptions,
  PostProcessingOptions,
  RenderMode,
  RenderTargetHandle,
  TextureHandle,
  TextureInfo,
  TextureRegion,
} from './types';
import { collectRecyclableWorkerBuffers, type WorkerRenderState } from './worker-render-state';

export type { RenderWorkerInMessage, RenderWorkerOutMessage };

export interface RenderWorkerRuntimeDeps {
  readonly post: (msg: RenderWorkerOutMessage, transfer?: Transferable[]) => void;
  readonly acquireDevice: (powerPreference?: GPUPowerPreference) => Promise<AcquiredWebGpuDevice>;
  readonly createRenderer: (
    canvas: OffscreenCanvas,
    onDeviceLost?: (reason: string) => void,
    scatterThreshold?: number,
    preAcquired?: AcquiredWebGpuDevice,
    maxEntities?: number,
    powerPreference?: GPUPowerPreference,
    alphaMode?: CanvasAlphaMode,
    clearColor?: readonly [number, number, number, number],
    msaa?: 1 | 4,
  ) => Promise<Renderer>;
  readonly requestFrame?: (cb: FrameRequestCallback) => number;
  readonly cancelFrame?: (id: number) => void;
}

function clampExtent(n: number): number {
  return Number.isFinite(n) ? Math.max(1, Math.floor(n)) : 1;
}

function updateOrtho(camera: Camera, width: number, height: number): void {
  const aspect = width > 0 && height > 0 ? width / height : 1;
  camera.setOrthographic(20 * aspect, 20, -1, 1000);
}

const KTX2_URL_RE = /\.ktx2(?:[?#]|$)/i;
const BITMAP_FALLBACK_RE = /^(?!.*\b(?:ktx2|basis|vkformat))[\s\S]*(?:createImageBitmap|ImageBitmap|decode|not defined|not supported)/i;

function closeIncomingBitmap(bitmap: ImageBitmap | undefined): void {
  if (!bitmap) return;
  try { bitmap.close(); } catch {}
}

function closeIncomingTiledBitmaps(tiledBitmaps: TiledTextureBitmapData | undefined): void {
  if (!tiledBitmaps) return;
  for (const tile of tiledBitmaps.tiles) {
    closeIncomingBitmap(tile.bitmap);
  }
}

/**
 * Pure message & RAF loop runtime backing `render-worker.ts` and headless tests.
 */
export function createRenderWorkerRuntime(deps: RenderWorkerRuntimeDeps): {
  onMessage(msg: RenderWorkerInMessage): Promise<void>;
} {
  const scheduleFrame = deps.requestFrame ?? ((cb) => requestAnimationFrame(cb));
  const cancelScheduledFrame: (id: number) => void =
    deps.cancelFrame
    ?? (deps.requestFrame
      ? () => {}
      : (id) => {
          if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id);
        });
  const fallbackCamera = new Camera();
  const remoteCamera = { viewProjection: new Float32Array(16) };
  let hasRemoteCamera = false;
  let cameraSyncRing: CameraSyncRing | null = null;
  let latestTickSeq = -1;

  let preAcquired: AcquiredWebGpuDevice | undefined;
  let renderer: Renderer | null = null;
  let offscreenCanvas: OffscreenCanvas | null = null;
  let heartbeatHeader: Int32Array | null = null;
  const shadow = new RenderStateShadow();
  const immediateState = new ImmediateState();
  const entityRenderState = new EntityRenderState();

  // Pending state arriving before `attach-canvas` finishes.
  let pendingQuality: LightingQuality | null = null;
  let pendingPostProcessing: PostProcessingOptions | null = null;
  let pendingResize: { width: number; height: number } | null = null;
  let pendingBloom: { enabled: boolean; config?: BloomConfig } | null = null;
  let pendingOutlines: { enabled: boolean; options?: RenderOutlineOptions } | null = null;
  const pendingSelectionOps: Array<{ op: 'select' | 'deselect' | 'clear'; entityId?: number; styleIndex?: number }> = [];
  let pendingMsaa: (1 | 4) | null = null;
  const pendingParticles = new Map<number, { config: typeof DEFAULT_PARTICLE_CONFIG & Record<string, any>; entityId?: number }>();
  const remoteToLocalParticles = new Map<number, ParticleHandle>();
  let pendingGpuProfiling: boolean | null = null;
  let pendingClearColor: readonly [number, number, number, number] | null = null;
  let pendingViewports: ReadonlyArray<{ x: number; y: number; width: number; height: number; viewProjection?: Float32Array }> | null | undefined;
  const remoteRenderTargets = new Map<number, RenderTargetHandle>();
  const pendingMaterials = new Map<number, SerializedMaterialDescriptor>();
  const pendingPrimitiveTypes = new Map<number, string>();
  const pendingPostProcesses = new Map<string, { wgslSource: string; uniforms?: readonly number[] }>();
  const pendingMeshes = new Map<number, { vertices: ArrayBuffer; indices: ArrayBuffer; indexFormat: 'uint16' | 'uint32' }>();
  const liveUrlTextures = new Map<number, { url: string; tierOrOpts?: number | LoadTextureOptions }>();
  const liveDynamicTextures = new Map<number, {
    width: number;
    height: number;
    opts?: LoadTextureOptions;
    lastData?: Uint8Array;
    lastRegion?: TextureRegion;
  }>();
  const liveParticles = new Map<number, {
    config: typeof DEFAULT_PARTICLE_CONFIG & Record<string, any>;
    entityId?: number;
    paused: boolean;
    stopped: boolean;
  }>();
  const liveSelection = new Map<number, number>();
  const liveShaderRecompiles = new Map<string, string>();
  let savedPowerPreference: GPUPowerPreference | undefined;
  let savedScatterThreshold: number | undefined;
  let savedMaxEntities: number | undefined;
  let savedAlphaMode: CanvasAlphaMode | undefined;
  let savedClearColor: readonly [number, number, number, number] | undefined;
  let savedMsaa: (1 | 4) | undefined;

  interface WorkerPassEntry {
    readonly name: string;
    readonly moduleUrl: string;
    params: Record<string, unknown>;
    pass: RenderPass | null;
    update?: (params: Record<string, unknown>) => void;
    onBeforeRender?: (state: ReturnType<RenderStateShadow['toGPURenderState']>) => void;
    destroy?: () => void;
  }
  const workerPasses = new Map<string, WorkerPassEntry>();

  let gpuProfilingActive = false;
  let lastReportedSampleCount = -1;
  let lastFrameTimeMs: number | null = null;
  let deviceLost = false;
  let paused = false;
  let renderMode: RenderMode = 'continuous';
  let shutDown = false;
  let loopStarted = false;
  let pendingRafId: number | null = null;
  let rafToken = 0;
  let activeEcsPort: MessagePort | null = null;
  let lastReportedGpuBytes = -1;
  let lastReportedDrawCalls = -1;
  let uncapturedHandler: ((ev: Event) => void) | null = null;
  let lastEmittedTextureStateSeq = 0;
  let lastClientSeq = 0;
  const inFlightProbes = new Map<string, (reason: string) => void>();
  let queue: Promise<void> = Promise.resolve();

  function stopLoop(): void {
    rafToken++;
    if (pendingRafId !== null) {
      cancelScheduledFrame(pendingRafId);
      pendingRafId = null;
    }
  }

  function scheduleNextFrame(): void {
    if (deviceLost || paused || shutDown || pendingRafId !== null) return;
    const token = ++rafToken;
    pendingRafId = scheduleFrame((now) => {
      if (token !== rafToken) return;
      pendingRafId = null;
      renderFrame(now);
    });
  }

  function activeCamera(): { viewProjection: Float32Array } {
    if (cameraSyncRing) {
      if (latestTickSeq >= 0 && cameraSyncRing.readForSeq(latestTickSeq, remoteCamera.viewProjection)) {
        return remoteCamera;
      }
      if (cameraSyncRing.readLatest(remoteCamera.viewProjection) >= 0) {
        return remoteCamera;
      }
    }
    return hasRemoteCamera ? remoteCamera : fallbackCamera;
  }

  function buildTextureSnapshot(tm: NonNullable<Renderer['textureManager']>): RemoteTextureStateSnapshot {
    const snap = snapshotTextureState(tm);
    const stateSeq = Math.max(snap.stateSeq ?? 0, lastEmittedTextureStateSeq + 1);
    lastEmittedTextureStateSeq = stateSeq;
    return {
      ...snap,
      stateSeq,
      ackSeq: lastClientSeq,
    };
  }

  function emitTextureState(): void {
    if (!renderer?.textureManager) return;
    deps.post({
      type: 'texture-state',
      ...buildTextureSnapshot(renderer.textureManager),
    });
  }

  function reportGpuBytesIfChanged(): void {
    if (!renderer || typeof renderer.gpuBufferBytes !== 'number') return;
    const bytes = renderer.gpuBufferBytes;
    const drawCalls = typeof renderer.lastDrawCalls === 'number' ? renderer.lastDrawCalls : undefined;
    const drawsChanged = drawCalls !== undefined && drawCalls !== lastReportedDrawCalls;
    if (bytes !== lastReportedGpuBytes || drawsChanged) {
      lastReportedGpuBytes = bytes;
      if (drawCalls !== undefined) lastReportedDrawCalls = drawCalls;
      deps.post({
        type: 'gpu-stats',
        gpuBufferBytes: bytes,
        ...(drawCalls !== undefined ? { drawCalls } : {}),
      });
    }
  }

  function reportGpuTimingsIfUpdated(): void {
    if (!gpuProfilingActive || !renderer || typeof renderer.getGpuTimings !== 'function') return;
    const timings = renderer.getGpuTimings();
    const frameTiming = renderer.getGpuFrameTiming?.() ?? null;
    const sampleCount = frameTiming?.sampleCount ?? timings[0]?.sampleCount ?? 0;
    if (sampleCount > 0 && sampleCount !== lastReportedSampleCount) {
      lastReportedSampleCount = sampleCount;
      deps.post({ type: 'gpu-timings', timings, frameTiming });
    }
  }

  function detachWorkerPass(entry: WorkerPassEntry): void {
    if (entry.pass) {
      if (typeof renderer?.removePass === 'function') {
        renderer.removePass(entry.pass.name);
      }
      try { entry.destroy?.(); } catch {}
      try { entry.pass.destroy(); } catch {}
      entry.pass = null;
    }
  }

  function buildBuiltinWorkerPass(
    moduleUrl: string,
    params: Record<string, unknown>,
  ): {
    pass: RenderPass;
    update: (next: Record<string, unknown>) => void;
    onBeforeRender?: (state: ReturnType<RenderStateShadow['toGPURenderState']>) => void;
  } | null {
    if (moduleUrl === 'hyperion:bounds-visualizer') {
      const maxItems = typeof params.maxItems === 'number' ? params.maxItems : 1000;
      const enabled = params.enabled !== false;
      const pass = new BoundsVisualizerPass(maxItems);
      pass.setEnabled(enabled);
      let curMax = maxItems;
      let curEnabled = enabled;
      return {
        pass,
        update(next) {
          if (typeof next.maxItems === 'number' && next.maxItems !== curMax) {
            curMax = next.maxItems;
            // Signal recreate by caller via maxItems check if needed; update enabled cleanly:
          }
          if (typeof next.enabled === 'boolean') {
            curEnabled = next.enabled;
            pass.setEnabled(curEnabled);
          }
        },
        onBeforeRender(state) {
          if (curEnabled) {
            pass.generateFromBounds(state.bounds, state.entityCount, state.renderMeta);
          }
        },
      };
    }
    if (moduleUrl === 'hyperion:physics-debug') {
      const maxItems = typeof params.maxItems === 'number' ? params.maxItems : 8192;
      const enabled = Boolean(params.enabled);
      const pass = new DebugLinePass(maxItems);
      pass.setEnabled(enabled);
      return {
        pass,
        update(next) {
          if (typeof next.enabled === 'boolean') {
            pass.setEnabled(next.enabled);
          }
        },
      };
    }
    return null;
  }

  async function mountWorkerPass(entry: WorkerPassEntry): Promise<void> {
    if (!renderer || shutDown) return;
    detachWorkerPass(entry);
    const builtin = buildBuiltinWorkerPass(entry.moduleUrl, entry.params);
    if (builtin) {
      entry.pass = builtin.pass;
      entry.update = builtin.update;
      entry.onBeforeRender = builtin.onBeforeRender;
      renderer.addPass?.(entry.pass);
      return;
    }
    try {
      const mod = await import(/* @vite-ignore */ entry.moduleUrl) as {
        createPass?: (params?: Record<string, unknown>) =>
          | RenderPass
          | {
              pass: RenderPass;
              update?: (params: Record<string, unknown>) => void;
              onBeforeRender?: (state: unknown) => void;
              destroy?: () => void;
            };
      };
      if (shutDown || !renderer || workerPasses.get(entry.name) !== entry) return;
      if (typeof mod.createPass !== 'function') {
        throw new Error(`WorkerRenderPass module '${entry.moduleUrl}' must export createPass(params)`);
      }
      const created = mod.createPass(entry.params);
      if ('pass' in created) {
        entry.pass = created.pass;
        entry.update = created.update;
        entry.onBeforeRender = created.onBeforeRender as WorkerPassEntry['onBeforeRender'];
        entry.destroy = created.destroy;
      } else {
        entry.pass = created;
      }
      if (entry.pass) renderer.addPass?.(entry.pass);
    } catch (err) {
      deps.post({
        type: 'gpu-uncaptured-error',
        message: `[Hyperion] Worker pass '${entry.name}' failed to load: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  function drawFrame(dt: number): void {
    if (!renderer || !shadow.hasReceivedFrame) return;
    const state = shadow.toGPURenderState();
    immediateState.pruneExpired(state.tickCount);
    for (const entry of workerPasses.values()) {
      if (entry.pass && entry.onBeforeRender) {
        entry.onBeforeRender(state);
      }
    }
    let patchedImmediate = false;
    if (state.entityIds && immediateState.count > 0) {
      patchedImmediate = immediateState.patchAndCapture(
        state.transforms,
        state.bounds,
        state.entityIds,
        state.entityCount,
        state.entityIdsGeneration,
      );
    }
    const extraSlots = immediateState.collectExtraScatterSlots();
    if (extraSlots.length > 0) {
      renderer.render(state, activeCamera(), dt, false, extraSlots);
    } else {
      renderer.render(state, activeCamera(), dt, false);
    }
    if (patchedImmediate) {
      immediateState.restore(state.transforms, state.bounds);
    }
    reportGpuBytesIfChanged();
    reportGpuTimingsIfUpdated();
  }

  function renderFrame(now = 0): void {
    if (deviceLost || paused || shutDown) return;
    if (heartbeatHeader) {
      Atomics.add(heartbeatHeader, HEARTBEAT_W2_OFFSET, 1);
    }
    const rawDt = lastFrameTimeMs === null ? 1 / 60 : (now - lastFrameTimeMs) / 1000;
    lastFrameTimeMs = now;
    const dt = Number.isFinite(rawDt) ? Math.min(0.1, Math.max(0, rawDt)) : 1 / 60;

    drawFrame(dt);
    if (renderMode === 'continuous') {
      scheduleNextFrame();
    }
  }

  function applySelectionOp(op: 'select' | 'deselect' | 'clear', entityId?: number, styleIndex?: number): void {
    if (op === 'select' && entityId !== undefined) {
      liveSelection.set(entityId, styleIndex ?? 1);
    } else if (op === 'deselect' && entityId !== undefined) {
      liveSelection.delete(entityId);
    } else if (op === 'clear') {
      liveSelection.clear();
    }
    if (!renderer?.selectionManager) {
      pendingSelectionOps.push({ op, entityId, ...(styleIndex !== undefined ? { styleIndex } : {}) });
      return;
    }
    if (op === 'select' && entityId !== undefined) {
      if (styleIndex !== undefined) renderer.selectionManager.select(entityId, styleIndex);
      else renderer.selectionManager.select(entityId);
    }
    else if (op === 'deselect' && entityId !== undefined) renderer.selectionManager.deselect(entityId);
    else if (op === 'clear') renderer.selectionManager.clear();
  }

  function postBitmapFallbackError(
    type: 'texture-result' | 'tiled-texture-result',
    requestId: number,
    err: unknown,
    alreadyHadBitmaps: boolean,
  ): void {
    const message = err instanceof Error ? err.message : String(err);
    const retry = !alreadyHadBitmaps && BITMAP_FALLBACK_RE.test(message);
    const bytes = retry ? takeFetchedErrorBytes(err) : undefined;
    const outMsg: RenderWorkerOutMessage = {
      type,
      requestId,
      ok: false,
      error: message,
      ...(retry ? { retryWithMainThreadBitmap: true, ...(bytes ? { bytes } : {}) } : {}),
    };
    if (bytes) deps.post(outMsg, [bytes]);
    else deps.post(outMsg);
  }

  async function handleLoadTexture(msg: Extract<RenderWorkerInMessage, { type: 'load-texture' }>): Promise<void> {
    if (!renderer && !shutDown) await queue.catch(() => {});
    if (shutDown || deviceLost || !renderer?.textureManager) {
      closeIncomingBitmap(msg.bitmap);
      deps.post({
        type: 'texture-result',
        requestId: msg.requestId,
        ok: false,
        error: shutDown ? 'Renderer shut down' : (deviceLost ? 'Device lost' : 'Renderer unavailable'),
      });
      return;
    }

    if (!msg.bitmap && typeof createImageBitmap !== 'function' && !KTX2_URL_RE.test(msg.url)) {
      deps.post({
        type: 'texture-result',
        requestId: msg.requestId,
        ok: false,
        error: 'createImageBitmap is unavailable in worker',
        retryWithMainThreadBitmap: true,
      });
      return;
    }

    try {
      const tm = renderer.textureManager;
      let handle: TextureHandle;
      if (msg.bitmap) {
        if (
          msg.origWidth !== undefined
          && msg.origHeight !== undefined
          && typeof tm.loadTextureFromPreSizedBitmap === 'function'
        ) {
          handle = await tm.loadTextureFromPreSizedBitmap(
            msg.url,
            msg.bitmap,
            msg.tierOrOpts,
            msg.origWidth,
            msg.origHeight,
          );
        } else {
          handle = await tm.loadTextureFromBitmap(msg.url, msg.bitmap, msg.tierOrOpts);
        }
      } else {
        handle = await tm.loadTexture(msg.url, msg.tierOrOpts);
      }
      const info = tm.getTextureInfo(handle);
      liveUrlTextures.set(Number(handle) >>> 0, {
        url: msg.url,
        ...(msg.tierOrOpts !== undefined ? { tierOrOpts: msg.tierOrOpts } : {}),
      });
      deps.post({
        type: 'texture-result',
        requestId: msg.requestId,
        ok: true,
        handle,
        info,
        ...buildTextureSnapshot(tm),
      });
    } catch (err) {
      closeIncomingBitmap(msg.bitmap);
      postBitmapFallbackError('texture-result', msg.requestId, err, Boolean(msg.bitmap));
    }
  }

  async function handleLoadTiledTexture(msg: Extract<RenderWorkerInMessage, { type: 'load-tiled-texture' }>): Promise<void> {
    if (!renderer && !shutDown) await queue.catch(() => {});
    if (shutDown || deviceLost || !renderer?.textureManager) {
      closeIncomingTiledBitmaps(msg.tiledBitmaps);
      deps.post({
        type: 'tiled-texture-result',
        requestId: msg.requestId,
        ok: false,
        error: shutDown ? 'Renderer shut down' : (deviceLost ? 'Device lost' : 'Renderer unavailable'),
      });
      return;
    }
    if (!msg.tiledBitmaps && typeof createImageBitmap !== 'function') {
      deps.post({
        type: 'tiled-texture-result',
        requestId: msg.requestId,
        ok: false,
        error: 'createImageBitmap is unavailable in worker',
        retryWithMainThreadBitmap: true,
      });
      return;
    }
    try {
      const tm = renderer.textureManager;
      const tiled = msg.tiledBitmaps
        ? await tm.loadTiledTextureFromBitmaps(msg.url, msg.tiledBitmaps, msg.opts)
        : await tm.loadTiledTexture(msg.url, msg.opts);
      const tileInfos: TextureInfo[] = [];
      for (const tile of tiled.tiles) {
        const info = tm.getTextureInfo(tile.handle);
        if (info) tileInfos.push(info);
      }
      deps.post({
        type: 'tiled-texture-result',
        requestId: msg.requestId,
        ok: true,
        width: tiled.width,
        height: tiled.height,
        cols: tiled.cols,
        rows: tiled.rows,
        tileSize: tiled.tileSize,
        tiles: tiled.tiles,
        tileInfos,
        ...buildTextureSnapshot(tm),
      });
    } catch (err) {
      closeIncomingTiledBitmaps(msg.tiledBitmaps);
      postBitmapFallbackError('tiled-texture-result', msg.requestId, err, Boolean(msg.tiledBitmaps));
    }
  }

  async function handleGpuPick(
    msg: Extract<RenderWorkerInMessage, { type: 'gpu-pick' }>,
  ): Promise<void> {
    if (!renderer && !shutDown) await queue.catch(() => {});
    const replyError = (error: string) => {
      deps.post({ type: 'gpu-pick-result', requestId: msg.requestId, ok: false, error });
    };
    if (shutDown || deviceLost) {
      replyError(shutDown ? 'Renderer shut down' : 'Device lost');
      return;
    }
    if (!renderer?.gpuPickRect) {
      replyError('GPU picking is not available on this renderer');
      return;
    }
    const probeKey = `gpu-pick:${msg.requestId}`;
    inFlightProbes.set(probeKey, replyError);
    try {
      const pickPromise = renderer.gpuPickRect(msg.request);
      if (paused && shadow.hasReceivedFrame) {
        drawFrame(0);
      } else if (renderMode === 'on-demand' && loopStarted && !paused) {
        scheduleNextFrame();
      }
      const ids = await pickPromise;
      if (!inFlightProbes.has(probeKey)) return;
      deps.post({ type: 'gpu-pick-result', requestId: msg.requestId, ok: true, ids });
    } catch (err) {
      if (!inFlightProbes.has(probeKey)) return;
      replyError(err instanceof Error ? err.message : String(err));
    } finally {
      inFlightProbes.delete(probeKey);
    }
  }

  async function handleProbe(
    msg:
      | Extract<RenderWorkerInMessage, { type: 'debug-probe-pixels' }>
      | Extract<RenderWorkerInMessage, { type: 'debug-probe-transforms' }>
      | Extract<RenderWorkerInMessage, { type: 'debug-probe-sort' }>,
  ): Promise<void> {
    if (!renderer && !shutDown) await queue.catch(() => {});
    const replyError = (error: string) => {
      if (msg.type === 'debug-probe-pixels') {
        deps.post({ type: 'debug-probe-pixels-result', requestId: msg.requestId, ok: false, error });
      } else if (msg.type === 'debug-probe-transforms') {
        deps.post({ type: 'debug-probe-transforms-result', requestId: msg.requestId, ok: false, error });
      } else {
        deps.post({ type: 'debug-probe-sort-result', requestId: msg.requestId, ok: false, error });
      }
    };

    if (shutDown || deviceLost) {
      replyError(shutDown ? 'Renderer shut down' : 'Device lost');
      return;
    }

    const probeKey = `${msg.type}:${msg.requestId}`;
    inFlightProbes.set(probeKey, replyError);
    try {
      if (msg.type === 'debug-probe-pixels') {
        const probe = renderer?.debugProbe;
        if (!probe) {
          replyError('The debug probe needs a dev build renderer');
          return;
        }
        const result = await probe.pixels(msg.request);
        if (!inFlightProbes.has(probeKey)) return;
        const transfers = collectDebugProbeTransferables({ kind: 'pixels', result });
        deps.post({ type: 'debug-probe-pixels-result', requestId: msg.requestId, ok: true, result }, transfers);
      } else if (msg.type === 'debug-probe-transforms') {
        const probe = renderer?.debugProbe;
        if (!probe) {
          replyError('The debug probe needs a dev build renderer');
          return;
        }
        const result = await probe.transforms();
        if (!inFlightProbes.has(probeKey)) return;
        const transfers = collectDebugProbeTransferables({ kind: 'transforms', result });
        deps.post({ type: 'debug-probe-transforms-result', requestId: msg.requestId, ok: true, result }, transfers);
      } else {
        const probe = renderer?.sortProbe;
        if (!probe) {
          replyError('The debug probe needs a dev build renderer');
          return;
        }
        const result = await probe.request();
        if (!inFlightProbes.has(probeKey)) return;
        const transfers = collectDebugProbeTransferables({ kind: 'sort', result });
        deps.post({ type: 'debug-probe-sort-result', requestId: msg.requestId, ok: true, result }, transfers);
      }
    } catch (err) {
      if (!inFlightProbes.has(probeKey)) return;
      replyError(err instanceof Error ? err.message : String(err));
    } finally {
      inFlightProbes.delete(probeKey);
    }
  }

  function bindEcsPort(port: MessagePort): void {
    if (activeEcsPort && activeEcsPort !== port) {
      try { activeEcsPort.onmessage = null; } catch {}
    }
    activeEcsPort = port;
    port.onmessage = (e: MessageEvent) => {
      if (shutDown) return;
      if (e.data && 'renderState' in e.data && e.data.renderState) {
        const rs = e.data.renderState as WorkerRenderState;
        if (typeof rs.tickSeq === 'number') {
          latestTickSeq = rs.tickSeq;
        }
        shadow.applyWorkerState(rs, rs.tickCount ?? 0);
        const recyclable = collectRecyclableWorkerBuffers(rs);
        if (recyclable.length > 0 && typeof port.postMessage === 'function') {
          port.postMessage({ type: 'recycle', buffers: recyclable }, recyclable);
        }
        if (renderMode === 'on-demand' && loopStarted) {
          scheduleNextFrame();
        }
      } else if (e.data && e.data.type === 'compact-shadow') {
        shadow.compact(e.data.liveCount, e.data.aggressive === true);
      }
    };
  }

  async function applyMirroredStateToRenderer(
    target: Renderer,
    opts: { replayTextures: boolean },
  ): Promise<{ texturesRestored: number; textureRemap: Array<[number, number]> }> {
    target.setEntityRenderState?.(entityRenderState);
    if (pendingClearColor) {
      target.setClearColor?.(pendingClearColor[0], pendingClearColor[1], pendingClearColor[2], pendingClearColor[3]);
    }
    if (pendingViewports !== undefined) {
      if (pendingViewports && pendingViewports.length > 0) target.setViewports?.(pendingViewports);
      else target.clearViewports?.();
    }
    if (pendingMsaa !== null) {
      target.setMsaa?.(pendingMsaa);
    }

    if (target.device && typeof target.device.addEventListener === 'function') {
      uncapturedHandler = (event: Event) => {
        const gpuErr = (event as GPUUncapturedErrorEvent).error;
        deps.post({
          type: 'gpu-uncaptured-error',
          message: gpuErr?.message ?? event.type,
        });
      };
      target.device.addEventListener('uncapturederror', uncapturedHandler);
    }

    const textureRemap: Array<[number, number]> = [];
    let texturesRestored = 0;
    if (opts.replayTextures && target.textureManager) {
      const tm = target.textureManager;
      for (const [oldHandle, rec] of liveUrlTextures) {
        try {
          const nextHandle = await tm.loadTexture(rec.url, rec.tierOrOpts);
          const nextNum = Number(nextHandle) >>> 0;
          texturesRestored++;
          if (nextNum !== oldHandle) textureRemap.push([oldHandle, nextNum]);
        } catch {
          // Best-effort restore so remaining GPU state recovers cleanly.
        }
      }
      for (const [oldHandle, rec] of liveDynamicTextures) {
        try {
          const nextHandle = tm.createDynamicTexture(rec.width, rec.height, rec.opts);
          const nextNum = Number(nextHandle) >>> 0;
          if (rec.lastData) {
            try { tm.updateTexture(nextHandle, rec.lastData.slice(), rec.lastRegion); } catch {}
          }
          texturesRestored++;
          if (nextNum !== oldHandle) textureRemap.push([oldHandle, nextNum]);
        } catch {
          // Best-effort restore.
        }
      }
      if (textureRemap.length > 0) {
        const remapMap = new Map(textureRemap);
        const nextUrl = new Map(Array.from(liveUrlTextures.entries(), ([k, v]) => [remapMap.get(k) ?? k, v]));
        liveUrlTextures.clear();
        for (const [k, v] of nextUrl) liveUrlTextures.set(k, v);
        const nextDyn = new Map(Array.from(liveDynamicTextures.entries(), ([k, v]) => [remapMap.get(k) ?? k, v]));
        liveDynamicTextures.clear();
        for (const [k, v] of nextDyn) liveDynamicTextures.set(k, v);
      }
      emitTextureState();
    }

    if (pendingQuality) {
      target.setLightingQuality(pendingQuality);
    }
    if (pendingPostProcessing) {
      target.setPostProcessing(pendingPostProcessing);
    }
    if (pendingBloom) {
      if (pendingBloom.enabled) target.enableBloom?.(pendingBloom.config);
      else target.disableBloom?.();
    }
    if (pendingOutlines) {
      if (pendingOutlines.enabled && pendingOutlines.options) target.enableOutlines?.(pendingOutlines.options);
      else target.disableOutlines?.();
    }
    if (target.selectionManager) {
      if (pendingSelectionOps.length > 0) {
        for (const item of pendingSelectionOps.splice(0)) {
          applySelectionOp(item.op, item.entityId, item.styleIndex);
        }
      } else if (opts.replayTextures && liveSelection.size > 0) {
        for (const [eid, style] of liveSelection) {
          target.selectionManager.select(eid, style);
        }
      }
    }
    if (target.particleSystem) {
      if (opts.replayTextures) {
        remoteToLocalParticles.clear();
        for (const [remoteHandle, item] of liveParticles) {
          const localHandle = target.particleSystem.createEmitter(item.config, item.entityId);
          remoteToLocalParticles.set(remoteHandle, localHandle);
          if (item.paused) target.particleSystem.pauseEmitter?.(localHandle);
          if (item.stopped) target.particleSystem.stopEmitter?.(localHandle);
        }
        pendingParticles.clear();
      } else if (pendingParticles.size > 0) {
        for (const [remoteHandle, item] of pendingParticles) {
          const localHandle = target.particleSystem.createEmitter(item.config, item.entityId);
          remoteToLocalParticles.set(remoteHandle, localHandle);
        }
        pendingParticles.clear();
      }
    }
    if (opts.replayTextures && gpuProfilingActive) {
      gpuProfilingActive = Boolean(target.enableGpuProfiling?.());
      lastReportedSampleCount = -1;
    } else if (pendingGpuProfiling !== null) {
      gpuProfilingActive = pendingGpuProfiling
        ? Boolean(target.enableGpuProfiling?.())
        : (target.disableGpuProfiling?.(), false);
      pendingGpuProfiling = null;
    }

    const texRemapMap = new Map(textureRemap);
    for (const [id, desc] of pendingMaterials) {
      const remappedTex = desc.texture !== undefined
        ? ((texRemapMap.get(Number(desc.texture) >>> 0) ?? desc.texture) as TextureHandle)
        : undefined;
      target.registerMaterial?.(id, {
        ...(desc.uniforms ? { uniforms: desc.uniforms } : {}),
        ...(remappedTex !== undefined ? { texture: remappedTex } : {}),
        ...(desc.wgslFragment !== undefined ? { wgslFragment: desc.wgslFragment } : {}),
      });
    }
    for (const [typeId, wgslSource] of pendingPrimitiveTypes) {
      target.registerPrimitiveType?.(typeId, wgslSource);
    }
    for (const [handle, mesh] of pendingMeshes) {
      target.createMesh?.({
        vertices: new Float32Array(mesh.vertices),
        indices: mesh.indexFormat === 'uint32' ? new Uint32Array(mesh.indices) : new Uint16Array(mesh.indices),
      }, handle);
    }
    for (const [name, fx] of pendingPostProcesses) {
      target.addPostProcessPass?.(name, fx.wgslSource, fx.uniforms);
    }
    for (const [passName, code] of liveShaderRecompiles) {
      target.recompileShader?.(passName, code);
    }
    return { texturesRestored, textureRemap };
  }

  const handleLifecycleMessage = async (msg: RenderWorkerInMessage): Promise<void> => {
    switch (msg.type) {
      case 'prepare': {
        if (shutDown) break;
        savedPowerPreference = msg.powerPreference;
        try {
          const acquired = await deps.acquireDevice(msg.powerPreference);
          if (shutDown) {
            try { acquired.device.destroy(); } catch {}
            break;
          }
          preAcquired = acquired;
          deps.post({ type: 'prepared' });
        } catch (e) {
          preAcquired = undefined;
          if (!shutDown) {
            deps.post({ type: 'error', error: String(e) });
          }
        }
        break;
      }

      case 'attach-canvas': {
        const acquired = preAcquired;
        preAcquired = undefined;
        if (shutDown) {
          try { acquired?.device.destroy(); } catch {}
          break;
        }
        try {
          offscreenCanvas = msg.canvas;
          savedScatterThreshold = msg.scatterThreshold;
          savedMaxEntities = msg.maxEntities;
          savedAlphaMode = msg.alphaMode;
          savedClearColor = msg.clearColor;
          savedMsaa = msg.msaa;
          const width = clampExtent(pendingResize?.width ?? msg.width);
          const height = clampExtent(pendingResize?.height ?? msg.height);
          offscreenCanvas.width = width;
          offscreenCanvas.height = height;
          heartbeatHeader = msg.commandBuffer ? new Int32Array(msg.commandBuffer, 0, 8) : null;
          cameraSyncRing = msg.cameraSyncSab ? new CameraSyncRing(msg.cameraSyncSab) : null;

          const onLost = (reason: string) => {
            if (deviceLost || shutDown) return;
            deviceLost = true;
            stopLoop();
            if (uncapturedHandler) {
              try { renderer?.device?.removeEventListener?.('uncapturederror', uncapturedHandler); } catch {}
              uncapturedHandler = null;
            }
            for (const [k, rejectProbe] of Array.from(inFlightProbes.entries())) {
              inFlightProbes.delete(k);
              rejectProbe(`Device lost: ${reason}`);
            }
            deps.post({ type: 'device-lost', reason });
          };
          const initialMsaa = pendingMsaa ?? msg.msaa;
          const createdRenderer = initialMsaa !== undefined
            ? await deps.createRenderer(
                offscreenCanvas,
                onLost,
                msg.scatterThreshold,
                acquired,
                msg.maxEntities,
                undefined,
                msg.alphaMode,
                msg.clearColor,
                initialMsaa,
              )
            : (msg.alphaMode !== undefined || msg.clearColor !== undefined)
              ? await deps.createRenderer(
                  offscreenCanvas,
                  onLost,
                  msg.scatterThreshold,
                  acquired,
                  msg.maxEntities,
                  undefined,
                  msg.alphaMode,
                  msg.clearColor,
                )
              : (msg.maxEntities !== undefined
                  ? await deps.createRenderer(offscreenCanvas, onLost, msg.scatterThreshold, acquired, msg.maxEntities)
                  : await deps.createRenderer(offscreenCanvas, onLost, msg.scatterThreshold, acquired));
          if (shutDown) {
            try { createdRenderer.destroy(); } catch {}
            break;
          }
          renderer = createdRenderer;
          await applyMirroredStateToRenderer(renderer, { replayTextures: false });
          for (const entry of workerPasses.values()) {
            void mountWorkerPass(entry);
          }

          const finalWidth = pendingResize?.width ?? width;
          const finalHeight = pendingResize?.height ?? height;
          updateOrtho(fallbackCamera, finalWidth, finalHeight);

          bindEcsPort(msg.ecsPort);

          if (!loopStarted) {
            loopStarted = true;
            scheduleNextFrame();
          }

          const readyExtra: Partial<Extract<RenderWorkerOutMessage, { type: 'ready' }>> = {};
          if (typeof renderer.gpuBufferBytes === 'number') {
            lastReportedGpuBytes = renderer.gpuBufferBytes;
            (readyExtra as { gpuBufferBytes?: number }).gpuBufferBytes = renderer.gpuBufferBytes;
          }
          if (typeof renderer.gpuProfilingSupported === 'boolean') {
            (readyExtra as { gpuProfilingSupported?: boolean }).gpuProfilingSupported = renderer.gpuProfilingSupported;
          }
          if (renderer.textureManager) {
            const snap = buildTextureSnapshot(renderer.textureManager);
            Object.assign(readyExtra, snap);
          }
          deps.post({ type: 'ready', ...readyExtra });
        } catch (e) {
          try { acquired?.device.destroy(); } catch {}
          if (!shutDown) {
            deps.post({ type: 'error', error: String(e) });
          }
        }
        break;
      }
      default:
        break;
    }
  };

  return {
    onMessage(msg: RenderWorkerInMessage): Promise<void> {
      if (shutDown) return Promise.resolve();
      switch (msg.type) {
        case 'prepare':
        case 'attach-canvas': {
          const next = queue.then(() => handleLifecycleMessage(msg));
          queue = next.catch(() => {});
          return next;
        }
        case 'resize': {
          const w = clampExtent(msg.width);
          const h = clampExtent(msg.height);
          pendingResize = { width: w, height: h };
          if (offscreenCanvas) {
            offscreenCanvas.width = w;
            offscreenCanvas.height = h;
          }
          updateOrtho(fallbackCamera, msg.width, msg.height);
          // Repaint once with dt = 0 while paused because resizing clears the swapchain.
          if (paused && !deviceLost && !shutDown && renderer && shadow.hasReceivedFrame) {
            drawFrame(0);
          } else if (renderMode === 'on-demand' && loopStarted) {
            scheduleNextFrame();
          }
          return Promise.resolve();
        }
        case 'camera-update': {
          remoteCamera.viewProjection.set(msg.viewProjection);
          hasRemoteCamera = true;
          if (renderMode === 'on-demand' && loopStarted) {
            scheduleNextFrame();
          }
          return Promise.resolve();
        }
        case 'sync-entity-render-state': {
          entityRenderState.applySnapshot(msg.snapshot);
          if (renderMode === 'on-demand' && loopStarted) {
            scheduleNextFrame();
          }
          return Promise.resolve();
        }
        case 'lighting-quality': {
          pendingQuality = msg.quality;
          renderer?.setLightingQuality(pendingQuality);
          return Promise.resolve();
        }
        case 'post-processing': {
          pendingPostProcessing = msg.options;
          renderer?.setPostProcessing(pendingPostProcessing);
          return Promise.resolve();
        }
        case 'set-msaa': {
          pendingMsaa = msg.samples === 4 ? 4 : 1;
          renderer?.setMsaa?.(pendingMsaa);
          return Promise.resolve();
        }
        case 'set-bloom': {
          pendingBloom = { enabled: msg.enabled, config: msg.config };
          if (msg.enabled) renderer?.enableBloom?.(msg.config);
          else renderer?.disableBloom?.();
          return Promise.resolve();
        }
        case 'set-outlines': {
          pendingOutlines = { enabled: msg.enabled, options: msg.options };
          if (msg.enabled && msg.options) renderer?.enableOutlines?.(msg.options);
          else renderer?.disableOutlines?.();
          return Promise.resolve();
        }
        case 'set-selection': {
          applySelectionOp(msg.op, msg.entityId, msg.styleIndex);
          return Promise.resolve();
        }
        case 'load-texture':
          return handleLoadTexture(msg);
        case 'unload-texture': {
          const k = Number(msg.handle) >>> 0;
          liveUrlTextures.delete(k);
          liveDynamicTextures.delete(k);
          if (msg.clientSeq !== undefined && msg.clientSeq > lastClientSeq) {
            lastClientSeq = msg.clientSeq;
          }
          if (renderer?.textureManager?.unloadTexture(msg.handle)) {
            emitTextureState();
          }
          return Promise.resolve();
        }
        case 'load-tiled-texture':
          return handleLoadTiledTexture(msg);
        case 'unload-tiled-texture': {
          for (const h of msg.handles) {
            const k = Number(h) >>> 0;
            liveUrlTextures.delete(k);
            liveDynamicTextures.delete(k);
          }
          if (msg.clientSeq !== undefined && msg.clientSeq > lastClientSeq) {
            lastClientSeq = msg.clientSeq;
          }
          if (renderer?.textureManager) {
            for (const h of msg.handles) renderer.textureManager.unloadTexture(h);
            emitTextureState();
          }
          return Promise.resolve();
        }
        case 'create-dynamic-texture': {
          return (async () => {
            if (!renderer && !shutDown) await queue.catch(() => {});
            const tm = renderer?.textureManager;
            if (shutDown || deviceLost || !tm) {
              deps.post({
                type: 'texture-result',
                requestId: msg.requestId,
                ok: false,
                error: shutDown ? 'Renderer shut down' : (deviceLost ? 'Device lost' : 'Renderer unavailable'),
              });
              return;
            }
            try {
              const handle = tm.createDynamicTexture(msg.width, msg.height, msg.opts);
              liveDynamicTextures.set(Number(handle) >>> 0, {
                width: msg.width,
                height: msg.height,
                ...(msg.opts ? { opts: { ...msg.opts } } : {}),
              });
              deps.post({
                type: 'texture-result',
                requestId: msg.requestId,
                ok: true,
                handle,
                info: tm.getTextureInfo(handle),
                ...buildTextureSnapshot(tm),
              });
            } catch (err) {
              deps.post({
                type: 'texture-result',
                requestId: msg.requestId,
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          })();
        }
        case 'update-texture': {
          return (async () => {
            try {
              if (!renderer && !shutDown) await queue.catch(() => {});
              const tm = renderer?.textureManager;
              if (shutDown || deviceLost || !tm) return;
              const src = msg.data ? new Uint8Array(msg.data) : msg.bitmap;
              if (!src) return;
              const dynRec = liveDynamicTextures.get(Number(msg.handle) >>> 0);
              if (dynRec && msg.data) {
                dynRec.lastData = new Uint8Array(msg.data).slice();
                dynRec.lastRegion = msg.region ? { ...msg.region } : undefined;
              }
              tm.updateTexture(msg.handle, src, msg.region);
              emitTextureState();
            } finally {
              closeIncomingBitmap(msg.bitmap);
            }
          })();
        }
        case 'compact-textures': {
          if (msg.clientSeq !== undefined && msg.clientSeq > lastClientSeq) {
            lastClientSeq = msg.clientSeq;
          }
          if (renderer?.textureManager) {
            renderer.textureManager.shrinkUnusedTiers();
            emitTextureState();
          }
          return Promise.resolve();
        }
        case 'create-render-target': {
          return (async () => {
            if (!renderer && !shutDown) await queue.catch(() => {});
            if (shutDown || deviceLost || !renderer?.createRenderTarget) {
              deps.post({
                type: 'render-target-result',
                requestId: msg.requestId,
                ok: false,
                error: shutDown ? 'Renderer shut down' : (deviceLost ? 'Device lost' : 'RenderTarget unsupported'),
              });
              return;
            }
            try {
              const handle = renderer.createRenderTarget(msg.width, msg.height, {
                ...(msg.opts?.filter !== undefined ? { filter: msg.opts.filter } : {}),
                ...(msg.opts?.colorSpace !== undefined ? { colorSpace: msg.opts.colorSpace } : {}),
                ...(msg.opts?.clearColor !== undefined ? { clearColor: msg.opts.clearColor } : {}),
                ...(msg.opts?.cameraVP !== undefined ? { camera: msg.opts.cameraVP } : {}),
                ...(msg.opts?.enabled !== undefined ? { enabled: msg.opts.enabled } : {}),
                ...(msg.opts?.excludeSelf !== undefined ? { excludeSelf: msg.opts.excludeSelf } : {}),
              });
              remoteRenderTargets.set(msg.requestId, handle);
              emitTextureState();
              deps.post({
                type: 'render-target-result',
                requestId: msg.requestId,
                ok: true,
                id: msg.requestId,
                texture: handle.texture,
                width: handle.width,
                height: handle.height,
              });
            } catch (err) {
              deps.post({
                type: 'render-target-result',
                requestId: msg.requestId,
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          })();
        }
        case 'update-render-target': {
          const rt = remoteRenderTargets.get(msg.id);
          if (rt) {
            if (msg.clearColor) rt.setClearColor(msg.clearColor[0], msg.clearColor[1], msg.clearColor[2], msg.clearColor[3]);
            if (msg.cameraVP) rt.setCamera(msg.cameraVP);
            if (msg.enabled !== undefined) rt.setEnabled(msg.enabled);
          }
          return Promise.resolve();
        }
        case 'resize-render-target': {
          const rt = remoteRenderTargets.get(msg.id);
          if (rt) {
            rt.resize(msg.width, msg.height);
            emitTextureState();
          }
          return Promise.resolve();
        }
        case 'destroy-render-target': {
          const rt = remoteRenderTargets.get(msg.id);
          if (rt) {
            remoteRenderTargets.delete(msg.id);
            rt.destroy();
            emitTextureState();
          }
          return Promise.resolve();
        }
        case 'set-viewports': {
          pendingViewports = msg.viewports;
          if (renderer) {
            if (msg.viewports && msg.viewports.length > 0) renderer.setViewports?.(msg.viewports);
            else renderer.clearViewports?.();
          }
          return Promise.resolve();
        }
        case 'set-clear-color': {
          pendingClearColor = [msg.r, msg.g, msg.b, msg.a];
          renderer?.setClearColor?.(msg.r, msg.g, msg.b, msg.a);
          return Promise.resolve();
        }
        case 'particle-create': {
          liveParticles.set(msg.remoteHandle, {
            config: { ...msg.config },
            ...(msg.entityId !== undefined ? { entityId: msg.entityId } : {}),
            paused: false,
            stopped: false,
          });
          if (renderer?.particleSystem) {
            const localHandle = renderer.particleSystem.createEmitter(msg.config, msg.entityId);
            remoteToLocalParticles.set(msg.remoteHandle, localHandle);
          } else {
            pendingParticles.set(msg.remoteHandle, { config: msg.config, entityId: msg.entityId });
          }
          return Promise.resolve();
        }
        case 'particle-update': {
          const live = liveParticles.get(msg.remoteHandle);
          if (live) live.config = { ...live.config, ...msg.config };
          const pending = pendingParticles.get(msg.remoteHandle);
          if (pending) pending.config = { ...pending.config, ...msg.config };
          const localHandle = remoteToLocalParticles.get(msg.remoteHandle);
          if (localHandle !== undefined) {
            renderer?.particleSystem?.updateEmitter?.(localHandle, msg.config);
          }
          return Promise.resolve();
        }
        case 'particle-burst': {
          const localHandle = remoteToLocalParticles.get(msg.remoteHandle);
          if (localHandle !== undefined) {
            renderer?.particleSystem?.burst?.(localHandle, msg.count);
          }
          return Promise.resolve();
        }
        case 'particle-control': {
          const live = liveParticles.get(msg.remoteHandle);
          if (live) {
            if (msg.action === 'pause') live.paused = true;
            else if (msg.action === 'resume') {
              live.paused = false;
              live.stopped = false;
            } else if (msg.action === 'stop') {
              live.stopped = true;
            }
          }
          const localHandle = remoteToLocalParticles.get(msg.remoteHandle);
          if (localHandle !== undefined && renderer?.particleSystem) {
            if (msg.action === 'pause') renderer.particleSystem.pauseEmitter?.(localHandle);
            else if (msg.action === 'resume') renderer.particleSystem.resumeEmitter?.(localHandle);
            else if (msg.action === 'stop') renderer.particleSystem.stopEmitter?.(localHandle);
          }
          return Promise.resolve();
        }
        case 'particle-destroy': {
          liveParticles.delete(msg.remoteHandle);
          pendingParticles.delete(msg.remoteHandle);
          const localHandle = remoteToLocalParticles.get(msg.remoteHandle);
          if (localHandle !== undefined) {
            remoteToLocalParticles.delete(msg.remoteHandle);
            renderer?.particleSystem?.destroyEmitter(localHandle);
          }
          return Promise.resolve();
        }
        case 'particle-forget-entity': {
          for (const item of liveParticles.values()) {
            if (item.entityId === msg.entityId) item.entityId = undefined;
          }
          for (const item of pendingParticles.values()) {
            if (item.entityId === msg.entityId) item.entityId = undefined;
          }
          renderer?.particleSystem?.forgetEntity(msg.entityId);
          return Promise.resolve();
        }
        case 'immediate-patch': {
          immediateState.clearAll();
          for (const entry of msg.entries) {
            if (!('entityId' in entry)) {
              const [id, x, y, z] = entry;
              immediateState.set(id, x, y, z);
            } else {
              const opts = entry;
              immediateState.setTransform(opts.entityId, {
                ...(opts.hasPos ? { x: opts.x, y: opts.y, z: opts.z } : {}),
                ...(opts.hasRot2D ? { rotZ: opts.rotZ } : {}),
                ...(opts.hasRotQuat ? { rotation: [opts.qx, opts.qy, opts.qz, opts.qw] as const } : {}),
                ...(opts.hasScale ? { scaleX: opts.scaleX, scaleY: opts.scaleY, scaleZ: opts.scaleZ } : {}),
                ...(opts.expiresAtTick !== undefined ? { expiresAtTick: opts.expiresAtTick } : {}),
              });
            }
          }
          if (renderMode === 'on-demand' && loopStarted) {
            scheduleNextFrame();
          }
          return Promise.resolve();
        }
        case 'recompile-shader': {
          liveShaderRecompiles.set(msg.passName, msg.shaderCode);
          renderer?.recompileShader?.(msg.passName, msg.shaderCode);
          return Promise.resolve();
        }
        case 'gpu-profiling': {
          if (!renderer) {
            pendingGpuProfiling = msg.enabled;
          } else if (msg.enabled) {
            gpuProfilingActive = Boolean(renderer.enableGpuProfiling?.());
            lastReportedSampleCount = -1;
          } else {
            gpuProfilingActive = false;
            lastReportedSampleCount = -1;
            renderer.disableGpuProfiling?.();
          }
          return Promise.resolve();
        }
        case 'debug-probe-pixels':
        case 'debug-probe-transforms':
        case 'debug-probe-sort':
          return handleProbe(msg);
        case 'register-material': {
          pendingMaterials.set(msg.id, msg.descriptor);
          renderer?.registerMaterial?.(msg.id, msg.descriptor as MaterialDescriptor);
          return Promise.resolve();
        }
        case 'update-material-uniforms': {
          const prev = pendingMaterials.get(msg.id);
          if (prev) pendingMaterials.set(msg.id, { ...prev, uniforms: msg.uniforms });
          renderer?.updateMaterialUniforms?.(msg.id, msg.uniforms);
          return Promise.resolve();
        }
        case 'unregister-material': {
          pendingMaterials.delete(msg.id);
          renderer?.unregisterMaterial?.(msg.id);
          return Promise.resolve();
        }
        case 'register-primitive-type': {
          pendingPrimitiveTypes.set(msg.typeId, msg.wgslSource);
          renderer?.registerPrimitiveType?.(msg.typeId, msg.wgslSource);
          return Promise.resolve();
        }
        case 'create-mesh': {
          pendingMeshes.set(msg.handle, {
            vertices: msg.vertices.slice(0),
            indices: msg.indices.slice(0),
            indexFormat: msg.indexFormat,
          });
          if (renderer?.createMesh) {
            renderer.createMesh({
              vertices: new Float32Array(msg.vertices),
              indices: msg.indexFormat === 'uint32' ? new Uint32Array(msg.indices) : new Uint16Array(msg.indices),
            }, msg.handle);
          }
          return Promise.resolve();
        }
        case 'update-mesh': {
          pendingMeshes.set(msg.handle, {
            vertices: msg.vertices.slice(0),
            indices: msg.indices.slice(0),
            indexFormat: msg.indexFormat,
          });
          if (renderer?.updateMesh) {
            renderer.updateMesh(msg.handle, {
              vertices: new Float32Array(msg.vertices),
              indices: msg.indexFormat === 'uint32' ? new Uint32Array(msg.indices) : new Uint16Array(msg.indices),
            });
          }
          return Promise.resolve();
        }
        case 'destroy-mesh': {
          pendingMeshes.delete(msg.handle);
          renderer?.destroyMesh?.(msg.handle);
          return Promise.resolve();
        }
        case 'add-post-process': {
          pendingPostProcesses.set(msg.name, {
            wgslSource: msg.wgslSource,
            ...(msg.uniforms ? { uniforms: msg.uniforms } : {}),
          });
          renderer?.addPostProcessPass?.(msg.name, msg.wgslSource, msg.uniforms);
          return Promise.resolve();
        }
        case 'update-post-process': {
          const prev = pendingPostProcesses.get(msg.name);
          if (prev) pendingPostProcesses.set(msg.name, { ...prev, uniforms: msg.uniforms });
          renderer?.updatePostProcessUniforms?.(msg.name, msg.uniforms);
          return Promise.resolve();
        }
        case 'remove-post-process': {
          pendingPostProcesses.delete(msg.name);
          renderer?.removePostProcessPass?.(msg.name);
          return Promise.resolve();
        }
        case 'register-worker-pass': {
          const prev = workerPasses.get(msg.name);
          if (prev) {
            detachWorkerPass(prev);
            workerPasses.delete(msg.name);
          }
          const entry: WorkerPassEntry = {
            name: msg.name,
            moduleUrl: msg.moduleUrl,
            params: { ...(msg.params ?? {}) },
            pass: null,
          };
          workerPasses.set(msg.name, entry);
          if (renderer) return mountWorkerPass(entry);
          return Promise.resolve();
        }
        case 'update-worker-pass': {
          const entry = workerPasses.get(msg.name);
          if (!entry) return Promise.resolve();
          const prevMax = entry.params.maxItems;
          entry.params = { ...entry.params, ...msg.params };
          if (msg.params.maxItems !== undefined && msg.params.maxItems !== prevMax) {
            if (renderer) return mountWorkerPass(entry);
          } else {
            entry.update?.(msg.params);
          }
          return Promise.resolve();
        }
        case 'unregister-worker-pass': {
          const entry = workerPasses.get(msg.name);
          if (entry) {
            detachWorkerPass(entry);
            workerPasses.delete(msg.name);
          }
          return Promise.resolve();
        }
        case 'set-paused': {
          if (msg.paused === paused) return Promise.resolve();
          paused = msg.paused;
          if (paused) {
            lastFrameTimeMs = null;
            stopLoop();
          } else if (loopStarted && renderMode === 'continuous') {
            scheduleNextFrame();
          }
          return Promise.resolve();
        }
        case 'set-render-mode': {
          renderMode = msg.mode;
          if (renderMode === 'continuous' && loopStarted && !paused && pendingRafId === null) {
            scheduleNextFrame();
          }
          return Promise.resolve();
        }
        case 'rebind-ecs-port': {
          shadow.reset();
          latestTickSeq = -1;
          bindEcsPort(msg.ecsPort);
          return Promise.resolve();
        }
        case 'recover-device': {
          const attempt = msg.attempt ?? 1;
          const next = queue.then(async () => {
            if (shutDown || !offscreenCanvas) {
              deps.post({
                type: 'device-recovered',
                ok: false,
                attempt,
                texturesRestored: 0,
                textureRemap: [],
                error: shutDown ? 'Renderer shut down' : 'No OffscreenCanvas attached',
              });
              return;
            }
            stopLoop();
            if (uncapturedHandler) {
              try { renderer?.device?.removeEventListener?.('uncapturederror', uncapturedHandler); } catch {}
              uncapturedHandler = null;
            }
            if (preAcquired) {
              try { preAcquired.device.destroy(); } catch {}
              preAcquired = undefined;
            }
            if (renderer) {
              const old = renderer;
              renderer = null;
              try { old.destroy(); } catch {}
            }
            let acquired: AcquiredWebGpuDevice | undefined;
            try {
              acquired = await deps.acquireDevice(savedPowerPreference);
              if (shutDown) {
                try { acquired.device.destroy(); } catch {}
                return;
              }
              const onLost = (reason: string) => {
                if (deviceLost || shutDown) return;
                deviceLost = true;
                stopLoop();
                if (uncapturedHandler) {
                  try { renderer?.device?.removeEventListener?.('uncapturederror', uncapturedHandler); } catch {}
                  uncapturedHandler = null;
                }
                for (const [k, rejectProbe] of Array.from(inFlightProbes.entries())) {
                  inFlightProbes.delete(k);
                  rejectProbe(`Device lost: ${reason}`);
                }
                deps.post({ type: 'device-lost', reason });
              };
              const created = await deps.createRenderer(
                offscreenCanvas,
                onLost,
                savedScatterThreshold,
                acquired,
                savedMaxEntities,
                undefined,
                savedAlphaMode,
                pendingClearColor ?? savedClearColor,
                pendingMsaa ?? savedMsaa,
              );
              if (shutDown) {
                try { created.destroy(); } catch {}
                return;
              }
              renderer = created;
              deviceLost = false;
              const { texturesRestored, textureRemap } = await applyMirroredStateToRenderer(renderer, { replayTextures: true });
              for (const entry of workerPasses.values()) {
                entry.pass = null;
                void mountWorkerPass(entry);
              }
              if (loopStarted && !paused && renderMode === 'continuous') {
                scheduleNextFrame();
              } else if (shadow.hasReceivedFrame) {
                drawFrame(0);
              }
              deps.post({
                type: 'device-recovered',
                ok: true,
                attempt,
                texturesRestored,
                textureRemap,
              });
            } catch (err) {
              try { acquired?.device.destroy(); } catch {}
              deviceLost = true;
              deps.post({
                type: 'device-recovered',
                ok: false,
                attempt,
                texturesRestored: 0,
                textureRemap: [],
                error: err instanceof Error ? err.message : String(err),
              });
            }
          });
          queue = next.catch(() => {});
          return next;
        }
        case 'gpu-pick':
          return handleGpuPick(msg);
        case 'request-render': {
          if (paused && !deviceLost && !shutDown && renderer && shadow.hasReceivedFrame) {
            drawFrame(0);
          } else if (loopStarted && !paused && !deviceLost && !shutDown) {
            scheduleNextFrame();
          }
          return Promise.resolve();
        }
        case 'shutdown': {
          shutDown = true;
          stopLoop();
          if (activeEcsPort) {
            activeEcsPort.onmessage = null;
            activeEcsPort = null;
          }
          if (uncapturedHandler) {
            try { renderer?.device?.removeEventListener?.('uncapturederror', uncapturedHandler); } catch {}
            uncapturedHandler = null;
          }
          for (const [k, rejectProbe] of Array.from(inFlightProbes.entries())) {
            inFlightProbes.delete(k);
            rejectProbe('Renderer shut down');
          }
          for (const rt of remoteRenderTargets.values()) {
            try { rt.destroy(); } catch {}
          }
          remoteRenderTargets.clear();
          for (const entry of workerPasses.values()) {
            detachWorkerPass(entry);
          }
          workerPasses.clear();
          pendingMaterials.clear();
          pendingPrimitiveTypes.clear();
          pendingPostProcesses.clear();
          pendingParticles.clear();
          liveParticles.clear();
          liveUrlTextures.clear();
          liveDynamicTextures.clear();
          liveSelection.clear();
          liveShaderRecompiles.clear();
          pendingMeshes.clear();
          remoteToLocalParticles.clear();
          pendingSelectionOps.length = 0;
          immediateState.clearAll();
          shadow.reset();
          if (preAcquired) {
            try { preAcquired.device.destroy(); } catch {}
            preAcquired = undefined;
          }
          if (renderer) {
            const r = renderer;
            renderer = null;
            try { r.destroy(); } catch {}
          }
          return Promise.resolve();
        }
      }
    },
  };
}
