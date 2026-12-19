// GPU Color-ID / Alpha-Aware Picking pass (C7.4).
// Renders ALL active entities (opaque + transparent, types 0..11 and 64..127,
// excluding hidden bit 7 and Light2D type 6) directly via instance_index into an
// r32uint attachment with depth24plus testing. Writes `entityIds[entityIdx] + 1u`
// so `0u` uniquely represents empty background.
//
// Zero `fwidth()` or `textureSample()` calls so Naga validates cleanly under
// non-uniform control flow. Storage buffer count: 5 (group 0) + 1 (texTable) = 6 <= 8.

struct CameraUniform {
    viewProjection: mat4x4f,
    viewportWidth: f32,
    viewportHeight: f32,
    alphaThreshold: f32,
    _pad0: f32,
};

@group(0) @binding(0) var<uniform> camera: CameraUniform;
@group(0) @binding(1) var<storage, read> transforms: array<mat4x4f>;
@group(0) @binding(2) var<storage, read> entityIds: array<u32>;
@group(0) @binding(3) var<storage, read> renderMeta: array<u32>;
@group(0) @binding(4) var<storage, read> primParams: array<f32>;
@group(0) @binding(5) var<storage, read> texLayerIndices: array<u32>;

@group(1) @binding(0) var tier0Tex: texture_2d_array<f32>;
@group(1) @binding(1) var tier1Tex: texture_2d_array<f32>;
@group(1) @binding(2) var tier2Tex: texture_2d_array<f32>;
@group(1) @binding(3) var tier3Tex: texture_2d_array<f32>;
@group(1) @binding(4) var texSampler: sampler;
@group(1) @binding(5) var ovf0Tex: texture_2d_array<f32>;
@group(1) @binding(6) var ovf1Tex: texture_2d_array<f32>;
@group(1) @binding(7) var ovf2Tex: texture_2d_array<f32>;
@group(1) @binding(8) var ovf3Tex: texture_2d_array<f32>;
@group(1) @binding(9) var texSamplerNearest: sampler;
struct TexTableEntry {
    physLayer: u32,
    physTierAndFlags: u32,
    width: u32,
    height: u32,
};
@group(1) @binding(10) var<storage, read> texTable: array<TexTableEntry>;
@group(1) @binding(11) var texSamplerRepeat: sampler;
@group(1) @binding(12) var texSamplerMirror: sampler;
@group(1) @binding(13) var texSamplerAniso: sampler;
@group(1) @binding(14) var texSamplerRepeatAniso: sampler;
@group(1) @binding(15) var ext0Tex: texture_2d<f32>;
@group(1) @binding(16) var ext1Tex: texture_2d<f32>;
@group(1) @binding(17) var ext2Tex: texture_2d<f32>;
@group(1) @binding(18) var ext3Tex: texture_2d<f32>;
@group(1) @binding(19) var ext4Tex: texture_2d<f32>;
@group(1) @binding(20) var ext5Tex: texture_2d<f32>;

const PRIM_TYPE_MASK: u32 = 0x7Fu;
const HIDDEN_BIT: u32 = 1u << 7u;
const PRIM_TYPE_QUAD: u32 = 0u;
const PRIM_TYPE_LINE: u32 = 1u;
const PRIM_TYPE_BEZIER: u32 = 3u;
const PRIM_TYPE_BOX_SHADOW: u32 = 5u;
const PRIM_TYPE_LIGHT2D: u32 = 6u;
const PRIM_TYPE_ROUNDED_RECT: u32 = 7u;
const PRIM_TYPE_CIRCLE_ARC: u32 = 8u;

const TEX_OVERFLOW_SHIFT: u32 = 31u;
const TEX_TIER_SHIFT: u32 = 16u;
const TEX_TIER_MASK: u32 = 0x7u;
const TEX_LAYER_MASK: u32 = 0xFFFFu;
const TEX_GENERATION_SHIFT: u32 = 19u;
const TEX_GENERATION_MASK: u32 = 0x7FFu;
const TEX_STANDALONE_TIER: u32 = 4u;
const PICK_TAU: f32 = 6.28318530718;

struct VertexOutput {
    @builtin(position) clipPosition: vec4f,
    @location(0) @interpolate(flat) encodedId: u32,
    @location(1) uv: vec2f,
    @location(2) @interpolate(flat) entityIdx: u32,
    @location(3) @interpolate(flat) primType: u32,
    @location(4) @interpolate(flat) texPacked: u32,
    @location(5) @interpolate(flat) aspect: f32,
};

fn computeLineClipPosition(position: vec3f, entityIdx: u32, model: mat4x4f) -> vec4f {
    let base = entityIdx * 8u;
    let startX = primParams[base + 0u];
    let startY = primParams[base + 1u];
    let endX   = primParams[base + 2u];
    let endY   = primParams[base + 3u];
    let width  = primParams[base + 4u];

    let dir = vec2f(endX - startX, endY - startY);
    let len = length(dir);
    let d = select(vec2f(1.0, 0.0), dir / len, len > 0.001);
    let perp = vec2f(-d.y, d.x);

    let along = position.x + 0.5;
    let across = position.y;
    let viewport = vec2f(camera.viewportWidth, camera.viewportHeight);
    let hasViewport = viewport.x > 0.0 && viewport.y > 0.0;
    let pixelWidth = primParams[base + 7u] > 0.5 && hasViewport;

    if (pixelWidth) {
        let c0 = camera.viewProjection * model * vec4f(startX, startY, 0.0, 1.0);
        let c1 = camera.viewProjection * model * vec4f(endX, endY, 0.0, 1.0);
        let s = (c1.xy / c1.w - c0.xy / c0.w) * viewport;
        let sl = length(s);
        let sd = select(vec2f(1.0, 0.0), s / sl, sl > 0.001);
        let clip = mix(c0, c1, along);
        let offsetNdc = vec2f(-sd.y, sd.x) * across * width * 2.0 / viewport;
        return vec4f(clip.xy + offsetNdc * clip.w, clip.zw);
    }

    let worldPos = vec2f(startX, startY) + d * along * len + perp * across * width;
    return camera.viewProjection * model * vec4f(worldPos, 0.0, 1.0);
}

fn samplePickTexAlpha(entityIdx: u32, uvIn: vec2f, packed: u32) -> f32 {
    let base = entityIdx * 8u;
    let u0 = primParams[base + 0u];
    let v0 = primParams[base + 1u];
    let u1 = primParams[base + 2u];
    let v1 = primParams[base + 3u];
    let hasRect = (u0 != 0.0) || (v0 != 0.0) || (u1 != 0.0) || (v1 != 0.0);
    let uv = select(
        vec2f(uvIn.x, 1.0 - uvIn.y),
        vec2f(mix(u0, u1, uvIn.x), mix(v1, v0, uvIn.y)),
        hasRect,
    );

    let handleOverflow = (packed >> TEX_OVERFLOW_SHIFT) & 1u;
    let handleGen = (packed >> TEX_GENERATION_SHIFT) & TEX_GENERATION_MASK;
    let handleTier = (packed >> TEX_TIER_SHIFT) & TEX_TIER_MASK;
    let handleSlot = packed & TEX_LAYER_MASK;
    if (handleOverflow == 0u && handleTier == 0u && handleSlot == 0u) {
        return 1.0;
    }

    var physTier = handleTier;
    var physLayer = handleSlot;
    var isOverflow = handleOverflow;
    var standaloneSlot = 0u;
    let bucket = select(select(handleTier, 4u + handleTier, handleOverflow != 0u), 8u, handleTier == TEX_STANDALONE_TIER);
    let tableIdx = bucket * 256u + (handleSlot & 0xFFu);
    if (tableIdx < arrayLength(&texTable)) {
        let entry = texTable[tableIdx];
        if ((entry.physTierAndFlags & 0x80000000u) != 0u) {
            let entryGen = (entry.physTierAndFlags >> 8u) & TEX_GENERATION_MASK;
            if (entryGen != handleGen || entry.width == 0u || entry.height == 0u) {
                return 0.0;
            }
            physTier = entry.physTierAndFlags & 0x7u;
            isOverflow = (entry.physTierAndFlags >> 3u) & 1u;
            standaloneSlot = (entry.physTierAndFlags >> 19u) & 0x1Fu;
            physLayer = entry.physLayer;
        }
    }

    if (physTier == TEX_STANDALONE_TIER) {
        switch standaloneSlot {
            case 1u: { return textureSampleLevel(ext1Tex, texSampler, uv, 0.0).a; }
            case 2u: { return textureSampleLevel(ext2Tex, texSampler, uv, 0.0).a; }
            case 3u: { return textureSampleLevel(ext3Tex, texSampler, uv, 0.0).a; }
            case 4u: { return textureSampleLevel(ext4Tex, texSampler, uv, 0.0).a; }
            case 5u: { return textureSampleLevel(ext5Tex, texSampler, uv, 0.0).a; }
            default: { return textureSampleLevel(ext0Tex, texSampler, uv, 0.0).a; }
        }
    }

    if (isOverflow == 0u) {
        switch physTier {
            case 1u: { return textureSampleLevel(tier1Tex, texSampler, uv, physLayer, 0.0).a; }
            case 2u: { return textureSampleLevel(tier2Tex, texSampler, uv, physLayer, 0.0).a; }
            case 3u: { return textureSampleLevel(tier3Tex, texSampler, uv, physLayer, 0.0).a; }
            default: { return textureSampleLevel(tier0Tex, texSampler, uv, physLayer, 0.0).a; }
        }
    } else {
        switch physTier {
            case 1u: { return textureSampleLevel(ovf1Tex, texSampler, uv, physLayer, 0.0).a; }
            case 2u: { return textureSampleLevel(ovf2Tex, texSampler, uv, physLayer, 0.0).a; }
            case 3u: { return textureSampleLevel(ovf3Tex, texSampler, uv, physLayer, 0.0).a; }
            default: { return textureSampleLevel(ovf0Tex, texSampler, uv, physLayer, 0.0).a; }
        }
    }
}

fn pickSdRoundedBox(p: vec2f, b: vec2f, r: vec4f) -> f32 {
    // r = (bottomRight, topRight, bottomLeft, topLeft) in Y-up coordinates
    let rx = select(r.zw, r.xy, p.x > 0.0);
    let radius = select(rx.x, rx.y, p.y > 0.0);
    let cr = clamp(radius, 0.0, min(b.x, b.y));
    let q = abs(p) - b + cr;
    return min(max(q.x, q.y), 0.0) + length(max(q, vec2f(0.0))) - cr;
}

fn pickDistToSegment(p: vec2f, a: vec2f, b: vec2f) -> f32 {
    let ab = b - a;
    let lenSq = dot(ab, ab);
    if (lenSq <= 1e-12) {
        return length(p - a);
    }
    let t = clamp(dot(p - a, ab) / lenSq, 0.0, 1.0);
    return length(p - (a + ab * t));
}

fn pickDistToQuadraticBezier(p: vec2f, p0: vec2f, p1: vec2f, p2: vec2f) -> f32 {
    var minD = 1e9;
    var prev = p0;
    for (var i = 1u; i <= 16u; i = i + 1u) {
        let t = f32(i) / 16.0;
        let inv = 1.0 - t;
        let curr = inv * inv * p0 + 2.0 * inv * t * p1 + t * t * p2;
        minD = min(minD, pickDistToSegment(p, prev, curr));
        prev = curr;
    }
    return minD;
}

@vertex
fn vs_main(
    @location(0) position: vec3f,
    @builtin(instance_index) instanceIdx: u32,
) -> VertexOutput {
    let entityIdx = instanceIdx;
    let meta1 = renderMeta[entityIdx * 2u + 1u];
    let hidden = (meta1 & HIDDEN_BIT) != 0u;
    let primType = meta1 & PRIM_TYPE_MASK;

    var out: VertexOutput;
    if (hidden || primType == PRIM_TYPE_LIGHT2D) {
        out.clipPosition = vec4f(0.0, 0.0, 0.0, 1.0);
        out.encodedId = 0u;
        out.uv = vec2f(0.0);
        out.entityIdx = entityIdx;
        out.primType = primType;
        out.texPacked = 0u;
        out.aspect = 1.0;
        return out;
    }

    let model = transforms[entityIdx];
    if (primType == PRIM_TYPE_LINE) {
        out.clipPosition = computeLineClipPosition(position, entityIdx, model);
    } else {
        out.clipPosition = camera.viewProjection * model * vec4f(position, 1.0);
    }

    let sx = length(model[0].xy);
    let sy = length(model[1].xy);
    out.aspect = select(sx / sy, 1.0, sy <= 1e-4 || sx <= 1e-4);
    out.encodedId = entityIds[entityIdx] + 1u;
    out.uv = position.xy + 0.5;
    out.entityIdx = entityIdx;
    out.primType = primType;
    out.texPacked = texLayerIndices[entityIdx];
    return out;
}

@fragment
fn fs_main(in: VertexOutput) -> @location(0) u32 {
    if (in.primType == PRIM_TYPE_QUAD) {
        if (in.texPacked != 0u && camera.alphaThreshold > 0.0) {
            if (samplePickTexAlpha(in.entityIdx, in.uv, in.texPacked) < camera.alphaThreshold) {
                discard;
            }
        }
        return in.encodedId;
    }

    let base = in.entityIdx * 8u;
    if (in.primType == PRIM_TYPE_ROUNDED_RECT) {
        let w = max(primParams[base + 0u], 1e-4);
        let h = max(primParams[base + 1u], 1e-4);
        let rTL = primParams[base + 2u];
        let rTR = primParams[base + 3u];
        let rBR = primParams[base + 4u];
        let rBL = primParams[base + 5u];
        let strokeW = max(primParams[base + 6u], 0.0);
        let p = (in.uv - 0.5) * vec2f(w, h);
        let d = pickSdRoundedBox(p, vec2f(w, h) * 0.5, vec4f(rBR, rTR, rBL, rTL));
        if (d > strokeW * 0.5) {
            discard;
        }
        if (in.texPacked != 0u && camera.alphaThreshold > 0.0) {
            if (samplePickTexAlpha(in.entityIdx, in.uv, in.texPacked) < camera.alphaThreshold) {
                discard;
            }
        }
        return in.encodedId;
    }

    if (in.primType == PRIM_TYPE_CIRCLE_ARC) {
        let outerR = select(primParams[base + 0u], 0.5, primParams[base + 0u] <= 0.0);
        let innerR = max(primParams[base + 1u], 0.0);
        let startA = primParams[base + 2u];
        let sweepA = primParams[base + 3u];
        let strokeW = max(primParams[base + 4u], 0.0);
        let mode = u32(round(clamp(primParams[base + 5u], 0.0, 2.0)));
        let aspect = select(in.aspect, 1.0, in.aspect <= 1e-4);
        let p = (in.uv - 0.5) * vec2f(aspect, 1.0);
        let scaleRef = min(aspect, 1.0);
        let rOuter = outerR * scaleRef;
        let rInner = innerR * scaleRef;
        let dist = length(p);

        let rawAngle = atan2(p.y, p.x) - startA;
        let wrapped = rawAngle - floor(rawAngle / PICK_TAU) * PICK_TAU;
        let absSweep = clamp(abs(sweepA), 0.0, PICK_TAU);
        let isFull = absSweep <= 1e-4 || absSweep >= PICK_TAU - 1e-3;
        let ang = select(PICK_TAU - wrapped, wrapped, sweepA >= 0.0);
        if (!isFull && ang > absSweep) {
            discard;
        }
        if (mode == 2u) {
            let wHalf = select(0.025, strokeW * 0.5, strokeW > 0.0) * scaleRef;
            if (abs(dist - rOuter) > wHalf) {
                discard;
            }
        } else {
            if (dist > rOuter + strokeW * scaleRef * 0.5) {
                discard;
            }
            if (rInner > 0.0 && dist < rInner - strokeW * scaleRef * 0.5) {
                discard;
            }
        }
        return in.encodedId;
    }

    if (in.primType == PRIM_TYPE_BOX_SHADOW) {
        let w = max(primParams[base + 0u], 1e-4);
        let h = max(primParams[base + 1u], 1e-4);
        let r = max(primParams[base + 2u], 0.0);
        let d = pickSdRoundedBox((in.uv - 0.5) * vec2f(w, h), vec2f(w, h) * 0.5, vec4f(r, r, r, r));
        if (d > 0.0) {
            discard;
        }
        return in.encodedId;
    }

    if (in.primType == PRIM_TYPE_BEZIER) {
        let p0 = vec2f(primParams[base + 0u], primParams[base + 1u]);
        let p1 = vec2f(primParams[base + 2u], primParams[base + 3u]);
        let p2 = vec2f(primParams[base + 4u], primParams[base + 5u]);
        let halfW = max(primParams[base + 6u], 0.01) * 0.5;
        if (in.uv.x < -halfW || in.uv.x > 1.0 + halfW || in.uv.y < -halfW || in.uv.y > 1.0 + halfW) {
            discard;
        }
        if (pickDistToQuadraticBezier(in.uv, p0, p1, p2) > halfW) {
            discard;
        }
        return in.encodedId;
    }

    return in.encodedId;
}
