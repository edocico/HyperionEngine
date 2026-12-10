# Passo 8c — Evidenze GPU (`sdfOversize` e uscita SDF luci puntiformi fuori schermo)

- **Adapter:** `amd / rdna-3, subgroups 32-64` (AMD Radeon 780M / Phoenix1 su Fedora Linux, Chromium WebGPU)
- **Canvas:** `1920x1080` (`scene-hdr` `1920x1080`, `light-buffer` half-res `960x540`)
- **Commit HEAD:** `2df8d6d` (ramo `feat/step8c-sdf-oversize`)
- **Baseline same-session (`regress` e `offscreen`):** `e4fb26d` (pre-8c)
- **Bench eseguito:** [`docs/plans/assets/2026-12-10-step8c-oversize-bench.js`](../2026-12-10-step8c-oversize-bench.js) (`format: "hyperion-step8c-bench/1"`)

## 1. Verification Harness (`2df8d6d`)

| Configurazione | Totale check (`passed/skipped/pending`) | Lighting | Note |
|---|---:|---:|---|
| `?mode=B` | `62 / 4 / 4` (su `70`) | `18/18 passed` | `0` failed, `0` errori GPU/JS (solo `GET /favicon.ico 404`) |
| `?mode=C` | `63 / 3 / 4` (su `70`) | `18/18 passed` | `2D Twins` `7/7 passed`, `0` failed |
| `?mode=A` | `17 / 49 / 4` (su `70`) | `4/18 passed · 14 skipped` | `0` failed |
| `?physics&mode=B` | `71 / 5 / 4` (su `80`) | `18/18 passed` | `wasmFeatures.physics2d=true`, `Physics` `9/10 · 1 skipped`, `0` failed |

## 2. Non-regressione `sdfOversize = 1.0` (`regress`)

- **Confronto:** `2df8d6d` (`head-regress.json`) vs `e4fb26d` (`base-regress.json`) su griglia `64x36 = 2304` punti in `light-buffer` (`960x540`), layer `0`.
- **Risultato:** `maxAbs = 0`, `diffCount = 0` su tutte le `2304 x 4 = 9216` componenti (equivalenza bit-esatta rispetto a `e4fb26d`).

## 3. Uscita SDF per luci puntiformi fuori schermo (`offscreen`)

Luce `point` fuori dal bordo sinistro (`[-23.778, 5]`, `range: 20`, `sdfOversize: 1.0`), occludente verticale `0.8 × 2` a `[-17.778, 3]`:

| Revisione | `qClear` (`[-16.778, 1]`) | `qRef` (`[-16.778, 9]`) | `qShadow` (`[-15.778, 2]`) | Esito |
|---|---|---|---|---|
| `e4fb26d` (pre-8c) | `[0.0600, 0.0699, 0.1200, 1]` | `[1.2500, 1.0830, 0.7734, 1]` | `[0.0600, 0.0699, 0.1200, 1]` | Falsa ombra (buio fino all'ambient) lungo la marcia verso l'emittente fuori schermo |
| `2df8d6d` (Step 8c) | `[1.2500, 1.0830, 0.7734, 1]` | `[1.2500, 1.0830, 0.7734, 1]` | `[0.0600, 0.0699, 0.1200, 1]` | `qClear == qRef` bit-esatto; nessun falso oscuramento e ombra dell'occludente intatta |

## 4. Sweep `sdfOversize` (`oversize`)

Luce `directional` (`rotation: 0`) con occludente fuori schermo a `x = xL - 1.5`:

| `sdfOversize` | `sdfSets` | `occluders` | `shadowPt` | `openPt` |
|---:|---:|---:|---|---|
| `1.0` | `0` | `0` | `[1.0596, 0.9717, 0.8213, 1]` | `[1.0596, 0.9717, 0.8213, 1]` |
| `1.1` | `1` | `1` | `[0.0600, 0.0699, 0.1200, 1]` | `[1.0596, 0.9717, 0.8213, 1]` |
| `1.2` | `1` | `1` | `[0.0600, 0.0699, 0.1200, 1]` | `[1.0596, 0.9717, 0.8213, 1]` |

Con `sdfOversize: 1.0` l'occludente fuori schermo resta fuori dal rettangolo SDF (`sdfSets: 0`); con `1.1` e `1.2` entra nel padding SDF (`sdfSets: 1, occluders: 1`) e proietta correttamente l'ombra su `shadowPt`.

## 5. Costo GPU ABBA (`cost`, `6` blocchi × `>= 120` campioni per finestra)

Scena mista (`4` occludenti, `1` point, `1` spot con angoli default `30°`/`45°`, `1` directional) a `1920x1080` (`light-buffer` `960x540`). Texture SDF (`pad = round(buf * (oversize - 1))` per lato): `960x540` (`10` step JFA + `1` `LOAD_PASS` = `11` pass) a `1.0`, `1152x648` (`+44.0%` texel, `11` step JFA = `12` pass) a `1.1`, `1344x756` (`+96.0%` texel, `11` step JFA = `12` pass) a `1.2`.

| Coppia ABBA | Pass | Media `1.0` (ms) | Media `B` (ms) | `Δ` medio ± SE (ms) | IC 95% (`df=5`) | `Δ%` |
|---|---|---:|---:|---|---|---:|
| `1.0` vs `1.1` | `light-groups/seed` | `0.0047` | `0.0048` | `+0.0001 ± 0.0005` | `[-0.0010, +0.0013]` | `+3.1%` |
| `1.0` vs `1.1` | `light-groups/sdf` | `0.7737` | `1.1509` | `+0.3773 ± 0.0017` | `[+0.3728, +0.3817]` | `+48.8%` |
| `1.0` vs `1.1` | `light-groups/accum` | `0.2225` | `0.2262` | `+0.0037 ± 0.0005` | `[+0.0025, +0.0049]` | `+1.7%` |
| `1.0` vs `1.1` | `frameMs` | `1.8630` | `2.2256` | `+0.3626 ± 0.0016` | `[+0.3585, +0.3668]` | `+19.5%` |
| `1.0` vs `1.2` | `light-groups/seed` | `0.0050` | `0.0044` | `-0.0006 ± 0.0004` | `[-0.0017, +0.0005]` | `-12.1%` |
| `1.0` vs `1.2` | `light-groups/sdf` | `0.7782` | `1.5408` | `+0.7626 ± 0.0015` | `[+0.7588, +0.7665]` | `+98.0%` |
| `1.0` vs `1.2` | `light-groups/accum` | `0.2236` | `0.2344` | `+0.0108 ± 0.0005` | `[+0.0094, +0.0122]` | `+4.8%` |
| `1.0` vs `1.2` | `frameMs` | `1.8699` | `2.6309` | `+0.7610 ± 0.0030` | `[+0.7532, +0.7688]` | `+40.7%` |

Artifatti raw: [`comparison.json`](./comparison.json), [`head-regress.json`](./head-regress.json), [`base-regress.json`](./base-regress.json), [`head-offscreen.json`](./head-offscreen.json), [`base-offscreen.json`](./base-offscreen.json), [`head-oversize.json`](./head-oversize.json), [`head-cost.json`](./head-cost.json).
