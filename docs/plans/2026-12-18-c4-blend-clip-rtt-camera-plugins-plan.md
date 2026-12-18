# Piano Esecutivo Milestone `C4` — Blend Modes, Clipping/Masking, RTT, Camera 2.0, Post-FX & Plugin Mode A

- **Branch:** `feat/c4-blend-clip-rtt-camera-plugins` (derivato da `master @ c55b5a2`)
- **Roadmap:** [`docs/plans/2026-12-15-competitive-readiness-roadmap.md`](2026-12-15-competitive-readiness-roadmap.md#L131-L140)
- **Deviazioni approvate dal Masterplan:**
  - Decisione `5A`: WebGPU-Only (nessun fallback WebGL 2).
  - Decisione `2`: Protocollo Binario v2.
  - Decisione `1`: default `spawn()` / `PrefabTemplate` `'2d'`.
  - Decisione `3`: architettura texture ibrida 2-corsie (`Sized Binding Arrays` + `ext0..5` fallback via `texTable`).
  - Decisione `4`: estensibilità grafica a doppio livello (API dichiarativa serializzabile + moduli ESM `RenderPass` nel `RenderWorker` in Mode A, rimuovendo `setDebugOverlay`).

---

## Step Operativi (`C4.1`–`C4.6`)

### `C4.1` — Blend Modes (5), Alpha Cutout (`alphaTest`), Scissor Gerarchici, Depth-Stencil (`depth24plus-stencil8`) & Alpha Mask
- [x] **Protocollo SSOT (`protocol/protocol.json` + `scripts/gen-protocol.mjs`):** `SetBlendMode = 132` (`1 B`), `SetAlphaTest = 133` (`4 B`, `MAX_COMMAND_TYPE = 134`), `pluginPrimTypeMin = 64`, `pluginPrimTypeMax = 127`, `entityBlendShift = 11` (3 bit: `normal/additive/multiply/screen/erase`), `alphaCutoutBit = 14`.
- [x] **Rust (`command_processor.rs`, `snapshot.rs`, `state_hash.rs`):** test unitari RED→GREEN; accettare `primType` `0..7` e `64..=127`; `SetBlendMode` (`0..=4` + `TRANSPARENT_BIT` quando `!= 0`); `SetAlphaTest` (threshold finito `(0,1]` imposta `ALPHA_CUTOUT_BIT` restando nel ramo opaco con `transparent_count == 0`).
- [x] **TS Producer, `EntityHandle`, `RawAPI` & `EntityRenderState`:** `.blendMode()`, `.alphaTest()`, `.clipRect()` / `.clearClipRect()`, `.stencilMask()` / `.stencilTest()` / `.clearStencil()`, `.alphaMask()`, `.material()`; scissor gerarchici per parent/child, `entityExt: array<vec4f>` su `@group(3) @binding(3)`, ordered draw runs senza doppio disegno.
- [x] **Shaders & `ForwardPass`:** `'depth24plus-stencil8'`, `@group(3)` (`MaterialUniform` 64 B, max `1` texture `materialTex` così frammenti `= 16 <= 16`, invocato solo da `*_fs` e mai `*_occluder`), cutout `discard` sul ramo opaco, `alphaMask` tramite `sampleTierOrWhiteLod`, 5 pipeline blend + varianti stencil (`write`/`equal`/`not-equal`).
- [x] `scripts/preflight.sh` verde e commit `feat(c4): blend modes, alphaTest opaco, scissor gerarchici, depth-stencil e alpha mask`.

### `C4.2` — Render-to-Texture (`RenderTarget`), Multi-Camera / Viewport Rect, `setClearColor` & Canvas Trasparente
- [x] `TextureManager`: `createRenderTargetTexture`, `resizeRenderTargetTexture`, `getRenderTargetView`, `destroyRenderTargetTexture` su lane standalone (`TEX_HANDLE_STANDALONE_TIER = 4`, `TEX_FLAG_PREMULTIPLIED`, tracciamento `gpuTextureBytes`).
- [x] `RenderTargetHandle` & `engine.createRenderTarget(width, height, opts?)` funzionante in Mode A/B/C: offscreen render in `Renderer.render()` prima del `RenderGraph` principale.
- [x] `CameraViewport` + `engine.setViewports()` / `clearViewports()`: `cameraBuffer` a slice 256-byte, `setViewport()` + `setScissorRect()` per viewport in A/B/C.
- [x] `setClearColor(r, g, b, a)` + `alphaMode: 'opaque' | 'premultiplied'` (`HyperionConfig`) + `fxaa-tonemap.wgsl` alpha-preserving.
- [x] `scripts/preflight.sh` verde e commit `feat(c4): RenderTarget (RTT), multi-camera viewport, setClearColor e canvas trasparente`.

### `C4.3` — MSAA Opzionale (`1×`/`4×`), Bloom 2.0 & Outline 2.0
- [x] `HyperionConfig.msaa?: 1 | 4` & `engine.setMsaa(1 | 4)`: pipeline `multisample: { count: 4 }` in `ForwardPass` + `msaaColorTex`/`depthTexture` 4x + resolve su `scene-hdr`.
- [x] `BloomPass` 2.0 & `bloom.wgsl`: `BloomParams` 32 B senza padding implicito, `levels` dinamico (`1..6`), `softKnee` quadratico, filtro di Karis 4-tap in `fs_extract`, `texelSize` esatto sulle dimensioni mip intere reali.
- [x] `OutlinePass` 2.0 & `SelectionManager`: skip pass a `selectedCount === 0`, iterazioni JFA da `jfaStepsForRadius(maxWidth)`, `selection-seed.wgsl` alpha-aware (`alpha < 0.5` discard su entità texturizzate), stili per entità `1..15` in `outline-composite.wgsl`, skip CPU scan in `SelectionManager.uploadMask` quando non dirty e stessa `idsGeneration`.
- [x] `scripts/preflight.sh` verde e commit `feat(c4): MSAA 4x opzionale, Bloom 2.0 e Outline 2.0 alpha-aware`.

### `C4.4` — Camera 2.0
- [x] `Camera` (`ts/src/camera.ts`): `perspective()`, `setPerspective()`, `setRotation()` / `rotation`, `screenToWorld()`, `worldToScreen()`.
- [x] `CameraAPI` & `Hyperion`: getter `z`, `width`, `height`, `rotation`, `projectionMode`, `fov`; `rotate()`, `setRotation()`, `setPerspective()`, `screenToWorld()`, `worldToScreen()`, `zoomAtPoint()`; aggiornamento aspect in `resize()` e `HyperionConfig.autoResize?: boolean` con `ResizeObserver`.
- [x] `scripts/preflight.sh` verde e commit `feat(c4): Camera 2.0 con rotazione, screenToWorld/worldToScreen, zoomAtPoint, prospettiva 2.5D e ResizeObserver`.

### `C4.5` — Estensibilità & Plugin System v3 (Mode A Parity — Decisione 4)
- [x] `MaterialRegistry`, `registerMaterial` / `updateMaterialUniforms` / `unregisterMaterial`, `registerPrimitiveType(64..127, wgsl)` e `addPostProcessPass` / `removePostProcessPass` con parità A/B/C.
- [x] Worker ESM `RenderPass`: aggiornamento `renderWorkerProtocol` (rimozione definitiva di `"set-debug-overlay"`), `ctx.rendering.registerWorkerPass` / `updateWorkerPass`, migrazione `bounds-visualizer.ts` e `physics-debug.ts`.
- [x] `PluginSystem v3`: `ctx.engine: Hyperion`, `EventBus<EventMap>` tipizzato, `PluginInputAPI`, priorità hook + warning budget 2 ms, auto-cleanup completo su `unuse()` + eviction storage su `'entity:released'`, teardown topologico inverso + `{ cascade: true }`, `HyperionConfig.plugins`, unificazione `EntityHandle.data()` con storage engine.
- [x] `scripts/preflight.sh` verde e commit `feat(c4): Plugin System v3 (Mode A parity), Bind Group 3, Material API e primitive 64..127`.

### `C4.6` — Suite Integrazione, Check GPU Live (`Apple Metal-3`), Docs, Merge & Push
- [ ] `ts/src/c4-render-camera-plugins.test.ts` + 8 check GPU live in `ts/src/demo/c4-checks.ts` (integrati in `ts/src/demo/rendering-fx.ts`).
- [ ] `caffeinate -dimsu bash scripts/preflight.sh --full` → `16/16` PASS; commit suite + check demo.
- [ ] `/gpu-check` su Apple Metal-3 per tutti e 6 gli URL (`?mode=B&bench`, `?mode=C&bench`, `?mode=A&bench`, `?mode=auto&bench`, `?physics&mode=A`, `?physics&mode=B`) + 8 nuovi check `C4:` verdi + report `docs/plans/assets/2026-12-18-c4-blend-clip-rtt-camera-plugins/README.md`.
- [ ] Aggiornare `CLAUDE.md`, `MEMORY.md`, roadmap e questo piano; `scripts/preflight.sh` verde; commit docs, merge `--no-ff` su `master` e push su `origin/master`.
