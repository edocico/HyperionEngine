# Evidenze GPU Passo 10 — Mode A (AMD Phoenix1)

- **Data:** 2026-12-10
- **Adapter WebGPU:** `amd / rdna-3, subgroups 32-64` (percorso Cull: atomic)
- **Browser:** Chrome via `chrome-devtools-gpu`

## 1. M6b — Mode A contro Mode B e Mondo Vuoto (`m6b-result.json`)

Su pagina `?mode=A&bench` fresca (a mondo vuoto iniziale, `entityCount = 0`), il backing store del canvas si ridimensiona subito a `1715×1092` (`980×624` CSS px × `dpr 1.75`) anziché rimanere al default HTML `300×150`.

Dopo lo spawn dei 3 quad 2D M6b (`x = -4` bianco, `x = 0` gradiente rosso uniforme `[0, 1, 0, 0, 1, 1]`, `x = 4` bianco `.transparent()`, scala `2×2`) e dopo la distruzione di tutti e 3 (`entityCount` da `3` a `0`, attesi 15 frame), il campionamento con `pixels.py` dà parità esatta `0/255` tra Mode A e Mode B:

| Punto mondo | Mode A (3 quad) | Mode A (dopo `destroy()`) | Mode B (3 quad) | Mode B (dopo `destroy()`) |
|---|---|---|---|---|
| `(-4, 0)` | `(255, 255, 255)` lum `255.0` | `(17, 17, 17)` lum `17.0` | `(255, 255, 255)` lum `255.0` | `(17, 17, 17)` lum `17.0` |
| `(0, 0)` | `(255, 0, 0)` lum `54.2` | `(17, 17, 17)` lum `17.0` | `(255, 0, 0)` lum `54.2` | `(17, 17, 17)` lum `17.0` |
| `(4, 0)` | `(255, 255, 255)` lum `255.0` | `(17, 17, 17)` lum `17.0` | `(255, 255, 255)` lum `255.0` | `(17, 17, 17)` lum `17.0` |
| `(-4, 1.2)` (sfondo) | `(17, 17, 17)` lum `17.0` | `(17, 17, 17)` lum `17.0` | `(17, 17, 17)` lum `17.0` | `(17, 17, 17)` lum `17.0` |

- Screenshot: `m6b-nonempty-A.png`, `m6b-empty-A.png`, `m6b-nonempty-B.png`, `m6b-empty-B.png`
- `0` warning o errori in console in entrambi i modi.

## 2. Crash GPU Live (`chrome://gpucrash`, `gpucrash-result.json`)

Con la pagina aperta su `http://localhost:5173/?mode=A&bench`, l'apertura di `chrome://gpucrash` in una seconda scheda ha riavviato il processo GPU in background:
- `window.__hyperionDeviceLost`: `["A valid external Instance reference no longer exists."]`
- Console:
  - `[Hyperion] GPU device lost: A valid external Instance reference no longer exists.`
  - `[Hyperion] Device lost callback: A valid external Instance reference no longer exists.`
  - `[Hyperion] Worker 1 heartbeat timeout` (unico avviso temporaneo durante il riavvio del processo)
- Nessun loop continuo di errori WebGPU dopo la perdita del device (loop `requestAnimationFrame` del render worker fermato correttamente).

## 3. Regressione Harness Completo (`harness-results.json`)

| URL | Passed | Skipped | Pending | Failed | Note console |
|---|---:|---:|---:|---:|---|
| `?mode=A&bench` | 17 | 49 | 4 | 0 | solo `favicon.ico` 404 |
| `?mode=B&bench` | 62 | 4 | 4 | 0 | solo `favicon.ico` 404 |
| `?mode=C&bench` | 63 | 3 | 4 | 0 | solo `favicon.ico` 404 (`2D Twins: 7/7`) |
| `?physics&mode=B&bench` | 62 | 4 | 4 | 0 | `?bench` omette tab `Physics`; solo `favicon.ico` 404 |
| `?physics&mode=B` | 71 | 5 | 4 | 0 | `Physics: 9/10 passed · 1 skipped`; solo `favicon.ico` 404 |
