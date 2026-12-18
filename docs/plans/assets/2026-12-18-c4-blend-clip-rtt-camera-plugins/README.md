# Milestone `C4` — Blend Modes, Clipping/Masking, RTT, Camera 2.0, Post-FX & Plugin Mode A

- **Branch:** `feat/c4-blend-clip-rtt-camera-plugins` (`97661bc` .. `737aeca`)
- **Piano:** [`docs/plans/2026-12-18-c4-blend-clip-rtt-camera-plugins-plan.md`](../../2026-12-18-c4-blend-clip-rtt-camera-plugins-plan.md)
- **Data evidenza:** 2026-12-18
- **Hardware GPU verificato:** `apple / metal-3 / 0x0000, subgroups 32-32` (`chrome-devtools-gpu` su macOS Apple Silicon)
- **Deviazioni approvate dal Masterplan:**
  - `5A`: WebGPU-Only (nessun fallback WebGL 2 / Canvas 2D)
  - `2`: Binary Protocol v2 (`MAX_COMMAND_TYPE = 134`, `commands = 70`, `exports = 87`, `renderWorkerProtocol = 47` comandi)
  - `1`: Default `spawn()` / `PrefabTemplate` su `'2d'`
  - `3`: Architettura texture ibrida 2-lane (`Sized Binding Arrays` + `ext0..5` fallback via `texTable`)
  - `4` (`C4`): Estensibilità grafica dual-level con parità Mode A — API serializzabile Material/Post-FX (`Bind Group 3`) + moduli ESM `RenderPass` nel `RenderWorker`, con rimozione definitiva di `"set-debug-overlay"`

---

## 1. Riepilogo Deliverables (`C4.1`–`C4.6`)

| Sottofase | Commit | Contenuto principale |
|---|---|---|
| `C4.1` | `97661bc` | Protocollo SSOT (`SetBlendMode`, `SetAlphaTest`, `ALPHA_CUTOUT_BIT`, primitive `64..127`), `EntityRenderState` + `DrawRun`, 5 blend modes (`normal`, `additive`, `multiply`, `screen`, `erase`), scissor `clipRect` gerarchico, `depth24plus-stencil8` (`stencilMask` / `stencilTest`), `alphaMask`, Bind Group 3 (`@group(3) @binding(0..3)` incl. `entityExt`) |
| `C4.2` | `af6ebe1` | `RenderTargetManager` & `RenderTarget` offscreen (`createRenderTarget`, `resize`, `setCamera`, `setClearColor`, `excludeSelf`), `ForwardPass.executeOffscreen`, slice camera multi-viewport 256 B (`setViewports`/`clearViewports`), `setClearColor`, `fxaa-tonemap` `preserveAlpha` per canvas `'premultiplied'`/`'opaque'` e parità Mode A |
| `C4.3` | `e9f9300` | MSAA `4×` opzionale (`setMsaa(1 \| 4)`) con resolve su `scene-hdr` e RTT 1×, **Bloom 2.0** (`BloomParams` 32 B, soft knee quadratico, Karis 4-tap `fs_extract`, `levels` 1..6 reali), **Outline 2.0** (`SelectionManager` `styleIndex` 1..15 + `idsGeneration` skip, step JFA da radius, skip a `selectedCount === 0`, `selection-seed.wgsl` alpha-aware con campionamento Group 1, 16 stili in `OutlineParams` 528 B) |
| `C4.4` | `f327fd9` | **Camera 2.0**: `setRotation()` / `rotation`, `rotate()`, `screenToWorld()` ↔ `worldToScreen()` con rotazione, `zoomAtPoint()`, `setPerspective()` / `aspect` / `updateAspect()`, getter `z`/`width`/`height`, `HyperionConfig.autoResize` (`ResizeObserver` disconnesso su `destroy()`) |
| `C4.5` | `74f3c6d` | `MaterialRegistry` (`registerMaterial` / `updateMaterialUniforms` / `unregisterMaterial`), `registerPrimitiveType(64..127)`, `CustomPostProcessPass` (`addPostProcessPass` / `updatePostProcessUniforms` / `removePostProcessPass` con copy-to-scratch pass-privata), Worker ESM `RenderPass` (`registerWorkerPass` / `updateWorkerPass` / `unregisterWorkerPass`, rimozione `set-debug-overlay`, migrazione `bounds-visualizer.ts` e `physics-debug.ts`), **Plugin System v3** (`ctx.engine`, `EventBus<HyperionEventMap>`, `PluginInputAPI`, hook `priority` + warning >2 ms, auto-cleanup + eviction `'entity:released'`, teardown topologico inverso + `{ cascade: true }`, `HyperionConfig.plugins`, `EntityHandle.data()` unificato) |
| `C4.6` | `765947a`, `cc4071e`, `737aeca` | Suite integrazione [`ts/src/c4-render-camera-plugins.test.ts`](../../../../ts/src/c4-render-camera-plugins.test.ts), 8 check GPU live [`ts/src/demo/c4-checks.ts`](../../../../ts/src/demo/c4-checks.ts) in `Rendering FX`, test di regressione (`physics-tab-observer`, teardown `workerPass` per `pass.name`, esclusione primitive `64..127` da `opaquePipelines` indirect), evidenza Apple Metal-3 e documentazione |

---

## 2. Pipeline `scripts/preflight.sh --full` (`16/16` PASS)

Eseguito con `caffeinate -dimsu bash scripts/preflight.sh --full` su macOS (`feat/c4-blend-clip-rtt-camera-plugins @ 737aeca`, subito dopo il test di regressione finale in `forward-pass.test.ts`):

| Step | Controllo | Esito | Dettaglio verificato |
|---:|---|---|---|
| `[01]` | Rust — default | `OK` | 137 lib + 53 integrazione (`verify_2d` 9, `verify_findings` 19, `verify_hier` 11, `verify_reuse` 1, `verify_ring` 7, `verify_snapshot` 6) = **190 passed**, 0 failed, 1 ignored (`bench_100k`) |
| `[02]` | Rust — `physics-2d` | `OK` | 211 lib + 144 integrazione (+ `verify_physics` 80) = **355 passed**, 0 failed, 1 ignored |
| `[03]` | Rust — `dev-tools` | `OK` | 139 lib + 53 integrazione = **192 passed**, 0 failed, 1 ignored |
| `[04]` | Rust — `--all-features` | `OK` | 214 lib + 156 integrazione (`verify_determinism` 4, `verify_physics` 88) = **370 passed**, 0 failed, 1 ignored |
| `[05]` | `cargo clippy -p hyperion-core --all-features --all-targets -- -D warnings` | `OK` | 0 warning |
| `[06..07]` | Core WASM + gate `<200 KB` | `OK` | `raw = 131,066 B` (128 KB), `gzip = 48,376 B` (47 KB), `exports = 67`, `imports = 0` |
| `[08..09]` | Physics WASM + gate `<400 KiB` | `OK` | `raw = 827,641 B` (808 KB), `gzip = 326,698 B` (319 KB), `exports = 82`, `imports = 0` |
| `[10]` | Gate export core vs physics | `OK` | `core=67 exports (66 core, 0 physics wiring), physics=82 exports (66 core + all 12 wiring, release-only)` |
| `[11]` | TypeScript `tsc --noEmit` | `OK` | 0 errori |
| `[12]` | Vitest (`HYPERION_REQUIRE_REAL_WASM=1`) | `OK` | **150 file**, **2.810 passed · 7 skipped (2.817)** |
| `[13]` | Bundle Vite (`dist/`) | `OK` | Build pulita (2 `.wasm` core+physics + `basis_transcoder.wasm`) |
| `[14]` | Packaging ESM + `.d.ts` + `test:pack-smoke` | `OK` | `ok: true`, `tarballBytes = 1,236,900`, `tarballFileCount = 133`, `coreWasmBytes = 131,066`, `physicsWasmBytes = 827,641` |
| `[15]` | Validazione WGSL Naga | `OK` | **25/25 valid (naga)** |
| `[16]` | Protocol SSOT (`check-protocol-drift.sh`) | `OK` | `MAX_COMMAND_TYPE = 134, top = 133, exports = 87` |

---

## 3. Verifica GPU Live su **Apple Metal-3** (`/gpu-check`)

Eseguito tramite `chrome-devtools-gpu` su `http://localhost:5173/` contro server Vite avviato dopo l'ultimo fix di codice GPU (`forward-pass.ts`), su **tutti e 6 gli URL richiesti**.

### 3.1 Riepilogo dei 6 URL su `apple / metal-3 / 0x0000, subgroups 32-32`

| URL | Mode attivo | Primitives | Scene Graph | Input | Audio | Particles | Rendering FX (7+8 C4) | Lighting | Debug Tools | Lifecycle | 2D Twins | Physics | Totale (Pass / Skip / Pend / Fail) | Errori WebGPU / LeakDetector |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|
| `?mode=B&bench` | `B` | 22/23 (1 skip) | 5/5 | 2/6 (4 ⏳) | 4/4 | 4/4 | **15/15** | 19/19 | 7/7 | 6/6 | 6/7 (1 skip) | — | **90 pass · 2 skip · 4 pend · 0 fail** | 0 |
| `?mode=C&bench` | `C` | 22/23 (1 skip) | 5/5 | 2/6 (4 ⏳) | 4/4 | 4/4 | **15/15** | 19/19 | 7/7 | 6/6 | **7/7** | — | **91 pass · 1 skip · 4 pend · 0 fail** | 0 |
| `?mode=A&bench` | `A` | 22/23 (1 skip) | 5/5 | 2/6 (4 ⏳) | 4/4 | 4/4 | **15/15** | 19/19 | 7/7 | 6/6 | 6/7 (1 skip) | — | **90 pass · 2 skip · 4 pend · 0 fail** | 0 |
| `?mode=auto&bench` | `A` | 22/23 (1 skip) | 5/5 | 2/6 (4 ⏳) | 4/4 | 4/4 | **15/15** | 19/19 | 7/7 | 6/6 | 6/7 (1 skip) | — | **90 pass · 2 skip · 4 pend · 0 fail** | 0 |
| `?physics&mode=B` | `B` | 22/23 (1 skip) | 5/5 | 2/6 (4 ⏳) | 4/4 | 4/4 | **15/15** | 19/19 | 7/7 | 6/6 | 6/7 (1 skip) | 9/10 (1 skip) | **99 pass · 3 skip · 4 pend · 0 fail** | 0 |
| `?physics&mode=A` | `A` | 22/23 (1 skip) | 5/5 | 2/6 (4 ⏳) | 4/4 | 4/4 | **15/15** | 19/19 | 7/7 | 6/6 | 6/7 (1 skip) | 9/10 (1 skip) | **99 pass · 3 skip · 4 pend · 0 fail** | 0 |

### 3.2 Dettaglio degli 8 check `C4:` su Apple Metal-3 (verdi in B, C, A e `auto`)

1. `✓ C4: blend modes` — `additive`, `multiply` premultiplied e `screen` su backdrop HDR lineare.
2. `✓ C4: alpha cutout (opaque)` — scarto texel `alpha < 0.5` nel ramo opaco (`ALPHA_CUTOUT_BIT`).
3. `✓ C4: clipRect + stencil + alphaMask` — scissor gerarchico, write+test stencil (`depth24plus-stencil8`) e seconda texture mask alpha via `entityExt`.
4. `✓ C4: RenderTarget (RTT)` — rendering offscreen su `RenderTarget.texture` ri-bindato su quad principale.
5. `✓ C4: multi-viewport + clearColor` — split-viewport multi-camera (slice uniform 256 B) + `setClearColor` custom con ripristino a `SCENE_CLEAR_LINEAR`.
6. `✓ C4: MSAA 4x + Bloom 2.0` — scene attachment 4× MSAA con resolve su `scene-hdr` e Bloom a 5 livelli / Karis extract.
7. `✓ C4: Outline 2.0 alpha-aware + styles` — contorno selettivo sul perimetro opaco (nessun contorno sul lato `alpha = 0`) con `styleIndex` 1 (verde) e 2 (ciano).
8. `✓ C4: Material/Post-FX + WorkerPass plugin` — materiale Bind Group 3 (`material.p0`), primitiva custom `64` (`custom_fs`), `CustomPostProcessPass` RMW su `scene-hdr` e ciclo completo `registerWorkerPass` / `updateWorkerPass` / `unregisterWorkerPass` con parità Mode A.

### 3.3 Bug reali rilevati e corretti durante la verifica live GPU
1. **`PhysicsTabObserver` su Mode A (`ts/src/demo/physics.ts`):** `ctx.rendering` è ora non-null in Mode A (per `registerWorkerPass` e API dichiarative); la guardia per `addPass`/`removePass` richiedeva `ctx.rendering && ctx.gpu`.
2. **Teardown `workerPass` con alias (`ts/src/plugin-context.ts`, `ts/src/render-worker-runtime.ts`):** i pass built-in (`bounds-visualizer`, `physics-debug`) si registrano nel `RenderGraph` con `pass.name` anziché con l'alias utente `rec.name`/`entry.name`; la rimozione deve usare `pass.name` (verificato con test di regressione dedicati in Mode A e B/C).
3. **Esclusione primitive custom `64..127` da `opaquePipelines` indirect (`ts/src/render/passes/forward-pass.ts`):** `compileCustomPrimitive` inseriva la pipeline `64` in `this.opaquePipelines`, causando un `drawIndexedIndirect` ad offset `2560` oltre i `480 B` del buffer indiretto di `CullPass` nelle schede successive (`Lighting`, `Lifecycle`, `2D Twins`); le primitive `64..127` usano esclusivamente `shaderModules` + `specialRuns` / `specialPipelines`.
