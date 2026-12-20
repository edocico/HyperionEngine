# `@hyperion/canvas-kit`

Infinite canvas editor toolkit built on top of `hyperion-engine`'s public API with **zero runtime dependencies**.

## Entrypoints

- `@hyperion/canvas-kit` — full barrel re-export
- `@hyperion/canvas-kit/viewport` — `InfiniteViewportController` (pan/zoom, cursor anchor, inertia, fit/reset)
- `@hyperion/canvas-kit/grid` — `InfiniteGrid`, `INFINITE_GRID_WGSL`, `computeAdaptiveGridStep`, `createInfiniteGridPlugin`
- `@hyperion/canvas-kit/marquee` — `MarqueeSelectionController` (click/drag marquee, GPU overlay, exclusions)
- `@hyperion/canvas-kit/gizmo` — `TransformGizmoController`, `computeSmartGuides`, `snapValueToGrid`, `snapAngle`
- `@hyperion/canvas-kit/history` — `CommandHistory`, transactions, coalescing, `createTransformHistoryCommand`
- `@hyperion/canvas-kit/crdt` — `CanvasDocument`, `MemoryCrdtAdapter`, `createYjsAdapter`, `createLoroAdapter`, `BroadcastChannelTransport`, `CrdtBridge`, `createCrdtPlugin`
- `@hyperion/canvas-kit/export` — `exportSceneToSvg`, `exportSceneToPdf`, `exportSceneToPng`, `exportCanvasToPng`, `encodeRgbaToPng`, `rasterizeSceneToRgba`

## Build & Verify

```bash
node scripts/build-canvas-kit.mjs
npx --prefix ts vitest run --config packages/canvas-kit/vitest.config.ts
node scripts/smoke-canvas-kit.mjs
```
