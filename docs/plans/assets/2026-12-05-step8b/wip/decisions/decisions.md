# Passo 8b — le decisioni del controller (pannello `wf_8a4584d0-dca`, delega del proprietario)

Five decisions, each judged by one judge over three lenses (product quality, correctness and determinism, cost and risk), then one coherence critic over all five. The controller's rulings on the critic come FIRST below: they are binding and OVERRIDE the verdicts where they differ, and they end with the final Italian record for the round plan §2 (Task 0, Step 0), which supersedes the judges' own Italian records (left out of this file). Then the five verdicts, then the coherence critic, kept as evidence for the rulings.

## The controller's rulings on the coherence critic (BINDING; they override the verdicts below)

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

## q1-query-shape: (1) The shape of physics queries and per-entity state in Modes A and B, and how events travel there

**Decision:** Step 8b, decision (1): the shape of physics queries and per-entity physics state in Modes A and B, and how events travel. Adopt the hybrid H1-Q in all three modes.
- **Frame.** Every `engine_update` yields one physics frame: the collision and contact-force records, plus a sorted character-controller table. Each bridge queues the frame FIFO in the statement that acks the tick, so Mode A's empty-world filter never sees it. The facade drains the queue before and after `bridge.tick`, always before `ids.advance`.
- **Controller state.** `isGrounded` and `isSlidingDownSlope` stay synchronous. They read the newest drained table.
- **Queries.** `raycast`, `queryAABB` and `queryCircle` return Promises in every mode. Mode C computes the answer at call time. In A/B a batched request goes to the worker, which answers in FIFO order behind the tick messages, also while the engine is paused. Each query takes an options filter now: sensors excluded by default, collision groups, and one excluded entity.
- **Failure.** A pending answer rejects with `AbortError` on `destroy()`. It rejects with an `Error` naming the cause on worker failure or on a build without physics.
- **Callbacks.** Each callback is isolated.
- **Pinning.** Each tick message carries the write head of its own flush, and the worker reads no further.

**Chosen:** H1-Q.
- One physics frame per update (events plus controller table), carried as a sibling `physics` field on `tick-done` and queued at the ack.
- Drained before and after `bridge.tick`, and before `ids.advance`.
- `isGrounded`/`isSlidingDownSlope` synchronous.
- Promise queries with filters in every mode, batched per tick in A/B.
- Each tick pinned to its flush.

### Options as weighed

- **H1-Q hybrid (chosen)** — **Frame and capture**
- Every `engine_update` yields one physics frame: the 12-byte collision records and 20-byte contact-force records.
- The frame also carries a character-controller table: (external id, bit 0 grounded | bit 1 sliding) u32 pairs sorted by id. A new Rust bulk export refills it at the end of `Engine::update`.
- Mode C captures the frame in the direct bridge right after `engine_update`.
- Modes A/B capture it in the worker and send it as a sibling `physics` field of `tick-done`.
- Every bridge queues the frame FIFO in the statement that acks.

**Drain**
- `Hyperion.tick` drains before and after `bridge.tick`, always before `ids.advance`.
- Each frame applies its table, then fires its callbacks, each isolated.

**Reads and queries**
- `isGrounded`/`isSlidingDownSlope` are synchronous binary searches of the newest drained table.
- `raycast`/`queryAABB`/`queryCircle` return Promises in every mode: computed at call time in C, a batched request/response to the worker in A/B. They are answered also while paused.
- They take `options` (`includeSensors`, default false; `groups`; `exclude`).

**Failure and pinning**
- Answers reject with `AbortError` on `destroy()`, and with a named `Error` on worker failure or on a build without physics.
- Each tick is pinned to its flush.
  - Pros: One contract in A, B and C, so code written in one mode runs in the others. The browser picks the mode: Chrome's `?mode=auto` picks A (CLAUDE.md, the Mode A gotcha). · `isGrounded` is never older than the update the player sees.
- In C it is exactly the zero-delay read the 15e design chose (`2026-03-20-phase15e-character-controller-design.md:46-51`).
- In A/B it describes the same update as SystemViews and the drawn frame. · Lossless events: frames are queued FIFO at the ack, above Mode A's `entityCount > 0` filter (`worker-bridge.ts:258-259` before `:272`). The correctness lens's transport model reports 0 bad trials of 4000. · The same frame timing in every mode:
- callbacks run between the preTick and postTick hooks;
- a command issued in a callback reaches the next update;
- the id quarantine still releases only after every dispatch. · Queries run on Rapier's own QueryPipeline (`hyperion-masterplan.md:821`). They are answered while paused, and they take the filters the engine's own character controller already uses. · Closes three latent defects on the way:
- unisolated callbacks (`physics-api.ts:256-278`, called inside the non-isolated `tickFn`, `game-loop.ts:169`);
- `getStateHash` pending forever after `destroy()` (`worker-bridge.ts:187-190`, `:362-366`);
- Mode B's `ready()`, which can never reject (`:117-120`).
  - Cons: Each query costs a microtask in C and a message round trip in A/B. A chain of dependent queries costs one round trip per link. · Deviates from the masterplan's callback raycast (`hyperion-masterplan.md:839`). The line is corrected in the same commit, and the deviation is recorded in the round plan §2. · Today's synchronous expectations are rewritten: `physics-api.test.ts:56-69`, `hyperion.test.ts:136-139`, and the 8 `_wasm = ` injections. · More transport code: a frame type, a frame queue per bridge, a request map with batching, and new message types in each direction. · Pinning keeps up to one more frame of commands in the ring while the worker lags. · In A/B a preTick query is one update fresher than `isGrounded` and SystemViews. This is documented, not hidden.
- **(a) Everything asynchronous** — The queries, `isGrounded` and `isSlidingDownSlope` all return Promises. The worker answers them in A/B, the WASM in C.
  - Pros: One mechanism, and no table export. · `isGrounded` always answers on the newest update.
  - Cons: The 15e design already rejected it: '1-frame delay kills platformer jump' (`2026-03-20-phase15e-character-controller-design.md:43`). · Per-frame game logic would await a boolean, adding a round trip on top of the worker pipeline. · The table it avoids costs only 8 bytes per controller per update.
- **(b) Synchronous queries over a snapshot one tick old** — The worker ships enough of the physics world each update for the main thread to answer queries synchronously, either through a TS query engine or through a second physics WASM fed the same commands.
  - Pros: A synchronous API in every mode. · No promise plumbing.
  - Cons: A second query engine forever, against `hyperion-masterplan.md:821` ('tutte tramite QueryPipeline di Rapier').
- A TS reimplementation diverges from Rapier (normals, toi, conservative AABB tests).
- A second WASM doubles the physics cost on the main thread. · A per-update copy of colliders and poses, proportional to the world. · Its answers are one update old by construction, so they differ from what Mode C would answer.
- **(c) Mode C only** — Wire `PhysicsAPI` to the WASM in Mode C only. Queries and state stay inert in A/B.
  - Pros: The smallest change: call `_init` from the direct bridge.
  - Cons: Fails the exit criterion: 'test sul collegamento in ogni modo' (round plan `:106`). · Chrome's default picks Mode A, so the default deployment would have no physics events, queries or controller state. · Game code would have to branch on mode.
- **(d) Return type that depends on the mode** — Synchronous results in C and Promises in A/B, or a union type.
  - Pros: Zero overhead in C.
  - Cons: Code written and tested in C breaks in A/B, and browsers pick different modes. · A union type forces every caller to handle both shapes.
- **Queries held until the next stepping update (correctness lens variant)** — A query is answered after the next update that runs at least one fixed tick, so the answer is coherent with that update's event frame.
  - Pros: The answer matches an event frame exactly.
  - Cons: Never answered while paused: menus, editors, and the canvas-app and desktop-embedding markets. · The answer includes commands issued after the query. · It waits through 0-tick frames. · Mainstream engines answer on the current state. · Pinning, which this decision adopts, already gives the ordering guarantee without holding answers back.
- **Queries as ring-buffer commands, answered in tick-done** — Encode each query as a command and answer it in the next `tick-done`.
  - Pros: Reuses the existing transport and its ordering.
  - Cons: A raycast (5 f32, 20 bytes) already exceeds the 16-byte payload. · Never answered while paused, because no tick runs. · Queries enter command tapes, so replays re-issue reads. · Subject to backpressure and coalescing.
- **Shared-memory request slot** — The main thread writes a query into a SharedArrayBuffer slot and waits for the worker's answer.
  - Pros: No message hop.
  - Cons: `Atomics.wait` throws on the browser main thread. · An asynchronous wait gives up the FIFO order with the tick messages that `postMessage` provides for free; the worker would have to poll the slot at chosen points. · More shared-state code to keep safe.

### Sub-decisions

- **(i) Public signatures in every mode** → - `raycast(ox, oy, dx, dy, maxDist, options?): Promise<RaycastHit | null>`
- `queryAABB(minX, minY, maxX, maxY, options?): Promise<number[]>`
- `queryCircle(cx, cy, radius, options?): Promise<number[]>`
- `isGrounded(entityId): boolean`
- `isSlidingDownSlope(entityId): boolean`

`PhysicsQueryOptions`:
- `includeSensors?: boolean`, default false;
- `groups?: { membership: number; filter: number }`;
- `exclude?: number`.

The API is identical in A, B and C. There is no callback overload, and `RaycastHit` keeps its shape (`entityId`, `toi`, `normalX`, `normalY`). Queries never throw synchronously. (why: - The scalar arguments and the `maxDist` name are today's (`physics-api.ts:281-309`): no allocation and no rename.
- A Promise composes with `await` and `Promise.all`, and it carries both errors and `AbortError`. A callback form would need a second error channel.
- TypeScript strict turns the two likely migration mistakes into compile errors: TS2801 on `if (raycast(...))` and TS2339 on `.entityId` of a Promise (lens-reported tsc probe).
- Only one contract is portable, because the browser picks the mode (CLAUDE.md, the Mode A gotcha: `?mode=auto` picks A on Chrome).)
- **(i) Compatibility with today's tests and with the masterplan's callback raycast** → Today's tests are rewritten, not kept:
- `physics-api.test.ts:56-69` and `hyperion.test.ts:136-139` move from `null`/`[]` to a rejection that names the physics build.
- `physics-api.test.ts:272-280` keep `false` and also assert the one-time dev warning.
- The 8 `_wasm = ` injections (`grep -c` output: 8, over 20 `it(`) move to a fake port.

The masterplan line `hyperion-masterplan.md:839` becomes the Promise form in the same commit, with the deviation recorded in the round plan §2. (why: No user code depends on the synchronous forms: `_init` has no caller (`physics-api.ts:130-132`), so the facade has never answered a query.

The masterplan block (`hyperion-masterplan.md:829-840`) is a sketch the shipped API never followed. `createRigidBody`, `createCollider` and `onCollision` do not exist in `physics-api.ts` (the grep is empty). So its raycast line is corrected rather than implemented. The masterplan is the authority, hence the recorded deviation and the edit.)
- **(ii) `isGrounded`/`isSlidingDownSlope` in A/B, and the 15e one-frame-delay objection** → A per-update table comes from a new Rust bulk export, `engine_character_states_count`/`_ptr`: (external id, bit 0 grounded | bit 1 sliding) u32 pairs sorted by id, refilled at the end of `Engine::update`.
- Every frame carries the table, and the drain applies it before that frame's callbacks.
- There is one code path in every mode: Mode C also reads the captured frame, not `engine_character_grounded`. (why: 15e rejected an asynchronous grounded state because '1-frame delay kills platformer jump' (`2026-03-20-phase15e-character-controller-design.md:43`). It chose a synchronous read right after `engine_update` (`:46-51`).

Applied at the drain, the table describes the same update as SystemViews in every mode:
- in preTick, the update the previous frame drew;
- in postTick, the update this frame draws.
In C that is exactly 15e's zero delay. In A/B it is never older than what the player sees; the extra frame of A/B belongs to the worker pipeline and is shared by positions and drawing.

Sorted keys make the table deterministic and binary-searchable. `character_map` is a HashMap (`physics.rs:267`), and the snapshot already sorts its keys (`physics.rs:1150-1156`).

Rejected:
- a TS-sent id list: more protocol to save 8 bytes per controller;
- asynchronous reads: the 15e objection.)
- **(iii) Event transport in A/B: capture, queueing, drain order** → - The worker captures the frame after `engine_update`, independently of `captureRenderState`'s empty-world return (`worker-render-state.ts:121-123`).
- It posts the frame as a sibling `physics` field of `tick-done`, with its buffers transferred. It omits the field only when the frame has no event and no controller.
- Each bridge queues the frame FIFO in the statement that acks: Mode B at `worker-bridge.ts:128`, Mode A at `:258-259`, above the `entityCount > 0` filter at `:272`.
- On a physics build, a `tick-done` without the field queues the shared EMPTY frame, so every acked update gives exactly one frame.
- Mode A never forwards the frame to the render worker (`:303-310` unchanged).
- Mode C captures right after `engine_update`, outside both count branches.
- The queue is drained before `ids.advance`. (why: - Latest-wins, the render state's rule (`:139-166`), would drop an update's events when two `tick-done`s land between frames.
- Capturing behind the filter would drop the `Stopped` events of the update that emptied the world. That is why Mode A already acks above the filter (the comment at `:258`).
- This is what phase 15 designed (`2026-03-07-phase15-physics-rapier2d-design.md:552-556`: copy, then `postMessage` with Transferable), and what 15c left as the seam (`2026-03-07-phase15c-events-queries-design.md:308-310`).
- Lens-reported transport model, 4000 trials each: FIFO sibling 0 bad; latest-wins 1475; a separate message after `tick-done` 265; inside `renderState` 2000.)
- **(iii) Is the sibling field a recorded exception to CLAUDE.md's 5b rule?** → No. It is a recorded clarification of the rule's scope:
- data the renderer reads travels inside `renderState`;
- data only the main thread reads (`seq`, `tickCount`, the physics frame) travels beside it on `tick-done`.

CLAUDE.md's `worker-bridge.ts` row (`CLAUDE.md:240`) gains that sentence. (why: - The rule exists so that renderer inputs survive Mode A, whose render worker receives only `{ renderState }` (`worker-bridge.ts:303-310`).
- `tickCount` already travels on the message for the same reason (`worker-render-state.ts:91-95`).
- The physics frame has no renderer reader. Inside `renderState` it would be forwarded to the render worker, and dropped by the empty-world shape and the filter (lens model: 2000 of 2000 bad).)
- **(iii) Compatibility with step 10** → A FakeWorker test pins the contract step 10 must keep. In Mode A, an empty-world `tick-done` carrying `physics` queues its frame, and the message to the render worker has no `physics` and an unchanged transfer list. (why: - Step 10 reworks exactly the filter at `worker-bridge.ts:272`, its transfer list and the empty-world forwarding (round plan `:108`).
- The capture lives in the ack statement above that branch, so step 10 can rewrite the branch freely.
- The test turns a silent loss into a failing test.)
- **(iv) Where the facade drains, relative to the hooks and `ids.advance`** → `Hyperion.tick` becomes: drain, `bridge.tick(dt)`, drain, `ids.advance`, views, render. It returns at once after a drain during which `destroy()` ran.
- In A/B the first drain dispatches the frames that arrived between frames; no message task can run inside the rAF callback.
- In C the second drain dispatches the frame just produced. (why: In every mode:
- callbacks run after the preTick hooks and before the postTick hooks (`game-loop.ts:168-169`);
- a command issued in a callback reaches the next update (A/B: flushed by this frame's `bridge.tick`; C: by the next frame's);
- a query issued in a callback sees the update whose events it handles.

`ids.advance` stays after every dispatch, as the id-reuse design requires ('dopo `_dispatch`', `2026-09-27-id-reuse-design.md:55`) and as `hyperion.test.ts:1198-1222` relies on.

Rejected:
- P, a drain at the GameLoop frame start (the product lens). Callbacks would run before preTick in A/B but after it in C, which breaks 'reset in preTick, accumulate in callbacks, read in postTick' in A/B only.
- R, today's single drain after `bridge.tick` (`hyperion.ts:875-876`). Reaction latency would be 2 updates in A/B against 1 in C.

Lens-reported: draining after `ids.advance` gives 1986 (C) and 1564 (A/B) bad trials of 4000.)
- **(iv) What time an answer describes: preTick, postTick, callbacks, 0-tick frames, pause, Mode C included** → **Queries.** A query answers on the engine after every update requested before the call, with exactly the commands flushed before it (pinning): in preTick of frame N, update N−1; in postTick, update N; in every mode.

**Table and views.** `isGrounded` and SystemViews describe the update drawn by the previous frame (in preTick) or by this frame (in postTick). In A/B a preTick query is therefore one update fresher than them; this is documented.

**Callbacks.** Inside a callback the table is the event's update, and SystemViews the update before it.

**0-tick updates.** A 0-tick update brings no events. It changes the table only through push-time commands: a controller created, destroyed or despawned. A body created that frame cannot be queried until a fixed tick has run.

**Pause.** No drain and no callbacks. Queries are answered on the last update; commands issued while paused wait in the TS queue.

**Continuations.** A continuation runs after the calling frame (C) or when the answer arrives (A/B). Any query it issues follows the same rule. (why: - Events are cleared at the start of every update and accumulated over its 0-10 fixed ticks (`engine.rs:199-204`, `:210-211`).
- grounded and sliding are written only in Pass 5 (`physics.rs:785-786`), inside a fixed tick.
- Commands apply at push time (`lib.rs:59-70`), except creations, which wait for `physics_sync_pre` (`engine.rs:343`).
- Tests must therefore advance at least `FIXED_DT`; `hyperion.test.ts:1185-1196` already relies on 0-tick frames.
- The rule is the one mainstream engines give (queries on the current state), stated in update numbers so that it holds across modes.)
- **(v) Do the queries take a filter now (sensors, collision groups)?** → Yes:
- `includeSensors`, default false;
- `groups`, packed like `collider({ groups })` and `SetCollisionGroups`: low 16 bits membership, high 16 filter, `And` mode;
- `exclude`, one external id whose body's colliders are skipped.

The Rust exports gain trailing `flags: u32, groups: u32, exclude: u32`: bit 0 EXCLUDE_SENSORS, bit 1 USE_GROUPS, bit 2 USE_EXCLUDE. 0 means today's `QueryFilter::default()`. The TS API sets bit 0 unless `includeSensors` is true.

The ray stays solid, and this is documented; `exclude` is what fixes the self-hit of a ray cast from inside its own collider. (why: - Every query uses `QueryFilter::default()` today (`physics.rs:386`, `:423`, `:452`): it hits sensors and ignores groups. Meanwhile the engine's own character controller already treats sensors as triggers (`physics.rs:764-768`, audit P1-14b), and the masterplan names `InteractionGroups` (`:819`).
- The default can be chosen freely only now, before any app has reached these queries; changing it later would break the first release.
- Rapier 0.34 has exactly these filters (`rapier2d-0.34.0/src/pipeline/query_pipeline.rs:748`, `:761`, `:773`, tested at `:679-688`).
- Every collider has a parent body (`insert_with_parent`, `physics.rs:598`), so excluding a body covers all of an entity's colliders.
- The 5-argument call in `scripts/determinism-cross-version.mjs:167` keeps today's behaviour: the glue passes arguments through (`ts/wasm-physics/hyperion_core.js:461-464`), and a missing trailing u32 converts to 0.
- Godot's default skips areas while Unity's hits triggers, so the engine's own controller decides.)
- **(vi) Pending answers on `destroy()`** → A `PendingRequests` helper per bridge, shared with `getStateHash`.
- `destroy()` rejects pending and later queries and hash requests with a `DOMException` named `'AbortError'`.
- `PhysicsAPI.destroy()` (`hyperion.ts:655`, before `bridge.destroy()` at `:656`) drops queued frames and callbacks.
- A `destroy()` called from inside a callback stops the drain, and `Hyperion.tick` returns without `bridge.tick` or render. (why: - Today `destroy()` terminates the workers without settling `hashRequests` (`worker-bridge.ts:187-190`, `:362-366`), so a pending `stateHash()` never settles. Physics queries would inherit the leak.
- `engine.physics` has no destroyed check (`hyperion.ts:259-261`), so queries must be safe after destroy.
- `AbortError` is the platform's convention for cancelled asynchronous work.
- Resolving `null` would be a false 'no hit' that a game would act on.
- An uncaught rejection at destroy follows the same contract as an aborted `fetch`.)
- **(vi) Worker failure** → The bridge records its first failure: `worker.onerror`, `onmessageerror`, or an `error` message.
- Pending and later queries reject with an `Error` naming that failure.
- Mode B's `ready()` rejects on the same signals, so `create()`'s A→B→C fallback moves on.
- The worker answers every query: a throw inside `servePhysicsQuery` becomes a per-query error result that rejects only that query.
- No timeouts: a hung worker leaves queries pending, as it already leaves ticks. (why: - No bridge sets `onerror` or `onmessageerror` today (grep: no hit in `worker-bridge.ts`, `engine-worker.ts`, `render-worker.ts` or `supervisor.ts`).
- Mode B's ready promise has only a resolve (`worker-bridge.ts:117-120`), and it only logs an `error` message (`:131-132`), so a failed Mode B worker hangs `create()`. Mode A already rejects (`:263-265`).
- A timeout would reject slow but healthy answers under load. The supervisor only logs today; if it learns to declare a worker dead, that declaration fails the bridge like `onerror`.)
- **Callbacks that throw** → - Each callback runs in its own try/catch.
- The first throw of a streak is logged with `console.error`.
- A callback is never removed.
- The other callbacks, the second drain and `ids.advance` still run. (why: - Today `_dispatch` calls the callbacks without a guard (`physics-api.ts:256-278`). It runs inside `Hyperion.tick`, inside the GameLoop's `tickFn`, which is not isolated (`game-loop.ts:169`). Once physics is wired, one buggy collision callback would stop the engine for good.
- Hooks are removed after 60 throws in a row (`game-loop.ts:16`) because they run every frame.
- Event callbacks run per event: a pile-up of 60 bad contacts in one frame would remove a gameplay callback forever.)
- **A build without physics** → - Queries reject with an `Error` naming the physics build.
- `isGrounded`/`isSlidingDownSlope` return false and warn once in dev builds.
- Registering a physics callback or calling `enableEvents` warns once in dev builds.
- No frames are sent.
- Physics presence comes from the exports in C, and from `ready { physics }` in A/B. (why: - A raycast that resolves `null` on a build without physics is a silent 'no hit' that lets characters fall through floors.
- A per-frame boolean that threw would stop the caller's frame; false plus a warning stays visible without breaking the loop.
- The detection works with any answer to decision (2).)
- **Ownership and module layout** → - **Bridges** own the capture, the frame queue and the query transport: `hasPhysics`, `takePhysicsFrames()` and `physicsQuery(q)`, optional `EngineBridge` members like `nextTickSeq`/`processed`.
- **`PhysicsAPI`** owns decoding (`drainCollisionEvents`/`drainContactForceEvents` at offset 0), the callbacks and the table. `_init` and `PhysicsWasmExports.memory` go.
- **`ts/src/physics-wire.ts`**, a new file, holds `capturePhysicsFrame`, `servePhysicsQuery`, `PendingRequests`, and the frame and message types shared by the worker and the bridges.
- Every export call (counts, pointers) happens before `engine_memory().buffer` is read, once. (why: - `PhysicsWasmExports.memory` (`physics-api.ts:61-62`) cannot be satisfied by the module namespace the direct bridge holds. With `--target web` the memory exists only on `InitOutput` (`ts/wasm-physics/hyperion_core.d.ts:345-346`), which the bridge discards (`worker-bridge.ts:391`). `engine_memory()` (`lib.rs:553`) is the live accessor.
- One serve function shared by the worker and Mode C means one code path.
- Lens-reported (cost prototype): reading `memory.buffer` before an export that grows memory raises a TypeError on a detached ArrayBuffer.)
- **Pinning each tick to its flush** → - The tick message carries `head`, the write head after its flush.
- The worker calls `extractUnread(sab, head)`, which reads only up to that head. Mode C passes its own head.
- This gets its own commit, with a failing test first.
- The `TickSequencer` comment (`tick-sequencer.ts:7-13`) is updated. (why: - Today a lagging worker reads up to the current write head (`tick-sequencer.ts:7-13`, `ring-buffer.ts:383-411`). A tick then consumes commands flushed after it was posted, including commands issued after a query the worker answers later. The time rule would hold only while the worker keeps up.
- It is sound: the producer keeps one byte free (`ring-buffer.ts:207-211`), so equal heads mean empty and the span is unambiguous across a wrap.
- The quarantine contract holds: a despawn stamped seq k is written in flush k, before head k (`2026-09-27-id-reuse-design.md:53`).
- Cost: under lag the ring holds up to one more frame of commands.)
- **Query transport in A/B: one message per query, or batched?** → Batched.
- Queries issued before `bridge.tick` posts its tick message travel together in one `physics-query` message, posted ahead of it.
- Later queries travel together at the next microtask.
- One `physics-query-result` message answers a batch, with results keyed by id. (why: - The time rule needs only one thing: a query issued before a tick message is posted before it.
- Within that rule, a frame with hundreds of AI raycasts costs two messages instead of hundreds of round trips.
- Microtasks queued during the rAF callback run right after it, before any message task, so postTick queries still precede the next frame's tick.
- Mode C has nothing to batch.)
- **Deferred** → - persistent per-update ray probes (Godot RayCast2D style), as an additive frame section;
- a synchronous Mode C escape hatch;
- `onGroundedChange` edge events;
- an `AbortSignal` option, a `solid` option, arrays in `exclude`, and body-type filters;
- a contact-force threshold;
- dropping queued frames and the table on a facade-level snapshot restore. (why: - None of them is needed for the exit criterion.
- Each one adds to the chosen shapes without changing them.
- Each one has a named trigger in `revisitIf`.)

### Reasoning

**Where the lenses agree**

The three lenses converge on a hybrid:
- product: H1, scored 9;
- correctness: H1 with queries held until a stepping update, plus pinning, scored 9;
- cost: O5, scored 8. O5 is the same hybrid behind a `PhysicsPort` with `takeFrames()`/`query(q)` and a per-update `PhysicsFrame`; its prototype passed 2267 tests with clippy clean (lens-reported).

**What decides the shape**

1. The browser, not the app, picks the mode (Chrome's `?mode=auto` picks A), so only one contract is portable. While the WASM lives in a worker the main thread cannot block on, only a Promise can be that contract.
2. `isGrounded` is a per-frame read in game logic. 15e's objection applies only when the state lags the drawn frame. A per-update table applied together with the frame never does: in C it is 15e's zero delay; in A/B it describes the same update as SystemViews.
3. Events must be lossless and dispatched before `ids.advance`. That fixes the queue discipline (FIFO at the ack, above Mode A's filter) and puts the drains before the release.

**Where the judge departs from the lenses**

- **Drain points.** Drain before and after `bridge.tick` (Q), not at the GameLoop frame start (P, product lens) and not only after `bridge.tick` (R, today). Only Q, in every mode, puts callbacks between preTick and postTick, gives a one-update reaction latency, and lets a callback's query see the event's update. Each extra drain is a no-op in the mode that does not need it.
- **Answering queries.** Queries answer on the current state rather than being held to the next stepping update (correctness lens). A paused world must answer: menus, editors, the canvas-app and desktop-embedding markets. Pinning, adopted from the correctness lens, already gives the ordering guarantee the hold was meant to buy.
- **Filters now.** The default can be chosen freely only before the first release reaches users; the engine's own character controller already excludes sensors.
- **Batching per tick.** It keeps the time rule exact and removes the per-query message cost that would hurt AI-heavy games in Mode A.
- **The failure model.** `AbortError` on destroy, a named `Error` on worker failure, isolated callbacks. It closes three latent defects that wiring physics would otherwise expose.

**Exit criterion and later steps**

- The wiring is tested in every mode: a FakeWorker for A/B, a fake loader for C, and facade tests over both bridge shapes. The harness check on the physics build exercises the same three paths; the build path is decision (2), which this one does not foreclose (presence is detected from exports or `ready { physics }`).
- Step 8c is untouched. Step 10's filter rework is pinned by a test. Step 9's adversarial review and Safari legs cover the result.
- Queries are unaffected by decision (3): Rapier resolves query hits with `get_unknown_gen`, which skips vacated slots.

**Risks named**
- a round trip per query, and slow dependent chains, in A/B;
- a one-update gap between preTick queries and `isGrounded`/SystemViews in A/B;
- one extra frame of ring occupancy under worker lag from pinning;
- contact-force volume at Rapier's default threshold of 0.

**Evidence**

Every repository claim was re-verified at master `b60ba08`. The platform ordering facts (FIFO worker messages, no message task inside a rAF callback, a microtask checkpoint after each rAF callback) come from the HTML event loop, not from a measurement here: no browser was used. Numbers from the lenses' probes and prototype are labelled as lens-reported.

### Design notes for the plan

- Commit order, each commit green, with a failing test first where a defect is fixed:
1. Callback isolation; `PendingRequests` (`getStateHash` rejects with `AbortError` on destroy); Mode B `ready()` rejection; `onerror`/`onmessageerror`.
2. Pinning: `head` on the tick message, `extractUnread(sab, limit?)`.
3. Rust: query filters and `engine_character_states_*`.
4. `ts/src/physics-wire.ts`.
5. Bridges C, B, A.
6. `PhysicsAPI` rewire and the two facade drains.
7. Docs: CLAUDE.md, masterplan §16.7, round plan §2.
8. The harness check, on the build chosen by decision (2).
- Messages, typed once in `physics-wire.ts` and used by both sides (today `worker-bridge.test.ts:1-40` types nothing).

Main thread to worker:
- `{type:'tick', dt, seq, head}`
- `{type:'physics-query', batch:[{id, q}]}`, where q is one of:
  - `{kind:'raycast', ox, oy, dx, dy, maxDist, flags, groups, exclude}`
  - `{kind:'aabb', minX, minY, maxX, maxY, flags, groups, exclude}`
  - `{kind:'circle', cx, cy, radius, flags, groups, exclude}`

Worker to main thread:
- `{type:'ready', physics: boolean}`
- `{type:'tick-done', dt, seq, tickCount, renderState, physics?}`, with `physics = {collisions: ArrayBuffer, collisionCount, contactForces: ArrayBuffer, contactForceCount, characters: ArrayBuffer, characterCount}`
- `{type:'physics-query-result', results:[{id, value} | {id, error: string}]}`
- Rust query exports:
- `engine_physics_raycast(ox, oy, dx, dy, max_toi, flags: u32, groups: u32, exclude: u32) -> i32`
- `engine_physics_overlap_aabb(min_x, min_y, max_x, max_y, flags, groups, exclude) -> u32`
- `engine_physics_overlap_circle(cx, cy, radius, flags, groups, exclude) -> u32`

Resolution and helpers:
- `lib.rs` resolves `exclude` through the entity map to the entity's `PhysicsBodyHandle`. An unmapped id, or one without a body, excludes nothing. It passes `Option<RigidBodyHandle>` into `HyperionPhysicsWorld`.
- One helper builds the `QueryFilter` (`exclude_sensors`, `groups`, `exclude_rigid_body`).
- One helper unpacks groups for both the queries and `SetCollisionGroups` (`physics_commands.rs:446-452`).
- `engine_character_grounded`/`_sliding` stay, for scripts and debugging, but the TS API stops calling them.
- Rust controller table:
- A `character_states: Vec<u32>` on `HyperionPhysicsWorld`, cleared and refilled at the end of `Engine::update` from `character_map` with sorted keys: `[id0, flags0, id1, flags1, ...]`, where `flags = grounded | sliding << 1`.
- `engine_character_states_count() -> u32` (pairs) and `engine_character_states_ptr() -> *const u32` are valid from `engine_update()` return until the next call, like the event buffers (`lib.rs:591-593`).
- It is refilled on 0-tick updates too, so push-time creates, destroys and despawns show.
- Capacity is reused, so the steady state allocates nothing.
- `capturePhysicsFrame(wasm)`:
1. Read the counts and pointers first: collisions, contact forces, characters.
2. Read `engine_memory().buffer` once.
3. Slice each region into its own ArrayBuffer.

It returns null when all three counts are 0, and the worker then omits `physics`. A test with a fake whose exports detach the old buffer fails if the order is reversed.
- `servePhysicsQuery(wasm, q)`:
- calls the export with packed arguments: `groups = ((membership & 0xFFFF) | ((filter & 0xFFFF) << 16)) >>> 0`;
- copies the result out at once: from `raycast_result_ptr`, toi, normalX and normalY as f32; from `overlap_results_ptr`, count u32 ids into a plain array;
- returns plain values.

Mode C calls it synchronously inside `physicsQuery` and returns `Promise.resolve`/`Promise.reject`. The worker calls it per batch entry inside a try/catch.
- `PendingRequests<T>`:
- `send(build) -> Promise`, which rejects at once when the bridge is closed or failed;
- `settle(id, value | error)`, which ignores unknown or late ids;
- `close(reason)`, which rejects every pending request and then refuses new ones;
- `size`.

It serves both physics queries and `getStateHash` in Modes A and B. Mode C never has anything pending.
- Bridge frame queue:
- `frames: PhysicsFrame[]`, pushed in the ack statement (B `:128`, A `:258-259`). The value pushed is `msg.physics`; when the field is absent on a physics build, the bridge pushes `EMPTY_FRAME`.
- `takePhysicsFrames()` returns and clears the queue; `destroy()` clears it.
- Mode C pushes in `tick()` right after `engine_update`, before the count branches (`worker-bridge.ts:463-473`).
- Facade:
- `physicsApi._initPort(bridge)` sits next to `_initProducer` (`hyperion.ts:123-124`).
- `drainPhysics()`: for each frame from `bridge.takePhysicsFrames()`, apply the table (keep the Uint32Array), decode collisions and contact forces with the existing drain functions at offset 0, then fire callbacks, each isolated. After each callback, if the engine was destroyed, stop and return false.
- `Hyperion.tick`: `if (!drainPhysics()) return; bridge.tick(dt); if (!drainPhysics()) return;` then `ids.advance` exactly as today (`hyperion.ts:877-884`).
- `isGrounded(id)` is a binary search over the pairs of the newest applied table and returns false when the id is absent. `isSlidingDownSlope` works the same way on bit 1. No allocation per call. Before the first frame the table is empty, so both return false.
- Batching in A/B:
- `physicsQuery(q)` pushes `{id, q}` into `queued` and schedules one `queueMicrotask(flushQueries)` if none is pending.
- `bridge.tick()` calls `flushQueries()` before posting its tick message.
- `flushQueries()` posts one `physics-query` message when `queued` is non-empty.
- `destroy()` rejects the unsent queries.
- Documentation changes:
- CLAUDE.md, `worker-bridge.ts` row: the 5b sentence gains its scope. Renderer data travels inside `renderState`; main-thread-only data (`seq`, `tickCount`, the physics frame) travels beside it.
- CLAUDE.md: the `physics-api.ts` row and the 'Two-phase event dispatch in PhysicsAPI' bullet describe the frame queue and the two drains.
- CLAUDE.md: a new gotcha states the time rule.
- CLAUDE.md, `engine-worker.ts` row: gains the `physics` field, `ready.physics` and `physics-query`.
- Masterplan §16.7 (`:839`): the raycast becomes the Promise form, and the block's other stale names are corrected.
- Round plan §2: the `recordIt` entry.
- Queries after a despawn in a 0-tick update are safe.
- Rapier resolves BVH leaves with `get_unknown_gen` (`rapier2d-0.34.0/src/pipeline/query_pipeline.rs:109`, `:123`), so the stale leaf of a removed collider is skipped.
- The index of a live collider always has its `collider_to_entity` entry written at insertion (`physics.rs:612`, `:1335`).
- A Rust test pins it: despawn, an update with `dt < FIXED_DT`, then a raycast through the old position returns -1.
- Decision (3) concerns event translation, not query answers.
- Tests that must fail first, before their fix:
- `worker-bridge.test.ts`: a `getStateHash` pending at `destroy()` rejects with `AbortError`, in B and in A.
- `hyperion.test.ts`: with a throwing collision callback, the tick completes, the next callback runs, `ids.advance` runs, and `console.error` fires once per streak.
- `worker-bridge.test.ts`: a Mode B worker `error` message rejects `ready()`.
- `ring-buffer.test.ts`: after two flushes, `extractUnread(sab, head1)` returns only the first flush and the next call the rest, including across a wrap.
- `hyperion.test.ts`: a Mode C facade on a fake physics loader dispatches a collision event. Today nothing fires, because `_init` has no caller.
- Rust tests:
- The sorted table: several controllers created out of order, then a 0-tick update after a create, a destroy and a despawn.
- Filters:
  - a sensor is hit with flags 0 and skipped with bit 0;
  - groups use `And` mode with the same packing as `SetCollisionGroups`;
  - `exclude` skips every collider of the body;
  - flags 0 give today's answers on a fixed scene.
- Bridge tests. `FakeWorker.postMessage` must record what it is sent; today it records nothing.

Mode B:
- two `tick-done`s before one drain give two frames, in order;
- a `tick-done` without `physics` on a physics build queues EMPTY and clears the table;
- a query issued before `bridge.tick` is posted before the tick message, and one issued after it goes in a later message;
- a result settles by id;
- `destroy` gives `AbortError`; `onerror` gives an `Error` naming it.

Mode A:
- an empty-world `tick-done` with `physics` queues its frame;
- the render worker's message has no `physics` and the same transfer list.

Mode C:
- capture happens in both the `count > 0` and the empty branch;
- a query answers at call time: a command issued after the call does not change it;
- a build without physics rejects with the named `Error`.
- Facade tests, over two bridge shapes: a C-shaped synchronous fake and an A/B-shaped deferred fake.
- Drains happen before and after `bridge.tick`.
- `ids.advance` runs after both. Mutation check: moving it between the drains fails the C shape.
- Callbacks run between preTick and postTick.
- A command issued in a callback reaches the same frame's flush in the A/B shape, and the next frame's in the C shape.
- The table is applied before callbacks: `isGrounded` inside a callback reads the event's update.
- `destroy()` inside a callback: no further callback, no `bridge.tick`, no render.

Rewrites:
- `physics-api.test.ts:56-69` and `hyperion.test.ts:139`;
- the 8 `_wasm` injections, onto a fake port;
- the `_forgetEntity` test (`hyperion.test.ts:1198-1222`) gains a positive control: the call must also happen once its conditions hold.
- The harness check of the exit criterion runs on the physics build from decision (2), in every mode it runs. It covers:
- a sensor enter/exit pair through `onSensorEnter`/`onSensorExit`;
- a raycast and a `queryAABB`, with and without `includeSensors`;
- `isGrounded` flipping as a kinematic controller lands on a floor;
- in Mode A, events surviving a frame that empties the world.
- User documentation (JSDoc):
- the time rule, with the preTick/postTick table;
- inside a callback, SystemViews still hold the update before the event's;
- in A/B each dependent query costs a round trip, so issue independent queries together;
- commands issued while paused are not seen by queries until an update runs;
- a body created this frame cannot be queried until a fixed tick has run;
- the raycast is solid, and `exclude` avoids the self-hit.
- A facade-level snapshot restore is not wired today; `entity-id-allocator.ts:15-32` notes the same resync for the allocator. When it is wired, it must also drop queued frames and the table.

### Revisit if

- A measured case in A/B where queries per frame still cost too much after batching. Then add persistent per-update probes carried in the frame (Godot RayCast2D style), or an explicit batch API.
- Contact-force volume grows too large. Rapier's default threshold is 0 (`rapier2d-0.34.0/src/geometry/collider.rs:705`) and the engine never sets one, so an opted-in pair reports once per fixed tick, up to 10 times per update. Then add a threshold option to `collider()`/`enableEvents`.
- Step 10 rewrites Mode A's filter or forwarding (`worker-bridge.ts:272`, `:303-310`). The capture must stay in the ack statement, and the pin test must stay green.
- SystemViews start refreshing at frame start, before preTick. Then move the drains with them, so `isGrounded` and SystemViews keep describing the same update.
- Pinning causes backpressure under worker lag: the `BackpressuredProducer` queue grows. Measure before relaxing it.
- Games need grounded transitions that a lagging worker batches away: when two updates drain in one frame, postTick sees only the newest table. Then add `onGroundedChange` edge events to the frame.
- Users ask for a callback raycast or for synchronous Mode C queries. Then add the Mode C escape hatch; a callback overload stays sugar over the Promise.
- Safari/WebKit or another engine is measured to deliver worker messages or microtask checkpoints differently from the HTML event loop assumed here. The FIFO and the flush-before-tick rule rest on that model; the step-9 Safari legs run the harness check.
- Decision (2) picks a build path that loads physics without the `ready { physics }` handshake. Then route presence detection through that path.
- The supervisor learns to declare a worker dead. That declaration must then fail the bridge like `onerror`.
- A facade-level snapshot restore is wired. Queued frames and the table must then be dropped at the restore, as the allocator resyncs.

## q2-physics-build: (2) How an app and the harness get the physics build

**Decision:** Round step 8b, fork (2): how an app and the verification harness get the physics WASM build (ts/wasm-physics, feature physics-2d) in Modes A, B and C, in dev and in the production bundle. The fork also covers how the choice is reported, gated and tested, and what happens when the chosen build is missing or wrong.

**Chosen:** (a) A `physics?: false | '2d'` option of `Hyperion.create`, default false. This is the shape of the masterplan and of Phase 15 §3.1. It is resolved at runtime by a new `ts/src/wasm-loader.ts`. The loader's only two dynamic imports are two one-line glue modules: `wasm-glue-core.ts` (typed) and `wasm-glue-physics.ts`, whose re-exports sit under `// @ts-ignore`, so tsc never needs ts/wasm-physics.

How the build is loaded and checked:
- The build name travels in the ECS worker's init message (Modes A and B) or goes to `createDirectBridge` (Mode C).
- 'ready' reports the features read from the loaded build's exports (InitOutput).
- `Hyperion.create` fails fast in every mode when the chosen build does not load, or loads without physics-2d. There is no silent fallback to core and no retry in another mode.
- Mode B's ready gets a reject, and every worker gets onerror and onmessageerror handlers.
- `worker.format: 'es'` makes `vite build` work again; today it fails.

The production physics build is physics-2d only (Phase 16 I-6). It is gated at 400 KiB gz, plus an export-set check.

The harness selects the physics build with `?physics`. On that page only, a last 'Physics' tab is added. The default page keeps its 10 tabs, its ids and its M4 gate.

The stale-WASM hook, gpu-infra.sh and `preflight --full` also cover ts/wasm-physics. Every GPU leg rebuilds both builds at HEAD and records their SHA-256 and the features the page reports.

### Options as weighed

- **(a) config option + isolated literal glue modules (chosen)** — `HyperionConfig.physics?: false | '2d'` maps to `WasmBuild` 'core' | 'physics-2d'. `wasm-loader.ts` holds the only two `import()` calls of glue: `build === 'physics-2d' ? import('./wasm-glue-physics.js') : import('./wasm-glue-core.js')`. Each glue module is `export * from` plus `export { default } from` its wasm-pack directory, the physics lines under `// @ts-ignore`. The ECS worker receives the build in its init message; Mode C calls the loader on the main thread.
  - Pros: It is the approved shape. hyperion-masterplan.md:833 reads `physics: '2d',  // false | '2d' | '3d' — determina quale WASM caricare`, and the Phase 15 design :88 reads 'The TS layer selects the correct binary at `Hyperion.create({ physics: '2d' })` time'. · The choice is made at runtime, per engine, in every mode, from one bundle: the harness can switch per page, and an app per configuration. · A literal `import()` is a form every bundler follows (Rollup/Vite, webpack, Parcel, esbuild). The engine source uses no Vite API, so canvas apps and desktop embedding are served like games. · Each glue drives its own binary, which is wasm-bindgen's contract. A page without physics never fetches the physics glue or binary. The judge's dist has separate chunks (judge-d2-e3-build-phys.log:6-13): `wasm-glue-core-82G1qN6n.js 5.83 kB`, `wasm-glue-physics-BaJCcs1_.js 7.07 kB`, `hyperion_core_bg-CbxQRse3.wasm 200.18 kB │ gzip: 70.77 kB` and `hyperion_core_bg-B5iD4UbZ.wasm 871.63 kB │ gzip: 339.15 kB`. · tsc passes both with and without ts/wasm-physics (judge E3: `tsc-nophys rc=0`, `tsc-phys rc=0`). · In dev only the physics glue module fails, and only when requested. d2cr-vite-dev.log shows `Failed to resolve import "../wasm-physics/hyperion_core.js" from "src/wasm-glue-physics.ts"`. The core path and the unit tests never touch it. · A bundle built without the physics build fails at build time, loudly, never in a user's browser (judge E3: `build-nophys rc=1`, `Could not resolve "../wasm-physics/hyperion_core.js" from "src/wasm-glue-physics.ts"`). · The existing test seams stay: `createDirectBridge(loadWasm)` (worker-bridge.ts:382-384), FakeWorker and `Hyperion.fromParts`.
  - Cons: Every `vite build` needs both directories (E3: rc=1 without ts/wasm-physics). A fresh clone must build both WASMs before bundling, and `preflight --full` must build them first. · `@ts-ignore` hides a wrong physics specifier from tsc. `vite build` and the env-gated real-WASM test catch it. · Every bundle carries the physics glue and binary as assets: 871.63 kB raw on disk or CDN, downloaded only when chosen. · tsc still needs ts/wasm for the core glue; the existing TS2307 gotcha does not change.
- **(a-glob) config option + `import.meta.glob` (the product lens's prototype, pq-wasm-loader.glob.ts)** — `import.meta.glob(['../wasm/hyperion_core.js', '../wasm-physics/hyperion_core.js'])`, with a runtime error when the chosen key is absent from the map.
  - Pros: A bundle builds without ts/wasm-physics (pq-vite4.txt: built, with no physics asset). A missing build fails only the configuration that asks for it. · tsc needs no physics directory.
  - Cons: It is a Vite-only API. An app that bundles the engine with webpack, esbuild or Parcel gets no loader, which fails bundler independence for the three markets. · Bundles can be silently partial. pq-vite3 and pq-vite4 differ only by the missing `hyperion_core_bg-B5iD4UbZ.wasm 871.63 kB` asset. A CI that forgot the physics build would ship a bundle where `physics: '2d'` fails only in users' browsers. · The modules the glob loads are untyped.
- **(a-typed) config option + typed literal imports for both builds (the correctness lens's prototype)** — `export const load = () => import('../wasm-physics/hyperion_core.js')`, without @ts-ignore, next to the core one.
  - Pros: The physics glue gets full types.
  - Cons: tsc requires ts/wasm-physics (pq-tsc2.txt: `src/wasm-loader.ts(7,14): error TS2307: Cannot find module '../wasm-physics/hyperion_core.js'`). preflight.sh:66 would stop on every checkout without a physics build. · The extra types add nothing that the runtime export check (`featuresOf`) does not already verify on the real build.
- **(a-inline) the physics import written next to today's core import** — A second literal `import('../wasm-physics/hyperion_core.js')` in engine-worker.ts:41 and in worker-bridge.ts:384.
  - Pros: Fewest files.
  - Cons: Vite's dev import analysis fails the whole module that holds a missing literal specifier (d2cr-vite-dev.log; builds map: vite dep-Dm0c1Wj2.js:40726-40753). Without ts/wasm-physics the engine worker and worker-bridge.ts would fail with a 500 on every page, core included. · It makes two copies of the selection, with `@ts-ignore` in two central files.
- **(a-url) one glue, the .wasm chosen by URL (Phase 15 design §3.5, :141-147)** — Only the core glue is imported; for physics it is called as `default({ module_or_path: new URL('../wasm-physics/hyperion_core_bg.wasm', import.meta.url) })`.
  - Pros: One typed glue and no @ts-ignore. · It works today: both binaries import the same single function (d2cr-imports-wasm*.txt: `__wbg___wbindgen_memory_de265df8aadd6273`).
  - Cons: It drives a binary with another binary's glue, outside wasm-bindgen's contract. Any import that only physics code adds (logging, a panic hook, js-sys) would become a LinkError on the physics build only. · The 13 physics-only functions get no JS wrappers; they are reachable only as raw exports. · It builds in the very mismatch that the features check exists to catch.
- **(e) an injected loader or URL in the public config** — `HyperionConfig.wasm?: string | (() => Promise<Glue>)`, supplied by the app.
  - Pros: No bundler needed. The app controls hosting and CDN, and the engine bundle references no physics build.
  - Cons: It moves packaging to every app: boilerplate for every user. · A function cannot be posted to a worker, so Modes A and B need a URL of the glue JS. Bundlers cannot see that URL, so the app copies glue and binary itself, and can pair the wrong ones. · It departs from the masterplan's `physics: '2d'`. · It stays possible as a later additive option (a `wasmUrl` per build): `default({ module_or_path })` already accepts a URL.
- **(f) two worker entries** — `engine-worker-core.ts` and `engine-worker-physics.ts`, each statically importing its glue; the bridges choose the worker URL.
  - Pros: Each worker chunk statically holds its glue, so there is no dynamic import inside the worker.
  - Cons: The two ECS-worker construction sites (worker-bridge.ts:109-112, 228-231) become four, plus a shared worker body. · Mode C still needs a loader on the main thread. · It has the same requirement for both directories at bundle time. That is more surface for the same properties as (a).
- **(b) a build-time alias** — `resolve.alias` maps one specifier to ts/wasm or ts/wasm-physics, chosen by an environment variable.
  - Pros: No runtime selection code and one import site.
  - Cons: It is Vite-only. · It gives one build per dev server or bundle: no per-page switch for the harness, and two dev servers for the M4 page and the physics page. · An app chooses at bundle time, not in `Hyperion.create`. · tsc needs `paths`.
- **(c) always physics** — ts/wasm is built with physics-2d; there is one build.
  - Pros: No selection code.
  - Cons: Every app pays about 267 KB gz more. pq-sizes.out after wasm-opt: core 70,517 B, physics 337,867 B. · The 200 KB gate (ts/package.json:15) has to go. · Canvas apps and desktop embedding pay for physics they do not use, and `physics: false` no longer means anything.
- **(c') harness only: the physics build written into ts/wasm** — Run the physics build with --out-dir ts/wasm whenever the harness needs physics.
  - Pros: No engine code.
  - Cons: The harness never imports WASM itself: main.ts:73-74 calls `Hyperion.create`. Which build it gets depends on whichever script ran last. · Apps get no path to the physics build, and the exit criterion's wiring tests in every mode have nothing to test.
- **(g) a subpath entry imported by the app** — `import { physics2d } from 'hyperion-engine/physics-2d'; Hyperion.create({ physics: physics2d })`.
  - Pros: Apps without physics never reference the physics build: no asset in their dist and no requirement at bundle time.
  - Cons: A worker cannot receive a module from the main thread, so Modes A and B still need a physics worker entry or a URL. That leads back to (f) or (e). · It departs from the masterplan's string shape. · The repo is not a package yet (ts/package.json:4, `"private": true`).

### Sub-decisions

- **The mechanism** → (a): a config option plus isolated literal glue modules behind `wasm-loader.ts`. (why: It is the only option that has all four properties:
- it is the approved API shape;
- it chooses at runtime, in every mode, from one bundle;
- it needs no bundler-specific API;
- it fails loudly at bundle time rather than in a user's browser.

Its cost, both builds needed to bundle, falls on the engine's own build, which `preflight --full` already pays (preflight.sh:71 and :73 build both).)
- **The loader form: glob, typed literal, isolated literal or inline** → Two one-line glue modules, the physics one under `// @ts-ignore`. The loader is the only module that imports them. A text test forbids any other import of `../wasm*/hyperion_core.js` in ts/src, except the two glue files and the env-gated real-WASM test. (why: Judge E3 at 68eaca1:
- tsc returns 0 both with and without ts/wasm-physics;
- `vite build` returns 1 without it (`Could not resolve ...`) and 0 with it.

Isolating the specifier keeps the dev failure inside the physics glue (d2cr-vite-dev.log); written inline, the same failure would break the engine worker on every page. The glob is Vite-only and produces silently partial bundles (pq-vite3/pq-vite4). The typed form stops preflight.sh:66 without the physics build (pq-tsc2).)
- **Bundler independence for the three markets** → A literal `import()`, plus wasm-bindgen's own `new URL('hyperion_core_bg.wasm', import.meta.url)` inside each glue, unchanged. No Vite API in engine source. A `wasmUrl` per build stays a later additive option. (why: Rollup/Vite, webpack 5 and Parcel follow these forms. esbuild needs the binary copied, as it already does for today's core glue. `default({ module_or_path })` already accepts a URL, so a CDN option later is one parameter.)
- **How Modes A, B and C load** → A and B: the ECS worker receives `{ type: 'init', commandBuffer, build }` (worker-bridge.ts:169, :337; engine-worker.ts:16-19). It statically imports `wasm-loader.ts` and calls `loadEngineGlue(msg.build)`.

C: `createDirectBridge(loadWasm = loadEngineGlue, build = 'core')` calls `loadWasm(build)` (worker-bridge.ts:384, :390-391).

Mode A's render worker loads no engine WASM and does not change (render-worker.ts:13-16). (why: The build name is a string and survives a structured clone. The test seam keeps its call form: the two test sites call `createDirectBridge(fake)` (worker-bridge.test.ts:91, :102), and a fake that ignores the argument still fits.)
- **Does 'ready' report physics?** → Yes: `{ type: 'ready', features: { physics2d, devTools, physicsDebug } }`. `featuresOf(raw)` computes it from the InitOutput that `default()` returns, which engine-worker.ts:42 and worker-bridge.ts:391 discard today:
- `physics2d` holds only if all 13 physics-only exports are functions;
- `devTools` if `engine_state_hash` is present;
- `physicsDebug` if `engine_physics_debug_ptr` is present.

The result is exposed as `EngineBridge.wasmFeatures` and `engine.wasmFeatures`. (why: The export set is what PhysicsAPI actually uses: physics-api.ts:61-74, plus `memory`, which InitOutput carries (`readonly memory: WebAssembly.Memory;` at core d.ts:270 and physics d.ts:346).

It catches a loaded build that is not the one requested, in either direction. The two binaries' import sets are identical, so a swapped pair would instantiate silently.

Judge E5: the physics d.ts has exactly 13 functions the core one lacks:
- engine_character_grounded and engine_character_sliding;
- engine_collision_events_count and engine_collision_events_ptr;
- engine_contact_force_events_count and engine_contact_force_events_ptr;
- engine_physics_body_count;
- engine_physics_configure;
- engine_physics_overlap_aabb and engine_physics_overlap_circle;
- engine_physics_overlap_results_ptr;
- engine_physics_raycast and engine_physics_raycast_result_ptr.

No Rust change is needed.)
- **A dev warning** → Two warnings, dev only, once per engine:
1. When a physics command that a build without physics-2d drops (opcodes 17-46, 48, 49, 51, 52) is enqueued while `wasmFeatures.physics2d` is false. It is raised by `BackpressuredProducer`, the one choke point for EntityHandle, PhysicsAPI, raw and replay. The text says to pass `physics: '2d'` to `Hyperion.create`.
2. When a build with physics-2d is loaded and `physics` was not '2d'. (why: Without physics-2d these commands are parsed and dropped in silence (command_processor.rs:967-1005, 'Without physics, they are no-ops.'). A forgotten `physics: '2d'` therefore gives bodies that never move, with no message. Opcodes 47 and 50 are excluded because the core build handles them (:951, :1008).)
- **Behaviour when the selected build fails to load** → Fail fast in every mode. `Hyperion.create` rejects with a `WasmBuildError`, which carries:
- the build;
- the reason, 'load' or 'missing-feature';
- the specifier;
- the npm script that builds the WASM.

The error is not retried in another mode, and there is no fallback to core; the bridge is destroyed first.

Other changes:
- Mode B's ready gets a reject.
- Worker 'error' messages carry `stage: 'wasm-load'`.
- Every worker gets onerror and onmessageerror handlers. A worker that fails to start without posting anything still falls back to the next mode, as today.
- main.ts catches the rejection of `create` and writes it into the overlay. (why: Today Mode B hangs forever: its ready has no reject (worker-bridge.ts:117-120), and an error message is only logged (:131-132). No onerror or onmessageerror handler exists in ts/src (grep).

A retry cannot succeed, because the same build fails again. In Mode A the canvas is already transferred (worker-bridge.ts:223), so B or C would run with renderer null (hyperion.ts:210-217).

A silent fallback to core turns every physics call into a no-op (command_processor.rs:967-969). And main() has no catch today (main.ts:280).)
- **Vite worker format and the production bundle** → `worker: { format: 'es' }` in ts/vite.config.ts. `npm run build` joins `preflight --full`, with a dist check that both hashed binaries are present. One GPU leg runs on the production bundle. (why: Judge E1 at 68eaca1: `vite build` returns 1 with `[vite:worker-import-meta-url] Invalid value "iife" for option "worker.format" - UMD and IIFE output formats are not supported for code-splitting builds.` (judge-d2-e1.log:6). With 'es' it builds (pq-vite-head-es.txt; judge E3, return code 0).

The workers are already module workers (`{ type: "module" }`, worker-bridge.ts:109-112 and 228-235). Whether es workers run from dist on the device cannot be proved headless, hence the leg.)
- **The canonical production physics build** → physics-2d only (`build:wasm:physics:release`), without physics-debug or dev-tools. (why: Phase 16 invariant I-6 (:306-307) and §3.2 (:99: the production physics build 'does NOT include it'). physics-debug adds 7,974 B gz, and dev-tools 32,551 B more (pq-sizes.out). The product lens wanted the debug render in the shipped build; that is a packaging question for later (see revisitIf).)
- **Which variant the harness loads (:physics, :release or :dev)** → Whatever ts/wasm-physics holds, reported by `wasmFeatures` in the console next to the mode line. The 8b GPU legs pin the plain `build:wasm:physics`, rebuilt at HEAD. (why: The default page runs the plain `build:wasm` (no dev-tools), so plain on both pages is the symmetric pair. It is also what an app ships: the release profile, where `:release` only adds a second wasm-opt pass of about 1%.

`:dev` is `wasm-pack --dev` (opt-level 1 per the root Cargo.toml) with dev-tools and physics-debug; Phase 16 §3.2 (:101-102) made it the harness variant. It stays usable, and its checks can key off the reported features, but it is not what the exit criterion's 'build fisica' means.)
- **How the harness selects the build** → A URL flag, `?physics`, read by `harnessPhysics(search)` in ts/src/demo/physics-flag.ts as `new URLSearchParams(search).has('physics')`. It combines with `?mode=`. No separate dev server. (why: It follows the same pattern as `harnessMode` (demo/preferred-mode.ts) and `isBenchMode` (demo/bench-flag.ts). One dev server serves both pages, which a build-time switch could not do.)
- **Where the harness check lives, and the M4 gate** → A last tab, 'Physics', present only with `?physics`. The default page keeps its 10 tabs, its ids and its M4 gate. tab-runner.js gains a 'Physics' entry in KEYS; capture.js and compare.mjs stay untouched.

On the physics page, parity is checked two ways:
- the statuses of the 10 shared tabs must equal the default page's;
- an env-gated headless test must give byte-identical SoA rows on both real builds for the same command stream. (why: capture.js throws at any tab count other than 10 (`if (tabs.length !== TAB_KEYS.length) throw`, capture.js:69-70), and it is SHA-pinned. Ids are allocated fresh-first, so a new tab before 2D Twins would shift its mover ids; a last tab shifts nothing.

What the check asserts is fork (1)'s decision. This fork only guarantees that it can neither skip nor pass vacuously: without the physics build the page does not start and shows the error.)
- **A physics size gate** → Yes:
- `check:wasm-size:physics` fails above 400 KiB gz (409,600 B) for the whole physics binary, using zlib's default level like `check:wasm-size`.
- `check:wasm-exports` checks that the release physics binary has no `engine_state_hash` and no `engine_physics_debug_ptr`, and that the core binary has none of the 13 physics-only exports. (why: The physics build measures 337,867 B gz after wasm-opt (pq-sizes.out), 82% of the gate. Phase 15's 400 KB gate (design :112) was on the delta over core, but the total is what a physics app downloads.

The export check proves I-6 exactly, which a size gate can only suggest. Today preflight.sh:73-75 prints the physics size but gates nothing.)
- **Extend guard-stale-wasm.sh and preflight to ts/wasm-physics** → Yes.
- guard-stale-wasm.sh (:22-29) and gpu-infra.sh `root_notes` (:220-234) also check ts/wasm-physics, as advisories: they report it missing when the navigated URL carries `physics`, and older than the Rust source when it exists. A hermetic hook test makes the new branch fire.
- `preflight --full`: build both WASMs before tsc and vitest, run both gates, run vitest with `HYPERION_REAL_WASM=1`, then run `npm run build` and the dist check.
- Plain `preflight` stays unchanged. (why: Today both scripts check ts/wasm only, and the hook even says 'Physics is not in that build at all' (guard-stale-wasm.sh:29). preflight runs tsc (:66) and vitest (:67) before any WASM build (:70-76), so a real-WASM test there would test whatever stale build is on disk.)
- **Rebuild at HEAD before GPU legs** → Yes. Before every 8b leg, rebuild both: `npm --prefix ts run build:wasm && npm --prefix ts run build:wasm:physics`. Record `shasum -a 256` of both binaries and the page's `wasmFeatures` in the evidence. (why: On this Mac, ts/wasm-physics predates step 8's sprite-light radius commit 28d4160 (harness map). Which variant the directory holds depends on the last script run.)
- **What is deferred** → To step 9:
- a features stamp on `CommandTape`;
- the vacuous 'Physics debug render' check, which passes whenever the plugin installs, on any build (harness map).

To step 10: Mode A's fallback after `transferControlToOffscreen` for errors that are not load errors. (why: Both checks were already there before this step, and neither is about choosing the build. The post-transfer trap belongs with step 10's rework of Mode A, which follows 8b (round order 8 → 8b → 8c → 10 → 9).)

### Reasoning

The owner's criterion (best product, best quality) and the exit criterion (wiring tests in every mode, plus a harness check with the physics build) both point to a runtime choice in `Hyperion.create`:
- It is the masterplan's API (hyperion-masterplan.md:833) and the approved Phase 15 decision (design :88).
- A literal `import()` needs no bundler API, so it serves the three markets equally.
- One dev server and one production bundle can serve both the default page and the physics page.

The three lenses agreed on that much. They disagreed on four points: the loader form, the shipped variant, the M4 gate and the failure policy.

I re-ran the load-bearing experiments in a throwaway clone at 68eaca1, whose ts/src is identical to b60ba08's:
1. The production bundle is broken today: `vite build` exits 1 with the IIFE worker error. With `worker.format: 'es'` it builds.
2. Two one-line glue modules, with the physics one under `@ts-ignore`, give these results:
   - tsc returns 0 with and without ts/wasm-physics;
   - without ts/wasm-physics, the bundle fails loudly (exit 1, `Could not resolve`);
   - with ts/wasm-physics, it builds (exit 0) with separate chunks, so the core page never fetches physics.
3. Comparing the type declarations, the physics build adds exactly 13 exports, and InitOutput carries `memory`.

Rulings:
- Loader form: the product lens's glob loses on bundler independence and on silently partial bundles; its own runs pq-vite3 and pq-vite4 show the bundle quietly dropping the physics asset. The correctness lens's typed imports lose because tsc would require the physics build (pq-tsc2) and stop preflight.sh:66. The cost lens's isolated `@ts-ignore` glue wins. Isolation matters because Vite's import analysis fails whichever module holds a missing specifier (d2cr-vite-dev.log): written inline, that module would be the engine worker itself.
- Shipped variant: the product lens wanted physics-debug in the shipped build. That loses to Phase 16 I-6 (:306-307), and the debug variant stays an npm script whose features the page reports.
- Failure policy: fail-fast beats a fallback to core, because the core build drops every physics command in silence (command_processor.rs:967-1005). It also beats a retry, because the same build fails again, and Mode A has already transferred the canvas (worker-bridge.ts:223), so B or C would run without a renderer. Today Mode B even hangs, with no reject and no onerror.
- M4 gate: it cannot run on an 11-tab page without editing the SHA-pinned capture.js (:69-70). So the Physics tab exists only on `?physics`, and parity there is proved by tab statuses plus a headless byte-identity test on both real builds.

Risks, named:
- A fresh clone cannot bundle without the physics build.
- Every bundle carries the physics asset.
- The physics page gets no M4 pixel proof.
- That es workers run from dist is proved only by the bundle leg.
- ts/wasm-physics holds whichever variant was built last; the page reports it and the legs pin it.

Not verified by me: vitest with vi.mock of the glue modules while ts/wasm-physics is absent. The permission system denied that run. The design does not depend on it, since unit tests mock `./wasm-loader` and never transform a glue module.

Cleanup: the permission system also denied `rm -rf` of my clone. Both of these remain and need removing:
- /private/tmp/claude-501/s/071674104610/scratchpad/step8b-panel/tmp-judge-d2
- /private/tmp/claude-501/s/071674104610/scratchpad/step8b-panel/judge-d2-aside

My logs:
- /private/tmp/claude-501/s/071674104610/scratchpad/step8b-panel/judge-d2-e1.log
- /private/tmp/claude-501/s/071674104610/scratchpad/step8b-panel/judge-d2-e3-build-nophys.log
- /private/tmp/claude-501/s/071674104610/scratchpad/step8b-panel/judge-d2-e3-build-phys.log
- /private/tmp/claude-501/s/071674104610/scratchpad/step8b-panel/judge-d2-e3-tsc-nophys.txt
- /private/tmp/claude-501/s/071674104610/scratchpad/step8b-panel/judge-d2-e3-tsc-phys.txt
- /private/tmp/claude-501/s/071674104610/scratchpad/step8b-panel/judge-d2-core-fns.txt
- /private/tmp/claude-501/s/071674104610/scratchpad/step8b-panel/judge-d2-phys-fns.txt

The repo stayed clean at b60ba08, with no worktree added.

### Design notes for the plan

- New `ts/src/wasm-loader.ts`; apart from its two imports it is pure. It exports:
- `export type WasmBuild = 'core' | 'physics-2d'`;
- `export interface WasmFeatures { readonly physics2d: boolean; readonly devTools: boolean; readonly physicsDebug: boolean }`;
- `export const NO_WASM_FEATURES`;
- `export const PHYSICS_2D_EXPORTS`, the 13 names;
- `export function featuresOf(raw: unknown): WasmFeatures`. `physics2d` holds only if every name is a function on `raw`; `devTools` if `engine_state_hash` is; `physicsDebug` if `engine_physics_debug_ptr` is.
- `export function buildFor(physics: false | '2d' | undefined): WasmBuild`;
- `export type EngineGlue = typeof import('./wasm-glue-core.js')`;
- `export async function loadEngineGlue(build: WasmBuild): Promise<EngineGlue>`. It holds the only two `import()` calls; the physics namespace is cast to EngineGlue, and a rejection is rethrown as `WasmBuildError(build, 'load', cause)`.
- `export class WasmBuildError extends Error { readonly build: WasmBuild; readonly reason: 'load' | 'missing-feature' }`. Its message names the specifier and the script, e.g. `npm run build:wasm:physics`.
- `export function checkWasmBuild(build: WasmBuild, features: WasmFeatures | null, warn?: (m: string) => void): void`. Physics requested without `physics2d`: throw 'missing-feature'. Core requested with `physics2d`: one dev warning. `null`: no check.
- New `ts/src/wasm-glue-core.ts`, exactly `export * from '../wasm/hyperion_core.js'; export { default } from '../wasm/hyperion_core.js';`. New `ts/src/wasm-glue-physics.ts`, the same two lines for `../wasm-physics/hyperion_core.js`, each preceded by `// @ts-ignore -- ts/wasm-physics is optional at type-check time (gitignored)`. This exact content passed tsc with and without the directory in the judge's E3.
- `ts/src/types.ts`:
- HyperionConfig (:7-23) gains `physics?: false | '2d'`, with a JSDoc naming the build script.
- `ResolvedConfig.physics: false | '2d'` defaults to false. ResolvedConfig literals in tests need the field.
- `validateConfig` (:111-136) throws on any other value before any worker starts: `physics: '3d' is not available: use false or '2d'`. This matches how `spawnIs2D` throws on an unknown mode (:97-101).
- `ts/src/engine-worker.ts`:
- InitMessage (:16-19) gains `build: WasmBuild`.
- It statically imports `loadEngineGlue` and `featuresOf` from `./wasm-loader`.
- Lines :41-42 become `const glue = await loadEngineGlue(msg.build ?? 'core'); const raw = await glue.default(); features = featuresOf(raw); wasm = glue as unknown as WasmEngine;`.
- :48 posts `{ type: 'ready', features }`.
- :50 posts `{ type: 'error', error: String(e), stage, build }`, where `stage` is 'wasm-load' when loadEngineGlue or default() fails and 'init' when engine_init fails.
- `ts/src/worker-bridge.ts`:
- EngineBridge (:54-89) gains `readonly wasmFeatures: WasmFeatures | null`, null until ready.
- Mode B, `createWorkerBridge(mode, build = 'core')`:
  - the init message (:169) carries the build;
  - the ready promise (:117-120) gets a reject;
  - an 'error' message (:131-132) rejects with WasmBuildError when `stage === 'wasm-load'`, and with an Error otherwise;
  - `worker.onerror` and `onmessageerror` reject with a retryable WorkerStartError;
  - 'ready' stores `msg.features`;
  - a rejected ready, or destroy, settles pending state-hash requests with null (:194-200).
- Mode A, `createFullIsolationBridge(canvas, build = 'core')`:
  - the init message (:337) carries the build;
  - the ECS worker's 'ready' stores the features;
  - `readyReject` (:263-265) uses the same WasmBuildError mapping;
  - both workers get onerror and onmessageerror handlers.
- Mode C, `createDirectBridge(loadWasm: (build: WasmBuild) => Promise<unknown> = loadEngineGlue, build: WasmBuild = 'core')`:
  - it calls `loadWasm(build)` (:384);
  - `const raw = await wasm.default()` (:390-391) gives the features and InitOutput's `memory`; the Mode C PhysicsAPI wiring of fork (1) consumes `memory`;
  - a rejection becomes WasmBuildError.
- `ts/src/hyperion.ts`, `create` (:148-222):
- `const build = buildFor(config.physics)` is passed to all four bridge sites (:184, :187, :190, :205).
- After `await bridge.ready()`, call `checkWasmBuild(build, bridge.wasmFeatures)`.
- The catch (:195-200) calls `bridge?.destroy()` and then rethrows a WasmBuildError instead of trying the next mode. The last-resort Mode C (:203-208) never runs after one.
- Extract the mode loop as `selectBridge(chain, makeBridge, build)` with injected factories, so the policy can be unit-tested.
- Add a public `get wasmFeatures(): WasmFeatures`, which returns `bridge.wasmFeatures ?? NO_WASM_FEATURES`.
- When `__DEV__` is set and `physics2d` is false, call `bridge.commandBuffer.setPhysicsAbsentListener(...)` with the warning text.
- `ts/src/backpressure.ts`:
- `export const PHYSICS_ONLY_COMMANDS: ReadonlySet<number>`, the opcodes 17-46, 48, 49, 51 and 52.
- `setPhysicsAbsentListener(fn: ((cmd: number) => void) | null)`. The listener is called once, on the first such command that is enqueued or written, and then cleared.
- A text test checks the set against the no-op arm of command_processor.rs (:967-1005).
- Build configuration:
- `ts/vite.config.ts`: add `worker: { format: 'es' }`.
- `ts/package.json`, new script `check:wasm-size:physics`: gzipSync of `wasm-physics/hyperion_core_bg.wasm`; fail above 400*1024 B.
- `ts/package.json`, new script `check:wasm-exports`: list the exports with Node's `WebAssembly.Module.exports(new WebAssembly.Module(bytes))`. The release physics binary must have the 13 names and lack `engine_state_hash` and `engine_physics_debug_ptr`; the core binary must have none of the 13.
- `scripts/preflight.sh`, `--full` only; without `--full` nothing changes:
- Move `build:wasm:release` (:71) and `build:wasm:physics:release` (:73) before tsc (:66).
- Replace the printed physics size (:74-75) with the two new checks.
- Run vitest as `HYPERION_REAL_WASM=1 npm test`.
- Then run `npm run build`, and check that `ls dist/assets/hyperion_core_bg-*.wasm | wc -l` gives 2.
- Hooks and GPU scripts:
- `.claude/hooks/guard-stale-wasm.sh` (:22-29) adds a ts/wasm-physics branch: missing, when `tool_input.url` contains `physics`; stale, against the Rust source, when present. Add a hermetic test under `.claude/hooks/tests/` that makes the branch fire.
- `gpu-infra.sh` `root_notes` (:220-234) reports ts/wasm-physics the same way.
- The gpu-check SKILL.md section 1 tells 8b legs to build both WASMs.
- The harness:
- New `ts/src/demo/physics-flag.ts` with `harnessPhysics(search: string): boolean`.
- `main.ts` (:73-74) passes `physics: harnessPhysics(location.search) ? '2d' : false`.
- The mode line (:75) also logs `engine.wasmFeatures`.
- TABS (:17-28) gets a Physics tab last, only with the flag.
- `main()` at :280 gets a `.catch` that writes the error into the overlay.
- tab-runner.js KEYS (:24) gets `'Physics': 'physics'`.
- capture.js and compare.mjs stay untouched.
- Red first, wasm-loader.test.ts:
- `featuresOf`: all 13 names present gives `physics2d`; any one missing gives false; the `devTools` and `physicsDebug` flags; a non-object gives NO_WASM_FEATURES.
- `buildFor`.
- `checkWasmBuild`, in both directions.
- `validateConfig` rejects '3d' and `true`. This is red today, since there is no physics field.
- Red first, text tests:
- `PHYSICS_2D_EXPORTS` equals the `pub fn engine_*` names under `#[cfg(feature = "physics-2d")]` in crates/hyperion-core/src/lib.rs.
- `PHYSICS_ONLY_COMMANDS` equals the no-op arm of command_processor.rs.
- No file under ts/src names `../wasm` or `../wasm-physics`, except the two glue modules and the real-WASM test.
- Red first, worker-bridge.test.ts:
- FakeWorker (:10) records `structuredClone(msg)` of every postMessage.
- Modes B and A:
  - init carries `build: 'physics-2d'`;
  - 'ready' with features sets `wasmFeatures`;
  - `{ type: 'error', stage: 'wasm-load' }` rejects ready with WasmBuildError (red: Mode B hangs today);
  - `onerror` rejects (red: there is no handler).
- Mode C:
  - the loader is called with 'physics-2d';
  - the features come from the fake's `default()` result;
  - a loader rejection becomes WasmBuildError.
- Red first, a new engine-worker.test.ts (none exists today):
- Stub `self` with a postMessage spy and use `vi.mock('./wasm-loader')`.
- Post init with a build: the loader receives that build, and 'ready' carries `featuresOf(raw)`.
- When the loader rejects, the worker posts `{ type: 'error', stage: 'wasm-load', build }`.
- Red first, the policy of `create`, tested through `selectBridge`:
- A WasmBuildError in Mode A is rethrown without trying B or C, and the bridge is destroyed.
- A WorkerStartError falls back to the next mode.
- A missing feature found after ready is rethrown.

Red first, backpressure.test.ts: the physics warning fires once, on the first physics opcode. It never fires on 47 or 50, and never without a listener.
- Env-gated real-WASM test, `describe.skipIf(!process.env.HYPERION_REAL_WASM)`:
- It follows the d5cr probe pattern: `vi.stubGlobal('crossOriginIsolated', true)` and `default({ module_or_path: readFileSync(...) })`, loaded through `loadEngineGlue`.
- `featuresOf` gives the expected features on both real builds.
- One command stream gives byte-identical transforms, bounds, renderMeta, texIndices and primParams on both builds. The stream has 2D and 3D entities, a parent, lights and a sprite light.
- It fails, rather than skips, when the flag is set and a WASM directory is missing.
- GPU legs of 8b:
- First rebuild both WASMs at HEAD and record their SHA-256.
- `?physics&mode=B`, `?physics&mode=C` and `?physics&mode=A`: the Physics tab, plus statuses of the 10 shared tabs equal to the default page's.
- The default page's M4 compare against the step-8 base; no change is expected.
- A production-bundle leg: `npm --prefix ts run build`, then `vite preview` with the COOP/COEP headers of vite.config.ts :10-15. `/` must fetch only the core binary and `/?physics` only the physics one; the network list is the evidence.
- Optional negative leg: with ts/wasm-physics moved aside, `?physics` shows the WasmBuildError in the overlay in B, with no hang. Restore the directory right after.
- Docs:
- CLAUDE.md: update the gotcha 'The harness loads ts/wasm' with `?physics`. Record that `npm run build` works again with es workers. Add the `physics` option, `wasmFeatures`, the fail-fast rule and the two new size and export checks. The TS2307 gotcha stays, for ts/wasm only.
- docs/deployment-guide.md: both binaries are hashed assets, and only the selected one is fetched.

### Revisit if

- The engine becomes a package that apps consume (ts/package.json:4 is `"private": true` today). Then add an optional `wasmUrl` per build, for CDN hosting or for esbuild without `new URL(…, import.meta.url)` support. Also consider a define, not a glob, to strip the physics branch from the bundles of apps that never use physics.
- A '3d' physics build exists. Then add `physics: '3d'`, a third glue module and a third WasmBuild value.
- App developers need the physics debug render (F3) outside the engine repo. Then give the dev variant its own output directory (e.g. ts/wasm-physics-dev) and glue, selected by something like `physics: { dim: '2d', debug: true }`, instead of overwriting ts/wasm-physics.
- Vite/Rollup gain IIFE code-splitting for workers, or the project leaves Vite: re-check `worker.format` and the production-bundle leg.
- A Vite upgrade fails import analysis on missing dynamic targets of modules that were never requested. The core path in dev would then need ts/wasm-physics too.
- The physics binary approaches 400 KiB gz (337,867 B today). Analyse it with twiggy (Phase 15 §3.3) before raising the gate.
- The env-gated cross-build row test finds any byte difference. Investigate it as a real divergence between the builds; never relax the test.
- The M4 capture tool is re-pinned in a later step. Then add the physics page to it, in place of the status-parity substitute.
- Step 10's rework of Mode A finds that non-load failures after `transferControlToOffscreen` need a policy other than today's fallback.

## q3-handle-generation: (3) Whether the fix of collider_handle_to_entity, which ignores the generation (crates/hyperion-core/src/physics.rs around 471-474), goes into this step, and in what form

**Decision:** Decision 3 of step 8b: whether the fix of `collider_handle_to_entity` goes into the step, and in what form. That function looks a collider up by arena index alone (`crates/hyperion-core/src/physics.rs:471-474`), so a removed collider's last `Stopped` is attributed to whichever entity's collider reused the index. The decision also settles the structure, the purge point, the red tests, the 9 test sites, HSNP and state_hash, the export of Rapier's REMOVED flag, and how the defect would be documented if it were deferred.

**Chosen:** Fix it in 8b as the step's first task: Rust only, red tests written and seen failing first, in its own revertable commit, before any TS wiring.
- **Map.** `collider_to_entity` becomes `HashMap<ColliderHandle, u32>`, keyed by the full handle. Never a per-index slot.
- **Purge list.** A new `removed_colliders: Vec<ColliderHandle>` is filled only by `remove_live_collider` (when the removal succeeds) and by `remove_body_and_colliders` (the body's `colliders()`, read before the remove). It is drained inside `HyperionPhysicsWorld::step()`, right after both event-channel drains.
- **REMOVED flag.** A second commit in 8b exports Rapier's REMOVED flag as `removed: u8` at byte 10 (the record stays 12 bytes). TS exposes it as `CollisionEvent.removed` through the shared `drainCollisionEvents`.
- **Harness check.** The physics-build check asserts a pickup-and-respawn in one frame in Modes B, C and A.

### Options as weighed

- **(a) Full-handle map: `HashMap<ColliderHandle, u32>` plus a `removed_colliders` list purged in `step()` (CHOSEN, with the REMOVED flag as a second commit)** — Key the reverse map by the whole `ColliderHandle` (index plus generation).
- Pass 2 and restore insert an entry, only for an entity with an `ExternalId`.
- The two removal helpers record the handles they remove.
- `step()` removes those keys after translating that step's events.
- The lookup is `get(&handle).copied()`.
  - Pros: Every lookup is exact, for live colliders and for colliders removed since the last step. The removed handle and the one that reuses its index coexist until the step that reports the removal. · Both possible omissions fail safe. A missed insert drops one event, as an unmapped entity does today. A missed removal record only leaks memory: Rapier's arena keeps one arena-wide generation that grows on every remove (`rapier2d-0.34.0/src/data/arena.rs:27-32, 353-367`), so a full handle never repeats. · Measured red to green by the judge at b60ba08. At HEAD: `test result: FAILED. 1 passed; 11 failed`. With the fix: `ok. 12 passed`, and the churn test gives `200 Stopped, 200 Started, 0 misattributed`. · Feature matrix with the fix: `--all-features` 459 (447 + 12), physics-2d 404 (392 + 12), dev-tools 304, default 268. `clippy --all-features --all-targets -D warnings` is clean, and the wasm32 physics build compiles. · No WASM export, event layout, HSNP or state_hash change. The standard WASM is byte-identical (the cost lens compared them with cmp); the physics build grows by +940 B gz. · Attribution no longer depends on how commands batch against fixed steps, so it is the same across refresh rates, modes, worker lag and replay. · The P3-5 'always write the slot' rule (`physics.rs:609-611`) becomes unnecessary, because a new handle can never match a stale key.
  - Cons: The 9 test sites that write the Vec by raw index change, mechanically. · A SipHash lookup costs 6.6-22.7 ns against 0.75-1.65 ns for the Vec (two lens measurements, native). That is negligible within a frame. · A future removal path outside the two helpers would leak entries. The bound assertions catch that for the paths they exercise. · The map must never be iterated unsorted (Invariant I-2). Today only get, insert and remove are used.
- **(b) Per-index Vec slot holding the full handle, plus a side list of removed (handle, id)** — The lookup compares the full handle stored in the index slot; on a mismatch it searches the side list, which is cleared after the step.
  - Pros: Same user-visible result as (a). · O(1) lookups with no hashing.
  - Cons: Two structures with a precedence rule to keep consistent. · A removal site that forgets to record DROPS the old Stopped once its index is reused. That is P1-14c again on that path: it fails by losing data. · The same 9 test-site edits as (a).
- **(c) Keep the index-only Vec for live colliders, plus a map or linear list of removed handles consulted first** — The smallest diff: removed handles resolve through the side structure, everything else through `vec[idx]`.
  - Pros: The smallest change and no test-site churn.
  - Cons: Live lookups stay index-only. A missed removal record falls through to the reused index, which is exactly today's defect. · The linear-list variant is quadratic in removal frames: the cost lens measured 7.21-7.72 ms against 5.61-5.94 ms at 2000 removals in one update (+1.8 ms).
- **(d) Rapier `user_data` for live colliders, plus a side map of removed handles** — Store the external id in `Collider::user_data`, resolve live handles through the arena's generation-checked `get`, and resolve removed ones through a side map.
  - Pros: Live lookups are generation-checked by Rapier itself, with no reverse map for live colliders.
  - Cons: `user_data` defaults to 0, which is a valid external id. A collider built without it resolves to entity 0. · Restore must set it again. · It still needs the same side map and purge as (a), so it is more code for the same result.
- **(e) A per-index (generation, id) slot alone** — Compare the generation stored in the index slot, with no side structure.
  - Pros: The smallest code change.
  - Cons: Measured wrong by two lenses: C1-C4 give `[]`, the churn gives `0 Stopped, 200 Started over 200 frames`, and the self-replacement Stop is lost (`C5 events = [((0, 1), 0)]`). Pass 2 overwrites the slot before the step translates the old Stopped. · p15 passes it (`P15 ... = [(0, 1)]`, ok), so p15 alone cannot guard this regression.
- **(f) Clear the entry when a collider is removed** — The pre-audit mechanism.
  - Pros: Trivial.
  - Cons: It drops every removal Stopped (audit P1-14c), and p15 fails.
- **(g) Move Pass 2 (collider creation) after the step in `fixed_tick`** — Translate the removal Stops before any collider can reuse the index, and keep the index-keyed Vec.
  - Pros: No data-structure change.
  - Cons: Every new collider joins the simulation one fixed tick (16.7 ms) later. · A dynamic body created together with its collider would step once without mass. CLAUDE.md: a dynamic body without a collider 'won't move under gravity or forces'. · Trajectories, state_hash and the replay of existing tapes would change. That is a simulation-wide behavior change to fix a lookup.
- **(h) Synthesize the Stops at removal time and suppress Rapier's REMOVED events** — Walk the removed collider's pairs before removing it.
  - Pros: No reverse-map lifetime rule.
  - Cons: Rapier keeps the started state of pairs crate-private, so this needs a parallel tracker of started pairs. · Stops would arrive in frames that ran no step, with a risk of duplicates or misses.
- **(i) Defer: document only, or filter unmatched ends in TS** — Wire 8b with the index-only map. Either document the limitation, or have PhysicsAPI drop Stops for pairs it never saw start.
  - Pros: No Rust change in 8b.
  - Cons: The first release that delivers events would ship end and exit events naming the wrong, live entity, and would lose the removed entity's own end. It hits the most common game loop: destroy on hit, then spawn. · TS cannot detect or repair it: ids arrive already translated, and the misnamed entity is alive. · The TS filter turns phantom ends into missing ones. The exported `drainCollisionEvents` (`ts/src/index.ts:84`) still returns the wrong pairs. · The every-mode tests and the harness check would have to avoid the window, then be rewritten after the fix.

### Sub-decisions

- **What is the defect, and is it reachable once 8b delivers events?** → Real, a class rather than one case, and reachable by default.
- Any collider removal leaves its arena index free for immediate LIFO reuse. There are six paths: despawn, a spawn on a live id, CreateRigidBody on a live body, CreateCollider on a live collider, DestroyRigidBody and DestroyCollider.
- Any collider created before the first step after that removal takes the index. Its window covers the same batch, any 0-tick frames in between, and, in Modes A/B, frames the worker folds into one push.
- The removed collider's `Stopped(REMOVED)` then names the new collider's entity, and the removed entity's own end is lost.
- Started events, contact-force events and queries are unaffected. (why: The cause:
- Arena reuse is LIFO and immediate (`arena.rs:259-273, 353-367`).
- The removal Stop is emitted at the next step with the old handle (`physics_pipeline.rs:525-526`; `narrow_phase.rs:337-397`).
- Pass 2 writes the reverse map before that step (`engine.rs:340-347`; `physics.rs:604-612`).

Outputs at HEAD:
- All six paths give `stopped = [(0, 3)]`, and so does the 0-tick variant.
- Pickup-and-respawn gives `[((10, 12), 1, 1)]`.
- Both sides removed gives `[((3, 4), 1)]`, a pair that never touched.
- Two sensors replacing their colliders with no despawn give `stopped = [(20, 31), (21, 30)]`.
- Churn gives `200 misattributed`.

In 8b, `_dispatch` fires `onCollisionEnd` and both named ids' `onSensorExit` (`ts/src/physics-api.ts:241-268`). A 0-tick frame is every other frame at 120 Hz, since `FIXED_DT` = 1/60 (`engine.rs:19`).)
- **Does a test reproduce it?** → Yes. The judge's 12 tests use dynamic bodies, because kinematic-fixed pairs fire nothing. Eleven fail at b60ba08 and one guard passes; all 12 pass with the fix. (why: Logs and test file are in the scratchpad: judge-d3-red-head.txt (`FAILED. 1 passed; 11 failed`), judge-d3-green-fix.txt (`ok. 12 passed`) and judge-d3-tests.rs.txt.

Every test asserts three things:
- the LIFO premise (`col_index(new) == idx_old`);
- delivery to the removed entity;
- absence of the new entity.

The correctness lens showed why delivery matters: an assertion of absence alone passed under the per-index generation slot while every Stop was dropped.)
- **Does the fix enter 8b, and where?** → Yes, as 8b's first task: Rust only, red tests first, in its own commit (tests plus fix, preflight green), before any TS wiring, A/B transport or harness work. (why: 8b is the first step that hands events to apps: `PhysicsAPI._init` has no caller today. So no user has ever seen the wrong behavior, and no test or harness fixture of 8b should ever encode it. The fix is independent of decisions 1 and 2, and a `git revert` isolates it.)
- **Which structure?** → `HashMap<ColliderHandle, u32>` keyed by the full handle (std HashMap, like `joint_map` and `character_map` at `physics.rs:258, 267`).
- Insert in Pass 2 and in restore, only when the entity has an `ExternalId`.
- Look up with `get(&handle).copied()`.
- Never use a per-index generation slot.
- Never iterate the map unsorted. (why: `ColliderHandle` derives Hash and Eq (`collider_handle.rs:2`), and full handles are unique over the arena's life.

It is the only measured variant where both omissions fail safe. A per-index slot drops the Stop (two lenses: C1-C4 `[]`, churn 0/200). The index-plus-side-map variant falls back to today's defect when a record is missed.)
- **When, and by what mechanism, are removed entries purged?** → Inside `HyperionPhysicsWorld::step()`, right after both channel drains: `for h in self.removed_colliders.drain(..) { self.collider_to_entity.remove(&h); }`.
- `remove_live_collider` pushes its handle only when `collider_set.remove` returns `Some`.
- `remove_body_and_colliders` extends the list with `rigid_body_set.get(body).colliders()` before `rigid_body_set.remove`.
- Never purge at the end of `update`.
- `reset` and `snapshot_restore` build a fresh world, so the list starts empty. (why: Rapier takes every queued removal at the start of each step and reports it in that step (`physics_pipeline.rs:525-526, 584-597`). Hyperion removes colliders only in `process_commands`, never mid-tick: every removal site is in `command_processor.rs` (1442, 1483).

An update can run 0 ticks (`engine.rs:214-218`), so a purge at frame end would drop the Stop.

Measured by the judge:
- after a 0-tick frame the map holds `collider_set.len() + 1` entries;
- after the step, on all six paths, `collider_to_entity.len() == collider_set.len()`;
- after 200 churn frames the map holds 2 entries for 2 colliders.)
- **Which red tests come first?** → In `crates/hyperion-core/tests/verify_physics.rs` (new p20 and up), with gravity 0 and a dynamic body in every firing pair:
- the six removal paths, through one helper. For CreateCollider, use a rejected shape (ball radius 0) so that only the far collider competes for the freed index.
- the 0-tick frame: `update(FIXED_DT * 0.25)`, asserting `tick_count()` unchanged and the entry still present.
- pickup-and-respawn on a fixed sensor;
- both sides removed;
- two sensors replacing their colliders with no despawn;
- 200-frame churn with the map-size bound.

Also:
- a guard that passes before and after: self-replacement gives Stopped then Started (0,1). It is the test that fails a per-index generation slot.
- p15 tightened to `stopped == [(0, 1)]` (order-normalized). (why: Without the fix, every test except the guard fails. Today p15 asserts only `any(a == 0 || b == 0)` (`verify_physics.rs:799`), so it accepts a misattributed `(0, 3)` and also passes the generation-slot variant.

Putting the tests in verify_physics.rs keeps the 8 integration files that CLAUDE.md lists.)
- **What happens to the 9 test sites that index the map by raw arena index?** → Convert them mechanically:
- `pw.collider_to_entity.insert(handle, id)` at `physics.rs` 1643-1645, 1738-1740, 1956-1958, 1989-1990, 2030-2033, 2064-2067, 2096-2097 and 2122-2123;
- `assert_eq!(engine.physics.collider_to_entity.get(&col_handle), Some(&0))` at `engine.rs:2843-2845`. (why: grep confirms exactly these sites. Every one already holds the handle. The judge applied the conversion, and the whole matrix stays green.)
- **Do HSNP and state_hash stay untouched?** → Yes: no HSNP version bump and no hash change. (why: Neither reads the map:
- `state_hash` hashes only bodies, `joint_map` and `character_map`, in sorted order (`engine.rs:1177-1220`).
- In the snapshot module, the only write to the map is in restore (`physics.rs:1330-1335`), and no serializer reads it.

With the fix, verify_snapshot (5) and verify_determinism (4) pass under `--all-features`, inside the 459 total.)
- **Should Rapier's REMOVED flag be exported?** → Yes, in 8b, as a second commit after the fix and before decision 1's A/B transport fixes the record.
- **Rust.** `pub removed: u8` at byte 10, next to `is_sensor`, plus `pub _pad: u8`. The record stays 12 bytes. It is filled from `event.removed()`.
- **TS.** `CollisionEvent.removed: boolean`, read by `drainCollisionEvents` as `getUint8(off + 10) !== 0`. It is passed to the collision and sensor callbacks as a trailing argument while they stay positional (or as a field of an event object, if decision 1 changes the shape).
- **Semantics.** True when at least one collider of the pair left the simulation (entity destroyed, collider or body destroyed or replaced, spawn on a live id); false when the colliders separated. (why: Measured by the judge: `removed flag: separation [((0, 1), 0)], DestroyCollider [((0, 1), 1)], despawn [((0, 1), 1)]`. It is the only signal that tells a removal from a separation when the entity survives.

Cost:
- The size test still gives 12, and `offset_of!(…, removed) == 10`.
- TS changes are the interface, one read and the two `toEqual` fixtures (`ts/src/physics-api.test.ts:30-31`).
- Old builds write zeros (`physics.rs:502`), which read as false.

Why `removed` means only 'left the set': Rapier also reports disabled colliders as removed (`physics_pipeline.rs:545-553`), but Hyperion never disables one (grep: 0 matches for `set_enabled`).

I chose a `removed` byte over the cost lens's `flags` bitfield because it mirrors `is_sensor`, and a `!== 0` parser stays compatible with per-side bits later.

Precedent: bevy_rapier exposes the same flag on `CollisionEvent::Stopped(_, _, flags)` (Context7, /dimforge/bevy_rapier events.md).)
- **What does leaving the fix out mean for the exit criterion and for a user?** → It would not block the letter of the criterion ('wiring tests in every mode, a harness check on the physics build'), but:
- The tests and the check would have to avoid every collider creation within a fixed step of a removal, or encode wrong pairs.
- Any end-event check that touches a removal would depend on timing across B, C and A.
- Users would get misattributed and lost ends that TS cannot repair: ghost overlaps (the destroyed entity is never removed from an app's overlap set), exits for entities that never entered, and ends between entities that never touched. (why: Window and worker:
- The window widens with 0-tick frames (`engine.rs:214-218`).
- The Mode A/B worker pushes every unread byte up to the write head before `engine_update` (`ts/src/engine-worker.ts:70-74`), while Mode C pushes once per frame (`ts/src/worker-bridge.ts:465-470`).

On the 1b criterion:
- Literally, the 1b criterion (round plan row 1b) concerns external-id reuse, and the 1b design separated this defect ('Separato, da registrare', `docs/plans/2026-09-27-id-reuse-design.md:94`). So deferral does not literally violate 1b.
- But the quarantine's documented premise is true only with the fix: `ts/src/entity-id-allocator.ts:27-28` ('Rapier's last event naming the old entity has been produced') and `ts/src/physics-api.ts:311-316` ('the last sensor exit ... still reaches the callbacks registered for the old entity').)
- **What does the harness check on the physics build need for this?** → A pickup-and-respawn in one JS turn:
- Scene: a dynamic player with `gravityScale(0)` sits inside a fixed sensor coin with events on. Destroy the coin and spawn the next coin elsewhere.
- Assert in Modes B, C and A that the exit names the collected id with `removed` true.
- Assert that no event names the new coin before it is touched. (why: Commands written in one JS turn land in one push in every mode, so the check fails deterministically without the fix and passes with it.

It also cannot pass vacuously: nothing arrives if events are unwired or lost in A/B transport, and the wrong id arrives if attribution is wrong.

A dynamic body is needed because Rapier's default ActiveCollisionTypes drops kinematic-fixed pairs (critic correction 4).)
- **Is there a dependency on decision 1 (A/B transport)?** → Yes. Decision 1 must meet three conditions:
- Capture events in the handler that acks, before Mode A's `entityCount > 0` filter.
- Queue them in order.
- Drain them in `_dispatch` before `ids.advance`.

It should carry the raw 12-byte records and parse them with the shared `drainCollisionEvents`, so the flag reaches every mode with one parser. Its wiring tests should include despawning the last pair in Mode A. (why: Mode A drops a `tick-done` for an empty world after acking it (`ts/src/worker-bridge.ts:258-272`), so the final removal Stop would be lost otherwise. The fix is engine-side and cannot cover a lossy transport.)
- **Keep SipHash, or another hasher?** → Keep the std HashMap with its default hasher. If a profile ever shows wide queries as hot, switch internally to a no-dependency hasher over the packed (index, generation) pair. Do not re-add `rustc-hash`. (why: The cost is about +12 us per 2000-hit query (cost lens) and nothing measurable on a mass-despawn frame. CLAUDE.md records that `rustc-hash` left the graph in the rapier 0.34 upgrade.)
- **What gets documented after the fix?** → In code:
- The 'Known, not fixed' comment (`command_processor.rs:1465-1482`) becomes the rule, and the docs of `despawn_physics_cleanup` and `remove_live_collider` change to match.
- The field docs and the `step()` doc in `physics.rs` change.

JSDoc on `onCollisionEnd`, `onSensorExit` and `CollisionEvent` states the guarantee:
- every started pair of a removed collider ends with one event naming it, at the first fixed tick after the removal;
- the id stays quarantined until then;
- a replaced collider gives an end, then a start, in the same frame.

In CLAUDE.md:
- the event layout (`:568`);
- the full-handle key;
- quarantine rule (3) now holds without exception;
- in the same commit, the drift `max_force_magnitude` to `total_force_magnitude` (`:181`, `:569`; the code has `total_force_magnitude` at `physics.rs:204`).

Close the round plan §4 entry (line 121) and the 1b design row (line 94). (why: Users get a positive guarantee instead of a caveat.

The Stopped-then-Started order is measured: `self replacement: events = [((0, 1), 1), ((0, 1), 0)]`. It follows from Rapier's step order, which handles removals before computing contacts.)
- **If the owner overturns this and defers, how is the wrong-entity Stopped documented?** → - Commit the red tests as `#[ignore]`, with the reason.
- Add a CLAUDE.md gotcha, and JSDoc on `onCollisionEnd`, `onSensorExit` and `drainCollisionEvents`. They name the window (a collider created between a removal and the next fixed tick, including across 0-tick frames and, in A/B, across frames the worker folds into one push) and the two effects (the removed entity's end never arrives; a newer entity, or two that never touched, receive it).
- Add a round plan §4 entry recording the exception to the quarantine's promise.
- Keep the harness check away from that window. (why: It is the honest minimum. Its length, and the fact that the workaround cannot be applied from TS, are the case for fixing it.)

### Reasoning

**Verdict.** All three lenses recommend the same fix: a full-handle map plus a purge list, in 8b. I re-checked the load-bearing claims in the code and the Rapier source, re-ran the defect and the fix myself, and agree. I also correct two framing points and settle the lenses' small disagreements.

**1. The mechanism holds in the source.**
- Rapier's `Arena` has one `generation` field that grows on every remove, and `remove` pushes the freed index onto the free-list head, which the next insert pops (`rapier2d-0.34.0/src/data/arena.rs:27-32, 259-273, 353-367`).
- `PhysicsPipeline::step` takes the removed colliders at its start (`physics_pipeline.rs:525-526`). The narrow phase then emits `Stopped(a, b, REMOVED)`, or `REMOVED|SENSOR`, with the stored old handles, only for pairs whose start was emitted (`narrow_phase.rs:337-397`).
- In Hyperion, `fixed_tick` runs `physics_sync_pre`, whose Pass 2 writes `collider_to_entity[idx]`, before `step()` (`engine.rs:340-347`; `physics.rs:604-612`).
- The lookup throws the generation away (`physics.rs:471-474`).
- Removals happen only in `process_commands`, through two helpers (`command_processor.rs:1430-1450, 1455-1491`), reached from six call sites (`:468/489, 1102, 1109, 1127, 1139, 1153, 1160`).

**2. The defect is wider than the recorded 'Stopped(3,2)'.** In a throwaway `--shared` clone at b60ba08 I wrote 12 tests with dynamic bodies. Each asserts the LIFO premise, delivery to the removed entity, and absence of the new one. At HEAD the run gives `test result: FAILED. 1 passed; 11 failed`:
- All six removal paths give `stopped = [(0, 3)]`, and so does the 0-tick variant.
- Pickup-and-respawn gives `[((10, 12), 1, 1)]`.
- Both sides removed gives `[((3, 4), 1)]`.
- Two sensors replacing their colliders with no despawn give `stopped = [(20, 31), (21, 30)]`.
- A 200-frame collect-and-respawn churn gives `200 Stopped, 200 Started, 200 misattributed`: every collected coin's exit goes to the new coin, and the collected coin never gets its own. An app's overlap set therefore leaks one ghost per pickup.
- Started events, contact-force events and queries are unaffected.

8b is the first step that delivers these events (`_dispatch` at `ts/src/physics-api.ts:241-268`, called at `ts/src/hyperion.ts:876`). The window covers 0-tick frames (every other frame at 120 Hz) and, in A/B, frames the worker folds into one push (`ts/src/engine-worker.ts:70-74`). TS cannot see or repair the error: the ids arrive translated, and the misnamed entity is alive.

**3. The fix is small and verified.** I applied the cost lens's F1 diff, changed `remove_live_collider` to record only on a successful remove, then added the `removed` byte.
- With the fix: `ok. 12 passed`, and the churn gives `0 misattributed; map len 2 colliders 2`.
- On all six paths, `collider_to_entity.len() == collider_set.len()` after the step. A 0-tick frame keeps the removed entry (`len == colliders + 1`); the next step purges it.
- Matrix: `--all-features` 459 (460 with the flag test), physics-2d 404, dev-tools 304, default 268. `clippy --all-features --all-targets -D warnings` is clean, and the wasm32 physics build compiles.
- The diff (fix, flag and 9 test sites) is `3 files changed, 58 insertions(+), 79 deletions(-)`.
- HSNP and state_hash are untouched by construction: `engine.rs:1177-1220` never reads the map, and the snapshot module only writes it at restore (`physics.rs:1330-1335`).

**4. The structure.** It must hold the removed handle and its index's new owner at the same time. Two lenses measured that a per-index generation slot drops every Stop in the window, and that p15 still passes it. The full-handle map is the only variant where a missed insert costs one event and a missed removal record costs only memory. I prefer it to (b) and (c), whose omissions lose a Stop or fall back to the defect.

**5. Purge point.** Inside `step()` after both drains is exactly late enough. Rapier reports every pending removal in that step, and an update may run 0 steps.

**6. The REMOVED flag.** All three lenses want it, so I settled only the form:
- `removed: u8` at byte 10, mirroring `is_sensor`, rather than a `flags` bitfield.
- A second commit, so the Rust fix stays reviewable alone and decision 1's transport carries the final record from the start.
- Measured semantics: separation 0, `DestroyCollider` with the entity alive 1, despawn 1.
- bevy_rapier exposes the same flag (checked with Context7).

**7. Two corrections to the lenses.**
- **The 1b criterion.** The product and correctness lenses say deferral 'breaks the 1b criterion'. Literally, that criterion (round plan row 1b) concerns external-id reuse, and the 1b design deliberately separated this defect (`id-reuse-design.md:94`). What deferral does break is the promise the quarantine was built to keep (`entity-id-allocator.ts:27-28`, `physics-api.ts:311-316`) and the same user-visible guarantee. The conclusion is unchanged.
- **Breadth.** The defect is reachable with no despawn at all (two collider replacements), on every removal path, and on every frame of a pickup loop. It is not an edge case.

**8. Rejected alternatives.**
- I added an option the lenses did not list: move Pass 2 after the step. It keeps the Vec, but it delays every collider by a tick and changes trajectories, state_hash and tape replay. That is too large a behavior change to fix a lookup.
- Deferral keeps 8b smaller only on paper. Its tests and harness check would have to avoid the window, then be rewritten. Its first event release would ship wrong ids that users cannot repair.

**Housekeeping.**
- The permission system denied `rm -rf` of my clone, /private/tmp/claude-501/s/071674104610/scratchpad/step8b-panel/tmp-judge-d3, and I did not work around it. It is a `--shared` clone whose working tree has the fix applied, so deleting it does not affect the repository; someone with permission should remove it.
- The repository is untouched: `git status --short` is empty, and HEAD is b60ba08.
- Evidence files, all in /private/tmp/claude-501/s/071674104610/scratchpad/step8b-panel/: judge-d3-red-head.txt, judge-d3-green-fix.txt, judge-d3-matrix.txt, judge-d3-fix-and-flag.diff and judge-d3-tests.rs.txt.

### Design notes for the plan

- **Commit sequence in 8b.**
- **Task 1 (Rust only).** Write the red tests, run them and see them fail, implement the fix, run preflight, then make one commit with tests and fix. Reviewer: `physics-integration-checker`.
- **Task 2.** The REMOVED flag (Rust struct and TS parse), one commit. Reviewer: `protocol-sync-checker`, because the commit changes a cross-language memory layout.
- Then the wiring of decisions 1 and 2. Run `scripts/preflight.sh` at each commit.
- **`crates/hyperion-core/src/physics.rs`, struct `HyperionPhysicsWorld`.**
- `pub collider_to_entity: std::collections::HashMap<ColliderHandle, u32>`. Doc: keyed by the WHOLE handle; Rapier reuses a removed collider's index at once (LIFO) while its removal `Stopped` arrives at the next step under the OLD handle; never iterate it unsorted (Invariant I-2).
- `pub removed_colliders: Vec<ColliderHandle>`. Doc: handles removed since the last step; filled only by the two removal helpers; drained by `step`.
- `new()` starts both empty.
- **`crates/hyperion-core/src/physics.rs`, functions.**
- `step()` (`:342-372`): after the two `try_recv` loops, add `for h in self.removed_colliders.drain(..) { self.collider_to_entity.remove(&h); }`, and update its doc.
- `collider_handle_to_entity` (`:471-474`): `self.collider_to_entity.get(&handle).copied()`.
- Pass 2 (`:604-612`): `if let Some(e) = ext_id { physics.collider_to_entity.insert(col_handle, e.0); }`. Delete the P3-5 'always write the slot' comment.
- restore (`:1330-1335`): `physics.collider_to_entity.insert(col_handle, ext_id);`.
- **`crates/hyperion-core/src/command_processor.rs`.**
- `remove_live_collider` (`:1430-1450`): `if physics.collider_set.remove(h, &mut physics.island_manager, &mut physics.rigid_body_set, true).is_some() { physics.removed_colliders.push(h); }`.
- `remove_body_and_colliders` (`:1455-1491`): before `rigid_body_set.remove`, add `if let Some(rb) = physics.rigid_body_set.get(body_handle) { physics.removed_colliders.extend_from_slice(rb.colliders()); }`. The two field borrows are disjoint; it compiles.
- Rewrite the comment block `:1465-1482` ('Known, not fixed') into the rule, and fix the docs of `despawn_physics_cleanup` (`:1359-1366`) and `remove_live_collider` that say the map 'is left as it is'.
- **Red tests in `crates/hyperion-core/tests/verify_physics.rs`** (new p20 and up, with a group comment 'step 8b: collider index reuse'). Copy the helpers from the judge's file, /private/tmp/claude-501/s/071674104610/scratchpad/step8b-panel/judge-d3-tests.rs.txt: `despawn`, `sensor`, `col_index`, `pair`, `far`, `overlapping_pair`, `collect`.

Common setup: gravity 0, and a dynamic body in every firing pair (Rapier's default ActiveCollisionTypes drops kinematic-fixed pairs). Each test asserts three things:
- (i) the LIFO premise, `col_index(&e, new) == idx_old`;
- (ii) the exact Stopped pair, order-normalized;
- (iii) no event names the new id.

The tests:
- **(1) The six removal paths, through one helper.** Despawn; a spawn on the live id; `CreateRigidBody` on the live body; `CreateCollider` with a rejected shape (ball radius 0, so no competing collider); `DestroyRigidBody`; `DestroyCollider`. After the step, also assert `collider_to_entity.len() == collider_set.len()`.
- **(2) 0-tick.** Despawn, then `update(FIXED_DT * 0.25)`, asserting `tick_count()` unchanged, no events, and `collider_to_entity.len() == collider_set.len() + 1`. Then create the far collider: Stopped (0,1).
- **(3) Pickup-and-respawn.** A dynamic player 10 inside fixed sensor 11 with events. Despawn 11 and spawn sensor 12 far away in one batch: exactly `[((10,11), stop, sensor)]`.
- **(4) Both sides removed** while two far colliders are created: exactly `[((0,1), stop)]`.
- **(5) Two replacements, no despawn.** Fixed sensors 30 and 31 replace their colliders with dynamic bodies 20 and 21 inside: stops `{(20,30), (21,31)}`.
- **(6) Churn.** 200 frames of despawn-and-respawn inside a fixed sensor: 200 Stopped each naming the collected coin, 200 Started each naming the new one, and the map length equal to `collider_set.len()` at the end.
- **(7) Guard, green before and after.** Self-replacement contains Stopped (0,1) and Started (0,1). This is the test that fails a per-index generation slot.
- **p15** (`:799`) becomes `assert_eq!(stopped_normalized, vec![(0, 1)])`.
- **The 9 internal test sites, converted mechanically:**
- `physics.rs` 1643-1645, 1738-1740 and 1956-1958 (two handles each, drop the `resize` lines);
- 1989-1990, 2096-2097 and 2122-2123 (one handle each);
- 2030-2033 and 2064-2067 (loops);
- `engine.rs:2843-2845` becomes `assert_eq!(engine.physics.collider_to_entity.get(&col_handle), Some(&0))`.

The test at `physics.rs:1698` ('events should be dropped when collider_to_entity mapping is absent') keeps working: an empty map drops the events.
- **The REMOVED flag, Rust side.**
- In the struct (`physics.rs:186-196`), `_pad: [u8; 2]` becomes `pub removed: u8` (byte 10: 1 when a collider of the pair left the simulation) plus `pub _pad: u8`.
- `translate_collision` (`:497-503`) writes `removed: if event.removed() { 1 } else { 0 }, _pad: 0`.
- Update the literal at `:1905`.
- Test: `size_of == 12`, `offset_of!(HyperionCollisionEvent, removed) == 10`, a separation (TeleportBody far away) gives 0, `DestroyCollider` with the entity alive gives 1, despawn gives 1.
- **The REMOVED flag, TS side.**
- `CollisionEvent` (`ts/src/physics-api.ts:33-38`) gains `removed: boolean`.
- `drainCollisionEvents` (`:81-97`) reads `dv.getUint8(off + 10) !== 0`.
- Update the two `toEqual` fixtures (`physics-api.test.ts:30-31`), and add a byte-10 case.
- `_dispatch` passes `e.removed` as an additive trailing argument: `CollisionCallback = (a, b, isSensor, removed)` and `SensorCallback = (other, removed)`. If decision 1 changes the callback shape, it goes into the event object instead.
- Document that `removed` is pair-level (it does not say which side), and that Hyperion never disables colliders.
- **Interface with decision 1 (transport).**
- Carry the raw 12-byte records from the worker and parse them on the main thread with the shared `drainCollisionEvents`. If the worker parses them instead, it must read byte 10.
- Capture them in the handler that acks, before Mode A's `entityCount > 0` filter (`ts/src/worker-bridge.ts:258-272`).
- Queue them in order, not latest-wins, and drain them in `_dispatch` before `ids.advance` (`ts/src/hyperion.ts:875-883`).
- The every-mode wiring tests should include a record with `removed = 1` and, in Mode A, despawning the last pair.
- **Harness check on the physics build.**
- Scene: a dynamic player with `gravityScale(0)` inside a fixed sensor coin with events on, then a second coin far away.
- In one JS turn, destroy the coin the player sits in and spawn the next coin elsewhere.
- Assert in B, C and A that `onSensorExit` of the old coin, and `onCollisionEnd`, name the collected id with `removed` true, and that no event names the new coin before it is touched.
- Contacts fire up to 0.2 units early (`prediction_distance` with `length_unit` 100), so use sensors for exact timing.
- Without the fix the check fails deterministically: LIFO reuse of a single freed index.
- **Edge cases to state in code comments and tests.**
- A multi-tick frame: removals are reported and purged in the first tick, and later ticks have nothing left to resolve.
- Both sides removed: Rapier emits one Stop for the pair.
- A replaced collider: Stopped(removed) then Started in the same frame.
- An entity without `ExternalId`: no entry, so its events are dropped, as today.
- A handle recorded twice, or one never mapped: the purge is a no-op.
- `reset` and `snapshot_restore`: a fresh world, so the list is empty and the rebuilt narrow phase has no pairs to stop, as in Rapier.
- Queries are unaffected: Rapier returns live handles carrying the current generation (`get_unknown_gen`, critic correction 6), and a removed collider is absent from `collider_set` before any step.
- **Documents.**
- JSDoc on `onCollisionEnd`, `onSensorExit` and `CollisionEvent`: the guarantee, plus the replaced-collider order.
- CLAUDE.md:
  - `:568`: the event layout with `removed`;
  - the quarantine gotcha: rule (3) now holds without exception;
  - a sentence on the full-handle key and the purge point;
  - `:181` and `:569`: `max_force_magnitude` becomes `total_force_magnitude` (pre-existing drift; the code has `total_force_magnitude` at `physics.rs:204`);
  - test counts: verify_physics 37 plus the new tests; the physics-2d and `--all-features` totals.
- Round plan §4 line 121 and id-reuse design line 94: mark the defect as fixed in 8b.

### Revisit if

- A profile shows `collider_to_entity` lookups as hot in WASM, for example wide queries with thousands of hits per frame. Switch internally to a no-dependency hasher over the packed handle, and keep the full-handle key and the purge list.
- Hyperion starts disabling colliders (`set_enabled`). Rapier reports disabled colliders as removed (`physics_pipeline.rs:545-553`) without any Hyperion removal site, so their handles must be recorded too, and `removed` would no longer mean only 'left the set'.
- A new collider-removal path appears outside `remove_live_collider` and `remove_body_and_colliders`, for example multibody joints or a batch unload. It must record its handles; otherwise the map leaks, and only the bound assertions of exercised paths would notice.
- A Rapier upgrade changes arena reuse or when REMOVED stops are reported, for example across steps or deferred. The purge point must move. The 0-tick, multi-tick and churn tests pin today's behavior.
- The owner or users need to know which side of a pair was removed. Encode it as bits 0 and 1 of byte 10 (`collider_set.get(h).is_none()` at translation time); the `!== 0` parser stays compatible.
- Decision 1 picks a transport that cannot carry the raw 12-byte records, or that sits behind Mode A's empty-world filter. The flag's path and the last removal Stop would then need their own handling.

## q4-event-scope: (4) The scope of what the wired physics delivers: kinematic pairs, contact-force volume, gravity/scale configuration, callback robustness

**Decision:** Decision (4) of step 8b, on what the wired physics delivers: the hybrid "correct by default" (O3).
(i) Sensors only gain KINEMATIC_FIXED | KINEMATIC_KINEMATIC, at all three places a collider gets its type.
(ii) The contact-force threshold stays at 0 (compared strictly). It is documented, and a Rust test pins its rate.
(iii) Configuration gets both paths:
  - a create-time `physicsConfig { unitsPerMeter, gravity }` with new y-up defaults: 1 and (0, -9.81 x unitsPerMeter), shared by Rust and TS and pinned by a test. reset() and snapshot_restore keep it as the engine's base.
  - a runtime `engine.physics.setGravity(x, y)`, sent as an engine-level command on entity 0. It wakes bodies and re-derives the up of controllers whose up was derived.
  - configure, SetGravity and restore validate their input, and state_hash covers gravity, length_unit and each controller's up.
(iv) All four robustness items:
  - each callback is isolated inside `_dispatch`;
  - pending async answers are settled, if decision (1) makes them async (the getStateHash leak is fixed either way);
  - a one-time dev warning on physics use without the physics build (opcodes 47 and 50 excluded);
  - Mode A/B `ready` rejects and every worker gets onerror.

**Chosen:** O3 — correct by default (hybrid of the three lenses: (i) sensors only, (ii) threshold 0 documented and pinned, (iii) create-time physicsConfig plus runtime setGravity with y-up defaults, (iv) all four robustness items)

### Options as weighed

- **O1 — wire only** — Connect PhysicsAPI to the WASM in every mode and keep the semantics Rapier and 15b have today: default collision types, threshold 0 undocumented, no TS path to engine_physics_configure, and robustness only where the wiring itself needs it.
  - Pros: Smallest diff: no protocol, format or default change, and no Rust tests to rewrite. · Meets the letter of the exit criterion: wiring tests in every mode, plus a harness check.
  - Cons: A kinematic character entering a fixed trigger zone fires nothing. In the cost lens's probes at HEAD, K1 gives events=[]; so do a teleported kinematic sensor (K2b, K3b), a live toggle (K5) and a restored sensor (K6). · The default world (0, +980), length_unit 100 (physics.rs:296-309) falls UP in the engine's y-up, 20-unit default view. Bodies slower than 40 units/s fall asleep after 2 s, and a body can tunnel through a 1-unit floor. · A throwing user callback escapes _dispatch (physics-api.ts:241-279) and the unisolated tickFn (game-loop.ts:147-176), which stops the engine for good. · Mode B create() hangs forever when init fails (worker-bridge.ts:117-119, :131).
- **O2 — wire + (i) + (ii) + (iv), configuration deferred** — O3 without (iii): sensors fixed, contact-force behaviour documented, robustness done, and no TS path or default change for gravity and length_unit.
  - Pros: No new opcode: MAX_COMMAND_TYPE stays 57. · No change to the defaults, and no Rust tests to rewrite. · Closes the silent sensors and the robustness holes.
  - Cons: The first wired physics still falls up in the default view. The only TS workaround is gravityScale(-1) on every body. · The phase-15 promise stays unbuilt: a create-time physicsConfig plus runtime gravity, y-up -9.81 x ppm (phase15 design :373-383, :639, :643-653). Building it later means a second protocol pass.
- **O3 — correct by default (chosen)** — (i) The collision_types_for(is_sensor) helper at all three collider sites.
(ii) Threshold 0, documented, with its rate pinned by a test.
(iii) A create-time physicsConfig with y-up defaults, kept by reset as the engine's base, plus a runtime setGravity through a new engine-level SetGravity command. The command validates, wakes bodies and re-derives up. Restore validates and re-derives up, and state_hash covers the world parameters.
(iv) Callback isolation, settlement of pending answers (if (1) is async), a one-time dev warning, and ready rejection plus worker onerror.
  - Pros: Every common sensor case fires. The cost lens's panel_d4 probes are red at HEAD and green with the three sites, and the full suite stays green (347 lib tests plus every verify_* file). · Out of the box, a body falls down in the default view without sleeping early or tunnelling. · Config and runtime gravity reproduce under reset, ReplayPlayer and snapshot. No format change: HSNP v3 already carries gravity and length_unit (physics.rs:1012-1021). · The engine survives user callback errors and failed starts, and physics misuse on the plain build is explained in dev.
  - Cons: One new opcode (57, MAX_COMMAND_TYPE 58) and its tables, under the drift guard. A stale ts/wasm discards the rest of a batch when it meets 57 (only once setGravity is called). · About 8-12 Rust tests that rely on the old (0, +980, 100) default move to an explicit pixel-world helper. · state_hash values change across the 8b boundary. · An explicit character up is still lost on snapshot restore until HSNP v4. · More code inside a wiring step.
- **O4 — maximal** — O3 plus:
- a per-collider contact-force threshold (new opcode + HSNP v4);
- kinematic collision types on every collider, or a per-collider option;
- character hit events from move_shape;
- a runtime length unit;
- getters.
  - Pros: Closes every gap the lenses named in one step. · HSNP v4 could also carry the explicit up and lighting's ambient/backend.
  - Cons: A snapshot format bump and two new event streams inside a wiring step. · Solid kinematic pairs go through the contact graph, which fires Started inside the prediction distance. The correctness lens saw Started with the character stopped at x=1.2449 against a contact at 1.25. The lenses also measured the volume and time cost: about 227 events/frame and +4-12 % time. · A runtime length unit has no clean semantics: it rescales Rapier's tolerances mid-simulation. · It roughly doubles the review and test surface of the step.
- **O5 — O3 without setGravity** — Only the create-time physicsConfig, with no runtime gravity command.
  - Pros: No new opcode; the defaults are still fixed.
  - Cons: Gravity cannot change in play (flips, low-gravity zones), although the phase-15 design promised it (:639). · Adding it later costs the same work plus another protocol pass.
- **O6 — O3 with the 15b numbers ((0, +980), length_unit 100)** — Expose the configuration but keep the defaults the 15b design picked for a pixel world.
  - Pros: No Rust test churn. · Keeps the masterplan's literal 'length_unit 100' (masterplan :823-825).
  - Cons: In the y-up engine with a 20-unit default view, every user must reconfigure before a body falls down. · The defaults contradict the engine's camera and the phase-15 design (y-up, -9.81 x ppm). · The masterplan's rule is for pixel space, which the default world is not.

### Sub-decisions

- **(i) Rapier's default ActiveCollisionTypes drops kinematic-fixed and kinematic-kinematic pairs. Sensors only, every collider, a per-collider option, or document it?** → Sensors only. A helper `collision_types_for(is_sensor)` returns default | KINEMATIC_FIXED | KINEMATIC_KINEMATIC for sensors and the default otherwise. It is applied in three places:
- `build_collider_shape` (physics.rs:834);
- the live `SetColliderSensor`, next to `set_sensor` (physics_commands.rs:427);
- the snapshot restore chain (physics.rs:1311-1322). (why: Widening one side is enough, because Rapier drops a pair only when BOTH colliders reject it (narrow_phase.rs:753-758). Sensor pairs take the exact intersection test of compute_intersections, which takes no island manager (narrow_phase.rs:707-800), so no dynamics change. The types derive from is_sensor, which is already serialized, so no format change.

The cost lens's probes confirm it:
- At HEAD, K1 (a kinematic character entering a fixed sensor), K2b, K3b, K5 (live toggle) and K6 (restore) all give events=[].
- With all three sites, all of them report Started and Stopped. K4 (solid character against a wall) and K7 (two kinematic solids) stay silent, and the full suite stays green.
- With the build site alone, K5 and K6 still fail: set_active_collision_types raises no change flag (collider.rs:184-187), while set_sensor raises TYPE (collider.rs:275-285).

The other options lose:
- Every collider: solid pairs fire contact-graph events inside the prediction distance, at the volume and time cost the lenses measured. Rapier documents KK/KF on solids as rarely needed (collider_components.rs:282-345).
- An option: it needs a snapshot field.
- Documenting only: it leaves the most common use of a sensor silent.)
- **(ii) Contact-force event volume at threshold 0: a default above 0, a per-collider option, or leave it?** → Leave it at 0, compared strictly with >.
- Document it on `enableEvents` and `onContactForce`: the event fires every fixed tick for every awake touching pair, and callers filter by magnitude.
- A characterization test in Rust pins the rate: one event per tick per awake pair, N events in an N-tick update, 0 after sleep.
- A TS test checks that N events cross decision (1)'s transport in every mode.
- A per-collider threshold is deferred to a new opcode with HSNP v4 (§4). (why: Rapier compares strictly (physics_pipeline.rs:338-360). The threshold only counts with CONTACT_FORCE_EVENTS (collider.rs:71-82), and those events are already opt-in per collider (physics-api.ts:187-189, contactForce=false).

The cost lens measured the rate:
- C1: 121 events, the last at tick 129, then the body slept;
- C2: 10 events in one 10-tick update.

No universal default above 0 exists, because forces scale with mass and length_unit. A per-collider value cannot ride in SetColliderEvents, whose payload size is fixed, and a restore would drop it unless the snapshot carries it, which means HSNP v4.)
- **(iii-a) engine_physics_configure (gravity, length_unit) has no TS path. A config option, a PhysicsAPI method, both, or defer?** → Both, split by lifetime:
- `HyperionConfig.physicsConfig?: { unitsPerMeter?, gravity?: {x, y} }` is applied once at startup (Mode C after engine_init; Modes A/B in the init message, before ready).
- `engine.physics.setGravity(x, y)` sets gravity at runtime through a new engine-level command (SetGravity, 8 bytes, entity_id 0, in ENGINE_LEVEL_COMMANDS, coalescable).
- No runtime length unit, and no getter. (why: engine_physics_configure exists but has no TS caller and validates nothing (lib.rs:565-577). The 15b design planned that TS would call it after engine_init (15b design :74-77), and phase 15 promised both a create-time config and runtime gravity (phase15 design :639, :643-653).

The shape is fixed by reproducibility:
- reset() rebuilds physics from new() (engine.rs:452-477), and ReplayPlayer resets and then replays commands from tick 0. So a startup config sent as a command would be lost: it must be an engine base that reset keeps.
- Runtime gravity must be a command so that it lands on tapes. This follows the lighting precedent of entity-0 commands intercepted before ECS dispatch (engine.rs:139-170).
- A runtime length unit would rescale tolerances mid-simulation.
- A gravity getter would need a WASM read-back, as lighting's getters have, and nobody has asked for it.)
- **(iii-b) What are the defaults?** → y-up: unitsPerMeter 1 and gravity (0, -9.81 x unitsPerMeter).
- They live in Rust `PhysicsConfig::default()` (new() = with_config(default)) and in the TS resolver, pinned by a test that reads physics.rs.
- `validateConfig` rejects non-finite values and unitsPerMeter <= 0.
- The name is unitsPerMeter, not pixelsPerMeter. (why: The current default (0, +980), length_unit 100 (physics.rs:296-309) assumes a y-down pixel world. The engine is y-up (camera, uv, the upright tier images of step 8), and its default view is 20 units tall.

Rapier scales tolerances and the dynamic sleep threshold with length_unit (integration_parameters.rs:278-325; rigid_body_components.rs:1225-1238, 1310-1320). With 100, that threshold is 40 units/s, or two view heights per second, held for 2 s. A body falling one view height reaches about 3.3 units per tick, and can tunnel through a 1-unit floor.

The phase-15 design specified y-up -9.81 x ppm (:373-383). The +980 is 15b drift, not an owner decision. Masterplan §16.6 ('length_unit 100 for pixel space') stays true for a pixel world: `unitsPerMeter: 100` then defaults gravity to -981. Rapier itself defines length_unit as how many of your units make a meter.)
- **(iii-c) How do configuration and gravity live across reset, replay and snapshot?** → Engine::configure_physics(cfg) -> bool validates the config, stores it as `physics_base` and applies it.
- reset() and snapshot_restore rebuild physics from that base instead of new(). In snapshot_restore, the snapshot's own gravity and length_unit then win.
- Runtime gravity is a command, so it is taped and replayed, and it lives in the snapshot's existing gravity field.
- configure, SetGravity and restore_physics all reject non-finite gravity and a non-finite or <= 0 length_unit. A rejected SetGravity is counted, and a bad snapshot makes the restore fail. (why: Today restore_physics reads gravity and length_unit with no validation (physics.rs:1210-1235), and reset discards any configure (engine.rs:452-477).

The lighting precedent sets the semantics: reset() returns engine-level runtime state to its defaults, here meaning the configured base.

There is no HSNP change, because serialize_physics already writes gravity and length_unit (physics.rs:1012-1021).)
- **(iii-d) What happens to a character controller's up when gravity changes?** → Derived ups follow gravity.
- CharacterEntry gains `up_explicit`. CreateCharacterController sets it to false; SetCharacterUp sets it to true.
- SetGravity re-derives every up with up_explicit=false, and wakes every dynamic body when the gravity bits change.
- restore_physics re-derives the restored controllers' up from the restored gravity.
- An explicit up is still lost on restore until HSNP v4 (documented). (why: Today up is derived only at creation (physics_commands.rs:200-220). The restore uses `..Default::default()`, which gives +Y whatever the gravity (physics.rs:1407-1460), because the controller record has no up field (physics.rs:1150-1205). That is a pre-existing bug, which runtime gravity would make easy to hit.

Rapier does not wake sleeping bodies on a gravity change, so a gravity flip would otherwise leave sleeping bodies floating.)
- **(iii-e) Should state_hash cover the world parameters?** → Yes. Hash the gravity.x, gravity.y and length_unit bits once in the physics section, and each controller's up.x/up.y in the existing controller loop. (why: state_hash covers bodies, joints and controller state but no world parameter (engine.rs:1064+), and these values steer the next tick. Snapshots already carry gravity and length_unit, so the hash should agree with snapshot equality.

The cost is a one-time change of hash values across the 8b boundary. No test pins a hash (CLAUDE.md rule). The cross-version script always configures explicitly and compares builds on the same side of 8b (scripts/determinism-cross-version.mjs:113-161, :198-211).)
- **(iv-a) Should a throwing user callback be isolated in `_dispatch`, and how?** → Yes:
- try/catch around each callback;
- console.error with the error when a callback's failure streak starts (a success ends the streak);
- the callback stays registered;
- sensor callback arrays are iterated over copies;
- `_dispatch` stops if a callback destroys the engine, and Hyperion.tick returns right after `_dispatch` when destroyed (hyperion.ts:876). (why: At HEAD a throw escapes _dispatch (the cost lens's d4cr-ts-head: 'Error: game bug' thrown), and the prototype patch passes 21/21. It then escapes tickFn, which GameLoop does not isolate, so rAF is never re-armed (game-loop.ts:147-176).

The sensor arrays are iterated live (physics-api.ts:264-268), so a callback that unregisters itself would skip its neighbours.

After _dispatch, tick goes on to ids.advance, eventBus and render with no destroyed check (hyperion.ts:876-890).

Callbacks are not removed: an event callback has no per-frame cadence, unlike GameLoop hooks, which are removed after 60 failures. Removing one would silently change game logic, and the streak rule bounds the console noise.)
- **(iv-b) Settle pending async answers (only if decision (1) makes them async)?** → If (1) is async: settle every pending-request map at destroy() and on worker failure.
- Queries reject with `DOMException('Hyperion destroyed', 'AbortError')`, never resolving to null.
- getStateHash resolves null, its documented 'unavailable' answer.
- Late replies are ignored by request id.
The existing getStateHash leak is fixed in any case. (why: Today destroy() only terminates the workers, so hashRequests promises stay pending forever (worker-bridge.ts:114, :185-190, :197; Mode A :225, :355-365).

A query that resolved null would look like a miss ('no ground below'), which could drive game logic wrongly. An abort must be distinguishable from a miss.)
- **(iv-c) A dev warning on physics use without the physics build?** → Yes, once per session, in dev only.
- Triggers:
  - PHYSICS_ONLY_COMMANDS = {17..46, 48, 49, 51, 52, 57}, checked at the producer's single writeCommand choke point;
  - PhysicsAPI queries, registrations and setGravity.
- Text-pinned to the physics no-op arms of command_processor.rs:967-1005.
- Presence comes from startup: the exports in Mode C, a `physics` flag on the worker's ready message in A/B. Never from `_wasm` being null.
- Production keeps today's silent no-op. (why: On the plain build, physics opcodes are silent no-ops (command_processor.rs:967-1005).

Two opcodes are excluded:
- 47 is engine-level, and the harness sends it on the standard build;
- 50 (SetBoundingRadius) is a core command (command_processor.rs:951).

_wasm is null on the main thread in A/B even with physics, so it cannot be the signal. The warning follows the existing once-per-session dev warnings (EntityHandle's 3D-only arguments).)
- **(iv-d) Mode B ready and worker onerror?** → Mode B gains readyReject.
- The worker's {type:'error'} message rejects ready before it resolves ('ECS Worker failed: …', as Mode A does at :263-265). After ready, it logs and settles pending requests.
- worker.onerror and onmessageerror on every worker (B's one, A's two) call the same fail().
- If decision (2) loads a separate physics build, a missing build is a typed startup error. create()'s fallback loop rethrows it instead of retrying the other modes, each of which would fail the same way. (why: Mode B's ready promise has no reject (worker-bridge.ts:117-119), and an init failure is only logged (:131). create() awaits bridge.ready() inside its fallback loop (hyperion.ts:174-200), so a failed WASM import hangs create() forever and never reaches the catch. No worker in the file has onerror, so a script that fails to load is invisible.)
- **Character hit events (a solid kinematic character touching fixed geometry)?** → Out of step, in §4: expose move_shape's CharacterCollision list later. Do not widen solid colliders' collision types. (why: Pass 5 passes `|_| {}` to move_shape (physics.rs:742-789). That list is exact, whereas the contact graph's Started is speculative. It needs a new event stream and transport, beyond what wiring requires.)
- **EventBus.emit and tickFn-wide isolation?** → Out of step, in §4. (why: Both are pre-existing and not physics-specific: tick emits 'entity:released' unguarded (hyperion.ts:876-884). Isolating all of tickFn changes GameLoop's failure semantics (re-arming rAF after a throw), and deserves its own decision.)

### Reasoning

The lenses agreed on (i), (ii) and (iv). They split on (iii), where the product lens wanted both paths and new defaults, and the cheaper alternatives were configuring at creation only, or deferring. The correctness lens supplied the lifetime rules. I re-checked each load-bearing claim in the code at HEAD b60ba08.

(i) Collision types.
- Today every collider keeps Rapier's default types (DD|DK|DF; collider_components.rs:282-345), and build_collider_shape sets only `.sensor` (physics.rs:834).
- A pair is filtered only when both colliders reject it (narrow_phase.rs:753-758), so widening the sensor side suffices.
- Sensor pairs run the exact intersection test of compute_intersections, with no island manager (narrow_phase.rs:707-800), so dynamics cannot change.
- The cost lens's probes (panel_d4.rs, output files d4cr-probes-*.txt in the panel scratchpad) settle it:
  - At HEAD, a kinematic character entering a FIXED trigger zone (K1), a teleported kinematic sensor (K2b/K3b), a live-toggled sensor (K5) and a restored one (K6) all give events=[].
  - With the helper at the three sites, all of them report Started/Stopped, while solid-vs-solid (K4, K7) stays silent.
  - With the build site alone, K5 and K6 still fail: set_active_collision_types raises no change flag (collider.rs:184-187), set_sensor raises TYPE (collider.rs:275-285), and the restore chain rebuilds colliders itself (physics.rs:1311-1322).
  - The whole suite stays green with the change.
- Every-collider was rejected by all three lenses. Solids go through the contact graph, whose Started fires within the prediction distance (correctness lens: x=1.2449 against a contact at 1.25), at the lenses' measured cost of about 227 events/frame and +4-12 %. Its use case, character hits, has an exact source that is discarded today (physics.rs:742-789).

(ii) Contact-force threshold.
- The comparison is strict (physics_pipeline.rs:338-360), it applies only with CONTACT_FORCE_EVENTS (collider.rs:71-82), and the events are opt-in per collider (physics-api.ts:187-189).
- The measured rate is 1 event per tick per awake pair and 0 after sleep (C1: 121 events, the last at tick 129; C2: 10 per 10-tick update).
- Any non-zero default is scale-dependent. A per-collider value needs a new opcode and an HSNP v4 field.
- So: document it, pin it, defer the threshold.

(iii) Configuration and defaults.
- engine_physics_configure has no TS caller and does no validation (lib.rs:565-577).
- new() is (0, +980) with length_unit 100, documented as 'down in pixel coordinates' (physics.rs:296-309). But the engine is y-up, with a 20-unit default view. Rapier scales its tolerances and the dynamic sleep threshold with length_unit (integration_parameters.rs:278-325; rigid_body_components.rs:1225-1238, 1310-1320).
- So the first wired physics would fall up, put bodies under 40 units/s to sleep after 2 s, and could tunnel through 1-unit floors.
- Phase 15 designed y-up -9.81 x ppm, plus both a create-time config and runtime gravity (phase15 design :373-383, :639, :643-653). 15b planned the TS call and never built it (15b design :74-77). The defaults are drift, and they are part of 'what the wired physics delivers'. That favours the product lens.
- The cost lens's objection is real but bounded: one entity-0 opcode on the lighting precedent (engine.rs:139-170; ENGINE_LEVEL_COMMANDS at backpressure.ts:35-40), covered by guard-protocol-drift.sh.
- Reproducibility decides the shape:
  - reset() rebuilds physics from new() (engine.rs:452-477), and ReplayPlayer resets and then replays commands from tick 0. So the startup config must be an engine base that reset keeps, not a command.
  - Runtime gravity must be a command, so that tapes reproduce it.
- The correctness lens's details are adopted:
  - validation in TS and Rust, including restore, which reads gravity and length_unit unvalidated (physics.rs:1210-1235);
  - waking bodies when gravity changes;
  - re-deriving the controller's up, which today is derived only at creation (physics_commands.rs:200-220) and reset to +Y by restore (physics.rs:1407-1460);
  - state_hash coverage, since it currently hashes no world parameter (engine.rs:1064+).
- No HSNP change is needed: serialize_physics already writes gravity and length_unit (physics.rs:1012-1021).

(iv) Robustness.
- A throwing callback escapes `_dispatch` (physics-api.ts:241-279; reproduced red by the cost lens) and then tickFn, which GameLoop does not isolate (game-loop.ts:147-176): the engine stops for good.
- Sensor arrays are iterated live (physics-api.ts:264-268).
- tick goes on after `_dispatch` with no destroyed check (hyperion.ts:876-890).
- Mode B's ready has no reject, and an init failure is only logged (worker-bridge.ts:117-119, :131). create() awaits it inside the fallback loop (hyperion.ts:174-200), so it hangs forever.
- No worker has onerror, and destroy() leaves getStateHash promises pending (:114, :185-190).
- The dev warning must exclude two opcodes:
  - 47, which the engine handles and the harness sends on the standard build;
  - 50, SetBoundingRadius, a core command (command_processor.rs:951).
  The remaining physics opcodes are no-ops on the plain build (command_processor.rs:967-1005).

Risks, named:
- About 8-12 Rust tests rely on the old defaults: engine.rs:2304, :2418; physics.rs tests near :1528, :1571, :1579, :1870; verify_physics p13 (:694-711), p13b (:714). They move to an explicit pixel-world helper.
- MAX_COMMAND_TYPE goes from 57 to 58. A stale ts/wasm discards the rest of a batch when it meets 57, but only once setGravity is used, and the stale-wasm hook flags the build.
- state_hash values change across the 8b boundary. No golden hashes exist by rule, and the cross-version script configures explicitly (scripts/determinism-cross-version.mjs:113-161).
- An explicit controller up is lost on restore until HSNP v4.
- The masterplan's literal 'length_unit 100' is kept only for pixel worlds.

Interactions with the other decisions:
- (i) adds Stopped events that arrive the tick after a despawn; the id quarantine already covers them.
- Decision (1)'s transport must deliver events before Mode A's `entityCount > 0` filter (worker-bridge.ts:272), just as the ack does (:255-258).
- Decision (5)'s harness check can use a kinematic coin crossing a fixed block, a ball falling down onto a floor in view, and a throwing callback.

### Design notes for the plan

- Rust (i), physics.rs: add `pub(crate) fn collision_types_for(is_sensor: bool) -> ActiveCollisionTypes`. It returns `ActiveCollisionTypes::default() | KINEMATIC_FIXED | KINEMATIC_KINEMATIC` for a sensor and `ActiveCollisionTypes::default()` otherwise. Apply it in three places:
- build_collider_shape: `.active_collision_types(collision_types_for(pending.is_sensor))` next to `.sensor(...)` at :834;
- the restore ColliderBuilder chain (:1311-1322);
- physics_commands.rs:427: `collider.set_sensor(v); collider.set_active_collision_types(collision_types_for(v));`.
set_sensor raises TYPE, which moves the pair between graphs. The pending variant (:462) flows into the build. No HSNP change.
- Tests (i), written red-first in verify_physics.rs (the cost lens's panel_d4.rs in tmp-d4-cost-risk is a ready start).
Red at HEAD, green after the change:
- a kinematic character moved into a fixed sensor gives Started, then Stopped;
- a kinematic sensor teleported onto a fixed solid gives Started;
- a kinematic sensor teleported onto a kinematic solid gives Started;
- a live SetColliderSensor on starts events, and off stops them;
- a kinematic sensor still reports after a snapshot round trip.
Green guards:
- a fixed sensor against a fixed solid stays silent;
- a kinematic solid against a fixed solid stays silent;
- a dynamic body and a character crossing a sensor end bit-identical with the sensor present or removed (P14 shows x=100 through a sensor wall).
- Rust (ii): add a characterization test. It pins exactly 1 contact-force event per fixed tick per awake touching pair, N events for an N-tick update, and 0 once the island sleeps.
TS (ii): add JSDoc to enableEvents (physics-api.ts:187-189) and onContactForce, saying the event fires every fixed tick per awake touching pair with total force > 0 and that callers filter by magnitude. Add a test that N events cross decision (1)'s transport in Modes A, B and C.
- Rust (iii), physics.rs:
- `#[derive(Clone, Copy, Debug, PartialEq)] pub struct PhysicsConfig { pub gravity: Vector, pub length_unit: f32 }`. Default is gravity (0.0, -9.81) with length_unit 1.0. `fn is_valid(&self) -> bool` requires finite gravity and a finite length_unit > 0.
- `HyperionPhysicsWorld::with_config(cfg)`, with `new() = with_config(PhysicsConfig::default())`.
- `fn set_gravity(&mut self, g: Vector) -> bool`. It rejects non-finite input. If the bits change, it calls wake_up(true) on every dynamic body and resets `up = default_character_up()` on every CharacterEntry with !up_explicit.
- engine.rs:
- add a `physics_base: PhysicsConfig` field (cfg physics-2d), initialised to the default;
- add `pub fn configure_physics(&mut self, cfg: PhysicsConfig) -> bool`: validate, store the base, set integration_parameters.length_unit, then call set_gravity;
- reset() (:452-477) uses `HyperionPhysicsWorld::with_config(self.physics_base)` instead of new();
- snapshot_restore (:995-1009) builds with_config(base) before restore_physics, whose values then win.
lib.rs:565-577: `engine_physics_configure(gravity_x, gravity_y, units_per_meter) -> bool` delegates to configure_physics; the parameter is renamed from pixels_per_meter.
- Protocol:
- Add `CommandType::SetGravity = 57` with an 8-byte payload (gx, gy as f32 LE) and entity_id 0. MAX_COMMAND_TYPE becomes 58 in ring_buffer.rs and backpressure.ts:25. Add the ring-buffer.ts CommandType entry and PAYLOAD_SIZES[57] = 8.
- Add a no-op arm in process_single_command beside the physics no-ops: the plain build must parse 57, because an unknown opcode discards the rest of the batch.
- In Engine::process_commands, under cfg(physics-2d), intercept 57 beside the lighting block (engine.rs:139-170). A non-finite value is rejected and counted in rejected_command_count.
- TS: add a `setGravity(x, y)` producer method. It is coalescable, so it stays out of isNonCoalescable, and it joins ENGINE_LEVEL_COMMANDS (backpressure.ts:35-40).
- If another 8b decision claims 57, take the next free number.
- Character controller and restore:
- CharacterEntry gains `up_explicit: bool`. CreateCharacterController (physics_commands.rs:200-220) sets it to false; SetCharacterUp (:221-232) sets it to true.
- restore_physics (physics.rs:1210-1235) returns false on non-finite gravity, or on a length_unit that is non-finite or <= 0.
- Restore then sets each restored controller's up from default_character_up(), with up_explicit = false (today `..Default::default()` gives +Y, :1407-1460).
- Document that an explicit up is lost until HSNP v4.
- state_hash physics section (engine.rs:1064+): hash the gravity.x, gravity.y and length_unit bits once, and add up.x/up.y to the existing per-controller loop.
- Tests (iii), written red-first:
- reset() keeps a configured base: configure (0,-20, 2), reset, read gravity and length_unit back (red: reset goes to new());
- configure rejects NaN, ±inf, 0 and -1 and leaves the world unchanged;
- SetGravity wakes a body asleep on a floor, which moves within one tick of a flip;
- SetGravity re-derives a derived up but keeps an explicit one;
- restore re-derives up from the restored gravity (red: +Y);
- a non-finite SetGravity raises the rejected count by 1 and leaves gravity unchanged;
- on the plain build, SetGravity does not drop a later command in the same batch;
- state_hash differs between two worlds that differ only in gravity;
- in the default world a ball falls toward -y.
The tests that rely on the old default move to a `pixel_world()` helper (gravity (0, 980), length_unit 100) and keep their geometry: engine.rs:2304, :2418; physics.rs tests near :1528, :1571, :1579, :1870; verify_physics p13 (:694-711), p13b (:714). p13 instead asserts the new default.
- TS config:
- types.ts: `HyperionConfig.physicsConfig?: { unitsPerMeter?: number; gravity?: { x: number; y: number } }`. ResolvedConfig always holds `{ unitsPerMeter, gravity }`, with unitsPerMeter = 1 and gravity = { x: 0, y: -9.81 * unitsPerMeter } by default.
- validateConfig throws on non-finite components or unitsPerMeter <= 0. It also throws when physicsConfig is given while decision (2)'s physics key is off, if (2) has such a key.
- A test reads `PhysicsConfig::default()` in crates/hyperion-core/src/physics.rs and pins the TS defaults to it, as the MAX_EXTERNAL_ID pin does.
- Delivery:
- Mode C, worker-bridge.ts:452, after engine_init(): when `engine_physics_configure` exists, call it with the resolved config. Treat only an explicit `false` as failure and throw on it; a pre-8b build returns undefined.
- Modes A and B: the init message becomes `{ type: 'init', commandBuffer, physicsConfig: { gravityX, gravityY, unitsPerMeter } }`. engine-worker.ts:39-51 applies it after engine_init() and before posting `{ type: 'ready', physics: boolean }`, where physics means the export exists. The bridge exposes that flag for (iv-c).
- PhysicsAPI gains `setGravity(x: number, y: number): void`. It throws RangeError on non-finite input before anything is queued. No getter.
- Robustness (iv-a) in physics-api.ts `_dispatch`:
- route every callback call through `private invoke(cb, ...args)` with try/catch;
- call console.error('[Hyperion] physics callback threw', err) only when that callback's failure streak starts (Map<Function, number>, reset on success);
- keep callbacks registered;
- iterate sensor arrays over copies (`[...(map.get(id) ?? [])]`, today live at :264-268);
- add a `_destroyed` flag, set by destroy(), checked after each callback; when it is set, return.
In hyperion.ts tick, add `if (this.destroyed) return;` right after `this.physicsApi._dispatch()` (:876).
Tests:
- a throwing collision callback does not stop the next one, `_dispatch` does not throw, and three throwing events give one console.error (red at HEAD; green with the cost lens's d4cr-fix/callback-isolation.patch);
- a sensor callback that unregisters itself mid-dispatch: every callback registered at the start runs exactly once;
- a callback that calls engine.destroy(): no further callbacks and no render call.
- (iv-b), only if decision (1) answers queries asynchronously in A/B:
- every pending-request map is settled at destroy() and in fail();
- queries reject with `new DOMException('Hyperion destroyed', 'AbortError')`;
- getStateHash resolves null, which fixes today's leak in every case;
- a late reply finds no map entry and is dropped.
Tests use a fake Worker: destroy() with a pending getStateHash resolves null, and a pending query rejects with AbortError.
- (iv-c):
- backpressure.ts exports `PHYSICS_ONLY_COMMANDS = new Set([17..46, 48, 49, 51, 52, 57])`. A text test checks it against the physics no-op arm list in command_processor.rs:967-1005 (plus 57), with 47 and 50 absent.
- BackpressuredProducer gains `setAbsentPhysicsHook(fn | null)`, called from writeCommand. The facade installs it only in __DEV__ and only when the startup flag says there is no physics.
- One console.warn per session names the first opcode and says how to enable physics; the wording comes from decision (2).
- PhysicsAPI raycast, queryAABB, queryCircle, the on* registrations and setGravity warn once through the same flag.
- Production: no hook, the silent no-op of today.
Tests:
- rigidBody() on a facade without physics warns exactly once;
- 47 and 50 never warn;
- a facade with physics never warns.
- (iv-d), worker-bridge.ts:
- Mode B: add readyReject. A {type:'error'} message before ready calls readyReject(new Error(`ECS Worker failed: ${msg.error}`)); after ready it calls console.error and fail().
- Mode B: `worker.onerror = ev => fail(new Error(`ECS Worker error: ${ev.message}`))`, and onmessageerror the same way.
- Mode A: the same handlers on ecsWorker and renderWorker.
- fail() rejects ready while it is pending, otherwise it settles pending requests and logs once.
Tests:
- an 'error' message makes ready reject (red at HEAD: it never settles, so race the test against a timeout);
- an error event before ready rejects;
- create() with a failing Mode B falls back to Mode C, using fake bridges.
If decision (2) loads a separate physics build, a missing build throws a typed error that the fallback loop (hyperion.ts:174-200) rethrows instead of trying other modes.
- Interaction with (1): extract events in Mode A before the `entityCount > 0` filter (worker-bridge.ts:272), as the ack does (:255-258). A Stopped can arrive the tick after the last entity is despawned: P15 shows a Stopped after one side is despawned.
- Harness check for (5), on the physics build:
- a kinematic coin moved across a fixed block gives Started, then Stopped, through engine.physics;
- with the default config, a ball falls DOWN and comes to rest on a floor in view;
- a callback that throws on purpose leaves the tab running, with one console.error.
- Docs, in the same change:
- CLAUDE.md gotchas:
  - rewrite the character-up bullet ('(0, +980), i.e. +Y is DOWN') for the new defaults and the derived/explicit rule;
  - MAX_COMMAND_TYPE becomes 58;
  - the physics opcode bullets add SetGravity, and the engine-level-commands bullet adds 57;
  - add sensor collision types and contact-force volume notes.
- Comments in physics.rs:276-299 and physics_commands.rs:214-218.
- Masterplan §16.6: 100 for a pixel world; the default world is 1 unit per meter.
- Round plan: this record in §2, and §4 entries for character hits, the contact-force threshold with HSNP v4 (and explicit up), EventBus/tickFn isolation, and a gravity getter.
- Housekeeping: the decision-4 lens clones tmp-d4-product, tmp-4-correctness and tmp-d4-cost-risk, and the d4cr-fix/ artifacts, under /private/tmp/claude-501/s/071674104610/scratchpad/step8b-panel were left by the lenses. This judge created no clone and edited nothing in the repository.

### Revisit if

- A game needs a signal when a solid kinematic body touches fixed geometry (character hits): expose move_shape's CharacterCollision list as an event stream. Do not widen the collision types of solid colliders.
- Contact-force events show up in a profile, or users ask for a threshold: add a per-collider threshold opcode with an HSNP v4 field.
- HSNP v4 opens for any reason: carry the explicit character up and the contact-force threshold, plus lighting's ambient and backend, together.
- Decision (1) makes A/B answers synchronous (no pending promises): drop the query half of (iv-b) and keep the getStateHash fix.
- Decision (2) has no explicit physics key (one build, always with physics): drop the rule that rejects physicsConfig without physics. The dev warning stays for stale builds.
- Another 8b decision also adds an opcode: give SetGravity the next free number and update MAX_COMMAND_TYPE once.
- The owner prefers the masterplan literal (length_unit 100) as the default world: flip PhysicsConfig::default() and the TS pin together. The rule that default gravity is -9.81 x unitsPerMeter stays.
- Scenes at unitsPerMeter 1 show trouble for very small bodies (tolerances of 0.001 units, sleep threshold 0.4 units/s): reconsider the default scale, measured in the harness.
- Someone asks for a runtime length-unit change: it needs defined semantics for rescaling tolerances mid-simulation first.

## q5-harness-and-tests: (5) The harness check on the physics build and the wiring tests in every mode

**Decision:** Round step 8b, decision 5: where and how the PhysicsAPI wiring is verified. This covers the harness check on the physics build (the exit criterion's 'un check nell'harness con la build fisica'), what that check asserts in Modes B, C and A and on a build without physics, the pure verdicts, the wiring tests in every mode plus the Rust tests, and the GPU legs.

**Chosen:** Option D with a bench rule.

- **The page flag.** `?physics` (bare, or `=2d`) creates the engine on the physics build through decision 2's public mechanism. It also appends a 'Physics' tab (key `physics`, `ts/src/demo/physics.ts`, 9 checks) as the last tab. The tab appears only on such pages, and never on a `?bench` page.
- **The default page and the M4 gate.** The default page stays at 10 tabs and 68 checks, so the SHA-pinned `capture.js` and `compare.mjs` stay valid, and so does the step-8 M4 base. A `?physics&bench` page has no Physics tab, so the unchanged scripts can capture the ten tabs on the physics build and compare them with that base.
- **The first check.** 'Physics build loaded' FAILS (never skips) when:
  - the flag value is invalid;
  - the engine reports no physics;
  - creating the engine with physics threw;
  - the running mode is not the requested one.

  When it fails, the other checks skip before spawning anything.
- **Three test layers, written red first:**
  - fakes, per mode;
  - the real physics WASM in C, B and A, with B and A running the real worker core through an in-process loopback;
  - Rust contract tests.
- **GPU legs on the Mac in Chrome:**
  - the default page, as a regression check plus an M4 compare with no re-capture;
  - the `?physics` release pages in B, C and A, plus the `?physics&bench` M4 compare;
  - the Physics tab alone on the dev variant, for the debug-lines check.

  No Safari or Fedora leg in 8b; the `?physics` pages join step 9's Safari list and the next Fedora session.

### Options as weighed

- **A: an 11th tab on every page** — A 'Physics' tab is always present, on the default page too. It skips, or fails, when the engine has no physics.
  - Pros: Always visible; one page per mode; no flag to remember
  - Cons: On the default page, which runs the plain build, it skips forever. That is noise and an open invitation to vacuity. If it fails instead, the default page is permanently red. · capture.js throws on a page whose tab count is not 10 (capture.js:69-70), and compare.mjs has a fixed TABS list (compare.mjs:25). The gate scripts would need editing, a SHA re-pin and a new base. · Physics coverage on the default page is fake: the tab can never pass there.
- **B: a URL-gated run without a tab, like ?bench** — `?physics` runs the physics checks through a script or overlay, outside the tab and check panel.
  - Pros: The tab list never changes · Nothing changes on the default page
  - Cons: It forks reporting. The checks would be outside the check panel, the JSON report, tab-runner and the status conventions that /gpu-check and compare.mjs read. · It is a second reporting path to maintain.
- **C: the checks inside Debug Tools** — The physics checks are added to the Debug Tools tab, which already holds 'Physics debug render'.
  - Pros: No new tab · Debug Tools already hosts the physics-debug plugin check
  - Cons: Debug Tools is the 8th tab (main.ts:25). Entities spawned there shift the ids of Lifecycle and 2D Twins. compare.mjs compares mover ids absolutely (compare.mjs:106-111), so the M4 base would need a re-capture. · On the default (plain) page these checks would skip forever. · It mixes dev-tooling checks with engine-API checks.
- **D (chosen): a ?physics page flag and a last 'Physics' tab only on those pages, never on ?bench pages** — `?physics` (bare, or `=2d`) creates the one engine of the page on the physics build through decision 2's mechanism, and appends the 'Physics' tab at the end. Any other value creates the engine without physics, and the first check fails naming the accepted values. A `?physics&bench` page has the physics engine but no tab.
  - Pros: The default page is unchanged (10 tabs, 68 checks). The SHA-pinned capture.js and compare.mjs and the step-8 base stay valid; no re-capture. · The last tab shifts no ids, and the 10 tabs keep their default ids on a ?physics page. · The harness gets the physics build through the same API an app uses (decision 2). One engine per page (main.ts:73-74) makes the build a per-page choice, and a page flag fits that. · The other 10 tabs also run on the physics build. · A `?physics&bench` page has exactly the ten tabs, so the unchanged capture.js and compare.mjs compare the physics build's rendering of those tabs (statuses, pixel grids, mover ids) with the step-8 base. This is the bit-exact M4 coverage that E wanted, without E's costs. · The first check fails, never skips, on absent physics, a wrong mode or a bad flag. The tab cannot pass vacuously.
  - Cons: Opt-in. Mitigation: the /gpu-check skill makes the ?physics pages a fixed step of a full run, and a run that skips them must report 'physics NOT covered'. · One more page load per mode, plus a short dev-variant sub-leg. · `ts/wasm-physics` is gitignored and can be stale. Mitigations: it is built at HEAD with its SHA recorded, guard-stale-wasm.sh is extended to it, and the first check names the variant. · The three physics build scripts share one output directory, so a leg must rebuild between variants.
- **E: the physics build as the harness default (the correctness lens's E-prime)** — The harness always loads the physics build, the Physics tab is on every page, and `?physics=0` gives the plain build. capture.js and compare.mjs are re-pinned on a new 11-tab base.
  - Pros: Physics is covered in every /gpu-check run with no opt-in · A bit-exact M4 on the physics build
  - Cons: Default coverage moves away from the plain build. That is the build canvas apps and desktop embedding are most likely to ship, and the only size-gated one (`check:wasm-size` gates `wasm/` only; preflight --full only prints the physics size, preflight.sh:73-75). · The default harness would depend on a second gitignored build (.gitignore). · It edits and re-pins the gate scripts in the very step they judge, the cost step 8's D3 rejected, and it needs a re-capture. · Its unique benefit, M4 on the physics build, is obtained in D through `?physics&bench`.
- **F: a separate HTML page** — A physics.html page with its own harness shell.
  - Pros: Complete isolation
  - Cons: It forks the harness shell, the reporting and the tooling (tab-runner, report export) · The other 10 tabs never run on the physics build
- **G: headless tests only** — Vitest with the real physics WASM and the loopback worker; no harness check.
  - Pros: Cheapest; deterministic; runs in preflight
  - Cons: It fails the exit criterion, which asks for a check in the harness with the physics build. · It never exercises real browser Workers, structured clone and transfer, or Vite's loading of the physics build.

### Sub-decisions

- **(i) Where the check lives** → D with a bench rule. A `?physics` page flag adds the 'Physics' tab last, only on such pages and never on `?bench` pages. The default page is unchanged. (why: It keeps the SHA-pinned M4 gate and the step-8 base valid with no edit or re-capture (capture.js:69-70, compare.mjs:25 and :106-111). It shifts no ids. It runs the other 10 tabs on the physics build. Through `?physics&bench` it gives a bit-exact M4 of the physics build with the unchanged scripts. E's remaining advantage (no opt-in) is mitigated by making the pages a fixed /gpu-check step.)
- **Flag values and what happens when the physics build does not load** → Bare `?physics` and `?physics=2d` turn physics on. Any other value creates the engine without physics, and the first check fails listing the accepted values.

If create with physics rejects, main.ts logs the error, records it, and re-creates the engine without physics, so the page comes up and the first check fails naming the error.

Mode B's `ready` must reject on a worker `error`, as Mode A's does. The build choice must reach every bridge in the fallback chain, including the last-resort direct bridge. (why: A harness page that hangs or goes blank is worse than a red check. Today Mode B only logs a worker `error`, so `ready` never settles (worker-bridge.ts:131-132), while Mode A rejects (:263-265). The fallback chain only warns (hyperion.ts:173-198). Its last resort, `createDirectBridge()` with no loader, loads the plain build (hyperion.ts:190 and :205, worker-bridge.ts:384).)
- **(iii) What the first check asserts, per mode and without physics** → 'Physics build loaded' fails when:
- the flag value is invalid;
- create threw;
- the engine reports no physics: in A and B, the worker's capability as carried in its `ready` message; in C, the module's exports;
- the running `engine.mode` differs from the requested one (unless 'auto').

The detail names the requested and running modes and the variant: physics-2d, plus dev-tools and physics-debug when present.

When it fails, every other check skips before spawning anything, and the section is 'fail' (demo/types.ts:70-75). The same state-based assertions run in B, C and A. (why: I found a vacuity hole none of the lenses named. A broken B or A physics worker falls back to C with only a `console.warn`, and the harness prints the requested mode, not the running one (main.ts:73-75; `engine.mode` exists at hyperion.ts:225). Without the mode assertion, 'B' could pass while running C.)
- **(ii) The scene** → Five gravity-free sub-scenes of visible 2D entities, framed with fitView and torn down completely. None uses SetVelocity.
1. Sensor: a fixed sensor S and a dynamic D with gravityScale(0). A negative control, then three teleport cycles in and out with exact counts and ids through both APIs. Then D is destroyed inside S: its exit must name the old id and come before its 'entity:released'. Every sub-scene waits for its exits before the next one spawns.
2. Contact force: P sits at a gap from a fixed wall W. A negative control, then applyForce: (P, W) events with a finite, positive magnitude and |dir·n| > 0.99. A zero-velocity teleport ends it.
3. Queries on a fixed box B: raycast with exact toi and normal, and a miss; AABB and circle queries with exact sets, empty ones included; a moved body that leaves its old place.
4. Character controller: three kinematic controllers with characterUp(0, 1).
   - In the air: (F, F).
   - Pressed down on the floor: grounded true.
   - Pushed into a wall in the air: sliding true, grounded false.
   - A body with no controller reads (F, F).
5. Last, the world empties with an overlapping pair. The exit must arrive before both releases.

Left out: joints, a kinematic body crossing a sensor (unless decision 4 enables it), and several ticks in one update (covered by the tests). (why: Every firing pair needs a dynamic body, because Rapier's default collision types drop kinematic-fixed pairs. Sensors give exact timing, whereas contacts fire up to 0.2 units early (lens measurement). add_force persists (physics_commands.rs:381-387), and a zero-velocity teleport resets it (physics.rs:630-655). Rapier sets is_sliding_down_slope in its generic branch, flat ground included (character_controller.rs:612-615), so only the airborne push into a wall separates the two flags. Waiting for exits avoids the collider-arena misattribution of decision 3. The empty-world case exercises Mode A's dropped empty `tick-done` (worker-bridge.ts:258-259 and :272).)
- **Debug lines** → Add 'Physics debug lines' to the Physics tab, gated by variant.
- On a physics-debug build: force the lines off and wait for none (negative control); turn them on with `engine.debug.setPhysicsDebugRender(true)` and check that the line endpoints reach every collider's extreme points; then turn them off and wait for none.
- On any other build: skip, naming the variant.

Debug Tools' 'Physics debug render' keeps its name and status. Only its detail is rewritten, to say it checks the plugin install alone. (why: The only existing check passes on plugin install (debug-tools.ts:106-123), and the plugin sends nothing without a renderer (physics-debug.ts:51-53). The facade call sends CommandType 47 in every mode (hyperion.ts:371-372), and the lines travel in every mode (worker-render-state.ts:157-164, worker-bridge.ts:300). So the path gets its first live verification at the cost of one check. Details are ignored by compare.mjs, so M4 is unaffected.)
- **(iv) Pure verdicts and fixtures** → Pure functions exported from demo/physics.ts:
- buildVerdict
- sensorVerdict
- releaseOrderVerdict
- contactForceVerdict
- raycastVerdict
- regionQueryVerdict
- characterVerdict
- emptyWorldVerdict
- debugLinesVerdict

Each failure names its defect class (lost, duplicated, misattributed, reordered, stale, decoded wrong or NaN, timeout, physics absent, wrong mode) and the observed values. Fixtures sit on both sides of every threshold and are written before the functions.

`checkPhysics` is tested end to end on a defect-injecting model engine, the checkSprite pattern: each defect fails the check that names it. The harness-check-auditor runs before the GPU leg. (why: This is the harness convention (lighting-sprite.ts and its test). It makes every check's teeth provable headlessly.)
- **(v) L1 tests with fakes, always run** → Mode C:
- a fake module over a real WebAssembly.Memory with no `memory` property; the callbacks fire;
- a plain module gives the no-physics answers without throwing.

Mode B, with a structured-cloning FakeWorker:
- two `tick-done` messages before one facade tick both dispatch, in order;
- the order is ack, then dispatch, then advance;
- `ready` carries the capability;
- an `error` rejects `ready`;
- destroy settles pending requests.

Mode A, with FakeChannel:
- an empty world's events reach `_dispatch`;
- nothing is forwarded to the render worker.

The extracted worker core, with `post` and `loadWasm` injected:
- fresh, exact-size buffers, copied with `.slice()` and transferred;
- an empty world still carries its events;
- query answers are copied.

A real memory.grow inside a callback replaces physics-api.test.ts:292-318. (why: The wiring does not exist yet: no `_init` caller (hyperion.ts:123-124), and no events on `tick-done` (engine-worker.ts:85-88). These tests are therefore red first. Mode B is latest-wins (worker-bridge.ts:139-166). The existing fakes cannot see transport bugs: FakeWorker's postMessage is a no-op (worker-bridge.test.ts:15). The existing grow test never grows memory.)
- **(v) L2 tests with the real physics WASM** → `describe.each` over C, B and A.
- C goes through createDirectBridge(loader). B and A go through a loopback Worker fixture around the real extracted worker core (structuredClone and transfer, setTimeout delivery, nothing delivered after terminate).
- The glue is loaded through a computed `@vite-ignore` specifier.
- The test runs checkPhysics and expects every check to pass. 'Physics debug lines' may skip on a non-debug variant, naming it.
- It skips with a printed reason when the build is absent or older than the Rust sources. It fails instead under HYPERION_REQUIRE_PHYSICS_WASM=1, which preflight --full sets right after building the physics release (preflight.sh:73).
- Every engine is destroyed in afterEach. (why: The same check code runs headlessly against the real engine in every mode. A stale build can give neither a false pass nor a false fail in a plain npm test, and --full makes the test mandatory. The cost lens measured that a literal import fails both tsc (TS2307) and Vite when the gitignored file is absent. The correctness lens hit 'self is not defined' with a global-stub loopback; injection avoids it. LeakDetector teardown is a known gotcha.)
- **(v) L3 Rust tests** → Contract tests in verify_physics.rs, each with a mutation argument:
- contact-force events: one per step for a pressed pair, none for a touching zero-force pair;
- exact counts over a sensor's K cycles;
- Started before Stopped within one multi-tick update;
- queries blind until the first step after a creation;
- overlapping pairs re-announced after snapshot_restore (--all-features);
- the 255 sentinel for an entity without a controller.

Plus the red-first tests that decisions 3 and 4 need. (why: No contact-force test exists today. The timing facts are pinned exactly here, so the harness can use bounded condition waits instead of exact frame counts.)
- **(vi) GPU legs** → All on the Mac, in Chrome, through the gpu-leg workflow. Builds at HEAD with SHAs recorded.
- Leg 1, the default page in B, C and A: step-8 totals (B 60/4/4, C 61/3/4, A 17/47/4 of 68). M4 capture and compare against docs/plans/assets/2026-10-14-step8/baseline/ in B and C, with no re-capture.
- Leg 2, on build:wasm:physics:release:
  - `?physics&bench` in B and C: compare against the same base, with no differences allowed.
  - `?physics` in B, C and A: the Physics tab gives 8 pass and 1 skip. Totals: B 68/5/4, C 69/4/4, A 25/48/4 of 77. A's ten tabs as in Leg 1. A clean console.
- Leg 2b, on build:wasm:physics:dev: the Physics tab alone in B, C and A, 9/9. Then rebuild the release variant. (why: Leg 1 guards the default page, which 8b touches through main.ts, the bridges and the worker. Leg 2 is the exit criterion on the shipped physics variant, plus a pixel-level proof that the physics build renders the ten tabs identically. Leg 2b covers the debug-lines path, which only the dev variant contains.)
- **(vi) A Safari or Fedora leg** → Neither in 8b. The `?physics` pages (B, C and A) are added to step 9's Safari leg and to the next Fedora session's list. (why: 8b's new paths are CPU and transport (WASM in a worker, postMessage, transfer). Step 9's Safari leg already runs B, C and A, so adding pages there costs less than a separate leg. Fedora is non-blocking (round plan row 9).)
- **Tooling and docs** → - tab-runner.js KEYS gains 'Physics'.
- The /gpu-check skill makes the ?physics pages and the `?physics&bench` compare a fixed step of a full run, with the new totals. Its Report says 'physics NOT covered' only when those pages were skipped.
- guard-stale-wasm.sh also checks ts/wasm-physics for URLs that contain 'physics'.
- In CLAUDE.md: the 'harness loads ts/wasm' gotcha, the demo table rows, the main.ts row, and the counts (68 by default, 77 on a ?physics page).
- The isSlidingDownSlope JSDoc is rewritten. (why: Opt-in coverage only works if the procedure demands it. The current skill text says physics is not covered (SKILL.md:15, :25-26 and :305-309). tab-runner rejects unknown tabs (tab-runner.js:24 and :36).)
- **Interactions with decisions 1-4 and with steps 8c, 10 and 9** → - Decision 1: the query checks await whatever shape it picks. If it keeps queries in Mode C only, A and B assert the documented contract instead of skipping, and L1 pins the transport it adopts.
- Decision 2: the flag maps to its mechanism, which must leave the default page intact without ts/wasm-physics.
- Decision 3: adds an attribution sub-check (D destroyed while E spawns in the same frame; the exit must name D), only if it fixes the generation.
- Decision 4: adds the kinematic-sensor case, the query sensor policy and the force threshold.
- Step 10: the empty-world check asserts the order of events, not the Mode A filter, so step 10 can rework it.
- Step 8c is unaffected.
- Step 9 gains the pages in its Safari and Fedora lists. (why: Nothing downstream is foreclosed, and each sibling decision can tighten the checks without moving their seat.)

### Reasoning

**How I checked.** I re-checked the claims on master b60ba08, with a clean tree. Every file:line below I read myself. The lens measurements I did not re-run: they agree where they overlap, and the code supports them. I created no clone, so there is none to remove. The lenses' clones were left untouched.

**1. The M4 gate is pinned to exactly ten tabs.**
- capture.js throws when the page has another number of tabs (capture.js:69-70), and it clicks tabs by their index in its fixed TAB_KEYS (:30, then after :83).
- compare.mjs has a fixed TABS list (:25), compares mover ids absolutely (:106-111), and compares statuses by name only (:153-181).
- The step-8 base exists (docs/plans/assets/2026-10-14-step8/baseline/, 26 files, commit 0c3a648).

So a new tab on the default page (A, E) means script edits, a SHA re-pin and a re-capture. So do new entities in Debug Tools, which is the 8th tab and comes before Lifecycle and 2D Twins (main.ts:25) — that is option C. Step 8's D3 rejected exactly this cost.

**2. Against E, the correctness lens's proposal.** The plain build is the only size-gated one: `check:wasm-size` gates `wasm/` only, and preflight --full merely prints the physics size (preflight.sh:73-75). It is also the build canvas apps and desktop embedding are most likely to ship. Making the physics build the harness default would move default coverage away from it, and would make the default page depend on a second gitignored build.

**3. Why D with the bench rule.** D keeps the default page identical to the step-8 harness. Because the Physics tab never appears on `?bench` pages, the unchanged capture.js runs on `?physics&bench`. compare.mjs then compares the ten tabs, as rendered by the physics build, against the step-8 base. That is E's bit-exact coverage without E's costs. E's real remaining advantage, coverage without opt-in, is mitigated by making the `?physics` pages a fixed step of a full /gpu-check run.

**4. A vacuity hole none of the lenses named.**
- `Hyperion.create` falls back from A or B to C with only a console.warn (hyperion.ts:173-198).
- Its last resort, `createDirectBridge()` with no loader, loads the plain build (hyperion.ts:190 and :205, worker-bridge.ts:384).
- The harness prints the requested mode, not the running one (main.ts:73-75), although `engine.mode` exists (hyperion.ts:225).

So the first check must assert both that physics is present and that the running mode is the requested one. Otherwise a broken B worker would pass as 'B' while running C.

A second hole of the same kind: Mode B only logs a worker 'error' (worker-bridge.ts:131-132), while Mode A rejects (:263-265). With a missing physics build, Mode B would leave the page hanging. 8b makes Mode B reject like Mode A.

**5. The gaps the checks must catch in each mode are real in the code.**
- `_init` has no caller; the facade calls only `_initProducer` (hyperion.ts:123-124).
- `tick-done` carries no events (engine-worker.ts:85-88).
- Mode B keeps only the latest render state (worker-bridge.ts:139-166).
- Mode A acknowledges a tick and then drops an empty world's message (worker-bridge.ts:258-259 and :272). So `stats.tickCount` and `latestRenderState` freeze, and every wait counts frames instead of reading them.
- The debug-lines plugin sends nothing without a renderer (physics-debug.ts:51-53), whereas `engine.debug.setPhysicsDebugRender` sends CommandType 47 in every mode (hyperion.ts:371-372).
- The existing 'Physics debug render' check passes on install alone (debug-tools.ts:106-123).

**6. The scene rests on verified facts.**
- Rapier sets `is_sliding_down_slope = true` in its generic branch, flat ground included (rapier2d-0.34.0/src/control/character_controller.rs:612-615). Only an airborne push into a wall separates the two flags, and the isSlidingDownSlope JSDoc (physics-api.ts:191) is wrong.
- add_force persists (physics_commands.rs:381-387), and a zero-velocity teleport resets it (physics.rs:630-655).
- A sensor opts into events by itself (entity-handle.ts:628-636).
- Every subscription returns an unsubscribe (physics-api.ts:197-238), and plugins can listen to 'entity:released' (plugin-context.ts:18-20 and :108-109).
- SetVelocity does not move bodies (CLAUDE.md gotcha).

**7. The lens measurements agree where they overlap.**
- Mode C on the real WASM:
  - exact sensor counts, and the exit before the release;
  - 6 force events in 6 ticks, and 0 for a touching control pair;
  - queries return null until the first step;
  - controller states (F,F), (T,T) and (F,T).
- The loopback with the real worker:
  - B: the worker produced one event and the facade fired none;
  - A: an empty world's event was stranded;
  - A: stats.tickCount froze at 8 while ids were released.
- Pitfalls the lenses hit:
  - structuredClone of a WASM view copies 1,114,112 bytes;
  - transferring memory.buffer throws DataCloneError;
  - a literal import of the gitignored glue breaks tsc (TS2307) and Vite.

**8. Nothing is foreclosed.**
- The empty-world check asserts the order of events, not the Mode A filter, so step 10 is free to rework it.
- Step 8c is unaffected.
- Step 9's Safari and Fedora lists gain the pages.
- If step 9 makes the gate scripts data-driven, the tab can move onto every page.

### Design notes for the plan

- Files. ts/src/demo/physics-flag.ts exports physicsFlag(search): '2d' | null | { invalid: string }, following the pattern of bench-flag.ts:11-13 and preferred-mode.ts:11-16. It also holds a small exported record that main.ts fills: the requested mode, the flag, and the create error if there was one. ts/src/demo/physics.ts holds the DemoSection (setup and teardown), the pure verdicts and checkPhysics(engine, reporter, opts). Their tests are physics-flag.test.ts and physics.test.ts.
- main.ts. TABS (:17-28) gains { key: 'physics', label: 'Physics' } as the last entry, only when physicsFlag(location.search) !== null and !isBenchMode(location.search). SECTION_LOADERS (:33-44) gains physics. Hyperion.create (:74) receives decision 2's option when the flag is valid. The console mode line (:75) prints both the requested mode and engine.mode.
- Create failure. If create with physics rejects, main.ts logs the error, records it, and re-creates the engine without physics, so the page always comes up. worker-bridge.ts Mode B rejects ready on an 'error' message received before ready, as Mode A does (:263-265); an L1 test for this is written red first. Decision 2's build choice is threaded through the whole fallback chain, including the last-resort createDirectBridge calls at hyperion.ts:190 and :205.
- The capability. Use the public capability decision 2 defines. If it defines none, 8b adds read-only engine.physics.available and engine.physics.features. In A and B they are set from the engine worker's 'ready' message, which the worker computes from its module's exports; in C, from the module itself. Variant mapping: engine_physics_body_count gives physics-2d, engine_state_hash gives dev-tools, engine_physics_debug_ptr gives physics-debug.
- buildVerdict({flag, requestedMode, runningMode, capability, createError}). It fails on:
- an invalid flag (the detail lists the accepted values: ?physics, ?physics=2d);
- a create error;
- an absent capability;
- requested mode !== running mode, unless the request was 'auto'.
The pass detail names the mode and the variant. When this check fails, every other check reports skip with "needs 'Physics build loaded'", before anything is spawned.
- Check names, kept stable because statuses are compared by name:
- 'Physics build loaded'
- 'Sensor enter and exit'
- 'Sensor exit before id release'
- 'Contact force events'
- 'Raycast'
- 'AABB and circle queries'
- 'Character controller grounded and sliding'
- 'Events when the world empties'
- 'Physics debug lines'
The default page stays at 68 checks; a ?physics page has 77.
- Waits. checkPhysics takes opts.nextFrame. In the harness it defaults to frames(1) (probe-checks.ts:179). In L2 it is tick(1/60), through the hyperion.test.ts:601 seam, followed by two macrotask yields so the loopback can deliver. Every timeout is counted in frames (a PHYSICS_WAIT_FRAMES budget, e.g. 120). Use condition waits only, never fixed sleeps. Never wait on stats.tickCount or latestRenderState: both freeze in Mode A once the world is empty (worker-bridge.ts:272).
- Recording. Each sub-scene keeps one ordered log. It is fed by onCollisionStart and onCollisionEnd, onSensorEnter and onSensorExit, and onContactForce (all return unsubscribe functions, physics-api.ts:197-238). A harness plugin installed with engine.use adds 'entity:released' entries through ctx.events.on (plugin-context.ts:18-20). Teardown undoes every subscription and calls engine.unuse, so re-entering the tab never double-counts.
- Scene hygiene and scale.
- 2D entities with visible quads, framed with fitView in B and C; teardown restores the camera and destroys everything.
- No gravity anywhere: gravityScale(0), and kinematic controllers with characterUp(0, 1). No SetVelocity.
- Negative-control gaps larger than twice the 0.2-unit prediction distance.
- Sizes in the range the lenses measured (0.25 to 4 units), unless the L2 run shows another scale is needed.
- The expected toi, normals and sets are computed in the fixtures from the same constants the scene uses.
- Sensor sub-scene.
- A fixed sensor S and a dynamic D with gravityScale(0), far apart.
- Negative control: no events over N frames.
- K = 3 cycles: teleport D in and wait for the enter, teleport it out and wait for the exit.
- Expect exactly K enters and K exits. The pair is {S, D}, compared unordered. isSensor is true in onCollisionStart and onCollisionEnd. The sugar fires on both sides (physics-api.ts:263-269).
- Then D is teleported into S and destroyed: the exit names D's old id and precedes D's 'entity:released'.
- Wait for each exit before spawning the next sub-scene, which avoids the collider-arena misattribution of decision 3.
- Contact-force sub-scene.
- P: dynamic, gravityScale(0), contact-force events on via colliderEvents(false, true) (entity-handle.ts:647). It sits at a gap from a fixed wall W.
- Negative control: no force events over N frames.
- Then one applyForce toward W, with all reads in the first second, before P can sleep.
- Expect at least one {P, W} event, with totalForceMagnitude finite and positive (and above any threshold decision 4 sets), and |dir·n| > 0.99.
- End with a zero-velocity teleport away, or a destroy, because add_force persists.
- Query sub-scene, around a fixed box B placed away from any sensor.
- A ray from outside toward B gives the exact entity, a toi within 1e-4 relative, and the exact normal. A ray pointing away gives null.
- AABB and circle queries around B return exactly [B]; empty regions return [].
- A dynamic Q with gravityScale(0) is teleported from place 1 to place 2. A condition wait expects place 2 to hit and place 1 to be empty.
- A sensor inside a query region follows decision 4's documented policy; sensors are included today.
- Never cast a ray that starts inside a collider: it gives toi 0 with NaN normals.
- Await the queries if decision 1 makes them async. If decision 1 keeps them in C only, A and B assert the documented contract instead of skipping.
- Character sub-scene: three kinematic controllers, one per situation, so no controller ever needs a teleport.
- In free air, moved sideways: (F, F) over M frames.
- Above a fixed floor, pressed down: wait for grounded true. Never assert sliding here.
- In the air, pushed into a fixed wall: wait for sliding true while grounded is false. A swapped mapping fails here.
- The floor itself, which has no controller, reads (F, F); the 255 sentinel (lib.rs:705-735) must not decode as true.
moveCharacter is sent every frame from a preTick hook, which teardown removes.
- Empty-world sub-scene, last.
- Precondition: engine.stats.entityCount === 0 (the facade count, hyperion.ts:444). Otherwise fail and name the count, because the case would be vacuous. The tab spawns no raw entities, and that blind spot is documented.
- Spawn an overlapping sensor S2 and dynamic D2, and wait for the enter.
- Destroy both in one frame.
- The {S2, D2} exit must arrive within the frame budget and precede both releases.
This asserts ordering only, so step 10 stays free to rework the Mode A filter.
- 'Physics debug lines', only when the capability lists physics-debug; otherwise it skips, naming the variant.
- First send setPhysicsDebugRender(false) and wait for no lines. This is the negative control, robust to state left on by another tab or by F3.
- Then engine.debug.setPhysicsDebugRender(true) (hyperion.ts:371-372; not the plugin). Wait for latestRenderState.physicsDebugLines (8 f32 per line).
- Every collider's extreme points must be reached by a segment endpoint: box corners, and circle extremes within the chord error. Colors must be finite with alpha > 0.
- Then turn it off and wait for no lines.
Teardown always turns it off. Debug Tools' 'Physics debug render' detail (debug-tools.ts:114) is rewritten to say it checks the plugin install only, and points to this check.
- Verdicts.
- Exported pure functions: buildVerdict, sensorVerdict, releaseOrderVerdict, contactForceVerdict, raycastVerdict, regionQueryVerdict, characterVerdict, emptyWorldVerdict, debugLinesVerdict.
- Each failure names its defect class (lost, duplicated, misattributed, reordered, stale, decoded wrong or NaN, timeout, physics absent, wrong mode) and the observed values.
- Fixtures cover both sides of every threshold and are written before the functions.
- checkPhysics runs end to end on a model engine that injects each defect, as the checkSprite tests in lighting-sprite.test.ts do. Each defect fails the check that names it, and the clean model passes.
- Run the harness-check-auditor before the GPU leg.
- L1, part 1.
(a) Mode C. createDirectBridge(loadWasm) with a fake module over a real WebAssembly.Memory and NO `memory` property, matching the --target web namespace, so the wiring must use engine_memory(). Records written into that memory fire the callbacks with the right ids. A module with no physics exports gives the documented no-physics answers without throwing.
(b) Mode B, with a FakeWorker that structured-clones what it delivers (today's postMessage, worker-bridge.test.ts:15, is a no-op).
- Two tick-done messages before one facade tick both dispatch, in order.
- The order is ack, then dispatch, then ids.advance.
- Query request ids pair correctly, if decision 1 makes queries async.
- destroy() and a worker error settle pending requests.
- 'ready' carries the capability, and an 'error' before ready rejects it.
- L1, part 2.
(c) Mode A, with FakeChannel (:25): the events of a tick-done with entityCount 0 still reach _dispatch, and no event field is forwarded to the render worker.
(d) The worker core, extracted side-effect-free like worker-render-state.ts, with post and loadWasm injected:
- buffers are fresh, exactly count×12 and count×20 bytes, copied with .slice() and transferred (structuredClone of a view copies the whole 1,114,112-byte memory, and transferring memory.buffer throws DataCloneError);
- an empty world still carries its events;
- a query answer is copied before the next query reuses the static buffer.
(e) Replace physics-api.test.ts:292-318, which never grows memory, with a real memory.grow inside a callback. Mutation argument: a single-phase dispatch fails it.
- L2: the real physics WASM, run with describe.each(['C', 'B', 'A']).
- C goes through createDirectBridge(loader).
- B and A go through ts/src/loopback-worker.fixture.ts, wrapped around the extracted core: structuredClone and transfer, setTimeout delivery, nothing delivered after terminate(). In A, a stub render worker posts ready and a stub canvas provides transferControlToOffscreen.
- The glue is imported as import(/* @vite-ignore */ new URL('../wasm-physics/hyperion_core.js', import.meta.url).href) and initialised with default({ module_or_path: bytes }).
- It runs checkPhysics and expects every check to pass.
- It skips, printing the reason, when the build is missing or older by mtime than crates/hyperion-core/src, Cargo.toml or Cargo.lock. It fails instead when HYPERION_REQUIRE_PHYSICS_WASM=1.
- afterEach destroys every engine.
- Optional: the plain-build contract on ts/wasm, where the first check fails and the others skip.
- preflight. scripts/preflight.sh --full runs the L2 file with HYPERION_REQUIRE_PHYSICS_WASM=1 right after build:wasm:physics:release (:73). The `npx tsc --noEmit` at :66 must stay clean with ts/wasm-physics absent.
- L3, in verify_physics.rs. These are contract tests, green on arrival, each with a mutation argument:
- contact-force events: one per step for a pressed pair, with ids, a finite magnitude and a direction of ±normal; none for a touching pair under zero force;
- exact counts over a sensor's K cycles;
- Started before Stopped within one multi-tick update;
- a body created in a 0-tick update stays invisible to queries until the next step;
- overlapping pairs are re-announced after snapshot_restore (--all-features);
- the 255 sentinel for an entity without a controller.
Plus the red-first tests decisions 3 and 4 need.
- Docs. In 8b's docs task, rewrite the isSlidingDownSlope JSDoc (physics-api.ts:191): Rapier sets the flag in its generic branch, flat ground included (character_controller.rs:612-615).
- GPU legs: gpu-leg workflow, chrome-devtools-gpu, gpu-infra.sh up and down. First build `build:wasm` and `build:wasm:physics:release` at HEAD, and record HEAD and both .wasm SHA-256.
- Leg 1. tab-runner on the default page in B, C and A: totals B 60/4/4, C 61/3/4, A 17/47/4 of 68. M4 capture on ?bench&mode=B|C, compared against docs/plans/assets/2026-10-14-step8/baseline/ with no re-capture.
- Leg 2. ?physics&bench&mode=B|C, captured and compared against the same base: no difference allowed. Then ?physics&mode=B|C|A: the Physics tab gives 8 pass and 1 skip, naming the variant. Totals: B 68/5/4, C 69/4/4, A 25/48/4 of 77. A's ten tabs as in Leg 1. The console holds only the adapter line, the mode line and the favicon 404.
- Leg 2b. build:wasm:physics:dev, then the Physics tab alone in B, C and A: 9/9, with the variant physics-2d + dev-tools + physics-debug. Rebuild the release variant afterwards.
- Tooling.
- tab-runner.js KEYS (:24) gains 'Physics': 'physics'.
- In the /gpu-check SKILL.md:
  - §1 (:15) and the physics note (:25-26) name the ?physics pages and the release build;
  - a full run includes the ?physics pages in B, C and A, plus the ?physics&bench compare;
  - the Mode A expectations (:238-248) gain the ?physics totals;
  - the Report (:305-309) says 'physics NOT covered' only when those pages were skipped.
- guard-stale-wasm.sh (:22) also checks ts/wasm-physics when tool_input.url contains 'physics'.
- CLAUDE.md:
  - the 'harness loads ts/wasm' gotcha;
  - the demo table (physics.ts, physics-flag.ts);
  - the main.ts row (?physics);
  - the counts (68 by default, 77 on ?physics).
- Step 9's Safari list and the next Fedora session's list gain the ?physics pages in B, C and A.
- Constraint on decision 2. The default page must build and load with ts/wasm-physics absent, as in a fresh clone. The physics glue must therefore be reached through a computed specifier, or an equivalent that neither tsc nor Vite resolves unless it is requested. This applies on the main thread (Mode C) and in the worker (A and B; today engine-worker.ts:41 imports the plain glue literally).
- Sibling decisions.
- Decision 1 fixes the event and query transport. L1 pins whatever it adopts, e.g. a sibling field of tick-done captured before the Mode A filter.
- Decision 3, only if it fixes collider_handle_to_entity: add the attribution sub-check to 'Sensor exit before id release' (destroy D and spawn E in the same frame; the exit must name D).
- Decision 4:
  - the kinematic-sensor case: added to the sensor sub-scene if kinematic-fixed pairs are enabled; otherwise L3 pins the silence and the docs state it;
  - the query sensor policy;
  - the contact-force threshold;
  - any try/catch around user callbacks, with its own L1 test.

### Revisit if

- Step 9 makes compare.mjs compare mover ids relative to their tab and makes capture.js read its tab list from the page. A Physics tab on every page would then cost no re-capture, so reconsider an always-present tab.
- Decision 2 chooses a compile-time build alias instead of a runtime choice. The ?physics flag could then no longer pick the build: the page needs a second dev-server mode, and the flag keeps only its tab role. The first check still catches a mismatch.
- The owner makes the physics build the single shipped build, or a combined build fits the 200 KB gate. The default page should then run physics: option E without its main cons.
- /gpu-check reports skip the ?physics pages, for example in two consecutive full runs. Opt-in has failed in practice, so make the tab unconditional.
- The ?physics&bench M4 compare finds differences in the ten tabs. Find the cause, and give the physics build its own M4 base if the difference is legitimate.
- A failure appears in a browser leg (Chrome Leg 2, or step 9's Safari leg) that the L2 loopback passed. Add the case to L1 or L2. If it is a WebKit transport difference, add a Safari physics leg to the closure gate.
- Decision 1 adopts queries answered from a one-tick-old snapshot. The staleness probe's expected lag then becomes part of raycastVerdict and regionQueryVerdict.
- A stale ts/wasm-physics produces a wrong result more than once despite the mtime guards. Add a build stamp export (the commit SHA) so 'Physics build loaded' can name a build from another commit.

## Coherence critic (evidence; every problem is resolved by a ruling above)

**Verdict:** The five verdicts fit together architecturally, but the plan writer needs 17 corrections first: listed below.

**What fits:**
- q1's physics frame is a sibling field queued at the ack, above Mode A's filter, and drained before `ids.advance`.
- q2's runtime build choice uses isolated literal glue.
- q3's full-handle map, purge list and `removed` byte feed q1's shared parser.
- q4's sensors-only collision types and isolated callbacks keep both the dynamics and the M4 gate unchanged.
- q5's last tab, kept off ?bench pages, makes `?physics&bench` comparable by the unchanged capture.js and compare.mjs.
- None of them breaks the exit criterion: tests in every mode, plus a harness check on the physics build in B, C and A.

**What does not fit:**
- **Most important, q4's default unit.** Q4 contradicts masterplan §16.6 and :1007, which make length_unit 100 a mandatory constructor invariant. It also changes the default gravity documented at CLAUDE.md:542. Yet q4 describes itself as compliant. Treat it as a deviation and report it to the owner.
- **The rest:** about a dozen cross-verdict contradictions that would give the plan two answers each:
  - the fallback on a WASM load failure;
  - the shape and export list of the capability, with a stale-build freeze scenario;
  - getStateHash on destroy;
  - the harness when create fails;
  - flag parsing and the bench rule;
  - the fresh-clone build;
  - real-WASM test gating;
  - q4's harness asks against q5's gravity-free, clean-console design;
  - q5's conditional checks, now decided by its siblings;
  - the merged message schema;
  - the leg variant and the missing legs;
  - the PHYSICS_ONLY set.
- **Lower priority:**
  - the masterplan line-839 edit;
  - a step-10 scope extension;
  - the wording of the step-10 compatibility test.

**Evidence I checked again:**
- Rapier 0.34:
  - change flags: collider.rs:184-187 and 275-285;
  - the sliding branch: character_controller.rs:612-615;
  - length_unit scaling: integration_parameters.rs:298-299 and :321, rigid_body_components.rs:1226-1228 and :1318.
- 13 physics-only exports (d.ts diff).
- capture.js:44-45 and :70.
- compare.mjs compares `mode`, not `search`.
- Opcode 47 is an empty arm on the core build and is handled only under physics-debug.
- Mode A acks at worker-bridge.ts:258-259, before the filter at :272.
- No onerror handler exists in ts/src.
- The determinism script configures explicitly.

**Two experiments in a scratch clone:**
- Flipping the defaults fails 13 tests; q4's list misses 5 of them.
- The judge's decision-3 tests pass under the flipped defaults.

**Housekeeping:**
- The repository is untouched (clean at b60ba08).
- The scratch clone at /private/tmp/claude-501/s/071674104610/scratchpad/step8b-panel/tmp-coherence-critic could NOT be removed: the permission system denied `rm -rf` on it, and I did not work around that. It holds only my experiment: the flipped defaults, the judge's decision-3 diff and a test file. Remove it by hand.
- My notes are in /private/tmp/claude-501/s/071674104610/scratchpad/step8b-panel/coherence-notes/.

### Problems

- **[q4-event-scope]** Q4 changes the default physics world to unitsPerMeter 1 (length_unit 1) and records that masterplan §16.6 "stays true for a pixel world". The masterplan does not make 100 conditional on a pixel world. It requires the constructor to set length_unit to 100 as a mandatory invariant, with a debug assert, and its risk table names that override as the mitigation. The phase-15 design's config defaults are pixelsPerMeter 100 with gravity (0, -981), and CLAUDE.md documents the current default as a gotcha. So the step deviates from the owner's authoritative document while describing itself as compliant. Only a revisitIf line mentions the owner's possible preference. Q4 also does not note that pre-8b scenes and command tapes that relied on the default gravity will behave differently: reset() rebuilds from the replaying engine's base.
  - Evidence: - hyperion-masterplan.md:825: "`IntegrationParameters::length_unit` **deve** essere impostato a `100.0` per pixel space ... Hyperion imposta `length_unit = 100.0` nel costruttore come invariante obbligatoria, con assert in debug mode."
- hyperion-masterplan.md:1007: "Override a 100.0 nel costruttore (Rapier default è 1.0), assert in debug, documenta prominentemente".
- docs/plans/2026-03-07-phase15-physics-rapier2d-design.md:377: "params.length_unit = pixels_per_meter;  // CRITICAL: default 100.0 for pixel space".
- The same design at :647-650: `physicsConfig: { pixelsPerMeter: 100, gravity: { x: 0, y: -981 } }`.
- CLAUDE.md:542: "The engine's documented default gravity is (0, +980), i.e. +Y is DOWN."
- q4 SUB 3: "Masterplan §16.6 ('length_unit 100 for pixel space') stays true for a pixel world".
- q4 revisitIf: "The owner prefers the masterplan literal (length_unit 100)...".
- Memory user-preferences.md: "`hyperion-masterplan.md` is the authoritative high-level reference"; "Expects discrepancies to be reported rather than silently worked around".
  - Suggested change: Keep the y-up sign fix, which matches the phase-15 design's -9.81 x ppm. For the unit default, choose one of two paths.
- Keep the masterplan's 100, with gravity (0, -981) as the default, and document unitsPerMeter: 1 for unit-scale worlds.
- Or keep 1 and record it in round plan §2 as an explicit deviation from masterplan §16.6 and :1007, not as compliance. In that case:
  - annotate §16.6 and :1007 in the same commit, as q1 does for §16.7;
  - say what replaces the mandated debug assert;
  - update CLAUDE.md:542;
  - add the usual note that scenes, command tapes and snapshots relying on the default gravity behave differently from 8b on;
  - name the deviation first in the step's report to the owner.
- **[q4-event-scope]** Q4 lists the existing tests that rely on the old default, and the list is wrong.
- It misses 5 of the 13 tests that fail when the default is flipped.
- It includes one test that does not fail.

The plan writer would size and scope the flip commit from this list.
  - Evidence: In a scratch clone at b60ba08 I set `HyperionPhysicsWorld::new()` to gravity (0,-9.81) and length_unit 1.0, then ran `cargo test -p hyperion-core --all-features --no-fail-fast`:
- **lib:** "FAILED. 340 passed; 7 failed": ball_falls_under_gravity, character_controller_grounded_on_floor, physics_world_default_gravity, physics_world_default_length_unit, physics_world_default_trait, physics_world_step_moves_dynamic_body, physics_sync_post_writes_back_transform2d.
- **verify_physics:** "FAILED. 32 passed; 5 failed": p11b (verify_physics.rs:428, "the body should be falling before the teleport"), p13, p16 (:814), p17 (:854), p18 (:461).
- **verify_determinism:** "FAILED. 3 passed; 1 failed": d2_ccd_prevents_tunneling_and_the_control_still_tunnels (:134).

q4 note 8 lists "engine.rs:2304, :2418; physics.rs tests near :1528, :1571, :1579, :1870; verify_physics p13 (:694-711), p13b (:714)".
- That list misses p11b, p16, p17, p18 and d2.
- p13b passes under the flip.

For comparison, the judge's 13 decision-3 tests (judge-d3-tests.rs.txt plus judge-d3-fix-and-flag.diff) pass under the flipped defaults: "test result: ok. 13 passed".
  - Suggested change: Replace the hard-coded list with a rule:
- flip the default;
- run `--all-features`;
- move each failure to `pixel_world()` or adapt it (13 at b60ba08).

Note that d2 runs only under `--all-features`.

The new Rust tests from q3, q4 and q5 should each name their world, so the flip cannot silently change the regime they test.

Re-derive the lens numbers that were measured at length_unit 100 before reusing them: q4's C1 "121 events, the last at tick 129", and the "0.2-unit" prediction distance in q3 and q5.
- **[q1-query-shape]** The verdicts give three different outcomes for one worker failure in Mode B: the WASM load failing inside the worker.
- q1 falls back to the next mode.
- q2 and q4 rethrow it as a typed error and try no other mode.
- q4 also has a test that expects a failing Mode B to fall back to C.

q2's evidence for the "start" case is also wrong. A worker that fails to start without posting anything does not fall back "as today": today it hangs `create()`.
  - Evidence: - **q1** SUB 10: "Mode B's `ready()` rejects on the same signals, so `create()`'s A→B→C fallback moves on". The signals include "an `error` message".
- **q2** SUB 6: "Fail fast in every mode... not retried in another mode".
- **q2** note 4: an 'error' message "rejects with WasmBuildError when `stage === 'wasm-load'`"; onerror/onmessageerror "reject with a retryable WorkerStartError".
- **q4** SUB 10: "a missing build is a typed startup error. create()'s fallback loop rethrows it". Its note 14 test: "create() with a failing Mode B falls back to Mode C".
- **Code:**
  - engine-worker.ts:47-48: the init `catch` posts `{ type: "error" }`, which is exactly the load failure.
  - hyperion.ts:173-198: the loop catches every error; :200-205 is the last-resort `createDirectBridge()`.
  - No `onerror`/`onmessageerror` exists in ts/src (grep is empty).
  - Mode B's ready has only a resolve (worker-bridge.ts:117-120).
  - The error is only logged (:132).
  - Suggested change: Write the rule once and make q1 and q4 cite it:
- A WasmBuildError ('load' or 'missing-feature') is rethrown by `create()`, with no other mode tried.
- A WorkerStartError (onerror, onmessageerror, or an error message whose stage is not 'wasm-load') moves the fallback chain on.
- Build and physicsConfig reach every bridge in the chain, including the last resort (q5 SUB 1).

Narrow q1 SUB 10 to WorkerStartError, scope q4's fallback test the same way, and fix q2's "as today".
- **[q2-physics-build]** The capability is defined three ways, and q2's detection list is fixed at today's 13 exports while q1 adds the exports the wiring will actually call.
- **Naming.** q1 and q4 use `ready { physics }` and a `hasPhysics` member; q2 uses `ready { features }` and `wasmFeatures`.
- **Detection.** `featuresOf` checks only the 13 names. A stale ts/wasm-physics built before q1's Rust commit still passes it.
- **Memory accessor.** q2's Mode C wiring takes the memory from InitOutput; q1 and q5 require `engine_memory()`.
  - Evidence: - **q1:** SUB 12: "from `ready { physics }` in A/B". SUB 13: "Bridges own ... `hasPhysics`". SUB 2 adds `engine_character_states_count`/`_ptr` and stops reading `engine_character_grounded`.
- **q4** note 10: "posting `{ type: 'ready', physics: boolean }`, where physics means the export exists".
- **q2:**
  - SUB 4: "`{ type: 'ready', features: { physics2d, devTools, physicsDebug } }`... `EngineBridge.wasmFeatures` and `engine.wasmFeatures`".
  - SUB 4: "`physics2d` holds only if all 13 physics-only exports are functions".
  - note 4: "the Mode C PhysicsAPI wiring of fork (1) consumes `memory`" (InitOutput's).
- **q1 vs q5 on memory:** q1 SUB 13: "Every export call ... before `engine_memory().buffer` is read". q5 note 16: L1(a) fake "with NO `memory` property ... so the wiring must use engine_memory()".
- **Today's exports:** the export diff between ts/wasm and ts/wasm-physics d.ts shows exactly 13 physics-only names.
- **Failure scenario.** q2 SUB 14 notes the Mac's ts/wasm-physics predates step 8.
  1. A pre-8b physics build passes `featuresOf`.
  2. The first capture calls the missing `engine_character_states_count`.
  3. A TypeError is thrown in the worker tick, or in Mode C's tickFn, which GameLoop does not isolate (game-loop.ts:169).
  4. The engine freezes instead of failing `create()` with WasmBuildError('missing-feature').
  - Suggested change: Use q2's features everywhere: `ready { features }` and `EngineBridge.wasmFeatures`, with no `hasPhysics` and no `ready { physics }`. Q4's "physics" means `features.physics2d`.

Export one list: the exports physics-wire.ts and configure actually call, including `engine_character_states_*` and `engine_physics_configure`. Drive `featuresOf`, `check:wasm-exports` and the core-must-lack check from that list.

Pick one memory accessor and make q5's L1(a) match it. Prefer `engine_memory()` (q1, q5).
- **[q1-query-shape]** A `getStateHash` request still pending at `destroy()` gets opposite outcomes: q1 rejects it with AbortError, q2 and q4 resolve it with null. The documented contract is a Promise that never rejects and answers null for "unavailable", and a harness check awaits it.
  - Evidence: - **q1** SUB 9: "`destroy()` rejects pending and later queries and hash requests with a `DOMException` named `'AbortError'`". Its test: "a `getStateHash` pending at `destroy()` rejects with `AbortError`, in B and in A".
- **q2** note 4: "a rejected ready, or destroy, settles pending state-hash requests with null".
- **q4** SUB 8: "getStateHash resolves null, its documented 'unavailable' answer".
- **Contract:**
  - worker-bridge.ts:73-77: "Resolves null on non-dev-tools WASM builds", `getStateHash?(): Promise<bigint | null>`.
  - hyperion.ts:377-380 documents the same.
- **Caller:** demo/debug-tools.ts:127: `const hash = await engine.debug?.stateHash();`.
  - Suggested change: Give `PendingRequests` a close policy per request kind:
- physics queries reject with AbortError, as q1 and q4 agree;
- state-hash requests resolve null, as q2 and q4 agree, which keeps the documented contract.

Apply the same policy in `fail()` after ready, and change q1's red test to expect null.
- **[q5-harness-and-tests]** q2 and q5 specify different main.ts behaviour when `create` with physics rejects. q2 shows the error and the page never starts, and its optional negative leg expects exactly that. q5 re-creates the engine without physics and lets the first check fail.

In Mode A, q5's re-create runs into the latent blank-canvas bug: the first `create` has already transferred the canvas.
  - Evidence: - **q2:**
  - SUB 6: "main.ts catches the rejection of `create` and writes it into the overlay".
  - SUB 11: "without the physics build the page does not start and shows the error".
  - record: "Optional negative leg: with ts/wasm-physics moved aside, `?physics` shows the WasmBuildError in the overlay in B, with no hang."
- **q5** SUB 1: "re-creates the engine without physics, so the page comes up and the first check fails naming the error".
- **Mode A path:**
  1. worker-bridge.ts:223: `canvas.transferControlToOffscreen()` runs before the workers report.
  2. A second `create` on the same canvas fails at that call and falls back to B.
  3. `createRenderer` on the transferred canvas fails, leaving the renderer null (hyperion.ts:207-215).
- **Memory** round-pending-decisions.md §D: "the Mode A -> B fallback after `transferControlToOffscreen` would leave a blank canvas".
  - Suggested change: Pick one behaviour.
- **Recommended (q5's):** the page comes up, the overlay also shows the error, and the first check fails. Rewrite q2's negative-leg expectation to match.
- **Alternative (q2's):** drop q5's re-create.

If you re-create, Mode A needs one of two things:
- main.ts replaces the `<canvas>` element first;
- or the plan states that the re-created page runs without a renderer, and the first check fails on its mode assertion.
- **[q5-harness-and-tests]** q2 and q5 define the harness flag differently, in the same file, and disagree on the bench page.
- q2's `.has('physics')` turns physics on for any value, `?physics=0` included.
- q2 adds the tab on every flagged page, so a `?physics&bench` page has 11 tabs and the SHA-pinned capture.js throws.
- As a result q2 records that the physics page gets no M4 compare, while q5's bench rule makes that compare a Leg 2 gate.
  - Evidence: - **q2:**
  - SUB 10: "`harnessPhysics(search)` in ts/src/demo/physics-flag.ts as `new URLSearchParams(search).has('physics')`".
  - note 10: the tab is added "only with the flag".
  - record: "Sulla pagina fisica il confronto M4 non gira" and "The physics page gets no M4 pixel proof".
- **q5:**
  - note 0: "physicsFlag(search): '2d' | null | { invalid: string }", in the same file.
  - SUB 0: the tab appears "never on ?bench pages".
  - Leg 2: "?physics&bench&mode=B|C, captured and compared against the same base".
- **capture.js** (docs/plans/assets/2026-09-27-transparent-sort-baseline/capture.js):
  - :44-45 requires ?bench;
  - :70: `if (tabs.length !== TAB_KEYS.length) throw`.
- **main.ts:**
  - builds TABS on ?bench pages too (:17-28);
  - only skips opening a section (:273-279).
- **compare.mjs** compares `mode` (:71, :155), not `search`.
  - Suggested change: Adopt q5's `physicsFlag` and the bench rule, and delete q2's `harnessPhysics`.

Correct q2's record and risk lines: the physics build does get an M4 compare, through `?physics&bench`.
- **[q5-harness-and-tests]** q5's constraint on decision 2 says the default page must build with ts/wasm-physics absent. q2's chosen literal glue makes `vite build` require both WASM builds, and q2 records this as an accepted cost. Read literally, the two verdicts contradict each other.
  - Evidence: - **q5** note 24: "The default page must build and load with ts/wasm-physics absent, as in a fresh clone. The physics glue must therefore be reached through a computed specifier, or an equivalent that neither tsc nor Vite resolves unless it is requested".
- **q2:**
  - SUB 1: "tsc returns 0 both with and without ts/wasm-physics; `vite build` returns 1 without it (`Could not resolve ...`) and 0 with it".
  - SUB 0: "Its cost, both builds needed to bundle".
- **ts/package.json:8:** `"build": "tsc && vite build"`.
  - Suggested change: Narrow q5's constraint to tsc and the dev server, which q2 satisfies: the dev failure stays inside wasm-glue-physics.ts. Then state in CLAUDE.md and docs/deployment-guide.md that `npm run build` needs both WASM builds.

Otherwise q2's literal-glue choice has to change, and it would lose bundler tracking of the physics binary.
- **[q5-harness-and-tests]** q2 and q5 specify the real-WASM tests in conflicting ways:
- two gating schemes (opt-in versus default-run when the build is fresh);
- two `preflight --full` restructurings;
- a SoA parity test that only q2 has;
- two loader paths, one of which has no stated contract for Node.
  - Evidence: - **q2:**
  - note 8: "Move `build:wasm:release` (:71) and `build:wasm:physics:release` (:73) before tsc (:66) ... Run vitest as `HYPERION_REAL_WASM=1 npm test`".
  - SUB 1: its text test exempts "the env-gated real-WASM test".
  - SUB 11: "an env-gated headless test must give byte-identical SoA rows on both real builds".
- **q5:**
  - note 18: L2 runs by default and "skips ... when the build is missing or older by mtime"; it "fails instead when HYPERION_REQUIRE_PHYSICS_WASM=1".
  - L2 imports the glue through `import(/* @vite-ignore */ new URL('../wasm-physics/hyperion_core.js', import.meta.url).href)` and calls `default({ module_or_path: bytes })`.
  - note 19: "runs the L2 file with HYPERION_REQUIRE_PHYSICS_WASM=1 right after build:wasm:physics:release (:73)".
- **Conflict with q2's loader:** q2 SUB 3 has the worker call `loadEngineGlue(msg.build)`, and q2 note 4 has Mode C call `wasm.default()` itself. In Node, a no-argument `default()` cannot fetch the .wasm.
  - Suggested change: **Gating.** Adopt one gate: q5's. Tests run by default when the build is fresh, skip with a printed reason otherwise, and are required under one variable that `preflight --full` sets after building both.

**Preflight.** Adopt one preflight order: q2's, with the builds first.

**Parity test.** Fold q2's SoA-parity test into L2 under the same gate.

**Text test.** Make q2's text test exempt exactly the L2 file or files.

**Loader contract.** Define it once: `loadWasm(build)` returns an initialized glue plus InitOutput. Node passes bytes, the browser calls `default()`, and the worker core and `createDirectBridge` never call `default()` themselves.
- **[q5-harness-and-tests]** q4 asks the harness check for two things that q5's design rules out:
- a gravity check;
- a callback that throws on purpose.

q5 keeps every sub-scene gravity-free and expects a clean console in Leg 2. It also counts 9 checks, so its totals change if either ask is accepted. Without a gravity check, nothing in the browser legs proves that physicsConfig reaches the worker before ready in A and B.
  - Evidence: - **q4 note 16** ("Harness check for (5), on the physics build") asks:
  - "with the default config, a ball falls DOWN and comes to rest on a floor in view";
  - "a callback that throws on purpose leaves the tab running, with one console.error".
- **q5 note 8:** "No gravity anywhere: gravityScale(0)".
- **q5 note 22 (Leg 2):** "The console holds only the adapter line, the mode line and the favicon 404".
- **q5 totals:** "B 68/5/4, C 69/4/4, A 25/48/4 of 77".
  - Suggested change: Gravity check, pick one:
- add a 10th check, 'Gravity and units', and recompute every total (78 on a ?physics page), along with the /gpu-check and CLAUDE.md counts;
- or move the falling ball to L2, which runs the real WASM in C, B and A.

Throwing callback, pick one:
- keep it in L1/L2 only (q4 note 11 already has those tests);
- or list the one expected console.error line in Leg 2's expectations.
- **[q5-harness-and-tests]** Several of q5's checks are written as conditional on sibling decisions that are now taken, and two of its stated facts are stale.
- The query sensor policy is attributed to decision 4 and described as "sensors are included today". In fact q1 decides it: sensors are excluded by default, and q1 wants both cases tested.
- q3's attribution sub-check and its `removed` flag are still marked "only if".
- q4 enables the kinematic-sensor case that q5 leaves out.
- q5's margins assume length_unit 100.
  - Evidence: - **Query sensor policy.** q5 note 11: "A sensor inside a query region follows decision 4's documented policy; sensors are included today". Against this:
  - q1 SUB 8: `includeSensors` defaults to false;
  - q1 note 17: "a raycast and a `queryAABB`, with and without `includeSensors`".
- **Attribution and `removed`.**
  - q5 note 25: "Decision 3, only if it fixes collider_handle_to_entity: add the attribution sub-check".
  - q3 note 9: the exits must "name the collected id with `removed` true", and "no event names the new coin before it is touched".
- **Kinematic sensors.**
  - q5 SUB 3 leaves out "a kinematic body crossing a sensor (unless decision 4 enables it)".
  - q4 SUB 0 enables it.
  - q4 note 16: "a kinematic coin moved across a fixed block gives Started, then Stopped".
- **Margins.** q5 note 8: "twice the 0.2-unit prediction distance". At q4's default length_unit 1, in rapier2d-0.34.0:
  - prediction distance is 0.002 units (integration_parameters.rs:298-299 and :321);
  - sleep threshold is 0.4 units/s (rigid_body_components.rs:1226-1228 and :1318).
  - Suggested change: Make the sibling items unconditional in the plan.
- **Query sub-scene:** assert that sensors are excluded by default and included with `includeSensors`; exercise `exclude` and `groups` at least once.
- **'Sensor exit before id release':** gains the same-frame destroy-plus-spawn attribution case.
- **`sensorVerdict`:**
  - checks `removed` false on the teleport-out exits;
  - checks `removed` true on the destroy exit.
- **Sensor sub-scene:** adds q4's kinematic sensor crossing a fixed block.
- **World and margins:** the tab passes an explicit physicsConfig, or states which default world it relies on; restate the margins for that world.
- **[q2-physics-build]** Different verdicts extend the worker messages and the bridge factories separately, and their shapes collide.
- **q2** gives the factories and the init message a `build`.
- **q4** gives the init message `physicsConfig`, and Mode C a configure call.
- **q1** gives the tick message a `head` and tick-done a `physics` field, and adds the query messages.

No verdict gives the merged schema or the factory signatures.
  - Evidence: - **q2:**
  - SUB 3: init is `{ type: 'init', commandBuffer, build }`;
  - note 4: `createWorkerBridge(mode, build = 'core')`, `createFullIsolationBridge(canvas, build = 'core')`, `createDirectBridge(loadWasm, build: WasmBuild = 'core')`;
  - SUB 6: error messages carry a `stage`.
- **q4** note 10:
  - init is `{ type: 'init', commandBuffer, physicsConfig: { gravityX, gravityY, unitsPerMeter } }`;
  - Mode C: "after engine_init(): when `engine_physics_configure` exists, call it".
- **q1:**
  - SUB 14: `head` on the tick message;
  - SUB 3: a sibling `physics` field on tick-done;
  - SUB 15: `physics-query` and `physics-query-result`.
- **Today's init:** worker-bridge.ts:167 sends `{ type: "init", commandBuffer: sab }` (Mode A at :337).
  - Suggested change: Write one message table, in physics-wire.ts or the extracted worker core:
- init `{commandBuffer, build, physicsConfig?}`
- ready `{features}`
- error `{error, stage}`
- tick `{dt, seq, head}`
- tick-done `{dt, seq, tickCount, renderState, physics?}`
- physics-query and its result
- state-hash and its result

Give the three factories one options object, `{ build, physicsConfig }`, threaded through the whole fallback chain.
- **[q5-harness-and-tests]** q2 and q5 disagree on which physics variant the GPU legs build and record, and q5's leg list leaves out legs that q2 decided.
  - Evidence: - **q2's variant:**
  - SUB 9: "The 8b GPU legs pin the plain `build:wasm:physics`".
  - SUB 14: "`npm --prefix ts run build:wasm && npm --prefix ts run build:wasm:physics`".
- **q5's variant:** SUB 9 runs "Leg 2, on build:wasm:physics:release"; note 22 builds "`build:wasm` and `build:wasm:physics:release` at HEAD".
- **q2's extra legs:**
  - SUB 7: "One GPU leg runs on the production bundle".
  - record: "`npm --prefix ts run build`, then `vite preview` ... `/` scarica solo il binario del core e `/?physics` solo quello fisico".
  - an optional negative leg.
- **q5's list** has only Leg 1, Leg 2 and Leg 2b.
- **The two variants:** ts/package.json:14 defines `:release` as the plain build plus a second wasm-opt pass.
  - Suggested change: Pick one variant for Leg 2 and its SHA record. Prefer `:release`: q2 SUB 8 calls it the shipped build, and it is what `preflight --full` leaves on disk.

Add q2's production-bundle leg to q5's list, and the negative leg, with the expectation fixed as in the create-failure problem above.
- **[q2-physics-build]** The dev warning for physics commands on a build without physics is defined twice.
- q2's set lacks q4's new opcode 57 (SetGravity).
- The two verdicts name the hook differently.
- q2's reason for excluding 47 is wrong: the core build does not handle 47.
- q2's "one choke point" also covers replay, but replay bypasses the producer.
- q1 and q4 differ on what a query does on a build without physics.
  - Evidence: - **q2** SUB 5:
  - "opcodes 17-46, 48, 49, 51, 52";
  - "Opcodes 47 and 50 are excluded because the core build handles them (:951, :1008)";
  - the hook is `setPhysicsAbsentListener`.
- **q4** note 13:
  - "PHYSICS_ONLY_COMMANDS = new Set([17..46, 48, 49, 51, 52, 57])";
  - the hook is "`setAbsentPhysicsHook(fn | null)`, called from writeCommand".
- **Opcode 47 in code:**
  - command_processor.rs:1007-1008: `CommandType::SetPhysicsDebugRender => {}`, an empty arm;
  - it is handled only under `#[cfg(feature = "physics-debug")]` at engine.rs:104-112.
- **Replay:**
  - q2 calls BackpressuredProducer "the one choke point for EntityHandle, PhysicsAPI, raw and replay";
  - but ReplayPlayer pushes through its own callback (replay/replay-player.ts:5 `pushCommands`, :38).
- **Queries without physics:**
  - q1 SUB 12: "Queries reject with an `Error` naming the physics build";
  - q4 note 13: "PhysicsAPI raycast, queryAABB, queryCircle ... warn once".
  - Suggested change: - **One set** that includes 57.
- **One hook name,** installed at `BackpressuredProducer.writeCommand` (backpressure.ts:397).
- **q4's reason for 47:** it is engine-level, and the harness's debug plugin sends it on the core build.
- **Replay:** remove it from the choke-point claim. Step 9's tape features stamp covers it.
- **No-physics policy:** write one table for commands, queries, `isGrounded`, callbacks and `setGravity`, and say whether queries also warn or only reject.
- **[q1-query-shape]** q1 rewrites masterplan line 839 to the Promise form, but leaves the other three lines of the same §16.7 sketch, whose APIs do not exist either. The owner treats the masterplan as the primary reference and expects discrepancies to be reported. A silent one-line rewrite inside a docs commit does neither: it leaves the sketch half-corrected.
  - Evidence: - **q1** SUB 1: "The masterplan line `hyperion-masterplan.md:839` becomes the Promise form in the same commit". It also notes "createRigidBody, createCollider and onCollision do not exist in physics-api.ts".
- **The sketch:** hyperion-masterplan.md:836-838 still shows `engine.physics.createRigidBody(...)`, `createCollider(...)` and `onCollision((a, b, type) => ...)`.
- **Memory** user-preferences.md: the masterplan is "il tuo riferimento principale"; the owner "Expects discrepancies to be reported rather than silently worked around".
  - Suggested change: Mark the whole §16.7 sketch as superseded by the shipped API, with a pointer to round plan §2, or rewrite all four lines.

List every masterplan edit of 8b in the step's report to the owner as a deviation from the authority: this one, and q4's §16.6 if it is kept.
- **[q2-physics-build]** q2 assigns the Mode A post-transfer fallback bug to step 10. Step 10's scope is a closed list the owner approved, and this bug is not on it. Today the bug is recorded as owned by no step.
  - Evidence: - **q2** SUB 15: "To step 10: Mode A's fallback after `transferControlToOffscreen` for errors that are not load errors".
- **Round plan** docs/plans/2026-09-27-open-items-round-plan.md:108, row 10, decided 2026-09-30, lists only:
  - the filter at `worker-bridge.ts:272` and its transfer list;
  - the skip at `render-worker.ts:72`;
  - the stale main-thread state;
  - Mode A device-lost forwarding;
  - masterplan lines 232 and 247.
- **Memory** round-pending-decisions.md §D: "Latent bugs no step owns: ... the Mode A -> B fallback after `transferControlToOffscreen` would leave a blank canvas (`hyperion.ts:199-205`)".
  - Suggested change: Record it in round plan §4 as found in 8b, with a proposal to take it into step 10, and decide it when step 10 starts. Do not write it into row 10 now.
- **[q1-query-shape]** q1's test for step-10 compatibility pins an "unchanged transfer list" for the message to the render worker. Step 10's approved criterion is to start forwarding the empty `tick-done` with a new transfer list, so step 10 would have to edit an 8b test. Today no message is forwarded for an empty world at all.
  - Evidence: - **q1** SUB 5: "the message to the render worker has no `physics` and an unchanged transfer list".
- **Round plan** :108, criterion of row 10: "un `tick-done` vuoto ... viene inoltrato con una transfer list di soli ArrayBuffer".
- **Code:** worker-bridge.ts:272 forwards only when `msg.renderState.entityCount > 0`.
  - Suggested change: Pin the invariant step 10 must keep: no `physics` field, and none of the frame's buffers, in any render-worker message or its transfer list. Do not pin the transfer list itself.

### Undecided

- A merged commit order across the five verdicts. q3 puts its two Rust commits first. q1 has its own eight steps. q4 adds Rust items:
- sensors-only collision types;
- the PhysicsConfig base and the default flip with its 13 test moves;
- SetGravity, which takes MAX_COMMAND_TYPE from 57 to 58 under guard-protocol-drift;
- state_hash coverage.

q2 adds the loader and glue, the ready features, the WasmBuildError, `worker.format 'es'`, the gates, preflight and the hooks. q5 adds L1-L3, the tab and the legs. Callback isolation and PendingRequests appear both in q1's step 1 and in q4 (iv). q3 going first is safe with respect to the flip: the judge's 13 decision-3 tests pass under the flipped defaults.
- Where physicsConfig is resolved and applied. Inside `createDirectBridge`, or in `create()` after the bridge is ready? And how the TS default pin of q4 note 9 reads once the default-unit question above is settled.
- The module boundary between three new pieces: q5's extracted worker core (name and file), q1's physics-wire.ts and q2's wasm-loader.ts. The worker shell imports `loadEngineGlue` (q2) and passes it to a core that takes `post` and `loadWasm` (q5).
- Whether a CommandTape records the physics build and config. q2 defers a features stamp on CommandTape to step 9. q4 makes physicsConfig an engine base that `reset()` keeps, so a tape recorded under one unitsPerMeter replays under the replaying engine's base. Either extend step 9's stamp to cover the config, or record this as a §4 limitation.
- The final Physics-tab check list and its totals once the gravity and throwing-callback questions are answered: today 9 checks and 77 on a ?physics page, possibly 10 and 78. The counts in /gpu-check SKILL.md, CLAUDE.md and tab-runner follow from them.
