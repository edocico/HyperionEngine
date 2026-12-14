# Piano Operativo `P3` — `HyperionStore`, Ottimizzazione CPU/RAM, HSNP v4 & Modularizzazione Core Rust

**Data:** 2026-12-14  
**Stato:** **Completato** (`master` @ `2cd8ab1`, 2026-12-14; evidenze in [assets/2026-12-14-p3/README.md](file:///home/edoardo/Code/HyperionEngine/docs/plans/assets/2026-12-14-p3/README.md))  
**Prerequisito:** `P2` completato (`P4` completato @ `3405832`)  
**Autorità:** `hyperion-masterplan.md` — nessuna nuova deviazione introdotta da `P3` (resta attiva la sola `P8a` temporanea fino a `P8b`)

## Obiettivi Tecnici Verificati

1. **Sostituzione di `hecs` (`0.11`) + `RenderState` con `HyperionStore`:**
   - Unico storage SoA denso indicizzato per `slot: u32` con swap-remove `O(1)`.
   - **6 colonne GPU esposte direttamente a WASM:** `gpu_transforms` (16 `f32`), `gpu_bounds` (4 `f32`: `[wx, wy, wz, radius]`), `gpu_render_meta` (2 `u32`), `gpu_tex_indices` (1 `u32`), `gpu_prim_params` (8 `f32`), `gpu_entity_ids` (1 `u32`).
   - Rimozione totale di `hecs`, `hashbrown`, `foldhash`, `spin` da `crates/hyperion-core/Cargo.toml`.
2. **Eliminazione percorsi morti e colli di bottiglia `O(N)` / allocazioni per-frame:**
   - Rimozione di `RenderState::matrices`, `collect()`, `collect_gpu()`, `gpu_depths`, `LocalMatrix`, `Children` (132 B), `OverflowChildren`, `mark_post_system_dirty` (3 passaggi `O(N)`/`O(depth*N)`), e degli export WASM morti `engine_render_state_{count,ptr,f32_len}` e `engine_gpu_depths_{ptr,f32_len}`.
   - Rimozione del **Format 0** compresso nello staging scatter e in `ts/src/shaders/scatter.wgsl`: sempre **Format 1** (`gpu_transforms` già in world space, `STAGING_STRIDE = 32 u32`).
   - Rimozione delle allocazioni `HashMap` per-frame in `Engine::update` / `propagate_transforms` e riutilizzo completo di `staging_cache`, `staging_indices_cache` e buffer scratch gerarchici.
   - Sistemi `velocity_system`, `transform_and_propagate`, `update_bounding_radii` e `collect_and_cache_dirty` interamente **dirty-driven** (scansione a parole `u64::trailing_zeros()`, fast-path `O(1)` per `nonzero_velocity_count == 0` e `parented_count == 0`, `transparent_count` incrementale `O(1)`, lista compatta `gpu_light_slots` `O(L)`).
3. **Physics bridge disaccoppiato:**
   - Spostamento di `body_handles`, `collider_handles`, `pending_bodies`, `pending_colliders` (`BTreeMap<u32, ...>`) in `HyperionPhysicsWorld`, eliminazione di entrambi i `hecs::CommandBuffer` in `physics_sync_pre`.
   - Follow-up P2/P3: `set_next_kinematic_rotation` in `physics_sync_pre` Pass 2b e Pass 3 (+ mirror rotazione Z su entità 3D in Pass 2b).
   - Spostamento integrale dei comandi fisici da `command_processor.rs` a `physics_commands.rs`.
4. **HSNP v4 (`SNAPSHOT_VERSION = 4`) & TLV `1..=22`:**
   - **Bit `21` assegnato a `BoundsOverride`** (`Hidden` occupa già il bit `20` da `P7`).
   - Retro-compatibilità completa in lettura per v1, v2 e v3 (incluso skip sicuro 64 B di bit 13 `LocalMatrix` su qualunque allineamento, rigetto `Children.count > 32`, lettura CC fisica v2/v3 a 26 B).
   - Novità HSNP v4: entità ordinate per `ext_id` crescente, bit 21 `BoundsOverride`, sezione fisica v4 con `up: [f32; 2]` + `up_explicit: u8` per character controller (35 B/CC), trailer v4 da 57 B (`40 B` + `ambient_light` 16 B + `lighting_backend` 1 B), validazione `.is_finite()` / `accumulator >= 0.0` / `lighting_backend <= 2` / `ext_id <= MAX_EXTERNAL_ID`, reset completo di stato non serializzato (`dropped_command_bytes`, `debug_render_enabled`, `debug_lines`) e `refill_character_states()`.
   - Allineamento `engine/debug.rs` e `ts/src/debug/tlv-parser.ts` ai tipi `1..=22` (`16=Transform2D`, `17=Depth`, `18=Transparent`, `19=OverflowChildren`, `20=LightFlags`, `21=Hidden`, `22=BoundsOverride`) con validazione lunghezze.
5. **Modularizzazione Rust core:**
   - Nuovi moduli: `dirty_tracker.rs`, `entity_map.rs`, `store.rs`, `engine/{mod.rs,snapshot.rs,state_hash.rs,debug.rs}`.
   - Rimozione di `render_state.rs` e `engine.rs` monolitico.

## Criteri di Uscita

- `cargo tree -p hyperion-core --no-default-features` privo di `hecs`, `hashbrown`, `foldhash`, `spin`.
- `scripts/preflight.sh --full` verde (`--no-default-features`, `--features physics-2d`, `--features dev-tools`, `--all-features`, Clippy 0 warning, riduzione dimensioni WASM core e physics verificata, Naga `25/25`, Vitest `HYPERION_REQUIRE_REAL_WASM=1`).
- Benchmark 100.000 entità prima/dopo registrato in `docs/plans/assets/2026-12-14-p3/README.md`.
- Verifica GPU live AMD Phoenix1 verde su `?mode=auto&bench`, `?mode=C&bench`, `?mode=A&bench`, `?physics&mode=B`.

## Esito Verificato (`master` @ `2cd8ab1`)

- **Zero nuove deviazioni da `hyperion-masterplan.md`** (resta attiva la sola deviazione temporanea `P8a` Mode B default fino a `P8b`).
- **`cargo tree -p hyperion-core --no-default-features`:** zero `hecs`, `hashbrown`, `foldhash`, `spin` (`15` pacchetti totali su `wasm32-unknown-unknown`).
- **Riduzione binari WASM release:** Core `206.92 kB -> 56.25 kB` raw (**-72.8%**) / `71.97 kB -> 21.77 kB` gzip (**-69.5%**, Vite `21.98 kB`); Physics `894.50 kB -> 726.32 kB` raw (**-18.8%**) / `345.42 kB -> 288.18 kB` gzip (**-16.2%**, Vite `289.43 kB`); export `core=45`, `physics=60`.
- **Benchmark 100k `--release` (`bench_100k`):** spawn `68.984 -> 12.428 ms` (**5.55×**), static `3.454 -> 0.000 ms` (< 1 µs), moving10 `5.842 -> 0.547 ms` (**10.68×**), gerarchia `33.283 -> 0.461 ms` (**72.20×**), RSS `-38.2%` .. `-51.4%`.
- **Suite automatiche (`scripts/preflight.sh --full`):** 15/15 PASS (`97/142`, `160/286`, `110/160`, `179/323` Rust; Clippy `0` warning; Vitest `131` file `2455+7` real-WASM; Naga `25/25`; sync protocollo `MAX_COMMAND_TYPE=59, top=58`).
- **Verifica WebGPU live AMD Phoenix1 (`amd / rdna-3`):** `?mode=auto&bench` **72/79**, `?mode=C&bench` **73/79** (`2D Twins 7/7`), `?mode=A&bench` **17/79**, `?physics&mode=B` **81/89** (`Physics 9/10`), `0` falliti e `0` errori WebGPU/JS.
