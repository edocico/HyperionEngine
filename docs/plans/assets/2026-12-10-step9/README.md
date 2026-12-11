# Evidenze GPU Passo 9 — Verifica AMD Phoenix1 & Baseline M4 (Post-8c)

- **Data:** 2026-12-11
- **Sistema:** Linux `x86_64`, Chrome `159.0.0.0` (via `chrome-devtools-gpu`)
- **Adapter WebGPU:** `amd / rdna-3, subgroups 32-64` (`Cull: atomic path`)
- **Framing & DPR:** finestra `1920×1080`, canvas CSS `1700×1015`, backing store `2975×1776`, `dpr 1.75`

> **Confine piattaforma (Opzione 2B, 2026-12-06):** questo host è Linux / AMD Phoenix1. Tutti i controlli portabili, l'harness Chrome in B/C/A (default e `?physics`), i probe live `falloff = 0` / `spot` hard-cone e la nuova baseline M4 AMD + confronto `--step 4` sono completi qui. La sola gamba **macOS/Safari** (`safaridriver`, Safari B/C/A, gamba Safari `uber-ab` e baseline M4 su Apple M2) resta differita alla prossima sessione sul Mac.

## 1. Regressione Harness Completo (`harness-results.json`)

Tutti e 6 i passaggi completi su `10` tab / `70` check (default con `&bench`) e `11` tab / `80` check (`?physics`) hanno terminato con `0` failed, `0` timeout (`timedOut: false`), `wrongActiveTab: false` e nessun errore/avviso WebGPU, LeakDetector o hook (unico `404` confermato da rete: `/favicon.ico`):

| URL | Passed | Skipped | Pending | Failed | Note chiave |
|---|---:|---:|---:|---:|---|
| `/?mode=B&bench` | 62 | 4 | 4 | 0 | `Audio`: `4/4 passed`, `Lighting`: `18/18 passed` |
| `/?mode=C&bench` | 63 | 3 | 4 | 0 | `2D Twins`: `7/7 passed`, `Lighting`: `18/18 passed` |
| `/?mode=A&bench` | 17 | 49 | 4 | 0 | `Audio`: `4/4 passed`, `Lighting`: `4/18 passed · 14 skipped` |
| `/?physics&mode=B` | 71 | 5 | 4 | 0 | `Physics`: `9/10 passed · 1 skipped` (`build:wasm:physics` release) |
| `/?physics&mode=C` | 72 | 4 | 4 | 0 | `2D Twins`: `7/7 passed`, `Physics`: `9/10 passed · 1 skipped` |
| `/?physics&mode=A` | 26 | 50 | 4 | 0 | `Physics`: `9/10 passed · 1 skipped` |

## 2. Probe Live Shader Guard: `falloff = 0` & Cono Hard `spot` (`falloff0-probe.json`)

Su `/?mode=B&bench`, con `lighting.setBackend('lit')`, ambient `[0, 0, 0], 0` e floor ricevente illuminato, campionamento di `light-buffer` (`layer: 0`) tramite `window.__hyperion.debug.probe(...)`:

| Caso | Luce | Punti mondo | Valori RGBA letti | Esito |
|---|---|---|---|---|
| `pointAdd` | `point`, `range: 4`, `falloff: 0`, `energy: 1`, `blend: 'add'` | `(0,0)`, `(3.999,0)`, `(4,0)`, `(5,0)` | `[1,1,1,1]`, `[1,1,1,1]`, `[0,0,0,1]`, `[0,0,0,1]` | Tutti finiti `>= 0`, zero NaN |
| `pointMix` | `point`, `range: 4`, `falloff: 0`, `energy: 1`, `blend: 'mix'` | `(0,0)`, `(3.999,0)`, `(4,0)`, `(5,0)` | `[1,1,1,1]`, `[1,1,1,1]`, `[0,0,0,1]`, `[0,0,0,1]` | Tutti finiti `>= 0`, zero NaN |
| `spotHardCone` | `spot`, `range: 4`, `falloff: 1`, `innerAngle: 45`, `outerAngle: 45`, `blend: 'add'` | `(2,0)`, `(1,0.5)`, `(1,2)`, `(-1,0)` | `[0.499.. ,1]`, `[0.721.. ,1]`, `[0,0,0,1]`, `[0,0,0,1]` | Tutti finiti `>= 0`, cutoff netto |

## 3. Baseline M4 AMD Phoenix1 Post-8c & Confronto `--step 4` (`baseline/`, `compare-physics-{B,C}.txt`)

- **Baseline catturata in `baseline/`:** `B-<tab>.json`, `statuses-B.json` (`/?mode=B&bench`) e `C-<tab>.json`, `statuses-C.json` (`/?mode=C&bench`), tutti i `10` tab su frame `2975×1776 @ dpr 1.75` con `cameraStable: true`.
- **Confronto `?physics&mode={B,C}&bench` via `compare.mjs --step 4`:**
  - Mode B (`compare-physics-B.txt`): tutti i tab `OK`, `statuses OK`, esito `PASS` (exit `0`; `B scene-graph` `C=2298`, `B twin-2d` `C=3616`, `movers 4/4`).
  - Mode C (`compare-physics-C.txt`): tutti i tab `OK`, `statuses OK`, esito `PASS` (exit `0`; `C scene-graph` `C=2297`, `C twin-2d` `C=3611`, `movers 4/4`).
