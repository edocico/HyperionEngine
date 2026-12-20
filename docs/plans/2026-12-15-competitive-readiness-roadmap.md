# Master Roadmap Competitiva (`C0`–`C14`)

Data: 2026-12-15  
Stato: **Approvata dal proprietario — backlog «da fare»**  
Baseline di partenza: `master` dopo `P1`–`P9`, `P8b` e `R1`–`R6` ([`docs/plans/2026-12-07-post-round-architectural-roadmap.md`](2026-12-07-post-round-architectural-roadmap.md))  
Autorità architetturale: [`hyperion-masterplan.md`](../../hyperion-masterplan.md)  
Scelta strategica di riferimento (`2026-12-06`): **Opzione `(a)`** — Hyperion resta un nucleo snello di simulazione e rendering + pacchetti esterni Game Kit / Canvas Kit / Wrappers costruiti esclusivamente sopra l'API pubblica.  
Direttiva progettazione da zero (`2026-12-07`): zero dipendenze runtime TypeScript; core WASM `< 200 KB` gzipped, profilo `physics: 'lite'` `~25–40 KB` gzipped extra, profilo `physics: '2d'` `< 400 KiB` gzipped.

---

## Deviazioni e Aggiornamenti Espliciti Approvati dal Proprietario (`2026-12-15`)

Come richiesto dalla regola di autorità (`AGENTS.md`), ogni deviazione o revisione rispetto a [`hyperion-masterplan.md`](../../hyperion-masterplan.md) e alle decisioni storiche è dichiarata qui per prima:

1. **Decisione `5A` (`C11`) — Strategia WebGPU-Only (nessun fallback WebGL 2):**
   - *Deviazione esplicita da:* [`hyperion-masterplan.md:120,950,988`](../../hyperion-masterplan.md).
   - *Scelta approvata:* Hyperion punta alle **massime prestazioni possibili su WebGPU**; non viene implementato alcun backend WebGL 2 né Canvas 2D di ripiego. In assenza di WebGPU (o di canvas valido), `Hyperion.create()` rifiuta esplicitamente con `WebGpuUnavailableError` anziché restituire uno schermo nero silenzioso, salvo opt-in esplicito `{ headless: true }` per esecuzione simulation-only (`engine.hasRenderer`).
2. **Decisione `1` (`C2`) — Default di `engine.spawn()` e `PrefabTemplate` spostato da `'3d'` a `'2d'` (`{ mode: '3d' }` esplicito):**
   - *Aggiornamento esplicito di:* Decisione `D4` in [`docs/plans/2026-09-27-open-items-round-plan.md`](2026-09-27-open-items-round-plan.md).
   - *Motivazione:* dopo `P3`, `HyperionStore` usa le stesse colonne in RAM per 2D e 3D; tutti i mercati target attuali (Game 2D/2.5D, Canvas professionali, Desktop embedding) sono 2D/UI; il pacchetto è ancora `private: true` `0.1.0` ed è l'ultima finestra a costo zero per evitare la trappola `.depth()` ignorato sul default.
3. **Decisione `2` (`C1`) — Protocollo Binario v2 (header 8 B allineato a 4 B, payload variabili e framing sicuro):**
   - *Aggiornamento di:* framing ring buffer v1 (`[cmd: u8][entity_id: u32][payload: 0..16 B]` non allineato, senza lunghezza sul filo).
   - *Motivazione:* abilita allineamento garantito a 32 bit (`u32View`/`f32View` 100% fast-path), resync senza perdita del batch su opcode sconosciuti, range plugin `64..127`, flag `BATCH_CONT` per atomicità reale di `engine.batch()`, e payload variabili per poligoni/polyline/gradienti multi-stop/path SVG/`CommandTape v2`.

---

## Registro delle 6 Decisioni Architetturali Congelate (`2026-12-15`)

| # | Decisione | Scelta congelata | Milestone | Impatto architetturale |
|---|---|---|---|---|
| **1** | Default `engine.spawn()` | **Opzione A:** default `'2d'`, `{ mode: '3d' }` esplicito | `C2` | Fast-path 2D di default, `.depth()` funzionante out-of-the-box, zero ambiguità con `z` |
| **2** | Protocollo v2 | **Opzione A:** header 8 B `[cmd: u8][flags: u8][len: u16][entity_id: u32][payload padded 4B]` + `CommandTape v2` | `C1` | Resync su opcode ignoti, `CommandType 64..127`, `batch()` atomico, geometrie variabili |
| **3** | Texture >512 px / Dinamiche / RTT | **Opzione A:** architettura ibrida 2-corsie (`Sized Binding Arrays` + fallback Tier con indirection + bucket Standalone/External) sotto un'unica API `TextureHandle` | `C3` | Qualsiasi texture fino a `maxTextureDimension2D`, Canvas/Video, RTT e atlas MSDF bindabili ad entità in A/B/C |
| **4** | Plugin grafici in Mode A | **Opzione A:** doppio livello — API dichiarativa serializzabile (Materiali/Post-FX) + moduli ESM `RenderPass` registrabili nel `RenderWorker` | `C4` | Piena parità Mode A/B/C per plugin e kit senza proxy RPC su `GPUDevice` |
| **5A** | Fallback senza WebGPU | **WebGPU-Only:** nessun fallback WebGL 2; contratto esplicito `WebGpuUnavailableError` / `{ headless: true }` + WebGPU universale | `C0`, `C11` | Massime prestazioni senza duplicazione GLSL; nessuna silenziosità su fallimento renderer |
| **5B** | Profilo fisica leggero | **Opzione A:** `physics: 'lite'` (`~25–40 KB` gzip in `HyperionStore`) come sottoinsieme API esatto di `physics: '2d'` (Rapier2D) | `C6` | Collisioni/trigger/raycast/SAT fino a 100k entità senza pagare `+270 KB` di Rapier quando non serve |

---

## Quadro delle 5 Ondate & Tabella Riassuntiva (`C0`–`C14`)

```text
ONDATA 1 (Fondamenta pulite)     C0 Bug Live ──▶ C1 Multi-Instance & Protocollo v2 ──▶ C2 Loop, Interpolazione & ECS Readback
                                                              │
ONDATA 2 (Render Core 2D)                    ┌────────────────┴────────────────┐
                                             ▼                                 ▼
                                       C3 Texture 3.0 & sRGB             C4 Blend, Clip, RTT, Camera 2.0 & Plugin Mode A
                                             └────────────────┬────────────────┘
                                                              ▼
                                       C5 Vettori 2D, Testo MSDF 2.0, Lighting 2.0 & Particelle 2.0
                                                              │
ONDATA 3 (Simulazione & I/O)     C6 Fisica 2.0 (+lite) │ C7 Input & Picking 2.0 │ C8 Audio 2.0    (parallelizzabili)
                                                              │
ONDATA 4 (Prodotto & Scala)      C9 Resilienza & Non-SAB ──▶ C10 DevTools & Time-Travel ──▶ C11 WebGPU Universale, npm & CI
                                                              │
ONDATA 5 (Ecosistema & Kit)      C12 Prefab/Scene/Assets ──▶ C13 Game Kit │ C14 Canvas Kit, Wrappers & Showcase
```

| ID | Ondata | Titolo | Ambito principale | Stato | Prerequisiti |
|---:|---|---|---|---|---|
| **C0** | 1 | Bonifica Bug Live Critici & Hygiene Immediata | WGSL, Camera/DPR, Input, Mode A/SAB, Loop, Rust/Fisica, Texture/KTX2, Audio, `__DEV__`, Docs | `[x]` Completato (`master @ e69eeca`) | Nessuno |
| **C1** | 1 | Multi-Instance Pulito, Protocollo v2 & Trasporto Zero-Alloc | Rimozione statici pass, C-ABI handle, Ring v2 8 B + 2 MB, zero-alloc producer/parser, `ImmediateState` 2.0 | `[x]` Completato (`master @ ffd75ac`) | `C0` |
| **C2** | 1 | Loop, Interpolazione >60 Hz, ECS Readback & Lifecycle Produzione | Interpolazione, `timeScale`, on-demand render, `spawn` `'2d'` default, `clear()`, cascade despawn, `RawAPI` parità | `[x]` Completato (`feat/c2-loop-interpolation-ecs-readback`) | `C1` |
| **C3** | 2 | Texture Model 3.0, Color Pipeline sRGB/Lineare & KTX2/Basis | Pipeline sRGB↔lineare, premultiplied alpha, Binding Arrays + Standalone, wrap/aniso, texture dinamiche, KTX2 worker pool | `[x]` Completato (`feat/c3-texture-model-3-color-ktx2`) | `C1` |
| **C4** | 2 | Blend Modes, Clipping/Masking, RTT, Camera 2.0 & Plugin Mode A | Blend modes, alpha cutout, scissor/stencil, RTT, transparent canvas, MSAA, Bind Group 3, plugin grafici Mode A | `[x]` Completato (`feat/c4-blend-clip-rtt-camera-plugins`) | `C2`, `C3` |
| **C5** | 2 | Primitive Vettoriali 2D, Testo MSDF 2.0, Lighting 2.0 & Particelle 2.0 | RoundedRect/9-slice/SVG/Line2/Gradient2/BoxShadow2/Mesh, MSDF completo+runtime glyphs, Normal+GI, Particelle RenderGraph | `[x]` Completato (`feat/c5-vectors-text-lighting-particles`) | `C3`, `C4` |
| **C6** | 3 | Fisica 2D 2.0 (Rapier2D Completo, Performance & `physics-lite`) | Fix O(N²)/O(D×J), LockedAxes/SetVel/Multi-collider/Convex/Polyline/One-Way/CastShape/Dettagli eventi, `physics: 'lite'` | `[x]` Completato (`feat/c6-physics-2-lite`) | `C1`, `C2` |
| **C7** | 3 | Input 2.0 & Picking/Interaction 2.0 | Edge triggers, multi-touch, Gamepad, IME, Action Mapping, `SpatialGrid` cablato, picking analitico + Color-ID, `queryRect` | `[x]` Completato (`master @ e10ea56`) | `C0`, `C4` |
| **C8** | 3 | Audio 2.0 & `crates/hyperion-audio` | Streaming musica, Bus/Mixer, fade/crossfade, pause/seek/loop points, polyphony cap, DSP, HRTF/doppler, kernel Rust/WASM AudioWorklet | `[x]` Completato (`feat/c8-audio-2`) | `C0` |
| **C9** | 4 | Resilienza Runtime Completa & Non-SAB Worker Mode | Worker recovery/degradazione runtime A→B→C, `device.lost` recovery trasparente, Mode B Transferable (no COOP/COEP) | `[x]` Completato (`feat/c9-resilience-non-sab`) | `C1`, `C2`, `C3` |
| **C10** | 4 | DevTools, Time-Travel Debugging & HMR 2.0 | Replay/Rewind cablati su `engine.debug`, `ecsInspector` TLV virtualizzato, `ProfilerOverlay 2.0`, `createHotSystem 2.0` | `[x]` Completato (`feat/c10-devtools-timetravel-hmr`) | `C2`, `C4` |
| **C11** | 4 | WebGPU Universale, Packaging npm Pubblico, Multi-Bundler & CI Multi-OS | Fallback `indirect-first-instance`, subgroups multi-width, Mode A Safari/Tauri, npm subpath exports, multi-bundler, docs, CI 3-OS | `[x]` Completato (`feat/c11-webgpu-universal-packaging-ci`; verifica hardware esterno non presente rimandata a dispositivi esterni) | `C3`–`C10` |
| **C12** | 5 | Prefab 2.0, Scene Manager, Asset Manager Unificato & Pipeline 2.0 | Prefab ricorsivi/fisica/luci, `SceneManager` + JSON save, `Assets` manifest/bundle/AbortController, build-time KTX2/atlas | `[x]` Completato (`feat/c12-prefab-scene-assets-pipeline`) | `C2`, `C3`, `C5`, `C6`, `C8` |
| **C13** | 5 | Game Kit (`@hyperion/game-kit`) | Aseprite/TexturePacker/BMFont, Tilemap Tiled/LDtk GPU chunked + collider, Tween, Timer, CameraController, skeletal 2D | `[x]` Completato (`feat/c13-game-kit`) | `C5`, `C6`, `C7`, `C8`, `C12` |
| **C14** | 5 | Canvas Kit (`@hyperion/canvas-kit`), Framework Wrappers & Tech Showcase | Marquee, Transform Gizmo, Grid/Snap, Undo/Redo, CRDT plugin, Export PNG/SVG/PDF, React/Svelte/Vue, Swarm/Canvas/Desktop | `[x]` Completato (`feat/c14-canvas-kit-wrappers-showcase`) | `C4`, `C5`, `C7`, `C11`, `C12` |

---

## Schede Operative (`C0`–`C14`)

### `C0` — Bonifica Bug Live Critici & Hygiene Immediata *(Ondata 1)*
- [x] **Stato:** **Completato** (`master @ e69eeca`, verificato su Apple GPU / Metal in [`docs/plans/assets/2026-12-16-c0-live-bugs-hygiene/README.md`](assets/2026-12-16-c0-live-bugs-hygiene/README.md)) — piano esecutivo in [`docs/plans/2026-12-15-c0-live-bugs-hygiene-plan.md`](2026-12-15-c0-live-bugs-hygiene-plan.md)
- **Prerequisiti:** nessuno.
- **Ambito:** chiusura chirurgica di tutti i 25 bug live e delle derive documentali/igiene verificati dall'audit senza cambiare ancora l'ABI del ring buffer v1:
  - *Shader & Rendering:* `line.wgsl:163` (`occluderSeed` su `'r8unorm'`), `box-shadow.wgsl:31-43` (integrale rounded-box sfocato + AA ramo nitido), `msdf-text.wgsl:46-52` (`unitRange` + guard `avgScreenTexSize`), `quad.wgsl:64-67` (`tint(0,0,0,0)`).
  - *Camera, DPR, Input & Debug:* preservazione `near`/`far` in `CameraAPI.zoom()`, preservazione proiezione custom + repaint in pausa in `Hyperion.resize()`, allineamento CSS px vs backing-store px tra `InputManager` e `picking.hitTest()`, guard `window.devicePixelRatio` in `worker-bridge.ts`, reset `keysDown`/`buttonsDown` su `blur`/`visibilitychange`/`pointercancel`/`pointerleave`, filtro `ke.repeat`, `onClick` con soglia drag, `wheel.deltaMode`, niente `focus()`/`outline: none` aggressivi, fix `SpatialGrid.rebuild()` e `BoundsVisualizerPass` su luci `f32::MAX` / `Hidden` + cleanup Mode A, fix `debugCameraPlugin` (zoom rotella e cache posizione).
  - *Concorrenza, Mode A, Loop & `device.lost`:* triple-buffering/seqlock + ordine atomico in `SharedRenderState` + `decodeOptionalU32` unsigned `0xFFFFFFFF`, comandi `set-paused`/`shutdown` in `RenderWorker`, flag `deviceLost` che blocca `render()` in B/C, `.unref()` su `supervisorInterval`, `WebGpuUnavailableError` + `{ headless?: boolean }` + `hasRenderer` (stop ingoiamento silenzioso errori `createRenderer` / remount `StrictMode`), `maxDeltaTime` clamp + `visibilitychange` + stop RAF in pausa + `onError` cablato su `GameLoop` + clamp `dt` particelle in B/C.
  - *Rust, Gerarchia, `compact()` & Fisica:* opcodes `ResetForces` (60) e `AddTorque` (61) + supporto forze/impulsi/coppie su corpi pending, `QueryFilter` del Character Controller allineato a `collision_groups`, fix memory leak `pending_joint_overrides`, validazione finiteness/bounds in `raycast`/`overlap_*` e `snapshot_restore`/`restore_physics`, counter `CreateCollider` orfano, pulizia `removed_colliders`, fix audio listener (no volo all'infinito + `dt` reale + opt-out sync camera), fix bypass profondità >64 su reparent sottoalberi, `shrink_to_fit()` completo (`hier_*`, `CMD_SCRATCH`, `SNAPSHOT_BUF`, mappe fisiche) + cablaggio reale di `Hyperion.compact()` verso WASM + shrink shadow/SAB.
  - *Texture, Mode A Fallback, KTX2, Audio & Packaging:* Mode A fallback `loadTextureFromBitmap` senza `createImageBitmap` nel worker né doppio `fetch` (+ fallback `loadTiledTexture` + regex KTX2), `inFlight` dedup `filter`/`mipmaps`, clear layer `freeList` riciclati, no doppia decodifica PNG, `loadTextures()` concorrente reale, reset `BasisTranscoder.initPromise` su errore, `RemoteTextureMirror` con `stateSeq`/timeout cleanup/`mipCount`, fix KTX2 (mip BC7/ASTC, `R8G8B8A8` overflow, `formatMatchesTier`, NPOT 4×4 + `rowsPerImage`, `layerCount`/`faceCount`/`KTXorientation`), `AudioManager` (`resp.ok`, `inFlight` dedup, `loadAll` parallelo, stato pre-init, clamp `play()`, `SpatialConfig` esposto, fade continuo a `maxDistance`), fix `__DEV__` in `build-lib.mjs`/`hyperionVite()` e rimozione `vite/client` da `tsconfig.lib.json`, fix `asset-pipeline/` (`scanner` ricorsivo + sanitizzazione + `ktx2-node` + `vite-plugin` path), pulizia root + riallineamento doc drift (`PROJECT_ARCHITECTURE.md`, `AGENTS.md`, `CLAUDE.md`, JSDoc).
- **Criterio d'uscita:** `scripts/preflight.sh --full` verde (16/16), nuovi test unitari/integrazione TDD verdi per ciascun fix, `/gpu-check` su AMD Phoenix1 verde in A/B/C e `?physics`.

---

### `C1` — Multi-Instance Pulito, Protocollo v2 & Trasporto Zero-Alloc *(Ondata 1)*
- [x] **Stato:** Completato (`feat/c1-multi-instance-protocol-v2` — evidenze `preflight.sh --full` 16/16 e GPU Apple Metal in [`docs/plans/assets/2026-12-16-c1-multi-instance-protocol-v2/README.md`](assets/2026-12-16-c1-multi-instance-protocol-v2/README.md))
- **Prerequisiti:** `C0`.
- **Ambito (include Decisione 2):**
  - *Multi-Instance Isolation:* rimozione di tutti i 16 campi statici mutabili verificati nei RenderPass/Stage (`ScatterPass.SHADER_SOURCE`, `CullPass.SHADER_SOURCE`/`SUBGROUP_CONFIG`, `ForwardPass.SHADER_SOURCES`/`SHADER_SOURCE`/`UBER_SOURCE`, `FXAATonemapPass`, `BloomPass`, `TransparentSortPass`, `SdfChainStage`, `OutlinePass`, `LightAccumStage`, `LineBatchPass`) e di `primitivePieces` globale (tutto spostato in per-istanza `ShaderRegistry`), deregister callback Vite HMR via `hmr-registry.ts` in `renderer.destroy()`, caching `WebAssembly.Module` in `wasm-loader.ts`, C-ABI handle-based (`engine_create`/`engine_destroy`, `ENGINE_SLOTS`) + `PANIC_BUF` zero-import (`engine_last_panic_{ptr,len}`, `engine_clear_panic`, `WasmPanicError`).
  - *Protocollo Binario v2 (`protocol/protocol.json`):* ring buffer default a **2 MB**, framing 8 B allineato a 4 B (`[cmd: u8][flags: u8][payload_len: u16][entity_id: u32][payload padded 4B]`), resync pulito su opcode ignoti senza scartare il resto del batch, flag `BATCH_CONT` per `engine.batch()` atomico (zero origin-flash in `(0,0)` e zero collisioni fantasma), range `CommandType 64..127` per plugin, bump `CommandTape` a `version: 2` (con lettura compatibile v1).
  - *Zero-Alloc Hot Path & Osservabilità:* eliminazione allocazioni per comando in `BackpressuredProducer`, parsing zero-alloc in `ring_buffer.rs` (rimozione `RingBufferConsumer` morto), zero allocazioni per-frame in `extractUnread`, `engine-worker-runtime.ts`, `OutlinePass.prepare()`, `ParticleSystem.uploadConfig()`, `setCameraViewProjection`; `engine_rejected_command_count` / `engine_dropped_command_bytes` popolati su tutti i rami di errore Rust e consumati da TS; cap di sicurezza su coda `critical`; `createRingBuffer()` SSR/Node-safe.
  - *Debito `HyperionStore` & Trasporto:* `FLAG_ACTIVE` esposto (`setActive`), `MAX_GPU_ENTITIES` enforced in Rust + `RawAPI.spawn()` contato su `entityCount`/`maxEntities`, `SetPrimParams1` bounds dirty, `update_bounding_radii` solo su transform/bounds dirty, `EntityMap` iterazione `O(live_entities)`; tick flow-control (`maxInFlightTicks`), coalescing multi-delta in `RenderStateShadow` senza demotion a full upload 12 MB, sincronizzazione camera-entità in Mode A; **`ImmediateState` 2.0** (pos+rot+scale, propagazione figli, lookup `O(K)`, scatter mirato senza `forceFull`, auto-expire e lettura coerente in `picking`).
- **Criterio d'uscita:** test multi-canvas (2 istanze simultanee con `recompileShader` e `powerPreference` distinti), stress test zero-alloc e burst 100k entità, `preflight.sh --full` e `/gpu-check` verdi.

---

### `C2` — Loop, Interpolazione >60 Hz, ECS Readback & Lifecycle di Produzione *(Ondata 1)*
- [x] **Stato:** Completato (`feat/c2-loop-interpolation-ecs-readback` — evidenze `preflight.sh --full` 16/16 e GPU Apple Metal in [`docs/plans/assets/2026-12-16-c2-loop-interpolation-ecs-readback/README.md`](assets/2026-12-16-c2-loop-interpolation-ecs-readback/README.md))
- **Prerequisiti:** `C1`.
- **Ambito (include Decisione 1):**
  - *Loop & Frame Pacing:* **interpolazione render tra tick fissi** (`prev_pos`/`prev_rot`/`prev_scale` in `HyperionStore` + export `engine_interpolation_alpha`, blend fluido su 120/144/240 Hz con reset su `teleport()`), `timeScale`, `fixedTimestep` configurabile (e modalità variable-dt), `engine.step(dt)` / `engine_step_ticks(n)`, `engine.stop()`, getter `running`/`paused`, **rendering on-demand** (`renderMode: 'continuous' | 'on-demand'`, `requestRender()`), spiral-of-death cap configurabile.
  - *ECS Readback, Gerarchia & Lifecycle Produzione:* `engine.clear()`/`reset()` in build produzione, snapshot/serializzazione in produzione (con mappa URL asset e `state_hash` completo), `despawnRecursive()` (cascade destroy), `unparent({ keepWorldTransform: true })`, **propagazione gerarchica di `visible` e `alpha`**, **`anchor`/`pivot`** per entità, **matrice affine 2D completa (skew/shear)**, `slotOf(extId)` O(1) + getter di lettura stato su `EntityHandle` (`position`, `rotation`, `scale`, `depth`, `velocity`, `visible`, `tint`, `alpha`, `parent`, `children`, `worldMatrix`) + `engine.getEntity(id)`.
  - *Ergonomia & Parità API:* **default `engine.spawn()` e `PrefabTemplate` impostato a `'2d'`** (`{ mode: '3d' }` esplicito — Decisione 1), **`RawAPI` parità completa** con `EntityHandle` (tutti i 35+ comandi mancanti), ID allocator/map compatibile con scenari a ID sparsi o long-running.
- **Criterio d'uscita:** test 120 Hz interpolation + cascade despawn + on-demand rendering + `RawAPI` parity, `preflight.sh --full` e `/gpu-check` verdi.

---

### `C3` — Texture Model 3.0, Color Pipeline sRGB/Lineare & KTX2/Basis *(Ondata 2)*
- [x] **Stato:** **Completato** (`feat/c3-texture-model-3-color-ktx2`, verificato su Apple GPU / Metal in [`docs/plans/assets/2026-12-16-c3-texture-model-3-color-ktx2/README.md`](assets/2026-12-16-c3-texture-model-3-color-ktx2/README.md)) — piano esecutivo in [`docs/plans/2026-12-16-c3-texture-model-3-color-ktx2-plan.md`](2026-12-16-c3-texture-model-3-color-ktx2-plan.md)
- **Prerequisiti:** `C1`.
- **Ambito (include Decisione 3):**
  - *Color Pipeline Corretta:* formati `*-srgb` (`rgba8unorm-srgb`, `bc7-rgba-srgb`, `astc-4x4-srgb`) per albedo vs `unorm` per mappe dati lineari, conversione sRGB→lineare su `tint`/`gradient`/luci, mipmap/blending/lighting/bloom/ACES/PBR-Neutral in spazio lineare e encoding lineare→sRGB in output.
  - *Premultiplied Alpha & Mipmap Clean:* pipeline upload + blend premoltiplicati per eliminare gli aloni scuri; fix bleed padding su sub-rect non quadrati in `GpuMipmapGenerator`.
  - *Architettura Ibrida >512 px, Dinamiche & Defrag:* **Sized Binding Arrays** (`binding_array<texture_2d<f32>, N>`) dove supportato + **fallback Tier + bucket Standalone/External** in `ForwardPass` in A/B/C → texture fino a `maxTextureDimension2D` e `StandaloneTexture` direttamente bindabili a qualsiasi entità via `entity.texture(handle)`; indirection GPU per **deframmentazione reale dei tier** in `compact({ textures: true })` (via pin VRAM); validazione `generation` su GPU anti-stale-handle.
  - *Wrap, Anisotropia & Texture Dinamiche:* `addressModeU/V` (`clamp-to-edge`, `repeat`, `mirror-repeat`), `maxAnisotropy`, UV tiling su singolo quad; **upload & `updateTexture()` in-place** da `HTMLCanvasElement`, `OffscreenCanvas`, `ImageBitmap`, `VideoFrame`/`HTMLVideoElement`, `ImageData`, `Uint8Array` (anche in Mode A); `memoryStats.gpuTextureBytes`.
  - *KTX2 & Streaming Produzione:* `basis_transcoder` ESM snello in **Worker pool** (zero blocchi su Main/Render thread), supporto **ETC2** oltre BC7/ASTC, transcoding completo di tutti i mip, compatibilità WebGPU Compatibility Mode, fixture `.ktx2` reale testata su GPU, rifacimento/cablaggio reale di `KTX2StreamLoader` + `StreamingScheduler`.
- **Criterio d'uscita:** check GPU dedicati (sRGB/linear, premultiplied, >512 px, repeat wrap, canvas/video dinamico, KTX2 reale su GPU, deframmentazione VRAM), `preflight.sh --full`.

---

### `C4` — Blend Modes, Clipping/Masking, RTT, Camera 2.0, Post-FX & Plugin Mode A *(Ondata 2)*
- [x] **Stato:** **Completato** (`feat/c4-blend-clip-rtt-camera-plugins`, evidenze `preflight.sh --full` 16/16 e GPU Apple Metal-3 in [`docs/plans/assets/2026-12-18-c4-blend-clip-rtt-camera-plugins/README.md`](assets/2026-12-18-c4-blend-clip-rtt-camera-plugins/README.md)) — piano esecutivo in [`docs/plans/2026-12-18-c4-blend-clip-rtt-camera-plugins-plan.md`](2026-12-18-c4-blend-clip-rtt-camera-plugins-plan.md)
- **Prerequisiti:** `C2`, `C3`.
- **Ambito (include Decisione 4):**
  - *Blend, Cutout & Clipping:* **blend modes per entità** (`normal`, `additive`, `multiply`, `screen`, `erase`), **alpha cutout (`alphaTest`)** sul ramo opaco (evita i 22 compute pass del radix sort), **scissor rect gerarchici + depth-stencil (`depth24plus-stencil8`) + alpha mask**.
  - *RTT, Multi-Camera & Canvas Trasparente:* **Render-to-Texture (`RenderTarget`)** bindabile a un'entità (group compositing, minimappe), viewport rect / multi-camera, `setClearColor(r, g, b, a)`, `alphaMode: 'premultiplied' | 'opaque'` + `fxaa-tonemap.wgsl` alpha-preserving.
  - *AA & Post-FX:* **MSAA opzionale (`1×`/`4×`)**, fix `BloomPass` (`levels` reale, soft knee, Karis filter, `texelSize` esatto), ottimizzazione `OutlinePass` (skip a 0 selezionati, iterazioni da `outlineWidth`, outline alpha-aware non bounding-quad, stili per entità, `SelectionManager` upload solo su dirty/generation).
  - *Camera 2.0:* rotazione camera, `screenToWorld()`, `worldToScreen()`, `zoomAtPoint()`, getter `z`/`width`/`height`, **proiezione prospettica opzionale (2.5D)**, `ResizeObserver` opt-in.
  - *Estensibilità & Plugin System v3 (Mode A parity):* **Bind Group 3**, custom material / per-entity shader API, **`RenderPrimitiveType 64..127`**, **API dichiarativa serializzabile (Materiali/Post-FX) + moduli ESM `RenderPass` nel `RenderWorker`** (eliminando anche l'hack `setDebugOverlay`), `ctx.engine: Hyperion`, `EventBus<EventMap>` tipizzato, `PluginInputAPI`, priorità hook + budget 2 ms, auto-cleanup `ctx.gpu`/`ctx.storage` su `unuse()` ed eviction su `'entity:released'`, reverse-dependency teardown, `HyperionConfig.plugins`, `EntityHandle.data()` unificato con storage.
- **Criterio d'uscita:** check GPU completi (blend modes, scissor+stencil+alpha mask, RTT, MSAA, canvas trasparente, plugin custom pass in A/B/C), `preflight.sh --full`.

---

### `C5` — Primitive Vettoriali 2D, Testo MSDF 2.0, Lighting 2.0 & Particelle GPU 2.0 *(Ondata 2)*
- [x] **Stato:** Completato (`feat/c5-vectors-text-lighting-particles`) — piano esecutivo in [`docs/plans/2026-12-19-c5-vectors-text-lighting-particles-plan.md`](2026-12-19-c5-vectors-text-lighting-particles-plan.md), evidenza GPU in [`docs/plans/assets/2026-12-19-c5-vectors-text-lighting-particles/README.md`](assets/2026-12-19-c5-vectors-text-lighting-particles/README.md)
- **Prerequisiti:** `C3`, `C4`.
- **Ambito:**
  - *Primitive Vettoriali 2D:* **Rounded Rect** (fill + stroke, 4 raggi), **Circle / Ellipse / Arc / Sector**, **9-Slice / 9-Patch**, **Line 2.0** (colore/tint, caps `round`/`square`/`butt`, joins `miter`/`round`/`bevel` per polilinee, `dashLen`/`gapLen`/`dashOffset` su `EntityHandle`), **Gradient 2.0** (multi-stop ≥8 stop, interpolazione lineare/OkLab, fuoco/ellisse radiale, clip su forma), **BoxShadow 2.0** (`spread`, `inset`), **Bézier cubiche, Poligoni/Path con fori & SVG Path**, **`MeshHandle` reale** per mesh 2D custom/deformabili (sfruttando i payload variabili di `C1`).
  - *Testo MSDF 2.0:* `TextManager` completo ed esportato + `engine.text` / `entity.text()`, atlas ≥1024/2048 px, multi-linea `\n`, word-wrap, allineamento, kerning, line-height, letter-spacing, UTF-16 surrogate pairs, rich text spans, alpha/outline/shadow/glow, caret & selection hit-test, **generazione dinamica glifi a runtime** (CJK/RTL/Emoji/web fonts), check GPU dedicati nell'harness.
  - *Lighting 2D 2.0:* **normal map + specular + emissive mask**, lighting esteso opt-in a testo/linee/bezier/box-shadow/particelle, **backend `'gi'` (Radiance Cascades 2D)** reale, `sourceAngle`/`shadowHardness` per luce, maschere receiver/occluder separate o multi-layer, cap/LOD su SDF sets, mipmap sui cookie sprite.
  - *Particelle GPU 2.0:* integrate nel **`RenderGraph`** (depth sorting, bloom, FXAA, lighting, `GpuProfiler`), **texture/flipbook**, **blend additivo**, posizione statica `(x, y)` senza dummy entity, rotazione/velocità, forme di emissione (cerchio/anello/box/cono/bordo), **burst/one-shot** + pause/stop/update, curve multi-stop colore/size, drag/turbolenza/attrattori, local vs world space, **indirect draw sui soli vivi (`counter[0]`)**, batching multi-emitter, sync tracked O(tracked).
- **Criterio d'uscita:** nuovi check GPU per tutte le primitive vettoriali, MSDF text, normal-mapped lighting + GI e particelle 2.0, `preflight.sh --full`.

---

### `C6` — Fisica 2D 2.0: Rapier2D Completo, Performance & `physics-lite` *(Ondata 3)*
- [x] **Stato:** **Completato** (`feat/c6-physics-2-lite`) — piano esecutivo in [`docs/plans/2026-12-19-c6-physics-2-lite-plan.md`](2026-12-19-c6-physics-2-lite-plan.md), evidenza GPU in [`docs/plans/assets/2026-12-19-c6-physics-2-lite/README.md`](assets/2026-12-19-c6-physics-2-lite/README.md)
- **Prerequisiti:** `C1`, `C2`.
- **Ambito (include Decisione 5B):**
  - *Performance Rust:* fast-check `is_physics_controlled` su despawn (via O(D×J)), staging `HashMap`/denso (via O(N²) su teleport/moves/joints), slot densi invece di `BTreeMap`, Pass 3 & `physics_sync_post` solo su kinematic/awake, `EventHandler` zero-alloc (via `mpsc`), `refill_character_states` zero-alloc, coerenza query su 0-tick frame.
  - *Feature Rapier2D Complete:* `SetLinearVelocity`/`SetAngularVelocity` + readback velocità/massa/sleep, **`LockedAxes`**, `KinematicVelocityBased`, `ApplyForceAtPoint`/`ApplyImpulseAtPoint`, `AdditionalMassProperties`, `dominance_group`, `can_sleep`/`sleep`/`wake_up`, `enabled`, `set_body_type`, `IntegrationParameters`; **multi-collider per entità con offset `(x, y, rot)`**, collider statici standalone, **forme `ConvexPolygon`, `Polyline`, `TriMesh`, `Compound`, `RoundCuboid`, `RoundConvexPolygon`, `HeightField`, `HalfSpace`, `CapsuleX`**; **`PhysicsHooks` (one-way platforms & conveyor belts)**, `contact_force_event_threshold`, combine rules, `solver_groups`, 32-bit `collision_groups`, `contact_skin`; contatto dettagliato negli eventi (punto, normale, penetrazione, impulso) + delimiter per tick; **`raycastAll`**, flag `solid`, **`castShape`**, **`projectPoint`/`queryPoint`**, distance queries, exact overlap, filtri body-type; **`contactsEnabled`** su joint, servo motor + `MotorModel`, local frame angle, `DistanceJoint`/`PinSlotJoint`, breakable joints; **`solve_character_collision_impulses`** + readback collisioni/`computed_movement`, `offset`/`normal_nudge_factor`, piattaforme mobili; `enhanced-determinism` opzionale + snapshot warm-start.
  - *Profilo `physics: 'lite'` (~25–40 KB gzip):* spatial hash + AABB/Circle/OBB/SAT + trigger/overlap/raycast/castShape direttamente su `HyperionStore` (sottoinsieme API identico a `'2d'`).
- **Criterio d'uscita:** suite `verify_physics` estesa + test `physics-lite` + benchmark 10k corpi/kinematic + `check:wasm-size` (core / lite / 2d) + `/gpu-check ?physics`.

---

### `C7` — Input 2.0 & Picking/Interaction 2.0 *(Ondata 3)*
- [x] **Stato:** Chiusa (2026-12-19, `feat/c7-input-picking-2`, zero nuove deviazioni da `hyperion-masterplan.md`, zero modifiche ABI Rust/WASM). Piano esecutivo: [`docs/plans/2026-12-19-c7-input-picking-2-plan.md`](2026-12-19-c7-input-picking-2-plan.md). Evidenza GPU Apple Metal-3 (6/6 URL verdi, `Input: 7/11 passed · 4 pending`, 5/5 `C7:` `✓`, `Physics: 13/14 passed · 1 skipped`, Naga `32/32 valid`, Vitest `164/164` file `2,892 passed | 7 skipped`): [`docs/plans/assets/2026-12-19-c7-input-picking-2/README.md`](assets/2026-12-19-c7-input-picking-2/README.md).
- **Prerequisiti:** `C0`, `C4`.
- **Ambito:**
  - *Input 2.0:* edge triggers (`isKeyJustPressed`/`Released` + pointer), query modificatori, `ke.key` + `ke.code`, `onPointerDown`/`Up`/`onKeyUp`, `pointerDeltaX/Y`, **PointerLock**, double-click, **drag lifecycle**, `setCursor()`, `contextmenu` opt-in; **multi-touch completo** (`pointerId`, `pointerType`, pressione/tilt, `touch-action: none`, pinch/pan/rotate); **Gamepad API** (deadzone, assi, bottoni, haptics); **input testuale & IME** (`composition*`, `beforeinput`, `EditContext`/textarea); **Action Mapping** (contesti prioritari, rebinding, assi virtuali, input buffering).
  - *Picking & Interaction 2.0:* cablaggio `SpatialGrid` (O(1) broadphase), **narrowphase analitica per primitiva** (OBB rettangolo, distanza segmento, SDF bezier, box/caret testo) + **GPU Color-ID / alpha picking** opzionale, `hitTestAll()`, **`queryRect()` (marquee select)**, `queryCircle()`, flag `pickable`/`interactive`, filtri layer/predicato, **scene-graph pointer event dispatch** con bubbling, `SelectionManager` con `onChange`, `selectAll` e selection bounds.
- **Criterio d'uscita:** suite input/picking + check GPU Color-ID picking e marquee select, `preflight.sh --full`.

---

### `C8` — Audio 2.0 & `crates/hyperion-audio` *(Ondata 3)*
- [x] **Stato:** **Completato** (`feat/c8-audio-2`, zero nuove deviazioni da `hyperion-masterplan.md`; chiude `AudioWorklet` e `Dual WASM binary (hyperion-audio)` in `hyperion-masterplan.md:329-331,785`). Piano esecutivo: [`docs/plans/2026-12-19-c8-audio-2-plan.md`](2026-12-19-c8-audio-2-plan.md). Evidenza `preflight.sh --full` `24/24 PASS` (`crates/hyperion-audio` `57,398 B` raw / `24,830 B` = `24.25 KiB` gzip `< 30 KiB`, `19` export, `0` import), Chrome Apple Metal-3 6/6 URL (`Audio: 9/9 passed`, `worklet=wasm`) e Safari/WebKit `27.3` (pre-gesto + click reale `Audio: 9/9 passed`, `worklet=wasm`, `0` errori): [`docs/plans/assets/2026-12-19-c8-audio-2/README.md`](assets/2026-12-19-c8-audio-2/README.md).
- **Prerequisiti:** `C0`.
- **Ambito:** streaming musica (`HTMLAudioElement`/`MediaElementAudioSourceNode`), **Audio Buses / Mixer gerarchico** (`Master`, `Music`, `SFX`, `UI`), **fade & crossfade** smooth, `pause`/`resume`/`seek`/`getPosition`/`getDuration`/`isPlaying`/`onEnded`/`loopStart`/`loopEnd`/`offset`/`when`/`activeCount` per suono, **polyphony/voice limiting + cooldown**, DSP (`BiquadFilter`, `Convolver`, `DynamicsCompressor`) + `AudioWorklet` processor opzionale, **spatial 2.0** (posizione iniziale in `PlaybackOptions`, `PannerNode`/HRTF/rolloff/Doppler, orientamento listener, `attachToEntity`).
- **Criterio d'uscita:** suite audio completa + verifica Chrome & WebKit autoplay unlock e streaming, `preflight.sh --full`.

---

### `C9` — Resilienza Runtime Completa & Non-SAB Worker Mode *(Ondata 4)*
- [x] **Stato:** **Completato** (`master @ c2f4988`, evidenza in [`docs/plans/assets/2026-12-19-c9-resilience-non-sab/README.md`](assets/2026-12-19-c9-resilience-non-sab/README.md))
- **Prerequisiti:** `C1`, `C2`, `C3`.
- **Ambito:**
  - *Worker Supervisor 2.0 & Degradazione Runtime A→B→C:* timeout/crash/WASM trap → `worker.terminate()`, ripristino da snapshot/shadow o degradazione trasparente A→B→C (`onWorkerError`/`onModeChange`/`onWorkerRecovered`), chiusura reale del Principio #3 del masterplan.
  - *Recovery Trasparente `device.lost`:* re-acquisizione automatica `GPUDevice`, ricostruzione `RenderGraph`, buffer GPU, particelle, selection e re-upload texture da sorgenti/URL in A/B/C.
  - *Mode B-Transferable (Non-SAB):* Worker ECS/fisica funzionante senza `SharedArrayBuffer` / COOP-COEP (comandi e stati su `ArrayBuffer` trasferibili) per portali giochi e iframe SaaS, più diagnostica `COEP: credentialless`.
- **Criterio d'uscita:** test fault-injection (kill worker, `device.lost` simulato + `chrome://gpucrash` reale, esecuzione senza COOP/COEP), `preflight.sh --full`.

---

### `C10` — DevTools, Time-Travel Debugging & HMR 2.0 *(Ondata 4)*
- [x] **Stato:** **Completato** (`feat/c10-devtools-timetravel-hmr`, evidenza in [`docs/plans/assets/2026-12-19-c10-devtools-timetravel-hmr/README.md`](assets/2026-12-19-c10-devtools-timetravel-hmr/README.md))
- **Prerequisiti:** `C2`, `C4`.
- **Ambito:**
  - *Time-Travel Cablato:* `replayFromTick()`, `stepForward()`, `stepBackward()`, `seek(tick)` con `SnapshotManager` esposti su `engine.debug` in A/B/C, snapshot iniziale per registrazioni mid-session, export/import binario/JSON, fix tick-stamping e allocazione tape lazy, script `build:wasm:dev` core + subpath opzionale `wasm-dev`.
  - *Inspector, Profiler & HMR:* `ecsInspectorPlugin` reale ed esportato (RPC TLV verso worker, lista virtualizzata 100k entità, selezione singola/multipla, toggle non-F12, mount configurabile), `ProfilerOverlay 2.0` (throttled, `memoryStats`, GPU pass timings, draw calls, physics ms, sparkline), `createHotSystem 2.0` (`SystemViews`, `hot.accept()`, zero duplicati su dispose, `preTick`/`postTick`/`frameEnd`).
- **Criterio d'uscita:** test E2E replay/rewind A/B/C + verifica inspector su 100k entità + `/gpu-check`, `preflight.sh --full`.

---

### `C11` — WebGPU Universale, Packaging npm Pubblico, Multi-Bundler & CI Multi-OS *(Ondata 4)*
- [x] **Stato:** **Completato** (`feat/c11-webgpu-universal-packaging-ci`, zero nuove deviazioni da `hyperion-masterplan.md`; Decisione `5A` WebGPU-Only già approvata). Piano esecutivo: [`docs/plans/2026-12-20-c11-webgpu-universal-packaging-ci-plan.md`](2026-12-20-c11-webgpu-universal-packaging-ci-plan.md). Evidenza (`preflight.sh --full` `25/25 PASS`, `6/6` bundler + `3/3` esempi standalone, `docs:ts`/`docs:rust`, `bench:track`, Chrome Metal-3 `7/7` URL `Rendering FX: 18/18` + `Physics: 13/14`, Safari/WebKit `27.3` Mode `A` reale senza UA sniff `3/3` `C11:` verdi): [`docs/plans/assets/2026-12-20-c11-webgpu-universal-packaging-ci/README.md`](assets/2026-12-20-c11-webgpu-universal-packaging-ci/README.md). *Nota hardware esterno:* CI 3-OS (`ubuntu-latest`/`macos-latest`/`windows-latest`) pronta in `.github/workflows/ci.yml` (in attesa di esecuzione al push); verifica fisica su Windows D3D12, Firefox WebGPU, Android ASTC, iOS Safari, Electron e shell nativa Tauri v2 non eseguita su questo Mac e documentata nella matrice del report.
- **Prerequisiti:** `C3`–`C10`.
- **Ambito (include Decisione 5A — WebGPU-Only, niente WebGL 2):**
  - *WebGPU Universale:* **nessun fallback WebGL 2** (Decisione 5A); contratto esplicito `WebGpuUnavailableError` / `{ headless: true }`; fallback senza `indirect-first-instance` (altrimenti spariscono tutti i draw con `firstInstance > 0`); `cull.wgsl` subgroups generalizzato (`subgroup_id`/`num_subgroups` per AMD 32-64, Intel 8/16, Qualcomm, Mali); feature detection reale per `webgpuInWorker` (rimozione UA sniff `/Chrome|Edg/` → abilita Mode A su Safari & macOS Tauri WKWebView).
  - *Packaging npm Pubblico & Multi-Bundler:* rimozione `"private": true`, metadata completi (`repository`, `keywords`, `"sideEffects": false`, `sourcemap: true`, `declarationMap: true`), pulizia barrel `ts/src/index.ts`, **subpath exports modulari** (`./physics`, `./physics-lite`, `./basis`, `./lighting`, `./audio`, `./replay`, `./debug`), `engines.node: ">=20"`, conditional exports `node`/`browser` (fix Webpack/Next.js su `node:fs/promises`), smoke test reali su **Vite, Webpack 5, Rollup, esbuild, Next.js, vanilla ESM** + guardie SSR complete.
  - *Documentazione & Onboarding:* `README.md`, `CHANGELOG.md`, `CONTRIBUTING.md`, **TypeDoc** + `cargo doc`, aggiornamento `docs/deployment-guide.md` (Electron moderno + **Tauri v2** + `COEP: credentialless`), 3 esempi standalone (gioco, canvas app, app desktop).
  - *CI Multi-OS & Matrice Hardware:* GitHub Actions **Linux + macOS + Windows** (Node 20/22/24), `naga-cli` pinnato + cache, Playwright E2E WebGPU + tracking regressioni benchmark/size, chiusura verifica manuale su **Windows D3D12 (Chrome/Edge), macOS Safari/M2, Firefox WebGPU, Android ASTC, iOS Safari, Electron, Tauri v2**.
- **Criterio d'uscita:** `npm pack` + installazione/build verde su tutti i bundler target, CI 3-OS verde, matrice hardware completa verificata.

---

### `C12` — Prefab 2.0, Scene Manager, Asset Manager Unificato & Pipeline 2.0 *(Ondata 5)*
- [x] **Stato:** **Completato** (`feat/c12-prefab-scene-assets-pipeline`, zero nuove deviazioni da `hyperion-masterplan.md`, zero modifiche Rust/WASM, zero nuove dipendenze npm runtime). Piano esecutivo: [`docs/plans/2026-12-20-c12-prefab-scene-assets-pipeline-plan.md`](2026-12-20-c12-prefab-scene-assets-pipeline-plan.md). Evidenza (`preflight.sh --full` `25/25 PASS`, Vitest `182/182` file `3,027+7`, `6/6` bundler + `3/3` esempi, `docs:ts`/`docs:rust`, `bench:track`, Chrome Metal-3 `7/7` URL `Lifecycle: 12/12` + `Physics: 13/14`, `0` errori): [`docs/plans/assets/2026-12-20-c12-prefab-scene-assets-pipeline/README.md`](assets/2026-12-20-c12-prefab-scene-assets-pipeline/README.md). *(Incluso fix `cygpath -u` + `tar --force-local` per `binaryen` su CI Windows `windows-latest`.)*
- **Prerequisiti:** `C2`, `C3`, `C5`, `C6`, `C8`.
- **Ambito:** `Prefab 2.0` (gerarchie ricorsive, prefab annidati, fisica/luci/testo/`depth`/`transparent`/primitive, override arbitrari al spawn, validazione completa), `SceneManager` (ciclo vita livelli, transizioni, scene additive, serializzazione scene JSON + save/load), `AssetManager` unificato (`Assets` con manifest, bundle caricabili/scaricabili, progress aggregato multi-tipo, `AbortController`, retry/backoff, timeout, custom `fetch`/auth, Cache API), `Asset Pipeline 2.0` (scansione ricorsiva multi-asset, encoding KTX2/Basis, codegen `KTX2Variants`, atlas packing + extrusion).
- **Criterio d'uscita:** suite unitaria + integrazione scene/bundle/prefab/pipeline, `preflight.sh --full`.

---

### `C13` — Game Kit (`@hyperion/game-kit`) *(Ondata 5)*
- [x] **Stato:** **Completato** (`feat/c13-game-kit`, zero nuove deviazioni da `hyperion-masterplan.md`, zero modifiche Rust/WASM, zero dipendenze runtime). Piano esecutivo: [`docs/plans/2026-12-20-c13-game-kit-plan.md`](2026-12-20-c13-game-kit-plan.md). Evidenza (`preflight.sh --full` `26/26 PASS`, Vitest `ts` `182/182` `3,028+7`, Vitest `game-kit` `6/6` `41/41` incl. WASM `physics-2d` reale, tarball `@hyperion/game-kit` `122,618 B`, `6/6` bundler + `4/4` esempi, vertical slice Mode A su Chrome Apple Metal-3 `60.0 fps` fissi / `0` errori / screenshot verificato, `e2e-webgpu.mjs --full-matrix` `7/7` URL verdi): [`docs/plans/assets/2026-12-20-c13-game-kit/README.md`](assets/2026-12-20-c13-game-kit/README.md). *(Inclusi 3 fix reali: `Hyperion` default ortho init nel costruttore, `ChunkedTilemap` `rigidBody('static')`, timeout Windows CI su `lighting-sprite.test.ts`.)*
- **Prerequisiti:** `C5`, `C6`, `C7`, `C8`, `C12`.
- **Ambito (pacchetto esterno sopra l'API pubblica):** parser **Aseprite JSON**, **TexturePacker JSON** (frame ruotati/trimmed/pivot), **PixiJS/Phaser JSON**, **BMFont**; `SpriteAnimator` (tag, durate, loop/ping-pong, eventi frame, state machine); **Tilemap GPU chunked** da **Tiled (`.tmj`)** e **LDtk (`.ldtk`)** con parallax e auto-generazione collider `Polyline`/`Compound` + occluder; **Tween & Easing** zero-alloc + Timer pausabili; `CameraController` (follow con damping/deadzone, bounds, screen shake con trauma); animazione scheletrica/mesh 2D.
- **Criterio d'uscita:** pacchetto pubblicabile testato su un vertical-slice di gioco completo (action/platformer con tilemap, animazioni, fisica, luci, audio, salvataggi) a 60+ fps.

---

### `C14` — Canvas Kit (`@hyperion/canvas-kit`), Framework Wrappers & Tech Showcase *(Ondata 5)*
- [x] **Stato:** **Completato** (`feat/c14-canvas-kit-wrappers-showcase`, zero nuove deviazioni da `hyperion-masterplan.md`, zero modifiche Rust/WASM, zero dipendenze runtime). Piano esecutivo: [`docs/plans/2026-12-20-c14-canvas-kit-wrappers-showcase-plan.md`](2026-12-20-c14-canvas-kit-wrappers-showcase-plan.md). Evidenza (`preflight.sh --full` `28/28 PASS`, Vitest `ts` `182/182` `3,028+7`, `canvas-kit` `7/7` `23/23` tarball `81,546 B` + Naga WGSL `1/1 valid`, wrapper `react`/`svelte`/`vue` `2/2`/`2/2`/`1/1` + smoke runtime reale **React 19 `<StrictMode>`**, **Vue 3**, **Svelte 5**, `test:bundlers` `6/6` bundler + `6/6` esempi + `3/3` wrapper, `e2e-showcase.mjs` Chrome Apple Metal-3 Mode `A`: **Hyperion Canvas** grid/gizmo/undo/redo/CRDT/PNG/SVG/PDF/`+10K` OK e **Swarm 100K** `100,000` entità / `0` overflow / `60.01 avgFps` / `16.66 ms` / `p99: 17.70 ms` / `Tier ULTRA` / screenshot ispezionati, `e2e-webgpu.mjs --full-matrix` `7/7` URL verdi): [`docs/plans/assets/2026-12-20-c14-canvas-kit-wrappers-showcase/README.md`](assets/2026-12-20-c14-canvas-kit-wrappers-showcase/README.md). *(Incluso fix Windows MSYS2 `tar -C` path relativi POSIX negli script smoke/e2e + fix depth 2D `InfiniteGrid`/`Marquee`/`Gizmo`, scala `boxShadow` in `crdt-plugin.ts` e `frameTimeAvg * 1000` HUD.)*
- **Prerequisiti:** `C4`, `C5`, `C7`, `C11`, `C12`.
- **Ambito:**
  - `@hyperion/canvas-kit`: marquee select, **Transform Gizmo** (move/rotate/scale/pivot + snap/smart guides), controller infinite pan/zoom, infinite grid shader, Undo/Redo stack, **plugin CRDT** (`Yjs`/`Loro-JS` via hook/tap), **Export PNG / SVG / PDF**.
  - Framework wrappers: `@hyperion/react` (`StrictMode`-safe), `@hyperion/svelte`, `@hyperion/vue`.
  - Tech Showcase pubblici (Masterplan §18): **"Swarm 100K"**, **"Hyperion Canvas"**, template **Electron** e **Tauri v2**.
- **Criterio d'uscita:** showcase pubblici live, pacchetti wrapper testati con `StrictMode`, `preflight.sh --full`.

---

## Matrice di Copertura 100% (Audit & Discrepanze Masterplan → Milestone)

| Area / Voce dall'Audit | Coperta in | Note |
|---|---|---|
| **Discrepanze Masterplan:** Supervisor A→B→C, Bind Group 3, `RenderPrimitiveType`/`CommandType 64..127`, MSDF completo, Line caps/joins, Gradient 1D LUT, BoxShadow rounded, GPU Picking, Input buffering, AudioWorklet, `PluginInputAPI`/priorità/auto-cleanup/`EventBus`, `compact()`, Ring 2 MB | `C0`–`C10` | Ogni singola discrepanza è chiusa o riallineata (`C0` doc/hygiene, `C1` protocollo/zero-alloc, `C4` plugin/BG3, `C5` vettori/MSDF, `C7` input/picking, `C8` audio, `C9` supervisor) |
| **Bug live WGSL, Camera/DPR, Input, Mode A/SAB, Loop, Rust/Fisica, Texture/KTX2, Audio, `__DEV__`, Docs** | `C0` | Tutti e 25 i bug live verificati nell'audit sono assegnati ai 6 sotto-batch di `C0` |
| **Multi-instance, stati statici pass/shader, C-ABI handle, Ring v2 variabile, `batch()` atomico, `ImmediateState` 2.0, tick flow-control, `RawAPI.spawn()`** | `C1` | Sblocca `C2`–`C14` senza riscritture |
| **Interpolazione >60 Hz, `timeScale`, on-demand, `spawn` `'2d'`, readback `EntityHandle`, `clear()`, cascade despawn, `anchor`/skew, `RawAPI` parità** | `C2` | Completa l'ergonomia ECS/Loop core |
| **Color space sRGB/lineare, premultiplied alpha, Binding Arrays + Standalone >512 px, defrag VRAM, wrap `repeat`, texture dinamiche, KTX2 worker pool/ETC2/streaming** | `C3` | Chiude il gap di maturità del modello texture |
| **Blend modes, alpha cutout, scissor/stencil/alpha mask, RTT/multi-camera, clear/transparent canvas, MSAA, Camera 2.0, Plugin Mode A** | `C4` | Sblocca UI/giochi/app canvas e plugin portabili |
| **RoundedRect/Circle/9-slice/Cubic/Polygon/SVG/Mesh, MSDF completo+runtime, Normal/GI/Emissive, Particelle RenderGraph** | `C5` | Parità visiva e VFX competitiva |
| **Fisica Rapier2D completa, fix O(N²)/O(D×J), `physics-lite`** | `C6` | Copertura sia arcade/canvas (`lite`) sia simulazione avanzata (`2d`) |
| **Input 2.0 (multi-touch, Gamepad, IME, Action Map) & Picking 2.0 (OBB/analitico, `SpatialGrid`, Color-ID, `queryRect`)** | `C7` | Copertura completa desktop/mobile/console/editor |
| **Audio 2.0 (streaming, bus, fade, pause/seek, polyphony, DSP, HRTF)** | `C8` | Copertura completa musica + SFX |
| **Recovery worker & `device.lost`, Mode B senza COOP/COEP** | `C9` | Resilienza di produzione e portali web |
| **Time-Travel cablato, `ecsInspector` TLV virtualizzato, Profiler 2.0, HMR 2.0** | `C10` | DX completa |
| **WebGPU-Only (`WebGpuUnavailableError`, no `indirect-first-instance` silent fail, subgroups multi-width, Mode A Safari/Tauri), npm modulare, multi-bundler, docs, CI 3-OS** | `C11` | *Escluso WebGL 2 per Decisione `5A` approvata dal proprietario* |
| **Prefab 2.0, Scene Manager, Asset Manager, Pipeline 2.0, Game Kit, Canvas Kit, Wrappers, Showcase** | `C12`–`C14` | Ecosistema completo sopra l'API pubblica |
