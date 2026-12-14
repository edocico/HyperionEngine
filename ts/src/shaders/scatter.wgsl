// scatter.wgsl — GPU compute scatter for dirty entity data

struct ScatterUniforms {
    dirty_count: u32,
}

// @group(0): source data
@group(0) @binding(0) var<uniform> uniforms: ScatterUniforms;
@group(0) @binding(1) var<storage, read> staging: array<u32>;
@group(0) @binding(2) var<storage, read> dirty_indices: array<u32>;

// @group(1): destination SoA buffers
@group(1) @binding(0) var<storage, read_write> transforms: array<u32>;
@group(1) @binding(1) var<storage, read_write> bounds: array<u32>;
@group(1) @binding(2) var<storage, read_write> render_meta: array<u32>;
@group(1) @binding(3) var<storage, read_write> tex_indices: array<u32>;
@group(1) @binding(4) var<storage, read_write> prim_params: array<u32>;

const STAGING_STRIDE: u32 = 32u;

@compute @workgroup_size(64)
fn scatter(@builtin(global_invocation_id) gid: vec3u) {
    let i = gid.x;
    if (i >= uniforms.dirty_count) { return; }

    let dst = dirty_indices[i];
    let src = i * STAGING_STRIDE;

    // Transforms: 16 u32 (Format 1 pre-computed mat4x4; word 31 reserved / 1u)
    let t = dst * 16u;
    for (var j = 0u; j < 16u; j++) {
        transforms[t + j] = staging[src + j];
    }

    // Bounds: 4 u32
    let b = dst * 4u;
    for (var j = 0u; j < 4u; j++) {
        bounds[b + j] = staging[src + 16u + j];
    }

    // RenderMeta: 2 u32
    let m = dst * 2u;
    render_meta[m]      = staging[src + 20u];
    render_meta[m + 1u] = staging[src + 21u];

    // TexIndices: 1 u32
    tex_indices[dst] = staging[src + 22u];

    // PrimParams: 8 u32
    let p = dst * 8u;
    for (var j = 0u; j < 8u; j++) {
        prim_params[p + j] = staging[src + 23u + j];
    }
}
