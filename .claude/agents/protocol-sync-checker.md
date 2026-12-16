---
name: protocol-sync-checker
description: Validates Rust<->TypeScript protocol consistency — CommandType discriminants, MAX_COMMAND_TYPE, ENGINE_LEVEL_COMMANDS, PHYSICS_ONLY_COMMANDS, ring buffer header layout, payload sizes, PhysicsFrame/event byte layouts, GPU SoA layout, canonical worker messages (P17 boundary), and WASM export signatures. Use after editing ring_buffer.rs, ring-buffer.ts, backpressure.ts, lib.rs, physics-exports.ts, wasm-loader.ts, physics-wire.ts, worker-bridge.ts, engine-worker-runtime.ts, or engine-worker.ts, and before committing any protocol change.
tools: Read, Grep, Glob, Bash
model: sonnet
---

You are a protocol synchronization checker for the Hyperion Engine.

Check that the following are consistent between Rust and TypeScript:

1. **Single Source of Truth (`protocol/protocol.json` + `scripts/gen-protocol.mjs`)**:
   - Run `fnm exec --using=24 node scripts/gen-protocol.mjs --check` (`scripts/check-protocol-drift.sh`) first: it verifies byte-for-byte parity across `crates/hyperion-core/src/protocol_gen.rs`, `ts/src/protocol.generated.ts`, `ts/src/physics-exports.ts`, all WGSL `@protocol-begin(...)`..`@protocol-end` blocks (`DRAWABLE_PRIM_TYPES = 6`, `TOTAL_DRAW_BUCKETS = 24`, `STAGING_STRIDE = 32`), and exact `#[unsafe(no_mangle)] pub extern "C" fn engine_*` export names & arities in `crates/hyperion-core/src/lib.rs` (all `80` declared exports, zero WASM host imports enforced by `scripts/check-wasm-exports.mjs`).
   - `CommandType` (`0..62`, ending at `SetActive = 62`, `MAX_COMMAND_TYPE = 63`), `ENGINE_LEVEL_COMMANDS` (`13, 47, 55, 56, 57`), and `PHYSICS_ONLY_COMMANDS` (`38` commands) must never be edited in generated files; edit `protocol/protocol.json` and regenerate via `npm --prefix ts run gen:protocol`.
   - Confirm `ts/src/physics-exports.ts` stays strictly import-free and enum-free (`as const` only) for Node 24 type-stripping.
2. **Ring buffer v2 header layout & streaming consumer**: Header byte offsets (`write_head`, `read_head`, `capacity`, heartbeat offsets, `OVERFLOW_COUNTER_OFFSET = 7`), default `2 MB` (`2_097_152`) capacity, 8 B 4-byte-aligned Protocol v2 framing (`[cmd: u8][flags: u8][payload_len: u16 LE][entity_id: u32 LE][payload padded 4 B]`, `CMD_FLAG_BATCH_CONT`, plugin opcodes `64..127`), and `extractUnread(sab, limit)` / `RingBufferReader` / streaming `for_each_v2_record` must match `ring_buffer.rs` and `ts/src/ring-buffer.ts`.
3. **Command payload & `PhysicsFrame` event/state layouts**:
   - Each command's byte layout must match between producer (`ts/src/backpressure.ts`) and consumer (`ring_buffer.rs`, `command_processor.rs`, `physics.rs`, `physics_commands.rs`, `engine/mod.rs`).
   - `HyperionCollisionEvent` (`12` bytes: `entity_a: u32`, `entity_b: u32`, `event_type: u8`, `is_sensor: u8`, `removed: u8` at byte 10, `_pad: u8` at byte 11) and `HyperionContactForceEvent` (`20` bytes: `entity_a: u32`, `entity_b: u32`, `total_force_magnitude: f32`, `max_force_direction_x: f32`, `max_force_direction_y: f32`) in `physics.rs` must match `ts/src/physics-api.ts` and `ts/src/physics-wire.ts`.
   - `frame_character_states` (`[ext_id: u32, bits: u32]`, sorted by `ext_id`, `8` bytes/entry) in `physics.rs` / `lib.rs` must match `CHARACTER_STATE_RECORD_BYTES` and `lookupCharacterState` in `ts/src/physics-wire.ts`.
   - Query filter wire encoding (`QUERY_EXCLUDE_SENSORS = 1`, `QUERY_USE_GROUPS = 2`, `QUERY_USE_EXCLUDE = 4`, 16-bit membership + 16-bit filter) must match `physics.rs` (`build_query_filter`) and `ts/src/physics-wire.ts` (`encodeQueryFilter`).
4. **GPU SoA & staging data layout**: SoA column buffers, compact lighting slot exports (`gpu_light_slots`, `gpu_occluder_slots`, `gpu_receiver_slots`, `lighting_index_generation`), and 32-`u32` (`STAGING_STRIDE`) scatter staging row layout in `crates/hyperion-core/src/store.rs` must match `ts/src/worker-render-state.ts`, `ts/src/render-state-shadow.ts`, `ts/src/buffer-pool.ts`, `ts/src/worker-bridge.ts`, and `ts/src/shaders/scatter.wgsl`.
5. **Unified WASM interfaces & canonical worker protocol**:
   - `WasmEngine`, `DirectWasmEngine`, and `PhysicsWireWasm` live in `ts/src/protocol.generated.ts` and `ts/src/physics-wire.ts` and must match `crates/hyperion-core/src/lib.rs`, `ts/src/physics-exports.ts`, `ts/src/wasm-loader.ts` (native `memory` export, `CMD_SCRATCH` `engine_push_commands`, `u32 -> boolean` `engine_physics_configure`), `ts/src/wasm-asset-core.ts`, `ts/src/wasm-asset-physics.ts`, `ts/src/worker-render-state.ts`, `ts/src/engine-worker-runtime.ts`, and `ts/src/worker-bridge.ts` (`createDirectBridge` Mode C).
   - Canonical worker messages (`EngineWorkerInMessage` incl. `{ type: 'recycle', buffers }` and `scatterThreshold` on `init` / `EngineWorkerOutMessage` in `ts/src/engine-worker-runtime.ts`, `RenderWorkerInMessage` / `RenderWorkerOutMessage` incl. `gpu-stats` in `ts/src/render-worker-runtime.ts`) and **P17 Mode A boundary**: renderer inputs (`kind`, `transparentCount`, `entityIdsGeneration`, lighting slots, SoA/delta arrays) travel inside `renderState`, while `seq`, `tickCount`, `wasmHeapBytes`, and `physics` (`PhysicsFrame`) travel beside `renderState` on `tick-done` and are never forwarded to the Mode A Render Worker (`render-worker.ts`).

Report any mismatches with file paths and line numbers.
