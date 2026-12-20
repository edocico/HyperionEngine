import { describe, it, expect } from 'vitest';
import { RENDER_META_CASTS_SHADOW_BIT, RenderPrimitiveType } from '../../protocol.generated';
import { OccluderSeedStage, halfResolution } from './occluder-seed-stage';
import { computeSdfRect } from '../sdf-geometry';
import { ResourcePool } from '../resource-pool';
import { SDF_SEED_FORMAT } from '../formats';
import type { FrameState } from '../render-pass';
import { PRIMITIVE_LIBRARIES, composeTypeModules, composeUberModule, type PrimitiveLibrary } from '../primitive-shaders';
import { loadPrimitivePieces } from '../primitive-pieces.fixture';
import { callGraph, functionBody, reachableFrom, stripComments } from '../../shaders/wgsl-analysis';

// OccluderSeedStage rasterises the occluders of ONE SDF set into the seed
// texture (light layers, design 2026-09-26). It runs each primitive's own
// module through `fs_occluder`, so a caster shadows its real coverage. The
// set's layers ride in the camera uniform (CameraUniform.occluderLayers), one
// 256-byte slice per set, all written once per frame. Step 8c replaces
// viewport-culled indirect draws with a stage-private `'occluder-order'`
// buffer + direct instanced draw per occupied type, widened when sdfOversize > 1.

const OCCLUDER_SHADER = 'fn fs_occluder(in: VertexOutput) -> @location(0) vec4f { return vec4f(0.0); }';

function setUp(sources: Record<number, string>) {
  const g = globalThis as Record<string, unknown>;
  g.GPUBufferUsage ??= { COPY_DST: 0x8, INDEX: 0x10, VERTEX: 0x20, UNIFORM: 0x40, STORAGE: 0x80, INDIRECT: 0x100 };
  g.GPUShaderStage ??= { VERTEX: 0x1, FRAGMENT: 0x2, COMPUTE: 0x4 };

  const pipelines: GPURenderPipelineDescriptor[] = [];
  const buffers: Array<{ size: number; usage: number; destroyed: boolean }> = [];
  const bindGroups: GPUBindGroupDescriptor[] = [];
  const writes: Array<{ buffer: unknown; data: ArrayBuffer; rawData: ArrayBuffer | ArrayBufferView }> = [];
  const device = {
    createBuffer: (d: GPUBufferDescriptor) => {
      const b = { size: d.size, usage: d.usage, destroyed: false, destroy() { b.destroyed = true; } };
      buffers.push(b);
      return b;
    },
    createShaderModule: (d: GPUShaderModuleDescriptor) => ({ code: d.code }),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createRenderPipeline: (d: GPURenderPipelineDescriptor) => { pipelines.push(d); return { d }; },
    createBindGroup: (d: GPUBindGroupDescriptor) => { bindGroups.push(d); return { entries: [...d.entries] }; },
    queue: {
      writeBuffer: (buffer: unknown, _o: number, data: ArrayBuffer | ArrayBufferView, dataOffset = 0, size?: number) => {
        const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        const unit = data instanceof ArrayBuffer ? 1 : ((data as unknown as { BYTES_PER_ELEMENT?: number }).BYTES_PER_ELEMENT ?? 1);
        const start = dataOffset * unit;
        writes.push({ buffer, data: bytes.slice(start, size === undefined ? bytes.length : start + size * unit).buffer, rawData: data });
      },
    },
  } as unknown as GPUDevice;

  const pool = new ResourcePool();
  // Does NOT register visible-indices or indirect-args: OccluderSeedStage uses its own occluder-order buffer.
  for (const name of ['entity-transforms', 'tex-indices', 'render-meta', 'prim-params']) {
    pool.setBuffer(name, { name } as unknown as GPUBuffer);
  }
  for (const name of ['tier0', 'tier1', 'tier2', 'tier3', 'ovf0', 'ovf1', 'ovf2', 'ovf3', 'ext0', 'ext1', 'ext2', 'ext3', 'ext4', 'ext5']) {
    pool.setTextureView(name, { name } as unknown as GPUTextureView);
  }
  for (const s of ['texSampler', 'texSamplerNearest', 'texSamplerRepeat', 'texSamplerMirror', 'texSamplerAniso', 'texSamplerRepeatAniso']) {
    pool.setSampler(s, {} as GPUSampler);
  }
  pool.setBuffer('tex-table', { name: 'tex-table' } as unknown as GPUBuffer);

  const stage = new OccluderSeedStage(sources);
  stage.setup(device, pool);
  const frame = {
    canvasWidth: 800,
    canvasHeight: 600,
    cameraViewProjection: new Float32Array(16).fill(2),
  } as unknown as FrameState;
  const camera = () => buffers.filter((b) => (b.usage & GPUBufferUsage.UNIFORM) !== 0 && !b.destroyed).at(-1)!;
  const orderBuffer = () => buffers.filter((b) => (b.usage & GPUBufferUsage.STORAGE) !== 0 && !b.destroyed).at(-1)!;

  const encode = (s: number, target: GPUTextureView) => {
    const rec = {
      desc: null as GPURenderPassDescriptor | null,
      indexed: [] as number[][],
      indirect: [] as number[],
      group0: [] as Array<{ entries: GPUBindGroupEntry[] }>,
    };
    const encoder = {
      beginRenderPass: (desc: GPURenderPassDescriptor) => {
        rec.desc = desc;
        return {
          setPipeline() {}, setVertexBuffer() {}, setIndexBuffer() {}, end() {},
          setBindGroup: (i: number, bg: { entries: GPUBindGroupEntry[] }) => { if (i === 0) rec.group0.push(bg); },
          drawIndexed: (...args: number[]) => { rec.indexed.push(args); },
          drawIndexedIndirect: (_b: GPUBuffer, offset: number) => { rec.indirect.push(offset); },
        };
      },
    } as unknown as GPUCommandEncoder;
    stage.encode(encoder, s, target, pool);
    return rec;
  };
  return { stage, device, pipelines, buffers, bindGroups, writes, frame, camera, orderBuffer, encode };
}

const view = (name: string) => ({ name }) as unknown as GPUTextureView;
const sets = [{ occluderLayers: 0b01 }, { occluderLayers: 0b10 }];

describe('OccluderSeedStage', () => {
  it('builds one occluder pipeline per primitive with fs_occluder, OCCLUDER_PASS on, into SDF_SEED_FORMAT (r8unorm)', () => {
    const { pipelines } = setUp({ 0: OCCLUDER_SHADER, 1: 'no occluder entry', 3: OCCLUDER_SHADER });
    expect(pipelines).toHaveLength(2);
    for (const p of pipelines) {
      expect(p.vertex.constants).toEqual({ OCCLUDER_PASS: 1 });
      expect(p.fragment?.entryPoint).toBe('fs_occluder');
      expect([...(p.fragment?.targets ?? [])][0]?.format).toBe(SDF_SEED_FORMAT);
      expect(p.primitive).toEqual({ topology: 'triangle-list', cullMode: 'none' });
    }
  });

  it('writes the FULL canvas size at byte 68 at 1.0, and scales viewProjection + viewport size when padded', () => {
    const { stage, device, writes, camera } = setUp({ 0: OCCLUDER_SHADER });
    const vp = new Float32Array([0.1, 0, 0, 0, 0, 0.2, 0, 0, 0, 0, 1, 0, 0.5, -0.5, 0, 1]);
    const frame = { cameraViewProjection: vp, canvasWidth: 1600, canvasHeight: 900 } as unknown as FrameState;
    stage.prepare(device, frame, sets);
    const mine = writes.filter((w) => w.buffer === camera()).at(-1)!;
    sets.forEach((_, i) => expect([...new Float32Array(mine.data, i * 256 + 68, 2)]).toEqual([1600, 900]));

    const paddedRect = computeSdfRect(1600, 900, 1.2); // scale 1.4 both axes
    stage.prepare(device, frame, sets, new Uint32Array([4]), [[0, 1], [0, 0], [0, 0], [0, 0], [0, 0], [0, 0]], paddedRect);
    const paddedWrite = writes.filter((w) => w.buffer === camera()).at(-1)!;
    expect(new Float32Array(paddedWrite.data, 0, 1)[0]).toBeCloseTo(0.1 / paddedRect.scaleX, 6);
    expect(new Float32Array(paddedWrite.data, 5 * 4, 1)[0]).toBeCloseTo(0.2 / paddedRect.scaleY, 6);
    expect([...new Float32Array(paddedWrite.data, 68, 2)]).toEqual([1600 * paddedRect.scaleX, 900 * paddedRect.scaleY]);
  });

  it('writes one 256-byte camera slice per set, once, with its occluder layers at byte 64', () => {
    const { stage, device, frame, writes, camera } = setUp({ 0: OCCLUDER_SHADER });
    stage.prepare(device, frame, sets);
    expect(camera().size).toBe(2 * 256);
    const mine = writes.filter((w) => w.buffer === camera());
    expect(mine).toHaveLength(1);
    sets.forEach((s, i) => {
      expect(new Float32Array(mine[0].data, i * 256, 16)[0]).toBe(2);
      expect(new Uint32Array(mine[0].data, i * 256 + 64, 1)[0]).toBe(s.occluderLayers);
    });
  });

  it('encode(s) binds camera slice s (80B) and private occluder-order at binding 2', () => {
    const { stage, device, frame, encode, orderBuffer } = setUp({ 0: OCCLUDER_SHADER });
    stage.prepare(device, frame, sets, new Uint32Array([7]), [[0, 1], [0, 0], [0, 0], [0, 0], [0, 0], [0, 0]]);
    const rec = encode(1, view('seed'));
    const cameraEntry = rec.group0[0].entries.find((e) => e.binding === 0)!;
    expect(cameraEntry.resource).toMatchObject({ offset: 256, size: 80 });
    const orderEntry = rec.group0[0].entries.find((e) => e.binding === 2)!;
    expect(orderEntry.resource).toEqual({ buffer: orderBuffer() });
  });

  it('clears target even with zero occluders, and draws only occupied types via direct drawIndexed', () => {
    const { stage, device, frame, encode } = setUp({ 0: OCCLUDER_SHADER, 1: OCCLUDER_SHADER, 3: OCCLUDER_SHADER });
    const target = view('seed');

    // Empty occluder list still clears target and issues zero draw calls.
    stage.prepare(device, frame, sets, new Uint32Array(0), [[0, 0], [0, 0], [0, 0], [0, 0], [0, 0], [0, 0]]);
    const emptyRec = encode(0, target);
    const attachment = [...emptyRec.desc!.colorAttachments][0]!;
    expect(attachment.view).toBe(target);
    expect(attachment.clearValue).toEqual({ r: 0, g: 0, b: 0, a: 0 });
    expect(emptyRec.indexed).toEqual([]);
    expect(emptyRec.indirect).toEqual([]);

    // Types 0 (count 2 @ 0) and 3 (count 1 @ 2) draw; type 1 (count 0) is skipped.
    stage.prepare(device, frame, sets, new Uint32Array([10, 20, 30]), [[0, 2], [0, 0], [0, 0], [2, 1], [0, 0], [0, 0]]);
    const rec = encode(0, target);
    expect(rec.indirect).toEqual([]);
    expect(rec.indexed).toEqual([[6, 2, 0, 0, 0], [6, 1, 0, 0, 2]]);
  });

  it('reuses per-set bind groups and invalidates them when camera or occluder-order buffers grow', () => {
    const { stage, device, frame, encode } = setUp({ 0: OCCLUDER_SHADER });
    stage.prepare(device, frame, sets.slice(0, 1), new Uint32Array([1]), [[0, 1], [0, 0], [0, 0], [0, 0], [0, 0], [0, 0]]);
    const a = encode(0, view('seed')).group0[0];
    expect(encode(0, view('seed')).group0[0]).toBe(a);
    // Grow camera buffer (more sets)
    stage.prepare(device, frame, sets, new Uint32Array([1]), [[0, 1], [0, 0], [0, 0], [0, 0], [0, 0], [0, 0]]);
    const b = encode(0, view('seed')).group0[0];
    expect(b).not.toBe(a);
    // Grow order buffer (> 64 occluders)
    const many = Uint32Array.from({ length: 100 }, (_, i) => i);
    stage.prepare(device, frame, sets, many, [[0, 100], [0, 0], [0, 0], [0, 0], [0, 0], [0, 0]]);
    expect(encode(0, view('seed')).group0[0]).not.toBe(b);
  });

  it('reuses its grow-only CPU camera scratch buffer across steady-state prepare() calls (R1)', () => {
    const { stage, device, frame, writes, camera } = setUp({ 0: OCCLUDER_SHADER });
    stage.prepare(device, frame, sets);
    stage.prepare(device, frame, sets.slice(0, 1));
    const camWrites = writes.filter((w) => w.buffer === camera());
    expect(camWrites).toHaveLength(2);
    expect(camWrites[1].rawData).toBe(camWrites[0].rawData);
  });
});

describe('halfResolution', () => {
  it('is half the canvas, rounded down, at least 1x1', () => {
    expect(halfResolution(801, 600)).toEqual([400, 300]);
    expect(halfResolution(1, 1)).toEqual([1, 1]);
  });
});

// ---------------------------------------------------------------------------
// The primitive modules are composed (render/primitive-shaders.ts). What every
// module shares lives once in the prelude and is checked there
// (forward-pass.test.ts checks that each module contains it verbatim); the
// generated wrappers are checked on each per-type module; the library's
// coverage function through the call graph.
const pieces = loadPrimitivePieces();
const prelude = stripComments(pieces.prelude);
const typeModules = composeTypeModules(pieces);
const perType = PRIMITIVE_LIBRARIES.map(
  (l): [string, PrimitiveLibrary, string] => [l.name, l, stripComments(typeModules[l.type])],
);

/** A function's body; throws when the function is missing. */
function body(src: string, fn: string): string {
  const text = functionBody(src, fn);
  if (text === null) throw new Error(`fn ${fn} not found`);
  return text;
}

describe('the prelude: the occluder switch, the castsShadow bit, the occluder layers', () => {
  it('declares OCCLUDER_PASS, default false: the ForwardPass pipelines fold the check away', () => {
    expect(prelude).toMatch(/override OCCLUDER_PASS\s*:\s*bool\s*=\s*false;/);
  });

  it('agrees with protocol on the castsShadow bit of renderMeta', () => {
    const wgslBit = Number(/const CASTS_SHADOW_BIT\s*:\s*u32\s*=\s*1u << (\d+)u;/.exec(prelude)?.[1]);
    expect(1 << wgslBit).toBe(RENDER_META_CASTS_SHADOW_BIT);
    expect(wgslBit).toBe(9);
  });

  // Light layers (design 2026-09-26): an occluder shadows only the layers in
  // its mask, so a set's seed holds only its casters. The set's layers ride in
  // the camera uniform, which every module shares with ForwardPass.
  it('carries the set layers in the camera uniform; castsInto reads the mask, 0 = every layer', () => {
    expect(prelude).toMatch(/struct CameraUniform\s*\{\s*viewProjection: mat4x4f,[^}]*occluderLayers: u32,/);
    expect(prelude).toMatch(/fn castsInto\(meta1: u32, layers: u32\) -> bool/);
    const casts = body(prelude, 'castsInto');
    expect(casts).toMatch(/select\(\(meta1 >> LIGHT_MASK_SHIFT\) & LIGHT_MASK_MASK, LIGHT_MASK_MASK, \(\(meta1 >> LIGHT_MASK_SHIFT\) & LIGHT_MASK_MASK\) == 0u\)/);
    expect(casts).toContain('CASTS_SHADOW_BIT');
  });
});

// Every primitive ForwardPass draws must cast its own shape (design §6.2).
// Light2D (type 6) has no module and is not an occluder.
describe('every per-type module can cast its shape', () => {
  it('the composer yields one module per type 0-5, and none for Light2D', () => {
    expect(Object.keys(typeModules).map(Number)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(typeModules[6]).toBeUndefined();
  });

  it('OccluderSeedStage builds an occluder pipeline from every composed module, and none from the uber', () => {
    const { pipelines } = setUp(composeTypeModules(pieces));
    expect(pipelines).toHaveLength(6);
    for (const p of pipelines) {
      expect(p.vertex.constants).toEqual({ OCCLUDER_PASS: 1 });
      expect(p.fragment?.entryPoint).toBe('fs_occluder');
    }
    // The stage picks modules by the TEXT `fn fs_occluder`: a piece whose
    // comment named it would make the uber look like a caster, and its
    // pipeline fail (the lit graph rejected, lighting silently off).
    expect(setUp({ 0: composeUberModule(pieces) }).pipelines).toHaveLength(0);
  });

  it.each(perType)('%s: vs_main drops non-casters when OCCLUDER_PASS is set, then tags the type', (_name, l, src) => {
    const vs = body(src, 'vs_main');
    expect(vs).toMatch(/if \(OCCLUDER_PASS && !castsInto\(renderMeta\[entityIdx \* 2u \+ 1u\], camera\.occluderLayers\)\)\s*\{\s*return culledVertex\(\);\s*\}/);
    expect(vs).toMatch(new RegExp(`out\\.primType\\s*=\\s*${l.type}u?\\s*;`));
    expect(callGraph(src).get('vs_main')?.has(`${l.prefix}vs`)).toBe(true);
  });

  it.each(perType)('%s: fs_occluder is an entry point, and it and fs_main reach the same coverage function', (_name, l, src) => {
    expect(typeModules[l.type]).toMatch(/@fragment\s+fn fs_occluder\s*\(/);
    const graph = callGraph(src);
    expect(graph.get('fs_main')?.has(`${l.prefix}fs`)).toBe(true);
    expect(graph.get('fs_occluder')?.has(`${l.prefix}occluder`)).toBe(true);
    // One coverage function behind both, so the shadow is exactly what is drawn.
    // msdf-text uses msdf_sampleSds in msdf_fs_body (single sampleTier call site for SwiftShader)
    // and msdf_shade in msdf_occluder; both share msdf_median3.
    const shade = l.name === 'msdf-text' ? 'msdf_median3' : `${l.prefix}shade`;
    expect(reachableFrom(src, 'fs_main').has(shade)).toBe(true);
    expect(reachableFrom(src, 'fs_occluder').has(shade)).toBe(true);
  });

  it('line_occluder writes r > 0.5 constant instead of screenUV.x', () => {
    const lineBody = body(stripComments(typeModules[RenderPrimitiveType.Line]), 'line_occluder');
    expect(lineBody).not.toContain('in.screenUV');
    expect(lineBody).toContain('vec4f(1.0, 0.0, 0.0, 1.0)');
  });
});
