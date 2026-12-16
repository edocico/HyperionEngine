# Piano Esecutivo — Milestone `C3`: Texture Model 3.0, Color Pipeline sRGB/Lineare & KTX2/Basis

- **Data:** `2026-12-16`
- **Branch:** `feat/c3-texture-model-3-color-ktx2` (da `master @ edd3771`)
- **Riferimento roadmap:** [`docs/plans/2026-12-15-competitive-readiness-roadmap.md`](2026-12-15-competitive-readiness-roadmap.md) § `C3`
- **Decisioni congelate rilevanti:**
  - **Decisione `5A`:** strategia WebGPU-Only (nessun fallback WebGL 2).
  - **Decisione `3`:** architettura texture ibrida a 2 corsie (`Sized Binding Arrays` quando supportato + fallback `Tier + Standalone Bank` con tabella di indirection GPU `texTable`) sotto l'unica API unificata `TextureHandle`.

---

## Sub-decisioni Architetturali `C3`

1. **Color Pipeline sRGB ↔ Lineare + Premultiplied Alpha:**
   - Texture albedo in formati `*-srgb` (`rgba8unorm-srgb`, `bc7-rgba-unorm-srgb` → `bc7-rgba-srgb`, `astc-4x4-srgb`, `etc2-rgba8unorm-srgb`) per decodifica hardware al campionamento; mappe dati lineari (`colorSpace: 'linear'`) in `*-unorm` su slot standalone nativi.
   - Tint, stop di gradiente, colori `box-shadow`, testo MSDF, luci e ambiente convertiti sRGB→lineare prima del blending/accumulazione HDR su `scene-hdr` / `light-buffer`; `fxaa-tonemap.wgsl` applica `linearToSrgb(tonemap(hdr))` prima di scrivere sullo `swapchain`.
   - Upload bitmap/canvas premoltiplicati in spazio lineare su GPU tramite `GpuMipmapGenerator.premultiplyIntoLayer(...)` (o LUT IEC 61966-2-1 per buffer `Uint8Array`/`ImageData`), evitando la premoltiplicazione sRGB incoerente di `copyExternalImageToTexture(..., premultipliedAlpha: true)`.
   - Branch trasparente `ForwardPass` con blend premoltiplicato `{ one, one-minus-src-alpha }`.

2. **Indirection `texTable` + Deframmentazione VRAM:**
   - Tabella GPU `@group(1) @binding(10) var<storage, read> texTable: array<TexTableEntry>` (`3072` voci × `16 B` = `49,152 B`: 4 tier + 4 overflow × 256 + 1024 slot standalone).
   - Validazione hardware della `generation` per bloccare handle stantii post-`unloadTexture()`, dimensioni pixel native `(width, height)` reali per LOD/clamp e deframmentazione fisica reale dei layer in `shrinkUnusedTiers()` senza invalidare gli `TextureHandle` esistenti.

3. **Architettura Ibrida 2-Corsie (`Sized Binding Arrays` + Fallback Standalone Bank) & Wrap/Anisotropia:**
   - **Corsia A (Core WebGPU / Naga / Compatibility):** `ext0Tex..ext5Tex` (`6` slot standalone inline su bindings `15..20`, totale `15 <= 16` sampled textures) con bank-switching multi-pass oltre i 6 slot attivi.
   - **Corsia B (`Sized Binding Arrays`):** quando `detectSizedBindingArrays(device)` conferma supporto e `maxSize > 0`, `preparePrimitivePrelude` sostituisce il blocco standalone fallback con `binding_array<texture_2d<f32>, N>`.
   - `addressModeU/V` (`clamp-to-edge`, `repeat`, `mirror-repeat`), `maxAnisotropy` (`textureSampleGrad` con `dpdx`/`dpdy` pre-wrap) e `createDynamicTexture` / `updateTexture` (in-place o con resize sullo stesso handle).

4. **KTX2 / Basis Worker Pool, ETC2, Multi-Mip & Streaming:**
   - `BasisTranscoder` esteso a `'bc7' | 'astc' | 'etc2' | 'rgba8'` (`cTFETC2_RGBA`) con transcoding completo di tutti i mip level e pool `BasisWorkerPool` (`ts/src/basis-worker.ts`) con fallback inline per ambienti senza Worker.
   - `KTX2StreamLoader` + `StreamingScheduler` cablati su `TextureManager.streamKTX2Texture()` / `engine.streamTexture()` + `Renderer.render()`.

---

## Checklist Esecutiva `C3`

### `C3.1` — Color Pipeline (`sRGB ↔ Linear`), Premultiplied Alpha & Clean Mipmaps
- [x] **RED:** test unitari su `color.ts` (IEC 61966-2-1, LUT premultiply sRGB), `capabilities.ts` (ETC2), `formats.ts`, `mipmap-generator.test.ts` (bleed clamping sub-rect + premultiply pass), `primitive-shaders.test.ts` & `light-accum-stage.test.ts`.
- [x] **GREEN:** implementare `color.ts`, aggiornare `capabilities.ts`, `formats.ts`, `mipmap-blit.wgsl` (`MipParams` senza gap), `mipmap-generator.ts`, `prelude.wgsl`, 6 shader primitivi, `forward-pass.ts`, `light-accum-stage.ts`, `light-accum.wgsl`, `outline-pass.ts`, `fxaa-tonemap.wgsl`, `entity-handle.ts` e aspettative demo.
- [x] **Verify & Commit (`C3.1`):** `scripts/preflight.sh`, commit `feat(c3): pipeline colore sRGB/lineare, premultiplied alpha e mipmap generator senza bleed`.

### `C3.2` — GPU `texTable` Indirection, Generation Guard & Deframmentazione VRAM
- [x] **RED:** test per protocollo `standaloneTier = 4`, `texTable` generation mismatch, dimensione nativa e deframmentazione tier (`shrinkUnusedTiers` compatta layer sparsi mantenendo validi gli handle).
- [x] **GREEN:** aggiornare `protocol/protocol.json` + `gen-protocol.mjs`, `texture-manager.ts`, `primitive-bindings.ts`, `prelude.wgsl`, `light-accum.wgsl`, `quad.wgsl`, `renderer.ts`.
- [x] **Verify & Commit (`C3.2`):** `scripts/preflight.sh`, commit `feat(c3): tabella indirection GPU texTable, validazione generation e deframmentazione VRAM reale`.

### `C3.3` — Corsie Ibride >512 px / Standalone, Wrap/Aniso, Texture Dinamiche & `gpuTextureBytes`
- [x] **RED:** test per >512 px auto-standalone, `StandaloneTexture.handle`, `Binding Array` prelude patching, `addressModeU/V` + `maxAnisotropy`, `createDynamicTexture`/`updateTexture` (A/B/C) e `memoryStats.gpuTextureBytes`.
- [x] **GREEN:** aggiornare `types.ts`, `shader-registry.ts`, `primitive-bindings.ts`, `prelude.wgsl`, `quad.wgsl`, `forward-pass.ts`, `renderer.ts`, `texture-manager.ts`, `remote-texture-mirror.ts`, `render-worker-protocol.ts`, `render-worker-runtime.ts`, `worker-bridge.ts`, `hyperion.ts`.
- [x] **Verify & Commit (`C3.3`):** `scripts/preflight.sh`, commit `feat(c3): architettura ibrida Binding Arrays/Standalone >512px, wrap/aniso, texture dinamiche e gpuTextureBytes`.

### `C3.4` — Basis Worker Pool, ETC2, Multi-Mip KTX2, Streaming & Fixture Reali
- [x] **RED:** test su `ktx2-parser.ts` (ETC2 + DFD sRGB/premul), `BasisTranscoder.transcodeAllMips` su `.ktx2` reale in Node (`bc7`, `astc`, `etc2`, `rgba8`), `BasisWorkerPool`, `KTX2StreamLoader` + `StreamingScheduler`.
- [x] **GREEN:** implementare `ktx2-parser.ts`, `basis-transcoder.ts`, `basis-worker.ts`, `basis-worker-pool.ts`, `ktx2-stream-loader.ts`, `texture-streaming.ts`, `texture-manager.ts`, `build-lib.mjs`, generare fixture `ts/public/textures/c3-quadrant-{uastc,rgba8-srgb}.ktx2`.
- [x] **Verify & Commit (`C3.4`):** `scripts/preflight.sh`, commit `feat(c3): Basis Worker pool, supporto ETC2, multi-mip KTX2, streaming reale e fixture .ktx2`.

### `C3.5` — Suite Integrazione `C3` & 7 Check GPU Live
- [ ] Implementare `ts/src/c3-texture-color-ktx2.test.ts`.
- [ ] Implementare `ts/src/demo/texture3-checks.ts` (7 check C3) e cablarlo in `ts/src/demo/primitives.ts`.
- [ ] **Verify & Commit (`C3.5`):** `scripts/preflight.sh`, commit `test(c3): suite integrazione C3 e 7 check GPU live nell'harness`.

### `C3.6` — Verifica Completa (`--full` + Apple Metal-3 `/gpu-check`), Docs, Merge & Push
- [ ] `caffeinate -dimsu bash scripts/preflight.sh --full` → `16/16` PASS (`naga`, `test:pack-smoke`, WASM budget, zero import).
- [ ] `/gpu-check` su Apple Metal-3 per tutti e 6 gli URL (`?mode=B&bench`, `?mode=C&bench`, `?mode=A&bench`, `?mode=auto&bench`, `?physics&mode=A`, `?physics&mode=B`) + 7 nuovi check `C3` verdi + report `docs/plans/assets/2026-12-16-c3-texture-model-3-color-ktx2/README.md`.
- [ ] Aggiornare `CLAUDE.md`, `MEMORY.md`, roadmap e questo piano; `scripts/preflight.sh` verde; commit docs, merge `--no-ff` su `master` e push su `origin/master`.
