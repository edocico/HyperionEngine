import type { RenderPass, FrameState } from '../render-pass';
import type { ResourcePool } from '../resource-pool';
import { extractFrustumPlanes } from '../../camera';
import { MAX_GPU_ENTITIES } from '../../types';
import {
  NUM_PRIM_TYPES,
  DRAWABLE_PRIM_TYPES,
  BUCKETS_PER_TYPE,
  OPAQUE_DRAW_BUCKETS,
  TOTAL_DRAW_BUCKETS,
  RENDER_META_TRANSPARENT_BIT,
  RENDER_META_HIDDEN_BIT,
  RENDER_META_PRIM_TYPE_MASK,
} from '../../protocol.generated';

const WORKGROUP_SIZE = 256;
const MAX_SUBGROUPS_PER_WG = 8;

/** Number of blend modes: 0 = opaque, 1 = transparent. */
export const BLEND_MODES = 2;

export { NUM_PRIM_TYPES, DRAWABLE_PRIM_TYPES, BUCKETS_PER_TYPE, OPAQUE_DRAW_BUCKETS, TOTAL_DRAW_BUCKETS };

/** Offset (in number of draw entries) where transparent buckets begin. */
export const TRANSPARENT_BUCKET_OFFSET = OPAQUE_DRAW_BUCKETS;

/**
 * Compute the optimal workgroup size for the cull shader.
 *
 * When subgroups are available, the workgroup is sized to contain at most
 * `MAX_SUBGROUPS_PER_WG` subgroups, capped at 256.  This keeps
 * inter-subgroup coordination efficient while maximising occupancy.
 *
 * Without subgroups the default workgroup size (256) is returned.
 */
export function computeWorkgroupSize(useSubgroups: boolean, subgroupSize: number): number {
  if (!useSubgroups) return 256;
  return Math.min(256, subgroupSize * MAX_SUBGROUPS_PER_WG);
}

/**
 * Region of `cull.wgsl` that only compiles on a device with the `subgroups`
 * feature. Deleted wholesale when it does not.
 */
const SUBGROUP_REGION = /^[ \t]*\/\/ BEGIN-SUBGROUPS-ONLY[\s\S]*?\/\/ END-SUBGROUPS-ONLY[ \t]*\r?\n/m;
const SUBGROUP_ID_PARAMS = /^[ \t]*\/\/ BEGIN-SUBGROUP-ID-PARAMS[\s\S]*?\/\/ END-SUBGROUP-ID-PARAMS[ \t]*\r?\n/m;
const SUBGROUP_ID_ONLY = /^[ \t]*\/\/ BEGIN-SUBGROUP-ID-ONLY[\s\S]*?\/\/ END-SUBGROUP-ID-ONLY[ \t]*\r?\n/m;
const SUBGROUP_FALLBACK_VAR = /^[ \t]*\/\/ BEGIN-SUBGROUP-FALLBACK-VAR[\s\S]*?\/\/ END-SUBGROUP-FALLBACK-VAR[ \t]*\r?\n/m;
const SUBGROUP_FALLBACK_ONLY = /^[ \t]*\/\/ BEGIN-SUBGROUP-FALLBACK-ONLY[\s\S]*?\/\/ END-SUBGROUP-FALLBACK-ONLY[ \t]*\r?\n/m;

/**
 * Specialise `cull.wgsl` for what the device can actually do.
 *
 * 3 levels:
 * - No subgroups: **strip** `SUBGROUP_REGION`, `SUBGROUP_ID_PARAMS`, and `SUBGROUP_FALLBACK_VAR`
 * - Subgroups (any width 4..128): prepend `enable subgroups;`, strip `SUBGROUP_ID_PARAMS` & `SUBGROUP_ID_ONLY`,
 *   keeping the dynamic `wg_sg_counter` + `subgroupBroadcastFirst` path
 * - Subgroups + `subgroup_id` builtin: prepend `enable subgroups;\nrequires subgroup_id;\n`,
 *   strip `SUBGROUP_FALLBACK_VAR` & `SUBGROUP_FALLBACK_ONLY`
 *
 * ⚠️ The stripping is not an optimisation, it is what makes the shader compile
 * at all without the feature. `override USE_SUBGROUPS` decides which branch
 * *runs*, but WGSL validates every builtin call in the module no matter what
 * the override is set to, so a `subgroupAdd` left in the text is a hard compile
 * error on a device that lacks the extension.
 */
export function prepareShaderSource(
  baseSource: string,
  useSubgroups: boolean,
  useSubgroupId: boolean = false,
): string {
  if (!useSubgroups) {
    return baseSource
      .replace(SUBGROUP_REGION, '')
      .replace(SUBGROUP_ID_PARAMS, '')
      .replace(SUBGROUP_FALLBACK_VAR, '');
  }
  if (useSubgroupId) {
    return 'enable subgroups;\nrequires subgroup_id;\n'
      + baseSource
        .replace(SUBGROUP_FALLBACK_VAR, '')
        .replace(SUBGROUP_FALLBACK_ONLY, '');
  }
  return 'enable subgroups;\n'
    + baseSource
      .replace(SUBGROUP_ID_PARAMS, '')
      .replace(SUBGROUP_ID_ONLY, '');
}

/** Extract the transparent flag (bit 8) from a renderMeta entry. */
export function extractTransparentFlag(meta: number): boolean {
    return (meta & RENDER_META_TRANSPARENT_BIT) !== 0;
}

/** Extract the hidden flag (bit 7) from a renderMeta entry. */
export function extractHiddenFlag(meta: number): boolean {
    return (meta & RENDER_META_HIDDEN_BIT) !== 0;
}

/** Extract the primitive type (bits 0-6) from a renderMeta entry. */
export function extractPrimType(meta: number): number {
    return meta & RENDER_META_PRIM_TYPE_MASK;
}

/**
 * Align a bucket region capacity (in u32 words) up so every bucket starts on a
 * `storageOffsetAlignmentBytes` boundary (minimum 256 B = 64 u32 words).
 */
export function alignBucketRegionStride(
  maxEntitiesPerType: number,
  storageOffsetAlignmentBytes: number = 256,
): number {
  const safeCap = Math.max(1, Math.floor(Number.isFinite(maxEntitiesPerType) ? maxEntitiesPerType : MAX_GPU_ENTITIES));
  const alignBytes = Math.max(256, Math.floor(Number.isFinite(storageOffsetAlignmentBytes) ? storageOffsetAlignmentBytes : 256));
  const alignWords = Math.max(1, Math.ceil(alignBytes / 4));
  return Math.ceil(safeCap / alignWords) * alignWords;
}

/**
 * GPU frustum-culling compute pass with 2-bucket material sort and opaque/transparent split.
 *
 * Reads SoA entity buffers (bounds + renderMeta + texIndices) and writes
 * per-primitive-type compacted visible-indices lists plus 24 sets of
 * indirect draw arguments: 12 opaque (6 drawable types x 2 material buckets) followed by
 * 12 transparent (6 drawable types x 2 material buckets).
 * Transparency is determined by bit 8 of renderMeta.
 * This reduces fragment divergence and enables correct alpha-blended rendering.
 */
export class CullPass implements RenderPass {
  readonly name = 'cull';
  readonly reads = ['entity-bounds', 'render-meta', 'tex-indices'];
  readonly writes = ['visible-indices', 'indirect-args'];
  readonly optional = false;

  private pipeline: GPUComputePipeline | null = null;
  private bindGroup0: GPUBindGroup | null = null;
  private cullUniformBuffer: GPUBuffer | null = null;
  private indirectBuffer: GPUBuffer | null = null;
  readonly maxEntitiesPerType: number;
  readonly regionStride: number;
  readonly indirectFirstInstance: boolean;
  private readonly shaderSource: string;
  private readonly subgroupConfig: { useSubgroups: boolean; subgroupSize: number; useSubgroupId: boolean };
  private readonly cullData = new ArrayBuffer(112);
  private readonly cullFloats = new Float32Array(this.cullData, 0, 24);
  private readonly cullUints = new Uint32Array(this.cullData, 96, 4);
  private readonly resetData = new Uint32Array(TOTAL_DRAW_BUCKETS * 5);

  constructor(
    maxEntitiesPerType: number = MAX_GPU_ENTITIES,
    options?: {
      shaderSource?: string;
      subgroupConfig?: { useSubgroups: boolean; subgroupSize: number; useSubgroupId: boolean };
      indirectFirstInstance?: boolean;
      storageOffsetAlignmentBytes?: number;
      bucketRegionStride?: number;
    },
  ) {
    this.shaderSource = options?.shaderSource ?? '';
    this.subgroupConfig = {
      useSubgroups: options?.subgroupConfig?.useSubgroups ?? false,
      subgroupSize: options?.subgroupConfig?.subgroupSize ?? 32,
      useSubgroupId: options?.subgroupConfig?.useSubgroupId ?? false,
    };
    this.maxEntitiesPerType = Math.max(
      1,
      Math.min(MAX_GPU_ENTITIES, Math.floor(Number.isFinite(maxEntitiesPerType) ? maxEntitiesPerType : MAX_GPU_ENTITIES)),
    );
    this.indirectFirstInstance = options?.indirectFirstInstance ?? true;
    this.regionStride = options?.bucketRegionStride !== undefined
      ? Math.max(this.maxEntitiesPerType, Math.floor(options.bucketRegionStride))
      : this.indirectFirstInstance
        ? this.maxEntitiesPerType
        : alignBucketRegionStride(this.maxEntitiesPerType, options?.storageOffsetAlignmentBytes ?? 256);
    for (let i = 0; i < TOTAL_DRAW_BUCKETS; i++) {
      this.resetData[i * 5 + 0] = 6;  // indexCount (quad = 6 indices)
      this.resetData[i * 5 + 1] = 0;  // instanceCount
      this.resetData[i * 5 + 2] = 0;  // firstIndex
      this.resetData[i * 5 + 3] = 0;  // baseVertex
      // Opaque buckets (0..11) use firstInstance=0 when 'indirect-first-instance' is absent
      // (ForwardPass / OutlinePass bind each bucket's storage-buffer slice directly).
      // Transparent buckets (12..23) ALWAYS keep i * regionStride because
      // transparent-gather.wgsl reads them as storage indices (never via drawIndexedIndirect).
      this.resetData[i * 5 + 4] = (!this.indirectFirstInstance && i < OPAQUE_DRAW_BUCKETS)
        ? 0
        : i * this.regionStride;
    }
  }

  setup(device: GPUDevice, resources: ResourcePool): void {
    if (!this.shaderSource) {
      throw new Error('CullPass shaderSource must be provided before calling setup()');
    }

    const shaderModule = device.createShaderModule({
      code: this.shaderSource,
    });

    // 6 frustum planes (6 * vec4f = 96 bytes) + totalEntities (u32) + maxEntitiesPerType (u32) + 2 padding u32 = 112 bytes
    this.cullUniformBuffer = device.createBuffer({
      size: 112,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    const boundsBuffer = resources.getBuffer('entity-bounds');
    if (!boundsBuffer) throw new Error("CullPass.setup: missing 'entity-bounds' in ResourcePool");
    const visibleIndicesBuffer = resources.getBuffer('visible-indices');
    if (!visibleIndicesBuffer) throw new Error("CullPass.setup: missing 'visible-indices' in ResourcePool");
    this.indirectBuffer = resources.getBuffer('indirect-args') ?? null;
    if (!this.indirectBuffer) throw new Error("CullPass.setup: missing 'indirect-args' in ResourcePool");
    const renderMetaBuffer = resources.getBuffer('render-meta');
    if (!renderMetaBuffer) throw new Error("CullPass.setup: missing 'render-meta' in ResourcePool");
    const texIndexBuffer = resources.getBuffer('tex-indices');
    if (!texIndexBuffer) throw new Error("CullPass.setup: missing 'tex-indices' in ResourcePool");

    const bindGroupLayout0 = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      ],
    });

    this.pipeline = device.createComputePipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout0] }),
      compute: {
        module: shaderModule,
        entryPoint: 'cull_main',
        constants: {
          USE_SUBGROUPS: this.subgroupConfig.useSubgroups ? 1 : 0,
          SUBGROUP_SIZE: this.subgroupConfig.subgroupSize,
          USE_SUBGROUP_ID: this.subgroupConfig.useSubgroupId ? 1 : 0,
        },
      },
    });

    this.bindGroup0 = device.createBindGroup({
      layout: bindGroupLayout0,
      entries: [
        { binding: 0, resource: { buffer: this.cullUniformBuffer } },
        { binding: 1, resource: { buffer: boundsBuffer } },
        { binding: 2, resource: { buffer: visibleIndicesBuffer } },
        { binding: 3, resource: { buffer: this.indirectBuffer } },
        { binding: 4, resource: { buffer: renderMetaBuffer } },
        { binding: 5, resource: { buffer: texIndexBuffer } },
      ],
    });

  }

  prepare(device: GPUDevice, frame: FrameState): void {
    if (!this.cullUniformBuffer || !this.indirectBuffer) return;

    // Upload frustum planes (6 * vec4f = 24 floats = 96 bytes) + totalEntities + maxEntitiesPerType + padding
    const frustumPlanes = extractFrustumPlanes(frame.cameraViewProjection);
    this.cullFloats.set(frustumPlanes);
    this.cullUints[0] = Math.min(frame.entityCount, this.maxEntitiesPerType);
    this.cullUints[1] = this.regionStride;
    device.queue.writeBuffer(this.cullUniformBuffer, 0, this.cullData);

    // Reset indirect draw arguments: 24 buckets (12 opaque + 12 transparent) × 5 u32 each.
    // firstInstance stays pinned (0 for opaque in fallback mode, i * regionStride otherwise).
    for (let i = 0; i < TOTAL_DRAW_BUCKETS; i++) {
      this.resetData[i * 5 + 1] = 0;
    }
    device.queue.writeBuffer(this.indirectBuffer, 0, this.resetData);
  }

  execute(encoder: GPUCommandEncoder, frame: FrameState, _resources: ResourcePool): void {
    // An empty world: prepare() already reset every bucket to zero instances,
    // and a 0-workgroup dispatch is a WebGPU warning on every frame.
    if (!this.pipeline || !this.bindGroup0 || frame.entityCount === 0) return;
    const pass = encoder.beginComputePass();
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, this.bindGroup0);
    pass.dispatchWorkgroups(Math.ceil(frame.entityCount / WORKGROUP_SIZE));
    pass.end();
  }

  resize(_width: number, _height: number): void {
    // No-op for compute pass
  }

  destroy(): void {
    this.cullUniformBuffer?.destroy();
    this.cullUniformBuffer = null;
    this.pipeline = null;
    this.bindGroup0 = null;
    this.indirectBuffer = null; // owned by ResourcePool, don't destroy
  }
}
