//! Verification suite for the zero-Rapier `physics-lite` backend (C6.3).

#![cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]

use hyperion_core::engine::{Engine, FIXED_DT};
use hyperion_core::physics_ext::*;
use hyperion_core::ring_buffer::{Command, CommandType};

fn cmd(cmd_type: CommandType, entity_id: u32, payload: [u8; 16]) -> Command {
    Command {
        cmd_type,
        entity_id,
        payload,
    }
}

fn spawn2d(id: u32) -> Command {
    let mut p = [0u8; 16];
    p[0] = 1;
    cmd(CommandType::SpawnEntity, id, p)
}

fn setpos(id: u32, x: f32, y: f32) -> Command {
    let mut p = [0u8; 16];
    p[0..4].copy_from_slice(&x.to_le_bytes());
    p[4..8].copy_from_slice(&y.to_le_bytes());
    cmd(CommandType::SetPosition, id, p)
}

fn setrot(id: u32, angle: f32) -> Command {
    let mut p = [0u8; 16];
    p[0..4].copy_from_slice(&angle.to_le_bytes());
    cmd(CommandType::SetRotation2D, id, p)
}

fn body(id: u32, bt: u8) -> Command {
    let mut p = [0u8; 16];
    p[0] = bt;
    cmd(CommandType::CreateRigidBody, id, p)
}

fn collider(id: u32, shape: u8, p0: f32, p1: f32) -> Command {
    let mut p = [0u8; 16];
    p[0] = shape;
    p[1..5].copy_from_slice(&p0.to_le_bytes());
    p[5..9].copy_from_slice(&p1.to_le_bytes());
    cmd(CommandType::CreateCollider, id, p)
}

fn set_events(id: u32, mask: u8) -> Command {
    let mut p = [0u8; 16];
    p[0] = mask;
    cmd(CommandType::SetColliderEvents, id, p)
}

fn set_linvel(id: u32, vx: f32, vy: f32) -> Command {
    let mut p = [0u8; 16];
    p[0..4].copy_from_slice(&vx.to_le_bytes());
    p[4..8].copy_from_slice(&vy.to_le_bytes());
    cmd(CommandType::SetLinearVelocity, id, p)
}

fn set_gravity(gx: f32, gy: f32) -> Command {
    let mut p = [0u8; 16];
    p[0..4].copy_from_slice(&gx.to_le_bytes());
    p[4..8].copy_from_slice(&gy.to_le_bytes());
    cmd(CommandType::SetGravity, 0, p)
}

fn set_groups32(id: u32, m: u32, f: u32) -> Command {
    let mut p = [0u8; 16];
    p[0..4].copy_from_slice(&m.to_le_bytes());
    p[4..8].copy_from_slice(&f.to_le_bytes());
    cmd(CommandType::SetCollisionGroups32, id, p)
}

fn read_f32(buf: &[u8], off: usize) -> f32 {
    f32::from_le_bytes(buf[off..off + 4].try_into().unwrap())
}

fn read_u32(buf: &[u8], off: usize) -> u32 {
    u32::from_le_bytes(buf[off..off + 4].try_into().unwrap())
}

#[test]
fn lite_backend_kind_is_1() {
    assert_eq!(hyperion_core::engine_physics_backend_kind(), 1);
}

#[test]
fn lite_gravity_collision_and_detailed_contacts() {
    let mut e = Engine::new();
    e.process_commands(&[
        set_gravity(0.0, -20.0),
        spawn2d(1),
        setpos(1, 0.0, 0.0),
        body(1, 1),
        collider(1, SHAPE_BOX, 10.0, 1.0),
        set_events(1, 0x03),
        spawn2d(2),
        setpos(2, 0.0, 2.0),
        body(2, 0),
        collider(2, SHAPE_CIRCLE, 0.5, 0.0),
        set_events(2, 0x03),
    ]);
    let mut saw_start = false;
    let mut saw_delim = false;
    for _ in 0..60 {
        e.update(FIXED_DT);
        if e.physics.frame_collision_events.iter().any(|c| c.event_type == 0) {
            saw_start = true;
        }
        if e.physics
            .frame_detailed_contacts
            .iter()
            .any(|c| c.flags & DETAILED_FLAG_TICK_DELIMITER != 0)
        {
            saw_delim = true;
        }
    }
    let y = e.store.pos(e.store.slot_of(2).unwrap())[1];
    assert!(y > 0.7 && y < 1.3, "ball should rest on floor: y={y}");
    assert!(saw_start && saw_delim, "expected collision start + detailed tick delimiter");
}

#[test]
fn lite_rotated_obb_sat_and_sensor_despawn_removed() {
    let mut e = Engine::new();
    let mut sensor = [0u8; 16];
    sensor[0] = 1;
    e.process_commands(&[
        set_gravity(0.0, 0.0),
        spawn2d(1),
        setpos(1, 0.0, 0.0),
        setrot(1, std::f32::consts::FRAC_PI_4),
        body(1, 1),
        collider(1, SHAPE_BOX, 4.0, 1.0),
        cmd(CommandType::SetColliderSensor, 1, sensor),
        set_events(1, 0x01),
        spawn2d(2),
        setpos(2, 1.0, 1.0),
        body(2, 0),
        collider(2, SHAPE_BOX, 1.0, 1.0),
    ]);
    e.update(FIXED_DT);
    assert_eq!(e.physics.frame_collision_events.len(), 1);
    assert_eq!(e.physics.frame_collision_events[0].is_sensor, 1);

    e.process_commands(&[cmd(CommandType::DespawnEntity, 2, [0; 16])]);
    assert_eq!(e.physics.frame_collision_events.len(), 2);
    assert_eq!(e.physics.frame_collision_events[1].event_type, 1);
    assert_eq!(e.physics.frame_collision_events[1].removed, 1);
}

#[test]
fn lite_one_way_conveyor_and_32bit_groups() {
    let mut e = Engine::new();
    let mut one_way = [0u8; 16];
    one_way[0] = SHAPE_BOX;
    one_way[1] = COLLIDER_EX_ONE_WAY;
    one_way[4..8].copy_from_slice(&10.0f32.to_le_bytes());
    one_way[8..12].copy_from_slice(&0.5f32.to_le_bytes());
    one_way[12..16].copy_from_slice(&std::f32::consts::FRAC_PI_2.to_le_bytes());

    let mut conv = [0u8; 16];
    conv[0] = SHAPE_BOX;
    conv[1] = COLLIDER_EX_CONVEYOR;
    conv[4..8].copy_from_slice(&20.0f32.to_le_bytes());
    conv[8..12].copy_from_slice(&1.0f32.to_le_bytes());
    conv[12..16].copy_from_slice(&4.0f32.to_le_bytes());

    e.process_commands(&[
        set_gravity(0.0, -9.81),
        spawn2d(1),
        setpos(1, 0.0, 0.0),
        body(1, 1),
        cmd(CommandType::CreateColliderEx, 1, one_way),
        spawn2d(2),
        setpos(2, 0.0, -1.5),
        body(2, 0),
        collider(2, SHAPE_CIRCLE, 0.4, 0.0),
        set_linvel(2, 0.0, 10.0),
        // Conveyor on far side
        spawn2d(10),
        setpos(10, 50.0, 0.0),
        body(10, 1),
        cmd(CommandType::CreateColliderEx, 10, conv),
        spawn2d(11),
        setpos(11, 50.0, 1.0),
        body(11, 0),
        collider(11, SHAPE_BOX, 1.0, 1.0),
        // Disjoint 32-bit group pair
        spawn2d(20),
        setpos(20, 100.0, 0.0),
        body(20, 1),
        collider(20, SHAPE_BOX, 6.0, 1.0),
        set_groups32(20, 1 << 20, 1 << 20),
        spawn2d(21),
        setpos(21, 100.0, 1.0),
        body(21, 0),
        collider(21, SHAPE_CIRCLE, 0.5, 0.0),
        set_groups32(21, 1 << 21, 1 << 21),
    ]);
    let mut max_y = -10.0f32;
    for _ in 0..160 {
        e.update(FIXED_DT);
        max_y = max_y.max(e.store.pos(e.store.slot_of(2).unwrap())[1]);
    }
    assert!(max_y > 1.5, "ball should pass up through one-way: max_y={max_y}");
    let x11 = e.store.pos(e.store.slot_of(11).unwrap())[0];
    assert!(x11 > 50.5, "conveyor should push box +X: x11={x11}");
    let y21 = e.store.pos(e.store.slot_of(21).unwrap())[1];
    assert!(y21 < 0.0, "disjoint 32-bit groups should not collide: y21={y21}");
}

#[test]
fn lite_queries_body_state_and_character() {
    let mut e = Engine::new();
    let mut mv = [0u8; 16];
    mv[0..4].copy_from_slice(&0.0f32.to_le_bytes());
    mv[4..8].copy_from_slice(&(-0.5f32).to_le_bytes());

    e.process_commands(&[
        set_gravity(0.0, -9.81),
        spawn2d(1),
        setpos(1, 10.0, 0.0),
        body(1, 1),
        collider(1, SHAPE_BOX, 4.0, 2.0),
        spawn2d(2),
        setpos(2, 20.0, 0.0),
        body(2, 0),
        collider(2, SHAPE_CIRCLE, 1.0, 0.0),
        // Character above entity 1
        spawn2d(3),
        setpos(3, 10.0, 1.4),
        body(3, 2),
        collider(3, SHAPE_BOX, 0.8, 0.8),
        cmd(CommandType::CreateCharacterController, 3, [0; 16]),
        cmd(CommandType::MoveCharacter, 3, mv),
    ]);
    e.update(FIXED_DT);
    assert_eq!(e.physics.character_grounded(3), 1);
    assert!(!e.physics.frame_character_details.is_empty());

    assert_eq!(e.physics.body_state(2), 1);
    assert_eq!(read_f32(&e.physics.query_buf, 28), 0.0);

    assert_eq!(e.physics.raycast_all(0.0, 0.0, 1.0, 0.0, 40.0, 0, 0, 0), 2);
    assert_eq!(read_u32(&e.physics.query_buf, 0), 1);
    assert_eq!(read_u32(&e.physics.query_buf, 16), 2);

    assert_eq!(
        e.physics
            .raycast_all(0.0, 0.0, 1.0, 0.0, 40.0, QUERY_FLAG_EXCLUDE_FIXED, 0, 0),
        1
    );
    assert_eq!(read_u32(&e.physics.query_buf, 0), 2);

    assert_eq!(
        e.physics
            .cast_shape(SHAPE_CIRCLE, 0.0, 0.0, 0.0, 0.5, 0.0, 1.0, 0.0, 20.0, 0, 0, 0),
        1
    );
    assert_eq!(e.physics.project_point(10.0, 0.0, true, 0, 0, 0), 1);
    assert_eq!(e.physics.query_point(20.0, 0.0, 0, 0, 0), 1);
    assert_eq!(e.physics.distance(10.0, -3.0, 0, 0, 0), 1);
    assert!((read_f32(&e.physics.query_buf, 0) - 2.0).abs() < 0.05);
    assert_eq!(e.physics.overlap_shape(SHAPE_BOX, 15.0, 0.0, 0.0, 14.0, 4.0, 0, 0, 0), 3);
}
