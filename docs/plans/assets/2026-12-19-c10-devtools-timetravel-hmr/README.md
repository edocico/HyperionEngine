# Evidenza verifica Milestone `C10` — DevTools, Time-Travel Debugging & HMR 2.0

- **Branch:** `feat/c10-devtools-timetravel-hmr` (da `master @ c2f4988`)
- **Data:** 2026-12-19
- **Deviazioni da `hyperion-masterplan.md`:** **zero nuove deviazioni** (`C10` chiude `Time-Travel Debugging` cablato in Mode A/B/C, ispezione ECS reale via TLV su `core-dev`/`./wasm-dev`, `ProfilerOverlay 2.0` e `createHotSystem 2.0`). Restano invariate le deviazioni storiche approvate `5A`, `2`, `1`, `3`, `4`, `5B`.
- **Vincoli invariati:** zero dipendenze runtime npm, zero modifiche ABI Rust/WASM (`MAX_COMMAND_TYPE=149`, `top=148`, `exports=102`, dimensioni dei 4 `.wasm` preesistenti invariate al byte), zero modifiche WGSL (Naga `32/32 valid`), protocollo `renderWorkerProtocol` invariato (`56` comandi / `16` eventi; riusato `'gpu-stats'` con campo opzionale `drawCalls?: number`).

## Commit sul branch

| Commit | Step | Descrizione |
|---|---|---|
| `6494ae1` | `C10.1` | `feat(c10): Time-Travel 2.0 cablato in Mode A/B/C, tape lazy, codec binario HTAP e fix tick-stamping` |
| `d28a4ed` | `C10.2` | `feat(c10): build:wasm:dev, subpath ./wasm-dev e RPC TLV debug_get_components in Mode A/B/C` |
| `5c4ae92` | `C10.3` | `feat(c10): ecsInspectorPlugin 2.0 esportato con lista virtualizzata 100k, multi-selezione e RPC TLV` |
| `31af653` | `C10.4` | `feat(c10): ProfilerOverlay 2.0 throttled con sparkline/VRAM/drawCalls e createHotSystem 2.0 multi-fase` |
| `7bf4ec2` | `C10.5` | `test(c10): 4 check GPU live per Time-Travel, ECS Inspector 100k, Profiler 2.0 e HMR 2.0` |

## Riepilogo architetturale

- **`C10.1` — Time-Travel Core 2.0:** `CommandTapeRecorder` con allocazione lazy (`buffer = []`), `startTick`/`initialSnapshot`, `setInitialSnapshot()`, codec JSON (`serializeCommandTapeJson` / `deserializeCommandTape`) e codec binario `HTAP` v2 (`serializeCommandTapeBinary` / `deserializeCommandTapeBinary`); `SnapshotManager` async (`snapshotCreateAsync`, `onTickAsync`, `recordSnapshot`, `getAll`, `minTick`/`maxTick`); `ReplayPlayer` (`serializeTapeBatch`, `seek`, `replayFromTick`, `stepForward`, `stepBackward` con fallback snapshot → `initialSnapshot` → `reset()`); RPC `replay-commands` → `replay-commands-done` e telemetria `lastSimMs` in Mode A/B/C; fix tick-stamping sincrono e `engine.debug.startRecordingAsync()` / `loadTape()` / `exportTape*()` / `importTape()` / `seek()` / `replayFromTick()` / `stepForward()` / `stepBackward()` / `timeTravel`.
- **`C10.2` — `core-dev` WASM & `./wasm-dev`:** nuovo target opzionale `build:wasm:dev` (`--features dev-tools`) in `ts/wasm-dev/hyperion_core.wasm`, esposto come `./wasm-dev` in `ts/package.json` (`wasm-asset-core-dev.ts`), `WasmBuild = 'core' | 'core-dev' | 'physics' | 'physics-lite'`, helper `debugGetComponents()` su `CMD_SCRATCH`, opzione `HyperionConfig.devToolsWasm`, RPC `debug-get-components` → `debug-get-components-result` in Mode A/B/C, `engine.debug.getEntityComponents(id)`, validazione estesa in `scripts/check-wasm-exports.mjs`, `scripts/build-lib.mjs`, `scripts/smoke-package.mjs` e `scripts/preflight.sh` (**`25` step** con `--full`).
- **`C10.3` — `ecsInspectorPlugin` 2.0:** esportato da `ts/src/index.ts` con `parseTLV` e `COMPONENT_NAMES`; default `toggleKey: 'F9'` (evita collisione con `F12` di Chrome DevTools), `mount` configurabile, filtro `#id`, lista virtualizzata (`<= 40` nodi DOM anche su `100,000` entità), multi-selezione (click singolo / `Ctrl|Meta` toggle preservando anchor su deselect / `Shift` range; compatibilità legacy senza argomento `ev`), dettaglio TLV reale con guardia anti-risposta obsoleta e fallback `SystemViews`.
- **`C10.4` — `ProfilerOverlay 2.0` & `createHotSystem 2.0`:** conteggio reale `lastDrawCalls` in `ForwardPass` (tutti i 6 call site `drawIndexed`/`drawIndexedIndirect`) → `renderer.lastDrawCalls` → `'gpu-stats'` (`drawCalls?: number`) → `bridge.drawCalls`; `ProfilerOverlay 2.0` throttled (`updateIntervalMs`), `mount`, `memoryStats`, top pass GPU, `gpuFrameMs`, `drawCalls`, `simMs`, sparkline `<canvas>` 60 sample; `createHotSystem 2.0` multi-fase (`preTick`/`postTick`/`frameEnd`), `onDispose`, `register(engine, priority?)`, auto-accettazione tramite bracket lookup `hot['accept']` (zero occorrenze letterali `.accept(` in `dist-lib`), schema evolution che ignora chiavi `undefined` salvate, zero hook duplicati su 3 reload consecutivi.
- **`C10.5` — 4 check GPU live (`ts/src/demo/c10-checks.ts`):** cablati in `ts/src/demo/debug-tools.ts` (`Debug Tools: 11/11 passed`).

## Risultati `scripts/preflight.sh --full` (`25/25 PASS`)

- **Rust `hyperion-core`:** `190` / `195` / `365` / `192` / `380` test verdi (`clippy -D warnings` 0 warning).
- **Rust `hyperion-audio`:** `9` test verdi (`clippy -D warnings` 0 warning).
- **Vitest (`HYPERION_REQUIRE_REAL_WASM=1`):** **`173/173` file**, **`2,971 passed | 7 skipped (2,978)`** (inclusi `time-travel.test.ts`, `debug-tlv-rpc.test.ts`, `ecs-inspector.test.ts` `8/8`, `profiler.test.ts` `5/5`, `hot-system.test.ts` `7/7`).
- **WASM:**
  - `core`: `133,398 B` raw / `49,081 B` gzip (`68` exports, `0` imports, immutato)
  - `core-dev`: **`178,987 B` raw / `60,406 B` gzip (`72` exports, `0` imports, nuovo opzionale `./wasm-dev`)**
  - `physics-lite`: `219,706 B` raw / `83,768 B` (`81.80 KiB`) gzip (`97` exports, `0` imports, immutato)
  - `physics-2d`: `1,001,371 B` raw / `392,337 B` (`383.14 KiB`) gzip (`97` exports, `0` imports, immutato)
  - `audio`: `57,398 B` raw / `24,830 B` (`24.25 KiB`) gzip (`19` exports, `0` imports, immutato)
- **Packaging (`dist-lib` + `smoke-package.mjs`):** `tarballBytes = 1,629,120 B`, `tarballFileCount = 163`.
- **WGSL (Naga):** `32/32 valid (naga)`.
- **Protocollo SSOT:** `MAX_COMMAND_TYPE=149, top=148, exports=102`.

## Verifica Live Chrome Apple Metal-3 (`chrome-devtools-gpu`)

Adapter su tutte le pagine: `apple / metal-3 / 0x0000, subgroups 32-32`.
Server Vite `:5173` verificato con `Cross-Origin-Opener-Policy: same-origin` e `Cross-Origin-Embedder-Policy: require-corp`, `anti-reload-init.js` + `tab-runner.js` inline.

| URL | Mode | Primitives | Scene Graph | Input | Audio | Particles | Rendering FX | Lighting | Debug Tools | Lifecycle | 2D Twins | Fail | `wsCloses` | Telemetria extra |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `?mode=B&bench` | `B` | `26/27 · 1 skip` | `5/5` | `7/11 · 4 pend` | `9/9` | `7/7` | `15/15` | `22/22` | **`11/11`** | **`9/9`** | `6/7 · 1 skip` | **`0`** | `[]` | — |
| `?mode=C&bench` | `C` | `26/27 · 1 skip` | `5/5` | `7/11 · 4 pend` | `9/9` | `7/7` | `15/15` | `22/22` | **`11/11`** | **`9/9`** | **`7/7`** | **`0`** | `[]` | `devToolsWasm: true` → `11` componenti TLV reali |
| `?mode=A&bench` | `A` | `26/27 · 1 skip` | `5/5` | `7/11 · 4 pend` | `9/9` | `7/7` | `15/15` | `22/22` | **`11/11`** | **`9/9`** | `6/7 · 1 skip` | **`0`** | `[]` | `simMs=0.095ms`, `drawCalls=13` |
| `?mode=auto&bench` | `A` | `26/27 · 1 skip` | `5/5` | `7/11 · 4 pend` | `9/9` | `7/7` | `15/15` | `22/22` | **`11/11`** | **`9/9`** | `6/7 · 1 skip` | **`0`** | `[]` | — |
| `?physics&mode=B&bench` | `B` (`physics2d=true`) | `26/27 · 1 skip` | `5/5` | `7/11 · 4 pend` | `9/9` | `7/7` | `15/15` | `22/22` | **`11/11`** | **`9/9`** | `6/7 · 1 skip` | **`0`** | `[]` | — |
| `?physics&mode=A&bench` | `A` (`physics2d=true`) | `26/27 · 1 skip` | `5/5` | `7/11 · 4 pend` | `9/9` | `7/7` | `15/15` | `22/22` | **`11/11`** | **`9/9`** | `6/7 · 1 skip` | **`0`** | `[]` | `simMs=0.020ms`, `drawCalls=13` |

Verifica live `devToolsWasm: true` su `?mode=C&bench`:
- `devTools: true`, `tlvCount: 11`: `["Velocity","ModelMatrix","BoundingRadius","TextureLayerIndex","MeshHandle","RenderPrimitive","Parent","Active","ExternalId","PrimitiveParams","Transform2D"]`.

Errori console: solo `404` per `favicon.ico` e il log atteso `[Hyperion] GPU device lost: Device was destroyed.` dal Check 3 di `Lifecycle` (`C9.3`). Zero errori di validazione WebGPU e zero warning `LeakDetector`.
