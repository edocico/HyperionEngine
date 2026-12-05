//! Panel probe (throwaway): a removed collider's Stopped event must name the
//! REMOVED collider's entity even when a new collider takes its arena index
//! before the step that emits that Stopped.
#![cfg(feature = "physics-2d")]

use hyperion_core::engine::Engine;
use hyperion_core::physics::PhysicsColliderHandle;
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
fn despawn(id: u32) -> Command {
    cmd(CommandType::DespawnEntity, id, [0u8; 16])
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
fn setpos(id: u32, x: f32, y: f32) -> Command {
    let mut p = [0u8; 16];
    p[0..4].copy_from_slice(&x.to_le_bytes());
    p[4..8].copy_from_slice(&y.to_le_bytes());
    cmd(CommandType::SetPosition, id, p)
}
fn events(id: u32, mask: u8) -> Command {
    let mut p = [0u8; 16];
    p[0] = mask;
    cmd(CommandType::SetColliderEvents, id, p)
}
fn sensor(id: u32) -> Command {
    let mut p = [0u8; 16];
    p[0] = 1;
    cmd(CommandType::SetColliderSensor, id, p)
}
fn col_index(e: &Engine, id: u32) -> u32 {
    let ent = e.entity_map.get(id).unwrap();
    e.world.get::<&PhysicsColliderHandle>(ent).unwrap().0.into_raw_parts().0
}
/// Stopped events of the last update, as unordered pairs plus the sensor flag.
fn stopped(e: &Engine) -> Vec<((u32, u32), u8)> {
    e.physics.frame_collision_events.iter()
        .filter(|ev| ev.event_type == 1)
        .map(|ev| ((ev.entity_a.min(ev.entity_b), ev.entity_a.max(ev.entity_b)), ev.is_sensor))
        .collect()
}
fn started(e: &Engine) -> usize {
    e.physics.frame_collision_events.iter().filter(|ev| ev.event_type == 0).count()
}
fn no_gravity() -> Engine {
    let mut e = Engine::new();
    e.physics.gravity = rapier2d::math::Vector::new(0.0, 0.0);
    e
}
/// Two overlapping DYNAMIC balls (0 and 1) with events on, one tick: Started.
fn touching_pair(e: &mut Engine) {
    e.process_commands(&[
        spawn2d(0), setpos(0, 0.0, 0.0), body(0, 0), collider(0, 0, 20.0, 0.0), events(0, 0x01),
        spawn2d(1), setpos(1, 5.0, 0.0), body(1, 0), collider(1, 0, 20.0, 0.0), events(1, 0x01),
    ]);
    e.update(1.0 / 60.0);
    assert!(started(e) > 0, "the two dynamic balls must start touching");
}
/// A far-away dynamic ball, events OFF (the stale pair alone fires the Stopped).
fn far_ball(id: u32, x: f32) -> [Command; 4] {
    [spawn2d(id), setpos(id, x, 1000.0), body(id, 0), collider(id, 0, 5.0, 0.0)]
}

#[test]
fn r1_same_frame_despawn_and_create() {
    let mut e = no_gravity();
    touching_pair(&mut e);
    let old_idx = col_index(&e, 1);
    let mut batch = vec![despawn(1)];
    batch.extend(far_ball(3, 1000.0));
    e.process_commands(&batch);
    e.update(1.0 / 60.0);
    let new_idx = col_index(&e, 3);
    let s = stopped(&e);
    println!("R1 old idx {old_idx} new idx {new_idx} stopped {s:?}");
    assert_eq!(new_idx, old_idx, "premise: Rapier reuses the freed index LIFO");
    assert_eq!(s, vec![((0, 1), 0)], "the Stopped must name the despawned 1, not the new 3");
}

#[test]
fn r2_zero_tick_frame_between_despawn_and_create() {
    let mut e = no_gravity();
    touching_pair(&mut e);
    let old_idx = col_index(&e, 1);
    e.process_commands(&[despawn(1)]);
    e.update(0.001); // 0 ticks: a 144 Hz frame
    assert!(e.physics.frame_collision_events.is_empty(), "no step, no event");
    e.process_commands(&far_ball(3, 1000.0));
    e.update(1.0 / 60.0);
    let new_idx = col_index(&e, 3);
    let s = stopped(&e);
    println!("R2 old idx {old_idx} new idx {new_idx} stopped {s:?}");
    assert_eq!(new_idx, old_idx, "premise: Rapier reuses the freed index LIFO");
    assert_eq!(s, vec![((0, 1), 0)], "the Stopped must name the despawned 1, not the new 3");
}

#[test]
fn r3_both_sides_removed_and_both_indices_reused() {
    let mut e = no_gravity();
    touching_pair(&mut e);
    let mut batch = vec![despawn(0), despawn(1)];
    batch.extend(far_ball(3, 1000.0));
    batch.extend(far_ball(4, -1000.0));
    e.process_commands(&batch);
    e.update(1.0 / 60.0);
    let s = stopped(&e);
    println!("R3 stopped {s:?}");
    assert_eq!(s, vec![((0, 1), 0)], "3 and 4 never touched: the Stopped is (0, 1)'s");
}

#[test]
fn r4_sensor_exit_names_the_visitor_that_left() {
    let mut e = no_gravity();
    e.process_commands(&[
        spawn2d(0), setpos(0, 0.0, 0.0), body(0, 1), collider(0, 0, 30.0, 0.0), sensor(0), events(0, 0x01),
        spawn2d(1), setpos(1, 0.0, 0.0), body(1, 0), collider(1, 0, 5.0, 0.0), events(1, 0x01),
    ]);
    e.update(1.0 / 60.0);
    assert!(started(&e) > 0, "the dynamic ball inside the fixed sensor must enter it");
    let mut batch = vec![despawn(1)];
    batch.extend(far_ball(3, 1000.0));
    e.process_commands(&batch);
    e.update(1.0 / 60.0);
    let s = stopped(&e);
    println!("R4 stopped {s:?}");
    assert_eq!(s, vec![((0, 1), 1)], "onSensorExit(0) must get 1, not the new 3");
}

#[test]
fn r5_purge_after_the_step_never_before_and_no_growth() {
    let mut e = no_gravity();
    touching_pair(&mut e);
    e.process_commands(&[despawn(1)]);
    e.update(0.001); // 0 ticks: the entry must survive for the next step's Stopped
    assert_eq!(e.physics.collider_to_entity.len(), 2, "kept until a step has run");
    e.update(1.0 / 60.0);
    assert_eq!(stopped(&e), vec![((0, 1), 0)]);
    assert_eq!(e.physics.collider_to_entity.len(), e.physics.collider_set.len(), "purged after it");
    // A bullet loop: despawn one, spawn one, every frame, 1000 frames.
    for i in 0..1000u32 {
        let id = 10 + i;
        let mut batch = Vec::new();
        if i > 0 { batch.push(despawn(id - 1)); }
        batch.extend(far_ball(id, 2000.0));
        e.process_commands(&batch);
        e.update(1.0 / 60.0);
    }
    println!("R5 map {} live {}", e.physics.collider_to_entity.len(), e.physics.collider_set.len());
    assert_eq!(e.physics.collider_to_entity.len(), e.physics.collider_set.len(), "no growth");
}

/// (type, unordered pair, removed) of the last update, in emission order.
fn evs(e: &Engine) -> Vec<(u8, (u32, u32), u8)> {
    e.physics.frame_collision_events.iter()
        .map(|ev| (ev.event_type, (ev.entity_a.min(ev.entity_b), ev.entity_a.max(ev.entity_b)), ev.removed))
        .collect()
}

#[test]
fn r6_destroy_collider_entity_alive_index_reused() {
    let mut e = no_gravity();
    touching_pair(&mut e);
    let old_idx = col_index(&e, 1);
    let mut batch = vec![cmd(CommandType::DestroyCollider, 1, [0u8; 16])];
    batch.extend(far_ball(3, 1000.0));
    e.process_commands(&batch);
    e.update(1.0 / 60.0);
    println!("R6 old idx {old_idx} new idx {} events {:?}", col_index(&e, 3), evs(&e));
    assert_eq!(evs(&e), vec![(1, (0, 1), 1)], "1 is alive, its collider left: removed = 1");
}

#[test]
fn r7_replaced_collider_ends_then_starts_again() {
    let mut e = no_gravity();
    touching_pair(&mut e);
    e.process_commands(&[collider(1, 0, 20.0, 0.0)]);
    e.update(1.0 / 60.0);
    println!("R7 events {:?}", evs(&e));
    assert_eq!(evs(&e), vec![(1, (0, 1), 1), (0, (0, 1), 0)], "Stopped(removed) first, then Started");
}

#[test]
fn r8_separation_is_not_a_removal() {
    let mut e = no_gravity();
    touching_pair(&mut e);
    e.process_commands(&[setpos(1, 500.0, 0.0)]); // a teleport on a physics body
    e.update(1.0 / 60.0);
    println!("R8 events {:?}", evs(&e));
    assert_eq!(evs(&e), vec![(1, (0, 1), 0)], "moved apart: removed = 0");
}
