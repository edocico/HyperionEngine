//! Verification of snapshot_restore hardening findings. NOT part of the project.
#![cfg(feature = "dev-tools")]

use hyperion_core::engine::Engine;

fn hdr(entity_count: u32, map_len: u32) -> Vec<u8> {
    let mut d = Vec::new();
    d.extend_from_slice(b"HSNP");
    d.extend_from_slice(&2u32.to_le_bytes()); // version
    d.extend_from_slice(&0u64.to_le_bytes()); // tick
    d.extend_from_slice(&entity_count.to_le_bytes());
    d.extend_from_slice(&map_len.to_le_bytes());
    d
}

// S1 — Children.count is an unvalidated u8 written into a [u32; 32]
#[test]
fn s1_children_count_overflow_is_rejected() {
    let mut d = hdr(1, 0);
    d.extend_from_slice(&7u64.to_le_bytes()); // hecs id
    d.extend_from_slice(&(1u32 << 14).to_le_bytes()); // mask = Children only
    d.push(200); // count = 200, but slots is [u32; 32]
    d.extend_from_slice(&[0u8; 200 * 4]);

    let mut e = Engine::new();
    let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| e.snapshot_restore(&d)));
    println!("S1 restore panicked = {:?}, returned = {:?}", r.is_err(), r.as_ref().ok());
    assert!(r.is_ok(), "a corrupt Children.count must not trap the module");
    assert!(!r.unwrap(), "it must be reported as invalid data");
}

// S2 — LocalMatrix must survive every byte alignment
#[test]
fn s2_local_matrix_survives_every_alignment() {
    let mut results = Vec::new();
    for pad in 0..4usize {
        // pad the entity-map section so the component payload lands at every
        // possible alignment residue
        let mut d = hdr(1, pad as u32);
        for i in 0..pad {
            d.extend_from_slice(&(i as u32).to_le_bytes());
            d.extend_from_slice(&0u64.to_le_bytes());
            d.push(0);
        }
        d.extend_from_slice(&7u64.to_le_bytes());
        d.extend_from_slice(&(1u32 << 13).to_le_bytes()); // LocalMatrix
        d.extend_from_slice(&[0u8; 64]);
        let mut e = Engine::new();
        let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| e.snapshot_restore(&d)));
        results.push(r.is_err());
    }
    println!("S2 panic per entity-map padding 0..3 = {:?}", results);
    assert!(results.iter().all(|&p| !p),
        "restore must never trap on a misaligned LocalMatrix payload");
}

// S3 — a valid round-trip must preserve accumulator + listener + legacy matrices
#[test]
fn s3_snapshot_round_trip_preserves_frame_state() {
    use hyperion_core::ring_buffer::{Command, CommandType};
    let mut e = Engine::new();
    let mut p = [0u8; 16];
    p[0] = 1;
    e.process_commands(&[Command { cmd_type: CommandType::SpawnEntity, entity_id: 0, payload: p }]);
    let mut lp = [0u8; 16];
    lp[0..4].copy_from_slice(&10.0f32.to_le_bytes());
    e.process_commands(&[Command {
        cmd_type: CommandType::SetListenerPosition, entity_id: 0, payload: lp }]);
    e.update((1.0 / 60.0) * 1.5);
    let (alpha, lx, gpu_cnt) = (e.interpolation_alpha(), e.listener_x(), e.store.gpu_entity_count());
    let snap = e.snapshot_create();

    let mut e2 = Engine::new();
    assert!(e2.snapshot_restore(&snap));
    assert_eq!(alpha, e2.interpolation_alpha(),
        "the accumulator must survive the round trip (no tick-phase drift)");
    assert_eq!(e2.listener_x(), lx, "listener state must survive the round trip");
    assert_eq!(e2.store.gpu_entity_count(), gpu_cnt,
        "GPU entity count must be rebuilt on restore");
}

// S4 — state_hash must see hierarchy and activation changes
// (audit 2026-07, P2-7).
#[test]
fn s4_state_hash_sees_hierarchy_and_active() {
    use hyperion_core::ring_buffer::{Command, CommandType};
    let mk = |reparent: bool| {
        let mut e = Engine::new();
        let mut p = [0u8; 16];
        p[0] = 1;
        e.process_commands(&[
            Command { cmd_type: CommandType::SpawnEntity, entity_id: 0, payload: p },
            Command { cmd_type: CommandType::SpawnEntity, entity_id: 1, payload: p },
        ]);
        if reparent {
            let mut pp = [0u8; 16];
            pp[0..4].copy_from_slice(&0u32.to_le_bytes());
            e.process_commands(&[Command {
                cmd_type: CommandType::SetParent, entity_id: 1, payload: pp }]);
        }
        e.update(1.0 / 60.0);
        e.state_hash()
    };
    let (a, b) = (mk(false), mk(true));
    println!("S4 hash flat={a:016x} reparented={b:016x}");
    assert_ne!(a, b, "a real re-parent must change the determinism hash");

    // …and the hash is still reproducible for identical inputs.
    assert_eq!(mk(true), b, "same input must yield the same hash");
    assert_eq!(mk(false), a);
}

/// The hash must not depend on the ORDER children happen to sit in — the inline
/// array uses swap-remove, so removal history would otherwise leak in.
#[test]
fn s4b_state_hash_is_child_order_independent() {
    use hyperion_core::ring_buffer::{Command, CommandType};
    let build = |order: [u32; 3]| {
        let mut e = Engine::new();
        let mut p = [0u8; 16];
        p[0] = 1;
        let spawns: Vec<Command> = (0..4u32)
            .map(|id| Command { cmd_type: CommandType::SpawnEntity, entity_id: id, payload: p })
            .collect();
        e.process_commands(&spawns);
        let links: Vec<Command> = order
            .iter()
            .map(|&id| {
                let mut pp = [0u8; 16];
                pp[0..4].copy_from_slice(&0u32.to_le_bytes());
                Command { cmd_type: CommandType::SetParent, entity_id: id, payload: pp }
            })
            .collect();
        e.process_commands(&links);
        e.update(1.0 / 60.0);
        let par_slot = e.store.slot_of(0).unwrap();
        let mut stored = Vec::new();
        e.store.collect_children_ext(par_slot, &mut stored);
        (e.state_hash(), stored)
    };
    let (h1, s1) = build([1, 2, 3]);
    let (h2, s2) = build([3, 2, 1]);
    assert_ne!(s1, s2, "the stored intrusive list order really does differ");
    assert_eq!(h1, h2, "but the hash must not depend on it");
}

#[cfg(feature = "physics-2d")]
#[test]
fn s5_overlapping_pairs_reannounce_after_snapshot_restore() {
    use hyperion_core::physics::PhysicsConfig;
    use hyperion_core::rapier2d;
    use hyperion_core::ring_buffer::{Command, CommandType};

    let cmd = |t: CommandType, id: u32, payload: [u8; 16]| Command { cmd_type: t, entity_id: id, payload };
    let spawn2d = |id: u32| {
        let mut p = [0u8; 16];
        p[0] = 1;
        cmd(CommandType::SpawnEntity, id, p)
    };
    let body = |id: u32, kind: u8| {
        let mut p = [0u8; 16];
        p[0] = kind;
        cmd(CommandType::CreateRigidBody, id, p)
    };
    let collider = |id: u32, shape: u8, a: f32, b: f32| {
        let mut p = [0u8; 16];
        p[0] = shape;
        p[1..5].copy_from_slice(&a.to_le_bytes());
        p[5..9].copy_from_slice(&b.to_le_bytes());
        cmd(CommandType::CreateCollider, id, p)
    };
    let mut sensor = [0u8; 16];
    sensor[0] = 1;
    let mut events = [0u8; 16];
    events[0] = 1;

    let mut src = Engine::new();
    assert!(src.configure_physics(PhysicsConfig {
        units_per_meter: 1.0,
        gravity: rapier2d::math::Vector::new(0.0, 0.0),
    }));
    src.process_commands(&[
        spawn2d(1), body(1, 1), collider(1, 1, 2.0, 2.0),
        cmd(CommandType::SetColliderSensor, 1, sensor), cmd(CommandType::SetColliderEvents, 1, events),
        spawn2d(2), body(2, 0), collider(2, 0, 0.5, 0.0),
        cmd(CommandType::SetColliderEvents, 2, events),
    ]);
    src.update(1.0 / 60.0);
    assert_eq!(src.physics.frame_collision_events.len(), 1, "premise: initial overlap fires Started");
    assert_eq!(src.physics.frame_collision_events[0].event_type, 0);

    // Second frame while staying overlapping emits nothing before snapshot.
    src.update(1.0 / 60.0);
    assert!(src.physics.frame_collision_events.is_empty());

    let snap = src.snapshot_create();
    let mut dst = Engine::new();
    assert!(dst.snapshot_restore(&snap));
    dst.update(1.0 / 60.0);
    assert_eq!(dst.physics.frame_collision_events.len(), 1, "restoring rebuilt narrow phase re-announces overlap");
    let ev = dst.physics.frame_collision_events[0];
    assert_eq!((ev.event_type, ev.is_sensor, ev.removed), (0, 1, 0));
}

fn overwrite_unique_f32(buf: &mut [u8], sentinel: f32, replacement: f32, range: std::ops::Range<usize>) {
    let needle = sentinel.to_le_bytes();
    let repl = replacement.to_le_bytes();
    let slice = &mut buf[range];
    let matches: Vec<usize> = slice
        .windows(4)
        .enumerate()
        .filter_map(|(i, w)| (w == needle).then_some(i))
        .collect();
    assert_eq!(
        matches.len(),
        1,
        "expected unique sentinel {sentinel} in snapshot slice, found {} occurrences",
        matches.len()
    );
    let idx = matches[0];
    slice[idx..idx + 4].copy_from_slice(&repl);
}

#[test]
fn s6_snapshot_restore_rejects_non_finite_entity_floats_and_preserves_prior_state() {
    use hyperion_core::engine::FIXED_DT;
    use hyperion_core::ring_buffer::{Command, CommandType};

    let cmd = |t: CommandType, id: u32, payload: [u8; 16]| Command {
        cmd_type: t,
        entity_id: id,
        payload,
    };
    let f1 = |t: CommandType, id: u32, a: f32| {
        let mut p = [0u8; 16];
        p[0..4].copy_from_slice(&a.to_le_bytes());
        cmd(t, id, p)
    };
    let f3 = |t: CommandType, id: u32, a: f32, b: f32, c: f32| {
        let mut p = [0u8; 16];
        p[0..4].copy_from_slice(&a.to_le_bytes());
        p[4..8].copy_from_slice(&b.to_le_bytes());
        p[8..12].copy_from_slice(&c.to_le_bytes());
        cmd(t, id, p)
    };
    let f4 = |t: CommandType, id: u32, a: f32, b: f32, c: f32, d: f32| {
        let mut p = [0u8; 16];
        p[0..4].copy_from_slice(&a.to_le_bytes());
        p[4..8].copy_from_slice(&b.to_le_bytes());
        p[8..12].copy_from_slice(&c.to_le_bytes());
        p[12..16].copy_from_slice(&d.to_le_bytes());
        cmd(t, id, p)
    };

    let mut dst = Engine::new();
    let mut sp99 = [0u8; 16];
    sp99[0] = 1;
    dst.process_commands(&[
        cmd(CommandType::SpawnEntity, 99, sp99),
        f3(CommandType::SetPosition, 99, 12.0, 34.0, 0.0),
        f4(CommandType::SetAmbientLight, 0, 0.1, 0.2, 0.3, 1.0),
    ]);
    dst.update(FIXED_DT);
    let expected_hash = dst.state_hash();

    // Source engine with unique sentinel floats across 3D and 2D entity components.
    let mut src = Engine::new();
    let mut sp2d = [0u8; 16];
    sp2d[0] = 1;
    src.process_commands(&[
        cmd(CommandType::SpawnEntity, 1, [0u8; 16]),
        f3(CommandType::SetPosition, 1, 11.25, 22.25, 33.25),
        f3(CommandType::SetVelocity, 1, 1.375, 2.375, 3.375),
        f4(CommandType::SetRotation, 1, 0.0, 0.0, 0.0, 1.0),
        f3(CommandType::SetScale, 1, 1.625, 2.625, 3.625),
        f1(CommandType::SetBoundingRadius, 1, 7.875),
        f4(CommandType::SetPrimParams0, 1, 0.125, 0.25, 0.375, 0.5),
        cmd(CommandType::SpawnEntity, 2, sp2d),
        f3(CommandType::SetPosition, 2, 44.125, 55.125, 0.0),
        f1(CommandType::SetDepth, 2, 6.75),
    ]);
    let snap = src.snapshot_create();
    let end = snap.len() - 57;

    let cases = [
        ("position NaN", 11.25f32, f32::NAN),
        ("velocity Inf", 1.375f32, f32::INFINITY),
        ("scale -Inf", 1.625f32, f32::NEG_INFINITY),
        ("bounding_radius NaN", 7.875f32, f32::NAN),
        ("bounding_radius negative", 7.875f32, -1.0),
        ("prim_params NaN", 0.125f32, f32::NAN),
        ("transform2d NaN", 44.125f32, f32::NAN),
        ("depth NaN", 6.75f32, f32::NAN),
    ];

    for (label, sentinel, bad_val) in cases {
        let mut corrupt = snap.clone();
        overwrite_unique_f32(&mut corrupt, sentinel, bad_val, 24..end);
        assert!(
            !dst.snapshot_restore(&corrupt),
            "corrupt snapshot ({label}) must be rejected"
        );
        assert_eq!(
            dst.state_hash(),
            expected_hash,
            "rejected snapshot ({label}) must leave prior engine state intact"
        );
        assert!(dst.store.slot_of(99).is_some());
        assert!(dst.store.slot_of(1).is_none());
    }

    // Also test non-finite Rotation & ModelMatrix (using non-identity rotation 0.6 / 0.8).
    let mut src_rot = Engine::new();
    src_rot.process_commands(&[
        cmd(CommandType::SpawnEntity, 1, [0u8; 16]),
        f4(CommandType::SetRotation, 1, 0.0, 0.0, 0.6, 0.8),
    ]);
    src_rot.update(FIXED_DT);
    let snap_rot = src_rot.snapshot_create();
    let mut corrupt_rot = snap_rot.clone();
    // 0.6 appears only in Rotation[2] (ModelMatrix holds 1-2*0.6^2 = 0.28 and 2*0.6*0.8 = 0.96).
    overwrite_unique_f32(&mut corrupt_rot, 0.6f32, f32::NAN, 24..snap_rot.len() - 57);
    assert!(!dst.snapshot_restore(&corrupt_rot));
    assert_eq!(dst.state_hash(), expected_hash);

    let mut corrupt_mat = snap_rot.clone();
    // 0.28f32 (= 1 - 2 * 0.6^2) appears in ModelMatrix diagonal [0] and [5].
    let needle = (1.0f32 - 2.0 * 0.6f32 * 0.6f32).to_le_bytes();
    let idx = corrupt_mat[24..snap_rot.len() - 57]
        .windows(4)
        .position(|w| w == needle)
        .expect("model_matrix diagonal entry")
        + 24;
    corrupt_mat[idx..idx + 4].copy_from_slice(&f32::NAN.to_le_bytes());
    assert!(!dst.snapshot_restore(&corrupt_mat));
    assert_eq!(dst.state_hash(), expected_hash);
}

#[cfg(feature = "physics-2d")]
#[test]
fn s7_snapshot_restore_rejects_corrupt_physics_floats_and_dimensions_preserving_state() {
    use hyperion_core::engine::FIXED_DT;
    use hyperion_core::physics::PhysicsConfig;
    use hyperion_core::rapier2d;
    use hyperion_core::ring_buffer::{Command, CommandType};

    let cmd = |t: CommandType, id: u32, payload: [u8; 16]| Command {
        cmd_type: t,
        entity_id: id,
        payload,
    };
    let spawn2d = |id: u32| {
        let mut p = [0u8; 16];
        p[0] = 1;
        cmd(CommandType::SpawnEntity, id, p)
    };
    let body = |id: u32, kind: u8| {
        let mut p = [0u8; 16];
        p[0] = kind;
        cmd(CommandType::CreateRigidBody, id, p)
    };
    let collider = |id: u32, shape: u8, a: f32, b: f32| {
        let mut p = [0u8; 16];
        p[0] = shape;
        p[1..5].copy_from_slice(&a.to_le_bytes());
        p[5..9].copy_from_slice(&b.to_le_bytes());
        cmd(CommandType::CreateCollider, id, p)
    };
    let f1 = |t: CommandType, id: u32, a: f32| {
        let mut p = [0u8; 16];
        p[0..4].copy_from_slice(&a.to_le_bytes());
        cmd(t, id, p)
    };
    let f2 = |t: CommandType, id: u32, a: f32, b: f32| {
        let mut p = [0u8; 16];
        p[0..4].copy_from_slice(&a.to_le_bytes());
        p[4..8].copy_from_slice(&b.to_le_bytes());
        cmd(t, id, p)
    };

    let mut dst = Engine::new();
    dst.process_commands(&[
        spawn2d(50), f2(CommandType::SetPosition, 50, 3.0, 4.0), body(50, 0), collider(50, 0, 1.0, 0.0),
    ]);
    dst.update(FIXED_DT);
    let expected_hash = dst.state_hash();

    let mut src = Engine::new();
    assert!(src.configure_physics(PhysicsConfig {
        units_per_meter: 1.0,
        gravity: rapier2d::math::Vector::new(0.0, 0.0),
    }));

    let mut j_rev = [0u8; 16];
    j_rev[0..4].copy_from_slice(&7u32.to_le_bytes());
    j_rev[4..8].copy_from_slice(&2u32.to_le_bytes());
    j_rev[8..12].copy_from_slice(&2.625f32.to_le_bytes()); // unique anchor_ax
    let mut j_lim = [0u8; 16];
    j_lim[0..4].copy_from_slice(&7u32.to_le_bytes());
    j_lim[4..8].copy_from_slice(&(-1.375f32).to_le_bytes()); // unique limit min
    j_lim[8..12].copy_from_slice(&1.375f32.to_le_bytes()); // unique limit max
    let mut j_mot = [0u8; 16];
    j_mot[0..4].copy_from_slice(&7u32.to_le_bytes());
    j_mot[4..8].copy_from_slice(&3.625f32.to_le_bytes()); // unique target_vel
    j_mot[8..12].copy_from_slice(&17.625f32.to_le_bytes()); // unique max_force

    let mut cc_cfg = [0u8; 16];
    cc_cfg[0] = 0x01 | 0x02 | 0x08;
    cc_cfg[1..5].copy_from_slice(&0.875f32.to_le_bytes()); // unique climb
    cc_cfg[5..9].copy_from_slice(&0.8125f32.to_le_bytes()); // unique slide_angle
    cc_cfg[9..11].copy_from_slice(&475u16.to_le_bytes()); // 4.75 step_h
    cc_cfg[11..13].copy_from_slice(&575u16.to_le_bytes()); // 5.75 step_w
    cc_cfg[13..15].copy_from_slice(&675u16.to_le_bytes()); // 6.75 snap_d

    let mut seg_p = [0u8; 16];
    seg_p[0..4].copy_from_slice(&(-9.125f32).to_le_bytes());
    seg_p[4..8].copy_from_slice(&1.125f32.to_le_bytes());
    seg_p[8..12].copy_from_slice(&9.125f32.to_le_bytes());
    seg_p[12..16].copy_from_slice(&(-1.125f32).to_le_bytes());

    src.process_commands(&[
        // Entity 1: ball collider, custom damping/density/friction/restitution
        spawn2d(1), f2(CommandType::SetPosition, 1, 12.125, 0.0), body(1, 0),
        f1(CommandType::SetLinearDamping, 1, 1.875),
        f1(CommandType::SetAngularDamping, 1, 2.875),
        collider(1, 0, 3.125, 0.0),
        f1(CommandType::SetColliderDensity, 1, 4.125),
        f1(CommandType::SetColliderFriction, 1, 0.375),
        f1(CommandType::SetColliderRestitution, 1, 0.625),
        // Entity 2: cuboid collider (half-extents 3.25 x 4.25)
        spawn2d(2), f2(CommandType::SetPosition, 2, 24.125, 0.0), body(2, 1),
        collider(2, 1, 6.5, 8.5),
        // Entity 3: capsule collider + CC
        spawn2d(3), f2(CommandType::SetPosition, 3, 40.125, 0.0), body(3, 2),
        collider(3, 2, 5.125, 2.125),
        cmd(CommandType::CreateCharacterController, 3, [0u8; 16]),
        cmd(CommandType::SetCharacterConfig, 3, cc_cfg),
        // Entity 4: segment collider
        spawn2d(4), f2(CommandType::SetPosition, 4, 60.125, 0.0), body(4, 1),
        cmd(CommandType::CreateSegmentCollider, 4, seg_p),
        cmd(CommandType::CreateRevoluteJoint, 1, j_rev),
        cmd(CommandType::SetJointLimits, 1, j_lim),
        cmd(CommandType::SetJointMotor, 1, j_mot),
    ]);
    src.update(FIXED_DT);

    let snap = src.snapshot_create();
    let trailer_start = snap.len() - 57;
    let phys_cases = [
        ("body linear_damping NaN", 1.875f32, f32::NAN),
        ("body linear_damping negative", 1.875f32, -0.5),
        ("body angular_damping negative", 2.875f32, -0.25),
        ("ball radius NaN", 3.125f32, f32::NAN),
        ("ball radius zero", 3.125f32, 0.0),
        ("ball radius negative", 3.125f32, -1.0),
        ("cuboid half_extent zero", 3.25f32, 0.0),
        ("cuboid half_extent negative", 4.25f32, -2.0),
        ("capsule half_height zero", 5.125f32, 0.0),
        ("capsule radius NaN", 2.125f32, f32::NAN),
        ("segment endpoint NaN", 9.125f32, f32::NAN),
        ("collider density negative", 4.125f32, -1.0),
        ("collider friction NaN", 0.375f32, f32::NAN),
        ("collider restitution negative", 0.625f32, -0.1),
        ("joint anchor NaN", 2.625f32, f32::NAN),
        ("joint motor vel NaN", 3.625f32, f32::NAN),
        ("joint motor max_force Inf", 17.625f32, f32::INFINITY),
        ("joint limit min > max", -1.375f32, 5.0),
        ("cc climb NaN", 0.875f32, f32::NAN),
        ("cc slide_angle NaN", 0.8125f32, f32::NAN),
        ("cc step_h negative", 4.75f32, -0.1),
        ("cc step_w NaN", 5.75f32, f32::NAN),
        ("cc snap_d negative", 6.75f32, -0.05),
    ];

    for (label, sentinel, bad_val) in phys_cases {
        let mut corrupt = snap.clone();
        overwrite_unique_f32(&mut corrupt, sentinel, bad_val, 24..trailer_start);
        assert!(
            !dst.snapshot_restore(&corrupt),
            "corrupt physics snapshot ({label}) must be rejected"
        );
        assert_eq!(
            dst.state_hash(),
            expected_hash,
            "rejected physics snapshot ({label}) must leave prior state intact"
        );
        assert_eq!(dst.physics.body_count(), 1);
    }
}
