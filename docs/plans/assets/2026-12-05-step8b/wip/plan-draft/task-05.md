### Task 5: Comando `SetGravity` (57), `up_explicit` sui controller, copertura `state_hash`, braccio no-op core e API TS

**Files:**
- Modify: `crates/hyperion-core/src/ring_buffer.rs` (`CommandType::SetGravity = 57`, `MAX_COMMAND_TYPE = 58`, `from_u8`, `payload_size`, test di protocollo)
- Modify: `crates/hyperion-core/src/command_processor.rs` (braccio no-op nel match fisico core, aggiornamento commento opcodes e doc `note_rejected_id`)
- Modify: `crates/hyperion-core/src/engine.rs` (intercettazione engine-level di `SetGravity` su sentinel 0 con risveglio dei corpi dinamici e ricalcolo `up`, aggiornamento doc `rejected_command_count`, `state_hash` su gravità/`length_unit`/`up`, test no-physics su byte grezzi)
- Modify: `crates/hyperion-core/src/physics.rs` (`CharacterEntry.up_explicit`, derivazione `up` in `snapshot::restore_physics` con nota su HSNP v3/v4)
- Modify: `crates/hyperion-core/src/physics_commands.rs` (`up_explicit = false` su `CreateCharacterController`, `up_explicit = true` su `SetCharacterUp`)
- Modify: `crates/hyperion-core/tests/verify_physics.rs` (`p45`–`p49`)
- Modify: `ts/src/ring-buffer.ts` (`CommandType.SetGravity = 57`, `PAYLOAD_SIZES[CommandType.SetGravity] = 8`)
- Modify: `ts/src/backpressure.ts` (`MAX_COMMAND_TYPE = 58`, `ENGINE_LEVEL_COMMANDS` con `SetGravity`, `BackpressuredProducer.setGravity`)
- Modify: `ts/src/physics-api.ts` (`PhysicsAPI.setGravity`)
- Modify: `ts/src/ring-buffer.test.ts` (`LAST_COMMAND_TYPE = CommandType.SetGravity`, test su `SetGravity` 57 / 8B / entity 0)
- Modify: `ts/src/backpressure.test.ts` (test su `setGravity`, sopravvivenza al `despawnEntity(0)` e coalescenza last-wins)
- Modify: `ts/src/physics-api.test.ts` (test `PhysicsAPI.setGravity`)

> **Nota sulla guardia di deriva di protocollo (`guard-protocol-drift.sh` / `preflight.sh`):** la modifica delle tabelle `CommandType` / `MAX_COMMAND_TYPE` in Rust (`ring_buffer.rs`) e in TypeScript (`ring-buffer.ts`, `backpressure.ts`) avviene nello **stesso commit**.

**Interfaces:**
- Wire opcode: `CommandType::SetGravity = 57`, payload `8` byte (`gx: f32`, `gy: f32` little-endian), `entity_id = 0` sentinel, coalescabile last-write-wins, `MAX_COMMAND_TYPE = 58`.
- TypeScript: `BackpressuredProducer.setGravity(gx: number, gy: number): boolean` e `PhysicsAPI.setGravity(gx: number, gy: number): void`.
- Snapshot HSNP v3: `restore_physics` ricalcola `controller.up` dalla gravità ripristinata e imposta `up_explicit: false` (un eventuale `SetCharacterUp` esplicito non è serializzato fino a HSNP v4).

---

- [ ] **Step 1: Scrivere i test RED in Rust e TypeScript**

1. In `crates/hyperion-core/src/ring_buffer.rs` (`mod tests`), aggiungere:

```rust
    #[test]
    fn set_gravity_protocol_entry_matches_wire_contract() {
        assert_eq!(MAX_COMMAND_TYPE, 58);
        assert_eq!(CommandType::from_u8(57), Some(CommandType::SetGravity));
        assert_eq!(CommandType::SetGravity.payload_size(), 8);
        assert_eq!(CommandType::SetGravity.message_size(), 13);
    }
```

2. In `crates/hyperion-core/src/engine.rs` (`mod tests`, attivo anche senza `physics-2d`), aggiungere:

```rust
    /// Runs without `physics-2d` too: the core build must recognise
    /// `SetGravity` (57) in `from_u8` and handle it as a no-op rather than
    /// aborting the rest of the command batch as an unknown opcode.
    #[test]
    fn set_gravity_before_spawn_keeps_the_batch_intact_in_every_build() {
        let mut bytes = Vec::new();
        // SetGravity (57) on entity 0, payload (0.0, -20.0)
        bytes.push(CommandType::SetGravity as u8);
        bytes.extend_from_slice(&0u32.to_le_bytes());
        bytes.extend_from_slice(&0.0f32.to_le_bytes());
        bytes.extend_from_slice(&(-20.0f32).to_le_bytes());
        // SpawnEntity (1) on entity 1, 2D flag 1
        bytes.push(CommandType::SpawnEntity as u8);
        bytes.extend_from_slice(&1u32.to_le_bytes());
        bytes.push(1);

        let parsed = crate::ring_buffer::parse_commands_checked(&bytes);
        assert_eq!(parsed.dropped_bytes, 0, "SetGravity must frame cleanly");
        assert_eq!(parsed.commands.len(), 2);

        let mut engine = Engine::new();
        engine.process_commands(&parsed.commands);
        assert!(engine.entity_map.get(1).is_some(), "SpawnEntity after SetGravity must execute");
        assert!(engine.entity_map.get(0).is_none(), "SetGravity is engine-level and must not touch entity 0");
    }
```

3. In `crates/hyperion-core/tests/verify_physics.rs` aggiungere `p45`–`p49` (tutti con mondi espliciti `world_of(...)`, regola P2):

```rust
#[test]
fn p45_set_gravity_updates_gravity_and_wakes_sleeping_dynamic_bodies() {
    let mut e = world_of(0.0, 0.0, 1.0);
    e.process_commands(&[spawn2d(0), body(0, 0), collider(0, 0, 0.5, 0.0)]);
    for _ in 0..300 {
        e.update(FIXED_DT);
    }
    let h = e.world.get::<&PhysicsBodyHandle>(e.entity_map.get(0).unwrap()).unwrap().0;
    assert!(e.physics.rigid_body_set[h].is_sleeping(), "premise: weightless dynamic body sleeps after rest");

    // Same bit pattern leaves the body asleep.
    e.process_commands(&[f2(CommandType::SetGravity, 0, 0.0, 0.0)]);
    assert!(e.physics.rigid_body_set[h].is_sleeping(), "identical gravity bits must not wake sleeping bodies");

    // Changing gravity bits wakes the dynamic body and pulls it in the new direction.
    e.process_commands(&[f2(CommandType::SetGravity, 0, 0.0, 9.81)]);
    assert_eq!((e.physics.gravity.x, e.physics.gravity.y), (0.0, 9.81));
    assert!(!e.physics.rigid_body_set[h].is_sleeping(), "changed gravity must wake dynamic bodies");
    for _ in 0..10 {
        e.update(FIXED_DT);
    }
    assert!(pos_of(&e, 0).1 > 0.1, "woken body must move under new +y gravity, y={}", pos_of(&e, 0).1);
}

#[test]
fn p46_set_gravity_rederives_derived_character_up_but_keeps_explicit_up() {
    let mut e = world_of(0.0, -9.81, 1.0);
    e.process_commands(&[
        spawn2d(1), body(1, 2), collider(1, 0, 0.5, 0.0),
        cmd(CommandType::CreateCharacterController, 1, [0u8; 16]),
        spawn2d(2), body(2, 2), collider(2, 0, 0.5, 0.0),
        cmd(CommandType::CreateCharacterController, 2, [0u8; 16]),
        f2(CommandType::SetCharacterUp, 2, 1.0, 0.0),
    ]);
    e.update(FIXED_DT);

    e.process_commands(&[f2(CommandType::SetGravity, 0, 0.0, 10.0)]);
    let up1 = e.physics.character_map[&1].controller.up;
    let up2 = e.physics.character_map[&2].controller.up;
    assert_eq!((up1.x, up1.y), (0.0, -1.0), "derived controller up flips opposite +y gravity");
    assert_eq!((up2.x, up2.y), (1.0, 0.0), "explicit SetCharacterUp survives SetGravity");

    // Zero gravity falls back to +Y for derived controllers only.
    e.process_commands(&[f2(CommandType::SetGravity, 0, 0.0, 0.0)]);
    let up1_zero = e.physics.character_map[&1].controller.up;
    let up2_zero = e.physics.character_map[&2].controller.up;
    assert_eq!((up1_zero.x, up1_zero.y), (0.0, 1.0), "zero gravity falls back to +Y");
    assert_eq!((up2_zero.x, up2_zero.y), (1.0, 0.0), "explicit up still preserved at zero gravity");
    assert_eq!(e.physics_base(), config(0.0, -9.81, 1.0), "SetGravity never overwrites physics_base");
}

#[test]
fn p47_non_finite_set_gravity_is_rejected_and_counted() {
    let mut e = world_of(1.0, -9.81, 2.0);
    let before = e.rejected_command_count();
    e.process_commands(&[
        f2(CommandType::SetGravity, 0, f32::NAN, -9.81),
        f2(CommandType::SetGravity, 0, 0.0, f32::INFINITY),
        f2(CommandType::SetGravity, 0, f32::NEG_INFINITY, 0.0),
    ]);
    assert_eq!(live(&e), (1.0, -9.81, 2.0), "non-finite SetGravity leaves gravity untouched");
    assert_eq!(e.rejected_command_count(), before + 3, "each invalid SetGravity is counted");
}

#[cfg(feature = "dev-tools")]
#[test]
fn p48_state_hash_covers_gravity_length_unit_and_character_up() {
    let a = world_of(0.0, -9.81, 1.0);
    let b_grav = world_of(0.0, -20.0, 1.0);
    let c_unit = world_of(0.0, -9.81, 2.0);
    assert_ne!(a.state_hash(), b_grav.state_hash(), "state_hash must observe gravity");
    assert_ne!(a.state_hash(), c_unit.state_hash(), "state_hash must observe length_unit");

    let mut d1 = world_of(0.0, -9.81, 1.0);
    d1.process_commands(&[
        spawn2d(1), body(1, 2), collider(1, 0, 0.5, 0.0),
        cmd(CommandType::CreateCharacterController, 1, [0u8; 16]),
    ]);
    let mut d2 = world_of(0.0, -9.81, 1.0);
    d2.process_commands(&[
        spawn2d(1), body(1, 2), collider(1, 0, 0.5, 0.0),
        cmd(CommandType::CreateCharacterController, 1, [0u8; 16]),
        f2(CommandType::SetCharacterUp, 1, 1.0, 0.0),
    ]);
    assert_ne!(d1.state_hash(), d2.state_hash(), "state_hash must observe controller up");
}

#[cfg(feature = "dev-tools")]
#[test]
fn p49_snapshot_restore_rederives_character_up_from_restored_gravity() {
    let mut src = world_of(0.0, 980.0, 100.0);
    src.process_commands(&[
        spawn2d(1), body(1, 2), collider(1, 0, 5.0, 0.0),
        cmd(CommandType::CreateCharacterController, 1, [0u8; 16]),
    ]);
    src.update(FIXED_DT);
    let snapshot = src.snapshot_create();

    let mut dst = world_of(0.0, -9.81, 1.0);
    assert!(dst.snapshot_restore(&snapshot));
    let up = dst.physics.character_map[&1].controller.up;
    assert_eq!((up.x, up.y), (0.0, -1.0), "restore must derive controller up from restored gravity");
}
```

4. Nei test TypeScript:
- `ts/src/ring-buffer.test.ts`: spostare `LAST_COMMAND_TYPE` a `CommandType.SetGravity` e aggiungere `describe('step 8b SetGravity command type', ...)` con `makeBuffer()` e `writeCommand(CommandType.SetGravity, 0, new Float32Array([1.5, -20]))`.
- `ts/src/backpressure.test.ts`: aggiungere il test `setGravity writes SetGravity (57) on entity 0, survives entity 0 despawn purge, and coalesces last-wins`.
- `ts/src/physics-api.test.ts`: aggiungere il test `setGravity delegates (x, y) to the producer and is safe when detached`.

Eseguire il RED:

```sh
cargo test -p hyperion-core --all-features --no-fail-fast
npx --prefix ts vitest run --root ts src/ring-buffer.test.ts src/backpressure.test.ts src/physics-api.test.ts
```

Output RED osservati:
- Rust non compila (`error[E0599]: no variant, associated function, or constant named SetGravity found for enum ring_buffer::CommandType`).
- Vitest fallisce in tutti e 3 i file (`AssertionError: expected undefined to be 57` su `ring-buffer.test.ts`, e `setGravity` mancante su `BackpressuredProducer` / `PhysicsAPI`).

---

- [ ] **Step 2: Implementare `CommandType::SetGravity = 57` e braccio no-op core (`ring_buffer.rs`, `command_processor.rs`)**

1. In `crates/hyperion-core/src/ring_buffer.rs`:
   - Aggiungere `SetGravity = 57, // 8B: gx(f32) + gy(f32)` in `CommandType` e aggiornare `pub const MAX_COMMAND_TYPE: u8 = 58;`.
   - Aggiungere `57 => Some(Self::SetGravity)` in `CommandType::from_u8` e `Self::SetGravity => 8` in `CommandType::payload_size`.

2. In `crates/hyperion-core/src/command_processor.rs`:
   - Aggiornare il doc comment di `note_rejected_id` e il commento degli opcode fisici (`// Physics commands (17-46, 48-49, 51-52, 57)`).
   - Aggiungere `| CommandType::SetGravity` nel braccio no-op fisico di `process_single_command` (insieme a `DestroyCharacterController` / `SetCharacterUp` — **non** nel braccio di `SetAmbientLight | SetLightingBackend`, così il pin testuale di Task 8 legge un solo blocco).

---

- [ ] **Step 3: Implementare `up_explicit`, intercettazione `SetGravity`, `state_hash` e `restore_physics` (`physics.rs`, `physics_commands.rs`, `engine.rs`)**

1. In `crates/hyperion-core/src/physics.rs`:
   - Aggiungere `pub up_explicit: bool` a `CharacterEntry`.
   - In `snapshot::restore_physics`, calcolare `let default_up = physics.default_character_up();` prima del ciclo dei character controller, impostare `up: default_up` nel `KinematicCharacterController` e `up_explicit: false` su `CharacterEntry` (documentando che in HSNP v3 gli override espliciti `SetCharacterUp` si ricalcolano dalla gravità ripristinata fino a HSNP v4).

2. In `crates/hyperion-core/src/physics_commands.rs`:
   - Su `CreateCharacterController`: inizializzare `up_explicit: false` e reimpostare `entry.up_explicit = false` insieme a `entry.controller.up = up`.
   - Su `SetCharacterUp` (dopo la validazione finita > ε): impostare `entry.up_explicit = true`.

3. In `crates/hyperion-core/src/engine.rs`:
   - In `Engine::process_commands`, subito dopo il loop engine-level dell'illuminazione, aggiungere sotto `#[cfg(feature = "physics-2d")]`:

```rust
        #[cfg(feature = "physics-2d")]
        for cmd in commands {
            if cmd.cmd_type == CommandType::SetGravity {
                let gx = f32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
                let gy = f32::from_le_bytes(cmd.payload[4..8].try_into().unwrap());
                if !(gx.is_finite() && gy.is_finite()) {
                    self.entity_map.note_rejected_id();
                    continue;
                }
                let changed = self.physics.gravity.x.to_bits() != gx.to_bits()
                    || self.physics.gravity.y.to_bits() != gy.to_bits();
                if changed {
                    self.physics.gravity = rapier2d::math::Vector::new(gx, gy);
                    let dynamic_handles: Vec<_> = self
                        .physics
                        .rigid_body_set
                        .iter()
                        .filter_map(|(h, b)| b.is_dynamic().then_some(h))
                        .collect();
                    for handle in dynamic_handles {
                        self.physics.island_manager.wake_up(
                            &mut self.physics.rigid_body_set,
                            handle,
                            true,
                        );
                    }
                    let new_up = self.physics.default_character_up();
                    for entry in self.physics.character_map.values_mut() {
                        if !entry.up_explicit {
                            entry.controller.up = new_up;
                        }
                    }
                }
            }
        }
```

> **Nota Rapier 0.34:** usare `island_manager.wake_up(&mut self.physics.rigid_body_set, handle, true)` su handle raccolti con `.iter()` invece di `rigid_body_set.iter_mut()`, che svuota `modified_bodies` e rischia di interferire con il dirty-tracking di Rapier.

   - In `Engine::state_hash` (`#[cfg(feature = "physics-2d")]`): aggiungere `h.f32(self.physics.gravity.x)`, `h.f32(self.physics.gravity.y)`, `h.f32(self.physics.integration_parameters.length_unit)` in testa alla sezione fisica e `h.f32(entry.controller.up.x)`, `h.f32(entry.controller.up.y)` nel loop ordinato `cc_ids`.

---

- [ ] **Step 4: Implementare `SetGravity` sul lato TypeScript (`ts/src/ring-buffer.ts`, `ts/src/backpressure.ts`, `ts/src/physics-api.ts`)**

1. `ts/src/ring-buffer.ts`: aggiungere `SetGravity = 57` in `CommandType` e `[CommandType.SetGravity]: 8` in `PAYLOAD_SIZES`.
2. `ts/src/backpressure.ts`:
   - Aggiornare `const MAX_COMMAND_TYPE = 58;`
   - Aggiungere `CommandType.SetGravity` a `ENGINE_LEVEL_COMMANDS` (resta coalescibile last-wins, non in `isNonCoalescable`).
   - Aggiungere `setGravity(gx: number, gy: number): boolean` su `BackpressuredProducer` con `entityId = 0` e `new Float32Array([gx, gy])`.
3. `ts/src/physics-api.ts`: aggiungere `setGravity(gx: number, gy: number): void { this._producer?.setGravity(gx, gy); }`.

---

- [ ] **Step 5: Verifica GREEN completa, allineamento protocollo e mutazione M1–M5**

```sh
cargo test -p hyperion-core --tests --no-fail-fast                   # 225+9+0+19+8+0+1+8+0 = 270 passed (225 lib / 270 total)
cargo test -p hyperion-core --tests --features physics-2d --no-fail-fast  # 306+9+0+19+8+61+10+8+0 = 421 passed (306 lib / 421 total)
cargo test -p hyperion-core --tests --features dev-tools --no-fail-fast   # 256+9+0+19+8+0+1+8+5 = 306 passed (256 lib / 306 total)
cargo test -p hyperion-core --tests --all-features --no-fail-fast   # 352+9+4+19+8+67+10+8+5 = 482 passed (352 lib / 482 total)
cargo clippy -p hyperion-core --all-features --all-targets -- -D warnings
cargo check -p hyperion-core --target wasm32-unknown-unknown
cargo check -p hyperion-core --target wasm32-unknown-unknown --features physics-2d
cargo check -p hyperion-core --target wasm32-unknown-unknown --all-features
./ts/node_modules/.bin/tsc --noEmit -p ts
npx --prefix ts vitest run --root ts --no-cache                     # 116 file, 2260 passed | 7 skipped (2267)
```

Verifica di deriva di protocollo: 58 varianti `0..57`, `MAX_COMMAND_TYPE = 58` su entrambi i lati.

Mutazione controllata M1–M5 (`evidence/t5-mutants.sh` -> `5/5 killed`):

| ID | Mutazione iniettata | Comando di verifica | Test che uccidono il mutante |
|---|---|---|---|
| **M1** | `SetGravity` non risveglia i corpi dinamici | `cargo test -p hyperion-core --features physics-2d --test verify_physics` | `p45_set_gravity_updates_gravity_and_wakes_sleeping_dynamic_bodies` |
| **M2** | `SetGravity` ricalcola anche i controller con `up_explicit == true` | `cargo test -p hyperion-core --features physics-2d --test verify_physics` | `p46_set_gravity_rederives_derived_character_up_but_keeps_explicit_up` |
| **M3** | `CommandType::from_u8` omette il braccio `57` | `cargo test -p hyperion-core --lib` | `set_gravity_before_spawn_keeps_the_batch_intact_in_every_build`, `max_command_type_matches_last_discriminant`, `every_declared_command_type_is_decodable_and_fits_the_wire`, `set_gravity_protocol_entry_matches_wire_contract` |
| **M4** | `Engine::state_hash` omette `length_unit` | `cargo test -p hyperion-core --all-features --test verify_physics` | `p48_state_hash_covers_gravity_length_unit_and_character_up` |
| **M5** | TS `ENGINE_LEVEL_COMMANDS` omette `CommandType.SetGravity` | `npx --prefix ts vitest run --root ts --no-cache src/backpressure.test.ts` | `setGravity writes SetGravity (57) on entity 0, survives entity 0 despawn purge, and coalesces last-wins` |

---

- [ ] **Step 6: Commit atomico dei 12 file**

```sh
git add \
  crates/hyperion-core/src/command_processor.rs \
  crates/hyperion-core/src/engine.rs \
  crates/hyperion-core/src/physics.rs \
  crates/hyperion-core/src/physics_commands.rs \
  crates/hyperion-core/src/ring_buffer.rs \
  crates/hyperion-core/tests/verify_physics.rs \
  ts/src/backpressure.ts \
  ts/src/backpressure.test.ts \
  ts/src/physics-api.ts \
  ts/src/physics-api.test.ts \
  ts/src/ring-buffer.ts \
  ts/src/ring-buffer.test.ts
git commit -m "feat(8b): comando SetGravity (57), up esplicito dei controller, copertura state_hash e API TS"
```
