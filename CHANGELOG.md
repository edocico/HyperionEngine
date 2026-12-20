# Changelog

All notable changes to `hyperion-engine` are documented in this file.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-20

Initial public release of Hyperion Engine covering architecture milestones `C0`–`C14`.

### Added
- **Pure `extern "C"` WASM Architecture & `HyperionStore` (`crates/hyperion-core`):**
  - Custom zero-dependency dense SoA `HyperionStore` replacing `hecs` and eliminating `wasm-bindgen`/`wasm-pack`.
  - Binary Protocol v2 SPSC ring buffer (2 MB default, 8-byte 4-byte-aligned header, `CMD_FLAG_BATCH_CONT` atomic batches, plugin opcode range `64..127`, clean resync on unknown opcodes, `CommandTape` v2).
  - Generational multi-instance engine handle table (`engine_create`/`engine_destroy`), zero-import `PANIC_BUF`, and production lifecycle (`reset`, HSNP v5 snapshots, FNV-1a 64 `state_hash`).
- **Loop, Interpolation & ECS Ergonomics:**
  - Sub-step render interpolation (`prev_pos`/`prev_rot`/`prev_scale`, `engine_interpolation_alpha`), configurable `fixedTimestep`/`maxSubSteps`/`timeScale`, `renderMode: 'continuous' | 'on-demand'`, `requestRender()`.
  - `engine.spawn()` and `PrefabTemplate` default to `'2d'` (`{ mode: '3d' }` explicit).
  - `EntityHandle` hybrid shadow/live readback, `despawnRecursive()`, `unparent({ keepWorldTransform })`, hierarchical `visible`/`alpha` propagation, `anchor`/`pivot`, 2D affine skew, and full `RawAPI` parity.
- **Texture Model 3.0, Color Pipeline & KTX2/Basis:**
  - Linear/sRGB pipeline (`*-srgb` formats, sRGB→linear conversion for tint/gradient/lights, premultiplied alpha).
  - Hybrid 2-lane architecture (`Sized Binding Arrays` + `ext0..5` standalone lane via `texTable` indirection with generation guards and `compact({ textures: true })` defragmentation).
  - Wrap modes (`clamp`, `repeat`, `mirror-repeat`), 16× anisotropy, dynamic `createDynamicTexture`/`updateTexture`, and `BasisWorkerPool` multi-mip KTX2 transcoding (BC7/ASTC/ETC2/RGBA8).
- **Render Pipeline, Vectors, MSDF Text, Lighting 2.0 & Particles 2.0:**
  - Per-entity blend modes (`normal`, `additive`, `multiply`, `screen`, `erase`), opaque `alphaTest` cutout, hierarchical `clipRect`, stencil/alpha masking, `RenderTarget` (RTT), multi-viewport cameras, transparent canvas, MSAA `1×`/`4×`, Camera 2.0 (`zoomAtPoint`, `screenToWorld`, `worldToScreen`, optional perspective), and Bind Group 3 plugins with Mode A parity.
  - 2D vector primitives (`RoundedRect`, `CircleArc`, `NineSlice`, `Line 2.0` caps/joins/dashes, `Gradient 2.0` OkLab multi-stop, `BoxShadow 2.0`, cubic Bézier, polygons with holes, SVG paths, custom `Mesh2D`).
  - Complete MSDF `TextManager` (multi-line, wrap, alignment, kerning, rich text, effects, caret/selection hit-test, runtime `DynamicGlyphAtlas`).
  - 2D Lighting 2.0 (normal/specular/emissive maps, `sourceAngle`/`shadowHardness`, directional/spot/point/global/sprite lights, `gi` Radiance Cascades backend) and RenderGraph-integrated GPU Particle System 2.0.
- **Physics 2.0 (`physics-2d` & `physics-lite`):**
  - Full Rapier2D wiring (multi-collider offsets, convex/polyline/trimesh/compound/heightfield/halfspace shapes, `PhysicsHooks` one-way/conveyor, detailed contact events, `raycastAll`/`castShape`/`projectPoint`/distance queries, breakable/servo joints, character controller impulse solve).
  - Lightweight `physics: 'lite'` profile (spatial hash + AABB/Circle/OBB/SAT + trigger/raycast/castShape inside `HyperionStore`).
- **Input 2.0 & Picking/Interaction 2.0:**
  - Edge triggers, modifiers, multi-touch gestures, Gamepad API, IME/composition, priority `ActionMap` with rebinding and input buffering.
  - `SpatialGrid`-accelerated picking, analytic narrowphase per primitive, optional GPU Color-ID picking, `queryRect` marquee selection, scene-graph pointer bubbling, and `SelectionManager 2.0`.
- **Audio 2.0 & `crates/hyperion-audio`:**
  - Streaming music, hierarchical `AudioMixer` buses (`master`, `music`, `sfx`, `ui`), fades/crossfades, full transport (`pause`/`resume`/`seek`/`loopStart`/`loopEnd`), voice limiting/cooldown, DSP effects, Spatial 2.0 (HRTF/Doppler/orientation/`attachToEntity`), and zero-dependency Rust/WASM `AudioWorklet` DSP kernel (`24.25 KiB` gzip).
- **Resilience, Non-SAB Mode, DevTools & Time-Travel:**
  - Worker Supervisor 2.0 with runtime degradation (`A -> B -> C`), transparent `device.lost` recovery, and **Mode B-Transferable** for non-COOP/COEP environments (`COEP: credentialless` diagnostics).
  - Wired Time-Travel 2.0 (`replayFromTick`, `seek`, `stepForward`, `stepBackward`, lazy `CommandTape`, binary `HTAP`/JSON codecs), optional `./wasm-dev` (`dev-tools` TLV RPC), virtualized 100k `ecsInspectorPlugin`, `ProfilerOverlay 2.0`, and multi-phase `createHotSystem 2.0`.
- **Universal WebGPU, Public npm Packaging, Multi-Bundler & Multi-OS CI:**
  - WebGPU-only contract (`WebGpuUnavailableError` / `{ headless: true }`, no WebGL 2 fallback).
  - Automatic per-bucket storage-offset fallback when `indirect-first-instance` is absent (opaque draws & outline seeds).
  - Multi-width `cull.wgsl` subgroups (`[4, 128]`) with `@builtin(subgroup_id)` and `wg_sg_counter` fallback.
  - Real `probeWebGpuInWorker()` feature detection without user-agent sniffing (enabling Mode A on Safari & macOS Tauri WKWebView).
  - Public npm package (`sideEffects: false`, `engines.node >= 20`, conditional `browser`/`node` exports, 7 modular subpaths, sourcemaps + `declarationMap`, SSR guards, zero `node:*` in browser bundles).
  - Smoke tests for Vite 6, Webpack 5, Rollup 4, esbuild, Next.js 15 App Router, and Vanilla ESM, plus 6 standalone examples (`game-arcade`, `canvas-editor`, `desktop-tauri`, `desktop-electron`, `platformer-vertical-slice`, `showcase`).
- **Canvas Kit (`@hyperion/canvas-kit`), Framework Wrappers & Tech Showcase (`C14`):**
  - Zero-runtime-dep `@hyperion/canvas-kit` (`8` ESM entrypoints): `InfiniteViewportController`, WGSL `InfiniteGrid` shader (lines/dots, axes, Naga-validated), `MarqueeSelectionController`, `TransformGizmoController` with snap & smart guides, `CommandHistory` (transactions/coalescing), CRDT adapters (Memory LWW, Yjs, Loro, `BroadcastChannel`), and PNG/SVG/PDF exporters.
  - Zero-runtime-dep framework wrappers: `@hyperion/react` (`StrictMode`-safe `<HyperionCanvas>` + hooks), `@hyperion/svelte` (`hyperionCanvas` action + readable stores), and `@hyperion/vue` (`<HyperionCanvas>` + composables).
  - Unified Tech Showcase (`examples/showcase`): **Hyperion Canvas** and **Swarm 100K** (100,000 autonomous boids @ 60 FPS with adaptive quality), plus hardened `examples/desktop-electron` template (Electron 33+ with COOP/COEP header injection).
  - Cross-OS CI fix: POSIX relative paths for `tar -C` across smoke/E2E scripts on Windows MSYS2.
  - Public docs (`README.md`, `CHANGELOG.md`, `CONTRIBUTING.md`, updated `docs/deployment-guide.md`), TypeDoc + `cargo doc -D warnings`, WASM size/bench regression tracking, Playwright WebGPU E2E runner, and 3-OS GitHub Actions CI (`ubuntu-latest`, `macos-latest`, `windows-latest`, Node `20`/`22`/`24`).
- **Prefab 2.0, SceneManager, Unified AssetManager & Asset Pipeline 2.0 (`C12`):**
  - `Prefab 2.0`: recursive `children` hierarchies, nested `prefab` references with cycle detection (`MAX_PREFAB_DEPTH = 32`), full C5/C6/C7 component coverage (vectors, lighting, MSDF text, physics bodies/colliders/joints/character controllers, picking, `depth`, `transparent`, `textureKey`), arbitrary spawn-time overrides (`root`, dot-path `nodes`, `children`), strict validation, bottom-up `destroyAll()`, `Disposable`, and shared `applyPrefabNode`.
  - Unified `AssetManager` (`Assets` alias, `engine.assets`): manifest-driven loading (`texture`, `ktx2`, `audio`, `audioStream`, `font`, `json`, `text`, `binary`, `prefab`, `scene`), ref-counted bundles, deduplicated `backgroundLoadBundle`, monotonic multi-type progress, `AbortController` rollback, retry/backoff + jitter, timeout, custom `fetch`/async headers, and SSR-safe Cache API persistence.
  - `SceneManager` (`engine.scenes`): scene lifecycle with automatic entity/prefab/hook/bundle tracking and rollback on error, additive scenes with `pauseUnderlying`, fade/crossfade/custom transitions, validated JSON scene serialization with topological sort, and portable `"HYPS"` v1 base64 snapshot save/restore.
  - Asset Pipeline 2.0 (`hyperion-engine/asset-pipeline`): pure-TS PNG encoder/decoder (`node:zlib`), shelf atlas packer with configurable edge extrusion and power-of-2 sizing, `parseKTX2Metadata`/`buildRgba8Ktx2`, `toktx`/`basisu` build-time encoding wrapper (with pure-TS `rgba8` fallback), recursive multi-asset `scanAssets` grouping `KTX2Variants`, `generateAssetManifestCode`, and `hyperionAssets({ assetDir })`.
- **Game Kit (`@hyperion/game-kit`, `C13`):**
  - Standalone zero-runtime-dependency package under `packages/game-kit/` with 7 ESM + `.d.ts` entrypoints compiled strictly against `hyperion-engine`'s public `dist-lib/types/` surface.
  - Parsers for Aseprite JSON (hash/array, `frameTags`, `slices`, `layers`), TexturePacker JSON (rotated/trimmed/pivot), PixiJS/Phaser 3 (including MultiAtlas), and AngelCode BMFont (`.fnt` text + JSON, `bmfontToFontAtlas`, single-draw-call `BitmapText` `Mesh2D`).
  - `SpriteAnimator` (`loop`/`once`/`reverse`/`pingpong`/`pingpong_reverse`, finite `repeat`, intermediate frame events, rotated/trimmed compensation) & `AnimationStateMachine`.
  - GPU `ChunkedTilemap` (`Mesh2D` chunks, frustum culling, parallax, animated tiles, runtime `setTile`) for Tiled (`.tmj`) and LDtk (`.ldtk`), greedy-merged `compound`/`polyline`/`boxes` colliders, and merged shadow occluders.
  - Zero-alloc SoA-pooled `TweenManager` & pausable `TimerManager` (31 easings + `cubicBezier`/`step`/`spring`), `CameraController` (damping, deadzone, lookahead, zoom-aware bounds, quadratic `trauma²` shake).
  - 2D skeletal & skinned mesh animation (`Skeleton`, `SkeletonPose`, analytic `solveTwoBoneIK`, `SkeletonAnimator`, `BoneAttachment`, `SkinnedMesh2D`, `createRibbonSkinnedMesh`).
  - Standalone action/platformer vertical slice (`examples/platformer-vertical-slice/`) validated at locked 60.0 FPS in Mode A on Apple Metal-3 (`scripts/e2e-vertical-slice.mjs`).
### Fixed
- Initialize default orthographic camera projection in `Hyperion` constructor when canvas dimensions are already non-zero, so `engine.cam.viewProjection` and `engine.cam.zoom()` work immediately without requiring an explicit `resize()` call.
- Increase `ts/src/demo/lighting-sprite.test.ts` timeout for the 11-defect sequential test to avoid timeouts on loaded Windows CI runners.
