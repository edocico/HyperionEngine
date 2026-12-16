# C1 — Multi-Instance Pulito, Protocollo v2 & Trasporto Zero-Alloc: Piano di Implementazione

**Goal:** Rendere Hyperion Engine completamente isolabile multi-istanza (TypeScript + RenderPass + Rust C-ABI), introdurre il Protocollo Binario v2 (framing 8 B allineato a 4 B, ring buffer 2 MB, resync su opcode ignoti, `BATCH_CONT` per `engine.batch()` atomico, plugin opcodes `64..127`, `CommandTape v2`), azzerare le allocazioni sull'hot path JS/Rust esponendo `rejectedCommands`/`droppedCommandBytes`, e risolvere il debito di `HyperionStore` / trasporto / camera sync Mode A / `ImmediateState 2.0`.

**Architecture:** 6 sotto-batch sequenziali (`C1.1`–`C1.6`) eseguiti con ciclo rigoroso TDD (`RED -> GREEN -> argomento di mutazione -> verifica -> commit`) sul branch `feat/c1-multi-instance-protocol-v2`. Tutti i cambiamenti al protocollo passano dallo schema SSOT [`protocol/protocol.json`](../../protocol/protocol.json) + `scripts/gen-protocol.mjs`.

**Tech Stack:** Rust (`crates/hyperion-core`, edition 2024, `glam` 0.33, `rapier2d` 0.34), TypeScript strict ES2022, WGSL (`naga` 30.0.1 + WebGPU Apple Metal), Node 24, Vitest 4.

**Spec:** [`docs/plans/2026-12-15-competitive-readiness-roadmap.md`](2026-12-15-competitive-readiness-roadmap.md) (Milestone `C1`, Decisione `2`, Decisione `5A`).

**Stato:** Completato (`feat/c1-multi-instance-protocol-v2`) — evidenze verifica `preflight.sh --full` (16/16) e GPU live Apple Metal in [`docs/plans/assets/2026-12-16-c1-multi-instance-protocol-v2/README.md`](assets/2026-12-16-c1-multi-instance-protocol-v2/README.md).

---

## Deviazioni Approvate da `hyperion-masterplan.md` & Discrepanze Audit

1. **Decisione `5A` (WebGPU-Only):** nessun fallback WebGL 2 (confermata dal proprietario; futuro target nativo Rust + `wgpu`). L'assenza di WebGPU/adapter/canvas valido rigetta esplicitamente salvo `{ headless: true }`.
2. **Decisione `2` (`C1` — Protocollo Binario v2):** header 8 B allineato a 4 B (`[cmd: u8][flags: u8][payload_len: u16 LE][entity_id: u32 LE] + payload padded 4 B`), ring buffer default 2 MB (`2_097_152`), `BATCH_CONT`, plugin opcode range `64..127`, `CommandTape v2` (con lettura retrocompatibile `version: 1`) al posto del framing v1 5 B / 64 KB descritto nel masterplan §19.1.
3. **Discrepanza audit sui campi statici dei RenderPass:** la roadmap §C1 citava "15 campi statici mutabili"; l'audit sul codice (`Master @ 4c0e365`) ha verificato **16 campi statici mutabili** distribuiti su 10 classi pass/stage + `primitivePieces` a livello modulo in [`ts/src/renderer.ts`](../../ts/src/renderer.ts):
   - `ScatterPass.SHADER_SOURCE`
   - `CullPass.SHADER_SOURCE`, `CullPass.SUBGROUP_CONFIG`
   - `ForwardPass.SHADER_SOURCES`, `ForwardPass.SHADER_SOURCE`, `ForwardPass.UBER_SOURCE`
   - `FXAATonemapPass.SHADER_SOURCE`
   - `BloomPass.SHADER_SOURCE`
   - `TransparentSortPass.GATHER_SOURCE`, `TransparentSortPass.SORT_SOURCE`
   - `SdfChainStage.SHADER_SOURCE`
   - `OutlinePass.SEED_SHADER_SOURCE`, `OutlinePass.JFA_SHADER_SOURCE`, `OutlinePass.COMPOSITE_SHADER_SOURCE`
   - `LightAccumStage.SHADER_SOURCE`
   - `LineBatchPass.SHADER_SOURCE`

---

## Global Constraints

- **Lingua (`AGENTS.md`):** risposte, commit (`<tipo>(c1): <descrizione in italiano>`, **senza** `Co-Authored-By`) e piani/report in italiano; codice, commenti, JSDoc e `CLAUDE.md` in inglese.
- **Zero WASM host imports:** `scripts/check-wasm-exports.mjs` impone `WebAssembly.Module.imports(mod).length === 0` sia su `ts/wasm/hyperion_core.wasm` (< 200 KiB gzip) sia su `ts/wasm-physics/hyperion_core.wasm` (< 400 KiB gzip).
- **SSOT Protocollo:** ogni modifica a opcodes/export WASM/costanti passa da `protocol/protocol.json` + `npm --prefix ts run gen:protocol && npm --prefix ts run check:protocol`.
- **Mac sleep:** comandi lunghi wrappati con `caffeinate -dimsu`.

---

## Decisioni Progettuali Interne (`C1-D1`..`C1-D6`)

### `C1-D1` — Isolamento Pass Shaders (`ShaderRegistry` vs Fallback Statici)
- **Opzione A (scartata):** mantenere i campi statici come fallback di default e sovrascrivere solo se passati via options. *Contro:* lascia un canale di cross-talk nascosto fra test/istanze.
- **Opzione B (scelta):** rimozione **totale** di tutti i 16 campi statici mutabili e del `primitivePieces` globale; introduzione di `ShaderRegistry` per-istanza in [`ts/src/render/shader-registry.ts`](../../ts/src/render/shader-registry.ts), iniezione esplicita nei costruttori dei pass (con default WGSL immutabile opzionale solo su helper standalone come `DebugLinePass`), e registro HMR modulare `Set<HmrSink>` dereferenziato in `renderer.destroy()`.

### `C1-D2` — C-ABI Handle-Based Rust WASM (`engine_create`/`engine_destroy`)
- **Opzione A (scartata):** aggiungere un secondo set di export `*_h(handle, ...)` duplicando 50+ funzioni nel `.wasm`. *Contro:* gonfia il binario WASM e duplica gli export SSOT.
- **Opzione B (scelta):** tabella generazionale `ENGINE_SLOTS` con handle `(generation << 16) | (index + 1)` (`0` sempre invalido), `engine_create() -> u32` e `engine_destroy(handle: u32) -> u32` che sostituiscono `engine_init()`, e `handle: u32` come 1° argomento di tutti gli export engine-bound. `wrapWasmExports(rawExports, handle?)` mantiene la retrocompatibilità `engine_init()` / firma JS senza argomenti extra in `WasmEngine` e preserva esattamente `fn.length === arity` per `featuresOf()`.

### `C1-D3` — Canale Diagnostico Panic WASM Zero-Import
- **Opzione A (scartata):** import host `env.on_panic`. *Contro:* viola `WebAssembly.Module.imports(mod).length === 0` (`check-wasm-exports.mjs` e portabilità nativa).
- **Opzione B (scartata):** allocare `String` nel panic hook. *Contro:* ulteriore panic/corruzione in OOM trap.
- **Opzione C (scelta):** buffer statico fisso `PANIC_BUF: [u8; 1024]` + `PANIC_LEN: AtomicU32` popolato dal panic hook `std::panic::set_hook` senza allocazioni heap (troncamento UTF-8 safe), letto da JS con `engine_last_panic_ptr` / `engine_last_panic_len` / `engine_clear_panic` su `WebAssembly.RuntimeError` in `wrapWasmExports` → rilancia `WasmPanicError`.

### `C1-D4` — Safety Cap della Coda `critical` in `PrioritizedCommandQueue`
- **Opzione A (scartata):** bloccare o lanciare eccezioni in `writeCommand()`. *Contro:* interrompe il game loop dell'utente sotto burst fisici/spawn.
- **Opzione B (scelta):** `maxCriticalQueueSize` configurabile (default `262_144`). Oltre il cap, i nuovi comandi critici diversi da `DespawnEntity` vengono droppati con incremento `_totalDroppedCount`, `inner.recordOverflow(1)`, `onOverflow` e warning dev once; `DespawnEntity` conserva un margine di emergenza (`+1024`) per non impedire mai il cleanup delle entità esistenti.

### `C1-D5` — Sincronizzazione Camera-Entità in Mode A
- **Opzione A (scartata):** includere l'indice seq in `postMessage({ type: 'camera-update' })`. *Contro:* richiede almeno un `postMessage` + trasferimento buffer per ogni movimento camera.
- **Opzione B (scelta):** `CameraSyncRing` su `SharedArrayBuffer` fisso (8 slot × `(seq, immediate, vp[16])` con seqlock atomico) per zero-alloc & zero-`postMessage` nel path normale, associando `seq` a ogni `renderState` dell'ECS Worker; mantenimento del fallback `'camera-update'` per test/ambienti senza SAB camera.

### `C1-D6` — Targeted Scatter per `ImmediateState 2.0` senza `forceFull`
- **Opzione A (scartata):** impostare `forceFullUpload = true` ogni volta che c'è o decade un override (comportamento C0, 12 MB/frame a 100k entità).
- **Opzione B (scelta):** `Renderer.render` accetta `extraScatterSlots` (unione senza duplicati degli slot patchati al frame corrente + frame precedente); `packExtraScatterSlots` impacchetta solo gli slot toccati (`K * 128 B`) nello scatter buffer o li fonde nello scatter esistente, mantenendo `forceFullUpload === false` sul percorso `ImmediateState`.

---

## File Structure (Mappa `C1.1`–`C1.6`)

| Sotto-batch | File principali | Test principali |
|---|---|---|
| `C1.1` | `ts/src/render/shader-registry.ts`, `ts/src/render/hmr-registry.ts`, `ts/src/render/passes/*.ts`, `ts/src/renderer.ts`, `ts/src/wasm-loader.ts` | `shader-registry.test.ts`, `renderer.test.ts`, `wasm-loader.test.ts`, tutti i test dei pass |
| `C1.2` | `protocol/protocol.json`, `scripts/{gen-protocol,check-wasm-exports,determinism-cross-version}.mjs`, `crates/hyperion-core/src/lib.rs`, `ts/src/{wasm-loader,worker-bridge,engine-worker-runtime}.ts` | `cargo test` (`lib::tests`), `wasm-loader.test.ts`, `real-wasm.test.ts`, `smoke-package` |
| `C1.3` | `protocol/protocol.json`, `scripts/gen-protocol.mjs`, `crates/hyperion-core/src/{ring_buffer,engine/mod,lib}.rs`, `ts/src/{ring-buffer,backpressure,hyperion}.ts`, `ts/src/replay/{command-tape,replay-player}.ts` | `ring_buffer.rs` tests, `verify_findings.rs`, `ring-buffer.test.ts`, `backpressure.test.ts`, `command-tape.test.ts`, `replay-player.test.ts` |
| `C1.4` | `ts/src/{backpressure,ring-buffer,supervisor,engine-worker-runtime,worker-bridge,hyperion,types,particle-system}.ts`, `ts/src/render/passes/outline-pass.ts`, `crates/hyperion-core/src/{ring_buffer,command_processor,physics_commands,store,engine/mod}.rs` | `backpressure.test.ts`, `ring-buffer.test.ts`, `verify_ring.rs`, `verify_findings.rs`, `outline-pass.test.ts`, `particle-system.test.ts` |
| `C1.5` | `protocol/protocol.json`, `crates/hyperion-core/src/{store,entity_map,dirty_tracker,systems,command_processor,engine/{state_hash,snapshot,debug}}.rs`, `ts/src/{camera-sync-ring,immediate-state,render-state-shadow,entity-handle,raw-api,hyperion,worker-bridge,engine-worker-runtime,render-worker-runtime,render-worker-protocol,renderer,types}.ts` | `store.rs`, `entity_map.rs`, `verify_hier.rs`, `render-state-shadow.test.ts`, `immediate-state.test.ts`, `camera-sync-ring.test.ts`, `render-worker-runtime.test.ts`, `hyperion.test.ts`, `raw-api.test.ts` |
| `C1.6` | `ts/src/c1-multi-instance-stress.test.ts`, `docs/plans/assets/2026-12-16-c1-multi-instance-protocol-v2/README.md`, `CLAUDE.md`, roadmap, `MEMORY.md` | `scripts/preflight.sh --full`, `/gpu-check` Apple Metal (6 URL + multi-canvas live) |

---

## Checklist Esecutiva `C1.1` — Multi-Instance Isolation (TS)

- [x] **RED:** scrivere test per isolamento `ShaderRegistry` multi-renderer, assenza dei 16 campi statici mutabili sui pass, deregister Vite HMR dopo `destroy()`, e cache `WebAssembly.Module` in `wasm-loader` (1 compile + 2 memorie isolate + eviction su errore).
- [x] **GREEN (`ShaderRegistry` & Pass Statics):** creare `ts/src/render/shader-registry.ts` e `ts/src/render/hmr-registry.ts`; rimuovere tutti i 16 campi statici mutabili da `ScatterPass`, `CullPass`, `ForwardPass`, `FXAATonemapPass`, `BloomPass`, `TransparentSortPass`, `SdfChainStage`, `OutlinePass`, `LightAccumStage`, `LineBatchPass` (aggiornando `LightGroupsPass`, `DebugLinePass`, `BoundsVisualizerPass`); migrare `renderer.ts` a stato 100% per-istanza con cleanup HMR su `destroy()`; aggiornare i test unitari dei pass.
- [x] **GREEN (`WebAssembly.Module` cache):** implementare `compiledModuleCache` + `clearWasmModuleCache()` in `ts/src/wasm-loader.ts` con `WebAssembly.compile` / `compileStreaming` condivisi per URL ed eviction su rejection.
- [x] **Verify & Commit (`C1.1`):** `npx --prefix ts vitest run --root ts`, `scripts/preflight.sh`, commit `feat(c1): rimozione statici pass, ShaderRegistry per-istanza, cleanup HMR e cache WebAssembly.Module`.

---

## Checklist Esecutiva `C1.2` — C-ABI Handle-Based Rust WASM + Panic Buffer Zero-Import

- [x] **RED:** test Rust multi-handle (`engine_create`/`engine_destroy`, generazioni anti-use-after-free, handle `0` e stale sicuri) + test formatter panic buffer 1024 B (`engine_last_panic_ptr`/`len`/`clear`); test TS `wrapWasmExports` multi-handle su singola istanza WASM reale + `WasmPanicError` con `imports === 0`.
- [x] **GREEN (SSOT & Rust):** aggiornare `protocol/protocol.json` e `scripts/gen-protocol.mjs` (`handleBound`, `engine_create`, `engine_destroy`, `engine_last_panic_*`, `HANDLE_BOUND_WASM_EXPORTS`); implementare `ENGINE_SLOTS` generazionale e panic hook zero-alloc in `crates/hyperion-core/src/lib.rs` rimuovendo `static mut ENGINE/CMD_SCRATCH/SNAPSHOT_BUF`; aggiornare `ts/src/wasm-loader.ts`, `ts/src/worker-bridge.ts`, `ts/src/engine-worker-runtime.ts`, `scripts/determinism-cross-version.mjs`.
- [x] **Verify & Commit (`C1.2`):** `npm --prefix ts run gen:protocol && npm --prefix ts run check:protocol`, build release `core` + `physics` WASM, `check:wasm-exports` (`imports=0`), `check:wasm-size`, `scripts/preflight.sh`, commit `feat(c1): C-ABI Rust handle-based (engine_create/destroy) e panic buffer zero-import`.

---

## Checklist Esecutiva `C1.3` — Protocollo Binario v2, Ring 2 MB, `BATCH_CONT`, Resync, Plugin `64..127` & `CommandTape v2`

- [x] **RED:** test Rust/TS su framing 8 B allineato a 4 B (payload 0..16 e wrap boundary), default ring 2 MB, resync dopo opcode ignoto senza perdere il batch successivo, skip plugin opcode `64..127`, `BATCH_CONT` per `engine.batch()` atomico senza origin-flash/collisioni fantasma (anche diviso tra due push), e `CommandTape v2` con lettura `version: 1`.
- [x] **GREEN (Protocollo & Engine):** aggiornare `protocol/protocol.json` (`version: 2`, `defaultCapacity: 2097152`, costanti v2) + `scripts/gen-protocol.mjs`; aggiornare `RingBufferProducer` (`ts/src/ring-buffer.ts`), `PrioritizedCommandQueue` + `BackpressuredProducer` + `Hyperion.batch` (`ts/src/backpressure.ts`, `ts/src/hyperion.ts`), parser & `batch_staging` (`crates/hyperion-core/src/ring_buffer.rs`, `engine/mod.rs`, `lib.rs`), `CommandTape v2` / `ReplayPlayer` (`ts/src/replay/*`), più i fixture byte-level dei test esistenti.
- [x] **Verify & Commit (`C1.3`):** rigenera SSOT e WASM (`core` + `physics`), `scripts/preflight.sh`, commit `feat(c1): protocollo binario v2, ring 2 MB, resync, BATCH_CONT atomico e CommandTape v2`.

---

## Checklist Esecutiva `C1.4` — Hot Path Zero-Alloc & Osservabilità (`rejected`/`dropped`)

- [x] **RED:** test `BackpressuredProducer` zero-alloc + safety cap `critical`; test `RingBufferReader` / `createRingBuffer` Node/SSR senza `Atomics` error su `ArrayBuffer`; test `OutlinePass.prepare()` e `ParticleSystem.uploadConfig()` zero allocazioni per-frame; test Rust & TS end-to-end per `rejectedCommands` e `droppedCommandBytes` su `engine.stats` e dev warnings.
- [x] **GREEN:** scratch + `SlotPool` piatto + `Int32Array` circular `criticalQueue` con safety cap in `ts/src/backpressure.ts`; `RingBufferReader` & SSR-safe atomics in `ts/src/ring-buffer.ts` e `ts/src/supervisor.ts`; parser streaming zero-alloc `for_each_command` + rimozione `RingBufferConsumer` in `crates/hyperion-core/src/ring_buffer.rs` e `verify_ring.rs`; caching header/transfer arrays in `engine-worker-runtime.ts`; scratch in `OutlinePass`, `ParticleSystem`, `worker-bridge.ts`; `note_rejected_id()` su tutti i rami di rifiuto in Rust e propagation su `EngineBridge` + `HyperionStats`.
- [x] **Verify & Commit (`C1.4`):** rigenera WASM (`core` + `physics`), `scripts/preflight.sh`, commit `perf(c1): hot path zero-alloc, parser streaming Rust, cap critical, SSR-safe ring e contatori rejected/dropped`.

---

## Checklist Esecutiva `C1.5` — Debito `HyperionStore`, Flow-Control, Mode A Camera Sync & `ImmediateState 2.0`

- [x] **RED:** test Rust per `SetActive = 62`, enforcement `MAX_GPU_ENTITIES` in `store.rs::spawn`, `SetPrimParams1` bounds dirty, `update_bounding_radii` su solo transform/bounds dirty, `EntityMap` `O(live_entities)`; test TS per `RawAPI.spawn()` su `maxEntities`/`entityCount`, `maxInFlightTicks` Mode A/B, `RenderStateShadow` multi-delta coalescing senza demotion a full upload, `CameraSyncRing` Mode A, e `ImmediateState 2.0` (pos+rot+scale, figli, `O(K)`, targeted scatter senza `forceFull`, auto-expire, picking coerente).
- [x] **GREEN:** `SetActive = 62` in SSOT + Rust + TS (`EntityHandle.active`, `RawAPI.setActive`); `MAX_GPU_ENTITIES` + `RawAPI` count; `SetPrimParams1` & `DirtyPairIter`; `EntityMap` dense list; `maxInFlightTicks` in `worker-bridge.ts`; `RenderStateShadow` in-place scatter coalescing; `ts/src/camera-sync-ring.ts` + cablaggio Mode A; `ImmediateState 2.0` + `packExtraScatterSlots` in `renderer.ts` + picking & Mode A protocol.
- [x] **Verify & Commit (`C1.5`):** rigenera SSOT e WASM (`core` + `physics`), `scripts/preflight.sh`, commit `feat(c1): SetActive, cap MAX_GPU_ENTITIES, EntityMap O(live), flow-control, scatter coalescing, Mode A camera sync e ImmediateState 2.0`.

---

## Checklist Esecutiva `C1.6` — Stress Test, `preflight.sh --full`, `/gpu-check` Apple Metal, Review & Chiusura

- [x] **RED/GREEN (`c1-multi-instance-stress.test.ts`):** 2 istanze simultanee con shader recompile & `powerPreference` isolati sulla stessa WASM reale, burst 100k entità su ring 2 MB, cap `100_000`, stress zero-alloc + multi-delta scatter + `ImmediateState 2.0`.
- [x] **Preflight `--full`:** `caffeinate -dimsu bash scripts/preflight.sh --full` → 16/16 verdi, WASM size nei budget (`core < 200 KiB`, `physics < 400 KiB` gzip), Naga 25/25, `imports=0`.
- [x] **`/gpu-check` Reale Apple Metal:** verifica tutti i 6 URL dell'harness + test live multi-canvas 2 istanze simultanee via `chrome-devtools-gpu`; registra evidenze in [`docs/plans/assets/2026-12-16-c1-multi-instance-protocol-v2/README.md`](assets/2026-12-16-c1-multi-instance-protocol-v2/README.md).
- [x] **Review, Doc & Merge:** verifica checklist `.claude/agents/`, aggiorna spunte in questo piano, roadmap, `CLAUDE.md` e `MEMORY.md`, riesegui `scripts/preflight.sh`, committa docs, poi `git checkout master && git merge --no-ff feat/c1-multi-instance-protocol-v2` e `git push origin master`.
