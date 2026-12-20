/**
 * Composition of the primitive shaders (Phase 5b, design §3).
 *
 * The WGSL of the six primitive types lives in pieces under
 * `shaders/primitives/`: a prelude (bindings, shared structs, helpers) and one
 * library per type, whose names all carry its prefix. This module turns the
 * pieces into
 * - one module per type: prelude + that library + generated entry points
 *   `vs_main`, `fs_main`, `fs_occluder` (ForwardPass's per-type pipelines, and
 *   OccluderSeedStage through `fs_occluder`);
 * - the uber module: the `derivative_uniformity` directive, the prelude, all six
 *   libraries, and a `vs_main`/`fs_main` that switch on the primitive type (one
 *   pipeline draws every transparent type in sorted order).
 *
 * Pure text and TOTAL: concatenation only, it never throws, whatever the
 * pieces hold, so a hot-reloaded piece can always be recomposed; a broken
 * piece is caught by the GPU validation of the probe. The pieces themselves
 * (the `?raw` imports, whose hot-reload must be accepted in the module that
 * imports them) are held by renderer.ts.
 */

import { RenderPrimitiveType } from '../protocol.generated';

export type PrimitiveLibraryName = 'quad' | 'line' | 'msdf-text' | 'bezier' | 'gradient' | 'box-shadow';

export interface PrimitiveLibrary {
  /** RenderPrimitiveType of the entities it draws. */
  readonly type: number;
  /** The piece: `shaders/primitives/<name>.wgsl`, and its hot-reload slot. */
  readonly name: PrimitiveLibraryName;
  /** Starts every module-scope name of the library (upper-cased for constants). */
  readonly prefix: string;
  /** Whether its `<prefix>fs` applies the light buffer (the source of LIT_PRIMITIVE_TYPES). */
  readonly lit: boolean;
}

/** The primitive libraries, types 0-5 in order. Type 6 (Light2D) has none: ForwardPass never draws it. */
export const PRIMITIVE_LIBRARIES: readonly PrimitiveLibrary[] = [
  { type: 0, name: 'quad', prefix: 'quad_', lit: true },
  { type: 1, name: 'line', prefix: 'line_', lit: true },
  { type: 2, name: 'msdf-text', prefix: 'msdf_', lit: true },
  { type: 3, name: 'bezier', prefix: 'bezier_', lit: true },
  { type: 4, name: 'gradient', prefix: 'gradient_', lit: true },
  { type: 5, name: 'box-shadow', prefix: 'boxshadow_', lit: true },
];

/** The current text of every piece: the prelude, and each library by primitive type. */
export interface PrimitivePieces {
  prelude: string;
  libraries: Record<number, string>;
}

/**
 * First line of the uber module, and of no other. `fwidth`/`dpdx` inside
 * line_shade, msdf_shade and bezier_shade are called from the type switch,
 * which WGSL's uniformity analysis cannot prove uniform. The switch IS uniform
 * across a 2x2 quad (the type is per instance and a quad's fragments belong to
 * one triangle). A diagnostic's severity is decided where the builtin is
 * called, so an attribute on fs_main or on the switch does not reach inside the
 * libraries (verified on Chrome 154); only this directive does. The per-type
 * modules compile the same library code under the strict analysis.
 */
export const UBER_DIRECTIVE = 'diagnostic(off, derivative_uniformity);';

const LIGHT2D_TYPE = RenderPrimitiveType.Light2D;

/** The line put before each piece of a composed module, so a compiler error's line can be traced to its piece. */
export function pieceMarker(name: string): string {
  return `// --- piece: ${name} ---`;
}

/** `text` under its marker, ending in a newline. */
function section(name: string, text: string): string {
  return `${pieceMarker(name)}\n${text}${text.endsWith('\n') ? '' : '\n'}`;
}

export interface PreparePrimitivePreludeOptions {
  sizedBindingArrays?: boolean;
  maxBindingArraySize?: number;
}

const FALLBACK_EXT_BINDINGS_RE =
  /@group\(1\)\s+@binding\(15\)\s+var\s+ext0Tex:[^\n]+\n[\s\S]*?@group\(1\)\s+@binding\(20\)\s+var\s+ext5Tex:[^\n]+;/;

const SAMPLE_EXT_LOD_BODY_RE = /fn sampleExtLod\([^)]*\)\s*->\s*vec4f\s*\{[\s\S]*?\n\}/;
const SAMPLE_EXT_GRAD_BODY_RE = /fn sampleExtGrad\([^)]*\)\s*->\s*vec4f\s*\{[\s\S]*?\n\}/;

const LANE_B_SAMPLE_EXT_LOD = `fn sampleExtLod(slot: u32, mode: u32, uv: vec2f, lod: f32) -> vec4f {
    switch mode {
        case 1u: { return textureSampleLevel(extTextures[slot], texSamplerNearest, uv, 0.0); }
        case 2u: { return textureSampleLevel(extTextures[slot], texSamplerRepeat, uv, lod); }
        case 3u: { return textureSampleLevel(extTextures[slot], texSamplerMirror, uv, lod); }
        case 4u: { return textureSampleLevel(extTextures[slot], texSamplerAniso, uv, lod); }
        case 5u: { return textureSampleLevel(extTextures[slot], texSamplerRepeatAniso, uv, lod); }
        default: { return textureSampleLevel(extTextures[slot], texSampler, uv, lod); }
    }
}`;

const LANE_B_SAMPLE_EXT_GRAD = `fn sampleExtGrad(slot: u32, mode: u32, uv: vec2f, ddx: vec2f, ddy: vec2f) -> vec4f {
    switch mode {
        case 1u: { return textureSampleLevel(extTextures[slot], texSamplerNearest, uv, 0.0); }
        case 2u: { return textureSampleGrad(extTextures[slot], texSamplerRepeat, uv, ddx, ddy); }
        case 3u: { return textureSampleGrad(extTextures[slot], texSamplerMirror, uv, ddx, ddy); }
        case 4u: { return textureSampleGrad(extTextures[slot], texSamplerAniso, uv, ddx, ddy); }
        case 5u: { return textureSampleGrad(extTextures[slot], texSamplerRepeatAniso, uv, ddx, ddy); }
        default: { return textureSampleGrad(extTextures[slot], texSampler, uv, ddx, ddy); }
    }
}`;

/**
 * Transform `prelude.wgsl` for Lane B (`Sized Binding Arrays`) when supported, or
 * return it unchanged for Lane A (21 bindings with `ext0Tex..ext5Tex`).
 */
export function preparePrimitivePrelude(
  preludeSource: string,
  opts?: PreparePrimitivePreludeOptions,
): string {
  if (!opts?.sizedBindingArrays) return preludeSource;
  const arraySize = Math.max(6, Math.min(opts.maxBindingArraySize ?? 256, 256));
  let out = preludeSource.replace(
    FALLBACK_EXT_BINDINGS_RE,
    `@group(1) @binding(15) var extTextures: binding_array<texture_2d<f32>, ${arraySize}>;`,
  );
  out = out.replace(SAMPLE_EXT_LOD_BODY_RE, LANE_B_SAMPLE_EXT_LOD);
  out = out.replace(SAMPLE_EXT_GRAD_BODY_RE, LANE_B_SAMPLE_EXT_GRAD);
  if (!/^\s*enable\s+chromium_experimental_binding_array\s*;/m.test(out)) {
    out = `enable chromium_experimental_binding_array;\n${out}`;
  }
  return out;
}

function splitLeadingDirectives(source: string): { directives: string[]; body: string } {
  const directives: string[] = [];
  let rest = source;
  while (true) {
    const m = /^(\s*(?:(?:enable|diagnostic|requires)\b[^\n;]*;)\s*\n?)/.exec(rest);
    if (!m) break;
    directives.push(m[1].trim());
    rest = rest.slice(m[1].length);
  }
  return { directives, body: rest };
}

/** The generated entry points of a per-type module. */
function typeEntryPoints(library: PrimitiveLibrary): string {
  const p = library.prefix;
  return `@vertex
fn vs_main(@location(0) position: vec3f, @builtin(instance_index) instanceIdx: u32) -> VertexOutput {
    let entityIdx = visibleIndices[instanceIdx];
    if (OCCLUDER_PASS && !castsInto(renderMeta[entityIdx * 2u + 1u], camera.occluderLayers)) { return culledVertex(); }
    var out = ${p}vs(position, entityIdx);
    out.primType = ${library.type}u;
    return out;
}
@fragment
fn fs_main(in: VertexOutput) -> @location(0) vec4f { return ${p}fs(in); }
@fragment
fn fs_occluder(in: VertexOutput) -> @location(0) vec4f { return ${p}occluder(in); }
`;
}

/** The generated entry points of the uber module. No fs_occluder: the uber never seeds occluders. */
function uberEntryPoints(): string {
  const vsCases = PRIMITIVE_LIBRARIES
    .map((l) => `        case ${l.type}u: { out = ${l.prefix}vs(position, entityIdx); }`)
    .join('\n');
  // WGSL requires exactly one default, and every path must return a colour:
  // the last case takes it. Unreachable anyway: the vertex stage culls type 6.
  const last = PRIMITIVE_LIBRARIES.length - 1;
  const fsCases = PRIMITIVE_LIBRARIES
    .map((l, i) => `        case ${l.type}u${i === last ? ', default' : ''}: { color = ${l.prefix}fs_body(in); }`)
    .join('\n');
  return `@vertex
fn vs_main(@location(0) position: vec3f, @builtin(instance_index) instanceIdx: u32) -> VertexOutput {
    let entityIdx = visibleIndices[instanceIdx];
    let primType = min(renderMeta[entityIdx * 2u + 1u] & PRIM_TYPE_MASK, ${LIGHT2D_TYPE}u);
    var out: VertexOutput;
    switch primType {
${vsCases}
        default: { return culledVertex(); }
    }
    out.primType = primType;
    return out;
}
@fragment
fn fs_main(in: VertexOutput) -> @location(0) vec4f {
    var color: vec4f;
    switch in.primType {
${fsCases}
    }
    return applyPostShade(in, color);
}
`;
}

/**
 * The module of one primitive type: prelude + its library + generated
 * `vs_main` (with the occluder early-out), `fs_main`, `fs_occluder`. An
 * unknown type (no library) yields ''. A missing library text is taken as ''.
 */
export function composeTypeModule(pieces: PrimitivePieces, type: number): string {
  const library = PRIMITIVE_LIBRARIES.find((l) => l.type === type);
  if (!library) return '';
  const { directives, body } = splitLeadingDirectives(pieces.prelude);
  const header = directives.length > 0 ? `${directives.join('\n')}\n` : '';
  return header
    + section('prelude', body)
    + section(library.name, pieces.libraries[type] ?? '')
    + section('generated', typeEntryPoints(library));
}

/** The module of every primitive type, keyed by type: what `ForwardPass.SHADER_SOURCES` holds. */
export function composeTypeModules(pieces: PrimitivePieces): Record<number, string> {
  const modules: Record<number, string> = {};
  for (const library of PRIMITIVE_LIBRARIES) modules[library.type] = composeTypeModule(pieces, library.type);
  return modules;
}

/** The uber module: the directive on the first line, the prelude, the six libraries, the switching entry points. */
export function composeUberModule(pieces: PrimitivePieces): string {
  const { directives, body } = splitLeadingDirectives(pieces.prelude);
  const header = [UBER_DIRECTIVE, ...directives].join('\n');
  return `${header}\n`
    + section('prelude', body)
    + PRIMITIVE_LIBRARIES.map((l) => section(l.name, pieces.libraries[l.type] ?? '')).join('')
    + section('generated', uberEntryPoints());
}
