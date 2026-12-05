//! Throwaway probe (step 8b panel, decision 1, correctness lens): what state a
//! physics query, an event batch and a character state describe, relative to
//! the engine updates that consume the commands. Not for commit.
#![cfg(feature = "physics-2d")]

use hyperion_core::components::*;
use hyperion_core::engine::Engine;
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
fn setpos(id: u32, x: f32, y: f32) -> Command {
    f2(CommandType::SetPosition, id, x, y)
}
fn events(id: u32, mask: u8) -> Command {
    let mut p = [0u8; 16];
    p[0] = mask;
    cmd(CommandType::SetColliderEvents, id, p)
}
fn pos_of(e: &Engine, id: u32) -> (f32, f32) {
    let ent = e.entity_map.get(id).unwrap();
    let t = e.world.get::<&Transform2D>(ent).unwrap();
    (t.x, t.y)
}
const ZERO_TICK_DT: f32 = 0.001;
const ONE_TICK_DT: f32 = 1.0 / 60.0;

/// Runs one update and returns how many fixed ticks it ran.
fn update(e: &mut Engine, dt: f32) -> u64 {
    let before = e.tick_count();
    e.update(dt);
    e.tick_count() - before
}

// Q1: a collider created by commands consumed in a 0-tick update is drawn
// (it has a GPU row) but invisible to queries until an update runs a step.
#[test]
fn q1_new_collider_is_drawn_before_it_is_queryable() {
    let mut e = Engine::new();
    e.physics.gravity = rapier2d::math::Vector::new(0.0, 0.0);
    assert_eq!(update(&mut e, ONE_TICK_DT), 1);
    let rows_before = e.render_state.gpu_entity_count();

    e.process_commands(&[spawn2d(5), setpos(5, 100.0, 0.0), body(5, 1), collider(5, 0, 10.0, 0.0)]);
    let ticks = update(&mut e, ZERO_TICK_DT);
    let rows_after = e.render_state.gpu_entity_count();
    let hit_0tick = e.physics.raycast(0.0, 0.0, 1.0, 0.0, 1000.0);
    println!("Q1 0-tick update: ticks={ticks} rows {rows_before}->{rows_after} raycast={hit_0tick}");
    assert_eq!(ticks, 0);
    assert_eq!(rows_after, rows_before + 1, "the new entity is in the render state");
    assert_eq!(hit_0tick, -1, "but Rapier does not know its collider yet");

    let ticks = update(&mut e, ONE_TICK_DT);
    let hit = e.physics.raycast(0.0, 0.0, 1.0, 0.0, 1000.0);
    println!("Q1 next update: ticks={ticks} raycast={hit}");
    assert_eq!(ticks, 1);
    assert_eq!(hit, 5);
}

// Q2: a SetPosition on a body moves its ECS pose (the drawn frame) at once,
// while Rapier, and so every query, keeps the old pose until a step runs.
#[test]
fn q2_teleport_is_drawn_before_queries_see_it() {
    let mut e = Engine::new();
    e.physics.gravity = rapier2d::math::Vector::new(0.0, 0.0);
    e.process_commands(&[spawn2d(6), setpos(6, 100.0, 0.0), body(6, 1), collider(6, 0, 10.0, 0.0)]);
    assert_eq!(update(&mut e, ONE_TICK_DT), 1);
    assert_eq!(e.physics.raycast(0.0, 0.0, 1.0, 0.0, 1000.0), 6);

    e.process_commands(&[setpos(6, 100.0, 500.0)]);
    let ticks = update(&mut e, ZERO_TICK_DT);
    let drawn = pos_of(&e, 6);
    let old_line = e.physics.raycast(0.0, 0.0, 1.0, 0.0, 1000.0);
    let new_line = e.physics.raycast(0.0, 500.0, 1.0, 0.0, 1000.0);
    println!("Q2 0-tick update: ticks={ticks} drawn={drawn:?} ray@y=0 -> {old_line}, ray@y=500 -> {new_line}");
    assert_eq!(ticks, 0);
    assert_eq!(drawn, (100.0, 500.0), "the drawn pose moved");
    assert_eq!(old_line, 6, "queries still see the old pose");
    assert_eq!(new_line, -1);

    let ticks = update(&mut e, ONE_TICK_DT);
    let old_line = e.physics.raycast(0.0, 0.0, 1.0, 0.0, 1000.0);
    let new_line = e.physics.raycast(0.0, 500.0, 1.0, 0.0, 1000.0);
    println!("Q2 next update: ticks={ticks} ray@y=0 -> {old_line}, ray@y=500 -> {new_line}");
    assert_eq!((old_line, new_line), (-1, 6));
}

// Q3: a despawn removes the collider at command time: no query returns the
// dead id after the update that consumed it, even a 0-tick one.
#[test]
fn q3_despawn_leaves_queries_at_once() {
    let mut e = Engine::new();
    e.physics.gravity = rapier2d::math::Vector::new(0.0, 0.0);
    e.process_commands(&[spawn2d(7), setpos(7, 100.0, 0.0), body(7, 1), collider(7, 0, 10.0, 0.0)]);
    assert_eq!(update(&mut e, ONE_TICK_DT), 1);
    e.process_commands(&[cmd(CommandType::DespawnEntity, 7, [0u8; 16])]);
    let ticks = update(&mut e, ZERO_TICK_DT);
    let hit = e.physics.raycast(0.0, 0.0, 1.0, 0.0, 1000.0);
    let overlap = e.physics.overlap_circle(100.0, 0.0, 5.0);
    println!("Q3 0-tick update after despawn: ticks={ticks} raycast={hit} overlap_count={overlap}");
    assert_eq!((ticks, hit, overlap), (0, -1, 0));
}

// E1: events are per update (cleared at the start of each), a 0-tick update
// has none, and the Stopped of a despawn consumed by a 0-tick update arrives
// in the NEXT update that steps.
#[test]
fn e1_events_are_per_update_and_a_zero_tick_despawn_defers_stopped() {
    let mut e = Engine::new();
    e.physics.gravity = rapier2d::math::Vector::new(0.0, 0.0);
    e.process_commands(&[
        spawn2d(0), setpos(0, 0.0, 0.0), body(0, 0), collider(0, 0, 20.0, 0.0), events(0, 0x01),
        spawn2d(1), setpos(1, 5.0, 0.0), body(1, 0), collider(1, 0, 20.0, 0.0), events(1, 0x01),
    ]);
    let mut first_started_update = None;
    let mut per_update = Vec::new();
    for i in 0..4 {
        let ticks = update(&mut e, ONE_TICK_DT);
        let started = e.physics.frame_collision_events.iter().filter(|ev| ev.event_type == 0).count();
        per_update.push((ticks, started));
        if started > 0 && first_started_update.is_none() {
            first_started_update = Some(i);
        }
    }
    println!("E1 (ticks, started) per update = {per_update:?}");
    let total: usize = per_update.iter().map(|p| p.1).sum();
    assert_eq!(total, 1, "one Started, in exactly one update: later updates start empty");

    e.process_commands(&[cmd(CommandType::DespawnEntity, 1, [0u8; 16])]);
    let ticks = update(&mut e, ZERO_TICK_DT);
    let n0 = e.physics.frame_collision_events.len();
    println!("E1 despawn consumed by a 0-tick update: ticks={ticks} events={n0}");
    assert_eq!((ticks, n0), (0, 0));

    let ticks = update(&mut e, ONE_TICK_DT);
    let stopped: Vec<(u32, u32)> = e.physics.frame_collision_events.iter()
        .filter(|ev| ev.event_type == 1).map(|ev| (ev.entity_a, ev.entity_b)).collect();
    println!("E1 next stepping update: ticks={ticks} stopped={stopped:?}");
    assert_eq!(ticks, 1);
    assert!(stopped.iter().any(|&(a, b)| (a, b) == (0, 1) || (a, b) == (1, 0)),
        "the Stopped names the despawned id in the next update that steps");
}

// E2: one update can carry the events of several fixed ticks (dt of 3 ticks).
#[test]
fn e2_one_update_accumulates_several_ticks_of_events() {
    let mut e = Engine::new();
    e.physics.gravity = rapier2d::math::Vector::new(0.0, 0.0);
    e.process_commands(&[
        spawn2d(0), setpos(0, 0.0, 0.0), body(0, 0), collider(0, 0, 20.0, 0.0), events(0, 0x03),
        spawn2d(1), setpos(1, 30.0, 0.0), body(1, 0), collider(1, 0, 20.0, 0.0), events(1, 0x03),
    ]);
    let ticks = update(&mut e, 3.0 * ONE_TICK_DT + 0.0001);
    let col = e.physics.frame_collision_events.len();
    let force = e.physics.frame_contact_force_events.len();
    println!("E2 one update of {ticks} ticks: collision events={col} contact-force events={force}");
    assert_eq!(ticks, 3);
}

// C1: the character state changes only in an update that steps and consumes
// the MoveCharacter; a 0-tick update leaves it (and the pose) unchanged.
#[test]
fn c1_grounded_changes_only_in_a_stepping_update() {
    let mut e = Engine::new();
    e.process_commands(&[
        spawn2d(1), setpos(1, 0.0, 50.0), body(1, 1), collider(1, 1, 1000.0, 20.0),
        spawn2d(0), setpos(0, 0.0, 0.0), body(0, 2), collider(0, 0, 10.0, 0.0),
        cmd(CommandType::CreateCharacterController, 0, [0u8; 16]),
    ]);
    update(&mut e, ONE_TICK_DT);
    for _ in 0..10 {
        e.process_commands(&[f2(CommandType::MoveCharacter, 0, 0.0, 20.0)]);
        update(&mut e, ONE_TICK_DT);
    }
    let g0 = e.physics.character_map.get(&0).unwrap().state.grounded;
    assert!(g0, "standing on the floor");

    e.process_commands(&[f2(CommandType::MoveCharacter, 0, 0.0, -200.0)]);
    let ticks = update(&mut e, ZERO_TICK_DT);
    let g1 = e.physics.character_map.get(&0).unwrap().state.grounded;
    let p1 = pos_of(&e, 0);
    println!("C1 jump consumed by a 0-tick update: ticks={ticks} grounded={g1} pos={p1:?} pending_moves={}",
        e.physics.pending_moves.len());
    assert_eq!((ticks, g1), (0, true), "unchanged until a step");

    let ticks = update(&mut e, ONE_TICK_DT);
    let g2 = e.physics.character_map.get(&0).unwrap().state.grounded;
    let p2 = pos_of(&e, 0);
    println!("C1 next stepping update: ticks={ticks} grounded={g2} pos={p2:?}");
    assert_eq!((ticks, g2), (1, false));
}

// E3: when the last two entities of the world are despawned together, the
// update that emits their Stopped has an EMPTY render state (count 0): the
// case where captureRenderState returns before its arrays and Mode A's
// bridge drops the whole renderState.
#[test]
fn e3_last_stopped_arrives_with_an_empty_world() {
    let mut e = Engine::new();
    e.physics.gravity = rapier2d::math::Vector::new(0.0, 0.0);
    let mut sensor = [0u8; 16];
    sensor[0] = 1;
    e.process_commands(&[
        spawn2d(0), setpos(0, 0.0, 0.0), body(0, 1), collider(0, 0, 20.0, 0.0),
        cmd(CommandType::SetColliderSensor, 0, sensor), events(0, 0x01),
        spawn2d(1), setpos(1, 5.0, 0.0), body(1, 0), collider(1, 0, 5.0, 0.0), events(1, 0x01),
    ]);
    let mut started = Vec::new();
    for _ in 0..3 {
        update(&mut e, ONE_TICK_DT);
        started.extend(e.physics.frame_collision_events.iter()
            .map(|ev| (ev.entity_a, ev.entity_b, ev.event_type, ev.is_sensor)));
    }
    println!("E3 before: events={started:?}");
    assert!(!started.is_empty(), "the dynamic body must enter the fixed sensor");

    e.process_commands(&[
        cmd(CommandType::DespawnEntity, 0, [0u8; 16]),
        cmd(CommandType::DespawnEntity, 1, [0u8; 16]),
    ]);
    let ticks = update(&mut e, ONE_TICK_DT);
    let rows = e.render_state.gpu_entity_count();
    let evs: Vec<_> = e.physics.frame_collision_events.iter()
        .map(|ev| (ev.entity_a, ev.entity_b, ev.event_type, ev.is_sensor)).collect();
    println!("E3 despawn both: ticks={ticks} gpu rows={rows} events={evs:?}");
    assert_eq!(rows, 0, "the world is empty");
    assert!(evs.iter().any(|&(_, _, t, s)| t == 1 && s == 1), "yet the sensor exit is emitted now");
}
