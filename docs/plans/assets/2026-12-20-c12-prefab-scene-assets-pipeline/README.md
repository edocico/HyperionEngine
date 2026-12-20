# Evidenza di Chiusura — Milestone `C12`

**Data:** 2026-12-20  
**Branch:** `feat/c12-prefab-scene-assets-pipeline`  
**Piano esecutivo:** [`docs/plans/2026-12-20-c12-prefab-scene-assets-pipeline-plan.md`](../../2026-12-20-c12-prefab-scene-assets-pipeline-plan.md)  
**Deviazioni da `hyperion-masterplan.md`:** nessuna nuova deviazione (`5A` WebGPU-Only invariata).

## Commit inclusi
| Commit | Contenuto |
|---|---|
| `ecbcaf1` | `fix(ci)`: `cygpath -u` + `tar --force-local` per `binaryen` su `windows-latest` |
| `96425d7` | `feat(c12)`: Prefab 2.0 (gerarchie ricorsive, prefab annidati, componenti completi, override arbitrari, cycle check) |
| `5a16c29` | `feat(c12)`: AssetManager unificato (`Assets`, manifest, bundle ref-counted, progress, retry/backoff, `AbortController`, Cache API) |
| `431e01c` | `feat(c12)`: SceneManager (ciclo vita, additive, fade/crossfade, serializzazione JSON, wiring `Hyperion`) |
| `27a154e` | `fix(c12)`: round-trip completo snapshot portabile `"HYPS"` v1 in `saveSceneWithSnapshot` / `loadFromJson` |
| `70674c7` | `feat(c12)`: Asset Pipeline 2.0 (`png-codec`, `atlas-packer` + extrusion, `parseKTX2Metadata`/`buildRgba8Ktx2`, `ktx2-encoder`, `scanAssets`, `generateAssetManifestCode`, `hyperionAssets({ assetDir })`) |
| `870383d` | `test(c12)`: 3 check GPU live C12 nel tab `Lifecycle` (`ts/src/demo/c12-checks.ts`) |

## Risultati di Validazione

### 1. `bash scripts/preflight.sh --full`
- Esito: **`25/25 PASS`** (exit code `0`)
- Vitest (con `HYPERION_REQUIRE_REAL_WASM=1`): **`182 passed (182)` file, `3,027 passed | 7 skipped (3,034)` test**
  - Prefab 2.0 (`ts/src/prefab/`): `4/4` file, `50/50` test
  - AssetManager (`ts/src/assets/`): `2/2` file, `11/11` test
  - SceneManager & Serializer (`ts/src/scene/`): `2/2` file, `7/7` test
  - Asset Pipeline 2.0 (`ts/src/asset-pipeline/`): `9/9` file, `45/45` test
- Packaging (`npm run build:lib && npm run test:pack-smoke`): **`ok: true`**, `tarballBytes: 3,855,920`, `tarballFileCount: 447`
- Validazione WGSL Naga: **`32/32 valid (naga)`**
- Protocollo SSOT: **`OK: Rust <-> TS <-> WGSL protocol SSOT verified (MAX_COMMAND_TYPE=149, top=148, exports=102)`**

### 2. Multi-Bundler & Esempi (`npm --prefix ts run test:bundlers`)
- Esito: **`ok: true`** — Vite 6 (`wasmCount: 6`), Webpack 5, Rollup 4, esbuild, Next.js 15 App Router, Vanilla ESM (`checkedFiles: 11`), più tutti e 3 gli esempi standalone (`game-arcade`, `canvas-editor`, `desktop-tauri`).

### 3. Documentazione API & Benchmark/Size Regression
- `npm --prefix ts run docs:ts` (TypeDoc): **`0` errori** (`54` warning non bloccanti).
- `npm --prefix ts run docs:rust` (`cargo doc -D warnings`): **`0` warning**.
- `node scripts/track-size-and-bench.mjs --check`: **`ok: true`**
  - `core`: `133,398 B` raw / `49,081 B` gzip (invariato) · `10k × 60 tick` = `0.9185 ms/tick` (hash `0xf42d1517543b082`)
  - `core-dev`: `178,987 B` raw / `60,406 B` gzip (invariato)
  - `physics-lite`: `219,706 B` raw / `83,768 B` gzip (invariato) · `0.9406 ms/tick` (hash `0xf42d1517543b082`)
  - `physics-2d`: `1,001,371 B` raw / `392,337 B` gzip (invariato)
  - `audio`: `57,398 B` raw / `24,830 B` gzip (invariato)

### 4. Verifica WebGPU Live — Chrome Apple Metal-3 (`node scripts/e2e-webgpu.mjs --full-matrix`)
Report: `target/gpu-check/c12-chrome-metal3.json` · Adapter: `apple / metal-3 / 0x0000, subgroups 32-32` · Esito globale: **`ok: true`**

| URL | Lifecycle (6 core + 3 C9 + 3 C12) | Rendering FX | Lighting | Debug Tools | Physics | Errori fatali / Page errors |
|---|---|---|---|---|---|---|
| `?mode=B&bench` | **12/12** | 18/18 | 22/22 | 11/11 | — | `0` / `0` |
| `?mode=C&bench` | **12/12** | 18/18 | 22/22 | 11/11 | — | `0` / `0` |
| `?mode=A&bench` | **12/12** | 18/18 | 22/22 | 11/11 | — | `0` / `0` |
| `?mode=auto&bench` | **12/12** | 18/18 | 22/22 | 11/11 | — | `0` / `0` |
| `?physics&mode=B&bench` | **12/12** | 18/18 | 22/22 | 11/11 | — | `0` / `0` |
| `?physics&mode=A&bench` | **12/12** | 18/18 | 22/22 | 11/11 | — | `0` / `0` |
| `?physics&mode=B` | — | — | — | — | **13/14 · 1 skip** | `0` / `0` |

- `negativeNoWebGpu`: **`ok: true`** (`WebGpuUnavailableError` visualizzato correttamente senza istanziare `window.__hyperion`).

## Non verificato su questa macchina
- Encoding CLI reale tramite binari esterni `toktx` / `basisu` (non installati su questo Mac; coperto da test unitari con `execRunner` iniettato e percorso pure-TS `target: 'rgba8'`).
- Riesecuzione CI Windows `windows-latest` post-fix `cygpath -u` / `tar --force-local`: sarà confermata automaticamente sul push di chiusura di `C12`.
- Browser/hardware esterni della matrice `C11` (Windows D3D12, Firefox WebGPU, Android ASTC, iOS Safari, Electron, shell nativa Tauri v2) restano invariati.
