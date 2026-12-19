// particle-render.wgsl — GPU particle indirect rendering into scene-hdr (C5.4)
//
// Group 0: particles(storage read), aliveIndices(storage read), renderU(uniform 112 B)
// Group 1: tier0..tier3Tex, texSampler, lightBuffer, texTable(storage read)
// Totals: 3 storage buffers (<= 8), 5 sampled textures (<= 16).

struct Particle {
  position: vec2f,
  velocity: vec2f,
  color: vec4f,
  lifetime: f32,
  age: f32,
  size: f32,
  rotation: f32,
  angularVel: f32,
  frameSeed: f32,
  flags: f32,
  _pad: f32,
}

struct RenderUniform {
  viewProjection: mat4x4f,
  emitterPos: vec2f,
  depth: f32,
  time: f32,
  texPacked: u32,
  flipbookCols: u32,
  flipbookRows: u32,
  flipbookFps: f32,
  flags: u32,
  lightGroupCount: u32,
  _pad0: u32,
  _pad1: u32,
}

struct TexTableEntry {
  physLayer: u32,
  physTierAndFlags: u32,
  width: u32,
  height: u32,
}

const FLAG_SPACE_LOCAL: u32 = 1u;
const FLAG_RECEIVES_LIGHT: u32 = 2u;
const FLAG_FLIPBOOK_LOOP: u32 = 4u;
const FLAG_FLIPBOOK_RANDOM_START: u32 = 8u;

const TEX_OVERFLOW_SHIFT: u32 = 31u;
const TEX_TIER_SHIFT: u32 = 16u;
const TEX_TIER_MASK: u32 = 0x7u;
const TEX_LAYER_MASK: u32 = 0xFFFFu;
const TEX_GENERATION_SHIFT: u32 = 19u;
const TEX_GENERATION_MASK: u32 = 0x7FFu;
const TEX_STANDALONE_TIER: u32 = 4u;

@group(0) @binding(0) var<storage, read> particles: array<Particle>;
@group(0) @binding(1) var<storage, read> aliveIndices: array<u32>;
@group(0) @binding(2) var<uniform> renderU: RenderUniform;

@group(1) @binding(0) var tier0Tex: texture_2d_array<f32>;
@group(1) @binding(1) var tier1Tex: texture_2d_array<f32>;
@group(1) @binding(2) var tier2Tex: texture_2d_array<f32>;
@group(1) @binding(3) var tier3Tex: texture_2d_array<f32>;
@group(1) @binding(4) var texSampler: sampler;
@group(1) @binding(5) var lightBuffer: texture_2d_array<f32>;
@group(1) @binding(6) var<storage, read> texTable: array<TexTableEntry>;

struct VertexOutput {
  @builtin(position) position: vec4f,
  @location(0) color: vec4f,
  @location(1) uv: vec2f,
  @location(2) screenUV: vec2f,
}

struct ResolvedParticleTex {
  valid: u32,
  tier: u32,
  layer: u32,
}

fn resolveParticleTex(packed: u32) -> ResolvedParticleTex {
  var out: ResolvedParticleTex;
  let handleOverflow = (packed >> TEX_OVERFLOW_SHIFT) & 1u;
  let handleGen = (packed >> TEX_GENERATION_SHIFT) & TEX_GENERATION_MASK;
  let handleTier = (packed >> TEX_TIER_SHIFT) & TEX_TIER_MASK;
  let handleSlot = packed & TEX_LAYER_MASK;
  if (handleOverflow == 0u && handleTier == 0u && handleSlot == 0u) {
    out.valid = 0u;
    return out;
  }
  let bucket = select(select(handleTier, 4u + handleTier, handleOverflow != 0u), 8u, handleTier == TEX_STANDALONE_TIER);
  let tableIdx = bucket * 256u + (handleSlot & 0xFFu);
  if (tableIdx < arrayLength(&texTable)) {
    let entry = texTable[tableIdx];
    if ((entry.physTierAndFlags & 0x80000000u) != 0u) {
      let entryGen = (entry.physTierAndFlags >> 8u) & TEX_GENERATION_MASK;
      let physTier = entry.physTierAndFlags & 0x7u;
      let isOverflow = (entry.physTierAndFlags >> 3u) & 1u;
      if (entryGen != handleGen || isOverflow != 0u || physTier > 3u || entry.width == 0u || entry.height == 0u) {
        out.valid = 0u;
        return out;
      }
      out.valid = 1u;
      out.tier = physTier;
      out.layer = entry.physLayer;
      return out;
    }
  }
  if (handleOverflow == 0u && handleTier <= 3u && handleSlot > 0u) {
    out.valid = 1u;
    out.tier = handleTier;
    out.layer = handleSlot;
    return out;
  }
  out.valid = 0u;
  return out;
}

fn sampleParticleTier(uv: vec2f, tier: u32, layer: u32) -> vec4f {
  let flipped = vec2f(uv.x, 1.0 - uv.y);
  switch tier {
    case 1u: {
      if (layer >= textureNumLayers(tier1Tex)) { return vec4f(1.0); }
      return textureSampleLevel(tier1Tex, texSampler, flipped, layer, 0.0);
    }
    case 2u: {
      if (layer >= textureNumLayers(tier2Tex)) { return vec4f(1.0); }
      return textureSampleLevel(tier2Tex, texSampler, flipped, layer, 0.0);
    }
    case 3u: {
      if (layer >= textureNumLayers(tier3Tex)) { return vec4f(1.0); }
      return textureSampleLevel(tier3Tex, texSampler, flipped, layer, 0.0);
    }
    default: {
      if (layer >= textureNumLayers(tier0Tex)) { return vec4f(1.0); }
      return textureSampleLevel(tier0Tex, texSampler, flipped, layer, 0.0);
    }
  }
}

@vertex
fn vs_main(
  @builtin(vertex_index) vertexIndex: u32,
  @builtin(instance_index) instanceIndex: u32,
) -> VertexOutput {
  let slot = aliveIndices[instanceIndex];
  let p = particles[slot];

  if (p.age >= p.lifetime || p.size <= 0.0) {
    var out: VertexOutput;
    out.position = vec4f(0.0, 0.0, -2.0, 1.0);
    out.color = vec4f(0.0);
    out.uv = vec2f(0.0);
    out.screenUV = vec2f(0.0);
    return out;
  }

  let corners = array<vec2f, 4>(
    vec2f(-0.5, -0.5), vec2f(0.5, -0.5),
    vec2f(-0.5,  0.5), vec2f(0.5,  0.5),
  );
  let corner = corners[vertexIndex % 4u];

  let c = cos(p.rotation);
  let s = sin(p.rotation);
  let rotated = vec2f(
    corner.x * c - corner.y * s,
    corner.x * s + corner.y * c,
  ) * p.size;

  let basePos = select(p.position, renderU.emitterPos + p.position, (renderU.flags & FLAG_SPACE_LOCAL) != 0u);
  let worldPos = vec4f(basePos + rotated, renderU.depth, 1.0);
  let clip = renderU.viewProjection * worldPos;

  var uv = corner + vec2f(0.5);
  let cols = max(renderU.flipbookCols, 1u);
  let rows = max(renderU.flipbookRows, 1u);
  let totalFrames = cols * rows;
  if (totalFrames > 1u) {
    let startOffset = select(0.0, p.frameSeed * f32(totalFrames), (renderU.flags & FLAG_FLIPBOOK_RANDOM_START) != 0u);
    let rawFrame = select(
      (p.age / max(p.lifetime, 1e-4)) * f32(totalFrames) + startOffset,
      p.age * renderU.flipbookFps + startOffset,
      renderU.flipbookFps > 0.0,
    );
    let fi = select(
      min(u32(max(rawFrame, 0.0)), totalFrames - 1u),
      u32(max(rawFrame, 0.0)) % totalFrames,
      (renderU.flags & FLAG_FLIPBOOK_LOOP) != 0u,
    );
    let col = f32(fi % cols);
    let row = f32(fi / cols);
    uv = (uv + vec2f(col, row)) / vec2f(f32(cols), f32(rows));
  }

  let invW = 1.0 / max(abs(clip.w), 1e-6);
  var out: VertexOutput;
  out.position = clip;
  out.color = p.color;
  out.uv = uv;
  out.screenUV = vec2f(clip.x * invW * 0.5 + 0.5, 0.5 - clip.y * invW * 0.5);
  return out;
}

@fragment
fn fs_main(in: VertexOutput) -> @location(0) vec4f {
  // Compute fwidth in uniform control flow BEFORE any branch.
  let dist = length(in.uv - vec2f(0.5));
  let edge = fwidth(dist);

  var sampleColor = vec4f(1.0);
  if (renderU.texPacked != 0u) {
    let res = resolveParticleTex(renderU.texPacked);
    if (res.valid != 0u) {
      sampleColor = sampleParticleTier(in.uv, res.tier, res.layer);
    } else {
      let circleAlpha = 1.0 - smoothstep(0.45 - edge, 0.45 + edge, dist);
      sampleColor = vec4f(1.0, 1.0, 1.0, circleAlpha);
    }
  } else {
    let circleAlpha = 1.0 - smoothstep(0.45 - edge, 0.45 + edge, dist);
    sampleColor = vec4f(1.0, 1.0, 1.0, circleAlpha);
  }

  let alpha = in.color.a * sampleColor.a;
  if (alpha < 0.01) { discard; }

  var rgb = in.color.rgb * sampleColor.rgb;
  if ((renderU.flags & FLAG_RECEIVES_LIGHT) != 0u && renderU.lightGroupCount > 0u) {
    let irradiance = max(textureSampleLevel(lightBuffer, texSampler, in.screenUV, 0, 0.0).rgb, vec3f(0.0));
    rgb *= irradiance;
  }

  return vec4f(rgb, alpha);
}
