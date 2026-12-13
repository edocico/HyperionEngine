// In-house GPU mipmap downsample pass (P7): full-screen triangle bilinear blit
// from mip m-1 (`srcTex`, single 2D mip view) into mip m (color attachment).

struct VertexOutput {
    @builtin(position) clipPosition: vec4f,
    @location(0) uv: vec2f,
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

@fragment
fn fs_main(in: VertexOutput) -> @location(0) vec4f {
    return textureSample(srcTex, srcSampler, in.uv);
}
