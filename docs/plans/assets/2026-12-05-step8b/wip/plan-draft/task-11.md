### Task 11: L'harness: `?physics` e il tab 'Physics' (10 check)

**Files:**
- Create: `ts/src/demo/physics-flag.ts` (`physicsFlag(search)`, `formatOverlayError(err)`)
- Create: `ts/src/demo/physics-flag.test.ts` (test RED-first su `physicsFlag`, `formatOverlayError` e `startHarness` con `doc`/`win`/`createEngine` iniettati su flag invalido, `create()` rifiutato con `WasmBuildError`, pagina default 10 tab, `?physics` 11 tab con `Physics` ultimo, `?physics&bench` 10 tab con le stesse opzioni di creazione)
- Create: `ts/src/demo/physics.ts` (10 nomi di check `PHYSICS_CHECK_NAMES`, 10 verdetti puri `*Verdict`, `checkPhysics(engine, reporter, entities, opts)` con modelli e attese legate a `tickCount` / hook `postTick`, export default `DemoSection` `name: 'physics'`, `label: 'Physics'`)
- Create: `ts/src/demo/physics.test.ts` (test RED-first su ogni soglia dei 10 verdetti puri con fixture ai due lati, e test end-to-end di `checkPhysics` contro un motore modello che inietta tutte le 12 classi di difetto e su un modello pulito)
- Modify: `ts/src/main.ts` (`startHarness(deps)` esportato ed eseguito solo se `document` è definito; risolve `physicsFlag(search)` prima di creare il motore; su flag invalido o `Hyperion.create()` rifiutato scrive nell'`#overlay` e si ferma senza ripieghi né tab — P6/P7; su `?physics` e `?physics&bench` chiama `createEngine({ canvas, preferredMode, physics: '2d', physicsConfig: { gravity: { x: 0, y: -20 } } })` — P10; accoda `{ key: 'physics', label: 'Physics' }` solo quando `physFlag === '2d' && !bench`; stampa `engine.wasmFeatures` nella riga di modo)
- Modify: `ts/src/demo/debug-tools.ts` (riscrive il dettaglio di `'Physics debug render'` per chiarire che controlla la sola installazione del plugin, lasciando inalterati nome, status e gli altri check)

**Interfaces:**
- Flag URL (P7): `physicsFlag(search: string): '2d' | null | { invalid: string }`: `?physics` e `?physics=2d` (case-insensitive) danno `'2d'`; assenza dà `null`; qualunque altro valore dà `{ invalid }`.
- Opzioni `Hyperion.create` su `?physics` e `?physics&bench` (P10): `{ canvas, preferredMode, physics: '2d', physicsConfig: { gravity: { x: 0, y: -20 } } }` (default `unitsPerMeter: 1`).
- 10 check del tab `'Physics'` (`PHYSICS_CHECK_NAMES`, U5):
  1. `'Physics build loaded'` (`features.physics2d && (requestedMode === 'auto' || actualMode === requestedMode)`; se fallisce salta i 9 check successivi);
  2. `'Sensor events'` (controllo negativo, 3 cicli teletrasporto con `removed === false`, uscita da distruzione con `removed === true`, corpo cinematico contro sensore fisso);
  3. `'Sensor exit before id release'` (distruzione in sensore + raccolta/respawn nello stesso turno JS con quarantena: `exit:<coin1Id>:true` prima di `released:<coin1Id>`, nessun evento su `coin2` prima del contatto);
  4. `'Contact force'` (controllo negativo, `applyForce` -> evento finito > 0 con `abs(dir · n) > 0.99`, teletrasporto a velocità zero a `(0, 5)` seguito da attesa prima di iniziare il conteggio `afterTeleportCount` per evitare falsi positivi da `tick-done` in volo in Mode A/B);
  5. `'Raycast'` (`exclude: selfBody.id` dall'interno colpisce `wall` con `toi === 9` e `normal (0, -1)`, miss dà `null`);
  6. `'Region queries'` (`queryAABB`/`queryCircle`: sensori esclusi di default e inclusi con `includeSensors`, `exclude`, `groups` 16+16 bit, corpo spostato assente dalla vecchia regione);
  7. `'Character controller'` (`characterUp(0, 1)`: aria `(F, F)`, pavimento grounded `(T, F)`, muro `(F, T)`, corpo senza controller `(F, F)`);
  8. `'Empty world'` (`exit` prima del rilascio degli id di sensore e corpo, `remaining.length === 0`, `entityCount === 0`);
  9. `'Physics debug lines'` (se `physicsDebug`: spento `0`, acceso tutti gli estremi del box, spento `0`; altrimenti `skip` che nomina `build:wasm:physics:dev`);
  10. `'Gravity and units'` (`gravityScale(1)`: stima caduta da differenza seconda `g · dt²` -> `(0, -20)` in creazione e `(8, 0)` dopo `setGravity(8, 0)`, ripristinando `(0, -20)` in `finally`).
- Margini e tempi (P11): tutte le attese sono limitate su `tickCount` (con contatore `postTick` di riserva quando `entityCount === 0` in Mode A + barriera `queryAABB` per il giro worker), margini per `unitsPerMeter: 1` (distanza di predizione `0.002`, sonno sotto `0.4 u/s` per `2 s`), tutte le sotto-scene 2–9 usano `gravityScale(0)`, nessuna usa `SetVelocity`.

---

- [ ] **Step 1: Scrivere i test RED (`physics-flag.test.ts`, `physics.test.ts`)**

1. Creare `ts/src/demo/physics-flag.test.ts` per verificare `physicsFlag`, `formatOverlayError` e `startHarness` con DOM finto su flag invalido, rifiuto `createEngine` senza ripiego, pagina default a 10 tab, `?physics` a 11 tab e `?physics&bench` a 10 tab con le stesse opzioni fisiche.
2. Creare `ts/src/demo/physics.test.ts` con fixture ai due lati di ogni soglia per tutti i 10 verdetti puri (`buildVerdict`, `sensorVerdict`, `releaseOrderVerdict`, `contactForceVerdict`, `raycastVerdict`, `regionQueryVerdict`, `characterVerdict`, `emptyWorldVerdict`, `debugLinesVerdict`, `gravityVerdict`) e `checkPhysics` end-to-end contro un motore modello pulito e 12 iniezioni di difetto.

Eseguire il RED con Vitest:

```sh
npx --prefix ts vitest run --root ts --no-cache src/demo/physics-flag.test.ts src/demo/physics.test.ts
```

Atteso (`evidence/t11-red-vitest.txt`): `Test Files  2 failed (2)` (`Cannot find module './physics-flag'` e `Cannot find module './physics'`).

---

- [ ] **Step 2: Implementare `physics-flag.ts`, `physics.ts`, `main.ts` e aggiornare `debug-tools.ts`**

1. Creare `ts/src/demo/physics-flag.ts` con `physicsFlag` e `formatOverlayError`.
2. Creare `ts/src/demo/physics.ts` con i 10 verdetti puri, la suite `checkPhysics` (incluso il contatore `postTickCount` per le attese a mondo vuoto in Mode A e l'attesa post-teletrasporto prima del conteggio nel check `'Contact force'`) e la `DemoSection` di default.
3. Aggiornare `ts/src/main.ts` esportando `startHarness(deps)` e collegando `?physics`, `WasmBuildError` su `#overlay` senza ripiego, tab `'Physics'` e `wasmFeatures`.
4. Aggiornare il testo di dettaglio di `'Physics debug render'` in `ts/src/demo/debug-tools.ts` mantenendo nome e status invariati.

---

- [ ] **Step 3: Verifica GREEN completa (`tsc --noEmit` e `vitest`) e mutazione M1–M6**

```sh
./ts/node_modules/.bin/tsc --noEmit -p ts
npx --prefix ts vitest run --root ts --no-cache
```

Output osservato (`evidence/t11-vitest.txt`):
- `tsc --noEmit -p ts`: exit `0` (`0` errori TypeScript).
- `vitest`: `Test Files  122 passed (122)`, `Tests  2322 passed | 7 skipped (2329)`.

Mutazione controllata M1–M6 (`evidence/t11-mutants.sh` -> `6/6 killed`):

| ID | Mutazione iniettata | Comando di verifica | Test che uccidono il mutante |
|---|---|---|---|
| **M1** | `physicsFlag` restituisce `null` su un valore non riconosciuto invece di `{ invalid: raw }` | `npx --prefix ts vitest run --root ts --no-cache src/demo/physics-flag.test.ts` | `parses ?physics and ?physics=2d as 2d, absent as null, and anything else as invalid` |
| **M2** | `main.ts` ritenta `createEngine` senza `physics` nel blocco `catch` violando P6 | `npx --prefix ts vitest run --root ts --no-cache src/demo/physics-flag.test.ts` | `rejected create() on ?physics writes WasmBuildError details to #overlay, never retries without physics and builds 0 tabs` |
| **M3** | `main.ts` aggiunge il tab `Physics` anche su `?physics&bench` violando P7 | `npx --prefix ts vitest run --root ts --no-cache src/demo/physics-flag.test.ts` | `appends the Physics tab (11th) only on non-bench ?physics pages; default keeps 10 tabs and ?physics&bench uses the same create options` |
| **M4** | `sensorVerdict` ignora `teleportRemovedFlags` | `npx --prefix ts vitest run --root ts --no-cache src/demo/physics.test.ts` | `sensorVerdict checks exact counts, removed flags on teleport/destroy and kinematic crossing` |
| **M5** | `releaseOrderVerdict` salta il controllo d'ordine `exitIdx < relIdx` | `npx --prefix ts vitest run --root ts --no-cache src/demo/physics.test.ts` | `releaseOrderVerdict requires removed true, exit before release and untouched coin2` |
| **M6** | `gravityVerdict` confronta la gravità con `Math.abs` nascondendo il segno invertito | `npx --prefix ts vitest run --root ts --no-cache src/demo/physics.test.ts` | `gravityVerdict distinguishes pass, config not applied, wrong sign, runtime command not applied` |

---

- [ ] **Step 4: Commit atomico dei 6 file**

```sh
git add \
  ts/src/demo/debug-tools.ts \
  ts/src/demo/physics-flag.test.ts \
  ts/src/demo/physics-flag.ts \
  ts/src/demo/physics.test.ts \
  ts/src/demo/physics.ts \
  ts/src/main.ts
git commit -m "feat(8b): harness ?physics e tab Physics da 10 check con verdetti puri e modelli"
```
