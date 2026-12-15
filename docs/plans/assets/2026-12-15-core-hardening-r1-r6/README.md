# Evidenza Hardening Core & Performance Batch (`R1`–`R6`)

**Branch:** `feat/core-hardening-r1-r6` (base `master @ 2e8cdcb`)  
**Hardware GPU:** AMD Phoenix1 (`amd / rdna-3, subgroups 32-64`, `2971×1776`, Linux Chrome `chrome-devtools-gpu`)  
**Autorità:** `hyperion-masterplan.md` — **0 deviazioni attive**

## 1. Riepilogo Interventi

- **`R2` (`be96fc1`):** `WorkerSupervisor` tick-aware (`w1Expected`, `w2Expected` legato a `document.visibilityState !== 'hidden'`), callback `onWorkerTimeout?: (workerId: 1 | 2) => void` in `HyperionConfig`, rimozione dei due ultimi `TODO(Phase 5)` in `ts/src/worker-bridge.ts`.
- **`R3` (`be96fc1`):** `powerPreference?: GPUPowerPreference` in `HyperionConfig` propagato a `acquireWebGpuDevice()` / `navigator.gpu.requestAdapter(...)` nei Modi A/B/C e pre-check Mode A.
- **`R5` (`be96fc1`):** `AudioManager.state: AudioContextState | 'uninitialized'`, guardia `suspend()` pre-gesture (`state !== 'running'`), unlock automatico su primo `pointerdown`/`keydown`/`touchstart`.
- **`R4` (`76b51f9`):** Rifiuto `light_type > 4` in `SetLightFlags` (Rust) + guard `kind > SPRITE` in `light-accum.wgsl`; supporto reale `bufferScale` `(0, 1]` (`scaledResolution`, `computeSdfRect`, `LightGroupsPass`, `OccluderSeedStage`, `LightAccumStage`, `LightingAPI`), rimozione `'bufferScale'` da `unsupportedLightingQuality()`; `orderLights()` zero-alloc con buffer scratch grow-only, insertion sort `<= 64` e stable 8-bit LSD radix sort `> 64`.
- **`R6` (`e260f7c`, `ce9ab75`, `a7d4f1c`):** `CommandType::CreateSegmentCollider = 59` (16 B LE `[ax, ay, bx, by]`) in `protocol/protocol.json`, `PendingCollider::from_segment_payload`, `ColliderBuilder::segment`, estensione retrocompatibile snapshot HSNP v4 (`shape_type == 3`), `EntityHandle.collider('segment', { ax, ay, bx, by, ... })` e `SUPERSEDES` in `backpressure.ts`.
- **`R1` (`d35abd1`):** `SDF_SEED_FORMAT = 'r8unorm'` (1 B/texel), `SDF_FORMAT = 'r32uint'` (4 B/texel bit-packed `(inside | valid<<1 | x<<2 | y<<17)` fino a 32767 px), shader dual-entry `fs_load`/`fs_step` in `sdf-jfa.wgsl` con distanza quadrata intera `u32`, `texture_2d<u32>` in `light-accum.wgsl`, e buffer scratch CPU grow-only in `SdfChainStage`, `OccluderSeedStage` e `LightAccumStage`.

## 2. Validazione (`scripts/preflight.sh --full`) — 16/16 gate PASS

Comando: `fnm exec --using=24 bash scripts/preflight.sh --full`

- **Rust (`hyperion-core`):**
  - nessuna feature: `148 passed` (103 lib + 45 integration, 1 ignored)
  - `--features physics-2d`: `294 passed` (168 lib + 126 integration, 1 ignored)
  - `--features dev-tools`: `167 passed` (117 lib + 50 integration, 1 ignored)
  - `--all-features`: `333 passed` (189 lib + 144 integration, 1 ignored)
- **Clippy (`--all-features --all-targets -- -D warnings`):** `0` warning
- **WASM release:** `core = 57,882 B` (`22,176 B` gzip, `49` export, `0` import), `physics = 729,531 B` (`292,207 B` gzip, `64` export, `0` import)
- **TypeScript:** `tsc --noEmit` exit `0`; `HYPERION_REQUIRE_REAL_WASM=1 npm test`: **138/138 file, 2546 passed | 7 skipped (2553)**
- **Packaging (`npm run build:lib && npm run test:pack-smoke`):** tarball `1,061,550 B`, `120` file, `tsc strict` + Node ESM dual-WASM + Vite build OK
- **WGSL Naga (`validate-wgsl-naga.mjs`):** `25/25 valid (naga)` (`15` base + `10` composti)
- **Protocol SSOT (`check-protocol-drift.sh`):** `MAX_COMMAND_TYPE=60, top=59, exports=76`

## 3. Confronto A/B GPU Live su AMD Phoenix1 (`?mode=B&bench`, tab `Lighting`, `2971×1776`, `sampleCount: 120`)

| Pass / Metrica | Pre-R1 Baseline (`rgba16float`) | Post-R1 (`r8unorm` seed + `r32uint` SDF) | Delta |
|---|---:|---:|---:|
| `scatter` | `0.004124 ms` | `0.004134 ms` | `+0.000 ms` |
| `cull` | `0.009827 ms` | `0.003488 ms` | `-0.006 ms` |
| `light-groups/seed` | `0.020455 ms` | **`0.008489 ms`** | **`-58.5%` (`2.41×`)** |
| `light-groups/sdf` | `4.380639 ms` | **`3.668740 ms`** | **`-0.712 ms` (`-16.25%`)** |
| `light-groups/accum` | `0.734190 ms` | `0.738521 ms` | `+0.004 ms` |
| `forward` | `1.013108 ms` | `0.973890 ms` | `-0.039 ms` |
| `fxaa-tonemap` | `1.014649 ms` | `0.966951 ms` | `-0.048 ms` |
| **Totale `frameTiming`** | `7.308978 ms` | **`6.476107 ms`** | **`-0.833 ms` (`-11.4%`)** |

- **Probe `bufferScale: 1.0` (`2971×1776`):** `engine.lighting.setQuality({ bufferScale: 1.0 })` scala il target lighting a piena risoluzione (`frameTiming: 21.652873 ms` su 9 sample) con **0** errori di validazione WebGPU e console pulita.

## 4. Verifica Harness Multi-Modo & Consumer Impacchettato (`P9`)

- `?mode=B&bench`: `Lighting` **`18/18 passed`**, tutte le `10` sezioni `0 failed` (`bad: []`).
- `?mode=A&bench`: `mode = "A"`, `Lighting` **`18/18 passed`**, `Rendering FX 7/7`, `Scene Graph 5/5`, `Audio 4/4`, `Particles 4/4`, `Lifecycle 6/6`, tutte le `10` sezioni `0 failed`.
- `?physics&mode=A`: `mode = "A"`, `wasmFeatures.physics2d = true`, `Physics 9/10 passed` (1 interattivo), `2D Twins 6/7`, `0` errori console.
- `?mode=C&bench`: `mode = "C"`, `Rendering FX 7/7 passed`, `Lighting 18/18 passed`, `0` errori console.
- `?mode=auto&bench`: risolto **`mode = "A"`**, `Lighting` **`18/18 passed`**, `0` errori console.
- **Consumer impacchettato (`P9`, `http://localhost:5174/`, `window.__smokeRun()`):** `crossOriginIsolated: true`, `mode: "A"`, `wasmHeapBytes: 1245184`, `gpuBufferBytes: 231748`, `physics2d: true`, **0 warning `Worker 1 heartbeat timeout`** (`R2`) e **0** errori runtime/WebGPU.
