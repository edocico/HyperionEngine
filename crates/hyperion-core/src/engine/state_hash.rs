//! Canonical 64-bit FNV-1a state hash for determinism verification.

use crate::engine::Engine;
use crate::store::NO_LINK;

struct Fnv(u64);

impl Fnv {
    #[inline]
    fn byte(&mut self, b: u8) {
        self.0 ^= u64::from(b);
        self.0 = self.0.wrapping_mul(0x0000_0100_0000_01b3);
    }
    #[inline]
    fn u32(&mut self, v: u32) {
        for b in v.to_le_bytes() {
            self.byte(b);
        }
    }
    #[inline]
    fn u64(&mut self, v: u64) {
        for b in v.to_le_bytes() {
            self.byte(b);
        }
    }
    #[inline]
    fn f32(&mut self, v: f32) {
        self.u32(v.to_bits());
    }
}

impl Engine {
    /// Canonical 64-bit FNV-1a hash of the simulation state, ordered strictly
    /// by external ID / joint ID so storage layout cannot leak into determinism.
    pub fn state_hash(&self) -> u64 {
        let mut h = Fnv(0xcbf2_9ce4_8422_2325);
        h.u64(self.tick_count);
        for v in self.ambient_light {
            h.f32(v);
        }
        h.byte(self.lighting_backend);
        h.f32(self.fixed_dt);
        h.u32(self.max_sub_steps);
        h.f32(self.time_scale);
        h.byte(u8::from(self.interpolation_enabled));

        let mut kids = Vec::new();
        for (ext_id, slot_u32) in self.store.entity_map.sorted_mapped() {
            let s = slot_u32 as usize;
            h.u32(ext_id);
            if self.store.is_2d(s) {
                h.byte(1);
                h.f32(self.store.pos[s][0]);
                h.f32(self.store.pos[s][1]);
                h.f32(self.store.rot[s][0]);
                h.f32(self.store.scale[s][0]);
                h.f32(self.store.scale[s][1]);
            } else {
                h.byte(0);
                for v in self.store.pos[s] {
                    h.f32(v);
                }
                for v in self.store.rot[s] {
                    h.f32(v);
                }
                for v in self.store.scale[s] {
                    h.f32(v);
                }
            }
            for v in self.store.velocity[s] {
                h.f32(v);
            }
            if self.store.has_depth(s) {
                h.f32(self.store.pos[s][2]);
            }
            h.u32(self.store.gpu_render_meta()[s * 2]);
            h.u32(self.store.gpu_render_meta()[s * 2 + 1]);
            h.u32(self.store.gpu_tex_indices()[s]);
            for i in 0..8 {
                h.f32(self.store.gpu_prim_params()[s * 8 + i]);
            }
            for v in self.store.pivot[s] {
                h.f32(v);
            }
            for v in self.store.skew[s] {
                h.f32(v);
            }
            h.f32(self.store.local_alpha[s]);
            h.byte(u8::from(self.store.is_local_hidden(s)));
            h.byte(u8::from(self.store.is_hidden(s)));
            h.byte(u8::from(self.store.is_active(s)));
            h.u32(self.store.parent_ext[s]);

            kids.clear();
            if self.store.first_child_ext[s] != NO_LINK {
                self.store.collect_children_ext(s, &mut kids);
                kids.sort_unstable();
            }
            h.u32(kids.len() as u32);
            for &k in &kids {
                h.u32(k);
            }
        }

        #[cfg(feature = "physics-2d")]
        {
            h.f32(self.physics.gravity.x);
            h.f32(self.physics.gravity.y);
            h.f32(self.physics.integration_parameters.length_unit);

            for (&ext_id, &handle) in &self.physics.body_handles {
                let body = &self.physics.rigid_body_set[handle];
                h.u32(ext_id);
                let t = body.translation();
                h.f32(t.x);
                h.f32(t.y);
                h.f32(body.rotation().angle());
                let lv = body.linvel();
                h.f32(lv.x);
                h.f32(lv.y);
                h.f32(body.angvel());
                h.byte(u8::from(body.is_sleeping()));
            }

            let mut joint_ids: Vec<u32> = self.physics.joint_map.keys().copied().collect();
            joint_ids.sort_unstable();
            for joint_id in joint_ids {
                let entry = &self.physics.joint_map[&joint_id];
                h.u32(joint_id);
                h.byte(entry.kind);
                h.u32(entry.entity_a);
                h.u32(entry.entity_b);
            }

            let mut cc_ids: Vec<u32> = self.physics.character_map.keys().copied().collect();
            cc_ids.sort_unstable();
            for ext_id in cc_ids {
                let entry = &self.physics.character_map[&ext_id];
                h.u32(ext_id);
                h.f32(entry.controller.up.x);
                h.f32(entry.controller.up.y);
                h.byte(u8::from(entry.state.grounded));
                h.byte(u8::from(entry.state.is_sliding_down_slope));
                h.byte(u8::from(entry.up_explicit));
            }
        }

        h.0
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

    fn spawn(id: u32) -> Command {
        let mut p = [0u8; 16];
        p[0] = 1;
        cmd(CommandType::SpawnEntity, id, p)
    }

    #[test]
    fn state_hash_independent_of_spawn_order_and_sees_changes() {
        let mut a = Engine::new();
        a.process_commands(&[spawn(1), spawn(2)]);
        a.update(FIXED_DT);

        let mut b = Engine::new();
        b.process_commands(&[spawn(2), spawn(1)]);
        b.update(FIXED_DT);

        assert_eq!(a.state_hash(), b.state_hash());

        let h0 = a.state_hash();
        let mut vis = [0u8; 16];
        vis[0] = 0;
        a.process_commands(&[cmd(CommandType::SetVisible, 1, vis)]);
        assert_ne!(a.state_hash(), h0);
    }

    #[test]
    fn state_hash_run_to_run_negative_zero_and_light_flags() {
        let mut a = Engine::new();
        let mut p_zero = [0u8; 16];
        p_zero[0..4].copy_from_slice(&0.0f32.to_le_bytes());
        a.process_commands(&[spawn(0), cmd(CommandType::SetPosition, 0, p_zero)]);

        let mut b = Engine::new();
        let mut p_neg_zero = [0u8; 16];
        p_neg_zero[0..4].copy_from_slice(&(-0.0f32).to_le_bytes());
        b.process_commands(&[spawn(0), cmd(CommandType::SetPosition, 0, p_neg_zero)]);
        assert_ne!(a.state_hash(), b.state_hash(), "-0.0 != 0.0 bit pattern");

        let before = a.state_hash();
        let mut lf = [0u8; 16];
        lf[0] = 0;
        lf[2..4].copy_from_slice(&0x0001u16.to_le_bytes());
        a.process_commands(&[cmd(CommandType::SetLightFlags, 0, lf)]);
        let after = a.state_hash();
        assert_ne!(before, after);

        lf[2..4].copy_from_slice(&0x0002u16.to_le_bytes());
        a.process_commands(&[cmd(CommandType::SetLightFlags, 0, lf)]);
        assert_ne!(after, a.state_hash());
    }

    #[test]
    fn c22_state_hash_covers_render_lighting_and_timing() {
        let mut e = Engine::new();
        e.process_commands(&[spawn(1)]);
        let h_base = e.state_hash();

        let mut p = [0u8; 16];
        p[0] = 3; // Bezier primitive
        e.process_commands(&[cmd(CommandType::SetRenderPrimitive, 1, p)]);
        let h_prim = e.state_hash();
        assert_ne!(h_prim, h_base);

        p = [0u8; 16];
        p[0..4].copy_from_slice(&2u32.to_le_bytes());
        e.process_commands(&[cmd(CommandType::SetMeshHandle, 1, p)]);
        let h_mesh = e.state_hash();
        assert_ne!(h_mesh, h_prim);

        p = [0u8; 16];
        p[0..4].copy_from_slice(&5u32.to_le_bytes());
        e.process_commands(&[cmd(CommandType::SetTextureLayer, 1, p)]);
        let h_tex = e.state_hash();
        assert_ne!(h_tex, h_mesh);

        p = [0u8; 16];
        p[0..4].copy_from_slice(&42.0f32.to_le_bytes());
        e.process_commands(&[cmd(CommandType::SetPrimParams0, 1, p)]);
        let h_pp = e.state_hash();
        assert_ne!(h_pp, h_tex);

        let mut amb = [0u8; 16];
        amb[0..4].copy_from_slice(&0.25f32.to_le_bytes());
        amb[12..16].copy_from_slice(&1.0f32.to_le_bytes());
        e.process_commands(&[cmd(CommandType::SetAmbientLight, 0, amb)]);
        let h_amb = e.state_hash();
        assert_ne!(h_amb, h_pp);

        e.set_time_scale(0.5);
        let h_ts = e.state_hash();
        assert_ne!(h_ts, h_amb);

        e.set_fixed_timestep(1.0 / 120.0);
        let h_fdt = e.state_hash();
        assert_ne!(h_fdt, h_ts);
    }
}
