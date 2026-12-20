# Hyperion Engine Deployment Guide

This guide covers how to build, configure, and deploy Hyperion Engine applications across web CDNs, iframe/portal environments, Electron, Tauri v2, and self-hosted servers.

## Table of Contents

- [Execution Modes & Isolation Headers](#execution-modes--isolation-headers)
- [WebGPU-Only Contract](#webgpu-only-contract)
- [Building for Production](#building-for-production)
- [WASM Assets & Caching](#wasm-assets--caching)
- [Platform Configurations](#platform-configurations)
  - [Vercel](#vercel)
  - [Netlify](#netlify)
  - [Cloudflare Pages](#cloudflare-pages)
  - [GitHub Pages](#github-pages)
  - [Electron (Modern 33+ / Chromium 130+)](#electron-modern-33--chromium-130)
  - [Tauri v2](#tauri-v2)
  - [Self-Hosted (Nginx / Apache)](#self-hosted-nginx--apache)
- [Audio 2.0 & AudioWorklet](#audio-20--audioworklet)
- [Troubleshooting](#troubleshooting)

---

## Execution Modes & Isolation Headers

Hyperion selects the highest-isolation execution mode supported by the runtime (`preferredMode: 'auto'`):

| Mode | Threads | Transport | Requirements |
|---|---|---|---|
| **Mode A** (Full Isolation) | Main + ECS Worker + Render Worker | `SharedArrayBuffer` + `MessageChannel` | COOP/COEP + `OffscreenCanvas` + WebGPU in Worker (`probeWebGpuInWorker()` — no UA sniffing, enabling Mode A on Chrome, Edge, Safari, and macOS Tauri WKWebView) |
| **Mode B-SAB** (Partial Isolation) | Main (Render) + ECS Worker | `SharedArrayBuffer` (lock-free SPSC ring) | COOP/COEP |
| **Mode B-Transferable** (Non-SAB Worker) | Main (Render) + ECS Worker | Pooled `ArrayBuffer` transfers | Web Worker + WebGPU (works **without** COOP/COEP — ideal for game portals & SaaS iframes) |
| **Mode C** (Single Thread) | Main thread only | Direct | Fallback when Web Workers are unavailable |

### Recommended HTTP Headers

To unlock zero-copy `SharedArrayBuffer` and **Mode A**, send COOP and COEP on every HTML document response:

```http
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: credentialless
```

- **`COEP: credentialless`** (recommended for portals, OAuth widgets, and third-party CDNs) grants `crossOriginIsolated === true` without requiring `CORP` headers on no-cors subresources (Chrome 96+, Firefox 119+).
- **`COEP: require-corp`** is stricter and supported by all cross-origin-isolated browsers including Safari, provided third-party assets send `Cross-Origin-Resource-Policy: cross-origin` or CORS headers.
- Without COOP/COEP headers, Hyperion **no longer drops to single-threaded Mode C** when Web Workers are available — it runs **Mode B-Transferable** automatically. Inspect `engine.transport` and `engine.crossOriginDiagnostics` at runtime for exact guidance.

---

## WebGPU-Only Contract

Hyperion targets WebGPU exclusively (no WebGL 2 or Canvas 2D fallback):

- When WebGPU or a valid canvas adapter is unavailable, `Hyperion.create()` rejects explicitly with **`WebGpuUnavailableError`** (`err.reason`: `'unsupported' | 'adapter-null' | 'device-error'`).
- For simulation-only servers, CI, or SSR, opt in explicitly with **`{ headless: true }`** (`engine.hasRenderer === false`).
- **Universal WebGPU compatibility:**
  - When a device lacks `'indirect-first-instance'`, Hyperion automatically switches opaque draws and outline seeds to a per-bucket storage-offset fallback (`firstInstance = 0`).
  - `cull.wgsl` supports any valid WebGPU subgroup width in `[4, 128]` (AMD 32–64, Intel 8/16/32, Qualcomm, Mali, Apple/NVIDIA 32) using `@builtin(subgroup_id)` when available or a dynamic `wg_sg_counter` fallback.

---

## Building for Production

### Prerequisites

- **Rust `1.97.1`** (`rust-toolchain.toml`, installed automatically by `rustup`) with target `wasm32-unknown-unknown`
- **`binaryen` (`wasm-opt`)** — macOS: `brew install binaryen`, Linux: `sudo apt-get install -y binaryen`
- **Node.js `>=20`** for consumers (`24` pinned in `.nvmrc` / `.node-version` for repo development)

`wasm-pack` and `wasm-bindgen` are **not** required. All WASM binaries are built with pure Cargo via `scripts/build-wasm.mjs` and have **zero host imports**.

### Five Engine WASM Binaries (+ Basis Transcoder)

| Binary | Script | Size (gzip) | Export |
|---|---|---:|---|
| `core.wasm` | `npm --prefix ts run build:wasm:release` | `47.93 KiB` | `hyperion-engine/wasm` |
| `core-dev.wasm` | `npm --prefix ts run build:wasm:dev` | `58.99 KiB` | `hyperion-engine/wasm-dev` |
| `physics-lite.wasm` | `npm --prefix ts run build:wasm:physics-lite:release` | `81.80 KiB` | `hyperion-engine/wasm-physics-lite` |
| `physics.wasm` | `npm --prefix ts run build:wasm:physics:release` | `383.14 KiB` | `hyperion-engine/wasm-physics` |
| `audio.wasm` | `npm --prefix ts run build:wasm:audio:release` | `24.25 KiB` | `hyperion-engine/wasm-audio` |

Plus `basis_transcoder.wasm` (for KTX2 transcoding inside `BasisWorkerPool`).

### Consumer Build (Vite)

Use `hyperionVite()` from `hyperion-engine/asset-pipeline` to configure COOP/COEP dev/preview headers, `__DEV__`, `worker.format: 'es'`, and `optimizeDeps.exclude`:

```ts
// vite.config.ts
import { defineConfig } from 'vite';
import { hyperionVite } from 'hyperion-engine/asset-pipeline';

export default defineConfig({
  plugins: [hyperionVite()],
});
```

Webpack 5, Rollup 4, esbuild, Next.js 15 App Router, and Vanilla ESM are also supported directly via conditional `browser`/`node` exports in `package.json`.

---

## WASM Assets & Caching

Serve `.wasm` files with `Content-Type: application/wasm` and immutable caching for content-hashed builds:

```http
Content-Type: application/wasm
Cache-Control: public, max-age=31536000, immutable
```

---

## Platform Configurations

### Vercel

`vercel.json`:

```json
{
  "headers": [
    {
      "source": "/(.*)",
      "headers": [
        { "key": "Cross-Origin-Opener-Policy", "value": "same-origin" },
        { "key": "Cross-Origin-Embedder-Policy", "value": "credentialless" }
      ]
    },
    {
      "source": "/(.*)\\.wasm",
      "headers": [
        { "key": "Content-Type", "value": "application/wasm" },
        { "key": "Cache-Control", "value": "public, max-age=31536000, immutable" }
      ]
    }
  ]
}
```

### Netlify

`public/_headers` (or `netlify.toml`):

```text
/*
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: credentialless

/*.wasm
  Content-Type: application/wasm
  Cache-Control: public, max-age=31536000, immutable
```

### Cloudflare Pages

Use the same `public/_headers` file as Netlify. Replace `credentialless` with `require-corp` if you require strict cross-origin isolation on Safari.

### GitHub Pages

GitHub Pages does not support custom HTTP response headers. You have two options:

1. **Zero-config Mode B-Transferable:** deploy directly — Hyperion automatically runs the ECS/physics Worker over pooled `ArrayBuffer` transfers without COOP/COEP.
2. **Enable Mode A / SAB with `coi-serviceworker`:** include `coi-serviceworker.min.js` before your app script (adds one reload on first visit).

### Electron (Modern 33+ / Chromium 130+)

Desktop Electron enables WebGPU and `SharedArrayBuffer` by default in modern Chromium builds:

```js
import { app, BrowserWindow, session } from 'electron';

function createWindow() {
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Cross-Origin-Opener-Policy': ['same-origin'],
        'Cross-Origin-Embedder-Policy': ['credentialless'],
      },
    });
  });

  const win = new BrowserWindow({
    width: 1280,
    height: 720,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.loadFile('dist/index.html');
}

// On Linux hosts where WebGPU is behind a flag:
if (process.platform === 'linux') {
  app.commandLine.appendSwitch('enable-unsafe-webgpu');
  app.commandLine.appendSwitch('enable-features', 'Vulkan');
}

app.whenReady().then(createWindow);
```

### Tauri v2

See [`examples/desktop-tauri`](../examples/desktop-tauri) for a complete runnable scaffold.

`src-tauri/tauri.conf.json`:

```json
{
  "$schema": "https://schema.tauri.app/config/2",
  "productName": "Hyperion Desktop",
  "version": "0.1.0",
  "identifier": "dev.hyperion.desktop",
  "build": {
    "beforeDevCommand": "npm run dev",
    "devUrl": "http://localhost:5173",
    "beforeBuildCommand": "npm run build",
    "frontendDist": "../dist"
  },
  "app": {
    "windows": [
      {
        "title": "Hyperion Engine",
        "width": 1280,
        "height": 720,
        "resizable": true
      }
    ],
    "security": {
      "csp": "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; connect-src 'self' asset: https://asset.localhost; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:",
      "headers": {
        "Cross-Origin-Opener-Policy": "same-origin",
        "Cross-Origin-Embedder-Policy": "credentialless"
      }
    }
  }
}
```

Platform WebView notes:
- **macOS (WKWebView):** Modern macOS/WebKit exposes WebGPU in Workers, enabling **Mode A** via `probeWebGpuInWorker()` without user-agent sniffing. `'wasm-unsafe-eval'` is required for WebAssembly compilation.
- **Windows (WebView2 / Chromium):** Uses D3D12 hardware WebGPU; supports Mode A when COOP/COEP headers are configured.
- **Linux (WebKitGTK):** WebGPU availability depends on WebKitGTK build and driver support; verify `engine.hasRenderer` / handle `WebGpuUnavailableError`.

### Self-Hosted (Nginx / Apache)

#### Nginx

```nginx
server {
    listen 443 ssl http2;
    server_name example.com;
    root /var/www/hyperion/dist;
    index index.html;

    add_header Cross-Origin-Opener-Policy "same-origin" always;
    add_header Cross-Origin-Embedder-Policy "credentialless" always;

    location ~* \.wasm$ {
        types { application/wasm wasm; }
        add_header Cache-Control "public, max-age=31536000, immutable";
        add_header Cross-Origin-Opener-Policy "same-origin" always;
        add_header Cross-Origin-Embedder-Policy "credentialless" always;
    }

    location ~* \.js$ {
        add_header Cache-Control "public, max-age=31536000, immutable";
        add_header Cross-Origin-Opener-Policy "same-origin" always;
        add_header Cross-Origin-Embedder-Policy "credentialless" always;
    }

    location / {
        try_files $uri $uri/ /index.html;
    }
}
```

*(Note: `add_header` inside a `location` block replaces parent headers in Nginx, so repeat COOP/COEP there.)*

#### Apache

```apache
Header always set Cross-Origin-Opener-Policy "same-origin"
Header always set Cross-Origin-Embedder-Policy "credentialless"
AddType application/wasm .wasm

<FilesMatch "\.(wasm|js)$">
    Header set Cache-Control "public, max-age=31536000, immutable"
</FilesMatch>
```

---

## Audio 2.0 & AudioWorklet

- `AudioManager` lazily creates the `AudioContext`, handles first-gesture unlock across Chrome and WebKit (`pointerdown`, `keydown`, `touchstart`, `click`, plus WebKit `'interrupted'` recovery), and retries blocked media streams automatically.
- `HyperionWorkletEffect` loads `hyperion_audio.wasm` (`24.25 KiB` gzip) inside `AudioWorkletProcessor` with automatic JS fallback if WASM loading is restricted by CSP.
- Streaming music via `HTMLAudioElement` sets `crossOrigin` for COEP safety; ensure external audio hosts send CORS headers or self-host audio files.

---

## Troubleshooting

- **`WebGpuUnavailableError`:** Confirm `navigator.gpu?.requestAdapter()` returns a non-null adapter. On Linux Chromium, ensure Vulkan flags are enabled (`--enable-unsafe-webgpu --enable-features=Vulkan`). For headless Node/SSR tests, pass `{ headless: true }`.
- **Mode B-Transferable instead of Mode A:** Inspect `engine.crossOriginDiagnostics`. Either COOP/COEP headers are absent (`crossOriginIsolated === false`), or `probeWebGpuInWorker()` reported no Worker WebGPU / `OffscreenCanvas`.
- **Webpack 5 / Next.js `node:fs` error:** Verify the bundler honors `"browser"` export conditions (default for Webpack `target: 'web'` and Next.js client bundles) so `dist-lib/*.js` is loaded instead of `dist-lib/node/*.js`.
- **Wrong WASM MIME type:** Serve `.wasm` with `Content-Type: application/wasm`.
- **`indirect-first-instance` warning:** Informational only — Hyperion automatically activates the per-bucket storage-offset fallback with full rendering parity.
