# Hyperion Example: Desktop (Electron 33+)

Hardened Electron 33+ desktop template running Hyperion Engine in WebGPU Mode A with:

- `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`
- `electron/preload.cjs` minimal `contextBridge` exposing runtime versions
- Automatic `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: credentialless` header injection via `session.defaultSession.webRequest.onHeadersReceived`
- Live runtime diagnostics (`mode`, `transport`, `crossOriginIsolated`, `probeWebGpuInWorker()`, `memoryStats`)

```bash
npm install
npm run build
npm run electron:start
```
