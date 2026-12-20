# Piano Esecutivo — Milestone `C14`: Canvas Kit (`@hyperion/canvas-kit`), Framework Wrappers & Tech Showcase

- **Branch:** `feat/c14-canvas-kit-wrappers-showcase` (da `master @ 544de29`)
- **Stato:** **Completato** (zero nuove deviazioni da `hyperion-masterplan.md`; zero modifiche Rust/WASM; zero dipendenze runtime)
- **Data:** 2026-12-20

## 1. Obiettivo e Scope

Completare la **Ondata 5** della [`2026-12-15-competitive-readiness-roadmap.md`](2026-12-15-competitive-readiness-roadmap.md) consegnando:
1. **`C14.0` — Fix portabilità CI Windows (`tar -C`):** sostituzione path assoluti Windows con path relativi POSIX (`relative(tmpRoot, dst).replace(/\\/g, '/')`) in `smoke-package.mjs`, `smoke-game-kit.mjs`, `smoke-bundlers.mjs` ed `e2e-vertical-slice.mjs` (bug rilevato dalla run CI `50626401327`).
2. **`C14.1` — `@hyperion/canvas-kit` (`packages/canvas-kit/`):** pacchetto esterno publishable con **zero dipendenze runtime**, `8` entrypoint ESM + `.d.ts` strict contro `ts/dist-lib/types/` (`viewport`, `grid`, `marquee`, `gizmo`, `history`, `crdt`, `export`, `.`).
   - `InfiniteViewportController`: pan infinito, zoom ancorato al cursore, inerzia/damping, `fitBounds`, `zoomToSelection`, `on-demand` `requestRender()`.
   - `InfiniteGrid` + `INFINITE_GRID_WGSL`: shader WGSL Bind Group 3 anti-aliased (linee/punti, assi X/Y, `srgbToLinear` premultiplicato, `fwidth` in control flow uniforme) validato con **Naga**.
   - `MarqueeSelectionController`: click/drag marquee con soglia, overlay GPU + CSS, esclusione overlay/grid/gizmo.
   - `TransformGizmoController` + `SnapEngine`: 8 handle di scala, rotazione con snap angolo, pivot spostabile/resettabile, smart guides bordo/centro/spaziatura uguale, filtro `styleIndex === 1` per isolare selezioni locali dalle selezioni CRDT remote.
   - `CommandHistory`: undo/redo, transazioni annidate, coalescing `mergeKey`, `createTransformHistoryCommand`.
   - `CRDT`: `CanvasDocument`, `MemoryCrdtAdapter` (LWW-Element-Map con Lamport clock + tombstone concorrenti), adapter strutturali zero-dep `createYjsAdapter` / `createLoroAdapter`, `BroadcastChannelTransport`, `CrdtBridge` + `createCrdtPlugin` con presence/outline JFA remoti (`styleIndex >= 2`).
   - `Export`: SVG 1.1 (gradienti/filtri/XML escaping), PDF 1.4 binario (`xref`/`%%EOF`), PNG RFC 2083 zero-dep + capture WebGPU live (`frameEnd` hook).
3. **`C14.2` — Framework Wrappers (`packages/react/`, `packages/svelte/`, `packages/vue/`):**
   - `@hyperion/react` (**`StrictMode`-safe**): `<HyperionCanvas>` crea un `<canvas>` nuovo per ogni ciclo `useEffect` (evita doppio `transferControlToOffscreen()`), `ensureFreshCanvas()` per ref diretti, `useHyperion`, `useHyperionContext`, `useEntity`, `useHyperionHook`, `useSelection` (`useSyncExternalStore`), `useHyperionStats`.
   - `@hyperion/svelte`: action `hyperionCanvas` compatibile Svelte 4/5 e readable store (`createHyperionStore`, `createSelectionStore`, `createStatsStore`).
   - `@hyperion/vue`: componente `HyperionCanvas` (`defineComponent` + `h('div')`, zero SFC compiler) e composables (`useHyperion`, `useHyperionContext`, `useEntity`, `useHyperionHook`, `useSelection`, `useHyperionStats`).
   - Smoke runtime reale in `scripts/smoke-wrappers.mjs` contro **React 19 `<StrictMode>`**, **Vue 3**, **Svelte 5 compiler + action/store**, `tsc --noEmit` strict e Vite build.
4. **`C14.3` — Tech Showcase pubblici (`examples/showcase/`), Template Electron (`examples/desktop-electron/`) & CI:**
   - **Hyperion Canvas (`#canvas`)** e **Swarm 100K (`#swarm`)** (100.000 boid progressivi a `5.000`/tick via `RawAPI`, `velocity_system` Rust/WASM 60Hz, spatial hash zero-alloc, 8 predatori, `AdaptiveQualityController` `ULTRA/HIGH/BALANCED/ECO`).
   - Template **Electron 33+** hardened (`contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, `COOP: same-origin` / `COEP: credentialless`).
   - Integrazione in `scripts/preflight.sh`, `scripts/smoke-bundlers.mjs` e `.github/workflows/ci.yml`.
5. **`C14.4` — Bug reali trovati e corretti tramite verifica GPU & screenshot:**
   - `CrdtEntityHandleLike` riallineato alle firme esatte di `hyperion-engine` (`RoundedRectOptions`, `CircleArcOptions`, `GradientOptions` 2-tuple).
   - `systems.rs:70` convenzione depth 2D (`z = -depth`): `InfiniteGrid` corretto a `depth: 500`, `MarqueeSelectionController` a `depth: -0.85`, `TransformGizmoController` a `depth: -0.72..-0.82`.
   - `boxShadow` in `crdt-plugin.ts`: scala del quad corretta a `(width + blur * 4, height + blur * 4)` (`box-shadow.wgsl:86`).
   - `TransformGizmoController`: filtro `styleIndex === 1` in `createEngineTransformAdapter` per escludere selezioni remote CRDT (`styleIndex >= 2`).
   - `examples/showcase/src/main.ts` e `swarm-demo.ts`: conversione `engine.stats.frameTimeAvg` da secondi (`game-loop.ts:333`) a millisecondi (`* 1000`).

## 2. Evidenze e Verifiche

Report completo e screenshot Apple Metal-3: [`docs/plans/assets/2026-12-20-c14-canvas-kit-wrappers-showcase/README.md`](assets/2026-12-20-c14-canvas-kit-wrappers-showcase/README.md).
