import { describe, it, expect, vi } from 'vitest';
import { OutlinePass, jfaIterationsForDimension, jfaStepsForRadius } from './outline-pass';
import type { FrameState } from '../render-pass';
import type { ResourcePool } from '../resource-pool';
import { JFA_FORMAT, SCENE_HDR_FORMAT } from '../formats';
import selectionSeedSource from '../../shaders/selection-seed.wgsl?raw';
import jfaShaderSource from '../../shaders/jfa.wgsl?raw';
import outlineCompositeSource from '../../shaders/outline-composite.wgsl?raw';

function makeOutlineHarness() {
  const g = globalThis as Record<string, unknown>;
  g.GPUShaderStage ??= { VERTEX: 0x1, FRAGMENT: 0x2, COMPUTE: 0x4 };
  g.GPUBufferUsage ??= { VERTEX: 0x20, INDEX: 0x10, UNIFORM: 0x40, STORAGE: 0x80, COPY_DST: 0x08 };
  g.GPUTextureUsage ??= { RENDER_ATTACHMENT: 0x10, TEXTURE_BINDING: 0x04 };

  const pipelines: Array<{ desc: GPURenderPipelineDescriptor; bgls: GPUBindGroupLayoutDescriptor[] }> = [];
  const bgls: GPUBindGroupLayoutDescriptor[] = [];
  const textures: Array<{ label?: string; width: number; height: number; format: GPUTextureFormat; destroyed: boolean; view: object }> = [];
  const buffers: Array<{ size: number; destroyed: boolean }> = [];
  const bindGroups: GPUBindGroupDescriptor[] = [];
  const writes: Array<{ buffer: unknown; offset: number; data: ArrayBuffer }> = [];
  const stages: string[] = [];

  interface RecordedPass {
    attachment: GPURenderPassColorAttachment;
    depthAttachment: GPURenderPassDepthStencilAttachment | undefined;
    pipeline: GPURenderPipelineDescriptor | null;
    groups: Array<Array<{ binding: number; resource: unknown }>>;
    indirects: Array<{ buffer: unknown; offset: number }>;
    draws: number[];
  }
  const passes: RecordedPass[] = [];

  const device = {
    createShaderModule: () => ({}),
    createBindGroupLayout: (d: GPUBindGroupLayoutDescriptor) => {
      bgls.push(d);
      return d;
    },
    createPipelineLayout: (d: { bindGroupLayouts: GPUBindGroupLayoutDescriptor[] }) => ({ layouts: d.bindGroupLayouts }),
    createRenderPipeline: (desc: GPURenderPipelineDescriptor) => {
      const rec = {
        desc,
        bgls: (desc.layout as unknown as { layouts: GPUBindGroupLayoutDescriptor[] }).layouts ?? [],
        getBindGroupLayout: (i: number) => ((desc.layout as unknown as { layouts: GPUBindGroupLayoutDescriptor[] }).layouts ?? [])[i] ?? {},
      };
      pipelines.push(rec);
      return rec;
    },
    createBuffer: (d: GPUBufferDescriptor) => {
      const b = { size: d.size, destroyed: false, destroy() { b.destroyed = true; } };
      buffers.push(b);
      return b;
    },
    createTexture: (d: GPUTextureDescriptor) => {
      const s = d.size as { width: number; height: number };
      const rec = {
        label: d.label,
        width: s.width,
        height: s.height,
        format: d.format,
        destroyed: false,
        view: { label: `${d.label}:${s.width}x${s.height}` },
      };
      textures.push(rec);
      return { createView: () => rec.view, destroy: () => { rec.destroyed = true; } };
    },
    createBindGroup: (d: GPUBindGroupDescriptor) => {
      bindGroups.push(d);
      return { entries: [...d.entries] };
    },
    queue: {
      writeBuffer: (buffer: unknown, offset: number, data: ArrayBuffer | ArrayBufferView) => {
        const ab = data instanceof ArrayBuffer
          ? data.slice(0)
          : (data.buffer as ArrayBuffer).slice(data.byteOffset, data.byteOffset + data.byteLength);
        writes.push({ buffer, offset, data: ab });
      },
    },
  } as unknown as GPUDevice;

  const encoder = {
    beginRenderPass: (desc: GPURenderPassDescriptor) => {
      const rec: RecordedPass = {
        attachment: [...desc.colorAttachments][0]!,
        depthAttachment: desc.depthStencilAttachment,
        pipeline: null,
        groups: [],
        indirects: [],
        draws: [],
      };
      passes.push(rec);
      return {
        setPipeline(p: { desc: GPURenderPipelineDescriptor }) { rec.pipeline = p.desc; },
        setVertexBuffer() {},
        setIndexBuffer() {},
        setBindGroup(idx: number, bg: { entries: GPUBindGroupEntry[] }) { rec.groups[idx] = [...bg.entries]; },
        drawIndexedIndirect(buffer: GPUBuffer, offset: number) { rec.indirects.push({ buffer, offset }); },
        draw(n: number) { rec.draws.push(n); },
        end() {},
      };
    },
  } as unknown as GPUCommandEncoder;

  let sceneHdrView = { label: 'scene-hdr-1' };
  const poolBufs: Record<string, { label: string }> = {};
  for (const name of [
    'entity-transforms', 'visible-indices', 'indirect-args',
    'transparent-order', 'transparent-args', 'selection-mask',
    'render-meta', 'prim-params', 'tex-indices', 'tex-table',
  ]) {
    poolBufs[name] = { label: name };
  }
  const texViews: Record<string, { label: string }> = {};
  for (const name of ['tier0', 'tier1', 'tier2', 'tier3', 'ovf0', 'ovf1', 'ovf2', 'ovf3', 'ext0', 'ext1', 'ext2', 'ext3', 'ext4', 'ext5']) {
    texViews[name] = { label: name };
  }
  const samplers: Record<string, { label: string }> = {};
  for (const name of ['texSampler', 'texSamplerNearest', 'texSamplerRepeat', 'texSamplerMirror', 'texSamplerAniso', 'texSamplerRepeatAniso']) {
    samplers[name] = { label: name };
  }
  const pool = {
    getBuffer: (n: string) => poolBufs[n] ?? null,
    getTextureView: (n: string) => (n === 'scene-hdr' ? sceneHdrView : (texViews[n] ?? null)),
    getSampler: (n: string) => samplers[n] ?? null,
  } as unknown as ResourcePool;

  const pass = new OutlinePass({
    seedSource: selectionSeedSource,
    jfaSource: jfaShaderSource,
    compositeSource: outlineCompositeSource,
  });
  pass.outlineColor = [1, 0.5, 0, 1];
  pass.outlineWidth = 4;
  pass.setup(device, pool);

  const runFrame = (width: number, height: number, transparentCount = 0) => {
    passes.length = 0;
    stages.length = 0;
    const frame = {
      canvasWidth: width,
      canvasHeight: height,
      transparentCount,
      cameraViewProjection: new Float32Array(16).fill(1),
    } as unknown as FrameState;
    pass.prepare(device, frame);
    pass.execute(encoder, frame, pool, (name) => stages.push(name));
  };

  return {
    pass,
    device,
    pipelines,
    bgls,
    textures,
    buffers,
    bindGroups,
    writes,
    passes,
    stages,
    poolBufs,
    runFrame,
    setSceneView: (v: { label: string }) => { sceneHdrView = v; },
    cleanup: () => {
      pass.destroy();
      vi.unstubAllGlobals();
    },
  };
}

describe('OutlinePass', () => {

  it('declares optional RMW on scene-hdr and all primitive + transparent pool dependencies', () => {
    const pass = new OutlinePass({
    seedSource: selectionSeedSource,
    jfaSource: jfaShaderSource,
    compositeSource: outlineCompositeSource,
  });
    expect(pass.name).toBe('outline');
    expect(pass.optional).toBe(true);
    expect(pass.writes).toEqual(['scene-hdr']);
    for (const r of [
      'scene-hdr', 'visible-indices', 'entity-transforms', 'indirect-args',
      'transparent-order', 'transparent-args', 'selection-mask', 'render-meta', 'prim-params', 'tex-indices',
    ]) {
      expect(pass.reads).toContain(r);
    }
  });

  it('seed pipeline uses cullMode none (Decision A1) and no depth attachment', () => {
    const h = makeOutlineHarness();
    try {
      const seedPipe = h.pipelines[0]!;
      expect(seedPipe.desc.primitive).toEqual({ topology: 'triangle-list', cullMode: 'none' });
      expect(seedPipe.desc.depthStencil).toBeUndefined();
      expect([...(seedPipe.desc.fragment?.targets ?? [])][0]?.format).toBe(JFA_FORMAT);
      expect([...seedPipe.bgls[0].entries].find((e) => e.binding === 0)!.buffer?.minBindingSize).toBe(80);
    } finally {
      h.cleanup();
    }
  });

  it('draws all 12 opaque indirect buckets (0..220) and skips transparent draw when transparentCount == 0', () => {
    const h = makeOutlineHarness();
    try {
      h.runFrame(256, 256, 0);
      const seedPass = h.passes[0]!;
      expect(seedPass.indirects).toHaveLength(12);
      expect(seedPass.indirects.map((i) => i.offset)).toEqual([0, 20, 40, 60, 80, 100, 120, 140, 160, 180, 200, 220]);
      expect(seedPass.indirects.every((i) => i.buffer === h.poolBufs['indirect-args'])).toBe(true);
      expect(h.stages).toEqual(['seed', 'jfa', 'composite']);

      // With transparent entities, 13th draw uses transparent-args at offset 0 with transparent-order bound.
      h.runFrame(256, 256, 3);
      const seedWithTransp = h.passes[0]!;
      expect(seedWithTransp.indirects).toHaveLength(13);
      expect(seedWithTransp.indirects[12]).toEqual({ buffer: h.poolBufs['transparent-args'], offset: 0 });
    } finally {
      h.cleanup();
    }
  });

  it('adapts JFA chain length dynamically across resize and 0x0 clamp with zero graph rebuild', () => {
    expect(jfaIterationsForDimension(0)).toBe(1);
    expect(jfaIterationsForDimension(256)).toBe(8);
    expect(jfaIterationsForDimension(1920)).toBe(11);

    const h = makeOutlineHarness();
    try {
      // 0x0 clamps safely to 1x1 -> 1 JFA pass
      h.runFrame(0, 0);
      expect(h.textures.slice(0, 3).map((t) => [t.width, t.height])).toEqual([[1, 1], [1, 1], [1, 1]]);
      expect(h.passes).toHaveLength(1 + 1 + 1); // seed + 1 JFA + composite

      // Resize to 1920x1080 with outlineWidth=4 -> radius-bounded 3 JFA passes ([4, 2, 1]) instead of 11!
      h.runFrame(1920, 1080);
      expect(h.passes).toHaveLength(1 + 3 + 1);
      expect(h.textures.slice(-3).map((t) => [t.width, t.height])).toEqual([[1920, 1080], [1920, 1080], [1920, 1080]]);
    } finally {
      h.cleanup();
    }
  });

  it('composites onto scene-hdr using loadOp load and straight-alpha hardware blend', () => {
    const h = makeOutlineHarness();
    try {
      h.runFrame(64, 64);
      const comp = h.passes.at(-1)!;
      expect((comp.attachment.view as { label: string }).label).toBe('scene-hdr-1');
      expect(comp.attachment.loadOp).toBe('load');
      const target = [...comp.pipeline!.fragment!.targets][0]!;
      expect(target.format).toBe(SCENE_HDR_FORMAT);
      expect(target.blend).toEqual({
        color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
        alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
      });
    } finally {
      h.cleanup();
    }
  });

  it('caches BindGroups across steady-state frames and invalidates only on resize', () => {
    const h = makeOutlineHarness();
    try {
      h.runFrame(128, 128, 2); // 1 tierGroup + 2 seed + 3 jfa (width=4) + 1 composite = 7 bind groups
      const afterFirst = h.bindGroups.length;
      expect(afterFirst).toBe(1 + 2 + 3 + 1);

      h.runFrame(128, 128, 2);
      expect(h.bindGroups.length).toBe(afterFirst);

      // Resize grows dimensions to 256x256 -> invalidates JFA & composite, seed stays valid unless buffers grew
      h.setSceneView({ label: 'scene-hdr-2' });
      h.runFrame(256, 256, 2);
      const afterResize = h.bindGroups.length;
      expect(afterResize).toBeGreaterThan(afterFirst);

      h.runFrame(256, 256, 2);
      expect(h.bindGroups.length).toBe(afterResize);
    } finally {
      h.cleanup();
    }
  });

  it('reuses JFA scratch ArrayBuffer across steady-state prepare() calls without per-frame allocation (C1.4)', () => {
    const h = makeOutlineHarness();
    try {
      const writeSpy = vi.spyOn(h.device.queue, 'writeBuffer');
      h.runFrame(256, 256, 1);
      const firstJfa = writeSpy.mock.calls.find((c) => c[2] instanceof ArrayBuffer && c[2].byteLength === 3 * 256)?.[2];
      expect(firstJfa).toBeDefined();

      writeSpy.mockClear();
      h.runFrame(256, 256, 1);
      const secondJfa = writeSpy.mock.calls.find((c) => c[2] instanceof ArrayBuffer && c[2].byteLength === 3 * 256)?.[2];
      expect(secondJfa).toBe(firstJfa);
    } finally {
      h.cleanup();
    }
  });

  it('skips GPU passes when frame.selectedCount === 0 and computes radius-bounded JFA steps + 16-style uniform table (C4.3)', () => {
    expect(jfaStepsForRadius(4)).toEqual([4, 2, 1]);
    expect(jfaStepsForRadius(10)).toEqual([8, 4, 2, 1]);

    const h = makeOutlineHarness();
    try {
      h.pass.styles = {
        2: { color: [0, 1, 0, 0.75], width: 10 },
      };
      const emptyFrame = {
        canvasWidth: 512,
        canvasHeight: 512,
        transparentCount: 0,
        selectedCount: 0,
        cameraViewProjection: new Float32Array(16).fill(1),
      } as unknown as FrameState;
      h.pass.prepare(h.device, emptyFrame);
      h.pass.execute({
        beginRenderPass: () => { throw new Error('must skip all passes when selectedCount === 0'); },
      } as unknown as GPUCommandEncoder, emptyFrame, {
        getBuffer: () => ({}),
        getTextureView: () => ({}),
        getSampler: () => ({}),
      } as unknown as ResourcePool);

      // Now with selectedCount = 2 -> executes seed + 4 JFA (maxWidth=10 -> [8,4,2,1]) + composite
      const compWriteBefore = h.writes.length;
      h.pass.prepare(h.device, { ...emptyFrame, selectedCount: 2 } as unknown as FrameState);
      const compWrite = h.writes.slice(compWriteBefore).find((w) => w.data.byteLength === 528);
      expect(compWrite).toBeDefined();
      const f32 = new Float32Array(compWrite!.data);
      // Style 1 (default): width=4
      expect(f32[4 + 1 * 8 + 4]).toBe(4);
      // Style 2 (override): green = 1, alpha = 0.75, width = 10
      expect(f32[4 + 2 * 8 + 1]).toBeCloseTo(1, 5);
      expect(f32[4 + 2 * 8 + 3]).toBeCloseTo(0.75, 5);
      expect(f32[4 + 2 * 8 + 4]).toBe(10);
    } finally {
      h.cleanup();
    }
  });
});

describe('Outline WGSL contracts (textureLoad, zero samplers, relative texel-delta f16 JFA)', () => {
  it('selection-seed.wgsl writes exact relative texel delta (0,0,styleIndex,1) with alpha-aware quad discard (C4.3)', () => {
    expect(selectionSeedSource).toMatch(/return\s+vec4f\(0\.0,\s*0\.0,\s*f32\(in\.styleIndex\),\s*1\.0\);/);
    expect(selectionSeedSource).toMatch(/sampleSeedTexAlpha\(/);
    expect(selectionSeedSource).not.toMatch(/clipPosition\.xy\s*\/\s*viewport/);
  });

  it('jfa.wgsl uses textureLoad only, no sampler, 4 f32 JFAParams, preserves own.a inside flag, and propagates s.b styleIndex', () => {
    expect(jfaShaderSource).toMatch(/textureLoad\s*\(/);
    expect(jfaShaderSource).not.toMatch(/textureSample/);
    expect(jfaShaderSource).not.toMatch(/:\s*sampler\b/);
    expect(jfaShaderSource).toMatch(/let\s+inside\s*=\s*own\.a;/);
    expect(jfaShaderSource).toMatch(/bestValid\s*=\s*s\.b;/);
    expect(jfaShaderSource).toMatch(/candDelta\s*=\s*s\.rg\s*\+\s*vec2f\(offset\)/);
    expect(jfaShaderSource).toMatch(/return\s+vec4f\(bestDelta\.x,\s*bestDelta\.y,\s*bestValid,\s*inside\);/);
    expect(jfaShaderSource).not.toMatch(/texSize/);
  });

  it('JFAParams declares four f32 scalars matching the 16-byte uniform buffer', () => {
    const body = /struct JFAParams\s*\{([^}]*)\}/.exec(jfaShaderSource)?.[1] ?? '';
    const types = [...body.matchAll(/\w+\s*:\s*([\w<>]+)\s*,/g)].map((m) => m[1]);
    expect(types).toEqual(['f32', 'f32', 'f32', 'f32']);
  });

  it('outline-composite.wgsl uses textureLoad only, discards interior via jfa.a > 0.5, measures length(jfa.rg) in texels, no sampler, no sceneTex, and no FXAA', () => {
    expect(outlineCompositeSource).toMatch(/textureLoad\s*\(/);
    expect(outlineCompositeSource).not.toMatch(/textureSample/);
    expect(outlineCompositeSource).not.toMatch(/:\s*sampler\b/);
    expect(outlineCompositeSource).toMatch(/jfa\.a\s*>\s*0\.5/);
    expect(outlineCompositeSource).toMatch(/length\(jfa\.rg\)/);
    expect(outlineCompositeSource).not.toMatch(/\bvar\s+sceneTex\b/);
    expect(outlineCompositeSource).not.toContain('applyFXAA');
  });
});

describe('OutlinePass fallback without indirect-first-instance (C11.1)', () => {
  it('binds per-bucket visible-indices slices with aligned offsets for all 12 opaque seed draws', () => {
    const g = globalThis as Record<string, unknown>;
    g.GPUShaderStage ??= { VERTEX: 0x1, FRAGMENT: 0x2, COMPUTE: 0x4 };
    g.GPUBufferUsage ??= { VERTEX: 0x20, INDEX: 0x10, UNIFORM: 0x40, STORAGE: 0x80, COPY_DST: 0x08 };
    g.GPUTextureUsage ??= { RENDER_ATTACHMENT: 0x10, TEXTURE_BINDING: 0x04 };

    const stride = 1024;
    const visBuf = { label: 'visible-indices' } as unknown as GPUBuffer;
    const indirectBuf = { label: 'indirect-args' } as unknown as GPUBuffer;
    const seedDraws: Array<{ offset: number; binding2: GPUBufferBinding }> = [];
    let currentGroup0: GPUBindGroupEntry[] = [];

    const device = {
      createShaderModule: () => ({}),
      createBindGroupLayout: (d: GPUBindGroupLayoutDescriptor) => d,
      createPipelineLayout: () => ({}),
      createRenderPipeline: () => ({}),
      createBuffer: (d: GPUBufferDescriptor) => ({ size: d.size, destroy() {} }),
      createTexture: () => ({ createView: () => ({}), destroy() {} }),
      createBindGroup: (d: GPUBindGroupDescriptor) => ({ entries: [...d.entries] }),
      queue: { writeBuffer() {} },
    } as unknown as GPUDevice;

    const pass = new OutlinePass({
      seedSource: selectionSeedSource,
      jfaSource: jfaShaderSource,
      compositeSource: outlineCompositeSource,
      indirectFirstInstance: false,
      bucketRegionStride: stride,
    });
    const pool = {
      getBuffer: (name: string) => (name === 'visible-indices' ? visBuf : name === 'indirect-args' ? indirectBuf : {}),
      getTextureView: () => ({}),
      getSampler: () => ({}),
    } as unknown as ResourcePool;

    pass.setup(device, pool);
    const frame = {
      canvasWidth: 256,
      canvasHeight: 256,
      transparentCount: 0,
      selectedCount: 1,
      cameraViewProjection: new Float32Array(16),
    } as unknown as FrameState;
    pass.prepare(device, frame);

    let passIdx = 0;
    const encoder = {
      beginRenderPass: () => {
        const isSeed = passIdx++ === 0;
        return {
          setPipeline() {},
          setVertexBuffer() {},
          setIndexBuffer() {},
          setBindGroup(idx: number, bg: { entries: GPUBindGroupEntry[] }) {
            if (isSeed && idx === 0) currentGroup0 = [...bg.entries];
          },
          drawIndexedIndirect(buf: GPUBuffer, offset: number) {
            if (isSeed && buf === indirectBuf) {
              const b2 = currentGroup0.find((e) => e.binding === 2)?.resource as GPUBufferBinding;
              seedDraws.push({ offset, binding2: b2 });
            }
          },
          draw() {},
          end() {},
        };
      },
    } as unknown as GPUCommandEncoder;

    pass.execute(encoder, frame, pool);
    expect(seedDraws).toHaveLength(12);
    for (let bucket = 0; bucket < 12; bucket++) {
      expect(seedDraws[bucket].offset).toBe(bucket * 20);
      expect(seedDraws[bucket].binding2).toEqual({
        buffer: visBuf,
        offset: bucket * stride * 4,
        size: stride * 4,
      });
    }
    pass.destroy();
  });
});
