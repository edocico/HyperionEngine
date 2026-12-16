# Evidenze Verifica GPU & Suite Completa — Milestone `C2` (`feat/c2-loop-interpolation-ecs-readback`)

- **Data:** `2026-12-16`
- **Hardware / Driver:** Apple M2 (macOS), WebGPU via `chrome-devtools-gpu`: `[Hyperion] WebGPU adapter: apple / metal-3 / 0x0000, subgroups 32-32`
- **Branch / Head verificato:** `feat/c2-loop-interpolation-ecs-readback` (`18f2a94` con tutte le modifiche C2.1–C2.6)

---

## 1. Riepilogo Harness WebGPU Reale (`http://localhost:5173`)

Tutte e 6 le configurazioni dell'harness sono passate su adattatore hardware Apple Metal-3 con **0 errori di applicazione**, `timedOut: false`, `window.__viteWsCloses: []` e unico HTTP `404` su `favicon.ico`:

| Configurazione URL | Mode effettivo | Adapter WebGPU | Esito Tab (Passed / Skip / Pending / Fail) | Dettagli chiave |
|---|---|---|---|---|
| `/?mode=B&bench` | `B` | `apple / metal-3 / 0x0000, subgroups 32-32` | **75 passed, 2 skipped, 4 pending, 0 failed** | Lighting `19/19`, 2D Twins `6/7 (1 skip)`, Primitives `15/16 (1 skip)`, Input `2/6 (4 pending)` |
| `/?mode=C&bench` | `C` | `apple / metal-3 / 0x0000, subgroups 32-32` | **76 passed, 1 skipped, 4 pending, 0 failed** | Lighting `19/19`, 2D Twins `7/7`, Primitives `15/16 (1 skip)`, Input `2/6 (4 pending)` |
| `/?mode=A&bench` | `A` | `apple / metal-3 / 0x0000, subgroups 32-32` | **75 passed, 2 skipped, 4 pending, 0 failed** | Mode A full isolation worker + GPU probe/rpc verdi |
| `/?mode=auto&bench` | `A` | `apple / metal-3 / 0x0000, subgroups 32-32` | **75 passed, 2 skipped, 4 pending, 0 failed** | Selezione automatica Mode `A` confermata su macOS |
| `/?physics&mode=A` | `A` (`physics2d: true`) | `apple / metal-3 / 0x0000, subgroups 32-32` | **84 passed, 3 skipped, 4 pending, 0 failed** | Tab `Physics`: **9/10 passed · 1 skipped** (`Physics debug lines` atteso su release) |
| `/?physics&mode=B` | `B` (`physics2d: true`) | `apple / metal-3 / 0x0000, subgroups 32-32` | **84 passed, 3 skipped, 4 pending, 0 failed** | Tab `Physics`: **9/10 passed · 1 skipped** |

Nota diagnostica su `Physics` check #10 (`Gravity and units`): su RAF reale (`120 Hz` ProMotion), la derivata seconda discreta `(y[t+2] - 2*y[t+1] + y[t]) / dt^2` assume pose di tick esatte (`alpha = 1.0`), mentre C2 abilita l'interpolazione sub-tick di default; il check ora disabilita temporaneamente `engine.interpolation = false` attorno al campionamento e la ripristina nel blocco `finally`.

---

## 2. Probe GPU Live `C2` (`/?mode=B&bench`, target `scene-hdr`)

Misurazioni eseguite tramite `window.__hyperion.debug.probe({ target: 'scene-hdr', ... })`:

| Verifica `C2` | Coordinate mondo | Valore misurato `scene-hdr` (linear f16) | Esito atteso |
|---|---|---|---|
| Clear background (`scene-hdr`) | `[-4, 3]` | `[0.0670166, 0.0670166, 0.0670166, 1]` | Sfondo clear standard `0.067` |
| Cascata `alpha`: `root.alpha(0.5)` + `child.alpha(0.5)` -> `eff_alpha = 0.25` su fondo `0.5335` | `[-4, 0]` | `[0.6499023, 0.6499023, 0.6499023, 1]` | `0.5335 * 0.75 + 0.25 = 0.6501` (Δ ≤ 0.0002 f16) |
| Cascata `visible(false)` sul padre (`root`) | `[-4, 0]` | `[0.0670166, 0.0670166, 0.0670166, 1]` | Padre e figlio nascosti (`RENDER_META_HIDDEN_BIT`) |
| Ripristino `root.visible(true)` | `[-4, 0]` | `[0.6499023, 0.6499023, 0.6499023, 1]` | Ripristino senza perdita dello stato locale |
| Trasformazione affine 2D `skew(Math.atan(1), 0)` | `[5.5, 0.8]` / `[3.2, 0.8]` | Hit `[1, 1, 1, 1]` / Miss `[0.0670166, ...]` | Taglio affine corretto su y = +0.8 |
| `root.despawnRecursive()` (`child.alive === false`) | `[-4, 0]` | `[0.0670166, 0.0670166, 0.0670166, 1]` | Rimozione subtree + slot + reset rendering |
| `engine.renderMode = 'on-demand'` + `requestRender()` | API facade | `renderMode === 'on-demand'` | Transizione e frame su richiesta OK |

---

## 3. Risultati `scripts/preflight.sh --full` (`16/16` PASS)

- **Rust `hyperion-core` (nessuna feature):** `134` unit + `9` (`verify_2d`) + `19` (`verify_findings`) + `11` (`verify_hier`) + `1` (`verify_reuse`) + `7` (`verify_ring`) + `6` (`verify_snapshot`) = **187 test verdi** (`0` failed, `1` ignored `bench_100k`)
- **Rust `--features physics-2d`:** `208` unit + `9 + 19 + 11 + 80 + 10 + 7 + 8` = **352 test verdi** (`0` failed, `1` ignored)
- **Rust `--features dev-tools`:** `136` unit + `9 + 19 + 11 + 1 + 7 + 6` = **189 test verdi** (`0` failed, `1` ignored)
- **Rust `--all-features`:** `211` unit + `9` (`verify_2d`) + `4` (`verify_determinism`) + `19` (`verify_findings`) + `11` (`verify_hier`) + `88` (`verify_physics`) + `10` (`verify_reuse`) + `7` (`verify_ring`) + `8` (`verify_snapshot`) = **367 test verdi** (`0` failed, `1` ignored)
- **Clippy (`--all-features --all-targets -- -D warnings`):** **0 warning**
- **WASM `core` release (`ts/wasm/hyperion_core.wasm`):** `raw = 130,768 B`, `gzip = 48,386 B` (< `200 KB`), `exports = 67`, `imports = 0`
- **WASM `physics-2d` release (`ts/wasm-physics/hyperion_core.wasm`):** `raw = 827,344 B`, `gzip = 326,762 B` (< `400 KiB`), `exports = 82`, `imports = 0`
- **TypeScript (`npx tsc --noEmit`):** **0 errori**
- **Vitest (`142` file, inclusi L2 WASM reale + `c2-loop-readback-hierarchy.test.ts`):** **2,730 passed, 7 skipped, 0 failed**
- **Vite build & packaging (`test:pack-smoke`):** `ok: true`, `tarballBytes = 1,171,944 B` (`123` file)
- **WGSL Naga validation (`validate-wgsl-naga.mjs`):** **25/25 valid (naga)**
- **Protocol SSOT (`check-protocol-drift.sh`):** `MAX_COMMAND_TYPE = 132, top = 131, exports = 87` (commands = `68`)
