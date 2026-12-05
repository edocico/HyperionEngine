### Task 3: i sensori prendono le coppie cinematiche; il ritmo delle forze di contatto (Rust)

La decisione 4 (i). Rapier prova una coppia di collider solo per le combinazioni di tipi di corpo che le `ActiveCollisionTypes` ammettono, e il default è `DYNAMIC_DYNAMIC | DYNAMIC_KINEMATIC | DYNAMIC_FIXED` (`rapier2d-0.34.0/src/geometry/collider_components.rs:339-345`): oggi un personaggio cinematico che entra in una zona trigger fissa non dà nessun evento, e nemmeno una zona su un corpo cinematico, il trigger di una piattaforma mobile. La narrow phase scarta una coppia solo quando la rifiutano ENTRAMBI i collider (`src/geometry/narrow_phase.rs:753-758` in `compute_intersections`, lo stesso test a `:893-898` in `compute_contacts`), quindi basta allargare il lato del sensore: `collision_types_for(is_sensor)` dà a un sensore il default più `KINEMATIC_FIXED | KINEMATIC_KINEMATIC`, a un solido il default. Una coppia con un sensore è un test d'intersezione, senza contatti né forze. I solidi restano come sono: allargati anche loro, un solido cinematico che attraversa un muro fisso darebbe `Started` e `Stopped` di contatto, entro la distanza di predizione, per una coppia che nessun solver separa (la mutazione S5 dello Step 6). I tipi vanno messi nei tre punti dove un collider prende il suo tipo: la costruzione (`build_collider_shape`, `.sensor(pending.is_sensor)` a `physics.rs:866` dopo il Task 2, `:834` a `b60ba08`), il `SetColliderSensor` dal vivo (`physics_commands.rs:427`) e la catena del restore (`.sensor(is_sensor != 0)` a `physics.rs:1344` dopo il Task 2, `:1312` a `b60ba08`), che ricostruisce ogni collider da sé. `set_sensor` cambia il tipo del collider (sensore o solido), non le coppie di corpi che prova, e `set_active_collision_types` non alza nessun flag di cambiamento (`src/geometry/collider.rs:184-187`; `set_sensor` alza `ColliderChanges::TYPE` quando il tipo cambia, `:275-285`): con la sola costruzione, un sensore acceso dal vivo o ripristinato da uno snapshot resta muto (la mutazione S2). I tipi derivano da `is_sensor`, che lo snapshot già porta (`buf.push(u8::from(collider.is_sensor()))`, `physics.rs:1117` dopo il Task 2), quindi HSNP e `state_hash` non cambiano. Il braccio di `SetColliderSensor` sul collider in attesa (`pending.is_sensor = cmd.payload[0] != 0`, `physics_commands.rs:462`) resta com'è: quel collider prende i tipi quando nasce.

La decisione 4 (ii) non cambia codice: la si documenta e la si fissa coi test. Rapier dà un evento di forza di contatto per una coppia quando la somma delle sue forze è SOPRA la soglia (`src/pipeline/physics_pipeline.rs:338-361`, `if total_magnitude > threshold {` a `:353`, con la nota sul perché stretto a `:351-352`). La soglia è la minore fra quelle dei due collider e conta solo con `CONTACT_FORCE_EVENTS` (`src/geometry/collider.rs:71-82`); il builder la mette a 0 (`:705`) e Hyperion non la tocca. Le coppie provate sono quelle con contatti attivi, con almeno un corpo dinamico e ogni corpo dinamico sveglio (`select_active_contacts`, `src/geometry/narrow_phase.rs:1155-1227`). Ne viene il ritmo: un evento per tick fisso per ogni coppia sveglia che spinge, tutti tenuti, quindi N in un update di N tick (`Engine::update` svuota gli eventi del frame all'inizio, `engine.rs:199-204`, e i tick li accumulano); nessuno per una coppia che si tocca senza spingere; nessuno da addormentata. Un corpo dinamico dorme dopo 2 s sotto 0,4 × `length_unit` unità/s (`src/dynamics/rigid_body_components.rs:1226-1239` i default, `:1308-1335` `update_energy`, che guarda le sole velocità), quindi una forza persistente (`add_force` resta finché `reset_forces` non la toglie, `src/dynamics/rigid_body.rs:1195` e `:1131`) non tiene sveglia una palla premuta contro un muro. Il ritmo va in un commento su `HyperionContactForceEvent`. La parte TS della decisione 4 (ii), la JSDoc di `enableEvents` e `onContactForce` e il test che N eventi attraversano il trasporto in ogni modo, non è in questo task, che tocca solo Rust: va coi task che toccano `physics-api.ts` e il trasporto (8, 10, 12).

**Files:** `crates/hyperion-core/src/physics.rs`, `crates/hyperion-core/src/physics_commands.rs`, `crates/hyperion-core/tests/verify_physics.rs`. **Interfaces:** `pub(crate) fn collision_types_for(is_sensor: bool) -> rapier2d::prelude::ActiveCollisionTypes` in `physics.rs`, dietro `physics-2d`, importata da `physics_commands.rs`; nessun export, nessun comando, HSNP e `state_hash` invariati; consuma `cmd`/`spawn2d`/`body`/`collider`/`f2`/`setpos`/`events`/`col_of`/`pos_of` (`verify_physics.rs:13-61`), `teleport` (`:591-598`), gli aiutanti del Task 1 `weightless_world` (`:911-916`), `sensor` (`:920-924`) e `collect` (`:955-962`), e `records` del Task 2 (`:1197-1199`); produce gli aiutanti di test `zone`, `character`, `walk`, `not_sensor`, `Records` (i record di più frame, come li dà `records`), `walk_through` e `asleep` (se il corpo Rapier di un'entità dorme).

- [ ] **Step 1: i test che falliscono.** In coda a `verify_physics.rs`, dopo p33 (`:1270` dopo il Task 2):
```rust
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
```
  La scena di p34 è un personaggio vero: un controller su un corpo cinematico (una palla di raggio 5 all'origine) che `MoveCharacter` porta di 50 dentro la zona, un sensore 10 × 200 a x = 50 (da 45 a 55), e di altri 50 fuori. `move_shape` esclude i sensori (`QueryFilter::default().exclude_sensors()`, `physics.rs:796-799` dopo il Task 2), così il personaggio attraversa la zona, e la premessa di `walk_through` lo controlla (x = 100). La zona su un corpo fisso è la coppia cinematico-fisso, quella su un corpo cinematico la coppia cinematico-cinematico; gli eventi li chiede solo la zona, e basta: Rapier li genera se li ha uno dei due collider. p35 è la guardia sui solidi e muove per teletrasporto, perché il controller si ferma contro un solido: un solido cinematico attraverso un muro fisso, o attraverso un muro cinematico, non dà niente, mentre una palla dinamica sullo stesso percorso dà lo `Started` di contatto (la premessa: la scena sa sparare). p36 accende e spegne dal vivo il sensore sul collider di un corpo cinematico nato solido; spento, i tipi tornano il default di Rapier (letti con `active_collision_types()`) e torna il silenzio. p37, solo con `dev-tools` (`snapshot_create`/`snapshot_restore`), ripristina la scena di p34 in un motore nuovo, con la premessa che il mondo ripristinato sia quello dello snapshot e non il default di `Engine::new()`. p38 fissa il ritmo con una palla dinamica premuta da una forza persistente contro un muro fisso: un evento per ogni frame di un tick, 10 in un update di 10 tick, uno per tick finché la palla dorme, nessuno nel tick che la addormenta e nessuno dopo. La forza parte dopo il primo update perché un `ApplyForce` nel lotto che crea il corpo si perde (`physics_commands.rs:538-540`: «there is nothing meaningful to stage»). p39 fissa lo stretto `>`: la stessa palla appoggiata allo stesso muro senza forza è in contatto (lo `Started` di contatto è la premessa) e, sveglia, non dà eventi di forza. Il mondo è `weightless_world` per tutti (regola P2); la magnitudine non è fissata, solo positiva (lo Step 5 dice perché). `type Records` c'è per clippy (`type_complexity` sui ritorni di `walk_through` e `there_and_back`).
- [ ] **Step 2: RED.** `cargo test -p hyperion-core --features physics-2d --test verify_physics`: `test result: FAILED. 54 passed; 2 failed`.
  - p34 a `verify_physics.rs:1338:9`: `fixed zone: going in fires a sensor Started`, `left: []`, `right: [((0, 1), 0, 1, 0)]` (stampa `P34 fixed zone: before [], inside [], after []`). Il giro della zona cinematica non parte; che morda anche quello lo mostra la mutazione S7.
  - p36 a `:1400:5`: `made a sensor live, the kinematic body fires against the fixed wall`, `left: [[], []]`, `right: [[((0, 1), 0, 1, 0)], [((0, 1), 1, 1, 0)]]`, e la stampa dà `types ActiveCollisionTypes(DYNAMIC_DYNAMIC | DYNAMIC_KINEMATIC | DYNAMIC_FIXED)`.

  Con `--all-features`: `FAILED. 54 passed; 3 failed`, in più p37 a `:1426:5`: `a restored sensor fires as the character goes in`, `left: []`, `right: [((0, 1), 0, 1, 0)]`. p35, p38 e p39 passano già: p35 è la guardia (i solidi non cambiano), p38 e p39 descrivono Rapier com'è (la decisione 4 (ii) non cambia codice); i loro denti sono le mutazioni dello Step 6.
- [ ] **Step 3: il codice, in `physics.rs`.** Prima di `build_collider_shape` (`:822-823` dopo il Task 2):
```rust
#[cfg(feature = "physics-2d")]
fn build_collider_shape(pending: &PendingCollider) -> Option<rapier2d::prelude::ColliderBuilder> {
```
  diventa:
```rust
/// The rigid-body pairs a collider is tested against, from whether it is a
/// sensor.
///
/// Rapier's default (dynamic-dynamic, dynamic-kinematic, dynamic-fixed) drops
/// the kinematic-fixed and kinematic-kinematic pairs, so a kinematic character
/// walking into a fixed trigger zone fired nothing. A sensor takes those two
/// pairs too. Rapier drops a pair only when BOTH colliders reject it, so the
/// sensor's side is enough, and a sensor pair is an intersection test: no
/// contacts, no forces. Solids keep the default: kinematic-fixed and
/// kinematic-kinematic contacts would fire contact events within the
/// prediction distance for pairs no solver ever pushes apart.
///
/// Applied wherever a collider gets its type: `build_collider_shape`, the live
/// `SetColliderSensor` and the snapshot restore. The types derive from
/// `is_sensor`, which the snapshot already carries.
#[cfg(feature = "physics-2d")]
pub(crate) fn collision_types_for(is_sensor: bool) -> rapier2d::prelude::ActiveCollisionTypes {
    use rapier2d::prelude::ActiveCollisionTypes;
    if is_sensor {
        ActiveCollisionTypes::default()
            | ActiveCollisionTypes::KINEMATIC_FIXED
            | ActiveCollisionTypes::KINEMATIC_KINEMATIC
    } else {
        ActiveCollisionTypes::default()
    }
}

#[cfg(feature = "physics-2d")]
fn build_collider_shape(pending: &PendingCollider) -> Option<rapier2d::prelude::ColliderBuilder> {
```
  Nella costruzione (`:865-867`):
```rust
        .friction(pending.friction)
        .sensor(pending.is_sensor)
        .collision_groups(InteractionGroups::new(
```
  diventa:
```rust
        .friction(pending.friction)
        .sensor(pending.is_sensor)
        .active_collision_types(collision_types_for(pending.is_sensor))
        .collision_groups(InteractionGroups::new(
```
  Nella catena del restore, in `restore_physics` (`:1343-1345`; il modulo `snapshot` comincia con `use super::*;`, `:996`, quindi l'aiutante è già in vista):
```rust
            let collider = builder
                .sensor(is_sensor != 0)
                .density(density)
```
  diventa:
```rust
            let collider = builder
                .sensor(is_sensor != 0)
                .active_collision_types(collision_types_for(is_sensor != 0))
                .density(density)
```
  E il ritmo, sulla struct dell'evento (`:206-209`):
```rust
    /// Contact force event translated to external entity IDs.
    #[repr(C)]
    #[derive(Debug, Clone, Copy, PartialEq)]
    pub struct HyperionContactForceEvent {
```
  diventa:
```rust
    /// Contact force event translated to external entity IDs.
    ///
    /// Rapier reports a pair when its summed contact force is ABOVE the
    /// threshold of its colliders with `CONTACT_FORCE_EVENTS`, and Hyperion
    /// leaves that threshold at Rapier's 0: a pair in contact that pushes (a
    /// ball pressed on a wall) reports once per fixed step, every step kept,
    /// so an update of N ticks gives N events, for as long as its dynamic
    /// bodies are awake. A pair touching without pushing reports nothing, and
    /// so does a sleeping one (2 s below 0.4 × length_unit units/s; a
    /// persistent force does not keep a body awake). Callers filter by
    /// magnitude.
    #[repr(C)]
    #[derive(Debug, Clone, Copy, PartialEq)]
    pub struct HyperionContactForceEvent {
```
- [ ] **Step 4: il codice, in `physics_commands.rs`.** L'import (`:8`, sotto `#[cfg(feature = "physics-2d")]`):
```rust
use crate::physics::{HyperionPhysicsWorld, PhysicsBodyHandle};
```
  diventa:
```rust
use crate::physics::{collision_types_for, HyperionPhysicsWorld, PhysicsBodyHandle};
```
  e il braccio dal vivo di `apply_collider_override` (`:427`):
```rust
            CommandType::SetColliderSensor => collider.set_sensor(cmd.payload[0] != 0),
```
  diventa:
```rust
            CommandType::SetColliderSensor => {
                // The types follow the sensor flag both ways: a solid again
                // gets Rapier's default back (`collision_types_for`).
                let is_sensor = cmd.payload[0] != 0;
                collider.set_sensor(is_sensor);
                collider.set_active_collision_types(collision_types_for(is_sensor));
            }
```
  L'ordine delle due chiamate non conta: la coppia si ricalcola al passo dopo perché `set_sensor` ha alzato `TYPE` (`compute_intersections` salta solo le coppie senza cambiamenti, `narrow_phase.rs:729-730`), e un `SetColliderSensor` che non cambia il tipo rimette i tipi che il collider ha già.
- [ ] **Step 5: GREEN e matrice.** `cargo test -p hyperion-core --features physics-2d --test verify_physics -- --nocapture`: `test result: ok. 56 passed; 0 failed`; con `--all-features`: `ok. 57 passed; 0 failed`, con
```
P34 fixed zone: before [], inside [((0, 1), 0, 1, 0)], after [((0, 1), 1, 1, 0)]
P34 kinematic zone: before [], inside [((0, 1), 0, 1, 0)], after [((0, 1), 1, 1, 0)]
P35 dynamic through a fixed solid [((0, 1), 0, 0, 0), ((0, 1), 1, 0, 0)], kinematic through a fixed solid [], kinematic through a kinematic solid []
P36 as a sensor [[((0, 1), 0, 1, 0)], [((0, 1), 1, 1, 0)]], a solid again [[], []], types ActiveCollisionTypes(DYNAMIC_DYNAMIC | DYNAMIC_KINEMATIC | DYNAMIC_FIXED)
P37 restored: before [], inside [((0, 1), 0, 1, 0)], after [((0, 1), 1, 1, 0)]
P38 per frame [1, 1, …, 1]; a 10-tick update: [((0, 1), 1250.0001), …]; then 81 one-tick frames until asleep (tick 122), 80 events in them, the last frame's Some(0); 0 after
P39 touching without a force: collisions [((0, 1), 0, 0, 0)], 0 contact-force events, awake true
```
  (la riga di P38 accorciata: `per frame` è 30 volte `1`, l'update di 10 tick 10 volte `((0, 1), 1250.0001)`). La palla dorme al tick 122: la forza vale dal tick 2, e dal 2 al 121 la coppia dà un evento per tick, 120 in tutto (30 + 10 + 80). La magnitudine non è la forza applicata: per una spinta di 1000 il primo tick dà 1000.0 e i seguenti 1250.0001 (si vede nella stampa della mutazione F7, che tiene tutti gli eventi); misurata, F × (n + 1)/n dal secondo tick con n = `num_solver_iterations` (2000 con 1, 1500 con 2, 1125.0001 con 8, le stesse a `length_unit` 1), col meccanismo non letto. Per questo i test chiedono solo una forza positiva, e un check che la confrontasse con la forza applicata sbaglierebbe. La matrice (lib/tutti i binari): 223/268 senza feature, 301/411 con `physics-2d` (406 + 5), 254/304 con `dev-tools`, 347/467 con tutte (461 + 6: p37 c'è solo con `dev-tools`), 0 falliti. `cargo clippy -p hyperion-core --all-features --all-targets -- -D warnings` pulito, e così con `--features physics-2d` (senza `dev-tools` p37 non c'è, e `zone`, `character` e `walk_through` li usa p34); `cargo check -p hyperion-core --target wasm32-unknown-unknown` pulito con e senza `--features physics-2d`. TS non toccato: `npm --prefix ts test` dà 116 file, 2251 passati e 7 saltati come dopo il Task 2, e `npx --prefix ts tsc --noEmit -p ts 2>&1 | grep -v "wasm/hyperion_core"` è vuoto. Poi `scripts/preflight.sh`. Il mondo non pesa: col default del Task 4 al posto di quello di oggi (`Engine::new()` a gravità (0, −9,81) e `length_unit` 1, provato in un clone) i sei test restano verdi, perché partono tutti da `weightless_world` e p37 ripristina il mondo dello snapshot.
- [ ] **Step 6: la prova che i test mordono** (una mutazione alla volta sul verde dello Step 5, poi il verde; `cargo test -p hyperion-core --all-features --test verify_physics`, perché p37 vuole `dev-tools`):

  | Mutazione | Cade |
  |---|---|
  | S1: `collision_types_for` dà il default anche ai sensori (la correzione tolta) | p34 (`fixed zone: going in fires a sensor Started`, `left: []`), p36 (`made a sensor live, the kinematic body fires against the fixed wall`, `left: [[], []]`) e p37 (`a restored sensor fires as the character goes in`, `left: []`) |
  | S2: i tipi alla sola costruzione, tolti dal braccio dal vivo e dal restore | p36 e p37, con gli stessi `left` di S1; p34 passa, perché la zona nasce sensore |
  | S3: i tipi tolti dal braccio dal vivo | solo p36 (`left: [[], []]`) |
  | S4: i tipi tolti dalla catena del restore | solo p37 (`left: []`) |
  | S5: i tipi allargati su ogni collider, solidi compresi | p35 (`a kinematic solid through a fixed solid fires nothing`, `left: [((0, 1), 0, 0, 0), ((0, 1), 1, 0, 0)]`) e p36 (`made a solid again: Rapier's default types`, col `left` dei tipi di default più `KINEMATIC_KINEMATIC` e `KINEMATIC_FIXED`) |
  | S6: il braccio dal vivo dà sempre i tipi del sensore (`collision_types_for(true)`) | solo p36, sui tipi (lo stesso `left` di S5); la stampa mostra il difetto: `a solid again [[((0, 1), 0, 0, 0)], [((0, 1), 1, 0, 0)]]` |
  | S7: ai sensori il solo `KINEMATIC_FIXED` | solo p34, sulla zona cinematica (`kinematic zone: going in fires a sensor Started`, `left: []`) |
  | S8: ai sensori il solo `KINEMATIC_KINEMATIC` | p34 (sulla zona fissa), p36 e p37 |
  | F1: la soglia a −1 alla costruzione (`.contact_force_event_threshold(-1.0)`: con forze ≥ 0 è un `>=` a 0) | solo p39 (`touching without pushing reports no contact force`, `left: 60`, `right: 0`) |
  | F2: Rapier confronta con `>=` (`physics_pipeline.rs:353`, in una copia di `rapier2d-0.34.0` sotto `[patch.crates-io]`) | solo p39, come F1 |
  | F3: la soglia a 1e9, sopra la forza | solo p38 (`one event per one-tick frame while awake: [0, 0, …]`) |
  | F4: gli eventi di forza svuotati a ogni tick, in `step()` | solo p38 (`an update of 10 ticks reports 10 events: [((0, 1), 1250.0001)]`, `left: 1`, `right: 10`) |
  | F5: un evento per coppia per frame | solo p38, come F4 |
  | F6: ogni corpo dinamico svegliato a ogni tick, in testa a `physics_sync_pre` | p38 (`the pressed ball falls asleep: the persistent force does not keep it awake`: sveglia per 600 frame) e la vecchia p18g |
  | F7: gli eventi di forza mai svuotati (tolto il `clear()` di `Engine::update`, `engine.rs:203`) | solo p38 (`one event per one-tick frame while awake: [1, 2, 3, …, 30]`) |

  S2 è la decisione applicata a metà (i tipi solo dove il collider nasce), S5 l'alternativa che la decisione scarta, F2 il confronto `>=`: provato in Rapier, con la sorgente del registro (`~/.cargo/registry/src/index.crates.io-*/rapier2d-0.34.0`) copiata in `vendor/rapier2d` di un clone e `rapier2d = { path = "vendor/rapier2d" }` sotto `[patch.crates-io]` nel `Cargo.toml` della sua radice, e dal lato di Hyperion con F1. Un clone usa e getta vuole un suo `CARGO_TARGET_DIR`: cargo dà ai membri del workspace gli stessi nomi d'artefatto in ogni albero, e un artefatto del clone più recente dei sorgenti dell'altro albero passa per buono anche lì (osservato: un checkout ha fatto girare il mutante F7 di un clone finché i suoi sorgenti non sono stati toccati). Ogni test nuovo fa cadere almeno una mutazione: p34 (S1, S7, S8), p35 (S5), p36 (S1-S3, S5, S6, S8), p37 (S1, S2, S4, S8), p38 (F3-F7), p39 (F1, F2). F6 è la trappola del Task 5: `SetGravity` deve svegliare i corpi solo quando la gravità cambia.
- [ ] **Step 7: commit**
```bash
git add crates/hyperion-core/src/physics.rs crates/hyperion-core/src/physics_commands.rs crates/hyperion-core/tests/verify_physics.rs
git commit -m "feat(8b): i sensori prendono le coppie cinematiche, e un test fissa il ritmo delle forze di contatto" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```
