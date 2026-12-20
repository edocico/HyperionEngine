# Hyperion Example: Game Arcade

Minimal 2D arcade collector built strictly against the public `hyperion-engine` API:

- `hyperion-engine` (`Hyperion`, `ActionMap`, `EntityHandle` default `'2d'`, `WebGpuUnavailableError`)
- `hyperion-engine/physics-lite` (`physics: 'lite'` sensors & collision events)
- `hyperion-engine/lighting` (`LightingAPI` 2D point lighting)
- `hyperion-engine/audio` (`AudioManager` lazy unlock)

## Run

```bash
npm install
npm run dev
```

## Build & Type-Check

```bash
npm run build
```
