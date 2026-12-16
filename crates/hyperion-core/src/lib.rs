use std::ptr::{addr_of, addr_of_mut};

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
pub mod protocol_gen;
pub mod ring_buffer;
pub mod store;
pub mod systems;

use engine::Engine;

const INITIAL_CMD_SCRATCH_CAP: usize = 65_536;

static mut ENGINE: Option<Engine> = None;
static mut CMD_SCRATCH: Vec<u8> = Vec::new();
#[cfg(feature = "dev-tools")]
static mut SNAPSHOT_BUF: Vec<u8> = Vec::new();

/// Initialize the engine and pre-allocate the 64 KB command scratch buffer.
/// Called once from the Worker or direct bridge.
#[unsafe(no_mangle)]
pub extern "C" fn engine_init() {
    // SAFETY: wasm32 is single-threaded; no concurrent access.
    unsafe {
        *addr_of_mut!(ENGINE) = Some(Engine::new());
        let scratch = &mut *addr_of_mut!(CMD_SCRATCH);
        if scratch.len() < INITIAL_CMD_SCRATCH_CAP {
            scratch.resize(INITIAL_CMD_SCRATCH_CAP, 0);
        }
        #[cfg(feature = "dev-tools")]
        {
            (*addr_of_mut!(SNAPSHOT_BUF)).clear();
        }
    }
}

/// Pointer to the command scratch buffer in WASM linear memory.
/// Returns null if `engine_init()` has not been called yet.
#[unsafe(no_mangle)]
pub extern "C" fn engine_cmd_scratch_ptr() -> *mut u8 {
    // SAFETY: wasm32 is single-threaded; no concurrent access.
    unsafe {
        let scratch = &mut *addr_of_mut!(CMD_SCRATCH);
        if scratch.is_empty() {
            std::ptr::null_mut()
        } else {
            scratch.as_mut_ptr()
        }
    }
}

/// Byte capacity of the command scratch buffer.
#[unsafe(no_mangle)]
pub extern "C" fn engine_cmd_scratch_cap() -> u32 {
    // SAFETY: wasm32 is single-threaded; no concurrent access.
    unsafe { (*addr_of!(CMD_SCRATCH)).len() as u32 }
}

/// Ensure the command scratch buffer holds at least `min_bytes` bytes, growing
/// it on demand, and return its linear-memory pointer (re-read `memory.buffer`
/// in JS after calling this, since linear memory may have grown).
#[unsafe(no_mangle)]
pub extern "C" fn engine_cmd_scratch_reserve(min_bytes: u32) -> *mut u8 {
    // SAFETY: wasm32 is single-threaded; no concurrent access.
    unsafe {
        let scratch = &mut *addr_of_mut!(CMD_SCRATCH);
        let needed = min_bytes as usize;
        if needed > scratch.len() {
            scratch.resize(needed, 0);
        }
        if scratch.is_empty() {
            std::ptr::null_mut()
        } else {
            scratch.as_mut_ptr()
        }
    }
}

/// Parse and apply `byte_len` command bytes previously written into `CMD_SCRATCH`.
/// Out-of-bounds lengths are clamped to the current scratch buffer length.
/// Call this BEFORE `engine_update()` each frame.
#[unsafe(no_mangle)]
pub extern "C" fn engine_process_cmd_scratch(byte_len: u32) {
    // SAFETY: wasm32 is single-threaded; parse from CMD_SCRATCH before borrowing ENGINE.
    unsafe {
        let parsed = {
            let scratch = &*addr_of!(CMD_SCRATCH);
            let len = (byte_len as usize).min(scratch.len());
            ring_buffer::parse_commands_checked(&scratch[..len])
        };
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
#[unsafe(no_mangle)]
pub extern "C" fn engine_dropped_command_bytes() -> u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.dropped_command_bytes())
    }
}

/// Commands rejected because their external entity id, or the render
/// primitive they set, was out of range.
#[unsafe(no_mangle)]
pub extern "C" fn engine_rejected_command_count() -> u32 {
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
/// Call `engine_process_cmd_scratch()` first if there are commands to process.
#[unsafe(no_mangle)]
pub extern "C" fn engine_update(dt: f32) {
    // SAFETY: wasm32 is single-threaded; no concurrent access.
    unsafe {
        if let Some(ref mut engine) = *addr_of_mut!(ENGINE) {
            engine.update(dt);
        }
    }
}

/// Returns the number of fixed ticks elapsed.
#[unsafe(no_mangle)]
pub extern "C" fn engine_tick_count() -> u64 {
    // SAFETY: wasm32 is single-threaded.
    unsafe { (*addr_of_mut!(ENGINE)).as_ref().map_or(0, |e| e.tick_count()) }
}

/// Pointer to the transforms buffer (16 f32 per entity, mat4x4).
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_transforms_ptr() -> *const f32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(std::ptr::null(), |e| e.store.gpu_transforms_ptr())
    }
}

/// Number of f32 values in the transforms buffer.
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_transforms_f32_len() -> u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.store.gpu_transforms_f32_len())
    }
}

/// Pointer to the bounds buffer (4 f32 per entity: xyz + radius).
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_bounds_ptr() -> *const f32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(std::ptr::null(), |e| e.store.gpu_bounds_ptr())
    }
}

/// Number of f32 values in the bounds buffer.
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_bounds_f32_len() -> u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.store.gpu_bounds_f32_len())
    }
}

/// Pointer to the render meta buffer (2 u32 per entity: meshHandle + renderPrimitive).
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_render_meta_ptr() -> *const u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(std::ptr::null(), |e| e.store.gpu_render_meta_ptr())
    }
}

/// Number of u32 values in the render meta buffer.
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_render_meta_len() -> u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.store.gpu_render_meta_len())
    }
}

/// Number of entities in the GPU data buffer.
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_entity_count() -> u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.store.gpu_entity_count())
    }
}

/// Pointer to the texture layer indices buffer (one u32 per entity).
/// Indices are parallel to the other SoA GPU buffers — index i here
/// corresponds to entity i in the transforms/bounds/renderMeta buffers.
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_tex_indices_ptr() -> *const u32 {
    // SAFETY: wasm32 is single-threaded; only one caller at a time.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(std::ptr::null(), |e| e.store.gpu_tex_indices_ptr())
    }
}

/// Number of u32 values in the texture indices buffer.
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_tex_indices_len() -> u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.store.gpu_tex_indices_len())
    }
}

/// Pointer to the prim params buffer (8 f32 per entity).
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_prim_params_ptr() -> *const f32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(std::ptr::null(), |e| e.store.gpu_prim_params_ptr())
    }
}

/// Number of f32 values in the prim params buffer.
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_prim_params_f32_len() -> u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.store.gpu_prim_params_f32_len())
    }
}

/// Pointer to the entity IDs buffer (one u32 per entity: external entity ID for picking).
/// Indices are parallel to the other SoA GPU buffers — index i here
/// corresponds to entity i in the transforms/bounds/renderMeta buffers.
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_entity_ids_ptr() -> *const u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(std::ptr::null(), |e| e.store.gpu_entity_ids_ptr())
    }
}

/// Number of u32 values in the entity IDs buffer.
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_entity_ids_len() -> u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.store.gpu_entity_ids_len())
    }
}

/// Live rows whose render meta carries the Transparent bit (bit 8).
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_transparent_count() -> u32 {
    // SAFETY: wasm32 is single-threaded; nothing else holds a reference to ENGINE.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.store.transparent_count())
    }
}

/// Generation of the slot -> external id mapping (phase 5b): it changes in
/// every frame whose entity-ids column changed, so TS uploads the column only
/// when it moves. Compare it for equality, never for order: it wraps.
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_entity_ids_generation() -> u32 {
    // SAFETY: wasm32 is single-threaded; nothing else holds a reference to ENGINE.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.ids_generation())
    }
}

/// Pointer to the compact Light2D slot list (`u32` slot per active Light2D entity).
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_light_slots_ptr() -> *const u32 {
    // SAFETY: wasm32 is single-threaded; nothing else holds a reference to ENGINE.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(std::ptr::null(), |e| e.store.gpu_light_slots_ptr())
    }
}

/// Number of slots in the compact Light2D slot list.
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_light_slots_len() -> u32 {
    // SAFETY: wasm32 is single-threaded; nothing else holds a reference to ENGINE.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.store.gpu_light_slots_len())
    }
}

/// Pointer to the compact occluder slot list (`u32` slot per non-light `CASTS_SHADOW` entity).
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_occluder_slots_ptr() -> *const u32 {
    // SAFETY: wasm32 is single-threaded; nothing else holds a reference to ENGINE.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(std::ptr::null(), |e| e.store.gpu_occluder_slots_ptr())
    }
}

/// Number of slots in the compact occluder slot list.
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_occluder_slots_len() -> u32 {
    // SAFETY: wasm32 is single-threaded; nothing else holds a reference to ENGINE.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.store.gpu_occluder_slots_len())
    }
}

/// Pointer to the compact receiver slot list (`u32` slot per non-light `RECEIVES_LIGHT` entity).
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_receiver_slots_ptr() -> *const u32 {
    // SAFETY: wasm32 is single-threaded; nothing else holds a reference to ENGINE.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(std::ptr::null(), |e| e.store.gpu_receiver_slots_ptr())
    }
}

/// Number of slots in the compact receiver slot list.
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_receiver_slots_len() -> u32 {
    // SAFETY: wasm32 is single-threaded; nothing else holds a reference to ENGINE.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.store.gpu_receiver_slots_len())
    }
}

/// Generation of the compact lighting slot lists (lights, occluders, receivers).
/// Changes whenever any of the three lists adds, removes, or relocates a slot.
#[unsafe(no_mangle)]
pub extern "C" fn engine_lighting_index_generation() -> u32 {
    // SAFETY: wasm32 is single-threaded; nothing else holds a reference to ENGINE.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.lighting_generation())
    }
}

// ── Dirty staging WASM exports ──────────────────────────────────

/// Returns the number of dirty entities from the last staging collection.
#[unsafe(no_mangle)]
pub extern "C" fn engine_dirty_count() -> u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.store.dirty_count())
    }
}

/// Returns the dirty ratio (dirty / total) from the last staging collection.
#[unsafe(no_mangle)]
pub extern "C" fn engine_dirty_ratio() -> f32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0.0, |e| e.store.dirty_ratio())
    }
}

/// Pointer to the staging buffer (32 u32 per dirty entity).
#[unsafe(no_mangle)]
pub extern "C" fn engine_staging_ptr() -> *const u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(std::ptr::null(), |e| e.store.staging_ptr())
    }
}

/// Number of u32 values in the staging buffer.
#[unsafe(no_mangle)]
pub extern "C" fn engine_staging_u32_len() -> u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.store.staging_u32_len())
    }
}

/// Pointer to the dirty indices buffer (one u32 per dirty entity: destination slot).
#[unsafe(no_mangle)]
pub extern "C" fn engine_staging_indices_ptr() -> *const u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(std::ptr::null(), |e| e.store.staging_indices_ptr())
    }
}

/// Number of u32 values in the dirty indices buffer.
#[unsafe(no_mangle)]
pub extern "C" fn engine_staging_indices_len() -> u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.store.staging_indices_len())
    }
}

/// Compact the entity map by truncating trailing empty slots.
#[unsafe(no_mangle)]
pub extern "C" fn engine_compact_entity_map() {
    // SAFETY: wasm32 is single-threaded; no concurrent access.
    unsafe {
        if let Some(ref mut e) = *addr_of_mut!(ENGINE) {
            e.store.entity_map.shrink_to_fit();
        }
    }
}

/// Compact the render state / store by releasing excess buffer memory.
#[unsafe(no_mangle)]
pub extern "C" fn engine_compact_render_state() {
    // SAFETY: wasm32 is single-threaded; no concurrent access.
    unsafe {
        if let Some(ref mut e) = *addr_of_mut!(ENGINE) {
            e.shrink_to_fit();
        }
        let scratch = &mut *addr_of_mut!(CMD_SCRATCH);
        if scratch.len() > INITIAL_CMD_SCRATCH_CAP {
            scratch.truncate(INITIAL_CMD_SCRATCH_CAP);
        }
        scratch.shrink_to_fit();
        #[cfg(feature = "dev-tools")]
        {
            let snap = &mut *addr_of_mut!(SNAPSHOT_BUF);
            snap.clear();
            snap.shrink_to_fit();
        }
    }
}

/// Returns the current allocated capacity of the entity map.
#[unsafe(no_mangle)]
pub extern "C" fn engine_entity_map_capacity() -> u32 {
    // SAFETY: wasm32 is single-threaded; no concurrent access.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.store.entity_map.capacity() as u32)
    }
}

/// Returns the extrapolated listener X position.
#[unsafe(no_mangle)]
pub extern "C" fn engine_listener_x() -> f32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0.0, |e| e.listener_x())
    }
}

/// Returns the extrapolated listener Y position.
#[unsafe(no_mangle)]
pub extern "C" fn engine_listener_y() -> f32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0.0, |e| e.listener_y())
    }
}

/// Returns the extrapolated listener Z position.
#[unsafe(no_mangle)]
pub extern "C" fn engine_listener_z() -> f32 {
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
#[unsafe(no_mangle)]
pub extern "C" fn engine_ambient_r() -> f32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0.0, |e| e.ambient_light()[0])
    }
}

/// Ambient light green channel (CommandType 55).
#[unsafe(no_mangle)]
pub extern "C" fn engine_ambient_g() -> f32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0.0, |e| e.ambient_light()[1])
    }
}

/// Ambient light blue channel (CommandType 55).
#[unsafe(no_mangle)]
pub extern "C" fn engine_ambient_b() -> f32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0.0, |e| e.ambient_light()[2])
    }
}

/// Ambient light intensity multiplier (CommandType 55). Defaults to 1.0.
#[unsafe(no_mangle)]
pub extern "C" fn engine_ambient_intensity() -> f32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(1.0, |e| e.ambient_light()[3])
    }
}

/// Active lighting backend (CommandType 56): 0=off, 1=lit, 2=gi.
#[unsafe(no_mangle)]
pub extern "C" fn engine_lighting_backend() -> u8 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.lighting_backend())
    }
}

// ── Physics WASM exports ────────────────────────────────────────

/// Configure the physics world's gravity and scale (`Engine::configure_physics`):
/// validated, applied, and kept as the base that a reset or a snapshot restore
/// rebuilds from. Returns 1 on success, or 0 (changing nothing) on a non-finite
/// gravity, on a `units_per_meter` that is not a finite number above 0, and
/// before `engine_init()`.
#[cfg(feature = "physics-2d")]
#[unsafe(no_mangle)]
pub extern "C" fn engine_physics_configure(
    gravity_x: f32,
    gravity_y: f32,
    units_per_meter: f32,
) -> u32 {
    // SAFETY: wasm32 is single-threaded; no concurrent access.
    unsafe {
        if let Some(ref mut engine) = *addr_of_mut!(ENGINE) {
            u32::from(engine.configure_physics(physics::PhysicsConfig {
                units_per_meter,
                gravity: rapier2d::math::Vector::new(gravity_x, gravity_y),
            }))
        } else {
            0
        }
    }
}

/// Returns the number of active rigid bodies in the physics world.
#[cfg(feature = "physics-2d")]
#[unsafe(no_mangle)]
pub extern "C" fn engine_physics_body_count() -> u32 {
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
#[unsafe(no_mangle)]
pub extern "C" fn engine_collision_events_ptr() -> *const u8 {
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
#[unsafe(no_mangle)]
pub extern "C" fn engine_collision_events_count() -> u32 {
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
#[unsafe(no_mangle)]
pub extern "C" fn engine_contact_force_events_ptr() -> *const u8 {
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
#[unsafe(no_mangle)]
pub extern "C" fn engine_contact_force_events_count() -> u32 {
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
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn engine_physics_raycast(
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
#[unsafe(no_mangle)]
pub extern "C" fn engine_physics_raycast_result_ptr() -> *const f32 {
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
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn engine_physics_overlap_aabb(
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
#[unsafe(no_mangle)]
pub extern "C" fn engine_physics_overlap_circle(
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
#[unsafe(no_mangle)]
pub extern "C" fn engine_physics_overlap_results_ptr() -> *const u32 {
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
#[unsafe(no_mangle)]
pub extern "C" fn engine_character_grounded(entity_id: u32) -> u8 {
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
#[unsafe(no_mangle)]
pub extern "C" fn engine_character_sliding(entity_id: u32) -> u8 {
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
#[unsafe(no_mangle)]
pub extern "C" fn engine_character_states_count() -> u32 {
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
#[unsafe(no_mangle)]
pub extern "C" fn engine_character_states_ptr() -> *const u32 {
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
#[unsafe(no_mangle)]
pub extern "C" fn engine_debug_entity_count() -> u32 {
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
#[unsafe(no_mangle)]
#[allow(clippy::not_unsafe_ptr_arg_deref)]
pub extern "C" fn engine_debug_list_entities(out_ptr: *mut u32, out_len: u32, flags: u32) -> u32 {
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
#[unsafe(no_mangle)]
#[allow(clippy::not_unsafe_ptr_arg_deref)]
pub extern "C" fn engine_debug_get_components(entity_id: u32, out_ptr: *mut u8, out_len: u32) -> u32 {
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
#[unsafe(no_mangle)]
#[allow(clippy::not_unsafe_ptr_arg_deref)]
pub extern "C" fn engine_debug_generate_lines(vert_ptr: *mut f32, color_ptr: *mut f32, max_verts: u32) -> u32 {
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
#[unsafe(no_mangle)]
pub extern "C" fn engine_reset() {
    // SAFETY: wasm32 is single-threaded; no concurrent access.
    unsafe {
        if let Some(ref mut e) = *addr_of_mut!(ENGINE) {
            e.reset();
        }
    }
}

/// Create a binary snapshot of the current engine state into the internal
/// `SNAPSHOT_BUF` and return its byte length (dev-tools only).
#[cfg(feature = "dev-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn engine_snapshot_create() -> u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        let buf = &mut *addr_of_mut!(SNAPSHOT_BUF);
        match (*addr_of!(ENGINE)).as_ref() {
            Some(e) => {
                *buf = e.snapshot_create();
                buf.len() as u32
            }
            None => {
                buf.clear();
                0
            }
        }
    }
}

/// Pointer to the internal snapshot buffer after `engine_snapshot_create()` (dev-tools only).
#[cfg(feature = "dev-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn engine_snapshot_ptr() -> *const u8 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        let buf = &*addr_of!(SNAPSHOT_BUF);
        if buf.is_empty() {
            std::ptr::null()
        } else {
            buf.as_ptr()
        }
    }
}

/// Byte length of the current internal snapshot buffer (dev-tools only).
#[cfg(feature = "dev-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn engine_snapshot_len() -> u32 {
    // SAFETY: wasm32 is single-threaded.
    unsafe { (*addr_of!(SNAPSHOT_BUF)).len() as u32 }
}

/// Resize the internal snapshot buffer to `byte_len` bytes for JS upload
/// and return its writable pointer (dev-tools only).
#[cfg(feature = "dev-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn engine_snapshot_alloc(byte_len: u32) -> *mut u8 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        let buf = &mut *addr_of_mut!(SNAPSHOT_BUF);
        buf.resize(byte_len as usize, 0);
        if buf.is_empty() {
            std::ptr::null_mut()
        } else {
            buf.as_mut_ptr()
        }
    }
}

/// Restore engine state from the first `byte_len` bytes previously written into
/// `SNAPSHOT_BUF` (dev-tools only). Returns 1 on success, 0 on invalid data.
#[cfg(feature = "dev-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn engine_snapshot_restore(byte_len: u32) -> u32 {
    // SAFETY: wasm32 is single-threaded; clone bytes before borrowing ENGINE mutably.
    unsafe {
        let data = {
            let buf = &*addr_of!(SNAPSHOT_BUF);
            let len = (byte_len as usize).min(buf.len());
            buf[..len].to_vec()
        };
        if let Some(ref mut e) = *addr_of_mut!(ENGINE) {
            u32::from(e.snapshot_restore(&data))
        } else {
            0
        }
    }
}

/// Pointer to the physics debug line buffer (physics-debug builds only).
/// Layout: 8 f32 per line — [ax, ay, bx, by, r, g, b, a] (RGBA 0-1).
/// Regenerated once per frame while enabled via CommandType 47.
#[cfg(feature = "physics-debug")]
#[unsafe(no_mangle)]
pub extern "C" fn engine_physics_debug_ptr() -> *const f32 {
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
#[unsafe(no_mangle)]
pub extern "C" fn engine_physics_debug_f32_len() -> u32 {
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
#[unsafe(no_mangle)]
pub extern "C" fn engine_state_hash() -> u64 {
    // SAFETY: wasm32 is single-threaded.
    unsafe {
        (*addr_of_mut!(ENGINE))
            .as_ref()
            .map_or(0, |e| e.state_hash())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    static FFI_TEST_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn cmd_scratch_initial_cap_reserve_and_clamped_process() {
        let _guard = FFI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        engine_init();
        let initial_cap = engine_cmd_scratch_cap();
        assert!(initial_cap >= 65_536);
        let ptr = engine_cmd_scratch_ptr();
        assert!(!ptr.is_null());

        // Write one SpawnEntity command: [type=1u8][entity_id=7u32 LE][is_2d=1u8]
        let packet = [1u8, 7, 0, 0, 0, 1];
        unsafe {
            std::ptr::copy_nonoverlapping(packet.as_ptr(), ptr, packet.len());
        }
        engine_process_cmd_scratch(packet.len() as u32);
        engine_update(1.0 / 60.0);
        assert_eq!(engine_gpu_entity_count(), 1);

        // Grow scratch above 64 KB and verify reserve returns non-null pointer with updated cap.
        let grown_ptr = engine_cmd_scratch_reserve(131_072);
        assert!(!grown_ptr.is_null());
        assert!(engine_cmd_scratch_cap() >= 131_072);

        // Passing byte_len > cap clamps cleanly without panic or OOB read.
        let spawn_two = [1u8, 8, 0, 0, 0, 1];
        unsafe {
            std::ptr::copy_nonoverlapping(spawn_two.as_ptr(), grown_ptr, spawn_two.len());
        }
        engine_process_cmd_scratch(u32::MAX);
        engine_update(1.0 / 60.0);
        assert!(engine_gpu_entity_count() >= 1);
    }

    #[cfg(feature = "physics-2d")]
    #[test]
    fn physics_configure_returns_u32_one_or_zero() {
        let _guard = FFI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        engine_init();
        let ok: u32 = engine_physics_configure(0.0, -9.81, 100.0);
        assert_eq!(ok, 1);
        assert_eq!(engine_physics_configure(0.0, f32::NAN, 100.0), 0);
        assert_eq!(engine_physics_configure(0.0, -9.81, 0.0), 0);
        assert_eq!(engine_physics_configure(0.0, -9.81, -5.0), 0);
    }

    #[cfg(feature = "dev-tools")]
    #[test]
    fn snapshot_c_abi_roundtrip() {
        let _guard = FFI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        engine_init();
        let ptr = engine_cmd_scratch_ptr();
        let spawn = [1u8, 42, 0, 0, 0, 1];
        unsafe {
            std::ptr::copy_nonoverlapping(spawn.as_ptr(), ptr, spawn.len());
        }
        engine_process_cmd_scratch(spawn.len() as u32);
        engine_update(1.0 / 60.0);
        assert_eq!(engine_gpu_entity_count(), 1);

        let snap_len = engine_snapshot_create();
        assert!(snap_len > 0);
        assert_eq!(engine_snapshot_len(), snap_len);
        let snap_ptr = engine_snapshot_ptr();
        assert!(!snap_ptr.is_null());
        let saved = unsafe { std::slice::from_raw_parts(snap_ptr, snap_len as usize) }.to_vec();

        engine_reset();
        engine_update(1.0 / 60.0);
        assert_eq!(engine_gpu_entity_count(), 0);

        let alloc_ptr = engine_snapshot_alloc(saved.len() as u32);
        assert!(!alloc_ptr.is_null());
        unsafe {
            std::ptr::copy_nonoverlapping(saved.as_ptr(), alloc_ptr, saved.len());
        }
        let ok: u32 = engine_snapshot_restore(saved.len() as u32);
        assert_eq!(ok, 1);
        engine_update(1.0 / 60.0);
        assert_eq!(engine_gpu_entity_count(), 1);

        // Corrupted payload must fail with 0.
        let bad = [0xffu8, 0x00, 0x01, 0x02];
        let bad_ptr = engine_snapshot_alloc(bad.len() as u32);
        unsafe {
            std::ptr::copy_nonoverlapping(bad.as_ptr(), bad_ptr, bad.len());
        }
        assert_eq!(engine_snapshot_restore(bad.len() as u32), 0);
    }

    #[cfg(feature = "physics-2d")]
    #[test]
    fn missing_controller_returns_255_and_states_table_starts_empty() {
        let _guard = FFI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        engine_init();
        assert_eq!(engine_character_grounded(999), 255);
        assert_eq!(engine_character_sliding(999), 255);
        assert_eq!(engine_character_states_count(), 0);
        let _ptr = engine_character_states_ptr();
    }

    #[cfg(feature = "dev-tools")]
    #[test]
    fn debug_ffi_exports_reject_null_and_overflow_inputs() {
        let _guard = FFI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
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

    #[test]
    fn compact_render_state_shrinks_cmd_scratch_and_aux_buffers() {
        let _guard = FFI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        engine_init();

        let ptr = engine_cmd_scratch_reserve(262_144);
        assert!(!ptr.is_null());
        assert!(engine_cmd_scratch_cap() >= 262_144);

        #[cfg(feature = "dev-tools")]
        {
            let alloc_ptr = engine_snapshot_alloc(4096);
            assert!(!alloc_ptr.is_null());
            assert_eq!(engine_snapshot_len(), 4096);
            assert!(unsafe { (*addr_of!(SNAPSHOT_BUF)).capacity() } >= 4096);
        }

        #[cfg(feature = "physics-debug")]
        {
            unsafe {
                if let Some(ref mut e) = *addr_of_mut!(ENGINE) {
                    e.debug_lines.resize(1024, 1.0);
                    e.debug_render_enabled = false;
                }
            }
        }

        #[cfg(feature = "physics-2d")]
        {
            unsafe {
                if let Some(ref mut e) = *addr_of_mut!(ENGINE) {
                    e.physics.overlap_results.resize(512, 1);
                    e.physics.frame_character_states.resize(512, 1);
                    e.physics.frame_character_states.clear();
                    e.physics.pending_moves.resize(256, (1, 0.0, 0.0));
                    e.physics.pending_moves.clear();
                    e.physics.removed_colliders.reserve(256);
                    e.physics.collider_to_entity.reserve(256);
                    e.physics.joint_map.reserve(256);
                    e.physics.pending_joint_overrides.reserve(256);
                    e.physics.character_map.reserve(256);
                }
            }
        }

        engine_compact_render_state();

        assert_eq!(engine_cmd_scratch_cap(), INITIAL_CMD_SCRATCH_CAP as u32);
        assert_eq!(
            unsafe { (*addr_of!(CMD_SCRATCH)).capacity() },
            INITIAL_CMD_SCRATCH_CAP
        );

        #[cfg(feature = "dev-tools")]
        {
            assert_eq!(engine_snapshot_len(), 0);
            assert_eq!(unsafe { (*addr_of!(SNAPSHOT_BUF)).capacity() }, 0);
        }

        #[cfg(feature = "physics-debug")]
        {
            let cap = unsafe { (*addr_of!(ENGINE)).as_ref().unwrap().debug_lines.capacity() };
            assert_eq!(cap, 0);
        }

        #[cfg(feature = "physics-2d")]
        {
            let phys = unsafe { &(*addr_of!(ENGINE)).as_ref().unwrap().physics };
            assert_eq!(phys.overlap_results.capacity(), 0);
            assert_eq!(phys.frame_character_states.capacity(), 0);
            assert_eq!(phys.pending_moves.capacity(), 0);
            assert_eq!(phys.removed_colliders.capacity(), 0);
            assert_eq!(phys.collider_to_entity.capacity(), 0);
            assert_eq!(phys.joint_map.capacity(), 0);
            assert_eq!(phys.pending_joint_overrides.capacity(), 0);
            assert_eq!(phys.character_map.capacity(), 0);
        }
    }
}
