//! Main engine coordinator tying `HyperionStore`, command dispatch,
//! fixed-timestep physics, systems, and snapshot/hash/debug submodules together.

use crate::ring_buffer::{Command, CommandType};
use crate::store::HyperionStore;
use crate::systems::{transform_and_propagate_with_alpha, update_bounding_radii, velocity_system};

#[cfg(all(not(feature = "physics-2d"), not(feature = "physics-lite")))]
use crate::command_processor::process_commands;

#[cfg(feature = "dev-tools")]
pub mod debug;
pub mod snapshot;
pub mod state_hash;

pub use snapshot::SNAPSHOT_VERSION;

/// Fixed timestep: 60 ticks per second.
pub use crate::protocol_gen::FIXED_DT;

/// Core engine state.
pub struct Engine {
    pub store: HyperionStore,
    #[cfg(feature = "physics-2d")]
    pub physics: crate::physics::HyperionPhysicsWorld,
    #[cfg(feature = "physics-2d")]
    pub(crate) physics_base: crate::physics::PhysicsConfig,
    #[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
    pub physics: crate::physics_lite::PhysicsLiteWorld,
    #[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
    pub(crate) physics_base: crate::physics_lite::LiteConfig,
    #[cfg(feature = "physics-debug")]
    pub debug_render_enabled: bool,
    #[cfg(feature = "physics-debug")]
    pub debug_lines: Vec<f32>,
    pub(crate) accumulator: f32,
    pub(crate) fixed_dt: f32,
    pub(crate) max_sub_steps: u32,
    pub(crate) time_scale: f32,
    pub(crate) interpolation_enabled: bool,
    pub(crate) last_render_alpha: f32,
    pub(crate) tick_count: u64,
    pub(crate) dropped_command_bytes: u32,
    pub(crate) batch_staging: Vec<Command>,
    pub(crate) batch_extra_staging: Vec<Vec<u8>>,
    pub(crate) cmd_dispatch_buf: Vec<Command>,
    pub(crate) cmd_extra_buf: Vec<Vec<u8>>,
    pub(crate) frame_staging: Vec<(Option<Command>, u8, Vec<u8>)>,
    pub(crate) listener_pos: [f32; 3],
    pub(crate) listener_prev_pos: [f32; 3],
    pub(crate) listener_vel: [f32; 3],
    pub(crate) listener_updated_this_frame: bool,
    pub(crate) last_update_dt: f32,
    pub(crate) ambient_light: [f32; 4],
    pub(crate) lighting_backend: u8,
    pub(crate) ids_generation: u32,
    pub(crate) lighting_generation: u32,
}

impl Default for Engine {
    fn default() -> Self {
        Self::new()
    }
}

impl Engine {
    pub fn new() -> Self {
        Self {
            store: HyperionStore::new(),
            #[cfg(feature = "physics-2d")]
            physics: crate::physics::HyperionPhysicsWorld::new(),
            #[cfg(feature = "physics-2d")]
            physics_base: crate::physics::PhysicsConfig::default(),
            #[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
            physics: crate::physics_lite::PhysicsLiteWorld::new(),
            #[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
            physics_base: crate::physics_lite::LiteConfig::default(),
            #[cfg(feature = "physics-debug")]
            debug_render_enabled: false,
            #[cfg(feature = "physics-debug")]
            debug_lines: Vec::new(),
            accumulator: 0.0,
            fixed_dt: FIXED_DT,
            max_sub_steps: 10,
            time_scale: 1.0,
            interpolation_enabled: false,
            last_render_alpha: 1.0,
            tick_count: 0,
            dropped_command_bytes: 0,
            batch_staging: Vec::new(),
            batch_extra_staging: Vec::new(),
            cmd_dispatch_buf: Vec::new(),
            cmd_extra_buf: Vec::new(),
            frame_staging: Vec::new(),
            listener_pos: [0.0; 3],
            listener_prev_pos: [0.0; 3],
            listener_vel: [0.0; 3],
            listener_updated_this_frame: false,
            last_update_dt: FIXED_DT,
            ambient_light: [0.0, 0.0, 0.0, 1.0],
            lighting_backend: 0,
            ids_generation: 0,
            lighting_generation: 0,
        }
    }

    /// Parse and execute v2 wire bytes using reusable buffers (zero heap allocs
    /// in steady state), honoring `CMD_FLAG_BATCH_CONT` across push/tick splits.
    pub fn process_command_bytes(&mut self, bytes: &[u8]) {
        use crate::protocol_gen::CMD_FLAG_BATCH_CONT;

        let mut frames = std::mem::take(&mut self.frame_staging);
        frames.clear();
        let (_consumed, dropped, rejected) =
            crate::ring_buffer::for_each_v2_record_with_extra(bytes, |opt, flags, extra| {
                let extra_vec = if extra.is_empty() {
                    Vec::new()
                } else {
                    extra.to_vec()
                };
                frames.push((opt, flags, extra_vec));
            });
        if dropped > 0 {
            self.note_dropped_command_bytes(dropped);
        }
        for _ in 0..rejected {
            self.store.entity_map.note_rejected_id();
        }

        let mut immediate = std::mem::take(&mut self.cmd_dispatch_buf);
        immediate.clear();
        let mut imm_extra = std::mem::take(&mut self.cmd_extra_buf);
        imm_extra.clear();
        for (opt_cmd, flags, extra) in frames.drain(..) {
            let cont = (flags & CMD_FLAG_BATCH_CONT) != 0;
            if cont || !self.batch_staging.is_empty() {
                if !immediate.is_empty() {
                    self.process_commands_with_extra(&immediate, &imm_extra);
                    immediate.clear();
                    imm_extra.clear();
                }
                if let Some(cmd) = opt_cmd {
                    self.batch_staging.push(cmd);
                    self.batch_extra_staging.push(extra);
                }
                if !cont && !self.batch_staging.is_empty() {
                    let mut batch = std::mem::take(&mut self.batch_staging);
                    let mut bextra = std::mem::take(&mut self.batch_extra_staging);
                    self.process_commands_with_extra(&batch, &bextra);
                    batch.clear();
                    bextra.clear();
                    self.batch_staging = batch;
                    self.batch_extra_staging = bextra;
                }
            } else if let Some(cmd) = opt_cmd {
                immediate.push(cmd);
                imm_extra.push(extra);
            }
        }
        if !immediate.is_empty() {
            self.process_commands_with_extra(&immediate, &imm_extra);
            immediate.clear();
            imm_extra.clear();
        }
        self.cmd_dispatch_buf = immediate;
        self.cmd_extra_buf = imm_extra;
        self.frame_staging = frames;
    }

    /// Apply a batch of commands before `update()`.
    pub fn process_commands(&mut self, commands: &[Command]) {
        self.process_commands_with_extra(commands, &[]);
    }

    /// Apply a batch of commands with optional variable trailing payloads (C6.2).
    pub fn process_commands_with_extra(&mut self, commands: &[Command], extras: &[Vec<u8>]) {
        for cmd in commands {
            match cmd.cmd_type {
                #[cfg(feature = "physics-debug")]
                CommandType::SetPhysicsDebugRender => {
                    self.debug_render_enabled = cmd.payload[0] != 0;
                    if !self.debug_render_enabled {
                        self.debug_lines.clear();
                    }
                }
                CommandType::SetListenerPosition => {
                    let x = f32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
                    let y = f32::from_le_bytes(cmd.payload[4..8].try_into().unwrap());
                    let z = f32::from_le_bytes(cmd.payload[8..12].try_into().unwrap());
                    if !(x.is_finite() && y.is_finite() && z.is_finite()) {
                        self.store.entity_map.note_rejected_id();
                        continue;
                    }
                    let new_pos = [x, y, z];
                    let dt = self.last_update_dt.max(1e-4);
                    for ((vel, &np), &prev) in self
                        .listener_vel
                        .iter_mut()
                        .zip(new_pos.iter())
                        .zip(self.listener_prev_pos.iter())
                    {
                        *vel = (np - prev) / dt;
                    }
                    self.listener_pos = new_pos;
                    self.listener_prev_pos = new_pos;
                    self.listener_updated_this_frame = true;
                }
                CommandType::SetAmbientLight => {
                    let mut v = [0.0f32; 4];
                    for (i, slot) in v.iter_mut().enumerate() {
                        *slot = f32::from_le_bytes(cmd.payload[i * 4..i * 4 + 4].try_into().unwrap());
                    }
                    if v.iter().all(|c| c.is_finite()) {
                        self.ambient_light = v;
                    } else {
                        self.store.entity_map.note_rejected_id();
                    }
                }
                CommandType::SetLightingBackend => {
                    self.lighting_backend = if cmd.payload[0] <= 2 {
                        cmd.payload[0]
                    } else {
                        self.store.entity_map.note_rejected_id();
                        0
                    };
                }
                #[cfg(feature = "physics-2d")]
                CommandType::SetGravity => {
                    let gx = f32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
                    let gy = f32::from_le_bytes(cmd.payload[4..8].try_into().unwrap());
                    if !(gx.is_finite() && gy.is_finite()) {
                        self.store.entity_map.note_rejected_id();
                        continue;
                    }
                    let changed = self.physics.gravity.x.to_bits() != gx.to_bits()
                        || self.physics.gravity.y.to_bits() != gy.to_bits();
                    if changed {
                        self.physics.gravity = rapier2d::math::Vector::new(gx, gy);
                        let dynamic_handles: Vec<_> = self
                            .physics
                            .rigid_body_set
                            .iter()
                            .filter_map(|(h, b)| b.is_dynamic().then_some(h))
                            .collect();
                        for handle in dynamic_handles {
                            self.physics.island_manager.wake_up(
                                &mut self.physics.rigid_body_set,
                                handle,
                                true,
                            );
                        }
                        let new_up = self.physics.default_character_up();
                        for entry in self.physics.character_map.values_mut() {
                            if !entry.up_explicit {
                                entry.controller.up = new_up;
                            }
                        }
                    }
                }
                _ => {}
            }
        }

        #[cfg(feature = "physics-2d")]
        {
            crate::physics_commands::process_commands_with_physics_extra(
                commands,
                extras,
                &mut self.store,
                &mut self.physics,
            );
        }
        #[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
        {
            crate::physics_lite::process_commands_with_lite(
                commands,
                extras,
                &mut self.store,
                &mut self.physics,
            );
        }
        #[cfg(all(not(feature = "physics-2d"), not(feature = "physics-lite")))]
        {
            let _ = extras;
            process_commands(commands, &mut self.store);
        }
    }

    /// Advance the engine by `dt` seconds.
    pub fn update(&mut self, dt: f32) {
        #[cfg(feature = "physics-2d")]
        {
            self.physics.frame_collision_events.clear();
            self.physics.frame_contact_force_events.clear();
            self.physics.frame_detailed_contacts.clear();
            self.physics.frame_broken_joints.clear();
            self.physics.frame_character_details.clear();
        }
        #[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
        {
            self.physics.clear_frame_events();
        }

        if !self.listener_updated_this_frame {
            self.listener_vel = [0.0; 3];
        }

        let scaled_dt = if dt.is_finite() && dt > 0.0 && self.time_scale > 0.0 {
            dt * self.time_scale
        } else {
            0.0
        };

        let mut ran_ticks = false;
        let alpha: f32;

        if self.fixed_dt == 0.0 {
            // Variable-dt mode: step one frame directly using scaled_dt.
            if scaled_dt > 0.0 {
                self.fixed_tick_with_dt(scaled_dt);
                self.tick_count += 1;
                ran_ticks = true;
            }
            self.accumulator = 0.0;
            self.store.clear_all_interpolation_deltas();
            alpha = 1.0;
        } else {
            if scaled_dt > 0.0 {
                self.accumulator += scaled_dt;
                let max_acc = self.fixed_dt * (self.max_sub_steps as f32);
                if self.accumulator > max_acc {
                    self.accumulator = max_acc;
                }
                let mut steps = 0u32;
                while self.accumulator >= self.fixed_dt && steps < self.max_sub_steps {
                    self.store.begin_fixed_tick_interpolation();
                    self.fixed_tick_with_dt(self.fixed_dt);
                    self.accumulator -= self.fixed_dt;
                    self.tick_count += 1;
                    steps += 1;
                    ran_ticks = true;
                }
            }
            alpha = if self.interpolation_enabled {
                (self.accumulator / self.fixed_dt).clamp(0.0, 1.0)
            } else {
                1.0
            };
        }

        self.finalize_frame_after_ticks(alpha, ran_ticks, dt);
    }

    /// Execute `n` exact fixed ticks deterministically (always snapping `alpha = 1.0`).
    pub fn step_ticks(&mut self, ticks: u32) {
        #[cfg(feature = "physics-2d")]
        {
            self.physics.frame_collision_events.clear();
            self.physics.frame_contact_force_events.clear();
            self.physics.frame_detailed_contacts.clear();
            self.physics.frame_broken_joints.clear();
            self.physics.frame_character_details.clear();
        }
        #[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
        {
            self.physics.clear_frame_events();
        }
        let step_dt = if self.fixed_dt > 0.0 { self.fixed_dt } else { FIXED_DT };
        for _ in 0..ticks {
            self.store.begin_fixed_tick_interpolation();
            self.fixed_tick_with_dt(step_dt);
            self.tick_count += 1;
        }
        self.accumulator = 0.0;
        self.store.clear_all_interpolation_deltas();
        self.finalize_frame_after_ticks(1.0, ticks > 0, step_dt);
    }

    fn finalize_frame_after_ticks(&mut self, alpha: f32, ran_ticks: bool, raw_dt: f32) {
        // Re-mark interpolated movers when alpha moved between fixed ticks (e.g., 120 Hz renders).
        if self.interpolation_enabled
            && (ran_ticks || (alpha - self.last_render_alpha).abs() > 1e-6)
            && !self.store.interpolating_slots.is_empty()
        {
            for i in 0..self.store.interpolating_slots.len() {
                let s = self.store.interpolating_slots[i] as usize;
                self.store.dirty_tracker.mark_transform_dirty(s);
            }
        }
        self.last_render_alpha = alpha;

        // Dirty-driven world transform computation & hierarchy propagation (0 HashMaps)
        transform_and_propagate_with_alpha(&mut self.store, alpha);

        // Dirty-driven bounding radius derivation
        update_bounding_radii(&mut self.store);

        // Pack Format-1 dirty staging cache directly from HyperionStore columns
        self.store.collect_and_cache_dirty();

        // Generation bumps once per frame whose slot->extId or compact lighting lists changed
        if self.store.take_ids_changed() {
            self.ids_generation = self.ids_generation.wrapping_add(1);
        }
        if self.store.take_lighting_changed() {
            self.lighting_generation = self.lighting_generation.wrapping_add(1);
        }

        #[cfg(any(feature = "physics-2d", feature = "physics-lite"))]
        {
            #[cfg(feature = "physics-2d")]
            self.physics.refill_character_states();
            #[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
            self.physics.refill_character_states();
        }

        #[cfg(feature = "physics-debug")]
        if self.debug_render_enabled {
            let mut lines = std::mem::take(&mut self.debug_lines);
            self.physics.debug_render(&mut lines);
            self.debug_lines = lines;
        }

        self.listener_updated_this_frame = false;
        if raw_dt.is_finite() && raw_dt > 0.0 {
            self.last_update_dt = raw_dt;
        }
    }

    /// Flush pending physics staging and refresh broad-phase BVH so spatial queries
    /// see freshly spawned/teleported bodies even on 0-tick frames (C6.1).
    #[cfg(feature = "physics-2d")]
    pub fn ensure_physics_queries_fresh(&mut self) {
        if self.physics.needs_query_sync() {
            crate::physics::physics_sync_pre(&mut self.store, &mut self.physics, 0.0);
            self.physics.sync_query_structures();
        }
    }

    fn fixed_tick_with_dt(&mut self, step_dt: f32) {
        #[cfg(feature = "physics-2d")]
        {
            self.physics.integration_parameters.dt = step_dt;
            crate::physics::physics_sync_pre(&mut self.store, &mut self.physics, step_dt);
            self.physics.step();
            crate::physics::physics_sync_post(&mut self.store, &self.physics);
        }
        #[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
        {
            self.physics.step(&mut self.store, step_dt);
        }

        velocity_system(&mut self.store, step_dt);

        for (pos, &vel) in self.listener_pos.iter_mut().zip(self.listener_vel.iter()) {
            *pos += vel * step_dt;
        }
    }

    pub fn set_interpolation(&mut self, enabled: bool) {
        self.interpolation_enabled = enabled;
        if !enabled {
            self.store.clear_all_interpolation_deltas();
        }
    }

    pub fn set_fixed_timestep(&mut self, dt: f32) {
        if dt.is_finite() && dt >= 0.0 {
            self.fixed_dt = dt;
            if dt == 0.0 {
                self.accumulator = 0.0;
                self.store.clear_all_interpolation_deltas();
            }
            #[cfg(feature = "physics-2d")]
            if dt > 0.0 {
                self.physics.integration_parameters.dt = dt;
            }
        }
    }

    pub fn set_max_sub_steps(&mut self, max_steps: u32) {
        self.max_sub_steps = max_steps.max(1);
    }

    pub fn set_time_scale(&mut self, scale: f32) {
        if scale.is_finite() && scale >= 0.0 {
            self.time_scale = scale;
        }
    }

    pub fn note_dropped_command_bytes(&mut self, bytes: usize) {
        self.dropped_command_bytes = self
            .dropped_command_bytes
            .saturating_add(bytes.min(u32::MAX as usize) as u32);
    }

    pub fn dropped_command_bytes(&self) -> u32 {
        self.dropped_command_bytes
    }

    pub fn rejected_command_count(&self) -> u32 {
        self.store.entity_map.rejected_ids()
    }

    pub fn tick_count(&self) -> u64 {
        self.tick_count
    }

    pub fn interpolation_alpha(&self) -> f32 {
        if self.fixed_dt > 0.0 {
            (self.accumulator / self.fixed_dt).clamp(0.0, 1.0)
        } else {
            1.0
        }
    }

    pub fn listener_x(&self) -> f32 {
        self.listener_pos[0]
    }

    pub fn listener_y(&self) -> f32 {
        self.listener_pos[1]
    }

    pub fn listener_z(&self) -> f32 {
        self.listener_pos[2]
    }

    pub fn ambient_light(&self) -> [f32; 4] {
        self.ambient_light
    }

    pub fn lighting_backend(&self) -> u8 {
        self.lighting_backend
    }

    pub fn ids_generation(&self) -> u32 {
        self.ids_generation
    }

    pub fn lighting_generation(&self) -> u32 {
        self.lighting_generation
    }

    /// Release excess heap capacity across the entity store and auxiliary buffers.
    pub fn shrink_to_fit(&mut self) {
        self.store.shrink_to_fit();
        self.batch_staging.shrink_to_fit();
        self.batch_extra_staging.shrink_to_fit();
        self.cmd_dispatch_buf.shrink_to_fit();
        self.cmd_extra_buf.shrink_to_fit();
        self.frame_staging.shrink_to_fit();
        #[cfg(feature = "physics-debug")]
        {
            if !self.debug_render_enabled {
                self.debug_lines.clear();
            }
            self.debug_lines.shrink_to_fit();
        }
        #[cfg(any(feature = "physics-2d", feature = "physics-lite"))]
        {
            self.physics.shrink_to_fit();
        }
    }
}

#[cfg(feature = "physics-2d")]
impl Engine {
    pub fn configure_physics(&mut self, config: crate::physics::PhysicsConfig) -> bool {
        if !config.is_valid() {
            return false;
        }
        self.physics_base = config;
        self.physics.gravity = config.gravity;
        self.physics.integration_parameters.length_unit = config.units_per_meter;
        true
    }

    pub fn physics_base(&self) -> crate::physics::PhysicsConfig {
        self.physics_base
    }

    fn resolve_query_filter(
        &self,
        flags: u32,
        groups: u32,
        exclude: u32,
    ) -> rapier2d::prelude::QueryFilter<'static> {
        let exclude_body = if flags & crate::physics::QUERY_USE_EXCLUDE != 0 {
            self.physics.body_handles.get(&exclude).copied()
        } else {
            None
        };
        crate::physics::build_query_filter(flags, groups, exclude_body)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn physics_raycast(
        &mut self,
        ox: f32,
        oy: f32,
        dx: f32,
        dy: f32,
        max_toi: f32,
        flags: u32,
        groups: u32,
        exclude: u32,
    ) -> i32 {
        self.ensure_physics_queries_fresh();
        let filter = self.resolve_query_filter(flags, groups, exclude);
        self.physics.raycast_filtered(ox, oy, dx, dy, max_toi, filter)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn physics_overlap_aabb(
        &mut self,
        min_x: f32,
        min_y: f32,
        max_x: f32,
        max_y: f32,
        flags: u32,
        groups: u32,
        exclude: u32,
    ) -> u32 {
        self.ensure_physics_queries_fresh();
        let filter = self.resolve_query_filter(flags, groups, exclude);
        self.physics
            .overlap_aabb_filtered(min_x, min_y, max_x, max_y, filter)
    }

    pub fn physics_overlap_circle(
        &mut self,
        cx: f32,
        cy: f32,
        radius: f32,
        flags: u32,
        groups: u32,
        exclude: u32,
    ) -> u32 {
        self.ensure_physics_queries_fresh();
        let filter = self.resolve_query_filter(flags, groups, exclude);
        self.physics.overlap_circle_filtered(cx, cy, radius, filter)
    }

    pub fn physics_overlap_results(&self) -> Vec<u32> {
        self.physics.overlap_results.clone()
    }

    pub fn character_states(&self) -> &[u32] {
        &self.physics.frame_character_states
    }

    // --- C6.2 extended query & state readback wrappers ---

    fn resolve_extended_query_filter(
        &self,
        flags: u32,
        groups: u32,
        exclude: u32,
    ) -> rapier2d::prelude::QueryFilter<'static> {
        let exclude_body = if flags & crate::physics_ext::QUERY_FLAG_USE_EXCLUDE != 0 {
            self.physics.body_handles.get(&exclude).copied()
        } else {
            None
        };
        crate::physics_ext::build_extended_query_filter(flags, groups, exclude_body)
    }

    pub fn physics_body_state(&mut self, entity_id: u32) -> u32 {
        self.ensure_physics_queries_fresh();
        self.physics.body_state(entity_id)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn physics_raycast_all(
        &mut self,
        ox: f32,
        oy: f32,
        dx: f32,
        dy: f32,
        max_toi: f32,
        flags: u32,
        groups: u32,
        exclude: u32,
    ) -> u32 {
        self.ensure_physics_queries_fresh();
        let filter = self.resolve_extended_query_filter(flags, groups, exclude);
        self.physics
            .raycast_all_filtered(ox, oy, dx, dy, max_toi, filter)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn physics_cast_shape(
        &mut self,
        shape_kind: u8,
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
        self.ensure_physics_queries_fresh();
        let filter = self.resolve_extended_query_filter(flags, groups, exclude);
        self.physics
            .cast_shape_filtered(shape_kind, px, py, rot, p0, p1, vx, vy, max_toi, filter)
    }

    pub fn physics_project_point(
        &mut self,
        x: f32,
        y: f32,
        solid: bool,
        flags: u32,
        groups: u32,
        exclude: u32,
    ) -> i32 {
        self.ensure_physics_queries_fresh();
        let filter = self.resolve_extended_query_filter(flags, groups, exclude);
        self.physics.project_point_filtered(x, y, solid, filter)
    }

    pub fn physics_query_point(
        &mut self,
        x: f32,
        y: f32,
        flags: u32,
        groups: u32,
        exclude: u32,
    ) -> u32 {
        self.ensure_physics_queries_fresh();
        let filter = self.resolve_extended_query_filter(flags, groups, exclude);
        self.physics.query_point_filtered(x, y, filter)
    }

    pub fn physics_distance(
        &mut self,
        x: f32,
        y: f32,
        flags: u32,
        groups: u32,
        exclude: u32,
    ) -> i32 {
        self.ensure_physics_queries_fresh();
        let filter = self.resolve_extended_query_filter(flags, groups, exclude);
        self.physics.distance_filtered(x, y, filter)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn physics_overlap_shape(
        &mut self,
        shape_kind: u8,
        px: f32,
        py: f32,
        rot: f32,
        p0: f32,
        p1: f32,
        flags: u32,
        groups: u32,
        exclude: u32,
    ) -> u32 {
        self.ensure_physics_queries_fresh();
        let filter = self.resolve_extended_query_filter(flags, groups, exclude);
        self.physics
            .overlap_shape_filtered(shape_kind, px, py, rot, p0, p1, filter)
    }
}

#[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
impl Engine {
    pub fn configure_physics_lite(&mut self, config: crate::physics_lite::LiteConfig) -> bool {
        if !config.is_valid() {
            return false;
        }
        self.physics_base = config;
        self.physics.gravity = config.gravity;
        self.physics.units_per_meter = config.units_per_meter;
        true
    }
}

impl Engine {
    pub fn reset(&mut self) {
        self.store = HyperionStore::new();
        #[cfg(feature = "physics-2d")]
        {
            self.physics = crate::physics::HyperionPhysicsWorld::with_config(self.physics_base);
        }
        #[cfg(all(feature = "physics-lite", not(feature = "physics-2d")))]
        {
            self.physics = crate::physics_lite::PhysicsLiteWorld::with_config(self.physics_base);
        }
        #[cfg(feature = "physics-debug")]
        {
            self.debug_render_enabled = false;
            self.debug_lines.clear();
        }
        self.accumulator = 0.0;
        self.fixed_dt = FIXED_DT;
        self.max_sub_steps = 10;
        self.time_scale = 1.0;
        self.last_render_alpha = 1.0;
        self.tick_count = 0;
        self.dropped_command_bytes = 0;
        self.batch_staging.clear();
        self.batch_extra_staging.clear();
        self.cmd_dispatch_buf.clear();
        self.cmd_extra_buf.clear();
        self.frame_staging.clear();
        self.listener_pos = [0.0; 3];
        self.listener_prev_pos = [0.0; 3];
        self.listener_vel = [0.0; 3];
        self.listener_updated_this_frame = false;
        self.last_update_dt = FIXED_DT;
        self.ambient_light = [0.0, 0.0, 0.0, 1.0];
        self.lighting_backend = 0;
        self.ids_generation = self.ids_generation.wrapping_add(1);
        self.lighting_generation = self.lighting_generation.wrapping_add(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::components::{LightType, PRIM_TYPE_LIGHT2D};
    use crate::systems::count_active;

    fn cmd(cmd_type: CommandType, entity_id: u32, payload: [u8; 16]) -> Command {
        Command {
            cmd_type,
            entity_id,
            payload,
        }
    }

    fn spawn_cmd(id: u32) -> Command {
        cmd(CommandType::SpawnEntity, id, [0u8; 16])
    }

    fn spawn_2d_cmd(id: u32) -> Command {
        let mut p = [0u8; 16];
        p[0] = 1;
        cmd(CommandType::SpawnEntity, id, p)
    }

    fn make_pos(id: u32, x: f32, y: f32, z: f32) -> Command {
        let mut p = [0u8; 16];
        p[0..4].copy_from_slice(&x.to_le_bytes());
        p[4..8].copy_from_slice(&y.to_le_bytes());
        p[8..12].copy_from_slice(&z.to_le_bytes());
        cmd(CommandType::SetPosition, id, p)
    }

    fn vel_cmd(id: u32, vx: f32, vy: f32, vz: f32) -> Command {
        let mut p = [0u8; 16];
        p[0..4].copy_from_slice(&vx.to_le_bytes());
        p[4..8].copy_from_slice(&vy.to_le_bytes());
        p[8..12].copy_from_slice(&vz.to_le_bytes());
        cmd(CommandType::SetVelocity, id, p)
    }

    #[test]
    fn engine_processes_commands_and_ticks() {
        let mut engine = Engine::new();
        engine.process_commands(&[spawn_cmd(0), vel_cmd(0, 60.0, 0.0, 0.0)]);
        engine.update(FIXED_DT);
        assert_eq!(engine.tick_count(), 1);
        let s = engine.store.slot_of(0).unwrap();
        assert!((engine.store.pos[s][0] - 1.0).abs() < 1e-4);
    }

    #[test]
    fn spiral_of_death_capped() {
        let mut engine = Engine::new();
        engine.update(5.0);
        assert_eq!(engine.tick_count(), 10);
    }

    #[test]
    fn engine_propagates_parent_transforms() {
        let mut engine = Engine::new();
        let mut pp = [0u8; 16];
        pp[0..4].copy_from_slice(&0u32.to_le_bytes());
        engine.process_commands(&[
            spawn_cmd(0),
            make_pos(0, 100.0, 50.0, 0.0),
            spawn_cmd(1),
            make_pos(1, 10.0, 0.0, 0.0),
            cmd(CommandType::SetParent, 1, pp),
        ]);
        engine.update(FIXED_DT);
        let cs = engine.store.slot_of(1).unwrap();
        assert!((engine.store.model_matrix(cs)[12] - 110.0).abs() < 1e-4);
        assert!((engine.store.model_matrix(cs)[13] - 50.0).abs() < 1e-4);
    }

    #[test]
    fn light_radius_switches_propagate_to_gpu_bounds() {
        let mut engine = Engine::new();
        let mut rp = [0u8; 16];
        rp[0] = PRIM_TYPE_LIGHT2D;
        let mut lf = [0u8; 16];
        lf[0] = LightType::Global as u8;
        lf[2..4].copy_from_slice(&1u16.to_le_bytes());
        engine.process_commands(&[
            spawn_2d_cmd(0),
            cmd(CommandType::SetRenderPrimitive, 0, rp),
            cmd(CommandType::SetLightFlags, 0, lf),
        ]);
        engine.update(FIXED_DT);
        let s = engine.store.slot_of(0).unwrap();
        assert_eq!(engine.store.bounding_radius(s), f32::MAX);

        let mut pp = [0u8; 16];
        pp[12..16].copy_from_slice(&5.0f32.to_le_bytes());
        lf[0] = LightType::Sprite as u8;
        engine.process_commands(&[
            cmd(CommandType::SetLightFlags, 0, lf),
            cmd(CommandType::SetPrimParams0, 0, pp),
        ]);
        engine.update(FIXED_DT);
        assert!((engine.store.bounding_radius(s) - 5.0 * std::f32::consts::SQRT_2).abs() < 1e-4);
    }

    #[test]
    fn listener_and_ambient_and_gravity_updates() {
        let mut engine = Engine::new();
        assert_eq!(engine.ambient_light(), [0.0, 0.0, 0.0, 1.0]);
        assert_eq!(engine.lighting_backend(), 0);
        let mut amb = [0u8; 16];
        amb[0..4].copy_from_slice(&0.5f32.to_le_bytes());
        amb[12..16].copy_from_slice(&0.8f32.to_le_bytes());
        let mut bk = [0u8; 16];
        bk[0] = 1;
        engine.process_commands(&[
            cmd(CommandType::SetAmbientLight, 0, amb),
            cmd(CommandType::SetLightingBackend, 0, bk),
        ]);
        assert_eq!(engine.ambient_light(), [0.5, 0.0, 0.0, 0.8]);
        assert_eq!(engine.lighting_backend(), 1);
        assert_eq!(count_active(&engine.store), 0);
    }

    fn set_listener_cmd(x: f32, y: f32, z: f32) -> Command {
        let mut p = [0u8; 16];
        p[0..4].copy_from_slice(&x.to_le_bytes());
        p[4..8].copy_from_slice(&y.to_le_bytes());
        p[8..12].copy_from_slice(&z.to_le_bytes());
        cmd(CommandType::SetListenerPosition, 0, p)
    }

    #[test]
    fn listener_stops_drifting_when_updates_stop() {
        let mut engine = Engine::new();
        engine.process_commands(&[set_listener_cmd(10.0, 0.0, 0.0)]);
        engine.update(FIXED_DT);
        let after_first = engine.listener_x();
        assert!(
            (after_first - 20.0).abs() < 1e-4,
            "expected initial 1-tick extrapolation to 20.0, got {after_first}"
        );

        for _ in 0..10 {
            engine.update(FIXED_DT);
        }
        assert!(
            (engine.listener_x() - after_first).abs() < 1e-4,
            "listener_x must not drift after SetListenerPosition stops arriving, got {}",
            engine.listener_x()
        );
    }

    #[test]
    fn listener_velocity_derivation_uses_last_update_dt() {
        let mut engine_60 = Engine::new();
        engine_60.process_commands(&[set_listener_cmd(10.0, 0.0, 0.0)]);
        engine_60.update(1.0 / 60.0);
        engine_60.process_commands(&[set_listener_cmd(11.0, 0.0, 0.0)]);
        engine_60.update(1.0 / 60.0);

        let mut engine_120 = Engine::new();
        engine_120.process_commands(&[set_listener_cmd(10.0, 0.0, 0.0)]);
        engine_120.update(1.0 / 120.0);
        engine_120.process_commands(&[set_listener_cmd(11.0, 0.0, 0.0)]);
        engine_120.update(1.0 / 120.0);

        // Moving 1 unit in 1/60s => 60 u/s => 11 + 60 * FIXED_DT = 12.0
        assert!(
            (engine_60.listener_x() - 12.0).abs() < 1e-3,
            "60Hz listener_x={}",
            engine_60.listener_x()
        );
        // Moving 1 unit in 1/120s => 120 u/s => 11 + 120 * FIXED_DT = 13.0
        assert!(
            (engine_120.listener_x() - 13.0).abs() < 1e-3,
            "120Hz listener_x={}",
            engine_120.listener_x()
        );
    }

    #[test]
    fn transparent_count_and_ids_generation_stay_exact_under_churn() {
        let mut e = Engine::new();
        let mut seed = 0x1234_5678u32;
        let mut next = || {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            seed
        };
        let mut prev_gen = e.ids_generation();
        for _ in 0..80 {
            let mut cmds = Vec::new();
            for _ in 0..8 {
                let id = next() % 32;
                match next() % 3 {
                    0 => cmds.push(spawn_2d_cmd(id)),
                    1 => cmds.push(cmd(CommandType::DespawnEntity, id, [0; 16])),
                    _ => {
                        let mut tp = [0u8; 16];
                        tp[0] = (next() & 1) as u8;
                        cmds.push(cmd(CommandType::SetTransparent, id, tp));
                    }
                }
            }
            e.process_commands(&cmds);
            e.update(FIXED_DT);
            e.store.assert_invariants();
            let g = e.ids_generation();
            assert!(g == prev_gen || g == prev_gen.wrapping_add(1));
            prev_gen = g;
        }
    }

    #[test]
    fn update_ignores_non_finite_and_negative_dt() {
        let mut engine = Engine::new();
        engine.process_commands(&[spawn_2d_cmd(0), vel_cmd(0, 60.0, 0.0, 0.0)]);

        engine.update(f32::NAN);
        engine.update(-1.0);
        engine.update(f32::INFINITY);
        assert!(engine.interpolation_alpha().is_finite(), "accumulator must not latch NaN/Inf");
        assert_eq!(engine.tick_count(), 0);

        engine.update(FIXED_DT);
        assert_eq!(engine.tick_count(), 1, "valid dt after NaN/negative dt must step");
        let s = engine.store.slot_of(0).unwrap();
        assert!((engine.store.pos[s][0] - 1.0).abs() < 1e-5);
    }

    fn ambient_cmd(r: f32, g: f32, b: f32, i: f32) -> Command {
        let mut payload = [0u8; 16];
        for (n, v) in [r, g, b, i].iter().enumerate() {
            payload[n * 4..n * 4 + 4].copy_from_slice(&v.to_le_bytes());
        }
        cmd(CommandType::SetAmbientLight, 0, payload)
    }

    fn backend_cmd(id: u8) -> Command {
        let mut payload = [0u8; 16];
        payload[0] = id;
        cmd(CommandType::SetLightingBackend, 0, payload)
    }

    #[test]
    fn ambient_light_defaults_to_black_at_full_intensity() {
        let engine = Engine::new();
        assert_eq!(engine.ambient_light(), [0.0, 0.0, 0.0, 1.0]);
        assert_eq!(engine.lighting_backend(), 0, "lighting starts off");
    }

    #[test]
    fn set_ambient_light_stores_all_four_channels() {
        let mut engine = Engine::new();
        engine.process_commands(&[ambient_cmd(0.1, 0.2, 0.3, 2.5)]);
        assert_eq!(engine.ambient_light(), [0.1, 0.2, 0.3, 2.5]);
    }

    #[test]
    fn non_finite_ambient_is_rejected_wholesale() {
        let mut engine = Engine::new();
        engine.process_commands(&[ambient_cmd(0.4, 0.5, 0.6, 1.0)]);
        engine.process_commands(&[ambient_cmd(0.9, f32::NAN, 0.9, 1.0)]);
        assert_eq!(engine.ambient_light(), [0.4, 0.5, 0.6, 1.0]);
        engine.process_commands(&[ambient_cmd(0.9, 0.9, f32::INFINITY, 1.0)]);
        assert_eq!(engine.ambient_light(), [0.4, 0.5, 0.6, 1.0]);
    }

    #[test]
    fn lighting_backend_accepts_known_values_and_falls_back_to_off() {
        let mut engine = Engine::new();
        for id in 0..=2u8 {
            engine.process_commands(&[backend_cmd(id)]);
            assert_eq!(engine.lighting_backend(), id);
        }
        engine.process_commands(&[backend_cmd(1)]);
        engine.process_commands(&[backend_cmd(7)]);
        assert_eq!(engine.lighting_backend(), 0);
    }

    #[test]
    fn engine_level_lighting_does_not_spawn_or_touch_entity_zero() {
        let mut engine = Engine::new();
        engine.process_commands(&[spawn_cmd(0)]);
        engine.process_commands(&[ambient_cmd(1.0, 1.0, 1.0, 1.0), backend_cmd(1)]);
        assert_eq!(engine.store.len(), 1);
        let s = engine.store.slot_of(0).unwrap();
        assert!(!engine.store.has_light_flags(s));
        assert_eq!(engine.ambient_light(), [1.0, 1.0, 1.0, 1.0]);
    }

    #[test]
    fn reset_restores_engine_level_lighting() {
        let mut engine = Engine::new();
        engine.process_commands(&[ambient_cmd(0.2, 0.3, 0.4, 0.5), backend_cmd(1)]);
        assert_eq!(engine.lighting_backend(), 1);
        engine.reset();
        assert_eq!(engine.ambient_light(), [0.0, 0.0, 0.0, 1.0]);
        assert_eq!(engine.lighting_backend(), 0);
    }

    #[test]
    fn switching_a_light_to_global_reaches_the_gpu_bounds() {
        let mut engine = Engine::new();
        let mut prim = [0u8; 16];
        prim[0] = PRIM_TYPE_LIGHT2D;
        let mut range = [0u8; 16];
        range[12..16].copy_from_slice(&80.0f32.to_le_bytes());
        engine.process_commands(&[
            spawn_cmd(0),
            cmd(CommandType::SetRenderPrimitive, 0, prim),
            cmd(CommandType::SetPrimParams0, 0, range),
        ]);
        engine.update(FIXED_DT);
        let slot = engine.store.slot_of(0).unwrap();
        assert_eq!(engine.store.gpu_bounds()[slot * 4 + 3], 80.0);

        let set_type = |t: u8| {
            let mut p = [0u8; 16];
            p[0] = t;
            p[2..4].copy_from_slice(&1u16.to_le_bytes());
            cmd(CommandType::SetLightFlags, 0, p)
        };
        engine.process_commands(&[set_type(LightType::Global as u8)]);
        engine.update(FIXED_DT);
        assert_eq!(engine.store.gpu_bounds()[slot * 4 + 3], f32::MAX);

        engine.process_commands(&[set_type(LightType::Point as u8)]);
        engine.update(FIXED_DT);
        assert_eq!(engine.store.gpu_bounds()[slot * 4 + 3], 80.0);
    }

    #[test]
    fn switching_a_light_to_sprite_reaches_the_gpu_bounds() {
        let mut engine = Engine::new();
        let mut prim = [0u8; 16];
        prim[0] = PRIM_TYPE_LIGHT2D;
        let range = |r: f32| {
            let mut p = [0u8; 16];
            p[12..16].copy_from_slice(&r.to_le_bytes());
            cmd(CommandType::SetPrimParams0, 0, p)
        };
        let set_type = |t: u8| {
            let mut p = [0u8; 16];
            p[0] = t;
            p[2..4].copy_from_slice(&1u16.to_le_bytes());
            cmd(CommandType::SetLightFlags, 0, p)
        };
        engine.process_commands(&[
            spawn_cmd(0),
            cmd(CommandType::SetRenderPrimitive, 0, prim),
            range(80.0),
        ]);
        engine.update(FIXED_DT);
        let slot = engine.store.slot_of(0).unwrap();
        assert_eq!(engine.store.gpu_bounds()[slot * 4 + 3], 80.0);

        engine.process_commands(&[set_type(LightType::Sprite as u8)]);
        engine.update(FIXED_DT);
        assert_eq!(
            engine.store.gpu_bounds()[slot * 4 + 3],
            80.0 * std::f32::consts::SQRT_2
        );

        engine.process_commands(&[range(20.0)]);
        engine.update(FIXED_DT);
        assert_eq!(
            engine.store.gpu_bounds()[slot * 4 + 3],
            20.0 * std::f32::consts::SQRT_2
        );

        engine.process_commands(&[set_type(LightType::Point as u8)]);
        engine.update(FIXED_DT);
        assert_eq!(engine.store.gpu_bounds()[slot * 4 + 3], 20.0);
    }

    #[test]
    fn set_gravity_before_spawn_keeps_the_batch_intact_in_every_build() {
        let push_v2 = |out: &mut Vec<u8>, cmd: u8, entity_id: u32, payload: &[u8]| {
            out.push(cmd);
            out.push(0);
            out.extend_from_slice(&(payload.len() as u16).to_le_bytes());
            out.extend_from_slice(&entity_id.to_le_bytes());
            out.extend_from_slice(payload);
            let pad = (4 - (payload.len() & 3)) & 3;
            out.resize(out.len() + pad, 0);
        };
        let mut bytes = Vec::new();
        let mut grav = [0u8; 8];
        grav[0..4].copy_from_slice(&0.0f32.to_le_bytes());
        grav[4..8].copy_from_slice(&(-20.0f32).to_le_bytes());
        push_v2(&mut bytes, CommandType::SetGravity as u8, 0, &grav);
        push_v2(&mut bytes, CommandType::SpawnEntity as u8, 1, &[1]);

        let parsed = crate::ring_buffer::parse_commands_checked(&bytes);
        assert_eq!(parsed.dropped_bytes, 0);
        assert_eq!(parsed.commands.len(), 2);

        let mut engine = Engine::new();
        engine.process_commands(&parsed.commands);
        assert!(engine.store.slot_of(1).is_some());
        assert!(engine.store.slot_of(0).is_none());
    }

    mod ids_and_transparency {
        use super::*;
        use crate::components::{RENDER_META_HIDDEN_BIT, RENDER_META_TRANSPARENT_BIT};

        fn despawn(id: u32) -> Command {
            cmd(CommandType::DespawnEntity, id, [0; 16])
        }

        fn set_transparent(id: u32, on: bool) -> Command {
            let mut payload = [0u8; 16];
            payload[0] = u8::from(on);
            cmd(CommandType::SetTransparent, id, payload)
        }

        fn rows_transparent(e: &Engine) -> u32 {
            let n = e.store.gpu_entity_count() as usize;
            e.store.gpu_render_meta()[..n * 2]
                .chunks_exact(2)
                .filter(|row| {
                    (row[1] & RENDER_META_TRANSPARENT_BIT != 0)
                        && (row[1] & RENDER_META_HIDDEN_BIT == 0)
                })
                .count() as u32
        }

        fn id_column(e: &Engine) -> Vec<u32> {
            let n = e.store.gpu_entity_count() as usize;
            e.store.gpu_entity_ids()[..n].to_vec()
        }

        struct XorShift(u32);
        impl XorShift {
            fn next(&mut self) -> u32 {
                let mut x = self.0;
                x ^= x << 13;
                x ^= x >> 17;
                x ^= x << 5;
                self.0 = x;
                x
            }
        }

        #[test]
        fn generation_bumps_once_per_frame_that_changes_the_mapping() {
            let mut e = Engine::new();
            assert_eq!(e.ids_generation(), 0);

            e.process_commands(&[spawn_cmd(0), spawn_cmd(1), spawn_cmd(2)]);
            e.update(FIXED_DT);
            assert_eq!(e.ids_generation(), 1);

            e.update(FIXED_DT);
            assert_eq!(e.ids_generation(), 1);

            e.process_commands(&[make_pos(1, 3.0, 4.0, 0.0), set_transparent(2, true)]);
            e.update(FIXED_DT);
            assert_eq!(e.ids_generation(), 1);

            e.process_commands(&[despawn(1)]);
            e.update(FIXED_DT);
            assert_eq!(e.ids_generation(), 2);

            e.process_commands(&[spawn_cmd(3), despawn(0)]);
            e.update(FIXED_DT);
            assert_eq!(e.ids_generation(), 3);
            let mut ids = id_column(&e);
            ids.sort_unstable();
            assert_eq!(ids, vec![2, 3]);
        }

        #[test]
        fn generation_ignores_shrink_to_fit() {
            let mut e = Engine::new();
            e.process_commands(&[spawn_cmd(0), spawn_cmd(1)]);
            e.update(FIXED_DT);
            e.process_commands(&[despawn(1)]);
            e.update(FIXED_DT);
            let g = e.ids_generation();
            e.store.shrink_to_fit();
            e.update(FIXED_DT);
            assert_eq!(e.ids_generation(), g);
        }

        #[test]
        fn spawn_on_a_live_id_gives_a_new_generation_and_the_right_ids() {
            let mut e = Engine::new();
            e.process_commands(&[spawn_cmd(0), spawn_cmd(1)]);
            e.update(FIXED_DT);
            let g = e.ids_generation();

            e.process_commands(&[spawn_2d_cmd(0)]);
            e.update(FIXED_DT);
            let slot = e.store.slot_of(0).unwrap();
            assert!(e.store.is_2d(slot));
            assert_ne!(e.ids_generation(), g);
            let mut ids = id_column(&e);
            ids.sort_unstable();
            assert_eq!(ids, vec![0, 1]);
            assert_eq!(e.store.gpu_entity_ids()[slot], 0);
        }

        #[test]
        fn transparent_count_follows_set_transparent_and_a_despawn_in_the_same_frame() {
            let mut e = Engine::new();
            e.process_commands(&[spawn_cmd(0), spawn_cmd(1), spawn_2d_cmd(2)]);
            e.update(FIXED_DT);
            assert_eq!(e.store.transparent_count(), 0);

            e.process_commands(&[
                set_transparent(0, true),
                set_transparent(1, true),
                despawn(0),
            ]);
            e.update(FIXED_DT);
            assert_eq!(e.store.transparent_count(), 1);
            assert_eq!(rows_transparent(&e), 1);

            e.process_commands(&[set_transparent(2, true), set_transparent(1, false)]);
            e.update(FIXED_DT);
            assert_eq!(e.store.transparent_count(), 1);
            assert_eq!(rows_transparent(&e), 1);
        }

        #[test]
        fn recount_and_generation_hold_over_seeded_random_churn() {
            for seed in [0x9E37_79B9u32, 0x0BAD_F00D, 12_345, 0xDEAD_BEEF] {
                let mut rng = XorShift(seed);
                let mut e = Engine::new();
                let mut prev_ids = id_column(&e);
                let mut prev_gen = e.ids_generation();
                for frame in 0..300 {
                    let ops = 1 + rng.next() % 8;
                    let mut cmds = Vec::new();
                    for _ in 0..ops {
                        let id = rng.next() % 48;
                        cmds.push(match rng.next() % 5 {
                            0 => spawn_cmd(id),
                            1 => spawn_2d_cmd(id),
                            2 => despawn(id),
                            _ => set_transparent(id, rng.next().is_multiple_of(2)),
                        });
                    }
                    e.process_commands(&cmds);
                    e.update(FIXED_DT);
                    e.store.assert_invariants();

                    let ctx = format!("seed {seed:#x}, frame {frame}");
                    let count = e.store.transparent_count();
                    assert_eq!(count, rows_transparent(&e), "{ctx}: count vs live rows");

                    let ids = id_column(&e);
                    let generation = e.ids_generation();
                    assert!(generation.wrapping_sub(prev_gen) <= 1, "{ctx}");
                    if ids != prev_ids {
                        assert_ne!(generation, prev_gen, "{ctx}: ids changed without bump");
                    }
                    prev_ids = ids;
                    prev_gen = generation;
                }
            }
        }

        #[test]
        fn reset_bumps_the_generation_and_zeroes_the_count() {
            let mut e = Engine::new();
            e.process_commands(&[spawn_cmd(0), set_transparent(0, true)]);
            e.update(FIXED_DT);
            assert_eq!(e.store.transparent_count(), 1);
            let g = e.ids_generation();

            e.reset();
            assert_eq!(e.ids_generation(), g.wrapping_add(1));
            assert_eq!(e.store.transparent_count(), 0);
            e.update(FIXED_DT);
            assert_eq!(e.ids_generation(), g.wrapping_add(1));
        }

        #[test]
        fn snapshot_restore_bumps_the_generation_once_and_recounts() {
            let mut e = Engine::new();
            e.process_commands(&[spawn_cmd(0), spawn_cmd(1), set_transparent(0, true)]);
            e.update(FIXED_DT);
            let snapshot = e.snapshot_create();

            e.process_commands(&[set_transparent(1, true)]);
            e.update(FIXED_DT);
            assert_eq!(e.store.transparent_count(), 2);
            let g = e.ids_generation();

            assert!(e.snapshot_restore(&snapshot));
            assert_eq!(e.store.transparent_count(), 1);
            assert_eq!(e.ids_generation(), g.wrapping_add(1));
            e.update(FIXED_DT);
            assert_eq!(e.ids_generation(), g.wrapping_add(1));
        }
    }

    #[cfg(feature = "physics-2d")]
    mod physics_tests {
        use super::*;

        fn create_rigid_body_cmd(id: u32, body_type: u8) -> Command {
            let mut payload = [0u8; 16];
            payload[0] = body_type;
            cmd(CommandType::CreateRigidBody, id, payload)
        }

        fn create_circle_collider_cmd(id: u32, radius: f32) -> Command {
            let mut payload = [0u8; 16];
            payload[0] = 0;
            payload[1..5].copy_from_slice(&radius.to_le_bytes());
            cmd(CommandType::CreateCollider, id, payload)
        }

        fn pixel_world() -> Engine {
            let mut engine = Engine::new();
            assert!(engine.configure_physics(crate::physics::PhysicsConfig {
                units_per_meter: 100.0,
                gravity: rapier2d::math::Vector::new(0.0, 980.0),
            }));
            engine
        }

        #[test]
        fn ball_falls_under_gravity() {
            let mut engine = Engine::new();
            engine.process_commands(&[
                spawn_2d_cmd(0),
                create_rigid_body_cmd(0, 0),
                create_circle_collider_cmd(0, 10.0),
            ]);
            for _ in 0..10 {
                engine.update(FIXED_DT);
            }
            let s = engine.store.slot_of(0).unwrap();
            let y = engine.store.pos[s][1];
            assert!((-0.2..-0.1).contains(&y), "y={y}");
        }

        #[test]
        fn despawn_removes_rapier_body() {
            let mut engine = Engine::new();
            engine.process_commands(&[
                spawn_2d_cmd(0),
                create_rigid_body_cmd(0, 0),
                create_circle_collider_cmd(0, 5.0),
            ]);
            engine.update(FIXED_DT);
            assert_eq!(engine.physics.body_count(), 1);
            engine.process_commands(&[cmd(CommandType::DespawnEntity, 0, [0; 16])]);
            engine.update(FIXED_DT);
            assert_eq!(engine.physics.body_count(), 0);
        }

        #[test]
        fn destroy_rigid_body_removes_from_rapier() {
            let mut engine = Engine::new();
            engine.process_commands(&[
                spawn_2d_cmd(0),
                create_rigid_body_cmd(0, 0),
                create_circle_collider_cmd(0, 5.0),
            ]);
            engine.update(FIXED_DT);
            assert_eq!(engine.physics.body_count(), 1);
            engine.process_commands(&[cmd(CommandType::DestroyRigidBody, 0, [0; 16])]);
            assert_eq!(engine.physics.body_count(), 0);
            assert!(engine.store.slot_of(0).is_some());
        }

        #[test]
        fn physics_does_not_move_non_physics_entity() {
            let mut engine = Engine::new();
            engine.process_commands(&[spawn_2d_cmd(0)]);
            for _ in 0..10 {
                engine.update(FIXED_DT);
            }
            let s = engine.store.slot_of(0).unwrap();
            assert!((engine.store.pos[s][1] - 0.0).abs() < 0.01);
        }

        #[test]
        fn velocity_on_non_physics_entity_still_works() {
            let mut engine = Engine::new();
            engine.process_commands(&[spawn_2d_cmd(0), vel_cmd(0, 60.0, 0.0, 0.0)]);
            engine.update(FIXED_DT);
            let s = engine.store.slot_of(0).unwrap();
            assert!(engine.store.pos[s][0] > 0.5);
        }

        #[test]
        fn physics_reset_clears_rapier_state() {
            let mut engine = Engine::new();
            engine.process_commands(&[
                spawn_2d_cmd(0),
                create_rigid_body_cmd(0, 0),
                create_circle_collider_cmd(0, 5.0),
            ]);
            engine.update(FIXED_DT);
            assert_eq!(engine.physics.body_count(), 1);
            engine.reset();
            assert_eq!(engine.physics.body_count(), 0);
        }

        #[test]
        fn character_controller_grounded_on_floor() {
            let mut engine = pixel_world();
            let mut floor_col = [0u8; 16];
            floor_col[0] = 1;
            floor_col[1..5].copy_from_slice(&1000.0f32.to_le_bytes());
            floor_col[5..9].copy_from_slice(&20.0f32.to_le_bytes());
            engine.process_commands(&[
                spawn_2d_cmd(100),
                make_pos(100, 0.0, 50.0, 0.0),
                create_rigid_body_cmd(100, 1),
                cmd(CommandType::CreateCollider, 100, floor_col),
                spawn_2d_cmd(0),
                create_rigid_body_cmd(0, 2),
                create_circle_collider_cmd(0, 10.0),
                cmd(CommandType::CreateCharacterController, 0, [0; 16]),
            ]);
            engine.update(FIXED_DT);

            let mut move_payload = [0u8; 16];
            move_payload[4..8].copy_from_slice(&200.0f32.to_le_bytes());
            engine.process_commands(&[cmd(CommandType::MoveCharacter, 0, move_payload)]);
            engine.update(FIXED_DT);

            assert!(engine.physics.character_map.get(&0).unwrap().state.grounded);
        }

        #[test]
        fn character_controller_move_without_floor() {
            let mut engine = Engine::new();
            engine.physics.gravity = rapier2d::math::Vector::new(0.0, 0.0);
            engine.physics.integration_parameters.length_unit = 100.0;
            engine.process_commands(&[
                spawn_2d_cmd(0),
                create_rigid_body_cmd(0, 2),
                create_circle_collider_cmd(0, 10.0),
                cmd(CommandType::CreateCharacterController, 0, [0; 16]),
            ]);
            engine.update(FIXED_DT);

            let mut move_payload = [0u8; 16];
            move_payload[0..4].copy_from_slice(&50.0f32.to_le_bytes());
            engine.process_commands(&[cmd(CommandType::MoveCharacter, 0, move_payload)]);
            engine.update(FIXED_DT);

            assert!(!engine.physics.character_map.get(&0).unwrap().state.grounded);
        }

        #[test]
        fn character_controller_despawn_cleanup() {
            let mut engine = Engine::new();
            engine.physics.gravity = rapier2d::math::Vector::new(0.0, -980.0);
            engine.physics.integration_parameters.length_unit = 100.0;
            engine.process_commands(&[
                spawn_2d_cmd(0),
                create_rigid_body_cmd(0, 2),
                create_circle_collider_cmd(0, 10.0),
                cmd(CommandType::CreateCharacterController, 0, [0; 16]),
            ]);
            engine.update(FIXED_DT);
            assert!(engine.physics.character_map.contains_key(&0));

            engine.process_commands(&[cmd(CommandType::DespawnEntity, 0, [0; 16])]);
            engine.update(FIXED_DT);
            assert!(!engine.physics.character_map.contains_key(&0));
        }

        #[cfg(feature = "physics-debug")]
        fn set_debug_render_cmd(enabled: bool) -> Command {
            let mut payload = [0u8; 16];
            payload[0] = u8::from(enabled);
            cmd(CommandType::SetPhysicsDebugRender, 0, payload)
        }

        #[cfg(feature = "physics-debug")]
        #[test]
        fn physics_debug_lines_and_lifecycle() {
            use crate::physics::types::{PendingJoint, PendingJointType};
            let mut engine = Engine::new();
            engine.process_commands(&[
                spawn_2d_cmd(0),
                create_rigid_body_cmd(0, 0),
                create_circle_collider_cmd(0, 10.0),
                set_debug_render_cmd(true),
            ]);
            engine.update(FIXED_DT);
            assert!(!engine.debug_lines.is_empty());
            assert_eq!(engine.debug_lines.len() % 8, 0);
            for record in engine.debug_lines.chunks_exact(8) {
                for &c in &record[4..8] {
                    assert!((0.0..=1.0).contains(&c));
                }
            }
            let baseline = engine.debug_lines.len();

            engine.process_commands(&[
                spawn_2d_cmd(1),
                create_rigid_body_cmd(1, 0),
                create_circle_collider_cmd(1, 10.0),
            ]);
            engine.physics.pending_joints.push(PendingJoint {
                joint_id: 1,
                entity_a_ext: 0,
                entity_b_ext: 1,
                joint_type: PendingJointType::Fixed,
            });
            engine.update(FIXED_DT);
            assert!(engine.debug_lines.len() > baseline);

            engine.process_commands(&[set_debug_render_cmd(false)]);
            engine.update(FIXED_DT);
            assert!(engine.debug_lines.is_empty());
            assert!(!engine.debug_render_enabled);

            {
                engine.process_commands(&[set_debug_render_cmd(true)]);
                engine.update(FIXED_DT);
                assert!(!engine.debug_lines.is_empty());
                engine.reset();
                assert!(engine.debug_lines.is_empty());
                assert!(!engine.debug_render_enabled);
            }
        }
    }

    #[test]
    fn c13_batch_cont_stages_split_batch_atomically_until_terminator() {
        use crate::protocol_gen::CMD_FLAG_BATCH_CONT;
        let push_v2 = |out: &mut Vec<u8>, cmd: u8, flags: u8, entity_id: u32, payload: &[u8]| {
            out.push(cmd);
            out.push(flags);
            out.extend_from_slice(&(payload.len() as u16).to_le_bytes());
            out.extend_from_slice(&entity_id.to_le_bytes());
            out.extend_from_slice(payload);
            let pad = (4 - (payload.len() & 3)) & 3;
            out.resize(out.len() + pad, 0);
        };

        let mut engine = Engine::new();
        let mut part1 = Vec::new();
        push_v2(&mut part1, CommandType::SpawnEntity as u8, CMD_FLAG_BATCH_CONT, 42, &[1]);
        let mut pos = [0u8; 12];
        pos[0..4].copy_from_slice(&50.0f32.to_le_bytes());
        pos[4..8].copy_from_slice(&60.0f32.to_le_bytes());
        push_v2(&mut part1, CommandType::SetPosition as u8, CMD_FLAG_BATCH_CONT, 42, &pos);

        engine.process_command_bytes(&part1);
        engine.update(FIXED_DT);
        assert_eq!(engine.store.gpu_entity_count(), 0, "incomplete BATCH_CONT must not spawn at origin");
        assert!(engine.store.slot_of(42).is_none());

        let mut part2 = Vec::new();
        let mut scale = [0u8; 12];
        scale[0..4].copy_from_slice(&2.0f32.to_le_bytes());
        scale[4..8].copy_from_slice(&3.0f32.to_le_bytes());
        scale[8..12].copy_from_slice(&1.0f32.to_le_bytes());
        push_v2(&mut part2, CommandType::SetScale as u8, 0, 42, &scale);

        engine.process_command_bytes(&part2);
        engine.update(FIXED_DT);
        assert_eq!(engine.store.gpu_entity_count(), 1);
        let slot = engine.store.slot_of(42).unwrap();
        let m = &engine.store.gpu_transforms()[slot * 16..slot * 16 + 16];
        assert_eq!(m[12], 50.0);
        assert_eq!(m[13], 60.0);
        assert_eq!(m[0], 2.0);
        assert_eq!(m[5], 3.0);
    }

    #[test]
    fn c14_rejected_and_dropped_counters_cover_all_rejection_branches() {
        let mut engine = Engine::new();
        engine.process_commands(&[cmd(CommandType::SpawnEntity, 1, {
            let mut p = [0u8; 16];
            p[0] = 1;
            p
        })]);

        let before = engine.rejected_command_count();
        // 1. Missing target entity (id 999)
        engine.process_commands(&[make_pos(999, 1.0, 2.0, 0.0)]);
        // 2. Non-finite position on valid entity 1
        engine.process_commands(&[make_pos(1, f32::NAN, 0.0, 0.0)]);
        // 3. Invalid primitive type (>= NUM_PRIM_TYPES) on entity 1
        let mut bad_prim = [0u8; 16];
        bad_prim[0] = 250;
        engine.process_commands(&[cmd(CommandType::SetRenderPrimitive, 1, bad_prim)]);
        // 4. Non-finite ambient light & out-of-range lighting backend & non-finite listener
        engine.process_commands(&[ambient_cmd(f32::INFINITY, 0.0, 0.0, 1.0)]);
        engine.process_commands(&[backend_cmd(99)]);
        engine.process_commands(&[set_listener_cmd(f32::NAN, 0.0, 0.0)]);

        assert_eq!(engine.rejected_command_count(), before + 6);

        // 5. Unknown v2 opcode increments both dropped_command_bytes and rejected_command_count
        let mut bad_wire = Vec::new();
        bad_wire.extend_from_slice(&[200u8, 0, 4, 0, 0, 0, 0, 0, 1, 2, 3, 4]);
        engine.process_command_bytes(&bad_wire);
        assert_eq!(engine.dropped_command_bytes(), 12);
        assert_eq!(engine.rejected_command_count(), before + 7);
    }

    #[test]
    fn c21_render_interpolation_120hz_and_snap_on_set_position() {
        let mut engine = Engine::new();
        engine.set_interpolation(true);
        let mut vel = [0u8; 16];
        vel[0..4].copy_from_slice(&60.0f32.to_le_bytes()); // 1 unit/tick
        engine.process_commands(&[
            spawn_2d_cmd(1),
            make_pos(1, 0.0, 0.0, 0.0),
            cmd(CommandType::SetVelocity, 1, vel),
        ]);
        // First fixed tick brings curr x 0 -> 1 (prev=0, curr=1). At alpha=0.0 render shows 0.0.
        engine.update(FIXED_DT);
        assert_eq!(engine.tick_count(), 1);
        let slot = engine.store.slot_of(1).unwrap();
        assert!((engine.store.model_matrix(slot)[12] - 0.0).abs() < 1e-4);

        // Next half-tick (120 Hz): no tick ran, accumulator=0.5*FIXED_DT -> alpha=0.5 -> 0.5!
        engine.update(FIXED_DT * 0.5);
        assert_eq!(engine.tick_count(), 1);
        assert!((engine.interpolation_alpha() - 0.5).abs() < 1e-4);
        assert!((engine.store.model_matrix(slot)[12] - 0.5).abs() < 1e-3);

        // Next full-tick: tick 2 runs (1 -> 2), accumulator=0.5*FIXED_DT -> alpha=0.5 -> 1.5!
        engine.update(FIXED_DT);
        assert_eq!(engine.tick_count(), 2);
        assert!((engine.interpolation_alpha() - 0.5).abs() < 1e-4);
        assert!((engine.store.model_matrix(slot)[12] - 1.5).abs() < 1e-3);

        // SetPosition must snap prev_pos = curr_pos so half-tick does NOT smear from old pos!
        engine.process_commands(&[make_pos(1, 100.0, 0.0, 0.0)]);
        engine.update(0.0);
        assert!((engine.store.model_matrix(slot)[12] - 100.0).abs() < 1e-3);
    }

    #[test]
    fn c21_time_scale_variable_dt_max_sub_steps_and_step_ticks() {
        let mut engine = Engine::new();
        engine.set_time_scale(0.5);
        engine.update(FIXED_DT);
        assert_eq!(engine.tick_count(), 0);
        engine.update(FIXED_DT);
        assert_eq!(engine.tick_count(), 1);

        engine.set_time_scale(1.0);
        engine.set_max_sub_steps(2);
        engine.update(FIXED_DT * 5.0);
        assert_eq!(engine.tick_count(), 3); // capped at 2 sub-steps

        engine.step_ticks(4);
        assert_eq!(engine.tick_count(), 7);
        assert_eq!(engine.interpolation_alpha(), 0.0);

        // Variable-dt mode (fixed_dt = 0)
        engine.set_fixed_timestep(0.0);
        let mut vel = [0u8; 16];
        vel[0..4].copy_from_slice(&10.0f32.to_le_bytes());
        engine.process_commands(&[spawn_2d_cmd(2), cmd(CommandType::SetVelocity, 2, vel)]);
        engine.update(0.25);
        assert_eq!(engine.tick_count(), 8);
        let s2 = engine.store.slot_of(2).unwrap();
        assert!((engine.store.model_matrix(s2)[12] - 2.5).abs() < 1e-4);
    }

    #[test]
    fn c21_shortest_arc_rotation_2d_interpolation() {
        use std::f32::consts::PI;
        let mut s = HyperionStore::new();
        let slot = s.spawn(1, true).unwrap();
        s.rot[slot][0] = PI - 0.1;
        s.begin_fixed_tick_interpolation();
        s.record_prev_before_move(slot);
        s.rot[slot][0] = -PI + 0.1; // +0.2 rad across +/-PI seam!
        let m = crate::systems::local_matrix_of_interpolated(&s, slot, 0.5);
        let angle = m[1].atan2(m[0]);
        assert!(angle.abs() > 3.0, "interpolated angle {angle} must cross PI instead of going through 0");
    }

    #[test]
    fn c23_anchor_pivot_and_skew_2d_affine_matrix() {
        use std::f32::consts::FRAC_PI_2;
        let mut engine = Engine::new();
        let mut anchor_p = [0u8; 16];
        anchor_p[0..4].copy_from_slice(&1.0f32.to_le_bytes());
        anchor_p[4..8].copy_from_slice(&0.0f32.to_le_bytes());
        let mut rot_p = [0u8; 16];
        rot_p[0..4].copy_from_slice(&FRAC_PI_2.to_le_bytes());
        engine.process_commands(&[
            spawn_2d_cmd(1),
            cmd(CommandType::SetAnchor, 1, anchor_p),
            cmd(CommandType::SetRotation2D, 1, rot_p),
        ]);
        engine.update(FIXED_DT);
        let s1 = engine.store.slot_of(1).unwrap();
        let m1 = engine.store.model_matrix(s1);
        // Rotating +90deg around pivot (1, 0) translates local origin to (0, -1)
        assert!((m1[12] - 0.0).abs() < 1e-4, "m1[12]={}", m1[12]);
        assert!((m1[13] - (-1.0)).abs() < 1e-4, "m1[13]={}", m1[13]);

        // Test 2D skew
        let mut skew_p = [0u8; 16];
        skew_p[0..4].copy_from_slice(&std::f32::consts::FRAC_PI_4.to_le_bytes()); // tan(pi/4) = 1.0
        skew_p[4..8].copy_from_slice(&0.0f32.to_le_bytes());
        engine.process_commands(&[spawn_2d_cmd(2), cmd(CommandType::SetSkew, 2, skew_p)]);
        engine.update(FIXED_DT);
        let s2 = engine.store.slot_of(2).unwrap();
        let m2 = engine.store.model_matrix(s2);
        // Col 1 x component picks up tan(kx) = 1.0
        assert!((m2[4] - 1.0).abs() < 1e-4, "m2[4]={}", m2[4]);
    }

    #[test]
    fn c23_hierarchy_visible_and_alpha_propagation_and_mesh_bits() {
        let mut engine = Engine::new();
        let mut par = [0u8; 16];
        par[0..4].copy_from_slice(&1u32.to_le_bytes());
        let mut alpha_half = [0u8; 16];
        alpha_half[0..4].copy_from_slice(&0.5f32.to_le_bytes());
        let mut mesh_p = [0u8; 16];
        mesh_p[0..4].copy_from_slice(&7u32.to_le_bytes());
        let mut vis_off = [0u8; 16];
        vis_off[0] = 0;
        let mut vis_on = [0u8; 16];
        vis_on[0] = 1;

        engine.process_commands(&[
            spawn_2d_cmd(1),
            spawn_2d_cmd(2),
            cmd(CommandType::SetParent, 2, par),
            cmd(CommandType::SetMeshHandle, 2, mesh_p),
            cmd(CommandType::SetAlpha, 1, alpha_half),
            cmd(CommandType::SetAlpha, 2, alpha_half),
        ]);
        engine.update(FIXED_DT);

        let s2 = engine.store.slot_of(2).unwrap();
        // Child effective_alpha = 0.5 * 0.5 = 0.25 -> packed in word0[16..31], mesh 7 in word0[0..15]
        let word0 = engine.store.gpu_render_meta()[s2 * 2];
        assert_eq!(word0 & 0xFFFF, 7);
        let decoded_alpha = 1.0 - (((word0 >> 16) & 0xFFFF) as f32) / 65535.0;
        assert!((decoded_alpha - 0.25).abs() < 1e-3, "decoded_alpha={decoded_alpha}");
        assert!(engine.store.is_transparent(s2));

        // Hide parent -> hides child too; re-show parent -> child visible again
        engine.process_commands(&[cmd(CommandType::SetVisible, 1, vis_off)]);
        engine.update(FIXED_DT);
        assert!(engine.store.is_hidden(engine.store.slot_of(1).unwrap()));
        assert!(engine.store.is_hidden(engine.store.slot_of(2).unwrap()));

        // Explicitly hide child locally while parent is hidden, then show parent: child stays hidden
        engine.process_commands(&[
            cmd(CommandType::SetVisible, 2, vis_off),
            cmd(CommandType::SetVisible, 1, vis_on),
        ]);
        engine.update(FIXED_DT);
        assert!(!engine.store.is_hidden(engine.store.slot_of(1).unwrap()));
        assert!(engine.store.is_hidden(engine.store.slot_of(2).unwrap()));

        // Show child and restore alpha=1.0 -> returns to opaque
        let mut alpha_one = [0u8; 16];
        alpha_one[0..4].copy_from_slice(&1.0f32.to_le_bytes());
        engine.process_commands(&[
            cmd(CommandType::SetVisible, 2, vis_on),
            cmd(CommandType::SetAlpha, 1, alpha_one),
            cmd(CommandType::SetAlpha, 2, alpha_one),
        ]);
        engine.update(FIXED_DT);
        let s2_after = engine.store.slot_of(2).unwrap();
        assert!(!engine.store.is_hidden(s2_after));
        assert!(!engine.store.is_transparent(s2_after));
    }

    #[test]
    fn c23_despawn_recursive_and_unparent_keep_world() {
        let mut engine = Engine::new();
        let mut p1 = [0u8; 16];
        p1[0..4].copy_from_slice(&1u32.to_le_bytes());
        let mut p2 = [0u8; 16];
        p2[0..4].copy_from_slice(&2u32.to_le_bytes());
        let mut pos1 = [0u8; 16];
        pos1[0..4].copy_from_slice(&10.0f32.to_le_bytes());
        pos1[4..8].copy_from_slice(&5.0f32.to_le_bytes());
        let mut pos2 = [0u8; 16];
        pos2[0..4].copy_from_slice(&3.0f32.to_le_bytes());
        pos2[4..8].copy_from_slice(&(-2.0f32).to_le_bytes());

        engine.process_commands(&[
            spawn_2d_cmd(1),
            spawn_2d_cmd(2),
            spawn_2d_cmd(3),
            spawn_2d_cmd(99),
            cmd(CommandType::SetPosition, 1, pos1),
            cmd(CommandType::SetPosition, 2, pos2),
            cmd(CommandType::SetParent, 2, p1),
            cmd(CommandType::SetParent, 3, p2),
        ]);
        engine.update(FIXED_DT);
        let s2 = engine.store.slot_of(2).unwrap();
        let before_world = engine.store.model_matrix(s2);
        assert!((before_world[12] - 13.0).abs() < 1e-4);
        assert!((before_world[13] - 3.0).abs() < 1e-4);

        engine.process_commands(&[cmd(CommandType::UnparentKeepWorld, 2, [0; 16])]);
        engine.update(FIXED_DT);
        let s2_u = engine.store.slot_of(2).unwrap();
        assert_eq!(engine.store.parent_ext[s2_u], crate::store::NO_LINK);
        assert!((engine.store.pos[s2_u][0] - 13.0).abs() < 1e-4);
        assert!((engine.store.pos[s2_u][1] - 3.0).abs() < 1e-4);
        assert!((engine.store.model_matrix(s2_u)[12] - 13.0).abs() < 1e-4);

        // DespawnRecursive on 2 removes 2 and grandchild 3, leaving 1 and 99 intact
        engine.process_commands(&[cmd(CommandType::DespawnRecursive, 2, [0; 16])]);
        engine.update(FIXED_DT);
        assert!(engine.store.slot_of(2).is_none());
        assert!(engine.store.slot_of(3).is_none());
        assert!(engine.store.slot_of(1).is_some());
        assert!(engine.store.slot_of(99).is_some());
        assert_eq!(engine.store.len(), 2);
    }
}
