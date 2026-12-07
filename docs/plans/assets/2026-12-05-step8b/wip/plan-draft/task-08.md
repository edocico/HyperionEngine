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
