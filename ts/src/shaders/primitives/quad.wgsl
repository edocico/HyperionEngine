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
    let base = in.entityIdx * 8u;
    let u0 = primParams[base + 0u];
    let v0 = primParams[base + 1u];
    let u1 = primParams[base + 2u];
    let v1 = primParams[base + 3u];
    let hasRect = (u0 != 0.0) || (v0 != 0.0) || (u1 != 0.0) || (v1 != 0.0);

    var mapped = in;
    if (hasRect) {
        let texSize = f32(64u << min(in.texTier, 3u));
        let halfTexel = 0.5 / texSize;
        var mappedU = mix(u0, u1, in.uv.x);
        // in.uv.y grows bottom (0) -> top (1), while (v0, v1) are top-left image coords.
        var mappedVTop = mix(v1, v0, in.uv.y);

        let loU = min(u0, u1) + halfTexel;
        let hiU = max(u0, u1) - halfTexel;
        if (hiU > loU) {
            mappedU = clamp(mappedU, loU, hiU);
        }
        let loV = min(v0, v1) + halfTexel;
        let hiV = max(v0, v1) - halfTexel;
        if (hiV > loV) {
            mappedVTop = clamp(mappedVTop, loV, hiV);
        }
        mapped.uv = vec2f(mappedU, 1.0 - mappedVTop);
    }

    let tintR = primParams[base + 4u];
    let tintG = primParams[base + 5u];
    let tintB = primParams[base + 6u];
    let tintA = primParams[base + 7u];
    let hasTint = (tintR != 0.0) || (tintG != 0.0) || (tintB != 0.0) || (tintA != 0.0);
    let tint = select(vec4f(1.0), vec4f(tintR, tintG, tintB, tintA), hasTint);

    return sampleTierOrWhite(mapped) * tint;
}

fn quad_fs(in: VertexOutput) -> vec4f {
    return applyLighting(in, quad_shade(in));
}

// A seed wherever the quad is at least half covered.
fn quad_occluder(in: VertexOutput) -> vec4f {
    return occluderSeed(in, quad_shade(in).a);
}
