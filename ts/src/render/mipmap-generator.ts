import mipmapBlitShaderSource from '../shaders/mipmap-blit.wgsl?raw';

/**
 * In-house GPU mipmap generator (P7).
 *
 * Lazily compiles one bilinear downsample render pipeline for `'rgba8unorm'`
 * textures and encodes `mipCount - 1` passes (`mip m-1 -> mip m`) into a
 * caller-provided `GPUCommandEncoder`.
 */
export class GpuMipmapGenerator {
  private readonly device: GPUDevice;
  private readonly pipeline: GPURenderPipeline;
  private readonly sampler: GPUSampler;

  constructor(device: GPUDevice, format: GPUTextureFormat = 'rgba8unorm') {
    this.device = device;
    const module = device.createShaderModule({
      label: 'mipmap-blit',
      code: mipmapBlitShaderSource,
    });
    this.sampler = device.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
    });
    this.pipeline = device.createRenderPipeline({
      label: 'mipmap-blit-pipeline',
      layout: 'auto',
      vertex: { module, entryPoint: 'vs_main' },
      fragment: {
        module,
        entryPoint: 'fs_main',
        targets: [{ format }],
      },
      primitive: { topology: 'triangle-list' },
    });
  }

  /**
   * Generate mip levels `1 .. mipCount - 1` for array slice `layer` of `texture`.
   * Assumes `mip 0` already holds the base image and `texture` has `RENDER_ATTACHMENT`.
   */
  generateLayer(
    encoder: GPUCommandEncoder,
    texture: GPUTexture,
    layer: number,
    mipCount: number,
  ): void {
    if (mipCount <= 1) return;
    const layout = this.pipeline.getBindGroupLayout?.(0);
    for (let mip = 1; mip < mipCount; mip++) {
      const srcView = texture.createView({
        dimension: '2d',
        baseMipLevel: mip - 1,
        mipLevelCount: 1,
        baseArrayLayer: layer,
        arrayLayerCount: 1,
      });
      const dstView = texture.createView({
        dimension: '2d',
        baseMipLevel: mip,
        mipLevelCount: 1,
        baseArrayLayer: layer,
        arrayLayerCount: 1,
      });
      const bindGroup = this.device.createBindGroup({
        layout: layout as GPUBindGroupLayout,
        entries: [
          { binding: 0, resource: srcView },
          { binding: 1, resource: this.sampler },
        ],
      });
      const pass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: dstView,
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
          },
        ],
      });
      pass.setPipeline(this.pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.draw(3);
      pass.end();
    }
  }

  /** Generate mip levels `1 .. mipCount - 1` for a standalone 2D texture. */
  generate2D(encoder: GPUCommandEncoder, texture: GPUTexture, mipCount: number): void {
    this.generateLayer(encoder, texture, 0, mipCount);
  }
}
