# `@hyperion/game-kit`

High-level, zero-runtime-dependency 2D game toolkit built strictly on top of the public [`hyperion-engine`](https://www.npmjs.com/package/hyperion-engine) API.

## Modules & Subpath Exports

| Subpath | Features |
|---|---|
| `@hyperion/game-kit/parsers` | Aseprite JSON (hash/array, tags, slices, layers), TexturePacker JSON (`rotated`, `trimmed`, `pivot`), PixiJS & Phaser 3 (including MultiAtlas), AngelCode BMFont (`.fnt` text + JSON), `bmfontToFontAtlas`, and single-draw-call `BitmapText` (`Mesh2D`). |
| `@hyperion/game-kit/animation` | `SpriteAnimator` (`loop`/`once`/`reverse`/`pingpong`/`pingpong_reverse`, finite `repeat`, frame events, rotated/trimmed compensation) & `AnimationStateMachine` (typed params, auto-consumed triggers, priorities, wildcard `'*'`, `exitTime`). |
| `@hyperion/game-kit/tilemap` | Tiled (`.tmj`, CSV/array/uncompressed-base64, infinite chunks, nested groups, multi-tileset, flip flags H/V/D, animations, Y-up objects) & LDtk (`.ldtk`, `IntGrid`/`Tiles`/`AutoLayer`/`Entities`), `ChunkedTilemap` (GPU `Mesh2D` chunks, frustum culling, parallax, runtime `setTile`), greedy-merged `compound`/`polyline`/`boxes` colliders, and merged shadow occluders. |
| `@hyperion/game-kit/timing` | 31 standard easing functions + `cubicBezier`/`step`/`spring`, zero-alloc SoA-pooled `TweenManager` (generational handles, `yoyo`, `repeat`, `sequence`/`parallel`, `EntityHandle` property binding), and pausable `TimerManager`. |
| `@hyperion/game-kit/camera` | `CameraController` (frame-rate-independent exponential damping, deadzone, velocity lookahead, zoom-aware world bounds clamping, smooth zoom, quadratic `trauma²` screen shake). |
| `@hyperion/game-kit/skeleton` | `Skeleton` & flat SoA `SkeletonPose` FK hierarchy, analytic `solveTwoBoneIK`, `SkeletonAnimator` (shortest-angle rotation, crossfade blending, timeline events), `BoneAttachment`, and `SkinnedMesh2D` linear blend skinning (single `Mesh2D` draw call) + `createRibbonSkinnedMesh`. |

## Quick Start

```ts
import { Hyperion } from 'hyperion-engine';
import {
  parseAseprite,
  clipsFromAtlas,
  SpriteAnimator,
  parseTiledMap,
  ChunkedTilemap,
  CameraController,
  TweenManager,
  TimerManager,
} from '@hyperion/game-kit';
```

## License

MIT
