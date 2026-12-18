// Outline composite: reads the final JFA texture via integer textureLoad and
// draws premultiplied-alpha linear outline coverage onto linear scene-hdr using
// hardware blending (no sceneTex read, no FXAA).

@group(0) @binding(0) var jfaTex: texture_2d<f32>;
@group(0) @binding(1) var<uniform> params: OutlineParams;

struct OutlineStyle {
    color: vec4f,
    width: f32,
    _pad0: f32,
    _pad1: f32,
    _pad2: f32,
};

struct OutlineParams {
    texelSizeX: f32,
    texelSizeY: f32,
    _pad0: f32,
    _pad1: f32,
    styles: array<OutlineStyle, 16>,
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
    let texel = vec2i(in.position.xy);
    let jfa = textureLoad(jfaTex, texel, 0);
    if (jfa.b < 0.5 || jfa.a > 0.5) {
        discard;
    }

    let dist = length(jfa.rg);
    if (dist < 0.5) {
        discard;
    }

    let styleIdx = min(u32(round(jfa.b)), 15u);
    let style = params.styles[styleIdx];
    let edge0 = max(style.width - 1.0, 0.0);
    let edge1 = style.width + 1.0;
    let outlineAlpha = 1.0 - smoothstep(edge0, edge1, dist);
    if (outlineAlpha <= 0.0) {
        discard;
    }

    let outAlpha = outlineAlpha * style.color.a;
    return vec4f(style.color.rgb * outAlpha, outAlpha);
}
