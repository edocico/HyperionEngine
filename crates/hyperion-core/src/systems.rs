//! Dirty-driven simulation systems operating directly on `HyperionStore`.

use glam::{Mat4, Quat, Vec3};

use crate::components::{
    LightType, PRIM_TYPE_LIGHT2D, PRIM_TYPE_LINE, RENDER_META_LIGHT_TYPE_MASK,
    RENDER_META_LIGHT_TYPE_SHIFT,
};
use crate::store::{
    FLAG_PHYSICS_CONTROLLED, HyperionStore, MAX_HIERARCHY_DEPTH, NO_LINK,
};

/// Advance position / 2D transform for all active non-physics entities with
/// non-zero velocity. `O(1)` early return when `nonzero_velocity_count == 0`.
pub fn velocity_system(store: &mut HyperionStore, dt: f32) {
    if store.nonzero_velocity_count() == 0 {
        return;
    }
    let len = store.len();
    for s in 0..len {
        if !store.has_velocity(s) || !store.is_active(s) || store.is_physics_controlled(s) {
            continue;
        }
        store.record_prev_before_move(s);
        let v = store.velocity[s];
        store.pos[s][0] += v[0] * dt;
        store.pos[s][1] += v[1] * dt;
        if !store.is_2d(s) {
            store.pos[s][2] += v[2] * dt;
        }
        store.dirty_tracker.mark_transform_dirty(s);
    }
}

/// Shortest-arc delta between two radian angles wrapped to `[-PI, PI]`.
#[inline]
fn wrap_angle_pi(delta: f32) -> f32 {
    use std::f32::consts::{PI, TAU};
    let mut d = (delta + PI).rem_euclid(TAU) - PI;
    if d < -PI {
        d += TAU;
    }
    d
}

/// Compute local column-major 4x4 matrix of slot `s` blended with `alpha` in `[0, 1]`.
#[inline]
pub fn local_matrix_of_interpolated(store: &HyperionStore, s: usize, alpha: f32) -> [f32; 16] {
    let interp = alpha < 1.0 && store.is_interpolating(s);
    if store.is_2d(s) {
        let curr_p = store.pos[s];
        let curr_a = store.rot[s][0];
        let curr_sc = store.scale[s];
        let (px, py, angle, sx, sy) = if interp {
            let prev_p = store.prev_pos[s];
            let prev_a = store.prev_rot[s][0];
            let prev_sc = store.prev_scale[s];
            let da = wrap_angle_pi(curr_a - prev_a);
            (
                prev_p[0] + (curr_p[0] - prev_p[0]) * alpha,
                prev_p[1] + (curr_p[1] - prev_p[1]) * alpha,
                prev_a + da * alpha,
                prev_sc[0] + (curr_sc[0] - prev_sc[0]) * alpha,
                prev_sc[1] + (curr_sc[1] - prev_sc[1]) * alpha,
            )
        } else {
            (curr_p[0], curr_p[1], curr_a, curr_sc[0], curr_sc[1])
        };
        let (sin, cos) = angle.sin_cos();
        let z = if store.has_depth(s) { 0.0 - curr_p[2] } else { 0.0 };
        let sk = store.skew[s];
        let pv = store.pivot[s];
        if sk[0] == 0.0 && sk[1] == 0.0 && pv[0] == 0.0 && pv[1] == 0.0 {
            [
                sx * cos,
                sx * sin,
                0.0,
                0.0,
                -sy * sin,
                sy * cos,
                0.0,
                0.0,
                0.0,
                0.0,
                1.0,
                0.0,
                px,
                py,
                z,
                1.0,
            ]
        } else {
            // 2D affine: T(pos) * R(angle) * Skew(kx, ky) * S(sx, sy) * T(-pivot)
            let tx_s = if sk[0] != 0.0 { sk[0].tan() } else { 0.0 };
            let ty_s = if sk[1] != 0.0 { sk[1].tan() } else { 0.0 };
            // Skew * S = [ [sx, sx * tan(kx)], [sy * tan(ky), sy] ] -> wait: column vectors:
            // Skew = [ [1, tan(kx)], [tan(ky), 1] ], so column 0 = (sx, sx*tan(ky)), column 1 = (sy*tan(kx), sy)?
            // Let's verify: Skew(kx, ky) applied to S*(x,y) = (sx*x + tan(kx)*sy*y, tan(ky)*sx*x + sy*y)
            // -> col 0 of Skew*S = (sx, sx * ty_s), col 1 of Skew*S = (sy * tx_s, sy).
            let m00 = (cos - sin * ty_s) * sx;
            let m10 = (sin + cos * ty_s) * sx;
            let m01 = (cos * tx_s - sin) * sy;
            let m11 = (sin * tx_s + cos) * sy;
            let tx = px - (m00 * pv[0] + m01 * pv[1]);
            let ty = py - (m10 * pv[0] + m11 * pv[1]);
            [
                m00, m10, 0.0, 0.0,
                m01, m11, 0.0, 0.0,
                0.0, 0.0, 1.0, 0.0,
                tx,  ty,  z,   1.0,
            ]
        }
    } else if interp {
        let p = Vec3::from_array(store.prev_pos[s]).lerp(Vec3::from_array(store.pos[s]), alpha);
        let r0 = Quat::from_array(store.prev_rot[s]).normalize();
        let r1 = Quat::from_array(store.rot[s]).normalize();
        let r = r0.slerp(r1, alpha);
        let sc = Vec3::from_array(store.prev_scale[s]).lerp(Vec3::from_array(store.scale[s]), alpha);
        Mat4::from_scale_rotation_translation(sc, r, p).to_cols_array()
    } else {
        let p = Vec3::from_array(store.pos[s]);
        let r = Quat::from_array(store.rot[s]);
        let sc = Vec3::from_array(store.scale[s]);
        Mat4::from_scale_rotation_translation(sc, r, p).to_cols_array()
    }
}

/// Compute local column-major 4x4 matrix of slot `s` from its store columns.
#[inline]
pub fn local_matrix_of(store: &HyperionStore, s: usize) -> [f32; 16] {
    local_matrix_of_interpolated(store, s, 1.0)
}

/// Recompute world `gpu_transforms` and `gpu_bounds[0..3]` using render interpolation `alpha`.
pub fn transform_and_propagate_with_alpha(store: &mut HyperionStore, alpha: f32) {
    let alpha = alpha.clamp(0.0, 1.0);
    let len = store.len();
    if len == 0 || store.dirty_tracker.transform_dirty_count() == 0 {
        return;
    }

    // Fast path: flat scene (zero parented entities).
    if store.parented_count() == 0 {
        // Snapshot dirty indices only implicitly via words? No: iter_transform_dirty
        // only borrows `store.dirty_tracker.transform_dirty`. We cannot mutate `store`
        // while holding that shared borrow, so reuse `store.hier_children`.
        store.hier_children.clear();
        for s in store.dirty_tracker.iter_transform_dirty(len) {
            store.hier_children.push(s as u32);
        }
        let n = store.hier_children.len();
        for i in 0..n {
            let s = store.hier_children[i] as usize;
            if !store.is_active(s) {
                continue;
            }
            let mat = local_matrix_of_interpolated(store, s, alpha);
            store.set_model_matrix(s, &mat);
            let local_hidden = store.is_local_hidden(s);
            let local_alpha = store.local_alpha[s];
            store.sync_effective_visibility_and_alpha(s, local_hidden, local_alpha);
        }
        return;
    }

    // Hierarchical path: zero heap allocations via store scratch buffers.
    store.hier_roots.clear();
    store.hier_children.clear();
    store.hier_stack.clear();

    // Collect dirty transform slots first to release immutable borrow on `dirty_tracker`.
    // Temporarily repurpose `hier_stack` as raw slot list? Better: collect dirty slots
    // into `hier_children`? No, Pass A separates into `hier_roots` and `hier_children` directly!
    // Wait: during `iter_transform_dirty` we only READ `store` fields! So push to local
    // Vecs? Zero-alloc means take/put scratch Vec or pass fields, OR simply separate
    // Pass A into two phases using `store.hier_children` first as raw dirty list!
    // Actually: copy dirty slots? Even simpler: iterate `iter_transform_dirty` using a
    // pre-allocated buffer `hier_stack` then overwrite `hier_stack` in Pass C!
    for s in store.dirty_tracker.iter_transform_dirty(len) {
        store.hier_stack.push((s as u32, 0));
    }
    let dirty_count = store.hier_stack.len();

    // Pass A: update dirty roots (including PhysicsControlled poses) and queue dirty children.
    for i in 0..dirty_count {
        let s = store.hier_stack[i].0 as usize;
        if !store.is_active(s) {
            continue;
        }
        if store.parent_ext[s] == NO_LINK || store.is_physics_controlled(s) {
            let mat = local_matrix_of_interpolated(store, s, alpha);
            store.set_model_matrix(s, &mat);
            if store.parent_ext[s] == NO_LINK {
                let lh = store.is_local_hidden(s);
                let la = store.local_alpha[s];
                store.sync_effective_visibility_and_alpha(s, lh, la);
            } else if let Some(ps) = store.slot_of(store.parent_ext[s]) {
                let eh = store.is_hidden(ps) || store.is_local_hidden(s);
                let ea = store.effective_alpha(ps) * store.local_alpha[s];
                store.sync_effective_visibility_and_alpha(s, eh, ea);
            }
            if store.first_child_ext[s] != NO_LINK {
                store.hier_roots.push((s as u32, 0));
            }
        } else {
            store.hier_children.push(s as u32);
        }
    }
    store.hier_stack.clear();

    // Pass B: update dirty parented nodes whose ancestors are all clean.
    let children_len = store.hier_children.len();
    for i in 0..children_len {
        let s = store.hier_children[i] as usize;
        let mut dirty_ancestor = false;
        let mut broken = false;
        let mut depth = 0usize;
        let mut cursor = s;
        loop {
            let p_ext = store.parent_ext[cursor];
            if p_ext == NO_LINK || (cursor != s && store.flags[cursor] & FLAG_PHYSICS_CONTROLLED != 0)
            {
                break;
            }
            depth += 1;
            if depth > MAX_HIERARCHY_DEPTH {
                broken = true;
                break;
            }
            let Some(ps) = store.slot_of(p_ext) else {
                broken = true;
                break;
            };
            if !store.is_active(ps) {
                broken = true;
                break;
            }
            if store.dirty_tracker.is_transform_dirty(ps) {
                dirty_ancestor = true;
                break;
            }
            cursor = ps;
        }

        if dirty_ancestor {
            continue;
        }
        if broken {
            let mat = local_matrix_of_interpolated(store, s, alpha);
            store.set_model_matrix(s, &mat);
            continue;
        }

        let parent_slot = store
            .slot_of(store.parent_ext[s])
            .expect("validated parent slot");
        let parent_mat = Mat4::from_cols_array(store.model_matrix(parent_slot));
        let local_mat = Mat4::from_cols_array(&local_matrix_of_interpolated(store, s, alpha));
        let world_mat = (parent_mat * local_mat).to_cols_array();
        store.set_model_matrix(s, &world_mat);
        let eff_hidden = store.is_hidden(parent_slot) || store.is_local_hidden(s);
        let eff_alpha = store.effective_alpha(parent_slot) * store.local_alpha[s];
        store.sync_effective_visibility_and_alpha(s, eff_hidden, eff_alpha);
        if store.first_child_ext[s] != NO_LINK && depth < MAX_HIERARCHY_DEPTH {
            store.hier_roots.push((s as u32, depth as u8));
        }
    }

    // Pass C: propagate downward across all disjoint subtrees seeded in `hier_roots`.
    // Move `hier_roots` into `hier_stack` using `mem::swap`? Avoid borrow issues by copying.
    let roots_len = store.hier_roots.len();
    for i in 0..roots_len {
        store.hier_stack.push(store.hier_roots[i]);
    }
    while let Some((p_slot_u32, p_depth)) = store.hier_stack.pop() {
        if usize::from(p_depth) >= MAX_HIERARCHY_DEPTH {
            continue;
        }
        let p_slot = p_slot_u32 as usize;
        let parent_mat = Mat4::from_cols_array(store.model_matrix(p_slot));
        let parent_hidden = store.is_hidden(p_slot);
        let parent_alpha = store.effective_alpha(p_slot);
        let mut child_ext = store.first_child_ext[p_slot];
        while child_ext != NO_LINK {
            let Some(cs) = store.slot_of(child_ext) else {
                break;
            };
            child_ext = store.next_sibling_ext[cs];
            if !store.is_active(cs) || store.is_physics_controlled(cs) {
                continue;
            }
            let local_mat = Mat4::from_cols_array(&local_matrix_of_interpolated(store, cs, alpha));
            let world_mat = (parent_mat * local_mat).to_cols_array();
            store.set_model_matrix(cs, &world_mat);
            let eff_hidden = parent_hidden || store.is_local_hidden(cs);
            let eff_alpha = parent_alpha * store.local_alpha[cs];
            store.sync_effective_visibility_and_alpha(cs, eff_hidden, eff_alpha);
            store.dirty_tracker.mark_transform_dirty(cs);
            if store.first_child_ext[cs] != NO_LINK {
                store.hier_stack.push((cs as u32, p_depth + 1));
            }
        }
    }
}

/// Recompute world `gpu_transforms` and `gpu_bounds[0..3]` at `alpha = 1.0`.
pub fn transform_and_propagate(store: &mut HyperionStore) {
    transform_and_propagate_with_alpha(store, 1.0);
}

/// Recompute `gpu_bounds[slot * 4 + 3]` in a single dirty-driven pass for all
/// entities without `FLAG_BOUNDS_OVERRIDE`.
pub fn update_bounding_radii(store: &mut HyperionStore) {
    let len = store.len();
    if len == 0 || !store.dirty_tracker.has_transform_or_bounds_dirty() {
        return;
    }
    store.hier_children.clear();
    for s in store.dirty_tracker.iter_transform_or_bounds_dirty(len) {
        store.hier_children.push(s as u32);
    }
    let n = store.hier_children.len();
    for i in 0..n {
        let s = store.hier_children[i] as usize;
        if !store.is_active(s) || store.is_bounds_override(s) {
            continue;
        }
        let prim = store.render_primitive(s);
        let radius = if prim == PRIM_TYPE_LINE {
            line_radius(store.prim_params(s), store.model_matrix(s))
        } else if prim == PRIM_TYPE_LIGHT2D {
            let word1 = store.gpu_render_meta()[s * 2 + 1];
            let light_type_raw =
                ((word1 >> RENDER_META_LIGHT_TYPE_SHIFT) & RENDER_META_LIGHT_TYPE_MASK) as u8;
            if light_type_raw == LightType::Directional as u8
                || light_type_raw == LightType::Global as u8
            {
                f32::MAX
            } else {
                let range = store.prim_params(s)[3];
                if !range.is_finite() || range <= 0.0 {
                    0.0
                } else if light_type_raw == LightType::Sprite as u8 {
                    (range * std::f32::consts::SQRT_2).min(f32::MAX)
                } else {
                    range
                }
            }
        } else {
            world_matrix_radius(store.model_matrix(s))
        };
        store.set_bounding_radius_raw(s, radius);
    }
}

/// Tight bounding radius of a `Line` primitive transformed into world space.
pub fn line_radius(params: &[f32; 8], m: &[f32; 16]) -> f32 {
    let reach = |lx: f32, ly: f32| {
        let wx = m[0] * lx + m[4] * ly;
        let wy = m[1] * lx + m[5] * ly;
        let wz = m[2] * lx + m[6] * ly;
        (wx * wx + wy * wy + wz * wz).sqrt()
    };
    let end_r = reach(params[0], params[1]).max(reach(params[2], params[3]));
    let width_pad = if params[7] < 0.5 {
        let m0 = Vec3::new(m[0], m[1], m[2]);
        let m1 = Vec3::new(m[4], m[5], m[6]);
        let frob = (m0.length_squared() + m1.length_squared()).sqrt();
        params[4].abs() * 0.5 * frob
    } else {
        0.0
    };
    let r = end_r + width_pad;
    if r.is_finite() { r } else { 0.0 }
}

/// Circumradius of `[-0.5, 0.5]^3` transformed by the linear 3x3 part of `m`.
pub fn world_matrix_radius(m: &[f32; 16]) -> f32 {
    let x = Vec3::new(m[0], m[1], m[2]);
    let y = Vec3::new(m[4], m[5], m[6]);
    let z = Vec3::new(m[8], m[9], m[10]);
    let max_len2 = [x + y + z, x + y - z, x - y + z, x - y - z]
        .into_iter()
        .map(Vec3::length_squared)
        .fold(0.0f32, f32::max);
    let r = 0.5 * max_len2.sqrt();
    if r.is_finite() { r } else { 0.0 }
}

/// Count active entities in the store.
pub fn count_active(store: &HyperionStore) -> u32 {
    let len = store.len();
    (0..len).filter(|&s| store.is_active(s)).count() as u32
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::components::{LightBlendMode, LightFlags};

    #[test]
    fn velocity_moves_3d_and_2d_and_skips_physics_controlled() {
        let mut s = HyperionStore::new();
        let s3d = s.spawn(0, false).unwrap();
        let s2d = s.spawn(1, true).unwrap();
        let sph = s.spawn(2, true).unwrap();
        s.set_velocity(s3d, [10.0, -5.0, 2.0]);
        s.set_velocity(s2d, [4.0, 6.0, 99.0]);
        s.set_velocity(sph, [100.0, 100.0, 0.0]);
        s.set_physics_controlled(sph, true);

        s.dirty_tracker.clear();
        velocity_system(&mut s, 0.5);

        assert_eq!(s.pos[s3d], [5.0, -2.5, 1.0]);
        assert_eq!(s.pos[s2d], [2.0, 3.0, 0.0]);
        assert_eq!(s.pos[sph], [0.0, 0.0, 0.0]);
        assert!(s.dirty_tracker.is_transform_dirty(s3d));
        assert!(s.dirty_tracker.is_transform_dirty(s2d));
        assert!(!s.dirty_tracker.is_transform_dirty(sph));
    }

    #[test]
    fn propagate_transforms_composes_parent_and_grandchild() {
        let mut s = HyperionStore::new();
        let sr = s.spawn(0, false).unwrap();
        let sc = s.spawn(1, false).unwrap();
        let sg = s.spawn(2, false).unwrap();
        s.pos[sr] = [100.0, 0.0, 0.0];
        s.pos[sc] = [10.0, 0.0, 0.0];
        s.pos[sg] = [0.0, 5.0, 0.0];
        assert!(s.set_parent(1, 0));
        assert!(s.set_parent(2, 1));

        transform_and_propagate(&mut s);
        assert_eq!(s.model_matrix(sg)[12], 110.0);
        assert_eq!(s.model_matrix(sg)[13], 5.0);

        // Move root alone when child/grandchild are clean -> propagates down!
        s.dirty_tracker.clear();
        s.pos[sr][0] = 200.0;
        s.dirty_tracker.mark_transform_dirty(sr);
        transform_and_propagate(&mut s);
        assert_eq!(s.model_matrix(sg)[12], 210.0);
        assert!(s.dirty_tracker.is_transform_dirty(sg));
    }

    #[test]
    fn bounding_radii_line_sprite_light_and_override() {
        let mut s = HyperionStore::new();
        let sl = s.spawn(0, true).unwrap();
        s.gpu_prim_params_mut_slice(sl)
            .copy_from_slice(&[0.0, 0.0, 10.0, 0.0, 2.0, 0.0, 0.0, 0.0]);
        s.set_render_meta_word1(sl, u32::from(PRIM_TYPE_LINE));
        s.scale[sl] = [2.0, 2.0, 1.0];

        let ssp = s.spawn(1, true).unwrap();
        let lf = LightFlags::new(LightType::Sprite, LightBlendMode::Add, 1);
        s.set_render_meta_word1(ssp, u32::from(PRIM_TYPE_LIGHT2D) | lf.bits());
        s.gpu_prim_params_mut_slice(ssp)[3] = 5.0;
        s.scale[ssp] = [100.0, 100.0, 1.0]; // ignored by lights!

        transform_and_propagate(&mut s);
        update_bounding_radii(&mut s);

        let expected_line = 20.0 + (4.0f32 + 4.0).sqrt();
        assert!((s.bounding_radius(sl) - expected_line).abs() < 1e-4);
        assert!((s.bounding_radius(ssp) - 5.0 * std::f32::consts::SQRT_2).abs() < 1e-4);

        s.set_bounds_override(ssp, Some(42.0));
        update_bounding_radii(&mut s);
        assert_eq!(s.bounding_radius(ssp), 42.0);
    }
}
