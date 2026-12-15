// Signed Jump Flood: one iteration of the signed-SDF chain (Phase 17, Task 8;
// packed r32uint encoding in R1).
//
// Every texel stores a packed 32-bit unsigned integer (SDF_FORMAT = 'r32uint'):
//   bit 0      inside  this texel's own kind (1 under an occluder, 0 in free space).
//   bit 1      valid   1 once a nearest-opposite coordinate has been found.
//   bits 2..16 x       nearest-opposite integer texel X coordinate (0..32767).
//   bits 17..31 y      nearest-opposite integer texel Y coordinate (0..32767).
//
// Using integer texel coords eliminates f16 quantization above 1024 px and avoids
// per-step normalization divisions; squared integer distances require no sqrt inside
// the 3x3 jump-flood loop.
//
// Two fragment entry points share vs_main on separate bind group layouts:
//   fs_load  pass 0 reads the 1 B/texel 'r8unorm' occluder seed at binding 0.
//   fs_step  passes 1..N read the ping-pong 'r32uint' SDF at binding 1.
//
// Seeds are read with textureLoad: filtering would blend coverage or bit-packed integers.

@group(0) @binding(0) var seedTex: texture_2d<f32>;
@group(0) @binding(1) var sdfTex: texture_2d<u32>;
@group(0) @binding(2) var<uniform> params: JFAParams;

// Four scalars, 16 bytes, at the offsets SdfChainStage.prepare() writes
// (0, 4, 8, 12), one 256-byte slice per step.
struct JFAParams {
    stepSize: f32,
    texelSizeX: f32,
    texelSizeY: f32,
    _pad: f32,
};

struct VertexOutput {
    @builtin(position) position: vec4f,
};

// Full-screen triangle: 3 vertices cover the entire target.
@vertex
fn vs_main(@builtin(vertex_index) vertexIndex: u32) -> VertexOutput {
    var out: VertexOutput;
    let x = f32(i32(vertexIndex & 1u) * 4 - 1);
    let y = f32(i32(vertexIndex >> 1u) * 4 - 1);
    out.position = vec4f(x, y, 0.0, 1.0);
    return out;
}

fn packSdf(inside: bool, valid: bool, coord: vec2i) -> u32 {
    let ux = u32(coord.x) & 0x7fffu;
    let uy = u32(coord.y) & 0x7fffu;
    return select(0u, 1u, inside) | select(0u, 2u, valid) | (ux << 2u) | (uy << 17u);
}

@fragment
fn fs_load(in: VertexOutput) -> @location(0) u32 {
    let size = vec2i(textureDimensions(seedTex));
    let texel = vec2i(in.position.xy);
    let ownInside = textureLoad(seedTex, texel, 0).r > 0.5;

    var bestValid = false;
    var bestCoord = vec2i(0);
    var bestDistSq = 0xffffffffu;

    let step = i32(params.stepSize);
    for (var dy = -1; dy <= 1; dy++) {
        for (var dx = -1; dx <= 1; dx++) {
            if (dx == 0 && dy == 0) { continue; }
            let q = texel + vec2i(dx, dy) * step;
            if (any(q < vec2i(0)) || any(q >= size)) { continue; }
            let nInside = textureLoad(seedTex, q, 0).r > 0.5;
            if (nInside != ownInside) {
                let d = vec2u(abs(q - texel));
                let d2 = d.x * d.x + d.y * d.y;
                if (d2 < bestDistSq) {
                    bestDistSq = d2;
                    bestCoord = q;
                    bestValid = true;
                }
            }
        }
    }
    return packSdf(ownInside, bestValid, bestCoord);
}

@fragment
fn fs_step(in: VertexOutput) -> @location(0) u32 {
    let size = vec2i(textureDimensions(sdfTex));
    let texel = vec2i(in.position.xy);
    let own = textureLoad(sdfTex, texel, 0).r;
    let ownInside = (own & 1u) != 0u;

    var bestValid = (own & 2u) != 0u;
    var bestCoord = vec2i(i32((own >> 2u) & 0x7fffu), i32((own >> 17u) & 0x7fffu));
    var bestDistSq = 0xffffffffu;
    if (bestValid) {
        let ad = vec2u(abs(bestCoord - texel));
        bestDistSq = ad.x * ad.x + ad.y * ad.y;
    }

    let step = i32(params.stepSize);
    for (var dy = -1; dy <= 1; dy++) {
        for (var dx = -1; dx <= 1; dx++) {
            if (dx == 0 && dy == 0) { continue; }
            let q = texel + vec2i(dx, dy) * step;
            if (any(q < vec2i(0)) || any(q >= size)) { continue; }
            let n = textureLoad(sdfTex, q, 0).r;
            let nInside = (n & 1u) != 0u;

            var cand: vec2i;
            if (nInside != ownInside) {
                cand = q;
            } else if ((n & 2u) != 0u) {
                cand = vec2i(i32((n >> 2u) & 0x7fffu), i32((n >> 17u) & 0x7fffu));
            } else {
                continue;
            }

            let ad = vec2u(abs(cand - texel));
            let d2 = ad.x * ad.x + ad.y * ad.y;
            if (d2 < bestDistSq) {
                bestDistSq = d2;
                bestCoord = cand;
                bestValid = true;
            }
        }
    }
    return packSdf(ownInside, bestValid, bestCoord);
}
