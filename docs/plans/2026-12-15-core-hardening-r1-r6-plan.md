# Piano Esecutivo Hardening Core & Performance Batch (`R1`–`R6`)

**Stato:** Completato (mergiato su `master` `--no-ff`, branch `feat/core-hardening-r1-r6` @ `1e9644c`, evidenza in `docs/plans/assets/2026-12-15-core-hardening-r1-r6/README.md`)  
**Riferimento:** Backlog tecnico verificato su codice reale in [`round-pending-decisions.md`](file:///home/edoardo/Code/HyperionEngine/docs/handoff/claude-memory/round-pending-decisions.md)  
**Autorità:** `hyperion-masterplan.md` — **0 deviazioni** (nessuna nuova deviazione introdotta).

## Interventi Inclusi

1. **`R2` — `WorkerSupervisor` tick-aware & `onWorkerTimeout`:**
   - Elimina i falsi warning `Worker 1 heartbeat timeout` prima di `engine.start()` o in pausa controllando W1 solo quando sono stati inviati tick o ci sono tick in volo (`w1Expected`), e W2 solo a pagina visibile (`w2Expected: document.visibilityState !== 'hidden'`).
   - Espone `onWorkerTimeout?: (workerId: 1 | 2) => void` in `HyperionConfig`, rimuovendo gli ultimi due `TODO(Phase 5)` in `ts/src/worker-bridge.ts`.
2. **`R3` — `powerPreference` in `HyperionConfig` (`Mode A/B/C`):**
   - Propaga `powerPreference?: 'low-power' | 'high-performance'` a `acquireWebGpuDevice()` / `navigator.gpu.requestAdapter(...)` su Main Thread (`Mode B/C`), pre-check `Mode A` e `RenderWorker` (`prepare`).
3. **`R5` — `AudioManager.state`, pre-gesture suspend guard & first-gesture unlock:**
   - Espone `state: AudioContextState | 'uninitialized'`, evita `ctx.suspend()` prima del primo gesto (`state !== 'running'`) risolvendo il blocco WebKit, e registra unlock automatico sul primo `pointerdown`/`keydown`/`touchstart` quando nasce `suspended`.
4. **`R4` — Hardening Lighting:**
   - Rifiuto in Rust (`CommandType::SetLightFlags`, ignorando `light_type > 4`) + guard `kind > SPRITE` in `light-accum.wgsl`.
   - `bufferScale` reale (`(0, 1]`) in `LightingQuality` via `scaledResolution` (`sdf-geometry.ts`, `LightGroupsPass`, `LightAccumStage`, `LightingAPI`), rimuovendo `'bufferScale'` da `unsupportedLightingQuality()`.
   - Scratch buffer riusabili + stable LSD radix sort / insertion sort `<= 64` in `orderLights()` (`light-groups.ts`) con 0 allocazioni per frame.
5. **`R6` — `Segment` Collider 2D end-to-end:**
   - `CommandType::CreateSegmentCollider` (`59`, 16 B `[ax, ay, bx, by]`) in `protocol/protocol.json` SSOT, `PendingCollider` (`shape_type = 3`) in `physics.rs` (creazione, validazione lunghezza > 0, HSNP v4 snapshot serialize/restore compatibile con 0/1/2), `EntityHandle.collider('segment', { ax, ay, bx, by, ... })` + `SUPERSEDES` in `backpressure.ts`.
6. **`R1` — SDF Lighting `r32uint` (4 B/texel) + Seed `r8unorm` (1 B/texel) + `prepare()` zero-alloc:**
   - `SDF_SEED_FORMAT = 'r8unorm'`, `SDF_FORMAT = 'r32uint'` con bit-packing `(inside | valid<<1 | x<<2 | y<<17)` e distanza intera esatta senza quantizzazione `f16` fino a 32767 px.
   - Riuso buffer scratch grow-only in `SdfChainStage.prepare()`, `LightAccumStage.prepare()`, `OccluderSeedStage.prepare()`.

## Matrice di Verifica
- TDD (`RED -> GREEN`) + benchmark GPU prima/dopo (`light-groups/seed`, `light-groups/sdf`, `light-groups/accum`) su AMD Phoenix1 (`chrome-devtools-gpu`).
- `fnm exec --using=24 bash scripts/preflight.sh --full` (`16/16` gate).
- Verifica GPU completa su `?mode=A&bench`, `?mode=auto&bench`, `?physics&mode=A`, `?mode=B&bench`, `?mode=C&bench`, `bufferScale: 1.0`, e consumer impacchettato `P9` (`:5174`, 0 `Worker 1 heartbeat timeout`).
