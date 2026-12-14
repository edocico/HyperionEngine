# Piano Esecutivo — Milestone 8 (`P5b`): Pure `extern "C"` WASM ABI & Custom ESM Loader

**Stato:** **Completata** (`master` @ `2327f73`, 2026-12-14; evidenze in [`docs/plans/assets/2026-12-14-p5b/README.md`](assets/2026-12-14-p5b/README.md))  
**Roadmap:** `docs/plans/2026-12-07-post-round-architectural-roadmap.md` — Milestone 8 (`P5b`)  
**Deviazioni da `hyperion-masterplan.md`:** Nessuna nuova deviazione introdotta da `P5b` (resta attiva la deviazione temporanea di `P8a` per il default `'auto'` su Mode B fino a `P8b`).

---

## 1. Obiettivo e Perimetro

Eliminare completamente `wasm-bindgen`, `wasm-bindgen-test` e `wasm-pack` dal progetto, sostituendo la frontiera Rust <-> TypeScript con un'ABI C pura (`#[unsafe(no_mangle)] pub extern "C" fn` per Rust edition 2024) priva di qualsiasi import host (`WebAssembly.Module.imports(mod).length === 0`) e servita da uno script di build Cargo puro (`scripts/build-wasm.mjs`) e da un loader ESM custom zero-dipendenze (`ts/src/wasm-loader.ts`, ~50 LOC).

### Baseline misurata prima di `P5b`
- `Cargo.lock`: **90** package entries.
- `ts/wasm/hyperion_core_bg.wasm`: **56,249 B** raw / **21,978 B** gzip (`hyperion_core.js`: 13,426 B raw / 3,162 B gzip; chunk Vite `wasm-glue-core-*.js`: 5,280 B).
- `ts/wasm-physics/hyperion_core_bg.wasm`: **726,319 B** raw / **289,431 B** gzip (`hyperion_core.js`: 19,299 B raw / 4,374 B gzip; chunk Vite `wasm-glue-physics-*.js`: 6,759 B).

---

## 2. Decisioni Architetturali

1. **Pure `#[unsafe(no_mangle)] pub extern "C" fn` ABI (Rust edition 2024):**
   - Rimozione di `wasm-bindgen` e `wasm-bindgen-test` da `crates/hyperion-core/Cargo.toml`.
   - Tutti gli export in `crates/hyperion-core/src/lib.rs` usano `#[unsafe(no_mangle)] pub extern "C" fn`.
   - Entrambe le build (`core` e `physics-2d`) hanno **zero import WASM** (`WebAssembly.Module.imports(mod).length === 0`) e sono istanziabili con `{}`.
2. **Eliminazione `engine_memory() -> JsValue`:**
   - La memoria lineare è esposta nativamente dal modulo WASM tramite `instance.exports.memory as WebAssembly.Memory`.
   - Tutti i caller TypeScript (`worker-render-state.ts`, `worker-bridge.ts`, `physics-wire.ts`) leggono `wasm.memory.buffer` con mascheramento `>>> 0` sui puntatori.
3. **`CMD_SCRATCH` grow-only in memoria lineare (zero `malloc`/`free` per frame):**
   - Rimozione di `engine_push_commands(data: &[u8])`.
   - Introduzione di `static mut CMD_SCRATCH: Vec<u8>` inizializzato a `65,536` byte in `engine_init()` con 4 export scalari:
     - `engine_cmd_scratch_ptr() -> *mut u8`
     - `engine_cmd_scratch_cap() -> u32`
     - `engine_cmd_scratch_reserve(min_bytes: u32) -> *mut u8` (cresce su richiesta per `HyperionConfig.commandBufferSize > 64 KB`, senza mai spezzare i comandi a metà pacchetto)
     - `engine_process_cmd_scratch(byte_len: u32)` (clampa a `len`, parsa prima di mutare `ENGINE`).
   - Il loader espone un adapter `engine_push_commands(data: Uint8Array)` che scrive in `CMD_SCRATCH` chiamando `reserve` solo se `data.byteLength > cap` e rileggendo `memory.buffer` dopo l'eventuale `reserve`.
4. **Ritorno `u32` (`1`/`0`) su `engine_physics_configure`:**
   - In C-ABI `bool` ritorna `i32` (`0`/`1`); Rust espone `-> u32` esplicito e `wrapWasmExports` wrappa `engine_physics_configure` mantenendo esattamente arity 3 (`fn.length === 3` per `featuresOf()`) e convertendo `!== 0` in `boolean`.
5. **Snapshot `dev-tools` su `SNAPSHOT_BUF` interno (5 export scalari):**
   - `engine_snapshot_create() -> u32`, `engine_snapshot_ptr() -> *const u8`, `engine_snapshot_len() -> u32`, `engine_snapshot_alloc(byte_len: u32) -> *mut u8`, `engine_snapshot_restore(byte_len: u32) -> u32`.
6. **Build puro Cargo + Loader ESM + Asset URL senza `@ts-ignore`:**
   - `scripts/build-wasm.mjs` invoca `cargo build --target wasm32-unknown-unknown` (+ `--release`/`--features`/`wasm-opt`), emette `ts/wasm/hyperion_core.wasm` e `ts/wasm-physics/hyperion_core.wasm`, pulisce vecchi file `wasm-pack`, e verifica zero import + export `memory`.
   - `ts/src/wasm-asset-core.ts` e `ts/src/wasm-asset-physics.ts` esportano `export const wasmUrl = new URL('../wasm*/hyperion_core.wasm', import.meta.url);` (zero `@ts-ignore`, compatibile Vite browser/worker ESM e Node 24 `file:` URLs).

---

## 3. Piano Operativo & TDD

1. **Step 1 (Rust C-ABI):**
   - Test unitari TDD RED -> GREEN in `crates/hyperion-core/src/lib.rs` (protetti da `Mutex` di test per `static mut`): capacità iniziale e resize `CMD_SCRATCH`, clamping `engine_process_cmd_scratch`, `engine_physics_configure` -> `1`/`0`, round-trip `dev-tools` snapshot C-ABI e payload corrotto.
   - Rimozione `wasm-bindgen` / `wasm-bindgen-test`, conversione export in `lib.rs`, verifica matrice 4 profili + Clippy + `cargo build --target wasm32-unknown-unknown --release`.
2. **Step 2 (Protocol SSOT & Build Pipeline):**
   - Aggiornamento `protocol/protocol.json` (69 export) e `scripts/gen-protocol.mjs` (`parseRustWasmExports` su `#[unsafe(no_mangle)] pub extern "C" fn`), rigenerazione e `protocol.test.ts`.
   - Creazione `scripts/build-wasm.mjs`, aggiornamento `ts/package.json`, `scripts/check-wasm-exports.mjs` (incluso check zero imports e `memory`), `scripts/preflight.sh`, `.github/workflows/ci.yml`, `scripts/determinism-cross-version.mjs` e `.claude/` hooks/skills.
3. **Step 3 (Custom ESM Loader & Migrazione TS):**
   - Test TDD RED -> GREEN in `ts/src/wasm-loader.test.ts` e `ts/src/check-wasm-exports.test.ts` (incluso resize con `memory.grow(1)` contro detached `ArrayBuffer`, arity `engine_physics_configure === 3`, snapshot round-trip, isolamento asset).
   - Rimozione `wasm-glue-*.ts`, creazione `wasm-asset-core.ts` / `wasm-asset-physics.ts`, riscrittura `ts/src/wasm-loader.ts`, migrazione `worker-render-state.ts`, `worker-bridge.ts`, `physics-wire.ts`, `real-wasm.fixture.ts` e aggiornamento suite di test + nuovi test L2 reali (`> 64 KB` scratch growth, `imports === []`, `configure === false`).
4. **Step 4 (Preflight Completo & Live AMD Phoenix1 GPU Check):**
   - `fnm exec --using=24 bash scripts/preflight.sh --full`, `bash .claude/hooks/tests/guard-stale-wasm.test.sh`.
   - Verifica live su AMD Phoenix1 (`amd / rdna-3`) su `?mode=auto&bench`, `?mode=C&bench`, `?mode=A&bench`, `?physics&mode=B`.
   - Report evidenze in `docs/plans/assets/2026-12-14-p5b/README.md`.
5. **Step 5 (Docs & Closeout):**
   - Aggiornamento `CLAUDE.md` e `.claude/agents/protocol-sync-checker.md` (in inglese), merge `--no-ff` su `master`, aggiornamento piano/roadmap/`MEMORY.md`, preflight finale e push.

---

## 4. Criteri di Uscita

- `wasm-bindgen` e `wasm-bindgen-test` assenti da `Cargo.toml` e `Cargo.lock`; `wasm-pack` assente da `ts/package.json` e `.github/workflows/ci.yml`.
- `WebAssembly.Module.imports(mod).length === 0` su `ts/wasm/hyperion_core.wasm` e `ts/wasm-physics/hyperion_core.wasm`.
- `fnm exec --using=24 bash scripts/preflight.sh --full` esce `0` (inclusi L2 reali e zero chunk `wasm-glue-*.js` in `ts/dist/assets/`).
- Tutti e 4 gli URL del harness GPU passano su AMD Phoenix1 con 0 errori e 0 fallimenti.
