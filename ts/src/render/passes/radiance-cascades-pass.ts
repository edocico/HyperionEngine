import type { FrameState, RenderPass } from '../render-pass';
import type { ResourcePool } from '../resource-pool';
import { SCENE_HDR_FORMAT, SDF_FORMAT } from '../formats';

const GI_PARAMS_BYTES = 32;

const ADDITIVE_BLEND: GPUBlendState = {
  color: { operation: 'add', srcFactor: 'one', dstFactor: 'one' },
  alpha: { operation: 'add', srcFactor: 'zero', dstFactor: 'one' },
};

/**
 * 2D Radiance Cascades global-illumination pass (C5.3, backend `'gi'`).
 *
 * Runs right after `LightGroupsPass` and before `ForwardPass`:
 * 1. Compute kernel merges multi-cascade 2D indirect bounce irradiance from
 *    `light-buffer` layer 0 and `light-sdf-primary` into a half-res `rgba16float` texture.
 * 2. Fullscreen additive composite blends the indirect bounce into `light-buffer-layer-0`.
 */
export class RadianceCascadesPass implements RenderPass {
  readonly name = 'radiance-cascades';
  readonly reads = ['light-buffer'];
  readonly writes = ['light-buffer'];
  readonly optional = true;

  private computePipeline: GPUComputePipeline | null = null;
  private compositePipeline: GPURenderPipeline | null = null;
  private computeLayout: GPUBindGroupLayout | null = null;
  private compositeLayout: GPUBindGroupLayout | null = null;
  private giParamsBuffer: GPUBuffer | null = null;
  private giSampler: GPUSampler | null = null;
  private giTexture: GPUTexture | null = null;
  private giStorageView: GPUTextureView | null = null;
  private giSampleView: GPUTextureView | null = null;
  private compositeBg: GPUBindGroup | null = null;
  private fallbackSdf: GPUTexture | null = null;
  private fallbackSdfView: GPUTextureView | null = null;
  private width = 0;
  private height = 0;
  private device: GPUDevice | null = null;
  private readonly paramsScratch = new ArrayBuffer(GI_PARAMS_BYTES);
  private readonly paramsU32 = new Uint32Array(this.paramsScratch);
  private readonly paramsF32 = new Float32Array(this.paramsScratch);

  constructor(private readonly shaderSource: string = '') {}

  setup(device: GPUDevice, _resources: ResourcePool): void {
    if (!this.shaderSource) {
      throw new Error('RadianceCascadesPass: shaderSource must be provided before setup()');
    }
    this.device = device;
    const module = device.createShaderModule({ code: this.shaderSource, label: 'radiance-cascades' });

    this.computeLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', minBindingSize: GI_PARAMS_BYTES } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '2d-array' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'uint', viewDimension: '2d' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: SCENE_HDR_FORMAT, viewDimension: '2d' } },
      ],
    });
    this.computePipeline = device.createComputePipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.computeLayout] }),
      compute: { module, entryPoint: 'radiance_cascades' },
    });

    this.compositeLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      ],
    });
    this.compositePipeline = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.compositeLayout] }),
      vertex: { module, entryPoint: 'gi_composite_vs' },
      fragment: { module, entryPoint: 'gi_composite_fs', targets: [{ format: SCENE_HDR_FORMAT, blend: ADDITIVE_BLEND }] },
      primitive: { topology: 'triangle-list' },
    });

    this.giParamsBuffer = device.createBuffer({
      size: GI_PARAMS_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      label: 'gi-params',
    });
    this.giSampler = device.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
    });
    this.fallbackSdf = device.createTexture({
      size: { width: 1, height: 1 },
      format: SDF_FORMAT,
      usage: GPUTextureUsage.TEXTURE_BINDING,
      label: 'gi-fallback-sdf',
    });
    this.fallbackSdfView = this.fallbackSdf.createView();
  }

  private ensureTarget(width: number, height: number): void {
    const w = Math.max(1, Math.floor(width * 0.5));
    const h = Math.max(1, Math.floor(height * 0.5));
    if (this.giTexture && this.width === w && this.height === h) return;
    this.giTexture?.destroy();
    if (!this.device || !this.compositeLayout || !this.giSampler) return;
    this.giTexture = this.device.createTexture({
      size: { width: w, height: h },
      format: SCENE_HDR_FORMAT,
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
      label: 'gi-radiance',
    });
    this.giStorageView = this.giTexture.createView();
    this.giSampleView = this.giTexture.createView();
    this.compositeBg = this.device.createBindGroup({
      layout: this.compositeLayout,
      entries: [
        { binding: 0, resource: this.giSampleView },
        { binding: 1, resource: this.giSampler },
      ],
    });
    this.width = w;
    this.height = h;
  }

  prepare(device: GPUDevice, frame: FrameState): void {
    if (!this.giParamsBuffer) return;
    const w = Math.max(1, Math.floor(frame.canvasWidth * 0.5));
    const h = Math.max(1, Math.floor(frame.canvasHeight * 0.5));
    this.paramsU32[0] = w;
    this.paramsU32[1] = h;
    this.paramsU32[2] = Math.max(1, Math.min(6, Math.trunc(frame.giCascades ?? 6)));
    this.paramsU32[3] = frame.giDeterministic === false ? 0 : 1;
    this.paramsF32[4] = frame.giBounceIntensity ?? 0.35;
    this.paramsF32[5] = 0;
    this.paramsF32[6] = 0;
    this.paramsF32[7] = 0;
    device.queue.writeBuffer(this.giParamsBuffer, 0, this.paramsScratch);
  }

  execute(encoder: GPUCommandEncoder, frame: FrameState, resources: ResourcePool, stage?: (name: string) => void): void {
    if (!this.device || !this.computePipeline || !this.compositePipeline || !this.computeLayout || !this.giParamsBuffer) return;
    const lightBufferView = resources.getTextureView('light-buffer');
    const lightLayer0 = resources.getTextureView('light-buffer-layer-0');
    if (!lightBufferView || !lightLayer0) return;
    const sdfView = resources.getTextureView('light-sdf-primary') ?? this.fallbackSdfView;
    if (!sdfView) return;

    this.ensureTarget(frame.canvasWidth, frame.canvasHeight);
    if (!this.giStorageView || !this.compositeBg) return;

    const computeBg = this.device.createBindGroup({
      layout: this.computeLayout,
      entries: [
        { binding: 0, resource: { buffer: this.giParamsBuffer } },
        { binding: 1, resource: lightBufferView },
        { binding: 2, resource: sdfView },
        { binding: 3, resource: this.giStorageView },
      ],
    });

    stage?.('cascades');
    const cpass = encoder.beginComputePass();
    cpass.setPipeline(this.computePipeline);
    cpass.setBindGroup(0, computeBg);
    cpass.dispatchWorkgroups(Math.ceil(this.width / 8), Math.ceil(this.height / 8));
    cpass.end();

    stage?.('composite');
    const rpass = encoder.beginRenderPass({
      colorAttachments: [{
        view: lightLayer0,
        loadOp: 'load',
        storeOp: 'store',
      }],
    });
    rpass.setPipeline(this.compositePipeline);
    rpass.setBindGroup(0, this.compositeBg);
    rpass.draw(3);
    rpass.end();
  }

  resize(_width: number, _height: number): void {
    // Reallocated lazily on next execute() to match half-resolution canvas size.
  }

  destroy(): void {
    this.giTexture?.destroy();
    this.fallbackSdf?.destroy();
    this.giParamsBuffer?.destroy();
    this.giTexture = null;
    this.giStorageView = null;
    this.giSampleView = null;
    this.compositeBg = null;
    this.fallbackSdf = null;
    this.fallbackSdfView = null;
    this.giParamsBuffer = null;
    this.giSampler = null;
    this.computePipeline = null;
    this.compositePipeline = null;
    this.computeLayout = null;
    this.compositeLayout = null;
    this.width = 0;
    this.height = 0;
    this.device = null;
  }
}
