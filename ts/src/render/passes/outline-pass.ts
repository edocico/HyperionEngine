import type { RenderPass, FrameState } from '../render-pass';
import type { ResourcePool } from '../resource-pool';
import { JFA_FORMAT, SCENE_HDR_FORMAT } from '../formats';
import { srgbToLinear } from '../../color';

const SEED_CAMERA_SIZE = 80;
const JFA_PARAMS_SIZE = 16;
const JFA_PARAMS_STRIDE = 256;
const COMPOSITE_PARAMS_SIZE = 32;
/** Opaque draw buckets: 6 primitive types (0..5) × 2 material buckets (tier0/other) = 12 entries. */
const OPAQUE_BUCKET_COUNT = 12;
const INDIRECT_STRIDE_BYTES = 20;

/**
 * Number of JFA halving passes needed for a target whose larger side is `maxDim` texels.
 * Clamps dimensions `< 1` to `1` so 0×0 canvases always yield at least 1 pass.
 */
export function jfaIterationsForDimension(maxDim: number): number {
  return Math.max(1, Math.ceil(Math.log2(Math.max(1, maxDim))));
}

/** Halving JFA step sizes `[2^(m-1) ... 1]` for target extent `maxDim`. */
export function jfaStepsForDimension(maxDim: number): number[] {
  const m = jfaIterationsForDimension(maxDim);
  return Array.from({ length: m }, (_, i) => 2 ** (m - 1 - i));
}

/**
 * Single composite render-graph node for selection outlines:
 *   stage 'seed'      -> Selection seed across all primitive types 0..5 (opaque + transparent)
 *   stage 'jfa'       -> Dynamic power-of-two Jump Flood chain in pixel space (zero graph rebuilds)
 *   stage 'composite' -> Straight-alpha hardware blend onto `scene-hdr`
 *
 * Owns its private seed/ping-pong targets (`JFA_FORMAT`) and caches GPUBindGroups
 * across frames, rebuilding only when resize or pool buffer growth swaps views/buffers.
 */
export class OutlinePass implements RenderPass {
  private readonly seedShaderSource: string;
  private readonly jfaShaderSource: string;
  private readonly compositeShaderSource: string;

  constructor(shaders?: { seedSource?: string; jfaSource?: string; compositeSource?: string }) {
    this.seedShaderSource = shaders?.seedSource ?? '';
    this.jfaShaderSource = shaders?.jfaSource ?? '';
    this.compositeShaderSource = shaders?.compositeSource ?? '';
  }

  readonly name = 'outline';
  readonly reads = [
    'scene-hdr',
    'visible-indices',
    'entity-transforms',
    'indirect-args',
    'transparent-order',
    'transparent-args',
    'selection-mask',
    'render-meta',
    'prim-params',
  ];
  readonly writes = ['scene-hdr'];
  readonly optional = true;

  outlineColor: [number, number, number, number] = [1.0, 0.8, 0.0, 1.0];
  outlineWidth = 3.0;

  private device: GPUDevice | null = null;
  private vertexBuffer: GPUBuffer | null = null;
  private indexBuffer: GPUBuffer | null = null;

  // Seed stage resources
  private seedPipeline: GPURenderPipeline | null = null;
  private seedBgl: GPUBindGroupLayout | null = null;
  private seedCameraBuffer: GPUBuffer | null = null;
  private readonly seedCameraData = new ArrayBuffer(SEED_CAMERA_SIZE);
  private readonly seedCameraF32 = new Float32Array(this.seedCameraData);
  private seedGroupOpaque: GPUBindGroup | null = null;
  private seedGroupTransparent: GPUBindGroup | null = null;
  private cachedSeedOpaqueIndex: GPUBuffer | null = null;
  private cachedSeedTranspIndex: GPUBuffer | null = null;

  // JFA stage resources
  private jfaPipeline: GPURenderPipeline | null = null;
  private jfaBgl: GPUBindGroupLayout | null = null;
  private jfaParamBuffer: GPUBuffer | null = null;
  private jfaSlices = 0;
  private jfaStepCount = 1;
  private jfaScratchData: ArrayBuffer = new ArrayBuffer(0);
  private jfaScratchF32: Float32Array = new Float32Array(0);
  private readonly jfaBindGroups = new Map<number, { group: GPUBindGroup; input: GPUTextureView }>();

  // Composite stage resources
  private compositePipeline: GPURenderPipeline | null = null;
  private compositeBgl: GPUBindGroupLayout | null = null;
  private compositeParamBuffer: GPUBuffer | null = null;
  private readonly compositeParamData = new ArrayBuffer(COMPOSITE_PARAMS_SIZE);
  private readonly compositeParamF32 = new Float32Array(this.compositeParamData);
  private compositeBindGroup: GPUBindGroup | null = null;
  private cachedCompositeJfaView: GPUTextureView | null = null;

  // Private ping-pong & seed textures
  private seedTex: GPUTexture | null = null;
  private jfaA: GPUTexture | null = null;
  private jfaB: GPUTexture | null = null;
  private seedView: GPUTextureView | null = null;
  private viewA: GPUTextureView | null = null;
  private viewB: GPUTextureView | null = null;
  private texWidth = 0;
  private texHeight = 0;

  setup(device: GPUDevice, _resources: ResourcePool): void {
    this.device = device;
    this.invalidateBindGroups();

    if (!this.seedShaderSource) {
      throw new Error('OutlinePass seedShaderSource must be provided before setup()');
    }
    if (!this.jfaShaderSource) {
      throw new Error('OutlinePass jfaShaderSource must be provided before setup()');
    }
    if (!this.compositeShaderSource) {
      throw new Error('OutlinePass compositeShaderSource must be provided before setup()');
    }

    // --- Unit quad geometry for seed stage ---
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

    // --- 1. Seed pipeline (double-sided per P4 Decision A1, no depth buffer) ---
    this.seedCameraBuffer = device.createBuffer({
      size: SEED_CAMERA_SIZE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.seedBgl = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { type: 'uniform', minBindingSize: SEED_CAMERA_SIZE },
        },
        { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
        { binding: 4, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
        { binding: 5, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
      ],
    });
    const seedModule = device.createShaderModule({ code: this.seedShaderSource });
    this.seedPipeline = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.seedBgl] }),
      vertex: {
        module: seedModule,
        entryPoint: 'vs_main',
        buffers: [{
          arrayStride: 12,
          attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' as GPUVertexFormat }],
        }],
      },
      fragment: {
        module: seedModule,
        entryPoint: 'fs_main',
        targets: [{ format: JFA_FORMAT }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    });

    // --- 2. JFA pipeline (unfilterable textureLoad, no sampler) ---
    this.jfaBgl = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform', minBindingSize: JFA_PARAMS_SIZE } },
      ],
    });
    const jfaModule = device.createShaderModule({ code: this.jfaShaderSource });
    this.jfaPipeline = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.jfaBgl] }),
      vertex: { module: jfaModule, entryPoint: 'vs_main' },
      fragment: {
        module: jfaModule,
        entryPoint: 'fs_main',
        targets: [{ format: JFA_FORMAT }],
      },
      primitive: { topology: 'triangle-list' },
    });

    // --- 3. Composite pipeline (straight-alpha hardware blend onto linear scene-hdr) ---
    this.compositeParamBuffer = device.createBuffer({
      size: COMPOSITE_PARAMS_SIZE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.compositeBgl = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform', minBindingSize: COMPOSITE_PARAMS_SIZE } },
      ],
    });
    const compModule = device.createShaderModule({ code: this.compositeShaderSource });
    this.compositePipeline = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.compositeBgl] }),
      vertex: { module: compModule, entryPoint: 'vs_main' },
      fragment: {
        module: compModule,
        entryPoint: 'fs_main',
        targets: [{
          format: SCENE_HDR_FORMAT,
          blend: {
            color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
            alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
          },
        }],
      },
      primitive: { topology: 'triangle-list' },
    });
  }

  prepare(device: GPUDevice, frame: FrameState): void {
    const w = Math.max(1, Math.floor(frame.canvasWidth));
    const h = Math.max(1, Math.floor(frame.canvasHeight));

    if (this.seedCameraBuffer) {
      this.seedCameraF32.set(frame.cameraViewProjection, 0);
      this.seedCameraF32[16] = w;
      this.seedCameraF32[17] = h;
      this.seedCameraF32[18] = 0;
      this.seedCameraF32[19] = 0;
      device.queue.writeBuffer(this.seedCameraBuffer, 0, this.seedCameraData);
    }

    const steps = jfaStepsForDimension(Math.max(w, h));
    if (!this.jfaParamBuffer || steps.length > this.jfaSlices) {
      this.jfaParamBuffer?.destroy();
      this.jfaParamBuffer = device.createBuffer({
        size: steps.length * JFA_PARAMS_STRIDE,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      this.jfaSlices = steps.length;
      this.jfaBindGroups.clear();
    }
    const neededBytes = steps.length * JFA_PARAMS_STRIDE;
    if (this.jfaScratchData.byteLength !== neededBytes) {
      this.jfaScratchData = new ArrayBuffer(neededBytes);
      this.jfaScratchF32 = new Float32Array(this.jfaScratchData);
    }
    const f32 = this.jfaScratchF32;
    const strideF32 = JFA_PARAMS_STRIDE >>> 2;
    const invW = 1.0 / w;
    const invH = 1.0 / h;
    for (let i = 0; i < steps.length; i++) {
      const base = i * strideF32;
      f32[base] = steps[i];
      f32[base + 1] = invW;
      f32[base + 2] = invH;
      f32[base + 3] = 0;
    }
    device.queue.writeBuffer(this.jfaParamBuffer, 0, this.jfaScratchData);
    this.jfaStepCount = steps.length;

    if (this.compositeParamBuffer) {
      const cf32 = this.compositeParamF32;
      cf32[0] = srgbToLinear(this.outlineColor[0]);
      cf32[1] = srgbToLinear(this.outlineColor[1]);
      cf32[2] = srgbToLinear(this.outlineColor[2]);
      cf32[3] = this.outlineColor[3];
      cf32[4] = this.outlineWidth;
      cf32[5] = invW;
      cf32[6] = invH;
      cf32[7] = 0;
      device.queue.writeBuffer(this.compositeParamBuffer, 0, this.compositeParamData);
    }
  }

  execute(
    encoder: GPUCommandEncoder,
    frame: FrameState,
    resources: ResourcePool,
    stage?: (name: string) => void,
  ): void {
    if (
      !this.device || !this.seedPipeline || !this.jfaPipeline || !this.compositePipeline ||
      !this.vertexBuffer || !this.indexBuffer
    ) {
      return;
    }

    const sceneHdr = resources.getTextureView('scene-hdr');
    const indirectArgs = resources.getBuffer('indirect-args');
    if (!sceneHdr || !indirectArgs) return;

    this.ensureTargets(frame.canvasWidth, frame.canvasHeight);
    if (!this.seedView || !this.viewA || !this.viewB) return;

    // 1. Seed stage (all 12 opaque buckets + optional transparent sorted draw)
    const opaqueGroup = this.resolveSeedGroup(resources, 'visible-indices', false);
    if (!opaqueGroup) return;

    stage?.('seed');
    const seedPass = encoder.beginRenderPass({
      colorAttachments: [{
        view: this.seedView,
        loadOp: 'clear',
        storeOp: 'store',
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
      }],
    });
    seedPass.setPipeline(this.seedPipeline);
    seedPass.setVertexBuffer(0, this.vertexBuffer);
    seedPass.setIndexBuffer(this.indexBuffer, 'uint16');
    seedPass.setBindGroup(0, opaqueGroup);
    for (let bucket = 0; bucket < OPAQUE_BUCKET_COUNT; bucket++) {
      seedPass.drawIndexedIndirect(indirectArgs, bucket * INDIRECT_STRIDE_BYTES);
    }
    if ((frame.transparentCount ?? 0) > 0) {
      const transpArgs = resources.getBuffer('transparent-args');
      const transpGroup = this.resolveSeedGroup(resources, 'transparent-order', true);
      if (transpArgs && transpGroup) {
        seedPass.setBindGroup(0, transpGroup);
        seedPass.drawIndexedIndirect(transpArgs, 0);
      }
    }
    seedPass.end();

    // 2. Dynamic JFA chain (pixel space, power-of-two halving steps)
    stage?.('jfa');
    let input = this.seedView;
    let output = this.seedView;
    for (let i = 0; i < this.jfaStepCount; i++) {
      output = i % 2 === 0 ? this.viewA : this.viewB;
      const group = this.resolveJfaGroup(i, input);
      if (!group) return;
      const jfaPass = encoder.beginRenderPass({
        colorAttachments: [{
          view: output,
          loadOp: 'clear',
          storeOp: 'store',
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
        }],
      });
      jfaPass.setPipeline(this.jfaPipeline);
      jfaPass.setBindGroup(0, group);
      jfaPass.draw(3);
      jfaPass.end();
      input = output;
    }

    // 3. Composite stage (straight-alpha blend onto linear scene-hdr)
    const compGroup = this.resolveCompositeGroup(output);
    if (!compGroup) return;
    stage?.('composite');
    const compPass = encoder.beginRenderPass({
      colorAttachments: [{
        view: sceneHdr,
        loadOp: 'load',
        storeOp: 'store',
      }],
    });
    compPass.setPipeline(this.compositePipeline);
    compPass.setBindGroup(0, compGroup);
    compPass.draw(3);
    compPass.end();
  }

  private ensureTargets(requestedW: number, requestedH: number): void {
    if (!this.device) return;
    const w = Math.max(1, Math.floor(requestedW));
    const h = Math.max(1, Math.floor(requestedH));
    if (this.seedTex && this.texWidth === w && this.texHeight === h) return;

    this.seedTex?.destroy();
    this.jfaA?.destroy();
    this.jfaB?.destroy();

    const make = (label: string) => this.device!.createTexture({
      size: { width: w, height: h },
      format: JFA_FORMAT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      label,
    });
    this.seedTex = make('outline-seed');
    this.jfaA = make('outline-jfa-a');
    this.jfaB = make('outline-jfa-b');
    this.seedView = this.seedTex.createView();
    this.viewA = this.jfaA.createView();
    this.viewB = this.jfaB.createView();
    this.texWidth = w;
    this.texHeight = h;
    this.jfaBindGroups.clear();
    this.compositeBindGroup = null;
    this.cachedCompositeJfaView = null;
  }

  private resolveSeedGroup(
    resources: ResourcePool,
    indexBufferName: 'visible-indices' | 'transparent-order',
    isTransparent: boolean,
  ): GPUBindGroup | null {
    if (!this.device || !this.seedBgl || !this.seedCameraBuffer) return null;
    const indexBuf = resources.getBuffer(indexBufferName);
    const transforms = resources.getBuffer('entity-transforms');
    const selectionMask = resources.getBuffer('selection-mask');
    const renderMeta = resources.getBuffer('render-meta');
    const primParams = resources.getBuffer('prim-params');
    if (!indexBuf || !transforms || !selectionMask || !renderMeta || !primParams) return null;

    if (isTransparent) {
      if (this.seedGroupTransparent && this.cachedSeedTranspIndex === indexBuf) {
        return this.seedGroupTransparent;
      }
      this.seedGroupTransparent = this.device.createBindGroup({
        layout: this.seedBgl,
        entries: [
          { binding: 0, resource: { buffer: this.seedCameraBuffer } },
          { binding: 1, resource: { buffer: transforms } },
          { binding: 2, resource: { buffer: indexBuf } },
          { binding: 3, resource: { buffer: selectionMask } },
          { binding: 4, resource: { buffer: renderMeta } },
          { binding: 5, resource: { buffer: primParams } },
        ],
      });
      this.cachedSeedTranspIndex = indexBuf;
      return this.seedGroupTransparent;
    }

    if (this.seedGroupOpaque && this.cachedSeedOpaqueIndex === indexBuf) {
      return this.seedGroupOpaque;
    }
    this.seedGroupOpaque = this.device.createBindGroup({
      layout: this.seedBgl,
      entries: [
        { binding: 0, resource: { buffer: this.seedCameraBuffer } },
        { binding: 1, resource: { buffer: transforms } },
        { binding: 2, resource: { buffer: indexBuf } },
        { binding: 3, resource: { buffer: selectionMask } },
        { binding: 4, resource: { buffer: renderMeta } },
        { binding: 5, resource: { buffer: primParams } },
      ],
    });
    this.cachedSeedOpaqueIndex = indexBuf;
    return this.seedGroupOpaque;
  }

  private resolveJfaGroup(step: number, input: GPUTextureView): GPUBindGroup | null {
    if (!this.device || !this.jfaBgl || !this.jfaParamBuffer) return null;
    const cached = this.jfaBindGroups.get(step);
    if (cached && cached.input === input) return cached.group;
    const group = this.device.createBindGroup({
      layout: this.jfaBgl,
      entries: [
        { binding: 0, resource: input },
        { binding: 2, resource: { buffer: this.jfaParamBuffer, offset: step * JFA_PARAMS_STRIDE, size: JFA_PARAMS_SIZE } },
      ],
    });
    this.jfaBindGroups.set(step, { group, input });
    return group;
  }

  private resolveCompositeGroup(jfaView: GPUTextureView): GPUBindGroup | null {
    if (!this.device || !this.compositeBgl || !this.compositeParamBuffer) return null;
    if (this.compositeBindGroup && this.cachedCompositeJfaView === jfaView) {
      return this.compositeBindGroup;
    }
    this.compositeBindGroup = this.device.createBindGroup({
      layout: this.compositeBgl,
      entries: [
        { binding: 0, resource: jfaView },
        { binding: 1, resource: { buffer: this.compositeParamBuffer } },
      ],
    });
    this.cachedCompositeJfaView = jfaView;
    return this.compositeBindGroup;
  }

  private invalidateBindGroups(): void {
    this.seedGroupOpaque = null;
    this.seedGroupTransparent = null;
    this.cachedSeedOpaqueIndex = null;
    this.cachedSeedTranspIndex = null;
    this.jfaBindGroups.clear();
    this.compositeBindGroup = null;
    this.cachedCompositeJfaView = null;
  }

  resize(_w: number, _h: number): void {
    // Private targets track canvasWidth/canvasHeight dynamically inside execute().
  }

  destroy(): void {
    this.vertexBuffer?.destroy();
    this.indexBuffer?.destroy();
    this.seedCameraBuffer?.destroy();
    this.jfaParamBuffer?.destroy();
    this.compositeParamBuffer?.destroy();
    this.seedTex?.destroy();
    this.jfaA?.destroy();
    this.jfaB?.destroy();
    this.vertexBuffer = null;
    this.indexBuffer = null;
    this.seedCameraBuffer = null;
    this.jfaParamBuffer = null;
    this.compositeParamBuffer = null;
    this.seedTex = null;
    this.jfaA = null;
    this.jfaB = null;
    this.seedView = null;
    this.viewA = null;
    this.viewB = null;
    this.texWidth = 0;
    this.texHeight = 0;
    this.jfaSlices = 0;
    this.seedPipeline = null;
    this.jfaPipeline = null;
    this.compositePipeline = null;
    this.seedBgl = null;
    this.jfaBgl = null;
    this.compositeBgl = null;
    this.invalidateBindGroups();
    this.device = null;
  }
}
