// Outline composite: reads the final JFA texture via integer textureLoad and
// draws straight-alpha outline coverage directly onto linear scene-hdr using
// hardware blending (no sceneTex read, no FXAA).

@group(0) @binding(0) var jfaTex: texture_2d<f32>;
@group(0) @binding(1) var<uniform> params: OutlineParams;

struct OutlineParams {
    outlineColor: vec4f,
    outlineWidth: f32,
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
    let texSize = vec2f(textureDimensions(jfaTex));
    let texel = vec2i(in.position.xy);
    let here = (vec2f(texel) + 0.5) / texSize;

    let jfa = textureLoad(jfaTex, texel, 0);
    if (jfa.b < 0.5) {
        discard;
    }

    let dist = length((here - jfa.rg) * texSize);
    if (dist < 0.5) {
        discard;
    }

    let edge0 = max(params.outlineWidth - 1.0, 0.0);
    let edge1 = params.outlineWidth + 1.0;
    let outlineAlpha = 1.0 - smoothstep(edge0, edge1, dist);
    if (outlineAlpha <= 0.0) {
        discard;
    }

    return vec4f(params.outlineColor.rgb, outlineAlpha * params.outlineColor.a);
}
