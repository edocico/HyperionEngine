# Evidenze verifica GPU e chiusura Milestone C3 — Texture Model 3.0, Color Pipeline sRGB/Lineare & KTX2/Basis

- **Branch:** `feat/c3-texture-model-3-color-ktx2` (derivato da `master @ edd3771`)
- **Commit C3:** `872fd19` (`C3.1`), `d976e16` (`C3.2`), `3a3e65f` (`C3.3`), `08a3872` (`C3.4`), `e796589` (`C3.5`), `f72be14` (`fix(c3)` da verifica Metal-3)
- **Piano:** [`docs/plans/2026-12-16-c3-texture-model-3-color-ktx2-plan.md`](../../2026-12-16-c3-texture-model-3-color-ktx2-plan.md)
- **Deviazione approvata dal Masterplan:** Decisione `3` ([roadmap §2](../../2026-12-15-competitive-readiness-roadmap.md)) — architettura texture ibrida 2-lane (`Sized Binding Arrays` quando supportato + fallback bank `ext0..5` con indirection GPU via `texTable`) sotto handle unificato `TextureHandle`.

---

## 1. Suite completa `scripts/preflight.sh --full` (`16/16` PASS)

Eseguita con successo dopo i fix (`f72be14`, zero fallimenti):

| Gate | Risultato | Valori misurati |
|---|---|---|
| `[01]` Rust — nessuna feature | PASS | `134 + 9 + 19 + 11 + 1 + 7 + 6 = 187` passed (`1` ignored) |
| `[02]` Rust — `physics-2d` | PASS | `208 + 9 + 19 + 11 + 80 + 10 + 7 + 8 = 352` passed (`1` ignored) |
| `[03]` Rust — `dev-tools` | PASS | `136 + 9 + 19 + 11 + 1 + 7 + 6 = 189` passed (`1` ignored) |
| `[04]` Rust — tutte le feature | PASS | `211 + 9 + 4 + 19 + 11 + 88 + 10 + 7 + 8 = 367` passed (`1` ignored) |
| `[05]` Clippy (`--all-features --all-targets -D warnings`) | PASS | `0` warning |
| `[06]–[07]` WASM core (release) | PASS | raw `130768 B` (`128 KB`), gzip `48386 B` (`47 KB`, soglia `<200 KB`), `67` export, `0` import |
| `[08]–[09]` WASM physics (release) | PASS | raw `827344 B` (`808 KB`), gzip `326762 B` (`319 KB`, soglia `<400 KiB`), `82` export, `0` import |
| `[10]` Gate export core vs physics | PASS | `core=67`, `physics=82` (`66 core + 12 wiring`, release-only) |
| `[11]` `tsc --noEmit` | PASS | `0` errori |
| `[12]` Vitest (`npx --prefix ts vitest run`) | PASS | **145/145** file di test, **2764 passed** \| 7 skipped (2771 totali), **0 failed** |
| `[13]` Vite bundle (`dist/`) | PASS | bundle ESM + `basis_transcoder.wasm` + 2 `hyperion_core.wasm` |
| `[14]` `build:lib` + `test:pack-smoke` | PASS | `ok: true`, `tarballBytes: 1198958`, `tarballFileCount: 129`, incluso `basis-worker-BPOdAOmf.js` e `basis_transcoder-CdrOy9YX.wasm` |
| `[15]` Validazione WGSL Naga | PASS | **25/25 valid (`naga`)** (shader attivi, composti, `cull-atomic.wgsl`) |
| `[16]` Protocol SSOT Rust ↔ TS ↔ WGSL | PASS | `MAX_COMMAND_TYPE=132`, `top=131`, `exports=87` |

---

## 2. Verifica WebGPU live su hardware reale Apple Metal-3 (`/gpu-check`)

- **Browser:** Chrome DevTools GPU (`chrome-devtools-gpu`, WebGPU hardware)
- **Adapter rilevato:** `apple / metal-3 / 0x0000, subgroups 32-32`
- **Vite HMR:** nessuna chiusura WebSocket (`window.__viteWsCloses == []`) su tutti e 6 gli URL
- **Errori console / WebGPU:** `0` errori di validazione WebGPU, `0` errori JS applicativi (unico 404 atteso `/favicon.ico`)

### Risultati sui 6 URL dell'harness

| URL Harness | Mode effettivo | Tabs | Passed | Skipped | Pending (attesi) | Failed |
|---|---|---|---|---|---|---|
| `http://localhost:5173/?mode=B&bench` | `B` | 10/10 | 82 | 2 (`MSDF`, `Mode-C churn`) | 4 (`Input` interazione) | **0** |
| `http://localhost:5173/?mode=C&bench` | `C` | 10/10 | 83 | 1 (`MSDF`) | 4 (`Input` interazione) | **0** |
| `http://localhost:5173/?mode=A&bench` | `A` | 10/10 | 82 | 2 (`MSDF`, `Mode-C churn`) | 4 (`Input` interazione) | **0** |
| `http://localhost:5173/?mode=auto&bench` | `A` | 10/10 | 82 | 2 (`MSDF`, `Mode-C churn`) | 4 (`Input` interazione) | **0** |
| `http://localhost:5173/?physics&mode=B` | `B` (`physics2d:true`) | 11/11 | 91 | 3 (`MSDF`, `Mode-C churn`, `Physics debug`) | 4 (`Input` interazione) | **0** |
| `http://localhost:5173/?physics&mode=A` | `A` (`physics2d:true`) | 11/11 | 91 | 3 (`MSDF`, `Mode-C churn`, `Physics debug`) | 4 (`Input` interazione) | **0** |

Su `/?mode=B&bench`, anche un secondo click sul tab `Primitives` dopo il giro completo ha confermato l'idempotenza di `Primitives`: `22/23 passed · 1 skipped · 0 failed`.

### Dettaglio dei 7 nuovi check live `C3:` (`Primitives`, Apple Metal-3)

1. **`✓ C3: sRGB/linear 50% blend`** — `hdr=0.500, 0.500, 0.500, swap=0.733, 0.733, 0.733 (expected hdr~0.50, swap~0.735)`
2. **`✓ C3: premultiplied alpha (no dark halo)`** — `hdr=1.000, 0.498, 0.498 (expected ~(1.0, 0.5, 0.5))`
3. **`✓ C3: >512px auto-standalone lane`** — `tier=4, size=1024x512, vram=3844736, TL=1.000, 0.000, 0.000, BR=1.000, 1.000, 0.000`
4. **`✓ C3: wrap repeat UV tiling`** — `tile0TL=1.000, 0.000, 0.000, tile1TL=1.000, 0.000, 0.000, tile0TR=0.000, 1.000, 0.000, tile1TR=0.000, 1.000, 0.000`
5. **`✓ C3: dynamic texture live update`** — `before=1.000, 0.000, 0.000, after=0.000, 1.000, 1.000`
6. **`✓ C3: real KTX2 on GPU (UASTC + RGBA8)`** — `uastcMips=4, TL=1.000, 0.000, 0.000, TR=0.000, 1.000, 0.000, BL=0.000, 0.000, 1.000, BR=1.000, 1.000, 0.000`
7. **`✓ C3: VRAM defrag + stale handle guard`** — `alloc=32/64 (target<=32), surv=0.000, 1.000, 0.000, stale=0.006, 0.006, 0.006, gpuErr=0`

### Screenshot Mode A (`Primitives`)

![Primitives in Mode A su Apple Metal-3](mode-a-primitives.png)

---

## 3. Difetti reali individuati su Apple Metal-3 e risolti in `f72be14`

1. **`Box shadows` (`ts/src/demo/primitives.ts`):** nella pipeline lineare IEC 61966-2-1 il centro di una soft shadow `(0.4, 0.8)` su `BACKGROUND=0.006` vale `0.1075` (letto `0.104`), rendendo aritmeticamente impossibile un calo `> 0.1` anche a blur completato; aggiornato a `< BACKGROUND + (softC[2] - BACKGROUND) * 0.25`.
2. **Condivisione cache `nearest`/`linear` (`ts/src/texture-manager.ts`, `ts/src/shaders/primitives/prelude.wgsl`):** `texTable` ora memorizza solo il modo base wrap+anisotropia e `TEX_NEAREST_BIT` resta ortogonale per singolo handle, così caricamenti misti `nearest` e `linear` sulla stessa URL non sovrascrivono l'altro filtro.
3. **Wrapping `repeat`/`mirror` combinato con `filter: 'nearest'` (`prelude.wgsl`, `quad.wgsl`, `line.wgsl`, `bezier.wgsl`):** `nearestWrapMode` in `resolveTexEntry` + `applyNearestWrap` wrappa `fract(uv)` / mirror in shader prima del campionamento `texSamplerNearest`, rispettando tutte le invarianti WGSL di `forward-pass.test.ts` e `light-accum-stage.test.ts`.
4. **Worker Basis Universal in Vite dev (`ts/vite.config.ts`, `ts/src/basis-transcoder.ts`):** `ts/vendor/basis_transcoder.js` è un modulo UMD/CJS; aggiunto `basisTranscoderEsmPlugin` anche in Vite dev + `worker.plugins` (oltre al fallback `fetch` + `new Function`) così i `.ktx2` UASTC/BasisLZ vengono transcodificati nel browser workerpool anche in `npm run dev`.
5. **Premultiplied alpha su sprite opachi (`TEX_FLAG_PREMULTIPLIED` bit 24 in `texture-manager.ts` e `adjustSampledTexel` in `prelude.wgsl`):** gli upload sRGB non compresse vengono premoltiplicati su GPU in luce lineare, quindi uno sprite opaco (senza blend hardware) deve de-premoltiplicare `rgb / a` per rendere il colore straight dell'immagine (es. `sort-test-128.png` in `2D Twins`), lasciando invece i texel premoltiplicati per la pipeline trasparente.
6. **Idempotenza di `C3: VRAM defrag + stale handle guard` (`ts/src/demo/texture3-checks.ts`):** dimensionati dinamicamente i batch in base al `baseUsed` corrente di Tier 0 e ai bucket `[16, 32, 64, 128, 256]`, così il check resta affidabile anche al rientro ripetuto sulla tab `Primitives`.
