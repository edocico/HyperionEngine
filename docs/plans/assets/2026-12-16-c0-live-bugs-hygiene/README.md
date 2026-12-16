# Evidenza Milestone `C0` — Bonifica Bug Live Critici & Hygiene Immediata

**Data:** 2026-12-16  
**Baseline:** `master @ e69eeca` (`Merge branch 'engine_competitive_analysis'`, 28 commit `8a17ad6..8046f7f`)  
**Hardware GPU:** Apple GPU / Metal (`apple / metal-3 / 0x0000, subgroups 32-32`, macOS `27.3` `arm64`, Chrome via `chrome-devtools-gpu`)  
**Autorità:** `hyperion-masterplan.md` — **1 deviazione esplicita approvata dal proprietario (`2026-12-15`):** Decisione `5A` WebGPU-Only (nessun fallback WebGL 2 né Canvas 2D; `Hyperion.create()` rifiuta con `WebGpuUnavailableError` in assenza di WebGPU o canvas valido, salvo opt-in `{ headless: true }` con `engine.hasRenderer === false`).

---

## 1. Riepilogo Interventi (`C0.1`–`C0.6`)

1. **`C0.1` — Shader & Rendering (`4cca84c`..`8a1403f`):** fix `line_occluder` su `SDF_SEED_FORMAT = 'r8unorm'` (`vec4f(1.0, 0.0, 0.0, 1.0)` invece di `in.screenUV.x`), fix integrale `BoxShadow` rounded-box sfocato e AA `fwidth(d)` sul ramo nitido, guard `avgScreenTexSize` e chiarimento `unitRange` in `msdf-text.wgsl`, distinzione di `tint(0,0,0,0)` esplicito su `Quad` tramite sentinella/alpha.
2. **`C0.2` — Camera, DPR, Input & Debug (`9f7b2c1`..`0f82b1d`):** preservazione `near`/`far` in `CameraAPI.zoom()` e proiezione custom / repaint in pausa in `Hyperion.resize()`, allineamento coordinate CSS HiDPI tra `InputManager` e `picking.hitTest()` + guard `devicePixelRatio`, reset `keysDown`/`buttonsDown` su `blur`/`visibilitychange`/`pointercancel`/`pointerleave`, filtro `ke.repeat`, `onClick` con soglia drag, `wheel.deltaMode`, stop `focus()`/`outline: none` aggressivi, protezione `SpatialGrid` / `BoundsVisualizer` da luci `f32::MAX` / `Hidden` + cleanup Mode A, fix `debugCameraPlugin`.
3. **`C0.3` — Concorrenza, Mode A, Loop & `device.lost` (`c99fa12`..`bb032fb`, `8046f7f`):** triple-buffering con seqlock atomico e normalizzazione `u32` senza segno in `SharedRenderState`, contratto `WebGpuUnavailableError` / `{ headless: true }` / remount `StrictMode` (Decisione `5A`), comandi `set-paused`/`shutdown` in `RenderWorker` (con ridisegno in pausa su resize in Mode A), blocco `render()` dopo `device.lost` in B/C, `.unref()` su `WorkerSupervisor`, `maxDeltaTime` clamp + stop RAF in pausa + `visibilitychange` + `onError` su `GameLoop` + clamp `dt` particelle.
4. **`C0.4` — Rust, Gerarchia, `compact()` & Fisica (`8d81849`..`6b46ccd`, `8046f7f`):** opcodes `ResetForces` (`60`) e `AddTorque` (`61`) (`MAX_COMMAND_TYPE = 62`) e supporto forze/impulsi/coppie su corpi pending, `QueryFilter` del Character Controller allineato a `collision_groups`, chiusura leak `pending_joint_overrides`, validazioni finiteness/bounds su query e snapshot, fix counter `CreateCollider` orfano e pulizia `removed_colliders`, arresto deriva infinita dell'audio listener + `dt` reale + opt-out camera follow, blocco bypass profondità >64 su reparent sottoalberi, `shrink_to_fit()` completo in Rust e cablaggio di `Hyperion.compact()` verso WASM + shadow CPU nei tre modi.
5. **`C0.5` — Texture, Mode A Fallback, KTX2 & Audio (`c96a08b`..`d41bb6a`):** fallback `ImageBitmap` e `loadTiledTexture` in Mode A senza `createImageBitmap` nel worker né doppio `fetch`, dedup `inFlight` su `filter`/`mipmaps`, clear layer `freeList` riciclati, eliminazione doppia decodifica PNG, `loadTextures()` concorrente, reset `BasisTranscoder.initPromise` su errore, `RemoteTextureMirror` con `stateSeq`/timeout cleanup/`mipCount`, fix KTX2 (mip compressi BC7/ASTC, overflow `R8G8B8A8`, `formatMatchesTier`, allineamento 4×4 NPOT, `layerCount`/`faceCount`/`KTXorientation`), hardening `AudioManager` (`resp.ok`, `inFlight`, `loadAll` parallelo, stato pre-init, `SpatialConfig`, fade continuo).
6. **`C0.6` — Packaging, Asset Pipeline & Hygiene (`cb481de`..`642cec6`):** allineamento `__DEV__` in `build-lib.mjs` / `hyperionVite()` e rimozione leak `vite/client` dai `.d.ts` (`tsconfig.lib.json`), fix `asset-pipeline` (`scanner` ricorsivo + sanitizzazione identificatori, `codegen`, `ktx2-node`, `vite-plugin`), pulizia root (`phase3-test.png`, `firebase-debug.log`, `.gitignore` `.tokensave/`) e riallineamento drift documentale.

---

## 2. Validazione (`scripts/preflight.sh --full`) — 16/16 gate PASS

Comando eseguito su macOS `27.3` (`arm64`): `caffeinate -dimsu bash scripts/preflight.sh --full` → **exit `0` (`16/16` PASS in `1m 48s`)**:

| Gate | Risultato Verificato |
|---|---|
| `[01]` Rust (`hyperion-core`, nessuna feature) | `109` lib / `157` totali (`109 + 0 + 9 + 0 + 19 + 11 + 0 + 1 + 8 + 0 + 0`, `1` `#[ignore]` `bench_100k`) |
| `[02]` Rust (`--features physics-2d`) | `176` lib / `313` totali (`176 + 0 + 9 + 0 + 19 + 11 + 80 + 10 + 8 + 0 + 0`, `1` `#[ignore]` `bench_100k`) |
| `[03]` Rust (`--features dev-tools`) | `123` lib / `177` totali (`123 + 0 + 9 + 0 + 19 + 11 + 0 + 1 + 8 + 6 + 0`, `1` `#[ignore]` `bench_100k`) |
| `[04]` Rust (`--all-features`) | `197` lib / `354` totali (`197 + 0 + 9 + 4 + 19 + 11 + 88 + 10 + 8 + 8 + 0`, `157` integration su `8` file `verify_*.rs` + `1` `#[ignore]` `bench_100k`) |
| `[05]` Clippy (`--all-features --all-targets -- -D warnings`) | `0` warning |
| `[06]`–`[07]` WASM Core Release | `58,713 B` raw / `22,516 B` gzip (`< 204,800 B`, `49` export, `0` host import) |
| `[08]`–`[09]` WASM Physics Release | `749,319 B` raw / `297,115 B` gzip (`< 409,600 B`, `64` export, `0` host import) |
| `[10]` WASM Exports Gate | `PASS: core=49 exports (imports=0), physics=64 exports (imports=0)` |
| `[11]` TypeScript Type Check | `tsc --noEmit` exit `0` |
| `[12]` Vitest (`HYPERION_REQUIRE_REAL_WASM=1`) | `138` file, `2684 passed \| 7 skipped (2691)` |
| `[13]` Vite Build Harness | OK (`engine-worker` `24.72 kB`, `render-worker` `324.69 kB`, `3` asset `.wasm`) |
| `[14]` Packaging `build:lib` + `test:pack-smoke` | Tarball `1,083,222 B`, `120` file, `tsc` strict + Node 24 ESM dual-WASM + Vite build OK |
| `[15]` WGSL Naga (`validate-wgsl-naga.mjs`) | `25/25 valid (naga)` |
| `[16]` Protocollo SSOT (`check-protocol-drift.sh`) | `OK` (`MAX_COMMAND_TYPE=62, top=61, exports=76`) |

---

## 3. Verifica WebGPU Reale — Apple GPU / Metal (`chrome-devtools-gpu`)

Adapter verificato in console su tutte e 6 le navigazioni: `[Hyperion] WebGPU adapter: apple / metal-3 / 0x0000, subgroups 32-32` (nessun `SOFTWARE FALLBACK`).  
Su tutte le sessioni: `timedOut: false`, `wrongActiveTab: false`, `viteWsCloses: []`, `0` errori WebGPU / JS / `LeakDetector` / hook (unici `404` attesi su `/favicon.ico`).

| URL | Mode Risolto | Passati / Skip / Pending / Fail | Note Verificate |
|---|---|---:|---|
| `/?mode=A&bench` | `A` (`hasRenderer: true`, `physics2d: false`) | **74 / 3 / 4 / 0** | `Primitives 15/16`, `Scene Graph 5/5`, `Input 2/6` (`4` pending interattivi), `Audio 4/4`, `Particles 4/4`, `Rendering FX 7/7`, `Lighting 19/19`, `Debug Tools 6/7`, `Lifecycle 6/6`, `2D Twins 6/7`. |
| `/?mode=auto&bench` | `A` (`hasRenderer: true`, `physics2d: false`) | **74 / 3 / 4 / 0** | `preferredMode: 'auto'` seleziona **Mode A** su Apple GPU / Chrome. Parità 1:1 con Mode B. |
| `/?mode=B&bench` | `B` (`hasRenderer: true`, `physics2d: false`) | **74 / 3 / 4 / 0** | Parità completa con Mode A. Verificati i nuovi check `C0` (dettagli sotto). |
| `/?mode=C&bench` | `C` (`hasRenderer: true`, `physics2d: false`) | **75 / 2 / 4 / 0** | `2D Twins 7/7 passed` (`Transparent sort under churn` attivo in Mode C). |
| `/?physics&mode=A` | `A` (`hasRenderer: true`, `physics2d: true`) | **83 / 4 / 4 / 0** | Tutte le `11` tab verdi; `Physics 9/10 passed · 1 skipped` (`Physics debug lines` skippato su build release). |
| `/?physics&mode=B` | `B` (`hasRenderer: true`, `physics2d: true`) | **83 / 4 / 4 / 0** | Tutte le `11` tab verdi; `Physics 9/10 passed · 1 skipped` (`Physics debug lines` skippato su build release). |

### Dettaglio nuovi check GPU introdotti in `C0` (letti su `/?mode=B&bench`)

- **`Primitives` — `Circular blurred box shadow`:** `✓ center r=0.349, edge r=0.199, corner r=0.078, out r=0.067`
- **`Lighting` — `Line occluder left-half shadow`:** `✓ shadow lum=0.182, open lum=1.041, floor lum=0.182`
