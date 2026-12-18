import type { RenderPass, FrameState } from '../render-pass';
import type { ResourcePool } from '../resource-pool';
import { tonemapModeToIndex, type PostProcessingOptions } from '../../types';

const PARAMS_SIZE = 16;

/**
 * Unified final composite pass: display-space tonemapping + optional FXAA.
 * Reads `scene-hdr` and writes directly to `swapchain`.
 */
export class FinalCompositePass implements RenderPass {
  readonly name = 'fxaa-tonemap';
  readonly reads = ['scene-hdr'];
  readonly writes = ['swapchain'];
  readonly optional = true;

  private pipeline: GPURenderPipeline | null = null;
  private bindGroup: GPUBindGroup | null = null;
  private cachedSceneHdrView: GPUTextureView | null = null;
  private paramBuffer: GPUBuffer | null = null;
  private readonly paramData = new ArrayBuffer(PARAMS_SIZE);
  private readonly paramF32 = new Float32Array(this.paramData);
  private readonly paramU32 = new Uint32Array(this.paramData);
  private sampler: GPUSampler | null = null;
  private device: GPUDevice | null = null;
  private tonemapMode = 0; // 0=none, 1=PBR-neutral, 2=ACES
  private fxaaEnabled = true;
  private preserveAlpha = false;
  private readonly shaderSource: string;

  constructor(shaderSource: string = '') {
    this.shaderSource = shaderSource;
  }

  configure(options: PostProcessingOptions): void {
    if (options.fxaa !== undefined) {
      this.fxaaEnabled = options.fxaa;
    }
    if (options.tonemapping !== undefined) {
      this.tonemapMode = tonemapModeToIndex(options.tonemapping);
    }
  }

  setTonemapMode(mode: number): void {
    this.tonemapMode = mode;
  }

  setFxaaEnabled(enabled: boolean): void {
    this.fxaaEnabled = enabled;
  }

  setPreserveAlpha(preserve: boolean): void {
    this.preserveAlpha = preserve;
  }

  setup(device: GPUDevice, _resources: ResourcePool): void {
    this.device = device;
    this.cachedSceneHdrView = null;
    this.bindGroup = null;

    if (!this.shaderSource) {
      throw new Error('FinalCompositePass shaderSource must be provided before setup()');
    }

    this.sampler = device.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
    });

    this.paramBuffer = device.createBuffer({
      size: PARAMS_SIZE, // texelSizeX, texelSizeY, tonemapMode, fxaaEnabled
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    const shaderModule = device.createShaderModule({ code: this.shaderSource });
    const format = navigator.gpu.getPreferredCanvasFormat();

    const bindGroupLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform', minBindingSize: PARAMS_SIZE } },
      ],
    });

    this.pipeline = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] }),
      vertex: {
        module: shaderModule,
        entryPoint: 'vs_main',
      },
      fragment: {
        module: shaderModule,
        entryPoint: 'fs_main',
        targets: [{ format }],
      },
      primitive: { topology: 'triangle-list' },
    });
  }

  prepare(device: GPUDevice, frame: FrameState): void {
    if (!this.paramBuffer) return;
    const w = Math.max(1, frame.canvasWidth);
    const h = Math.max(1, frame.canvasHeight);
    this.paramF32[0] = 1.0 / w;
    this.paramF32[1] = 1.0 / h;
    this.paramU32[2] = this.tonemapMode;
    this.paramU32[3] = (this.fxaaEnabled ? 1 : 0) | (this.preserveAlpha ? 2 : 0);
    device.queue.writeBuffer(this.paramBuffer, 0, this.paramData);
  }

  execute(encoder: GPUCommandEncoder, _frame: FrameState, resources: ResourcePool): void {
    if (!this.pipeline || !this.paramBuffer || !this.sampler || !this.device) return;

    const sceneHdr = resources.getTextureView('scene-hdr');
    const swapchainView = resources.getTextureView('swapchain');
    if (!sceneHdr || !swapchainView) return;

    if (!this.bindGroup || this.cachedSceneHdrView !== sceneHdr) {
      this.bindGroup = this.device.createBindGroup({
        layout: this.pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: sceneHdr },
          { binding: 1, resource: this.sampler },
          { binding: 2, resource: { buffer: this.paramBuffer } },
        ],
      });
      this.cachedSceneHdrView = sceneHdr;
    }

    const renderPass = encoder.beginRenderPass({
      colorAttachments: [{
        view: swapchainView,
        loadOp: 'clear' as GPULoadOp,
        storeOp: 'store' as GPUStoreOp,
        clearValue: { r: 0, g: 0, b: 0, a: 1 },
      }],
    });
    renderPass.setPipeline(this.pipeline);
    renderPass.setBindGroup(0, this.bindGroup);
    renderPass.draw(3); // Full-screen triangle
    renderPass.end();
  }

  resize(_w: number, _h: number): void { /* No owned textures */ }

  destroy(): void {
    this.paramBuffer?.destroy();
    this.pipeline = null;
    this.bindGroup = null;
    this.cachedSceneHdrView = null;
    this.paramBuffer = null;
    this.sampler = null;
    this.device = null;
  }
}

export { FinalCompositePass as FXAATonemapPass };
