import { describe, it, expect, vi } from 'vitest';
import { RenderTargetManager } from './render-target';

describe('RenderTargetManager (C4.2)', () => {
  it('allocates RTT textures in-place, preserves handle across resize, blits linear->sRGB, and cleans up on destroy', () => {
    const g = globalThis as Record<string, unknown>;
    g.GPUBufferUsage ??= { UNIFORM: 0x40, COPY_DST: 0x08 };
    g.GPUShaderStage ??= { VERTEX: 0x1, FRAGMENT: 0x2 };
    g.GPUTextureUsage ??= { TEXTURE_BINDING: 0x04, RENDER_ATTACHMENT: 0x10, COPY_SRC: 0x01, COPY_DST: 0x02 };

    const destroyedTextures: string[] = [];
    const views = new Map<string, object>();
    let currentHandle = 0x4004_0001;
    let curW = 128;
    let curH = 64;

    const tm = {
      createRenderTargetTexture: vi.fn((w: number, h: number) => {
        curW = w;
        curH = h;
        return currentHandle;
      }),
      getRenderTargetView: vi.fn(() => {
        const key = `${curW}x${curH}`;
        let v = views.get(key);
        if (!v) {
          v = { key };
          views.set(key, v);
        }
        return v as GPUTextureView;
      }),
      getRenderTargetInfo: vi.fn(() => ({ width: curW, height: curH, format: 'rgba8unorm-srgb' as GPUTextureFormat, colorSpace: 'srgb' as const })),
      resizeRenderTargetTexture: vi.fn((_h: number, w: number, h: number) => {
        curW = w;
        curH = h;
        return true;
      }),
      destroyRenderTargetTexture: vi.fn(() => true),
    };

    const drawCalls: number[] = [];
    const encoder = {
      beginRenderPass: () => ({
        setPipeline() {},
        setBindGroup() {},
        draw: (n: number) => drawCalls.push(n),
        end() {},
      }),
    } as unknown as GPUCommandEncoder;

    const device = {
      createShaderModule: () => ({}),
      createSampler: () => ({}),
      createBindGroupLayout: () => ({}),
      createPipelineLayout: () => ({}),
      createRenderPipeline: () => ({}),
      createBindGroup: () => ({}),
      createTexture: (d: GPUTextureDescriptor) => {
        const lbl = d.label ?? 'tex';
        return { createView: () => ({ lbl }), destroy: () => destroyedTextures.push(lbl) };
      },
    } as unknown as GPUDevice;

    const mgr = new RenderTargetManager(device, tm as never);
    const rt = mgr.create(128, 64, { clearColor: [0.1, 0.2, 0.3, 1], filter: 'nearest' });
    expect(rt.width).toBe(128);
    expect(rt.height).toBe(64);
    expect(rt.texture).toBe(0x4004_0001);
    expect(rt.alive).toBe(true);

    const renderedTargets: number[] = [];
    mgr.renderActiveTargets(
      encoder,
      new Float32Array(16),
      (spec, hdrView) => {
        renderedTargets.push(spec.id);
        expect(hdrView).toBeDefined();
      },
    );
    expect(renderedTargets).toEqual([rt.id]);
    expect(drawCalls).toEqual([3]); // fullscreen blit triangle

    // Resize preserves handle & id
    rt.resize(256, 128);
    expect(rt.width).toBe(256);
    expect(rt.height).toBe(128);
    expect(rt.texture).toBe(0x4004_0001);
    expect(destroyedTextures.length).toBeGreaterThan(0);

    // Disabled target skips render
    rt.setEnabled(false);
    renderedTargets.length = 0;
    mgr.renderActiveTargets(encoder, new Float32Array(16), (spec) => renderedTargets.push(spec.id));
    expect(renderedTargets).toEqual([]);

    rt.destroy();
    expect(rt.alive).toBe(false);
    expect(() => rt.resize(64, 64)).toThrow();
    mgr.destroy();
  });
});
