// MSDF text (type 2, prefix msdf_): median(r,g,b) SDF with screen-pixel-range AA.
// PrimParams layout for SDFGlyph (type 2):
//   [0]=atlasU0, [1]=atlasV0, [2]=atlasU1, [3]=atlasV1  — atlas UV rect
//   [4]=unitRange      — SDF range in atlas UV units (unitRange = distanceRange / atlasSize)
//   [5]=colorR, [6]=colorG, [7]=colorB  — text color
// A library of the primitive modules: see prelude.wgsl.

fn msdf_median3(r: f32, g: f32, b: f32) -> f32 {
    return max(min(r, g), min(max(r, g), b));
}

fn msdf_vs(position: vec3f, entityIdx: u32) -> VertexOutput {
    // Read atlas UV rect from primParams
    let base = entityIdx * 8u;
    let atlasU0 = primParams[base + 0u];
    let atlasV0 = primParams[base + 1u];
    let atlasU1 = primParams[base + 2u];
    let atlasV1 = primParams[base + 3u];

    // Map unit quad UVs to atlas UV rect
    let localUV = position.xy + 0.5;

    return unitQuadVertex(position, entityIdx, vec2f(
        mix(atlasU0, atlasU1, localUV.x),
        mix(atlasV0, atlasV1, localUV.y),
    ));
}

// The glyph's colour and coverage. Shared by both entry points: a glyph casts
// the shadow of exactly the outline it draws.
fn msdf_shade(in: VertexOutput) -> vec4f {
    let base = in.entityIdx * 8u;
    let unitRange = max(primParams[base + 4u], 1e-4);
    let colorR = primParams[base + 5u];
    let colorG = primParams[base + 6u];
    let colorB = primParams[base + 7u];

    // The MSDF texel, RAW (sampleTier, never sampleTierOrWhite): the texel is
    // the glyph's coverage, and a white answer for packed index 0 would draw a
    // solid box where today an unfilled layer is discarded.
    let msdf = sampleTier(in);

    let sd = msdf_median3(msdf.r, msdf.g, msdf.b);

    // Compute screen-space texel size for anti-aliasing
    let screenTexSize = vec2f(
        length(vec2f(dpdx(in.uv.x), dpdy(in.uv.x))),
        length(vec2f(dpdx(in.uv.y), dpdy(in.uv.y)))
    );
    let avgScreenTexSize = max(0.5 * (screenTexSize.x + screenTexSize.y), 1e-6);
    let screenPxDistance = unitRange * (sd - 0.5);
    let opacity = clamp(screenPxDistance / avgScreenTexSize + 0.5, 0.0, 1.0);

    let linRgb = srgbToLinear(vec3f(colorR, colorG, colorB));
    let outAlpha = opacity * entityAlpha(in.entityIdx);
    return vec4f(linRgb * select(1.0, outAlpha, in.transparent != 0u), outAlpha);
}

// Sample primary glyph SD and optional drop-shadow SD through a single sampleTier call site.
fn msdf_sampleSds(in: VertexOutput, wantShadow: bool, shadowOff: f32) -> vec2f {
    var out = vec2f(0.0);
    for (var i = 0u; i < 2u; i = i + 1u) {
        if (i == 0u || wantShadow) {
            var sampleIn = in;
            if (i == 1u) {
                sampleIn.uv = in.uv - vec2f(shadowOff * 0.05, -shadowOff * 0.05);
            }
            let msdf = sampleTier(sampleIn);
            let sd = msdf_median3(msdf.r, msdf.g, msdf.b);
            if (i == 0u) {
                out.x = sd;
            } else {
                out.y = sd;
            }
        }
    }
    return out;
}

fn msdf_fs_body(in: VertexOutput) -> vec4f {
    let base = in.entityIdx * 8u;
    let unitRange = max(primParams[base + 4u], 1e-4);
    let colorR = primParams[base + 5u];
    let colorG = primParams[base + 6u];
    let colorB = primParams[base + 7u];

    // Optional outline / glow / drop-shadow via entityExt0 (groups 3 only — never in msdf_occluder).
    // ext.z = outline RGB24 + 1 (0 = off)
    // ext.w = outlineWidth_u8 | (glow_u8 << 8) | (shadow_u8 << 16), each normalized / 510.0
    let ext = entityExt0(in.entityIdx);
    let hasEffects = ext.z > 0.5 || ext.w > 0.5;
    let effBits = select(0u, u32(round(clamp(ext.w, 0.0, 16777215.0))), hasEffects);
    let outlineW = f32(effBits & 0xFFu) / 510.0;
    let glowSoft = f32((effBits >> 8u) & 0xFFu) / 510.0;
    let shadowOff = f32((effBits >> 16u) & 0xFFu) / 510.0;

    let sds = msdf_sampleSds(in, hasEffects && shadowOff > 0.0, shadowOff);
    let sd = sds.x;

    // Compute screen-space texel size for anti-aliasing (unconditional for derivative uniformity)
    let screenTexSize = vec2f(
        length(vec2f(dpdx(in.uv.x), dpdy(in.uv.x))),
        length(vec2f(dpdx(in.uv.y), dpdy(in.uv.y)))
    );
    let avgScreenTexSize = max(0.5 * (screenTexSize.x + screenTexSize.y), 1e-6);
    let screenPxDistance = unitRange * (sd - 0.5);
    let opacity = clamp(screenPxDistance / avgScreenTexSize + 0.5, 0.0, 1.0);

    let linRgb = srgbToLinear(vec3f(colorR, colorG, colorB));
    let entA = entityAlpha(in.entityIdx);
    let outAlpha = opacity * entA;
    let baseColor = vec4f(linRgb * select(1.0, outAlpha, in.transparent != 0u), outAlpha);
    var outColor = baseColor;

    if (hasEffects) {
        let oBits = u32(round(clamp(max(ext.z - 1.0, 0.0), 0.0, 16777215.0)));
        let oSrgb = vec3f(
            f32((oBits >> 16u) & 0xFFu) / 255.0,
            f32((oBits >> 8u) & 0xFFu) / 255.0,
            f32(oBits & 0xFFu) / 255.0,
        );
        let oLin = srgbToLinear(oSrgb);
        let fillCov = baseColor.a;
        let outlineCov = select(
            0.0,
            clamp((sd - (0.5 - outlineW)) / max(outlineW * 0.25, 0.02), 0.0, 1.0),
            outlineW > 0.0,
        );
        let glowCov = select(
            0.0,
            clamp((sd - (0.5 - glowSoft)) / max(glowSoft, 0.02), 0.0, 1.0) * 0.65,
            glowSoft > 0.0,
        );
        var bgCov = max(outlineCov, glowCov);
        if (shadowOff > 0.0) {
            bgCov = max(bgCov, clamp((sds.y - 0.45) * 8.0, 0.0, 0.7));
        }
        let effBgA = bgCov * entA;
        let mergedA = fillCov + effBgA * (1.0 - fillCov);
        let fillRgb = select(baseColor.rgb, baseColor.rgb / max(fillCov, 1e-5), in.transparent != 0u);
        let mergedRgb = select(
            vec3f(0.0),
            (fillRgb * fillCov + oLin * effBgA * (1.0 - fillCov)) / max(mergedA, 1e-5),
            mergedA > 1e-5,
        );
        outColor = vec4f(mergedRgb * select(1.0, mergedA, in.transparent != 0u), mergedA);
    }

    if (outColor.a < 0.01) {
        discard;
    }
    return outColor;
}

fn msdf_fs(in: VertexOutput) -> vec4f {
    return applyPostShade(in, msdf_fs_body(in));
}

// A seed wherever the glyph is at least half covered.
fn msdf_occluder(in: VertexOutput) -> vec4f {
    return occluderSeed(in, msdf_shade(in).a);
}
