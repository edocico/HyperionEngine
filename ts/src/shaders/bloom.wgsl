// bloom.wgsl — Dual Kawase Bloom (linear HDR read-modify-write)
//
// Entry points:
//   vs_main       — full-screen triangle vertex shader (shared)
//   fs_extract    — bright pixel extraction with luminance threshold
//   fs_downsample — Kawase 4-tap downsample filter
//   fs_upsample   — Kawase 9-tap tent upsample filter
//   fs_composite  — linear HDR bloom scaled by intensity (hardware additive blend into scene-hdr)

struct BloomParams {
  texelSizeX: f32,
  texelSizeY: f32,
  threshold: f32,
  intensity: f32,
}

@group(0) @binding(0) var<uniform> params: BloomParams;
@group(0) @binding(1) var inputTex: texture_2d<f32>;
@group(0) @binding(2) var samp: sampler;

struct VertexOutput {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
}

@vertex
fn vs_main(@builtin(vertex_index) vertexIndex: u32) -> VertexOutput {
  var out: VertexOutput;
  let uv = vec2f(
    f32((vertexIndex << 1u) & 2u),
    f32(vertexIndex & 2u),
  );
  out.position = vec4f(uv * 2.0 - 1.0, 0.0, 1.0);
  out.uv = vec2f(uv.x, 1.0 - uv.y);
  return out;
}

fn luminance(c: vec3f) -> f32 {
  return dot(c, vec3f(0.2126, 0.7152, 0.0722));
}

@fragment
fn fs_extract(in: VertexOutput) -> @location(0) vec4f {
  let color = textureSampleLevel(inputTex, samp, in.uv, 0.0);
  let lum = luminance(color.rgb);
  let contrib = max(lum - params.threshold, 0.0);
  let scale = contrib / max(lum, 0.001);
  return vec4f(color.rgb * scale, 1.0);
}

@fragment
fn fs_downsample(in: VertexOutput) -> @location(0) vec4f {
  let o = vec2f(params.texelSizeX, params.texelSizeY) * 0.5;
  var color = textureSampleLevel(inputTex, samp, in.uv, 0.0) * 4.0;
  color += textureSampleLevel(inputTex, samp, in.uv + vec2f(-o.x, -o.y), 0.0);
  color += textureSampleLevel(inputTex, samp, in.uv + vec2f( o.x, -o.y), 0.0);
  color += textureSampleLevel(inputTex, samp, in.uv + vec2f(-o.x,  o.y), 0.0);
  color += textureSampleLevel(inputTex, samp, in.uv + vec2f( o.x,  o.y), 0.0);
  return color / 8.0;
}

@fragment
fn fs_upsample(in: VertexOutput) -> @location(0) vec4f {
  let o = vec2f(params.texelSizeX, params.texelSizeY);
  var color = textureSampleLevel(inputTex, samp, in.uv + vec2f(-o.x, -o.y), 0.0);
  color += textureSampleLevel(inputTex, samp, in.uv + vec2f( 0.0, -o.y), 0.0) * 2.0;
  color += textureSampleLevel(inputTex, samp, in.uv + vec2f( o.x, -o.y), 0.0);
  color += textureSampleLevel(inputTex, samp, in.uv + vec2f(-o.x,  0.0), 0.0) * 2.0;
  color += textureSampleLevel(inputTex, samp, in.uv, 0.0) * 4.0;
  color += textureSampleLevel(inputTex, samp, in.uv + vec2f( o.x,  0.0), 0.0) * 2.0;
  color += textureSampleLevel(inputTex, samp, in.uv + vec2f(-o.x,  o.y), 0.0);
  color += textureSampleLevel(inputTex, samp, in.uv + vec2f( 0.0,  o.y), 0.0) * 2.0;
  color += textureSampleLevel(inputTex, samp, in.uv + vec2f( o.x,  o.y), 0.0);
  return color / 16.0;
}

@fragment
fn fs_composite(in: VertexOutput) -> @location(0) vec4f {
  let bloom = textureSampleLevel(inputTex, samp, in.uv, 0.0).rgb;
  return vec4f(bloom * params.intensity, 0.0);
}
