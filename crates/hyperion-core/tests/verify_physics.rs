//! Regression tests for the physics defects found in the 2026-07 audit.
//!
//! Each test pins behaviour that was previously broken in a way no existing
//! test could catch. The comment on each names the defect it guards.
#![cfg(feature = "physics-2d")]

use hyperion_core::engine::{Engine, FIXED_DT};
use hyperion_core::physics::{
    HyperionCollisionEvent, PhysicsConfig,
    QUERY_EXCLUDE_SENSORS, QUERY_USE_EXCLUDE, QUERY_USE_GROUPS,
};
use hyperion_core::rapier2d;
use hyperion_core::ring_buffer::{Command, CommandType};

fn cmd(t: CommandType, id: u32, payload: [u8; 16]) -> Command {
    Command { cmd_type: t, entity_id: id, payload }
}
fn spawn2d(id: u32) -> Command {
    let mut p = [0u8; 16];
    p[0] = 1;
    cmd(CommandType::SpawnEntity, id, p)
}
fn body(id: u32, kind: u8) -> Command {
    let mut p = [0u8; 16];
    p[0] = kind;
    cmd(CommandType::CreateRigidBody, id, p)
}
fn collider(id: u32, shape: u8, a: f32, b: f32) -> Command {
    let mut p = [0u8; 16];
    p[0] = shape;
    p[1..5].copy_from_slice(&a.to_le_bytes());
    p[5..9].copy_from_slice(&b.to_le_bytes());
    cmd(CommandType::CreateCollider, id, p)
}
fn f2(t: CommandType, id: u32, a: f32, b: f32) -> Command {
    let mut p = [0u8; 16];
    p[0..4].copy_from_slice(&a.to_le_bytes());
    p[4..8].copy_from_slice(&b.to_le_bytes());
    cmd(t, id, p)
}
fn f1(t: CommandType, id: u32, a: f32) -> Command {
    let mut p = [0u8; 16];
    p[0..4].copy_from_slice(&a.to_le_bytes());
    cmd(t, id, p)
}
fn setpos(id: u32, x: f32, y: f32) -> Command {
    f2(CommandType::SetPosition, id, x, y)
}
fn events(id: u32, mask: u8) -> Command {
    let mut p = [0u8; 16];
    p[0] = mask;
    cmd(CommandType::SetColliderEvents, id, p)
}
fn col_of(e: &Engine, id: u32) -> &rapier2d::prelude::Collider {
    let h = e.physics.collider_handles[&id];
    &e.physics.collider_set[h]
}
fn pos_of(e: &Engine, id: u32) -> (f32, f32) {
    let slot = e.store.slot_of(id).unwrap();
    let p = e.store.pos(slot);
    (p[0], p[1])
}

// P1-1 — the five collider-override commands had no handler anywhere.
#[test]
fn p1_collider_overrides_apply_to_a_live_collider() {
    let mut e = Engine::new();
    e.process_commands(&[spawn2d(0), body(0, 0), collider(0, 0, 10.0, 0.0)]);
    e.update(1.0 / 60.0);

    let mut sensor = [0u8; 16];
    sensor[0] = 1;
    let mut groups = [0u8; 16];
    groups[0..4].copy_from_slice(&0x0004_0002u32.to_le_bytes()); // membership 2, filter 4
    e.process_commands(&[
        cmd(CommandType::SetColliderSensor, 0, sensor),
        f1(CommandType::SetColliderFriction, 0, 0.95),
        f1(CommandType::SetColliderRestitution, 0, 0.9),
        f1(CommandType::SetColliderDensity, 0, 7.0),
        cmd(CommandType::SetCollisionGroups, 0, groups),
    ]);
    e.update(1.0 / 60.0);

    let c = col_of(&e, 0);
    println!("P1 sensor={} friction={} restitution={} density={}",
        c.is_sensor(), c.friction(), c.restitution(), c.density());
    assert!(c.is_sensor());
    assert_eq!(c.friction(), 0.95);
    assert_eq!(c.restitution(), 0.9);
    assert_eq!(c.density(), 7.0);
    assert_eq!(c.collision_groups().memberships.bits(), 0x0002);
    assert_eq!(c.collision_groups().filter.bits(), 0x0004);
}

// P1-7 / P1-1 — overrides issued in the SAME batch as the create commands used
// to be dropped, because the Rapier objects don't exist until update().
#[test]
fn p1b_collider_and_body_overrides_survive_the_creation_batch() {
    let mut e = Engine::new();
    let mut sensor = [0u8; 16];
    sensor[0] = 1;
    e.process_commands(&[
        spawn2d(0),
        body(0, 0),
        collider(0, 0, 10.0, 0.0),
        f1(CommandType::SetGravityScale, 0, 0.0),
        f1(CommandType::SetLinearDamping, 0, 3.0),
        f1(CommandType::SetColliderFriction, 0, 0.25),
        cmd(CommandType::SetColliderSensor, 0, sensor),
    ]);
    e.update(1.0);

    let h = e.physics.body_handles[&0];
    let rb = &e.physics.rigid_body_set[h];
    let (_, y) = pos_of(&e, 0);
    println!("P1b gravity_scale={} linear_damping={} friction={} sensor={} y_after_1s={}",
        rb.gravity_scale(), rb.linear_damping(), col_of(&e, 0).friction(),
        col_of(&e, 0).is_sensor(), y);
    assert_eq!(rb.gravity_scale(), 0.0, "gravityScale in the creation batch must apply");
    assert_eq!(rb.linear_damping(), 3.0);
    assert_eq!(col_of(&e, 0).friction(), 0.25);
    assert!(col_of(&e, 0).is_sensor());
    assert!(y.abs() < 0.001, "with gravityScale 0 the body must not fall, y={y}");
}

// P1-2 — `active_events` was unreachable: no command wrote it, so no collision
// event could ever be emitted.
#[test]
fn p2_collision_events_fire_once_enabled() {
    let mut e = Engine::new();
    e.process_commands(&[
        spawn2d(0), setpos(0, 0.0, 0.0), body(0, 0), collider(0, 0, 20.0, 0.0), events(0, 0x01),
        spawn2d(1), setpos(1, 5.0, 0.0), body(1, 0), collider(1, 0, 20.0, 0.0), events(1, 0x01),
    ]);
    let mut seen = 0;
    for _ in 0..6 {
        e.update(1.0 / 60.0);
        seen += e.physics.frame_collision_events.len();
    }
    println!("P2 active_events={:?} collision events seen={}",
        col_of(&e, 0).active_events(), seen);
    assert!(col_of(&e, 0).active_events().contains(
        rapier2d::prelude::ActiveEvents::COLLISION_EVENTS));
    assert!(seen > 0, "two overlapping bodies with events enabled must report a collision");
    let ev = &e.physics.frame_collision_events;
    if let Some(first) = ev.first() {
        assert!(first.entity_a <= 1 && first.entity_b <= 1, "events carry external ids");
    }
}

#[test]
fn p2b_events_stay_off_by_default() {
    let mut e = Engine::new();
    e.process_commands(&[
        spawn2d(0), setpos(0, 0.0, 0.0), body(0, 0), collider(0, 0, 20.0, 0.0),
        spawn2d(1), setpos(1, 5.0, 0.0), body(1, 0), collider(1, 0, 20.0, 0.0),
    ]);
    for _ in 0..6 { e.update(1.0 / 60.0); }
    assert!(col_of(&e, 0).active_events().is_empty(),
        "events are opt-in: not every collider should pay for event reporting");
}

// P1-3 — motors and limits always targeted AngX, a locked axis on prismatic,
// rope and spring joints.
#[test]
fn p3_joint_motor_targets_the_free_axis() {
    use rapier2d::prelude::JointAxis;
    let mut e = Engine::new();
    e.process_commands(&[
        spawn2d(0), setpos(0, 0.0, 0.0), body(0, 1), collider(0, 0, 5.0, 0.0),
        spawn2d(1), setpos(1, 30.0, 0.0), body(1, 0), collider(1, 0, 5.0, 0.0),
    ]);
    let mut jp = [0u8; 16];
    jp[0..4].copy_from_slice(&3u32.to_le_bytes());
    jp[4..8].copy_from_slice(&1u32.to_le_bytes());
    jp[8..12].copy_from_slice(&1.0f32.to_le_bytes());
    jp[12..16].copy_from_slice(&0.0f32.to_le_bytes());
    e.process_commands(&[cmd(CommandType::CreatePrismaticJoint, 0, jp)]);
    e.update(1.0 / 60.0);

    let mut mp = [0u8; 16];
    mp[0..4].copy_from_slice(&3u32.to_le_bytes());
    mp[4..8].copy_from_slice(&2.5f32.to_le_bytes());
    mp[8..12].copy_from_slice(&777.0f32.to_le_bytes());
    e.process_commands(&[cmd(CommandType::SetJointMotor, 0, mp)]);
    e.update(1.0 / 60.0);

    let entry = e.physics.joint_map.get(&3).unwrap();
    let j = e.physics.impulse_joint_set.get(entry.handle).unwrap();
    let linx = j.data.motor(JointAxis::LinX).copied().expect("LinX motor must exist");
    println!("P3 LinX target_vel={} max_force={} | AngX={:?}",
        linx.target_vel, linx.max_force, j.data.motor(JointAxis::AngX));
    assert_eq!(linx.target_vel, 2.5, "the prismatic joint's free axis must be driven");
    assert_eq!(linx.max_force, 777.0, "max_force must land in max_force, not damping");
    assert!(j.data.motor(JointAxis::AngX).is_none(),
        "the locked angular axis must not be touched");
}

#[test]
fn p3b_revolute_motor_still_uses_the_angular_axis() {
    use rapier2d::prelude::JointAxis;
    let mut e = Engine::new();
    e.process_commands(&[
        spawn2d(0), setpos(0, 0.0, 0.0), body(0, 1), collider(0, 0, 5.0, 0.0),
        spawn2d(1), setpos(1, 30.0, 0.0), body(1, 0), collider(1, 0, 5.0, 0.0),
    ]);
    let mut jp = [0u8; 16];
    jp[0..4].copy_from_slice(&4u32.to_le_bytes());
    jp[4..8].copy_from_slice(&1u32.to_le_bytes());
    e.process_commands(&[cmd(CommandType::CreateRevoluteJoint, 0, jp)]);
    e.update(1.0 / 60.0);
    let mut mp = [0u8; 16];
    mp[0..4].copy_from_slice(&4u32.to_le_bytes());
    mp[4..8].copy_from_slice(&1.5f32.to_le_bytes());
    mp[8..12].copy_from_slice(&99.0f32.to_le_bytes());
    e.process_commands(&[cmd(CommandType::SetJointMotor, 0, mp)]);
    e.update(1.0 / 60.0);
    let entry = e.physics.joint_map.get(&4).unwrap();
    let j = e.physics.impulse_joint_set.get(entry.handle).unwrap();
    let angx = j.data.motor(JointAxis::AngX).copied().unwrap();
    println!("P3b revolute AngX target_vel={} max_force={}", angx.target_vel, angx.max_force);
    assert_eq!(angx.target_vel, 1.5);
    assert_eq!(angx.max_force, 99.0);
}

// P1-4 — SetSpringParams hard-zeroed the stiffness and wrote the caller's
// stiffness into the damping slot, turning every spring into a pure damper.
#[test]
fn p4_set_spring_params_configures_the_spring() {
    use rapier2d::prelude::JointAxis;
    let mut e = Engine::new();
    e.process_commands(&[
        spawn2d(0), setpos(0, 0.0, 0.0), body(0, 1), collider(0, 0, 5.0, 0.0),
        spawn2d(1), setpos(1, 40.0, 0.0), body(1, 0), collider(1, 0, 5.0, 0.0),
    ]);
    let mut jp = [0u8; 16];
    jp[0..4].copy_from_slice(&9u32.to_le_bytes());
    jp[4..8].copy_from_slice(&1u32.to_le_bytes());
    jp[8..12].copy_from_slice(&40.0f32.to_le_bytes());
    e.process_commands(&[cmd(CommandType::CreateSpringJoint, 0, jp)]);
    e.update(1.0 / 60.0);

    let mut sp = [0u8; 16];
    sp[0..4].copy_from_slice(&9u32.to_le_bytes());
    sp[4..8].copy_from_slice(&500.0f32.to_le_bytes());
    sp[8..12].copy_from_slice(&12.0f32.to_le_bytes());
    e.process_commands(&[cmd(CommandType::SetSpringParams, 0, sp)]);
    e.update(1.0 / 60.0);

    let en = e.physics.joint_map.get(&9).unwrap();
    let j = e.physics.impulse_joint_set.get(en.handle).unwrap();
    let m = j.data.motor(JointAxis::LinX).copied().unwrap();
    println!("P4 stiffness={} damping={} rest_length={} | LinY={:?}",
        m.stiffness, m.damping, m.target_pos, j.data.motor(JointAxis::LinY));
    assert_eq!(m.stiffness, 500.0, "stiffness must be the stiffness");
    assert_eq!(m.damping, 12.0, "damping must be the damping");
    assert_eq!(m.target_pos, 40.0, "the rest length must be preserved");
    assert!(j.data.motor(JointAxis::LinY).is_none(),
        "no spurious motor on the coupled axis");
}

// P1-5 — a second CreateRigidBody inserted a second Rapier body and orphaned
// the first, which then survived even the entity's despawn.
#[test]
fn p5_recreating_a_body_replaces_it() {
    let mut e = Engine::new();
    e.process_commands(&[spawn2d(0), body(0, 0), collider(0, 0, 10.0, 0.0)]);
    e.update(1.0 / 60.0);
    let n1 = e.physics.body_count();
    e.process_commands(&[body(0, 1), collider(0, 0, 10.0, 0.0)]); // switch to fixed
    e.update(1.0 / 60.0);
    let n2 = e.physics.body_count();
    e.process_commands(&[cmd(CommandType::DespawnEntity, 0, [0u8; 16])]);
    e.update(1.0 / 60.0);
    println!("P5 body_count {} -> {} -> {}, colliders left = {}",
        n1, n2, e.physics.body_count(), e.physics.collider_set.len());
    assert_eq!((n1, n2), (1, 1), "the body must be replaced, not duplicated");
    assert_eq!(e.physics.body_count(), 0);
    assert_eq!(e.physics.collider_set.len(), 0, "no ghost collider may survive");
}

#[test]
fn p5b_recreating_a_collider_replaces_it() {
    let mut e = Engine::new();
    e.process_commands(&[spawn2d(0), body(0, 0), collider(0, 0, 10.0, 0.0)]);
    e.update(1.0 / 60.0);
    e.process_commands(&[collider(0, 0, 40.0, 0.0)]);
    e.update(1.0 / 60.0);
    println!("P5b collider_set.len={} radius={}",
        e.physics.collider_set.len(),
        col_of(&e, 0).shape().as_ball().unwrap().radius);
    assert_eq!(e.physics.collider_set.len(), 1);
    assert_eq!(col_of(&e, 0).shape().as_ball().unwrap().radius, 40.0);
}

// P1-12 — the character controller registration is keyed by external id and
// leaked when the entity died before its body existed.
#[test]
fn p6_character_controller_does_not_leak_on_same_batch_despawn() {
    let mut e = Engine::new();
    e.process_commands(&[
        spawn2d(7), body(7, 2), collider(7, 0, 5.0, 0.0),
        cmd(CommandType::CreateCharacterController, 7, [0u8; 16]),
        cmd(CommandType::DespawnEntity, 7, [0u8; 16]),
    ]);
    e.update(1.0 / 60.0);
    println!("P6 character_map still has ext 7 = {}", e.physics.character_map.contains_key(&7));
    assert!(!e.physics.character_map.contains_key(&7),
        "a recycled external id must not inherit a dead controller");
}

#[test]
fn p6b_destroy_rigid_body_keeps_the_character_controller() {
    let mut e = Engine::new();
    e.process_commands(&[
        spawn2d(0), body(0, 2), collider(0, 0, 5.0, 0.0),
        cmd(CommandType::CreateCharacterController, 0, [0u8; 16]),
    ]);
    e.update(1.0 / 60.0);
    assert!(e.physics.character_map.contains_key(&0));
    // The canonical "swap body type" sequence must not deregister the controller.
    e.process_commands(&[cmd(CommandType::DestroyRigidBody, 0, [0u8; 16]), body(0, 2)]);
    e.update(1.0 / 60.0);
    println!("P6b controller survives DestroyRigidBody = {}",
        e.physics.character_map.contains_key(&0));
    assert!(e.physics.character_map.contains_key(&0));

    // …but an explicit teardown does remove it.
    e.process_commands(&[cmd(CommandType::DestroyCharacterController, 0, [0u8; 16])]);
    e.update(1.0 / 60.0);
    assert!(!e.physics.character_map.contains_key(&0));
}

// P1-6 — MoveCharacter was silently scaled by the tick:frame ratio and fully
// cancelled on any frame that ran more than one fixed tick.
#[test]
fn p7_move_character_preserves_displacement_at_high_refresh() {
    let mut e = Engine::new();
    e.physics.gravity = rapier2d::math::Vector::new(0.0, 0.0);
    e.process_commands(&[
        spawn2d(0), body(0, 2), collider(0, 0, 5.0, 0.0),
        cmd(CommandType::CreateCharacterController, 0, [0u8; 16]),
    ]);
    e.update(1.0 / 60.0);
    for _ in 0..144 {
        e.process_commands(&[f2(CommandType::MoveCharacter, 0, 1.0, 0.0)]);
        e.update(1.0 / 144.0);
    }
    let (x, _) = pos_of(&e, 0);
    println!("P7 x after 144 x MoveCharacter(+1) at 144Hz = {x} (expected ~144)");
    assert!(x > 140.0, "displacement must not be scaled by the tick/frame ratio, got {x}");
}

#[test]
fn p7b_move_character_survives_a_multi_tick_frame() {
    let mut e = Engine::new();
    e.physics.gravity = rapier2d::math::Vector::new(0.0, 0.0);
    e.process_commands(&[
        spawn2d(0), body(0, 2), collider(0, 0, 5.0, 0.0),
        cmd(CommandType::CreateCharacterController, 0, [0u8; 16]),
    ]);
    e.update(1.0 / 60.0);
    e.process_commands(&[f2(CommandType::MoveCharacter, 0, 50.0, 0.0)]);
    e.update(2.0 / 60.0); // one 30 fps frame -> 2 fixed ticks
    let (x, _) = pos_of(&e, 0);
    println!("P7b x after a 30fps frame with MoveCharacter(+50) = {x}");
    assert!((x - 50.0).abs() < 0.1, "a 30 fps frame must not cancel the move, got {x}");
}

#[test]
fn p7c_two_moves_in_one_frame_compose() {
    let mut e = Engine::new();
    e.physics.gravity = rapier2d::math::Vector::new(0.0, 0.0);
    e.process_commands(&[
        spawn2d(0), body(0, 2), collider(0, 0, 5.0, 0.0),
        cmd(CommandType::CreateCharacterController, 0, [0u8; 16]),
    ]);
    e.update(1.0 / 60.0);
    e.process_commands(&[
        f2(CommandType::MoveCharacter, 0, 10.0, 0.0),
        f2(CommandType::MoveCharacter, 0, 20.0, 0.0),
    ]);
    e.update(1.0 / 60.0);
    let (x, _) = pos_of(&e, 0);
    println!("P7c x after MoveCharacter(+10) then (+20) in one frame = {x}");
    assert!((x - 30.0).abs() < 0.1, "moves in one frame must compose, got {x}");
}

// P1-13 — degenerate collider dimensions were handed straight to Rapier.
#[test]
fn p10_degenerate_collider_dimensions_are_rejected() {
    let mut e = Engine::new();
    e.process_commands(&[spawn2d(0), body(0, 0), collider(0, 0, -5.0, 0.0)]);
    e.process_commands(&[spawn2d(1), body(1, 0), collider(1, 0, f32::NAN, 0.0)]);
    e.process_commands(&[spawn2d(2), body(2, 0), collider(2, 0, 0.0, 0.0)]);
    e.process_commands(&[spawn2d(3), body(3, 0), collider(3, 0, 10.0, 0.0)]);
    e.update(1.0 / 60.0);
    e.update(1.0 / 60.0);
    println!("P10 colliders created = {} (only the valid one)", e.physics.collider_set.len());
    assert_eq!(e.physics.collider_set.len(), 1, "only the valid collider may exist");
    for id in 0..3u32 {
        let slot = e.store.slot_of(id).unwrap();
        let p = e.store.pos(slot);
        let (x, y) = (p[0], p[1]);
        assert!(x.is_finite() && y.is_finite(), "no NaN may reach the store transform");
        assert!(!e.physics.pending_colliders.contains_key(&id),
            "a rejected PendingCollider must not stay attached");
    }
}

// P1-9 — there was no way to reposition a body Rapier owns.
#[test]
fn p11_setposition_repositions_a_dynamic_body() {
    let mut e = Engine::new();
    e.physics.gravity = rapier2d::math::Vector::new(0.0, 0.0);
    e.process_commands(&[spawn2d(0), body(0, 0), collider(0, 0, 10.0, 0.0)]);
    e.update(1.0 / 60.0);
    e.process_commands(&[setpos(0, 500.0, 500.0)]);
    e.update(1.0 / 60.0);
    e.update(1.0 / 60.0);
    let after = pos_of(&e, 0);
    println!("P11 dynamic body after SetPosition(500,500) + 2 frames = {after:?}");
    assert!((after.0 - 500.0).abs() < 0.5 && (after.1 - 500.0).abs() < 0.5,
        "SetPosition must move the Rapier body, got {after:?}");
}

#[test]
fn p11b_teleport_body_clears_velocity() {
    let mut e = pixel_world();
    e.process_commands(&[spawn2d(0), body(0, 0), collider(0, 0, 10.0, 0.0)]);
    for _ in 0..10 { e.update(1.0 / 60.0); }
    let h = e.physics.body_handles[&0];
    let falling = e.physics.rigid_body_set[h].linvel().y;
    assert!(falling > 1.0, "the body should be falling before the teleport");

    let mut p = [0u8; 16];
    p[0..4].copy_from_slice(&10.0f32.to_le_bytes());
    p[4..8].copy_from_slice(&20.0f32.to_le_bytes());
    p[8..12].copy_from_slice(&0.0f32.to_le_bytes());
    p[12] = 0x01; // zero velocity
    e.process_commands(&[cmd(CommandType::TeleportBody, 0, p)]);
    e.update(1.0 / 60.0);
    let h = e.physics.body_handles[&0];
    let v = e.physics.rigid_body_set[h].linvel().y;
    let (x, y) = pos_of(&e, 0);
    println!("P11b after TeleportBody: pos=({x},{y}) linvel.y={v} (was {falling})");
    assert!((x - 10.0).abs() < 0.5);
    assert!(v.abs() < falling, "velocity must have been cleared, got {v}");
}

// 2026-09-26 — `EntityHandle.rotation(angle)` (SetRotation2D) did nothing on
// a body from `engine.spawn()`: that entity is 3D, the base handler ignored the
// angle, and the reposition read no rotation off a 3D pose, so Rapier kept its
// own. The angle now comes from the command.
fn spawn3d(id: u32) -> Command {
    cmd(CommandType::SpawnEntity, id, [0u8; 16])
}

#[test]
fn p18_rotation_angle_rotates_a_3d_body_and_keeps_its_momentum() {
    let mut e = pixel_world();
    e.process_commands(&[spawn3d(0), body(0, 0), collider(0, 0, 10.0, 0.0)]);
    for _ in 0..10 { e.update(1.0 / 60.0); }
    let h = e.physics.body_handles[&0];
    let falling = e.physics.rigid_body_set[h].linvel().y;
    assert!(falling > 1.0, "the body should be falling before the rotation");

    e.process_commands(&[f1(CommandType::SetRotation2D, 0, 1.0)]);
    e.update(1.0 / 60.0);
    let body = &e.physics.rigid_body_set[h];
    println!("P18 after rotation(1.0): angle={} linvel.y={} (was {falling})", body.rotation().angle(), body.linvel().y);
    assert!((body.rotation().angle() - 1.0).abs() < 1e-3, "Rapier must take the angle");
    assert!(body.linvel().y >= falling, "a rotation is a reposition, not a respawn: momentum stays");
    let slot = e.store.slot_of(0).unwrap();
    let rot = glam::Quat::from_array(e.store.rot(slot));
    assert!(rot.abs_diff_eq(glam::Quat::from_rotation_z(body.rotation().angle()), 1e-5));
}

#[test]
fn p18b_setposition_on_a_3d_body_still_keeps_its_rotation() {
    // The angle comes from SetRotation2D only: a SetPosition teleport must not
    // start carrying a rotation read back from the ECS quaternion.
    let mut e = Engine::new();
    e.process_commands(&[spawn3d(0), body(0, 0), collider(0, 0, 10.0, 0.0)]);
    e.update(1.0 / 60.0);
    e.process_commands(&[setpos(0, 50.0, 60.0)]);
    let t = e.physics.pending_teleports.iter().find(|t| t.ext_id == 0).expect("a queued reposition");
    assert_eq!(t.rot, None);
    e.process_commands(&[f1(CommandType::SetRotation2D, 0, 0.25)]);
    let t = e.physics.pending_teleports.iter().find(|t| t.ext_id == 0).unwrap();
    assert_eq!(t.rot, Some(0.25));
}

// Review of 33b9dfe (2026-09-26): the paths a rotation can still be lost on.
fn f4(t: CommandType, id: u32, v: [f32; 4]) -> Command {
    let mut p = [0u8; 16];
    for (i, x) in v.iter().enumerate() {
        p[i * 4..i * 4 + 4].copy_from_slice(&x.to_le_bytes());
    }
    cmd(t, id, p)
}
fn angle_of(e: &Engine, id: u32) -> f32 {
    let h = e.physics.body_handles[&id];
    e.physics.rigid_body_set[h].rotation().angle()
}
fn ecs_rot(e: &Engine, id: u32) -> glam::Quat {
    let slot = e.store.slot_of(id).unwrap();
    let r = e.store.rot(slot);
    if e.store.is_2d(slot) {
        glam::Quat::from_rotation_z(r[0])
    } else {
        glam::Quat::from_array(r)
    }
}

#[test]
fn p18c_rotation_then_position_in_one_batch_keeps_the_angle() {
    // `h.rotation(a).position(x, y, z)`: the SetPosition reposition replaced
    // the rotation's, and a 3D pose carries no angle.
    let mut e = Engine::new();
    e.process_commands(&[spawn3d(0), body(0, 0), collider(0, 0, 10.0, 0.0)]);
    e.update(1.0 / 60.0);
    e.process_commands(&[f1(CommandType::SetRotation2D, 0, 1.0), setpos(0, 50.0, 60.0)]);
    e.update(1.0 / 60.0);
    assert!((angle_of(&e, 0) - 1.0).abs() < 1e-3, "got {}", angle_of(&e, 0));
    assert!(ecs_rot(&e, 0).abs_diff_eq(glam::Quat::from_rotation_z(1.0), 1e-3));
}

#[test]
fn p18d_a_kinematic_body_driven_every_frame_neither_loses_nor_flickers_its_angle() {
    // At 144 Hz most frames run no tick: the ECS showed the angle on those and
    // the old one on the others, while the collider never turned.
    let mut e = Engine::new();
    e.process_commands(&[spawn3d(0), body(0, 2), collider(0, 0, 10.0, 0.0)]);
    e.update(1.0 / 60.0);
    for i in 0..12 {
        e.process_commands(&[f1(CommandType::SetRotation2D, 0, 1.0), setpos(0, 50.0 + i as f32, 60.0)]);
        e.update(1.0 / 144.0);
        assert!(ecs_rot(&e, 0).abs_diff_eq(glam::Quat::from_rotation_z(1.0), 1e-3), "frame {i}: {:?}", ecs_rot(&e, 0));
    }
    assert!((angle_of(&e, 0) - 1.0).abs() < 1e-3, "got {}", angle_of(&e, 0));
}

#[test]
fn p18e_a_rotation_in_the_creation_batch_reaches_rapier() {
    // A tilted ramp: the body used to be built from the translation alone.
    for (kind, spawn) in [(1u8, spawn3d as fn(u32) -> Command), (0, spawn3d), (1, spawn2d)] {
        let mut e = Engine::new();
        e.process_commands(&[spawn(0), setpos(0, 0.0, 100.0), f1(CommandType::SetRotation2D, 0, 0.4),
            body(0, kind), collider(0, 0, 10.0, 0.0)]);
        e.update(1.0 / 60.0);
        assert!((angle_of(&e, 0) - 0.4).abs() < 1e-3, "kind {kind}: got {}", angle_of(&e, 0));
    }
}

#[test]
fn p18f_a_non_finite_angle_cancels_nothing() {
    let mut e = Engine::new();
    e.process_commands(&[spawn3d(0), body(0, 1), collider(0, 0, 10.0, 0.0)]);
    e.update(1.0 / 60.0);
    e.process_commands(&[f1(CommandType::SetRotation2D, 0, 1.0), f1(CommandType::SetRotation2D, 0, f32::NAN)]);
    e.update(1.0 / 60.0);
    assert!((angle_of(&e, 0) - 1.0).abs() < 1e-3, "got {}", angle_of(&e, 0));
}

#[test]
fn p18g_the_quaternion_form_rotates_a_sleeping_body_too() {
    // The quaternion form was not sent to Rapier: on a sleeping body nothing
    // wrote it back either, so the sprite turned and the collider did not.
    let mut e = Engine::new();
    e.physics.gravity = rapier2d::math::Vector::new(0.0, 0.0);
    e.process_commands(&[spawn3d(0), body(0, 0), collider(0, 0, 10.0, 0.0)]);
    for _ in 0..600 { e.update(1.0 / 60.0); }
    let h = e.physics.body_handles[&0];
    assert!(e.physics.rigid_body_set[h].is_sleeping(), "the scenario needs a sleeping body");
    let q = glam::Quat::from_rotation_z(0.8);
    e.process_commands(&[f4(CommandType::SetRotation, 0, [q.x, q.y, q.z, q.w])]);
    for _ in 0..3 { e.update(1.0 / 60.0); }
    assert!((angle_of(&e, 0) - 0.8).abs() < 1e-3, "got {}", angle_of(&e, 0));
    assert!(ecs_rot(&e, 0).abs_diff_eq(q, 1e-3));
}

#[test]
fn p18h_a_rotation_alone_sticks_on_a_kinematic_body() {
    let mut e = Engine::new();
    e.process_commands(&[spawn3d(0), body(0, 2), collider(0, 0, 10.0, 0.0)]);
    e.update(1.0 / 60.0);
    e.process_commands(&[f1(CommandType::SetRotation2D, 0, 1.0)]);
    for _ in 0..3 { e.update(1.0 / 60.0); }
    assert!((angle_of(&e, 0) - 1.0).abs() < 1e-3, "got {}", angle_of(&e, 0));
}

#[test]
fn p18i_kinematic_teleport_rotation_applies_and_mirrors_3d_rot() {
    let mut e = Engine::new();
    e.process_commands(&[spawn3d(0), body(0, 2), collider(0, 0, 10.0, 0.0)]);
    e.update(1.0 / 60.0);
    e.process_commands(&[teleport(0, 12.0, -4.0, 0.9)]);
    e.update(1.0 / 60.0);
    assert!((angle_of(&e, 0) - 0.9).abs() < 1e-4, "Rapier kinematic angle mismatch: {}", angle_of(&e, 0));
    assert!(ecs_rot(&e, 0).abs_diff_eq(glam::Quat::from_rotation_z(0.9), 1e-4));
}

#[test]
fn p18j_kinematic_initial_rotation_survives_before_rigid_body() {
    let mut e = Engine::new();
    e.process_commands(&[
        spawn2d(0),
        f1(CommandType::SetRotation2D, 0, 1.25),
        body(0, 2),
        collider(0, 0, 10.0, 0.0),
    ]);
    e.update(1.0 / 60.0);
    assert!((angle_of(&e, 0) - 1.25).abs() < 1e-4, "Kinematic rotation mismatch: {}", angle_of(&e, 0));
}

// Review 2026-09-26: TeleportBody was applied in a second pass, after every
// SetPosition/rotation of the batch, so `teleport(t).position(p)` ended at t.
// It now joins the same ordered, merged reposition: the last call wins, a
// teleport's zeroed velocity survives a later nudge.
fn teleport(id: u32, x: f32, y: f32, rot: f32) -> Command {
    let mut p = [0u8; 16];
    p[0..4].copy_from_slice(&x.to_le_bytes());
    p[4..8].copy_from_slice(&y.to_le_bytes());
    p[8..12].copy_from_slice(&rot.to_le_bytes());
    p[12] = 0x01; // zero velocity
    cmd(CommandType::TeleportBody, id, p)
}
fn body_state(e: &Engine, id: u32) -> (f32, f32, f32, f32) {
    let h = e.physics.body_handles[&id];
    let b = &e.physics.rigid_body_set[h];
    (b.translation().x, b.translation().y, b.rotation().angle(), b.linvel().length())
}

#[test]
fn p19_a_position_after_a_teleport_wins_and_keeps_the_zeroed_velocity() {
    let mut e = pixel_world();
    e.process_commands(&[spawn2d(0), body(0, 0), collider(0, 0, 10.0, 0.0)]);
    for _ in 0..10 { e.update(1.0 / 60.0); }
    assert!(body_state(&e, 0).3 > 20.0,
        "premise: the body falls faster than the bound below, which a velocity not zeroed would break");
    e.process_commands(&[teleport(0, 0.0, 0.0, 0.0), setpos(0, 100.0, 50.0)]);
    e.update(1.0 / 60.0);
    let (x, y, _, v) = body_state(&e, 0);
    assert!((x - 100.0).abs() < 0.5 && (y - 50.0).abs() < 0.5, "got ({x}, {y})");
    assert!(v < 20.0, "the teleport's zeroed velocity must survive the nudge, got {v}");
    let (tx, ty) = pos_of(&e, 0);
    assert!((tx - 100.0).abs() < 0.5 && (ty - 50.0).abs() < 0.5);
}

#[test]
fn p19b_a_rotation_after_a_teleport_wins_and_keeps_its_position() {
    let mut e = Engine::new();
    e.physics.gravity = rapier2d::math::Vector::new(0.0, 0.0);
    e.process_commands(&[spawn3d(0), body(0, 0), collider(0, 0, 10.0, 0.0)]);
    e.update(1.0 / 60.0);
    e.process_commands(&[teleport(0, 5.0, 5.0, 0.0), f1(CommandType::SetRotation2D, 0, 1.2)]);
    e.update(1.0 / 60.0);
    let (x, y, a, _) = body_state(&e, 0);
    assert!((x - 5.0).abs() < 1e-3 && (y - 5.0).abs() < 1e-3, "got ({x}, {y})");
    assert!((a - 1.2).abs() < 1e-3, "got {a}");
}

#[test]
fn p19c_the_same_holds_in_the_creation_batch() {
    let mut e = Engine::new();
    e.physics.gravity = rapier2d::math::Vector::new(0.0, 0.0);
    e.process_commands(&[spawn2d(0), body(0, 0), collider(0, 0, 10.0, 0.0),
        teleport(0, 0.0, 0.0, 0.0), setpos(0, 100.0, 50.0)]);
    e.update(1.0 / 60.0);
    let (x, y, _, _) = body_state(&e, 0);
    assert!((x - 100.0).abs() < 0.5 && (y - 50.0).abs() < 0.5, "got ({x}, {y})");
}

#[test]
fn p19d_a_teleport_after_a_position_wins() {
    let mut e = Engine::new();
    e.physics.gravity = rapier2d::math::Vector::new(0.0, 0.0);
    e.process_commands(&[spawn2d(0), body(0, 0), collider(0, 0, 10.0, 0.0)]);
    e.update(1.0 / 60.0);
    e.process_commands(&[setpos(0, 100.0, 50.0), teleport(0, 0.0, 0.0, 0.3)]);
    e.update(1.0 / 60.0);
    let (x, y, a, _) = body_state(&e, 0);
    assert!(x.abs() < 0.5 && y.abs() < 0.5, "got ({x}, {y})");
    assert!((a - 0.3).abs() < 1e-3, "got {a}");
}

// P1-10 — reusing a joint id dropped the only handle to the previous joint.
#[test]
fn p12_joint_id_reuse_is_rejected() {
    let mut e = Engine::new();
    for i in 0..4u32 {
        e.process_commands(&[spawn2d(i), setpos(i, i as f32 * 30.0, 0.0), body(i, 0),
            collider(i, 0, 5.0, 0.0)]);
    }
    e.update(1.0 / 60.0);
    let mk = |a: u32, b: u32| {
        let mut p = [0u8; 16];
        p[0..4].copy_from_slice(&5u32.to_le_bytes());
        p[4..8].copy_from_slice(&b.to_le_bytes());
        cmd(CommandType::CreateFixedJoint, a, p)
    };
    e.process_commands(&[mk(0, 1)]);
    e.update(1.0 / 60.0);
    e.process_commands(&[mk(2, 3)]);
    e.update(1.0 / 60.0);
    println!("P12 joint_map.len={} impulse_joint_set.len={}",
        e.physics.joint_map.len(), e.physics.impulse_joint_set.len());
    assert_eq!(e.physics.joint_map.len(), 1);
    assert_eq!(e.physics.impulse_joint_set.len(), 1,
        "a duplicate joint id must be rejected, not leaked");

    // Removing the id frees it for reuse.
    let mut rp = [0u8; 16];
    rp[0..4].copy_from_slice(&5u32.to_le_bytes());
    e.process_commands(&[cmd(CommandType::RemoveJoint, 0, rp)]);
    e.process_commands(&[mk(2, 3)]);
    e.update(1.0 / 60.0);
    assert_eq!(e.physics.impulse_joint_set.len(), 1);
}

// P1-11 — the KCC's `up` was hardcoded to +Y, the same direction as the
// engine's documented default gravity, so `grounded` was never true.
#[test]
fn p13_character_up_follows_gravity() {
    // The pixel world, where gravity pulls toward +Y: Rapier's hardcoded up
    // (+Y) is wrong only there, so only there can this test see it come back.
    let mut e = pixel_world();
    assert_eq!(e.physics.gravity.y, 980.0, "premise: gravity is +Y = down in pixel space");
    e.process_commands(&[
        spawn2d(1), setpos(1, 0.0, 50.0), body(1, 1), collider(1, 1, 1000.0, 20.0),
        spawn2d(0), setpos(0, 0.0, 0.0), body(0, 2), collider(0, 0, 10.0, 0.0),
        cmd(CommandType::CreateCharacterController, 0, [0u8; 16]),
    ]);
    e.update(1.0 / 60.0);
    for _ in 0..10 {
        e.process_commands(&[f2(CommandType::MoveCharacter, 0, 0.0, 20.0)]);
        e.update(1.0 / 60.0);
    }
    let st = &e.physics.character_map.get(&0).unwrap().state;
    let (_, y) = pos_of(&e, 0);
    println!("P13 char y={y} grounded={}", st.grounded);
    assert!(st.grounded, "standing on the floor must report grounded");
}

#[test]
fn p13b_explicit_character_up_overrides_gravity() {
    let mut e = Engine::new();
    e.process_commands(&[
        spawn2d(0), body(0, 2), collider(0, 0, 5.0, 0.0),
        cmd(CommandType::CreateCharacterController, 0, [0u8; 16]),
        f2(CommandType::SetCharacterUp, 0, 1.0, 0.0),
    ]);
    e.update(1.0 / 60.0);
    let up = e.physics.character_map.get(&0).unwrap().controller.up;
    println!("P13c explicit up = ({}, {})", up.x, up.y);
    assert_eq!((up.x, up.y), (1.0, 0.0));
}

// The capsule takes (halfHeight, radius) — matching the TS overload
// `collider('capsule', { halfHeight, radius })`. The box takes full extents.
// Not a defect, but the asymmetry is easy to get wrong, so pin it.
#[test]
fn p9_shape_param_conventions() {
    use rapier2d::prelude::ShapeType;
    let mut e = Engine::new();
    e.process_commands(&[spawn2d(0), body(0, 0), collider(0, 1, 40.0, 60.0)]);
    e.process_commands(&[spawn2d(1), body(1, 0), collider(1, 2, 40.0, 5.0)]);
    e.update(1.0 / 60.0);
    let cub = col_of(&e, 0).shape().as_cuboid().unwrap().half_extents;
    let cap = col_of(&e, 1).shape().as_capsule().unwrap();
    println!("P9 box(40,60) -> half_extents {cub:?}; capsule(halfHeight 40, r 5) -> \
        half_height {} radius {}", (cap.segment.b.y - cap.segment.a.y).abs() / 2.0, cap.radius);
    assert_eq!(col_of(&e, 1).shape().shape_type(), ShapeType::Capsule);
    assert_eq!(cub, [20.0, 30.0].into(), "box params are FULL width/height");
    assert_eq!((cap.segment.b.y - cap.segment.a.y).abs() / 2.0, 40.0,
        "capsule param 0 is the HALF height");
    assert_eq!(cap.radius, 5.0);
}

// P1-14b — sensors are trigger volumes and must not physically block the
// character controller.
#[test]
fn p14_sensors_do_not_block_the_character() {
    let mut e = Engine::new();
    e.physics.gravity = rapier2d::math::Vector::new(0.0, 0.0);
    let mut sensor = [0u8; 16];
    sensor[0] = 1;
    e.process_commands(&[
        spawn2d(1), setpos(1, 50.0, 0.0), body(1, 1), collider(1, 1, 10.0, 200.0),
        cmd(CommandType::SetColliderSensor, 1, sensor),
        spawn2d(0), setpos(0, 0.0, 0.0), body(0, 2), collider(0, 0, 5.0, 0.0),
        cmd(CommandType::CreateCharacterController, 0, [0u8; 16]),
    ]);
    e.update(1.0 / 60.0);
    e.process_commands(&[f2(CommandType::MoveCharacter, 0, 100.0, 0.0)]);
    e.update(1.0 / 60.0);
    let (x, _) = pos_of(&e, 0);
    println!("P14 character x after walking through a sensor wall = {x}");
    assert!(x > 90.0, "a trigger volume must not stop the character, got {x}");
}

// P1-14c — the `Stopped` event arrives one step AFTER the body is removed, so
// clearing the collider→entity reverse map on removal silently dropped it.
#[test]
fn p15_stopped_event_survives_a_despawn() {
    let mut e = Engine::new();
    e.physics.gravity = rapier2d::math::Vector::new(0.0, 0.0);
    e.process_commands(&[
        spawn2d(0), setpos(0, 0.0, 0.0), body(0, 0), collider(0, 0, 20.0, 0.0), events(0, 0x01),
        spawn2d(1), setpos(1, 5.0, 0.0), body(1, 0), collider(1, 0, 20.0, 0.0), events(1, 0x01),
    ]);
    let mut started = 0;
    for _ in 0..4 {
        e.update(1.0 / 60.0);
        started += e.physics.frame_collision_events.iter()
            .filter(|ev| ev.event_type == 0).count();
    }
    assert!(started > 0, "the two bodies must overlap first");

    e.process_commands(&[cmd(CommandType::DespawnEntity, 1, [0u8; 16])]);
    let mut stopped = Vec::new();
    for _ in 0..3 {
        e.update(1.0 / 60.0);
        stopped.extend(e.physics.frame_collision_events.iter()
            .filter(|ev| ev.event_type == 1)
            .map(pair));
    }
    println!("P15 stopped events after despawning one side = {stopped:?}");
    // Exactly one Stopped, naming both sides (order-normalized): the old
    // `any(a == 0 || b == 0)` also accepted a Stopped that named whichever
    // entity took the removed collider's arena index (step 8b, p20-p31).
    assert_eq!(stopped, vec![(0, 1)],
        "the surviving entity must be told, once, that its overlap with 1 ended");
}

// ─────────────────────────────────────────────────────────────────
// P16 (found 2026-09-26): a child of a physics body must follow it on the GPU.
//
// `mark_post_system_dirty` propagated "parent is dirty" to descendants in its
// pass 2, but marked the physics bodies themselves only in pass 3, afterwards.
// A body moved by Rapier (and not by a Velocity) therefore never had its
// children staged. `propagate_transforms` kept their ModelMatrix right in the
// ECS, while their GPU row kept whatever it held the last time something else
// dirtied it. The child here is 3D on purpose: a 2D child also hits a
// separate defect in the SoA writers, which would mask this one.
// ─────────────────────────────────────────────────────────────────
#[test]
fn p16_child_of_a_physics_body_follows_it_on_the_gpu() {
    let mut e = pixel_world();
    let mut parent = [0u8; 16];
    parent[0..4].copy_from_slice(&0u32.to_le_bytes());
    e.process_commands(&[
        spawn2d(0), body(0, 0), collider(0, 0, 10.0, 0.0),
        cmd(CommandType::SpawnEntity, 1, [0u8; 16]), // 3D
        cmd(CommandType::SetParent, 1, parent),
    ]);
    for _ in 0..10 {
        e.update(1.0 / 60.0);
    }

    let (_, body_y) = pos_of(&e, 0);
    assert!(body_y.abs() > 1.0, "gravity must have moved the body (y = {body_y})");

    let slot = e.store.slot_of(1).unwrap();
    let ecs = *e.store.model_matrix(slot);
    let gpu = &e.store.gpu_transforms()[slot * 16..slot * 16 + 16];
    println!("P16 body y={body_y} child ECS ty={} GPU ty={}", ecs[13], gpu[13]);
    assert!((ecs[13] - body_y).abs() < 1e-3, "the ECS world matrix follows the body");
    for i in 0..16 {
        assert!((gpu[i] - ecs[i]).abs() < 1e-4,
            "GPU word {i} = {} but the ECS world matrix says {}", gpu[i], ecs[i]);
    }
}

// ─────────────────────────────────────────────────────────────────
// P17 (found 2026-09-26 by review): a physics body under a parent is drawn on
// its collider.
//
// `physics_sync_post` writes Rapier's WORLD pose into Transform2D, but
// `propagate_transforms` treated that component as local and composed the
// parent in. The body's ModelMatrix, and since a25164b its GPU row too, came
// out as parent x world: 200 units away from the collider that raycasts,
// events and the debug overlay use. A body's own pose is its world pose. Its
// children still compose on top of it.
// ─────────────────────────────────────────────────────────────────
#[test]
fn p17_a_parented_physics_body_is_drawn_on_its_collider() {
    let mut e = pixel_world();
    let mut to0 = [0u8; 16];
    to0[0..4].copy_from_slice(&0u32.to_le_bytes());
    let mut to1 = [0u8; 16];
    to1[0..4].copy_from_slice(&1u32.to_le_bytes());
    e.process_commands(&[
        spawn2d(0), setpos(0, 200.0, 0.0),                        // static container
        spawn2d(1), body(1, 0), collider(1, 0, 10.0, 0.0),
        cmd(CommandType::SetParent, 1, to0),                      // body under the container
        spawn2d(2), setpos(2, 10.0, 0.0), cmd(CommandType::SetParent, 2, to1), // child of the body
    ]);
    for _ in 0..10 {
        e.update(1.0 / 60.0);
    }

    let h = e.physics.body_handles[&1];
    let rapier = e.physics.rigid_body_set[h].translation();
    let (rx, ry) = (rapier.x, rapier.y);
    assert!(ry.abs() > 1.0, "gravity must have moved the body");

    for (id, want) in [(1u32, (rx, ry)), (2u32, (rx + 10.0, ry))] {
        let slot = e.store.slot_of(id).unwrap();
        let world = *e.store.model_matrix(slot);
        let gpu = &e.store.gpu_transforms()[slot * 16..slot * 16 + 16];
        let sphere = &e.store.gpu_bounds()[slot * 4..slot * 4 + 2];
        println!("P17 id {id}: rapier-derived want ({:.3},{:.3}) world ({:.3},{:.3}) GPU ({:.3},{:.3}) sphere ({:.3},{:.3})",
            want.0, want.1, world[12], world[13], gpu[12], gpu[13], sphere[0], sphere[1]);
        for (label, x, y) in [("world", world[12], world[13]), ("GPU", gpu[12], gpu[13]), ("sphere", sphere[0], sphere[1])] {
            assert!((x - want.0).abs() < 1e-3 && (y - want.1).abs() < 1e-3,
                "id {id} {label} = ({x}, {y}), expected ({}, {})", want.0, want.1);
        }
    }
}

// ─────────────────────────────────────────────────────────────────
// Step 8b: collider index reuse (decision 3).
//
// Rapier frees a removed collider's arena index at once and hands it to the
// next insert (LIFO), while the removal's `Stopped` arrives at the next step
// under the OLD handle. Looked up by index alone, that Stopped named whichever
// entity had taken the index in between: a collider made in the same batch,
// or in a frame that ran no tick. Each test below makes a collider take the
// freed index before that step, checks that it did (the LIFO premise), and
// asserts that the Stopped names the removed entity and no other. Gravity 0,
// and a dynamic body in every firing pair: Rapier's default collision types
// drop kinematic-fixed pairs.
// ─────────────────────────────────────────────────────────────────

/// The world of every step-8b test (rule P2: a new test names its world, so a
/// change of the default cannot change the regime it tests): no gravity, so
/// the bodies stay where they are put, and length_unit 100, the scale these
/// tests were measured at.
fn weightless_world() -> Engine {
    world_of(0.0, 0.0, 100.0)
}
fn despawn(id: u32) -> Command {
    cmd(CommandType::DespawnEntity, id, [0u8; 16])
}
fn sensor(id: u32) -> Command {
    let mut p = [0u8; 16];
    p[0] = 1;
    cmd(CommandType::SetColliderSensor, id, p)
}
/// The arena index of an entity's live collider.
fn col_index(e: &Engine, id: u32) -> u32 {
    e.physics.collider_handles[&id].0.into_raw_parts().0
}
/// The pair an event names, smaller id first.
fn pair(ev: &HyperionCollisionEvent) -> (u32, u32) {
    (ev.entity_a.min(ev.entity_b), ev.entity_a.max(ev.entity_b))
}
/// A dynamic ball far from everything else, touching nothing.
fn far(id: u32, x: f32) -> Vec<Command> {
    vec![spawn2d(id), setpos(id, x, 1000.0), body(id, 0), collider(id, 0, 5.0, 0.0)]
}
/// Two overlapping dynamic balls, 0 and 1, with events on, once Rapier has
/// reported their Started.
fn overlapping_pair() -> Engine {
    let mut e = weightless_world();
    e.process_commands(&[
        spawn2d(0), setpos(0, 0.0, 0.0), body(0, 0), collider(0, 0, 20.0, 0.0), events(0, 0x01),
        spawn2d(1), setpos(1, 5.0, 0.0), body(1, 0), collider(1, 0, 20.0, 0.0), events(1, 0x01),
    ]);
    let mut started = 0;
    for _ in 0..4 {
        e.update(FIXED_DT);
        started += e.physics.frame_collision_events.iter().filter(|ev| ev.event_type == 0).count();
    }
    assert!(started > 0, "premise: the pair has started");
    e
}
/// Every collision event of the next `frames` frames, one tick each.
fn collect(e: &mut Engine, frames: usize) -> Vec<HyperionCollisionEvent> {
    let mut out = Vec::new();
    for _ in 0..frames {
        e.update(FIXED_DT);
        out.extend(e.physics.frame_collision_events.iter().copied());
    }
    out
}
/// After a step the reverse map holds exactly the live colliders: a removed
/// collider's entry goes once the step has reported its removal.
fn assert_map_holds_the_live_colliders(e: &Engine, what: &str) {
    assert_eq!(e.physics.collider_to_entity.len(), e.physics.collider_set.len(),
        "{what}: after the step the reverse map holds exactly the live colliders");
}

/// Entity 1 leaves Rapier through `removal`; in the SAME batch entity 3 gets a
/// collider far away, which takes 1's freed arena index.
fn removal_path(name: &str, removal: Vec<Command>) {
    let mut e = overlapping_pair();
    let idx1 = col_index(&e, 1);
    let mut batch = removal;
    batch.extend(far(3, 1000.0));
    e.process_commands(&batch);
    let evs = collect(&mut e, 2);
    assert_eq!(col_index(&e, 3), idx1, "{name}: premise, 3 took 1's arena index (LIFO)");
    let stopped: Vec<_> = evs.iter().filter(|ev| ev.event_type == 1).map(pair).collect();
    println!("{name}: stopped = {stopped:?}");
    assert!(evs.iter().all(|ev| ev.entity_a != 3 && ev.entity_b != 3),
        "{name}: no event may name 3, which never touched anything: {stopped:?}");
    assert_eq!(stopped, vec![(0, 1)], "{name}: the removal's Stopped names 0 and 1");
    assert_map_holds_the_live_colliders(&e, name);
}

#[test]
fn p20_reused_index_despawn() {
    removal_path("despawn", vec![despawn(1)]);
}
#[test]
fn p21_reused_index_spawn_on_a_live_id() {
    removal_path("spawn on a live id", vec![spawn2d(1)]);
}
#[test]
fn p22_reused_index_create_rigid_body_on_a_live_body() {
    removal_path("CreateRigidBody on a live body", vec![body(1, 0)]);
}
#[test]
fn p23_reused_index_create_collider_on_a_live_collider() {
    // A rejected shape (a ball of radius 0) removes the live collider and makes
    // none, so only 3's collider competes for the freed index.
    removal_path("CreateCollider on a live collider", vec![collider(1, 0, 0.0, 0.0)]);
}
#[test]
fn p24_reused_index_destroy_rigid_body() {
    removal_path("DestroyRigidBody", vec![cmd(CommandType::DestroyRigidBody, 1, [0u8; 16])]);
}
#[test]
fn p25_reused_index_destroy_collider() {
    removal_path("DestroyCollider", vec![cmd(CommandType::DestroyCollider, 1, [0u8; 16])]);
}

/// The removal lands in a frame that runs no tick, and the collider that takes
/// the index comes a frame later: the entry must outlive the 0-tick frame (a
/// purge at the end of `update` would drop the Stopped).
#[test]
fn p26_reused_index_after_a_frame_with_no_tick() {
    let mut e = overlapping_pair();
    let idx1 = col_index(&e, 1);
    e.process_commands(&[despawn(1)]);
    let before = e.tick_count();
    e.update(FIXED_DT * 0.25);
    assert_eq!(e.tick_count(), before, "premise: a frame with no tick");
    assert!(e.physics.frame_collision_events.is_empty());
    assert_eq!(e.physics.collider_to_entity.len(), e.physics.collider_set.len() + 1,
        "the removed collider's entry survives a frame that ran no step");
    e.process_commands(&far(3, 1000.0));
    let evs = collect(&mut e, 2);
    assert_eq!(col_index(&e, 3), idx1, "premise: 3 took 1's arena index (LIFO)");
    let stopped: Vec<_> = evs.iter().filter(|ev| ev.event_type == 1).map(pair).collect();
    println!("P26 stopped = {stopped:?}");
    assert!(evs.iter().all(|ev| ev.entity_a != 3 && ev.entity_b != 3),
        "no event may name 3, which never touched anything: {stopped:?}");
    assert_eq!(stopped, vec![(0, 1)]);
    assert_map_holds_the_live_colliders(&e, "0-tick");
}

/// Pickup and respawn: a dynamic player (10) inside a fixed sensor coin (11);
/// the game collects 11 and spawns coin 12 elsewhere in one batch. The exit
/// names the collected coin, and nothing names the new one.
#[test]
fn p27_reused_index_pickup_and_respawn_on_a_sensor() {
    let mut e = weightless_world();
    e.process_commands(&[
        spawn2d(10), setpos(10, 0.0, 0.0), body(10, 0), collider(10, 0, 5.0, 0.0),
        spawn2d(11), setpos(11, 0.0, 0.0), body(11, 1), collider(11, 1, 40.0, 40.0), sensor(11), events(11, 0x01),
    ]);
    let first = collect(&mut e, 3);
    assert!(first.iter().any(|ev| ev.event_type == 0 && ev.is_sensor == 1 && pair(ev) == (10, 11)),
        "premise: the player is inside the coin");
    let idx11 = col_index(&e, 11);
    e.process_commands(&[
        despawn(11),
        spawn2d(12), setpos(12, 500.0, 500.0), body(12, 1), collider(12, 1, 40.0, 40.0), sensor(12), events(12, 0x01),
    ]);
    let evs = collect(&mut e, 2);
    assert_eq!(col_index(&e, 12), idx11, "premise: 12 took 11's arena index (LIFO)");
    let all: Vec<_> = evs.iter().map(|ev| (pair(ev), ev.event_type, ev.is_sensor)).collect();
    println!("P27 events = {all:?}");
    assert_eq!(all, vec![((10, 11), 1, 1)], "one sensor exit, naming the collected coin");
    assert_map_holds_the_live_colliders(&e, "pickup and respawn");
}

/// Both sides of a started pair are removed while two new colliders take
/// their indices.
#[test]
fn p28_reused_index_both_sides_removed() {
    let mut e = overlapping_pair();
    let mut freed = vec![col_index(&e, 0), col_index(&e, 1)];
    let mut batch = vec![despawn(0), despawn(1)];
    batch.extend(far(3, 1000.0));
    batch.extend(far(4, -1000.0));
    e.process_commands(&batch);
    let evs = collect(&mut e, 2);
    let mut taken = vec![col_index(&e, 3), col_index(&e, 4)];
    freed.sort_unstable();
    taken.sort_unstable();
    assert_eq!(taken, freed, "premise: 3 and 4 took the two freed indices");
    let all: Vec<_> = evs.iter().map(|ev| (pair(ev), ev.event_type)).collect();
    println!("P28 events = {all:?}");
    assert_eq!(all, vec![((0, 1), 1)]);
    assert_map_holds_the_live_colliders(&e, "both sides");
}

/// No despawn at all: two fixed sensors (30, 31) each replace their collider
/// in one batch while a dynamic body sits inside each (20 in 30, 21 in 31).
/// The two new colliders take each other's freed index (LIFO).
#[test]
fn p29_reused_index_two_sensors_replace_their_colliders() {
    let mut e = weightless_world();
    e.process_commands(&[
        spawn2d(30), setpos(30, 0.0, 0.0), body(30, 1), collider(30, 1, 40.0, 40.0), sensor(30), events(30, 0x01),
        spawn2d(31), setpos(31, 500.0, 0.0), body(31, 1), collider(31, 1, 40.0, 40.0), sensor(31), events(31, 0x01),
        spawn2d(20), setpos(20, 0.0, 0.0), body(20, 0), collider(20, 0, 5.0, 0.0),
        spawn2d(21), setpos(21, 500.0, 0.0), body(21, 0), collider(21, 0, 5.0, 0.0),
    ]);
    let first = collect(&mut e, 3);
    let starts: Vec<_> = first.iter().filter(|ev| ev.event_type == 0).map(pair).collect();
    assert!(starts.contains(&(20, 30)) && starts.contains(&(21, 31)), "premise: {starts:?}");
    let (idx30, idx31) = (col_index(&e, 30), col_index(&e, 31));
    e.process_commands(&[
        collider(30, 1, 50.0, 50.0), sensor(30), events(30, 0x01),
        collider(31, 1, 50.0, 50.0), sensor(31), events(31, 0x01),
    ]);
    let evs = collect(&mut e, 2);
    assert_eq!((col_index(&e, 30), col_index(&e, 31)), (idx31, idx30),
        "premise: each new collider took the other's freed index (LIFO)");
    let mut stopped: Vec<_> = evs.iter().filter(|ev| ev.event_type == 1).map(pair).collect();
    stopped.sort_unstable();
    println!("P29 stopped = {stopped:?}");
    assert_eq!(stopped, vec![(20, 30), (21, 31)], "each removal's Stopped names its own sensor");
    assert_map_holds_the_live_colliders(&e, "two replacements");
}

/// Churn: 200 frames, each collecting the coin inside a fixed sensor zone and
/// spawning the next coin at the same place in one batch. Every Stopped names
/// the coin collected, every Started the new one, and the reverse map does not
/// grow.
#[test]
fn p30_reused_index_churn_of_200_frames() {
    let mut e = weightless_world();
    e.process_commands(&[
        spawn2d(0), setpos(0, 0.0, 0.0), body(0, 1), collider(0, 1, 100.0, 100.0), sensor(0), events(0, 0x01),
        spawn2d(1), setpos(1, 0.0, 0.0), body(1, 0), collider(1, 0, 5.0, 0.0),
    ]);
    collect(&mut e, 2);
    let mut live = 1u32;
    let mut bad = Vec::new();
    let (mut stops, mut starts) = (0, 0);
    for next in 2u32..202 {
        let idx = col_index(&e, live);
        e.process_commands(&[
            despawn(live),
            spawn2d(next), setpos(next, 0.0, 0.0), body(next, 0), collider(next, 0, 5.0, 0.0),
        ]);
        e.update(FIXED_DT);
        assert_eq!(col_index(&e, next), idx, "premise: coin {next} took coin {live}'s index (LIFO)");
        for ev in e.physics.frame_collision_events.iter() {
            let p = pair(ev);
            if ev.event_type == 1 {
                stops += 1;
                if p != (0, live) {
                    bad.push(("stop", p, live));
                }
            } else {
                starts += 1;
                if p != (0, next) {
                    bad.push(("start", p, next));
                }
            }
        }
        live = next;
    }
    println!("P30 churn: {stops} Stopped, {starts} Started, {} misattributed, first {:?}; map len {} colliders {}",
        bad.len(), bad.first(), e.physics.collider_to_entity.len(), e.physics.collider_set.len());
    assert!(bad.is_empty(), "misattributed: {} (first {:?})", bad.len(), bad.first());
    assert_eq!(stops, 200);
    assert_eq!(starts, 200);
    assert_map_holds_the_live_colliders(&e, "churn");
}

/// Guard, green before and after the fix: an entity that replaces its own
/// collider gets the removal's Stopped under its own id, then a fresh Started.
/// It passes on the index-only map, where the index comes back to the same
/// entity, and fails a per-index slot that checks the generation: the new
/// collider overwrites the slot before the step reports the old one's Stopped,
/// which is then dropped.
#[test]
fn p31_reused_index_self_replacement_stops_then_starts() {
    let mut e = overlapping_pair();
    let idx1 = col_index(&e, 1);
    e.process_commands(&[collider(1, 0, 20.0, 0.0), events(1, 0x01)]);
    let evs = collect(&mut e, 2);
    assert_eq!(col_index(&e, 1), idx1, "premise: the new collider took the old one's index (LIFO)");
    let all: Vec<_> = evs.iter().map(|ev| (pair(ev), ev.event_type)).collect();
    println!("P31 events = {all:?}");
    assert_eq!(all, vec![((0, 1), 1), ((0, 1), 0)], "the removal's Stopped, then the new Started");
    assert_map_holds_the_live_colliders(&e, "self replacement");
}

// ─────────────────────────────────────────────────────────────────
// Step 8b: the REMOVED flag (decision 3, second commit).
//
// Rapier flags with REMOVED the Stopped of a pair one of whose colliders left
// the collider set (`remove_collider` in its narrow phase: REMOVED on a
// contact, REMOVED | SENSOR on an intersection), and no other event: a
// separation's Stopped and every Started go without it. The record carries
// the flag at byte 10, `_pad` at 11; it stays 12 bytes.
// ─────────────────────────────────────────────────────────────────

/// One event as (pair, event_type, is_sensor, removed).
fn record(ev: &HyperionCollisionEvent) -> ((u32, u32), u8, u8, u8) {
    (pair(ev), ev.event_type, ev.is_sensor, ev.removed)
}
fn records(evs: &[HyperionCollisionEvent]) -> Vec<((u32, u32), u8, u8, u8)> {
    evs.iter().map(record).collect()
}

/// Between two contacts: a separation gives a Stopped with 0; each of the six
/// ways a collider leaves (p20-p25) a Stopped with 1, in the first frame,
/// whether the entity lives on or not; a collider replaced in place gives, in
/// the same frame, the removal's Stopped with 1, then a fresh Started with 0.
#[test]
fn p32_removed_flag_tells_a_removal_from_a_separation() {
    assert_eq!(std::mem::size_of::<HyperionCollisionEvent>(), 12);
    assert_eq!(std::mem::offset_of!(HyperionCollisionEvent, removed), 10);

    let run = |batch: &[Command], frames: usize| {
        let mut e = overlapping_pair();
        e.process_commands(batch);
        records(&collect(&mut e, frames))
    };
    let separated = run(&[teleport(1, 5000.0, 5000.0, 0.0)], 3);
    println!("P32 separated: {separated:?}");
    assert_eq!(separated, vec![((0, 1), 1, 0, 0)], "a separation is not a removal");
    for (name, batch) in [
        ("despawn", vec![despawn(1)]),
        ("spawn on a live id", vec![spawn2d(1)]),
        ("CreateRigidBody on a live body", vec![body(1, 0)]),
        ("CreateCollider on a live collider, shape rejected", vec![collider(1, 0, 0.0, 0.0)]),
        ("DestroyRigidBody", vec![cmd(CommandType::DestroyRigidBody, 1, [0u8; 16])]),
        ("DestroyCollider", vec![cmd(CommandType::DestroyCollider, 1, [0u8; 16])]),
    ] {
        let got = run(&batch, 1);
        println!("P32 {name}: {got:?}");
        assert_eq!(got, vec![((0, 1), 1, 0, 1)], "{name}: a removal");
    }
    let replaced = run(&[collider(1, 0, 20.0, 0.0), events(1, 0x01)], 1);
    println!("P32 replaced: {replaced:?}");
    assert_eq!(replaced, vec![((0, 1), 1, 0, 1), ((0, 1), 0, 0, 0)],
        "a replaced collider: the removal's Stopped, then a Started without the flag");
}

/// The sensor path (intersection pairs, apart from p32's contacts): an exit by
/// teleport carries 0, and so does the re-entry's Started; the exit of a
/// removal carries 1 whichever side left, the collected coin or the player
/// (the flag is pair-level). The harness's `sensorVerdict` reads these cases.
#[test]
fn p33_removed_flag_on_a_sensor() {
    // A dynamic player (10) inside a fixed sensor coin (11), as in p27.
    fn player_in_coin() -> Engine {
        let mut e = weightless_world();
        e.process_commands(&[
            spawn2d(10), setpos(10, 0.0, 0.0), body(10, 0), collider(10, 0, 5.0, 0.0),
            spawn2d(11), setpos(11, 0.0, 0.0), body(11, 1), collider(11, 1, 40.0, 40.0), sensor(11), events(11, 0x01),
        ]);
        let first = collect(&mut e, 3);
        assert!(first.iter().any(|ev| ev.event_type == 0 && ev.is_sensor == 1 && pair(ev) == (10, 11)),
            "premise: the player is inside the coin");
        e
    }
    let mut e = player_in_coin();
    e.process_commands(&[teleport(10, 5000.0, 5000.0, 0.0)]);
    let out = records(&collect(&mut e, 3));
    e.process_commands(&[teleport(10, 0.0, 0.0, 0.0)]);
    let back = records(&collect(&mut e, 3));
    let mut e = player_in_coin();
    e.process_commands(&[despawn(11)]);
    let collected = records(&collect(&mut e, 2));
    let mut e = player_in_coin();
    e.process_commands(&[despawn(10)]);
    let player_gone = records(&collect(&mut e, 2));
    println!("P33 out {out:?}, back {back:?}, coin collected {collected:?}, player destroyed {player_gone:?}");
    assert_eq!(out, vec![((10, 11), 1, 1, 0)], "an exit by teleport is not a removal");
    assert_eq!(back, vec![((10, 11), 0, 1, 0)], "the re-entry");
    assert_eq!(collected, vec![((10, 11), 1, 1, 1)], "the collected coin's exit");
    assert_eq!(player_gone, vec![((10, 11), 1, 1, 1)], "the destroyed player's exit");
}

// ─────────────────────────────────────────────────────────────────
// Step 8b: sensors take the kinematic pairs; the contact-force rate
// (decision 4 (i)-(ii)).
//
// Rapier's default collision types (dynamic-dynamic, dynamic-kinematic,
// dynamic-fixed) drop the kinematic-fixed and kinematic-kinematic pairs, and
// Rapier drops a pair only when BOTH colliders reject it. A sensor now takes
// those two pairs too, at the three places a collider gets its type (its
// build, the live SetColliderSensor, the snapshot restore), so a kinematic
// body entering or leaving a sensor fires; solids keep the default. A
// contact-force event fires when a pair's summed contact force is ABOVE the
// threshold, which Hyperion leaves at 0: one per fixed step for each awake
// pair that pushes, none for a pair that touches without pushing, none once
// the dynamic body sleeps.
// ─────────────────────────────────────────────────────────────────

/// A trigger zone: a sensor box 10 wide and 200 tall at x = 50 (it spans
/// x 45..55) on a body of `kind` (1 fixed, 2 kinematic), with collision events.
fn zone(id: u32, kind: u8) -> Vec<Command> {
    vec![spawn2d(id), setpos(id, 50.0, 0.0), body(id, kind), collider(id, 1, 10.0, 200.0),
        sensor(id), events(id, 0x01)]
}
/// A kinematic character at the origin: a ball of radius 5 with a controller.
fn character(id: u32) -> Vec<Command> {
    vec![spawn2d(id), setpos(id, 0.0, 0.0), body(id, 2), collider(id, 0, 5.0, 0.0),
        cmd(CommandType::CreateCharacterController, id, [0u8; 16])]
}
fn walk(id: u32, dx: f32) -> Command {
    f2(CommandType::MoveCharacter, id, dx, 0.0)
}
fn not_sensor(id: u32) -> Command {
    cmd(CommandType::SetColliderSensor, id, [0u8; 16])
}
/// The records of some frames, as `records` gives them.
type Records = Vec<((u32, u32), u8, u8, u8)>;
/// Character 0 walks 50 into zone 1, then 50 out of it: the records of the
/// two frames before, of the two after going in, of the two after coming out.
fn walk_through(e: &mut Engine) -> [Records; 3] {
    let before = records(&collect(e, 2));
    e.process_commands(&[walk(0, 50.0)]);
    let inside = records(&collect(e, 2));
    e.process_commands(&[walk(0, 50.0)]);
    let after = records(&collect(e, 2));
    let x = pos_of(e, 0).0;
    assert!((x - 100.0).abs() < 0.5, "premise: the character walked through the zone, x = {x}");
    [before, inside, after]
}
fn asleep(e: &Engine, id: u32) -> bool {
    let h = e.physics.body_handles[&id];
    e.physics.rigid_body_set[h].is_sleeping()
}

/// Decision 4 (i): a kinematic character walking into a fixed trigger zone
/// fired nothing. Now going in fires a sensor Started and coming out a
/// Stopped, and so does a zone on a kinematic body (a moving platform's
/// trigger): the kinematic-kinematic pair.
#[test]
fn p34_a_kinematic_character_fires_a_sensor_zone() {
    for (name, kind) in [("fixed zone", 1u8), ("kinematic zone", 2u8)] {
        let mut e = weightless_world();
        let mut batch = zone(1, kind);
        batch.extend(character(0));
        e.process_commands(&batch);
        let [before, inside, after] = walk_through(&mut e);
        println!("P34 {name}: before {before:?}, inside {inside:?}, after {after:?}");
        assert_eq!(before, vec![], "{name}: nothing before the zone");
        assert_eq!(inside, vec![((0, 1), 0, 1, 0)], "{name}: going in fires a sensor Started");
        assert_eq!(after, vec![((0, 1), 1, 1, 0)], "{name}: coming out fires a sensor Stopped");
    }
}

/// The guard: solids keep Rapier's default, so a kinematic solid moved
/// through a fixed solid, or through a kinematic one, still fires nothing; a
/// dynamic ball moved through the same fixed wall fires, so the scene can.
/// Widened solids would fire contact events for pairs no solver pushes apart.
#[test]
fn p35_kinematic_solids_still_fire_nothing() {
    // Body 0 of `kind0` crosses the solid box of body 1 of `kind1`, by
    // teleport there and back: every record of both legs.
    fn cross(kind0: u8, kind1: u8) -> Records {
        let mut e = weightless_world();
        e.process_commands(&[
            spawn2d(1), setpos(1, 50.0, 0.0), body(1, kind1), collider(1, 1, 10.0, 200.0), events(1, 0x01),
            spawn2d(0), setpos(0, 0.0, 0.0), body(0, kind0), collider(0, 0, 5.0, 0.0), events(0, 0x01),
        ]);
        collect(&mut e, 2);
        e.process_commands(&[teleport(0, 50.0, 0.0, 0.0)]);
        let mut got = records(&collect(&mut e, 2));
        e.process_commands(&[teleport(0, 0.0, 0.0, 0.0)]);
        got.extend(records(&collect(&mut e, 2)));
        got
    }
    let control = cross(0, 1);
    let kinematic_fixed = cross(2, 1);
    let kinematic_kinematic = cross(2, 2);
    println!("P35 dynamic through a fixed solid {control:?}, kinematic through a fixed solid \
        {kinematic_fixed:?}, kinematic through a kinematic solid {kinematic_kinematic:?}");
    assert!(control.contains(&((0, 1), 0, 0, 0)), "premise: a pair the default takes fires here");
    assert_eq!(kinematic_fixed, vec![], "a kinematic solid through a fixed solid fires nothing");
    assert_eq!(kinematic_kinematic, vec![], "a kinematic solid through a kinematic solid fires nothing");
}

/// A live SetColliderSensor(true) on a kinematic body's built collider gives
/// it the sensor types, so it fires against a fixed wall;
/// SetColliderSensor(false) gives back Rapier's default, and the solid fires
/// nothing there again.
#[test]
fn p36_set_collider_sensor_gives_and_takes_back_the_kinematic_pairs() {
    fn there_and_back(e: &mut Engine) -> [Records; 2] {
        e.process_commands(&[teleport(0, 50.0, 0.0, 0.0)]);
        let inside = records(&collect(e, 2));
        e.process_commands(&[teleport(0, 0.0, 0.0, 0.0)]);
        let out = records(&collect(e, 2));
        [inside, out]
    }
    let mut e = weightless_world();
    e.process_commands(&[
        spawn2d(1), setpos(1, 50.0, 0.0), body(1, 1), collider(1, 1, 10.0, 200.0), events(1, 0x01),
        spawn2d(0), setpos(0, 0.0, 0.0), body(0, 2), collider(0, 0, 5.0, 0.0), events(0, 0x01),
    ]);
    collect(&mut e, 2);
    assert!(!col_of(&e, 0).is_sensor(), "premise: a live solid collider");
    e.process_commands(&[sensor(0)]);
    let as_sensor = there_and_back(&mut e);
    e.process_commands(&[not_sensor(0)]);
    let as_solid = there_and_back(&mut e);
    let types = col_of(&e, 0).active_collision_types();
    println!("P36 as a sensor {as_sensor:?}, a solid again {as_solid:?}, types {types:?}");
    assert_eq!(as_sensor, [vec![((0, 1), 0, 1, 0)], vec![((0, 1), 1, 1, 0)]],
        "made a sensor live, the kinematic body fires against the fixed wall");
    assert_eq!(types, rapier2d::prelude::ActiveCollisionTypes::default(),
        "made a solid again: Rapier's default types");
    assert_eq!(as_solid, [vec![], vec![]], "a solid again fires nothing against the wall");
}

/// The restore rebuilds every collider with a builder chain of its own, and a
/// restored sensor keeps the kinematic pairs. The types derive from
/// `is_sensor`, which the snapshot already carries.
#[cfg(feature = "dev-tools")]
#[test]
fn p37_a_restored_sensor_keeps_the_kinematic_pairs() {
    let mut e = weightless_world();
    let mut batch = zone(1, 1);
    batch.extend(character(0));
    e.process_commands(&batch);
    collect(&mut e, 2);
    let snap = e.snapshot_create();
    let mut r = Engine::new();
    assert!(r.snapshot_restore(&snap), "premise: the snapshot restores");
    let world = |e: &Engine| (e.physics.gravity.x, e.physics.gravity.y, e.physics.integration_parameters.length_unit);
    assert_eq!(world(&r), world(&e), "premise: the restore brings the snapshot's world");
    let [before, inside, after] = walk_through(&mut r);
    println!("P37 restored: before {before:?}, inside {inside:?}, after {after:?}");
    assert_eq!(before, vec![], "nothing before the zone");
    assert_eq!(inside, vec![((0, 1), 0, 1, 0)], "a restored sensor fires as the character goes in");
    assert_eq!(after, vec![((0, 1), 1, 1, 0)], "and as it comes out");
}

/// Decision 4 (ii): Rapier fires a contact-force event when the pair's summed
/// contact force is ABOVE the threshold, which Hyperion leaves at 0. A ball
/// pressed on a fixed wall by a persistent force (`add_force` keeps pushing
/// until something resets it) reports one event per fixed step, all of them
/// kept: an update of N ticks reports N. Then the ball falls asleep (2 s
/// below 0.4 × length_unit units/s; the force does not keep it awake), and
/// the pair reports nothing.
#[test]
fn p38_a_pressed_pair_reports_one_contact_force_per_tick_until_it_sleeps() {
    let mut e = weightless_world();
    e.process_commands(&[
        spawn2d(1), setpos(1, 50.0, 0.0), body(1, 1), collider(1, 1, 10.0, 200.0),
        // A ball of radius 5 touching the wall's face at x = 45.
        spawn2d(0), setpos(0, 40.0, 0.0), body(0, 0), collider(0, 0, 5.0, 0.0), events(0, 0x02),
    ]);
    e.update(FIXED_DT);
    // A force needs a live body: sent once the first tick has made it.
    e.process_commands(&[f2(CommandType::ApplyForce, 0, 1000.0, 0.0)]);

    let mut per_frame = Vec::new();
    for _ in 0..30 {
        e.update(FIXED_DT);
        per_frame.push(e.physics.frame_contact_force_events.len());
    }

    let t0 = e.tick_count();
    e.update(10.0 * FIXED_DT);
    let ticks = e.tick_count() - t0;
    let burst: Vec<_> = e.physics.frame_contact_force_events.iter()
        .map(|ev| ((ev.entity_a.min(ev.entity_b), ev.entity_a.max(ev.entity_b)), ev.total_force_magnitude))
        .collect();

    // One-tick frames until the ball sleeps: the events of each.
    let mut until_asleep = Vec::new();
    while !asleep(&e, 0) && until_asleep.len() < 600 {
        e.update(FIXED_DT);
        until_asleep.push(e.physics.frame_contact_force_events.len());
    }
    let slept_at = e.tick_count();
    e.update(10.0 * FIXED_DT);
    let after_sleep = e.physics.frame_contact_force_events.len();
    let n = until_asleep.len();
    println!("P38 per frame {per_frame:?}; a {ticks}-tick update: {burst:?}; then {n} one-tick frames \
        until asleep (tick {slept_at}), {} events in them, the last frame's {:?}; {after_sleep} after",
        until_asleep.iter().sum::<usize>(), until_asleep.last());

    assert!(per_frame.iter().all(|&n| n == 1), "one event per one-tick frame while awake: {per_frame:?}");
    assert!(ticks > 1, "premise: a multi-tick update");
    assert_eq!(burst.len() as u64, ticks, "an update of {ticks} ticks reports {ticks} events: {burst:?}");
    assert!(burst.iter().all(|&(p, f)| p == (0, 1) && f > 0.0), "each names the pair, with a force: {burst:?}");
    assert!(asleep(&e, 0), "the pressed ball falls asleep: the persistent force does not keep it awake");
    let (last, awake) = until_asleep.split_last().unwrap();
    assert!(awake.iter().all(|&n| n == 1), "one per tick while the ball is awake: {until_asleep:?}");
    assert_eq!(*last, 0, "the tick that puts the ball to sleep reports none");
    assert_eq!(after_sleep, 0, "a sleeping pair reports nothing");
}

/// The strict `>`: the same ball touching the same wall with no force between
/// them is in contact (Rapier reports the contact's Started) and, awake,
/// reports no contact force. A threshold below 0, or a `>=`, would report one
/// per tick.
#[test]
fn p39_a_pair_touching_without_pushing_reports_no_contact_force() {
    let mut e = weightless_world();
    e.process_commands(&[
        spawn2d(1), setpos(1, 50.0, 0.0), body(1, 1), collider(1, 1, 10.0, 200.0),
        spawn2d(0), setpos(0, 40.0, 0.0), body(0, 0), collider(0, 0, 5.0, 0.0), events(0, 0x03),
    ]);
    let mut contacts = Vec::new();
    let mut forces = 0;
    for _ in 0..60 {
        e.update(FIXED_DT);
        contacts.extend(records(&e.physics.frame_collision_events));
        forces += e.physics.frame_contact_force_events.len();
    }
    let awake = !asleep(&e, 0);
    println!("P39 touching without a force: collisions {contacts:?}, {forces} contact-force events, awake {awake}");
    assert_eq!(contacts, vec![((0, 1), 0, 0, 0)], "premise: the pair is in contact");
    assert!(awake, "premise: the ball is awake (a sleeping pair reports nothing anyway)");
    assert_eq!(forces, 0, "touching without pushing reports no contact force");
}

// ─────────────────────────────────────────────────────────────────
// Step 8b: the physics world's base (decision 4 (iii-b, iii-c), P1).
//
// The default world is y-up at one world unit per meter: gravity (0, -9.81)
// at length_unit 1. `Engine::configure_physics` takes a world only if its
// gravity is finite and its units_per_meter a finite number above 0; it then
// applies it and keeps it as the base that `reset` and `snapshot_restore`
// rebuild the world from, and an invalid one changes nothing. A snapshot
// carries its own gravity and length unit: they win over the restoring
// engine's base, and the restore validates them the same way.
// ─────────────────────────────────────────────────────────────────

fn config(gx: f32, gy: f32, units_per_meter: f32) -> PhysicsConfig {
    PhysicsConfig { units_per_meter, gravity: rapier2d::math::Vector::new(gx, gy) }
}
/// A world named by its gravity and scale (rule P2), set through
/// `configure_physics`: it is also the engine's base.
fn world_of(gx: f32, gy: f32, units_per_meter: f32) -> Engine {
    let mut e = Engine::new();
    assert!(e.configure_physics(config(gx, gy, units_per_meter)), "premise: a valid world");
    e
}
/// The world the older tests above were written for, the engine's default
/// until step 8b: gravity (0, +980), down in a y-down pixel space, at
/// length_unit 100.
fn pixel_world() -> Engine {
    world_of(0.0, 980.0, 100.0)
}
/// The live world's gravity and length unit.
fn live(e: &Engine) -> (f32, f32, f32) {
    (e.physics.gravity.x, e.physics.gravity.y, e.physics.integration_parameters.length_unit)
}

/// The engine starts on the default world, its base and its live world; and
/// `configure_physics` refuses a non-finite gravity, or a units_per_meter
/// that is not a finite number above 0, changing neither, from the default
/// world or from a configured one.
#[test]
fn p40_configure_physics_refuses_an_invalid_world_and_changes_nothing() {
    let e = Engine::new();
    assert_eq!(e.physics_base(), PhysicsConfig::default(), "the engine starts on the default base");
    assert_eq!(live(&e), (0.0, -9.81, 1.0), "the default world is y-up at one unit per meter");
    let invalid = [
        ("NaN gravity x", config(f32::NAN, -9.81, 1.0)),
        ("infinite gravity y", config(0.0, f32::INFINITY, 1.0)),
        ("NaN units_per_meter", config(0.0, -9.81, f32::NAN)),
        ("infinite units_per_meter", config(0.0, -9.81, f32::INFINITY)),
        ("units_per_meter 0", config(0.0, -9.81, 0.0)),
        ("units_per_meter -1", config(0.0, -9.81, -1.0)),
    ];
    for (start, mut e) in [("the default world", Engine::new()), ("a configured world", world_of(1.0, -20.0, 2.0))] {
        let (base, world) = (e.physics_base(), live(&e));
        for (name, cfg) in invalid {
            assert!(!e.configure_physics(cfg), "{start}: {name} is refused");
            assert_eq!(e.physics_base(), base, "{start}: {name} leaves the base");
            assert_eq!(live(&e), world, "{start}: {name} leaves the live world");
        }
    }
}

/// A valid world is taken: `configure_physics` returns true, the live world
/// takes its gravity and length unit, and it becomes the base; a second call
/// replaces the first. Zero gravity is a world.
#[test]
fn p41_configure_physics_applies_a_valid_world_and_keeps_it_as_the_base() {
    let mut e = Engine::new();
    for cfg in [config(1.0, -20.0, 2.0), config(0.0, 0.0, 100.0)] {
        assert!(e.configure_physics(cfg), "{cfg:?} is a world");
        assert_eq!(e.physics_base(), cfg, "{cfg:?} is the base");
        assert_eq!(live(&e), (cfg.gravity.x, cfg.gravity.y, cfg.units_per_meter), "{cfg:?} is the live world");
    }
}

/// `reset` rebuilds the configured world, not the default one: it returns the
/// engine to its base, as it returns the lighting to its defaults.
#[cfg(feature = "dev-tools")]
#[test]
fn p42_reset_rebuilds_the_configured_world() {
    let mut e = world_of(1.0, -20.0, 2.0);
    e.process_commands(&[spawn2d(0), body(0, 0), collider(0, 0, 1.0, 0.0)]);
    e.update(FIXED_DT);
    assert_eq!(e.physics.body_count(), 1, "premise: a body to clear");
    e.reset();
    assert_eq!(e.physics.body_count(), 0, "reset clears the bodies");
    assert_eq!(live(&e), (1.0, -20.0, 2.0), "reset rebuilds the configured world");
    assert_eq!(e.physics_base(), config(1.0, -20.0, 2.0), "and keeps the base");
}

/// `snapshot_restore` rebuilds from the restoring engine's base, then the
/// snapshot's own gravity and length unit win; the base stays the restoring
/// engine's, so a reset afterwards returns to it. A snapshot without a
/// physics section (one a build without physics-2d writes) restores onto the
/// base.
#[cfg(feature = "dev-tools")]
#[test]
fn p43_a_restore_takes_the_snapshots_world_over_the_base() {
    let mut src = world_of(1.0, -20.0, 2.0);
    src.process_commands(&[spawn2d(0), body(0, 0), collider(0, 0, 1.0, 0.0)]);
    src.update(FIXED_DT);
    let snapshot = src.snapshot_create();

    let mut e = world_of(0.0, -5.0, 3.0);
    assert!(e.snapshot_restore(&snapshot));
    assert_eq!(e.physics.body_count(), 1, "premise: the snapshot's body is back");
    assert_eq!(live(&e), (1.0, -20.0, 2.0), "the snapshot's world wins over the base");
    assert_eq!(e.physics_base(), config(0.0, -5.0, 3.0), "the base stays the restoring engine's");
    e.reset();
    assert_eq!(live(&e), (0.0, -5.0, 3.0), "a reset after the restore returns to the base");

    // HSNP v3 without a physics section: the header, an empty entity map, physics_present 0.
    let mut bare = Vec::new();
    bare.extend_from_slice(b"HSNP");
    bare.extend_from_slice(&hyperion_core::engine::SNAPSHOT_VERSION.to_le_bytes());
    bare.extend_from_slice(&0u64.to_le_bytes()); // tick
    bare.extend_from_slice(&0u32.to_le_bytes()); // entity_count
    bare.extend_from_slice(&0u32.to_le_bytes()); // map_len
    bare.push(0); // physics_present
    let mut e = world_of(0.0, -5.0, 3.0);
    e.process_commands(&[spawn2d(0), body(0, 0), collider(0, 0, 1.0, 0.0)]);
    e.update(FIXED_DT);
    assert!(e.snapshot_restore(&bare), "premise: a snapshot without physics restores");
    assert_eq!(e.physics.body_count(), 0, "the restored world is empty");
    assert_eq!(live(&e), (0.0, -5.0, 3.0), "and it is the base");
}

/// The restore validates the snapshot's world as `configure_physics`
/// validates its input: a non-finite gravity, or a length unit that is not a
/// finite number above 0, fails the restore and leaves the engine as it was.
#[cfg(feature = "dev-tools")]
#[test]
fn p44_a_snapshot_with_an_invalid_world_fails_to_restore() {
    let snapshot = world_of(0.0, -20.0, 2.0).snapshot_create();
    // The physics section opens with the world: gravity x, gravity y, length unit.
    let world: Vec<u8> = [0.0f32, -20.0, 2.0].iter().flat_map(|v| v.to_le_bytes()).collect();
    let at: Vec<usize> = (0..=snapshot.len() - 12).filter(|&i| snapshot[i..i + 12] == world[..]).collect();
    assert_eq!(at.len(), 1, "premise: the snapshot holds its world once");
    for (name, bad) in [
        ("NaN gravity x", [f32::NAN, -20.0, 2.0]),
        ("infinite gravity y", [0.0, f32::INFINITY, 2.0]),
        ("NaN length unit", [0.0, -20.0, f32::NAN]),
        ("infinite length unit", [0.0, -20.0, f32::INFINITY]),
        ("length unit 0", [0.0, -20.0, 0.0]),
        ("length unit -2", [0.0, -20.0, -2.0]),
    ] {
        let mut data = snapshot.clone();
        for (k, v) in bad.iter().enumerate() {
            data[at[0] + 4 * k..at[0] + 4 * k + 4].copy_from_slice(&v.to_le_bytes());
        }
        let mut e = world_of(0.0, -5.0, 3.0);
        e.process_commands(&[spawn2d(7)]);
        assert!(!e.snapshot_restore(&data), "{name}: the restore fails");
        assert_eq!(live(&e), (0.0, -5.0, 3.0), "{name}: the world is untouched");
        assert!(e.store.slot_of(7).is_some(), "{name}: the entities are untouched");
    }
    let mut e = world_of(0.0, -5.0, 3.0);
    assert!(e.snapshot_restore(&snapshot), "premise: the snapshot as written restores");
    assert_eq!(live(&e), (0.0, -20.0, 2.0), "premise: with its world");
}

// ─────────────────────────────────────────────────────────────────
// Step 8b Task 5: runtime SetGravity (57), up_explicit, state_hash.
// ─────────────────────────────────────────────────────────────────

#[test]
fn p45_set_gravity_updates_gravity_and_wakes_sleeping_dynamic_bodies() {
    let mut e = world_of(0.0, 0.0, 1.0);
    e.process_commands(&[spawn2d(0), body(0, 0), collider(0, 0, 0.5, 0.0)]);
    for _ in 0..300 {
        e.update(FIXED_DT);
    }
    let h = e.physics.body_handles[&0];
    assert!(e.physics.rigid_body_set[h].is_sleeping(), "premise: weightless dynamic body sleeps after rest");

    // Same bit pattern leaves the body asleep.
    e.process_commands(&[f2(CommandType::SetGravity, 0, 0.0, 0.0)]);
    assert!(e.physics.rigid_body_set[h].is_sleeping(), "identical gravity bits must not wake sleeping bodies");

    // Changing gravity bits wakes the dynamic body and pulls it in the new direction.
    e.process_commands(&[f2(CommandType::SetGravity, 0, 0.0, 9.81)]);
    assert_eq!((e.physics.gravity.x, e.physics.gravity.y), (0.0, 9.81));
    assert!(!e.physics.rigid_body_set[h].is_sleeping(), "changed gravity must wake dynamic bodies");
    for _ in 0..10 {
        e.update(FIXED_DT);
    }
    assert!(pos_of(&e, 0).1 > 0.1, "woken body must move under new +y gravity, y={}", pos_of(&e, 0).1);
}

#[test]
fn p46_set_gravity_rederives_derived_character_up_but_keeps_explicit_up() {
    let mut e = world_of(0.0, -9.81, 1.0);
    e.process_commands(&[
        spawn2d(1), body(1, 2), collider(1, 0, 0.5, 0.0),
        cmd(CommandType::CreateCharacterController, 1, [0u8; 16]),
        spawn2d(2), body(2, 2), collider(2, 0, 0.5, 0.0),
        cmd(CommandType::CreateCharacterController, 2, [0u8; 16]),
        f2(CommandType::SetCharacterUp, 2, 1.0, 0.0),
    ]);
    e.update(FIXED_DT);

    e.process_commands(&[f2(CommandType::SetGravity, 0, 0.0, 10.0)]);
    let up1 = e.physics.character_map[&1].controller.up;
    let up2 = e.physics.character_map[&2].controller.up;
    assert_eq!((up1.x, up1.y), (0.0, -1.0), "derived controller up flips opposite +y gravity");
    assert_eq!((up2.x, up2.y), (1.0, 0.0), "explicit SetCharacterUp survives SetGravity");

    // Zero gravity falls back to +Y for derived controllers only.
    e.process_commands(&[f2(CommandType::SetGravity, 0, 0.0, 0.0)]);
    let up1_zero = e.physics.character_map[&1].controller.up;
    let up2_zero = e.physics.character_map[&2].controller.up;
    assert_eq!((up1_zero.x, up1_zero.y), (0.0, 1.0), "zero gravity falls back to +Y");
    assert_eq!((up2_zero.x, up2_zero.y), (1.0, 0.0), "explicit up still preserved at zero gravity");
    assert_eq!(e.physics_base(), config(0.0, -9.81, 1.0), "SetGravity never overwrites physics_base");
}

#[test]
fn p47_non_finite_set_gravity_is_rejected_and_counted() {
    let mut e = world_of(1.0, -9.81, 2.0);
    let before = e.rejected_command_count();
    e.process_commands(&[
        f2(CommandType::SetGravity, 0, f32::NAN, -9.81),
        f2(CommandType::SetGravity, 0, 0.0, f32::INFINITY),
        f2(CommandType::SetGravity, 0, f32::NEG_INFINITY, 0.0),
    ]);
    assert_eq!(live(&e), (1.0, -9.81, 2.0), "non-finite SetGravity leaves gravity untouched");
    assert_eq!(e.rejected_command_count(), before + 3, "each invalid SetGravity is counted");
}

#[cfg(feature = "dev-tools")]
#[test]
fn p48_state_hash_covers_gravity_length_unit_and_character_up() {
    let a = world_of(0.0, -9.81, 1.0);
    let b_grav = world_of(0.0, -20.0, 1.0);
    let c_unit = world_of(0.0, -9.81, 2.0);
    assert_ne!(a.state_hash(), b_grav.state_hash(), "state_hash must observe gravity");
    assert_ne!(a.state_hash(), c_unit.state_hash(), "state_hash must observe length_unit");

    let mut d1 = world_of(0.0, -9.81, 1.0);
    d1.process_commands(&[
        spawn2d(1), body(1, 2), collider(1, 0, 0.5, 0.0),
        cmd(CommandType::CreateCharacterController, 1, [0u8; 16]),
    ]);
    let mut d2 = world_of(0.0, -9.81, 1.0);
    d2.process_commands(&[
        spawn2d(1), body(1, 2), collider(1, 0, 0.5, 0.0),
        cmd(CommandType::CreateCharacterController, 1, [0u8; 16]),
        f2(CommandType::SetCharacterUp, 1, 1.0, 0.0),
    ]);
    assert_ne!(d1.state_hash(), d2.state_hash(), "state_hash must observe controller up");
}

#[cfg(feature = "dev-tools")]
#[test]
fn p48b_state_hash_distinguishes_explicit_vs_derived_character_up() {
    // Both engines start with gravity (0, -9.81), so controller.up is (0, 1)
    // in both; only e_explicit locked it with SetCharacterUp(0, 1). Because a
    // subsequent SetGravity flips e_derived's up and preserves e_explicit's,
    // state_hash() must distinguish them immediately.
    let mut e_derived = world_of(0.0, -9.81, 1.0);
    e_derived.process_commands(&[
        spawn2d(1), body(1, 2), collider(1, 0, 0.5, 0.0),
        cmd(CommandType::CreateCharacterController, 1, [0u8; 16]),
    ]);

    let mut e_explicit = world_of(0.0, -9.81, 1.0);
    e_explicit.process_commands(&[
        spawn2d(1), body(1, 2), collider(1, 0, 0.5, 0.0),
        cmd(CommandType::CreateCharacterController, 1, [0u8; 16]),
        // Match default_character_up() bit-for-bit (-0.0, 1.0) while setting up_explicit = true.
        f2(CommandType::SetCharacterUp, 1, -0.0, 1.0),
    ]);
    e_derived.update(FIXED_DT);
    e_explicit.update(FIXED_DT);

    assert_ne!(
        e_derived.state_hash(),
        e_explicit.state_hash(),
        "state_hash must observe CharacterEntry::up_explicit even when controller.up matches bit-for-bit",
    );
}

#[cfg(feature = "dev-tools")]
#[test]
fn p49_snapshot_restore_rederives_character_up_from_restored_gravity() {
    let mut src = world_of(0.0, 980.0, 100.0);
    src.process_commands(&[
        spawn2d(1), body(1, 2), collider(1, 0, 5.0, 0.0),
        cmd(CommandType::CreateCharacterController, 1, [0u8; 16]),
    ]);
    src.update(FIXED_DT);
    let snapshot = src.snapshot_create();

    let mut dst = world_of(0.0, -9.81, 1.0);
    assert!(dst.snapshot_restore(&snapshot));
    let up = dst.physics.character_map[&1].controller.up;
    assert_eq!((up.x, up.y), (0.0, -1.0), "restore must derive controller up from restored gravity");
}

#[cfg(feature = "dev-tools")]
#[test]
fn p49b_snapshot_v4_preserves_explicit_character_up() {
    let mut src = world_of(0.0, 980.0, 100.0);
    src.process_commands(&[
        spawn2d(1), body(1, 2), collider(1, 0, 5.0, 0.0),
        cmd(CommandType::CreateCharacterController, 1, [0u8; 16]),
        f2(CommandType::SetCharacterUp, 1, 1.0, 0.0),
    ]);
    src.update(FIXED_DT);
    let snapshot = src.snapshot_create();

    let mut dst = world_of(0.0, -9.81, 1.0);
    assert!(dst.snapshot_restore(&snapshot));
    let entry = &dst.physics.character_map[&1];
    assert!(entry.up_explicit);
    assert_eq!((entry.controller.up.x, entry.controller.up.y), (1.0, 0.0));
}

// ─────────────────────────────────────────────────────────────────
// Step 8b Task 6: sorted character table, query filters, contracts.
// ─────────────────────────────────────────────────────────────────

fn collision_groups(id: u32, membership: u16, filter: u16) -> Command {
    let packed = u32::from(membership) | (u32::from(filter) << 16);
    let mut p = [0u8; 16];
    p[0..4].copy_from_slice(&packed.to_le_bytes());
    cmd(CommandType::SetCollisionGroups, id, p)
}

#[test]
fn p50_character_states_table_is_sorted_and_tracks_lifecycle() {
    let mut e = world_of(0.0, -9.81, 1.0);
    e.process_commands(&[
        spawn2d(9), body(9, 2), collider(9, 0, 0.5, 0.0), cmd(CommandType::CreateCharacterController, 9, [0u8; 16]),
        spawn2d(2), body(2, 2), collider(2, 0, 0.5, 0.0), cmd(CommandType::CreateCharacterController, 2, [0u8; 16]),
        spawn2d(5), body(5, 2), collider(5, 0, 0.5, 0.0), cmd(CommandType::CreateCharacterController, 5, [0u8; 16]),
        // Entity 10 has a body & collider, no controller: must never enter the table.
        spawn2d(10), setpos(10, 50.0, 0.0), body(10, 1), collider(10, 0, 0.5, 0.0),
    ]);
    e.update(FIXED_DT);
    assert_eq!(e.character_states(), &[2, 0, 5, 0, 9, 0], "table must be sorted by external id");

    // Destroy controller 5 and despawn entity 9; update(0.0) (zero ticks) must still refill the table.
    e.process_commands(&[
        cmd(CommandType::DestroyCharacterController, 5, [0u8; 16]),
        despawn(9),
    ]);
    e.update(0.0);
    assert_eq!(e.character_states(), &[2, 0], "destroyed controller and despawned entity leave the table immediately");
    assert!(!e.physics.character_map.contains_key(&10));
}

#[test]
fn p51_character_states_table_encodes_grounded_and_sliding_bits() {
    // Grounded = bit 0 (1), is_sliding_down_slope = bit 1 (2).
    let mut e = world_of(0.0, -9.81, 1.0);
    // Entity 1: floor at y = -2.0 (box 20x2 => top at y = -1.0).
    // Entity 2: character ball r=0.5 at (0, 0) pushed down to floor -> grounded=true, sliding=false => bits=1.
    e.process_commands(&[
        spawn2d(1), setpos(1, 0.0, -2.0), body(1, 1), collider(1, 1, 20.0, 2.0),
        spawn2d(2), setpos(2, 0.0, 0.0), body(2, 2), collider(2, 0, 0.5, 0.0),
        cmd(CommandType::CreateCharacterController, 2, [0u8; 16]),
        // Entity 3: tall vertical wall at x = 101.5 (box 1x20 => left face at x = 101.0), far from floor [-10, 10].
        // Entity 4: airborne character ball r=0.5 at (100.0, 0.0) pushed diagonally (1.0, -1.0) into wall at x=101.0.
        spawn2d(3), setpos(3, 101.5, 0.0), body(3, 1), collider(3, 1, 1.0, 20.0),
        spawn2d(4), setpos(4, 100.0, 0.0), body(4, 2), collider(4, 0, 0.5, 0.0),
        cmd(CommandType::CreateCharacterController, 4, [0u8; 16]),
    ]);
    e.update(FIXED_DT);

    // Settle entity 2 onto the floor, then walk horizontally across it (grounded, not sliding -> bits 1).
    e.process_commands(&[f2(CommandType::MoveCharacter, 2, 0.0, -0.6)]);
    e.update(FIXED_DT);
    e.process_commands(&[
        f2(CommandType::MoveCharacter, 2, 0.2, 0.0),
        f2(CommandType::MoveCharacter, 4, 1.0, -1.0),
    ]);
    e.update(FIXED_DT);
    assert_eq!(e.character_states(), &[2, 1, 4, 2], "grounded -> bit0 (1); airborne push down wall -> bit1 (2)");
}

#[test]
fn p52_query_filters_sensors_groups_and_exclude() {
    let mut e = world_of(0.0, 0.0, 1.0);
    let mut sensor_flag = [0u8; 16];
    sensor_flag[0] = 1;
    // Entity 1 (at x=5): sensor; Entity 2 (at x=10): solid with membership=0x0001, filter=0x0002;
    // Entity 3 (at x=0): solid enclosing the ray origin (radius 2).
    e.process_commands(&[
        spawn2d(1), setpos(1, 5.0, 0.0), body(1, 1), collider(1, 1, 2.0, 2.0),
        cmd(CommandType::SetColliderSensor, 1, sensor_flag),
        spawn2d(2), setpos(2, 10.0, 0.0), body(2, 1), collider(2, 1, 2.0, 2.0),
        collision_groups(2, 0x0001, 0x0002),
        spawn2d(3), setpos(3, 0.0, 0.0), body(3, 1), collider(3, 0, 2.0, 0.0),
    ]);
    e.update(FIXED_DT);

    // flags = 0 keeps QueryFilter::default() (hits sensor 1).
    assert_eq!(e.physics_raycast(3.0, 0.0, 1.0, 0.0, 20.0, 0, 0, 0), 1);

    // EXCLUDE_SENSORS skips sensor 1 and hits solid 2; overlaps skip sensor 1 too.
    assert_eq!(e.physics_raycast(3.0, 0.0, 1.0, 0.0, 20.0, QUERY_EXCLUDE_SENSORS, 0, 0), 2);
    assert_eq!(e.physics_overlap_aabb(3.0, -2.0, 12.0, 2.0, 0, 0, 0), 2);
    assert_eq!(e.physics_overlap_results(), vec![1, 2]);
    assert_eq!(e.physics_overlap_aabb(3.0, -2.0, 12.0, 2.0, QUERY_EXCLUDE_SENSORS, 0, 0), 1);
    assert_eq!(e.physics_overlap_results(), vec![2]);
    assert_eq!(e.physics_overlap_circle(7.5, 0.0, 5.0, QUERY_EXCLUDE_SENSORS, 0, 0), 1);
    assert_eq!(e.physics_overlap_results(), vec![2]);

    // USE_GROUPS (And mode): entity 2 is (membership=0x0001, filter=0x0002).
    // Query matching it needs (membership=0x0002, filter=0x0001) -> packed (0x0001 << 16) | 0x0002 = 0x0001_0002.
    let match_groups = 0x0001_0002u32;
    let swapped_groups = 0x0002_0001u32;
    assert_eq!(e.physics_raycast(7.0, 0.0, 1.0, 0.0, 10.0, QUERY_USE_GROUPS, match_groups, 0), 2);
    assert_eq!(e.physics_raycast(7.0, 0.0, 1.0, 0.0, 10.0, QUERY_USE_GROUPS, swapped_groups, 0), -1, "swapped halves must miss");
    assert_eq!(e.physics_overlap_aabb(8.0, -2.0, 12.0, 2.0, QUERY_USE_GROUPS, match_groups, 0), 1);
    assert_eq!(e.physics_overlap_aabb(8.0, -2.0, 12.0, 2.0, QUERY_USE_GROUPS, swapped_groups, 0), 0);
    assert_eq!(e.physics_overlap_circle(10.0, 0.0, 2.0, QUERY_USE_GROUPS, match_groups, 0), 1);
    assert_eq!(e.physics_overlap_circle(10.0, 0.0, 2.0, QUERY_USE_GROUPS, swapped_groups, 0), 0);

    // USE_EXCLUDE: solid ray starting inside entity 3 hits 3 at flags=0, skips 3 with exclude=3.
    assert_eq!(e.physics_raycast(0.0, 0.0, 1.0, 0.0, 20.0, 0, 0, 0), 3);
    assert_eq!(e.physics_raycast(0.0, 0.0, 1.0, 0.0, 20.0, QUERY_USE_EXCLUDE | QUERY_EXCLUDE_SENSORS, 0, 3), 2);
    assert_eq!(e.physics_overlap_aabb(-3.0, -3.0, 12.0, 3.0, QUERY_USE_EXCLUDE | QUERY_EXCLUDE_SENSORS, 0, 3), 1);
    assert_eq!(e.physics_overlap_results(), vec![2]);
    assert_eq!(e.physics_overlap_circle(5.0, 0.0, 8.0, QUERY_USE_EXCLUDE | QUERY_EXCLUDE_SENSORS, 0, 3), 1);
    assert_eq!(e.physics_overlap_results(), vec![2]);
    // Excluding a non-existent id must not panic.
    assert_eq!(e.physics_raycast(0.0, 0.0, 1.0, 0.0, 20.0, QUERY_USE_EXCLUDE, 0, 9999), 3);
}

#[test]
fn p53_sensor_teleport_cycles_emit_exact_counts() {
    let mut e = world_of(0.0, 0.0, 1.0);
    let mut sensor_flag = [0u8; 16];
    sensor_flag[0] = 1;
    e.process_commands(&[
        spawn2d(1), setpos(1, 0.0, 0.0), body(1, 1), collider(1, 1, 2.0, 2.0),
        cmd(CommandType::SetColliderSensor, 1, sensor_flag), events(1, 1),
        spawn2d(2), setpos(2, 20.0, 0.0), body(2, 0), collider(2, 0, 0.5, 0.0),
        events(2, 1),
    ]);
    e.update(FIXED_DT);
    assert!(e.physics.frame_collision_events.is_empty());

    const K: usize = 4;
    let mut started = 0;
    let mut stopped = 0;
    for _ in 0..K {
        e.process_commands(&[teleport(2, 0.0, 0.0, 0.0)]);
        e.update(FIXED_DT);
        assert_eq!(e.physics.frame_collision_events.len(), 1);
        let ev = e.physics.frame_collision_events[0];
        assert_eq!((ev.event_type, ev.is_sensor, ev.removed), (0, 1, 0));
        started += 1;

        e.process_commands(&[teleport(2, 20.0, 0.0, 0.0)]);
        e.update(FIXED_DT);
        assert_eq!(e.physics.frame_collision_events.len(), 1);
        let ev = e.physics.frame_collision_events[0];
        assert_eq!((ev.event_type, ev.is_sensor, ev.removed), (1, 1, 0));
        stopped += 1;
    }
    assert_eq!((started, stopped), (K, K));
}

#[test]
fn p54_started_precedes_stopped_in_one_multi_tick_update() {
    let mut e = world_of(0.0, 0.0, 1.0);
    let mut sensor_flag = [0u8; 16];
    sensor_flag[0] = 1;
    // Thin sensor at x=0 (width 0.4 => [-0.2, 0.2]); dynamic ball at x=-2.0 accelerated via impulse across one 6-tick frame.
    e.process_commands(&[
        spawn2d(1), setpos(1, 0.0, 0.0), body(1, 1), collider(1, 1, 0.4, 4.0),
        cmd(CommandType::SetColliderSensor, 1, sensor_flag), events(1, 1),
        spawn2d(2), setpos(2, -2.0, 0.0), body(2, 0), collider(2, 0, 0.2, 0.0),
        events(2, 1),
    ]);
    e.update(FIXED_DT); // create bodies at x=-2.0 first
    e.process_commands(&[f2(CommandType::ApplyImpulse, 2, 4.0, 0.0)]);
    e.update(FIXED_DT * 6.0);
    let evs = &e.physics.frame_collision_events;
    assert_eq!(evs.len(), 2, "must emit exactly Started and Stopped in one multi-tick update, got {:?}", evs);
    assert_eq!(evs[0].event_type, 0, "Started must precede Stopped");
    assert_eq!(evs[1].event_type, 1, "Stopped must follow Started");
}

#[test]
fn p55_queries_see_fresh_bodies_on_zero_tick_frames_c61() {
    let mut e = world_of(0.0, 0.0, 1.0);
    e.process_commands(&[spawn2d(1), setpos(1, 0.0, 0.0), body(1, 1), collider(1, 1, 2.0, 2.0)]);
    e.update(0.0); // C6.1: ensure_physics_queries_fresh flushes staging & BVH even on 0-tick frames
    assert_eq!(e.physics_raycast(-5.0, 0.0, 1.0, 0.0, 20.0, 0, 0, 0), 1);
    assert_eq!(e.physics_overlap_aabb(-2.0, -2.0, 2.0, 2.0, 0, 0, 0), 1);
    assert_eq!(e.physics_overlap_circle(0.0, 0.0, 3.0, 0, 0, 0), 1);

    e.update(FIXED_DT); // Remains consistent after stepping
    assert_eq!(e.physics_raycast(-5.0, 0.0, 1.0, 0.0, 20.0, 0, 0, 0), 1);
    assert_eq!(e.physics_overlap_aabb(-2.0, -2.0, 2.0, 2.0, 0, 0, 0), 1);
    assert_eq!(e.physics_overlap_circle(0.0, 0.0, 3.0, 0, 0, 0), 1);
}

#[test]
fn p56_same_frame_joint_mutations_apply_on_first_step() {
    let mut e = world_of(0.0, 0.0, 1.0);
    let mut j_spring = [0u8; 16];
    j_spring[0..4].copy_from_slice(&10u32.to_le_bytes());
    j_spring[4..8].copy_from_slice(&1u32.to_le_bytes());
    j_spring[8..12].copy_from_slice(&5.0f32.to_le_bytes());

    let mut set_spring = [0u8; 16];
    set_spring[0..4].copy_from_slice(&10u32.to_le_bytes());
    set_spring[4..8].copy_from_slice(&400.0f32.to_le_bytes());
    set_spring[8..12].copy_from_slice(&20.0f32.to_le_bytes());

    let mut set_anchor_a = [0u8; 16];
    set_anchor_a[0..4].copy_from_slice(&10u32.to_le_bytes());
    set_anchor_a[4..8].copy_from_slice(&1.0f32.to_le_bytes());
    set_anchor_a[8..12].copy_from_slice(&2.0f32.to_le_bytes());

    let mut set_anchor_b = [0u8; 16];
    set_anchor_b[0..4].copy_from_slice(&10u32.to_le_bytes());
    set_anchor_b[4..8].copy_from_slice(&(-1.0f32).to_le_bytes());
    set_anchor_b[8..12].copy_from_slice(&(-2.0f32).to_le_bytes());

    let mut set_limits = [0u8; 16];
    set_limits[0..4].copy_from_slice(&10u32.to_le_bytes());
    set_limits[4..8].copy_from_slice(&2.0f32.to_le_bytes());
    set_limits[8..12].copy_from_slice(&8.0f32.to_le_bytes());

    let mut j_rev = [0u8; 16];
    j_rev[0..4].copy_from_slice(&11u32.to_le_bytes());
    j_rev[4..8].copy_from_slice(&1u32.to_le_bytes());

    let mut set_motor = [0u8; 16];
    set_motor[0..4].copy_from_slice(&11u32.to_le_bytes());
    set_motor[4..8].copy_from_slice(&3.5f32.to_le_bytes());
    set_motor[8..12].copy_from_slice(&50.0f32.to_le_bytes());

    e.process_commands(&[
        spawn2d(0), body(0, 0), collider(0, 0, 1.0, 0.0),
        spawn2d(1), setpos(1, 5.0, 0.0), body(1, 0), collider(1, 0, 1.0, 0.0),
        cmd(CommandType::CreateSpringJoint, 0, j_spring),
        cmd(CommandType::SetSpringParams, 0, set_spring),
        cmd(CommandType::SetJointAnchorA, 0, set_anchor_a),
        cmd(CommandType::SetJointAnchorB, 0, set_anchor_b),
        cmd(CommandType::SetJointLimits, 0, set_limits),
        cmd(CommandType::CreateRevoluteJoint, 0, j_rev),
        cmd(CommandType::SetJointMotor, 0, set_motor),
    ]);
    e.update(FIXED_DT);

    use rapier2d::prelude::JointAxis;
    let spring_entry = e.physics.joint_map.get(&10).expect("spring joint created");
    let spring_joint = e.physics.impulse_joint_set.get(spring_entry.handle).unwrap();
    let spring_motor = spring_joint.data.motor(JointAxis::LinX).expect("spring motor");
    assert_eq!(spring_motor.stiffness, 400.0, "same-frame SetSpringParams must apply");
    assert_eq!(spring_motor.damping, 20.0);
    assert_eq!(spring_motor.target_pos, 5.0);
    assert_eq!(spring_joint.data.local_anchor1().x, 1.0);
    assert_eq!(spring_joint.data.local_anchor1().y, 2.0);
    assert_eq!(spring_joint.data.local_anchor2().x, -1.0);
    assert_eq!(spring_joint.data.local_anchor2().y, -2.0);
    let limits = spring_joint.data.limits(JointAxis::LinX).expect("spring limits");
    assert_eq!([limits.min, limits.max], [2.0, 8.0]);

    let rev_entry = e.physics.joint_map.get(&11).expect("revolute joint created");
    let rev_joint = e.physics.impulse_joint_set.get(rev_entry.handle).unwrap();
    let rev_motor = rev_joint.data.motor(JointAxis::AngX).expect("revolute motor");
    assert_eq!(rev_motor.target_vel, 3.5);
    assert_eq!(rev_motor.max_force, 50.0);
}

#[test]
fn p57_same_frame_remove_joint_cancels_pending_joint() {
    let mut e = world_of(0.0, 0.0, 1.0);
    let mut j_rev = [0u8; 16];
    j_rev[0..4].copy_from_slice(&20u32.to_le_bytes());
    j_rev[4..8].copy_from_slice(&1u32.to_le_bytes());
    let mut rm = [0u8; 16];
    rm[0..4].copy_from_slice(&20u32.to_le_bytes());

    e.process_commands(&[
        spawn2d(0), body(0, 0), collider(0, 0, 1.0, 0.0),
        spawn2d(1), setpos(1, 5.0, 0.0), body(1, 0), collider(1, 0, 1.0, 0.0),
        cmd(CommandType::CreateRevoluteJoint, 0, j_rev),
        cmd(CommandType::RemoveJoint, 0, rm),
    ]);
    e.update(FIXED_DT);
    assert!(e.physics.joint_map.is_empty(), "canceled pending joint must not enter joint_map");
    assert_eq!(e.physics.impulse_joint_set.len(), 0, "canceled pending joint must not enter Rapier");
}

#[test]
fn p58_non_finite_or_negative_joint_params_are_rejected() {
    let mut e = world_of(0.0, 0.0, 1.0);
    e.process_commands(&[
        spawn2d(0), body(0, 0), collider(0, 0, 1.0, 0.0),
        spawn2d(1), setpos(1, 5.0, 0.0), body(1, 0), collider(1, 0, 1.0, 0.0),
    ]);
    e.update(FIXED_DT);

    let mk = |jid: u32, p0: f32, p1: f32| {
        let mut buf = [0u8; 16];
        buf[0..4].copy_from_slice(&jid.to_le_bytes());
        buf[4..8].copy_from_slice(&1u32.to_le_bytes());
        buf[8..12].copy_from_slice(&p0.to_le_bytes());
        buf[12..16].copy_from_slice(&p1.to_le_bytes());
        buf
    };
    e.process_commands(&[
        cmd(CommandType::CreateRevoluteJoint, 0, mk(30, f32::NAN, 0.0)),
        cmd(CommandType::CreateRopeJoint, 0, mk(31, f32::NAN, 0.0)),
        cmd(CommandType::CreateRopeJoint, 0, mk(32, -1.0, 0.0)),
        cmd(CommandType::CreateSpringJoint, 0, mk(33, f32::INFINITY, 0.0)),
        cmd(CommandType::CreateSpringJoint, 0, mk(34, -0.5, 0.0)),
    ]);
    e.update(FIXED_DT);
    assert_eq!(e.physics.impulse_joint_set.len(), 0, "invalid joints must be rejected");
    let (x0, y0) = pos_of(&e, 0);
    let (x1, y1) = pos_of(&e, 1);
    assert!(x0.is_finite() && y0.is_finite() && x1.is_finite() && y1.is_finite());
}

// ─────────────────────────────────────────────────────────────────
// Batch C0.4 Task 14: pending forces/impulses on creation + ResetForces + AddTorque.
// ─────────────────────────────────────────────────────────────────

fn linvel_of(e: &Engine, id: u32) -> (f32, f32) {
    let h = e.physics.body_handles[&id];
    let v = e.physics.rigid_body_set[h].linvel();
    (v.x, v.y)
}

fn angvel_of(e: &Engine, id: u32) -> f32 {
    let h = e.physics.body_handles[&id];
    e.physics.rigid_body_set[h].angvel()
}

#[test]
fn p59_same_frame_pending_impulse_force_and_torque_apply_on_first_tick() {
    let mut e = world_of(0.0, 0.0, 1.0);
    e.process_commands(&[
        // Entity 0: impulse in the same frame as Spawn + CreateRigidBody + CreateCollider
        spawn2d(0), setpos(0, 0.0, 0.0), body(0, 0), collider(0, 0, 1.0, 0.0), f2(CommandType::ApplyImpulse, 0, 10.0, 0.0),
        // Entity 1: continuous force in the same frame as Spawn + CreateRigidBody + CreateCollider
        spawn2d(1), setpos(1, 0.0, 50.0), body(1, 0), collider(1, 0, 1.0, 0.0), f2(CommandType::ApplyForce, 1, 20.0, 0.0),
        // Entity 2: angular impulse in the same frame as Spawn + CreateRigidBody + CreateCollider
        spawn2d(2), setpos(2, 0.0, 100.0), body(2, 0), collider(2, 0, 1.0, 0.0), f1(CommandType::ApplyTorque, 2, 5.0),
    ]);

    e.update(FIXED_DT);
    let (vx_imp_1, _) = linvel_of(&e, 0);
    let (vx_frc_1, _) = linvel_of(&e, 1);
    let w_imp_1 = angvel_of(&e, 2);
    assert!(vx_imp_1 > 0.0, "same-frame ApplyImpulse must produce vx > 0 on tick 1, got {vx_imp_1}");
    assert!(pos_of(&e, 0).0 > 0.0, "same-frame ApplyImpulse must advance x on tick 1");
    assert!(vx_frc_1 > 0.0, "same-frame ApplyForce must produce vx > 0 on tick 1, got {vx_frc_1}");
    assert!(w_imp_1 > 0.0, "same-frame ApplyTorque impulse must produce angvel > 0 on tick 1, got {w_imp_1}");

    // Tick 2 with no new commands: impulse stays constant, continuous force keeps accelerating.
    e.update(FIXED_DT);
    let (vx_imp_2, _) = linvel_of(&e, 0);
    let (vx_frc_2, _) = linvel_of(&e, 1);
    let w_imp_2 = angvel_of(&e, 2);
    assert!((vx_imp_2 - vx_imp_1).abs() < 1e-5, "impulse is one-shot: {vx_imp_1} -> {vx_imp_2}");
    assert!(vx_frc_2 > vx_frc_1, "continuous force accelerates on tick 2: {vx_frc_1} -> {vx_frc_2}");
    assert!((w_imp_2 - w_imp_1).abs() < 1e-5, "torque impulse is one-shot: {w_imp_1} -> {w_imp_2}");
}

#[test]
fn p60_reset_forces_stops_acceleration_and_add_torque_differs_from_impulse() {
    let mut e = world_of(0.0, 0.0, 1.0);
    e.process_commands(&[
        spawn2d(0), setpos(0, 0.0, 0.0), body(0, 0), collider(0, 0, 1.0, 0.0),
        f2(CommandType::ApplyForce, 0, 10.0, 0.0),
        f1(CommandType::AddTorque, 0, 5.0),
        // Entity 1: impulse torque vs continuous torque comparison
        spawn2d(1), setpos(1, 0.0, 50.0), body(1, 0), collider(1, 0, 1.0, 0.0),
        f1(CommandType::ApplyTorque, 1, 5.0),
    ]);

    for _ in 0..5 {
        e.update(FIXED_DT);
    }
    let (vx_5, _) = linvel_of(&e, 0);
    let w_cont_5 = angvel_of(&e, 0);
    let w_imp_5 = angvel_of(&e, 1);
    assert!(vx_5 > 0.0, "ApplyForce must accelerate body over 5 ticks, got {vx_5}");
    assert!(w_cont_5 > 0.0, "AddTorque must spin body over 5 ticks, got {w_cont_5}");

    // One more tick without reset: continuous torque keeps accelerating, impulse torque stays constant.
    e.update(FIXED_DT);
    assert!(angvel_of(&e, 0) > w_cont_5, "AddTorque must continue accelerating on tick 6");
    assert!((angvel_of(&e, 1) - w_imp_5).abs() < 1e-5, "ApplyTorque impulse must stay constant");

    // ResetForces stops both force and torque acceleration, preserving current velocity.
    e.process_commands(&[cmd(CommandType::ResetForces, 0, [0u8; 16])]);
    e.update(FIXED_DT);
    let (vx_after_reset, _) = linvel_of(&e, 0);
    let w_after_reset = angvel_of(&e, 0);
    for _ in 0..5 {
        e.update(FIXED_DT);
    }
    let (vx_later, _) = linvel_of(&e, 0);
    let w_later = angvel_of(&e, 0);
    assert!(
        (vx_later - vx_after_reset).abs() < 1e-5,
        "after ResetForces linear velocity must stop accelerating: {vx_after_reset} -> {vx_later}"
    );
    assert!(
        (w_later - w_after_reset).abs() < 1e-5,
        "after ResetForces angular velocity must stop accelerating: {w_after_reset} -> {w_later}"
    );

    // Same-frame ResetForces cancels prior pending ApplyForce/AddTorque, keeps prior ApplyImpulse,
    // and allows subsequent ApplyForce in the same frame.
    e.process_commands(&[
        spawn2d(2), setpos(2, 0.0, 100.0), body(2, 0), collider(2, 0, 1.0, 0.0),
        f2(CommandType::ApplyForce, 2, 10.0, 0.0),
        f1(CommandType::AddTorque, 2, 5.0),
        cmd(CommandType::ResetForces, 2, [0u8; 16]),
        spawn2d(3), setpos(3, 0.0, 150.0), body(3, 0), collider(3, 0, 1.0, 0.0),
        f2(CommandType::ApplyForce, 3, 20.0, 0.0),
        cmd(CommandType::ResetForces, 3, [0u8; 16]),
        f2(CommandType::ApplyForce, 3, 5.0, 0.0),
        spawn2d(4), setpos(4, 0.0, 200.0), body(4, 0), collider(4, 0, 1.0, 0.0),
        f2(CommandType::ApplyImpulse, 4, 10.0, 0.0),
        cmd(CommandType::ResetForces, 4, [0u8; 16]),
    ]);
    e.update(FIXED_DT);
    assert_eq!(linvel_of(&e, 2).0, 0.0, "same-frame ResetForces cancels prior pending ApplyForce");
    assert_eq!(angvel_of(&e, 2), 0.0, "same-frame ResetForces cancels prior pending AddTorque");
    assert!(linvel_of(&e, 3).0 > 0.0, "ApplyForce after ResetForces in same frame still applies");
    assert!(linvel_of(&e, 4).0 > 0.0, "ResetForces does not erase velocity from prior ApplyImpulse");
}

#[test]
fn p61_pending_forces_respect_lifecycle_zero_tick_and_collider_replacement() {
    let mut e = world_of(0.0, 0.0, 1.0);

    // 1. 0-tick frame keeps pending impulse alive until the first fixed tick.
    e.process_commands(&[
        spawn2d(0), setpos(0, 0.0, 0.0), body(0, 0), collider(0, 0, 1.0, 0.0), f2(CommandType::ApplyImpulse, 0, 10.0, 0.0),
    ]);
    e.update(0.0);
    e.update(FIXED_DT);
    assert!(linvel_of(&e, 0).0 > 0.0, "pending impulse must survive a 0-tick frame");

    // 2. DestroyRigidBody + recreate in same batch must NOT inherit old pending forces.
    e.process_commands(&[
        spawn2d(1), setpos(1, 0.0, 50.0), body(1, 0), f2(CommandType::ApplyForce, 1, 100.0, 0.0),
        cmd(CommandType::DestroyRigidBody, 1, [0u8; 16]),
        body(1, 0), collider(1, 0, 1.0, 0.0),
    ]);
    e.update(FIXED_DT);
    assert_eq!(linvel_of(&e, 1).0, 0.0, "DestroyRigidBody must discard pending forces");

    // 3. Despawn + respawn on same id in same batch must NOT leak pending forces.
    e.process_commands(&[
        spawn2d(2), setpos(2, 0.0, 100.0), body(2, 0), f2(CommandType::ApplyForce, 2, 100.0, 0.0),
        despawn(2),
        spawn2d(2), setpos(2, 0.0, 100.0), body(2, 0), collider(2, 0, 1.0, 0.0),
    ]);
    e.update(FIXED_DT);
    assert_eq!(linvel_of(&e, 2).0, 0.0, "DespawnEntity must discard pending forces");

    // 4. Replacing collider on live body + ApplyImpulse in same frame uses the new collider's mass.
    e.process_commands(&[
        spawn2d(3), setpos(3, 0.0, 150.0), body(3, 0), collider(3, 0, 1.0, 0.0),
    ]);
    e.update(FIXED_DT);
    e.process_commands(&[
        collider(3, 0, 2.0, 0.0),
        f2(CommandType::ApplyImpulse, 3, 10.0, 0.0),
    ]);
    e.update(FIXED_DT);
    assert!(linvel_of(&e, 3).0 > 0.0, "ApplyImpulse alongside collider replacement must apply once collider attaches");
}

// ─────────────────────────────────────────────────────────────────
// Batch C0.4 Task 15: CC collision_groups, pending_joint_overrides leak,
// query bounds/finiteness validation, orphan CreateCollider, removed_colliders cap.
// ─────────────────────────────────────────────────────────────────

#[test]
fn p62_character_controller_respects_collision_groups() {
    let mut e = world_of(0.0, 0.0, 1.0);
    // Entity 1 (CC): membership 0x0001, filter 0x0002 at (0, 0), radius 0.5.
    // Entity 2 (excluded wall): membership 0x0004, filter 0x0001 at (2, 0), width 1.0.
    // Entity 3 (matching wall): membership 0x0002, filter 0x0001 at (6, 0), width 1.0.
    e.process_commands(&[
        spawn2d(1), setpos(1, 0.0, 0.0), body(1, 2), collider(1, 0, 0.5, 0.0),
        collision_groups(1, 0x0001, 0x0002),
        cmd(CommandType::CreateCharacterController, 1, [0u8; 16]),
        spawn2d(2), setpos(2, 2.0, 0.0), body(2, 1), collider(2, 1, 1.0, 10.0),
        collision_groups(2, 0x0004, 0x0001),
        spawn2d(3), setpos(3, 6.0, 0.0), body(3, 1), collider(3, 1, 1.0, 10.0),
        collision_groups(3, 0x0002, 0x0001),
    ]);
    e.update(FIXED_DT);

    // Move across the excluded wall at x=2.0 -> must pass through without stopping at x=1.0.
    e.process_commands(&[f2(CommandType::MoveCharacter, 1, 3.0, 0.0)]);
    e.update(FIXED_DT);
    let (x1, _) = pos_of(&e, 1);
    assert!(
        x1 > 2.5,
        "CC with filter 0x0002 must pass through wall in group 0x0004, got x={x1}"
    );

    // Move into the matching wall at x=6.0 (left face 5.5 - radius 0.5 = 5.0) -> must collide and stop.
    e.process_commands(&[f2(CommandType::MoveCharacter, 1, 4.0, 0.0)]);
    e.update(FIXED_DT);
    let (x2, _) = pos_of(&e, 1);
    assert!(
        (4.9..=5.05).contains(&x2),
        "CC with filter 0x0002 must stop against wall in group 0x0002 near x=5.0, got x={x2}"
    );
}

#[test]
fn p63_orphan_pending_joint_does_not_leak_pending_joint_overrides() {
    let mut e = world_of(0.0, 0.0, 1.0);
    let mut j_rev = [0u8; 16];
    j_rev[0..4].copy_from_slice(&42u32.to_le_bytes());
    j_rev[4..8].copy_from_slice(&1u32.to_le_bytes());

    let mut motor = [0u8; 16];
    motor[0..4].copy_from_slice(&42u32.to_le_bytes());
    motor[4..8].copy_from_slice(&3.0f32.to_le_bytes());
    motor[8..12].copy_from_slice(&20.0f32.to_le_bytes());

    let mut j_spring = [0u8; 16];
    j_spring[0..4].copy_from_slice(&43u32.to_le_bytes());
    j_spring[4..8].copy_from_slice(&2u32.to_le_bytes());
    j_spring[8..12].copy_from_slice(&1.0f32.to_le_bytes());

    let mut spring = [0u8; 16];
    spring[0..4].copy_from_slice(&43u32.to_le_bytes());
    spring[4..8].copy_from_slice(&100.0f32.to_le_bytes());
    spring[8..12].copy_from_slice(&5.0f32.to_le_bytes());

    // Entity 1 and 3 are spawned without rigid bodies.
    e.process_commands(&[
        spawn2d(0), body(0, 0), collider(0, 0, 1.0, 0.0),
        spawn2d(1),
        spawn2d(2), body(2, 0), collider(2, 0, 1.0, 0.0),
        spawn2d(3),
        cmd(CommandType::CreateRevoluteJoint, 0, j_rev),
        cmd(CommandType::SetJointMotor, 0, motor),
        cmd(CommandType::CreateSpringJoint, 3, j_spring),
        cmd(CommandType::SetSpringParams, 3, spring),
    ]);
    assert_eq!(e.physics.pending_joints.len(), 2);
    assert_eq!(e.physics.pending_joint_overrides.len(), 2);

    e.update(FIXED_DT);
    assert!(e.physics.pending_joints.is_empty());
    assert!(
        e.physics.pending_joint_overrides.is_empty(),
        "pending_joint_overrides must be drained even when an endpoint body is missing"
    );
    assert!(e.physics.joint_map.is_empty());
    assert!(e.physics.impulse_joint_set.is_empty());
}

#[test]
fn p64_spatial_queries_reject_invalid_bounds_and_non_finite_inputs() {
    let mut e = world_of(0.0, 0.0, 1.0);
    e.process_commands(&[
        spawn2d(1), setpos(1, 0.0, 0.0), body(1, 1), collider(1, 1, 4.0, 4.0),
    ]);
    e.update(FIXED_DT);

    // Baseline valid queries hit entity 1.
    assert_eq!(e.physics_raycast(-5.0, 0.0, 1.0, 0.0, 20.0, 0, 0, 0), 1);
    assert_eq!(e.physics_overlap_aabb(-3.0, -3.0, 3.0, 3.0, 0, 0, 0), 1);
    assert_eq!(e.physics_overlap_results(), vec![1]);
    assert_eq!(e.physics_overlap_circle(0.0, 0.0, 2.0, 0, 0, 0), 1);
    assert_eq!(e.physics_overlap_results(), vec![1]);

    // Invalid raycasts return -1 without panicking.
    assert_eq!(e.physics_raycast(f32::NAN, 0.0, 1.0, 0.0, 20.0, 0, 0, 0), -1);
    assert_eq!(e.physics_raycast(0.0, f32::INFINITY, 1.0, 0.0, 20.0, 0, 0, 0), -1);
    assert_eq!(e.physics_raycast(0.0, 0.0, f32::NAN, 0.0, 20.0, 0, 0, 0), -1);
    assert_eq!(e.physics_raycast(0.0, 0.0, 1.0, 0.0, -1.0, 0, 0, 0), -1);
    assert_eq!(e.physics_raycast(0.0, 0.0, 1.0, 0.0, f32::NAN, 0, 0, 0), -1);
    assert_eq!(e.physics_raycast(0.0, 0.0, 0.0, 0.0, 20.0, 0, 0, 0), -1);

    // Invalid overlap_aabb clears overlap_results and returns 0 without panicking.
    assert_eq!(e.physics_overlap_aabb(-3.0, -3.0, 3.0, 3.0, 0, 0, 0), 1);
    assert_eq!(e.physics_overlap_aabb(5.0, -3.0, -5.0, 3.0, 0, 0, 0), 0);
    assert!(e.physics_overlap_results().is_empty());

    assert_eq!(e.physics_overlap_aabb(-3.0, -3.0, 3.0, 3.0, 0, 0, 0), 1);
    assert_eq!(e.physics_overlap_aabb(-3.0, 5.0, 3.0, -5.0, 0, 0, 0), 0);
    assert!(e.physics_overlap_results().is_empty());

    assert_eq!(e.physics_overlap_aabb(-3.0, -3.0, 3.0, 3.0, 0, 0, 0), 1);
    assert_eq!(e.physics_overlap_aabb(f32::NAN, -3.0, 3.0, 3.0, 0, 0, 0), 0);
    assert!(e.physics_overlap_results().is_empty());

    assert_eq!(e.physics_overlap_aabb(-3.0, -3.0, 3.0, 3.0, 0, 0, 0), 1);
    assert_eq!(e.physics_overlap_aabb(-3.0, -3.0, f32::INFINITY, 3.0, 0, 0, 0), 0);
    assert!(e.physics_overlap_results().is_empty());

    // Invalid overlap_circle clears overlap_results and returns 0 without panicking.
    for (cx, cy, r) in [
        (0.0, 0.0, f32::NAN),
        (0.0, 0.0, f32::INFINITY),
        (0.0, 0.0, -1.0),
        (0.0, 0.0, 0.0),
        (f32::NAN, 0.0, 2.0),
        (0.0, f32::NEG_INFINITY, 2.0),
    ] {
        assert_eq!(e.physics_overlap_circle(0.0, 0.0, 2.0, 0, 0, 0), 1);
        assert_eq!(e.physics_overlap_circle(cx, cy, r, 0, 0, 0), 0);
        assert!(e.physics_overlap_results().is_empty());
    }

    // Valid queries continue working afterwards.
    assert_eq!(e.physics_raycast(-5.0, 0.0, 1.0, 0.0, 20.0, 0, 0, 0), 1);
    assert_eq!(e.physics_overlap_aabb(-3.0, -3.0, 3.0, 3.0, 0, 0, 0), 1);
    assert_eq!(e.physics_overlap_circle(0.0, 0.0, 2.0, 0, 0, 0), 1);
}

#[test]
fn p65_orphan_create_collider_increments_rejected_command_count() {
    let mut e = world_of(0.0, 0.0, 1.0);
    let mut seg = [0u8; 16];
    seg[0..4].copy_from_slice(&(-1.0f32).to_le_bytes());
    seg[8..12].copy_from_slice(&1.0f32.to_le_bytes());
    e.process_commands(&[
        spawn2d(0),
        collider(0, 0, 1.0, 0.0),
        spawn2d(1),
        cmd(CommandType::CreateSegmentCollider, 1, seg),
    ]);
    let before = e.rejected_command_count();
    e.update(FIXED_DT);

    assert_eq!(e.physics.collider_set.len(), 0);
    assert!(e.physics.pending_colliders.is_empty());
    assert_eq!(
        e.rejected_command_count(),
        before + 2,
        "orphan CreateCollider / CreateSegmentCollider without a rigid body must increment rejected_command_count"
    );
}

#[test]
fn p66_removed_colliders_are_capped_when_stepped_zero_ticks() {
    let mut e = world_of(0.0, 0.0, 1.0);
    const TOTAL: u32 = 1500;
    let mut spawn_cmds = Vec::with_capacity(TOTAL as usize * 4);
    for id in 0..TOTAL {
        spawn_cmds.push(spawn2d(id));
        spawn_cmds.push(setpos(id, id as f32 * 10.0, 0.0));
        spawn_cmds.push(body(id, 1));
        spawn_cmds.push(collider(id, 0, 0.5, 0.0));
    }
    e.process_commands(&spawn_cmds);
    e.update(FIXED_DT);
    assert_eq!(e.physics.collider_set.len(), TOTAL as usize);

    // Despawn all 1500 colliders across zero-tick updates; removed_colliders and
    // collider_to_entity must stay bounded instead of growing unboundedly.
    for chunk_start in (0..TOTAL).step_by(100) {
        let despawns: Vec<Command> = (chunk_start..chunk_start + 100).map(despawn).collect();
        e.process_commands(&despawns);
        e.update(0.0);
    }

    assert!(e.physics.collider_set.is_empty());
    assert!(
        e.physics.removed_colliders.len() <= 1024,
        "removed_colliders must be capped on zero-tick frames, got {}",
        e.physics.removed_colliders.len()
    );
    assert!(
        e.physics.collider_to_entity.len() <= 1024,
        "collider_to_entity stale entries must be evicted with removed_colliders cap, got {}",
        e.physics.collider_to_entity.len()
    );

    // Next real step drains whatever remained inside the cap.
    e.update(FIXED_DT);
    assert!(e.physics.removed_colliders.is_empty());
    assert!(e.physics.collider_to_entity.is_empty());
}

// ── C6.1: Zero-tick query freshness, O(1) despawn w/ joints, and 10k perf ──

#[test]
fn c61_zero_tick_query_after_spawn_and_teleport() {
    let mut e = Engine::new();
    // Spawn & attach body+collider without calling e.update().
    e.process_commands(&[
        spawn2d(42),
        setpos(42, 5.0, 0.0),
        body(42, 1),
        collider(42, 0, 1.0, 0.0),
    ]);

    // Raycast on 0-tick frame must hit entity 42 immediately.
    let hit = e.physics_raycast(0.0, 0.0, 1.0, 0.0, 20.0, 0, 0, 0);
    assert_eq!(hit, 42, "0-tick raycast should see freshly spawned entity");
    assert_eq!(e.physics_overlap_circle(5.0, 0.0, 0.5, 0, 0, 0), 1);

    // Teleport on 0-tick frame must move collider immediately for queries.
    let mut tp = [0u8; 16];
    tp[0..4].copy_from_slice(&12.0f32.to_le_bytes());
    tp[4..8].copy_from_slice(&0.0f32.to_le_bytes());
    tp[8..12].copy_from_slice(&0.0f32.to_le_bytes());
    e.process_commands(&[cmd(CommandType::TeleportBody, 42, tp)]);

    assert_eq!(e.physics_overlap_circle(5.0, 0.0, 0.5, 0, 0, 0), 0);
    assert_eq!(e.physics_overlap_circle(12.0, 0.0, 0.5, 0, 0, 0), 1);
    let hit2 = e.physics_raycast(0.0, 0.0, 1.0, 0.0, 20.0, 0, 0, 0);
    assert_eq!(hit2, 42);
    assert!((e.physics.raycast_result[0] - 11.0).abs() < 0.05);
}

#[test]
fn c61_o1_despawn_with_500_joints() {
    let mut e = Engine::new();
    let mut cmds = Vec::with_capacity(501 * 5);
    cmds.push(spawn2d(1));
    cmds.push(setpos(1, 0.0, 0.0));
    cmds.push(body(1, 1));
    cmds.push(collider(1, 0, 0.5, 0.0));

    for i in 2..=501u32 {
        cmds.push(spawn2d(i));
        cmds.push(setpos(i, i as f32 * 2.0, 0.0));
        cmds.push(body(i, 0));
        cmds.push(collider(i, 0, 0.5, 0.0));
        let mut jp = [0u8; 16];
        jp[0..4].copy_from_slice(&i.to_le_bytes());
        jp[4..8].copy_from_slice(&i.to_le_bytes());
        cmds.push(cmd(CommandType::CreateFixedJoint, 1, jp));
    }
    e.process_commands(&cmds);
    e.update(FIXED_DT);
    assert_eq!(e.physics.joint_map.len(), 500);
    assert_eq!(e.physics.entity_joints.get(&1).map(Vec::len), Some(500));

    // Despawn hub entity 1: all 500 joints and both endpoint indices must clear cleanly.
    e.process_commands(&[despawn(1)]);
    assert!(e.physics.joint_map.is_empty());
    assert!(e.physics.entity_joints.is_empty());
    assert!(e.physics.entity_pending_joints.is_empty());
}

#[test]
#[ignore]
fn c61_bench_10k_static_kinematic_awake() {
    let mut e = Engine::new();
    const STATIC: u32 = 9000;
    const KIN: u32 = 500;
    const DYN: u32 = 500;
    let mut cmds = Vec::with_capacity((STATIC + KIN + DYN) as usize * 4);
    for id in 1..=STATIC {
        cmds.push(spawn2d(id));
        cmds.push(setpos(id, (id % 100) as f32 * 4.0, (id / 100) as f32 * 4.0));
        cmds.push(body(id, 1));
        cmds.push(collider(id, 0, 0.4, 0.0));
    }
    for i in 0..KIN {
        let id = STATIC + 1 + i;
        cmds.push(spawn2d(id));
        cmds.push(setpos(id, i as f32 * 3.0, -20.0));
        cmds.push(body(id, 2));
        cmds.push(collider(id, 0, 0.4, 0.0));
    }
    for i in 0..DYN {
        let id = STATIC + KIN + 1 + i;
        cmds.push(spawn2d(id));
        cmds.push(setpos(id, i as f32 * 3.0, -40.0));
        cmds.push(body(id, 0));
        cmds.push(collider(id, 0, 0.4, 0.0));
    }
    e.process_commands(&cmds);
    e.update(FIXED_DT);
    let t0 = std::time::Instant::now();
    for _ in 0..20 {
        e.update(FIXED_DT);
    }
    let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
    println!(
        "c61_bench_10k: 20 ticks = {:.2} ms ({:.2} ms/tick), kin={}, bodies={}",
        elapsed_ms,
        elapsed_ms / 20.0,
        e.physics.kinematic_bodies.len(),
        e.physics.body_count(),
    );
    assert_eq!(e.physics.kinematic_bodies.len(), KIN as usize);
    assert_eq!(e.physics.body_count(), STATIC + KIN + DYN);
}

// ── C6.2 Rapier2D 2.0 integration tests ─────────────────────────────────────

fn cmd_raw(cmd_type: CommandType, entity_id: u32, payload: [u8; 16]) -> Command {
    Command {
        cmd_type,
        entity_id,
        payload,
    }
}

fn set_gravity(gx: f32, gy: f32) -> Command {
    let mut p = [0u8; 16];
    p[0..4].copy_from_slice(&gx.to_le_bytes());
    p[4..8].copy_from_slice(&gy.to_le_bytes());
    cmd_raw(CommandType::SetGravity, 0, p)
}

fn read_f32_le(buf: &[u8], off: usize) -> f32 {
    f32::from_le_bytes(buf[off..off + 4].try_into().unwrap())
}

fn read_u32_le(buf: &[u8], off: usize) -> u32 {
    u32::from_le_bytes(buf[off..off + 4].try_into().unwrap())
}

fn set_linvel(id: u32, vx: f32, vy: f32) -> Command {
    let mut p = [0u8; 16];
    p[0..4].copy_from_slice(&vx.to_le_bytes());
    p[4..8].copy_from_slice(&vy.to_le_bytes());
    cmd_raw(CommandType::SetLinearVelocity, id, p)
}

fn set_angvel(id: u32, av: f32) -> Command {
    let mut p = [0u8; 16];
    p[0..4].copy_from_slice(&av.to_le_bytes());
    cmd_raw(CommandType::SetAngularVelocity, id, p)
}

fn set_locked_axes(id: u32, bits: u8) -> Command {
    let mut p = [0u8; 16];
    p[0] = bits;
    cmd_raw(CommandType::SetLockedAxes, id, p)
}

#[allow(clippy::too_many_arguments)]
fn collider_ex_cmd(
    id: u32,
    shape_kind: u8,
    flags: u8,
    active_events: u8,
    is_sensor: bool,
    p0: f32,
    p1: f32,
    aux: f32,
) -> Command {
    let mut p = [0u8; 16];
    p[0] = shape_kind;
    p[1] = flags;
    p[2] = active_events;
    p[3] = u8::from(is_sensor);
    p[4..8].copy_from_slice(&p0.to_le_bytes());
    p[8..12].copy_from_slice(&p1.to_le_bytes());
    p[12..16].copy_from_slice(&aux.to_le_bytes());
    cmd_raw(CommandType::CreateColliderEx, id, p)
}

fn collider_mat_ex(id: u32, op: u8, b1: u8, col_idx: u16, f0: f32, f1: f32, f2: f32) -> Command {
    let mut p = [0u8; 16];
    p[0] = op;
    p[1] = b1;
    p[2..4].copy_from_slice(&col_idx.to_le_bytes());
    p[4..8].copy_from_slice(&f0.to_le_bytes());
    p[8..12].copy_from_slice(&f1.to_le_bytes());
    p[12..16].copy_from_slice(&f2.to_le_bytes());
    cmd_raw(CommandType::SetColliderMaterialEx, id, p)
}

fn joint_ex_cmd(a: u32, joint_id: u32, b: u32, kind: u8, param0: f32) -> Command {
    let mut p = [0u8; 16];
    p[0..4].copy_from_slice(&joint_id.to_le_bytes());
    p[4..8].copy_from_slice(&b.to_le_bytes());
    p[8] = kind;
    p[12..16].copy_from_slice(&param0.to_le_bytes());
    cmd_raw(CommandType::CreateJointEx, a, p)
}

fn set_joint_ex_cmd(joint_id: u32, op: u8, b1: u8, b2: u8, f0: f32, f1: f32) -> Command {
    let mut p = [0u8; 16];
    p[0..4].copy_from_slice(&joint_id.to_le_bytes());
    p[4] = op;
    p[5] = b1;
    p[6] = b2;
    p[8..12].copy_from_slice(&f0.to_le_bytes());
    p[12..16].copy_from_slice(&f1.to_le_bytes());
    cmd_raw(CommandType::SetJointEx, 0, p)
}

fn set_groups32(id: u32, membership: u32, filter: u32, solver: bool) -> Command {
    let mut p = [0u8; 16];
    p[0..4].copy_from_slice(&membership.to_le_bytes());
    p[4..8].copy_from_slice(&filter.to_le_bytes());
    cmd_raw(
        if solver {
            CommandType::SetSolverGroups32
        } else {
            CommandType::SetCollisionGroups32
        },
        id,
        p,
    )
}

#[test]
fn c62_kinematic_velocity_and_body_state() {
    let mut e = Engine::new();
    let mut imp_x = [0u8; 16];
    imp_x[0..4].copy_from_slice(&50.0f32.to_le_bytes());
    imp_x[4..8].copy_from_slice(&3.0f32.to_le_bytes());

    e.process_commands(&[
        spawn2d(1),
        setpos(1, 0.0, 0.0),
        body(1, 3), // KinematicVelocityBased
        collider(1, 0, 0.5, 0.0),
        set_linvel(1, 10.0, 0.0),
        set_angvel(1, 2.0),
        spawn2d(2),
        setpos(2, 0.0, 5.0),
        body(2, 0),
        collider(2, 1, 1.0, 1.0),
        set_locked_axes(2, 0x01 | 0x04), // lock X and Rotation
        cmd_raw(CommandType::ApplyImpulse, 2, imp_x),
    ]);
    for _ in 0..10 {
        e.update(FIXED_DT);
    }
    assert_eq!(e.physics_body_state(1), 1);
    assert_eq!(read_f32_le(&e.physics.query_buf, 28), 3.0);
    assert!((read_f32_le(&e.physics.query_buf, 0) - 10.0).abs() < 1e-3);
    assert!((read_f32_le(&e.physics.query_buf, 8) - 2.0).abs() < 1e-3);
    let s1 = e.store.slot_of(1).unwrap();
    assert!(e.store.pos(s1)[0] > 1.0, "kinematic-vel body should move +X");
    let s2 = e.store.slot_of(2).unwrap();
    assert!(e.store.pos(s2)[0].abs() < 1e-4, "locked X should prevent X motion");
}

#[test]
fn c62_apply_force_impulse_at_point_and_mass_props_and_body_flags() {
    let mut e = Engine::new();
    e.process_commands(&[set_gravity(0.0, 0.0)]);
    e.process_commands(&[
        spawn2d(1),
        setpos(1, 0.0, 0.0),
        body(1, 0),
        collider(1, 1, 2.0, 2.0),
    ]);
    e.update(FIXED_DT);
    assert_eq!(e.physics_body_state(1), 1);
    let base_mass = read_f32_le(&e.physics.query_buf, 12);

    let mut imp = [0u8; 16];
    imp[0..4].copy_from_slice(&0.0f32.to_le_bytes());
    imp[4..8].copy_from_slice(&20.0f32.to_le_bytes());
    imp[8..12].copy_from_slice(&1.0f32.to_le_bytes()); // off-center +X
    imp[12..16].copy_from_slice(&0.0f32.to_le_bytes());

    let mut mprops = [0u8; 16];
    mprops[0..4].copy_from_slice(&10.0f32.to_le_bytes()); // +10 mass
    mprops[12..16].copy_from_slice(&5.0f32.to_le_bytes()); // +5 inertia

    let mut dom = [0u8; 16];
    dom[0] = 3; // dominanceGroup
    dom[1] = 4;

    e.process_commands(&[
        cmd_raw(CommandType::SetAdditionalMassProperties, 1, mprops),
        cmd_raw(CommandType::ApplyImpulseAtPoint, 1, imp),
        cmd_raw(CommandType::SetBodyFlags, 1, dom),
    ]);
    e.update(FIXED_DT);
    assert_eq!(e.physics_body_state(1), 1);
    let new_mass = read_f32_le(&e.physics.query_buf, 12);
    assert!(new_mass > base_mass + 9.0, "expected added mass, base={base_mass}, new={new_mass}");
    let angvel = read_f32_le(&e.physics.query_buf, 8);
    assert!(angvel.abs() > 0.1, "off-center impulse should induce angular velocity: {angvel}");

    // sleep / wakeUp / enabled flags
    let mut sleep_p = [0u8; 16];
    sleep_p[0] = 1;
    sleep_p[1] = 0; // sleep
    e.process_commands(&[cmd_raw(CommandType::SetBodyFlags, 1, sleep_p)]);
    e.physics_body_state(1);
    assert_eq!(read_f32_le(&e.physics.query_buf, 20), 1.0);
    sleep_p[1] = 1; // wake
    e.process_commands(&[cmd_raw(CommandType::SetBodyFlags, 1, sleep_p)]);
    e.physics_body_state(1);
    assert_eq!(read_f32_le(&e.physics.query_buf, 20), 0.0);
    let mut dis_p = [0u8; 16];
    dis_p[0] = 2;
    dis_p[1] = 0;
    e.process_commands(&[cmd_raw(CommandType::SetBodyFlags, 1, dis_p)]);
    e.physics_body_state(1);
    assert_eq!(read_f32_le(&e.physics.query_buf, 24), 0.0);
}

#[test]
fn c62_multi_collider_and_extended_shapes() {
    use hyperion_core::physics_ext::*;
    let mut e = Engine::new();
    let mut poly_extra = Vec::new();
    for (x, y) in [(-1.0f32, -1.0f32), (1.0, -1.0), (0.0, 1.5)] {
        poly_extra.extend_from_slice(&x.to_le_bytes());
        poly_extra.extend_from_slice(&y.to_le_bytes());
    }
    let mut hf_extra = Vec::new();
    for h in [0.0f32, 0.5, 0.0, 0.2] {
        hf_extra.extend_from_slice(&h.to_le_bytes());
    }
    let mut cmp_extra = Vec::new();
    for ox in [-1.0f32, 1.0f32] {
        let mut rec = [0u8; 24];
        rec[0] = SHAPE_CIRCLE;
        rec[4..8].copy_from_slice(&ox.to_le_bytes());
        rec[16..20].copy_from_slice(&0.5f32.to_le_bytes());
        cmp_extra.extend_from_slice(&rec);
    }

    e.process_commands_with_extra(
        &[
            spawn2d(1),
            body(1, 1),
            collider_ex_cmd(1, SHAPE_ROUND_CUBOID, 0, 0, false, 2.0, 1.0, 0.0),
            collider_ex_cmd(1, SHAPE_CONVEX_POLYGON, COLLIDER_EX_APPEND, 0, false, 0.0, 0.0, 0.0),
            spawn2d(2),
            setpos(2, 10.0, 0.0),
            collider_ex_cmd(2, SHAPE_HEIGHT_FIELD, COLLIDER_EX_STANDALONE, 0, false, 4.0, 1.0, 0.0),
            spawn2d(3),
            setpos(3, 20.0, 0.0),
            body(3, 1),
            collider_ex_cmd(3, SHAPE_COMPOUND, 0, 0, false, 0.0, 0.0, 0.0),
            spawn2d(4),
            setpos(4, 30.0, 0.0),
            body(4, 1),
            collider_ex_cmd(4, SHAPE_POLYLINE, 0, 0, false, 0.0, 0.0, 0.0),
        ],
        &[
            vec![],
            vec![],
            0.1f32.to_le_bytes().to_vec(),
            poly_extra,
            vec![],
            vec![],
            hf_extra,
            vec![],
            vec![],
            vec![],
            cmp_extra,
            vec![],
            vec![],
            vec![],
            [-1.0f32, 0.0, 1.0, 0.0].iter().flat_map(|v| v.to_le_bytes()).collect(),
        ],
    );
    e.update(FIXED_DT);
    assert_eq!(e.physics.entity_colliders[&1].len(), 2, "entity 1 should have 2 attached colliders");
    assert_eq!(e.physics.entity_colliders[&2].len(), 1, "standalone heightfield inserted");
    assert_eq!(e.physics.entity_colliders[&3].len(), 1, "compound collider inserted");
    assert_eq!(e.physics.entity_colliders[&4].len(), 1, "polyline collider inserted");

    // Despawning standalone collider entity must remove its collider from Rapier.
    let col_before = e.physics.collider_set.len();
    e.process_commands(&[despawn(2)]);
    assert_eq!(e.physics.collider_set.len(), col_before - 1, "standalone collider leaked on despawn");
}

#[test]
fn c62_physics_hooks_one_way_and_conveyor() {
    use hyperion_core::physics_ext::*;
    // 1. One-way platform: ball moving UP from below passes through, then lands on top coming DOWN.
    let mut e = Engine::new();
    e.process_commands(&[set_gravity(0.0, -9.81)]);
    e.process_commands(&[
        spawn2d(1),
        setpos(1, 0.0, 0.0),
        body(1, 1),
        collider_ex_cmd(1, SHAPE_BOX, COLLIDER_EX_ONE_WAY, 0, false, 10.0, 0.4, std::f32::consts::FRAC_PI_2),
        spawn2d(2),
        setpos(2, 0.0, -1.5),
        body(2, 0),
        collider(2, 0, 0.4, 0.0),
        set_linvel(2, 0.0, 10.0),
    ]);
    let mut max_y = -10.0f32;
    for _ in 0..160 {
        e.update(FIXED_DT);
        let s = e.store.slot_of(2).unwrap();
        max_y = max_y.max(e.store.pos(s)[1]);
    }
    let final_y = e.store.pos(e.store.slot_of(2).unwrap())[1];
    assert!(max_y > 1.5, "ball should pass UP through one-way platform: max_y={max_y}");
    assert!(final_y > 0.3 && final_y < 1.2, "ball should land on TOP of one-way platform: final_y={final_y}");

    // 2. Conveyor belt works under BOTH spawn orders (conveyor-first and ball-first).
    for conveyor_first in [true, false] {
        let mut ce = Engine::new();
        ce.process_commands(&[set_gravity(0.0, -9.81)]);
        let conv = vec![
            spawn2d(10),
            setpos(10, 0.0, 0.0),
            body(10, 1),
            collider_ex_cmd(10, SHAPE_BOX, COLLIDER_EX_CONVEYOR, 0, false, 40.0, 1.0, 5.0),
            collider_mat_ex(10, 0, 0, 0, 1.0, 0.0, 0.0), // high friction
        ];
        let ball = vec![
            spawn2d(20),
            setpos(20, 0.0, 1.2),
            body(20, 0),
            collider(20, 1, 1.0, 1.0),
            collider_mat_ex(20, 0, 0, 0, 1.0, 0.0, 0.0),
        ];
        if conveyor_first {
            ce.process_commands(&conv);
            ce.process_commands(&ball);
        } else {
            ce.process_commands(&ball);
            ce.process_commands(&conv);
        }
        for _ in 0..60 {
            ce.update(FIXED_DT);
        }
        let x = ce.store.pos(ce.store.slot_of(20).unwrap())[0];
        assert!(x > 0.5, "conveyor_first={conveyor_first}: box should move +X, got x={x}");
    }
}

#[test]
fn c62_detailed_contacts_and_32bit_groups() {
    use hyperion_core::physics_ext::*;
    let mut e = Engine::new();
    e.process_commands(&[set_gravity(0.0, -20.0)]);
    e.process_commands(&[
        spawn2d(1),
        setpos(1, 0.0, 0.0),
        body(1, 1),
        collider(1, 1, 10.0, 1.0),
        collider_mat_ex(1, 10, 0x03, 0, 0.0, 0.0, 0.0), // collision + force events
        spawn2d(2),
        setpos(2, 0.0, 1.2),
        body(2, 0),
        collider(2, 0, 0.5, 0.0),
        collider_mat_ex(2, 10, 0x03, 0, 0.0, 0.0, 0.0),
        // High-bit 32-bit group filter (>15) — entities 3 & 4 share bit 20 so collide? Wait: 3 has bit 20, 4 has bit 21 -> no collision.
        spawn2d(3),
        setpos(3, 50.0, 0.0),
        body(3, 1),
        collider(3, 1, 10.0, 1.0),
        set_groups32(3, 1 << 20, 1 << 20, false),
        spawn2d(4),
        setpos(4, 50.0, 1.2),
        body(4, 0),
        collider(4, 0, 0.5, 0.0),
        set_groups32(4, 1 << 21, 1 << 21, false),
    ]);
    let mut saw_contact = false;
    let mut saw_delim = false;
    for _ in 0..40 {
        e.update(FIXED_DT);
        for c in &e.physics.frame_detailed_contacts {
            if c.flags & DETAILED_FLAG_TICK_DELIMITER != 0 {
                saw_delim = true;
            } else if c.flags & DETAILED_FLAG_STARTED != 0 {
                saw_contact = true;
                // World-space contact point must be near (0, 0.5), NOT local (0, 0.5) far away if entity moved.
                assert!(c.py.abs() < 2.0, "expected world-space contact near floor, got ({}, {})", c.px, c.py);
            }
        }
    }
    assert!(saw_contact && saw_delim, "expected detailed contact + tick delimiter");
    let y4 = e.store.pos(e.store.slot_of(4).unwrap())[1];
    assert!(y4 < 0.0, "entities on disjoint 32-bit groups (>15) should pass through: y4={y4}");
}

#[test]
fn c62_extended_queries() {
    use hyperion_core::physics_ext::*;
    let mut e = Engine::new();
    e.process_commands(&[set_gravity(0.0, 0.0)]);
    e.process_commands(&[
        spawn2d(1),
        setpos(1, 10.0, 0.0),
        body(1, 1), // fixed
        collider(1, 1, 2.0, 2.0),
        spawn2d(2),
        setpos(2, 20.0, 0.0),
        body(2, 0), // dynamic
        collider(2, 1, 2.0, 2.0),
        spawn2d(3),
        setpos(3, 30.0, 0.0),
        body(3, 2), // kinematic
        collider(3, 0, 1.0, 0.0),
    ]);
    // 0-tick fresh query!
    let n = e.physics_raycast_all(0.0, 0.0, 1.0, 0.0, 50.0, 0, 0, 0);
    assert_eq!(n, 3);
    let ids = [
        read_u32_le(&e.physics.query_buf, 0),
        read_u32_le(&e.physics.query_buf, 16),
        read_u32_le(&e.physics.query_buf, 32),
    ];
    assert_eq!(ids, [1, 2, 3]);
    assert!(read_f32_le(&e.physics.query_buf, 4) < read_f32_le(&e.physics.query_buf, 20));

    // Exclude fixed + kinematic -> only dynamic (2)
    let n_dyn = e.physics_raycast_all(
        0.0, 0.0, 1.0, 0.0, 50.0,
        QUERY_FLAG_EXCLUDE_FIXED | QUERY_FLAG_EXCLUDE_KINEMATIC,
        0, 0,
    );
    assert_eq!(n_dyn, 1);
    assert_eq!(read_u32_le(&e.physics.query_buf, 0), 2);

    // cast_shape
    assert_eq!(e.physics_cast_shape(SHAPE_CIRCLE, 0.0, 0.0, 0.0, 0.5, 0.0, 1.0, 0.0, 20.0, 0, 0, 0), 1);

    // project_point (inside entity 1, solid=true -> dist 0, is_inside=1)
    assert_eq!(e.physics_project_point(10.0, 0.0, true, 0, 0, 0), 1);
    assert_eq!(read_u32_le(&e.physics.query_buf, 8), 1);
    assert_eq!(read_f32_le(&e.physics.query_buf, 12), 0.0);

    // query_point
    assert_eq!(e.physics_query_point(20.0, 0.0, 0, 0, 0), 1);
    assert_eq!(read_u32_le(&e.physics.query_buf, 0), 2);

    // distance: outside positive, inside negative
    assert_eq!(e.physics_distance(10.0, 3.0, 0, 0, 0), 1);
    assert!((read_f32_le(&e.physics.query_buf, 0) - 2.0).abs() < 0.05);
    assert_eq!(e.physics_distance(10.0, 0.0, 0, 0, 0), 1);
    assert!(read_f32_le(&e.physics.query_buf, 0) < 0.0);

    // overlap_shape
    let ov = e.physics_overlap_shape(SHAPE_BOX, 15.0, 0.0, 0.0, 14.0, 4.0, 0, 0, 0);
    assert_eq!(ov, 2);
    assert_eq!(read_u32_le(&e.physics.query_buf, 0), 1);
    assert_eq!(read_u32_le(&e.physics.query_buf, 4), 2);
}

#[test]
fn c62_joints_ex_and_breakable() {
    use hyperion_core::physics_ext::*;
    let mut e = Engine::new();
    e.process_commands(&[set_gravity(0.0, -50.0)]);
    e.process_commands(&[
        spawn2d(1),
        setpos(1, 0.0, 10.0),
        body(1, 1),
        collider(1, 0, 0.5, 0.0),
        spawn2d(2),
        setpos(2, 0.0, 5.0),
        body(2, 0),
        collider(2, 0, 0.5, 0.0),
        joint_ex_cmd(1, 100, 2, JOINT_KIND_DISTANCE, 5.0),
        set_joint_ex_cmd(100, 0, 0, 0, 0.0, 0.0), // contactsEnabled = false
        set_joint_ex_cmd(100, 4, 0, 0, 0.01, 0.0), // tiny break force threshold
    ]);
    let mut broke = false;
    for _ in 0..30 {
        e.update(FIXED_DT);
        if !e.physics.frame_broken_joints.is_empty() {
            assert_eq!(e.physics.frame_broken_joints[0].joint_id, 100);
            broke = true;
            break;
        }
    }
    assert!(broke, "breakable distance joint should snap under high impulse");
    assert!(!e.physics.joint_map.contains_key(&100));

    // PinSlot joint creation + servo motor model
    e.process_commands(&[
        spawn2d(3),
        setpos(3, 10.0, 10.0),
        body(3, 1),
        collider(3, 0, 0.5, 0.0),
        spawn2d(4),
        setpos(4, 10.0, 10.0),
        body(4, 0),
        collider(4, 0, 0.5, 0.0),
        joint_ex_cmd(3, 101, 4, JOINT_KIND_PIN_SLOT, 0.0),
        set_joint_ex_cmd(101, 2, 0, 1, 0.0, 0.0), // MotorModel::ForceBased
        set_joint_ex_cmd(101, 1, 0, 0, 3.0, 200.0), // servo target_pos = 3.0
    ]);
    e.update(FIXED_DT);
    assert!(e.physics.joint_map.contains_key(&101));
}

#[test]
fn c62_character_ex_impulses_and_moving_platform() {
    let mut e = Engine::new();
    e.process_commands(&[set_gravity(0.0, 0.0)]);
    let mut cc_ex = [0u8; 16];
    cc_ex[0] = 0x01 | 0x02 | 0x10; // applyImpulsesToDynamic | followMovingPlatform | hasMass
    cc_ex[8..12].copy_from_slice(&50.0f32.to_le_bytes());

    let mut mv = [0u8; 16];
    mv[0..4].copy_from_slice(&0.5f32.to_le_bytes());

    e.process_commands(&[
        // Character
        spawn2d(1),
        setpos(1, 0.0, 0.0),
        body(1, 2),
        collider(1, 1, 1.0, 1.0),
        cmd_raw(CommandType::CreateCharacterController, 1, [0; 16]),
        cmd_raw(CommandType::SetCharacterConfigEx, 1, cc_ex),
        // Dynamic box right in front of character
        spawn2d(2),
        setpos(2, 1.05, 0.0),
        body(2, 0),
        collider(2, 1, 1.0, 1.0),
    ]);
    e.update(FIXED_DT);
    for _ in 0..10 {
        e.process_commands(&[cmd_raw(CommandType::MoveCharacter, 1, mv)]);
        e.update(FIXED_DT);
    }
    let bx = e.store.pos(e.store.slot_of(2).unwrap())[0];
    assert!(bx > 1.15, "character should push dynamic box with reaction impulses: bx={bx}");
    assert!(!e.physics.frame_character_details.is_empty());
    assert_eq!(e.physics.frame_character_details[0].entity_id, 1);
}
