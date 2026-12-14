# Milestone 9 (P6) — Evidenze di Preflight, Benchmark e Verifica GPU

- **Branch:** `feat/p6-transport-vram-lighting` (da `master @ 8460f11`)
- **Commit implementativi:**
  - `ba34f46` — `feat(p6c): indici compatti lighting in Rust/WASM e deriveLightGroups O(L+O+R)`
  - `140599e` — `feat(p6b): snellimento bucket GPU, VRAM dinamica da maxEntities, allocazioni lazy e memoryStats`
  - `eb8d0e1` — `feat(p6a): trasporto zero-churn pooled, RenderStateShadow e ScatterPass universale su Modi A/B/C`
- **Hardware GPU verificato:** `amd / rdna-3, subgroups 32-64` (AMD Phoenix1 iGPU su Linux/Vulkan, Chrome headless/GPU MCP; fallback cull path `atomic`, poiche `subgroups 32-64` non e fissato a 32 lane)

---

## 1. Pipeline di Validazione (`scripts/preflight.sh --full`)

Comando eseguito (con Node 24 via `fnm exec --using=24`):

```bash
fnm exec --using=24 bash scripts/preflight.sh --full
```

Esito: **exit 0 — 15/15 step verdi**:

| Step | Controllo | Risultato |
|---|---|---|
| `[01]` | `cargo test -p hyperion-core` (no default features) | OK (`101` unit + `45` [`9+19+8+1+8`] integration = `146`, `1` ignored) |
| `[02]` | `cargo test -p hyperion-core --features physics-2d` | OK (`164` unit + `126` [`9+19+8+72+10+8`] integration = `290`, `1` ignored) |
| `[03]` | `cargo test -p hyperion-core --features dev-tools` | OK (`115` unit + `50` [`9+19+8+1+8+5`] integration = `165`, `1` ignored) |
| `[04]` | `cargo test -p hyperion-core --all-features` | OK (`184` unit + `144` [`9+4+19+8+80+10+8+6`] integration = `328`, `1` ignored) |
| `[05]` | `cargo clippy --all-features --all-targets -- -D warnings` | OK (0 warning) |
| `[06]` | `build:wasm:release` | OK (`57.823 B` raw, `22.109 B` gzip, `49` exports, `0` imports) |
| `[07]` | Gate WASM `< 200 KB` | OK (`22 KB` gzip PASS) |
| `[08]` | `build:wasm:physics:release` | OK (`728.947 B` raw, `291.82 KB` gzip, `0` imports) |
| `[09]` | Check export WASM (`scripts/check-wasm-exports.mjs`) | OK (`core` e `physics`) |
| `[10]` | `npx tsc --noEmit` + `vitest run` (TS suite completa) | OK (`134/134` file, `2501` passed, `7` skipped) |
| `[11]..[13]` | Pack smoke, `vite build` + check asset WASM in `ts/dist/` | OK (`143` moduli, `index-BHlZinVR.js 401.01 kB`) |
| `[14]` | Validazione Naga WGSL (attivi + composti + `cull-atomic`) | OK (`25/25 valid`, inclusi `scatter.wgsl`, `transparent-gather.wgsl`, `transparent-sort.wgsl`) |
| `[15]` | Sync protocollo Rust <-> TS <-> WGSL (`check-protocol-drift.sh`) | OK (`MAX_COMMAND_TYPE=59`, `top=58`, `exports=76`) |

---

## 2. Benchmark CPU, Memoria VRAM e Trasporto (Misurati)

Misurazioni eseguite tramite esecuzione reale dei moduli `deriveLightGroups`, `captureRenderState`, `ArrayBufferPool`, `RenderStateShadow` e calcolo/rilevazione diretta `gpuBufferBytes` / `memoryStats`:

### 2.1 `deriveLightGroups` — `O(L + O + R)` su `100.000` entita (`50` luci, `200` occluder, `1.000` receiver)

| Percorso | Media CPU / frame (100 iterazioni) | Speedup |
|---|---:|---:|
| Full scan `0..100_000` (senza indici compatti) | `0.3840 ms` | `1.0x` |
| Indici compatti (`lightSlots` + `occluderSlots` + `receiverSlots`) | `0.0138 ms` | **`27.8x`** |

### 2.2 Impronta VRAM dinamica (`gpuBufferBytes`) in funzione di `maxEntities`

| `maxEntities` | Base calcolata idle (`renderer + CullPass + ScatterPass`) | Live `Hyperion.create` dopo `start()` (`AMD Phoenix1`, Mode B) | Note |
|---:|---:|---:|---|
| `1024` | `230.016 B` (`0.219 MiB`) | **`231.748 B`** (`wasmHeapBytes = 1.245.184 B`) | Include uniform buffer `1.732 B` allocati dai pass base; `< 1 MB` verificato |
| `10.000` | `2.240.640 B` (`2.137 MiB`) | **`2.242.372 B`** | `selection-mask` e `TransparentSortPass` restano lazy / `4 B` placeholder finche non servono |
| `100.000` | `22.400.640 B` (`21.363 MiB`) | `~24.1 MiB` post-harness 10 tab | Con `outlines` + `TransparentSortPass` attivi post-tab: `25.310.876 B` (Mode B), `25.313.120 B` (Mode C), `24.910.612 B` (Mode A) |

### 2.3 Trasporto delta + `ArrayBufferPool` su `10.000` entita (`120` frame steady-state)

| Scenario | Byte baseline (Frame 0 `full`) | Media byte trasferiti / frame (`1..120`) | Riduzione | Pool hit rate |
|---|---:|---:|---:|---:|
| Frame statici (`0%` dirty, `unchanged`) | `2.097.152 B` | **`0 B/frame`** | `100%` (`0` buffer trasferiti) | n/a (`0` allocazioni) |
| Frame delta (`1%` dirty = `100` entita, `scatter`) | `2.097.152 B` | **`16.896 B/frame`** | **`~99.2%`** | **`99.2%`** (`238` hit / `2` miss iniziali) |

---

## 3. Verification Harness Live su Hardware WebGPU (`AMD Phoenix1`)

Eseguito sul dev server `vite --port 5173 --strictPort` via `chrome-devtools-gpu` con `tab-runner.js` e adattatore `amd / rdna-3, subgroups 32-64`:

| URL harness | Tab totali | Pass / Skip / Pending / Failed | Evidenze chiave (`2D Twins`, scatter, `device-lost`, errori WebGPU) |
|---|---:|---|---|
| `http://localhost:5173/?mode=B&bench` | 10 | **`72` passed / `3` skipped / `4` pending (`Input`) / `0` failed** (`79` tot.) | `2D Twins`: `6/7 passed · 1 skipped` — **`12 frames, 4 via scatter (Mode B); worst GPU/CPU difference 0.0e+0`**. 0 errori WebGPU, 0 `device-lost`, `viteWsCloses: []` |
| `http://localhost:5173/?mode=C&bench` | 10 | **`73` passed / `2` skipped / `4` pending (`Input`) / `0` failed** (`79` tot.) | `2D Twins`: `7/7 passed` — **`12 frames, 3 via scatter (Mode C); worst GPU/CPU difference 0.0e+0`**. 0 errori WebGPU, 0 `device-lost`, `viteWsCloses: []` |
| `http://localhost:5173/?mode=A&bench` | 10 | **`17` passed / `58` skipped / `4` pending (`Input`) / `0` failed** (`79` tot.) | Adapter worker verificato `amd / rdna-3, subgroups 32-64`; rendering e `memoryStats.gpuBufferBytes` (`24.910.612 B`) riportati via `gpu-stats`. 0 errori WebGPU, 0 `device-lost` |
| `http://localhost:5173/?physics&mode=B` | 11 | **`81` passed / `4` skipped / `4` pending (`Input`) / `0` failed** (`89` tot.) | Tab `Physics`: `9/10 passed · 1 skipped` (`Physics debug lines` skippato su build `release`). 0 errori WebGPU, 0 `device-lost` |

> **Nota sui 404 console:** ogni caricamento segnala un singolo `Failed to load resource: 404` standard dell'harness (risorsa assente/favicon o check negativo), zero errori JS non gestiti e zero WebGPU validation error in tutte e 4 le configurazioni.
