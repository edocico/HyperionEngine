import type { RenderPass, FrameState } from '../render-pass';
import type { ResourcePool } from '../resource-pool';
import { SCENE_HDR_FORMAT } from '../formats';

const CUSTOM_POST_UNIFORM_BYTES = 64;

const COPY_WGSL = `
@group(0) @binding(0) var srcTex: texture_2d<f32>;
@group(0) @binding(1) var srcSamp: sampler;
struct VertexOutput {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
};
@vertex
fn vs_main(@builtin(vertex_index) vi: u32) -> VertexOutput {
  var out: VertexOutput;
  let uv = vec2f(f32((vi << 1u) & 2u), f32(vi & 2u));
  out.position = vec4f(uv * 2.0 - 1.0, 0.0, 1.0);
  out.uv = vec2f(uv.x, 1.0 - uv.y);
  return out;
}
@fragment
fn fs_main(in: VertexOutput) -> @location(0) vec4f {
  return textureSampleLevel(srcTex, srcSamp, in.uv, 0.0);
}
`;

const DEFAULT_HEADER_WGSL = `
struct CustomPostParams {
  p0: vec4f,
  p1: vec4f,
  p2: vec4f,
  p3: vec4f,
};
@group(0) @binding(0) var sceneTex: texture_2d<f32>;
@group(0) @binding(1) var sceneSampler: sampler;
@group(0) @binding(2) var<uniform> params: CustomPostParams;
struct VertexOutput {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
};
@vertex
fn vs_main(@builtin(vertex_index) vi: u32) -> VertexOutput {
  var out: VertexOutput;
  let uv = vec2f(f32((vi << 1u) & 2u), f32(vi & 2u));
  out.position = vec4f(uv * 2.0 - 1.0, 0.0, 1.0);
  out.uv = vec2f(uv.x, 1.0 - uv.y);
  return out;
}
`;

export function composeCustomPostShader(wgslSource: string): string {
  const hasVertex = /@vertex\b/.test(wgslSource);
  const hasFragment = /@fragment\b/.test(wgslSource);
  if (hasVertex && hasFragment) return wgslSource;
  if (hasFragment) return `${DEFAULT_HEADER_WGSL}\n${wgslSource}`;
  if (/\bfn\s+post_fs\b/.test(wgslSource)) {
    return `${DEFAULT_HEADER_WGSL}\n${wgslSource}\n@fragment\nfn fs_main(in: VertexOutput) -> @location(0) vec4f {\n  return post_fs(in.uv, textureSampleLevel(sceneTex, sceneSampler, in.uv, 0.0));\n}\n`;
  }
  return `${DEFAULT_HEADER_WGSL}\n@fragment\nfn fs_main(in: VertexOutput) -> @location(0) vec4f {\n  ${wgslSource}\n}\n`;
}

/**
 * Custom full-screen read-modify-write post-process RenderPass over linear
 * `scene-hdr` (C4.5). Uses a private scratch texture to avoid WebGPU
 * simultaneous read/write hazards without requiring `COPY_SRC` on `scene-hdr`.
 */
export class CustomPostProcessPass implements RenderPass {
  readonly name: string;
  readonly reads = ['scene-hdr'];
  readonly writes = ['scene-hdr'];
  readonly optional = true;

  private readonly shaderSource: string;
  private readonly uniformData = new Float32Array(16);

  private device: GPUDevice | null = null;
  private sampler: GPUSampler | null = null;
  private copyBgl: GPUBindGroupLayout | null = null;
  private copyPipeline: GPURenderPipeline | null = null;
  private fxBgl: GPUBindGroupLayout | null = null;
  private fxPipeline: GPURenderPipeline | null = null;
  private uniformBuffer: GPUBuffer | null = null;
  private scratchTex: GPUTexture | null = null;
  private scratchView: GPUTextureView | null = null;
  private scratchWidth = 0;
  private scratchHeight = 0;
  private cachedSceneView: GPUTextureView | null = null;
  private cachedCopyBg: GPUBindGroup | null = null;
  private cachedFxBg: GPUBindGroup | null = null;

  constructor(
    name: string,
    wgslSource: string,
    uniforms?: Float32Array | readonly number[],
  ) {
    this.name = name;
    this.shaderSource = composeCustomPostShader(wgslSource);
    this.writeUniformData(uniforms);
  }

  private writeUniformData(uniforms?: Float32Array | readonly number[]): void {
    this.uniformData.fill(0);
    if (!uniforms) return;
    const n = Math.min(this.uniformData.length, uniforms.length);
    for (let i = 0; i < n; i++) {
      const v = uniforms[i];
      this.uniformData[i] = Number.isFinite(v) ? v : 0;
    }
  }

  updateUniforms(uniforms: Float32Array | readonly number[]): void {
    this.writeUniformData(uniforms);
    if (this.device && this.uniformBuffer) {
      this.device.queue.writeBuffer(this.uniformBuffer, 0, this.uniformData.buffer);
    }
  }

  setup(device: GPUDevice, _resources: ResourcePool): void {
    this.device = device;
    this.cachedCopyBg = null;
    this.cachedFxBg = null;
    this.cachedSceneView = null;

    this.sampler = device.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
    });

    this.uniformBuffer = device.createBuffer({
      size: CUSTOM_POST_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      label: `custom-post-uniform-${this.name}`,
    });
    device.queue.writeBuffer(this.uniformBuffer, 0, this.uniformData.buffer);

    this.copyBgl = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
      ],
    });
    const copyMod = device.createShaderModule({ code: COPY_WGSL, label: `custom-post-copy-${this.name}` });
    this.copyPipeline = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.copyBgl] }),
      vertex: { module: copyMod, entryPoint: 'vs_main' },
      fragment: { module: copyMod, entryPoint: 'fs_main', targets: [{ format: SCENE_HDR_FORMAT }] },
      primitive: { topology: 'triangle-list' },
    });

    this.fxBgl = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform', minBindingSize: CUSTOM_POST_UNIFORM_BYTES } },
      ],
    });
    const fxMod = device.createShaderModule({ code: this.shaderSource, label: `custom-post-${this.name}` });
    this.fxPipeline = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.fxBgl] }),
      vertex: { module: fxMod, entryPoint: 'vs_main' },
      fragment: { module: fxMod, entryPoint: 'fs_main', targets: [{ format: SCENE_HDR_FORMAT }] },
      primitive: { topology: 'triangle-list' },
    });
  }

  prepare(_device: GPUDevice, _frame: FrameState): void {}

  execute(
    encoder: GPUCommandEncoder,
    frame: FrameState,
    resources: ResourcePool,
    stage?: (name: string) => void,
  ): void {
    if (!this.device || !this.copyPipeline || !this.fxPipeline || !this.copyBgl || !this.fxBgl || !this.uniformBuffer || !this.sampler) {
      return;
    }
    const sceneView = resources.getTextureView('scene-hdr');
    if (!sceneView) return;

    const w = Math.max(1, Math.floor(frame.canvasWidth));
    const h = Math.max(1, Math.floor(frame.canvasHeight));
    if (!this.scratchTex || this.scratchWidth !== w || this.scratchHeight !== h) {
      this.scratchTex?.destroy();
      this.scratchTex = this.device.createTexture({
        size: { width: w, height: h },
        format: SCENE_HDR_FORMAT,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
        label: `custom-post-scratch-${this.name}`,
      });
      this.scratchView = this.scratchTex.createView();
      this.scratchWidth = w;
      this.scratchHeight = h;
      this.cachedFxBg = null;
    }

    if (sceneView !== this.cachedSceneView || !this.cachedCopyBg) {
      this.cachedCopyBg = this.device.createBindGroup({
        layout: this.copyBgl,
        entries: [
          { binding: 0, resource: sceneView },
          { binding: 1, resource: this.sampler },
        ],
      });
      this.cachedSceneView = sceneView;
    }

    if (!this.cachedFxBg && this.scratchView) {
      this.cachedFxBg = this.device.createBindGroup({
        layout: this.fxBgl,
        entries: [
          { binding: 0, resource: this.scratchView },
          { binding: 1, resource: this.sampler },
          { binding: 2, resource: { buffer: this.uniformBuffer } },
        ],
      });
    }
    if (!this.scratchView || !this.cachedCopyBg || !this.cachedFxBg) return;

    stage?.('copy');
    const copyPass = encoder.beginRenderPass({
      colorAttachments: [{
        view: this.scratchView,
        loadOp: 'clear',
        storeOp: 'store',
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
      }],
    });
    copyPass.setPipeline(this.copyPipeline);
    copyPass.setBindGroup(0, this.cachedCopyBg);
    copyPass.draw(3);
    copyPass.end();

    stage?.('apply');
    const fxPass = encoder.beginRenderPass({
      colorAttachments: [{
        view: sceneView,
        loadOp: 'clear',
        storeOp: 'store',
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
      }],
    });
    fxPass.setPipeline(this.fxPipeline);
    fxPass.setBindGroup(0, this.cachedFxBg);
    fxPass.draw(3);
    fxPass.end();
  }

  resize(): void {}

  destroy(): void {
    this.uniformBuffer?.destroy();
    this.scratchTex?.destroy();
    this.uniformBuffer = null;
    this.scratchTex = null;
    this.scratchView = null;
    this.scratchWidth = 0;
    this.scratchHeight = 0;
    this.copyPipeline = null;
    this.fxPipeline = null;
    this.copyBgl = null;
    this.fxBgl = null;
    this.sampler = null;
    this.cachedSceneView = null;
    this.cachedCopyBg = null;
    this.cachedFxBg = null;
    this.device = null;
  }
}
