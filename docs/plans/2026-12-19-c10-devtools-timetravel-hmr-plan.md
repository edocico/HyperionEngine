# Piano Esecutivo — Milestone `C10`: DevTools, Time-Travel Debugging & HMR 2.0

- **Branch:** `feat/c10-devtools-timetravel-hmr` (da `master @ c2f4988`)
- **Roadmap:** [`docs/plans/2026-12-15-competitive-readiness-roadmap.md`](2026-12-15-competitive-readiness-roadmap.md)
- **Data:** 2026-12-19
- **Prerequisiti completati:** `C0`–`C9`
- **Vincoli invariati:** zero dipendenze runtime npm, zero modifiche ABI Rust/WASM (`MAX_COMMAND_TYPE = 149`, `top = 148`, `exports = 102`, dimensioni dei 4 `.wasm` esistenti invariate al byte), zero modifiche WGSL (Naga `32/32 valid`), protocollo RenderWorker invariato (`56` comandi / `16` eventi; riuso campo opzionale `drawCalls?: number` su `'gpu-stats'`). **Zero nuove deviazioni da `hyperion-masterplan.md`**.

---

### `C10.1` — Time-Travel Core 2.0 (Tape Lazy, Codec Binario `HTAP`/JSON, Tick-Stamping Fix, Snapshot Async & `engine.debug` A/B/C)
- [ ] `ts/src/replay/command-tape.ts`: allocazione lazy `buffer`, `startTick`/`initialSnapshot`, `setInitialSnapshot()`, `serializeCommandTapeJson()`, `serializeCommandTapeBinary()` / `deserializeCommandTapeBinary()` (`HTAP` v2).
- [ ] `ts/src/replay/snapshot-manager.ts`: storage lazy, `snapshotCreateAsync`, `onTickAsync()`, `recordSnapshot()`, `getAll()`, `minTick`/`maxTick`.
- [ ] `ts/src/replay/replay-player.ts`: `serializeTapeBatch()`, `seek()`, `replayFromTick()`, `stepForward()`, `stepBackward()` con fallback snapshot → `initialSnapshot` → `reset()`.
- [ ] `ts/src/engine-worker-runtime.ts` e `ts/src/worker-bridge.ts`: messaggio `replay-commands` → `replay-commands-done` in Mode A/B/C + telemetria `lastSimMs`.
- [ ] `ts/src/hyperion.ts` e `ts/src/index.ts`: fix tick-stamping sincrono, `startRecordingAsync()`, `loadTape`, `exportTapeJson`, `exportTapeBinary`, `importTape`, `replayFromTick`, `seek`, `stepForward`, `stepBackward`, `timeTravel`, export pubblici.
- [ ] `ts/src/time-travel.test.ts` (TDD RED → GREEN), `scripts/preflight.sh` verde e commit `feat(c10): Time-Travel 2.0 cablato in Mode A/B/C, tape lazy, codec binario HTAP e fix tick-stamping`.

### `C10.2` — `build:wasm:dev`, Subpath Opzionale `./wasm-dev` & RPC TLV Reale
- [ ] `.gitignore`, `ts/package.json`, `ts/src/wasm-asset-core-dev.ts`, `ts/src/wasm-loader.ts`: `WasmBuild = 'core' | 'core-dev' | 'physics' | 'physics-lite'`, helper `debugGetComponents()` su `CMD_SCRATCH`.
- [ ] `ts/src/types.ts`, `ts/src/engine-worker-runtime.ts`, `ts/src/worker-bridge.ts`, `ts/src/hyperion.ts`: opzione `devToolsWasm?: boolean`, RPC `debug-get-components` → `debug-get-components-result`, `engine.debug.getEntityComponents(id)`.
- [ ] `scripts/build-lib.mjs`, `scripts/check-wasm-exports.mjs`, `scripts/smoke-package.mjs`, `scripts/preflight.sh` (`25` step `--full`), `ts/src/package-exports.test.ts`.
- [ ] `ts/src/debug-tlv-rpc.test.ts` (TDD RED → GREEN), `scripts/preflight.sh --full` (`25/25 PASS`) e commit `feat(c10): build:wasm:dev, subpath ./wasm-dev e RPC TLV debug_get_components in Mode A/B/C`.

### `C10.3` — `ecsInspectorPlugin` 2.0 (Esportato, Lista Virtualizzata 100k, Multi-Selezione, TLV RPC, Toggle Non-F12)
- [ ] `ts/src/debug/ecs-inspector.ts`: default `toggleKey = 'F9'`, `mount`, filtro `#id`, lista virtualizzata 100k (`<= 40` nodi DOM), click singolo / `Ctrl|Meta` toggle / `Shift` range, dettaglio TLV reale con fallback ricco `SystemViews`.
- [ ] `ts/src/index.ts` (export `ecsInspectorPlugin`, `parseTLV`, `COMPONENT_NAMES`) e `ts/src/demo/debug-tools.ts` (`toggleKey: 'F9'`).
- [ ] `ts/src/debug/ecs-inspector.test.ts` (TDD RED → GREEN), `scripts/preflight.sh` verde e commit `feat(c10): ecsInspectorPlugin 2.0 esportato con lista virtualizzata 100k, multi-selezione e RPC TLV`.

### `C10.4` — `ProfilerOverlay 2.0` & `createHotSystem 2.0`
- [ ] `ts/src/render/passes/forward-pass.ts`, `ts/src/renderer.ts`, `ts/src/render-worker-protocol.ts`, `ts/src/render-worker-runtime.ts`, `ts/src/worker-bridge.ts`: conteggio reale `lastDrawCalls` (`drawCalls` su `'gpu-stats'`), `bridge.drawCalls`, `bridge.lastSimMs`.
- [ ] `ts/src/profiler.ts` e `ts/src/hyperion.ts`: throttling `updateIntervalMs`, `mount`, `memoryStats`, top pass GPU, `gpuFrameMs`, `drawCalls`, `physicsMs`, sparkline `<canvas>` 60 sample.
- [ ] `ts/src/hmr/hot-system.ts` e `ts/src/index.ts`: fasi `preTick`/`postTick`/`frameEnd` con `SystemViews`, `hot['accept']` automatico (zero literal `.accept(` in `dist-lib`), `register(engine, priority?)`, zero duplicati su dispose.
- [ ] `ts/src/profiler.test.ts`, `ts/src/hmr/hot-system.test.ts` (TDD RED → GREEN), `scripts/preflight.sh --full` (`25/25 PASS`) e commit `feat(c10): ProfilerOverlay 2.0 throttled con sparkline/VRAM/drawCalls e createHotSystem 2.0 multi-fase`.

### `C10.5` — Check Live (`c10-checks.ts`), Verifica Chrome Metal-3, Docs, Merge & Push
- [ ] `ts/src/demo/c10-checks.ts` collegato a `ts/src/demo/debug-tools.ts` (`Debug Tools: 11/11 passed`).
- [ ] `scripts/preflight.sh --full` (`25/25 PASS`) e commit `test(c10): 4 check GPU live per Time-Travel, ECS Inspector 100k, Profiler 2.0 e HMR 2.0`.
- [ ] Verifica live Chrome Apple Metal-3 su tutti e 6 gli URL (`?mode=B&bench`, `?mode=C&bench`, `?mode=A&bench`, `?mode=auto&bench`, `?physics&mode=B&bench`, `?physics&mode=A&bench`).
- [ ] Report `docs/plans/assets/2026-12-19-c10-devtools-timetravel-hmr/README.md`, aggiornamento `CLAUDE.md`, `MEMORY.md`, roadmap (incl. sync `C9` `[x]`) e questo piano.
- [ ] `scripts/preflight.sh --full` finale verde (`25/25 PASS`), commit `docs(c10)`, merge `--no-ff` su `master` e `git push origin master`.
