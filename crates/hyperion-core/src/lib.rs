use std::fmt::Write as _;
use std::ptr::addr_of_mut;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

pub mod command_processor;
pub mod components;
pub mod dirty_tracker;
pub mod engine;
pub mod entity_map;
#[cfg(feature = "physics-2d")]
pub mod physics;
pub mod physics_ext;
#[cfg(feature = "physics-lite")]
pub mod physics_lite;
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
const PANIC_BUF_CAP: usize = 1024;

static mut PANIC_BUF: [u8; PANIC_BUF_CAP] = [0; PANIC_BUF_CAP];
static PANIC_LEN: AtomicU32 = AtomicU32::new(0);
static PANIC_HOOK_INSTALLED: AtomicBool = AtomicBool::new(false);

struct EngineSlot {
    engine: Engine,
    cmd_scratch: Vec<u8>,
    snapshot_buf: Vec<u8>,
}

struct RegistryEntry {
    generation: u16,
    slot: Option<EngineSlot>,
}

static mut ENGINE_SLOTS: Vec<RegistryEntry> = Vec::new();

struct PanicBufWriter<'a> {
    buf: &'a mut [u8],
    len: usize,
}

impl std::fmt::Write for PanicBufWriter<'_> {
    fn write_str(&mut self, s: &str) -> std::fmt::Result {
        let avail = self.buf.len().saturating_sub(self.len);
        if avail == 0 || s.is_empty() {
            return Ok(());
        }
        let mut take = s.len().min(avail);
        while take > 0 && !s.is_char_boundary(take) {
            take -= 1;
        }
        if take > 0 {
            self.buf[self.len..self.len + take].copy_from_slice(&s.as_bytes()[..take]);
            self.len += take;
        }
        Ok(())
    }
}

#[cfg(test)]
pub(crate) fn record_panic_message(msg: &str) {
    // SAFETY: wasm32 is single-threaded; tests serialize FFI calls under FFI_TEST_LOCK.
    unsafe {
        let buf = &mut *addr_of_mut!(PANIC_BUF);
        let mut w = PanicBufWriter { buf, len: 0 };
        let _ = w.write_str(msg);
        PANIC_LEN.store(w.len as u32, Ordering::Release);
    }
}

fn install_panic_hook() {
    if PANIC_HOOK_INSTALLED
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return;
    }
    let prev = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        // SAFETY: wasm32 is single-threaded; zero heap allocations while writing panic info.
        unsafe {
            let buf = &mut *addr_of_mut!(PANIC_BUF);
            let mut w = PanicBufWriter { buf, len: 0 };
            let _ = w.write_str("panicked");
            if let Some(loc) = info.location() {
                let _ = write!(w, " at {}:{}:{}", loc.file(), loc.line(), loc.column());
            }
            if let Some(s) = info.payload().downcast_ref::<&str>() {
                let _ = write!(w, ": {s}");
            } else if let Some(s) = info.payload().downcast_ref::<String>() {
                let _ = write!(w, ": {s}");
            }
            PANIC_LEN.store(w.len as u32, Ordering::Release);
        }
        #[cfg(not(target_arch = "wasm32"))]
        prev(info);
        #[cfg(target_arch = "wasm32")]
        let _ = &prev;
    }));
}

#[inline]
fn next_generation(g: u16) -> u16 {
    if g == u16::MAX { 1 } else { g + 1 }
}

#[inline]
fn encode_handle(index: usize, generation: u16) -> u32 {
    ((generation as u32) << 16) | ((index as u32) + 1)
}

#[inline]
fn decode_handle(handle: u32) -> Option<(usize, u16)> {
    let low = (handle & 0xFFFF) as usize;
    let generation = (handle >> 16) as u16;
    if low == 0 || generation == 0 {
        return None;
    }
    Some((low - 1, generation))
}

#[inline]
fn with_slot<R>(handle: u32, default: R, f: impl FnOnce(&EngineSlot) -> R) -> R {
    let Some((idx, generation)) = decode_handle(handle) else {
        return default;
    };
    // SAFETY: wasm32 is single-threaded; closures only inspect state without creating/destroying handles.
    unsafe {
        let slots = &*addr_of_mut!(ENGINE_SLOTS);
        let Some(entry) = slots.get(idx) else {
            return default;
        };
        if entry.generation != generation {
            return default;
        }
        entry.slot.as_ref().map_or(default, f)
    }
}

#[inline]
fn with_slot_mut<R>(handle: u32, default: R, f: impl FnOnce(&mut EngineSlot) -> R) -> R {
    let Some((idx, generation)) = decode_handle(handle) else {
        return default;
    };
    // SAFETY: wasm32 is single-threaded; closures only mutate the selected slot without touching ENGINE_SLOTS.
    unsafe {
        let slots = &mut *addr_of_mut!(ENGINE_SLOTS);
        let Some(entry) = slots.get_mut(idx) else {
            return default;
        };
        if entry.generation != generation {
            return default;
        }
        entry.slot.as_mut().map_or(default, f)
    }
}

/// Create a new isolated engine instance and return its generational C-ABI handle.
/// Handle `0` is always invalid.
#[unsafe(no_mangle)]
pub extern "C" fn engine_create() -> u32 {
    install_panic_hook();
    // SAFETY: wasm32 is single-threaded; no concurrent access to ENGINE_SLOTS.
    unsafe {
        let slots = &mut *addr_of_mut!(ENGINE_SLOTS);
        let new_slot = EngineSlot {
            engine: Engine::new(),
            cmd_scratch: vec![0; INITIAL_CMD_SCRATCH_CAP],
            snapshot_buf: Vec::new(),
        };
        for (idx, entry) in slots.iter_mut().enumerate() {
            if entry.slot.is_none() {
                entry.slot = Some(new_slot);
                return encode_handle(idx, entry.generation);
            }
        }
        if slots.len() >= 0xFFFE {
            return 0;
        }
        let idx = slots.len();
        let generation = 1u16;
        slots.push(RegistryEntry {
            generation,
            slot: Some(new_slot),
        });
        encode_handle(idx, generation)
    }
}

/// Destroy an engine instance by handle and advance its slot generation so stale
/// handles remain inert. Returns `1` if destroyed, `0` if invalid/already freed.
#[unsafe(no_mangle)]
pub extern "C" fn engine_destroy(handle: u32) -> u32 {
    let Some((idx, generation)) = decode_handle(handle) else {
        return 0;
    };
    // SAFETY: wasm32 is single-threaded; no concurrent access to ENGINE_SLOTS.
    unsafe {
        let slots = &mut *addr_of_mut!(ENGINE_SLOTS);
        let Some(entry) = slots.get_mut(idx) else {
            return 0;
        };
        if entry.generation != generation || entry.slot.is_none() {
            return 0;
        }
        entry.slot = None;
        entry.generation = next_generation(entry.generation);
        1
    }
}

/// Pointer to the zero-import UTF-8 panic diagnostic buffer in WASM linear memory.
#[unsafe(no_mangle)]
pub extern "C" fn engine_last_panic_ptr() -> *const u8 {
    // SAFETY: static PANIC_BUF has a fixed address in linear memory.
    unsafe { (*addr_of_mut!(PANIC_BUF)).as_ptr() }
}

/// Byte length of the most recent panic diagnostic message, or `0` when clear.
#[unsafe(no_mangle)]
pub extern "C" fn engine_last_panic_len() -> u32 {
    PANIC_LEN.load(Ordering::Acquire).min(PANIC_BUF_CAP as u32)
}

/// Clear the last panic diagnostic length after host readback.
#[unsafe(no_mangle)]
pub extern "C" fn engine_clear_panic() {
    PANIC_LEN.store(0, Ordering::Release);
}

/// Pointer to the command scratch buffer in WASM linear memory.
/// Returns null if `handle` is invalid.
#[unsafe(no_mangle)]
pub extern "C" fn engine_cmd_scratch_ptr(handle: u32) -> *mut u8 {
    with_slot_mut(handle, std::ptr::null_mut(), |slot| {
        if slot.cmd_scratch.is_empty() {
            std::ptr::null_mut()
        } else {
            slot.cmd_scratch.as_mut_ptr()
        }
    })
}

/// Byte capacity of the command scratch buffer.
#[unsafe(no_mangle)]
pub extern "C" fn engine_cmd_scratch_cap(handle: u32) -> u32 {
    with_slot(handle, 0, |slot| slot.cmd_scratch.len() as u32)
}

/// Ensure the command scratch buffer holds at least `min_bytes` bytes, growing
/// it on demand, and return its linear-memory pointer (re-read `memory.buffer`
/// in JS after calling this, since linear memory may have grown).
#[unsafe(no_mangle)]
pub extern "C" fn engine_cmd_scratch_reserve(handle: u32, min_bytes: u32) -> *mut u8 {
    with_slot_mut(handle, std::ptr::null_mut(), |slot| {
        let needed = min_bytes as usize;
        if needed > slot.cmd_scratch.len() {
            slot.cmd_scratch.resize(needed, 0);
        }
        if slot.cmd_scratch.is_empty() {
            std::ptr::null_mut()
        } else {
            slot.cmd_scratch.as_mut_ptr()
        }
    })
}

/// Parse and apply `byte_len` command bytes previously written into the handle's scratch buffer.
/// Out-of-bounds lengths are clamped to the current scratch buffer length.
/// Call this BEFORE `engine_update()` each frame.
#[unsafe(no_mangle)]
pub extern "C" fn engine_process_cmd_scratch(handle: u32, byte_len: u32) {
    with_slot_mut(handle, (), |slot| {
        let len = (byte_len as usize).min(slot.cmd_scratch.len());
        slot.engine.process_command_bytes(&slot.cmd_scratch[..len]);
    });
}

/// Total command bytes discarded because of an unknown opcode.
#[unsafe(no_mangle)]
pub extern "C" fn engine_dropped_command_bytes(handle: u32) -> u32 {
    with_slot(handle, 0, |slot| slot.engine.dropped_command_bytes())
}

/// Commands rejected because their external entity id, or the render
/// primitive they set, was out of range.
#[unsafe(no_mangle)]
pub extern "C" fn engine_rejected_command_count(handle: u32) -> u32 {
    with_slot(handle, 0, |slot| slot.engine.rejected_command_count())
}

/// Run one frame update. `dt` is seconds since last frame.
#[unsafe(no_mangle)]
pub extern "C" fn engine_update(handle: u32, dt: f32) {
    with_slot_mut(handle, (), |slot| slot.engine.update(dt));
}

/// Returns the number of fixed ticks elapsed.
#[unsafe(no_mangle)]
pub extern "C" fn engine_tick_count(handle: u32) -> u64 {
    with_slot(handle, 0, |slot| slot.engine.tick_count())
}

/// Returns the current sub-step interpolation factor `[0.0, 1.0]`.
#[unsafe(no_mangle)]
pub extern "C" fn engine_interpolation_alpha(handle: u32) -> f32 {
    with_slot(handle, 1.0, |slot| slot.engine.interpolation_alpha())
}

/// Enable or disable render interpolation between fixed ticks (`0` = off, non-zero = on).
#[unsafe(no_mangle)]
pub extern "C" fn engine_set_interpolation(handle: u32, enabled: u32) {
    with_slot_mut(handle, (), |slot| slot.engine.set_interpolation(enabled != 0));
}

/// Configure fixed timestep in seconds (`> 0.0`) or `0.0` for variable-dt mode.
#[unsafe(no_mangle)]
pub extern "C" fn engine_set_fixed_timestep(handle: u32, dt: f32) {
    with_slot_mut(handle, (), |slot| slot.engine.set_fixed_timestep(dt));
}

/// Configure maximum fixed sub-steps executed per frame (`>= 1`).
#[unsafe(no_mangle)]
pub extern "C" fn engine_set_max_sub_steps(handle: u32, max_steps: u32) {
    with_slot_mut(handle, (), |slot| slot.engine.set_max_sub_steps(max_steps));
}

/// Configure simulation time scale (`>= 0.0`, `1.0` normal speed).
#[unsafe(no_mangle)]
pub extern "C" fn engine_set_time_scale(handle: u32, scale: f32) {
    with_slot_mut(handle, (), |slot| slot.engine.set_time_scale(scale));
}

/// Step the simulation synchronously by `ticks` fixed ticks.
#[unsafe(no_mangle)]
pub extern "C" fn engine_step_ticks(handle: u32, ticks: u32) {
    with_slot_mut(handle, (), |slot| slot.engine.step_ticks(ticks));
}

/// Pointer to the transforms buffer (16 f32 per entity, mat4x4).
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_transforms_ptr(handle: u32) -> *const f32 {
    with_slot(handle, std::ptr::null(), |slot| slot.engine.store.gpu_transforms_ptr())
}

/// Number of f32 values in the transforms buffer.
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_transforms_f32_len(handle: u32) -> u32 {
    with_slot(handle, 0, |slot| slot.engine.store.gpu_transforms_f32_len())
}

/// Pointer to the bounds buffer (4 f32 per entity: xyz + radius).
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_bounds_ptr(handle: u32) -> *const f32 {
    with_slot(handle, std::ptr::null(), |slot| slot.engine.store.gpu_bounds_ptr())
}

/// Number of f32 values in the bounds buffer.
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_bounds_f32_len(handle: u32) -> u32 {
    with_slot(handle, 0, |slot| slot.engine.store.gpu_bounds_f32_len())
}

/// Pointer to the render meta buffer (2 u32 per entity: meshHandle + renderPrimitive).
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_render_meta_ptr(handle: u32) -> *const u32 {
    with_slot(handle, std::ptr::null(), |slot| slot.engine.store.gpu_render_meta_ptr())
}

/// Number of u32 values in the render meta buffer.
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_render_meta_len(handle: u32) -> u32 {
    with_slot(handle, 0, |slot| slot.engine.store.gpu_render_meta_len())
}

/// Number of entities in the GPU data buffer.
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_entity_count(handle: u32) -> u32 {
    with_slot(handle, 0, |slot| slot.engine.store.gpu_entity_count())
}

/// Pointer to the texture layer indices buffer (one u32 per entity).
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_tex_indices_ptr(handle: u32) -> *const u32 {
    with_slot(handle, std::ptr::null(), |slot| slot.engine.store.gpu_tex_indices_ptr())
}

/// Number of u32 values in the texture indices buffer.
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_tex_indices_len(handle: u32) -> u32 {
    with_slot(handle, 0, |slot| slot.engine.store.gpu_tex_indices_len())
}

/// Pointer to the prim params buffer (8 f32 per entity).
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_prim_params_ptr(handle: u32) -> *const f32 {
    with_slot(handle, std::ptr::null(), |slot| slot.engine.store.gpu_prim_params_ptr())
}

/// Number of f32 values in the prim params buffer.
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_prim_params_f32_len(handle: u32) -> u32 {
    with_slot(handle, 0, |slot| slot.engine.store.gpu_prim_params_f32_len())
}

/// Pointer to the entity IDs buffer (one u32 per entity: external entity ID for picking).
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_entity_ids_ptr(handle: u32) -> *const u32 {
    with_slot(handle, std::ptr::null(), |slot| slot.engine.store.gpu_entity_ids_ptr())
}

/// Number of u32 values in the entity IDs buffer.
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_entity_ids_len(handle: u32) -> u32 {
    with_slot(handle, 0, |slot| slot.engine.store.gpu_entity_ids_len())
}

/// O(1) lookup from external entity ID to dense GPU SoA slot index (`-1` if absent or invalid handle).
#[unsafe(no_mangle)]
pub extern "C" fn engine_slot_of(handle: u32, ext_id: u32) -> i32 {
    with_slot(handle, -1, |slot| {
        slot.engine.store.entity_map.get(ext_id).map_or(-1, |s| s as i32)
    })
}

/// Live rows whose render meta carries the Transparent bit (bit 8).
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_transparent_count(handle: u32) -> u32 {
    with_slot(handle, 0, |slot| slot.engine.store.transparent_count())
}

/// Generation of the slot -> external id mapping (phase 5b).
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_entity_ids_generation(handle: u32) -> u32 {
    with_slot(handle, 0, |slot| slot.engine.ids_generation())
}

/// Pointer to the compact Light2D slot list.
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_light_slots_ptr(handle: u32) -> *const u32 {
    with_slot(handle, std::ptr::null(), |slot| slot.engine.store.gpu_light_slots_ptr())
}

/// Number of slots in the compact Light2D slot list.
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_light_slots_len(handle: u32) -> u32 {
    with_slot(handle, 0, |slot| slot.engine.store.gpu_light_slots_len())
}

/// Pointer to the compact occluder slot list.
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_occluder_slots_ptr(handle: u32) -> *const u32 {
    with_slot(handle, std::ptr::null(), |slot| slot.engine.store.gpu_occluder_slots_ptr())
}

/// Number of slots in the compact occluder slot list.
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_occluder_slots_len(handle: u32) -> u32 {
    with_slot(handle, 0, |slot| slot.engine.store.gpu_occluder_slots_len())
}

/// Pointer to the compact receiver slot list.
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_receiver_slots_ptr(handle: u32) -> *const u32 {
    with_slot(handle, std::ptr::null(), |slot| slot.engine.store.gpu_receiver_slots_ptr())
}

/// Number of slots in the compact receiver slot list.
#[unsafe(no_mangle)]
pub extern "C" fn engine_gpu_receiver_slots_len(handle: u32) -> u32 {
    with_slot(handle, 0, |slot| slot.engine.store.gpu_receiver_slots_len())
}

/// Generation of the compact lighting slot lists (lights, occluders, receivers).
#[unsafe(no_mangle)]
pub extern "C" fn engine_lighting_index_generation(handle: u32) -> u32 {
    with_slot(handle, 0, |slot| slot.engine.lighting_generation())
}

// ── Dirty staging WASM exports ──────────────────────────────────

/// Returns the number of dirty entities from the last staging collection.
#[unsafe(no_mangle)]
pub extern "C" fn engine_dirty_count(handle: u32) -> u32 {
    with_slot(handle, 0, |slot| slot.engine.store.dirty_count())
}

/// Returns the dirty ratio (dirty / total) from the last staging collection.
#[unsafe(no_mangle)]
pub extern "C" fn engine_dirty_ratio(handle: u32) -> f32 {
    with_slot(handle, 0.0, |slot| slot.engine.store.dirty_ratio())
}

/// Pointer to the staging buffer (32 u32 per dirty entity).
#[unsafe(no_mangle)]
pub extern "C" fn engine_staging_ptr(handle: u32) -> *const u32 {
    with_slot(handle, std::ptr::null(), |slot| slot.engine.store.staging_ptr())
}

/// Number of u32 values in the staging buffer.
#[unsafe(no_mangle)]
pub extern "C" fn engine_staging_u32_len(handle: u32) -> u32 {
    with_slot(handle, 0, |slot| slot.engine.store.staging_u32_len())
}

/// Pointer to the dirty indices buffer (one u32 per dirty entity: destination slot).
#[unsafe(no_mangle)]
pub extern "C" fn engine_staging_indices_ptr(handle: u32) -> *const u32 {
    with_slot(handle, std::ptr::null(), |slot| slot.engine.store.staging_indices_ptr())
}

/// Number of u32 values in the dirty indices buffer.
#[unsafe(no_mangle)]
pub extern "C" fn engine_staging_indices_len(handle: u32) -> u32 {
    with_slot(handle, 0, |slot| slot.engine.store.staging_indices_len())
}

/// Compact the entity map by truncating trailing empty slots.
#[unsafe(no_mangle)]
pub extern "C" fn engine_compact_entity_map(handle: u32) {
    with_slot_mut(handle, (), |slot| slot.engine.store.entity_map.shrink_to_fit());
}

/// Compact the render state / store by releasing excess buffer memory.
#[unsafe(no_mangle)]
pub extern "C" fn engine_compact_render_state(handle: u32) {
    with_slot_mut(handle, (), |slot| {
        slot.engine.shrink_to_fit();
        if slot.cmd_scratch.len() > INITIAL_CMD_SCRATCH_CAP {
            slot.cmd_scratch.truncate(INITIAL_CMD_SCRATCH_CAP);
        }
        slot.cmd_scratch.shrink_to_fit();
        slot.snapshot_buf.clear();
        slot.snapshot_buf.shrink_to_fit();
    });
}

/// Returns the current allocated capacity of the entity map.
#[unsafe(no_mangle)]
pub extern "C" fn engine_entity_map_capacity(handle: u32) -> u32 {
    with_slot(handle, 0, |slot| slot.engine.store.entity_map.capacity() as u32)
}

/// Returns the extrapolated listener X position.
#[unsafe(no_mangle)]
pub extern "C" fn engine_listener_x(handle: u32) -> f32 {
    with_slot(handle, 0.0, |slot| slot.engine.listener_x())
}

/// Returns the extrapolated listener Y position.
#[unsafe(no_mangle)]
pub extern "C" fn engine_listener_y(handle: u32) -> f32 {
    with_slot(handle, 0.0, |slot| slot.engine.listener_y())
}

/// Returns the extrapolated listener Z position.
#[unsafe(no_mangle)]
pub extern "C" fn engine_listener_z(handle: u32) -> f32 {
    with_slot(handle, 0.0, |slot| slot.engine.listener_z())
}

/// Ambient light red channel (CommandType 55).
#[unsafe(no_mangle)]
pub extern "C" fn engine_ambient_r(handle: u32) -> f32 {
    with_slot(handle, 0.0, |slot| slot.engine.ambient_light()[0])
}

/// Ambient light green channel (CommandType 55).
#[unsafe(no_mangle)]
pub extern "C" fn engine_ambient_g(handle: u32) -> f32 {
    with_slot(handle, 0.0, |slot| slot.engine.ambient_light()[1])
}

/// Ambient light blue channel (CommandType 55).
#[unsafe(no_mangle)]
pub extern "C" fn engine_ambient_b(handle: u32) -> f32 {
    with_slot(handle, 0.0, |slot| slot.engine.ambient_light()[2])
}

/// Ambient light intensity multiplier (CommandType 55). Defaults to 1.0.
#[unsafe(no_mangle)]
pub extern "C" fn engine_ambient_intensity(handle: u32) -> f32 {
    with_slot(handle, 1.0, |slot| slot.engine.ambient_light()[3])
}

/// Active lighting backend (CommandType 56): 0=off, 1=lit, 2=gi.
#[unsafe(no_mangle)]
pub extern "C" fn engine_lighting_backend(handle: u32) -> u8 {
    with_slot(handle, 0, |slot| slot.engine.lighting_backend())
}

// ── Physics WASM exports ────────────────────────────────────────

/// Configure the physics world's gravity and scale (`Engine::configure_physics`).
/// Returns 1 on success, or 0 on invalid arguments or invalid handle.
#[cfg(feature = "physics-2d")]
#[unsafe(no_mangle)]
pub extern "C" fn engine_physics_configure(
    handle: u32,
    gravity_x: f32,
    gravity_y: f32,
    units_per_meter: f32,
) -> u32 {
    with_slot_mut(handle, 0, |slot| {
        u32::from(slot.engine.configure_physics(physics::PhysicsConfig {
            units_per_meter,
            gravity: rapier2d::math::Vector::new(gravity_x, gravity_y),
        }))
    })
}

/// Returns the number of active rigid bodies in the physics world.
#[cfg(feature = "physics-2d")]
#[unsafe(no_mangle)]
pub extern "C" fn engine_physics_body_count(handle: u32) -> u32 {
    with_slot(handle, 0, |slot| slot.engine.physics.body_count())
}

/// Pointer to the collision events buffer.
#[cfg(feature = "physics-2d")]
#[unsafe(no_mangle)]
pub extern "C" fn engine_collision_events_ptr(handle: u32) -> *const u8 {
    with_slot(handle, std::ptr::null(), |slot| {
        slot.engine.physics.frame_collision_events.as_ptr() as *const u8
    })
}

/// Number of collision events in the current frame.
#[cfg(feature = "physics-2d")]
#[unsafe(no_mangle)]
pub extern "C" fn engine_collision_events_count(handle: u32) -> u32 {
    with_slot(handle, 0, |slot| slot.engine.physics.frame_collision_events.len() as u32)
}

/// Pointer to the contact force events buffer.
#[cfg(feature = "physics-2d")]
#[unsafe(no_mangle)]
pub extern "C" fn engine_contact_force_events_ptr(handle: u32) -> *const u8 {
    with_slot(handle, std::ptr::null(), |slot| {
        slot.engine.physics.frame_contact_force_events.as_ptr() as *const u8
    })
}

/// Number of contact force events in the current frame.
#[cfg(feature = "physics-2d")]
#[unsafe(no_mangle)]
pub extern "C" fn engine_contact_force_events_count(handle: u32) -> u32 {
    with_slot(handle, 0, |slot| slot.engine.physics.frame_contact_force_events.len() as u32)
}

/// Cast a solid ray and return the external entity ID of the closest hit, or -1.
#[cfg(feature = "physics-2d")]
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn engine_physics_raycast(
    handle: u32,
    ox: f32,
    oy: f32,
    dx: f32,
    dy: f32,
    max_toi: f32,
    flags: u32,
    groups: u32,
    exclude: u32,
) -> i32 {
    with_slot_mut(handle, -1, |slot| {
        slot.engine
            .physics_raycast(ox, oy, dx, dy, max_toi, flags, groups, exclude)
    })
}

/// Pointer to the raycast result: 3 × f32 [toi, normal_x, normal_y].
#[cfg(feature = "physics-2d")]
#[unsafe(no_mangle)]
pub extern "C" fn engine_physics_raycast_result_ptr(handle: u32) -> *const f32 {
    with_slot(handle, std::ptr::null(), |slot| {
        slot.engine.physics.raycast_result.as_ptr()
    })
}

/// Find all entities whose colliders overlap the given AABB.
#[cfg(feature = "physics-2d")]
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn engine_physics_overlap_aabb(
    handle: u32,
    min_x: f32,
    min_y: f32,
    max_x: f32,
    max_y: f32,
    flags: u32,
    groups: u32,
    exclude: u32,
) -> u32 {
    with_slot_mut(handle, 0, |slot| {
        slot.engine
            .physics_overlap_aabb(min_x, min_y, max_x, max_y, flags, groups, exclude)
    })
}

/// Find all entities whose colliders overlap a circle.
#[cfg(feature = "physics-2d")]
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn engine_physics_overlap_circle(
    handle: u32,
    cx: f32,
    cy: f32,
    radius: f32,
    flags: u32,
    groups: u32,
    exclude: u32,
) -> u32 {
    with_slot_mut(handle, 0, |slot| {
        slot.engine
            .physics_overlap_circle(cx, cy, radius, flags, groups, exclude)
    })
}

/// Pointer to the overlap results buffer (u32 entity IDs).
#[cfg(feature = "physics-2d")]
#[unsafe(no_mangle)]
pub extern "C" fn engine_physics_overlap_results_ptr(handle: u32) -> *const u32 {
    with_slot(handle, std::ptr::null(), |slot| {
        slot.engine.physics.overlap_results.as_ptr()
    })
}

/// Query whether a character controller entity is currently grounded.
#[cfg(feature = "physics-2d")]
#[unsafe(no_mangle)]
pub extern "C" fn engine_character_grounded(handle: u32, entity_id: u32) -> u8 {
    with_slot(handle, 255, |slot| {
        match slot.engine.physics.character_map.get(&entity_id) {
            Some(entry) => u8::from(entry.state.grounded),
            None => 255,
        }
    })
}

/// Query whether a character controller entity is currently sliding down a slope.
#[cfg(feature = "physics-2d")]
#[unsafe(no_mangle)]
pub extern "C" fn engine_character_sliding(handle: u32, entity_id: u32) -> u8 {
    with_slot(handle, 255, |slot| {
        match slot.engine.physics.character_map.get(&entity_id) {
            Some(entry) => u8::from(entry.state.is_sliding_down_slope),
            None => 255,
        }
    })
}

/// Number of `[entity_id, state_bits]` pairs in the sorted character controller table.
#[cfg(feature = "physics-2d")]
#[unsafe(no_mangle)]
pub extern "C" fn engine_character_states_count(handle: u32) -> u32 {
    with_slot(handle, 0, |slot| {
        (slot.engine.physics.frame_character_states.len() / 2) as u32
    })
}

/// Pointer to the sorted character states u32 table.
#[cfg(feature = "physics-2d")]
#[unsafe(no_mangle)]
pub extern "C" fn engine_character_states_ptr(handle: u32) -> *const u32 {
    with_slot(handle, std::ptr::null(), |slot| {
        slot.engine.physics.frame_character_states.as_ptr()
    })
}

/// Active physics backend kind compiled into this WASM module: `0 = none`, `1 = lite`, `2 = 2d`.
#[unsafe(no_mangle)]
pub extern "C" fn engine_physics_backend_kind() -> u32 {
    #[cfg(feature = "physics-2d")]
    {
        2
    }
    #[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
    {
        1
    }
    #[cfg(all(not(feature = "physics-2d"), not(feature = "physics-lite")))]
    {
        0
    }
}

/// Pointer to the detailed contacts buffer (`36` bytes per record, C6.2).
#[cfg(feature = "physics-2d")]
#[unsafe(no_mangle)]
pub extern "C" fn engine_detailed_contacts_ptr(handle: u32) -> *const u8 {
    with_slot(handle, std::ptr::null(), |slot| {
        slot.engine.physics.frame_detailed_contacts.as_ptr() as *const u8
    })
}

/// Number of detailed contact records for the current frame.
#[cfg(feature = "physics-2d")]
#[unsafe(no_mangle)]
pub extern "C" fn engine_detailed_contacts_count(handle: u32) -> u32 {
    with_slot(handle, 0, |slot| {
        slot.engine.physics.frame_detailed_contacts.len() as u32
    })
}

/// Pointer to the broken joints buffer (`16` bytes per record, C6.2).
#[cfg(feature = "physics-2d")]
#[unsafe(no_mangle)]
pub extern "C" fn engine_broken_joints_ptr(handle: u32) -> *const u8 {
    with_slot(handle, std::ptr::null(), |slot| {
        slot.engine.physics.frame_broken_joints.as_ptr() as *const u8
    })
}

/// Number of broken joint records for the current frame.
#[cfg(feature = "physics-2d")]
#[unsafe(no_mangle)]
pub extern "C" fn engine_broken_joints_count(handle: u32) -> u32 {
    with_slot(handle, 0, |slot| {
        slot.engine.physics.frame_broken_joints.len() as u32
    })
}

/// Pointer to the character details buffer (`16` bytes per record, C6.2).
#[cfg(feature = "physics-2d")]
#[unsafe(no_mangle)]
pub extern "C" fn engine_character_details_ptr(handle: u32) -> *const u8 {
    with_slot(handle, std::ptr::null(), |slot| {
        slot.engine.physics.frame_character_details.as_ptr() as *const u8
    })
}

/// Number of character detail records for the current frame.
#[cfg(feature = "physics-2d")]
#[unsafe(no_mangle)]
pub extern "C" fn engine_character_details_count(handle: u32) -> u32 {
    with_slot(handle, 0, |slot| {
        slot.engine.physics.frame_character_details.len() as u32
    })
}

/// Read live rigid body state into `query_buf` (32 B). Returns 1 if found, 0 otherwise.
#[cfg(feature = "physics-2d")]
#[unsafe(no_mangle)]
pub extern "C" fn engine_physics_body_state(handle: u32, entity_id: u32) -> u32 {
    with_slot_mut(handle, 0, |slot| slot.engine.physics_body_state(entity_id))
}

/// Pointer to the shared extended physics query output buffer.
#[cfg(feature = "physics-2d")]
#[unsafe(no_mangle)]
pub extern "C" fn engine_physics_query_buf_ptr(handle: u32) -> *const u8 {
    with_slot(handle, std::ptr::null(), |slot| {
        slot.engine.physics.query_buf.as_ptr()
    })
}

/// Cast a ray returning all hits sorted by TOI (16 B per hit in `query_buf`).
#[cfg(feature = "physics-2d")]
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn engine_physics_raycast_all(
    handle: u32,
    ox: f32,
    oy: f32,
    dx: f32,
    dy: f32,
    max_toi: f32,
    flags: u32,
    groups: u32,
    exclude: u32,
) -> u32 {
    with_slot_mut(handle, 0, |slot| {
        slot.engine
            .physics_raycast_all(ox, oy, dx, dy, max_toi, flags, groups, exclude)
    })
}

/// Sweep a shape along `(vx, vy)` up to `max_toi`. Returns closest hit entity ID or -1.
#[cfg(feature = "physics-2d")]
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn engine_physics_cast_shape(
    handle: u32,
    shape_kind: u32,
    px: f32,
    py: f32,
    rot: f32,
    p0: f32,
    p1: f32,
    vx: f32,
    vy: f32,
    max_toi: f32,
    flags: u32,
    groups: u32,
    exclude: u32,
) -> i32 {
    with_slot_mut(handle, -1, |slot| {
        slot.engine.physics_cast_shape(
            shape_kind as u8,
            px,
            py,
            rot,
            p0,
            p1,
            vx,
            vy,
            max_toi,
            flags,
            groups,
            exclude,
        )
    })
}

/// Project `(x, y)` onto the nearest collider. Returns entity ID or -1.
#[cfg(feature = "physics-2d")]
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn engine_physics_project_point(
    handle: u32,
    x: f32,
    y: f32,
    solid: u32,
    flags: u32,
    groups: u32,
    exclude: u32,
) -> i32 {
    with_slot_mut(handle, -1, |slot| {
        slot.engine
            .physics_project_point(x, y, solid != 0, flags, groups, exclude)
    })
}

/// Find all entities containing point `(x, y)` (u32 IDs in `query_buf`).
#[cfg(feature = "physics-2d")]
#[unsafe(no_mangle)]
pub extern "C" fn engine_physics_query_point(
    handle: u32,
    x: f32,
    y: f32,
    flags: u32,
    groups: u32,
    exclude: u32,
) -> u32 {
    with_slot_mut(handle, 0, |slot| {
        slot.engine.physics_query_point(x, y, flags, groups, exclude)
    })
}

/// Return nearest entity ID to `(x, y)` and signed-aware distance record in `query_buf`.
#[cfg(feature = "physics-2d")]
#[unsafe(no_mangle)]
pub extern "C" fn engine_physics_distance(
    handle: u32,
    x: f32,
    y: f32,
    flags: u32,
    groups: u32,
    exclude: u32,
) -> i32 {
    with_slot_mut(handle, -1, |slot| {
        slot.engine.physics_distance(x, y, flags, groups, exclude)
    })
}

/// Find all entities overlapping a shape at `(px, py, rot)` (u32 IDs in `query_buf`).
#[cfg(feature = "physics-2d")]
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn engine_physics_overlap_shape(
    handle: u32,
    shape_kind: u32,
    px: f32,
    py: f32,
    rot: f32,
    p0: f32,
    p1: f32,
    flags: u32,
    groups: u32,
    exclude: u32,
) -> u32 {
    with_slot_mut(handle, 0, |slot| {
        slot.engine
            .physics_overlap_shape(shape_kind as u8, px, py, rot, p0, p1, flags, groups, exclude)
    })
}

// ── Physics-lite WASM exports (identical C-ABI surface when physics-lite without physics-2d) ──

#[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
#[unsafe(no_mangle)]
pub extern "C" fn engine_physics_configure(
    handle: u32,
    gravity_x: f32,
    gravity_y: f32,
    units_per_meter: f32,
) -> u32 {
    with_slot_mut(handle, 0, |slot| {
        u32::from(slot.engine.configure_physics_lite(physics_lite::LiteConfig {
            gravity: [gravity_x, gravity_y],
            units_per_meter,
        }))
    })
}

#[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
#[unsafe(no_mangle)]
pub extern "C" fn engine_physics_body_count(handle: u32) -> u32 {
    with_slot(handle, 0, |slot| slot.engine.physics.body_count())
}

#[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
#[unsafe(no_mangle)]
pub extern "C" fn engine_collision_events_ptr(handle: u32) -> *const u8 {
    with_slot(handle, std::ptr::null(), |slot| {
        slot.engine.physics.frame_collision_events.as_ptr() as *const u8
    })
}

#[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
#[unsafe(no_mangle)]
pub extern "C" fn engine_collision_events_count(handle: u32) -> u32 {
    with_slot(handle, 0, |slot| slot.engine.physics.frame_collision_events.len() as u32)
}

#[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
#[unsafe(no_mangle)]
pub extern "C" fn engine_contact_force_events_ptr(handle: u32) -> *const u8 {
    with_slot(handle, std::ptr::null(), |slot| {
        slot.engine.physics.frame_contact_force_events.as_ptr() as *const u8
    })
}

#[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
#[unsafe(no_mangle)]
pub extern "C" fn engine_contact_force_events_count(handle: u32) -> u32 {
    with_slot(handle, 0, |slot| slot.engine.physics.frame_contact_force_events.len() as u32)
}

#[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn engine_physics_raycast(
    handle: u32, ox: f32, oy: f32, dx: f32, dy: f32, max_toi: f32, flags: u32, groups: u32, exclude: u32,
) -> i32 {
    with_slot_mut(handle, -1, |slot| {
        slot.engine.physics.raycast(ox, oy, dx, dy, max_toi, flags, groups, exclude)
    })
}

#[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
#[unsafe(no_mangle)]
pub extern "C" fn engine_physics_raycast_result_ptr(handle: u32) -> *const f32 {
    with_slot(handle, std::ptr::null(), |slot| slot.engine.physics.raycast_result.as_ptr())
}

#[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn engine_physics_overlap_aabb(
    handle: u32, min_x: f32, min_y: f32, max_x: f32, max_y: f32, flags: u32, groups: u32, exclude: u32,
) -> u32 {
    with_slot_mut(handle, 0, |slot| {
        slot.engine.physics.overlap_aabb(min_x, min_y, max_x, max_y, flags, groups, exclude)
    })
}

#[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn engine_physics_overlap_circle(
    handle: u32, cx: f32, cy: f32, radius: f32, flags: u32, groups: u32, exclude: u32,
) -> u32 {
    with_slot_mut(handle, 0, |slot| {
        slot.engine.physics.overlap_circle(cx, cy, radius, flags, groups, exclude)
    })
}

#[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
#[unsafe(no_mangle)]
pub extern "C" fn engine_physics_overlap_results_ptr(handle: u32) -> *const u32 {
    with_slot(handle, std::ptr::null(), |slot| slot.engine.physics.overlap_results.as_ptr())
}

#[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
#[unsafe(no_mangle)]
pub extern "C" fn engine_character_grounded(handle: u32, entity_id: u32) -> u8 {
    with_slot(handle, 255, |slot| slot.engine.physics.character_grounded(entity_id))
}

#[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
#[unsafe(no_mangle)]
pub extern "C" fn engine_character_sliding(handle: u32, entity_id: u32) -> u8 {
    with_slot(handle, 255, |slot| slot.engine.physics.character_sliding(entity_id))
}

#[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
#[unsafe(no_mangle)]
pub extern "C" fn engine_character_states_count(handle: u32) -> u32 {
    with_slot(handle, 0, |slot| (slot.engine.physics.frame_character_states.len() / 2) as u32)
}

#[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
#[unsafe(no_mangle)]
pub extern "C" fn engine_character_states_ptr(handle: u32) -> *const u32 {
    with_slot(handle, std::ptr::null(), |slot| slot.engine.physics.frame_character_states.as_ptr())
}

#[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
#[unsafe(no_mangle)]
pub extern "C" fn engine_detailed_contacts_ptr(handle: u32) -> *const u8 {
    with_slot(handle, std::ptr::null(), |slot| {
        slot.engine.physics.frame_detailed_contacts.as_ptr() as *const u8
    })
}

#[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
#[unsafe(no_mangle)]
pub extern "C" fn engine_detailed_contacts_count(handle: u32) -> u32 {
    with_slot(handle, 0, |slot| slot.engine.physics.frame_detailed_contacts.len() as u32)
}

#[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
#[unsafe(no_mangle)]
pub extern "C" fn engine_broken_joints_ptr(handle: u32) -> *const u8 {
    with_slot(handle, std::ptr::null(), |slot| {
        slot.engine.physics.frame_broken_joints.as_ptr() as *const u8
    })
}

#[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
#[unsafe(no_mangle)]
pub extern "C" fn engine_broken_joints_count(handle: u32) -> u32 {
    with_slot(handle, 0, |slot| slot.engine.physics.frame_broken_joints.len() as u32)
}

#[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
#[unsafe(no_mangle)]
pub extern "C" fn engine_character_details_ptr(handle: u32) -> *const u8 {
    with_slot(handle, std::ptr::null(), |slot| {
        slot.engine.physics.frame_character_details.as_ptr() as *const u8
    })
}

#[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
#[unsafe(no_mangle)]
pub extern "C" fn engine_character_details_count(handle: u32) -> u32 {
    with_slot(handle, 0, |slot| slot.engine.physics.frame_character_details.len() as u32)
}

#[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
#[unsafe(no_mangle)]
pub extern "C" fn engine_physics_body_state(handle: u32, entity_id: u32) -> u32 {
    with_slot_mut(handle, 0, |slot| slot.engine.physics.body_state(entity_id))
}

#[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
#[unsafe(no_mangle)]
pub extern "C" fn engine_physics_query_buf_ptr(handle: u32) -> *const u8 {
    with_slot(handle, std::ptr::null(), |slot| slot.engine.physics.query_buf.as_ptr())
}

#[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn engine_physics_raycast_all(
    handle: u32, ox: f32, oy: f32, dx: f32, dy: f32, max_toi: f32, flags: u32, groups: u32, exclude: u32,
) -> u32 {
    with_slot_mut(handle, 0, |slot| {
        slot.engine.physics.raycast_all(ox, oy, dx, dy, max_toi, flags, groups, exclude)
    })
}

#[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn engine_physics_cast_shape(
    handle: u32, shape_kind: u32, px: f32, py: f32, rot: f32, p0: f32, p1: f32,
    vx: f32, vy: f32, max_toi: f32, flags: u32, groups: u32, exclude: u32,
) -> i32 {
    with_slot_mut(handle, -1, |slot| {
        slot.engine.physics.cast_shape(shape_kind as u8, px, py, rot, p0, p1, vx, vy, max_toi, flags, groups, exclude)
    })
}

#[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
#[unsafe(no_mangle)]
pub extern "C" fn engine_physics_project_point(
    handle: u32, x: f32, y: f32, solid: u32, flags: u32, groups: u32, exclude: u32,
) -> i32 {
    with_slot_mut(handle, -1, |slot| {
        slot.engine.physics.project_point(x, y, solid != 0, flags, groups, exclude)
    })
}

#[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
#[unsafe(no_mangle)]
pub extern "C" fn engine_physics_query_point(
    handle: u32, x: f32, y: f32, flags: u32, groups: u32, exclude: u32,
) -> u32 {
    with_slot_mut(handle, 0, |slot| {
        slot.engine.physics.query_point(x, y, flags, groups, exclude)
    })
}

#[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
#[unsafe(no_mangle)]
pub extern "C" fn engine_physics_distance(
    handle: u32, x: f32, y: f32, flags: u32, groups: u32, exclude: u32,
) -> i32 {
    with_slot_mut(handle, -1, |slot| {
        slot.engine.physics.distance(x, y, flags, groups, exclude)
    })
}

#[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn engine_physics_overlap_shape(
    handle: u32, shape_kind: u32, px: f32, py: f32, rot: f32, p0: f32, p1: f32, flags: u32, groups: u32, exclude: u32,
) -> u32 {
    with_slot_mut(handle, 0, |slot| {
        slot.engine.physics.overlap_shape(shape_kind as u8, px, py, rot, p0, p1, flags, groups, exclude)
    })
}

// ── Dev-tools WASM exports ──────────────────────────────────────

/// Returns the number of active entities (dev-tools only).
#[cfg(feature = "dev-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn engine_debug_entity_count(handle: u32) -> u32 {
    with_slot(handle, 0, |slot| slot.engine.debug_entity_count())
}

/// Write mapped external entity IDs into a caller-provided buffer.
#[cfg(feature = "dev-tools")]
#[unsafe(no_mangle)]
#[allow(clippy::not_unsafe_ptr_arg_deref)]
pub extern "C" fn engine_debug_list_entities(
    handle: u32,
    out_ptr: *mut u32,
    out_len: u32,
    flags: u32,
) -> u32 {
    if out_ptr.is_null() || out_len == 0 {
        return 0;
    }
    with_slot_mut(handle, 0, |slot| {
        // SAFETY: non-null pointer valid for `out_len` elements by caller contract.
        let out = unsafe { std::slice::from_raw_parts_mut(out_ptr, out_len as usize) };
        let active_only = (flags & 1) != 0;
        slot.engine.debug_list_entities(out, active_only)
    })
}

/// Serialize all components of the given entity into TLV format.
#[cfg(feature = "dev-tools")]
#[unsafe(no_mangle)]
#[allow(clippy::not_unsafe_ptr_arg_deref)]
pub extern "C" fn engine_debug_get_components(
    handle: u32,
    entity_id: u32,
    out_ptr: *mut u8,
    out_len: u32,
) -> u32 {
    if out_ptr.is_null() || out_len == 0 {
        return 0;
    }
    with_slot_mut(handle, 0, |slot| {
        // SAFETY: non-null pointer valid for `out_len` bytes by caller contract.
        let out = unsafe { std::slice::from_raw_parts_mut(out_ptr, out_len as usize) };
        slot.engine.debug_get_components(entity_id, out)
    })
}

/// Generate wireframe line vertices for bounding sphere visualization.
#[cfg(feature = "dev-tools")]
#[unsafe(no_mangle)]
#[allow(clippy::not_unsafe_ptr_arg_deref)]
pub extern "C" fn engine_debug_generate_lines(
    handle: u32,
    vert_ptr: *mut f32,
    color_ptr: *mut f32,
    max_verts: u32,
) -> u32 {
    if vert_ptr.is_null() || color_ptr.is_null() || max_verts == 0 {
        return 0;
    }
    let Some(vert_len) = (max_verts as usize).checked_mul(3) else {
        return 0;
    };
    let Some(color_len) = (max_verts as usize).checked_mul(4) else {
        return 0;
    };
    with_slot(handle, 0, |slot| {
        // SAFETY: non-null pointers valid for checked lengths by caller contract.
        let verts = unsafe { std::slice::from_raw_parts_mut(vert_ptr, vert_len) };
        let colors = unsafe { std::slice::from_raw_parts_mut(color_ptr, color_len) };
        slot.engine.debug_generate_lines(verts, colors, max_verts)
    })
}

/// Reset the engine to its initial state.
#[unsafe(no_mangle)]
pub extern "C" fn engine_reset(handle: u32) {
    with_slot_mut(handle, (), |slot| slot.engine.reset());
}

/// Create a binary snapshot of the current engine state into the slot's snapshot buffer.
#[unsafe(no_mangle)]
pub extern "C" fn engine_snapshot_create(handle: u32) -> u32 {
    with_slot_mut(handle, 0, |slot| {
        slot.snapshot_buf = slot.engine.snapshot_create();
        slot.snapshot_buf.len() as u32
    })
}

/// Pointer to the internal snapshot buffer after `engine_snapshot_create()`.
#[unsafe(no_mangle)]
pub extern "C" fn engine_snapshot_ptr(handle: u32) -> *const u8 {
    with_slot(handle, std::ptr::null(), |slot| {
        if slot.snapshot_buf.is_empty() {
            std::ptr::null()
        } else {
            slot.snapshot_buf.as_ptr()
        }
    })
}

/// Byte length of the current internal snapshot buffer.
#[unsafe(no_mangle)]
pub extern "C" fn engine_snapshot_len(handle: u32) -> u32 {
    with_slot(handle, 0, |slot| slot.snapshot_buf.len() as u32)
}

/// Resize the internal snapshot buffer to `byte_len` bytes for JS upload.
#[unsafe(no_mangle)]
pub extern "C" fn engine_snapshot_alloc(handle: u32, byte_len: u32) -> *mut u8 {
    with_slot_mut(handle, std::ptr::null_mut(), |slot| {
        slot.snapshot_buf.resize(byte_len as usize, 0);
        if slot.snapshot_buf.is_empty() {
            std::ptr::null_mut()
        } else {
            slot.snapshot_buf.as_mut_ptr()
        }
    })
}

/// Restore engine state from the first `byte_len` bytes previously written into `snapshot_buf`.
#[unsafe(no_mangle)]
pub extern "C" fn engine_snapshot_restore(handle: u32, byte_len: u32) -> u32 {
    with_slot_mut(handle, 0, |slot| {
        let len = (byte_len as usize).min(slot.snapshot_buf.len());
        let data = slot.snapshot_buf[..len].to_vec();
        u32::from(slot.engine.snapshot_restore(&data))
    })
}

/// Pointer to the physics debug line buffer (physics-debug builds only).
#[cfg(feature = "physics-debug")]
#[unsafe(no_mangle)]
pub extern "C" fn engine_physics_debug_ptr(handle: u32) -> *const f32 {
    with_slot(handle, std::ptr::null(), |slot| slot.engine.debug_lines.as_ptr())
}

/// Length in f32 elements of the physics debug line buffer.
#[cfg(feature = "physics-debug")]
#[unsafe(no_mangle)]
pub extern "C" fn engine_physics_debug_f32_len(handle: u32) -> u32 {
    with_slot(handle, 0, |slot| slot.engine.debug_lines.len() as u32)
}

/// Canonical FNV-1a 64 hash of the simulation state.
#[unsafe(no_mangle)]
pub extern "C" fn engine_state_hash(handle: u32) -> u64 {
    with_slot(handle, 0, |slot| slot.engine.state_hash())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    static FFI_TEST_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn cmd_scratch_initial_cap_reserve_and_clamped_process() {
        let _guard = FFI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let h = engine_create();
        let initial_cap = engine_cmd_scratch_cap(h);
        assert!(initial_cap >= 65_536);
        let ptr = engine_cmd_scratch_ptr(h);
        assert!(!ptr.is_null());

        // Write one v2 SpawnEntity command: [type=1, flags=0, len=1 (u16 LE), entity_id=7 (u32 LE), is_2d=1, pad]
        let packet = [1u8, 0, 1, 0, 7, 0, 0, 0, 1, 0, 0, 0];
        unsafe {
            std::ptr::copy_nonoverlapping(packet.as_ptr(), ptr, packet.len());
        }
        engine_process_cmd_scratch(h, packet.len() as u32);
        engine_update(h, 1.0 / 60.0);
        assert_eq!(engine_gpu_entity_count(h), 1);

        // Grow scratch above 64 KB and verify reserve returns non-null pointer with updated cap.
        let grown_ptr = engine_cmd_scratch_reserve(h, 131_072);
        assert!(!grown_ptr.is_null());
        assert!(engine_cmd_scratch_cap(h) >= 131_072);

        // Passing byte_len > cap clamps cleanly without panic or OOB read.
        let spawn_two = [1u8, 0, 1, 0, 8, 0, 0, 0, 1, 0, 0, 0];
        unsafe {
            std::ptr::copy_nonoverlapping(spawn_two.as_ptr(), grown_ptr, spawn_two.len());
        }
        engine_process_cmd_scratch(h, u32::MAX);
        engine_update(h, 1.0 / 60.0);
        assert!(engine_gpu_entity_count(h) >= 1);
        assert_eq!(engine_destroy(h), 1);
    }

    #[cfg(feature = "physics-2d")]
    #[test]
    fn physics_configure_returns_u32_one_or_zero() {
        let _guard = FFI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let h = engine_create();
        let ok: u32 = engine_physics_configure(h, 0.0, -9.81, 100.0);
        assert_eq!(ok, 1);
        assert_eq!(engine_physics_configure(h, 0.0, f32::NAN, 100.0), 0);
        assert_eq!(engine_physics_configure(h, 0.0, -9.81, 0.0), 0);
        assert_eq!(engine_physics_configure(h, 0.0, -9.81, -5.0), 0);
        assert_eq!(engine_destroy(h), 1);
    }

    #[test]
    fn snapshot_c_abi_roundtrip() {
        let _guard = FFI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let h = engine_create();
        let ptr = engine_cmd_scratch_ptr(h);
        let spawn = [1u8, 0, 1, 0, 42, 0, 0, 0, 1, 0, 0, 0];
        unsafe {
            std::ptr::copy_nonoverlapping(spawn.as_ptr(), ptr, spawn.len());
        }
        engine_process_cmd_scratch(h, spawn.len() as u32);
        engine_update(h, 1.0 / 60.0);
        assert_eq!(engine_gpu_entity_count(h), 1);

        let snap_len = engine_snapshot_create(h);
        assert!(snap_len > 0);
        assert_eq!(engine_snapshot_len(h), snap_len);
        let snap_ptr = engine_snapshot_ptr(h);
        assert!(!snap_ptr.is_null());
        let saved = unsafe { std::slice::from_raw_parts(snap_ptr, snap_len as usize) }.to_vec();

        engine_reset(h);
        engine_update(h, 1.0 / 60.0);
        assert_eq!(engine_gpu_entity_count(h), 0);

        let alloc_ptr = engine_snapshot_alloc(h, saved.len() as u32);
        assert!(!alloc_ptr.is_null());
        unsafe {
            std::ptr::copy_nonoverlapping(saved.as_ptr(), alloc_ptr, saved.len());
        }
        let ok: u32 = engine_snapshot_restore(h, saved.len() as u32);
        assert_eq!(ok, 1);
        engine_update(h, 1.0 / 60.0);
        assert_eq!(engine_gpu_entity_count(h), 1);

        // Corrupted payload must fail with 0.
        let bad = [0xffu8, 0x00, 0x01, 0x02];
        let bad_ptr = engine_snapshot_alloc(h, bad.len() as u32);
        unsafe {
            std::ptr::copy_nonoverlapping(bad.as_ptr(), bad_ptr, bad.len());
        }
        assert_eq!(engine_snapshot_restore(h, bad.len() as u32), 0);
        assert_eq!(engine_destroy(h), 1);
    }

    #[cfg(feature = "physics-2d")]
    #[test]
    fn missing_controller_returns_255_and_states_table_starts_empty() {
        let _guard = FFI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let h = engine_create();
        assert_eq!(engine_character_grounded(h, 999), 255);
        assert_eq!(engine_character_sliding(h, 999), 255);
        assert_eq!(engine_character_states_count(h), 0);
        let _ptr = engine_character_states_ptr(h);
        assert_eq!(engine_destroy(h), 1);
    }

    #[cfg(feature = "dev-tools")]
    #[test]
    fn debug_ffi_exports_reject_null_and_overflow_inputs() {
        let _guard = FFI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let h = engine_create();
        assert_eq!(engine_debug_list_entities(h, std::ptr::null_mut(), 16, 0), 0);
        assert_eq!(engine_debug_get_components(h, 1, std::ptr::null_mut(), 16), 0);
        let mut dummy = [0.0f32; 8];
        assert_eq!(
            engine_debug_generate_lines(h, std::ptr::null_mut(), dummy.as_mut_ptr(), 4),
            0
        );
        assert_eq!(
            engine_debug_generate_lines(h, dummy.as_mut_ptr(), std::ptr::null_mut(), 4),
            0
        );
        assert_eq!(
            engine_debug_generate_lines(h, dummy.as_mut_ptr(), dummy.as_mut_ptr(), u32::MAX),
            0
        );
        assert_eq!(engine_destroy(h), 1);
    }

    #[test]
    fn compact_render_state_shrinks_cmd_scratch_and_aux_buffers() {
        let _guard = FFI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let h = engine_create();

        let ptr = engine_cmd_scratch_reserve(h, 262_144);
        assert!(!ptr.is_null());
        assert!(engine_cmd_scratch_cap(h) >= 262_144);

        {
            let alloc_ptr = engine_snapshot_alloc(h, 4096);
            assert!(!alloc_ptr.is_null());
            assert_eq!(engine_snapshot_len(h), 4096);
            with_slot(h, (), |s| assert!(s.snapshot_buf.capacity() >= 4096));
        }

        #[cfg(feature = "physics-debug")]
        with_slot_mut(h, (), |s| {
            s.engine.debug_lines.resize(1024, 1.0);
            s.engine.debug_render_enabled = false;
        });

        #[cfg(feature = "physics-2d")]
        with_slot_mut(h, (), |s| {
            let e = &mut s.engine;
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
        });

        engine_compact_render_state(h);

        assert_eq!(engine_cmd_scratch_cap(h), INITIAL_CMD_SCRATCH_CAP as u32);
        with_slot(h, (), |s| assert_eq!(s.cmd_scratch.capacity(), INITIAL_CMD_SCRATCH_CAP));

        assert_eq!(engine_snapshot_len(h), 0);
        with_slot(h, (), |s| assert_eq!(s.snapshot_buf.capacity(), 0));

        #[cfg(feature = "physics-debug")]
        with_slot(h, (), |s| assert_eq!(s.engine.debug_lines.capacity(), 0));

        #[cfg(feature = "physics-2d")]
        with_slot(h, (), |s| {
            let phys = &s.engine.physics;
            assert_eq!(phys.overlap_results.capacity(), 0);
            assert_eq!(phys.frame_character_states.capacity(), 0);
            assert_eq!(phys.pending_moves.capacity(), 0);
            assert_eq!(phys.removed_colliders.capacity(), 0);
            assert_eq!(phys.collider_to_entity.capacity(), 0);
            assert_eq!(phys.joint_map.capacity(), 0);
            assert_eq!(phys.pending_joint_overrides.capacity(), 0);
            assert_eq!(phys.character_map.capacity(), 0);
        });

        assert_eq!(engine_destroy(h), 1);
    }

    #[test]
    fn c12_multi_handle_isolation_generational_reuse_and_panic_buffer() {
        let _guard = FFI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let h1 = engine_create();
        let h2 = engine_create();
        assert_ne!(h1, 0);
        assert_ne!(h2, 0);
        assert_ne!(h1, h2);

        // Spawn 2 entities in h1, 1 entity in h2 (v2 12-byte aligned packets)
        let pkt_a = [
            1u8, 0, 1, 0, 10, 0, 0, 0, 1, 0, 0, 0,
            1u8, 0, 1, 0, 11, 0, 0, 0, 1, 0, 0, 0,
        ];
        let p1 = engine_cmd_scratch_ptr(h1);
        unsafe { std::ptr::copy_nonoverlapping(pkt_a.as_ptr(), p1, pkt_a.len()); }
        engine_process_cmd_scratch(h1, pkt_a.len() as u32);
        engine_update(h1, 1.0 / 60.0);

        let pkt_b = [1u8, 0, 1, 0, 20, 0, 0, 0, 1, 0, 0, 0];
        let p2 = engine_cmd_scratch_ptr(h2);
        unsafe { std::ptr::copy_nonoverlapping(pkt_b.as_ptr(), p2, pkt_b.len()); }
        engine_process_cmd_scratch(h2, pkt_b.len() as u32);
        engine_update(h2, 1.0 / 60.0);

        assert_eq!(engine_gpu_entity_count(h1), 2);
        assert_eq!(engine_gpu_entity_count(h2), 1);

        // Destroy h1: stale h1 becomes safe no-op/0, h2 stays intact, new handle gets bumped generation
        assert_eq!(engine_destroy(h1), 1);
        assert_eq!(engine_destroy(h1), 0);
        assert_eq!(engine_gpu_entity_count(h1), 0);
        assert_eq!(engine_gpu_entity_count(0), 0);
        assert_eq!(engine_gpu_entity_count(h2), 1);

        let h3 = engine_create();
        assert_ne!(h3, 0);
        assert_ne!(h3, h1);
        assert_eq!(engine_destroy(h3), 1);
        assert_eq!(engine_destroy(h2), 1);

        // Zero-import panic diagnostic buffer test (including UTF-8 multi-byte truncation <= 1024 B)
        engine_clear_panic();
        assert_eq!(engine_last_panic_len(), 0);
        let long_msg = "é".repeat(700); // 1400 bytes UTF-8
        record_panic_message(&long_msg);
        let len = engine_last_panic_len() as usize;
        assert!(len > 0 && len <= PANIC_BUF_CAP);
        let ptr = engine_last_panic_ptr();
        let slice = unsafe { std::slice::from_raw_parts(ptr, len) };
        assert!(std::str::from_utf8(slice).is_ok());
        engine_clear_panic();
        assert_eq!(engine_last_panic_len(), 0);
    }

    #[test]
    fn c24_engine_slot_of_tracks_dense_slot_and_swap_remove() {
        let _guard = FFI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let h = engine_create();
        assert_eq!(engine_slot_of(0, 10), -1);
        assert_eq!(engine_slot_of(h, 10), -1);

        // Spawn entities 10 and 20
        let spawn_pkt = [
            1u8, 0, 1, 0, 10, 0, 0, 0, 1, 0, 0, 0,
            1u8, 0, 1, 0, 20, 0, 0, 0, 1, 0, 0, 0,
        ];
        let ptr = engine_cmd_scratch_ptr(h);
        unsafe { std::ptr::copy_nonoverlapping(spawn_pkt.as_ptr(), ptr, spawn_pkt.len()); }
        engine_process_cmd_scratch(h, spawn_pkt.len() as u32);
        engine_update(h, 1.0 / 60.0);

        assert_eq!(engine_slot_of(h, 10), 0);
        assert_eq!(engine_slot_of(h, 20), 1);

        // Despawn 10 -> swap-remove moves 20 into slot 0
        let despawn_pkt = [2u8, 0, 0, 0, 10, 0, 0, 0];
        let ptr = engine_cmd_scratch_ptr(h);
        unsafe { std::ptr::copy_nonoverlapping(despawn_pkt.as_ptr(), ptr, despawn_pkt.len()); }
        engine_process_cmd_scratch(h, despawn_pkt.len() as u32);
        engine_update(h, 1.0 / 60.0);

        assert_eq!(engine_slot_of(h, 10), -1);
        assert_eq!(engine_slot_of(h, 20), 0);

        assert_eq!(engine_destroy(h), 1);
        assert_eq!(engine_slot_of(h, 20), -1);
    }
}
