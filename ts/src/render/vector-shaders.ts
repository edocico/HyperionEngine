/**
 * Built-in 2D vector primitive shaders for RenderPrimitiveType 7..11 (C5.1).
 *
 * Kept outside `PRIMITIVE_LIBRARIES` so `DRAWABLE_PRIM_TYPES` stays 6 and
 * `indirect-args` remains 480 B. Each module is composed with `prelude.wgsl`
 * and drawn exclusively through `ForwardPass`'s special/ordered draw path.
 *
 * - 7: RoundedRect (per-corner SDF radii, fill + crisp AA stroke)
 * - 8: CircleArc   (circle, ellipse, ring, arc, sector)
 * - 9: NineSlice   (piecewise 9-slice UV remapping with tint)
 * - 10: Gradient2  (1D LUT multi-stop OkLab/linear, focal radial ellipse, SDF clip)
 * - 11: Mesh2D     (interleaved 32 B vertex buffer: pos: vec2f, uv: vec2f, color: vec4f)
 */

import { RenderPrimitiveType } from '../protocol.generated';
import { pieceMarker } from './primitive-shaders';

export const VECTOR_PRIMITIVE_TYPES = [
  RenderPrimitiveType.RoundedRect,
  RenderPrimitiveType.CircleArc,
  RenderPrimitiveType.NineSlice,
  RenderPrimitiveType.Gradient2,
  RenderPrimitiveType.Mesh2D,
] as const;

export const VECTOR_PRIMITIVE_NAMES: Readonly<Record<number, string>> = {
  [RenderPrimitiveType.RoundedRect]: 'rounded-rect',
  [RenderPrimitiveType.CircleArc]: 'circle-arc',
  [RenderPrimitiveType.NineSlice]: 'nine-slice',
  [RenderPrimitiveType.Gradient2]: 'gradient2',
  [RenderPrimitiveType.Mesh2D]: 'mesh2d',
};

const VEC_SHARED_HELPERS = `
fn vec_unpackRgb24(packed: f32) -> vec3f {
    let bits = u32(round(clamp(packed, 0.0, 16777215.0)));
    return vec3f(
        f32((bits >> 16u) & 0xFFu) / 255.0,
        f32((bits >> 8u) & 0xFFu) / 255.0,
        f32(bits & 0xFFu) / 255.0,
    );
}

fn vec_unpackAlphaPair(packed: f32) -> vec2f {
    if (packed <= 0.5) {
        return vec2f(1.0, 1.0);
    }
    let bits = u32(round(clamp(packed - 1.0, 0.0, 65535.0)));
    return vec2f(
        f32((bits >> 8u) & 0xFFu) / 255.0,
        f32(bits & 0xFFu) / 255.0,
    );
}

fn vec_sdRoundedBox(p: vec2f, b: vec2f, r: vec4f) -> f32 {
    // r = (bottomRight, topRight, bottomLeft, topLeft) in Y-up coordinates
    let rx = select(r.zw, r.xy, p.x > 0.0);
    let radius = select(rx.x, rx.y, p.y > 0.0);
    let cr = clamp(radius, 0.0, min(b.x, b.y));
    let q = abs(p) - b + cr;
    return min(max(q.x, q.y), 0.0) + length(max(q, vec2f(0.0))) - cr;
}

fn vec_premul(rgb: vec3f, a: f32, transparent: u32) -> vec4f {
    return vec4f(rgb * select(1.0, a, transparent != 0u), a);
}
`;

const ROUNDED_RECT_LIB = `${VEC_SHARED_HELPERS}
// RoundedRect (type 7)
// PrimParams: [0]=w, [1]=h, [2]=rTL, [3]=rTR, [4]=rBR, [5]=rBL, [6]=strokeWidth, [7]=fillRgb24
// entityExt0: ext0.z = strokeRgb24, ext0.w = packedAlphaPair((fillA << 8) | strokeA) + 1 (0 -> (1, 1))
fn roundedrect_vs(position: vec3f, entityIdx: u32) -> VertexOutput {
    return unitQuadVertex(position, entityIdx, position.xy + 0.5);
}

fn roundedrect_fs(in: VertexOutput) -> vec4f {
    let base = in.entityIdx * 8u;
    let w = max(primParams[base + 0u], 1e-4);
    let h = max(primParams[base + 1u], 1e-4);
    let rTL = primParams[base + 2u];
    let rTR = primParams[base + 3u];
    let rBR = primParams[base + 4u];
    let rBL = primParams[base + 5u];
    let strokeW = max(primParams[base + 6u], 0.0);
    let fillLin = srgbToLinear(vec_unpackRgb24(primParams[base + 7u]));
    let ext = entityExt0(in.entityIdx);
    let strokeLin = srgbToLinear(vec_unpackRgb24(ext.z));
    let alphas = vec_unpackAlphaPair(ext.w);

    let p = (in.uv - 0.5) * vec2f(w, h);
    let d = vec_sdRoundedBox(p, vec2f(w, h) * 0.5, vec4f(rBR, rTR, rBL, rTL));
    let aa = max(fwidth(d), 1e-4);

    let fillCov = (1.0 - smoothstep(-aa * 0.5, aa * 0.5, d)) * alphas.x;
    let strokeCov = select(
        0.0,
        (1.0 - smoothstep(strokeW - aa * 0.5, strokeW + aa * 0.5, abs(d + strokeW * 0.5))) * alphas.y,
        strokeW > 0.0,
    );

    // Optional texture modulation when a texture handle is bound.
    let tex = adjustSampledTexel(sampleTierOrWhite(applyNearestWrap(in)), in);
    let fRgb = fillLin * tex.rgb;
    let fA = fillCov * tex.a;

    // Composite stroke over fill (straight alpha, then premultiply if transparent).
    let outA = strokeCov + fA * (1.0 - strokeCov);
    let straightRgb = select(
        vec3f(0.0),
        (strokeLin * strokeCov + fRgb * fA * (1.0 - strokeCov)) / max(outA, 1e-5),
        outA > 1e-5,
    );
    let finalA = outA * entityAlpha(in.entityIdx);
    if (finalA < 0.001) {
        discard;
    }
    return applyLighting(in, applyEntityCutoutAndMask(in, vec_premul(straightRgb, finalA, in.transparent)));
}
`;

const CIRCLE_ARC_LIB = `${VEC_SHARED_HELPERS}
// CircleArc (type 8)
// PrimParams: [0]=outerRadius (default 0.5), [1]=innerRadius, [2]=startAngleRad, [3]=sweepAngleRad,
//             [4]=strokeWidth, [5]=mode (0=disc/ring, 1=sector, 2=arc), [6]=fillRgb24, [7]=strokeRgb24
// entityExt0: ext0.z = packedAlphaPair + 1 (0 -> (1, 1)), ext0.w = aspectRatio (width/height, 0 -> 1)
const CA_TAU: f32 = 6.28318530718;

fn circlearc_vs(position: vec3f, entityIdx: u32) -> VertexOutput {
    return unitQuadVertex(position, entityIdx, position.xy + 0.5);
}

fn circlearc_fs(in: VertexOutput) -> vec4f {
    let base = in.entityIdx * 8u;
    let outerR = select(primParams[base + 0u], 0.5, primParams[base + 0u] <= 0.0);
    let innerR = max(primParams[base + 1u], 0.0);
    let startA = primParams[base + 2u];
    let sweepA = primParams[base + 3u];
    let strokeW = max(primParams[base + 4u], 0.0);
    let mode = u32(round(clamp(primParams[base + 5u], 0.0, 2.0)));
    let fillLin = srgbToLinear(vec_unpackRgb24(primParams[base + 6u]));
    let strokeLin = srgbToLinear(vec_unpackRgb24(primParams[base + 7u]));
    let ext = entityExt0(in.entityIdx);
    let alphas = vec_unpackAlphaPair(ext.z);
    let aspect = select(ext.w, 1.0, ext.w <= 1e-4);

    let p = (in.uv - 0.5) * vec2f(aspect, 1.0);
    let scaleRef = min(aspect, 1.0);
    let rOuter = outerR * scaleRef;
    let rInner = innerR * scaleRef;
    let dist = length(p);
    let aa = max(fwidth(dist), 1e-4);

    // Angle mapped to [0, sweep] relative to startA.
    let rawAngle = atan2(p.y, p.x) - startA;
    let wrapped = rawAngle - floor(rawAngle / CA_TAU) * CA_TAU;
    let absSweep = clamp(abs(sweepA), 0.0, CA_TAU);
    let isFull = absSweep <= 1e-4 || absSweep >= CA_TAU - 1e-3;
    let ang = select(CA_TAU - wrapped, wrapped, sweepA >= 0.0);
    let angDistToEnd = min(ang, CA_TAU - ang) * max(dist, 1e-4);
    let angDistToSweep = abs(ang - absSweep) * max(dist, 1e-4);
    let sectorEdgeDist = min(angDistToEnd, angDistToSweep);
    let inAngularSpan = isFull || ang <= absSweep;
    let angularCov = select(
        0.0,
        select(smoothstep(-aa * 0.5, aa * 0.5, sectorEdgeDist), 1.0, isFull),
        inAngularSpan,
    );

    let dOuter = dist - rOuter;
    let dInner = rInner - dist;
    let ringD = select(dOuter, max(dOuter, dInner), rInner > 0.0);

    var shapeD = ringD;
    if (mode == 2u) {
        // Stroked arc centered on outerR with thickness strokeW (fallback 0.05).
        let wHalf = select(strokeW * 0.5, 0.025, strokeW <= 0.0) * scaleRef;
        shapeD = abs(dist - rOuter) - wHalf;
    }

    let baseFillCov = (1.0 - smoothstep(-aa * 0.5, aa * 0.5, shapeD)) * angularCov * alphas.x;
    let strokeRingCov = select(
        0.0,
        (1.0 - smoothstep(strokeW * scaleRef * 0.5 - aa * 0.5, strokeW * scaleRef * 0.5 + aa * 0.5, abs(ringD))) * angularCov * alphas.y,
        strokeW > 0.0 && mode != 2u,
    );

    let tex = adjustSampledTexel(sampleTierOrWhite(applyNearestWrap(in)), in);
    let fRgb = fillLin * tex.rgb;
    let fA = baseFillCov * tex.a;

    let outA = strokeRingCov + fA * (1.0 - strokeRingCov);
    let straightRgb = select(
        vec3f(0.0),
        (strokeLin * strokeRingCov + fRgb * fA * (1.0 - strokeRingCov)) / max(outA, 1e-5),
        outA > 1e-5,
    );
    let finalA = outA * entityAlpha(in.entityIdx);
    if (finalA < 0.001) {
        discard;
    }
    return applyLighting(in, applyEntityCutoutAndMask(in, vec_premul(straightRgb, finalA, in.transparent)));
}
`;

const NINE_SLICE_LIB = `${VEC_SHARED_HELPERS}
// NineSlice (type 9)
// PrimParams: [0]=srcLeft, [1]=srcRight, [2]=srcTop, [3]=srcBottom,
//             [4]=dstLeft, [5]=dstRight, [6]=dstTop, [7]=dstBottom (all normalized [0..1])
// entityExt0: ext0.z = tintRgb24 + 1 (0 -> white), ext0.w = tintAlpha (0 when ext0.z == 0 -> 1.0)
fn nineslice_axis(coord: f32, srcA: f32, srcB: f32, dstA: f32, dstB: f32) -> f32 {
    let safeDstA = max(dstA, 1e-5);
    let safeDstB = max(dstB, 1e-5);
    let dstMid = max(1.0 - dstA - dstB, 1e-5);
    let srcMid = max(1.0 - srcA - srcB, 1e-5);
    if (coord < dstA) {
        return (coord / safeDstA) * srcA;
    }
    if (coord > 1.0 - dstB) {
        return (1.0 - srcB) + ((coord - (1.0 - dstB)) / safeDstB) * srcB;
    }
    return srcA + ((coord - dstA) / dstMid) * srcMid;
}

fn nineslice_vs(position: vec3f, entityIdx: u32) -> VertexOutput {
    return unitQuadVertex(position, entityIdx, position.xy + 0.5);
}

fn nineslice_fs(in: VertexOutput) -> vec4f {
    let base = in.entityIdx * 8u;
    let srcL = clamp(primParams[base + 0u], 0.0, 0.49);
    let srcR = clamp(primParams[base + 1u], 0.0, 0.49);
    let srcT = clamp(primParams[base + 2u], 0.0, 0.49);
    let srcB = clamp(primParams[base + 3u], 0.0, 0.49);
    let dstL = clamp(primParams[base + 4u], 0.0, 0.49);
    let dstR = clamp(primParams[base + 5u], 0.0, 0.49);
    let dstT = clamp(primParams[base + 6u], 0.0, 0.49);
    let dstB = clamp(primParams[base + 7u], 0.0, 0.49);

    var remapped = in;
    remapped.uv = vec2f(
        nineslice_axis(in.uv.x, srcL, srcR, dstL, dstR),
        nineslice_axis(in.uv.y, srcB, srcT, dstB, dstT),
    );
    var color = adjustSampledTexel(sampleTierOrWhite(applyNearestWrap(remapped)), in);
    let ext = entityExt0(in.entityIdx);
    if (ext.z > 0.5) {
        color = vec4f(color.rgb * srgbToLinear(vec_unpackRgb24(ext.z - 1.0)), color.a);
    }
    let tintA = select(ext.w, 1.0, ext.z <= 0.5 && ext.w == 0.0);
    let outA = color.a * tintA * entityAlpha(in.entityIdx);
    return applyLighting(in, applyEntityCutoutAndMask(in, vec_premul(color.rgb, outA, in.transparent)));
}
`;

const GRADIENT2_LIB = `${VEC_SHARED_HELPERS}
// Gradient2 (type 10)
// PrimParams: [0]=type (0=linear, 1=radial, 2=conic), [1]=angleDeg, [2]=focalX, [3]=focalY,
//             [4]=radiusX, [5]=radiusY, [6]=clipShape (0=rect, 1=rounded-rect, 2=circle), [7]=clipRadius
// entityExt0: ext0.z = fallback stop0Rgb24, ext0.w = fallback stop1Rgb24
const G2_PI: f32 = 3.14159265359;

fn gradient2_vs(position: vec3f, entityIdx: u32) -> VertexOutput {
    return unitQuadVertex(position, entityIdx, position.xy + 0.5);
}

fn gradient2_fs(in: VertexOutput) -> vec4f {
    let base = in.entityIdx * 8u;
    let gradType = u32(round(clamp(primParams[base + 0u], 0.0, 2.0)));
    let angle = primParams[base + 1u];
    let focal = vec2f(primParams[base + 2u], primParams[base + 3u]);
    let radius = max(vec2f(primParams[base + 4u], primParams[base + 5u]), vec2f(1e-4));
    let clipShape = u32(round(clamp(primParams[base + 6u], 0.0, 2.0)));
    let clipRadius = primParams[base + 7u];
    let ext = entityExt0(in.entityIdx);

    // Compute SDF clip distance unconditionally so fwidth stays in uniform control flow.
    let cp = in.uv - 0.5;
    let dCircle = length(cp) - 0.5;
    let dRounded = vec_sdRoundedBox(cp, vec2f(0.5), vec4f(clipRadius));
    let clipD = select(select(-1.0, dRounded, clipShape == 1u), dCircle, clipShape == 2u);
    let aa = max(fwidth(clipD), 1e-4);
    let clipCov = select(1.0, 1.0 - smoothstep(-aa * 0.5, aa * 0.5, clipD), clipShape != 0u);

    var t = 0.0;
    if (gradType == 0u) {
        let rad = angle * G2_PI / 180.0;
        let dir = vec2f(cos(rad), sin(rad));
        t = dot(cp, dir) + 0.5;
    } else if (gradType == 1u) {
        let f = clamp(focal - 0.5, vec2f(-0.49), vec2f(0.49));
        let rel = (cp - f) / radius;
        t = length(rel);
    } else {
        let rad = angle * G2_PI / 180.0;
        t = fract((atan2(cp.y, cp.x) + G2_PI - rad) / (2.0 * G2_PI));
    }
    let s = clamp(t, 0.0, 1.0);

    var sampled: vec4f;
    if (in.texPacked != 0u) {
        var lutIn = in;
        lutIn.uv = vec2f(s, 0.5);
        sampled = sampleTierOrWhiteLod(lutIn, 0.0);
    } else {
        let c0 = srgbToLinear(vec_unpackRgb24(ext.z));
        let c1 = srgbToLinear(vec_unpackRgb24(ext.w));
        sampled = vec4f(mix(c0, c1, s), 1.0);
    }

    let outA = sampled.a * clipCov * entityAlpha(in.entityIdx);
    if (outA < 0.001) {
        discard;
    }
    return applyLighting(in, applyEntityCutoutAndMask(in, vec_premul(sampled.rgb, outA, in.transparent)));
}
`;

const MESH2D_SOURCE_BODY = `${VEC_SHARED_HELPERS}
// Mesh2D (type 11)
// Interleaved vertex buffer (32 B stride):
//   @location(0) pos: vec2f, @location(1) uv: vec2f, @location(2) color: vec4f
struct Mesh2DVertexOutput {
    @builtin(position) clipPosition: vec4f,
    @location(0) uv: vec2f,
    @location(1) @interpolate(flat) entityIdx: u32,
    @location(2) @interpolate(flat) texTier: u32,
    @location(3) @interpolate(flat) texLayer: u32,
    @location(4) @interpolate(flat) isOverflow: u32,
    @location(5) screenUV: vec2f,
    @location(6) @interpolate(flat) transparent: u32,
    @location(7) @interpolate(flat) isNearest: u32,
    @location(8) @interpolate(flat) texPacked: u32,
    @location(9) color: vec4f,
};

@vertex
fn vs_main(
    @location(0) pos: vec2f,
    @location(1) uv: vec2f,
    @location(2) color: vec4f,
    @builtin(instance_index) instanceIdx: u32,
) -> Mesh2DVertexOutput {
    let entityIdx = visibleIndices[instanceIdx];
    let model = transforms[entityIdx];
    let clipPosition = camera.viewProjection * model * vec4f(pos, 0.0, 1.0);
    let base = finishVertex(clipPosition, uv, entityIdx);
    var out: Mesh2DVertexOutput;
    out.clipPosition = base.clipPosition;
    out.uv = base.uv;
    out.entityIdx = base.entityIdx;
    out.texTier = base.texTier;
    out.texLayer = base.texLayer;
    out.isOverflow = base.isOverflow;
    out.screenUV = base.screenUV;
    out.transparent = base.transparent;
    out.isNearest = base.isNearest;
    out.texPacked = base.texPacked;
    out.color = color;
    return out;
}

@fragment
fn fs_main(in: Mesh2DVertexOutput) -> @location(0) vec4f {
    var v: VertexOutput;
    v.clipPosition = in.clipPosition;
    v.uv = in.uv;
    v.entityIdx = in.entityIdx;
    v.texTier = in.texTier;
    v.texLayer = in.texLayer;
    v.isOverflow = in.isOverflow;
    v.screenUV = in.screenUV;
    v.edgeScale = 0.0;
    v.transparent = in.transparent;
    v.primType = ${RenderPrimitiveType.Mesh2D}u;
    v.isNearest = in.isNearest;
    v.texPacked = in.texPacked;

    let tex = adjustSampledTexel(sampleTierOrWhite(applyNearestWrap(v)), v);
    let vertLin = srgbToLinear(in.color.rgb);
    let outRgb = tex.rgb * vertLin;
    let outA = tex.a * in.color.a * entityAlpha(in.entityIdx);
    if (outA < 0.001) {
        discard;
    }
    return applyLighting(v, applyEntityCutoutAndMask(v, vec_premul(outRgb, outA, in.transparent)));
}
`;

function vectorEntryPoints(typeId: number, prefix: string): string {
  return `@vertex
fn vs_main(@location(0) position: vec3f, @builtin(instance_index) instanceIdx: u32) -> VertexOutput {
    let entityIdx = visibleIndices[instanceIdx];
    var out = ${prefix}vs(position, entityIdx);
    out.primType = ${typeId}u;
    return out;
}
@fragment
fn fs_main(in: VertexOutput) -> @location(0) vec4f {
    return ${prefix}fs(in);
}
`;
}

function splitDirectives(source: string): { directives: string[]; body: string } {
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

/** Compose all built-in 2D vector primitive shader modules (types 7..11). */
export function composeVectorModules(preludeSource: string): Record<number, string> {
  const { directives, body } = splitDirectives(preludeSource);
  const header = directives.length > 0 ? `${directives.join('\n')}\n` : '';
  const preludeSection = `${pieceMarker('prelude')}\n${body}${body.endsWith('\n') ? '' : '\n'}`;

  const libs: Array<{ type: number; name: string; prefix: string; code: string }> = [
    { type: RenderPrimitiveType.RoundedRect, name: 'rounded-rect', prefix: 'roundedrect_', code: ROUNDED_RECT_LIB },
    { type: RenderPrimitiveType.CircleArc, name: 'circle-arc', prefix: 'circlearc_', code: CIRCLE_ARC_LIB },
    { type: RenderPrimitiveType.NineSlice, name: 'nine-slice', prefix: 'nineslice_', code: NINE_SLICE_LIB },
    { type: RenderPrimitiveType.Gradient2, name: 'gradient2', prefix: 'gradient2_', code: GRADIENT2_LIB },
  ];

  const out: Record<number, string> = {};
  for (const lib of libs) {
    out[lib.type] = header
      + preludeSection
      + `${pieceMarker(lib.name)}\n${lib.code}\n`
      + `${pieceMarker('generated')}\n${vectorEntryPoints(lib.type, lib.prefix)}`;
  }
  out[RenderPrimitiveType.Mesh2D] = header
    + preludeSection
    + `${pieceMarker('mesh2d')}\n${MESH2D_SOURCE_BODY}\n`;
  return out;
}
