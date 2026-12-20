# Hyperion Example: Desktop (Tauri v2)

Minimal Tauri v2 desktop template wrapping a Hyperion WebGPU app with live runtime diagnostics (`mode`, `transport`, `crossOriginDiagnostics`, `probeWebGpuInWorker()`, `memoryStats`).

## Frontend Dev & Build

```bash
npm install
npm run dev
npm run build
```

## Tauri v2 Desktop App

Requires the Tauri v2 CLI (`@tauri-apps/cli`) and platform WebView prerequisites:

```bash
npm run tauri:dev
npm run tauri:build
```

See `src-tauri/tauri.conf.json` for the Tauri v2 CSP (`'wasm-unsafe-eval'`, `worker-src 'self' blob:`) and COOP/COEP headers (`Cross-Origin-Embedder-Policy: credentialless`).
