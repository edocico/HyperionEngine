import type { ResourcePool } from '../resource-pool';
import { SDF_FORMAT } from '../formats';
import { jfaIterationsForDimension } from './outline-pass';
import { SLICE } from './light-accum-stage';

/** JFAParams: stepSize, texelSizeX, texelSizeY, pad. */
const PARAMS_SIZE = 16;

/**
 * Floods an occluder seed into the signed SDF (Phase 17; a stage of
 * LightGroupsPass, run once per SDF set over the SAME ping-pong pair).
 *
 * Every texel stores a packed 32-bit unsigned integer `(inside | valid<<1 |
 * x<<2 | y<<17)` in `SDF_FORMAT` (`r32uint`). Pass 0 (`fs_load`) reads the
 * `r8unorm` occluder seed at binding 0; passes 1..N (`fs_step`) read the
 * ping-pong `r32uint` target at binding 1.
 */
export class SdfChainStage {
  /** WGSL shader source (`sdf-jfa.wgsl`). Set before calling `setup()`. */
  static SHADER_SOURCE = '';

  /** Passes in the chain for a target whose larger side is `maxDim` texels. */
  static chainLength(maxDim: number): number {
    return 1 + jfaIterationsForDimension(maxDim);
  }

  /** The step sizes: 1 (the load pass), then 2^(m-1) … 1. */
  static steps(maxDim: number): number[] {
    const m = jfaIterationsForDimension(maxDim);
    return [1, ...Array.from({ length: m }, (_, i) => 2 ** (m - 1 - i))];
  }

  private loadPipeline: GPURenderPipeline | null = null;
  private stepPipeline: GPURenderPipeline | null = null;
  private loadLayout: GPUBindGroupLayout | null = null;
  private stepLayout: GPUBindGroupLayout | null = null;
  private paramBuffer: GPUBuffer | null = null;
  private paramData: ArrayBuffer | null = null;
  private paramFloatView: Float32Array | null = null;
  private slices = 0;
  private stepCount = 0;
  /** Per step: the bind group, and the input view it was made with. */
  private readonly bindGroups = new Map<number, { group: GPUBindGroup; input: GPUTextureView }>();
  private device: GPUDevice | null = null;

  setup(device: GPUDevice, _resources: ResourcePool): void {
    if (!SdfChainStage.SHADER_SOURCE) {
      throw new Error('SdfChainStage.SHADER_SOURCE must be set before setup()');
    }
    this.device = device;
    this.loadLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform', minBindingSize: PARAMS_SIZE } },
      ],
    });
    this.stepLayout = device.createBindGroupLayout({
      entries: [
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'uint' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform', minBindingSize: PARAMS_SIZE } },
      ],
    });
    const module = device.createShaderModule({ code: SdfChainStage.SHADER_SOURCE });
    this.loadPipeline = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.loadLayout] }),
      vertex: { module, entryPoint: 'vs_main' },
      fragment: { module, entryPoint: 'fs_load', targets: [{ format: SDF_FORMAT }] },
      primitive: { topology: 'triangle-list' },
    });
    this.stepPipeline = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.stepLayout] }),
      vertex: { module, entryPoint: 'vs_main' },
      fragment: { module, entryPoint: 'fs_step', targets: [{ format: SDF_FORMAT }] },
      primitive: { topology: 'triangle-list' },
    });
  }

  /** One param slice per step for a `width` × `height` target, written in one call. Grow-only scratch. */
  prepare(device: GPUDevice, width: number, height: number): void {
    if (!this.loadLayout || !this.stepLayout) return;
    const steps = SdfChainStage.steps(Math.max(width, height));
    if (!this.paramBuffer || !this.paramData || !this.paramFloatView || steps.length > this.slices) {
      this.paramBuffer?.destroy();
      this.paramBuffer = device.createBuffer({ size: steps.length * SLICE, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      this.paramData = new ArrayBuffer(steps.length * SLICE);
      this.paramFloatView = new Float32Array(this.paramData);
      this.slices = steps.length;
      this.bindGroups.clear();
    }
    const floats = this.paramFloatView;
    const invW = 1 / width;
    const invH = 1 / height;
    const stride = SLICE / 4;
    for (let i = 0; i < steps.length; i++) {
      const base = i * stride;
      floats[base] = steps[i];
      floats[base + 1] = invW;
      floats[base + 2] = invH;
      floats[base + 3] = 0;
    }
    device.queue.writeBuffer(this.paramBuffer, 0, this.paramData, 0, steps.length * SLICE);
    this.stepCount = steps.length;
  }

  /**
   * Flood `seed` through the ping-pong pair: step i writes `a` when i is even,
   * `b` when odd, and reads the previous step (the seed, for step 0).
   * @returns the view holding the final SDF.
   */
  encode(encoder: GPUCommandEncoder, seed: GPUTextureView, a: GPUTextureView, b: GPUTextureView): GPUTextureView {
    let input = seed;
    let output = a;
    if (!this.loadPipeline || !this.stepPipeline) return a;
    for (let i = 0; i < this.stepCount; i++) {
      output = i % 2 === 0 ? a : b;
      const group = this.bindGroupFor(i, input);
      if (!group) return output;
      const pass = encoder.beginRenderPass({
        colorAttachments: [{ view: output, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }],
      });
      pass.setPipeline(i === 0 ? this.loadPipeline : this.stepPipeline);
      pass.setBindGroup(0, group);
      pass.draw(3); // full-screen triangle
      pass.end();
      input = output;
    }
    return output;
  }

  private bindGroupFor(step: number, input: GPUTextureView): GPUBindGroup | null {
    const layout = step === 0 ? this.loadLayout : this.stepLayout;
    const texBinding = step === 0 ? 0 : 1;
    if (!this.device || !layout || !this.paramBuffer) return null;
    const cached = this.bindGroups.get(step);
    if (cached && cached.input === input) return cached.group;
    const group = this.device.createBindGroup({
      layout,
      entries: [
        { binding: texBinding, resource: input },
        { binding: 2, resource: { buffer: this.paramBuffer, offset: step * SLICE, size: PARAMS_SIZE } },
      ],
    });
    this.bindGroups.set(step, { group, input });
    return group;
  }

  destroy(): void {
    this.paramBuffer?.destroy();
    this.paramBuffer = null;
    this.paramData = null;
    this.paramFloatView = null;
    this.slices = 0;
    this.stepCount = 0;
    this.bindGroups.clear();
    this.loadPipeline = null;
    this.stepPipeline = null;
    this.loadLayout = null;
    this.stepLayout = null;
    this.device = null;
  }
}
