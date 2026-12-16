import { describe, it, expect, vi } from 'vitest';
import { ScatterPass } from './scatter-pass';
import { ResourcePool } from '../resource-pool';
import { STAGING_STRIDE } from '../../protocol.generated';

describe('ScatterPass', () => {
  it('declares correct read/write resources', () => {
    const pass = new ScatterPass('@compute @workgroup_size(64) fn scatter() {}');
    expect(pass.name).toBe('scatter');
    // ScatterPass reads from its own staging buffer, not from pool resources
    expect(pass.reads).toHaveLength(0);
    expect(pass.writes).toContain('entity-transforms');
    expect(pass.writes).toContain('entity-bounds');
    expect(pass.writes).toContain('render-meta');
    expect(pass.writes).toContain('tex-indices');
    expect(pass.writes).toContain('prim-params');
    expect(pass.optional).toBe(true);
  });

  it('computes correct workgroup count', () => {
    expect(ScatterPass.workgroupCount(0)).toBe(0);
    expect(ScatterPass.workgroupCount(1)).toBe(1);
    expect(ScatterPass.workgroupCount(64)).toBe(1);
    expect(ScatterPass.workgroupCount(65)).toBe(2);
    expect(ScatterPass.workgroupCount(1000)).toBe(16);
  });

  it('caches source & dest GPUBindGroups across stable-size scatter frames and exposes gpuBufferBytes', () => {
    Object.assign(globalThis, { GPUBufferUsage: { STORAGE: 0x80, UNIFORM: 0x40, COPY_DST: 0x8 }, GPUShaderStage: { COMPUTE: 0x4 } });
    const createdBufs: Array<{ size: number; destroy: ReturnType<typeof vi.fn> }> = [];
    const createBindGroup = vi.fn(() => ({} as GPUBindGroup));
    const device = {
      createBindGroupLayout: () => ({}),
      createPipelineLayout: () => ({}),
      createShaderModule: () => ({}),
      createComputePipeline: () => ({}),
      createBindGroup,
      createBuffer: (d: GPUBufferDescriptor) => {
        const b = { size: d.size, destroy: vi.fn() };
        createdBufs.push(b);
        return b as unknown as GPUBuffer;
      },
      queue: { writeBuffer: vi.fn() },
    } as unknown as GPUDevice;

    const pool = new ResourcePool();
    for (const name of ['entity-transforms', 'entity-bounds', 'render-meta', 'tex-indices', 'prim-params']) {
      pool.setBuffer(name, { label: name } as unknown as GPUBuffer);
    }

    const pass = new ScatterPass('@compute @workgroup_size(64) fn scatter() {}');
    pass.setup(device, pool);
    expect(pass.gpuBufferBytes).toBe(16); // uniformBuffer only

    const staging = new Uint32Array(10 * STAGING_STRIDE);
    const indices = new Uint32Array(10);

    // Frame 1: allocates staging + indices and creates source + dest bind groups (2 calls)
    pass.prepareDirtyData(device, pool, staging, indices, 10);
    expect(createBindGroup).toHaveBeenCalledTimes(2);
    const expectedBytes = 16 + staging.byteLength + indices.byteLength;
    expect(pass.gpuBufferBytes).toBe(expectedBytes);

    // Frames 2..5 with <= capacity dirty entities reuse buffers and bind groups (0 new createBindGroup!)
    for (let f = 0; f < 4; f++) {
      pass.prepareDirtyData(device, pool, staging.subarray(0, 5 * STAGING_STRIDE), indices.subarray(0, 5), 5);
    }
    expect(createBindGroup).toHaveBeenCalledTimes(2);

    // Growing staging forces only source bind group rebuild (1 call, dest still cached!)
    const bigStaging = new Uint32Array(20 * STAGING_STRIDE);
    const bigIndices = new Uint32Array(20);
    pass.prepareDirtyData(device, pool, bigStaging, bigIndices, 20);
    expect(createBindGroup).toHaveBeenCalledTimes(3);
    expect(pass.gpuBufferBytes).toBe(16 + bigStaging.byteLength + bigIndices.byteLength);
  });
});
