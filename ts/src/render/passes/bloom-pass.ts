import type { RenderPass, FrameState } from '../render-pass';
import type { ResourcePool } from '../resource-pool';
import { SCENE_HDR_FORMAT } from '../formats';

/** extract, 2 downsamples, 2 upsamples, composite. */
const SUB_PASSES = 6;
/** BloomParams is 16 bytes; each sub-pass gets its own 256-byte aligned slice. */
const PARAMS_SIZE = 16;
const PARAMS_STRIDE = 256;

export interface BloomConfig {
  threshold?: number;
  intensity?: number;
  /** Number of blur levels (currently fixed at 3; reserved for future use). */
  levels?: number;
  /** @deprecated Display-space tonemapping is now controlled by `engine.enablePostProcessing`. */
  tonemapMode?: number;
}

/**
 * Dual Kawase Bloom post-process pass (linear HDR read-modify-write).
 *
 * Pipeline: extract bright pixels -> downsample chain -> upsample chain -> additive blend into scene-hdr.
 * Owns its private mip textures (`half`, `quarter`, `eighth`) and caches GPUBindGroups per sub-pass,
 * rebuilding only when input views or buffer sizes change.
 */
export class BloomPass implements RenderPass {
  private readonly shaderSource: string;

  readonly name = 'bloom';
  readonly reads = ['scene-hdr'];
  readonly writes = ['scene-hdr'];
  readonly optional = true;

  threshold: number;
  intensity: number;
  levels: number;
  /** @deprecated Retained for API backwards compatibility only. */
  tonemapMode: number;

  private extractPipeline: GPURenderPipeline | null = null;
  private downsamplePipeline: GPURenderPipeline | null = null;
  private upsamplePipeline: GPURenderPipeline | null = null;
  private compositePipeline: GPURenderPipeline | null = null;
  private bgl: GPUBindGroupLayout | null = null;
  private paramBuffer: GPUBuffer | null = null;
  private readonly paramData = new ArrayBuffer(SUB_PASSES * PARAMS_STRIDE);
  private sampler: GPUSampler | null = null;
  private device: GPUDevice | null = null;

  private halfTex: GPUTexture | null = null;
  private quarterTex: GPUTexture | null = null;
  private eighthTex: GPUTexture | null = null;
  private halfView: GPUTextureView | null = null;
  private quarterView: GPUTextureView | null = null;
  private eighthView: GPUTextureView | null = null;
  private texWidth = 0;
  private texHeight = 0;

  private readonly bindGroups = new Map<number, { group: GPUBindGroup; input: GPUTextureView }>();

  constructor(config?: BloomConfig, shaderSource: string = '') {
    this.shaderSource = shaderSource;
    this.threshold = 0.7;
    this.intensity = 1.0;
    this.levels = 3;
    this.tonemapMode = 0;
    this.configure(config);
  }

  configure(config?: BloomConfig): void {
    this.threshold = config?.threshold ?? 0.7;
    this.intensity = config?.intensity ?? 1.0;
    this.levels = config?.levels ?? 3;
    if (config?.tonemapMode !== undefined) {
      this.tonemapMode = config.tonemapMode;
    }
  }

  setup(device: GPUDevice, _resources: ResourcePool): void {
    this.device = device;
    this.bindGroups.clear();

    if (!this.shaderSource) {
      throw new Error('BloomPass shaderSource must be provided before setup()');
    }

    const module = device.createShaderModule({ code: this.shaderSource });

    this.bgl = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform', minBindingSize: PARAMS_SIZE } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
      ],
    });

    const layout = device.createPipelineLayout({ bindGroupLayouts: [this.bgl] });
    const vertex = { module, entryPoint: 'vs_main' };

    this.extractPipeline = device.createRenderPipeline({
      layout,
      vertex,
      fragment: { module, entryPoint: 'fs_extract', targets: [{ format: SCENE_HDR_FORMAT }] },
      primitive: { topology: 'triangle-list' },
    });

    this.downsamplePipeline = device.createRenderPipeline({
      layout,
      vertex,
      fragment: { module, entryPoint: 'fs_downsample', targets: [{ format: SCENE_HDR_FORMAT }] },
      primitive: { topology: 'triangle-list' },
    });

    this.upsamplePipeline = device.createRenderPipeline({
      layout,
      vertex,
      fragment: { module, entryPoint: 'fs_upsample', targets: [{ format: SCENE_HDR_FORMAT }] },
      primitive: { topology: 'triangle-list' },
    });

    // Additive blend directly onto linear `scene-hdr` so downstream Outline/FinalComposite compose cleanly.
    this.compositePipeline = device.createRenderPipeline({
      layout,
      vertex,
      fragment: {
        module,
        entryPoint: 'fs_composite',
        targets: [{
          format: SCENE_HDR_FORMAT,
          blend: {
            color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
            alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
          },
        }],
      },
      primitive: { topology: 'triangle-list' },
    });

    this.paramBuffer = device.createBuffer({
      size: SUB_PASSES * PARAMS_STRIDE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    this.sampler = device.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
    });
  }

  prepare(device: GPUDevice, frame: FrameState): void {
    if (!this.paramBuffer) return;
    const w = Math.max(1, Math.floor(frame.canvasWidth));
    const h = Math.max(1, Math.floor(frame.canvasHeight));
    const divisors = [2, 4, 8, 4, 2, 1];
    for (let i = 0; i < SUB_PASSES; i++) {
      const f32 = new Float32Array(this.paramData, i * PARAMS_STRIDE, 4);
      f32[0] = 1.0 / (w / divisors[i]);
      f32[1] = 1.0 / (h / divisors[i]);
      f32[2] = this.threshold;
      f32[3] = this.intensity;
    }
    device.queue.writeBuffer(this.paramBuffer, 0, this.paramData);
  }

  execute(
    encoder: GPUCommandEncoder,
    frame: FrameState,
    resources: ResourcePool,
    stage?: (name: string) => void,
  ): void {
    if (
      !this.device || !this.extractPipeline || !this.downsamplePipeline ||
      !this.upsamplePipeline || !this.compositePipeline || !this.paramBuffer ||
      !this.sampler || !this.bgl
    ) {
      return;
    }

    const sceneView = resources.getTextureView('scene-hdr');
    if (!sceneView) return;

    this.ensureTargets(frame.canvasWidth, frame.canvasHeight);
    if (!this.halfView || !this.quarterView || !this.eighthView) return;

    const runSubPass = (
      index: number,
      pipeline: GPURenderPipeline,
      inputView: GPUTextureView,
      outputView: GPUTextureView,
      loadOp: GPULoadOp,
    ): void => {
      const group = this.bindGroupFor(index, inputView);
      if (!group) return;
      const colorAttachment: GPURenderPassColorAttachment = loadOp === 'clear'
        ? {
            view: outputView,
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
          }
        : {
            view: outputView,
            loadOp: 'load',
            storeOp: 'store',
          };
      const pass = encoder.beginRenderPass({ colorAttachments: [colorAttachment] });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.draw(3);
      pass.end();
    };

    stage?.('extract');
    runSubPass(0, this.extractPipeline, sceneView, this.halfView, 'clear');

    stage?.('downsample');
    runSubPass(1, this.downsamplePipeline, this.halfView, this.quarterView, 'clear');
    runSubPass(2, this.downsamplePipeline, this.quarterView, this.eighthView, 'clear');

    stage?.('upsample');
    runSubPass(3, this.upsamplePipeline, this.eighthView, this.quarterView, 'clear');
    runSubPass(4, this.upsamplePipeline, this.quarterView, this.halfView, 'clear');

    stage?.('composite');
    runSubPass(5, this.compositePipeline, this.halfView, sceneView, 'load');
  }

  private ensureTargets(requestedW: number, requestedH: number): void {
    if (!this.device) return;
    const w = Math.max(1, Math.floor(requestedW));
    const h = Math.max(1, Math.floor(requestedH));
    if (this.halfTex && this.texWidth === w && this.texHeight === h) return;

    this.halfTex?.destroy();
    this.quarterTex?.destroy();
    this.eighthTex?.destroy();

    const make = (label: string, div: number) => this.device!.createTexture({
      size: {
        width: Math.max(1, Math.floor(w / div)),
        height: Math.max(1, Math.floor(h / div)),
      },
      format: SCENE_HDR_FORMAT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      label,
    });

    this.halfTex = make('bloom-half', 2);
    this.quarterTex = make('bloom-quarter', 4);
    this.eighthTex = make('bloom-eighth', 8);
    this.halfView = this.halfTex.createView();
    this.quarterView = this.quarterTex.createView();
    this.eighthView = this.eighthTex.createView();
    this.texWidth = w;
    this.texHeight = h;
    this.bindGroups.clear();
  }

  private bindGroupFor(index: number, input: GPUTextureView): GPUBindGroup | null {
    if (!this.device || !this.bgl || !this.paramBuffer || !this.sampler) return null;
    const cached = this.bindGroups.get(index);
    if (cached && cached.input === input) return cached.group;
    const group = this.device.createBindGroup({
      layout: this.bgl,
      entries: [
        { binding: 0, resource: { buffer: this.paramBuffer, offset: index * PARAMS_STRIDE, size: PARAMS_SIZE } },
        { binding: 1, resource: input },
        { binding: 2, resource: this.sampler },
      ],
    });
    this.bindGroups.set(index, { group, input });
    return group;
  }

  resize(_w: number, _h: number): void {
    // Private targets track canvasWidth/canvasHeight dynamically inside execute().
  }

  destroy(): void {
    this.paramBuffer?.destroy();
    this.halfTex?.destroy();
    this.quarterTex?.destroy();
    this.eighthTex?.destroy();
    this.halfTex = null;
    this.quarterTex = null;
    this.eighthTex = null;
    this.halfView = null;
    this.quarterView = null;
    this.eighthView = null;
    this.texWidth = 0;
    this.texHeight = 0;
    this.bindGroups.clear();
    this.extractPipeline = null;
    this.downsamplePipeline = null;
    this.upsamplePipeline = null;
    this.compositePipeline = null;
    this.bgl = null;
    this.paramBuffer = null;
    this.sampler = null;
    this.device = null;
  }
}
