// particle-simulate.wgsl — GPU particle simulation compute shader (C5.4)
//
// Each particle: 16 f32 = 64 bytes.
// Storage buffers: particles(0), counter(2), aliveIndices(3), indirectArgs(4) => 4 <= 8.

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

struct EmitterConfig {
  emitterPos: vec2f,
  dt: f32,
  time: f32,
  lifetimeMin: f32,
  lifetimeMax: f32,
  velocityMinX: f32,
  velocityMinY: f32,
  velocityMaxX: f32,
  velocityMaxY: f32,
  sizeStart: f32,
  sizeEnd: f32,
  gravity: vec2f,
  drag: f32,
  maxParticles: u32,
  spawnCount: u32,
  shapeType: u32,
  flags: u32,
  colorStopCount: u32,
  sizeStopCount: u32,
  attractorCount: u32,
  rotationMin: f32,
  rotationMax: f32,
  angVelMin: f32,
  angVelMax: f32,
  shapeParam0: f32,
  shapeParam1: f32,
  shapeParam2: f32,
  turbStrength: f32,
  turbFreq: f32,
  turbSpeed: f32,
  colorStops: array<vec4f, 4>,
  colorStopTimes: vec4f,
  sizeStopValues: vec4f,
  sizeStopTimes: vec4f,
  attractors: array<vec4f, 2>,
}

const FLAG_ALIGN_TO_VELOCITY: u32 = 1u;
const FLAG_SHAPE_EDGE_ONLY: u32 = 2u;
const FLAG_SPACE_LOCAL: u32 = 4u;

const SHAPE_POINT: u32 = 0u;
const SHAPE_CIRCLE: u32 = 1u;
const SHAPE_RING: u32 = 2u;
const SHAPE_BOX: u32 = 3u;
const SHAPE_CONE: u32 = 4u;

const TAU: f32 = 6.283185307179586;

@group(0) @binding(0) var<storage, read_write> particles: array<Particle>;
@group(0) @binding(1) var<uniform> config: EmitterConfig;
@group(0) @binding(2) var<storage, read_write> counter: array<atomic<u32>>;
@group(0) @binding(3) var<storage, read_write> aliveIndices: array<u32>;
@group(0) @binding(4) var<storage, read_write> indirectArgs: array<atomic<u32>>;

fn pcg_hash(input: u32) -> u32 {
  var state = input * 747796405u + 2891336453u;
  let word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  return (word >> 22u) ^ word;
}

fn rand_f32(seed: u32) -> f32 {
  return f32(pcg_hash(seed)) / 4294967295.0;
}

fn rand_range(seed: u32, lo: f32, hi: f32) -> f32 {
  return lo + rand_f32(seed) * (hi - lo);
}

fn evalColorStops(t: f32) -> vec4f {
  let n = config.colorStopCount;
  if (n <= 1u) {
    return config.colorStops[0];
  }
  var prevC = config.colorStops[0];
  var prevT = config.colorStopTimes[0];
  if (t <= prevT) {
    return prevC;
  }
  for (var i = 1u; i < 4u; i++) {
    if (i >= n) { break; }
    let nextC = config.colorStops[i];
    let nextT = config.colorStopTimes[i];
    if (t <= nextT) {
      let span = max(nextT - prevT, 1e-5);
      return mix(prevC, nextC, clamp((t - prevT) / span, 0.0, 1.0));
    }
    prevC = nextC;
    prevT = nextT;
  }
  return prevC;
}

fn evalSizeStops(t: f32) -> f32 {
  let n = config.sizeStopCount;
  if (n <= 1u) {
    return config.sizeStopValues[0];
  }
  var prevS = config.sizeStopValues[0];
  var prevT = config.sizeStopTimes[0];
  if (t <= prevT) {
    return prevS;
  }
  for (var i = 1u; i < 4u; i++) {
    if (i >= n) { break; }
    let nextS = config.sizeStopValues[i];
    let nextT = config.sizeStopTimes[i];
    if (t <= nextT) {
      let span = max(nextT - prevT, 1e-5);
      return mix(prevS, nextS, clamp((t - prevT) / span, 0.0, 1.0));
    }
    prevS = nextS;
    prevT = nextT;
  }
  return prevS;
}

fn turbulenceForce(pos: vec2f, t: f32) -> vec2f {
  if (config.turbStrength <= 0.0) { return vec2f(0.0); }
  let f = max(config.turbFreq, 0.001);
  let phase = t * config.turbSpeed;
  let px = pos.x * f + phase;
  let py = pos.y * f - phase * 0.73;
  // Divergence-free curl-like vector field from smooth trig basis.
  return vec2f(
    cos(py) * sin(px * 0.7 + phase * 0.5),
    -sin(px) * cos(py * 0.7 - phase * 0.4),
  ) * config.turbStrength;
}

@compute @workgroup_size(64)
fn simulate(@builtin(global_invocation_id) id: vec3u) {
  let idx = id.x;
  if (idx >= config.maxParticles) { return; }

  var p = particles[idx];
  if (p.lifetime <= 0.0 || p.age >= p.lifetime) { return; }

  p.age += config.dt;
  if (p.age >= p.lifetime) {
    particles[idx] = p;
    return;
  }

  var accel = config.gravity;
  accel += turbulenceForce(p.position, config.time);

  // Point attractors / repulsors (up to 2).
  let attCount = min(config.attractorCount, 2u);
  for (var i = 0u; i < attCount; i++) {
    let a = config.attractors[i];
    let toAtt = a.xy - p.position;
    let dist = length(toAtt);
    if (dist > 1e-3 && (a.w <= 0.0 || dist < a.w)) {
      let falloff = select(1.0, 1.0 - dist / a.w, a.w > 0.0);
      accel += (toAtt / dist) * (a.z * falloff);
    }
  }

  p.velocity += accel * config.dt;
  if (config.drag > 0.0) {
    p.velocity *= exp(-config.drag * config.dt);
  }
  p.position += p.velocity * config.dt;

  if ((config.flags & FLAG_ALIGN_TO_VELOCITY) != 0u) {
    let spdSq = dot(p.velocity, p.velocity);
    if (spdSq > 1e-4) {
      p.rotation = atan2(p.velocity.y, p.velocity.x);
    }
  } else {
    p.rotation += p.angularVel * config.dt;
  }

  let t = clamp(p.age / p.lifetime, 0.0, 1.0);
  p.color = evalColorStops(t);
  p.size = evalSizeStops(t);

  particles[idx] = p;

  let outIdx = atomicAdd(&indirectArgs[1], 1u);
  if (outIdx < config.maxParticles) {
    aliveIndices[outIdx] = idx;
  }
  atomicAdd(&counter[0], 1u);
}

@compute @workgroup_size(64)
fn spawn(@builtin(global_invocation_id) id: vec3u) {
  let spawnIdx = id.x;
  if (spawnIdx >= config.spawnCount || config.maxParticles == 0u) { return; }

  // O(1) race-free ring-buffer slot allocation using persistent cursor counter[1].
  let seq = atomicAdd(&counter[1], 1u);
  let slot = seq % config.maxParticles;
  let seed = pcg_hash(seq * 7919u + slot * 6271u + spawnIdx * 1013u);

  var offset = vec2f(0.0);
  var vel = vec2f(
    rand_range(seed, config.velocityMinX, config.velocityMaxX),
    rand_range(seed + 1u, config.velocityMinY, config.velocityMaxY),
  );

  switch config.shapeType {
    case 1u: {
      // CIRCLE
      let ang = rand_f32(seed + 3u) * TAU;
      let edge = (config.flags & FLAG_SHAPE_EDGE_ONLY) != 0u;
      let r = select(sqrt(rand_f32(seed + 4u)) * config.shapeParam0, config.shapeParam0, edge);
      offset = vec2f(cos(ang), sin(ang)) * r;
    }
    case 2u: {
      // RING
      let ang = rand_f32(seed + 3u) * TAU;
      let rIn = min(config.shapeParam0, config.shapeParam1);
      let rOut = max(config.shapeParam0, config.shapeParam1);
      let r = sqrt(mix(rIn * rIn, rOut * rOut, rand_f32(seed + 4u)));
      offset = vec2f(cos(ang), sin(ang)) * r;
    }
    case 3u: {
      // BOX
      offset = vec2f(
        rand_range(seed + 3u, -config.shapeParam0 * 0.5, config.shapeParam0 * 0.5),
        rand_range(seed + 4u, -config.shapeParam1 * 0.5, config.shapeParam1 * 0.5),
      );
    }
    case 4u: {
      // CONE
      let halfAng = max(config.shapeParam0 * 0.5, 0.0);
      let baseDir = config.shapeParam2;
      let ang = baseDir + rand_range(seed + 3u, -halfAng, halfAng);
      let spdMin = length(vec2f(config.velocityMinX, config.velocityMinY));
      let spdMax = length(vec2f(config.velocityMaxX, config.velocityMaxY));
      let spd = rand_range(seed + 4u, min(spdMin, spdMax), max(spdMin, spdMax));
      let r = rand_f32(seed + 5u) * config.shapeParam1;
      offset = vec2f(cos(ang), sin(ang)) * r;
      vel = vec2f(cos(ang), sin(ang)) * spd;
    }
    default: {
      // SHAPE_POINT
    }
  }

  let basePos = select(config.emitterPos, vec2f(0.0), (config.flags & FLAG_SPACE_LOCAL) != 0u);
  let startRot = select(
    rand_range(seed + 6u, config.rotationMin, config.rotationMax),
    atan2(vel.y, vel.x),
    (config.flags & FLAG_ALIGN_TO_VELOCITY) != 0u && dot(vel, vel) > 1e-4,
  );

  var np: Particle;
  np.position = basePos + offset;
  np.velocity = vel;
  np.color = evalColorStops(0.0);
  np.lifetime = max(rand_range(seed + 2u, config.lifetimeMin, config.lifetimeMax), 0.001);
  np.age = 0.0;
  np.size = evalSizeStops(0.0);
  np.rotation = startRot;
  np.angularVel = rand_range(seed + 7u, config.angVelMin, config.angVelMax);
  np.frameSeed = rand_f32(seed + 8u);
  np.flags = 0.0;
  np._pad = 0.0;
  particles[slot] = np;

  let outIdx = atomicAdd(&indirectArgs[1], 1u);
  if (outIdx < config.maxParticles) {
    aliveIndices[outIdx] = slot;
  }
  atomicAdd(&counter[0], 1u);
}
