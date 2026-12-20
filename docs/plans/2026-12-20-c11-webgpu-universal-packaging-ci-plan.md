# Piano Esecutivo — Milestone `C11`: WebGPU Universale, Packaging npm Pubblico, Multi-Bundler & CI Multi-OS

- **Branch:** `feat/c11-webgpu-universal-packaging-ci` (da `master @ 0658f7a`)
- **Roadmap:** [`docs/plans/2026-12-15-competitive-readiness-roadmap.md`](2026-12-15-competitive-readiness-roadmap.md)
- **Data:** 2026-12-20
- **Prerequisiti completati:** `C0`–`C10`
- **Vincoli invariati:** zero dipendenze runtime npm (`ts/package.json` `dependencies` strettamente `{ "@webgpu/types": "^0.1.71" }`), zero modifiche ABI Rust/WASM (`MAX_COMMAND_TYPE = 149`, `top = 148`, `exports = 102`, dimensioni dei 5 `.wasm` invariate al byte), zero modifiche ai kernel shader di `naga` (Naga `32/32 valid`; varianti subgroup di `cull.wgsl` validate live su GPU Apple Metal-3). **Zero nuove deviazioni da `hyperion-masterplan.md`** (Decisione `5A` WebGPU-Only già approvata in `C0`).

---

### `C11.1` — Fallback Per-Bucket Storage Offset senza `indirect-first-instance`
- [x] `ts/src/capabilities.ts`, `ts/src/render/passes/cull-pass.ts`, `ts/src/render/passes/forward-pass.ts`, `ts/src/render/passes/outline-pass.ts`, `ts/src/renderer.ts`: `alignBucketRegionStride()`, `firstInstance = 0` per i bucket opachi `0..11` (preservando `i * regionStride` sui bucket trasparenti `12..23` per `transparent-gather.wgsl`), bind group per-bucket con offset storage allineato a `minStorageBufferOffsetAlignment` (`>= 256 B`).
- [x] Test unitari in `capabilities.test.ts`, `cull-pass.test.ts`, `forward-pass.test.ts`, `outline-pass.test.ts`.
- [x] Commit `d4e6d39`: `feat(c11): fallback per-bucket storage offset senza indirect-first-instance`.

### `C11.2` — Subgroups Multi-Width in `cull.wgsl` & Feature Detection Reale `webgpuInWorker`
- [x] `ts/src/shaders/cull.wgsl`, `ts/src/render/passes/cull-pass.ts`, `ts/src/renderer.ts`: `MAX_SUBGROUPS = 64u` (`[4, 128]`), 3 varianti (`atomic`, `wg_sg_counter` + `subgroupBroadcastFirst`, `@builtin(subgroup_id)` / `@builtin(num_subgroups)`).
- [x] `ts/src/capabilities.ts`, `ts/src/hyperion.ts`, `ts/src/index.ts`: rimozione UA sniff `/Chrome|Edg/`, aggiunta `probeWebGpuInWorker()` empirica (abilita Mode A su Safari e macOS Tauri WKWebView).
- [x] Test unitari in `capabilities.test.ts` e `cull-pass.test.ts`.
- [x] Commit `eb4faac`: `feat(c11): subgroups multi-width in cull.wgsl e feature detection reale webgpuInWorker`.

### `C11.3` — Packaging npm Pubblico, Conditional Exports, 7 Subpath Modulari & SSR
- [x] `ts/package.json`: rimosso `"private": true`, aggiunti `repository`/`homepage`/`bugs`/`keywords`/`publishConfig`, `"sideEffects": false`, `"engines": { "node": ">=20" }`, conditional exports `browser`/`node`, 7 subpath modulari (`./physics`, `./physics-lite`, `./basis`, `./lighting`, `./audio`, `./replay`, `./debug`), `./asset-pipeline`, 5 export `./wasm*`.
- [x] `scripts/build-lib.mjs`, `ts/src/platform-io.ts`, `ts/src/platform-io.browser.ts`, `ts/tsconfig.lib.json`, `ts/src/subpaths/*.ts`, `ts/LICENSE`, `ts/src/ssr-safety.test.ts`, `ts/src/package-exports.test.ts`: dual-pass browser/node ESM con sourcemap e `declarationMap`, zero `node:*` nei bundle browser, guardie SSR (`GameLoop`, `ProfilerOverlay`, `ecsInspectorPlugin`, `cloneCanvasForFallback`, `detectCapabilities`).
- [x] Commit `bd404b0`: `feat(c11): packaging npm pubblico, conditional exports node/browser, 7 subpath modulari e SSR`.

### `C11.4` — Smoke Test 6 Bundler & 3 Check GPU Live
- [x] Fix `scripts/smoke-package.mjs:511` (`engine.stats.tickCount`), `ts/src/demo/c11-checks.ts` (7 campi `GPURenderState` mancanti + guardie DOM), `ts/src/demo/rendering-fx.test.ts` (18 check).
- [x] `scripts/smoke-bundlers.mjs`: rimosso `--prefer-offline`, isolato `next-app` con `typescript`/`@types/react`/`@types/react-dom`/`@types/node` in `target/bundler-smoke-cache` evitando l'auto-install distruttivo di Next.js 15 sui symlink `@scope`.
- [x] Verificati tutti e 6 i bundler (`vite`, `webpack5`, `rollup4`, `esbuild`, `nextjs`, `vanillaEsm`) + `scripts/preflight.sh`.
- [x] Commit `a6faa9b`: `test(c11): smoke test 6 bundler (Vite/Webpack/Rollup/esbuild/Next.js/Vanilla) e 3 check GPU live`.

### `C11.5` — Documentazione Pubblica, TypeDoc + `cargo doc`, `deployment-guide.md` & 3 Esempi Standalone
- [x] Fix link rustdoc rotti in `crates/hyperion-core/src/components.rs:96` (`cargo doc -D warnings` pulito).
- [x] Aggiunto `typedoc@^0.28.20` (solo `devDependencies`), `ts/typedoc.json`, `README.md`/`ts/README.md`, `CHANGELOG.md`/`ts/CHANGELOG.md`, `CONTRIBUTING.md`, `docs/deployment-guide.md` aggiornato (Cargo puro / 5 WASM / Mode B-Transferable / `COEP: credentialless` / Decisione `5A` / Electron 33+ / Tauri v2).
- [x] `scripts/smoke-package.mjs` e `ts/src/package-exports.test.ts` estesi per `README.md`/`CHANGELOG.md`/`LICENSE`/`typedoc.json`.
- [x] Creati i 3 esempi standalone: `examples/game-arcade`, `examples/canvas-editor`, `examples/desktop-tauri` (con scaffold Tauri v2 `src-tauri/`).
- [x] Verificati `docs:rust`, `docs:ts`, `test:pack-smoke`, `test:bundlers` (`6/6` bundler + `3/3` esempi `ok: true`) e `scripts/preflight.sh`.
- [x] Commit `64d6460`: `docs(c11): README, CHANGELOG, CONTRIBUTING, TypeDoc/cargo doc, deployment-guide Tauri v2 e 3 esempi standalone`.

### `C11.6` — CI Multi-OS, Playwright E2E WebGPU & Tracking Size/Benchmark
- [x] `.gitattributes` (LF enforcement + regole binarie) e `cygpath -m` in `scripts/check-protocol-drift.sh`.
- [x] `scripts/track-size-and-bench.mjs` + `docs/benchmarks/baseline.json` (`core` `0.927 ms/tick`, `physics-lite` `0.9383 ms/tick`, hash identico `0xf42d1517543b082`).
- [x] `scripts/e2e-webgpu.mjs` + cache `target/e2e-cache/package.json` isolata (`1fc68f4`).
- [x] `.github/workflows/ci.yml`: `validate-matrix` (`ubuntu-latest`/`macos-latest`/`windows-latest`, `naga-cli` `30.0.1` pinnato con cache, `binaryen` per OS), `node-compat` (Node `20`/`22`), `multi-bundler`, `docs`, `e2e-webgpu` (`xvfb-run` SwiftShader), `workflow_dispatch`.
- [x] Commit `0e0a24e` + fix `1fc68f4`.

### `C11.7` — Verifica Live Chrome & Safari Apple Metal-3, Docs, Preflight Finale, Merge & Push
- [x] Verifica live Chrome Apple Metal-3 (`e2e-webgpu.mjs --full-matrix`): `7/7` URL verdi (`Rendering FX: 18/18`, `Physics: 13/14 · 1 skip`, `negativeNoWebGpu: ok: true`, `0` errori WebGPU/`LeakDetector`).
- [x] Verifica live Safari/WebKit `27.3` (`safaridriver`): Mode **`A`** attivata su `?mode=auto&bench` senza UA sniff (`probeWebGpuInWorker: true`), `Rendering FX: 18/18` su `?mode=B&bench` e `3/3` `C11:` verdi anche in Mode A (`1` fail transitorio cold su `C4: RenderTarget (RTT)` al primo run, passato `18/18` al re-run immediato).
- [x] Report evidenza [`docs/plans/assets/2026-12-20-c11-webgpu-universal-packaging-ci/README.md`](assets/2026-12-20-c11-webgpu-universal-packaging-ci/README.md) con matrice hardware esplicita.
- [x] `CLAUDE.md`, `MEMORY.md`, roadmap aggiornati, preflight finale, commit `docs(c11)`, merge `--no-ff` su `master` e push.
