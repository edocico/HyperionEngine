// 2D Radiance Cascades Global Illumination (C5.3)
// Multi-cascade 2D raymarch over the packed signed SDF (`sdf`) collecting
// indirect bounce irradiance from `lightBuffer` layer 0 and writing `giOut`.
// Zero storage buffers; strictly within texture limits.

struct GiParams {
    width: u32,
    height: u32,
    cascades: u32,
    deterministic: u32,
    bounceIntensity: f32,
    _pad0: f32,
    _pad1: f32,
    _pad2: f32,
};

@group(0) @binding(0) var<uniform> gi: GiParams;
@group(0) @binding(1) var lightBuffer: texture_2d_array<f32>;
@group(0) @binding(2) var sdf: texture_2d<u32>;
@group(0) @binding(3) var giOut: texture_storage_2d<rgba16float, write>;

const GI_TAU: f32 = 6.28318530718;

fn gi_sdfDistance(texel: vec2i, size: vec2i) -> f32 {
    let q = clamp(texel, vec2i(0), size - vec2i(1));
    let packed = textureLoad(sdf, q, 0).r;
    if ((packed & 2u) == 0u) {
        return 1e6;
    }
    let seed = vec2i(i32((packed >> 2u) & 0x7fffu), i32((packed >> 17u) & 0x7fffu));
    let d = length(vec2f(seed - q));
    return select(d, -d, (packed & 1u) != 0u);
}

@compute @workgroup_size(8, 8)
fn radiance_cascades(@builtin(global_invocation_id) gid: vec3u) {
    if (gid.x >= gi.width || gid.y >= gi.height) {
        return;
    }
    let dims = vec2f(f32(gi.width), f32(gi.height));
    let sdfSize = vec2i(textureDimensions(sdf));
    let fSdfSize = vec2f(sdfSize);
    let lbSize = vec2i(textureDimensions(lightBuffer));
    let uv = (vec2f(gid.xy) + vec2f(0.5)) / dims;
    let origin = uv * fSdfSize;

    let cascadeCount = clamp(gi.cascades, 1u, 6u);
    let rays = 8u;
    var acc = vec3f(0.0);
    var totalWeight = 0.0;

    for (var c = 0u; c < cascadeCount; c = c + 1u) {
        let intervalStart = select(0.0, f32(1u << (c * 2u)) * 1.5, c > 0u);
        let intervalEnd = f32(1u << ((c + 1u) * 2u)) * 2.0;
        let cascadeWeight = 1.0 / f32(c + 1u);
        let angleOffset = select(0.0, f32(c) * 0.1963495, gi.deterministic == 1u);

        for (var r = 0u; r < rays; r = r + 1u) {
            let ang = angleOffset + (f32(r) + 0.5) * (GI_TAU / f32(rays));
            let dir = vec2f(cos(ang), sin(ang));
            var t = intervalStart + 1.0;
            var hitRadiance = vec3f(0.0);
            for (var s = 0u; s < 6u; s = s + 1u) {
                if (t >= intervalEnd) {
                    break;
                }
                let p = origin + dir * t;
                if (p.x < 0.0 || p.y < 0.0 || p.x >= fSdfSize.x || p.y >= fSdfSize.y) {
                    break;
                }
                let h = gi_sdfDistance(vec2i(p), sdfSize);
                if (h <= 1.0) {
                    let hitUv = clamp(p / max(fSdfSize, vec2f(1.0)), vec2f(0.0), vec2f(1.0));
                    let tc = clamp(vec2i(hitUv * vec2f(lbSize)), vec2i(0), lbSize - vec2i(1));
                    hitRadiance = max(textureLoad(lightBuffer, tc, 0, 0).rgb, vec3f(0.0));
                    break;
                }
                t += max(h, 2.0);
            }
            if (t >= intervalEnd) {
                let endUv = clamp((origin + dir * intervalEnd) / max(fSdfSize, vec2f(1.0)), vec2f(0.0), vec2f(1.0));
                let tc = clamp(vec2i(endUv * vec2f(lbSize)), vec2i(0), lbSize - vec2i(1));
                hitRadiance = max(textureLoad(lightBuffer, tc, 0, 0).rgb, vec3f(0.0)) * 0.35;
            }
            acc += hitRadiance * cascadeWeight;
            totalWeight += cascadeWeight;
        }
    }

    let indirect = (acc / max(totalWeight, 1e-4)) * gi.bounceIntensity;
    textureStore(giOut, vec2i(gid.xy), vec4f(indirect, 0.0));
}

@group(0) @binding(0) var giTex: texture_2d<f32>;
@group(0) @binding(1) var giSampler: sampler;

struct GiFsOut {
    @builtin(position) pos: vec4f,
    @location(0) uv: vec2f,
};

@vertex
fn gi_composite_vs(@builtin(vertex_index) vid: u32) -> GiFsOut {
    let positions = array<vec2f, 3>(
        vec2f(-1.0, -1.0),
        vec2f(3.0, -1.0),
        vec2f(-1.0, 3.0),
    );
    let p = positions[vid];
    var out: GiFsOut;
    out.pos = vec4f(p, 0.0, 1.0);
    out.uv = vec2f(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5);
    return out;
}

@fragment
fn gi_composite_fs(in: GiFsOut) -> @location(0) vec4f {
    return vec4f(textureSampleLevel(giTex, giSampler, in.uv, 0.0).rgb, 0.0);
}
