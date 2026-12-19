# Piano Esecutivo — Milestone `C6`: Fisica 2D 2.0 (Rapier2D Completo, Performance & `physics-lite`)

- **Branch:** `feat/c6-physics-2-lite` (da `master @ 24c18ab`)
- **Roadmap:** [`docs/plans/2026-12-15-competitive-readiness-roadmap.md`](2026-12-15-competitive-readiness-roadmap.md)
- **Data:** 2026-12-19
- **Prerequisiti completati:** `C0`, `C1`, `C2`, `C3`, `C4`, `C5`
- **Vincoli invariati:** zero import WASM host, compatibilità record (`12 B` collision, `20 B` contact force, `8 B` character state), opcode plugin `64..=127`, core WASM `< 200 KB` gzip, `physics-2d` WASM `< 400 KiB` gzip, `physics-lite` WASM `< 95 KiB` gzip (delta `< 40 KiB` gzip su core).

---

### `C6.1` — Performance Rust & Zero-Alloc Architecture
- [x] Eliminare `O(D×J)` su despawn (`entity_joints` / `entity_pending_joints`) e fast-exit se `!is_physics_controlled` senza pending.
- [x] Eliminare `O(N²)` su staging (`pending_teleport_idx`, `pending_move_idx`, `pending_joint_idx`).
- [x] Hot path densi/awake-only (`body_to_entity`, `kinematic_bodies` in Pass 3, `island_manager.active_bodies()` in `physics_sync_post`).
- [x] `DirectEventCollector` zero-alloc al posto di `std::sync::mpsc` / `ChannelEventCollector` e scratch riutilizzabile in `refill_character_states`.
- [x] Coerenza query su 0-tick frame (`ensure_physics_queries_fresh`) e test/benchmark 10k corpi.
- [x] `scripts/preflight.sh` 10/10 PASS e commit `perf(c6): fisica Rust zero-alloc, fast-path awake/kinematic, O(1) despawn/staging e query 0-tick`.

### `C6.2` — Feature Rapier2D 2.0 Complete & API TypeScript
- [x] Supporto payload variabili v2 (`for_each_v2_record_with_extra`, `writeCommandVariable`) e comandi `134..=148` + nuovi export WASM in `protocol/protocol.json`.
- [x] Corpi 2.0: `KinematicVelocityBased`, `SetLinearVelocity`, `SetAngularVelocity`, `SetLockedAxes`, `ApplyForceAtPoint`, `ApplyImpulseAtPoint`, `SetAdditionalMassProperties`, `SetBodyFlags` (`dominance_group`, `can_sleep`, `sleep`, `wake_up`, `enabled`, `set_body_type`), `IntegrationParameters`.
- [x] Multi-collider per entità con offset locale, collider statici standalone, forme `Circle`/`Box`/`CapsuleY`/`CapsuleX`/`Segment`/`RoundCuboid`/`HalfSpace`/`ConvexPolygon`/`RoundConvexPolygon`/`Polyline`/`TriMesh`/`HeightField`/`Compound`.
- [x] `HyperionPhysicsHooks` (one-way platforms & conveyor belts), combine rules, `contact_skin`, `contact_force_event_threshold`, `collision_groups` 32-bit, `solver_groups` 32-bit.
- [x] Eventi contatto dettagliati (`36 B` + tick delimiter), query estese (`raycastAll`, `castShape`, `projectPoint`, `queryPoint`, `distance`, `overlapShape`, `solid`, filtri body-type).
- [x] Joint 2.0 (`DistanceJoint`, `PinSlotJoint`, `contactsEnabled`, servo motor, `MotorModel`, local frame angle, breakable joints) & Character Controller 2.0 (`offset`, `normal_nudge_factor`, impulsi dinamici, piattaforme mobili, dettagli collisione).
- [x] Snapshot warm-start retrocompatibile (`entity_colliders`/`user_data`), parità API TS Mode A/B/C. *(Nota `enhanced-determinism`: `parry2d 0.29` emette `compile_error!` se combinato con `simd-stable`; mantenuto `simd-stable` per preservare accelerazione SIMD128 e compatibilità `--all-features`, con determinismo cross-run garantito da `BTreeMap` + `verify_determinism.rs`.)*
- [x] `scripts/preflight.sh` 10/10 PASS e commit `feat(c6): Rapier2D 2.0 completo (corpi, multi-collider/forme, PhysicsHooks, eventi dettagliati, query, joint e character 2.0)`.

### `C6.3` — Profilo `physics: 'lite'` (Rust/WASM + 3° asset)
- [x] `crates/hyperion-core/src/physics_lite.rs` (spatial hash, AABB/Circle/OBB/SAT, dynamic/fixed/kinematic, character sweep, trigger/collision, query estese, zero dipendenza `rapier2d`).
- [x] Wiring Cargo `physics-lite = []` compatibile con `--all-features`, 3° build `ts/wasm-physics/lite/hyperion_core.wasm`, `wasm-asset-physics-lite.ts`, `physics: false | 'lite' | '2d'`, subpath `./wasm-physics-lite`.
- [x] Gate `preflight.sh --full`, `check:wasm-size:physics-lite`, `check-wasm-exports.mjs`, `build-lib.mjs`, `smoke-package.mjs`, test `verify_physics_lite.rs`.
- [x] `scripts/preflight.sh --full` verde e commit `feat(c6): profilo physics-lite in Rust/WASM con spatial hash, AABB/Circle/OBB SAT e parita API`.

### `C6.4` — Test Integrazione & 4 Check GPU Live (`?physics`)
- [ ] `ts/src/c6-physics-2.test.ts` (end-to-end `'2d'` e `'lite'` su WASM reale).
- [ ] `ts/src/demo/c6-physics-checks.ts` (4 check `C6:` in `ts/src/demo/physics.ts`).
- [ ] `caffeinate -dimsu bash scripts/preflight.sh --full` verde e commit `test(c6): suite integrazione fisica 2.0/lite e 4 check GPU live`.

### `C6.5` — `/gpu-check` Apple Metal-3, Docs, Merge & Push
- [ ] `/gpu-check` su Apple Metal-3 per tutti e 6 gli URL (`?mode=B&bench`, `?mode=C&bench`, `?mode=A&bench`, `?mode=auto&bench`, `?physics&mode=B`, `?physics&mode=A`) + 4 check `C6:` verdi.
- [ ] Report `docs/plans/assets/2026-12-19-c6-physics-2-lite/README.md`, aggiornamento `CLAUDE.md`, `MEMORY.md`, roadmap e questo piano.
- [ ] `scripts/preflight.sh` finale verde, commit docs, merge `--no-ff` su `master` e push su `origin/master`.
