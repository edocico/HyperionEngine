# `@hyperion/react`

StrictMode-safe React 18/19 bindings for Hyperion Engine (**zero runtime dependencies**).

- `<HyperionCanvas>` creates a fresh `<canvas>` inside a container `<div>` per effect lifecycle so React `<StrictMode>` double-mounts never trigger `InvalidStateError` on `OffscreenCanvas` transfer.
- Hooks: `useHyperion`, `useHyperionContext`, `useEntity`, `useHyperionHook`, `useSelection` (`useSyncExternalStore`), `useHyperionStats`.
