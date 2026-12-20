# Evidenze Verifica — Milestone `C14` (`@hyperion/canvas-kit`, Framework Wrappers & Tech Showcase)

- **Branch:** `feat/c14-canvas-kit-wrappers-showcase`
- **Hardware locale:** macOS `arm64`, Chrome con WebGPU **`apple / metal-3`** (Mode `A`, `sab`)
- **Deviazioni da `hyperion-masterplan.md`:** **zero nuove deviazioni** (restano invariate le 5 deviazioni approvate `5A`, `2`, `1`, `3`, `4`).

## 1. Riepilogo Suite di Validazione

| Controllo | Comando | Esito misurato |
|---|---|---|
| Preflight completo | `bash scripts/preflight.sh --full` | **28/28 PASS** |
| Rust matrice feature + audio + Clippy | incluso in `preflight.sh --full` | `hyperion-core` 5 feature set + `hyperion-audio` OK, Clippy `0` warning (`-D warnings`) |
| 5 build WASM release + size/export gates | incluso in `preflight.sh --full` | Invariati: core `133,398 B`/`49,081 B` gz, dev `178,987 B`/`60,406 B` gz, lite `219,706 B`/`83,768 B` gz, physics `1,001,371 B`/`392,337 B` gz, audio `57,398 B`/`24,830 B` gz |
| Vitest `ts` (WASM reale) | `HYPERION_REQUIRE_REAL_WASM=1 npm test` | **`182/182` file, `3,028 passed \| 7 skipped (3,035)`** |
| Tarball `hyperion-engine` | `smoke-package.mjs` | **`3,857,755 B`, `447` file** |
| `@hyperion/game-kit` | build + Vitest + pack-smoke | **`6/6` file, `41/41 passed`**, tarball **`122,618 B`** (`16` dist files) |
| `@hyperion/canvas-kit` | build + Vitest + pack-smoke + Naga | **`7/7` file, `23/23 passed`**, `8` entrypoint, tarball **`81,546 B`** (`18` dist files, `0` runtime deps), Naga `infinite-grid-material.wgsl` **`1/1 valid`** |
| Framework Wrappers | build + Vitest (`react`/`svelte`/`vue`) | **`2/2`**, **`2/2`**, **`1/1` passed** (`@hyperion/react` `9,055 B`, `@hyperion/svelte` `4,418 B`, `@hyperion/vue` `7,278 B`) |
| Wrapper Real-Runtime Smoke | `node scripts/smoke-wrappers.mjs` | **`ok: true`** — **React 19 `<StrictMode>`** (`readyCount: 1`, `survivingCanvases: 1`, clean unmount), **Vue 3** (`mounted: true`, clean unmount), **Svelte 5** (compiler + action + store OK), `tsc --noEmit` strict + Vite build |
| Multi-Bundler & Examples | `npm --prefix ts run test:bundlers` | **`ok: true`** — `6/6` bundler (Vite 6, Webpack 5, Rollup 4, esbuild, Next.js 15, Vanilla ESM) + `6/6` esempi standalone (`game-arcade`, `canvas-editor`, `desktop-tauri`, `desktop-electron`, `platformer-vertical-slice`, `showcase`) + `3/3` wrapper |
| API Docs | `docs:ts` / `docs:rust` | TypeDoc **`0` errors** (`56` warnings preesistenti) / `cargo doc -D warnings` **`0` warnings** |
| Size & Bench Gate | `node scripts/track-size-and-bench.mjs --check` | **`ok: true`** — `core` `0.9558 ms/tick`, `physics-lite` `0.9892 ms/tick`, hash `0xf42d1517543b082` |
| Naga WGSL | incluso in `preflight.sh --full` | **`32/32 valid`** |
| Protocol SSOT | `check-protocol-drift.sh` | **`MAX_COMMAND_TYPE=149, top=148, exports=102`** |
| Harness WebGPU full-matrix | `node scripts/e2e-webgpu.mjs --full-matrix` | **`ok: true`** — **`7/7` URL** (`apple / metal-3`), `Rendering FX: 18/18`, `Lighting: 22/22`, `Lifecycle: 12/12`, `Debug Tools: 11/11`, `Physics: 13/14 · 1 skipped`, `negativeNoWebGpu: ok`, `0` errori fatali/pagina |

## 2. Verifica Live Tech Showcase (`scripts/e2e-showcase.mjs`)

Report grezzo: [`showcase-metal3.json`](showcase-metal3.json)

### Tab 1 — "Hyperion Canvas" (`#canvas`, Mode `A`, `sab`)
- Errori console/pagina: **`0`**
- **Infinite Grid WGSL Shader:** visibile su Apple Metal-3 con linee minori/maggiori e assi X (rosso) / Y (verde); toggle `lines <-> dots` OK
- **Transform Gizmo & Undo/Redo:** drag `-3.20 -> -1.70` (`movedDelta: 1.5`), Undo e Redo verificati (`undoCount: 1`)
- **CRDT Peer Sync:** nodo remoto `peer-note-1` aggiunto e convergito su `7` nodi locali / `7` remoti (`converged: true`), outline JFA remoto isolato dal gizmo locale
- **Export reali:** SVG `7,552` caratteri (`valid`), PDF `2,593 B` (`%PDF-1.4 ... %%EOF`), PNG `131,976 B` (magic bytes RFC 2083)
- **`+10K Stress`:** picco `10,033` entità con culling GPU, ripulite a `0`

![Hyperion Canvas su Chrome Apple Metal-3](hyperion-canvas-metal3.png)

### Tab 2 — "Swarm 100K" (`#swarm`, Mode `A`, `sab`)
- Entità attive: **`100,000`** (`8` predatori + `99,992` boid)
- Ring buffer overflows: **`0`**
- Errori console/pagina: **`0`**
- Benchmark su **120 frame consecutivi** (post-warmup):
  - **`avgFps: 60.01`**, **`minFps: 53.29`**
  - **`avgFrameMs: 16.66 ms`**, **`p95FrameMs: 17.31 ms`**, **`p99FrameMs: 17.70 ms`**
  - **Adaptive Tier:** **`ULTRA`**

![Swarm 100K su Chrome Apple Metal-3](swarm-100k-metal3.png)

## 3. Non verificato localmente
- Esecuzione binaria desktop nativa di `examples/desktop-electron` (`electron .`) e `examples/desktop-tauri` (`cargo tauri build`) — verificati build frontend Vite, `tsc --noEmit` strict e sintassi Node (`node --check` su `electron/main.cjs` e `electron/preload.cjs`).
- Hardware GPU diverso da macOS Apple Metal-3 (es. Windows D3D12, Linux Vulkan/AMD, Firefox WebGPU, Android/iOS).
