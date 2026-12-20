import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { srgbToLinear as srgbToLinearScalar } from '../color';
import {
  PRIMITIVE_LIBRARIES, UBER_DIRECTIVE, pieceMarker, composeTypeModule, composeTypeModules, composeUberModule,
  preparePrimitivePrelude,
  type PrimitivePieces,
} from './primitive-shaders';
import { primitiveGroup0LayoutEntries, textureTierLayoutEntries } from './primitive-bindings';
import { loadPrimitivePieces } from './primitive-pieces.fixture';
import { RenderPrimitiveType } from '../entity-handle';
import {
  stripComments, topLevelDecls, functionBody, callGraph, reachableFrom, bindingDecls, localNames, directives,
} from '../shaders/wgsl-analysis';

// Nothing here compiles WGSL (vitest cannot): these checks read the text the
// composer produces, and the call graph built from it. The GPU validation of
// the same modules is step 1's gate (design §7.3.2).

const g = globalThis as Record<string, unknown>;
g.GPUShaderStage ??= { VERTEX: 0x1, FRAGMENT: 0x2, COMPUTE: 0x4 };

// The committed pieces, through the loader every test shares
// (primitive-pieces.fixture.ts): it throws when shaders/primitives/ holds
// anything but the prelude and one library per PRIMITIVE_LIBRARIES row.
const pieces = loadPrimitivePieces();

const typeModules = composeTypeModules(pieces);
const uber = composeUberModule(pieces);
const allModules: Array<[string, string]> = [
  ...PRIMITIVE_LIBRARIES.map((l): [string, string] => [`type ${l.type} (${l.name})`, typeModules[l.type]]),
  ['uber', uber],
];

const preludeNames = new Set(topLevelDecls(pieces.prelude).map((d) => d.name));
const ENTRY_POINTS = new Set(['vs_main', 'fs_main', 'fs_occluder']);
/** Library names carry the prefix; SCREAMING_CASE constants carry it upper-cased (LINE_STROKE_TIE_EPS). */
const hasPrefix = (name: string, prefix: string): boolean => name.startsWith(prefix) || name.startsWith(prefix.toUpperCase());
/** The group-2 names: every @group(2) binding the prelude declares, and the helper that reads the table. */
const GROUP2_NAMES = [...bindingDecls(pieces.prelude).filter((b) => b.group === 2).map((b) => b.name), 'lightGroupOf'];
const BRANCH = /\b(?:if|switch|for|while|loop|discard)\b/;
const indexOrInfinity = (i: number): number => (i < 0 ? Infinity : i);

describe('primitive pieces', () => {
  it('finds the prelude and the six libraries, and nothing else', () => {
    // A missing or stray piece makes the loader throw; none is empty.
    const loaded = loadPrimitivePieces();
    const named: Array<[string, string]> = [
      ['prelude', loaded.prelude],
      ...PRIMITIVE_LIBRARIES.map((l): [string, string] => [l.name, loaded.libraries[l.type]]),
    ];
    expect(named.map(([name]) => name).sort()).toEqual(['prelude', 'quad', 'line', 'msdf-text', 'bezier', 'gradient', 'box-shadow'].sort());
    for (const [name, text] of named) expect(text.trim().length, name).toBeGreaterThan(0);
  });

  it('PRIMITIVE_LIBRARIES: types 0-5 in RenderPrimitiveType order, all lit in C5.3', () => {
    expect(PRIMITIVE_LIBRARIES.map((l) => l.type)).toEqual([
      RenderPrimitiveType.Quad, RenderPrimitiveType.Line, RenderPrimitiveType.SDFGlyph,
      RenderPrimitiveType.BezierPath, RenderPrimitiveType.Gradient, RenderPrimitiveType.BoxShadow,
    ]);
    expect(PRIMITIVE_LIBRARIES.map((l) => l.prefix)).toEqual(['quad_', 'line_', 'msdf_', 'bezier_', 'gradient_', 'boxshadow_']);
    expect(PRIMITIVE_LIBRARIES.filter((l) => l.lit).map((l) => l.name)).toEqual([
      'quad', 'line', 'msdf-text', 'bezier', 'gradient', 'box-shadow',
    ]);
  });
});

describe('composer', () => {
  it('marks every piece, so a compiler error line can be traced to it', () => {
    expect(pieceMarker('line')).toBe('// --- piece: line ---');
    expect(uber).toContain(`${pieceMarker('prelude')}\n${pieces.prelude}`);
    for (const l of PRIMITIVE_LIBRARIES) {
      expect(uber).toContain(`${pieceMarker(l.name)}\n${pieces.libraries[l.type]}`);
      expect(typeModules[l.type]).toContain(`${pieceMarker(l.name)}\n${pieces.libraries[l.type]}`);
    }
  });

  it.each(allModules)('%s contains the prelude verbatim', (_label, module) => {
    expect(module.includes(pieces.prelude)).toBe(true);
  });

  it('composes one module per library type, each with its own library only', () => {
    expect(Object.keys(typeModules).map(Number)).toEqual(PRIMITIVE_LIBRARIES.map((l) => l.type));
    for (const l of PRIMITIVE_LIBRARIES) {
      expect(typeModules[l.type]).toBe(composeTypeModule(pieces, l.type));
      const foreign = topLevelDecls(typeModules[l.type])
        .map((d) => d.name)
        .filter((n) => !preludeNames.has(n) && !ENTRY_POINTS.has(n) && !hasPrefix(n, l.prefix));
      expect(foreign).toEqual([]);
    }
  });

  it('is total: empty or missing pieces and unknown types compose without throwing', () => {
    const empty: PrimitivePieces = { prelude: '', libraries: {} };
    expect(() => composeTypeModules(empty)).not.toThrow();
    expect(() => composeUberModule(empty)).not.toThrow();
    expect(composeUberModule(empty).split('\n')[0]).toBe(UBER_DIRECTIVE);
    expect(composeTypeModule(pieces, RenderPrimitiveType.Light2D)).toBe('');
    expect(composeTypeModule(pieces, -1)).toBe('');
  });
});

describe('the derivative_uniformity directive', () => {
  it('is the first line of the uber module, and its only directive', () => {
    expect(uber.split('\n')[0]).toBe(UBER_DIRECTIVE);
    expect(directives(uber)).toEqual([UBER_DIRECTIVE]);
  });

  it.each(PRIMITIVE_LIBRARIES.map((l) => [l.name, l.type] as const))('is absent from the %s module: its library compiles under the strict analysis', (_name, type) => {
    expect(directives(typeModules[type])).toEqual([]);
    expect(stripComments(typeModules[type])).not.toMatch(/\bdiagnostic\s*\(/);
  });
});

describe('generated entry points of the per-type modules', () => {
  it.each(PRIMITIVE_LIBRARIES.map((l) => [l.name, l] as const))('%s: occluder early-out, primType, fs_main and fs_occluder', (_name, l) => {
    const module = typeModules[l.type];
    const decls = topLevelDecls(module).map((d) => d.name);
    for (const entry of ENTRY_POINTS) expect(decls.filter((n) => n === entry), entry).toHaveLength(1);
    const vs = functionBody(module, 'vs_main')!;
    expect(vs).toContain('if (OCCLUDER_PASS && !castsInto(renderMeta[entityIdx * 2u + 1u], camera.occluderLayers)) { return culledVertex(); }');
    expect(vs).toContain(`var out = ${l.prefix}vs(position, entityIdx);`);
    expect(vs).toContain(`out.primType = ${l.type}u;`);
    // OccluderSeedStage selects its modules with code.includes('fn fs_occluder').
    expect(module).toMatch(/@fragment\s+fn fs_occluder\s*\(/);
    expect(module).toMatch(/@fragment\s+fn fs_main\s*\(/);
    expect(module).toMatch(/@vertex\s+fn vs_main\s*\(/);
    expect(functionBody(module, 'fs_main')!.trim()).toBe(`return ${l.prefix}fs(in);`);
    expect(functionBody(module, 'fs_occluder')!.trim()).toBe(`return ${l.prefix}occluder(in);`);
  });
});

describe('uber module', () => {
  it('has unique top-level names, every library name carrying its prefix', () => {
    const names = topLevelDecls(uber).map((d) => d.name);
    expect(names.filter((n, i) => names.indexOf(n) !== i)).toEqual([]);
    const unowned = names.filter((n) => !preludeNames.has(n) && n !== 'vs_main' && n !== 'fs_main'
      && !PRIMITIVE_LIBRARIES.some((l) => hasPrefix(n, l.prefix)));
    expect(unowned).toEqual([]);
    for (const l of PRIMITIVE_LIBRARIES) {
      for (const d of topLevelDecls(pieces.libraries[l.type])) expect(names).toContain(d.name);
    }
  });

  it('has no fs_occluder: it never seeds occluders', () => {
    expect(uber.includes('fn fs_occluder')).toBe(false);
  });

  it('drops non-drawable primitive types >= DRAWABLE_PRIM_TYPES (including Light2D = 6) in cull.wgsl and vs_main', () => {
    const cull = readFileSync(new URL('../shaders/cull.wgsl', import.meta.url), 'utf8');
    const numPrimTypes = Number(/const NUM_PRIM_TYPES\s*:\s*u32\s*=\s*(\d+)u;/.exec(cull)?.[1]);
    const drawablePrimTypes = Number(/const DRAWABLE_PRIM_TYPES\s*:\s*u32\s*=\s*(\d+)u;/.exec(cull)?.[1]);
    expect(drawablePrimTypes).toBe(RenderPrimitiveType.Light2D);
    expect(numPrimTypes).toBeGreaterThanOrEqual(drawablePrimTypes + 1);
    expect(cull).toMatch(/rawPrimType >= DRAWABLE_PRIM_TYPES/);
    const vs = functionBody(uber, 'vs_main')!;
    const clamp = /min\(renderMeta\[entityIdx \* 2u \+ 1u\] & PRIM_TYPE_MASK, (\d+)u\)/.exec(vs);
    expect(Number(clamp?.[1])).toBe(RenderPrimitiveType.Light2D);
    for (const l of PRIMITIVE_LIBRARIES) {
      expect(vs).toContain(`case ${l.type}u: { out = ${l.prefix}vs(position, entityIdx); }`);
    }
    expect(vs).toContain('out.primType = primType;');
    expect(vs).not.toMatch(/OCCLUDER_PASS/);
  });

  it('has exactly one default in each switch: culledVertex in vs_main, a returned colour in fs_main', () => {
    const vs = functionBody(uber, 'vs_main')!;
    const fs = functionBody(uber, 'fs_main')!;
    expect(vs.match(/\bdefault\b/g)).toHaveLength(1);
    expect(fs.match(/\bdefault\b/g)).toHaveLength(1);
    expect(/default\s*:?\s*\{([^{}]*)\}/.exec(vs)?.[1].trim()).toBe('return culledVertex();');
    // Not a bare `discard;`: its behaviour is {Next}, and fs_main would not compile.
    expect(/default\s*:?\s*\{([^{}]*)\}/.exec(fs)?.[1].trim()).toMatch(/^color = \w+_fs_body\(in\);$/);
    expect(fs).toMatch(/switch in\.primType \{/);
    for (const l of PRIMITIVE_LIBRARIES) {
      expect(fs).toMatch(new RegExp(`case ${l.type}u(?:, default)?: \\{ color = ${l.prefix}fs_body\\(in\\); \\}`));
    }
    expect(fs.match(/applyPostShade\(in, color\)/g)).toHaveLength(1);
    expect(fs.trim().endsWith('return applyPostShade(in, color);')).toBe(true);
  });

  it('fs_main calls each library fs_body inside the switch and applyPostShade once after it', () => {
    const refs = [...callGraph(uber).get('fs_main')!].sort();
    expect(refs).toEqual(['VertexOutput', 'applyPostShade', ...PRIMITIVE_LIBRARIES.map((l) => `${l.prefix}fs_body`)].sort());
  });

  it('keeps single static auxiliary and MSDF sample call sites to avoid SwiftShader LLVM IR blow-up', () => {
    const prelude = stripComments(pieces.prelude);
    expect(functionBody(prelude, 'applyPostShade')!.match(/\bsampleAuxBatch\(/g)).toHaveLength(1);
    expect(functionBody(prelude, 'applyLighting')!.match(/\bsampleAuxBatch\(/g)).toHaveLength(1);
    expect(functionBody(prelude, 'sampleAuxBatch')!.match(/\bsampleAuxTexLod\(/g)).toHaveLength(1);
    const msdf = stripComments(pieces.libraries[RenderPrimitiveType.SDFGlyph]);
    expect(functionBody(msdf, 'msdf_sampleSds')!.match(/\bsampleTier\(/g)).toHaveLength(1);
    expect(functionBody(msdf, 'msdf_fs_body')!.match(/\bsampleTier\(/g)).toBeNull();
  });
});

describe('library contract', () => {
  it.each(PRIMITIVE_LIBRARIES.map((l) => [l.name, l] as const))('%s: prefixed names, the four functions, no binding, entry point, directive or lighting', (_name, l) => {
    const lib = pieces.libraries[l.type];
    const p = l.prefix;
    const decls = topLevelDecls(lib);
    expect(decls.length).toBeGreaterThanOrEqual(4);
    expect(decls.map((d) => d.name).filter((n) => !hasPrefix(n, p))).toEqual([]);

    const code = stripComments(lib);
    expect(code).toMatch(new RegExp(`\\bfn ${p}vs\\(position: vec3f, entityIdx: u32\\) -> VertexOutput \\{`));
    expect(code).toMatch(new RegExp(`\\bfn ${p}fs\\(in: VertexOutput\\) -> vec4f \\{`));
    expect(code).toMatch(new RegExp(`\\bfn ${p}occluder\\(in: VertexOutput\\) -> vec4f \\{`));
    expect(code).toMatch(new RegExp(`\\bfn ${p}shade\\(in: VertexOutput\\) -> vec4f \\{`));

    expect(bindingDecls(lib)).toEqual([]);
    expect(code).not.toMatch(/@(?:group|binding)\s*\(/);
    expect(code).not.toMatch(/@(?:vertex|fragment|compute)\b/);
    expect(directives(lib)).toEqual([]);
    expect(code).not.toMatch(/^\s*(?:enable|requires|diagnostic)\b/m);
    expect(code).not.toMatch(new RegExp(`\\b(?:${GROUP2_NAMES.join('|')})\\b`));
  });

  it.each([['prelude', pieces.prelude], ...PRIMITIVE_LIBRARIES.map((l) => [l.name, pieces.libraries[l.type]])])(
    '%s never contains "fn fs_occluder", not even in a comment', (_name, src) => {
      // OccluderSeedStage takes any module containing that text for a caster.
      expect(src.includes('fn fs_occluder')).toBe(false);
    },
  );

  it('the prelude declares no entry point and no directive', () => {
    expect(stripComments(pieces.prelude)).not.toMatch(/@(?:vertex|fragment|compute)\b/);
    expect(directives(pieces.prelude)).toEqual([]);
  });

  it.each(PRIMITIVE_LIBRARIES.map((l) => [l.name, l] as const))('%s: only <prefix>fs may call applyPostShade (and none calls applyLighting directly), and only if lit', (_name, l) => {
    const graph = callGraph(typeModules[l.type]);
    for (const d of topLevelDecls(pieces.libraries[l.type]).filter((x) => x.kind === 'fn')) {
      const callsPost = graph.get(d.name)!.has('applyPostShade');
      const callsLight = graph.get(d.name)!.has('applyLighting');
      expect(callsPost, `${d.name} applyPostShade`).toBe(d.name === `${l.prefix}fs` && l.lit);
      expect(callsLight, `${d.name} applyLighting`).toBe(false);
    }
  });
});

describe('no local or parameter shadows a module-scope name', () => {
  it.each(allModules)('%s', (_label, module) => {
    const globals = new Set(topLevelDecls(module).map((d) => d.name));
    const clashes = localNames(module).filter((l) => globals.has(l.name)).map((l) => `${l.fn}: ${l.kind} ${l.name}`);
    expect(clashes).toEqual([]);
  });

  it('catches one (the check is not vacuous)', () => {
    const bad = { ...pieces, libraries: { ...pieces.libraries, 0: `${pieces.libraries[0]}\nfn quad_extra(lighting: f32) -> f32 { let camera = lighting; return camera; }\n` } };
    const module = composeTypeModule(bad, 0);
    const globals = new Set(topLevelDecls(module).map((d) => d.name));
    expect(localNames(module).filter((l) => globals.has(l.name)).map((l) => l.name)).toEqual(['lighting', 'camera']);
  });
});

describe('group 2 (the light buffer) is reached from fs_main only, and only by lit types', () => {
  it('takes the group-2 names from the prelude declarations', () => {
    expect(bindingDecls(pieces.prelude).filter((b) => b.group === 2)).toHaveLength(3);
    expect(GROUP2_NAMES).toContain('lightGroupOf');
  });

  it.each(PRIMITIVE_LIBRARIES.map((l) => [l.name, l] as const))('%s module', (_name, l) => {
    const module = typeModules[l.type];
    const fromFs = reachableFrom(module, 'fs_main');
    if (l.lit) for (const name of GROUP2_NAMES) expect(fromFs.has(name), name).toBe(true);
    else for (const name of GROUP2_NAMES) expect(fromFs.has(name), name).toBe(false);
    for (const entry of ['fs_occluder', 'vs_main']) {
      const reached = reachableFrom(module, entry);
      expect(GROUP2_NAMES.filter((n) => reached.has(n)), entry).toEqual([]);
    }
  });

  it.each(PRIMITIVE_LIBRARIES.map((l) => [l.name, l] as const))('uber case %s', (_name, l) => {
    const reached = reachableFrom(uber, `${l.prefix}fs`);
    expect(GROUP2_NAMES.some((n) => reached.has(n))).toBe(l.lit);
  });

  it('uber vs_main', () => {
    const reached = reachableFrom(uber, 'vs_main');
    expect(GROUP2_NAMES.filter((n) => reached.has(n))).toEqual([]);
  });
});

// Every binding an entry point reaches must be in the layout of the pipeline
// that runs it, with that stage visible. WebGPU reports a miss only when the
// pipeline is created, which no headless test sees.
type Layout = Map<number, Map<number, number>>;
function layoutOf(groups: Array<Array<{ binding: number; visibility: number }>>): Layout {
  return new Map(groups.map((entries, group) => [group, new Map(entries.map((e) => [e.binding, e.visibility]))]));
}
// ForwardPass's group 2 (forward-pass.ts setup): three FRAGMENT-only entries.
// forward-pass.test.ts ('group 2 is texture, filtering sampler, uniform') pins
// the pass side; this pins the shader side against the same visibility.
const forwardGroup2 = [0, 1, 2].map((binding) => ({ binding, visibility: GPUShaderStage.FRAGMENT }));
const forwardGroup3 = [0, 1, 2, 3].map((binding) => ({ binding, visibility: GPUShaderStage.FRAGMENT }));
const FORWARD_LAYOUT = layoutOf([primitiveGroup0LayoutEntries(), textureTierLayoutEntries(), forwardGroup2, forwardGroup3]);
const OCCLUDER_LAYOUT = layoutOf([primitiveGroup0LayoutEntries(), textureTierLayoutEntries()]);

function bindingViolations(module: string, entry: string, stage: number, layout: Layout): string[] {
  const reached = reachableFrom(module, entry);
  return bindingDecls(module).filter((b) => reached.has(b.name)).flatMap((b) => {
    const visibility = layout.get(b.group)?.get(b.binding);
    if (visibility === undefined) return [`${entry} reaches ${b.name} (group ${b.group}, binding ${b.binding}): not in the layout`];
    if ((visibility & stage) === 0) return [`${entry} reaches ${b.name}: not visible to its stage`];
    return [];
  });
}

describe('bindings against the pipeline layouts', () => {
  it.each(PRIMITIVE_LIBRARIES.map((l) => [l.name, l.type] as const))('%s module: ForwardPass (groups 0-2) and occluder (groups 0-1)', (_name, type) => {
    const module = typeModules[type];
    expect(bindingViolations(module, 'vs_main', GPUShaderStage.VERTEX, FORWARD_LAYOUT)).toEqual([]);
    expect(bindingViolations(module, 'fs_main', GPUShaderStage.FRAGMENT, FORWARD_LAYOUT)).toEqual([]);
    expect(bindingViolations(module, 'vs_main', GPUShaderStage.VERTEX, OCCLUDER_LAYOUT)).toEqual([]);
    expect(bindingViolations(module, 'fs_occluder', GPUShaderStage.FRAGMENT, OCCLUDER_LAYOUT)).toEqual([]);
    // Not vacuous: the vertex stage reads the camera and the transforms.
    expect(reachableFrom(module, 'vs_main').has('camera')).toBe(true);
  });

  it('uber module: ForwardPass (groups 0-2)', () => {
    expect(bindingViolations(uber, 'vs_main', GPUShaderStage.VERTEX, FORWARD_LAYOUT)).toEqual([]);
    expect(bindingViolations(uber, 'fs_main', GPUShaderStage.FRAGMENT, FORWARD_LAYOUT)).toEqual([]);
  });

  it('catches group 2 reached from fs_occluder, and the camera read in a fragment', () => {
    const lit = `${pieces.libraries[0]}\nfn quad_extra(in: VertexOutput) -> vec4f { return applyLighting(in, vec4f(camera.viewportWidth)); }\n`;
    const bad = { ...pieces, libraries: { ...pieces.libraries, 0: lit.replace('occluderSeed(in, quad_shade(in).a)', 'occluderSeed(in, quad_extra(in).a)') } };
    const module = composeTypeModule(bad, 0);
    const violations = bindingViolations(module, 'fs_occluder', GPUShaderStage.FRAGMENT, OCCLUDER_LAYOUT);
    expect(violations.some((v) => v.includes('lightBuffer'))).toBe(true);
    expect(violations.some((v) => v.includes('camera') && v.includes('stage'))).toBe(true);
  });
});

describe('fragment-only operations stay out of the vertex stage', () => {
  it.each(allModules)('%s', (_label, module) => {
    const fns = ['vs_main', ...reachableFrom(module, 'vs_main')].filter((n) => functionBody(module, n) !== null);
    const offenders = fns.filter((n) => /\bdiscard\b|\b(?:dpdx|dpdy|fwidth)(?:Coarse|Fine)?\s*\(|\btextureSample\s*\(/.test(functionBody(module, n)!));
    expect(offenders).toEqual([]);
  });
});

describe('coverage: a primitive casts exactly what it draws', () => {
  it.each(PRIMITIVE_LIBRARIES.map((l) => [l.name, l] as const))('%s: fs_body and occluder both sample before any branch', (_name, l) => {
    const module = typeModules[l.type];
    const target = l.name === 'msdf-text' ? 'msdf_sampleSds' : `${l.prefix}shade`;
    for (const [fn, expected] of [[`${l.prefix}fs_body`, target], [`${l.prefix}occluder`, `${l.prefix}shade`]] as const) {
      expect(reachableFrom(module, fn).has(expected), fn).toBe(true);
      // shade / sampleSds holds the derivatives/sampling: called before any branch,
      // it runs in uniform control flow in the per-type module.
      const body = functionBody(module, fn)!;
      const call = body.indexOf(`${expected}(`);
      expect(call, fn).toBeGreaterThanOrEqual(0);
      expect(call, fn).toBeLessThan(indexOrInfinity(body.search(BRANCH)));
    }
  });
});

describe('behaviour kept from the six shaders', () => {
  it('line_shade takes fwidth(in.uv.y) before any branch', () => {
    const body = functionBody(typeModules[RenderPrimitiveType.Line], 'line_shade')!;
    const derivative = body.search(/fwidth\(\s*in\.uv\.y\s*\)/);
    expect(derivative).toBeGreaterThanOrEqual(0);
    expect(derivative).toBeLessThan(indexOrInfinity(body.search(BRANCH)));
  });

  it('msdf_shade samples the tier RAW: sampleTier, never sampleTierOrWhite', () => {
    const module = typeModules[RenderPrimitiveType.SDFGlyph];
    const calls = callGraph(module).get('msdf_shade')!;
    expect(calls.has('sampleTier')).toBe(true);
    expect(calls.has('sampleTierOrWhite')).toBe(false);
    expect(reachableFrom(module, 'fs_main').has('sampleTierOrWhite')).toBe(false);
  });

  it('quad, line and bezier answer packed index 0 white; gradient and box shadow never sample', () => {
    const answersWhite = (l: (typeof PRIMITIVE_LIBRARIES)[number]) => {
      const r = reachableFrom(typeModules[l.type], `${l.prefix}shade`);
      return r.has('sampleTierOrWhiteLod') || r.has('sampleTierOrWhiteGrad');
    };
    const samples = (l: (typeof PRIMITIVE_LIBRARIES)[number]) => {
      const r = reachableFrom(typeModules[l.type], `${l.prefix}shade`);
      return r.has('sampleTierLod') || r.has('sampleTierGrad');
    };
    expect(PRIMITIVE_LIBRARIES.filter(answersWhite).map((l) => l.name)).toEqual(['quad', 'line', 'bezier']);
    expect(PRIMITIVE_LIBRARIES.filter(samples).map((l) => l.name)).toEqual(['quad', 'line', 'msdf-text', 'bezier']);
  });

  it('line_vs computes transparent from renderMeta bit 8 and keeps edgeScale perspective-interpolated', () => {
    const vs = functionBody(typeModules[RenderPrimitiveType.Line], 'line_vs')!;
    expect(vs).toContain('out.transparent = select(0u, 1u, (renderMeta[entityIdx * 2u + 1u] & TRANSPARENT_BIT) != 0u);');
    expect(vs).toMatch(/OCCLUDER_PASS/);
    const output = /struct VertexOutput \{([\s\S]*?)\}/.exec(stripComments(pieces.prelude))![1];
    expect(output).toMatch(/@location\(6\) edgeScale: f32,/);
    expect(output).toMatch(/@location\(7\) @interpolate\(flat\) transparent: u32,/);
    expect(output).toMatch(/@location\(8\) @interpolate\(flat\) primType: u32,/);
  });
});

// Minimal WGSL-subset interpreter to evaluate pure f32/vec2f math functions in
// box-shadow.wgsl on CPU so tests fail if the WGSL itself regresses.
type WgslVal = number | [number, number];
function evalWgslBoxShadow2d(
  src: string,
  uv: [number, number],
  rectSize: [number, number],
  cornerRadius: number,
  blur: number,
  fwidthD = 0.002,
): number {
  const code = stripComments(src);
  const fns = new Map<string, { params: string[]; body: string }>();
  for (const decl of topLevelDecls(code).filter((d) => d.kind === 'fn')) {
    const body = functionBody(code, decl.name);
    if (!body) continue;
    const sigMatch = new RegExp(`\\bfn\\s+${decl.name}\\s*\\(([^)]*)\\)`).exec(code);
    const params = (sigMatch?.[1] ?? '')
      .split(',')
      .map((p) => p.trim().split(':')[0]?.trim())
      .filter((p): p is string => Boolean(p));
    fns.set(decl.name, { params, body });
  }

  const isVec = (v: WgslVal): v is [number, number] => Array.isArray(v);
  const vecMap2 = (a: WgslVal, b: WgslVal, op: (x: number, y: number) => number): WgslVal => {
    if (!isVec(a) && !isVec(b)) return op(a, b);
    const va: [number, number] = isVec(a) ? a : [a, a];
    const vb: [number, number] = isVec(b) ? b : [b, b];
    return [op(va[0], vb[0]), op(va[1], vb[1])];
  };
  const vecMap1 = (a: WgslVal, op: (x: number) => number): WgslVal => (isVec(a) ? [op(a[0]), op(a[1])] : op(a));
  const num = (v: WgslVal): number => {
    if (isVec(v)) throw new Error('Expected scalar f32, got vec2f');
    return v;
  };

  const builtins: Record<string, (...args: WgslVal[]) => WgslVal> = {
    vec2f: (x = 0, y?: WgslVal) => (y === undefined ? [num(x), num(x)] : [num(x), num(y)]),
    f32: (x) => num(x),
    abs: (x) => vecMap1(x, Math.abs),
    sign: (x) => vecMap1(x, Math.sign),
    min: (a, b) => vecMap2(a, b, Math.min),
    max: (a, b) => vecMap2(a, b, Math.max),
    clamp: (x, lo, hi) => vecMap2(vecMap2(x, lo, Math.max), hi, Math.min),
    sqrt: (x) => vecMap1(x, Math.sqrt),
    exp: (x) => vecMap1(x, Math.exp),
    length: (v) => (isVec(v) ? Math.hypot(v[0], v[1]) : Math.abs(v)),
    smoothstep: (e0, e1, x) => {
      const a = num(e0);
      const b = num(e1);
      const t = Math.max(0, Math.min(1, (num(x) - a) / (b - a)));
      return t * t * (3 - 2 * t);
    },
    select: (f, t, cond) => (num(cond) !== 0 ? t : f),
    fwidth: () => fwidthD,
  };

  type Tok = { kind: 'num' | 'id' | 'op'; val: string };
  const tokenize = (s: string): Tok[] => {
    const out: Tok[] = [];
    let i = 0;
    while (i < s.length) {
      if (/\s/.test(s[i])) { i++; continue; }
      const two = s.slice(i, i + 2);
      if (['<=', '>=', '==', '!=', '++', '+=', '&&', '||'].includes(two)) {
        out.push({ kind: 'op', val: two }); i += 2; continue;
      }
      const numMatch = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?[fu]?/.exec(s.slice(i));
      if (numMatch && (/\d/.test(s[i]) || (s[i] === '.' && /\d/.test(s[i + 1] ?? '')))) {
        out.push({ kind: 'num', val: numMatch[0].replace(/[fu]$/, '') });
        i += numMatch[0].length;
        continue;
      }
      const idMatch = /^[A-Za-z_]\w*/.exec(s.slice(i));
      if (idMatch) { out.push({ kind: 'id', val: idMatch[0] }); i += idMatch[0].length; continue; }
      out.push({ kind: 'op', val: s[i] });
      i++;
    }
    return out;
  };

  const runFn = (name: string, args: WgslVal[]): WgslVal => {
    const fn = fns.get(name);
    if (!fn) throw new Error(`Unknown WGSL function: ${name}`);
    const env = new Map<string, WgslVal>();
    fn.params.forEach((p, idx) => env.set(p, args[idx]));
    const toks = tokenize(fn.body);
    let pos = 0;
    const peek = () => toks[pos];
    const next = () => toks[pos++];
    const expect = (v: string) => {
      const t = next();
      if (!t || t.val !== v) throw new Error(`Expected '${v}', got '${t?.val}' in ${name}`);
    };

    const parseExpr = (): WgslVal => parseOr();
    const parseOr = (): WgslVal => {
      let v = parseAnd();
      while (peek()?.val === '||') { next(); const r = parseAnd(); v = (num(v) !== 0 || num(r) !== 0) ? 1 : 0; }
      return v;
    };
    const parseAnd = (): WgslVal => {
      let v = parseCmp();
      while (peek()?.val === '&&') { next(); const r = parseCmp(); v = (num(v) !== 0 && num(r) !== 0) ? 1 : 0; }
      return v;
    };
    const parseCmp = (): WgslVal => {
      let v = parseAdd();
      while (['<', '>', '<=', '>=', '==', '!='].includes(peek()?.val ?? '')) {
        const op = next().val;
        const r = parseAdd();
        const a = num(v);
        const b = num(r);
        v = (op === '<' ? a < b : op === '>' ? a > b : op === '<=' ? a <= b : op === '>=' ? a >= b : op === '==' ? a === b : a !== b) ? 1 : 0;
      }
      return v;
    };
    const parseAdd = (): WgslVal => {
      let v = parseMul();
      while (peek()?.val === '+' || peek()?.val === '-') {
        const op = next().val;
        const r = parseMul();
        v = op === '+' ? vecMap2(v, r, (a, b) => a + b) : vecMap2(v, r, (a, b) => a - b);
      }
      return v;
    };
    const parseMul = (): WgslVal => {
      let v = parseUnary();
      while (peek()?.val === '*' || peek()?.val === '/') {
        const op = next().val;
        const r = parseUnary();
        v = op === '*' ? vecMap2(v, r, (a, b) => a * b) : vecMap2(v, r, (a, b) => a / b);
      }
      return v;
    };
    const parseUnary = (): WgslVal => {
      if (peek()?.val === '-') { next(); return vecMap1(parseUnary(), (x) => -x); }
      if (peek()?.val === '!') { next(); return num(parseUnary()) === 0 ? 1 : 0; }
      return parsePostfix();
    };
    const parsePostfix = (): WgslVal => {
      let v = parsePrimary();
      while (peek()?.val === '.') {
        next();
        const field = next().val;
        if (!isVec(v)) throw new Error(`Member .${field} on scalar`);
        v = field === 'x' ? v[0] : field === 'y' ? v[1] : (() => { throw new Error(`.${field}`); })();
      }
      return v;
    };
    const parsePrimary = (): WgslVal => {
      const t = next();
      if (!t) throw new Error(`Unexpected EOF in ${name}`);
      if (t.kind === 'num') return Number(t.val);
      if (t.val === '(') { const v = parseExpr(); expect(')'); return v; }
      if (t.kind === 'id') {
        if (t.val === 'true') return 1;
        if (t.val === 'false') return 0;
        if (peek()?.val === '(') {
          next();
          const callArgs: WgslVal[] = [];
          if (peek()?.val !== ')') {
            do { callArgs.push(parseExpr()); } while (peek()?.val === ',' && next());
          }
          expect(')');
          if (builtins[t.val]) return builtins[t.val](...callArgs);
          return runFn(t.val, callArgs);
        }
        if (!env.has(t.val)) throw new Error(`Unbound identifier ${t.val} in ${name}`);
        return env.get(t.val)!;
      }
      throw new Error(`Unexpected token '${t.val}' in ${name}`);
    };

    const execBlock = (): WgslVal | undefined => {
      while (pos < toks.length && peek()?.val !== '}') {
        const res = execStmt();
        if (res !== undefined) return res;
      }
      return undefined;
    };
    const skipTypeAnnotation = () => {
      if (peek()?.val === ':') { next(); next(); }
    };
    const execStmt = (): WgslVal | undefined => {
      const t = peek();
      if (!t) return undefined;
      if (t.val === '{') {
        next();
        const res = execBlock();
        expect('}');
        return res;
      }
      if (t.val === 'return') { next(); const v = parseExpr(); expect(';'); return v; }
      if (t.val === 'let' || t.val === 'var') {
        next();
        const varName = next().val;
        skipTypeAnnotation();
        expect('=');
        env.set(varName, parseExpr());
        expect(';');
        return undefined;
      }
      if (t.val === 'if') {
        next(); expect('(');
        const cond = num(parseExpr()) !== 0;
        expect(')');
        if (cond) {
          const res = execStmt();
          if (peek()?.val === 'else') {
            next();
            skipStmt();
          }
          return res;
        }
        skipStmt();
        if (peek()?.val === 'else') { next(); return execStmt(); }
        return undefined;
      }
      if (t.val === 'for') {
        next(); expect('(');
        if (peek()?.val === 'var') {
          next();
          const varName = next().val;
          skipTypeAnnotation();
          expect('=');
          env.set(varName, parseExpr());
        }
        expect(';');
        const condPos = pos;
        const evalCond = () => {
          pos = condPos;
          const c = num(parseExpr()) !== 0;
          expect(';');
          return c;
        };
        while (toks[pos]?.val !== ';') pos++;
        pos++;
        const stepPos = pos;
        let depth = 0;
        while (pos < toks.length && (toks[pos].val !== ')' || depth > 0)) {
          if (toks[pos].val === '(') depth++;
          else if (toks[pos].val === ')') depth--;
          pos++;
        }
        expect(')');
        const bodyPos = pos;
        let endBodyPos = pos;
        {
          let bDepth = 0;
          do {
            if (toks[endBodyPos].val === '{') bDepth++;
            else if (toks[endBodyPos].val === '}') bDepth--;
            endBodyPos++;
          } while (endBodyPos < toks.length && bDepth > 0);
        }
        while (evalCond()) {
          pos = bodyPos;
          const res = execStmt();
          if (res !== undefined) return res;
          pos = stepPos;
          const id = next().val;
          if (peek()?.val === '++') { next(); env.set(id, num(env.get(id)!) + 1); }
          else if (peek()?.val === '+=') { next(); env.set(id, vecMap2(env.get(id)!, parseExpr(), (a, b) => a + b)); }
        }
        pos = endBodyPos;
        return undefined;
      }
      if (t.kind === 'id') {
        const id = next().val;
        const op = next().val;
        if (op === '=') { env.set(id, parseExpr()); expect(';'); return undefined; }
        if (op === '+=') { env.set(id, vecMap2(env.get(id)!, parseExpr(), (a, b) => a + b)); expect(';'); return undefined; }
      }
      throw new Error(`Unsupported statement starting with '${t.val}' in ${name}`);
    };
    const skipStmt = () => {
      if (peek()?.val === '{') {
        next();
        let depth = 1;
        while (pos < toks.length && depth > 0) {
          const v = next().val;
          if (v === '{') depth++;
          else if (v === '}') depth--;
        }
        return;
      }
      while (pos < toks.length && next().val !== ';') { /* skip */ }
    };

    const res = execBlock();
    if (res === undefined) throw new Error(`Missing return in ${name}`);
    return res;
  };

  return num(runFn('boxshadow_box2d', [uv, rectSize, cornerRadius, blur]));
}

describe('boxshadow_box2d', () => {
  const boxShadowLib = pieces.libraries[RenderPrimitiveType.BoxShadow];

  it('does not shrink half by cornerRadius in the blurred branch and uses rounded Y-quadrature', () => {
    const body = stripComments(functionBody(boxShadowLib, 'boxshadow_box2d')!);
    const blurBranchStart = body.indexOf('if (sigma < 0.001)');
    expect(blurBranchStart).toBeGreaterThanOrEqual(0);
    const blurBranch = body.slice(blurBranchStart);
    expect(blurBranch).not.toMatch(/rectSize\s*\*\s*0\.5\s*-\s*(?:cornerRadius|r)\b/);
    expect(body).toMatch(/clamp\s*\(\s*cornerRadius\s*,\s*0\.0\s*,\s*min\s*\(\s*rectSize\.x\s*,\s*rectSize\.y\s*\)\s*\*\s*0\.5\s*\)/);
    expect(boxShadowLib).toMatch(/\bfn\s+boxshadow_rounded_x\s*\(/);
    expect(blurBranch).toContain('boxshadow_rounded_x(');
    expect(blurBranch).toMatch(/3\.0\s*\*\s*sigma/);
  });

  it('applies fwidth(d) anti-aliasing in uniform control flow on the sharp branch', () => {
    const body = stripComments(functionBody(boxShadowLib, 'boxshadow_box2d')!);
    const fwidthIdx = body.search(/\bfwidth\s*\(\s*d\s*\)/);
    const branchIdx = body.search(BRANCH);
    expect(fwidthIdx).toBeGreaterThanOrEqual(0);
    expect(fwidthIdx).toBeLessThan(indexOrInfinity(branchIdx));
    expect(body).toMatch(/\bsmoothstep\s*\(/);
  });

  it('computes non-zero coverage for circular and pill blurred shadows', () => {
    // Circle: rectSize=(2,2), cornerRadius=1, blur=0.5 (previously alpha(0,0) == 0.0)
    const center = evalWgslBoxShadow2d(boxShadowLib, [0, 0], [2, 2], 1, 0.5);
    expect(center).toBeGreaterThan(0.2);
    expect(center).toBeGreaterThan(0.95);
    const axisEdge = evalWgslBoxShadow2d(boxShadowLib, [1, 0], [2, 2], 1, 0.5);
    expect(axisEdge).toBeGreaterThan(0.35);
    expect(axisEdge).toBeLessThan(0.55);
    const corner = evalWgslBoxShadow2d(boxShadowLib, [1, 1], [2, 2], 1, 0.5);
    expect(corner).toBeLessThan(0.1);
    const outside = evalWgslBoxShadow2d(boxShadowLib, [2, 0], [2, 2], 1, 0.5);
    expect(outside).toBeLessThan(0.01);

    // Pill: rectSize=(4,2), cornerRadius=1, blur=0.5
    expect(evalWgslBoxShadow2d(boxShadowLib, [0, 0], [4, 2], 1, 0.5)).toBeGreaterThan(0.95);
    expect(evalWgslBoxShadow2d(boxShadowLib, [2, 0], [4, 2], 1, 0.5)).toBeGreaterThan(0.35);
    expect(evalWgslBoxShadow2d(boxShadowLib, [2, 1], [4, 2], 1, 0.5)).toBeLessThan(0.1);

    // Clamps cornerRadius > min(w,h)/2 to a circle
    const clamped = evalWgslBoxShadow2d(boxShadowLib, [0, 0], [2, 2], 5, 0.5);
    expect(clamped).toBeCloseTo(center, 5);
  });

  it('anti-aliases the sharp branch (sigma < 0.001) using fwidth(d)', () => {
    expect(evalWgslBoxShadow2d(boxShadowLib, [0, 0], [2, 2], 1, 0, 0.02)).toBe(1);
    expect(evalWgslBoxShadow2d(boxShadowLib, [1.1, 0], [2, 2], 1, 0, 0.02)).toBe(0);
    expect(evalWgslBoxShadow2d(boxShadowLib, [0.8, 0.8], [2, 2], 1, 0, 0.02)).toBe(0);
    // Exactly on the boundary d == 0: smoothstep(-aa, aa, 0) = 0.5 -> alpha = 0.5
    expect(evalWgslBoxShadow2d(boxShadowLib, [1, 0], [2, 2], 1, 0, 0.02)).toBeCloseTo(0.5, 5);
    // Just outside boundary within AA half-width (d = 0.005, aa = 0.01): strictly in (0, 0.5)
    const softOuter = evalWgslBoxShadow2d(boxShadowLib, [1.005, 0], [2, 2], 1, 0, 0.02);
    expect(softOuter).toBeGreaterThan(0);
    expect(softOuter).toBeLessThan(0.5);
  });
});

// Evaluate msdf_shade's actual WGSL math (with mocked sampleTier / dpdx / dpdy)
// so tests catch NaN division on degenerate quads or missing unitRange clamps.
function evalWgslMsdfShade(
  src: string,
  opts: {
    prim4: number;
    msdf: [number, number, number];
    dpdxUv: [number, number];
    dpdyUv: [number, number];
    color?: [number, number, number];
  },
): [number, number, number, number] | 'discard' {
  const code = stripComments(src);
  const medianBody = functionBody(code, 'msdf_median3')!;
  const shadeBody = functionBody(code, 'msdf_shade')!;
  const color = opts.color ?? [1, 1, 1];
  const primParams = [0, 0, 1, 1, opts.prim4, color[0], color[1], color[2]];

  const evalMedian = (r: number, g: number, b: number): number => {
    const fn = new Function('r', 'g', 'b', 'min', 'max', medianBody.replace(/\breturn\b/, 'return ')) as (
      r: number, g: number, b: number, min: typeof Math.min, max: typeof Math.max,
    ) => number;
    return fn(r, g, b, Math.min, Math.max);
  };

  // Transpile the small WGSL subset of msdf_shade into JS while preserving
  // exact arithmetic (including 0 / 0 -> NaN) and control flow.
  const jsBody = shadeBody
    .replace(/\blet\s+/g, 'const ')
    .replace(/\b(\d+)u\b/g, '$1')
    .replace(/\bin\b/g, 'vIn')
    .replace(/\bdiscard\s*;/g, "return 'discard';")
    .replace(/dpdx\(vIn\.uv\.x\)/g, String(opts.dpdxUv[0]))
    .replace(/dpdy\(vIn\.uv\.x\)/g, String(opts.dpdyUv[0]))
    .replace(/dpdx\(vIn\.uv\.y\)/g, String(opts.dpdxUv[1]))
    .replace(/dpdy\(vIn\.uv\.y\)/g, String(opts.dpdyUv[1]))
    .replace(
      /return vec4f\(linRgb \* (select\([^)]+\)), ([^)]+)\);/,
      'const _s = $1; return [linRgb[0] * _s, linRgb[1] * _s, linRgb[2] * _s, $2];',
    );

  const vec2f = (x: number, y = x): { x: number; y: number } => ({ x, y });
  const vec3f = (r: number, g = r, b = r): [number, number, number] => [r, g, b];
  const vec4f = (rgbOrR: number | [number, number, number], gOrA?: number, b?: number, a?: number): [number, number, number, number] => {
    if (Array.isArray(rgbOrR)) {
      return [rgbOrR[0], rgbOrR[1], rgbOrR[2], gOrA ?? 1];
    }
    return [rgbOrR, gOrA ?? rgbOrR, b ?? rgbOrR, a ?? rgbOrR];
  };
  const select = <T>(falseVal: T, trueVal: T, cond: boolean): T => (cond ? trueVal : falseVal);
  const srgbToLinear = (c: [number, number, number]): [number, number, number] => [
    srgbToLinearScalar(c[0]),
    srgbToLinearScalar(c[1]),
    srgbToLinearScalar(c[2]),
  ];
  const length = (v: { x: number; y: number }) => Math.hypot(v.x, v.y);
  const clamp = (x: number, lo: number, hi: number) => Math.min(Math.max(x, lo), hi);
  const sampleTier = () => ({ r: opts.msdf[0], g: opts.msdf[1], b: opts.msdf[2] });
  const entityAlpha = () => 1;
  const msdf_median3 = evalMedian;
  const inVertex = {
    entityIdx: 0,
    transparent: 0,
    uv: { x: opts.dpdxUv[0], y: opts.dpdxUv[1] },
  };

  const fn = new Function(
    'vIn',
    'primParams',
    'sampleTier',
    'entityAlpha',
    'msdf_median3',
    'vec2f',
    'vec3f',
    'vec4f',
    'select',
    'srgbToLinear',
    'length',
    'max',
    'min',
    'clamp',
    jsBody,
  ) as (
    inV: typeof inVertex,
    pp: number[],
    st: typeof sampleTier,
    ea: typeof entityAlpha,
    m3: typeof msdf_median3,
    v2: typeof vec2f,
    v3: typeof vec3f,
    v4: typeof vec4f,
    sel: typeof select,
    s2l: typeof srgbToLinear,
    len: typeof length,
    mx: typeof Math.max,
    mn: typeof Math.min,
    cl: typeof clamp,
  ) => [number, number, number, number] | 'discard';

  return fn(
    inVertex,
    primParams,
    sampleTier,
    entityAlpha,
    msdf_median3,
    vec2f,
    vec3f,
    vec4f,
    select,
    srgbToLinear,
    length,
    Math.max,
    Math.min,
    clamp,
  );
}

describe('msdf_shade', () => {
  const msdfLib = pieces.libraries[RenderPrimitiveType.SDFGlyph];

  it('documents primParams[4] as unitRange = distanceRange / atlasSize', () => {
    expect(msdfLib).toMatch(/\[4\]\s*=\s*unitRange\b[^\n]*unitRange\s*=\s*distanceRange\s*\/\s*atlasSize/);
  });

  it('clamps unitRange with max(primParams[...], 1e-4) and avgScreenTexSize with max(..., 1e-6)', () => {
    const body = stripComments(functionBody(msdfLib, 'msdf_shade')!);
    expect(body).toMatch(/\blet\s+unitRange\s*=\s*max\s*\(\s*primParams\s*\[\s*base\s*\+\s*4u\s*\]\s*,\s*1e-4\s*\)\s*;/);
    expect(body).toMatch(/\blet\s+avgScreenTexSize\s*=\s*max\s*\(\s*0\.5\s*\*\s*\(\s*screenTexSize\.x\s*\+\s*screenTexSize\.y\s*\)\s*,\s*1e-6\s*\)\s*;/);
  });

  it('produces finite non-NaN opacity on degenerate quads (dpdx == 0, dpdy == 0) and clamps zero unitRange', () => {
    // At sd == 0.5 with zero screen-space derivatives, 0.0 / 0.0 would yield NaN without max(..., 1e-6).
    const atEdge = evalWgslMsdfShade(msdfLib, {
      prim4: 4 / 512,
      msdf: [0.5, 0.5, 0.5],
      dpdxUv: [0, 0],
      dpdyUv: [0, 0],
    });
    expect(atEdge).not.toBe('discard');
    if (atEdge !== 'discard') {
      expect(Number.isFinite(atEdge[3])).toBe(true);
      expect(atEdge[3]).toBeCloseTo(0.5, 5);
    }

    // With primParams[4] == 0 and sd > 0.5 on a degenerate quad, max(primParams[4], 1e-4) drives opacity to 1.0.
    const zeroRange = evalWgslMsdfShade(msdfLib, {
      prim4: 0,
      msdf: [0.8, 0.8, 0.8],
      dpdxUv: [0, 0],
      dpdyUv: [0, 0],
    });
    expect(zeroRange).not.toBe('discard');
    if (zeroRange !== 'discard') {
      expect(Number.isFinite(zeroRange[3])).toBe(true);
      expect(zeroRange[3]).toBeCloseTo(1.0, 5);
    }
  });
});

function evalWgslQuadTint(src: string, tintSlots: [number, number, number, number]): [number, number, number, number] {
  const shadeBody = stripComments(functionBody(src, 'quad_shade')!);
  const start = shadeBody.indexOf('let tintR');
  const tintLinIdx = shadeBody.indexOf('let tintLin', start);
  const colorIdx = shadeBody.indexOf('let texColor', start);
  const end = tintLinIdx >= 0 ? tintLinIdx : (colorIdx >= 0 ? colorIdx : shadeBody.indexOf('return ', start));
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const tintSnippet = shadeBody
    .slice(start, end)
    .replace(/\blet\s+/g, 'const ')
    .replace(/\b(\d+)u\b/g, '$1');
  const primParams = [0, 0, 1, 1, ...tintSlots];
  const vec4f = (r: number, g = r, b = r, a = r): [number, number, number, number] => [r, g, b, a];
  const select = <T>(falseVal: T, trueVal: T, cond: boolean): T => (cond ? trueVal : falseVal);
  const fn = new Function('base', 'primParams', 'vec4f', 'select', 'max', `${tintSnippet}\nreturn tint;`) as (
    b: number, pp: number[], v4: typeof vec4f, sel: typeof select, mx: typeof Math.max,
  ) => [number, number, number, number];
  return fn(0, primParams, vec4f, select, Math.max);
}

describe('quad_shade', () => {
  const quadLib = pieces.libraries[RenderPrimitiveType.Quad];

  it('clamps tintA with max(tintA, 0.0) so (0, 0, 0, -1) decodes to (0, 0, 0, 0) while uninitialized [0, 0, 0, 0] stays (1, 1, 1, 1)', () => {
    const body = stripComments(functionBody(quadLib, 'quad_shade')!);
    expect(body).toMatch(/vec4f\s*\(\s*tintR\s*,\s*tintG\s*,\s*tintB\s*,\s*max\s*\(\s*tintA\s*,\s*0\.0\s*\)\s*\)/);

    expect(evalWgslQuadTint(quadLib, [0, 0, 0, 0])).toEqual([1, 1, 1, 1]);
    expect(evalWgslQuadTint(quadLib, [0, 0, 0, -1])).toEqual([0, 0, 0, 0]);
    expect(evalWgslQuadTint(quadLib, [0.5, 0.25, 1, 0.4])).toEqual([0.5, 0.25, 1, 0.4]);
    expect(evalWgslQuadTint(quadLib, [1, 0, 0, 0])).toEqual([1, 0, 0, 0]);
  });
});

describe('C3.3: 2-lane prelude and Group 1 binding layout', () => {
  it('keeps 21 bindings (6 samplers + ext0..5) on Lane A and rewrites to sized binding_array on Lane B', () => {
    expect(preparePrimitivePrelude(pieces.prelude)).toBe(pieces.prelude);
    const laneAEntries = textureTierLayoutEntries();
    expect(laneAEntries).toHaveLength(21);

    const laneBPrelude = preparePrimitivePrelude(pieces.prelude, { sizedBindingArrays: true, maxBindingArraySize: 256 });
    expect(laneBPrelude).toMatch(/^enable chromium_experimental_binding_array;/);
    expect(laneBPrelude).toContain('@group(1) @binding(15) var extTextures: binding_array<texture_2d<f32>, 256>;');
    expect(laneBPrelude).toContain('textureSampleGrad(extTextures[slot], texSamplerRepeat, uv, ddx, ddy)');
    expect(laneBPrelude).not.toContain('ext5Tex');

    const laneBEntries = textureTierLayoutEntries({ sizedBindingArrays: true, maxBindingArraySize: 256 });
    expect(laneBEntries).toHaveLength(16);
    expect((laneBEntries[15] as GPUBindGroupLayoutEntry & { bindingArraySize?: number }).bindingArraySize).toBe(256);

    const composedB = composeTypeModule({ ...pieces, prelude: laneBPrelude }, RenderPrimitiveType.Quad);
    expect(composedB.split('\n')[0]).toBe('enable chromium_experimental_binding_array;');
  });
});
