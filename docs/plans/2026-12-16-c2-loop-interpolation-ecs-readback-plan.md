# C2 — Loop, Interpolazione >60 Hz, ECS Readback & Lifecycle di Produzione: Piano di Implementazione

**Goal:** Completare l'Ondata 1 portando Hyperion Engine a standard di produzione per loop ad alta frequenza (>60 Hz con interpolazione fluida), timing configurabile (`timeScale`, `fixedTimestep`/variable-dt, `step`/`stepTicks`, `stop`, rendering `on-demand`), lifecycle/snapshot/hash completi anche in build di produzione con `EntityMap` paginata per ID sparsi, gerarchia avanzata (`despawnRecursive`, `unparent({ keepWorldTransform })`, propagazione `visible`/`alpha`, `anchor`/`pivot`, matrice affine 2D con `skew`), ECS readback `O(1)` (`slotOf`, `getEntity`, getter su `EntityHandle`), default `'2d'` per `spawn()`/`PrefabTemplate` (Decisione `1`) e parità completa di `RawAPI`.

**Architecture:** 6 sotto-batch sequenziali (`C2.1`–`C2.6`) eseguiti con ciclo rigoroso TDD (`RED -> GREEN -> argomento di mutazione -> verifica -> commit`) sul branch `feat/c2-loop-interpolation-ecs-readback`. Tutti gli opcodes ed export WASM passano dallo schema SSOT [`protocol/protocol.json`](../../protocol/protocol.json) + `scripts/gen-protocol.mjs`.

**Tech Stack:** Rust (`crates/hyperion-core`, edition 2024, `glam` 0.33, `rapier2d` 0.34), TypeScript strict ES2022, WGSL (`naga` + WebGPU Apple Metal), Node 24, Vitest 4.

**Spec:** [`docs/plans/2026-12-15-competitive-readiness-roadmap.md`](2026-12-15-competitive-readiness-roadmap.md) (Milestone `C2`, Decisione `1`, Decisione `2`, Decisione `5A`).

---

## Deviazioni Approvate da `hyperion-masterplan.md` & Sotto-Decisioni Tecniche

1. **Decisione `5A` (approvata):** nessun fallback WebGL 2 (engine WebGPU-Only / `WebGpuUnavailableError` / `{ headless: true }`).
2. **Decisione `2` (approvata in `C1`):** Protocollo Binario v2 (framing 8 B allineato a 4 B, ring 2 MB, `BATCH_CONT`, plugin `64..=127`, `CommandTape v2`).
3. **Decisione `1` (approvata per `C2`):** default di `engine.spawn()`, `engine.raw.spawn()` e `PrefabTemplate` spostato da `'3d'` a `'2d'`, con `{ mode: '3d' }` esplicito per entità 3D. Aggiornamento esplicito della Decisione `D4` del round `2026-09-27`.
4. **Sotto-decisioni progettuali `C2`:**
   - **Opzioni opcode estesi (SSOT):** preservato intatto il range plugin `64..=127`; i nuovi comandi core usano `63` (`SetAnchor`) e la fascia contigua `128..131` (`SetSkew`, `SetAlpha`, `DespawnRecursive`, `UnparentKeepWorld`), emettendo `CORE_COMMAND_IDS` in TypeScript per `purgeEntity`.
   - **Sentinel `DEV_TOOLS_EXPORT`:** spostando `engine_reset`, `engine_snapshot_*` ed `engine_state_hash` in build core/produzione, il marker `dev-tools` passa a `engine_debug_entity_count` (che resta `#[cfg(feature = "dev-tools")]`).
   - **`EntityMap` sparse (`C2.2`):** tabella paginata a 2 livelli (`1024 × 1024` pagine da `u32`, ~8 KB/pagina allocata) al posto di `Vec` piatto fino a 8 MB su ID sparsi alti, mantenendo `live_ids` denso `O(live_entities)`.
   - **Packing `alpha` gerarchica su GPU (`C2.3`):** i bit `16..31` di `renderMeta[word0]` codificano `inv_alpha` (`u16`, default `0` = alpha `1.0`), lasciando i bit `0..15` a `mesh_handle` senza allargare i buffer SoA GPU; `entityAlpha()` in `prelude.wgsl` moltiplica l'alpha di tutti e 6 i primitivi senza toccare `@group(2)` (`lightBuffer`).
   - **Readback ibrido su `EntityHandle` (`C2.4`):** getter dedicati `get*()` + getter puri (`slot`, `worldMatrix`, `children`, `parentId`) + overload 0-arg sugli accessor fluent, con lettura sincrona shadow prima del tick e lettura live da `latestRenderState.transforms` / `renderMeta` dopo i tick simulati (velocità/fisica/gerarchia).

---

## Checklist Esecutiva `C2.1` — Loop, Interpolazione >60 Hz, Timing & On-Demand Render

- [x] **RED:** test Rust per `prev_pos`/`prev_rot`/`prev_scale`, interpolazione sub-step (`alpha = 0.5`), shortest-arc 2D across `-π/+π`, snap su `teleport`/`SetPosition` e variable-dt (`fixed_dt = 0`); test TS per `GameLoop` `on-demand`, `stop()`/`running`/`paused`, `timeScale`, `fixedTimestep`, `maxDeltaTime`, `step(dt)`, `stepTicks(n)` e Mode A `renderMode` wiring.
- [x] **GREEN (Protocol, Rust & TS):** aggiungere 6 export (`engine_interpolation_alpha`, `engine_set_interpolation`, `engine_set_fixed_timestep`, `engine_set_max_sub_steps`, `engine_set_time_scale`, `engine_step_ticks`); implementare interpolazione sparsa O(movers) in `store.rs`/`systems.rs`/`physics.rs`/`engine/mod.rs`; aggiornare `types.ts`, `game-loop.ts`, `render-worker-protocol.ts` (`set-render-mode`, `request-render`), `render-worker-runtime.ts`, `worker-bridge.ts`, `engine-worker-runtime.ts`, `hyperion.ts`.
- [x] **Verify & Commit (`C2.1`):** rebuild WASM `core` + `physics`, `scripts/preflight.sh`, commit `feat(c2): interpolazione >60 Hz, timeScale, fixedTimestep/variable-dt, step/stop e rendering on-demand`.

---

## Checklist Esecutiva `C2.2` — `clear()`/`reset()`, Snapshot Produzione, `state_hash` Completo & `EntityMap` Paginata

- [x] **RED:** test Rust per `snapshot_create`/`snapshot_restore`/`reset`/`state_hash` senza `dev-tools`, hash completo di primitive/mesh/tex/params/lighting/timing, ed `EntityMap` paginata `1024×1024` (memory footprint basso su ID sparsi + `shrink_to_fit()`); test TS per `clear()`, `reset()`, `createSnapshot()`/`restoreSnapshot()` con remapping URL texture, e `EntityIdAllocator` `eager` reuse + `resyncLive()`.
- [x] **GREEN:** rimuovere `#[cfg(feature = "dev-tools")]` dai 7 export snapshot/reset/hash (`DEV_TOOLS_EXPORT = 'engine_debug_entity_count'`); paginare `entity_map.rs`; arricchire `state_hash.rs`; implementare `HyperionSnapshot` serializzabile + worker bridge/runtime wiring + `clear()`/`reset()`/`createSnapshot()`/`restoreSnapshot()` su `Hyperion`.
- [x] **Verify & Commit (`C2.2`):** rebuild WASM `core` + `physics`, check budget `< 200 KiB` / `< 400 KiB`, `scripts/preflight.sh`, commit `feat(c2): clear/reset e snapshot con asset URL in produzione, state_hash completo ed EntityMap paginata`.

---

## Checklist Esecutiva `C2.3` — Gerarchia Avanzata, `anchor`/`pivot`, `skew` 2D & HSNP v5

- [x] **RED:** test Rust per `SetAnchor` (63), `SetSkew` (128), `SetAlpha` (129), `DespawnRecursive` (130), `UnparentKeepWorld` (131), propagazione gerarchica `visible` e `alpha`, matrice affine 2D (`skew` + `pivot`), HSNP v5 (con lettura retrocompatibile v1..=v4); test WGSL/TS per `entityAlpha()` su tutti i 6 primitivi e quarantine completa su `despawnRecursive`.
- [x] **GREEN:** aggiornare `protocol/protocol.json`, `gen-protocol.mjs`, `store.rs`, `systems.rs`, `command_processor.rs`, `physics_commands.rs`, `engine/snapshot.rs`, `engine/state_hash.rs`, `prelude.wgsl` + 6 shader primitivi, `ring-buffer.ts`, `backpressure.ts`, `entity-handle.ts`, `hyperion.ts`.
- [x] **Verify & Commit (`C2.3`):** rebuild WASM `core` + `physics`, `scripts/preflight.sh`, commit `feat(c2): gerarchia visible/alpha, anchor/pivot, skew 2D, despawnRecursive, unparentKeepWorld e HSNP v5`.

---

## Checklist Esecutiva `C2.4` — ECS Readback (`slotOf` O(1), `engine.getEntity(id)`, State Getters su `EntityHandle`)

- [x] **RED:** test Rust per `engine_slot_of`; test TS per `engine.slotOf(id)` O(1), `views.slotOf(id)`, `engine.getEntity(id)` (anche post `restoreSnapshot`), `EntityHandle` `get*()` / getter puri / overload 0-arg su pos/rot/scale/depth/vel/visible/active/tint/alpha/anchor/pivot/skew/parent/children/worldMatrix.
- [x] **GREEN:** `engine_slot_of` in `protocol.json`/`lib.rs`; cache generazione su `Hyperion` & `SystemViews`; contesto readback & shadow sincrono/live su `EntityHandle`.
- [x] **Verify & Commit (`C2.4`):** rebuild WASM, `scripts/preflight.sh`, commit `feat(c2): ECS readback O(1) slotOf, engine.getEntity e getter stato su EntityHandle`.

---

## Checklist Esecutiva `C2.5` — Decisione 1 (`'2d'` Default) & `RawAPI` Parità Completa

- [x] **RED:** aggiornare/scrivere test che verificano il default `'2d'` (`engine.spawn()`, `engine.raw.spawn()`, `PrefabTemplate`), `{ mode: '3d' }` esplicito, e la parità completa di tutti i metodi su `RawAPI` con guard `live(id)`.
- [x] **GREEN:** cambiare default `spawnIs2D()` e `EntityHandle` a `'2d'`; aggiornare i 6 floor demo in `ts/src/demo/lighting*.ts` a `.depth(0.5)`; aggiungere tutti i metodi mancanti su `RawAPI` (`raw-api.ts`) + hook gerarchia/immediate in `Hyperion`.
- [x] **Verify & Commit (`C2.5`):** `scripts/preflight.sh`, commit `feat(c2): default spawn/prefab 2d (Decisione 1) e parita completa RawAPI`.

---

## Checklist Esecutiva `C2.6` — Test Integrazione C2, `preflight.sh --full`, `/gpu-check` Apple Metal, Evidenze, Docs & Merge

- [x] **Integrazione (`ts/src/c2-loop-readback-hierarchy.test.ts`):** suite end-to-end su WASM reale (interpolazione 120 Hz, `on-demand`, `clear`/`restoreSnapshot`, `despawnRecursive`, `unparent({ keepWorldTransform })`, `visible`/`alpha`, `pivot`/`skew`, `slotOf`/`getEntity`/getters, default `'2d'`, `RawAPI`).
- [x] **Preflight `--full`:** `caffeinate -dimsu bash scripts/preflight.sh --full` → 16/16 verdi, WASM nei budget (`core < 200 KiB`, `physics < 400 KiB` gzip), Naga 25/25, `imports=0`.
- [x] **`/gpu-check` Reale Apple Metal:** tutti i 6 URL dell'harness (`?mode=A&bench`, `?mode=auto&bench`, `?mode=B&bench`, `?mode=C&bench`, `?physics&mode=A`, `?physics&mode=B`) + probe visive live `C2` (`visible`/`alpha` gerarchiche, `pivot`/`skew`, `on-demand`, `despawnRecursive`), report in `docs/plans/assets/2026-12-16-c2-loop-interpolation-ecs-readback/README.md`.
- [x] **Docs, Merge & Push:** aggiornare `CLAUDE.md`, `protocol-sync-checker.md`, `MEMORY.md`, spunte di questo piano e roadmap; `scripts/preflight.sh` verde; commit docs, merge `--no-ff` su `master` e push su `origin/master`.
