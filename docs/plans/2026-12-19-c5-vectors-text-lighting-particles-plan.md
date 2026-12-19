# Piano Esecutivo — Milestone `C5`: Primitive Vettoriali 2D, Testo MSDF 2.0, Lighting 2.0 & Particelle GPU 2.0

- **Branch:** `feat/c5-vectors-text-lighting-particles` (da `master @ 40a6a60`)
- **Roadmap:** [`docs/plans/2026-12-15-competitive-readiness-roadmap.md`](2026-12-15-competitive-readiness-roadmap.md)
- **Data:** 2026-12-19
- **Prerequisiti completati:** `C0`, `C1`, `C2`, `C3`, `C4`
- **Vincoli invariati:** zero dipendenze runtime TS, `DRAWABLE_PRIM_TYPES = 6` (`indirect-args = 480 B`), limite `<= 8` storage buffer e `<= 16` sampled texture per shader stage, core WASM `< 200 KB` gzip, physics WASM `< 400 KiB` gzip, range plugin `64..127` intatto.

---

### `C5.1` — Primitive Vettoriali 2D Complete & `MeshHandle` Reale
- [x] Protocollo SSOT (`protocol/protocol.json`): aggiungere primitive built-in `7: RoundedRect`, `8: CircleArc`, `9: NineSlice`, `10: Gradient2`, `11: Mesh2D` (mantenendo `drawablePrimTypes: 6`) e comandi Mode A `"create-mesh"`, `"update-mesh"`, `"destroy-mesh"`; aggiornare `command_processor.rs` per accettare `0..=11` e `64..=127` e rigenerare protocollo + WASM core/physics.
- [x] `entityExt` stride-2 (`32 B/entità`, 2 `vec4f`: `ext0` per alphaTest/alphaMask/parametri vettore-testo-ombra, `ext1` per normal/emissive/specular) in `EntityRenderState`, `ForwardPass` e `prelude.wgsl`.
- [x] Upgrade `line.wgsl` (tinta RGB, cap `butt`/`round`/`square`, `dashOffset`) e `box-shadow.wgsl` (`spread`, `inset`).
- [x] Nuovi shader vettoriali `7..11` (`ts/src/render/vector-shaders.ts`) composti con `prelude.wgsl` e validati con Naga tramite `dump-composed-wgsl.test.ts`.
- [x] Motore geometrico pure-TS (`ts/src/vector/gradient-lut.ts`, `triangulate.ts`, `polyline.ts`, `svg-path.ts`) + `MeshManager` (`ts/src/render/mesh-manager.ts`) con parità Mode A/B/C e API su `Hyperion`/`EntityHandle` (`createMesh`/`updateMesh`/`destroyMesh`, `roundedRect`, `circle`, `ellipse`, `arc`, `sector`, `nineSlice`, `line`, `gradient2`, `boxShadow`, `polyline`, `cubicBezier`, `polygon`, `svgPath`).
- [x] Test unitari verdi, `scripts/preflight.sh` 10/10 PASS e commit `feat(c5): primitive vettoriali 2D, Gradient 2.0 OkLab, Line/BoxShadow 2.0 e MeshHandle 2D`.

### `C5.2` — Testo MSDF 2.0 & Generazione Dinamica Glifi a Runtime
- [x] `font-atlas.ts`: parsing `kerning` (`kerningMap`) e supporto atlas `>= 1024/2048` su corsia standalone `C3`.
- [x] `text-layout.ts`: multi-linea `\n`/`\r\n`, word-wrap (`maxWidth`), `align`/`verticalAlign`, kerning, `lineHeight`, `letterSpacing`, UTF-16 surrogate pairs, BiDi/RTL leggero, rich text `TextSpan[]`, `hitTestText` e `getSelectionRects`.
- [x] `dynamic-glyph-atlas.ts`: shelf-packed dynamic SDF atlas (Felzenszwalb-Huttenlocher 2D EDT) + companion color emoji atlas con upload incrementale via `createDynamicTexture`/`updateTexture` e fallback headless.
- [x] `msdf-text.wgsl`: outline, glow/shadow via `ext0.zw` e `applyLighting` opt-in in `msdf_fs`.
- [x] `TextManager` completo ed esportato + `engine.text` / `entity.text()` (pooling glifi figli, cleanup su `destroy()`, parità Mode A/B/C).
- [x] Test unitari verdi, `scripts/preflight.sh` 10/10 PASS e commit `feat(c5): Testo MSDF 2.0, TextManager, rich layout, hit-test e atlas glifi dinamici runtime`.

### `C5.3` — Lighting 2D 2.0 (Normal/Specular/Emissive, Opt-in Primitives, GI Radiance Cascades)
- [x] `applyLighting` opt-in su `line`, `msdf-text`, `bezier`, `box-shadow` e primitive vettoriali `7..11` (default unlit invariato).
- [x] `light-buffer` a `2 * groupCount` layer (irradianza diffusa + direzione luce dominante MRT) + normal map, Blinn-Phong specular ed emissive HDR via `ext1` dentro il limite 16 sampled texture; API `normalMap`, `emissiveMap`, `specular`.
- [x] `sourceAngle`/`shadowHardness` per luce (`lightExtra` storage buffer), maschere separate `receiverLayers`/`occluderLayers`, `maxSdfSets`/`sdfLodScale` in `LightingQuality`, mipmap dinamici sui cookie sprite.
- [x] Backend reale `'gi'` (2D Radiance Cascades: `RadianceCascadesPass` + `radiance-cascades.wgsl` + aggiornamento `storage-budget.test.ts` `16 -> 17`).
- [x] Test unitari verdi, `scripts/preflight.sh` 10/10 PASS e commit `feat(c5): Lighting 2.0 con normal/specular/emissive, GI Radiance Cascades, maschere separate e cookie mipmaps`.

### `C5.4` — Particelle GPU 2.0 Integrate nel `RenderGraph`
- [x] Struct `Particle` 64 B (`16 f32`) ed estensione retrocompatibile `ParticleEmitterConfig` (posizione statica, depth, space `world`/`local`, blend `alpha`/`additive`, `receivesLight`, texture/flipbook, rotazione/velocità angolare/`alignToVelocity`, forme `point`/`circle`/`ring`/`box`/`cone`, `oneShot`/`bursts`, curve multi-stop colore/size, drag/turbolenza/attrattori).
- [x] Indirect draw sui soli vivi (`aliveIndices` + `indirectArgs`), batching multi-emitter per stato pipeline, sync `O(tracked)` tramite `slotOf()`, API `burstParticles`, `updateParticleEmitter`, `pauseParticleEmitter`, `resumeParticleEmitter`, `stopParticleEmitter` con parità Mode A/B/C (`"particle-update"`, `"particle-burst"`, `"particle-control"`).
- [x] `ParticlePass` nel `RenderGraph` (`scene-hdr`, prima di Bloom/Outline/FXAA, profiler stages `particles/simulate` e `particles/render`), rimozione del draw post-graph sullo swapchain.
- [x] Test unitari verdi, `scripts/preflight.sh` 10/10 PASS e commit `feat(c5): Particelle GPU 2.0 nel RenderGraph con indirect draw, flipbook, blend additivo, forme, curve e forze`.

### `C5.5` — Suite Integrazione, 10 Check GPU Live (`Apple Metal-3`), Docs, Merge & Push
- [ ] `ts/src/c5-vectors-text-lighting-particles.test.ts` + 10 check GPU live (`c5-vector-text-checks.ts`, `c5-lighting-checks.ts`, `c5-particle-checks.ts`).
- [ ] `caffeinate -dimsu bash scripts/preflight.sh --full` → `16/16` PASS; commit `test(c5): suite integrazione C5 e 10 check GPU live`.
- [ ] `/gpu-check` su Apple Metal-3 per tutti e 6 gli URL (`?mode=B&bench`, `?mode=C&bench`, `?mode=A&bench`, `?mode=auto&bench`, `?physics&mode=B`, `?physics&mode=A`) + 10 nuovi check `C5:` verdi + report `docs/plans/assets/2026-12-19-c5-vectors-text-lighting-particles/README.md`.
- [ ] Aggiornare `CLAUDE.md`, `MEMORY.md`, roadmap e questo piano; `scripts/preflight.sh` verde; commit docs, merge `--no-ff` su `master` e push su `origin/master`.
