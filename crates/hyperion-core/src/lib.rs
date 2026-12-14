use std::ptr::addr_of_mut;

use wasm_bindgen::prelude::*;

pub mod command_processor;
pub mod components;
pub mod dirty_tracker;
pub mod engine;
pub mod entity_map;
#[cfg(feature = "physics-2d")]
pub mod physics;
/// Re-export of the Rapier2D types the physics API exposes, so integration
/// tests and downstream crates can name them without adding their own
/// dependency (and risking a version skew).
#[cfg(feature = "physics-2d")]
pub use rapier2d;
#[cfg(feature = "physics-2d")]
pub mod physics_commands;
pub mod render_state;
pub mod ring_buffer;
pub mod store;
pub mod systems;

use engine::Engine;

static mut ENGINE: Option<Engine> = None;

/// Initialize the engine. Called once from the Worker.
#[wasm_bindgen]
pub fn engine_init() {
    // SAFETY: wasm32 is single-threaded; no concurrent access.
    unsafe {
        *addr_of_mut!(ENGINE) = Some(Engine::new());
    }
}

/// Push raw command bytes into the engine.
///
/// The Worker extracts unread bytes from the SharedArrayBuffer ring buffer
/// and passes them here. wasm-bindgen handles the `&[u8]` → WASM memory
/// copy automatically.
///
/// Call this BEFORE `engine_update()` each frame.
#[wasm_bindgen]
pub fn engine_push_commands(data: &[u8]) {
    let parsed = ring_buffer::parse_commands_checked(data);
    // SAFETY: wasm32 is single-threaded; no concurrent access.
    unsafe {
        if let Some(ref mut engine) = *addr_of_mut!(ENGINE) {
            if parsed.dropped_bytes > 0 {
                engine.note_dropped_command_bytes(parsed.dropped_bytes);
            }
            engine.process_commands(&parsed.commands);
        }
    }
}

/// Total command bytes discarded because of an unknown opcode.
///
/// An unknown opcode cannot be framed, so the rest of that batch is lost —
/// silently, before the 2026-07 audit. A non-zero value here almost always
/// means the TypeScript `CommandType` table is ahead of the WASM build.
#[wasm_bindgen]
pub fn engine_dropped_command_bytes() -> u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.dropped_command_bytes())
    }
}

/// Commands rejected because their external entity id, or the render
/// primitive they set, was out of range.
#[wasm_bindgen]
pub fn engine_rejected_command_count() -> u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.rejected_command_count())
    }
}

/// Run one frame update. `dt` is seconds since last frame.
/// Runs physics ticks, recomputes transforms, and collects render state.
///
/// Call `engine_push_commands()` first if there are commands to process.
#[wasm_bindgen]
pub fn engine_update(dt: f32) {
    // SAFETY: wasm32 is single-threaded; no concurrent access.
    unsafe {
        if let Some(ref mut engine) = *addr_of_mut!(ENGINE) {
            engine.update(dt);
        }
    }
}

/// Returns the number of fixed ticks elapsed.
#[wasm_bindgen]
pub fn engine_tick_count() -> u64 {
    // SAFETY: wasm32 is single-threaded.
    unsafe { (*addr_of_mut!(ENGINE)).as_ref().map_or(0, |e| e.tick_count()) }
}

/// Returns the number of active entities with render data.
#[wasm_bindgen]
pub fn engine_render_state_count() -> u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.render_state.count())
    }
}

/// Returns a pointer to the model matrix buffer in WASM linear memory.
/// The buffer contains `engine_render_state_count() * 16` f32 values
/// (each matrix is 16 floats, column-major).
///
/// The pointer is valid until the next call to `engine_update()`.
#[wasm_bindgen]
pub fn engine_render_state_ptr() -> *const f32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(std::ptr::null(), |e| e.render_state.as_ptr())
    }
}

/// Returns total f32 count in render state (count * 16).
#[wasm_bindgen]
pub fn engine_render_state_f32_len() -> u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.render_state.f32_len())
    }
}

/// Pointer to the transforms buffer (16 f32 per entity, mat4x4).
#[wasm_bindgen]
pub fn engine_gpu_transforms_ptr() -> *const f32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(std::ptr::null(), |e| e.render_state.gpu_transforms_ptr())
    }
}

/// Number of f32 values in the transforms buffer.
#[wasm_bindgen]
pub fn engine_gpu_transforms_f32_len() -> u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.render_state.gpu_transforms_f32_len())
    }
}

/// Pointer to the bounds buffer (4 f32 per entity: xyz + radius).
#[wasm_bindgen]
pub fn engine_gpu_bounds_ptr() -> *const f32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(std::ptr::null(), |e| e.render_state.gpu_bounds_ptr())
    }
}

/// Number of f32 values in the bounds buffer.
#[wasm_bindgen]
pub fn engine_gpu_bounds_f32_len() -> u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.render_state.gpu_bounds_f32_len())
    }
}

/// Pointer to the render meta buffer (2 u32 per entity: meshHandle + renderPrimitive).
#[wasm_bindgen]
pub fn engine_gpu_render_meta_ptr() -> *const u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(std::ptr::null(), |e| e.render_state.gpu_render_meta_ptr())
    }
}

/// Number of u32 values in the render meta buffer.
#[wasm_bindgen]
pub fn engine_gpu_render_meta_len() -> u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.render_state.gpu_render_meta_len())
    }
}

/// Number of entities in the GPU data buffer.
#[wasm_bindgen]
pub fn engine_gpu_entity_count() -> u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.render_state.gpu_entity_count())
    }
}

/// Pointer to the texture layer indices buffer (one u32 per entity).
/// Indices are parallel to the other SoA GPU buffers — index i here
/// corresponds to entity i in the transforms/bounds/renderMeta buffers.
#[wasm_bindgen]
pub fn engine_gpu_tex_indices_ptr() -> *const u32 {
    // SAFETY: wasm32 is single-threaded; only one caller at a time.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(std::ptr::null(), |e| e.render_state.gpu_tex_indices_ptr())
    }
}

/// Number of u32 values in the texture indices buffer.
#[wasm_bindgen]
pub fn engine_gpu_tex_indices_len() -> u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.render_state.gpu_tex_indices_len())
    }
}

/// Pointer to the prim params buffer (8 f32 per entity).
#[wasm_bindgen]
pub fn engine_gpu_prim_params_ptr() -> *const f32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(std::ptr::null(), |e| e.render_state.gpu_prim_params_ptr())
    }
}

/// Number of f32 values in the prim params buffer.
#[wasm_bindgen]
pub fn engine_gpu_prim_params_f32_len() -> u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.render_state.gpu_prim_params_f32_len())
    }
}

/// Pointer to the entity IDs buffer (one u32 per entity: external entity ID for picking).
/// Indices are parallel to the other SoA GPU buffers — index i here
/// corresponds to entity i in the transforms/bounds/renderMeta buffers.
#[wasm_bindgen]
pub fn engine_gpu_entity_ids_ptr() -> *const u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(std::ptr::null(), |e| e.render_state.gpu_entity_ids_ptr())
    }
}

/// Number of u32 values in the entity IDs buffer.
#[wasm_bindgen]
pub fn engine_gpu_entity_ids_len() -> u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.render_state.gpu_entity_ids_len())
    }
}

/// Live rows whose render meta carries the Transparent bit (bit 8),
/// recounted every frame (phase 5b). It sizes the transparent sort's gather:
/// an upper bound, since transparent Light2D rows count too.
#[wasm_bindgen]
pub fn engine_gpu_transparent_count() -> u32 {
    // SAFETY: wasm32 is single-threaded; nothing else holds a reference to ENGINE.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.render_state.transparent_count())
    }
}

/// Generation of the slot -> external id mapping (phase 5b): it changes in
/// every frame whose entity-ids column changed, so TS uploads the column only
/// when it moves. Compare it for equality, never for order: it wraps.
#[wasm_bindgen]
pub fn engine_gpu_entity_ids_generation() -> u32 {
    // SAFETY: wasm32 is single-threaded; nothing else holds a reference to ENGINE.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.ids_generation())
    }
}

/// Pointer to the depth buffer (1 f32 per entity: `Depth`, else `Position.z`).
/// No TS consumer: the transparent sort keys on the world z in `entity-bounds`.
#[wasm_bindgen]
pub fn engine_gpu_depths_ptr() -> *const f32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(std::ptr::null(), |e| e.render_state.gpu_depths_ptr())
    }
}

/// Number of f32 values in the depths buffer.
#[wasm_bindgen]
pub fn engine_gpu_depths_f32_len() -> usize {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.render_state.gpu_depths_f32_len())
    }
}

// ── Dirty staging WASM exports ──────────────────────────────────

/// Returns the number of dirty entities from the last staging collection.
#[wasm_bindgen]
pub fn engine_dirty_count() -> u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.render_state.dirty_count())
    }
}

/// Returns the dirty ratio (dirty / total) from the last staging collection.
#[wasm_bindgen]
pub fn engine_dirty_ratio() -> f32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0.0, |e| e.render_state.dirty_ratio())
    }
}

/// Pointer to the staging buffer (32 u32 per dirty entity).
#[wasm_bindgen]
pub fn engine_staging_ptr() -> *const u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(std::ptr::null(), |e| e.render_state.staging_ptr())
    }
}

/// Number of u32 values in the staging buffer.
#[wasm_bindgen]
pub fn engine_staging_u32_len() -> u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.render_state.staging_u32_len())
    }
}

/// Pointer to the dirty indices buffer (one u32 per dirty entity: destination slot).
#[wasm_bindgen]
pub fn engine_staging_indices_ptr() -> *const u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(std::ptr::null(), |e| e.render_state.staging_indices_ptr())
    }
}

/// Number of u32 values in the dirty indices buffer.
#[wasm_bindgen]
pub fn engine_staging_indices_len() -> u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.render_state.staging_indices_len())
    }
}

/// Compact the entity map by truncating trailing empty slots.
#[wasm_bindgen]
pub fn engine_compact_entity_map() {
    // SAFETY: wasm32 is single-threaded; no concurrent access.
    unsafe {
        if let Some(ref mut e) = *addr_of_mut!(ENGINE) {
            e.entity_map.shrink_to_fit();
        }
    }
}

/// Compact the render state by releasing excess buffer memory.
#[wasm_bindgen]
pub fn engine_compact_render_state() {
    // SAFETY: wasm32 is single-threaded; no concurrent access.
    unsafe {
        if let Some(ref mut e) = *addr_of_mut!(ENGINE) {
            e.render_state.shrink_to_fit();
        }
    }
}

/// Returns the current allocated capacity of the entity map.
#[wasm_bindgen]
pub fn engine_entity_map_capacity() -> u32 {
    // SAFETY: wasm32 is single-threaded; no concurrent access.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.entity_map.capacity() as u32)
    }
}

/// Returns the extrapolated listener X position.
#[wasm_bindgen]
pub fn engine_listener_x() -> f32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0.0, |e| e.listener_x())
    }
}

/// Returns the extrapolated listener Y position.
#[wasm_bindgen]
pub fn engine_listener_y() -> f32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0.0, |e| e.listener_y())
    }
}

/// Returns the extrapolated listener Z position.
#[wasm_bindgen]
pub fn engine_listener_z() -> f32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0.0, |e| e.listener_z())
    }
}

// ── Phase 17: lighting engine-level state ────────────────────────────────
//
// Returned as four scalars rather than a pointer: `ambient_light` is a fixed
// array inside the `Engine` struct, not a `Vec`, so there is no stable
// allocation to hand out — and taking the address of a field of a `static mut`
// would be a pointer whose validity depends on the struct never moving.

/// Ambient light red channel (CommandType 55).
#[wasm_bindgen]
pub fn engine_ambient_r() -> f32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0.0, |e| e.ambient_light()[0])
    }
}

/// Ambient light green channel (CommandType 55).
#[wasm_bindgen]
pub fn engine_ambient_g() -> f32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0.0, |e| e.ambient_light()[1])
    }
}

/// Ambient light blue channel (CommandType 55).
#[wasm_bindgen]
pub fn engine_ambient_b() -> f32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0.0, |e| e.ambient_light()[2])
    }
}

/// Ambient light intensity multiplier (CommandType 55). Defaults to 1.0.
#[wasm_bindgen]
pub fn engine_ambient_intensity() -> f32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(1.0, |e| e.ambient_light()[3])
    }
}

/// Active lighting backend (CommandType 56): 0=off, 1=lit, 2=gi.
#[wasm_bindgen]
pub fn engine_lighting_backend() -> u8 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.lighting_backend())
    }
}

/// Expose WASM linear memory to JavaScript.
/// wasm-bindgen does not auto-export `WebAssembly.Memory`; callers need
/// it to create typed array views over SoA GPU buffers (transforms, bounds, etc.).
#[wasm_bindgen]
pub fn engine_memory() -> JsValue {
    wasm_bindgen::memory()
}

// ── Physics WASM exports ────────────────────────────────────────

/// Configure the physics world's gravity and scale (`Engine::configure_physics`):
/// validated, applied, and kept as the base that a reset or a snapshot restore
/// rebuilds from. Returns false, and changes nothing, on a non-finite gravity,
/// on a `units_per_meter` that is not a finite number above 0, and before
/// `engine_init()`.
#[cfg(feature = "physics-2d")]
#[wasm_bindgen]
pub fn engine_physics_configure(gravity_x: f32, gravity_y: f32, units_per_meter: f32) -> bool {
    // SAFETY: wasm32 is single-threaded; no concurrent access.
    unsafe {
        if let Some(ref mut engine) = *addr_of_mut!(ENGINE) {
            engine.configure_physics(physics::PhysicsConfig {
                units_per_meter,
                gravity: rapier2d::math::Vector::new(gravity_x, gravity_y),
            })
        } else {
            false
        }
    }
}

/// Returns the number of active rigid bodies in the physics world.
#[cfg(feature = "physics-2d")]
#[wasm_bindgen]
pub fn engine_physics_body_count() -> u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.physics.body_count())
    }
}

/// Pointer to the collision events buffer.
/// Buffer layout: N × 12 bytes (HyperionCollisionEvent, #[repr(C)]).
/// Valid from engine_update() return until next engine_update() call.
#[cfg(feature = "physics-2d")]
#[wasm_bindgen]
pub fn engine_collision_events_ptr() -> *const u8 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(std::ptr::null(), |e| {
                e.physics.frame_collision_events.as_ptr() as *const u8
            })
    }
}

/// Number of collision events in the current frame.
#[cfg(feature = "physics-2d")]
#[wasm_bindgen]
pub fn engine_collision_events_count() -> u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.physics.frame_collision_events.len() as u32)
    }
}

/// Pointer to the contact force events buffer.
/// Buffer layout: N × 20 bytes (HyperionContactForceEvent, #[repr(C)]).
#[cfg(feature = "physics-2d")]
#[wasm_bindgen]
pub fn engine_contact_force_events_ptr() -> *const u8 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(std::ptr::null(), |e| {
                e.physics.frame_contact_force_events.as_ptr() as *const u8
            })
    }
}

/// Number of contact force events in the current frame.
#[cfg(feature = "physics-2d")]
#[wasm_bindgen]
pub fn engine_contact_force_events_count() -> u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.physics.frame_contact_force_events.len() as u32)
    }
}

/// Cast a solid ray and return the external entity ID of the closest hit, or -1.
/// After a hit, read toi+normal from engine_physics_raycast_result_ptr().
///
/// Trailing filter arguments: `flags` (`bit 0 = exclude sensors`,
/// `bit 1 = use groups`, `bit 2 = exclude body of entity exclude`), `groups`
/// (`(filter << 16) | membership`, matching `SetCollisionGroups`), and `exclude`
/// (external entity ID whose rigid body is skipped when `bit 2` is set).
#[cfg(feature = "physics-2d")]
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn engine_physics_raycast(
    ox: f32,
    oy: f32,
    dx: f32,
    dy: f32,
    max_toi: f32,
    flags: u32,
    groups: u32,
    exclude: u32,
) -> i32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_mut()
            .map_or(-1, |e| e.physics_raycast(ox, oy, dx, dy, max_toi, flags, groups, exclude))
    }
}

/// Pointer to the raycast result: 3 × f32 [toi, normal_x, normal_y].
/// Only valid after a successful engine_physics_raycast() call.
#[cfg(feature = "physics-2d")]
#[wasm_bindgen]
pub fn engine_physics_raycast_result_ptr() -> *const f32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(std::ptr::null(), |e| e.physics.raycast_result.as_ptr())
    }
}

/// Find all entities whose colliders overlap the given AABB, filtered by
/// `(flags, groups, exclude)`. Returns the count; read entity IDs from
/// engine_physics_overlap_results_ptr().
#[cfg(feature = "physics-2d")]
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn engine_physics_overlap_aabb(
    min_x: f32,
    min_y: f32,
    max_x: f32,
    max_y: f32,
    flags: u32,
    groups: u32,
    exclude: u32,
) -> u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_mut()
            .map_or(0, |e| e.physics_overlap_aabb(min_x, min_y, max_x, max_y, flags, groups, exclude))
    }
}

/// Find all entities whose colliders overlap a circle at (cx, cy) with radius,
/// filtered by `(flags, groups, exclude)`. Returns the count; read entity IDs
/// from engine_physics_overlap_results_ptr().
#[cfg(feature = "physics-2d")]
#[wasm_bindgen]
pub fn engine_physics_overlap_circle(
    cx: f32,
    cy: f32,
    radius: f32,
    flags: u32,
    groups: u32,
    exclude: u32,
) -> u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_mut()
            .map_or(0, |e| e.physics_overlap_circle(cx, cy, radius, flags, groups, exclude))
    }
}

/// Pointer to the overlap results buffer (u32 entity IDs).
/// Shared between overlap_aabb and overlap_circle — calling one invalidates the other.
#[cfg(feature = "physics-2d")]
#[wasm_bindgen]
pub fn engine_physics_overlap_results_ptr() -> *const u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(std::ptr::null(), |e| e.physics.overlap_results.as_ptr())
    }
}

/// Query whether a character controller entity is currently grounded.
/// Returns: 1=grounded, 0=airborne, 255=entity has no character controller.
#[cfg(feature = "physics-2d")]
#[wasm_bindgen]
pub fn engine_character_grounded(entity_id: u32) -> u8 {
    // SAFETY: wasm32 is single-threaded.
    let engine = unsafe { &*addr_of_mut!(ENGINE) }.as_ref();
    match engine.map(|e| &e.physics) {
        Some(p) => match p.character_map.get(&entity_id) {
            Some(entry) => u8::from(entry.state.grounded),
            None => 255,
        },
        None => 255,
    }
}

/// Query whether a character controller entity is currently sliding down a slope.
/// Returns: 1=sliding, 0=not sliding, 255=entity has no character controller.
#[cfg(feature = "physics-2d")]
#[wasm_bindgen]
pub fn engine_character_sliding(entity_id: u32) -> u8 {
    // SAFETY: wasm32 is single-threaded.
    let engine = unsafe { &*addr_of_mut!(ENGINE) }.as_ref();
    match engine.map(|e| &e.physics) {
        Some(p) => match p.character_map.get(&entity_id) {
            Some(entry) => u8::from(entry.state.is_sliding_down_slope),
            None => 255,
        },
        None => 255,
    }
}

/// Number of `[entity_id, state_bits]` pairs in the sorted character controller table.
#[cfg(feature = "physics-2d")]
#[wasm_bindgen]
pub fn engine_character_states_count() -> u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| (e.physics.frame_character_states.len() / 2) as u32)
    }
}

/// Pointer to the sorted `[entity_id, grounded | (sliding << 1), ...]` u32 table
/// refilled at the end of every `engine_update()`. Valid until the next `engine_update()`.
#[cfg(feature = "physics-2d")]
#[wasm_bindgen]
pub fn engine_character_states_ptr() -> *const u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(std::ptr::null(), |e| e.physics.frame_character_states.as_ptr())
    }
}

// ── Dev-tools WASM exports ──────────────────────────────────────

/// Returns the number of active entities (dev-tools only).
#[cfg(feature = "dev-tools")]
#[wasm_bindgen]
pub fn engine_debug_entity_count() -> u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.debug_entity_count())
    }
}

/// Write mapped external entity IDs into a caller-provided buffer.
/// `flags`: bit 0 = active_only. Returns the number of IDs written.
#[cfg(feature = "dev-tools")]
#[wasm_bindgen]
#[allow(clippy::not_unsafe_ptr_arg_deref)]
pub fn engine_debug_list_entities(out_ptr: *mut u32, out_len: u32, flags: u32) -> u32 {
    if out_ptr.is_null() || out_len == 0 {
        return 0;
    }
    // SAFETY: wasm32 is single-threaded; non-null pointer valid for `out_len` elements by caller contract.
    unsafe {
        let engine = match &mut *addr_of_mut!(ENGINE) {
            Some(e) => e,
            None => return 0,
        };
        let out = std::slice::from_raw_parts_mut(out_ptr, out_len as usize);
        let active_only = (flags & 1) != 0;
        engine.debug_list_entities(out, active_only)
    }
}

/// Serialize all components of the given entity into TLV format.
/// Returns the number of bytes written into `out_ptr`.
#[cfg(feature = "dev-tools")]
#[wasm_bindgen]
#[allow(clippy::not_unsafe_ptr_arg_deref)]
pub fn engine_debug_get_components(entity_id: u32, out_ptr: *mut u8, out_len: u32) -> u32 {
    if out_ptr.is_null() || out_len == 0 {
        return 0;
    }
    // SAFETY: wasm32 is single-threaded; non-null pointer valid for `out_len` bytes by caller contract.
    unsafe {
        let engine = match &mut *addr_of_mut!(ENGINE) {
            Some(e) => e,
            None => return 0,
        };
        let out = std::slice::from_raw_parts_mut(out_ptr, out_len as usize);
        engine.debug_get_components(entity_id, out)
    }
}

/// Generate wireframe line vertices for bounding sphere visualization.
/// Returns the number of vertices written.
#[cfg(feature = "dev-tools")]
#[wasm_bindgen]
#[allow(clippy::not_unsafe_ptr_arg_deref)]
pub fn engine_debug_generate_lines(vert_ptr: *mut f32, color_ptr: *mut f32, max_verts: u32) -> u32 {
    if vert_ptr.is_null() || color_ptr.is_null() || max_verts == 0 {
        return 0;
    }
    let Some(vert_len) = (max_verts as usize).checked_mul(3) else {
        return 0;
    };
    let Some(color_len) = (max_verts as usize).checked_mul(4) else {
        return 0;
    };
    // SAFETY: wasm32 is single-threaded; non-null pointers valid for checked lengths by caller contract.
    unsafe {
        let engine = match &*addr_of_mut!(ENGINE) {
            Some(e) => e,
            None => return 0,
        };
        let verts = std::slice::from_raw_parts_mut(vert_ptr, vert_len);
        let colors = std::slice::from_raw_parts_mut(color_ptr, color_len);
        engine.debug_generate_lines(verts, colors, max_verts)
    }
}

/// Reset the engine to its initial state (dev-tools only).
#[cfg(feature = "dev-tools")]
#[wasm_bindgen]
pub fn engine_reset() {
    // SAFETY: wasm32 is single-threaded; no concurrent access.
    unsafe {
        if let Some(ref mut e) = *addr_of_mut!(ENGINE) {
            e.reset();
        }
    }
}

/// Create a binary snapshot of the current engine state (dev-tools only).
#[cfg(feature = "dev-tools")]
#[wasm_bindgen]
pub fn engine_snapshot_create() -> Vec<u8> {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or_else(Vec::new, |e| e.snapshot_create())
    }
}

/// Restore engine state from a binary snapshot (dev-tools only).
/// Returns true on success, false on invalid data.
#[cfg(feature = "dev-tools")]
#[wasm_bindgen]
pub fn engine_snapshot_restore(data: &[u8]) -> bool {
    // SAFETY: wasm32 is single-threaded; no concurrent access.
    unsafe {
        if let Some(ref mut e) = *addr_of_mut!(ENGINE) {
            e.snapshot_restore(data)
        } else {
            false
        }
    }
}

/// Pointer to the physics debug line buffer (physics-debug builds only).
/// Layout: 8 f32 per line — [ax, ay, bx, by, r, g, b, a] (RGBA 0-1).
/// Regenerated once per frame while enabled via CommandType 47.
#[cfg(feature = "physics-debug")]
#[wasm_bindgen]
pub fn engine_physics_debug_ptr() -> *const f32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(std::ptr::null(), |e| e.debug_lines.as_ptr())
    }
}

/// Length in f32 elements of the physics debug line buffer
/// (= line_count * 8). 0 when disabled or no physics objects exist.
#[cfg(feature = "physics-debug")]
#[wasm_bindgen]
pub fn engine_physics_debug_f32_len() -> u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.debug_lines.len() as u32)
    }
}

/// Canonical FNV-1a 64 hash of the simulation state (dev-tools only).
/// Determinism harness: identical command streams + tick counts must yield
/// identical hashes. NOTE: u64 arrives as BigInt on the JS side.
#[cfg(feature = "dev-tools")]
#[wasm_bindgen]
pub fn engine_state_hash() -> u64 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.state_hash())
    }
}

#[cfg(test)]
mod tests {
    #[cfg(any(feature = "physics-2d", feature = "dev-tools"))]
    use super::*;

    #[cfg(feature = "physics-2d")]
    #[test]
    fn missing_controller_returns_255_and_states_table_starts_empty() {
        assert_eq!(engine_character_grounded(999), 255);
        assert_eq!(engine_character_sliding(999), 255);
        assert_eq!(engine_character_states_count(), 0);
        let _ptr = engine_character_states_ptr();
    }

    #[cfg(feature = "dev-tools")]
    #[test]
    fn debug_ffi_exports_reject_null_and_overflow_inputs() {
        engine_init();
        // Re-initializing replaces the previous Engine cleanly via ordinary assignment.
        engine_init();
        assert_eq!(engine_debug_list_entities(std::ptr::null_mut(), 16, 0), 0);
        assert_eq!(engine_debug_get_components(1, std::ptr::null_mut(), 16), 0);
        let mut dummy = [0.0f32; 8];
        assert_eq!(
            engine_debug_generate_lines(std::ptr::null_mut(), dummy.as_mut_ptr(), 4),
            0
        );
        assert_eq!(
            engine_debug_generate_lines(dummy.as_mut_ptr(), std::ptr::null_mut(), 4),
            0
        );
        assert_eq!(
            engine_debug_generate_lines(dummy.as_mut_ptr(), dummy.as_mut_ptr(), u32::MAX),
            0
        );
    }
}
