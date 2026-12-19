//! Core ring-buffer command processing against `HyperionStore`.
//!
//! Physics command handling lives in `crate::physics_commands`.

use glam::Quat;

use crate::components::{
    EntityBlendMode, LIGHT_FLAGS_MASK, PLUGIN_PRIM_TYPE_MAX, PLUGIN_PRIM_TYPE_MIN,
    RENDER_META_LIGHT_TYPE_MASK, RENDER_META_LIGHT_TYPE_SHIFT, RENDER_META_PRIM_TYPE_MASK, Rotation,
};
use crate::ring_buffer::{Command, CommandType};
use crate::store::{
    FLAG_HAS_DEPTH, FLAG_HAS_LIGHT_FLAGS, HyperionStore, MAX_HIERARCHY_DEPTH as STORE_MAX_DEPTH,
};

#[inline]
pub(crate) fn read_vec2(payload: &[u8; 16]) -> Option<[f32; 2]> {
    let x = f32::from_le_bytes(payload[0..4].try_into().unwrap());
    let y = f32::from_le_bytes(payload[4..8].try_into().unwrap());
    (x.is_finite() && y.is_finite()).then_some([x, y])
}

/// Maximum hierarchy chain depth tolerated during cycle checking / propagation.
pub const MAX_HIERARCHY_DEPTH: usize = STORE_MAX_DEPTH;

pub use crate::protocol_gen::NUM_PRIM_TYPES;

#[inline]
pub(crate) fn read_f32(payload: &[u8; 16]) -> Option<f32> {
    let v = f32::from_le_bytes(payload[0..4].try_into().unwrap());
    v.is_finite().then_some(v)
}

#[inline]
pub(crate) fn read_vec3(payload: &[u8; 16], offset: usize) -> Option<[f32; 3]> {
    let x = f32::from_le_bytes(payload[offset..offset + 4].try_into().unwrap());
    let y = f32::from_le_bytes(payload[offset + 4..offset + 8].try_into().unwrap());
    let z = f32::from_le_bytes(payload[offset + 8..offset + 12].try_into().unwrap());
    (x.is_finite() && y.is_finite() && z.is_finite()).then_some([x, y, z])
}

#[inline]
pub(crate) fn read_vec4(payload: &[u8; 16], offset: usize) -> Option<[f32; 4]> {
    let x = f32::from_le_bytes(payload[offset..offset + 4].try_into().unwrap());
    let y = f32::from_le_bytes(payload[offset + 4..offset + 8].try_into().unwrap());
    let z = f32::from_le_bytes(payload[offset + 8..offset + 12].try_into().unwrap());
    let w = f32::from_le_bytes(payload[offset + 12..offset + 16].try_into().unwrap());
    (x.is_finite() && y.is_finite() && z.is_finite() && w.is_finite()).then_some([x, y, z, w])
}

/// Current pose `(x, y, rot_z)` of a live store slot.
#[inline]
pub fn read_slot_pose(store: &HyperionStore, slot: usize) -> (f32, f32, Option<f32>) {
    let p = store.pos[slot];
    let r = if store.is_2d(slot) {
        Some(store.rot[slot][0])
    } else {
        None
    };
    (p[0], p[1], r)
}

/// Process a batch of ring-buffer commands on builds without `physics-2d`.
pub fn process_commands(commands: &[Command], store: &mut HyperionStore) {
    let spawns = commands
        .iter()
        .filter(|c| c.cmd_type == CommandType::SpawnEntity)
        .count();
    if spawns > 0 {
        store.reserve_additional(spawns);
    }
    for cmd in commands {
        apply_core_command(cmd, store);
    }
}

/// Apply one non-physics ring-buffer command to `HyperionStore`.
pub fn apply_core_command(cmd: &Command, store: &mut HyperionStore) {
    match cmd.cmd_type {
        CommandType::SpawnEntity => {
            let is_2d = cmd.payload[0] == 1;
            store.spawn(cmd.entity_id, is_2d);
        }
        CommandType::DespawnEntity => {
            store.despawn(cmd.entity_id);
        }
        CommandType::SetPosition => {
            let Some([x, y, z]) = read_vec3(&cmd.payload, 0) else {
                store.entity_map.note_rejected_id();
                return;
            };
            let Some(s) = store.slot_of(cmd.entity_id) else {
                store.entity_map.note_rejected_id();
                return;
            };
            store.pos[s][0] = x;
            store.pos[s][1] = y;
            if !store.is_2d(s) {
                store.pos[s][2] = z;
            }
            store.snap_interpolation(s);
            store.dirty_tracker.mark_transform_dirty(s);
        }
        CommandType::SetRotation => {
            let Some([qx, qy, qz, qw]) = read_vec4(&cmd.payload, 0) else {
                store.entity_map.note_rejected_id();
                return;
            };
            let Some(s) = store.slot_of(cmd.entity_id) else {
                store.entity_map.note_rejected_id();
                return;
            };
            if store.is_2d(s) {
                let q = Rotation(Quat::from_xyzw(qx, qy, qz, qw));
                let Some(angle) = q.z_angle() else {
                    store.entity_map.note_rejected_id();
                    return;
                };
                store.rot[s][0] = angle;
            } else {
                store.rot[s] = [qx, qy, qz, qw];
            }
            store.snap_interpolation(s);
            store.dirty_tracker.mark_transform_dirty(s);
        }
        CommandType::SetRotation2D => {
            let Some(angle) = read_f32(&cmd.payload) else {
                store.entity_map.note_rejected_id();
                return;
            };
            let Some(s) = store.slot_of(cmd.entity_id) else {
                store.entity_map.note_rejected_id();
                return;
            };
            if store.is_2d(s) {
                store.rot[s][0] = angle;
            } else {
                store.rot[s] = Quat::from_rotation_z(angle).to_array();
            }
            store.snap_interpolation(s);
            store.dirty_tracker.mark_transform_dirty(s);
        }
        CommandType::SetScale => {
            let Some([sx, sy, sz]) = read_vec3(&cmd.payload, 0) else {
                store.entity_map.note_rejected_id();
                return;
            };
            let Some(s) = store.slot_of(cmd.entity_id) else {
                store.entity_map.note_rejected_id();
                return;
            };
            store.scale[s][0] = sx;
            store.scale[s][1] = sy;
            if !store.is_2d(s) {
                store.scale[s][2] = sz;
            }
            store.snap_interpolation(s);
            store.dirty_tracker.mark_transform_dirty(s);
        }
        CommandType::SetDepth => {
            let Some(depth) = read_f32(&cmd.payload) else {
                store.entity_map.note_rejected_id();
                return;
            };
            let Some(s) = store.slot_of(cmd.entity_id) else {
                store.entity_map.note_rejected_id();
                return;
            };
            if !store.is_2d(s) {
                store.entity_map.note_rejected_id();
                return;
            }
            store.pos[s][2] = depth;
            store.flags[s] |= FLAG_HAS_DEPTH;
            store.snap_interpolation(s);
            store.dirty_tracker.mark_transform_dirty(s);
        }
        CommandType::SetVelocity => {
            let Some(vel) = read_vec3(&cmd.payload, 0) else {
                store.entity_map.note_rejected_id();
                return;
            };
            let Some(s) = store.slot_of(cmd.entity_id) else {
                store.entity_map.note_rejected_id();
                return;
            };
            store.set_velocity(s, vel);
        }
        CommandType::SetTextureLayer => {
            let packed = u32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
            let Some(s) = store.slot_of(cmd.entity_id) else {
                store.entity_map.note_rejected_id();
                return;
            };
            store.set_tex_index(s, packed);
        }
        CommandType::SetMeshHandle => {
            let handle = u32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
            let Some(s) = store.slot_of(cmd.entity_id) else {
                store.entity_map.note_rejected_id();
                return;
            };
            store.set_mesh_handle(s, handle);
        }
        CommandType::SetRenderPrimitive => {
            let Some(s) = store.slot_of(cmd.entity_id) else {
                store.entity_map.note_rejected_id();
                return;
            };
            let prim = cmd.payload[0];
            let valid_prim = prim < NUM_PRIM_TYPES || (PLUGIN_PRIM_TYPE_MIN..=PLUGIN_PRIM_TYPE_MAX).contains(&prim);
            if !valid_prim {
                store.entity_map.note_rejected_id();
                return;
            }
            let old = store.gpu_render_meta()[s * 2 + 1];
            let new_w = (old & !RENDER_META_PRIM_TYPE_MASK) | u32::from(prim);
            store.set_render_meta_word1(s, new_w);
            store.dirty_tracker.mark_bounds_dirty(s);
        }
        CommandType::SetBlendMode => {
            let Some(mode) = cmd.payload.first().copied().and_then(EntityBlendMode::from_u8) else {
                store.entity_map.note_rejected_id();
                return;
            };
            let Some(s) = store.slot_of(cmd.entity_id) else {
                store.entity_map.note_rejected_id();
                return;
            };
            store.set_entity_blend_mode(s, mode as u8);
        }
        CommandType::SetAlphaTest => {
            let Some(threshold) = read_f32(&cmd.payload) else {
                store.entity_map.note_rejected_id();
                return;
            };
            if threshold < 0.0 {
                store.entity_map.note_rejected_id();
                return;
            }
            let Some(s) = store.slot_of(cmd.entity_id) else {
                store.entity_map.note_rejected_id();
                return;
            };
            store.set_alpha_test_enabled(s, threshold > 0.0);
        }
        CommandType::SetTransparent => {
            let on = cmd.payload[0] == 1;
            let Some(s) = store.slot_of(cmd.entity_id) else {
                store.entity_map.note_rejected_id();
                return;
            };
            store.set_explicit_transparent(s, on);
        }
        CommandType::SetVisible => {
            let visible = cmd.payload[0] != 0;
            let Some(s) = store.slot_of(cmd.entity_id) else {
                store.entity_map.note_rejected_id();
                return;
            };
            store.set_local_visible(s, visible);
        }
        CommandType::SetAnchor => {
            let Some([px, py]) = read_vec2(&cmd.payload) else {
                store.entity_map.note_rejected_id();
                return;
            };
            let Some(s) = store.slot_of(cmd.entity_id) else {
                store.entity_map.note_rejected_id();
                return;
            };
            store.pivot[s] = [px, py];
            store.dirty_tracker.mark_transform_dirty(s);
        }
        CommandType::SetSkew => {
            let Some([kx, ky]) = read_vec2(&cmd.payload) else {
                store.entity_map.note_rejected_id();
                return;
            };
            let Some(s) = store.slot_of(cmd.entity_id) else {
                store.entity_map.note_rejected_id();
                return;
            };
            store.skew[s] = [kx, ky];
            store.dirty_tracker.mark_transform_dirty(s);
        }
        CommandType::SetAlpha => {
            let Some(alpha) = read_f32(&cmd.payload) else {
                store.entity_map.note_rejected_id();
                return;
            };
            if alpha < 0.0 {
                store.entity_map.note_rejected_id();
                return;
            }
            let Some(s) = store.slot_of(cmd.entity_id) else {
                store.entity_map.note_rejected_id();
                return;
            };
            store.set_local_alpha(s, alpha);
        }
        CommandType::DespawnRecursive => {
            store.despawn_recursive(cmd.entity_id);
        }
        CommandType::UnparentKeepWorld => {
            store.unparent_keep_world(cmd.entity_id);
        }
        CommandType::SetActive => {
            let Some(&raw_active) = cmd.payload.first() else {
                store.entity_map.note_rejected_id();
                return;
            };
            let Some(s) = store.slot_of(cmd.entity_id) else {
                store.entity_map.note_rejected_id();
                return;
            };
            store.set_active(s, raw_active != 0);
        }
        CommandType::SetParent => {
            let parent_ext = u32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
            store.set_parent(cmd.entity_id, parent_ext);
        }
        CommandType::SetPrimParams0 => {
            let Some(vals) = read_vec4(&cmd.payload, 0) else {
                store.entity_map.note_rejected_id();
                return;
            };
            let Some(s) = store.slot_of(cmd.entity_id) else {
                store.entity_map.note_rejected_id();
                return;
            };
            store.gpu_prim_params_mut_slice(s)[0..4].copy_from_slice(&vals);
            store.dirty_tracker.mark_meta_dirty(s);
            store.dirty_tracker.mark_bounds_dirty(s);
        }
        CommandType::SetPrimParams1 => {
            let Some(vals) = read_vec4(&cmd.payload, 0) else {
                store.entity_map.note_rejected_id();
                return;
            };
            let Some(s) = store.slot_of(cmd.entity_id) else {
                store.entity_map.note_rejected_id();
                return;
            };
            store.gpu_prim_params_mut_slice(s)[4..8].copy_from_slice(&vals);
            store.dirty_tracker.mark_meta_dirty(s);
            store.dirty_tracker.mark_bounds_dirty(s);
        }
        CommandType::SetBoundingRadius => {
            let r = f32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
            let Some(s) = store.slot_of(cmd.entity_id) else {
                store.entity_map.note_rejected_id();
                return;
            };
            if r.is_finite() && r >= 0.0 {
                store.set_bounds_override(s, Some(r));
            } else {
                store.set_bounds_override(s, None);
            }
        }
        CommandType::SetLightFlags => {
            let Some(s) = store.slot_of(cmd.entity_id) else {
                store.entity_map.note_rejected_id();
                return;
            };
            let old = store.gpu_render_meta()[s * 2 + 1];
            let mut lf = crate::components::LightFlags(old & LIGHT_FLAGS_MASK);
            let light_type = if cmd.payload[0] & 0x80 != 0 {
                lf.light_type_raw()
            } else if cmd.payload[0] <= 4 {
                cmd.payload[0]
            } else {
                lf.light_type_raw()
            };
            let blend = if cmd.payload[1] & 0x80 != 0 {
                lf.blend_mode_raw()
            } else {
                cmd.payload[1]
            };
            let light_mask = u16::from_le_bytes(cmd.payload[2..4].try_into().unwrap());
            lf.set_light(light_type, blend, light_mask);
            let new_w = (old & !LIGHT_FLAGS_MASK) | lf.bits();
            store.flags[s] |= FLAG_HAS_LIGHT_FLAGS;
            store.set_render_meta_word1(s, new_w);
            store.dirty_tracker.mark_bounds_dirty(s);
            let _ = (RENDER_META_LIGHT_TYPE_MASK, RENDER_META_LIGHT_TYPE_SHIFT);
        }
        CommandType::SetLightingFlags => {
            let Some(s) = store.slot_of(cmd.entity_id) else {
                store.entity_map.note_rejected_id();
                return;
            };
            let bits = cmd.payload[0];
            let old = store.gpu_render_meta()[s * 2 + 1];
            let mut lf = crate::components::LightFlags(old & LIGHT_FLAGS_MASK);
            if bits & 0b0100 == 0 {
                lf.set_casts_shadow(bits & 0b01 != 0);
            }
            if bits & 0b1000 == 0 {
                lf.set_receives_light(bits & 0b10 != 0);
            }
            let new_w = (old & !LIGHT_FLAGS_MASK) | lf.bits();
            store.flags[s] |= FLAG_HAS_LIGHT_FLAGS;
            store.set_render_meta_word1(s, new_w);
        }
        CommandType::Noop
        | CommandType::SetListenerPosition
        | CommandType::SetPhysicsDebugRender
        | CommandType::SetAmbientLight
        | CommandType::SetLightingBackend => {}

        // Physics commands — handled in physics_commands::process_commands_with_physics.
        // Without physics, they are no-ops.
        CommandType::CreateRigidBody
        | CommandType::DestroyRigidBody
        | CommandType::CreateCollider
        | CommandType::CreateSegmentCollider
        | CommandType::DestroyCollider
        | CommandType::SetLinearDamping
        | CommandType::SetAngularDamping
        | CommandType::SetGravityScale
        | CommandType::SetCCDEnabled
        | CommandType::ApplyForce
        | CommandType::ApplyImpulse
        | CommandType::ApplyTorque
        | CommandType::ResetForces
        | CommandType::AddTorque
        | CommandType::SetColliderSensor
        | CommandType::SetColliderDensity
        | CommandType::SetColliderRestitution
        | CommandType::SetColliderFriction
        | CommandType::SetCollisionGroups
        | CommandType::SetColliderEvents
        | CommandType::TeleportBody
        | CommandType::SetGravity
        | CommandType::CreateRevoluteJoint
        | CommandType::CreatePrismaticJoint
        | CommandType::CreateFixedJoint
        | CommandType::CreateRopeJoint
        | CommandType::CreateSpringJoint
        | CommandType::RemoveJoint
        | CommandType::SetJointMotor
        | CommandType::SetJointLimits
        | CommandType::SetSpringParams
        | CommandType::SetJointAnchorA
        | CommandType::SetJointAnchorB
        | CommandType::CreateCharacterController
        | CommandType::DestroyCharacterController
        | CommandType::SetCharacterConfig
        | CommandType::MoveCharacter
        | CommandType::SetCharacterUp
        | CommandType::SetLinearVelocity
        | CommandType::SetAngularVelocity
        | CommandType::SetLockedAxes
        | CommandType::ApplyForceAtPoint
        | CommandType::ApplyImpulseAtPoint
        | CommandType::SetAdditionalMassProperties
        | CommandType::SetBodyFlags
        | CommandType::SetIntegrationParams
        | CommandType::CreateColliderEx
        | CommandType::SetColliderMaterialEx
        | CommandType::SetCollisionGroups32
        | CommandType::SetSolverGroups32
        | CommandType::CreateJointEx
        | CommandType::SetJointEx
        | CommandType::SetCharacterConfigEx => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::components::{
        LIGHT_FLAGS_MASK, LightBlendMode, LightFlags, LightType, PRIM_TYPE_LIGHT2D,
        RENDER_META_ALPHA_CUTOUT_BIT, RENDER_META_CASTS_SHADOW_BIT,
        RENDER_META_ENTITY_BLEND_MASK, RENDER_META_ENTITY_BLEND_SHIFT, RENDER_META_HIDDEN_BIT,
        RENDER_META_PRIM_TYPE_MASK, RENDER_META_RECEIVES_LIGHT_BIT, RENDER_META_TRANSPARENT_BIT,
    };

    fn cmd(cmd_type: CommandType, entity_id: u32, payload: [u8; 16]) -> Command {
        Command {
            cmd_type,
            entity_id,
            payload,
        }
    }

    fn spawn(id: u32, is_2d: bool) -> Command {
        let mut p = [0u8; 16];
        p[0] = u8::from(is_2d);
        cmd(CommandType::SpawnEntity, id, p)
    }

    #[test]
    fn spawn_2d_3d_position_rotation_scale_and_depth() {
        let mut s = HyperionStore::new();
        process_commands(
            &[
                spawn(1, false),
                spawn(2, true),
                {
                    let mut p = [0u8; 16];
                    p[0..4].copy_from_slice(&3.0f32.to_le_bytes());
                    p[4..8].copy_from_slice(&4.0f32.to_le_bytes());
                    p[8..12].copy_from_slice(&5.0f32.to_le_bytes());
                    cmd(CommandType::SetPosition, 1, p)
                },
                {
                    let mut p = [0u8; 16];
                    p[0..4].copy_from_slice(&7.0f32.to_le_bytes());
                    p[4..8].copy_from_slice(&8.0f32.to_le_bytes());
                    p[8..12].copy_from_slice(&9.0f32.to_le_bytes());
                    cmd(CommandType::SetPosition, 2, p)
                },
                {
                    let mut p = [0u8; 16];
                    p[0..4].copy_from_slice(&1.5f32.to_le_bytes());
                    cmd(CommandType::SetDepth, 2, p)
                },
                {
                    let mut p = [0u8; 16];
                    p[0..4].copy_from_slice(&2.0f32.to_le_bytes());
                    cmd(CommandType::SetDepth, 1, p) // ignored on 3D!
                },
            ],
            &mut s,
        );
        let s1 = s.slot_of(1).unwrap();
        let s2 = s.slot_of(2).unwrap();
        assert_eq!(s.pos[s1], [3.0, 4.0, 5.0]);
        assert!(!s.has_depth(s1));
        assert_eq!(s.pos[s2], [7.0, 8.0, 1.5]);
        assert!(s.has_depth(s2));
    }

    #[test]
    fn lighting_flags_preserve_bits_make_the_two_flags_independent() {
        let mut s = HyperionStore::new();
        process_commands(&[spawn(0, true)], &mut s);

        let mut lf_p = [0u8; 16];
        lf_p[0] = LightType::Spot as u8;
        lf_p[1] = LightBlendMode::Mix as u8;
        lf_p[2..4].copy_from_slice(&0x00AAu16.to_le_bytes());
        process_commands(&[cmd(CommandType::SetLightFlags, 0, lf_p)], &mut s);

        let mut lg1 = [0u8; 16];
        lg1[0] = 0b1001; // set casts_shadow=true, preserve receives_light
        process_commands(&[cmd(CommandType::SetLightingFlags, 0, lg1)], &mut s);

        let mut lg2 = [0u8; 16];
        lg2[0] = 0b0110; // preserve casts_shadow, set receives_light=true
        process_commands(&[cmd(CommandType::SetLightingFlags, 0, lg2)], &mut s);

        let w = s.gpu_render_meta()[1];
        let flags = LightFlags(w & LIGHT_FLAGS_MASK);
        assert_eq!(flags.light_type_raw(), LightType::Spot as u8);
        assert_eq!(flags.blend_mode_raw(), LightBlendMode::Mix as u8);
        assert_eq!(flags.light_mask(), 0x00AA);
        assert!(w & RENDER_META_CASTS_SHADOW_BIT != 0);
        assert!(w & RENDER_META_RECEIVES_LIGHT_BIT != 0);
    }

    #[test]
    fn set_light_flags_preserve_bits_change_only_the_mask() {
        let mut s = HyperionStore::new();
        process_commands(&[spawn(0, true)], &mut s);

        let mut lf1 = [0u8; 16];
        lf1[0] = LightType::Spot as u8;
        lf1[1] = LightBlendMode::Mix as u8;
        lf1[2..4].copy_from_slice(&0x0005u16.to_le_bytes());
        process_commands(&[cmd(CommandType::SetLightFlags, 0, lf1)], &mut s);

        let mut lf2 = [0u8; 16];
        lf2[0] = 0x80; // preserve type
        lf2[1] = 0x80; // preserve blend
        lf2[2..4].copy_from_slice(&0x1234u16.to_le_bytes());
        process_commands(&[cmd(CommandType::SetLightFlags, 0, lf2)], &mut s);

        let w = s.gpu_render_meta()[1];
        let flags = LightFlags(w & LIGHT_FLAGS_MASK);
        assert_eq!(flags.light_type_raw(), LightType::Spot as u8);
        assert_eq!(flags.blend_mode_raw(), LightBlendMode::Mix as u8);
        assert_eq!(flags.light_mask(), 0x1234);
    }

    #[test]
    fn set_light_flags_ignores_invalid_light_type_and_preserves_prior() {
        let mut s = HyperionStore::new();
        process_commands(&[spawn(0, true)], &mut s);

        let mut lf1 = [0u8; 16];
        lf1[0] = LightType::Directional as u8;
        lf1[1] = LightBlendMode::Add as u8;
        lf1[2..4].copy_from_slice(&0x0001u16.to_le_bytes());
        process_commands(&[cmd(CommandType::SetLightFlags, 0, lf1)], &mut s);

        for invalid in 5u8..=7 {
            let mut bad = [0u8; 16];
            bad[0] = invalid;
            bad[1] = LightBlendMode::Sub as u8;
            bad[2..4].copy_from_slice(&0x0003u16.to_le_bytes());
            process_commands(&[cmd(CommandType::SetLightFlags, 0, bad)], &mut s);

            let flags = LightFlags(s.gpu_render_meta()[1] & LIGHT_FLAGS_MASK);
            assert_eq!(flags.light_type_raw(), LightType::Directional as u8);
            assert_eq!(flags.blend_mode_raw(), LightBlendMode::Sub as u8);
            assert_eq!(flags.light_mask(), 0x0003);
        }
    }

    #[test]
    fn set_render_primitive_transparent_and_visible() {
        let mut s = HyperionStore::new();
        process_commands(&[spawn(5, true)], &mut s);
        let mut rp = [0u8; 16];
        rp[0] = PRIM_TYPE_LIGHT2D;
        let mut tr = [0u8; 16];
        tr[0] = 1;
        let mut vis = [0u8; 16];
        vis[0] = 0;
        process_commands(
            &[
                cmd(CommandType::SetRenderPrimitive, 5, rp),
                cmd(CommandType::SetTransparent, 5, tr),
            ],
            &mut s,
        );
        assert_eq!(s.transparent_count(), 1);
        assert_eq!(s.gpu_light_slots().len(), 1);
        let slot = s.slot_of(5).unwrap();
        assert_eq!(
            s.gpu_render_meta()[slot * 2 + 1] & RENDER_META_PRIM_TYPE_MASK,
            u32::from(PRIM_TYPE_LIGHT2D)
        );
        assert!(s.gpu_render_meta()[slot * 2 + 1] & RENDER_META_TRANSPARENT_BIT != 0);

        process_commands(&[cmd(CommandType::SetVisible, 5, vis)], &mut s);
        assert!(s.gpu_render_meta()[slot * 2 + 1] & RENDER_META_HIDDEN_BIT != 0);
        assert_eq!(s.transparent_count(), 0);
    }

    #[cfg(not(feature = "physics-2d"))]
    #[test]
    fn every_physics_only_command_is_a_noop_without_physics() {
        let mut s = HyperionStore::new();
        process_commands(&[spawn(1, false)], &mut s);
        let baseline_meta = s.gpu_render_meta().to_vec();
        let baseline_bounds = s.gpu_bounds().to_vec();
        let baseline_transforms = s.gpu_transforms().to_vec();

        for raw in 0..crate::ring_buffer::MAX_COMMAND_TYPE {
            if (crate::protocol_gen::PLUGIN_OPCODE_MIN..=crate::protocol_gen::PLUGIN_OPCODE_MAX)
                .contains(&raw)
            {
                continue;
            }
            let cmd_type = CommandType::from_u8(raw).expect("contiguous core opcode");
            if !cmd_type.is_physics_only() {
                continue;
            }
            process_commands(&[cmd(cmd_type, 1, [0u8; 16])], &mut s);
            assert_eq!(s.len(), 1, "physics command {cmd_type:?} altered entity count");
            assert_eq!(s.gpu_render_meta(), baseline_meta.as_slice(), "physics command {cmd_type:?} altered meta");
            assert_eq!(s.gpu_bounds(), baseline_bounds.as_slice(), "physics command {cmd_type:?} altered bounds");
            assert_eq!(s.gpu_transforms(), baseline_transforms.as_slice(), "physics command {cmd_type:?} altered transforms");
        }
    }

    #[test]
    fn engine_level_and_physics_only_classification_matches_protocol() {
        assert!(CommandType::SetGravity.is_engine_level());
        assert!(CommandType::SetGravity.is_physics_only());
        assert!(CommandType::SetPhysicsDebugRender.is_engine_level());
        assert!(!CommandType::SetPhysicsDebugRender.is_physics_only());
        assert!(!CommandType::SetBoundingRadius.is_engine_level());
        assert!(!CommandType::SetBoundingRadius.is_physics_only());
    }

    #[test]
    fn c15_set_prim_params1_marks_bounds_dirty_for_line_width() {
        let mut s = HyperionStore::new();
        let mut prim = [0u8; 16];
        prim[0] = crate::components::PRIM_TYPE_LINE;
        let mut p0 = [0u8; 16];
        // Line from (0,0) to (1,0)
        p0[8..12].copy_from_slice(&1.0f32.to_le_bytes());
        let mut p1_thin = [0u8; 16];
        p1_thin[0..4].copy_from_slice(&0.5f32.to_le_bytes()); // width = 0.5, widthMode = 0 (world)
        process_commands(
            &[
                spawn(1, true),
                cmd(CommandType::SetRenderPrimitive, 1, prim),
                cmd(CommandType::SetPrimParams0, 1, p0),
                cmd(CommandType::SetPrimParams1, 1, p1_thin),
            ],
            &mut s,
        );
        crate::systems::transform_and_propagate(&mut s);
        crate::systems::update_bounding_radii(&mut s);
        s.dirty_tracker.clear();

        let slot = s.slot_of(1).unwrap();
        let r_thin = s.gpu_bounds()[slot * 4 + 3];

        // Increase world width in params[4] via SetPrimParams1 only
        let mut p1_wide = [0u8; 16];
        p1_wide[0..4].copy_from_slice(&8.0f32.to_le_bytes());
        process_commands(&[cmd(CommandType::SetPrimParams1, 1, p1_wide)], &mut s);
        assert!(s.dirty_tracker.is_bounds_dirty(slot));
        crate::systems::update_bounding_radii(&mut s);
        let r_wide = s.gpu_bounds()[slot * 4 + 3];
        assert!(r_wide > r_thin + 1.0, "expected larger line radius after SetPrimParams1, got {r_wide} vs {r_thin}");
    }

    #[test]
    fn c15_set_active_command_toggles_flag_and_rejects_unmapped() {
        let mut s = HyperionStore::new();
        process_commands(&[spawn(9, true)], &mut s);
        let slot = s.slot_of(9).unwrap();
        assert!(s.is_active(slot));

        let mut off = [0u8; 16];
        off[0] = 0;
        let mut on = [0u8; 16];
        on[0] = 1;
        process_commands(&[cmd(CommandType::SetActive, 9, off)], &mut s);
        assert!(!s.is_active(slot));
        process_commands(&[cmd(CommandType::SetActive, 9, on)], &mut s);
        assert!(s.is_active(slot));

        process_commands(&[cmd(CommandType::SetActive, 999, off)], &mut s);
        assert_eq!(s.entity_map.rejected_ids(), 1);
    }

    #[test]
    fn c41_custom_primitive_ids_64_to_127_accepted_and_7_to_63_rejected() {
        let mut s = HyperionStore::new();
        process_commands(&[spawn(1, true)], &mut s);
        let slot = s.slot_of(1).unwrap();

        let mut p7 = [0u8; 16];
        p7[0] = 7;
        process_commands(&[cmd(CommandType::SetRenderPrimitive, 1, p7)], &mut s);
        assert_eq!(s.render_primitive(slot), 7);

        let mut p11 = [0u8; 16];
        p11[0] = 11;
        process_commands(&[cmd(CommandType::SetRenderPrimitive, 1, p11)], &mut s);
        assert_eq!(s.render_primitive(slot), 11);

        let mut p64 = [0u8; 16];
        p64[0] = 64;
        process_commands(&[cmd(CommandType::SetRenderPrimitive, 1, p64)], &mut s);
        assert_eq!(s.render_primitive(slot), 64);

        let mut p127 = [0u8; 16];
        p127[0] = 127;
        process_commands(&[cmd(CommandType::SetRenderPrimitive, 1, p127)], &mut s);
        assert_eq!(s.render_primitive(slot), 127);

        let mut p12 = [0u8; 16];
        p12[0] = 12;
        let mut p128 = [0u8; 16];
        p128[0] = 128;
        process_commands(
            &[
                cmd(CommandType::SetRenderPrimitive, 1, p12),
                cmd(CommandType::SetRenderPrimitive, 1, p128),
            ],
            &mut s,
        );
        assert_eq!(s.render_primitive(slot), 127);
        assert_eq!(s.entity_map.rejected_ids(), 2);
    }

    #[test]
    fn c41_set_blend_mode_sets_bits_and_transparent_without_corrupting_light2d() {
        let mut s = HyperionStore::new();
        process_commands(&[spawn(2, true)], &mut s);
        let slot = s.slot_of(2).unwrap();

        let mut add = [0u8; 16];
        add[0] = EntityBlendMode::Additive as u8;
        process_commands(&[cmd(CommandType::SetBlendMode, 2, add)], &mut s);
        assert_eq!(s.transparent_count(), 1);
        let w1 = s.gpu_render_meta()[slot * 2 + 1];
        assert_eq!((w1 >> RENDER_META_ENTITY_BLEND_SHIFT) & RENDER_META_ENTITY_BLEND_MASK, 1);
        assert_ne!(w1 & RENDER_META_TRANSPARENT_BIT, 0);

        // Alpha=1.0 hierarchy sync preserves TRANSPARENT_BIT when blendMode != Normal
        let mut alpha_one = [0u8; 16];
        alpha_one[0..4].copy_from_slice(&1.0f32.to_le_bytes());
        process_commands(&[cmd(CommandType::SetAlpha, 2, alpha_one)], &mut s);
        assert_eq!(s.transparent_count(), 1);

        // Setting invalid blend mode >= 5 rejects cleanly
        let mut bad = [0u8; 16];
        bad[0] = 5;
        process_commands(&[cmd(CommandType::SetBlendMode, 2, bad)], &mut s);
        assert_eq!(s.entity_map.rejected_ids(), 1);

        // Back to Normal (0) clears TRANSPARENT_BIT unless explicitly transparent
        let normal = [0u8; 16];
        process_commands(&[cmd(CommandType::SetBlendMode, 2, normal)], &mut s);
        assert_eq!(s.transparent_count(), 0);
        assert_eq!(
            (s.gpu_render_meta()[slot * 2 + 1] >> RENDER_META_ENTITY_BLEND_SHIFT) & RENDER_META_ENTITY_BLEND_MASK,
            0
        );
    }

    #[test]
    fn c41_set_alpha_test_sets_cutout_bit_on_opaque_branch() {
        let mut s = HyperionStore::new();
        process_commands(&[spawn(3, true)], &mut s);
        let slot = s.slot_of(3).unwrap();

        let mut cutoff = [0u8; 16];
        cutoff[0..4].copy_from_slice(&0.5f32.to_le_bytes());
        process_commands(&[cmd(CommandType::SetAlphaTest, 3, cutoff)], &mut s);

        let w1 = s.gpu_render_meta()[slot * 2 + 1];
        assert_ne!(w1 & RENDER_META_ALPHA_CUTOUT_BIT, 0);
        assert_eq!(w1 & RENDER_META_TRANSPARENT_BIT, 0);
        assert_eq!(s.transparent_count(), 0);

        let mut off = [0u8; 16];
        off[0..4].copy_from_slice(&0.0f32.to_le_bytes());
        process_commands(&[cmd(CommandType::SetAlphaTest, 3, off)], &mut s);
        assert_eq!(s.gpu_render_meta()[slot * 2 + 1] & RENDER_META_ALPHA_CUTOUT_BIT, 0);
    }
}
