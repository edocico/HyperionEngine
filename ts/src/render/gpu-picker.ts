/**
 * GpuPicker — lazy, per-renderer GPU Color-ID / alpha-aware picking (C7.4).
 *
 * Allocates zero GPU resources until the first `pick()` / `pickRect()` call is
 * served. Uses an `r32uint` color attachment (`entityId + 1u`, `0u` = empty)
 * and a `depth24plus` buffer (`less-equal`) so occlusion, rotation, SDF vector
 * shapes, and textured alpha cutouts match what is rendered on screen.
 *
 * Strictly zero mutable static fields to preserve multi-instance isolation.
 */

import { TextureTierBinding, textureTierLayoutEntries } from './primitive-bindings';
import type { ResourcePool } from './resource-pool';

const PICK_CAMERA_BYTES = 80;
const COPY_BYTES_PER_ROW_ALIGN = 256;

export interface GpuPickRequest {
  /** Device pixel X (top-left origin). */
  readonly x: number;
  /** Device pixel Y (top-left origin). */
  readonly y: number;
  /** Rectangle width in device pixels (>= 1). */
  readonly width: number;
  /** Rectangle height in device pixels (>= 1). */
  readonly height: number;
  /** Minimum alpha for alpha-aware discard (default `0.5`). Pass `0` to disable discard. */
  readonly alphaThreshold?: number;
}

export interface GpuPickFrame {
  readonly entityCount: number;
  readonly cameraViewProjection: Float32Array;
  readonly canvasWidth: number;
  readonly canvasHeight: number;
}

/** Round `widthPx * 4` bytes up to WebGPU's mandatory 256-byte `bytesPerRow` alignment. */
export function alignBytesPerRow(widthPx: number): number {
  const raw = Math.max(1, Math.floor(widthPx)) * 4;
  return Math.ceil(raw / COPY_BYTES_PER_ROW_ALIGN) * COPY_BYTES_PER_ROW_ALIGN;
}

/**
 * Decode unique entity IDs from a mapped `r32uint` pick readback buffer.
 * `0u` encodes background; any non-zero value decodes to `encoded - 1`.
 */
export function decodePickReadback(
  words: Uint32Array,
  width: number,
  height: number,
  bytesPerRow: number,
): number[] {
  const stride = bytesPerRow >>> 2;
  const seen = new Set<number>();
  const out: number[] = [];
  for (let row = 0; row < height; row++) {
    const rowStart = row * stride;
    for (let col = 0; col < width; col++) {
      const encoded = words[rowStart + col];
      if (encoded === 0) continue;
      const id = encoded - 1;
      if (!seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
  }
  return out;
}

interface PendingPick {
  readonly request: GpuPickRequest;
  readonly resolve: (ids: number[]) => void;
  readonly reject: (err: Error) => void;
}

export class GpuPicker {
  private readonly device: GPUDevice;
  private readonly shaderCode: string;
  private pending: PendingPick[] = [];
  private destroyed = false;

  private pipeline: GPURenderPipeline | null = null;
  private bgl0: GPUBindGroupLayout | null = null;
  private tierBgl: GPUBindGroupLayout | null = null;
  private tierBinding: TextureTierBinding | null = null;
  private vertexBuffer: GPUBuffer | null = null;
  private indexBuffer: GPUBuffer | null = null;
  private cameraBuffer: GPUBuffer | null = null;
  private readonly cameraData = new Float32Array(PICK_CAMERA_BYTES / 4);

  private idTexture: GPUTexture | null = null;
  private idView: GPUTextureView | null = null;
  private depthTexture: GPUTexture | null = null;
  private depthView: GPUTextureView | null = null;
  private texWidth = 0;
  private texHeight = 0;

  private group0: GPUBindGroup | null = null;
  private cachedG0Buffers: [
    GPUBuffer | undefined,
    GPUBuffer | undefined,
    GPUBuffer | undefined,
    GPUBuffer | undefined,
    GPUBuffer | undefined,
  ] = [undefined, undefined, undefined, undefined, undefined];

  constructor(device: GPUDevice, shaderCode: string) {
    this.device = device;
    this.shaderCode = shaderCode;
  }

  get hasPending(): boolean {
    return this.pending.length > 0;
  }

  pick(x: number, y: number, alphaThreshold = 0.5): Promise<number | null> {
    return this.pickRect({ x, y, width: 1, height: 1, alphaThreshold }).then(
      (ids) => (ids.length > 0 ? ids[0] : null),
    );
  }

  pickRect(request: GpuPickRequest): Promise<number[]> {
    if (this.destroyed) {
      return Promise.reject(new Error('GpuPicker destroyed'));
    }
    return new Promise<number[]>((resolve, reject) => {
      this.pending.push({ request, resolve, reject });
    });
  }

  serve(resources: ResourcePool, frame: GpuPickFrame): void {
    if (this.pending.length === 0) return;
    const batch = this.pending;
    this.pending = [];

    if (this.destroyed) {
      const err = new Error('GpuPicker destroyed');
      for (const item of batch) item.reject(err);
      return;
    }

    const cw = Math.floor(frame.canvasWidth);
    const ch = Math.floor(frame.canvasHeight);
    if (frame.entityCount <= 0 || cw <= 0 || ch <= 0) {
      for (const item of batch) item.resolve([]);
      return;
    }

    try {
      this.ensurePipeline();
      this.ensureTargets(cw, ch);
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      for (const item of batch) item.reject(e);
      return;
    }

    const group0 = this.resolveGroup0(resources);
    const group1 = this.tierBinding?.current(this.device, resources) ?? null;
    if (!group0 || !group1 || !this.pipeline || !this.vertexBuffer || !this.indexBuffer || !this.cameraBuffer || !this.idTexture || !this.idView || !this.depthView) {
      const err = new Error('GpuPicker missing required GPU resources');
      for (const item of batch) item.reject(err);
      return;
    }

    for (const item of batch) {
      const req = item.request;
      const rawX0 = Math.floor(Math.min(req.x, req.x + Math.max(0, req.width)));
      const rawY0 = Math.floor(Math.min(req.y, req.y + Math.max(0, req.height)));
      const rawX1 = Math.floor(Math.max(req.x, req.x + Math.max(0, req.width)));
      const rawY1 = Math.floor(Math.max(req.y, req.y + Math.max(0, req.height)));

      const rx = Math.max(0, Math.min(cw, rawX0));
      const ry = Math.max(0, Math.min(ch, rawY0));
      const rxEnd = Math.max(0, Math.min(cw, rawX1));
      const ryEnd = Math.max(0, Math.min(ch, rawY1));
      const rw = rxEnd - rx;
      const rh = ryEnd - ry;
      if (rw <= 0 || rh <= 0) {
        item.resolve([]);
        continue;
      }

      const alphaThreshold = req.alphaThreshold ?? 0.5;
      this.cameraData.set(frame.cameraViewProjection, 0);
      this.cameraData[16] = cw;
      this.cameraData[17] = ch;
      this.cameraData[18] = alphaThreshold;
      this.cameraData[19] = 0;

      const bytesPerRow = alignBytesPerRow(rw);
      const bufferSize = bytesPerRow * rh;
      const hasScopes = typeof this.device.pushErrorScope === 'function'
        && typeof this.device.popErrorScope === 'function';

      let staging: GPUBuffer | null = null;
      try {
        if (hasScopes) this.device.pushErrorScope('validation');
        this.device.queue.writeBuffer(this.cameraBuffer, 0, this.cameraData);

        const encoder = this.device.createCommandEncoder({ label: 'gpu-pick-encoder' });
        const pass = encoder.beginRenderPass({
          label: 'gpu-pick-pass',
          colorAttachments: [{
            view: this.idView,
            loadOp: 'clear',
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
            storeOp: 'store',
          }],
          depthStencilAttachment: {
            view: this.depthView,
            depthLoadOp: 'clear',
            depthClearValue: 1.0,
            depthStoreOp: 'discard',
          },
        });
        pass.setPipeline(this.pipeline);
        pass.setBindGroup(0, group0);
        pass.setBindGroup(1, group1);
        pass.setVertexBuffer(0, this.vertexBuffer);
        pass.setIndexBuffer(this.indexBuffer, 'uint16');
        pass.drawIndexed(6, frame.entityCount, 0, 0, 0);
        pass.end();

        staging = this.device.createBuffer({
          label: 'gpu-pick-staging',
          size: bufferSize,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        });
        encoder.copyTextureToBuffer(
          { texture: this.idTexture, origin: { x: rx, y: ry, z: 0 } },
          { buffer: staging, bytesPerRow, rowsPerImage: rh },
          { width: rw, height: rh, depthOrArrayLayers: 1 },
        );
        this.device.queue.submit([encoder.finish()]);

        const scopePromise = hasScopes ? this.device.popErrorScope() : Promise.resolve(null);
        const capturedStaging = staging;
        void this.finishReadback(capturedStaging, rw, rh, bytesPerRow, scopePromise, item);
      } catch (err) {
        if (hasScopes) {
          void this.device.popErrorScope().catch(() => {});
        }
        try { staging?.destroy(); } catch {}
        item.reject(err instanceof Error ? err : new Error(String(err)));
      }
    }
  }

  private async finishReadback(
    staging: GPUBuffer,
    width: number,
    height: number,
    bytesPerRow: number,
    scopePromise: Promise<GPUError | null>,
    item: PendingPick,
  ): Promise<void> {
    let mapped = false;
    try {
      const validationError = await scopePromise;
      if (validationError) {
        item.reject(new Error(`GPU pick validation error: ${validationError.message}`));
        return;
      }
      if (this.destroyed) {
        item.reject(new Error('GpuPicker destroyed before readback completed'));
        return;
      }
      await staging.mapAsync(GPUMapMode.READ);
      mapped = true;
      if (this.destroyed) {
        item.reject(new Error('GpuPicker destroyed before readback completed'));
        return;
      }
      const range = staging.getMappedRange();
      const words = new Uint32Array(range);
      item.resolve(decodePickReadback(words, width, height, bytesPerRow));
    } catch (err) {
      item.reject(err instanceof Error ? err : new Error(String(err)));
    } finally {
      if (mapped) {
        try { staging.unmap(); } catch {}
      }
      try { staging.destroy(); } catch {}
    }
  }

  private ensurePipeline(): void {
    if (this.pipeline) return;
    const vertices = new Float32Array([
      -0.5, -0.5, 0.0,
       0.5, -0.5, 0.0,
       0.5,  0.5, 0.0,
      -0.5,  0.5, 0.0,
    ]);
    this.vertexBuffer = this.device.createBuffer({
      label: 'gpu-pick-quad-vb',
      size: vertices.byteLength,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    this.device.queue.writeBuffer(this.vertexBuffer, 0, vertices);

    const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);
    this.indexBuffer = this.device.createBuffer({
      label: 'gpu-pick-quad-ib',
      size: indices.byteLength,
      usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
    });
    this.device.queue.writeBuffer(this.indexBuffer, 0, indices);

    this.cameraBuffer = this.device.createBuffer({
      label: 'gpu-pick-camera',
      size: PICK_CAMERA_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    this.bgl0 = this.device.createBindGroupLayout({
      label: 'gpu-pick-bgl0',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { type: 'uniform', minBindingSize: PICK_CAMERA_BYTES },
        },
        { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
        { binding: 4, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
        { binding: 5, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
      ],
    });
    this.tierBgl = this.device.createBindGroupLayout({
      label: 'gpu-pick-tier-bgl',
      entries: textureTierLayoutEntries(),
    });
    this.tierBinding = new TextureTierBinding(this.tierBgl);

    const module = this.device.createShaderModule({
      label: 'gpu-pick-shader',
      code: this.shaderCode,
    });
    this.pipeline = this.device.createRenderPipeline({
      label: 'gpu-pick-pipeline',
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.bgl0, this.tierBgl] }),
      vertex: {
        module,
        entryPoint: 'vs_main',
        buffers: [{
          arrayStride: 12,
          attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' as GPUVertexFormat }],
        }],
      },
      fragment: {
        module,
        entryPoint: 'fs_main',
        targets: [{ format: 'r32uint' }],
      },
      depthStencil: {
        format: 'depth24plus',
        depthWriteEnabled: true,
        depthCompare: 'less-equal',
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    });
  }

  private ensureTargets(width: number, height: number): void {
    if (this.idTexture && this.depthTexture && this.texWidth === width && this.texHeight === height) {
      return;
    }
    try { this.idTexture?.destroy(); } catch {}
    try { this.depthTexture?.destroy(); } catch {}
    this.idTexture = this.device.createTexture({
      label: 'gpu-pick-id-tex',
      size: { width, height },
      format: 'r32uint',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    this.idView = this.idTexture.createView();
    this.depthTexture = this.device.createTexture({
      label: 'gpu-pick-depth-tex',
      size: { width, height },
      format: 'depth24plus',
      usage: GPUTextureUsage.RENDER_ATTACHMENT,
    });
    this.depthView = this.depthTexture.createView();
    this.texWidth = width;
    this.texHeight = height;
  }

  private resolveGroup0(resources: ResourcePool): GPUBindGroup | null {
    if (!this.bgl0 || !this.cameraBuffer) return null;
    const transforms = resources.getBuffer('entity-transforms');
    const entityIds = resources.getBuffer('entity-ids');
    const renderMeta = resources.getBuffer('render-meta');
    const primParams = resources.getBuffer('prim-params');
    const texIndices = resources.getBuffer('tex-indices');
    if (!transforms || !entityIds || !renderMeta || !primParams || !texIndices) return null;

    const c = this.cachedG0Buffers;
    if (
      this.group0
      && c[0] === transforms
      && c[1] === entityIds
      && c[2] === renderMeta
      && c[3] === primParams
      && c[4] === texIndices
    ) {
      return this.group0;
    }

    this.cachedG0Buffers = [transforms, entityIds, renderMeta, primParams, texIndices];
    this.group0 = this.device.createBindGroup({
      label: 'gpu-pick-bg0',
      layout: this.bgl0,
      entries: [
        { binding: 0, resource: { buffer: this.cameraBuffer } },
        { binding: 1, resource: { buffer: transforms } },
        { binding: 2, resource: { buffer: entityIds } },
        { binding: 3, resource: { buffer: renderMeta } },
        { binding: 4, resource: { buffer: primParams } },
        { binding: 5, resource: { buffer: texIndices } },
      ],
    });
    return this.group0;
  }

  destroy(): void {
    this.destroyed = true;
    const err = new Error('GpuPicker destroyed before the request was served');
    for (const item of this.pending) item.reject(err);
    this.pending = [];
    try { this.idTexture?.destroy(); } catch {}
    try { this.depthTexture?.destroy(); } catch {}
    try { this.vertexBuffer?.destroy(); } catch {}
    try { this.indexBuffer?.destroy(); } catch {}
    try { this.cameraBuffer?.destroy(); } catch {}
    this.idTexture = null;
    this.idView = null;
    this.depthTexture = null;
    this.depthView = null;
    this.vertexBuffer = null;
    this.indexBuffer = null;
    this.cameraBuffer = null;
    this.pipeline = null;
    this.bgl0 = null;
    this.tierBgl = null;
    this.tierBinding = null;
    this.group0 = null;
    this.cachedG0Buffers = [undefined, undefined, undefined, undefined, undefined];
  }
}
