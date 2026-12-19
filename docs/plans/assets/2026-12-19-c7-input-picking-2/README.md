# Milestone `C7` — Evidenza di Verifica: Input 2.0 & Picking/Interaction 2.0

- **Branch:** `feat/c7-input-picking-2` (da `master @ d68eee4`)
- **Piano esecutivo:** [`docs/plans/2026-12-19-c7-input-picking-2-plan.md`](../../2026-12-19-c7-input-picking-2-plan.md)
- **Roadmap:** [`docs/plans/2026-12-15-competitive-readiness-roadmap.md`](../../2026-12-15-competitive-readiness-roadmap.md)
- **Data:** 2026-12-19
- **Hardware GPU verificato:** Apple Silicon / Metal (`apple / metal-3 / 0x0000, subgroups 32-32`) via `chrome-devtools-gpu`

---

## Allineamento a `hyperion-masterplan.md` e Deviazioni Approvate

- **Nessuna nuova deviazione** introdotta in `C7`. Restano preservate le 5 deviazioni approvate (`5A` WebGPU-Only, `2` Protocollo Binario v2, `1` spawn default `'2d'`, `3` architettura texture ibrida 2-corsie, `4` estensibilità grafica dual-level Mode A) e la Decisione `5B` (`physics: 'lite'`).
- **Vincoli rispettati:** zero dipendenze runtime npm aggiunte in `ts/`, zero modifiche ABI Rust/WASM (`MAX_COMMAND_TYPE = 149`, dimensioni di `core`/`physics-lite`/`physics` invariate al byte), zero campi statici mutabili nei pass GPU o in `GpuPicker`.
- **Unica aggiunta protocollo:** `gpu-pick` e `gpu-pick-result` in `renderWorkerProtocol` (`54` comandi, `15` eventi).

---

## Commit della Milestone (`C7.1`–`C7.5`)

| Sotto-fase | Commit | Descrizione |
|---|---|---|
| `C7.1` | `e48dec0` | `feat(c7): Input 2.0 con edge triggers, multi-touch/gesture, PointerLock, drag e IME` |
| `C7.2` | `b93841f` | `feat(c7): Gamepad API con deadzone/haptics e ActionMap prioritario con input buffering` |
| `C7.3` | `fdb9a6a` | `feat(c7): Picking 2.0 analitico con SpatialGrid, queryRect/Circle, bubbling scene-graph e SelectionManager 2.0` |
| `C7.4` | `b2b539a` | `feat(c7): GPU Color-ID alpha-aware picking (pick-id.wgsl, GpuPicker) con parita Mode A/B/C` |
| `C7.5` | `0bf7ab7` | `test(c7): 5 check GPU live per Input 2.0, picking analitico e GPU Color-ID` |

*(Seguono i commit del fix `c7-checks.ts` per il secondo `pointermove` nel ciclo di vita drag e di chiusura `docs(c7)`.)*

---

## Dimensioni WASM (Invariate rispetto a `C6`) e Protocollo SSOT

| Build | File | Raw | Gzip | Gate | Export | Import |
|---|---|---:|---:|---|---:|---:|
| `core` | `ts/wasm/hyperion_core.wasm` | `133,398 B` | `49,081 B` (`47.93 KiB`) | `< 200 KB` (PASS) | `68` | `0` |
| `physics-lite` | `ts/wasm-physics/lite/hyperion_core.wasm` | `219,706 B` | `83,768 B` (`81.80 KiB`) | `<= 95 KiB` (PASS) | `97` | `0` |
| `physics-2d` | `ts/wasm-physics/hyperion_core.wasm` | `1,001,371 B` | `392,337 B` (`383.14 KiB`) | `< 400 KiB` (PASS) | `97` | `0` |

- `scripts/check-protocol-drift.sh`: **`MAX_COMMAND_TYPE=149, top=148, exports=102`**.
- `renderWorkerProtocol`: **`54` comandi** (`+gpu-pick`), **`15` eventi** (`+gpu-pick-result`).

---

## Suite di Validazione (`scripts/preflight.sh --full`, 20/20 PASS)

| Verifica | Risultato misurato |
|---|---|
| Rust default / `physics-lite` / `physics-2d` / `dev-tools` / `--all-features` | **ALL PASS** |
| Clippy (`physics-lite` & `--all-features --all-targets -D warnings`) | **`0` warning** |
| TypeScript `tsc --noEmit` | **PASS** |
| Vitest (`HYPERION_REQUIRE_REAL_WASM=1`) | **`164/164` file**, **`2,892 passed | 7 skipped (2,899)`** |
| Packaging (`build:lib` + `test:pack-smoke`) | `ok: true`, tarball **`1,481,441 B`**, **`151` file**, tutti e 3 i `.wasm` + `basis_transcoder` |
| WGSL Naga | **`32/32 valid (naga)`** (`18` top-level inclusi `pick-id.wgsl` + composti + `cull-atomic.wgsl`) |
| Protocollo SSOT | **PASS** (`MAX_COMMAND_TYPE=149, top=148, exports=102`) |

---

## Verifica GPU Live su Apple Metal-3 (`chrome-devtools-gpu`)

Adapter su tutti e 6 gli URL: `apple / metal-3 / 0x0000, subgroups 32-32`.  
Errori WebGPU / `LeakDetector`: **`0`**.  
`window.__viteWsCloses`: **`[]`** su tutti i 6 URL.  
Unico errore console: `404` standard per `favicon.ico` nell'harness Vite.

| URL | Mode effettivo | `wasmFeatures.physicsBackend` | Pass | Skip | Pending | Fail | Input Tab | Note |
|---|---|---|---:|---:|---:|---:|---|---|
| `?mode=B&bench` | `B` | `none` | `105` | `2` | `4` | **`0`** | **`7/11`** (`4` ⏳) | `5/5 C7: ✓`, `setupMs=804`, `timedOut=false` |
| `?mode=C&bench` | `C` | `none` | `106` | `1` | `4` | **`0`** | **`7/11`** (`4` ⏳) | `5/5 C7: ✓`, 2D Twins `7/7`, `setupMs=769` |
| `?mode=A&bench` | `A` | `none` | `105` | `2` | `4` | **`0`** | **`7/11`** (`4` ⏳) | `5/5 C7: ✓` via Render Worker RPC `gpu-pick`, `setupMs=805` |
| `?mode=auto&bench` | `auto` (`A`) | `none` | `105` | `2` | `4` | **`0`** | **`7/11`** (`4` ⏳) | `5/5 C7: ✓`, `setupMs=803` |
| `?physics&mode=B` | `B` | `2d` | `118` | `3` | `4` | **`0`** | **`7/11`** (`4` ⏳) | Physics **`13/14 passed · 1 skipped`**, `5/5 C7: ✓` |
| `?physics&mode=A` | `A` | `2d` | `118` | `3` | `4` | **`0`** | **`7/11`** (`4` ⏳) | Physics **`13/14 passed · 1 skipped`**, `5/5 C7: ✓` |

### Dettaglio dei 5 nuovi check live `C7:` (`ts/src/demo/c7-checks.ts`)

| Check | Esito su `B` / `C` / `A` / `auto` / `?physics&mode=B` / `?physics&mode=A` |
|---|---|
| `C7: Input 2.0 edge triggers, modifiers, drag & ActionMap buffering` | **`✓`** su tutti i 6 URL (dopo aggiunta secondo `handlePointerMove(40, 10)` per `onDragMove`) |
| `C7: Analytic narrowphase picking (OBB, Line, Bezier, RoundedRect, CircleArc)` | **`✓`** su tutti i 6 URL |
| `C7: SpatialGrid marquee queryRect/queryCircle & SelectionManager 2.0` | **`✓`** su tutti i 6 URL |
| `C7: Scene-graph pointer bubbling, stopPropagation & pickable/layer filters` | **`✓`** su tutti i 6 URL |
| `C7: GPU Color-ID alpha-aware picking & gpuPickRect` | **`✓`** su tutti i 6 URL *(dettaglio osservato su Metal-3: `left=355 (want 355), right=356 (want 356), bg=null, rect=[355,356]`)* |

### Note tecniche verificate durante la sessione GPU
- **Z di default dell'ortografica WebGPU:** `CameraAPI` usa `near = -1, far = 1000` (`z_ndc = (-z + 1) / 1001`). Le entità di test in `c7-checks.ts` sono state posizionate in `z ∈ [0.1, 0.5]` per restare correttamente dentro il clip volume `[0, 1]` senza essere troncate.
- **Ciclo drag in `InputManager`:** il primo `pointermove` oltre `clickDragThresholdPx` emette `onDragStart`; i successivi emettono `onDragMove`. Il check live in `c7-checks.ts` esegue ora due `handlePointerMove` (`30,10` poi `40,10`) prima di `handlePointerUp`.
