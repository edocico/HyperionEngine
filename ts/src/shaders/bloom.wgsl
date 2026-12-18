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
  softKnee: f32,
  _pad0: f32,
  _pad1: f32,
  _pad2: f32,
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

fn softThreshold(color: vec3f, threshold: f32, softKnee: f32) -> vec3f {
  let br = max(color.r, max(color.g, color.b));
  let knee = max(threshold * softKnee, 1e-5);
  var soft = br - threshold + knee;
  soft = clamp(soft, 0.0, 2.0 * knee);
  soft = (soft * soft) / (4.0 * knee);
  let contrib = max(soft, br - threshold) / max(br, 1e-5);
  return color * max(contrib, 0.0);
}

@fragment
fn fs_extract(in: VertexOutput) -> @location(0) vec4f {
  // Karis 4-tap anti-firefly downsample extract with quadratic soft-knee.
  let o = vec2f(params.texelSizeX, params.texelSizeY) * 0.5;
  let c0 = softThreshold(textureSampleLevel(inputTex, samp, in.uv + vec2f(-o.x, -o.y), 0.0).rgb, params.threshold, params.softKnee);
  let c1 = softThreshold(textureSampleLevel(inputTex, samp, in.uv + vec2f( o.x, -o.y), 0.0).rgb, params.threshold, params.softKnee);
  let c2 = softThreshold(textureSampleLevel(inputTex, samp, in.uv + vec2f(-o.x,  o.y), 0.0).rgb, params.threshold, params.softKnee);
  let c3 = softThreshold(textureSampleLevel(inputTex, samp, in.uv + vec2f( o.x,  o.y), 0.0).rgb, params.threshold, params.softKnee);

  let w0 = 1.0 / (1.0 + luminance(c0));
  let w1 = 1.0 / (1.0 + luminance(c1));
  let w2 = 1.0 / (1.0 + luminance(c2));
  let w3 = 1.0 / (1.0 + luminance(c3));
  let weightSum = max(w0 + w1 + w2 + w3, 1e-5);
  let avg = (c0 * w0 + c1 * w1 + c2 * w2 + c3 * w3) / weightSum;
  return vec4f(avg, 1.0);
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
