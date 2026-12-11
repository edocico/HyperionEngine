//! Routes live-body physics commands to Rapier.
//! Second pass: runs AFTER process_commands, handles commands
//! that need &mut HyperionPhysicsWorld.

#[cfg(feature = "physics-2d")]
use crate::command_processor::EntityMap;
#[cfg(feature = "physics-2d")]
use crate::physics::{collision_types_for, HyperionPhysicsWorld, PhysicsBodyHandle};
#[cfg(feature = "physics-2d")]
use crate::physics::types::{CharacterEntry, CharacterState};
#[cfg(feature = "physics-2d")]
use crate::ring_buffer::{Command, CommandType};

#[cfg(feature = "physics-2d")]
use crate::physics::types::{
    JOINT_KIND_FIXED, JOINT_KIND_PRISMATIC, JOINT_KIND_REVOLUTE, JOINT_KIND_ROPE,
    JOINT_KIND_SPRING, PendingCollider, PendingJointOverrides, PendingJointType, PendingRigidBody,
};
#[cfg(feature = "physics-2d")]
use crate::physics::PhysicsColliderHandle;

/// Default damping factor used when a velocity motor has none configured.
///
/// Rapier's velocity motors drive the joint towards `target_vel` through the
/// damping term; with damping 0 the motor is inert. Before the 2026-07 audit
/// (P1-3) the wire's `max_force` was passed into this slot, which "worked" only
/// because it happened to be a large number.
#[cfg(feature = "physics-2d")]
const DEFAULT_MOTOR_DAMPING: f32 = 1.0;

/// The free axis a joint kind drives.
///
/// `JointEntry.kind` is recorded at creation precisely so motors and limits can
/// target the right degree of freedom. Before the audit every joint got `AngX`,
/// which is a *locked* axis on prismatic/rope/spring joints — so elevators,
/// pistons and adjustable ropes silently did nothing (audit 2026-07, P1-3).
#[cfg(feature = "physics-2d")]
fn joint_primary_axis(kind: u8) -> Option<rapier2d::prelude::JointAxis> {
    use rapier2d::prelude::JointAxis;
    match kind {
        JOINT_KIND_REVOLUTE => Some(JointAxis::AngX),
        JOINT_KIND_PRISMATIC | JOINT_KIND_ROPE | JOINT_KIND_SPRING => Some(JointAxis::LinX),
        // A fixed joint has no free degree of freedom: motors and limits are
        // meaningless and used to silently corrupt its locked-axis mask.
        JOINT_KIND_FIXED => None,
        _ => None,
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
    // Keep whatever damping the joint already had; `max_force`
    // is a force cap, NOT the damping factor.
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
    // A spring lives entirely in the LinX *position* motor:
    // target_pos = rest length, stiffness, damping.
    // `set_motor_velocity` (used before the audit) hard-zeroes
    // stiffness and writes the caller's stiffness into damping,
    // turning every configured spring into a pure damper
    // (audit 2026-07, P1-4).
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
}

/// Joint property commands address a joint by the id in their payload, not the
/// entity in `entity_id`.
#[cfg(feature = "physics-2d")]
fn addresses_a_joint(cmd_type: CommandType) -> bool {
    matches!(
        cmd_type,
        CommandType::RemoveJoint
            | CommandType::SetJointMotor
            | CommandType::SetJointLimits
            | CommandType::SetSpringParams
            | CommandType::SetJointAnchorA
            | CommandType::SetJointAnchorB
    )
}

#[cfg(feature = "physics-2d")]
pub fn process_physics_commands(
    commands: &[Command],
    world: &mut hecs::World,
    entity_map: &EntityMap,
    physics: &mut HyperionPhysicsWorld,
) {
    // This pass resolves ids against the map as it stands at the END of the
    // batch. A command for X placed before the LAST SpawnEntity of X was meant
    // for an older X, which the first pass has already despawned or retired:
    // `[SetGravityScale X, Despawn X, Spawn X, CreateRigidBody X]` staged the
    // old X's gravity scale onto the new body, and a controller created for
    // the old X was registered for the new one (id reuse, 2026-09-27,
    // verify_reuse R5). Such commands are skipped. Later entries of the
    // `collect` overwrite earlier ones, so each id keeps its last spawn.
    let last_spawn: std::collections::HashMap<u32, usize> = commands
        .iter()
        .enumerate()
        .filter(|(_, c)| c.cmd_type == CommandType::SpawnEntity)
        .map(|(i, c)| (c.entity_id, i))
        .collect();

    for (i, cmd) in commands.iter().enumerate() {
        if !last_spawn.is_empty()
            && !addresses_a_joint(cmd.cmd_type)
            && last_spawn.get(&cmd.entity_id).is_some_and(|&s| i < s)
        {
            continue;
        }

        // Joint commands: use joint_map, not body handle
        match cmd.cmd_type {
            CommandType::RemoveJoint => {
                let joint_id = u32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
                if let Some(entry) = physics.joint_map.remove(&joint_id) {
                    physics.impulse_joint_set.remove(entry.handle, true);
                }
                physics.pending_joints.retain(|p| p.joint_id != joint_id);
                physics.pending_joint_overrides.remove(&joint_id);
                continue;
            }
            CommandType::SetJointMotor => {
                let joint_id = u32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
                let target_vel = f32::from_le_bytes(cmd.payload[4..8].try_into().unwrap());
                let max_force = f32::from_le_bytes(cmd.payload[8..12].try_into().unwrap());
                if !target_vel.is_finite() || !max_force.is_finite() {
                    continue;
                }
                if let Some(entry) = physics.joint_map.get(&joint_id) {
                    if let Some(joint) = physics.impulse_joint_set.get_mut(entry.handle, true) {
                        apply_joint_motor(&mut joint.data, entry.kind, target_vel, max_force);
                    }
                } else if physics.pending_joints.iter().any(|p| p.joint_id == joint_id) {
                    physics
                        .pending_joint_overrides
                        .entry(joint_id)
                        .or_default()
                        .motor = Some((target_vel, max_force));
                }
                continue;
            }
            CommandType::SetJointLimits => {
                let joint_id = u32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
                let min = f32::from_le_bytes(cmd.payload[4..8].try_into().unwrap());
                let max = f32::from_le_bytes(cmd.payload[8..12].try_into().unwrap());
                if !min.is_finite() || !max.is_finite() || min > max {
                    continue;
                }
                if let Some(entry) = physics.joint_map.get(&joint_id) {
                    if let Some(joint) = physics.impulse_joint_set.get_mut(entry.handle, true) {
                        apply_joint_limits(&mut joint.data, entry.kind, min, max);
                    }
                } else if physics.pending_joints.iter().any(|p| p.joint_id == joint_id) {
                    physics
                        .pending_joint_overrides
                        .entry(joint_id)
                        .or_default()
                        .limits = Some((min, max));
                }
                continue;
            }
            CommandType::SetSpringParams => {
                let joint_id = u32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
                let stiffness = f32::from_le_bytes(cmd.payload[4..8].try_into().unwrap());
                let damping = f32::from_le_bytes(cmd.payload[8..12].try_into().unwrap());
                if !stiffness.is_finite() || !damping.is_finite() {
                    continue;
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
                }
                continue;
            }
            CommandType::SetJointAnchorA => {
                let joint_id = u32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
                let ax = f32::from_le_bytes(cmd.payload[4..8].try_into().unwrap());
                let ay = f32::from_le_bytes(cmd.payload[8..12].try_into().unwrap());
                if !ax.is_finite() || !ay.is_finite() {
                    continue;
                }
                if let Some(entry) = physics.joint_map.get(&joint_id) {
                    if let Some(joint) = physics.impulse_joint_set.get_mut(entry.handle, true) {
                        joint.data.set_local_anchor1(rapier2d::math::Vector::new(ax, ay));
                    }
                } else if physics.pending_joints.iter().any(|p| p.joint_id == joint_id) {
                    physics
                        .pending_joint_overrides
                        .entry(joint_id)
                        .or_default()
                        .anchor_a = Some((ax, ay));
                }
                continue;
            }
            CommandType::SetJointAnchorB => {
                let joint_id = u32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
                let bx = f32::from_le_bytes(cmd.payload[4..8].try_into().unwrap());
                let by = f32::from_le_bytes(cmd.payload[8..12].try_into().unwrap());
                if !bx.is_finite() || !by.is_finite() {
                    continue;
                }
                if let Some(entry) = physics.joint_map.get(&joint_id) {
                    if let Some(joint) = physics.impulse_joint_set.get_mut(entry.handle, true) {
                        joint.data.set_local_anchor2(rapier2d::math::Vector::new(bx, by));
                    }
                } else if physics.pending_joints.iter().any(|p| p.joint_id == joint_id) {
                    physics
                        .pending_joint_overrides
                        .entry(joint_id)
                        .or_default()
                        .anchor_b = Some((bx, by));
                }
                continue;
            }
            // ── Character controller ──
            CommandType::CreateCharacterController => {
                // The entity must still exist: `process_physics_commands` runs
                // after `process_commands`, so a spawn+despawn inside one batch
                // would otherwise register a controller for a dead — and
                // immediately recycled — external id (audit 2026-07, P1-12).
                if entity_map.get(cmd.entity_id).is_none() {
                    continue;
                }
                let up = physics.default_character_up();
                let entry = physics.character_map.entry(cmd.entity_id).or_insert(CharacterEntry {
                    controller: rapier2d::control::KinematicCharacterController::default(),
                    state: CharacterState::default(),
                    up_explicit: false,
                });
                // `KinematicCharacterController::default()` uses up = +Y, which
                // with a gravity pulling toward +Y (the engine's default until
                // step 8b: (0, +980), down in pixel coordinates) points the way
                // gravity pulls: every floor normal then reads as a ceiling and
                // `grounded` was never true (audit 2026-07, P1-11). Derive it
                // from gravity instead.
                entry.controller.up = up;
                entry.up_explicit = false;
                continue;
            }
            CommandType::SetCharacterUp => {
                let ux = f32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
                let uy = f32::from_le_bytes(cmd.payload[4..8].try_into().unwrap());
                let len = (ux * ux + uy * uy).sqrt();
                if !len.is_finite() || len <= f32::EPSILON {
                    continue;
                }
                if let Some(entry) = physics.character_map.get_mut(&cmd.entity_id) {
                    entry.controller.up = rapier2d::math::Vector::new(ux / len, uy / len);
                    entry.up_explicit = true;
                }
                continue;
            }
            CommandType::DestroyCharacterController => {
                physics.character_map.remove(&cmd.entity_id);
                physics.pending_moves.retain(|(id, _, _)| *id != cmd.entity_id);
                continue;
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
                        continue;
                    }

                    entry.controller.slide = flags & 0x01 != 0;
                    entry.controller.max_slope_climb_angle = climb;
                    entry.controller.min_slope_slide_angle = slide_angle;

                    entry.controller.autostep = if flags & 0x02 != 0 {
                        use rapier2d::control::CharacterAutostep;
                        use rapier2d::control::CharacterLength;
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
                    } else { None };

                    entry.controller.snap_to_ground = if flags & 0x08 != 0 {
                        use rapier2d::control::CharacterLength;
                        Some(if flags & 0x40 != 0 {
                            CharacterLength::Relative(f32::from(snap_d) / 100.0)
                        } else {
                            CharacterLength::Absolute(f32::from(snap_d) / 100.0)
                        })
                    } else { None };
                }
                continue;
            }
            CommandType::MoveCharacter => {
                let dx = f32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
                let dy = f32::from_le_bytes(cmd.payload[4..8].try_into().unwrap());
                if !dx.is_finite() || !dy.is_finite() {
                    continue;
                }
                // Only for a live id. This pass runs after the despawns of the
                // batch have purged `pending_moves`, and a queued move outlives
                // every frame that runs no tick: `[MoveCharacter X, Despawn X]`
                // used to move whatever entity took id X next (id reuse,
                // 2026-09-27, verify_reuse R1).
                if entity_map.get(cmd.entity_id).is_none() {
                    continue;
                }
                // Accumulate instead of appending an independent entry: the
                // drain loop recomputes from `body.translation()`, which
                // `set_next_kinematic_translation` does not change, so separate
                // entries collapsed onto the last one (audit 2026-07, P1-6).
                match physics
                    .pending_moves
                    .iter_mut()
                    .find(|(id, _, _)| *id == cmd.entity_id)
                {
                    Some(slot) => {
                        slot.1 += dx;
                        slot.2 += dy;
                    }
                    None => physics.pending_moves.push((cmd.entity_id, dx, dy)),
                }
                continue;
            }
            CommandType::TeleportBody => {
                // Queued in the first pass, in call order with SetPosition and
                // the rotations, and merged with them per body
                // (`process_single_command_physics`).
                continue;
            }
            _ => {}
        }

        // Body / collider commands: need entity → handle lookup.
        let entity = match entity_map.get(cmd.entity_id) {
            Some(e) => e,
            None => continue,
        };

        // ── Collider overrides ──
        //
        // These five commands were declared, sized, routed… and dropped on the
        // floor: no handler existed anywhere in the crate, so sensors, density,
        // friction, restitution and collision layers could never be configured
        // (audit 2026-07, P1-1). `SetColliderEvents` is new and is what makes
        // collision events reachable at all (P1-2).
        if matches!(
            cmd.cmd_type,
            CommandType::SetColliderSensor
                | CommandType::SetColliderDensity
                | CommandType::SetColliderRestitution
                | CommandType::SetColliderFriction
                | CommandType::SetCollisionGroups
                | CommandType::SetColliderEvents
        ) {
            apply_collider_override(cmd, world, physics, entity);
            continue;
        }

        // ── Rigid-body parameters ──
        //
        // Applied to the live Rapier body when there is one, otherwise staged
        // onto the pending body so options issued in the same batch as
        // `CreateRigidBody` are not lost — which is exactly what the canonical
        // `.rigidBody('dynamic').gravityScale(0)` chain produces
        // (audit 2026-07, P1-7).
        let live_handle = world.get::<&PhysicsBodyHandle>(entity).ok().map(|h| h.0);
        match live_handle.and_then(|h| physics.rigid_body_set.get_mut(h)) {
            Some(rb) => match cmd.cmd_type {
                CommandType::SetGravityScale => {
                    let v = f32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
                    if v.is_finite() {
                        rb.set_gravity_scale(v, true);
                    }
                }
                CommandType::SetLinearDamping => {
                    let v = f32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
                    if v.is_finite() && v >= 0.0 {
                        rb.set_linear_damping(v);
                    }
                }
                CommandType::SetAngularDamping => {
                    let v = f32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
                    if v.is_finite() && v >= 0.0 {
                        rb.set_angular_damping(v);
                    }
                }
                CommandType::SetCCDEnabled => {
                    rb.enable_ccd(cmd.payload[0] != 0);
                }
                CommandType::ApplyForce => {
                    let fx = f32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
                    let fy = f32::from_le_bytes(cmd.payload[4..8].try_into().unwrap());
                    if fx.is_finite() && fy.is_finite() {
                        rb.add_force(rapier2d::math::Vector::new(fx, fy), true);
                    }
                }
                CommandType::ApplyImpulse => {
                    let ix = f32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
                    let iy = f32::from_le_bytes(cmd.payload[4..8].try_into().unwrap());
                    if ix.is_finite() && iy.is_finite() {
                        rb.apply_impulse(rapier2d::math::Vector::new(ix, iy), true);
                    }
                }
                CommandType::ApplyTorque => {
                    let t = f32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
                    if t.is_finite() {
                        rb.apply_torque_impulse(t, true);
                    }
                }
                _ => {}
            },
            None => stage_pending_body_param(cmd, world, entity),
        }
    }
}

/// Apply a collider override to the live Rapier collider, or stage it onto the
/// entity's `PendingCollider` when the collider has not been created yet.
#[cfg(feature = "physics-2d")]
fn apply_collider_override(
    cmd: &Command,
    world: &mut hecs::World,
    physics: &mut HyperionPhysicsWorld,
    entity: hecs::Entity,
) {
    use rapier2d::prelude::{ActiveEvents, Group, InteractionGroups, InteractionTestMode};

    let live = world
        .get::<&PhysicsColliderHandle>(entity)
        .ok()
        .map(|h| h.0)
        .and_then(|h| physics.collider_set.get_mut(h));

    match live {
        Some(collider) => match cmd.cmd_type {
            CommandType::SetColliderSensor => {
                // The types follow the sensor flag both ways: a solid again
                // gets Rapier's default back (`collision_types_for`).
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
            if let Ok(mut pending) = world.get::<&mut PendingCollider>(entity) {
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
                        pending.groups =
                            u32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
                    }
                    CommandType::SetColliderEvents => pending.active_events = cmd.payload[0],
                    _ => {}
                }
            }
        }
    }
    let _: Option<ActiveEvents> = None; // keep the import meaningful in all cfgs
}

/// Translate the wire event bitmask into Rapier's `ActiveEvents`.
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

/// Stage a rigid-body parameter onto the entity's `PendingRigidBody`.
///
/// `PendingRigidBody`'s doc has always claimed it "accumulates override commands
/// before physics_sync_pre() creates the actual Rapier body"; until the 2026-07
/// audit nothing ever wrote those fields (P1-7).
#[cfg(feature = "physics-2d")]
fn stage_pending_body_param(cmd: &Command, world: &mut hecs::World, entity: hecs::Entity) {
    let Ok(mut pending) = world.get::<&mut PendingRigidBody>(entity) else {
        return;
    };
    match cmd.cmd_type {
        CommandType::SetGravityScale => {
            let v = f32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
            if v.is_finite() {
                pending.gravity_scale = v;
            }
        }
        CommandType::SetLinearDamping => {
            let v = f32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
            if v.is_finite() && v >= 0.0 {
                pending.linear_damping = v;
            }
        }
        CommandType::SetAngularDamping => {
            let v = f32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
            if v.is_finite() && v >= 0.0 {
                pending.angular_damping = v;
            }
        }
        CommandType::SetCCDEnabled => pending.ccd_enabled = cmd.payload[0] != 0,
        // Forces and impulses need a real body with a real mass; there is
        // nothing meaningful to stage. They are applied once the body exists.
        _ => {}
    }
}

#[cfg(feature = "physics-2d")]
#[cfg(test)]
mod tests {
    use super::*;
    use crate::components::*;
    use crate::physics::*;

    #[test]
    fn apply_force_on_live_body() {
        let mut world = hecs::World::new();
        let mut entity_map = EntityMap::new();
        let mut physics = HyperionPhysicsWorld::new();

        // Spawn entity
        let entity = world.spawn((
            Transform2D::default(),
            PendingRigidBody::new(0),
            PendingCollider::new(0, [5.0, 0.0, 0.0, 0.0]), // circle r=5 for mass
            ExternalId(0),
        ));
        entity_map.insert(0, entity);

        // Create body
        physics_sync_pre(&mut world, &mut physics, &entity_map, 1.0 / 60.0);

        // Apply force via command
        let mut payload = [0u8; 16];
        payload[0..4].copy_from_slice(&100.0f32.to_le_bytes());
        payload[4..8].copy_from_slice(&0.0f32.to_le_bytes());
        let cmd = Command {
            cmd_type: CommandType::ApplyForce,
            entity_id: 0,
            payload,
        };
        process_physics_commands(&[cmd], &mut world, &entity_map, &mut physics);

        // Step + sync back
        physics.step();
        physics_sync_post(&mut world, &physics);

        let t = world.get::<&Transform2D>(entity).unwrap();
        assert!(t.x > 0.0, "body should have moved from applied force: x={}", t.x);
    }

    #[test]
    fn set_gravity_scale_on_live_body() {
        let mut world = hecs::World::new();
        let mut entity_map = EntityMap::new();
        let mut physics = HyperionPhysicsWorld::new();

        let entity = world.spawn((
            Transform2D::default(),
            PendingRigidBody::new(0),
            PendingCollider::new(0, [5.0, 0.0, 0.0, 0.0]), // circle r=5 for mass
            ExternalId(0),
        ));
        entity_map.insert(0, entity);
        physics_sync_pre(&mut world, &mut physics, &entity_map, 1.0 / 60.0);

        // Set gravity scale to 0
        let mut payload = [0u8; 16];
        payload[0..4].copy_from_slice(&0.0f32.to_le_bytes());
        let cmd = Command {
            cmd_type: CommandType::SetGravityScale,
            entity_id: 0,
            payload,
        };
        process_physics_commands(&[cmd], &mut world, &entity_map, &mut physics);

        // Step -- body should NOT fall
        for _ in 0..10 {
            physics.step();
        }
        physics_sync_post(&mut world, &physics);

        let t = world.get::<&Transform2D>(entity).unwrap();
        assert!((t.y - 0.0).abs() < 0.01, "body with 0 gravity should not fall: y={}", t.y);
    }

    #[test]
    fn apply_impulse_on_live_body() {
        let mut world = hecs::World::new();
        let mut entity_map = EntityMap::new();
        let mut physics = HyperionPhysicsWorld::new();
        // Zero gravity so impulse effect is isolated
        physics.gravity = rapier2d::math::Vector::new(0.0, 0.0);

        let entity = world.spawn((
            Transform2D::default(),
            PendingRigidBody::new(0),
            PendingCollider::new(0, [5.0, 0.0, 0.0, 0.0]),
            ExternalId(0),
        ));
        entity_map.insert(0, entity);
        physics_sync_pre(&mut world, &mut physics, &entity_map, 1.0 / 60.0);

        let mut payload = [0u8; 16];
        payload[0..4].copy_from_slice(&0.0f32.to_le_bytes());
        payload[4..8].copy_from_slice(&50.0f32.to_le_bytes());
        let cmd = Command {
            cmd_type: CommandType::ApplyImpulse,
            entity_id: 0,
            payload,
        };
        process_physics_commands(&[cmd], &mut world, &entity_map, &mut physics);

        physics.step();
        physics_sync_post(&mut world, &physics);

        let t = world.get::<&Transform2D>(entity).unwrap();
        assert!(t.y > 0.0, "body should have moved from impulse: y={}", t.y);
    }

    #[test]
    fn apply_torque_on_live_body() {
        let mut world = hecs::World::new();
        let mut entity_map = EntityMap::new();
        let mut physics = HyperionPhysicsWorld::new();
        physics.gravity = rapier2d::math::Vector::new(0.0, 0.0);

        let entity = world.spawn((
            Transform2D::default(),
            PendingRigidBody::new(0),
            PendingCollider::new(0, [5.0, 0.0, 0.0, 0.0]),
            ExternalId(0),
        ));
        entity_map.insert(0, entity);
        physics_sync_pre(&mut world, &mut physics, &entity_map, 1.0 / 60.0);

        let mut payload = [0u8; 16];
        payload[0..4].copy_from_slice(&1000.0f32.to_le_bytes());
        let cmd = Command {
            cmd_type: CommandType::ApplyTorque,
            entity_id: 0,
            payload,
        };
        process_physics_commands(&[cmd], &mut world, &entity_map, &mut physics);

        physics.step();
        physics_sync_post(&mut world, &physics);

        let t = world.get::<&Transform2D>(entity).unwrap();
        assert!(t.rot.abs() > 0.0, "body should have rotated from torque: rot={}", t.rot);
    }

    #[test]
    fn set_linear_damping_on_live_body() {
        let mut world = hecs::World::new();
        let mut entity_map = EntityMap::new();
        let mut physics = HyperionPhysicsWorld::new();

        let entity = world.spawn((
            Transform2D::default(),
            PendingRigidBody::new(0),
            PendingCollider::new(0, [5.0, 0.0, 0.0, 0.0]),
            ExternalId(0),
        ));
        entity_map.insert(0, entity);
        physics_sync_pre(&mut world, &mut physics, &entity_map, 1.0 / 60.0);

        let mut payload = [0u8; 16];
        payload[0..4].copy_from_slice(&5.0f32.to_le_bytes());
        let cmd = Command {
            cmd_type: CommandType::SetLinearDamping,
            entity_id: 0,
            payload,
        };
        process_physics_commands(&[cmd], &mut world, &entity_map, &mut physics);

        let handle = world.get::<&PhysicsBodyHandle>(entity).unwrap();
        let rb = physics.rigid_body_set.get(handle.0).unwrap();
        assert!((rb.linear_damping() - 5.0).abs() < f32::EPSILON);
    }

    #[test]
    fn set_angular_damping_on_live_body() {
        let mut world = hecs::World::new();
        let mut entity_map = EntityMap::new();
        let mut physics = HyperionPhysicsWorld::new();

        let entity = world.spawn((
            Transform2D::default(),
            PendingRigidBody::new(0),
            PendingCollider::new(0, [5.0, 0.0, 0.0, 0.0]),
            ExternalId(0),
        ));
        entity_map.insert(0, entity);
        physics_sync_pre(&mut world, &mut physics, &entity_map, 1.0 / 60.0);

        let mut payload = [0u8; 16];
        payload[0..4].copy_from_slice(&3.0f32.to_le_bytes());
        let cmd = Command {
            cmd_type: CommandType::SetAngularDamping,
            entity_id: 0,
            payload,
        };
        process_physics_commands(&[cmd], &mut world, &entity_map, &mut physics);

        let handle = world.get::<&PhysicsBodyHandle>(entity).unwrap();
        let rb = physics.rigid_body_set.get(handle.0).unwrap();
        assert!((rb.angular_damping() - 3.0).abs() < f32::EPSILON);
    }

    #[test]
    fn set_ccd_enabled_on_live_body() {
        let mut world = hecs::World::new();
        let mut entity_map = EntityMap::new();
        let mut physics = HyperionPhysicsWorld::new();

        let entity = world.spawn((
            Transform2D::default(),
            PendingRigidBody::new(0),
            PendingCollider::new(0, [5.0, 0.0, 0.0, 0.0]),
            ExternalId(0),
        ));
        entity_map.insert(0, entity);
        physics_sync_pre(&mut world, &mut physics, &entity_map, 1.0 / 60.0);

        let mut payload = [0u8; 16];
        payload[0] = 1;
        let cmd = Command {
            cmd_type: CommandType::SetCCDEnabled,
            entity_id: 0,
            payload,
        };
        process_physics_commands(&[cmd], &mut world, &entity_map, &mut physics);

        let handle = world.get::<&PhysicsBodyHandle>(entity).unwrap();
        let rb = physics.rigid_body_set.get(handle.0).unwrap();
        assert!(rb.is_ccd_enabled());
    }

    #[test]
    fn skips_unknown_entity() {
        let mut world = hecs::World::new();
        let entity_map = EntityMap::new();
        let mut physics = HyperionPhysicsWorld::new();

        let mut payload = [0u8; 16];
        payload[0..4].copy_from_slice(&100.0f32.to_le_bytes());
        let cmd = Command {
            cmd_type: CommandType::ApplyForce,
            entity_id: 999,
            payload,
        };
        // Should not panic
        process_physics_commands(&[cmd], &mut world, &entity_map, &mut physics);
    }

    #[test]
    fn skips_entity_without_physics_body() {
        let mut world = hecs::World::new();
        let mut entity_map = EntityMap::new();
        let mut physics = HyperionPhysicsWorld::new();

        // Entity with no PhysicsBodyHandle
        let entity = world.spawn((Transform2D::default(), ExternalId(0)));
        entity_map.insert(0, entity);

        let mut payload = [0u8; 16];
        payload[0..4].copy_from_slice(&100.0f32.to_le_bytes());
        let cmd = Command {
            cmd_type: CommandType::ApplyForce,
            entity_id: 0,
            payload,
        };
        // Should not panic
        process_physics_commands(&[cmd], &mut world, &entity_map, &mut physics);
    }

    #[test]
    fn ignores_non_physics_commands() {
        let mut world = hecs::World::new();
        let mut entity_map = EntityMap::new();
        let mut physics = HyperionPhysicsWorld::new();

        let entity = world.spawn((
            Transform2D::default(),
            PendingRigidBody::new(0),
            PendingCollider::new(0, [5.0, 0.0, 0.0, 0.0]),
            ExternalId(0),
        ));
        entity_map.insert(0, entity);
        physics_sync_pre(&mut world, &mut physics, &entity_map, 1.0 / 60.0);

        let cmd = Command {
            cmd_type: CommandType::SetPosition,
            entity_id: 0,
            payload: [0u8; 16],
        };
        // Should not panic or alter physics state
        process_physics_commands(&[cmd], &mut world, &entity_map, &mut physics);
    }

    // -- Helper: two bodies with a joint -----------------------------------

    fn setup_two_bodies_with_joint(joint_id: u32) -> (hecs::World, EntityMap, HyperionPhysicsWorld) {
        let mut world = hecs::World::new();
        let mut entity_map = EntityMap::new();
        let mut physics = HyperionPhysicsWorld::new();
        physics.gravity = rapier2d::math::Vector::new(0.0, 0.0);

        let _ea = world.spawn((
            Transform2D::default(),
            PendingRigidBody::new(0),
            PendingCollider::new(0, [5.0, 0.0, 0.0, 0.0]),
            ExternalId(0),
        ));
        entity_map.insert(0, _ea);

        let _eb = world.spawn((
            Transform2D::default(),
            PendingRigidBody::new(0),
            PendingCollider::new(0, [5.0, 0.0, 0.0, 0.0]),
            ExternalId(1),
        ));
        entity_map.insert(1, _eb);

        // Create bodies + colliders
        physics_sync_pre(&mut world, &mut physics, &entity_map, 1.0 / 60.0);

        // Add a revolute joint
        physics.pending_joints.push(PendingJoint {
            joint_id,
            entity_a_ext: 0,
            entity_b_ext: 1,
            joint_type: PendingJointType::Revolute { anchor_ax: 0.0, anchor_ay: 0.0 },
        });
        physics_sync_pre(&mut world, &mut physics, &entity_map, 1.0 / 60.0);
        assert_eq!(physics.joint_map.len(), 1);

        (world, entity_map, physics)
    }

    // -- Task 6 tests: RemoveJoint + despawn cascade ----------------------

    #[test]
    fn remove_joint_explicit() {
        let (mut world, entity_map, mut physics) = setup_two_bodies_with_joint(10);

        let mut payload = [0u8; 16];
        payload[0..4].copy_from_slice(&10u32.to_le_bytes());
        let cmd = Command {
            cmd_type: CommandType::RemoveJoint,
            entity_id: 0, // entity_id unused for RemoveJoint
            payload,
        };
        process_physics_commands(&[cmd], &mut world, &entity_map, &mut physics);

        assert!(physics.joint_map.is_empty(), "joint_map should be empty after RemoveJoint");
        assert_eq!(physics.impulse_joint_set.len(), 0, "Rapier joint should be removed");
    }

    #[test]
    fn despawn_cascade_removes_joint_entries() {
        let (world, _entity_map, mut physics) = setup_two_bodies_with_joint(10);

        // Despawn entity_a (ext_id=0)
        let ea = _entity_map.get(0).unwrap();
        crate::command_processor::despawn_physics_cleanup(&world, ea, &mut physics);

        assert!(physics.joint_map.is_empty(), "joint_map should be empty after despawning entity_a");
    }

    #[test]
    fn despawn_entity_b_removes_joint_entries() {
        let (world, _entity_map, mut physics) = setup_two_bodies_with_joint(10);

        // Despawn entity_b (ext_id=1)
        let eb = _entity_map.get(1).unwrap();
        crate::command_processor::despawn_physics_cleanup(&world, eb, &mut physics);

        assert!(physics.joint_map.is_empty(), "joint_map should be empty after despawning entity_b");
    }

    #[test]
    fn remove_then_despawn_no_panic() {
        let (mut world, entity_map, mut physics) = setup_two_bodies_with_joint(10);

        // Remove joint first
        let mut payload = [0u8; 16];
        payload[0..4].copy_from_slice(&10u32.to_le_bytes());
        let cmd = Command {
            cmd_type: CommandType::RemoveJoint,
            entity_id: 0,
            payload,
        };
        process_physics_commands(&[cmd], &mut world, &entity_map, &mut physics);

        // Then despawn entity — should not panic
        let ea = entity_map.get(0).unwrap();
        crate::command_processor::despawn_physics_cleanup(&world, ea, &mut physics);
    }

    #[test]
    fn multi_joint_single_entity() {
        let mut world = hecs::World::new();
        let mut entity_map = EntityMap::new();
        let mut physics = HyperionPhysicsWorld::new();
        physics.gravity = rapier2d::math::Vector::new(0.0, 0.0);

        // 3 entities
        for i in 0..3u32 {
            let e = world.spawn((
                Transform2D::default(),
                PendingRigidBody::new(0),
                PendingCollider::new(0, [5.0, 0.0, 0.0, 0.0]),
                ExternalId(i),
            ));
            entity_map.insert(i, e);
        }
        physics_sync_pre(&mut world, &mut physics, &entity_map, 1.0 / 60.0);

        // Joint 1: A(0) <-> B(1)
        physics.pending_joints.push(PendingJoint {
            joint_id: 1,
            entity_a_ext: 0,
            entity_b_ext: 1,
            joint_type: PendingJointType::Revolute { anchor_ax: 0.0, anchor_ay: 0.0 },
        });
        // Joint 2: A(0) <-> C(2)
        physics.pending_joints.push(PendingJoint {
            joint_id: 2,
            entity_a_ext: 0,
            entity_b_ext: 2,
            joint_type: PendingJointType::Revolute { anchor_ax: 1.0, anchor_ay: 0.0 },
        });
        physics_sync_pre(&mut world, &mut physics, &entity_map, 1.0 / 60.0);
        assert_eq!(physics.joint_map.len(), 2);

        // Remove joint 1 only
        let mut payload = [0u8; 16];
        payload[0..4].copy_from_slice(&1u32.to_le_bytes());
        let cmd = Command {
            cmd_type: CommandType::RemoveJoint,
            entity_id: 0,
            payload,
        };
        process_physics_commands(&[cmd], &mut world, &entity_map, &mut physics);

        assert_eq!(physics.joint_map.len(), 1, "one joint should remain");
        assert!(physics.joint_map.contains_key(&2), "joint 2 should still exist");
        assert!(!physics.joint_map.contains_key(&1), "joint 1 should be removed");
    }

    // -- Task 7 tests: Set joint commands ---------------------------------

    #[test]
    fn set_joint_motor() {
        let (mut world, entity_map, mut physics) = setup_two_bodies_with_joint(10);

        let mut payload = [0u8; 16];
        payload[0..4].copy_from_slice(&10u32.to_le_bytes());
        payload[4..8].copy_from_slice(&5.0f32.to_le_bytes());  // target_vel
        payload[8..12].copy_from_slice(&100.0f32.to_le_bytes()); // max_force
        let cmd = Command {
            cmd_type: CommandType::SetJointMotor,
            entity_id: 0,
            payload,
        };
        process_physics_commands(&[cmd], &mut world, &entity_map, &mut physics);

        // Joint should still exist and have been modified (no panic)
        assert!(physics.joint_map.contains_key(&10));
    }

    #[test]
    fn set_joint_limits() {
        let (mut world, entity_map, mut physics) = setup_two_bodies_with_joint(10);

        let mut payload = [0u8; 16];
        payload[0..4].copy_from_slice(&10u32.to_le_bytes());
        payload[4..8].copy_from_slice(&(-1.0f32).to_le_bytes()); // min
        payload[8..12].copy_from_slice(&1.0f32.to_le_bytes());   // max
        let cmd = Command {
            cmd_type: CommandType::SetJointLimits,
            entity_id: 0,
            payload,
        };
        process_physics_commands(&[cmd], &mut world, &entity_map, &mut physics);

        assert!(physics.joint_map.contains_key(&10));
    }

    #[test]
    fn set_spring_params() {
        let (mut world, entity_map, mut physics) = setup_two_bodies_with_joint(10);

        let mut payload = [0u8; 16];
        payload[0..4].copy_from_slice(&10u32.to_le_bytes());
        payload[4..8].copy_from_slice(&200.0f32.to_le_bytes()); // stiffness
        payload[8..12].copy_from_slice(&10.0f32.to_le_bytes()); // damping
        let cmd = Command {
            cmd_type: CommandType::SetSpringParams,
            entity_id: 0,
            payload,
        };
        process_physics_commands(&[cmd], &mut world, &entity_map, &mut physics);

        assert!(physics.joint_map.contains_key(&10));
    }

    #[test]
    fn set_joint_anchor_a() {
        let (mut world, entity_map, mut physics) = setup_two_bodies_with_joint(10);

        let mut payload = [0u8; 16];
        payload[0..4].copy_from_slice(&10u32.to_le_bytes());
        payload[4..8].copy_from_slice(&2.0f32.to_le_bytes()); // ax
        payload[8..12].copy_from_slice(&3.0f32.to_le_bytes()); // ay
        let cmd = Command {
            cmd_type: CommandType::SetJointAnchorA,
            entity_id: 0,
            payload,
        };
        process_physics_commands(&[cmd], &mut world, &entity_map, &mut physics);

        assert!(physics.joint_map.contains_key(&10));
    }

    #[test]
    fn set_joint_anchor_b() {
        let (mut world, entity_map, mut physics) = setup_two_bodies_with_joint(10);

        let mut payload = [0u8; 16];
        payload[0..4].copy_from_slice(&10u32.to_le_bytes());
        payload[4..8].copy_from_slice(&4.0f32.to_le_bytes()); // bx
        payload[8..12].copy_from_slice(&5.0f32.to_le_bytes()); // by
        let cmd = Command {
            cmd_type: CommandType::SetJointAnchorB,
            entity_id: 0,
            payload,
        };
        process_physics_commands(&[cmd], &mut world, &entity_map, &mut physics);

        assert!(physics.joint_map.contains_key(&10));
    }

    #[test]
    fn set_commands_on_missing_joint_no_panic() {
        let mut world = hecs::World::new();
        let entity_map = EntityMap::new();
        let mut physics = HyperionPhysicsWorld::new();

        let mut payload = [0u8; 16];
        payload[0..4].copy_from_slice(&999u32.to_le_bytes());
        payload[4..8].copy_from_slice(&1.0f32.to_le_bytes());
        payload[8..12].copy_from_slice(&2.0f32.to_le_bytes());

        // All joint set commands should silently skip missing joints
        for cmd_type in [
            CommandType::SetJointMotor,
            CommandType::SetJointLimits,
            CommandType::SetSpringParams,
            CommandType::SetJointAnchorA,
            CommandType::SetJointAnchorB,
            CommandType::RemoveJoint,
        ] {
            let cmd = Command {
                cmd_type,
                entity_id: 0,
                payload,
            };
            process_physics_commands(&[cmd], &mut world, &entity_map, &mut physics);
        }
    }

    // -- Helper: single kinematic entity ---------------------------------

    fn setup_kinematic_entity() -> (hecs::World, EntityMap, HyperionPhysicsWorld) {
        let mut world = hecs::World::new();
        let mut entity_map = EntityMap::new();
        let mut physics = HyperionPhysicsWorld::new();
        physics.gravity = rapier2d::math::Vector::new(0.0, 0.0);

        let entity = world.spawn((
            Transform2D::default(),
            PendingRigidBody::new(2), // 2 = kinematic
            PendingCollider::new(0, [5.0, 0.0, 0.0, 0.0]), // circle r=5
            ExternalId(0),
        ));
        entity_map.insert(0, entity);

        physics_sync_pre(&mut world, &mut physics, &entity_map, 1.0 / 60.0);

        (world, entity_map, physics)
    }

    // -- Task 4 tests: character controller commands ----------------------

    #[test]
    fn create_character_controller_inserts_entry() {
        let (mut world, entity_map, mut physics) = setup_kinematic_entity();
        let cmd = Command {
            cmd_type: CommandType::CreateCharacterController,
            entity_id: 0,
            payload: [0; 16],
        };
        process_physics_commands(&[cmd], &mut world, &entity_map, &mut physics);
        assert!(physics.character_map.contains_key(&0));
    }

    #[test]
    fn set_character_config_updates_kcc_fields() {
        let (mut world, entity_map, mut physics) = setup_kinematic_entity();
        let create = Command {
            cmd_type: CommandType::CreateCharacterController,
            entity_id: 0,
            payload: [0; 16],
        };
        process_physics_commands(&[create], &mut world, &entity_map, &mut physics);

        let mut payload = [0u8; 16];
        payload[0] = 0x01 | 0x02 | 0x04 | 0x08 | 0x40; // slide + autostep + dyn + snap + snap_rel
        payload[1..5].copy_from_slice(&(std::f32::consts::FRAC_PI_3).to_le_bytes());
        payload[5..9].copy_from_slice(&(std::f32::consts::FRAC_PI_6).to_le_bytes());
        payload[9..11].copy_from_slice(&800u16.to_le_bytes());
        payload[11..13].copy_from_slice(&400u16.to_le_bytes());
        payload[13..15].copy_from_slice(&50u16.to_le_bytes());

        let config_cmd = Command {
            cmd_type: CommandType::SetCharacterConfig,
            entity_id: 0,
            payload,
        };
        process_physics_commands(&[config_cmd], &mut world, &entity_map, &mut physics);

        let entry = physics.character_map.get(&0).unwrap();
        assert!(entry.controller.slide);
        assert!((entry.controller.max_slope_climb_angle - std::f32::consts::FRAC_PI_3).abs() < 1e-5);
        assert!((entry.controller.min_slope_slide_angle - std::f32::consts::FRAC_PI_6).abs() < 1e-5);
        assert!(entry.controller.autostep.is_some());
        assert!(entry.controller.snap_to_ground.is_some());
    }

    #[test]
    fn move_character_pushes_pending_move() {
        let (mut world, entity_map, mut physics) = setup_kinematic_entity();
        let mut payload = [0u8; 16];
        payload[0..4].copy_from_slice(&10.0f32.to_le_bytes());
        payload[4..8].copy_from_slice(&(-5.0f32).to_le_bytes());
        let cmd = Command {
            cmd_type: CommandType::MoveCharacter,
            entity_id: 0,
            payload,
        };
        process_physics_commands(&[cmd], &mut world, &entity_map, &mut physics);
        assert_eq!(physics.pending_moves.len(), 1);
        assert_eq!(physics.pending_moves[0], (0, 10.0, -5.0));
    }
}
