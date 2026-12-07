# Roadmap architetturale post-giro (`P1`–`P9`)

Data: 2026-12-07  
Stato: **Approvata dal proprietario — backlog «da fare»**  
Commit di riferimento su `master`: `90b76f9`  
Scelta strategica di riferimento: **(a)** nucleo snello di simulazione e rendering + futuro game kit esterno costruito sopra l'API pubblica di `HyperionEngine`.  
Autorità: `hyperion-masterplan.md` resta l'autorità architetturale; ogni eventuale deviazione introdotta dai lavori futuri va dichiarata esplicitamente per prima nel rapporto al proprietario (`AGENTS.md`).

> **Nota operativa:** questo documento registra l'intero perimetro «da fare» concordato nella revisione architetturale del `2026-12-07`. All'avvio di ciascuna voce `P1`..`P9` viene redatto un piano operativo dedicato (TDD, invarianti, checklist di verifica GPU dove applicabile) ed eseguito su feature branch dedicato prima di toccare codice di produzione.

---

## Principio guida: progettazione da zero (zero dipendenze non necessarie)

Direttiva esplicita del proprietario (`2026-12-07`): **se per realizzare un'evoluzione mancano librerie, crate o strumenti adeguati (o le alternative esistenti appesantiscono il runtime), li si progetta e costruisce internamente da zero.**

I punti della roadmap in cui una soluzione progettata da zero massimizza il controllo su determinismo, zero-GC e budget WASM (`< 200 KB` gzip core, `< 400 KiB` gzip `physics-2d`) sono:
- **`P5`:** manifesto dichiarativo unico + generatore di codice deterministico Rust / TypeScript / WGSL privo di dipendenze esterne, verificato in `preflight.sh`;
- **`P6`:** pool di `ArrayBuffer` riciclabili e buffer `SharedArrayBuffer` a slot fissi, più scratch lineare WASM per il percorso comandi in Mode C;
- **`P7`:** `freeList` + generazioni handle in `TextureManager`, generazione mipmap GPU su compute/blit, helper UV sub-rect/atlanti per texture non quadrate;
- **`P9`:** pipeline di packaging ESM/`.d.ts` e risoluzione binari WASM indipendente da path hardcoded a Vite.

---

## Quadro riassuntivo ed ordine di esecuzione (`Milestone 1–5`)

| Ordine | ID | Titolo | Ambito | Stato | Prerequisiti |
|---:|---|---|---|---|---|
| **1°** | **P2** | Completamento ordinato del giro aperto (`8b → 8c → 10 → 9`) | Fisica, Vite build, Lighting SDF, Mode A base, Docs | **in corso** (piano Step 8b su `master` @ `90b76f9`) | Nessuno |
| **2°** | **P1** | Quick win di correttezza, safety, hygiene workspace e rafforzamento preflight/CI | Rust FFI, WGSL, Texture/Particles, `Cargo.toml`, CI | **da fare** | Chiusura 8b (o coda del giro per i fix non sovrapposti) |
| **2°** | **P8a** | Promozione di Mode B a default su `auto` (Mode A opt-in temporaneo) | Threading / `capabilities.ts` | **da fare** | Con `P1` / dopo Step 10 |
| **3°** | **P7** | Modello Texture 2.0 & primitiva sprite completa (abilitante per Game Kit) | `Quad`, `TextureManager`, Sampler, `gradient()` | **da fare** | `P2` + `P1` |
| **4°** | **P4** | Pipeline di Post-Processing componibile & fix definitivo Outline/JFA | `RenderGraph`, Shader Post-FX | **da fare** | `P2` (indipendente da `P3`; richiede verifica GPU) |
| **4°–5°** | **P3** | Riduzione colli di bottiglia CPU/memoria, modularizzazione Rust & fix HSNP v3 | Rust ECS, `RenderState`, Snapshots | **da fare** | `P2` (consigliato prima di `P6`) |
| **5°** | **P5** | Single Source of Truth protocollo/layout & pulizia `HyperionConfig` | Cross-layer Rust/TS/WGSL, API pubblica | **da fare** | `P2` / `P3` (prima di `P6` bucket cull e `P9`) |
| **6°** | **P6** | Trasporto pooled/SAB zero-churn, `ScatterPass` in A/B, VRAM dinamica & `gpu_light_slots` | Bridge, Worker, GPU Memory, Lighting CPU | **da fare** | `P3` + `P5` |
| **7°** | **P9** | Governance documentale & packaging npm / `.d.ts` (Core + Game Kit) | Packaging, Docs, API stabile | **da fare** | `P5` + `P7` |
| **8°** | **P8b** | RenderWorker Command Channel & trasferimento diretto ECS → Render (Mode A completa) | Mode A Full Isolation | **da fare** *(opzionale / target desktop)* | `P6` + `P7` |

Sequenza consigliata (Milestone):
1. **Milestone 1–2:** chiudere il giro aperto **`P2`** (`8b → 8c → 10 → 9`).
2. **Milestone 3 (hardening rapido):** eseguire **`P1` + `P8a`** per mettere al sicuro il core Rust/WGSL, ripulire `Cargo.lock` e impedire a Chromium di cadere di default su Mode A incompleta.
3. **Milestone 4 (valore prodotto & Game Kit):** eseguire **`P7`** (Texture 2.0 / sprite complete) e **`P4`** (Post-Processing componibile).
4. **Milestone 5 (fondamenta & scala):** eseguire **`P3` → `P5` → `P6`** per abbattere RAM/CPU/GC e automatizzare i contratti binari.
5. **Milestone 6 (distribuzione & desktop multi-thread):** eseguire **`P9`** e, se richiesto dal target Electron/Tauri/desktop embedding, **`P8b`**.

---

## Schede operative (`da fare`)

### P2 — Completamento ordinato del giro aperto (`8b → 8c → 10 → 9`)

- [ ] **Stato:** **in corso** (piano Step 8b pronto e criticato su `master` @ `90b76f9`; restano esecuzione Step 8b su `feat/step8b-physics-wiring` + passi `8c`, `10`, `9`)
- **Problema risolto:** chiude i debiti bloccanti già decisi: fisica scollegata su `master` (8b), `vite build` rotto con `worker.format: 'iife'` (8b), `ready()` appeso in Mode B (8b), edge-pop SDF e point/spot fuori schermo (8c), mondo vuoto e `onDeviceLost` in Mode A (10), drift di `CLAUDE.md` e copertura Safari (9).
- **Azioni e moduli coinvolti:**
  - Eseguire i Task 1–18 di [2026-12-05-step8b-physics-api-wiring-plan.md](file:///home/edoardo/Code/HyperionEngine/docs/plans/2026-12-05-step8b-physics-api-wiring-plan.md) incluse le gambe GPU `17a`–`17f`.
  - Follow-up mirato post-8b (da valutare in coda a 8b o in P1/P3): sincronizzazione di `set_next_kinematic_rotation` in `physics_sync_pre` Pass 3 e serializzazione di `CharacterEntry.up` (`up_explicit`) nel formato HSNP v4.
  - Eseguire **Step 8c** (`sdfOversize` opzionale + arresto marcia point/spot all'uscita dell'SDF).
  - Eseguire **Step 10** (Mode A empty-world + inoltro `onDeviceLost` + prevenzione del fallback rotto dopo `transferControlToOffscreen` spostando il trasferimento o pre-validando i worker prima del trasferimento canvas).
  - Chiudere con **Step 9** (allineamento completo di `CLAUDE.md`, review avversariale passi 6–10 e gamba hardware Safari).
- **Vantaggi:** restituisce una baseline pulita con fisica end-to-end funzionante nei tre modi, `vite build` verde, lighting SDF completo e documenti di base riallineati.
- **Svantaggi e rischi:** richiede il ciclo completo di verifica GPU (Chrome + Safari); non risolve ancora i colli di bottiglia fuori perimetro del giro (modello texture, compositing post-FX, 12,8–25,6 MB/frame churn, parità Mode A).
- **Criterio d'uscita:** merge su `master` dei rami `8b`, `8c`, `10` e `9` con `scripts/preflight.sh --full` e `/gpu-check` verdi secondo le clausole del piano del giro.

---

### P1 — Quick Win di Correttezza, Safety, Hygiene Workspace & Rafforzamento Preflight/CI

- [ ] **Stato:** **da fare** *(Prerequisito: chiusura 8b; le correzioni non in conflitto possono essere accorpate subito a fine giro)*
- **Problema risolto:** chiude difetti ad alta severità individuati nel codice: re-init con `ptr::write` senza drop, overflow `usize` su `wasm32`, accettazione di `dt = NaN`/negativo, `static mut` fisici nei test, bug di direzione FXAA in `bloom.wgsl`, split-brain Mode A senza COOP/COEP, falso positivo di `detectSizedBindingArrays`, spawn race in `particle-simulate.wgsl`, URL duplicati / mipmap vuote in `TextureManager`, render target `0×0` su `scene-hdr`, ~115 crate morti in `Cargo.lock` dagli spike, lacune di `preflight.sh` e assenza di CI remota.
- **Azioni e moduli coinvolti:**
  - *Rust (`crates/hyperion-core/src/{lib.rs,engine.rs,physics.rs}`, root `Cargo.toml`, `LICENSE`):*
    - sostituire `ptr::write` in `engine_init()` con `*addr_of_mut!(ENGINE) = Some(Engine::new())`;
    - validare `dt.is_finite() && dt >= 0.0` in `Engine::update`;
    - usare `u64` + `checked_mul` / `try_into` in `engine_debug_generate_lines` e null-check sui puntatori debug;
    - spostare `RAYCAST_RESULT` e `OVERLAP_RESULTS` dentro `HyperionPhysicsWorld` (azzerandoli in `reset()`);
    - rimuovere `crates/loro-spike` e `crates/rapier-spike` da `workspace.members` (spostandoli in `exclude` o archiviandoli in `archive/` mantenendo eventuale `--manifest-path` isolato) e aggiungere `LICENSE` MIT alla radice;
    - deprecare e rimuovere `add(i32, i32)` e gli export dead.
  - *TypeScript & WGSL (`bloom.wgsl`, `hyperion.ts`, `capabilities.ts`, `game-loop.ts`, `renderer.ts`, `texture-manager.ts`, `particle-simulate.wgsl`):*
    - correggere la direzione FXAA in `bloom.wgsl` (o assorbire direttamente in `P4`);
    - aggiungere `&& caps.sharedArrayBuffer` al ramo di selezione Mode A in `hyperion.ts:176`;
    - correggere/rimuovere `detectSizedBindingArrays` passando a `pushErrorScope('validation')` asincrono;
    - proteggere `tickFn` in `game-loop.ts` con callback `onError` opzionale;
    - aggiungere `inFlight: Map<string, Promise<TextureHandle>>` in `TextureManager` e settare `mipLevelCount: 1` finché la generazione reale delle mip non entra con `P7`;
    - applicare `Math.max(1, ...)` alle dimensioni di `scene-hdr`;
    - usare `atomicAdd` per lo spawn in `particle-simulate.wgsl` e sostituire la `new Map()` O(N) per-frame in `renderer.ts:1130` con lookup limitato ai soli ID tracciati dagli emitter.
  - *Tooling (`scripts/preflight.sh`, `validate-wgsl-naga.mjs`, `.github/workflows/ci.yml`):*
    - integrare in `preflight.sh` l'intera verifica di `guard-protocol-drift.sh` (non il solo `MAX_COMMAND_TYPE`), estendere `validate-wgsl-naga.mjs` a tutti gli shader (incluso `cull.wgsl` post-`prepareShaderSource`, archiviando i 2 shader morti), includere `npm --prefix ts run build` nel flusso standard e aggiungere una pipeline GitHub Actions che esegua `scripts/preflight.sh --full`.
- **Vantaggi:** riduzione netta di `Cargo.lock` (~−115 dipendenze) e build più veloci, −33% VRAM texture immediato (no mip vuoti), zero allocazioni `new Map()` O(N) per le particelle, blocco automatico in preflight e CI di derive di protocollo, errori WGSL/Naga e regressioni di `vite build`.
- **Svantaggi e rischi:** richiede test di regressione mirati e verifica GPU su `bloom.wgsl` e `particle-simulate.wgsl`; l'esclusione degli spike da `Cargo.toml` interrompe chi lancia `cargo test -p loro-spike` senza `--manifest-path`.
- **Criterio d'uscita:** `scripts/preflight.sh --full` e workflow CI verdi con test di unità/mutazione su `NaN dt`, re-init, `checked_mul`, `inFlight`, `atomicAdd` e `Naga` su tutti gli shader attivi.

---

### P8a — `Mode B` default su `auto` (`Mode A` opt-in temporaneo)

- [ ] **Stato:** **da fare** *(Prerequisito: insieme a `P1` o subito dopo Step 10, prima di qualsiasi utilizzo esterno)*
- **Problema risolto:** oggi `selectExecutionMode()` sceglie Mode A di default su Chromium/Electron pur essendo priva di camera, texture/sprite, bloom, outline, particelle, immediate-mode e profiler/probe, provocando la classe di bug *«funziona solo con `?mode=B`»*.
- **Azioni e moduli coinvolti:**
  - Aggiornare `selectExecutionMode()` in `ts/src/capabilities.ts` (e relative aspettative in `ts/src/hyperion.ts`, harness `/gpu-check`, documentazione) promuovendo **Mode B** a default per `'auto'` e lasciando Mode A esplicitamente opt-in (`preferredMode: 'A'`) con limiti documentati fino a `P8b`.
- **Vantaggi:** elimina immediatamente i fallimenti out-of-the-box su Chrome e Electron a costo e rischio quasi nulli, mantenendo comunque l'ECS e la fisica fuori dal thread principale (Worker B).
- **Svantaggi e rischi:** il thread principale torna a eseguire l'encode dei pass WebGPU fino al completamento di `P8b`.
- **Criterio d'uscita:** test unitari/di selezione su `capabilities.ts` e `hyperion.test.ts`, verifica GPU dell'harness di default in modalità `'auto'` (ora su Mode B).

---

### P7 — Modello Texture 2.0 & Primitiva Sprite Completa *(Abilitante per Game Kit)*

- [ ] **Stato:** **da fare** *(Prerequisito: `P2` + `P1`)*
- **Problema risolto:** rimuove il principale blocco funzionale verso un gioco o un game kit esterno (`scelta (a)`): assenza di UV sub-rect per sprite sheet/atlanti, assenza di scaricamento texture (`cap 255/tier`), assenza di tinta/opacità/visibilità per sprite, pixel art sfocata (manca `nearest`), e `gradient()` limitato nello stop1.
- **Azioni e moduli coinvolti:**
  - *UV Rect + Tinta/Opacità + Visibilità su `Quad` (`crates/hyperion-core`, `ts/src/render/`, `quad.wgsl`, `cull.wgsl`):*
    - riutilizzare `PrimitiveParams` (`f32[8]`, attualmente inutilizzato per `Quad`) come `[u0, v0, u1, v1, tintR, tintG, tintB, tintA]`, usando la sentinella `u1 == 0 && v1 == 0` -> `[0, 0, 1, 1]` (e tinta neutra) per compatibilità binaria totale a zero costo con i quad esistenti (`primParams = 0`), senza aggiungere colonne SoA né superare gli 8 storage buffer;
    - dedicare 1 bit libero in `renderMeta` word 1 (es. bit 7) alla visibilità per entità scartabile direttamente in `cull.wgsl`.
  - *Ciclo di vita `TextureManager` (`ts/src/render/texture-manager.ts`, `ts/src/types.ts`, `ts/src/hyperion.ts`):*
    - sostituire `nextFreeLayer++` con `freeList: number[]` per tier + generazione/refcount e rendere `TextureHandle` un branded type;
    - esporre `engine.unloadTexture(handle)` e collegare `compact({ textures: true })`;
    - aggiungere supporto al sampler `nearest` selezionabile per texture/entità;
    - implementare generazione reale dei mipmap su GPU (compute/blit al caricamento, opt-in) e allocazione nel tier di `max(w, h)` registrando l'UV sub-rect reale `(w/tierSize, h/tierSize)` invece del resize forzato al quadrato (più opzione standalone per asset > 512 px / tilemap / sfondi).
  - *Fix `gradient()` stop1:* impacchettare entrambi gli stop (`pack4x8unorm` per `stop0RGBA` e `stop1RGBA`) negli slot `primParams` di `gradient` risolvendo la limitazione nota di `stop1` (`open-items-round-plan.md` §4).
- **Note «build from scratch»:** `freeList` generazionale, generatore mipmap GPU compute/blit e calcolatore di packing sub-rect per tier/atlanti progettati interamente in-house senza librerie esterne.
- **Vantaggi:** sblocca sprite sheet, animazioni frame-based, tileset, pixel art nitida, cambio livello senza esaurimento layer, tint/fade/flash e visibilità per entità mantenendo invariato il budget di 8 storage buffer GPU.
- **Svantaggi e rischi:** attenzione al texel bleeding con filtro lineare al bordo delle sub-rect non quadrate (richiede clamping UV nello shader o 1 px di padding/extrusion); aggiungere il secondo sampler incrementa di 1 i binding del bind group materiale (ben entro i limiti WebGPU); le verifiche pixel vanno coperte con nuovi check GPU.
- **Criterio d'uscita:** suite Rust/TS/WGSL verde, test di caricamento/scaricamento ciclico > 256 texture senza leak, check GPU dedicati per UV sub-rect, `nearest`, tint/alpha, visibilità e `gradient()`.

---

### P4 — Pipeline di Post-Processing Componibile & Fix Definitivo Outline/JFA

- [ ] **Stato:** **da fare** *(Prerequisito: `P2`; indipendente da `P3`; richiede verifica GPU)*
- **Problema risolto:** elimina la mutua esclusione tra Bloom e Outlines, rimuove le 3 implementazioni divergenti di FXAA e tonemapping (compreso il bug di direzione FXAA in `bloom.wgsl` e l'FXAA su HDR grezzo in `outline-composite.wgsl`), estende gli outline a tutte le primitive (e trasparenti), risolve la rottura del JFA al `resize()` e la distorsione su aspect non quadrati.
- **Azioni e moduli coinvolti (`ts/src/render/graph-assembly.ts`, `ts/src/render/passes/*`, `ts/src/shaders/*`):**
  1. `ForwardPass` -> scrive `scene-hdr` (`rgba16float`).
  2. `BloomPass` (opzionale) -> genera mip Kawase e compone il bloom in **HDR lineare** senza applicare tonemap o FXAA.
  3. `OutlinePass` (opzionale, singolo nodo composito sul modello di `LightGroupsPass` con `SelectionSeedPass` esteso ai bucket 0–11 opachi + `transparent-order` e catena JFA dinamica come `SdfChainStage`): JFA via `textureLoad` (senza sampler `linear`), distanza in **pixel-space** e profondità catena calcolata dinamicamente a ogni frame (zero rebuild del `RenderGraph` al resize, zero fallimenti su dimensioni iniziali `0×0`).
  4. Unico **`FinalCompositePass`** (ex `FXAATonemapPass`): unica implementazione di tonemapping (wiring reale di `enablePostProcessing` / `setTonemapMode` con default coerente nei tre modi) + toggle `fxaa: boolean` per disattivare FXAA su pixel art e UI nitide -> scrive `swapchain`.
  - Valutare adozione di `cullMode: 'none'` sulle 4 famiglie di pipeline entità previa approvazione del proprietario sul comportamento 2D/3D back-face (`open-items-round-plan.md` §4 (1b)) e completare la cache dei `GPUBindGroup` invalidati solo su cambio `GPUTextureView`.
- **Vantaggi:** Bloom e Outline componibili insieme; unica sorgente per tonemapping/FXAA; outline precisi su tutte le primitive e a qualsiasi aspect ratio; ~15 allocazioni `GPUBindGroup`/frame eliminate; toggle FXAA pulito.
- **Svantaggi e rischi:** introduce un passaggio HDR intermedio quando Bloom e Outline sono attivi insieme (~0,15–0,3 ms a 1080p su iGPU/M2, compensato dall'eliminazione di 9 tonemap e 18 tap duplicati in `bloom.wgsl`); richiede aggiornamento mirato delle baseline GPU del tab `Rendering FX` per i casi con Bloom attivo.
- **Criterio d'uscita:** `preflight --full` verde + verifica GPU completa su Bloom solo, Outline solo, Bloom+Outline combinati, resize dinamico, e toggle FXAA on/off.

---

### P3 — Snaturamento dei Colli di Bottiglia CPU/Memoria e Modularizzazione del Core Rust

- [ ] **Stato:** **da fare** *(Prerequisito: `P2`; consigliato prima di `P6`)*
- **Problema risolto:** abbatte ~20 MB di RAM sprecata a 100k entità (~40% del core), elimina l'allocazione per-frame di ~2,2 MB di `HashMap` in `Engine::update`, la tripla trigonometria di Format 0, i bug HSNP v3 (`BoundsOverride`, residui di stato pre-restore, float non validati) e la manutenzione onerosa dei monoliti da 2.600–3.300 LOC.
- **Azioni e moduli coinvolti (`crates/hyperion-core/src/*`, `ts/src/debug/tlv-parser.ts`):**
  - *Componenti e path morti:* rimuovere `Children` dallo spawn di default (componente opzionale o struttura `FirstChild`/`NextSibling` in 8 B/entità oppure `HierarchyIndex` esterna invece di 132 B/entità); eliminare `render_state.collect(&self.world)` legacy, `collect_gpu()` legacy, `gpu_depths` (previa conferma definitiva sull'eventuale rimozione dall'API debug) e `LocalMatrix`.
  - *Eliminazione lavoro O(N) per frame:* passare `&EntityMap` direttamente a `propagate_transforms` con contatore `parented_count` (fast-path O(1) quando `0`, zero `HashMap` per frame); unificare `update_bounding_radii` in un'unica query filtrata/dirty-driven; scansionare `DirtyTracker` a parole `u64` (`trailing_zeros()`) riusando la capacità di `staging_cache` / `staging_indices_cache` con `.clear()`; eliminare Format 0 (sempre Format 1 `mat4x4`, 64 B invariati, zero `sin`/`cos` in `scatter.wgsl` e `write_slot_2d`).
  - *Chiusura HSNP v3 / TLV:* includere `BoundsOverride` (bit 20) in HSNP (v3 o v4 insieme a `ambient_light`, `lighting_backend` e `c.up`), resettare sempre tutto lo stato motore non serializzato in `snapshot_restore`, validare `.is_finite()` sul trailer dello snapshot, riallineare `tlv-parser.ts` ai tipi 1–21.
  - *Modularizzazione:* spezzare i monoliti estraendo `engine/snapshot.rs`, `engine/state_hash.rs`, `engine/debug.rs`, `entity_map.rs`, `dirty_tracker.rs` e spostando l'elaborazione dei comandi fisici di `command_processor.rs:1091-1492` nel modulo fisica e i test estesi in `tests/`.
- **Vantaggi:** **−40% RAM del core Rust** (~30 MB vs ~50 MB a 100k entità), zero `HashMap` allocate per frame (−2,2 MB/frame), eliminazione dei 6,4 MB/frame di copie legacy `matrices`, `RenderState` compatto e modulare.
- **Svantaggi e rischi:** eventuale cambio di versione HSNP richiede supporto in lettura retrocompatibile per v1/v2/v3 o migrazione esplicita delle fixture test; la scelta tra `Children` opzionale e `FirstChild`/`NextSibling` impatta i reparent dinamici (preferibile `FirstChild`/`NextSibling` o tabella esterna per evitare transizioni di archetipo `hecs`).
- **Criterio d'uscita:** suite Rust (`--all-features` e `--no-default-features`) + `check:wasm-size` (ancora più leggero) + benchmark CPU/memoria 100k entità migliorati e verdi.

---

### P5 — Single Source of Truth per Protocollo Binario, Layout GPU e Superficie `HyperionConfig`

- [ ] **Stato:** **da fare** *(Prerequisito: `P2`/`P3`, prima di `P6` bucket cull e `P9` packaging)*
- **Problema risolto:** elimina la duplicazione manuale ad alto rischio di desincronizzazione silenziosa (9 copie di `RenderPrimitiveType`, 8 di `renderMeta`, 3 di `CommandType`, 2 di `WasmEngine`, test fragili basati su regex del codice sorgente) e bonifica i 7 campi inattivi di `HyperionConfig` prima di congelare qualsiasi API pubblica.
- **Azioni e moduli coinvolti (`protocol/`, generatore custom, Rust/TS/WGSL, `ts/src/types.ts`, `ts/src/hyperion.ts`):**
  - *Schema + Generatore zero-dep (progettato da zero):* definire un manifesto unico (es. `protocol/protocol.json`) e uno script generatore deterministico Node/Rust (`< 100 ms`, verificato in `preflight.sh` con controllo di mancato drift / `git diff --exit-code`) che emette:
    - `CommandType`, `MAX_COMMAND_TYPE`, `PAYLOAD_SIZES` e `from_u8` in Rust e TS;
    - `RenderPrimitiveType`, `NUM_PRIM_TYPES`, `MAX_GPU_ENTITIES`, `MAX_EXTERNAL_ID`, bit-mask `renderMeta` e `TextureHandle` in Rust, TS e header/costanti condivisi per WGSL;
    - allineamento o derivazione di `WasmEngine` dai tipi generati da `wasm-bindgen` (`ts/wasm/hyperion_core.d.ts`).
  - *Pulizia `HyperionConfig`:* collegare effettivamente i campi essenziali oggi ignorati (`commandBufferSize` passato ai bridge, callback `onModeChange`/`onOverflow`, politica `backpressure: 'drop'`) e rimuovere dalla superficie pubblica le opzioni fantasma non ancora implementate (`fixedTimestep`, `textureStreaming`, `streamingBudgetBytesPerFrame`) finché non avranno una feature reale.
- **Note «build from scratch»:** il generatore di codice del protocollo (`protocol.json` -> `.rs` / `.ts` / `.wgsl`) verrà scritto interamente da zero senza dipendenze npm/crate esterne (es. niente protobuf/flatbuffers che appesantirebbero il runtime e introdurrebbero vincoli estranei al layout `#[repr(C)]`/SoA).
- **Vantaggi:** aggiunta di un comando, di una primitiva o di un flag `renderMeta` atomica da un solo file; zero bug silenziosi di offset/shift tra Rust, TS e shader; API `HyperionConfig` trasparente senza campi inerti.
- **Svantaggi e rischi:** la rimozione dei campi config morti costituisce un breaking change tecnico verso eventuale codice che li imposta (attualmente il pacchetto è privato `0.1.0`, quindi è il momento migliore prima di `P9`).
- **Criterio d'uscita:** generatore deterministico integrato in `scripts/preflight.sh`, zero regex test obsoleti sostituiti da contratti generati, `HyperionConfig` privo di campi morti e verificato end-to-end.

---

### P6 — Ripensamento del Trasporto Dati (Pooled/SAB Zero-Churn + Scatter Universale + VRAM Dinamica)

- [ ] **Stato:** **da fare** *(Prerequisito: `P3` + `P5`)*
- **Problema risolto:** elimina il principale collo di bottiglia di scalabilità dell'engine a regime e a 100k entità: **12,8 MB/frame di allocazioni GC** in Mode B/C, **25,6 MB/frame di doppia copia** in Mode A, assenza di `ScatterPass` nei worker (Mode A/B), **5 copie/comando** e **25,7 MiB di VRAM statica** allocati anche per scene minuscole.
- **Azioni e moduli coinvolti (`ts/src/engine-worker-runtime.ts`, `ts/src/worker-bridge.ts`, `ts/src/render/*`, `crates/hyperion-core`, `cull.wgsl`):**
  - *Fase 6a — Buffer pool riciclabili / SAB & `ScatterPass` in Mode A/B:*
    - esporre `dirtyCount`, `dirtyRatio`, `stagingData` e `dirtyIndices` dal runtime worker (`engine-worker-runtime.ts`) trasferendo il solo delta quando `dirtyRatio <= scatterThreshold` (**~132 KB** su 1.000 entità dirty invece di **12,8 MB**);
    - implementare un **pool di `ArrayBuffer` restituiti** dal destinatario o uno schema **`SharedArrayBuffer` multi-slot** a ownership atomica, azzerando il churn GC di 12,8 MB/frame;
    - in Mode C, con `useScatter` attivo, evitare copie complete dei 6 array SoA se `SystemViews`/picking non le richiedono, e introdurre uno scratch lineare in memoria WASM (`engine_command_scratch_ptr/len`) per eliminare le copie superflue dei comandi.
  - *Fase 6b — VRAM proporzionale a `config.maxEntities` & snellimento bucket:*
    - dimensionare i buffer GPU su `config.maxEntities` anziché sempre 100.000;
    - rimuovere i 4 bucket morti di `Light2D` da `cull.wgsl`, `visible-indices`, `transparent-gather.wgsl` e `ForwardPass` (`TOTAL_BUCKETS: 28 → 24`, ~−1,6 MB su 100k);
    - allocare `selection-mask` e le strutture di `TransparentSortPass` lazy al primo utilizzo reale.
  - *Fase 6c — Riduzione scansioni CPU sul lighting (`gpu_light_slots`):* mantenere un indice compatto lato Rust/RenderState delle sole entità luce (`Light2D`) e occluder attivi in modo che `deriveLightGroups` iteri in **O(L)** anziché **O(N)** su 100k entità.
- **Note «build from scratch»:** ring allocator / pool `ArrayBuffer` zero-GC e buffer scratch lineare dei comandi progettati su misura in-house.
- **Vantaggi:** azzera la pressione sul GC su sessioni di lunga durata, abilita finalmente il `ScatterPass` anche in Mode A/B, riduce drasticamente la VRAM minima di avvio e velocizza `deriveLightGroups` su scene numerose.
- **Svantaggi e rischi:** il riuso dei buffer cross-thread richiede invarianti rigorose di ownership su `SystemViews`, picking e `ImmediateState` (necessari test di stress/race); modificare `TOTAL_BUCKETS` impatta più shader (sicuro dopo `P5`).
- **Criterio d'uscita:** benchmark di allocazione GC a frame (~0 allocazioni a regime in scatter), stress test worker, confronto memorie VRAM a piccoli `maxEntities` e verifica GPU completa su A/B/C.

---

### P9 — Governance Documentale & Packaging per l'Ecosistema Core + Game Kit

- [ ] **Stato:** **da fare** *(Prerequisito: `P5` + `P7`)*
- **Problema risolto:** elimina il drift cronico tra più documenti architetturali e rende `HyperionEngine` consumabile come pacchetto pulito da applicazioni esterne e dal futuro Game Kit (`scelta (a)`).
- **Azioni e moduli coinvolti (`PLAN_DOC_SYNC.md`, `PROJECT_ARCHITECTURE.md`, `CLAUDE.md`, `ts/package.json`, build/packaging):**
  - archiviare `PLAN_DOC_SYNC.md` e snellire `PROJECT_ARCHITECTURE.md` trasformandolo in una panoramica architetturale ad alto livello priva di contatori volatili (numeri di test o elenchi di file ridondanti), mantenendo `CLAUDE.md` + schema `P5` come riferimento operativo;
  - esplicitare il pinning Node (`^24` / `.nvmrc` / `fnm`) rispetto ad ambienti di sistema più recenti;
  - configurare `ts/package.json` con `exports` ESM, emissione `.d.ts` pulita (`tsc --emitDeclarationOnly` / lib mode), esclusione dei moduli interni dall'export pubblico e caricamento riproducibile di `wasm/` + `wasm-physics/` svincolato da assunzioni su `vite.config.ts` del monorepo.
- **Vantaggi:** abilita subito l'importazione di `HyperionEngine` in un repository o workspace esterno per costruire il Game Kit senza modificare il core, azzerando il mantenimento manuale di metriche duplicate nei documenti.
- **Svantaggi e rischi:** esporre `exports` e `.d.ts` stabilizza il contratto pubblico imponendo versioning semantico (motivo per cui segue `P5` e `P7`).
- **Criterio d'uscita:** smoke test reale di consumo del pacchetto (`npm pack` / import esterno in progetto demo separato con TypeScript strict + bundler) verde con entrambe le build WASM.

---

### P8b — RenderWorker Command Channel & Parità Completa Mode A *(Target Desktop Embedding)*

- [ ] **Stato:** **da fare** *(Opzionale / orientato a desktop embedding con Electron/Tauri; Prerequisito: `P6` + `P7`)*
- **Problema risolto:** porta **Mode A** alla piena parità API con Mode B/C ed elimina la doppia copia di `RenderState` (25,6 MB/frame) sul thread principale realizzando l'isolamento reale a 3 thread promesso dal masterplan.
- **Azioni e moduli coinvolti (`ts/src/worker-bridge.ts`, `ts/src/render-worker.ts`, `ts/src/engine-worker-runtime.ts`, `ts/src/capabilities.ts`):**
  - progettare un **RenderWorker Command Channel** tipizzato (generato dentro `P5`) per inoltrare `camera-update`, `load-texture`/`unload-texture` (via `fetch` nel worker o `ImageBitmap` trasferibili dove supportati), `set-fx`, `set-selection`, `resize`, `particles`, `immediate-patch` e `device-lost`;
  - far transitare `RenderState` (o i delta scatter di `P6`) **direttamente da ECS Worker -> Render Worker su `MessageChannel`** senza copiarli attraverso il thread principale, lasciando al main thread solo metadati leggeri / viste SAB condivise per picking e `SystemViews`.
- **Vantaggi:** tre thread realmente disaccoppiati, main thread quasi a carico zero (ideale per editor UI/desktop embedding reattivi), zero doppie copie e parità di tutte le feature grafiche.
- **Svantaggi e rischi:** effort elevato; richiede gestione robusta di errori e timeout sul caricamento texture cross-worker e test su Chrome, Electron e Safari (dove `createImageBitmap` nei worker presenta limiti noti).
- **Criterio d'uscita:** parità di check GPU nell'harness su `?mode=A` rispetto a `?mode=B` e `?mode=C`, più test di isolamento thread e gestione errori texture/`device-lost`.
