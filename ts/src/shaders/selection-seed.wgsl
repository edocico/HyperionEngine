// Selection seed pass: renders selected entities (all primitive types 0..5,
// opaque + transparent, excluding hidden bit 7 and Light2D type 6) into a
// JFA seed texture. Selected pixels write relative texel delta (0.0, 0.0,
// f32(styleIndex), 1.0) without normalized UV quantization; unselected/hidden/
// Light2D instances emit degenerate triangles, and textured quads discard
// transparent pixels (alpha < 0.5) for alpha-aware outlines.

struct CameraUniform {
    viewProjection: mat4x4f,
    viewportWidth: f32,
    viewportHeight: f32,
    _pad0: f32,
    _pad1: f32,
};

@group(0) @binding(0) var<uniform> camera: CameraUniform;
@group(0) @binding(1) var<storage, read> transforms: array<mat4x4f>;
@group(0) @binding(2) var<storage, read> visibleIndices: array<u32>;
@group(0) @binding(3) var<storage, read> selectionMask: array<u32>;
@group(0) @binding(4) var<storage, read> renderMeta: array<u32>;
@group(0) @binding(5) var<storage, read> primParams: array<f32>;
@group(0) @binding(6) var<storage, read> texLayerIndices: array<u32>;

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

struct VertexOutput {
    @builtin(position) clipPosition: vec4f,
    @location(0) @interpolate(flat) styleIndex: u32,
    @location(1) uv: vec2f,
    @location(2) @interpolate(flat) entityIdx: u32,
    @location(3) @interpolate(flat) primType: u32,
    @location(4) @interpolate(flat) texPacked: u32,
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

const TEX_OVERFLOW_SHIFT: u32 = 31u;
const TEX_TIER_SHIFT: u32 = 16u;
const TEX_TIER_MASK: u32 = 0x7u;
const TEX_LAYER_MASK: u32 = 0xFFFFu;
const TEX_GENERATION_SHIFT: u32 = 19u;
const TEX_GENERATION_MASK: u32 = 0x7FFu;
const TEX_STANDALONE_TIER: u32 = 4u;

fn sampleSeedTexAlpha(entityIdx: u32, uvIn: vec2f, packed: u32) -> f32 {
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

// @protocol-begin(selection-seed)
// @generated by scripts/gen-protocol.mjs from protocol/protocol.json — DO NOT EDIT
const PRIM_TYPE_MASK: u32 = 0x7Fu;
const HIDDEN_BIT: u32 = 1u << 7u;
const PRIM_TYPE_LINE: u32 = 1u;
const PRIM_TYPE_LIGHT2D: u32 = 6u;
// @protocol-end

@vertex
fn vs_main(
    @location(0) position: vec3f,
    @builtin(instance_index) instanceIdx: u32,
) -> VertexOutput {
    let entityIdx = visibleIndices[instanceIdx];
    let selected = selectionMask[entityIdx];
    let meta1 = renderMeta[entityIdx * 2u + 1u];
    let hidden = (meta1 & HIDDEN_BIT) != 0u;
    let primType = meta1 & PRIM_TYPE_MASK;

    var out: VertexOutput;

    if (selected == 0u || hidden || primType == PRIM_TYPE_LIGHT2D) {
        out.clipPosition = vec4f(0.0, 0.0, 0.0, 1.0);
        return out;
    }

    let model = transforms[entityIdx];
    if (primType == PRIM_TYPE_LINE) {
        out.clipPosition = computeLineClipPosition(position, entityIdx, model);
    } else {
        out.clipPosition = camera.viewProjection * model * vec4f(position, 1.0);
    }
    out.styleIndex = min(selected, 15u);
    out.uv = position.xy + 0.5;
    out.entityIdx = entityIdx;
    out.primType = primType;
    out.texPacked = texLayerIndices[entityIdx];
    return out;
}

@fragment
fn fs_main(in: VertexOutput) -> @location(0) vec4f {
    if (in.primType == 0u && in.texPacked != 0u) {
        if (sampleSeedTexAlpha(in.entityIdx, in.uv, in.texPacked) < 0.5) {
            discard;
        }
    }
    // Relative texel delta (0, 0), style index in .b (1..15, bit-exact in f16), inside = 1.0.
    return vec4f(0.0, 0.0, f32(in.styleIndex), 1.0);
}
