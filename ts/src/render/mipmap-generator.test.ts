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
  it('encodes mipCount - 1 fullscreen blit passes from mip m-1 (2d view) to mip m (2d view) for a tier layer', () => {
    const passes: Array<{ targetView: any; drawn: number }> = [];
    const views: GPUTextureViewDescriptor[] = [];
    const device = {
      createShaderModule: (d: GPUShaderModuleDescriptor) => ({ code: d.code }),
      createSampler: (d: GPUSamplerDescriptor) => ({ d }),
      createRenderPipeline: (d: GPURenderPipelineDescriptor) => ({ d }),
      createBindGroup: (d: GPUBindGroupDescriptor) => ({ d }),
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

    const gen = new GpuMipmapGenerator(device);
    gen.generateLayer(encoder, tex, 5, 4);

    // mip 0 -> 1, 1 -> 2, 2 -> 3 => 3 render passes
    expect(passes).toHaveLength(3);
    for (const p of passes) expect(p.drawn).toBe(3);

    // Each pass creates 1 source view (mip m-1) and 1 dest view (mip m)
    expect(views).toHaveLength(6);
    expect(views[0]).toMatchObject({ dimension: '2d', baseMipLevel: 0, mipLevelCount: 1, baseArrayLayer: 5, arrayLayerCount: 1 });
    expect(views[1]).toMatchObject({ dimension: '2d', baseMipLevel: 1, mipLevelCount: 1, baseArrayLayer: 5, arrayLayerCount: 1 });
    expect(views[4]).toMatchObject({ dimension: '2d', baseMipLevel: 2, mipLevelCount: 1, baseArrayLayer: 5, arrayLayerCount: 1 });
    expect(views[5]).toMatchObject({ dimension: '2d', baseMipLevel: 3, mipLevelCount: 1, baseArrayLayer: 5, arrayLayerCount: 1 });
  });

  it('no-ops cleanly when mipCount <= 1', () => {
    const beginRenderPass = () => { throw new Error('should not begin pass'); };
    const gen = new GpuMipmapGenerator({
      createShaderModule: () => ({}),
      createSampler: () => ({}),
      createRenderPipeline: () => ({}),
      createBindGroup: () => ({}),
    } as unknown as GPUDevice);
    gen.generateLayer({ beginRenderPass } as unknown as GPUCommandEncoder, {} as GPUTexture, 0, 1);
  });
});
