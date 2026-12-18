//! Unified GPU-native Structure-of-Arrays (SoA) entity store (`HyperionStore`).
//!
//! Replaces both `hecs::World` and the intermediate `RenderState` shadow copy.
//! Every live entity occupies a dense slot `0..count`, relocated in `O(1)` via
//! swap-remove on despawn while preserving external IDs through `EntityMap`.

use glam::Mat4;

use crate::components::{
    PRIM_TYPE_LIGHT2D, RENDER_META_ALPHA_CUTOUT_BIT, RENDER_META_CASTS_SHADOW_BIT,
    RENDER_META_ENTITY_BLEND_MASK, RENDER_META_ENTITY_BLEND_SHIFT, RENDER_META_HIDDEN_BIT,
    RENDER_META_LIGHT_MASK_MASK, RENDER_META_LIGHT_MASK_SHIFT, RENDER_META_PRIM_TYPE_MASK,
    RENDER_META_RECEIVES_LIGHT_BIT, RENDER_META_TRANSPARENT_BIT,
};
use crate::dirty_tracker::DirtyTracker;
use crate::entity_map::{EntityMap, MAX_EXTERNAL_ID};
use crate::protocol_gen::{
    RENDER_META0_ALPHA_MASK, RENDER_META0_ALPHA_SHIFT, RENDER_META0_MESH_MASK,
};

pub use crate::protocol_gen::STAGING_STRIDE;
pub const MAX_HIERARCHY_DEPTH: usize = 64;
pub const NO_LINK: u32 = u32::MAX;

pub const FLAG_ACTIVE: u32 = 1 << 0;
pub const FLAG_IS_2D: u32 = 1 << 1;
pub const FLAG_HAS_DEPTH: u32 = 1 << 2;
pub const FLAG_BOUNDS_OVERRIDE: u32 = 1 << 3;
pub const FLAG_PHYSICS_CONTROLLED: u32 = 1 << 4;
pub const FLAG_HAS_LIGHT_FLAGS: u32 = 1 << 5;
pub const FLAG_HAS_VELOCITY: u32 = 1 << 6;
pub const FLAG_INTERP_SNAP: u32 = 1 << 7;
pub const FLAG_HAS_PREV_DELTA: u32 = 1 << 8;
pub const FLAG_LOCAL_HIDDEN: u32 = 1 << 9;
pub const FLAG_EXPLICIT_TRANSPARENT: u32 = 1 << 10;

const IDENTITY_MAT4: [f32; 16] = [
    1.0, 0.0, 0.0, 0.0, // col 0
    0.0, 1.0, 0.0, 0.0, // col 1
    0.0, 0.0, 1.0, 0.0, // col 2
    0.0, 0.0, 0.0, 1.0, // col 3
];

/// Dense SoA entity storage owning both simulation columns and the 6 GPU SoA
/// buffers read directly by TypeScript / WebGPU.
pub struct HyperionStore {
    // ── 6 GPU SoA columns (dense 0..count) ───────────────────────
    gpu_transforms: Vec<f32>,  // 16 f32 / slot (mat4x4 col-major)
    gpu_bounds: Vec<f32>,      //  4 f32 / slot (world xyz + bounding radius)
    gpu_render_meta: Vec<u32>, //  2 u32 / slot (mesh_handle, prim|hidden|transp|light)
    gpu_tex_indices: Vec<u32>, //  1 u32 / slot (packed texture layer index)
    gpu_prim_params: Vec<f32>, //  8 f32 / slot (primitive parameters)
    gpu_entity_ids: Vec<u32>,  //  1 u32 / slot (external entity ID)

    // ── Simulation columns (dense 0..count) ──────────────────────
    pub(crate) flags: Vec<u32>,
    /// 3D: world-or-local `Position` `[x, y, z]`.
    /// 2D: `Transform2D.{x, y}` in `[0..2]` and `Depth` in `[2]` (`0.0` if `!FLAG_HAS_DEPTH`).
    pub(crate) pos: Vec<[f32; 3]>,
    /// 3D: `Quat [x, y, z, w]`. 2D: `[angle_rad, 0.0, 0.0, 1.0]`.
    pub(crate) rot: Vec<[f32; 4]>,
    /// 3D: `Scale [sx, sy, sz]`. 2D: `[sx, sy, 1.0]`.
    pub(crate) scale: Vec<[f32; 3]>,
    pub(crate) velocity: Vec<[f32; 3]>,
    pub(crate) pivot: Vec<[f32; 2]>,
    pub(crate) skew: Vec<[f32; 2]>,
    pub(crate) local_alpha: Vec<f32>,
    pub(crate) effective_alpha: Vec<f32>,
    pub(crate) prev_pos: Vec<[f32; 3]>,
    pub(crate) prev_rot: Vec<[f32; 4]>,
    pub(crate) prev_scale: Vec<[f32; 3]>,
    slot_to_interp_idx: Vec<u32>,
    pub(crate) interpolating_slots: Vec<u32>,

    // ── Intrusive O(1) hierarchy using external IDs (swap-remove safe) ──
    pub(crate) parent_ext: Vec<u32>,
    pub(crate) first_child_ext: Vec<u32>,
    pub(crate) next_sibling_ext: Vec<u32>,
    pub(crate) prev_sibling_ext: Vec<u32>,

    // ── Compact lighting indices & O(1) counters ───────────────────
    slot_to_light_idx: Vec<u32>,
    gpu_light_slots: Vec<u32>,
    slot_to_occluder_idx: Vec<u32>,
    gpu_occluder_slots: Vec<u32>,
    slot_to_receiver_idx: Vec<u32>,
    gpu_receiver_slots: Vec<u32>,
    count: u32,
    parented_count: u32,
    nonzero_velocity_count: u32,
    transparent_count: u32,

    // ── Lookup, dirty tracking & reusable per-frame scratch ──────
    pub entity_map: EntityMap,
    pub dirty_tracker: DirtyTracker,
    ids_changed: bool,
    lighting_changed: bool,
    staging_cache: Vec<u32>,
    staging_indices_cache: Vec<u32>,
    staging_dirty_count: u32,
    staging_dirty_ratio: f32,

    // Reusable scratch buffers for `systems::transform_and_propagate` (zero per-frame alloc)
    pub(crate) hier_roots: Vec<(u32, u8)>,
    pub(crate) hier_children: Vec<u32>,
    pub(crate) hier_stack: Vec<(u32, u8)>,
}

impl HyperionStore {
    pub fn new() -> Self {
        Self {
            gpu_transforms: Vec::new(),
            gpu_bounds: Vec::new(),
            gpu_render_meta: Vec::new(),
            gpu_tex_indices: Vec::new(),
            gpu_prim_params: Vec::new(),
            gpu_entity_ids: Vec::new(),
            flags: Vec::new(),
            pos: Vec::new(),
            rot: Vec::new(),
            scale: Vec::new(),
            velocity: Vec::new(),
            pivot: Vec::new(),
            skew: Vec::new(),
            local_alpha: Vec::new(),
            effective_alpha: Vec::new(),
            prev_pos: Vec::new(),
            prev_rot: Vec::new(),
            prev_scale: Vec::new(),
            slot_to_interp_idx: Vec::new(),
            interpolating_slots: Vec::new(),
            parent_ext: Vec::new(),
            first_child_ext: Vec::new(),
            next_sibling_ext: Vec::new(),
            prev_sibling_ext: Vec::new(),
            slot_to_light_idx: Vec::new(),
            gpu_light_slots: Vec::new(),
            slot_to_occluder_idx: Vec::new(),
            gpu_occluder_slots: Vec::new(),
            slot_to_receiver_idx: Vec::new(),
            gpu_receiver_slots: Vec::new(),
            count: 0,
            parented_count: 0,
            nonzero_velocity_count: 0,
            transparent_count: 0,
            entity_map: EntityMap::new(),
            dirty_tracker: DirtyTracker::new(),
            ids_changed: false,
            lighting_changed: false,
            staging_cache: Vec::new(),
            staging_indices_cache: Vec::new(),
            staging_dirty_count: 0,
            staging_dirty_ratio: 0.0,
            hier_roots: Vec::new(),
            hier_children: Vec::new(),
            hier_stack: Vec::new(),
        }
    }

    pub fn reserve_additional(&mut self, additional: usize) {
        self.gpu_transforms.reserve(additional * 16);
        self.gpu_bounds.reserve(additional * 4);
        self.gpu_render_meta.reserve(additional * 2);
        self.gpu_tex_indices.reserve(additional);
        self.gpu_prim_params.reserve(additional * 8);
        self.gpu_entity_ids.reserve(additional);
        self.flags.reserve(additional);
        self.pos.reserve(additional);
        self.rot.reserve(additional);
        self.scale.reserve(additional);
        self.velocity.reserve(additional);
        self.pivot.reserve(additional);
        self.skew.reserve(additional);
        self.local_alpha.reserve(additional);
        self.effective_alpha.reserve(additional);
        self.prev_pos.reserve(additional);
        self.prev_rot.reserve(additional);
        self.prev_scale.reserve(additional);
        self.slot_to_interp_idx.reserve(additional);
        self.parent_ext.reserve(additional);
        self.first_child_ext.reserve(additional);
        self.next_sibling_ext.reserve(additional);
        self.prev_sibling_ext.reserve(additional);
        self.slot_to_light_idx.reserve(additional);
        self.slot_to_occluder_idx.reserve(additional);
        self.slot_to_receiver_idx.reserve(additional);
        self.dirty_tracker
            .ensure_capacity(self.count as usize + additional);
    }

    /// Number of live entities in the store.
    #[inline]
    pub fn len(&self) -> usize {
        self.count as usize
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.count == 0
    }

    #[inline]
    pub fn parented_count(&self) -> u32 {
        self.parented_count
    }

    #[inline]
    pub fn nonzero_velocity_count(&self) -> u32 {
        self.nonzero_velocity_count
    }

    #[inline]
    pub fn transparent_count(&self) -> u32 {
        self.transparent_count
    }

    #[inline]
    pub fn slot_of(&self, ext_id: u32) -> Option<usize> {
        self.entity_map.get(ext_id).map(|s| s as usize)
    }

    #[inline]
    pub fn ext_id_of(&self, slot: usize) -> u32 {
        self.gpu_entity_ids[slot]
    }

    #[inline]
    pub fn is_active(&self, slot: usize) -> bool {
        self.flags[slot] & FLAG_ACTIVE != 0
    }

    /// Set `FLAG_ACTIVE` on `slot`, marking all dirty domains when re-activated.
    pub fn set_active(&mut self, slot: usize, active: bool) {
        let was_active = self.flags[slot] & FLAG_ACTIVE != 0;
        if active {
            self.flags[slot] |= FLAG_ACTIVE;
            if !was_active {
                self.dirty_tracker.mark_all_dirty(slot);
            }
        } else {
            self.flags[slot] &= !FLAG_ACTIVE;
        }
    }

    #[inline]
    pub fn is_2d(&self, slot: usize) -> bool {
        self.flags[slot] & FLAG_IS_2D != 0
    }

    #[inline]
    pub fn has_depth(&self, slot: usize) -> bool {
        self.flags[slot] & FLAG_HAS_DEPTH != 0
    }

    #[inline]
    pub fn is_bounds_override(&self, slot: usize) -> bool {
        self.flags[slot] & FLAG_BOUNDS_OVERRIDE != 0
    }

    #[inline]
    pub fn is_physics_controlled(&self, slot: usize) -> bool {
        self.flags[slot] & FLAG_PHYSICS_CONTROLLED != 0
    }

    #[inline]
    pub fn has_light_flags(&self, slot: usize) -> bool {
        self.flags[slot] & FLAG_HAS_LIGHT_FLAGS != 0
    }
    #[inline]
    pub fn pos(&self, slot: usize) -> [f32; 3] {
        self.pos[slot]
    }
    #[inline]
    pub fn rot(&self, slot: usize) -> [f32; 4] {
        self.rot[slot]
    }
    #[inline]
    pub fn parent_ext(&self, slot: usize) -> u32 {
        self.parent_ext[slot]
    }

    #[inline]
    pub fn has_velocity(&self, slot: usize) -> bool {
        self.flags[slot] & FLAG_HAS_VELOCITY != 0
    }

    #[inline]
    pub fn render_primitive(&self, slot: usize) -> u8 {
        (self.gpu_render_meta[slot * 2 + 1] & RENDER_META_PRIM_TYPE_MASK) as u8
    }

    #[inline]
    pub fn is_transparent(&self, slot: usize) -> bool {
        self.gpu_render_meta[slot * 2 + 1] & RENDER_META_TRANSPARENT_BIT != 0
    }

    #[inline]
    pub fn is_hidden(&self, slot: usize) -> bool {
        self.gpu_render_meta[slot * 2 + 1] & RENDER_META_HIDDEN_BIT != 0
    }

    #[inline]
    pub fn is_local_hidden(&self, slot: usize) -> bool {
        self.flags[slot] & FLAG_LOCAL_HIDDEN != 0
    }

    #[inline]
    pub fn is_explicit_transparent(&self, slot: usize) -> bool {
        self.flags[slot] & FLAG_EXPLICIT_TRANSPARENT != 0
    }

    #[inline]
    pub fn effective_alpha(&self, slot: usize) -> f32 {
        self.effective_alpha[slot]
    }

    #[inline]
    pub fn mesh_handle(&self, slot: usize) -> u32 {
        self.gpu_render_meta[slot * 2] & RENDER_META0_MESH_MASK
    }

    #[inline]
    pub fn tex_index(&self, slot: usize) -> u32 {
        self.gpu_tex_indices[slot]
    }

    #[inline]
    pub fn prim_params(&self, slot: usize) -> &[f32; 8] {
        self.gpu_prim_params[slot * 8..slot * 8 + 8]
            .try_into()
            .unwrap()
    }

    #[inline]
    pub fn gpu_prim_params_mut_slice(&mut self, slot: usize) -> &mut [f32] {
        &mut self.gpu_prim_params[slot * 8..slot * 8 + 8]
    }

    #[inline]
    pub fn bounding_radius(&self, slot: usize) -> f32 {
        self.gpu_bounds[slot * 4 + 3]
    }

    #[inline]
    pub fn model_matrix(&self, slot: usize) -> &[f32; 16] {
        self.gpu_transforms[slot * 16..slot * 16 + 16]
            .try_into()
            .unwrap()
    }

    #[inline]
    pub fn set_model_matrix(&mut self, slot: usize, matrix: &[f32; 16]) {
        let dst = slot * 16;
        self.gpu_transforms[dst..dst + 16].copy_from_slice(matrix);
        let b = slot * 4;
        self.gpu_bounds[b] = matrix[12];
        self.gpu_bounds[b + 1] = matrix[13];
        self.gpu_bounds[b + 2] = matrix[14];
    }

    #[inline]
    pub fn set_bounding_radius_raw(&mut self, slot: usize, radius: f32) {
        self.gpu_bounds[slot * 4 + 3] = radius;
    }

    /// Light mask bits (0..65535) if Light2D / light-flags present.
    #[inline]
    pub fn light_flags_raw(&self, slot: usize) -> u32 {
        self.gpu_render_meta[slot * 2 + 1] & crate::components::LIGHT_FLAGS_MASK
    }

    #[inline]
    pub fn light_mask(&self, slot: usize) -> u16 {
        ((self.gpu_render_meta[slot * 2 + 1] >> RENDER_META_LIGHT_MASK_SHIFT)
            & RENDER_META_LIGHT_MASK_MASK) as u16
    }

    #[inline]
    pub fn gpu_light_slots(&self) -> &[u32] {
        &self.gpu_light_slots
    }

    #[inline]
    pub fn gpu_light_slots_ptr(&self) -> *const u32 {
        if self.gpu_light_slots.is_empty() {
            std::ptr::null()
        } else {
            self.gpu_light_slots.as_ptr()
        }
    }

    #[inline]
    pub fn gpu_light_slots_len(&self) -> u32 {
        self.gpu_light_slots.len() as u32
    }

    #[inline]
    pub fn gpu_occluder_slots(&self) -> &[u32] {
        &self.gpu_occluder_slots
    }

    #[inline]
    pub fn gpu_occluder_slots_ptr(&self) -> *const u32 {
        if self.gpu_occluder_slots.is_empty() {
            std::ptr::null()
        } else {
            self.gpu_occluder_slots.as_ptr()
        }
    }

    #[inline]
    pub fn gpu_occluder_slots_len(&self) -> u32 {
        self.gpu_occluder_slots.len() as u32
    }

    #[inline]
    pub fn gpu_receiver_slots(&self) -> &[u32] {
        &self.gpu_receiver_slots
    }

    #[inline]
    pub fn gpu_receiver_slots_ptr(&self) -> *const u32 {
        if self.gpu_receiver_slots.is_empty() {
            std::ptr::null()
        } else {
            self.gpu_receiver_slots.as_ptr()
        }
    }

    #[inline]
    pub fn gpu_receiver_slots_len(&self) -> u32 {
        self.gpu_receiver_slots.len() as u32
    }

    /// Spawn a new entity with external ID `ext_id`. Returns its dense `slot`,
    /// or `None` if `ext_id > MAX_EXTERNAL_ID`.
    /// If `ext_id` was already bound, the previous entity is despawned first.
    pub fn spawn(&mut self, ext_id: u32, is_2d: bool) -> Option<usize> {
        if ext_id > MAX_EXTERNAL_ID {
            self.entity_map.note_rejected_id();
            return None;
        }
        if self.entity_map.contains(ext_id) {
            self.despawn(ext_id);
        }
        if (self.count as usize) >= crate::protocol_gen::MAX_GPU_ENTITIES {
            self.entity_map.note_rejected_id();
            return None;
        }

        let slot = self.count as usize;
        self.entity_map.insert(ext_id, slot as u32);
        self.count += 1;
        self.ids_changed = true;

        self.gpu_transforms.extend_from_slice(&IDENTITY_MAT4);
        self.gpu_bounds.extend_from_slice(&[0.0, 0.0, 0.0, 0.5]);
        self.gpu_render_meta.extend_from_slice(&[0, 0]);
        self.gpu_tex_indices.push(0);
        self.gpu_prim_params.extend_from_slice(&[0.0; 8]);
        self.gpu_entity_ids.push(ext_id);

        let f = FLAG_ACTIVE | if is_2d { FLAG_IS_2D } else { 0 };
        self.flags.push(f);
        self.pos.push([0.0; 3]);
        self.rot.push([0.0, 0.0, 0.0, 1.0]);
        self.scale.push([1.0; 3]);
        self.velocity.push([0.0; 3]);
        self.pivot.push([0.0, 0.0]);
        self.skew.push([0.0, 0.0]);
        self.local_alpha.push(1.0);
        self.effective_alpha.push(1.0);
        self.prev_pos.push([0.0; 3]);
        self.prev_rot.push([0.0, 0.0, 0.0, 1.0]);
        self.prev_scale.push([1.0; 3]);
        self.slot_to_interp_idx.push(NO_LINK);

        self.parent_ext.push(NO_LINK);
        self.first_child_ext.push(NO_LINK);
        self.next_sibling_ext.push(NO_LINK);
        self.prev_sibling_ext.push(NO_LINK);
        self.slot_to_light_idx.push(NO_LINK);
        self.slot_to_occluder_idx.push(NO_LINK);
        self.slot_to_receiver_idx.push(NO_LINK);

        self.dirty_tracker.mark_all_dirty(slot);
        Some(slot)
    }

    /// Despawn `ext_id` in `O(1)` via swap-remove, detaching parent/children cleanly.
    pub fn despawn(&mut self, ext_id: u32) -> bool {
        let Some(slot_u32) = self.entity_map.get(ext_id) else {
            return false;
        };
        let slot = slot_u32 as usize;

        // 1. Detach from parent
        self.unlink_from_parent(slot);

        // 2. Orphan all direct children (O(deg), each becomes a root)
        let mut child_ext = self.first_child_ext[slot];
        self.first_child_ext[slot] = NO_LINK;
        while child_ext != NO_LINK {
            if let Some(child_slot_u32) = self.entity_map.get(child_ext) {
                let cs = child_slot_u32 as usize;
                let next = self.next_sibling_ext[cs];
                self.parent_ext[cs] = NO_LINK;
                self.prev_sibling_ext[cs] = NO_LINK;
                self.next_sibling_ext[cs] = NO_LINK;
                self.parented_count -= 1;
                let ch_hidden = self.is_local_hidden(cs);
                let ch_alpha = self.local_alpha[cs];
                self.sync_effective_visibility_and_alpha(cs, ch_hidden, ch_alpha);
                self.dirty_tracker.mark_transform_dirty(cs);
                child_ext = next;
            } else {
                break;
            }
        }

        // 3. Decrement counters & remove slot from compact lighting/interp indices
        let word1 = self.gpu_render_meta[slot * 2 + 1];
        if (word1 & RENDER_META_TRANSPARENT_BIT != 0) && (word1 & RENDER_META_HIDDEN_BIT == 0) {
            self.transparent_count -= 1;
        }
        if self.flags[slot] & FLAG_HAS_VELOCITY != 0 {
            self.nonzero_velocity_count -= 1;
        }
        self.remove_from_all_lighting_lists(slot_u32);
        Self::remove_compact_slot(
            &mut self.interpolating_slots,
            &mut self.slot_to_interp_idx,
            slot_u32,
        );

        // 4. Swap-remove `last` into `slot`
        let last = self.count as usize - 1;
        if slot != last {
            self.copy_slot(last, slot);
            let moved_ext = self.gpu_entity_ids[slot];
            self.entity_map.remap(moved_ext, slot as u32);
            self.remap_moved_lighting_slots(slot);
            let ii = self.slot_to_interp_idx[slot];
            if ii != NO_LINK {
                self.interpolating_slots[ii as usize] = slot as u32;
            }
            self.dirty_tracker.mark_all_dirty(slot);
        }

        // 5. Remove ext_id, clear tail dirty bit, truncate dense vecs (preserving capacity)
        self.entity_map.remove(ext_id);
        self.dirty_tracker.clear_slot(last);
        self.truncate_slots(last);
        self.count = last as u32;
        self.ids_changed = true;
        true
    }

    fn copy_slot(&mut self, src: usize, dst: usize) {
        self.gpu_transforms
            .copy_within(src * 16..src * 16 + 16, dst * 16);
        self.gpu_bounds.copy_within(src * 4..src * 4 + 4, dst * 4);
        self.gpu_render_meta
            .copy_within(src * 2..src * 2 + 2, dst * 2);
        self.gpu_tex_indices[dst] = self.gpu_tex_indices[src];
        self.gpu_prim_params
            .copy_within(src * 8..src * 8 + 8, dst * 8);
        self.gpu_entity_ids[dst] = self.gpu_entity_ids[src];

        self.flags[dst] = self.flags[src];
        self.pos[dst] = self.pos[src];
        self.rot[dst] = self.rot[src];
        self.scale[dst] = self.scale[src];
        self.velocity[dst] = self.velocity[src];
        self.pivot[dst] = self.pivot[src];
        self.skew[dst] = self.skew[src];
        self.local_alpha[dst] = self.local_alpha[src];
        self.effective_alpha[dst] = self.effective_alpha[src];
        self.prev_pos[dst] = self.prev_pos[src];
        self.prev_rot[dst] = self.prev_rot[src];
        self.prev_scale[dst] = self.prev_scale[src];
        self.slot_to_interp_idx[dst] = self.slot_to_interp_idx[src];

        self.parent_ext[dst] = self.parent_ext[src];
        self.first_child_ext[dst] = self.first_child_ext[src];
        self.next_sibling_ext[dst] = self.next_sibling_ext[src];
        self.prev_sibling_ext[dst] = self.prev_sibling_ext[src];
        self.slot_to_light_idx[dst] = self.slot_to_light_idx[src];
        self.slot_to_occluder_idx[dst] = self.slot_to_occluder_idx[src];
        self.slot_to_receiver_idx[dst] = self.slot_to_receiver_idx[src];
    }

    fn truncate_slots(&mut self, new_count: usize) {
        self.gpu_transforms.truncate(new_count * 16);
        self.gpu_bounds.truncate(new_count * 4);
        self.gpu_render_meta.truncate(new_count * 2);
        self.gpu_tex_indices.truncate(new_count);
        self.gpu_prim_params.truncate(new_count * 8);
        self.gpu_entity_ids.truncate(new_count);
        self.flags.truncate(new_count);
        self.pos.truncate(new_count);
        self.rot.truncate(new_count);
        self.scale.truncate(new_count);
        self.velocity.truncate(new_count);
        self.pivot.truncate(new_count);
        self.skew.truncate(new_count);
        self.local_alpha.truncate(new_count);
        self.effective_alpha.truncate(new_count);
        self.prev_pos.truncate(new_count);
        self.prev_rot.truncate(new_count);
        self.prev_scale.truncate(new_count);
        self.slot_to_interp_idx.truncate(new_count);
        self.parent_ext.truncate(new_count);
        self.first_child_ext.truncate(new_count);
        self.next_sibling_ext.truncate(new_count);
        self.prev_sibling_ext.truncate(new_count);
        self.slot_to_light_idx.truncate(new_count);
        self.slot_to_occluder_idx.truncate(new_count);
        self.slot_to_receiver_idx.truncate(new_count);
    }

    fn add_compact_slot(slots: &mut Vec<u32>, slot_to_idx: &mut [u32], slot: u32) -> bool {
        if slot_to_idx[slot as usize] != NO_LINK {
            return false;
        }
        let idx = slots.len() as u32;
        slots.push(slot);
        slot_to_idx[slot as usize] = idx;
        true
    }

    fn remove_compact_slot(slots: &mut Vec<u32>, slot_to_idx: &mut [u32], slot: u32) -> bool {
        let idx = slot_to_idx[slot as usize];
        if idx == NO_LINK {
            return false;
        }
        slot_to_idx[slot as usize] = NO_LINK;
        let idx_usize = idx as usize;
        let last_idx = slots.len() - 1;
        if idx_usize != last_idx {
            let moved_slot = slots[last_idx];
            slots[idx_usize] = moved_slot;
            slot_to_idx[moved_slot as usize] = idx;
        }
        slots.pop();
        true
    }

    fn remove_from_all_lighting_lists(&mut self, slot: u32) {
        if Self::remove_compact_slot(&mut self.gpu_light_slots, &mut self.slot_to_light_idx, slot) {
            self.lighting_changed = true;
        }
        if Self::remove_compact_slot(
            &mut self.gpu_occluder_slots,
            &mut self.slot_to_occluder_idx,
            slot,
        ) {
            self.lighting_changed = true;
        }
        if Self::remove_compact_slot(
            &mut self.gpu_receiver_slots,
            &mut self.slot_to_receiver_idx,
            slot,
        ) {
            self.lighting_changed = true;
        }
    }

    fn remap_moved_lighting_slots(&mut self, new_slot: usize) {
        let s32 = new_slot as u32;
        let li = self.slot_to_light_idx[new_slot];
        if li != NO_LINK {
            self.gpu_light_slots[li as usize] = s32;
            self.lighting_changed = true;
        }
        let oi = self.slot_to_occluder_idx[new_slot];
        if oi != NO_LINK {
            self.gpu_occluder_slots[oi as usize] = s32;
            self.lighting_changed = true;
        }
        let ri = self.slot_to_receiver_idx[new_slot];
        if ri != NO_LINK {
            self.gpu_receiver_slots[ri as usize] = s32;
            self.lighting_changed = true;
        }
    }

    /// Update `gpu_render_meta[slot * 2 + 1]` while keeping `transparent_count`,
    /// `gpu_light_slots`, `gpu_occluder_slots`, `gpu_receiver_slots`, and
    /// `meta_dirty` exact in `O(1)`.
    pub fn set_render_meta_word1(&mut self, slot: usize, new_word1: u32) {
        let old = self.gpu_render_meta[slot * 2 + 1];
        if old == new_word1 {
            return;
        }
        let was_vis_transp =
            (old & RENDER_META_TRANSPARENT_BIT != 0) && (old & RENDER_META_HIDDEN_BIT == 0);
        let now_vis_transp =
            (new_word1 & RENDER_META_TRANSPARENT_BIT != 0) && (new_word1 & RENDER_META_HIDDEN_BIT == 0);
        if was_vis_transp && !now_vis_transp {
            self.transparent_count -= 1;
        } else if !was_vis_transp && now_vis_transp {
            self.transparent_count += 1;
        }

        let was_light = (old & RENDER_META_PRIM_TYPE_MASK) == u32::from(PRIM_TYPE_LIGHT2D);
        let now_light = (new_word1 & RENDER_META_PRIM_TYPE_MASK) == u32::from(PRIM_TYPE_LIGHT2D);
        let s32 = slot as u32;
        if was_light != now_light {
            let changed = if now_light {
                Self::add_compact_slot(&mut self.gpu_light_slots, &mut self.slot_to_light_idx, s32)
            } else {
                Self::remove_compact_slot(
                    &mut self.gpu_light_slots,
                    &mut self.slot_to_light_idx,
                    s32,
                )
            };
            if changed {
                self.lighting_changed = true;
            }
        }

        let was_occluder = !was_light && (old & RENDER_META_CASTS_SHADOW_BIT != 0);
        let now_occluder = !now_light && (new_word1 & RENDER_META_CASTS_SHADOW_BIT != 0);
        if was_occluder != now_occluder {
            let changed = if now_occluder {
                Self::add_compact_slot(
                    &mut self.gpu_occluder_slots,
                    &mut self.slot_to_occluder_idx,
                    s32,
                )
            } else {
                Self::remove_compact_slot(
                    &mut self.gpu_occluder_slots,
                    &mut self.slot_to_occluder_idx,
                    s32,
                )
            };
            if changed {
                self.lighting_changed = true;
            }
        }

        let was_receiver = !was_light && (old & RENDER_META_RECEIVES_LIGHT_BIT != 0);
        let now_receiver = !now_light && (new_word1 & RENDER_META_RECEIVES_LIGHT_BIT != 0);
        if was_receiver != now_receiver {
            let changed = if now_receiver {
                Self::add_compact_slot(
                    &mut self.gpu_receiver_slots,
                    &mut self.slot_to_receiver_idx,
                    s32,
                )
            } else {
                Self::remove_compact_slot(
                    &mut self.gpu_receiver_slots,
                    &mut self.slot_to_receiver_idx,
                    s32,
                )
            };
            if changed {
                self.lighting_changed = true;
            }
        }

        self.gpu_render_meta[slot * 2 + 1] = new_word1;
        self.dirty_tracker.mark_meta_dirty(slot);
    }

    pub fn set_mesh_handle(&mut self, slot: usize, handle: u32) {
        let old = self.gpu_render_meta[slot * 2];
        let next = (old & !RENDER_META0_MESH_MASK) | (handle & RENDER_META0_MESH_MASK);
        if old != next {
            self.gpu_render_meta[slot * 2] = next;
            self.dirty_tracker.mark_meta_dirty(slot);
        }
    }

    /// Synchronize resolved `effective_hidden` and `effective_alpha` into GPU renderMeta & transparent counter.
    pub fn sync_effective_visibility_and_alpha(
        &mut self,
        slot: usize,
        eff_hidden: bool,
        eff_alpha: f32,
    ) {
        let eff_alpha = eff_alpha.clamp(0.0, 1.0);
        self.effective_alpha[slot] = eff_alpha;

        let inv_alpha = ((1.0 - eff_alpha) * 65535.0).round().clamp(0.0, 65535.0) as u32;
        let old_w0 = self.gpu_render_meta[slot * 2];
        let new_w0 =
            (old_w0 & RENDER_META0_MESH_MASK) | ((inv_alpha & RENDER_META0_ALPHA_MASK) << RENDER_META0_ALPHA_SHIFT);
        if old_w0 != new_w0 {
            self.gpu_render_meta[slot * 2] = new_w0;
            self.dirty_tracker.mark_meta_dirty(slot);
        }

        let old_w1 = self.gpu_render_meta[slot * 2 + 1];
        let has_blend = (old_w1 & RENDER_META_PRIM_TYPE_MASK) != u32::from(PRIM_TYPE_LIGHT2D)
            && ((old_w1 >> RENDER_META_ENTITY_BLEND_SHIFT) & RENDER_META_ENTITY_BLEND_MASK) != 0;
        let eff_transparent = (self.flags[slot] & FLAG_EXPLICIT_TRANSPARENT != 0) || eff_alpha < 1.0 || has_blend;
        let mut new_w1 = old_w1;
        if eff_hidden {
            new_w1 |= RENDER_META_HIDDEN_BIT;
        } else {
            new_w1 &= !RENDER_META_HIDDEN_BIT;
        }
        if eff_transparent {
            new_w1 |= RENDER_META_TRANSPARENT_BIT;
        } else {
            new_w1 &= !RENDER_META_TRANSPARENT_BIT;
        }
        self.set_render_meta_word1(slot, new_w1);
    }

    pub fn set_local_visible(&mut self, slot: usize, visible: bool) {
        if visible {
            self.flags[slot] &= !FLAG_LOCAL_HIDDEN;
        } else {
            self.flags[slot] |= FLAG_LOCAL_HIDDEN;
        }
        if self.parent_ext[slot] == NO_LINK {
            let eff_alpha = self.local_alpha[slot];
            self.sync_effective_visibility_and_alpha(slot, !visible, eff_alpha);
        } else {
            self.dirty_tracker.mark_transform_dirty(slot);
        }
        if self.first_child_ext[slot] != NO_LINK {
            self.dirty_tracker.mark_transform_dirty(slot);
        }
    }

    pub fn set_local_alpha(&mut self, slot: usize, alpha: f32) {
        self.local_alpha[slot] = alpha.clamp(0.0, 1.0);
        if self.parent_ext[slot] == NO_LINK {
            let eff_hidden = self.is_local_hidden(slot);
            let eff_alpha = self.local_alpha[slot];
            self.sync_effective_visibility_and_alpha(slot, eff_hidden, eff_alpha);
        } else {
            self.dirty_tracker.mark_transform_dirty(slot);
        }
        if self.first_child_ext[slot] != NO_LINK {
            self.dirty_tracker.mark_transform_dirty(slot);
        }
    }

    pub fn set_explicit_transparent(&mut self, slot: usize, on: bool) {
        if on {
            self.flags[slot] |= FLAG_EXPLICIT_TRANSPARENT;
        } else {
            self.flags[slot] &= !FLAG_EXPLICIT_TRANSPARENT;
        }
        let eff_hidden = self.is_hidden(slot);
        let eff_alpha = self.effective_alpha[slot];
        self.sync_effective_visibility_and_alpha(slot, eff_hidden, eff_alpha);
    }

    pub fn set_entity_blend_mode(&mut self, slot: usize, mode: u8) {
        let old_w1 = self.gpu_render_meta[slot * 2 + 1];
        if (old_w1 & RENDER_META_PRIM_TYPE_MASK) == u32::from(PRIM_TYPE_LIGHT2D) {
            return;
        }
        let mask = RENDER_META_ENTITY_BLEND_MASK << RENDER_META_ENTITY_BLEND_SHIFT;
        let next_w1 = (old_w1 & !mask) | ((u32::from(mode) & RENDER_META_ENTITY_BLEND_MASK) << RENDER_META_ENTITY_BLEND_SHIFT);
        self.flags[slot] |= FLAG_HAS_LIGHT_FLAGS;
        self.set_render_meta_word1(slot, next_w1);
        let eff_hidden = self.is_hidden(slot);
        let eff_alpha = self.effective_alpha[slot];
        self.sync_effective_visibility_and_alpha(slot, eff_hidden, eff_alpha);
    }

    pub fn set_alpha_test_enabled(&mut self, slot: usize, enabled: bool) {
        let old_w1 = self.gpu_render_meta[slot * 2 + 1];
        if (old_w1 & RENDER_META_PRIM_TYPE_MASK) == u32::from(PRIM_TYPE_LIGHT2D) {
            return;
        }
        let next_w1 = if enabled {
            old_w1 | RENDER_META_ALPHA_CUTOUT_BIT
        } else {
            old_w1 & !RENDER_META_ALPHA_CUTOUT_BIT
        };
        self.flags[slot] |= FLAG_HAS_LIGHT_FLAGS;
        self.set_render_meta_word1(slot, next_w1);
    }

    /// Collect `root_ext` and all descendants in pre-order (bounded by MAX_HIERARCHY_DEPTH).
    pub fn collect_subtree_ext(&self, root_ext: u32) -> Vec<u32> {
        let mut out = Vec::new();
        if self.entity_map.get(root_ext).is_none() {
            return out;
        }
        let mut stack: Vec<(u32, usize)> = vec![(root_ext, 0)];
        while let Some((ext_id, depth)) = stack.pop() {
            let Some(slot_u32) = self.entity_map.get(ext_id) else {
                continue;
            };
            out.push(ext_id);
            if depth >= MAX_HIERARCHY_DEPTH {
                continue;
            }
            let mut c_ext = self.first_child_ext[slot_u32 as usize];
            while c_ext != NO_LINK {
                stack.push((c_ext, depth + 1));
                c_ext = self
                    .entity_map
                    .get(c_ext)
                    .map_or(NO_LINK, |cs| self.next_sibling_ext[cs as usize]);
            }
        }
        out
    }

    /// Recursively despawn `root_ext` and all its descendants, returning all despawned external IDs.
    pub fn despawn_recursive(&mut self, root_ext: u32) -> Vec<u32> {
        let ids = self.collect_subtree_ext(root_ext);
        // Despawn children before ancestors so no orphan relink work is wasted.
        for &id in ids.iter().rev() {
            self.despawn(id);
        }
        ids
    }

    /// Detach `ext_id` from its parent while keeping its computed world transform intact.
    pub fn unparent_keep_world(&mut self, ext_id: u32) -> bool {
        let Some(slot_u32) = self.entity_map.get(ext_id) else {
            return false;
        };
        let slot = slot_u32 as usize;
        if self.parent_ext[slot] == NO_LINK {
            return true;
        }

        // Compute world matrix by walking ancestors up to the root so un-ticked batch transforms are current.
        let mut chain = Vec::new();
        let mut cursor = ext_id;
        for _ in 0..=MAX_HIERARCHY_DEPTH {
            let Some(s_u32) = self.entity_map.get(cursor) else {
                break;
            };
            let s = s_u32 as usize;
            chain.push(s);
            let p_ext = self.parent_ext[s];
            if p_ext == NO_LINK {
                break;
            }
            cursor = p_ext;
        }
        let mut world = Mat4::IDENTITY;
        for &s in chain.iter().rev() {
            let local = Mat4::from_cols_array(&crate::systems::local_matrix_of(self, s));
            world *= local;
        }
        let w = world.to_cols_array();

        self.unlink_from_parent(slot);
        if self.is_2d(slot) {
            let a = w[0];
            let b = w[1];
            let c = w[4];
            let d = w[5];
            let tx = w[12];
            let ty = w[13];
            let tz = w[14];
            let sx = (a * a + b * b).sqrt();
            let angle = if sx > 1e-6 { b.atan2(a) } else { 0.0 };
            let sy = if sx > 1e-6 {
                (a * d - b * c) / sx
            } else {
                (c * c + d * d).sqrt()
            };
            let pv = self.pivot[slot];
            let new_x = tx + a * pv[0] + c * pv[1];
            let new_y = ty + b * pv[0] + d * pv[1];
            self.pos[slot][0] = new_x;
            self.pos[slot][1] = new_y;
            if tz.abs() > 1e-6 || self.has_depth(slot) {
                self.pos[slot][2] = -tz;
                if tz.abs() > 1e-6 {
                    self.flags[slot] |= FLAG_HAS_DEPTH;
                }
            }
            self.rot[slot][0] = angle;
            self.scale[slot][0] = sx;
            self.scale[slot][1] = sy;
        } else {
            let (sc, r, p) = world.to_scale_rotation_translation();
            self.pos[slot] = p.to_array();
            self.rot[slot] = r.to_array();
            self.scale[slot] = sc.to_array();
        }

        let local_hidden = self.is_local_hidden(slot);
        let local_alpha = self.local_alpha[slot];
        self.sync_effective_visibility_and_alpha(slot, local_hidden, local_alpha);
        self.snap_interpolation(slot);
        self.dirty_tracker.mark_transform_dirty(slot);
        true
    }

    /// Recompute hierarchical effective `hidden` and `alpha` top-down across all live trees
    /// without advancing ticks or clearing `dirty_tracker` (used after `snapshot_restore`).
    pub fn propagate_hierarchy_visibility_and_alpha(&mut self) {
        if self.parented_count == 0 || self.count == 0 {
            return;
        }
        let mut stack: Vec<(usize, bool, f32)> = Vec::new();
        for s in 0..self.count as usize {
            if self.parent_ext[s] == NO_LINK && self.first_child_ext[s] != NO_LINK {
                let eh = self.is_local_hidden(s);
                let ea = self.local_alpha[s];
                self.sync_effective_visibility_and_alpha(s, eh, ea);
                stack.push((s, eh, ea));
            }
        }
        while let Some((p_slot, p_hidden, p_alpha)) = stack.pop() {
            let mut c_ext = self.first_child_ext[p_slot];
            while c_ext != NO_LINK {
                let Some(cs_u32) = self.entity_map.get(c_ext) else {
                    break;
                };
                let cs = cs_u32 as usize;
                let next = self.next_sibling_ext[cs];
                let eh = p_hidden || self.is_local_hidden(cs);
                let ea = p_alpha * self.local_alpha[cs];
                self.sync_effective_visibility_and_alpha(cs, eh, ea);
                if self.first_child_ext[cs] != NO_LINK {
                    stack.push((cs, eh, ea));
                }
                c_ext = next;
            }
        }
    }

    pub fn set_tex_index(&mut self, slot: usize, packed: u32) {
        self.gpu_tex_indices[slot] = packed;
        self.dirty_tracker.mark_meta_dirty(slot);
    }

    pub fn set_velocity(&mut self, slot: usize, vel: [f32; 3]) {
        self.velocity[slot] = vel;
        let nonzero = vel[0] != 0.0 || vel[1] != 0.0 || vel[2] != 0.0;
        let had = self.flags[slot] & FLAG_HAS_VELOCITY != 0;
        if nonzero && !had {
            self.flags[slot] |= FLAG_HAS_VELOCITY;
            self.nonzero_velocity_count += 1;
        } else if !nonzero && had {
            self.flags[slot] &= !FLAG_HAS_VELOCITY;
            self.nonzero_velocity_count -= 1;
        }
    }

    pub fn set_physics_controlled(&mut self, slot: usize, on: bool) {
        if on {
            self.flags[slot] |= FLAG_PHYSICS_CONTROLLED;
        } else {
            self.flags[slot] &= !FLAG_PHYSICS_CONTROLLED;
        }
    }

    pub fn set_bounds_override(&mut self, slot: usize, radius: Option<f32>) {
        match radius {
            Some(r) => {
                self.flags[slot] |= FLAG_BOUNDS_OVERRIDE;
                self.gpu_bounds[slot * 4 + 3] = r;
            }
            None => {
                self.flags[slot] &= !FLAG_BOUNDS_OVERRIDE;
            }
        }
        self.dirty_tracker.mark_bounds_dirty(slot);
    }

    fn unlink_from_parent(&mut self, slot: usize) {
        let ext_id = self.gpu_entity_ids[slot];
        let p_ext = self.parent_ext[slot];
        if p_ext == NO_LINK {
            return;
        }
        let prev_ext = self.prev_sibling_ext[slot];
        let next_ext = self.next_sibling_ext[slot];
        if prev_ext != NO_LINK {
            if let Some(prev_slot) = self.entity_map.get(prev_ext) {
                self.next_sibling_ext[prev_slot as usize] = next_ext;
            }
        } else if let Some(p_slot) = self.entity_map.get(p_ext)
            && self.first_child_ext[p_slot as usize] == ext_id
        {
            self.first_child_ext[p_slot as usize] = next_ext;
        }
        if next_ext != NO_LINK
            && let Some(next_slot) = self.entity_map.get(next_ext)
        {
            self.prev_sibling_ext[next_slot as usize] = prev_ext;
        }
        self.parent_ext[slot] = NO_LINK;
        self.prev_sibling_ext[slot] = NO_LINK;
        self.next_sibling_ext[slot] = NO_LINK;
        self.parented_count -= 1;
    }

    /// Check if parenting `child_ext` under `new_parent_ext` creates a cycle
    /// or causes the combined tree depth to exceed `MAX_HIERARCHY_DEPTH`.
    fn would_violate_hierarchy(&self, child_ext: u32, new_parent_ext: u32) -> bool {
        if new_parent_ext == child_ext {
            return true;
        }
        // Walk ancestors from `new_parent_ext` up to the root (`ancestor_depth` =
        // edge depth of `new_parent_ext`, where a root has depth 0).
        let mut ancestor_depth = 0usize;
        let mut cursor = new_parent_ext;
        while let Some(slot) = self.entity_map.get(cursor) {
            let next = self.parent_ext[slot as usize];
            if next == NO_LINK {
                break;
            }
            if next == child_ext {
                return true;
            }
            ancestor_depth += 1;
            if ancestor_depth >= MAX_HIERARCHY_DEPTH {
                // `new_parent_ext` is already at depth >= MAX_HIERARCHY_DEPTH (or in a cycle),
                // so placing `child_ext` beneath it reaches >= MAX_HIERARCHY_DEPTH + 1.
                return true;
            }
            cursor = next;
        }

        let Some(child_slot_u32) = self.entity_map.get(child_ext) else {
            return false;
        };
        let max_subtree = MAX_HIERARCHY_DEPTH - 1 - ancestor_depth;
        // Iterative DFS across `child_ext`'s subtree with early exit once
        // `ancestor_depth + 1 + subtree_depth > MAX_HIERARCHY_DEPTH`.
        let mut stack: Vec<(usize, usize)> = Vec::new();
        let mut cur_slot = child_slot_u32 as usize;
        let mut cur_depth = 0usize;
        loop {
            let mut c_ext = self.first_child_ext[cur_slot];
            if c_ext != NO_LINK {
                let next_depth = cur_depth + 1;
                if next_depth > max_subtree {
                    return true;
                }
                while c_ext != NO_LINK {
                    let Some(cs_u32) = self.entity_map.get(c_ext) else {
                        break;
                    };
                    let cs = cs_u32 as usize;
                    if self.first_child_ext[cs] != NO_LINK {
                        stack.push((cs, next_depth));
                    }
                    c_ext = self.next_sibling_ext[cs];
                }
            }
            let Some((next_slot, next_d)) = stack.pop() else {
                return false;
            };
            cur_slot = next_slot;
            cur_depth = next_d;
        }
    }

    /// Set parent of `child_ext` to `parent_ext` (`NO_LINK` / `u32::MAX` unparents).
    /// Returns `true` if applied, `false` if rejected (missing entity, cycle, or depth > `MAX_HIERARCHY_DEPTH`).
    pub fn set_parent(&mut self, child_ext: u32, parent_ext: u32) -> bool {
        let Some(child_slot_u32) = self.entity_map.get(child_ext) else {
            return false;
        };
        let child_slot = child_slot_u32 as usize;

        if parent_ext == NO_LINK {
            self.unlink_from_parent(child_slot);
            let ch_hidden = self.is_local_hidden(child_slot);
            let ch_alpha = self.local_alpha[child_slot];
            self.sync_effective_visibility_and_alpha(child_slot, ch_hidden, ch_alpha);
            self.dirty_tracker.mark_transform_dirty(child_slot);
            return true;
        }

        let Some(parent_slot_u32) = self.entity_map.get(parent_ext) else {
            return false;
        };
        let parent_slot = parent_slot_u32 as usize;

        if self.parent_ext[child_slot] == parent_ext {
            return true;
        }
        if self.would_violate_hierarchy(child_ext, parent_ext) {
            return false;
        }

        self.unlink_from_parent(child_slot);

        let old_first = self.first_child_ext[parent_slot];
        self.parent_ext[child_slot] = parent_ext;
        self.prev_sibling_ext[child_slot] = NO_LINK;
        self.next_sibling_ext[child_slot] = old_first;
        self.first_child_ext[parent_slot] = child_ext;
        if old_first != NO_LINK
            && let Some(old_first_slot) = self.entity_map.get(old_first)
        {
            self.prev_sibling_ext[old_first_slot as usize] = child_ext;
        }
        self.parented_count += 1;
        self.dirty_tracker.mark_transform_dirty(child_slot);
        true
    }

    /// Collect all direct child external IDs of `slot` into `out`.
    pub fn collect_children_ext(&self, slot: usize, out: &mut Vec<u32>) {
        let mut cur = self.first_child_ext[slot];
        while cur != NO_LINK {
            out.push(cur);
            cur = self
                .entity_map
                .get(cur)
                .map_or(NO_LINK, |s| self.next_sibling_ext[s as usize]);
        }
    }

    /// Reset all entities while keeping allocated backing buffers reusable.
    pub fn clear(&mut self) {
        self.truncate_slots(0);
        if !self.gpu_light_slots.is_empty()
            || !self.gpu_occluder_slots.is_empty()
            || !self.gpu_receiver_slots.is_empty()
        {
            self.lighting_changed = true;
        }
        self.gpu_light_slots.clear();
        self.gpu_occluder_slots.clear();
        self.gpu_receiver_slots.clear();
        self.interpolating_slots.clear();
        self.count = 0;
        self.parented_count = 0;
        self.nonzero_velocity_count = 0;
        self.transparent_count = 0;
        self.entity_map.clear();
        self.dirty_tracker.clear();
        self.ids_changed = true;
        self.staging_cache.clear();
        self.staging_indices_cache.clear();
        self.staging_dirty_count = 0;
        self.staging_dirty_ratio = 0.0;
        self.hier_roots.clear();
        self.hier_children.clear();
        self.hier_stack.clear();
    }

    pub fn shrink_to_fit(&mut self) {
        self.gpu_transforms.shrink_to_fit();
        self.gpu_bounds.shrink_to_fit();
        self.gpu_render_meta.shrink_to_fit();
        self.gpu_tex_indices.shrink_to_fit();
        self.gpu_prim_params.shrink_to_fit();
        self.gpu_entity_ids.shrink_to_fit();
        self.flags.shrink_to_fit();
        self.pos.shrink_to_fit();
        self.rot.shrink_to_fit();
        self.scale.shrink_to_fit();
        self.velocity.shrink_to_fit();
        self.pivot.shrink_to_fit();
        self.skew.shrink_to_fit();
        self.local_alpha.shrink_to_fit();
        self.effective_alpha.shrink_to_fit();
        self.prev_pos.shrink_to_fit();
        self.prev_rot.shrink_to_fit();
        self.prev_scale.shrink_to_fit();
        self.slot_to_interp_idx.shrink_to_fit();
        self.interpolating_slots.shrink_to_fit();
        self.parent_ext.shrink_to_fit();
        self.first_child_ext.shrink_to_fit();
        self.next_sibling_ext.shrink_to_fit();
        self.prev_sibling_ext.shrink_to_fit();
        self.slot_to_light_idx.shrink_to_fit();
        self.gpu_light_slots.shrink_to_fit();
        self.slot_to_occluder_idx.shrink_to_fit();
        self.gpu_occluder_slots.shrink_to_fit();
        self.slot_to_receiver_idx.shrink_to_fit();
        self.gpu_receiver_slots.shrink_to_fit();
        self.entity_map.shrink_to_fit();
        self.dirty_tracker.shrink_to_fit(self.count as usize);
        self.staging_cache.shrink_to_fit();
        self.staging_indices_cache.shrink_to_fit();
        // Hierarchy scratch buffers are ephemeral within `transform_and_propagate` /
        // `update_bounding_radii`; clear them first so peak allocations drop even
        // when entities were despawned without calling `clear()`.
        self.hier_roots.clear();
        self.hier_roots.shrink_to_fit();
        self.hier_children.clear();
        self.hier_children.shrink_to_fit();
        self.hier_stack.clear();
        self.hier_stack.shrink_to_fit();
    }

    #[inline]
    pub fn is_interpolating(&self, slot: usize) -> bool {
        self.flags[slot] & FLAG_HAS_PREV_DELTA != 0 && self.flags[slot] & FLAG_INTERP_SNAP == 0
    }

    /// Snapshot previous poses only for slots modified in the prior tick (`O(movers)`).
    pub fn begin_fixed_tick_interpolation(&mut self) {
        for &slot_u32 in &self.interpolating_slots {
            let s = slot_u32 as usize;
            self.prev_pos[s] = self.pos[s];
            self.prev_rot[s] = self.rot[s];
            self.prev_scale[s] = self.scale[s];
            self.flags[s] &= !(FLAG_HAS_PREV_DELTA | FLAG_INTERP_SNAP);
            self.slot_to_interp_idx[s] = NO_LINK;
        }
        self.interpolating_slots.clear();
    }

    /// Capture current pose into `prev_*` before a fixed-tick physics/velocity step mutates it.
    #[inline]
    pub fn record_prev_before_move(&mut self, slot: usize) {
        if self.flags[slot] & FLAG_INTERP_SNAP != 0 {
            self.prev_pos[slot] = self.pos[slot];
            self.prev_rot[slot] = self.rot[slot];
            self.prev_scale[slot] = self.scale[slot];
            return;
        }
        if self.flags[slot] & FLAG_HAS_PREV_DELTA == 0 {
            self.prev_pos[slot] = self.pos[slot];
            self.prev_rot[slot] = self.rot[slot];
            self.prev_scale[slot] = self.scale[slot];
            self.flags[slot] |= FLAG_HAS_PREV_DELTA;
            Self::add_compact_slot(
                &mut self.interpolating_slots,
                &mut self.slot_to_interp_idx,
                slot as u32,
            );
        }
    }

    /// Snap `prev_* = curr` on explicit direct setters so future velocity/physics
    /// ticks can still record deltas, while the immediate pose never smears.
    #[inline]
    pub fn snap_interpolation(&mut self, slot: usize) {
        self.prev_pos[slot] = self.pos[slot];
        self.prev_rot[slot] = self.rot[slot];
        self.prev_scale[slot] = self.scale[slot];
        self.flags[slot] &= !(FLAG_HAS_PREV_DELTA | FLAG_INTERP_SNAP);
        Self::remove_compact_slot(
            &mut self.interpolating_slots,
            &mut self.slot_to_interp_idx,
            slot as u32,
        );
    }

    /// Arm one-tick teleport snap consumed by `physics_sync_post` after Rapier's step.
    #[inline]
    pub fn mark_physics_teleport_snap(&mut self, slot: usize) {
        self.snap_interpolation(slot);
        self.flags[slot] |= FLAG_INTERP_SNAP;
    }

    /// Snap all active interpolation deltas (e.g. variable-dt mode or `step_ticks`).
    pub fn clear_all_interpolation_deltas(&mut self) {
        self.begin_fixed_tick_interpolation();
    }

    #[inline]
    pub fn take_ids_changed(&mut self) -> bool {
        let changed = self.ids_changed;
        self.ids_changed = false;
        changed
    }

    #[inline]
    pub fn take_lighting_changed(&mut self) -> bool {
        let changed = self.lighting_changed;
        self.lighting_changed = false;
        changed
    }

    /// Pack all dirty slots (`transform | bounds | meta`) into reusable
    /// `staging_cache` and `staging_indices_cache` using Format 1 (pre-computed
    /// mat4x4 world transform). Clears `dirty_tracker`.
    pub fn collect_and_cache_dirty(&mut self) {
        let total = self.count as usize;
        if total == 0 {
            self.dirty_tracker.clear();
            self.staging_dirty_count = 0;
            self.staging_dirty_ratio = 0.0;
            self.staging_cache.clear();
            self.staging_indices_cache.clear();
            return;
        }

        if !self.dirty_tracker.any_dirty() {
            self.staging_dirty_count = 0;
            self.staging_dirty_ratio = 0.0;
            self.staging_cache.clear();
            self.staging_indices_cache.clear();
            return;
        }

        self.staging_indices_cache.clear();
        self.staging_cache.clear();

        let estimated = self
            .dirty_tracker
            .transform_dirty_count()
            .max(self.dirty_tracker.bounds_dirty_count())
            .max(self.dirty_tracker.meta_dirty_count());
        self.staging_indices_cache.reserve(estimated);
        self.staging_cache.reserve(estimated * STAGING_STRIDE);

        for slot in self.dirty_tracker.iter_any_dirty(total) {
            self.staging_indices_cache.push(slot as u32);

            // [0..16] world mat4x4 (f32 bits)
            let t_base = slot * 16;
            for j in 0..16 {
                self.staging_cache
                    .push(self.gpu_transforms[t_base + j].to_bits());
            }
            // [16..20] world bounds + radius (f32 bits)
            let b_base = slot * 4;
            for j in 0..4 {
                self.staging_cache
                    .push(self.gpu_bounds[b_base + j].to_bits());
            }
            // [20..22] renderMeta (u32)
            let m_base = slot * 2;
            self.staging_cache.push(self.gpu_render_meta[m_base]);
            self.staging_cache.push(self.gpu_render_meta[m_base + 1]);
            // [22] texIndex (u32)
            self.staging_cache.push(self.gpu_tex_indices[slot]);
            // [23..31] primParams (8 f32 bits)
            let p_base = slot * 8;
            for j in 0..8 {
                self.staging_cache
                    .push(self.gpu_prim_params[p_base + j].to_bits());
            }
            // [31] format flag = 1 (direct mat4x4 copy)
            self.staging_cache.push(1);
        }

        self.staging_dirty_count = self.staging_indices_cache.len() as u32;
        self.staging_dirty_ratio = self.staging_dirty_count as f32 / total as f32;
        self.dirty_tracker.clear();
    }

    // ── Direct GPU SoA / staging accessors for lib.rs & tests ────
    #[inline]
    pub fn gpu_entity_count(&self) -> u32 {
        self.count
    }

    #[inline]
    pub fn gpu_transforms(&self) -> &[f32] {
        &self.gpu_transforms[..self.count as usize * 16]
    }
    #[inline]
    pub fn gpu_transforms_ptr(&self) -> *const f32 {
        self.gpu_transforms.as_ptr()
    }
    #[inline]
    pub fn gpu_transforms_f32_len(&self) -> u32 {
        self.count * 16
    }

    #[inline]
    pub fn gpu_bounds(&self) -> &[f32] {
        &self.gpu_bounds[..self.count as usize * 4]
    }
    #[inline]
    pub fn gpu_bounds_ptr(&self) -> *const f32 {
        self.gpu_bounds.as_ptr()
    }
    #[inline]
    pub fn gpu_bounds_f32_len(&self) -> u32 {
        self.count * 4
    }

    #[inline]
    pub fn gpu_render_meta(&self) -> &[u32] {
        &self.gpu_render_meta[..self.count as usize * 2]
    }
    #[inline]
    pub fn gpu_render_meta_ptr(&self) -> *const u32 {
        self.gpu_render_meta.as_ptr()
    }
    #[inline]
    pub fn gpu_render_meta_len(&self) -> u32 {
        self.count * 2
    }

    #[inline]
    pub fn gpu_tex_indices(&self) -> &[u32] {
        &self.gpu_tex_indices[..self.count as usize]
    }
    #[inline]
    pub fn gpu_tex_indices_ptr(&self) -> *const u32 {
        self.gpu_tex_indices.as_ptr()
    }
    #[inline]
    pub fn gpu_tex_indices_len(&self) -> u32 {
        self.count
    }

    #[inline]
    pub fn gpu_prim_params(&self) -> &[f32] {
        &self.gpu_prim_params[..self.count as usize * 8]
    }
    #[inline]
    pub fn gpu_prim_params_ptr(&self) -> *const f32 {
        self.gpu_prim_params.as_ptr()
    }
    #[inline]
    pub fn gpu_prim_params_f32_len(&self) -> u32 {
        self.count * 8
    }

    #[inline]
    pub fn gpu_entity_ids(&self) -> &[u32] {
        &self.gpu_entity_ids[..self.count as usize]
    }
    #[inline]
    pub fn gpu_entity_ids_ptr(&self) -> *const u32 {
        self.gpu_entity_ids.as_ptr()
    }
    #[inline]
    pub fn gpu_entity_ids_len(&self) -> u32 {
        self.count
    }

    #[inline]
    pub fn dirty_count(&self) -> u32 {
        self.staging_dirty_count
    }
    #[inline]
    pub fn dirty_ratio(&self) -> f32 {
        self.staging_dirty_ratio
    }
    #[inline]
    pub fn staging_ptr(&self) -> *const u32 {
        if self.staging_cache.is_empty() {
            std::ptr::null()
        } else {
            self.staging_cache.as_ptr()
        }
    }
    #[inline]
    pub fn staging_u32_len(&self) -> u32 {
        self.staging_cache.len() as u32
    }
    #[inline]
    pub fn staging_indices_ptr(&self) -> *const u32 {
        if self.staging_indices_cache.is_empty() {
            std::ptr::null()
        } else {
            self.staging_indices_cache.as_ptr()
        }
    }
    #[inline]
    pub fn staging_indices_len(&self) -> u32 {
        self.staging_indices_cache.len() as u32
    }

    /// Structural invariant checker for tests.
    pub fn assert_invariants(&self) {
        let n = self.count as usize;
        assert_eq!(self.gpu_transforms.len(), n * 16);
        assert_eq!(self.gpu_bounds.len(), n * 4);
        assert_eq!(self.gpu_render_meta.len(), n * 2);
        assert_eq!(self.gpu_tex_indices.len(), n);
        assert_eq!(self.gpu_prim_params.len(), n * 8);
        assert_eq!(self.gpu_entity_ids.len(), n);
        assert_eq!(self.flags.len(), n);
        assert_eq!(self.pos.len(), n);
        assert_eq!(self.rot.len(), n);
        assert_eq!(self.scale.len(), n);
        assert_eq!(self.velocity.len(), n);
        assert_eq!(self.parent_ext.len(), n);
        assert_eq!(self.first_child_ext.len(), n);
        assert_eq!(self.next_sibling_ext.len(), n);
        assert_eq!(self.prev_sibling_ext.len(), n);
        assert_eq!(self.slot_to_light_idx.len(), n);
        assert_eq!(self.slot_to_occluder_idx.len(), n);
        assert_eq!(self.slot_to_receiver_idx.len(), n);

        let mut actual_parented = 0u32;
        let mut actual_nonzero_vel = 0u32;
        let mut actual_transp = 0u32;
        let mut actual_lights = 0usize;
        let mut actual_occluders = 0usize;
        let mut actual_receivers = 0usize;
        let mut mapped = 0usize;

        for (ext, slot) in self.entity_map.iter_mapped() {
            assert!((slot as usize) < n);
            assert_eq!(self.gpu_entity_ids[slot as usize], ext);
            mapped += 1;
        }
        assert_eq!(mapped, n);

        for s in 0..n {
            let ext = self.gpu_entity_ids[s];
            assert_eq!(self.entity_map.get(ext), Some(s as u32));

            let p = self.parent_ext[s];
            if p != NO_LINK {
                actual_parented += 1;
                let ps = self.entity_map.get(p).expect("parent must exist") as usize;
                let prev = self.prev_sibling_ext[s];
                if prev == NO_LINK {
                    assert_eq!(self.first_child_ext[ps], ext);
                } else {
                    let prev_s = self.entity_map.get(prev).unwrap() as usize;
                    assert_eq!(self.next_sibling_ext[prev_s], ext);
                }
                let next = self.next_sibling_ext[s];
                if next != NO_LINK {
                    let next_s = self.entity_map.get(next).unwrap() as usize;
                    assert_eq!(self.prev_sibling_ext[next_s], ext);
                }
            } else {
                assert_eq!(self.prev_sibling_ext[s], NO_LINK);
                assert_eq!(self.next_sibling_ext[s], NO_LINK);
            }

            let v = self.velocity[s];
            let has_v = v[0] != 0.0 || v[1] != 0.0 || v[2] != 0.0;
            assert_eq!(has_v, self.has_velocity(s));
            if has_v {
                actual_nonzero_vel += 1;
            }

            let w1 = self.gpu_render_meta[s * 2 + 1];
            if (w1 & RENDER_META_TRANSPARENT_BIT != 0) && (w1 & RENDER_META_HIDDEN_BIT == 0) {
                actual_transp += 1;
            }
            let is_light = (w1 & RENDER_META_PRIM_TYPE_MASK) == u32::from(PRIM_TYPE_LIGHT2D);
            if is_light {
                let li = self.slot_to_light_idx[s];
                assert_ne!(li, NO_LINK);
                assert_eq!(self.gpu_light_slots[li as usize], s as u32);
                actual_lights += 1;
            } else {
                assert_eq!(self.slot_to_light_idx[s], NO_LINK);
            }
            if !is_light && (w1 & RENDER_META_CASTS_SHADOW_BIT != 0) {
                let oi = self.slot_to_occluder_idx[s];
                assert_ne!(oi, NO_LINK);
                assert_eq!(self.gpu_occluder_slots[oi as usize], s as u32);
                actual_occluders += 1;
            } else {
                assert_eq!(self.slot_to_occluder_idx[s], NO_LINK);
            }
            if !is_light && (w1 & RENDER_META_RECEIVES_LIGHT_BIT != 0) {
                let ri = self.slot_to_receiver_idx[s];
                assert_ne!(ri, NO_LINK);
                assert_eq!(self.gpu_receiver_slots[ri as usize], s as u32);
                actual_receivers += 1;
            } else {
                assert_eq!(self.slot_to_receiver_idx[s], NO_LINK);
            }
        }

        assert_eq!(actual_parented, self.parented_count);
        assert_eq!(actual_nonzero_vel, self.nonzero_velocity_count);
        assert_eq!(actual_transp, self.transparent_count);
        assert_eq!(actual_lights, self.gpu_light_slots.len());
        assert_eq!(actual_occluders, self.gpu_occluder_slots.len());
        assert_eq!(actual_receivers, self.gpu_receiver_slots.len());
    }
}

impl Default for HyperionStore {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spawn_despawn_swap_remove_and_counters() {
        let mut s = HyperionStore::new();
        let s0 = s.spawn(10, true).unwrap();
        let s1 = s.spawn(20, false).unwrap();
        let s2 = s.spawn(30, true).unwrap();
        assert_eq!((s0, s1, s2), (0, 1, 2));

        // Mark s2 as transparent Light2D with velocity
        s.set_render_meta_word1(
            s2,
            u32::from(PRIM_TYPE_LIGHT2D) | RENDER_META_TRANSPARENT_BIT,
        );
        s.set_velocity(s2, [1.0, 2.0, 0.0]);
        assert_eq!(s.transparent_count(), 1);
        assert_eq!(s.nonzero_velocity_count(), 1);
        assert_eq!(s.gpu_light_slots(), &[2]);
        s.assert_invariants();

        // Despawn middle (ext 20 at slot 1) -> ext 30 swaps into slot 1!
        assert!(s.despawn(20));
        assert_eq!(s.len(), 2);
        assert_eq!(s.slot_of(30), Some(1));
        assert_eq!(s.gpu_light_slots(), &[1]);
        assert_eq!(s.transparent_count(), 1);
        assert_eq!(s.nonzero_velocity_count(), 1);
        s.assert_invariants();

        // Respawn existing id (ext 30) retires old binding cleanly
        let s_new = s.spawn(30, true).unwrap();
        assert_eq!(s_new, 1);
        assert_eq!(s.transparent_count(), 0);
        assert_eq!(s.nonzero_velocity_count(), 0);
        assert!(s.gpu_light_slots().is_empty());
        s.assert_invariants();
    }

    #[test]
    fn intrusive_hierarchy_and_overflow_beyond_32_children() {
        let mut s = HyperionStore::new();
        s.spawn(0, true);
        for id in 1..=50u32 {
            s.spawn(id, true);
            assert!(s.set_parent(id, 0));
        }
        assert_eq!(s.parented_count(), 50);
        s.assert_invariants();

        let mut kids = Vec::new();
        s.collect_children_ext(s.slot_of(0).unwrap(), &mut kids);
        assert_eq!(kids.len(), 50);

        // Despawn parent orphans all 50 children in O(50)
        assert!(s.despawn(0));
        assert_eq!(s.parented_count(), 0);
        s.assert_invariants();

        // Cycle prevention
        assert!(s.set_parent(2, 1));
        assert!(s.set_parent(3, 2));
        assert!(!s.set_parent(1, 3), "cycle must be rejected");
        assert!(!s.set_parent(1, 1), "self-parent must be rejected");
        s.assert_invariants();
    }

    #[test]
    fn collect_and_cache_dirty_reuses_staging_buffers_and_packs_format1() {
        let mut s = HyperionStore::new();
        s.spawn(5, true);
        s.collect_and_cache_dirty();
        let p1 = s.staging_ptr();
        assert_eq!(s.dirty_count(), 1);

        // Clean frame -> count 0
        s.collect_and_cache_dirty();
        assert_eq!(s.dirty_count(), 0);

        // Dirty again -> reuses staging_cache capacity!
        s.dirty_tracker.mark_transform_dirty(0);
        s.collect_and_cache_dirty();
        let p2 = s.staging_ptr();
        assert_eq!(s.dirty_count(), 1);
        assert_eq!(p1, p2, "staging buffer should reuse allocation");
        assert_eq!(s.staging_u32_len(), 32);
    }

    #[test]
    fn compact_lighting_indices_track_spawn_meta_despawn_and_generation() {
        use crate::components::{RENDER_META_CASTS_SHADOW_BIT, RENDER_META_RECEIVES_LIGHT_BIT};

        let mut s = HyperionStore::new();
        let s0 = s.spawn(100, true).unwrap();
        let s1 = s.spawn(101, true).unwrap();
        let s2 = s.spawn(102, true).unwrap();
        let s3 = s.spawn(103, true).unwrap();
        // Plain spawns do not populate lighting indices.
        assert!(!s.take_lighting_changed());
        assert!(s.gpu_light_slots().is_empty());
        assert!(s.gpu_occluder_slots().is_empty());
        assert!(s.gpu_receiver_slots().is_empty());

        // s0: occluder + receiver (Quad)
        s.set_render_meta_word1(
            s0,
            RENDER_META_CASTS_SHADOW_BIT | RENDER_META_RECEIVES_LIGHT_BIT,
        );
        assert!(s.take_lighting_changed());
        // s1: Light2D even if shadow/receiver bits are also set -> tracked ONLY in gpu_light_slots
        s.set_render_meta_word1(
            s1,
            u32::from(PRIM_TYPE_LIGHT2D)
                | RENDER_META_CASTS_SHADOW_BIT
                | RENDER_META_RECEIVES_LIGHT_BIT,
        );
        // s2: receiver only (Quad)
        s.set_render_meta_word1(s2, RENDER_META_RECEIVES_LIGHT_BIT);
        // s3: occluder only (Line = 1)
        s.set_render_meta_word1(s3, 1 | RENDER_META_CASTS_SHADOW_BIT);
        assert!(s.take_lighting_changed());

        assert_eq!(s.gpu_light_slots(), &[1]);
        assert_eq!(s.gpu_occluder_slots(), &[0, 3]);
        assert_eq!(s.gpu_receiver_slots(), &[0, 2]);
        s.assert_invariants();

        // Pure movement does NOT mark lighting changed.
        s.pos[s0][0] = 42.0;
        assert!(!s.take_lighting_changed());

        // Transition s0 from occluder+receiver -> Light2D
        s.set_render_meta_word1(s0, u32::from(PRIM_TYPE_LIGHT2D));
        assert!(s.take_lighting_changed());
        assert_eq!(s.gpu_light_slots().len(), 2);
        assert_eq!(s.gpu_occluder_slots(), &[3]);
        assert_eq!(s.gpu_receiver_slots(), &[2]);
        s.assert_invariants();

        // Despawn s0 (slot 0): last slot (s3=3, ext 103) swap-removes into slot 0!
        assert!(s.despawn(100));
        assert!(s.take_lighting_changed());
        assert_eq!(s.slot_of(103), Some(0));
        assert_eq!(s.gpu_occluder_slots(), &[0]);
        assert_eq!(s.gpu_light_slots(), &[1]);
        assert_eq!(s.gpu_receiver_slots(), &[2]);
        s.assert_invariants();

        // Clear empties all compact indices cleanly.
        s.clear();
        assert!(s.take_lighting_changed());
        assert!(s.gpu_light_slots().is_empty());
        assert!(s.gpu_occluder_slots().is_empty());
        assert!(s.gpu_receiver_slots().is_empty());
        s.assert_invariants();
    }

    #[test]
    fn clear_and_shrink_to_fit_releases_hierarchy_scratch_buffers() {
        let mut s = HyperionStore::new();
        // Build 100 chains of 10 nodes each (1000 nodes total) so all three
        // hierarchy scratch buffers (hier_roots, hier_children, hier_stack) grow.
        for chain in 0..100u32 {
            let base = chain * 10;
            for offset in 0..10u32 {
                let id = base + offset;
                s.spawn(id, true).unwrap();
                if offset > 0 {
                    assert!(s.set_parent(id, id - 1));
                }
            }
        }
        crate::systems::transform_and_propagate(&mut s);
        crate::systems::update_bounding_radii(&mut s);
        s.collect_and_cache_dirty();

        assert!(s.hier_roots.capacity() >= 100);
        assert!(s.hier_children.capacity() >= 900);
        assert!(s.hier_stack.capacity() >= 1000);

        s.clear();
        s.shrink_to_fit();

        assert_eq!(s.hier_roots.capacity(), 0);
        assert_eq!(s.hier_children.capacity(), 0);
        assert_eq!(s.hier_stack.capacity(), 0);
        assert_eq!(s.staging_cache.capacity(), 0);
        assert_eq!(s.staging_indices_cache.capacity(), 0);
        assert_eq!(s.entity_map.capacity(), 0);
        s.assert_invariants();
    }

    #[test]
    fn shrink_to_fit_after_despawn_all_releases_hierarchy_scratch_without_clear() {
        let mut s = HyperionStore::new();
        for chain in 0..100u32 {
            let base = chain * 10;
            for offset in 0..10u32 {
                let id = base + offset;
                s.spawn(id, true).unwrap();
                if offset > 0 {
                    assert!(s.set_parent(id, id - 1));
                }
            }
        }
        crate::systems::transform_and_propagate(&mut s);
        assert!(s.hier_roots.capacity() >= 100);
        assert!(s.hier_children.capacity() >= 900);
        assert!(s.hier_stack.capacity() >= 1000);

        for id in 0..1000u32 {
            assert!(s.despawn(id));
        }
        s.shrink_to_fit();

        assert_eq!(s.hier_roots.capacity(), 0);
        assert_eq!(s.hier_children.capacity(), 0);
        assert_eq!(s.hier_stack.capacity(), 0);
        s.assert_invariants();
    }

    #[test]
    fn c15_max_gpu_entities_enforced_and_respawn_at_cap_succeeds() {
        let mut s = HyperionStore::new();
        let cap = crate::protocol_gen::MAX_GPU_ENTITIES;
        for id in 0..cap as u32 {
            assert!(s.spawn(id, true).is_some(), "spawn {id} below cap should succeed");
        }
        assert_eq!(s.len(), cap);
        assert_eq!(s.entity_map.rejected_ids(), 0);

        // New external ID past MAX_GPU_ENTITIES must be rejected and recorded
        assert!(s.spawn(cap as u32, true).is_none());
        assert_eq!(s.len(), cap);
        assert_eq!(s.entity_map.rejected_ids(), 1);

        // Respawning an already-live external ID at cap despawns first and succeeds
        let reused_slot = s.spawn(42, false);
        assert!(reused_slot.is_some());
        assert_eq!(s.len(), cap);
    }

    #[test]
    fn c15_set_active_pauses_systems_without_altering_hidden_bit() {
        let mut s = HyperionStore::new();
        let slot = s.spawn(10, true).unwrap();
        s.set_velocity(slot, [10.0, 0.0, 0.0]);
        assert!(s.is_active(slot));
        assert_eq!(crate::systems::count_active(&s), 1);

        s.set_active(slot, false);
        assert!(!s.is_active(slot));
        assert!(!s.is_hidden(slot));
        assert_eq!(crate::systems::count_active(&s), 0);

        let before_x = s.pos(slot)[0];
        crate::systems::velocity_system(&mut s, 0.5);
        assert_eq!(s.pos(slot)[0], before_x);

        s.set_active(slot, true);
        assert!(s.is_active(slot));
        crate::systems::velocity_system(&mut s, 0.5);
        assert!(s.pos(slot)[0] > before_x);
    }
}
