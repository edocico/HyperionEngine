# Hyperion Engine — Public Tech Showcase

Unified public showcase (Masterplan §18) featuring:

1. **Hyperion Canvas (`#canvas`)** — collaborative infinite canvas built with `@hyperion/canvas-kit`: WGSL Infinite Grid Shader (lines/dots), infinite pan/zoom, marquee select, Transform Gizmo with smart guides & snap, Undo/Redo stack, CRDT multi-tab `BroadcastChannel` + simulated remote peer with JFA selection outlines, `+10K Elements` GPU culling stress, and live PNG/SVG/PDF export.
2. **Swarm 100K (`#swarm`)** — 100,000 autonomous boids + 8 apex predators powered by `RawAPI`, Rust/WASM 60Hz `velocity_system`, zero-alloc typed-array spatial hash flocking, interactive pointer attraction, and live `AdaptiveQualityController` (`ULTRA → HIGH → BALANCED → ECO`).

```bash
npm install
npm run dev
npm run build
```
