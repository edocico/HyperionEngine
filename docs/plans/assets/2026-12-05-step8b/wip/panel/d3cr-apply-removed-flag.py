"""Option E on top of F1: export Rapier's REMOVED flag in byte 10 of the 12-byte
collision record (the first pad byte), and read it in TS. Anchors must be unique."""
import sys, pathlib

root = pathlib.Path(sys.argv[1])
P = root / "crates/hyperion-core/src/physics.rs"
T = root / "ts/src/physics-api.ts"
TT = root / "ts/src/physics-api.test.ts"
V = root / "crates/hyperion-core/tests/verify_collider_reuse.rs"

def sub(path, old, new):
    text = path.read_text()
    n = text.count(old)
    assert n == 1, f"{path.name}: anchor found {n} times:\n{old}"
    path.write_text(text.replace(old, new))

# Rust: the record
sub(P, """        pub is_sensor: u8,       // 1B
        pub _pad: [u8; 2],       // 2B alignment
    }  // 12 bytes total, 4-byte aligned""", """        pub is_sensor: u8,       // 1B
        /// Bit 0: REMOVED — a Stopped fired because one of the two colliders
        /// was removed (despawn, destroyed body or collider, replaced collider).
        pub flags: u8,           // 1B
        pub _pad: u8,            // 1B alignment
    }  // 12 bytes total, 4-byte aligned""")
sub(P, """                    is_sensor: if event.sensor() { 1 } else { 0 },
                    _pad: [0; 2],""", """                    is_sensor: if event.sensor() { 1 } else { 0 },
                    flags: u8::from(event.removed()),
                    _pad: 0,""")
sub(P, """            is_sensor: 1,
            _pad: [0; 2],""", """            is_sensor: 1,
            flags: 0,
            _pad: 0,""")

# TS: type + parse
sub(T, """export interface CollisionEvent {
  entityA: number;
  entityB: number;
  started: boolean;
  isSensor: boolean;
}""", """export interface CollisionEvent {
  entityA: number;
  entityB: number;
  started: boolean;
  isSensor: boolean;
  /** A Stopped fired because one of the two colliders was removed (despawn,
   *  destroyed body or collider, replaced collider), not because they separated. */
  removed: boolean;
}""")
sub(T, """      isSensor: dv.getUint8(off + 9) !== 0,
    };""", """      isSensor: dv.getUint8(off + 9) !== 0,
      removed: (dv.getUint8(off + 10) & 1) !== 0,
    };""")
sub(TT, """    expect(events[0]).toEqual({ entityA: 10, entityB: 20, started: true, isSensor: false });
    expect(events[1]).toEqual({ entityA: 30, entityB: 40, started: false, isSensor: true });
  });""", """    expect(events[0]).toEqual({ entityA: 10, entityB: 20, started: true, isSensor: false, removed: false });
    expect(events[1]).toEqual({ entityA: 30, entityB: 40, started: false, isSensor: true, removed: false });
  });

  it('reads the REMOVED flag from byte 10', () => {
    const buf = new ArrayBuffer(12);
    const dv = new DataView(buf);
    dv.setUint32(0, 1, true);
    dv.setUint32(4, 2, true);
    dv.setUint8(8, 1);
    dv.setUint8(10, 1);
    expect(drainCollisionEvents(buf, 0, 1)[0]).toEqual(
      { entityA: 1, entityB: 2, started: false, isSensor: false, removed: true });
  });""")

# Rust: one more test in the experiment file
text = V.read_text()
text += """
// REMOVED flag: the removal Stopped carries bit 0, a separation Stopped does not.
#[test]
fn c6_removed_flag_tells_a_removal_from_a_separation() {
    let mut e = overlapping_pair();
    let mut tp = [0u8; 16];
    tp[0..4].copy_from_slice(&500.0f32.to_le_bytes());
    tp[4..8].copy_from_slice(&0.0f32.to_le_bytes());
    e.process_commands(&[cmd(CommandType::TeleportBody, 1, tp)]);
    let sep = collect(&mut e, 2);
    let sep_stops: Vec<_> = sep.iter().filter(|ev| ev.event_type == 1).map(|ev| ev.flags).collect();
    println!("C6 separation stop flags = {sep_stops:?}");
    assert_eq!(sep_stops, vec![0]);

    let mut e = overlapping_pair();
    e.process_commands(&[despawn(1)]);
    let rem = collect(&mut e, 2);
    let rem_stops: Vec<_> = rem.iter().filter(|ev| ev.event_type == 1).map(|ev| ev.flags).collect();
    println!("C6 removal stop flags = {rem_stops:?}");
    assert_eq!(rem_stops, vec![1]);
}
"""
V.write_text(text)
print("REMOVED flag applied")
