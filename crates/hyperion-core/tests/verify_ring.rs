//! Verification of ring buffer + dirty tracker edge cases. NOT part of the project.

use hyperion_core::engine::Engine;
use hyperion_core::ring_buffer::{Command, CommandType, for_each_v2_record};
use hyperion_core::store::HyperionStore;

// R1 — v2 streaming parser resynchronises cleanly past an unknown opcode without losing later commands.
#[test]
fn r1_streaming_parser_resyncs_after_an_unknown_opcode() {
    let mut data = vec![
        200u8, 0, 4, 0, 0, 0, 0, 0, 1, 2, 3, 4, // unknown opcode (12B)
        0u8, 0, 0, 0, 0, 0, 0, 0,               // Noop v2 (8B)
    ];
    let mut cmds = Vec::new();
    let (consumed, dropped, rejected) = for_each_v2_record(&data, |opt, _flags| {
        if let Some(c) = opt {
            cmds.push(c);
        }
    });
    assert_eq!(consumed, data.len());
    assert_eq!(dropped, 12);
    assert_eq!(rejected, 1);
    assert_eq!(cmds.len(), 1);

    // Subsequent valid record still decodes cleanly
    data.extend_from_slice(&[0u8, 0, 0, 0, 0, 0, 0, 0]);
    cmds.clear();
    let (c2, d2, _) = for_each_v2_record(&data, |opt, _| {
        if let Some(c) = opt {
            cmds.push(c);
        }
    });
    assert_eq!(c2, data.len());
    assert_eq!(d2, 12);
    assert_eq!(cmds.len(), 2);
}

// R2 — empty and short (< 8B header) slices never panic and consume zero bytes cleanly.
#[test]
fn r2_empty_and_short_header_slices_are_safe() {
    let mut called = 0;
    assert_eq!(for_each_v2_record(&[], |_, _| called += 1), (0, 0, 0));
    assert_eq!(for_each_v2_record(&[1, 0, 1, 0], |_, _| called += 1), (0, 0, 0));
    assert_eq!(called, 0);
}

// R3 — truncated trailing payload stops at the boundary without counting as dropped bytes.
#[test]
fn r3_truncated_trailing_payload_stops_without_drop() {
    let data = [
        0u8, 0, 0, 0, 0, 0, 0, 0, // complete Noop (8B)
        3u8, 0, 12, 0, 1, 0, 0, 0, 0, 0, 0, 0, // SetPosition missing last 8B of payload
    ];
    let mut count = 0;
    let (consumed, dropped, rejected) = for_each_v2_record(&data, |opt, _| {
        if opt.is_some() {
            count += 1;
        }
    });
    assert_eq!(count, 1);
    assert_eq!(consumed, 8);
    assert_eq!(dropped, 0);
    assert_eq!(rejected, 0);
}

#[test]
fn r4_empty_frame_clears_dirty_bits() {
    let mut store = HyperionStore::new();
    store.dirty_tracker.ensure_capacity(8);
    store.dirty_tracker.mark_transform_dirty(0);
    store.dirty_tracker.mark_transform_dirty(5);
    store.collect_and_cache_dirty();
    assert!(!store.dirty_tracker.is_transform_dirty(0),
        "stale bits must not be inherited by the next frame's slots");
    assert!(!store.dirty_tracker.is_transform_dirty(5));
}

#[test]
fn r5_staging_pointer_is_reused_across_frames() {
    let mut e = Engine::new();
    let mut p = [0u8; 16];
    p[0] = 1;
    e.process_commands(&[Command { cmd_type: CommandType::SpawnEntity, entity_id: 0, payload: p }]);
    e.update(1.0 / 60.0);
    let p1 = e.store.staging_ptr();
    let mut v = [0u8; 16];
    v[0..4].copy_from_slice(&5.0f32.to_le_bytes());
    e.process_commands(&[Command { cmd_type: CommandType::SetPosition, entity_id: 0, payload: v }]);
    e.update(1.0 / 60.0);
    let p2 = e.store.staging_ptr();
    assert_eq!(p1, p2, "reusable staging vec keeps buffer allocation when dirty count stays within capacity");
}

#[test]
fn r6_bounding_radius_follows_scale() {
    let mut e = Engine::new();
    e.process_commands(&[Command {
        cmd_type: CommandType::SpawnEntity, entity_id: 0, payload: [0u8; 16] }]);
    let mut s = [0u8; 16];
    s[0..4].copy_from_slice(&2000.0f32.to_le_bytes());
    s[4..8].copy_from_slice(&1000.0f32.to_le_bytes());
    s[8..12].copy_from_slice(&1.0f32.to_le_bytes());
    e.process_commands(&[Command {
        cmd_type: CommandType::SetScale, entity_id: 0, payload: s }]);
    e.update(1.0 / 60.0);
    let slot = e.store.slot_of(0).unwrap();
    let r = e.store.bounding_radius(slot);
    let expected = (1000.0f32 * 1000.0 + 500.0 * 500.0 + 0.25).sqrt();
    assert!((r - expected).abs() < 0.01, "radius {r} should be {expected}");
    assert!((e.store.gpu_bounds()[slot * 4 + 3] - expected).abs() < 0.01);
}

#[test]
fn r6b_explicit_bounding_radius_wins() {
    let mut e = Engine::new();
    e.process_commands(&[Command {
        cmd_type: CommandType::SpawnEntity, entity_id: 0, payload: [0u8; 16] }]);
    let mut s = [0u8; 16];
    s[0..4].copy_from_slice(&100.0f32.to_le_bytes());
    s[4..8].copy_from_slice(&100.0f32.to_le_bytes());
    s[8..12].copy_from_slice(&1.0f32.to_le_bytes());
    let mut r = [0u8; 16];
    r[0..4].copy_from_slice(&7.5f32.to_le_bytes());
    e.process_commands(&[
        Command { cmd_type: CommandType::SetScale, entity_id: 0, payload: s },
        Command { cmd_type: CommandType::SetBoundingRadius, entity_id: 0, payload: r },
    ]);
    e.update(1.0 / 60.0);
    let slot = e.store.slot_of(0).unwrap();
    assert_eq!(e.store.bounding_radius(slot), 7.5);

    let mut back = [0u8; 16];
    back[0..4].copy_from_slice(&(-1.0f32).to_le_bytes());
    e.process_commands(&[Command {
        cmd_type: CommandType::SetBoundingRadius, entity_id: 0, payload: back }]);
    e.update(1.0 / 60.0);
    let auto = e.store.bounding_radius(slot);
    assert!(auto > 50.0, "a negative value must restore automatic derivation, got {auto}");
}
