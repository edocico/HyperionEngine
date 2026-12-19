import { describe, it, expect } from 'vitest';
import { LightGroupsPass } from './light-groups-pass';
import { SDF_FORMAT, SDF_SEED_FORMAT } from '../formats';
import { ResourcePool } from '../resource-pool';
import type { FrameState } from '../render-pass';
import type { LightGroups } from '../light-groups';
import lightShaderSource from '../../shaders/light-accum.wgsl?raw';
import sdfShaderSource from '../../shaders/sdf-jfa.wgsl?raw';

// LightGroupsPass (design 2026-09-26) is the one graph node of the lit
// backend. Per frame it runs SET-MAJOR: for each SDF set, seed its occluders,
// flood the SDF, then accumulate every light group that uses that set into its
// own layer of the light buffer; the groups with no set last, against a
// "no occluder" SDF. One seed and one ping-pong pair serve every set, so the
// SDF memory does not grow with the number of sets.

const OCCLUDER = 'fn fs_occluder(in: VertexOutput) -> @location(0) vec4f { return vec4f(0.0); }';

type Tex = { desc: GPUTextureDescriptor; destroyed: boolean; views: View[] };
type View = { tex: Tex; d: GPUTextureViewDescriptor | undefined };

function setUp() {
  const g = globalThis as Record<string, unknown>;
  g.GPUBufferUsage ??= { COPY_DST: 0x8, INDEX: 0x10, VERTEX: 0x20, UNIFORM: 0x40, STORAGE: 0x80, INDIRECT: 0x100 };
  g.GPUShaderStage ??= { VERTEX: 0x1, FRAGMENT: 0x2, COMPUTE: 0x4 };
  g.GPUTextureUsage ??= { COPY_DST: 0x02, TEXTURE_BINDING: 0x04, RENDER_ATTACHMENT: 0x10 };

  const textures: Tex[] = [];
  const buffers: Array<{ size: number; usage: number }> = [];
  const writes: Array<{ buffer: unknown; data: ArrayBuffer }> = [];
  const device = {
    createBuffer: (d: GPUBufferDescriptor) => { const b = { size: d.size, usage: d.usage, destroy() {} }; buffers.push(b); return b; },
    createShaderModule: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createRenderPipeline: (d: GPURenderPipelineDescriptor) => ({ d }),
    createBindGroup: (d: GPUBindGroupDescriptor) => ({ entries: [...d.entries] }),
    createTexture: (desc: GPUTextureDescriptor) => {
      const t: Tex = { desc, destroyed: false, views: [] };
      textures.push(t);
      return {
        createView: (d?: GPUTextureViewDescriptor) => { const v: View = { tex: t, d }; t.views.push(v); return v; },
        destroy() { t.destroyed = true; },
      };
    },
    queue: {
      writeBuffer: (buffer: unknown, _o: number, data: ArrayBuffer | ArrayBufferView) => {
        writes.push({ buffer, data: data instanceof ArrayBuffer ? data.slice(0) : (data.buffer as ArrayBuffer).slice(data.byteOffset, data.byteOffset + data.byteLength) });
      },
      writeTexture() {},
    },
  } as unknown as GPUDevice;

  const pool = new ResourcePool();
  for (const name of ['entity-transforms', 'tex-indices', 'render-meta', 'prim-params']) {
    pool.setBuffer(name, {} as GPUBuffer);
  }
  for (const name of ['tier0', 'tier1', 'tier2', 'tier3', 'ovf0', 'ovf1', 'ovf2', 'ovf3', 'ext0', 'ext1', 'ext2', 'ext3', 'ext4', 'ext5']) {
    pool.setTextureView(name, { name } as unknown as GPUTextureView);
  }
  for (const s of ['texSampler', 'texSamplerNearest', 'texSamplerRepeat', 'texSamplerMirror', 'texSamplerAniso', 'texSamplerRepeatAniso']) {
    pool.setSampler(s, {} as GPUSampler);
  }
  pool.setBuffer('tex-table', {} as GPUBuffer);

  const pass = new LightGroupsPass({ 0: OCCLUDER }, { sdfSource: sdfShaderSource, accumSource: lightShaderSource });
  pass.setup(device, pool);

  /** Render one frame. Returns the events: one per render pass (its target) or stage name. */
  const frame = (lightGroups: LightGroups | undefined, w = 128, h = 64, withStage = false, sdfOversize = 1, bufferScale?: number) => {
    const f = { canvasWidth: w, canvasHeight: h, cameraViewProjection: new Float32Array(16), lightGroups, sdfOversize, ...(bufferScale !== undefined ? { bufferScale } : {}) } as unknown as FrameState;
    const events: Array<{ kind: 'pass'; target: View; sdf?: View; tiers?: GPUBindGroupEntry[]; indexed: number[][]; indirect: number[] } | { kind: 'stage'; name: string }> = [];
    const encoder = {
      beginRenderPass: (desc: GPURenderPassDescriptor) => {
        const ev = {
          kind: 'pass' as const, target: [...desc.colorAttachments][0]!.view as unknown as View, sdf: undefined as View | undefined,
          tiers: undefined as GPUBindGroupEntry[] | undefined,
          indexed: [] as number[][], indirect: [] as number[],
        };
        events.push(ev);
        return {
          setPipeline() {}, setVertexBuffer() {}, setIndexBuffer() {}, draw() {}, end() {},
          drawIndexed: (...args: number[]) => { ev.indexed.push(args); },
          drawIndexedIndirect: (_b: GPUBuffer, offset: number) => { ev.indirect.push(offset); },
          // Group 0 holds the SDF at binding 5; group 1 (the texture tiers) has its own binding 5, ovf0.
          setBindGroup: (i: number, bg: { entries: GPUBindGroupEntry[] }) => {
            if (i === 1) ev.tiers = bg.entries;
            if (i !== 0) return;
            const sdf = bg.entries.find((e) => e.binding === 5);
            if (sdf) ev.sdf = sdf.resource as unknown as View;
          },
        };
      },
    } as unknown as GPUCommandEncoder;
    pass.prepare(device, f);
    pass.execute(encoder, f, pool, withStage ? (name: string) => { events.push({ kind: 'stage', name }); } : undefined);
    return events;
  };
  const label = (v: View) => `${v.tex.desc.label}${v.d?.baseArrayLayer !== undefined ? `#${v.d.baseArrayLayer}` : ''}`;
  const passes = (events: ReturnType<typeof frame>) =>
    events.filter((e): e is { kind: 'pass'; target: View; sdf?: View; tiers?: GPUBindGroupEntry[]; indexed: number[][]; indirect: number[] } => e.kind === 'pass');
  /** LightAccumStage's light-list buffer: the only STORAGE buffer the node creates. */
  const listBuffer = () => buffers.filter((b) => (b.usage & GPUBufferUsage.STORAGE) !== 0).at(-1);
  return { pass, pool, textures, frame, label, passes, device, writes, listBuffer };
}

/** A frame's LightGroups; `lightOrder`: the light list's slots, in draw order. */
function groups(gs: Array<[number, number]>, sets: number[], lightOrder: number[] = [], occluders: number[] = []): LightGroups {
  return {
    groups: gs.map(([layers, sdfSet]) => ({ layers, sdfSet })),
    sdfSets: sets.map((occluderLayers) => ({ occluderLayers })),
    layerToGroup: [0, 0], multiBitReceiver: false, shadowedGlobalLight: false, untexturedSpriteLight: false, lightMasks: [], occluderMasks: [],
    lightOrder: Uint32Array.from(lightOrder), lightIds: Uint32Array.from(lightOrder),
    occluderOrder: Uint32Array.from(occluders),
    occluderRanges: [[0, occluders.length], [0, 0], [0, 0], [0, 0], [0, 0], [0, 0]],
  };
}

describe('LightGroupsPass', () => {

  it('is the lit backend\'s one node: reads the scene columns (no cull buffers), writes light-buffer, culled when unread', () => {
    const pass = new LightGroupsPass({});
    expect(pass.name).toBe('light-groups');
    expect(pass.writes).toEqual(['light-buffer']);
    expect(pass.optional).toBe(true);
    expect(pass.reads).toEqual(['entity-transforms', 'render-meta', 'tex-indices', 'prim-params']);
  });

  it('runs set-major: seed, flood, then the groups of that set; the groups without a set last', () => {
    const { frame, label, passes } = setUp();
    const lg = groups([[1, 0], [2, 1], [4, 0], [8, -1]], [5, 2]);
    const got = passes(frame(lg)).map((e) => label(e.target));
    // 128x64 canvas: a 64x32 SDF, 1 + 6 steps.
    const chain = ['light-sdf-a', 'light-sdf-b', 'light-sdf-a', 'light-sdf-b', 'light-sdf-a', 'light-sdf-b', 'light-sdf-a'];
    expect(got).toEqual([
      'light-seed', ...chain, 'light-buffer#0', 'light-buffer#2',
      'light-seed', ...chain, 'light-buffer#1',
      'light-buffer#3',
    ]);
  });

  it('accumulates each group against its set\'s final SDF, and a group without a set against "no occluder"', () => {
    const { frame, label, passes } = setUp();
    const accum = passes(frame(groups([[1, 0], [2, -1]], [1]))).filter((e) => label(e.target).startsWith('light-buffer'));
    expect(label(accum[0].sdf!)).toBe('light-sdf-a');
    expect(label(accum[1].sdf!)).toBe('light-no-occluder');
  });

  it('reuses ONE seed and ONE ping-pong pair for every set', () => {
    const { frame, textures } = setUp();
    frame(groups([[1, 0], [2, 1], [4, 2]], [1, 2, 4]));
    for (const name of ['light-seed', 'light-sdf-a', 'light-sdf-b']) {
      expect(textures.filter((t) => t.desc.label === name)).toHaveLength(1);
    }
  });

  it('the light buffer is a 2d-array, one layer per group, rendered one layer at a time', () => {
    const { frame, textures, pool, label, passes } = setUp();
    const events = frame(groups([[1, 0], [2, 0], [4, -1]], [3]));
    const buffer = textures.find((t) => t.desc.label === 'light-buffer')!;
    // C5.3: 2D-array carries color layers [0..count-1] and direction layers [count..2*count-1].
    expect((buffer.desc.size as GPUExtent3DDict).depthOrArrayLayers).toBe(6);
    expect(buffer.desc.textureBindingViewDimension).toBe('2d-array');
    for (const e of passes(events).filter((p) => label(p.target).startsWith('light-buffer'))) {
      expect(e.target.d).toMatchObject({ dimension: '2d', arrayLayerCount: 1 });
    }
    const sampled = pool.getTextureView('light-buffer') as unknown as View;
    expect(sampled.tex).toBe(buffer);
    expect(sampled.d?.dimension).toBe('2d-array');
  });

  it('without lightGroups, one group of every layer over one set of every caster, and no light (only tests come here)', () => {
    const { frame, label, passes } = setUp();
    const events = passes(frame(undefined));
    const got = events.map((e) => label(e.target));
    expect(got[0]).toBe('light-seed');
    expect(got.at(-1)).toBe('light-buffer#0');
    const accum = events.filter((e) => label(e.target).startsWith('light-buffer'));
    expect(accum).toHaveLength(1);
    // Cleared to the ambient, nothing drawn: neither a direct draw nor the
    // four indirect bucket draws of before step 7.
    expect(accum[0].indexed).toEqual([]);
    expect(accum[0].indirect).toEqual([]);
  });

  it("hands the frame's light list to every group: written once in prepare(), drawn whole into each layer", () => {
    const { frame, label, passes, writes, listBuffer } = setUp();
    const before = writes.length;
    const events = frame(groups([[1, 0], [2, -1], [4, 0]], [5], [8, 3, 6, 1]));
    const listWrites = writes.slice(before).filter((w) => w.buffer === listBuffer());
    expect(listWrites).toHaveLength(1);
    expect([...new Uint32Array(listWrites[0].data)]).toEqual([8, 3, 6, 1]);
    const accum = passes(events).filter((e) => label(e.target).startsWith('light-buffer'));
    expect(accum.map((e) => label(e.target))).toEqual(['light-buffer#0', 'light-buffer#2', 'light-buffer#1']);
    for (const e of accum) expect(e.indexed.map((a) => a.slice(0, 2)), label(e.target)).toEqual([[6, 4]]);
  });

  it("binds the pool's texture tiers as group 1 in every accumulation pass, and a tier view that changes reaches every group of the next frame", () => {
    // Round step 8: a sprite light's cookie. A tier that grows replaces its
    // view in the pool (renderer.ts registerTextureViews) and destroys the old
    // texture, so every group of the next frame must bind the new one.
    const { frame, label, passes, pool } = setUp();
    const lg = groups([[1, 0], [2, -1], [4, 0]], [5], [3]);
    const names = (tiers: GPUBindGroupEntry[] | undefined) => tiers?.map((e) => (e.resource as unknown as { name?: string; buffer?: unknown }).buffer ? 'tex-table' : (e.resource as unknown as { name?: string }).name ?? 'sampler');
    const accum = (events: ReturnType<typeof frame>) => passes(events).filter((e) => label(e.target).startsWith('light-buffer'));
    const first = accum(frame(lg));
    expect(first).toHaveLength(3);
    for (const e of first) {
      expect(names(e.tiers), label(e.target)).toEqual([
        'tier0', 'tier1', 'tier2', 'tier3', 'sampler',
        'ovf0', 'ovf1', 'ovf2', 'ovf3', 'sampler',
        'tex-table',
        'sampler', 'sampler', 'sampler', 'sampler',
        'ext0', 'ext1', 'ext2', 'ext3', 'ext4', 'ext5',
      ]);
    }
    pool.setTextureView('ovf0', { name: 'ovf0 grown' } as unknown as GPUTextureView);
    // Each frame's accumulations are counted first: a frame that records none
    // would pass its loop vacuously.
    const second = accum(frame(lg));
    expect(second).toHaveLength(3);
    for (const e of second) expect(names(e.tiers)?.[5], label(e.target)).toBe('ovf0 grown');
    // Set-less groups alone (no shadowed light), right after a growth: no set's
    // accumulation rebuilds the stage's group 1 before them in this frame.
    pool.setTextureView('ovf0', { name: 'ovf0 grown again' } as unknown as GPUTextureView);
    const third = accum(frame(groups([[1, -1], [2, -1]], [], [3])));
    expect(third).toHaveLength(2);
    for (const e of third) expect(names(e.tiers)?.[5], label(e.target)).toBe('ovf0 grown again');
  });

  it('no shadowed light: no seed and no flood at all', () => {
    const { frame, label, passes } = setUp();
    expect(passes(frame(groups([[1, -1]], []))).map((e) => label(e.target))).toEqual(['light-buffer#0']);
  });

  it('group count oscillates without reallocation: the array grows, never shrinks, views are reused', () => {
    const { frame, textures, passes } = setUp();
    const one = groups([[1, -1]], []);
    const three = groups([[1, -1], [2, -1], [4, -1]], []);
    const first = passes(frame(one))[0].target;
    frame(three);
    const afterGrow = passes(frame(one))[0].target;
    frame(three);
    const buffers = textures.filter((t) => t.desc.label === 'light-buffer');
    expect(buffers).toHaveLength(2);           // 1 layer, then 3: never back to 1
    expect(buffers[1].destroyed).toBe(false);
    expect(first.tex).toBe(buffers[0]);
    expect(passes(frame(one))[0].target).toBe(afterGrow);
  });

  it('resize recreates every texture and view, and the pool follows', () => {
    const { frame, textures, pool } = setUp();
    frame(groups([[1, 0], [2, 0]], [3]), 128, 64);
    const before = pool.getTextureView('light-buffer');
    const old = textures.slice();
    frame(groups([[1, 0], [2, 0]], [3]), 256, 64);
    for (const t of old.filter((t) => t.desc.label !== 'light-no-occluder')) expect(t.destroyed).toBe(true);
    expect(pool.getTextureView('light-buffer')).not.toBe(before);
    const seed = textures.filter((t) => t.desc.label === 'light-seed').at(-1)!;
    expect(seed.desc.size).toMatchObject({ width: 128, height: 32 });
  });

  it('names each stage for the profiler just before it runs: seed, sdf, accum per set, then accum for set-less groups', () => {
    const { frame, label } = setUp();
    const lg = groups([[1, 0], [2, 1], [4, -1]], [1, 2]);
    const events = frame(lg, 128, 64, true);
    const names = events.flatMap((e) => (e.kind === 'stage' ? [e.name] : []));
    expect(names).toEqual(['seed', 'sdf', 'accum', 'seed', 'sdf', 'accum', 'accum']);
    expect(events[0].kind).toBe('stage');

    // WHERE each stage applies: the stage in force when a pass is recorded is the one its target belongs
    // to: the seed texture is 'seed', the SDF ping-pong pair is 'sdf', the light-buffer layers are 'accum'.
    const stageOfTarget = (target: View): 'seed' | 'sdf' | 'accum' => {
      const l = label(target);
      if (l.startsWith('light-seed')) return 'seed';
      if (l.startsWith('light-sdf-')) return 'sdf';
      if (l.startsWith('light-buffer')) return 'accum';
      throw new Error(`unexpected render target ${l}`);
    };
    let inForce: string | undefined;
    const checked = { seed: 0, sdf: 0, accum: 0 };
    for (const e of events) {
      if (e.kind === 'stage') {
        inForce = e.name;
        continue;
      }
      const owner = stageOfTarget(e.target);
      expect(inForce, `the pass into ${label(e.target)}`).toBe(owner);
      checked[owner]++;
    }
    // Not vacuous: two seeds, three accumulations (one per group), and the flood in between.
    expect(checked.seed).toBe(2);
    expect(checked.accum).toBe(3);
    expect(checked.sdf).toBeGreaterThan(0);
  });

  it('decouples SDF size (1344x756, 12 JFA passes) from viewport light-buffer (960x540) at 1920x1080 sdfOversize 1.2 without recreating light-buffer', () => {
    const { frame, textures, passes, label } = setUp();
    const lg = groups([[1, 0]], [1], [0], [1]);

    frame(lg, 1920, 1080, false, 1.0);
    const lbInitial = textures.find((t) => t.desc.label === 'light-buffer')!;
    const sdfInitial = textures.filter((t) => ['light-seed', 'light-sdf-a', 'light-sdf-b'].includes(t.desc.label!));
    expect(lbInitial.desc.size).toMatchObject({ width: 960, height: 540 });
    expect(sdfInitial[0].desc.size).toMatchObject({ width: 960, height: 540 });

    const paddedEvents = passes(frame(lg, 1920, 1080, false, 1.2));
    // Padded SDF is 1344x756 (maxDim 1344 -> 1 + 11 = 12 JFA passes)
    expect(paddedEvents.filter((e) => label(e.target).startsWith('light-sdf-'))).toHaveLength(12);
    // Old SDF textures were destroyed & recreated at 1344x756; light-buffer stayed alive at 960x540!
    for (const t of sdfInitial) expect(t.destroyed).toBe(true);
    expect(lbInitial.destroyed).toBe(false);
    expect(textures.filter((t) => t.desc.label === 'light-buffer')).toHaveLength(1);
    const seedPadded = textures.filter((t) => t.desc.label === 'light-seed').at(-1)!;
    expect(seedPadded.desc.size).toMatchObject({ width: 1344, height: 756 });

    // Switching back 1.2 -> 1.0 recreates SDF targets back to 960x540, still preserving light-buffer
    frame(lg, 1920, 1080, false, 1.0);
    expect(seedPadded.destroyed).toBe(true);
    expect(lbInitial.destroyed).toBe(false);
    expect(textures.filter((t) => t.desc.label === 'light-seed').at(-1)!.desc.size).toMatchObject({ width: 960, height: 540 });
  });

  it('scales light-buffer and SDF targets according to FrameState.bufferScale (1.0 and 0.25) (R4)', () => {
    const { frame, textures } = setUp();
    const lg = groups([[1, 0]], [1], [0], [1]);

    frame(lg, 1280, 720, false, 1.0, 1.0);
    const lbFull = textures.filter((t) => t.desc.label === 'light-buffer').at(-1)!;
    const seedFull = textures.filter((t) => t.desc.label === 'light-seed').at(-1)!;
    expect(lbFull.desc.size).toMatchObject({ width: 1280, height: 720 });
    expect(seedFull.desc.size).toMatchObject({ width: 1280, height: 720 });

    frame(lg, 1280, 720, false, 1.0, 0.25);
    expect(lbFull.destroyed).toBe(true);
    expect(seedFull.destroyed).toBe(true);
    const lbQuarter = textures.filter((t) => t.desc.label === 'light-buffer').at(-1)!;
    const seedQuarter = textures.filter((t) => t.desc.label === 'light-seed').at(-1)!;
    expect(lbQuarter.desc.size).toMatchObject({ width: 320, height: 180 });
    expect(seedQuarter.desc.size).toMatchObject({ width: 320, height: 180 });
  });

  it('allocates light-seed in SDF_SEED_FORMAT (r8unorm) and SDF/no-occluder targets in SDF_FORMAT (r32uint) (R1)', () => {
    const { frame, textures } = setUp();
    frame(groups([[1, 0]], [1], [0], [1]), 128, 64);
    expect(textures.find((t) => t.desc.label === 'light-seed')!.desc.format).toBe(SDF_SEED_FORMAT);
    expect(textures.find((t) => t.desc.label === 'light-sdf-a')!.desc.format).toBe(SDF_FORMAT);
    expect(textures.find((t) => t.desc.label === 'light-sdf-b')!.desc.format).toBe(SDF_FORMAT);
    expect(textures.find((t) => t.desc.label === 'light-no-occluder')!.desc.format).toBe(SDF_FORMAT);
  });
});
