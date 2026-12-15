# Evidenze Milestone 10 (`P9`): Governance Documentale & Packaging npm / `.d.ts`

**Branch:** `feat/p9-docs-governance-packaging` (commit verificato `c365a39`, base `master` `1cbef93`)  
**Piano esecutivo:** [`2026-12-15-p9-docs-governance-packaging-plan.md`](../../2026-12-15-p9-docs-governance-packaging-plan.md)

## 1. Governance documentale e pinning Node 24

- `PLAN_DOC_SYNC.md` archiviato in `docs/archive/PLAN_DOC_SYNC.md` con banner storico.
- `PROJECT_ARCHITECTURE.md` snellito a 89 righe in italiano (tabella di governance + 7 sezioni architetturali ad alto livello, senza contatori volatili).
- Aggiunto `.nvmrc` nella root del repository (`24`) e guardia esplicita Node 24 in `scripts/preflight.sh` (testata anche sotto Node v26 di sistema: uscita con codice `1` e messaggio operativo `fnm exec --using=24`).

## 2. Packaging ESM, `.d.ts`, `exports` map e plugin Vite

- `scripts/build-lib.mjs`: build esbuild a 2 passaggi con worker/chunk browser ESM separati (`index.js` `182K`, `engine-worker`, `render-worker`), target Node `asset-pipeline.js`, binari separati `dist-lib/wasm/core.wasm` (`57,823 B`), `dist-lib/wasm/physics.wasm` (`728,949 B`), `dist-lib/vendor/basis_transcoder.wasm`, `LICENSE` e controlli di integrità (niente WASM inlinati in data URI, niente `.accept(`, niente raw `.wgsl?raw`, niente path assoluti `"/assets/`).
- `ts/tsconfig.lib.json` + `/// <reference types="@webgpu/types" preserve="true" />` in `ts/src/index.ts`: emissione di `dist-lib/types/index.d.ts` con tipi GPU (`RenderPass`, `FrameState`, `ResourcePool`) preservati senza richiedere `"types": ["@webgpu/types"]` manuale nel consumer.
- Aggiunto plugin `hyperionVite()` in `ts/src/asset-pipeline/vite-plugin.ts` (esportato da `./asset-pipeline`) e `locateFile: () => basisWasmUrl` in `ts/src/basis-transcoder.ts`.
- `ts/package.json`: `license: "MIT"`, `files: ["dist-lib/"]`, `exports` per `.`, `./asset-pipeline`, `./wasm`, `./wasm-physics`, `@webgpu/types` spostato in `dependencies`.

## 3. Validazione `preflight.sh --full` e smoke consumer esterno (`c365a39`)

Comando: `fnm exec --using=24 bash scripts/preflight.sh --full` -> **exit `0` (`16/16` step PASS)**:

- **Rust test (`cargo test`):**
  - `[01]` default (`none`): `101 + 45 = 146` (+1 ignored)
  - `[02]` `physics-2d`: `164 + 126 = 290` (+1 ignored)
  - `[03]` `dev-tools`: `115 + 50 = 165` (+1 ignored)
  - `[04]` `all-features`: `184 + 144 = 328` (+1 ignored)
  - `[05]` `cargo clippy --all-targets`: 0 warning
- **WASM & exports:**
  - Core `57,823 B` (`22,109 B` gzip, 49 export, 0 import)
  - Physics `728,949 B` (`291,824 B` gzip, 64 export, 0 import)
  - `check:wasm-exports`: PASS
- **TypeScript & harness:**
  - `tsc --noEmit`: PASS
  - Vitest: `135/135` file, `2,505` passed, `7` skipped (`2,512` totali)
  - Harness `vite build`: PASS
- **Packaging `[14]` (`build:lib` + `scripts/smoke-package.mjs`):**
  - Tarball `npm pack`: `1,041,015 B`, `117` file (nessun `src/`, `*.test.*`, `*.fixture.*`, `demo/`, `wasm-glue-*`, `sfx/`, `textures/`)
  - Consumer esterno `tsc --noEmit` strict (senza `@webgpu/types` manuale): PASS
  - Consumer esterno Node 24 ESM: boot `core` + `physics` e verifica `ERR_PACKAGE_PATH_NOT_EXPORTED` su path non esportati: PASS
  - Consumer esterno `vite build`: emessi chunk e asset `core-DgcntLEf.wasm`, `physics-CPe2eTD5.wasm`, `basis_transcoder-CdrOy9YX.wasm`, `engine-worker-HP1PxoG7.js`, `render-worker-fgTRu9_m.js`, `wasm-asset-core-3ULIyvkN.js`, `wasm-asset-physics-Czu1vXSj.js`
- **Shader & protocollo:**
  - `[15]` Naga WGSL: `25/25` validi
  - `[16]` Protocollo: `MAX_COMMAND_TYPE=59, top=58, exports=76`

## 4. Verifica WebGPU live su GPU reale (AMD Phoenix1) del consumer impacchettato

Browser headless con `chrome-devtools-gpu` su preview Vite del consumer esterno generato da `smoke-package.mjs --keep-tmp`:

- **Adapter & path:** `[Hyperion] WebGPU adapter: amd / rdna-3, subgroups 32-64`, `[Hyperion] Cull: atomic path`
- **Risultato `window.__smokeRun()`:**
  - `crossOriginIsolated`: `true`
  - `mode`: `"B"`
  - `memoryStats`: `wasmHeapBytes = 1245184`, `gpuBufferBytes = 231748`, `entityMapUtilization = 0.0009765625`, `tierUtilization = [0, 0, 0, 0]`
  - `physFeatures`: `physics2d = true`, `devTools = false`, `physicsDebug = false`
- **Errori console/WebGPU:** 0 errori Engine/WebGPU (solo 404 standard per `favicon.ico`).
