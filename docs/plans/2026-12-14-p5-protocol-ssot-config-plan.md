# Piano Operativo `P5` — Single Source of Truth Protocollo/Layout, `WasmEngine` Unificato e Bonifica `HyperionConfig`

**Data:** 2026-12-14  
**Stato:** Completato (`master` @ `842cf25`)  
**Branch:** `feat/p5-protocol-ssot-config` (unito `--no-ff` in `master` @ `842cf25`)  
**Evidenze:** [`docs/plans/assets/2026-12-14-p5/README.md`](assets/2026-12-14-p5/README.md)  
**Prerequisito:** `P3` completato (`master` @ `bf277ae`)  
**Autorità:** `hyperion-masterplan.md` — nessuna nuova deviazione introdotta da `P5` (resta attiva la sola deviazione temporanea `P8a` Mode B default fino a `P8b`; la rimozione di `fixedTimestep`, `textureStreaming`, `streamingBudgetBytesPerFrame` non diverge dal masterplan e il cablaggio di `backpressure: 'drop'` preserva i comandi critici come da masterplan §192/§212).

---

## Obiettivi Tecnici Verificati

1. **Manifesto unico dichiarativo (`protocol/protocol.json`) + Generatore zero-dep (`scripts/gen-protocol.mjs`):**
   - Definizione centralizzata di: costanti di simulazione (`fixedTimestepHz = 60`, `defaultPhysicsUnitsPerMeter = 1.0`, `defaultPhysicsGravity = [0, -9.81]`), ring buffer (`HEADER_SIZE = 32`, `DEFAULT_CAPACITY = 65536`, `MIN_CAPACITY = 64`, offset header `i32`), limiti (`MAX_EXTERNAL_ID = 1_048_575`, `MAX_GPU_ENTITIES = 100_000`, `STAGING_STRIDE = 32`), tutti i `59` `CommandType` (`0..=58`) con `payloadBytes`, flag `engineLevel`/`physicsOnly` (`35`) e politica `coalescing`, tutte le `7` primitive (`0..=6`) e `bucketsPerType = 2`, layout completo `renderMeta` (`bits 0..31`), `LightType`/`LightBlendMode`, layout `TextureHandle` (`bits 0..31`), e l'intera superficie `wasmExports` di `crates/hyperion-core/src/lib.rs` (gruppi `core`, `coreOptional`, `staging`, `compaction`, `physicsWiring`, `physicsExtra`, `devTools`, `physicsDebug`).
   - Generazione deterministica (`< 100 ms`, zero dipendenze npm/crate esterne) di:
     - `crates/hyperion-core/src/protocol_gen.rs`
     - `ts/src/protocol.generated.ts` (inclusi `CoreWasmExports`, `WasmEngine`, `DirectWasmEngine`, `PhysicsWireWasm` unificati)
     - `ts/src/physics-exports.ts` (strictly import-free erasable TypeScript per compatibilità diretta con Node 24 e `scripts/check-wasm-exports.mjs`)
   - Aggiornamento deterministico dei blocchi recintati WGSL (`// @protocol-begin(<sezione>)` ... `// @protocol-end`) nei 7 shader attivi (`cull.wgsl`, `scatter.wgsl`, `primitives/prelude.wgsl`, `light-accum.wgsl`, `selection-seed.wgsl`, `transparent-gather.wgsl`, `transparent-sort.wgsl`; `primitives/line.wgsl` riusa `TRANSPARENT_BIT` da `prelude.wgsl`).
   - Modalità `--check` integrata in `scripts/check-protocol-drift.sh` / `scripts/preflight.sh` con verifica byte-for-byte su tutti i target e verifica esatta di nomi e arità dei `#[wasm_bindgen] pub fn engine_*` in `crates/hyperion-core/src/lib.rs`.

2. **Eliminazione duplicazioni cross-layer & test regex fragili:**
   - Migrazione di Rust (`ring_buffer.rs`, `components.rs`, `entity_map.rs`, `store.rs`, `command_processor.rs`, `engine/mod.rs`, `physics.rs`), TypeScript (`ring-buffer.ts`, `backpressure.ts`, `types.ts`, `entity-handle.ts`, `prim-params-schema.ts`, `texture-manager.ts`, `hit-tester.ts`, `render/light-groups.ts`, `render/primitive-shaders.ts`, `render/passes/cull-pass.ts`, `render/passes/transparent-sort-constants.ts`, `demo/transparent-sort-checks.ts`, `worker-render-state.ts`, `engine-worker-runtime.ts`, `worker-bridge.ts`, `physics-wire.ts`) e WGSL sul protocollo generato.
   - Sostituzione dei test basati su `readFileSync` + regex su `.rs`/`.ts`/`.wgsl` ridondanti con contratti su `protocol.generated.ts` e test comportamentali dedicati in Rust (`command_processor.rs`) e TS (`protocol.test.ts`).

3. **Bonifica & Cablaggio completo `HyperionConfig`:**
   - Rimozione dei campi fantasma mai collegati o fuorvianti: `fixedTimestep`, `textureStreaming`, `streamingBudgetBytesPerFrame`; riesportazione di `FIXED_TIMESTEP` e `BackpressureMode` da `ts/src/index.ts`.
   - Validazione rigorosa in `validateConfig`: `maxEntities` intero `1..=MAX_GPU_ENTITIES`, `commandBufferSize` intero `>= RING_MIN_CAPACITY` multiplo di `4`, `backpressure` `'retry-queue' | 'drop'`, `preferredMode` `'auto' | 'A' | 'B' | 'C'`, `scatterThreshold` finito `0..=1`.
   - Cablaggio effettivo end-to-end:
     - `commandBufferSize` passato a tutti e 3 i bridge (`A`, `B`, `C`);
     - `backpressure: 'retry-queue' | 'drop'` e `onOverflow(count)` in `PrioritizedCommandQueue` / `BackpressuredProducer` / `RingBufferProducer.recordOverflow` (`OVERFLOW_COUNTER_OFFSET`) preservando sempre i comandi critici (`SpawnEntity`/`DespawnEntity` e quarantena `EntityIdAllocator`);
     - `scatterThreshold` inoltrato anche in Mode A (`attach-canvas` → `render-worker-runtime.ts`);
     - `onModeChange(from, to, reason)` invocato in `Hyperion.create()` su ogni degradazione reale di modalità (incluso fallback Mode B → C senza `SharedArrayBuffer`).

---

## Criteri di Uscita

- `fnm exec --using=24 node scripts/gen-protocol.mjs --check` verde (`19.64 ms`, `< 100 ms`).
- `fnm exec --using=24 bash scripts/preflight.sh --full` verde su tutte le 4 matrici Rust (`99/144`, `161/287`, `112/162`, `180/324`), Clippy `-D warnings` (`0` warning), build WASM release (`Core` `56,249 B` raw / `21,978 B` gzip, `Physics` `726,319 B` raw / `289,431 B` gzip) + gate dimensione/export (`core=45`, `physics=60`), `tsc --noEmit`, Vitest `HYPERION_REQUIRE_REAL_WASM=1` (`132/132` file, `2469 passed | 7 skipped`), Vite `build` (`142` moduli), Naga WGSL `25/25 valid` e `check-protocol-drift.sh` (`MAX_COMMAND_TYPE=59, top=58, exports=64`).
- Verifica GPU live su AMD Phoenix1 (`amd / rdna-3`) verde su tutti e 4 gli URL harness (`?mode=auto&bench` `72/79`, `?mode=C&bench` `73/79`, `?mode=A&bench` `17/79`, `?physics&mode=B` `81/89`, `Rendering FX 7/7` bit-exact `(1.000, 0.502, 0.000)`, zero errori WebGPU/JS), incluso il fix della quantizzazione `f16` HiDPI nel JFA outline (`selection-seed.wgsl`, `jfa.wgsl`, `outline-composite.wgsl` portati a delta relativi in texel + flag esplicito `inside`).
- Evidenze registrate in `docs/plans/assets/2026-12-14-p5/README.md`, `CLAUDE.md`, `.claude/agents/protocol-sync-checker.md`, roadmap e memoria aggiornati, e merge `--no-ff` su `master` (`842cf25`).
