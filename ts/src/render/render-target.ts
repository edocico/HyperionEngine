import type { TextureManager } from '../texture-manager';
import type { RenderTargetHandle, RenderTargetOptions, TextureHandle } from '../types';
import { SCENE_CLEAR_LINEAR } from '../color';
import { SCENE_HDR_FORMAT } from './formats';

const BLIT_WGSL = `
@group(0) @binding(0) var hdrTex: texture_2d<f32>;
@group(0) @binding(1) var hdrSampler: sampler;

struct VertexOutput {
    @builtin(position) pos: vec4f,
    @location(0) uv: vec2f,
};

@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VertexOutput {
    var out: VertexOutput;
    let x = f32(i32(idx & 1u) * 4 - 1);
    let y = f32(i32(idx >> 1u) * 4 - 1);
    out.pos = vec4f(x, y, 0.0, 1.0);
    out.uv = vec2f((x + 1.0) * 0.5, (1.0 - y) * 0.5);
    return out;
}

@fragment
fn fs_main(in: VertexOutput) -> @location(0) vec4f {
    return textureSampleLevel(hdrTex, hdrSampler, in.uv, 0.0);
}
`;

export interface RenderTargetSpec {
  readonly id: number;
  readonly texture: TextureHandle;
  width: number;
  height: number;
  enabled: boolean;
  excludeSelf: boolean;
  clearColor: readonly [number, number, number, number];
  cameraVP: Float32Array | null;
  format: GPUTextureFormat;
  hdrTexture: GPUTexture;
  hdrView: GPUTextureView;
  depthTexture: GPUTexture;
  blitBindGroup: GPUBindGroup | null;
}

function extractCameraVP(cam?: { readonly viewProjection: Float32Array } | Float32Array): Float32Array | null {
  if (!cam) return null;
  if (cam instanceof Float32Array) return new Float32Array(cam);
  return new Float32Array(cam.viewProjection);
}

export class RenderTargetManager {
  private readonly targets = new Map<number, RenderTargetSpec>();
  private nextId = 1;
  private blitModule: GPUShaderModule | null = null;
  private blitBgl: GPUBindGroupLayout | null = null;
  private blitPipelineLayout: GPUPipelineLayout | null = null;
  private blitSampler: GPUSampler | null = null;
  private readonly blitPipelines = new Map<GPUTextureFormat, GPURenderPipeline>();

  constructor(
    private readonly device: GPUDevice,
    private readonly textureManager: TextureManager,
  ) {}

  get hasActiveTargets(): boolean {
    for (const t of this.targets.values()) {
      if (t.enabled) return true;
    }
    return false;
  }

  private ensureBlitPipeline(format: GPUTextureFormat): GPURenderPipeline {
    const existing = this.blitPipelines.get(format);
    if (existing) return existing;

    this.blitModule ??= this.device.createShaderModule({ code: BLIT_WGSL });
    this.blitSampler ??= this.device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    this.blitBgl ??= this.device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      ],
    });
    this.blitPipelineLayout ??= this.device.createPipelineLayout({ bindGroupLayouts: [this.blitBgl] });

    const pipeline = this.device.createRenderPipeline({
      layout: this.blitPipelineLayout,
      vertex: { module: this.blitModule, entryPoint: 'vs_main' },
      fragment: { module: this.blitModule, entryPoint: 'fs_main', targets: [{ format }] },
      primitive: { topology: 'triangle-list' },
    });
    this.blitPipelines.set(format, pipeline);
    return pipeline;
  }

  private allocIntermediateTextures(id: number, w: number, h: number): {
    hdrTexture: GPUTexture;
    hdrView: GPUTextureView;
    depthTexture: GPUTexture;
    blitBindGroup: GPUBindGroup | null;
  } {
    const hdrTexture = this.device.createTexture({
      label: `rt-hdr-${id}`,
      size: { width: w, height: h },
      format: SCENE_HDR_FORMAT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    const hdrView = hdrTexture.createView();
    const depthTexture = this.device.createTexture({
      label: `rt-depth-${id}`,
      size: { width: w, height: h },
      format: 'depth24plus-stencil8',
      usage: GPUTextureUsage.RENDER_ATTACHMENT,
    });
    const blitBindGroup = this.blitBgl && this.blitSampler
      ? this.device.createBindGroup({
          layout: this.blitBgl,
          entries: [
            { binding: 0, resource: hdrView },
            { binding: 1, resource: this.blitSampler },
          ],
        })
      : null;
    return { hdrTexture, hdrView, depthTexture, blitBindGroup };
  }

  create(width: number, height: number, opts?: RenderTargetOptions): RenderTargetHandle {
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    const id = this.nextId++;
    const texture = this.textureManager.createRenderTargetTexture(w, h, {
      filter: opts?.filter,
      colorSpace: opts?.colorSpace,
    });
    const info = this.textureManager.getRenderTargetInfo(texture);
    const format: GPUTextureFormat = info?.format ?? (opts?.colorSpace === 'linear' ? 'rgba8unorm' : 'rgba8unorm-srgb');
    this.ensureBlitPipeline(format);
    const { hdrTexture, hdrView, depthTexture, blitBindGroup } = this.allocIntermediateTextures(id, w, h);

    const clear = opts?.clearColor ?? [SCENE_CLEAR_LINEAR, SCENE_CLEAR_LINEAR, SCENE_CLEAR_LINEAR, 1];
    const spec: RenderTargetSpec = {
      id,
      texture,
      width: w,
      height: h,
      enabled: opts?.enabled ?? true,
      excludeSelf: opts?.excludeSelf ?? true,
      clearColor: [clear[0], clear[1], clear[2], clear[3]],
      cameraVP: extractCameraVP(opts?.camera),
      format,
      hdrTexture,
      hdrView,
      depthTexture,
      blitBindGroup,
    };
    this.targets.set(id, spec);

    const mgr = this;
    let alive = true;
    const assertAlive = () => {
      if (!alive) throw new Error(`RenderTarget ${id} has been destroyed`);
    };

    return {
      get id() { return id; },
      get texture() { return texture; },
      get width() { return spec.width; },
      get height() { return spec.height; },
      get alive() { return alive; },
      resize(nw: number, nh: number) {
        assertAlive();
        mgr.resizeTarget(id, nw, nh);
      },
      setCamera(cam: { readonly viewProjection: Float32Array } | Float32Array) {
        assertAlive();
        mgr.updateTarget(id, { camera: cam });
      },
      setClearColor(r: number, g: number, b: number, a = 1) {
        assertAlive();
        mgr.updateTarget(id, { clearColor: [r, g, b, a] });
      },
      setEnabled(enabled: boolean) {
        assertAlive();
        mgr.updateTarget(id, { enabled });
      },
      destroy() {
        if (!alive) return;
        alive = false;
        mgr.destroyTarget(id);
      },
    };
  }

  resizeTarget(id: number, width: number, height: number): boolean {
    const spec = this.targets.get(id);
    if (!spec) return false;
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    if (spec.width === w && spec.height === h) return true;
    this.textureManager.resizeRenderTargetTexture(spec.texture, w, h);
    const oldHdr = spec.hdrTexture;
    const oldDepth = spec.depthTexture;
    const next = this.allocIntermediateTextures(id, w, h);
    spec.width = w;
    spec.height = h;
    spec.hdrTexture = next.hdrTexture;
    spec.hdrView = next.hdrView;
    spec.depthTexture = next.depthTexture;
    spec.blitBindGroup = next.blitBindGroup;
    oldHdr.destroy();
    oldDepth.destroy();
    return true;
  }

  updateTarget(
    id: number,
    patch: {
      camera?: { readonly viewProjection: Float32Array } | Float32Array;
      clearColor?: readonly [number, number, number, number];
      enabled?: boolean;
      excludeSelf?: boolean;
    },
  ): void {
    const spec = this.targets.get(id);
    if (!spec) return;
    if (patch.camera !== undefined) spec.cameraVP = extractCameraVP(patch.camera);
    if (patch.clearColor !== undefined) {
      spec.clearColor = [patch.clearColor[0], patch.clearColor[1], patch.clearColor[2], patch.clearColor[3]];
    }
    if (patch.enabled !== undefined) spec.enabled = patch.enabled;
    if (patch.excludeSelf !== undefined) spec.excludeSelf = patch.excludeSelf;
  }

  destroyTarget(id: number): boolean {
    const spec = this.targets.get(id);
    if (!spec) return false;
    this.targets.delete(id);
    spec.hdrTexture.destroy();
    spec.depthTexture.destroy();
    this.textureManager.destroyRenderTargetTexture(spec.texture);
    return true;
  }

  renderActiveTargets(
    encoder: GPUCommandEncoder,
    defaultCameraVP: Float32Array,
    drawScene: (
      spec: RenderTargetSpec,
      hdrView: GPUTextureView,
      depthTexture: GPUTexture,
      cameraVP: Float32Array,
    ) => void,
  ): void {
    for (const spec of this.targets.values()) {
      if (!spec.enabled) continue;
      const dstView = this.textureManager.getRenderTargetView(spec.texture);
      if (!dstView) continue;

      const vp = spec.cameraVP ?? defaultCameraVP;
      drawScene(spec, spec.hdrView, spec.depthTexture, vp);

      const pipeline = this.ensureBlitPipeline(spec.format);
      if (!spec.blitBindGroup && this.blitBgl && this.blitSampler) {
        spec.blitBindGroup = this.device.createBindGroup({
          layout: this.blitBgl,
          entries: [
            { binding: 0, resource: spec.hdrView },
            { binding: 1, resource: this.blitSampler },
          ],
        });
      }
      if (!spec.blitBindGroup) continue;

      const blitPass = encoder.beginRenderPass({
        colorAttachments: [{
          view: dstView,
          loadOp: 'clear' as GPULoadOp,
          storeOp: 'store' as GPUStoreOp,
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
        }],
      });
      blitPass.setPipeline(pipeline);
      blitPass.setBindGroup(0, spec.blitBindGroup);
      blitPass.draw(3);
      blitPass.end();
    }
  }

  destroy(): void {
    for (const spec of this.targets.values()) {
      spec.hdrTexture.destroy();
      spec.depthTexture.destroy();
    }
    this.targets.clear();
    this.blitPipelines.clear();
    this.blitModule = null;
    this.blitBgl = null;
    this.blitPipelineLayout = null;
    this.blitSampler = null;
  }
}
