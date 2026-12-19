//! Routes all physics, body/collider, joint, character-controller, and teleport
//! commands against `HyperionStore` and `HyperionPhysicsWorld`.

#[cfg(feature = "physics-2d")]
use crate::command_processor::{apply_core_command, read_f32, read_slot_pose, read_vec4};
#[cfg(feature = "physics-2d")]
use crate::components::Rotation;
#[cfg(feature = "physics-2d")]
use crate::physics::types::{
    CharacterEntry, CharacterState, JOINT_KIND_DISTANCE, JOINT_KIND_FIXED, JOINT_KIND_PIN_SLOT,
    JOINT_KIND_PRISMATIC, JOINT_KIND_REVOLUTE, JOINT_KIND_ROPE, JOINT_KIND_SPRING,
    PendingCollider, PendingColliderEx, PendingJoint, PendingJointOverrides, PendingJointType,
    PendingRigidBody, PendingTeleport,
};
#[cfg(feature = "physics-2d")]
use crate::physics::{HyperionPhysicsWorld, collision_types_for};
#[cfg(feature = "physics-2d")]
use crate::ring_buffer::{Command, CommandType};
#[cfg(feature = "physics-2d")]
use crate::store::HyperionStore;

#[cfg(feature = "physics-2d")]
const DEFAULT_MOTOR_DAMPING: f32 = 1.0;

#[cfg(feature = "physics-2d")]
fn joint_primary_axis(kind: u8) -> Option<rapier2d::prelude::JointAxis> {
    use rapier2d::prelude::JointAxis;
    match kind {
        JOINT_KIND_REVOLUTE => Some(JointAxis::AngX),
        JOINT_KIND_PRISMATIC
        | JOINT_KIND_ROPE
        | JOINT_KIND_SPRING
        | JOINT_KIND_DISTANCE
        | JOINT_KIND_PIN_SLOT => Some(JointAxis::LinX),
        JOINT_KIND_FIXED => None,
        _ => None,
    }
}

#[cfg(feature = "physics-2d")]
fn decode_joint_axis(b: u8) -> rapier2d::prelude::JointAxis {
    match b {
        1 => rapier2d::prelude::JointAxis::AngX,
        2 => rapier2d::prelude::JointAxis::LinY,
        _ => rapier2d::prelude::JointAxis::LinX,
    }
}

#[cfg(feature = "physics-2d")]
pub(crate) fn apply_joint_motor(
    joint: &mut rapier2d::prelude::GenericJoint,
    kind: u8,
    target_vel: f32,
    max_force: f32,
) {
    let Some(axis) = joint_primary_axis(kind) else {
        return;
    };
    let damping = joint
        .motor(axis)
        .map(|m| m.damping)
        .filter(|d| *d > 0.0)
        .unwrap_or(DEFAULT_MOTOR_DAMPING);
    joint.set_motor_velocity(axis, target_vel, damping);
    joint.set_motor_max_force(axis, max_force);
}

#[cfg(feature = "physics-2d")]
pub(crate) fn apply_joint_limits(
    joint: &mut rapier2d::prelude::GenericJoint,
    kind: u8,
    min: f32,
    max: f32,
) {
    if let Some(axis) = joint_primary_axis(kind) {
        joint.set_limits(axis, [min, max]);
    }
}

#[cfg(feature = "physics-2d")]
pub(crate) fn apply_spring_params(
    joint: &mut rapier2d::prelude::GenericJoint,
    kind: u8,
    stiffness: f32,
    damping: f32,
) {
    use rapier2d::prelude::JointAxis;
    if kind != JOINT_KIND_SPRING {
        return;
    }
    let rest_length = joint
        .motor(JointAxis::LinX)
        .map(|m| m.target_pos)
        .unwrap_or(0.0);
    joint.set_motor_position(JointAxis::LinX, rest_length, stiffness, damping);
}

#[cfg(feature = "physics-2d")]
pub(crate) fn apply_pending_joint_overrides(
    joint: &mut rapier2d::prelude::GenericJoint,
    kind: u8,
    ov: &PendingJointOverrides,
) {
    if let Some((ax, ay)) = ov.anchor_a {
        joint.set_local_anchor1(rapier2d::math::Vector::new(ax, ay));
    }
    if let Some((bx, by)) = ov.anchor_b {
        joint.set_local_anchor2(rapier2d::math::Vector::new(bx, by));
    }
    if let Some((target_vel, max_force)) = ov.motor {
        apply_joint_motor(joint, kind, target_vel, max_force);
    }
    if let Some((min, max)) = ov.limits {
        apply_joint_limits(joint, kind, min, max);
    }
    if let Some((stiffness, damping)) = ov.spring {
        apply_spring_params(joint, kind, stiffness, damping);
    }
    if let Some(enabled) = ov.contacts_enabled {
        joint.set_contacts_enabled(enabled);
    }
    if let Some((axis_b, target_pos, stiffness, damping)) = ov.motor_pos {
        let axis = decode_joint_axis(axis_b);
        joint.set_motor_position(axis, target_pos, stiffness, damping);
    }
    if let Some((axis_b, model_b)) = ov.motor_model {
        let axis = decode_joint_axis(axis_b);
        joint.set_motor_model(axis, crate::physics_ext::decode_motor_model(model_b));
    }
    if let Some(a1) = ov.frame1_angle {
        let p = joint.local_anchor1();
        joint.set_local_frame1(rapier2d::math::Pose::new(p, a1));
    }
    if let Some(a2) = ov.frame2_angle {
        let p = joint.local_anchor2();
        joint.set_local_frame2(rapier2d::math::Pose::new(p, a2));
    }
}

/// Process a batch of commands in chronological order for physics-enabled builds.
#[cfg(feature = "physics-2d")]
pub fn process_commands_with_physics(
    commands: &[Command],
    store: &mut HyperionStore,
    physics: &mut HyperionPhysicsWorld,
) {
    process_commands_with_physics_extra(commands, &[], store, physics);
}

/// Process a batch of commands including optional variable-length trailing payloads (C6.2).
#[cfg(feature = "physics-2d")]
pub fn process_commands_with_physics_extra(
    commands: &[Command],
    extras: &[Vec<u8>],
    store: &mut HyperionStore,
    physics: &mut HyperionPhysicsWorld,
) {
    let spawns = commands
        .iter()
        .filter(|c| c.cmd_type == CommandType::SpawnEntity)
        .count();
    if spawns > 0 {
        store.reserve_additional(spawns);
    }

    for (i, cmd) in commands.iter().enumerate() {
        let extra = extras.get(i).map(|v| v.as_slice()).unwrap_or(&[]);
        process_single_command_physics(cmd, extra, store, physics);
    }
}

#[cfg(feature = "physics-2d")]
fn process_single_command_physics(
    cmd: &Command,
    extra: &[u8],
    store: &mut HyperionStore,
    physics: &mut HyperionPhysicsWorld,
) {
    match cmd.cmd_type {
        CommandType::SpawnEntity => {
            if store.entity_map.contains(cmd.entity_id) {
                despawn_physics_cleanup(cmd.entity_id, store, physics);
            }
            apply_core_command(cmd, store);
        }
        CommandType::DespawnEntity => {
            if store.entity_map.contains(cmd.entity_id) {
                despawn_physics_cleanup(cmd.entity_id, store, physics);
                apply_core_command(cmd, store);
            }
        }
        CommandType::DespawnRecursive => {
            if store.entity_map.contains(cmd.entity_id) {
                let ids = store.collect_subtree_ext(cmd.entity_id);
                for &id in &ids {
                    despawn_physics_cleanup(id, store, physics);
                }
                store.despawn_recursive(cmd.entity_id);
            }
        }
        CommandType::CreateRigidBody => {
            if let Some(slot) = store.slot_of(cmd.entity_id) {
                if physics.body_handles.contains_key(&cmd.entity_id) {
                    physics_detach_body(cmd.entity_id, slot, store, physics);
                }
                physics.pending_body_forces.remove(&cmd.entity_id);
                physics
                    .pending_bodies
                    .insert(cmd.entity_id, PendingRigidBody::new(cmd.payload[0]));
            } else {
                store.entity_map.note_rejected_id();
            }
        }
        CommandType::CreateCollider => {
            if store.entity_map.contains(cmd.entity_id) {
                remove_live_collider(cmd.entity_id, physics);
                physics
                    .pending_colliders
                    .insert(cmd.entity_id, PendingCollider::from_payload(&cmd.payload));
            } else {
                store.entity_map.note_rejected_id();
            }
        }
        CommandType::CreateSegmentCollider => {
            if store.entity_map.contains(cmd.entity_id) {
                remove_live_collider(cmd.entity_id, physics);
                physics
                    .pending_colliders
                    .insert(cmd.entity_id, PendingCollider::from_segment_payload(&cmd.payload));
            } else {
                store.entity_map.note_rejected_id();
            }
        }
        CommandType::DestroyRigidBody => {
            if let Some(slot) = store.slot_of(cmd.entity_id) {
                physics_detach_body(cmd.entity_id, slot, store, physics);
            } else {
                store.entity_map.note_rejected_id();
            }
        }
        CommandType::DestroyCollider => {
            if store.entity_map.contains(cmd.entity_id) {
                remove_live_collider(cmd.entity_id, physics);
                physics.pending_colliders.remove(&cmd.entity_id);
                physics.pending_colliders_ex.retain(|p| p.ext_id != cmd.entity_id);
                physics.pending_collider_ops.retain(|c| c.entity_id != cmd.entity_id);
            } else {
                store.entity_map.note_rejected_id();
            }
        }
        CommandType::CreateRevoluteJoint => {
            if joint_command_rejected(cmd, store, physics) {
                store.entity_map.note_rejected_id();
                return;
            }
            let joint_id = u32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
            let entity_b_ext = u32::from_le_bytes(cmd.payload[4..8].try_into().unwrap());
            let anchor_ax = f32::from_le_bytes(cmd.payload[8..12].try_into().unwrap());
            let anchor_ay = f32::from_le_bytes(cmd.payload[12..16].try_into().unwrap());
            if !anchor_ax.is_finite() || !anchor_ay.is_finite() {
                store.entity_map.note_rejected_id();
                return;
            }
            physics.pending_joint_overrides.remove(&joint_id);
            physics.push_pending_joint(PendingJoint {
                joint_id,
                entity_a_ext: cmd.entity_id,
                entity_b_ext,
                joint_type: PendingJointType::Revolute {
                    anchor_ax,
                    anchor_ay,
                },
            });
        }
        CommandType::CreatePrismaticJoint => {
            if joint_command_rejected(cmd, store, physics) {
                store.entity_map.note_rejected_id();
                return;
            }
            let joint_id = u32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
            let entity_b_ext = u32::from_le_bytes(cmd.payload[4..8].try_into().unwrap());
            let axis_x = f32::from_le_bytes(cmd.payload[8..12].try_into().unwrap());
            let axis_y = f32::from_le_bytes(cmd.payload[12..16].try_into().unwrap());
            physics.pending_joint_overrides.remove(&joint_id);
            physics.push_pending_joint(PendingJoint {
                joint_id,
                entity_a_ext: cmd.entity_id,
                entity_b_ext,
                joint_type: PendingJointType::Prismatic { axis_x, axis_y },
            });
        }
        CommandType::CreateFixedJoint => {
            if joint_command_rejected(cmd, store, physics) {
                store.entity_map.note_rejected_id();
                return;
            }
            let joint_id = u32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
            let entity_b_ext = u32::from_le_bytes(cmd.payload[4..8].try_into().unwrap());
            physics.pending_joint_overrides.remove(&joint_id);
            physics.push_pending_joint(PendingJoint {
                joint_id,
                entity_a_ext: cmd.entity_id,
                entity_b_ext,
                joint_type: PendingJointType::Fixed,
            });
        }
        CommandType::CreateRopeJoint => {
            if joint_command_rejected(cmd, store, physics) {
                store.entity_map.note_rejected_id();
                return;
            }
            let joint_id = u32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
            let entity_b_ext = u32::from_le_bytes(cmd.payload[4..8].try_into().unwrap());
            let max_dist = f32::from_le_bytes(cmd.payload[8..12].try_into().unwrap());
            if !max_dist.is_finite() || max_dist < 0.0 {
                store.entity_map.note_rejected_id();
                return;
            }
            physics.pending_joint_overrides.remove(&joint_id);
            physics.push_pending_joint(PendingJoint {
                joint_id,
                entity_a_ext: cmd.entity_id,
                entity_b_ext,
                joint_type: PendingJointType::Rope { max_dist },
            });
        }
        CommandType::CreateSpringJoint => {
            if joint_command_rejected(cmd, store, physics) {
                store.entity_map.note_rejected_id();
                return;
            }
            let joint_id = u32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
            let entity_b_ext = u32::from_le_bytes(cmd.payload[4..8].try_into().unwrap());
            let rest_length = f32::from_le_bytes(cmd.payload[8..12].try_into().unwrap());
            if !rest_length.is_finite() || rest_length < 0.0 {
                store.entity_map.note_rejected_id();
                return;
            }
            physics.pending_joint_overrides.remove(&joint_id);
            physics.push_pending_joint(PendingJoint {
                joint_id,
                entity_a_ext: cmd.entity_id,
                entity_b_ext,
                joint_type: PendingJointType::Spring { rest_length },
            });
        }
        CommandType::SetPosition
        | CommandType::SetRotation2D
        | CommandType::SetRotation
        | CommandType::TeleportBody => {
            apply_core_command(cmd, store);
            let Some(slot) = store.slot_of(cmd.entity_id) else {
                return;
            };
            let earlier = physics
                .get_pending_teleport(cmd.entity_id)
                .map(|t| (t.x, t.y, t.rot, t.zero_velocity));
            let is_teleport = matches!(cmd.cmd_type, CommandType::TeleportBody);
            if !is_teleport && earlier.is_none() && !store.is_physics_controlled(slot) {
                return;
            }
            let (pose_x, pose_y, pose_rot) = read_slot_pose(store, slot);
            let queued_xy = earlier
                .map(|(x, y, _, _)| (x, y))
                .unwrap_or((pose_x, pose_y));
            let (x, y, rot, zero) = match cmd.cmd_type {
                CommandType::TeleportBody => {
                    let f = |o: usize| f32::from_le_bytes(cmd.payload[o..o + 4].try_into().unwrap());
                    let (x, y, rot) = (f(0), f(4), f(8));
                    if !x.is_finite() || !y.is_finite() || !rot.is_finite() {
                        store.entity_map.note_rejected_id();
                        return;
                    }
                    (x, y, Some(rot), cmd.payload[12] & 0x01 != 0)
                }
                CommandType::SetRotation2D => match read_f32(&cmd.payload) {
                    Some(a) => (queued_xy.0, queued_xy.1, Some(a), false),
                    None => return,
                },
                CommandType::SetRotation => match read_vec4(&cmd.payload, 0)
                    .and_then(|[qx, qy, qz, qw]| Rotation(glam::Quat::from_xyzw(qx, qy, qz, qw)).z_angle())
                {
                    Some(a) => (queued_xy.0, queued_xy.1, Some(a), false),
                    None => return,
                },
                _ => (
                    pose_x,
                    pose_y,
                    earlier.and_then(|(_, _, r, _)| r).or(pose_rot),
                    false,
                ),
            };
            if !x.is_finite() || !y.is_finite() {
                return;
            }
            physics.upsert_pending_teleport(PendingTeleport {
                ext_id: cmd.entity_id,
                x,
                y,
                rot,
                zero_velocity: zero || earlier.is_some_and(|(_, _, _, z)| z),
            });
            if is_teleport {
                store.mark_physics_teleport_snap(slot);
            }
        }
        CommandType::RemoveJoint => {
            let joint_id = u32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
            physics.joint_break_forces.remove(&joint_id);
            if let Some(entry) = physics.untrack_joint(joint_id) {
                physics.impulse_joint_set.remove(entry.handle, true);
            }
            physics.remove_pending_joint(joint_id);
        }
        CommandType::SetJointMotor => {
            let joint_id = u32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
            let target_vel = f32::from_le_bytes(cmd.payload[4..8].try_into().unwrap());
            let max_force = f32::from_le_bytes(cmd.payload[8..12].try_into().unwrap());
            if !target_vel.is_finite() || !max_force.is_finite() {
                store.entity_map.note_rejected_id();
                return;
            }
            if let Some(entry) = physics.joint_map.get(&joint_id) {
                if let Some(joint) = physics.impulse_joint_set.get_mut(entry.handle, true) {
                    apply_joint_motor(&mut joint.data, entry.kind, target_vel, max_force);
                }
            } else if physics.has_pending_joint(joint_id) {
                physics
                    .pending_joint_overrides
                    .entry(joint_id)
                    .or_default()
                    .motor = Some((target_vel, max_force));
            } else {
                store.entity_map.note_rejected_id();
            }
        }
        CommandType::SetJointLimits => {
            let joint_id = u32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
            let min = f32::from_le_bytes(cmd.payload[4..8].try_into().unwrap());
            let max = f32::from_le_bytes(cmd.payload[8..12].try_into().unwrap());
            if !min.is_finite() || !max.is_finite() || min > max {
                store.entity_map.note_rejected_id();
                return;
            }
            if let Some(entry) = physics.joint_map.get(&joint_id) {
                if let Some(joint) = physics.impulse_joint_set.get_mut(entry.handle, true) {
                    apply_joint_limits(&mut joint.data, entry.kind, min, max);
                }
            } else if physics.has_pending_joint(joint_id) {
                physics
                    .pending_joint_overrides
                    .entry(joint_id)
                    .or_default()
                    .limits = Some((min, max));
            } else {
                store.entity_map.note_rejected_id();
            }
        }
        CommandType::SetSpringParams => {
            let joint_id = u32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
            let stiffness = f32::from_le_bytes(cmd.payload[4..8].try_into().unwrap());
            let damping = f32::from_le_bytes(cmd.payload[8..12].try_into().unwrap());
            if !stiffness.is_finite() || !damping.is_finite() {
                store.entity_map.note_rejected_id();
                return;
            }
            if let Some(entry) = physics.joint_map.get(&joint_id) {
                if entry.kind == JOINT_KIND_SPRING
                    && let Some(joint) = physics.impulse_joint_set.get_mut(entry.handle, true)
                {
                    apply_spring_params(&mut joint.data, entry.kind, stiffness, damping);
                }
            } else if physics.pending_joints.iter().any(|p| {
                p.joint_id == joint_id && matches!(p.joint_type, PendingJointType::Spring { .. })
            }) {
                physics
                    .pending_joint_overrides
                    .entry(joint_id)
                    .or_default()
                    .spring = Some((stiffness, damping));
            } else {
                store.entity_map.note_rejected_id();
            }
        }
        CommandType::SetJointAnchorA => {
            let joint_id = u32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
            let ax = f32::from_le_bytes(cmd.payload[4..8].try_into().unwrap());
            let ay = f32::from_le_bytes(cmd.payload[8..12].try_into().unwrap());
            if !ax.is_finite() || !ay.is_finite() {
                store.entity_map.note_rejected_id();
                return;
            }
            if let Some(entry) = physics.joint_map.get(&joint_id) {
                if let Some(joint) = physics.impulse_joint_set.get_mut(entry.handle, true) {
                    joint
                        .data
                        .set_local_anchor1(rapier2d::math::Vector::new(ax, ay));
                }
            } else if physics.has_pending_joint(joint_id) {
                physics
                    .pending_joint_overrides
                    .entry(joint_id)
                    .or_default()
                    .anchor_a = Some((ax, ay));
            } else {
                store.entity_map.note_rejected_id();
            }
        }
        CommandType::SetJointAnchorB => {
            let joint_id = u32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
            let bx = f32::from_le_bytes(cmd.payload[4..8].try_into().unwrap());
            let by = f32::from_le_bytes(cmd.payload[8..12].try_into().unwrap());
            if !bx.is_finite() || !by.is_finite() {
                store.entity_map.note_rejected_id();
                return;
            }
            if let Some(entry) = physics.joint_map.get(&joint_id) {
                if let Some(joint) = physics.impulse_joint_set.get_mut(entry.handle, true) {
                    joint
                        .data
                        .set_local_anchor2(rapier2d::math::Vector::new(bx, by));
                }
            } else if physics.has_pending_joint(joint_id) {
                physics
                    .pending_joint_overrides
                    .entry(joint_id)
                    .or_default()
                    .anchor_b = Some((bx, by));
            } else {
                store.entity_map.note_rejected_id();
            }
        }
        CommandType::CreateCharacterController => {
            if !store.entity_map.contains(cmd.entity_id) {
                store.entity_map.note_rejected_id();
                return;
            }
            let up = physics.default_character_up();
            let entry = physics
                .character_map
                .entry(cmd.entity_id)
                .or_insert(CharacterEntry {
                    controller: rapier2d::control::KinematicCharacterController::default(),
                    state: CharacterState::default(),
                    up_explicit: false,
                    apply_impulses_to_dynamic: false,
                    mass_override: 1.0,
                    follow_moving_platform: false,
                    last_ground_body: None,
                });
            entry.controller.up = up;
            entry.up_explicit = false;
        }
        CommandType::SetCharacterUp => {
            let ux = f32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
            let uy = f32::from_le_bytes(cmd.payload[4..8].try_into().unwrap());
            let len = (ux * ux + uy * uy).sqrt();
            if !len.is_finite() || len <= f32::EPSILON {
                store.entity_map.note_rejected_id();
                return;
            }
            if let Some(entry) = physics.character_map.get_mut(&cmd.entity_id) {
                entry.controller.up = rapier2d::math::Vector::new(ux / len, uy / len);
                entry.up_explicit = true;
            } else {
                store.entity_map.note_rejected_id();
            }
        }
        CommandType::DestroyCharacterController => {
            physics.character_map.remove(&cmd.entity_id);
            physics.remove_pending_move(cmd.entity_id);
        }
        CommandType::SetCharacterConfig => {
            if let Some(entry) = physics.character_map.get_mut(&cmd.entity_id) {
                let flags = cmd.payload[0];
                let climb = f32::from_le_bytes(cmd.payload[1..5].try_into().unwrap());
                let slide_angle = f32::from_le_bytes(cmd.payload[5..9].try_into().unwrap());
                let step_h = u16::from_le_bytes(cmd.payload[9..11].try_into().unwrap());
                let step_w = u16::from_le_bytes(cmd.payload[11..13].try_into().unwrap());
                let snap_d = u16::from_le_bytes(cmd.payload[13..15].try_into().unwrap());
                if !climb.is_finite() || !slide_angle.is_finite() {
                    store.entity_map.note_rejected_id();
                    return;
                }

                entry.controller.slide = flags & 0x01 != 0;
                entry.controller.max_slope_climb_angle = climb;
                entry.controller.min_slope_slide_angle = slide_angle;

                entry.controller.autostep = if flags & 0x02 != 0 {
                    use rapier2d::control::{CharacterAutostep, CharacterLength};
                    Some(CharacterAutostep {
                        max_height: if flags & 0x10 != 0 {
                            CharacterLength::Relative(f32::from(step_h) / 100.0)
                        } else {
                            CharacterLength::Absolute(f32::from(step_h) / 100.0)
                        },
                        min_width: if flags & 0x20 != 0 {
                            CharacterLength::Relative(f32::from(step_w) / 100.0)
                        } else {
                            CharacterLength::Absolute(f32::from(step_w) / 100.0)
                        },
                        include_dynamic_bodies: flags & 0x04 != 0,
                    })
                } else {
                    None
                };

                entry.controller.snap_to_ground = if flags & 0x08 != 0 {
                    use rapier2d::control::CharacterLength;
                    Some(if flags & 0x40 != 0 {
                        CharacterLength::Relative(f32::from(snap_d) / 100.0)
                    } else {
                        CharacterLength::Absolute(f32::from(snap_d) / 100.0)
                    })
                } else {
                    None
                };
            } else {
                store.entity_map.note_rejected_id();
            }
        }
        CommandType::MoveCharacter => {
            let dx = f32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
            let dy = f32::from_le_bytes(cmd.payload[4..8].try_into().unwrap());
            if !dx.is_finite() || !dy.is_finite() {
                store.entity_map.note_rejected_id();
                return;
            }
            if !store.entity_map.contains(cmd.entity_id) {
                store.entity_map.note_rejected_id();
                return;
            }
            physics.push_pending_move(cmd.entity_id, dx, dy);
        }
        CommandType::SetColliderSensor
        | CommandType::SetColliderDensity
        | CommandType::SetColliderRestitution
        | CommandType::SetColliderFriction
        | CommandType::SetCollisionGroups
        | CommandType::SetColliderEvents => {
            if store.entity_map.contains(cmd.entity_id) {
                apply_collider_override(cmd, physics);
            } else {
                store.entity_map.note_rejected_id();
            }
        }
        CommandType::SetGravityScale
        | CommandType::SetLinearDamping
        | CommandType::SetAngularDamping
        | CommandType::SetCCDEnabled
        | CommandType::ApplyForce
        | CommandType::ApplyImpulse
        | CommandType::ApplyTorque
        | CommandType::AddTorque
        | CommandType::ResetForces => {
            if !store.entity_map.contains(cmd.entity_id) {
                store.entity_map.note_rejected_id();
                return;
            }
            let is_force_cmd = matches!(
                cmd.cmd_type,
                CommandType::ApplyForce
                    | CommandType::ApplyImpulse
                    | CommandType::ApplyTorque
                    | CommandType::AddTorque
                    | CommandType::ResetForces
            );
            // Buffer forces/impulses/torques/resets while a collider is pending or
            // earlier force commands are already staged for Pass 2a so Rapier computes
            // mass/inertia first and same-batch chronology holds across DestroyCollider.
            let live_handle = if is_force_cmd
                && (physics.pending_colliders.contains_key(&cmd.entity_id)
                    || physics.pending_body_forces.contains_key(&cmd.entity_id))
            {
                None
            } else {
                physics.body_handles.get(&cmd.entity_id).copied()
            };
            match live_handle.and_then(|h| physics.rigid_body_set.get_mut(h)) {
                Some(rb) => match cmd.cmd_type {
                    CommandType::SetGravityScale => {
                        if let Some(v) = read_f32(&cmd.payload) {
                            rb.set_gravity_scale(v, true);
                        }
                    }
                    CommandType::SetLinearDamping => {
                        if let Some(v) = read_f32(&cmd.payload)
                            && v >= 0.0
                        {
                            rb.set_linear_damping(v);
                        }
                    }
                    CommandType::SetAngularDamping => {
                        if let Some(v) = read_f32(&cmd.payload)
                            && v >= 0.0
                        {
                            rb.set_angular_damping(v);
                        }
                    }
                    CommandType::SetCCDEnabled => {
                        rb.enable_ccd(cmd.payload[0] != 0);
                    }
                    _ => apply_force_command_to_body(cmd, rb),
                },
                None => stage_pending_body_param(cmd, physics),
            }
        }
        // ── C6.2 Extended Rapier2D 2.0 commands (134..=148) ────────────────
        CommandType::SetLinearVelocity => {
            if !store.entity_map.contains(cmd.entity_id) {
                store.entity_map.note_rejected_id();
                return;
            }
            let Some([vx, vy]) = read_f32_pair(&cmd.payload) else {
                store.entity_map.note_rejected_id();
                return;
            };
            if let Some(&h) = physics.body_handles.get(&cmd.entity_id)
                && let Some(rb) = physics.rigid_body_set.get_mut(h)
            {
                rb.set_linvel(rapier2d::math::Vector::new(vx, vy), true);
            } else if let Some(pending) = physics.pending_bodies.get_mut(&cmd.entity_id) {
                pending.linvel = Some([vx, vy]);
            }
        }
        CommandType::SetAngularVelocity => {
            if !store.entity_map.contains(cmd.entity_id) {
                store.entity_map.note_rejected_id();
                return;
            }
            let Some(av) = read_f32(&cmd.payload) else {
                store.entity_map.note_rejected_id();
                return;
            };
            if let Some(&h) = physics.body_handles.get(&cmd.entity_id)
                && let Some(rb) = physics.rigid_body_set.get_mut(h)
            {
                rb.set_angvel(av, true);
            } else if let Some(pending) = physics.pending_bodies.get_mut(&cmd.entity_id) {
                pending.angvel = Some(av);
            }
        }
        CommandType::SetLockedAxes => {
            if !store.entity_map.contains(cmd.entity_id) {
                store.entity_map.note_rejected_id();
                return;
            }
            let bits = cmd.payload[0];
            if let Some(&h) = physics.body_handles.get(&cmd.entity_id)
                && let Some(rb) = physics.rigid_body_set.get_mut(h)
            {
                rb.set_locked_axes(crate::physics_ext::decode_locked_axes(bits), true);
            } else if let Some(pending) = physics.pending_bodies.get_mut(&cmd.entity_id) {
                pending.locked_axes = bits;
            }
        }
        CommandType::ApplyForceAtPoint | CommandType::ApplyImpulseAtPoint => {
            if !store.entity_map.contains(cmd.entity_id) {
                store.entity_map.note_rejected_id();
                return;
            }
            let f = |o: usize| f32::from_le_bytes(cmd.payload[o..o + 4].try_into().unwrap());
            let (vx, vy, px, py) = (f(0), f(4), f(8), f(12));
            if !(vx.is_finite() && vy.is_finite() && px.is_finite() && py.is_finite()) {
                store.entity_map.note_rejected_id();
                return;
            }
            let needs_defer = physics.pending_bodies.contains_key(&cmd.entity_id)
                || physics.pending_colliders.contains_key(&cmd.entity_id)
                || physics.pending_colliders_ex.iter().any(|p| p.ext_id == cmd.entity_id)
                || physics.pending_body_ops.iter().any(|c| c.entity_id == cmd.entity_id);
            if needs_defer {
                physics.pending_body_ops.push(cmd.clone());
                return;
            }
            apply_deferred_body_op(cmd, physics);
        }
        CommandType::SetAdditionalMassProperties => {
            if !store.entity_map.contains(cmd.entity_id) {
                store.entity_map.note_rejected_id();
                return;
            }
            let f = |o: usize| f32::from_le_bytes(cmd.payload[o..o + 4].try_into().unwrap());
            let (mass, cx, cy, inertia) = (f(0), f(4), f(8), f(12));
            if !(mass.is_finite() && cx.is_finite() && cy.is_finite() && inertia.is_finite())
                || mass < 0.0
                || inertia < 0.0
            {
                store.entity_map.note_rejected_id();
                return;
            }
            let needs_defer = physics.pending_bodies.contains_key(&cmd.entity_id)
                || physics.pending_colliders.contains_key(&cmd.entity_id)
                || physics.pending_colliders_ex.iter().any(|p| p.ext_id == cmd.entity_id)
                || physics.pending_body_ops.iter().any(|c| c.entity_id == cmd.entity_id);
            if needs_defer {
                physics.pending_body_ops.push(cmd.clone());
                return;
            }
            apply_deferred_body_op(cmd, physics);
        }
        CommandType::SetBodyFlags => {
            if !store.entity_map.contains(cmd.entity_id) {
                store.entity_map.note_rejected_id();
                return;
            }
            let flag_id = cmd.payload[0];
            let b0 = cmd.payload[1];
            let val = f32::from_le_bytes(cmd.payload[4..8].try_into().unwrap());
            if let Some(&h) = physics.body_handles.get(&cmd.entity_id) {
                if let Some(rb) = physics.rigid_body_set.get_mut(h) {
                    match flag_id {
                        0 => rb.activation_mut().normalized_linear_threshold =
                            if b0 != 0 {
                                0.4
                            } else {
                                -1.0
                            },
                        1 => {
                            if b0 == 0 {
                                rb.sleep();
                            } else {
                                rb.wake_up(true);
                            }
                        }
                        2 => rb.set_enabled(b0 != 0),
                        3 => rb.set_dominance_group(b0 as i8),
                        4 => {
                            if val.is_finite() && val >= 0.0 {
                                rb.set_soft_ccd_prediction(val);
                            }
                        }
                        5 => {
                            if let Some(bt) = crate::physics_ext::decode_body_type(b0) {
                                rb.set_body_type(bt, true);
                                let is_kin_pos = b0 == 2;
                                physics.set_body_kinematic_tracked(cmd.entity_id, h, is_kin_pos);
                            }
                        }
                        _ => {}
                    }
                }
            } else if let Some(pending) = physics.pending_bodies.get_mut(&cmd.entity_id) {
                match flag_id {
                    0 => pending.can_sleep = b0 != 0,
                    2 => pending.enabled = b0 != 0,
                    3 => pending.dominance = b0 as i8,
                    4 => {
                        if val.is_finite() && val >= 0.0 {
                            pending.soft_ccd = val;
                        }
                    }
                    5 if b0 <= 3 => {
                        pending.body_type = b0;
                    }
                    _ => {}
                }
            }
        }
        CommandType::SetIntegrationParams => {
            let param_id = cmd.payload[0];
            let f0 = f32::from_le_bytes(cmd.payload[4..8].try_into().unwrap());
            let f1 = f32::from_le_bytes(cmd.payload[8..12].try_into().unwrap());
            if !f0.is_finite() {
                store.entity_map.note_rejected_id();
                return;
            }
            let ip = &mut physics.integration_parameters;
            match param_id {
                0 => ip.num_solver_iterations = f0.clamp(1.0, 64.0) as usize,
                1 => ip.num_internal_pgs_iterations = f0.clamp(1.0, 16.0) as usize,
                2 => ip.max_ccd_substeps = f0.clamp(0.0, 16.0) as usize,
                3 => ip.normalized_allowed_linear_error = f0.max(0.0),
                4 => ip.normalized_prediction_distance = f0.max(0.0),
                5 if f1.is_finite() => {
                    ip.contact_softness.damping_ratio = f0.max(0.0);
                    ip.contact_softness.natural_frequency = f1.max(0.0);
                }
                _ => {}
            }
        }
        CommandType::CreateColliderEx => {
            if !store.entity_map.contains(cmd.entity_id) {
                store.entity_map.note_rejected_id();
                return;
            }
            let f = |o: usize| f32::from_le_bytes(cmd.payload[o..o + 4].try_into().unwrap());
            let pex = PendingColliderEx {
                ext_id: cmd.entity_id,
                shape_kind: cmd.payload[0],
                flags: cmd.payload[1],
                active_events: cmd.payload[2],
                is_sensor: cmd.payload[3] != 0,
                p0: f(4),
                p1: f(8),
                aux: f(12),
                extra: extra.to_vec(),
            };
            let standalone = (pex.flags & crate::physics_ext::COLLIDER_EX_STANDALONE) != 0;
            if standalone || physics.body_handles.contains_key(&cmd.entity_id) {
                crate::physics::attach_collider_ex(&pex, store, physics);
            } else {
                physics.pending_colliders_ex.push(pex);
                physics.queries_dirty = true;
            }
        }
        CommandType::SetColliderMaterialEx => {
            if !store.entity_map.contains(cmd.entity_id) {
                store.entity_map.note_rejected_id();
                return;
            }
            let needs_defer = physics.pending_colliders.contains_key(&cmd.entity_id)
                || physics.pending_colliders_ex.iter().any(|p| p.ext_id == cmd.entity_id)
                || (!physics.entity_colliders.contains_key(&cmd.entity_id)
                    && !physics.collider_handles.contains_key(&cmd.entity_id)
                    && physics.pending_bodies.contains_key(&cmd.entity_id));
            if needs_defer {
                physics.pending_collider_ops.push(cmd.clone());
                return;
            }
            apply_deferred_collider_op(cmd, store, physics);
        }
        CommandType::SetCollisionGroups32 | CommandType::SetSolverGroups32 => {
            if !store.entity_map.contains(cmd.entity_id) {
                store.entity_map.note_rejected_id();
                return;
            }
            let needs_defer = physics.pending_colliders.contains_key(&cmd.entity_id)
                || physics.pending_colliders_ex.iter().any(|p| p.ext_id == cmd.entity_id)
                || (!physics.entity_colliders.contains_key(&cmd.entity_id)
                    && !physics.collider_handles.contains_key(&cmd.entity_id)
                    && physics.pending_bodies.contains_key(&cmd.entity_id));
            if needs_defer {
                physics.pending_collider_ops.push(cmd.clone());
                return;
            }
            apply_deferred_collider_op(cmd, store, physics);
        }
        CommandType::CreateJointEx => {
            if joint_command_rejected(cmd, store, physics) {
                store.entity_map.note_rejected_id();
                return;
            }
            let joint_id = u32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
            let entity_b_ext = u32::from_le_bytes(cmd.payload[4..8].try_into().unwrap());
            let kind = cmd.payload[8];
            let param0 = f32::from_le_bytes(cmd.payload[12..16].try_into().unwrap());
            if !param0.is_finite() {
                store.entity_map.note_rejected_id();
                return;
            }
            let joint_type = match kind {
                JOINT_KIND_REVOLUTE => PendingJointType::Revolute {
                    anchor_ax: param0,
                    anchor_ay: 0.0,
                },
                JOINT_KIND_PRISMATIC => PendingJointType::Prismatic {
                    axis_x: param0.cos(),
                    axis_y: param0.sin(),
                },
                JOINT_KIND_FIXED => PendingJointType::Fixed,
                JOINT_KIND_ROPE => PendingJointType::Rope {
                    max_dist: param0.max(0.0),
                },
                JOINT_KIND_SPRING => PendingJointType::Spring {
                    rest_length: param0.max(0.0),
                },
                JOINT_KIND_DISTANCE => PendingJointType::Distance {
                    dist: param0.max(0.0),
                },
                JOINT_KIND_PIN_SLOT => PendingJointType::PinSlot {
                    axis_x: param0.cos(),
                    axis_y: param0.sin(),
                },
                _ => {
                    store.entity_map.note_rejected_id();
                    return;
                }
            };
            physics.pending_joint_overrides.remove(&joint_id);
            physics.push_pending_joint(PendingJoint {
                joint_id,
                entity_a_ext: cmd.entity_id,
                entity_b_ext,
                joint_type,
            });
        }
        CommandType::SetJointEx => {
            let joint_id = u32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
            let op = cmd.payload[4];
            let b1 = cmd.payload[5];
            let b2 = cmd.payload[6];
            let f0 = f32::from_le_bytes(cmd.payload[8..12].try_into().unwrap());
            let f1 = f32::from_le_bytes(cmd.payload[12..16].try_into().unwrap());
            if let Some(entry) = physics.joint_map.get(&joint_id) {
                let handle = entry.handle;
                if let Some(joint) = physics.impulse_joint_set.get_mut(handle, true) {
                    match op {
                        0 => {
                            joint.data.set_contacts_enabled(b1 != 0);
                        }
                        1 => {
                            if f0.is_finite() && f1.is_finite() {
                                let axis = decode_joint_axis(b1);
                                let damp = (f1.max(0.0)).sqrt() * 2.0;
                                joint.data.set_motor_position(axis, f0, f1.max(0.0), damp);
                            }
                        }
                        2 => {
                            let axis = decode_joint_axis(b1);
                            joint.data.set_motor_model(
                                axis,
                                crate::physics_ext::decode_motor_model(b2),
                            );
                        }
                        3 => {
                            if f0.is_finite() {
                                if b1 == 0 {
                                    let p = joint.data.local_anchor1();
                                    joint
                                        .data
                                        .set_local_frame1(rapier2d::math::Pose::new(p, f0));
                                } else {
                                    let p = joint.data.local_anchor2();
                                    joint
                                        .data
                                        .set_local_frame2(rapier2d::math::Pose::new(p, f0));
                                }
                            }
                        }
                        4 => {
                            if f0.is_finite() && f0 > 0.0 {
                                physics.joint_break_forces.insert(joint_id, f0);
                            } else {
                                physics.joint_break_forces.remove(&joint_id);
                            }
                        }
                        5 => {
                            if f0.is_finite() && f1.is_finite() {
                                let axis = decode_joint_axis(b1);
                                let cur_target = joint
                                    .data
                                    .motor(axis)
                                    .map(|m| m.target_pos)
                                    .unwrap_or(0.0);
                                joint.data.set_motor_position(
                                    axis,
                                    cur_target,
                                    f0.max(0.0),
                                    f1.max(0.0),
                                );
                            }
                        }
                        6 if f0.is_finite() && f1.is_finite() && f0 <= f1 => {
                            joint.data.set_limits(decode_joint_axis(b1), [f0, f1]);
                        }
                        _ => {}
                    }
                }
            } else if physics.has_pending_joint(joint_id) {
                let ov = physics.pending_joint_overrides.entry(joint_id).or_default();
                match op {
                    0 => ov.contacts_enabled = Some(b1 != 0),
                    1 => {
                        if f0.is_finite() && f1.is_finite() {
                            ov.motor_pos = Some((b1, f0, f1.max(0.0), (f1.max(0.0)).sqrt() * 2.0));
                        }
                    }
                    2 => ov.motor_model = Some((b1, b2)),
                    3 => {
                        if f0.is_finite() {
                            if b1 == 0 {
                                ov.frame1_angle = Some(f0);
                            } else {
                                ov.frame2_angle = Some(f0);
                            }
                        }
                    }
                    4 => {
                        ov.break_force = if f0.is_finite() && f0 > 0.0 {
                            Some(f0)
                        } else {
                            None
                        };
                    }
                    5 => {
                        if f0.is_finite() && f1.is_finite() {
                            let target = ov.motor_pos.map(|m| m.1).unwrap_or(0.0);
                            ov.motor_pos = Some((b1, target, f0.max(0.0), f1.max(0.0)));
                        }
                    }
                    6 if f0.is_finite() && f1.is_finite() && f0 <= f1 => {
                        ov.limits = Some((f0, f1));
                    }
                    _ => {}
                }
            } else {
                store.entity_map.note_rejected_id();
            }
        }
        CommandType::SetCharacterConfigEx => {
            let Some(entry) = physics.character_map.get_mut(&cmd.entity_id) else {
                store.entity_map.note_rejected_id();
                return;
            };
            let flags = cmd.payload[0];
            let offset = f32::from_le_bytes(cmd.payload[4..8].try_into().unwrap());
            let mass = f32::from_le_bytes(cmd.payload[8..12].try_into().unwrap());
            entry.apply_impulses_to_dynamic = (flags & 0x01) != 0;
            entry.follow_moving_platform = (flags & 0x02) != 0;
            if (flags & 0x04) != 0 && offset.is_finite() && offset >= 0.0 {
                entry.controller.offset = if (flags & 0x08) != 0 {
                    rapier2d::control::CharacterLength::Relative(offset)
                } else {
                    rapier2d::control::CharacterLength::Absolute(offset)
                };
            }
            if (flags & 0x10) != 0 && mass.is_finite() && mass > 0.0 {
                entry.mass_override = mass;
            }
        }
        _ => apply_core_command(cmd, store),
    }
}

#[cfg(feature = "physics-2d")]
fn joint_command_rejected(
    cmd: &Command,
    store: &HyperionStore,
    physics: &HyperionPhysicsWorld,
) -> bool {
    let joint_id = u32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
    let entity_b_ext = u32::from_le_bytes(cmd.payload[4..8].try_into().unwrap());
    physics.joint_map.contains_key(&joint_id)
        || physics.has_pending_joint(joint_id)
        || !store.entity_map.contains(cmd.entity_id)
        || !store.entity_map.contains(entity_b_ext)
}

#[cfg(feature = "physics-2d")]
pub fn despawn_physics_cleanup(
    ext_id: u32,
    store: &mut HyperionStore,
    physics: &mut HyperionPhysicsWorld,
) {
    let slot_opt = store.slot_of(ext_id);
    let is_controlled = slot_opt.is_some_and(|s| store.is_physics_controlled(s));
    if !is_controlled && !physics.has_pending_for(ext_id) {
        return;
    }
    physics.clear_joints_for_entity(ext_id);
    physics.character_map.remove(&ext_id);
    physics.remove_pending_move(ext_id);
    physics.remove_pending_teleport(ext_id);
    if let Some(slot) = slot_opt {
        physics_detach_body(ext_id, slot, store, physics);
    }
}

#[cfg(feature = "physics-2d")]
fn physics_detach_body(
    ext_id: u32,
    slot: usize,
    store: &mut HyperionStore,
    physics: &mut HyperionPhysicsWorld,
) -> bool {
    physics.clear_joints_for_entity(ext_id);
    let removed = remove_body_and_colliders(ext_id, physics);
    if !removed {
        // Standalone colliders have no rigid body handle: remove them explicitly.
        remove_live_collider(ext_id, physics);
    }
    physics.pending_bodies.remove(&ext_id);
    physics.pending_colliders.remove(&ext_id);
    physics.pending_colliders_ex.retain(|p| p.ext_id != ext_id);
    physics.pending_collider_ops.retain(|c| c.entity_id != ext_id);
    physics.pending_body_forces.remove(&ext_id);
    physics.pending_body_ops.retain(|c| c.entity_id != ext_id);
    physics.collider_handles.remove(&ext_id);
    if let Some(cols) = physics.entity_colliders.remove(&ext_id) {
        for ch in cols {
            physics.collider_hooks.remove(&ch);
        }
    }
    store.set_physics_controlled(slot, false);
    removed
}

/// Apply a live or deferred C6.2 body op (`ApplyForceAtPoint`, `ApplyImpulseAtPoint`, `SetAdditionalMassProperties`).
#[cfg(feature = "physics-2d")]
pub(crate) fn apply_deferred_body_op(cmd: &Command, physics: &mut HyperionPhysicsWorld) {
    let Some(&h) = physics.body_handles.get(&cmd.entity_id) else {
        return;
    };
    let Some(rb) = physics.rigid_body_set.get_mut(h) else {
        return;
    };
    let f = |o: usize| f32::from_le_bytes(cmd.payload[o..o + 4].try_into().unwrap());
    match cmd.cmd_type {
        CommandType::ApplyForceAtPoint => {
            let (vx, vy, px, py) = (f(0), f(4), f(8), f(12));
            rb.add_force_at_point(
                rapier2d::math::Vector::new(vx, vy),
                rapier2d::math::Vector::new(px, py),
                true,
            );
        }
        CommandType::ApplyImpulseAtPoint => {
            let (vx, vy, px, py) = (f(0), f(4), f(8), f(12));
            rb.apply_impulse_at_point(
                rapier2d::math::Vector::new(vx, vy),
                rapier2d::math::Vector::new(px, py),
                true,
            );
        }
        CommandType::SetAdditionalMassProperties => {
            let (mass, cx, cy, inertia) = (f(0), f(4), f(8), f(12));
            rb.set_additional_mass_properties(
                rapier2d::prelude::MassProperties::new(
                    rapier2d::math::Vector::new(cx, cy),
                    mass,
                    inertia,
                ),
                true,
            );
        }
        _ => {}
    }
}

/// Apply a live or deferred C6.2 collider op (`SetColliderMaterialEx`, `SetCollisionGroups32`, `SetSolverGroups32`).
#[cfg(feature = "physics-2d")]
pub(crate) fn apply_deferred_collider_op(
    cmd: &Command,
    _store: &mut HyperionStore,
    physics: &mut HyperionPhysicsWorld,
) {
    use rapier2d::prelude::{ActiveHooks, Group, InteractionGroups, InteractionTestMode};
    match cmd.cmd_type {
        CommandType::SetColliderMaterialEx => {
            let op = cmd.payload[0];
            let b1 = cmd.payload[1];
            let col_idx = u16::from_le_bytes([cmd.payload[2], cmd.payload[3]]);
            let f = |o: usize| f32::from_le_bytes(cmd.payload[o..o + 4].try_into().unwrap());
            let (f0, f1, f2) = (f(4), f(8), f(12));
            let handles: Vec<rapier2d::prelude::ColliderHandle> =
                if let Some(list) = physics.entity_colliders.get(&cmd.entity_id) {
                    if col_idx == u16::MAX {
                        list.clone()
                    } else {
                        list.get(col_idx as usize).copied().into_iter().collect()
                    }
                } else {
                    physics
                        .collider_handles
                        .get(&cmd.entity_id)
                        .copied()
                        .into_iter()
                        .collect()
                };
            for ch in handles {
                if let Some(col) = physics.collider_set.get_mut(ch) {
                    match op {
                        0 => {
                            if f0.is_finite() && f0 >= 0.0 {
                                col.set_friction(f0);
                                col.set_friction_combine_rule(
                                    crate::physics_ext::decode_combine_rule(b1),
                                );
                            }
                        }
                        1 => {
                            if f0.is_finite() && f0 >= 0.0 {
                                col.set_restitution(f0);
                                col.set_restitution_combine_rule(
                                    crate::physics_ext::decode_combine_rule(b1),
                                );
                            }
                        }
                        2 => {
                            if f0.is_finite() && f0 >= 0.0 {
                                col.set_density(f0);
                            }
                        }
                        3 => {
                            let is_sensor = b1 != 0;
                            col.set_sensor(is_sensor);
                            col.set_active_collision_types(collision_types_for(is_sensor));
                        }
                        4 => {
                            if f0.is_finite() && f1.is_finite() && f2.is_finite() {
                                col.set_position_wrt_parent(rapier2d::math::Pose::new(
                                    rapier2d::math::Vector::new(f0, f1),
                                    f2,
                                ));
                                physics.queries_dirty = true;
                            }
                        }
                        5 => {
                            if f0.is_finite() && f0 >= 0.0 {
                                col.set_contact_force_event_threshold(f0);
                            }
                        }
                        6 => {
                            if f0.is_finite() && f0 >= 0.0 {
                                col.set_contact_skin(f0);
                            }
                        }
                        7 => col.set_enabled(b1 != 0),
                        8 => {
                            let entry = physics.collider_hooks.entry(ch).or_default();
                            if b1 != 0 && f0.is_finite() && f1.is_finite() {
                                let len = (f0 * f0 + f1 * f1).sqrt();
                                if len > 1e-6 {
                                    entry.one_way_normal = Some([f0 / len, f1 / len]);
                                    col.set_active_hooks(
                                        col.active_hooks()
                                            | ActiveHooks::FILTER_CONTACT_PAIRS
                                            | ActiveHooks::MODIFY_SOLVER_CONTACTS,
                                    );
                                }
                            } else {
                                entry.one_way_normal = None;
                            }
                        }
                        9 => {
                            let entry = physics.collider_hooks.entry(ch).or_default();
                            if f0.is_finite() {
                                entry.conveyor_speed = f0;
                                col.set_active_hooks(
                                    col.active_hooks()
                                        | ActiveHooks::FILTER_CONTACT_PAIRS
                                        | ActiveHooks::MODIFY_SOLVER_CONTACTS,
                                );
                            }
                        }
                        10 => col.set_active_events(events_from_mask(b1)),
                        _ => {}
                    }
                }
            }
        }
        CommandType::SetCollisionGroups32 | CommandType::SetSolverGroups32 => {
            let membership = u32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
            let filter = u32::from_le_bytes(cmd.payload[4..8].try_into().unwrap());
            let groups = InteractionGroups::new(
                Group::from_bits_truncate(membership),
                Group::from_bits_truncate(filter),
                InteractionTestMode::And,
            );
            let handles: Vec<rapier2d::prelude::ColliderHandle> = physics
                .entity_colliders
                .get(&cmd.entity_id)
                .cloned()
                .unwrap_or_else(|| {
                    physics
                        .collider_handles
                        .get(&cmd.entity_id)
                        .copied()
                        .into_iter()
                        .collect()
                });
            for ch in handles {
                if let Some(col) = physics.collider_set.get_mut(ch) {
                    if cmd.cmd_type == CommandType::SetCollisionGroups32 {
                        col.set_collision_groups(groups);
                    } else {
                        col.set_solver_groups(groups);
                    }
                }
            }
        }
        _ => {}
    }
}

#[cfg(feature = "physics-2d")]
fn remove_live_collider(ext_id: u32, physics: &mut HyperionPhysicsWorld) {
    if let Some(cols) = physics.entity_colliders.remove(&ext_id) {
        for h in cols {
            physics.collider_hooks.remove(&h);
            if physics
                .collider_set
                .remove(
                    h,
                    &mut physics.island_manager,
                    &mut physics.rigid_body_set,
                    true,
                )
                .is_some()
            {
                physics.record_removed_collider(h);
            }
        }
        physics.collider_handles.remove(&ext_id);
    } else if let Some(h) = physics.collider_handles.remove(&ext_id) {
        physics.collider_hooks.remove(&h);
        if physics
            .collider_set
            .remove(
                h,
                &mut physics.island_manager,
                &mut physics.rigid_body_set,
                true,
            )
            .is_some()
        {
            physics.record_removed_collider(h);
        }
    }
}

#[cfg(feature = "physics-2d")]
fn remove_body_and_colliders(ext_id: u32, physics: &mut HyperionPhysicsWorld) -> bool {
    let Some(body_handle) = physics.untrack_body(ext_id) else {
        return false;
    };
    if let Some(rb) = physics.rigid_body_set.get(body_handle) {
        physics.removed_colliders.extend_from_slice(rb.colliders());
    }
    physics.enforce_removed_colliders_cap();
    physics.rigid_body_set.remove(
        body_handle,
        &mut physics.island_manager,
        &mut physics.collider_set,
        &mut physics.impulse_joint_set,
        &mut physics.multibody_joint_set,
        true,
    );
    true
}

#[cfg(feature = "physics-2d")]
fn apply_collider_override(cmd: &Command, physics: &mut HyperionPhysicsWorld) {
    use rapier2d::prelude::{ActiveEvents, Group, InteractionGroups, InteractionTestMode};

    let live = physics
        .collider_handles
        .get(&cmd.entity_id)
        .copied()
        .and_then(|h| physics.collider_set.get_mut(h));

    match live {
        Some(collider) => match cmd.cmd_type {
            CommandType::SetColliderSensor => {
                let is_sensor = cmd.payload[0] != 0;
                collider.set_sensor(is_sensor);
                collider.set_active_collision_types(collision_types_for(is_sensor));
            }
            CommandType::SetColliderDensity => {
                let v = f32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
                if v.is_finite() && v >= 0.0 {
                    collider.set_density(v);
                }
            }
            CommandType::SetColliderRestitution => {
                let v = f32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
                if v.is_finite() && v >= 0.0 {
                    collider.set_restitution(v);
                }
            }
            CommandType::SetColliderFriction => {
                let v = f32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
                if v.is_finite() && v >= 0.0 {
                    collider.set_friction(v);
                }
            }
            CommandType::SetCollisionGroups => {
                let g = u32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
                collider.set_collision_groups(InteractionGroups::new(
                    Group::from_bits_truncate(g & 0xFFFF),
                    Group::from_bits_truncate(g >> 16),
                    InteractionTestMode::And,
                ));
            }
            CommandType::SetColliderEvents => {
                collider.set_active_events(events_from_mask(cmd.payload[0]));
            }
            _ => {}
        },
        None => {
            if let Some(pending) = physics.pending_colliders.get_mut(&cmd.entity_id) {
                match cmd.cmd_type {
                    CommandType::SetColliderSensor => pending.is_sensor = cmd.payload[0] != 0,
                    CommandType::SetColliderDensity => {
                        let v = f32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
                        if v.is_finite() && v >= 0.0 {
                            pending.density = v;
                        }
                    }
                    CommandType::SetColliderRestitution => {
                        let v = f32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
                        if v.is_finite() && v >= 0.0 {
                            pending.restitution = v;
                        }
                    }
                    CommandType::SetColliderFriction => {
                        let v = f32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
                        if v.is_finite() && v >= 0.0 {
                            pending.friction = v;
                        }
                    }
                    CommandType::SetCollisionGroups => {
                        pending.groups = u32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
                    }
                    CommandType::SetColliderEvents => pending.active_events = cmd.payload[0],
                    _ => {}
                }
            }
        }
    }
    let _: Option<ActiveEvents> = None;
}

#[cfg(feature = "physics-2d")]
pub(crate) fn events_from_mask(mask: u8) -> rapier2d::prelude::ActiveEvents {
    use rapier2d::prelude::ActiveEvents;
    let mut events = ActiveEvents::empty();
    if mask & 0x01 != 0 {
        events |= ActiveEvents::COLLISION_EVENTS;
    }
    if mask & 0x02 != 0 {
        events |= ActiveEvents::CONTACT_FORCE_EVENTS;
    }
    events
}

#[cfg(feature = "physics-2d")]
#[inline]
fn read_f32_pair(payload: &[u8; 16]) -> Option<[f32; 2]> {
    let x = f32::from_le_bytes(payload[0..4].try_into().unwrap());
    let y = f32::from_le_bytes(payload[4..8].try_into().unwrap());
    (x.is_finite() && y.is_finite()).then_some([x, y])
}

#[cfg(feature = "physics-2d")]
fn apply_force_command_to_body(cmd: &Command, rb: &mut rapier2d::prelude::RigidBody) {
    match cmd.cmd_type {
        CommandType::ApplyForce => {
            if let Some([fx, fy]) = read_f32_pair(&cmd.payload) {
                rb.add_force(rapier2d::math::Vector::new(fx, fy), true);
            }
        }
        CommandType::ApplyImpulse => {
            if let Some([ix, iy]) = read_f32_pair(&cmd.payload) {
                rb.apply_impulse(rapier2d::math::Vector::new(ix, iy), true);
            }
        }
        CommandType::ApplyTorque => {
            if let Some(t) = read_f32(&cmd.payload) {
                rb.apply_torque_impulse(t, true);
            }
        }
        CommandType::AddTorque => {
            if let Some(t) = read_f32(&cmd.payload) {
                rb.add_torque(t, true);
            }
        }
        CommandType::ResetForces => {
            rb.reset_forces(true);
            rb.reset_torques(true);
        }
        _ => {}
    }
}

#[cfg(feature = "physics-2d")]
fn stage_pending_body_param(cmd: &Command, physics: &mut HyperionPhysicsWorld) {
    match cmd.cmd_type {
        CommandType::SetGravityScale
        | CommandType::SetLinearDamping
        | CommandType::SetAngularDamping
        | CommandType::SetCCDEnabled => {
            let Some(pending) = physics.pending_bodies.get_mut(&cmd.entity_id) else {
                return;
            };
            match cmd.cmd_type {
                CommandType::SetGravityScale => {
                    if let Some(v) = read_f32(&cmd.payload) {
                        pending.gravity_scale = v;
                    }
                }
                CommandType::SetLinearDamping => {
                    if let Some(v) = read_f32(&cmd.payload)
                        && v >= 0.0
                    {
                        pending.linear_damping = v;
                    }
                }
                CommandType::SetAngularDamping => {
                    if let Some(v) = read_f32(&cmd.payload)
                        && v >= 0.0
                    {
                        pending.angular_damping = v;
                    }
                }
                CommandType::SetCCDEnabled => pending.ccd_enabled = cmd.payload[0] != 0,
                _ => {}
            }
        }
        CommandType::ApplyForce
        | CommandType::ApplyImpulse
        | CommandType::ApplyTorque
        | CommandType::AddTorque
        | CommandType::ResetForces => {
            let has_body = physics.pending_bodies.contains_key(&cmd.entity_id)
                || physics.body_handles.contains_key(&cmd.entity_id);
            if !has_body {
                return;
            }
            let pending = physics
                .pending_body_forces
                .entry(cmd.entity_id)
                .or_default();
            match cmd.cmd_type {
                CommandType::ApplyForce => {
                    if let Some([fx, fy]) = read_f32_pair(&cmd.payload) {
                        pending.force[0] += fx;
                        pending.force[1] += fy;
                    }
                }
                CommandType::ApplyImpulse => {
                    if let Some([ix, iy]) = read_f32_pair(&cmd.payload) {
                        pending.impulse[0] += ix;
                        pending.impulse[1] += iy;
                    }
                }
                CommandType::ApplyTorque => {
                    if let Some(t) = read_f32(&cmd.payload) {
                        pending.torque_impulse += t;
                    }
                }
                CommandType::AddTorque => {
                    if let Some(t) = read_f32(&cmd.payload) {
                        pending.torque_force += t;
                    }
                }
                CommandType::ResetForces => {
                    pending.reset_forces = true;
                    pending.force = [0.0, 0.0];
                    pending.torque_force = 0.0;
                }
                _ => {}
            }
        }
        _ => {}
    }
}

#[cfg(feature = "physics-2d")]
#[cfg(test)]
mod tests {
    use super::*;
    use crate::physics::{physics_sync_post, physics_sync_pre};

    #[test]
    fn apply_force_on_live_body() {
        let mut store = HyperionStore::new();
        let mut physics = HyperionPhysicsWorld::new();
        let s = store.spawn(0, true).unwrap();
        physics.pending_bodies.insert(0, PendingRigidBody::new(0));
        physics.pending_colliders.insert(0, PendingCollider::new(0, [5.0, 0.0, 0.0, 0.0]));

        physics_sync_pre(&mut store, &mut physics, 1.0 / 60.0);

        let mut payload = [0u8; 16];
        payload[0..4].copy_from_slice(&100.0f32.to_le_bytes());
        let cmd = Command {
            cmd_type: CommandType::ApplyForce,
            entity_id: 0,
            payload,
        };
        process_commands_with_physics(&[cmd], &mut store, &mut physics);

        physics.step();
        physics_sync_post(&mut store, &physics);

        assert!(store.pos[s][0] > 0.0, "body should move from force: x={}", store.pos[s][0]);
    }

    #[test]
    fn set_gravity_scale_on_live_body() {
        let mut store = HyperionStore::new();
        let mut physics = HyperionPhysicsWorld::new();
        let s = store.spawn(0, true).unwrap();
        physics.pending_bodies.insert(0, PendingRigidBody::new(0));
        physics.pending_colliders.insert(0, PendingCollider::new(0, [5.0, 0.0, 0.0, 0.0]));
        physics_sync_pre(&mut store, &mut physics, 1.0 / 60.0);

        let cmd = Command {
            cmd_type: CommandType::SetGravityScale,
            entity_id: 0,
            payload: [0u8; 16],
        };
        process_commands_with_physics(&[cmd], &mut store, &mut physics);

        for _ in 0..10 {
            physics.step();
        }
        physics_sync_post(&mut store, &physics);
        assert!(store.pos[s][1].abs() < 0.01);
    }

    #[test]
    fn apply_impulse_and_torque_on_live_body() {
        let mut store = HyperionStore::new();
        let mut physics = HyperionPhysicsWorld::new();
        physics.gravity = rapier2d::math::Vector::new(0.0, 0.0);
        let s = store.spawn(0, true).unwrap();
        physics.pending_bodies.insert(0, PendingRigidBody::new(0));
        physics.pending_colliders.insert(0, PendingCollider::new(0, [5.0, 0.0, 0.0, 0.0]));
        physics_sync_pre(&mut store, &mut physics, 1.0 / 60.0);

        let mut imp = [0u8; 16];
        imp[4..8].copy_from_slice(&50.0f32.to_le_bytes());
        let mut trq = [0u8; 16];
        trq[0..4].copy_from_slice(&1000.0f32.to_le_bytes());
        process_commands_with_physics(
            &[
                Command { cmd_type: CommandType::ApplyImpulse, entity_id: 0, payload: imp },
                Command { cmd_type: CommandType::ApplyTorque, entity_id: 0, payload: trq },
            ],
            &mut store,
            &mut physics,
        );

        physics.step();
        physics_sync_post(&mut store, &physics);
        assert!(store.pos[s][1] > 0.0);
        assert!(store.rot[s][0].abs() > 0.0);
    }

    #[test]
    fn set_damping_and_ccd_on_live_body() {
        let mut store = HyperionStore::new();
        let mut physics = HyperionPhysicsWorld::new();
        store.spawn(0, true);
        physics.pending_bodies.insert(0, PendingRigidBody::new(0));
        physics.pending_colliders.insert(0, PendingCollider::new(0, [5.0, 0.0, 0.0, 0.0]));
        physics_sync_pre(&mut store, &mut physics, 1.0 / 60.0);

        let mut p_ld = [0u8; 16];
        p_ld[0..4].copy_from_slice(&5.0f32.to_le_bytes());
        let mut p_ad = [0u8; 16];
        p_ad[0..4].copy_from_slice(&3.0f32.to_le_bytes());
        let mut p_ccd = [0u8; 16];
        p_ccd[0] = 1;
        process_commands_with_physics(
            &[
                Command { cmd_type: CommandType::SetLinearDamping, entity_id: 0, payload: p_ld },
                Command { cmd_type: CommandType::SetAngularDamping, entity_id: 0, payload: p_ad },
                Command { cmd_type: CommandType::SetCCDEnabled, entity_id: 0, payload: p_ccd },
            ],
            &mut store,
            &mut physics,
        );

        let rb = physics.rigid_body_set.get(physics.body_handles[&0]).unwrap();
        assert!((rb.linear_damping() - 5.0).abs() < f32::EPSILON);
        assert!((rb.angular_damping() - 3.0).abs() < f32::EPSILON);
        assert!(rb.is_ccd_enabled());
    }

    #[test]
    fn skips_unknown_and_unbodied_entities() {
        let mut store = HyperionStore::new();
        let mut physics = HyperionPhysicsWorld::new();
        store.spawn(0, true);

        let mut payload = [0u8; 16];
        payload[0..4].copy_from_slice(&100.0f32.to_le_bytes());
        process_commands_with_physics(
            &[
                Command { cmd_type: CommandType::ApplyForce, entity_id: 999, payload },
                Command { cmd_type: CommandType::ApplyForce, entity_id: 0, payload },
            ],
            &mut store,
            &mut physics,
        );
    }

    fn setup_two_bodies_with_joint(joint_id: u32) -> (HyperionStore, HyperionPhysicsWorld) {
        let mut store = HyperionStore::new();
        let mut physics = HyperionPhysicsWorld::new();
        physics.gravity = rapier2d::math::Vector::new(0.0, 0.0);

        for id in [0u32, 1] {
            store.spawn(id, true);
            physics.pending_bodies.insert(id, PendingRigidBody::new(0));
            physics.pending_colliders.insert(id, PendingCollider::new(0, [5.0, 0.0, 0.0, 0.0]));
        }
        physics_sync_pre(&mut store, &mut physics, 1.0 / 60.0);
        physics.pending_joints.push(PendingJoint {
            joint_id,
            entity_a_ext: 0,
            entity_b_ext: 1,
            joint_type: PendingJointType::Revolute { anchor_ax: 0.0, anchor_ay: 0.0 },
        });
        physics_sync_pre(&mut store, &mut physics, 1.0 / 60.0);
        assert_eq!(physics.joint_map.len(), 1);
        (store, physics)
    }

    #[test]
    fn remove_joint_and_despawn_cascade() {
        let (mut store, mut physics) = setup_two_bodies_with_joint(10);
        let mut payload = [0u8; 16];
        payload[0..4].copy_from_slice(&10u32.to_le_bytes());
        process_commands_with_physics(
            &[Command { cmd_type: CommandType::RemoveJoint, entity_id: 0, payload }],
            &mut store,
            &mut physics,
        );
        assert!(physics.joint_map.is_empty());
        assert_eq!(physics.impulse_joint_set.len(), 0);
        despawn_physics_cleanup(0, &mut store, &mut physics);

        let (mut store2, mut physics2) = setup_two_bodies_with_joint(11);
        despawn_physics_cleanup(1, &mut store2, &mut physics2);
        assert!(physics2.joint_map.is_empty());
    }

    #[test]
    fn joint_mutators_and_character_controller_commands() {
        let (mut store, mut physics) = setup_two_bodies_with_joint(10);
        let mut p_motor = [0u8; 16];
        p_motor[0..4].copy_from_slice(&10u32.to_le_bytes());
        p_motor[4..8].copy_from_slice(&5.0f32.to_le_bytes());
        p_motor[8..12].copy_from_slice(&100.0f32.to_le_bytes());
        let mut p_lim = [0u8; 16];
        p_lim[0..4].copy_from_slice(&10u32.to_le_bytes());
        p_lim[4..8].copy_from_slice(&(-1.0f32).to_le_bytes());
        p_lim[8..12].copy_from_slice(&1.0f32.to_le_bytes());
        process_commands_with_physics(
            &[
                Command { cmd_type: CommandType::SetJointMotor, entity_id: 0, payload: p_motor },
                Command { cmd_type: CommandType::SetJointLimits, entity_id: 0, payload: p_lim },
                Command { cmd_type: CommandType::SetSpringParams, entity_id: 0, payload: p_lim },
                Command { cmd_type: CommandType::SetJointAnchorA, entity_id: 0, payload: p_lim },
                Command { cmd_type: CommandType::SetJointAnchorB, entity_id: 0, payload: p_lim },
            ],
            &mut store,
            &mut physics,
        );
        assert!(physics.joint_map.contains_key(&10));

        // Character controller on kinematic body
        store.spawn(7, true);
        physics.pending_bodies.insert(7, PendingRigidBody::new(2));
        physics.pending_colliders.insert(7, PendingCollider::new(0, [5.0, 0.0, 0.0, 0.0]));
        physics_sync_pre(&mut store, &mut physics, 1.0 / 60.0);

        let mut cfg = [0u8; 16];
        cfg[0] = 0x01 | 0x02 | 0x04 | 0x08 | 0x40;
        cfg[1..5].copy_from_slice(&std::f32::consts::FRAC_PI_3.to_le_bytes());
        cfg[5..9].copy_from_slice(&std::f32::consts::FRAC_PI_6.to_le_bytes());
        cfg[9..11].copy_from_slice(&800u16.to_le_bytes());
        cfg[11..13].copy_from_slice(&400u16.to_le_bytes());
        cfg[13..15].copy_from_slice(&50u16.to_le_bytes());
        let mut mv = [0u8; 16];
        mv[0..4].copy_from_slice(&10.0f32.to_le_bytes());
        mv[4..8].copy_from_slice(&(-5.0f32).to_le_bytes());
        process_commands_with_physics(
            &[
                Command { cmd_type: CommandType::CreateCharacterController, entity_id: 7, payload: [0; 16] },
                Command { cmd_type: CommandType::SetCharacterConfig, entity_id: 7, payload: cfg },
                Command { cmd_type: CommandType::MoveCharacter, entity_id: 7, payload: mv },
            ],
            &mut store,
            &mut physics,
        );
        assert!(physics.character_map.contains_key(&7));
        assert!(physics.character_map[&7].controller.autostep.is_some());
        assert_eq!(physics.pending_moves, vec![(7, 10.0, -5.0)]);
    }

    #[test]
    fn add_torque_and_reset_forces_on_live_and_pending_body() {
        let mut store = HyperionStore::new();
        let mut physics = HyperionPhysicsWorld::new();
        physics.gravity = rapier2d::math::Vector::new(0.0, 0.0);
        store.spawn(0, true);
        let mut p_force = [0u8; 16];
        p_force[0..4].copy_from_slice(&50.0f32.to_le_bytes());
        let mut p_trq = [0u8; 16];
        p_trq[0..4].copy_from_slice(&20.0f32.to_le_bytes());
        let mut p_col = [0u8; 16];
        p_col[0] = 0;
        p_col[1..5].copy_from_slice(&1.0f32.to_le_bytes());

        // Same-batch creation + force + continuous torque
        process_commands_with_physics(
            &[
                Command { cmd_type: CommandType::CreateRigidBody, entity_id: 0, payload: [0; 16] },
                Command { cmd_type: CommandType::CreateCollider, entity_id: 0, payload: p_col },
                Command { cmd_type: CommandType::ApplyForce, entity_id: 0, payload: p_force },
                Command { cmd_type: CommandType::AddTorque, entity_id: 0, payload: p_trq },
            ],
            &mut store,
            &mut physics,
        );
        assert!(physics.pending_body_forces.contains_key(&0));
        physics_sync_pre(&mut store, &mut physics, 1.0 / 60.0);
        assert!(physics.pending_body_forces.is_empty());
        physics.step();

        let h = physics.body_handles[&0];
        let v1 = physics.rigid_body_set[h].linvel().x;
        let w1 = physics.rigid_body_set[h].angvel();
        assert!(v1 > 0.0 && w1 > 0.0);

        // ResetForces on live body halts further acceleration
        process_commands_with_physics(
            &[Command { cmd_type: CommandType::ResetForces, entity_id: 0, payload: [0; 16] }],
            &mut store,
            &mut physics,
        );
        physics.step();
        let v2 = physics.rigid_body_set[h].linvel().x;
        let w2 = physics.rigid_body_set[h].angvel();
        assert!((v2 - v1).abs() < 1e-5);
        assert!((w2 - w1).abs() < 1e-5);
    }

    #[test]
    fn reset_forces_after_destroy_collider_preserves_batch_chronology() {
        let mut store = HyperionStore::new();
        let mut physics = HyperionPhysicsWorld::new();
        physics.gravity = rapier2d::math::Vector::new(0.0, 0.0);
        store.spawn(0, true);
        physics.pending_bodies.insert(0, PendingRigidBody::new(0));
        physics.pending_colliders.insert(0, PendingCollider::new(0, [5.0, 0.0, 0.0, 0.0]));
        physics_sync_pre(&mut store, &mut physics, 1.0 / 60.0);

        let mut p_col = [0u8; 16];
        p_col[0] = 0;
        p_col[1..5].copy_from_slice(&1.0f32.to_le_bytes());
        let mut p_force = [0u8; 16];
        p_force[0..4].copy_from_slice(&50.0f32.to_le_bytes());
        let mut p_trq = [0u8; 16];
        p_trq[0..4].copy_from_slice(&12.0f32.to_le_bytes());

        // Case A: [CreateCollider, ApplyForce, AddTorque, DestroyCollider, ResetForces]
        // ResetForces must clear the earlier staged force/torque even though DestroyCollider
        // cleared pending_colliders before ResetForces ran.
        process_commands_with_physics(
            &[
                Command { cmd_type: CommandType::CreateCollider, entity_id: 0, payload: p_col },
                Command { cmd_type: CommandType::ApplyForce, entity_id: 0, payload: p_force },
                Command { cmd_type: CommandType::AddTorque, entity_id: 0, payload: p_trq },
                Command { cmd_type: CommandType::DestroyCollider, entity_id: 0, payload: [0; 16] },
                Command { cmd_type: CommandType::ResetForces, entity_id: 0, payload: [0; 16] },
            ],
            &mut store,
            &mut physics,
        );
        physics_sync_pre(&mut store, &mut physics, 1.0 / 60.0);

        let h = physics.body_handles[&0];
        let rb = physics.rigid_body_set.get(h).unwrap();
        assert_eq!(rb.user_force().x, 0.0);
        assert_eq!(rb.user_force().y, 0.0);
        assert_eq!(rb.user_torque(), 0.0);

        // Case B: [CreateCollider, ResetForces, DestroyCollider, ApplyForce]
        // ApplyForce after DestroyCollider must be staged after the earlier pending reset
        // rather than applied eagerly to rb and wiped in Pass 2a.
        process_commands_with_physics(
            &[
                Command { cmd_type: CommandType::CreateCollider, entity_id: 0, payload: p_col },
                Command { cmd_type: CommandType::ResetForces, entity_id: 0, payload: [0; 16] },
                Command { cmd_type: CommandType::DestroyCollider, entity_id: 0, payload: [0; 16] },
                Command { cmd_type: CommandType::ApplyForce, entity_id: 0, payload: p_force },
            ],
            &mut store,
            &mut physics,
        );
        physics_sync_pre(&mut store, &mut physics, 1.0 / 60.0);

        let rb = physics.rigid_body_set.get(h).unwrap();
        assert!((rb.user_force().x - 50.0).abs() < 1e-5);
    }
}
