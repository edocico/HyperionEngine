# Piano Esecutivo — Milestone `C9`: Resilienza Runtime Completa & Non-SAB Worker Mode

- **Branch:** `feat/c9-resilience-non-sab` (da `master @ fb02693`)
- **Roadmap:** [`docs/plans/2026-12-15-competitive-readiness-roadmap.md`](2026-12-15-competitive-readiness-roadmap.md)
- **Data:** 2026-12-19
- **Prerequisiti completati:** `C0`–`C8`
- **Vincoli invariati:** zero dipendenze runtime npm, zero modifiche ABI Rust/WASM (`MAX_COMMAND_TYPE = 149`, `top = 148`, `exports = 102`, dimensioni dei 4 `.wasm` invariate al byte), zero modifiche WGSL (Naga `32/32 valid`). Nessuna nuova deviazione da `hyperion-masterplan.md` (`C9` chiude il Principio #3 — degradazione/recovery runtime worker e recovery trasparente `device.lost`, `hyperion-masterplan.md:57,72,122-125,232,248,991`).

---

### `C9.1` — Mode B-Transferable (Non-SAB Worker Mode) & Diagnostica `COEP: credentialless`
- [x] `ts/src/capabilities.ts`: rilevamento `webWorker` e `coepCredentiallessSupported`, `selectExecutionMode()` sceglie Mode B-Transferable quando `!sharedArrayBuffer && webWorker && webgpu`, helper `diagnoseCrossOriginIsolation()`, aggiornamento `logCapabilities()`.
- [x] `ts/src/types.ts`: tipi `WorkerTransport` (`'auto' | 'sab' | 'transferable'`) e `ActiveTransport` (`'sab' | 'transferable' | 'direct'`), validazione in `validateConfig()`.
- [x] `ts/src/engine-worker-runtime.ts`: supporto `transport: 'transferable'` senza `SharedArrayBuffer` (`commandBytes`/`commandByteLength` + `recycledCommandBuffers` su `tick`/`step-ticks`/`reset`/`snapshot-restore`).
- [x] `ts/src/worker-bridge.ts`: pool `commandSlabPool` (cap 8) + ring locale `ArrayBuffer` + fallback automatico in `createWorkerBridge`, proprietà `transport` su `EngineBridge`.
- [x] `ts/src/hyperion.ts` e `ts/src/index.ts`: `engine.transport`, `engine.crossOriginDiagnostics`, routing Mode B-Transferable e nuovi export.
- [x] `ts/src/non-sab-transferable.test.ts` (TDD RED → GREEN), `scripts/preflight.sh` verde e commit `feat(c9): Mode B-Transferable (Non-SAB) per Worker ECS/fisica e diagnostica COEP credentialless` (`bf8d36a`).

### `C9.2` — Worker Supervisor 2.0, Checkpoint Snapshot & Degradazione Runtime `A → B → C`
- [x] `protocol/protocol.json`, `scripts/gen-protocol.mjs`, `ts/src/render-worker-protocol.ts`: comandi `rebind-ecs-port` e `recover-device` (`56` comandi), evento `device-recovered` (`16` eventi).
- [x] `ts/src/backpressure.ts`: `rebindInner(next)` e `innerProducer` mantenendo stabile il riferimento `commandBuffer`.
- [x] `ts/src/lighting-api.ts`: `_rebindBridge(bridge)`.
- [x] `ts/src/supervisor.ts`: `recordError()`, `disableRenderWorkerMonitoring()`, `noteRestart()`, `state`, callback `onError`.
- [x] `ts/src/resilience.ts`: tipi `WorkerErrorKind`/`WorkerErrorEvent`/`WorkerRecoveredEvent`/`DeviceRecoveredEvent`, `GpuStateJournal`, `reconstructWorldFromShadow()`, `cloneCanvasForFallback()`.
- [x] `ts/src/types.ts` e `ts/src/event-bus.ts`: opzioni resilienza e nuovi eventi typed.
- [x] `ts/src/render-worker-runtime.ts` e `ts/src/worker-bridge.ts`: `rebind-ecs-port`, classificazione WASM trap, `onRuntimeFault`, `forceFault()`, `restartEcsWorker()` (riuso SAB con head reset via `Atomics.store`), `existingCommandBuffer`.
- [x] `ts/src/hyperion.ts`: `captureCheckpoint()` periodico non bloccante, macchina a stati serializzata `A -> A restart -> B -> C` e `B -> B restart -> C` con restore da snapshot o shadow.
- [x] `ts/src/resilience-worker.test.ts` (`7/7`, TDD RED → GREEN), `scripts/preflight.sh` verde e commit `feat(c9): Worker Supervisor 2.0, checkpoint snapshot e degradazione runtime A->B->C` (`a85ebd5`).

### `C9.3` — Recovery Trasparente WebGPU `device.lost` in Mode `A`/`B`/`C`
- [x] `ts/src/renderer.ts`: `hasUploadedFullBaseline` forza upload `'full'` al primo frame non vuoto post-recovery.
- [x] `ts/src/particle-system.ts`: `createEmitterWithHandle()` per preservare handle particelle esistenti.
- [x] `ts/src/resilience.ts`: `GpuStateJournal` completo e `replayGpuJournalToRenderer()` (fix `pauseEmitter`/`stopEmitter` + tuple `[entityId, styleIndex]`).
- [x] `ts/src/text/text-manager.ts`: `setTextureManager()` per aggiornare il `TextureManager` post-recovery.
- [x] `ts/src/render-worker-runtime.ts` e `ts/src/worker-bridge.ts`: mirror GPU live nel worker, handler `recover-device` → `device-recovered` con `textureRemap`, `recoverDevice()` e `onInternalDeviceLost`.
- [x] `ts/src/hyperion.ts`: registrazione mutazioni GPU in `gpuJournal`, recovery serializzata con backoff in Mode A/B/C, fallback `A -> B` se i tentativi in Mode A si esauriscono.
- [x] `ts/src/device-lost-recovery.test.ts` (`6/6`, TDD RED → GREEN), `scripts/preflight.sh --full` verde e commit `feat(c9): recovery trasparente device.lost in Mode A/B/C con re-upload texture e ricostruzione GPU` (`3e506b2`).

### `C9.4` — Check Live (`c9-checks.ts`) & Verifica Chrome Metal-3 / Non-SAB / `chrome://gpucrash`
- [x] `ts/src/demo/c9-checks.ts` collegato a `ts/src/demo/lifecycle.ts` (`9/9 passed`).
- [x] `scripts/preflight.sh --full` verde (`24/24 PASS`) e commit `bb81ea8`, `faa4ec9`, `91368f8`.
- [x] Verifica Chrome Apple Metal-3 su tutti e 6 gli URL (`?mode=B&bench`, `?mode=C&bench`, `?mode=A&bench`, `?mode=auto&bench`, `?physics&mode=B&bench`, `?physics&mode=A&bench`).
- [x] Verifica reale senza header COOP/COEP (`:5174` su prod `ts/dist`): `crossOriginIsolated === false`, `Mode: B`, `transport=transferable`, `rec=transferable`, `headers=3`, Primitives `FPS: 109 | Entities: 44`, 3/3 `C9:` verdi (pixel probe skippata in prod build).
- [x] Test `chrome://gpucrash` su `?mode=B&bench`: bloccato da Chrome/CDP (`Error: Navigating to chrome: URLs is not allowed.`); registrato fedelmente in `README.md`.

### `C9.5` — Documentazione, Preflight Finale, Merge & Push
- [x] Report `docs/plans/assets/2026-12-19-c9-resilience-non-sab/README.md`, aggiornamento `CLAUDE.md`, `MEMORY.md`, roadmap e questo piano.
- [x] `scripts/preflight.sh --full` finale verde (`24/24 PASS`), commit `docs(c9)`, merge `--no-ff` su `master` e `git push origin master`.
