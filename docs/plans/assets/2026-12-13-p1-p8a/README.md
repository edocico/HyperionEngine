# Evidenze GPU — Hardening `P1` (`L3-4` A2) e Default Mode B (`P8a`)

**Data:** 2026-12-13  
**Hardware / Browser:** `chrome-devtools-gpu` (Vulkan su Linux), adapter `[Hyperion] WebGPU adapter: amd / rdna-3, subgroups 32-64`, percorso cull `atomic` (`subgroups` variabili 32–64).  
**WASM build verificati:** `ts/wasm` (`core`, 50 export) e `ts/wasm-physics` (`physics-2d`, 65 export, release).

---

## 1. Verifica `P8a` (`?mode=auto&bench` -> Mode B default) e `detectSizedBindingArrays`

- **URL:** `http://localhost:5173/?mode=auto&bench`
- **Modalita effettiva selezionata:** `Mode: B` (`ExecutionMode.PartialIsolation`) — conferma il default `P8a` su `auto`.
- **Risultato harness:** **62/4/4** (62 passed, 4 pending interattive in `Input`, 4 skipped — 0 failed, `timedOut: false`, `wrongActiveTab: false`).
  - `Primitives`: `8/9 passed · 1 skipped`
  - `Scene Graph`: `5/5 passed`
  - `Input`: `2/6 passed` (4 pending interattive)
  - `Audio`: `4/4 passed`
  - `Particles`: `4/4 passed`
  - `Rendering FX`: `3/4 passed · 1 skipped`
  - `Lighting`: `18/18 passed`
  - `Debug Tools`: `6/7 passed · 1 skipped`
  - `Lifecycle`: `6/6 passed`
  - `2D Twins`: `6/7 passed · 1 skipped`
- **Probe `detectSizedBindingArrays(device)` (async con `pushErrorScope('validation')` + `createShaderModule` + `popErrorScope()`):**
  - Risultato osservato su questo adapter/profilo Chrome GPU (con `linear_indexing` presente in `navigator.gpu.wgslLanguageFeatures`): `{ supported: true, maxSize: 1024 }`, confermato con creazione reale di `GPURenderPipeline` (`scopeErr: null`, `pipeErr: null`).
  - Errori `uncapturederror` / validation WebGPU: **0**.
- **Errori console motore/WebGPU:** **0** (solo 404 standard su `/favicon.ico`).

---

## 2. Verifica `?mode=C&bench`

- **URL:** `http://localhost:5173/?mode=C&bench`
- **Adapter:** `amd / rdna-3, subgroups 32-64`
- **Modalita:** `Mode: C`
- **Risultato harness:** **63/3/4** (0 failed, 0 errori motore/WebGPU; `2D Twins`: `7/7 passed`).

---

## 3. Verifica opt-in Mode A (`?mode=A&bench`)

- **URL:** `http://localhost:5173/?mode=A&bench`
- **Adapter (render worker):** `amd / rdna-3, subgroups 32-64`
- **Modalita:** `Mode: A`
- **Risultato harness:** **17/49/4** (0 failed, 0 errori motore/WebGPU):
  - `Primitives`: `0/9 passed · 9 skipped`
  - `Scene Graph`: `1/5 passed · 4 skipped`
  - `Input`: `1/6 passed · 1 skipped` (4 pending)
  - `Audio`: `4/4 passed`
  - `Particles`: `0/4 passed · 4 skipped`
  - `Rendering FX`: `0/4 passed · 4 skipped`
  - `Lighting`: `4/18 passed · 14 skipped`
  - `Debug Tools`: `6/7 passed · 1 skipped`
  - `Lifecycle`: `1/6 passed · 5 skipped`
  - `2D Twins`: `0/7 passed · 7 skipped`

---

## 4. Verifica Fisica 2D (`?physics&mode=B`)

- **URL:** `http://localhost:5173/?physics&mode=B`
- **Adapter:** `amd / rdna-3, subgroups 32-64`
- **WASM features:** `{"physics2d":true,"devTools":false,"physicsDebug":false}`
- **Risultato harness:** **71/5/4** (0 failed, 0 errori motore/WebGPU):
  - `Physics`: `9/10 passed · 1 skipped` (incluse verifiche character controller con `MoveCharacter`, raycast e overlap con buffer spostati in `HyperionPhysicsWorld`, 0 regressioni).
