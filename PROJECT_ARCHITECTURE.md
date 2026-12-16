# Architettura Tecnica: Hyperion Engine

Panoramica architetturale ad alto livello di **Hyperion Engine** — game engine 2D web-native in **Rust/WASM** e **TypeScript/WebGPU**.

---

## Governance & Fonti di Verità

| Ambito | Fonte autoritativa | Note |
|---|---|---|
| Requisiti & design di riferimento | [`hyperion-masterplan.md`](hyperion-masterplan.md) | Conformità completa su `auto` (deviazione temporanea `P8a` risolta con `P8b`) |
| Protocollo binario, costanti GPU & lista export C-ABI | [`protocol/protocol.json`](protocol/protocol.json) + `scripts/gen-protocol.mjs` | Genera `protocol_gen.rs`, `protocol.generated.ts`, `physics-exports.ts` e i blocchi `@protocol-begin/end` WGSL |
| Mappa dei moduli, gotcha e comandi operativi | [`CLAUDE.md`](CLAUDE.md) | Baseline operativa aggiornata ad ogni milestone |
| Gate automatico di validazione | [`scripts/preflight.sh`](scripts/preflight.sh) | Unica definizione di "validato" (Rust 4 feature-set, Clippy `-D warnings`, WASM, `tsc`, Vitest, Naga WGSL, drift protocollo, `test:pack-smoke`) |
| Disegno architetturale stabile (questo documento) | `PROJECT_ARCHITECTURE.md` | Mantenuto privo di contatori volatili (numero di test, dimensioni in byte, file tree duplicati) per azzerare il drift |

---

## 1. Panoramica & Modello di Esecuzione (Modi A / B / C)

Hyperion separa nettamente mutazioni API, simulazione deterministica ECS/fisica e rendering GPU attraverso tre configurazioni adattive selezionate da `capabilities.ts` (con override manuale in `HyperionConfig.preferredMode`):

- **Mode A (`FullIsolation`, default su `auto` dopo `P8b`):** sia l'Engine Worker sia il Render Worker (`render-worker.ts`) girano off-main-thread tramite `OffscreenCanvas`, `SharedRenderState` SAB e `MessageChannel` diretto (`renderPort`) + `RenderWorker` Command Channel (piena parità di feature: texture, particelle, post-FX, profiler GPU, `DebugProbe`). L'avvio segue il protocollo P16 in due fasi (`prepare` dispositivo WebGPU + `init` WASM prima di chiamare `transferControlToOffscreen()`), con fallback pulito A → B → C solo prima del trasferimento canvas e propagazione di `device.lost` verso `onDeviceLost`.
- **Mode B (`PartialIsolation`, fallback senza WebGPU-in-Worker / `OffscreenCanvas`):** ECS & fisica girano in un **Engine Worker** dedicato (`engine-worker.ts`); il thread principale riceve i delta SoA nel proprio `RenderStateShadow` e guida il `Renderer` WebGPU, preservando il controllo sincrono sul canvas.
- **Mode C (`SingleThread`, fallback senza `SharedArrayBuffer`):** WASM, simulazione e WebGPU girano nel thread principale attraverso il medesimo ring buffer e `RenderStateShadow`, mantenendo identica la semantica dei tick e dello `ScatterPass`.

Le mutazioni lato utente non attraversano mai la barriera JS ↔ WASM per singola chiamata: `BackpressuredProducer` e `RingBufferProducer` serializzano pacchetti compatti in un ring buffer lock-free SPSC su `SharedArrayBuffer` (header a 32 byte con `write_head`, `read_head`, `capacity`, heartbeat worker W1/W2, `supervisor_flags` e `overflow_counter` atomico), gestendo contropressione (`retry-queue` / `drop` senza perdita di `Spawn`/`Despawn`) e quarantena di riutilizzo degli ID (`EntityIdAllocator` + `TickSequencer`).

---

## 2. Core Rust & ABI WASM (`crates/hyperion-core`)

Il runtime simulativo è compilato con toolchain Rust verso `wasm32-unknown-unknown` in due profili (`core` e `physics` con `--features physics-2d`), esportati con **ABI `extern "C"` pura zero-import** (`WebAssembly.Module.imports(mod).length === 0`) e caricati tramite un loader ESM custom in `ts/src/wasm-loader.ts` (senza `wasm-bindgen` né `wasm-pack`):

- **`HyperionStore` (`store.rs`):** storage SoA denso unificato GPU-native con rimozione O(1) tramite `swap_remove`, mappa `EntityMap` bidirezionale O(1) su ID esterni forniti da TypeScript, bitset `DirtyTracker` a tre canali (`transforms`, `bounds`, `meta`), albero gerarchico intrusivo (profondità arbitraria fino a 64 senza allocazioni per nodo), contatori O(1) (`transparent_count`, `parented_count`, `nonzero_velocity_count`) e indici compatti (`gpu_light_slots`, `gpu_occluder_slots`, `gpu_receiver_slots` + `lighting_index_generation`) per le pass di lighting.
- **Buffer lineare comandi e snapshot (`lib.rs`, `engine/`):** `engine_push_commands` usa `CMD_SCRATCH` pre-allocato e resize-on-demand gestito con coercizione `>>> 0` in `wasm-loader.ts`; i dev-tools (`feature = "dev-tools"`) serializzano snapshot binari HSNP v4 deterministici tramite `SNAPSHOT_BUF`, accompagnati da hash FNV-1a a 64 bit (`engine_state_hash`) e ispezione TLV.
- **Step fisso deterministico (`engine/mod.rs`, `systems.rs`):** accumulatore a passo fisso (`1/60 s`, spiral-of-death limitato), integrazione opzionale Rapier2D (`physics.rs`, `physics_commands.rs`) disaccoppiata tramite mappa bidirezionale handle/entità, eventi binari di collisione/forza di contatto, raycast/overlap AABB/cerchio filtrati e stato dei character controller ordinato per ID.

---

## 3. Trasporto Dati Zero-Churn (CPU ↔ Worker ↔ GPU)

Per sostenere grandi scene senza pressione GC né copie ridondanti frame-su-frame, il trasporto adotta una pipeline delta pooled unificata su tutti e tre i modi A, B e C:

- **`ArrayBufferPool` (`buffer-pool.ts`) & ring di riciclo:** il worker motore acquisisce buffer di dimensioni a potenza di due dal pool per estrarre le slice WASM (`worker-render-state.ts`). I destinatari (`worker-bridge.ts` in Mode B, `render-worker-runtime.ts` → `port1` → `ecsWorker` in Mode A) restituiscono immediatamente gli `ArrayBuffer` trasferiti tramite messaggi `{ type: 'recycle', buffers }`.
- **Classificazione frame (`full` / `scatter` / `unchanged`):** in base al baseline, a `dirtyCount`/`dirtyRatio` e a `scatterThreshold`, `captureRenderState` (o `createDirectBridge` in Mode C) trasferisce l'intera SoA solo alla baseline o sopra soglia; sotto soglia spedisce unicamente il buffer compatto di staging (`STAGING_STRIDE = 32` parole `u32` + `dirtyIndices`); sui frame statici non trasferisce nessun buffer GPU (`0 B`). Gli indici compatti di lighting e `entity_ids` vengono inviati esclusivamente al variare della rispettiva generazione.
- **`RenderStateShadow` (`render-state-shadow.ts`):** ombra CPU grow-only persistente sul thread destinatario. Mantiene intatte le viste dense per `SystemViews`, picking CPU (`hitTestRay` + `SpatialGrid`), audio listener, `ParticleSystem` e `ImmediateState` (che applica override non distruttivi tramite `patchAndCapture`/`restore` intorno a `renderer.render(..., forceFull)`). In caso di più delta accumulati prima del consumo GPU, promuove automaticamente l'upload a `'full'` per prevenire data race su `scatter.wgsl`.
- **Upload GPU selettivo (`renderer.ts`):** `resolveGpuUploadPlan` instrada `'scatter'` verso `ScatterPass` (con guardia `arrayLength(&tex_indices)` in `scatter.wgsl`), `'full'` verso `writeBuffer` denso e `'none'` verso uno skip totale degli upload SoA su GPU.

---

## 4. Pipeline WebGPU, Lighting & Gestione Risorse (`ts/src/render/`)

Il rendering è orchestrato da `RenderGraph` / `RenderGraphHost` / `GraphRequests` attraverso otto grafi ortogonali (`scene -> [lighting] -> [bloom] -> [outline] -> fxaa-tonemap -> [external]`):

- **Primitive e culling (`CullPass`, `ForwardPass`):** 6 tipi di primitive disegnabili (`quad`, `line`, `msdf-text`, `bezier`, `gradient`, `box-shadow`) organizzati in 24 bucket indiretti (12 opachi per-tipo + 12 trasparenti uber, più `Light2D` scartata nel compute culling con percorso atomico o a sottogruppi da 32 lane).
- **Trasparenza ordinata (`TransparentSortPass`):** gather + radix sort GPU a 7 passaggi LSB su `(world_z, external_id)` con modello CPU di riferimento (`transparent-sort-reference.ts`) e allocazione **lazy** dei buffer al primo frame con entità trasparenti (`transparent-order` parte da un placeholder di 4 B).
- **Lighting 2D (`LightGroupsPass`, `light-groups.ts`):** raggruppamento stile Unity in `O(L + O + R)` su `lightSlots`/`occluderSlots`/`receiverSlots` con fallback full-scan; flooding SDF firmato tramite 1+JFA (`SdfChainStage`, `OccluderSeedStage` con supporto `sdfOversize` simmetrico) e accumulazione add/sub/mix + ombre direzionali, puntuali, spot e cookie sprite (`LightAccumStage`).
- **Post-processing & Outlines (`BloomPass`, `OutlinePass`, `FinalCompositePass`):** bloom HDR dual-Kawase lineare su `scene-hdr`, outline jump-flooding a delta texel relativi (safe `f16` HiDPI) con `selection-mask` allocata lazy, composizione FXAA + tonemap (`none` / `pbr-neutral` / `aces`).
- **VRAM dinamica & telemetria (`normalizeMaxEntities`, `memoryStats`):** i buffer GPU delle entità scalano linearmente in base a `HyperionConfig.maxEntities` anziché restare ancorati al massimo globale; `engine.memoryStats` espone `wasmHeapBytes`, `gpuBufferBytes` e l'utilizzo di `EntityMap` e tier texture (`TextureManager` 2.0 multi-tier `BC7`/`ASTC`/`rgba8unorm`, KTX2 multi-mip diretto, mipmap GPU opt-in e caricamento lazy Basis transcoder).

---

## 5. Ecosistema & Packaging (`hyperion-engine`)

La libreria TypeScript (`ts/`) è esposta come pacchetto ESM con dichiarazioni TypeScript autonome e contratto `exports` stretto in `ts/package.json`:

- **`hyperion-engine` (`.`):** facciata `Hyperion`, handle entità (`EntityHandle`, `RawAPI`), tipi di estensione plugin/render (`RenderPass`, `FrameState`, `ResourcePool`), fisica, audio, lighting, picking, text layout, prefab, replay e debug (`ts/dist-lib/index.js` + `.d.ts` con `/// <reference types="@webgpu/types" />`).
- **`hyperion-engine/asset-pipeline` (`./asset-pipeline`):** plugin Vite `hyperionVite()` (COOP/COEP + `worker.format: 'es'` + esclusione pre-bundling ESM), `hyperionAssets()`, `scanTextures()`, `generateAssetCode()`, `parseKTX2Header()`.
- **`hyperion-engine/wasm` & `hyperion-engine/wasm-physics`:** asset WASM release relocabili emessi in `ts/dist-lib/wasm/{core,physics}.wasm`, referenziati tramite `new URL(..., import.meta.url)` in modo trasparente sia in Node ESM (`file://`) sia nei bundle consumer Vite/Rollup.
- **Pinning Node 24:** `.nvmrc` e `.node-version` nella root del repo, `ts/.nvmrc`, `engines.node: "^24"` in `ts/package.json` con `engine-strict=true` in `ts/.npmrc` e guardia iniziale in `scripts/preflight.sh`.

---

## 6. Principi Architetturali Stabili

1. **SSOT cross-layer prima delle convenzioni implicite:** ogni modifica a comandi, layout binari o export WASM parte da `protocol/protocol.json` e viene rigenerata e verificata con `gen-protocol.mjs`.
2. **Nessuna allocazione sul percorso critico:** loop ECS, ring buffer, trasporto Worker e pass RenderGraph riusano viste e buffer persistenti; `memory.buffer` viene sempre riletto con offset `>>> 0` dopo possibili `memory.grow`.
3. **Validazione prima dello swap GPU:** cambi di grafo, post-FX o hot-reload WGSL vengono validati in scope di errore prima di sostituire il grafo attivo, con rollback atomico in caso di errore.
4. **Contratti di fallback espliciti:** mai fallback silenziosi fra build WASM (`WasmBuildError` su feature mancante) né post-trasferimento `OffscreenCanvas` (`canvasTransferred: true`).

---

## 7. Confini Correnti

- Rendering incentrato sul dominio **2D / UI** (nessuna mesh 3D o camera prospettica nativa).
- Nessuno stack networking o rollback multiplayer integrato nel runtime core.
- Mode A (`FullIsolation`) è il default su `'auto'` quando `SharedArrayBuffer`, `OffscreenCanvas` e WebGPU nei Worker sono disponibili (`P8b`); `loadStandaloneTexture()` resta non supportata in Mode A perché `GPUDevice` risiede nel Render Worker.
- Su host Linux privi di `emcc`, il transcoder Basis (`ts/vendor/basis_transcoder.js`) resta un modulo Emscripten precompilato caricato lazy dietro `locateFile` (`import.meta.url`), con corsia veloce KTX2 precompressa attiva in produzione.
