import type { RenderPass, FrameState } from '../render-pass';
import type { ResourcePool } from '../resource-pool';
import { SCENE_HDR_FORMAT } from '../formats';

const MIN_BLOOM_LEVELS = 1;
const MAX_BLOOM_LEVELS = 6;
const MAX_SUB_PASSES = MAX_BLOOM_LEVELS * 2;
/** BloomParams is 32 bytes; each sub-pass gets its own 256-byte aligned slice. */
const PARAMS_SIZE = 32;
const PARAMS_STRIDE = 256;

const MIP_LABELS = [
  'bloom-half',
  'bloom-quarter',
  'bloom-eighth',
  'bloom-16th',
  'bloom-32nd',
  'bloom-64th',
] as const;

export interface BloomConfig {
  threshold?: number;
  intensity?: number;
  /** Number of blur mip levels (`1..6`, default `3`). */
  levels?: number;
  /** Quadratic soft-knee blend factor in `[0, 1]` (default `0.5`). */
  softKnee?: number;
  /** @deprecated Display-space tonemapping is now controlled by `engine.enablePostProcessing`. */
  tonemapMode?: number;
}

function clampLevels(levels?: number): number {
  if (levels === undefined || !Number.isFinite(levels)) return 3;
  return Math.max(MIN_BLOOM_LEVELS, Math.min(MAX_BLOOM_LEVELS, Math.floor(levels)));
}

function computeMipDims(w: number, h: number, levels: number): Array<readonly [number, number]> {
  const dims: Array<readonly [number, number]> = [];
  let mw = Math.max(1, Math.floor(w / 2));
  let mh = Math.max(1, Math.floor(h / 2));
  for (let i = 0; i < levels; i++) {
    dims.push([mw, mh]);
    mw = Math.max(1, Math.floor(mw / 2));
    mh = Math.max(1, Math.floor(mh / 2));
  }
  return dims;
}

/**
 * Dual Kawase Bloom 2.0 post-process pass (linear HDR read-modify-write, C4.3).
 *
 * Features Karis 4-tap firefly suppression + quadratic soft-knee extraction,
 * dynamic `1..6` mip pyramid levels, and exact integer mip `texelSize` uniforms.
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
  softKnee: number;
  /** @deprecated Retained for API backwards compatibility only. */
  tonemapMode: number;

  private extractPipeline: GPURenderPipeline | null = null;
  private downsamplePipeline: GPURenderPipeline | null = null;
  private upsamplePipeline: GPURenderPipeline | null = null;
  private compositePipeline: GPURenderPipeline | null = null;
  private bgl: GPUBindGroupLayout | null = null;
  private paramBuffer: GPUBuffer | null = null;
  private readonly paramData = new ArrayBuffer(MAX_SUB_PASSES * PARAMS_STRIDE);
  private sampler: GPUSampler | null = null;
  private device: GPUDevice | null = null;

  private mipTextures: GPUTexture[] = [];
  private mipViews: GPUTextureView[] = [];
  private texWidth = 0;
  private texHeight = 0;
  private texLevels = 0;

  private readonly bindGroups = new Map<number, { group: GPUBindGroup; input: GPUTextureView }>();

  constructor(config?: BloomConfig, shaderSource: string = '') {
    this.shaderSource = shaderSource;
    this.threshold = 0.7;
    this.intensity = 1.0;
    this.levels = 3;
    this.softKnee = 0.5;
    this.tonemapMode = 0;
    this.configure(config);
  }

  configure(config?: BloomConfig): void {
    this.threshold = config?.threshold ?? 0.7;
    this.intensity = config?.intensity ?? 1.0;
    this.levels = clampLevels(config?.levels);
    const knee = config?.softKnee ?? 0.5;
    this.softKnee = Number.isFinite(knee) ? Math.max(0, Math.min(1, knee)) : 0.5;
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
      size: MAX_SUB_PASSES * PARAMS_STRIDE,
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
    const levels = this.levels;
    const dims = computeMipDims(w, h, levels);

    const writeSlice = (index: number, refW: number, refH: number): void => {
      const f32 = new Float32Array(this.paramData, index * PARAMS_STRIDE, 8);
      f32[0] = 1.0 / refW;
      f32[1] = 1.0 / refH;
      f32[2] = this.threshold;
      f32[3] = this.intensity;
      f32[4] = this.softKnee;
      f32[5] = 0;
      f32[6] = 0;
      f32[7] = 0;
    };

    // Sub-pass 0: extract -> mip[0]
    writeSlice(0, dims[0][0], dims[0][1]);
    // Downsamples: 1 .. levels - 1
    for (let l = 1; l < levels; l++) {
      writeSlice(l, dims[l][0], dims[l][1]);
    }
    // Upsamples: levels .. 2 * levels - 2
    for (let i = 0; i < levels - 1; i++) {
      const dstIdx = levels - 2 - i;
      writeSlice(levels + i, dims[dstIdx][0], dims[dstIdx][1]);
    }
    // Final composite: 2 * levels - 1 -> scene-hdr (w, h)
    writeSlice(levels * 2 - 1, w, h);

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

    const levels = this.levels;
    this.ensureTargets(frame.canvasWidth, frame.canvasHeight, levels);
    if (this.mipViews.length < levels) return;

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
    runSubPass(0, this.extractPipeline, sceneView, this.mipViews[0], 'clear');

    if (levels > 1) {
      stage?.('downsample');
      for (let l = 1; l < levels; l++) {
        runSubPass(l, this.downsamplePipeline, this.mipViews[l - 1], this.mipViews[l], 'clear');
      }

      stage?.('upsample');
      for (let i = 0; i < levels - 1; i++) {
        const srcIdx = levels - 1 - i;
        const dstIdx = srcIdx - 1;
        runSubPass(levels + i, this.upsamplePipeline, this.mipViews[srcIdx], this.mipViews[dstIdx], 'clear');
      }
    }

    stage?.('composite');
    runSubPass(levels * 2 - 1, this.compositePipeline, this.mipViews[0], sceneView, 'load');
  }

  private ensureTargets(requestedW: number, requestedH: number, levels: number): void {
    if (!this.device) return;
    const w = Math.max(1, Math.floor(requestedW));
    const h = Math.max(1, Math.floor(requestedH));
    if (this.mipTextures.length === levels && this.texWidth === w && this.texHeight === h && this.texLevels === levels) {
      return;
    }

    for (const tex of this.mipTextures) tex.destroy();
    this.mipTextures = [];
    this.mipViews = [];

    const dims = computeMipDims(w, h, levels);
    for (let i = 0; i < levels; i++) {
      const [mw, mh] = dims[i];
      const tex = this.device.createTexture({
        size: { width: mw, height: mh },
        format: SCENE_HDR_FORMAT,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
        label: MIP_LABELS[i] ?? `bloom-mip-${i}`,
      });
      this.mipTextures.push(tex);
      this.mipViews.push(tex.createView());
    }
    this.texWidth = w;
    this.texHeight = h;
    this.texLevels = levels;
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
    for (const tex of this.mipTextures) tex.destroy();
    this.mipTextures = [];
    this.mipViews = [];
    this.texWidth = 0;
    this.texHeight = 0;
    this.texLevels = 0;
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
