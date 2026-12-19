import { MAX_STANDALONE_SLOTS, TextureManager } from './texture-manager';
import { RenderGraph } from './render/render-graph';
import { ResourcePool } from './render/resource-pool';
import { CullPass, TOTAL_DRAW_BUCKETS, alignBucketRegionStride, prepareShaderSource } from './render/passes/cull-pass';
import { ForwardPass } from './render/passes/forward-pass';
import { PRIMITIVE_LIBRARIES } from './render/primitive-shaders';
import { createShaderRegistry } from './render/shader-registry';
import { registerHmrSink } from './render/hmr-registry';
import { PieceReloadCollector, assertPiecesNotEmpty } from './render/piece-reload-collector';
import { FXAATonemapPass } from './render/passes/fxaa-tonemap-pass';
import { OutlinePass } from './render/passes/outline-pass';
import { LineBatchPass } from './render/passes/debug-line-pass';
import { BloomPass } from './render/passes/bloom-pass';
import type { BloomConfig } from './render/passes/bloom-pass';
import { ScatterPass } from './render/passes/scatter-pass';
import { TransparentSortPass } from './render/passes/transparent-sort-pass';
import { HEADER_BYTES as SORT_HEADER_BYTES } from './render/passes/transparent-sort-constants';
import { LightGroupsPass } from './render/passes/light-groups-pass';
import { RadianceCascadesPass } from './render/passes/radiance-cascades-pass';
import { deriveLightGroups } from './render/light-groups';
import { followLightingBackend, unsupportedLightingQuality } from './render/lighting-backend';
import { computeSdfRect } from './render/sdf-geometry';
import { DEFAULT_LIGHTING_QUALITY, type LightingQuality } from './lighting-api';
import { SelectionManager } from './selection';
import {
  detectCompressedFormat, detectSubgroupSupport, describeAdapter,
  selectDeviceFeatures, retryDeviceFeatures, indirectFirstInstanceWarning, subgroupCullSupported,
} from './capabilities';
import { ParticleSystem, type ParticlePipelines } from './particle-system';
import { ParticlePass } from './render/passes/particle-pass';
import type { FrameState, RenderPass } from './render/render-pass';
import type { GraphMode, GraphPassFactories } from './render/graph-assembly';
import { RenderGraphHost, createGpuValidation } from './render/graph-host';
import { GraphRequests, type ShaderSlot } from './render/graph-requests';
import type { GPURenderState, GpuUploadPlan } from './worker-bridge';
import { SCENE_HDR_FORMAT } from './render/formats';
import { GpuProfiler, type GpuFrameTiming, type PassTiming } from './render/gpu-profiler';
import { DebugProbe } from './render/debug-probe';
import { GpuPicker, type GpuPickRequest } from './render/gpu-picker';
import { TransparentSortProbe } from './render/transparent-sort-probe';
import {
  normalizeTransparentCount, nextFrameStamp, uploadEntityIds, missingSortInputs, overCapacityWarning,
  persistentWarning, untexturedSpriteKeys, untexturedSpriteMessage, UNTEXTURED_SPRITE_MS, textureLayerCounts,
} from './render/frame-inputs';
import { MAX_GPU_ENTITIES, WebGpuUnavailableError, type CameraViewport, type CanvasAlphaMode, type MeshData, type MeshHandle, type OutlineStyleOptions, type PostProcessingOptions, type RenderTargetHandle, type RenderTargetOptions } from './types';
import type { EntityRenderState } from './render/entity-render-state';
import { RenderTargetManager } from './render/render-target';
import { MaterialRegistry, type MaterialDescriptor } from './render/material-registry';
import { MeshManager } from './render/mesh-manager';
import { CustomPostProcessPass } from './render/passes/custom-post-pass';
import { STAGING_STRIDE } from './protocol.generated';
import pixelProbeShaderCode from './shaders/pixel-probe.wgsl?raw';
import pickIdShaderCode from './shaders/pick-id.wgsl?raw';

// 24 draw entries (12 opaque + 12 transparent) x 5 u32 x 4 bytes = 480 bytes
const INDIRECT_BUFFER_SIZE = TOTAL_DRAW_BUCKETS * 5 * 4;

const NO_GPU_UPLOAD: GpuUploadPlan = {
  mode: 'none',
  dirtyCount: 0,
  dirtyRatio: 0,
  stagingData: null,
  dirtyIndices: null,
};

/** Resolve the GPU upload plan (`'full'`, `'scatter'`, or `'none'`) for a frame (P6a). */
export function resolveGpuUploadPlan(
  state: Pick<GPURenderState, 'consumeGpuUpload' | 'dirtyCount' | 'dirtyRatio' | 'stagingData' | 'dirtyIndices'>,
  safeCount: number,
  scatterThreshold: number,
  hasScatterPass: boolean,
  gpuInitialized: boolean,
  forceFullUpload: boolean,
): GpuUploadPlan {
  const consumed = state.consumeGpuUpload
    ? state.consumeGpuUpload(scatterThreshold)
    : ((state.dirtyCount > 0 && state.dirtyRatio <= scatterThreshold && state.stagingData && state.dirtyIndices)
      ? {
          mode: 'scatter' as const,
          dirtyCount: state.dirtyCount,
          dirtyRatio: state.dirtyRatio,
          stagingData: state.stagingData,
          dirtyIndices: state.dirtyIndices,
        }
      : {
          mode: safeCount > 0 ? ('full' as const) : ('none' as const),
          dirtyCount: 0,
          dirtyRatio: 0,
          stagingData: null,
          dirtyIndices: null,
        });

  if (safeCount <= 0) return NO_GPU_UPLOAD;
  if (!gpuInitialized || forceFullUpload) {
    return {
      mode: 'full',
      dirtyCount: 0,
      dirtyRatio: 0,
      stagingData: null,
      dirtyIndices: null,
    };
  }
  if (consumed.mode === 'scatter' && (!hasScatterPass || !consumed.stagingData || !consumed.dirtyIndices || consumed.dirtyCount <= 0)) {
    return {
      mode: 'full',
      dirtyCount: 0,
      dirtyRatio: 0,
      stagingData: null,
      dirtyIndices: null,
    };
  }
  return consumed;
}

/** Normalize user `maxEntities` config into [1, MAX_GPU_ENTITIES]. */
export function normalizeMaxEntities(maxEntities?: number): number {
  if (maxEntities === undefined || !Number.isFinite(maxEntities)) return MAX_GPU_ENTITIES;
  return Math.max(1, Math.min(MAX_GPU_ENTITIES, Math.floor(maxEntities)));
}

export interface ExtraPackScratch {
  staging: Uint32Array;
  indices: Uint32Array;
  seen: Set<number>;
}

export function createExtraPackScratch(): ExtraPackScratch {
  return {
    staging: new Uint32Array(0),
    indices: new Uint32Array(0),
    seen: new Set<number>(),
  };
}

/**
 * Pack additional `extraSlots` (e.g. from `ImmediateState 2.0`) into a deduplicated
 * scatter upload without promoting the frame to `forceFullUpload` (`C1-D6`).
 */
export function packExtraScatterSlots(
  state: Pick<GPURenderState, 'transforms' | 'bounds' | 'renderMeta' | 'texIndices' | 'primParams'>,
  extraSlots: Uint32Array,
  safeCount: number,
  existingStaging: Uint32Array | null,
  existingIndices: Uint32Array | null,
  existingCount: number,
  scatterThreshold: number,
  scratch: ExtraPackScratch = createExtraPackScratch(),
): GpuUploadPlan {
  if (safeCount <= 0) return NO_GPU_UPLOAD;
  scratch.seen.clear();

  let validExisting = 0;
  if (existingIndices && existingCount > 0) {
    for (let i = 0; i < existingCount; i++) {
      const s = existingIndices[i];
      if (s < safeCount && !scratch.seen.has(s)) {
        scratch.seen.add(s);
        validExisting++;
      }
    }
  }

  let extraNew = 0;
  for (let i = 0; i < extraSlots.length; i++) {
    const s = extraSlots[i];
    if (s < safeCount && !scratch.seen.has(s)) {
      scratch.seen.add(s);
      extraNew++;
    }
  }

  const totalCount = validExisting + extraNew;
  if (totalCount === 0) return NO_GPU_UPLOAD;
  const dirtyRatio = totalCount / safeCount;
  if (dirtyRatio > scatterThreshold) {
    return {
      mode: 'full',
      dirtyCount: 0,
      dirtyRatio: 0,
      stagingData: null,
      dirtyIndices: null,
    };
  }

  const neededStaging = totalCount * STAGING_STRIDE;
  if (scratch.staging.length < neededStaging) {
    let cap = Math.max(64, scratch.staging.length);
    while (cap < neededStaging) cap *= 2;
    scratch.staging = new Uint32Array(cap);
  }
  if (scratch.indices.length < totalCount) {
    let cap = Math.max(16, scratch.indices.length);
    while (cap < totalCount) cap *= 2;
    scratch.indices = new Uint32Array(cap);
  }

  const tBits = new Uint32Array(state.transforms.buffer, state.transforms.byteOffset, state.transforms.byteLength >>> 2);
  const bBits = new Uint32Array(state.bounds.buffer, state.bounds.byteOffset, state.bounds.byteLength >>> 2);
  const meta = state.renderMeta;
  const tex = state.texIndices;
  const pBits = state.primParams
    ? new Uint32Array(state.primParams.buffer, state.primParams.byteOffset, state.primParams.byteLength >>> 2)
    : null;

  scratch.seen.clear();
  let outPos = 0;

  if (existingIndices && existingCount > 0) {
    for (let i = 0; i < existingCount; i++) {
      const s = existingIndices[i];
      if (s >= safeCount || scratch.seen.has(s)) continue;
      scratch.seen.add(s);
      scratch.indices[outPos] = s;
      const dst = outPos * STAGING_STRIDE;
      if (existingStaging && (i + 1) * STAGING_STRIDE <= existingStaging.length) {
        const src = i * STAGING_STRIDE;
        for (let w = 0; w < STAGING_STRIDE; w++) {
          scratch.staging[dst + w] = existingStaging[src + w];
        }
      } else {
        packSingleSlot(scratch.staging, dst, s, tBits, bBits, meta, tex, pBits);
      }
      outPos++;
    }
  }

  for (let i = 0; i < extraSlots.length; i++) {
    const s = extraSlots[i];
    if (s >= safeCount || scratch.seen.has(s)) continue;
    scratch.seen.add(s);
    scratch.indices[outPos] = s;
    packSingleSlot(scratch.staging, outPos * STAGING_STRIDE, s, tBits, bBits, meta, tex, pBits);
    outPos++;
  }

  return {
    mode: 'scatter',
    dirtyCount: outPos,
    dirtyRatio: outPos / safeCount,
    stagingData: scratch.staging.subarray(0, outPos * STAGING_STRIDE),
    dirtyIndices: scratch.indices.subarray(0, outPos),
  };
}

function packSingleSlot(
  outStaging: Uint32Array,
  dst: number,
  slot: number,
  tBits: Uint32Array,
  bBits: Uint32Array,
  meta: Uint32Array,
  tex: Uint32Array,
  pBits: Uint32Array | null,
): void {
  const t = slot * 16;
  for (let j = 0; j < 16; j++) outStaging[dst + j] = tBits[t + j];
  const b = slot * 4;
  for (let j = 0; j < 4; j++) outStaging[dst + 16 + j] = bBits[b + j];
  const m = slot * 2;
  outStaging[dst + 20] = meta[m];
  outStaging[dst + 21] = meta[m + 1];
  outStaging[dst + 22] = tex[slot];
  if (pBits) {
    const p = slot * 8;
    for (let j = 0; j < 8; j++) outStaging[dst + 23 + j] = pBits[p + j];
  } else {
    for (let j = 0; j < 8; j++) outStaging[dst + 23 + j] = 0;
  }
  outStaging[dst + 31] = 0;
}

export interface OutlineOptions {
  color: [number, number, number, number];
  width: number;
  styles?: Readonly<Record<number, OutlineStyleOptions>>;
}

export interface Renderer {
  render(
    state: GPURenderState,
    camera: { viewProjection: Float32Array },
    dt?: number,
    forceFullUpload?: boolean,
    extraScatterSlots?: Uint32Array | null,
  ): void;
  readonly textureManager: TextureManager;
  readonly selectionManager: SelectionManager;
  readonly particleSystem: ParticleSystem;
  readonly graph: RenderGraph;
  readonly device: GPUDevice;
  setEntityRenderState?(state: EntityRenderState): void;
  setClearColor?(r: number, g: number, b: number, a?: number): void;
  setViewports?(viewports: readonly CameraViewport[]): void;
  clearViewports?(): void;
  createRenderTarget?(width: number, height: number, opts?: RenderTargetOptions): RenderTargetHandle;
  registerMaterial?(id: number, desc: MaterialDescriptor): void;
  updateMaterialUniforms?(id: number, uniforms: Float32Array | readonly number[]): boolean;
  unregisterMaterial?(id: number): boolean;
  registerPrimitiveType?(typeId: number, wgslSource: string): void;
  createMesh?(data: MeshData, explicitHandle?: number): MeshHandle;
  updateMesh?(handle: number, data: MeshData): boolean;
  destroyMesh?(handle: number): boolean;
  addPostProcessPass?(name: string, wgslSource: string, uniforms?: Float32Array | readonly number[]): void;
  updatePostProcessUniforms?(name: string, uniforms: Float32Array | readonly number[]): boolean;
  removePostProcessPass?(name: string): boolean;
  /**
   * Add a pass the caller owns (a plugin overlay). The renderer runs its
   * `setup()` once, carries it over every graph rebuild (outline/bloom
   * toggle, shader hot-reload) and never destroys it.
   *
   * Validated immediately against the graph of EVERY mode (fxaa-tonemap,
   * outlines, bloom): a duplicate name or a second blind writer of a resource
   * in any of them throws here and adds nothing. The pass then joins the
   * graph only once the GPU has validated its `setup()` — a frame or two
   * later; if the GPU reports errors it is never added, and they are logged.
   * Every add runs `setup()`, so re-adding a removed pass without destroying
   * it first allocates twice.
   * To draw on top of the graph's output, declare 'swapchain' in both
   * `reads` and `writes`. GPU particles are composited after the whole
   * graph, so they still draw over overlays.
   */
  addPass(pass: RenderPass): void;
  /**
   * Detach a pass added with {@link addPass}, WITHOUT destroying it — its
   * owner does that. Names of the renderer's own passes are ignored.
   */
  removePass(name: string): void;
  /**
   * Mode switches (and shader hot-reloads) take effect once the GPU has
   * validated the new graph — a frame or two later. Until then the previous
   * graph keeps drawing; `outlinesEnabled` / `bloomEnabled` report the
   * requested mode at once and fall back if the GPU rejects it (the error is
   * logged). A graph that does not compile throws synchronously instead.
   */
  enableOutlines(options: OutlineOptions): void;
  disableOutlines(): void;
  readonly outlinesEnabled: boolean;
  enableBloom(config?: BloomConfig): void;
  disableBloom(): void;
  readonly bloomEnabled: boolean;
  setPostProcessing(options: PostProcessingOptions): void;
  readonly postProcessing: Required<PostProcessingOptions>;
  readonly msaa?: 1 | 4;
  setMsaa?(samples: 1 | 4): void;
  /**
   * Whether the lit graph is requested. It follows the engine's lighting
   * backend (`LightingAPI.setBackend`, read back from `GPURenderState`) and,
   * like bloom, goes live once the GPU has validated it.
   */
  readonly lightingEnabled: boolean;
  /**
   * Lighting quality (`LightingAPI.setQuality`). `bufferScale`, `shadowSteps`,
   * and `sdfOversize` apply from the next frame (`bufferScale` scales the
   * light buffer in `(0, 1]`, defaulting to `0.5`; `sdfOversize` defaults to
   * `1.0` and pads the SDF symmetrically within `device.limits.maxTextureDimension2D`).
   */
  setLightingQuality(quality: LightingQuality): void;
  /**
   * Hot-reload one shader from new WGSL (dev tool); the GPU validates it
   * before any graph uses it. For the primitives the name is a PIECE —
   * 'prelude', 'quad' (alias 'basic'), 'line', 'msdf-text', 'bezier',
   * 'gradient', 'box-shadow' — and the code is that piece, not a complete
   * module: the six per-type modules and the uber module are recomposed from
   * the pieces. One piece per call, no debounce: an edit spanning two pieces
   * (a prelude rename and its uses) goes live only through the grouped HMR
   * reload, where the pieces are validated together.
   */
  recompileShader(passName: string, shaderCode: string): void;

  /**
   * Whether this device exposes `timestamp-query`. False on drivers that lack
   * it — every profiling call below is then a safe no-op.
   */
  readonly gpuProfilingSupported: boolean;
  /**
   * Start measuring per-pass GPU time. Returns false when unsupported.
   * Read the numbers with {@link getGpuTimings}; quote `averageMs`, not
   * `lastMs`: Chrome rounds timestamps unless started with
   * --enable-webgpu-developer-features or --enable-unsafe-webgpu (see
   * render/gpu-profiler.ts).
   */
  enableGpuProfiling(): boolean;
  disableGpuProfiling(): void;
  /**
   * Per-pass (and per-stage) GPU timings over the last 120 resolved frames.
   * Empty when profiling is off or still warming up. Each entry is an
   * interval, not a cost: passes can overlap, even dependent ones.
   */
  getGpuTimings(): PassTiming[];
  /**
   * The GPU frame span (first pass beginning to last pass end) over the same
   * frames as getGpuTimings(). Passes can overlap on the GPU, even along a
   * dependency chain, so the entries of getGpuTimings() can add up to much
   * more. Null when profiling is off or before the first valid frame.
   */
  getGpuFrameTiming(): GpuFrameTiming | null;
  /**
   * Dev builds only (null otherwise): reads pixels of scene-hdr, the swapchain
   * or a light-buffer layer, and the entity-transforms rows, at the next
   * rendered frame. Behind `engine.debug.probe()` / `readEntityTransforms()`.
   */
  readonly debugProbe: DebugProbe | null;
  /**
   * Dev builds only (null otherwise, like `debugProbe`): the requests of
   * `engine.debug.readTransparentSort()`. It outlives graph swaps; the live
   * TransparentSortPass takes one request per frame.
   */
  readonly sortProbe: TransparentSortProbe | null;
  /** Lazy GPU Color-ID / alpha-aware single-pixel pick (device pixel coordinates, C7.4). */
  gpuPick?(x: number, y: number, alphaThreshold?: number): Promise<number | null>;
  /** Lazy GPU Color-ID / alpha-aware rectangle pick (device pixel coordinates, C7.4). */
  gpuPickRect?(request: GpuPickRequest): Promise<number[]>;
  /** Configured GPU slot capacity (`normalizeMaxEntities(config.maxEntities)`). */
  readonly maxEntities?: number;
  /** Current total GPU buffer bytes allocated for entity SoA, cull, sort, scatter, and selection. */
  readonly gpuBufferBytes?: number;
  /** Current total GPU texture bytes allocated across tiers and standalone/dynamic slots. */
  readonly gpuTextureBytes?: number;
  /** Number of draw calls issued during the most recent forward pass (C10.4). */
  readonly lastDrawCalls?: number;

  destroy(): void;
}

export interface AcquiredWebGpuDevice {
  readonly adapter: GPUAdapter;
  readonly device: GPUDevice;
  readonly compressedFormat: GPUTextureFormat | null;
  readonly useSubgroups: boolean;
  readonly hasSubgroupId: boolean;
  readonly timestampSupported: boolean;
  readonly indirectFirstInstanceSupported?: boolean;
  readonly storageOffsetAlignmentBytes?: number;
}

/**
 * Acquire a WebGPU adapter and device cleanly without touching any canvas.
 * Mode A calls this in Phase 1 (`prepare`) before `transferControlToOffscreen()`.
 */
export async function acquireWebGpuDevice(
  powerPreference?: GPUPowerPreference,
): Promise<AcquiredWebGpuDevice> {
  if (typeof navigator === 'undefined' || !navigator.gpu) {
    throw new WebGpuUnavailableError('unsupported');
  }
  let adapter: GPUAdapter | null;
  try {
    adapter = await navigator.gpu.requestAdapter(
      powerPreference ? { powerPreference } : undefined,
    );
  } catch (err) {
    throw new WebGpuUnavailableError('adapter-unavailable', 'No WebGPU adapter', { cause: err });
  }
  if (!adapter) throw new Error("No WebGPU adapter");
  const adapterDescription = describeAdapter(adapter.info);
  if (adapterDescription.fallback) console.warn(adapterDescription.message);
  else console.info(adapterDescription.message);

  // Detect compression support from adapter
  const compressedFormat = detectCompressedFormat(adapter.features);

  // Detect subgroup support from adapter
  const subgroupSupport = detectSubgroupSupport(adapter.features);

  const requiredFeatures = selectDeviceFeatures(adapter.features, compressedFormat, subgroupSupport.supported);

  let device: GPUDevice;
  let useSubgroups = subgroupSupport.supported;
  try {
    device = await adapter.requestDevice({
      requiredFeatures: requiredFeatures.length > 0 ? requiredFeatures : undefined,
    });
  } catch {
    // Feature request failed — retry without the features the engine can do without.
    useSubgroups = false;
    const fallbackFeatures = retryDeviceFeatures(requiredFeatures);
    try {
      device = await adapter.requestDevice({
        requiredFeatures: fallbackFeatures.length > 0 ? fallbackFeatures : undefined,
      });
    } catch (err) {
      throw new WebGpuUnavailableError(
        'adapter-unavailable',
        err instanceof Error ? err.message : 'Failed to acquire WebGPU device',
        { cause: err },
      );
    }
  }

  // Derived from the *device*, never the adapter. The fallback path above drops
  // `timestamp-query` from the request, so an adapter that advertises the
  // feature can still hand back a device without it. Trusting the adapter here
  // would build a profiler on a device that cannot serve one, and
  // `createQuerySet({ type: 'timestamp' })` fails inside createRenderer — the
  // whole renderer goes down, not just profiling.
  const timestampSupported = GpuProfiler.isSupported(device.features);
  const indirectFirstInstanceSupported = device.features.has('indirect-first-instance');
  const storageOffsetAlignmentBytes = Math.max(256, device.limits?.minStorageBufferOffsetAlignment ?? 256);

  const firstInstanceWarning = indirectFirstInstanceWarning(device.features);
  if (firstInstanceWarning) console.warn(firstInstanceWarning);

  // `useSubgroups` drives only the cull shader, whose multi-width subgroup path
  // supports valid WebGPU subgroup sizes in [4, 128]. The device keeps the feature either way.
  if (useSubgroups && !subgroupCullSupported(adapter.info)) {
    useSubgroups = false;
    console.info('[Hyperion] Cull: atomic path (adapter reported missing or unsupported subgroup size range)');
  }

  return {
    adapter,
    device,
    compressedFormat,
    useSubgroups,
    hasSubgroupId: subgroupSupport.hasSubgroupId,
    timestampSupported,
    indirectFirstInstanceSupported,
    storageOffsetAlignmentBytes,
  };
}

export function wireDeviceLostHandler(
  device: GPUDevice,
  onDeviceLost: ((reason: string) => void) | undefined,
  isDestroyed: () => boolean,
): void {
  device.lost.then((info) => {
    if (isDestroyed() && info.reason === 'destroyed') return;
    const reason = info.message || info.reason || 'unknown';
    console.error(`[Hyperion] GPU device lost: ${reason}`);
    onDeviceLost?.(reason);
  });
}

export async function createRenderer(
  canvas: HTMLCanvasElement | OffscreenCanvas,
  onDeviceLost?: (reason: string) => void,
  scatterThreshold?: number,
  preAcquired?: AcquiredWebGpuDevice,
  maxEntities: number = MAX_GPU_ENTITIES,
  powerPreference?: GPUPowerPreference,
  alphaMode: CanvasAlphaMode = 'opaque',
  clearColor?: readonly [number, number, number, number],
  msaa: 1 | 4 = 1,
): Promise<Renderer> {
  const gpuCap = normalizeMaxEntities(maxEntities);
  // --- 1. Initialize WebGPU ---
  const acquired = preAcquired ?? (await acquireWebGpuDevice(powerPreference));
  const { device, compressedFormat, useSubgroups, hasSubgroupId, timestampSupported } = acquired;
  const indirectFirstInstance = acquired.indirectFirstInstanceSupported ?? device.features.has('indirect-first-instance');
  const storageOffsetAlignmentBytes = Math.max(
    256,
    acquired.storageOffsetAlignmentBytes ?? device.limits?.minStorageBufferOffsetAlignment ?? 256,
  );
  const bucketRegionStride = indirectFirstInstance
    ? gpuCap
    : alignBucketRegionStride(gpuCap, storageOffsetAlignmentBytes);

  let destroyed = false;
  let deviceLost = false;
  wireDeviceLostHandler(device, (reason) => {
    deviceLost = true;
    onDeviceLost?.(reason);
  }, () => destroyed);

  try {
  const context = canvas.getContext("webgpu");
  if (!context) throw new Error('Failed to acquire WebGPU canvas context');
  const format = navigator.gpu.getPreferredCanvasFormat();
  const resolvedAlphaMode: CanvasAlphaMode = alphaMode === 'premultiplied' ? 'premultiplied' : 'opaque';
  context.configure({ device, format, alphaMode: resolvedAlphaMode });
  const dev = typeof __DEV__ !== 'undefined' && __DEV__;
  // Dev builds: set once a probe asks for the swapchain, which is then
  // reconfigured with TEXTURE_BINDING. Never before, so GPU times measured in
  // a dev session run on the production canvas configuration.
  let swapchainSampled = false;

  // --- 2. Create TextureManager + SelectionManager ---
  const textureManager = new TextureManager(device, { compressedFormat });
  const selectionManager = new SelectionManager(gpuCap);

  // --- 3. Create shared GPU buffers in ResourcePool ---
  const resources = new ResourcePool();

  const transformsBuffer = device.createBuffer({
    size: gpuCap * 16 * 4,
    // COPY_SRC in dev builds: engine.debug.readEntityTransforms reads it back.
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | (dev ? GPUBufferUsage.COPY_SRC : 0),
  });
  resources.setBuffer('entity-transforms', transformsBuffer);
  const debugProbe = dev ? new DebugProbe(device, pixelProbeShaderCode) : null;
  // Built with the pixel probe, dev only. It must exist before the graph
  // factories below: the scene factory hands it to every TransparentSortPass.
  const sortProbe = debugProbe ? new TransparentSortProbe(device, gpuCap) : null;
  const gpuPicker = new GpuPicker(device, pickIdShaderCode);

  const boundsBuffer = device.createBuffer({
    size: gpuCap * 4 * 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  resources.setBuffer('entity-bounds', boundsBuffer);

  const visibleIndicesBuffer = device.createBuffer({
    size: TOTAL_DRAW_BUCKETS * bucketRegionStride * 4,  // 24 regions x bucketRegionStride x u32
    usage: GPUBufferUsage.STORAGE,
  });
  resources.setBuffer('visible-indices', visibleIndicesBuffer);

  const indirectArgsBuffer = device.createBuffer({
    size: INDIRECT_BUFFER_SIZE,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST,
  });
  resources.setBuffer('indirect-args', indirectArgsBuffer);

  const texIndicesBuffer = device.createBuffer({
    size: gpuCap * 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  resources.setBuffer('tex-indices', texIndicesBuffer);

  const renderMetaBuffer = device.createBuffer({
    size: gpuCap * 2 * 4,  // 2 u32/entity
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  resources.setBuffer('render-meta', renderMetaBuffer);

  const primParamsBuffer = device.createBuffer({
    size: gpuCap * 8 * 4,  // 8 f32/entity
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  resources.setBuffer('prim-params', primParamsBuffer);

  // Selection mask buffer (P6b lazy): allocated on first enableOutlines().
  let selectionMaskBuffer: GPUBuffer | null = null;
  const ensureSelectionMaskBuffer = (): GPUBuffer => {
    if (selectionMaskBuffer) return selectionMaskBuffer;
    selectionMaskBuffer = device.createBuffer({
      size: gpuCap * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    resources.setBuffer('selection-mask', selectionMaskBuffer);
    selectionManager.markDirty();
    return selectionMaskBuffer;
  };

  // Slot -> external id (phase 5b §4.3): the transparent sort breaks z ties
  // by id. Renderer-owned like every pool buffer: graph swaps and hot-reload
  // probes re-run their passes' setup(), so a pass-owned buffer would come
  // back empty while `uploadedIdsGeneration` still said "uploaded".
  const entityIdsBuffer = device.createBuffer({
    size: gpuCap * 4,
    // COPY_SRC in dev builds (design §4.3), like entity-transforms.
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | (dev ? GPUBufferUsage.COPY_SRC : 0),
    label: 'entity-ids',
  });
  resources.setBuffer('entity-ids', entityIdsBuffer);

  // Transparent sort (Phase 5b + P6b lazy). Starts as a 4-byte placeholder so
  // ForwardPass.setup() validates cleanly without allocating gpuCap * 4 B upfront.
  // Promoted to gpuCap * 4 B on the first frame with transparentCount > 0.
  let transparentOrderBuffer = device.createBuffer({
    label: 'transparent-order-placeholder',
    size: 4,
    usage: GPUBufferUsage.STORAGE | (dev ? GPUBufferUsage.COPY_SRC : 0),
  });
  let transparentOrderAllocated = false;
  resources.setBuffer('transparent-order', transparentOrderBuffer);
  const transparentArgsBuffer = device.createBuffer({
    label: 'transparent-args',
    size: SORT_HEADER_BYTES,  // draw args, dispatch args at 20 B, raw/limit/overflow/stamp
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
      | (dev ? GPUBufferUsage.COPY_SRC : 0),
  });
  resources.setBuffer('transparent-args', transparentArgsBuffer);

  // --- 4. Populate texture views + sampler in ResourcePool ---
  // A tier that grows replaces its view and destroys the old texture, so the
  // pool is refreshed on every growth; every TextureTierBinding (ForwardPass,
  // OccluderSeedStage, LightAccumStage) rebinds when it sees it.
  const texTableFallbackBuffer = textureManager.getTexTableBuffer() === null
    ? device.createBuffer({
        size: 16,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        label: 'tex-table-fallback',
      })
    : null;
  resources.setBuffer('tex-table', textureManager.getTexTableBuffer() ?? texTableFallbackBuffer!);
  const registerTextureViews = (): void => {
    for (let tier = 0; tier < 4; tier++) {
      resources.setTextureView(`tier${tier}`, textureManager.getTierView(tier));
      resources.setTextureView(`ovf${tier}`, textureManager.getOverflowTierView(tier));
    }
    for (let slot = 0; slot < MAX_STANDALONE_SLOTS; slot++) {
      resources.setTextureView(`ext${slot}`, textureManager.getExtView(slot));
    }
  };
  registerTextureViews();
  textureManager.onViewsChanged = registerTextureViews;
  resources.setSampler('texSampler', textureManager.getSampler());
  resources.setSampler('texSamplerNearest', textureManager.getNearestSampler());
  resources.setSampler('texSamplerRepeat', textureManager.getRepeatSampler());
  resources.setSampler('texSamplerMirror', textureManager.getMirrorSampler());
  resources.setSampler('texSamplerAniso', textureManager.getAnisoSampler());
  resources.setSampler('texSamplerRepeatAniso', textureManager.getRepeatAnisoSampler());

  // --- 5. Create intermediate scene-hdr texture for post-processing ---
  const initWidth = Math.max(1, Math.floor(canvas.width || 1));
  const initHeight = Math.max(1, Math.floor(canvas.height || 1));
  let sceneHdrTexture = device.createTexture({
    size: { width: initWidth, height: initHeight },
    format: SCENE_HDR_FORMAT,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    label: 'scene-hdr',
  });
  resources.setTextureView('scene-hdr', sceneHdrTexture.createView());
  let sceneHdrWidth = initWidth;
  let sceneHdrHeight = initHeight;

  // --- 6. Per-instance shader registry and base pass state ---
  const shaders = createShaderRegistry({
    cullSubgroupConfig: {
      useSubgroups,
      subgroupSize: acquired.adapter?.info?.subgroupMinSize ?? 32,
      useSubgroupId: useSubgroups && hasSubgroupId,
    },
  });

  // --- 6b. ScatterPass & TransparentSortPass state ---
  let scatterPass: ScatterPass | null = null;
  let transparentSortPass: TransparentSortPass | null = null;
  const resolvedScatterThreshold = scatterThreshold ?? 0.3;

  // --- 7. GPU profiler state ---
  // Constructed on the first enableGpuProfiling(), never here, so that the
  // "costs nothing when off" claim in gpu-profiler.ts holds literally: until
  // someone asks for timings there is no query set and no readback buffer.
  // Once built it is re-attached on every graph swap (onSwap) and reset there:
  // the window restarts after an outline/bloom toggle or a shader hot-reload,
  // so no mean mixes two graphs; only the object and its discard counters
  // survive.
  let gpuProfiler: GpuProfiler | null = null;
  let gpuProfilingEnabled = false;

  // --- 7b. Create GPU particle system (standalone, outside RenderGraph) ---
  const particleSystem = new ParticleSystem(device);
  particleSystem.setupPipelines(shaders.particleSimulate, shaders.particleRender, SCENE_HDR_FORMAT);

  // --- 8a. Bloom & Outline state ---
  // BloomPass and OutlinePass manage their own intermediate textures per-pass.
  let outlinePass: OutlinePass | null = null;

  // --- 8b'. Lighting state ---
  // LightGroupsPass owns its textures (seed, SDF ping-pong, the light-buffer
  // array) and sizes them every frame: nothing to allocate here.
  let lightingQuality: LightingQuality = { ...DEFAULT_LIGHTING_QUALITY };
  const reportedQuality = new Set<keyof LightingQuality>();
  let warnedMultiBitReceiver = false;
  let warnedShadowedGlobalLight = false;
  let warnedClampedOversize = false;
  // Round step 8: once per renderer, dev builds, when a listed sprite light
  // has stayed without a texture for UNTEXTURED_SPRITE_MS of lit time with no
  // texture load in flight, each light timed on its own (untexturedSpriteKeys):
  // a load in flight pauses the count (a texture still loading is no fault,
  // and loads elsewhere do not hide a missing one), and so does a frame
  // without the lit graph.
  const untexturedSpriteWarning = persistentWarning(UNTEXTURED_SPRITE_MS);
  // Round step 8 (sub-decision 4 (c)): the texture arrays' used layers, one
  // buffer refreshed in every frame's FrameState (textureLayerCounts).
  const textureLayersUsed = new Uint16Array(8);

  // --- 8b''. Transparent sort inputs (phase 5b §4.2-4.3) ---
  // Closure locals, not pass state: they must survive graph swaps and the
  // hot-reload probes. NaN never equals a generation, so the first frame
  // uploads the entity ids; a renderer ever put back under a re-initialised
  // engine (whose generation restarts at 0) must reset this marker to NaN.
  let uploadedIdsGeneration = NaN;
  let gpuInitialized = false;
  let hasUploadedFullBaseline = false;
  let frameStamp = 0; // the first render() stamps 1
  let warnedMissingSortInputs = false;
  let warnedOverCapacity = false;
  let warnedShortEntityIds = false;
  let activeEntityRenderState: EntityRenderState | undefined;

  // --- 8c. RenderGraph ---
  // RenderGraphHost owns the graph: a new one goes live only once the GPU has
  // validated it, and plugin overlays are validated against every mode
  // (graph-host.ts). GraphRequests owns what the caller asked for and shader
  // hot-reload (graph-requests.ts).
  const BASE_MODE: GraphMode = { outlines: false, bloom: false, lighting: false };
  const gpuValidation = createGpuValidation(device);
  let forwardPass: ForwardPass | null = null;
  let bloomPass: BloomPass | null = null;
  let finalCompositePass: FXAATonemapPass | null = null;
  let activeClearColor: readonly [number, number, number, number] | undefined = clearColor
    ? [clearColor[0], clearColor[1], clearColor[2], clearColor[3]]
    : (resolvedAlphaMode === 'premultiplied' ? [0, 0, 0, 0] : undefined);
  let activeViewports: readonly CameraViewport[] | undefined;
  let activeMsaa: 1 | 4 = msaa === 4 ? 4 : 1;
  const renderTargetManager = new RenderTargetManager(device, textureManager);
  const materialRegistry = new MaterialRegistry();
  const meshManager = new MeshManager();
  meshManager.attachDevice(device);
  materialRegistry.configureSources(shaders.primitivePieces.prelude, shaders.primitivePieces.libraries[0] ?? '');
  const customPrimitiveSources = new Map<number, string>();
  const customPostPasses = new Map<string, CustomPostProcessPass>();
  const postProcessingConfig: Required<PostProcessingOptions> = {
    fxaa: true,
    tonemapping: 'none',
  };
  // Read by onSwap, which first runs inside the RenderGraphHost constructor —
  // before this is assigned.
  let graphRequests: GraphRequests<OutlineOptions, BloomConfig> | undefined;

  const makeScatterPass = () => new ScatterPass(shaders.scatter);
  const makeCullPass = () => new CullPass(gpuCap, {
    shaderSource: shaders.cull,
    subgroupConfig: shaders.cullSubgroupConfig,
    indirectFirstInstance,
    storageOffsetAlignmentBytes,
    bucketRegionStride,
  });
  const makeTransparentSortPass = (probeArg: TransparentSortProbe | null) =>
    new TransparentSortPass(probeArg, gpuCap, { gatherSource: shaders.transparentGather, sortSource: shaders.transparentSort });
  const makeForwardPass = (lit = false) => new ForwardPass({
    lit,
    shaders,
    sampleCount: activeMsaa,
    indirectFirstInstance,
    bucketRegionStride,
  });
  const makeOutlinePass = () =>
    new OutlinePass({
      seedSource: shaders.outlineSeed,
      jfaSource: shaders.outlineJfa,
      compositeSource: shaders.outlineComposite,
      indirectFirstInstance,
      bucketRegionStride,
    });
  const makeBloomPass = (cfg?: BloomConfig) => new BloomPass(cfg, shaders.bloom);
  const makeFxaaPass = () => new FXAATonemapPass(shaders.fxaaTonemap);
  const makeLightGroupsPass = () =>
    new LightGroupsPass(shaders.primitiveSources, { sdfSource: shaders.sdfJfa, accumSource: shaders.lightAccum });

  /** Constructs the passes of one graph. No GPU work: see GraphPassFactories. */
  const graphFactories: GraphPassFactories = {
    // The sort sits between the cull (its input regions) and the forward pass
    // (which reads its order, and so keeps it alive).
    scene: (mode) => [makeScatterPass(), makeCullPass(), makeTransparentSortPass(sortProbe), makeForwardPass(mode.lighting)],
    outline() {
      ensureSelectionMaskBuffer();
      const pass = makeOutlinePass();
      const options = graphRequests?.requested.outlineOptions;
      if (options) {
        pass.outlineColor = options.color;
        pass.outlineWidth = options.width;
        pass.styles = options.styles;
      }
      return [pass];
    },
    bloom: () => makeBloomPass(graphRequests?.requested.bloomConfig),
    fxaaTonemap: () => {
      const pass = makeFxaaPass();
      pass.configure(postProcessingConfig);
      pass.setPreserveAlpha(resolvedAlphaMode === 'premultiplied');
      return pass;
    },
    // Seed, SDF and accumulation of every light group, in one node. Backend 'gi' adds RadianceCascadesPass.
    lighting: (mode) => mode?.gi
      ? [makeLightGroupsPass(), new RadianceCascadesPass(shaders.radianceCascades)]
      : [makeLightGroupsPass()],
    // C5.4: GPU particles run on linear scene-hdr before bloom/outline/fxaa-tonemap.
    particles: () => new ParticlePass(particleSystem),
  };

  const syncForwardExtensions = (fwd: ForwardPass | null): void => {
    if (!fwd) return;
    fwd.setMeshManager(meshManager);
    fwd.configureCustomSources(shaders.primitivePieces.prelude, shaders.primitivePieces.libraries[0] ?? '');
    const g3 = fwd.getGroup3Resources();
    if (g3) {
      materialRegistry.attachDevice(
        device,
        g3.bindGroupLayout3,
        g3.defaultTextureView,
        g3.materialSampler,
        (handle) => textureManager.get2DView(handle),
        (msg) => console.error(msg),
      );
    }
    for (const [typeId, wgsl] of customPrimitiveSources) {
      fwd.registerPrimitiveType(typeId, wgsl, (msg) => console.error(msg));
    }
  };

  const host = new RenderGraphHost({
    factories: graphFactories,
    setup: (pass) => pass.setup(device, resources),
    prepare: () => {},
    validation: gpuValidation,
    onSwap(graph, owned) {
      scatterPass = owned.find((p): p is ScatterPass => p instanceof ScatterPass) ?? null;
      transparentSortPass = owned.find((p): p is TransparentSortPass => p instanceof TransparentSortPass) ?? null;
      forwardPass = owned.find((p): p is ForwardPass => p instanceof ForwardPass) ?? null;
      outlinePass = owned.find((p): p is OutlinePass => p instanceof OutlinePass) ?? null;
      bloomPass = owned.find((p): p is BloomPass => p instanceof BloomPass) ?? null;
      finalCompositePass = owned.find((p): p is FXAATonemapPass => p instanceof FXAATonemapPass) ?? null;
      syncForwardExtensions(forwardPass);
      if (finalCompositePass) {
        finalCompositePass.configure(postProcessingConfig);
        finalCompositePass.setPreserveAlpha(resolvedAlphaMode === 'premultiplied');
      }
      // Options set while this graph was pending went to the old live pass.
      const wanted = graphRequests?.requested;
      if (wanted?.outlineOptions && outlinePass) {
        outlinePass.outlineColor = wanted.outlineOptions.color;
        outlinePass.outlineWidth = wanted.outlineOptions.width;
        outlinePass.styles = wanted.outlineOptions.styles;
      }
      if (wanted && bloomPass) bloomPass.configure(wanted.bloomConfig);
      // The graph object is new; re-attach the profiler and drop the history,
      // which measured a different set of passes.
      if (gpuProfilingEnabled && gpuProfiler) {
        graph.setProfiler(gpuProfiler);
        gpuProfiler.reset();
      }
    },
    onError: (message) => console.error(message),
  }, BASE_MODE);

  /** Set up, then destroy, throwaway passes: compiles their shaders and pipelines on this device. */
  const probe = (make: () => RenderPass | RenderPass[]) => (): void => {
    const passes = [make()].flat();
    try {
      for (const pass of passes) pass.setup(device, resources);
    } finally {
      for (const pass of passes) pass.destroy();
    }
  };
  const inEveryMode = (): boolean => true;
  const inOutlineMode = (m: GraphMode): boolean => m.outlines;
  const inBloomMode = (m: GraphMode): boolean => m.bloom;
  const inLightingMode = (m: GraphMode): boolean => m.lighting;
  const outlineProbe = probe(makeOutlinePass);
  const compilePrimitives = probe(() => [makeForwardPass(), makeLightGroupsPass()]);
  const primitiveProbe = (): void => {
    assertPiecesNotEmpty(shaders.primitivePieces);
    compilePrimitives();
  };
  const pieceSlot = (read: () => string, store: (src: string) => void): ShaderSlot => ({
    read,
    write: (src) => {
      store(src);
      shaders.publishPrimitiveShaders();
    },
    probe: primitiveProbe,
    usedBy: inEveryMode,
  });
  const primitiveSlots: Record<string, ShaderSlot> = {
    prelude: pieceSlot(() => shaders.primitivePieces.prelude, (src) => { shaders.primitivePieces.prelude = src; }),
  };
  for (const lib of PRIMITIVE_LIBRARIES) {
    primitiveSlots[lib.name] = pieceSlot(
      () => shaders.primitivePieces.libraries[lib.type],
      (src) => { shaders.primitivePieces.libraries[lib.type] = src; },
    );
  }
  const shaderSlots: Record<string, ShaderSlot> = {
    cull: {
      read: () => shaders.cull,
      write: (src) => { shaders.cull = src; },
      prepare: (src) => prepareShaderSource(src, useSubgroups, useSubgroups && hasSubgroupId),
      probe: probe(makeCullPass),
      usedBy: inEveryMode,
    },
    ...primitiveSlots,
    scatter: {
      read: () => shaders.scatter,
      write: (src) => { shaders.scatter = src; },
      probe: probe(makeScatterPass),
      usedBy: inEveryMode,
    },
    // A throwaway TransparentSortPass compiles both modules (4 pipelines) and
    // binds the pool buffers, which already exist: it writes nothing there.
    'transparent-gather': {
      read: () => shaders.transparentGather,
      write: (src) => { shaders.transparentGather = src; },
      probe: probe(() => makeTransparentSortPass(null)),
      usedBy: inEveryMode,
    },
    'transparent-sort': {
      read: () => shaders.transparentSort,
      write: (src) => { shaders.transparentSort = src; },
      probe: probe(() => makeTransparentSortPass(null)),
      usedBy: inEveryMode,
    },
    'fxaa-tonemap': {
      read: () => shaders.fxaaTonemap,
      write: (src) => { shaders.fxaaTonemap = src; },
      probe: probe(makeFxaaPass),
      usedBy: inEveryMode,
    },
    'selection-seed': {
      read: () => shaders.outlineSeed,
      write: (src) => { shaders.outlineSeed = src; },
      probe: outlineProbe,
      usedBy: inOutlineMode,
    },
    jfa: {
      read: () => shaders.outlineJfa,
      write: (src) => { shaders.outlineJfa = src; },
      probe: outlineProbe,
      usedBy: inOutlineMode,
    },
    'outline-composite': {
      read: () => shaders.outlineComposite,
      write: (src) => { shaders.outlineComposite = src; },
      probe: outlineProbe,
      usedBy: inOutlineMode,
    },
    bloom: {
      read: () => shaders.bloom,
      write: (src) => { shaders.bloom = src; },
      probe: probe(() => makeBloomPass()),
      usedBy: inBloomMode,
    },
    // LightGroupsPass's setup compiles every stage: both SDF pipelines
    // (LOAD_PASS on and off), the accumulation and the occluder pipelines.
    'sdf-jfa': {
      read: () => shaders.sdfJfa,
      write: (src) => { shaders.sdfJfa = src; },
      probe: probe(makeLightGroupsPass),
      usedBy: inLightingMode,
    },
    'light-accum': {
      read: () => shaders.lightAccum,
      write: (src) => { shaders.lightAccum = src; },
      probe: probe(makeLightGroupsPass),
      usedBy: inLightingMode,
    },
  };

  const requests = new GraphRequests<OutlineOptions, BloomConfig>({
    host,
    validation: gpuValidation,
    slots: shaderSlots,
    applyOutlineOptions(options) {
      if (!outlinePass) return;
      outlinePass.outlineColor = options.color;
      outlinePass.outlineWidth = options.width;
      outlinePass.styles = options.styles;
    },
    applyBloomConfig: (config) => bloomPass?.configure(config),
    log: console,
  });
  graphRequests = requests;

  // The lighting backend lives in WASM and arrives with every frame's state.
  // A throw here would escape render() and stop the RAF loop for good.
  const followBackend = followLightingBackend((lit, gi = false) => {
    try {
      requests.setLighting(lit, gi);
    } catch (err) {
      console.error(`[Hyperion] Lighting could not be ${lit ? (gi ? 'enabled (gi)' : 'enabled') : 'disabled'}:`, err);
    }
  }, (message) => console.warn(message));

  /**
   * Particles live outside the RenderGraph. Same rule as GraphRequests: each
   * stage's new pipelines are built into locals, validated by the GPU, and
   * installed (rebinding every emitter) only on a clean verdict — the ones in
   * use are never replaced by something that has not compiled.
   */
  const particleReloads = { simulate: 0, render: 0 };
  function reloadParticleShader(stage: 'simulate' | 'render', code: string): void {
    let built: Partial<ParticlePipelines> = {};
    let verdict: Promise<string[]>;
    try {
      verdict = gpuValidation.run(() => {
        built = stage === 'simulate'
          ? particleSystem.buildSimulate(code)
          : particleSystem.buildRender(code, SCENE_HDR_FORMAT);
      });
    } catch (err) {
      console.error(`[Hyperion] Shader "particle-${stage}" did not compile — keeping the previous source:`, err);
      return;
    }
    const version = ++particleReloads[stage];
    void verdict.then((messages) => {
      if (version !== particleReloads[stage]) return; // a newer reload of this stage owns it
      if (messages.length > 0) {
        console.error(
          `[Hyperion] Shader "particle-${stage}" rejected by the GPU — keeping the previous source:\n${messages.join('\n')}`,
        );
        return;
      }
      particleSystem.installPipelines(built);
      if (stage === 'simulate') shaders.particleSimulate = code;
      else shaders.particleRender = code;
      console.log(`[Hyperion] Shader "particle-${stage}" hot-reloaded`);
    });
  }

  let cancelPieceReloads = (): void => {};
  const extraPackScratch = createExtraPackScratch();

  // --- 9. Build the Renderer object ---
  const rendererObj: Renderer = {
    textureManager,
    selectionManager,
    particleSystem,

    get graph() { return host.graph; },
    get device() { return device; },

    setEntityRenderState(state: EntityRenderState): void {
      activeEntityRenderState = state;
    },

    setClearColor(r: number, g: number, b: number, a = 1): void {
      activeClearColor = [r, g, b, a];
    },

    setViewports(viewports: readonly CameraViewport[]): void {
      activeViewports = viewports.map((vp) => ({
        x: vp.x,
        y: vp.y,
        width: vp.width,
        height: vp.height,
        ...(vp.camera ? { camera: vp.camera } : {}),
        ...(vp.viewProjection ? { viewProjection: new Float32Array(vp.viewProjection) } : {}),
      }));
    },

    clearViewports(): void {
      activeViewports = undefined;
    },

    createRenderTarget(width: number, height: number, opts?: RenderTargetOptions): RenderTargetHandle {
      return renderTargetManager.create(width, height, opts);
    },

    registerMaterial(id: number, desc: MaterialDescriptor): void {
      forwardPass?.invalidateMaterialPipelines(id);
      materialRegistry.register(id, desc);
    },

    updateMaterialUniforms(id: number, uniforms: Float32Array | readonly number[]): boolean {
      return materialRegistry.updateUniforms(id, uniforms);
    },

    unregisterMaterial(id: number): boolean {
      forwardPass?.invalidateMaterialPipelines(id);
      return materialRegistry.unregister(id);
    },

    registerPrimitiveType(typeId: number, wgslSource: string): void {
      if (!Number.isInteger(typeId) || typeId < 64 || typeId > 127) {
        throw new RangeError(`Plugin primitive type must be an integer in 64..127, got ${String(typeId)}`);
      }
      customPrimitiveSources.set(typeId, wgslSource);
      forwardPass?.registerPrimitiveType(typeId, wgslSource, (msg) => console.error(msg));
    },

    createMesh(data: MeshData, explicitHandle?: number): MeshHandle {
      return meshManager.create(data, explicitHandle);
    },

    updateMesh(handle: number, data: MeshData): boolean {
      return meshManager.update(handle, data);
    },

    destroyMesh(handle: number): boolean {
      return meshManager.destroy(handle);
    },

    addPostProcessPass(name: string, wgslSource: string, uniforms?: Float32Array | readonly number[]): void {
      const existing = customPostPasses.get(name);
      if (existing) {
        try { host.removeExternal(name); } catch {}
        existing.destroy();
        customPostPasses.delete(name);
      }
      const pass = new CustomPostProcessPass(name, wgslSource, uniforms);
      customPostPasses.set(name, pass);
      try {
        host.addExternal(pass);
      } catch (err) {
        customPostPasses.delete(name);
        pass.destroy();
        throw err;
      }
    },

    updatePostProcessUniforms(name: string, uniforms: Float32Array | readonly number[]): boolean {
      const pass = customPostPasses.get(name);
      if (!pass) return false;
      pass.updateUniforms(uniforms);
      return true;
    },

    removePostProcessPass(name: string): boolean {
      const pass = customPostPasses.get(name);
      if (!pass) return false;
      customPostPasses.delete(name);
      host.removeExternal(name);
      pass.destroy();
      return true;
    },

    addPass(pass: RenderPass): void {
      if (pass instanceof LineBatchPass) {
        pass.setShaderSource(shaders.debugLine);
      }
      host.addExternal(pass);
    },

    removePass(name: string): void {
      host.removeExternal(name);
    },

    get outlinesEnabled(): boolean {
      return requests.requested.mode.outlines;
    },

    enableOutlines(options: OutlineOptions): void {
      ensureSelectionMaskBuffer();
      requests.enableOutlines(options);
    },

    disableOutlines(): void {
      requests.disableOutlines();
    },

    get bloomEnabled(): boolean {
      return requests.requested.mode.bloom;
    },

    get lightingEnabled(): boolean {
      return requests.requested.mode.lighting;
    },

    setLightingQuality(quality: LightingQuality): void {
      const resized = quality.sdfOversize !== lightingQuality.sdfOversize || quality.bufferScale !== lightingQuality.bufferScale;
      lightingQuality = { ...quality };
      if (resized && gpuProfilingEnabled) {
        gpuProfiler?.reset();
      }
      const fresh = unsupportedLightingQuality(quality).filter((key) => !reportedQuality.has(key));
      if (fresh.length > 0) {
        for (const key of fresh) reportedQuality.add(key);
        console.warn(
          `[Hyperion] Lighting quality ${fresh.join(', ')} not supported yet: ` +
          'defaulting unsupported fields to their baseline behaviour.',
        );
      }
    },

    enableBloom(config?: BloomConfig): void {
      requests.enableBloom(config);
    },

    disableBloom(): void {
      requests.disableBloom();
    },

    get postProcessing(): Required<PostProcessingOptions> {
      return { ...postProcessingConfig };
    },

    setPostProcessing(options: PostProcessingOptions): void {
      if (options.fxaa !== undefined) postProcessingConfig.fxaa = options.fxaa;
      if (options.tonemapping !== undefined) postProcessingConfig.tonemapping = options.tonemapping;
      finalCompositePass?.configure(postProcessingConfig);
    },

    get msaa(): 1 | 4 {
      return activeMsaa;
    },

    setMsaa(samples: 1 | 4): void {
      const next: 1 | 4 = samples === 4 ? 4 : 1;
      if (next === activeMsaa) return;
      activeMsaa = next;
      forwardPass?.setSampleCount(next);
    },

    recompileShader(passName: string, shaderCode: string): void {
      switch (passName) {
        case 'debug-line':
          shaders.debugLine = shaderCode;
          // No renderer-owned pass uses it, so there is nothing to rebuild.
          // Overlays added to this renderer from now on receive this shader source.
          console.log(`[Hyperion] Shader "${passName}" updated — applies to overlays added from now on`);
          return;
        case 'particle-simulate':
          reloadParticleShader('simulate', shaderCode);
          return;
        case 'particle-render':
          reloadParticleShader('render', shaderCode);
          return;
      }
      // 'basic' is the quad library's old file name (basic.wgsl): an alias, so
      // both names share one slot, one good source and one reload version.
      void requests.reloadShader(passName === 'basic' ? 'quad' : passName, shaderCode);
    },

    render(state: GPURenderState, camera: { viewProjection: Float32Array }, dt?: number, forceFullUpload = false, extraScatterSlots?: Uint32Array | null) {
      if (deviceLost || destroyed) return;
      if (textureManager.hasPendingStreams?.()) {
        void textureManager.tickStreaming?.();
      }
      frameStamp = nextFrameStamp(frameStamp);
      followBackend(state.lightingBackend);
      if (dev && !warnedMissingSortInputs) {
        const missing = missingSortInputs(state);
        if (missing.length > 0) {
          warnedMissingSortInputs = true;
          console.warn(`[Hyperion] The render state lacks ${missing.join(' and ')} (a WASM build older than phase 5b, or a transport site that drops it): the transparent sort is sized from entityCount and the entity ids are uploaded every frame.`);
        }
      }
      if (!warnedOverCapacity) {
        const overCapacity = overCapacityWarning(state.entityCount, gpuCap);
        if (overCapacity) {
          warnedOverCapacity = true;
          console.warn(overCapacity);
        }
      }
      const safeCount = Math.min(state.entityCount, gpuCap);
      if (safeCount === 0) {
        gpuInitialized = false;
        hasUploadedFullBaseline = false;
      }
      // No early return on an empty world: its frame is the clear (CullPass
      // skips its dispatch, the indirect draws count zero). Returning here left
      // the last image on screen after the last entity was destroyed.

      // Upload branching (P6a):
      // - 'scatter': upload only dirty entities via GPU compute ScatterPass
      // - 'full': upload dense SoA columns (baseline, > threshold, forced, or uninitialized)
      // - 'none': static frame — reuse persistent GPU buffers with zero writeBuffer calls
      const effectiveForceFull = forceFullUpload || (safeCount > 0 && !hasUploadedFullBaseline);
      let plan = resolveGpuUploadPlan(
        state,
        safeCount,
        resolvedScatterThreshold,
        scatterPass !== null,
        gpuInitialized,
        effectiveForceFull,
      );
      if (
        extraScatterSlots
        && extraScatterSlots.length > 0
        && safeCount > 0
        && gpuInitialized
        && !effectiveForceFull
        && scatterPass
        && (plan.mode === 'scatter' || plan.mode === 'none')
      ) {
        plan = packExtraScatterSlots(
          state,
          extraScatterSlots,
          safeCount,
          plan.stagingData,
          plan.dirtyIndices,
          plan.dirtyCount,
          resolvedScatterThreshold,
          extraPackScratch,
        );
      }
      const useScatter = plan.mode === 'scatter' && scatterPass && plan.stagingData && plan.dirtyIndices;
      let usedScatter = false;

      if (useScatter) {
        // Scatter path: upload only dirty data via GPU compute
        scatterPass!.prepareDirtyData(
          device,
          resources,
          plan.stagingData!,
          plan.dirtyIndices!,
          plan.dirtyCount,
        );
        usedScatter = true;
        gpuInitialized = true;
        // ScatterPass.execute() will be called by RenderGraph
      } else if (plan.mode === 'full' && safeCount > 0) {
        // Full upload path: write entire SoA buffers to GPU
        const transformBuf = resources.getBuffer('entity-transforms')!;
        device.queue.writeBuffer(
          transformBuf, 0,
          state.transforms as Float32Array<ArrayBuffer>, 0,
          safeCount * 16,
        );

        const boundsBuf = resources.getBuffer('entity-bounds')!;
        device.queue.writeBuffer(
          boundsBuf, 0,
          state.bounds as Float32Array<ArrayBuffer>, 0,
          safeCount * 4,
        );

        const texBuf = resources.getBuffer('tex-indices')!;
        device.queue.writeBuffer(
          texBuf, 0,
          state.texIndices as Uint32Array<ArrayBuffer>, 0,
          safeCount,
        );

        // Upload render meta
        const renderMetaBuf = resources.getBuffer('render-meta')!;
        device.queue.writeBuffer(
          renderMetaBuf, 0,
          state.renderMeta as Uint32Array<ArrayBuffer>, 0,
          safeCount * 2,
        );

        // Upload prim params
        if (state.primParams && state.primParams.length > 0) {
          const primParamsBuf = resources.getBuffer('prim-params')!;
          device.queue.writeBuffer(
            primParamsBuf, 0,
            state.primParams as Float32Array<ArrayBuffer>, 0,
            safeCount * 8,
          );
        }
        gpuInitialized = true;
        hasUploadedFullBaseline = true;
      }

      // Entity ids: on EVERY frame kind, outside the if/else above — the
      // scatter staging carries no id, and a swap-remove moves rows between
      // slots. Only when the slot -> id mapping changed (its generation).
      const idsState = safeCount === state.entityCount ? state : { ...state, entityCount: safeCount };
      const idsUpload = uploadEntityIds(device.queue, entityIdsBuffer, idsState, uploadedIdsGeneration);
      uploadedIdsGeneration = idsUpload.generation;
      if (dev && idsUpload.warning && !warnedShortEntityIds) {
        warnedShortEntityIds = true;
        console.warn(idsUpload.warning);
      }

      // Upload selection mask if dirty (buffer created lazily on enableOutlines)
      if (requests.requested.mode.outlines || host.mode.outlines) {
        const idsGen = Number.isFinite(idsUpload.generation) ? idsUpload.generation : NaN;
        selectionManager.uploadMask(device, ensureSelectionMaskBuffer(), state.entityIds, safeCount, idsGen);
      }

      const normalizedTransparentCount = normalizeTransparentCount(state.transparentCount, safeCount);
      if (normalizedTransparentCount > 0 && !transparentOrderAllocated) {
        const oldPlaceholder = transparentOrderBuffer;
        transparentOrderBuffer = device.createBuffer({
          label: 'transparent-order',
          size: gpuCap * 4,
          usage: GPUBufferUsage.STORAGE | (dev ? GPUBufferUsage.COPY_SRC : 0),
        });
        resources.setBuffer('transparent-order', transparentOrderBuffer);
        oldPlaceholder.destroy();
        transparentOrderAllocated = true;
      }

      const cw = Math.max(1, Math.floor(canvas.width || 1));
      const ch = Math.max(1, Math.floor(canvas.height || 1));

      // Recreate scene-hdr texture if canvas dimensions changed
      if (cw !== sceneHdrWidth || ch !== sceneHdrHeight) {
        sceneHdrTexture.destroy();
        sceneHdrTexture = device.createTexture({
          size: { width: cw, height: ch },
          format: SCENE_HDR_FORMAT,
          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
          label: 'scene-hdr',
        });
        resources.setTextureView('scene-hdr', sceneHdrTexture.createView());
        sceneHdrWidth = cw;
        sceneHdrHeight = ch;

        // Pass cost is roughly proportional to pixel count, so samples taken at
        // the old resolution must not be averaged with the new ones.
        if (gpuProfilingEnabled) gpuProfiler?.reset();
      }

      if (debugProbe?.wantsSwapchain && !swapchainSampled) {
        context.configure({
          device, format, alphaMode: resolvedAlphaMode,
          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
        });
        swapchainSampled = true;
      }

      // Set swapchain view for this frame
      resources.setTextureView('swapchain', context.getCurrentTexture().createView());

      // Build FrameState
      const frameState: FrameState = {
        entityCount: safeCount,
        transforms: state.transforms,
        bounds: state.bounds,
        renderMeta: state.renderMeta,
        texIndices: state.texIndices,
        primParams: state.primParams ?? new Float32Array(0),
        entityIds: state.entityIds,
        cameraViewProjection: camera.viewProjection,
        canvasWidth: cw,
        canvasHeight: ch,
        deltaTime: dt ?? 0,
        physicsDebugLines: state.physicsDebugLines ?? undefined,
        ambient: [state.ambientR, state.ambientG, state.ambientB, state.ambientIntensity],
        shadowSteps: lightingQuality.shadowSteps,
        sdfOversize: lightingQuality.sdfOversize,
        bufferScale: lightingQuality.bufferScale,
        sdfLodScale: lightingQuality.sdfLodScale,
        giCascades: lightingQuality.cascades,
        giDeterministic: lightingQuality.deterministic,
        maxTextureDimension2D: device.limits?.maxTextureDimension2D,
        transparentCount: normalizedTransparentCount,
        selectedCount: selectionManager.count,
        frameStamp,
        textureLayersUsed: textureLayerCounts(textureManager, textureLayersUsed),
        lightSlots: state.lightSlots,
        occluderSlots: state.occluderSlots,
        receiverSlots: state.receiverSlots,
        ...(activeEntityRenderState ? { entityRenderState: activeEntityRenderState } : {}),
        ...(activeClearColor ? { clearColor: activeClearColor } : {}),
        ...(activeViewports && activeViewports.length > 0 ? { viewports: activeViewports } : {}),
        maxSdfSets: lightingQuality.maxSdfSets,
        resolveMaterialBindGroup: (id, ext) => materialRegistry.getBindGroup(id, ext),
        resolveMaterialModule: (id) => materialRegistry.getModule(id),
      };
      // Light layers: which layers share a light buffer and an SDF, this frame.
      if (host.mode.lighting) {
        if (dev && !warnedClampedOversize && lightingQuality.sdfOversize > 1) {
          const rect = computeSdfRect(cw, ch, lightingQuality.sdfOversize, frameState.maxTextureDimension2D, lightingQuality.bufferScale);
          if (rect.clamped) {
            warnedClampedOversize = true;
            console.warn(
              `[Hyperion] Lighting sdfOversize ${lightingQuality.sdfOversize} clamped to ${rect.sdfWidth}x${rect.sdfHeight} (maxTextureDimension2D=${frameState.maxTextureDimension2D}).`,
            );
          }
        }
        frameState.lightGroups = deriveLightGroups(frameState);
        if (frameState.lightGroups.multiBitReceiver && !warnedMultiBitReceiver) {
          warnedMultiBitReceiver = true;
          console.warn('[Hyperion] A light receiver has more than one layer bit: it belongs to its lowest one (see lightLayers()).');
        }
        if (dev && frameState.lightGroups.shadowedGlobalLight && !warnedShadowedGlobalLight) {
          warnedShadowedGlobalLight = true;
          console.warn("[Hyperion] A global light has shadowIntensity > 0: global lights cast no shadows in the lit backend (no position, no direction), so it is ignored. Use type 'directional' for a sun.");
        }
        if (dev && !untexturedSpriteWarning.done) {
          const paused = textureManager.pendingLoads > 0;
          const keys = paused ? [] : untexturedSpriteKeys(frameState.lightGroups, frameState);
          const due = untexturedSpriteWarning.update(keys, paused, performance.now());
          if (due.length > 0) console.warn(untexturedSpriteMessage(due));
        }
      } else if (dev && !untexturedSpriteWarning.done) {
        // The untextured-sprite count is lit time: a frame without the lit
        // graph pauses it as a load in flight does (it neither adds nor
        // resets), so the next lit frame does not bridge the unlit stretch.
        untexturedSpriteWarning.update([], true, performance.now());
      }

      // Dev readback (engine.debug.readTransparentSort, design §6.5). On a
      // frame that may serve a request the graph runs inside GPU error scopes:
      // a frame that failed validation rejects the request instead of
      // answering zeros. A throw rejects the taken request and every queued
      // one, then goes on up as before.
      if (renderTargetManager.hasActiveTargets && forwardPass) {
        const rtEncoder = device.createCommandEncoder();
        renderTargetManager.renderActiveTargets(rtEncoder, camera.viewProjection, (spec, hdrView, depthTex, vp) => {
          forwardPass!.executeOffscreen(
            rtEncoder,
            frameState,
            resources,
            hdrView,
            depthTex,
            spec.width,
            spec.height,
            vp,
            spec.clearColor,
            spec.excludeSelf ? spec.texture : 0,
          );
        });
        device.queue.submit([rtEncoder.finish()]);
      }

      // C5.4: sync tracked emitter positions before ParticlePass runs inside RenderGraph.
      if (particleSystem.emitterCount > 0 && state.entityIds) {
        particleSystem.syncEntityPositions(state.entityIds, state.transforms, safeCount);
      }

      const sortReadback = sortProbe?.hasPending === true;
      let frameErrors: Promise<string[]> | null = null;
      try {
        if (sortReadback) frameErrors = gpuValidation.run(() => host.graph.render(device, frameState, resources));
        else host.graph.render(device, frameState, resources);
      } catch (err) {
        sortProbe?.failFrame(err instanceof Error ? err : new Error(String(err)));
        throw err;
      }
      // First thing after the graph's submit, before anything else can throw:
      // maps the buffers of the request the sort took (the snapshot is copied
      // now, before latestRenderState moves on), or rejects the head of the
      // queue when this frame's sort did not run.
      sortProbe?.finish(sortReadback ? {
        tickCount: state.tickCount,
        stamp: frameState.frameStamp,
        entityCount: state.entityCount,
        transparentCount: frameState.transparentCount,
        idsGeneration: idsUpload.generation,
        idsUploaded: idsUpload.uploaded,
        usedScatter,
        viewProjection: camera.viewProjection,
        bounds: state.bounds,
        entityIds: state.entityIds,
        renderMeta: state.renderMeta,
        texIndices: state.texIndices,
      } : null, frameErrors);

      // Last: the probe must see the final swapchain, before it is presented.
      debugProbe?.serve(resources, frameState, {
        buffer: resources.getBuffer('entity-transforms')!,
        transforms: state.transforms,
        entityIds: state.entityIds,
        entityCount: safeCount,
        usedScatter,
      }, swapchainSampled);
      if (gpuPicker.hasPending) {
        gpuPicker.serve(resources, frameState);
      }
    },

    get maxEntities() { return gpuCap; },
    get gpuBufferBytes() {
      return transformsBuffer.size
        + boundsBuffer.size
        + visibleIndicesBuffer.size
        + indirectArgsBuffer.size
        + texIndicesBuffer.size
        + renderMetaBuffer.size
        + primParamsBuffer.size
        + entityIdsBuffer.size
        + transparentArgsBuffer.size
        + transparentOrderBuffer.size
        + (selectionMaskBuffer?.size ?? 0)
        + (scatterPass?.gpuBufferBytes ?? 0)
        + (transparentSortPass?.gpuBufferBytes ?? 0);
    },
    get gpuTextureBytes() { return textureManager.getGpuTextureBytes(); },
    get lastDrawCalls() { return forwardPass?.lastDrawCalls ?? 0; },

    get gpuProfilingSupported() { return timestampSupported; },

    enableGpuProfiling() {
      if (!timestampSupported) return false;
      gpuProfiler ??= new GpuProfiler(device);
      gpuProfilingEnabled = true;
      host.graph.setProfiler(gpuProfiler);
      gpuProfiler.reset();
      return true;
    },

    disableGpuProfiling() {
      gpuProfilingEnabled = false;
      host.graph.setProfiler(null);
    },

    getGpuTimings() {
      // The profiler keeps its history after a disable; what it holds then is
      // frozen, and quoting it as current would mislead.
      return gpuProfilingEnabled ? gpuProfiler?.timings() ?? [] : [];
    },

    getGpuFrameTiming() {
      // Same rule as getGpuTimings(): a disabled profiler's history is frozen.
      return gpuProfilingEnabled ? gpuProfiler?.frameTiming() ?? null : null;
    },

    debugProbe,
    sortProbe,

    gpuPick(x: number, y: number, alphaThreshold?: number): Promise<number | null> {
      if (destroyed || deviceLost) {
        return Promise.reject(new Error(destroyed ? 'Renderer destroyed' : 'GPU device lost'));
      }
      return gpuPicker.pick(x, y, alphaThreshold);
    },

    gpuPickRect(request: GpuPickRequest): Promise<number[]> {
      if (destroyed || deviceLost) {
        return Promise.reject(new Error(destroyed ? 'Renderer destroyed' : 'GPU device lost'));
      }
      return gpuPicker.pickRect(request);
    },

    destroy() {
      cancelPieceReloads();
      destroyed = true;
      gpuPicker.destroy();
      debugProbe?.destroy();
      sortProbe?.destroy();
      gpuProfiler?.destroy();
      for (const pass of customPostPasses.values()) {
        try { host.removeExternal(pass.name); } catch {}
        pass.destroy();
      }
      customPostPasses.clear();
      materialRegistry.destroy();
      meshManager.destroyAll();
      renderTargetManager.destroy();
      particleSystem.destroy();
      sceneHdrTexture.destroy();
      selectionManager.destroy();
      host.destroy(); // overlays are detached, not destroyed: their owners do that
      resources.destroy();
      textureManager.destroy();
      device.destroy();
    },
  };

  // --- Shader Hot-Reload subscription (per-renderer, unsubscribed in destroy) ---
  if (import.meta.hot) {
    const pieceReloads = new PieceReloadCollector((entries) => requests.reloadShaders(entries));
    const unregisterHmr = registerHmrSink({
      offerPiece: (name, src) => pieceReloads.offer(name, src),
      recompilePass: (passName, src) => rendererObj.recompileShader(passName, src),
    });
    cancelPieceReloads = () => {
      unregisterHmr();
      pieceReloads.dispose();
    };
  }

  return rendererObj;
  } catch (err) {
    destroyed = true;
    if (!preAcquired) {
      try { device.destroy(); } catch {}
    }
    throw err;
  }
}
