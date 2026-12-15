# Piano Esecutivo Milestone 10 (`P9`): Governance Documentale & Packaging npm / `.d.ts`

**Stato:** **COMPLETATO** (branch `feat/p9-docs-governance-packaging` @ `69fbab3`, merge `--no-ff` su `master` @ `c6d0443`, evidenze [`docs/plans/assets/2026-12-15-p9/README.md`](assets/2026-12-15-p9/README.md))  
**Riferimento roadmap:** [`2026-12-07-post-round-architectural-roadmap.md` §P9](file:///home/edoardo/Code/HyperionEngine/docs/plans/2026-12-07-post-round-architectural-roadmap.md#L238-L249)  
**Autorità:** `hyperion-masterplan.md` (nessuna nuova deviazione introdotta da P9; resta invariato il default Mode B di `P8a` fino a `P8b`).

---

## Obiettivo e Criteri d'Uscita

Eliminare il drift documentale residuo (`PLAN_DOC_SYNC.md` e `PROJECT_ARCHITECTURE.md` fermo a Phase 0–8), rendere esplicito e verificato il pinning di Node 24 in tutto il repository e trasformare `ts/` in un pacchetto librario ESM + `.d.ts` pulito per consumatori esterni e per il futuro Game Kit:

1. **Step 1 (Governance Documentale & Pinning Node 24):**
   - Archiviazione di `PLAN_DOC_SYNC.md` in `docs/archive/PLAN_DOC_SYNC.md` con banner storico.
   - Riscrittura snella (~220–280 righe) di `PROJECT_ARCHITECTURE.md` come panoramica architetturale ad alto livello priva di contatori volatili (numeri di test, dimensioni in byte, file tree ridondanti), allineata allo stato reale post-P3/P4/P5/P5b/P6/P7/P9 e con tabella esplicita delle fonti di verità (`hyperion-masterplan.md`, `protocol/protocol.json`, `CLAUDE.md`, `scripts/preflight.sh`, `PROJECT_ARCHITECTURE.md`).
   - Aggiunta di `.nvmrc` nella root (`24`) allineato a `.node-version` e `ts/.nvmrc`, più check rapido di Node 24 e commento SSOT aggiornato in `scripts/preflight.sh`.
2. **Step 2 (Packaging ESM, `.d.ts`, `exports` Map & `hyperionVite()` — TDD RED → GREEN):**
   - Configurazione library build in `ts/vite.lib.config.ts` (`dist-lib/` con entry `index` e `asset-pipeline`, worker ESM, `wasm/core.wasm`, `wasm/physics.wasm`, `LICENSE`, nessun devdefine `__DEV__` inline).
   - Dichiarazioni `.d.ts` pulite via `ts/tsconfig.lib.json` (`dist-lib/types/`), includendo `/// <reference types="@webgpu/types" />` e i tipi `RenderPass`, `FrameState`, `ResourcePool` in `ts/src/index.ts`.
   - `ts/package.json` con `main`, `module`, `types`, `files`, `exports` (`.`, `./asset-pipeline`, `./wasm`, `./wasm-physics`), `@webgpu/types` promosso a `dependencies` (e `package-lock.json` sincronizzato offline), e plugin Vite `hyperionVite()` (COOP/COEP + `worker.format: 'es'` + `optimizeDeps.exclude`).
   - Path relocabile di `basis_transcoder.wasm` via `locateFile` + `import.meta.url` in `ts/src/basis-transcoder.ts`.
3. **Step 3 (Smoke Test Consumer Esterno & Preflight):**
   - Script `scripts/smoke-package.mjs` (`npm run test:pack-smoke`) che impacchetta `ts` con `npm pack`, verifica contenuto tarball (zero test/fixture/src/`wasm-glue-*`, nessuna duplicazione WASM), installa in progetto consumer esterno isolato e verifica `tsc --noEmit` strict, caricamento dual-WASM Node ESM (`core` + `physics`), rifiuto path interni (`ERR_PACKAGE_PATH_NOT_EXPORTED`) e `vite build`.
   - Integrazione in `scripts/preflight.sh --full`.
4. **Step 4 (Preflight Completo, Prova Live AMD Phoenix1 sul Consumer Impacchettato & Evidenze):**
   - `scripts/preflight.sh --full` verde su branch.
   - Verifica browser live su AMD Phoenix1 (`vite preview` sul consumer esterno impacchettato): `crossOriginIsolated === true` via `hyperionVite()`, `Hyperion.create({ maxEntities: 1024 })` in Mode B (`wasmHeapBytes > 0`, `gpuBufferBytes < 1 MB`), `loadEngineGlue('physics')` funzionante e zero errori WebGPU/console.
   - Report in `docs/plans/assets/2026-12-15-p9/README.md`.
5. **Step 5 (Docs, Merge `--no-ff`, Closeout `master` & Bounded Push):**
   - Aggiornamento `CLAUDE.md`, preflight finale `--full`, merge `--no-ff` su `master`, aggiornamento roadmap/`MEMORY.md`/piano, preflight su `master` e push bounded.
