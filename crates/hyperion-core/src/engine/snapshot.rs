//! HSNP snapshot serialization & restore (v4 writer, backward-compatible v1..=v4 reader).

use std::collections::HashMap;

use crate::components::*;
use crate::engine::Engine;
use crate::store::{
    FLAG_ACTIVE, FLAG_BOUNDS_OVERRIDE, FLAG_EXPLICIT_TRANSPARENT, FLAG_HAS_DEPTH,
    FLAG_HAS_LIGHT_FLAGS, FLAG_IS_2D, FLAG_LOCAL_HIDDEN, HyperionStore, NO_LINK,
};

/// Snapshot format version written by `snapshot_create` (`C2.3`: HSNP v5).
/// v1, v2, v3, and v4 snapshots remain readable on restore.
pub const SNAPSHOT_VERSION: u32 = 5;

struct ParsedEntity {
    pos: [f32; 3],
    vel: [f32; 3],
    rot: [f32; 4],
    scale: [f32; 3],
    model_matrix: [f32; 16],
    bounding_radius: f32,
    texture_layer: u32,
    mesh_handle: u32,
    render_prim: u8,
    parent: u32,
    active: bool,
    prim_params: [f32; 8],
    children: Vec<u32>,
    is_2d: bool,
    has_depth: bool,
    transparent: bool,
    light_flags: Option<u32>,
    hidden: bool,
    bounds_override: bool,
    pivot: [f32; 2],
    skew: [f32; 2],
    local_alpha: f32,
    local_hidden: bool,
    explicit_transparent: bool,
}

impl Engine {
    /// Serialize the entire engine state into deterministic HSNP v4 bytes.
    pub fn snapshot_create(&self) -> Vec<u8> {
        let mut buf = Vec::with_capacity(4096);

        buf.extend_from_slice(b"HSNP");
        buf.extend_from_slice(&SNAPSHOT_VERSION.to_le_bytes());
        buf.extend_from_slice(&self.tick_count.to_le_bytes());

        let mapped: Vec<(u32, u32)> = self.store.entity_map.sorted_mapped();
        buf.extend_from_slice(&(mapped.len() as u32).to_le_bytes());
        buf.extend_from_slice(&(mapped.len() as u32).to_le_bytes());

        // Entity map entries sorted by ext_id: [ext_id: u32][key: u64][flags: u8]
        for &(ext_id, slot_u32) in &mapped {
            let slot = slot_u32 as usize;
            buf.extend_from_slice(&ext_id.to_le_bytes());
            buf.extend_from_slice(&u64::from(ext_id).to_le_bytes());
            buf.push(u8::from(self.store.is_2d(slot)));
        }

        // Entity records in ascending ext_id order (deterministic byte output)
        let mut kids = Vec::new();
        for &(ext_id, slot_u32) in &mapped {
            let s = slot_u32 as usize;
            buf.extend_from_slice(&u64::from(ext_id).to_le_bytes());

            let mask_offset = buf.len();
            buf.extend_from_slice(&0u32.to_le_bytes());
            let mut mask: u32 = 0;

            // bit 0: Position (12 B, 3D entities)
            if !self.store.is_2d(s) {
                mask |= 1 << 0;
                for v in self.store.pos[s] {
                    buf.extend_from_slice(&v.to_le_bytes());
                }
            }

            // bit 1: Velocity (12 B)
            if self.store.has_velocity(s) {
                mask |= 1 << 1;
                for v in self.store.velocity[s] {
                    buf.extend_from_slice(&v.to_le_bytes());
                }
            }

            if !self.store.is_2d(s) {
                // bit 2: Rotation (16 B)
                mask |= 1 << 2;
                for v in self.store.rot[s] {
                    buf.extend_from_slice(&v.to_le_bytes());
                }
                // bit 3: Scale (12 B)
                mask |= 1 << 3;
                for v in self.store.scale[s] {
                    buf.extend_from_slice(&v.to_le_bytes());
                }
            }

            // bit 4: ModelMatrix (64 B)
            mask |= 1 << 4;
            for v in self.store.model_matrix(s) {
                buf.extend_from_slice(&v.to_le_bytes());
            }

            // bit 5: BoundingRadius (4 B)
            mask |= 1 << 5;
            buf.extend_from_slice(&self.store.bounding_radius(s).to_le_bytes());

            // bit 6: TextureLayerIndex (4 B)
            mask |= 1 << 6;
            buf.extend_from_slice(&self.store.tex_index(s).to_le_bytes());

            // bit 7: MeshHandle (4 B)
            mask |= 1 << 7;
            buf.extend_from_slice(&self.store.mesh_handle(s).to_le_bytes());

            // bit 8: RenderPrimitive (1 B)
            mask |= 1 << 8;
            buf.push(self.store.render_primitive(s));

            // bit 9: Parent (4 B)
            if self.store.parent_ext[s] != NO_LINK {
                mask |= 1 << 9;
                buf.extend_from_slice(&self.store.parent_ext[s].to_le_bytes());
            }

            // bit 10: Active (0 B)
            if self.store.is_active(s) {
                mask |= 1 << 10;
            }

            // bit 11: ExternalId (4 B)
            mask |= 1 << 11;
            buf.extend_from_slice(&ext_id.to_le_bytes());

            // bit 12: PrimitiveParams (32 B)
            mask |= 1 << 12;
            for v in self.store.prim_params(s) {
                buf.extend_from_slice(&v.to_le_bytes());
            }

            // bit 13: LocalMatrix intentionally skipped (dead)

            // bit 14: sorted inline children (<= 32)
            kids.clear();
            self.store.collect_children_ext(s, &mut kids);
            if !kids.is_empty() {
                kids.sort_unstable();
                let inline = kids.len().min(32);
                mask |= 1 << 14;
                buf.push(inline as u8);
                for &k in &kids[..inline] {
                    buf.extend_from_slice(&k.to_le_bytes());
                }
            }

            // bit 15: Transform2D (20 B, 2D entities)
            if self.store.is_2d(s) {
                mask |= 1 << 15;
                let t2d = Transform2D {
                    x: self.store.pos[s][0],
                    y: self.store.pos[s][1],
                    rot: self.store.rot[s][0],
                    sx: self.store.scale[s][0],
                    sy: self.store.scale[s][1],
                };
                buf.extend_from_slice(bytemuck::bytes_of(&t2d));
            }

            // bit 16: Depth (4 B)
            if self.store.has_depth(s) {
                mask |= 1 << 16;
                buf.extend_from_slice(&self.store.pos[s][2].to_le_bytes());
            }

            // bit 17: Transparent (1 B)
            if self.store.is_transparent(s) {
                mask |= 1 << 17;
                buf.push(1u8);
            }

            // bit 18: OverflowChildren (> 32 children)
            if kids.len() > 32 {
                mask |= 1 << 18;
                let ov_len = (kids.len() - 32) as u32;
                buf.extend_from_slice(&ov_len.to_le_bytes());
                for &k in &kids[32..] {
                    buf.extend_from_slice(&k.to_le_bytes());
                }
            }

            // bit 19: LightFlags (4 B)
            if self.store.has_light_flags(s) {
                mask |= 1 << 19;
                buf.extend_from_slice(&self.store.light_flags_raw(s).to_le_bytes());
            }

            // bit 20: Hidden (1 B)
            if self.store.is_hidden(s) {
                mask |= 1 << 20;
                buf.push(1u8);
            }

            // bit 21: BoundsOverride (0 B, P3)
            if self.store.is_bounds_override(s) {
                mask |= 1 << 21;
            }

            // bit 22: Pivot (8 B, v5)
            let pv = self.store.pivot[s];
            if pv[0] != 0.0 || pv[1] != 0.0 {
                mask |= 1 << 22;
                buf.extend_from_slice(&pv[0].to_le_bytes());
                buf.extend_from_slice(&pv[1].to_le_bytes());
            }

            // bit 23: Skew (8 B, v5)
            let sk = self.store.skew[s];
            if sk[0] != 0.0 || sk[1] != 0.0 {
                mask |= 1 << 23;
                buf.extend_from_slice(&sk[0].to_le_bytes());
                buf.extend_from_slice(&sk[1].to_le_bytes());
            }

            // bit 24: LocalAlpha (4 B, v5)
            let la = self.store.local_alpha[s];
            if la != 1.0 {
                mask |= 1 << 24;
                buf.extend_from_slice(&la.to_le_bytes());
            }

            // bit 25: LocalHidden flag (0 B, v5)
            if self.store.is_local_hidden(s) {
                mask |= 1 << 25;
            }

            // bit 26: ExplicitTransparent flag (0 B, v5)
            if self.store.is_explicit_transparent(s) {
                mask |= 1 << 26;
            }

            buf[mask_offset..mask_offset + 4].copy_from_slice(&mask.to_le_bytes());
        }

        // Physics section
        #[cfg(feature = "physics-2d")]
        {
            buf.push(1u8);
            let len_offset = buf.len();
            buf.extend_from_slice(&0u32.to_le_bytes());
            crate::physics::snapshot::serialize_physics(&mut buf, &self.physics);
            let section_len = (buf.len() - len_offset - 4) as u32;
            buf[len_offset..len_offset + 4].copy_from_slice(&section_len.to_le_bytes());
        }
        #[cfg(not(feature = "physics-2d"))]
        buf.push(0u8);

        // v4 trailer (57 B): accumulator(4) + listener_pos/prev/vel(36) + ambient(16) + backend(1)
        buf.extend_from_slice(&self.accumulator.to_le_bytes());
        for v in self
            .listener_pos
            .iter()
            .chain(self.listener_prev_pos.iter())
            .chain(self.listener_vel.iter())
        {
            buf.extend_from_slice(&v.to_le_bytes());
        }
        for c in self.ambient_light {
            buf.extend_from_slice(&c.to_le_bytes());
        }
        buf.push(self.lighting_backend);

        buf
    }

    /// Restore engine state atomically from HSNP v1..=v4 bytes.
    pub fn snapshot_restore(&mut self, data: &[u8]) -> bool {
        if data.len() < 24 || &data[0..4] != b"HSNP" {
            return false;
        }
        let mut cursor = 4usize;

        macro_rules! read_pod {
            ($t:ty) => {{
                let size = std::mem::size_of::<$t>();
                if cursor + size > data.len() {
                    return false;
                }
                let val: $t = bytemuck::pod_read_unaligned(&data[cursor..cursor + size]);
                cursor += size;
                val
            }};
        }

        let version = read_pod!(u32);
        if version == 0 || version > SNAPSHOT_VERSION {
            return false;
        }
        let v2 = version >= 2;

        let tick = read_pod!(u64);
        let entity_count = read_pod!(u32);
        let map_len = read_pod!(u32) as usize;
        let entry_size = if v2 { 13 } else { 12 };
        match map_len.checked_mul(entry_size) {
            Some(needed) if data.len().saturating_sub(cursor) >= needed => {}
            _ => return false,
        }

        let mut ext_to_key: Vec<(u32, u64, u8)> = Vec::with_capacity(map_len);
        for _ in 0..map_len {
            let ext_id = read_pod!(u32);
            if ext_id > crate::entity_map::MAX_EXTERNAL_ID {
                return false;
            }
            let old_key = read_pod!(u64);
            let flags = if v2 { read_pod!(u8) } else { 0u8 };
            ext_to_key.push((ext_id, old_key, flags));
        }

        let mut parsed_map: HashMap<u64, ParsedEntity> =
            HashMap::with_capacity((entity_count as usize).min(map_len + 1));

        for _ in 0..entity_count {
            let old_key = read_pod!(u64);
            let mask: u32 = if v2 {
                read_pod!(u32)
            } else {
                u32::from(read_pod!(u16))
            };

            let position = if mask & (1 << 0) != 0 {
                let p = read_pod!(Position).0.to_array();
                if !p.iter().all(|v| v.is_finite()) {
                    return false;
                }
                p
            } else {
                [0.0; 3]
            };
            let vel = if mask & (1 << 1) != 0 {
                let v = read_pod!(Velocity).0.to_array();
                if !v.iter().all(|x| x.is_finite()) {
                    return false;
                }
                v
            } else {
                [0.0; 3]
            };
            let rotation = if mask & (1 << 2) != 0 {
                let r = read_pod!(Rotation).0.to_array();
                if !r.iter().all(|v| v.is_finite()) {
                    return false;
                }
                r
            } else {
                [0.0, 0.0, 0.0, 1.0]
            };
            let scale_3d = if mask & (1 << 3) != 0 {
                let s = read_pod!(Scale).0.to_array();
                if !s.iter().all(|v| v.is_finite()) {
                    return false;
                }
                s
            } else {
                [1.0; 3]
            };
            let model_matrix = if mask & (1 << 4) != 0 {
                let m = read_pod!(ModelMatrix).0;
                if !m.iter().all(|v| v.is_finite()) {
                    return false;
                }
                m
            } else {
                ModelMatrix::default().0
            };
            let bounding_radius = if mask & (1 << 5) != 0 {
                let br = read_pod!(BoundingRadius).0;
                if !br.is_finite() || br < 0.0 {
                    return false;
                }
                br
            } else {
                0.5
            };
            let texture_layer = if mask & (1 << 6) != 0 {
                read_pod!(TextureLayerIndex).0
            } else {
                0
            };
            let mesh_handle = if mask & (1 << 7) != 0 {
                read_pod!(MeshHandle).0
            } else {
                0
            };
            let render_prim = if mask & (1 << 8) != 0 {
                read_pod!(RenderPrimitive).0
            } else {
                0
            };
            let parent = if mask & (1 << 9) != 0 {
                read_pod!(u32)
            } else {
                NO_LINK
            };
            let active = mask & (1 << 10) != 0;
            let _external_id = if mask & (1 << 11) != 0 {
                read_pod!(u32)
            } else {
                0
            };
            let prim_params = if mask & (1 << 12) != 0 {
                let pp = read_pod!(PrimitiveParams).0;
                if !pp.iter().all(|v| v.is_finite()) {
                    return false;
                }
                pp
            } else {
                [0.0; 8]
            };

            // bit 13: LocalMatrix — safely skip 64 B at any alignment (no panic on unaligned &)
            if mask & (1 << 13) != 0 {
                if cursor + 64 > data.len() {
                    return false;
                }
                cursor += 64;
            }

            let mut children = Vec::new();
            if mask & (1 << 14) != 0 {
                if cursor >= data.len() {
                    return false;
                }
                let count = data[cursor] as usize;
                cursor += 1;
                if count > 32 {
                    return false;
                }
                let needed = count * 4;
                if cursor + needed > data.len() {
                    return false;
                }
                for i in 0..count {
                    children.push(u32::from_le_bytes(
                        data[cursor + i * 4..cursor + i * 4 + 4].try_into().unwrap(),
                    ));
                }
                cursor += needed;
            }

            let transform_2d = if mask & (1 << 15) != 0 {
                let t2d = read_pod!(Transform2D);
                if ![t2d.x, t2d.y, t2d.rot, t2d.sx, t2d.sy]
                    .iter()
                    .all(|v| v.is_finite())
                {
                    return false;
                }
                Some(t2d)
            } else {
                None
            };
            let depth = if mask & (1 << 16) != 0 {
                let d = read_pod!(Depth).0;
                if !d.is_finite() {
                    return false;
                }
                Some(d)
            } else {
                None
            };
            let transparent = if mask & (1 << 17) != 0 {
                read_pod!(Transparent).0 != 0
            } else {
                false
            };

            if mask & (1 << 18) != 0 {
                let count = read_pod!(u32) as usize;
                match count.checked_mul(4) {
                    Some(needed) if data.len().saturating_sub(cursor) >= needed => {}
                    _ => return false,
                }
                children.reserve(count);
                for i in 0..count {
                    children.push(u32::from_le_bytes(
                        data[cursor + i * 4..cursor + i * 4 + 4].try_into().unwrap(),
                    ));
                }
                cursor += count * 4;
            }

            let light_flags = if mask & (1 << 19) != 0 {
                Some(read_pod!(LightFlags).0)
            } else {
                None
            };
            let hidden = if mask & (1 << 20) != 0 {
                read_pod!(Hidden).0 != 0
            } else {
                false
            };
            let bounds_override = mask & (1 << 21) != 0;
            let pivot = if mask & (1 << 22) != 0 {
                let x = read_pod!(f32);
                let y = read_pod!(f32);
                if !x.is_finite() || !y.is_finite() {
                    return false;
                }
                [x, y]
            } else {
                [0.0, 0.0]
            };
            let skew = if mask & (1 << 23) != 0 {
                let x = read_pod!(f32);
                let y = read_pod!(f32);
                if !x.is_finite() || !y.is_finite() {
                    return false;
                }
                [x, y]
            } else {
                [0.0, 0.0]
            };
            let local_alpha = if mask & (1 << 24) != 0 {
                let a = read_pod!(f32);
                if !a.is_finite() || a < 0.0 {
                    return false;
                }
                a.clamp(0.0, 1.0)
            } else {
                1.0
            };
            let local_hidden = if version >= 5 {
                mask & (1 << 25) != 0
            } else {
                hidden
            };
            let explicit_transparent = if version >= 5 {
                mask & (1 << 26) != 0
            } else {
                transparent
            };

            let (pos, rot, scale, is_2d) = if let Some(t2d) = transform_2d {
                (
                    [t2d.x, t2d.y, depth.unwrap_or(0.0)],
                    [t2d.rot, 0.0, 0.0, 1.0],
                    [t2d.sx, t2d.sy, 1.0],
                    true,
                )
            } else {
                (position, rotation, scale_3d, false)
            };

            parsed_map.insert(
                old_key,
                ParsedEntity {
                    pos,
                    vel,
                    rot,
                    scale,
                    model_matrix,
                    bounding_radius,
                    texture_layer,
                    mesh_handle,
                    render_prim,
                    parent,
                    active,
                    prim_params,
                    children,
                    is_2d,
                    has_depth: depth.is_some(),
                    transparent,
                    light_flags,
                    hidden,
                    bounds_override,
                    pivot,
                    skew,
                    local_alpha,
                    local_hidden,
                    explicit_transparent,
                },
            );
        }

        // Rebuild HyperionStore from mapped entries
        let mut new_store = HyperionStore::new();
        new_store.reserve_additional(ext_to_key.len());
        let mut parent_links: Vec<(u32, u32)> = Vec::new();

        for &(ext_id, old_key, map_flags) in &ext_to_key {
            let Some(rec) = parsed_map.get(&old_key) else {
                continue;
            };
            let is_2d = rec.is_2d || (map_flags & 1 != 0);
            let Some(slot) = new_store.spawn(ext_id, is_2d) else {
                return false;
            };

            let mut flags = if rec.active { FLAG_ACTIVE } else { 0 };
            if is_2d {
                flags |= FLAG_IS_2D;
            }
            if rec.has_depth {
                flags |= FLAG_HAS_DEPTH;
            }
            if rec.bounds_override {
                flags |= FLAG_BOUNDS_OVERRIDE;
            }
            if rec.light_flags.is_some() {
                flags |= FLAG_HAS_LIGHT_FLAGS;
            }
            if rec.local_hidden {
                flags |= FLAG_LOCAL_HIDDEN;
            }
            if rec.explicit_transparent {
                flags |= FLAG_EXPLICIT_TRANSPARENT;
            }
            new_store.flags[slot] = flags;
            new_store.pos[slot] = rec.pos;
            new_store.rot[slot] = rec.rot;
            new_store.scale[slot] = rec.scale;
            new_store.pivot[slot] = rec.pivot;
            new_store.skew[slot] = rec.skew;
            new_store.local_alpha[slot] = rec.local_alpha;
            new_store.set_velocity(slot, rec.vel);
            new_store.set_model_matrix(slot, &rec.model_matrix);
            new_store.set_bounding_radius_raw(slot, rec.bounding_radius);
            new_store.set_tex_index(slot, rec.texture_layer);
            new_store.set_mesh_handle(slot, rec.mesh_handle);
            new_store
                .gpu_prim_params_mut_slice(slot)
                .copy_from_slice(&rec.prim_params);

            let mut word1 = u32::from(rec.render_prim) & RENDER_META_PRIM_TYPE_MASK;
            if rec.hidden {
                word1 |= RENDER_META_HIDDEN_BIT;
            }
            if rec.transparent || rec.local_alpha < 1.0 {
                word1 |= RENDER_META_TRANSPARENT_BIT;
            }
            if let Some(lf) = rec.light_flags {
                word1 |= lf & LIGHT_FLAGS_MASK;
            }
            new_store.set_render_meta_word1(slot, word1);
            new_store.sync_effective_visibility_and_alpha(slot, rec.hidden, rec.local_alpha);

            if rec.parent != NO_LINK {
                parent_links.push((ext_id, rec.parent));
            }
            for &child_ext in &rec.children {
                parent_links.push((child_ext, ext_id));
            }
        }

        for (child_ext, parent_ext) in parent_links {
            let _ = new_store.set_parent(child_ext, parent_ext);
        }
        new_store.propagate_hierarchy_visibility_and_alpha();

        // Physics section
        let physics_section: Option<(usize, usize)> = if v2 {
            let present = read_pod!(u8);
            match present {
                0 => None,
                1 => {
                    let section_len = read_pod!(u32) as usize;
                    if data.len().saturating_sub(cursor) < section_len {
                        return false;
                    }
                    let start = cursor;
                    cursor += section_len;
                    Some((start, section_len))
                }
                _ => return false,
            }
        } else {
            None
        };

        // Trailer (v3: 40B, v4: 57B; empty trailer accepted for bare v3/v4 fixtures)
        let mut accumulator = 0.0f32;
        let mut listener_pos = [0.0f32; 3];
        let mut listener_prev_pos = [0.0f32; 3];
        let mut listener_vel = [0.0f32; 3];
        let mut ambient_light = [0.0f32, 0.0, 0.0, 1.0];
        let mut lighting_backend = 0u8;

        let rem = data.len().saturating_sub(cursor);
        if version == 3 && rem > 0 {
            if rem < 40 {
                return false;
            }
            accumulator = read_pod!(f32);
            for v in listener_pos
                .iter_mut()
                .chain(listener_prev_pos.iter_mut())
                .chain(listener_vel.iter_mut())
            {
                *v = read_pod!(f32);
            }
            if !accumulator.is_finite()
                || accumulator < 0.0
                || listener_pos.iter().any(|x| !x.is_finite())
                || listener_prev_pos.iter().any(|x| !x.is_finite())
                || listener_vel.iter().any(|x| !x.is_finite())
            {
                return false;
            }
        } else if version >= 4 && rem > 0 {
            if rem < 57 {
                return false;
            }
            accumulator = read_pod!(f32);
            for v in listener_pos
                .iter_mut()
                .chain(listener_prev_pos.iter_mut())
                .chain(listener_vel.iter_mut())
                .chain(ambient_light.iter_mut())
            {
                *v = read_pod!(f32);
            }
            lighting_backend = read_pod!(u8);
            if !accumulator.is_finite()
                || accumulator < 0.0
                || lighting_backend > 2
                || listener_pos.iter().any(|x| !x.is_finite())
                || listener_prev_pos.iter().any(|x| !x.is_finite())
                || listener_vel.iter().any(|x| !x.is_finite())
                || ambient_light.iter().any(|x| !x.is_finite())
            {
                return false;
            }
        }
        let _ = cursor;

        #[cfg(not(feature = "physics-2d"))]
        let _ = physics_section;

        #[cfg(feature = "physics-2d")]
        let mut new_physics = {
            let mut wp = crate::physics::HyperionPhysicsWorld::with_config(self.physics_base);
            if let Some((start, len)) = physics_section
                && !crate::physics::snapshot::restore_physics(
                    &data[start..start + len],
                    &mut new_store,
                    &mut wp,
                    version,
                )
            {
                return false;
            }
            wp.refill_character_states();
            wp
        };

        let _ = new_store.take_ids_changed();
        let _ = new_store.take_lighting_changed();
        self.store = new_store;
        self.ids_generation = self.ids_generation.wrapping_add(1);
        self.lighting_generation = self.lighting_generation.wrapping_add(1);
        #[cfg(feature = "physics-2d")]
        {
            std::mem::swap(&mut self.physics, &mut new_physics);
        }
        #[cfg(feature = "physics-debug")]
        {
            self.debug_render_enabled = false;
            self.debug_lines.clear();
        }
        self.dropped_command_bytes = 0;
        self.batch_staging.clear();
        self.accumulator = accumulator;
        self.tick_count = tick;
        self.listener_pos = listener_pos;
        self.listener_prev_pos = listener_prev_pos;
        self.listener_vel = listener_vel;
        self.listener_updated_this_frame = false;
        self.last_update_dt = crate::engine::FIXED_DT;
        self.ambient_light = ambient_light;
        self.lighting_backend = lighting_backend;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::FIXED_DT;
    use crate::ring_buffer::{Command, CommandType};

    fn cmd(cmd_type: CommandType, entity_id: u32, payload: [u8; 16]) -> Command {
        Command {
            cmd_type,
            entity_id,
            payload,
        }
    }

    fn spawn(id: u32, is_2d: bool) -> Command {
        let mut p = [0u8; 16];
        p[0] = u8::from(is_2d);
        cmd(CommandType::SpawnEntity, id, p)
    }

    #[test]
    fn snapshot_v4_roundtrips_ambient_lighting_and_bounds_override() {
        let mut e = Engine::new();
        let mut r = [0u8; 16];
        r[0..4].copy_from_slice(&42.0f32.to_le_bytes());
        let mut amb = [0u8; 16];
        amb[0..4].copy_from_slice(&0.25f32.to_le_bytes());
        amb[4..8].copy_from_slice(&0.5f32.to_le_bytes());
        amb[8..12].copy_from_slice(&0.75f32.to_le_bytes());
        amb[12..16].copy_from_slice(&1.2f32.to_le_bytes());
        let mut bk = [0u8; 16];
        bk[0] = 1;
        e.process_commands(&[
            spawn(10, true),
            cmd(CommandType::SetBoundingRadius, 10, r),
            cmd(CommandType::SetAmbientLight, 0, amb),
            cmd(CommandType::SetLightingBackend, 0, bk),
        ]);
        e.update(FIXED_DT);
        let snap = e.snapshot_create();
        let ver = u32::from_le_bytes(snap[4..8].try_into().unwrap());
        assert_eq!(ver, SNAPSHOT_VERSION);

        let mut e2 = Engine::new();
        e2.note_dropped_command_bytes(99);
        assert!(e2.snapshot_restore(&snap));
        assert_eq!(e2.ambient_light(), [0.25, 0.5, 0.75, 1.2]);
        assert_eq!(e2.lighting_backend(), 1);
        assert_eq!(e2.dropped_command_bytes(), 0);
        let s2 = e2.store.slot_of(10).unwrap();
        assert!(e2.store.is_bounds_override(s2));
        assert_eq!(e2.store.bounding_radius(s2), 42.0);
        e2.update(FIXED_DT);
        assert_eq!(e2.store.bounding_radius(e2.store.slot_of(10).unwrap()), 42.0);
    }

    #[test]
    fn snapshot_restore_rejects_corrupt_trailer_and_oversized_ext_id() {
        let mut e = Engine::new();
        e.process_commands(&[spawn(0, true)]);
        e.update(FIXED_DT);
        let snap = e.snapshot_create();

        // Corrupt accumulator -> NaN
        let mut bad_nan = snap.clone();
        let trailer_start = bad_nan.len() - 57;
        bad_nan[trailer_start..trailer_start + 4].copy_from_slice(&f32::NAN.to_le_bytes());
        let mut dst = Engine::new();
        assert!(!dst.snapshot_restore(&bad_nan));

        // Corrupt accumulator -> negative
        let mut bad_neg = snap.clone();
        bad_neg[trailer_start..trailer_start + 4].copy_from_slice(&(-0.1f32).to_le_bytes());
        assert!(!dst.snapshot_restore(&bad_neg));

        // Corrupt lighting_backend -> 9
        let mut bad_bk = snap.clone();
        let last = bad_bk.len() - 1;
        bad_bk[last] = 9;
        assert!(!dst.snapshot_restore(&bad_bk));

        // Truncated trailer
        let bad_trunc = &snap[..snap.len() - 5];
        assert!(!dst.snapshot_restore(bad_trunc));

        // Oversized ext_id (> MAX_EXTERNAL_ID) in entity_map entry (starts at byte 24)
        let mut bad_ext = snap.clone();
        let bad_id = (crate::entity_map::MAX_EXTERNAL_ID + 1).to_le_bytes();
        bad_ext[24..28].copy_from_slice(&bad_id);
        assert!(!dst.snapshot_restore(&bad_ext));
    }

    #[test]
    fn snapshot_overflow_children_beyond_32_roundtrips() {
        let mut e = Engine::new();
        e.process_commands(&[spawn(0, true)]);
        let mut cmds = Vec::new();
        for id in 1..=40u32 {
            cmds.push(spawn(id, true));
            let mut pp = [0u8; 16];
            pp[0..4].copy_from_slice(&0u32.to_le_bytes());
            cmds.push(cmd(CommandType::SetParent, id, pp));
        }
        e.process_commands(&cmds);
        e.update(FIXED_DT);

        let h1 = e.state_hash();
        let snap = e.snapshot_create();
        let mut e2 = Engine::new();
        assert!(e2.snapshot_restore(&snap));
        e2.store.assert_invariants();
        assert_eq!(e2.state_hash(), h1);
    }

    #[cfg(feature = "physics-2d")]
    #[test]
    fn snapshot_v4_preserves_character_up_explicit() {
        let mut e = Engine::new();
        let mut up_p = [0u8; 16];
        up_p[0..4].copy_from_slice(&1.0f32.to_le_bytes());
        up_p[4..8].copy_from_slice(&0.0f32.to_le_bytes());
        let mut body_p = [0u8; 16];
        body_p[0] = 2; // kinematic
        let mut col_p = [0u8; 16];
        col_p[0] = 0;
        col_p[1..5].copy_from_slice(&1.0f32.to_le_bytes());
        e.process_commands(&[
            spawn(1, true),
            cmd(CommandType::CreateRigidBody, 1, body_p),
            cmd(CommandType::CreateCollider, 1, col_p),
            cmd(CommandType::CreateCharacterController, 1, [0; 16]),
            cmd(CommandType::SetCharacterUp, 1, up_p),
        ]);
        e.update(FIXED_DT);

        let h1 = e.state_hash();
        let snap = e.snapshot_create();
        let mut e2 = Engine::new();
        assert!(e2.snapshot_restore(&snap));
        let entry = &e2.physics.character_map[&1];
        assert!(entry.up_explicit);
        assert_eq!((entry.controller.up.x, entry.controller.up.y), (1.0, 0.0));
        assert_eq!(e2.state_hash(), h1);
    }

    fn spawn_3d(id: u32) -> Command {
        cmd(CommandType::SpawnEntity, id, [0u8; 16])
    }

    fn pos_cmd(id: u32, x: f32, y: f32, z: f32) -> Command {
        let mut p = [0u8; 16];
        p[0..4].copy_from_slice(&x.to_le_bytes());
        p[4..8].copy_from_slice(&y.to_le_bytes());
        p[8..12].copy_from_slice(&z.to_le_bytes());
        cmd(CommandType::SetPosition, id, p)
    }

    #[test]
    fn snapshot_v1_backward_compat() {
        let mut buf: Vec<u8> = Vec::new();
        buf.extend_from_slice(b"HSNP");
        buf.extend_from_slice(&1u32.to_le_bytes());
        buf.extend_from_slice(&77u64.to_le_bytes());
        buf.extend_from_slice(&1u32.to_le_bytes());
        buf.extend_from_slice(&1u32.to_le_bytes());
        buf.extend_from_slice(&0u32.to_le_bytes());
        let old_bits: u64 = (1 << 32) | 42;
        buf.extend_from_slice(&old_bits.to_le_bytes());
        buf.extend_from_slice(&old_bits.to_le_bytes());
        let mask: u16 = (1 << 0) | (1 << 11);
        buf.extend_from_slice(&mask.to_le_bytes());
        buf.extend_from_slice(&5.0f32.to_le_bytes());
        buf.extend_from_slice(&6.0f32.to_le_bytes());
        buf.extend_from_slice(&7.0f32.to_le_bytes());
        buf.extend_from_slice(&0u32.to_le_bytes());

        let mut engine = Engine::new();
        assert!(engine.snapshot_restore(&buf));
        assert_eq!(engine.tick_count(), 77);
        let s = engine.store.slot_of(0).unwrap();
        assert_eq!(engine.store.pos[s], [5.0, 6.0, 7.0]);
    }

    #[test]
    fn snapshot_security_guards() {
        // Invalid magic
        let mut e = Engine::new();
        assert!(!e.snapshot_restore(b"BADDxxxxxxxxxxxxxxxxxxxxxxxx"));

        // Future version
        e.process_commands(&[spawn_3d(0)]);
        let mut snap = e.snapshot_create();
        snap[4..8].copy_from_slice(&(SNAPSHOT_VERSION + 1).to_le_bytes());
        assert!(!e.snapshot_restore(&snap));

        // Unknown / truncated physics section
        let mut s2 = Vec::new();
        s2.extend_from_slice(b"HSNP");
        s2.extend_from_slice(&SNAPSHOT_VERSION.to_le_bytes());
        s2.extend_from_slice(&0u64.to_le_bytes());
        s2.extend_from_slice(&0u32.to_le_bytes());
        s2.extend_from_slice(&0u32.to_le_bytes());
        s2.push(1u8);
        s2.extend_from_slice(&100u32.to_le_bytes());
        assert!(!e.snapshot_restore(&s2));

        // Overflowing physics section_len
        let mut s3 = Vec::new();
        s3.extend_from_slice(b"HSNP");
        s3.extend_from_slice(&SNAPSHOT_VERSION.to_le_bytes());
        s3.extend_from_slice(&0u64.to_le_bytes());
        s3.extend_from_slice(&0u32.to_le_bytes());
        s3.extend_from_slice(&0u32.to_le_bytes());
        s3.push(1u8);
        s3.extend_from_slice(&u32::MAX.to_le_bytes());
        s3.extend_from_slice(&[0u8; 32]);
        assert!(!e.snapshot_restore(&s3));

        // Oversized entity map_len
        let mut s4 = Vec::new();
        s4.extend_from_slice(b"HSNP");
        s4.extend_from_slice(&SNAPSHOT_VERSION.to_le_bytes());
        s4.extend_from_slice(&0u64.to_le_bytes());
        s4.extend_from_slice(&0u32.to_le_bytes());
        s4.extend_from_slice(&u32::MAX.to_le_bytes());
        assert!(!e.snapshot_restore(&s4));

        // Oversized children count (> 32)
        let mut s5 = Vec::new();
        s5.extend_from_slice(b"HSNP");
        s5.extend_from_slice(&SNAPSHOT_VERSION.to_le_bytes());
        s5.extend_from_slice(&0u64.to_le_bytes());
        s5.extend_from_slice(&1u32.to_le_bytes());
        s5.extend_from_slice(&0u32.to_le_bytes());
        s5.extend_from_slice(&7u64.to_le_bytes());
        s5.extend_from_slice(&(1u32 << 14).to_le_bytes());
        s5.push(200);
        s5.extend_from_slice(&[0u8; 800]);
        assert!(!e.snapshot_restore(&s5));

        // LocalMatrix legacy bit 13 survives every byte alignment without panicking
        for pad in 0..4u32 {
            let mut s6 = Vec::new();
            s6.extend_from_slice(b"HSNP");
            s6.extend_from_slice(&SNAPSHOT_VERSION.to_le_bytes());
            s6.extend_from_slice(&0u64.to_le_bytes());
            s6.extend_from_slice(&1u32.to_le_bytes());
            s6.extend_from_slice(&pad.to_le_bytes());
            for i in 0..pad {
                s6.extend_from_slice(&i.to_le_bytes());
                s6.extend_from_slice(&0u64.to_le_bytes());
                s6.push(0);
            }
            s6.extend_from_slice(&7u64.to_le_bytes());
            s6.extend_from_slice(&(1u32 << 13).to_le_bytes());
            s6.extend_from_slice(&[0u8; 64]);
            let _ = e.snapshot_restore(&s6);
        }
    }

    #[test]
    fn snapshot_preserves_2d_depth_transparent_hidden_and_light_flags() {
        use crate::components::{
            LIGHT_FLAGS_MASK, LightBlendMode, LightFlags, LightType, RENDER_META_HIDDEN_BIT,
        };
        let mut e = Engine::new();
        let mut dp = [0u8; 16];
        dp[0..4].copy_from_slice(&3.5f32.to_le_bytes());
        let mut tr = [0u8; 16];
        tr[0] = 1;
        let mut vis = [0u8; 16];
        vis[0] = 0;
        let mut lf = [0u8; 16];
        lf[0] = LightType::Spot as u8;
        lf[1] = LightBlendMode::Mix as u8;
        lf[2..4].copy_from_slice(&0xBEEFu16.to_le_bytes());
        let mut lfg = [0u8; 16];
        lfg[0] = 0b1001; // casts_shadow=true, preserve receives_light
        e.process_commands(&[
            spawn(0, true),
            pos_cmd(0, 7.0, 8.0, 0.0),
            cmd(CommandType::SetDepth, 0, dp),
            cmd(CommandType::SetTransparent, 0, tr),
            cmd(CommandType::SetVisible, 0, vis),
            cmd(CommandType::SetLightFlags, 0, lf),
            cmd(CommandType::SetLightingFlags, 0, lfg),
            spawn_3d(1),
            pos_cmd(1, 20.0, 30.0, 40.0),
        ]);
        let h1 = e.state_hash();
        let snap = e.snapshot_create();

        let mut e2 = Engine::new();
        assert!(e2.snapshot_restore(&snap));
        assert_eq!(e2.state_hash(), h1);
        assert_eq!(e2.store.gpu_entity_count(), 2);

        let s0 = e2.store.slot_of(0).unwrap();
        assert!(e2.store.is_2d(s0));
        assert_eq!(e2.store.pos[s0], [7.0, 8.0, 3.5]);
        assert!(e2.store.has_depth(s0));
        assert!(e2.store.is_transparent(s0));
        assert!(e2.store.is_hidden(s0));
        assert_ne!(e2.store.gpu_render_meta()[s0 * 2 + 1] & RENDER_META_HIDDEN_BIT, 0);
        let flags = LightFlags(e2.store.light_flags_raw(s0) & LIGHT_FLAGS_MASK);
        assert_eq!(flags.light_mask(), 0xBEEF);
        assert!(flags.casts_shadow());
        assert!(!flags.receives_light());

        let s1 = e2.store.slot_of(1).unwrap();
        assert!(!e2.store.is_2d(s1));
        assert_eq!(e2.store.pos[s1], [20.0, 30.0, 40.0]);
    }

    #[cfg(feature = "physics-2d")]
    mod physics_snapshot_tests {
        use super::*;

        fn create_rigid_body_cmd(id: u32, body_type: u8) -> Command {
            let mut p = [0u8; 16];
            p[0] = body_type;
            cmd(CommandType::CreateRigidBody, id, p)
        }

        fn create_circle_collider_cmd(id: u32, radius: f32) -> Command {
            let mut p = [0u8; 16];
            p[0] = 0;
            p[1..5].copy_from_slice(&radius.to_le_bytes());
            cmd(CommandType::CreateCollider, id, p)
        }

        fn setup_falling_body_engine() -> Engine {
            let mut engine = Engine::new();
            engine.physics.gravity = rapier2d::math::Vector::new(0.0, -980.0);
            engine.physics.integration_parameters.length_unit = 100.0;
            engine.process_commands(&[
                spawn(0, true),
                create_rigid_body_cmd(0, 0),
                create_circle_collider_cmd(0, 10.0),
            ]);
            for _ in 0..5 {
                engine.update(FIXED_DT);
            }
            engine
        }

        #[test]
        fn snapshot_physics_body_and_orphan_cleanup() {
            let mut engine = setup_falling_body_engine();
            assert_eq!(engine.physics.body_count(), 1);
            let handle = engine.physics.body_handles[&0];
            let body = &engine.physics.rigid_body_set[handle];
            let snap_y = body.translation().y;
            let snap_vy = body.linvel().y;
            assert!(snap_vy < 0.0);

            let snap = engine.snapshot_create();
            for _ in 0..10 {
                engine.update(FIXED_DT);
            }
            assert!(engine.snapshot_restore(&snap));
            assert_eq!(engine.physics.body_count(), 1);
            let s = engine.store.slot_of(0).unwrap();
            assert!(engine.store.is_physics_controlled(s));
            assert!(engine.physics.collider_handles.contains_key(&0));
            let h2 = engine.physics.body_handles[&0];
            let b2 = &engine.physics.rigid_body_set[h2];
            assert_eq!(b2.translation().y, snap_y);
            assert_eq!(b2.linvel().y, snap_vy);
            engine.update(FIXED_DT);
            assert!(engine.physics.rigid_body_set[h2].translation().y < snap_y);

            // Empty restore clears orphan bodies & colliders
            let mut empty = Engine::new();
            let empty_snap = empty.snapshot_create();
            assert!(engine.snapshot_restore(&empty_snap));
            assert_eq!(engine.physics.body_count(), 0);
            assert_eq!(engine.physics.collider_set.len(), 0);
            let _ = &mut empty;
        }

        #[test]
        fn snapshot_physics_collider_joint_and_cc_roundtrip() {
            use crate::physics::types::{JOINT_KIND_REVOLUTE, PendingJoint, PendingJointType};

            let mut engine = Engine::new();
            engine.process_commands(&[
                spawn(0, true),
                create_rigid_body_cmd(0, 0),
                create_circle_collider_cmd(0, 25.0),
                spawn(1, true),
                create_rigid_body_cmd(1, 0),
                create_circle_collider_cmd(1, 10.0),
            ]);
            engine.physics.pending_joints.push(PendingJoint {
                joint_id: 7,
                entity_a_ext: 0,
                entity_b_ext: 1,
                joint_type: PendingJointType::Revolute {
                    anchor_ax: 3.0,
                    anchor_ay: 4.0,
                },
            });
            engine.update(FIXED_DT);

            let snap = engine.snapshot_create();
            assert!(engine.snapshot_restore(&snap));

            let col_h = engine.physics.collider_handles[&0];
            assert_eq!(engine.physics.collider_to_entity.get(&col_h), Some(&0));
            let j = &engine.physics.joint_map[&7];
            assert_eq!(j.kind, JOINT_KIND_REVOLUTE);
            let rj = engine.physics.impulse_joint_set.get(j.handle).unwrap();
            assert_eq!(rj.data.local_frame1.translation.x, 3.0);
        }

        fn restore_and_run_hash(snapshot: &[u8], ticks: u32) -> u64 {
            let mut e = Engine::new();
            assert!(e.snapshot_restore(snapshot));
            for _ in 0..ticks {
                e.update(FIXED_DT);
            }
            e.state_hash()
        }

        #[test]
        fn restore_replay_hash_deterministic_bodies_joints_and_cc() {
            use crate::physics::types::{PendingJoint, PendingJointType};

            let engine = setup_falling_body_engine();
            let snap = engine.snapshot_create();
            assert_eq!(restore_and_run_hash(&snap, 30), restore_and_run_hash(&snap, 30));
            assert_ne!(restore_and_run_hash(&snap, 30), restore_and_run_hash(&snap, 31));

            // Joints
            let mut j_eng = Engine::new();
            j_eng.physics.gravity = rapier2d::math::Vector::new(0.0, -980.0);
            j_eng.physics.integration_parameters.length_unit = 100.0;
            j_eng.process_commands(&[
                spawn(0, true),
                create_rigid_body_cmd(0, 1),
                create_circle_collider_cmd(0, 5.0),
                spawn(1, true),
                create_rigid_body_cmd(1, 0),
                create_circle_collider_cmd(1, 5.0),
            ]);
            j_eng.physics.pending_joints.push(PendingJoint {
                joint_id: 1,
                entity_a_ext: 0,
                entity_b_ext: 1,
                joint_type: PendingJointType::Revolute {
                    anchor_ax: 0.0,
                    anchor_ay: 30.0,
                },
            });
            for _ in 0..5 {
                j_eng.update(FIXED_DT);
            }
            let j_snap = j_eng.snapshot_create();
            assert_eq!(restore_and_run_hash(&j_snap, 60), restore_and_run_hash(&j_snap, 60));

            // Character controller
            let mut cc_eng = Engine::new();
            cc_eng.physics.gravity = rapier2d::math::Vector::new(0.0, -980.0);
            cc_eng.physics.integration_parameters.length_unit = 100.0;
            cc_eng.process_commands(&[
                spawn(0, true),
                create_rigid_body_cmd(0, 1),
                create_circle_collider_cmd(0, 50.0),
                spawn(1, true),
                create_rigid_body_cmd(1, 2),
                create_circle_collider_cmd(1, 10.0),
                cmd(CommandType::CreateCharacterController, 1, [0; 16]),
            ]);
            cc_eng.update(FIXED_DT);
            let cc_snap = cc_eng.snapshot_create();
            let run_cc = |snapshot: &[u8]| -> u64 {
                let mut e = Engine::new();
                assert!(e.snapshot_restore(snapshot));
                for i in 0..30u32 {
                    let mut p = [0u8; 16];
                    let dx = if i % 2 == 0 { 5.0f32 } else { -3.0f32 };
                    p[0..4].copy_from_slice(&dx.to_le_bytes());
                    p[4..8].copy_from_slice(&(-2.0f32).to_le_bytes());
                    e.process_commands(&[cmd(CommandType::MoveCharacter, 1, p)]);
                    e.update(FIXED_DT);
                }
                e.state_hash()
            };
            assert_eq!(run_cc(&cc_snap), run_cc(&cc_snap));
        }

        #[test]
        fn c23_snapshot_v5_preserves_pivot_skew_alpha_and_local_hidden() {
            assert_eq!(SNAPSHOT_VERSION, 5);
            let mut e = Engine::new();
            let mut anchor_p = [0u8; 16];
            anchor_p[0..4].copy_from_slice(&0.5f32.to_le_bytes());
            anchor_p[4..8].copy_from_slice(&(-0.25f32).to_le_bytes());
            let mut skew_p = [0u8; 16];
            skew_p[0..4].copy_from_slice(&0.15f32.to_le_bytes());
            skew_p[4..8].copy_from_slice(&0.2f32.to_le_bytes());
            let mut alpha_p = [0u8; 16];
            alpha_p[0..4].copy_from_slice(&0.4f32.to_le_bytes());
            let mut par_p = [0u8; 16];
            par_p[0..4].copy_from_slice(&1u32.to_le_bytes());
            let mut vis_off = [0u8; 16];
            vis_off[0] = 0;

            e.process_commands(&[
                spawn(1, true),
                spawn(2, true),
                cmd(CommandType::SetParent, 2, par_p),
                cmd(CommandType::SetAnchor, 2, anchor_p),
                cmd(CommandType::SetSkew, 2, skew_p),
                cmd(CommandType::SetAlpha, 1, alpha_p),
                cmd(CommandType::SetAlpha, 2, alpha_p),
                cmd(CommandType::SetVisible, 1, vis_off),
            ]);
            e.update(FIXED_DT);
            let h_before = e.state_hash();
            let bytes = e.snapshot_create();

            let mut e2 = Engine::new();
            assert!(e2.snapshot_restore(&bytes));
            assert_eq!(e2.state_hash(), h_before);
            let s2 = e2.store.slot_of(2).unwrap();
            assert!((e2.store.pivot[s2][0] - 0.5).abs() < 1e-6);
            assert!((e2.store.skew[s2][1] - 0.2).abs() < 1e-6);
            assert!((e2.store.local_alpha[s2] - 0.4).abs() < 1e-6);
            assert!((e2.store.effective_alpha(s2) - 0.16).abs() < 1e-5);
            assert!(e2.store.is_hidden(s2));
            assert!(!e2.store.is_local_hidden(s2));
        }
    }
}
