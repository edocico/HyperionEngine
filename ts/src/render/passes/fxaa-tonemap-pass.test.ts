import { describe, it, expect, vi } from 'vitest';
import { FinalCompositePass, FXAATonemapPass } from './fxaa-tonemap-pass';
import type { FrameState } from '../render-pass';
import type { ResourcePool } from '../resource-pool';

function makeCompositeDevice() {
  const g = globalThis as Record<string, unknown>;
  g.GPUShaderStage ??= { VERTEX: 0x1, FRAGMENT: 0x2, COMPUTE: 0x4 };
  g.GPUBufferUsage ??= { COPY_DST: 0x0008, UNIFORM: 0x0040 };
  vi.stubGlobal('navigator', { gpu: { getPreferredCanvasFormat: () => 'bgra8unorm' } });

  const bgls: GPUBindGroupLayoutDescriptor[] = [];
  const bindGroups: GPUBindGroupDescriptor[] = [];
  const writes: Array<{ buffer: unknown; offset: number; data: ArrayBuffer }> = [];
  const buffers: Array<{ bytes: Uint8Array; destroyed?: boolean }> = [];
  const draws: number[] = [];

  const device = {
    createShaderModule: () => ({}),
    createSampler: () => ({ kind: 'sampler' }),
    createBuffer: (d: GPUBufferDescriptor) => {
      const b = { bytes: new Uint8Array(d.size) };
      buffers.push(b);
      return b;
    },
    createBindGroupLayout: (d: GPUBindGroupLayoutDescriptor) => {
      bgls.push(d);
      return d;
    },
    createPipelineLayout: () => ({}),
    createRenderPipeline: () => ({ getBindGroupLayout: () => ({}) }),
    createBindGroup: (d: GPUBindGroupDescriptor) => {
      bindGroups.push(d);
      return { entries: [...d.entries] };
    },
    queue: {
      writeBuffer: (buffer: { bytes: Uint8Array }, offset: number, data: ArrayBuffer | ArrayBufferView) => {
        const ab = data instanceof ArrayBuffer
          ? data.slice(0)
          : (data.buffer as ArrayBuffer).slice(data.byteOffset, data.byteOffset + data.byteLength);
        writes.push({ buffer, offset, data: ab });
      },
    },
  } as unknown as GPUDevice;

  const encoder = {
    beginRenderPass: () => ({
      setPipeline() {},
      setBindGroup() {},
      draw: (n: number) => draws.push(n),
      end() {},
    }),
  } as unknown as GPUCommandEncoder;

  return { device, encoder, bgls, bindGroups, writes, buffers, draws };
}

describe('FinalCompositePass (FXAATonemapPass)', () => {
  it('re-exports FinalCompositePass as FXAATonemapPass alias', () => {
    expect(FXAATonemapPass).toBe(FinalCompositePass);
  });

  it('should be optional (dead-pass culled when unused)', () => {
    const pass = new FinalCompositePass();
    expect(pass.optional).toBe(true);
  });

  it('should read scene-hdr and write swapchain', () => {
    const pass = new FinalCompositePass();
    expect(pass.reads).toContain('scene-hdr');
    expect(pass.writes).toContain('swapchain');
  });

  it('declares minBindingSize 16, packs 16B FxaaParams, and configures fxaa/tonemapping', () => {
    const { device, encoder, bgls, writes } = makeCompositeDevice();
    try {
      const pass = new FinalCompositePass('stub');
      const pool = {
        getTextureView: (n: string) => ({ name: n }),
      } as unknown as ResourcePool;
      pass.setup(device, pool);

      const entries = [...bgls[0].entries];
      const ubEntry = entries.find((e) => e.binding === 2)!;
      expect(ubEntry.buffer?.minBindingSize).toBe(16);

      // Default: fxaa on (1), tonemap none (0)
      pass.prepare(device, { canvasWidth: 800, canvasHeight: 600 } as FrameState);
      let f32 = new Float32Array(writes.at(-1)!.data);
      let u32 = new Uint32Array(writes.at(-1)!.data);
      expect(f32[0]).toBeCloseTo(1 / 800);
      expect(f32[1]).toBeCloseTo(1 / 600);
      expect(u32[2]).toBe(0);
      expect(u32[3]).toBe(1);

      pass.configure({ fxaa: false, tonemapping: 'aces' });
      pass.prepare(device, { canvasWidth: 1000, canvasHeight: 500 } as FrameState);
      pass.execute(encoder, { canvasWidth: 1000, canvasHeight: 500 } as FrameState, pool);
      f32 = new Float32Array(writes.at(-1)!.data);
      u32 = new Uint32Array(writes.at(-1)!.data);
      expect(f32[0]).toBeCloseTo(1 / 1000);
      expect(f32[1]).toBeCloseTo(1 / 500);
      expect(u32[2]).toBe(2);
      expect(u32[3]).toBe(0);

      pass.setTonemapMode(1);
      pass.setFxaaEnabled(true);
      pass.prepare(device, { canvasWidth: 1000, canvasHeight: 500 } as FrameState);
      u32 = new Uint32Array(writes.at(-1)!.data);
      expect(u32[2]).toBe(1);
      expect(u32[3]).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('caches BindGroup across frames with unchanged scene-hdr view and invalidates on view change', () => {
    const { device, encoder, bindGroups } = makeCompositeDevice();
    try {
      const pass = new FinalCompositePass('stub');
      let sceneHdrView = { id: 'hdr-1' };
      const swapView = { id: 'swap-1' };
      const pool = {
        getTextureView: (n: string) => (n === 'scene-hdr' ? sceneHdrView : swapView),
      } as unknown as ResourcePool;

      pass.setup(device, pool);
      const frame = { canvasWidth: 800, canvasHeight: 600 } as FrameState;
      pass.execute(encoder, frame, pool);
      pass.execute(encoder, frame, pool);
      expect(bindGroups).toHaveLength(1);

      // Resize recreates scene-hdr -> new view forces bindGroup rebuild
      sceneHdrView = { id: 'hdr-2' };
      pass.execute(encoder, frame, pool);
      pass.execute(encoder, frame, pool);
      expect(bindGroups).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('sets preserve-alpha flag bit (bit 1) in FxaaParams when setPreserveAlpha(true) is active (C4.2)', () => {
    const { device, writes } = makeCompositeDevice();
    try {
      const pass = new FinalCompositePass('stub');
      const pool = { getTextureView: () => ({}) } as unknown as ResourcePool;
      pass.setup(device, pool);
      pass.setPreserveAlpha(true);
      pass.prepare(device, { canvasWidth: 100, canvasHeight: 100 } as FrameState);
      const u32 = new Uint32Array(writes.at(-1)!.data);
      expect(u32[3]).toBe(3); // bit 0 (fxaa=1) | bit 1 (preserveAlpha=1)
      pass.setFxaaEnabled(false);
      pass.prepare(device, { canvasWidth: 100, canvasHeight: 100 } as FrameState);
      expect(new Uint32Array(writes.at(-1)!.data)[3]).toBe(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
