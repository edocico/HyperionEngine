# Milestone `C6` — Evidenza di Verifica: Fisica 2D 2.0 (Rapier2D Completo, Performance & `physics-lite`)

- **Branch:** `feat/c6-physics-2-lite` (da `master @ 24c18ab`)
- **Piano esecutivo:** [`docs/plans/2026-12-19-c6-physics-2-lite-plan.md`](../../2026-12-19-c6-physics-2-lite-plan.md)
- **Roadmap:** [`docs/plans/2026-12-15-competitive-readiness-roadmap.md`](../../2026-12-15-competitive-readiness-roadmap.md)
- **Data:** 2026-12-19
- **Hardware GPU verificato:** Apple Silicon / Metal (`apple / metal-3 / 0x0000, subgroups 32-32`) via `chrome-devtools-gpu`

---

## Allineamento a `hyperion-masterplan.md` e Deviazioni Approvate

- **Nessuna nuova deviazione** introdotta in `C6`. Restano preservate le 5 deviazioni già approvate dal proprietario (`5A` WebGPU-Only, `2` Protocollo Binario v2, `1` spawn default `'2d'`, `3` architettura texture ibrida 2-corsie, `4` estensibilità grafica dual-level Mode A con rimozione di `"set-debug-overlay"`).
- **Scelta tecnica `enhanced-determinism` vs `simd-stable` (Opzione A):** `parry2d 0.29.0` emette un `compile_error!` esplicito quando `simd-stable` ed `enhanced-determinism` sono attive insieme (e Cargo unifica le feature con `--all-features`). Per preservare accelerazione WASM SIMD128 e compatibilità `--all-features`, `enhanced-determinism` è stato rimosso da `crates/hyperion-core/Cargo.toml`; il determinismo cross-run resta garantito da staging `BTreeMap` e da `verify_determinism.rs`.

---

## Commit della Milestone (`C6.1`–`C6.5`)

| Sotto-fase | Commit | Descrizione |
|---|---|---|
| `C6.1` | `35109b0` | `perf(c6): fisica Rust zero-alloc, fast-path awake/kinematic, O(1) despawn/staging e query 0-tick` |
| `C6.2` | `f528efd` | `feat(c6): Rapier2D 2.0 completo (corpi, multi-collider/forme, PhysicsHooks, eventi dettagliati, query, joint e character 2.0)` |
| `C6.3` | `410e7a7` | `feat(c6): profilo physics-lite in Rust/WASM con spatial hash, AABB/Circle/OBB SAT e parita API` |
| `C6.4` | `5a9b4ac` | `test(c6): suite integrazione fisica 2.0/lite e 4 check GPU live` |
| `C6.4` fix | `64b781a` | `fix(c6): sincronizza waitTicks su engine.stats.tickCount nei check GPU live` |

*(Il commit `docs(c6)` chiude la documentazione e questa evidenza.)*

---

## Dimensioni WASM (Release + `wasm-opt`) e Contratti ABI

| Build | File | Raw | Gzip | Gate | Export | Import | `backend_kind` |
|---|---|---:|---:|---|---:|---:|---:|
| `core` | `ts/wasm/hyperion_core.wasm` | `133,398 B` (`130 KiB`) | `49,081 B` (`47.93 KiB`) | `< 200 KB` (PASS) | `68` | `0` | `0` |
| `physics-lite` | `ts/wasm-physics/lite/hyperion_core.wasm` | `219,706 B` (`214.56 KiB`) | `83,768 B` (`81.80 KiB`) | `<= 95 KiB` (PASS, margine `13.20 KiB`) | `97` | `0` | `1` |
| `delta` (`lite - core`) | — | `+86,308 B` | `+34,687 B` (`+33.87 KiB`) | `<= 40 KiB` (PASS, margine `6.13 KiB`) | `+29` | `0` | — |
| `physics-2d` | `ts/wasm-physics/hyperion_core.wasm` | `1,001,371 B` (`977.90 KiB`) | `392,337 B` (`383.14 KiB`) | `< 400 KiB` (PASS, margine `16.86 KiB`) | `97` | `0` | `2` |

### Ottimizzazione dimensionale di `physics-lite`
Eliminando le istanziazioni di `BTreeMap`/`BTreeSet` a favore di `Vec<LiteEntry>` ordinati, spatial hash linked-list fisso (`[u32; 512]`), `Vec<PairState>` e `PolyBuf` su stack (max 16 vertici), il binario `physics-lite` è sceso da `274,982 B` raw / `101,468 B` gzip (`99.09 KiB`, delta `51.85 KiB`) a **`219,706 B` raw / `83,768 B` gzip (`81.80 KiB`, delta `33.87 KiB`)**, mantenendo piena parità ABI (`12 B` collision, `20 B` force, `36 B` detailed contact + delimiter, `8 B` character state, `16 B` character detail, tutte le 10 query e `body_state`).

---

## Benchmark Performance `C6.1` (`c61_bench_10k`, `--release`)

- Scenario: `10,000` corpi (`9,000` static + `500` kinematic + `500` awake dynamic), `20` tick.
- Risultato misurato: **`20 ticks = 7.56 ms` (`0.38 ms/tick`)**.

---

## Suite di Validazione (`scripts/preflight.sh --full`, 20/20 PASS)

| Verifica | Risultato misurato |
|---|---|
| Rust default (no features) | `137` lib + `53` integrazione = **`190` passed** (`1` ignored: `bench_100k`) |
| Rust `physics-lite` | `137` lib + `58` integrazione (`verify_physics_lite`: `5/5`) = **`195` passed** (`1` ignored: `bench_100k`) |
| Rust `physics-2d` | `211` lib + `154` integrazione (`verify_physics`: `90`) = **`365` passed** (`2` ignored: `bench_100k`, `c61_bench_10k`) |
| Rust `dev-tools` | `139` lib + `53` integrazione = **`192` passed** (`1` ignored: `bench_100k`) |
| Rust `--all-features` | `214` lib + `166` integrazione (`verify_physics`: `98`, `verify_determinism`: `4`) = **`380` passed** (`2` ignored) |
| Clippy (`physics-lite` & `--all-features --all-targets -D warnings`) | **`0` warning** |
| TypeScript `tsc --noEmit` | **PASS** |
| Vitest (`HYPERION_REQUIRE_REAL_WASM=1`) | **`161/161` file**, **`2,866 passed | 7 skipped (2,873)`** |
| Packaging (`build:lib` + `test:pack-smoke`) | `ok: true`, tarball **`1,447,017 B`**, **`146` file**, tutti e 3 i `.wasm` (`core`, `physics-lite`, `physics`) + `basis_transcoder` in `consumerDistAssets` |
| WGSL Naga | **`31/31 valid (naga)`** |
| Protocollo SSOT (`scripts/check-protocol-drift.sh`) | **`MAX_COMMAND_TYPE=149, top=148, exports=102`** (`PHYSICS_ONLY_COMMANDS=53`, `PHYSICS_EXPORTS=26`) |

---

## Verifica GPU Live su Apple Metal-3 (`chrome-devtools-gpu`)

Adapter su tutti e 6 gli URL: `apple / metal-3 / 0x0000, subgroups 32-32`.  
Errori WebGPU / `LeakDetector`: **`0`**.  
`window.__viteWsCloses`: **`[]`** su tutti i 6 URL.  
Unico `404` verificato via `list_network_requests`: `http://localhost:5173/favicon.ico`.

| URL | Mode effettivo | `physicsBackend` | Pass | Skip | Pending | Fail | Note |
|---|---|---|---:|---:|---:|---:|---|
| `?mode=B&bench` | `B` | `none` | `100` | `2` | `4` | **`0`** | Primitives `26/27` (`1` skip), 2D Twins `6/7` (`1` skip), Input `2/6` (`4` ⏳) |
| `?mode=C&bench` | `C` | `none` | `101` | `1` | `4` | **`0`** | Primitives `26/27` (`1` skip), 2D Twins `7/7`, Input `2/6` (`4` ⏳) |
| `?mode=A&bench` | `A` | `none` | `100` | `2` | `4` | **`0`** | Tutti i 10 tab verdi, `0` errori render worker |
| `?mode=auto&bench` | `A` | `none` | `100` | `2` | `4` | **`0`** | Auto-selezione Mode A confermata su macOS |
| `?physics&mode=B` | `B` | `2d` | `113` | `3` | `4` | **`0`** | Physics **`13/14 passed · 1 skipped`** (`Physics debug lines` su release WASM) |
| `?physics&mode=A` | `A` | `2d` | `113` | `3` | `4` | **`0`** | Physics **`13/14 passed · 1 skipped`** (CPU-side + render worker) |

### Dettaglio dei 4 nuovi check live `C6:` (`ts/src/demo/c6-physics-checks.ts`)

| Check | `?physics&mode=B` | `?physics&mode=A` |
|---|---|---|
| `C6: Multi-collider, ConvexPolygon & one-way/conveyor hooks` | `✓` `convexHit=1, oneWay max=2.53 final=0.59, convDx=7.25` | `✓` `convexHit=1, oneWay max=2.53 final=0.59, convDx=7.16` |
| `C6: Breakable joint, Distance/PinSlot & detailed contacts` | `✓` `broken=1(j=1,imp=0.16), pinSlot=true, detailed=1, delim=true` | `✓` `broken=1(j=1,imp=0.16), pinSlot=true, detailed=1, delim=true` |
| `C6: Extended spatial queries (raycastAll/castShape/projectPoint/distance)` | `✓` `all=3, dyn=1, cast=442, dOut=2.00, ov=2` | `✓` `all=3, dyn=1, cast=442, dOut=2.00, ov=2` |
| `C6: Character 2.0 impulses, bodyState & 32-bit groups` | `✓` `boxX=13.01, vx=67.38, cols=1, ghostY=-0.91` | `✓` `boxX=13.68, vx=67.38, cols=1, ghostY=-1.01` |

*Nota bug trovato e risolto durante il primo passaggio GPU (`64b781a`):* `waitTicks()` in `c6-physics-checks.ts` contava le invocazioni di `postTick` (120 Hz su display ProMotion) invece dei tick fisici WASM effettivi (`engine.stats.tickCount`, 60 Hz), troncando l'attesa della palla one-way all'apice (`2.47`) e della palla su gruppi 32-bit disgiunti a `y=0.13`. Riallineato a `engine.stats.tickCount` sul modello di `ts/src/demo/physics.ts`.
