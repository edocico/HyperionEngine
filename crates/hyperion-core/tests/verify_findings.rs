//! Independent verification of review findings. NOT part of the project.

use hyperion_core::engine::Engine;
use hyperion_core::ring_buffer::{Command, CommandType, parse_commands};
use hyperion_core::store::NO_LINK;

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
fn despawn(id: u32) -> Command {
    cmd(CommandType::DespawnEntity, id, [0u8; 16])
}
fn f3(t: CommandType, id: u32, x: f32, y: f32, z: f32) -> Command {
    let mut p = [0u8; 16];
    p[0..4].copy_from_slice(&x.to_le_bytes());
    p[4..8].copy_from_slice(&y.to_le_bytes());
    p[8..12].copy_from_slice(&z.to_le_bytes());
    cmd(t, id, p)
}

// ─────────────────────────────────────────────────────────────────
// V1/V2 (audit 2026-07, P0-1 + P0-2): hecs recycles entity.id() on despawn.
// Slot resolution must not go through the recycled id.
// ─────────────────────────────────────────────────────────────────
#[test]
fn v1_despawn_then_spawn_same_batch_keeps_both_correct() {
    let mut e = Engine::new();
    e.process_commands(&[spawn2d(0), spawn2d(1), spawn2d(2)]);
    e.update(1.0 / 60.0);
    assert_eq!(e.store.gpu_entity_count(), 3);

    e.process_commands(&[despawn(1), spawn2d(9)]);
    e.update(1.0 / 60.0);

    let slot_of_new = e.store.slot_of(9);
    let ids: Vec<u32> = e.store.gpu_entity_ids()
        [..e.store.gpu_entity_count() as usize]
        .to_vec();

    assert_eq!(e.store.gpu_entity_count(), 3, "3 live entities => 3 slots");
    assert!(slot_of_new.is_some(), "the newly spawned entity must own a GPU slot");
    assert!(ids.contains(&9), "the new entity must reach the GPU");
    assert!(!ids.contains(&1), "the despawned entity must not keep rendering");
    assert_eq!(e.store.len(), 3);
}

#[test]
fn v2_repeated_id_recycling_never_corrupts_slots() {
    let mut e = Engine::new();
    e.process_commands(&[spawn2d(0), spawn2d(1), spawn2d(2)]);
    e.update(1.0 / 60.0);
    e.process_commands(&[despawn(1)]);
    e.process_commands(&[spawn2d(1)]);
    e.process_commands(&[despawn(1)]);
    e.update(1.0 / 60.0);

    let slot = e.store.slot_of(2);
    assert_eq!(e.store.gpu_entity_count(), 2);
    assert!(slot.map(|s| s < 2).unwrap_or(false),
        "a live entity must keep an in-range slot, got {slot:?}");

    e.process_commands(&[spawn2d(7)]);
    e.update(1.0 / 60.0);
    e.process_commands(&[despawn(2)]);
    e.update(1.0 / 60.0);
    assert_eq!(e.store.gpu_entity_count() as usize, e.store.len());
}

#[test]
fn v2b_object_pool_churn_keeps_slots_and_world_in_sync() {
    let mut e = Engine::new();
    e.process_commands(&[spawn2d(0), spawn2d(1), spawn2d(2), spawn2d(3)]);
    e.update(1.0 / 60.0);
    for round in 0..40u32 {
        let a = 100 + round * 2;
        let b = 101 + round * 2;
        let (k0, k1) = if round == 0 { (0, 1) } else { (98 + round * 2, 99 + round * 2) };
        e.process_commands(&[despawn(k0), despawn(k1), spawn2d(a), spawn2d(b)]);
        e.update(1.0 / 60.0);
        assert_eq!(e.store.gpu_entity_count() as usize, e.store.len(),
            "slot count diverged from store at round {round}");
        for id in [a, b] {
            assert!(e.store.slot_of(id).is_some(),
                "ext {id} lost its slot at round {round}");
        }
    }
}

#[test]
fn v3_velocity_entity_is_staged_this_frame() {
    let mut e = Engine::new();
    e.process_commands(&[spawn3d(0), spawn3d(1)]);
    let mut p = [0u8; 16];
    p[0..4].copy_from_slice(&10.0f32.to_le_bytes());
    e.process_commands(&[cmd(CommandType::SetVelocity, 0, p)]);
    e.update(1.0 / 60.0);
    e.update(1.0 / 60.0);

    let n = e.store.staging_indices_len() as usize;
    assert!(n > 0, "a frame with a moving entity must stage something");
    assert_eq!(n, e.store.dirty_count() as usize,
        "one staging index per dirty entity");
    let staged = unsafe { std::slice::from_raw_parts(e.store.staging_indices_ptr(), n) };

    let moving = e.store.slot_of(0).unwrap() as u32;
    let still = e.store.slot_of(1).unwrap() as u32;
    assert!(staged.contains(&moving), "the moving entity's slot must be staged");
    assert!(!staged.contains(&still), "a static entity must not be re-staged");
}

#[test]
fn v4_3d_root_staging_keeps_z_scale_and_xy_rotation() {
    let mut e = Engine::new();
    e.process_commands(&[spawn3d(0)]);
    let q = glam::Quat::from_rotation_x(std::f32::consts::FRAC_PI_2);
    let mut rp = [0u8; 16];
    rp[0..4].copy_from_slice(&q.x.to_le_bytes());
    rp[4..8].copy_from_slice(&q.y.to_le_bytes());
    rp[8..12].copy_from_slice(&q.z.to_le_bytes());
    rp[12..16].copy_from_slice(&q.w.to_le_bytes());
    e.process_commands(&[
        cmd(CommandType::SetRotation, 0, rp),
        f3(CommandType::SetScale, 0, 1.0, 1.0, 5.0),
    ]);
    e.update(1.0 / 60.0);

    let len = e.store.staging_u32_len() as usize;
    let st = unsafe { std::slice::from_raw_parts(e.store.staging_ptr(), len) };
    let fmt = st[31];
    let staged: Vec<f32> = st[..16].iter().map(|b| f32::from_bits(*b)).collect();
    let truth = e.store.gpu_transforms();
    assert_eq!(fmt, 1, "a 3D root must travel as a full mat4");
    for i in 0..16 {
        assert!((staged[i] - truth[i]).abs() < 1e-5, "word {i} differs");
    }
    assert!(staged[9].abs() > 4.0, "scale.z must reach the GPU, got {}", staged[9]);
}

#[test]
fn v4b_2d_root_uses_format_1_direct_matrix() {
    let mut e = Engine::new();
    e.process_commands(&[spawn2d(0)]);
    e.process_commands(&[f3(CommandType::SetPosition, 0, 7.0, 8.0, 0.0)]);
    e.update(1.0 / 60.0);
    let len = e.store.staging_u32_len() as usize;
    let st = unsafe { std::slice::from_raw_parts(e.store.staging_ptr(), len) };
    assert_eq!(st[31], 1);
    assert_eq!(f32::from_bits(st[12]), 7.0);
    assert_eq!(f32::from_bits(st[13]), 8.0);
}

#[test]
fn v5_hierarchy_propagates_at_any_depth() {
    let mut e = Engine::new();
    let n = 6u32;
    let spawns: Vec<Command> = (0..n).map(spawn3d).collect();
    e.process_commands(&spawns);
    let mut cmds = Vec::new();
    cmds.push(f3(CommandType::SetPosition, 0, 100.0, 0.0, 0.0));
    for id in 1..n {
        cmds.push(f3(CommandType::SetPosition, id, 1.0, 0.0, 0.0));
        let mut pp = [0u8; 16];
        pp[0..4].copy_from_slice(&(id - 1).to_le_bytes());
        cmds.push(cmd(CommandType::SetParent, id, pp));
    }
    e.process_commands(&cmds);
    e.update(1.0 / 60.0);

    let get_x = |e: &Engine, id: u32| {
        let slot = e.store.slot_of(id).unwrap();
        e.store.model_matrix(slot)[12]
    };
    let xs: Vec<f32> = (0..n).map(|id| get_x(&e, id)).collect();
    for (depth, x) in xs.iter().enumerate() {
        assert_eq!(*x, 100.0 + depth as f32,
            "depth {depth} must accumulate every ancestor, got {x}");
    }

    e.update(1.0 / 60.0);
    let xs2: Vec<f32> = (0..n).map(|id| get_x(&e, id)).collect();
    assert_eq!(xs, xs2, "propagation must be idempotent across frames");
}

#[test]
fn v5a_scale_and_rotation_compose_down_the_chain() {
    let mut e = Engine::new();
    e.process_commands(&[spawn3d(0), spawn3d(1), spawn3d(2)]);
    let p = |id: u32| { let mut b = [0u8; 16]; b[0..4].copy_from_slice(&id.to_le_bytes()); b };
    e.process_commands(&[
        f3(CommandType::SetScale, 0, 2.0, 2.0, 2.0),
        f3(CommandType::SetPosition, 1, 3.0, 0.0, 0.0),
        cmd(CommandType::SetParent, 1, p(0)),
        f3(CommandType::SetPosition, 2, 5.0, 0.0, 0.0),
        cmd(CommandType::SetParent, 2, p(1)),
    ]);
    e.update(1.0 / 60.0);
    let x = |id: u32| e.store.model_matrix(e.store.slot_of(id).unwrap())[12];
    assert_eq!(x(1), 6.0, "child offset must be scaled by the root");
    assert_eq!(x(2), 16.0, "grandchild must inherit root scale through the parent");
}

#[test]
fn v5b_self_parent_is_rejected() {
    let mut e = Engine::new();
    e.process_commands(&[spawn3d(0)]);
    let mut pp = [0u8; 16];
    pp[0..4].copy_from_slice(&0u32.to_le_bytes());
    e.process_commands(&[
        f3(CommandType::SetPosition, 0, 5.0, 0.0, 0.0),
        cmd(CommandType::SetParent, 0, pp),
    ]);
    e.update(1.0 / 60.0);
    let slot = e.store.slot_of(0).unwrap();
    let x = e.store.model_matrix(slot)[12];
    let mut kids = Vec::new();
    e.store.collect_children_ext(slot, &mut kids);
    assert_eq!(kids.len(), 0, "self-parenting must not register a child");
    assert_eq!(x, 5.0, "self-parenting must not square the model matrix");
    assert_eq!(e.store.parent_ext(slot), NO_LINK);
}

#[test]
fn v5c_parent_cycle_is_rejected() {
    let mut e = Engine::new();
    e.process_commands(&[spawn3d(0), spawn3d(1), spawn3d(2)]);
    let p = |id: u32| { let mut b = [0u8; 16]; b[0..4].copy_from_slice(&id.to_le_bytes()); b };
    e.process_commands(&[
        cmd(CommandType::SetParent, 1, p(0)),
        cmd(CommandType::SetParent, 2, p(1)),
        cmd(CommandType::SetParent, 0, p(2)),
    ]);
    e.update(1.0 / 60.0);
    let root = e.store.slot_of(0).unwrap();
    assert_eq!(e.store.parent_ext(root), NO_LINK,
        "closing a cycle must be rejected");
}

#[test]
fn v5d_parent_to_unknown_id_is_rejected() {
    let mut e = Engine::new();
    e.process_commands(&[spawn3d(1)]);
    let mut b = [0u8; 16];
    b[0..4].copy_from_slice(&77u32.to_le_bytes());
    e.process_commands(&[cmd(CommandType::SetParent, 1, b)]);
    e.update(1.0 / 60.0);
    let slot = e.store.slot_of(1).unwrap();
    assert_eq!(e.store.parent_ext(slot), NO_LINK, "no half-link towards a non-existent parent");
}

#[test]
fn v6_out_of_range_entity_id_is_rejected_not_allocated() {
    // v2 SpawnEntity for entity 10_000_000 (0x00989680): [cmd=1, flags=0, len=1 (u16 LE), id, payload=0, pad=0,0,0]
    let bytes = [
        0x01u8, 0x00, 0x01, 0x00,
        0x80, 0x96, 0x98, 0x00,
        0x00, 0x00, 0x00, 0x00,
    ];
    let cmds = parse_commands(&bytes);
    let mut e = Engine::new();
    e.process_commands(&cmds);
    assert!(e.store.entity_map.capacity() <= 1, "no allocation for an out-of-range id");
    assert_eq!(e.store.entity_map.rejected_ids(), 1);
    assert!(e.store.entity_map.get(10_000_000).is_none());
    assert_eq!(e.store.len(), 0, "no unmapped entity may be left in the store");
}

#[test]
fn v6b_u32_max_id_is_rejected() {
    let mut e = Engine::new();
    let mut p = [0u8; 16];
    p[0] = 1;
    e.process_commands(&[Command {
        cmd_type: CommandType::SpawnEntity, entity_id: u32::MAX, payload: p }]);
    e.process_commands(&[Command {
        cmd_type: CommandType::SpawnEntity, entity_id: 3, payload: p }]);
    assert_eq!(e.store.len(), 1, "only the legal spawn survives");
    assert!(e.store.slot_of(3).is_some(), "the legal id must still be mapped");
    assert_eq!(e.store.entity_map.rejected_ids(), 1);
}

#[test]
fn v6c_highest_legal_id_still_works() {
    let mut e = Engine::new();
    let mut p = [0u8; 16];
    p[0] = 1;
    let id = 1_048_575u32;
    e.process_commands(&[Command {
        cmd_type: CommandType::SpawnEntity, entity_id: id, payload: p }]);
    e.update(1.0 / 60.0);
    assert!(e.store.slot_of(id).is_some());
    assert_eq!(e.store.entity_map.rejected_ids(), 0);
}

#[test]
fn v7_unknown_opcode_resyncs_and_preserves_rest_of_batch() {
    let mut bytes = Vec::new();
    // Noop v2 (8B)
    bytes.extend_from_slice(&[0u8, 0, 0, 0, 0, 0, 0, 0]);
    // Unknown opcode 200 with 4B payload (12B total)
    bytes.extend_from_slice(&[200u8, 0, 4, 0, 0, 0, 0, 0, 1, 2, 3, 4]);
    // Noop v2 (8B) -> recovered cleanly via v2 resync!
    bytes.extend_from_slice(&[0u8, 0, 0, 0, 0, 0, 0, 0]);
    let cmds = parse_commands(&bytes);
    assert_eq!(cmds.len(), 2, "v2 framing resyncs past unknown opcode without losing later commands");
}

#[test]
fn v8_duplicate_spawn_retires_the_previous_entity() {
    let mut e = Engine::new();
    e.process_commands(&[spawn2d(5)]);
    e.update(1.0 / 60.0);
    e.process_commands(&[spawn2d(5)]);
    e.update(1.0 / 60.0);
    assert_eq!(e.store.len(), 1, "the previous entity must be retired, not orphaned");
    assert_eq!(e.store.gpu_entity_count(), 1);
    e.process_commands(&[despawn(5)]);
    e.update(1.0 / 60.0);
    assert_eq!(e.store.len(), 0);
    assert_eq!(e.store.gpu_entity_count(), 0);
}

#[test]
fn v9_nan_never_reaches_gpu_buffers() {
    let mut e = Engine::new();
    e.process_commands(&[spawn3d(0)]);
    e.process_commands(&[f3(CommandType::SetPosition, 0, 3.0, 4.0, 0.0)]);
    e.update(1.0 / 60.0);

    e.process_commands(&[
        f3(CommandType::SetPosition, 0, f32::NAN, f32::INFINITY, 0.0),
        f3(CommandType::SetScale, 0, f32::NAN, 1.0, 1.0),
        f3(CommandType::SetVelocity, 0, f32::NEG_INFINITY, 0.0, 0.0),
        f3(CommandType::SetDepth, 0, f32::NAN, 0.0, 0.0),
    ]);
    e.update(1.0 / 60.0);

    let t = e.store.gpu_transforms();
    assert!(t.iter().all(|v| v.is_finite()), "no NaN/Inf may reach the GPU transforms");
    assert_eq!((t[12], t[13]), (3.0, 4.0), "the last valid position must be kept");
    assert!(e.store.gpu_bounds().iter().all(|v| v.is_finite()));
}

#[test]
fn v9b_nan_does_not_poison_descendants() {
    let mut e = Engine::new();
    e.process_commands(&[spawn3d(0), spawn3d(1)]);
    let mut pp = [0u8; 16];
    pp[0..4].copy_from_slice(&0u32.to_le_bytes());
    e.process_commands(&[
        f3(CommandType::SetPosition, 0, 10.0, 0.0, 0.0),
        cmd(CommandType::SetParent, 1, pp),
        f3(CommandType::SetPosition, 0, f32::NAN, 0.0, 0.0),
    ]);
    e.update(1.0 / 60.0);
    let slot = e.store.slot_of(1).unwrap();
    let m = e.store.model_matrix(slot);
    assert!(m.iter().all(|v| v.is_finite()));
    assert_eq!(m[12], 10.0);
}

#[test]
fn v10_stale_dirty_bits_cleared_on_empty_frame() {
    let mut e = Engine::new();
    e.process_commands(&[spawn2d(0), spawn2d(1)]);
    e.update(1.0 / 60.0);
    e.process_commands(&[despawn(0), despawn(1)]);
    e.update(1.0 / 60.0);
    let bits_before = e.store.dirty_tracker.is_transform_dirty(0);
    assert!(!bits_before);
    assert_eq!(e.store.gpu_entity_count(), 0);
}
