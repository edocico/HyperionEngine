# Hyperion Example: Canvas Editor

On-demand infinite 2D vector canvas built strictly against the public `hyperion-engine` API:

- `renderMode: 'on-demand'` + `requestRender()`
- Vector primitives (`roundedRect`, `circle`, `boxShadow`, `gradient`, `line`)
- Pan & `camera.zoomAtPoint()` wheel zoom
- `picking.hitTest()` + marquee `picking.queryScreenRect()` + `selection` + `enableOutlines()`
- Optional `ProfilerOverlay` from `hyperion-engine/debug`

## Run

```bash
npm install
npm run dev
```

## Build & Type-Check

```bash
npm run build
```
