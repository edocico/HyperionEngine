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
./ts/node_modules/.bin/tsc --noEmit -p ts
npx --prefix ts vitest run --root ts --no-cache                     # 117 file, 2276 passed | 7 skipped (2283)
npm --prefix ts run build                                            # exit 0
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
