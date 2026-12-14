//! Regression tests for the reuse of an external entity id (step 1b, design
//! `docs/plans/2026-09-27-id-reuse-design.md` §3-§4, R1-R6).
//!
//! Two of these are traffic a correct host DOES send: R1 (a move and a destroy
//! of the same entity in one frame, which may run no fixed tick) and R6 (a
//! reused id, spawned in a later push than its despawn — the ordinary
//! quarantine path). R2-R5 are sequences the TypeScript side never sends — joint
//! methods refuse a dead target, and the allocator never hands out a live or
//! quarantined id — so for them the guards are defence in depth. Before
//! 2026-09-27 each one let state keyed by the id (a pending move, a pending
//! joint, a Rapier body, a character controller, a body option) pass from the
//! old entity to the new one, or orphan an entity outright.

use hyperion_core::engine::Engine;
use hyperion_core::ring_buffer::{Command, CommandType};

fn cmd(t: CommandType, id: u32, payload: [u8; 16]) -> Command {
    Command { cmd_type: t, entity_id: id, payload }
}
fn spawn2d(id: u32) -> Command {
    let mut p = [0u8; 16];
    p[0] = 1;
    cmd(CommandType::SpawnEntity, id, p)
}
fn spawn3d(id: u32) -> Command {
    cmd(CommandType::SpawnEntity, id, [0u8; 16])
}

#[test]
fn r4_duplicate_id_inside_one_spawn_run_leaves_one_entity() {
    let mut e = Engine::new();
    e.process_commands(&[spawn2d(7), spawn3d(7)]);
    e.update(1.0 / 60.0);

    let mapped: Vec<u32> = e.store.entity_map.iter_mapped().map(|(id, _)| id).collect();
    assert_eq!(e.store.len(), 1, "one id, one entity");
    assert_eq!(e.store.gpu_entity_count(), 1, "no orphan may keep rendering");
    assert_eq!(mapped, vec![7]);

    let slot = e.store.slot_of(7).unwrap();
    assert_eq!(e.store.gpu_entity_ids()[slot], 7);
    assert!(!e.store.is_2d(slot), "the second spawn was 3D");
}

#[cfg(feature = "physics-2d")]
mod physics {
    use super::*;
    use hyperion_core::rapier2d;

    fn despawn(id: u32) -> Command {
        cmd(CommandType::DespawnEntity, id, [0u8; 16])
    }
    fn body(id: u32, kind: u8) -> Command {
        let mut p = [0u8; 16];
        p[0] = kind;
        cmd(CommandType::CreateRigidBody, id, p)
    }
    fn ball(id: u32) -> Command {
        let mut p = [0u8; 16];
        p[0] = 0; // ball
        p[1..5].copy_from_slice(&5.0f32.to_le_bytes());
        cmd(CommandType::CreateCollider, id, p)
    }
    fn controller(id: u32) -> Command {
        cmd(CommandType::CreateCharacterController, id, [0u8; 16])
    }
    fn fixed_joint(joint_id: u32, a: u32, b: u32) -> Command {
        let mut p = [0u8; 16];
        p[0..4].copy_from_slice(&joint_id.to_le_bytes());
        p[4..8].copy_from_slice(&b.to_le_bytes());
        cmd(CommandType::CreateFixedJoint, a, p)
    }
    fn f1(t: CommandType, id: u32, a: f32) -> Command {
        let mut p = [0u8; 16];
        p[0..4].copy_from_slice(&a.to_le_bytes());
        cmd(t, id, p)
    }
    fn move_character(id: u32, dx: f32, dy: f32) -> Command {
        let mut p = [0u8; 16];
        p[0..4].copy_from_slice(&dx.to_le_bytes());
        p[4..8].copy_from_slice(&dy.to_le_bytes());
        cmd(CommandType::MoveCharacter, id, p)
    }
    fn pos_of(e: &Engine, id: u32) -> (f32, f32) {
        let slot = e.store.slot_of(id).unwrap();
        let p = e.store.pos(slot);
        (p[0], p[1])
    }
    fn gravity_scale_of(e: &Engine, id: u32) -> f32 {
        let h = e.physics.body_handles[&id];
        e.physics.rigid_body_set[h].gravity_scale()
    }
    fn sensor(id: u32) -> Command {
        let mut p = [0u8; 16];
        p[0] = 1;
        cmd(CommandType::SetColliderSensor, id, p)
    }
    fn is_sensor(e: &Engine, id: u32) -> bool {
        let h = e.physics.collider_handles[&id];
        e.physics.collider_set[h].is_sensor()
    }
    fn joints_touching(e: &Engine, id: u32) -> usize {
        e.physics.joint_map.values().filter(|j| j.entity_a == id || j.entity_b == id).count()
    }
    fn zero_tick_frame(e: &mut Engine) {
        let before = e.tick_count();
        e.update(0.001);
        assert_eq!(e.tick_count(), before, "precondition: this frame must run 0 ticks");
    }

    #[test]
    fn r1_move_for_a_despawned_id_is_not_queued() {
        let mut e = Engine::new();
        e.physics.gravity = rapier2d::math::Vector::new(0.0, 0.0);
        e.process_commands(&[spawn2d(7), body(7, 2), ball(7), controller(7)]);
        e.update(1.0 / 60.0);

        e.process_commands(&[move_character(7, 100.0, 0.0), despawn(7)]);
        zero_tick_frame(&mut e);
        assert!(!e.physics.pending_moves.iter().any(|m| m.0 == 7),
            "a move addressed to a dead id must not be queued");

        e.process_commands(&[spawn2d(7), body(7, 2), ball(7), controller(7)]);
        e.update(1.0 / 60.0);
        e.update(1.0 / 60.0);
        assert_eq!(pos_of(&e, 7), (0.0, 0.0));

        e.process_commands(&[move_character(9, 1.0, 1.0)]);
        zero_tick_frame(&mut e);
        assert!(!e.physics.pending_moves.iter().any(|m| m.0 == 9),
            "a move for an unmapped id must be dropped");
    }

    #[test]
    fn r2_joint_to_a_despawned_id_is_rejected() {
        let mut e = Engine::new();
        e.physics.gravity = rapier2d::math::Vector::new(0.0, 0.0);
        e.process_commands(&[spawn2d(1), body(1, 0), ball(1), spawn2d(7), body(7, 0), ball(7)]);
        e.update(1.0 / 60.0);

        e.process_commands(&[despawn(7), fixed_joint(9, 1, 7), fixed_joint(10, 7, 1)]);
        zero_tick_frame(&mut e);
        assert!(e.physics.pending_joints.is_empty(), "no joint may wait for a dead id");

        e.process_commands(&[spawn2d(7), body(7, 0), ball(7)]);
        e.update(1.0 / 60.0);
        assert_eq!(joints_touching(&e, 7), 0, "the reused id must not inherit a joint");
        assert!(e.physics.joint_map.is_empty());
        assert_eq!(e.physics.impulse_joint_set.len(), 0);

        e.process_commands(&[fixed_joint(11, 1, 7)]);
        e.process_commands(&[spawn2d(3), body(3, 0), ball(3), fixed_joint(12, 3, 1)]);
        e.update(1.0 / 60.0);
        assert!(e.physics.joint_map.contains_key(&11));
        assert!(e.physics.joint_map.contains_key(&12));
    }

    fn live_five_with_everything() -> Engine {
        let mut e = Engine::new();
        e.physics.gravity = rapier2d::math::Vector::new(0.0, 0.0);
        e.process_commands(&[
            spawn2d(5), body(5, 2), ball(5), controller(5),
            spawn2d(6), body(6, 0), ball(6), fixed_joint(1, 5, 6),
        ]);
        e.update(1.0 / 60.0);
        assert_eq!(e.physics.body_count(), 2);
        assert!(e.physics.character_map.contains_key(&5));
        assert!(e.physics.joint_map.contains_key(&1));
        e
    }

    fn assert_old_five_fully_retired(e: &Engine, _tag: &str) {
        assert_eq!(e.store.len(), 2, "the new 5 and 6");
        assert_eq!(e.physics.body_count(), 1, "only 6's body: the old 5's must not be orphaned");
        assert_eq!(e.physics.collider_set.len(), 1);
        assert!(!e.physics.character_map.contains_key(&5),
            "the new 5 must not inherit the old controller");
        assert!(e.physics.joint_map.is_empty(), "the old 5's joint must go with its body");
        assert_eq!(e.physics.impulse_joint_set.len(), 0);
        assert!(!e.physics.body_handles.contains_key(&5), "the new 5 has no body of its own");
    }

    #[test]
    fn r3_spawn_on_a_live_id_retires_its_physics() {
        let mut e = live_five_with_everything();
        e.process_commands(&[spawn2d(5)]);
        e.update(1.0 / 60.0);
        assert_old_five_fully_retired(&e, "R3");
    }

    #[test]
    fn r3b_spawn_run_on_a_live_id_retires_its_physics() {
        let mut e = live_five_with_everything();
        e.process_commands(&[spawn2d(5), spawn2d(8)]);
        e.update(1.0 / 60.0);
        assert!(e.store.slot_of(8).is_some());
        e.process_commands(&[despawn(8)]);
        e.update(1.0 / 60.0);
        assert_old_five_fully_retired(&e, "R3b");
    }

    #[test]
    fn r4b_duplicate_id_in_a_spawn_run_on_a_live_body_orphans_nothing() {
        let mut e = live_five_with_everything();
        e.process_commands(&[spawn2d(5), spawn2d(5)]);
        e.update(1.0 / 60.0);
        assert_old_five_fully_retired(&e, "R4b");
    }

    // R5 — the second (physics) pass resolved every command against the map as
    // it stood at the END of the batch. In `[SetGravityScale 7, Despawn 7,
    // Spawn 7, ...]` the gravity scale meant for the old 7 was staged onto the
    // new 7's pending body.
    #[test]
    fn r5_same_batch_body_option_for_the_old_id_does_not_reach_the_new_one() {
        let mut e = Engine::new();
        e.process_commands(&[spawn2d(7), body(7, 0), ball(7)]);
        e.update(1.0 / 60.0);

        e.process_commands(&[
            f1(CommandType::SetGravityScale, 7, 0.0), // for the OLD 7
            despawn(7),
            spawn2d(7), body(7, 0), ball(7),
        ]);
        e.update(1.0 / 60.0);
        println!("R5 new ext 7 gravity_scale = {} (1.0 = nothing leaked)", gravity_scale_of(&e, 7));
        assert_eq!(gravity_scale_of(&e, 7), 1.0);
    }

    // R5b — the same for a collider override and a character controller.
    #[test]
    fn r5b_same_batch_collider_override_and_controller_do_not_leak() {
        let mut e = Engine::new();
        e.process_commands(&[spawn2d(7), body(7, 2), ball(7)]);
        e.update(1.0 / 60.0);

        e.process_commands(&[
            sensor(7),     // for the OLD 7
            controller(7), // for the OLD 7
            despawn(7),
            spawn2d(7), body(7, 2), ball(7),
        ]);
        e.update(1.0 / 60.0);
        println!("R5b new ext 7 sensor={} controller={}",
            is_sensor(&e, 7), e.physics.character_map.contains_key(&7));
        assert!(!is_sensor(&e, 7));
        assert!(!e.physics.character_map.contains_key(&7));
    }

    // R5c — commands AFTER the re-spawn address the new entity and still apply,
    // also after a spawn that retired a live id.
    #[test]
    fn r5c_commands_after_the_respawn_still_apply() {
        let mut e = Engine::new();
        e.process_commands(&[spawn2d(7), body(7, 2), ball(7)]);
        e.update(1.0 / 60.0);

        e.process_commands(&[
            despawn(7),
            spawn2d(7), body(7, 2), ball(7),
            f1(CommandType::SetGravityScale, 7, 0.0),
            sensor(7),
            controller(7),
        ]);
        e.update(1.0 / 60.0);
        assert_eq!(gravity_scale_of(&e, 7), 0.0);
        assert!(is_sensor(&e, 7));
        assert!(e.physics.character_map.contains_key(&7));

        // A spawn on the live 7, then options: they belong to the newest 7.
        e.process_commands(&[
            f1(CommandType::SetGravityScale, 7, 3.0), // for the retired 7
            spawn2d(7), body(7, 2), ball(7),
            f1(CommandType::SetGravityScale, 7, 2.0),
        ]);
        e.update(1.0 / 60.0);
        assert_eq!(gravity_scale_of(&e, 7), 2.0);
    }

    // R6 — a body option for 7, then its despawn, then 7 re-spawned in a LATER
    // push. The case the TS quarantine produces: guards that it stays clean.
    #[test]
    fn r6_body_option_before_a_despawn_in_an_earlier_push_does_not_leak() {
        let mut e = Engine::new();
        e.process_commands(&[spawn2d(7), body(7, 0), ball(7)]);
        e.update(1.0 / 60.0);

        e.process_commands(&[f1(CommandType::SetGravityScale, 7, 0.0), despawn(7)]);
        e.update(1.0 / 60.0);
        e.process_commands(&[spawn2d(7), body(7, 0), ball(7)]);
        e.update(1.0 / 60.0);
        println!("R6 new ext 7 gravity_scale = {}", gravity_scale_of(&e, 7));
        assert_eq!(gravity_scale_of(&e, 7), 1.0);
    }
}
