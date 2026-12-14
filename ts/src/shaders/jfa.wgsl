// Jump Flood Algorithm -- one iteration per dispatch.
// Uses unfilterable textureLoad in integer texel coordinates and measures
// distances in pixel units so outlines remain uniform across non-square targets.

@group(0) @binding(0) var inputTex: texture_2d<f32>;
@group(0) @binding(2) var<uniform> params: JFAParams;

struct JFAParams {
    stepSize: f32,
    texelSizeX: f32,
    texelSizeY: f32,
    _pad: f32,
};

struct VertexOutput {
    @builtin(position) position: vec4f,
};

@vertex
fn vs_main(@builtin(vertex_index) vertexIndex: u32) -> VertexOutput {
    var out: VertexOutput;
    let x = f32(i32(vertexIndex & 1u) * 4 - 1);
    let y = f32(i32(vertexIndex >> 1u) * 4 - 1);
    out.position = vec4f(x, y, 0.0, 1.0);
    return out;
}

@fragment
fn fs_main(in: VertexOutput) -> @location(0) vec4f {
    let size = vec2i(textureDimensions(inputTex));
    let texSize = vec2f(size);
    let texel = vec2i(in.position.xy);
    let here = (vec2f(texel) + 0.5) / texSize;

    var bestSeed = textureLoad(inputTex, texel, 0);
    var bestDist = 1e30;
    if (bestSeed.b > 0.5) {
        bestDist = length((bestSeed.rg - here) * texSize);
    }

    let step = i32(params.stepSize);
    for (var dy = -1; dy <= 1; dy++) {
        for (var dx = -1; dx <= 1; dx++) {
            if (dx == 0 && dy == 0) { continue; }
            let q = texel + vec2i(dx, dy) * step;
            if (any(q < vec2i(0)) || any(q >= size)) {
                continue;
            }
            let s = textureLoad(inputTex, q, 0);
            if (s.b > 0.5) {
                let dist = length((s.rg - here) * texSize);
                if (dist < bestDist) {
                    bestDist = dist;
                    bestSeed = s;
                }
            }
        }
    }

    return bestSeed;
}
