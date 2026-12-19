# Milestone `C8` — Evidenza di Verifica: Audio 2.0 & `crates/hyperion-audio`

- **Branch:** `feat/c8-audio-2` (da `master @ e10ea56`, merge di `C7`)
- **Piano esecutivo:** [`docs/plans/2026-12-19-c8-audio-2-plan.md`](../../2026-12-19-c8-audio-2-plan.md)
- **Roadmap:** [`docs/plans/2026-12-15-competitive-readiness-roadmap.md`](../../2026-12-15-competitive-readiness-roadmap.md)
- **Data:** 2026-12-19
- **Browser verificati live:**
  - Chrome Apple Silicon / Metal-3 (`apple / metal-3 / 0x0000, subgroups 32-32`) via `chrome-devtools-gpu`
  - Safari / WebKit `27.3` (`Version/27.3 Safari/605.1.15`) via `safaridriver`

---

## Allineamento a `hyperion-masterplan.md` e Deviazioni Approvate

- **Nessuna nuova deviazione** introdotta in `C8`. Restano preservate le 5 deviazioni approvate (`5A` WebGPU-Only, `2` Protocollo Binario v2, `1` spawn default `'2d'`, `3` architettura texture ibrida 2-corsie, `4` estensibilità grafica dual-level Mode A) e la Decisione `5B` (`physics: 'lite'`).
- **Voci di `hyperion-masterplan.md` chiuse da `C8`:** `AudioWorklet` e `Dual WASM binary (hyperion-audio)` (`hyperion-masterplan.md:329-331,785`).
- **Vincoli rispettati:** zero dipendenze runtime npm aggiunte in `ts/`, zero dipendenze Cargo in `crates/hyperion-audio`, zero modifiche ABI Rust/WASM di `hyperion-core` (`MAX_COMMAND_TYPE = 149`, dimensioni `core`/`physics-lite`/`physics` invariate al byte), zero modifiche WGSL (Naga `32/32 valid`).

---

## Commit della Milestone (`C8.1`–`C8.6b` + fix live)

| Sotto-fase | Commit | Descrizione |
|---|---|---|
| `C8.1` | `07f807a` | `feat(c8): AudioTypes 2.0 e AudioMixer gerarchico con solo/mute, fade smooth e chain DSP` |
| `C8.2` | `eb446a5` | `feat(c8): streaming musica, trasporto completo (pause/seek/loop/fade/crossfade) e voice limiting con cooldown` |
| `C8.3` | `79d1a56` | `feat(c8): effetti DSP (BiquadFilter, Convolver, DynamicsCompressor) e AudioWorklet processor opzionale` |
| `C8.4` | `a1798c7` | `feat(c8): Spatial Audio 2.0 (HRTF/Doppler/orientamento/attachToEntity), AudioManager 2.0 e integrazione Hyperion` |
| `C8.6a` | `cfadf90` | `feat(c8): crate Rust/WASM crates/hyperion-audio zero-dipendenze (SVF, Freeverb, limiter, DC blocker, metering)` |
| `C8.6b` | `daf4633` | `feat(c8): bridge AudioWorklet <-> WASM hyperion-audio con backend auto/wasm/js e fallback automatico` |
| `C8.5` | `ec1bf92` | `test(c8): 5 check live Audio 2.0 con verifica backend AudioWorklet WASM` |
| Fix Check 3 | `8e69c90` | `fix(c8): azzera lastTriggerTime con clearSoundPolicy prima del check cooldown in c8-checks` |

*(Segue il commit di chiusura `docs(c8)`.)*

---

## Dimensioni WASM (4 Build) e Protocollo SSOT

| Build | File | Raw | Gzip | Gate | Export | Import |
|---|---|---:|---:|---|---:|---:|
| `core` | `ts/wasm/hyperion_core.wasm` | `133,398 B` | `49,081 B` (`47.93 KiB`) | `< 200 KiB` (PASS) | `68` | `0` |
| `physics-lite` | `ts/wasm-physics/lite/hyperion_core.wasm` | `219,706 B` | `83,768 B` (`81.80 KiB`, delta `+34,687 B` / `33.87 KiB`) | `<= 95 KiB`, delta `<= 40 KiB` (PASS) | `97` | `0` |
| `physics-2d` | `ts/wasm-physics/hyperion_core.wasm` | `1,001,371 B` | `392,337 B` (`383.14 KiB`) | `< 400 KiB` (PASS) | `97` | `0` |
| `audio` | `ts/wasm-audio/hyperion_audio.wasm` | `57,398 B` (`56.05 KiB`) | `24,830 B` (`24.25 KiB`) | `<= 30 KiB` (`30,720 B`) (PASS) | `19` | `0` |

- `scripts/check-protocol-drift.sh`: **`MAX_COMMAND_TYPE=149, top=148, exports=102`**.
- `scripts/check-wasm-exports.mjs`: `PASS: core=68 exports (backend=0, imports=0), physics-lite=97 exports (backend=1, imports=0), physics=97 exports (backend=2, imports=0, 67 core + all 26 wiring, release-only), audio=19 exports (imports=0)`.

---

## Suite di Validazione (`scripts/preflight.sh --full`, 24/24 PASS)

| Verifica | Risultato misurato |
|---|---|
| Rust `hyperion-core` default / `physics-lite` / `physics-2d` / `dev-tools` / `--all-features` | `190` / `195` / `365` / `192` / `380` passed (PASS) |
| Rust `hyperion-audio` | **`9 passed, 0 failed`** |
| Clippy (`physics-lite`, `hyperion-core --all-features`, `hyperion-audio --all-targets`, `-D warnings`) | **`0` warning** |
| 4 build WASM release + gate dimensione + gate export | **ALL PASS** |
| TypeScript `tsc --noEmit` | **PASS** |
| Vitest (`HYPERION_REQUIRE_REAL_WASM=1`) | **`168/168` file**, **`2,936 passed | 7 skipped (2,943)`** |
| `vite build` | **4 `.wasm` in `ts/dist/assets/`** (`hyperion_audio-Ca-Ke1cV.wasm` + `core`/`lite`/`physics`, zero bindgen glue) |
| Packaging (`build:lib` + `test:pack-smoke`) | `ok: true`, tarball **`1,539,711 B`**, **`157` file**, inclusi `audio.wasm` (`57,398 B` / `audio-Ca-Ke1cV.wasm`), `core.wasm`, `physics-lite.wasm`, `physics.wasm`, `basis_transcoder` |
| WGSL Naga | **`32/32 valid (naga)`** |
| Protocollo SSOT | **PASS** (`MAX_COMMAND_TYPE=149, top=148, exports=102`) |

---

## Verifica GPU Live su Chrome Apple Metal-3 (`chrome-devtools-gpu`)

Adapter su tutti e 6 gli URL: `apple / metal-3 / 0x0000, subgroups 32-32`.  
Errori WebGPU / `LeakDetector`: **`0`**.  
`window.__viteWsCloses`: **`[]`** su tutti i 6 URL.  
Unico errore console: `404` standard per `favicon.ico` (`GET /wasm-audio/hyperion_audio.wasm` -> `200`).

| URL | Mode effettivo | `wasmFeatures.physicsBackend` | Pass | Skip | Pending | Fail | Audio Tab | Note |
|---|---|---|---:|---:|---:|---:|---|---|
| `?mode=B&bench` | `B` | `none` | `110` | `2` | `4` | **`0`** | **`9/9 passed`** | `cooldown=true`, `fxCount=4/4, reduction=-14.34dB, worklet=wasm` |
| `?mode=C&bench` | `C` | `none` | `111` | `1` | `4` | **`0`** | **`9/9 passed`** | 2D Twins `7/7`, `cooldown=true`, `worklet=wasm` |
| `?mode=A&bench` | `A` (`hasRenderer=false`) | `none` | `110` | `2` | `4` | **`0`** | **`9/9 passed`** | `cooldown=true`, `fxCount=4/4, reduction=-14.34dB, worklet=wasm` |
| `?mode=auto&bench` | `A` | `none` | `110` | `2` | `4` | **`0`** | **`9/9 passed`** | `timedOut=false` |
| `?physics&mode=B&bench` | `B` | `2d` | `110` | `2` | `4` | **`0`** | **`9/9 passed`** | `cooldown=true`, `fxCount=4/4, reduction=-14.34dB, worklet=wasm` |
| `?physics&mode=A&bench` | `A` | `2d` | `110` | `2` | `4` | **`0`** | **`9/9 passed`** | `timedOut=false` |

> **Nota sulla copertura:** su `?physics&mode=B&bench` e `?physics&mode=A&bench` la query `&bench` carica il binario `physics-2d` ma omette l'11° tab `Physics` (comportamento atteso dell'harness, documentato in `.claude/skills/gpu-check/SKILL.md` §4). Il tab `Physics` non è stato rieseguito senza `&bench` in questa sessione perché `C8` non modifica la fisica.

---

## Verifica Live su Safari / WebKit `27.3` (`safaridriver`)

Sessione W3C WebDriver su `http://localhost:5173/?mode=B&bench` (`Version/27.3 Safari/605.1.15`).

- **Pre-gesto (prima di qualsiasi click):**
  - `engine.audio.init()` -> `initState: "suspended"`
  - `engine.audio.suspend()` (in gara con timeout `2000 ms`) -> **`"resolved"`** (non bloccante)
  - `loadStream('sfx/click.wav', { bus: 'music' })` + `play()` pre-gesto -> `streamHandle: true`, `streamPid: 0`, `streamErr: null`
  - `workletSupported: true`, `errors: []`, `rejections: []`
- **Post-gesto (WebDriver Element Click reale sul tab `.tab` `Audio`):**
  - `audioState: "running"`, `summary: "9/9 passed"`, `failed: []`, `pending: []`, `errors: []`, `rejections: []`
  - Dettaglio righe `C8:`:
    - `C8: Streaming audio (HTMLAudioElement + MediaElementAudioSourceNode)` -> `isStream=true, pausedOk=true, pos=0.000s, replayNoErr=true`
    - `C8: AudioMixer hierarchy (Master/Music/SFX/UI, custom bus, solo/mute, fade)` -> `builtIns=true, eff=0.25, soloMute=true/true, fade=0.25`
    - `C8: Transport (pause/resume/seek/loop/onEnded), crossfade & polyphony/cooldown` -> `seek=0.20, xfadeStop=true, evicted=true, cooldown=true`
    - `C8: DSP chain (BiquadFilter, Convolver IR, DynamicsCompressor) & AudioWorklet` -> **`fxCount=4/4, reduction=-14.34dB, worklet=wasm`**
    - `C8: Spatial 2.0 (initial position, HRTF PannerNode, Doppler, orientation & attachToEntity)` -> `hrtfPlaying=true, stopOnEntityDestroy=true`
    - `Suspend/resume` -> `suspend→resume cycle ok`

### Bug reale trovato e corretto durante la verifica live
- **Check 3 `cooldown=false` (`8e69c90`):** in `ts/src/demo/c8-checks.ts`, `PlaybackEngine.playBuffered()` aggiorna sempre `lastTriggerTime` su ogni `play()`; impostando `{ cooldown: 5 }` subito dopo le 3 voci del sub-check polyphony senza chiamare `audio.clearSoundPolicy(handle)` prima, anche `c1` veniva rifiutato. Corretto con `TDD` (RED→GREEN in `ts/src/demo/audio.test.ts` + `clearSoundPolicy(handle)` in `c8-checks.ts`).
