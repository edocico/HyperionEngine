# C0 — Bonifica Bug Live Critici & Hygiene Immediata: Piano di Implementazione

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Eliminare tutti i 25 bug live verificati nel codice sorgente (WGSL, Camera/DPR, Input, Mode A/SAB, Loop, Rust/Fisica, Texture/KTX2, Audio, `__DEV__`, Asset Pipeline) e riallineare igiene del repository e documentazione, mantenendo intatta l'ABI ring buffer v1 in preparazione di `C1`.

**Architecture:** Interventi mirati e isolati in 6 sotto-batch indipendenti (`C0.1`–`C0.6`) eseguiti con ciclo rigoroso TDD (`RED -> GREEN -> argomento di mutazione -> commit`). Gli unici aggiustamenti di protocollo (`ResetForces = 60`, `AddTorque = 61`, `set-paused`, `shutdown`) passano dal generatore SSOT [`protocol/protocol.json`](../../protocol/protocol.json) + `scripts/gen-protocol.mjs`.

**Tech Stack:** Rust (`crates/hyperion-core`, edition 2024, `rapier2d` 0.34), TypeScript (ES2022 strict, Vitest 4), WGSL (validato da `naga-cli` 30.0.1 + GPU reale), Node 24 (`fnm exec --using=24`).

**Spec:** [`docs/plans/2026-12-15-competitive-readiness-roadmap.md`](2026-12-15-competitive-readiness-roadmap.md) (Milestone `C0`, Decisione `5A` WebGPU-Only).

---

## Global Constraints

- **Lingua (`AGENTS.md`):** codice, commenti, JSDoc e `CLAUDE.md` in inglese; messaggi di commit (`<tipo>(c0): <descrizione in italiano>` senza trailer `Co-Authored-By`) e piani/report in italiano.
- **SSOT Protocollo:** mai modificare a mano `crates/hyperion-core/src/protocol_gen.rs`, `ts/src/protocol.generated.ts`, `ts/src/physics-exports.ts` o i blocchi `// @protocol-begin(...)` WGSL — modificare `protocol/protocol.json` ed eseguire `npm --prefix ts run gen:protocol`.
- **No WebGL 2 (`5A`):** l'assenza di WebGPU/canvas valido deve rifiutare esplicitamente (`WebGpuUnavailableError`), salvo `{ headless: true }` esplicito.
- **Zero fallback silenziosi & zero regressioni size/Naga:** `core.wasm <= 204,800 B` gzip, `physics.wasm <= 409,600 B` gzip, `0` host import WASM, `25/25` shader Naga validi, `preflight.sh --full` verde a fine batch.
- **Worktree/Toolchain:** eseguire `npm`/`npx` sempre con `--prefix ts` (o `--root ts`) dalla root del repo, sotto Node 24 (`fnm exec --using=24`).

## Review Focus

1. **Regolare `SharedRenderState` sotto contesa reale 2:1 / 3:1 tra Worker 1 e Main Thread:** un test di stress con scritture consecutive e letture intervallate non deve mai osservare metà frame `N` e metà `N+1` né interpretare una generazione `0x80000001` come `NaN`.
2. **React `StrictMode` / doppio mount su `<canvas>` in Mode A:** la seconda `Hyperion.create({ canvas })` sullo stesso `<canvas>` già trasferito a `OffscreenCanvas` non deve mai restituire silenziosamente un engine nero (`renderer: null`), ma lanciare un errore esplicito diagnostico.
3. **`Line` occluder a `x <= 0` e `BoxShadow` circolare sfocato:** entrambi devono passare sia la validazione `naga` sia check GPU reali con `engine.debug.probe()`.
4. **Pending physics forces nello stesso frame di `SpawnEntity` + `CreateRigidBody`:** `applyForce`/`applyImpulse`/`applyTorqueImpulse`/`addTorque`/`resetForces` non devono essere scartati prima di Pass 1.
5. **Fallback `createImageBitmap` di Mode A in worker senza `createImageBitmap`:** immagini non quadrate / >tierSize con `preserveAspect` o `loadTiledTexture` non devono mai invocare `createImageBitmap` dentro `RenderWorker`.

---

## File Structure (Mappa degli interventi `C0.1`–`C0.6`)

| Sotto-batch | File modificati | Test / Verifica principale |
|---|---|---|
| `C0.1` | `ts/src/shaders/primitives/{line,box-shadow,msdf-text,quad}.wgsl`, `ts/src/entity-handle.ts`, `ts/src/demo/{lighting,primitives}.ts` | `primitive-shaders.test.ts`, `occluder-seed-stage.test.ts`, `entity-handle.test.ts`, Naga, `/gpu-check` |
| `C0.2` | `ts/src/camera-api.ts`, `ts/src/hyperion.ts`, `ts/src/worker-bridge.ts`, `ts/src/input-manager.ts`, `ts/src/spatial-grid.ts`, `ts/src/debug/{bounds-visualizer,debug-camera}.ts`, `ts/src/render-worker-runtime.ts` | `camera-api.test.ts`, `hyperion.test.ts`, `input-manager.test.ts`, `spatial-grid.test.ts`, `bounds-visualizer.test.ts`, `debug-camera.test.ts` |
| `C0.3` | `protocol/protocol.json`, `ts/src/shared-render-state.ts`, `ts/src/{types,hyperion,renderer,game-loop,particle-system,worker-bridge,render-worker-protocol,render-worker-runtime}.ts` | `shared-render-state.test.ts`, `hyperion.test.ts`, `renderer.test.ts`, `game-loop.test.ts`, `particle-system.test.ts`, `render-worker-runtime.test.ts` |
| `C0.4` | `protocol/protocol.json`, `crates/hyperion-core/src/{lib,store,physics,physics_commands,engine/mod,engine/snapshot}.rs`, `ts/src/{backpressure,entity-handle,hyperion,worker-bridge,engine-worker-runtime,render-state-shadow,shared-render-state}.ts` | `cargo test --all-features` (`verify_physics`, `verify_hier`, `verify_snapshot`, `verify_findings`), `backpressure.test.ts`, `real-wasm.test.ts` |
| `C0.5` | `ts/src/{texture-manager,remote-texture-mirror,basis-transcoder,ktx2-parser,worker-bridge,render-worker-runtime,hyperion,audio-manager,sound-registry,playback-engine}.ts` | `texture-manager.test.ts`, `remote-texture-mirror.test.ts`, `basis-transcoder.test.ts`, `ktx2-parser.test.ts`, `audio-manager.test.ts`, `sound-registry.test.ts`, `playback-engine.test.ts` |
| `C0.6` | `scripts/build-lib.mjs`, `ts/tsconfig.lib.json`, `ts/src/asset-pipeline/{scanner,codegen,ktx2-node,vite-plugin}.ts`, `.gitignore`, `PROJECT_ARCHITECTURE.md`, `AGENTS.md`, `CLAUDE.md`, JSDoc | `test:pack-smoke`, `ts/src/asset-pipeline/*.test.ts`, `scripts/preflight.sh --full` |

---

## Batch `C0.1` — Shader & Rendering Live Bugs

### Task 1: Fix `line_occluder` su `r8unorm` (`screenUV.x <= 0.5`)

**Files:**
- Modify: `ts/src/shaders/primitives/line.wgsl:157-164`
- Test: `ts/src/render/passes/occluder-seed-stage.test.ts`, `ts/src/demo/lighting.ts`

**Interfaces:**
- Consumes: `SDF_SEED_FORMAT = 'r8unorm'` (`ts/src/render/formats.ts:55`), `sdf-jfa.wgsl:57` (`.r > 0.5`).
- Produces: `line_occluder` coerente con `occluderSeed()` in `prelude.wgsl:242-247`.

- [x] **Step 1: Write the failing test**

Aggiungere in `ts/src/render/passes/occluder-seed-stage.test.ts` un assertion testuale/WGSL sul modulo composto di `Line`:

```ts
it('line_occluder writes r > 0.5 constant instead of screenUV.x', () => {
  const lineModule = composedPrimitiveModules()[RenderPrimitiveType.Line];
  const body = functionBody(lineModule, 'line_occluder');
  expect(body).not.toContain('in.screenUV');
  expect(body).toContain('vec4f(1.0, 0.0, 0.0, 1.0)');
});
```

- [x] **Step 2: Run test to verify it fails**

Run: `npx --prefix ts vitest run --root ts src/render/passes/occluder-seed-stage.test.ts`  
Expected: FAIL — `line_occluder` contiene `vec4f(in.screenUV, 1.0, 1.0)`.

- [x] **Step 3: Implement fix in `ts/src/shaders/primitives/line.wgsl:157-164` and add GPU check in `ts/src/demo/lighting.ts`**

Sostituire `return vec4f(in.screenUV, 1.0, 1.0);` in `line_occluder` con `return vec4f(1.0, 0.0, 0.0, 1.0);`. Aggiungere nel tab Lighting (`ts/src/demo/lighting.ts`) un pixel check con linea occluder nel semipiano sinistro (`x < 0`) e sorgente luminosa a destra per verificare l'ombra dietro la linea.

- [x] **Step 4: Verify GREEN + mutation argument**

Run: `npx --prefix ts vitest run --root ts src/render/passes/occluder-seed-stage.test.ts && node scripts/validate-wgsl-naga.mjs`  
*Mutation argument:* ripristinando `in.screenUV`, il test fallisce immediatamente perché richiede `vec4f(1.0, 0.0, 0.0, 1.0)` e rifiuta `in.screenUV` (e il probe GPU a `screenUV.x < 0.5` non vede più ombra).

- [x] **Step 5: Commit**

```bash
git add ts/src/shaders/primitives/line.wgsl ts/src/render/passes/occluder-seed-stage.test.ts ts/src/demo/lighting.ts
git commit -m "fix(c0): corregge canale r di line_occluder su r8unorm per ombre lato sinistro"
```

---

### Task 2: Fix `BoxShadow` rounded-box sfocato e AA su ramo nitido

**Files:**
- Modify: `ts/src/shaders/primitives/box-shadow.wgsl:26-44`
- Test: `ts/src/render/primitive-shaders.test.ts`, `ts/src/demo/primitives.ts`

**Interfaces:**
- Consumes: `primParams[0..7]` (`rectW, rectH, cornerRadius, blur, colorR, colorG, colorB, colorA`).
- Produces: copertura esatta `boxshadow_box2d(uv, rectSize, cornerRadius, blur)` sia per cerchi/pillole (`cornerRadius == min(w,h)/2`) sia per angoli arrotondati sfocati o nitidi.

- [x] **Step 1: Write the failing test**

In `ts/src/render/primitive-shaders.test.ts` verificare che `box-shadow.wgsl` non usi il buggato `rectSize * 0.5 - cornerRadius` nel ramo sfocato, implementi la valutazione lungo Y della corda arrotondata (`roundedBoxShadowX` / quadratura Gaussiana o integrale 2D clamped) e usi `fwidth(d)` sul ramo nitido; aggiungere un helper di riferimento CPU/WGSL testato su `rectSize=(2,2), cornerRadius=1, blur=0.5` verificando `alpha(0,0) > 0.2` (oggi vale `0.0`).

- [x] **Step 2: Run test to verify it fails**

Run: `npx --prefix ts vitest run --root ts src/render/primitive-shaders.test.ts`  
Expected: FAIL su `boxshadow_box2d` circolare sfocato e ramo nitido senza AA.

- [x] **Step 3: Implement fix in `ts/src/shaders/primitives/box-shadow.wgsl:26-44` and GPU check in `ts/src/demo/primitives.ts`**

1. Clamp `let r = clamp(cornerRadius, 0.0, min(rectSize.x, rectSize.y) * 0.5);`
2. Ramo nitido (`sigma < 0.001`): calcolare SDF arrotondato `d` e applicare AA `let aa = max(fwidth(d) * 0.5, 1e-4); return 1.0 - smoothstep(-aa, aa, d);` (calcolando `fwidth` prima di `return` o fuori da controllo non uniforme usando `let d_aa = fwidth(d);` in flusso uniforme su `boxshadow_box2d`).
3. Ramo sfocato (`sigma >= 0.001`): implementare `boxshadow_rounded_x(x, y, sigma, corner, half)` + quadratura gaussiana a 5 punti su `y` (`[-3*sigma, +3*sigma]` intersecato con `[-half.y, +half.y]`) secondo Evan Wallace (*Fast Rounded Rectangle Shadows*), così cerchi (`r == half`), pillole e rettangoli arrotondati sfumano correttamente senza sparire né restringersi.
4. Aggiungere check GPU in `ts/src/demo/primitives.ts` su box shadow circolare sfocato.

- [x] **Step 4: Verify GREEN + mutation argument**

Run: `npx --prefix ts vitest run --root ts src/render/primitive-shaders.test.ts && node scripts/validate-wgsl-naga.mjs`  
*Mutation argument:* qualsiasi ritorno alla sottrazione lineare `rectSize * 0.5 - cornerRadius` azzera `alpha` al centro di un cerchio sfocato (`r == half`) e fa fallire immediatamente il test numerico e il check GPU.

- [x] **Step 5: Commit**

```bash
git add ts/src/shaders/primitives/box-shadow.wgsl ts/src/render/primitive-shaders.test.ts ts/src/demo/primitives.ts
git commit -m "fix(c0): corregge integrale rounded-box e AA di box-shadow.wgsl"
```

---

### Task 3: Fix `msdf-text.wgsl` (`unitRange` + guard `avgScreenTexSize`)

**Files:**
- Modify: `ts/src/shaders/primitives/msdf-text.wgsl:1-60`
- Test: `ts/src/render/primitive-shaders.test.ts`

- [x] **Step 1: Write the failing test**

In `ts/src/render/primitive-shaders.test.ts`: verificare che `msdf_shade` protegga `avgScreenTexSize` con `max(..., 1e-6)` (niente divisione per zero su quad degeneri) e `max(primParams[4], 1e-4)` per `unitRange`, e che il commento documenti esplicitamente `unitRange = distanceRange / atlasSize`.

- [x] **Step 2: Run test to verify it fails**

Run: `npx --prefix ts vitest run --root ts src/render/primitive-shaders.test.ts`  
Expected: FAIL — `avgScreenTexSize` non è protetto contro `0.0`.

- [x] **Step 3: Implement fix in `ts/src/shaders/primitives/msdf-text.wgsl:1-60`**

Aggiornare il commento su `primParams[4]` (`unitRange = distanceRange / atlasSize`), usare `let unitRange = max(primParams[4], 1e-4);` e `let avgScreenTexSize = max(0.5 * (screenTexSize.x + screenTexSize.y), 1e-6);`.

- [x] **Step 4: Verify GREEN + mutation argument**

Run: `npx --prefix ts vitest run --root ts src/render/primitive-shaders.test.ts && node scripts/validate-wgsl-naga.mjs`  
*Mutation argument:* rimuovere il clamp `max(..., 1e-6)` riapre `NaN` quando `dpdx`/`dpdy` sono zero e fa fallire il test.

- [x] **Step 5: Commit**

```bash
git add ts/src/shaders/primitives/msdf-text.wgsl ts/src/render/primitive-shaders.test.ts
git commit -m "fix(c0): protegge divisione per zero e chiarisce unitRange in msdf-text.wgsl"
```

---

### Task 4: Fix `quad.wgsl` + `EntityHandle.tint/alpha` per `(0, 0, 0, 0)`

**Files:**
- Modify: `ts/src/shaders/primitives/quad.wgsl:60-68`, `ts/src/entity-handle.ts` (sezione `tint`/`alpha`)
- Test: `ts/src/entity-handle.test.ts`, `ts/src/render/primitive-shaders.test.ts`

- [x] **Step 1: Write the failing test**

In `ts/src/entity-handle.test.ts`: testare che `handle.tint(0, 0, 0, 0)` (o `handle.tint(0, 0, 0).alpha(0)`) NON emetta `[0, 0, 0, 0]` su `SetPrimParams1`, bensì la sentinella `tintA = -1.0` (`[0, 0, 0, -1]`) così che `quad.wgsl` la distingua dallo zero non inizializzato; e in `primitive-shaders.test.ts` verificare `max(tintA, 0.0)` in `quad_shade`.

- [x] **Step 2: Run test to verify it fails**

Run: `npx --prefix ts vitest run --root ts src/entity-handle.test.ts src/render/primitive-shaders.test.ts`  
Expected: FAIL — `EntityHandle` scrive `[0, 0, 0, 0]` e `quad_shade` non clampa `tintA`.

- [x] **Step 3: Implement fix in `ts/src/entity-handle.ts` and `ts/src/shaders/primitives/quad.wgsl:60-68`**

In `EntityHandle` (`tint` / `alpha` flush verso `SetPrimParams1`): se `_tintR === 0 && _tintG === 0 && _tintB === 0 && _tintA === 0`, inviare `a = -1.0` sul wire. In `quad.wgsl:65`: `let tint = select(vec4f(1.0), vec4f(tintR, tintG, tintB, max(tintA, 0.0)), hasTint);`.

- [x] **Step 4: Verify GREEN + mutation argument**

Run: `npx --prefix ts vitest run --root ts src/entity-handle.test.ts src/render/primitive-shaders.test.ts && node scripts/validate-wgsl-naga.mjs`  
*Mutation argument:* rimuovendo la sentinella `-1.0` o `max(tintA, 0.0)`, `quad_shade` tratta `(0,0,0,0)` come `hasTint == false` e disegna bianco opaco `(1,1,1,1)` invece di nero trasparente.

- [x] **Step 5: Commit**

```bash
git add ts/src/shaders/primitives/quad.wgsl ts/src/entity-handle.ts ts/src/entity-handle.test.ts ts/src/render/primitive-shaders.test.ts
git commit -m "fix(c0): distingue tint (0,0,0,0) esplicito dal default non impostato su Quad"
```

---

## Batch `C0.2` — Camera, HiDPI DPR Picking, Input & Debug Plugins

### Task 5: Fix `CameraAPI.zoom()` (`near`/`far`) & `Hyperion.resize()` (proiezione custom + repaint in pausa)

**Files:**
- Modify: `ts/src/camera-api.ts:3-56`, `ts/src/hyperion.ts:856-874`
- Test: `ts/src/camera-api.test.ts`, `ts/src/hyperion.test.ts`

- [x] **Step 1: Write the failing tests**

In `ts/src/camera-api.test.ts`:
1. Chiamare `cam.setOrthographic(800, 600, -50, 50)` poi `cam.zoom(2)` → verificare che i piani `near`/`far` nella matrice `viewProjection` restino `(-50, 50)` e non tornino a `(-1, 1000)`.
In `ts/src/hyperion.test.ts`:
2. Chiamare `engine.cam.setOrthographic(1280, 720, -10, 500)` e poi `engine.resize(1920, 1080)` → verificare che l'altezza mondo custom (`720`) e `near`/`far` siano preservati (scalando la larghezza per il nuovo aspect `1920/1080`), mentre senza `setOrthographic` custom resti `20 * aspect × 20`; inoltre chiamare `engine.resize(...)` a loop in pausa in Mode B/C deve invocare `renderer.render(...)` una volta.

- [x] **Step 2: Run tests to verify they fail**

Run: `npx --prefix ts vitest run --root ts src/camera-api.test.ts src/hyperion.test.ts`  
Expected: FAIL su entrambe le asserzioni.

- [x] **Step 3: Implement fix in `ts/src/camera-api.ts` and `ts/src/hyperion.ts`**

1. In `CameraAPI`: aggiungere `private _near = -1`, `private _far = 1000`, `private _customOrtho = false` (e getter `hasCustomOrtho`, `orthoHeight`, `near`, `far`). `setOrthographic(width, height, near = -1, far = 1000)` salva `_near`, `_far`, `_customOrtho = true`; aggiungere metodo interno `applyDefaultOrthographic(width, height)` per il default di `resize()` che non imposta `_customOrtho`, e se `_customOrtho` è true al `resize()`, scalare solo `_width = _height * aspect` mantenendo `_height`, `_near`, `_far` e `_zoom`.
2. In `Hyperion.resize(width, height)`: usare `hasCustomOrtho ? setOrthographic(height * aspect, height, near, far) : applyDefaultOrthographic(20 * aspect, 20)`. Se `this.renderer && this.loop.paused && this.bridge.latestRenderState`, schedulare/eseguire un repaint pulito del frame.

- [x] **Step 4: Verify GREEN + mutation argument**

Run: `npx --prefix ts vitest run --root ts src/camera-api.test.ts src/hyperion.test.ts`  
*Mutation argument:* togliendo `_near`/`_far` da `CameraAPI` o rimuovendo `hasCustomOrtho` in `resize()`, entrambi i test falliscono immediatamente verificando il reset della proiezione.

- [x] **Step 5: Commit**

```bash
git add ts/src/camera-api.ts ts/src/camera-api.test.ts ts/src/hyperion.ts ts/src/hyperion.test.ts
git commit -m "fix(c0): preserva near/far e proiezione custom su zoom e resize della camera"
```

---

### Task 6: Fix HiDPI DPR mismatch tra `InputManager` e `picking.hitTest()` + guard `devicePixelRatio`

**Files:**
- Modify: `ts/src/hyperion.ts:118-133, 553-569, 856-874`, `ts/src/worker-bridge.ts:619`
- Test: `ts/src/hyperion.test.ts`, `ts/src/worker-bridge.test.ts`

- [x] **Step 1: Write the failing test**

In `ts/src/hyperion.test.ts`: simulare un canvas con `clientWidth = 400, clientHeight = 300`, `width = 800, height = 600` (`dpr = 2`), un'entità centrata al mondo `(0, 0)` (corrispondente al centro canvas CSS `(200, 150)`), chiamare `engine.picking.hitTest(200, 150)` (le coordinate CSS esatte fornite da `InputManager.pointerX/Y` e `onClick`) → deve colpire l'entità; chiamare `hitTest(400, 300)` deve risultare fuori centro sul DPR 2 (mantenendo backward-compatibilità per mock canvas senza `clientWidth > 0`, dove CSS == backing store).

- [x] **Step 2: Run test to verify it fails**

Run: `npx --prefix ts vitest run --root ts src/hyperion.test.ts`  
Expected: FAIL — `hitTest(200, 150)` viene diviso per `(800, 600)` invece di `(400, 300)`, mancando l'entità al centro.

- [x] **Step 3: Implement fix in `ts/src/hyperion.ts` and `ts/src/worker-bridge.ts:619`**

In `Hyperion.picking.hitTest(cssX, cssY)`: leggere le dimensioni CSS live del canvas (`canvas.clientWidth > 0 && canvas.clientHeight > 0 ? { w: canvas.clientWidth, h: canvas.clientHeight } : { w: this.viewportWidth, h: this.viewportHeight }`) così `hitTest(x, y)` opera nello stesso spazio CSS di `InputManager.pointerX/Y` e `onClick`, scalando correttamente anche quando `dpr !== 1`. In `ts/src/worker-bridge.ts:619`: sostituire `window.devicePixelRatio` con `typeof window !== 'undefined' ? (window.devicePixelRatio || 1) : 1`.

- [x] **Step 4: Verify GREEN + mutation argument**

Run: `npx --prefix ts vitest run --root ts src/hyperion.test.ts src/worker-bridge.test.ts`  
*Mutation argument:* passando direttamente `this.viewportWidth`/`this.viewportHeight` quando `clientWidth` è la metà (`dpr = 2`), `hitTest(200, 150)` mappa a NDC `(-0.5, +0.5)` anziché `(0, 0)` e fallisce il test.

- [x] **Step 5: Commit**

```bash
git add ts/src/hyperion.ts ts/src/worker-bridge.ts ts/src/hyperion.test.ts ts/src/worker-bridge.test.ts
git commit -m "fix(c0): allinea coordinate CSS HiDPI tra InputManager e picking.hitTest"
```

---

### Task 7: Fix `InputManager` (tasti incastrati su `blur`/`visibilitychange`/`pointercancel`, `ke.repeat`, `onClick` vs drag, `deltaMode`, focus)

**Files:**
- Modify: `ts/src/input-manager.ts:14-295`, `ts/src/hyperion.ts:345`
- Test: `ts/src/input-manager.test.ts`

- [x] **Step 1: Write the failing tests**

In `ts/src/input-manager.test.ts`:
1. `keydown('KeyA')` con `repeat: true` non deve ri-scatenare `onKey('KeyA')`.
2. `keydown('KeyW')` + `pointerdown(0, 10, 10)` seguiti da evento `blur` (o `visibilitychange` `hidden` o `pointercancel`) devono svuotare `isKeyDown('KeyW') === false` e `isPointerDown(0) === false`.
3. `pointerdown(0, 10, 10)` -> `pointermove(150, 10)` -> `pointerup(0, 150, 10)` (drag > 6 px) NON deve invocare `onClick`; `pointerup` senza previo `pointerdown` sullo stesso `button` NON deve invocare `onClick`.
4. `wheel` con `deltaMode = 1` (`DOM_DELTA_LINE`) deve scalare i delta (`×16`); `detach()` deve ripristinare gli attributi `tabindex`/`style.outline` originali se modificati da `attach(target, { autoFocus: false })`.

- [x] **Step 2: Run test to verify it fails**

Run: `npx --prefix ts vitest run --root ts src/input-manager.test.ts`  
Expected: FAIL su tutti i 4 nuovi scenari.

- [x] **Step 3: Implement fix in `ts/src/input-manager.ts` and `ts/src/hyperion.ts`**

1. Aggiungere `AttachOptions { autoFocus?: boolean; preventWheelDefault?: boolean; clickDragThresholdPx?: number }` (con `autoFocus = false` di default da `Hyperion.create()` o `tabindex="0"` ripristinabile al `detach()` senza `target.style.outline = 'none'` forzato né `target.focus()` ruba-focus sull'init).
2. `onDomKeyDown`: `if (ke.repeat) return;`.
3. Registrare `pointercancel`, `pointerleave`, `window.blur`, `document.visibilitychange` (`hidden`) per invocare `clearHeldInputs()` (`keysDown.clear(); buttonsDown.clear(); pointerDownOrigin.clear();`).
4. `handlePointerDown`: registrare origine `(x, y)` per `button` in `pointerDownOrigin: Map<number, [number, number]>`; `handlePointerUp`: emettere `clickCallbacks` solo se `pointerDownOrigin.has(button)` e `hypot(x - ox, y - oy) <= clickDragThresholdPx` (default `6`).
5. `onDomWheel`: normalizzare `deltaX`/`deltaY` con `deltaMode === 1 ? 16 : deltaMode === 2 ? 800 : 1`.

- [x] **Step 4: Verify GREEN + mutation argument**

Run: `npx --prefix ts vitest run --root ts src/input-manager.test.ts`  
*Mutation argument:* togliendo il controllo `ke.repeat`, `pointerDownOrigin` o il listener `blur`, ciascun test corrispondente torna rosso in modo deterministico.

- [x] **Step 5: Commit**

```bash
git add ts/src/input-manager.ts ts/src/input-manager.test.ts ts/src/hyperion.ts
git commit -m "fix(c0): elimina stuck-key, repeat spam, falsi click da drag e focus forzato in InputManager"
```

---

### Task 8: Fix `SpatialGrid.rebuild()` (`f32::MAX` luci) & `BoundsVisualizerPass` (`Light2D`/`Hidden` + cleanup Mode A)

**Files:**
- Modify: `ts/src/spatial-grid.ts:89-138`, `ts/src/debug/bounds-visualizer.ts:31-73, 127-130`, `ts/src/render-worker-runtime.ts:126-149, 162-164`
- Test: `ts/src/spatial-grid.test.ts`, `ts/src/debug/bounds-visualizer.test.ts`, `ts/src/render-worker-runtime.test.ts`

- [x] **Step 1: Write the failing tests**

1. `ts/src/spatial-grid.test.ts`: inserire un'entità con `r = 3.4028235e38` (`f32::MAX`, tipica luce direzionale/globale) + un quad normale a `(0, 0, 0, 1)` → `grid.rebuild(...)` e `grid.query(0, 0)` non devono generare `NaN`/`Infinity` e devono trovare il quad normale.
2. `ts/src/debug/bounds-visualizer.test.ts`: `generateFromBounds(bounds, count, renderMeta)` deve saltare entità `Hidden` (bit 7), `Light2D` (`primType === 6`) e raggi non finiti / `> 1e15`.
3. `ts/src/render-worker-runtime.test.ts`: disabilitare `'bounds-visualizer'` o `'physics-debug'` in Mode A deve chiamare `removePass` + `destroy()`, e ri-abilitare con nuovo `maxItems` deve ricreare il pass.

- [x] **Step 2: Run tests to verify they fail**

Run: `npx --prefix ts vitest run --root ts src/spatial-grid.test.ts src/debug/bounds-visualizer.test.ts src/render-worker-runtime.test.ts`  
Expected: FAIL su luci `f32::MAX` e pass mai rimosso in `render-worker-runtime`.

- [x] **Step 3: Implement fix in `ts/src/spatial-grid.ts`, `ts/src/debug/bounds-visualizer.ts`, `ts/src/render-worker-runtime.ts`**

1. Costante condivisa `MAX_FINITE_BOUND_RADIUS = 1e15` (`!Number.isFinite(r) || r <= 0 || r > MAX_FINITE_BOUND_RADIUS` skippato, più skip `primType === 6 || hidden` quando `renderMeta` è passato).
2. `BoundsVisualizerPass.generateFromBounds(bounds, entityCount, renderMeta?)` riceve `views.renderMeta` dal plugin e `state.renderMeta` in `render-worker-runtime.ts:163`.
3. `syncDebugOverlays()` in `render-worker-runtime.ts`: quando `enabled === false`, chiamare `renderer.removePass(name)`, `pass.destroy()`, e azzerare il riferimento (`physicsDebugPass = null` / `boundsVisualizerPass = null`).

- [x] **Step 4: Verify GREEN + mutation argument**

Run: `npx --prefix ts vitest run --root ts src/spatial-grid.test.ts src/debug/bounds-visualizer.test.ts src/render-worker-runtime.test.ts`  
*Mutation argument:* senza il filtro su `r > 1e15` / `Light2D`, `SpatialGrid` calcola `Infinity * 0 = NaN` in `cellMinX` e il test fallisce immediatamente.

- [x] **Step 5: Commit**

```bash
git add ts/src/spatial-grid.ts ts/src/spatial-grid.test.ts ts/src/debug/bounds-visualizer.ts ts/src/debug/bounds-visualizer.test.ts ts/src/render-worker-runtime.ts ts/src/render-worker-runtime.test.ts
git commit -m "fix(c0): protegge SpatialGrid e BoundsVisualizer da luci f32::MAX e distrugge overlay Mode A"
```

---

### Task 9: Fix `debugCameraPlugin` (zoom rotella, speed, cache posizione stantia)

**Files:**
- Modify: `ts/src/debug/debug-camera.ts:5-67`
- Test: `ts/src/debug/debug-camera.test.ts`

- [x] **Step 1: Write the failing tests**

In `ts/src/debug/debug-camera.test.ts`:
1. Emettere uno scroll standard DOM `dy = +100` con opzioni di default → `zoomLevel` deve rimanere nell'intervallo ragionevole `(0.5, 1.0)` (non collassare al minimo `0.01`).
2. Spostare la camera dall'esterno (`engine.cam.position(50, -30, 0)`) dopo `install()` e poi premere `KeyD` per `1s` → `cam.x` deve partire da `50` (non teletrasportarsi indietro a `0`), e lo spostamento deve scalare con `1 / zoomLevel`.

- [x] **Step 2: Run test to verify it fails**

Run: `npx --prefix ts vitest run --root ts src/debug/debug-camera.test.ts`  
Expected: FAIL — `zoomLevel` diventa `0.01` e `cam.x` torna vicino a `0`.

- [x] **Step 3: Implement fix in `ts/src/debug/debug-camera.ts`**

Impostare default `moveSpeed = 10` e `zoomSpeed = 0.001` (con formula esponenziale `engine.cam.zoom(engine.cam.zoomLevel * Math.exp(-dy * zoomSpeed))` clampata), e calcolare `engine.cam.position(engine.cam.x + dx / zoom, engine.cam.y + dy / zoom, 0)` leggendo sempre `engine.cam.x`/`y` live anziché `camX`/`camY` copiati all'install (aggiornando eventuali test esistenti in `debug-camera.test.ts` che assumono il vecchio default `moveSpeed = 300`).

- [x] **Step 4: Verify GREEN + mutation argument**

Run: `npx --prefix ts vitest run --root ts src/debug/debug-camera.test.ts`  
*Mutation argument:* ripristinando `1 - dy * 0.1` o la cache `camX/camY`, uno scroll di `deltaY = 100` ricade a `0.01` e `cam.x` ignora lo spostamento esterno.

- [x] **Step 5: Commit**

```bash
git add ts/src/debug/debug-camera.ts ts/src/debug/debug-camera.test.ts
git commit -m "fix(c0): corregge scala zoom rotella, pan e posizione live in debugCameraPlugin"
```

---

## Batch `C0.3` — Concorrenza Mode A, `SharedRenderState`, `GameLoop` & `device.lost`

### Task 10: Fix `SharedRenderState` (triple-buffer + seqlock atomico + sentinella unsigned)

**Files:**
- Modify: `ts/src/shared-render-state.ts:1-529`
- Test: `ts/src/shared-render-state.test.ts`

- [x] **Step 1: Write the failing tests**

In `ts/src/shared-render-state.test.ts`:
1. `encodeOptionalU32(0x80000001)` seguito da `decodeOptionalU32` deve restituire `0x80000001` (oggi ritorna `NaN`!), mentre la sentinella mancante (`NaN`/`undefined`) deve restituire `NaN`.
2. Con 3 bank e reader che trattiene i dati del frame `S`, il writer che scrive `S+1` e `S+2` non deve sovrascrivere il bank `active` letto al frame `S` prima che cambi il reader o deve esporre letture consistenti verificate da `HDR_SEQ` (ordine atomico: dati + `HDR_ACTIVE_BANK` scritti PRIMA di `Atomics.add(HDR_SEQ, 1)`).
3. `growFor` marca il vecchio SAB con flag `SUPERSEDED` in header così un reader residuo sa di dover attendere il nuovo SAB.

- [x] **Step 2: Run test to verify it fails**

Run: `npx --prefix ts vitest run --root ts src/shared-render-state.test.ts`  
Expected: FAIL su `0x80000001` (`NaN`) e contesa 3-tick.

- [x] **Step 3: Implement fix in `ts/src/shared-render-state.ts`**

1. Usare `MISSING_U32_SENTINEL = 0xFFFFFFFF` in `encodeOptionalU32`/`decodeOptionalU32` (lavorando in unsigned `>>> 0`, nessuna conversione `raw < 0`).
2. Estendere `NUM_BANKS = 3` (triple buffering): writer seleziona `(activeBank + 1) % 3` (saltando l'eventuale `HDR_READER_BANK` tenuto in lettura atomica dal Main Thread!), scrive tutte le colonne, esegue `Atomics.store(header, HDR_ACTIVE_BANK, nextBank)` e **solo alla fine** `Atomics.add(header, HDR_SEQ, 1)` (release fence). Reader esegue retry loop se `seq1 !== seq2` leggendo `HDR_ACTIVE_BANK` *dopo* `HDR_SEQ` e registrando `HDR_READER_BANK` prima di esportare le view del bank attivo.

- [x] **Step 4: Verify GREEN + mutation argument**

Run: `npx --prefix ts vitest run --root ts src/shared-render-state.test.ts`  
*Mutation argument:* invertendo nuovamente `HDR_ACTIVE_BANK` dopo `HDR_SEQ` o riducendo i bank a 2 senza protezione `HDR_READER_BANK`, il test di contesa multi-tick rileva corruzione o mismatch.

- [x] **Step 5: Commit**

```bash
git add ts/src/shared-render-state.ts ts/src/shared-render-state.test.ts
git commit -m "fix(c0): triple-buffering con seqlock atomico e sentinella u32 in SharedRenderState"
```

---

### Task 11: Fix errore esplicito WebGPU / remount React `StrictMode` (`WebGpuUnavailableError`)

**Files:**
- Modify: `ts/src/types.ts:110-173`, `ts/src/hyperion.ts:249-347, 840-898`, `ts/src/index.ts`
- Test: `ts/src/hyperion.test.ts`

- [x] **Step 1: Write the failing tests**

In `ts/src/hyperion.test.ts`:
1. `Hyperion.create({ canvas })` quando `navigator.gpu` manca o `createRenderer` lancia (es. `InvalidStateError` su canvas già trasferito da React `StrictMode`) deve **rifiutare** con `WebGpuUnavailableError` anziché restituire silenziosamente `renderer === null`.
2. `Hyperion.create({ canvas, headless: true })` in ambiente privo di WebGPU deve riuscire esplicitamente con `engine.hasRenderer === false`.

- [x] **Step 2: Run test to verify it fails**

Run: `npx --prefix ts vitest run --root ts src/hyperion.test.ts`  
Expected: FAIL — `Hyperion.create()` risolve con schermo nero muto.

- [x] **Step 3: Implement fix in `ts/src/types.ts`, `ts/src/hyperion.ts`, `ts/src/index.ts`**

Definire ed esportare `WebGpuUnavailableError` (con campo `reason: 'unsupported' | 'adapter-unavailable' | 'context-failed' | 'canvas-already-transferred'`). Aggiungere `headless?: boolean` in `HyperionConfig` e `get hasRenderer(): boolean` su `Hyperion`. In `Hyperion.create()`: se `rendererOnMain`, verificare `caps.webgpu` e non ingoiare `createRenderer()` quando `config.headless !== true`; distruggere `bridge` in caso di errore prima di rilanciare `WebGpuUnavailableError` (aggiornando eventuali test unitari di `hyperion.test.ts` che creano mock headless senza `headless: true`).

- [x] **Step 4: Verify GREEN + mutation argument**

Run: `npx --prefix ts vitest run --root ts src/hyperion.test.ts`  
*Mutation argument:* ripristinando `catch { renderer = null; }`, entrambi i test `WebGpuUnavailableError` (incluso il caso `InvalidStateError` su doppio mount) falliscono immediatamente.

- [x] **Step 5: Commit**

```bash
git add ts/src/types.ts ts/src/hyperion.ts ts/src/index.ts ts/src/hyperion.test.ts
git commit -m "fix(c0): rifiuta con WebGpuUnavailableError e supporta headless esplicito"
```

---

### Task 12: Fix Mode A `pause()`/`shutdown()` su `RenderWorker`, `deviceLost` in B/C e `.unref()` Supervisor

**Files:**
- Modify: `protocol/protocol.json`, `ts/src/render-worker-protocol.ts`, `ts/src/render-worker-runtime.ts`, `ts/src/worker-bridge.ts:316,501,939-957`, `ts/src/hyperion.ts:840-849`, `ts/src/renderer.ts:362-390, 967`
- Regenerate: `ts/src/protocol.generated.ts`, `crates/hyperion-core/src/protocol_gen.rs` (via `gen:protocol`)
- Test: `ts/src/render-worker-runtime.test.ts`, `ts/src/renderer.test.ts`, `ts/src/worker-bridge.test.ts`

- [x] **Step 1: Write the failing tests**

1. `ts/src/render-worker-runtime.test.ts`: inviare `{ type: 'set-paused', paused: true }` → verificare che `renderFrame` fermi lo scheduling RAF e non chiami `renderer.render(...)` né simuli particelle; inviare `{ type: 'set-paused', paused: false }` → riparte; inviare `{ type: 'shutdown' }` → chiama `renderer.destroy()`.
2. `ts/src/renderer.test.ts`: risolvere `device.lost` (non `'destroyed'`) su un `Renderer` B/C → la successiva chiamata `renderer.render(...)` deve essere un no-op senza chiamare `device.queue.writeBuffer` o `submit`.

- [x] **Step 2: Run tests to verify they fail**

Run: `npx --prefix ts vitest run --root ts src/render-worker-runtime.test.ts src/renderer.test.ts`  
Expected: FAIL — `set-paused`/`shutdown` non esistono e `renderer.render()` sottomette su device perso.

- [x] **Step 3: Implement fix**

1. Aggiungere `'set-paused'` e `'shutdown'` in `protocol/protocol.json` (`renderWorkerProtocol.commands`), eseguire `fnm exec --using=24 npm --prefix ts run gen:protocol`.
2. Aggiornare `RenderWorkerInMessage` (`ts/src/render-worker-protocol.ts`), `render-worker-runtime.ts` (`paused` flag + `cancelFrame`/stop loop su pause + `renderer.destroy()` su `shutdown`), `worker-bridge.ts` (`setPaused(paused)` inoltrato da `Hyperion.pause()`/`resume()`, `shutdown` prima di `terminate()` con micro-attesa/cleanup, `(supervisorInterval as { unref?: () => void }).unref?.()`).
3. In `renderer.ts`: impostare `deviceLost = true` in `wireDeviceLostHandler` (quando non `destroyed`) e ritornare subito all'inizio di `render()` se `deviceLost || destroyed`.

- [x] **Step 4: Verify GREEN + mutation argument**

Run: `npx --prefix ts vitest run --root ts src/render-worker-runtime.test.ts src/renderer.test.ts src/worker-bridge.test.ts && fnm exec --using=24 npm --prefix ts run check:protocol`  
*Mutation argument:* rimuovendo `if (deviceLost || destroyed) return;` in `renderer.render()`, il test su device lost verifica almeno un `queue.submit` dopo la perdita del device e fallisce.

- [x] **Step 5: Commit**

```bash
git add protocol/protocol.json ts/src/protocol.generated.ts crates/hyperion-core/src/protocol_gen.rs ts/src/render-worker-protocol.ts ts/src/render-worker-runtime.ts ts/src/worker-bridge.ts ts/src/hyperion.ts ts/src/renderer.ts ts/src/render-worker-runtime.test.ts ts/src/renderer.test.ts ts/src/worker-bridge.test.ts
git commit -m "fix(c0): propaga pause/shutdown in Mode A e blocca render dopo device.lost in B/C"
```

---

### Task 13: Fix `GameLoop` (`maxDeltaTime`, `pause` RAF, `visibilitychange`, `onError` cablato) & `ParticleSystem` `dt` clamp

**Files:**
- Modify: `ts/src/game-loop.ts:25-205`, `ts/src/hyperion.ts:184, 840-849`, `ts/src/types.ts`, `ts/src/particle-system.ts:307-334`
- Test: `ts/src/game-loop.test.ts`, `ts/src/particle-system.test.ts`, `ts/src/hyperion.test.ts`

- [x] **Step 1: Write the failing tests**

1. `ts/src/game-loop.test.ts`: simulare salto di `now` di `600_000 ms` (10 min su tab nascosto) → `tickFn` e hook devono ricevere `dt <= 0.1` (`maxDeltaTime`), non `600`; chiamare `loop.pause()` deve invocare `cancelAnimationFrame` senza riarmare RAF finché non si chiama `loop.resume()`.
2. `ts/src/particle-system.test.ts`: chiamare `update(..., dt = 600)` con `emissionRate = 1000, maxParticles = 500` → workgroup di spawn `Math.ceil(spawnCount / 64)` non deve mai superare `Math.ceil(maxParticles / 64)` (clamp `dt <= 0.1` e `spawnCount <= maxParticles`).
3. `ts/src/hyperion.test.ts`: passare `onError` in `HyperionConfig` → un errore dentro `tick()` deve invocare `config.onError`.

- [x] **Step 2: Run tests to verify they fail**

Run: `npx --prefix ts vitest run --root ts src/game-loop.test.ts src/particle-system.test.ts src/hyperion.test.ts`  
Expected: FAIL sui 3 punti.

- [x] **Step 3: Implement fix**

1. `GameLoop`: opzioni `{ maxDeltaTime?: number; onPauseFrame?: ... }` (default `maxDeltaTime = 0.1`), clamp `dt = Math.max(0, Math.min(rawDt, this.maxDeltaTime))`, cancellare `rafId` in `pause()` e riarmare in `resume()` con `lastTime = -1`, ascoltare `document.visibilitychange` (`hidden` -> `lastTime = -1`), espone `onError` in `HyperionConfig` e lo passa in `new GameLoop((dt) => this.tick(dt), config.onError)`.
2. `Hyperion.pause()`: chiamare `this.inputManager.resetFrame()` per non accumulare scroll mentre in pausa.
3. `ParticleSystem.update()`: clampare `dt = Math.max(0, Math.min(dt, 0.1))` e `const spawnCount = Math.min(state.config.maxParticles, Math.floor(state.spawnAccumulator));`.

- [x] **Step 4: Verify GREEN + mutation argument**

Run: `npx --prefix ts vitest run --root ts src/game-loop.test.ts src/particle-system.test.ts src/hyperion.test.ts`  
*Mutation argument:* togliendo il clamp `maxDeltaTime` o il cap su `spawnCount`, il test con `dt = 600` propaga `600` e fallisce immediatamente.

- [x] **Step 5: Commit**

```bash
git add ts/src/game-loop.ts ts/src/hyperion.ts ts/src/types.ts ts/src/particle-system.ts ts/src/game-loop.test.ts ts/src/particle-system.test.ts ts/src/hyperion.test.ts
git commit -m "fix(c0): clamp dt su tab-switch, ferma RAF in pausa e cabla onError su GameLoop"
```

---

## Batch `C0.4` — Rust Core, Gerarchia, `compact()` & Fisica Live Bugs

### Task 14: Fix `ApplyForce` (`ResetForces` + `AddTorque`) & forze/impulsi su corpi pending

**Files:**
- Modify: `protocol/protocol.json`, `crates/hyperion-core/src/{physics.rs,physics_commands.rs}`, `ts/src/{backpressure.ts,entity-handle.ts}`
- Regenerate: `crates/hyperion-core/src/protocol_gen.rs`, `ts/src/protocol.generated.ts`, `ts/src/physics-exports.ts`
- Test: `crates/hyperion-core/tests/verify_physics.rs`, `ts/src/backpressure.test.ts`, `ts/src/entity-handle.test.ts`

- [x] **Step 1: Write the failing tests**

In `crates/hyperion-core/tests/verify_physics.rs`:
1. Spawner con `CreateRigidBody(Dynamic)` + `CreateCollider` + `ApplyImpulse(10, 0)` **nello stesso frame** → al tick 1 il corpo deve avere velocità `vx > 0` (oggi l'impulso è scartato).
2. Applicare `ApplyForce(10, 0)` per 5 tick, poi `ResetForces` → la velocità non deve più accelerare (oggi continua ad accelerare per sempre); testare anche `AddTorque(5.0)` vs `ApplyTorque` (impulso).

- [x] **Step 2: Run tests to verify they fail**

Run: `cargo test -p hyperion-core --features physics-2d --test verify_physics`  
Expected: FAIL su pending impulse e `ResetForces`.

- [x] **Step 3: Implement fix**

1. In `protocol/protocol.json`: aggiungere `{ "id": 60, "name": "ResetForces", "payloadBytes": 0, "engineLevel": false, "physicsOnly": true, "coalescing": "none" }` e `{ "id": 61, "name": "AddTorque", "payloadBytes": 4, "engineLevel": false, "physicsOnly": true, "coalescing": "none" }`, eseguire `fnm exec --using=24 npm --prefix ts run gen:protocol`.
2. In `crates/hyperion-core/src/physics.rs` (`PendingRigidBody` o coda `pending_body_forces: BTreeMap<u32, PendingBodyForces>`): registrare forze/impulsi/coppie/reset accodati prima di Pass 1 e applicarli a fine Pass 2 (dopo creazione corpo e collider così la massa è nota!).
3. In `crates/hyperion-core/src/physics_commands.rs`: gestire `ResetForces` (`rb.reset_forces(true); rb.reset_torques(true);`), `AddTorque` (`rb.add_torque(t, true);`), instradare `ApplyForce`/`ApplyImpulse`/`ApplyTorque`/`AddTorque`/`ResetForces` quando `body_handles.get(&id)` è `None` verso la coda pending.
4. In `ts/src/backpressure.ts` & `ts/src/entity-handle.ts`: esporre `.resetForces()`, `.addTorque(t)` e `.applyTorqueImpulse(t)` (mantenendo `.applyTorque()` per compatibilità con JSDoc corretto).

- [x] **Step 4: Verify GREEN + mutation argument**

Run: `cargo test -p hyperion-core --features physics-2d && npx --prefix ts vitest run --root ts src/backpressure.test.ts src/entity-handle.test.ts && fnm exec --using=24 npm --prefix ts run check:protocol`  
*Mutation argument:* lasciando `_ => {}` in `stage_pending_body_param`, un proiettile spawnato + spinto nello stesso tick resta fermo a `vx == 0` e il nuovo test Rust fallisce.

- [x] **Step 5: Commit**

```bash
git add protocol/protocol.json crates/hyperion-core/src/protocol_gen.rs crates/hyperion-core/src/physics.rs crates/hyperion-core/src/physics_commands.rs crates/hyperion-core/tests/verify_physics.rs ts/src/protocol.generated.ts ts/src/physics-exports.ts ts/src/backpressure.ts ts/src/entity-handle.ts ts/src/backpressure.test.ts ts/src/entity-handle.test.ts
git commit -m "fix(c0): aggiunge ResetForces/AddTorque e applica forze su corpi pending"
```

---

### Task 15: Fix Character Controller `collision_groups`, leak `pending_joint_overrides`, validazioni query & snapshot

**Files:**
- Modify: `crates/hyperion-core/src/physics.rs:597-700, 802-818, 883-945, 975-993, 1489-1564`, `crates/hyperion-core/src/engine/snapshot.rs:298-358`
- Test: `crates/hyperion-core/tests/verify_physics.rs`, `crates/hyperion-core/tests/verify_snapshot.rs`

- [x] **Step 1: Write the failing tests**

1. In `verify_physics.rs`: character controller con `collision_groups(0x0001, 0x0002)` e un muro nel gruppo `0x0004` → `move_shape` deve attraversare il muro del gruppo `0x0004` (oggi collide perché `QueryFilter` ignora `collision_groups`).
2. Creare un joint con un'entità mancante + `SetJointMotor` → verificare che `pending_joint_overrides` venga svuotato e non resti in leak.
3. Chiamare `raycast` con `ox = NaN` / `max_toi = -1.0` e `overlap_aabb` con `min_x > max_x` / `overlap_circle` con `radius = NaN` → devono restituire `-1` / `0` senza panic.
4. Passare un payload corrotto con float `NaN` in `snapshot_restore` → deve restituire `false` lasciando integro lo stato precedente.

- [x] **Step 2: Run tests to verify they fail**

Run: `cargo test -p hyperion-core --features "physics-2d dev-tools" --test verify_physics --test verify_snapshot`  
Expected: FAIL sul character controller che collide col gruppo escluso, leak `pending_joint_overrides` e `snapshot_restore` con `NaN`.

- [x] **Step 3: Implement fix in `crates/hyperion-core/src/physics.rs` and `crates/hyperion-core/src/engine/snapshot.rs`**

1. Pass 5 (`physics.rs:983`): `.groups(collider.collision_groups())`.
2. Pass 4 (`physics.rs:883-889`): rimuovere `pending_joint_overrides.remove(&pending.joint_id)` prima di `continue` se uno dei corpi manca.
3. Query validation (`physics.rs:597-700`): controllare `ox.is_finite() && oy.is_finite() && max_toi >= 0.0` in `raycast_filtered`; finiteness + `min_x <= max_x && min_y <= max_y` in `overlap_aabb_filtered`; finiteness + `radius > 0.0` in `overlap_circle_filtered`.
4. `CreateCollider` orfano (`physics.rs:805`): `store.entity_map.note_rejected_id()` se `body_handles.get(&ext_id)` è `None` (passando `&mut store` o restituendo conteggio).
5. `removed_colliders`: purgare subito in `despawn_physics_cleanup` se la simulazione è ferma/oltre cap, e validare `.is_finite()` / dimensioni > 0 su tutti i float letti in `snapshot.rs` e `restore_physics`.

- [x] **Step 4: Verify GREEN + mutation argument**

Run: `cargo test -p hyperion-core --all-features --test verify_physics --test verify_snapshot`  
*Mutation argument:* rimuovendo `.groups(collider.collision_groups())` da Pass 5, il character controller si ferma contro il muro del gruppo `0x0004` e il test fallisce.

- [x] **Step 5: Commit**

```bash
git add crates/hyperion-core/src/physics.rs crates/hyperion-core/src/engine/snapshot.rs crates/hyperion-core/tests/verify_physics.rs crates/hyperion-core/tests/verify_snapshot.rs
git commit -m "fix(c0): applica collision_groups su CC, chiude leak joint e valida query/snapshot"
```

---

### Task 16: Fix audio listener dead-reckoning (niente volo all'infinito + `dt` reale + opt-out camera)

**Files:**
- Modify: `crates/hyperion-core/src/engine/mod.rs:89-108, 177-240`, `ts/src/hyperion.ts:1140, 1206-1208`, `ts/src/audio-manager.ts`
- Test: `crates/hyperion-core/src/engine/mod.rs`, `ts/src/hyperion.test.ts`

- [x] **Step 1: Write the failing tests**

1. Rust (`engine::tests`): inviare `SetListenerPosition(10, 0, 0)` poi chiamare `engine.update(1.0 / 60.0)` senza altri `SetListenerPosition` per 10 frame → `listener_x` deve restare a `10.0` (non volare a `+600.0`!). Inoltre su frame successivo con `SetListenerPosition(11, 0, 0)` su `dt = 1/120` vs `dt = 1/60`, la derivata velocità usa `last_frame_dt` se disponibile.
2. TS (`hyperion.test.ts`): se l'utente chiama `engine.audio.setListenerPosition(42, 7)` (o `engine.audio.setAutoListenerFollow(false)`), `engine.tick()` non deve più sovrascrivere la posizione con quella della camera.

- [x] **Step 2: Run tests to verify they fail**

Run: `cargo test -p hyperion-core --lib engine && npx --prefix ts vitest run --root ts src/hyperion.test.ts`  
Expected: FAIL — `listener_x` supera `10.0` e `tick()` sovrascrive `(42, 7)`.

- [x] **Step 3: Implement fix in `crates/hyperion-core/src/engine/mod.rs`, `ts/src/audio-manager.ts`, `ts/src/hyperion.ts`**

In `Engine`: tracciare `listener_updated_this_frame: bool` e `last_update_dt: f32`. Se `!listener_updated_this_frame` durante `update()`, azzerare `listener_vel = [0.0; 3]` prima dei `fixed_tick()` (e azzerare il flag a fine `update()`); derivare la velocità con `self.last_update_dt.max(1e-4)`. In `AudioManager`/`Hyperion`: aggiungere `autoFollowCamera` (default `true`; `setListenerPosition` o `setAutoListenerFollow(false)` disattiva la sovrascrittura automatica in `Hyperion.tick()`).

- [x] **Step 4: Verify GREEN + mutation argument**

Run: `cargo test -p hyperion-core --lib engine && npx --prefix ts vitest run --root ts src/hyperion.test.ts`  
*Mutation argument:* senza azzerare `listener_vel` quando il listener è fermo, `fixed_tick()` continua a sommare `vel * FIXED_DT` indefinitamente e `listener_x > 10.5` fa fallire l'asserzione.

- [x] **Step 5: Commit**

```bash
git add crates/hyperion-core/src/engine/mod.rs ts/src/audio-manager.ts ts/src/hyperion.ts ts/src/hyperion.test.ts
git commit -m "fix(c0): arresta deriva infinita dell'audio listener e aggiunge opt-out camera follow"
```

---

### Task 17: Fix bypass profondità gerarchia >64 & `shrink_to_fit()` completo in Rust

**Files:**
- Modify: `crates/hyperion-core/src/store.rs:740-870`, `crates/hyperion-core/src/lib.rs:479-497`, `crates/hyperion-core/src/engine/mod.rs`
- Test: `crates/hyperion-core/tests/verify_hier.rs`, `crates/hyperion-core/src/store.rs`

- [x] **Step 1: Write the failing tests**

1. In `verify_hier.rs`: costruire due catene di profondità `40` e `40`, poi chiamare `set_parent(root_chain_2, leaf_chain_1)` → `set_parent` deve restituire `false` (oggi ritorna `true`, creando profondità `80 > 64`).
2. In `store.rs` tests: dopo `clear()` / `shrink_to_fit()` su una gerarchia da 1000 nodi, verificare che `hier_roots.capacity()`, `hier_children.capacity()`, `hier_stack.capacity()` e `CMD_SCRATCH` dopo `engine_compact_render_state()` non trattengano allocazioni di picco.

- [x] **Step 2: Run tests to verify they fail**

Run: `cargo test -p hyperion-core --test verify_hier --lib store`  
Expected: FAIL su reparent profondità `40 + 40` accettato.

- [x] **Step 3: Implement fix in `crates/hyperion-core/src/store.rs` and `crates/hyperion-core/src/lib.rs`**

In `store.rs`: in `would_create_cycle(child_ext, new_parent_ext)` (rinominabile in `would_violate_hierarchy`), oltre a contare `ancestor_depth` risalendo `new_parent_ext`, calcolare la massima profondità del sottoalbero radicato in `child_ext` (BFS/DFS usando uno stack locale fino al superamento di `MAX_HIERARCHY_DEPTH - ancestor_depth`) e rifiutare se `ancestor_depth + 1 + subtree_depth > MAX_HIERARCHY_DEPTH`. In `clear()` e `shrink_to_fit()` includere `hier_roots`, `hier_children`, `hier_stack`. In `engine_compact_render_state()` in `lib.rs` shrinkare anche `CMD_SCRATCH` a `INITIAL_CMD_SCRATCH_CAP`, `SNAPSHOT_BUF`, `debug_lines` e i container di `HyperionPhysicsWorld` (`physics-2d`).

- [x] **Step 4: Verify GREEN + mutation argument**

Run: `cargo test -p hyperion-core --all-features --test verify_hier --lib store`  
*Mutation argument:* senza il controllo dell'altezza del sottoalbero di `child_ext`, l'unione di due catene da 40 supera 64 senza essere rifiutata e il test fallisce.

- [x] **Step 5: Commit**

```bash
git add crates/hyperion-core/src/store.rs crates/hyperion-core/src/lib.rs crates/hyperion-core/src/engine/mod.rs crates/hyperion-core/tests/verify_hier.rs
git commit -m "fix(c0): blocca reparent oltre profondità 64 e completa shrink_to_fit in Rust"
```

---

### Task 18: Cablare `Hyperion.compact()` verso WASM (`engine_compact_*`) e shrink CPU shadow/SAB

**Files:**
- Modify: `ts/src/hyperion.ts:924-933`, `ts/src/worker-bridge.ts`, `ts/src/engine-worker-runtime.ts`, `ts/src/render-state-shadow.ts`, `ts/src/shared-render-state.ts`
- Test: `ts/src/hyperion.test.ts`, `ts/src/real-wasm.test.ts`, `ts/src/render-state-shadow.test.ts`

- [x] **Step 1: Write the failing tests**

In `ts/src/real-wasm.test.ts` e `ts/src/hyperion.test.ts`:
Spawnare 2000 entità (incluso `extId = 1999`), despawnarle tutte tranne 10 (`extId < 10`), chiamare `engine.compact({ entityMap: true, renderState: true, textures: false })` → verificare che `engine.memoryStats.wasmHeapBytes` / `entityMapCapacity` si riduca effettivamente (via bridge in A/B/C) e che `RenderStateShadow` shrinki se la capacità supera una soglia rispetto a `entityCount`.

- [x] **Step 2: Run tests to verify they fail**

Run: `HYPERION_REQUIRE_REAL_WASM=1 npx --prefix ts vitest run --root ts src/real-wasm.test.ts src/hyperion.test.ts`  
Expected: FAIL — `compact()` non invia alcun comando/chiamata WASM.

- [x] **Step 3: Implement fix across `hyperion.ts`, `worker-bridge.ts`, `engine-worker-runtime.ts`, `render-state-shadow.ts`**

Aggiungere `compactWasm?(opts: { entityMap: boolean; renderState: boolean }): void` su `EngineBridge` (in Mode C chiama direttamente `wasm.engine_compact_entity_map()` / `wasm.engine_compact_render_state()` + `shadow.compact(entityCount)`; in Modes A/B posta `{ type: 'compact', entityMap, renderState }` a `ecsWorker`). Aggiungere `RenderStateShadow.compact(liveCount)` e invocarlo da `Hyperion.compact()`.

- [x] **Step 4: Verify GREEN + mutation argument**

Run: `HYPERION_REQUIRE_REAL_WASM=1 npx --prefix ts vitest run --root ts src/real-wasm.test.ts src/hyperion.test.ts src/render-state-shadow.test.ts`  
*Mutation argument:* commentando la chiamata a `bridge.compactWasm` in `Hyperion.compact()`, `entity_map_capacity` resta ≥ 2000 dopo despawn + compact e il test fallisce.

- [x] **Step 5: Commit**

```bash
git add ts/src/hyperion.ts ts/src/worker-bridge.ts ts/src/engine-worker-runtime.ts ts/src/render-state-shadow.ts ts/src/shared-render-state.ts ts/src/hyperion.test.ts ts/src/real-wasm.test.ts ts/src/render-state-shadow.test.ts
git commit -m "fix(c0): cabla Hyperion.compact() verso WASM e shadow CPU in tutti i modi"
```

---

## Batch `C0.5` — Texture Manager, Mode A Bitmap Fallback, KTX2 & Audio Live Bugs

### Task 19: Fix Mode A bitmap fallback (resize su Main Thread, niente doppio fetch, `loadTiledTexture`, regex KTX2)

**Files:**
- Modify: `ts/src/texture-manager.ts:954-1037`, `ts/src/worker-bridge.ts:777-824`, `ts/src/render-worker-runtime.ts:45, 196-288`, `ts/src/render-worker-protocol.ts`
- Test: `ts/src/render-worker-runtime.test.ts`, `ts/src/worker-bridge.test.ts`, `ts/src/texture-manager.test.ts`

- [x] **Step 1: Write the failing tests**

1. `ts/src/texture-manager.test.ts`: simulare un ambiente senza `createImageBitmap` globale e chiamare `tm.loadTextureFromBitmap('sprite.png', preResizedBitmap, { preserveAspect: true })` con un bitmap già scalato (o con dimensioni esatte passate/autorizzate) -> verificare che `createImageBitmap` non venga mai invocato dentro `loadTextureFromBitmap`.
2. `ts/src/render-worker-runtime.test.ts`: errore KTX2 contenente `"decode"` o `"not supported"` non deve settare `retryWithMainThreadBitmap: true`; `loadTiledTexture` in un worker senza `createImageBitmap` deve chiedere il fallback main-thread invece di fallire subito.

- [x] **Step 2: Run tests to verify they fail**

Run: `npx --prefix ts vitest run --root ts src/texture-manager.test.ts src/render-worker-runtime.test.ts src/worker-bridge.test.ts`  
Expected: FAIL su `createImageBitmap` richiamato nel worker e `retryWithMainThreadBitmap` su KTX2.

- [x] **Step 3: Implement fix**

1. In `worker-bridge.ts`: quando arriva `retryWithMainThreadBitmap`, scaricare una sola volta (o riusare i byte se trasferiti dal worker), calcolare `targetTier` / `targetW` / `targetH` sul Main Thread ed eseguire `createImageBitmap(blob, { resizeWidth, resizeHeight, resizeQuality: 'high' })` direttamente sul Main Thread prima di trasferire il bitmap risultante (+ metadata `origWidth`, `origHeight`) al `RenderWorker`.
2. In `texture-manager.ts`: aggiungere `loadTextureFromPreSizedBitmap(...)` o ramo in `loadTextureFromBitmap` che carica direttamente se le dimensioni soddisfano già il tier o se `typeof createImageBitmap !== 'function'`.
3. Estendere il fallback main-thread bitmap anche a `loadTiledTexture` e limitare `BITMAP_FALLBACK_RE` affinché escluda errori con prefisso/contesto `KTX2`/`Basis`.

- [x] **Step 4: Verify GREEN + mutation argument**

Run: `npx --prefix ts vitest run --root ts src/texture-manager.test.ts src/render-worker-runtime.test.ts src/worker-bridge.test.ts`  
*Mutation argument:* rimuovendo il pre-resize sul Main Thread, `loadTextureFromBitmap` in un worker senza `createImageBitmap` lancia `ReferenceError` e il test fallisce.

- [x] **Step 5: Commit**

```bash
git add ts/src/texture-manager.ts ts/src/worker-bridge.ts ts/src/render-worker-runtime.ts ts/src/render-worker-protocol.ts ts/src/texture-manager.test.ts ts/src/render-worker-runtime.test.ts ts/src/worker-bridge.test.ts
git commit -m "fix(c0): risolve fallback ImageBitmap e tiled texture in Mode A senza createImageBitmap nel worker"
```

---

### Task 20: Fix `TextureManager` (`inFlight` dedup, clear layer riciclati, no doppia decodifica, `loadTextures` concorrente, `BasisTranscoder`, `RemoteTextureMirror`)

**Files:**
- Modify: `ts/src/texture-manager.ts:1050-1495`, `ts/src/hyperion.ts:813-831`, `ts/src/basis-transcoder.ts:74-93`, `ts/src/remote-texture-mirror.ts:30-195`
- Test: `ts/src/texture-manager.test.ts`, `ts/src/hyperion.test.ts`, `ts/src/basis-transcoder.test.ts`, `ts/src/remote-texture-mirror.test.ts`

- [x] **Step 1: Write the failing tests**

1. `texture-manager.test.ts`: chiamare concorrentemente `loadTexture('a.png', { filter: 'linear' })` e `loadTexture('a.png', { filter: 'nearest', mipmaps: true })` → la seconda deve risolvere con bit `nearest` impostato e tier con `mipCount > 1`; inoltre riciclare uno slot da `freeList` e caricarvi un'immagine `preserveAspect` più piccola deve azzerare il rettangolo di padding residuo; una PNG già `256×256` deve chiamare `createImageBitmap` 1 sola volta.
2. `hyperion.test.ts`: `engine.loadTextures(['1.png','2.png','3.png','4.png'], { concurrency: 4 })` deve avviare tutte le 4 fetch in parallelo prima che la prima risolva.
3. `basis-transcoder.test.ts`: se la prima `getInstance()` rigetta, la seconda chiamata deve ritentare `loadAndInit()` anziché rimanere bloccata sulla promise fallita.
4. `remote-texture-mirror.test.ts` + `worker-bridge.test.ts`: un snapshot worker con `stateSeq` più vecchio non deve sovrascrivere un unload più recente; una RPC `loadTexture` che va in timeout e arriva dopo deve emettere `unload-texture` sul worker; `recordLoad` deve aggiornare `mipCount` su upgrade tier.

- [x] **Step 2: Run tests to verify they fail**

Run: `npx --prefix ts vitest run --root ts src/texture-manager.test.ts src/hyperion.test.ts src/basis-transcoder.test.ts src/remote-texture-mirror.test.ts`  
Expected: FAIL su tutti e 4 gli scenari.

- [x] **Step 3: Implement fix**

1. `texture-manager.ts`: applicare `withNearestFilter`/`enableTierMipmaps` anche al ritorno di `inFlight`; azzerare i texel del layer (via buffer zero cached di taglia tier) quando un layer riusato da `freeList` riceve un upload parziale `preserveAspect`; saltare la seconda `createImageBitmap` in `handleImageBitmap` se `orig.width === targetW && orig.height === targetH`.
2. `hyperion.ts:813-831`: implementare pool concorrente a `concurrency` (default `6`, min `1`) in `loadTextures` mantenendo l'ordine dell'array restituito.
3. `basis-transcoder.ts:78`: `BasisTranscoder.initPromise = BasisTranscoder.loadAndInit().catch((err) => { BasisTranscoder.initPromise = null; throw err; });`.
4. `remote-texture-mirror.ts` & `worker-bridge.ts`: introdurre `stateSeq` sugli snapshot worker, tracciare load pendenti per non bloccare `unloadTexture` doppio, inviare `unload-texture` di cleanup su late RPC response dopo timeout, aggiornare `existing.info` quando `mipCount` cresce.

- [x] **Step 4: Verify GREEN + mutation argument**

Run: `npx --prefix ts vitest run --root ts src/texture-manager.test.ts src/hyperion.test.ts src/basis-transcoder.test.ts src/remote-texture-mirror.test.ts`  
*Mutation argument:* togliendo il `.catch` che resetta `initPromise = null` in `BasisTranscoder`, la seconda chiamata post-errore rigetta con lo stesso errore senza mai invocare `loadAndInit`.

- [x] **Step 5: Commit**

```bash
git add ts/src/texture-manager.ts ts/src/hyperion.ts ts/src/basis-transcoder.ts ts/src/remote-texture-mirror.ts ts/src/worker-bridge.ts ts/src/texture-manager.test.ts ts/src/hyperion.test.ts ts/src/basis-transcoder.test.ts ts/src/remote-texture-mirror.test.ts
git commit -m "fix(c0): corregge dedup inFlight, clear freeList, concorrenza loadTextures e RemoteTextureMirror"
```

---

### Task 21: Fix KTX2 direct upload (mip compressi, `rgba8` overflow, NPOT 4×4, validazione 2D & `KTXorientation`)

**Files:**
- Modify: `ts/src/texture-manager.ts:48-51, 368, 1516-1633`, `ts/src/ktx2-parser.ts`
- Test: `ts/src/texture-manager.test.ts`, `ts/src/ktx2-parser.test.ts`

- [x] **Step 1: Write the failing tests**

1. `texture-manager.test.ts`:
   - Caricare un KTX2 BC7 con 4 mip level su GPU BC7 → `writeTexture` deve essere invocato per tutti i 4 mip (oggi ne carica solo 1!).
   - Caricare un KTX2 `R8G8B8A8_UNORM` su GPU con `compressedFormat = 'bc7-rgba-unorm'` → deve allocare nell'**overflow tier** (`overflow = true`) anziché lanciare `does not match tier format`.
   - Caricare un KTX2 `BC3` su GPU `rgba8unorm` → deve lanciare errore formato non compatibile (oggi `formatMatchesTier` lo accetta erroneamente).
   - `mipCopyExtent(100, 1, true)` deve restituire `52` (multiplo di 4 per blocchi 4×4, non `50`), e `rowsPerImage` su formato a blocchi deve valere `Math.ceil(h / 4)`.
2. `ktx2-parser.test.ts`: KTX2 con `layerCount > 1` o `faceCount > 1` o `pixelDepth > 0` deve essere rifiutato (o segnalato), ed esporre eventuale `orientation` letta dai Key/Value pairs.

- [x] **Step 2: Run tests to verify they fail**

Run: `npx --prefix ts vitest run --root ts src/texture-manager.test.ts src/ktx2-parser.test.ts`  
Expected: FAIL su `maxUploadMips == 1`, `R8G8B8A8` su BC7, `BC3` su `rgba8unorm` e `mipCopyExtent(100, 1, true)`.

- [x] **Step 3: Implement fix in `ts/src/texture-manager.ts` and `ts/src/ktx2-parser.ts`**

1. `mipCopyExtent(dim, mip, isCompressed)`: se `isCompressed`, calcolare `const raw = Math.max(1, dim >> mip); return Math.ceil(raw / 4) * 4;`; in `writeTexture` per formati a blocchi passare `rowsPerImage: Math.ceil(h / 4)` e arrotondare al multiplo di 4 anche nel path transcoded (`1541`).
2. Se `isRGBA8` e `this.compressedFormat !== null`, instradare il caricamento su `overflow = true` (`rgba8unorm`), mai sul tier primario compresso.
3. Stringere `formatMatchesTier`: su `rgba8unorm`, accettare solo `isRGBA8` (non `!isBC7 && !isASTC`).
4. Sui tier compressi, allocare la texture con `mipLevelCount = calcMipCount(tierSize)` (o espandere/usare `container.levels.length`) quando si carica KTX2 multi-mip, invece di troncare sempre a `1`.
5. In `ktx2-parser.ts`: validare `layerCount <= 1 && faceCount <= 1 && pixelDepth === 0`, parsare `KTXorientation` da Key/Value Data ed emettere avviso dev se bottom-up (`'ru'`).

- [x] **Step 4: Verify GREEN + mutation argument**

Run: `npx --prefix ts vitest run --root ts src/texture-manager.test.ts src/ktx2-parser.test.ts`  
*Mutation argument:* rimettendo `Math.max(4, dim >> mip)` o il check `!isBC7 && !isASTC`, i test su NPOT 100px e `BC3` tornano rossi istantaneamente.

- [x] **Step 5: Commit**

```bash
git add ts/src/texture-manager.ts ts/src/ktx2-parser.ts ts/src/texture-manager.test.ts ts/src/ktx2-parser.test.ts
git commit -m "fix(c0): corregge mip KTX2 compressi, overflow rgba8, allineamento 4x4 NPOT e parser KTX2"
```

---

### Task 22: Fix `AudioManager`, `SoundRegistry` & `PlaybackEngine` (`resp.ok`, `inFlight`, `loadAll` parallelo, stato pre-init, `SpatialConfig`, fade continuo)

**Files:**
- Modify: `ts/src/audio-manager.ts:19-188`, `ts/src/sound-registry.ts:14-69`, `ts/src/playback-engine.ts:30-158`, `ts/src/types.ts`, `ts/src/hyperion.ts:150`
- Test: `ts/src/audio-manager.test.ts`, `ts/src/sound-registry.test.ts`, `ts/src/playback-engine.test.ts`

- [x] **Step 1: Write the failing tests**

1. `audio-manager.test.ts`: `setMasterVolume(0.3)` e `mute()` chiamati **prima** di `load()`/`play()` devono applicarsi appena `AudioContext` viene creato; `fetch` con status `404` (`ok: false`) deve rigettare prima di chiamare `decodeAudioData`.
2. `sound-registry.test.ts`: due `load('sfx.wav')` concorrenti devono effettuare **1 sola fetch** e restituire lo stesso `SoundHandle`; `loadAll(['a.wav','b.wav'])` deve lanciare entrambe le fetch in parallelo.
3. `playback-engine.test.ts`: `play(buf, { volume: 5, pitch: -2 })` deve clampare `volume` in `[0, 1]` e `pitch >= 0.01`; `applySpatial` a `distance === maxDistance` deve tendere continuamente a `0` (senza salto brusco da `1/11` a `0`).

- [x] **Step 2: Run tests to verify they fail**

Run: `npx --prefix ts vitest run --root ts src/audio-manager.test.ts src/sound-registry.test.ts src/playback-engine.test.ts`  
Expected: FAIL su pre-init volume, `404`, `load` concorrente e clamp `play()`.

- [x] **Step 3: Implement fix**

1. `AudioManager`: memorizzare `pendingMasterVolume = 1`, `pendingMuted = false`, `setSpatialConfig(partial)`, applicarli in `init()`, controllare `if (!resp.ok) throw new Error(...)` nel fetcher; esporre `spatialConfig?: Partial<SpatialConfig>` in `HyperionConfig` inoltrandolo a `new AudioManager({ spatial: config.spatialConfig })`.
2. `SoundRegistry`: aggiungere `inFlight = new Map<string, Promise<SoundHandle>>()` in `load()`, usare `Promise.all` con contatore progress in `loadAll()`.
3. `PlaybackEngine`: clampare `volume` `[0, 1]` e `pitch >= 0.01` in `play()`; in `applySpatial()` moltiplicare per attenuazione che azzera liscio a `maxDistance` (`const edgeFade = Math.max(0, 1 - distance / maxDistance); newGain = (baseVolume / (1 + distance / rolloff)) * edgeFade`).

- [x] **Step 4: Verify GREEN + mutation argument**

Run: `npx --prefix ts vitest run --root ts src/audio-manager.test.ts src/sound-registry.test.ts src/playback-engine.test.ts`  
*Mutation argument:* rimuovendo `inFlight` in `SoundRegistry`, due `load('sfx.wav')` concorrenti incrementano il contatore `fetch` a `2` invece di `1` e il test fallisce.

- [x] **Step 5: Commit**

```bash
git add ts/src/audio-manager.ts ts/src/sound-registry.ts ts/src/playback-engine.ts ts/src/types.ts ts/src/hyperion.ts ts/src/audio-manager.test.ts ts/src/sound-registry.test.ts ts/src/playback-engine.test.ts
git commit -m "fix(c0): corregge audio pre-init, fetch 404, dedup/loadAll parallelo e spatial falloff"
```

---

## Batch `C0.6` — Packaging `__DEV__`, Asset Pipeline Scanner, Hygiene & Doc Drift

### Task 23: Fix `__DEV__` in `build-lib.mjs` / `hyperionVite()` & rimozione leak `vite/client` da `tsconfig.lib.json`

**Files:**
- Modify: `scripts/build-lib.mjs:102-121`, `ts/src/asset-pipeline/vite-plugin.ts:84-102`, `ts/tsconfig.lib.json`, `ts/src/hyperion.ts:412` (controllo `__DEV__`)
- Test: `ts/src/asset-pipeline/vite-plugin.test.ts`, `scripts/smoke-package.mjs`

- [x] **Step 1: Write the failing test**

In `ts/src/asset-pipeline/vite-plugin.test.ts`: verificare che `hyperionVite()` configuri `define.__DEV__` in base alla modalità Vite (`command === 'serve'`) o che `ts/dist-lib/types/` dopo `build:types` non contenga `/// <reference types="vite/client" />` né ambient `declare const __DEV__`, e che `scripts/smoke-package.mjs` verifichi che in prod build `engine.debug` sia `null` (coerente con `__DEV__ === false`) invece di esporre un oggetto con `probe()` che rifiuta sempre.

- [x] **Step 2: Run test to verify it fails**

Run: `npx --prefix ts vitest run --root ts src/asset-pipeline/vite-plugin.test.ts`  
Expected: FAIL — `hyperionVite()` non imposta `__DEV__`.

- [x] **Step 3: Implement fix**

1. Sostituire `'vite-env.d.ts'` in `ts/tsconfig.lib.json` con un file interno minimo di dichiarazione WGSL `?raw` privo di `/// <reference types="vite/client" />`, così i `.d.ts` pubblicati dipendono solo da `@webgpu/types`.
2. In `scripts/build-lib.mjs` (o tramite helper `isDevBuild()` che legge `globalThis.__DEV__ ?? false` in produzione anziché lasciare `undefined` asimmetrico) definire esplicitamente `__DEV__` in modo che `dist-lib` in prod abbia `engine.debug === null`, mentre `hyperionVite()` imposta `define: { __DEV__: env.command === 'serve' }` nei consumer Vite quando importano sorgenti/dev. Verificare con `npm --prefix ts run test:pack-smoke`.

- [x] **Step 4: Verify GREEN + mutation argument**

Run: `npx --prefix ts vitest run --root ts src/asset-pipeline/vite-plugin.test.ts && fnm exec --using=24 npm --prefix ts run test:pack-smoke`  
*Mutation argument:* rimuovendo `define.__DEV__` da `build-lib.mjs` / `hyperionVite`, il smoke check su `dist-lib` rileva `vite/client` nei `.d.ts` o `engine.debug !== null` in produzione e fallisce.

- [x] **Step 5: Commit**

```bash
git add scripts/build-lib.mjs ts/src/asset-pipeline/vite-plugin.ts ts/tsconfig.lib.json ts/src/hyperion.ts ts/src/asset-pipeline/vite-plugin.test.ts scripts/smoke-package.mjs
git commit -m "fix(c0): allinea __DEV__ nel pacchetto dist-lib e rimuove reference vite/client dai .d.ts"
```

---

### Task 24: Fix `asset-pipeline/` (`scanner.ts` ricorsivo & sanitizzazione, `codegen.ts`, `ktx2-node.ts`, `vite-plugin.ts`)

**Files:**
- Modify: `ts/src/asset-pipeline/scanner.ts:1-90`, `ts/src/asset-pipeline/codegen.ts:1-28`, `ts/src/asset-pipeline/ktx2-node.ts:16-38`, `ts/src/asset-pipeline/vite-plugin.ts:15-65`
- Test: `ts/src/asset-pipeline/{scanner,codegen,ktx2-node,vite-plugin}.test.ts`

- [x] **Step 1: Write the failing tests**

1. `scanner.test.ts`: sottodirectory annidate (`enemies/orc.png`), estensione `.gif`, collisione di nomi (`hero-idle.png` + `hero_idle.png`), nomi che iniziano con cifra (`01-bg.png`) o con punti (`bg.v2.png`) → tutti devono produrre identificatori TS validi e unici + path URL relativi corretti.
2. `ktx2-node.test.ts`: un file KTX2 con `vkFormat = 37` (`R8G8B8A8_UNORM`) e `supercompressionScheme = 0` deve restituire `compressed: false` (non `true`).
3. `codegen.test.ts` & `vite-plugin.test.ts`: path contenente apice `'` correttamente escapato, prefisso URL su Windows/relativo (`./public/textures` -> `/textures`), e `hyperionAssets()` su directory mancante non crasha con `ENOENT`.

- [x] **Step 2: Run tests to verify they fail**

Run: `npx --prefix ts vitest run --root ts src/asset-pipeline/`  
Expected: FAIL su ricorsione, identificatori non validi/duplicati, `ktx2-node` hardcoded `true`, ed `ENOENT`.

- [x] **Step 3: Implement fix in `scanner.ts`, `codegen.ts`, `ktx2-node.ts`, `vite-plugin.ts`**

1. `scanner.ts`: aggiungere `.gif`, scansione ricorsiva con `withFileTypes: true`, `toPascalCase` sanitizzato (split su `[^a-zA-Z0-9]+`, prefisso `_` se inizia con cifra) + suffisso di disambiguazione numerico/estensione se due file collidono sullo stesso nome.
2. `ktx2-node.ts`: leggere `vkFormat` (offset `12`) e `supercompressionScheme` (offset `40` in header KTX2) per determinare `compressed = supercompressionScheme !== 0 || (vkFormat !== 37 && vkFormat !== 43)` (R8G8B8A8 UNORM/SRGB).
3. `codegen.ts`: usare `JSON.stringify(entry.path)` invece di `'${entry.path}'`.
4. `vite-plugin.ts`: normalizzare separatori `\` → `/` e `./public/` → `/`, e controllare `existsSync(absTextureDir)` prima di scansionare.

- [x] **Step 4: Verify GREEN + mutation argument**

Run: `npx --prefix ts vitest run --root ts src/asset-pipeline/`  
*Mutation argument:* tornando a `readdirSync` non ricorsivo o `compressed: true` fisso in `ktx2-node.ts`, i relativi test falliscono immediatamente.

- [x] **Step 5: Commit**

```bash
git add ts/src/asset-pipeline/
git commit -m "fix(c0): scansione ricorsiva, identificatori TS validi e metadata KTX2 reali in asset-pipeline"
```

---

### Task 25: Hygiene repository & Riallineamento Doc Drift (`PROJECT_ARCHITECTURE.md`, `AGENTS.md`, `CLAUDE.md`, JSDoc)

**Files:**
- Remove: `phase3-test.png`, `firebase-debug.log` (se tracciati/presenti su disco)
- Modify: `.gitignore`, `PROJECT_ARCHITECTURE.md`, `AGENTS.md`, `CLAUDE.md`, `ts/src/{entity-handle,lighting-api,renderer,hyperion}.ts`, `ts/src/demo/particles.ts`

- [x] **Step 1: Audit exact stale claims & untracked clutter**

Verificare tramite `rg` i residui segnalati dall'audit:
- `.gitignore`: aggiungere `.tokensave/`.
- Rimuovere `phase3-test.png` e `firebase-debug.log` dalla root.
- `PROJECT_ARCHITECTURE.md:11,23,88`: aggiornare a Mode A default su `'auto'` dopo `P8b`.
- `AGENTS.md:3`: aggiornare `hecs` → `HyperionStore` (SoA GPU-native).
- `CLAUDE.md`: aggiornare conteggio file test (`138`), rimuovere `selectKTX2Variant` dall'elenco di `index.ts`, rimuovere claim `.wasm` MIME su `hyperionVite()`, rimuovere righe duplicate/obsolete su `cull-pass.ts`/`forward-pass.ts` (`7 prim / 28 bucket`), aggiornare note Mode A su `DebugProbe`/`TransparentSortProbe`, `bufferScale` in `LightGroupsPass`, `cullMode: 'none'` in `demo/lighting-sprite.ts`, `"milestone 15b"` in `CreateCollider`.
- JSDoc obsoleti in `entity-handle.ts:118-120`, `lighting-api.ts:112-163`, `renderer.ts:224-225,918-925`, `hyperion.ts:730-732`, `demo/particles.ts:38-45`.

- [x] **Step 2: Apply cleanup and doc updates**

Eseguire la pulizia dei file nella root e applicare le correzioni puntuali mantenendo inalterato il resto della documentazione esistente (`AGENTS.md` / guideline integrità commenti).

- [x] **Step 3: Full End-to-End Verification Gate (`C0` Close-out)**

1. `fnm exec --using=24 bash scripts/preflight.sh --full` → deve chiudere `16/16` verde (4 feature-set Rust, `clippy -D warnings`, WASM release + size/export gates, Vitest con `HYPERION_REQUIRE_REAL_WASM=1`, Naga `25/25`, `check:protocol`, `vite build`, `test:pack-smoke`).
2. `/gpu-check` su AMD Phoenix1 (`chrome-devtools-gpu`) con dev server fresco: verificare `?mode=A&bench`, `?mode=B&bench`, `?mode=C&bench`, `?physics&mode=A`, `?physics&mode=B` (tutti i tab verdi, 0 errori JS/WebGPU, nuovi pixel check `line_occluder` lato sinistro e `BoxShadow` circolare sfocato verdi).
3. Chiusura formale su macOS (`27.3` `arm64`, Apple GPU / Metal `apple / metal-3 / 0x0000, subgroups 32-32`): `scripts/preflight.sh --full` (`16/16` PASS) e 6 sessioni `/gpu-check` verdi (`74/3/4/0` in `A`/`auto`/`B`, `75/2/4/0` in `C`, `83/4/4/0` in `?physics` `A`/`B`) registrate in [`docs/plans/assets/2026-12-16-c0-live-bugs-hygiene/README.md`](assets/2026-12-16-c0-live-bugs-hygiene/README.md).

- [x] **Step 4: Commit**

```bash
git add -A
git commit -m "chore(c0): pulizia root repository e riallineamento drift documentale"
```
