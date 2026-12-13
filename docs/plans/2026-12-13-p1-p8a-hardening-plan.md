# Piano Operativo — Milestone 3: Hardening `P1` (`L3-4` A2) e Default Mode B (`P8a`)

**Data:** 2026-12-13  
**Base:** `master` @ `bca904c`  
**Branch di lavoro:** `feat/p1-p8a-hardening`

> **DEVIAZIONE TEMPORANEA ESPLICITA DA `hyperion-masterplan.md`:**  
> `hyperion-masterplan.md` (righe 45, 114–116) definisce Mode A (`FullIsolation`) come modalita primaria / predefinita per browser con SharedArrayBuffer + OffscreenCanvas + WebGPU in worker. Come approvato in roadmap (`P8a`), questo intervento imposta **temporaneamente** Mode B (`PartialIsolation`) come valore predefinito di `selectExecutionMode()` (`'auto'`) fino al completamento del worker lifecycle e ring-buffer hardening in `P8b`. Mode A resta pienamente selezionabile e verificato tramite `preferredMode: 'A'` (o `?mode=A` nell'harness). Questa deviazione va dichiarata per prima in `CLAUDE.md` e nella relazione finale all'owner.

---

## Obiettivo e Perimetro

Chiudere i bug ad alto rischio di affidabilita e sicurezza della codebase identificati in `P1` e `P8a` della roadmap architetturale (`docs/plans/2026-12-07-post-round-architectural-roadmap.md`), includendo la decisione approvata `L3-4` (**Opzione A / Variante A2**: coalescenza additiva lato TypeScript in `PrioritizedCommandQueue`).

**Elementi di `P1` gia chiusi nello Step 9 (`1931806`, fuori perimetro):**
1. Guard `dt.is_finite() && dt > 0.0` in `Engine::update` (`crates/hyperion-core/src/engine.rs`).
2. Clamp `>= 1` su resize/render target (`scene-hdr`, `forward-pass.ts`, `selection-seed-pass.ts`, `render-worker-runtime.ts`).

**Metodo:** TDD stretto (`RED` -> `GREEN` con argomento di mutazione), verifica WGSL via `naga`, verifica live WebGPU su AMD Phoenix1 tramite `chrome-devtools-gpu`, validazione completa via `scripts/preflight.sh --full`, merge `--no-ff` su `master`.

---

## Task Pianificati

### Task 1 — Rust FFI safety, rimozione `static mut` fisica, hygiene workspace e `LICENSE`
- Aggiungere `LICENSE` (MIT) nella root del repository (allineato a `Cargo.toml`).
- Escludere gli spike non attivi dal workspace in `Cargo.toml`: `members = ["crates/hyperion-core"]`, `exclude = ["crates/loro-spike", "crates/rapier-spike"]`, rigenerando `Cargo.lock`.
- `crates/hyperion-core/src/lib.rs`:
  - Sostituire `addr_of_mut!(ENGINE).write(Some(Engine::new()))` con assegnamento ordinario in `engine_init()`.
  - Aggiungere null/len/checked-multiplication guards a `engine_debug_list_entities`, `engine_debug_get_components`, `engine_debug_generate_lines`.
  - Rimuovere export/static morti con zero caller (`static mut RING_BUFFER`, `engine_attach_ring_buffer`, `pub fn add`).
- `crates/hyperion-core/src/physics.rs`, `engine.rs`, `lib.rs`:
  - Spostare `RAYCAST_RESULT` e `OVERLAP_RESULTS` da `static mut` globali dentro `HyperionPhysicsWorld`, esponendo i puntatori via `&Engine` / `HyperionPhysicsWorld` in `lib.rs` (preservando i nomi/firme C-ABI e la coerenza su `reset()`).
- Verifica: matrice Cargo (`default`, `physics-2d`, `dev-tools`, `--all-features`), `cargo clippy --all-features --all-targets -- -D warnings`, rebuild WASM release (standard + physics) + `check:wasm-exports`.

### Task 2 — `L3-4`: Coalescenza additiva `MoveCharacter` (Variante A2)
- `ts/src/backpressure.ts`:
  - Estrarre `MoveCharacter` (opcode `46`) da una caduta generica in coda quando due `MoveCharacter` consecutivi/pendenti sullo stesso `entityId` coesistono in `PrioritizedCommandQueue`: sommare i delta `[dx, dy]` (`Float32Array`) anziche duplicare pacchetti o sovrascrivere il delta precedente.
  - Ignorare delta non finiti (`!Number.isFinite(dx) || !Number.isFinite(dy)`).
  - Aggiornare `SUPERSEDES` per `MoveCharacter` dove semanticamente corretto (preservando l'ordine relativo rispetto a `CreateCharacterController` e `DestroyCharacterController`, e verificando parita col modello di accumulazione Rust in `physics_commands.rs`).

### Task 3 — `P8a` Mode B default, guard Mode A SAB, `detectSizedBindingArrays` async e guard `GameLoop.tickFn`
- `ts/src/capabilities.ts`:
  - `selectExecutionMode(caps)` restituisce `ExecutionMode.PartialIsolation` (Mode B) su scelta automatica quando disponibile, documentando la deviazione temporanea `P8a`.
  - Trasformare `detectSizedBindingArrays(device)` in `async` usando `device.pushErrorScope('validation')` + compilazione shader WGSL minima + `popErrorScope()`, restituendo `false` senza generare uncaptured validation errors.
- `ts/src/hyperion.ts` e `ts/src/demo/preferred-mode.ts`:
  - Aggiungere guard esplicita `caps.sharedArrayBuffer && caps.offscreenCanvas` sul ramo `mode === ExecutionMode.FullIsolation` in `hyperion.ts` con fallback sicuro.
  - Allineare commento/documentazione `preferred-mode.ts`.
- `ts/src/game-loop.ts`:
  - Proteggere `this.tickFn(dt)` con `try/catch`, notificando `onError` (se presente) e fermando il loop dopo `MAX_CONSECUTIVE_HOOK_FAILURES` fallimenti consecutivi, analogamente a `runHooks`.

### Task 4 — `TextureManager` deduplicazione `inFlight` / `mipLevelCount: 1` e parser dimensioni immagini pure-TS
- `ts/src/texture-manager.ts`:
  - Introdurre deduplicazione `inFlight: Map<string, Promise<...>>` per richieste concorrenti sullo stesso URL (`loadTexture` / `loadTextureWithPriority`).
  - Specificare esplicitamente `mipLevelCount: 1` sulle chiamate `createTexture(...)` per tier/overflow senza mipmap.
- `ts/src/asset-pipeline/image-dimensions.ts` e `scanner.ts`:
  - Sostituire `require('image-size')` rotto in `scanner.ts` con un parser binario pure-TypeScript zero-dipendenze (PNG, JPEG, WebP, GIF, KTX2) costruito ad-hoc.

### Task 5 — WGSL (`bloom.wgsl`, `particle-simulate.wgsl`) e tracking emitter zero-alloc
- `ts/src/shaders/bloom.wgsl`:
  - Correggere `fxaaComposite` sostituendo i campioni cardinali e la formula rotta di `dir` con i 4 campioni diagonali `rgbNW/NE/SW/SE` e la direzione Lottes corretta allineata a `fxaa-tonemap.wgsl`.
- `ts/src/shaders/particle-simulate.wgsl` e `ts/src/particle-system.ts`:
  - Eliminare la race condition in fase `spawn` utilizzando `atomicAdd` `O(1)` sul contatore vivo/allocazione invece della scansione lineare non atomica; in `ParticleSystem.update()` azzerare soltanto `counter[0]` senza sovrascrivere i contatori/indici gestiti su GPU.
- `ts/src/particle-system.ts` e `ts/src/renderer.ts`:
  - Eliminare l'allocazione per-frame `new Map()` su tutte le entita in `renderer.ts`, mantenendo un tracciamento `O(tracked)` dedicato ai soli emitter registrati/attivi in `ParticleSystem`.

### Task 6 — Archiviazione shader morti, script protocol-drift unificato, Naga completo e CI
- Spostare `ts/src/shaders/basic-binding-array.wgsl` e `ts/src/shaders/prefix-sum.wgsl` in `docs/shaders-archive/`.
- Estrarre `scripts/check-protocol-drift.sh` riusato sia da `.claude/hooks/guard-protocol-drift.sh` sia da `scripts/preflight.sh`.
- Estendere `scripts/validate-wgsl-naga.mjs` e `scripts/preflight.sh` per validare con `naga` tutti gli shader WGSL attivi **e** composti (incluso `cull.wgsl` / shader composti generati dal test di dump) piu `vite build`.
- Aggiungere `.github/workflows/ci.yml` per eseguire la validazione in CI e aggiornare `.claude/agents/wgsl-validator.md` e `.claude/agents/claude-md-auditor.md`.

### Task 7 — Verifica WebGPU reale su AMD Phoenix1 (`chrome-devtools-gpu`)
- Eseguire l'harness reale su adapter hardware `amd / rdna-3` (`?mode=auto&bench`, `?mode=C&bench`, `?mode=A&bench`, `?physics&mode=B`), verificando `mode === 'B'` su `auto`, `detectSizedBindingArrays` `supported: false` con 0 validation errors, e tutti i passaggi/pending/fps attesi.
- Salvare evidenze in `docs/plans/assets/2026-12-13-p1-p8a/README.md` (senza path locali).

### Task 8 — Chiusura, `CLAUDE.md`, `preflight --full` e merge `--no-ff` su `master`
- Aggiornare `CLAUDE.md` (deviazione `P8a` per prima, conteggi misurati, rimozione export/static morti, `MoveCharacter` coalescenza additiva, stato roadmap).
- Eseguire `fnm exec --using=24 bash scripts/preflight.sh --full` con exit 0.
- Merge `--no-ff` in `master`, aggiornare roadmap e `docs/handoff/claude-memory/MEMORY.md`, rieseguire `preflight.sh` su `master` e committare.
