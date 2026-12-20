import { describe, it, expect, vi } from 'vitest';
import { CullPass, alignBucketRegionStride, computeWorkgroupSize, prepareShaderSource, NUM_PRIM_TYPES, DRAWABLE_PRIM_TYPES, BUCKETS_PER_TYPE, BLEND_MODES, OPAQUE_DRAW_BUCKETS, TOTAL_DRAW_BUCKETS, TRANSPARENT_BUCKET_OFFSET, extractTransparentFlag, extractHiddenFlag, extractPrimType } from './cull-pass';
import cullShaderSource from '../../shaders/cull.wgsl?raw';
import { ResourcePool } from '../resource-pool';
import type { FrameState } from '../render-pass';
import { MAX_GPU_ENTITIES } from '../../types';

describe('CullPass', () => {
  it('should implement RenderPass interface', () => {
    const pass = new CullPass();
    expect(pass.name).toBe('cull');
    expect(pass.reads).toContain('entity-bounds');
    // Culling needs only the bounding sphere. Declaring the transforms as read
    // would be harmless for ordering, but it would invite binding them again.
    expect(pass.reads).not.toContain('entity-transforms');
    expect(pass.writes).toContain('visible-indices');
    expect(pass.writes).toContain('indirect-args');
    expect(pass.optional).toBe(false);
  });

  it('should declare render-meta as a read dependency', () => {
    const pass = new CullPass();
    expect(pass.reads).toContain('render-meta');
  });

  it('should declare tex-indices as a read dependency for 2-bucket sort', () => {
    const pass = new CullPass();
    expect(pass.reads).toContain('tex-indices');
  });
});

describe('opaque/transparent split constants', () => {
  it('has 2 buckets per primitive type (tier0 vs other)', () => {
    expect(BUCKETS_PER_TYPE).toBe(2);
  });

  it('has 2 blend modes (opaque and transparent)', () => {
    expect(BLEND_MODES).toBe(2);
  });

  it('has 12 primitive types total (0..5 drawable, 6 Light2D, 7..11 vector) and 6 drawable indirect types', () => {
    expect(NUM_PRIM_TYPES).toBe(12);
    expect(DRAWABLE_PRIM_TYPES).toBe(6);
  });

  it('has 12 opaque draw buckets (6 drawable prim types x 2 buckets)', () => {
    expect(OPAQUE_DRAW_BUCKETS).toBe(12);
  });

  it('has 24 total draw buckets (12 opaque + 12 transparent)', () => {
    expect(TOTAL_DRAW_BUCKETS).toBe(24);
  });

  it('transparent bucket offset starts at 12', () => {
    expect(TRANSPARENT_BUCKET_OFFSET).toBe(12);
  });

  it('produces 480-byte indirect args buffer (24 x 5 u32 x 4 bytes)', () => {
    expect(TOTAL_DRAW_BUCKETS * 5 * 4).toBe(480);
  });
});

// ⚠️ `cull.wgsl` declares DRAWABLE_PRIM_TYPES independently of `cull-pass.ts`, and
// WebGPU cannot be exercised headless — so nothing at runtime would notice the
// two drifting apart until a draw call read past the end of the indirect
// buffer. These assertions read the shader source as text, which is the only
// check available without a browser. Check #4 of the `wgsl-validator` agent.
describe('cull.wgsl agrees with cull-pass.ts on the bucket count', () => {
  function wgslConst(name: string): number {
    const m = cullShaderSource.match(new RegExp(`const\\s+${name}\\s*:\\s*u32\\s*=\\s*(\\d+)u`));
    if (!m) throw new Error(`cull.wgsl no longer declares a literal '${name}'`);
    return Number(m[1]);
  }

  it('declares the same NUM_PRIM_TYPES and DRAWABLE_PRIM_TYPES', () => {
    expect(wgslConst('NUM_PRIM_TYPES')).toBe(NUM_PRIM_TYPES);
    expect(wgslConst('DRAWABLE_PRIM_TYPES')).toBe(DRAWABLE_PRIM_TYPES);
  });

  it('declares the same BUCKETS_PER_TYPE', () => {
    expect(wgslConst('BUCKETS_PER_TYPE')).toBe(BUCKETS_PER_TYPE);
  });

  it('sizes drawArgs and workgroup storage by const-expression, not by literal', () => {
    // Deriving them is what makes NUM_PRIM_TYPES the single number to change.
    // A literal creeping back in is the regression this guards.
    expect(cullShaderSource).toContain('array<DrawIndirectArgs, TOTAL_BUCKETS>');
    expect(cullShaderSource).toContain('array<u32, TOTAL_BUCKETS * MAX_SUBGROUPS>');
    expect(cullShaderSource).toContain('array<u32, TOTAL_BUCKETS>');
  });

  it('keeps workgroup storage inside the 16 KiB limit for MAX_SUBGROUPS=64 (widths 4..128)', () => {
    const m = cullShaderSource.match(/const\s+MAX_SUBGROUPS\s*:\s*u32\s*=\s*(\d+)u/);
    expect(m, 'MAX_SUBGROUPS literal').not.toBeNull();
    const maxSubgroups = Number(m![1]);
    expect(maxSubgroups).toBe(64);
    // Unified sg_offsets (TOTAL_DRAW_BUCKETS * MAX_SUBGROUPS u32) + wg_bases (TOTAL_DRAW_BUCKETS u32) + wg_sg_counter (1 u32)
    const bytes = (TOTAL_DRAW_BUCKETS * maxSubgroups + TOTAL_DRAW_BUCKETS + 1) * 4;
    expect(bytes).toBeLessThan(16 * 1024);
  });
});

describe('transparent flag extraction', () => {
  it('extractTransparentFlag reads bit 8 from renderMeta', () => {
    const meta = (5 << 0) | (1 << 8); // primType=5, transparent=true
    expect(extractTransparentFlag(meta)).toBe(true);
    expect(extractPrimType(meta)).toBe(5);
  });

  it('non-transparent entity has bit 8 = 0', () => {
    const meta = 3; // primType=3, transparent=false
    expect(extractTransparentFlag(meta)).toBe(false);
    expect(extractPrimType(meta)).toBe(3);
  });

  it('masks primType to 7 bits (0x7F) and excludes bit 7 hidden flag', () => {
    const meta = 4 | (1 << 7) | (1 << 8); // Gradient + Hidden + Transparent
    expect(extractPrimType(meta)).toBe(4);
    expect(extractHiddenFlag(meta)).toBe(true);
    expect(extractHiddenFlag(4 | (1 << 8))).toBe(false);
    expect(extractTransparentFlag(meta)).toBe(true);
  });

  it('transparent entities route to correct bucket offset', () => {
    // For a transparent entity with primType=2, bucket=1:
    // argSlot = TRANSPARENT_BUCKET_OFFSET + 2 * BUCKETS_PER_TYPE + 1 = 12 + 4 + 1 = 17
    const primType = 2;
    const bucket = 1;
    const argSlot = TRANSPARENT_BUCKET_OFFSET + primType * BUCKETS_PER_TYPE + bucket;
    expect(argSlot).toBe(17);
  });

  it('cull.wgsl drops Light2D (type 6) and past before bucket assignment', () => {
    expect(cullShaderSource).toContain('if ((metaVal & HIDDEN_BIT) != 0u || rawPrimType >= DRAWABLE_PRIM_TYPES)');
    expect(DRAWABLE_PRIM_TYPES * BUCKETS_PER_TYPE).toBe(OPAQUE_DRAW_BUCKETS);
    expect(TRANSPARENT_BUCKET_OFFSET + (DRAWABLE_PRIM_TYPES - 1) * BUCKETS_PER_TYPE + 1).toBe(TOTAL_DRAW_BUCKETS - 1);
  });

  it('opaque entities route to correct bucket offset', () => {
    // For an opaque entity with primType=2, bucket=1:
    // argSlot = 0 + 2 * 2 + 1 = 5
    const primType = 2;
    const bucket = 1;
    const argSlot = primType * BUCKETS_PER_TYPE + bucket;
    expect(argSlot).toBe(5);
  });
});

describe('computeWorkgroupSize', () => {
  it('returns 256 when subgroups not used', () => {
    expect(computeWorkgroupSize(false, 32)).toBe(256);
  });
  it('returns 64 for subgroupSize=8 (Intel iGPU)', () => {
    expect(computeWorkgroupSize(true, 8)).toBe(64);
  });
  it('returns 256 for subgroupSize=32 (NVIDIA/Apple)', () => {
    expect(computeWorkgroupSize(true, 32)).toBe(256);
  });
  it('returns 256 for subgroupSize=64 (AMD)', () => {
    expect(computeWorkgroupSize(true, 64)).toBe(256);
  });
});

describe('prepareShaderSource', () => {
  it('returns unchanged source when subgroups not used', () => {
    const src = 'override USE_SUBGROUPS: bool = false;';
    expect(prepareShaderSource(src, false)).toBe(src);
  });
  it('prepends enable subgroups when used', () => {
    const src = 'override USE_SUBGROUPS: bool = false;';
    const result = prepareShaderSource(src, true);
    expect(result).toBe('enable subgroups;\n' + src);
  });
});

describe('prepareShaderSource v2 (3-level)', () => {
  it('returns unchanged source for no subgroups', () => {
    const src = 'override USE_SUBGROUPS: bool = false;';
    expect(prepareShaderSource(src, false, false)).toBe(src);
  });

  it('prepends enable subgroups when subgroups used but no subgroup_id', () => {
    const src = 'override USE_SUBGROUPS: bool = false;';
    const result = prepareShaderSource(src, true, false);
    expect(result).toBe('enable subgroups;\n' + src);
  });

  it('prepends enable subgroups + requires subgroup_id when both available', () => {
    const src = 'override USE_SUBGROUPS: bool = false;';
    const result = prepareShaderSource(src, true, true);
    expect(result).toBe('enable subgroups;\nrequires subgroup_id;\n' + src);
  });

  it('ignores subgroup_id when subgroups not supported', () => {
    const src = 'fn main() {}';
    expect(prepareShaderSource(src, false, true)).toBe(src);
  });
});

// The engine ran for four phases believing `override USE_SUBGROUPS = false` was
// enough to make the subgroup branch harmless on a device without the feature.
// It is not: WGSL validates every builtin call in the module no matter what an
// override is set to, so `subgroupAdd` in the text is a hard compile error
// there — and `createRenderer` swallows it into a null renderer, so the symptom
// was a blank canvas, not a message. That covers all of Firefox and Safari.
//
// Verified against a real driver via chrome-devtools `getCompilationInfo()`
// (the method in CLAUDE.md); these tests are the cheap standing guard.
describe('prepareShaderSource strips subgroup-only code from the real shader', () => {
  const SUBGROUP_BUILTIN = /subgroup(Add|Elect|ExclusiveAdd|BroadcastFirst)\s*\(/;

  it('the shader really does call subgroup builtins — otherwise this is all moot', () => {
    expect(cullShaderSource).toMatch(SUBGROUP_BUILTIN);
  });

  it('carries both region markers, in order', () => {
    const begin = cullShaderSource.indexOf('// BEGIN-SUBGROUPS-ONLY');
    const end = cullShaderSource.indexOf('// END-SUBGROUPS-ONLY');
    expect(begin, 'BEGIN-SUBGROUPS-ONLY marker missing').toBeGreaterThan(-1);
    expect(end, 'END-SUBGROUPS-ONLY marker missing').toBeGreaterThan(begin);
  });

  it('leaves no subgroup builtin behind when the feature is absent', () => {
    const stripped = prepareShaderSource(cullShaderSource, false);
    expect(stripped).not.toMatch(SUBGROUP_BUILTIN);
    expect(stripped.length).toBeLessThan(cullShaderSource.length);
  });

  it('keeps the atomic fallback that the stripped shader has to run', () => {
    const stripped = prepareShaderSource(cullShaderSource, false);
    expect(stripped).toContain('atomicAdd(&drawArgs[argSlot].instanceCount, 1u)');
    // Braces still balance, i.e. the region was removed as a whole block.
    const open = (stripped.match(/\{/g) ?? []).length;
    const close = (stripped.match(/\}/g) ?? []).length;
    expect(open).toBe(close);
  });

  it('leaves the subgroup path active and strips subgroup_id params when useSubgroupId is false', () => {
    const enabled = prepareShaderSource(cullShaderSource, true);
    expect(enabled).toMatch(SUBGROUP_BUILTIN);
    expect(enabled.startsWith('enable subgroups;\n')).toBe(true);
    expect(enabled).toContain('wg_sg_counter');
    expect(enabled).not.toMatch(/@builtin\(subgroup_id\)/);
  });

  it('never emits the enable directive on the stripped path', () => {
    // Doing so would fail validation on exactly the devices this path targets.
    // Checked at the start of the source, not anywhere in it: the shader's own
    // header comment names the directive while explaining why it is not there.
    expect(prepareShaderSource(cullShaderSource, false).startsWith('enable ')).toBe(false);
    expect(prepareShaderSource(cullShaderSource, false, true).startsWith('enable ')).toBe(false);
    expect(prepareShaderSource(cullShaderSource, true).startsWith('enable subgroups;\n')).toBe(true);
  });

  it('specialises all 3 subgroup modes cleanly (atomic / wg_sg_counter fallback / subgroup_id builtin)', () => {
    const atomic = prepareShaderSource(cullShaderSource, false, false);
    expect(atomic).not.toMatch(/\bsubgroup_id\b/);
    expect(atomic).not.toMatch(/\bnum_subgroups\b/);
    expect(atomic).not.toContain('wg_sg_counter');
    expect(atomic).not.toMatch(/\bsubgroup(Add|Elect|ExclusiveAdd|BroadcastFirst)\s*\(/);

    const fallback = prepareShaderSource(cullShaderSource, true, false);
    expect(fallback.startsWith('enable subgroups;\n')).toBe(true);
    expect(fallback).not.toContain('requires subgroup_id;');
    expect(fallback).not.toMatch(/@builtin\(subgroup_id\)/);
    expect(fallback).not.toMatch(/@builtin\(num_subgroups\)/);
    expect(fallback).toContain('wg_sg_counter');
    expect(fallback).toContain('subgroupBroadcastFirst');

    const withBuiltin = prepareShaderSource(cullShaderSource, true, true);
    expect(withBuiltin.startsWith('enable subgroups;\nrequires subgroup_id;\n')).toBe(true);
    expect(withBuiltin).toContain('@builtin(subgroup_id)');
    expect(withBuiltin).toContain('@builtin(num_subgroups)');
    expect(withBuiltin).not.toContain('wg_sg_counter');
    expect(withBuiltin).not.toContain('subgroupBroadcastFirst');

    for (const variant of [atomic, fallback, withBuiltin]) {
      const open = (variant.match(/\{/g) ?? []).length;
      const close = (variant.match(/\}/g) ?? []).length;
      expect(open).toBe(close);
    }
  });

  it('multi-width prefix-sum compaction model handles widths 4, 8, 16, 32, 64 and arbitrary lane assignments', () => {
    const WG = 256;
    const BK = TOTAL_DRAW_BUCKETS;
    const MAX_SG = 64;

    const runModel = (subgroupSizes: number[], permute: boolean) => {
      const buckets = Array.from({ length: WG }, (_, i) => (i * 7 + 3) % BK);
      const visible = Array.from({ length: WG }, (_, i) => i % 3 !== 0);
      // Build subgroup membership covering all 256 invocations (variable widths allowed!)
      const order = Array.from({ length: WG }, (_, i) => i);
      if (permute) {
        // Scramble invocation-to-subgroup assignment (models arbitrary hardware dispatch)
        for (let i = order.length - 1; i > 0; i--) {
          const j = (i * 37 + 13) % (i + 1);
          [order[i], order[j]] = [order[j], order[i]];
        }
      }
      const subgroups: number[][] = [];
      let cursor = 0;
      let sIdx = 0;
      while (cursor < WG) {
        const w = subgroupSizes[sIdx % subgroupSizes.length];
        subgroups.push(order.slice(cursor, Math.min(WG, cursor + w)));
        cursor += w;
        sIdx++;
      }

      // Dynamic subgroup ID assignment (models wg_sg_counter + subgroupBroadcastFirst)
      const sgIdOf = new Int32Array(WG);
      subgroups.forEach((lanes, id) => {
        for (const lid of lanes) sgIdOf[lid] = id;
      });
      const numSg = subgroups.length;
      expect(numSg).toBeLessThanOrEqual(MAX_SG);

      // Phase 1: unified sg_offsets
      const sgOffsets = new Uint32Array(BK * MAX_SG);
      for (let bk = 0; bk < BK; bk++) {
        for (let id = 0; id < numSg; id++) {
          let total = 0;
          for (const lid of subgroups[id]) {
            if (visible[lid] && buckets[lid] === bk) total++;
          }
          sgOffsets[bk * MAX_SG + id] = total;
        }
      }

      // Phase 2: in-place exclusive scan per bucket
      const wgBases = new Uint32Array(BK);
      const outCounts = new Uint32Array(BK);
      for (let bk = 0; bk < BK; bk++) {
        let running = 0;
        for (let s = 0; s < numSg; s++) {
          const c = sgOffsets[bk * MAX_SG + s];
          sgOffsets[bk * MAX_SG + s] = running;
          running += c;
        }
        wgBases[bk] = 0;
        outCounts[bk] = running;
      }

      // Phase 3: scatter
      const out = Array.from({ length: BK }, () => new Array<number>());
      for (let bk = 0; bk < BK; bk++) {
        for (let id = 0; id < numSg; id++) {
          let intra = 0;
          for (const lid of subgroups[id]) {
            if (visible[lid] && buckets[lid] === bk) {
              const dst = wgBases[bk] + sgOffsets[bk * MAX_SG + id] + intra;
              out[bk][dst] = lid;
              intra++;
            }
          }
        }
      }

      // Exact set equality, zero duplicates, zero holes
      for (let bk = 0; bk < BK; bk++) {
        const expected = [];
        for (let lid = 0; lid < WG; lid++) {
          if (visible[lid] && buckets[lid] === bk) expected.push(lid);
        }
        expect(out[bk].length).toBe(outCounts[bk]);
        expect([...out[bk]].sort((a, b) => a - b)).toEqual(expected);
      }
    };

    runModel([4], false);
    runModel([8], true);
    runModel([16], true);
    runModel([32], false);
    runModel([64], false);
    runModel([32, 64], true); // AMD RDNA mixed wave32/wave64
    runModel([8, 16, 32], true); // Intel variable SIMD
  });
});

// ── Storage-buffer budget ──────────────────────────────────────────
//
// `maxStorageBuffersPerShaderStage` defaults to 8, and `requestDevice` asks for
// no higher limit. The limit is counted on the bind group LAYOUT entries, not on
// what the shader reads. Going over it does not throw: the pipeline comes back
// invalid and the GPU reports the error asynchronously. `cull.wgsl` sat at 9
// from 4ea6cb5 (temporal culling) until the dead `transforms` binding went away,
// and in that time no cull pipeline ever ran. Since b4db737 every graph rebuild
// was also rejected, because each graph contains a CullPass. These tests are the
// headless half of that check; the other half is an error scope on a real
// device, which no test can reach.
const SPEC_MIN_STORAGE_BUFFERS_PER_STAGE = 8;

/** Names of every `var<storage, ...>` the shader declares. */
function storageVarNames(wgsl: string): string[] {
  return [...wgsl.matchAll(/var<storage[^>]*>\s+(\w+)\s*:/g)].map((m) => m[1]);
}

function withoutComments(wgsl: string): string {
  return wgsl.replace(/\/\/[^\n]*/g, '');
}

/** A fake device that records what `CullPass` asks of it. */
function makeCullDevice() {
  const g = globalThis as Record<string, unknown>;
  g.GPUBufferUsage ??= { COPY_DST: 0x0008, UNIFORM: 0x0040, STORAGE: 0x0080, INDIRECT: 0x0100 };
  g.GPUShaderStage ??= { VERTEX: 0x1, FRAGMENT: 0x2, COMPUTE: 0x4 };

  const calls = {
    pipelineLayouts: [] as GPUBindGroupLayoutDescriptor[][],
    writeBuffer: [] as GPUBuffer[],
    createBindGroup: 0,
  };
  const buffer = () => ({ destroy() {} });
  const device = {
    createShaderModule: () => ({}),
    createBuffer: buffer,
    createBindGroupLayout: (desc: GPUBindGroupLayoutDescriptor) => ({ desc }),
    createPipelineLayout: (desc: { bindGroupLayouts: Array<{ desc: GPUBindGroupLayoutDescriptor }> }) => {
      calls.pipelineLayouts.push(desc.bindGroupLayouts.map((l) => l.desc));
      return {};
    },
    createComputePipeline: () => ({}),
    createBindGroup: () => { calls.createBindGroup++; return {}; },
    queue: { writeBuffer: (target: GPUBuffer) => { calls.writeBuffer.push(target); } },
  } as unknown as GPUDevice;
  return { device, calls };
}

/** Runs `CullPass.setup()` on the real shader against a recording device. */
function setUpCullPass() {
  const { device, calls } = makeCullDevice();
  const resources = { getBuffer: () => ({ destroy() {} }) } as unknown as ResourcePool;
  const pass = new CullPass(undefined, { shaderSource: cullShaderSource });
  pass.setup(device, resources);
  return { pass, device, calls };
}

/** The layouts `CullPass.setup()` hands to the device. */
function recordCullSetup(): GPUBindGroupLayoutDescriptor[][] {
  return setUpCullPass().calls.pipelineLayouts;
}

function storageEntryCount(layouts: GPUBindGroupLayoutDescriptor[]): number {
  return layouts
    .flatMap((l) => [...l.entries])
    .filter((e) => e.buffer?.type === 'storage' || e.buffer?.type === 'read-only-storage')
    .length;
}

describe('cull pipeline storage-buffer budget', () => {
  it('declares no more storage buffers than the spec guarantees per stage', () => {
    expect(storageVarNames(cullShaderSource).length).toBeLessThanOrEqual(SPEC_MIN_STORAGE_BUFFERS_PER_STAGE);
  });

  it('reads every storage buffer it declares — a dead binding still counts against the limit', () => {
    const code = withoutComments(cullShaderSource);
    const unread = storageVarNames(cullShaderSource).filter(
      (name) => (code.match(new RegExp(`\\b${name}\\b`, 'g')) ?? []).length < 2,
    );
    expect(unread).toEqual([]);
  });

  it('hands the device a pipeline layout within the same budget', () => {
    const [layouts] = recordCullSetup();
    expect(storageEntryCount(layouts)).toBeLessThanOrEqual(SPEC_MIN_STORAGE_BUFFERS_PER_STAGE);
  });

  it('gives every binding the shader declares a layout entry of the same buffer type', () => {
    // A wrong type (`read` vs `read_write`) is a pipeline validation error at
    // runtime, so the renumbering these layouts go through must keep them paired.
    const WGSL_TO_LAYOUT: Record<string, GPUBufferBindingType> = {
      'uniform': 'uniform',
      'storage, read': 'read-only-storage',
      'storage, read_write': 'storage',
    };
    const [layouts] = recordCullSetup();
    const declared = [...cullShaderSource.matchAll(/@group\((\d+)\)\s*@binding\((\d+)\)\s*var<([^>]+)>/g)]
      .map((m) => ({ group: Number(m[1]), binding: Number(m[2]), type: WGSL_TO_LAYOUT[m[3].trim()] }));
    expect(declared.length).toBeGreaterThan(0);
    for (const { group, binding, type } of declared) {
      const entry = [...(layouts[group]?.entries ?? [])].find((e) => e.binding === binding);
      expect(entry?.buffer?.type, `@group(${group}) @binding(${binding})`).toBe(type);
    }
    const layoutEntries = layouts.reduce((n, l) => n + [...l.entries].length, 0);
    expect(layoutEntries, 'layout entries with no binding in the shader').toBe(declared.length);
  });
});

// Temporal culling (4ea6cb5) let an entity visible last frame and not dirty skip
// the frustum test. It never ran on a GPU: its extra bind group pushed the
// pipeline to 9 storage buffers. Measured once it could run, the skip saved
// 0 us at 100k and 1M entities, while costing CPU uploads every frame. Its rule
// was also wrong. Camera motion never invalidated it, and dirty bits reached
// the GPU only in Mode C. Anything seen once stayed "visible" until the next
// graph rebuild. See docs/plans/2026-09-26-cull-temporal-firstinstance-brief.md.
describe('culling keeps no state across frames', () => {
  it('decides visibility from the frustum test alone', () => {
    const code = withoutComments(cullShaderSource);
    expect(code).not.toMatch(/@group\(1\)/);
    expect(code).not.toMatch(/visibility_prev|visibility_out|dirty_bits|invalidate/);
  });

  it('builds a pipeline with a single bind group', () => {
    expect(recordCullSetup()[0]).toHaveLength(1);
  });

  it('writes only the cull uniform and the indirect-args reset per frame, and builds no bind group', () => {
    const { pass, device, calls } = setUpCullPass();
    const writesAtSetup = calls.writeBuffer.length;
    const bindGroupsAtSetup = calls.createBindGroup;
    const frame = {
      entityCount: 1000,
      cameraViewProjection: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
    } as unknown as FrameState;

    pass.prepare(device, frame);
    pass.prepare(device, frame);

    expect(calls.writeBuffer.length - writesAtSetup).toBe(4);
    expect(calls.createBindGroup - bindGroupsAtSetup).toBe(0);
  });
});

describe('CullPass with an empty world', () => {
  it('dispatches nothing (0 workgroups is a WebGPU warning); the reset args already draw nothing', () => {
    const pass = new CullPass();
    Object.assign(pass as unknown as Record<string, unknown>, { pipeline: {}, bindGroup0: {} });
    const beginComputePass = vi.fn(() => ({ setPipeline() {}, setBindGroup() {}, dispatchWorkgroups: vi.fn(), end() {} }));
    const encoder = { beginComputePass } as unknown as GPUCommandEncoder;
    pass.execute(encoder, { entityCount: 0 } as FrameState, new ResourcePool());
    expect(beginComputePass).not.toHaveBeenCalled();
    pass.execute(encoder, { entityCount: 3 } as FrameState, new ResourcePool());
    expect(beginComputePass).toHaveBeenCalledTimes(1);
  });
});

describe('CullPass sizes its regions with MAX_GPU_ENTITIES', () => {
  it('writes it as maxEntitiesPerType and as the stride of every firstInstance', () => {
    const pass = new CullPass();
    const uniform = { label: 'cull-uniform' };
    const indirect = { label: 'indirect-args' };
    Object.assign(pass as unknown as Record<string, unknown>, { cullUniformBuffer: uniform, indirectBuffer: indirect });
    const writes = new Map<unknown, ArrayBuffer | Uint32Array>();
    const device = {
      queue: { writeBuffer: (target: unknown, _offset: number, data: ArrayBuffer | Uint32Array) => { writes.set(target, data); } },
    } as unknown as GPUDevice;
    const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    pass.prepare(device, { entityCount: 5, cameraViewProjection: identity } as unknown as FrameState);

    expect(new Uint32Array(writes.get(uniform) as ArrayBuffer, 96, 4)[1]).toBe(MAX_GPU_ENTITIES);
    const args = writes.get(indirect) as Uint32Array;
    for (let i = 0; i < TOTAL_DRAW_BUCKETS; i++) {
      expect(args[i * 5 + 4], `bucket ${i}`).toBe(i * MAX_GPU_ENTITIES);
    }
  });

  it('supports custom maxEntitiesPerType < MAX_GPU_ENTITIES and clamps frame.entityCount', () => {
    const pass = new CullPass(1024);
    const uniform = { label: 'cull-uniform' };
    const indirect = { label: 'indirect-args' };
    Object.assign(pass as unknown as Record<string, unknown>, { cullUniformBuffer: uniform, indirectBuffer: indirect });
    const writes = new Map<unknown, ArrayBuffer | Uint32Array>();
    const device = {
      queue: {
        writeBuffer: (target: unknown, _offset: number, data: ArrayBuffer | Uint32Array) => {
          writes.set(target, data instanceof ArrayBuffer ? data.slice(0) : data.slice());
        },
      },
    } as unknown as GPUDevice;
    const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    pass.prepare(device, { entityCount: 1500, cameraViewProjection: identity } as unknown as FrameState);

    const uints = new Uint32Array(writes.get(uniform) as ArrayBuffer, 96, 4);
    expect(uints[0]).toBe(1024);
    expect(uints[1]).toBe(1024);
    const args = writes.get(indirect) as Uint32Array;
    for (let i = 0; i < TOTAL_DRAW_BUCKETS; i++) {
      expect(args[i * 5 + 4], `bucket ${i}`).toBe(i * 1024);
    }
  });
});

describe('CullPass fallback without indirect-first-instance (C11.1)', () => {
  it('aligns bucket region stride to minStorageBufferOffsetAlignment (256 B = 64 u32 words)', () => {
    expect(alignBucketRegionStride(100_000, 256)).toBe(100_032);
    expect(alignBucketRegionStride(1024, 256)).toBe(1024);
    expect(alignBucketRegionStride(1, 256)).toBe(64);
    expect(alignBucketRegionStride(65, 512)).toBe(128);
  });

  it('sets firstInstance=0 on opaque buckets 0..11 while keeping i*regionStride on transparent buckets 12..23', () => {
    const stride = alignBucketRegionStride(100_000, 256);
    const pass = new CullPass(100_000, {
      shaderSource: cullShaderSource,
      indirectFirstInstance: false,
      storageOffsetAlignmentBytes: 256,
    });
    const uniform = { label: 'cull-uniform' };
    const indirect = { label: 'indirect-args' };
    Object.assign(pass as unknown as Record<string, unknown>, { cullUniformBuffer: uniform, indirectBuffer: indirect });
    const writes = new Map<unknown, ArrayBuffer | Uint32Array>();
    const device = {
      queue: {
        writeBuffer: (target: unknown, _offset: number, data: ArrayBuffer | Uint32Array) => {
          writes.set(target, data instanceof ArrayBuffer ? data.slice(0) : data.slice());
        },
      },
    } as unknown as GPUDevice;
    const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    pass.prepare(device, { entityCount: 150_000, cameraViewProjection: identity } as unknown as FrameState);

    const uints = new Uint32Array(writes.get(uniform) as ArrayBuffer, 96, 4);
    // Clamped to real SoA capacity (100_000), NOT padded regionStride (100_032).
    expect(uints[0]).toBe(100_000);
    // cull.wgsl region step uses aligned regionStride.
    expect(uints[1]).toBe(stride);

    const args = writes.get(indirect) as Uint32Array;
    for (let i = 0; i < OPAQUE_DRAW_BUCKETS; i++) {
      expect(args[i * 5 + 4], `opaque bucket ${i}`).toBe(0);
    }
    for (let i = OPAQUE_DRAW_BUCKETS; i < TOTAL_DRAW_BUCKETS; i++) {
      // transparent-gather.wgsl reads these offsets as storage buffer indices.
      expect(args[i * 5 + 4], `transparent bucket ${i}`).toBe(i * stride);
    }
  });
});
