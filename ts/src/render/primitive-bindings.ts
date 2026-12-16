import type { ResourcePool } from './resource-pool';

/**
 * Bind group layouts the primitive prelude declares, shared by every pipeline that
 * runs a composed primitive module: the ForwardPass opaque pipelines, its uber pipeline
 * and the occluder pipelines (OccluderSeedStage, groups 0 and 1 only). Group 1, the
 * texture tiers, also serves LightAccumStage (round step 8: a sprite light's cookie),
 * whose light-accum.wgsl declares it as the prelude does.
 */

/** Group 0: camera, transforms, visible indices, then the per-entity columns the fragment stage may read too. */
export function primitiveGroup0LayoutEntries(): GPUBindGroupLayoutEntry[] {
  const vs = GPUShaderStage.VERTEX;
  const vsFs = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
  return [
    // CameraUniform is 80 bytes, declared once in the prelude (viewProjection +
    // occluderLayers + the viewport size line_vs reads + a pad). Declared, so a smaller buffer fails when the bind
    // group is created instead of at draw time, where no test can see it.
    { binding: 0, visibility: vs, buffer: { type: 'uniform', minBindingSize: 80 } }, // camera
    { binding: 1, visibility: vs, buffer: { type: 'read-only-storage' } },     // transforms
    { binding: 2, visibility: vs, buffer: { type: 'read-only-storage' } },     // visibleIndices
    { binding: 3, visibility: vsFs, buffer: { type: 'read-only-storage' } },   // texLayerIndices (gradient reads in fs)
    { binding: 4, visibility: vsFs, buffer: { type: 'read-only-storage' } },   // renderMeta
    { binding: 5, visibility: vsFs, buffer: { type: 'read-only-storage' } },   // primParams
  ];
}

/** The pool buffers group 0 binds after the camera uniform, in binding order. */
export const PRIMITIVE_GROUP0_BUFFERS = ['entity-transforms', 'visible-indices', 'tex-indices', 'render-meta', 'prim-params'] as const;

/** Group-1 resources the prelude declares, in binding order: tier0-3, linear sampler, ovf0-3, nearest sampler, texTable. */
const GROUP1 = [
  'tier0', 'tier1', 'tier2', 'tier3', 'texSampler',
  'ovf0', 'ovf1', 'ovf2', 'ovf3', 'texSamplerNearest',
  'tex-table',
] as const;

const isSamplerEntry = (name: (typeof GROUP1)[number]): boolean =>
  name === 'texSampler' || name === 'texSamplerNearest';

const isBufferEntry = (name: (typeof GROUP1)[number]): boolean =>
  name === 'tex-table';

/**
 * The group-1 layout the prelude declares: four texture tiers, the linear
 * sampler, four overflow tiers, the nearest sampler, and the texTable indirection
 * storage buffer. All primitive pipelines share it, and so does LightAccumStage.
 */
export function textureTierLayoutEntries(): GPUBindGroupLayoutEntry[] {
  return GROUP1.map((name, binding): GPUBindGroupLayoutEntry => {
    if (isSamplerEntry(name)) {
      return { binding, visibility: GPUShaderStage.FRAGMENT, sampler: {} };
    }
    if (isBufferEntry(name)) {
      return { binding, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } };
    }
    return { binding, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '2d-array' } };
  });
}

/**
 * A group-1 bind group that follows the pool.
 *
 * A texture tier that grows gets a new texture and view, and the old texture is
 * destroyed (see `TextureManager.onViewsChanged`). A bind group still holding
 * the old view makes every draw use a destroyed texture, and the whole frame is
 * dropped. `current()` rebuilds whenever a view or sampler in the pool
 * differs from what the group was built from. That is ten map lookups, cheap
 * enough to run every frame, so correctness does not rest on the notification.
 */
export class TextureTierBinding {
  private group: GPUBindGroup | null = null;
  private builtFrom: Array<GPUTextureView | GPUSampler | GPUBuffer> = [];

  constructor(private readonly layout: GPUBindGroupLayout) {}

  /**
   * The bind group for the pool's current views/buffers: null only until a call
   * finds all Group 1 entries at once; after that, while any is missing, the last group built.
   */
  current(device: GPUDevice, resources: ResourcePool): GPUBindGroup | null {
    const resolvedOrNull = GROUP1.map((name): GPUTextureView | GPUSampler | GPUBuffer | undefined => {
      if (isSamplerEntry(name)) return resources.getSampler(name);
      if (isBufferEntry(name)) return resources.getBuffer(name);
      return resources.getTextureView(name);
    });
    if (resolvedOrNull.some((v) => !v)) return this.group;
    const resolved = resolvedOrNull as Array<GPUTextureView | GPUSampler | GPUBuffer>;
    if (this.group && resolved.every((v, i) => v === this.builtFrom[i])) return this.group;

    this.group = device.createBindGroup({
      layout: this.layout,
      entries: resolved.map((resource, binding) => ({
        binding,
        resource: isBufferEntry(GROUP1[binding]) ? { buffer: resource as GPUBuffer } : (resource as GPUTextureView | GPUSampler),
      })),
    });
    this.builtFrom = resolved;
    return this.group;
  }
}
