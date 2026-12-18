import { describe, it, expect, vi } from 'vitest';
import { BloomPass } from './bloom-pass';
import type { FrameState } from '../render-pass';
import type { ResourcePool } from '../resource-pool';
import { SCENE_HDR_FORMAT } from '../formats';
import bloomShaderSource from '../../shaders/bloom.wgsl?raw';

describe('BloomPass', () => {
  it('should be optional (dead-pass culled when unused)', () => {
    const pass = new BloomPass();
    expect(pass.optional).toBe(true);
  });

  it('reads and writes scene-hdr in linear HDR (read-modify-write)', () => {
    const pass = new BloomPass();
    expect(pass.reads).toEqual(['scene-hdr']);
    expect(pass.writes).toEqual(['scene-hdr']);
  });

  it('should have name "bloom"', () => {
    const pass = new BloomPass();
    expect(pass.name).toBe('bloom');
  });

  it('should accept configuration', () => {
    const pass = new BloomPass({ threshold: 0.5, intensity: 1.5, levels: 2 });
    expect(pass.threshold).toBe(0.5);
    expect(pass.intensity).toBe(1.5);
  });

  it('should use sensible defaults', () => {
    const pass = new BloomPass();
    expect(pass.threshold).toBe(0.7);
    expect(pass.intensity).toBe(1.0);
  });
});

interface RecordedPass {
  attachment: GPURenderPassColorAttachment;
  entries: GPUBindGroupEntry[];
  pipeline: { desc: GPURenderPipelineDescriptor };
}

function makeBloomHarness() {
  const g = globalThis as Record<string, unknown>;
  g.GPUShaderStage ??= { VERTEX: 0x1, FRAGMENT: 0x2, COMPUTE: 0x4 };
  g.GPUBufferUsage ??= { COPY_DST: 0x0008, UNIFORM: 0x0040 };
  g.GPUTextureUsage ??= { TEXTURE_BINDING: 0x04, RENDER_ATTACHMENT: 0x10 };
  vi.stubGlobal('navigator', { gpu: { getPreferredCanvasFormat: () => 'bgra8unorm' } });

  type FakeBuffer = { bytes: Uint8Array };
  const bgls: GPUBindGroupLayoutDescriptor[] = [];
  const pipelines: Array<{ desc: GPURenderPipelineDescriptor; getBindGroupLayout: () => object }> = [];
  const textures: Array<{ label?: string; width: number; height: number; format: GPUTextureFormat; destroyed: boolean; view: object }> = [];
  const bindGroups: GPUBindGroupDescriptor[] = [];
  const passes: RecordedPass[] = [];
  const stages: string[] = [];

  const device = {
    createShaderModule: () => ({}),
    createBindGroupLayout: (d: GPUBindGroupLayoutDescriptor) => {
      bgls.push(d);
      return d;
    },
    createPipelineLayout: () => ({}),
    createRenderPipeline: (desc: GPURenderPipelineDescriptor) => {
      const p = { desc, getBindGroupLayout: () => ({}) };
      pipelines.push(p);
      return p;
    },
    createSampler: () => ({ kind: 'sampler' }),
    createBuffer: (d: GPUBufferDescriptor): FakeBuffer => ({ bytes: new Uint8Array(d.size), destroy: () => {} } as unknown as FakeBuffer),
    createTexture: (d: GPUTextureDescriptor) => {
      const s = d.size as { width: number; height: number };
      const rec = {
        label: d.label,
        width: s.width,
        height: s.height,
        format: d.format,
        destroyed: false,
        view: { label: d.label ?? `${s.width}x${s.height}` },
      };
      textures.push(rec);
      return {
        createView: () => rec.view,
        destroy: () => { rec.destroyed = true; },
      };
    },
    createBindGroup: (d: GPUBindGroupDescriptor) => {
      bindGroups.push(d);
      return { entries: [...d.entries] };
    },
    queue: {
      writeBuffer: (b: FakeBuffer, offset: number, data: ArrayBuffer | ArrayBufferView) => {
        const src = data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        b.bytes.set(src, offset);
      },
    },
  } as unknown as GPUDevice;

  const encoder = {
    beginRenderPass: (d: GPURenderPassDescriptor) => {
      let currentPipeline!: { desc: GPURenderPipelineDescriptor };
      const rec: RecordedPass = {
        attachment: [...d.colorAttachments][0]!,
        entries: [],
        get pipeline() { return currentPipeline; },
      };
      passes.push(rec);
      return {
        setPipeline(p: { desc: GPURenderPipelineDescriptor }) { currentPipeline = p; },
        setBindGroup: (_i: number, bg: { entries: GPUBindGroupEntry[] }) => { rec.entries = bg.entries; },
        draw() {},
        end() {},
      };
    },
  } as unknown as GPUCommandEncoder;

  let sceneHdrView = { label: 'scene-hdr-1' };
  const pool = {
    getTextureView: (name: string) => (name === 'scene-hdr' ? sceneHdrView : null),
  } as unknown as ResourcePool;

  const pass = new BloomPass({ threshold: 0.7, intensity: 0.5 }, 'stub');
  pass.setup(device, pool);

  const runFrame = (width = 800, height = 600) => {
    passes.length = 0;
    stages.length = 0;
    const frame = { canvasWidth: width, canvasHeight: height } as FrameState;
    pass.prepare(device, frame);
    pass.execute(encoder, frame, pool, (name) => stages.push(name));
  };

  return {
    pass,
    bgls,
    pipelines,
    textures,
    bindGroups,
    passes,
    stages,
    runFrame,
    setSceneView: (v: { label: string }) => { sceneHdrView = v; },
    cleanup: () => {
      pass.destroy();
      vi.unstubAllGlobals();
    },
  };
}

describe('BloomPass linear HDR sub-passes, private textures, and BindGroup cache', () => {
  it('runs the 6 sub-passes targeting private mip textures then additive-blends into scene-hdr', () => {
    const h = makeBloomHarness();
    try {
      h.runFrame(800, 600);
      expect(h.passes).toHaveLength(6);
      expect(h.passes.map((p) => (p.attachment.view as { label: string }).label)).toEqual([
        'bloom-half', 'bloom-quarter', 'bloom-eighth', 'bloom-quarter', 'bloom-half', 'scene-hdr-1',
      ]);
      expect(h.stages).toEqual(['extract', 'downsample', 'upsample', 'composite']);

      // Sub-pass 1..5 clear private targets; sub-pass 6 preserves scene-hdr via loadOp: 'load'.
      for (let i = 0; i < 5; i++) expect(h.passes[i].attachment.loadOp).toBe('clear');
      const comp = h.passes[5];
      expect(comp.attachment.loadOp).toBe('load');

      // Composite pipeline writes SCENE_HDR_FORMAT with hardware additive blend.
      const target = [...comp.pipeline.desc.fragment!.targets][0]!;
      expect(target.format).toBe(SCENE_HDR_FORMAT);
      expect(target.blend).toEqual({
        color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
        alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
      });

      // Never samples its own render target; uniform binding declares minBindingSize 32.
      const bglEntries = [...h.bgls[0].entries];
      expect(bglEntries).toHaveLength(3);
      expect(bglEntries.find((e) => e.binding === 0)!.buffer?.minBindingSize).toBe(32);
      h.passes.forEach((p, i) => {
        const sampled = p.entries.filter((e) => e.binding === 1).map((e) => e.resource);
        expect(sampled, `sub-pass ${i + 1}`).not.toContain(p.attachment.view);
      });
    } finally {
      h.cleanup();
    }
  });

  it('writes 16B texel sizes + threshold/intensity per 256B slice for each sub-pass', () => {
    const h = makeBloomHarness();
    try {
      const w = 800;
      const hgt = 600;
      h.runFrame(w, hgt);
      const divisors = [2, 4, 8, 4, 2, 1];
      h.passes.forEach((p, i) => {
        const ub = p.entries.find((e) => e.binding === 0)!.resource as GPUBufferBinding & { buffer: { bytes: Uint8Array } };
        const f32 = new Float32Array(ub.buffer.bytes.buffer, ub.offset ?? 0, 4);
        expect([f32[0], f32[1], f32[2], f32[3]], `sub-pass ${i + 1}`).toEqual([
          Math.fround(1 / (w / divisors[i])),
          Math.fround(1 / (hgt / divisors[i])),
          Math.fround(0.7),
          Math.fround(0.5),
        ]);
      });
    } finally {
      h.cleanup();
    }
  });

  it('caches BindGroups across steady-state frames and rebuilds only on texture/view change', () => {
    const h = makeBloomHarness();
    try {
      h.runFrame(800, 600);
      expect(h.textures).toHaveLength(3);
      expect(h.bindGroups).toHaveLength(6);

      // Same size + same scene-hdr view -> zero new textures, zero new bindGroups!
      h.runFrame(800, 600);
      expect(h.textures).toHaveLength(3);
      expect(h.bindGroups).toHaveLength(6);

      // Resize -> destroys old 3 textures, allocates 3 new ones, rebuilds affected bind groups
      h.setSceneView({ label: 'scene-hdr-2' });
      h.runFrame(1024, 512);
      expect(h.textures.slice(0, 3).every((t) => t.destroyed)).toBe(true);
      expect(h.textures).toHaveLength(6);
      expect(h.textures.slice(3).map((t) => [t.width, t.height])).toEqual([[512, 256], [256, 128], [128, 64]]);
      const countAfterResize = h.bindGroups.length;
      expect(countAfterResize).toBeGreaterThan(6);

      // Steady state at new size -> zero new bindGroups again
      h.runFrame(1024, 512);
      expect(h.bindGroups).toHaveLength(countAfterResize);
    } finally {
      h.cleanup();
    }
  });

  it('bloom.wgsl outputs linear HDR bloom only with Karis extract and softKnee (no tonemapping, no FXAA)', () => {
    expect(bloomShaderSource).not.toContain('pbrNeutralTonemap');
    expect(bloomShaderSource).not.toContain('acesTonemap');
    expect(bloomShaderSource).not.toContain('fxaaComposite');
    expect(bloomShaderSource).toContain('softThreshold');
  });

  it('supports configurable levels (1..6), softKnee, and exact integer mip texelSizes on odd dimensions (C4.3)', () => {
    const h = makeBloomHarness();
    try {
      h.pass.configure({ threshold: 0.9, intensity: 1.25, levels: 5, softKnee: 0.25 });
      h.runFrame(801, 601);
      expect(h.textures.map((t) => [t.width, t.height])).toEqual([
        [400, 300],
        [200, 150],
        [100, 75],
        [50, 37],
        [25, 18],
      ]);
      expect(h.passes).toHaveLength(10);
      const firstUb = h.passes[0].entries.find((e) => e.binding === 0)!.resource as GPUBufferBinding & { buffer: { bytes: Uint8Array } };
      const f32 = new Float32Array(firstUb.buffer.bytes.buffer, firstUb.offset ?? 0, 5);
      expect(f32[0]).toBeCloseTo(1 / 400, 6);
      expect(f32[1]).toBeCloseTo(1 / 300, 6);
      expect(f32[4]).toBeCloseTo(0.25, 6);

      // Clamping level=1 runs only extract + composite (2 sub-passes)
      h.pass.configure({ levels: 0 });
      h.runFrame(800, 600);
      expect(h.passes).toHaveLength(2);
    } finally {
      h.cleanup();
    }
  });
});
