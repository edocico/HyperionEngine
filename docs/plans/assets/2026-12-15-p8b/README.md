# Evidenza Milestone 11 (`P8b`) — RenderWorker Command Channel, Trasporto Diretto & Parità Completa Mode A

**Data:** 2026-12-15  
**Branch:** `feat/p8b-mode-a-full-isolation` (base `master` @ `6cda71d`)  
**Stato deviazioni da `hyperion-masterplan.md`:** **0 deviazioni attive** (`P8a` chiuso: `selectExecutionMode()` ripristinato a Mode A di default su `preferredMode: 'auto'` quando `sharedArrayBuffer && offscreenCanvas && webgpuInWorker`).

---

## 1. Architettura Implementata

1. **SSOT Protocollo RenderWorker (`protocol/protocol.json` + `scripts/gen-protocol.mjs`):**
   - Definiti `renderWorkerProtocol.commands` (`24` comandi) e `renderWorkerProtocol.events` (`13` eventi), con assert compile-time di esaustività (`_AssertAllCmdsCovered` / `_AssertAllEventsCovered`) in [`render-worker-protocol.ts`](file:///home/edoardo/Code/HyperionEngine/ts/src/render-worker-protocol.ts).
2. **Trasporto Lock-Free `SharedRenderState` SAB ([`shared-render-state.ts`](file:///home/edoardo/Code/HyperionEngine/ts/src/shared-render-state.ts)):**
   - Doppio banco 64-byte aligned su `SharedArrayBuffer` scritto da `SharedRenderStateWriter` in `EngineWorker` (zero trasferimenti `renderState` al Main Thread su `tick-done`), crescita geometrica e scatter `O(prevDirty + curDirty)` coerente fra i due banchi, letto zero-copy da `SharedRenderStateReader` in `worker-bridge.ts`.
3. **Canale Diretto `ECS Worker -> Render Worker` ([`engine-worker-runtime.ts`](file:///home/edoardo/Code/HyperionEngine/ts/src/engine-worker-runtime.ts), [`render-worker-runtime.ts`](file:///home/edoardo/Code/HyperionEngine/ts/src/render-worker-runtime.ts)):**
   - `channel.port1` (`renderPort`) trasferito direttamente a `ecsWorker` in `init`: delta/full `renderState` e `{ type: 'recycle', buffers }` transitano esclusivamente fra i due worker senza hop sul Main Thread.
   - `WorkerSupervisor` abilita il monitoraggio heartbeat W2 (`HEARTBEAT_W2_OFFSET`) su `renderReady`.
4. **Command Channel Completo, `RemoteTextureMirror` e Parità Facade `Hyperion` ([`remote-texture-mirror.ts`](file:///home/edoardo/Code/HyperionEngine/ts/src/remote-texture-mirror.ts), [`worker-bridge.ts`](file:///home/edoardo/Code/HyperionEngine/ts/src/worker-bridge.ts), [`hyperion.ts`](file:///home/edoardo/Code/HyperionEngine/ts/src/hyperion.ts)):**
   - Texture management 2.0 (`loadTexture` con risoluzione URL relativa su Main Thread e fallback `ImageBitmap` 1×, `unloadTexture`, `getTextureInfo`, `loadTiledTexture`, `compactTextures`, `selectKTX2Variant`, `compressionFormat`, `tierUtilization`, `textureLayerCounts`, `debug.textureTiers()`), selezione/outline, bloom, post-processing, camera/immediate sync version-gated, shader hot-reload, sistema particelle, GPU timestamp profiling, debug probe async RPC con timeout configurabile (`rpcTimeoutMs`), forwarding `gpu-uncaptured-error`, overlay debug worker-side (`BoundsVisualizerPass` / `PhysicsDebugPass`) e `viewportSize` post-transfer.

---

## 2. Preflight & Gate Automatici

Comando eseguito prima dell'aggiornamento documentale: `fnm exec --using=24 bash scripts/preflight.sh --full` -> **exit `0` (`16/16` gate PASS in `27s`)**:

| Gate | Risultato Verificato |
|---|---|
| `[01]` Rust (nessuna feature) | `101 + 9 + 19 + 8 + 1 + 8 = 146` passed (`1` doc-test ignored) |
| `[02]` Rust (`physics-2d`) | `164 + 9 + 19 + 8 + 72 + 10 + 8 = 290` passed (`1` doc-test ignored) |
| `[03]` Rust (`dev-tools`) | `115 + 9 + 19 + 8 + 1 + 8 + 5 = 165` passed (`1` doc-test ignored) |
| `[04]` Rust (`physics-debug dev-tools`) | `184 + 9 + 4 + 19 + 8 + 80 + 10 + 8 + 6 = 328` passed (`1` doc-test ignored) |
| `[05]` Clippy (`-p hyperion-core`) | `0` warning |
| `[06]`–`[07]` WASM Core Release | `57,823 B` raw / `22,109 B` gzip (`< 204,800 B`) |
| `[08]`–`[09]` WASM Physics Release | `728,949 B` raw / `291,824 B` gzip (`< 409,600 B`) |
| `[10]` WASM Exports Gate | `core=49` (`0` imports), `physics=64` (`0` imports) |
| `[11]` TypeScript Type Check | `tsc --noEmit` exit `0` |
| `[12]` Vitest (`HYPERION_REQUIRE_REAL_WASM=1`) | `138` file, `2526 passed \| 7 skipped` (`2533` totali) |
| `[13]` Vite Build Harness | OK (`engine-worker` `22.47 kB`, `render-worker` `308.60 kB`, 3 `.wasm`) |
| `[14]` Packaging `build:lib` + `smoke-package.mjs` | Tarball `1,058,010 B` (`120` file), `tsc` strict + Node 24 ESM + Vite OK |
| `[15]` WGSL Naga (`--skip=cull.wgsl`) | `25/25 valid (naga)` |
| `[16]` Protocollo Rust ↔ TS | `OK` (`MAX_COMMAND_TYPE=59, top=58, exports=76`) |

---

## 3. Verifica WebGPU Reale — AMD Phoenix1 (`amd / rdna-3, subgroups 32-64`)

Adapter verificato in console su tutte le sessioni: `[Hyperion] WebGPU adapter: amd / rdna-3, subgroups 32-64` e `Cull: atomic path`. Nessun errore WebGPU/JS/LeakDetector (unici 404 attesi su `favicon.ico` dell'harness).

### 3.1 Verification Harness (`http://localhost:5173`)

| URL | Mode Attivo | Passati / Skip / Pending / Fail | Note Verificate |
|---|---|---|---|
| `/?mode=A&bench` | `A` | **72 / 3 / 4 / 0** | Parità 1:1 con Mode B (da `17/49/4` pre-P8b): `Primitives 14/15`, `Scene Graph 5/5`, `Input 2/6`, `Audio 4/4`, `Particles 4/4`, `Rendering FX 7/7`, `Lighting 18/18`, `Debug Tools 6/7`, `Lifecycle 6/6`, `2D Twins 6/7` (`12 frames, 4 via scatter (Mode A); worst GPU/CPU difference 0.0e+0`). `enableGpuProfiling()` OK (`8` pass timings, `frameTiming.averageMs = 1.602`). |
| `/?mode=auto&bench` | `A` | **72 / 3 / 4 / 0** | `preferredMode: 'auto'` seleziona **Mode A** su hardware Chrome/WebGPU. Zero regressioni. |
| `/?physics&mode=A` | `A` (`physics2d: true`) | **81 / 4 / 4 / 0** | Tutte le 11 tab verdi (`Physics 9/10 · 1 skipped` su build release). |
| `/?mode=B&bench` | `B` | **72 / 3 / 4 / 0** | Parità completa confermata senza regressioni. |
| `/?mode=C&bench` | `C` | **73 / 2 / 4 / 0** | `2D Twins 7/7 passed` (`Transparent sort under churn` incluso). |

### 3.2 External Consumer Smoke Test `P9` (`scripts/smoke-package.mjs` con `preferredMode: 'auto'`)

Tarball `hyperion-engine-0.1.0.tgz` (`1,058,010 B`) installato e servito con `vite preview --port 5174 --strictPort`:

- `crossOriginIsolated`: `true`
- `mode`: `"A"` (selezione automatica `auto` -> Mode A con `render-worker` e `engine-worker` bundlati)
- `memoryStats.wasmHeapBytes`: `1245184`
- `memoryStats.gpuBufferBytes`: `231748`
- `physFeatures.physics2d`: `true`
- Console errors: `0`
