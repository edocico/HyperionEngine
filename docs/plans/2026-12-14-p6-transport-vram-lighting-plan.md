# Piano Esecutivo Milestone 9 (`P6`): Ripensamento del Trasporto Dati — Pooled Zero-Churn, Scatter Universale, VRAM Dinamica e Lighting `O(L+O+R)`

**Stato:** In corso (branch `feat/p6-transport-vram-lighting`, base `master` `8460f11`)  
**Riferimento roadmap:** [`2026-12-07-post-round-architectural-roadmap.md` §P6](file:///home/edoardo/Code/HyperionEngine/docs/plans/2026-12-07-post-round-architectural-roadmap.md#L217-L235)  
**Autorità:** `hyperion-masterplan.md` (nessuna nuova deviazione introdotta da P6; resta invariato il default Mode B di `P8a` fino a `P8b`).

---

## Obiettivo e Criteri d'Uscita

Eliminare i tre principali colli di bottiglia di scalabilità residui (trasporto CPU ↔ Worker ↔ GPU a 12,8 MB/frame, VRAM statica allocata per 100k entità anche per scene minuscole, e scansione CPU lineare `O(N)` del lighting):

1. **Fase 6c (`O(L+O+R)` Lighting):** indici compatti `gpu_light_slots`, `gpu_occluder_slots`, `gpu_receiver_slots` + `lighting_index_generation` mantenuti in `O(1)` in `HyperionStore` ed esposti via C-ABI puro (`7` nuovi export core SSOT); `deriveLightGroups` itera in `O(L + O + R)` invece di `O(N)` su 100k entità quando gli indici sono presenti (fallback invariato per compatibilità test/caller).
2. **Fase 6b (VRAM Dinamica & Bucket Streamlining):**
   - Rimozione dei 4 bucket morti `Light2D` (`TOTAL_DRAW_BUCKETS: 28 → 24`, `OPAQUE_DRAW_BUCKETS: 14 → 12`, `FIRST_TRANSPARENT_ARG: 14 → 12`, `DRAWABLE_PRIM_TYPES = 6`), con skip esplicito di `Light2D` in `cull.wgsl`.
   - Buffer GPU entità (`renderer.ts`, `CullPass`, `SelectionManager`, `TransparentSortPass`, `TransparentSortProbe`) dimensionati dinamicamente su `config.maxEntities` (Modi A, B, C).
   - Allocazione **lazy** di `selection-mask` (al primo `enableOutlines()`) e delle strutture di `TransparentSortPass` (`sort-keys-a`, `sort-keys-b`, `sort-vals-a`, `sort-hist`, `transparent-order`) al primo frame con `transparentCount > 0`, usando `params.cap` dinamico in `transparent-gather.wgsl` e `transparent-sort.wgsl`.
   - `memoryStats` reale (`gpuBufferBytes` e `wasmHeapBytes`) nei Modi A, B e C.
3. **Fase 6a (Trasporto Pooled Zero-Churn & `ScatterPass` Universale):**
   - `ArrayBufferPool` in-house (bucketing potenza-di-2 con cap di memoria/count) e ring di riciclo `{ type: 'recycle', buffers }` cross-thread.
   - `RenderStateShadow` persistente grow-only che supporta frame `'full'`, `'scatter'` e `'unchanged'` (0 byte su frame statici!), proteggendo `SystemViews`, picking, audio, particle system e `ImmediateState` (patch/restore non distruttivo), con promozione a `'full'` upload su coalescing multi-delta prima del consumo GPU (prevenzione data race in `scatter.wgsl`).
   - Eliminazione delle allocazioni per-frame anche in `CullPass`, `ScatterPass` (BindGroup caching) e `ForwardPass`.
   - Abilitazione di `ScatterPass` su **tutti e 3 i modi A, B e C** e rimozione del ramo statico full upload in `renderer.ts` su frame `'unchanged'`.

---

## Ordine di Esecuzione e Verifica

1. **Step 0:** Pulizia branch mergiato `feat/p5b-pure-c-abi-wasm`, creazione branch `feat/p6-transport-vram-lighting` e commit piano.
2. **Step 1 (Fase 6c):** Test TDD RED → GREEN su `HyperionStore`, export C-ABI + `protocol.json`, `deriveLightGroups` `O(L+O+R)` con test di parità bit-esatta + argomento di mutazione.
3. **Step 2 (Fase 6b):** Streamlining bucket `28 → 24`, WGSL dynamic `cap` + Naga validation, lazy `selection-mask` e `TransparentSortPass`, `maxEntities` dinamico su A/B/C, zero-alloc in `CullPass`/`ScatterPass`/`ForwardPass`, `memoryStats` reale + argomento di mutazione.
4. **Step 3 (Fase 6a):** `ArrayBufferPool`, `RenderStateShadow`, delta protocol in `engine-worker-runtime.ts` / `worker-render-state.ts` / `worker-bridge.ts` / `render-worker-runtime.ts`, skip upload in `renderer.ts`, patch/restore `ImmediateState`, aggiornamento `twin-2d.ts` per verificare scatter anche in Mode B + test TDD/race/stress + argomento di mutazione.
5. **Step 4:** `scripts/preflight.sh --full` (15/15), benchmark comparativi (VRAM 1k vs 100k, churn/transfer, `deriveLightGroups` 100k), verifica live GPU AMD Phoenix1 su `?mode=auto&bench`, `?mode=C&bench`, `?mode=A&bench`, `?physics&mode=B` + test live `maxEntities: 1024`, e report in `docs/plans/assets/2026-12-14-p6/README.md`.
6. **Step 5:** Aggiornamento `CLAUDE.md` e `.claude/agents/protocol-sync-checker.md`, preflight finale, merge `--no-ff` su `master`, closeout roadmap/`MEMORY.md`, e push bounded.
