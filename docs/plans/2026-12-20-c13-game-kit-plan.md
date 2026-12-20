# Piano Milestone `C13` — Game Kit (`@hyperion/game-kit`)

**Data:** 2026-12-20  
**Branch:** `feat/c13-game-kit` (da `master @ e237a58`)  
**Riferimento roadmap:** [`2026-12-15-competitive-readiness-roadmap.md`](2026-12-15-competitive-readiness-roadmap.md) (§ Ondata 5 — `C13`, righe 226–230)  
**Evidenze e screenshot GPU:** [`assets/2026-12-20-c13-game-kit/README.md`](assets/2026-12-20-c13-game-kit/README.md)

## Obiettivo

Realizzare `@hyperion/game-kit` (`packages/game-kit/`) come pacchetto npm esterno pubblicabile **zero-dipendenze-runtime** costruito esclusivamente sopra l'API pubblica di `hyperion-engine`, coprendo tutti i 6 ambiti della roadmap e validandolo su un vertical slice platformer completo a 60+ fps su GPU WebGPU reale.

## Fasi Completate (TDD RED → GREEN)

1. **`C13.1` — Scaffolding `@hyperion/game-kit` & Parser (`c79dc6a`):**
   - `packages/game-kit/` con 7 entrypoint ESM (`index`, `parsers`, `animation`, `tilemap`, `timing`, `camera`, `skeleton`), `.d.ts`/`.d.ts.map` compilati contro `ts/dist-lib/types/`, `peerDependencies: { "hyperion-engine": "^0.1.0" }`, zero dipendenze runtime.
   - Parser: **Aseprite JSON** (hash/array, `frameTags` con 4 direzioni + `repeat`, `slices`, `layers`), **TexturePacker JSON** (hash/array, `rotated: true`, `trimmed`, `pivot`), **PixiJS & Phaser 3** (incluso MultiAtlas), **BMFont** (`.fnt` testo con stringhe quotate + JSON, `bmfontToFontAtlas`, `layoutBitmapText`, `BitmapText` `Mesh2D` single-draw-call).
   - Script `scripts/build-game-kit.mjs` e `scripts/smoke-game-kit.mjs`.
   - Test: `13/13` passati.

2. **`C13.2` — `SpriteAnimator` & `AnimationStateMachine` (`5a30871`):**
   - Playback `loop`/`once`/`reverse`/`pingpong`/`pingpong_reverse`, durate variabili, `repeat` finito, eventi frame intermedi anche su `dt` elevati, `flipX`/`flipY`, compensazione frame ruotati/trimmed.
   - State machine dichiarativa con parametri numerici/booleani/trigger auto-consumati, priorità, wildcard `'*'`, `hasExitTime`/`exitTime`, hook `onEnter`/`onExit`.
   - Helper `clipsFromAtlas`, `clipFromFrameNames`, `clipFromGrid`.
   - Test: `5/5` passati.

3. **`C13.3` — GPU `ChunkedTilemap` (Tiled/LDtk, Parallax, Collider `Compound`/`Polyline`/`Boxes`, Occluder) (`adc5be7`, `914851f`):**
   - Parser **Tiled `.tmj`** (CSV/array/base64 uncompressed, `infinite: true` chunks, `group` annidati con parallax/offset/opacity, multi-tileset, flip H/V/D, animazioni, object layers Y-up) e **LDtk `.ldtk`** (`IntGrid`, `Tiles`, `AutoLayer`, `Entities`, flip, parallax).
   - `mergeSolidRects` (greedy 2D), `traceGridContours` (loop chiusi semplificati per isole e fori), `encodeCompoundBoxes` (batch ≤ 64 × 24 B matching `physics_ext.rs`), `encodePolyline` (8 B/vertice).
   - `ChunkedTilemap`: chunk GPU `Mesh2D` con UV `v = 1 - imgV`, `boundingRadius`, frustum culling, parallax, tile animati, `setTile()` dirty rebuild, collider `compound`/`polyline`/`boxes` e shadow occluder (`visible(true)`, `castsShadow(true)`, `depthOffset`).
   - Test: `9/9` passati (incluso test di integrazione WASM reale `physics-2d` che arresta un corpo dinamico su collider `compound` e `polyline`).

4. **`C13.4` — Tween/Easing zero-alloc, Timer pausabili & `CameraController` (`287c3c5`, fix `TweenEntityLike`):**
   - 31 easing standard + `cubicBezier`, `step`, `spring`.
   - `TweenManager` & `TimerManager` basati su pool SoA generazionale zero-alloc (`yoyo`, `repeat`, `delay`, gruppi, `timeScale`, `sequence`/`parallel`, binding diretto su `EntityHandle`).
   - `CameraController`: damping esponenziale frame-rate-independent, deadzone, velocity lookahead, bounds clamping zoom-aware, smooth zoom e screen shake `trauma²` con value-noise continuo (decadimento prima del campionamento per azzeramento pulito).
   - Test: `9/9` passati.

5. **`C13.5` — Animazione Scheletrica & Skinned Mesh 2D (`236fed4`):**
   - `Skeleton` + `SkeletonPose` (matrici mondo 2×3 SoA flat zero-alloc, validazione ordine topologico, `inverseBind`).
   - `solveTwoBoneIK` analitico con clamp di estensione, `bendDirection ±1` e `mix`.
   - `SkeletonAnimator` (interpolazione shortest-angle, crossfade blending zero-alloc, eventi timeline), `BoneAttachment`, `SkinnedMesh2D` (linear blend skinning fino a 4 ossa/vertice su `Mesh2D`) e `createRibbonSkinnedMesh`.
   - Test: `5/5` passati.

6. **`C13.6` — Vertical Slice Action/Platformer, Fix Engine & Integrazione Pipeline (`c2a612e`, `daaa00a`):**
   - `examples/platformer-vertical-slice/` costruito esclusivamente sopra `hyperion-engine` e `@hyperion/game-kit`: Tiled Lv1 + LDtk Lv2, Aseprite hero + `AnimationStateMachine`, TexturePacker gemme ruotate/slime trimmed, BMFont `BitmapText`, mantello 4-ossa `SkinnedMesh2D` + `BoneAttachment`, guardiano IK 2 ossa, Rapier2D `compound` colliders + `KinematicCharacterController`, luci/ombre 2D, Audio 2.0 WAV sintetizzati, `TweenManager`/`TimerManager`/`CameraController`, save/load `localStorage` con validazione `SceneManager` JSON.
   - Integrato `@hyperion/game-kit` in `scripts/preflight.sh` e `scripts/smoke-bundlers.mjs` (incluso `platformer-vertical-slice`).
   - Creato `scripts/e2e-vertical-slice.mjs` per E2E WebGPU reale e benchmark FPS sostenuti.

## Bug Reali Scoperti e Risolti Durante `C13`

1. **`ChunkedTilemap.buildColliders` (`914851f`):** usava `rigidBody('fixed')` invece di `rigidBody('static')`; in `EntityHandle.rigidBody` `'fixed'` non è nella `bodyTypeMap` e cadeva silenziosamente su `0` (`dynamic`). Scoperto dal test WASM reale `physics-2d`.
2. **`TweenEntityLike.rotation()` (`daaa00a`):** tipizzava il getter come `number`, incompatibile con `EntityHandle.rotation()` reale che ritorna il quaternione `[number, number, number, number]`. Scoperto dal `tsc --noEmit` consumer del vertical slice.
3. **`Hyperion` costruttore (`c2a612e`):** quando `canvas` aveva già le dimensioni del viewport alla costruzione, `ResizeObserver` saltava `resize()` lasciando `Camera.projection` tutta a zero e `cam.zoom()` no-op. Fix: chiamare `applyDefaultOrthographic(20 * aspect, 20)` direttamente nel costruttore quando `viewportWidth > 0 && viewportHeight > 0`. Scoperto ispezionando lo screenshot GPU reale del vertical slice.
4. **Timeout CI Windows su `ts/src/demo/lighting-sprite.test.ts:700` (`914851f`):** il test `each defect fails the check that names it` (11 pipeline sequenziali) superava i 5000 ms su runner Windows carico (`C12` CI run `50623036151`); alzato il timeout esplicito a `20_000 ms`.
5. **Sign bug in `solveTwoBoneIK` (`236fed4`):** `desiredLowerLocal` usava `+bendDirection` invece di `-bendDirection`, corretto dal test unitario TDD.

## Deviazioni da `hyperion-masterplan.md`

Nessuna nuova deviazione introdotta in `C13` (restano invariate le 5 deviazioni approvate `5A`, `2`, `1`, `3`, `4`).
