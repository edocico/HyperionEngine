// In-house GPU mipmap downsample & linear premultiply pass (P7 / C3.1):
// full-screen triangle bilinear blit from mip m-1 (`srcTex`, single 2D mip view)
// into mip m (color attachment), clamping UVs inside the valid sub-rect so
// non-square preserveAspect sprites never bleed padding texels across mip levels.

struct VertexOutput {
    @builtin(position) clipPosition: vec4f,
    @location(0) uv: vec2f,
};

struct MipParams {
    minU: f32,
    minV: f32,
    maxU: f32,
    maxV: f32,
    premultiply: u32,
    _pad0: u32,
    _pad1: u32,
    _pad2: u32,
};

@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> VertexOutput {
    var out: VertexOutput;
    let x = f32((vid & 1u) << 2u) - 1.0;
    let y = 1.0 - f32((vid & 2u) << 1u);
    out.clipPosition = vec4f(x, y, 0.0, 1.0);
    out.uv = vec2f(x * 0.5 + 0.5, 0.5 - y * 0.5);
    return out;
}

@group(0) @binding(0) var srcTex: texture_2d<f32>;
@group(0) @binding(1) var srcSampler: sampler;
@group(0) @binding(2) var<uniform> params: MipParams;

@fragment
fn fs_main(in: VertexOutput) -> @location(0) vec4f {
    let clampedUv = vec2f(
        clamp(in.uv.x, params.minU, params.maxU),
        clamp(in.uv.y, params.minV, params.maxV),
    );
    let c = textureSample(srcTex, srcSampler, clampedUv);
    if (params.premultiply != 0u) {
        return vec4f(c.rgb * c.a, c.a);
    }
    return c;
}
