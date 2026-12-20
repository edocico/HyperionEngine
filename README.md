# Hyperion Engine

Web-native 2D/2.5D game and infinite canvas engine pairing a zero-dependency Rust/WASM dense SoA simulation core (`HyperionStore`) with a TypeScript/WebGPU rendering pipeline.

- **Zero runtime TypeScript dependencies** (only `@webgpu/types` for ambient GPU types).
- **Pure `extern "C"` zero-import WASM ABI** across 5 modular builds (`core`, `core-dev`, `physics-lite`, `physics-2d`, and `audio`).
- **WebGPU-only strategy** (no WebGL 2 fallback): explicit `WebGpuUnavailableError` when WebGPU is absent, or `{ headless: true }` for simulation-only / SSR execution.
- **Multi-threaded isolation**: Mode A (3 threads: Main + ECS Worker + Render Worker), Mode B-SAB, Mode B-Transferable (no COOP/COEP required), and Mode C (single thread).

## Installation

```bash
npm install hyperion-engine
```

Requires **Node.js `>=20`** for consumers (`24` pinned for local repository development).

## Quick Start (Vite)

```ts
// vite.config.ts
import { defineConfig } from 'vite';
import { hyperionVite } from 'hyperion-engine/asset-pipeline';

export default defineConfig({
  plugins: [hyperionVite()],
});
```

```ts
// src/main.ts
import { Hyperion, WebGpuUnavailableError } from 'hyperion-engine';

const canvas = document.getElementById('canvas') as HTMLCanvasElement;

try {
  const engine = await Hyperion.create({
    canvas,
    preferredMode: 'auto', // Mode A -> Mode B-SAB -> Mode B-Transferable -> Mode C
  });

  // spawn() defaults to { mode: '2d' }; pass { mode: '3d' } for 3D entities
  const box = engine.spawn()
    .position(0, 0)
    .scale(2, 2)
    .tint(0.2, 0.7, 1.0, 1.0);

  engine.addHook('preTick', (dt) => {
    box.rotation(performance.now() * 0.001);
    void dt;
  });

  engine.start();
} catch (err) {
  if (err instanceof WebGpuUnavailableError) {
    console.error(`WebGPU unavailable (${err.reason}):`, err.message);
  } else {
    throw err;
  }
}
```

## Architecture Overview

| Layer | Technology | Role |
|---|---|---|
| Simulation (`crates/hyperion-core`) | Rust → WASM (no `wasm-bindgen`) | Dense GPU-native SoA `HyperionStore`, Binary Protocol v2 SPSC ring buffer (2 MB default), fixed-timestep loop with sub-step interpolation, optional `physics-lite` / `physics-2d` (Rapier2D) / `dev-tools` |
| Audio DSP (`crates/hyperion-audio`) | Rust → WASM (`AudioWorklet`) | Zero-dependency real-time DSP kernel (SVF filter, Freeverb, lookahead limiter, DC blocker, metering) |
| Rendering (`ts/src/render/`) | TypeScript + WebGPU | `RenderGraph`, GPU compute culling (multi-width subgroups `[4, 128]`), per-bucket fallback without `indirect-first-instance`, Texture Model 3.0 (sRGB/linear, KTX2/Basis worker pool, Binding Arrays + standalone), 2D vectors, MSDF text, 2D lighting (incl. GI), GPU particles, Bloom/Outline/FXAA/Tonemap |
| Workers (`ts/src/engine-worker.ts`, `render-worker.ts`) | ES Module Workers | Mode A (`SAB + OffscreenCanvas + WebGPU in Worker`, real `probeWebGpuInWorker()` with no UA sniff), Mode B-SAB, Mode B-Transferable (`ArrayBuffer` pool without COOP/COEP), Mode C |

## Modular Subpath Exports

| Subpath | Description |
|---|---|
| `hyperion-engine` | Core `Hyperion` facade, `EntityHandle`, `RawAPI`, `CameraAPI`, `PrefabRegistry` 2.0, `SceneManager`, `AssetManager`/`Assets`, Input/Picking 2.0, Texture/Color/Vector/Text/Particle APIs, Plugin System v3 |
| `hyperion-engine/physics` | Full Rapier2D `PhysicsAPI`, event drainers, wire constants, and `loadPhysicsWasm()` |
| `hyperion-engine/physics-lite` | Lightweight SAT/trigger/raycast `PhysicsAPI` subset and `loadPhysicsLiteWasm()` |
| `hyperion-engine/basis` | KTX2 parser, `BasisTranscoder`, `BasisWorkerPool`, `KTX2StreamLoader`, `StreamingScheduler` |
| `hyperion-engine/lighting` | `LightingAPI`, `deriveLightGroups`, SDF geometry helpers |
| `hyperion-engine/audio` | Audio 2.0 (`AudioManager`, `AudioMixer`, `PlaybackEngine`, DSP effects, `AudioWorklet` WASM bridge) |
| `hyperion-engine/replay` | Time-Travel 2.0 (`CommandTapeRecorder`, binary `HTAP`/JSON codecs, `ReplayPlayer`, `SnapshotManager`) |
| `hyperion-engine/debug` | `ProfilerOverlay 2.0`, `ecsInspectorPlugin` (TLV RPC, virtualized 100k), `boundsVisualizerPlugin`, `physicsDebugPlugin`, `createHotSystem 2.0`, `loadCoreDevWasm()` |
| `hyperion-engine/asset-pipeline` | Node build-time multi-asset scanner, `KTX2Variants` manifest codegen, pure-TS PNG codec, atlas packer with edge extrusion, KTX2/Basis encoder hook, `hyperionAssets()`, and `hyperionVite()` |
| `hyperion-engine/wasm` | Default core WASM binary |
| `hyperion-engine/wasm-dev` | Optional core WASM binary with `dev-tools` TLV exports |
| `hyperion-engine/wasm-physics` | Rapier2D `physics-2d` WASM binary |
| `hyperion-engine/wasm-physics-lite` | Lightweight `physics-lite` WASM binary |
| `hyperion-engine/wasm-audio` | `hyperion-audio` real-time DSP WASM binary |

## Bundler & SSR Compatibility

All runtime entrypoints use conditional `browser` / `node` exports (`dist-lib/*.js` has zero `node:*` imports and relative-only ESM imports; `dist-lib/node/*.js` enables Node ESM `node:fs/promises` loading). `sideEffects: false`, JS sourcemaps, and `.d.ts.map` declaration maps are included.

Verified consumer build matrix (`npm --prefix ts run test:bundlers`):
- **Vite 6** (with `hyperionVite()`)
- **Webpack 5** (`target: 'web'`)
- **Rollup 4** (`@rollup/plugin-node-resolve`)
- **esbuild** (`platform: 'browser'`, `splitting: true`)
- **Next.js 15 App Router** (Server Component + `'use client'` Component)
- **Vanilla ESM** (direct relative imports, zero bare specifiers)

## WASM Binary Sizes

Measured release builds (gzipped):

| Build | Raw | Gzip | CI Gate |
|---|---:|---:|---|
| `core` | `133,398 B` | `49,081 B` (`47.93 KiB`) | `<= 200 KiB` |
| `core-dev` (optional) | `178,987 B` | `60,406 B` (`58.99 KiB`) | optional |
| `physics-lite` | `219,706 B` | `83,768 B` (`81.80 KiB`) | `<= 95 KiB` (`delta <= 40 KiB`) |
| `physics-2d` (Rapier2D) | `1,001,371 B` | `392,337 B` (`383.14 KiB`) | `<= 400 KiB` |
| `audio` (`AudioWorklet`) | `57,398 B` | `24,830 B` (`24.25 KiB`) | `<= 30 KiB` |

## Cross-Origin Isolation (COOP / COEP)

For zero-copy `SharedArrayBuffer` and Mode A / Mode B-SAB, serve:

```http
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: credentialless
```

(`require-corp` is also supported.) Without COOP/COEP headers, Hyperion automatically uses **Mode B-Transferable** (off-main-thread Worker over pooled `ArrayBuffer` transfers) and reports diagnostics via `engine.crossOriginDiagnostics`. See [`docs/deployment-guide.md`](docs/deployment-guide.md) for Vercel, Netlify, Cloudflare Pages, GitHub Pages, Electron, Tauri v2, Nginx, and Apache.

## Companion Packages

- [`@hyperion/game-kit`](packages/game-kit) — Aseprite/TexturePacker/Pixi/Phaser/BMFont parsers, `SpriteAnimator`/FSM, GPU `ChunkedTilemap` (Tiled/LDtk + colliders/occluders), zero-alloc tweens/timers, `CameraController`, and 2D skeletal/skinned mesh animation (`0` runtime deps)
- [`@hyperion/canvas-kit`](packages/canvas-kit) — Infinite pan/zoom viewport, WGSL `InfiniteGrid` shader, marquee select, `TransformGizmoController` with snap & smart guides, undo/redo history, CRDT adapters (Memory/Yjs/Loro + `BroadcastChannel`), and PNG/SVG/PDF export (`0` runtime deps)
- [`@hyperion/react`](packages/react) — `StrictMode`-safe React 18/19 `<HyperionCanvas>` & hooks (`0` runtime deps)
- [`@hyperion/svelte`](packages/svelte) — Svelte 4/5 `hyperionCanvas` action & readable stores (`0` runtime deps)
- [`@hyperion/vue`](packages/vue) — Vue 3 `<HyperionCanvas>` & composables (`0` runtime deps)

## Standalone Examples

- [`examples/game-arcade`](examples/game-arcade) — 2D arcade collector with `physics: 'lite'`, `ActionMap`, 2D lighting, and Audio 2.0
- [`examples/canvas-editor`](examples/canvas-editor) — On-demand infinite vector canvas with `roundedRect`/`circle`/`boxShadow`, `zoomAtPoint`, marquee `queryRect`, outlines, and `ProfilerOverlay`
- [`examples/desktop-tauri`](examples/desktop-tauri) — Tauri v2 desktop template with live Mode/transport/`probeWebGpuInWorker()` diagnostics HUD
- [`examples/desktop-electron`](examples/desktop-electron) — Hardened Electron 33+ desktop template with COOP/COEP header injection and live diagnostics HUD
- [`examples/platformer-vertical-slice`](examples/platformer-vertical-slice) — Full action/platformer vertical slice built on [`@hyperion/game-kit`](packages/game-kit) (`ChunkedTilemap` Tiled/LDtk, `compound` physics colliders, Aseprite/TexturePacker/BMFont, `SkinnedMesh2D` cape + 2-bone IK guardian, 2D lighting & shadows, Audio 2.0, `localStorage` save/load)
- [`examples/showcase`](examples/showcase) — Public Tech Showcase (Masterplan §18): **Hyperion Canvas** (`@hyperion/canvas-kit` collaborative infinite canvas with CRDT & PNG/SVG/PDF export) + **Swarm 100K** (100,000 autonomous boids @ 60 FPS with adaptive quality)

## Documentation & Contributing

- Deployment guide: [`docs/deployment-guide.md`](docs/deployment-guide.md)
- Changelog: [`CHANGELOG.md`](CHANGELOG.md)
- Contributing & validation pipeline: [`CONTRIBUTING.md`](CONTRIBUTING.md)
- TypeScript API docs: `npm --prefix ts run docs:ts` (TypeDoc → `ts/docs-api/`)
- Rust API docs: `npm --prefix ts run docs:rust` (`cargo doc -D warnings` → `target/doc/`)

## License

MIT — see [`LICENSE`](LICENSE).
