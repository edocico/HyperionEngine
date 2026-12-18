import type { TextureHandle } from '../types';

export const MATERIAL_UNIFORM_BYTES = 64;

/** Serializable declarative/custom material descriptor (C4.5, Decision 4). */
export interface MaterialDescriptor {
  /** Up to 16 `f32` uniform values (`vec4f` × 4) bound at `@group(3) @binding(0)`. */
  readonly uniforms?: Float32Array | readonly number[];
  /** Optional single 2D texture handle bound at `@group(3) @binding(1)` (tier fallback/override). */
  readonly texture?: TextureHandle | null;
  /** Optional WGSL fragment source (`fn material_fs(in: VertexOutput) -> vec4f` or full `@fragment fn fs_main`). */
  readonly wgslFragment?: string;
}

interface MaterialRecord {
  id: number;
  desc: MaterialDescriptor;
  uniformBuffer: GPUBuffer;
  uniformScratch: Float32Array;
  shaderModule: GPUShaderModule | null;
  cachedBg: GPUBindGroup | null;
  cachedTexView: GPUTextureView | null;
  cachedExtBuffer: GPUBuffer | null;
}

/**
 * Composes a custom material fragment source with the Quad primitive prelude
 * so user shaders can access `VertexOutput`, `material`, `materialTex`,
 * `materialSampler`, `entityExt`, lighting helpers, and tier texture helpers.
 */
export function composeMaterialShader(
  preludeSource: string,
  quadLibrarySource: string,
  wgslFragment: string,
): string {
  const hasVertex = /@vertex\b/.test(wgslFragment);
  const hasFragment = /@fragment\b/.test(wgslFragment);
  const hasCustomFn = /\bfn\s+material_fs\b/.test(wgslFragment);

  const parts: string[] = [preludeSource, quadLibrarySource, wgslFragment];
  if (!hasVertex) {
    parts.push(`
@vertex
fn vs_main(
    @location(0) position: vec3f,
    @builtin(instance_index) instanceIdx: u32,
) -> VertexOutput {
    let entityIdx = visibleIndices[instanceIdx];
    return quad_vs(position, entityIdx);
}
`);
  }
  if (!hasFragment) {
    const body = hasCustomFn
      ? 'return applyLighting(in, applyEntityCutoutAndMask(in, material_fs(in)));'
      : 'return quad_fs(in);';
    parts.push(`
@fragment
fn fs_main(in: VertexOutput) -> @location(0) vec4f {
    ${body}
}
`);
  }
  return parts.join('\n');
}

/**
 * Composes a user primitive module (`64..127`) with the engine prelude so
 * user primitives have full Bind Group 0/1/2/3 access.
 */
export function composeCustomPrimitiveShader(
  preludeSource: string,
  quadLibrarySource: string,
  wgslLibrarySource: string,
): string {
  const hasVertex = /@vertex\b/.test(wgslLibrarySource);
  const hasFragment = /@fragment\b/.test(wgslLibrarySource);
  if (hasVertex && hasFragment) {
    return `${preludeSource}\n${wgslLibrarySource}`;
  }
  const hasCustomVs = /\bfn\s+custom_vs\b/.test(wgslLibrarySource);
  const hasCustomFs = /\bfn\s+custom_fs\b/.test(wgslLibrarySource);
  const parts = [preludeSource, quadLibrarySource, wgslLibrarySource];
  if (!hasVertex) {
    const vsCall = hasCustomVs ? 'custom_vs(position, entityIdx)' : 'quad_vs(position, entityIdx)';
    parts.push(`
@vertex
fn vs_main(
    @location(0) position: vec3f,
    @builtin(instance_index) instanceIdx: u32,
) -> VertexOutput {
    let entityIdx = visibleIndices[instanceIdx];
    return ${vsCall};
}
`);
  }
  if (!hasFragment) {
    const fsCall = hasCustomFs ? 'applyLighting(in, applyEntityCutoutAndMask(in, custom_fs(in)))' : 'quad_fs(in)';
    parts.push(`
@fragment
fn fs_main(in: VertexOutput) -> @location(0) vec4f {
    return ${fsCall};
}
`);
  }
  return parts.join('\n');
}

function writeUniformsScratch(dst: Float32Array, src?: Float32Array | readonly number[]): void {
  dst.fill(0);
  if (!src) return;
  const n = Math.min(dst.length, src.length);
  for (let i = 0; i < n; i++) {
    const v = src[i];
    dst[i] = Number.isFinite(v) ? v : 0;
  }
}

/**
 * Owns declarative/custom Bind Group 3 materials (`material` uniform 64 B,
 * optional `materialTex`, `materialSampler`, shared `entityExt`) across
 * graph swaps without pipeline churn when uniforms change (C4.5).
 */
export class MaterialRegistry {
  private readonly records = new Map<number, MaterialRecord>();
  private device: GPUDevice | null = null;
  private bindGroupLayout3: GPUBindGroupLayout | null = null;
  private defaultTextureView: GPUTextureView | null = null;
  private materialSampler: GPUSampler | null = null;
  private resolveTextureView: ((handle: TextureHandle) => GPUTextureView | null) | null = null;
  private preludeSource = '';
  private quadLibrarySource = '';
  private onValidationError?: (msg: string) => void;

  configureSources(preludeSource: string, quadLibrarySource: string): void {
    this.preludeSource = preludeSource;
    this.quadLibrarySource = quadLibrarySource;
  }

  attachDevice(
    device: GPUDevice,
    bindGroupLayout3: GPUBindGroupLayout,
    defaultTextureView: GPUTextureView,
    materialSampler: GPUSampler,
    resolveTextureView?: (handle: TextureHandle) => GPUTextureView | null,
    onValidationError?: (msg: string) => void,
  ): void {
    this.device = device;
    this.bindGroupLayout3 = bindGroupLayout3;
    this.defaultTextureView = defaultTextureView;
    this.materialSampler = materialSampler;
    this.resolveTextureView = resolveTextureView ?? null;
    this.onValidationError = onValidationError;

    // Rebuild GPU buffers/modules if records were registered prior to attach/swap.
    for (const rec of this.records.values()) {
      rec.cachedBg = null;
      rec.cachedTexView = null;
      rec.cachedExtBuffer = null;
      if (rec.desc.wgslFragment && !rec.shaderModule && this.preludeSource) {
        rec.shaderModule = this.compileCustomModule(rec.id, rec.desc.wgslFragment);
      }
    }
  }

  register(id: number, desc: MaterialDescriptor): void {
    if (!Number.isInteger(id) || id < 1) {
      throw new RangeError(`Material id must be an integer >= 1 (0 is reserved), got ${String(id)}`);
    }
    const existing = this.records.get(id);
    if (existing) {
      existing.uniformBuffer.destroy();
      this.records.delete(id);
    }
    const device = this.device;
    if (!device) {
      throw new Error('MaterialRegistry.register: GPUDevice not attached');
    }
    const uniformBuffer = device.createBuffer({
      size: MATERIAL_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      label: `material-${id}`,
    });
    const uniformScratch = new Float32Array(16);
    writeUniformsScratch(uniformScratch, desc.uniforms);
    device.queue.writeBuffer(uniformBuffer, 0, uniformScratch.buffer);

    const shaderModule = desc.wgslFragment && this.preludeSource
      ? this.compileCustomModule(id, desc.wgslFragment)
      : null;

    this.records.set(id, {
      id,
      desc: {
        ...(desc.uniforms ? { uniforms: Float32Array.from(uniformScratch) } : {}),
        ...(desc.texture !== undefined ? { texture: desc.texture } : {}),
        ...(desc.wgslFragment !== undefined ? { wgslFragment: desc.wgslFragment } : {}),
      },
      uniformBuffer,
      uniformScratch,
      shaderModule,
      cachedBg: null,
      cachedTexView: null,
      cachedExtBuffer: null,
    });
  }

  updateUniforms(id: number, uniforms: Float32Array | readonly number[]): boolean {
    const rec = this.records.get(id);
    if (!rec || !this.device) return false;
    writeUniformsScratch(rec.uniformScratch, uniforms);
    this.device.queue.writeBuffer(rec.uniformBuffer, 0, rec.uniformScratch.buffer);
    return true;
  }

  unregister(id: number): boolean {
    const rec = this.records.get(id);
    if (!rec) return false;
    rec.uniformBuffer.destroy();
    this.records.delete(id);
    return true;
  }

  has(id: number): boolean {
    return this.records.has(id);
  }

  get size(): number {
    return this.records.size;
  }

  getModule(id: number): GPUShaderModule | null {
    return this.records.get(id)?.shaderModule ?? null;
  }

  getBindGroup(id: number, entityExtBuffer: GPUBuffer): GPUBindGroup | null {
    const rec = this.records.get(id);
    if (!rec || !this.device || !this.bindGroupLayout3 || !this.defaultTextureView || !this.materialSampler) {
      return null;
    }
    const resolvedTex = (rec.desc.texture != null && this.resolveTextureView)
      ? (this.resolveTextureView(rec.desc.texture) ?? this.defaultTextureView)
      : this.defaultTextureView;
    if (rec.cachedBg && rec.cachedTexView === resolvedTex && rec.cachedExtBuffer === entityExtBuffer) {
      return rec.cachedBg;
    }
    const bg = this.device.createBindGroup({
      layout: this.bindGroupLayout3,
      entries: [
        { binding: 0, resource: { buffer: rec.uniformBuffer } },
        { binding: 1, resource: resolvedTex },
        { binding: 2, resource: this.materialSampler },
        { binding: 3, resource: { buffer: entityExtBuffer } },
      ],
    });
    rec.cachedBg = bg;
    rec.cachedTexView = resolvedTex;
    rec.cachedExtBuffer = entityExtBuffer;
    return bg;
  }

  private compileCustomModule(id: number, wgslFragment: string): GPUShaderModule | null {
    if (!this.device) return null;
    const code = composeMaterialShader(this.preludeSource, this.quadLibrarySource, wgslFragment);
    const hasScopes = typeof this.device.pushErrorScope === 'function' && typeof this.device.popErrorScope === 'function';
    if (hasScopes) this.device.pushErrorScope('validation');
    let mod: GPUShaderModule | null = null;
    try {
      mod = this.device.createShaderModule({ code, label: `material-shader-${id}` });
    } finally {
      if (hasScopes) {
        void this.device.popErrorScope().then((err) => {
          if (err) {
            const msg = `[Hyperion] Material ${id} WGSL error: ${err.message}`;
            this.onValidationError?.(msg);
            if (!this.onValidationError) console.error(msg);
          }
        }).catch(() => {});
      }
    }
    return mod;
  }

  destroy(): void {
    for (const rec of this.records.values()) {
      rec.uniformBuffer.destroy();
    }
    this.records.clear();
    this.device = null;
    this.bindGroupLayout3 = null;
    this.defaultTextureView = null;
    this.materialSampler = null;
    this.resolveTextureView = null;
  }
}
