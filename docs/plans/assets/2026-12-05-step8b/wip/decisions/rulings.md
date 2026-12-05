The coherence critic found 17 problems (P1-P17, in its order) and 5 undecided items (U1-U5). The controller ruled on each one below. Where a ruling and a verdict differ, **the ruling wins**. The judges' Italian `recordIt` texts are superseded by the final round-plan §2 record at the end of this section. The plan's closing section "Sotto-decisioni…" and Task 0 Step 0 use THAT record, phrased for the plan, never a judge's `recordIt`.

### P1 — Default world units: keep unitsPerMeter 1, as an EXPLICIT deviation from the masterplan

**Ruling.** Keep q4's defaults: y-up, `unitsPerMeter` 1, gravity (0, −9.81 × unitsPerMeter). Record them as a deviation from `hyperion-masterplan.md` §16.6 (:825) and its risk row (:1007), never as compliance. q4's sentence "§16.6 stays true for a pixel world" is withdrawn as a compliance claim.

**Why.** All points were verified by the controller at b60ba08.
- **The masterplan's premise does not hold for the default world.** Its mandatory `length_unit = 100` rests on "pixel space", and the engine's default world is not a pixel world:
  - the default camera is 20 world units tall (`ts/src/hyperion.ts:626` `setOrthographic(20 * aspect, 20)`; `ts/src/render-worker.ts:41`, `:66`);
  - the demo's sprites are about 1 unit.
- **Rapier 0.34 scales two margins with `length_unit`:**
  - the prediction distance is `normalized_prediction_distance` 0.002 × length_unit (`rapier2d-0.34.0/src/dynamics/integration_parameters.rs:297-299`, default `:321`);
  - the sleep threshold is `normalized_linear_threshold` 0.4 × length_unit units/s (`rigid_body_components.rs:1226-1228`, applied at `:1318`), held for `time_until_sleep` 2 s (`:1237-1239`).
- **At length_unit 100 the default view behaves badly:**
  - a body crossing two default views per second (under 40 u/s) falls asleep after 2 s;
  - the prediction distance is 0.2 units, a fifth of a typical sprite;
  - with gravity −981 u/s² (the phase-15 design's pixel default, `docs/plans/2026-03-07-phase15-physics-rapier2d-design.md:647-650`) a body falls through the whole view in 0.2 s.
- **Today's default (0, +980) falls UP** in the y-up view (`crates/hyperion-core/src/physics.rs:299-307`; `CLAUDE.md:542`).
- **A pixel world is still one option away.** `physicsConfig: { unitsPerMeter: 100 }` gives exactly the masterplan's and the phase-15 design's numbers: length_unit 100 and gravity (0, −981). The docs say so.

**In the same commit (the PhysicsConfig commit, see U1):**
1. **Annotate the masterplan.** Add an Italian note to §16.6 (:825) and to the risk row (:1007): the default is unitsPerMeter 1, for the unit world of the default camera; a pixel world passes `physicsConfig: { unitsPerMeter: 100 }`; see round plan §2, step 8b. The wording is the plan's.
2. **Replace the mandated debug assert with validation in every build.**
   - Rust: `configure_physics` returns false and changes nothing for a non-finite gravity, or for a unitsPerMeter that is non-finite or ≤ 0. `SetGravity` and the restore validate the same way.
   - TS: `validateConfig` throws on the same inputs.
3. **Rewrite `CLAUDE.md:542`**, the "documented default gravity (0, +980)" sentence of the character-controller bullet.
4. **Add the compatibility sentence.** Scenes and command tapes that rely on the default physics world behave differently from 8b on: bodies fall down, and at another scale. Snapshots carry their own gravity and length_unit (`physics.rs:1021`, `:1233-1235`) and restore them.
5. **Name this deviation FIRST** in the step's report to the owner.

**Revocable.** Flipping `PhysicsConfig::default()` and the TS default together restores the masterplan's numbers. The U2 text test ties the two.

### P2 — The flip's test moves: a rule, not q4's list

**Ruling.** Replace q4's hard-coded list with a rule.
1. Flip the default.
2. Run `cargo test -p hyperion-core --all-features --no-fail-fast`.
3. For each failure, either move the test to an explicit `pixel_world()` helper (length_unit 100, gravity (0, +980): the regime it was written for), or adapt it. Tests OF the default (`physics_world_default_*`) are rewritten to pin the new default.

**The critic's measurement in a scratch clone at b60ba08: 13 failures.**
- 7 lib tests: `ball_falls_under_gravity`, `character_controller_grounded_on_floor`, `physics_world_default_gravity`, `physics_world_default_length_unit`, `physics_world_default_trait`, `physics_world_step_moves_dynamic_body`, `physics_sync_post_writes_back_transform2d`.
- 5 in `verify_physics`: p11b, p13, p16, p17, p18.
- 1 in `verify_determinism`: d2_ccd. d2 runs only under `--all-features`.

The plan re-measures this in its mirror and quotes its own numbers.

**Further rules.**
- Every new Rust test of 8b (q3, q4, q5's L3) names its world explicitly, so the flip cannot silently change the regime it tests.
- Re-derive before reuse any lens number measured at length_unit 100: q4's C1 "121 events, the last at tick 129", and the "0.2-unit" prediction distance in q3 and q5.

### P3 — One failure rule for `create()`'s fallback chain

**Ruling.** Two error classes, each with one behaviour.
- **`WasmBuildError`** (reason `'load'` or `'missing-feature'`). It is raised:
  - in Mode C, by the loader;
  - in Modes A and B, by an `error` message whose `stage` is `'wasm-load'`;
  - by `featuresOf` when a requested feature is absent.

  `create()` rethrows it at once and tries no other mode. The same build would fail there too, and a silent fallback would hide a missing or stale build.
- **`WorkerStartError`** (`worker.onerror`, `onmessageerror`, or an `error` message whose `stage` is not `'wasm-load'`). `ready()` rejects, and `create()`'s A→B→C chain moves on.

**Rules for the chain.**
- The build and `physicsConfig` reach every bridge the chain tries, the last resort (Mode C) included (q5 SUB1).
- q1 SUB10 is narrowed to `WorkerStartError`.
- q4's fallback test becomes two tests:
  1. "a Mode B whose worker fails to start falls back to C, with the same build and config";
  2. "a `WasmBuildError` in B is rethrown and C is never tried".

**q2's "as today" is wrong.** According to the critic's reading, a load failure in the worker hangs `create()` today in Mode B. The plan re-checks this at HEAD.
- With `onerror`/`onmessageerror` wired on every worker (B's one, A's two) and a Mode B `readyReject`, the only remaining hang is a worker that neither posts nor errors.
- 8b adds no ready timeout. The docs task records that residue in round plan §4.

### P4 — Capability: q2's `features`, one export list, `engine_memory()`

**Ruling.**
- **Naming.** Use `ready { features: { physics2d, devTools, physicsDebug } }`, plus `EngineBridge.wasmFeatures` and `engine.wasmFeatures`, in every mode. Drop `hasPhysics` and `ready { physics }`. Every "physics" capability in q1 and q4 means `features.physics2d`.
- **One export list.** Export one list, in `wasm-loader.ts` or `physics-wire.ts`, of the physics exports that the wiring and configure CALL. It includes at least:
  - `engine_physics_configure`;
  - the event and query exports;
  - q1's new `engine_character_states_count`/`_ptr`.

  That list drives `featuresOf`, `check:wasm-exports` and the "the core build lacks them" check. A `ts/wasm-physics` built before q1's Rust commit then fails `create({ physics: '2d' })` with `WasmBuildError('missing-feature')`, naming the npm script that rebuilds it. It does not run silently without controller state.
- **Stale glue and new trailing arguments.** q1 SUB8 adds query filters as new trailing arguments to existing exports, and a stale glue would accept and ignore them. Choose one:
  - give the changed exports new names, which then go in the list;
  - or have the list pin the glue wrapper's arity (`fn.length`).

  Either way, a test proves that a stale build fails `create()`.
- **Memory.** Use `engine_memory()` everywhere (q1, q5); q5's L1 fake has no `memory` property on purpose. q2's `InitOutput.memory` is not used for views.

### P5 — Pending requests at `destroy()` and on worker failure: a policy per request kind

**Ruling.** `PendingRequests` gets a close policy per kind:
- physics queries reject with `DOMException('…', 'AbortError')` (q1, q4);
- state-hash requests resolve `null`, which keeps the documented contract (`worker-bridge.ts:73-77`, `hyperion.ts:377-380`; caller `demo/debug-tools.ts:127`).

The same policy applies in `fail()`, after ready, on a worker failure. Late replies are ignored by request id. q1's red test for the hash now expects `null`.

### P6 — A rejected `create` on a physics page: q2's behaviour, no re-create

**Ruling.**
- `main.ts` catches the rejection and writes it into the overlay: error name, build, reason, and the npm script.
- The page does not start, and tab-runner reports a page without tabs as a failure.
- The engine is NOT re-created without physics. q5's re-create (SUB1) is dropped.

**Why.**
- A re-created page would run the ten tabs on the core build. On a `?physics&bench` page, which has no Physics tab (P7), the M4 compare would then pass on the wrong build: a false green.
- In Mode A, the first `create` has already transferred the canvas (`worker-bridge.ts:223`), which is the blank-canvas bug of P16.

q2's negative leg keeps its expectation: the overlay shows the `WasmBuildError` in B, with no hang.

### P7 — The page flag: q5's `physicsFlag`, the bench rule, invalid values as page errors

**Ruling.**
- **The function.** `physicsFlag(search): '2d' | null | { invalid: string }` lives in `ts/src/demo/physics-flag.ts`. It is pure and tested:
  - bare `?physics` and `?physics=2d` give `'2d'`;
  - no flag gives `null`;
  - any other value gives `{ invalid }`.
- **Invalid values.** `{ invalid }` takes the same path as P6: an overlay error naming the accepted values, and the page does not start. No page, bench or not, can silently run a build other than the one it names. q5's "invalid flag" and "create threw" branches therefore never reach the tab. 'Physics build loaded' asserts two things: `features.physics2d`, and the requested mode (unless the request was `auto`).
- **The tab and the bench rule.** The Physics tab is appended on `'2d'` pages only, never on `?bench` pages. A `?physics&bench` page is the ten tabs on the physics build, captured and compared by the unchanged SHA-pinned `capture.js`/`compare.mjs` against the step-8 base.
- **q2's version goes.** q2's `harnessPhysics` is deleted. Its record and risk lines ("the physics page gets no M4 compare") are wrong: the page gets one, through `?physics&bench`.
- **Same create options.** `?physics&bench` uses the same create options as `?physics`. If any of the ten tabs runs a body under gravity on the physics build, the plan says so and accounts for it in the compare's expectations.

### P8 — Bundling: narrow q5's constraint, document q2's cost

**Ruling.**
- q5's "must build and load with `ts/wasm-physics` absent" is narrowed to `tsc` and the dev server, which q2's isolated literal glue satisfies: the dev failure stays inside `wasm-glue-physics.ts`.
- `npm run build` (that is, `vite build`) needs both WASM builds. CLAUDE.md and `docs/deployment-guide.md` say so, and `preflight --full` builds both before bundling (P9).
- q2's literal glue stays. It keeps bundler tracking of the physics binary.

### P9 — Real-WASM tests: one gate, one preflight order, one loader contract

**Ruling.**
- **Gating: q5's single gate.** The real-WASM tests (L2) run by default when the build is fresh (by mtime against the Rust source). Otherwise they skip, printing the reason. They are REQUIRED under one variable, which `preflight --full` sets after it has built both WASMs.
- **Preflight order: q2's.** `build:wasm:release` and `build:wasm:physics:release` run before tsc. Then come the tests with the variable set, then `npm run build` with the dist check that both hashed binaries are present.
- **SoA parity.** q2's test (byte-identical SoA rows on both real builds) is folded into L2, under the same gate.
- **Text test.** q2's text test forbids imports of `../wasm*/hyperion_core.js` everywhere except:
  - the two glue modules;
  - exactly the L2 test file or files, by name.
- **Loader contract, written once.** `loadWasm(build)` returns an INITIALIZED glue plus its `InitOutput`.
  - In Node, the L2 fixture reads the `.wasm` bytes and calls `default({ module_or_path: bytes })`.
  - In the browser, `loadEngineGlue(build)` imports the glue and calls `default()`.
  - The extracted worker core and `createDirectBridge` receive an initialized glue and never call `default()` themselves.

### P10 — A 10th check, 'Gravity and units'; the throwing callback stays headless

**The gravity check: a 10th check, 'Gravity and units'.**
- **The create-time config.** The `?physics` page creates the engine with a NON-default `physicsConfig`: a gravity other than (0, −9.81), for example (0, −20), at the default `unitsPerMeter`. The check measures the fall acceleration of one dynamic body with `gravityScale(1)`. That is the browser legs' only proof that the create-time config reaches the engine in A and B.
- **The runtime gravity.** The check then calls `engine.physics.setGravity` with a non-zero x component, for example (8, 0), and measures both components again.
- **The verdict.** It is pure and tested with fixtures. It accounts for ticks explicitly (`tickCount`, not frames). Its tolerance and expected values come from a CPU model of Rapier's integrator, and a failure names the defect: config not applied, wrong sign, runtime command not applied.
- **What the other legs prove.** The DEFAULT world, a fall at (0, −9.81) with unitsPerMeter 1 in C, B and A, and the fact that the config is applied before the first tick, are proven by L2 on the real WASM.
- **The other sub-scenes.** They stay gravity-free (`gravityScale(0)`), as q5 designed.
- **Totals.** Every total is recomputed: 78 checks on a `?physics` page, and the `/gpu-check` and CLAUDE.md counts.

**The throwing callback.** It stays in L1 and L2 only; q4's note 11 already has those tests. Leg 2's clean-console expectation stands.

### P11 — q5's conditional checks become unconditional, and the margins move to the tab's world

**Ruling.** The plan writes these items unconditionally:
- **Region queries:** sensors are excluded by default and included with `includeSensors`. `exclude` and `groups` are each exercised at least once.
- **'Sensor exit before id release':** gains q3's same-turn pickup-and-respawn. A coin is destroyed and the next coin spawned in one JS turn. In B, C and A, the exit names the collected id with `removed` true, and no event names the new coin before it is touched.
- **`sensorVerdict`:** `removed` is false on the teleport-out exits and true on the destroy exit.
- **Sensor sub-scene:** adds q4's kinematic body crossing a fixed sensor (now enabled by q4 (i)).
- **The tab's world and its margins.** The tab's world is explicit: P10's create-time config, with unitsPerMeter 1. Restate every margin and timing that depends on `length_unit` for that world: prediction distance 0.002 units, and sleep after 2 s below 0.4 u/s (sleeping bodies and sensors included).

### P12 — One message table, one options object

**Ruling.** Write the worker protocol once, in the extracted worker core, as one table. Re-check every current field at HEAD.

| Message | Fields |
|---|---|
| `init` | `{ commandBuffer, build, physicsConfig? }` |
| `ready` | `{ features }` |
| `error` | `{ error, stage }` |
| `tick` | `{ dt, seq, head }` |
| `tick-done` | `{ dt, seq, tickCount, renderState, physics? }` |
| `physics-query` | a batch, answered by one `physics-query-result` with results in order |
| `state-hash` | its existing request and result messages |

The three factories take one options object, `{ build, physicsConfig }`, threaded through the whole fallback chain:
- `createFullIsolationBridge(canvas, opts)`;
- `createWorkerBridge(opts)`;
- `createDirectBridge(loadWasm, opts)`.

### P13 — The GPU legs: `:release`, plus q2's two extra legs

**Ruling.** Builds are at HEAD, with `shasum -a 256` of every binary and the page's `wasmFeatures` recorded.
- **Leg 1, the default page.** B, C and A on the core build:
  - the step-8 totals: B 60/4/4, C 61/3/4, A 17/47/4 of 68;
  - the M4 capture and compare against `docs/plans/assets/2026-10-14-step8/baseline/` in B and C, with no re-capture.
- **Leg 2, the `?physics` pages.** B, C and A on `build:wasm:physics:release`, the shipped variant, which is what `preflight --full` leaves on disk. q2's "plain `build:wasm:physics`" pin is dropped.
- **Leg 2b.** The `:dev` variant (physics-debug), for 'Physics debug lines'.
- **The `?physics&bench` compare.** In B and C, against the step-8 base.
- **The production-bundle leg (q2).** `npm --prefix ts run build`, then `vite preview`. The network log shows that `/` fetches only the core binary and `/?physics` only the physics one. Mode B is the minimum; A as well if the plan finds it cheap.
- **The negative leg (q2).** With `ts/wasm-physics` moved aside, `?physics` shows the `WasmBuildError` in the overlay in B, with no hang. Expectation as in P6.
- **Safari and Fedora.** Not in 8b. The `?physics` pages join step 9's Safari leg and the next Fedora session.

### P14 — Absent physics: one opcode set, one hook, one policy table

**One set.** `PHYSICS_ONLY_COMMANDS` holds 17-46, 48, 49, 51, 52 and 57 (the new `SetGravity`).
- 47 is excluded because it is engine-level, and the harness's debug plugin sends it on the core build. Its arm on the core build is empty (`command_processor.rs:1007-1008`), and it is handled only under `physics-debug` (`engine.rs:104-112`).
- 50 is excluded because the core build handles it.

The set is text-pinned to the core build's physics no-op arms (`command_processor.rs:967-1005`), and **57 gets a no-op arm there**. Without one, a core build meeting 57 would discard the rest of the batch as an unknown opcode.

**One hook.** It is installed at `BackpressuredProducer.writeCommand` (`backpressure.ts:397`), with a single name chosen by the plan. Replay bypasses the producer, so it is removed from the "one choke point" claim. Step 9's tape features stamp covers replays.

**One policy table** for a build without `physics-2d`:

| Use | Behaviour |
|---|---|
| a command in the set | written as today (the core build's no-op arm drops it) |
| `raycast` / `queryAABB` / `queryCircle` | reject with an `Error` naming the build and `physics: '2d'` |
| `isGrounded` / `isSlidingDownSlope` | `false` |
| callback registration, `enableEvents` | registered, never fire |
| `setGravity` | sends 57, which the core drops |

A single dev warning per engine fires at the first physics use of ANY kind, naming the build and `physics: '2d'`. Rejected queries count as a use but need no extra warning.

### P15 — The masterplan's §16.7 sketch: mark it superseded as a whole

**Ruling.** Do not rewrite one line. In the docs commit, mark the whole sketch (`hyperion-masterplan.md:829-840`) as superseded by the shipped API, with a pointer to round plan §2, step 8b. The sketch shows `createRigidBody`, `createCollider`, `onCollision((a, b, type) => …)` and the callback raycast. The shipped API is the `EntityHandle` fluent physics, the `PhysicsAPI` callbacks and the Promise queries.

The step's report lists every masterplan edit of 8b as a deviation from the authority: this one and P1's.

### P16 — Mode A's post-transfer fallback bug

**Ruling.** The docs task records the bug in round plan §4, under step 8b's entry, as found in 8b and proposed for step 10, to be decided when step 10 starts. Row 10 of §3 is not edited.

The bug: `create()`'s fallback after `transferControlToOffscreen` for errors that are not load errors leaves a renderer-less page or a blank canvas (`hyperion.ts:199-205`, `worker-bridge.ts:223`). The memory's §D already lists it as latent and unowned.

### P17 — The step-10 test: pin the invariant, not the transfer list

**Ruling.** The FakeWorker test pins only the invariant step 10 must keep. No render-worker message, and no render-worker transfer list, carries the `physics` field or any of the physics frame's buffers. It does not pin the transfer list itself, which step 10's approved criterion changes.

### U1 — The merged commit order

**Suggested order.** The skeleton finalizes it; Rust always comes before the TS that reads it.
1. **q3's two Rust commits.** First the full-handle map plus the purge list, with red tests first. Then the REMOVED flag in the 12-byte record. They pass under the flipped defaults too (the judge's 13 decision-3 tests).
2. **q4's Rust items:**
   - sensors-only collision types at the three sites (`physics.rs:834`, `physics_commands.rs:427`, the restore chain at `physics.rs:1311-1322`);
   - the contact-force rate test;
   - `PhysicsConfig` base plus the flip and the P2 moves (the P1 commit);
   - `SetGravity` (57; `MAX_COMMAND_TYPE` 57→58 under the drift guard, Rust and TS tables in one commit) with the explicit `up`;
   - `state_hash` coverage.
3. **q1's Rust:** the character-states bulk export and the query filter arguments (P4's naming choice).
4. **TS, in roughly this order:**
   1. the loader, glue, features and `WasmBuildError`, plus `worker.format 'es'` (q2);
   2. the `PhysicsAPI` decoding, callback isolation, the no-physics policy and the Mode C wiring;
   3. tick pinning (`head`), in its own commit with a failing test first;
   4. the A/B protocol: frame on `tick-done`, query transport, `PendingRequests`, `fail()` and `readyReject`, `physicsConfig` in init;
   5. `setGravity` and the `physicsConfig` resolution;
   6. the harness: flag, tab, verdicts;
   7. L2;
   8. tooling: gates, preflight, hooks, the `/gpu-check` skill;
   9. docs.

Callback isolation and `PendingRequests` are implemented ONCE, where first needed.

### U2 — Where `physicsConfig` is resolved and applied

**Ruling.**
- **Resolution.** It happens in `validateConfig` and lives in `ResolvedConfig`, with defaults filled in. A text test reads `physics.rs` and pins the TS default to `PhysicsConfig::default()`.
- **Application.** It is applied BEFORE `ready`, in every mode:
  - Mode C: in `createDirectBridge`, right after `engine_init`;
  - Modes A and B: in the worker, from the init message.
- **Absent physics.** On a build without physics, a non-default `physicsConfig` is harmless and falls under P14's single warning.

### U3 — The module boundaries

| Module | Owns |
|---|---|
| `wasm-loader.ts` | loading, the two glue imports, `featuresOf`, the export list of P4, `WasmBuildError` |
| `physics-wire.ts` | the physics frame and query payload formats (encode and decode, shared by the bridges, the worker core and `PhysicsAPI`) |
| the extracted worker core (file name: the plan's) | the message table of P12; it takes `post` and `loadWasm` by injection, so L2's loopback fixture drives the real core |
| `engine-worker.ts` | a thin shell that wires `self.postMessage` and `loadEngineGlue` |

### U4 — Tapes and the physics base

**Ruling.** Step 9's `CommandTape` features stamp (q2) also covers `physicsConfig`. Until then, a tape recorded under one base replays under the replaying engine's base. The docs task records this limitation in round plan §4.

### U5 — The Physics tab and its totals

**Ruling.** The tab has 10 checks:
1. 'Physics build loaded'
2. sensor events
3. 'Sensor exit before id release'
4. contact force
5. raycast
6. region queries
7. character controller
8. empty world
9. 'Physics debug lines'
10. 'Gravity and units'

Names are the plan's except where quoted. A `?physics` page has 78 checks. The plan recomputes every per-mode total from q5's 77 ("B 68/5/4, C 69/4/4, A 25/48/4"), and the counts in the `/gpu-check` SKILL.md, CLAUDE.md and `tab-runner.js` follow from them.

### Notes for the plan writer

- **Pre-existing joint drift.** The docs task closes two entries in round plan §4 (`:172` and `:233`), both in text that 8b rewrites:
  - the CLAUDE.md `physics-api.ts` row names four of the six joint methods wrongly; the real names are `setJointMotor`/`setJointLimits`/`setSpringParams`/`setJointAnchorA`/`setJointAnchorB`/`removeJoint` (`ts/src/physics-api.ts:142-167`);
  - the "`JointHandle` is opaque branded type" gotcha describes the pre-15d shape; it is the interface `{ __brand, _jointId, _entityA }` (`physics-api.ts:4-8`).
- **The physics build.** The main checkout's `ts/wasm-physics` was rebuilt (release) this morning from b60ba08's physics code. A mirror has none, because both WASM directories are gitignored. Build it there (`npm --prefix ts run build:wasm:physics`, after the Rust tasks that change exports) before prototyping L2.
- **`vite build` fails today at HEAD.** The engine worker's IIFE format cannot code-split the dynamic import. This is pre-existing and not caused by 8b; q2's `worker: { format: 'es' }` fixes it. `preflight --full` does not run `vite build` today. Task 0 records the failure as a fact of the base.
- **The final §2 record.** It is below. Task 0 Step 0 commits it in round plan §2, before "- **Passo 9 — deciso (2026-09-30):**", together with the plan.

### The round plan §2 record (final; supersedes every judge's `recordIt`)

- **Passo 8b — deciso (2026-12-05, dal controller su delega del proprietario):** la riga 8b del §3 pone tre domande, e il pannello ne aggiunge due: cosa consegna la fisica collegata, e come la si verifica. Le ha decise il controller con la delega del proprietario («le decisioni prendile tu dopo un'accurata analisi dei pro e contro; dobbiamo puntare al miglior prodotto possibile, con la qualità migliore che riusciamo ad ottenere»). L'analisi ha avuto due parti:
  - le mappe del codice, `wf_6a205f95-6cd`: sei mappe e un critico di completezza;
  - il pannello `wf_8a4584d0-dca`: tre lenti per forca (la qualità per chi usa l'API; la correttezza e il determinismo; il costo e il rischio) e un giudice per forca, poi un critico di coerenza sulle cinque scelte. Il controller ha deciso uno per uno i suoi 17 problemi e 5 punti aperti.

  Il piano `2026-12-05-step8b-physics-api-wiring-plan.md` ne dà nell'ultima sezione opzioni, pro e contro e ragioni; il proprietario può ribaltarle. **Due scelte si discostano dal masterplan, e il rapporto finale le nomina per prime:** le unità del mondo fisico di default (la 4) e lo schizzo di API del §16.7 (la 1).
  - **1, la forma delle query e dello stato per entità in Mode A e B: H1-Q, ibrida, uguale nei tre modi.**
    - **Il frame fisico.** Ogni `engine_update` produce un frame fisico: i record di collisione e di forza di contatto, più la tabella dello stato dei character controller, ordinata per id e presa da un export Rust nuovo. Il frame viaggia su `tick-done` come campo `physics`, accanto a `renderState`, accodato nell'istruzione che conferma il tick, così il filtro del mondo vuoto della Mode A non lo vede mai. Il facade svuota la coda prima e dopo `bridge.tick`, sempre prima di `ids.advance`.
    - **Lo stato dei controller.** `isGrounded` e `isSlidingDownSlope` restano sincroni e leggono l'ultima tabella.
    - **Le query.** `raycast`, `queryAABB` e `queryCircle` restituiscono una Promise in ogni modo e accettano filtri: `includeSensors` (default false), `groups`, `exclude`. In C la risposta arriva alla chiamata. In A e B un lotto parte per il worker davanti al messaggio di tick e la risposta torna in ordine FIFO, anche a motore in pausa. Ogni tick porta la testa di scrittura del suo flush: una query risponde sul motore dopo ogni update chiesto prima di lei, con esattamente i comandi passati dal flush prima di lei.
    - **Le callback.** Ognuna gira nel suo try/catch.

    Pro:
    - un solo contratto nei tre modi (Chrome sceglie da solo la A);
    - `isGrounded` non è mai più vecchio dell'update che il giocatore vede: è il ritardo zero voluto dal design 15e;
    - nessun secondo motore di query.

    Contro:
    - una query costa un microtask in C e un giro di messaggi in A e B;
    - i test di oggi, che si aspettano `null` e `[]`, vanno riscritti.

    Scartate:
    - tutto asincrono: il design 15e lo aveva già escluso, perché un frame di ritardo uccide il salto di un platform;
    - query sincrone su uno snapshot di un tick prima: servirebbe un secondo motore di query, contro il §16 del masterplan («tutte tramite `QueryPipeline` di Rapier»);
    - solo Mode C: manca il criterio d'uscita;
    - un tipo di ritorno che dipende dal modo.

    **Deviazione dal masterplan:** lo schizzo del §16.7 (`createRigidBody`, `createCollider`, `onCollision`, il raycast a callback) non corrisponde all'API che esiste dalla Phase 15b. Il passo lo segna come superato, con un rimando a questa voce, invece di riscriverne una riga.
  - **2, come un'app e l'harness ottengono la build fisica: (a), un'opzione di config.**
    - **L'opzione.** È `Hyperion.create({ physics: '2d' })`, con default `false`: la forma del masterplan (§16.7) e del design 15 (§3.1).
    - **Il caricamento.** Lo risolve a runtime `wasm-loader.ts`, che contiene gli unici due `import()` di glue: due moduli di una riga, quello fisico sotto `// @ts-ignore`. Così `tsc` e il dev server non hanno bisogno di `ts/wasm-physics`; `npm run build` invece sì, e va scritto.
    - **Le feature.** Il nome della build viaggia nel messaggio di init del worker. `ready` riporta `features: { physics2d, devTools, physicsDebug }`, che si legge in `engine.wasmFeatures`. `physics2d` vale solo se ci sono tutti gli export che il collegamento chiama, così una build vecchia fa fallire `create()` invece di girare a metà.
    - **Gli errori.** Se la build manca o non ha la fisica, `create()` rifiuta con un `WasmBuildError` (la build, il motivo, lo script npm che la costruisce) e non prova un altro modo. Un worker che non parte (`onerror`, `onmessageerror`) fa invece passare la catena A→B→C al modo seguente.
    - **Il resto.** `worker.format 'es'` in Vite, perché oggi `vite build` fallisce, e una soglia di 400 KiB gz sulla dimensione della build fisica.

    Pro:
    - la scelta avviene per motore, a runtime, in ogni modo, da un solo bundle;
    - nessuna API di Vite nel sorgente del motore.

    Contro:
    - ogni bundle ha bisogno di entrambe le build WASM;
    - il `@ts-ignore` nasconde a `tsc` uno specificatore sbagliato, che però `vite build` e i test sulla WASM vera colgono.

    Scartate:
    - `import.meta.glob`: è solo di Vite, e un bundle a cui manca la build fisica si costruisce lo stesso, in silenzio;
    - un import tipizzato: `tsc` fallirebbe su ogni checkout senza la build fisica;
    - il glue del core col binario fisico: è fuori dal contratto di wasm-bindgen;
    - un loader iniettato dall'app;
    - due worker;
    - un alias di build;
    - la fisica sempre: circa +267 KB gz per ogni app;
    - la build fisica scritta in `ts/wasm` per l'harness.
  - **3, la correzione di `collider_handle_to_entity`: dentro il passo, come primo task, (a).**
    - **Il difetto.** È reale e raggiungibile di default. Rapier riusa subito, in ordine LIFO, l'indice di un collider rimosso, e una rimozione arriva per sei vie: despawn, spawn su un id vivo, `CreateRigidBody` su un corpo vivo, `CreateCollider` su un collider vivo, `DestroyRigidBody`, `DestroyCollider`. L'ultimo `Stopped` del collider rimosso arriva allora all'entità che ha preso il suo indice, e la fine di contatto dell'entità rimossa si perde. Il ciclo più comune di un gioco, distruggi al contatto e rigenera, consegnerebbe fini di contatto e uscite dai sensori a un'entità sbagliata e viva, e TS non può accorgersene.
    - **La correzione.** La mappa diventa `HashMap<ColliderHandle, u32>`, sulla handle intera, con una lista dei collider rimossi che `step()` svuota dopo aver tradotto gli eventi. Né HSNP né `state_hash` cambiano. Nel secondo commit il record degli eventi porta il flag REMOVED di Rapier (`removed`, al byte 10; il record resta di 12 byte).
    - **I test.** Vengono prima, rossi: undici dei dodici test del giudice falliscono a `b60ba08`.

    Pro: ogni ricerca è esatta, e le due omissioni possibili falliscono dal lato sicuro.

    Contro:
    - nove siti di test cambiano, in modo meccanico;
    - una ricerca con SipHash costa 6,6-22,7 ns contro 0,75-1,65 ns del Vec, trascurabile in un frame.

    Scartate:
    - uno slot per indice con la handle, più una lista a parte: un'omissione perde dati;
    - la sola lista dei rimossi: la ricerca di un collider vivo resta solo per indice;
    - lo `user_data` di Rapier: 0 è un id valido;
    - la sola generazione nello slot: misurata sbagliata;
    - il ritorno al vecchio azzeramento: perde ogni `Stopped` di rimozione;
    - la creazione dei collider dopo lo step: cambia la simulazione;
    - gli stop sintetizzati;
    - il rinvio.
  - **4, cosa consegna la fisica collegata: O3, «corretta di default».**
    - **(i) I sensori.** Solo i sensori prendono anche le coppie cinematico-fisso e cinematico-cinematico, che i tipi di collisione di default di Rapier scartano: oggi un personaggio cinematico che entra in una zona trigger non fa scattare nulla. Il tipo si assegna nei tre punti dove un collider lo riceve: la costruzione, `SetColliderSensor` e il restore. I collider solidi restano come sono.
    - **(ii) Le forze di contatto.** La soglia resta 0, confrontata con `>`. È documentata, un evento per tick per ogni coppia sveglia che si tocca, e un test Rust la fissa.
    - **(iii) La configurazione.**
      - Alla creazione, `physicsConfig { unitsPerMeter, gravity }`, che `reset()` e `snapshot_restore` tengono come base del motore.
      - A runtime, `engine.physics.setGravity(x, y)`: un comando di motore nuovo, 57, `SetGravity`, per cui `MAX_COMMAND_TYPE` passa a 58. Sveglia i corpi e ricava di nuovo l'`up` dei controller che non l'hanno esplicito.
      - `configure`, `SetGravity` e il restore validano l'input.
      - `state_hash` copre la gravità, `length_unit` e l'`up` di ogni controller.
    - **(iv) La robustezza.**
      - le callback sono isolate;
      - le risposte in sospeso si chiudono a `destroy()` e al fallimento del worker;
      - un avviso dev segnala la fisica usata senza la build fisica;
      - `ready` rifiuta anche in Mode B.

    **Deviazione dal masterplan, la prima del rapporto.**
    - **Il default.** Diventa y-up, con `unitsPerMeter` 1 e gravità (0, −9,81 × `unitsPerMeter`). Il §16.6 (riga 825) e la tabella dei rischi (riga 1007) rendono invece obbligatorio `length_unit = 100` «per pixel space», con un assert in debug.
    - **Perché.** La regola del masterplan presuppone uno spazio in pixel, e il mondo di default del motore non lo è: la camera di default è alta 20 unità e gli sprite della demo misurano circa 1.
      - In Rapier 0.34 la distanza di predizione vale 0,002 × `length_unit`, e la soglia di sonno 0,4 × `length_unit` unità al secondo, tenuta per 2 s.
      - A 100 si addormenta un corpo che attraversa la vista due volte al secondo, la distanza di predizione è un quinto di uno sprite, e con −981 un corpo attraversa tutta la vista in 0,2 s.
      - Il default di oggi, (0, +980), cade verso l'alto.
    - **Il mondo in pixel resta a un'opzione di distanza.** `physicsConfig: { unitsPerMeter: 100 }` dà proprio i numeri del masterplan e del design 15: `length_unit` 100, gravità (0, −981).
    - **Nello stesso commit.**
      - L'assert in debug diventa una validazione in ogni build: una gravità non finita e un `unitsPerMeter` ≤ 0 sono rifiutati.
      - Il §16.6 e la riga 1007 ricevono una nota.
      - In CLAUDE.md cambia la voce sulla gravità di default.
    - **Le conseguenze.** Cambia il comportamento delle scene e dei command tape che contano sul mondo fisico di default: i corpi cadono verso il basso, e con un'altra scala. Gli snapshot portano gravità e `length_unit` propri.
    - **Revocabile.** Si torna indietro cambiando insieme `PhysicsConfig::default()` e il default TS, legati da un test di testo.

    Pro di O3:
    - ogni caso comune dei sensori scatta;
    - nella vista di default un corpo cade verso il basso, senza addormentarsi presto e senza attraversare i muri;
    - si mantiene la promessa del design 15: configurazione alla creazione più gravità a runtime.

    Contro:
    - un opcode nuovo, sotto la guardia di deriva: una `ts/wasm` vecchia scarta il resto del lotto quando lo incontra, solo dopo un `setGravity`;
    - 13 test Rust che contano sul vecchio default passano a un mondo in pixel esplicito, o si adattano.

    Scartate:
    - O1, il solo collegamento: i sensori cinematici restano muti e il mondo cade verso l'alto;
    - O2, O3 senza configurazione;
    - O5, O3 senza `setGravity`;
    - O6, O3 coi numeri del 15b: ogni utente dovrebbe riconfigurare prima che un corpo cada verso il basso;
    - O4, il massimo: HSNP v4 e due flussi di eventi nuovi dentro un passo di collegamento.

    Fuori dal passo, nel §4: gli eventi d'urto del personaggio da `move_shape`, e l'isolamento di `EventBus.emit` e di tutto `tickFn`.
  - **5, la verifica: D, con la regola del bench.**
    - **La pagina.** `?physics` (nudo o `=2d`) crea il motore sulla build fisica, con la stessa API di un'app, e aggiunge in fondo un tab 'Physics' (`ts/src/demo/physics.ts`, 10 check), che non compare mai su una pagina `?bench`. Con ogni altro valore, come con un `create()` che rifiuta, la pagina mostra l'errore nell'overlay e non parte: nessun ripiego silenzioso su un'altra build.
    - **La base M4.** La pagina di default resta a 10 tab e 68 check, quindi restano validi `capture.js` e `compare.mjs`, fissati per SHA, e la base M4 del passo 8. `?physics&bench` confronta con quella base i dieci tab sulla build fisica.
    - **I 10 check del tab:**
      1. la build caricata;
      2. i sensori: conteggi esatti in entrata e in uscita; il flag `removed`, falso su un'uscita per teletrasporto e vero su una distruzione; un corpo cinematico che attraversa un sensore;
      3. l'uscita prima del rilascio dell'id, anche con una moneta raccolta e rigenerata nello stesso turno: l'uscita nomina l'id raccolto;
      4. le forze di contatto;
      5. il raycast;
      6. le query di regione: sensori esclusi di default e inclusi con `includeSensors`, più `exclude` e `groups`;
      7. il character controller;
      8. il mondo vuoto;
      9. le linee di debug, sulla variante con `physics-debug`;
      10. 'Gravity and units': una gravità non di default passata alla creazione e poi cambiata a runtime, misurate dall'accelerazione di una caduta. È la sola prova nel browser che la configurazione arriva al worker in A e in B.

      I verdetti sono puri e testati con fixture.
    - **I test.**
      - L1, con finti, gira sempre: la Mode C su un modulo finto, le Mode B e A su un FakeWorker con structured clone.
      - L2 gira sulla WASM fisica vera in C, B e A, attraverso il nucleo del worker estratto. Parte quando la build è fresca, altrimenti salta stampando il motivo. Diventa obbligatorio sotto una variabile che `preflight --full` imposta dopo aver costruito le due build.
      - L3, in Rust, sono test di contratto, ciascuno con un argomento di mutazione.
    - **Le gambe GPU, sul Mac in Chrome:**
      - la pagina di default in B, C e A, coi totali del passo 8 e il confronto M4;
      - le pagine `?physics` in B, C e A sulla build `:release`, con gli SHA;
      - la variante `:dev`, per le linee di debug;
      - `?physics&bench` contro la base del passo 8;
      - il bundle di produzione (`npm run build`, poi `vite preview`): `/` scarica solo il binario del core, `/?physics` solo quello fisico;
      - la gamba negativa: senza `ts/wasm-physics`, `?physics` mostra il `WasmBuildError` in B, senza blocchi.

      Le pagine `?physics` vanno poi nella gamba Safari del passo 9 e nella prossima sessione Fedora.

    Scartate:
    - un tab in ogni pagina: salterebbe per sempre sulla pagina di default, e `capture.js` si rompe con 11 tab;
    - una corsa senza tab;
    - i check in Debug Tools: spostano gli id dei tab che vengono dopo;
    - la build fisica come default dell'harness: uscirebbe dalla copertura di default la build che spediscono le app senza fisica, l'unica con la soglia di dimensione;
    - una pagina HTML a parte;
    - i soli test headless: manca il criterio d'uscita.
  - **I ruling del controller sul critico di coerenza.** Qui le correzioni che contano per chi legge; tutte sono nel piano.
    - **Gli export.** Un solo elenco degli export che il collegamento chiama guida tre controlli: il rilevamento della build, quello degli export, e quello che il core non li abbia.
    - **Le richieste in sospeso a `destroy()`.** Le query rifiutano con `AbortError`; `getStateHash` risolve `null`, come dice il suo contratto documentato.
    - **Gli opcode solo-fisica.** Un solo insieme: 17-46, 48, 49, 51, 52 e 57. Il 47 resta fuori, perché è di motore e il plugin di debug lo manda anche sul core. L'insieme si controlla in un solo punto, `BackpressuredProducer.writeCommand`, e una sola tabella dice cosa fa ogni API senza fisica.
    - **Il protocollo.** Una sola tabella dei messaggi del worker, e un oggetto di opzioni `{ build, physicsConfig }` per le tre factory, portato lungo tutta la catena dei modi.
    - **Il bug del ripiego della Mode A** dopo `transferControlToOffscreen` va nel §4, come trovato nell'8b e proposto per il passo 10; si decide quando il passo 10 comincia.
    - **Il test di compatibilità col passo 10.** Un test dell'8b fissa solo l'invariante che il passo 10 deve tenere: nessun campo `physics` e nessun buffer del frame in un messaggio al render worker, né nella sua transfer list.
    - **I tape.** Il timbro delle feature sul `CommandTape`, al passo 9, coprirà anche `physicsConfig`. Fino ad allora un tape registrato con un'altra base si rigioca sulla base del motore che lo rigioca (§4).
