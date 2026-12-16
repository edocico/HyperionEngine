# Evidenze verifica GPU & Preflight — Milestone C1 (`Multi-Instance Pulito, Protocollo v2 & Trasporto Zero-Alloc`)

- **Data:** 2026-12-16
- **Branch:** `feat/c1-multi-instance-protocol-v2` (da `master @ 4c0e365`; ultimo commit codice `27288b9`)
- **Piano di riferimento:** [`docs/plans/2026-12-16-c1-multi-instance-protocol-v2-plan.md`](../../2026-12-16-c1-multi-instance-protocol-v2-plan.md)
- **Hardware / Adattatore WebGPU:** Apple Silicon / Metal 3 (`apple / metal-3 / 0x0000`, `subgroups 32-32`), browser headless `chrome-devtools-gpu` su Vite dev server (`http://localhost:5173`, `anti-reload-init.js` attivo, `window.__viteWsCloses = []` su tutte le navigazioni).

---

## 1. Suite automatica completa (`caffeinate -dimsu bash scripts/preflight.sh --full`)

Esito: **16/16 PASS** (durata ~45s, zero errori, zero warning Clippy):

1. `[01]` Rust default: `113` unit + `47` integration (`9 + 19 + 11 + 1 + 7`) = **`160` passed** (`1` `#[ignore]` `bench_100k`).
2. `[02]` Rust `--features physics-2d`: `180` unit + `136` integration (`9 + 19 + 11 + 80 + 10 + 7`) = **`316` passed** (`1` `#[ignore]`).
3. `[03]` Rust `--features dev-tools`: `127` unit + `53` integration (`9 + 19 + 11 + 1 + 7 + 6`) = **`180` passed** (`1` `#[ignore]`).
4. `[04]` Rust `--all-features`: `201` unit + `156` integration (`9 + 4 + 19 + 11 + 88 + 10 + 7 + 8` su 8 file `verify_*.rs`) = **`357` passed** (`1` `#[ignore]`).
5. `[05]` `cargo clippy --all-features --all-targets -- -D warnings`: **0 warning**.
6. `[06]`–`[07]` WASM core release: **`71,740 B` raw** (`27,021 B` gzip `< 200 KB`), `53` export, `0` import.
7. `[08]`–`[09]` WASM physics release: **`759,333 B` raw** (`302,076 B` gzip `< 400 KiB`), `68` export, `0` import.
8. `[10]` Gate export WASM: **`PASS`** (`core=53`, `physics=68`, `imports=0`).
9. `[11]` TypeScript type-check (`tsc --noEmit`): **0 errori**.
10. `[12]` Vitest (`HYPERION_REQUIRE_REAL_WASM=1`): **`141` file, `2711` passed | `7` skipped (`2718` totali)** — inclusi i 3 test di stress multi-instance & high-throughput in `ts/src/c1-multi-instance-stress.test.ts` (2 `Renderer` isolati, 2 istanze reali `Hyperion` WASM con burst da `100.000` `SpawnEntity` su ring buffer da `2 MB` + cap `MAX_GPU_ENTITIES`, burst `10.000` op + `RenderStateShadow` scatter coalescing + `CameraSyncRing` wrap 64 frame + `ImmediateState 2.0`).
11. `[13]` Vite build harness: compilazione pulita (`engine-worker 31.23 kB`, `render-worker 339.48 kB`).
12. `[14]` Packaging (`build:lib` + `test:pack-smoke`): **`ok: true`** (`tarballBytes: 1108415`, `tarballFileCount: 123`).
13. `[15]` Validazione WGSL Naga: **`25/25` shader validi**.
14. `[16]` Drift protocollo SSOT: **`OK: Rust <-> TS <-> WGSL`** (`MAX_COMMAND_TYPE=63`, `top=62`, `exports=80`).

---

## 2. Harness WebGPU live su Apple Metal (6 URL / 3 modalità + Physics)

Tutte le 6 combinazioni sono state eseguite con cache disabilitata (`ignoreCache: true`) e script di intercettazione HMR (`window.__viteWsCloses === []` verificato su ciascuna). Nota sui log console attesi: l'unico `[error]` osservato è il `404` benigno di Vite su `/favicon.ico`, e l'unico `[warn]` del runtime è `[Hyperion] WASM rejected/dropped ring commands: rejectedCommands=1, droppedCommandBytes=0.` emesso intenzionalmente dal test di overflow capacità nel tab `Lifecycle`. Nessun errore WebGPU, JS o `LeakDetector`.

| URL | Primitives | Scene Graph | Input | Audio | Particles | Rendering FX | Lighting | Debug Tools | Lifecycle | 2D Twins | Physics | Failed |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `?mode=A&bench` | `15/16 · 1 skipped` | `5/5` | `2/6` (`4 ⏳`) | `4/4` | `4/4` | `7/7` | `19/19` | `6/7 · 1 skipped` | `6/6` | `6/7 · 1 skipped` | — | **0** |
| `?mode=auto&bench` *(risolve `A`)* | `15/16 · 1 skipped` | `5/5` | `2/6` (`4 ⏳`) | `4/4` | `4/4` | `7/7` | `19/19` | `6/7 · 1 skipped` | `6/6` | `6/7 · 1 skipped` | — | **0** |
| `?mode=B&bench` | `15/16 · 1 skipped` | `5/5` | `2/6` (`4 ⏳`) | `4/4` | `4/4` | `7/7` | `19/19` | `6/7 · 1 skipped` | `6/6` | `6/7 · 1 skipped` | — | **0** |
| `?mode=C&bench` | `15/16 · 1 skipped` | `5/5` | `2/6` (`4 ⏳`) | `4/4` | `4/4` | `7/7` | `19/19` | `6/7 · 1 skipped` | `6/6` | `7/7` | — | **0** |
| `?physics&mode=A` | `15/16 · 1 skipped` | `5/5` | `2/6` (`4 ⏳`) | `4/4` | `4/4` | `7/7` | `19/19` | `6/7 · 1 skipped` | `6/6` | `6/7 · 1 skipped` | `9/10 · 1 skipped` | **0** |
| `?physics&mode=B` | `15/16 · 1 skipped` | `5/5` | `2/6` (`4 ⏳`) | `4/4` | `4/4` | `7/7` | `19/19` | `6/7 · 1 skipped` | `6/6` | `6/7 · 1 skipped` | `9/10 · 1 skipped` | **0** |

In `?mode=B&bench` al termine del run su tutti i tab: `window.__hyperion.stats` ha registrato `fps: 119`, `tickCount: 1453`, `overflowCount: 0`, `frameTimeAvg: 8.37 ms`.

---

## 3. Verifica multi-instance live su due `<canvas>` WebGPU simultanei

Su browser reale (`apple / metal-3 / 0x0000`) sono state istanziate contemporaneamente **due istanze `Hyperion.create` in Mode C** (`eA` con `powerPreference: 'low-power'`, `eB` con `powerPreference: 'high-performance'`, ciascuna con propri Worker, Worker WASM e `OffscreenCanvas` `128x128` e camera ortografica `20x20`):

- **`eA.recompileShader('quad', ...)`** ha sostituito `quad_shade` su `eA` con `vec4f(0.0, 1.0, 0.25, 1.0)`:
  - `eA.debug.probe({ target: 'scene-hdr', world: [[0, 0]] })` → **`[[0, 1, 0.25, 1]]`** (quad verde hot-reloaded).
  - `eB.debug.probe({ target: 'scene-hdr', world: [[0, 0]] })` → **`[[1, 1, 1, 1]]`** (quad bianco originale intatto, zero cross-talk di stato globale / `ShaderRegistry`).
- Statistiche su entrambe le istanze: `entityCount: 1`, `tickCount: 4`, `overflowCount: 0`, `rejectedCommands: 0`, `droppedCommandBytes: 0`.
- Cleanup con `eA.destroy()` / `eB.destroy()` completato senza errori WebGPU, JS o di console.
