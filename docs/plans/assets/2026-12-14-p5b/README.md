# Evidenze Milestone 8 (`P5b`) — Pure `extern "C"` WASM ABI & Loader ESM Custom

**Branch:** `feat/p5b-pure-c-abi-wasm`  
**Piano:** `docs/plans/2026-12-14-p5b-pure-c-abi-wasm-plan.md`  
**Deviazioni da `hyperion-masterplan.md`:** Nessuna nuova deviazione introdotta da `P5b` (resta attiva la deviazione temporanea di `P8a` sul default `'auto'` -> Mode B fino a `P8b`).

---

## 1. Confronto Prima / Dopo (`wasm-bindgen` + `wasm-pack` -> Pure `extern "C"` C-ABI)

| Metrica | Prima (`master` @ `7a1ffbb`) | Dopo (`P5b`) | Variazione |
|---|---|---|---|
| Crate in `Cargo.lock` | `90` | `56` | **`-34` crate** (`-37.8%`), `0` `wasm-bindgen*` |
| WASM host imports (`core` & `physics`) | JS shims `wbg` (`wasm-bindgen`) | **`0` import** (`WebAssembly.Module.imports(mod).length === 0`) | Autonomo, istanziabile con `{}` |
| Binario `core` (raw / gzip) | `56,249 B` / `21,978 B` | `55,361 B` / `21,368 B` | `-888 B` raw / `-610 B` gzip |
| Glue JS `core` (`hyperion_core.js`) | `13,426 B` / `3,162 B` gzip | `0 B` (rimosso) | **`-13,426 B`** |
| Chunk Vite `wasm-glue-core` / `wasm-asset-core` | `5,280 B` (`wasm-glue-core-*.js`) | `93 B` (`wasm-asset-core-*.js`) | **`-5,187 B` (`-98.2%`)** |
| Binario `physics` (raw / gzip, gate `< 409,600 B`) | `726,319 B` / `289,431 B` | `726,463 B` / `291,118 B` | `+144 B` raw / `+1,687 B` gzip (`CMD_SCRATCH` statico; gate PASS `71%` budget) |
| Glue JS `physics` (`hyperion_core.js`) | `19,299 B` / `4,374 B` gzip | `0 B` (rimosso) | **`-19,299 B`** |
| Chunk Vite `wasm-glue-physics` / `wasm-asset-physics` | `6,759 B` (`wasm-glue-physics-*.js`) | `93 B` (`wasm-asset-physics-*.js`) | **`-6,666 B` (`-98.6%`)** |
| Export C-ABI registrati (`protocol/protocol.json`) | `64` (`#[wasm_bindgen]`) | `69` (`#[unsafe(no_mangle)] pub extern "C" fn`) | `+4` `cmdScratch`, `+3` `snapshot_*`, `-2` (`engine_memory`, `engine_push_commands`) |

---

## 2. Validazione Pipeline (`scripts/preflight.sh --full` + Hook Tests)

Comando eseguito:
- `fnm exec --using=24 bash scripts/preflight.sh --full` -> **exit `0` (`15/15` passi verdi)**
- `bash .claude/hooks/tests/guard-stale-wasm.test.sh` -> **exit `0` (`shells=[ sh bash] cases=12 failures=0`)**

Dettaglio passi di `preflight.sh --full`:
- `[01]` Rust — nessuna feature: **145 passed**, 0 failed, 1 ignored (`100` unit + `9` verify_commands + `19` verify_events + `8` verify_hierarchy + `1` verify_physics stub + `8` verify_ring)
- `[02]` Rust — `physics-2d`: **289 passed**, 0 failed, 1 ignored (`163` unit + `9` + `19` + `8` + `72` verify_physics + `10` verify_reuse + `8` verify_ring)
- `[03]` Rust — `dev-tools`: **164 passed**, 0 failed, 1 ignored (`114` unit + `9` + `19` + `8` + `1` + `8` + `5` verify_snapshot)
- `[04]` Rust — `--all-features`: **327 passed**, 0 failed, 1 ignored (`183` unit + `9` + `4` + `19` + `8` + `80` verify_physics + `10` verify_reuse + `8` verify_ring + `6` verify_snapshot)
- `[05]` Clippy `--all-features --all-targets -- -D warnings`: **0 warning**
- `[06]–[07]` `build:wasm:release` + `check:wasm-size`: `55,361 B` raw / `21,368 B` gzip (`PASS`, `< 200 KB`)
- `[08]–[09]` `build:wasm:physics:release` + `check:wasm-size:physics`: `726,463 B` raw / `291,118 B` gzip (`PASS`, `<= 409,600 B`)
- `[10]` `check:wasm-exports`: `PASS: core=42 exports (imports=0, 41 core, 0 physics wiring), physics=57 exports (imports=0, 41 core + all 12 wiring, release-only)`
- `[11]` `tsc --noEmit`: **0 errori**
- `[12]` `HYPERION_REQUIRE_REAL_WASM=1 npm test`: **132/132 file**, **2,476 passed | 7 skipped** (`2,483` totali; inclusi test L2 reali Modes C/B/A, zero import WASM, `CMD_SCRATCH` growth > 64 KB = `72,000 B`, `engine_physics_configure(..., NaN, 100) === false`)
- `[13]` `vite build` + verifica asset dist: entrambi i `.wasm` presenti (`hyperion_core-n3rtueEC.wasm`, `hyperion_core-DPHcOF4Z.wasm`), zero chunk `wasm-glue-*.js`
- `[14]` Naga WGSL validation: **25/25 valid**
- `[15]` `check-protocol-drift.sh`: `OK: Rust <-> TS <-> WGSL protocol SSOT verified (MAX_COMMAND_TYPE=59, top=58, exports=69)`

---

## 3. Verifica Live WebGPU su AMD Phoenix1 (`amd / rdna-3`)

Server Vite avviato tramite `fnm exec --using=24 npm --prefix ts run dev -- --port 5173 --strictPort`, verificato via `chrome-devtools-gpu` con `anti-reload-init.js` + `low-power` adapter:

| URL Harness | Adapter Rilevato | Risultato | Note |
|---|---|---|---|
| `http://localhost:5173/?mode=auto&bench` | `amd / rdna-3, subgroups 32-64` | **`72/79 passed`** (0 fail) | 4 pending interattivi in Input (`⏳`), 3 skip attesi (MSDF stub, Tonemap stub, 2D Twins scatter in B); `/wasm/hyperion_core.wasm [200]` |
| `http://localhost:5173/?mode=C&bench` | `amd / rdna-3, subgroups 32-64` | **`73/79 passed`** (0 fail) | `2D Twins 7/7 passed` (scatter + transparent sort) |
| `http://localhost:5173/?mode=A&bench` | `amd / rdna-3, subgroups 32-64` | **`17/79 passed`** (0 fail) | 4 pending interattivi, 58 skip attesi in Mode A senza pixel-probe |
| `http://localhost:5173/?physics&mode=B` | `amd / rdna-3, subgroups 32-64` | **`81/89 passed`** (0 fail) | `Physics 9/10 passed · 1 skipped` (`Physics debug lines` skip atteso su build release), `wasmFeatures.physics2d=true`, `/wasm-physics/hyperion_core.wasm [200]` |

Console e rete: **0 errori WebGPU, 0 errori JS, 0 eccezioni WASM**. Unico 404 osservato: `/favicon.ico`.

---

## 4. Argomenti di Mutazione (Nuovi Test & Guardie)

1. **`crates/hyperion-core/src/lib.rs` (`cmd_scratch_initial_cap_reserve_and_clamped_process`):** se `engine_init()` non pre-allocasse almeno `65,536` byte in `CMD_SCRATCH` o se `engine_cmd_scratch_reserve` non crescesse a `>= 131,072` byte restituendo un puntatore valido, le asserzioni di capacità fallirebbero subito; se `engine_process_cmd_scratch` non clampasse `byte_len` a `CMD_SCRATCH.len()`, `u32::MAX` causerebbe un OOB slice panic.
2. **`crates/hyperion-core/src/lib.rs` (`physics_configure_returns_u32_one_or_zero`):** qualsiasi inversione di `1`/`0` o ritorno errato su `NaN`/`units_per_meter <= 0` fa fallire le asserzioni `u32`.
3. **`crates/hyperion-core/src/lib.rs` (`snapshot_c_abi_roundtrip`):** se `engine_snapshot_create` non popolasse `SNAPSHOT_BUF`, o `engine_snapshot_alloc`/`restore` corrompessero il buffer o restituissero `1` su payload malformato, il round-trip o l'asserzione finale (`== 0`) fallirebbe.
4. **`ts/src/wasm-loader.test.ts` (`wrapWasmExports` & isolation):**
   - L'uso di `memory.grow(1)` dentro i mock di `engine_cmd_scratch_reserve` e `engine_snapshot_alloc` stacca immediatamente il precedente `ArrayBuffer`: qualsiasi caching anticipato di `memory.buffer` prima di `reserve()`/`alloc()` lancerebbe `TypeError: Cannot perform TypedArray.prototype.set on a detached ArrayBuffer`.
   - Rimuovere uno dei 3 parametri formali nel wrapper `engine_physics_configure` farebbe scendere `.length` sotto `3` e `featuresOf(wrapped).physics2d` diverrebbe `false`.
   - Il test di isolamento scansione `ts/src/**/*.ts` (non-test) fallirebbe immediatamente se venisse reintrodotto qualsiasi import a `hyperion_core.js`, `hyperion_core_bg.wasm` o a `wasm-glue-*.ts`.
5. **`ts/src/check-wasm-exports.test.ts` (`validateWasmExports`):** passare `imports` non vuoti o omettere `'memory'` dalle liste fa fallire il gate e produce errori espliciti.
6. **`ts/src/real-wasm.test.ts` (L2 reali su `.wasm`):**
   - `WebAssembly.Module.imports(mod)` verrebbe non vuoto se qualunque crate Rust introducesse shims `env`/`wbg`.
   - Inviare un pacchetto comandi da `72,000 B` (`> 65,536 B`) fallirebbe con dropped/rejected bytes o perdita entità se `engine_push_commands` non invocasse `engine_cmd_scratch_reserve` o leggesse un `ArrayBuffer` staccato.
   - `engine_physics_configure(0, NaN, 100) === false` fallirebbe con `0 !== false` se il wrapper booleano nel loader venisse omesso.
