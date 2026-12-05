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
    let h = e.world.get::<&PhysicsBodyHandle>(e.entity_map.get(id).unwrap()).unwrap().0;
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
