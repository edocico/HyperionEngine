### Task 1: la mappa dei collider sulla handle intera, con la lista dei rimossi (Rust)

`collider_handle_to_entity` cerca l'entità per indice d'arena e ignora la generazione (`physics.rs:471-474`). Rapier libera subito l'indice di un collider rimosso e lo dà al prossimo inserimento, in ordine LIFO (`rapier2d-0.34.0/src/data/arena.rs:259-273`, `:353-367`), mentre lo `Stopped` della rimozione arriva allo step seguente, con la handle VECCHIA: lo step prende le rimozioni al suo inizio (`src/pipeline/physics_pipeline.rs:526`). Un collider creato prima di quello step (Pass 2 di `physics_sync_pre`, nello stesso lotto o dopo un frame senza tick) prende l'indice, e lo `Stopped` va alla sua entità: a `b60ba08` `despawn(1)` più un collider per 3 nello stesso lotto danno `Stopped(0, 3)`, su ognuna delle sei vie che tolgono un collider (despawn, spawn su un id vivo, `CreateRigidBody` su un corpo vivo, `CreateCollider` su un collider vivo, `DestroyRigidBody`, `DestroyCollider`: `command_processor.rs:489`, `:1102`, `:1109`, `:1127`, `:1139`, `:1153`, `:1160`). La decisione 3 (U1: il primo commit Rust del passo) chiave la mappa sulla handle intera e aggiunge la lista dei rimossi, che `step()` svuota dopo i due drain dei canali. Non cambiano gli export, il record di 12 byte (il flag REMOVED è il Task 2), HSNP né `state_hash`: il serializzatore e l'hash non leggono la mappa (la parte fisica di `state_hash`, `engine.rs:1177-1222`, legge corpi, `joint_map` e `character_map`), il restore la ricostruisce (`physics.rs:1330-1335`).

**Files:** `crates/hyperion-core/src/physics.rs`, `command_processor.rs`, `engine.rs` (un sito di test), `tests/verify_physics.rs`. **Interfaces:** `HyperionPhysicsWorld::collider_to_entity` passa da `Vec<Option<u32>>` a `std::collections::HashMap<ColliderHandle, u32>`, e nasce `pub removed_colliders: Vec<ColliderHandle>`; consuma `cmd`/`spawn2d`/`body`/`collider`/`setpos`/`events` (`verify_physics.rs:13-51`), `FIXED_DT` (`engine.rs:19`) ed `Engine::tick_count` (`:403`); produce gli aiutanti di test `weightless_world`, `despawn`, `sensor`, `col_index`, `pair`, `far`, `overlapping_pair`, `collect`, `assert_map_holds_the_live_colliders` e `removal_path` (il Task 2 riusa `overlapping_pair`, `collect`, `pair` e `despawn`).

- [ ] **Step 1: i test che falliscono.** In `verify_physics.rs` gli import `:8-9`:
```rust
use hyperion_core::engine::Engine;
use hyperion_core::physics::{PhysicsBodyHandle, PhysicsColliderHandle};
```
  diventano:
```rust
use hyperion_core::engine::{Engine, FIXED_DT};
use hyperion_core::physics::{HyperionCollisionEvent, PhysicsBodyHandle, PhysicsColliderHandle};
```
  La coda di p15 (`:792-799`):
```rust
        stopped.extend(e.physics.frame_collision_events.iter()
            .filter(|ev| ev.event_type == 1)
            .map(|ev| (ev.entity_a, ev.entity_b)));
    }
    println!("P15 stopped events after despawning one side = {stopped:?}");
    assert!(!stopped.is_empty(),
        "the surviving entity must still be told the overlap ended");
    assert!(stopped.iter().any(|&(a, b)| a == 0 || b == 0));
```
  diventa (`pair` è fra gli aiutanti qui sotto):
```rust
        stopped.extend(e.physics.frame_collision_events.iter()
            .filter(|ev| ev.event_type == 1)
            .map(pair));
    }
    println!("P15 stopped events after despawning one side = {stopped:?}");
    // Exactly one Stopped, naming both sides (order-normalized): the old
    // `any(a == 0 || b == 0)` also accepted a Stopped that named whichever
    // entity took the removed collider's arena index (step 8b, p20-p31).
    assert_eq!(stopped, vec![(0, 1)],
        "the surviving entity must be told, once, that its overlap with 1 ended");
```
  In coda al file, dopo la `}` che chiude p17 (`:889`), una riga vuota e:
```rust
// ─────────────────────────────────────────────────────────────────
// Step 8b: collider index reuse (decision 3).
//
// Rapier frees a removed collider's arena index at once and hands it to the
// next insert (LIFO), while the removal's `Stopped` arrives at the next step
// under the OLD handle. Looked up by index alone, that Stopped named whichever
// entity had taken the index in between: a collider made in the same batch,
// or in a frame that ran no tick. Each test below makes a collider take the
// freed index before that step, checks that it did (the LIFO premise), and
// asserts that the Stopped names the removed entity and no other. Gravity 0,
// and a dynamic body in every firing pair: Rapier's default collision types
// drop kinematic-fixed pairs.
// ─────────────────────────────────────────────────────────────────

/// The world of every step-8b test (rule P2: a new test names its world, so a
/// change of the default cannot change the regime it tests): no gravity, so
/// the bodies stay where they are put, and length_unit 100, the scale these
/// tests were measured at.
fn weightless_world() -> Engine {
    let mut e = Engine::new();
    e.physics.gravity = rapier2d::math::Vector::new(0.0, 0.0);
    e.physics.integration_parameters.length_unit = 100.0;
    e
}
fn despawn(id: u32) -> Command {
    cmd(CommandType::DespawnEntity, id, [0u8; 16])
}
fn sensor(id: u32) -> Command {
    let mut p = [0u8; 16];
    p[0] = 1;
    cmd(CommandType::SetColliderSensor, id, p)
}
/// The arena index of an entity's live collider.
fn col_index(e: &Engine, id: u32) -> u32 {
    let ent = e.entity_map.get(id).unwrap();
    e.world.get::<&PhysicsColliderHandle>(ent).unwrap().0 .0.into_raw_parts().0
}
/// The pair an event names, smaller id first.
fn pair(ev: &HyperionCollisionEvent) -> (u32, u32) {
    (ev.entity_a.min(ev.entity_b), ev.entity_a.max(ev.entity_b))
}
/// A dynamic ball far from everything else, touching nothing.
fn far(id: u32, x: f32) -> Vec<Command> {
    vec![spawn2d(id), setpos(id, x, 1000.0), body(id, 0), collider(id, 0, 5.0, 0.0)]
}
/// Two overlapping dynamic balls, 0 and 1, with events on, once Rapier has
/// reported their Started.
fn overlapping_pair() -> Engine {
    let mut e = weightless_world();
    e.process_commands(&[
        spawn2d(0), setpos(0, 0.0, 0.0), body(0, 0), collider(0, 0, 20.0, 0.0), events(0, 0x01),
        spawn2d(1), setpos(1, 5.0, 0.0), body(1, 0), collider(1, 0, 20.0, 0.0), events(1, 0x01),
    ]);
    let mut started = 0;
    for _ in 0..4 {
        e.update(FIXED_DT);
        started += e.physics.frame_collision_events.iter().filter(|ev| ev.event_type == 0).count();
    }
    assert!(started > 0, "premise: the pair has started");
    e
}
/// Every collision event of the next `frames` frames, one tick each.
fn collect(e: &mut Engine, frames: usize) -> Vec<HyperionCollisionEvent> {
    let mut out = Vec::new();
    for _ in 0..frames {
        e.update(FIXED_DT);
        out.extend(e.physics.frame_collision_events.iter().copied());
    }
    out
}
/// After a step the reverse map holds exactly the live colliders: a removed
/// collider's entry goes once the step has reported its removal.
fn assert_map_holds_the_live_colliders(e: &Engine, what: &str) {
    assert_eq!(e.physics.collider_to_entity.len(), e.physics.collider_set.len(),
        "{what}: after the step the reverse map holds exactly the live colliders");
}

/// Entity 1 leaves Rapier through `removal`; in the SAME batch entity 3 gets a
/// collider far away, which takes 1's freed arena index.
fn removal_path(name: &str, removal: Vec<Command>) {
    let mut e = overlapping_pair();
    let idx1 = col_index(&e, 1);
    let mut batch = removal;
    batch.extend(far(3, 1000.0));
    e.process_commands(&batch);
    let evs = collect(&mut e, 2);
    assert_eq!(col_index(&e, 3), idx1, "{name}: premise, 3 took 1's arena index (LIFO)");
    let stopped: Vec<_> = evs.iter().filter(|ev| ev.event_type == 1).map(pair).collect();
    println!("{name}: stopped = {stopped:?}");
    assert!(evs.iter().all(|ev| ev.entity_a != 3 && ev.entity_b != 3),
        "{name}: no event may name 3, which never touched anything: {stopped:?}");
    assert_eq!(stopped, vec![(0, 1)], "{name}: the removal's Stopped names 0 and 1");
    assert_map_holds_the_live_colliders(&e, name);
}

#[test]
fn p20_reused_index_despawn() {
    removal_path("despawn", vec![despawn(1)]);
}
#[test]
fn p21_reused_index_spawn_on_a_live_id() {
    removal_path("spawn on a live id", vec![spawn2d(1)]);
}
#[test]
fn p22_reused_index_create_rigid_body_on_a_live_body() {
    removal_path("CreateRigidBody on a live body", vec![body(1, 0)]);
}
#[test]
fn p23_reused_index_create_collider_on_a_live_collider() {
    // A rejected shape (a ball of radius 0) removes the live collider and makes
    // none, so only 3's collider competes for the freed index.
    removal_path("CreateCollider on a live collider", vec![collider(1, 0, 0.0, 0.0)]);
}
#[test]
fn p24_reused_index_destroy_rigid_body() {
    removal_path("DestroyRigidBody", vec![cmd(CommandType::DestroyRigidBody, 1, [0u8; 16])]);
}
#[test]
fn p25_reused_index_destroy_collider() {
    removal_path("DestroyCollider", vec![cmd(CommandType::DestroyCollider, 1, [0u8; 16])]);
}

/// The removal lands in a frame that runs no tick, and the collider that takes
/// the index comes a frame later: the entry must outlive the 0-tick frame (a
/// purge at the end of `update` would drop the Stopped).
#[test]
fn p26_reused_index_after_a_frame_with_no_tick() {
    let mut e = overlapping_pair();
    let idx1 = col_index(&e, 1);
    e.process_commands(&[despawn(1)]);
    let before = e.tick_count();
    e.update(FIXED_DT * 0.25);
    assert_eq!(e.tick_count(), before, "premise: a frame with no tick");
    assert!(e.physics.frame_collision_events.is_empty());
    assert_eq!(e.physics.collider_to_entity.len(), e.physics.collider_set.len() + 1,
        "the removed collider's entry survives a frame that ran no step");
    e.process_commands(&far(3, 1000.0));
    let evs = collect(&mut e, 2);
    assert_eq!(col_index(&e, 3), idx1, "premise: 3 took 1's arena index (LIFO)");
    let stopped: Vec<_> = evs.iter().filter(|ev| ev.event_type == 1).map(pair).collect();
    println!("P26 stopped = {stopped:?}");
    assert!(evs.iter().all(|ev| ev.entity_a != 3 && ev.entity_b != 3),
        "no event may name 3, which never touched anything: {stopped:?}");
    assert_eq!(stopped, vec![(0, 1)]);
    assert_map_holds_the_live_colliders(&e, "0-tick");
}

/// Pickup and respawn: a dynamic player (10) inside a fixed sensor coin (11);
/// the game collects 11 and spawns coin 12 elsewhere in one batch. The exit
/// names the collected coin, and nothing names the new one.
#[test]
fn p27_reused_index_pickup_and_respawn_on_a_sensor() {
    let mut e = weightless_world();
    e.process_commands(&[
        spawn2d(10), setpos(10, 0.0, 0.0), body(10, 0), collider(10, 0, 5.0, 0.0),
        spawn2d(11), setpos(11, 0.0, 0.0), body(11, 1), collider(11, 1, 40.0, 40.0), sensor(11), events(11, 0x01),
    ]);
    let first = collect(&mut e, 3);
    assert!(first.iter().any(|ev| ev.event_type == 0 && ev.is_sensor == 1 && pair(ev) == (10, 11)),
        "premise: the player is inside the coin");
    let idx11 = col_index(&e, 11);
    e.process_commands(&[
        despawn(11),
        spawn2d(12), setpos(12, 500.0, 500.0), body(12, 1), collider(12, 1, 40.0, 40.0), sensor(12), events(12, 0x01),
    ]);
    let evs = collect(&mut e, 2);
    assert_eq!(col_index(&e, 12), idx11, "premise: 12 took 11's arena index (LIFO)");
    let all: Vec<_> = evs.iter().map(|ev| (pair(ev), ev.event_type, ev.is_sensor)).collect();
    println!("P27 events = {all:?}");
    assert_eq!(all, vec![((10, 11), 1, 1)], "one sensor exit, naming the collected coin");
    assert_map_holds_the_live_colliders(&e, "pickup and respawn");
}

/// Both sides of a started pair are removed while two new colliders take
/// their indices.
#[test]
fn p28_reused_index_both_sides_removed() {
    let mut e = overlapping_pair();
    let mut freed = vec![col_index(&e, 0), col_index(&e, 1)];
    let mut batch = vec![despawn(0), despawn(1)];
    batch.extend(far(3, 1000.0));
    batch.extend(far(4, -1000.0));
    e.process_commands(&batch);
    let evs = collect(&mut e, 2);
    let mut taken = vec![col_index(&e, 3), col_index(&e, 4)];
    freed.sort_unstable();
    taken.sort_unstable();
    assert_eq!(taken, freed, "premise: 3 and 4 took the two freed indices");
    let all: Vec<_> = evs.iter().map(|ev| (pair(ev), ev.event_type)).collect();
    println!("P28 events = {all:?}");
    assert_eq!(all, vec![((0, 1), 1)]);
    assert_map_holds_the_live_colliders(&e, "both sides");
}

/// No despawn at all: two fixed sensors (30, 31) each replace their collider
/// in one batch while a dynamic body sits inside each (20 in 30, 21 in 31).
/// The two new colliders take each other's freed index (LIFO).
#[test]
fn p29_reused_index_two_sensors_replace_their_colliders() {
    let mut e = weightless_world();
    e.process_commands(&[
        spawn2d(30), setpos(30, 0.0, 0.0), body(30, 1), collider(30, 1, 40.0, 40.0), sensor(30), events(30, 0x01),
        spawn2d(31), setpos(31, 500.0, 0.0), body(31, 1), collider(31, 1, 40.0, 40.0), sensor(31), events(31, 0x01),
        spawn2d(20), setpos(20, 0.0, 0.0), body(20, 0), collider(20, 0, 5.0, 0.0),
        spawn2d(21), setpos(21, 500.0, 0.0), body(21, 0), collider(21, 0, 5.0, 0.0),
    ]);
    let first = collect(&mut e, 3);
    let starts: Vec<_> = first.iter().filter(|ev| ev.event_type == 0).map(pair).collect();
    assert!(starts.contains(&(20, 30)) && starts.contains(&(21, 31)), "premise: {starts:?}");
    let (idx30, idx31) = (col_index(&e, 30), col_index(&e, 31));
    e.process_commands(&[
        collider(30, 1, 50.0, 50.0), sensor(30), events(30, 0x01),
        collider(31, 1, 50.0, 50.0), sensor(31), events(31, 0x01),
    ]);
    let evs = collect(&mut e, 2);
    assert_eq!((col_index(&e, 30), col_index(&e, 31)), (idx31, idx30),
        "premise: each new collider took the other's freed index (LIFO)");
    let mut stopped: Vec<_> = evs.iter().filter(|ev| ev.event_type == 1).map(pair).collect();
    stopped.sort_unstable();
    println!("P29 stopped = {stopped:?}");
    assert_eq!(stopped, vec![(20, 30), (21, 31)], "each removal's Stopped names its own sensor");
    assert_map_holds_the_live_colliders(&e, "two replacements");
}

/// Churn: 200 frames, each collecting the coin inside a fixed sensor zone and
/// spawning the next coin at the same place in one batch. Every Stopped names
/// the coin collected, every Started the new one, and the reverse map does not
/// grow.
#[test]
fn p30_reused_index_churn_of_200_frames() {
    let mut e = weightless_world();
    e.process_commands(&[
        spawn2d(0), setpos(0, 0.0, 0.0), body(0, 1), collider(0, 1, 100.0, 100.0), sensor(0), events(0, 0x01),
        spawn2d(1), setpos(1, 0.0, 0.0), body(1, 0), collider(1, 0, 5.0, 0.0),
    ]);
    collect(&mut e, 2);
    let mut live = 1u32;
    let mut bad = Vec::new();
    let (mut stops, mut starts) = (0, 0);
    for next in 2u32..202 {
        let idx = col_index(&e, live);
        e.process_commands(&[
            despawn(live),
            spawn2d(next), setpos(next, 0.0, 0.0), body(next, 0), collider(next, 0, 5.0, 0.0),
        ]);
        e.update(FIXED_DT);
        assert_eq!(col_index(&e, next), idx, "premise: coin {next} took coin {live}'s index (LIFO)");
        for ev in e.physics.frame_collision_events.iter() {
            let p = pair(ev);
            if ev.event_type == 1 {
                stops += 1;
                if p != (0, live) {
                    bad.push(("stop", p, live));
                }
            } else {
                starts += 1;
                if p != (0, next) {
                    bad.push(("start", p, next));
                }
            }
        }
        live = next;
    }
    println!("P30 churn: {stops} Stopped, {starts} Started, {} misattributed, first {:?}; map len {} colliders {}",
        bad.len(), bad.first(), e.physics.collider_to_entity.len(), e.physics.collider_set.len());
    assert!(bad.is_empty(), "misattributed: {} (first {:?})", bad.len(), bad.first());
    assert_eq!(stops, 200);
    assert_eq!(starts, 200);
    assert_map_holds_the_live_colliders(&e, "churn");
}

/// Guard, green before and after the fix: an entity that replaces its own
/// collider gets the removal's Stopped under its own id, then a fresh Started.
/// It passes on the index-only map, where the index comes back to the same
/// entity, and fails a per-index slot that checks the generation: the new
/// collider overwrites the slot before the step reports the old one's Stopped,
/// which is then dropped.
#[test]
fn p31_reused_index_self_replacement_stops_then_starts() {
    let mut e = overlapping_pair();
    let idx1 = col_index(&e, 1);
    e.process_commands(&[collider(1, 0, 20.0, 0.0), events(1, 0x01)]);
    let evs = collect(&mut e, 2);
    assert_eq!(col_index(&e, 1), idx1, "premise: the new collider took the old one's index (LIFO)");
    let all: Vec<_> = evs.iter().map(|ev| (pair(ev), ev.event_type)).collect();
    println!("P31 events = {all:?}");
    assert_eq!(all, vec![((0, 1), 1), ((0, 1), 0)], "the removal's Stopped, then the new Started");
    assert_map_holds_the_live_colliders(&e, "self replacement");
}
```
  Sono i dodici test del giudice della decisione 3 (j1-j12), con quattro aggiunte: il mondo nominato (regola P2: `weightless_world`, gravità 0 e `length_unit` 100, la scala a cui il giudice e lo specchio li hanno misurati); la premessa LIFO anche dove il giudice non la controllava (in p28 come insieme, in p29 incrociata, in p30 a ogni frame); il limite della mappa dopo lo step in ogni test (`assert_map_holds_the_live_colliders`: a `b60ba08` `len()` è quella del `Vec`, e la guardia p31, l'unico dei dodici che lì ci arriva, lo passa; col fix morde le voci lasciate indietro, Step 7); l'ordine esatto `Stopped` poi `Started` nella guardia p31. Ogni test controlla la premessa LIFO e che lo `Stopped` della rimozione (coppia ordinata) nomini l'entità rimossa, mai quella che ha preso l'indice quando è un'altra; `removal_path` e p26 vietano a 3 anche ogni altro evento, p27 e p28 confrontano la lista intera degli eventi. Il token `reused_index` li seleziona tutti e dodici; la guardia p31 passa prima e dopo il fix, ed è quella che fa cadere uno slot per indice con la generazione (Step 7).
- [ ] **Step 2: RED.** `cargo test -p hyperion-core --features physics-2d --test verify_physics` compila (a `b60ba08` la mappa è un `Vec`, e `.len()` c'è) e dà `test result: FAILED. 38 passed; 11 failed`. Falliscono p20-p30:
  - p20-p26 sull'asserzione che nessun evento nomini 3, col nome della via: `despawn: no event may name 3, which never touched anything: [(0, 3)]` (e così `spawn on a live id`, `CreateRigidBody on a live body`, `CreateCollider on a live collider`, `DestroyRigidBody`, `DestroyCollider`; p26 senza prefisso);
  - p27 `left: [((10, 12), 1, 1)]`, p28 `left: [((3, 4), 1)]`, p29 `left: [(20, 31), (21, 30)]`;
  - p30 `misattributed: 200 (first Some(("stop", (0, 2), 1)))`.

  Passano la guardia (`P31 events = [((0, 1), 1), ((0, 1), 0)]`: a `b60ba08` l'indice torna alla stessa entità) e p15 stretto (`P15 stopped events after despawning one side = [(0, 1)]`: lì nessun collider prende l'indice). Con `-- reused_index`: `test result: FAILED. 1 passed; 11 failed; 0 ignored; 0 measured; 37 filtered out`.
- [ ] **Step 3: il codice, in `physics.rs`.** Il campo (`:254-255`):
```rust
        // Reverse map: ColliderHandle index -> external entity ID (for event translation)
        pub collider_to_entity: Vec<Option<u32>>,
```
  diventa:
```rust
        /// Reverse map: collider -> external entity ID, for event translation
        /// and the scene queries. Keyed by the WHOLE handle (index and
        /// generation): Rapier hands a removed collider's arena index to the
        /// next insert at once (LIFO), while the removal's `Stopped` arrives
        /// at the next step under the OLD handle, so an index-only key named
        /// whichever entity had taken the index (step 8b). Never iterate it
        /// unsorted (Invariant I-2): only `get`, `insert` and `remove` touch it.
        pub collider_to_entity: std::collections::HashMap<ColliderHandle, u32>,
        /// Colliders removed since the last step. Filled only by the two
        /// removal helpers of `command_processor.rs` (`remove_live_collider`,
        /// `remove_body_and_colliders`); `step` drains it, and drops their
        /// map entries, once it has translated that step's events.
        pub removed_colliders: Vec<ColliderHandle>,
```
  In `new()` la riga `:325`, `collider_to_entity: Vec::new(),`, diventa:
```rust
                collider_to_entity: std::collections::HashMap::new(),
                removed_colliders: Vec::new(),
```
  Il doc di `step()` (`:336-341`) guadagna un paragrafo, dopo la sua ultima riga (`:341`) e prima di `pub fn step(&mut self) {` (`:342`):
```rust
        ///
        /// Then drops the map entries of `removed_colliders`: Rapier takes
        /// every removal queued before the step at its start and reports it
        /// within the step, so their last `Stopped` has just been translated.
        /// Here and nowhere else: an `update` can run no tick, and a purge at
        /// the end of a frame would drop the Stopped of that frame's removals.
```
  e la coda del corpo (`:368-372`):
```rust
            // Drain contact force events
            while let Ok(event) = self.force_recv.try_recv() {
                self.translate_contact_force(event);
            }
        }
```
  diventa:
```rust
            // Drain contact force events
            while let Ok(event) = self.force_recv.try_recv() {
                self.translate_contact_force(event);
            }

            // Every removal queued before this step was reported in it (Rapier
            // takes them at the step's start): their entries can go.
            for handle in self.removed_colliders.drain(..) {
                self.collider_to_entity.remove(&handle);
            }
        }
```
  `collider_handle_to_entity` (`:471-474`):
```rust
        fn collider_handle_to_entity(&self, handle: ColliderHandle) -> Option<u32> {
            let idx = handle.0.into_raw_parts().0 as usize;
            self.collider_to_entity.get(idx).copied().flatten()
        }
```
  diventa:
```rust
        fn collider_handle_to_entity(&self, handle: ColliderHandle) -> Option<u32> {
            self.collider_to_entity.get(&handle).copied()
        }
```
  Nel Pass 2 di `physics_sync_pre` (`:604-612`):
```rust
            // Reverse map for event translation
            let idx = col_handle.0.into_raw_parts().0 as usize;
            if idx >= physics.collider_to_entity.len() {
                physics.collider_to_entity.resize(idx + 1, None);
            }
            // Always write the slot: Rapier recycles arena indices, so leaving a
            // stale entry behind mis-attributed the previous owner's collisions
            // (audit 2026-07, P3-5).
            physics.collider_to_entity[idx] = ext_id.map(|e| e.0);
```
  diventa (la regola P3-5 di scrivere sempre lo slot non serve più: una handle nuova non può combaciare con una chiave vecchia):
```rust
            // Reverse map for event translation, keyed by the full handle. A
            // recycled arena index comes back with a new generation, so the
            // previous owner's entry (kept until the step that reports its
            // removal) stays apart, and no stale entry can ever match this
            // handle: an entity without an ExternalId needs no entry (the
            // index-keyed slot had to be overwritten with None, P3-5).
            if let Some(e) = ext_id {
                physics.collider_to_entity.insert(col_handle, e.0);
            }
```
  Nel restore (`:1330-1335`):
```rust
            // Reverse map for event translation (mirrors physics_sync_pre).
            let idx = col_handle.0.into_raw_parts().0 as usize;
            if idx >= physics.collider_to_entity.len() {
                physics.collider_to_entity.resize(idx + 1, None);
            }
            physics.collider_to_entity[idx] = Some(ext_id);
```
  diventa (`reset` e `snapshot_restore` partono da un mondo nuovo, `engine.rs:458`, `:997`, quindi la lista è vuota):
```rust
            // Reverse map for event translation (mirrors physics_sync_pre).
            physics.collider_to_entity.insert(col_handle, ext_id);
```
- [ ] **Step 4: il codice, in `command_processor.rs`.** Le sole due rimozioni del motore sono qui (`collider_set.remove` a `:1442`, `rigid_body_set.remove` a `:1483`), e ognuna registra quello che toglie. Il doc di `despawn_physics_cleanup` (`:1363-1365`):
```rust
/// character controller, pending moves and teleports), then removes the body,
/// which cascades collider and joint removal in Rapier. The collider reverse
/// map is left as it is: see `remove_body_and_colliders`.
```
  diventa:
```rust
/// character controller, pending moves and teleports), then removes the body,
/// which cascades collider and joint removal in Rapier. The colliders' entries
/// in the reverse map stay until the next step has reported their removal:
/// see `remove_body_and_colliders`.
```
  `remove_live_collider` (`:1428-1450`):
```rust
/// Drop the entity's live collider (if any) without touching its body.
#[cfg(feature = "physics-2d")]
fn remove_live_collider(
    world: &mut World,
    entity: hecs::Entity,
    physics: &mut crate::physics::HyperionPhysicsWorld,
) {
    let col_h = world
        .get::<&crate::physics::PhysicsColliderHandle>(entity)
        .ok()
        .map(|c| c.0);
    if let Some(h) = col_h {
        // Reverse-map entry intentionally left in place — see
        // `remove_body_and_colliders` for why (P1-14c).
        physics.collider_set.remove(
            h,
            &mut physics.island_manager,
            &mut physics.rigid_body_set,
            true,
        );
        let _ = world.remove_one::<crate::physics::PhysicsColliderHandle>(entity);
    }
}
```
  diventa (la handle va nella lista solo se Rapier l'ha davvero tolta):
```rust
/// Drop the entity's live collider (if any) without touching its body. Its
/// reverse-map entry stays until the next step has reported the removal: the
/// handle goes to `removed_colliders`, which that step drains.
#[cfg(feature = "physics-2d")]
fn remove_live_collider(
    world: &mut World,
    entity: hecs::Entity,
    physics: &mut crate::physics::HyperionPhysicsWorld,
) {
    let col_h = world
        .get::<&crate::physics::PhysicsColliderHandle>(entity)
        .ok()
        .map(|c| c.0);
    if let Some(h) = col_h {
        // The reverse-map entry stays until the next step — see
        // `remove_body_and_colliders` for why (P1-14c, step 8b).
        if physics
            .collider_set
            .remove(h, &mut physics.island_manager, &mut physics.rigid_body_set, true)
            .is_some()
        {
            physics.removed_colliders.push(h);
        }
        let _ = world.remove_one::<crate::physics::PhysicsColliderHandle>(entity);
    }
}
```
  Il doc di `remove_body_and_colliders` (`:1452-1453`):
```rust
/// Shared body teardown: removes the body, which cascades collider and joint
/// removal inside Rapier. The collider reverse map is left as it is (see below).
```
  diventa:
```rust
/// Shared body teardown: removes the body, which cascades collider and joint
/// removal inside Rapier. The colliders' reverse-map entries stay until the
/// next step (see below).
```
  e nel suo corpo il secondo paragrafo del commento, quello "Known, not fixed" (`:1472-1482`), con la chiamata che lo segue (`:1483`):
```rust
    //
    // The stale entry is NOT always harmless. Rapier frees the arena index at
    // once and reuses it (LIFO), and `collider_handle_to_entity` looks up by
    // index alone, ignoring the generation. A collider created before that next
    // step (Pass 2 of `physics_sync_pre`: in this frame, or in a later one if
    // this one runs no tick) overwrites the entry, and the removed collider's
    // Stopped event is then reported against the NEW collider's entity:
    // despawn(1) + a collider for 3 in the same frame gave Stopped(3, 2).
    // Known, not fixed (id-reuse design §3): the map needs the generation.
    // Once that step has run, the entry is read again only for a collider
    // that recycles the index, and Pass 2 overwrites it when that one is made.
    physics.rigid_body_set.remove(
```
  diventa la regola, e la lista si riempie coi collider del corpo letti PRIMA della rimozione, che li porta via in cascata (i due prestiti di campi diversi di `physics` sono disgiunti):
```rust
    //
    // The rule (step 8b): the map is keyed by the FULL handle, and each removal
    // records its colliders in `removed_colliders`, whose entries
    // `HyperionPhysicsWorld::step` drops once it has translated that step's
    // events. Rapier frees the arena index at once and reuses it (LIFO): a
    // collider created before that step (Pass 2 of `physics_sync_pre`, in this
    // frame or in a later one if this one runs no tick) takes the index with a
    // new generation, hence its own entry, and the removed collider's Stopped
    // still names this entity. Looked up by index alone it named the newcomer:
    // despawn(1) plus a collider for 3 in one batch gave Stopped(0, 3)
    // (verify_physics p20-p31). The colliders are read before the remove,
    // which cascades them.
    if let Some(rb) = physics.rigid_body_set.get(body_handle) {
        physics.removed_colliders.extend_from_slice(rb.colliders());
    }
    physics.rigid_body_set.remove(
```
  Il primo paragrafo del commento (`:1465-1471`, P1-14c: la mappa non si svuota alla rimozione) resta com'è.
- [ ] **Step 5: i nove siti di test che scrivono la mappa per indice.** Ognuno ha già la handle in mano; la conversione è meccanica. In `physics.rs`, `:1640-1645`:
```rust
        let idx_a = col_handle_a.0.into_raw_parts().0 as usize;
        let idx_b = col_handle_b.0.into_raw_parts().0 as usize;
        let max_idx = idx_a.max(idx_b);
        pw.collider_to_entity.resize(max_idx + 1, None);
        pw.collider_to_entity[idx_a] = Some(100); // external entity id
        pw.collider_to_entity[idx_b] = Some(200);
```
  diventa:
```rust
        pw.collider_to_entity.insert(col_handle_a, 100); // external entity id
        pw.collider_to_entity.insert(col_handle_b, 200);
```
  `:1735-1740` e `:1953-1958` (lo stesso testo, con `Some(10)` e `Some(20)`, senza il commento) diventano:
```rust
        pw.collider_to_entity.insert(col_handle_a, 10);
        pw.collider_to_entity.insert(col_handle_b, 20);
```
  `:1988-1990`, `:2095-2097` e `:2121-2123`, cioè:
```rust
        let idx = col_handle.0.into_raw_parts().0 as usize;
        pw.collider_to_entity.resize(idx + 1, None);
        pw.collider_to_entity[idx] = Some(42);
```
  (con `Some(77)` e `Some(88)` negli altri due) diventano `pw.collider_to_entity.insert(col_handle, 42);` (77, 88), con l'indentazione del sito. I due cicli, `:2029-2033`:
```rust
            let idx = col_handle.0.into_raw_parts().0 as usize;
            if idx >= pw.collider_to_entity.len() {
                pw.collider_to_entity.resize(idx + 1, None);
            }
            pw.collider_to_entity[idx] = Some(ext_id);
```
  diventa `pw.collider_to_entity.insert(col_handle, ext_id);`, e `:2063-2067` (lo stesso con `ch` e `Some(99)`) diventa `pw.collider_to_entity.insert(ch, 99);`. In `engine.rs`, `:2844-2845`:
```rust
        let idx = col_handle.0.into_raw_parts().0 as usize;
        assert_eq!(engine.physics.collider_to_entity[idx], Some(0));
```
  diventa:
```rust
        assert_eq!(engine.physics.collider_to_entity.get(&col_handle), Some(&0));
```
  Il test di `physics.rs:1694-1699` ("events should be dropped when collider_to_entity mapping is absent") resta com'è: una mappa vuota scarta gli eventi anche ora. Dopo i nove siti, `grep -n 'collider_to_entity\[' crates/hyperion-core/src/*.rs` non trova nulla.
- [ ] **Step 6: GREEN e matrice.** `cargo test -p hyperion-core --features physics-2d --test verify_physics -- --nocapture`: `test result: ok. 49 passed; 0 failed`, con le sei vie a `stopped = [(0, 1)]`, `P26 stopped = [(0, 1)]`, `P27 events = [((10, 11), 1, 1)]`, `P28 events = [((0, 1), 1)]`, `P29 stopped = [(20, 30), (21, 31)]`, `P30 churn: 200 Stopped, 200 Started, 0 misattributed, first None; map len 2 colliders 2` e `P31 events = [((0, 1), 1), ((0, 1), 0)]`. La matrice (lib/tutti i binari): 223/268 senza feature, 301/404 con `physics-2d` (392 + 12), 254/304 con `dev-tools`, 347/459 con tutte (447 + 12), 0 falliti. `cargo clippy -p hyperion-core --all-features --all-targets -- -D warnings` pulito; `cargo check -p hyperion-core --target wasm32-unknown-unknown` pulito con e senza `--features physics-2d`. Poi `scripts/preflight.sh`: il TS non cambia, e nello specchio vitest (`--no-cache`) dà ancora 116 file, 2249 passati e 7 saltati, `tsc` pulito.
- [ ] **Step 7: la prova che i test mordono** (una mutazione alla volta su `f223efb`, poi il verde; `cargo test -p hyperion-core --features physics-2d --test verify_physics`):

  | Mutazione | Cade |
  |---|---|
  | M1: lo svuotamento in `step()` spostato prima dei due drain | p15 (`left: []`) e p20-p31, 13 test: lo `Stopped` della rimozione sparisce (p30 `left: 0` su 200, p31 `left: [((0, 1), 0)]`) |
  | M2: senza `extend_from_slice` in `remove_body_and_colliders` | p20, p21, p22, p24, p26, p27, p28, p30 (8), tutti sul limite della mappa: `despawn: after the step the reverse map holds exactly the live colliders`, `left: 3`, `right: 2` (p28 `left: 4`, p30 `left: 202`) |
  | M3: senza `push(h)` in `remove_live_collider` | p23, p25, p29, p31 (4), tutti sul limite della mappa (`left: 3`, `right: 2`; p29 `left: 6`, `right: 4`) |
  | M4: senza lo svuotamento | p20-p31 (12), tutti sul limite della mappa, coi valori di M2 e M3 |
  | M5: lo svuotamento a fine `update` (dopo il ciclo dei tick, `engine.rs:214-218`) invece che in `step()` | solo p26: `the removed collider's entry survives a frame that ran no step`, `left: 1`, `right: 2`; tolta quell'asserzione, p26 cade sulla successiva con lo `Stopped` perso (`left: []`, `right: [(0, 1)]`) |
  | M6: uno slot per indice che confronta la generazione (`Vec<Option<(ColliderHandle, u32)>>`, scritto dal Pass 2, letto solo se la handle combacia) | p20-p31 (12), test per test come M1: lo `Stopped` perso invece che sbagliato (p20 `left: []`, p30 `left: 0` `Stopped` su 200), la guardia p31 `left: [((0, 1), 0)]`; p15 passa, come diceva la decisione |

  Il mondo non pesa sul risultato: con `length_unit` 1 in `weightless_world` il fix dà ancora 49/49, e il codice di `b60ba08` ancora gli stessi 11 rossi; col fix e il solo `length_unit` di default a 1 in `HyperionPhysicsWorld::new()`, p15 stretto passa (49/49).
- [ ] **Step 8: commit**
```bash
git add crates/hyperion-core/src/physics.rs crates/hyperion-core/src/command_processor.rs crates/hyperion-core/src/engine.rs crates/hyperion-core/tests/verify_physics.rs
git commit -m "fix(8b): la mappa dei collider sulla handle intera e la lista dei rimossi, svuotata in step()" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```
