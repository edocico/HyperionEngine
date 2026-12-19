import type { RenderPass, FrameState } from '../render-pass';
import type { ResourcePool } from '../resource-pool';
import { BUCKETS_PER_TYPE, OPAQUE_DRAW_BUCKETS } from './cull-pass';
import { H_DRAW } from './transparent-sort-constants';
import { SCENE_HDR_FORMAT } from '../formats';
import { SCENE_CLEAR_LINEAR } from '../../color';
import { TextureTierBinding, primitiveGroup0LayoutEntries, textureTierLayoutEntries } from '../primitive-bindings';
import { composeCustomPrimitiveShader } from '../material-registry';
import { EntityRenderState, ENTITY_EXT_FLOATS_PER_SLOT, packEntityExtBuffer, type DrawRun } from '../entity-render-state';
import { RenderPrimitiveType } from '../../protocol.generated';
import { MESH2D_VERTEX_STRIDE_BYTES, type MeshManager } from '../mesh-manager';
import { composeVectorModules } from '../vector-shaders';
import type { StencilMode } from '../../types';

/**
 * Size of `LightingUniform` (prelude.wgsl): enabled, the layer→group table
 * (2 × u32), pad. It is the buffer's size AND the group-2 layout's
 * `minBindingSize`, so a prelude edit that grows the struct fails at bind-group
 * creation, inside the probe's error scope, not at draw time.
 */
const LIGHTING_UNIFORM_BYTES = 16;
const MATERIAL_UNIFORM_BYTES = 64;
const INITIAL_EXT_ENTITIES = 64;
const CAMERA_UNIFORM_BYTES = 80;
const CAMERA_SLICE_STRIDE = 256;

function blendStateForMode(blendMode: number): GPUBlendState {
  switch (blendMode) {
    case 1: // additive
      return {
        color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
        alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
      };
    case 2: // multiply (premultiplied backdrop multiply)
      return {
        color: { srcFactor: 'dst', dstFactor: 'one-minus-src-alpha', operation: 'add' },
        alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
      };
    case 3: // screen
      return {
        color: { srcFactor: 'one', dstFactor: 'one-minus-src', operation: 'add' },
        alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
      };
    case 4: // erase
      return {
        color: { srcFactor: 'zero', dstFactor: 'one-minus-src-alpha', operation: 'add' },
        alpha: { srcFactor: 'zero', dstFactor: 'one-minus-src-alpha', operation: 'add' },
      };
    default: // normal (source-over premultiplied)
      return {
        color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
        alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
      };
  }
}

function stencilFaceState(mode: StencilMode): GPUStencilFaceState {
  if (mode === 'write') {
    return { compare: 'always', failOp: 'keep', depthFailOp: 'keep', passOp: 'replace' };
  }
  return {
    compare: mode === 'equal' ? 'equal' : 'not-equal',
    failOp: 'keep',
    depthFailOp: 'keep',
    passOp: 'keep',
  };
}

/**
 * Forward rendering pass to the scene-hdr intermediate texture. Opaque entities
 * are drawn PER TYPE: one pipeline per primitive type (its own composed
 * per-type module), over 2 material buckets. Every transparent entity, of
 * whatever type, is drawn by ONE uber draw over the GPU-sorted order
 * (`transparent-order`, `transparent-args`) — never per type.
 *
 * Reads entity transforms, visible indices (from CullPass), texture layer
 * indices, render metadata, and primitive parameters.
 *
 * Each registered primitive type (via SHADER_SOURCES, the COMPOSED per-type
 * modules) gets ONE opaque pipeline (depth write, no blend), drawn from the
 * material buckets 0-11 of `indirect-args` (buckets 12-13 belong to Light2D, drawn by LightAccumStage).
 *
 * Every transparent primitive is drawn by ONE uber pipeline, from UBER_SOURCE
 * (no depth write, straight alpha blend), back to front (design 5b §6.2).
 * TransparentSortPass gathers the visible transparents of types 0-5 (buckets
 * 14-25), sorts them by (world z, external id), and writes the slots into
 * `transparent-order` and the draw arguments {6, n, 0, 0, 0} at byte 0 of
 * `transparent-args`. The uber draw binds `bindGroup0Sorted`, a second group 0
 * whose binding 2 (`visibleIndices` in the shaders) is `transparent-order`, so
 * instance i is the i-th sprite back to front: drawIndexedIndirect(transparent-args, 0).
 * firstInstance is 0: this draw needs no `indirect-first-instance`. It is
 * skipped when `FrameState.transparentCount` is 0. Here `transparent-args` is an
 * INDIRECT buffer only, never bound: in a render pass the usage scope is the
 * whole pass.
 *
 * CullPass produces 28 DrawIndirectArgs (14 opaque + 14 transparent, each set
 * being 7 prim types x 2 material buckets) at sequential 20-byte offsets.
 *
 * Sub-pass 1: Opaque entities (buckets 0-11, types 0-5) with depth write.
 * Sub-pass 2: every transparent entity, in the ONE uber draw above.
 *
 * Type 6 (Light2D) has buckets here but no pipeline: `SHADER_SOURCES` registers
 * nothing for it, so the per-type loop below never finds it. Nothing draws its
 * buckets since round step 7: LightAccumStage draws the light list
 * deriveLightGroups builds on the CPU.
 *
 * Group 2 is the light buffer (Phase 17): texture, sampler, lighting uniform.
 * Every pipeline shares the three-group layout, and every composed module
 * declares group 2 (the prelude does), but only the lit types' fs_main reaches
 * it: `applyLighting`, called by `quad_fs` and `gradient_fs`. It is bound for
 * every pipeline all the same, or the draw fails validation. Constructed `lit`,
 * the pass reads `light-buffer` (written by
 * LightGroupsPass, one layer per light group) and the uniform says enabled,
 * with the layer→group table; otherwise group 2 binds a 1×1
 * white placeholder, and a stale `light-buffer` left in the pool by a retired
 * lit graph (its texture destroyed) is never touched.
 */
export class ForwardPass implements RenderPass {
  readonly name = 'forward';
  // transparent-order / transparent-args (TransparentSortPass, Phase 5b) are
  // read in lit and unlit graphs alike: that read orders the sort before this
  // pass and keeps it alive. It is optional, and RadixSortPass was culled
  // because nothing read its output.
  readonly reads = [
    'visible-indices', 'entity-transforms', 'tex-indices', 'indirect-args', 'render-meta', 'prim-params',
    'transparent-order', 'transparent-args',
  ];
  readonly writes = ['scene-hdr'];
  readonly optional = false;
  /** Whether this graph has a light buffer to read (lighting backend `lit`). */
  readonly lit: boolean;

  private opaquePipelines = new Map<number, GPURenderPipeline>();
  private shaderModules = new Map<number, GPUShaderModule>();
  private uberModule: GPUShaderModule | null = null;
  private specialPipelines = new Map<string, GPURenderPipeline>();
  private pipelineLayout: GPUPipelineLayout | null = null;
  /** ONE pipeline for every transparent primitive (UBER_SOURCE), transparent descriptor: the uber draw. */
  private uberPipeline: GPURenderPipeline | null = null;
  private bindGroup0: GPUBindGroup | null = null;
  /** `bindGroup0` with binding 2 = `transparent-order`: the uber draw's instance i is the i-th slot back to front. */
  private bindGroup0Sorted: GPUBindGroup | null = null;
  private bindGroup0Special: GPUBindGroup | null = null;
  private bindGroupLayout0: GPUBindGroupLayout | null = null;
  private transformBuffer: GPUBuffer | null = null;
  private texIndexBuffer: GPUBuffer | null = null;
  private renderMetaBuffer: GPUBuffer | null = null;
  private primParamsBuffer: GPUBuffer | null = null;
  private boundTransparentOrder: GPUBuffer | null = null;
  private bindGroup1: GPUBindGroup | null = null;
  private tierBinding: TextureTierBinding | null = null;
  private vertexBuffer: GPUBuffer | null = null;
  private indexBuffer: GPUBuffer | null = null;
  private cameraBuffer: GPUBuffer | null = null;
  private cameraSliceCap = 1;
  private vpBindGroup0: GPUBindGroup[] = [];
  private vpBindGroup0Sorted: GPUBindGroup[] = [];
  private vpBindGroup0Special: GPUBindGroup[] = [];
  private bucketBindGroup0: GPUBindGroup[] = [];
  private vpBucketBindGroup0: GPUBindGroup[][] = [];
  private readonly indirectFirstInstance: boolean;
  private readonly bucketRegionStride: number;
  /** CameraUniform staging, reused every frame. */
  private readonly cameraData = new ArrayBuffer(CAMERA_UNIFORM_BYTES);
  private visibleIndicesBuffer: GPUBuffer | null = null;
  private rtCameraBuffer: GPUBuffer | null = null;
  private rtIndicesBuffer: GPUBuffer | null = null;
  private rtIndicesCapacity = 0;
  private rtOrderScratch = new Uint32Array(INITIAL_EXT_ENTITIES);
  private rtBindGroup0: GPUBindGroup | null = null;
  private readonly fallbackErs = new EntityRenderState();
  private depthTexture: GPUTexture | null = null;
  private indirectBuffer: GPUBuffer | null = null;
  /** The sort's header (renderer-owned): DrawIndexedIndirect {6, n, 0, 0, 0} at word H_DRAW. */
  private transparentArgsBuffer: GPUBuffer | null = null;
  private device: GPUDevice | null = null;
  private depthWidth = 0;
  private _lastDrawCalls = 0;

  get lastDrawCalls(): number {
    return this._lastDrawCalls;
  }
  private depthHeight = 0;
  private bindGroupLayout2: GPUBindGroupLayout | null = null;
  private bindGroup2: GPUBindGroup | null = null;
  /** The light-buffer view `bindGroup2` was made with: rebuilt when it changes. */
  private boundLightView: GPUTextureView | null = null;
  private lightSampler: GPUSampler | null = null;
  private lightingBuffer: GPUBuffer | null = null;
  private readonly lightingData = new Uint32Array(4);
  private placeholderTexture: GPUTexture | null = null;
  private placeholderView: GPUTextureView | null = null;
  private bindGroupLayout3: GPUBindGroupLayout | null = null;
  private defaultBindGroup3: GPUBindGroup | null = null;
  private defaultMaterialBuffer: GPUBuffer | null = null;
  private defaultMaterialTexture: GPUTexture | null = null;
  private defaultMaterialView: GPUTextureView | null = null;
  private materialSampler: GPUSampler | null = null;
  private entityExtBuffer: GPUBuffer | null = null;
  private entityExtCapacity = 0;
  private extScratchF32 = new Float32Array(INITIAL_EXT_ENTITIES * ENTITY_EXT_FLOATS_PER_SLOT);
  private extScratchU32 = new Uint32Array(this.extScratchF32.buffer);
  private extWasNonZero = false;
  private meshManager: MeshManager | null = null;
  private vectorSourcesRegistered = false;
  private specialIndicesBuffer: GPUBuffer | null = null;
  private specialIndicesCapacity = 0;
  private specialOrderScratch = new Uint32Array(INITIAL_EXT_ENTITIES);
  private readonly shaders: { readonly primitiveSources: Record<number, string>; readonly uberSource: string } | null;
  private readonly directShaderSources: Record<number, string> | null;
  private readonly directUberSource: string;
  private sampleCount: 1 | 4;
  private msaaColorTexture: GPUTexture | null = null;
  private msaaWidth = 0;
  private msaaHeight = 0;
  private customPreludeSource = '';
  private customQuadSource = '';
  private readonly customPrimitiveSources = new Map<number, string>();

  constructor(
    options: {
      lit?: boolean;
      shaders?: { readonly primitiveSources: Record<number, string>; readonly uberSource: string };
      shaderSources?: Record<number, string>;
      uberSource?: string;
      sampleCount?: 1 | 4;
      indirectFirstInstance?: boolean;
      bucketRegionStride?: number;
    } = {},
  ) {
    this.lit = options.lit ?? false;
    if (this.lit) this.reads = [...this.reads, 'light-buffer'];
    this.shaders = options.shaders ?? null;
    this.directShaderSources = options.shaderSources ?? null;
    this.directUberSource = options.uberSource ?? '';
    this.sampleCount = options.sampleCount === 4 ? 4 : 1;
    this.indirectFirstInstance = options.indirectFirstInstance ?? true;
    this.bucketRegionStride = Math.max(1, Math.floor(options.bucketRegionStride ?? 1));
  }

  get msaa(): 1 | 4 {
    return this.sampleCount;
  }

  setSampleCount(samples: 1 | 4): void {
    const next: 1 | 4 = samples === 4 ? 4 : 1;
    if (next === this.sampleCount) return;
    this.sampleCount = next;
    this.msaaColorTexture?.destroy();
    this.msaaColorTexture = null;
    this.msaaWidth = 0;
    this.msaaHeight = 0;
    this.depthTexture?.destroy();
    this.depthTexture = null;
    this.depthWidth = 0;
    this.depthHeight = 0;
    if (this.device && this.pipelineLayout) {
      this.rebuildBasePipelines(this.device, this.pipelineLayout);
    }
  }

  /** Attach the renderer-owned `MeshManager` for `Mesh2D` (type 11) draws (C5.1). */
  setMeshManager(manager: MeshManager | null): void {
    this.meshManager = manager;
  }

  /** Set composed prelude + quad WGSL sources used to wrap plugin primitive types (C4.5) and built-in vector shaders 7..11 (C5.1). */
  configureCustomSources(preludeSource: string, quadLibrarySource: string): void {
    this.customPreludeSource = preludeSource;
    this.customQuadSource = quadLibrarySource;
    this.vectorSourcesRegistered = false;
    if (this.device && this.pipelineLayout) {
      this.compileBuiltinVectorShaders();
    }
  }

  private compileBuiltinVectorShaders(): void {
    if (!this.device || !this.customPreludeSource || this.vectorSourcesRegistered) return;
    this.vectorSourcesRegistered = true;
    const vectorModules = composeVectorModules(this.customPreludeSource);
    for (const [typeStr, code] of Object.entries(vectorModules)) {
      const typeId = Number(typeStr);
      const mod = this.device.createShaderModule({ code, label: `vector-primitive-${typeId}` });
      this.shaderModules.set(typeId, mod);
      for (const key of this.specialPipelines.keys()) {
        if (key.startsWith(`${typeId}:`)) this.specialPipelines.delete(key);
      }
    }
  }

  /** Return Group 3 layout and fallback texture/sampler so MaterialRegistry binds custom materials cleanly (C4.5). */
  getGroup3Resources(): {
    bindGroupLayout3: GPUBindGroupLayout;
    defaultTextureView: GPUTextureView;
    materialSampler: GPUSampler;
  } | null {
    if (!this.bindGroupLayout3 || !this.defaultMaterialView || !this.materialSampler) return null;
    return {
      bindGroupLayout3: this.bindGroupLayout3,
      defaultTextureView: this.defaultMaterialView,
      materialSampler: this.materialSampler,
    };
  }

  /** Register a plugin primitive shader for `RenderPrimitiveType` `64..127` (C4.5). */
  registerPrimitiveType(
    typeId: number,
    wgslLibrarySource: string,
    onValidationError?: (msg: string) => void,
  ): void {
    if (!Number.isInteger(typeId) || typeId < 64 || typeId > 127) {
      throw new RangeError(`Plugin primitive type must be an integer in 64..127, got ${String(typeId)}`);
    }
    this.customPrimitiveSources.set(typeId, wgslLibrarySource);
    for (const key of this.specialPipelines.keys()) {
      if (key.startsWith(`${typeId}:`)) this.specialPipelines.delete(key);
    }
    if (this.device && this.pipelineLayout) {
      this.compileCustomPrimitive(typeId, wgslLibrarySource, onValidationError);
    }
  }

  /** Invalidate cached special pipelines bound to a re-registered/unregistered material shader (C4.5). */
  invalidateMaterialPipelines(materialId: number): void {
    const suffix = `:m${materialId}`;
    for (const key of this.specialPipelines.keys()) {
      if (key.endsWith(suffix)) this.specialPipelines.delete(key);
    }
  }

  private compileCustomPrimitive(
    typeId: number,
    wgslLibrarySource: string,
    onValidationError?: (msg: string) => void,
  ): void {
    if (!this.device || !this.pipelineLayout) return;
    const code = this.customPreludeSource
      ? composeCustomPrimitiveShader(this.customPreludeSource, this.customQuadSource, wgslLibrarySource)
      : wgslLibrarySource;
    const hasScopes = typeof this.device.pushErrorScope === 'function' && typeof this.device.popErrorScope === 'function';
    if (hasScopes) this.device.pushErrorScope('validation');
    let mod: GPUShaderModule | null = null;
    try {
      mod = this.device.createShaderModule({ code, label: `plugin-primitive-${typeId}` });
    } finally {
      if (hasScopes) {
        void this.device.popErrorScope().then((err) => {
          if (err) {
            const msg = `[Hyperion] Plugin primitive ${typeId} WGSL error: ${err.message}`;
            onValidationError?.(msg);
            if (!onValidationError) console.error(msg);
          }
        }).catch(() => {});
      }
    }
    if (!mod) return;
    this.shaderModules.set(typeId, mod);
  }

  setup(device: GPUDevice, resources: ResourcePool): void {
    this.device = device;

    const sources = this.shaders?.primitiveSources ?? this.directShaderSources ?? {};
    const uberSource = this.shaders?.uberSource ?? this.directUberSource;

    if (Object.keys(sources).length === 0) {
      throw new Error('ForwardPass: no shader sources provided before calling setup()');
    }
    if (!uberSource) {
      throw new Error('ForwardPass: no uber source provided before calling setup()');
    }

    // --- Vertex + Index buffers (unit quad) ---
    const vertices = new Float32Array([
      -0.5, -0.5, 0.0,
       0.5, -0.5, 0.0,
       0.5,  0.5, 0.0,
      -0.5,  0.5, 0.0,
    ]);
    this.vertexBuffer = device.createBuffer({
      size: vertices.byteLength,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(this.vertexBuffer, 0, vertices);

    const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);
    this.indexBuffer = device.createBuffer({
      size: indices.byteLength,
      usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(this.indexBuffer, 0, indices);

    // --- Camera uniform: viewProjection + occluderLayers (unused here) + viewport size + pad ---
    this.cameraBuffer = device.createBuffer({
      size: 80,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    // --- Fetch shared resources from pool ---
    const transformBuffer = resources.getBuffer('entity-transforms');
    if (!transformBuffer) throw new Error("ForwardPass.setup: missing 'entity-transforms' in ResourcePool");
    const visibleIndicesBuffer = resources.getBuffer('visible-indices');
    if (!visibleIndicesBuffer) throw new Error("ForwardPass.setup: missing 'visible-indices' in ResourcePool");
    const texIndexBuffer = resources.getBuffer('tex-indices');
    if (!texIndexBuffer) throw new Error("ForwardPass.setup: missing 'tex-indices' in ResourcePool");
    this.indirectBuffer = resources.getBuffer('indirect-args') ?? null;
    const renderMetaBuffer = resources.getBuffer('render-meta');
    if (!renderMetaBuffer) throw new Error("ForwardPass.setup: missing 'render-meta' in ResourcePool");
    const primParamsBuffer = resources.getBuffer('prim-params');
    if (!primParamsBuffer) throw new Error("ForwardPass.setup: missing 'prim-params' in ResourcePool");
    // The sort's outputs belong to the renderer (createRenderer), never to a
    // pass: an HMR probe runs setup() then destroy() against the LIVE pool.
    const transparentOrderBuffer = resources.getBuffer('transparent-order');
    if (!transparentOrderBuffer) throw new Error("ForwardPass.setup: missing 'transparent-order' in ResourcePool");
    const transparentArgsBuffer = resources.getBuffer('transparent-args');
    if (!transparentArgsBuffer) throw new Error("ForwardPass.setup: missing 'transparent-args' in ResourcePool");
    this.transparentArgsBuffer = transparentArgsBuffer;

    // --- Group 0: vertex-stage data + storage buffers ---
    const bindGroupLayout0 = device.createBindGroupLayout({ entries: primitiveGroup0LayoutEntries() });
    this.bindGroupLayout0 = bindGroupLayout0;
    this.visibleIndicesBuffer = visibleIndicesBuffer;
    this.transformBuffer = transformBuffer;
    this.texIndexBuffer = texIndexBuffer;
    this.renderMetaBuffer = renderMetaBuffer;
    this.primParamsBuffer = primParamsBuffer;
    this.cameraSliceCap = 1;
    this.vpBindGroup0 = [];
    this.vpBindGroup0Sorted = [];
    this.vpBindGroup0Special = [];

    // --- Group 1: fragment-stage textures ---
    const bindGroupLayout1 = device.createBindGroupLayout({ entries: textureTierLayoutEntries() });
    this.tierBinding = new TextureTierBinding(bindGroupLayout1);

    // --- Group 2: the light buffer ---
    this.bindGroupLayout2 = device.createBindGroupLayout({
      entries: [
        // One layer per light group (LightGroupsPass).
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform', minBindingSize: LIGHTING_UNIFORM_BYTES } },
      ],
    });
    // Half-resolution buffer, full-resolution draw: bilinear upsampling.
    this.lightSampler = device.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
    });
    // LightingUniform: enabled, the layer→group table (2 × u32), pad = 16
    // bytes. `enabled` is fixed for the lifetime of the pass (a graph is lit or
    // not); the table is rewritten every frame in prepare().
    this.lightingBuffer = device.createBuffer({ size: LIGHTING_UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(this.lightingBuffer, 0, new Uint32Array([this.lit ? 1 : 0, 0, 0, 0]));
    this.placeholderTexture = device.createTexture({
      size: { width: 1, height: 1, depthOrArrayLayers: 1 },
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      textureBindingViewDimension: '2d-array',
    });
    device.queue.writeTexture(
      { texture: this.placeholderTexture },
      new Uint8Array([255, 255, 255, 255]),
      { bytesPerRow: 4 },
      { width: 1, height: 1 },
    );
    this.placeholderView = this.placeholderTexture.createView({ dimension: '2d-array' });

    // --- Group 3: Declarative/custom MaterialUniform + texture + per-entity extended C4.1 state ---
    this.bindGroupLayout3 = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform', minBindingSize: MATERIAL_UNIFORM_BYTES } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      ],
    });
    this.defaultMaterialBuffer = device.createBuffer({
      size: MATERIAL_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.defaultMaterialTexture = device.createTexture({
      size: { width: 1, height: 1, depthOrArrayLayers: 1 },
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture(
      { texture: this.defaultMaterialTexture },
      new Uint8Array([255, 255, 255, 255]),
      { bytesPerRow: 4 },
      { width: 1, height: 1 },
    );
    this.defaultMaterialView = this.defaultMaterialTexture.createView({ dimension: '2d' });
    this.materialSampler = device.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
    });
    this.entityExtCapacity = INITIAL_EXT_ENTITIES;
    this.entityExtBuffer = device.createBuffer({
      size: this.entityExtCapacity * ENTITY_EXT_FLOATS_PER_SLOT * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this.defaultBindGroup3 = this.createDefaultGroup3(device);

    // ForwardPass writes `scene-hdr`, never the swapchain. Before this was
    // pinned to SCENE_HDR_FORMAT it queried getPreferredCanvasFormat(), which
    // silently clamped the whole scene to [0,1] and left bloom + tonemapping
    // with nothing to work on. See render/formats.ts.
    const format = SCENE_HDR_FORMAT;
    const pipelineLayout = device.createPipelineLayout({
      bindGroupLayouts: [bindGroupLayout0, bindGroupLayout1, this.bindGroupLayout2, this.bindGroupLayout3],
    });
    this.pipelineLayout = pipelineLayout;
    const vertexBufferLayout: GPUVertexBufferLayout = {
      arrayStride: 12,
      attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' as GPUVertexFormat }],
    };

    const multisampleOpt = this.sampleCount === 4 ? { multisample: { count: 4 } } : {};

    // Transparent: depth write disabled, premultiplied-alpha blend (C3.1).
    // Only the uber pipeline uses it (design 5b §6.2): there are no per-type
    // transparent pipelines any more.
    const blendedTarget: GPUColorTargetState = {
      format,
      blend: blendStateForMode(0),
    };
    const transparentPipeline = (module: GPUShaderModule): GPURenderPipeline => device.createRenderPipeline({
      layout: pipelineLayout,
      vertex: { module, entryPoint: 'vs_main', buffers: [vertexBufferLayout] },
      fragment: { module, entryPoint: 'fs_main', targets: [blendedTarget] },
      depthStencil: { format: 'depth24plus-stencil8', depthWriteEnabled: false, depthCompare: 'less' },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      ...multisampleOpt,
    });

    // --- Opaque: one pipeline per primitive type (depth write, no blend) ---
    this.shaderModules.clear();
    this.specialPipelines.clear();
    this.opaquePipelines.clear();
    for (const [typeStr, source] of Object.entries(sources)) {
      const type = Number(typeStr);
      const module = device.createShaderModule({ code: source });
      this.shaderModules.set(type, module);

      // Opaque pipeline: depth write enabled, no blend
      const opaquePipeline = device.createRenderPipeline({
        layout: pipelineLayout,
        vertex: { module, entryPoint: 'vs_main', buffers: [vertexBufferLayout] },
        fragment: { module, entryPoint: 'fs_main', targets: [{ format }] },
        depthStencil: { format: 'depth24plus-stencil8', depthWriteEnabled: true, depthCompare: 'less' },
        primitive: { topology: 'triangle-list', cullMode: 'none' },
        ...multisampleOpt,
      });
      this.opaquePipelines.set(type, opaquePipeline);
    }

    // --- Transparent: ONE uber pipeline for every primitive type (design 5b §6.2) ---
    // It draws every visible transparent of types 0-5, back to front, in the
    // one draw of execute().
    const uberModule = device.createShaderModule({ code: uberSource });
    this.uberModule = uberModule;
    this.uberPipeline = transparentPipeline(uberModule);

    // Two group 0s, identical but for binding 2: the cull's visible indices
    // for the opaque draws, the sorted order for the uber draw. The shaders
    // read `visibleIndices[instance_index]` either way. `transparent-order`
    // may start as a 4-byte lazy placeholder and be replaced once transparents appear.
    this.bindGroup0 = this.createGroup0(device, visibleIndicesBuffer);
    this.bindGroup0Sorted = this.createGroup0(device, transparentOrderBuffer);
    this.boundTransparentOrder = transparentOrderBuffer;
    this.bucketBindGroup0 = [];
    this.vpBucketBindGroup0 = [];
    if (!this.indirectFirstInstance) {
      this.rebuildBucketGroup0s(device, visibleIndicesBuffer);
    }

    this.bindGroup1 = this.tierBinding.current(device, resources);

    this.vectorSourcesRegistered = false;
    this.compileBuiltinVectorShaders();
    for (const [typeId, src] of this.customPrimitiveSources) {
      this.compileCustomPrimitive(typeId, src);
    }
  }

  private createDefaultGroup3(device: GPUDevice): GPUBindGroup {
    return device.createBindGroup({
      layout: this.bindGroupLayout3!,
      entries: [
        { binding: 0, resource: { buffer: this.defaultMaterialBuffer! } },
        { binding: 1, resource: this.defaultMaterialView! },
        { binding: 2, resource: this.materialSampler! },
        { binding: 3, resource: { buffer: this.entityExtBuffer! } },
      ],
    });
  }

  private ensureEntityExtCapacity(device: GPUDevice, entityCount: number): void {
    const needed = Math.max(INITIAL_EXT_ENTITIES, entityCount);
    if (needed <= this.entityExtCapacity) return;
    let nextCap = Math.max(INITIAL_EXT_ENTITIES, this.entityExtCapacity);
    while (nextCap < needed) nextCap *= 2;
    this.entityExtBuffer?.destroy();
    this.entityExtCapacity = nextCap;
    this.entityExtBuffer = device.createBuffer({
      size: nextCap * ENTITY_EXT_FLOATS_PER_SLOT * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this.extScratchF32 = new Float32Array(nextCap * ENTITY_EXT_FLOATS_PER_SLOT);
    this.extScratchU32 = new Uint32Array(this.extScratchF32.buffer);
    this.defaultBindGroup3 = this.createDefaultGroup3(device);
  }

  private ensureSpecialIndicesBuffer(device: GPUDevice, entityCount: number): void {
    const needed = Math.max(INITIAL_EXT_ENTITIES, entityCount);
    if (!this.specialIndicesBuffer || needed > this.specialIndicesCapacity) {
      let nextCap = Math.max(INITIAL_EXT_ENTITIES, this.specialIndicesCapacity);
      while (nextCap < needed) nextCap *= 2;
      this.specialIndicesBuffer?.destroy();
      this.specialIndicesCapacity = nextCap;
      this.specialIndicesBuffer = device.createBuffer({
        size: nextCap * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      this.specialOrderScratch = new Uint32Array(nextCap);
      this.bindGroup0Special = this.createGroup0(device, this.specialIndicesBuffer);
    } else if (!this.bindGroup0Special) {
      this.bindGroup0Special = this.createGroup0(device, this.specialIndicesBuffer);
    }
  }

  private rebuildBasePipelines(device: GPUDevice, pipelineLayout: GPUPipelineLayout): void {
    const format = SCENE_HDR_FORMAT;
    const vertexBufferLayout: GPUVertexBufferLayout = {
      arrayStride: 12,
      attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' as GPUVertexFormat }],
    };
    const multisampleOpt = this.sampleCount === 4 ? { multisample: { count: 4 } } : {};
    const blendedTarget: GPUColorTargetState = { format, blend: blendStateForMode(0) };

    this.opaquePipelines.clear();
    this.specialPipelines.clear();
    for (const [type, module] of this.shaderModules) {
      if (type >= 7) continue;
      this.opaquePipelines.set(type, device.createRenderPipeline({
        layout: pipelineLayout,
        vertex: { module, entryPoint: 'vs_main', buffers: [vertexBufferLayout] },
        fragment: { module, entryPoint: 'fs_main', targets: [{ format }] },
        depthStencil: { format: 'depth24plus-stencil8', depthWriteEnabled: true, depthCompare: 'less' },
        primitive: { topology: 'triangle-list', cullMode: 'none' },
        ...multisampleOpt,
      }));
    }
    if (this.uberModule) {
      this.uberPipeline = device.createRenderPipeline({
        layout: pipelineLayout,
        vertex: { module: this.uberModule, entryPoint: 'vs_main', buffers: [vertexBufferLayout] },
        fragment: { module: this.uberModule, entryPoint: 'fs_main', targets: [blendedTarget] },
        depthStencil: { format: 'depth24plus-stencil8', depthWriteEnabled: false, depthCompare: 'less' },
        primitive: { topology: 'triangle-list', cullMode: 'none' },
        ...multisampleOpt,
      });
    }
  }

  private getOrBuildSpecialPipeline(run: DrawRun, samples: 1 | 4 = this.sampleCount, frame?: FrameState): GPURenderPipeline | null {
    const customMatMod = run.materialId > 0 ? (frame?.resolveMaterialModule?.(run.materialId) ?? null) : null;
    const isMesh2d = run.primType === RenderPrimitiveType.Mesh2D || run.meshHandle > 0;
    const effectivePrim = isMesh2d ? RenderPrimitiveType.Mesh2D : run.primType;
    if (!customMatMod && samples === this.sampleCount && !run.isTransparent && run.blendMode === 0 && !run.stencilMode && run.writeColor && effectivePrim < 7) {
      return this.opaquePipelines.get(effectivePrim) ?? null;
    }
    if (!customMatMod && samples === this.sampleCount && run.isTransparent && run.blendMode === 0 && !run.stencilMode && run.writeColor && effectivePrim < 7) {
      return this.uberPipeline;
    }
    if (!this.device || !this.pipelineLayout) return null;
    const module = isMesh2d
      ? (this.shaderModules.get(RenderPrimitiveType.Mesh2D) ?? null)
      : (customMatMod ?? (effectivePrim >= 64
        ? (this.shaderModules.get(effectivePrim) ?? this.shaderModules.get(0) ?? this.uberModule)
        : (this.shaderModules.get(effectivePrim) ?? this.uberModule)));
    if (!module) return null;

    const moduleKey = effectivePrim >= 64 && !this.shaderModules.has(effectivePrim) ? 0 : effectivePrim;
    const matSuffix = !isMesh2d && customMatMod ? `:m${run.materialId}` : '';
    const key = `${moduleKey}:${run.isTransparent ? 1 : 0}:${run.blendMode}:${run.stencilMode ?? 'none'}:${run.writeColor ? 1 : 0}:${samples}${matSuffix}`;
    const existing = this.specialPipelines.get(key);
    if (existing) return existing;

    const target: GPUColorTargetState = {
      format: SCENE_HDR_FORMAT,
      ...(run.isTransparent || run.blendMode !== 0 ? { blend: blendStateForMode(run.blendMode) } : {}),
      ...(run.writeColor ? {} : { writeMask: 0 }),
    };
    const stencilState = run.stencilMode ? stencilFaceState(run.stencilMode) : undefined;
    const vertexBuffers: GPUVertexBufferLayout[] = isMesh2d
      ? [{
          arrayStride: MESH2D_VERTEX_STRIDE_BYTES,
          attributes: [
            { shaderLocation: 0, offset: 0, format: 'float32x2' as GPUVertexFormat },
            { shaderLocation: 1, offset: 8, format: 'float32x2' as GPUVertexFormat },
            { shaderLocation: 2, offset: 16, format: 'float32x4' as GPUVertexFormat },
          ],
        }]
      : [{ arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' as GPUVertexFormat }] }];
    const pipeline = this.device.createRenderPipeline({
      layout: this.pipelineLayout,
      vertex: {
        module,
        entryPoint: 'vs_main',
        buffers: vertexBuffers,
      },
      fragment: { module, entryPoint: 'fs_main', targets: [target] },
      depthStencil: {
        format: 'depth24plus-stencil8',
        depthWriteEnabled: !run.isTransparent && run.writeColor,
        depthCompare: 'less',
        ...(stencilState ? { stencilFront: stencilState, stencilBack: stencilState } : {}),
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      ...(samples === 4 ? { multisample: { count: 4 } } : {}),
    });
    this.specialPipelines.set(key, pipeline);
    return pipeline;
  }

  private createGroup0(
    device: GPUDevice,
    visible: GPUBuffer,
    camBuffer: GPUBuffer = this.cameraBuffer!,
    camOffset = 0,
    sliced = this.cameraSliceCap > 1,
    visibleSlice?: { offset: number; size: number },
  ): GPUBindGroup {
    const camResource: GPUBufferBinding = (sliced || camOffset > 0)
      ? { buffer: camBuffer, offset: camOffset, size: CAMERA_UNIFORM_BYTES }
      : { buffer: camBuffer };
    const visResource: GPUBufferBinding = visibleSlice
      ? { buffer: visible, offset: visibleSlice.offset, size: visibleSlice.size }
      : { buffer: visible };
    return device.createBindGroup({
      layout: this.bindGroupLayout0!,
      entries: [
        { binding: 0, resource: camResource },
        { binding: 1, resource: { buffer: this.transformBuffer! } },
        { binding: 2, resource: visResource },
        { binding: 3, resource: { buffer: this.texIndexBuffer! } },
        { binding: 4, resource: { buffer: this.renderMetaBuffer! } },
        { binding: 5, resource: { buffer: this.primParamsBuffer! } },
      ],
    });
  }

  private rebuildBucketGroup0s(device: GPUDevice, visible: GPUBuffer): void {
    if (!this.bindGroupLayout0 || !this.cameraBuffer) return;
    const regionBytes = this.bucketRegionStride * 4;
    this.bucketBindGroup0 = new Array<GPUBindGroup>(OPAQUE_DRAW_BUCKETS);
    for (let bucket = 0; bucket < OPAQUE_DRAW_BUCKETS; bucket++) {
      this.bucketBindGroup0[bucket] = this.createGroup0(
        device,
        visible,
        this.cameraBuffer,
        0,
        this.cameraSliceCap > 1,
        { offset: bucket * regionBytes, size: regionBytes },
      );
    }
    this.vpBucketBindGroup0 = [];
  }

  private getViewportBucketGroup0(
    device: GPUDevice,
    resources: ResourcePool,
    viewportIndex: number,
    argSlot: number,
  ): GPUBindGroup | null {
    if (viewportIndex === 0) return this.bucketBindGroup0[argSlot] ?? null;
    if (!this.cameraBuffer || !this.bindGroupLayout0) return null;
    const vis = this.visibleIndicesBuffer ?? resources.getBuffer('visible-indices');
    if (!vis) return null;
    let row = this.vpBucketBindGroup0[viewportIndex];
    if (!row) {
      row = new Array<GPUBindGroup>(OPAQUE_DRAW_BUCKETS);
      this.vpBucketBindGroup0[viewportIndex] = row;
    }
    let bg = row[argSlot];
    if (!bg) {
      const regionBytes = this.bucketRegionStride * 4;
      bg = this.createGroup0(
        device,
        vis,
        this.cameraBuffer,
        viewportIndex * CAMERA_SLICE_STRIDE,
        true,
        { offset: argSlot * regionBytes, size: regionBytes },
      );
      row[argSlot] = bg;
    }
    return bg;
  }

  private ensureCameraSliceCapacity(device: GPUDevice, resources: ResourcePool, needed: number): void {
    const target = Math.max(1, needed);
    if (target <= this.cameraSliceCap) return;
    let nextCap = Math.max(1, this.cameraSliceCap);
    while (nextCap < target) nextCap *= 2;
    this.cameraBuffer?.destroy();
    this.cameraSliceCap = nextCap;
    this.cameraBuffer = device.createBuffer({
      size: nextCap * CAMERA_SLICE_STRIDE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.vpBindGroup0 = [];
    this.vpBindGroup0Sorted = [];
    this.vpBindGroup0Special = [];
    this.vpBucketBindGroup0 = [];
    const vis = this.visibleIndicesBuffer ?? resources.getBuffer('visible-indices');
    if (vis && this.bindGroupLayout0) {
      this.bindGroup0 = this.createGroup0(device, vis, this.cameraBuffer, 0, true);
      if (!this.indirectFirstInstance) {
        this.rebuildBucketGroup0s(device, vis);
      }
    }
    const tOrder = this.boundTransparentOrder ?? resources.getBuffer('transparent-order');
    if (tOrder && this.bindGroupLayout0) {
      this.bindGroup0Sorted = this.createGroup0(device, tOrder, this.cameraBuffer, 0, true);
      this.boundTransparentOrder = tOrder;
    }
    if (this.specialIndicesBuffer && this.bindGroupLayout0) {
      this.bindGroup0Special = this.createGroup0(device, this.specialIndicesBuffer, this.cameraBuffer, 0, true);
    }
  }

  private getViewportGroup0(
    device: GPUDevice,
    resources: ResourcePool,
    index: number,
    variant: 'opaque' | 'sorted' | 'special',
  ): GPUBindGroup | null {
    if (index === 0) {
      if (variant === 'special') return this.bindGroup0Special;
      return variant === 'sorted' ? this.bindGroup0Sorted : this.bindGroup0;
    }
    if (!this.cameraBuffer || !this.bindGroupLayout0) return null;
    if (variant === 'opaque') {
      let bg = this.vpBindGroup0[index];
      if (!bg) {
        const vis = this.visibleIndicesBuffer ?? resources.getBuffer('visible-indices');
        if (!vis) return null;
        bg = this.createGroup0(device, vis, this.cameraBuffer, index * CAMERA_SLICE_STRIDE, true);
        this.vpBindGroup0[index] = bg;
      }
      return bg;
    }
    if (variant === 'sorted') {
      let bg = this.vpBindGroup0Sorted[index];
      if (!bg) {
        const tOrder = this.boundTransparentOrder ?? resources.getBuffer('transparent-order');
        if (!tOrder) return null;
        bg = this.createGroup0(device, tOrder, this.cameraBuffer, index * CAMERA_SLICE_STRIDE, true);
        this.vpBindGroup0Sorted[index] = bg;
      }
      return bg;
    }
    let bg = this.vpBindGroup0Special[index];
    if (!bg && this.specialIndicesBuffer) {
      bg = this.createGroup0(device, this.specialIndicesBuffer, this.cameraBuffer, index * CAMERA_SLICE_STRIDE, true);
      this.vpBindGroup0Special[index] = bg;
    }
    return bg ?? null;
  }

  private syncEntityExt(device: GPUDevice, frame: FrameState): void {
    const ers = frame.entityRenderState;
    if (frame.entityCount > 0 && ((ers && ers.hasExtData) || this.extWasNonZero)) {
      this.ensureEntityExtCapacity(device, frame.entityCount);
      if (this.entityExtBuffer) {
        if (ers && ers.hasExtData) {
          packEntityExtBuffer(ers, frame.entityIds, frame.entityCount, this.extScratchF32, this.extScratchU32);
          this.extWasNonZero = true;
        } else {
          this.extScratchF32.fill(0, 0, frame.entityCount * ENTITY_EXT_FLOATS_PER_SLOT);
          this.extWasNonZero = false;
        }
        device.queue.writeBuffer(this.entityExtBuffer, 0, this.extScratchF32, 0, frame.entityCount * ENTITY_EXT_FLOATS_PER_SLOT);
      }
    }
  }

  private ensureRtIndicesBuffer(device: GPUDevice, entityCount: number): void {
    const needed = Math.max(INITIAL_EXT_ENTITIES, entityCount);
    if (!this.rtIndicesBuffer || needed > this.rtIndicesCapacity) {
      let nextCap = Math.max(INITIAL_EXT_ENTITIES, this.rtIndicesCapacity);
      while (nextCap < needed) nextCap *= 2;
      this.rtIndicesBuffer?.destroy();
      this.rtIndicesCapacity = nextCap;
      this.rtIndicesBuffer = device.createBuffer({
        size: nextCap * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      this.rtOrderScratch = new Uint32Array(nextCap);
      this.rtBindGroup0 = null;
    }
    if (!this.rtCameraBuffer) {
      this.rtCameraBuffer = device.createBuffer({
        size: CAMERA_UNIFORM_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      this.rtBindGroup0 = null;
    }
    if (!this.rtBindGroup0 && this.bindGroupLayout0 && this.rtIndicesBuffer && this.rtCameraBuffer) {
      this.rtBindGroup0 = this.createGroup0(device, this.rtIndicesBuffer, this.rtCameraBuffer, 0, false);
    }
  }

  prepare(device: GPUDevice, frame: FrameState): void {
    if (!this.cameraBuffer) return;
    // The matrix and the canvas size (line_vs turns pixel widths into NDC
    // with it); occluderLayers stays 0.
    const viewports = frame.viewports;
    if (viewports && viewports.length > 0) {
      if (viewports.length > this.cameraSliceCap) {
        this.cameraBuffer.destroy();
        let nextCap = Math.max(1, this.cameraSliceCap);
        while (nextCap < viewports.length) nextCap *= 2;
        this.cameraSliceCap = nextCap;
        this.cameraBuffer = device.createBuffer({
          size: nextCap * CAMERA_SLICE_STRIDE,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });
        this.vpBindGroup0 = [];
        this.vpBindGroup0Sorted = [];
        this.vpBindGroup0Special = [];
        this.vpBucketBindGroup0 = [];
        if (this.visibleIndicesBuffer && this.bindGroupLayout0) {
          this.bindGroup0 = this.createGroup0(device, this.visibleIndicesBuffer, this.cameraBuffer, 0, true);
          if (!this.indirectFirstInstance) {
            this.rebuildBucketGroup0s(device, this.visibleIndicesBuffer);
          }
        }
        if (this.boundTransparentOrder && this.bindGroupLayout0) {
          this.bindGroup0Sorted = this.createGroup0(device, this.boundTransparentOrder, this.cameraBuffer, 0, true);
        }
        if (this.specialIndicesBuffer && this.bindGroupLayout0) {
          this.bindGroup0Special = this.createGroup0(device, this.specialIndicesBuffer, this.cameraBuffer, 0, true);
        }
      }
      for (let i = 0; i < viewports.length; i++) {
        const vp = viewports[i];
        const mat = vp.camera?.viewProjection ?? vp.viewProjection ?? frame.cameraViewProjection;
        new Float32Array(this.cameraData, 0, 16).set(mat);
        new Float32Array(this.cameraData, 68, 2).set([Math.max(1, vp.width), Math.max(1, vp.height)]);
        device.queue.writeBuffer(this.cameraBuffer, i * CAMERA_SLICE_STRIDE, this.cameraData);
      }
    } else {
      new Float32Array(this.cameraData, 0, 16).set(frame.cameraViewProjection);
      new Float32Array(this.cameraData, 68, 2).set([frame.canvasWidth, frame.canvasHeight]);
      device.queue.writeBuffer(this.cameraBuffer, 0, this.cameraData);
    }
    if (this.lightingBuffer) {
      const [lo, hi] = frame.lightGroups?.layerToGroup ?? [0, 0];
      this.lightingData[0] = this.lit ? 1 : 0;
      this.lightingData[1] = lo;
      this.lightingData[2] = hi;
      this.lightingData[3] = frame.lightGroups?.groups?.length ?? 0;
      device.queue.writeBuffer(this.lightingBuffer, 0, this.lightingData);
    }
  }

  execute(encoder: GPUCommandEncoder, frame: FrameState, resources: ResourcePool): void {
    this._lastDrawCalls = 0;
    if (this.device && this.tierBinding) this.bindGroup1 = this.tierBinding.current(this.device, resources);
    const bindGroup2 = this.lightBindGroup(resources);
    if (frame.transparentCount !== 0 && this.device && this.bindGroupLayout0) {
      const tOrder = resources.getBuffer('transparent-order');
      if (tOrder && tOrder !== this.boundTransparentOrder) {
        this.bindGroup0Sorted = this.createGroup0(this.device, tOrder);
        this.boundTransparentOrder = tOrder;
      }
    }
    if (this.opaquePipelines.size === 0 || !this.uberPipeline || !this.vertexBuffer || !this.indexBuffer
      || !this.bindGroup0 || !this.bindGroup0Sorted || !this.bindGroup1 || !bindGroup2
      || !this.defaultBindGroup3 || !this.indirectBuffer || !this.transparentArgsBuffer) return;

    // Get render target view (scene-hdr intermediate for post-processing)
    const targetView = resources.getTextureView('scene-hdr');
    if (!targetView) return;

    // Ensure depth texture exists and matches canvas size
    this.ensureDepthTexture(frame.canvasWidth, frame.canvasHeight);
    if (!this.depthTexture) return;

    const cw = Math.max(1, Math.floor(frame.canvasWidth));
    const ch = Math.max(1, Math.floor(frame.canvasHeight));

    // Sync entityExt & ordered draw runs BEFORE opening the render pass so writeBuffer lands first.
    const ers = frame.entityRenderState;
    if (this.device) {
      this.syncEntityExt(this.device, frame);
    }

    const viewports = frame.viewports;
    if (this.device && viewports && viewports.length > 0) {
      const prevCap = this.cameraSliceCap;
      this.ensureCameraSliceCapacity(this.device, resources, viewports.length);
      if (this.cameraBuffer && (prevCap !== this.cameraSliceCap || this.vpBindGroup0.length === 0)) {
        for (let i = 0; i < viewports.length; i++) {
          const vp = viewports[i];
          const mat = vp.camera?.viewProjection ?? vp.viewProjection ?? frame.cameraViewProjection;
          new Float32Array(this.cameraData, 0, 16).set(mat);
          new Float32Array(this.cameraData, 68, 2).set([Math.max(1, vp.width), Math.max(1, vp.height)]);
          this.device.queue.writeBuffer(this.cameraBuffer, i * CAMERA_SLICE_STRIDE, this.cameraData);
        }
      }
    }

    let specialRuns: DrawRun[] | null = null;
    if (this.device && ers?.hasSpecialState && frame.entityCount > 0) {
      this.ensureSpecialIndicesBuffer(this.device, frame.entityCount);
      specialRuns = ers.buildOrderedDrawRuns(
        frame.entityIds,
        frame.renderMeta,
        frame.entityCount,
        cw,
        ch,
        this.specialOrderScratch,
        frame.transforms,
      );
      let drawnInstances = 0;
      for (const r of specialRuns) drawnInstances += r.count;
      if (drawnInstances > 0 && this.specialIndicesBuffer) {
        this.device.queue.writeBuffer(this.specialIndicesBuffer, 0, this.specialOrderScratch, 0, drawnInstances);
      }
    }

    const clear = frame.clearColor ?? [SCENE_CLEAR_LINEAR, SCENE_CLEAR_LINEAR, SCENE_CLEAR_LINEAR, 1];
    let colorAttachment: GPURenderPassColorAttachment;
    if (this.sampleCount === 4) {
      this.ensureMsaaColorTexture(cw, ch);
      if (!this.msaaColorTexture) return;
      colorAttachment = {
        view: this.msaaColorTexture.createView(),
        resolveTarget: targetView,
        loadOp: 'clear' as GPULoadOp,
        storeOp: 'discard' as GPUStoreOp,
        clearValue: { r: clear[0], g: clear[1], b: clear[2], a: clear[3] },
      };
    } else {
      colorAttachment = {
        view: targetView,
        loadOp: 'clear' as GPULoadOp,
        storeOp: 'store' as GPUStoreOp,
        clearValue: { r: clear[0], g: clear[1], b: clear[2], a: clear[3] },
      };
    }

    const renderPass = encoder.beginRenderPass({
      colorAttachments: [colorAttachment],
      depthStencilAttachment: {
        view: this.depthTexture.createView(),
        depthLoadOp: 'clear' as GPULoadOp,
        depthStoreOp: 'store' as GPUStoreOp,
        depthClearValue: 1.0,
        stencilLoadOp: 'clear' as GPULoadOp,
        stencilStoreOp: 'store' as GPUStoreOp,
        stencilClearValue: 0,
      },
    });

    const emitRuns = (
      runs: readonly DrawRun[],
      bg0: GPUBindGroup,
      clipBoundsX: number,
      clipBoundsY: number,
      clipBoundsW: number,
      clipBoundsH: number,
    ): void => {
      for (const run of runs) {
        const pipeline = this.getOrBuildSpecialPipeline(run, this.sampleCount, frame);
        if (!pipeline) continue;
        let sx = clipBoundsX;
        let sy = clipBoundsY;
        let sw = clipBoundsW;
        let sh = clipBoundsH;
        if (run.clipRect) {
          const rx0 = Math.max(clipBoundsX, run.clipRect.x);
          const ry0 = Math.max(clipBoundsY, run.clipRect.y);
          const rx1 = Math.min(clipBoundsX + clipBoundsW, run.clipRect.x + run.clipRect.width);
          const ry1 = Math.min(clipBoundsY + clipBoundsH, run.clipRect.y + run.clipRect.height);
          sx = Math.max(0, Math.min(cw, rx0));
          sy = Math.max(0, Math.min(ch, ry0));
          sw = Math.max(0, Math.min(cw - sx, rx1 - rx0));
          sh = Math.max(0, Math.min(ch - sy, ry1 - ry0));
          if (sw === 0 || sh === 0) continue;
        }
        const bg3 = (run.materialId > 0 && this.entityExtBuffer
          ? frame.resolveMaterialBindGroup?.(run.materialId, this.entityExtBuffer)
          : null) ?? this.defaultBindGroup3!;
        const mesh = run.meshHandle > 0 ? this.meshManager?.get(run.meshHandle) : null;
        if (run.meshHandle > 0 && (!mesh || mesh.indexCount === 0)) continue;
        renderPass.setPipeline(pipeline);
        if (mesh) {
          renderPass.setVertexBuffer(0, mesh.vertexBuffer);
          renderPass.setIndexBuffer(mesh.indexBuffer, mesh.indexFormat);
        } else {
          renderPass.setVertexBuffer(0, this.vertexBuffer!);
          renderPass.setIndexBuffer(this.indexBuffer!, 'uint16');
        }
        renderPass.setBindGroup(0, bg0);
        renderPass.setBindGroup(1, this.bindGroup1!);
        renderPass.setBindGroup(2, bindGroup2);
        renderPass.setBindGroup(3, bg3);
        if (typeof renderPass.setScissorRect === 'function') {
          renderPass.setScissorRect(sx, sy, sw, sh);
        }
        if (typeof renderPass.setStencilReference === 'function') {
          renderPass.setStencilReference(run.stencilMode ? run.stencilRef : 0);
        }
        if (typeof renderPass.drawIndexed === 'function') {
          renderPass.drawIndexed(mesh ? mesh.indexCount : 6, run.count, 0, 0, run.firstInstance);
        this._lastDrawCalls += 1;
        }
      }
    };

    if (viewports && viewports.length > 0 && this.device) {
      for (let vi = 0; vi < viewports.length; vi++) {
        const vp = viewports[vi];
        const vx = Math.max(0, Math.min(cw, Math.floor(vp.x)));
        const vy = Math.max(0, Math.min(ch, Math.floor(vp.y)));
        const vw = Math.max(0, Math.min(cw - vx, Math.floor(vp.width)));
        const vh = Math.max(0, Math.min(ch - vy, Math.floor(vp.height)));
        if (vw === 0 || vh === 0) continue;

        if (typeof renderPass.setViewport === 'function') {
          renderPass.setViewport(vx, vy, vw, vh, 0, 1);
        }

        if (specialRuns !== null) {
          const bg0Sp = this.getViewportGroup0(this.device, resources, vi, 'special');
          if (bg0Sp) emitRuns(specialRuns, bg0Sp, vx, vy, vw, vh);
          continue;
        }

        if (typeof renderPass.setScissorRect === 'function') {
          renderPass.setScissorRect(vx, vy, vw, vh);
        }
        const bg0Op = this.getViewportGroup0(this.device, resources, vi, 'opaque');
        if (bg0Op) {
          for (const [primType, pipeline] of this.opaquePipelines) {
            renderPass.setPipeline(pipeline);
            renderPass.setVertexBuffer(0, this.vertexBuffer);
            renderPass.setIndexBuffer(this.indexBuffer, 'uint16');
            renderPass.setBindGroup(0, bg0Op);
            renderPass.setBindGroup(1, this.bindGroup1);
            renderPass.setBindGroup(2, bindGroup2);
            renderPass.setBindGroup(3, this.defaultBindGroup3);
            for (let bucket = 0; bucket < BUCKETS_PER_TYPE; bucket++) {
              const argSlot = primType * BUCKETS_PER_TYPE + bucket;
              if (!this.indirectFirstInstance) {
                const bucketBg = this.getViewportBucketGroup0(this.device, resources, vi, argSlot);
                if (bucketBg) renderPass.setBindGroup(0, bucketBg);
              }
              renderPass.drawIndexedIndirect(this.indirectBuffer, argSlot * 20);
        this._lastDrawCalls += 1;
            }
          }
        }
        if (frame.transparentCount !== 0) {
          const bg0Tr = this.getViewportGroup0(this.device, resources, vi, 'sorted');
          if (bg0Tr) {
            renderPass.setPipeline(this.uberPipeline);
            renderPass.setVertexBuffer(0, this.vertexBuffer);
            renderPass.setIndexBuffer(this.indexBuffer, 'uint16');
            renderPass.setBindGroup(0, bg0Tr);
            renderPass.setBindGroup(1, this.bindGroup1);
            renderPass.setBindGroup(2, bindGroup2);
            renderPass.setBindGroup(3, this.defaultBindGroup3);
            renderPass.drawIndexedIndirect(this.transparentArgsBuffer, H_DRAW * 4);
      this._lastDrawCalls += 1;
          }
        }
      }
      renderPass.end();
      return;
    }

    if (specialRuns !== null && this.bindGroup0Special) {
      emitRuns(specialRuns, this.bindGroup0Special, 0, 0, cw, ch);
      renderPass.end();
      return;
    }

    // --- Sub-pass 1: Opaque entities (buckets 0-11, types 0-5) ---
    // Depth write enabled, no alpha blend.
    for (const [primType, pipeline] of this.opaquePipelines) {
      renderPass.setPipeline(pipeline);
      renderPass.setVertexBuffer(0, this.vertexBuffer);
      renderPass.setIndexBuffer(this.indexBuffer, 'uint16');
      renderPass.setBindGroup(0, this.bindGroup0);
      renderPass.setBindGroup(1, this.bindGroup1);
      renderPass.setBindGroup(2, bindGroup2);
      renderPass.setBindGroup(3, this.defaultBindGroup3);
      for (let bucket = 0; bucket < BUCKETS_PER_TYPE; bucket++) {
        const argSlot = primType * BUCKETS_PER_TYPE + bucket;
        if (!this.indirectFirstInstance) {
          const bucketBg = this.bucketBindGroup0[argSlot];
          if (bucketBg) renderPass.setBindGroup(0, bucketBg);
        }
        renderPass.drawIndexedIndirect(this.indirectBuffer, argSlot * 20);
        this._lastDrawCalls += 1;
      }
    }

    // --- Sub-pass 2: every transparent primitive, back to front, in ONE draw ---
    // TransparentSortPass wrote the visible transparents of types 0-5 into
    // `transparent-order`, sorted by (world z, external id), and the draw
    // arguments at word H_DRAW of `transparent-args`. With nothing transparent
    // the sort encodes nothing: skip the draw too (prepare() has also reset n).
    if (frame.transparentCount !== 0) {
      renderPass.setPipeline(this.uberPipeline);
      renderPass.setVertexBuffer(0, this.vertexBuffer);
      renderPass.setIndexBuffer(this.indexBuffer, 'uint16');
      renderPass.setBindGroup(0, this.bindGroup0Sorted);
      renderPass.setBindGroup(1, this.bindGroup1);
      renderPass.setBindGroup(2, bindGroup2);
      renderPass.setBindGroup(3, this.defaultBindGroup3);
      renderPass.drawIndexedIndirect(this.transparentArgsBuffer, H_DRAW * 4);
      this._lastDrawCalls += 1;
    }

    renderPass.end();
  }

  /**
   * Render scene entities into an offscreen `rgba16float` RenderTarget color attachment (C4.2).
   * Automatically skips entities referencing `excludeTexHandle` to avoid self-feedback.
   */
  executeOffscreen(
    encoder: GPUCommandEncoder,
    frame: FrameState,
    resources: ResourcePool,
    targetView: GPUTextureView,
    depthTexture: GPUTexture,
    width: number,
    height: number,
    cameraVP: Float32Array,
    clearColor: readonly [number, number, number, number],
    excludeTexHandle = 0,
  ): void {
    if (!this.device || !this.vertexBuffer || !this.indexBuffer || !this.defaultBindGroup3) return;
    if (this.tierBinding) this.bindGroup1 = this.tierBinding.current(this.device, resources);
    const bindGroup2 = this.lightBindGroup(resources);
    if (!this.bindGroup1 || !bindGroup2) return;

    const rw = Math.max(1, Math.floor(width));
    const rh = Math.max(1, Math.floor(height));
    this.syncEntityExt(this.device, frame);
    this.ensureRtIndicesBuffer(this.device, Math.max(1, frame.entityCount));
    if (!this.rtCameraBuffer || !this.rtIndicesBuffer || !this.rtBindGroup0) return;

    new Float32Array(this.cameraData, 0, 16).set(cameraVP);
    new Float32Array(this.cameraData, 68, 2).set([rw, rh]);
    this.device.queue.writeBuffer(this.rtCameraBuffer, 0, this.cameraData);

    const ers = frame.entityRenderState ?? this.fallbackErs;
    const runs = frame.entityCount > 0
      ? ers.buildOrderedDrawRuns(
          frame.entityIds,
          frame.renderMeta,
          frame.entityCount,
          rw,
          rh,
          this.rtOrderScratch,
          frame.transforms,
          frame.texIndices,
          excludeTexHandle,
        )
      : [];
    let totalInstances = 0;
    for (const r of runs) totalInstances += r.count;
    if (totalInstances > 0) {
      this.device.queue.writeBuffer(this.rtIndicesBuffer, 0, this.rtOrderScratch, 0, totalInstances);
    }

    const renderPass = encoder.beginRenderPass({
      colorAttachments: [{
        view: targetView,
        loadOp: 'clear' as GPULoadOp,
        storeOp: 'store' as GPUStoreOp,
        clearValue: { r: clearColor[0], g: clearColor[1], b: clearColor[2], a: clearColor[3] },
      }],
      depthStencilAttachment: {
        view: depthTexture.createView(),
        depthLoadOp: 'clear' as GPULoadOp,
        depthStoreOp: 'store' as GPUStoreOp,
        depthClearValue: 1.0,
        stencilLoadOp: 'clear' as GPULoadOp,
        stencilStoreOp: 'store' as GPUStoreOp,
        stencilClearValue: 0,
      },
    });

    for (const run of runs) {
      const pipeline = this.getOrBuildSpecialPipeline(run, 1, frame);
      if (!pipeline) continue;
      let sx = 0;
      let sy = 0;
      let sw = rw;
      let sh = rh;
      if (run.clipRect) {
        sx = Math.max(0, Math.min(rw, run.clipRect.x));
        sy = Math.max(0, Math.min(rh, run.clipRect.y));
        sw = Math.max(0, Math.min(rw - sx, run.clipRect.width));
        sh = Math.max(0, Math.min(rh - sy, run.clipRect.height));
        if (sw === 0 || sh === 0) continue;
      }
      const bg3 = (run.materialId > 0 && this.entityExtBuffer
        ? frame.resolveMaterialBindGroup?.(run.materialId, this.entityExtBuffer)
        : null) ?? this.defaultBindGroup3;
      const mesh = run.meshHandle > 0 ? this.meshManager?.get(run.meshHandle) : null;
      if (run.meshHandle > 0 && (!mesh || mesh.indexCount === 0)) continue;
      renderPass.setPipeline(pipeline);
      if (mesh) {
        renderPass.setVertexBuffer(0, mesh.vertexBuffer);
        renderPass.setIndexBuffer(mesh.indexBuffer, mesh.indexFormat);
      } else {
        renderPass.setVertexBuffer(0, this.vertexBuffer);
        renderPass.setIndexBuffer(this.indexBuffer, 'uint16');
      }
      renderPass.setBindGroup(0, this.rtBindGroup0);
      renderPass.setBindGroup(1, this.bindGroup1);
      renderPass.setBindGroup(2, bindGroup2);
      renderPass.setBindGroup(3, bg3);
      if (typeof renderPass.setScissorRect === 'function') {
        renderPass.setScissorRect(sx, sy, sw, sh);
      }
      if (typeof renderPass.setStencilReference === 'function') {
        renderPass.setStencilReference(run.stencilMode ? run.stencilRef : 0);
      }
      if (typeof renderPass.drawIndexed === 'function') {
        renderPass.drawIndexed(mesh ? mesh.indexCount : 6, run.count, 0, 0, run.firstInstance);
        this._lastDrawCalls += 1;
      }
    }
    renderPass.end();
  }

  resize(width: number, height: number): void {
    // Depth and MSAA textures lazily recreate when dimensions change.
    if (this.depthWidth !== width || this.depthHeight !== height) {
      this.depthWidth = 0;
      this.depthHeight = 0;
    }
    if (this.msaaWidth !== width || this.msaaHeight !== height) {
      this.msaaWidth = 0;
      this.msaaHeight = 0;
    }
  }

  /**
   * Group 2 for this frame. Lit, it binds the pool's `light-buffer`, which
   * LightGroupsPass recreates on resize or when the group count grows, so the
   * group follows the view. Before
   * that pass has produced one, the white placeholder stands in: lit sprites
   * then draw as if unlit for that frame, rather than not at all.
   */
  private lightBindGroup(resources: ResourcePool): GPUBindGroup | null {
    if (!this.device || !this.bindGroupLayout2 || !this.lightSampler || !this.lightingBuffer || !this.placeholderView) return null;
    const view = (this.lit ? resources.getTextureView('light-buffer') : undefined) ?? this.placeholderView;
    if (this.bindGroup2 && view === this.boundLightView) return this.bindGroup2;
    this.bindGroup2 = this.device.createBindGroup({
      layout: this.bindGroupLayout2,
      entries: [
        { binding: 0, resource: view },
        { binding: 1, resource: this.lightSampler },
        { binding: 2, resource: { buffer: this.lightingBuffer } },
      ],
    });
    this.boundLightView = view;
    return this.bindGroup2;
  }

  private ensureMsaaColorTexture(width: number, height: number): void {
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    if (this.msaaColorTexture && this.msaaWidth === w && this.msaaHeight === h) return;
    this.msaaColorTexture?.destroy();
    if (!this.device) return;
    this.msaaColorTexture = this.device.createTexture({
      size: { width: w, height: h },
      format: SCENE_HDR_FORMAT,
      sampleCount: 4,
      usage: GPUTextureUsage.RENDER_ATTACHMENT,
    });
    this.msaaWidth = w;
    this.msaaHeight = h;
  }

  private ensureDepthTexture(width: number, height: number): void {
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    if (this.depthTexture && this.depthWidth === w && this.depthHeight === h) return;
    this.depthTexture?.destroy();
    if (!this.device) return;
    this.depthTexture = this.device.createTexture({
      size: { width: w, height: h },
      format: 'depth24plus-stencil8',
      usage: GPUTextureUsage.RENDER_ATTACHMENT,
      ...(this.sampleCount === 4 ? { sampleCount: 4 } : {}),
    });
    this.depthWidth = w;
    this.depthHeight = h;
  }

  destroy(): void {
    this.vertexBuffer?.destroy();
    this.indexBuffer?.destroy();
    this.cameraBuffer?.destroy();
    this.depthTexture?.destroy();
    this.msaaColorTexture?.destroy();
    this.msaaColorTexture = null;
    this.msaaWidth = 0;
    this.msaaHeight = 0;
    this.lightingBuffer?.destroy();
    this.placeholderTexture?.destroy();
    this.lightingBuffer = null;
    this.placeholderTexture = null;
    this.placeholderView = null;
    this.lightSampler = null;
    this.bindGroupLayout2 = null;
    this.bindGroup2 = null;
    this.boundLightView = null;
    this.vertexBuffer = null;
    this.indexBuffer = null;
    this.cameraBuffer = null;
    this.depthTexture = null;
    this.bindGroupLayout3 = null;
    this.defaultBindGroup3 = null;
    this.defaultMaterialBuffer?.destroy();
    this.defaultMaterialBuffer = null;
    this.defaultMaterialTexture?.destroy();
    this.defaultMaterialTexture = null;
    this.defaultMaterialView = null;
    this.materialSampler = null;
    this.entityExtBuffer?.destroy();
    this.entityExtBuffer = null;
    this.entityExtCapacity = 0;
    this.extWasNonZero = false;
    this.specialIndicesBuffer?.destroy();
    this.specialIndicesBuffer = null;
    this.specialIndicesCapacity = 0;
    this.bindGroup0Special = null;
    this.rtCameraBuffer?.destroy();
    this.rtCameraBuffer = null;
    this.rtIndicesBuffer?.destroy();
    this.rtIndicesBuffer = null;
    this.rtIndicesCapacity = 0;
    this.rtBindGroup0 = null;
    this.vpBindGroup0 = [];
    this.vpBindGroup0Sorted = [];
    this.vpBindGroup0Special = [];
    this.bucketBindGroup0 = [];
    this.vpBucketBindGroup0 = [];
    this.cameraSliceCap = 1;
    this.visibleIndicesBuffer = null;
    this.shaderModules.clear();
    this.uberModule = null;
    this.specialPipelines.clear();
    this.pipelineLayout = null;
    this.opaquePipelines.clear();
    this.uberPipeline = null;
    this.bindGroup0 = null;
    this.bindGroup0Sorted = null;
    this.bindGroupLayout0 = null;
    this.transformBuffer = null;
    this.texIndexBuffer = null;
    this.renderMetaBuffer = null;
    this.primParamsBuffer = null;
    this.boundTransparentOrder = null;
    this.bindGroup1 = null;
    this.tierBinding = null;
    // Pool buffers: owned by the renderer, never destroyed here.
    this.indirectBuffer = null;
    this.transparentArgsBuffer = null;
    this.meshManager = null;
    this.vectorSourcesRegistered = false;
    this.device = null;
  }
}
