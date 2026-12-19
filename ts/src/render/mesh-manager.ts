import type { MeshData, MeshHandle } from '../types';

export const MESH2D_VERTEX_STRIDE_FLOATS = 8; // posX, posY, u, v, r, g, b, a
export const MESH2D_VERTEX_STRIDE_BYTES = MESH2D_VERTEX_STRIDE_FLOATS * 4;

const VERTEX_USAGE = 0x0020; // GPUBufferUsage.VERTEX
const INDEX_USAGE = 0x0010;  // GPUBufferUsage.INDEX
const COPY_DST_USAGE = 0x0008; // GPUBufferUsage.COPY_DST

export interface GpuMeshEntry {
  readonly handle: number;
  vertexBuffer: GPUBuffer;
  indexBuffer: GPUBuffer;
  vertexCapacityBytes: number;
  indexCapacityBytes: number;
  indexCount: number;
  indexFormat: GPUIndexFormat;
}

/**
 * Owns GPU vertex and index buffers for custom 2D meshes (`MeshHandle` `1..65535`, C5.1).
 * Works cleanly on both the main-thread Renderer and the Mode A RenderWorker.
 */
export class MeshManager {
  private readonly meshes = new Map<number, GpuMeshEntry>();
  private device: GPUDevice | null = null;
  private nextHandle = 1;

  attachDevice(device: GPUDevice): void {
    this.device = device;
  }

  allocateHandle(): MeshHandle {
    const start = this.nextHandle;
    while (this.meshes.has(this.nextHandle) || this.nextHandle === 0 || this.nextHandle > 65535) {
      this.nextHandle = this.nextHandle >= 65535 ? 1 : this.nextHandle + 1;
      if (this.nextHandle === start) {
        throw new Error('MeshManager: handle space exhausted (max 65535)');
      }
    }
    const h = this.nextHandle;
    this.nextHandle = h >= 65535 ? 1 : h + 1;
    return h as MeshHandle;
  }

  create(data: MeshData, explicitHandle?: number): MeshHandle {
    const handle = explicitHandle && explicitHandle > 0
      ? (explicitHandle as MeshHandle)
      : this.allocateHandle();
    this.destroy(handle);
    if (!this.device) {
      throw new Error('MeshManager: no GPUDevice attached');
    }
    const vBytes = Math.max(4, (data.vertices.byteLength + 3) & ~3);
    const iBytes = Math.max(4, (data.indices.byteLength + 3) & ~3);
    const indexFormat: GPUIndexFormat = data.indices instanceof Uint32Array ? 'uint32' : 'uint16';

    const vertexBuffer = this.device.createBuffer({
      size: vBytes,
      usage: VERTEX_USAGE | COPY_DST_USAGE,
      label: `mesh2d-vb-${handle}`,
    });
    const indexBuffer = this.device.createBuffer({
      size: iBytes,
      usage: INDEX_USAGE | COPY_DST_USAGE,
      label: `mesh2d-ib-${handle}`,
    });

    if (data.vertices.byteLength > 0) {
      this.device.queue.writeBuffer(vertexBuffer, 0, data.vertices.buffer as ArrayBuffer, data.vertices.byteOffset, data.vertices.byteLength);
    }
    if (data.indices.byteLength > 0) {
      if (data.indices.byteLength % 4 === 0) {
        this.device.queue.writeBuffer(indexBuffer, 0, data.indices.buffer as ArrayBuffer, data.indices.byteOffset, data.indices.byteLength);
      } else {
        const padded = new Uint8Array(iBytes);
        padded.set(new Uint8Array(data.indices.buffer as ArrayBuffer, data.indices.byteOffset, data.indices.byteLength));
        this.device.queue.writeBuffer(indexBuffer, 0, padded);
      }
    }

    this.meshes.set(handle, {
      handle,
      vertexBuffer,
      indexBuffer,
      vertexCapacityBytes: vBytes,
      indexCapacityBytes: iBytes,
      indexCount: data.indices.length,
      indexFormat,
    });
    return handle;
  }

  update(handle: number, data: MeshData): boolean {
    if (!this.device) return false;
    const entry = this.meshes.get(handle);
    if (!entry) return false;

    const neededV = Math.max(4, (data.vertices.byteLength + 3) & ~3);
    const neededI = Math.max(4, (data.indices.byteLength + 3) & ~3);
    if (neededV > entry.vertexCapacityBytes) {
      entry.vertexBuffer.destroy();
      entry.vertexCapacityBytes = Math.max(neededV, entry.vertexCapacityBytes * 2);
      entry.vertexBuffer = this.device.createBuffer({
        size: entry.vertexCapacityBytes,
        usage: VERTEX_USAGE | COPY_DST_USAGE,
        label: `mesh2d-vb-${handle}`,
      });
    }
    if (neededI > entry.indexCapacityBytes) {
      entry.indexBuffer.destroy();
      entry.indexCapacityBytes = Math.max(neededI, entry.indexCapacityBytes * 2);
      entry.indexBuffer = this.device.createBuffer({
        size: entry.indexCapacityBytes,
        usage: INDEX_USAGE | COPY_DST_USAGE,
        label: `mesh2d-ib-${handle}`,
      });
    }
    entry.indexFormat = data.indices instanceof Uint32Array ? 'uint32' : 'uint16';
    entry.indexCount = data.indices.length;

    if (data.vertices.byteLength > 0) {
      this.device.queue.writeBuffer(
        entry.vertexBuffer, 0,
        data.vertices.buffer as ArrayBuffer, data.vertices.byteOffset, data.vertices.byteLength,
      );
    }
    if (data.indices.byteLength > 0) {
      if (data.indices.byteLength % 4 === 0) {
        this.device.queue.writeBuffer(
          entry.indexBuffer, 0,
          data.indices.buffer as ArrayBuffer, data.indices.byteOffset, data.indices.byteLength,
        );
      } else {
        const padded = new Uint8Array(neededI);
        padded.set(new Uint8Array(data.indices.buffer as ArrayBuffer, data.indices.byteOffset, data.indices.byteLength));
        this.device.queue.writeBuffer(entry.indexBuffer, 0, padded);
      }
    }
    return true;
  }

  get(handle: number): GpuMeshEntry | null {
    return this.meshes.get(handle) ?? null;
  }

  get count(): number {
    return this.meshes.size;
  }

  destroy(handle: number): boolean {
    const entry = this.meshes.get(handle);
    if (!entry) return false;
    entry.vertexBuffer.destroy();
    entry.indexBuffer.destroy();
    this.meshes.delete(handle);
    return true;
  }

  destroyAll(): void {
    for (const entry of this.meshes.values()) {
      entry.vertexBuffer.destroy();
      entry.indexBuffer.destroy();
    }
    this.meshes.clear();
    this.device = null;
  }
}
