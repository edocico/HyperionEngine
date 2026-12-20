# Evidenze Milestone `C13` — Game Kit (`@hyperion/game-kit`)

**Data:** 2026-12-20  
**Hardware GPU reale:** Chrome Apple Metal-3 (`[Hyperion] WebGPU adapter: apple / metal-3, subgroups 32-32`)  
**Branch:** `feat/c13-game-kit`

## Screenshot Vertical Slice (Mode A — Apple Metal-3)

![Platformer Vertical Slice C13 su Chrome Apple Metal-3](vertical-slice-metal3.png)

Elementi verificati visivamente nello screenshot (`1280 × 720`, Mode A full isolation):
- Tilemap chunked Tiled `.tmj` dritta (`v = 1 - imgV`), terreno muschioso, muro laterale, pit di lava animata, piattaforme flottanti pulite (occluder limitati ai blocchi pieni opachi).
- Parallax su pilastri e montagne nello sfondo.
- Eroe Aseprite (`idle`) posato esattamente sul collider `compound` Rapier2D (`y = 2.4897`), mantello rosso/oro a 4 ossa `SkinnedMesh2D` steso a sinistra e scintilla `BoneAttachment` posizionata sulla punta di `c3`.
- Torce con illuminazione puntiforme 2D, gemme TexturePacker (`rotated: true`), slime TexturePacker (`trimmed: true`), etichetta `HYPERION C13` renderizzata come `BitmapText` (`Mesh2D` single-draw-call da BMFont `.fnt`).

## Risultati E2E Vertical Slice (`scripts/e2e-vertical-slice.mjs`)

Report completo: [`vertical-slice-metal3.json`](vertical-slice-metal3.json).

| Metrica / Controllo | Valore misurato |
|---|---|
| Esito globale | `ok: true` |
| Adapter GPU | `apple / metal-3, subgroups 32-32` |
| Modalità esecuzione | `Mode A` (full dual-worker isolation) |
| Frame misurati (dopo warmup 30) | `180` |
| **`avgFps`** / **`minFps`** | **`60.0` / `60.0`** (target `>= 60`) |
| `avgFrameMs` / `p95FrameMs` / `p99FrameMs` | `16.67 ms` / `16.67 ms` / `16.67 ms` |
| `initial` (Tiled Lv1, collider `compound`) | `x=3.50`, `y=2.4897`, `grounded=true`, `heroState='idle'`, `chunkCount=7`, `entityCount=32` |
| `afterRun` (input right + gem pickup) | `x=9.12`, `vx=7.50`, `score=1/5`, `heroState='run'`, `grounded=true` |
| `afterJump` | `x=10.75`, `y=3.5103`, `vy=7.10`, `heroState='jump'`, `grounded=false` |
| `save -> mutate -> load` (`localStorage` + `SceneManager` JSON) | `saved=(14.28, score=1)` → `mutated=(11.56)` → `restored=(14.28, score=1, heroState='idle')` |
| Switch Livello 2 (`LDtk`) | `levelFormat='ldtk'`, `chunkCount=2`, `entityCount=18`, `y=2.4909`, `grounded=true` |
| Errori console / pagina | `0` / `0` |

## Risultati Validazione Completa

| Check | Risultato |
|---|---|
| `bash scripts/preflight.sh --full` | **26/26 PASS** (Rust 5 feature set + `hyperion-audio`, Clippy 0 warning, 5 WASM release + gate, Naga `32/32 valid`, protocol `MAX_COMMAND_TYPE=149, top=148, exports=102`) |
| Vitest `hyperion-engine` (`HYPERION_REQUIRE_REAL_WASM=1`) | `182/182` file, `3,028 passed | 7 skipped (3,035)` |
| Vitest `@hyperion/game-kit` (incluso test WASM `physics-2d` reale) | `6/6` file, `41/41 passed` |
| Tarball `hyperion-engine` | `3,856,786 B`, `447` file |
| Tarball `@hyperion/game-kit` | `122,618 B`, `7` entrypoint, `16` file in `dist/`, `0` runtime deps |
| `npm --prefix ts run test:bundlers` | `ok: true` (`6/6` bundler: Vite 6, Webpack 5, Rollup 4, esbuild, Next.js 15, Vanilla ESM + `4/4` esempi inclusa `platformer-vertical-slice`) |
| `npm --prefix ts run docs:ts` / `docs:rust` | `0` errori / `0` warning (`-D warnings`) |
| `node scripts/track-size-and-bench.mjs --check` | `ok: true` (`core` `0.9346 ms/tick`, `physics-lite` `0.9465 ms/tick`, hash `0xf42d1517543b082`, 5 WASM invariati) |
| `node scripts/e2e-webgpu.mjs --full-matrix` | `ok: true` (`7/7` URL verdi su Chrome Apple Metal-3, `negativeNoWebGpu: ok`, `0` errori fatali/pagina) |

## Non Verificato Localmente

- Audio percettivo reale su altoparlanti e sblocco gesto utente nel test headless (verificata solo la sintesi WAV e il percorso codice; l'Audio 2.0 completo resta verificato dal tab `Audio: 9/9 passed` di `e2e-webgpu.mjs --full-matrix`).
- Esecuzione `platformer-vertical-slice` su Windows D3D12, Linux SwiftShader/AMD, Firefox e Safari (la CI multi-OS eseguirà comunque build/test/pack-smoke di `@hyperion/game-kit` su tutti e 3 gli OS).
