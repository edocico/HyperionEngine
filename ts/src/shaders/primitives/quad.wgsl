// Quad (type 0, prefix quad_): an instanced sprite, sampled from the texture
// tiers, white when untextured. Lit: quad_fs applies the light buffer.
// PrimParams layout for Quad (0):
//   [0..3] = u0, v0, u1, v1 (all zero -> full [0, 0, 1, 1])
//   [4..7] = tintR, tintG, tintB, tintA (all zero -> neutral (1, 1, 1, 1))
// A library of the primitive modules: see prelude.wgsl.

fn quad_vs(position: vec3f, entityIdx: u32) -> VertexOutput {
    return unitQuadVertex(position, entityIdx, position.xy + 0.5);
}

// The quad's colour and coverage. Shared by both entry points: a sprite casts
// the shadow of exactly the texels it draws.
fn quad_shade(in: VertexOutput) -> vec4f {
    // Unconditional derivative evaluation in uniform control flow for mipmap LOD.
    let duv_dx = dpdx(in.uv);
    let duv_dy = dpdy(in.uv);

    let base = in.entityIdx * 8u;
    let u0 = primParams[base + 0u];
    let v0 = primParams[base + 1u];
    let u1 = primParams[base + 2u];
    let v1 = primParams[base + 3u];
    let hasRect = (u0 != 0.0) || (v0 != 0.0) || (u1 != 0.0) || (v1 != 0.0);

    let res = resolveTexEntry(in.texPacked);
    let texSize = select(
        vec2f(f32(64u << min(res.physTier, 3u))),
        vec2f(f32(max(res.width, 1u)), f32(max(res.height, 1u))),
        res.physTier == TEX_STANDALONE_TIER,
    );
    let spanU = select(1.0, abs(u1 - u0), hasRect);
    let spanV = select(1.0, abs(v1 - v0), hasRect);
    let dxTex = duv_dx * vec2f(spanU * texSize.x, spanV * texSize.y);
    let dyTex = duv_dy * vec2f(spanU * texSize.x, spanV * texSize.y);
    let rhoSq = max(dot(dxTex, dxTex), dot(dyTex, dyTex));
    let maxSubLod = select(0.0, max(0.0, floor(log2(max(min(spanU * texSize.x, spanV * texSize.y), 1.0)))), hasRect);
    var lod = select(0.0, max(0.0, 0.5 * log2(max(rhoSq, 1e-12))), in.isNearest == 0u);
    if (hasRect) {
        lod = min(lod, maxSubLod);
    }

    let clampSubRect = hasRect && (res.samplerMode == 0u || res.samplerMode == 4u);
    let gradScale = select(1.0, min(1.0, exp2(maxSubLod) / max(sqrt(rhoSq), 1e-6)), clampSubRect);
    let uvScale = select(vec2f(1.0, -1.0), vec2f(u1 - u0, v0 - v1), hasRect);
    let texDdx = duv_dx * uvScale * gradScale;
    let texDdy = duv_dy * uvScale * gradScale;

    var mapped = in;
    if (hasRect) {
        var mappedU = mix(u0, u1, in.uv.x);
        // in.uv.y grows bottom (0) -> top (1), while (v0, v1) are top-left image coords.
        var mappedVTop = mix(v1, v0, in.uv.y);

        if (clampSubRect) {
            let halfTexel = 0.5 * exp2(lod) / texSize;
            let loU = min(u0, u1) + halfTexel.x;
            let hiU = max(u0, u1) - halfTexel.x;
            if (hiU > loU) {
                mappedU = clamp(mappedU, loU, hiU);
            }
            let loV = min(v0, v1) + halfTexel.y;
            let hiV = max(v0, v1) - halfTexel.y;
            if (hiV > loV) {
                mappedVTop = clamp(mappedVTop, loV, hiV);
            }
        }
        mapped.uv = vec2f(mappedU, 1.0 - mappedVTop);
    }

    let tintR = primParams[base + 4u];
    let tintG = primParams[base + 5u];
    let tintB = primParams[base + 6u];
    let tintA = primParams[base + 7u];
    let hasTint = (tintR != 0.0) || (tintG != 0.0) || (tintB != 0.0) || (tintA != 0.0);
    // Sentinel (0, 0, 0, -1) encodes explicit (0, 0, 0, 0) distinct from uninitialized zeros.
    let tint = select(vec4f(1.0), vec4f(tintR, tintG, tintB, max(tintA, 0.0)), hasTint);
    let tintLin = srgbToLinear(tint.rgb);

    let texColor = adjustSampledTexel(sampleTierOrWhiteGrad(applyNearestWrap(mapped), texDdx, texDdy), in);
    let extraA = tint.a * entityAlpha(in.entityIdx);
    let premulScale = select(1.0, extraA, in.transparent != 0u);
    return vec4f(texColor.rgb * tintLin * premulScale, texColor.a * extraA);
}

fn quad_fs_body(in: VertexOutput) -> vec4f {
    return quad_shade(in);
}

fn quad_fs(in: VertexOutput) -> vec4f {
    return applyPostShade(in, quad_fs_body(in));
}

// A seed wherever the quad is at least half covered.
fn quad_occluder(in: VertexOutput) -> vec4f {
    return occluderSeed(in, quad_shade(in).a);
}
