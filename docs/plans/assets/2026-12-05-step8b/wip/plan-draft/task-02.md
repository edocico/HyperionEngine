### Task 2: il flag `removed` nel record di collisione (Rust e TS)

Rapier segna con `REMOVED` lo `Stopped` di una coppia di cui un collider ha lasciato l'insieme dei collider (`rapier2d-0.34.0/src/geometry/mod.rs:84-91`, letto da `CollisionEvent::removed()` a `:167-173`). Lo emette solo `remove_collider` della narrow phase, `REMOVED` su un contatto e `REMOVED | SENSOR` su un'intersezione, e solo per le coppie il cui inizio era stato emesso (`src/geometry/narrow_phase.rs:338`: i siti a `:364`, `:376` e `:395`, dietro `start_event_emitted` a `:360`, `:372` e `:388`); lo `Stopped` di una separazione non lo porta (`src/geometry/contact_pair.rs:111` sui sensori, `:301` sui contatti), né uno `Started` (`:94`, `:285`), né gli eventi del CCD (`src/dynamics/ccd/ccd_solver.rs:612` e `:618`, solo `SENSOR`). `translate_collision` oggi lo perde (`physics.rs:499-514` dopo il Task 1), e quando l'entità sopravvive (un `DestroyCollider` o un `DestroyRigidBody`, un collider o un corpo sostituiti) è l'unico segnale che distingue una rimozione da una separazione. Il secondo commit della decisione 3 lo porta nel record al byte 10, al posto del primo byte di `_pad: [u8; 2]`: `_pad: u8` resta all'11 e il record resta di 12 byte, quindi non cambiano né lo stride né gli export (`engine_collision_events_ptr`/`_count`, `lib.rs:591-617`, «N × 12 bytes»). In TS diventa `CollisionEvent.removed`, letto dal parser condiviso `drainCollisionEvents` come `getUint8(off + 10) !== 0` (il `!== 0` resta compatibile coi bit per lato che il "Revisit if" della decisione prevede), e arriva in coda agli argomenti delle callback, che restano posizionali: `CollisionCallback = (entityA, entityB, isSensor, removed)`, `SensorCallback = (otherEntityId, removed)`. Una callback scritta con meno parametri resta assegnabile, quindi il codice degli utenti non cambia. `removed` è della coppia: non dice quale lato è uscito. Rapier conta come rimosso anche un collider disabilitato (`src/pipeline/physics_pipeline.rs:545-553`), ma Hyperion non ne disabilita nessuno (`set_enabled`: nessuna occorrenza in `crates/hyperion-core/src`). Il task non tocca `_init`, `memory` né l'iniezione di `_wasm` nei test: li riscrive il Task 8, che tiene il parser condiviso e l'argomento in coda.

**Files:** `crates/hyperion-core/src/physics.rs`, `tests/verify_physics.rs`, `ts/src/physics-api.ts`, `ts/src/physics-api.test.ts`. **Interfaces:** `HyperionCollisionEvent` passa da `_pad: [u8; 2]` a `pub removed: u8` (byte 10) più `pub _pad: u8` (byte 11), sempre 12 byte; `CollisionEvent` guadagna `removed: boolean`; `CollisionCallback` diventa `(entityA, entityB, isSensor, removed) => void` e `SensorCallback` `(otherEntityId, removed) => void`; consuma `cmd`/`spawn2d`/`body`/`collider`/`setpos`/`events` (`verify_physics.rs:13-51`), `teleport` (`:591-598`, l'aiutante di P19) e gli aiutanti del Task 1 `weightless_world`, `despawn`, `sensor`, `pair`, `overlapping_pair` e `collect`; produce gli aiutanti di test `record` e `records` (un evento come `(coppia, event_type, is_sensor, removed)`).

- [ ] **Step 1: i test che falliscono, in Rust.** In coda a `verify_physics.rs`, dopo la guardia p31 (`:1181` dopo il Task 1):
```rust
// ─────────────────────────────────────────────────────────────────
// Step 8b: the REMOVED flag (decision 3, second commit).
//
// Rapier flags with REMOVED the Stopped of a pair one of whose colliders left
// the collider set (`remove_collider` in its narrow phase: REMOVED on a
// contact, REMOVED | SENSOR on an intersection), and no other event: a
// separation's Stopped and every Started go without it. The record carries
// the flag at byte 10, `_pad` at 11; it stays 12 bytes.
// ─────────────────────────────────────────────────────────────────

/// One event as (pair, event_type, is_sensor, removed).
fn record(ev: &HyperionCollisionEvent) -> ((u32, u32), u8, u8, u8) {
    (pair(ev), ev.event_type, ev.is_sensor, ev.removed)
}
fn records(evs: &[HyperionCollisionEvent]) -> Vec<((u32, u32), u8, u8, u8)> {
    evs.iter().map(record).collect()
}

/// Between two contacts: a separation gives a Stopped with 0; each of the six
/// ways a collider leaves (p20-p25) a Stopped with 1, in the first frame,
/// whether the entity lives on or not; a collider replaced in place gives, in
/// the same frame, the removal's Stopped with 1, then a fresh Started with 0.
#[test]
fn p32_removed_flag_tells_a_removal_from_a_separation() {
    assert_eq!(std::mem::size_of::<HyperionCollisionEvent>(), 12);
    assert_eq!(std::mem::offset_of!(HyperionCollisionEvent, removed), 10);

    let run = |batch: &[Command], frames: usize| {
        let mut e = overlapping_pair();
        e.process_commands(batch);
        records(&collect(&mut e, frames))
    };
    let separated = run(&[teleport(1, 5000.0, 5000.0, 0.0)], 3);
    println!("P32 separated: {separated:?}");
    assert_eq!(separated, vec![((0, 1), 1, 0, 0)], "a separation is not a removal");
    for (name, batch) in [
        ("despawn", vec![despawn(1)]),
        ("spawn on a live id", vec![spawn2d(1)]),
        ("CreateRigidBody on a live body", vec![body(1, 0)]),
        ("CreateCollider on a live collider, shape rejected", vec![collider(1, 0, 0.0, 0.0)]),
        ("DestroyRigidBody", vec![cmd(CommandType::DestroyRigidBody, 1, [0u8; 16])]),
        ("DestroyCollider", vec![cmd(CommandType::DestroyCollider, 1, [0u8; 16])]),
    ] {
        let got = run(&batch, 1);
        println!("P32 {name}: {got:?}");
        assert_eq!(got, vec![((0, 1), 1, 0, 1)], "{name}: a removal");
    }
    let replaced = run(&[collider(1, 0, 20.0, 0.0), events(1, 0x01)], 1);
    println!("P32 replaced: {replaced:?}");
    assert_eq!(replaced, vec![((0, 1), 1, 0, 1), ((0, 1), 0, 0, 0)],
        "a replaced collider: the removal's Stopped, then a Started without the flag");
}

/// The sensor path (intersection pairs, apart from p32's contacts): an exit by
/// teleport carries 0, and so does the re-entry's Started; the exit of a
/// removal carries 1 whichever side left, the collected coin or the player
/// (the flag is pair-level). The harness's `sensorVerdict` reads these cases.
#[test]
fn p33_removed_flag_on_a_sensor() {
    // A dynamic player (10) inside a fixed sensor coin (11), as in p27.
    fn player_in_coin() -> Engine {
        let mut e = weightless_world();
        e.process_commands(&[
            spawn2d(10), setpos(10, 0.0, 0.0), body(10, 0), collider(10, 0, 5.0, 0.0),
            spawn2d(11), setpos(11, 0.0, 0.0), body(11, 1), collider(11, 1, 40.0, 40.0), sensor(11), events(11, 0x01),
        ]);
        let first = collect(&mut e, 3);
        assert!(first.iter().any(|ev| ev.event_type == 0 && ev.is_sensor == 1 && pair(ev) == (10, 11)),
            "premise: the player is inside the coin");
        e
    }
    let mut e = player_in_coin();
    e.process_commands(&[teleport(10, 5000.0, 5000.0, 0.0)]);
    let out = records(&collect(&mut e, 3));
    e.process_commands(&[teleport(10, 0.0, 0.0, 0.0)]);
    let back = records(&collect(&mut e, 3));
    let mut e = player_in_coin();
    e.process_commands(&[despawn(11)]);
    let collected = records(&collect(&mut e, 2));
    let mut e = player_in_coin();
    e.process_commands(&[despawn(10)]);
    let player_gone = records(&collect(&mut e, 2));
    println!("P33 out {out:?}, back {back:?}, coin collected {collected:?}, player destroyed {player_gone:?}");
    assert_eq!(out, vec![((10, 11), 1, 1, 0)], "an exit by teleport is not a removal");
    assert_eq!(back, vec![((10, 11), 0, 1, 0)], "the re-entry");
    assert_eq!(collected, vec![((10, 11), 1, 1, 1)], "the collected coin's exit");
    assert_eq!(player_gone, vec![((10, 11), 1, 1, 1)], "the destroyed player's exit");
}
```
  p32 è il test j13 del giudice della decisione 3 (dimensione 12, `offset_of!(…, removed) == 10`, una separazione per `TeleportBody` a 0, `DestroyCollider` e il despawn a 1), con tre aggiunte: tutte e sei le vie che tolgono un collider (quelle di p20-p25: il giudice ne provava due), ciascuna già nel primo frame dopo il lotto, al primo tick, come vuole la garanzia della decisione; il collider sostituito sul posto, che nello stesso frame dà lo `Stopped` della rimozione con 1 e poi uno `Started` con 0 (il caso della guardia p31, ora col flag); la lista intera degli eventi, non i soli `Stopped`. p33 copre la via dei sensori, che in Rapier è un altro grafo (le intersezioni, `REMOVED | SENSOR`): un'uscita per teletrasporto porta 0, e così il rientro; l'uscita di una rimozione porta 1 qualunque lato sia uscito, la moneta raccolta o il giocatore distrutto. Sono i casi che leggerà `sensorVerdict` dell'harness (Task 11: `removed` falso sulle uscite per teletrasporto, vero sull'uscita per distruzione). La premessa di p33 non guarda il flag, così un difetto del flag cade su un'asserzione che lo nomina. Il mondo è `weightless_world` (regola P2).
- [ ] **Step 2: i test che falliscono, in TS.** In `physics-api.test.ts` le righe `:30-33`, i due `toEqual` e la chiusura del test e del `describe('drainCollisionEvents')`:
```ts
    expect(events[0]).toEqual({ entityA: 10, entityB: 20, started: true, isSensor: false });
    expect(events[1]).toEqual({ entityA: 30, entityB: 40, started: false, isSensor: true });
  });
});
```
  diventano, con un test nuovo in coda al `describe`:
```ts
    expect(events[0]).toEqual({ entityA: 10, entityB: 20, started: true, isSensor: false, removed: false });
    expect(events[1]).toEqual({ entityA: 30, entityB: 40, started: false, isSensor: true, removed: false });
  });

  it('reads byte 10 as removed: any non-zero value, byte 11 ignored', () => {
    const buf = new ArrayBuffer(36); // 3 events
    const dv = new DataView(buf);
    // [entityA, entityB, event_type, is_sensor, removed (byte 10), _pad (byte 11)]
    const rows = [
      [1, 2, 1, 0, 1, 0], // a removal
      [3, 4, 1, 1, 0, 0xff], // a separation whose pad byte is set: ignored
      [5, 6, 1, 1, 2, 0], // a per-side bit a later record may carry: still a removal
    ];
    rows.forEach(([a, b, type, sensor, removed, pad], i) => {
      const off = i * 12;
      dv.setUint32(off, a, true);
      dv.setUint32(off + 4, b, true);
      dv.setUint8(off + 8, type);
      dv.setUint8(off + 9, sensor);
      dv.setUint8(off + 10, removed);
      dv.setUint8(off + 11, pad);
    });

    expect(drainCollisionEvents(buf, 0, 3)).toEqual([
      { entityA: 1, entityB: 2, started: false, isSensor: false, removed: true },
      { entityA: 3, entityB: 4, started: false, isSensor: true, removed: false },
      { entityA: 5, entityB: 6, started: false, isSensor: true, removed: true },
    ]);
  });
});
```
  Il terzo record scrive 2 nel byte 10, il valore che un bit per lato potrebbe dargli: inchioda il `!== 0`. Nelle quattro asserzioni sulle callback, `removed` arriva in coda: `toHaveBeenCalledWith(1, 2, false)` a `:92` diventa `toHaveBeenCalledWith(1, 2, false, false)`, `(3, 4, false)` a `:116` diventa `(3, 4, false, false)`, `(5); // other entity` a `:190` diventa `(5, false); // other entity, then removed`, e `(1); // other entity` a `:214` diventa `(1, false); // other entity, then removed` (`toHaveBeenCalledWith` confronta la lista intera degli argomenti). Prima di `it('onContactForce fires callback with direction'` (`:119`), un test nuovo, con l'iniezione di `_wasm` degli altri:
```ts
  it('passes removed last to the end and sensor-exit callbacks', () => {
    const api = new PhysicsAPI();
    const end = vi.fn();
    const exit7 = vi.fn();
    const exit9 = vi.fn();
    api.onCollisionEnd(end);
    api.onSensorExit(7, exit7);
    api.onSensorExit(9, exit9);

    const buf = new ArrayBuffer(36); // 3 stopped events
    const dv = new DataView(buf);
    // [entityA, entityB, is_sensor, removed]
    const rows = [
      [3, 4, 0, 1], // a contact whose collider left the simulation
      [7, 9, 1, 1], // a sensor pair whose collider left (a collected pickup)
      [7, 8, 1, 0], // a sensor pair that separated
    ];
    rows.forEach(([a, b, sensor, removed], i) => {
      const off = i * 12;
      dv.setUint32(off, a, true);
      dv.setUint32(off + 4, b, true);
      dv.setUint8(off + 8, 1); // stopped
      dv.setUint8(off + 9, sensor);
      dv.setUint8(off + 10, removed);
    });

    (api as any)._wasm = {
      memory: { buffer: buf },
      engine_collision_events_count: () => 3,
      engine_collision_events_ptr: () => 0,
      engine_contact_force_events_count: () => 0,
      engine_contact_force_events_ptr: () => 0,
    };

    api._dispatch();
    expect(end.mock.calls).toEqual([[3, 4, false, true], [7, 9, true, true], [7, 8, true, false]]);
    expect(exit7.mock.calls).toEqual([[9, true], [8, false]]);
    expect(exit9.mock.calls).toEqual([[7, true]]);
  });
```
  I tre record separano `removed` da `isSensor` (il primo: un contatto rimosso) e da `!started` (il terzo: un'uscita per separazione), così una callback che passi l'uno o l'altro al posto di `removed` cade (Step 7).
- [ ] **Step 3: RED.** `cargo test -p hyperion-core --features physics-2d --test verify_physics` non compila, perché il campo non c'è:
```
error[E0609]: no field `removed` on type `&HyperionCollisionEvent`
    --> crates/hyperion-core/tests/verify_physics.rs:1195:48
error[E0609]: no field `removed` on type `HyperionCollisionEvent`
    --> crates/hyperion-core/tests/verify_physics.rs:1208:61
```
  entrambi con la nota «available fields are: `entity_a`, `entity_b`, `event_type`, `is_sensor`, `_pad`» (le righe sono `record` e l'`offset_of!` di p32). `npx --prefix ts vitest run --root ts src/physics-api.test.ts` dà `Tests  7 failed | 15 passed (22)`:
  - 'parses 12-byte events correctly': `expected { entityA: 10, entityB: 20, …(2) } to deeply equal { entityA: 10, entityB: 20, …(3) }`;
  - 'reads byte 10 as removed: any non-zero value, byte 11 ignored': `expected [ …(3) ] to deeply equal [ …(3) ]`, coi tre `removed` attesi e mancanti nel diff;
  - 'onCollisionStart fires callback on dispatch' e 'onCollisionEnd fires callback on dispatch': `expected "vi.fn()" to be called with arguments: [ 1, 2, false, false ]` e `[ 3, 4, false, false ]`;
  - 'passes removed last to the end and sensor-exit callbacks': `expected [ [ 3, 4, false ], …(2) ] to deeply equal [ [ 3, 4, false, true ], …(2) ]`;
  - 'onSensorEnter filters by entity ID' e 'onSensorEnter bidirectional check': `[ 5, false ]` e `[ 1, false ]`.
- [ ] **Step 4: il codice, in `physics.rs`.** La struct (`:187-196`, com'era a `b60ba08`):
```rust
    /// Collision event translated to external entity IDs.
    #[repr(C)]
    #[derive(Debug, Clone, Copy, PartialEq)]
    pub struct HyperionCollisionEvent {
        pub entity_a: u32,       // 4B
        pub entity_b: u32,       // 4B
        pub event_type: u8,      // 1B (0=started, 1=stopped)
        pub is_sensor: u8,       // 1B
        pub _pad: [u8; 2],       // 2B alignment
    }  // 12 bytes total, 4-byte aligned
```
  diventa:
```rust
    /// Collision event translated to external entity IDs.
    ///
    /// `removed` is Rapier's REMOVED flag: 1 on the `Stopped` of a pair one of
    /// whose colliders left the collider set (its entity despawned or spawned
    /// again on a live id, its collider or body destroyed or replaced), 0 on a
    /// separation and on every `Started`. It is pair-level: it does not say
    /// which side left. Rapier also reports a disabled collider as removed;
    /// Hyperion never disables one.
    #[repr(C)]
    #[derive(Debug, Clone, Copy, PartialEq)]
    pub struct HyperionCollisionEvent {
        pub entity_a: u32,       // 4B
        pub entity_b: u32,       // 4B
        pub event_type: u8,      // 1B (0=started, 1=stopped)
        pub is_sensor: u8,       // 1B
        pub removed: u8,         // 1B, byte 10 (1 = a collider of the pair left the simulation)
        pub _pad: u8,            // 1B alignment
    }  // 12 bytes total, 4-byte aligned
```
  In `translate_collision` (`:509-511` dopo il Task 1):
```rust
                    event_type: if event.started() { 0 } else { 1 },
                    is_sensor: if event.sensor() { 1 } else { 0 },
                    _pad: [0; 2],
```
  diventa:
```rust
                    event_type: if event.started() { 0 } else { 1 },
                    is_sensor: if event.sensor() { 1 } else { 0 },
                    removed: if event.removed() { 1 } else { 0 },
                    _pad: 0,
```
  Il letterale del test `collision_event_has_is_sensor_field` (`:1919-1922` dopo il Task 1), che non compilerebbe più:
```rust
            event_type: 0,
            is_sensor: 1,
            _pad: [0; 2],
        };
```
  diventa:
```rust
            event_type: 0,
            is_sensor: 1,
            removed: 0,
            _pad: 0,
        };
```
  Il test `collision_event_repr_c_size` (`:1910-1912`) resta com'è: 12 byte anche ora. `grep -rn '_pad: \[0; 2\]' crates/` non trova più nulla.
- [ ] **Step 5: il codice, in `physics-api.ts`.** L'interfaccia (`:33-38`):
```ts
export interface CollisionEvent {
  entityA: number;
  entityB: number;
  started: boolean;
  isSensor: boolean;
}
```
  diventa:
```ts
export interface CollisionEvent {
  entityA: number;
  entityB: number;
  started: boolean;
  isSensor: boolean;
  /**
   * True on the end of a pair one of whose colliders left the simulation: its
   * entity was destroyed (or spawned again on a live id), or its collider or
   * body was destroyed or replaced. False when the colliders separated, and on
   * every start. Pair-level: it does not say which side left. (Rapier also
   * reports a disabled collider as removed; Hyperion never disables one.)
   */
  removed: boolean;
}
```
  I tipi delle callback (`:55-57`):
```ts
type CollisionCallback = (entityA: number, entityB: number, isSensor: boolean) => void;
type ContactForceCallback = (entityA: number, entityB: number, force: number, dirX: number, dirY: number) => void;
type SensorCallback = (otherEntityId: number) => void;
```
  diventano:
```ts
/** `removed`: see {@link CollisionEvent.removed}; always false on a start. */
type CollisionCallback = (entityA: number, entityB: number, isSensor: boolean, removed: boolean) => void;
type ContactForceCallback = (entityA: number, entityB: number, force: number, dirX: number, dirY: number) => void;
/** `removed`: see {@link CollisionEvent.removed}; always false on an enter. */
type SensorCallback = (otherEntityId: number, removed: boolean) => void;
```
  `drainCollisionEvents` (`:81-97`) guadagna il JSDoc del record:
```ts
/**
 * Parses `count` collision records of 12 bytes at `ptr` (Rust's
 * `HyperionCollisionEvent`, `#[repr(C)]`): entity_a u32 at 0, entity_b u32 at
 * 4, event_type u8 at 8 (0 started, 1 stopped), is_sensor u8 at 9, removed u8
 * at 10, a pad byte at 11. Any non-zero byte 10 reads as removed, so bits that
 * name the side that left can be added later.
 */
export function drainCollisionEvents(
```
  e, dopo `isSensor: dv.getUint8(off + 9) !== 0,` (`:93`), la riga `removed: dv.getUint8(off + 10) !== 0,`. `onCollisionEnd` (`:202`) e `onSensorExit` (`:226`) guadagnano il JSDoc:
```ts
  /**
   * Called when two colliders stop touching, with `removed` last: true when a
   * collider of the pair left the simulation, false when they separated (see
   * {@link CollisionEvent.removed}). A collider replaced in place gives this
   * end, then a new start, in the same update.
   */
  onCollisionEnd(cb: CollisionCallback): () => void {
```
```ts
  /**
   * Called when a collider stops touching the sensor `sensorEntityId`, with
   * the other entity and `removed` last: true when a collider of the pair left
   * the simulation (a collected pickup, or the visitor destroyed), false when
   * it moved out (see {@link CollisionEvent.removed}).
   */
  onSensorExit(sensorEntityId: number, cb: SensorCallback): () => void {
```
  In `_dispatch` (`:261-268`):
```ts
        for (const cb of cbs) cb(e.entityA, e.entityB, e.isSensor);

        if (e.isSensor) {
          const map = e.started ? this._sensorEnter : this._sensorExit;
          const cbsA = map.get(e.entityA);
          if (cbsA) for (const cb of cbsA) cb(e.entityB);
          const cbsB = map.get(e.entityB);
          if (cbsB) for (const cb of cbsB) cb(e.entityA);
```
  diventa:
```ts
        for (const cb of cbs) cb(e.entityA, e.entityB, e.isSensor, e.removed);

        if (e.isSensor) {
          const map = e.started ? this._sensorEnter : this._sensorExit;
          const cbsA = map.get(e.entityA);
          if (cbsA) for (const cb of cbsA) cb(e.entityB, e.removed);
          const cbsB = map.get(e.entityB);
          if (cbsB) for (const cb of cbsB) cb(e.entityA, e.removed);
```
  `CollisionEvent` non ha altri costruttori nel repo (solo `drainCollisionEvents`; `index.ts:83-84` lo riesporta come tipo), e i tipi delle callback non sono esportati: nessun altro file cambia.
- [ ] **Step 6: GREEN e matrice.** `cargo test -p hyperion-core --features physics-2d --test verify_physics -- --nocapture`: `test result: ok. 51 passed; 0 failed`, con
```
P32 separated: [((0, 1), 1, 0, 0)]
P32 despawn: [((0, 1), 1, 0, 1)]
P32 spawn on a live id: [((0, 1), 1, 0, 1)]
P32 CreateRigidBody on a live body: [((0, 1), 1, 0, 1)]
P32 CreateCollider on a live collider, shape rejected: [((0, 1), 1, 0, 1)]
P32 DestroyRigidBody: [((0, 1), 1, 0, 1)]
P32 DestroyCollider: [((0, 1), 1, 0, 1)]
P32 replaced: [((0, 1), 1, 0, 1), ((0, 1), 0, 0, 0)]
P33 out [((10, 11), 1, 1, 0)], back [((10, 11), 0, 1, 0)], coin collected [((10, 11), 1, 1, 1)], player destroyed [((10, 11), 1, 1, 1)]
```
  e i dodici test del Task 1 invariati (`P30 churn: 200 Stopped, 200 Started, 0 misattributed, first None; map len 2 colliders 2`, `P31 events = [((0, 1), 1), ((0, 1), 0)]`). `npx --prefix ts vitest run --root ts src/physics-api.test.ts`: `Tests  22 passed (22)`. La matrice (lib/tutti i binari): 223/268 senza feature, 301/406 con `physics-2d` (404 + 2), 254/304 con `dev-tools`, 347/461 con tutte (459 + 2), 0 falliti. `cargo clippy -p hyperion-core --all-features --all-targets -- -D warnings` pulito; `cargo check -p hyperion-core --target wasm32-unknown-unknown` pulito con e senza `--features physics-2d`. `npm --prefix ts test`: 116 file, 2251 passati e 7 saltati (2249 + 2); `npx --prefix ts tsc --noEmit -p ts 2>&1 | grep -v "wasm/hyperion_core"` vuoto. Poi `scripts/preflight.sh`. Il mondo non pesa: con `length_unit` 1 in `weightless_world` p32 e p33 danno gli stessi record (51/51).
- [ ] **Step 7: la prova che i test mordono** (una mutazione alla volta sul verde dello Step 6, poi il verde; in Rust `cargo test -p hyperion-core --features physics-2d --test verify_physics`, in TS `npx --prefix ts vitest run --root ts src/physics-api.test.ts`):

  | Mutazione | Cade |
  |---|---|
  | R1: `removed` da `event.started()` invece che da `event.removed()` | p32 (`despawn: a removal`, `left: [((0, 1), 1, 0, 0)]`) e p33 (`the re-entry`, `left: [((10, 11), 0, 1, 1)]`) |
  | R2: `removed` sempre 0 | p32 (`despawn: a removal`, `left: [((0, 1), 1, 0, 0)]`) e p33 (`the collected coin's exit`, `left: [((10, 11), 1, 1, 0)]`) |
  | R3: `_pad` prima di `removed` nella struct | solo p32, sull'offset: `left: 11`, `right: 10` (il record resta di 12 byte, e i test lo leggono per nome) |
  | R4: `removed` da `event.sensor()` | p32 (`despawn: a removal`) e p33 (`an exit by teleport is not a removal`, `left: [((10, 11), 1, 1, 1)]`) |
  | R5: `removed` sempre 1 | p32 (`a separation is not a removal`, `left: [((0, 1), 1, 0, 1)]`) e p33 (`an exit by teleport is not a removal`) |
  | T1: `drainCollisionEvents` legge il byte 11 | 'reads byte 10 as removed…' e 'passes removed last…' (`[ [ 3, 4, false, false ], …(2) ]`) |
  | T2: `removed: false` nel parser | gli stessi due |
  | T3: `=== 1` invece di `!== 0` | solo 'reads byte 10 as removed…' (il terzo record, byte 10 a 2) |
  | T4: le callback di collisione senza `removed` | 'onCollisionStart…', 'onCollisionEnd…' e 'passes removed last…' (`[ [ 3, 4, false ], …(2) ]`) |
  | T5: le callback di collisione con `isSensor` al posto di `removed` | solo 'passes removed last…' (il primo record, un contatto rimosso: `[ [ 3, 4, false, false ], …(2) ]`) |
  | T6: le callback dei sensori senza `removed` | 'onSensorEnter filters by entity ID', 'onSensorEnter bidirectional check' e 'passes removed last…' (`[ [ 9 ], [ 8 ] ]`) |
  | T7: le callback dei sensori con `!started` al posto di `removed` | solo 'passes removed last…' (il terzo record, un'uscita per separazione: `[ [ 9, true ], [ 8, true ] ]`) |

  R2 è il record di prima col solo campo in più (il byte 10 resta 0, com'era in `_pad`), T2 il parser di prima con la sola chiave: i test cadono anche su un'aggiunta solo di forma. Il commit cambia un layout di memoria fra le due lingue: la decisione 3 ne affida la review a `protocol-sync-checker`, la cui lista (`.claude/agents/protocol-sync-checker.md:12-16`) non nomina i record degli eventi fisici, quindi il contesto della review gli chiede il confronto byte per byte fra `HyperionCollisionEvent` e `drainCollisionEvents`.
- [ ] **Step 8: commit**
```bash
git add crates/hyperion-core/src/physics.rs crates/hyperion-core/tests/verify_physics.rs ts/src/physics-api.ts ts/src/physics-api.test.ts
git commit -m "feat(8b): il flag removed nel record di collisione, al byte 10, e in coda alle callback" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```
