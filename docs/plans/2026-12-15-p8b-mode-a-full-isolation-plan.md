# Piano Esecutivo Milestone 11 (`P8b`): RenderWorker Command Channel, Trasporto Diretto ECS→Render e Parità Completa Mode A

**Stato:** **COMPLETATO** (`master` @ `2653f23`, branch `feat/p8b-mode-a-full-isolation` @ `aeab4b8`, 2026-12-15; evidenze in [`docs/plans/assets/2026-12-15-p8b/README.md`](assets/2026-12-15-p8b/README.md))  
**Riferimento roadmap:** [`2026-12-07-post-round-architectural-roadmap.md` §P8b](file:///home/edoardo/Code/HyperionEngine/docs/plans/2026-12-07-post-round-architectural-roadmap.md#L252-L261)  
**Autorità:** `hyperion-masterplan.md` — il completamento di `P8b` chiude la deviazione temporanea `P8a` ripristinando `ExecutionMode.FullIsolation` (`A`) come default su `'auto'` con supporto WebGPU in Worker.

## Decisioni architetturali

1. **Trasporto diretto `ECS Worker -> Render Worker` + `SharedRenderState` SAB a doppio buffer:**
   - `ecsWorker` trasferisce `WorkerRenderState` (`full`/`scatter`/`unchanged`/empty) direttamente a `renderWorker` su `MessageChannel` (`port1 -> port2`) e riceve i buffer riciclati (`recycle`) direttamente indietro (`port2 -> port1`) senza passare dal thread principale.
   - Il thread principale legge `latestRenderState` (`SystemViews`, `picking`, `LightingAPI.groups`, `audio`) a zero copie SoA da un `SharedArrayBuffer` a doppio buffer (`ts/src/shared-render-state.ts`) espandibile dinamicamente fino a `maxEntities`.
2. **RenderWorker Command Channel tipizzato governato da `protocol/protocol.json` (`P5` SSOT):**
   - `protocol.json` dichiara i 24 comandi in ingresso e i 13 eventi in uscita del `RenderWorker`; `scripts/gen-protocol.mjs` genera `RENDER_WORKER_COMMANDS` / `RENDER_WORKER_EVENTS` e i tipi union in `ts/src/render-worker-protocol.ts` hanno assert esaustivi compile-time.
3. **Parità funzionale completa su Mode A:**
   - Sincronizzazione `Camera.viewProjection`, `ImmediateState`, `SelectionManager` (tramite callback di variazione), post-FX (`Bloom`, `Outlines`, `PostProcessing`, `LightingQuality`), `ParticleSystem`, `recompileShader`, profiling GPU, probe dev (`probe`, `readEntityTransforms`, `readTransparentSort`), errori GPU non catturati (`gpuErrorWitness`), overlay debug (`physics-debug`, `bounds-visualizer`) e heartbeat `HEARTBEAT_W2_OFFSET` su `WorkerSupervisor`.
   - `RemoteTextureMirror` lato main thread per query sincrone (`getTextureInfo`, `compressionFormat`, `textureTiers`, `tierUtilization`, `textureLayerCounts`) più `TextureManager.loadTextureFromBitmap` come fallback automatico sul main thread se `createImageBitmap` non fosse disponibile nel worker.
   - Risoluzione esplicita dei path relativi texture (`resolveWorkerAssetUrl`), viewport tracking tramite `Hyperion.viewportSize` (poiché `canvas.width/height` sul DOM restano congelati dopo `transferControlToOffscreen`), timeout RPC configurabile e reject pulito su `destroy()` / `device-lost`.
4. **Matrice di verifica:** TDD (RED → GREEN), `fnm exec --using=24 bash scripts/preflight.sh --full` (16/16), prova WebGPU live su AMD Phoenix1 (`?mode=A&bench`, `?mode=auto&bench`, `?physics&mode=A`, `?mode=B&bench`, `?mode=C&bench`) e smoke test live del pacchetto npm impacchettato (`P9`).
