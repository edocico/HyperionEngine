// Selection seed pass: renders selected entities (all primitive types 0..5,
// opaque + transparent, excluding hidden bit 7 and Light2D type 6) into a
// JFA seed texture. Selected pixels write (uv.x, uv.y, 1.0, 1.0) matched to
// fragment pixel centers; unselected/hidden/Light2D instances emit degenerate triangles.

struct CameraUniform {
    viewProjection: mat4x4f,
    viewportWidth: f32,
    viewportHeight: f32,
    _pad0: f32,
    _pad1: f32,
};

@group(0) @binding(0) var<uniform> camera: CameraUniform;
@group(0) @binding(1) var<storage, read> transforms: array<mat4x4f>;
@group(0) @binding(2) var<storage, read> visibleIndices: array<u32>;
@group(0) @binding(3) var<storage, read> selectionMask: array<u32>;
@group(0) @binding(4) var<storage, read> renderMeta: array<u32>;
@group(0) @binding(5) var<storage, read> primParams: array<f32>;

struct VertexOutput {
    @builtin(position) clipPosition: vec4f,
};

fn computeLineClipPosition(position: vec3f, entityIdx: u32, model: mat4x4f) -> vec4f {
    let base = entityIdx * 8u;
    let startX = primParams[base + 0u];
    let startY = primParams[base + 1u];
    let endX   = primParams[base + 2u];
    let endY   = primParams[base + 3u];
    let width  = primParams[base + 4u];

    let dir = vec2f(endX - startX, endY - startY);
    let len = length(dir);
    let d = select(vec2f(1.0, 0.0), dir / len, len > 0.001);
    let perp = vec2f(-d.y, d.x);

    let along = position.x + 0.5;
    let across = position.y;
    let viewport = vec2f(camera.viewportWidth, camera.viewportHeight);
    let hasViewport = viewport.x > 0.0 && viewport.y > 0.0;
    let pixelWidth = primParams[base + 7u] > 0.5 && hasViewport;

    if (pixelWidth) {
        let c0 = camera.viewProjection * model * vec4f(startX, startY, 0.0, 1.0);
        let c1 = camera.viewProjection * model * vec4f(endX, endY, 0.0, 1.0);
        let s = (c1.xy / c1.w - c0.xy / c0.w) * viewport;
        let sl = length(s);
        let sd = select(vec2f(1.0, 0.0), s / sl, sl > 0.001);
        let clip = mix(c0, c1, along);
        let offsetNdc = vec2f(-sd.y, sd.x) * across * width * 2.0 / viewport;
        return vec4f(clip.xy + offsetNdc * clip.w, clip.zw);
    }

    let worldPos = vec2f(startX, startY) + d * along * len + perp * across * width;
    return camera.viewProjection * model * vec4f(worldPos, 0.0, 1.0);
}

@vertex
fn vs_main(
    @location(0) position: vec3f,
    @builtin(instance_index) instanceIdx: u32,
) -> VertexOutput {
    let entityIdx = visibleIndices[instanceIdx];
    let selected = selectionMask[entityIdx];
    let meta1 = renderMeta[entityIdx * 2u + 1u];
    let hidden = (meta1 & 0x80u) != 0u;
    let primType = meta1 & 0x7Fu;

    var out: VertexOutput;

    if (selected == 0u || hidden || primType == 6u) {
        out.clipPosition = vec4f(0.0, 0.0, 0.0, 1.0);
        return out;
    }

    let model = transforms[entityIdx];
    if (primType == 1u) {
        out.clipPosition = computeLineClipPosition(position, entityIdx, model);
    } else {
        out.clipPosition = camera.viewProjection * model * vec4f(position, 1.0);
    }
    return out;
}

@fragment
fn fs_main(in: VertexOutput) -> @location(0) vec4f {
    let viewport = vec2f(max(camera.viewportWidth, 1.0), max(camera.viewportHeight, 1.0));
    let uv = in.clipPosition.xy / viewport;
    return vec4f(uv.x, uv.y, 1.0, 1.0);
}
