import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  deriveLightGroups, receiverLayer, LIT_PRIMITIVE_TYPES, SHADOWED_LIGHT_TYPES, BLEND_MIX, LIGHT2D, TEXTURE_LAYER_MASK, untexturedSpriteIds, type LightGroupsInput,
} from './light-groups';
import { packTextureIndex } from '../texture-manager';
import { persistentWarning, untexturedSpriteKeys, untexturedSpriteMessage, UNNAMED_SPRITE_LIGHT, UNTEXTURED_SPRITE_MS } from './frame-inputs';
import { PRIMITIVE_LIBRARIES, composeTypeModules, composeUberModule } from './primitive-shaders';
import { RenderPrimitiveType } from '../entity-handle';
import { RenderPrimitiveType as SchemaPrimitiveType } from '../prim-params-schema';
import { LIGHT_BLEND_IDS, RENDER_META_LIGHT_BLEND_SHIFT, NUM_PRIM_TYPES } from '../protocol.generated';
import { loadPrimitivePieces } from './primitive-pieces.fixture';
import { bindingDecls, callGraph, functionBody, reachableFrom, stripComments } from '../shaders/wgsl-analysis';
import { extractFrustumPlanes, isSphereInFrustum, orthographic } from '../camera';

// Light layers (design 2026-09-26): layers with the same lights and, where a
// shadowed light reaches them, the same casters share a light buffer. Unity
// batches sorting layers the same way (LayerUtility.CanBatchLightsInLayer),
// minus its "consecutive layers" rule, which exists only because Unity draws
// sprites per sorting-layer range. Roles of the one mask field:
//   light    — the layers it lights; 0 lights nothing
//   receiver — ONE layer, its lowest bit; 0 is layer 0
//   occluder — the layers it shadows; 0 is every layer

const LIGHT = LIGHT2D, CAST = 1 << 9, RECV = 1 << 10;
const POINT = 0, SPOT = 1, DIRECTIONAL = 2, GLOBAL = 3, SPRITE = 4;
/** Light blend modes on the wire, renderMeta bits 14-15 (LightBlendMode in components.rs). */
const ADD = 0, SUB = 1, MIX = 2;

type E = {
  kind: 'light' | 'drawable'; mask?: number; flags?: number; type?: number; shadow?: number; range?: number;
  x?: number; y?: number; z?: number; r?: number;
  /** The row's z as raw f32 bits (-0, NaN), in place of `z`. */
  zBits?: number;
  /** The external id; default: the row. */
  id?: number;
  blend?: number;
  /** The packed texture index (round step 8). The column exists only when some entity of the scene sets it. */
  tex?: number;
};

/** Every `if (cond) { block }` of a comment-blanked WGSL body, `else if` and nested ones included. */
function branches(body: string): { cond: string; block: string }[] {
  const close = (s: string, from: number, open: string, shut: string): number => {
    for (let i = from, depth = 0; i < s.length; i++) {
      if (s[i] === open) depth++;
      else if (s[i] === shut && --depth === 0) return i;
    }
    return s.length;
  };
  return [...body.matchAll(/\bif\s*\(/g)].map((m) => {
    const p0 = m.index! + m[0].length - 1;
    const p1 = close(body, p0, '(', ')');
    const b0 = body.indexOf('{', p1);
    return { cond: body.slice(p0 + 1, p1), block: body.slice(b0, close(body, b0, '{', '}') + 1) };
  });
}

/**
 * A scene in the SoA layout of GPURenderState. The view spans x, y in [-10, 10],
 * and clip z = z: a sphere of radius r is in view for z in [-r, 1 + r]. A
 * light's range defaults to light()'s 100, an entity's external id to its row.
 */
function scene(es: E[]): LightGroupsInput {
  const n = es.length;
  const renderMeta = new Uint32Array(n * 2), primParams = new Float32Array(n * 8), bounds = new Float32Array(n * 4);
  const boundsBits = new Uint32Array(bounds.buffer);
  const entityIds = new Uint32Array(n);
  const texIndices = es.some((e) => e.tex !== undefined) ? Uint32Array.from(es, (e) => e.tex ?? 0) : undefined;
  es.forEach((e, i) => {
    const mask = (e.mask ?? (e.kind === 'light' ? 0xffff : 0)) << 16;
    const lightWord = LIGHT | ((e.type ?? POINT) << 11) | ((e.blend ?? ADD) << 14);
    renderMeta[i * 2 + 1] = ((e.kind === 'light' ? lightWord : e.flags ?? 0) | mask) >>> 0;
    if (e.kind === 'light') primParams[i * 8 + 3] = e.range ?? 100;
    primParams[i * 8 + 7] = e.shadow ?? 0;
    bounds[i * 4] = e.x ?? 0;
    bounds[i * 4 + 1] = e.y ?? 0;
    if (e.zBits !== undefined) boundsBits[i * 4 + 2] = e.zBits;
    else bounds[i * 4 + 2] = e.z ?? 0;
    bounds[i * 4 + 3] = e.r ?? 1;
    entityIds[i] = e.id ?? i;
  });
  const cameraViewProjection = new Float32Array([0.1, 0, 0, 0, 0, 0.1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  return { entityCount: n, renderMeta, primParams, bounds, cameraViewProjection, entityIds, ...(texIndices ? { texIndices } : {}) };
}

const light = (mask?: number, shadow = 0, extra: Partial<E> = {}): E => ({ kind: 'light', mask, shadow, ...extra });
const drawable = (flags: number, mask = 0, extra: Partial<E> = {}): E => ({ kind: 'drawable', flags, mask, ...extra });

describe('deriveLightGroups', () => {
  it('default scene: one group, one SDF set — exactly today', () => {
    const g = deriveLightGroups(scene([light(undefined, 1), drawable(CAST | RECV)]));
    expect(g.groups).toEqual([{ layers: 1, sdfSet: 0 }]);
    expect(g.sdfSets).toEqual([{ occluderLayers: 1 }]);
    expect(g.layerToGroup).toEqual([0, 0]);
    expect(g.shadowedGlobalLight).toBe(false);
  });

  it('no shadowed light: no SDF set at all', () => {
    const g = deriveLightGroups(scene([light(undefined, 0), drawable(CAST | RECV)]));
    expect(g.groups).toEqual([{ layers: 1, sdfSet: -1 }]);
    expect(g.sdfSets).toEqual([]);
  });

  it('a light on layer 1 splits layers 0 and 1', () => {
    const g = deriveLightGroups(scene([light(0b01), light(0b10), drawable(RECV, 0b01), drawable(RECV, 0b10)]));
    expect(g.groups).toEqual([{ layers: 0b01, sdfSet: -1 }, { layers: 0b10, sdfSet: -1 }]);
    expect(g.layerToGroup[0]).toBe(0 | (1 << 4));
  });

  it('same lights, different casters: two groups, two SDF sets', () => {
    const g = deriveLightGroups(scene([
      light(0xffff, 1), drawable(RECV, 0b01), drawable(RECV, 0b10), drawable(CAST, 0b01), drawable(CAST, 0b10),
    ]));
    expect(g.groups).toEqual([{ layers: 0b01, sdfSet: 0 }, { layers: 0b10, sdfSet: 1 }]);
    expect(g.sdfSets).toEqual([{ occluderLayers: 0b01 }, { occluderLayers: 0b10 }]);
  });

  it('same lights and casters on two layers: one group', () => {
    const g = deriveLightGroups(scene([light(0xffff, 1), drawable(RECV, 0b01), drawable(RECV, 0b10), drawable(CAST, 0)]));
    expect(g.groups).toEqual([{ layers: 0b11, sdfSet: 0 }]);
    expect(g.sdfSets).toEqual([{ occluderLayers: 0b11 }]);
  });

  it('a shadowed layer that no caster shadows needs no SDF: an empty flood would change nothing', () => {
    // Found on the GPU: layer 1 got a set of its own with an empty seed, a
    // whole ~1.8 ms flood for nothing. Marching "no occluder" gives the same.
    const g = deriveLightGroups(scene([light(0xffff, 1), drawable(RECV, 0b01), drawable(RECV, 0b10), drawable(CAST, 0b01)]));
    expect(g.groups).toEqual([{ layers: 0b01, sdfSet: 0 }, { layers: 0b10, sdfSet: -1 }]);
    expect(g.sdfSets).toEqual([{ occluderLayers: 0b01 }]);
    const none = deriveLightGroups(scene([light(0xffff, 1), drawable(RECV)]));
    expect(none.groups).toEqual([{ layers: 1, sdfSet: -1 }]);
  });

  it('casters do not split layers that no shadowed light reaches', () => {
    const g = deriveLightGroups(scene([
      light(0xffff, 0), drawable(RECV, 0b01), drawable(RECV, 0b10), drawable(CAST, 0b01), drawable(CAST, 0b10),
    ]));
    expect(g.groups).toEqual([{ layers: 0b11, sdfSet: -1 }]);
  });

  it('mask 0 per role: an occluder shadows every layer, an explicit light mask 0 lights nothing', () => {
    const g = deriveLightGroups(scene([light(0, 1), drawable(CAST, 0), drawable(RECV, 0)]));
    expect(g.occluderMasks).toEqual([0xffff]);
    expect(g.lightMasks).toEqual([0]);
    // No light reaches layer 0, so no shadowed light either: no SDF.
    expect(g.groups).toEqual([{ layers: 1, sdfSet: -1 }]);
  });

  it('a receiver belongs to its lowest bit, and a multi-bit mask is flagged', () => {
    const one = deriveLightGroups(scene([light(0xffff), drawable(RECV, 0b100)]));
    expect(one.groups).toEqual([{ layers: 0b100, sdfSet: -1 }]);
    expect(one.multiBitReceiver).toBe(false);
    const multi = deriveLightGroups(scene([light(0xffff), drawable(RECV, 0b110)]));
    expect(multi.groups).toEqual([{ layers: 0b010, sdfSet: -1 }]);
    expect(multi.multiBitReceiver).toBe(true);
  });

  it('frustum: a light out of view does not split groups; a global light always counts', () => {
    const base = [light(0xffff), drawable(RECV, 0b01), drawable(RECV, 0b10)];
    const far = deriveLightGroups(scene([...base, light(0b10, 0, { x: 100, r: 5 })]));
    expect(far.groups).toHaveLength(1);
    const global = deriveLightGroups(scene([...base, light(0b10, 0, { x: 100, r: 3.4e38, type: GLOBAL })]));
    expect(global.groups).toHaveLength(2);
  });

  it('frustum is conservative at the edge: the CPU keeps every light the GPU could draw', () => {
    const base = [light(0xffff), drawable(RECV, 0b01), drawable(RECV, 0b10)];
    // The view ends at x = 10: a sphere of radius 5 touches it up to x = 15.
    expect(deriveLightGroups(scene([...base, light(0b10, 0, { x: 15.02, r: 5 })])).groups).toHaveLength(2);
    expect(deriveLightGroups(scene([...base, light(0b10, 0, { x: 15.2, r: 5 })])).groups).toHaveLength(1);
  });

  it('occluders out of view do not create SDF sets', () => {
    const g = deriveLightGroups(scene([
      light(0xffff, 1), drawable(RECV, 0b01), drawable(RECV, 0b10), drawable(CAST, 0), drawable(CAST, 0b10, { x: 100 }),
    ]));
    expect(g.sdfSets).toHaveLength(1);
    expect(g.groups).toEqual([{ layers: 0b11, sdfSet: 0 }]);
  });

  it('receivers out of view occupy no layer: an off-screen layer costs no group and no SDF flood', () => {
    // Review 2026-09-26: with the layer-1 receiver off screen, the layer-0-only
    // caster still split layer 1 into a set of its own — a whole flood (~1.8 ms)
    // for pixels nobody samples.
    const onScreen = [light(0xffff, 1), drawable(RECV, 0b01), drawable(CAST, 0), drawable(CAST, 0b01)];
    const g = deriveLightGroups(scene([...onScreen, drawable(RECV, 0b10, { x: 100 })]));
    expect(g.groups).toEqual([{ layers: 0b01, sdfSet: 0 }]);
    expect(g.sdfSets).toEqual([{ occluderLayers: 0b01 }]);
    // Conservative at the edge, like lights: a receiver the GPU could draw keeps its layer.
    const edge = deriveLightGroups(scene([...onScreen, drawable(RECV, 0b10, { x: 15.02, r: 5 })]));
    expect(edge.groups).toHaveLength(2);
    expect(edge.layerToGroup[0]).toBe(0 | (1 << 4));
  });

  it('a multi-bit receiver is flagged even out of view', () => {
    expect(deriveLightGroups(scene([light(0xffff), drawable(RECV, 0b110, { x: 100 })])).multiBitReceiver).toBe(true);
  });

  it('a transparent caster or light counts like an opaque one: the stages draw both blend modes', () => {
    const TRANSPARENT = 1 << 8;
    const g = deriveLightGroups(scene([
      light(0xffff, 1), drawable(RECV, 0b01), drawable(RECV, 0b10), drawable(CAST | TRANSPARENT, 0b01),
    ]));
    expect(g.groups).toEqual([{ layers: 0b01, sdfSet: 0 }, { layers: 0b10, sdfSet: -1 }]);
  });

  it('a receiver on any C5.3 lit-capable primitive occupies a layer', () => {
    const LINE = 1, GRADIENT = 4;
    const g = deriveLightGroups(scene([light(0xffff), light(0b10), drawable(RECV, 0b01), drawable(RECV | LINE, 0b110)]));
    expect(g.groups).toEqual([{ layers: 0b01, sdfSet: -1 }, { layers: 0b10, sdfSet: -1 }]);
    expect(g.multiBitReceiver).toBe(true);
    const lit = deriveLightGroups(scene([light(0xffff), light(0b10), drawable(RECV, 0b01), drawable(RECV | GRADIENT, 0b10)]));
    expect(lit.groups).toHaveLength(2);
  });

  it('LIT_PRIMITIVE_TYPES come from PRIMITIVE_LIBRARIES: all 6 core primitives are lit in C5.3', () => {
    expect([...LIT_PRIMITIVE_TYPES]).toEqual(PRIMITIVE_LIBRARIES.filter((l) => l.lit).map((l) => l.type));
    expect([...LIT_PRIMITIVE_TYPES]).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('LIT_PRIMITIVE_TYPES are exactly the types whose composed fs_main reaches the light buffer', () => {
    // Every composed module DECLARES group 2 (the prelude does): what makes a
    // type lit is that its fs_main reaches it. Names from the prelude's own
    // group-2 declarations, plus the helper that reads the group table.
    const pieces = loadPrimitivePieces();
    const prelude = stripComments(pieces.prelude);
    const light = [...bindingDecls(prelude).filter((b) => b.group === 2).map((b) => b.name), 'lightGroupOf'];
    expect(light).toHaveLength(4);
    const reaches = (src: string, entry: string): boolean => {
      const reached = reachableFrom(src, entry);
      return light.some((name) => reached.has(name));
    };
    const modules = composeTypeModules(pieces);
    expect(PRIMITIVE_LIBRARIES.filter((l) => reaches(stripComments(modules[l.type]), 'fs_main')).map((l) => l.type))
      .toEqual([...LIT_PRIMITIVE_TYPES]);
    // The uber draws every type through its <prefix>_fs: the same rule per case.
    const uber = stripComments(composeUberModule(pieces));
    expect(PRIMITIVE_LIBRARIES.filter((l) => reaches(uber, `${l.prefix}fs`)).map((l) => l.type))
      .toEqual([...LIT_PRIMITIVE_TYPES]);
  });

  it('shader-registry.ts registers each library piece under its own type, and composes in place', () => {
    const registry = readFileSync(new URL('./shader-registry.ts', import.meta.url), 'utf8');
    const files = new Map<string, string>();
    for (const m of registry.matchAll(/import (\w+) from '\.\.\/shaders\/primitives\/([\w-]+)\.wgsl\?raw'/g)) files.set(m[1], m[2]);
    const block = /const primitivePieces: PrimitivePieces = \{\s*prelude: (\w+),\s*libraries: \{([^}]*)\}/.exec(registry);
    expect(block, 'the primitivePieces literal in shader-registry.ts').not.toBeNull();
    expect(files.get(block![1])).toBe('prelude');
    const registered = [...block![2].matchAll(/(\d+):\s*(\w+)/g)].map((m) => [Number(m[1]), files.get(m[2])] as const);
    expect(registered).toEqual(PRIMITIVE_LIBRARIES.map((l) => [l.type, l.name] as const));
    // In place, never reassigned: LightGroupsPass and the probes hold the object.
    expect(registry).toMatch(/Object\.assign\(this\.primitiveSources, composeTypeModules\(this\.primitivePieces\)\)/);
    expect(registry).toMatch(/this\.uberSource = composeUberModule\(this\.primitivePieces\)/);
    expect(registry).not.toMatch(/this\.primitiveSources\s*=(?!=)/);
  });

  it('classifies primitive types exactly: only LIGHT2D (6) is grouped as a light; 7..11 are drawable vector primitives', () => {
    const cull = readFileSync(new URL('../shaders/cull.wgsl', import.meta.url), 'utf8');
    expect(cull).toMatch(/rawPrimType >= DRAWABLE_PRIM_TYPES/);
    const ROUNDED_RECT = LIGHT2D + 1;
    const g = deriveLightGroups(scene([light(0xffff, 1), drawable(RECV, 0b01), drawable(RECV, 0b10), drawable(ROUNDED_RECT | CAST, 0b10)]));
    expect(g.lightMasks).toEqual([0xffff]);
    expect(g.occluderMasks).toEqual([0b10]);
    expect(g.groups).toHaveLength(2);
  });

  it('a light on an unoccupied layer changes nothing', () => {
    const g = deriveLightGroups(scene([light(0xffff, 1), light(0b1000), drawable(CAST | RECV)]));
    expect(g.groups).toEqual([{ layers: 1, sdfSet: 0 }]);
    expect(g.lightMasks).toContain(0b1000);
  });

  it('zero receivers: one fictitious group, so the light buffer stays valid', () => {
    const g = deriveLightGroups(scene([light(0xffff, 1), drawable(CAST)]));
    expect(g.groups).toEqual([{ layers: 1, sdfSet: -1 }]);
    expect(g.sdfSets).toEqual([]);
    expect(deriveLightGroups(scene([])).groups).toEqual([{ layers: 1, sdfSet: -1 }]);
  });

  it('16 layers, 16 groups, 16 sets: every nibble of the table used', () => {
    const es: E[] = [];
    for (let b = 0; b < 16; b++) es.push(drawable(CAST | RECV, 1 << b), light(1 << b, 1));
    const g = deriveLightGroups(scene(es));
    expect(g.groups).toHaveLength(16);
    expect(g.sdfSets).toHaveLength(16);
    expect(g.layerToGroup).toEqual([0x76543210, 0xfedcba98]);
  });

  it('receiverLayer: the lowest set bit, 0 for mask 0', () => {
    expect(receiverLayer(0)).toBe(0);
    expect(receiverLayer(0b1000)).toBe(3);
    expect(receiverLayer(0b1010)).toBe(1);
    expect(receiverLayer(0x8000)).toBe(15);
  });

  it('a shadowed directional light gets an SDF set like a point, wherever its transform is', () => {
    const sun = (shadow: number) => light(0xffff, shadow, { type: DIRECTIONAL, x: 100, r: 3.4e38 });
    const on = deriveLightGroups(scene([sun(1), drawable(CAST | RECV)]));
    expect(on.groups).toEqual([{ layers: 1, sdfSet: 0 }]);
    expect(on.sdfSets).toEqual([{ occluderLayers: 1 }]);
    expect(deriveLightGroups(scene([sun(0), drawable(CAST | RECV)])).groups).toEqual([{ layers: 1, sdfSet: -1 }]);
  });

  it('a shadowed light that reads no SDF (range <= 0) gets no SDF set, and its shadow splits no group: nothing would read the flood', () => {
    // Review wf_cf354af4-c53 [5]: such a sun cost a seed and a full flood
    // (~1.8 ms at 1080p) every frame for an image identical to shadow 0.
    // Round step 8: point and spot lights too (step 6 fixed the sun only);
    // sprite lights: the tests of round step 8 below. Rust gives a point or
    // spot light of range <= 0 the radius 0: listed while its centre is in view.
    const shapes: Array<[string, Partial<E>]> = [
      ['directional', { type: DIRECTIONAL, x: 100, r: 3.4e38 }], ['point', { type: POINT, r: 0 }], ['spot', { type: SPOT, r: 0 }],
    ];
    for (const [name, shape] of shapes) {
      for (const range of [0, -5]) {
        const g = deriveLightGroups(scene([light(0xffff, 1, { ...shape, range }), drawable(CAST | RECV)]));
        expect(g.sdfSets, `${name}, range ${range}`).toEqual([]);
        expect(g.groups, `${name}, range ${range}`).toEqual([{ layers: 1, sdfSet: -1 }]);
        expect([...g.lightOrder], `${name}, range ${range}: still listed`).toEqual([0]);
      }
      expect(deriveLightGroups(scene([light(0xffff, 1, { ...shape, range: 0.5 }), drawable(CAST | RECV)])).sdfSets, name).toEqual([{ occluderLayers: 1 }]);
    }
    // Nor does it split a group: layer 1, which no caster shadows, joins layer 0.
    const merged = deriveLightGroups(scene([
      light(0xffff, 1, { range: 0, r: 0 }), light(0xffff), drawable(RECV, 0b01), drawable(RECV, 0b10), drawable(CAST, 0b01),
    ]));
    expect(merged.groups).toEqual([{ layers: 0b11, sdfSet: -1 }]);
    // Why the shader reads no SDF for them. A sun: the range is clamped at 0,
    // so the ray's length is 0, and sunShadow returns before its first read.
    const wgsl = stripComments(readFileSync(new URL('../shaders/light-accum.wgsl', import.meta.url), 'utf8'));
    expect(functionBody(wgsl, 'directionalRay')).toMatch(/min\(\s*max\(\s*primParams\[e \* 8u \+ 3u\]\s*,\s*0\.0\s*\)/);
    expect(functionBody(wgsl, 'sunShadow')).toMatch(/if\s*\(\s*travel\s*<\s*1\.0\s*\)\s*\{\s*return\s+1\.0\s*;/);
    // A point or spot light: fs_main discards every pixel at d >= range
    // (all of them, d >= 0 >= range) before its march.
    const fs = functionBody(wgsl, 'fs_main')!;
    const cut = fs.search(/let d = distance\(in\.world, center\);\s*if \(d >= range\) \{\s*discard;\s*\}/);
    expect(cut, 'the range discard of a point or spot light').toBeGreaterThan(-1);
    expect(cut).toBeLessThan(fs.search(/\bpointShadow\(/));
  });

  it('a sun shadows only the layers in its mask', () => {
    const g = deriveLightGroups(scene([
      light(0b10, 1, { type: DIRECTIONAL, r: 3.4e38 }), light(0b01), drawable(RECV, 0b01), drawable(RECV, 0b10), drawable(CAST, 0),
    ]));
    expect(g.groups).toEqual([{ layers: 0b01, sdfSet: -1 }, { layers: 0b10, sdfSet: 0 }]);
  });

  it('counts as shadowed exactly the light types light-accum.wgsl marches (shadowedLightType ↔ SHADOWED_LIGHT_TYPES)', () => {
    // The shader gate and this one must change together: a type the shader
    // shadows but the grouping does not count gets no SDF set and never
    // shadows; the other way round, a flood nobody reads (~1.8 ms).
    const wgsl = stripComments(readFileSync(new URL('../shaders/light-accum.wgsl', import.meta.url), 'utf8'));
    const ids = new Map([...wgsl.matchAll(/const\s+([A-Z_]+)\s*:\s*u32\s*=\s*(\d+)u\s*;/g)].map((m) => [m[1], Number(m[2])]));
    expect(ids.get('LIGHT_TYPE_SHIFT')).toBe(11);
    const gate = functionBody(wgsl, 'shadowedLightType');
    expect(gate, 'fn shadowedLightType in light-accum.wgsl').not.toBeNull();
    const types = [...gate!.matchAll(/kind\s*==\s*([A-Z_]+)/g)].map((m) => ids.get(m[1]));
    expect(types.every((t) => t !== undefined)).toBe(true);
    expect([...types].sort()).toEqual([...SHADOWED_LIGHT_TYPES].sort());
    expect(types).not.toContain(ids.get('GLOBAL'));
    // Each gated type reaches a march in fs_main. A type both lists count but
    // no branch marches (a type added to the gates without its march branch)
    // floods an SDF set nothing reads, and never shadows.
    const main = functionBody(wgsl, 'fs_main')!;
    const marched = new Set<number | undefined>();
    for (const { cond, block } of branches(main)) {
      if (!/\b(?:pointShadow|sunShadow)\(/.test(block)) continue;
      for (const m of cond.matchAll(/kind\s*==\s*([A-Z_]+)/g)) marched.add(ids.get(m[1]));
    }
    expect([...marched].sort()).toEqual([...types].sort());
    // …and no other march: one call of each, from fs_main only.
    expect(main.match(/\b(?:pointShadow|sunShadow)\(/g)).toHaveLength(2);
    for (const [fn, callees] of callGraph(wgsl)) {
      if (fn !== 'fs_main') expect(callees.has('pointShadow') || callees.has('sunShadow'), `${fn} calls a march`).toBe(false);
    }
    // One road to a shadow: slot 7 read once, through the gate.
    expect(wgsl.match(/primParams\[p \+ 7u\]/g)).toHaveLength(1);
    expect(wgsl).toMatch(/select\(0\.0, clamp\(primParams\[p \+ 7u\], 0\.0, 1\.0\), shadowedLightType\(kind\)\)/);
    // And in behaviour, over all eight wire values of the type field.
    for (let t = 0; t < 8; t++) {
      const g = deriveLightGroups(scene([light(0xffff, 1, { type: t, r: 3.4e38 }), drawable(CAST | RECV)]));
      expect(g.sdfSets.length, `light type ${t}`).toBe(types.includes(t) ? 1 : 0);
    }
  });

  // Round step 8. COOKIE: where a PNG cookie lands on a BC/ASTC device.
  const COOKIE = packTextureIndex(0, 1, true);
  const sprite = (shadow: number, extra: Partial<E> = {}): E => light(0xffff, shadow, { type: SPRITE, tex: COOKIE, ...extra });

  it('a shadowed sprite light with a texture gets an SDF set like a point light (round step 8)', () => {
    const on = deriveLightGroups(scene([sprite(1), drawable(CAST | RECV)]));
    expect(on.groups).toEqual([{ layers: 1, sdfSet: 0 }]);
    expect(on.sdfSets).toEqual([{ occluderLayers: 1 }]);
    expect(deriveLightGroups(scene([sprite(0), drawable(CAST | RECV)])).sdfSets).toEqual([]);
    expect(deriveLightGroups(scene([drawable(CAST | RECV), sprite(1)])).sdfSets, 'a sprite light in slot 1: its own index').toEqual([{ occluderLayers: 1 }]);
  });

  it('a shadowed sprite light that draws nothing gets no SDF set: a range of 0 or less, or no texture (layer 0)', () => {
    // 0x7ff80000: bits nobody decodes; then reserved layers 0 of two arrays.
    for (const extra of [{ range: 0 }, { range: -5 }, { tex: 0 }, { tex: 0x7ff80000 }, { tex: packTextureIndex(0, 0, true) }, { tex: packTextureIndex(1, 0) }]) {
      const g = deriveLightGroups(scene([sprite(1, extra), drawable(CAST | RECV)]));
      expect(g.sdfSets, JSON.stringify(extra)).toEqual([]);
      expect(g.groups).toEqual([{ layers: 1, sdfSet: -1 }]);
      expect([...g.lightOrder], 'still listed: vs_main drops it').toEqual([0]);
    }
    expect(deriveLightGroups(scene([sprite(1, { range: 0.5 }), drawable(CAST | RECV)])).sdfSets).toEqual([{ occluderLayers: 1 }]);
    // Why nothing reads it: vs_main drops such a light before its square.
    const wgsl = stripComments(readFileSync(new URL('../shaders/light-accum.wgsl', import.meta.url), 'utf8'));
    expect(functionBody(wgsl, 'vs_main')).toMatch(/if\s*\(\s*layer == 0u\s*\|\|\s*!\(\s*range > 0\.0\s*\)\s*\)/);
  });

  it('without a usable tex-indices column every sprite light counts as textured: all or nothing, never read past it', () => {
    const s = scene([sprite(1, { tex: 0 }), drawable(CAST | RECV)]);
    expect(deriveLightGroups(s).sdfSets).toEqual([]);
    for (const texIndices of [undefined, new Uint32Array(0), s.texIndices!.slice(0, 1)]) {
      expect(deriveLightGroups({ ...s, texIndices }).sdfSets, `${texIndices?.length ?? 'no'} indices`).toEqual([{ occluderLayers: 1 }]);
    }
  });

  it("TEXTURE_LAYER_MASK is the layer field light-accum.wgsl decodes and drops at 0: bits 0-15, whatever the tier and the overflow bit", () => {
    expect(TEXTURE_LAYER_MASK).toBe(packTextureIndex(0, 0xffff) >>> 0);
    const vs = functionBody(stripComments(readFileSync(new URL('../shaders/light-accum.wgsl', import.meta.url), 'utf8')), 'vs_main');
    expect(vs).toMatch(/let layer = packed & TEX_LAYER_MASK;/);
    expect(vs).toMatch(/if \(layer == 0u \|\|/);
    for (const tier of [0, 1, 7]) {
      for (const layer of [0, 1, 0xffff]) {
        for (const overflow of [false, true]) {
          const untextured = (packTextureIndex(tier, layer, overflow) & TEXTURE_LAYER_MASK) === 0;
          expect(untextured, `tier ${tier}, layer ${layer}, overflow ${overflow}`).toBe(layer === 0);
        }
      }
    }
  });

  it('a global light never shadows: its shadowIntensity makes no SDF set and raises shadowedGlobalLight', () => {
    const glob = (shadow: number) => light(0xffff, shadow, { type: GLOBAL, r: 3.4e38 });
    const g = deriveLightGroups(scene([glob(1), drawable(CAST | RECV)]));
    expect(g.groups).toEqual([{ layers: 1, sdfSet: -1 }]);
    expect(g.sdfSets).toEqual([]);
    expect(g.shadowedGlobalLight).toBe(true);
    expect(deriveLightGroups(scene([glob(0), drawable(CAST | RECV)])).shadowedGlobalLight).toBe(false);
    const withPoint = deriveLightGroups(scene([glob(1), light(0xffff, 1), drawable(CAST | RECV)]));
    expect(withPoint.groups).toEqual([{ layers: 1, sdfSet: 0 }]);
    expect(withPoint.shadowedGlobalLight).toBe(true);
  });

  /** renderer.ts's one-time dev warning for `flag`, pinned on the text: a guard declared once, before render(). Returns the message. */
  function warnsOnce(flag: string, guard: string): string {
    const renderer = readFileSync(new URL('../renderer.ts', import.meta.url), 'utf8');
    const declaration = `let ${guard} = false;`;
    expect(renderer.split(declaration), `${guard} declared once`).toHaveLength(2);
    expect(renderer.indexOf(declaration), `${guard} declared before render()`).toBeLessThan(renderer.indexOf('render(state: GPURenderState'));
    const block = renderer.slice(renderer.indexOf('frameState.lightGroups = deriveLightGroups(frameState);'));
    const branch = new RegExp(`if \\(dev && frameState\\.lightGroups\\.${flag} && !${guard}\\) \\{\\s*${guard} = true;\\s*console\\.warn\\("([^"]*)"\\);`).exec(block);
    expect(branch, `the ${flag} warning`).not.toBeNull();
    return branch![1];
  }

  it('renderer.ts warns once, in dev builds, about a shadowed global light', () => {
    expect(warnsOnce('shadowedGlobalLight', 'warnedShadowedGlobalLight')).toMatch(/^\[Hyperion\] A global light has shadowIntensity > 0/);
  });

  it('renderer.ts warns once, in dev builds, about a sprite light that stays without a texture for UNTEXTURED_SPRITE_MS of lit time with no texture load in flight, each light timed on its own, naming them (round step 8)', () => {
    const renderer = readFileSync(new URL('../renderer.ts', import.meta.url), 'utf8');
    const declaration = 'const untexturedSpriteWarning = persistentWarning(UNTEXTURED_SPRITE_MS);';
    expect(renderer.split(declaration), 'declared once').toHaveLength(2);
    expect(renderer.indexOf(declaration), 'declared before render()').toBeLessThan(renderer.indexOf('render(state: GPURenderState'));
    const lit = renderer.slice(renderer.indexOf('frameState.lightGroups = deriveLightGroups(frameState);'), renderer.indexOf('// Dev readback (engine.debug.readTransparentSort'));
    // The keys, the tracker and the message: frame-inputs.test.ts, and renderer.ts's frames below.
    expect(lit, "in the lit graph's block: guarded by !done, one key per light, paused while a texture loads, the lights named").toMatch(
      /if \(dev && !untexturedSpriteWarning\.done\) \{\s*const paused = textureManager\.pendingLoads > 0;\s*const keys = paused \? \[\] : untexturedSpriteKeys\(frameState\.lightGroups, frameState\);\s*const due = untexturedSpriteWarning\.update\(keys, paused, performance\.now\(\)\);\s*if \(due\.length > 0\) console\.warn\(untexturedSpriteMessage\(due\)\);\s*\}/,
    );
    // A frame the lit graph does not draw pauses the count (Task 4 review, k10): it is lit time, so the
    // first lit frame after an unlit stretch must not bridge it. The block's own braces, then its else.
    const head = 'if (host.mode.lighting) {';
    expect(renderer.split(head), 'one lit block').toHaveLength(2);
    let close = renderer.indexOf(head) + head.length - 1;
    for (let depth = 0; close < renderer.length; close++) {
      if (renderer[close] === '{') depth++;
      else if (renderer[close] === '}' && --depth === 0) break;
    }
    expect(renderer.slice(close + 1, close + 600), "the lit block's else: the tracker paused, dev builds only").toMatch(
      /^\s*else if \(dev && !untexturedSpriteWarning\.done\) \{(?:\s*\/\/[^\n]*)*\s*untexturedSpriteWarning\.update\(\[\], true, performance\.now\(\)\);\s*\}/,
    );
  });

  /**
   * renderer.ts's lit frames, one every 1000/hz ms (each a whole ms, as rAF
   * gives them) from 0 to `to`, with no texture load in flight: the scene of
   * `t` through deriveLightGroups, its keys into one tracker, the message when
   * it warns. `columns` edits the scene's columns (an id column lost in
   * transport).
   */
  function litFrames(hz: number, to: number, at: (t: number) => E[], columns = (s: LightGroupsInput): LightGroupsInput => s): Array<[number, string]> {
    const warning = persistentWarning(UNTEXTURED_SPRITE_MS);
    const warned: Array<[number, string]> = [];
    for (let k = 0; Math.round((k * 1000) / hz) <= to; k++) {
      const t = Math.round((k * 1000) / hz);
      const s = columns(scene(at(t)));
      const due = warning.update(untexturedSpriteKeys(deriveLightGroups(s), s), false, t);
      if (due.length > 0) warned.push([t, untexturedSpriteMessage(due)]);
    }
    return warned;
  }

  for (const hz of [60, 120]) {
    it(`renderer.ts's frames time each listed sprite light without a texture on its own: stretches on different lights never add up (${hz} Hz; review wf_a2ed3389-7aa, AR6)`, () => {
      // Light 10 untextured below 700 ms; light 11 spawned at 500 ms, untextured until 1200 ms.
      expect(litFrames(hz, 1500, (t) => [
        sprite(0, { id: 10, tex: t < 700 ? 0 : COOKIE }),
        ...(t >= 500 ? [sprite(0, { id: 11, tex: t < 1200 ? 0 : COOKIE })] : []),
      ]), 'two overlapping stretches').toEqual([]);
      // Six lights, 300 ms each: the next one spawns in the frame the previous gets its texture.
      expect(litFrames(hz, 2000, (t) => Array.from({ length: Math.min(6, Math.floor(t / 300) + 1) }, (_, n) =>
        sprite(0, { id: 20 + n, tex: t < 300 * (n + 1) ? 0 : COOKIE }))), 'six stretches in sequence').toEqual([]);
    });

    it(`renderer.ts's frames: a sprite light untextured for a second warns once, naming it; without an id column one anonymous key still warns (${hz} Hz)`, () => {
      // Light 10 untextured below 1100 ms; light 12, untextured from 1500 ms on, comes after the one warning.
      const at = (t: number): E[] => [sprite(0, { id: 10, tex: t < 1100 ? 0 : COOKIE }), ...(t >= 1500 ? [sprite(0, { id: 12, tex: 0 })] : [])];
      const named = litFrames(hz, 3000, at);
      expect(named.map(([t]) => t)).toEqual([1000]);
      expect(named[0][1]).toMatch(/^\[Hyperion\] Sprite light 10 has no texture/);
      const anonymous = litFrames(hz, 3000, at, (s) => ({ ...s, entityIds: new Uint32Array(0) }));
      expect(anonymous.map(([t]) => t)).toEqual([1000]);
      expect(anonymous[0][1]).toMatch(/^\[Hyperion\] A sprite light has no texture/);
    });
  }

  it('untexturedSpriteKeys: the ids of untexturedSpriteIds, each its own key; UNNAMED_SPRITE_LIGHT alone without an id column; none without the flag (round step 8)', () => {
    // List order is z back to front: slot 1 (z 0.25) before slot 0 (z 0.5).
    const s = scene([sprite(0, { tex: 0, id: 42, z: 0.5 }), sprite(0, { tex: 0, id: 7, z: 0.25 }), sprite(0, { id: 57 })]);
    const g = deriveLightGroups(s);
    expect(untexturedSpriteKeys(g, s)).toEqual([7, 42]);
    expect(untexturedSpriteKeys(g, s)).toEqual(untexturedSpriteIds(g, s));
    expect(untexturedSpriteKeys(g, { ...s, entityIds: s.entityIds!.slice(0, 2) }), 'a short id column: one anonymous key').toEqual([UNNAMED_SPRITE_LIGHT]);
    expect(untexturedSpriteKeys({ ...g, untexturedSpriteLight: false }, s), 'the flag gates the lookup').toEqual([]);
    const textured = scene([sprite(0, { id: 57 })]);
    expect(untexturedSpriteKeys(deriveLightGroups(textured), textured), 'every sprite light textured').toEqual([]);
    // Without a usable texIndices column the flag is never raised: no key, named or not.
    const short = { ...s, texIndices: s.texIndices!.slice(0, 2) };
    expect(untexturedSpriteKeys(deriveLightGroups(short), short)).toEqual([]);
  });

  it('raises untexturedSpriteLight for a listed sprite light at layer 0 (packed index 0 among them), and for no other (round step 8)', () => {
    const raised = (es: E[]): boolean => {
      const s = scene(es);
      const g = deriveLightGroups(s);
      // untexturedSpriteIds names a light exactly when the flag is raised (these scenes carry every column).
      expect(untexturedSpriteIds(g, s).length > 0, JSON.stringify(es)).toBe(g.untexturedSpriteLight);
      return g.untexturedSpriteLight;
    };
    expect(raised([sprite(0, { tex: 0 })])).toBe(true);
    expect(raised([sprite(0, { tex: 0x7ff80000 })]), 'only bits nobody decodes').toBe(true);
    expect(raised([sprite(0, { tex: 0, mask: 0 })]), 'mask 0: listed, still without a cookie').toBe(true);
    expect(raised([sprite(0), sprite(0, { tex: 0 })]), 'one among textured ones').toBe(true);
    expect(raised([sprite(0)])).toBe(false);
    // Layer 0 of any array is reserved: vs_main draws nothing there either.
    expect(raised([sprite(0, { tex: packTextureIndex(0, 0, true) })]), 'overflow tier 0, layer 0').toBe(true);
    expect(raised([sprite(0, { tex: packTextureIndex(1, 0) })]), 'tier 1, layer 0').toBe(true);
    expect(raised([sprite(0, { tex: packTextureIndex(1, 1) })]), 'tier 1, layer 1').toBe(false);
    // The list's members only (the cull's exact test), as LightAccumStage gets them.
    expect(raised([sprite(0, { tex: 0, x: 100 })]), 'out of view').toBe(false);
    expect(raised([sprite(0, { tex: 0, x: 15.02, r: 5 })]), "kept by the grouping's margin only").toBe(false);
    expect(raised([sprite(0, { tex: 0, x: 14.98, r: 5 })]), 'just listed').toBe(true);
    // Without a usable column: never (all or nothing, like the ids).
    const s = scene([sprite(0, { tex: 0 }), sprite(0, { tex: 0 })]);
    for (const texIndices of [undefined, new Uint32Array(0), s.texIndices!.slice(0, 1)]) {
      expect(deriveLightGroups({ ...s, texIndices }).untexturedSpriteLight, `${texIndices?.length ?? 'no'} indices`).toBe(false);
    }
  });

  it('each flag names its own type, over all eight wire values: shadowedGlobalLight a global light, untexturedSpriteLight a sprite light', () => {
    for (let t = 0; t < 8; t++) {
      const g = deriveLightGroups(scene([light(0xffff, 1, { type: t, r: 3.4e38, tex: 0 }), drawable(CAST | RECV)]));
      expect(g.shadowedGlobalLight, `type ${t}`).toBe(t === GLOBAL);
      expect(g.untexturedSpriteLight, `type ${t}`).toBe(t === SPRITE);
    }
    expect(deriveLightGroups(scene([drawable(RECV, 0, { tex: 0 })])).untexturedSpriteLight, 'a drawable at index 0').toBe(false);
    // Out of view, neither flag: the global light's flag too (round plan §4, step 6).
    const away = deriveLightGroups(scene([light(0xffff, 1, { type: GLOBAL, x: 100, r: 5 }), light(0xffff, 1, { type: SPRITE, x: 100, r: 5, tex: 0 }), drawable(CAST | RECV)]));
    expect(away.shadowedGlobalLight, 'a global light out of view').toBe(false);
    expect(away.untexturedSpriteLight, 'a sprite light out of view').toBe(false);
  });

  it('untexturedSpriteIds names the listed sprite lights without a texture by external id, in list order; nobody without both columns (round step 8)', () => {
    // List order is z back to front: slot 1 (z 0.25) before slot 0 (z 0.5).
    const s = scene([
      sprite(0, { tex: 0, id: 42, z: 0.5 }),
      sprite(0, { tex: packTextureIndex(1, 0), id: 7, z: 0.25 }),
      sprite(0, { id: 57 }),
      light(0xffff, 0, { tex: 0, id: 61 }),
      sprite(0, { tex: 0, x: 100, id: 99 }),
    ]);
    const g = deriveLightGroups(s);
    expect(untexturedSpriteIds(g, s), 'ids, not slots; a textured sprite light, a point light at index 0 and an unlisted one named by none').toEqual([7, 42]);
    // A short column names nobody: no ids to name, or no rule.
    expect(untexturedSpriteIds(g, { ...s, entityIds: s.entityIds!.slice(0, 2) })).toEqual([]);
    expect(untexturedSpriteIds(g, { ...s, texIndices: s.texIndices!.slice(0, 2) })).toEqual([]);
  });

  it("with the texture arrays' used layers, a sprite light whose cookie names a layer at or past its array's count is untextured too: the flag, no SDF set, still listed (round step 8, sub-decision 4 (c))", () => {
    // Used layers: primary tiers 0-3, then overflow 0-3, the reserved layer 0 included.
    const used = Uint16Array.from([1, 4, 0, 0, 3, 0, 0, 0]);
    // null, not undefined, for no counts: an undefined argument takes the default.
    const run = (tex: number, counts: ArrayLike<number> | null = used) => {
      const g = deriveLightGroups({ ...scene([sprite(1, { tex }), drawable(CAST | RECV)]), textureLayersUsed: counts ?? undefined });
      return { flag: g.untexturedSpriteLight, sets: g.sdfSets.length, listed: [...g.lightOrder] };
    };
    // Below its array's count: a texture this renderer loaded.
    expect(run(packTextureIndex(1, 3)), 'primary tier 1, layer 3 of 4').toEqual({ flag: false, sets: 1, listed: [0] });
    expect(run(packTextureIndex(0, 2, true)), 'overflow tier 0: entry 4').toEqual({ flag: false, sets: 1, listed: [0] });
    // At or past it: untextured, still listed (vs_main keeps its square; fs_main discards past the array).
    for (const tex of [packTextureIndex(1, 4), packTextureIndex(1, 9), packTextureIndex(0, 3, true), packTextureIndex(2, 1), packTextureIndex(0, 1)]) {
      expect(run(tex), `0x${(tex >>> 0).toString(16)}`).toEqual({ flag: true, sets: 0, listed: [0] });
    }
    // The primary and the overflow entries apart: overflow tier 1 holds nothing.
    expect(run(packTextureIndex(1, 3, true)).flag, 'overflow tier 1: entry 5').toBe(true);
    // A tier past 3 samples tier 0's array (sampleTier's default arm): it reads tier 0's count.
    expect(run(packTextureIndex(5, 3), Uint16Array.from([4, 0, 0, 0, 0, 0, 0, 0])).flag, 'tier 5, layer 3 below 4').toBe(false);
    expect(run(packTextureIndex(5, 3), Uint16Array.from([3, 4, 4, 4, 4, 4, 4, 4])).flag, 'tier 5, layer 3 at 3').toBe(true);
    // Without the counts, or a short list: layer 0 alone.
    for (const counts of [null, Uint16Array.from([1, 4, 0, 0])]) {
      expect(run(packTextureIndex(1, 9), counts).flag, `${counts?.length ?? 'no'} counts`).toBe(false);
      expect(run(packTextureIndex(1, 0), counts).flag, `${counts?.length ?? 'no'} counts, layer 0`).toBe(true);
    }
  });

  it("renderer.ts hands deriveLightGroups the texture arrays' used layers, refreshed in every frame's FrameState (round step 8)", () => {
    const renderer = readFileSync(new URL('../renderer.ts', import.meta.url), 'utf8');
    const declaration = 'const textureLayersUsed = new Uint16Array(8);';
    expect(renderer.split(declaration), 'one buffer, declared once').toHaveLength(2);
    expect(renderer.indexOf(declaration), 'declared before render()').toBeLessThan(renderer.indexOf('render(state: GPURenderState'));
    const literal = renderer.slice(renderer.indexOf('const frameState: FrameState = {'), renderer.indexOf('frameState.lightGroups = deriveLightGroups(frameState);'));
    expect(literal).toMatch(/textureLayersUsed: textureLayerCounts\(textureManager, textureLayersUsed\),/);
  });
});

// ── The light list (round step 7) ────────────────────────────────────────────
// Every light is drawn from ONE list deriveLightGroups builds in its scan: the
// lights the cull's EXACT sphere test keeps (no grouping margin), ordered by
// blend class (add and sub before mix), world z back to front, then external
// id, the higher id last (round plan §2, "Passo 7").

/** mulberry32, as transparent-sort-reference.test.ts: a failure replays. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The external ids of a frame's light list, in draw order. */
const drawn = (input: LightGroupsInput): number[] => [...deriveLightGroups(input).lightIds];

/** The default camera's projection at 16:9, at the origin (CameraAPI: 20 units tall at zoom 1, near -1, far 1000). */
const ENGINE_VIEW = orthographic(-160 / 9, 160 / 9, -10, 10, -1, 1000);

describe('deriveLightGroups: the light list (round step 7)', () => {
  it('lists the slots of the lights in view in draw order, with their ids, in fresh arrays', () => {
    const s = scene([drawable(RECV), light(0xffff, 0, { id: 7 }), drawable(CAST), light(0xffff, 0, { id: 3, x: 100 }), light(0xffff, 0, { id: 9 })]);
    const g = deriveLightGroups(s);
    // A call on another scene must not touch what an earlier call returned:
    // arrays reused across calls (subarray views of one module buffer, say)
    // would rewrite them, and the renderer and engine.lighting.groups each
    // hold one.
    const other = deriveLightGroups(scene([light(0xffff, 0, { id: 3 })]));
    expect([...g.lightOrder]).toEqual([1, 4]);
    expect([...g.lightIds]).toEqual([7, 9]);
    expect(other.lightOrder.buffer).not.toBe(g.lightOrder.buffer);
    expect(other.lightIds.buffer).not.toBe(g.lightIds.buffer);
    g.lightOrder[0] = 99;  // the caller owns what it got: the next frame's list is new
    expect([...deriveLightGroups(s).lightOrder]).toEqual([1, 4]);
  });

  it("takes the cull's exact sphere test, not the grouping margin: a light in the margin keys the groups but is not drawn", () => {
    const g = deriveLightGroups(scene([
      light(0b01), light(0b10, 0, { x: 15.02, r: 5 }), light(0b100, 0, { x: 14.98, r: 5 }),
      drawable(RECV, 0b01), drawable(RECV, 0b10), drawable(RECV, 0b100),
    ]));
    expect([...g.lightOrder]).toEqual([0, 2]);
    expect([...g.lightMasks].sort((a, b) => a - b)).toEqual([0b01, 0b10, 0b100]);
    // The same strict test on both sides: a sphere is culled when dist < -radius.
    const cull = stripComments(readFileSync(new URL('../shaders/cull.wgsl', import.meta.url), 'utf8'));
    expect(cull).toMatch(/let dist = dot\(plane\.xyz, center\) \+ plane\.w;\s*if \(dist < -radius\)/);
    expect(readFileSync(new URL('../camera.ts', import.meta.url), 'utf8')).toMatch(/if \(dist < -radius\) return false;/);
  });

  it('lists exactly the spheres isSphereInFrustum keeps at their bare radius, near every plane of the default camera', () => {
    // 600 spheres within 0.05 of tangency with one of the six planes (near -1,
    // far 1000 included): the margin, or any other test, lists another set.
    const rand = mulberry32(7);
    // [axis, the plane's coordinate, +1 when the view lies above it on that axis]
    const planes: Array<[number, number, number]> = [[0, -160 / 9, 1], [0, 160 / 9, -1], [1, -10, 1], [1, 10, -1], [2, 1, -1], [2, -1000, 1]];
    const lights: E[] = [];
    for (let k = 0; k < 600; k++) {
      const [axis, at, inward] = planes[k % 6];
      const r = 0.5 + 19.5 * rand();
      const c = [(rand() * 2 - 1) * 8, (rand() * 2 - 1) * 5, -rand() * 500];
      c[axis] = at - inward * (r + (rand() * 2 - 1) * 0.05);
      lights.push(light(0xffff, 0, { x: c[0], y: c[1], z: c[2], r }));
    }
    const s = { ...scene(lights), cameraViewProjection: ENGINE_VIEW };
    const fp = extractFrustumPlanes(ENGINE_VIEW);
    const b = s.bounds;
    const want = lights.map((_, i) => i).filter((i) => isSphereInFrustum(fp, b[i * 4], b[i * 4 + 1], b[i * 4 + 2], b[i * 4 + 3]));
    expect(want.length).toBeGreaterThan(100);
    expect(want.length).toBeLessThan(500);
    expect([...deriveLightGroups(s).lightOrder].sort((x, y) => x - y)).toEqual(want);
  });

  it('add and sub before mix, whatever their z or id', () => {
    expect(drawn(scene([
      light(0xffff, 0, { id: 1, blend: MIX, z: 0 }), light(0xffff, 0, { id: 2, z: 0.9 }),
      light(0xffff, 0, { id: 3, blend: SUB, z: 0.5 }), light(0xffff, 0, { id: 4, blend: MIX, z: -0.5 }),
    ]))).toEqual([3, 2, 4, 1]);
  });

  it('within a class, back to front: the smaller world z first (a 2D light: the larger depth)', () => {
    expect(drawn(scene([
      light(0xffff, 0, { id: 1, z: 0.75, r: 5 }), light(0xffff, 0, { id: 2, z: -0.5, r: 5 }),
      light(0xffff, 0, { id: 3, z: -3, r: 5 }), light(0xffff, 0, { id: 4, z: 0.25, r: 5 }),
    ]))).toEqual([3, 2, 4, 1]);
  });

  it('at equal z the higher external id is drawn later, in front (the 5b rule); -0 equals +0', () => {
    expect(drawn(scene([light(0xffff, 0, { id: 40 }), light(0xffff, 0, { id: 7 }), light(0xffff, 0, { id: 1000 })]))).toEqual([7, 40, 1000]);
    // sortableZBits maps -0 to +0, as the 5b gather does. Without that step
    // -0 keys 0x7FFFFFFF, below +0's 0x80000000, and is drawn first whatever
    // its id: so the -0 light has the HIGHER id, in the earlier slot.
    expect(drawn(scene([light(0xffff, 0, { id: 9, zBits: 0x80000000 }), light(0xffff, 0, { id: 4, z: 0 })]))).toEqual([4, 9]);
    expect(drawn(scene([light(0xffff, 0, { id: 4, zBits: 0x80000000 }), light(0xffff, 0, { id: 9, z: 0 })]))).toEqual([4, 9]);
  });

  it('keys z by its bits as the GPU holds them: a NaN z has a fixed place, never left to the sort', () => {
    // sortableZBits: +NaN after +Inf, -NaN before -Inf. A float comparator is
    // inconsistent with a NaN, and the order would depend on the sort algorithm.
    const s = scene([
      light(0xffff, 0, { zBits: 0x7fc00000 }), light(0xffff, 0, { z: 0.5 }),
      light(0xffff, 0, { zBits: 0xffc00000 }), light(0xffff, 0, { z: -0.5 }),
    ]);
    expect([...deriveLightGroups(s).lightOrder]).toEqual([2, 3, 1, 0]);
  });

  it("reads the z bits at bounds' own byteOffset: a column that does not start its buffer keys each slot by its own row", () => {
    // Every transport copies `bounds` to offset 0 today, so a view of
    // `bounds.buffer` alone would pass every other test while keying each
    // slot by the row before its own.
    const s = scene([light(0xffff, 0, { id: 2, z: -0.5 }), light(0xffff, 0, { id: 1, z: 0.5 })]);
    expect(drawn(s)).toEqual([2, 1]);
    // A decoy row first: read in place of slot 0's, its z (0.9) would draw slot 0 last.
    const padded = new Float32Array(4 + s.bounds.length);
    padded.set([0, 0, 0.9, 1]);
    padded.set(s.bounds, 4);
    const bounds = padded.subarray(4);
    expect(bounds.byteOffset).toBe(16);
    expect(drawn({ ...s, bounds })).toEqual([2, 1]);
  });

  it('is a function of the ECS state: the same lights in other slots give the same ids in the same order', () => {
    // A despawn swap-removes rows (render_state.rs), snapshot_restore reassigns the slots.
    const lights = [
      light(0xffff, 0, { id: 11, z: 0.5, blend: MIX }), light(0xffff, 0, { id: 12, z: 0.5 }), light(0xffff, 0, { id: 13, z: 0.1, blend: MIX }),
      light(0xffff, 0, { id: 14, z: 0.1, blend: SUB }), light(0xffff, 0, { id: 15, z: 0.5, blend: MIX }),
    ];
    for (const perm of [[0, 1, 2, 3, 4], [4, 3, 2, 1, 0], [2, 0, 4, 1, 3], [1, 4, 0, 3, 2]]) {
      expect(drawn(scene(perm.map((p) => lights[p]))), perm.join()).toEqual([14, 12, 13, 11, 15]);
    }
  });

  it('lists only LIGHT2D lights (mask-0 light, sprite light); vector primitives (7+) are not lights; unclaimed blend 3 sorts with add', () => {
    const ROUNDED_RECT = LIGHT2D + 1;
    expect(drawn(scene([light(0, 0, { id: 1 }), light(0xffff, 0, { id: 2, type: SPRITE }), drawable(ROUNDED_RECT, 0xffff, { id: 3 }), drawable(RECV, 0, { id: 4 })])))
      .toEqual([1, 2]);
    // Rust stores a 3 (masked, never rejected): light-accum.wgsl draws it like add, so it sorts with add.
    expect(drawn(scene([light(0xffff, 0, { id: 1, blend: MIX }), light(0xffff, 0, { id: 2, blend: 3 })]))).toEqual([2, 1]);
  });

  it('lists a global or directional light wherever its transform is (radius f32::MAX), ordered by z like any other', () => {
    expect(drawn(scene([
      light(0xffff, 0, { id: 1, type: GLOBAL, x: 1e6, z: 5, r: 3.4e38 }),
      light(0xffff, 0, { id: 2, type: DIRECTIONAL, x: -1e6, r: 3.4e38 }),
    ]))).toEqual([2, 1]);
  });

  it('a light whose z leaves near or far by more than its radius is not listed (decision 4)', () => {
    // scene()'s camera keeps z in [-r, 1 + r].
    expect(drawn(scene([
      light(0xffff, 0, { id: 1, z: -1 }), light(0xffff, 0, { id: 2, z: -1.0001 }),
      light(0xffff, 0, { id: 3, z: 2 }), light(0xffff, 0, { id: 4, z: 2.0001 }),
    ]))).toEqual([1, 3]);
    // The default camera (near -1, far 1000, at z 0): a light of range 5 is listed for z in [-1005, 6].
    expect(drawn({ ...scene([
      light(0xffff, 0, { id: 1, z: 6, r: 5 }), light(0xffff, 0, { id: 2, z: 6.01, r: 5 }),
      light(0xffff, 0, { id: 3, z: -1005, r: 5 }), light(0xffff, 0, { id: 4, z: -1005.01, r: 5 }),
    ]), cameraViewProjection: ENGINE_VIEW })).toEqual([3, 1]);
  });

  it('without a usable id column the slot stands in for every id: all or nothing, never read past it', () => {
    const s = scene([light(0xffff, 0, { id: 50 }), light(0xffff, 0, { id: 2 }), light(0xffff, 0, { id: 99, z: -0.5 })]);
    expect([...deriveLightGroups(s).lightIds]).toEqual([99, 2, 50]);
    for (const entityIds of [undefined, new Uint32Array(0), s.entityIds!.slice(0, 2)]) {
      const g = deriveLightGroups({ ...s, entityIds });
      expect([...g.lightOrder], `${entityIds?.length ?? 'no'} ids`).toEqual([2, 0, 1]);
      expect([...g.lightIds]).toEqual([2, 0, 1]);
    }
  });

  it('an empty world, or no light in view: empty lists', () => {
    for (const s of [scene([]), scene([drawable(RECV), light(0xffff, 0, { x: 100 })])]) {
      const g = deriveLightGroups(s);
      expect(g.lightOrder).toHaveLength(0);
      expect(g.lightIds).toHaveLength(0);
    }
  });

  it("BLEND_MIX and the blend field's shift match protocol SSOT", () => {
    expect(RENDER_META_LIGHT_BLEND_SHIFT).toBe(14);
    expect(LIGHT_BLEND_IDS).toEqual({ add: ADD, sub: SUB, mix: MIX });
    expect(BLEND_MIX).toBe(LIGHT_BLEND_IDS.mix);
  });

  it("LIGHT2D, the list's type gate, is Light2D everywhere: protocol SSOT and both RenderPrimitiveType enums", () => {
    expect(LIGHT2D, 'protocol SSOT Light2D').toBe(SchemaPrimitiveType.Light2D);
    expect(LIGHT2D, 'RenderPrimitiveType.Light2D (entity-handle.ts)').toBe(RenderPrimitiveType.Light2D);
    expect(NUM_PRIM_TYPES, 'includes built-in vector primitives 7..11').toBeGreaterThanOrEqual(LIGHT2D + 1);
    // And it is the gate the scan applies: a row of that type is listed; a
    // caster of the type before it is a drawable, keyed as an occluder.
    expect(deriveLightGroups(scene([drawable(LIGHT2D, 0xffff)])).lightOrder).toHaveLength(1);
    const caster = deriveLightGroups(scene([drawable(CAST | (LIGHT2D - 1), 0xffff)]));
    expect(caster.occluderMasks).toEqual([0xffff]);
    expect(caster.lightOrder).toHaveLength(0);
  });

  it('renderer.ts hands the slot -> id column to the grouping: FrameState.entityIds = state.entityIds', () => {
    // createRenderer needs a GPU: the wiring is pinned on the text.
    const renderer = readFileSync(new URL('../renderer.ts', import.meta.url), 'utf8');
    // Bounded to the literal: renderer.ts already says `entityIds: state.entityIds,`
    // twice further down (the sort probe's snapshot, the debug probe).
    const start = renderer.indexOf('const frameState: FrameState = {');
    expect(start).toBeGreaterThan(-1);
    const literal = renderer.slice(start, renderer.indexOf('};', start));
    expect(literal).toMatch(/\n\s*entityIds: state\.entityIds,\n/);
    expect(renderer).toMatch(/frameState\.lightGroups = deriveLightGroups\(frameState\);/);
  });
});

describe('deriveLightGroups — SDF oversize and occluderOrder', () => {
  it('widens culling ONLY for shadow casters when sdfOversize > 1, leaving lights and receivers on viewport planes', () => {
    // At [-10, 10], x = -12.5 with r = 0.5 is outside viewport planes and inside 1.2 oversize [-14, 14].
    const base = scene([
      light(0xffff, 1),
      drawable(RECV),
      drawable(CAST, 0xffff, { x: -12.5, r: 0.5 }),
    ]);

    const atDefault = deriveLightGroups({ ...base, sdfOversize: 1.0, canvasWidth: 1920, canvasHeight: 1080 });
    expect(atDefault.occluderMasks).toEqual([]);
    expect(atDefault.sdfSets).toEqual([]);
    expect([...atDefault.occluderOrder]).toEqual([]);

    const padded = deriveLightGroups({ ...base, sdfOversize: 1.2, canvasWidth: 1920, canvasHeight: 1080 });
    expect(padded.occluderMasks).toEqual([0xffff]);
    expect(padded.sdfSets).toEqual([{ occluderLayers: 1 }]);
    expect([...padded.occluderOrder]).toEqual([2]);

    // Lights and receivers at x = -12.5 stay excluded from viewport lists even when sdfOversize = 1.2.
    const offscreenLightRecv = deriveLightGroups({
      ...scene([
        light(0b01, 1, { x: -12.5, r: 0.5 }),
        drawable(RECV, 0b01, { x: -12.5, r: 0.5 }),
      ]),
      sdfOversize: 1.2,
      canvasWidth: 1920,
      canvasHeight: 1080,
    });
    expect([...offscreenLightRecv.lightOrder]).toEqual([]);
    expect(offscreenLightRecv.lightMasks).toEqual([]);
  });

  it('packs CASTS_SHADOW primitives 0..5 contiguously by primType in occluderOrder and records occluderRanges', () => {
    const LINE = 1, BEZIER = 3, BOX_SHADOW = 5;
    const s = scene([
      light(0xffff, 1),                                    // slot 0: Light2D (never in occluderOrder)
      drawable(RECV),                                      // slot 1: Quad receiver only
      drawable(CAST | BOX_SHADOW, 0b01),                   // slot 2: BoxShadow caster
      drawable(CAST | 0, 0b01),                            // slot 3: Quad caster
      drawable(CAST | LINE, 0b10),                         // slot 4: Line caster
      drawable(CAST | 0, 0b01),                            // slot 5: Quad caster
      drawable(CAST | BEZIER, 0b01, { x: -12.5, r: 0.5 }), // slot 6: Bezier off-screen caster (in oversize margin)
    ]);
    const g = deriveLightGroups({ ...s, sdfOversize: 1.2, canvasWidth: 1920, canvasHeight: 1080 });
    expect([...g.occluderOrder]).toEqual([3, 5, 4, 6, 2]);
    expect(g.occluderRanges).toEqual([
      [0, 2], // type 0 (Quad): slots 3, 5
      [2, 1], // type 1 (Line): slot 4
      [3, 0], // type 2 (SDFGlyph)
      [3, 1], // type 3 (BezierPath): slot 6
      [4, 0], // type 4 (Gradient)
      [4, 1], // type 5 (BoxShadow): slot 2
    ]);
  });

  it('uses quantized computeSdfRect scales when canvasWidth/Height are given and 2*oversize-1 fallback when omitted', () => {
    // 20x20 canvas at oversize 1.001 => min pad 1 texel => buf=10, sdf=12 => scale 1.2 ([-12, 12]),
    // whereas unquantized 2*1.001 - 1 = 1.002 ([-10.02, 10.02]).
    const s = scene([
      light(0xffff, 1),
      drawable(RECV),
      drawable(CAST, 0xffff, { x: -11.2, r: 0.2 }),
    ]);
    expect([...deriveLightGroups({ ...s, sdfOversize: 1.001 }).occluderOrder]).toEqual([]);
    expect([...deriveLightGroups({ ...s, sdfOversize: 1.001, canvasWidth: 20, canvasHeight: 20 }).occluderOrder]).toEqual([2]);
  });

  it('excludes hidden entities (renderMeta bit 7) from lights, casters, and receivers', () => {
    const HIDDEN = 1 << 7;
    const s = scene([
      light(0xffff, 1),                      // slot 0: visible light
      light(0b1000, 1),                      // slot 1: hidden light -> ignored
      drawable(CAST | RECV | HIDDEN, 0b10),  // slot 2: hidden caster+receiver -> ignored
      drawable(CAST | RECV, 0b01),           // slot 3: visible caster+receiver
    ]);
    s.renderMeta[1 * 2 + 1] |= HIDDEN;
    const g = deriveLightGroups(s);
    expect([...g.lightOrder]).toEqual([0]);
    expect([...g.occluderOrder]).toEqual([3]);
    expect(g.lightMasks).toEqual([0xffff]);
    expect(g.occluderMasks).toEqual([0b01]);
    expect(g.groups).toHaveLength(1);
  });

  it('produces bit-identical output with compact lightSlots/occluderSlots/receiverSlots even in swap-removed order', () => {
    const HIDDEN = 1 << 7;
    const LINE = 1, GRADIENT = 4, BOX_SHADOW = 5;
    const s = scene([
      drawable(0, 0),                                                  // 0: plain sprite (unlit, non-caster)
      light(0b0011, 1, { id: 400, z: 0.4, blend: ADD }),               // 1: point light
      drawable(CAST | RECV | GRADIENT, 0b0110, { id: 200 }),           // 2: multi-bit gradient receiver + caster
      drawable(CAST | LINE, 0b0001, { id: 201, x: -12.4, r: 0.6 }),    // 3: off-screen line caster in oversize margin
      light(0b0001, 1, { type: SPRITE, tex: 0, id: 500, z: 0.2 }),     // 4: untextured sprite light
      drawable(RECV | HIDDEN, 0b0001, { id: 202 }),                    // 5: hidden receiver
      drawable(RECV | BOX_SHADOW, 0b1000, { id: 203 }),                // 6: unlit primType with RECV flag
      light(0xffff, 1, { type: GLOBAL, id: 600 }),                     // 7: global shadowed light
      drawable(CAST | 0, 0, { id: 204 }),                              // 8: quad caster (mask 0 -> all layers)
      drawable(RECV, 0b0001, { id: 205 }),                             // 9: quad receiver
    ]);
    const fullInput: LightGroupsInput = {
      ...s,
      sdfOversize: 1.2,
      canvasWidth: 1920,
      canvasHeight: 1080,
    };
    const expected = deriveLightGroups(fullInput);

    // Permuted slot lists simulating O(1) swap-remove compaction order from HyperionStore
    const indexed = deriveLightGroups({
      ...fullInput,
      lightSlots: Uint32Array.from([7, 4, 1]),
      occluderSlots: Uint32Array.from([8, 3, 2]),
      receiverSlots: Uint32Array.from([9, 6, 5, 2]),
    });

    expect(indexed).toEqual(expected);
  });

  it('iterates O(L + O + R) instead of O(N) over 100k unlit entities when compact slot lists are supplied', () => {
    const N = 100_000;
    const renderMeta = new Uint32Array(N * 2);
    const primParams = new Float32Array(N * 8);
    const bounds = new Float32Array(N * 4);
    const entityIds = new Uint32Array(N);
    for (let i = 0; i < N; i++) {
      bounds[i * 4 + 3] = 1;
      entityIds[i] = i;
    }
    // 2 lights, 3 occluders, 4 receivers scattered across 100k slots
    const lightIndices = [5, 88_000];
    const occluderIndices = [10, 42_000, 99_990];
    const receiverIndices = [11, 25_000, 50_000, 99_999];
    for (const i of lightIndices) {
      renderMeta[i * 2 + 1] = LIGHT | (0xffff << 16);
      primParams[i * 8 + 3] = 50;
      primParams[i * 8 + 7] = 1;
    }
    for (const i of occluderIndices) renderMeta[i * 2 + 1] = CAST | (0b01 << 16);
    for (const i of receiverIndices) renderMeta[i * 2 + 1] = RECV | (0b01 << 16);

    let metaReads = 0;
    const trackedMeta = new Proxy(renderMeta, {
      get(target, prop) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) metaReads++;
        const val = Reflect.get(target, prop, target);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });
    // Also guard Proxy passing typed-array view checks inside deriveLightGroups
    const vp = new Float32Array([0.1, 0, 0, 0, 0, 0.1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const gIndexed = deriveLightGroups({
      entityCount: N,
      renderMeta: trackedMeta,
      primParams,
      bounds,
      cameraViewProjection: vp,
      entityIds,
      lightSlots: Uint32Array.from(lightIndices),
      occluderSlots: Uint32Array.from(occluderIndices),
      receiverSlots: Uint32Array.from(receiverIndices),
    });
    const indexedReads = metaReads;

    const gFull = deriveLightGroups({
      entityCount: N,
      renderMeta,
      primParams,
      bounds,
      cameraViewProjection: vp,
      entityIds,
    });

    expect(gIndexed).toEqual(gFull);
    // O(L + O + R): strictly bounded by a tiny multiple of active lighting slots, nowhere near N = 100,000
    expect(indexedReads).toBeLessThan(50);
  });

  it('orders lights identically to reference JS sort across k = 32, 500, 5000 with ties, NaN/-0/+0, mixed blends and arbitrary slot orders (R4)', () => {
    function mulberry32(seed: number): () => number {
      let a = seed >>> 0;
      return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    }
    const refSortableZ = (bits: number): number => {
      if ((bits & 0x7fff_ffff) === 0) return 0x8000_0000;
      return (bits & 0x8000_0000) !== 0 ? (~bits) >>> 0 : (bits | 0x8000_0000) >>> 0;
    };

    const rng = mulberry32(0x5234_2026);
    const vp = new Float32Array([0.1, 0, 0, 0, 0, 0.1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const zPool = [
      0x0000_0000, // +0
      0x8000_0000, // -0
      0x7fc0_0000, // qNaN
      0xffc0_0000, // -qNaN
      0x3f80_0000, // +1.0
      0xbf80_0000, // -1.0
      0x3f00_0000, // +0.5
      0xbf00_0000, // -0.5
    ];

    for (const k of [32, 500, 5000]) {
      const entityCount = k + 100;
      const renderMeta = new Uint32Array(entityCount * 2);
      const primParams = new Float32Array(entityCount * 8);
      const bounds = new Float32Array(entityCount * 4);
      const boundsBits = new Uint32Array(bounds.buffer);
      const entityIds = new Uint32Array(entityCount);

      // Unique slots permuted deterministically via Fisher-Yates
      const allSlots = Array.from({ length: entityCount }, (_, i) => i);
      for (let i = allSlots.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        [allSlots[i], allSlots[j]] = [allSlots[j], allSlots[i]];
      }
      const lightSlots = Uint32Array.from(allSlots.slice(0, k));
      for (let j = 0; j < k; j++) {
        const s = lightSlots[j];
        const blend = rng() < 0.35 ? MIX : rng() < 0.5 ? SUB : ADD;
        renderMeta[s * 2 + 1] = (LIGHT | (POINT << 11) | (blend << 14) | (0b1 << 16)) >>> 0;
        primParams[s * 8 + 3] = 50;
        bounds[s * 4] = 0;
        bounds[s * 4 + 1] = 0;
        boundsBits[s * 4 + 2] = rng() < 0.5
          ? zPool[Math.floor(rng() * zPool.length)]
          : (() => {
            const f = new Float32Array(1);
            f[0] = (rng() - 0.5) * 4;
            return new Uint32Array(f.buffer)[0];
          })();
        bounds[s * 4 + 3] = 2; // spans clip z in [-2, 2]
        // Frequent id ties!
        entityIds[s] = (Math.floor(rng() * Math.max(4, k >>> 4)) * 0x0101_0001) >>> 0;
      }

      const res = deriveLightGroups({
        entityCount,
        renderMeta,
        primParams,
        bounds,
        cameraViewProjection: vp,
        entityIds,
        lightSlots,
        occluderSlots: new Uint32Array(0),
        receiverSlots: new Uint32Array(0),
      });

      const ref = Array.from(lightSlots).sort((a, b) => {
        const ca = ((renderMeta[a * 2 + 1] >>> 14) & 3) === BLEND_MIX ? 1 : 0;
        const cb = ((renderMeta[b * 2 + 1] >>> 14) & 3) === BLEND_MIX ? 1 : 0;
        if (ca !== cb) return ca - cb;
        const za = refSortableZ(boundsBits[a * 4 + 2]);
        const zb = refSortableZ(boundsBits[b * 4 + 2]);
        if (za !== zb) return za - zb;
        return (entityIds[a] - entityIds[b]) || (a - b);
      });

      expect(Array.from(res.lightOrder)).toEqual(ref);
      expect(Array.from(res.lightIds)).toEqual(ref.map((s) => entityIds[s]));
    }
  });

  it('honors separate receiverLayers/occluderLayers overrides via entityRenderState (C5.3)', () => {
    const ers = {
      getEntry: (id: number) => (id === 10 ? { receiverLayers: 0b0010, occluderLayers: 0b0100 } : undefined),
    };
    const g = deriveLightGroups({
      ...scene([
        light(0b0010, 1, { id: 1 }),
        light(0b0100, 1, { id: 2 }),
        drawable(CAST | RECV, 0b0001, { id: 10 }),
      ]),
      entityRenderState: ers as never,
    });
    expect(g.groups).toEqual([{ layers: 0b0010, sdfSet: -1 }]);
    expect(g.occluderMasks).toEqual([0b0100]);
  });

  it('caps derived SDF sets at maxSdfSets (C5.3)', () => {
    const es: E[] = [];
    for (let b = 0; b < 6; b++) es.push(drawable(CAST | RECV, 1 << b), light(1 << b, 1));
    const g = deriveLightGroups({ ...scene(es), maxSdfSets: 2 });
    expect(g.groups).toHaveLength(6);
    expect(g.sdfSets).toHaveLength(2);
    for (const grp of g.groups) {
      expect(grp.sdfSet).toBeLessThan(2);
    }
  });
});
