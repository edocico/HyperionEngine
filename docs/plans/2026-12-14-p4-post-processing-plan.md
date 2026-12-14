# Piano Operativo — Milestone 5: P4 (Pipeline Post-Processing Componibile, Fix Outline/JFA & `cullMode: 'none'`)

**Data:** 2026-12-14  
**Stato:** Completato (`master` @ `3405832`, 2026-12-14)  
**Riferimento roadmap:** [`docs/plans/2026-12-07-post-round-architectural-roadmap.md`](2026-12-07-post-round-architectural-roadmap.md) (§ P4)  
**Autorità architetturale:** [`hyperion-masterplan.md`](../../hyperion-masterplan.md) (nessuna nuova deviazione introdotta; resta attiva la deviazione temporanea `P8a` del default Mode B in `'auto'` fino a `P8b`).  
**Decisione proprietario §4 (1b) (`2026-12-14`):** Opzione A — adottare `cullMode: 'none'` sulle 4 famiglie di pipeline entità (`ForwardPass` opaco/uber, `OccluderSeedStage`, `OutlinePass` seed). Le primitive piatte 2D/UI sono double-sided così da abilitare `scale(-1, 1)` su sprite, ombre e outline; eventuali future mesh 3D chiuse opteranno esplicitamente per `cullMode: 'back'`.

---

## 1. Obiettivo e Architettura

Eliminare la mutua esclusione tra Bloom e Outlines, rimuovere le tre implementazioni divergenti di FXAA e tonemapping, estendere gli outline a tutte le primitive (inclusi trasparenti e `Line`) e rendere il JFA dinamico in spazio pixel senza ricostruire il `RenderGraph` al `resize()`:

1. **`ForwardPass`** → renderizza la scena in `scene-hdr` (`rgba16float`).
2. **`BloomPass` (opzionale, RMW lineare HDR)** → estrae/sfoca/compone il bloom in spazio **HDR lineare** direttamente dentro `scene-hdr` (`loadOp: 'load'`, blending additivo hardware `one + one`) usando texture private (`bloomHalf`, `bloomQuarter`, `bloomEighth`) e cache dei `GPUBindGroup`; rimosso ogni tonemap/FXAA da `bloom.wgsl`.
3. **`OutlinePass` (opzionale, nodo unico composito RMW)** → sul modello di `LightGroupsPass`, racchiude tre stage interni (`seed` → `jfa` → `composite`) e texture private (`seedTex`, `jfaA`, `jfaB`, nessun depth buffer richiesto):
   - **Seed (`selection-seed.wgsl`):** draw su tutti i 12 bucket opachi (`indirect-args` offset `0..220`) più `transparent-args` quando `transparentCount > 0`; scarta hidden (`renderMeta & 0x80`) e `Light2D` (`primType == 6`); espande le linee (`primType == 1`) come `line.wgsl`; emette `in.clipPosition.xy / viewport` per combaciare col centro texel JFA.
   - **JFA (`jfa.wgsl`):** `textureLoad` puro (`unfilterable-float`, zero sampler), profondità `jfaIterationsForDimension(maxDim)` calcolata ogni frame in `prepare()`, step power-of-two `2^(m-1) ... 1`, distanza in **pixel-space** (`* texSize`) e clamp `>= 1` sicuro su canvas `0×0`.
   - **Composite (`outline-composite.wgsl`):** `textureLoad` puro senza `sceneTex` e senza FXAA; scrive su `scene-hdr` (`loadOp: 'load'`) con blending straight-alpha hardware (`src-alpha`, `one-minus-src-alpha`).
4. **`FinalCompositePass` (esportato anche come alias `FXAATonemapPass`)** → unico writer su `swapchain`: unica implementazione di tonemapping (`'none'`/`0`, `'pbr-neutral'`/`1`, `'aces'`/`2`) e toggle `fxaa: boolean` (`fxaaEnabled: u32`), cablato end-to-end da `engine.enablePostProcessing({ fxaa, tonemapping })` nei modi **A**, **B** e **C** (con supporto worker in `render-worker-runtime.ts`).
5. **RenderGraph ortogonale (8 combinazioni):** `scene -> [lighting] -> [bloom] -> [outline] -> fxaa-tonemap -> [external overlays]`, validato da `RenderGraphHost.addExternal()` su tutte le 8 combinazioni.

---

## 2. Contratti Uniform (Zero Implicit Padding WGSL) e Layout

Tutte le struct uniform usano campi scalari dove serve evitare padding implicito `vec2f` (verificato da `uniform-layout.test.ts`) e specificano `minBindingSize` esplicito nel `BindGroupLayout`:

- **`FxaaParams` (16 B):** `texelSizeX: f32, texelSizeY: f32, tonemapMode: u32, fxaaEnabled: u32` (`minBindingSize: 16`).
- **`BloomParams` (16 B / slice 256 B):** `texelSizeX: f32, texelSizeY: f32, threshold: f32, intensity: f32` (`minBindingSize: 16`).
- **`selection-seed` `CameraUniform` (80 B):** `viewProjection: mat4x4f, viewportWidth: f32, viewportHeight: f32, _pad0: f32, _pad1: f32` (`minBindingSize: 80`), più 5 storage buffer (`<= 8` per stage).
- **`JFAParams` (16 B / slice 256 B):** `stepSize: f32, texelSizeX: f32, texelSizeY: f32, _pad: f32` (`minBindingSize: 16`).
- **`OutlineParams` (32 B):** `outlineColor: vec4f, outlineWidth: f32, texelSizeX: f32, texelSizeY: f32, _pad: f32` (`minBindingSize: 32`).

---

## 3. Fasi TDD & Verifica GPU

1. **Step 1 — `cullMode: 'none'` + `FinalCompositePass` + `enablePostProcessing` (A/B/C):** test RED su `forward-pass`, `occluder-seed-stage`, `fxaa-tonemap-pass`, `hyperion`, `render-worker-runtime`, poi implementazione e verifica.
2. **Step 2 — `BloomPass` lineare HDR RMW + texture private + cache `BindGroup`:** test RED su `bloom-pass.test.ts` (incluso test di non-riallocazione `createBindGroup`), poi implementazione `bloom.wgsl` e `bloom-pass.ts`.
3. **Step 3 — `OutlinePass` singolo + `RenderGraph` ortogonale (8 modi):** test RED su `outline-pass.test.ts`, `graph-assembly.test.ts`, `graph-host.test.ts`, `graph-requests.test.ts`, poi shader + `outline-pass.ts` + rimozione pass legacy (`selection-seed-pass`, `jfa-pass`, `outline-composite-pass`) + wiring in `renderer.ts`.
4. **Step 4 — Check GPU Harness (`demo/rendering-fx.ts`) & AMD Phoenix1:** 7 check completi (`Bloom`, `Outline (all primitives + transparent)`, `Bloom + Outline combined`, `Tonemap switch`, `FXAA toggle`, `Resize (with Outline + Bloom active)`, `Mirrored 2D entity (cullMode: none)`), verifica live su `?mode=auto&bench`, `?mode=C&bench`, `?mode=A&bench`, `?physics&mode=B` ed evidenze in `docs/plans/assets/2026-12-14-p4/README.md`.
5. **Step 5 — Chiusura:** `CLAUDE.md`, `scripts/preflight.sh --full` (`exit 0`), branch review, merge `--no-ff` su `master`, aggiornamento roadmap/memoria, `scripts/preflight.sh` finale su `master` e push.
