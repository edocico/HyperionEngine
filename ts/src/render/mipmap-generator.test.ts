import { describe, it, expect, beforeAll } from 'vitest';
import { GpuMipmapGenerator } from './mipmap-generator';
import mipmapShaderSource from '../shaders/mipmap-blit.wgsl?raw';

beforeAll(() => {
  const g = globalThis as Record<string, unknown>;
  g.GPUTextureUsage ??= {
    COPY_SRC: 0x01,
    COPY_DST: 0x02,
    TEXTURE_BINDING: 0x04,
    STORAGE_BINDING: 0x08,
    RENDER_ATTACHMENT: 0x10,
  };
});

describe('GpuMipmapGenerator (in-house P7 mipmap blit)', () => {
  it('encodes mipCount - 1 fullscreen blit passes from mip m-1 (2d view) to mip m (2d view) with sub-rect bleed clamp bounds', () => {
    const passes: Array<{ targetView: any; drawn: number }> = [];
    const views: GPUTextureViewDescriptor[] = [];
    const writeCalls: Array<{ offset: number; data: ArrayBuffer }> = [];
    const device = {
      createShaderModule: (d: GPUShaderModuleDescriptor) => ({ code: d.code }),
      createSampler: (d: GPUSamplerDescriptor) => ({ d }),
      createBuffer: (d: GPUBufferDescriptor) => ({ d, destroy() {} }),
      createBindGroupLayout: (d: GPUBindGroupLayoutDescriptor) => ({ d }),
      createPipelineLayout: (d: GPUPipelineLayoutDescriptor) => ({ d }),
      createRenderPipeline: (d: GPURenderPipelineDescriptor) => ({ d, getBindGroupLayout: () => ({}) }),
      createBindGroup: (d: GPUBindGroupDescriptor) => ({ d }),
      queue: {
        writeBuffer: (_buf: GPUBuffer, offset: number, data: ArrayBufferView | ArrayBuffer) => {
          const ab = (data instanceof ArrayBuffer ? data.slice(0) : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)) as ArrayBuffer;
          writeCalls.push({ offset, data: ab });
        },
      },
    } as unknown as GPUDevice;

    const tex = {
      createView: (d: GPUTextureViewDescriptor) => {
        views.push(d);
        return { d };
      },
    } as unknown as GPUTexture;

    const encoder = {
      beginRenderPass: (desc: GPURenderPassDescriptor) => {
        const att = [...desc.colorAttachments][0]!;
        const rec = { targetView: att.view, drawn: 0 };
        passes.push(rec);
        return {
          setPipeline() {},
          setBindGroup() {},
          draw: (verts: number) => { rec.drawn = verts; },
          end() {},
        };
      },
    } as unknown as GPUCommandEncoder;

    expect(mipmapShaderSource).toContain('@vertex');
    expect(mipmapShaderSource).toContain('@fragment');
    expect(mipmapShaderSource).toContain('MipParams');

    const gen = new GpuMipmapGenerator(device, 'rgba8unorm-srgb');
    gen.generateLayer(encoder, tex, 5, 4, 40, 20, 64, 64, 'rgba8unorm-srgb');

    // mip 0 -> 1, 1 -> 2, 2 -> 3 => 3 render passes
    expect(passes).toHaveLength(3);
    for (const p of passes) expect(p.drawn).toBe(3);

    // Uniform slices written once before passes with half-texel inset inside 40x20 / 64x64 sub-rect
    expect(writeCalls.length).toBeGreaterThanOrEqual(1);
    const firstSlice = new Float32Array(writeCalls[0].data, 0, 4);
    expect(firstSlice[0]).toBeCloseTo(0.5 / 64, 5);
    expect(firstSlice[1]).toBeCloseTo(0.5 / 64, 5);
    expect(firstSlice[2]).toBeCloseTo(39.5 / 64, 5);
    expect(firstSlice[3]).toBeCloseTo(19.5 / 64, 5);

    // Each pass creates 1 source view (mip m-1) and 1 dest view (mip m)
    expect(views).toHaveLength(6);
    expect(views[0]).toMatchObject({ dimension: '2d', baseMipLevel: 0, mipLevelCount: 1, baseArrayLayer: 5, arrayLayerCount: 1 });
    expect(views[1]).toMatchObject({ dimension: '2d', baseMipLevel: 1, mipLevelCount: 1, baseArrayLayer: 5, arrayLayerCount: 1 });
    expect(views[4]).toMatchObject({ dimension: '2d', baseMipLevel: 2, mipLevelCount: 1, baseArrayLayer: 5, arrayLayerCount: 1 });
    expect(views[5]).toMatchObject({ dimension: '2d', baseMipLevel: 3, mipLevelCount: 1, baseArrayLayer: 5, arrayLayerCount: 1 });
  });

  it('encodes premultiplyIntoLayer with premultiply=1 flag for straight->premultiplied linear conversion', () => {
    const writes: ArrayBuffer[] = [];
    const drawn: number[] = [];
    const device = {
      createShaderModule: () => ({}),
      createSampler: () => ({}),
      createBuffer: () => ({ destroy() {} }),
      createBindGroupLayout: () => ({}),
      createPipelineLayout: () => ({}),
      createRenderPipeline: () => ({ getBindGroupLayout: () => ({}) }),
      createBindGroup: () => ({}),
      queue: {
        writeBuffer: (_b: GPUBuffer, _o: number, d: ArrayBufferView | ArrayBuffer) => {
          const ab = (d instanceof ArrayBuffer ? d.slice(0) : d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength)) as ArrayBuffer;
          writes.push(ab);
        },
      },
    } as unknown as GPUDevice;
    const encoder = {
      beginRenderPass: () => ({
        setPipeline() {},
        setBindGroup() {},
        draw: (n: number) => drawn.push(n),
        end() {},
      }),
    } as unknown as GPUCommandEncoder;
    const view = () => ({ createView: () => ({}) }) as unknown as GPUTexture;
    const gen = new GpuMipmapGenerator(device, 'rgba8unorm-srgb');
    gen.premultiplyIntoLayer(encoder, view(), view(), 2, 64, 32, 'rgba8unorm-srgb');
    expect(drawn).toEqual([3]);
    expect(new Uint32Array(writes[0])[4]).toBe(1);
  });

  it('no-ops cleanly when mipCount <= 1', () => {
    const beginRenderPass = () => { throw new Error('should not begin pass'); };
    const gen = new GpuMipmapGenerator({
      createShaderModule: () => ({}),
      createSampler: () => ({}),
      createBuffer: () => ({ destroy() {} }),
      createBindGroupLayout: () => ({}),
      createPipelineLayout: () => ({}),
      createRenderPipeline: () => ({}),
      createBindGroup: () => ({}),
      queue: { writeBuffer: () => {} },
    } as unknown as GPUDevice);
    gen.generateLayer({ beginRenderPass } as unknown as GPUCommandEncoder, {} as GPUTexture, 0, 1);
  });

  it('retires grown uniform buffers without destroying in-flight batches until destroy()', () => {
    const destroyed: number[] = [];
    let nextId = 0;
    const device = {
      createShaderModule: () => ({}),
      createSampler: () => ({}),
      createBuffer: () => {
        const id = ++nextId;
        return { id, destroy: () => destroyed.push(id) };
      },
      createBindGroupLayout: () => ({}),
      createPipelineLayout: () => ({}),
      createRenderPipeline: () => ({ getBindGroupLayout: () => ({}) }),
      createBindGroup: () => ({}),
      queue: { writeBuffer: () => {} },
    } as unknown as GPUDevice;
    const encoder = {
      beginRenderPass: () => ({
        setPipeline() {},
        setBindGroup() {},
        draw() {},
        end() {},
      }),
    } as unknown as GPUCommandEncoder;
    const tex = { createView: () => ({}) } as unknown as GPUTexture;
    const gen = new GpuMipmapGenerator(device);
    gen.beginBatch();
    for (let i = 0; i < 30; i++) {
      gen.generateLayer(encoder, tex, i, 11); // 10 slices each -> 300 > 256
    }
    expect(nextId).toBe(2);
    expect(destroyed).toEqual([]);
    gen.destroy();
    expect(destroyed.sort((a, b) => a - b)).toEqual([1, 2]);
  });
});
