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
