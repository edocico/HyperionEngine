import { describe, it, expect, vi } from 'vitest';
import { MESH2D_VERTEX_STRIDE_BYTES, MeshManager } from './mesh-manager';

function mockDevice() {
  const buffers: Array<{ size: number; destroy: ReturnType<typeof vi.fn> }> = [];
  const writeBuffer = vi.fn();
  const device = {
    createBuffer: vi.fn((desc: { size: number }) => {
      const buf = { size: desc.size, destroy: vi.fn() };
      buffers.push(buf);
      return buf as unknown as GPUBuffer;
    }),
    queue: { writeBuffer },
  } as unknown as GPUDevice;
  return { device, buffers, writeBuffer };
}

describe('MeshManager (C5.1)', () => {
  it('creates, updates with growth, pads odd uint16 index lengths, and destroys cleanly', () => {
    const { device, buffers, writeBuffer } = mockDevice();
    const mgr = new MeshManager();
    mgr.attachDevice(device);

    const verts = new Float32Array(3 * 8);
    const inds = new Uint16Array([0, 1, 2]); // 6 bytes (not multiple of 4 -> padded to 8)
    const handle = mgr.create({ vertices: verts, indices: inds });
    expect(handle).toBeGreaterThan(0);
    expect(mgr.count).toBe(1);
    expect(MESH2D_VERTEX_STRIDE_BYTES).toBe(32);
    expect(buffers[0].size).toBe(96);
    expect(buffers[1].size).toBe(8);
    expect(writeBuffer).toHaveBeenCalledTimes(2);

    // Grow mesh via update
    const biggerVerts = new Float32Array(12 * 8);
    const biggerInds = new Uint32Array([0, 1, 2, 2, 3, 0]);
    expect(mgr.update(handle, { vertices: biggerVerts, indices: biggerInds })).toBe(true);
    expect(buffers[0].destroy).toHaveBeenCalledTimes(1);
    expect(buffers[1].destroy).toHaveBeenCalledTimes(1);
    expect(mgr.get(handle)?.indexFormat).toBe('uint32');
    expect(mgr.get(handle)?.indexCount).toBe(6);

    expect(mgr.destroy(handle)).toBe(true);
    expect(mgr.count).toBe(0);
    expect(mgr.get(handle)).toBeNull();
  });
});
