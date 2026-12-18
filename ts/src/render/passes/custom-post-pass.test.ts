import { describe, it, expect, vi } from 'vitest';
import { CustomPostProcessPass, composeCustomPostShader } from './custom-post-pass';
import type { FrameState } from '../render-pass';
import type { ResourcePool } from '../resource-pool';
import { SCENE_HDR_FORMAT } from '../formats';

describe('CustomPostProcessPass (C4.5)', () => {
  it('composes full-screen custom post shaders with CustomPostParams header when only post_fs is given', () => {
    const src = composeCustomPostShader('fn post_fs(uv: vec2f, color: vec4f) -> vec4f { return color * params.p0; }');
    expect(src).toContain('struct CustomPostParams');
    expect(src).toContain('@group(0) @binding(2) var<uniform> params: CustomPostParams;');
    expect(src).toContain('@fragment');
    expect(src).toContain('post_fs(in.uv,');
  });

  it('copies scene-hdr to private scratch texture then writes custom effect back to scene-hdr', () => {
    const g = globalThis as Record<string, unknown>;
    g.GPUShaderStage ??= { VERTEX: 0x1, FRAGMENT: 0x2, COMPUTE: 0x4 };
    g.GPUBufferUsage ??= { UNIFORM: 0x40, COPY_DST: 0x08 };
    g.GPUTextureUsage ??= { RENDER_ATTACHMENT: 0x10, TEXTURE_BINDING: 0x04 };

    const writes: Float32Array[] = [];
    const attachments: GPUTextureView[] = [];
    const scratchView = { label: 'scratch' } as unknown as GPUTextureView;
    const sceneView = { label: 'scene-hdr' } as unknown as GPUTextureView;
    const device = {
      createSampler: () => ({}),
      createBuffer: (d: GPUBufferDescriptor) => ({ size: d.size, destroy: vi.fn() }),
      createBindGroupLayout: () => ({}),
      createShaderModule: () => ({}),
      createPipelineLayout: () => ({}),
      createRenderPipeline: (d: GPURenderPipelineDescriptor) => ({ d }),
      createTexture: (d: GPUTextureDescriptor) => {
        expect(d.format).toBe(SCENE_HDR_FORMAT);
        return { createView: () => scratchView, destroy: vi.fn() };
      },
      createBindGroup: (d: GPUBindGroupDescriptor) => ({ entries: [...d.entries] }),
      queue: {
        writeBuffer: (_buf: unknown, _off: number, data: ArrayBuffer | ArrayBufferView) => {
          const ab = data instanceof ArrayBuffer ? data : (data.buffer as ArrayBuffer);
          writes.push(new Float32Array(ab.slice(0)));
        },
      },
    } as unknown as GPUDevice;

    const pass = new CustomPostProcessPass(
      'invert-fx',
      'fn post_fs(uv: vec2f, color: vec4f) -> vec4f { return vec4f(1.0 - color.rgb, color.a); }',
      [0.5, 1.0, 0.25],
    );
    expect(pass.reads).toEqual(['scene-hdr']);
    expect(pass.writes).toEqual(['scene-hdr']);

    const pool = { getTextureView: (n: string) => (n === 'scene-hdr' ? sceneView : null) } as unknown as ResourcePool;
    pass.setup(device, pool);
    expect(Array.from(writes[0].slice(0, 4))).toEqual([0.5, 1, 0.25, 0]);

    const stages: string[] = [];
    const encoder = {
      beginRenderPass: (desc: GPURenderPassDescriptor) => {
        attachments.push([...desc.colorAttachments][0]!.view as GPUTextureView);
        return { setPipeline() {}, setBindGroup() {}, draw() {}, end() {} };
      },
    } as unknown as GPUCommandEncoder;

    pass.execute(encoder, { canvasWidth: 320, canvasHeight: 240 } as FrameState, pool, (s) => stages.push(s));
    expect(stages).toEqual(['copy', 'apply']);
    expect(attachments).toEqual([scratchView, sceneView]);

    pass.updateUniforms([0.8, 0.2]);
    expect(writes[1][0]).toBeCloseTo(0.8, 5);
    expect(writes[1][1]).toBeCloseTo(0.2, 5);
    expect(writes[1][2]).toBe(0);

    pass.destroy();
  });
});
