# Evidenza verifica Milestone `C9` — Resilienza Runtime Completa & Non-SAB Worker Mode

- **Branch:** `feat/c9-resilience-non-sab` (da `master @ fb02693`)
- **Data:** 2026-12-19
- **Deviazioni da `hyperion-masterplan.md`:** **zero nuove deviazioni** (`C9` chiude il Principio #3 — degradazione/recovery runtime worker `A → B → C` e recovery trasparente `device.lost`, `hyperion-masterplan.md:57,72,122-125,232,248,991`). Restano invariate le deviazioni storiche approvate `5A`, `2`, `1`, `3`, `4`, `5B`.
- **Vincoli invariati:** zero dipendenze runtime npm, zero modifiche ABI Rust/WASM (`MAX_COMMAND_TYPE=149`, `top=148`, `exports=102`, dimensioni dei 4 `.wasm` invariate al byte), zero modifiche WGSL (Naga `32/32 valid`). `renderWorkerProtocol` esteso a **`56` comandi** (`+rebind-ecs-port`, `+recover-device`) e **`16` eventi** (`+device-recovered`).

## Commit sul branch

| Commit | Step | Descrizione |
|---|---|---|
| `bf8d36a` | `C9.1` | `feat(c9): Mode B-Transferable (Non-SAB) per Worker ECS/fisica e diagnostica COEP credentialless` |
| `a85ebd5` | `C9.2` | `feat(c9): Worker Supervisor 2.0, checkpoint snapshot e degradazione runtime A->B->C` |
| `3e506b2` | `C9.3` | `feat(c9): recovery trasparente device.lost in Mode A/B/C con re-upload texture e ricostruzione GPU` |
| `bb81ea8` | `C9.4` | `test(c9): 3 check GPU live per Mode B-Transferable, Worker Supervisor 2.0 e device.lost recovery` |
| `faa4ec9` | `C9.4` | `fix(c9): inizializza viewport resize(128, 128) prima di fitView nei 3 check live C9` |
| `91368f8` | `C9.4` | `fix(c9): verifica recommendedHeaders in base a diag.isolated nel check C9.1` |

## Risultati `scripts/preflight.sh --full` (`24/24 PASS`)

- **Rust `hyperion-core`:** `190` / `195` / `365` / `192` / `380` test verdi (`clippy -D warnings` 0 warning).
- **Rust `hyperion-audio`:** `9` test verdi (`clippy -D warnings` 0 warning).
- **Vitest (`HYPERION_REQUIRE_REAL_WASM=1`):** **`171/171` file**, **`2,954 passed | 7 skipped (2,961)`** (inclusi `non-sab-transferable.test.ts`, `resilience-worker.test.ts` `7/7`, `device-lost-recovery.test.ts` `6/6`).
- **WASM (immutati al byte):**
  - `core`: `133,398 B` raw / `49,081 B` gzip (`68` exports, `0` imports)
  - `physics-lite`: `219,706 B` raw / `83,768 B` (`81.80 KiB`) gzip (`97` exports, `0` imports)
  - `physics-2d`: `1,001,371 B` raw / `392,337 B` (`383.14 KiB`) gzip (`97` exports, `0` imports)
  - `audio`: `57,398 B` raw / `24,830 B` (`24.25 KiB`) gzip (`19` exports, `0` imports)
- **Packaging (`dist-lib` + `smoke-package.mjs`):** `tarballBytes = 1,556,676 B`, `tarballFileCount = 158`.
- **WGSL (Naga):** `32/32 valid (naga)`.
- **Protocollo SSOT:** `MAX_COMMAND_TYPE=149, top=148, exports=102`.

## Verifica Live Chrome Apple Metal-3 (`chrome-devtools-gpu`)

Adapter su tutte le pagine: `apple / metal-3 / 0x0000, subgroups 32-32`.
Server Vite `:5173` verificato con `Cross-Origin-Opener-Policy: same-origin` e `Cross-Origin-Embedder-Policy: require-corp`, `anti-reload-init.js` + `tab-runner.js` inline.

| URL | Mode / Transport | Primitives | Scene Graph | Input | Audio | Particles | Rendering FX | Lighting | Debug Tools | Lifecycle | 2D Twins | Fail | `wsCloses` |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `?mode=B&bench` | `B` / `sab` | `26/27 · 1 skip` | `5/5` | `7/11 · 4 pend` | `9/9` | `7/7` | `15/15` | `22/22` | `7/7` | **`9/9`** | `6/7 · 1 skip` | **`0`** | `[]` |
| `?mode=C&bench` | `C` / `direct` | `26/27 · 1 skip` | `5/5` | `7/11 · 4 pend` | `9/9` | `7/7` | `15/15` | `22/22` | `7/7` | **`9/9`** | `7/7` | **`0`** | `[]` |
| `?mode=A&bench` | `A` / `sab` | `26/27 · 1 skip` | `5/5` | `7/11 · 4 pend` | `9/9` | `7/7` | `15/15` | `22/22` | `7/7` | **`9/9`** | `6/7 · 1 skip` | **`0`** | `[]` |
| `?mode=auto&bench` | `A` / `sab` | `26/27 · 1 skip` | `5/5` | `7/11 · 4 pend` | `9/9` | `7/7` | `15/15` | `22/22` | `7/7` | **`9/9`** | `6/7 · 1 skip` | **`0`** | `[]` |
| `?physics&mode=B&bench` | `B` / `sab` | `26/27 · 1 skip` | `5/5` | `7/11 · 4 pend` | `9/9` | `7/7` | `15/15` | `22/22` | `7/7` | **`9/9`** | `6/7 · 1 skip` | **`0`** | `[]` |
| `?physics&mode=A&bench` | `A` / `sab` | `26/27 · 1 skip` | `5/5` | `7/11 · 4 pend` | `9/9` | `7/7` | `15/15` | `22/22` | `7/7` | **`9/9`** | `6/7 · 1 skip` | **`0`** | `[]` |

Dettaglio identico dei 3 nuovi check `C9:` su tutti e 6 gli URL:
- `✓ C9: Mode B-Transferable (Non-SAB) worker & COEP diagnostics || mode=B, transport=transferable, rec=sab, headers=0, center=1.000, 1.000, 1.000, 1.000`
- `✓ C9: Worker Supervisor 2.0 kill, snapshot recovery & B->C degradation || r1=restart:B->B(snapshot) px=1.000, r2=degrade:B->C(snapshot) px=1.000`
- `✓ C9: Transparent device.lost recovery & texture re-upload || before=1.000, 0.000, 1.000, 1.000, rec={ok:true,attempt:1,restored:1,remap:0}, after=1.000, 0.000, 1.000, 1.000`

Errori console: solo `404` per `favicon.ico` e il log atteso `[Hyperion] GPU device lost: Device was destroyed.` generato dal `device.destroy()` reale del Check 3. Zero errori di validazione WebGPU e zero warning `LeakDetector`.

## Verifica Reale Senza Header COOP/COEP (`:5174` su `ts/dist`)

Server: `python3 -m http.server 5174 --directory ts/dist` (verificato `curl -sI`: assenza di header `Cross-Origin-Opener-Policy` e `Cross-Origin-Embedder-Policy`).
URL: `http://localhost:5174/?mode=auto&bench` (build di produzione; `window.__hyperion` non esposto per design in `ts/src/main.ts:141-143`):
- `globalThis.crossOriginIsolated === false`
- Overlay iniziale: `Mode: B | FPS: 120 | Entities: 0`
- Tab `Lifecycle` — tutti e 3 i check `C9:` verdi (pixel probe skippata in prod build):
  - `✓ C9: Mode B-Transferable (Non-SAB) worker & COEP diagnostics || mode=B, transport=transferable, rec=transferable, headers=3, center=prod-skip`
  - `✓ C9: Worker Supervisor 2.0 kill, snapshot recovery & B->C degradation || r1=restart:B->B(snapshot) px=skip, r2=degrade:B->C(snapshot) px=skip`
  - `✓ C9: Transparent device.lost recovery & texture re-upload || before=skip, rec={ok:true,attempt:1,restored:1,remap:0}, after=skip`
- Tab `Primitives`: `Mode: B | FPS: 109 | Entities: 44`.
- Console: solo `404` per `favicon.ico` e il log atteso `Device was destroyed.` del Check 3.

## Test `chrome://gpucrash`

Su `http://localhost:5173/?mode=B&bench` (con quad bianco spawnato e `before: [1, 1, 1, 1]` confermato su `scene-hdr`), il tentativo di aprire una seconda tab su `chrome://gpucrash` tramite `chrome-devtools-gpu` `new_page` è stato bloccato da Chrome/CDP con:
```text
Error: Navigating to chrome: URLs is not allowed.
```
La restrizione non è stata aggirata; il percorso reale di `device.lost` WebGPU su Apple Metal-3 resta coperto dal Check 3 live (`renderer.device.destroy()` → recovery trasparente + re-upload texture magenta) su tutti e 6 gli URL e sul server prod `:5174`.
