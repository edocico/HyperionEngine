# Passo 8b del giro — la PhysicsAPI collegata alla WASM: piano di implementazione

> **Per chi esegue:** seguire l'adattamento Antigravity in `docs/handoff/2026-12-05-antigravity-handoff.md` (§2.5–§2.6: un task alla volta in sequenza; verifica tramite subagenti `research` e comandi con `fnm exec --using=24`). Gli step usano le checkbox (`- [ ]`).

HEAD base codice `b60ba08` (con commit di handoff su `master`), 2026-12-05 / 2026-12-07. Branch `feat/step8b-physics-wiring`, base: il commit di questo piano e dell'aggiornamento §2/§4 nel piano del giro su `master` (Task 0, Step 0). Ogni `file:riga` è verificato a quel HEAD; dopo un task, le righe dei task successivi si ritrovano col testo citato.

**Goal:** in ogni modo `Hyperion.create({ physics: '2d' })` carica la build fisica (`ts/wasm-physics`) e la `PhysicsAPI` lavora sul motore vero. Le callback di collisione, dei sensori e delle forze di contatto ricevono gli eventi di ogni update una volta sola e in ordine, con l'entità giusta anche quando Rapier riusa l'indice di un collider rimosso, con `removed` vero quando un collider ha lasciato la simulazione, e sempre prima che l'id rimosso torni libero. `raycast`, `queryAABB` e `queryCircle` restituiscono una Promise, accettano i filtri `includeSensors` (default false), `groups` ed `exclude`, e rispondono sul motore dopo ogni update chiesto prima di loro. `isGrounded` e `isSlidingDownSlope` restano sincroni e leggono l'ultima tabella dei controller. Il mondo fisico di default diventa y-up, con `unitsPerMeter` 1 e gravità (0, −9,81): una deviazione dal masterplan, la prima del rapporto. `physicsConfig` configura il mondo alla creazione, `engine.physics.setGravity` (comando 57) la gravità a runtime; i sensori scattano anche coi corpi cinematici. Una build che manca, o che non ha la fisica, fa rifiutare `create()` con un `WasmBuildError`, senza ripieghi silenziosi. L'harness ha una pagina `?physics` col tab 'Physics' (10 check) in B, C e A; la pagina di default non cambia.

**Architettura:**

- (1) **Rust, la mappa dei collider** (decisione 3, Task 1-2): `collider_to_entity` diventa `HashMap<ColliderHandle, u32>` sulla handle intera (oggi un `Vec` per indice d'arena, `physics.rs:471-474`). La lista `removed_colliders` la riempiono solo `remove_live_collider` e `remove_body_and_colliders`, e `step()` la svuota subito dopo i due drain dei canali. Il record di collisione porta il flag REMOVED di Rapier (`removed: u8` al byte 10, `_pad: u8` all'11: resta di 12 byte), e TS lo espone come `CollisionEvent.removed`, in coda agli argomenti delle callback.
- (2) **Rust, cosa consegna** (decisione 4 (i)-(ii), Task 3): `collision_types_for(is_sensor)` dà ai soli sensori anche `KINEMATIC_FIXED | KINEMATIC_KINEMATIC`, nei tre punti dove un collider riceve il tipo: la costruzione (`physics.rs:834`), `SetColliderSensor` (`physics_commands.rs:427`) e la catena del restore (`physics.rs:1311-1322`). La soglia delle forze di contatto resta 0, confrontata con `>`, e un test ne fissa il ritmo.
- (3) **Rust, il mondo fisico** (decisione 4 (iii), P1, P2, U2, Task 4-5): `PhysicsConfig { units_per_meter, gravity }`, di default 1 e (0, −9,81 × `unitsPerMeter`); `Engine::configure_physics(cfg) -> bool` valida, salva la base e la applica; `reset()` e `snapshot_restore` ripartono dalla base (nel restore vincono gravità e `length_unit` dello snapshot, validati). `SetGravity` (57, 8 byte, sull'entità 0, intercettato prima dell'ECS come i comandi della luce) sveglia i corpi dinamici e ricava di nuovo l'`up` dei controller che non l'hanno esplicito; il core ha un braccio no-op per il 57. `state_hash` copre gravità, `length_unit` e l'`up` di ogni controller. I test che contano sul vecchio default passano a un mondo in pixel esplicito (`pixel_world()`) o si adattano.
- (4) **Rust, la tabella e i filtri** (decisione 1 (ii), (v), Task 6): `engine_character_states_count`/`_ptr` danno coppie u32 (id esterno, grounded | sliding << 1) ordinate per id, riempite alla fine di `Engine::update`. `engine_physics_raycast`, `_overlap_aabb` e `_overlap_circle` prendono in coda `flags, groups, exclude`: bit 0 EXCLUDE_SENSORS, bit 1 USE_GROUPS, bit 2 USE_EXCLUDE; 0 è il `QueryFilter::default()` di oggi.
- (5) **TS, la build** (decisione 2, P3, P4, P8, P9, P12, U2, Task 7): `wasm-loader.ts` contiene i due soli `import()` di glue, verso `wasm-glue-core.ts` e `wasm-glue-physics.ts` (moduli di una riga, il secondo sotto `// @ts-ignore`). `loadEngineGlue(build)` restituisce il glue inizializzato col suo `InitOutput`; `featuresOf` ne legge `{ physics2d, devTools, physicsDebug }`, e `physics2d` vale solo se ci sono tutti gli export dell'elenco unico, con la loro arità. Gli errori sono due classi, `WasmBuildError` e `WorkerStartError`. `HyperionConfig.physics?: false | '2d'`; un oggetto `{ build, physicsConfig }` va alle tre factory lungo tutta la catena A→B→C; `ready { features }`, `EngineBridge.wasmFeatures`, `engine.wasmFeatures`; `physicsConfig` si applica prima di `ready` in ogni modo; `worker: { format: 'es' }` in Vite.
- (6) **TS, il frame e la `PhysicsAPI`** (decisione 1, P4, P5, P14, Task 8): `physics-wire.ts` contiene il formato del frame fisico (i record da 12 e 20 byte e la tabella dei controller), `capturePhysicsFrame`, `servePhysicsQuery` e la codifica dei filtri. La `PhysicsAPI` perde `_init` e `memory`: decodifica i frame che il facade le passa, applica la tabella, isola ogni callback e risponde alle query con una Promise. Senza fisica vale la tabella di politica di P14, con un solo avviso dev per motore dal hook di `BackpressuredProducer.writeCommand` sull'insieme `PHYSICS_ONLY_COMMANDS`. `Hyperion.tick` diventa: drain, `bridge.tick`, drain, `ids.advance`. In Mode C `createDirectBridge` cattura il frame subito dopo `engine_update`, fuori dai due rami del conteggio, e risponde alle query alla chiamata.
- (7) **TS, il tick legato al suo flush** (decisione 1, Task 9): il messaggio di tick porta `head`, la testa di scrittura dopo il suo flush, e il worker legge con `extractUnread(sab, head)`; la Mode C passa la sua.
- (8) **TS, Mode A e B** (decisione 1 (iii)-(vi), P5, P12, P17, U3, Task 10): il nucleo del worker estratto (`engine-worker-runtime.ts`, con `post` e `loadWasm` iniettati) contiene la tabella dei messaggi, e `engine-worker.ts` resta un guscio. Il frame viaggia su `tick-done` come campo `physics`, accanto a `renderState`, accodato FIFO nell'istruzione che conferma il tick: sopra il filtro della Mode A, e mai inoltrato al render worker. Le query viaggiano a lotti: un messaggio `physics-query` davanti al messaggio di tick, una `physics-query-result` per lotto. `PendingRequests` ha una politica per tipo di richiesta; il bridge registra il suo primo fallimento (`fail()`); la Mode B ha il suo `readyReject`, e ogni worker `onerror` e `onmessageerror`.
- (9) **Harness** (decisione 5, P6, P7, P10, P11, U5, Task 11): `physicsFlag` (`demo/physics-flag.ts`) legge la pagina; `main.ts` crea il motore sulla build fisica con `physicsConfig` di gravità (0, −20) a `unitsPerMeter` 1, e mette nell'overlay un flag non valido o un `create()` rifiutato. Il tab 'Physics' (`demo/physics.ts`, 10 check, verdetti puri con fixture, `checkPhysics` provato su un motore modello che inietta difetti) è l'ultimo, e c'è solo su una pagina `?physics` che non sia di bench.
- (10) **Test e strumenti** (decisione 5, P9, P13, Task 12-13): L1 (finti, girano sempre), L2 (la WASM fisica vera in C, B e A, con B e A attraverso il nucleo del worker in loopback, obbligatoria sotto `HYPERION_REQUIRE_REAL_WASM=1`), L3 (Rust, nei Task 1-6); `check:wasm-size:physics` (409 600 B gz), `check:wasm-exports`, `preflight --full` (le due build prima di `tsc`, poi il bundle), i hook, `tab-runner.js` e la skill `/gpu-check`.

**Cosa non cambia:** la pagina di default dell'harness: 10 tab, 68 check, gli stessi id, quindi la base M4 del passo 8 (`docs/plans/assets/2026-10-14-step8/baseline/`) e `capture.js`/`compare.mjs`, fissati per SHA, restano validi senza ricattura. Il rendering: nessuno shader, pass o buffer GPU; `GPURenderState` e il suo trasporto; il render worker della Mode A, col suo filtro (`worker-bridge.ts:272`) e la sua transfer list (`:303-310`). HSNP v3 (gravità e `length_unit` ci sono già, `physics.rs:1019-1021`). La dimensione dei record degli eventi (12 e 20 byte), il formato del ring buffer e i comandi esistenti. L'API fisica di `EntityHandle`, i joint, `enableEvents`. Le regole della quarantena degli id. Gli export del core e la sua soglia di 200 KB. Il timestep fisso. L'isolamento degli hook del `GameLoop` (`tickFn` resta non isolato: §4). La build fisica di produzione resta solo `physics-2d` (invariante I-6 della Phase 16).

**Cosa cambia, osservabile:**

- **Sulla build fisica** eventi, query e stato dei controller funzionano in ogni modo; oggi non fanno nulla (`hyperion.ts:123-124`). Le query restituiscono una Promise ed escludono i sensori di default.
- **Sulla build senza fisica** le query rifiutano con un `Error` che nomina la build e `physics: '2d'` (oggi `null` e `[]`), `isGrounded` dà false, e un avviso dev scatta una volta, al primo uso.
- **Le callback** di collisione e dei sensori ricevono in coda `removed`; un corpo cinematico fa scattare un sensore; una callback che lancia non ferma più il motore.
- **Il mondo di default** cade verso il basso a −9,81 unità/s², con `length_unit` 1 (oggi (0, +980) a 100: verso l'alto nella vista y-up). Scene e command tape che contano sul mondo di default si comportano diversamente; gli snapshot portano gravità e `length_unit` propri e li ripristinano.
- **Il protocollo.** `SetGravity` è il comando 57, e `MAX_COMMAND_TYPE` passa a 58: una `ts/wasm` costruita prima del passo scarta il resto del lotto dopo un `setGravity`. I metodi fisici del produttore passano da 36 a 37.
- **La creazione.** `Hyperion.create` accetta `physics` e `physicsConfig`, ed `engine.wasmFeatures` riporta le feature caricate. Una build mancante o senza fisica fa rifiutare `create()` con un `WasmBuildError`. La Mode B rifiuta `ready()` invece di bloccarsi (oggi `worker-bridge.ts:117-120`, `:131-132`).
- **Le richieste in sospeso.** A `destroy()` un `getStateHash` risolve `null` (oggi non si chiude mai) e le query rifiutano con `AbortError`.
- **Il bundle e l'hash.** `npm run build` torna a funzionare (oggi esce 1), ma richiede le due build WASM. `state_hash` cambia valore attraverso il passo.
- **Il ring.** Sotto ritardo tiene fino a un frame di comandi in più, perché un tick legge solo fino alla sua testa.
- **L'harness.** La pagina `?physics` ha 78 check (i dieci tab più 'Physics'); `?physics&bench` confronta i dieci tab sulla build fisica con la base del passo 8; la pagina di default resta a 68 check.
- **I test Rust.** 13 test (misurati nello specchio al Task 4) passano a un mondo in pixel esplicito o si adattano.
- **Il preflight.** `preflight --full` costruisce le due build prima di `tsc`, misura entrambe, controlla gli export e impacchetta.

**Tech stack:** Rust 1.97.1 e Rapier2D 0.34 (feature `physics-2d`), TypeScript, Vite 6 e vitest 4 (Node 24), wasm-pack 0.14.0 (wasm-bindgen `--target web`), `wasm-opt` di binaryen, WebGPU (Chrome su Metal, M2 Pro), `chrome-devtools-gpu`, esecuzione sequenziale con subagenti Antigravity e verifiche GPU via `chrome-devtools-gpu` (handoff §2.6).

**Decisioni del proprietario, da non richiedere** (piano del giro: §3 riga 8b, `:268`; l'ordine, `:251`; la delega, `:71`):

- **Il passo:** `PhysicsAPI._init(wasm)` non ha chiamanti, quindi nel facade reale eventi di collisione, `raycast`, `queryAABB`/`queryCircle` e `isGrounded` non fanno nulla. In Mode C basta collegarla; in Mode A e B la WASM è nel worker e serve un protocollo nel bridge, per gli eventi e per le query. Le tre domande della riga le ha decise il controller (sotto): la forma delle query in A e B; come un'app e l'harness ottengono la build fisica; la correzione di `collider_handle_to_entity`.
- **Criterio d'uscita:** «Test sul collegamento in ogni modo; un check nell'harness con la build fisica (oggi l'harness carica `ts/wasm` senza `physics-2d`)».
- **Ordine del giro:** 6 → 7 → 8 → 8b → 8c → 10 → 9. La Mode A torna al passo 10, e lì va proposto il suo ripiego dopo il trasferimento della tela (P16); Safari va al passo 9.
- **La quarantena degli id** (passo 1b, `docs/plans/2026-09-27-id-reuse-design.md:55`): il rilascio avviene dopo `_dispatch`, perché l'ultima uscita di un sensore nomina l'entità vecchia.
- **La delega** (2026-10-14): «le decisioni prendile tu dopo un'accurata analisi dei pro e contro; dobbiamo puntare al miglior prodotto possibile, con la qualità migliore che riusciamo ad ottenere». Il proprietario può ribaltare ogni scelta.
- **Il masterplan è l'autorità:** ogni deviazione si registra, e il rapporto la nomina per prima. In questo passo sono due: le unità di default (decisione 4) e lo schizzo del §16.7 (decisione 1).

**Decisioni del controller** (2026-12-05, su delega). Le ha preparate il pannello `wf_8a4584d0-dca`: tre lenti e un giudice per forca, poi un critico di coerenza, i cui 17 problemi (P1-P17) e 5 punti aperti (U1-U5) il controller ha deciso uno per uno. Il record è nel §2 del piano del giro (inserito al commit di handoff; il Task 0 Step 0 aggiorna i rimandi delle righe `:82` e `:231`); opzioni, pro e contro sono nell'ultima sezione di questo piano.

1. **La forma delle query e dello stato in A e B: H1-Q, uguale nei tre modi.**
   - Ogni `engine_update` dà un frame fisico: eventi più la tabella dei controller, da un export Rust nuovo.
   - Il frame viaggia accanto a `renderState`, accodato FIFO nella conferma del tick. Il facade svuota la coda prima e dopo `bridge.tick`, sempre prima di `ids.advance`.
   - Le query sono Promise con filtri. In C rispondono alla chiamata; in A e B viaggiano a lotti davanti al messaggio di tick, anche a motore in pausa. Ogni tick è legato al suo flush.
   - Le callback sono isolate.
   - Lo schizzo del §16.7 (`hyperion-masterplan.md:829-840`) si segna superato nel suo insieme (P15).
2. **La build fisica: un'opzione di config, `physics: '2d'`, risolta a runtime da `wasm-loader.ts`.**
   - `ready` riporta le feature, lette da un solo elenco di export che fissa anche l'arità di ogni wrapper (P4).
   - `WasmBuildError` si rilancia senza provare altri modi; `WorkerStartError` fa proseguire la catena (P3).
   - `worker.format 'es'`, e una soglia di 400 KiB gz sulla build fisica.
   - `npm run build` richiede le due build, e lo si scrive (P8).
3. **La correzione di `collider_handle_to_entity`: nel passo, come primo task.**
   - Una mappa sulla handle intera e una lista dei rimossi, svuotata in `step()`.
   - Poi il flag REMOVED nel record. Nessun cambio di HSNP né di `state_hash`.
4. **Cosa consegna la fisica collegata: O3, «corretta di default».**
   - I sensori prendono le coppie cinematiche.
   - La soglia delle forze di contatto resta 0 ed è documentata.
   - `physicsConfig` alla creazione, come base che `reset()` e il restore tengono, più `setGravity` (57) a runtime; il default va a y-up, `unitsPerMeter` 1, gravità (0, −9,81), una deviazione dal masterplan (P1). Configurazione, `SetGravity` e restore validano l'input.
   - Le callback sono isolate; le risposte in sospeso si chiudono con una politica per tipo (P5); un avviso dev segnala la fisica usata senza la build fisica, con un solo insieme di opcode e una sola tabella (P14); la Mode B rifiuta `ready`.
5. **La verifica: D, con la regola del bench.**
   - La pagina `?physics` aggiunge in fondo un tab 'Physics' di 10 check (U5, P10, P11), mai su una pagina `?bench`. `?physics&bench` confronta i dieci tab sulla build fisica con la base M4 del passo 8 (P7).
   - Un flag non valido, o un `create()` rifiutato, fa fermare la pagina con l'errore nell'overlay (P6, P7).
   - I test hanno tre livelli: L1 con finti, L2 sulla WASM vera con un solo gate (P9), L3 in Rust.
   - Le gambe GPU sono sul Mac (P13).

**Fatti verificati** (a `b60ba08`, nel checkout e in uno specchio di quel commit):

- **Il collegamento manca.**
  - Il facade crea la `PhysicsAPI` e le dà solo il produttore (`hyperion.ts:123-124`). `_init` (`physics-api.ts:130-132`) non ha chiamanti, quindi `_dispatch` (chiamato a `hyperion.ts:876`) esce subito (`physics-api.ts:242`) e le query danno `null` e `[]` (`:281-309`).
  - `_dispatch` leggerebbe `this._wasm.memory.buffer` (`:245`), ma il namespace di un glue `--target web` non ha `memory`: la memoria la dà `engine_memory()` (`lib.rs:553`).
  - Le callback girano senza guardia (`physics-api.ts:256-278`), dentro `tickFn`, che il `GameLoop` non isola (`game-loop.ts:168-169`). Gli hook invece li isola (`:16`).
- **Il trasporto.** `tick-done` non porta eventi (`engine-worker.ts:85-88`). La Mode B tiene solo l'ultimo stato (`worker-bridge.ts:139-166`). La Mode A conferma il tick sopra il filtro del mondo vuoto (`:258-259`, `:272`) e inoltra al render worker solo `{ renderState }` (`:303-310`). La Mode C importa `../wasm/hyperion_core.js` e scarta l'`InitOutput` (`:382-391`).
- **I fallimenti.**
  - Il `ready` della Mode B ha solo il resolve (`worker-bridge.ts:117-120`), e un messaggio `error` finisce solo nel log (`:131-132`): una WASM che non si carica blocca `create()` per sempre. La Mode A rifiuta (`:263-265`), poi la catena passa alla B, che si blocca.
  - Nessun worker ha `onerror` né `onmessageerror`.
  - `destroy()` non chiude le richieste di hash in sospeso (`:187-190`).
  - `main()` non ha catch (`main.ts:280`; `create` a `:74`).
- **La build.**
  - C'è un solo import di glue per modo: `engine-worker.ts:41`, e il default di `createDirectBridge` (`worker-bridge.ts:384`), entrambi verso `../wasm`. Il messaggio di init porta solo il SAB (`engine-worker.ts:16-19`; `worker-bridge.ts:169`, `:337`).
  - `vite build` esce 1: `[vite:worker-import-meta-url] Invalid value "iife" for option "worker.format" - UMD and IIFE output formats are not supported for code-splitting builds.` `ts/vite.config.ts` non ha la chiave `worker`, e i worker sono già moduli (`worker-bridge.ts:109-112`, `:228-235`).
  - `preflight --full` (`scripts/preflight.sh:70-76`) costruisce le due build release dopo `tsc` e vitest (`:66-67`), dà una soglia solo al core e non impacchetta.
  - `guard-stale-wasm.sh:22-29` e `root_notes` di `gpu-infra.sh` (`:220-235`) guardano solo `ts/wasm`.
- **Gli export.**
  - Il core (`build:wasm`) ne ha 46, la build fisica 59. Quelli solo fisici sono 13: `engine_character_grounded`/`_sliding`, `engine_collision_events_count`/`_ptr`, `engine_contact_force_events_count`/`_ptr`, `engine_physics_body_count`, `engine_physics_configure`, `engine_physics_overlap_aabb`/`_circle`/`_results_ptr`, `engine_physics_raycast`/`_result_ptr`.
  - I wrapper del glue dichiarano ogni parametro, quindi `fn.length` ne dà l'arità: oggi `raycast` 5, `overlap_aabb` 4, `overlap_circle` 3, `configure` 3.
  - Dimensioni (build non release): core 199 978 B (71 055 B gz), fisica 870 813 B (339 778 B gz, l'83% di 409 600).
- **Il mondo di default.**
  - `HyperionPhysicsWorld::new()` ha gravità (0, 980) e `length_unit` 100 (`physics.rs:296-309`), quindi cade verso l'alto nella vista y-up, alta 20 unità (`hyperion.ts:626`).
  - `engine_physics_configure` non ha chiamanti TS né validazione (`lib.rs:565-577`).
  - `reset()` (`engine.rs:452`, `:458`) e `snapshot_restore` (`:997-999`) ripartono da `new()`, e il restore legge gravità e `length_unit` senza validarli (`physics.rs:1233-1235`). `state_hash` (`engine.rs:1064`) non copre i parametri del mondo.
  - In Rapier 0.34 (`rapier2d-0.34.0/src/dynamics/`) la distanza di predizione vale 0,002 × `length_unit` (`integration_parameters.rs:296-299`, `:321`). La soglia di sonno vale 0,4 × `length_unit` unità/s (`rigid_body_components.rs:1225-1228`), tenuta per 2 s (`:1236-1239`).
  - Col solo cambio di default falliscono 13 test, misurati nello specchio:
    - 7 della lib: `ball_falls_under_gravity`, `character_controller_grounded_on_floor`, `physics_world_default_gravity`, `physics_world_default_length_unit`, `physics_world_default_trait`, `physics_world_step_moves_dynamic_body`, `physics_sync_post_writes_back_transform2d`;
    - 5 di `verify_physics`: p11b, p13, p16, p17, p18;
    - `d2_ccd_prevents_tunneling_and_the_control_still_tunnels` di `verify_determinism`.
- **I collider.**
  - `collider_handle_to_entity` cerca per indice d'arena (`physics.rs:471-474`), e Rapier riusa subito l'indice liberato, in ordine LIFO (`rapier2d-0.34.0/src/data/arena.rs:259-273`). Undici dei dodici test del giudice falliscono a questo HEAD.
  - I tipi di collisione di default scartano le coppie cinematico-fisso e cinematico-cinematico (`rapier2d-0.34.0/src/geometry/collider_components.rs:339-345`). La narrow phase scarta una coppia solo se la rifiutano entrambi i collider (`narrow_phase.rs:753-758`). Oggi nessuno dei tre punti imposta il tipo (`physics.rs:834`, `physics_commands.rs:427`, `physics.rs:1311-1322`).
  - Le query usano `QueryFilter::default()` (`physics.rs:386`, `:423`, `:452`), che colpisce i sensori e ignora i gruppi; il character controller invece li esclude (`:767`).
- **Il protocollo.**
  - `MAX_COMMAND_TYPE` vale 57 (`ring_buffer.rs:124`, `backpressure.ts:25`), e l'ultimo comando è `SetLightingBackend` = 56 (`ring_buffer.rs:119`). `ENGINE_LEVEL_COMMANDS` = {13, 47, 55, 56} (`backpressure.ts:35-40`).
  - C'è un solo punto di scrittura, `BackpressuredProducer.writeCommand` (`:397-400`).
  - I comandi fisici sono no-op nel core (`command_processor.rs:967-1005`; il commento dice ancora «17-41, 48-52»), e il 47 ha un braccio vuoto (`:1007-1008`).
  - `extractUnread(sab)` legge fino alla testa di scrittura corrente (`ring-buffer.ts:380`): un worker in ritardo consuma anche comandi passati dopo il suo tick (`tick-sequencer.ts:7-13`). Il produttore tiene libero un byte (`ring-buffer.ts:207-214`).
- **L'harness.**
  - `capture.js` lancia se i tab non sono 10 (`docs/plans/assets/2026-09-27-transparent-sort-baseline/capture.js:69-70`), e `compare.mjs` confronta gli id dei mover (`:106-111`). `tab-runner.js` conosce 10 tab (`.claude/skills/gpu-check/scripts/tab-runner.js:24`).
  - Nessuno dei dieci tab crea corpi fisici, e 'Physics debug render' passa a ogni installazione del plugin (`ts/src/demo/debug-tools.ts:106-123`).
  - I test di oggi:
    - aspettano `null` e `[]` (`physics-api.test.ts:55-68`, `hyperion.test.ts:136-140`);
    - iniettano `_wasm` in 8 dei 20 `it(`;
    - il test della crescita (`physics-api.test.ts:292`) non fa crescere la memoria;
    - il `postMessage` del FakeWorker non fa nulla (`worker-bridge.test.ts:16`).
- **Il masterplan e CLAUDE.md.**
  - Il §16.6 rende obbligatorio `length_unit = 100` «per pixel space» (`hyperion-masterplan.md:825`, rischio a `:1007`).
  - Lo schizzo del §16.7 (`:829-840`) usa `createRigidBody`, `createCollider`, `onCollision` e un raycast a callback, che non esistono.
  - CLAUDE.md dice che l'harness carica `ts/wasm` senza fisica (`:479`), che la gravità di default è (0, +980) (`:542`) e che `MAX_COMMAND_TYPE` vale 57 (`:591`), e descrive i comandi di motore sull'entità 0 (`:634`).
- **La base,** misurata nello specchio:
  - Rust 223/268 senza feature (lib/tutti i binari), 301/392 con `physics-2d`, 254/304 con `dev-tools`, 347/447 con tutte;
  - vitest 116 file, 2249 test passati e 7 saltati;
  - `tsc` pulito;
  - `build:wasm` e `build:wasm:physics` escono 0.

**Prototipi** (in uno specchio di `b60ba08`, fuori dal repo, commit `0001..0013` in `docs/plans/assets/2026-12-05-step8b/wip/prototypes/`): ogni RED, GREEN, mutante e il `preflight --full` finale del Task 13 sono stati eseguiti nell'ordine dei task sul codice dei task precedenti. I conteggi che il piano cita sono misurati lì (`225/270`, `307/428`, `256/306`, `353/490`; vitest `124` file / `2336 + 7` sotto `HYPERION_REQUIRE_REAL_WASM=1`; bundle `dist` con due `.wasm`; `MAX_COMMAND_TYPE = 58`). Le evidenze storiche dei prototipi vivono in `docs/plans/assets/2026-12-05-step8b/wip/evidence/` (abbreviato `evidence/` nel seguito): gli step 5–7 non hanno log standalone `t5-vitest`/`t6-vitest`/`t7-vitest`/`t7-vite-build` perché i passaggi completi successivi sono registrati in `t8-vitest.txt` e `t13-preflight-full.txt`, e gli script `t*-mutants.sh` rappresentano le mutazioni storiche eseguite nello specchio. Nessuna gamba GPU è stata eseguita: le esegue tutte il Task 17.

## Vincoli globali

- **Prima il Rust, poi il TS che lo legge.** Le due tabelle di `CommandType` cambiano in un solo commit (`guard-protocol-drift.sh`). Il 57 ha il suo braccio no-op nel core (`command_processor.rs:967-1005`): senza, un core che lo incontra scarterebbe il resto del lotto come opcode sconosciuto.
- **Un solo elenco degli export che il collegamento chiama** (P4), con l'arità di ogni wrapper del glue: dopo il Task 6 `engine_physics_raycast` 8, `_overlap_aabb` 7, `_overlap_circle` 6, `engine_physics_configure` 3.
  - L'elenco guida `featuresOf`, `check:wasm-exports` e il controllo che il core non abbia quegli export.
  - Una build vecchia fa fallire `create({ physics: '2d' })` con `WasmBuildError('missing-feature')`, che nomina lo script npm da eseguire.
- **La memoria WASM solo da `engine_memory()`:** prima le chiamate agli export (conteggi e puntatori), poi una sola lettura di `.buffer`. I dati si copiano con `.slice()` prima di ogni callback, perché un `memory.grow` stacca il buffer.
- **Il frame fisico sta accanto a `renderState`, mai dentro** (decisione 1 (iii)).
  - È accodato FIFO nell'istruzione che conferma il tick: Mode B a `worker-bridge.ts:128`, Mode A a `:258-259`, sopra il filtro di `:272`.
  - Non si inoltra mai al render worker (P17).
  - Su una build fisica, un `tick-done` senza il campo accoda il frame VUOTO, così ogni update confermato dà esattamente un frame.
- **L'ordine del tick:** drain, `bridge.tick`, drain, `ids.advance`. Un `destroy()` dentro una callback ferma il drain, e `tick` ritorna senza `bridge.tick` né render.
- **Le callback isolate:** ognuna nel suo try/catch; il primo lancio di una serie va a `console.error`; nessuna viene mai rimossa; si itera su copie delle liste.
- **Le query:** una Promise in ogni modo, mai un lancio sincrono. `includeSensors` vale false di default; `groups` va a 16 + 16 bit in modo `And`; `exclude` è un solo id; il raggio resta solido.
  - La regola del tempo: una query risponde sul motore dopo ogni update chiesto prima di lei, con esattamente i comandi passati dal flush prima di lei; a motore in pausa, sull'ultimo update.
- **`PendingRequests`, una politica per tipo** (P5). A `destroy()` le query rifiutano con `DOMException` `'AbortError'`, mentre `getStateHash` risolve `null`. Dopo `ready`, in `fail(reason)`, le query rifiutano con `Error(reason)` e `getStateHash` risolve `null`. Le risposte tardive si ignorano per id.
- **Due classi d'errore** (P3).
  - `WasmBuildError` (motivo `'load'` o `'missing-feature'`) si rilancia subito e non si prova un altro modo. `WorkerStartError` fa passare la catena A→B→C al modo seguente.
  - Le opzioni `{ build, physicsConfig }` arrivano a ogni bridge che la catena prova, Mode C di ripiego compresa.
  - Nessun timeout di `ready`: il residuo va nel §4.
- **`physicsConfig`:**
  - si risolve in `validateConfig` (`ResolvedConfig`, coi default riempiti), e un test di testo lo lega a `PhysicsConfig::default()`;
  - si applica prima di `ready` in ogni modo: in C dopo `engine_init`, in A e B nel worker, dal messaggio di init;
  - si valida in ogni build, Rust e TS.
- **Ogni test Rust nuovo nomina il suo mondo** (P2): gravità e `length_unit` espliciti, così il cambio di default non cambia il regime che il test prova.
- **Senza fisica** (P14):
  - `PHYSICS_ONLY_COMMANDS` = 17-46, 48, 49, 51, 52 e 57. Restano fuori il 47, di motore, e il 50, che il core gestisce. L'insieme è legato dal testo ai bracci no-op del core.
  - Un solo hook, a `BackpressuredProducer.writeCommand`; una sola tabella di politica; un solo avviso dev per motore.
- **Gli import del glue:**
  - solo `wasm-glue-core.ts` e `wasm-glue-physics.ts` importano `../wasm*/hyperion_core.js`, più per nome i file di L2;
  - `loadWasm(build)` restituisce un glue inizializzato col suo `InitOutput`, e il nucleo del worker e `createDirectBridge` non chiamano mai `default()`.
- **Harness** (P6, P7, P10, P11):
  - la pagina di default non cambia: tab, check, id, base M4;
  - il tab 'Physics' c'è solo con `?physics` o `?physics=2d`, mai con `?bench`;
  - un flag non valido, o un `create()` rifiutato, va nell'overlay e la pagina non parte, senza ricreare il motore senza fisica;
  - tutti i sotto-scenari sono senza gravità, tranne 'Gravity and units'; nessuno usa `SetVelocity`;
  - margini e tempi sono per `unitsPerMeter` 1: predizione 0,002 unità, sonno sotto 0,4 unità/s dopo 2 s.
- **Lingua:** nuovi documenti `docs/` in italiano, mentre i documenti già in inglese restano in inglese (`docs/deployment-guide.md`, `2026-03-07-phase15c-...md`, `2026-03-20-phase15e-...md`); codice, commenti, JSDoc, nomi dei test, JSON, `CLAUDE.md`, agent e skill in inglese (`AGENTS.md`). Commit `<tipo>(8b): <descrizione in italiano>`, senza trailer `Co-Authored-By`.
- **Comandi** (dalla radice, anteponendo `fnm exec --using=24` a ogni comando `npm`/`npx`/`node` e `scripts/preflight.sh` perché `ts/.npmrc` impone `engine-strict` su `node ^24` mentre la shell di sistema può avere Node 26):
  - vitest: `fnm exec --using=24 npx --prefix ts vitest run --root ts src/<path>.test.ts` e `fnm exec --using=24 npm --prefix ts test`;
  - tipi: `fnm exec --using=24 npx --prefix ts tsc --noEmit -p ts 2>&1 | grep -v "wasm/hyperion_core"` (dal Task 7 in poi `tsc --noEmit -p ts` è pulito a exit `0`);
  - Rust: `cargo test -p hyperion-core [--features …] [--lib …]` e `cargo clippy -p hyperion-core --all-features --all-targets -- -D warnings`;
  - WASM: `fnm exec --using=24 npm --prefix ts run build:wasm` e `build:wasm:physics` (anche `:release`, `:dev`); il bundle `fnm exec --using=24 npm --prefix ts run build`;
  - preflight: `fnm exec --using=24 bash scripts/preflight.sh [--full]`; i test dei hook: `sh .claude/hooks/tests/<hook>.test.sh`;
  - mai `grep -P`, mai `rm -rf`; gli URL con `?` vanno tra virgolette.
- **GPU (Mac):**
  - skill `/gpu-check`, solo `chrome-devtools-gpu`. La riga dell'adapter è `[Hyperion] WebGPU adapter: apple / metal-3 / 0x0000, subgroups 32-32`; finestra 1200×689 CSS a dpr 2 (tela 1960×1248).
  - `sh .claude/skills/gpu-check/scripts/gpu-infra.sh up` e `… down` (stesso `TMPDIR`). Nessuna modifica al checkout mentre Vite gira; tra le varianti della build fisica si ricostruisce con l'infrastruttura giù.
  - Le build sono a HEAD prima di ogni gamba: `build:wasm` e `build:wasm:physics:release` (`:dev` solo per la 17c, poi di nuovo `:release`). Si registrano `shasum -a 256` di ogni binario e i `wasmFeatures` della pagina.
  - Ogni sessione è una gamba di verifica GPU (equivalente `gpu-leg` con subagente verificatore Antigravity, handoff §2.6), coi passi e le aspettative nello spazio SDD (`task-17<x>-steps.md` e `task-17<x>-expectations.md`). Le evidenze vanno in `docs/plans/assets/2026-12-05-step8b/`; i verdetti in `legs/task-17<x>-result.json`, coi percorsi locali sostituiti da `<repo>`, `~` e `<tmp>`, più un `legs/README.md`.
  - Nel `context` di ogni gamba: "run no evaluate_script, fetch or curl the steps do not give; a suspicion goes into anomalies; Vite's 304s under ignoreCache are expected".
  - Mode A: la tela legge 300×150 finché il render worker non presenta un frame, quindi nessuna aspettativa la vincola prima di un frame disegnato.
- **Fuori dal passo:**
  - il timeout di `ready`, per un worker che non scrive né fallisce (§4);
  - il ripiego della Mode A dopo `transferControlToOffscreen` (P16, proposto per il passo 10);
  - il timbro delle feature e di `physicsConfig` sul `CommandTape` (passo 9, U4);
  - gli eventi d'urto del personaggio da `move_shape`;
  - l'isolamento di `EventBus.emit` e di `tickFn`;
  - una soglia delle forze di contatto;
  - le sonde di raggio persistenti, `AbortSignal`, `solid`, un `exclude` a lista;
  - l'`up` esplicito perso al restore, fino a HSNP v4;
  - lo scarto dei frame a un restore del facade;
  - 'Physics debug render' di Debug Tools, di cui cambia solo il dettaglio;
  - Safari (passo 9) e Fedora;
  - i joint nell'harness;
  - il padding dell'SDF (8c).

## Review Focus

1. **L'ordine e la vita degli eventi** (una fine di contatto persa, data all'entità sbagliata, o consegnata dopo il rilascio dell'id):
   - Task 1: i test del giudice su ogni via di rimozione e sul riuso LIFO;
   - Task 2: `removed`;
   - Task 8: i due drain e l'isolamento;
   - Task 10: la coda FIFO nella conferma e il mondo vuoto della Mode A;
   - Task 11: 'Sensor exit before id release', con la moneta raccolta e rigenerata nello stesso turno;
   - Task 12: L2 in C, B e A.
2. **Il tempo di una risposta** (una query che vede comandi successivi, o un update vecchio):
   - Task 9: `head`;
   - Task 10: il lotto davanti al tick e le risposte FIFO, anche in pausa;
   - Task 8: la Mode C alla chiamata.
3. **La build e i suoi fallimenti** (un ripiego silenzioso, un blocco, una build vecchia che gira a metà):
   - Task 7: `featuresOf` con l'arità, le due classi d'errore, la catena;
   - Task 10: `fail()` e `PendingRequests`;
   - Task 11: l'overlay;
   - Task 17: le gambe 17e (il bundle) e 17f (la gamba negativa).
4. **Il mondo di default e la deviazione dal masterplan:**
   - Task 4: default, validazione, base, il cambio dei test;
   - Task 5: `SetGravity`, l'`up`, `state_hash`;
   - Task 11: 'Gravity and units';
   - Task 12: la caduta a −9,81 in C, B e A.
5. **Il protocollo** (il 57, il campo `physics`, i messaggi nuovi):
   - Task 5, 6, 8 e 10;
   - Task 16: `protocol-sync-checker`.
6. **I denti dell'harness:**
   - Task 11: verdetti con fixture ai due lati di ogni soglia, `checkPhysics` sul motore modello;
   - Task 16: `harness-check-auditor`, prima delle gambe GPU.
7. **La memoria WASM** (un buffer staccato, una vista vecchia, una copia mancata): Task 8, 10 e 12.

## Struttura dei file

| File | Task |
|---|---|
| questo piano e il §2 del piano del giro (su master), `docs/plans/assets/2026-12-05-step8b/tools/` | 0 |
| `crates/hyperion-core/src/physics.rs`, `tests/verify_physics.rs`: la mappa sulla handle intera, la lista dei rimossi | 1 |
| `physics.rs` (`HyperionCollisionEvent`), `verify_physics.rs`, `ts/src/physics-api.ts` (+ test): `removed` | 2 |
| `physics.rs`, `physics_commands.rs`, `verify_physics.rs`: i tipi di collisione dei sensori, il ritmo delle forze di contatto | 3 |
| `physics.rs`, `engine.rs`, `lib.rs`, i test Rust che contano sul vecchio default, `ts/src/types.ts` (+ test), `hyperion-masterplan.md` (§16.6, la riga dei rischi), `CLAUDE.md` (la voce della gravità di default): `PhysicsConfig` | 4 |
| `ring_buffer.rs`, `command_processor.rs`, `engine.rs`, `physics.rs`, `physics_commands.rs` (+ test Rust); `ts/src/ring-buffer.ts`, `backpressure.ts`, `physics-api.ts` (+ test): `SetGravity` | 5 |
| `lib.rs`, `engine.rs`, `physics.rs`, `verify_physics.rs`, `verify_snapshot.rs`: la tabella dei controller, i filtri, i test di contratto | 6 |
| `ts/src/wasm-loader.ts`, `wasm-glue-core.ts`, `wasm-glue-physics.ts`, `physics-exports.ts`, `types.ts`, `worker-bridge.ts`, `engine-worker.ts`, `hyperion.ts`, `index.ts`, `ts/vite.config.ts` (+ test): la build | 7 |
| `ts/src/physics-wire.ts`, `physics-api.ts`, `worker-bridge.ts` (Mode C), `hyperion.ts`, `backpressure.ts`, `index.ts` (+ test): il frame, le Promise, le callback, la politica senza fisica, i due drain | 8 |
| `ts/src/ring-buffer.ts`, `worker-bridge.ts`, `engine-worker.ts`, `tick-sequencer.ts` (+ test): `head` | 9 |
| `ts/src/engine-worker-runtime.ts`, `engine-worker.ts`, `pending-requests.ts`, `worker-bridge.ts`, `physics-wire.ts`, `hyperion.ts` (+ test): il protocollo A/B | 10 |
| `ts/src/demo/physics-flag.ts`, `demo/physics.ts`, `main.ts`, `demo/debug-tools.ts` (+ test): l'harness | 11 |
| `ts/src/real-wasm.fixture.ts`, `real-wasm.test.ts`, il test degli import del glue: L2 | 12 |
| `ts/package.json`, `scripts/check-wasm-exports.mjs`, `scripts/preflight.sh`, `.claude/hooks/guard-stale-wasm.sh` (+ test), `.claude/skills/gpu-check/` (`scripts/gpu-infra.sh`, `scripts/tab-runner.js`, `SKILL.md`): gli strumenti | 13 |
| commenti, `CLAUDE.md`, `PROJECT_ARCHITECTURE.md`, `docs/deployment-guide.md`, `hyperion-masterplan.md` (§16.7), agent, il §4 del piano del giro | 14 |
| `docs/plans/assets/2026-12-05-step8b/` (evidenze, `legs/`) | 17 |
| `CLAUDE.md`, skill, piano del giro, memoria: numeri e stato | 18 |

## Task

- **Task 0:** il piano e le decisioni su master, il branch, la base verde, gli strumenti.
- **Task 1-6, il Rust** (l'ordine di U1): la mappa dei collider, `removed`, i sensori cinematici, `PhysicsConfig`, `SetGravity`, la tabella e i filtri.
- **Task 7-10, il collegamento in TS:** la build, la `PhysicsAPI` con la Mode C, il tick legato al suo flush, il protocollo A/B.
- **Task 11-13:** l'harness, L2, gli strumenti.
- **Task 14-16:** documenti, preflight, review.
- **Task 17-18:** la verifica GPU sul Mac, poi numeri, merge, memoria e rapporto.

I Task 1-13 si eseguono in sequenza (Rust 1-6, collegamento TS 7-10, harness/L2/strumenti 11-13) usando i riferimenti di prototipo come guida senza saltare RED/GREEN. Le verifiche GPU sono tutte nel Task 17, dopo il Task 16.

### Task 0: Il piano e le decisioni su master, branch, base verde, strumenti

> **Nota Antigravity (`docs/handoff/2026-12-05-antigravity-handoff.md`):** eseguire ogni comando `npm`/`npx`/`node` con `fnm exec --using=24` (`ts/.npmrc` impone `node ^24`). Il record italiano del §2 è già presente in `docs/plans/2026-09-27-open-items-round-plan.md` dal commit di handoff `062a26e`: **non reinserirlo**.

- [ ] **Step 0: Piano, riferimenti §2 e §4 e strumenti GPU su `master`, in un commit atomico**
  1. Verificare che questo piano completo (`docs/plans/2026-12-05-step8b-physics-api-wiring-plan.md`) abbia tutte e 19 le sezioni `### Task 0:`..`### Task 18:` in ordine, nessun segnaposto di template non sostituito e nessun trailer d'autore di Claude Code.
  2. In `docs/plans/2026-09-27-open-items-round-plan.md`:
     - sostituire alla riga `82` la frase che rimanda a `wip/decisions/` con il testo finale di `decisions/rulings.md:311`:
       `Il piano \`2026-12-05-step8b-physics-api-wiring-plan.md\` ne dà nell'ultima sezione opzioni, pro e contro e ragioni; il proprietario può ribaltarle. **Due scelte si discostano dal masterplan, e il rapporto finale le nomina per prime:** le unità del mondo fisico di default (la 4) e lo schizzo di API del §16.7 (la 1).`
     - sostituire alla riga `231` la coda della voce «I ruling del controller sul critico di coerenza» con il testo finale di `rulings.md:460`:
       `Qui le correzioni che contano per chi legge; tutte sono nel piano.`
     - aggiornare nel §4 la voce «Passo 8b» indicando che il piano completo (Task 0–18, bozze prototipi 1–13 e critica a 5 lenti) è committato su `master` ed è pronto per l'apertura di `feat/step8b-physics-wiring`.
  3. Copiare i 5 script GPU da `docs/plans/assets/2026-12-05-step8b/wip/gpu-tools-proto/` (`step8b-compare.mjs`, `overlay-read.js`, `tab-details.js`, `prod-tab.js`, `wasm-requests.js`) in `docs/plans/assets/2026-12-05-step8b/tools/` (nessuno importa `ts/src`).
  4. Aggiornare la tabella «Stato» di `docs/plans/assets/2026-12-05-step8b/wip/README.md`, controllare `git diff --numstat docs/plans/2026-09-27-open-items-round-plan.md` (nessuna cancellazione inattesa), lanciare `fnm exec --using=24 bash scripts/preflight.sh` su `master` (verde sui conteggi base), poi committare su `master`:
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
  - `fnm exec --using=24 bash scripts/preflight.sh`: Rust `223/268` (senza feature), `301/392` (`physics-2d`), `254/304` (`dev-tools`), `347/447` (`--all-features`); `cargo clippy --all-features --all-targets -- -D warnings` pulito; `tsc --noEmit` pulito; `vitest`: `116 passed (116)`, `2249 passed | 7 skipped (2256)`; `MAX_COMMAND_TYPE = 57` su entrambi i lati.
  - `fnm exec --using=24 npm --prefix ts run build:wasm` e `fnm exec --using=24 npm --prefix ts run build:wasm:physics`: entrambi exit `0`. Nota di base: `fnm exec --using=24 npm --prefix ts run build` a questo commit esce `1` con `[vite:worker-import-meta-url] Invalid value "iife" for option "worker.format"` (preesistente, risolto dal Task 7).
- [ ] **Step 3: Preparare lo spazio di tracciamento**
  - Assicurare l'esclusione locale di `.superpowers/` senza toccare `.gitignore` (`git check-ignore -q .superpowers || echo ".superpowers/" >> .git/info/exclude`), poi creare `.superpowers/sdd/2026-12-05-step8b-physics-api-wiring-plan/` con `global-constraints.md` (= sezione `## Vincoli globali` di questo piano, alla lettera) e il registro di avanzamento `progress.md`.

### Task 1: la mappa dei collider sulla handle intera, con la lista dei rimossi (Rust)

`collider_handle_to_entity` cerca l'entità per indice d'arena e ignora la generazione (`physics.rs:471-474`). Rapier libera subito l'indice di un collider rimosso e lo dà al prossimo inserimento, in ordine LIFO (`rapier2d-0.34.0/src/data/arena.rs:259-273`, `:353-367`), mentre lo `Stopped` della rimozione arriva allo step seguente, con la handle VECCHIA: lo step prende le rimozioni al suo inizio (`src/pipeline/physics_pipeline.rs:526`). Un collider creato prima di quello step (Pass 2 di `physics_sync_pre`, nello stesso lotto o dopo un frame senza tick) prende l'indice, e lo `Stopped` va alla sua entità: a `b60ba08` `despawn(1)` più un collider per 3 nello stesso lotto danno `Stopped(0, 3)`, su ognuna delle sei vie che tolgono un collider (despawn, spawn su un id vivo, `CreateRigidBody` su un corpo vivo, `CreateCollider` su un collider vivo, `DestroyRigidBody`, `DestroyCollider`: `command_processor.rs:489`, `:1102`, `:1109`, `:1127`, `:1139`, `:1153`, `:1160`). La decisione 3 (U1: il primo commit Rust del passo) chiave la mappa sulla handle intera e aggiunge la lista dei rimossi, che `step()` svuota dopo i due drain dei canali. Non cambiano gli export, il record di 12 byte (il flag REMOVED è il Task 2), HSNP né `state_hash`: il serializzatore e l'hash non leggono la mappa (la parte fisica di `state_hash`, `engine.rs:1177-1222`, legge corpi, `joint_map` e `character_map`), il restore la ricostruisce (`physics.rs:1330-1335`).

**Files:** `crates/hyperion-core/src/physics.rs`, `command_processor.rs`, `engine.rs` (un sito di test), `tests/verify_physics.rs`. **Interfaces:** `HyperionPhysicsWorld::collider_to_entity` passa da `Vec<Option<u32>>` a `std::collections::HashMap<ColliderHandle, u32>`, e nasce `pub removed_colliders: Vec<ColliderHandle>`; consuma `cmd`/`spawn2d`/`body`/`collider`/`setpos`/`events` (`verify_physics.rs:13-51`), `FIXED_DT` (`engine.rs:19`) ed `Engine::tick_count` (`:403`); produce gli aiutanti di test `weightless_world`, `despawn`, `sensor`, `col_index`, `pair`, `far`, `overlapping_pair`, `collect`, `assert_map_holds_the_live_colliders` e `removal_path` (il Task 2 riusa `overlapping_pair`, `collect`, `pair` e `despawn`).

- [ ] **Step 1: i test che falliscono.** In `verify_physics.rs` gli import `:8-9`:
```rust
use hyperion_core::engine::Engine;
use hyperion_core::physics::{PhysicsBodyHandle, PhysicsColliderHandle};
```
  diventano:
```rust
use hyperion_core::engine::{Engine, FIXED_DT};
use hyperion_core::physics::{HyperionCollisionEvent, PhysicsBodyHandle, PhysicsColliderHandle};
```
  La coda di p15 (`:792-799`):
```rust
        stopped.extend(e.physics.frame_collision_events.iter()
            .filter(|ev| ev.event_type == 1)
            .map(|ev| (ev.entity_a, ev.entity_b)));
    }
    println!("P15 stopped events after despawning one side = {stopped:?}");
    assert!(!stopped.is_empty(),
        "the surviving entity must still be told the overlap ended");
    assert!(stopped.iter().any(|&(a, b)| a == 0 || b == 0));
```
  diventa (`pair` è fra gli aiutanti qui sotto):
```rust
        stopped.extend(e.physics.frame_collision_events.iter()
            .filter(|ev| ev.event_type == 1)
            .map(pair));
    }
    println!("P15 stopped events after despawning one side = {stopped:?}");
    // Exactly one Stopped, naming both sides (order-normalized): the old
    // `any(a == 0 || b == 0)` also accepted a Stopped that named whichever
    // entity took the removed collider's arena index (step 8b, p20-p31).
    assert_eq!(stopped, vec![(0, 1)],
        "the surviving entity must be told, once, that its overlap with 1 ended");
```
  In coda al file, dopo la `}` che chiude p17 (`:889`), una riga vuota e:
```rust
// ─────────────────────────────────────────────────────────────────
// Step 8b: collider index reuse (decision 3).
//
// Rapier frees a removed collider's arena index at once and hands it to the
// next insert (LIFO), while the removal's `Stopped` arrives at the next step
// under the OLD handle. Looked up by index alone, that Stopped named whichever
// entity had taken the index in between: a collider made in the same batch,
// or in a frame that ran no tick. Each test below makes a collider take the
// freed index before that step, checks that it did (the LIFO premise), and
// asserts that the Stopped names the removed entity and no other. Gravity 0,
// and a dynamic body in every firing pair: Rapier's default collision types
// drop kinematic-fixed pairs.
// ─────────────────────────────────────────────────────────────────

/// The world of every step-8b test (rule P2: a new test names its world, so a
/// change of the default cannot change the regime it tests): no gravity, so
/// the bodies stay where they are put, and length_unit 100, the scale these
/// tests were measured at.
fn weightless_world() -> Engine {
    let mut e = Engine::new();
    e.physics.gravity = rapier2d::math::Vector::new(0.0, 0.0);
    e.physics.integration_parameters.length_unit = 100.0;
    e
}
fn despawn(id: u32) -> Command {
    cmd(CommandType::DespawnEntity, id, [0u8; 16])
}
fn sensor(id: u32) -> Command {
    let mut p = [0u8; 16];
    p[0] = 1;
    cmd(CommandType::SetColliderSensor, id, p)
}
/// The arena index of an entity's live collider.
fn col_index(e: &Engine, id: u32) -> u32 {
    let ent = e.entity_map.get(id).unwrap();
    e.world.get::<&PhysicsColliderHandle>(ent).unwrap().0 .0.into_raw_parts().0
}
/// The pair an event names, smaller id first.
fn pair(ev: &HyperionCollisionEvent) -> (u32, u32) {
    (ev.entity_a.min(ev.entity_b), ev.entity_a.max(ev.entity_b))
}
/// A dynamic ball far from everything else, touching nothing.
fn far(id: u32, x: f32) -> Vec<Command> {
    vec![spawn2d(id), setpos(id, x, 1000.0), body(id, 0), collider(id, 0, 5.0, 0.0)]
}
/// Two overlapping dynamic balls, 0 and 1, with events on, once Rapier has
/// reported their Started.
fn overlapping_pair() -> Engine {
    let mut e = weightless_world();
    e.process_commands(&[
        spawn2d(0), setpos(0, 0.0, 0.0), body(0, 0), collider(0, 0, 20.0, 0.0), events(0, 0x01),
        spawn2d(1), setpos(1, 5.0, 0.0), body(1, 0), collider(1, 0, 20.0, 0.0), events(1, 0x01),
    ]);
    let mut started = 0;
    for _ in 0..4 {
        e.update(FIXED_DT);
        started += e.physics.frame_collision_events.iter().filter(|ev| ev.event_type == 0).count();
    }
    assert!(started > 0, "premise: the pair has started");
    e
}
/// Every collision event of the next `frames` frames, one tick each.
fn collect(e: &mut Engine, frames: usize) -> Vec<HyperionCollisionEvent> {
    let mut out = Vec::new();
    for _ in 0..frames {
        e.update(FIXED_DT);
        out.extend(e.physics.frame_collision_events.iter().copied());
    }
    out
}
/// After a step the reverse map holds exactly the live colliders: a removed
/// collider's entry goes once the step has reported its removal.
fn assert_map_holds_the_live_colliders(e: &Engine, what: &str) {
    assert_eq!(e.physics.collider_to_entity.len(), e.physics.collider_set.len(),
        "{what}: after the step the reverse map holds exactly the live colliders");
}

/// Entity 1 leaves Rapier through `removal`; in the SAME batch entity 3 gets a
/// collider far away, which takes 1's freed arena index.
fn removal_path(name: &str, removal: Vec<Command>) {
    let mut e = overlapping_pair();
    let idx1 = col_index(&e, 1);
    let mut batch = removal;
    batch.extend(far(3, 1000.0));
    e.process_commands(&batch);
    let evs = collect(&mut e, 2);
    assert_eq!(col_index(&e, 3), idx1, "{name}: premise, 3 took 1's arena index (LIFO)");
    let stopped: Vec<_> = evs.iter().filter(|ev| ev.event_type == 1).map(pair).collect();
    println!("{name}: stopped = {stopped:?}");
    assert!(evs.iter().all(|ev| ev.entity_a != 3 && ev.entity_b != 3),
        "{name}: no event may name 3, which never touched anything: {stopped:?}");
    assert_eq!(stopped, vec![(0, 1)], "{name}: the removal's Stopped names 0 and 1");
    assert_map_holds_the_live_colliders(&e, name);
}

#[test]
fn p20_reused_index_despawn() {
    removal_path("despawn", vec![despawn(1)]);
}
#[test]
fn p21_reused_index_spawn_on_a_live_id() {
    removal_path("spawn on a live id", vec![spawn2d(1)]);
}
#[test]
fn p22_reused_index_create_rigid_body_on_a_live_body() {
    removal_path("CreateRigidBody on a live body", vec![body(1, 0)]);
}
#[test]
fn p23_reused_index_create_collider_on_a_live_collider() {
    // A rejected shape (a ball of radius 0) removes the live collider and makes
    // none, so only 3's collider competes for the freed index.
    removal_path("CreateCollider on a live collider", vec![collider(1, 0, 0.0, 0.0)]);
}
#[test]
fn p24_reused_index_destroy_rigid_body() {
    removal_path("DestroyRigidBody", vec![cmd(CommandType::DestroyRigidBody, 1, [0u8; 16])]);
}
#[test]
fn p25_reused_index_destroy_collider() {
    removal_path("DestroyCollider", vec![cmd(CommandType::DestroyCollider, 1, [0u8; 16])]);
}

/// The removal lands in a frame that runs no tick, and the collider that takes
/// the index comes a frame later: the entry must outlive the 0-tick frame (a
/// purge at the end of `update` would drop the Stopped).
#[test]
fn p26_reused_index_after_a_frame_with_no_tick() {
    let mut e = overlapping_pair();
    let idx1 = col_index(&e, 1);
    e.process_commands(&[despawn(1)]);
    let before = e.tick_count();
    e.update(FIXED_DT * 0.25);
    assert_eq!(e.tick_count(), before, "premise: a frame with no tick");
    assert!(e.physics.frame_collision_events.is_empty());
    assert_eq!(e.physics.collider_to_entity.len(), e.physics.collider_set.len() + 1,
        "the removed collider's entry survives a frame that ran no step");
    e.process_commands(&far(3, 1000.0));
    let evs = collect(&mut e, 2);
    assert_eq!(col_index(&e, 3), idx1, "premise: 3 took 1's arena index (LIFO)");
    let stopped: Vec<_> = evs.iter().filter(|ev| ev.event_type == 1).map(pair).collect();
    println!("P26 stopped = {stopped:?}");
    assert!(evs.iter().all(|ev| ev.entity_a != 3 && ev.entity_b != 3),
        "no event may name 3, which never touched anything: {stopped:?}");
    assert_eq!(stopped, vec![(0, 1)]);
    assert_map_holds_the_live_colliders(&e, "0-tick");
}

/// Pickup and respawn: a dynamic player (10) inside a fixed sensor coin (11);
/// the game collects 11 and spawns coin 12 elsewhere in one batch. The exit
/// names the collected coin, and nothing names the new one.
#[test]
fn p27_reused_index_pickup_and_respawn_on_a_sensor() {
    let mut e = weightless_world();
    e.process_commands(&[
        spawn2d(10), setpos(10, 0.0, 0.0), body(10, 0), collider(10, 0, 5.0, 0.0),
        spawn2d(11), setpos(11, 0.0, 0.0), body(11, 1), collider(11, 1, 40.0, 40.0), sensor(11), events(11, 0x01),
    ]);
    let first = collect(&mut e, 3);
    assert!(first.iter().any(|ev| ev.event_type == 0 && ev.is_sensor == 1 && pair(ev) == (10, 11)),
        "premise: the player is inside the coin");
    let idx11 = col_index(&e, 11);
    e.process_commands(&[
        despawn(11),
        spawn2d(12), setpos(12, 500.0, 500.0), body(12, 1), collider(12, 1, 40.0, 40.0), sensor(12), events(12, 0x01),
    ]);
    let evs = collect(&mut e, 2);
    assert_eq!(col_index(&e, 12), idx11, "premise: 12 took 11's arena index (LIFO)");
    let all: Vec<_> = evs.iter().map(|ev| (pair(ev), ev.event_type, ev.is_sensor)).collect();
    println!("P27 events = {all:?}");
    assert_eq!(all, vec![((10, 11), 1, 1)], "one sensor exit, naming the collected coin");
    assert_map_holds_the_live_colliders(&e, "pickup and respawn");
}

/// Both sides of a started pair are removed while two new colliders take
/// their indices.
#[test]
fn p28_reused_index_both_sides_removed() {
    let mut e = overlapping_pair();
    let mut freed = vec![col_index(&e, 0), col_index(&e, 1)];
    let mut batch = vec![despawn(0), despawn(1)];
    batch.extend(far(3, 1000.0));
    batch.extend(far(4, -1000.0));
    e.process_commands(&batch);
    let evs = collect(&mut e, 2);
    let mut taken = vec![col_index(&e, 3), col_index(&e, 4)];
    freed.sort_unstable();
    taken.sort_unstable();
    assert_eq!(taken, freed, "premise: 3 and 4 took the two freed indices");
    let all: Vec<_> = evs.iter().map(|ev| (pair(ev), ev.event_type)).collect();
    println!("P28 events = {all:?}");
    assert_eq!(all, vec![((0, 1), 1)]);
    assert_map_holds_the_live_colliders(&e, "both sides");
}

/// No despawn at all: two fixed sensors (30, 31) each replace their collider
/// in one batch while a dynamic body sits inside each (20 in 30, 21 in 31).
/// The two new colliders take each other's freed index (LIFO).
#[test]
fn p29_reused_index_two_sensors_replace_their_colliders() {
    let mut e = weightless_world();
    e.process_commands(&[
        spawn2d(30), setpos(30, 0.0, 0.0), body(30, 1), collider(30, 1, 40.0, 40.0), sensor(30), events(30, 0x01),
        spawn2d(31), setpos(31, 500.0, 0.0), body(31, 1), collider(31, 1, 40.0, 40.0), sensor(31), events(31, 0x01),
        spawn2d(20), setpos(20, 0.0, 0.0), body(20, 0), collider(20, 0, 5.0, 0.0),
        spawn2d(21), setpos(21, 500.0, 0.0), body(21, 0), collider(21, 0, 5.0, 0.0),
    ]);
    let first = collect(&mut e, 3);
    let starts: Vec<_> = first.iter().filter(|ev| ev.event_type == 0).map(pair).collect();
    assert!(starts.contains(&(20, 30)) && starts.contains(&(21, 31)), "premise: {starts:?}");
    let (idx30, idx31) = (col_index(&e, 30), col_index(&e, 31));
    e.process_commands(&[
        collider(30, 1, 50.0, 50.0), sensor(30), events(30, 0x01),
        collider(31, 1, 50.0, 50.0), sensor(31), events(31, 0x01),
    ]);
    let evs = collect(&mut e, 2);
    assert_eq!((col_index(&e, 30), col_index(&e, 31)), (idx31, idx30),
        "premise: each new collider took the other's freed index (LIFO)");
    let mut stopped: Vec<_> = evs.iter().filter(|ev| ev.event_type == 1).map(pair).collect();
    stopped.sort_unstable();
    println!("P29 stopped = {stopped:?}");
    assert_eq!(stopped, vec![(20, 30), (21, 31)], "each removal's Stopped names its own sensor");
    assert_map_holds_the_live_colliders(&e, "two replacements");
}

/// Churn: 200 frames, each collecting the coin inside a fixed sensor zone and
/// spawning the next coin at the same place in one batch. Every Stopped names
/// the coin collected, every Started the new one, and the reverse map does not
/// grow.
#[test]
fn p30_reused_index_churn_of_200_frames() {
    let mut e = weightless_world();
    e.process_commands(&[
        spawn2d(0), setpos(0, 0.0, 0.0), body(0, 1), collider(0, 1, 100.0, 100.0), sensor(0), events(0, 0x01),
        spawn2d(1), setpos(1, 0.0, 0.0), body(1, 0), collider(1, 0, 5.0, 0.0),
    ]);
    collect(&mut e, 2);
    let mut live = 1u32;
    let mut bad = Vec::new();
    let (mut stops, mut starts) = (0, 0);
    for next in 2u32..202 {
        let idx = col_index(&e, live);
        e.process_commands(&[
            despawn(live),
            spawn2d(next), setpos(next, 0.0, 0.0), body(next, 0), collider(next, 0, 5.0, 0.0),
        ]);
        e.update(FIXED_DT);
        assert_eq!(col_index(&e, next), idx, "premise: coin {next} took coin {live}'s index (LIFO)");
        for ev in e.physics.frame_collision_events.iter() {
            let p = pair(ev);
            if ev.event_type == 1 {
                stops += 1;
                if p != (0, live) {
                    bad.push(("stop", p, live));
                }
            } else {
                starts += 1;
                if p != (0, next) {
                    bad.push(("start", p, next));
                }
            }
        }
        live = next;
    }
    println!("P30 churn: {stops} Stopped, {starts} Started, {} misattributed, first {:?}; map len {} colliders {}",
        bad.len(), bad.first(), e.physics.collider_to_entity.len(), e.physics.collider_set.len());
    assert!(bad.is_empty(), "misattributed: {} (first {:?})", bad.len(), bad.first());
    assert_eq!(stops, 200);
    assert_eq!(starts, 200);
    assert_map_holds_the_live_colliders(&e, "churn");
}

/// Guard, green before and after the fix: an entity that replaces its own
/// collider gets the removal's Stopped under its own id, then a fresh Started.
/// It passes on the index-only map, where the index comes back to the same
/// entity, and fails a per-index slot that checks the generation: the new
/// collider overwrites the slot before the step reports the old one's Stopped,
/// which is then dropped.
#[test]
fn p31_reused_index_self_replacement_stops_then_starts() {
    let mut e = overlapping_pair();
    let idx1 = col_index(&e, 1);
    e.process_commands(&[collider(1, 0, 20.0, 0.0), events(1, 0x01)]);
    let evs = collect(&mut e, 2);
    assert_eq!(col_index(&e, 1), idx1, "premise: the new collider took the old one's index (LIFO)");
    let all: Vec<_> = evs.iter().map(|ev| (pair(ev), ev.event_type)).collect();
    println!("P31 events = {all:?}");
    assert_eq!(all, vec![((0, 1), 1), ((0, 1), 0)], "the removal's Stopped, then the new Started");
    assert_map_holds_the_live_colliders(&e, "self replacement");
}
```
  Sono i dodici test del giudice della decisione 3 (j1-j12), con quattro aggiunte: il mondo nominato (regola P2: `weightless_world`, gravità 0 e `length_unit` 100, la scala a cui il giudice e lo specchio li hanno misurati); la premessa LIFO anche dove il giudice non la controllava (in p28 come insieme, in p29 incrociata, in p30 a ogni frame); il limite della mappa dopo lo step in ogni test (`assert_map_holds_the_live_colliders`: a `b60ba08` `len()` è quella del `Vec`, e la guardia p31, l'unico dei dodici che lì ci arriva, lo passa; col fix morde le voci lasciate indietro, Step 7); l'ordine esatto `Stopped` poi `Started` nella guardia p31. Ogni test controlla la premessa LIFO e che lo `Stopped` della rimozione (coppia ordinata) nomini l'entità rimossa, mai quella che ha preso l'indice quando è un'altra; `removal_path` e p26 vietano a 3 anche ogni altro evento, p27 e p28 confrontano la lista intera degli eventi. Il token `reused_index` li seleziona tutti e dodici; la guardia p31 passa prima e dopo il fix, ed è quella che fa cadere uno slot per indice con la generazione (Step 7).
- [ ] **Step 2: RED.** `cargo test -p hyperion-core --features physics-2d --test verify_physics` compila (a `b60ba08` la mappa è un `Vec`, e `.len()` c'è) e dà `test result: FAILED. 38 passed; 11 failed`. Falliscono p20-p30:
  - p20-p26 sull'asserzione che nessun evento nomini 3, col nome della via: `despawn: no event may name 3, which never touched anything: [(0, 3)]` (e così `spawn on a live id`, `CreateRigidBody on a live body`, `CreateCollider on a live collider`, `DestroyRigidBody`, `DestroyCollider`; p26 senza prefisso);
  - p27 `left: [((10, 12), 1, 1)]`, p28 `left: [((3, 4), 1)]`, p29 `left: [(20, 31), (21, 30)]`;
  - p30 `misattributed: 200 (first Some(("stop", (0, 2), 1)))`.

  Passano la guardia (`P31 events = [((0, 1), 1), ((0, 1), 0)]`: a `b60ba08` l'indice torna alla stessa entità) e p15 stretto (`P15 stopped events after despawning one side = [(0, 1)]`: lì nessun collider prende l'indice). Con `-- reused_index`: `test result: FAILED. 1 passed; 11 failed; 0 ignored; 0 measured; 37 filtered out`.
- [ ] **Step 3: il codice, in `physics.rs`.** Il campo (`:254-255`):
```rust
        // Reverse map: ColliderHandle index -> external entity ID (for event translation)
        pub collider_to_entity: Vec<Option<u32>>,
```
  diventa:
```rust
        /// Reverse map: collider -> external entity ID, for event translation
        /// and the scene queries. Keyed by the WHOLE handle (index and
        /// generation): Rapier hands a removed collider's arena index to the
        /// next insert at once (LIFO), while the removal's `Stopped` arrives
        /// at the next step under the OLD handle, so an index-only key named
        /// whichever entity had taken the index (step 8b). Never iterate it
        /// unsorted (Invariant I-2): only `get`, `insert` and `remove` touch it.
        pub collider_to_entity: std::collections::HashMap<ColliderHandle, u32>,
        /// Colliders removed since the last step. Filled only by the two
        /// removal helpers of `command_processor.rs` (`remove_live_collider`,
        /// `remove_body_and_colliders`); `step` drains it, and drops their
        /// map entries, once it has translated that step's events.
        pub removed_colliders: Vec<ColliderHandle>,
```
  In `new()` la riga `:325`, `collider_to_entity: Vec::new(),`, diventa:
```rust
                collider_to_entity: std::collections::HashMap::new(),
                removed_colliders: Vec::new(),
```
  Il doc di `step()` (`:336-341`) guadagna un paragrafo, dopo la sua ultima riga (`:341`) e prima di `pub fn step(&mut self) {` (`:342`):
```rust
        ///
        /// Then drops the map entries of `removed_colliders`: Rapier takes
        /// every removal queued before the step at its start and reports it
        /// within the step, so their last `Stopped` has just been translated.
        /// Here and nowhere else: an `update` can run no tick, and a purge at
        /// the end of a frame would drop the Stopped of that frame's removals.
```
  e la coda del corpo (`:368-372`):
```rust
            // Drain contact force events
            while let Ok(event) = self.force_recv.try_recv() {
                self.translate_contact_force(event);
            }
        }
```
  diventa:
```rust
            // Drain contact force events
            while let Ok(event) = self.force_recv.try_recv() {
                self.translate_contact_force(event);
            }

            // Every removal queued before this step was reported in it (Rapier
            // takes them at the step's start): their entries can go.
            for handle in self.removed_colliders.drain(..) {
                self.collider_to_entity.remove(&handle);
            }
        }
```
  `collider_handle_to_entity` (`:471-474`):
```rust
        fn collider_handle_to_entity(&self, handle: ColliderHandle) -> Option<u32> {
            let idx = handle.0.into_raw_parts().0 as usize;
            self.collider_to_entity.get(idx).copied().flatten()
        }
```
  diventa:
```rust
        fn collider_handle_to_entity(&self, handle: ColliderHandle) -> Option<u32> {
            self.collider_to_entity.get(&handle).copied()
        }
```
  Nel Pass 2 di `physics_sync_pre` (`:604-612`):
```rust
            // Reverse map for event translation
            let idx = col_handle.0.into_raw_parts().0 as usize;
            if idx >= physics.collider_to_entity.len() {
                physics.collider_to_entity.resize(idx + 1, None);
            }
            // Always write the slot: Rapier recycles arena indices, so leaving a
            // stale entry behind mis-attributed the previous owner's collisions
            // (audit 2026-07, P3-5).
            physics.collider_to_entity[idx] = ext_id.map(|e| e.0);
```
  diventa (la regola P3-5 di scrivere sempre lo slot non serve più: una handle nuova non può combaciare con una chiave vecchia):
```rust
            // Reverse map for event translation, keyed by the full handle. A
            // recycled arena index comes back with a new generation, so the
            // previous owner's entry (kept until the step that reports its
            // removal) stays apart, and no stale entry can ever match this
            // handle: an entity without an ExternalId needs no entry (the
            // index-keyed slot had to be overwritten with None, P3-5).
            if let Some(e) = ext_id {
                physics.collider_to_entity.insert(col_handle, e.0);
            }
```
  Nel restore (`:1330-1335`):
```rust
            // Reverse map for event translation (mirrors physics_sync_pre).
            let idx = col_handle.0.into_raw_parts().0 as usize;
            if idx >= physics.collider_to_entity.len() {
                physics.collider_to_entity.resize(idx + 1, None);
            }
            physics.collider_to_entity[idx] = Some(ext_id);
```
  diventa (`reset` e `snapshot_restore` partono da un mondo nuovo, `engine.rs:458`, `:997`, quindi la lista è vuota):
```rust
            // Reverse map for event translation (mirrors physics_sync_pre).
            physics.collider_to_entity.insert(col_handle, ext_id);
```
- [ ] **Step 4: il codice, in `command_processor.rs`.** Le sole due rimozioni del motore sono qui (`collider_set.remove` a `:1442`, `rigid_body_set.remove` a `:1483`), e ognuna registra quello che toglie. Il doc di `despawn_physics_cleanup` (`:1363-1365`):
```rust
/// character controller, pending moves and teleports), then removes the body,
/// which cascades collider and joint removal in Rapier. The collider reverse
/// map is left as it is: see `remove_body_and_colliders`.
```
  diventa:
```rust
/// character controller, pending moves and teleports), then removes the body,
/// which cascades collider and joint removal in Rapier. The colliders' entries
/// in the reverse map stay until the next step has reported their removal:
/// see `remove_body_and_colliders`.
```
  `remove_live_collider` (`:1428-1450`):
```rust
/// Drop the entity's live collider (if any) without touching its body.
#[cfg(feature = "physics-2d")]
fn remove_live_collider(
    world: &mut World,
    entity: hecs::Entity,
    physics: &mut crate::physics::HyperionPhysicsWorld,
) {
    let col_h = world
        .get::<&crate::physics::PhysicsColliderHandle>(entity)
        .ok()
        .map(|c| c.0);
    if let Some(h) = col_h {
        // Reverse-map entry intentionally left in place — see
        // `remove_body_and_colliders` for why (P1-14c).
        physics.collider_set.remove(
            h,
            &mut physics.island_manager,
            &mut physics.rigid_body_set,
            true,
        );
        let _ = world.remove_one::<crate::physics::PhysicsColliderHandle>(entity);
    }
}
```
  diventa (la handle va nella lista solo se Rapier l'ha davvero tolta):
```rust
/// Drop the entity's live collider (if any) without touching its body. Its
/// reverse-map entry stays until the next step has reported the removal: the
/// handle goes to `removed_colliders`, which that step drains.
#[cfg(feature = "physics-2d")]
fn remove_live_collider(
    world: &mut World,
    entity: hecs::Entity,
    physics: &mut crate::physics::HyperionPhysicsWorld,
) {
    let col_h = world
        .get::<&crate::physics::PhysicsColliderHandle>(entity)
        .ok()
        .map(|c| c.0);
    if let Some(h) = col_h {
        // The reverse-map entry stays until the next step — see
        // `remove_body_and_colliders` for why (P1-14c, step 8b).
        if physics
            .collider_set
            .remove(h, &mut physics.island_manager, &mut physics.rigid_body_set, true)
            .is_some()
        {
            physics.removed_colliders.push(h);
        }
        let _ = world.remove_one::<crate::physics::PhysicsColliderHandle>(entity);
    }
}
```
  Il doc di `remove_body_and_colliders` (`:1452-1453`):
```rust
/// Shared body teardown: removes the body, which cascades collider and joint
/// removal inside Rapier. The collider reverse map is left as it is (see below).
```
  diventa:
```rust
/// Shared body teardown: removes the body, which cascades collider and joint
/// removal inside Rapier. The colliders' reverse-map entries stay until the
/// next step (see below).
```
  e nel suo corpo il secondo paragrafo del commento, quello "Known, not fixed" (`:1472-1482`), con la chiamata che lo segue (`:1483`):
```rust
    //
    // The stale entry is NOT always harmless. Rapier frees the arena index at
    // once and reuses it (LIFO), and `collider_handle_to_entity` looks up by
    // index alone, ignoring the generation. A collider created before that next
    // step (Pass 2 of `physics_sync_pre`: in this frame, or in a later one if
    // this one runs no tick) overwrites the entry, and the removed collider's
    // Stopped event is then reported against the NEW collider's entity:
    // despawn(1) + a collider for 3 in the same frame gave Stopped(3, 2).
    // Known, not fixed (id-reuse design §3): the map needs the generation.
    // Once that step has run, the entry is read again only for a collider
    // that recycles the index, and Pass 2 overwrites it when that one is made.
    physics.rigid_body_set.remove(
```
  diventa la regola, e la lista si riempie coi collider del corpo letti PRIMA della rimozione, che li porta via in cascata (i due prestiti di campi diversi di `physics` sono disgiunti):
```rust
    //
    // The rule (step 8b): the map is keyed by the FULL handle, and each removal
    // records its colliders in `removed_colliders`, whose entries
    // `HyperionPhysicsWorld::step` drops once it has translated that step's
    // events. Rapier frees the arena index at once and reuses it (LIFO): a
    // collider created before that step (Pass 2 of `physics_sync_pre`, in this
    // frame or in a later one if this one runs no tick) takes the index with a
    // new generation, hence its own entry, and the removed collider's Stopped
    // still names this entity. Looked up by index alone it named the newcomer:
    // despawn(1) plus a collider for 3 in one batch gave Stopped(0, 3)
    // (verify_physics p20-p31). The colliders are read before the remove,
    // which cascades them.
    if let Some(rb) = physics.rigid_body_set.get(body_handle) {
        physics.removed_colliders.extend_from_slice(rb.colliders());
    }
    physics.rigid_body_set.remove(
```
  Il primo paragrafo del commento (`:1465-1471`, P1-14c: la mappa non si svuota alla rimozione) resta com'è.
- [ ] **Step 5: i nove siti di test che scrivono la mappa per indice.** Ognuno ha già la handle in mano; la conversione è meccanica. In `physics.rs`, `:1640-1645`:
```rust
        let idx_a = col_handle_a.0.into_raw_parts().0 as usize;
        let idx_b = col_handle_b.0.into_raw_parts().0 as usize;
        let max_idx = idx_a.max(idx_b);
        pw.collider_to_entity.resize(max_idx + 1, None);
        pw.collider_to_entity[idx_a] = Some(100); // external entity id
        pw.collider_to_entity[idx_b] = Some(200);
```
  diventa:
```rust
        pw.collider_to_entity.insert(col_handle_a, 100); // external entity id
        pw.collider_to_entity.insert(col_handle_b, 200);
```
  `:1735-1740` e `:1953-1958` (lo stesso testo, con `Some(10)` e `Some(20)`, senza il commento) diventano:
```rust
        pw.collider_to_entity.insert(col_handle_a, 10);
        pw.collider_to_entity.insert(col_handle_b, 20);
```
  `:1988-1990`, `:2095-2097` e `:2121-2123`, cioè:
```rust
        let idx = col_handle.0.into_raw_parts().0 as usize;
        pw.collider_to_entity.resize(idx + 1, None);
        pw.collider_to_entity[idx] = Some(42);
```
  (con `Some(77)` e `Some(88)` negli altri due) diventano `pw.collider_to_entity.insert(col_handle, 42);` (77, 88), con l'indentazione del sito. I due cicli, `:2029-2033`:
```rust
            let idx = col_handle.0.into_raw_parts().0 as usize;
            if idx >= pw.collider_to_entity.len() {
                pw.collider_to_entity.resize(idx + 1, None);
            }
            pw.collider_to_entity[idx] = Some(ext_id);
```
  diventa `pw.collider_to_entity.insert(col_handle, ext_id);`, e `:2063-2067` (lo stesso con `ch` e `Some(99)`) diventa `pw.collider_to_entity.insert(ch, 99);`. In `engine.rs`, `:2844-2845`:
```rust
        let idx = col_handle.0.into_raw_parts().0 as usize;
        assert_eq!(engine.physics.collider_to_entity[idx], Some(0));
```
  diventa:
```rust
        assert_eq!(engine.physics.collider_to_entity.get(&col_handle), Some(&0));
```
  Il test di `physics.rs:1694-1699` ("events should be dropped when collider_to_entity mapping is absent") resta com'è: una mappa vuota scarta gli eventi anche ora. Dopo i nove siti, `grep -n 'collider_to_entity\[' crates/hyperion-core/src/*.rs` non trova nulla.
- [ ] **Step 6: GREEN e matrice.** `cargo test -p hyperion-core --features physics-2d --test verify_physics -- --nocapture`: `test result: ok. 49 passed; 0 failed`, con le sei vie a `stopped = [(0, 1)]`, `P26 stopped = [(0, 1)]`, `P27 events = [((10, 11), 1, 1)]`, `P28 events = [((0, 1), 1)]`, `P29 stopped = [(20, 30), (21, 31)]`, `P30 churn: 200 Stopped, 200 Started, 0 misattributed, first None; map len 2 colliders 2` e `P31 events = [((0, 1), 1), ((0, 1), 0)]`. La matrice (lib/tutti i binari): 223/268 senza feature, 301/404 con `physics-2d` (392 + 12), 254/304 con `dev-tools`, 347/459 con tutte (447 + 12), 0 falliti. `cargo clippy -p hyperion-core --all-features --all-targets -- -D warnings` pulito; `cargo check -p hyperion-core --target wasm32-unknown-unknown` pulito con e senza `--features physics-2d`. Poi `scripts/preflight.sh`: il TS non cambia, e nello specchio vitest (`--no-cache`) dà ancora 116 file, 2249 passati e 7 saltati, `tsc` pulito.
- [ ] **Step 7: la prova che i test mordono** (una mutazione alla volta su `f223efb`, poi il verde; `cargo test -p hyperion-core --features physics-2d --test verify_physics`):

  | Mutazione | Cade |
  |---|---|
  | M1: lo svuotamento in `step()` spostato prima dei due drain | p15 (`left: []`) e p20-p31, 13 test: lo `Stopped` della rimozione sparisce (p30 `left: 0` su 200, p31 `left: [((0, 1), 0)]`) |
  | M2: senza `extend_from_slice` in `remove_body_and_colliders` | p20, p21, p22, p24, p26, p27, p28, p30 (8), tutti sul limite della mappa: `despawn: after the step the reverse map holds exactly the live colliders`, `left: 3`, `right: 2` (p28 `left: 4`, p30 `left: 202`) |
  | M3: senza `push(h)` in `remove_live_collider` | p23, p25, p29, p31 (4), tutti sul limite della mappa (`left: 3`, `right: 2`; p29 `left: 6`, `right: 4`) |
  | M4: senza lo svuotamento | p20-p31 (12), tutti sul limite della mappa, coi valori di M2 e M3 |
  | M5: lo svuotamento a fine `update` (dopo il ciclo dei tick, `engine.rs:214-218`) invece che in `step()` | solo p26: `the removed collider's entry survives a frame that ran no step`, `left: 1`, `right: 2`; tolta quell'asserzione, p26 cade sulla successiva con lo `Stopped` perso (`left: []`, `right: [(0, 1)]`) |
  | M6: uno slot per indice che confronta la generazione (`Vec<Option<(ColliderHandle, u32)>>`, scritto dal Pass 2, letto solo se la handle combacia) | p20-p31 (12), test per test come M1: lo `Stopped` perso invece che sbagliato (p20 `left: []`, p30 `left: 0` `Stopped` su 200), la guardia p31 `left: [((0, 1), 0)]`; p15 passa, come diceva la decisione |

  Il mondo non pesa sul risultato: con `length_unit` 1 in `weightless_world` il fix dà ancora 49/49, e il codice di `b60ba08` ancora gli stessi 11 rossi; col fix e il solo `length_unit` di default a 1 in `HyperionPhysicsWorld::new()`, p15 stretto passa (49/49).
- [ ] **Step 8: commit**
```bash
git add crates/hyperion-core/src/physics.rs crates/hyperion-core/src/command_processor.rs crates/hyperion-core/src/engine.rs crates/hyperion-core/tests/verify_physics.rs
git commit -m "fix(8b): la mappa dei collider sulla handle intera e la lista dei rimossi, svuotata in step()"
```

### Task 2: il flag `removed` nel record di collisione (Rust e TS)

Rapier segna con `REMOVED` lo `Stopped` di una coppia di cui un collider ha lasciato l'insieme dei collider (`rapier2d-0.34.0/src/geometry/mod.rs:84-91`, letto da `CollisionEvent::removed()` a `:167-173`). Lo emette solo `remove_collider` della narrow phase, `REMOVED` su un contatto e `REMOVED | SENSOR` su un'intersezione, e solo per le coppie il cui inizio era stato emesso (`src/geometry/narrow_phase.rs:338`: i siti a `:364`, `:376` e `:395`, dietro `start_event_emitted` a `:360`, `:372` e `:388`); lo `Stopped` di una separazione non lo porta (`src/geometry/contact_pair.rs:111` sui sensori, `:301` sui contatti), né uno `Started` (`:94`, `:285`), né gli eventi del CCD (`src/dynamics/ccd/ccd_solver.rs:612` e `:618`, solo `SENSOR`). `translate_collision` oggi lo perde (`physics.rs:499-514` dopo il Task 1), e quando l'entità sopravvive (un `DestroyCollider` o un `DestroyRigidBody`, un collider o un corpo sostituiti) è l'unico segnale che distingue una rimozione da una separazione. Il secondo commit della decisione 3 lo porta nel record al byte 10, al posto del primo byte di `_pad: [u8; 2]`: `_pad: u8` resta all'11 e il record resta di 12 byte, quindi non cambiano né lo stride né gli export (`engine_collision_events_ptr`/`_count`, `lib.rs:591-617`, «N × 12 bytes»). In TS diventa `CollisionEvent.removed`, letto dal parser condiviso `drainCollisionEvents` come `getUint8(off + 10) !== 0` (il `!== 0` resta compatibile coi bit per lato che il "Revisit if" della decisione prevede), e arriva in coda agli argomenti delle callback, che restano posizionali: `CollisionCallback = (entityA, entityB, isSensor, removed)`, `SensorCallback = (otherEntityId, removed)`. Una callback scritta con meno parametri resta assegnabile, quindi il codice degli utenti non cambia. `removed` è della coppia: non dice quale lato è uscito. Rapier conta come rimosso anche un collider disabilitato (`src/pipeline/physics_pipeline.rs:545-553`), ma Hyperion non ne disabilita nessuno (`set_enabled`: nessuna occorrenza in `crates/hyperion-core/src`). Il task non tocca `_init`, `memory` né l'iniezione di `_wasm` nei test: li riscrive il Task 8, che tiene il parser condiviso e l'argomento in coda.

**Files:** `crates/hyperion-core/src/physics.rs`, `tests/verify_physics.rs`, `ts/src/physics-api.ts`, `ts/src/physics-api.test.ts`. **Interfaces:** `HyperionCollisionEvent` passa da `_pad: [u8; 2]` a `pub removed: u8` (byte 10) più `pub _pad: u8` (byte 11), sempre 12 byte; `CollisionEvent` guadagna `removed: boolean`; `CollisionCallback` diventa `(entityA, entityB, isSensor, removed) => void` e `SensorCallback` `(otherEntityId, removed) => void`; consuma `cmd`/`spawn2d`/`body`/`collider`/`setpos`/`events` (`verify_physics.rs:13-51`), `teleport` (`:591-598`, l'aiutante di P19) e gli aiutanti del Task 1 `weightless_world`, `despawn`, `sensor`, `pair`, `overlapping_pair` e `collect`; produce gli aiutanti di test `record` e `records` (un evento come `(coppia, event_type, is_sensor, removed)`).

- [ ] **Step 1: i test che falliscono, in Rust.** In coda a `verify_physics.rs`, dopo la guardia p31 (`:1181` dopo il Task 1):
```rust
// ─────────────────────────────────────────────────────────────────
// Step 8b: the REMOVED flag (decision 3, second commit).
//
// Rapier flags with REMOVED the Stopped of a pair one of whose colliders left
// the collider set (`remove_collider` in its narrow phase: REMOVED on a
// contact, REMOVED | SENSOR on an intersection), and no other event: a
// separation's Stopped and every Started go without it. The record carries
// the flag at byte 10, `_pad` at 11; it stays 12 bytes.
// ─────────────────────────────────────────────────────────────────

/// One event as (pair, event_type, is_sensor, removed).
fn record(ev: &HyperionCollisionEvent) -> ((u32, u32), u8, u8, u8) {
    (pair(ev), ev.event_type, ev.is_sensor, ev.removed)
}
fn records(evs: &[HyperionCollisionEvent]) -> Vec<((u32, u32), u8, u8, u8)> {
    evs.iter().map(record).collect()
}

/// Between two contacts: a separation gives a Stopped with 0; each of the six
/// ways a collider leaves (p20-p25) a Stopped with 1, in the first frame,
/// whether the entity lives on or not; a collider replaced in place gives, in
/// the same frame, the removal's Stopped with 1, then a fresh Started with 0.
#[test]
fn p32_removed_flag_tells_a_removal_from_a_separation() {
    assert_eq!(std::mem::size_of::<HyperionCollisionEvent>(), 12);
    assert_eq!(std::mem::offset_of!(HyperionCollisionEvent, removed), 10);

    let run = |batch: &[Command], frames: usize| {
        let mut e = overlapping_pair();
        e.process_commands(batch);
        records(&collect(&mut e, frames))
    };
    let separated = run(&[teleport(1, 5000.0, 5000.0, 0.0)], 3);
    println!("P32 separated: {separated:?}");
    assert_eq!(separated, vec![((0, 1), 1, 0, 0)], "a separation is not a removal");
    for (name, batch) in [
        ("despawn", vec![despawn(1)]),
        ("spawn on a live id", vec![spawn2d(1)]),
        ("CreateRigidBody on a live body", vec![body(1, 0)]),
        ("CreateCollider on a live collider, shape rejected", vec![collider(1, 0, 0.0, 0.0)]),
        ("DestroyRigidBody", vec![cmd(CommandType::DestroyRigidBody, 1, [0u8; 16])]),
        ("DestroyCollider", vec![cmd(CommandType::DestroyCollider, 1, [0u8; 16])]),
    ] {
        let got = run(&batch, 1);
        println!("P32 {name}: {got:?}");
        assert_eq!(got, vec![((0, 1), 1, 0, 1)], "{name}: a removal");
    }
    let replaced = run(&[collider(1, 0, 20.0, 0.0), events(1, 0x01)], 1);
    println!("P32 replaced: {replaced:?}");
    assert_eq!(replaced, vec![((0, 1), 1, 0, 1), ((0, 1), 0, 0, 0)],
        "a replaced collider: the removal's Stopped, then a Started without the flag");
}

/// The sensor path (intersection pairs, apart from p32's contacts): an exit by
/// teleport carries 0, and so does the re-entry's Started; the exit of a
/// removal carries 1 whichever side left, the collected coin or the player
/// (the flag is pair-level). The harness's `sensorVerdict` reads these cases.
#[test]
fn p33_removed_flag_on_a_sensor() {
    // A dynamic player (10) inside a fixed sensor coin (11), as in p27.
    fn player_in_coin() -> Engine {
        let mut e = weightless_world();
        e.process_commands(&[
            spawn2d(10), setpos(10, 0.0, 0.0), body(10, 0), collider(10, 0, 5.0, 0.0),
            spawn2d(11), setpos(11, 0.0, 0.0), body(11, 1), collider(11, 1, 40.0, 40.0), sensor(11), events(11, 0x01),
        ]);
        let first = collect(&mut e, 3);
        assert!(first.iter().any(|ev| ev.event_type == 0 && ev.is_sensor == 1 && pair(ev) == (10, 11)),
            "premise: the player is inside the coin");
        e
    }
    let mut e = player_in_coin();
    e.process_commands(&[teleport(10, 5000.0, 5000.0, 0.0)]);
    let out = records(&collect(&mut e, 3));
    e.process_commands(&[teleport(10, 0.0, 0.0, 0.0)]);
    let back = records(&collect(&mut e, 3));
    let mut e = player_in_coin();
    e.process_commands(&[despawn(11)]);
    let collected = records(&collect(&mut e, 2));
    let mut e = player_in_coin();
    e.process_commands(&[despawn(10)]);
    let player_gone = records(&collect(&mut e, 2));
    println!("P33 out {out:?}, back {back:?}, coin collected {collected:?}, player destroyed {player_gone:?}");
    assert_eq!(out, vec![((10, 11), 1, 1, 0)], "an exit by teleport is not a removal");
    assert_eq!(back, vec![((10, 11), 0, 1, 0)], "the re-entry");
    assert_eq!(collected, vec![((10, 11), 1, 1, 1)], "the collected coin's exit");
    assert_eq!(player_gone, vec![((10, 11), 1, 1, 1)], "the destroyed player's exit");
}
```
  p32 è il test j13 del giudice della decisione 3 (dimensione 12, `offset_of!(…, removed) == 10`, una separazione per `TeleportBody` a 0, `DestroyCollider` e il despawn a 1), con tre aggiunte: tutte e sei le vie che tolgono un collider (quelle di p20-p25: il giudice ne provava due), ciascuna già nel primo frame dopo il lotto, al primo tick, come vuole la garanzia della decisione; il collider sostituito sul posto, che nello stesso frame dà lo `Stopped` della rimozione con 1 e poi uno `Started` con 0 (il caso della guardia p31, ora col flag); la lista intera degli eventi, non i soli `Stopped`. p33 copre la via dei sensori, che in Rapier è un altro grafo (le intersezioni, `REMOVED | SENSOR`): un'uscita per teletrasporto porta 0, e così il rientro; l'uscita di una rimozione porta 1 qualunque lato sia uscito, la moneta raccolta o il giocatore distrutto. Sono i casi che leggerà `sensorVerdict` dell'harness (Task 11: `removed` falso sulle uscite per teletrasporto, vero sull'uscita per distruzione). La premessa di p33 non guarda il flag, così un difetto del flag cade su un'asserzione che lo nomina. Il mondo è `weightless_world` (regola P2).
- [ ] **Step 2: i test che falliscono, in TS.** In `physics-api.test.ts` le righe `:30-33`, i due `toEqual` e la chiusura del test e del `describe('drainCollisionEvents')`:
```ts
    expect(events[0]).toEqual({ entityA: 10, entityB: 20, started: true, isSensor: false });
    expect(events[1]).toEqual({ entityA: 30, entityB: 40, started: false, isSensor: true });
  });
});
```
  diventano, con un test nuovo in coda al `describe`:
```ts
    expect(events[0]).toEqual({ entityA: 10, entityB: 20, started: true, isSensor: false, removed: false });
    expect(events[1]).toEqual({ entityA: 30, entityB: 40, started: false, isSensor: true, removed: false });
  });

  it('reads byte 10 as removed: any non-zero value, byte 11 ignored', () => {
    const buf = new ArrayBuffer(36); // 3 events
    const dv = new DataView(buf);
    // [entityA, entityB, event_type, is_sensor, removed (byte 10), _pad (byte 11)]
    const rows = [
      [1, 2, 1, 0, 1, 0], // a removal
      [3, 4, 1, 1, 0, 0xff], // a separation whose pad byte is set: ignored
      [5, 6, 1, 1, 2, 0], // a per-side bit a later record may carry: still a removal
    ];
    rows.forEach(([a, b, type, sensor, removed, pad], i) => {
      const off = i * 12;
      dv.setUint32(off, a, true);
      dv.setUint32(off + 4, b, true);
      dv.setUint8(off + 8, type);
      dv.setUint8(off + 9, sensor);
      dv.setUint8(off + 10, removed);
      dv.setUint8(off + 11, pad);
    });

    expect(drainCollisionEvents(buf, 0, 3)).toEqual([
      { entityA: 1, entityB: 2, started: false, isSensor: false, removed: true },
      { entityA: 3, entityB: 4, started: false, isSensor: true, removed: false },
      { entityA: 5, entityB: 6, started: false, isSensor: true, removed: true },
    ]);
  });
});
```
  Il terzo record scrive 2 nel byte 10, il valore che un bit per lato potrebbe dargli: inchioda il `!== 0`. Nelle quattro asserzioni sulle callback, `removed` arriva in coda: `toHaveBeenCalledWith(1, 2, false)` a `:92` diventa `toHaveBeenCalledWith(1, 2, false, false)`, `(3, 4, false)` a `:116` diventa `(3, 4, false, false)`, `(5); // other entity` a `:190` diventa `(5, false); // other entity, then removed`, e `(1); // other entity` a `:214` diventa `(1, false); // other entity, then removed` (`toHaveBeenCalledWith` confronta la lista intera degli argomenti). Prima di `it('onContactForce fires callback with direction'` (`:119`), un test nuovo, con l'iniezione di `_wasm` degli altri:
```ts
  it('passes removed last to the end and sensor-exit callbacks', () => {
    const api = new PhysicsAPI();
    const end = vi.fn();
    const exit7 = vi.fn();
    const exit9 = vi.fn();
    api.onCollisionEnd(end);
    api.onSensorExit(7, exit7);
    api.onSensorExit(9, exit9);

    const buf = new ArrayBuffer(36); // 3 stopped events
    const dv = new DataView(buf);
    // [entityA, entityB, is_sensor, removed]
    const rows = [
      [3, 4, 0, 1], // a contact whose collider left the simulation
      [7, 9, 1, 1], // a sensor pair whose collider left (a collected pickup)
      [7, 8, 1, 0], // a sensor pair that separated
    ];
    rows.forEach(([a, b, sensor, removed], i) => {
      const off = i * 12;
      dv.setUint32(off, a, true);
      dv.setUint32(off + 4, b, true);
      dv.setUint8(off + 8, 1); // stopped
      dv.setUint8(off + 9, sensor);
      dv.setUint8(off + 10, removed);
    });

    (api as any)._wasm = {
      memory: { buffer: buf },
      engine_collision_events_count: () => 3,
      engine_collision_events_ptr: () => 0,
      engine_contact_force_events_count: () => 0,
      engine_contact_force_events_ptr: () => 0,
    };

    api._dispatch();
    expect(end.mock.calls).toEqual([[3, 4, false, true], [7, 9, true, true], [7, 8, true, false]]);
    expect(exit7.mock.calls).toEqual([[9, true], [8, false]]);
    expect(exit9.mock.calls).toEqual([[7, true]]);
  });
```
  I tre record separano `removed` da `isSensor` (il primo: un contatto rimosso) e da `!started` (il terzo: un'uscita per separazione), così una callback che passi l'uno o l'altro al posto di `removed` cade (Step 7).
- [ ] **Step 3: RED.** `cargo test -p hyperion-core --features physics-2d --test verify_physics` non compila, perché il campo non c'è:
```
error[E0609]: no field `removed` on type `&HyperionCollisionEvent`
    --> crates/hyperion-core/tests/verify_physics.rs:1195:48
error[E0609]: no field `removed` on type `HyperionCollisionEvent`
    --> crates/hyperion-core/tests/verify_physics.rs:1208:61
```
  entrambi con la nota «available fields are: `entity_a`, `entity_b`, `event_type`, `is_sensor`, `_pad`» (le righe sono `record` e l'`offset_of!` di p32). `npx --prefix ts vitest run --root ts src/physics-api.test.ts` dà `Tests  7 failed | 15 passed (22)`:
  - 'parses 12-byte events correctly': `expected { entityA: 10, entityB: 20, …(2) } to deeply equal { entityA: 10, entityB: 20, …(3) }`;
  - 'reads byte 10 as removed: any non-zero value, byte 11 ignored': `expected [ …(3) ] to deeply equal [ …(3) ]`, coi tre `removed` attesi e mancanti nel diff;
  - 'onCollisionStart fires callback on dispatch' e 'onCollisionEnd fires callback on dispatch': `expected "vi.fn()" to be called with arguments: [ 1, 2, false, false ]` e `[ 3, 4, false, false ]`;
  - 'passes removed last to the end and sensor-exit callbacks': `expected [ [ 3, 4, false ], …(2) ] to deeply equal [ [ 3, 4, false, true ], …(2) ]`;
  - 'onSensorEnter filters by entity ID' e 'onSensorEnter bidirectional check': `[ 5, false ]` e `[ 1, false ]`.
- [ ] **Step 4: il codice, in `physics.rs`.** La struct (`:187-196`, com'era a `b60ba08`):
```rust
    /// Collision event translated to external entity IDs.
    #[repr(C)]
    #[derive(Debug, Clone, Copy, PartialEq)]
    pub struct HyperionCollisionEvent {
        pub entity_a: u32,       // 4B
        pub entity_b: u32,       // 4B
        pub event_type: u8,      // 1B (0=started, 1=stopped)
        pub is_sensor: u8,       // 1B
        pub _pad: [u8; 2],       // 2B alignment
    }  // 12 bytes total, 4-byte aligned
```
  diventa:
```rust
    /// Collision event translated to external entity IDs.
    ///
    /// `removed` is Rapier's REMOVED flag: 1 on the `Stopped` of a pair one of
    /// whose colliders left the collider set (its entity despawned or spawned
    /// again on a live id, its collider or body destroyed or replaced), 0 on a
    /// separation and on every `Started`. It is pair-level: it does not say
    /// which side left. Rapier also reports a disabled collider as removed;
    /// Hyperion never disables one.
    #[repr(C)]
    #[derive(Debug, Clone, Copy, PartialEq)]
    pub struct HyperionCollisionEvent {
        pub entity_a: u32,       // 4B
        pub entity_b: u32,       // 4B
        pub event_type: u8,      // 1B (0=started, 1=stopped)
        pub is_sensor: u8,       // 1B
        pub removed: u8,         // 1B, byte 10 (1 = a collider of the pair left the simulation)
        pub _pad: u8,            // 1B alignment
    }  // 12 bytes total, 4-byte aligned
```
  In `translate_collision` (`:509-511` dopo il Task 1):
```rust
                    event_type: if event.started() { 0 } else { 1 },
                    is_sensor: if event.sensor() { 1 } else { 0 },
                    _pad: [0; 2],
```
  diventa:
```rust
                    event_type: if event.started() { 0 } else { 1 },
                    is_sensor: if event.sensor() { 1 } else { 0 },
                    removed: if event.removed() { 1 } else { 0 },
                    _pad: 0,
```
  Il letterale del test `collision_event_has_is_sensor_field` (`:1919-1922` dopo il Task 1), che non compilerebbe più:
```rust
            event_type: 0,
            is_sensor: 1,
            _pad: [0; 2],
        };
```
  diventa:
```rust
            event_type: 0,
            is_sensor: 1,
            removed: 0,
            _pad: 0,
        };
```
  Il test `collision_event_repr_c_size` (`:1910-1912`) resta com'è: 12 byte anche ora. `grep -rn '_pad: \[0; 2\]' crates/` non trova più nulla.
- [ ] **Step 5: il codice, in `physics-api.ts`.** L'interfaccia (`:33-38`):
```ts
export interface CollisionEvent {
  entityA: number;
  entityB: number;
  started: boolean;
  isSensor: boolean;
}
```
  diventa:
```ts
export interface CollisionEvent {
  entityA: number;
  entityB: number;
  started: boolean;
  isSensor: boolean;
  /**
   * True on the end of a pair one of whose colliders left the simulation: its
   * entity was destroyed (or spawned again on a live id), or its collider or
   * body was destroyed or replaced. False when the colliders separated, and on
   * every start. Pair-level: it does not say which side left. (Rapier also
   * reports a disabled collider as removed; Hyperion never disables one.)
   */
  removed: boolean;
}
```
  I tipi delle callback (`:55-57`):
```ts
type CollisionCallback = (entityA: number, entityB: number, isSensor: boolean) => void;
type ContactForceCallback = (entityA: number, entityB: number, force: number, dirX: number, dirY: number) => void;
type SensorCallback = (otherEntityId: number) => void;
```
  diventano:
```ts
/** `removed`: see {@link CollisionEvent.removed}; always false on a start. */
type CollisionCallback = (entityA: number, entityB: number, isSensor: boolean, removed: boolean) => void;
type ContactForceCallback = (entityA: number, entityB: number, force: number, dirX: number, dirY: number) => void;
/** `removed`: see {@link CollisionEvent.removed}; always false on an enter. */
type SensorCallback = (otherEntityId: number, removed: boolean) => void;
```
  `drainCollisionEvents` (`:81-97`) guadagna il JSDoc del record:
```ts
/**
 * Parses `count` collision records of 12 bytes at `ptr` (Rust's
 * `HyperionCollisionEvent`, `#[repr(C)]`): entity_a u32 at 0, entity_b u32 at
 * 4, event_type u8 at 8 (0 started, 1 stopped), is_sensor u8 at 9, removed u8
 * at 10, a pad byte at 11. Any non-zero byte 10 reads as removed, so bits that
 * name the side that left can be added later.
 */
export function drainCollisionEvents(
```
  e, dopo `isSensor: dv.getUint8(off + 9) !== 0,` (`:93`), la riga `removed: dv.getUint8(off + 10) !== 0,`. `onCollisionEnd` (`:202`) e `onSensorExit` (`:226`) guadagnano il JSDoc:
```ts
  /**
   * Called when two colliders stop touching, with `removed` last: true when a
   * collider of the pair left the simulation, false when they separated (see
   * {@link CollisionEvent.removed}). A collider replaced in place gives this
   * end, then a new start, in the same update.
   */
  onCollisionEnd(cb: CollisionCallback): () => void {
```
```ts
  /**
   * Called when a collider stops touching the sensor `sensorEntityId`, with
   * the other entity and `removed` last: true when a collider of the pair left
   * the simulation (a collected pickup, or the visitor destroyed), false when
   * it moved out (see {@link CollisionEvent.removed}).
   */
  onSensorExit(sensorEntityId: number, cb: SensorCallback): () => void {
```
  In `_dispatch` (`:261-268`):
```ts
        for (const cb of cbs) cb(e.entityA, e.entityB, e.isSensor);

        if (e.isSensor) {
          const map = e.started ? this._sensorEnter : this._sensorExit;
          const cbsA = map.get(e.entityA);
          if (cbsA) for (const cb of cbsA) cb(e.entityB);
          const cbsB = map.get(e.entityB);
          if (cbsB) for (const cb of cbsB) cb(e.entityA);
```
  diventa:
```ts
        for (const cb of cbs) cb(e.entityA, e.entityB, e.isSensor, e.removed);

        if (e.isSensor) {
          const map = e.started ? this._sensorEnter : this._sensorExit;
          const cbsA = map.get(e.entityA);
          if (cbsA) for (const cb of cbsA) cb(e.entityB, e.removed);
          const cbsB = map.get(e.entityB);
          if (cbsB) for (const cb of cbsB) cb(e.entityA, e.removed);
```
  `CollisionEvent` non ha altri costruttori nel repo (solo `drainCollisionEvents`; `index.ts:83-84` lo riesporta come tipo), e i tipi delle callback non sono esportati: nessun altro file cambia.
- [ ] **Step 6: GREEN e matrice.** `cargo test -p hyperion-core --features physics-2d --test verify_physics -- --nocapture`: `test result: ok. 51 passed; 0 failed`, con
```
P32 separated: [((0, 1), 1, 0, 0)]
P32 despawn: [((0, 1), 1, 0, 1)]
P32 spawn on a live id: [((0, 1), 1, 0, 1)]
P32 CreateRigidBody on a live body: [((0, 1), 1, 0, 1)]
P32 CreateCollider on a live collider, shape rejected: [((0, 1), 1, 0, 1)]
P32 DestroyRigidBody: [((0, 1), 1, 0, 1)]
P32 DestroyCollider: [((0, 1), 1, 0, 1)]
P32 replaced: [((0, 1), 1, 0, 1), ((0, 1), 0, 0, 0)]
P33 out [((10, 11), 1, 1, 0)], back [((10, 11), 0, 1, 0)], coin collected [((10, 11), 1, 1, 1)], player destroyed [((10, 11), 1, 1, 1)]
```
  e i dodici test del Task 1 invariati (`P30 churn: 200 Stopped, 200 Started, 0 misattributed, first None; map len 2 colliders 2`, `P31 events = [((0, 1), 1), ((0, 1), 0)]`). `npx --prefix ts vitest run --root ts src/physics-api.test.ts`: `Tests  22 passed (22)`. La matrice (lib/tutti i binari): 223/268 senza feature, 301/406 con `physics-2d` (404 + 2), 254/304 con `dev-tools`, 347/461 con tutte (459 + 2), 0 falliti. `cargo clippy -p hyperion-core --all-features --all-targets -- -D warnings` pulito; `cargo check -p hyperion-core --target wasm32-unknown-unknown` pulito con e senza `--features physics-2d`. `npm --prefix ts test`: 116 file, 2251 passati e 7 saltati (2249 + 2); `npx --prefix ts tsc --noEmit -p ts 2>&1 | grep -v "wasm/hyperion_core"` vuoto. Poi `scripts/preflight.sh`. Il mondo non pesa: con `length_unit` 1 in `weightless_world` p32 e p33 danno gli stessi record (51/51).
- [ ] **Step 7: la prova che i test mordono** (una mutazione alla volta sul verde dello Step 6, poi il verde; in Rust `cargo test -p hyperion-core --features physics-2d --test verify_physics`, in TS `npx --prefix ts vitest run --root ts src/physics-api.test.ts`):

  | Mutazione | Cade |
  |---|---|
  | R1: `removed` da `event.started()` invece che da `event.removed()` | p32 (`despawn: a removal`, `left: [((0, 1), 1, 0, 0)]`) e p33 (`the re-entry`, `left: [((10, 11), 0, 1, 1)]`) |
  | R2: `removed` sempre 0 | p32 (`despawn: a removal`, `left: [((0, 1), 1, 0, 0)]`) e p33 (`the collected coin's exit`, `left: [((10, 11), 1, 1, 0)]`) |
  | R3: `_pad` prima di `removed` nella struct | solo p32, sull'offset: `left: 11`, `right: 10` (il record resta di 12 byte, e i test lo leggono per nome) |
  | R4: `removed` da `event.sensor()` | p32 (`despawn: a removal`) e p33 (`an exit by teleport is not a removal`, `left: [((10, 11), 1, 1, 1)]`) |
  | R5: `removed` sempre 1 | p32 (`a separation is not a removal`, `left: [((0, 1), 1, 0, 1)]`) e p33 (`an exit by teleport is not a removal`) |
  | T1: `drainCollisionEvents` legge il byte 11 | 'reads byte 10 as removed…' e 'passes removed last…' (`[ [ 3, 4, false, false ], …(2) ]`) |
  | T2: `removed: false` nel parser | gli stessi due |
  | T3: `=== 1` invece di `!== 0` | solo 'reads byte 10 as removed…' (il terzo record, byte 10 a 2) |
  | T4: le callback di collisione senza `removed` | 'onCollisionStart…', 'onCollisionEnd…' e 'passes removed last…' (`[ [ 3, 4, false ], …(2) ]`) |
  | T5: le callback di collisione con `isSensor` al posto di `removed` | solo 'passes removed last…' (il primo record, un contatto rimosso: `[ [ 3, 4, false, false ], …(2) ]`) |
  | T6: le callback dei sensori senza `removed` | 'onSensorEnter filters by entity ID', 'onSensorEnter bidirectional check' e 'passes removed last…' (`[ [ 9 ], [ 8 ] ]`) |
  | T7: le callback dei sensori con `!started` al posto di `removed` | solo 'passes removed last…' (il terzo record, un'uscita per separazione: `[ [ 9, true ], [ 8, true ] ]`) |

  R2 è il record di prima col solo campo in più (il byte 10 resta 0, com'era in `_pad`), T2 il parser di prima con la sola chiave: i test cadono anche su un'aggiunta solo di forma. Il commit cambia un layout di memoria fra le due lingue: la decisione 3 ne affida la review a `protocol-sync-checker`, la cui lista (`.claude/agents/protocol-sync-checker.md:12-16`) non nomina i record degli eventi fisici, quindi il contesto della review gli chiede il confronto byte per byte fra `HyperionCollisionEvent` e `drainCollisionEvents`.
- [ ] **Step 8: commit**
```bash
git add crates/hyperion-core/src/physics.rs crates/hyperion-core/tests/verify_physics.rs ts/src/physics-api.ts ts/src/physics-api.test.ts
git commit -m "feat(8b): il flag removed nel record di collisione, al byte 10, e in coda alle callback"
```

### Task 3: i sensori prendono le coppie cinematiche; il ritmo delle forze di contatto (Rust)

La decisione 4 (i). Rapier prova una coppia di collider solo per le combinazioni di tipi di corpo che le `ActiveCollisionTypes` ammettono, e il default è `DYNAMIC_DYNAMIC | DYNAMIC_KINEMATIC | DYNAMIC_FIXED` (`rapier2d-0.34.0/src/geometry/collider_components.rs:339-345`): oggi un personaggio cinematico che entra in una zona trigger fissa non dà nessun evento, e nemmeno una zona su un corpo cinematico, il trigger di una piattaforma mobile. La narrow phase scarta una coppia solo quando la rifiutano ENTRAMBI i collider (`src/geometry/narrow_phase.rs:753-758` in `compute_intersections`, lo stesso test a `:893-898` in `compute_contacts`), quindi basta allargare il lato del sensore: `collision_types_for(is_sensor)` dà a un sensore il default più `KINEMATIC_FIXED | KINEMATIC_KINEMATIC`, a un solido il default. Una coppia con un sensore è un test d'intersezione, senza contatti né forze. I solidi restano come sono: allargati anche loro, un solido cinematico che attraversa un muro fisso darebbe `Started` e `Stopped` di contatto, entro la distanza di predizione, per una coppia che nessun solver separa (la mutazione S5 dello Step 6). I tipi vanno messi nei tre punti dove un collider prende il suo tipo: la costruzione (`build_collider_shape`, `.sensor(pending.is_sensor)` a `physics.rs:866` dopo il Task 2, `:834` a `b60ba08`), il `SetColliderSensor` dal vivo (`physics_commands.rs:427`) e la catena del restore (`.sensor(is_sensor != 0)` a `physics.rs:1344` dopo il Task 2, `:1312` a `b60ba08`), che ricostruisce ogni collider da sé. `set_sensor` cambia il tipo del collider (sensore o solido), non le coppie di corpi che prova, e `set_active_collision_types` non alza nessun flag di cambiamento (`src/geometry/collider.rs:184-187`; `set_sensor` alza `ColliderChanges::TYPE` quando il tipo cambia, `:275-285`): con la sola costruzione, un sensore acceso dal vivo o ripristinato da uno snapshot resta muto (la mutazione S2). I tipi derivano da `is_sensor`, che lo snapshot già porta (`buf.push(u8::from(collider.is_sensor()))`, `physics.rs:1117` dopo il Task 2), quindi HSNP e `state_hash` non cambiano. Il braccio di `SetColliderSensor` sul collider in attesa (`pending.is_sensor = cmd.payload[0] != 0`, `physics_commands.rs:462`) resta com'è: quel collider prende i tipi quando nasce.

La decisione 4 (ii) non cambia codice: la si documenta e la si fissa coi test. Rapier dà un evento di forza di contatto per una coppia quando la somma delle sue forze è SOPRA la soglia (`src/pipeline/physics_pipeline.rs:338-361`, `if total_magnitude > threshold {` a `:353`, con la nota sul perché stretto a `:351-352`). La soglia è la minore fra quelle dei due collider e conta solo con `CONTACT_FORCE_EVENTS` (`src/geometry/collider.rs:71-82`); il builder la mette a 0 (`:705`) e Hyperion non la tocca. Le coppie provate sono quelle con contatti attivi, con almeno un corpo dinamico e ogni corpo dinamico sveglio (`select_active_contacts`, `src/geometry/narrow_phase.rs:1155-1227`). Ne viene il ritmo: un evento per tick fisso per ogni coppia sveglia che spinge, tutti tenuti, quindi N in un update di N tick (`Engine::update` svuota gli eventi del frame all'inizio, `engine.rs:199-204`, e i tick li accumulano); nessuno per una coppia che si tocca senza spingere; nessuno da addormentata. Un corpo dinamico dorme dopo 2 s sotto 0,4 × `length_unit` unità/s (`src/dynamics/rigid_body_components.rs:1226-1239` i default, `:1308-1335` `update_energy`, che guarda le sole velocità), quindi una forza persistente (`add_force` resta finché `reset_forces` non la toglie, `src/dynamics/rigid_body.rs:1195` e `:1131`) non tiene sveglia una palla premuta contro un muro. Il ritmo va in un commento su `HyperionContactForceEvent`. La parte TS della decisione 4 (ii), la JSDoc di `enableEvents` e `onContactForce` e il test che N eventi attraversano il trasporto in ogni modo, non è in questo task, che tocca solo Rust: va coi task che toccano `physics-api.ts` e il trasporto (8, 10, 12).

**Files:** `crates/hyperion-core/src/physics.rs`, `crates/hyperion-core/src/physics_commands.rs`, `crates/hyperion-core/tests/verify_physics.rs`. **Interfaces:** `pub(crate) fn collision_types_for(is_sensor: bool) -> rapier2d::prelude::ActiveCollisionTypes` in `physics.rs`, dietro `physics-2d`, importata da `physics_commands.rs`; nessun export, nessun comando, HSNP e `state_hash` invariati; consuma `cmd`/`spawn2d`/`body`/`collider`/`f2`/`setpos`/`events`/`col_of`/`pos_of` (`verify_physics.rs:13-61`), `teleport` (`:591-598`), gli aiutanti del Task 1 `weightless_world` (`:911-916`), `sensor` (`:920-924`) e `collect` (`:955-962`), e `records` del Task 2 (`:1197-1199`); produce gli aiutanti di test `zone`, `character`, `walk`, `not_sensor`, `Records` (i record di più frame, come li dà `records`), `walk_through` e `asleep` (se il corpo Rapier di un'entità dorme).

- [ ] **Step 1: i test che falliscono.** In coda a `verify_physics.rs`, dopo p33 (`:1270` dopo il Task 2):
```rust
// ─────────────────────────────────────────────────────────────────
// Step 8b: sensors take the kinematic pairs; the contact-force rate
// (decision 4 (i)-(ii)).
//
// Rapier's default collision types (dynamic-dynamic, dynamic-kinematic,
// dynamic-fixed) drop the kinematic-fixed and kinematic-kinematic pairs, and
// Rapier drops a pair only when BOTH colliders reject it. A sensor now takes
// those two pairs too, at the three places a collider gets its type (its
// build, the live SetColliderSensor, the snapshot restore), so a kinematic
// body entering or leaving a sensor fires; solids keep the default. A
// contact-force event fires when a pair's summed contact force is ABOVE the
// threshold, which Hyperion leaves at 0: one per fixed step for each awake
// pair that pushes, none for a pair that touches without pushing, none once
// the dynamic body sleeps.
// ─────────────────────────────────────────────────────────────────

/// A trigger zone: a sensor box 10 wide and 200 tall at x = 50 (it spans
/// x 45..55) on a body of `kind` (1 fixed, 2 kinematic), with collision events.
fn zone(id: u32, kind: u8) -> Vec<Command> {
    vec![spawn2d(id), setpos(id, 50.0, 0.0), body(id, kind), collider(id, 1, 10.0, 200.0),
        sensor(id), events(id, 0x01)]
}
/// A kinematic character at the origin: a ball of radius 5 with a controller.
fn character(id: u32) -> Vec<Command> {
    vec![spawn2d(id), setpos(id, 0.0, 0.0), body(id, 2), collider(id, 0, 5.0, 0.0),
        cmd(CommandType::CreateCharacterController, id, [0u8; 16])]
}
fn walk(id: u32, dx: f32) -> Command {
    f2(CommandType::MoveCharacter, id, dx, 0.0)
}
fn not_sensor(id: u32) -> Command {
    cmd(CommandType::SetColliderSensor, id, [0u8; 16])
}
/// The records of some frames, as `records` gives them.
type Records = Vec<((u32, u32), u8, u8, u8)>;
/// Character 0 walks 50 into zone 1, then 50 out of it: the records of the
/// two frames before, of the two after going in, of the two after coming out.
fn walk_through(e: &mut Engine) -> [Records; 3] {
    let before = records(&collect(e, 2));
    e.process_commands(&[walk(0, 50.0)]);
    let inside = records(&collect(e, 2));
    e.process_commands(&[walk(0, 50.0)]);
    let after = records(&collect(e, 2));
    let x = pos_of(e, 0).0;
    assert!((x - 100.0).abs() < 0.5, "premise: the character walked through the zone, x = {x}");
    [before, inside, after]
}
fn asleep(e: &Engine, id: u32) -> bool {
    let h = e.world.get::<&PhysicsBodyHandle>(e.entity_map.get(id).unwrap()).unwrap().0;
    e.physics.rigid_body_set[h].is_sleeping()
}

/// Decision 4 (i): a kinematic character walking into a fixed trigger zone
/// fired nothing. Now going in fires a sensor Started and coming out a
/// Stopped, and so does a zone on a kinematic body (a moving platform's
/// trigger): the kinematic-kinematic pair.
#[test]
fn p34_a_kinematic_character_fires_a_sensor_zone() {
    for (name, kind) in [("fixed zone", 1u8), ("kinematic zone", 2u8)] {
        let mut e = weightless_world();
        let mut batch = zone(1, kind);
        batch.extend(character(0));
        e.process_commands(&batch);
        let [before, inside, after] = walk_through(&mut e);
        println!("P34 {name}: before {before:?}, inside {inside:?}, after {after:?}");
        assert_eq!(before, vec![], "{name}: nothing before the zone");
        assert_eq!(inside, vec![((0, 1), 0, 1, 0)], "{name}: going in fires a sensor Started");
        assert_eq!(after, vec![((0, 1), 1, 1, 0)], "{name}: coming out fires a sensor Stopped");
    }
}

/// The guard: solids keep Rapier's default, so a kinematic solid moved
/// through a fixed solid, or through a kinematic one, still fires nothing; a
/// dynamic ball moved through the same fixed wall fires, so the scene can.
/// Widened solids would fire contact events for pairs no solver pushes apart.
#[test]
fn p35_kinematic_solids_still_fire_nothing() {
    // Body 0 of `kind0` crosses the solid box of body 1 of `kind1`, by
    // teleport there and back: every record of both legs.
    fn cross(kind0: u8, kind1: u8) -> Records {
        let mut e = weightless_world();
        e.process_commands(&[
            spawn2d(1), setpos(1, 50.0, 0.0), body(1, kind1), collider(1, 1, 10.0, 200.0), events(1, 0x01),
            spawn2d(0), setpos(0, 0.0, 0.0), body(0, kind0), collider(0, 0, 5.0, 0.0), events(0, 0x01),
        ]);
        collect(&mut e, 2);
        e.process_commands(&[teleport(0, 50.0, 0.0, 0.0)]);
        let mut got = records(&collect(&mut e, 2));
        e.process_commands(&[teleport(0, 0.0, 0.0, 0.0)]);
        got.extend(records(&collect(&mut e, 2)));
        got
    }
    let control = cross(0, 1);
    let kinematic_fixed = cross(2, 1);
    let kinematic_kinematic = cross(2, 2);
    println!("P35 dynamic through a fixed solid {control:?}, kinematic through a fixed solid \
        {kinematic_fixed:?}, kinematic through a kinematic solid {kinematic_kinematic:?}");
    assert!(control.contains(&((0, 1), 0, 0, 0)), "premise: a pair the default takes fires here");
    assert_eq!(kinematic_fixed, vec![], "a kinematic solid through a fixed solid fires nothing");
    assert_eq!(kinematic_kinematic, vec![], "a kinematic solid through a kinematic solid fires nothing");
}

/// A live SetColliderSensor(true) on a kinematic body's built collider gives
/// it the sensor types, so it fires against a fixed wall;
/// SetColliderSensor(false) gives back Rapier's default, and the solid fires
/// nothing there again.
#[test]
fn p36_set_collider_sensor_gives_and_takes_back_the_kinematic_pairs() {
    fn there_and_back(e: &mut Engine) -> [Records; 2] {
        e.process_commands(&[teleport(0, 50.0, 0.0, 0.0)]);
        let inside = records(&collect(e, 2));
        e.process_commands(&[teleport(0, 0.0, 0.0, 0.0)]);
        let out = records(&collect(e, 2));
        [inside, out]
    }
    let mut e = weightless_world();
    e.process_commands(&[
        spawn2d(1), setpos(1, 50.0, 0.0), body(1, 1), collider(1, 1, 10.0, 200.0), events(1, 0x01),
        spawn2d(0), setpos(0, 0.0, 0.0), body(0, 2), collider(0, 0, 5.0, 0.0), events(0, 0x01),
    ]);
    collect(&mut e, 2);
    assert!(!col_of(&e, 0).is_sensor(), "premise: a live solid collider");
    e.process_commands(&[sensor(0)]);
    let as_sensor = there_and_back(&mut e);
    e.process_commands(&[not_sensor(0)]);
    let as_solid = there_and_back(&mut e);
    let types = col_of(&e, 0).active_collision_types();
    println!("P36 as a sensor {as_sensor:?}, a solid again {as_solid:?}, types {types:?}");
    assert_eq!(as_sensor, [vec![((0, 1), 0, 1, 0)], vec![((0, 1), 1, 1, 0)]],
        "made a sensor live, the kinematic body fires against the fixed wall");
    assert_eq!(types, rapier2d::prelude::ActiveCollisionTypes::default(),
        "made a solid again: Rapier's default types");
    assert_eq!(as_solid, [vec![], vec![]], "a solid again fires nothing against the wall");
}

/// The restore rebuilds every collider with a builder chain of its own, and a
/// restored sensor keeps the kinematic pairs. The types derive from
/// `is_sensor`, which the snapshot already carries.
#[cfg(feature = "dev-tools")]
#[test]
fn p37_a_restored_sensor_keeps_the_kinematic_pairs() {
    let mut e = weightless_world();
    let mut batch = zone(1, 1);
    batch.extend(character(0));
    e.process_commands(&batch);
    collect(&mut e, 2);
    let snap = e.snapshot_create();
    let mut r = Engine::new();
    assert!(r.snapshot_restore(&snap), "premise: the snapshot restores");
    let world = |e: &Engine| (e.physics.gravity.x, e.physics.gravity.y, e.physics.integration_parameters.length_unit);
    assert_eq!(world(&r), world(&e), "premise: the restore brings the snapshot's world");
    let [before, inside, after] = walk_through(&mut r);
    println!("P37 restored: before {before:?}, inside {inside:?}, after {after:?}");
    assert_eq!(before, vec![], "nothing before the zone");
    assert_eq!(inside, vec![((0, 1), 0, 1, 0)], "a restored sensor fires as the character goes in");
    assert_eq!(after, vec![((0, 1), 1, 1, 0)], "and as it comes out");
}

/// Decision 4 (ii): Rapier fires a contact-force event when the pair's summed
/// contact force is ABOVE the threshold, which Hyperion leaves at 0. A ball
/// pressed on a fixed wall by a persistent force (`add_force` keeps pushing
/// until something resets it) reports one event per fixed step, all of them
/// kept: an update of N ticks reports N. Then the ball falls asleep (2 s
/// below 0.4 × length_unit units/s; the force does not keep it awake), and
/// the pair reports nothing.
#[test]
fn p38_a_pressed_pair_reports_one_contact_force_per_tick_until_it_sleeps() {
    let mut e = weightless_world();
    e.process_commands(&[
        spawn2d(1), setpos(1, 50.0, 0.0), body(1, 1), collider(1, 1, 10.0, 200.0),
        // A ball of radius 5 touching the wall's face at x = 45.
        spawn2d(0), setpos(0, 40.0, 0.0), body(0, 0), collider(0, 0, 5.0, 0.0), events(0, 0x02),
    ]);
    e.update(FIXED_DT);
    // A force needs a live body: sent once the first tick has made it.
    e.process_commands(&[f2(CommandType::ApplyForce, 0, 1000.0, 0.0)]);

    let mut per_frame = Vec::new();
    for _ in 0..30 {
        e.update(FIXED_DT);
        per_frame.push(e.physics.frame_contact_force_events.len());
    }

    let t0 = e.tick_count();
    e.update(10.0 * FIXED_DT);
    let ticks = e.tick_count() - t0;
    let burst: Vec<_> = e.physics.frame_contact_force_events.iter()
        .map(|ev| ((ev.entity_a.min(ev.entity_b), ev.entity_a.max(ev.entity_b)), ev.total_force_magnitude))
        .collect();

    // One-tick frames until the ball sleeps: the events of each.
    let mut until_asleep = Vec::new();
    while !asleep(&e, 0) && until_asleep.len() < 600 {
        e.update(FIXED_DT);
        until_asleep.push(e.physics.frame_contact_force_events.len());
    }
    let slept_at = e.tick_count();
    e.update(10.0 * FIXED_DT);
    let after_sleep = e.physics.frame_contact_force_events.len();
    let n = until_asleep.len();
    println!("P38 per frame {per_frame:?}; a {ticks}-tick update: {burst:?}; then {n} one-tick frames \
        until asleep (tick {slept_at}), {} events in them, the last frame's {:?}; {after_sleep} after",
        until_asleep.iter().sum::<usize>(), until_asleep.last());

    assert!(per_frame.iter().all(|&n| n == 1), "one event per one-tick frame while awake: {per_frame:?}");
    assert!(ticks > 1, "premise: a multi-tick update");
    assert_eq!(burst.len() as u64, ticks, "an update of {ticks} ticks reports {ticks} events: {burst:?}");
    assert!(burst.iter().all(|&(p, f)| p == (0, 1) && f > 0.0), "each names the pair, with a force: {burst:?}");
    assert!(asleep(&e, 0), "the pressed ball falls asleep: the persistent force does not keep it awake");
    let (last, awake) = until_asleep.split_last().unwrap();
    assert!(awake.iter().all(|&n| n == 1), "one per tick while the ball is awake: {until_asleep:?}");
    assert_eq!(*last, 0, "the tick that puts the ball to sleep reports none");
    assert_eq!(after_sleep, 0, "a sleeping pair reports nothing");
}

/// The strict `>`: the same ball touching the same wall with no force between
/// them is in contact (Rapier reports the contact's Started) and, awake,
/// reports no contact force. A threshold below 0, or a `>=`, would report one
/// per tick.
#[test]
fn p39_a_pair_touching_without_pushing_reports_no_contact_force() {
    let mut e = weightless_world();
    e.process_commands(&[
        spawn2d(1), setpos(1, 50.0, 0.0), body(1, 1), collider(1, 1, 10.0, 200.0),
        spawn2d(0), setpos(0, 40.0, 0.0), body(0, 0), collider(0, 0, 5.0, 0.0), events(0, 0x03),
    ]);
    let mut contacts = Vec::new();
    let mut forces = 0;
    for _ in 0..60 {
        e.update(FIXED_DT);
        contacts.extend(records(&e.physics.frame_collision_events));
        forces += e.physics.frame_contact_force_events.len();
    }
    let awake = !asleep(&e, 0);
    println!("P39 touching without a force: collisions {contacts:?}, {forces} contact-force events, awake {awake}");
    assert_eq!(contacts, vec![((0, 1), 0, 0, 0)], "premise: the pair is in contact");
    assert!(awake, "premise: the ball is awake (a sleeping pair reports nothing anyway)");
    assert_eq!(forces, 0, "touching without pushing reports no contact force");
}
```
  La scena di p34 è un personaggio vero: un controller su un corpo cinematico (una palla di raggio 5 all'origine) che `MoveCharacter` porta di 50 dentro la zona, un sensore 10 × 200 a x = 50 (da 45 a 55), e di altri 50 fuori. `move_shape` esclude i sensori (`QueryFilter::default().exclude_sensors()`, `physics.rs:796-799` dopo il Task 2), così il personaggio attraversa la zona, e la premessa di `walk_through` lo controlla (x = 100). La zona su un corpo fisso è la coppia cinematico-fisso, quella su un corpo cinematico la coppia cinematico-cinematico; gli eventi li chiede solo la zona, e basta: Rapier li genera se li ha uno dei due collider. p35 è la guardia sui solidi e muove per teletrasporto, perché il controller si ferma contro un solido: un solido cinematico attraverso un muro fisso, o attraverso un muro cinematico, non dà niente, mentre una palla dinamica sullo stesso percorso dà lo `Started` di contatto (la premessa: la scena sa sparare). p36 accende e spegne dal vivo il sensore sul collider di un corpo cinematico nato solido; spento, i tipi tornano il default di Rapier (letti con `active_collision_types()`) e torna il silenzio. p37, solo con `dev-tools` (`snapshot_create`/`snapshot_restore`), ripristina la scena di p34 in un motore nuovo, con la premessa che il mondo ripristinato sia quello dello snapshot e non il default di `Engine::new()`. p38 fissa il ritmo con una palla dinamica premuta da una forza persistente contro un muro fisso: un evento per ogni frame di un tick, 10 in un update di 10 tick, uno per tick finché la palla dorme, nessuno nel tick che la addormenta e nessuno dopo. La forza parte dopo il primo update perché un `ApplyForce` nel lotto che crea il corpo si perde (`physics_commands.rs:538-540`: «there is nothing meaningful to stage»). p39 fissa lo stretto `>`: la stessa palla appoggiata allo stesso muro senza forza è in contatto (lo `Started` di contatto è la premessa) e, sveglia, non dà eventi di forza. Il mondo è `weightless_world` per tutti (regola P2); la magnitudine non è fissata, solo positiva (lo Step 5 dice perché). `type Records` c'è per clippy (`type_complexity` sui ritorni di `walk_through` e `there_and_back`).
- [ ] **Step 2: RED.** `cargo test -p hyperion-core --features physics-2d --test verify_physics`: `test result: FAILED. 54 passed; 2 failed`.
  - p34 a `verify_physics.rs:1338:9`: `fixed zone: going in fires a sensor Started`, `left: []`, `right: [((0, 1), 0, 1, 0)]` (stampa `P34 fixed zone: before [], inside [], after []`). Il giro della zona cinematica non parte; che morda anche quello lo mostra la mutazione S7.
  - p36 a `:1400:5`: `made a sensor live, the kinematic body fires against the fixed wall`, `left: [[], []]`, `right: [[((0, 1), 0, 1, 0)], [((0, 1), 1, 1, 0)]]`, e la stampa dà `types ActiveCollisionTypes(DYNAMIC_DYNAMIC | DYNAMIC_KINEMATIC | DYNAMIC_FIXED)`.

  Con `--all-features`: `FAILED. 54 passed; 3 failed`, in più p37 a `:1426:5`: `a restored sensor fires as the character goes in`, `left: []`, `right: [((0, 1), 0, 1, 0)]`. p35, p38 e p39 passano già: p35 è la guardia (i solidi non cambiano), p38 e p39 descrivono Rapier com'è (la decisione 4 (ii) non cambia codice); i loro denti sono le mutazioni dello Step 6.
- [ ] **Step 3: il codice, in `physics.rs`.** Prima di `build_collider_shape` (`:822-823` dopo il Task 2):
```rust
#[cfg(feature = "physics-2d")]
fn build_collider_shape(pending: &PendingCollider) -> Option<rapier2d::prelude::ColliderBuilder> {
```
  diventa:
```rust
/// The rigid-body pairs a collider is tested against, from whether it is a
/// sensor.
///
/// Rapier's default (dynamic-dynamic, dynamic-kinematic, dynamic-fixed) drops
/// the kinematic-fixed and kinematic-kinematic pairs, so a kinematic character
/// walking into a fixed trigger zone fired nothing. A sensor takes those two
/// pairs too. Rapier drops a pair only when BOTH colliders reject it, so the
/// sensor's side is enough, and a sensor pair is an intersection test: no
/// contacts, no forces. Solids keep the default: kinematic-fixed and
/// kinematic-kinematic contacts would fire contact events within the
/// prediction distance for pairs no solver ever pushes apart.
///
/// Applied wherever a collider gets its type: `build_collider_shape`, the live
/// `SetColliderSensor` and the snapshot restore. The types derive from
/// `is_sensor`, which the snapshot already carries.
#[cfg(feature = "physics-2d")]
pub(crate) fn collision_types_for(is_sensor: bool) -> rapier2d::prelude::ActiveCollisionTypes {
    use rapier2d::prelude::ActiveCollisionTypes;
    if is_sensor {
        ActiveCollisionTypes::default()
            | ActiveCollisionTypes::KINEMATIC_FIXED
            | ActiveCollisionTypes::KINEMATIC_KINEMATIC
    } else {
        ActiveCollisionTypes::default()
    }
}

#[cfg(feature = "physics-2d")]
fn build_collider_shape(pending: &PendingCollider) -> Option<rapier2d::prelude::ColliderBuilder> {
```
  Nella costruzione (`:865-867`):
```rust
        .friction(pending.friction)
        .sensor(pending.is_sensor)
        .collision_groups(InteractionGroups::new(
```
  diventa:
```rust
        .friction(pending.friction)
        .sensor(pending.is_sensor)
        .active_collision_types(collision_types_for(pending.is_sensor))
        .collision_groups(InteractionGroups::new(
```
  Nella catena del restore, in `restore_physics` (`:1343-1345`; il modulo `snapshot` comincia con `use super::*;`, `:996`, quindi l'aiutante è già in vista):
```rust
            let collider = builder
                .sensor(is_sensor != 0)
                .density(density)
```
  diventa:
```rust
            let collider = builder
                .sensor(is_sensor != 0)
                .active_collision_types(collision_types_for(is_sensor != 0))
                .density(density)
```
  E il ritmo, sulla struct dell'evento (`:206-209`):
```rust
    /// Contact force event translated to external entity IDs.
    #[repr(C)]
    #[derive(Debug, Clone, Copy, PartialEq)]
    pub struct HyperionContactForceEvent {
```
  diventa:
```rust
    /// Contact force event translated to external entity IDs.
    ///
    /// Rapier reports a pair when its summed contact force is ABOVE the
    /// threshold of its colliders with `CONTACT_FORCE_EVENTS`, and Hyperion
    /// leaves that threshold at Rapier's 0: a pair in contact that pushes (a
    /// ball pressed on a wall) reports once per fixed step, every step kept,
    /// so an update of N ticks gives N events, for as long as its dynamic
    /// bodies are awake. A pair touching without pushing reports nothing, and
    /// so does a sleeping one (2 s below 0.4 × length_unit units/s; a
    /// persistent force does not keep a body awake). Callers filter by
    /// magnitude.
    #[repr(C)]
    #[derive(Debug, Clone, Copy, PartialEq)]
    pub struct HyperionContactForceEvent {
```
- [ ] **Step 4: il codice, in `physics_commands.rs`.** L'import (`:8`, sotto `#[cfg(feature = "physics-2d")]`):
```rust
use crate::physics::{HyperionPhysicsWorld, PhysicsBodyHandle};
```
  diventa:
```rust
use crate::physics::{collision_types_for, HyperionPhysicsWorld, PhysicsBodyHandle};
```
  e il braccio dal vivo di `apply_collider_override` (`:427`):
```rust
            CommandType::SetColliderSensor => collider.set_sensor(cmd.payload[0] != 0),
```
  diventa:
```rust
            CommandType::SetColliderSensor => {
                // The types follow the sensor flag both ways: a solid again
                // gets Rapier's default back (`collision_types_for`).
                let is_sensor = cmd.payload[0] != 0;
                collider.set_sensor(is_sensor);
                collider.set_active_collision_types(collision_types_for(is_sensor));
            }
```
  L'ordine delle due chiamate non conta: la coppia si ricalcola al passo dopo perché `set_sensor` ha alzato `TYPE` (`compute_intersections` salta solo le coppie senza cambiamenti, `narrow_phase.rs:729-730`), e un `SetColliderSensor` che non cambia il tipo rimette i tipi che il collider ha già.
- [ ] **Step 5: GREEN e matrice.** `cargo test -p hyperion-core --features physics-2d --test verify_physics -- --nocapture`: `test result: ok. 56 passed; 0 failed`; con `--all-features`: `ok. 57 passed; 0 failed`, con
```
P34 fixed zone: before [], inside [((0, 1), 0, 1, 0)], after [((0, 1), 1, 1, 0)]
P34 kinematic zone: before [], inside [((0, 1), 0, 1, 0)], after [((0, 1), 1, 1, 0)]
P35 dynamic through a fixed solid [((0, 1), 0, 0, 0), ((0, 1), 1, 0, 0)], kinematic through a fixed solid [], kinematic through a kinematic solid []
P36 as a sensor [[((0, 1), 0, 1, 0)], [((0, 1), 1, 1, 0)]], a solid again [[], []], types ActiveCollisionTypes(DYNAMIC_DYNAMIC | DYNAMIC_KINEMATIC | DYNAMIC_FIXED)
P37 restored: before [], inside [((0, 1), 0, 1, 0)], after [((0, 1), 1, 1, 0)]
P38 per frame [1, 1, …, 1]; a 10-tick update: [((0, 1), 1250.0001), …]; then 81 one-tick frames until asleep (tick 122), 80 events in them, the last frame's Some(0); 0 after
P39 touching without a force: collisions [((0, 1), 0, 0, 0)], 0 contact-force events, awake true
```
  (la riga di P38 accorciata: `per frame` è 30 volte `1`, l'update di 10 tick 10 volte `((0, 1), 1250.0001)`). La palla dorme al tick 122: la forza vale dal tick 2, e dal 2 al 121 la coppia dà un evento per tick, 120 in tutto (30 + 10 + 80). La magnitudine non è la forza applicata: per una spinta di 1000 il primo tick dà 1000.0 e i seguenti 1250.0001 (si vede nella stampa della mutazione F7, che tiene tutti gli eventi); misurata, F × (n + 1)/n dal secondo tick con n = `num_solver_iterations` (2000 con 1, 1500 con 2, 1125.0001 con 8, le stesse a `length_unit` 1), col meccanismo non letto. Per questo i test chiedono solo una forza positiva, e un check che la confrontasse con la forza applicata sbaglierebbe. La matrice (lib/tutti i binari): 223/268 senza feature, 301/411 con `physics-2d` (406 + 5), 254/304 con `dev-tools`, 347/467 con tutte (461 + 6: p37 c'è solo con `dev-tools`), 0 falliti. `cargo clippy -p hyperion-core --all-features --all-targets -- -D warnings` pulito, e così con `--features physics-2d` (senza `dev-tools` p37 non c'è, e `zone`, `character` e `walk_through` li usa p34); `cargo check -p hyperion-core --target wasm32-unknown-unknown` pulito con e senza `--features physics-2d`. TS non toccato: `npm --prefix ts test` dà 116 file, 2251 passati e 7 saltati come dopo il Task 2, e `npx --prefix ts tsc --noEmit -p ts 2>&1 | grep -v "wasm/hyperion_core"` è vuoto. Poi `scripts/preflight.sh`. Il mondo non pesa: col default del Task 4 al posto di quello di oggi (`Engine::new()` a gravità (0, −9,81) e `length_unit` 1, provato in un clone) i sei test restano verdi, perché partono tutti da `weightless_world` e p37 ripristina il mondo dello snapshot.
- [ ] **Step 6: la prova che i test mordono** (una mutazione alla volta sul verde dello Step 5, poi il verde; `cargo test -p hyperion-core --all-features --test verify_physics`, perché p37 vuole `dev-tools`):

  | Mutazione | Cade |
  |---|---|
  | S1: `collision_types_for` dà il default anche ai sensori (la correzione tolta) | p34 (`fixed zone: going in fires a sensor Started`, `left: []`), p36 (`made a sensor live, the kinematic body fires against the fixed wall`, `left: [[], []]`) e p37 (`a restored sensor fires as the character goes in`, `left: []`) |
  | S2: i tipi alla sola costruzione, tolti dal braccio dal vivo e dal restore | p36 e p37, con gli stessi `left` di S1; p34 passa, perché la zona nasce sensore |
  | S3: i tipi tolti dal braccio dal vivo | solo p36 (`left: [[], []]`) |
  | S4: i tipi tolti dalla catena del restore | solo p37 (`left: []`) |
  | S5: i tipi allargati su ogni collider, solidi compresi | p35 (`a kinematic solid through a fixed solid fires nothing`, `left: [((0, 1), 0, 0, 0), ((0, 1), 1, 0, 0)]`) e p36 (`made a solid again: Rapier's default types`, col `left` dei tipi di default più `KINEMATIC_KINEMATIC` e `KINEMATIC_FIXED`) |
  | S6: il braccio dal vivo dà sempre i tipi del sensore (`collision_types_for(true)`) | solo p36, sui tipi (lo stesso `left` di S5); la stampa mostra il difetto: `a solid again [[((0, 1), 0, 0, 0)], [((0, 1), 1, 0, 0)]]` |
  | S7: ai sensori il solo `KINEMATIC_FIXED` | solo p34, sulla zona cinematica (`kinematic zone: going in fires a sensor Started`, `left: []`) |
  | S8: ai sensori il solo `KINEMATIC_KINEMATIC` | p34 (sulla zona fissa), p36 e p37 |
  | F1: la soglia a −1 alla costruzione (`.contact_force_event_threshold(-1.0)`: con forze ≥ 0 è un `>=` a 0) | solo p39 (`touching without pushing reports no contact force`, `left: 60`, `right: 0`) |
  | F2: Rapier confronta con `>=` (`physics_pipeline.rs:353`, in una copia di `rapier2d-0.34.0` sotto `[patch.crates-io]`) | solo p39, come F1 |
  | F3: la soglia a 1e9, sopra la forza | solo p38 (`one event per one-tick frame while awake: [0, 0, …]`) |
  | F4: gli eventi di forza svuotati a ogni tick, in `step()` | solo p38 (`an update of 10 ticks reports 10 events: [((0, 1), 1250.0001)]`, `left: 1`, `right: 10`) |
  | F5: un evento per coppia per frame | solo p38, come F4 |
  | F6: ogni corpo dinamico svegliato a ogni tick, in testa a `physics_sync_pre` | p38 (`the pressed ball falls asleep: the persistent force does not keep it awake`: sveglia per 600 frame) e la vecchia p18g |
  | F7: gli eventi di forza mai svuotati (tolto il `clear()` di `Engine::update`, `engine.rs:203`) | solo p38 (`one event per one-tick frame while awake: [1, 2, 3, …, 30]`) |

  S2 è la decisione applicata a metà (i tipi solo dove il collider nasce), S5 l'alternativa che la decisione scarta, F2 il confronto `>=`: provato in Rapier, con la sorgente del registro (`~/.cargo/registry/src/index.crates.io-*/rapier2d-0.34.0`) copiata in `vendor/rapier2d` di un clone e `rapier2d = { path = "vendor/rapier2d" }` sotto `[patch.crates-io]` nel `Cargo.toml` della sua radice, e dal lato di Hyperion con F1. Un clone usa e getta vuole un suo `CARGO_TARGET_DIR`: cargo dà ai membri del workspace gli stessi nomi d'artefatto in ogni albero, e un artefatto del clone più recente dei sorgenti dell'altro albero passa per buono anche lì (osservato: un checkout ha fatto girare il mutante F7 di un clone finché i suoi sorgenti non sono stati toccati). Ogni test nuovo fa cadere almeno una mutazione: p34 (S1, S7, S8), p35 (S5), p36 (S1-S3, S5, S6, S8), p37 (S1, S2, S4, S8), p38 (F3-F7), p39 (F1, F2). F6 è la trappola del Task 5: `SetGravity` deve svegliare i corpi solo quando la gravità cambia.
- [ ] **Step 7: commit**
```bash
git add crates/hyperion-core/src/physics.rs crates/hyperion-core/src/physics_commands.rs crates/hyperion-core/tests/verify_physics.rs
git commit -m "feat(8b): i sensori prendono le coppie cinematiche, e un test fissa il ritmo delle forze di contatto"
```

### Task 4: `PhysicsConfig`, default y-up a `unitsPerMeter` 1, validazione, migrazione P2 e note P1

> **Deviazione esplicita dal masterplan (P1):** il default del motore passa a un mondo y-up con `unitsPerMeter = 1.0` e gravità `(0, -9.81)` al posto del `length_unit = 100.0` reso obbligatorio in `hyperion-masterplan.md` §16.6 (riga 825) e nella riga dei rischi (riga 1007); l'assert in debug è sostituito dalla validazione in ogni build. Un mondo in pixel space resta a un'opzione di distanza (`physicsConfig: { unitsPerMeter: 100 }`). Decisione reversibile agendo insieme su `PhysicsConfig::default()` e `resolvePhysicsConfig` (legati dal test testuale U2).

**Files:**
- Modify: `ts/src/types.ts` (aggiunge `PhysicsConfigOptions`, `ResolvedPhysicsConfig`, `HyperionConfig.physicsConfig`, `ResolvedConfig.physicsConfig`, `resolvePhysicsConfig`)
- Modify: `ts/src/types.test.ts` (6 test su default, scala gravità, copia difensiva, validazione `unitsPerMeter`/`gravity` e pin testuale U2 con `PhysicsConfig::default()`)
- Modify: `ts/src/hyperion.test.ts` (aggiorna `defaultConfig()` con `physicsConfig`)
- Modify: `ts/src/prefab/integration.test.ts` (aggiorna `defaultConfig()` con `physicsConfig`)
- Modify: `crates/hyperion-core/src/physics.rs` (`PhysicsConfig`, `PhysicsConfig::default()`, `PhysicsConfig::is_valid()`, `HyperionPhysicsWorld::with_config`, commento `up`, validazione in `restore_physics`, test unitari + `pixel_world()`)
- Modify: `crates/hyperion-core/src/engine.rs` (`physics_base`, `configure_physics`, `physics_base()`, `reset()`, `snapshot_restore()`, `pixel_world()`, aggiornamento `ball_falls_under_gravity` e migrazione `character_controller_grounded_on_floor`)
- Modify: `crates/hyperion-core/src/lib.rs` (`engine_physics_configure(gravity_x, gravity_y, units_per_meter) -> bool`)
- Modify: `crates/hyperion-core/src/physics_commands.rs` (aggiorna commento sulla direzione di default storica della gravità)
- Modify: `crates/hyperion-core/tests/verify_physics.rs` (helper `config`/`world_of`/`pixel_world`/`live`, `weightless_world` via `world_of`, migrazione `p11b`/`p13`/`p16`/`p17`/`p18`/`p19`, aggiunta `p40`–`p44`)
- Modify: `crates/hyperion-core/tests/verify_determinism.rs` (helper `pixel_world`, migrazione `d1`/`d2`/`d3` con premessa `lowest > 540.0` in `d3`)
- Modify: `hyperion-masterplan.md` (nota italiana in §16.6 e nella riga di rischio 1007, inclusa compatibilità di scene/tape/snapshot)
- Modify: `CLAUDE.md` (aggiorna la nota sulla gravità di default nella voce character controller, in inglese)

**Interfaces:**
- Rust `crates/hyperion-core/src/physics.rs`: `pub struct PhysicsConfig { pub units_per_meter: f32, pub gravity: Vector }` con `Default` = `(1.0, (0.0, -9.81))`, `pub fn is_valid(&self) -> bool`, e `HyperionPhysicsWorld::with_config(config: PhysicsConfig) -> Self`.
- Rust `crates/hyperion-core/src/engine.rs`: `Engine::configure_physics(&mut self, config: PhysicsConfig) -> bool` e `Engine::physics_base(&self) -> PhysicsConfig`.
- Rust WASM export `crates/hyperion-core/src/lib.rs`: `engine_physics_configure(gravity_x: f32, gravity_y: f32, units_per_meter: f32) -> bool`.
- TypeScript `ts/src/types.ts`: `PhysicsConfigOptions`, `ResolvedPhysicsConfig`, `HyperionConfig.physicsConfig?: PhysicsConfigOptions`, `ResolvedConfig.physicsConfig: ResolvedPhysicsConfig`, validati da `validateConfig`.

---

- [ ] **Step 1: Scrivere i test RED in TypeScript (`types.test.ts`, `hyperion.test.ts`, `integration.test.ts`)**

Aggiungere in fondo a `ts/src/types.test.ts` la suite `describe('physicsConfig (step 8b, decision 4 (iii-b), U2)', ...)`:

```ts
describe('physicsConfig (step 8b, decision 4 (iii-b), U2)', () => {
  const canvas = {} as HTMLCanvasElement;
  const resolve = (physicsConfig?: HyperionConfig['physicsConfig']) =>
    validateConfig({ canvas, physicsConfig }).physicsConfig;

  it('resolves the y-up unit world by default', () => {
    expect(resolve()).toEqual({ unitsPerMeter: 1, gravity: { x: 0, y: -9.81 } });
    expect(resolve({})).toEqual({ unitsPerMeter: 1, gravity: { x: 0, y: -9.81 } });
  });

  it('scales the default gravity with unitsPerMeter', () => {
    expect(resolve({ unitsPerMeter: 100 })).toEqual({ unitsPerMeter: 100, gravity: { x: 0, y: -981 } });
    expect(resolve({ unitsPerMeter: 2 }).gravity).toEqual({ x: 0, y: -9.81 * 2 });
  });

  it('keeps a gravity given explicitly, as a copy', () => {
    const gravity = { x: 1, y: 2 };
    const resolved = resolve({ unitsPerMeter: 100, gravity });
    expect(resolved).toEqual({ unitsPerMeter: 100, gravity: { x: 1, y: 2 } });
    expect(resolved.gravity).not.toBe(gravity);
    expect(resolve({ gravity: { x: 0, y: 0 } })).toEqual({ unitsPerMeter: 1, gravity: { x: 0, y: 0 } });
  });

  it('throws on a unitsPerMeter that is not a finite number above 0', () => {
    for (const unitsPerMeter of [Number.NaN, Infinity, -Infinity, 0, -1]) {
      expect(() => resolve({ unitsPerMeter }), String(unitsPerMeter))
        .toThrow(`physicsConfig.unitsPerMeter must be a finite number above 0, got ${unitsPerMeter}`);
    }
  });

  it('throws on a gravity that is not finite', () => {
    for (const gravity of [{ x: Number.NaN, y: 0 }, { x: 0, y: Infinity }, { x: 0, y: -Infinity }]) {
      expect(() => resolve({ gravity }), `(${gravity.x}, ${gravity.y})`)
        .toThrow(`physicsConfig.gravity must have a finite x and y, got (${gravity.x}, ${gravity.y})`);
    }
  });

  it('matches PhysicsConfig::default() in physics.rs', () => {
    const rust = readFileSync(new URL('../../crates/hyperion-core/src/physics.rs', import.meta.url), 'utf8');
    const m = /impl Default for PhysicsConfig \{[\s\S]*?Self \{ units_per_meter: (-?[0-9.]+), gravity: Vector::new\((-?[0-9.]+), (-?[0-9.]+)\) \}/
      .exec(rust);
    expect(m, 'the literal of PhysicsConfig::default()').not.toBeNull();
    const [unitsPerMeter, gx, gy] = [Number(m![1]), Number(m![2]), Number(m![3])];
    expect(resolve()).toEqual({ unitsPerMeter, gravity: { x: gx, y: gy } });
    // The default gravity scales with unitsPerMeter from the same per-unit value.
    expect(resolve({ unitsPerMeter: 100 }).gravity)
      .toEqual({ x: (gx / unitsPerMeter) * 100, y: (gy / unitsPerMeter) * 100 });
  });
});
```

Aggiornare `defaultConfig()` in `ts/src/hyperion.test.ts` (dopo `streamingBudgetBytesPerFrame`) e `ts/src/prefab/integration.test.ts` (dopo `streamingBudgetBytesPerFrame`):

```ts
    physicsConfig: { unitsPerMeter: 1, gravity: { x: 0, y: -9.81 } },
```

Verificare il RED prima di toccare `ts/src/types.ts`:

```sh
npx --prefix ts vitest run --root ts src/types.test.ts
./ts/node_modules/.bin/tsc --noEmit -p ts
```

Atteso: tutti e 6 i nuovi test di `types.test.ts` falliscono (`validateConfig(...).physicsConfig` è `undefined` e `PhysicsConfig::default()` non esiste ancora in `physics.rs`), e `tsc` segnala che `physicsConfig` non esiste su `HyperionConfig` / `ResolvedConfig`.

---

- [ ] **Step 2: Implementare `PhysicsConfigOptions`, `ResolvedConfig.physicsConfig` e `resolvePhysicsConfig` in `ts/src/types.ts`**

In `ts/src/types.ts`:

```ts
  /** Max bytes fetched per frame for texture streaming. Default: 256KB. */
  streamingBudgetBytesPerFrame?: number;
  /**
   * The physics world's scale and gravity. Default: y-up at one world unit
   * per meter, gravity (0, -9.81). `validateConfig` fills the defaults and
   * validates it, in every build.
   */
  physicsConfig?: PhysicsConfigOptions;
}

/** The physics world's scale and gravity, both optional (`physicsConfig`). */
export interface PhysicsConfigOptions {
  /**
   * World units per meter: Rapier's `length_unit`, which scales its
   * tolerances and its sleep threshold. Default 1, the unit world of the
   * default camera (20 units tall); a pixel world passes 100. A finite number
   * above 0.
   */
  unitsPerMeter?: number;
  /**
   * Gravity in world units per second squared. Default (0, -9.81 ×
   * unitsPerMeter): y-up, standard gravity at the world's scale. Finite.
   */
  gravity?: { x: number; y: number };
}

/** `physicsConfig` with its defaults filled in. */
export interface ResolvedPhysicsConfig {
  unitsPerMeter: number;
  gravity: { x: number; y: number };
}

/** Resolved config with all defaults applied. */
export interface ResolvedConfig {
  maxEntities: number;
  commandBufferSize: number;
  mode: ExecutionMode;
  preferredMode?: 'auto' | 'A' | 'B' | 'C';
  fixedDt: number;
  maxSubsteps: number;
  renderScale: number;
  scatterThreshold: number;
  textureStreaming: boolean;
  streamingBudgetBytesPerFrame: number;
  physicsConfig: ResolvedPhysicsConfig;
}
```

E in `validateConfig`:

```ts
  return {
    // ... campi esistenti ...
    streamingBudgetBytesPerFrame: config.streamingBudgetBytesPerFrame ?? 256 * 1024,
    physicsConfig: resolvePhysicsConfig(config.physicsConfig),
  };
}

/**
 * `physicsConfig` with its defaults: one world unit per meter and a gravity
 * of (0, -9.81 × unitsPerMeter), the defaults of `PhysicsConfig::default()` in
 * `physics.rs` (`types.test.ts` reads them there). Throws on a unitsPerMeter
 * that is not a finite number above 0 and on a non-finite gravity, the rule
 * of `PhysicsConfig::is_valid`. The gravity is copied.
 */
function resolvePhysicsConfig(options: PhysicsConfigOptions = {}): ResolvedPhysicsConfig {
  const unitsPerMeter = options.unitsPerMeter ?? 1;
  if (!Number.isFinite(unitsPerMeter) || unitsPerMeter <= 0) {
    throw new Error(`physicsConfig.unitsPerMeter must be a finite number above 0, got ${String(unitsPerMeter)}`);
  }
  const gravity = options.gravity ?? { x: 0, y: -9.81 * unitsPerMeter };
  if (!Number.isFinite(gravity.x) || !Number.isFinite(gravity.y)) {
    throw new Error(`physicsConfig.gravity must have a finite x and y, got (${String(gravity.x)}, ${String(gravity.y)})`);
  }
  return { unitsPerMeter, gravity: { x: gravity.x, y: gravity.y } };
}
```

Verificare `tsc --noEmit -p ts`: passa; dei 6 test in `types.test.ts` restano rossi solo il test finale `matches PhysicsConfig::default() in physics.rs` finché `physics.rs` non viene aggiornato nello Step 5.

---

- [ ] **Step 3: Aggiungere le note P1 nella documentazione (`hyperion-masterplan.md` e `CLAUDE.md`)**

1. In `hyperion-masterplan.md` §16.6 (subito dopo la riga 825), aggiungere in italiano:

```markdown
> **Nota (deviazione esplicita — passo 8b):** Il default del motore è `unitsPerMeter = 1.0` (`length_unit = 1.0`) con gravità `(0, -9.81)` (asse Y verso l'alto), calibrato per il mondo in unità della camera di default (alta 20 unità). Per un mondo in pixel space si passa esplicitamente `physicsConfig: { unitsPerMeter: 100 }` (che imposta `length_unit = 100` e gravità `(0, -981)`). L'assert in debug è sostituito dalla validazione in ogni build: una gravità non finita o un `unitsPerMeter` non finito o `<= 0` vengono rifiutati in Rust (`configure_physics`, `SetGravity`, snapshot restore) e lanciano in TypeScript (`validateConfig`). **Compatibilità:** le scene e i command tape che dipendono dal mondo fisico di default si comportano diversamente dal passo 8b in poi (i corpi cadono verso il basso e su scala unitaria); gli snapshot salvano e ripristinano la propria gravità e il proprio `length_unit`. Riferimento: `docs/plans/2026-09-27-open-items-round-plan.md` §2, passo 8b.
```

2. In `hyperion-masterplan.md` riga 1007 (tabella dei rischi), aggiornare la cella della mitigazione mantenendo la nota storica e aggiungendo in italiano:

```markdown
| `length_unit` non configurato per pixel space | Alta (se dimenticato) | Alto | Override a 100.0 nel costruttore (Rapier default è 1.0), assert in debug, documenta prominentemente *(Deviazione passo 8b: il default del motore è `unitsPerMeter = 1.0` con gravità `(0, -9.81)` per il mondo unitario della camera di default, con validazione in ogni build al posto dell'assert in debug; un mondo in pixel space passa `physicsConfig: { unitsPerMeter: 100 }`; v. `docs/plans/2026-09-27-open-items-round-plan.md` §2, passo 8b.)* |
```

3. In `CLAUDE.md` (voce `Character controller up follows gravity`, in inglese per regola di `AGENTS.md`):

```markdown
- **Character controller `up` follows gravity** — derived as `-normalize(gravity)`, falling back to +Y for zero gravity. Override per entity with `SetCharacterUp` (52). The engine's default physics world is y-up (`unitsPerMeter = 1.0`, gravity `(0, -9.81)` — an explicit deviation from masterplan §16.6); pass `physicsConfig: { unitsPerMeter: 100 }` for a pixel world (`length_unit = 100`, gravity `(0, -981)`). Scenes and command tapes relying on the default physics world behave differently from step 8b on (bodies fall down at unit scale), while snapshots carry and restore their own gravity and `length_unit`.
```

---

- [ ] **Step 4: Scrivere i test RED in Rust (`physics.rs` e `verify_physics.rs` `p40`–`p44`)**

1. In `crates/hyperion-core/src/physics.rs` (`mod tests`), aggiungere:

```rust
    /// Step 8b (decision 4 (iii-b), P1): the default world is y-up at one
    /// world unit per meter, under standard gravity.
    #[test]
    fn physics_config_default_is_a_y_up_unit_world() {
        let cfg = PhysicsConfig::default();
        assert_eq!(cfg.units_per_meter, 1.0, "one world unit per meter");
        assert_eq!((cfg.gravity.x, cfg.gravity.y), (0.0, -9.81), "y-up: gravity pulls toward -y");
        assert!(cfg.is_valid());
    }

    /// A world is valid with a finite gravity (zero included) and a
    /// units_per_meter that is a finite number above 0.
    #[test]
    fn physics_config_validity() {
        use rapier2d::prelude::Vector;
        let ok = PhysicsConfig { units_per_meter: 100.0, gravity: Vector::new(0.0, 980.0) };
        assert!(ok.is_valid());
        assert!(PhysicsConfig { gravity: Vector::new(0.0, 0.0), ..ok }.is_valid(), "zero gravity is a world");
        for (name, bad) in [
            ("NaN gravity x", PhysicsConfig { gravity: Vector::new(f32::NAN, 0.0), ..ok }),
            ("infinite gravity y", PhysicsConfig { gravity: Vector::new(0.0, f32::INFINITY), ..ok }),
            ("NaN units_per_meter", PhysicsConfig { units_per_meter: f32::NAN, ..ok }),
            ("infinite units_per_meter", PhysicsConfig { units_per_meter: f32::INFINITY, ..ok }),
            ("units_per_meter 0", PhysicsConfig { units_per_meter: 0.0, ..ok }),
            ("units_per_meter -0", PhysicsConfig { units_per_meter: -0.0, ..ok }),
            ("units_per_meter -1", PhysicsConfig { units_per_meter: -1.0, ..ok }),
        ] {
            assert!(!bad.is_valid(), "{name} is not a world");
        }
    }

    /// with_config builds the world it is given; new() is with_config of the default.
    #[test]
    fn physics_world_with_config() {
        use rapier2d::prelude::Vector;
        let pw = HyperionPhysicsWorld::with_config(PhysicsConfig {
            units_per_meter: 100.0,
            gravity: Vector::new(3.0, 980.0),
        });
        assert_eq!((pw.gravity.x, pw.gravity.y, pw.integration_parameters.length_unit), (3.0, 980.0, 100.0));
        let (new, default) = (HyperionPhysicsWorld::new(), HyperionPhysicsWorld::with_config(PhysicsConfig::default()));
        assert_eq!(
            (new.gravity, new.integration_parameters.length_unit),
            (default.gravity, default.integration_parameters.length_unit),
            "new() is with_config(PhysicsConfig::default())"
        );
    }
```

2. In `crates/hyperion-core/tests/verify_physics.rs`, importare `PhysicsConfig` da `hyperion_core::physics` e aggiungere gli helper + `p40`–`p44`:

```rust
fn config(gx: f32, gy: f32, units_per_meter: f32) -> PhysicsConfig {
    PhysicsConfig { units_per_meter, gravity: rapier2d::math::Vector::new(gx, gy) }
}
/// A world named by its gravity and scale (rule P2), set through
/// `configure_physics`: it is also the engine's base.
fn world_of(gx: f32, gy: f32, units_per_meter: f32) -> Engine {
    let mut e = Engine::new();
    assert!(e.configure_physics(config(gx, gy, units_per_meter)), "premise: a valid world");
    e
}
/// The world the older tests above were written for, the engine's default
/// until step 8b: gravity (0, +980), down in a y-down pixel space, at
/// length_unit 100.
fn pixel_world() -> Engine {
    world_of(0.0, 980.0, 100.0)
}
/// The live world's gravity and length unit.
fn live(e: &Engine) -> (f32, f32, f32) {
    (e.physics.gravity.x, e.physics.gravity.y, e.physics.integration_parameters.length_unit)
}

#[test]
fn p40_configure_physics_refuses_an_invalid_world_and_changes_nothing() {
    let e = Engine::new();
    assert_eq!(e.physics_base(), PhysicsConfig::default(), "the engine starts on the default base");
    assert_eq!(live(&e), (0.0, -9.81, 1.0), "the default world is y-up at one unit per meter");
    let invalid = [
        ("NaN gravity x", config(f32::NAN, -9.81, 1.0)),
        ("infinite gravity y", config(0.0, f32::INFINITY, 1.0)),
        ("NaN units_per_meter", config(0.0, -9.81, f32::NAN)),
        ("infinite units_per_meter", config(0.0, -9.81, f32::INFINITY)),
        ("units_per_meter 0", config(0.0, -9.81, 0.0)),
        ("units_per_meter -1", config(0.0, -9.81, -1.0)),
    ];
    for (start, mut e) in [("the default world", Engine::new()), ("a configured world", world_of(1.0, -20.0, 2.0))] {
        let (base, world) = (e.physics_base(), live(&e));
        for (name, cfg) in invalid {
            assert!(!e.configure_physics(cfg), "{start}: {name} is refused");
            assert_eq!(e.physics_base(), base, "{start}: {name} leaves the base");
            assert_eq!(live(&e), world, "{start}: {name} leaves the live world");
        }
    }
}

#[test]
fn p41_configure_physics_applies_a_valid_world_and_keeps_it_as_the_base() {
    let mut e = Engine::new();
    for cfg in [config(1.0, -20.0, 2.0), config(0.0, 0.0, 100.0)] {
        assert!(e.configure_physics(cfg), "{cfg:?} is a world");
        assert_eq!(e.physics_base(), cfg, "{cfg:?} is the base");
        assert_eq!(live(&e), (cfg.gravity.x, cfg.gravity.y, cfg.units_per_meter), "{cfg:?} is the live world");
    }
}

#[cfg(feature = "dev-tools")]
#[test]
fn p42_reset_rebuilds_the_configured_world() {
    let mut e = world_of(1.0, -20.0, 2.0);
    e.process_commands(&[spawn2d(0), body(0, 0), collider(0, 0, 1.0, 0.0)]);
    e.update(FIXED_DT);
    assert_eq!(e.physics.body_count(), 1, "premise: a body to clear");
    e.reset();
    assert_eq!(e.physics.body_count(), 0, "reset clears the bodies");
    assert_eq!(live(&e), (1.0, -20.0, 2.0), "reset rebuilds the configured world");
    assert_eq!(e.physics_base(), config(1.0, -20.0, 2.0), "and keeps the base");
}

#[cfg(feature = "dev-tools")]
#[test]
fn p43_a_restore_takes_the_snapshots_world_over_the_base() {
    let mut src = world_of(1.0, -20.0, 2.0);
    src.process_commands(&[spawn2d(0), body(0, 0), collider(0, 0, 1.0, 0.0)]);
    src.update(FIXED_DT);
    let snapshot = src.snapshot_create();

    let mut e = world_of(0.0, -5.0, 3.0);
    assert!(e.snapshot_restore(&snapshot));
    assert_eq!(e.physics.body_count(), 1, "premise: the snapshot's body is back");
    assert_eq!(live(&e), (1.0, -20.0, 2.0), "the snapshot's world wins over the base");
    assert_eq!(e.physics_base(), config(0.0, -5.0, 3.0), "the base stays the restoring engine's");
    e.reset();
    assert_eq!(live(&e), (0.0, -5.0, 3.0), "a reset after the restore returns to the base");

    // HSNP v3 without a physics section: the header, an empty entity map, physics_present 0.
    let mut bare = Vec::new();
    bare.extend_from_slice(b"HSNP");
    bare.extend_from_slice(&hyperion_core::engine::SNAPSHOT_VERSION.to_le_bytes());
    bare.extend_from_slice(&0u64.to_le_bytes()); // tick
    bare.extend_from_slice(&0u32.to_le_bytes()); // entity_count
    bare.extend_from_slice(&0u32.to_le_bytes()); // map_len
    bare.push(0); // physics_present
    let mut e = world_of(0.0, -5.0, 3.0);
    e.process_commands(&[spawn2d(0), body(0, 0), collider(0, 0, 1.0, 0.0)]);
    e.update(FIXED_DT);
    assert!(e.snapshot_restore(&bare), "premise: a snapshot without physics restores");
    assert_eq!(e.physics.body_count(), 0, "the restored world is empty");
    assert_eq!(live(&e), (0.0, -5.0, 3.0), "and it is the base");
}

#[cfg(feature = "dev-tools")]
#[test]
fn p44_a_snapshot_with_an_invalid_world_fails_to_restore() {
    let snapshot = world_of(0.0, -20.0, 2.0).snapshot_create();
    // The physics section opens with the world: gravity x, gravity y, length unit.
    let world: Vec<u8> = [0.0f32, -20.0, 2.0].iter().flat_map(|v| v.to_le_bytes()).collect();
    let at: Vec<usize> = (0..=snapshot.len() - 12).filter(|&i| snapshot[i..i + 12] == world[..]).collect();
    assert_eq!(at.len(), 1, "premise: the snapshot holds its world once");
    for (name, bad) in [
        ("NaN gravity x", [f32::NAN, -20.0, 2.0]),
        ("infinite gravity y", [0.0, f32::INFINITY, 2.0]),
        ("NaN length unit", [0.0, -20.0, f32::NAN]),
        ("infinite length unit", [0.0, -20.0, f32::INFINITY]),
        ("length unit 0", [0.0, -20.0, 0.0]),
        ("length unit -2", [0.0, -20.0, -2.0]),
    ] {
        let mut data = snapshot.clone();
        for (k, v) in bad.iter().enumerate() {
            data[at[0] + 4 * k..at[0] + 4 * k + 4].copy_from_slice(&v.to_le_bytes());
        }
        let mut e = world_of(0.0, -5.0, 3.0);
        e.process_commands(&[spawn2d(7)]);
        assert!(!e.snapshot_restore(&data), "{name}: the restore fails");
        assert_eq!(live(&e), (0.0, -5.0, 3.0), "{name}: the world is untouched");
        assert!(e.entity_map.get(7).is_some(), "{name}: the entities are untouched");
    }
    let mut e = world_of(0.0, -5.0, 3.0);
    assert!(e.snapshot_restore(&snapshot), "premise: the snapshot as written restores");
    assert_eq!(live(&e), (0.0, -20.0, 2.0), "premise: with its world");
}
```

Eseguire il RED con `cargo test -p hyperion-core --all-features --no-fail-fast`:

```
error[E0422]: cannot find struct, variant or union type `PhysicsConfig` in module `crate::physics`
...
error[E0599]: no method named `configure_physics` found for struct `engine::Engine` in the current scope
...
error[E0599]: no associated function or constant named `with_config` found for struct `world::HyperionPhysicsWorld` in the current scope
...
error[E0599]: no method named `physics_base` found for struct `Engine` in the current scope
error: could not compile `hyperion-core` (test "verify_physics") due to 10 previous errors
```

---

- [ ] **Step 5: Implementare `PhysicsConfig`, `with_config`, `Engine::configure_physics` / `physics_base`, `engine_physics_configure` e validazione in `restore_physics`**

1. In `crates/hyperion-core/src/physics.rs` (`mod world`), definire `PhysicsConfig`, `Default`, `is_valid()` e aggiornare `HyperionPhysicsWorld::new` / `with_config`:

```rust
    /// The physics world's scale and gravity (step 8b, decision 4 (iii)).
    ///
    /// `Engine::configure_physics` validates one, applies it and keeps it as
    /// the engine's base: `reset` rebuilds the world from the base, and so
    /// does `snapshot_restore`, before the snapshot's own gravity and length
    /// unit replace it.
    #[derive(Clone, Copy, Debug, PartialEq)]
    pub struct PhysicsConfig {
        /// World units per meter: Rapier's `length_unit`. Rapier scales its
        /// tolerances with it (a prediction distance of 0.002 × it) and its
        /// sleep threshold (0.4 × it units/s, held for 2 s).
        pub units_per_meter: f32,
        /// Gravity, in world units per second squared.
        pub gravity: Vector,
    }

    impl Default for PhysicsConfig {
        /// y-up at one world unit per meter, under standard gravity: the unit
        /// world of the default camera, 20 units tall. A pixel world passes
        /// `units_per_meter` 100 and gravity (0, -981). `validateConfig`
        /// (`ts/src/types.ts`) resolves the same defaults, and `types.test.ts`
        /// reads this literal to pin them.
        fn default() -> Self {
            Self { units_per_meter: 1.0, gravity: Vector::new(0.0, -9.81) }
        }
    }

    impl PhysicsConfig {
        /// A finite gravity, and a `units_per_meter` that is a finite number
        /// above 0: what `Engine::configure_physics` accepts, and what the
        /// snapshot restore accepts from a snapshot.
        pub fn is_valid(&self) -> bool {
            self.gravity.is_finite() && self.units_per_meter.is_finite() && self.units_per_meter > 0.0
        }
    }
```

In `HyperionPhysicsWorld`:

```rust
        /// Create a physics world with the default config
        /// (`PhysicsConfig::default()`): y-up, one world unit per meter,
        /// gravity (0, -9.81).
        pub fn new() -> Self {
            Self::with_config(PhysicsConfig::default())
        }

        /// Create a physics world with `config`'s gravity and length unit.
        /// `config` must be valid (`PhysicsConfig::is_valid`): the engine
        /// builds worlds only from its validated base.
        pub fn with_config(config: PhysicsConfig) -> Self {
            let (collision_send, collision_recv) = std::sync::mpsc::channel();
            let (force_send, force_recv) = std::sync::mpsc::channel();

            Self {
                gravity: config.gravity,
                integration_parameters: IntegrationParameters {
                    length_unit: config.units_per_meter,
                    ..Default::default()
                },
                physics_pipeline: PhysicsPipeline::new(),
                // ... invariato ...
```

In `crates/hyperion-core/src/physics.rs` (`snapshot::restore_physics`):

```rust
        // ── World config ──
        let gx = read!(f32);
        let gy = read!(f32);
        let length_unit = read!(f32);
        let config = PhysicsConfig { units_per_meter: length_unit, gravity: Vector::new(gx, gy) };
        if !config.is_valid() {
            return false;
        }
        physics.gravity = config.gravity;
        physics.integration_parameters.length_unit = config.units_per_meter;
```

Aggiornare i commenti sulla gravità storica `(0, +980)` in `physics.rs` (`default_character_up`) e `physics_commands.rs`.

2. In `crates/hyperion-core/src/engine.rs`:

- Campo `physics_base: crate::physics::PhysicsConfig` inizializzato in `Engine::new()` a `crate::physics::PhysicsConfig::default()`;
- Metodi pubblici sotto `#[cfg(feature = "physics-2d")]`:

```rust
// ── Physics world config (step 8b) ───────────────────────────────
#[cfg(feature = "physics-2d")]
impl Engine {
    /// Validate `config`, apply it to the live world and keep it as the
    /// engine's base, which `reset` and `snapshot_restore` rebuild from.
    /// Returns `false`, and changes nothing, on a config that is not valid
    /// (`PhysicsConfig::is_valid`: a non-finite gravity, a `units_per_meter`
    /// that is not a finite number above 0). Bodies keep their state: only
    /// the gravity and Rapier's length unit change.
    pub fn configure_physics(&mut self, config: crate::physics::PhysicsConfig) -> bool {
        if !config.is_valid() {
            return false;
        }
        self.physics_base = config;
        self.physics.gravity = config.gravity;
        self.physics.integration_parameters.length_unit = config.units_per_meter;
        true
    }

    /// The physics world's base: the last config `configure_physics`
    /// accepted, `PhysicsConfig::default()` before any.
    pub fn physics_base(&self) -> crate::physics::PhysicsConfig {
        self.physics_base
    }
}
```

- In `Engine::reset()` e `Engine::snapshot_restore()`: usare `crate::physics::HyperionPhysicsWorld::with_config(self.physics_base)` al posto di `HyperionPhysicsWorld::new()`.

3. In `crates/hyperion-core/src/lib.rs`:

```rust
/// Configure the physics world's gravity and scale (`Engine::configure_physics`):
/// validated, applied, and kept as the base that a reset or a snapshot restore
/// rebuilds from. Returns false, and changes nothing, on a non-finite gravity,
/// on a `units_per_meter` that is not a finite number above 0, and before
/// `engine_init()`.
#[cfg(feature = "physics-2d")]
#[wasm_bindgen]
pub fn engine_physics_configure(gravity_x: f32, gravity_y: f32, units_per_meter: f32) -> bool {
    // SAFETY: wasm32 is single-threaded; no concurrent access.
    unsafe {
        if let Some(ref mut engine) = *addr_of_mut!(ENGINE) {
            engine.configure_physics(physics::PhysicsConfig {
                units_per_meter,
                gravity: rapier2d::math::Vector::new(gravity_x, gravity_y),
            })
        } else {
            false
        }
    }
}
```

---

- [ ] **Step 6: Misura e migrazione P2 + audit di regime**

Eseguire il flip del default e misurare tutti i test che falliscono:

```sh
cargo test -p hyperion-core --all-features --no-fail-fast
```

Misura al solo flip (`t4-flip-alone-all.txt`): **13 failure**:
- 7 in `--lib`: `engine::tests::ball_falls_under_gravity`, `engine::tests::character_controller_grounded_on_floor`, `physics::tests::physics_sync_post_writes_back_transform2d`, `physics::tests::physics_world_default_gravity`, `physics::tests::physics_world_default_length_unit`, `physics::tests::physics_world_default_trait`, `physics::tests::physics_world_step_moves_dynamic_body`;
- 1 in `verify_determinism`: `d2_ccd_prevents_tunneling_and_the_control_still_tunnels`;
- 5 in `verify_physics`: `p11b_teleport_body_clears_velocity`, `p13_character_up_follows_gravity`, `p16_child_of_a_physics_body_follows_it_on_the_gpu`, `p17_a_parented_physics_body_is_drawn_on_its_collider`, `p18_rotation_angle_rotates_a_3d_body_and_keeps_its_momentum`.

Applicare la regola P2 e l'audit di regime:
1. **Riscrivere i test del default** (`physics.rs` + `engine.rs`):
   - `physics_world_default_gravity` -> `(0.0, -9.81)`;
   - `physics_world_default_length_unit` -> `1.0`;
   - `physics_world_default_trait` -> `(0.0, -9.81)`;
   - `physics_world_step_moves_dynamic_body` -> `(-0.2..-0.1).contains(&body.translation().y)`;
   - `engine::tests::ball_falls_under_gravity` -> `(-0.2..-0.1).contains(&t.y)`.
2. **Spostare in `pixel_world()` i test scritti per il regime pixel `(0, +980), 100.0`:**
   - `physics.rs`: `fn pixel_world() -> HyperionPhysicsWorld` usato in `physics_sync_post_writes_back_transform2d`;
   - `engine.rs`: `fn pixel_world() -> Engine` usato in `character_controller_grounded_on_floor`;
   - `verify_physics.rs`: `p11b`, `p13` (con commento esplicito), `p16`, `p17`, `p18`, e `weightless_world()` tramite `world_of(0.0, 0.0, 100.0)`;
   - `verify_determinism.rs`: `fn pixel_world() -> Engine` usato in `d2`.
3. **Audit di regime sui test che passavano anche col nuovo default:**
   - `verify_determinism.rs`: `d1_identical_runs_produce_identical_state` e `d3_deep_contacts_resolve_at_large_coordinates` spostati in `pixel_world()` perché nel mondo y-up la pila cade via dalla piattaforma (`origin_x` / contatti profondi non più esercitati); in `d3` aggiunta la premessa `assert!(lowest > 540.0, ...)`;
   - `verify_physics.rs`: `p19_a_position_after_a_teleport_wins_and_keeps_the_zeroed_velocity` spostato in `pixel_world()` con premessa rafforzata `assert!(body_state(&e, 0).3 > 20.0, ...)` (col vecchio bound `> 1.0` il valore assoluto o una configurazione sbagliata potevano falsare la premessa).

---

- [ ] **Step 7: Verifica GREEN completa e mutazione M1–M7**

Compilare entrambe le WASM (con Node 24 su `PATH` o via `fnm exec --using=24`):

```sh
npm --prefix ts run build:wasm
npm --prefix ts run build:wasm:physics
```

Eseguire tutta la matrice Rust, clippy, `wasm32` check, `tsc` e `vitest --no-cache`:

```sh
cargo test -p hyperion-core --lib                                   # 223 passed
cargo test -p hyperion-core --lib --features physics-2d             # 304 passed
cargo test -p hyperion-core --lib --features dev-tools              # 254 passed
cargo test -p hyperion-core --lib --all-features                    # 350 passed
cargo test -p hyperion-core --tests --no-fail-fast                  # 223+9+0+19+8+0+1+8+0 = 268 passed
cargo test -p hyperion-core --tests --features physics-2d --no-fail-fast  # 304+9+0+19+8+58+10+8+0 = 416 passed
cargo test -p hyperion-core --tests --features dev-tools --no-fail-fast   # 254+9+0+19+8+0+1+8+5 = 304 passed
cargo test -p hyperion-core --tests --all-features --no-fail-fast   # 350+9+4+19+8+62+10+8+5 = 475 passed
cargo clippy -p hyperion-core --all-features --all-targets -- -D warnings
cargo check -p hyperion-core --target wasm32-unknown-unknown
cargo check -p hyperion-core --target wasm32-unknown-unknown --features physics-2d
cargo check -p hyperion-core --target wasm32-unknown-unknown --all-features
./ts/node_modules/.bin/tsc --noEmit -p ts
npx --prefix ts vitest run --root ts --no-cache                    # 116 file, 2257 passed | 7 skipped
```

Eseguire la mutazione controllata M1–M7 (`evidence/t4-mutants.sh` -> `7/7 killed`):

| ID | Mutazione iniettata | Comando di verifica | Test che uccidono il mutante |
|---|---|---|---|
| **M1** | `PhysicsConfig::default()` con gravità `(0.0, 9.81)` | `cargo test -p hyperion-core --features physics-2d` | `ball_falls_under_gravity`, `physics_config_default_is_a_y_up_unit_world`, `physics_world_default_gravity`, `physics_world_default_trait`, `physics_world_step_moves_dynamic_body` (+ pin U2 in `types.test.ts`) |
| **M2** | `PhysicsConfig::is_valid()` con `units_per_meter >= 0.0` | `cargo test -p hyperion-core --features physics-2d` | `physics_config_validity` |
| **M3** | `Engine::reset()` con `HyperionPhysicsWorld::new()` | `cargo test -p hyperion-core --all-features --test verify_physics` | `p42_reset_rebuilds_the_configured_world`, `p43_a_restore_takes_the_snapshots_world_over_the_base` |
| **M4** | `restore_physics()` con `if false` al posto di `if !config.is_valid()` | `cargo test -p hyperion-core --all-features --test verify_physics` | `p44_a_snapshot_with_an_invalid_world_fails_to_restore` |
| **M5** | `Engine::snapshot_restore()` con `HyperionPhysicsWorld::new()` | `cargo test -p hyperion-core --all-features --test verify_physics` | `p43_a_restore_takes_the_snapshots_world_over_the_base` |
| **M6** | `resolvePhysicsConfig()` in `ts/src/types.ts` con `{ x: 0, y: 9.81 * unitsPerMeter }` | `npx --prefix ts vitest run --root ts --no-cache src/types.test.ts` | 3 test in `types.test.ts` (`resolves the y-up unit world by default`, `scales the default gravity with unitsPerMeter`, `matches PhysicsConfig::default() in physics.rs`) |
| **M7** | `resolvePhysicsConfig()` in `ts/src/types.ts` con `unitsPerMeter < 0` | `npx --prefix ts vitest run --root ts --no-cache src/types.test.ts` | `throws on a unitsPerMeter that is not a finite number above 0` |

Verificare `git status --short` pulito dopo la mutazione (ripristino via `trap`).

---

- [ ] **Step 8: Commit atomico dei 12 file**

```sh
git add \
  CLAUDE.md \
  crates/hyperion-core/src/engine.rs \
  crates/hyperion-core/src/lib.rs \
  crates/hyperion-core/src/physics.rs \
  crates/hyperion-core/src/physics_commands.rs \
  crates/hyperion-core/tests/verify_determinism.rs \
  crates/hyperion-core/tests/verify_physics.rs \
  hyperion-masterplan.md \
  ts/src/hyperion.test.ts \
  ts/src/prefab/integration.test.ts \
  ts/src/types.test.ts \
  ts/src/types.ts
git commit -m "feat(8b): PhysicsConfig, default y-up a unitsPerMeter 1, validazione, test in mondo esplicito e note P1"
```

### Task 5: Comando `SetGravity` (57), `up_explicit` sui controller, copertura `state_hash`, braccio no-op core e API TS

**Files:**
- Modify: `crates/hyperion-core/src/ring_buffer.rs` (`CommandType::SetGravity = 57`, `MAX_COMMAND_TYPE = 58`, `from_u8`, `payload_size`, test di protocollo)
- Modify: `crates/hyperion-core/src/command_processor.rs` (braccio no-op nel match fisico core, aggiornamento commento opcodes e doc `note_rejected_id`)
- Modify: `crates/hyperion-core/src/engine.rs` (intercettazione engine-level di `SetGravity` su sentinel 0 con risveglio dei corpi dinamici e ricalcolo `up`, aggiornamento doc `rejected_command_count`, `state_hash` su gravità/`length_unit`/`up`, test no-physics su byte grezzi)
- Modify: `crates/hyperion-core/src/physics.rs` (`CharacterEntry.up_explicit`, derivazione `up` in `snapshot::restore_physics` con nota su HSNP v3/v4)
- Modify: `crates/hyperion-core/src/physics_commands.rs` (`up_explicit = false` su `CreateCharacterController`, `up_explicit = true` su `SetCharacterUp`)
- Modify: `crates/hyperion-core/tests/verify_physics.rs` (`p45`–`p49`)
- Modify: `ts/src/ring-buffer.ts` (`CommandType.SetGravity = 57`, `PAYLOAD_SIZES[CommandType.SetGravity] = 8`)
- Modify: `ts/src/backpressure.ts` (`MAX_COMMAND_TYPE = 58`, `ENGINE_LEVEL_COMMANDS` con `SetGravity`, `BackpressuredProducer.setGravity`)
- Modify: `ts/src/physics-api.ts` (`PhysicsAPI.setGravity`)
- Modify: `ts/src/ring-buffer.test.ts` (`LAST_COMMAND_TYPE = CommandType.SetGravity`, test su `SetGravity` 57 / 8B / entity 0)
- Modify: `ts/src/backpressure.test.ts` (test su `setGravity`, sopravvivenza al `despawnEntity(0)` e coalescenza last-wins)
- Modify: `ts/src/physics-api.test.ts` (test `PhysicsAPI.setGravity`)

> **Nota sulla guardia di deriva di protocollo (`guard-protocol-drift.sh` / `preflight.sh`):** la modifica delle tabelle `CommandType` / `MAX_COMMAND_TYPE` in Rust (`ring_buffer.rs`) e in TypeScript (`ring-buffer.ts`, `backpressure.ts`) avviene nello **stesso commit**.

**Interfaces:**
- Wire opcode: `CommandType::SetGravity = 57`, payload `8` byte (`gx: f32`, `gy: f32` little-endian), `entity_id = 0` sentinel, coalescabile last-write-wins, `MAX_COMMAND_TYPE = 58`.
- TypeScript: `BackpressuredProducer.setGravity(gx: number, gy: number): boolean` e `PhysicsAPI.setGravity(gx: number, gy: number): void`.
- Snapshot HSNP v3: `restore_physics` ricalcola `controller.up` dalla gravità ripristinata e imposta `up_explicit: false` (un eventuale `SetCharacterUp` esplicito non è serializzato fino a HSNP v4).

---

- [ ] **Step 1: Scrivere i test RED in Rust e TypeScript**

1. In `crates/hyperion-core/src/ring_buffer.rs` (`mod tests`), aggiungere:

```rust
    #[test]
    fn set_gravity_protocol_entry_matches_wire_contract() {
        assert_eq!(MAX_COMMAND_TYPE, 58);
        assert_eq!(CommandType::from_u8(57), Some(CommandType::SetGravity));
        assert_eq!(CommandType::SetGravity.payload_size(), 8);
        assert_eq!(CommandType::SetGravity.message_size(), 13);
    }
```

2. In `crates/hyperion-core/src/engine.rs` (`mod tests`, attivo anche senza `physics-2d`), aggiungere:

```rust
    /// Runs without `physics-2d` too: the core build must recognise
    /// `SetGravity` (57) in `from_u8` and handle it as a no-op rather than
    /// aborting the rest of the command batch as an unknown opcode.
    #[test]
    fn set_gravity_before_spawn_keeps_the_batch_intact_in_every_build() {
        let mut bytes = Vec::new();
        // SetGravity (57) on entity 0, payload (0.0, -20.0)
        bytes.push(CommandType::SetGravity as u8);
        bytes.extend_from_slice(&0u32.to_le_bytes());
        bytes.extend_from_slice(&0.0f32.to_le_bytes());
        bytes.extend_from_slice(&(-20.0f32).to_le_bytes());
        // SpawnEntity (1) on entity 1, 2D flag 1
        bytes.push(CommandType::SpawnEntity as u8);
        bytes.extend_from_slice(&1u32.to_le_bytes());
        bytes.push(1);

        let parsed = crate::ring_buffer::parse_commands_checked(&bytes);
        assert_eq!(parsed.dropped_bytes, 0, "SetGravity must frame cleanly");
        assert_eq!(parsed.commands.len(), 2);

        let mut engine = Engine::new();
        engine.process_commands(&parsed.commands);
        assert!(engine.entity_map.get(1).is_some(), "SpawnEntity after SetGravity must execute");
        assert!(engine.entity_map.get(0).is_none(), "SetGravity is engine-level and must not touch entity 0");
    }
```

3. In `crates/hyperion-core/tests/verify_physics.rs` aggiungere `p45`–`p49` (tutti con mondi espliciti `world_of(...)`, regola P2):

```rust
#[test]
fn p45_set_gravity_updates_gravity_and_wakes_sleeping_dynamic_bodies() {
    let mut e = world_of(0.0, 0.0, 1.0);
    e.process_commands(&[spawn2d(0), body(0, 0), collider(0, 0, 0.5, 0.0)]);
    for _ in 0..300 {
        e.update(FIXED_DT);
    }
    let h = e.world.get::<&PhysicsBodyHandle>(e.entity_map.get(0).unwrap()).unwrap().0;
    assert!(e.physics.rigid_body_set[h].is_sleeping(), "premise: weightless dynamic body sleeps after rest");

    // Same bit pattern leaves the body asleep.
    e.process_commands(&[f2(CommandType::SetGravity, 0, 0.0, 0.0)]);
    assert!(e.physics.rigid_body_set[h].is_sleeping(), "identical gravity bits must not wake sleeping bodies");

    // Changing gravity bits wakes the dynamic body and pulls it in the new direction.
    e.process_commands(&[f2(CommandType::SetGravity, 0, 0.0, 9.81)]);
    assert_eq!((e.physics.gravity.x, e.physics.gravity.y), (0.0, 9.81));
    assert!(!e.physics.rigid_body_set[h].is_sleeping(), "changed gravity must wake dynamic bodies");
    for _ in 0..10 {
        e.update(FIXED_DT);
    }
    assert!(pos_of(&e, 0).1 > 0.1, "woken body must move under new +y gravity, y={}", pos_of(&e, 0).1);
}

#[test]
fn p46_set_gravity_rederives_derived_character_up_but_keeps_explicit_up() {
    let mut e = world_of(0.0, -9.81, 1.0);
    e.process_commands(&[
        spawn2d(1), body(1, 2), collider(1, 0, 0.5, 0.0),
        cmd(CommandType::CreateCharacterController, 1, [0u8; 16]),
        spawn2d(2), body(2, 2), collider(2, 0, 0.5, 0.0),
        cmd(CommandType::CreateCharacterController, 2, [0u8; 16]),
        f2(CommandType::SetCharacterUp, 2, 1.0, 0.0),
    ]);
    e.update(FIXED_DT);

    e.process_commands(&[f2(CommandType::SetGravity, 0, 0.0, 10.0)]);
    let up1 = e.physics.character_map[&1].controller.up;
    let up2 = e.physics.character_map[&2].controller.up;
    assert_eq!((up1.x, up1.y), (0.0, -1.0), "derived controller up flips opposite +y gravity");
    assert_eq!((up2.x, up2.y), (1.0, 0.0), "explicit SetCharacterUp survives SetGravity");

    // Zero gravity falls back to +Y for derived controllers only.
    e.process_commands(&[f2(CommandType::SetGravity, 0, 0.0, 0.0)]);
    let up1_zero = e.physics.character_map[&1].controller.up;
    let up2_zero = e.physics.character_map[&2].controller.up;
    assert_eq!((up1_zero.x, up1_zero.y), (0.0, 1.0), "zero gravity falls back to +Y");
    assert_eq!((up2_zero.x, up2_zero.y), (1.0, 0.0), "explicit up still preserved at zero gravity");
    assert_eq!(e.physics_base(), config(0.0, -9.81, 1.0), "SetGravity never overwrites physics_base");
}

#[test]
fn p47_non_finite_set_gravity_is_rejected_and_counted() {
    let mut e = world_of(1.0, -9.81, 2.0);
    let before = e.rejected_command_count();
    e.process_commands(&[
        f2(CommandType::SetGravity, 0, f32::NAN, -9.81),
        f2(CommandType::SetGravity, 0, 0.0, f32::INFINITY),
        f2(CommandType::SetGravity, 0, f32::NEG_INFINITY, 0.0),
    ]);
    assert_eq!(live(&e), (1.0, -9.81, 2.0), "non-finite SetGravity leaves gravity untouched");
    assert_eq!(e.rejected_command_count(), before + 3, "each invalid SetGravity is counted");
}

#[cfg(feature = "dev-tools")]
#[test]
fn p48_state_hash_covers_gravity_length_unit_and_character_up() {
    let a = world_of(0.0, -9.81, 1.0);
    let b_grav = world_of(0.0, -20.0, 1.0);
    let c_unit = world_of(0.0, -9.81, 2.0);
    assert_ne!(a.state_hash(), b_grav.state_hash(), "state_hash must observe gravity");
    assert_ne!(a.state_hash(), c_unit.state_hash(), "state_hash must observe length_unit");

    let mut d1 = world_of(0.0, -9.81, 1.0);
    d1.process_commands(&[
        spawn2d(1), body(1, 2), collider(1, 0, 0.5, 0.0),
        cmd(CommandType::CreateCharacterController, 1, [0u8; 16]),
    ]);
    let mut d2 = world_of(0.0, -9.81, 1.0);
    d2.process_commands(&[
        spawn2d(1), body(1, 2), collider(1, 0, 0.5, 0.0),
        cmd(CommandType::CreateCharacterController, 1, [0u8; 16]),
        f2(CommandType::SetCharacterUp, 1, 1.0, 0.0),
    ]);
    assert_ne!(d1.state_hash(), d2.state_hash(), "state_hash must observe controller up");
}

#[cfg(feature = "dev-tools")]
#[test]
fn p49_snapshot_restore_rederives_character_up_from_restored_gravity() {
    let mut src = world_of(0.0, 980.0, 100.0);
    src.process_commands(&[
        spawn2d(1), body(1, 2), collider(1, 0, 5.0, 0.0),
        cmd(CommandType::CreateCharacterController, 1, [0u8; 16]),
    ]);
    src.update(FIXED_DT);
    let snapshot = src.snapshot_create();

    let mut dst = world_of(0.0, -9.81, 1.0);
    assert!(dst.snapshot_restore(&snapshot));
    let up = dst.physics.character_map[&1].controller.up;
    assert_eq!((up.x, up.y), (0.0, -1.0), "restore must derive controller up from restored gravity");
}
```

4. Nei test TypeScript:
- `ts/src/ring-buffer.test.ts`: spostare `LAST_COMMAND_TYPE` a `CommandType.SetGravity` e aggiungere `describe('step 8b SetGravity command type', ...)` con `makeBuffer()` e `writeCommand(CommandType.SetGravity, 0, new Float32Array([1.5, -20]))`.
- `ts/src/backpressure.test.ts`: aggiungere il test `setGravity writes SetGravity (57) on entity 0, survives entity 0 despawn purge, and coalesces last-wins`.
- `ts/src/physics-api.test.ts`: aggiungere il test `setGravity delegates (x, y) to the producer and is safe when detached`.

Eseguire il RED:

```sh
cargo test -p hyperion-core --all-features --no-fail-fast
fnm exec --using=24 npx --prefix ts vitest run --root ts --no-cache src/ring-buffer.test.ts src/backpressure.test.ts src/physics-api.test.ts
```

Output RED osservati:
- Rust non compila (`error[E0599]: no variant, associated function, or constant named SetGravity found for enum ring_buffer::CommandType`).
- Vitest fallisce in tutti e 3 i file (`AssertionError: expected undefined to be 57` su `ring-buffer.test.ts`, e `setGravity` mancante su `BackpressuredProducer` / `PhysicsAPI`).

---

- [ ] **Step 2: Implementare `CommandType::SetGravity = 57` e braccio no-op core (`ring_buffer.rs`, `command_processor.rs`)**

1. In `crates/hyperion-core/src/ring_buffer.rs`:
   - Aggiungere `SetGravity = 57, // 8B: gx(f32) + gy(f32)` in `CommandType` e aggiornare `pub const MAX_COMMAND_TYPE: u8 = 58;`.
   - Aggiungere `57 => Some(Self::SetGravity)` in `CommandType::from_u8` e `Self::SetGravity => 8` in `CommandType::payload_size`.

2. In `crates/hyperion-core/src/command_processor.rs`:
   - Aggiornare il doc comment di `note_rejected_id` e il commento degli opcode fisici (`// Physics commands (17-46, 48-49, 51-52, 57)`).
   - Aggiungere `| CommandType::SetGravity` nel braccio no-op fisico di `process_single_command` (insieme a `DestroyCharacterController` / `SetCharacterUp` — **non** nel braccio di `SetAmbientLight | SetLightingBackend`, così il pin testuale di Task 8 legge un solo blocco).

---

- [ ] **Step 3: Implementare `up_explicit`, intercettazione `SetGravity`, `state_hash` e `restore_physics` (`physics.rs`, `physics_commands.rs`, `engine.rs`)**

1. In `crates/hyperion-core/src/physics.rs`:
   - Aggiungere `pub up_explicit: bool` a `CharacterEntry`.
   - In `snapshot::restore_physics`, calcolare `let default_up = physics.default_character_up();` prima del ciclo dei character controller, impostare `up: default_up` nel `KinematicCharacterController` e `up_explicit: false` su `CharacterEntry` (documentando che in HSNP v3 gli override espliciti `SetCharacterUp` si ricalcolano dalla gravità ripristinata fino a HSNP v4).

2. In `crates/hyperion-core/src/physics_commands.rs`:
   - Su `CreateCharacterController`: inizializzare `up_explicit: false` e reimpostare `entry.up_explicit = false` insieme a `entry.controller.up = up`.
   - Su `SetCharacterUp` (dopo la validazione finita > ε): impostare `entry.up_explicit = true`.

3. In `crates/hyperion-core/src/engine.rs`:
   - In `Engine::process_commands`, subito dopo il loop engine-level dell'illuminazione, aggiungere sotto `#[cfg(feature = "physics-2d")]`:

```rust
        #[cfg(feature = "physics-2d")]
        for cmd in commands {
            if cmd.cmd_type == CommandType::SetGravity {
                let gx = f32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
                let gy = f32::from_le_bytes(cmd.payload[4..8].try_into().unwrap());
                if !(gx.is_finite() && gy.is_finite()) {
                    self.entity_map.note_rejected_id();
                    continue;
                }
                let changed = self.physics.gravity.x.to_bits() != gx.to_bits()
                    || self.physics.gravity.y.to_bits() != gy.to_bits();
                if changed {
                    self.physics.gravity = rapier2d::math::Vector::new(gx, gy);
                    let dynamic_handles: Vec<_> = self
                        .physics
                        .rigid_body_set
                        .iter()
                        .filter_map(|(h, b)| b.is_dynamic().then_some(h))
                        .collect();
                    for handle in dynamic_handles {
                        self.physics.island_manager.wake_up(
                            &mut self.physics.rigid_body_set,
                            handle,
                            true,
                        );
                    }
                    let new_up = self.physics.default_character_up();
                    for entry in self.physics.character_map.values_mut() {
                        if !entry.up_explicit {
                            entry.controller.up = new_up;
                        }
                    }
                }
            }
        }
```

> **Nota Rapier 0.34:** usare `island_manager.wake_up(&mut self.physics.rigid_body_set, handle, true)` su handle raccolti con `.iter()` invece di `rigid_body_set.iter_mut()`, che svuota `modified_bodies` e rischia di interferire con il dirty-tracking di Rapier.

   - In `Engine::state_hash` (`#[cfg(feature = "physics-2d")]`): aggiungere `h.f32(self.physics.gravity.x)`, `h.f32(self.physics.gravity.y)`, `h.f32(self.physics.integration_parameters.length_unit)` in testa alla sezione fisica e `h.f32(entry.controller.up.x)`, `h.f32(entry.controller.up.y)` nel loop ordinato `cc_ids`.

---

- [ ] **Step 4: Implementare `SetGravity` sul lato TypeScript (`ts/src/ring-buffer.ts`, `ts/src/backpressure.ts`, `ts/src/physics-api.ts`)**

1. `ts/src/ring-buffer.ts`: aggiungere `SetGravity = 57` in `CommandType` e `[CommandType.SetGravity]: 8` in `PAYLOAD_SIZES`.
2. `ts/src/backpressure.ts`:
   - Aggiornare `const MAX_COMMAND_TYPE = 58;`
   - Aggiungere `CommandType.SetGravity` a `ENGINE_LEVEL_COMMANDS` (resta coalescibile last-wins, non in `isNonCoalescable`).
   - Aggiungere `setGravity(gx: number, gy: number): boolean` su `BackpressuredProducer` con `entityId = 0` e `new Float32Array([gx, gy])`.
3. `ts/src/physics-api.ts`: aggiungere `setGravity(gx: number, gy: number): void { this._producer?.setGravity(gx, gy); }`.

---

- [ ] **Step 5: Verifica GREEN completa, allineamento protocollo e mutazione M1–M5**

```sh
cargo test -p hyperion-core --tests --no-fail-fast                   # 225+9+0+19+8+0+1+8+0 = 270 passed (225 lib / 270 total)
cargo test -p hyperion-core --tests --features physics-2d --no-fail-fast  # 306+9+0+19+8+61+10+8+0 = 421 passed (306 lib / 421 total)
cargo test -p hyperion-core --tests --features dev-tools --no-fail-fast   # 256+9+0+19+8+0+1+8+5 = 306 passed (256 lib / 306 total)
cargo test -p hyperion-core --tests --all-features --no-fail-fast   # 352+9+4+19+8+67+10+8+5 = 482 passed (352 lib / 482 total)
cargo clippy -p hyperion-core --all-features --all-targets -- -D warnings
cargo check -p hyperion-core --target wasm32-unknown-unknown
cargo check -p hyperion-core --target wasm32-unknown-unknown --features physics-2d
cargo check -p hyperion-core --target wasm32-unknown-unknown --all-features
fnm exec --using=24 npx --prefix ts tsc --noEmit -p ts 2>&1 | grep -v "wasm/hyperion_core"
fnm exec --using=24 npx --prefix ts vitest run --root ts --no-cache # 116 file, 2260 passed | 7 skipped (2267); log completo con i Task successivi in evidence/t8-vitest.txt e t13-preflight-full.txt
sh .claude/hooks/guard-protocol-drift.sh
```

Verifica di deriva di protocollo (`guard-protocol-drift.sh` eseguito manualmente sotto Antigravity prima del commit): 58 varianti `0..57`, `MAX_COMMAND_TYPE = 58` su entrambi i lati.

Mutazione controllata M1–M5 (`evidence/t5-mutants.sh` -> `5/5 killed`):

| ID | Mutazione iniettata | Comando di verifica | Test che uccidono il mutante |
|---|---|---|---|
| **M1** | `SetGravity` non risveglia i corpi dinamici | `cargo test -p hyperion-core --features physics-2d --test verify_physics` | `p45_set_gravity_updates_gravity_and_wakes_sleeping_dynamic_bodies` |
| **M2** | `SetGravity` ricalcola anche i controller con `up_explicit == true` | `cargo test -p hyperion-core --features physics-2d --test verify_physics` | `p46_set_gravity_rederives_derived_character_up_but_keeps_explicit_up` |
| **M3** | `CommandType::from_u8` omette il braccio `57` | `cargo test -p hyperion-core --lib` | `set_gravity_before_spawn_keeps_the_batch_intact_in_every_build`, `max_command_type_matches_last_discriminant`, `every_declared_command_type_is_decodable_and_fits_the_wire`, `set_gravity_protocol_entry_matches_wire_contract` |
| **M4** | `Engine::state_hash` omette `length_unit` | `cargo test -p hyperion-core --all-features --test verify_physics` | `p48_state_hash_covers_gravity_length_unit_and_character_up` |
| **M5** | TS `ENGINE_LEVEL_COMMANDS` omette `CommandType.SetGravity` | `npx --prefix ts vitest run --root ts --no-cache src/backpressure.test.ts` | `setGravity writes SetGravity (57) on entity 0, survives entity 0 despawn purge, and coalesces last-wins` |

---

- [ ] **Step 6: Commit atomico dei 12 file**

```sh
git add \
  crates/hyperion-core/src/command_processor.rs \
  crates/hyperion-core/src/engine.rs \
  crates/hyperion-core/src/physics.rs \
  crates/hyperion-core/src/physics_commands.rs \
  crates/hyperion-core/src/ring_buffer.rs \
  crates/hyperion-core/tests/verify_physics.rs \
  ts/src/backpressure.ts \
  ts/src/backpressure.test.ts \
  ts/src/physics-api.ts \
  ts/src/physics-api.test.ts \
  ts/src/ring-buffer.ts \
  ts/src/ring-buffer.test.ts
git commit -m "feat(8b): comando SetGravity (57), up esplicito dei controller, copertura state_hash e API TS"
```

### Task 6: Tabella ordinata dei character controller, filtri delle query (`flags`/`groups`/`exclude`) e test di contratto Rust

**Files:**
- Modify: `crates/hyperion-core/src/physics.rs` (`QUERY_EXCLUDE_SENSORS`, `QUERY_USE_GROUPS`, `QUERY_USE_EXCLUDE`, `build_query_filter`, `HyperionPhysicsWorld.frame_character_states`, `refill_character_states`, `raycast_filtered`, `overlap_aabb_filtered`, `overlap_circle_filtered`, documentazione del raggio solido)
- Modify: `crates/hyperion-core/src/engine.rs` (`refill_character_states()` a fine `Engine::update`, `resolve_query_filter`, `physics_raycast`, `physics_overlap_aabb`, `physics_overlap_circle`, `physics_overlap_results`, `character_states`)
- Modify: `crates/hyperion-core/src/lib.rs` (trailing filter args su `engine_physics_raycast` 8 arg, `engine_physics_overlap_aabb` 7 arg, `engine_physics_overlap_circle` 6 arg; nuovi export `engine_character_states_count` e `engine_character_states_ptr`; unit test su sentinelle 255 e tabella vuota)
- Modify: `crates/hyperion-core/tests/verify_physics.rs` (`collision_groups`, `p50`–`p55`)
- Modify: `crates/hyperion-core/tests/verify_snapshot.rs` (`s5_overlapping_pairs_reannounce_after_snapshot_restore`)

**Interfaces:**
- Wire filter args (`flags: u32, groups: u32, exclude: u32`):
  - bit `0` (`QUERY_EXCLUDE_SENSORS = 1`): chiama `.exclude_sensors()` su `QueryFilter`;
  - bit `1` (`QUERY_USE_GROUPS = 2`): applica `InteractionGroups::new(Group(groups & 0xFFFF), Group(groups >> 16), InteractionTestMode::And)` — stesso impaccamento `(filter << 16) | membership` di `SetCollisionGroups`;
  - bit `2` (`QUERY_USE_EXCLUDE = 4`): esclude il `RigidBodyHandle` di `exclude` (se presente e dotato di body).
- Arity delle funzioni WASM esportate (`ts/wasm-physics/hyperion_core.js`):
  - `engine_physics_raycast`: `5 -> 8` parametri;
  - `engine_physics_overlap_aabb`: `4 -> 7` parametri;
  - `engine_physics_overlap_circle`: `3 -> 6` parametri.
- Nuovi export bulk per i character controller:
  - `engine_character_states_count() -> u32`: numero di coppie `[entity_id, bits]` (`frame_character_states.len() / 2`);
  - `engine_character_states_ptr() -> *const u32`: puntatore a `[entity_id, grounded | (is_sliding_down_slope << 1), ...]` ordinati per `entity_id` e rigenerati alla fine di ogni `engine_update()`.

---

- [ ] **Step 1: Scrivere i test RED di contratto, filtri e tabella character (`verify_physics.rs`, `verify_snapshot.rs`, `lib.rs`)**

1. In `crates/hyperion-core/tests/verify_physics.rs` aggiungere:
   - `p50_character_states_table_is_sorted_and_tracks_lifecycle`: controller creati su `9, 2, 5` + body puro `10` -> `character_states() == [2, 0, 5, 0, 9, 0]`; dopo `DestroyCharacterController(5)` e `DespawnEntity(9)` + `update(0.0)` (zero tick) la tabella si riduce a `[2, 0]` e `10` resta assente.
   - `p51_character_states_table_encodes_grounded_and_sliding_bits`: nel mondo `(0.0, -9.81, 1.0)`, controller `2` poggiato sul pavimento e spostato orizzontalmente `(0.2, 0.0)` produce `1` (`grounded`, `bit 0`); controller `4` in aria a `x = 100.0` (lontano dal pavimento `[-10, 10]`) spinto diagonalmente `(1.0, -1.0)` contro un muro verticale a `x = 101.5` produce `2` (`is_sliding_down_slope`, `bit 1`).
   - `p52_query_filters_sensors_groups_and_exclude`: prova `flags = 0` (`QueryFilter::default()` colpisce il sensore), `QUERY_EXCLUDE_SENSORS` (salta il sensore su raycast/aabb/circle), `QUERY_USE_GROUPS` asimmetrico (`membership 0x0001 / filter 0x0002` colpito da `0x0001_0002` e mancato da `0x0002_0001`), e `QUERY_USE_EXCLUDE` con origine del raggio dentro il collider `3` (raggio solido: colpisce `3` con `flags = 0`, salta `3` e colpisce `2` con `exclude = 3`; non va in panic su un id inesistente `9999`).
   - `p53_sensor_teleport_cycles_emit_exact_counts`: `K = 4` cicli di teletrasporto dentro/fuori un sensore fisso producono esattamente `4` `Started` (`removed = 0`) e `4` `Stopped` (`removed = 0`), zero extra.
   - `p54_started_precedes_stopped_in_one_multi_tick_update`: corpo dinamico accelerato con impulso attraversa un sensore sottile in un solo `update(FIXED_DT * 6.0)` -> `frame_collision_events` contiene `[Started, Stopped]` in ordine stretto.
   - `p55_queries_are_blind_until_first_fixed_step_after_creation`: `process_commands` + `update(0.0)` lascia cieche `physics_raycast`, `physics_overlap_aabb` e `physics_overlap_circle`; dopo `update(FIXED_DT)` tutte e tre trovano l'entità.
2. In `crates/hyperion-core/tests/verify_snapshot.rs` (sotto `#[cfg(feature = "physics-2d")]`, insieme al `#![cfg(feature = "dev-tools")]` di modulo):
   - `s5_overlapping_pairs_reannounce_after_snapshot_restore`: coppia sovrapposta silenziosa al frame 2 prima dello snapshot ri-emette `Started (is_sensor=1, removed=0)` al primo `update(FIXED_DT)` dopo `snapshot_restore` perché la narrow-phase è ricostruita da zero.
3. In `crates/hyperion-core/src/lib.rs` (`#[cfg(all(test, feature = "physics-2d"))] mod tests`):
   - `missing_controller_returns_255_and_states_table_starts_empty`: verifica `engine_character_grounded(999) == 255`, `engine_character_sliding(999) == 255` e `engine_character_states_count() == 0`.

Eseguire il RED con `cargo test -p hyperion-core --all-features --no-fail-fast`:

```
error[E0425]: cannot find function `engine_character_states_count` in this scope
error[E0425]: cannot find function `engine_character_states_ptr` in this scope
error: could not compile `hyperion-core` (lib test) due to 2 previous errors
```

Nota su `t6-red-rust.txt`: la compilazione di `(lib test)` si ferma sui 2 `E0425` in `lib.rs` prima di compilare `verify_physics` e `verify_snapshot`, che vengono compilati e verificati insieme subito dopo lo Step 2.

---

- [ ] **Step 2: Implementare `build_query_filter`, query filtrate, `frame_character_states` ed export WASM (`physics.rs`, `engine.rs`, `lib.rs`)**

1. In `crates/hyperion-core/src/physics.rs`:
   - Definire `QUERY_EXCLUDE_SENSORS`, `QUERY_USE_GROUPS`, `QUERY_USE_EXCLUDE` e `build_query_filter(flags, groups, exclude_body)`.
   - Aggiungere `pub frame_character_states: Vec<u32>` su `HyperionPhysicsWorld` e `pub fn refill_character_states(&mut self)`:

```rust
        pub fn refill_character_states(&mut self) {
            self.frame_character_states.clear();
            let mut ids: Vec<u32> = self.character_map.keys().copied().collect();
            ids.sort_unstable();
            self.frame_character_states.reserve(ids.len() * 2);
            for ext_id in ids {
                let s = &self.character_map[&ext_id].state;
                let bits = u32::from(s.grounded) | (u32::from(s.is_sliding_down_slope) << 1);
                self.frame_character_states.push(ext_id);
                self.frame_character_states.push(bits);
            }
        }
```

   - Introdurre `raycast_filtered`, `overlap_aabb_filtered`, `overlap_circle_filtered`, mantenendo `raycast`/`overlap_aabb`/`overlap_circle` con `QueryFilter::default()`. Documentare su `raycast_filtered` che il raggio resta solido (`solid = true`).

2. In `crates/hyperion-core/src/engine.rs`:
   - Chiamare `self.physics.refill_character_states()` a fine `Engine::update` sotto `#[cfg(feature = "physics-2d")]` (copre anche `update(0.0)` dopo rimozioni).
   - Esporre `resolve_query_filter`, `physics_raycast`, `physics_overlap_aabb`, `physics_overlap_circle`, `physics_overlap_results` e `character_states`.

3. In `crates/hyperion-core/src/lib.rs`:
   - Estendere `engine_physics_raycast` (8 arg), `engine_physics_overlap_aabb` (7 arg) e `engine_physics_overlap_circle` (6 arg).
   - Aggiungere `engine_character_states_count` e `engine_character_states_ptr` mantenendo intatti `engine_character_grounded` ed `engine_character_sliding`.

---

- [ ] **Step 3: Ricompilare entrambe le WASM, verificare la matrice completa e misurare gli export (`ts/wasm-physics/hyperion_core.js`)**

```sh
cargo test -p hyperion-core --tests --no-fail-fast                   # 225+9+0+19+8+0+1+8+0 = 270 passed (225 lib / 270 total)
cargo test -p hyperion-core --tests --features physics-2d --no-fail-fast  # 307+9+0+19+8+67+10+8+0 = 428 passed (307 lib / 428 total)
cargo test -p hyperion-core --tests --features dev-tools --no-fail-fast   # 256+9+0+19+8+0+1+8+5 = 306 passed (256 lib / 306 total)
cargo test -p hyperion-core --tests --all-features --no-fail-fast   # 353+9+4+19+8+73+10+8+6 = 490 passed (353 lib / 490 total)
cargo clippy -p hyperion-core --all-features --all-targets -- -D warnings
cargo check -p hyperion-core --target wasm32-unknown-unknown
cargo check -p hyperion-core --target wasm32-unknown-unknown --features physics-2d
cargo check -p hyperion-core --target wasm32-unknown-unknown --all-features
fnm exec --using=24 npm --prefix ts run build:wasm
fnm exec --using=24 npm --prefix ts run build:wasm:physics
fnm exec --using=24 npx --prefix ts tsc --noEmit -p ts 2>&1 | grep -v "wasm/hyperion_core"
fnm exec --using=24 npx --prefix ts vitest run --root ts --no-cache # 116 file, 2260 passed | 7 skipped (2267); log aggregati successivi in evidence/t8-vitest.txt e t13-preflight-full.txt
```

Misure osservate su `ts/wasm-physics/hyperion_core.js` (wrapper JS; i binari `.wasm` grezzi ispezionati al Task 13 da `check:wasm-exports` espongono `52` export raw per il core e `67` per la fisica):
- Export JS totali: `61` funzioni WASM esportate (escluse `default` e `initSync`, `63` incluse; oltre alle `engine_*`, l'unica funzione non-`engine_*` è `add`).
- Arity esatta (`fn.length` verificato sia sul wrapper JS sia su `InitOutput` reale caricato da `hyperion_core_bg.wasm`) dei 12 export fisici P4:
  - `engine_physics_configure`: `3`
  - `engine_physics_raycast`: `8`
  - `engine_physics_overlap_aabb`: `7`
  - `engine_physics_overlap_circle`: `6`
  - `engine_character_states_count`: `0`
  - `engine_character_states_ptr`: `0`
  - `engine_collision_events_count`, `engine_collision_events_ptr`, `engine_contact_force_events_count`, `engine_contact_force_events_ptr`, `engine_physics_raycast_result_ptr`, `engine_physics_overlap_results_ptr`: tutte `0`.

---

- [ ] **Step 4: Mutazione controllata M1–M5 (`evidence/t6-mutants.sh` -> `5/5 killed`)**

| ID | Mutazione iniettata | Comando di verifica | Test che uccidono il mutante |
|---|---|---|---|
| **M1** | `refill_character_states` ordina decrescente (`b.cmp(a)`) | `cargo test -p hyperion-core --features physics-2d --test verify_physics` | `p50_character_states_table_is_sorted_and_tracks_lifecycle`, `p51_character_states_table_encodes_grounded_and_sliding_bits` |
| **M2** | `QUERY_USE_GROUPS` scambia le due metà (`& 0xFFFF` <-> `>> 16`) | `cargo test -p hyperion-core --features physics-2d --test verify_physics` | `p52_query_filters_sensors_groups_and_exclude` |
| **M3** | `build_query_filter` ignora `QUERY_USE_EXCLUDE` | `cargo test -p hyperion-core --features physics-2d --test verify_physics` | `p52_query_filters_sensors_groups_and_exclude` |
| **M4** | `build_query_filter` ignora `QUERY_EXCLUDE_SENSORS` | `cargo test -p hyperion-core --features physics-2d --test verify_physics` | `p52_query_filters_sensors_groups_and_exclude` |
| **M5** | `Engine::update` omette `self.physics.refill_character_states()` | `cargo test -p hyperion-core --features physics-2d --test verify_physics` | `p50_character_states_table_is_sorted_and_tracks_lifecycle`, `p51_character_states_table_encodes_grounded_and_sliding_bits` |

---

- [ ] **Step 5: Commit atomico dei 5 file**

```sh
git add \
  crates/hyperion-core/src/engine.rs \
  crates/hyperion-core/src/lib.rs \
  crates/hyperion-core/src/physics.rs \
  crates/hyperion-core/tests/verify_physics.rs \
  crates/hyperion-core/tests/verify_snapshot.rs
git commit -m "feat(8b): tabella ordinata character states, filtri query e test di contratto Rust"
```

### Task 7: `wasm-loader.ts`, scelta build `core`/`physics` in `Hyperion.create`, `WasmBuildError`/`WorkerStartError`, `physicsConfig` prima di `ready` e `worker.format: 'es'`

**Files:**
- Create: `ts/src/physics-exports.ts` (elenco unico P4 dei 12 export fisici con relative arità, TS import-free compatibile con Node native type stripping)
- Create: `ts/src/wasm-glue-core.ts` (unico punto di import di `../wasm/hyperion_core.js`)
- Create: `ts/src/wasm-glue-physics.ts` (unico punto di import di `../wasm-physics/hyperion_core.js`, sotto `@ts-ignore` per checkout solo-core P8)
- Create: `ts/src/wasm-loader.ts` (`loadEngineGlue`, `featuresOf`, `WasmBuildError`, `WorkerStartError`, re-export `PHYSICS_EXPORTS`)
- Create: `ts/src/wasm-loader.test.ts` (test su `PHYSICS_EXPORTS`, `featuresOf` incluso rifiuto arità vecchia a 5 argomenti, `loadEngineGlue`, test testuale di isolamento import e test su `vite.config.ts`)
- Modify: `ts/src/types.ts` (`physics?: false | '2d'` su `HyperionConfig` / `ResolvedConfig` + validazione in `validateConfig` che rifiuta anche `null`)
- Modify: `ts/src/types.test.ts` (test su `physics`: default `false`, `'2d'`, lancio su valori non validi)
- Modify: `ts/src/worker-bridge.ts` (`BridgeOptions { build, physicsConfig }`, `EngineBridge.wasmFeatures`, firme P12 di `createWorkerBridge`/`createFullIsolationBridge`/`createDirectBridge`, `onerror`/`onmessageerror`, `readyReject` in Mode B, `stage: 'wasm-load'`, applicazione `engine_physics_configure` dopo `engine_init` e prima del ritorno in Mode C)
- Modify: `ts/src/engine-worker.ts` (caricamento tramite `loadEngineGlue(msg.build)`, `featuresOf`, `engine_physics_configure` prima di `postMessage({ type: 'ready', features })`, `stage: 'wasm-load'` su `WasmBuildError`)
- Modify: `ts/src/hyperion.ts` (`engine.wasmFeatures`, passaggio di `bridgeOptions` lungo tutta la catena incluso il `createDirectBridge` di ultima istanza, rilancio immediato di `WasmBuildError`, controllo `missing-feature` e dev-warning se `physics: false` carica `physics2d`)
- Modify: `ts/src/index.ts` (export di `WasmBuildError`, `WorkerStartError`, `loadEngineGlue`, `featuresOf`, `PHYSICS_EXPORTS` e relativi tipi)
- Modify: `ts/vite.config.ts` (`worker: { format: 'es' }` per supportare il code-splitting dei worker ESM)
- Modify: `ts/src/worker-bridge.test.ts` (adeguamento alle firme P9/P12 + test Mode B/A/C per `{ build, physicsConfig }`, `wasmFeatures`, `WasmBuildError`, `WorkerStartError`, contratto single-`default()`, ordine `engine_init` -> `engine_physics_configure`)
- Modify: `ts/src/hyperion.test.ts` (wrapper mock su `./worker-bridge`, `physics: false` in `defaultConfig()`, 4 test su `Hyperion.create`: ripiego B->C con stesse opzioni, rilancio immediato `WasmBuildError` senza provare C, `bridgeOptions` anche sull'ultima istanza C, rifiuto `missing-feature` e avviso dev)
- Modify: `ts/src/prefab/integration.test.ts` (aggiunge `physics: false` a `defaultConfig()`)

**Interfaces:**
- Factory bridge (P12):
  - `createFullIsolationBridge(canvas: HTMLCanvasElement, options?: BridgeOptions): EngineBridge`
  - `createWorkerBridge(options?: BridgeOptions): EngineBridge`
  - `createDirectBridge(loadWasm?: WasmLoader, options?: BridgeOptions): Promise<EngineBridge>`
- Messaggi worker (P12): `init` porta `{ type: 'init', commandBuffer, build, physicsConfig }`; `ready` porta `{ type: 'ready', features }`; `error` con `stage: 'wasm-load'` mappa su `WasmBuildError`, ogni altro fallimento del worker su `WorkerStartError`.
- Contratto loader (P9): `loadEngineGlue(build)` chiama `glue.default()` **una** volta e restituisce `{ glue, output }`; `createDirectBridge` e `engine-worker` non chiamano `default()`.

---

- [ ] **Step 1: Scrivere i test RED (`wasm-loader.test.ts`, `types.test.ts`, `worker-bridge.test.ts`, `hyperion.test.ts`)**

1. Creare `ts/src/wasm-loader.test.ts` con:
   - verifica dei 12 export e arità in `PHYSICS_EXPORTS` (inclusi `engine_physics_configure: 3`, `engine_physics_raycast: 8`, `engine_physics_overlap_aabb: 7`, `engine_physics_overlap_circle: 6`, `engine_character_states_count: 0`, `engine_character_states_ptr: 0`);
   - verifica `featuresOf` su core vuoto, build fisica completa, build fisica vecchia (`engine_physics_raycast` a 5 parametri -> `physics2d: false`), `engine_state_hash`, `engine_physics_debug_ptr`;
   - verifica `loadEngineGlue` (chiama `default()` una volta, restituisce `{ glue, output }`, avvolge import/init falliti in `WasmBuildError({ reason: 'load', ... })`) e `WorkerStartError`;
   - test testuale su `ts/src` (regex `(?:from\s+|import\s*\(\s*)['"]\.\./wasm(?:-physics)?/hyperion_core\.js['"]` così `BUILD_META` in `wasm-loader.ts` non fa falsi positivi): solo `wasm-glue-core.ts` e `wasm-glue-physics.ts` possono importare le glue generati da `wasm-pack`;
   - test testuale su `ts/vite.config.ts` per `worker: { format: 'es' }`.
2. In `ts/src/types.test.ts`, `ts/src/worker-bridge.test.ts`, `ts/src/hyperion.test.ts` e `ts/src/prefab/integration.test.ts` aggiungere i test RED per `physics: false | '2d'`, le firme P9/P12 e la catena di ripiego P3.

Eseguire il RED con Vitest:

```sh
npx --prefix ts vitest run --root ts --no-cache src/wasm-loader.test.ts src/types.test.ts src/worker-bridge.test.ts src/hyperion.test.ts
```

Atteso: tutti e 4 i file falliscono (`Failed to resolve import "./wasm-loader"`, `validateConfig({ canvas }).physics` è `undefined`).

---

- [ ] **Step 2: Implementare `physics-exports.ts`, `wasm-glue-*.ts`, `wasm-loader.ts`, opzioni e catena dei bridge**

1. Creare `ts/src/physics-exports.ts`, `ts/src/wasm-glue-core.ts`, `ts/src/wasm-glue-physics.ts` e `ts/src/wasm-loader.ts`.
   - Verificare in Node native type-stripping: `node --input-type=module -e 'import { PHYSICS_EXPORTS } from "./ts/src/physics-exports.ts"; console.log("PHYSICS_EXPORTS:", PHYSICS_EXPORTS.length);'` -> `PHYSICS_EXPORTS: 12`.
2. Aggiornare `ts/src/types.ts` usando `const physics = config.physics === undefined ? false : config.physics;` in `validateConfig` (con `?? false` infatti `null` passava silenziosamente al posto di lanciare).
3. Aggiornare `ts/src/worker-bridge.ts`, `ts/src/engine-worker.ts`, `ts/src/hyperion.ts` e `ts/src/index.ts`.

---

- [ ] **Step 3: Catturare il RED di `vite build` prima di `worker.format: 'es'`, poi aggiornare `ts/vite.config.ts`**

Prima di modificare `ts/vite.config.ts`, eseguire `npm --prefix ts run build` (dopo aver costruito `wasm` e `wasm-physics`):

```
[vite:worker-import-meta-url] Invalid value "iife" for option "worker.format" - UMD and IIFE output formats are not supported for code-splitting builds.
file: .../ts/src/worker-bridge.ts
```

*(Nota operativa: siccome `npm --prefix ts run build` esegue `tsc && vite build`, un fallimento di `vite` lascia `.js` emessi dentro `ts/dist/`; pulire `ts/dist` prima di rilanciare `vitest` in modo che vitest non scansioni `dist/*.test.js`.)*

Aggiungere quindi `worker: { format: "es" },` in `ts/vite.config.ts`.

---

- [ ] **Step 4: Verifica GREEN completa (TypeScript, Vitest, bundle di produzione `vite build`) e mutazione M1–M5**

```sh
```sh
fnm exec --using=24 npx --prefix ts tsc --noEmit -p ts
fnm exec --using=24 npx --prefix ts vitest run --root ts --no-cache # 117 file, 2276 passed | 7 skipped (2283); passaggi aggregati in evidence/t8-vitest.txt e t13-preflight-full.txt
fnm exec --using=24 npm --prefix ts run build                        # exit 0
ls -lh ts/dist/assets/*.wasm
```

Output osservato in `ts/dist/assets/` (entrambi i binari `.wasm` presenti con hash distinti e chunk worker separati):
- `dist/assets/wasm-glue-core-RwIyCzzW.js` + `dist/assets/hyperion_core_bg-B3ZdEosh.wasm` (`199.90 kB | gzip: 71.12 kB`)
- `dist/assets/wasm-glue-physics-CDpfscXn.js` + `dist/assets/hyperion_core_bg-BlnEPq9P.wasm` (`875.29 kB | gzip: 342.05 kB`)

Mutazione controllata M1–M5 (`evidence/t7-mutants.sh` -> `5/5 killed`):

| ID | Mutazione iniettata | Comando di verifica | Test che uccidono il mutante |
|---|---|---|---|
| **M1** | `featuresOf` ignora `fn.length === arity` | `npx --prefix ts vitest run --root ts --no-cache src/wasm-loader.test.ts` | `detects core, full physics, stale physics arity, devTools and physicsDebug` |
| **M2** | `Hyperion.create` ingoia `WasmBuildError` (`if (false)`) | `npx --prefix ts vitest run --root ts --no-cache src/hyperion.test.ts` | `rethrows WasmBuildError from Mode B at once and never tries Mode C` |
| **M3** | `Hyperion.create` lascia cadere `bridgeOptions` sull'ultimo `createDirectBridge()` | `npx --prefix ts vitest run --root ts --no-cache src/hyperion.test.ts` | `passes { build, physicsConfig } to the last-resort Mode C bridge as well` |
| **M4** | `createDirectBridge` richiama `glue.default()` una seconda volta | `npx --prefix ts vitest run --root ts --no-cache src/worker-bridge.test.ts` | `Mode C never re-calls default() and applies physicsConfig after engine_init before ready` |
| **M5** | `createDirectBridge` salta `engine_physics_configure` prima di `ready` | `npx --prefix ts vitest run --root ts --no-cache src/worker-bridge.test.ts` | `Mode C never re-calls default() and applies physicsConfig after engine_init before ready` |

---

- [ ] **Step 5: Commit atomico dei 15 file**

```sh
git add \
  ts/src/engine-worker.ts \
  ts/src/hyperion.test.ts \
  ts/src/hyperion.ts \
  ts/src/index.ts \
  ts/src/physics-exports.ts \
  ts/src/prefab/integration.test.ts \
  ts/src/types.test.ts \
  ts/src/types.ts \
  ts/src/wasm-glue-core.ts \
  ts/src/wasm-glue-physics.ts \
  ts/src/wasm-loader.test.ts \
  ts/src/wasm-loader.ts \
  ts/src/worker-bridge.test.ts \
  ts/src/worker-bridge.ts \
  ts/vite.config.ts
git commit -m "feat(8b): wasm-loader, scelta build core/physics, WasmBuildError, physicsConfig prima di ready e worker.format es"
```

### Task 8: `physics-wire.ts` e la `PhysicsAPI` ricollegata: frame, query come Promise, callback isolate, politica assenza fisica, Mode C e i due drain

**Files:**
- Create: `ts/src/physics-wire.ts` (`PhysicsFrame`, `EMPTY_PHYSICS_FRAME`, `PhysicsQueryOptions`, `EncodedQueryFilter`, `PhysicsQueryRequest`, `PhysicsQueryResponse`, `PhysicsWireWasm`, `capturePhysicsFrame`, `physicsFrameTransferables`, `encodeQueryFilter`, `servePhysicsQuery`, `lookupCharacterState`)
- Create: `ts/src/physics-wire.test.ts` (test su `EMPTY_PHYSICS_FRAME`, ordine export -> una sola lettura di `engine_memory().buffer` con crescita memoria, `.slice()` esatti, `encodeQueryFilter`, `servePhysicsQuery` su hit/miss/overlap/errore e `lookupCharacterState`)
- Modify: `ts/src/physics-api.ts` (rimozione `PhysicsWasmExports`/`_wasm`/`_init`/`_dispatch`; `PhysicsPort`, `_initPort`, `_dispatchFrames`, tabella stati character applicata prima delle callback, isolamento callback via `WeakSet` con `console.error` una volta per streak, arresto immediato su `_destroyed`, `raycast`/`queryAABB`/`queryCircle` come Promise con `PhysicsQueryOptions`, politica P14 senza fisica)
- Modify: `ts/src/physics-api.test.ts` (riscrittura completa delle 8 iniezioni `_wasm` su `_dispatchFrames` e `_initPort`, test su isolamento callback + streak + `destroy()` dentro callback + crescita `WebAssembly.Memory` in callback + Promise queries e rifiuti assenza fisica + stati character + singolo warning dev)
- Modify: `ts/src/backpressure.ts` (`PHYSICS_ONLY_COMMANDS` per gli opcode 17–46, 48, 49, 51, 52, 57 esclusi 47 e 50; `setAbsentPhysicsHook` e chiamata in `writeCommand`)
- Modify: `ts/src/backpressure.test.ts` (test testuale di congruenza tra `PHYSICS_ONLY_COMMANDS` e il braccio no-op fisico di `crates/hyperion-core/src/command_processor.rs` + test su `setAbsentPhysicsHook`)
- Modify: `ts/src/worker-bridge.ts` (`EngineBridge.takePhysicsFrames` e `physicsQuery`; Mode C cattura `capturePhysicsFrame` dopo `engine_update` fuori da entrambi i rami `count > 0` / `else` in coda FIFO e risponde a `physicsQuery`)
- Modify: `ts/src/worker-bridge.test.ts` (test Mode C con `WebAssembly.Memory` reale senza `.memory`, frame catturato in entrambi i rami `count === 0` e `count > 0`, `physicsQuery` e comportamento innocuo della glue core)
- Modify: `ts/src/hyperion.ts` (`warnedAbsentPhysics` con un solo warning per engine su qualsiasi uso fisico P14; `tick()` nell'ordine `pre-drain -> bridge.tick -> post-drain -> ids.advance` con uscita immediata se `destroyed` durante un drain)
- Modify: `ts/src/hyperion.test.ts` (aggiornamento test `raycast` al rifiuto Promise P14, ordine `drain -> bridge.tick -> drain -> ids.advance`, arresto su `destroy()` nei due drain, singolo warning P14 con esclusione di 47 e 50)
- Modify: `ts/src/index.ts` (export pubblici di `PhysicsPort`, `EMPTY_PHYSICS_FRAME`, `PhysicsFrame`, `PhysicsQueryOptions`, `PhysicsQueryRequest`, `PhysicsQueryResponse`)

**Interfaces:**
- Wire condiviso (`ts/src/physics-wire.ts`):
  - `PhysicsFrame { readonly collisions: ArrayBuffer; readonly contactForces: ArrayBuffer; readonly characters: ArrayBuffer }`
  - `capturePhysicsFrame(glue: PhysicsWireWasm): PhysicsFrame` chiama prima tutti e 6 gli export (`engine_collision_events_count/ptr`, `engine_contact_force_events_count/ptr`, `engine_character_states_count/ptr`), poi legge `glue.engine_memory().buffer` **una volta sola** (se i conteggi non sono tutti 0) e copia con `.slice()` (P4).
  - `encodeQueryFilter(options?: PhysicsQueryOptions)` imposta bit `0` (`1`) per default (esclude sensori) e lo azzera con `includeSensors: true`; bit `1` (`2`) con `groups` impaccato `(filter << 16) | membership >>> 0`; bit `2` (`4`) con `exclude >>> 0`.
  - `servePhysicsQuery(glue: PhysicsWireWasm, query: PhysicsQueryRequest): PhysicsQueryResponse` esegue query e legge il puntatore prima di accedere a `engine_memory().buffer`, incapsulando eventuali eccezioni in `{ ok: false, error }`.
- `PhysicsAPI` (`ts/src/physics-api.ts`):
  - `raycast(ox, oy, dx, dy, maxDist, options?): Promise<RaycastHit | null>`
  - `queryAABB(minX, minY, maxX, maxY, options?): Promise<number[]>`
  - `queryCircle(cx, cy, radius, options?): Promise<number[]>`
  - Nessun metodo di query lancia in modo sincrono: in assenza di fisica (`!hasPhysics` o nessuna porta) notifica P14 e rifiuta la Promise con un `Error` che nomina il build e `physics: '2d'`.
- Politica P14 in assenza di fisica: `PHYSICS_ONLY_COMMANDS` (`17..46, 48, 49, 51, 52, 57`; esclusi `47 SetPhysicsDebugRender` e `50 SetBoundingRadius`), agganciata a `BackpressuredProducer.writeCommand` tramite `setAbsentPhysicsHook` e coordinata in `Hyperion` con un singolo `console.warn` dev per engine.

---

- [ ] **Step 1: Scrivere i test RED (`physics-wire.test.ts`, `physics-api.test.ts`, `backpressure.test.ts`, `worker-bridge.test.ts`, `hyperion.test.ts`)**

1. Creare `ts/src/physics-wire.test.ts` per verificare `EMPTY_PHYSICS_FRAME`, l'ordine delle chiamate prima della lettura singola di `engine_memory().buffer` (con `mem.grow(1)` dentro `engine_character_states_ptr`), la copia isolata tramite `.slice()`, `encodeQueryFilter`, `servePhysicsQuery` e `lookupCharacterState`.
2. Riscrivere `ts/src/physics-api.test.ts` eliminando le 8 iniezioni `_wasm`/`_dispatch` e sostituendole con `_initPort` e `_dispatchFrames`:
   - rifiuto asincrono delle Promise su assenza fisica con nome build e `physics: '2d'`, delega con opzioni e mancato lancio sincrono se la porta lancia o risponde `{ ok: false }`;
   - isolamento delle callback (la seconda callback e gli altri eventi continuano; `console.error` una sola volta per streak e azzeramento dopo un successo; nessun callback viene rimosso);
   - `destroy()` in una callback interrompe il resto del frame e i frame successivi nel batch;
   - crescita reale di `WebAssembly.Memory` dentro una callback completata sulle copie del `PhysicsFrame`;
   - applicazione di `frame.characters` prima delle callback e reset su `EMPTY_PHYSICS_FRAME`;
   - singolo warning P14 su `isGrounded`, `isSlidingDownSlope`, registrazione callback ed `enableEvents`.
3. Aggiungere in `ts/src/backpressure.test.ts` il test testuale tra `PHYSICS_ONLY_COMMANDS` e il braccio no-op di `crates/hyperion-core/src/command_processor.rs` (leggendo i valori dell'enum da `ts/src/ring-buffer.ts` senza indicizzare il `const enum`), più il test su `setAbsentPhysicsHook`.
4. Aggiungere in `ts/src/worker-bridge.test.ts` i test Mode C con `WebAssembly.Memory` reale e **nessuna** proprietà `.memory`, cattura frame FIFO in `count === 0` e `count > 0`, `physicsQuery` su physics vs core, ricordando `vi.stubGlobal('crossOriginIsolated', true)`.
5. Aggiornare `ts/src/hyperion.test.ts`: test `has physics property` al rifiuto Promise, test dell'ordine `drain -> bridge.tick -> drain -> ids.advance` (con `RingBufferProducer`/`BackpressuredProducer` reali così `despawnEntity` avvia la quarantena e l'uscita sensore arriva prima di `entity:released`), test di arresto su `destroy()` nel primo e nel secondo drain, e test P14 del warning unico per engine con esclusione degli opcode `47` e `50`.

Eseguire il RED con Vitest:

```sh
npx --prefix ts vitest run --root ts --no-cache src/physics-wire.test.ts src/physics-api.test.ts src/backpressure.test.ts src/worker-bridge.test.ts src/hyperion.test.ts
```

Atteso (`evidence/t8-red-vitest.txt`): `Test Files  5 failed (5)`, `Tests  7 failed | 216 passed (223)` (fallimento di import in `physics-wire.test.ts`, `physics-api.test.ts`, `worker-bridge.test.ts` + 2 failure in `backpressure.test.ts` + 5 failure in `hyperion.test.ts`).

---

- [ ] **Step 2: Implementare `physics-wire.ts`, aggiornare `PhysicsAPI`, `BackpressuredProducer`, Mode C e facciata `Hyperion`**

1. Creare `ts/src/physics-wire.ts` con `PhysicsFrame`, `EMPTY_PHYSICS_FRAME`, `PhysicsQueryOptions`, `PhysicsQueryRequest`, `PhysicsQueryResponse`, `PhysicsWireWasm`, `capturePhysicsFrame`, `physicsFrameTransferables`, `encodeQueryFilter`, `servePhysicsQuery` e `lookupCharacterState`.
2. Aggiornare `ts/src/backpressure.ts` esportando `PHYSICS_ONLY_COMMANDS` (`17..46, 48, 49, 51, 52, 57`), aggiungendo `setAbsentPhysicsHook` su `BackpressuredProducer` e invocando l'hook in `writeCommand`.
3. Aggiornare `ts/src/physics-api.ts` con `PhysicsPort`, `_initPort`, `_dispatchFrames`, `_invokeSafe` (`WeakSet`), lookup binario su `_characterStates`, query Promise non-sincrone e `_notifyAbsentPhysics` (saltato se `_destroyed` è già `true`).
4. Aggiornare `ts/src/worker-bridge.ts` (`EngineBridge.takePhysicsFrames` / `physicsQuery` e cattura Mode C subito dopo `ticksC.ack(...)`, fuori sia dal ramo `if (count > 0)` che dal ramo `else`).
5. Aggiornare `ts/src/hyperion.ts` con `warnedAbsentPhysics`, installazione dell'hook su `bridge.commandBuffer.setAbsentPhysicsHook?.(...)` in assenza di `physics2d`, e sequenza `tick()`: pre-drain -> `bridge.tick(dt)` -> post-drain -> `ids.advance(...)` con uscita anticipata su `this.destroyed`.
6. Esportare i nuovi simboli/tipi da `ts/src/index.ts`.

---

- [ ] **Step 3: Verifica GREEN completa (`tsc --noEmit` e `vitest`) e mutazione M1–M6**

```sh
./ts/node_modules/.bin/tsc --noEmit -p ts
npx --prefix ts vitest run --root ts --no-cache
```

Output osservato (`evidence/t8-vitest.txt`):
- `tsc --noEmit -p ts`: exit `0` (`0` errori TypeScript).
- `vitest`: `Test Files  118 passed (118)`, `Tests  2288 passed | 7 skipped (2295)`.

Mutazione controllata M1–M6 (`evidence/t8-mutants.sh` -> `6/6 killed`):

| ID | Mutazione iniettata | Comando di verifica | Test che uccidono il mutante |
|---|---|---|---|
| **M1** | `capturePhysicsFrame` legge `engine_memory().buffer` prima delle chiamate count/ptr | `npx --prefix ts vitest run --root ts --no-cache src/physics-wire.test.ts` | `capturePhysicsFrame calls all counts and ptrs before reading engine_memory().buffer once and slices exact sizes` |
| **M2** | `_invokeSafe` esegue la callback senza `try/catch` | `npx --prefix ts vitest run --root ts --no-cache src/physics-api.test.ts` | `a throwing callback does not stop the others and logs console.error once per streak without removal` |
| **M3** | `Hyperion.tick` esegue `ids.advance` prima del secondo `_dispatchFrames` | `npx --prefix ts vitest run --root ts --no-cache src/hyperion.test.ts` | `ticks in exact order: drain -> bridge.tick -> drain -> ids.advance (sensor exit before entity:released)` |
| **M4** | `encodeQueryFilter` azzera il bit `0` anche senza `includeSensors: true` | `npx --prefix ts vitest run --root ts --no-cache src/physics-wire.test.ts` | `encodeQueryFilter sets bit 0 by default, clears it for includeSensors, and packs groups + exclude` |
| **M5** | `warnAbsentPhysics` emette il warning a ogni chiamata anziché una sola volta | `npx --prefix ts vitest run --root ts --no-cache src/hyperion.test.ts` | `P14: core build ignores SetPhysicsDebugRender (47) and emits one dev warning total across all physics uses` |
| **M6** | Opcode `47` (`SetPhysicsDebugRender`) aggiunto a `PHYSICS_ONLY_COMMANDS` | `npx --prefix ts vitest run --root ts --no-cache src/backpressure.test.ts` | `matches the core physics no-op arm in command_processor.rs (incl. 57, excl. 47 and 50)` e `setAbsentPhysicsHook` |

---

- [ ] **Step 4: Commit atomico degli 11 file**

```sh
git add \
  ts/src/backpressure.test.ts \
  ts/src/backpressure.ts \
  ts/src/hyperion.test.ts \
  ts/src/hyperion.ts \
  ts/src/index.ts \
  ts/src/physics-api.test.ts \
  ts/src/physics-api.ts \
  ts/src/physics-wire.test.ts \
  ts/src/physics-wire.ts \
  ts/src/worker-bridge.test.ts \
  ts/src/worker-bridge.ts
git commit -m "feat(8b): physics-wire, PhysicsAPI async/isolata, politica assenza fisica e Mode C"
```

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
fnm exec --using=24 npx --prefix ts vitest run --root ts --no-cache src/pending-requests.test.ts src/engine-worker-runtime.test.ts src/worker-bridge.test.ts src/hyperion.test.ts
```

Atteso (`evidence/t10-red-vitest.txt`): `Test Files  4 failed (4)`, `Tests  6 failed | 131 passed (137)`, `Errors  1 error`.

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

### Task 12: L2: la WASM vera in C, B e A attraverso il nucleo del worker

**Files:**
- Create: `ts/src/real-wasm.fixture.ts` (loader Node secondo il contratto P9: legge i byte `.wasm` e importa il glue con `pathToFileURL` + `/* @vite-ignore */`, chiamando `default({ module_or_path })` una volta; `checkRealWasmFreshness`, `evaluateRealWasmGate`, `requireRealWasmOrSkip` per mtime contro `crates/hyperion-core/src/**/*.rs` e `Cargo.toml` con `HYPERION_REQUIRE_REAL_WASM=1`; `LoopbackWorker` attorno al vero `createEngineWorkerRuntime` con `structuredClone` + trasferimento e consegna `setTimeout(..., 0)` fermata su `terminate()`; stub `RenderWorker` + `LoopbackMessageChannel` per Mode A senza stubbare `self`; `createHeadlessRealEngine` per `C`/`B`/`A` con guida reale di `GameLoop.frame` e `destroyTrackedEngines()` in `afterEach` per `LeakDetector`; `runRawCommandParity` per la parità SoA)
- Create: `ts/src/real-wasm.test.ts` (test RED-first del gate su `ts/wasm*` assenti o stantii rispetto ai `.rs`; `describe.each(['C', 'B', 'A'])` che esegue `checkPhysics` sulla build fisica reale, la caduta nel mondo di default `(0, -9.81)` a `unitsPerMeter: 1` e `physicsConfig` in creazione applicato prima del tick 1 via spostamento al tick 1; parità byte-per-byte dei buffer SoA fra `ts/wasm` e `ts/wasm-physics` reali)
- Modify: `ts/src/wasm-loader.test.ts` (estende la scansione degli import glue in `ts/src` includendo i `.test.ts`, le risalite `(?:\.\.\/)+` e gli import side-effect, fissando la whitelist esatta `['real-wasm.fixture.ts', 'wasm-glue-core.ts', 'wasm-glue-physics.ts']` — P9)

**Interfaces:**
- Contratto loader L2 (P9): `loadNodeRealWasm(build, repoRoot?) -> Promise<InitializedWasm>` (inizializza una volta sola e restituisce `{ glue, output }`; né `createDirectBridge` né `createEngineWorkerRuntime` chiamano mai `default()`).
- Singola variabile di gate L2 (P9): `HYPERION_REQUIRE_REAL_WASM=1` (usata da `preflight --full` dopo aver costruito entrambe le build). Quando assente, una build mancante o più vecchia delle sorgenti Rust fa saltare gli 8 test L2 stampando il motivo (`real-WASM L2 suite skipped: ...`); quando `1`, li fa fallire.

---

- [ ] **Step 1: Scrivere i test RED (`real-wasm.test.ts`) e aggiornare il pin testo in `wasm-loader.test.ts`**

1. Creare `ts/src/real-wasm.test.ts` con:
   - i test del gate (`evaluateRealWasmGate`, `requireRealWasmOrSkip`) su una directory temporanea con timestamp controllati;
   - `describe.skipIf(!runRealTests).each(['C', 'B', 'A'] as const)` per `checkPhysics` end-to-end sulla WASM fisica reale, la caduta nel mondo di default a `(0, -9.81)` e `unitsPerMeter: 100` attivo già al tick 1 (`samples[0].tickCount === 1`, `samples[0].y < -0.1`);
   - il confronto di parità SoA byte-per-byte su `transforms`, `bounds`, `renderMeta`, `texIndices`, `primParams` ed `entityIds` fra `ts/wasm` e `ts/wasm-physics` reali.
2. Eseguire il RED con Vitest:

```sh
npx --prefix ts vitest run --root ts --no-cache src/real-wasm.test.ts
```

Atteso (`evidence/t12-red-vitest.txt`): `Test Files  1 failed (1)` (`Cannot find module './real-wasm.fixture'`).

---

- [ ] **Step 2: Implementare `ts/src/real-wasm.fixture.ts` e aggiornare `ts/src/wasm-loader.test.ts`**

1. Creare `ts/src/real-wasm.fixture.ts` con il loader Node, il controllo mtime, i loopback `LoopbackWorker` (attorno al reale `createEngineWorkerRuntime`, mai `self`), `LoopbackMessageChannel`, `createHeadlessRealEngine` (che pilota `GameLoop.frame` così gli hook `postTick` di `checkPhysics` e dei test di gravità girano in tutti e tre i modi) e `destroyTrackedEngines()`.
2. Aggiornare `ts/src/wasm-loader.test.ts` rimuovendo l'esclusione `.test.ts` e catturando `(?:from\s+|import\s+|import\s*\([^)]*|new\s+URL\s*\(\s*)['"](?:\.\.\/)+wasm(?:-physics)?\/hyperion_core\.js['"]` con whitelist `['real-wasm.fixture.ts', 'wasm-glue-core.ts', 'wasm-glue-physics.ts']`.

---

- [ ] **Step 3: Verifica GREEN obbligatoria (`HYPERION_REQUIRE_REAL_WASM=1`) e mutazione M1–M4**

```sh
./ts/node_modules/.bin/tsc --noEmit -p ts
HYPERION_REQUIRE_REAL_WASM=1 npx --prefix ts vitest run --root ts --no-cache
```

Output osservato (`evidence/t12-vitest.txt`):
- `tsc --noEmit -p ts`: exit `0`.
- `vitest` (`HYPERION_REQUIRE_REAL_WASM=1`): `Test Files  123 passed (123)`, `Tests  2331 passed | 7 skipped (2338)` (`src/real-wasm.test.ts`: `9 passed`, zero skip L2, nessun `EnvironmentTeardownError` da `LeakDetector`).

Mutazione controllata M1–M4 (`evidence/t12-mutants.sh` -> `4/4 killed`):

| ID | Mutazione iniettata | Comando di verifica | Test che uccidono il mutante |
|---|---|---|---|
| **M1** | `engine-worker-runtime.ts` omette `physics` su `renderState.entityCount === 0` | `HYPERION_REQUIRE_REAL_WASM=1 npx --prefix ts vitest run --root ts --no-cache src/real-wasm.test.ts -t "Mode C\|Mode B\|Mode A"` | `Mode C` resta verde; `Mode B` e `Mode A` falliscono in `checkPhysics` (`Gravity and units` / `Empty world`) |
| **M2** | `crates/hyperion-core/src/lib.rs` reso più recente di `ts/wasm*` via `touch` | `npx --prefix ts vitest run --root ts --no-cache --reporter=verbose src/real-wasm.test.ts` (senza e con `HYPERION_REQUIRE_REAL_WASM=1`) | Senza variabile stampa `real-WASM L2 suite skipped:` e `8 skipped`; con `HYPERION_REQUIRE_REAL_WASM=1` fallisce |
| **M3** | Segno della gravità di default invertito in `ts/src/types.ts` (`+9.81 * unitsPerMeter`) | `HYPERION_REQUIRE_REAL_WASM=1 npx --prefix ts vitest run --root ts --no-cache src/real-wasm.test.ts -t "applies default y-up world"` | `applies default y-up world (0, -9.81) at unitsPerMeter 1...` in `Mode C/B/A` |
| **M4** | Import non autorizzato `import '../wasm/hyperion_core.js'` in `ts/src/demo/physics-flag.ts` | `npx --prefix ts vitest run --root ts --no-cache src/wasm-loader.test.ts` | `allows only wasm-glue-core.ts, wasm-glue-physics.ts and real-wasm.fixture.ts to load ts/wasm* glues in ts/src` |

---

- [ ] **Step 4: Commit atomico dei 3 file**

```sh
git add \
  ts/src/real-wasm.fixture.ts \
  ts/src/real-wasm.test.ts \
  ts/src/wasm-loader.test.ts
git commit -m "feat(8b): test L2 su WASM reale in Mode C, B e A attraverso il nucleo del worker"
```

### Task 13: Gli strumenti: gate della build fisica, `preflight --full`, hook e skill `/gpu-check`

**Files:**
- Create: `scripts/check-wasm-exports.mjs` (`validateWasmExports`, `checkPhysicsSizeBytes`, `runCli`: importa nativamente in Node 24 la sola fonte P4 `ts/src/physics-exports.ts`, controlla con `WebAssembly.Module.exports` che `ts/wasm-physics` abbia tutti e 12 gli export fisici e nessun export `dev-tools`/`physics-debug`, e che `ts/wasm` non abbia alcun export fisico di collegamento)
- Create: `ts/src/check-wasm-exports.test.ts` (test RED-first su set validi core/physics, violazioni singole su export mancante/inquinante/debug, fixture incompressibile sopra `409 600 B` gz, script npm e chiave `'Physics'` di `tab-runner.js`)
- Modify: `ts/package.json` (aggiunge `check:wasm-size:physics` a limite `409600` B gz e `check:wasm-exports`)
- Modify: `scripts/preflight.sh` (modalità senza flag invariata; in `--full` sposta `build:wasm:release`, `check:wasm-size`, `build:wasm:physics:release`, `check:wasm-size:physics` e `check:wasm-exports` **prima** di `tsc` e `vitest`, impone `HYPERION_REQUIRE_REAL_WASM=1` su `npm test`, esegue `npm run build` e verifica che `ts/dist/assets/` contenga entrambi i binari `.wasm` distinti per dimensione)
- Modify: `.claude/hooks/guard-stale-wasm.sh` (riscritto compatibile POSIX `sh`: controlla sia `ts/wasm` sia `ts/wasm-physics`, avvisa su `ts/wasm-physics` mancante solo quando l'URL contiene `physics` e sempre quando è più vecchio dei sorgenti Rust; rimossa la frase obsoleta sull'assenza della fisica nel harness)
- Create: `.claude/hooks/tests/guard-stale-wasm.test.sh` (suite ermetica POSIX sotto `sh`, `dash` se presente, e `bash`: 6 scenari per shell su core mancante/stantio, physics mancante con/senza `?physics`, physics stantia, entrambi freschi e assenza della nota obsoleta)
- Modify: `.claude/skills/gpu-check/scripts/gpu-infra.sh` (`root_notes` segnala anche `ts/wasm-physics` mancante o stantio)
- Modify: `.claude/skills/gpu-check/scripts/tab-runner.js` (`KEYS` aggiunge `'Physics': 'physics'`)
- Modify: `.claude/skills/gpu-check/SKILL.md` (aggiorna §1, §4, §7 e `Report`: `?physics` su B `69/5/4`, C `70/4/4`, A `26/48/4` di 78 + `?physics&bench`; pagina di default invariata a 68 check; `"physics NOT covered"` solo quando `?physics` viene saltata)

**Interfaces:**
- Limite build fisica (`ts/package.json` / `scripts/check-wasm-exports.mjs`): `PHYSICS_WASM_MAX_GZIP_BYTES = 409_600` (`400 KiB` gzip livello default `zlib.gzipSync`).
- Ordine `scripts/preflight.sh --full` (P9): Rust 4 configurazioni + clippy -> `build:wasm:release` -> `check:wasm-size` -> `build:wasm:physics:release` -> `check:wasm-size:physics` -> `check:wasm-exports` -> `tsc --noEmit` -> `HYPERION_REQUIRE_REAL_WASM=1 npm test` -> `npm run build` + verifica 2 `.wasm` in `ts/dist/assets/` -> coerenza protocollo (`58 = 58`).

---

- [ ] **Step 1: Scrivere il test RED (`ts/src/check-wasm-exports.test.ts`) e catturare `t13-red-vitest.txt`**

1. Creare `ts/src/check-wasm-exports.test.ts` per verificare `validateWasmExports`, `checkPhysicsSizeBytes`, gli script npm in `ts/package.json` e la voce `'Physics': 'physics'` in `tab-runner.js`.
2. Eseguire il RED con Vitest:

```sh
fnm exec --using=24 npx --prefix ts vitest run --root ts --no-cache src/check-wasm-exports.test.ts
```

Atteso (`evidence/t13-red-vitest.txt`): `Test Files  1 failed (1)` (`Cannot find module '../../scripts/check-wasm-exports.mjs'`).

---

- [ ] **Step 2: Implementare script, gate `package.json`, `preflight --full`, hook WASM + test ermetico e `/gpu-check`**

1. Creare `scripts/check-wasm-exports.mjs` importando `PHYSICS_EXPORTS`, `DEV_TOOLS_EXPORT` e `PHYSICS_DEBUG_EXPORT` da `../ts/src/physics-exports.ts` (compatibile Node 24 native type-stripping).
2. Aggiungere `check:wasm-size:physics` e `check:wasm-exports` in `ts/package.json`.
3. Aggiornare `scripts/preflight.sh` mantenendo intatto il percorso base senza `--full` e portando le due build release + gate prima di `tsc`/`vitest` e `npm run build` in `--full`.
4. Aggiornare `.claude/hooks/guard-stale-wasm.sh` (POSIX `sh`, compatibile anche con `dash`/macOS `bash 3.2`) e creare `.claude/hooks/tests/guard-stale-wasm.test.sh` (`chmod +x`).
5. Aggiornare `.claude/skills/gpu-check/scripts/gpu-infra.sh`, `.claude/skills/gpu-check/scripts/tab-runner.js` e `.claude/skills/gpu-check/SKILL.md`.

---

- [ ] **Step 3: Verifica GREEN completa (`guard-stale-wasm.test.sh`, `scripts/preflight.sh --full`) e mutazione M1–M4**

```sh
sh .claude/hooks/tests/guard-stale-wasm.test.sh
bash .claude/hooks/tests/guard-stale-wasm.test.sh
fnm exec --using=24 bash scripts/preflight.sh --full
```

Output osservato nello specchio (`evidence/t13-hook-test.txt` e `evidence/t13-preflight-full.txt`, con `HYPERION_REQUIRE_REAL_WASM=1`):
- `guard-stale-wasm.test.sh`: `shells=[ sh bash] cases=12 failures=0` (`dash` non installato sull'host Linux).
- Rust: `225/270` (no feat), `307/428` (`physics-2d`), `256/306` (`dev-tools`), `353/490` (`--all-features`); `cargo clippy --all-features --all-targets -- -D warnings`: `0` warning.
- `check:wasm-size`: `Raw: 200097 (195KB)`, `Gzipped: 70825 (69KB)`, `PASS`.
- `check:wasm-size:physics`: `Physics Raw: 876240 (856KB)`, `Physics Gzipped: 340733 (333KB)`, `PASS`.
- `check:wasm-exports`: `PASS: core=52 exports (0 physics wiring), physics=67 exports (all 12 wiring, release-only)`.
- `tsc --noEmit`: exit `0`.
- `vitest` (`HYPERION_REQUIRE_REAL_WASM=1`): `Test Files  124 passed (124)`, `Tests  2336 passed | 7 skipped (2343)`.
- `vite build`: exit `0` in `1.19s`, `dist .wasm: [ 'hyperion_core_bg-BttrQ7IB.wasm', 'hyperion_core_bg-D4PshBwl.wasm' ]`.
- Coerenza protocollo: `Rust=58  TypeScript=58  OK`.

Mutazione controllata M1–M4 (`evidence/t13-mutants.sh` -> `4/4 killed`):

| ID | Mutazione iniettata | Comando di verifica | Test che uccidono il mutante |
|---|---|---|---|
| **M1** | `PHYSICS_WASM_MAX_GZIP_BYTES` alzato a `4_096_000` in `scripts/check-wasm-exports.mjs` | `npx --prefix ts vitest run --root ts --no-cache src/check-wasm-exports.test.ts` | `rejects incompressible physics fixtures above 409,600 B gzip while keeping 409,600 as limit` |
| **M2** | `validateWasmExports` salta `if (coreSet.has(name))` | `npx --prefix ts vitest run --root ts --no-cache src/check-wasm-exports.test.ts` | `rejects a core build containing any physics wiring export` |
| **M3** | `guard-stale-wasm.sh` ignora `url_has_physics = 1` su `ts/wasm-physics` mancante | `sh .claude/hooks/tests/guard-stale-wasm.test.sh` | caso `fresh-core-missing-physics-url` (fallisce sotto `sh` e `bash`) |
| **M4** | `tab-runner.js` rimuove `'Physics': 'physics'` da `KEYS` | `npx --prefix ts vitest run --root ts --no-cache src/check-wasm-exports.test.ts` | `registers Physics tab in tab-runner KEYS and check:wasm-size:physics / check:wasm-exports in package.json` |

---

- [ ] **Step 4: Commit atomico dei 9 file**

```sh
git add \
  .claude/hooks/guard-stale-wasm.sh \
  .claude/hooks/tests/guard-stale-wasm.test.sh \
  .claude/skills/gpu-check/SKILL.md \
  .claude/skills/gpu-check/scripts/gpu-infra.sh \
  .claude/skills/gpu-check/scripts/tab-runner.js \
  scripts/check-wasm-exports.mjs \
  scripts/preflight.sh \
  ts/package.json \
  ts/src/check-wasm-exports.test.ts
git commit -m "build(8b): gate build fisica, check export, preflight --full, hook WASM stantia e /gpu-check"
```

### Task 14: Documenti

> Eseguito dopo il Task 13 in un solo commit docs (`fix`/`docs(8b)`). Le note P1 di `hyperion-masterplan.md` (§16.6 `:825` e riga rischi `:1007`) e la gravità di default in `CLAUDE.md:542` sono già nel Task 4. **Regola lingua (`AGENTS.md`):** i documenti già in inglese restano in inglese; `CLAUDE.md`, agent e skill restano in inglese. I conteggi numerici finali spettano al Task 18.

- [ ] **Step 1: Aggiornare `CLAUDE.md` (in inglese)**
  - Build & Test Commands (`:52-58`): aggiungere `check:wasm-size:physics` (limite `409 600 B` / `400 KiB` gzip) e `check:wasm-exports`.
  - Architecture Rust (`:177-182`): aggiornare `lib.rs` (export `engine_character_states_count`/`_ptr` e firme filtrate raycast/overlap a `8`/`7`/`6` arg), `engine.rs` (`PhysicsConfig`, `SetGravity` 57, `refill_character_states`, `resolve_query_filter`), `ring_buffer.rs` (`58` varianti `0..57`, chiusura a `SetGravity(57)`), `physics.rs` (`collider_to_entity: HashMap`, `removed_colliders`, flag `removed`, `frame_character_states`, query filtrate, `PhysicsConfig`) e `physics_commands.rs` (conteggio aggiornato dei comandi live-body).
  - Architecture TypeScript (`:193-242`): aggiungere `wasm-loader.ts`, `wasm-glue-core.ts`, `wasm-glue-physics.ts`, `physics-exports.ts`, `physics-wire.ts`, `engine-worker-runtime.ts`, `pending-requests.ts`, `demo/physics-flag.ts` e `demo/physics.ts`; aggiornare `hyperion.ts` (`create({ physics, physicsConfig })`, `wasmFeatures`, `WasmBuildError`), `types.ts` (`PhysicsConfig`, `WasmBuildError`, `WorkerStartError`, `WasmFeatures`), `index.ts` (nuovi export), `main.ts` (`11` sezioni / `?physics`), `ring-buffer.ts` (`58` varianti) e `backpressure.ts` (`37` metodi fisici del produttore, `ENGINE_LEVEL_COMMANDS` e `PHYSICS_ONLY_COMMANDS` inclusivi di `SetGravity`/57).
  - Riga `physics-api.ts`: query come Promise con `PhysicsQueryOptions` (`includeSensors`, `groups`, `exclude`), `PhysicsFrame`, `removed` su callback/eventi, `setGravity(x, y)`, isolamento callback, politica P14 senza fisica; correggere i nomi reali dei metodi joint (`setJointMotor`/`setJointLimits`/`setSpringParams`/`setJointAnchorA`/`setJointAnchorB`/`removeJoint`, chiudendo `docs/plans/2026-09-27-open-items-round-plan.md` §4 `:334`).
  - Riga `worker-bridge.ts` (`:240` a `b60ba08`): precisare che i soli input per il renderer viaggiano **dentro** `renderState`, mentre `seq`, `tickCount` e `physics` (`PhysicsFrame`) viaggiano **accanto** a `renderState` su `tick-done` e non entrano mai nel Render Worker (P17).
  - Riga `engine-worker.ts` (`:242`): guscio attorno a `createEngineWorkerRuntime`.
  - Sezione Gotchas:
    - `?physics` carica `ts/wasm-physics` tramite `Hyperion.create({ physics: '2d' })`, default `'false'` su `ts/wasm` (`:479`);
    - `CommandTypes` fisici diventano `17-52` più `57` (`37` comandi, `:535` e `:552`), `MAX_COMMAND_TYPE` `58` (`:591`), `ENGINE_LEVEL_COMMANDS` include `SetGravity` (`57`, sentinel entity `0`, `:634`), e `PHYSICS_ONLY_COMMANDS` legato al braccio no-op di `command_processor.rs`;
    - `HyperionCollisionEvent` (`:568`): `12` byte `#[repr(C)]` con byte `10` = `removed: u8` e byte `11` = `_pad: u8`;
    - `guard-stale-wasm.sh` (`:701`): controlla entrambe le build `ts/wasm` e `ts/wasm-physics`;
    - riscrivere il gotcha "`JointHandle` is opaque branded type" sull'interfaccia `{ __brand, _jointId, _entityA }` (`ts/src/physics-api.ts:4-8`, chiudendo §4 `:395`);
    - documentare `collider_to_entity: HashMap<ColliderHandle, u32>` + `removed_colliders`, tipi di collisione cinematici sui soli sensori, soglia contact-force `0` (strict `>`), mondo di default y-up `unitsPerMeter = 1` / `(0, -9.81)` (`physicsConfig`), e requisito delle due build WASM per `npm --prefix ts run build` / `preflight.sh --full`.
  - Stato prose (`:764-768`), riga Implementation Status per Step 8b (`:786-820`) e voce `docs/plans/2026-12-05-step8b-physics-api-wiring-plan.md` in `## Documentation` (`:846`).
- [ ] **Step 2: Aggiornare `hyperion-masterplan.md`, `PROJECT_ARCHITECTURE.md`, `docs/deployment-guide.md` e i design Phase 15c/15e**
  - `hyperion-masterplan.md`: marcare lo schizzo del §16.7 (`:829-840`) come **superato nel suo insieme** (in italiano, nota P15 senza riscrivere le righe dello schizzo: la API reale usa `EntityHandle` fluente, callback posizionali `PhysicsAPI` e query `Promise`; rimando a `docs/plans/2026-09-27-open-items-round-plan.md` §2 Passo 8b).
  - `PROJECT_ARCHITECTURE.md`: aggiungere una sezione dedicata alla fisica (`## 28. ...`, oggi assente nel documento) che documenti `PhysicsConfig`, mappa collider full-handle + `removed`, trasporto `PhysicsFrame` nei modi A/B/C e query filtrate.
  - `docs/deployment-guide.md` (**inglese**): documentare entrambe le build (`ts/wasm` core e `ts/wasm-physics` physics) e il requisito per `vite build` con worker ESM (`format: 'es'`).
  - `docs/plans/2026-03-07-phase15c-events-queries-design.md` e `docs/plans/2026-03-20-phase15e-character-controller-design.md` (**inglese**): aggiungere una nota datata (`Note (2026-12-05, Step 8b)`) nei punti in cui il trasporto reale differisce dagli schizzi iniziali (`PhysicsFrame` su `tick-done`, query `Promise` con filtri, tabella ordinata `engine_character_states_*`).
- [ ] **Step 3: Aggiornare i tre agent e il §4 del piano del giro**
  - `.claude/agents/physics-integration-checker.md`: `HashMap<ColliderHandle, u32>` + `removed_colliders`, `removed`, sensori cinematici, `PhysicsConfig`, `SetGravity` (`57`), tabella `engine_character_states_*`, filtri query.
  - `.claude/agents/protocol-sync-checker.md`: `SetGravity = 57`, `MAX_COMMAND_TYPE = 58`, `ENGINE_LEVEL_COMMANDS`, layout byte di `PhysicsFrame` / eventi (`HyperionCollisionEvent` 12B con `removed` al byte 10, `HyperionContactForceEvent` 20B, `characterStates` coppie `[id, bits]`), tabella canonica messaggi worker (`engine-worker-runtime.ts`), confini P17 Mode A, e aggiornamento del punto 5 (`:16`) verso `physics-exports.ts`, `wasm-loader.ts`, `physics-wire.ts` ed `engine-worker-runtime.ts`.
  - `.claude/agents/harness-check-auditor.md`: `physicsFlag`, `WasmBuildError` su overlay senza ripiego, tab `'Physics'` da 10 check, regola `?physics&bench`.
  - `docs/plans/2026-09-27-open-items-round-plan.md` §4 (sotto la voce Passo 8b):
    - chiudere le due voci preesistenti sui nomi dei joint (`:334`) e su `JointHandle` (`:395`);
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
- [ ] **Step 3: Gamba `17b` (`?physics` su `:release` in B, C, A):** `wasmFeatures { physics2d: true, devTools: false, physicsDebug: false }`, 11 tab con `'Physics'` ultimo, totali di 78 (`B 69/5/4`, `C 70/4/4`, `A 26/48/4`), nel tab `'Physics'` `9` pass + `1` skip (`'Physics debug lines'`), eseguire `tab-runner.js` (che lascia `.tab.active` su `'Physics'` e popola `window.__tabsOut`), poi `tab-details.js` (non clicca; cattura i dettagli di `'Physics'` + `window.__tabsOut`), confrontare i 10 tab condivisi contro la base con `fnm exec --using=24 node docs/plans/assets/2026-12-05-step8b/tools/step8b-compare.mjs tabs <run.json> <base.json>` (`step8b-compare.mjs tabs` ignora `'Physics'` come `extraRun` e confronta solo `summary`/`failed`/`pending`), console pulita.
- [ ] **Step 4: Gamba `17d` (`?physics&bench` in B, C):** 10 tab, nessun tab `'Physics'`, `wasmFeatures.physics2d === true`, stesse opzioni di `?physics`, M4 `capture.js`/`compare.mjs` contro base passo 8 (`0` differenze in B e C). Poi `gpu-infra.sh down`.
- [ ] **Step 5: Gamba `17c` (`build:wasm:physics:dev`, tab `'Physics'` da solo su B, C, A):** avviare `gpu-infra.sh up`, verificare `wasmFeatures { physics2d: true, devTools: true, physicsDebug: true }` ed eseguire solo il tab `'Physics'` (`window.__tabsOnly = ['Physics']`): `10/10 pass` incluso `'Physics debug lines'`. Poi `gpu-infra.sh down`, ricostruire `build:wasm:physics:release` (verificando SHA identico a `17b`).
- [ ] **Step 6: Gamba `17e` (bundle di produzione `vite preview` su B e A):** `fnm exec --using=24 npm --prefix ts run build`, `fnm exec --using=24 npx --prefix ts vite preview ts --strictPort --port 4173` (COOP/COEP da `ts/vite.config.ts`), verificare tramite `wasm-requests.js` + `list_network_requests` che `/` scarichi solo il binario core e `/?physics` solo quello fisico, catturare il tab `'Physics'` con `prod-tab.js` (default `{ label: 'Physics', checks: 10 }`) e confrontare gli status con `17b` via `fnm exec --using=24 node docs/plans/assets/2026-12-05-step8b/tools/step8b-compare.mjs checks <prod-tab.json> <17b-tab-details.json>` (annotando `hasDevFacade: false` nel verdetto).
- [ ] **Step 7: Gamba `17f` (negativa su `?physics&mode=B` con `ts/wasm-physics` spostata altrove):** `gpu-infra.sh down`, spostare `ts/wasm-physics` fuori albero, `up` (verifica `root_notes`), navigare `?physics&mode=B`, eseguire `overlay-read.js` come **prima** chiamata `evaluate_script` dopo la navigazione (polling fino a `12 000 ms`, campo `load` lowercase), verificando `WasmBuildError`, `physics`, `load`, `build:wasm:physics`, `tabs: 0`, `hasEngine: false` (`window.__hyperion` assente), nessun log WebGPU adapter (`WasmBuildError` esce prima di `createRenderer`), nessun `Mode: [ABC]` né hang; poi `down`, ripristinare `ts/wasm-physics` verificando `sha256` uguale a `17b`, e `up` / `down` finale pulito.

### Task 18: Numeri, auditor, review finale, merge, memoria, rapporto

- [ ] **Step 1: Ricontare con i comandi reali e aggiornare `CLAUDE.md`, `SKILL.md` e piano del giro:**
  - Rust lib/totali (`cargo test -p hyperion-core` con nessuna feature, `physics-2d`, `dev-tools`, `--all-features`, più conteggi `--lib` per modulo con l'uno-liner `awk` di `CLAUDE.md`) e conteggi `verify_*`;
  - Vitest totale (`Test Files`, `Tests`, `skipped`) + `HYPERION_REQUIRE_REAL_WASM=1` + conteggi per file citati da `CLAUDE.md` (`hyperion.test.ts`, `backpressure.test.ts`, `entity-handle.test.ts`, `physics-api.test.ts`, `cull-pass.test.ts`, `lighting-api.test.ts`, `worker-bridge.test.ts`, `wasm-loader.test.ts`, `real-wasm.test.ts`, `physics.test.ts`, `physics-flag.test.ts`, `check-wasm-exports.test.ts`);
  - Export/dimensioni gz WASM, `MAX_COMMAND_TYPE = 58`, `58` varianti `CommandType`, `37` metodi fisici del produttore, conteggi harness 68 vs 78.
- [ ] **Step 2: Auditor `CLAUDE.md` e review finale a due sedi:** lanciare un subagente `research` con `.claude/agents/claude-md-auditor.md` come brief su `git diff <Task 0 base>..HEAD`, più review finale a due sedi (sede 1: codice e piano; sede 2: verifica numerica documenti vs artefatti e clausole C1–C6 del criterio d'uscita). Applicare eventuali correzioni (`docs(8b): …`).
- [ ] **Step 3: `fnm exec --using=24 bash scripts/preflight.sh --full` finale verde su albero pulito.**
- [ ] **Step 4: Merge `--no-ff` su `master` e push (autonomia del giro, `AGENTS.md`):**
  ```sh
  git checkout master
  git merge --no-ff feat/step8b-physics-wiring -m "Merge branch 'feat/step8b-physics-wiring'"
  git push origin master   # timeout 2 minuti; se pende, fermare e chiedere al proprietario
  ```
- [ ] **Step 5: Aggiornare copia memoria e stato del piano del giro:**
  - `docs/plans/2026-09-27-open-items-round-plan.md` (§3 riga `8b` → `fatto`; §4 Passo 8b chiuso con SHA del merge e gambe GPU; elenco `8c → 10 → 9`);
  - `docs/handoff/claude-memory/{MEMORY.md,open-items-round-2026-09-27.md,round-pending-decisions.md}` (aggiornare copia nel repo, `handoff §1.6`).
- [ ] **Step 6: Rapporto finale in italiano al proprietario,** che nomina **per prime le due deviazioni dal masterplan**:
  1. **Deviazione P1 (§16.6 e riga 1007):** mondo fisico di default y-up a `unitsPerMeter = 1` e gravità `(0, -9.81)` (al posto di `length_unit = 100` in pixel space e dell'assert in debug);
  2. **Deviazione P15 (§16.7):** schizzo API del §16.7 marcato superato nel suo insieme;
  seguito da: risultati per modo (`C`, `B`, `A`), stato dei 10 check in `'Physics'`, esiti leg GPU `17a`–`17f`, voci registrate in §4 (inclusa **P16** per il passo 10) e SHA del merge.

## Rischi e punti aperti

1. **Temporizzazione Mode A/B nel tab `'Physics'`:** le attese devono misurare `tickCount` (con contatore `postTick` di riserva e barriera `queryAABB` quando `entityCount === 0` in Mode A, perché `worker-bridge.ts:272` scarta lo stato a 0 entità); a `unitsPerMeter = 1` Rapier addormenta sotto `0.4 u/s` per `2 s` (P11) e distanza di predizione `0.002 u`.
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
