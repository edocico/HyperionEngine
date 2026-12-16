//! Verification of ring buffer + dirty tracker edge cases. NOT part of the project.

use hyperion_core::engine::Engine;
use hyperion_core::ring_buffer::{Command, CommandType, RingBufferConsumer};
use hyperion_core::store::HyperionStore;

const HDR: usize = 32;

fn mkbuf(capacity: usize, write_head: u32, data: &[u8]) -> (Vec<u8>, usize) {
    let mut buf = vec![0u8; HDR + capacity];
    buf[0..4].copy_from_slice(&write_head.to_le_bytes());
    buf[8..12].copy_from_slice(&(capacity as u32).to_le_bytes());
    buf[HDR..HDR + data.len()].copy_from_slice(data);
    (buf, capacity)
}

// R1 — an unknown opcode must resynchronise, not park the consumer forever
// (audit 2026-07, P2-2).
#[test]
fn r1_drain_resyncs_after_an_unknown_opcode() {
    // v2 unknown opcode 200 (8B header + 4B payload = 12B) followed by Noop v2 (8B)
    let data = [
        200u8, 0, 4, 0, 0, 0, 0, 0, 1, 2, 3, 4,
        0u8, 0, 0, 0, 0, 0, 0, 0,
    ];
    let (mut buf, cap) = mkbuf(64, 20, &data);
    let mut c = unsafe { RingBufferConsumer::new(buf.as_mut_ptr(), cap) };
    let a = c.drain().len();
    println!("R1 first drain: {a} commands, dropped {} bytes, available now {}",
        c.dropped_bytes(), c.available());
    assert_eq!(a, 1, "v2 resync skips unknown opcode and delivers the trailing Noop");
    assert_eq!(c.available(), 0, "the consumer must resynchronise to write_head");
    assert_eq!(c.dropped_bytes(), 12, "and report exactly what it discarded");

    // The stream keeps working afterwards.
    let good = [0u8, 0, 0, 0, 0, 0, 0, 0]; // Noop v2 (8B)
    buf[32 + 20..32 + 28].copy_from_slice(&good);
    buf[0..4].copy_from_slice(&28u32.to_le_bytes()); // advance write_head
    assert_eq!(c.drain().len(), 1, "later commands must still be delivered");
}

// R2 — a zero capacity must be rejected, not divide by zero (WASM trap).
#[test]
fn r2_zero_capacity_is_rejected() {
    let (mut buf, _) = mkbuf(0, 5, &[]);
    let mut c = unsafe { RingBufferConsumer::new(buf.as_mut_ptr(), 0) };
    let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| c.drain()));
    println!("R2 drain with capacity 0 panicked = {}", r.is_err());
    assert!(r.is_ok(), "capacity 0 must not trap the worker");
    assert!(r.unwrap().is_empty());
}

// A write_head past the end of the ring used to make drain() spin forever,
// filling an unbounded Vec (audit 2026-07, P2-2).
#[test]
fn r2b_out_of_range_write_head_is_rejected() {
    let (mut buf, cap) = mkbuf(64, 74, &[0u8; 64]);
    let mut c = unsafe { RingBufferConsumer::new(buf.as_mut_ptr(), cap) };
    let done = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let cmds = c.drain();
    done.store(true, std::sync::atomic::Ordering::SeqCst);
    println!("R2b drain with write_head 74 > capacity 64 -> {} commands", cmds.len());
    assert!(cmds.is_empty(), "an inconsistent header must yield nothing, not hang");
}

// R3 — available() cannot distinguish full from empty
#[test]
fn r3_full_reads_as_empty() {
    let (mut buf, cap) = mkbuf(16, 16, &[0u8; 16]);
    // write_head == capacity, read_head == 0 -> 16 bytes pending
    let c = unsafe { RingBufferConsumer::new(buf.as_mut_ptr(), cap) };
    println!("R3 available with wh=16 cap=16 -> {}", c.available());
    // and the wrapped form wh=0 (producer wrote exactly `capacity` bytes) reads as empty
    let (mut buf2, cap2) = mkbuf(16, 0, &[0u8; 16]);
    let c2 = unsafe { RingBufferConsumer::new(buf2.as_mut_ptr(), cap2) };
    println!("R3 available with wh=0 (buffer exactly full) -> {}", c2.available());
    assert_eq!(c2.available(), 0,
        "R3 CONFIRMED: a exactly-full buffer is indistinguishable from empty; usable size is cap-1");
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
