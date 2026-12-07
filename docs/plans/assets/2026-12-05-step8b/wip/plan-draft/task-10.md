### Task 10: Il protocollo A/B: nucleo del worker estratto, frame su `tick-done`, query a lotti e `PendingRequests`

**Files:**
- Modify: `ts/src/physics-wire.ts` (`BatchedPhysicsQuery`, `BatchedPhysicsQueryResult`, `isPhysicsFrameEmpty`)
- Create: `ts/src/pending-requests.ts` (`PendingRequests`: gestione condivisa per `query` e `state-hash` con politica di chiusura per genere P5: `destroy()` rifiuta le query con `DOMException(..., 'AbortError')` e risolve `state-hash` a `null`; `fail(reason)` al primo errore worker rifiuta le query con `Error(reason)` e risolve `state-hash` a `null`; risposte tardive o duplicate ignorate per `id`)
- Create: `ts/src/pending-requests.test.ts` (test RED-first su risoluzione normale, `destroy()`, `fail(reason)` e risposte tardive/duplicate)
- Create: `ts/src/engine-worker-runtime.ts` (`createEngineWorkerRuntime({ post, loadWasm })`, tabella canonica `EngineWorkerInMessage` / `EngineWorkerOutMessage` P12: `init`, `tick`, `physics-query`, `state-hash`; cattura `PhysicsFrame` dopo `engine_update` indipendentemente da `renderState.entityCount === 0`, omettendo `physics` solo se `isPhysicsFrameEmpty`)
- Create: `ts/src/engine-worker-runtime.test.ts` (test RED-first su `init -> physicsConfig -> ready`, errore `wasm-load`, `tick-done` con `physics` accanto a `renderState` anche a mondo vuoto, omissione a frame vuoto, batch `physics-query` anche in pausa con isolamento errori per singola query, `state-hash`)
- Modify: `ts/src/engine-worker.ts` (guscio sottile che collega `self.onmessage` e `self.postMessage` a `createEngineWorkerRuntime`)
- Modify: `ts/src/worker-bridge.ts` (`createQueryBatcher`, `settleQueryBatchResults`, sostituzione `hashRequests` con `PendingRequests` in Mode B e Mode A, coda FIFO `physicsFrames` popolata nel ramo `tick-done` dell'ack — sopra il filtro `entityCount > 0` in Mode A — e riempita con `EMPTY_PHYSICS_FRAME` su build fisica se omesso, `takePhysicsFrames()`, `physicsQuery()`, inoltro render-worker in Mode A invariato e privo di `physics` P17, chiusura/fallimento `failWorker`/`failWorkerA` e chiarimento JSDoc su `EngineBridge`)
- Modify: `ts/src/worker-bridge.test.ts` (aggiornamento `FakeWorker` con `structuredClone` + trasferimento degli `ArrayBuffer`, test Mode B FIFO + frame omesso, test Mode A mondo vuoto + invariante P17 su `FakeChannel`, test query batch prima di `tick` e in pausa, test chiusura `destroy` e `fail` su Mode B e Mode A)
- Modify: `ts/src/physics-api.ts` (`_runQuery` rifiuta subito con `DOMException('Engine destroyed', 'AbortError')` se `_destroyed` è `true`)
- Modify: `ts/src/hyperion.test.ts` (test di integrazione Mode B: `engine.destroy()` risolve `debug.stateHash()` a `null` e rifiuta `physics.raycast()` con `AbortError`; due `tick-done` prima di un tick della facciata vengono smaltiti in FIFO)

**Interfaces:**
- Tabella messaggi canonica P12 (`ts/src/engine-worker-runtime.ts`):
  - Inbound: `init { commandBuffer, build?, physicsConfig? }`, `tick { dt, seq?, head? }`, `physics-query { batch }`, `state-hash { requestId }`.
  - Outbound: `ready { features }`, `error { error, stage?, build?, specifier?, npmScript? }`, `tick-done { dt, seq?, tickCount, renderState, physics? }`, `physics-query-result { results }`, `state-hash-result { requestId, hash }`.
- Frontiera Mode A/B (P17): gli input per il renderer viaggiano **dentro** `renderState`; i dati della sola thread principale (`seq`, `tickCount`, `physics`) viaggiano **accanto** a `renderState` su `tick-done` e non entrano mai nel canale verso il Render Worker.
- Batching query: le query emesse prima di `bridge.tick()` partono in un singolo `physics-query` inviato **prima** di `{ type: 'tick' }`; quelle emesse dopo o in pausa vengono inviate nel microtask successivo tramite `queueMicrotask`.

---

- [ ] **Step 1: Scrivere i test RED (`pending-requests.test.ts`, `engine-worker-runtime.test.ts`, `worker-bridge.test.ts`, `hyperion.test.ts`)**

1. Creare `ts/src/pending-requests.test.ts` per fissare risoluzione/rifiuto per `id`, esclusione risposte tardive/duplicate e politica P5 in `destroy()` (`AbortError` vs `null`) e `fail()` (`Error(reason)` vs `null`).
2. Creare `ts/src/engine-worker-runtime.test.ts` con `post` e `loadWasm` iniettati su `createEngineWorkerRuntime`.
3. Aggiornare `FakeWorker` in `ts/src/worker-bridge.test.ts` per clonare e trasferire `ArrayBuffer` reali (`structuredClone` + `transfer`) e aggiungere i 4 test Task 10 per Mode B FIFO, Mode A mondo vuoto + P17 (`FakeChannel`), query batching e politiche di chiusura/errore.
4. Aggiungere i 2 test di integrazione Mode B in `ts/src/hyperion.test.ts`.

Eseguire il RED con Vitest:

```sh
npx --prefix ts vitest run --root ts --no-cache src/pending-requests.test.ts src/engine-worker-runtime.test.ts src/worker-bridge.test.ts src/hyperion.test.ts
```

Atteso (`evidence/t10-red-vitest.txt`): `Test Files  4 failed (4)`, `Tests  6 failed | 131 passed (137)`.

---

- [ ] **Step 2: Implementare `PendingRequests`, `engine-worker-runtime.ts`, `engine-worker.ts` snellito e Mode B/A su `worker-bridge.ts`**

1. Aggiungere `BatchedPhysicsQuery`, `BatchedPhysicsQueryResult` e `isPhysicsFrameEmpty` in `ts/src/physics-wire.ts`.
2. Creare `ts/src/pending-requests.ts` (`PendingRequests`).
3. Creare `ts/src/engine-worker-runtime.ts` e ridurre `ts/src/engine-worker.ts` al wrapper attorno a `self`.
4. Aggiornare `ts/src/worker-bridge.ts` con gli helper condivisi `createQueryBatcher` e `settleQueryBatchResults`, coda FIFO per i `PhysicsFrame` nel ramo dell'ack (sopra il filtro `entityCount > 0`), `failWorker`/`failWorkerA`, `takePhysicsFrames()`, `physicsQuery()` e chiusura `PendingRequests` in `destroy()`.
5. Aggiungere il controllo `_destroyed` in `PhysicsAPI._runQuery` (`ts/src/physics-api.ts`).

---

- [ ] **Step 3: Verifica GREEN completa (`tsc --noEmit` e `vitest`) e mutazione M1–M6**

```sh
./ts/node_modules/.bin/tsc --noEmit -p ts
npx --prefix ts vitest run --root ts --no-cache
```

Output osservato (`evidence/t10-vitest.txt`):
- `tsc --noEmit -p ts`: exit `0` (`0` errori TypeScript).
- `vitest`: `Test Files  120 passed (120)`, `Tests  2305 passed | 7 skipped (2312)`.

Mutazione controllata M1–M6 (`evidence/t10-mutants.sh` -> `6/6 killed`):

| ID | Mutazione iniettata | Comando di verifica | Test che uccidono il mutante |
|---|---|---|---|
| **M1** | Mode B sovrascrive l'indice `0` (`latest-wins`) invece di accodare FIFO (`push`) | `npx --prefix ts vitest run --root ts --no-cache src/worker-bridge.test.ts` | `Mode B: two tick-done messages queue physics frames FIFO, fill omitted physics with EMPTY_PHYSICS_FRAME, and ack before dispatch` |
| **M2** | `engine-worker-runtime` salta `capturePhysicsFrame` quando `renderState.entityCount === 0` | `npx --prefix ts vitest run --root ts --no-cache src/engine-worker-runtime.test.ts` | `tick carries physics beside renderState on empty world with events, with buffers in transfer list; omits when frame is empty` |
| **M3** | Mode A inoltra il campo `physics` al Render Worker | `npx --prefix ts vitest run --root ts --no-cache src/worker-bridge.test.ts` | `Mode A (P17): empty-world physics frames reach takePhysicsFrames, and render-worker forwards never carry physics or frame buffers` |
| **M4** | Mode B esegue `queryBatcher.flush()` dopo l'invio di `tick` | `npx --prefix ts vitest run --root ts --no-cache src/worker-bridge.test.ts` | `Mode B & A query batching: pre-tick queries flush in one batch ahead of tick; paused queries flush on microtask` |
| **M5** | `PendingRequests.settleAll` passa un `Error` a `state-hash` invece di risolvere `null` | `npx --prefix ts vitest run --root ts --no-cache src/pending-requests.test.ts` | `destroy() rejects pending and later queries with AbortError, and resolves pending and later state-hashes with null` |
| **M6** | `PendingRequests.settleQuery` non elimina l'`id` già risolto dalla mappa | `npx --prefix ts vitest run --root ts --no-cache src/pending-requests.test.ts` | `settles queries and state-hashes by id and ignores unknown or duplicate replies` |

---

- [ ] **Step 4: Commit atomico dei 10 file**

```sh
git add \
  ts/src/engine-worker-runtime.test.ts \
  ts/src/engine-worker-runtime.ts \
  ts/src/engine-worker.ts \
  ts/src/hyperion.test.ts \
  ts/src/pending-requests.test.ts \
  ts/src/pending-requests.ts \
  ts/src/physics-api.ts \
  ts/src/physics-wire.ts \
  ts/src/worker-bridge.test.ts \
  ts/src/worker-bridge.ts
git commit -m "feat(8b): protocollo A/B con nucleo worker estratto, frame su tick-done, batch query e PendingRequests"
```
