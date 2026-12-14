# Evidenze P3 — `HyperionStore`, Eliminazione Colli di Bottiglia CPU/RAM, HSNP v4 & Modularizzazione Core Rust

**Data:** 2026-12-14  
**Branch:** `feat/p3-hyperion-store`  
**Scope:** Milestone 6 (`P3`) secondo [roadmap post-round](../../2026-12-07-post-round-architectural-roadmap.md) e [piano P3](../../2026-12-14-p3-hyperion-store-plan.md).

---

## 1. Rimozione di `hecs` (`cargo tree --no-default-features`)

`cargo tree -p hyperion-core --no-default-features` conferma **zero** occorrenze di `hecs`, `hashbrown`, `foldhash` o `spin` nelle dipendenze runtime del build core (solo `bytemuck v1.25.2`, `glam v0.33.2`, `wasm-bindgen v0.2.126`):

```text
hyperion-core v0.1.0 (/home/edoardo/Code/HyperionEngine/crates/hyperion-core)
├── bytemuck v1.25.2
│   └── bytemuck_derive v1.11.0 (proc-macro)
├── glam v0.33.2
│   └── bytemuck v1.25.2 (*)
└── wasm-bindgen v0.2.126
```

---

## 2. Dimensione Binari WASM (Prima vs Dopo P3)

Confronto tra baseline P4 su `master` e output release post-P3 (`wasm-opt -O3 --strip-debug --enable-simd` via `scripts/preflight.sh --full`):

| Artefatto | Raw Prima | Raw Dopo (`ts/wasm*`) | Delta Raw | Gzip Prima | Gzip Dopo | Delta Gzip |
|---|---:|---:|---:|---:|---:|---:|
| Core (`hyperion_core_bg.wasm`) | `206.92 kB` | `56,249 B` (`56.25 kB`) | **-72.8%** | `71.97 kB` | `21,767 B` (Vite: `21.98 kB`) | **-69.5%** |
| Physics (`wasm-physics`) | `894.50 kB` | `726,319 B` (`726.32 kB`) | **-18.8%** | `345.42 kB` | `288,179 B` (Vite: `289.43 kB`) | **-16.2%** |

Rimossi anche i 5 export WASM morti (`engine_render_state_{count,ptr,f32_len}`, `engine_gpu_depths_{ptr,f32_len}`): `check-wasm-exports` verifica `core=45 exports`, `physics=60 exports`.

---

## 3. Benchmark 100k Entità (`--release`, Linux x86_64)

Comando: `cargo test -p hyperion-core --release --test bench_100k -- --ignored --nocapture`

| Metrica | Prima P3 (`hecs` + `RenderState`) | Dopo P3 (`HyperionStore`) | Delta / Speedup |
|---|---:|---:|---:|
| `BENCH_100K_START_RSS_KIB` | `3,220 KiB` | `3,220 KiB` | — |
| `BENCH_100K_SPAWN_MS` (100k entità) | `68.984 ms` | `12.428 ms` | **5.55× più veloce (-82.0%)** |
| `BENCH_100K_STATIC_FRAME_MS` (0 dirty) | `3.454 ms` | `0.000 ms` (<1 µs) | **O(1) skip** |
| `BENCH_100K_MOVING10_FRAME_MS` (10% in movimento) | `5.842 ms` | `0.547 ms` | **10.68× più veloce (-90.6%)** |
| `BENCH_100K_HIER_FRAME_MS` (1.000 alberi × 100 nodi, 10% radici mobili) | `33.283 ms` | `0.461 ms` | **72.20× più veloce (-98.6%)** |
| `RSS_AFTER_FLAT_KIB` | `75,856 KiB` | `39,480 KiB` | **-48.0% RAM** |
| `RSS_AFTER_STATIC_KIB` | `63,864 KiB` | `39,480 KiB` | **-38.2% RAM** |
| `RSS_AFTER_MOVING10_KIB` | `65,436 KiB` | `39,716 KiB` | **-39.3% RAM** |
| `RSS_AFTER_HIER_KIB` | `88,276 KiB` | `42,868 KiB` | **-51.4% RAM** |

---

## 4. Verifica WebGPU Live — AMD Phoenix1 (`amd / rdna-3`)

Hardware rilevato in tutte le sessioni: `amd / rdna-3, subgroups 32-64` (`Cull: atomic path`), eseguito su Chrome (`chrome-devtools-gpu`) con initScript combinato (`anti-reload-init.js` + `powerPreference: 'low-power'`) contro Vite dev server avviato dopo l'ultima build WASM e la semplificazione di `scatter.wgsl`. Zero errori WebGPU/WGSL/JS in console (solo 404 benigno su `/favicon.ico`).

| URL Harness | Esito Totale | Dettagli Chiave | Falliti | Errori WebGPU/JS |
|---|---|---|---:|---:|
| `http://localhost:5173/?mode=auto&bench` | **72/79 passed** | 3 skipped (`Primitives`, `Debug Tools`, `2D Twins`), 4 Input `⏳` | `0` | `0` |
| `http://localhost:5173/?mode=C&bench` | **73/79 passed** | `2D Twins 7/7 passed` (Format-1 `scatter.wgsl`), 2 skipped, 4 Input `⏳` | `0` | `0` |
| `http://localhost:5173/?mode=A&bench` | **17/79 passed** | 58 skipped (Mode A offscreen), 4 Input `⏳` | `0` | `0` |
| `http://localhost:5173/?physics&mode=B` | **81/89 passed** | `Physics 9/10 passed` (1 skipped release debug lines), 4 skipped tot., 4 Input `⏳` | `0` | `0` |

---

## 5. Riepilogo Cambiamenti Principali di Correttezza & Protocollo

- **Store unificato SoA (`store.rs`, `dirty_tracker.rs`, `entity_map.rs`):** 6 colonne GPU native + gerarchia intrusiva O(1) con `parent_ext`/`first_child_ext`/`next_sibling_ext`/`prev_sibling_ext`, `BitSet` con `trailing_zeros()`, staging cache riutilizzabile sempre in **Format 1** (rimosso Format 0 in Rust e `ts/src/shaders/scatter.wgsl`).
- **Disaccoppiamento Fisica (`physics.rs`, `physics_commands.rs`):** handle e pending maps (`BTreeMap<u32, ...>`) spostati in `HyperionPhysicsWorld`; aggiunti `set_next_kinematic_rotation` nei Pass 2b e Pass 3 e specchio 3D `Rotation` nel Pass 2b; eliminati i `CommandBuffer` `hecs`.
- **HSNP v4 (`engine/snapshot.rs`):** snapshot deterministico ordinato per `ext_id`, bit `21 = BoundsOverride` (`Hidden` mantiene bit `20`), `up` + `up_explicit` nel blocco `CharacterController` (35 B/CC), trailer v4 da 57 B (`ambient_light` 16 B + `lighting_backend` 1 B) con validazione finita e retrocompatibilità v1..=v4.
- **Debug Inspector TLV `1..=22`:** allineamento completo tra `engine/debug.rs` e `ts/src/debug/tlv-parser.ts` con guardie strette di lunghezza payload (zero `RangeError`).
- **Suite automatiche:** `scripts/preflight.sh --full` verde (15/15 step; Rust 4 matrici feature + Clippy 0 warning; Vitest `131/131` file, `2455` passati, `7` skipped; Naga WGSL `25/25`; sync protocollo `MAX_COMMAND_TYPE=59, top=58`).
