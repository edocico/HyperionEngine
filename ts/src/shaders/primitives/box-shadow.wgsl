// Box shadow (type 5, prefix boxshadow_): SDF shadow, Evan Wallace erf() technique.
// PrimParams layout for BoxShadow:
//   [0]=rectW, [1]=rectH, [2]=cornerRadius, [3]=blur
//   [4]=colorR, [5]=colorG, [6]=colorB, [7]=colorA
// Extended params (entityExt0):
//   ext0.z = spread (default 0.0), ext0.w = inset (> 0.5 = inset shadow)
// A library of the primitive modules: see prelude.wgsl.

fn boxshadow_vs(position: vec3f, entityIdx: u32) -> VertexOutput {
    return unitQuadVertex(position, entityIdx, position.xy + 0.5);
}

// Abramowitz-Stegun erf() approximation
fn boxshadow_erf(x: f32) -> f32 {
    let a1 =  0.254829592;
    let a2 = -0.284496736;
    let a3 =  1.421413741;
    let a4 = -1.453152027;
    let a5 =  1.061405429;
    let p  =  0.3275911;
    let s = sign(x);
    let ax = abs(x);
    let t = 1.0 / (1.0 + p * ax);
    let y = 1.0 - (((((a5 * t + a4) * t) + a3) * t + a2) * t + a1) * t * exp(-ax * ax);
    return s * y;
}

fn boxshadow_gaussian(x: f32, sigma: f32) -> f32 {
    // 1 / sqrt(2 * pi) = 0.3989422804
    return exp(-(x * x) / (2.0 * sigma * sigma)) * (0.3989422804 / sigma);
}

// Horizontal 1D Gaussian coverage of a rounded box slice at height y.
fn boxshadow_rounded_x(x: f32, y: f32, sigma: f32, corner: f32, halfSize: vec2f) -> f32 {
    let delta = min(halfSize.y - corner - abs(y), 0.0);
    let curved = halfSize.x - corner + sqrt(max(0.0, corner * corner - delta * delta));
    let k = 0.7071067812 / sigma;
    return 0.5 * (boxshadow_erf((x + curved) * k) - boxshadow_erf((x - curved) * k));
}

fn boxshadow_box2d(uv: vec2f, rectSize: vec2f, cornerRadius: f32, blur: f32) -> f32 {
    let r = clamp(cornerRadius, 0.0, min(rectSize.x, rectSize.y) * 0.5);
    let halfSize = rectSize * 0.5;
    let q = abs(uv) - halfSize + r;
    let d = length(max(q, vec2f(0.0))) + min(max(q.x, q.y), 0.0) - r;
    // Compute screen-space derivative in uniform control flow before branching on per-instance sigma.
    let aa = max(fwidth(d) * 0.5, 1e-4);

    let sigma = blur * 0.5;
    if (sigma < 0.001) {
        return 1.0 - smoothstep(-aa, aa, d);
    }

    // 5-point quadrature over [-3*sigma, +3*sigma] intersected with [-halfSize.y, +halfSize.y].
    let low = max(-halfSize.y, uv.y - 3.0 * sigma);
    let high = min(halfSize.y, uv.y + 3.0 * sigma);
    if (high <= low) {
        return 0.0;
    }
    let step = (high - low) / 5.0;
    var sum = 0.0;
    for (var i = 0; i < 5; i++) {
        let y = low + (f32(i) + 0.5) * step;
        sum += boxshadow_rounded_x(uv.x, y, sigma, r, halfSize) * boxshadow_gaussian(uv.y - y, sigma) * step;
    }
    return clamp(sum, 0.0, 1.0);
}

// The box shadow's colour and coverage. Shared by both entry points: a box
// shadow casts the shadow of exactly the pixels it draws.
// `spread` and `inset` are passed from `boxshadow_fs` so `boxshadow_occluder`
// stays within groups 0-1 (never touches group 3 `entityExt`).
fn boxshadow_shade_ext(in: VertexOutput, spread: f32, inset: bool) -> vec4f {
    let base = in.entityIdx * 8u;
    let rectW = primParams[base + 0u];
    let rectH = primParams[base + 1u];
    let cornerRadius = primParams[base + 2u];
    let blur = primParams[base + 3u];
    let colorR = primParams[base + 4u];
    let colorG = primParams[base + 5u];
    let colorB = primParams[base + 6u];
    let colorA = primParams[base + 7u];

    let pad = max(spread, 0.0) * 2.0;

    let localPos = (in.uv - 0.5) * vec2f(rectW + blur * 4.0 + pad, rectH + blur * 4.0 + pad);
    let outerSize = vec2f(rectW, rectH);
    let rOuter = clamp(cornerRadius, 0.0, min(outerSize.x, outerSize.y) * 0.5);
    let qOuter = abs(localPos) - outerSize * 0.5 + rOuter;
    let dOuter = length(max(qOuter, vec2f(0.0))) + min(max(qOuter.x, qOuter.y), 0.0) - rOuter;
    let aaOuter = max(fwidth(dOuter) * 0.5, 1e-4);
    let outerMask = 1.0 - smoothstep(-aaOuter, aaOuter, dOuter);
    let effSize = select(
        max(vec2f(0.0), outerSize + vec2f(spread * 2.0)),
        max(vec2f(0.0), outerSize - vec2f(spread * 2.0)),
        inset,
    );
    let effR = select(max(0.0, cornerRadius + spread), max(0.0, cornerRadius - spread), inset);
    let cov = boxshadow_box2d(localPos, effSize, effR, blur);
    let alpha = select(cov, outerMask * (1.0 - cov), inset);
    let linRgb = srgbToLinear(vec3f(colorR, colorG, colorB));
    let outAlpha = colorA * alpha * entityAlpha(in.entityIdx);
    return vec4f(linRgb * select(1.0, outAlpha, in.transparent != 0u), outAlpha);
}

fn boxshadow_shade(in: VertexOutput) -> vec4f {
    return boxshadow_shade_ext(in, 0.0, false);
}

fn boxshadow_fs_body(in: VertexOutput) -> vec4f {
    let baseColor = boxshadow_shade(in);
    let ext = entityExt0(in.entityIdx);
    let extColor = boxshadow_shade_ext(in, ext.z, ext.w > 0.5);
    return select(baseColor, extColor, ext.z != 0.0 || ext.w > 0.5);
}

fn boxshadow_fs(in: VertexOutput) -> vec4f {
    return applyPostShade(in, boxshadow_fs_body(in));
}

// A seed wherever the box shadow is at least half covered.
fn boxshadow_occluder(in: VertexOutput) -> vec4f {
    return occluderSeed(in, boxshadow_shade(in).a);
}
