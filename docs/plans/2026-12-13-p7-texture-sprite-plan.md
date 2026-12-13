# Piano Operativo — Milestone 4: P7 (Modello Texture 2.0 & Primitiva Sprite Completa)

**Data:** 2026-12-13  
**Stato:** Completato (`master` @ `4574d54`, 2026-12-13 — evidenza GPU in [`docs/plans/assets/2026-12-13-p7/README.md`](assets/2026-12-13-p7/README.md))  
**Riferimento roadmap:** [`docs/plans/2026-12-07-post-round-architectural-roadmap.md`](2026-12-07-post-round-architectural-roadmap.md) (§ P7)  
**Autorità architetturale:** [`hyperion-masterplan.md`](../../hyperion-masterplan.md) (nessuna nuova deviazione introdotta; resta attiva la deviazione temporanea `P8a` del default Mode B in `'auto'` fino a `P8b`).

---

## 1. Obiettivo e Perimetro

Rimuovere il principale blocco funzionale verso un gioco o game kit completo mantenendo invariato il budget di 8 storage buffer per stage WGSL e il trasferimento zero-copy via `SharedArrayBuffer`/GPU senza mai far passare pixel nella memoria WASM:

1. **Visibilità per entità (`SetVisible = 58`, `Hidden`, `renderMeta` word 1 bit 7):** scarto immediato in `cull.wgsl`, `light-groups.ts`, `hit-tester.ts`, `prelude.wgsl` (`castsInto`) e `recount_transparent`.
2. **Primitiva `Quad` completa (`uvRect`, `tint`, `alpha`, `spriteFrame`):** riuso completo dei 8 `f32` di `PrimitiveParams` (`[u0, v0, u1, v1, tintR, tintG, tintB, tintA]`) con sentinelle zero-compatible `[0,0,0,0]` → `[0,0,1,1]` / `(1,1,1,1)`, clamping half-texel per azzerare il texel bleeding lineare su sub-rect e supporto mappatura mipmap tramite `dpdx`/`dpdy` uniformi.
3. **Fix completo `gradient()` `stop1` RGB/RGBA (zero-NaN):** packing intero esatto a 24 bit in `f32` (`0..16_777_215` via `packRgb24`, mai `bitcast<f32>` con byte `0xFF` che genererebbe `NaN` rifiutati dal sanitizer Rust) + alpha espliciti `stop0Alpha` / `stop1Alpha` in `primParams[4..7]`, rimuovendo la dipendenza da `texLayerIndices`.
4. **TextureManager 2.0 & In-House Modules:**
   - `TextureHandle` come branded type opaco (`bit 31: overflow`, `bit 30: nearest`, `bits 29..19: generation 11 bit`, `bits 18..16: tier`, `bits 15..0: layer`);
   - `freeList` generazionale per tier (primario + overflow), `refCount`, `unloadTexture(handle)`, `shrinkUnusedTiers()` collegato a `engine.compact({ textures: true })` e `memoryStats.tierUtilization`;
   - secondo sampler `@group(1) @binding(9) var texSamplerNearest: sampler` su tutte le pipeline primitive e `LightAccumStage`;
   - generatore mipmap GPU in-house (`GpuMipmapGenerator` + `mipmap-blit.wgsl`, opt-in su tier `rgba8unorm`);
   - supporto sub-rect non quadrati (`preserveAspect: true` + `getTextureInfo(handle)`), caricamento tiled (`loadTiledTexture`) e standalone (`loadStandaloneTexture`) per asset `> 512 px`;
   - `ts/src/sprite-atlas.ts` in-house (`subRectUv`, `gridFrameUv`, `packShelfRects`, `tileGridLayout`);
   - fast-path KTX2 pre-compresso (`BC7` / `ASTC` / `RGBA8`, multi-mip diretto e `selectKTX2Variant`); *nota toolchain:* `emcc` non è installato su questo host, quindi il transcoder `BasisTranscoder` restituito lazy rimane come fallback supercompresso senza ricompilazione C++/Emscripten.

---

## 2. Layout Binari e Contratti di Protocollo

### 2.1 `renderMeta[slot * 2 + 1]` (32 bit)
| Bit | Campo | Maschera / Costante Rust | Note |
|---|---|---|---|
| `0..6` | `primType` | `RENDER_META_PRIM_TYPE_MASK = 0x7F` | 0=Quad .. 6=Light2D |
| `7` | `hidden` | `RENDER_META_HIDDEN_BIT = 1 << 7` (`0x80`) | Scartato in `cull.wgsl`, `light-groups.ts`, `hit-tester.ts`, `castsInto` |
| `8` | `transparent` | `RENDER_META_TRANSPARENT_BIT = 1 << 8` (`0x100`) | Escluso da `recount_transparent` quando `hidden == 1` |
| `9..31` | `LightFlags` | `LIGHT_FLAGS_MASK = 0xFFFF_FE00` | Invariato |

- **Ring buffer:** `CommandType::SetVisible = 58` (payload `1B` `u8`: `0=hidden`, `!=0=visible`), `MAX_COMMAND_TYPE = 59`. Coalescenza last-write-wins in `backpressure.ts`.
- **HSNP & `state_hash`:** componente `Hidden(pub u8)` serializzato al bit `20` della maschera entità in `snapshot_create` / `snapshot_restore` (retrocompatibile con snapshot v1–v3) e incluso in `state_hash()`.

### 2.2 `TextureHandle` (32 bit)
- Bit `31`: `overflow` (`0x8000_0000`)
- Bit `30`: `nearest` (`0x4000_0000`, `0 = linear`, `1 = nearest`)
- Bit `29..19`: `generation` (11 bit, `0..2047`) per protezione ABA su `unloadTexture` / `getTextureInfo`
- Bit `18..16`: `tier` (`0..3`)
- Bit `15..0`: `layer` (`0..65535`, layer `0` riservato)

### 2.3 `PrimitiveParams` (`f32[8]`)
- **Quad (`0`):** `[u0, v0, u1, v1, tintR, tintG, tintB, tintA]`
  - `[0,0,0,0]` sui primi 4 slot → rect `[0, 0, 1, 1]` (zero breaking change sui quad esistenti, supporta flip es. `(1,1,0,0)`).
  - `[0,0,0,0]` sugli ultimi 4 slot → tinta neutra `(1, 1, 1, 1)`; tinta nera opaca esplicita `(0, 0, 0, 1)` ha `tintA = 1.0 != 0` quindi non attiva la sentinella.
- **Gradient (`4`):** `[type, angle, stop0Pos, stop1Pos, stop0Rgb24, stop1Rgb24, stop0Alpha, stop1Alpha]`
  - RGB codificato come intero esatto `0..16_777_215` in `f32`; decodifica WGSL tramite `u32(round(clamp(packed, 0.0, 16777215.0)))` per evitare il bug IEEE-754 `+ 0.5` su `16777215.0`.
  - Se `stop0Alpha == 0.0 && stop1Alpha == 0.0`, entrambi valgono `1.0`.

---

## 3. Fasi di Lavoro (TDD Rigoroso)

1. **Step 1 — Visibilità (`SetVisible = 58`, `Hidden`, `renderMeta` bit 7):**
   - Test RED in Rust (`ring_buffer`, `command_processor`, `render_state`, `engine`) e TS (`ring-buffer`, `backpressure`, `entity-handle`, `hit-tester`, `cull-pass`, `light-groups`, `primitive-shaders`).
   - Implementazione Rust + rebuild WASM (`build:wasm` & `build:wasm:physics`) + `check-protocol-drift.sh` + implementazione TS/WGSL.
2. **Step 2 — `Quad` UV/Tint/Alpha & `Gradient` stop1 full RGB/RGBA:**
   - Test RED su `prim-params-schema`, `entity-handle`, `forward-pass` e `gradient.wgsl` / `quad.wgsl`.
   - Implementazione rispettando la singola inversione UV (`1.0 - in.uv.y` solo in `sampleTierOrWhiteLod`) e `dpdx`/`dpdy` uniformi in testa a `quad_shade`.
3. **Step 3 — `texSamplerNearest`, `TextureManager` 2.0, `GpuMipmapGenerator` & `sprite-atlas.ts`:**
   - Test RED per `sprite-atlas`, `mipmap-generator`, `texture-manager` (ciclo > 300 load/unload, ABA generation, `shrinkUnusedTiers`, `preserveAspect`, `mipmaps: true`, tiled/standalone, KTX2 direct), bind group layout a 10 entry (`@group(1)`).
   - Implementazione completa + `tsc --noEmit` + Vitest verde.
4. **Step 4 — Check GPU Harness & Verifica Live AMD Phoenix1:**
   - Nuovo modulo `ts/src/demo/sprite-checks.ts` richiamato in `primitives.ts` con cleanup rigoroso in `finally` (`unloadTexture` + `compact({ textures: true })`) per non alterare lo stato del tab `Lighting`.
   - Verifica live su AMD Phoenix1 (`chrome-devtools-gpu`) in `?mode=auto&bench`, `?mode=C&bench`, `?mode=A&bench` e `?physics&mode=B`; salvataggio evidenze in `docs/plans/assets/2026-12-13-p7/README.md`.
5. **Step 5 — Chiusura:**
   - Aggiornamento `CLAUDE.md`, `scripts/preflight.sh --full` (`exit 0`), review di branch, merge `--no-ff` su `master`, aggiornamento roadmap e memoria in `docs/handoff/claude-memory/`, `scripts/preflight.sh` finale su `master`.
