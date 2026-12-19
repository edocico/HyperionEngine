# Piano Esecutivo — Milestone `C7`: Input 2.0 & Picking/Interaction 2.0

- **Branch:** `feat/c7-input-picking-2` (da `master @ d68eee4`)
- **Roadmap:** [`docs/plans/2026-12-15-competitive-readiness-roadmap.md`](2026-12-15-competitive-readiness-roadmap.md)
- **Data:** 2026-12-19
- **Prerequisiti completati:** `C0`–`C6`
- **Vincoli invariati:** zero dipendenze runtime npm, zero modifiche ABI Rust/WASM (`MAX_COMMAND_TYPE = 149`, dimensioni WASM invariate), zero campi statici mutabili nei pass GPU, piena retrocompatibilità API esistenti. Unica aggiunta protocollo: `gpu-pick` / `gpu-pick-result` in `renderWorkerProtocol` (`54` comandi, `14` eventi).

---

### `C7.1` — Input 2.0 Core, Multi-Touch/Gesture, PointerLock, IME & `PluginInputAPI`
- [x] `ts/src/input-ime.ts`: `TextInputController` (`EditContext` + fallback `<textarea>` nascosta + helper programmatici, `composition*`, `beforeinput`).
- [x] `ts/src/input-manager.ts`: edge triggers (`justPressed`/`justReleased` code, logical `key`, pointer), modificatori, `pointerDeltaX/Y`, PointerLock, `onKeyUp`/`onPointerDown`/`onPointerUp`/`onDoubleClick`/`onContextMenu` opt-in/`onDragStart/Move/End`, `setCursor`/`getCursor` con restore, multi-touch (`pointerId`/`pointerType`/`pressure`/`tiltX`/`tiltY`/`touch-action: none` con restore), gesture 2-dita (`pinch`/`pan`/`rotate`), `textInput`.
- [x] `ts/src/plugin-context.ts`: estensione `PluginInputAPI` con auto-cleanup su `unuse()`.
- [x] `ts/src/hyperion.ts`: spostamento `inputManager.resetFrame()` in hook `frameEnd` (`priority = +Infinity`), mantenuto in `pause()` e `stop()`.
- [x] Espansione `ts/src/input-manager.test.ts`, `scripts/preflight.sh` verde e commit `feat(c7): Input 2.0 con edge triggers, multi-touch/gesture, PointerLock, drag e IME`.

### `C7.2` — Gamepad API & Action Mapping 2.0 (con Input Buffering)
- [ ] `ts/src/gamepad.ts`: `GamepadManager` (deadzone radiale/assiale, edge triggers, connect/disconnect, valori analogici, `vibrate` dual-rumble).
- [ ] `ts/src/action-map.ts`: `ActionMap` (contesti prioritari + `consume`, binding digitali/assi 1D/2D normalizzati, rebind runtime, export/import JSON, input buffering).
- [ ] Integrazione `gamepads`/`actions` su `InputManager` + hook `preTick` (`priority = -Infinity`) in `Hyperion`.
- [ ] `ts/src/gamepad-action.test.ts`, `scripts/preflight.sh` verde e commit `feat(c7): Gamepad API con deadzone/haptics e ActionMap prioritario con input buffering`.

### `C7.3` — Picking 2.0 (`SpatialGrid` cablato, Narrowphase Analitica, Marquee, Bubbling, `SelectionManager 2.0`)
- [ ] `ts/src/spatial-grid.ts`: aggiunta `queryRect` e `queryCircle` zero-alloc (fallback lineare su box giganti).
- [ ] `ts/src/hit-tester.ts`: `hitTestEntityAnalytic` (OBB, RoundedRect, CircleArc, Line, BezierPath, BoxShadow, SDFGlyph/Text caret, Mesh2D, clipRect).
- [ ] `ts/src/picking-system.ts`: `PickingSystem` & `InteractionDispatcher` (`hitTest`, `hitTestAll`, `hitTestWorld`, `queryRect`, `queryScreenRect`, `queryCircle`, `pickable`, `interactive`, `hitLayer`, `cursor`, bubbling scene-graph + `stopPropagation()`, fast-path zero-cost).
- [ ] `ts/src/selection.ts`: `SelectionManager 2.0` (`onChange`, `selectAll`, `setSelection`, `getBounds`, evento `'selection:changed'`).
- [ ] Wiring su `EntityHandle` e `Hyperion` (`forgetId`/`clear`/`getSelectionBounds`).
- [ ] `ts/src/picking-interaction.test.ts`, `scripts/preflight.sh` verde e commit `feat(c7): Picking 2.0 analitico con SpatialGrid, queryRect/Circle, bubbling scene-graph e SelectionManager 2.0`.

### `C7.4` — GPU Color-ID / Alpha-Aware Picking (`pick-id.wgsl`, `GpuPicker`, Parità Mode A/B/C)
- [ ] `protocol/protocol.json`: `gpu-pick` (`54`) e `gpu-pick-result` (`14`) + `gen:protocol` + `render-worker-protocol.ts`.
- [ ] `ts/src/shaders/pick-id.wgsl` (`r32uint` + `depth24plus`, `entityId + 1u`, alpha-aware per Quad/RoundedRect/CircleArc, skip Hidden/Light2D).
- [ ] `ts/src/render/gpu-picker.ts`: `GpuPicker` lazy per-renderer (zero statici, `bytesPerRow` allineato a `256 B`, `pick`/`pickRect`, error scope).
- [ ] Wiring in `renderer.ts`, `render-worker-runtime.ts`, `worker-bridge.ts`, `hyperion.ts`, `ts/src/index.ts`.
- [ ] `ts/src/render/gpu-picker.test.ts` + test RPC Mode A, `caffeinate -dimsu bash scripts/preflight.sh --full` verde e commit `feat(c7): GPU Color-ID alpha-aware picking (pick-id.wgsl, GpuPicker) con parita Mode A/B/C`.

### `C7.5` — Check GPU Live (`c7-checks.ts`), `/gpu-check` Apple Metal-3, Docs, Merge & Push
- [ ] `ts/src/demo/c7-checks.ts`: 5 check live `C7:` collegati in `ts/src/demo/input.ts` (senza toccare i 6 esistenti).
- [ ] `caffeinate -dimsu bash scripts/preflight.sh --full` verde e commit `test(c7): 5 check GPU live per Input 2.0, picking analitico e GPU Color-ID`.
- [ ] `/gpu-check` Apple Metal-3 su tutti e 6 gli URL (`?mode=B&bench`, `?mode=C&bench`, `?mode=A&bench`, `?mode=auto&bench`, `?physics&mode=B`, `?physics&mode=A`) — 0 fail, `Input 7/11` con 5/5 `C7:` `✓`.
- [ ] Report `docs/plans/assets/2026-12-19-c7-input-picking-2/README.md`, aggiornamento `CLAUDE.md`, `MEMORY.md`, roadmap e questo piano.
- [ ] `scripts/preflight.sh` finale verde, commit docs, merge `--no-ff` su `master` e push su `origin/master`.
