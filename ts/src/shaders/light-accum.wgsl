// Light accumulation (Phase 17, Task 9; directional shadows: round 2026-09-27,
// step 6; one light list and the mix blend: step 7; sprite lights: step 8):
// the lights in view, drawn into the half-resolution light buffer in the order
// of the frame's light list. The buffer is cleared to the ambient light, and
// ForwardPass multiplies lit sprites by it.
//
// The list (lightOrder, built on the CPU by deriveLightGroups) holds every
// Light2D the cull's exact sphere test keeps: add and sub lights first, then
// mix lights, each class back to front by world z, then by external id (the
// higher id later, in front). ONE premultiplied "over" blend serves every blend
// mode: rgb + dst * (1 - a). An add or sub light returns alpha 0, so it adds
// (or takes away) its light, bit for bit as the additive blend did before step
// 7. A mix light returns (color * w, w), w its intensity: the buffer moves
// toward the light's colour, dst * (1 - w) + color * w.
//
// Point and spot lights are a quad covering their range, around the light's
// position. A sprite light is the square of half-side `range` around its
// position, turned with its local +x axis (spriteAxes): its corners lie
// range * sqrt(2) away, its culling radius (systems.rs update_bounding_radii).
// The size of the transform's scale is ignored, because a light's extent IS
// its range (the same rule as its culling radius). Global and directional
// lights cover the screen. Light2D primParams: [colorR, colorG, colorB] with
// energy premultiplied, range, innerCos, outerCos, falloff, shadowIntensity; a
// sprite light reads the colour, the range and shadowIntensity only.
//
// Spot and directional lights shine toward their local +x axis (lightFacing),
// and a sprite light's square turns with it. A directional light (a sun) has
// no position: each caster's shadow runs along that axis, away from the light,
// for `range` world units and fades out over the last quarter, at a fixed
// apparent angle, u.sourceFraction. Its march gets 4x the step budget of a
// point or spot light (sunShadow). Global lights never cast shadows in the lit
// backend: their shadowIntensity is ignored.
//
// A sprite light (round step 8) takes its shape from its cookie: the entity's
// texture, in the engine's texture tiers (group 1, declared as the prelude
// declares it), sampled at LOD 0 by sampleTier, a copy of the prelude's, at
// the uv a textured quad gives its image, turned over at the lookup as the
// prelude's sampleTierOrWhite turns every tier image: upright, its first row
// along the light's local +y. No falloff and no cone: it lights
// color * rgb * a, and a mix sprite light moves the buffer toward color * rgb
// by a. Its shadows march from its centre, like a point light's. Without a
// texture (layer 0 of its packed index: the untextured index 0, or the layer
// every tier array reserves) or with a range of 0 or less it draws nothing:
// vs_main drops it like a light outside the group. Nor does a layer past the
// end of its array (cookieLayers), which a sample would clamp to the last one.

// Scalars after the matrix only: see src/shaders/uniform-layout.test.ts.
struct LightUniform {
    viewProjection: mat4x4f,
    shadowSteps: u32,
    shadowHardness: f32,
    // A light's source radius as a fraction of its range (LIGHT_SOURCE_FRACTION),
    // and a directional light's penumbra angle in radians (sunShadow): the
    // penumbra's width per unit of distance, about the source's angular diameter.
    sourceFraction: f32,
    // The light group being accumulated (design 2026-09-26): a light draws only
    // if its mask (renderMeta bits 16-31) meets these layers.
    groupLayers: u32,
    // Viewport light-buffer size and SDF oversize margin, in SDF texels (round step 8c).
    bufWidth: f32,
    bufHeight: f32,
    sdfPadX: f32,
    sdfPadY: f32,
};

@group(0) @binding(0) var<uniform> u: LightUniform;
@group(0) @binding(1) var<storage, read> transforms: array<mat4x4f>;
// The frame's light list, slots in draw order: instance i draws the i-th
// light. Written once per frame by LightAccumStage.prepare(); every group
// draws all of it (vs_main drops a light outside the group's layers).
@group(0) @binding(2) var<storage, read> lightOrder: array<u32>;
@group(0) @binding(3) var<storage, read> primParams: array<f32>;
@group(0) @binding(4) var<storage, read> renderMeta: array<u32>;
// The packed signed SDF: (inside: 1b | valid: 1b | x: 15b | y: 15b), see sdf-jfa.wgsl.
// Fragment-only since round step 8c (directionalRay uses bufWidth/bufHeight).
@group(0) @binding(5) var sdf: texture_2d<u32>;
// The packed texture index of every slot (the pool's tex-indices column):
// overflow bit 31, tier bits 16-18, layer bits 0-15. vs_main reads it for a
// sprite light's cookie; LightAccumStage's layout makes it vertex-only.
@group(0) @binding(6) var<storage, read> texLayerIndices: array<u32>;
// C5.3: per-slot light extras: [sourceAngle, shadowHardness, cookieMipLod, 0].
@group(0) @binding(7) var<storage, read> lightExtra: array<vec4f>;

// Group 1: the engine's texture tiers, a sprite light's cookie (round step 8).
// Declared exactly as primitives/prelude.wgsl declares them (bindings, names,
// types): LightAccumStage binds the prelude's layout, textureTierLayoutEntries(),
// through a TextureTierBinding, and light-accum-stage.test.ts compares the two.
// FRAGMENT only: only fs_main samples a cookie.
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

// @protocol-begin(light-accum)
// @generated by scripts/gen-protocol.mjs from protocol/protocol.json — DO NOT EDIT
const LIGHT_TYPE_SHIFT: u32 = 11u;
const LIGHT_TYPE_MASK: u32 = 7u;
const LIGHT_BLEND_SHIFT: u32 = 14u;
const LIGHT_BLEND_MASK: u32 = 3u;
const LIGHT_MASK_SHIFT: u32 = 16u;
const POINT: u32 = 0u;
const SPOT: u32 = 1u;
const DIRECTIONAL: u32 = 2u;
const GLOBAL: u32 = 3u;
const SPRITE: u32 = 4u;
const BLEND_SUB: u32 = 1u;
const BLEND_MIX: u32 = 2u;
const TEX_OVERFLOW_SHIFT: u32 = 31u;
const TEX_NEAREST_SHIFT: u32 = 30u;
const TEX_TIER_SHIFT: u32 = 16u;
const TEX_TIER_MASK: u32 = 0x7u;
const TEX_LAYER_MASK: u32 = 0xFFFFu;
const TEX_GENERATION_SHIFT: u32 = 19u;
const TEX_GENERATION_MASK: u32 = 0x7FFu;
const TEX_STANDALONE_TIER: u32 = 4u;
// @protocol-end

// A sun's shadow keeps full strength for this fraction of its length, then
// fades out (sunFade).
const SUN_FADE_START: f32 = 0.75;

struct VertexOutput {
    @builtin(position) position: vec4f,
    @location(0) world: vec2f,
    @location(1) screenUV: vec2f,
    @location(2) @interpolate(flat) entityIdx: u32,
    // A directional light's shadow ray (directionalRay): the same at every
    // vertex of the light, hence flat.
    @location(3) @interpolate(flat) sunRay: vec3f,
    // A sprite light's cookie (0 for every other light): the uv a textured
    // quad gives its image (quad_vs: the vertex position + 0.5; fs_main turns
    // v over before the sample, as the prelude's sampleTierOrWhite does), and
    // the packed texture index as the prelude's finishVertex decodes it. The
    // prelude's names: sampleTier below is its copy, text for text.
    @location(4) uv: vec2f,
    @location(5) @interpolate(flat) texTier: u32,
    @location(6) @interpolate(flat) texLayer: u32,
    @location(7) @interpolate(flat) isOverflow: u32,
    @location(8) @interpolate(flat) isNearest: u32,
    @location(9) @interpolate(flat) texPacked: u32,
};

fn lightType(e: u32) -> u32 {
    return (renderMeta[e * 2u + 1u] >> LIGHT_TYPE_SHIFT) & LIGHT_TYPE_MASK;
}

fn toScreenUV(clip: vec4f) -> vec2f {
    let ndc = clip.xy / clip.w;
    return vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
}

// The way a light's light travels: its local +x axis, column 0 of the world
// matrix (sx * (cos, sin)). A spot's cone axis and a directional light's
// direction: one rule for both. The scale enters only through its sign (a
// negative x-scale mirrors the light); a zero x-scale falls back to world +x.
fn lightFacing(m: mat4x4f) -> vec2f {
    let axis = m[0].xy;
    return select(vec2f(1.0, 0.0), normalize(axis), length(axis) > 1e-6);
}

// A sprite light's axes, the columns of the result: its facing (lightFacing,
// its local +x) and the side axis a quarter turn from it, turned over when
// the transform mirrors: dot(side, column 1) = det / |column 0|, the sign of
// the determinant of the matrix's 2D part (Gram-Schmidt from column 0). So
// the cookie lies on the square as a textured quad's image lies on the quad
// (its uv mapping: the entity pipelines cull a mirrored quad, this one culls
// no face), mirrored by a negative x- or y-scale and turned half a turn by
// both, whatever the scale's size. Orthonormal under any transform, a sheared
// parent's included: the corners stay range * sqrt(2) from the centre, inside
// the culling radius. Below lightFacing's 1e-6 (a zero x-scale) the facing is
// world +x, as a spot's is, and the side axis follows column 1's y: a
// degenerate frame. A zero y-scale keeps the side axis unmirrored.
fn spriteAxes(m: mat4x4f) -> mat2x2f {
    let facing = lightFacing(m);
    let side = vec2f(-facing.y, facing.x);
    return mat2x2f(facing, select(side, -side, dot(side, m[1].xy) < 0.0));
}

// A directional light's shadow ray, computed by vs_main at every vertex of the
// light (the same value at each: one per light): the unit direction TOWARD
// the light in texels of the bound SDF (xy), and the shadow's length, `range`
// world units, in those texels (z). The facing is projected as a vector
// (w = 0), so the camera's translation drops out. That is exact only for an
// orthographic camera, whose clip w is the same at every point, and the only
// kind the engine builds (camera.ts). The y flip is toScreenUV's (the world is
// y-up, the texture y-down). The bounded product below assumes `texels` is
// finite: from a zoom of about 6.8e17, length(perUnit) overflows f32 and the
// ray is NaN (0 * inf). Nothing guards that; no camera gets there.
fn directionalRay(e: u32) -> vec3f {
    let size = vec2f(u.bufWidth, u.bufHeight);
    let clip = (u.viewProjection * vec4f(-lightFacing(transforms[e]), 0.0, 0.0)).xy;
    let perUnit = vec2f(clip.x, -clip.y) * 0.5 * size;  // one world unit toward the light, in texels
    let texels = length(perUnit);
    if (texels < 1e-6) {
        return vec3f(0.0);  // a degenerate camera: no shadow
    }
    // The shadow's length in texels. Rust accepts any finite range, and
    // CameraAPI.zoom has no upper bound: bound the PRODUCT without computing it
    // first (1e30 / texels is finite for texels >= 1e-6). A range of 0 or less
    // casts no shadow.
    let reach = min(max(primParams[e * 8u + 3u], 0.0), 1e30 / texels) * texels;
    return vec3f(perUnit / texels, reach);
}

@vertex
fn vs_main(
    @location(0) position: vec3f,
    @builtin(instance_index) instanceIdx: u32,
) -> VertexOutput {
    let e = lightOrder[instanceIdx];
    var out: VertexOutput;
    // Not in this group's layers: a degenerate triangle, nothing rasterised.
    // A light with mask 0 lights nothing.
    if (((renderMeta[e * 2u + 1u] >> LIGHT_MASK_SHIFT) & u.groupLayers) == 0u) {
        out.position = vec4f(0.0, 0.0, 0.0, 1.0);
        return out;
    }
    out.entityIdx = e;
    let kind = lightType(e);
    if (kind > SPRITE) {
        out.position = vec4f(0.0, 0.0, 0.0, 1.0);
        return out;
    }
    if (kind == GLOBAL || kind == DIRECTIONAL) {
        out.position = vec4f(position.xy * 2.0, 0.0, 1.0);
        if (kind == DIRECTIONAL) {
            out.sunRay = directionalRay(e);
        }
    } else {
        let m = transforms[e];
        let center = m[3].xy;
        let range = primParams[e * 8u + 3u];
        if (kind == SPRITE) {
            // Its cookie's packed index, decoded as the prelude's finishVertex
            // decodes it.
            let packed = texLayerIndices[e];
            let isOverflow = (packed >> TEX_OVERFLOW_SHIFT) & 1u;
            let isNearest = (packed >> TEX_NEAREST_SHIFT) & 1u;
            let tier = (packed >> TEX_TIER_SHIFT) & TEX_TIER_MASK;
            let layer = packed & TEX_LAYER_MASK;
            // No texture or no extent: nothing rasterised. Layer 0 is reserved
            // in every tier array, primary or overflow, and never holds a
            // texture (the untextured index 0, tier 0 layer 0, is one of
            // them): white in an rgba8 array, transparent black in a BC7 one,
            // ASTC's error colour (opaque magenta, or NaN) in an ASTC one, a
            // light that would depend on the device. A range of 0 or less gets
            // culling radius 0, which still lists the light while its centre
            // is in view (a negative range would draw the square turned half a
            // turn): drop it here. A sprite light has no shape but its cookie.
            if (layer == 0u || !(range > 0.0)) {
                out.position = vec4f(0.0, 0.0, 0.0, 1.0);
                return out;
            }
            out.world = center + spriteAxes(m) * (position.xy * 2.0 * range);
            out.uv = position.xy + 0.5;
            out.texTier = tier;
            out.texLayer = layer;
            out.isOverflow = isOverflow;
            out.isNearest = isNearest;
            out.texPacked = packed;
        } else {
            out.world = center + position.xy * 2.0 * range;
        }
        out.position = u.viewProjection * vec4f(out.world, 0.0, 1.0);
    }
    out.screenUV = toScreenUV(out.position);
    return out;
}

// Map viewport UV [0, 1] into padded SDF texel coordinates. When sdfOversize == 1.0,
// sdfPadX == 0 and sdfPadY == 0, matching `uv * vec2f(textureDimensions(sdf))`.
fn toSdfTexel(uv: vec2f) -> vec2f {
    return uv * vec2f(u.bufWidth, u.bufHeight) + vec2f(u.sdfPadX, u.sdfPadY);
}

// Signed distance, in SDF texels, at `texel`: negative inside an occluder.
// Returns a large distance when the field found no texel of the other kind
// anywhere, which means there is no occluder in view. The clamp is not dead
// code: it holds rule (4) of the march (a sun stops at the SDF's exit), whose
// last sample can still land on index `size` in f32. Padding the SDF (round
// step 8c) must keep it.
fn sdfDistance(texel: vec2i, size: vec2i) -> f32 {
    let q = clamp(texel, vec2i(0), size - vec2i(1));
    let packed = textureLoad(sdf, q, 0).r;
    if ((packed & 2u) == 0u) {
        return 1e6;
    }
    let seed = vec2i(i32((packed >> 2u) & 0x7fffu), i32((packed >> 17u) & 0x7fffu));
    let d = length(vec2f(seed - q));
    return select(d, -d, (packed & 1u) != 0u);
}

// A caster t texels from the pixel casts at this strength. `reach` <= 0: full
// strength everywhere (point, spot and sprite lights). A sun: full strength
// for the first SUN_FADE_START of its shadow's length, then a smoothstep down
// to 0 at the end (C1 at both ends: no Mach band on a smooth floor). The
// early return keeps smoothstep from ever seeing equal edges.
fn sunFade(t: f32, reach: f32) -> f32 {
    if (reach <= 0.0) {
        return 1.0;
    }
    return 1.0 - smoothstep(SUN_FADE_START * reach, reach, t);
}

// How much of the light reaches a pixel, 0..1. A sphere march on the signed SDF
// from `origin` along the unit `dir`, in SDF texels, for `travel` texels, with
// Quilez's soft-shadow term: h/t is the angle the nearest occluder subtends
// from the current point, compared with `angle`. That comparison is what makes
// the penumbra: it ramps from 0 to 1 over angle * t texels on the lit side of
// the edge, the width a source of angular DIAMETER `angle` would give (the
// penumbra's width per texel of distance).
//
// pointShadow and sunShadow choose origin, dir, travel, angle and the step
// budget; everything below is shared. `fadeReach` > 0 (a sun): a caster t
// texels away casts at strength sunFade(t, fadeReach). 0 (point, spot,
// sprite): every select below takes its false operand, exactly the arithmetic
// of before step 6. `steps`: the SDF reads after the first, both loops
// together: u.shadowSteps for a point, spot or sprite light, as before
// step 6; 4x that for a sun (sunShadow).
//
// This is deliberately the ORIGINAL form, not the Aaltonen correction
// (y = h*h / (2*ph), d = sqrt(h*h - y*y), ...). That correction assumes an
// exact SDF, and a jump-flood field only ever over-estimates h (design §6.2,
// A1). The y term amplifies exactly that error, so the "better" formula would
// make shadows worse here (§7.3, A2).
fn shadow(origin: vec2f, dir: vec2f, travel: f32, angle: f32, fadeReach: f32, steps: u32) -> f32 {
    let size = vec2i(textureDimensions(sdf));
    let fading = fadeReach > 0.0;
    var t = 0.0;
    var h = sdfDistance(vec2i(origin), size);
    var i = 0u;
    // A pixel inside an occluder (a sprite that both casts and receives) is not
    // shadowed by the occluder it belongs to, but must be by every other one:
    // leave it first, then march. Inside, |h| is the distance to the nearest
    // free texel, a lower bound on the way out in any direction, so a step of
    // |h| never overshoots the exit. Returning "lit" here instead left every
    // such sprite fully lit inside a wall's shadow.
    while (h <= 0.0 && i < steps) {
        t += max(-h, 1.0);
        if (t >= travel) {
            return 1.0;  // the light (a sun: the end of the ray) is inside the same occluder
        }
        h = sdfDistance(vec2i(origin + dir * t), size);
        i++;
    }
    if (h <= 0.0) {
        return 1.0;  // never got out: no other occluder was tested
    }
    // Penumbra distances run from where the ray leaves its own occluder (the
    // pixel itself, for a pixel in free space). Measured from the pixel, a
    // sprite would go dark along its own outline, where h is ~0.
    let start = t;
    var res = 1.0;
    t += max(h, 1.0);
    for (; i < steps; i++) {
        if (t >= travel) {
            break;
        }
        h = sdfDistance(vec2i(origin + dir * t), size);
        if (h <= 0.0) {
            // Every later caster is farther away, so fainter: this is the minimum.
            return select(0.0, min(res, 1.0 - sunFade(t, fadeReach)), fading);
        }
        let q = h / ((t - start) * angle);
        res = min(res, select(q, 1.0 - sunFade(t, fadeReach) * (1.0 - q), fading));
        t += h;
    }
    // Out of steps before the end of the ray: the rest of it is unproven. A
    // ray hugging a long wall spends its steps 1-2 texels at a time, and the
    // running `res` alone lit pixels squarely behind the wall. Returning 0
    // would darken long rays through open space instead. Assume the clearance
    // stays the last one seen, all the way to the end of the ray (a sun: at
    // the fade of the point where the steps ran out, the darkest one left).
    if (t < travel) {
        let q = h / ((travel - start) * angle);
        res = min(res, select(q, 1.0 - sunFade(t, fadeReach) * (1.0 - q), fading));
    }
    return clamp(res, 0.0, 1.0);
}

// A point, spot or sprite light: from the pixel toward the light's centre, at
// the light's apparent angle min(1/k, sourceRadius / travel). Quilez's k alone
// is a CONSTANT angle, the apparent size of a light at infinity; for a torch
// it is a light whose radius grows with the pixel's distance (travel/k), and a
// light beside a wall then darkened pixels on the far side of it, because the
// last steps of their march pass within h of the wall. Measured 2026-09-26:
// free rays 23-42% darker, in radial bands. The second term is the light's
// real size, so a far pixel sees a small light. It is an angular RADIUS, and
// shadow() reads `angle` as an angular DIAMETER: the penumbra is that of a
// source sourceRadius texels wide, half the size the name says. Tuned and
// measured that way (2026-09-26); a factor of 2 here would widen every point,
// spot and sprite penumbra.
fn pointShadow(fromUV: vec2f, toUV: vec2f, sourceRadius: f32, hardness: f32) -> f32 {
    let fsize = vec2f(textureDimensions(sdf));
    let origin = toSdfTexel(fromUV);
    let lightPos = toSdfTexel(toUV);
    let dist = distance(origin, lightPos);
    if (dist < 1.0) {
        return 1.0;
    }
    let dir = (lightPos - origin) / dist;
    let angle = min(1.0 / max(hardness, 1e-4), sourceRadius / dist);
    let travel = min(dist, exitDistance(origin, dir, fsize));
    if (travel < 1.0) {
        return 1.0;
    }
    return shadow(origin, dir, travel, angle, 0.0, u.shadowSteps);
}

// Texels from `origin` (inside the texture) to where a ray along the unit
// `dir` leaves the size.x x size.y rectangle: a slab test. An axis the ray
// does not move along never ends it; a unit dir moves along at least one.
fn exitDistance(origin: vec2f, dir: vec2f, size: vec2f) -> f32 {
    let moving = abs(dir) > vec2f(1e-6);
    let side = select(vec2f(0.0), size, dir > vec2f(0.0));
    let t = select(vec2f(1e30), (side - origin) / select(vec2f(1.0), dir, moving), moving);
    return min(t.x, t.y);
}

// A directional light: from the pixel toward the light, for the shadow's
// length (`ray.z`, its range) or until the ray leaves the SDF, whichever comes
// first. Beyond the SDF nothing is known, and it counts as lit: the clamped
// read would repeat the edge texel forever, and a light at infinity would make
// the out-of-steps rule 0. A light at infinity has a constant apparent size:
// u.sourceFraction (0.02 rad, about 1.15 degrees), the penumbra's width per
// unit of distance, i.e. about the source's angular diameter; the same angle
// every point light has at the edge of its range (not 1/k: 0.125 rad is 13x
// the real sun's diameter, 0.0093 rad).
//
// A sun marches 4x the budget of a point or spot light (sub-decision 2 (b) of
// round step 6). An axis-aligned sun's rays graze the faces parallel to them
// (an unrotated caster's) for their whole length, 1-2 texels a step: at the
// default 48 steps they ran out of steps over ~1% of the step-6 bench's light
// buffer (off by more than 0.1 sun), at 192 over 0.1% at most (GPU A/B,
// docs/plans/assets/2026-09-30-step6/penumbra-ab-m2.json). Point, spot and
// sprite lights keep u.shadowSteps: point and spot pixels are those of before
// step 6.
fn sunShadow(fromUV: vec2f, ray: vec3f, sourceAngle: f32) -> f32 {
    let fsize = vec2f(textureDimensions(sdf));
    let origin = toSdfTexel(fromUV);
    let travel = min(ray.z, exitDistance(origin, ray.xy, fsize));
    if (travel < 1.0) {
        return 1.0;
    }
    return shadow(origin, ray.xy, travel, sourceAngle, ray.z, 4u * u.shadowSteps);
}

// The light types that cast shadows in the lit backend. A sprite light casts
// from its centre, like a point light (round step 8). Never GLOBAL: it has no
// position and no direction to cast from, and its shadowIntensity is ignored.
// light-groups.ts counts exactly these as shadowed (SHADOWED_LIGHT_TYPES);
// light-groups.test.ts ties the two lists.
fn shadowedLightType(kind: u32) -> bool {
    return kind == POINT || kind == SPOT || kind == DIRECTIONAL || kind == SPRITE;
}

// The texel at in.uv from the entity's tier (with overflow support), RAW like
// the prelude's: it would sample layer 0 like any other, but vs_main drops a
// layer-0 sprite light and fs_main discards a layer past its array
// (cookieLayers) first. A COPY of the prelude's sampleTier
// (primitives/prelude.wgsl), text for text, which
// light-accum-stage.test.ts compares: a new tier changes both. LOD 0,
// explicitly: the call sits in one light type's branch, non-uniform control
// flow, where only an explicit level is legal, and the tiers fill mip 0 only.
struct ResolvedTex {
    valid: u32,
    physTier: u32,
    physLayer: u32,
    isOverflow: u32,
    samplerMode: u32,
    standaloneSlot: u32,
    isLinear: u32,
    width: u32,
    height: u32,
};

fn resolveTexEntry(packed: u32) -> ResolvedTex {
    var out: ResolvedTex;
    let handleOverflow = (packed >> TEX_OVERFLOW_SHIFT) & 1u;
    let handleNearest = (packed >> TEX_NEAREST_SHIFT) & 1u;
    let handleGen = (packed >> TEX_GENERATION_SHIFT) & TEX_GENERATION_MASK;
    let handleTier = (packed >> TEX_TIER_SHIFT) & TEX_TIER_MASK;
    let handleSlot = packed & TEX_LAYER_MASK;
    if (handleOverflow == 0u && handleTier == 0u && handleSlot == 0u) {
        out.valid = 1u;
        out.width = 64u;
        out.height = 64u;
        return out;
    }
    let bucket = select(select(handleTier, 4u + handleTier, handleOverflow != 0u), 8u, handleTier == TEX_STANDALONE_TIER);
    let tableIdx = bucket * 256u + (handleSlot & 0xFFu);
    if (tableIdx < arrayLength(&texTable)) {
        let entry = texTable[tableIdx];
        if ((entry.physTierAndFlags & 0x80000000u) != 0u) {
            let entryGen = (entry.physTierAndFlags >> 8u) & TEX_GENERATION_MASK;
            if (entryGen != handleGen || entry.width == 0u || entry.height == 0u) {
                out.valid = 0u;
                return out;
            }
            out.valid = 1u;
            out.physTier = entry.physTierAndFlags & 0x7u;
            out.isOverflow = (entry.physTierAndFlags >> 3u) & 1u;
            let tableSampler = (entry.physTierAndFlags >> 4u) & 0x7u;
            out.samplerMode = select(tableSampler, 1u, tableSampler == 0u && handleNearest != 0u);
            out.isLinear = (entry.physTierAndFlags >> 7u) & 1u;
            out.standaloneSlot = (entry.physTierAndFlags >> 19u) & 0x1Fu;
            out.physLayer = entry.physLayer;
            out.width = entry.width;
            out.height = entry.height;
            return out;
        }
    }
    out.valid = 1u;
    out.physTier = handleTier;
    out.physLayer = handleSlot;
    out.isOverflow = handleOverflow;
    out.samplerMode = handleNearest;
    let fallbackSize = 64u << min(handleTier, 3u);
    out.width = fallbackSize;
    out.height = fallbackSize;
    return out;
}

fn sampleExtLod(slot: u32, mode: u32, uv: vec2f, lod: f32) -> vec4f {
    switch mode {
        case 1u: {
            switch slot {
                case 1u: { return textureSampleLevel(ext1Tex, texSamplerNearest, uv, 0.0); }
                case 2u: { return textureSampleLevel(ext2Tex, texSamplerNearest, uv, 0.0); }
                case 3u: { return textureSampleLevel(ext3Tex, texSamplerNearest, uv, 0.0); }
                case 4u: { return textureSampleLevel(ext4Tex, texSamplerNearest, uv, 0.0); }
                case 5u: { return textureSampleLevel(ext5Tex, texSamplerNearest, uv, 0.0); }
                default: { return textureSampleLevel(ext0Tex, texSamplerNearest, uv, 0.0); }
            }
        }
        case 2u: {
            switch slot {
                case 1u: { return textureSampleLevel(ext1Tex, texSamplerRepeat, uv, lod); }
                case 2u: { return textureSampleLevel(ext2Tex, texSamplerRepeat, uv, lod); }
                case 3u: { return textureSampleLevel(ext3Tex, texSamplerRepeat, uv, lod); }
                case 4u: { return textureSampleLevel(ext4Tex, texSamplerRepeat, uv, lod); }
                case 5u: { return textureSampleLevel(ext5Tex, texSamplerRepeat, uv, lod); }
                default: { return textureSampleLevel(ext0Tex, texSamplerRepeat, uv, lod); }
            }
        }
        case 3u: {
            switch slot {
                case 1u: { return textureSampleLevel(ext1Tex, texSamplerMirror, uv, lod); }
                case 2u: { return textureSampleLevel(ext2Tex, texSamplerMirror, uv, lod); }
                case 3u: { return textureSampleLevel(ext3Tex, texSamplerMirror, uv, lod); }
                case 4u: { return textureSampleLevel(ext4Tex, texSamplerMirror, uv, lod); }
                case 5u: { return textureSampleLevel(ext5Tex, texSamplerMirror, uv, lod); }
                default: { return textureSampleLevel(ext0Tex, texSamplerMirror, uv, lod); }
            }
        }
        case 4u: {
            switch slot {
                case 1u: { return textureSampleLevel(ext1Tex, texSamplerAniso, uv, lod); }
                case 2u: { return textureSampleLevel(ext2Tex, texSamplerAniso, uv, lod); }
                case 3u: { return textureSampleLevel(ext3Tex, texSamplerAniso, uv, lod); }
                case 4u: { return textureSampleLevel(ext4Tex, texSamplerAniso, uv, lod); }
                case 5u: { return textureSampleLevel(ext5Tex, texSamplerAniso, uv, lod); }
                default: { return textureSampleLevel(ext0Tex, texSamplerAniso, uv, lod); }
            }
        }
        case 5u: {
            switch slot {
                case 1u: { return textureSampleLevel(ext1Tex, texSamplerRepeatAniso, uv, lod); }
                case 2u: { return textureSampleLevel(ext2Tex, texSamplerRepeatAniso, uv, lod); }
                case 3u: { return textureSampleLevel(ext3Tex, texSamplerRepeatAniso, uv, lod); }
                case 4u: { return textureSampleLevel(ext4Tex, texSamplerRepeatAniso, uv, lod); }
                case 5u: { return textureSampleLevel(ext5Tex, texSamplerRepeatAniso, uv, lod); }
                default: { return textureSampleLevel(ext0Tex, texSamplerRepeatAniso, uv, lod); }
            }
        }
        default: {
            switch slot {
                case 1u: { return textureSampleLevel(ext1Tex, texSampler, uv, lod); }
                case 2u: { return textureSampleLevel(ext2Tex, texSampler, uv, lod); }
                case 3u: { return textureSampleLevel(ext3Tex, texSampler, uv, lod); }
                case 4u: { return textureSampleLevel(ext4Tex, texSampler, uv, lod); }
                case 5u: { return textureSampleLevel(ext5Tex, texSampler, uv, lod); }
                default: { return textureSampleLevel(ext0Tex, texSampler, uv, lod); }
            }
        }
    }
}

fn sampleTierLod(in: VertexOutput, lod: f32) -> vec4f {
    let res = resolveTexEntry(in.texPacked);
    if (res.valid == 0u) {
        return vec4f(0.0);
    }
    if (res.physTier == TEX_STANDALONE_TIER) {
        return sampleExtLod(res.standaloneSlot, res.samplerMode, in.uv, lod);
    }
    var texColor: vec4f;
    switch res.samplerMode {
        case 1u: {
            if (res.isOverflow == 0u) {
                switch res.physTier {
                    case 1u: { texColor = textureSampleLevel(tier1Tex, texSamplerNearest, in.uv, res.physLayer, 0.0); }
                    case 2u: { texColor = textureSampleLevel(tier2Tex, texSamplerNearest, in.uv, res.physLayer, 0.0); }
                    case 3u: { texColor = textureSampleLevel(tier3Tex, texSamplerNearest, in.uv, res.physLayer, 0.0); }
                    default: { texColor = textureSampleLevel(tier0Tex, texSamplerNearest, in.uv, res.physLayer, 0.0); }
                }
            } else {
                switch res.physTier {
                    case 1u: { texColor = textureSampleLevel(ovf1Tex, texSamplerNearest, in.uv, res.physLayer, 0.0); }
                    case 2u: { texColor = textureSampleLevel(ovf2Tex, texSamplerNearest, in.uv, res.physLayer, 0.0); }
                    case 3u: { texColor = textureSampleLevel(ovf3Tex, texSamplerNearest, in.uv, res.physLayer, 0.0); }
                    default: { texColor = textureSampleLevel(ovf0Tex, texSamplerNearest, in.uv, res.physLayer, 0.0); }
                }
            }
        }
        case 2u: {
            if (res.isOverflow == 0u) {
                switch res.physTier {
                    case 1u: { texColor = textureSampleLevel(tier1Tex, texSamplerRepeat, in.uv, res.physLayer, lod); }
                    case 2u: { texColor = textureSampleLevel(tier2Tex, texSamplerRepeat, in.uv, res.physLayer, lod); }
                    case 3u: { texColor = textureSampleLevel(tier3Tex, texSamplerRepeat, in.uv, res.physLayer, lod); }
                    default: { texColor = textureSampleLevel(tier0Tex, texSamplerRepeat, in.uv, res.physLayer, lod); }
                }
            } else {
                switch res.physTier {
                    case 1u: { texColor = textureSampleLevel(ovf1Tex, texSamplerRepeat, in.uv, res.physLayer, lod); }
                    case 2u: { texColor = textureSampleLevel(ovf2Tex, texSamplerRepeat, in.uv, res.physLayer, lod); }
                    case 3u: { texColor = textureSampleLevel(ovf3Tex, texSamplerRepeat, in.uv, res.physLayer, lod); }
                    default: { texColor = textureSampleLevel(ovf0Tex, texSamplerRepeat, in.uv, res.physLayer, lod); }
                }
            }
        }
        case 3u: {
            if (res.isOverflow == 0u) {
                switch res.physTier {
                    case 1u: { texColor = textureSampleLevel(tier1Tex, texSamplerMirror, in.uv, res.physLayer, lod); }
                    case 2u: { texColor = textureSampleLevel(tier2Tex, texSamplerMirror, in.uv, res.physLayer, lod); }
                    case 3u: { texColor = textureSampleLevel(tier3Tex, texSamplerMirror, in.uv, res.physLayer, lod); }
                    default: { texColor = textureSampleLevel(tier0Tex, texSamplerMirror, in.uv, res.physLayer, lod); }
                }
            } else {
                switch res.physTier {
                    case 1u: { texColor = textureSampleLevel(ovf1Tex, texSamplerMirror, in.uv, res.physLayer, lod); }
                    case 2u: { texColor = textureSampleLevel(ovf2Tex, texSamplerMirror, in.uv, res.physLayer, lod); }
                    case 3u: { texColor = textureSampleLevel(ovf3Tex, texSamplerMirror, in.uv, res.physLayer, lod); }
                    default: { texColor = textureSampleLevel(ovf0Tex, texSamplerMirror, in.uv, res.physLayer, lod); }
                }
            }
        }
        case 4u: {
            if (res.isOverflow == 0u) {
                switch res.physTier {
                    case 1u: { texColor = textureSampleLevel(tier1Tex, texSamplerAniso, in.uv, res.physLayer, lod); }
                    case 2u: { texColor = textureSampleLevel(tier2Tex, texSamplerAniso, in.uv, res.physLayer, lod); }
                    case 3u: { texColor = textureSampleLevel(tier3Tex, texSamplerAniso, in.uv, res.physLayer, lod); }
                    default: { texColor = textureSampleLevel(tier0Tex, texSamplerAniso, in.uv, res.physLayer, lod); }
                }
            } else {
                switch res.physTier {
                    case 1u: { texColor = textureSampleLevel(ovf1Tex, texSamplerAniso, in.uv, res.physLayer, lod); }
                    case 2u: { texColor = textureSampleLevel(ovf2Tex, texSamplerAniso, in.uv, res.physLayer, lod); }
                    case 3u: { texColor = textureSampleLevel(ovf3Tex, texSamplerAniso, in.uv, res.physLayer, lod); }
                    default: { texColor = textureSampleLevel(ovf0Tex, texSamplerAniso, in.uv, res.physLayer, lod); }
                }
            }
        }
        case 5u: {
            if (res.isOverflow == 0u) {
                switch res.physTier {
                    case 1u: { texColor = textureSampleLevel(tier1Tex, texSamplerRepeatAniso, in.uv, res.physLayer, lod); }
                    case 2u: { texColor = textureSampleLevel(tier2Tex, texSamplerRepeatAniso, in.uv, res.physLayer, lod); }
                    case 3u: { texColor = textureSampleLevel(tier3Tex, texSamplerRepeatAniso, in.uv, res.physLayer, lod); }
                    default: { texColor = textureSampleLevel(tier0Tex, texSamplerRepeatAniso, in.uv, res.physLayer, lod); }
                }
            } else {
                switch res.physTier {
                    case 1u: { texColor = textureSampleLevel(ovf1Tex, texSamplerRepeatAniso, in.uv, res.physLayer, lod); }
                    case 2u: { texColor = textureSampleLevel(ovf2Tex, texSamplerRepeatAniso, in.uv, res.physLayer, lod); }
                    case 3u: { texColor = textureSampleLevel(ovf3Tex, texSamplerRepeatAniso, in.uv, res.physLayer, lod); }
                    default: { texColor = textureSampleLevel(ovf0Tex, texSamplerRepeatAniso, in.uv, res.physLayer, lod); }
                }
            }
        }
        default: {
            if (res.isOverflow == 0u) {
                switch res.physTier {
                    case 1u: { texColor = textureSampleLevel(tier1Tex, texSampler, in.uv, res.physLayer, lod); }
                    case 2u: { texColor = textureSampleLevel(tier2Tex, texSampler, in.uv, res.physLayer, lod); }
                    case 3u: { texColor = textureSampleLevel(tier3Tex, texSampler, in.uv, res.physLayer, lod); }
                    default: { texColor = textureSampleLevel(tier0Tex, texSampler, in.uv, res.physLayer, lod); }
                }
            } else {
                switch res.physTier {
                    case 1u: { texColor = textureSampleLevel(ovf1Tex, texSampler, in.uv, res.physLayer, lod); }
                    case 2u: { texColor = textureSampleLevel(ovf2Tex, texSampler, in.uv, res.physLayer, lod); }
                    case 3u: { texColor = textureSampleLevel(ovf3Tex, texSampler, in.uv, res.physLayer, lod); }
                    default: { texColor = textureSampleLevel(ovf0Tex, texSampler, in.uv, res.physLayer, lod); }
                }
            }
        }
    }
    return texColor;
}

fn sampleTier(in: VertexOutput) -> vec4f {
    return sampleTierLod(in, 0.0);
}

// The layer count of the cookie's resolved array. A stale generation or layer
// at/past it does not exist on this renderer (e.g. Mode A placeholder): discard.
fn cookieLayers(in: VertexOutput) -> u32 {
    let res = resolveTexEntry(in.texPacked);
    if (res.valid == 0u) {
        return 0u;
    }
    if (res.physTier == TEX_STANDALONE_TIER) {
        return 1u;
    }
    var layers: u32;
    if (res.isOverflow == 0u) {
        switch res.physTier {
            case 1u: { layers = textureNumLayers(tier1Tex); }
            case 2u: { layers = textureNumLayers(tier2Tex); }
            case 3u: { layers = textureNumLayers(tier3Tex); }
            default: { layers = textureNumLayers(tier0Tex); }
        }
    } else {
        switch res.physTier {
            case 1u: { layers = textureNumLayers(ovf1Tex); }
            case 2u: { layers = textureNumLayers(ovf2Tex); }
            case 3u: { layers = textureNumLayers(ovf3Tex); }
            default: { layers = textureNumLayers(ovf0Tex); }
        }
    }
    return layers;
}

struct LightAccumOut {
    @location(0) color: vec4f,
    @location(1) dir: vec4f,
};

@fragment
fn fs_main(in: VertexOutput) -> LightAccumOut {
    let e = in.entityIdx;
    let p = e * 8u;
    let kind = lightType(e);
    let extra = lightExtra[e];
    let effSourceAngle = select(u.sourceFraction, extra.x, extra.x > 0.0);
    let effHardness = select(u.shadowHardness, extra.y, extra.y > 0.0);
    let cookieMipLod = max(extra.z, 0.0);
    var color = vec3f(primParams[p], primParams[p + 1u], primParams[p + 2u]);
    // The one read of shadowIntensity (slot 7), through the type gate.
    let shadowStrength = select(0.0, clamp(primParams[p + 7u], 0.0, 1.0), shadowedLightType(kind));

    var intensity = 1.0;
    var isSpriteCookie = false;
    var spritePremulRgb = vec3f(1.0);
    var lightDir = vec3f(0.0, 0.0, 1.0);
    var hasDir = false;
    if (kind == POINT || kind == SPOT || kind == SPRITE) {
        let m = transforms[e];
        let center = m[3].xy;
        let range = primParams[p + 3u];
        let toLight = center - in.world;
        let dToLight = length(toLight);
        lightDir = select(vec3f(0.0, 0.0, 1.0), normalize(vec3f(toLight / max(dToLight, 1e-4), 0.55)), dToLight > 1e-4);
        hasDir = true;
        if (kind == SPRITE) {
            let res = resolveTexEntry(in.texPacked);
            if (res.valid == 0u || res.physLayer >= cookieLayers(in)) {
                discard;
            }
            var image = in;
            image.uv = vec2f(in.uv.x, 1.0 - in.uv.y);
            let cookie = sampleTierLod(image, cookieMipLod);
            isSpriteCookie = true;
            // Tier arrays store linear premultiplied (rgb * a, a) since C3.1.
            spritePremulRgb = cookie.rgb;
            intensity = cookie.a;
        } else {
            let d = distance(in.world, center);
            if (d >= range) {
                discard;
            }
            let falloff = max(primParams[p + 6u], 0.0);
            if (falloff > 0.0) {
                let t = 1.0 - d / range;
                if (t <= 0.0) {
                    intensity = 0.0;
                } else {
                    intensity = pow(t, falloff);
                }
            }

            if (kind == SPOT) {
                let facing = lightFacing(m);
                let toPixel = select(facing, (in.world - center) / d, d > 1e-4);
                let cosAngle = dot(facing, toPixel);
                let innerCos = primParams[p + 4u];
                let outerCos = primParams[p + 5u];
                // smoothstep is undefined when its edges meet: a hard cone then.
                // Guard with if/else so smoothstep never executes when outerCos >= innerCos.
                var cone: f32;
                if (innerCos > outerCos + 1e-5) {
                    cone = smoothstep(outerCos, innerCos, cosAngle);
                } else {
                    cone = step(outerCos, cosAngle);
                }
                intensity *= cone;
            }
        }

        // From the light's centre, a sprite light's too.
        if (shadowStrength > 0.0 && intensity > 0.0) {
            let lightUV = toScreenUV(u.viewProjection * vec4f(center, 0.0, 1.0));
            // The source radius in SDF texels: a fraction of the range in viewport
            // buffer scale (invariant to sdfOversize padding).
            let bufSize = vec2f(u.bufWidth, u.bufHeight);
            let edgeUV = toScreenUV(u.viewProjection * vec4f(center + vec2f(range, 0.0), 0.0, 1.0));
            let sourceRadius = max(1.0, distance(lightUV * bufSize, edgeUV * bufSize) * effSourceAngle);
            let shadowFactor = mix(1.0, pointShadow(in.screenUV, lightUV, sourceRadius, effHardness), shadowStrength);
            intensity *= shadowFactor;
            spritePremulRgb *= shadowFactor;
        }
    } else if (kind == DIRECTIONAL) {
        let facing = lightFacing(transforms[e]);
        lightDir = normalize(vec3f(-facing, 0.55));
        hasDir = true;
        if (shadowStrength > 0.0) {
            intensity *= mix(1.0, sunShadow(in.screenUV, in.sunRay, effSourceAngle), shadowStrength);
        }
    }

    let blend = (renderMeta[e * 2u + 1u] >> LIGHT_BLEND_SHIFT) & LIGHT_BLEND_MASK;
    var out: LightAccumOut;
    if (blend == BLEND_MIX) {
        let w = clamp(intensity, 0.0, 1.0);
        let mc = select(color * w, color * spritePremulRgb, isSpriteCookie);
        out.color = vec4f(mc, w);
        let luma = dot(max(mc, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
        out.dir = select(vec4f(0.0), vec4f(lightDir * luma, luma), hasDir && luma > 0.0);
        return out;
    }
    var c = select(color * intensity, color * spritePremulRgb, isSpriteCookie);
    if (blend == BLEND_SUB) {
        c = -c;
    }
    // Alpha 0: the over blend keeps dst whole and adds c, as {one, one} did.
    out.color = vec4f(c, 0.0);
    let luma = dot(max(c, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
    out.dir = select(vec4f(0.0), vec4f(lightDir * luma, luma), hasDir && blend != BLEND_SUB && luma > 0.0);
    return out;
}
