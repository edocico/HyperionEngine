// Gradient (type 4, prefix gradient_): linear, radial, and conic gradients via primParams.
// PrimParams layout for Gradient:
//   [0]=type (0=linear, 1=radial, 2=conic)
//   [1]=angle (degrees)
//   [2]=stop0Pos, [3]=stop1Pos
//   [4]=stop0Rgb24, [5]=stop1Rgb24 (exact 24-bit integer RGB in [0, 16777215])
//   [6]=stop0Alpha, [7]=stop1Alpha (both 0 -> default (1.0, 1.0))
// A library of the primitive modules: see prelude.wgsl. Lit: gradient_fs
// applies the light buffer.

fn gradient_vs(position: vec3f, entityIdx: u32) -> VertexOutput {
    return unitQuadVertex(position, entityIdx, position.xy + 0.5);
}

fn gradient_unpackRgb24(packed: f32) -> vec3f {
    let bits = u32(round(clamp(packed, 0.0, 16777215.0)));
    return vec3f(
        f32((bits >> 16u) & 0xFFu) / 255.0,
        f32((bits >> 8u) & 0xFFu) / 255.0,
        f32(bits & 0xFFu) / 255.0,
    );
}

// The gradient's colour and coverage. Shared by both entry points: a gradient
// casts the shadow of exactly the pixels it draws.
fn gradient_shade(in: VertexOutput) -> vec4f {
    let base = in.entityIdx * 8u;
    let gradType = u32(primParams[base + 0u]);
    let angle = primParams[base + 1u];
    let stop0Pos = primParams[base + 2u];
    let stop1Pos = primParams[base + 3u];
    let stop0 = srgbToLinear(gradient_unpackRgb24(primParams[base + 4u]));
    let stop1 = srgbToLinear(gradient_unpackRgb24(primParams[base + 5u]));
    let rawA0 = primParams[base + 6u];
    let rawA1 = primParams[base + 7u];
    let hasAlpha = (rawA0 != 0.0) || (rawA1 != 0.0);
    let a0 = select(1.0, clamp(rawA0, 0.0, 1.0), hasAlpha);
    let a1 = select(1.0, clamp(rawA1, 0.0, 1.0), hasAlpha);

    var t: f32;
    if (gradType == 0u) {
        // Linear gradient
        let rad = angle * 3.14159265 / 180.0;
        let dir = vec2f(cos(rad), sin(rad));
        t = dot(in.uv - 0.5, dir) + 0.5;
    } else if (gradType == 1u) {
        // Radial gradient
        t = length(in.uv - 0.5) * 2.0;
    } else {
        // Conic gradient
        let rad = angle * 3.14159265 / 180.0;
        let centered = in.uv - 0.5;
        t = (atan2(centered.y, centered.x) + 3.14159265 - rad) / (2.0 * 3.14159265);
        t = fract(t);
    }

    let s = clamp((t - stop0Pos) / max(stop1Pos - stop0Pos, 0.001), 0.0, 1.0);
    let outAlpha = mix(a0, a1, s) * entityAlpha(in.entityIdx);
    let outRgb = mix(stop0, stop1, s) * select(1.0, outAlpha, in.transparent != 0u);
    return vec4f(outRgb, outAlpha);
}

fn gradient_fs_body(in: VertexOutput) -> vec4f {
    return gradient_shade(in);
}

fn gradient_fs(in: VertexOutput) -> vec4f {
    return applyPostShade(in, gradient_fs_body(in));
}

// A seed wherever the gradient is at least half covered.
fn gradient_occluder(in: VertexOutput) -> vec4f {
    return occluderSeed(in, gradient_shade(in).a);
}
