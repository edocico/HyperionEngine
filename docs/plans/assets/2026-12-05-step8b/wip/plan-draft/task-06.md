### Task 6: Tabella ordinata dei character controller, filtri delle query (`flags`/`groups`/`exclude`) e test di contratto Rust

**Files:**
- Modify: `crates/hyperion-core/src/physics.rs` (`QUERY_EXCLUDE_SENSORS`, `QUERY_USE_GROUPS`, `QUERY_USE_EXCLUDE`, `build_query_filter`, `HyperionPhysicsWorld.frame_character_states`, `refill_character_states`, `raycast_filtered`, `overlap_aabb_filtered`, `overlap_circle_filtered`, documentazione del raggio solido)
- Modify: `crates/hyperion-core/src/engine.rs` (`refill_character_states()` a fine `Engine::update`, `resolve_query_filter`, `physics_raycast`, `physics_overlap_aabb`, `physics_overlap_circle`, `physics_overlap_results`, `character_states`)
- Modify: `crates/hyperion-core/src/lib.rs` (trailing filter args su `engine_physics_raycast` 8 arg, `engine_physics_overlap_aabb` 7 arg, `engine_physics_overlap_circle` 6 arg; nuovi export `engine_character_states_count` e `engine_character_states_ptr`; unit test su sentinelle 255 e tabella vuota)
- Modify: `crates/hyperion-core/tests/verify_physics.rs` (`collision_groups`, `p50`–`p55`)
- Modify: `crates/hyperion-core/tests/verify_snapshot.rs` (`s5_overlapping_pairs_reannounce_after_snapshot_restore`)

**Interfaces:**
- Wire filter args (`flags: u32, groups: u32, exclude: u32`):
  - bit `0` (`QUERY_EXCLUDE_SENSORS = 1`): chiama `.exclude_sensors()` su `QueryFilter`;
  - bit `1` (`QUERY_USE_GROUPS = 2`): applica `InteractionGroups::new(Group(groups & 0xFFFF), Group(groups >> 16), InteractionTestMode::And)` — stesso impaccamento `(filter << 16) | membership` di `SetCollisionGroups`;
  - bit `2` (`QUERY_USE_EXCLUDE = 4`): esclude il `RigidBodyHandle` di `exclude` (se presente e dotato di body).
- Arity delle funzioni WASM esportate (`ts/wasm-physics/hyperion_core.js`):
  - `engine_physics_raycast`: `5 -> 8` parametri;
  - `engine_physics_overlap_aabb`: `4 -> 7` parametri;
  - `engine_physics_overlap_circle`: `3 -> 6` parametri.
- Nuovi export bulk per i character controller:
  - `engine_character_states_count() -> u32`: numero di coppie `[entity_id, bits]` (`frame_character_states.len() / 2`);
  - `engine_character_states_ptr() -> *const u32`: puntatore a `[entity_id, grounded | (is_sliding_down_slope << 1), ...]` ordinati per `entity_id` e rigenerati alla fine di ogni `engine_update()`.

---

- [ ] **Step 1: Scrivere i test RED di contratto, filtri e tabella character (`verify_physics.rs`, `verify_snapshot.rs`, `lib.rs`)**

1. In `crates/hyperion-core/tests/verify_physics.rs` aggiungere:
   - `p50_character_states_table_is_sorted_and_tracks_lifecycle`: controller creati su `9, 2, 5` + body puro `10` -> `character_states() == [2, 0, 5, 0, 9, 0]`; dopo `DestroyCharacterController(5)` e `DespawnEntity(9)` + `update(0.0)` (zero tick) la tabella si riduce a `[2, 0]` e `10` resta assente.
   - `p51_character_states_table_encodes_grounded_and_sliding_bits`: nel mondo `(0.0, -9.81, 1.0)`, controller `2` poggiato sul pavimento e spostato orizzontalmente `(0.2, 0.0)` produce `1` (`grounded`, `bit 0`); controller `4` in aria a `x = 100.0` (lontano dal pavimento `[-10, 10]`) spinto diagonalmente `(1.0, -1.0)` contro un muro verticale a `x = 101.5` produce `2` (`is_sliding_down_slope`, `bit 1`).
   - `p52_query_filters_sensors_groups_and_exclude`: prova `flags = 0` (`QueryFilter::default()` colpisce il sensore), `QUERY_EXCLUDE_SENSORS` (salta il sensore su raycast/aabb/circle), `QUERY_USE_GROUPS` asimmetrico (`membership 0x0001 / filter 0x0002` colpito da `0x0001_0002` e mancato da `0x0002_0001`), e `QUERY_USE_EXCLUDE` con origine del raggio dentro il collider `3` (raggio solido: colpisce `3` con `flags = 0`, salta `3` e colpisce `2` con `exclude = 3`; non va in panic su un id inesistente `9999`).
   - `p53_sensor_teleport_cycles_emit_exact_counts`: `K = 4` cicli di teletrasporto dentro/fuori un sensore fisso producono esattamente `4` `Started` (`removed = 0`) e `4` `Stopped` (`removed = 0`), zero extra.
   - `p54_started_precedes_stopped_in_one_multi_tick_update`: corpo dinamico accelerato con impulso attraversa un sensore sottile in un solo `update(FIXED_DT * 6.0)` -> `frame_collision_events` contiene `[Started, Stopped]` in ordine stretto.
   - `p55_queries_are_blind_until_first_fixed_step_after_creation`: `process_commands` + `update(0.0)` lascia cieche `physics_raycast`, `physics_overlap_aabb` e `physics_overlap_circle`; dopo `update(FIXED_DT)` tutte e tre trovano l'entità.
2. In `crates/hyperion-core/tests/verify_snapshot.rs` (sotto `#[cfg(feature = "physics-2d")]`, insieme al `#![cfg(feature = "dev-tools")]` di modulo):
   - `s5_overlapping_pairs_reannounce_after_snapshot_restore`: coppia sovrapposta silenziosa al frame 2 prima dello snapshot ri-emette `Started (is_sensor=1, removed=0)` al primo `update(FIXED_DT)` dopo `snapshot_restore` perché la narrow-phase è ricostruita da zero.
3. In `crates/hyperion-core/src/lib.rs` (`#[cfg(all(test, feature = "physics-2d"))] mod tests`):
   - `missing_controller_returns_255_and_states_table_starts_empty`: verifica `engine_character_grounded(999) == 255`, `engine_character_sliding(999) == 255` e `engine_character_states_count() == 0`.

Eseguire il RED con `cargo test -p hyperion-core --all-features --no-fail-fast`:

```
error[E0425]: cannot find function `engine_character_states_count` in this scope
error[E0425]: cannot find function `engine_character_states_ptr` in this scope
error: could not compile `hyperion-core` (lib test) due to 2 previous errors
```

---

- [ ] **Step 2: Implementare `build_query_filter`, query filtrate, `frame_character_states` ed export WASM (`physics.rs`, `engine.rs`, `lib.rs`)**

1. In `crates/hyperion-core/src/physics.rs`:
   - Definire `QUERY_EXCLUDE_SENSORS`, `QUERY_USE_GROUPS`, `QUERY_USE_EXCLUDE` e `build_query_filter(flags, groups, exclude_body)`.
   - Aggiungere `pub frame_character_states: Vec<u32>` su `HyperionPhysicsWorld` e `pub fn refill_character_states(&mut self)`:

```rust
        pub fn refill_character_states(&mut self) {
            self.frame_character_states.clear();
            let mut ids: Vec<u32> = self.character_map.keys().copied().collect();
            ids.sort_unstable();
            self.frame_character_states.reserve(ids.len() * 2);
            for ext_id in ids {
                let s = &self.character_map[&ext_id].state;
                let bits = u32::from(s.grounded) | (u32::from(s.is_sliding_down_slope) << 1);
                self.frame_character_states.push(ext_id);
                self.frame_character_states.push(bits);
            }
        }
```

   - Introdurre `raycast_filtered`, `overlap_aabb_filtered`, `overlap_circle_filtered`, mantenendo `raycast`/`overlap_aabb`/`overlap_circle` con `QueryFilter::default()`. Documentare su `raycast_filtered` che il raggio resta solido (`solid = true`).

2. In `crates/hyperion-core/src/engine.rs`:
   - Chiamare `self.physics.refill_character_states()` a fine `Engine::update` sotto `#[cfg(feature = "physics-2d")]` (copre anche `update(0.0)` dopo rimozioni).
   - Esporre `resolve_query_filter`, `physics_raycast`, `physics_overlap_aabb`, `physics_overlap_circle`, `physics_overlap_results` e `character_states`.

3. In `crates/hyperion-core/src/lib.rs`:
   - Estendere `engine_physics_raycast` (8 arg), `engine_physics_overlap_aabb` (7 arg) e `engine_physics_overlap_circle` (6 arg).
   - Aggiungere `engine_character_states_count` e `engine_character_states_ptr` mantenendo intatti `engine_character_grounded` ed `engine_character_sliding`.

---

- [ ] **Step 3: Ricompilare entrambe le WASM, verificare la matrice completa e misurare gli export (`ts/wasm-physics/hyperion_core.js`)**

```sh
cargo test -p hyperion-core --tests --no-fail-fast                   # 225+9+0+19+8+0+1+8+0 = 270 passed (225 lib / 270 total)
cargo test -p hyperion-core --tests --features physics-2d --no-fail-fast  # 307+9+0+19+8+67+10+8+0 = 428 passed (307 lib / 428 total)
cargo test -p hyperion-core --tests --features dev-tools --no-fail-fast   # 256+9+0+19+8+0+1+8+5 = 306 passed (256 lib / 306 total)
cargo test -p hyperion-core --tests --all-features --no-fail-fast   # 353+9+4+19+8+73+10+8+6 = 490 passed (353 lib / 490 total)
cargo clippy -p hyperion-core --all-features --all-targets -- -D warnings
cargo check -p hyperion-core --target wasm32-unknown-unknown
cargo check -p hyperion-core --target wasm32-unknown-unknown --features physics-2d
cargo check -p hyperion-core --target wasm32-unknown-unknown --all-features
npm --prefix ts run build:wasm
npm --prefix ts run build:wasm:physics
./ts/node_modules/.bin/tsc --noEmit -p ts
npx --prefix ts vitest run --root ts --no-cache                     # 116 file, 2260 passed | 7 skipped (2267)
```

Misure osservate su `ts/wasm-physics/hyperion_core.js`:
- Export JS totali: `61` funzioni WASM esportate (escluse `default` e `initSync`, `63` incluse; oltre alle `engine_*`, l'unica funzione non-`engine_*` è `add`).
- Arity esatta (`fn.length` verificato sia sul wrapper JS sia su `InitOutput` reale caricato da `hyperion_core_bg.wasm`) dei 12 export fisici P4:
  - `engine_physics_configure`: `3`
  - `engine_physics_raycast`: `8`
  - `engine_physics_overlap_aabb`: `7`
  - `engine_physics_overlap_circle`: `6`
  - `engine_character_states_count`: `0`
  - `engine_character_states_ptr`: `0`
  - `engine_collision_events_count`, `engine_collision_events_ptr`, `engine_contact_force_events_count`, `engine_contact_force_events_ptr`, `engine_physics_raycast_result_ptr`, `engine_physics_overlap_results_ptr`: tutte `0`.

---

- [ ] **Step 4: Mutazione controllata M1–M5 (`evidence/t6-mutants.sh` -> `5/5 killed`)**

| ID | Mutazione iniettata | Comando di verifica | Test che uccidono il mutante |
|---|---|---|---|
| **M1** | `refill_character_states` ordina decrescente (`b.cmp(a)`) | `cargo test -p hyperion-core --features physics-2d --test verify_physics` | `p50_character_states_table_is_sorted_and_tracks_lifecycle`, `p51_character_states_table_encodes_grounded_and_sliding_bits` |
| **M2** | `QUERY_USE_GROUPS` scambia le due metà (`& 0xFFFF` <-> `>> 16`) | `cargo test -p hyperion-core --features physics-2d --test verify_physics` | `p52_query_filters_sensors_groups_and_exclude` |
| **M3** | `build_query_filter` ignora `QUERY_USE_EXCLUDE` | `cargo test -p hyperion-core --features physics-2d --test verify_physics` | `p52_query_filters_sensors_groups_and_exclude` |
| **M4** | `build_query_filter` ignora `QUERY_EXCLUDE_SENSORS` | `cargo test -p hyperion-core --features physics-2d --test verify_physics` | `p52_query_filters_sensors_groups_and_exclude` |
| **M5** | `Engine::update` omette `self.physics.refill_character_states()` | `cargo test -p hyperion-core --features physics-2d --test verify_physics` | `p50_character_states_table_is_sorted_and_tracks_lifecycle`, `p51_character_states_table_encodes_grounded_and_sliding_bits` |

---

- [ ] **Step 5: Commit atomico dei 5 file**

```sh
git add \
  crates/hyperion-core/src/engine.rs \
  crates/hyperion-core/src/lib.rs \
  crates/hyperion-core/src/physics.rs \
  crates/hyperion-core/tests/verify_physics.rs \
  crates/hyperion-core/tests/verify_snapshot.rs
git commit -m "feat(8b): tabella ordinata character states, filtri query e test di contratto Rust"
```
