# Passo 10 — Piano di Implementazione: Mode A (Mondo Vuoto, `device.lost`, P16 e Fix Masterplan)

**Data:** 2026-12-10
**Ramo previsto:** `feat/step10-mode-a` (da `master` @ `8bf4d2e`, sopra `8cb5984`)
**Riferimento:** [`docs/plans/2026-09-27-open-items-round-plan.md`](2026-09-27-open-items-round-plan.md) §2–§3 (`Passo 10`)

## Obiettivo

Chiudere le tre lacune residue della Mode A (`ExecutionMode.FullIsolation`) e riallineare il masterplan:

1. **Mondo vuoto in Mode A (`10(a)`):** rimuovere lo scarto su `entityCount > 0` in `createFullIsolationBridge` (`ts/src/worker-bridge.ts`) e nel loop di `render-worker-runtime.ts` (`ts/src/render-worker-runtime.ts`), così quando l'ultima entità viene distrutta:
   - `latestRenderState.entityCount` sul main thread scende a `0` con scalari aggiornati;
   - lo stato `{ renderState }` con array `transferables = []` raggiunge il render worker;
   - il render worker invoca `renderer.render(...)`, riportando il canvas al clear `(17, 17, 17)` su GPU come in Mode B/C;
   - su una pagina `?mode=A&bench` fresca, la prima cornice vuota aggiorna anche `canvas.width`/`canvas.height` dal default HTML `300×150`.
   - **Invariante P17 preservato:** nessun campo `physics` o buffer di `PhysicsFrame` deve mai entrare nei messaggi o nella `transfer` list verso il render worker.
2. **Inoltro `device.lost` in Mode A (`10(a)`):** collegare `onDeviceLost` di `createRenderer()` nel render worker → messaggio `{ type: 'device-lost', reason }` → `createFullIsolationBridge` (`options.onDeviceLost?.(reason)`), fermando ulteriori tick del render loop dopo la perdita del device ed evitando falsi allarmi su `destroy()` pulito.
3. **Avvio a due fasi pre/post trasferimento canvas (`P16`):**
   - Fase 1: `ecsWorker` (`init` WASM) + `renderWorker` (`prepare` → `acquireWebGpuDevice()` → `prepared`). Nessuna chiamata a `canvas.transferControlToOffscreen()`. Errori di caricamento/device/adapter restano recuperabili dal fallback `A → B → C` (con `WorkerStartError({ canvasTransferred: false })`), salvo `WasmBuildError` che rilancia subito.
   - Fase 2: solo a `ecsReady && renderPrepared`, `createFullIsolationBridge` chiama `canvas.transferControlToOffscreen()` e invia `attach-canvas`. Qualsiasi errore successivo imposta `WorkerStartError.canvasTransferred = true`, e `Hyperion.create()` distrugge il bridge e rilancia subito anziché proseguire su un canvas ormai trasferito.
4. **Masterplan & Documentazione:** correggere [hyperion-masterplan.md](../../hyperion-masterplan.md) righe 232 e 247 (`device.lost` inoltrato a `config.onDeviceLost`, recupero trasparente con re-upload texture non implementato), aggiornare `CLAUDE.md` e `.claude/skills/gpu-check/SKILL.md` §7.

## Sequenza dei Task (TDD)

1. **Task 1 — `WorkerStartError.canvasTransferred`, `acquireWebGpuDevice()` e `render-worker-runtime.ts`** (`feat(10)`):
   - RED → GREEN su `ts/src/render-worker-runtime.test.ts`; estrazione pure/DI in `ts/src/render-worker-runtime.ts`, shell minimale in `ts/src/render-worker.ts`, guard `destroyed` in `renderer.ts`.
2. **Task 2 — Bridge Mode A, `Hyperion.create`, `main.ts` harness hook e L2 real-WASM** (`feat(10)`):
   - RED → GREEN su `ts/src/worker-bridge.test.ts`, `ts/src/hyperion.test.ts`, `ts/src/demo/physics-flag.test.ts`, `ts/src/real-wasm.fixture.ts`, `ts/src/real-wasm.test.ts`.
3. **Task 3 — Verifiche GPU su AMD Phoenix1 (`chrome-devtools-gpu`)** (`test(10)`):
   - M6b (`?mode=A&bench` vs `?mode=B&bench`): screenshot prima/dopo distruzione + `pixels.py` (`255`, `(255,0,0)`, `255`, `17` → `17` ovunque a mondo vuoto), verifica `latestRenderState.entityCount === 0` e backing store non fermo a `300×150`.
   - `chrome://gpucrash` su `?mode=A&bench`: verifica `window.__hyperionDeviceLost` popolato con ragione non vuota e log `[Hyperion] GPU device lost:` senza loop d'errori.
   - Regressione harness completo: `?mode=A` (`17/49/4`), `?mode=B` (`62/4/4`), `?mode=C` (`63/3/4`), `?physics&mode=B` (`71/5/4`).
   - Evidenze salvate in `docs/plans/assets/2026-12-10-step10/`.
4. **Task 4 — Doc, 3 Review Paralleli, Preflight `--full`, Merge `--no-ff` e Chiusura**:
   - Update masterplan (righe 232, 247), `CLAUDE.md`, `.claude/skills/gpu-check/SKILL.md` (`docs(10)`).
   - 3 reviewer `research` su `8cb5984..HEAD` + eventuali fix TDD.
   - `scripts/preflight.sh --full` + `guard-protocol-drift.sh`, merge `--no-ff` su `master`, chiusura piano del giro §3/§4/§5 + `docs/handoff/claude-memory/`, `git push origin master`.
