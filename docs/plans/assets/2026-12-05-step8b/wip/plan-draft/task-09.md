### Task 9: Ogni tick legato al suo flush: `head` e `extractUnread(sab, limit)`

**Files:**
- Modify: `ts/src/ring-buffer.ts` (`RingBufferProducer.writeHead` getter pubblico + `setWriteHead` privato; `extractUnread(sab, limit?)` che limita la lettura e l'avanzamento del `READ_HEAD` a `limit` quando passato, con JSDoc sul costo fino a un frame extra nel ring sotto ritardo del worker)
- Modify: `ts/src/ring-buffer.test.ts` (test RED-first su `extractUnread(sab, limit)` con nuovi comandi accodati dopo `limit`, valore uguale al `readHead`, wrap esatto a `limit === 0` e oltre lo `0`)
- Modify: `ts/src/worker-bridge.ts` (`tick()` di Mode B, Mode A e Mode C leggono `producer.writeHead` **dopo** `commandBuffer.flush()`: Mode B/A lo inviano come `head` sul messaggio `tick`, Mode C lo passa a `extractUnread(buffer, head)`)
- Modify: `ts/src/engine-worker.ts` (`TickMessage.head?: number` passato a `extractUnread(commandBuffer, msg.head)`)
- Modify: `ts/src/tick-sequencer.ts` (aggiornamento del commento sul contratto della quarantena: il tick `s` consuma esattamente fino a `head_s`, mai oltre i flush successivi)
- Modify: `ts/src/worker-bridge.test.ts` (test RED-first su Mode B e Mode A con worker in ritardo tra due flush consecutivi + test Mode C)

**Interfaces:**
- `RingBufferProducer.writeHead` (sola lettura pubblica): offset corrente di scrittura `[0, capacity)` nell'anello; letto dopo `commandBuffer.flush()`.
- `extractUnread(sab: SharedArrayBuffer, limit?: number): { bytes: Uint8Array; capacity: number }`: estrae solo `[readHead, limit)` (gestendo il wrap circolare, incluso `limit === 0` senza trattarlo come falsy) e sposta `READ_HEAD_OFFSET` esattamente su `limit`.
- Messaggio worker: `{ type: 'tick', dt, seq, head }`. Under worker lag, il ring buffer trattiene i comandi del frame successivo finché il tick corrispettivo non li estrae (costo esplicito in JSDoc su `extractUnread`).

---

- [ ] **Step 1: Scrivere i test RED (`ring-buffer.test.ts`, `worker-bridge.test.ts`)**

1. In `ts/src/ring-buffer.test.ts` aggiungere `describe('step 8b task 9 extractUnread(sab, limit)', ...)`:
   - `extractUnread(sab, head1)` restituisce solo i byte fino a `head1` anche se nel frattempo sono stati scritti i comandi del frame 2, restituisce `0` byte quando `limit === readHead`, e lascia i byte residui al giro successivo;
   - verifica del wrap circolare su anello da `60` byte sia quando il wrap atterra esattamente a `limit === 0` sia quando prosegue a `limit = 6`, accertando assenza di off-by-one o falsy check sullo `0`.
2. In `ts/src/worker-bridge.test.ts` aggiungere:
   - test Mode B & A: due `tick()` consecutivi con flush in anticipo emettono `{ type: 'tick', dt, seq, head }` con `head` post-flush crescente; un worker in ritardo che chiama `extractUnread(sab, tick1.head)` e poi `extractUnread(sab, tick2.head)` riceve separatamente l'entità del solo tick 1 e poi del solo tick 2;
   - test Mode C: due tick in sequenza leggono ciascuno il proprio span post-flush senza duplicazioni né perdite.

Eseguire il RED con Vitest:

```sh
npx --prefix ts vitest run --root ts --no-cache src/ring-buffer.test.ts src/worker-bridge.test.ts
```

Atteso (`evidence/t9-red-vitest.txt`): `Test Files  2 failed (2)`, `Tests  3 failed | 39 passed (42)`.

---

- [ ] **Step 2: Implementare `writeHead`, `extractUnread(sab, limit)`, `head` su Mode B/A/C, worker e commento `TickSequencer`**

1. In `ts/src/ring-buffer.ts`: rendere pubblico il getter `get writeHead(): number` su `RingBufferProducer`, rinominare il setter privato in `setWriteHead(val: number)`, aggiungere il parametro opzionale `limit?: number` a `extractUnread` (`const writeHead = limit !== undefined ? limit : Atomics.load(header, WRITE_HEAD_OFFSET);`) e documentare in JSDoc il costo residuo fino a un frame in più nell'anello sotto ritardo.
2. In `ts/src/worker-bridge.ts`:
   - Mode B (`createWorkerBridge`): dopo `commandBuffer.flush()`, leggere `const head = producer.writeHead;` e inviare `{ type: "tick", dt, seq: ticks.send(), head }`;
   - Mode A (`createFullIsolationBridge`): dopo `commandBuffer.flush()`, leggere `const head = producer.writeHead;` e inviare `{ type: "tick", dt, seq: ticksA.send(), head }`;
   - Mode C (`createDirectBridge`): dopo `commandBuffer.flush()`, leggere `const head = producer.writeHead;` e chiamare `extractUnread(buffer as SharedArrayBuffer, head)`.
3. In `ts/src/engine-worker.ts`: aggiungere `head?: number` a `TickMessage` e chiamare `extractUnread(commandBuffer, msg.head)`.
4. In `ts/src/tick-sequencer.ts`: aggiornare il commento per riflettere il consumo esatto fino a `head_s` (la quarantena resta valida perché `DespawnEntity` scritto nel flush `s` precede sempre `head_s`).

---

- [ ] **Step 3: Verifica GREEN completa (`tsc --noEmit` e `vitest`) e mutazione M1–M3**

```sh
./ts/node_modules/.bin/tsc --noEmit -p ts
npx --prefix ts vitest run --root ts --no-cache
```

Output osservato (`evidence/t9-vitest.txt`):
- `tsc --noEmit -p ts`: exit `0`.
- `vitest`: `Test Files  118 passed (118)`, `Tests  2292 passed | 7 skipped (2299)`.

Mutazione controllata M1–M3 (`evidence/t9-mutants.sh` -> `3/3 killed`):

| ID | Mutazione iniettata | Comando di verifica | Test che uccidono il mutante |
|---|---|---|---|
| **M1** | `extractUnread` ignora `limit` e legge fino al `WRITE_HEAD` corrente | `npx --prefix ts vitest run --root ts --no-cache src/ring-buffer.test.ts` | `stops at limit when newer commands were flushed, and returns empty when limit === readHead` |
| **M2** | Off-by-one nel ramo di wrap: `data.slice(0, writeHead + 1)` | `npx --prefix ts vitest run --root ts --no-cache src/ring-buffer.test.ts` | `extracts exact span across wrap-around, including limit === 0 and wrapping past 0` |
| **M3** | Mode B legge `producer.writeHead` prima di `commandBuffer.flush()` | `npx --prefix ts vitest run --root ts --no-cache src/worker-bridge.test.ts` | `Task 9 Mode B & A: tick messages carry post-flush head so a lagging worker reads only each tick's commands` |

---

- [ ] **Step 4: Commit atomico dei 6 file**

```sh
git add \
  ts/src/engine-worker.ts \
  ts/src/ring-buffer.test.ts \
  ts/src/ring-buffer.ts \
  ts/src/tick-sequencer.ts \
  ts/src/worker-bridge.test.ts \
  ts/src/worker-bridge.ts
git commit -m "feat(8b): tick ancorati a head e extractUnread(sab, limit)"
```
