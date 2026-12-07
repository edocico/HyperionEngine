### Task 0: Il piano e le decisioni su master, branch, base verde, strumenti

> **Nota Antigravity (`docs/handoff/2026-12-05-antigravity-handoff.md`):** eseguire ogni comando `npm`/`npx`/`node` con `fnm exec --using=24` (`ts/.npmrc` impone `node ^24`). Il record italiano del §2 è già presente in `docs/plans/2026-09-27-open-items-round-plan.md` dal commit di handoff `062a26e`: **non reinserirlo**.

- [ ] **Step 0: Piano, riferimenti §2 e §4 e strumenti GPU su `master`, in un commit atomico**
  1. Verificare che questo piano completo (`docs/plans/2026-12-05-step8b-physics-api-wiring-plan.md`) abbia tutte e 19 le sezioni `### Task 0:`..`### Task 18:` in ordine, zero `{{` e zero `Co-Authored-By`.
  2. In `docs/plans/2026-09-27-open-items-round-plan.md`:
     - sostituire alla riga `82` la frase che rimanda a `wip/decisions/` con il testo finale di `decisions/rulings.md:311`:
       `Il piano \`2026-12-05-step8b-physics-api-wiring-plan.md\` ne dà nell'ultima sezione opzioni, pro e contro e ragioni; il proprietario può ribaltarle. **Due scelte si discostano dal masterplan, e il rapporto finale le nomina per prime:** le unità del mondo fisico di default (la 4) e lo schizzo di API del §16.7 (la 1).`
     - sostituire alla riga `231` la coda della voce «I ruling del controller sul critico di coerenza» con il testo finale di `rulings.md:460`:
       `Qui le correzioni che contano per chi legge; tutte sono nel piano.`
     - aggiornare nel §4 la voce «Passo 8b» indicando che il piano completo (Task 0–18, bozze prototipi 1–13 e critica a 5 lenti) è committato su `master` ed è pronto per l'apertura di `feat/step8b-physics-wiring`.
  3. Copiare i 5 script GPU da `docs/plans/assets/2026-12-05-step8b/wip/gpu-tools-proto/` (`step8b-compare.mjs`, `overlay-read.js`, `tab-details.js`, `prod-tab.js`, `wasm-requests.js`) in `docs/plans/assets/2026-12-05-step8b/tools/` (nessuno importa `ts/src`).
  4. Aggiornare la tabella «Stato» di `docs/plans/assets/2026-12-05-step8b/wip/README.md`, controllare `git diff --numstat docs/plans/2026-09-27-open-items-round-plan.md` (nessuna cancellazione inattesa), lanciare `scripts/preflight.sh` su `master` (verde sui conteggi base), poi committare su `master`:
     ```sh
     git add \
       docs/plans/2026-12-05-step8b-physics-api-wiring-plan.md \
       docs/plans/2026-09-27-open-items-round-plan.md \
       docs/plans/assets/2026-12-05-step8b/tools \
       docs/plans/assets/2026-12-05-step8b/wip
     git commit -m "docs(8b): piano completo, strumenti GPU e bozze prototipi 4-13"
     ```
- [ ] **Step 1: Aprire il ramo dal commit di Step 0**
  ```sh
  git checkout -b feat/step8b-physics-wiring
  ```
- [ ] **Step 2: Provare la base verde (conteggi di riferimento)**
  - `scripts/preflight.sh`: Rust `223/268` (senza feature), `301/392` (`physics-2d`), `254/304` (`dev-tools`), `347/447` (`--all-features`); `cargo clippy --all-features --all-targets -- -D warnings` pulito; `tsc --noEmit` pulito; `vitest`: `116 passed (116)`, `2249 passed | 7 skipped (2256)`; `MAX_COMMAND_TYPE = 57` su entrambi i lati.
  - `npm --prefix ts run build:wasm` e `npm --prefix ts run build:wasm:physics`: entrambi exit `0`. Nota di base: `npm --prefix ts run build` a questo commit esce `1` con `[vite:worker-import-meta-url] Invalid value "iife" for option "worker.format"` (preesistente, risolto dal Task 7).
- [ ] **Step 3: Preparare lo spazio di tracciamento**
  - Creare `.superpowers/sdd/2026-12-05-step8b-physics-api-wiring-plan/` (gitignorato) con `global-constraints.md` (= sezione `## Vincoli globali` di questo piano, alla lettera) e il registro di avanzamento `progress.md`.

### Task 14: Documenti

> Eseguito dopo il Task 13 in un solo commit docs (`fix`/`docs(8b)`). Le note P1 di `hyperion-masterplan.md` (§16.6 `:825` e riga rischi `:1007`) e la gravità di default in `CLAUDE.md:542` sono già nel Task 4. **Regola lingua (`AGENTS.md`):** i documenti già in inglese restano in inglese; `CLAUDE.md`, agent e skill restano in inglese. I conteggi numerici finali spettano al Task 18.

- [ ] **Step 1: Aggiornare `CLAUDE.md` (in inglese)**
  - Tabella/lista moduli TypeScript: aggiungere le righe per `wasm-loader.ts`, `wasm-glue-core.ts`, `wasm-glue-physics.ts`, `physics-exports.ts`, `physics-wire.ts`, `engine-worker-runtime.ts`, `pending-requests.ts`, `demo/physics-flag.ts` e `demo/physics.ts`.
  - Riga `physics-api.ts`: query come Promise con `PhysicsQueryOptions` (`includeSensors`, `groups`, `exclude`), `PhysicsFrame`, `removed` su callback/eventi, `setGravity(x, y)`, isolamento callback, politica P14 senza fisica; correggere i nomi reali dei metodi joint (`setJointMotor`/`setJointLimits`/`setSpringParams`/`setJointAnchorA`/`setJointAnchorB`/`removeJoint`, chiudendo `docs/plans/2026-09-27-open-items-round-plan.md` §4 `:333`).
  - Riga `worker-bridge.ts` (`:240` a `b60ba08`): precisare che i soli input per il renderer viaggiano **dentro** `renderState`, mentre `seq`, `tickCount` e `physics` (`PhysicsFrame`) viaggiano **accanto** a `renderState` su `tick-done` e non entrano mai nel Render Worker (P17).
  - Riga `engine-worker.ts`: guscio attorno a `createEngineWorkerRuntime`.
  - Sezione Gotchas:
    - `?physics` carica `ts/wasm-physics` tramite `Hyperion.create({ physics: '2d' })`, default `'false'` su `ts/wasm` (`:479`);
    - `MAX_COMMAND_TYPE` `58` (`:591`), `ENGINE_LEVEL_COMMANDS` include `SetGravity` (`57`, sentinel entity `0`, `:634`), e `PHYSICS_ONLY_COMMANDS` legato al braccio no-op di `command_processor.rs`;
    - riscrivere il gotcha "`JointHandle` is opaque branded type" sull'interfaccia `{ __brand, _jointId, _entityA }` (`ts/src/physics-api.ts:4-8`, chiudendo §4 `:394`);
    - documentare `collider_to_entity: HashMap<ColliderHandle, u32>` + `removed_colliders`, tipi di collisione cinematici sui soli sensori, soglia contact-force `0` (strict `>`), mondo di default y-up `unitsPerMeter = 1` / `(0, -9.81)` (`physicsConfig`), e requisito delle due build WASM per `npm --prefix ts run build` / `preflight.sh --full`.
  - Riga Implementation Status per Step 8b.
- [ ] **Step 2: Aggiornare `hyperion-masterplan.md`, `PROJECT_ARCHITECTURE.md`, `docs/deployment-guide.md` e i design Phase 15c/15e**
  - `hyperion-masterplan.md`: marcare lo schizzo del §16.7 (`:829-840`) come **superato nel suo insieme** (in italiano, nota P15 senza riscrivere le righe dello schizzo: la API reale usa `EntityHandle` fluente, callback posizionali `PhysicsAPI` e query `Promise`; rimando a `docs/plans/2026-09-27-open-items-round-plan.md` §2 Passo 8b).
  - `PROJECT_ARCHITECTURE.md`: allineare la sezione fisica a `PhysicsConfig`, mappa collider full-handle, trasporto frame A/B/C e query filtrate.
  - `docs/deployment-guide.md` (**inglese**): documentare entrambe le build (`ts/wasm` core e `ts/wasm-physics` physics) e il requisito per `vite build` con worker ESM (`format: 'es'`).
  - `docs/plans/2026-03-07-phase15c-events-queries-design.md` e `docs/plans/2026-03-20-phase15e-character-controller-design.md` (**inglese**): aggiungere una nota datata (`Note (2026-12-05, Step 8b)`) nei punti in cui il trasporto reale differisce dagli schizzi iniziali (`PhysicsFrame` su `tick-done`, query `Promise` con filtri, tabella ordinata `engine_character_states_*`).
- [ ] **Step 3: Aggiornare i tre agent e il §4 del piano del giro**
  - `.claude/agents/physics-integration-checker.md`: `HashMap<ColliderHandle, u32>` + `removed_colliders`, `removed`, sensori cinematici, `PhysicsConfig`, `SetGravity` (`57`), tabella `engine_character_states_*`, filtri query.
  - `.claude/agents/protocol-sync-checker.md`: `SetGravity = 57`, `MAX_COMMAND_TYPE = 58`, `ENGINE_LEVEL_COMMANDS`, tabella canonica messaggi worker (`engine-worker-runtime.ts`) e confini P17 Mode A.
  - `.claude/agents/harness-check-auditor.md`: `physicsFlag`, `WasmBuildError` su overlay senza ripiego, tab `'Physics'` da 10 check, regola `?physics&bench`.
  - `docs/plans/2026-09-27-open-items-round-plan.md` §4 (sotto la voce Passo 8b):
    - chiudere le due voci preesistenti sui nomi dei joint (`:333`) e su `JointHandle` (`:394`);
    - registrare **P16** (bug del ripiego della Mode A dopo `transferControlToOffscreen` che lascia canvas vuoto per errori non-load, trovato nell'8b e proposto per il passo 10 — riga 10 del §3 invariata);
    - registrare **U4** (command tape rigiocati sulla base fisica corrente fino al timbro `physicsConfig` del passo 9), residuo assenza timeout `ready` (P3), `move_shape` hit events / isolamento `EventBus.emit` e `tickFn` (q4), `up` esplicito perso su `snapshot_restore` fino a HSNP v4, opzioni query differite (`AbortSignal`, `solid`, `exclude` lista).
- [ ] **Step 4: Verifica `git diff --numstat` e commit docs**
  ```sh
  git diff --numstat CLAUDE.md docs/plans/2026-09-27-open-items-round-plan.md
  git add \
    CLAUDE.md \
    PROJECT_ARCHITECTURE.md \
    docs/deployment-guide.md \
    hyperion-masterplan.md \
    docs/plans/2026-03-07-phase15c-events-queries-design.md \
    docs/plans/2026-03-20-phase15e-character-controller-design.md \
    docs/plans/2026-09-27-open-items-round-plan.md \
    .claude/agents/physics-integration-checker.md \
    .claude/agents/protocol-sync-checker.md \
    .claude/agents/harness-check-auditor.md
  git commit -m "docs(8b): CLAUDE.md, masterplan §16.7, guide di deploy, agent e §4 del piano del giro"
  ```

### Task 15: Preflight completo e lint

- [ ] **Step 1:** Eseguire `fnm exec --using=24 bash scripts/preflight.sh --full`, poi `fnm exec --using=24 bash scripts/preflight.sh`, poi `cargo clippy -p hyperion-core --all-features --all-targets -- -D warnings`.
- [ ] **Step 2:** Registrare tutti i conteggi Rust (lib/totali su 4 feature set), vitest (con `HYPERION_REQUIRE_REAL_WASM=1`), dimensioni gz WASM (`wasm` e `wasm-physics`), numero export e coerenza protocollo (`58 = 58`) per il Task 18. Qualunque fallimento apre un commit TDD `fix(8b): …`.

### Task 16: Review: avversariale e i tre checker

> Sotto Antigravity (`docs/handoff/2026-12-05-antigravity-handoff.md` §2.5–§2.6) la review usa subagenti `research` indipendenti invece del tool Workflow di Claude Code.

- [ ] **Step 1: Review avversariale a lenti sull'intervallo `<Task 0 base>..HEAD`:** lanciare subagenti `research` paralleli con questo piano come spec sulle lenti: `protocol`, `physics`, `docs`, `transport-and-time` (code FIFO sull'ack, pre/post-drain, pinning `head`, query a lotti e `PendingRequests`/`fail()`), `harness-teeth` (10 verdetti e `checkPhysics`) e `webgpu` (solo guardia d'invarianza rendering/shader).
- [ ] **Step 2: Tre agent di progetto in parallelo su `<Task 0 base>..HEAD`** passando come brief i file `.claude/agents/`:
  - `physics-integration-checker.md`
  - `protocol-sync-checker.md`
  - `harness-check-auditor.md` (obbligatorio **prima** del Task 17: ogni check del tab `'Physics'` fallisce sul difetto nominato, salta solo dove dovuto, pulisce la scena, gira in Mode A, resta in vista a qualunque aspect e produce messaggi diagnosticabili).
- [ ] **Step 3: Scettici, correzioni test-first e registro:** verificare con subagente scettico ogni finding Critical/Important; applicare correzioni con test rosso prima della fix (`fix(8b): …`), rieseguire l'agent colpito e annotare ogni ruling in `progress.md`.

### Task 17: Verifica GPU (B, C, A)

> Eseguire una gamba per sessione (`chrome-devtools-gpu`, `sh .claude/skills/gpu-check/scripts/gpu-infra.sh up/down` con stesso `TMPDIR`). Passi e aspettative in `.superpowers/sdd/2026-12-05-step8b-physics-api-wiring-plan/task-17<x>-steps.md` e `task-17<x>-expectations.md`; evidenze in `docs/plans/assets/2026-12-05-step8b/`, verdetti in `legs/task-17<x>-result.json` (percorsi locali sostituiti con `<repo>`, `~`, `<tmp>`) + `legs/README.md`.
> Nel `context` di ogni gamba includere alla lettera: `"run no evaluate_script, fetch or curl the steps do not give; a suspicion goes into anomalies; Vite's 304s under ignoreCache are expected"`. Mode A legge canvas `300x150` fino al primo frame disegnato. Ogni leg registra gli `sha256` dei binari `.wasm` e `wasmFeatures`. Se una gamba hardware (Mac/M2 o Mode A su host senza Chromium Wayland/WebGPU in worker) non è eseguibile localmente, registrarlo onestamente nei verdetti e rimandare senza falsi pass.

- [ ] **Step 1: Ricostruire a HEAD le release e avviare `gpu-infra.sh up`** (`build:wasm`, `build:wasm:physics:release`, registrare `sha256sum` / `shasum -a 256`).
- [ ] **Step 2: Gamba `17a` (pagina di default su B, C, A):** verificare `wasmFeatures { physics2d: false, devTools: false, physicsDebug: false }`, 10 tab e 68 check (`B 60/4/4`, `C 61/3/4`, `A 17/47/4`) + M4 `capture.js`/`compare.mjs` in B e C contro `docs/plans/assets/2026-10-14-step8/baseline/` (`0` differenze, nessuna ricattura) + console pulita (solo favicon 404, zero warning physics-absent).
- [ ] **Step 3: Gamba `17b` (`?physics` su `:release` in B, C, A):** `wasmFeatures { physics2d: true, devTools: false, physicsDebug: false }`, 11 tab con `'Physics'` ultimo, totali di 78 (`B 69/5/4`, `C 70/4/4`, `A 26/48/4`), nel tab `'Physics'` `9` pass + `1` skip (`'Physics debug lines'`), confronto dettagli con `tab-details.js` e `step8b-compare.mjs tabs`, console pulita.
- [ ] **Step 4: Gamba `17d` (`?physics&bench` in B, C):** 10 tab, nessun tab `'Physics'`, `wasmFeatures.physics2d === true`, stesse opzioni di `?physics`, M4 `capture.js`/`compare.mjs` contro base passo 8 (`0` differenze in B e C). Poi `gpu-infra.sh down`.
- [ ] **Step 5: Gamba `17c` (`build:wasm:physics:dev`, tab `'Physics'` da solo su B, C, A):** avviare `gpu-infra.sh up`, verificare `wasmFeatures { physics2d: true, devTools: true, physicsDebug: true }` ed eseguire solo il tab `'Physics'` (`window.__tabsOnly = ['Physics']`): `10/10 pass` incluso `'Physics debug lines'`. Poi `gpu-infra.sh down`, ricostruire `build:wasm:physics:release` (verificando SHA identico a `17b`).
- [ ] **Step 6: Gamba `17e` (bundle di produzione `vite preview` su B e A):** `npm --prefix ts run build`, `vite preview` (COOP/COEP da `vite.config.ts`), verificare tramite `wasm-requests.js` + `list_network_requests` che `/` scarichi solo il binario core e `/?physics` solo quello fisico, e con `prod-tab.js` che il tab `'Physics'` abbia gli stessi status di `17b`.
- [ ] **Step 7: Gamba `17f` (negativa su `?physics&mode=B` con `ts/wasm-physics` spostata altrove):** `gpu-infra.sh down`, spostare `ts/wasm-physics` fuori albero, `up` (verifica `root_notes`), navigare `?physics&mode=B`, eseguire `overlay-read.js` entro 10 s verificando `WasmBuildError`, `physics`, `load`, `build:wasm:physics`, `tabs: 0`, `hasEngine: false`, nessun `Mode: [ABC]` né hang; poi `down`, ripristinare `ts/wasm-physics` verificando `sha256` uguale a `17b`, e `up` / `down` finale pulito.

### Task 18: Numeri, auditor, review finale, merge, memoria, rapporto

- [ ] **Step 1: Ricontare con i comandi reali e aggiornare `CLAUDE.md`, `SKILL.md` e piano del giro:**
  - Rust lib/totali (`cargo test -p hyperion-core` con nessuna feature, `physics-2d`, `dev-tools`, `--all-features`, più conteggi `--lib` per modulo con l'uno-liner `awk` di `CLAUDE.md`) e conteggi `verify_*`;
  - Vitest totale (`Test Files`, `Tests`, `skipped`) + `HYPERION_REQUIRE_REAL_WASM=1` + conteggi per file citati da `CLAUDE.md` (`hyperion.test.ts`, `backpressure.test.ts`, `entity-handle.test.ts`, `physics-api.test.ts`, `cull-pass.test.ts`, `lighting-api.test.ts`, `worker-bridge.test.ts`, `wasm-loader.test.ts`, `real-wasm.test.ts`, `physics.test.ts`, `physics-flag.test.ts`, `check-wasm-exports.test.ts`);
  - Export/dimensioni gz WASM, `MAX_COMMAND_TYPE = 58`, `58` varianti `CommandType`, `37` metodi fisici del produttore, conteggi harness 68 vs 78.
- [ ] **Step 2: `claude-md-auditor` con merge-base `<Task 0 base>` e review finale a due sedi** (sede 1: codice e piano; sede 2: verifica numerica documenti vs artefatti e clausole C1–C6 del criterio d'uscita). Applicare eventuali correzioni (`docs(8b): …`).
- [ ] **Step 3: `scripts/preflight.sh --full` finale verde su albero pulito.**
- [ ] **Step 4: Merge `--no-ff` su `master` e push (autonomia del giro, `AGENTS.md`):**
  ```sh
  git checkout master
  git merge --no-ff feat/step8b-physics-wiring -m "Merge branch 'feat/step8b-physics-wiring'"
  git push origin master   # timeout 2 minuti; se pende, fermare e chiedere al proprietario
  ```
- [ ] **Step 5: Aggiornare copia memoria e stato del piano del giro:**
  - `docs/plans/2026-09-27-open-items-round-plan.md` (§3 riga `8b` → `fatto`; §4 Passo 8b chiuso con SHA del merge e gambe GPU; elenco `8c → 10 → 9`);
  - `docs/handoff/claude-memory/{MEMORY.md,round-pending-decisions.md}` (aggiornare copia nel repo, `handoff §1.6`).
- [ ] **Step 6: Rapporto finale in italiano al proprietario,** che nomina **per prime le due deviazioni dal masterplan**:
  1. **Deviazione P1 (§16.6 e riga 1007):** mondo fisico di default y-up a `unitsPerMeter = 1` e gravità `(0, -9.81)` (al posto di `length_unit = 100` in pixel space e dell'assert in debug);
  2. **Deviazione P15 (§16.7):** schizzo API del §16.7 marcato superato nel suo insieme;
  seguito da: risultati per modo (`C`, `B`, `A`), stato dei 10 check in `'Physics'`, esiti leg GPU `17a`–`17f`, voci registrate in §4 (inclusa **P16** per il passo 10) e SHA del merge.

## Rischi e punti aperti

1. **Temporizzazione Mode A/B nel tab `'Physics'`:** le attese devono misurare `tickCount` (con contatore `postTick` di riserva e barriera `queryAABB` quando `entityCount === 0` in Mode A, perché `worker-bridge.ts:474` scarta lo stato a 0 entità); a `unitsPerMeter = 1` Rapier addormenta sotto `0.4 u/s` per `2 s` (P11) e distanza di predizione `0.002 u`.
2. **Latenza di 1 frame tra `flush` e `pre-drain` in Mode B/A:** `tick(dt)` svuota i `PhysicsFrame` già arrivati prima di inviare il nuovo `tick`, quindi il frame prodotto dal worker al tick `k` viene recapitato alle callback al tick `k+1` (e l'eventuale evento pre-teletrasporto in volata va assorbito con `waitTicks(3)` prima di armare contatori post-teletrasporto, come nel check #4).
3. **Worker ES da `dist` non provabili headless:** solo la gamba `17e` (`vite preview` + `wasm-requests.js` + `prod-tab.js`) verifica i chunk `.wasm` reali del bundle di produzione in B e A.
4. **Copertura `@ts-ignore` / specifier dinamici:** `wasm-glue-physics.ts` usa `// @ts-ignore` per permettere `tsc` senza `ts/wasm-physics`, e `real-wasm.fixture.ts` importa dinamicamente via `/* @vite-ignore */`; solo `vite build` (`preflight --full`) e L2 catturano uno specifier errato.
5. **Fixture Node `--target web` su `wasm-bindgen`:** `loadNodeRealWasm` chiama `default({ module_or_path: bytes })`; un cambio futuro di contratto di `wasm-pack` potrebbe richiedere l'aggiornamento della fixture L2.
6. **`ts/wasm` stantio rispetto a `SetGravity` (57):** una build core pre-Task 5 tratta `57` come opcode sconosciuto e scarta il resto del lotto; `guard-stale-wasm.sh` e `gpu-infra.sh` avvisano per mtime su entrambe le build, senza bloccare.
7. **Portabilità hook senza `dash`:** su Fedora `guard-stale-wasm.test.sh` verifica `sh` e `bash` (`12` casi passati); `dash` è assente su questo host e va verificato anche su macOS (`bash 3.2`).
8. **Ordine `CommandType` e `guard-protocol-drift.sh`:** Rust e TS restano allineati al Task 5 (`57` -> `MAX_COMMAND_TYPE = 58`) nello stesso commit.
9. **Ripiego Mode A dopo `transferControlToOffscreen` (P16):** un errore non-load lascia il canvas vuoto dietro l'overlay; `17f` prova `WasmBuildError` in Mode B; il difetto Mode A entra nel §4 per il passo 10.
10. **Variante `:dev` (`17c`) vs `:release` (`17b`):** `dev-tools` cambia gli esiti di altri tab (`Determinism hash`), quindi `17c` esegue il solo tab `'Physics'` (`window.__tabsOnly = ['Physics']`).
11. **Copertura Safari/WebKit differita al passo 9:** il trasferimento dei buffer `PhysicsFrame` su `tick-done` non è ancora misurato in WebKit fino al passo 9.
12. **`state_hash` cambia attraverso Step 8b:** la copertura di `gravity`, `length_unit` e `controller.up` modifica l'hash per design; confronti cross-version che attraversano l'8b differiscono.
13. **Promise pendenti a `destroy()` e `LeakDetector`:** test e harness devono raccogliere o attendere le query pendenti (rifiutano `AbortError`) e chiamare sempre `destroy()` in `afterEach` per evitare `EnvironmentTeardownError`.
14. **Gate 400 KiB Build Fisica:** la build release fisica pesa `340 733 B` gzip (`~83,2%` del tetto `409 600 B`), margine sufficiente per il passo ma da monitorare nei passi futuri.
15. **Catena di conteggi condivisi:** i totali di `CLAUDE.md`, `SKILL.md`, `tab-runner.js` e piano del giro vanno sempre ricalcolati dai comandi reali nel Task 18.

## Sotto-decisioni, decise dal controller il 2026-12-05 (delega del proprietario)

Il proprietario ha delegato le scelte al controller il 2026-10-14 («dobbiamo puntare al miglior prodotto possibile») con diritto di ribaltamento; il record italiano sintetico entra nel §2 del piano del giro al Task 0 Step 0 (`docs/plans/2026-09-27-open-items-round-plan.md`). Qui le opzioni confrontate, i pro/contro e i ruling vincolanti (`rulings.md` P1–P17, U1–U5).

1. **Forma delle query e stato per entità in Mode A e B: H1-Q, ibrida e identica nei tre modi.**
   - *Scelta:* ogni `engine_update` produce un `PhysicsFrame` (`collisions`, `contactForces`, tabella ordinata dei controller da `engine_character_states_*`) trasportato su `tick-done` **accanto** a `renderState` e accodato FIFO nell'ack (sopra il filtro del mondo vuoto in Mode A, mai inoltrato al Render Worker: P17). Il facade drena `pre-drain -> bridge.tick -> post-drain -> ids.advance`. `isGrounded`/`isSlidingDownSlope` restano sincroni sull'ultima tabella; `raycast`/`queryAABB`/`queryCircle` restituiscono una `Promise` con filtri (`includeSensors`, `groups`, `exclude`) ed eseguono a lotti davanti a `tick` (o al microtask seguente in pausa), con `tick` ancorato a `head` (`extractUnread(sab, head)`). Ogni callback è isolata nel proprio `try/catch`; `PendingRequests` applica la politica per genere P5 (query -> `AbortError` su `destroy()` / `Error` su `fail()`; `state-hash` -> `null`). Lo schizzo §16.7 è marcato superato (P15: seconda deviazione dal masterplan).
   - *Pro:* unico contratto nei tre modi; ritardo zero per `isGrounded` (design 15e); nessun secondo motore di query oltre `QueryPipeline` di Rapier (§16).
   - *Contro:* costo minimo di un microtask/round-trip per le query; riscrittura dei vecchi test sincroni `null`/`[]`.
   - *Scartate:* tutto asincrono (rompe il salto platform per ritardo di 1 frame), query sincrone su snapshot (duplica l'indice query), sola Mode C (manca il criterio d'uscita), tipo di ritorno dipendente dal modo.

2. **Come app e harness caricano la build fisica: opzione (a), `Hyperion.create({ physics: '2d' })` in `wasm-loader.ts`.**
   - *Scelta:* default `false` (core `<200 KB` gz), opt-in `'2d'` (`<400 KiB` gz). `wasm-loader.ts` racchiude i due `import()` dinamici verso `wasm-glue-core.ts` e `wasm-glue-physics.ts` (`// @ts-ignore` così `tsc` e Vite dev funzionano anche senza `ts/wasm-physics`, mentre `npm run build` richiede entrambe le build con `worker.format: 'es'`: P8). Un solo elenco (`ts/src/physics-exports.ts`, 12 export e rispettive arità `fn.length`) guida `featuresOf`, `check:wasm-exports` e `core`-check (P4). `WasmBuildError` rifiuta subito senza ripiego silenzioso; `WorkerStartError` fa avanzare la catena `A -> B -> C` portando `{ build, physicsConfig }` fino a C (P3).
   - *Pro:* scelta runtime per istanza engine in ogni modo da un solo bundle; nessuna API proprietaria Vite nel codice runtime; build stantia subito intercettata tramite arità ed export check.
   - *Contro:* ogni bundle di produzione include due `.wasm` (~71 KB + ~341 KB gz); `@ts-ignore` richiede `vite build` / L2 per verificare lo specifier fisico.
   - *Scartate:* `import.meta.glob` (nonstandard e bundle silenziosamente rotto), import tipizzato (rompe `tsc` senza build fisica), glue condiviso, loader iniettato, due worker, build fisica sempre inclusa o sovrascritta in `ts/wasm`.

3. **Correzione di `collider_handle_to_entity`: dentro il passo come primo Task, opzione (a) (`HashMap<ColliderHandle, u32>` + `removed_colliders`).**
   - *Scelta:* sostituire `Vec<Option<u32>>` indicizzato per sola arena con `HashMap<ColliderHandle, u32>` sulla handle intera (generazione inclusa) + `removed_colliders` svuotato in `step()` **dopo** entrambi i drain, quindi esportare `REMOVED` al byte `10` di `HyperionCollisionEvent` (12 byte invariati) e `removed` posizionale in coda alle callback TS.
   - *Pro:* lookup esatto anche sotto riuso LIFO immediato in tutte e 6 le vie di rimozione (despawn, spawn su id vivo, sostituzione body/collider, `DestroyRigidBody`, `DestroyCollider`); zero perdita di `Stopped` di uscita.
   - *Contro:* aggiornamento meccanico di ~9 siti test in `physics.rs`; lookup SipHash (~6–23 ns vs 1–2 ns, trascurabile per frame).
   - *Scartate:* sola lista dei rimossi senza generazione completa, `user_data` (0 valido), azzeramento immediato (perde tutti gli `Stopped` di rimozione), rinvio.

4. **Ambito della fisica consegnata: O3, «corretta di default».**
   - *Scelta:* (i) i soli sensori accettano anche `KINEMATIC_FIXED | KINEMATIC_KINEMATIC` nei tre siti (build, `SetColliderSensor`, restore); (ii) soglia contact-force `0` con `>` documentata e fissata; (iii) mondo di default y-up `unitsPerMeter = 1` e gravità `(0, -9.81)` (P1: **prima deviazione dal masterplan**, reversibile insieme via `PhysicsConfig::default()` / `resolvePhysicsConfig` legati da test U2), configurabile in creazione (`physicsConfig`, mantenuto da `reset()` e restore) e a runtime (`SetGravity = 57`, `MAX_COMMAND_TYPE = 58`, risveglio corpi dinamici e ricalcolo `up` non esplicito), validazione in ogni build e `state_hash` sui parametri mondo/controller; (iv) robustezza (callback isolate, P5 `PendingRequests`, P14 hook/tabella assenza fisica, Mode B `readyReject`).
   - *Pro:* i trigger cinematici funzionano subito; i corpi cadono verso il basso nella scala naturale della camera di default (alta 20 unità) senza soglie di sonno/predizione sproporzionate; un mondo in pixel resta a un parametro (`{ unitsPerMeter: 100 }`).
   - *Contro:* opcode nuovo 57 protetto dalla guardia di deriva; 13 test Rust preesistenti migrati al mondo pixel esplicito `pixel_world()`.
   - *Scartate:* O1 solo wiring (sensori cinematici muti, caduta verso l'alto), O2/O5/O6 parziali, O4 con HSNP v4.

5. **Verifica nell'harness e nei test: opzione D con regola `?bench` e tre livelli L1/L2/L3.**
   - *Scelta:* pagina `?physics` (`physicsFlag`) con 11 tab (`'Physics'` da 10 check in fondo, verdetti puri + modello, `gravityScale(1)` solo nel check 10 con config `(0, -20)` + runtime `(8, 0)`), mai su `?bench` (`?physics&bench` usa le stesse opzioni fisiche per il confronto pixel M4 contro la base del passo 8 senza tab `'Physics'`), default a 10 tab / 68 check intatti; flag invalido o `create()` rifiutato mostrano `#overlay` senza ripiego né tab (P6, P7). L1 sempre attivo con finti, L2 (`real-wasm.test.ts`) su WASM reale C/B/A obbligatorio sotto `HYPERION_REQUIRE_REAL_WASM=1` in `preflight --full` (P9), L3 contratti Rust, e gambe GPU `17a`–`17f` (P13).
   - *Pro:* copre end-to-end tutti i modi senza falsare la pagina di default né rompere `capture.js`/`compare.mjs`.
   - *Contro:* mantenimento delle fixture L2 e dei doppi totali harness (`68` default, `78` `?physics`).
   - *Scartate:* tab su ogni pagina, niente tab, modifica di Debug Tools, fisica come default harness, soli test headless.
