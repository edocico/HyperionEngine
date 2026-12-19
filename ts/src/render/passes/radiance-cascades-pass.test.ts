import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { RadianceCascadesPass } from './radiance-cascades-pass';
import { ResourcePool } from '../resource-pool';
import type { FrameState } from '../render-pass';

const shaderSrc = readFileSync(new URL('../../shaders/radiance-cascades.wgsl', import.meta.url), 'utf8');

function setupGlobals() {
  (globalThis as Record<string, unknown>).GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
  (globalThis as Record<string, unknown>).GPUBufferUsage = { UNIFORM: 64, COPY_DST: 8 };
  (globalThis as Record<string, unknown>).GPUTextureUsage = { TEXTURE_BINDING: 4, STORAGE_BINDING: 8 };
}

function makeMockDevice() {
  const buffers: Array<{ desc: GPUBufferDescriptor; destroy: ReturnType<typeof vi.fn> }> = [];
  const textures: Array<{ desc: GPUTextureDescriptor; destroy: ReturnType<typeof vi.fn>; createView: () => GPUTextureView }> = [];
  const layouts: GPUBindGroupLayoutDescriptor[] = [];
  const writes: Array<{ buf: unknown; offset: number; data: Uint32Array; f32: Float32Array }> = [];
  const dispatches: Array<[number, number, number?]> = [];
  const draws: number[] = [];

  const device = {
    createShaderModule: vi.fn((desc: GPUShaderModuleDescriptor) => ({ desc })),
    createBindGroupLayout: vi.fn((desc: GPUBindGroupLayoutDescriptor) => {
      layouts.push(desc);
      return { desc };
    }),
    createPipelineLayout: vi.fn((desc: GPUPipelineLayoutDescriptor) => ({ desc })),
    createComputePipeline: vi.fn((desc: GPUComputePipelineDescriptor) => ({ desc })),
    createRenderPipeline: vi.fn((desc: GPURenderPipelineDescriptor) => ({ desc })),
    createBuffer: vi.fn((desc: GPUBufferDescriptor) => {
      const b = { desc, destroy: vi.fn() };
      buffers.push(b);
      return b;
    }),
    createSampler: vi.fn((desc: GPUSamplerDescriptor) => ({ desc })),
    createTexture: vi.fn((desc: GPUTextureDescriptor) => {
      const t = {
        desc,
        destroy: vi.fn(),
        createView: vi.fn(() => ({ label: desc.label } as unknown as GPUTextureView)),
      };
      textures.push(t);
      return t;
    }),
    createBindGroup: vi.fn((desc: GPUBindGroupDescriptor) => ({ desc })),
    queue: {
      writeBuffer: vi.fn((buf: unknown, offset: number, data: ArrayBuffer) => {
        writes.push({
          buf,
          offset,
          data: new Uint32Array(data.slice(0)),
          f32: new Float32Array(data.slice(0)),
        });
      }),
    },
  } as unknown as GPUDevice;

  const encoder = {
    beginComputePass: vi.fn(() => ({
      setPipeline: vi.fn(),
      setBindGroup: vi.fn(),
      dispatchWorkgroups: vi.fn((x: number, y: number, z?: number) => dispatches.push([x, y, z])),
      end: vi.fn(),
    })),
    beginRenderPass: vi.fn(() => ({
      setPipeline: vi.fn(),
      setBindGroup: vi.fn(),
      draw: vi.fn((v: number) => draws.push(v)),
      end: vi.fn(),
    })),
  } as unknown as GPUCommandEncoder;

  return { device, encoder, buffers, textures, layouts, writes, dispatches, draws };
}

function makeFrame(overrides: Partial<FrameState> = {}): FrameState {
  return {
    entityCount: 0,
    canvasWidth: 1280,
    canvasHeight: 720,
    dt: 1 / 60,
    maxTextureDimension2D: 8192,
    transparentCount: 0,
    frameStamp: 1,
    ...overrides,
  } as FrameState;
}

describe('RadianceCascadesPass (C5.3)', () => {
  beforeEach(setupGlobals);

  it('throws when shaderSource is empty', () => {
    const { device } = makeMockDevice();
    const pass = new RadianceCascadesPass('');
    expect(() => pass.setup(device, new ResourcePool())).toThrow(/shaderSource/);
  });

  it('sets up compute + composite pipelines with zero storage buffers and <= 3 textures', () => {
    const { device, layouts } = makeMockDevice();
    const pass = new RadianceCascadesPass(shaderSrc);
    pass.setup(device, new ResourcePool());

    const allEntries = layouts.flatMap((l) => [...l.entries]);
    const storageBuffers = allEntries.filter((e) => e.buffer?.type === 'read-only-storage' || e.buffer?.type === 'storage');
    expect(storageBuffers).toHaveLength(0);
    const computeTextures = [...layouts[0].entries].filter((e) => e.texture !== undefined || e.storageTexture !== undefined);
    expect(computeTextures.length).toBeLessThanOrEqual(3);
  });

  it('writes clamped GI params in prepare() and dispatches half-res cascades + additive composite', () => {
    const { device, encoder, textures, writes, dispatches, draws } = makeMockDevice();
    const pass = new RadianceCascadesPass(shaderSrc);
    const pool = new ResourcePool();
    pass.setup(device, pool);

    const frame = makeFrame({ canvasWidth: 640, canvasHeight: 360, giCascades: 10, giDeterministic: true, giBounceIntensity: 0.42 });
    pass.prepare(device, frame);

    expect(writes).toHaveLength(1);
    expect(writes[0].data[0]).toBe(320);
    expect(writes[0].data[1]).toBe(180);
    expect(writes[0].data[2]).toBe(6); // clamped to [1..6]
    expect(writes[0].data[3]).toBe(1); // deterministic
    expect(writes[0].f32[4]).toBeCloseTo(0.42, 5);

    pool.setTextureView('light-buffer', { label: 'light-buffer' } as unknown as GPUTextureView);
    pool.setTextureView('light-buffer-layer-0', { label: 'light-buffer-layer-0' } as unknown as GPUTextureView);
    const stages: string[] = [];
    pass.execute(encoder, frame, pool, (s) => stages.push(s));

    expect(stages).toEqual(['cascades', 'composite']);
    expect(dispatches).toEqual([[Math.ceil(320 / 8), Math.ceil(180 / 8), undefined]]);
    expect(draws).toEqual([3]);
    expect(textures.some((t) => t.desc.label === 'gi-radiance')).toBe(true);
  });

  it('skips GPU work safely when light-buffer views are missing, and destroys resources cleanly', () => {
    const { device, encoder, buffers, textures, dispatches, draws } = makeMockDevice();
    const pass = new RadianceCascadesPass(shaderSrc);
    pass.setup(device, new ResourcePool());
    pass.execute(encoder, makeFrame(), new ResourcePool());
    expect(dispatches).toHaveLength(0);
    expect(draws).toHaveLength(0);

    pass.destroy();
    expect(buffers[0].destroy).toHaveBeenCalledTimes(1);
    expect(textures[0].destroy).toHaveBeenCalledTimes(1);
  });
});
