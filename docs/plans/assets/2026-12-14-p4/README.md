# Evidenza GPU P4 — Pipeline di Post-Processing Componibile, Outline/JFA & `cullMode: 'none'`

**Data:** 2026-12-14  
**Branch:** `feat/p4-post-processing`  
**Adapter hardware:** `amd / rdna-3, subgroups 32-64` (AMD Radeon Phoenix1, Chrome DevTools GPU)

## Obiettivo

Verifica live su hardware WebGPU reale (RDNA 3) dei 7 check reali della tab **Rendering FX** ([`ts/src/demo/rendering-fx.ts`](../../../ts/src/demo/rendering-fx.ts)) dopo l'unificazione della pipeline P4 (`FinalCompositePass`, `BloomPass` lineare HDR read-modify-write su `scene-hdr`, `OutlinePass` composito con JFA `textureLoad` pixel-space e straight-alpha blend su `scene-hdr`, `cullMode: 'none'` su entità 2D flat e propagation completa di `enablePostProcessing` nei modi A/B/C).

## Matrice Risultati Live GPU

| URL Harness | Modo Effettivo | Tab | Totale Passati / Skip / Pending | Rendering FX | Errori WebGPU/JS |
|---|---|---:|---|---|---|
| `?mode=auto&bench` | `B` (`'auto'` default P8a) | 10/10 | `72/79 passed · 3 skipped · 4 pending` | `7/7 passed` (0 skip) | 0 (solo 404 `/favicon.ico`, `wsCloses: []`) |
| `?mode=C&bench` | `C` (Worker SharedArrayBuffer) | 10/10 | `73/79 passed · 2 skipped · 4 pending` | `7/7 passed` (0 skip) | 0 (solo 404 `/favicon.ico`) |
| `?mode=A&bench` | `A` (Main-thread fallback) | 10/10 | `17/79 passed · 58 skipped · 4 pending` | `0/7 passed · 7 skipped` (`enablePostProcessing` propagato senza errori) | 0 (solo 404 `/favicon.ico`) |
| `?physics&mode=B` | `B` (`physics2d: true`) | 11/11 | `81/89 passed · 4 skipped · 4 pending` | `7/7 passed` (`Physics: 9/10 passed · 1 skipped`) | 0 (solo 404 `/favicon.ico`) |

## Dettaglio dei 7 Check Reali (`Rendering FX`) in `?mode=auto&bench`

1. **Bloom**: `6px outside: 0.067->0.082, center=1.000, clear=0.067->0.067`
2. **Outline (all primitives + transparent)**: `H(0.769, 0.392, 0.016) V(1.000, 0.502, 0.000) transp(0.875, 0.443, 0.008) unsel(0.067, 0.067, 0.067)`
3. **Bloom + Outline combined**: `ring(0.780, 0.404, 0.027), unselected+6px bloom(0.086, 0.086, 0.086)`
4. **Tonemap switch (`enablePostProcessing`)**: `none=(0.067,1.000) pbr=(0.027,0.871) aces=(0.071,0.804)`
5. **FXAA toggle**: `rotated edge intermediate pixels: fxaa=false -> 0, fxaa=true -> 2`
6. **Resize (with Outline + Bloom active)**: `scene-hdr 800x600 (ring 0.996, 0.498, 0.000), restored 2975x1776`
7. **Mirrored 2D entity (`cullMode: none`)**: `interior=1.000, 1.000, 1.000, outline=0.627, 0.325, 0.027`

## Console Verification (`?physics&mode=B`)

- `[Hyperion] WebGPU adapter: amd / rdna-3, subgroups 32-64`
- `[Hyperion] Cull: atomic path (the subgroup path needs subgroups of exactly 32 lanes)`
- `[Hyperion] Harness execution mode: B (override with ?mode=A|B|C|auto) | wasmFeatures: {"physics2d":true,"devTools":false,"physicsDebug":false}`
- Nessun errore di validazione WebGPU, nessuna eccezione runtime, nessun reload inatteso (`wsCloses: []`).
