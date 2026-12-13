# Evidenza GPU Live — Milestone 4: P7 (Texture Model 2.0 & Primitiva Sprite Completa)

**Data:** 2026-12-13  
**Branch:** `feat/p7-texture-sprite`  
**Adattatore WebGPU:** `amd / rdna-3, subgroups 32-64` (AMD Phoenix1 iGPU su host Linux, `Cull: atomic path`)  
**Strumento:** `chrome-devtools-gpu` + `anti-reload-init.js` + override `powerPreference: 'low-power'` + `tab-runner.js` contro `vite --strictPort --port 5173`.

## Riepilogo Esecuzioni Live

| Configurazione Harness | Tab | Esito Totale | Check Tab `Primitives` | Errori Console / WebGPU |
|---|---|---|---|---|
| `http://localhost:5173/?mode=auto&bench` (Mode B default) | 10/10 | `68/76 passed · 4 skipped · 4 pending` (`0` failed) | `14/15 passed · 1 skipped` (anche su click ripetuto dopo tutti i tab) | Solo 404 atteso su `/favicon.ico`; `0` errori WebGPU/JS |
| `http://localhost:5173/?mode=C&bench` (Mode C scatter) | 10/10 | `69/76 passed · 3 skipped · 4 pending` (`0` failed) | `14/15 passed · 1 skipped` | Solo 404 atteso su `/favicon.ico`; `0` errori WebGPU/JS |
| `http://localhost:5173/?mode=A&bench` (Mode A workers) | 10/10 | `17/76 passed · 55 skipped · 4 pending` (`0` failed) | `0/15 passed · 15 skipped` | Solo 404 atteso su `/favicon.ico`; `0` errori WebGPU/JS |
| `http://localhost:5173/?physics&mode=B` (Physics 2D) | 11/11 | `77/86 passed · 5 skipped · 4 pending` (`0` failed) | `14/15 passed · 1 skipped` (`Physics`: `9/10 passed · 1 skipped`) | Solo 404 atteso su `/favicon.ico`; `0` errori WebGPU/JS |

> Nota sui `pending`: i `4 pending` su tutte le configurazioni appartengono al tab `Input` (`Keyboard`, `Click`, `Pointer move`, `Scroll`), in attesa di input interattivo umano come da baseline harness. Lo `1 skipped` in `Primitives` è `MSDF text` (`no font atlas in demo assets`).

## Dettaglio Check P7 in `ts/src/demo/sprite-checks.ts`

1. **`Quad UV sub-rect (sprite sheet + no bleed)`** — Verifica campionamento di un singolo quadrante (`TL` rosso senza verde/bleeding sui bordi grazie al clamping half-texel, `BR` giallo) e flip UV `(1, 1, 0, 0)`.
2. **`Sampler nearest vs linear & non-square sub-rect`** — Verifica texture split B/W con `sampler: 'nearest'` vs `'linear'` (`nearest(0.00|1.00)`, `linearR=0.71` sul bordo texel) e aspect-preserving UV su texture `64x32` (`preserveAspect: true`, `uv=0.00,0.00,1.00,0.50`).
3. **`Quad tint & alpha (fade + black)`** — Verifica tinta su quad senza texture `(0.800, 0.200, 0.400)`, alpha blending 50% su sfondo `0.067` (`0.283, 0.533, 0.283`) e sentinella tinta nera opaca `(0, 0, 0, 1)` distinta dal default `(0,0,0,0) -> (1,1,1,1)`.
4. **`Entity visibility (hide/show + picking)`** — Verifica `hide()` / `show()` end-to-end: visibile (`>0.9` + `hitTest` ritorna l'entity ID), nascosto (`0.067` background + `hitTest` ritorna `null`), ri-mostrato (`>0.9` + `hitTest` ritorna lo stesso entity ID).
5. **`Gradient full RGB/RGBA stops`** — Verifica packing intero 24-bit zero-NaN su `stop0`/`stop1` blu -> verde (`0.000, 0.101, 0.898 -> 0.000, 0.901, 0.099`) e alpha blending RGBA rosso opaco -> ciano trasparente.
6. **`Texture lifecycle (>256 cyclic unload, compact, GPU mipmaps)`** — Verifica 260 cicli load/unload consecutivi senza esaurire gli slot (riuso `freeList` generazionale con protezione ABA), compattazione `engine.compact({ textures: true })` (ritorno a `0` su pool pulito / baseline su esecuzione ripetuta) e campionamento mipmap GPU generati via `GpuMipmapGenerator` (`mips=7`, `minified ~0.50`, `gpuErr=0`).
