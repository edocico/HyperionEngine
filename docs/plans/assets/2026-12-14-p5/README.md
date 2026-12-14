# Evidenze `P5` — Single Source of Truth Protocollo/Layout, `WasmEngine` Unificato, Bonifica `HyperionConfig` & Fix JFA `f16` HiDPI

**Data:** 2026-12-14  
**Branch:** `feat/p5-protocol-ssot-config`  
**Adapter hardware GPU:** `amd / rdna-3, subgroups 32-64` (AMD Radeon Phoenix1, Chrome DevTools GPU)

---

## 1. Sommario Tecnico

- **SSOT Protocollo (`protocol/protocol.json` + `scripts/gen-protocol.mjs`):**
  - `59` `CommandType` contigui (`0..=58`, `MAX_COMMAND_TYPE = 59`, ultimo `SetVisible = 58`), `7` `RenderPrimitiveType` (`0..=6`), `renderMeta` (`bits 0..=31`), `TextureHandle` (`bits 0..=31`), costanti simulazione/ring/limiti e tutti i `64` export WASM (`CoreWasmExports`, `WasmEngine`, `DirectWasmEngine`, `PhysicsWireWasm`).
  - Verifica byte-for-byte + arità `crates/hyperion-core/src/lib.rs` via `verifyProtocol` in **`19.64 ms`** (`< 100 ms`).
  - `ts/src/physics-exports.ts` generato senza `import` e senza `enum` (compatibile con Node 24 type-stripping e `scripts/check-wasm-exports.mjs`).
- **Bonifica & Cablaggio `HyperionConfig`:**
  - Rimossi `fixedTimestep`, `textureStreaming`, `streamingBudgetBytesPerFrame`; riesportati `FIXED_TIMESTEP` e `BackpressureMode` da `ts/src/index.ts`; validazione stretta in `validateConfig`.
  - Cablati `commandBufferSize`, `backpressure: 'retry-queue' | 'drop'` (preservando sempre i comandi critici `SpawnEntity`/`DespawnEntity`, azzerando `childrenOf` su drop, e incrementando atomicamente `OVERFLOW_COUNTER_OFFSET`), `onOverflow(count)`, `Hyperion.stats.overflowCount`, `scatterThreshold` su Mode A (`attach-canvas` → `createRenderer`) e `onModeChange(from, to, reason)` sui fallback reali in `Hyperion.create()`.
- **Fix Scoperto in Verifica Live HiDPI (`OutlinePass` JFA `f16`):**
  - Durante il primo run su target HiDPI `2971x1776` (`dpr = 1.75`), `Rendering FX` check #7 (`Mirrored 2D entity (cullMode: none)`) riportava `outline=0.545, 0.290, 0.031` (`< 0.6` su `isOrangeRing`), e a `1855x1286` compariva arancione anche sull'interno (`interior=1.000, 0.502, 0.000`).
  - **Causa radice:** `JFA_FORMAT` è `rgba16float` (`f16`, ULP `1/2048` su `[0.5, 1.0]`). Salvare UV normalizzate `(texel + 0.5) / texSize` introduceva fino a `0.725 px` di errore a `2971 px`, spostando la distanza calcolata dentro `smoothstep(2.0, 4.0, dist)` e facendo fallire `dist < 0.5`.
  - **Soluzione:** JFA a delta relativi in texel (`selection-seed.wgsl` emette `(0, 0, 1, 1)`, `jfa.wgsl` accumula `s.rg + vec2f(offset)` preservando `own.a` come flag `inside`, `outline-composite.wgsl` scarta `jfa.a > 0.5` e misura `length(jfa.rg)` in texel — esatto bit-per-bit in `f16` fino a ±2048 px).

---

## 2. Verifica Headless (`scripts/preflight.sh --full`)

Tutte le 15 fasi completate con uscita `0` prima dell'ultimo ritocco shader (`2b85002` verrà rieseguito in preflight finale prima del merge):

| Controllo | Esito | Valore Verificato |
|---|---|---|
| Rust `--no-default-features` (`lib` + integration) | **PASS** | `99` lib + `45` integration (`1` bench ignored) |
| Rust `--features physics-2d` (`lib` + integration) | **PASS** | `161` lib + `144` integration |
| Rust `--features dev-tools` (`lib` + integration) | **PASS** | `118` lib + `45` integration |
| Rust `--all-features` (`lib` + integration) | **PASS** | `180` lib + `136` integration (`80` `verify_physics`) |
| `cargo clippy --all-features --all-targets -- -D warnings` | **PASS** | `0` warning / `0` errori |
| Core WASM release (`wasm-opt -O3`) | **PASS** | `56,249 B` raw (`55 KB`), **`21,978 B`** gzip (`21 KB`, limite `200 KB`) |
| Physics WASM release (`wasm-opt -O3`) | **PASS** | `726,319 B` raw (`709 KB`), **`289,431 B`** gzip (`283 KB`, limite `400 KiB`) |
| `scripts/check-wasm-exports.mjs` | **PASS** | `core=45` (`39` core), `physics=60` (`39` core + `12` wiring) |
| `tsc --noEmit` | **PASS** | `0` errori |
| Vitest (`HYPERION_REQUIRE_REAL_WASM=1`) | **PASS** | `132/132` file (`2468 passed \| 7 skipped` — `2475` test totali; `+3` test WGSL in `outline-pass.test.ts` sul fix JFA → `10/10` + `uniform-layout.test.ts` `31/31`) |
| `vite build` | **PASS** | `142` moduli, entrambi i `.wasm` presenti in `ts/dist/assets` |
| Naga WGSL (`validate-wgsl-naga.mjs`) | **PASS** | **`25/25 valid (naga)`** (riverificato dopo fix JFA `2b85002`) |
| `scripts/check-protocol-drift.sh` | **PASS** | `OK: Rust <-> TS <-> WGSL protocol SSOT verified (MAX_COMMAND_TYPE=59, top=58, exports=64)` |

---

## 3. Matrice Risultati Live GPU (AMD Phoenix1, `amd / rdna-3`, dopo fix `2b85002`)

Tutti gli URL eseguiti su `http://localhost:5173` con `initScript` (`anti-reload-init.js` + `powerPreference: 'low-power'`), `viteWsCloses: []` e zero errori WebGPU/JS (solo 404 atteso per `/favicon.ico`):

| URL Harness | Modo Effettivo | Tab | Risultato Complessivo | Note |
|---|---|---|---|---|
| `?mode=auto&bench` | `B` (`default P8a`) | `10/10` | `72/79 passed · 3 skipped · 4 pending · 0 failed` | `Rendering FX` `7/7 passed`; `Lighting` `18/18` |
| `?mode=C&bench` | `C` | `10/10` | `73/79 passed · 2 skipped · 4 pending · 0 failed` | `Rendering FX` `7/7 passed`; `2D Twins` `7/7 passed` |
| `?mode=A&bench` | `A` | `10/10` | `17/79 passed · 58 skipped · 4 pending · 0 failed` | Render worker su `amd / rdna-3`, zero errori |
| `?physics&mode=B` | `B` (`physics2d: true`) | `11/11` | `81/89 passed · 4 skipped · 4 pending · 0 failed` | `Rendering FX` `7/7 passed`; `Physics` `9/10 passed · 1 skipped` (su pass singolo pulito; `Gravity and units` aveva perso consecutività in 1 run sotto contesa rAF precedente) |

### Dettaglio `Rendering FX` (`2971x1776`, `?mode=auto&bench`) dopo fix JFA HiDPI

1. **Bloom:** `6px outside: 0.067->0.082, center=1.000, clear=0.067->0.067`
2. **Outline (all primitives + transparent):** `H(1.000, 0.502, 0.000) V(1.000, 0.502, 0.000) transp(1.000, 0.502, 0.000) unsel(0.067, 0.067, 0.067)`
3. **Bloom + Outline combined:** `ring(1.000, 0.502, 0.000), unselected+6px bloom(0.090, 0.090, 0.090)`
4. **Tonemap switch (`enablePostProcessing`):** `none=(0.067,1.000) pbr=(0.027,0.871) aces=(0.071,0.804)`
5. **FXAA toggle:** `rotated edge intermediate pixels: fxaa=false -> 0, fxaa=true -> 2`
6. **Resize (with Outline + Bloom active):** `scene-hdr 800x600 (ring 1.000, 0.502, 0.000), restored 2971x1776`
7. **Mirrored 2D entity (`cullMode: none`):** `interior=1.000, 1.000, 1.000, outline=1.000, 0.502, 0.000`

---

## 4. Argomenti di Mutazione (TDD)

- **Generatore SSOT (`protocol.test.ts`):** mutare `MAX_COMMAND_TYPE = 99` in `protocol.generated.ts`, `NUM_PRIM_TYPES = 8u` nel blocco recintato di `cull.wgsl`, oppure aggiungere un parametro a `engine_tick_count` in `crates/hyperion-core/src/lib.rs` fa fallire `verifyProtocol` citando file/export esatto.
- **`command_processor.rs` (`every_physics_only_command_is_a_noop_without_physics`):** omettere uno qualsiasi dei 35 comandi physics-only dal braccio no-op fallirebbe la classificazione esaustiva o altererebbe i buffer GPU senza `physics-2d`.
- **`backpressure: 'drop'` & `onOverflow`:** se `'drop'` scartasse comandi critici (`SpawnEntity`/`DespawnEntity`), o lasciasse chiavi stantie in `childrenOf`, o non scrivesse `OVERFLOW_COUNTER_OFFSET` atomico nel header SAB, i rispettivi test in `ts/src/backpressure.test.ts` fallirebbero.
- **Outline JFA `f16` (`outline-pass.test.ts`):** ripristinare `clipPosition.xy / viewport` o il calcolo distanza via `texSize` fa fallire i 3 contratti WGSL dedicati.
