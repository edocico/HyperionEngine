# Evidenza verifica Milestone `C11` — WebGPU Universale, Packaging npm Pubblico, Multi-Bundler & CI Multi-OS

- **Branch:** `feat/c11-webgpu-universal-packaging-ci` (da `master @ 0658f7a`)
- **Data:** 2026-12-20
- **Deviazioni da `hyperion-masterplan.md`:** **zero nuove deviazioni** (restano attive le sole decisioni già approvate dal proprietario: `5A` WebGPU-Only, `2` Protocollo Binario v2, `1` spawn default `'2d'`, `3` texture ibride 2-corsie, `4` plugin grafici Mode A, `5B` `physics: 'lite'`).
- **Vincoli invariati:** `ts/package.json` `dependencies` strettamente `{ "@webgpu/types": "^0.1.71" }` (zero dipendenze runtime npm; `typedoc@^0.28.20` solo in `devDependencies`), protocollo SSOT invariato (`MAX_COMMAND_TYPE = 149`, `top = 148`, `exports = 102`), 5 `.wasm` invariati al byte, Naga `32/32 valid` (`cull.wgsl` varianti subgroup validate su GPU reale).

## Commit sul branch

| Commit | Step | Descrizione |
|---|---|---|
| `d4e6d39` | `C11.1` | `feat(c11): fallback per-bucket storage offset senza indirect-first-instance` |
| `eb4faac` | `C11.2` | `feat(c11): subgroups multi-width in cull.wgsl e feature detection reale webgpuInWorker` |
| `bd404b0` | `C11.3` | `feat(c11): packaging npm pubblico, conditional exports node/browser, 7 subpath modulari e SSR` |
| `a6faa9b` | `C11.4` | `test(c11): smoke test 6 bundler (Vite/Webpack/Rollup/esbuild/Next.js/Vanilla) e 3 check GPU live` |
| `64d6460` | `C11.5` | `docs(c11): README, CHANGELOG, CONTRIBUTING, TypeDoc/cargo doc, deployment-guide Tauri v2 e 3 esempi standalone` |
| `0e0a24e` | `C11.6` | `ci(c11): workflow multi-OS Linux/macOS/Windows, Node 20/22/24, naga pinnato, Playwright E2E WebGPU e tracking size/bench` |
| `1fc68f4` | `C11.6` | `fix(c11): isola package.json di target/e2e-cache in e2e-webgpu.mjs e ci.yml` |

*(Segue il commit di chiusura `docs(c11)`.)*

## Risultati `scripts/preflight.sh --full` (`25/25 PASS`)

- **Rust `hyperion-core`:** `137` lib default (`190` w/ integration), `195` `physics-lite`, `365` `physics-2d`, `192` `dev-tools`, `380` `--all-features` (`clippy -D warnings`: `0` warning).
- **Rust `hyperion-audio`:** `9` test verdi (`clippy -D warnings`: `0` warning).
- **Vitest (`HYPERION_REQUIRE_REAL_WASM=1`):** **`174/174` file**, **`2,987 passed | 7 skipped (2,994)`**.
- **WASM (5 build release, 0 import):**
  - `core`: `133,398 B` raw / `49,081 B` (`47.93 KiB`) gzip (`<= 200 KiB`)
  - `core-dev`: `178,987 B` raw / `60,406 B` (`58.99 KiB`) gzip (opzionale)
  - `physics-lite`: `219,706 B` raw / `83,768 B` (`81.80 KiB`) gzip, delta `+34,687 B` (`<= 95 KiB` / delta `<= 40 KiB`)
  - `physics-2d`: `1,001,371 B` raw / `392,337 B` (`383.14 KiB`) gzip (`<= 400 KiB`)
  - `audio`: `57,398 B` raw / `24,830 B` (`24.25 KiB`) gzip (`<= 30 KiB`)
- **Packaging (`dist-lib` + `smoke-package.mjs`):** `ok: true`, `tarballBytes = 3,691,281 B`, `tarballFileCount = 421` (include `README.md`, `CHANGELOG.md`, `LICENSE`, 5 `.wasm`, `basis_transcoder.wasm`, browser+node+sourcemap+`.d.ts.map`).
- **WGSL (Naga `30.0.1`):** `32/32 valid (naga)` (`cull-atomic.wgsl`; le varianti `wg_sg_counter` e `subgroup_id` usano `enable subgroups;` non ancora supportato da Naga `30.0.1` e sono validate live su GPU in `c11-checks.ts`).
- **Protocollo SSOT:** `MAX_COMMAND_TYPE=149, top=148, exports=102`.

## Multi-Bundler, Esempi Standalone, Docs & Micro-Benchmark

- **`npm --prefix ts run test:bundlers`:** `ok: true`
  - **6 bundler:** `vite` (`wasmCount: 6`), `webpack5` (`outFiles: 1`), `rollup4` (`outFiles: 6`), `esbuild` (`outFiles: 9`), `nextjs` (`hasBuildId: true`), `vanillaEsm` (`checkedFiles: 11`).
  - **3 esempi standalone (`tsc --noEmit` strict senza `types` + `vite build`):** `game-arcade`, `canvas-editor`, `desktop-tauri` tutti `ok: true`.
  - *Nota warning non bloccante:* Webpack/Next.js emette warning `Critical dependency: the request of a dependency is an expression` per `new URL(..., import.meta.url)` / dynamic `import()` su `dist-lib/node/index.js` e `render-worker.js`; il build client e SSR completano con exit `0`.
- **Documentazione API:**
  - `npm --prefix ts run docs:rust`: exit `0`, **`0` warning** con `RUSTDOCFLAGS=-D warnings` (corretti 2 link rustdoc rotti in `crates/hyperion-core/src/components.rs:96`).
  - `npm --prefix ts run docs:ts`: TypeDoc `0.28.20` exit `0`, `0` errori (`54` warning su simboli interni/link non esportati → `ts/docs-api/index.html`).
- **`node scripts/track-size-and-bench.mjs --check` (`docs/benchmarks/baseline.json`, Node `v24.24.0`, `darwin-arm64`):**
  - `core_10k_60ticks`: `10,000` entità, `60` tick, `55.619 ms` totali (`0.927 ms/tick`, ceiling `25 ms/tick`), hash **`0xf42d1517543b082`**.
  - `physics_lite_10k_60ticks`: `10,000` entità, `60` tick, `56.299 ms` totali (`0.9383 ms/tick`, ceiling `40 ms/tick`), hash **`0xf42d1517543b082`**.

## Verifica Live Chrome Apple Metal-3 (`node scripts/e2e-webgpu.mjs --full-matrix`)

Adapter su tutti e 7 gli URL: **`apple / metal-3 / 0x0000, subgroups 32-32`** (`target/gpu-check/c11-chrome-metal3.json`, `ok: true`).

| URL | Mode | `physicsBackend` | `Rendering FX` | `Debug Tools` | `Lifecycle` | `2D Twins` | `Physics` | Fail / Fatal / PageErr / `wsCloses` |
|---|---|---|---|---|---|---|---|---|
| `?mode=B&bench` | `B` | `none` | **`18/18`** | `11/11` | `9/9` | `6/7 · 1 skip` | — | `0 / 0 / 0 / []` |
| `?mode=C&bench` | `C` | `none` | **`18/18`** | `11/11` | `9/9` | **`7/7`** | — | `0 / 0 / 0 / []` |
| `?mode=A&bench` | `A` | `none` | **`18/18`** | `11/11` | `9/9` | `6/7 · 1 skip` | — | `0 / 0 / 0 / []` |
| `?mode=auto&bench` | `A` | `none` | **`18/18`** | `11/11` | `9/9` | `6/7 · 1 skip` | — | `0 / 0 / 0 / []` |
| `?physics&mode=B&bench` | `B` | `2d` | **`18/18`** | `11/11` | `9/9` | `6/7 · 1 skip` | — | `0 / 0 / 0 / []` |
| `?physics&mode=A&bench` | `A` | `2d` | **`18/18`** | `11/11` | `9/9` | `6/7 · 1 skip` | — | `0 / 0 / 0 / []` |
| `?physics&mode=B` | `B` | `2d` | — | — | — | — | **`13/14 · 1 skip`** | `0 / 0 / 0 / []` |

- **Negative check `WebGpuUnavailableError` (`navigator.gpu = undefined`):** `ok: true`, `hasHyperion: false`, overlay: `"WebGpuUnavailableError: WebGPU is not supported in this environment (navigator.gpu is unavailable). Pass { headless: true } for simulation-only execution."`.

## Verifica Live Safari / WebKit `27.3` Apple Metal-3 (`safaridriver`)

Server Vite `:5173` (`Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp`), `Version/27.3 Safari/605.1.15` (`target/gpu-check/c11-safari-metal3.json`).

| URL | Mode effettivo | `transport` | `probeWebGpuInWorker()` | `Rendering FX` | `C11:` check | Note |
|---|---|---|---|---|---|---|
| `?mode=auto&bench` | **`A`** *(senza UA sniff!)* | `sab` | `true` | `17/18` cold → **`18/18` re-run** | **3/3 `✓`** | `b0=(1,0,0) b1=(0,1,0) b2=(1,1,1) ring=(1,0.498,0) valErr=none`; `subgroupMin=32 subgroupMax=32 [atomic:OK, wg_sg_counter:OK, subgroup_id:OK]`; `caps.webgpuInWorker=true probe=true headless.hasRenderer=false`. Al primo run cold `C4: RenderTarget (RTT)` ha fallito transitoriamente, passando subito al re-run (`rttCenter=0.050, 0.352, 0.847`). |
| `?mode=B&bench` | `B` | `sab` | `true` | **`18/18`** | **3/3 `✓`** | `0` fail, `0` skip, `setupMs=4536`, `initErrs=[]`. |

## Matrice Hardware & Piattaforme (Copertura Trasparente)

| Target | Stato | Dettagli / Comando di verifica |
|---|---|---|
| **macOS Apple Metal-3 — Chrome** | **Verificato live** | `node scripts/e2e-webgpu.mjs --full-matrix` (`7/7` URL verdi, `Rendering FX 18/18`, `Physics 13/14 · 1 skip`, `negativeNoWebGpu ok: true`) |
| **macOS Apple Metal-3 — Safari/WebKit `27.3`** | **Verificato live** | `safaridriver` (`?mode=auto&bench` -> Mode `A` reale, `3/3` `C11:` `✓`, `18/18` al re-run; `?mode=B&bench` -> `18/18` primo run) |
| **Linux `ubuntu-latest` (Node 20/22/24, 6 bundler, docs, Playwright SwiftShader, size/bench)** | **Automatizzato in CI** | `.github/workflows/ci.yml` (in attesa di esecuzione su GitHub Actions dopo il push) |
| **macOS `macos-latest` (Rust/WASM/preflight --full)** | **Automatizzato in CI** | `.github/workflows/ci.yml` (in attesa di esecuzione su GitHub Actions dopo il push) |
| **Windows `windows-latest` (Rust/WASM/Binaryen/preflight --full)** | **Automatizzato in CI** | `.github/workflows/ci.yml` (in attesa di esecuzione su GitHub Actions dopo il push) |
| **Windows D3D12 (Chrome / Edge)** | **NON eseguito (hardware esterno)** | Su PC Windows: `node scripts/e2e-webgpu.mjs --full-matrix` — atteso `ok: true`, `0` fail, `Rendering FX 18/18` |
| **Firefox WebGPU** | **NON eseguito (browser assente)** | Aprire `http://localhost:5173/?mode=B&bench` e verificare tab `Rendering FX` (`18/18`, in particolare `C11:` fallback/subgroups) |
| **Android ASTC** | **NON eseguito (hardware esterno)** | Verificare compressione `astc-4x4-unorm`, `cull.wgsl` subgroups Qualcomm/Mali (`wg_sg_counter`), `Rendering FX 18/18` |
| **iOS Safari** | **NON eseguito (hardware esterno)** | Verificare `Rendering FX 18/18`, `probeWebGpuInWorker()` e Audio unlock su dispositivo reale |
| **Electron desktop** | **NON eseguito (binario assente)** | Verificare config in `docs/deployment-guide.md` (`Electron 33+`) con `contextIsolation: true`, `sandbox: true` |
| **Tauri v2 desktop (`cargo tauri dev/build`)** | **Frontend verificato, shell nativa NON eseguita** | Frontend di `examples/desktop-tauri` verificato (`tsc --noEmit` + `vite build`); eseguire `cd examples/desktop-tauri && npm run tauri:dev` su macchine con CLI Tauri v2 + WebView2/WKWebView/WebKitGTK |
