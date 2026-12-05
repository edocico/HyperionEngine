# Passo 8b del giro — la PhysicsAPI collegata alla WASM: piano di implementazione

> **Per chi esegue:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development (consigliato, col workflow salvato `sdd-tasks`) oppure superpowers:executing-plans, un task alla volta. Gli step usano le checkbox (`- [ ]`).

HEAD `b60ba08` (master, pulito), 2026-12-05. Branch `feat/step8b-physics-wiring`, base: il commit di questo piano e del record delle sue decisioni nel §2 del piano del giro, su master (Task 0, Step 0). Ogni `file:riga` è verificato a quel HEAD; dopo un task, le righe dei task successivi si ritrovano col testo citato.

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
- **I test Rust.** 13 test (misurati nello specchio) passano a un mondo in pixel esplicito o si adattano.
- **Il preflight.** `preflight --full` costruisce le due build prima di `tsc`, misura entrambe, controlla gli export e impacchetta.

**Tech stack:** Rust 1.97.1 e Rapier2D 0.34 (feature `physics-2d`), TypeScript, Vite 6 e vitest 4 (Node 24), wasm-pack 0.14.0 (wasm-bindgen `--target web`), `wasm-opt` di binaryen, WebGPU (Chrome su Metal, M2 Pro), `chrome-devtools-gpu`, i workflow `sdd-tasks`, `gpu-leg` e `adversarial-review`.

**Decisioni del proprietario, da non richiedere** (piano del giro: §3 riga 8b, `:106`; l'ordine, `:89`; la delega, `:71`):

- **Il passo:** `PhysicsAPI._init(wasm)` non ha chiamanti, quindi nel facade reale eventi di collisione, `raycast`, `queryAABB`/`queryCircle` e `isGrounded` non fanno nulla. In Mode C basta collegarla; in Mode A e B la WASM è nel worker e serve un protocollo nel bridge, per gli eventi e per le query. Le tre domande della riga le ha decise il controller (sotto): la forma delle query in A e B; come un'app e l'harness ottengono la build fisica; la correzione di `collider_handle_to_entity`.
- **Criterio d'uscita:** «Test sul collegamento in ogni modo; un check nell'harness con la build fisica (oggi l'harness carica `ts/wasm` senza `physics-2d`)».
- **Ordine del giro:** 6 → 7 → 8 → 8b → 8c → 10 → 9. La Mode A torna al passo 10, e lì va proposto il suo ripiego dopo il trasferimento della tela (P16); Safari va al passo 9.
- **La quarantena degli id** (passo 1b, `docs/plans/2026-09-27-id-reuse-design.md:55`): il rilascio avviene dopo `_dispatch`, perché l'ultima uscita di un sensore nomina l'entità vecchia.
- **La delega** (2026-10-14): «le decisioni prendile tu dopo un'accurata analisi dei pro e contro; dobbiamo puntare al miglior prodotto possibile, con la qualità migliore che riusciamo ad ottenere». Il proprietario può ribaltare ogni scelta.
- **Il masterplan è l'autorità:** ogni deviazione si registra, e il rapporto la nomina per prima. In questo passo sono due: le unità di default (decisione 4) e lo schizzo del §16.7 (decisione 1).

**Decisioni del controller** (2026-12-05, su delega). Le ha preparate il pannello `wf_8a4584d0-dca`: tre lenti e un giudice per forca, poi un critico di coerenza, i cui 17 problemi (P1-P17) e 5 punti aperti (U1-U5) il controller ha deciso uno per uno. Il record è nel §2 del piano del giro (Task 0, Step 0); opzioni, pro e contro sono nell'ultima sezione di questo piano.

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

**Prototipi** (in uno specchio di `b60ba08`, fuori dal repo, un commit per task): ogni RED, GREEN e mutante dei Task 1-13 lo ha eseguito il suo autore, nell'ordine dei task, sul codice dei task precedenti. I conteggi che il piano cita sono misurati lì. Nessuna gamba GPU è stata eseguita: le esegue tutte il Task 17.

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
- **`PendingRequests`, una politica per tipo** (P5). A `destroy()` le query rifiutano con `DOMException` `'AbortError'`, mentre `getStateHash` risolve `null`. Dopo `ready`, in `fail()`, vale la stessa politica. Le risposte tardive si ignorano per id.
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
- **Lingua:** `docs/` in italiano; codice, commenti, JSDoc, nomi dei test, JSON, CLAUDE.md, agent e skill in inglese. Commit `<tipo>(8b): <descrizione in italiano>`, riga vuota, `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- **Comandi** (dalla radice):
  - vitest: `npx --prefix ts vitest run --root ts src/<path>.test.ts` e `npm --prefix ts test`;
  - tipi: `npx --prefix ts tsc --noEmit -p ts 2>&1 | grep -v "wasm/hyperion_core"`;
  - Rust: `cargo test -p hyperion-core [--features …] [--lib …]` e `cargo clippy -p hyperion-core --all-features --all-targets -- -D warnings`;
  - WASM: `npm --prefix ts run build:wasm` e `build:wasm:physics` (anche `:release`, `:dev`); il bundle `npm --prefix ts run build`;
  - preflight: `scripts/preflight.sh [--full]`; i test dei hook: `sh .claude/hooks/tests/<hook>.test.sh`;
  - mai `grep -P`, mai `rm -rf`; gli URL con `?` vanno tra virgolette.
- **GPU (Mac):**
  - skill `/gpu-check`, solo `chrome-devtools-gpu`. La riga dell'adapter è `[Hyperion] WebGPU adapter: apple / metal-3 / 0x0000, subgroups 32-32`; finestra 1200×689 CSS a dpr 2 (tela 1960×1248).
  - `sh .claude/skills/gpu-check/scripts/gpu-infra.sh up` e `… down` (stesso `TMPDIR`). Nessuna modifica al checkout mentre Vite gira; tra le varianti della build fisica si ricostruisce con l'infrastruttura giù.
  - Le build sono a HEAD prima di ogni gamba: `build:wasm` e `build:wasm:physics:release` (`:dev` solo per la 17c, poi di nuovo `:release`). Si registrano `shasum -a 256` di ogni binario e i `wasmFeatures` della pagina.
  - Ogni sessione è una gamba di `gpu-leg`, coi passi e le aspettative nello spazio SDD (`task-17<x>-steps.md` e `task-17<x>-expectations.md`). Le evidenze vanno in `docs/plans/assets/2026-12-05-step8b/`; i verdetti in `legs/task-17<x>-result.json`, coi percorsi locali sostituiti da `<repo>`, `~` e `<tmp>`, più un `legs/README.md`.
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

I Task 1-13 girano con `sdd-tasks` in tre tornate: 1-6, 7-10, 11-13. Gli step GPU sono del controller, tutti nel Task 17, dopo la review.
