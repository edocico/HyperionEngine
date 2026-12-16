import mipmapBlitShaderSource from '../shaders/mipmap-blit.wgsl?raw';

const MIP_PARAMS_BYTES = 32;
const MIP_PARAM_SLICE_BYTES = 256;
const MIP_PARAM_SLICE_WORDS = MIP_PARAM_SLICE_BYTES >>> 2;
const MIN_PARAM_SLICES = 256;

/**
 * In-house GPU mipmap & linear-premultiply generator (P7 / C3.1).
 *
 * Lazily compiles one bilinear downsample render pipeline per texture format
 * (`'rgba8unorm-srgb'` or `'rgba8unorm'`) and encodes clean sub-rect-clamped
 * `mip m-1 -> mip m` passes plus hardware linear alpha premultiplication.
 */
export class GpuMipmapGenerator {
  private readonly device: GPUDevice;
  private readonly module: GPUShaderModule;
  private readonly sampler: GPUSampler;
  private readonly bindGroupLayout: GPUBindGroupLayout | null = null;
  private readonly pipelineLayout: GPUPipelineLayout | null = null;
  private readonly pipelines = new Map<GPUTextureFormat, GPURenderPipeline>();
  private readonly defaultFormat: GPUTextureFormat;
  private readonly hasUniformSupport: boolean;
  private paramBuffer: GPUBuffer | null = null;
  private readonly retiredParamBuffers: GPUBuffer[] = [];
  private paramSlices = 0;
  private paramCursor = 0;
  private paramStaging = new ArrayBuffer(0);
  private paramF32 = new Float32Array(0);
  private paramU32 = new Uint32Array(0);
  private readonly pendingWrites: Array<{
    minU: number;
    minV: number;
    maxU: number;
    maxV: number;
    premultiply: number;
  }> = [];

  constructor(device: GPUDevice, format: GPUTextureFormat = 'rgba8unorm-srgb') {
    this.device = device;
    this.defaultFormat = format;
    this.module = device.createShaderModule({
      label: 'mipmap-blit',
      code: mipmapBlitShaderSource,
    });
    this.sampler = device.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
    });
    this.hasUniformSupport =
      typeof device.createBuffer === 'function'
      && typeof device.createBindGroupLayout === 'function'
      && typeof device.createPipelineLayout === 'function'
      && typeof device.queue?.writeBuffer === 'function';

    if (this.hasUniformSupport) {
      const fragmentStage = typeof GPUShaderStage !== 'undefined' ? GPUShaderStage.FRAGMENT : 0x2;
      this.bindGroupLayout = device.createBindGroupLayout({
        entries: [
          { binding: 0, visibility: fragmentStage, texture: { sampleType: 'float' } },
          { binding: 1, visibility: fragmentStage, sampler: { type: 'filtering' } },
          { binding: 2, visibility: fragmentStage, buffer: { type: 'uniform', minBindingSize: MIP_PARAMS_BYTES } },
        ],
      });
      this.pipelineLayout = device.createPipelineLayout({
        bindGroupLayouts: [this.bindGroupLayout],
      });
    }
    this.getPipeline(format);
  }

  private getPipeline(format: GPUTextureFormat): GPURenderPipeline {
    const existing = this.pipelines.get(format);
    if (existing) return existing;
    const pipeline = this.device.createRenderPipeline({
      label: `mipmap-blit-pipeline-${format}`,
      layout: this.pipelineLayout ?? 'auto',
      vertex: { module: this.module, entryPoint: 'vs_main' },
      fragment: {
        module: this.module,
        entryPoint: 'fs_main',
        targets: [{ format }],
      },
      primitive: { topology: 'triangle-list' },
    });
    this.pipelines.set(format, pipeline);
    return pipeline;
  }

  /**
   * Reset slice staging cursor before encoding a new batch of mip/premultiply
   * passes on a fresh `GPUCommandEncoder`. Call this if multiple uploads share one
   * encoder (e.g. `upgradeTierMipCount`) so each queued write lands in its own slice.
   */
  beginBatch(): void {
    this.paramCursor = 0;
  }

  private ensureParamCapacity(totalSlicesNeeded: number): void {
    if (!this.hasUniformSupport || totalSlicesNeeded <= this.paramSlices) return;
    let next = Math.max(MIN_PARAM_SLICES, this.paramSlices);
    while (next < totalSlicesNeeded) next *= 2;
    if (this.paramBuffer) {
      // Keep prior buffer alive until queued encoder commands finish executing on GPU.
      this.retiredParamBuffers.push(this.paramBuffer);
    }
    const uniformUsage = typeof GPUBufferUsage !== 'undefined'
      ? (GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)
      : (0x40 | 0x08);
    this.paramBuffer = this.device.createBuffer({
      label: 'mipmap-params',
      size: next * MIP_PARAM_SLICE_BYTES,
      usage: uniformUsage,
    });
    this.paramSlices = next;
    const prevStaging = this.paramStaging;
    this.paramStaging = new ArrayBuffer(next * MIP_PARAM_SLICE_BYTES);
    this.paramF32 = new Float32Array(this.paramStaging);
    this.paramU32 = new Uint32Array(this.paramStaging);
    if (prevStaging.byteLength > 0) {
      new Uint8Array(this.paramStaging).set(new Uint8Array(prevStaging));
    }
  }

  private allocSlices(
    specs: ReadonlyArray<{ minU: number; minV: number; maxU: number; maxV: number; premultiply: number }>,
  ): number {
    if (!this.hasUniformSupport || specs.length === 0) return 0;
    const baseSlice = this.paramCursor;
    const total = baseSlice + specs.length;
    this.ensureParamCapacity(total);
    for (let i = 0; i < specs.length; i++) {
      const off = (baseSlice + i) * MIP_PARAM_SLICE_WORDS;
      const s = specs[i];
      this.paramF32[off] = s.minU;
      this.paramF32[off + 1] = s.minV;
      this.paramF32[off + 2] = s.maxU;
      this.paramF32[off + 3] = s.maxV;
      this.paramU32[off + 4] = s.premultiply;
      this.paramU32[off + 5] = 0;
      this.paramU32[off + 6] = 0;
      this.paramU32[off + 7] = 0;
    }
    this.device.queue.writeBuffer(
      this.paramBuffer!,
      baseSlice * MIP_PARAM_SLICE_BYTES,
      this.paramStaging,
      baseSlice * MIP_PARAM_SLICE_BYTES,
      specs.length * MIP_PARAM_SLICE_BYTES,
    );
    this.paramCursor = total;
    return baseSlice;
  }

  /**
   * Blit straight-alpha pixels from `srcTex` (2D staging texture of size
   * `targetW x targetH` or `contentW x contentH` at `(0,0)`) into mip 0 of
   * `dstTex` at slice `layer` while premultiplying RGB by alpha in hardware
   * linear space.
   */
  premultiplyIntoLayer(
    encoder: GPUCommandEncoder,
    srcTex: GPUTexture,
    dstTex: GPUTexture,
    layer: number,
    contentWidth: number,
    contentHeight: number,
    format: GPUTextureFormat = this.defaultFormat,
  ): void {
    const pipeline = this.getPipeline(format);
    const layout = this.bindGroupLayout ?? pipeline.getBindGroupLayout?.(0);
    const baseSlice = this.allocSlices([{
      minU: 0,
      minV: 0,
      maxU: 1,
      maxV: 1,
      premultiply: 1,
    }]);

    const srcView = srcTex.createView({
      dimension: '2d',
      baseMipLevel: 0,
      mipLevelCount: 1,
    });
    const dstView = dstTex.createView({
      dimension: '2d',
      baseMipLevel: 0,
      mipLevelCount: 1,
      baseArrayLayer: layer,
      arrayLayerCount: 1,
    });
    const entries: GPUBindGroupEntry[] = [
      { binding: 0, resource: srcView },
      { binding: 1, resource: this.sampler },
    ];
    if (this.hasUniformSupport && this.paramBuffer) {
      entries.push({
        binding: 2,
        resource: { buffer: this.paramBuffer, offset: baseSlice * MIP_PARAM_SLICE_BYTES, size: MIP_PARAMS_BYTES },
      });
    }
    const bindGroup = this.device.createBindGroup({
      layout: layout as GPUBindGroupLayout,
      entries,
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
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    if (contentWidth > 0 && contentHeight > 0 && typeof (pass as { setScissorRect?: unknown }).setScissorRect === 'function') {
      pass.setScissorRect(0, 0, contentWidth, contentHeight);
    }
    pass.draw(3);
    pass.end();
  }

  /**
   * Generate mip levels `1 .. mipCount - 1` for array slice `layer` of `texture`.
   * Assumes `mip 0` already holds the base image and `texture` has `RENDER_ATTACHMENT`.
   * When `contentWidth`/`contentHeight` are narrower than `tierWidth`/`tierHeight`,
   * sample UVs are clamped with half-texel inset per level to avoid padding bleed.
   */
  generateLayer(
    encoder: GPUCommandEncoder,
    texture: GPUTexture,
    layer: number,
    mipCount: number,
    contentWidth?: number,
    contentHeight?: number,
    tierWidth?: number,
    tierHeight?: number,
    format: GPUTextureFormat = this.defaultFormat,
  ): void {
    if (mipCount <= 1) return;
    const pipeline = this.getPipeline(format);
    const layout = this.bindGroupLayout ?? pipeline.getBindGroupLayout?.(0);

    const hasSubRect =
      contentWidth !== undefined
      && contentHeight !== undefined
      && tierWidth !== undefined
      && tierHeight !== undefined
      && tierWidth > 0
      && tierHeight > 0
      && (contentWidth < tierWidth || contentHeight < tierHeight);

    this.pendingWrites.length = 0;
    for (let mip = 1; mip < mipCount; mip++) {
      if (hasSubRect) {
        const prevTexW = Math.max(1, tierWidth! >> (mip - 1));
        const prevTexH = Math.max(1, tierHeight! >> (mip - 1));
        const prevConW = Math.max(1, contentWidth! >> (mip - 1));
        const prevConH = Math.max(1, contentHeight! >> (mip - 1));
        const minU = 0.5 / prevTexW;
        const minV = 0.5 / prevTexH;
        const maxU = Math.max(minU, (prevConW - 0.5) / prevTexW);
        const maxV = Math.max(minV, (prevConH - 0.5) / prevTexH);
        this.pendingWrites.push({ minU, minV, maxU, maxV, premultiply: 0 });
      } else {
        this.pendingWrites.push({ minU: 0, minV: 0, maxU: 1, maxV: 1, premultiply: 0 });
      }
    }
    const baseSlice = this.allocSlices(this.pendingWrites);

    for (let mip = 1; mip < mipCount; mip++) {
      const sliceIdx = baseSlice + (mip - 1);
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
      const entries: GPUBindGroupEntry[] = [
        { binding: 0, resource: srcView },
        { binding: 1, resource: this.sampler },
      ];
      if (this.hasUniformSupport && this.paramBuffer) {
        entries.push({
          binding: 2,
          resource: { buffer: this.paramBuffer, offset: sliceIdx * MIP_PARAM_SLICE_BYTES, size: MIP_PARAMS_BYTES },
        });
      }
      const bindGroup = this.device.createBindGroup({
        layout: layout as GPUBindGroupLayout,
        entries,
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
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.draw(3);
      pass.end();
    }
  }

  /** Generate mip levels `1 .. mipCount - 1` for a standalone 2D texture. */
  generate2D(
    encoder: GPUCommandEncoder,
    texture: GPUTexture,
    mipCount: number,
    format: GPUTextureFormat = this.defaultFormat,
  ): void {
    this.generateLayer(encoder, texture, 0, mipCount, undefined, undefined, undefined, undefined, format);
  }

  destroy(): void {
    this.paramBuffer?.destroy();
    this.paramBuffer = null;
    for (const buf of this.retiredParamBuffers) {
      buf.destroy();
    }
    this.retiredParamBuffers.length = 0;
    this.paramSlices = 0;
    this.pipelines.clear();
  }
}
