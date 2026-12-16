//! Dev-tools inspection helpers (entity list, debug bounds circles, TLV 1..=22).

use crate::engine::Engine;
use crate::systems::count_active;

impl Engine {
    /// Returns the number of active entities in `HyperionStore`.
    pub fn debug_entity_count(&self) -> u32 {
        count_active(&self.store)
    }

    /// Writes external IDs of mapped entities into `out`.
    pub fn debug_list_entities(&self, out: &mut [u32], active_only: bool) -> u32 {
        let mut written = 0usize;
        for (ext_id, slot_u32) in self.store.entity_map.sorted_mapped() {
            if written >= out.len() {
                break;
            }
            if active_only && !self.store.is_active(slot_u32 as usize) {
                continue;
            }
            out[written] = ext_id;
            written += 1;
        }
        written as u32
    }

    /// Generates 16-segment bounding-sphere debug circles directly from GPU SoA buffers.
    pub fn debug_generate_lines(
        &self,
        vert_out: &mut [f32],
        color_out: &mut [f32],
        max_verts: u32,
    ) -> u32 {
        const SEGMENTS: usize = 16;
        const VERTS_PER_ENTITY: usize = SEGMENTS * 2;

        let max_v = (max_verts as usize)
            .min(vert_out.len() / 3)
            .min(color_out.len() / 4);
        let mut vert_cursor = 0usize;
        let tau = std::f32::consts::TAU;

        let n = self.store.len();
        let transforms = self.store.gpu_transforms();
        let bounds = self.store.gpu_bounds();

        for s in 0..n {
            if vert_cursor + VERTS_PER_ENTITY > max_v {
                break;
            }
            let cx = transforms[s * 16 + 12];
            let cy = transforms[s * 16 + 13];
            let cz = transforms[s * 16 + 14];
            let r = bounds[s * 4 + 3];
            let color: [f32; 4] = if self.store.is_active(s) {
                [0.2, 1.0, 0.4, 0.85]
            } else {
                [1.0, 0.8, 0.2, 0.85]
            };

            for seg in 0..SEGMENTS {
                let a0 = (seg as f32 / SEGMENTS as f32) * tau;
                let a1 = ((seg + 1) as f32 / SEGMENTS as f32) * tau;
                let v0 = vert_cursor;
                let v1 = vert_cursor + 1;

                vert_out[v0 * 3] = cx + r * a0.cos();
                vert_out[v0 * 3 + 1] = cy + r * a0.sin();
                vert_out[v0 * 3 + 2] = cz;

                vert_out[v1 * 3] = cx + r * a1.cos();
                vert_out[v1 * 3 + 1] = cy + r * a1.sin();
                vert_out[v1 * 3 + 2] = cz;

                color_out[v0 * 4..v0 * 4 + 4].copy_from_slice(&color);
                color_out[v1 * 4..v1 * 4 + 4].copy_from_slice(&color);

                vert_cursor += 2;
            }
        }
        vert_cursor as u32
    }

    /// Serializes components of entity `external_id` as TLV entries (`1..=22`).
    /// Wire entry: `[type: u8][length: u16 LE][data: length bytes]`
    ///
    /// Type IDs:
    ///   1=Position, 2=Velocity, 3=Rotation, 4=Scale, 5=ModelMatrix,
    ///   6=BoundingRadius, 7=TextureLayerIndex, 8=MeshHandle, 9=RenderPrimitive,
    ///   10=Parent, 11=Active, 12=ExternalId, 13=PrimitiveParams, (14=LocalMatrix omitted),
    ///   15=Children, 16=Transform2D, 17=Depth, 18=Transparent, 19=OverflowChildren,
    ///   20=LightFlags, 21=Hidden, 22=BoundsOverride.
    pub fn debug_get_components(&self, external_id: u32, out: &mut [u8]) -> u32 {
        let Some(s) = self.store.slot_of(external_id) else {
            return 0;
        };
        let mut cursor = 0usize;

        let write_tlv = |typ: u8, data: &[u8], buf: &mut [u8], pos: &mut usize| -> bool {
            let Ok(len) = u16::try_from(data.len()) else {
                return false;
            };
            let needed = 3 + data.len();
            if *pos + needed > buf.len() {
                return false;
            }
            buf[*pos] = typ;
            buf[*pos + 1] = len as u8;
            buf[*pos + 2] = (len >> 8) as u8;
            buf[*pos + 3..*pos + 3 + data.len()].copy_from_slice(data);
            *pos += needed;
            true
        };

        if !self.store.is_2d(s)
            && !write_tlv(1, bytemuck::cast_slice(&self.store.pos[s]), out, &mut cursor)
        {
            return cursor as u32;
        }
        if !write_tlv(2, bytemuck::cast_slice(&self.store.velocity[s]), out, &mut cursor) {
            return cursor as u32;
        }
        if !self.store.is_2d(s) {
            if !write_tlv(3, bytemuck::cast_slice(&self.store.rot[s]), out, &mut cursor) {
                return cursor as u32;
            }
            if !write_tlv(4, bytemuck::cast_slice(&self.store.scale[s]), out, &mut cursor) {
                return cursor as u32;
            }
        }
        if !write_tlv(5, bytemuck::cast_slice(self.store.model_matrix(s)), out, &mut cursor) {
            return cursor as u32;
        }
        if !write_tlv(6, &self.store.bounding_radius(s).to_le_bytes(), out, &mut cursor) {
            return cursor as u32;
        }
        if !write_tlv(7, &self.store.tex_index(s).to_le_bytes(), out, &mut cursor) {
            return cursor as u32;
        }
        if !write_tlv(8, &self.store.mesh_handle(s).to_le_bytes(), out, &mut cursor) {
            return cursor as u32;
        }
        if !write_tlv(9, &[self.store.render_primitive(s)], out, &mut cursor) {
            return cursor as u32;
        }
        if !write_tlv(10, &self.store.parent_ext[s].to_le_bytes(), out, &mut cursor) {
            return cursor as u32;
        }
        if self.store.is_active(s) && !write_tlv(11, &[], out, &mut cursor) {
            return cursor as u32;
        }
        if !write_tlv(12, &external_id.to_le_bytes(), out, &mut cursor) {
            return cursor as u32;
        }
        if !write_tlv(13, bytemuck::cast_slice(self.store.prim_params(s)), out, &mut cursor) {
            return cursor as u32;
        }

        // Children: stack-allocated for first 32 children (zero heap allocation),
        // OverflowChildren (19) only if > 32.
        let mut kids = Vec::new();
        self.store.collect_children_ext(s, &mut kids);
        if !kids.is_empty() {
            kids.sort_unstable();
            let inline = kids.len().min(32);
            let mut stack_buf = [0u8; 1 + 32 * 4];
            stack_buf[0] = inline as u8;
            for (i, &kid) in kids[..inline].iter().enumerate() {
                stack_buf[1 + i * 4..1 + i * 4 + 4].copy_from_slice(&kid.to_le_bytes());
            }
            if !write_tlv(15, &stack_buf[..1 + inline * 4], out, &mut cursor) {
                return cursor as u32;
            }
            if kids.len() > 32 {
                let overflow = &kids[32..];
                let capped = overflow.len().min((u16::MAX as usize - 4) / 4);
                let mut ov_buf = Vec::with_capacity(4 + capped * 4);
                ov_buf.extend_from_slice(&(capped as u32).to_le_bytes());
                for &kid in &overflow[..capped] {
                    ov_buf.extend_from_slice(&kid.to_le_bytes());
                }
                if !write_tlv(19, &ov_buf, out, &mut cursor) {
                    return cursor as u32;
                }
            }
        }

        if self.store.is_2d(s) {
            let t2d = [
                self.store.pos[s][0],
                self.store.pos[s][1],
                self.store.rot[s][0],
                self.store.scale[s][0],
                self.store.scale[s][1],
            ];
            if !write_tlv(16, bytemuck::cast_slice(&t2d), out, &mut cursor) {
                return cursor as u32;
            }
        }
        if self.store.has_depth(s)
            && !write_tlv(17, &self.store.pos[s][2].to_le_bytes(), out, &mut cursor)
        {
            return cursor as u32;
        }
        if self.store.is_transparent(s) && !write_tlv(18, &[1u8], out, &mut cursor) {
            return cursor as u32;
        }
        if self.store.has_light_flags(s)
            && !write_tlv(20, &self.store.light_flags_raw(s).to_le_bytes(), out, &mut cursor)
        {
            return cursor as u32;
        }
        if self.store.is_hidden(s) && !write_tlv(21, &[1u8], out, &mut cursor) {
            return cursor as u32;
        }
        if self.store.is_bounds_override(s) && !write_tlv(22, &[], out, &mut cursor) {
            return cursor as u32;
        }

        cursor as u32
    }
}

#[cfg(test)]
mod tests {
    use crate::engine::{Engine, FIXED_DT};
    use crate::ring_buffer::{Command, CommandType};

    fn cmd(cmd_type: CommandType, entity_id: u32, payload: [u8; 16]) -> Command {
        Command {
            cmd_type,
            entity_id,
            payload,
        }
    }

    fn spawn2d(id: u32) -> Command {
        let mut p = [0u8; 16];
        p[0] = 1;
        cmd(CommandType::SpawnEntity, id, p)
    }

    #[test]
    fn debug_get_components_emits_tlv_16_through_22() {
        let mut e = Engine::new();
        let mut d = [0u8; 16];
        d[0..4].copy_from_slice(&3.5f32.to_le_bytes());
        let mut tr = [0u8; 16];
        tr[0] = 1;
        let mut vis = [0u8; 16];
        vis[0] = 0;
        let mut rad = [0u8; 16];
        rad[0..4].copy_from_slice(&12.0f32.to_le_bytes());
        let mut lf = [0u8; 16];
        lf[0] = 1;
        lf[2..4].copy_from_slice(&0x0003u16.to_le_bytes());

        let mut cmds = vec![
            spawn2d(0),
            cmd(CommandType::SetDepth, 0, d),
            cmd(CommandType::SetTransparent, 0, tr),
            cmd(CommandType::SetVisible, 0, vis),
            cmd(CommandType::SetBoundingRadius, 0, rad),
            cmd(CommandType::SetLightFlags, 0, lf),
        ];
        for id in 1..=35u32 {
            cmds.push(spawn2d(id));
            let mut pp = [0u8; 16];
            pp[0..4].copy_from_slice(&0u32.to_le_bytes());
            cmds.push(cmd(CommandType::SetParent, id, pp));
        }
        e.process_commands(&cmds);
        e.update(FIXED_DT);

        let mut out = vec![0u8; 4096];
        let written = e.debug_get_components(0, &mut out) as usize;
        assert!(written > 0);
        let mut cursor = 0usize;
        let mut types = Vec::new();
        while cursor + 3 <= written {
            let t = out[cursor];
            let l = u16::from_le_bytes([out[cursor + 1], out[cursor + 2]]) as usize;
            types.push(t);
            cursor += 3 + l;
        }
        assert_eq!(cursor, written);
        for expected in [15u8, 16, 17, 18, 19, 20, 21, 22] {
            assert!(types.contains(&expected), "missing TLV type {expected}: {types:?}");
        }
    }
}
