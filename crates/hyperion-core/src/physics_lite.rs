//! Lightweight deterministic 2D physics backend (`physics-lite`, C6.3).
//!
//! Zero `rapier2d` and zero `BTreeMap`/`BTreeSet` dependencies: flat sorted
//! entity table, linked-list spatial hash grid (`[u32; 512]`), stack-allocated
//! polygon SAT, dynamic/fixed/kinematic bodies, one-way & conveyor hooks,
//! 32-bit collision/solver groups, lightweight character sweep-and-slide, and
//! full spatial query + `body_state` ABI parity with `physics-2d`.

use crate::components::Rotation;
use crate::physics_ext::{
    COLLIDER_EX_CONVEYOR, COLLIDER_EX_ONE_WAY, DETAILED_FLAG_FORCE, DETAILED_FLAG_REMOVED,
    DETAILED_FLAG_SENSOR, DETAILED_FLAG_STARTED, DETAILED_FLAG_STOPPED,
    DETAILED_FLAG_TICK_DELIMITER, HyperionBrokenJoint, HyperionCharacterDetail,
    HyperionDetailedContact, QUERY_FLAG_EXCLUDE_DYNAMIC, QUERY_FLAG_EXCLUDE_FIXED,
    QUERY_FLAG_EXCLUDE_KINEMATIC, QUERY_FLAG_EXCLUDE_SENSORS, QUERY_FLAG_USE_EXCLUDE,
    QUERY_FLAG_USE_GROUPS, SHAPE_BOX, SHAPE_CAPSULE_X, SHAPE_CAPSULE_Y, SHAPE_CIRCLE,
    SHAPE_CONVEX_POLYGON, SHAPE_HALF_SPACE, SHAPE_ROUND_CONVEX_POLYGON, SHAPE_ROUND_CUBOID,
    SHAPE_SEGMENT, groups32_interact,
};
use crate::ring_buffer::{Command, CommandType};
use crate::store::HyperionStore;

/// `12`-byte collision record matching `physics::HyperionCollisionEvent`.
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LiteCollisionEvent {
    pub entity_a: u32,
    pub entity_b: u32,
    pub event_type: u8, // 0=started, 1=stopped
    pub is_sensor: u8,
    pub removed: u8,
    pub _pad: u8,
}

/// `20`-byte contact force record matching `physics::HyperionContactForceEvent`.
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LiteContactForceEvent {
    pub entity_a: u32,
    pub entity_b: u32,
    pub total_force_magnitude: f32,
    pub max_force_direction_x: f32,
    pub max_force_direction_y: f32,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LiteConfig {
    pub gravity: [f32; 2],
    pub units_per_meter: f32,
}

impl Default for LiteConfig {
    fn default() -> Self {
        Self {
            gravity: [
                crate::protocol_gen::DEFAULT_PHYSICS_GRAVITY_X,
                crate::protocol_gen::DEFAULT_PHYSICS_GRAVITY_Y,
            ],
            units_per_meter: crate::protocol_gen::DEFAULT_PHYSICS_UNITS_PER_METER,
        }
    }
}

impl LiteConfig {
    pub fn is_valid(&self) -> bool {
        self.gravity[0].is_finite()
            && self.gravity[1].is_finite()
            && self.units_per_meter.is_finite()
            && self.units_per_meter > 0.0
    }
}

const MAX_POLY_VERTS: usize = 16;

#[derive(Clone, Copy)]
struct PolyBuf {
    pts: [[f32; 2]; MAX_POLY_VERTS],
    len: usize,
}

impl PolyBuf {
    #[inline]
    fn as_slice(&self) -> &[[f32; 2]] {
        &self.pts[..self.len]
    }
}

#[derive(Clone, Debug)]
enum LiteShape {
    Circle { r: f32 },
    Box { hx: f32, hy: f32 },
    Segment { ax: f32, ay: f32, bx: f32, by: f32 },
    HalfSpace { nx: f32, ny: f32 },
    Polygon { pts: [[f32; 2]; MAX_POLY_VERTS], len: u8 },
}

#[derive(Clone, Copy, Debug)]
struct LiteBody {
    body_type: u8, // 0=dyn, 1=fixed, 2=kin-pos, 3=kin-vel
    pos: [f32; 2],
    rot: f32,
    linvel: [f32; 2],
    angvel: f32,
    force: [f32; 2],
    torque: f32,
    mass: f32,
    inv_mass: f32,
    inertia: f32,
    inv_inertia: f32,
    extra_mass: f32,
    extra_inertia: f32,
    gravity_scale: f32,
    linear_damping: f32,
    angular_damping: f32,
    locked_axes: u8,
    can_sleep: bool,
    sleeping: bool,
    enabled: bool,
    dominance: i8,
}

impl LiteBody {
    fn new(body_type: u8, pos: [f32; 2], rot: f32) -> Self {
        Self {
            body_type,
            pos,
            rot,
            linvel: [0.0; 2],
            angvel: 0.0,
            force: [0.0; 2],
            torque: 0.0,
            mass: 1.0,
            inv_mass: if body_type == 0 { 1.0 } else { 0.0 },
            inertia: 1.0,
            inv_inertia: if body_type == 0 { 1.0 } else { 0.0 },
            extra_mass: 0.0,
            extra_inertia: 0.0,
            gravity_scale: 1.0,
            linear_damping: 0.0,
            angular_damping: 0.0,
            locked_axes: 0,
            can_sleep: true,
            sleeping: false,
            enabled: true,
            dominance: 0,
        }
    }

    fn recompute_inv_mass(&mut self) {
        if self.body_type != 0 {
            self.inv_mass = 0.0;
            self.inv_inertia = 0.0;
            return;
        }
        self.inv_mass = 1.0 / (self.mass + self.extra_mass).max(1e-4);
        self.inv_inertia = 1.0 / (self.inertia + self.extra_inertia).max(1e-4);
    }

    fn eff_inv_mass(&self) -> [f32; 2] {
        if self.body_type != 0 || self.sleeping || !self.enabled {
            return [0.0, 0.0];
        }
        [
            if self.locked_axes & 1 != 0 { 0.0 } else { self.inv_mass },
            if self.locked_axes & 2 != 0 { 0.0 } else { self.inv_mass },
        ]
    }

    fn eff_inv_inertia(&self) -> f32 {
        if self.body_type != 0 || self.sleeping || !self.enabled || self.locked_axes & 4 != 0 {
            0.0
        } else {
            self.inv_inertia
        }
    }
}

#[derive(Clone, Debug)]
struct LiteCollider {
    shape: LiteShape,
    offset: [f32; 2],
    offset_rot: f32,
    density: f32,
    friction: f32,
    restitution: f32,
    is_sensor: bool,
    col_membership: u32,
    col_filter: u32,
    sol_membership: u32,
    sol_filter: u32,
    active_events: u8,
    one_way_normal: Option<[f32; 2]>,
    conveyor_speed: f32,
    enabled: bool,
}

impl Default for LiteCollider {
    fn default() -> Self {
        Self {
            shape: LiteShape::Circle { r: 0.5 },
            offset: [0.0; 2],
            offset_rot: 0.0,
            density: 1.0,
            friction: 0.5,
            restitution: 0.0,
            is_sensor: false,
            col_membership: 0xFFFF_FFFF,
            col_filter: 0xFFFF_FFFF,
            sol_membership: 0xFFFF_FFFF,
            sol_filter: 0xFFFF_FFFF,
            active_events: 0,
            one_way_normal: None,
            conveyor_speed: 0.0,
            enabled: true,
        }
    }
}

#[derive(Clone, Copy, Debug)]
struct LiteCharacter {
    up: [f32; 2],
    up_explicit: bool,
    grounded: bool,
    sliding: bool,
    apply_impulses: bool,
    follow_platform: bool,
    mass: f32,
    last_ground: Option<(u32, [f32; 2])>,
    pending_dx: f32,
    pending_dy: f32,
}

struct LiteEntry {
    id: u32,
    body: Option<LiteBody>,
    col: Option<LiteCollider>,
    ch: Option<LiteCharacter>,
}

#[derive(Clone, Copy)]
struct PairState {
    a: u32,
    b: u32,
    is_sensor: bool,
    one_way_skip: bool,
}

#[derive(Clone, Copy)]
struct Contact {
    normal: [f32; 2], // points from A to B
    depth: f32,
    point: [f32; 2],
}

const GRID_BUCKETS: usize = 512;
const GRID_EMPTY: u32 = u32::MAX;
const CELL_SIZE: f32 = 4.0;

pub struct PhysicsLiteWorld {
    pub gravity: [f32; 2],
    pub units_per_meter: f32,
    pub dt: f32,
    pub tick_counter: u32,
    /// Single deterministic entity table kept sorted by `id`.
    entries: Vec<LiteEntry>,
    active_pairs: Vec<PairState>,
    new_pairs: Vec<PairState>,
    grid_heads: [u32; GRID_BUCKETS],
    grid_nodes: Vec<(u32, u32)>,
    half_spaces: Vec<u32>,
    candidate_pairs: Vec<(u32, u32)>,
    pub frame_collision_events: Vec<LiteCollisionEvent>,
    pub frame_contact_force_events: Vec<LiteContactForceEvent>,
    pub frame_character_states: Vec<u32>,
    pub frame_detailed_contacts: Vec<HyperionDetailedContact>,
    pub frame_broken_joints: Vec<HyperionBrokenJoint>,
    pub frame_character_details: Vec<HyperionCharacterDetail>,
    pub raycast_result: [f32; 3],
    pub overlap_results: Vec<u32>,
    pub query_buf: Vec<u8>,
}

impl Default for PhysicsLiteWorld {
    fn default() -> Self {
        Self::new()
    }
}

impl PhysicsLiteWorld {
    pub fn new() -> Self {
        Self::with_config(LiteConfig::default())
    }

    pub fn with_config(cfg: LiteConfig) -> Self {
        Self {
            gravity: cfg.gravity,
            units_per_meter: cfg.units_per_meter,
            dt: crate::protocol_gen::FIXED_DT,
            tick_counter: 0,
            entries: Vec::new(),
            active_pairs: Vec::new(),
            new_pairs: Vec::new(),
            grid_heads: [GRID_EMPTY; GRID_BUCKETS],
            grid_nodes: Vec::new(),
            half_spaces: Vec::new(),
            candidate_pairs: Vec::new(),
            frame_collision_events: Vec::new(),
            frame_contact_force_events: Vec::new(),
            frame_character_states: Vec::new(),
            frame_detailed_contacts: Vec::new(),
            frame_broken_joints: Vec::new(),
            frame_character_details: Vec::new(),
            raycast_result: [0.0; 3],
            overlap_results: Vec::new(),
            query_buf: Vec::new(),
        }
    }

    #[inline]
    fn find_idx(&self, id: u32) -> Option<usize> {
        self.entries.binary_search_by_key(&id, |e| e.id).ok()
    }

    fn get_or_insert_idx(&mut self, id: u32) -> usize {
        match self.entries.binary_search_by_key(&id, |e| e.id) {
            Ok(i) => i,
            Err(i) => {
                self.entries.insert(
                    i,
                    LiteEntry {
                        id,
                        body: None,
                        col: None,
                        ch: None,
                    },
                );
                i
            }
        }
    }

    #[inline]
    fn find_pair(pairs: &[PairState], a: u32, b: u32) -> Option<usize> {
        pairs.binary_search_by_key(&(a, b), |p| (p.a, p.b)).ok()
    }

    pub fn body_count(&self) -> u32 {
        let mut n = 0u32;
        for e in &self.entries {
            if e.body.is_some() {
                n += 1;
            }
        }
        n
    }

    pub fn clear_frame_events(&mut self) {
        self.frame_collision_events.clear();
        self.frame_contact_force_events.clear();
        self.frame_detailed_contacts.clear();
        self.frame_broken_joints.clear();
        self.frame_character_details.clear();
    }

    pub fn default_character_up(&self) -> [f32; 2] {
        let [gx, gy] = self.gravity;
        let len = (gx * gx + gy * gy).sqrt();
        if !len.is_finite() || len <= f32::EPSILON {
            [0.0, 1.0]
        } else {
            [-gx / len, -gy / len]
        }
    }

    pub fn set_gravity(&mut self, gx: f32, gy: f32) {
        if !(gx.is_finite() && gy.is_finite()) {
            return;
        }
        self.gravity = [gx, gy];
        let up = self.default_character_up();
        for e in &mut self.entries {
            if let Some(b) = e.body.as_mut()
                && b.body_type == 0
            {
                b.sleeping = false;
            }
            if let Some(c) = e.ch.as_mut()
                && !c.up_explicit
            {
                c.up = up;
            }
        }
    }

    pub fn character_grounded(&self, entity_id: u32) -> u8 {
        self.find_idx(entity_id)
            .and_then(|i| self.entries[i].ch.as_ref())
            .map(|c| u8::from(c.grounded))
            .unwrap_or(255)
    }

    pub fn character_sliding(&self, entity_id: u32) -> u8 {
        self.find_idx(entity_id)
            .and_then(|i| self.entries[i].ch.as_ref())
            .map(|c| u8::from(c.sliding))
            .unwrap_or(255)
    }

    pub fn refill_character_states(&mut self) {
        self.frame_character_states.clear();
        for e in &self.entries {
            if let Some(c) = e.ch.as_ref() {
                let bits = u32::from(c.grounded) | (u32::from(c.sliding) << 1);
                self.frame_character_states.push(e.id);
                self.frame_character_states.push(bits);
            }
        }
    }

    pub fn shrink_to_fit(&mut self) {
        self.entries.shrink_to_fit();
        self.grid_nodes.clear();
        self.grid_nodes.shrink_to_fit();
        self.half_spaces.shrink_to_fit();
        self.candidate_pairs.shrink_to_fit();
        self.frame_collision_events.shrink_to_fit();
        self.frame_contact_force_events.shrink_to_fit();
        self.frame_character_states.shrink_to_fit();
        self.frame_detailed_contacts.shrink_to_fit();
        self.frame_broken_joints.shrink_to_fit();
        self.frame_character_details.shrink_to_fit();
        self.overlap_results.shrink_to_fit();
        self.query_buf.shrink_to_fit();
    }

    fn world_pose_of(entry: &LiteEntry) -> Option<([f32; 2], f32)> {
        let col = entry.col.as_ref()?;
        let (bp, br) = entry
            .body
            .as_ref()
            .map(|b| (b.pos, b.rot))
            .unwrap_or(([0.0, 0.0], 0.0));
        let (s, c) = br.sin_cos();
        Some((
            [
                bp[0] + col.offset[0] * c - col.offset[1] * s,
                bp[1] + col.offset[0] * s + col.offset[1] * c,
            ],
            br + col.offset_rot,
        ))
    }

    fn remove_entity(&mut self, id: u32) {
        if let Some(i) = self.find_idx(id) {
            self.entries.remove(i);
        }
        let mut i = 0;
        while i < self.active_pairs.len() {
            let p = self.active_pairs[i];
            if p.a == id || p.b == id {
                self.active_pairs.remove(i);
                self.frame_collision_events.push(LiteCollisionEvent {
                    entity_a: p.a,
                    entity_b: p.b,
                    event_type: 1,
                    is_sensor: u8::from(p.is_sensor),
                    removed: 1,
                    _pad: 0,
                });
                self.frame_detailed_contacts.push(HyperionDetailedContact {
                    entity_a: p.a,
                    entity_b: p.b,
                    tick: self.tick_counter,
                    flags: DETAILED_FLAG_STOPPED
                        | DETAILED_FLAG_REMOVED
                        | if p.is_sensor { DETAILED_FLAG_SENSOR } else { 0 },
                    px: 0.0,
                    py: 0.0,
                    nx: 0.0,
                    ny: 0.0,
                    value: 0.0,
                });
            } else {
                i += 1;
            }
        }
    }

    fn recompute_mass_idx(&mut self, idx: usize) {
        let e = &mut self.entries[idx];
        let (Some(col), Some(b)) = (e.col.as_ref(), e.body.as_mut()) else {
            return;
        };
        let area = match &col.shape {
            LiteShape::Circle { r } => std::f32::consts::PI * r * r,
            LiteShape::Box { hx, hy } => 4.0 * hx * hy,
            LiteShape::Segment { ax, ay, bx, by } => (bx - ax).hypot(by - ay).max(0.1) * 0.1,
            LiteShape::HalfSpace { .. } => 1.0,
            LiteShape::Polygon { pts, len } => polygon_area(&pts[..*len as usize]).max(0.05),
        };
        b.mass = (area * col.density.max(0.0)).max(1e-4);
        b.inertia = (b.mass * 0.5 * area.max(0.1)).max(1e-4);
        b.recompute_inv_mass();
    }

    fn rebuild_grid(&mut self) {
        self.grid_heads.fill(GRID_EMPTY);
        self.grid_nodes.clear();
        self.half_spaces.clear();
        for (idx, e) in self.entries.iter().enumerate() {
            let Some(col) = e.col.as_ref() else { continue };
            if !col.enabled || e.body.as_ref().is_some_and(|b| !b.enabled) {
                continue;
            }
            if matches!(col.shape, LiteShape::HalfSpace { .. }) {
                self.half_spaces.push(idx as u32);
                continue;
            }
            let Some((p, r)) = Self::world_pose_of(e) else { continue };
            let (min_x, min_y, max_x, max_y) = shape_aabb(&col.shape, p, r);
            let gx0 = (min_x / CELL_SIZE).floor() as i32;
            let gy0 = (min_y / CELL_SIZE).floor() as i32;
            let gx1 = (max_x / CELL_SIZE).floor() as i32;
            let gy1 = (max_y / CELL_SIZE).floor() as i32;
            if (gx1 - gx0).saturating_mul(gy1 - gy0) > 64 {
                self.half_spaces.push(idx as u32);
                continue;
            }
            for gx in gx0..=gx1 {
                for gy in gy0..=gy1 {
                    let h = ((gx.wrapping_mul(73856093) ^ gy.wrapping_mul(19349663)) as usize)
                        & (GRID_BUCKETS - 1);
                    let node_idx = self.grid_nodes.len() as u32;
                    self.grid_nodes.push((idx as u32, self.grid_heads[h]));
                    self.grid_heads[h] = node_idx;
                }
            }
        }
    }

    #[inline(never)]
    pub fn step(&mut self, store: &mut HyperionStore, dt: f32) {
        self.dt = dt;
        let tick = self.tick_counter;
        self.tick_counter = self.tick_counter.wrapping_add(1);

        // Sync kinematic-pos from store.
        for e in &mut self.entries {
            if let Some(b) = e.body.as_mut()
                && b.body_type == 2
                && let Some(slot) = store.slot_of(e.id)
            {
                let p = store.pos(slot);
                b.pos = [p[0], p[1]];
                b.rot = slot_angle(store, slot);
            }
        }

        // Step 1: character controller moves.
        self.step_characters(store, dt);

        // Step 2: integrate velocities & positions.
        let [gx, gy] = self.gravity;
        for e in &mut self.entries {
            let Some(b) = e.body.as_mut() else { continue };
            if !b.enabled || b.sleeping {
                continue;
            }
            if b.body_type == 0 {
                let im = b.eff_inv_mass();
                let ii = b.eff_inv_inertia();
                b.linvel[0] += (gx * b.gravity_scale + b.force[0] * im[0]) * dt;
                b.linvel[1] += (gy * b.gravity_scale + b.force[1] * im[1]) * dt;
                b.angvel += b.torque * ii * dt;
                let ld = (1.0 - b.linear_damping * dt).max(0.0);
                let ad = (1.0 - b.angular_damping * dt).max(0.0);
                b.linvel[0] *= ld;
                b.linvel[1] *= ld;
                b.angvel *= ad;
                if b.locked_axes & 1 != 0 {
                    b.linvel[0] = 0.0;
                }
                if b.locked_axes & 2 != 0 {
                    b.linvel[1] = 0.0;
                }
                if b.locked_axes & 4 != 0 {
                    b.angvel = 0.0;
                }
                b.pos[0] += b.linvel[0] * dt;
                b.pos[1] += b.linvel[1] * dt;
                b.rot += b.angvel * dt;
                b.force = [0.0; 2];
                b.torque = 0.0;
            } else if b.body_type == 3 {
                b.pos[0] += b.linvel[0] * dt;
                b.pos[1] += b.linvel[1] * dt;
                b.rot += b.angvel * dt;
            }
        }

        // Step 3: broad-phase spatial hash candidate pairs.
        self.rebuild_grid();
        self.candidate_pairs.clear();
        for b in 0..GRID_BUCKETS {
            let mut ni = self.grid_heads[b];
            while ni != GRID_EMPTY {
                let (ia, next_i) = self.grid_nodes[ni as usize];
                let mut nj = next_i;
                while nj != GRID_EMPTY {
                    let (ib, next_j) = self.grid_nodes[nj as usize];
                    if ia != ib {
                        self.candidate_pairs.push((ia.min(ib), ia.max(ib)));
                    }
                    nj = next_j;
                }
                ni = next_i;
            }
        }
        let n_entries = self.entries.len() as u32;
        for &hs in &self.half_spaces {
            for j in 0..n_entries {
                if hs != j && self.entries[j as usize].col.is_some() {
                    self.candidate_pairs.push((hs.min(j), hs.max(j)));
                }
            }
        }
        self.candidate_pairs.sort_unstable();
        self.candidate_pairs.dedup();

        // Step 4: narrow-phase SAT + impulse/conveyor/one-way resolution.
        self.new_pairs.clear();
        let mut emitted_detailed = false;
        for pi in 0..self.candidate_pairs.len() {
            let (ia, ib) = self.candidate_pairs[pi];
            let (ia, ib) = (ia as usize, ib as usize);
            let ea_id = self.entries[ia].id;
            let eb_id = self.entries[ib].id;
            let (Some(ca), Some(cb)) = (self.entries[ia].col.as_ref(), self.entries[ib].col.as_ref()) else {
                continue;
            };
            if !ca.enabled || !cb.enabled {
                continue;
            }
            if !groups32_interact(ca.col_membership, ca.col_filter, cb.col_membership, cb.col_filter) {
                continue;
            }
            let bt_a = self.entries[ia].body.as_ref().map(|b| b.body_type).unwrap_or(1);
            let bt_b = self.entries[ib].body.as_ref().map(|b| b.body_type).unwrap_or(1);
            if bt_a != 0 && bt_b != 0 && !(ca.is_sensor || cb.is_sensor) {
                continue;
            }
            let Some((pa, ra)) = Self::world_pose_of(&self.entries[ia]) else { continue };
            let Some((pb, rb)) = Self::world_pose_of(&self.entries[ib]) else { continue };
            let Some(contact) = test_shapes(&ca.shape, pa, ra, &cb.shape, pb, rb) else {
                continue;
            };
            let is_sensor = ca.is_sensor || cb.is_sensor;
            let emit_col = (ca.active_events | cb.active_events) & 0x01 != 0;
            let emit_force = (ca.active_events | cb.active_events) & 0x02 != 0;
            let prev = Self::find_pair(&self.active_pairs, ea_id, eb_id).map(|k| self.active_pairs[k]);
            let is_new = prev.is_none();
            let mut one_way_skip = prev.is_some_and(|p| p.one_way_skip);

            if is_new && emit_col {
                self.frame_collision_events.push(LiteCollisionEvent {
                    entity_a: ea_id,
                    entity_b: eb_id,
                    event_type: 0,
                    is_sensor: u8::from(is_sensor),
                    removed: 0,
                    _pad: 0,
                });
                self.frame_detailed_contacts.push(HyperionDetailedContact {
                    entity_a: ea_id,
                    entity_b: eb_id,
                    tick,
                    flags: DETAILED_FLAG_STARTED | if is_sensor { DETAILED_FLAG_SENSOR } else { 0 },
                    px: contact.point[0],
                    py: contact.point[1],
                    nx: contact.normal[0],
                    ny: contact.normal[1],
                    value: -contact.depth,
                });
                emitted_detailed = true;
            }

            let mut block = false;
            if !is_sensor {
                if !groups32_interact(ca.sol_membership, ca.sol_filter, cb.sol_membership, cb.sol_filter) {
                    block = true;
                } else if let Some([nx, ny]) = ca.one_way_normal {
                    if one_way_skip || contact.normal[0] * nx + contact.normal[1] * ny < 0.2 {
                        one_way_skip = true;
                        block = true;
                    }
                } else if let Some([nx, ny]) = cb.one_way_normal
                    && (one_way_skip || -contact.normal[0] * nx - contact.normal[1] * ny < 0.2)
                {
                    one_way_skip = true;
                    block = true;
                }
            }

            self.new_pairs.push(PairState {
                a: ea_id,
                b: eb_id,
                is_sensor,
                one_way_skip,
            });
            if is_sensor || block {
                continue;
            }

            let fric = (ca.friction * cb.friction).sqrt().max(0.0);
            let rest = ca.restitution.max(cb.restitution).clamp(0.0, 1.0);
            let conveyor = ca.conveyor_speed + cb.conveyor_speed;
            let j_mag = self.resolve_contact(ia, ib, contact, fric, rest, conveyor);
            if emit_force && j_mag > 0.0 && dt > 0.0 {
                let f_mag = j_mag / dt;
                self.frame_contact_force_events.push(LiteContactForceEvent {
                    entity_a: ea_id,
                    entity_b: eb_id,
                    total_force_magnitude: f_mag,
                    max_force_direction_x: contact.normal[0],
                    max_force_direction_y: contact.normal[1],
                });
                self.frame_detailed_contacts.push(HyperionDetailedContact {
                    entity_a: ea_id,
                    entity_b: eb_id,
                    tick,
                    flags: DETAILED_FLAG_FORCE,
                    px: contact.point[0],
                    py: contact.point[1],
                    nx: contact.normal[0],
                    ny: contact.normal[1],
                    value: f_mag,
                });
                emitted_detailed = true;
            }
        }

        // Emit Stopped events for separated pairs.
        for p in &self.active_pairs {
            if Self::find_pair(&self.new_pairs, p.a, p.b).is_some() {
                continue;
            }
            let ev_a = self.find_idx(p.a).and_then(|i| self.entries[i].col.as_ref()).map(|c| c.active_events).unwrap_or(0);
            let ev_b = self.find_idx(p.b).and_then(|i| self.entries[i].col.as_ref()).map(|c| c.active_events).unwrap_or(0);
            if (ev_a | ev_b) & 0x01 != 0 {
                self.frame_collision_events.push(LiteCollisionEvent {
                    entity_a: p.a,
                    entity_b: p.b,
                    event_type: 1,
                    is_sensor: u8::from(p.is_sensor),
                    removed: 0,
                    _pad: 0,
                });
                self.frame_detailed_contacts.push(HyperionDetailedContact {
                    entity_a: p.a,
                    entity_b: p.b,
                    tick,
                    flags: DETAILED_FLAG_STOPPED | if p.is_sensor { DETAILED_FLAG_SENSOR } else { 0 },
                    px: 0.0,
                    py: 0.0,
                    nx: 0.0,
                    ny: 0.0,
                    value: 0.0,
                });
                emitted_detailed = true;
            }
        }
        if emitted_detailed {
            self.frame_detailed_contacts.push(HyperionDetailedContact {
                entity_a: 0,
                entity_b: 0,
                tick,
                flags: DETAILED_FLAG_TICK_DELIMITER,
                px: 0.0,
                py: 0.0,
                nx: 0.0,
                ny: 0.0,
                value: 0.0,
            });
        }
        std::mem::swap(&mut self.active_pairs, &mut self.new_pairs);

        // Sync dynamic & kinematic-vel back to store.
        for e in &self.entries {
            if let Some(b) = e.body.as_ref()
                && (b.body_type == 0 || b.body_type == 3)
                && b.enabled
                && !b.sleeping
                && let Some(slot) = store.slot_of(e.id)
            {
                write_slot_pose(store, slot, b.pos[0], b.pos[1], b.rot);
            }
        }
    }

    fn resolve_contact(
        &mut self,
        ia: usize,
        ib: usize,
        c: Contact,
        friction: f32,
        restitution: f32,
        conveyor: f32,
    ) -> f32 {
        let (Some(ba), Some(bb)) = (self.entries[ia].body, self.entries[ib].body) else {
            return 0.0;
        };
        let mut im_a = ba.eff_inv_mass();
        let mut im_b = bb.eff_inv_mass();
        if ba.dominance > bb.dominance {
            im_a = [0.0, 0.0];
        } else if bb.dominance > ba.dominance {
            im_b = [0.0, 0.0];
        }
        let inv_sum_n = (im_a[0] + im_b[0]) * c.normal[0] * c.normal[0]
            + (im_a[1] + im_b[1]) * c.normal[1] * c.normal[1];
        if inv_sum_n <= 1e-8 {
            return 0.0;
        }
        let corr = (c.depth - 0.005).max(0.0) * 0.8 / inv_sum_n;
        let rvx = bb.linvel[0] - ba.linvel[0];
        let rvy = bb.linvel[1] - ba.linvel[1];
        let vn = rvx * c.normal[0] + rvy * c.normal[1];
        let j = if vn < 0.0 {
            -(1.0 + restitution) * vn / inv_sum_n
        } else {
            0.0
        };
        let tx = c.normal[1];
        let ty = -c.normal[0];
        let vt = rvx * tx + rvy * ty - conveyor;
        let inv_sum_t = (im_a[0] + im_b[0]) * tx * tx + (im_a[1] + im_b[1]) * ty * ty;
        let jt = if inv_sum_t > 1e-8 {
            let max_f = friction * j.max(0.5);
            (-vt / inv_sum_t).clamp(-max_f, max_f)
        } else {
            0.0
        };

        if let Some(ba) = self.entries[ia].body.as_mut() {
            ba.pos[0] -= c.normal[0] * corr * im_a[0];
            ba.pos[1] -= c.normal[1] * corr * im_a[1];
            ba.linvel[0] -= (j * c.normal[0] + jt * tx) * im_a[0];
            ba.linvel[1] -= (j * c.normal[1] + jt * ty) * im_a[1];
        }
        if let Some(bb) = self.entries[ib].body.as_mut() {
            bb.pos[0] += c.normal[0] * corr * im_b[0];
            bb.pos[1] += c.normal[1] * corr * im_b[1];
            bb.linvel[0] += (j * c.normal[0] + jt * tx) * im_b[0];
            bb.linvel[1] += (j * c.normal[1] + jt * ty) * im_b[1];
        }
        j
    }

    fn step_characters(&mut self, store: &mut HyperionStore, dt: f32) {
        let n = self.entries.len();
        for ci in 0..n {
            let Some(c) = self.entries[ci].ch else { continue };
            let (dx, dy) = (c.pending_dx, c.pending_dy);
            if let Some(cm) = self.entries[ci].ch.as_mut() {
                cm.pending_dx = 0.0;
                cm.pending_dy = 0.0;
            }
            let cid = self.entries[ci].id;
            let Some(col) = self.entries[ci].col.clone() else { continue };
            let Some((start_p, rot)) = Self::world_pose_of(&self.entries[ci]) else { continue };
            let mut target = [start_p[0] + dx, start_p[1] + dy];
            if c.follow_platform
                && let Some((gid, prev)) = c.last_ground
                && let Some(gi) = self.find_idx(gid)
                && let Some(gb) = self.entries[gi].body
            {
                target[0] += gb.pos[0] - prev[0];
                target[1] += gb.pos[1] - prev[1];
            }
            let mut grounded = false;
            let mut new_ground = None;
            let mut hits = 0u32;
            for _ in 0..3 {
                for oi in 0..n {
                    if oi == ci {
                        continue;
                    }
                    let Some(oc) = self.entries[oi].col.as_ref() else { continue };
                    if !oc.enabled || oc.is_sensor {
                        continue;
                    }
                    if !groups32_interact(col.col_membership, col.col_filter, oc.col_membership, oc.col_filter) {
                        continue;
                    }
                    let Some((op, orot)) = Self::world_pose_of(&self.entries[oi]) else { continue };
                    if let Some(contact) = test_shapes(&oc.shape, op, orot, &col.shape, target, rot) {
                        hits += 1;
                        target[0] += contact.normal[0] * contact.depth;
                        target[1] += contact.normal[1] * contact.depth;
                        if contact.normal[0] * c.up[0] + contact.normal[1] * c.up[1] > 0.5 {
                            grounded = true;
                            if c.follow_platform
                                && let Some(ob) = self.entries[oi].body
                                && (ob.body_type == 2 || ob.body_type == 3)
                            {
                                new_ground = Some((self.entries[oi].id, ob.pos));
                            }
                        }
                        if c.apply_impulses
                            && dt > 0.0
                            && let Some(ob) = self.entries[oi].body.as_mut()
                            && ob.body_type == 0
                        {
                            ob.sleeping = false;
                            let im = ob.eff_inv_mass();
                            let push = (c.mass * 0.2).max(1.0);
                            ob.linvel[0] -= contact.normal[0] * push * im[0];
                            ob.linvel[1] -= contact.normal[1] * push * im[1];
                        }
                    }
                }
            }
            let mx = target[0] - start_p[0];
            let my = target[1] - start_p[1];
            if let Some(b) = self.entries[ci].body.as_mut() {
                b.pos[0] += mx;
                b.pos[1] += my;
                if let Some(slot) = store.slot_of(cid) {
                    write_slot_pose(store, slot, b.pos[0], b.pos[1], b.rot);
                }
            }
            if let Some(cm) = self.entries[ci].ch.as_mut() {
                cm.grounded = grounded;
                cm.last_ground = new_ground;
            }
            self.frame_character_details.push(HyperionCharacterDetail {
                entity_id: cid,
                dx: mx,
                dy: my,
                collision_count: hits,
            });
        }
    }

    // ── Query filter & spatial query parity ──────────────────────────────────

    fn passes_filter(e: &LiteEntry, col: &LiteCollider, flags: u32, groups: u32, exclude: u32) -> bool {
        if !col.enabled {
            return false;
        }
        if flags & QUERY_FLAG_EXCLUDE_SENSORS != 0 && col.is_sensor {
            return false;
        }
        if flags & QUERY_FLAG_USE_EXCLUDE != 0 && e.id == exclude {
            return false;
        }
        if flags & QUERY_FLAG_USE_GROUPS != 0
            && !groups32_interact(groups & 0xFFFF, (groups >> 16) & 0xFFFF, col.col_membership, col.col_filter)
        {
            return false;
        }
        let bt = e.body.as_ref().map(|b| b.body_type).unwrap_or(1);
        if (flags & QUERY_FLAG_EXCLUDE_FIXED != 0 && bt == 1)
            || (flags & QUERY_FLAG_EXCLUDE_DYNAMIC != 0 && bt == 0)
            || (flags & QUERY_FLAG_EXCLUDE_KINEMATIC != 0 && (bt == 2 || bt == 3))
        {
            return false;
        }
        true
    }

    pub fn body_state(&mut self, id: u32) -> u32 {
        self.query_buf.clear();
        let Some(b) = self.find_idx(id).and_then(|i| self.entries[i].body) else {
            return 0;
        };
        let vals = [
            b.linvel[0],
            b.linvel[1],
            b.angvel,
            b.mass + b.extra_mass,
            b.inertia + b.extra_inertia,
            if b.sleeping { 1.0 } else { 0.0 },
            if b.enabled { 1.0 } else { 0.0 },
            b.body_type as f32,
        ];
        for v in vals {
            self.query_buf.extend_from_slice(&v.to_le_bytes());
        }
        1
    }

    #[allow(clippy::too_many_arguments)]
    pub fn raycast(&mut self, ox: f32, oy: f32, dx: f32, dy: f32, max_toi: f32, flags: u32, groups: u32, exclude: u32) -> i32 {
        if self.raycast_all(ox, oy, dx, dy, max_toi, flags, groups, exclude) == 0 {
            return -1;
        }
        let id = u32::from_le_bytes(self.query_buf[0..4].try_into().unwrap());
        self.raycast_result = [
            f32::from_le_bytes(self.query_buf[4..8].try_into().unwrap()),
            f32::from_le_bytes(self.query_buf[8..12].try_into().unwrap()),
            f32::from_le_bytes(self.query_buf[12..16].try_into().unwrap()),
        ];
        id as i32
    }

    #[allow(clippy::too_many_arguments)]
    pub fn raycast_all(&mut self, ox: f32, oy: f32, dx: f32, dy: f32, max_toi: f32, flags: u32, groups: u32, exclude: u32) -> u32 {
        self.query_buf.clear();
        let len = (dx * dx + dy * dy).sqrt();
        if !(ox.is_finite() && oy.is_finite() && len.is_finite() && len > f32::EPSILON && max_toi.is_finite() && max_toi >= 0.0) {
            return 0;
        }
        let dir = [dx / len, dy / len];
        let mut hits: Vec<(u32, f32, [f32; 2])> = Vec::new();
        for e in &self.entries {
            let Some(col) = e.col.as_ref() else { continue };
            if !Self::passes_filter(e, col, flags, groups, exclude) {
                continue;
            }
            let Some((p, r)) = Self::world_pose_of(e) else { continue };
            if let Some((toi, n)) = raycast_shape(&col.shape, p, r, [ox, oy], dir, max_toi) {
                hits.push((e.id, toi, n));
            }
        }
        hits.sort_by(|a, b| a.1.total_cmp(&b.1).then_with(|| a.0.cmp(&b.0)));
        for (id, toi, n) in &hits {
            self.query_buf.extend_from_slice(&id.to_le_bytes());
            self.query_buf.extend_from_slice(&toi.to_le_bytes());
            self.query_buf.extend_from_slice(&n[0].to_le_bytes());
            self.query_buf.extend_from_slice(&n[1].to_le_bytes());
        }
        hits.len() as u32
    }

    #[allow(clippy::too_many_arguments)]
    pub fn overlap_aabb(&mut self, min_x: f32, min_y: f32, max_x: f32, max_y: f32, flags: u32, groups: u32, exclude: u32) -> u32 {
        self.overlap_results.clear();
        if !(min_x.is_finite() && min_y.is_finite() && max_x.is_finite() && max_y.is_finite() && min_x <= max_x && min_y <= max_y) {
            return 0;
        }
        for e in &self.entries {
            let Some(col) = e.col.as_ref() else { continue };
            if !Self::passes_filter(e, col, flags, groups, exclude) {
                continue;
            }
            let Some((p, r)) = Self::world_pose_of(e) else { continue };
            let (ax0, ay0, ax1, ay1) = shape_aabb(&col.shape, p, r);
            if ax1 >= min_x && ax0 <= max_x && ay1 >= min_y && ay0 <= max_y {
                self.overlap_results.push(e.id);
            }
        }
        self.overlap_results.len() as u32
    }

    pub fn overlap_circle(&mut self, cx: f32, cy: f32, radius: f32, flags: u32, groups: u32, exclude: u32) -> u32 {
        self.overlap_results.clear();
        if !(cx.is_finite() && cy.is_finite() && radius.is_finite() && radius > 0.0) {
            return 0;
        }
        let test = LiteShape::Circle { r: radius };
        for e in &self.entries {
            let Some(col) = e.col.as_ref() else { continue };
            if !Self::passes_filter(e, col, flags, groups, exclude) {
                continue;
            }
            let Some((p, r)) = Self::world_pose_of(e) else { continue };
            if test_shapes(&test, [cx, cy], 0.0, &col.shape, p, r).is_some() {
                self.overlap_results.push(e.id);
            }
        }
        self.overlap_results.len() as u32
    }

    #[allow(clippy::too_many_arguments)]
    pub fn overlap_shape(&mut self, kind: u8, px: f32, py: f32, rot: f32, p0: f32, p1: f32, flags: u32, groups: u32, exclude: u32) -> u32 {
        self.query_buf.clear();
        let Some(test) = build_lite_shape(kind, p0, p1, &[]) else {
            return 0;
        };
        let mut count = 0u32;
        for e in &self.entries {
            let Some(col) = e.col.as_ref() else { continue };
            if !Self::passes_filter(e, col, flags, groups, exclude) {
                continue;
            }
            let Some((p, r)) = Self::world_pose_of(e) else { continue };
            if test_shapes(&test, [px, py], rot, &col.shape, p, r).is_some() {
                self.query_buf.extend_from_slice(&e.id.to_le_bytes());
                count += 1;
            }
        }
        count
    }

    #[allow(clippy::too_many_arguments)]
    pub fn cast_shape(&mut self, kind: u8, px: f32, py: f32, rot: f32, p0: f32, p1: f32, vx: f32, vy: f32, max_toi: f32, flags: u32, groups: u32, exclude: u32) -> i32 {
        self.query_buf.clear();
        let Some(test) = build_lite_shape(kind, p0, p1, &[]) else {
            return -1;
        };
        if !(max_toi.is_finite() && max_toi >= 0.0 && vx.is_finite() && vy.is_finite()) {
            return -1;
        }
        for step in 0..=32u32 {
            let toi = max_toi * (step as f32 / 32.0);
            let pos = [px + vx * toi, py + vy * toi];
            for e in &self.entries {
                let Some(col) = e.col.as_ref() else { continue };
                if !Self::passes_filter(e, col, flags, groups, exclude) {
                    continue;
                }
                let Some((p, r)) = Self::world_pose_of(e) else { continue };
                if let Some(c) = test_shapes(&test, pos, rot, &col.shape, p, r) {
                    for v in [toi, c.point[0], c.point[1], c.point[0], c.point[1], -c.normal[0], -c.normal[1]] {
                        self.query_buf.extend_from_slice(&v.to_le_bytes());
                    }
                    return e.id as i32;
                }
            }
        }
        -1
    }

    pub fn project_point(&mut self, x: f32, y: f32, solid: bool, flags: u32, groups: u32, exclude: u32) -> i32 {
        self.closest_point(x, y, solid, false, flags, groups, exclude)
    }

    pub fn distance(&mut self, x: f32, y: f32, flags: u32, groups: u32, exclude: u32) -> i32 {
        self.closest_point(x, y, false, true, flags, groups, exclude)
    }

    #[allow(clippy::too_many_arguments)]
    fn closest_point(&mut self, x: f32, y: f32, solid: bool, signed_fmt: bool, flags: u32, groups: u32, exclude: u32) -> i32 {
        self.query_buf.clear();
        if !(x.is_finite() && y.is_finite()) {
            return -1;
        }
        let mut best: Option<(u32, f32, [f32; 2], bool)> = None;
        for e in &self.entries {
            let Some(col) = e.col.as_ref() else { continue };
            if !Self::passes_filter(e, col, flags, groups, exclude) {
                continue;
            }
            let Some((p, r)) = Self::world_pose_of(e) else { continue };
            let (cp, inside, dist) = project_point_shape(&col.shape, p, r, [x, y], solid);
            if best.is_none_or(|b| dist < b.1) {
                best = Some((e.id, dist, cp, inside));
            }
        }
        let Some((id, dist, cp, inside)) = best else { return -1 };
        if signed_fmt {
            let d = if inside { -dist } else { dist };
            self.query_buf.extend_from_slice(&d.to_le_bytes());
            self.query_buf.extend_from_slice(&cp[0].to_le_bytes());
            self.query_buf.extend_from_slice(&cp[1].to_le_bytes());
            self.query_buf.extend_from_slice(&u32::from(inside).to_le_bytes());
        } else {
            self.query_buf.extend_from_slice(&cp[0].to_le_bytes());
            self.query_buf.extend_from_slice(&cp[1].to_le_bytes());
            self.query_buf.extend_from_slice(&u32::from(inside).to_le_bytes());
            self.query_buf.extend_from_slice(&dist.to_le_bytes());
        }
        id as i32
    }

    pub fn query_point(&mut self, x: f32, y: f32, flags: u32, groups: u32, exclude: u32) -> u32 {
        self.query_buf.clear();
        if !(x.is_finite() && y.is_finite()) {
            return 0;
        }
        let mut count = 0u32;
        for e in &self.entries {
            let Some(col) = e.col.as_ref() else { continue };
            if !Self::passes_filter(e, col, flags, groups, exclude) {
                continue;
            }
            let Some((p, r)) = Self::world_pose_of(e) else { continue };
            let (_, inside, _) = project_point_shape(&col.shape, p, r, [x, y], true);
            if inside {
                self.query_buf.extend_from_slice(&e.id.to_le_bytes());
                count += 1;
            }
        }
        count
    }
}

// ── Command routing ─────────────────────────────────────────────────────────

#[inline(never)]
pub fn process_commands_with_lite(
    commands: &[Command],
    extras: &[Vec<u8>],
    store: &mut HyperionStore,
    physics: &mut PhysicsLiteWorld,
) {
    for (i, cmd) in commands.iter().enumerate() {
        let extra = extras.get(i).map(|v| v.as_slice()).unwrap_or(&[]);
        let id = cmd.entity_id;
        match cmd.cmd_type {
            CommandType::SpawnEntity => {
                if store.entity_map.contains(id) {
                    physics.remove_entity(id);
                }
                crate::command_processor::apply_core_command(cmd, store);
            }
            CommandType::DespawnEntity => {
                if store.entity_map.contains(id) {
                    physics.remove_entity(id);
                    crate::command_processor::apply_core_command(cmd, store);
                }
            }
            CommandType::DespawnRecursive => {
                if store.entity_map.contains(id) {
                    for sid in store.collect_subtree_ext(id) {
                        physics.remove_entity(sid);
                    }
                    store.despawn_recursive(id);
                }
            }
            CommandType::CreateRigidBody => {
                if let Some(slot) = store.slot_of(id) {
                    let p = store.pos(slot);
                    let r = slot_angle(store, slot);
                    let idx = physics.get_or_insert_idx(id);
                    physics.entries[idx].body = Some(LiteBody::new(cmd.payload[0], [p[0], p[1]], r));
                    physics.recompute_mass_idx(idx);
                    store.set_physics_controlled(slot, true);
                }
            }
            CommandType::DestroyRigidBody => {
                if let Some(slot) = store.slot_of(id) {
                    if let Some(idx) = physics.find_idx(id) {
                        physics.entries[idx].body = None;
                    }
                    store.set_physics_controlled(slot, false);
                }
            }
            CommandType::CreateCollider => {
                if let Some(shape) = build_lite_shape(cmd.payload[0], rf32(&cmd.payload, 1), rf32(&cmd.payload, 5), &[]) {
                    let idx = physics.get_or_insert_idx(id);
                    physics.entries[idx].col = Some(LiteCollider { shape, ..Default::default() });
                    physics.recompute_mass_idx(idx);
                }
            }
            CommandType::CreateSegmentCollider => {
                let shape = LiteShape::Segment {
                    ax: rf32(&cmd.payload, 0),
                    ay: rf32(&cmd.payload, 4),
                    bx: rf32(&cmd.payload, 8),
                    by: rf32(&cmd.payload, 12),
                };
                let idx = physics.get_or_insert_idx(id);
                physics.entries[idx].col = Some(LiteCollider { shape, ..Default::default() });
            }
            CommandType::CreateColliderEx => {
                let shape_kind = cmd.payload[0];
                let flags = cmd.payload[1];
                let active_events = cmd.payload[2];
                let is_sensor = cmd.payload[3] != 0;
                let (p0, p1, aux) = (rf32(&cmd.payload, 4), rf32(&cmd.payload, 8), rf32(&cmd.payload, 12));
                if let Some(shape) = build_lite_shape(shape_kind, p0, p1, extra) {
                    let mut col = LiteCollider {
                        shape,
                        active_events,
                        is_sensor,
                        ..Default::default()
                    };
                    if flags & COLLIDER_EX_ONE_WAY != 0 {
                        let (s, c) = aux.sin_cos();
                        col.one_way_normal = Some([c, s]);
                    }
                    if flags & COLLIDER_EX_CONVEYOR != 0 && aux.is_finite() {
                        col.conveyor_speed = aux;
                    }
                    let idx = physics.get_or_insert_idx(id);
                    physics.entries[idx].col = Some(col);
                    physics.recompute_mass_idx(idx);
                }
            }
            CommandType::DestroyCollider => {
                if let Some(idx) = physics.find_idx(id) {
                    physics.entries[idx].col = None;
                }
            }
            CommandType::SetPosition
            | CommandType::SetRotation2D
            | CommandType::SetRotation
            | CommandType::TeleportBody => {
                crate::command_processor::apply_core_command(cmd, store);
                if let Some(idx) = physics.find_idx(id)
                    && let Some(b) = physics.entries[idx].body.as_mut()
                {
                    if cmd.cmd_type == CommandType::TeleportBody {
                        b.pos = [rf32(&cmd.payload, 0), rf32(&cmd.payload, 4)];
                        b.rot = rf32(&cmd.payload, 8);
                        if cmd.payload[12] & 1 != 0 {
                            b.linvel = [0.0; 2];
                            b.angvel = 0.0;
                            b.force = [0.0; 2];
                        }
                        if let Some(slot) = store.slot_of(id) {
                            store.mark_physics_teleport_snap(slot);
                        }
                    } else if let Some(slot) = store.slot_of(id) {
                        let p = store.pos(slot);
                        b.pos = [p[0], p[1]];
                        b.rot = slot_angle(store, slot);
                    }
                    b.sleeping = false;
                }
            }
            CommandType::SetGravity => physics.set_gravity(rf32(&cmd.payload, 0), rf32(&cmd.payload, 4)),
            CommandType::SetGravityScale
            | CommandType::SetLinearDamping
            | CommandType::SetAngularDamping
            | CommandType::SetLinearVelocity
            | CommandType::SetAngularVelocity
            | CommandType::SetLockedAxes
            | CommandType::ApplyForce
            | CommandType::ApplyForceAtPoint
            | CommandType::ApplyImpulse
            | CommandType::ApplyImpulseAtPoint
            | CommandType::ApplyTorque
            | CommandType::AddTorque
            | CommandType::ResetForces
            | CommandType::SetAdditionalMassProperties
            | CommandType::SetBodyFlags => {
                if let Some(idx) = physics.find_idx(id)
                    && let Some(b) = physics.entries[idx].body.as_mut()
                {
                    match cmd.cmd_type {
                        CommandType::SetGravityScale => b.gravity_scale = rf32(&cmd.payload, 0),
                        CommandType::SetLinearDamping => b.linear_damping = rf32(&cmd.payload, 0).max(0.0),
                        CommandType::SetAngularDamping => b.angular_damping = rf32(&cmd.payload, 0).max(0.0),
                        CommandType::SetLinearVelocity => {
                            b.linvel = [rf32(&cmd.payload, 0), rf32(&cmd.payload, 4)];
                            b.sleeping = false;
                        }
                        CommandType::SetAngularVelocity => {
                            b.angvel = rf32(&cmd.payload, 0);
                            b.sleeping = false;
                        }
                        CommandType::SetLockedAxes => b.locked_axes = cmd.payload[0],
                        CommandType::ApplyForce | CommandType::ApplyForceAtPoint => {
                            b.force[0] += rf32(&cmd.payload, 0);
                            b.force[1] += rf32(&cmd.payload, 4);
                            b.sleeping = false;
                        }
                        CommandType::ApplyImpulse | CommandType::ApplyImpulseAtPoint => {
                            let im = b.eff_inv_mass();
                            b.linvel[0] += rf32(&cmd.payload, 0) * im[0];
                            b.linvel[1] += rf32(&cmd.payload, 4) * im[1];
                            b.sleeping = false;
                        }
                        CommandType::ApplyTorque => b.angvel += rf32(&cmd.payload, 0) * b.eff_inv_inertia(),
                        CommandType::AddTorque => b.torque += rf32(&cmd.payload, 0),
                        CommandType::ResetForces => {
                            b.force = [0.0; 2];
                            b.torque = 0.0;
                        }
                        CommandType::SetAdditionalMassProperties => {
                            b.extra_mass = rf32(&cmd.payload, 0).max(0.0);
                            b.extra_inertia = rf32(&cmd.payload, 12).max(0.0);
                            b.recompute_inv_mass();
                        }
                        CommandType::SetBodyFlags => {
                            let b0 = cmd.payload[1];
                            match cmd.payload[0] {
                                0 => b.can_sleep = b0 != 0,
                                1 => b.sleeping = b0 == 0,
                                2 => b.enabled = b0 != 0,
                                3 => b.dominance = b0 as i8,
                                5 if b0 <= 3 => {
                                    b.body_type = b0;
                                    b.recompute_inv_mass();
                                }
                                _ => {}
                            }
                        }
                        _ => {}
                    }
                }
            }
            CommandType::SetColliderSensor
            | CommandType::SetColliderDensity
            | CommandType::SetColliderFriction
            | CommandType::SetColliderRestitution
            | CommandType::SetColliderEvents
            | CommandType::SetCollisionGroups
            | CommandType::SetCollisionGroups32
            | CommandType::SetSolverGroups32
            | CommandType::SetColliderMaterialEx => {
                if let Some(idx) = physics.find_idx(id)
                    && let Some(c) = physics.entries[idx].col.as_mut()
                {
                    let mut recompute_mass = false;
                    match cmd.cmd_type {
                        CommandType::SetColliderSensor => c.is_sensor = cmd.payload[0] != 0,
                        CommandType::SetColliderDensity => {
                            c.density = rf32(&cmd.payload, 0).max(0.0);
                            recompute_mass = true;
                        }
                        CommandType::SetColliderFriction => c.friction = rf32(&cmd.payload, 0).max(0.0),
                        CommandType::SetColliderRestitution => c.restitution = rf32(&cmd.payload, 0).max(0.0),
                        CommandType::SetColliderEvents => c.active_events = cmd.payload[0],
                        CommandType::SetCollisionGroups => {
                            let g = ru32(&cmd.payload, 0);
                            c.col_membership = g & 0xFFFF;
                            c.col_filter = g >> 16;
                        }
                        CommandType::SetCollisionGroups32 => {
                            c.col_membership = ru32(&cmd.payload, 0);
                            c.col_filter = ru32(&cmd.payload, 4);
                        }
                        CommandType::SetSolverGroups32 => {
                            c.sol_membership = ru32(&cmd.payload, 0);
                            c.sol_filter = ru32(&cmd.payload, 4);
                        }
                        CommandType::SetColliderMaterialEx => {
                            let b1 = cmd.payload[1];
                            let (f0, f1, f2) = (rf32(&cmd.payload, 4), rf32(&cmd.payload, 8), rf32(&cmd.payload, 12));
                            match cmd.payload[0] {
                                0 => c.friction = f0.max(0.0),
                                1 => c.restitution = f0.max(0.0),
                                2 => {
                                    c.density = f0.max(0.0);
                                    recompute_mass = true;
                                }
                                3 => c.is_sensor = b1 != 0,
                                4 => {
                                    c.offset = [f0, f1];
                                    c.offset_rot = f2;
                                }
                                7 => c.enabled = b1 != 0,
                                8 => {
                                    let len = (f0 * f0 + f1 * f1).sqrt();
                                    c.one_way_normal = (b1 != 0 && len > 1e-6).then_some([f0 / len, f1 / len]);
                                }
                                9 => c.conveyor_speed = f0,
                                10 => c.active_events = b1,
                                _ => {}
                            }
                        }
                        _ => {}
                    }
                    if recompute_mass {
                        physics.recompute_mass_idx(idx);
                    }
                }
            }
            CommandType::CreateCharacterController => {
                let up = physics.default_character_up();
                let idx = physics.get_or_insert_idx(id);
                physics.entries[idx].ch = Some(LiteCharacter {
                    up,
                    up_explicit: false,
                    grounded: false,
                    sliding: false,
                    apply_impulses: false,
                    follow_platform: false,
                    mass: 1.0,
                    last_ground: None,
                    pending_dx: 0.0,
                    pending_dy: 0.0,
                });
            }
            CommandType::DestroyCharacterController => {
                if let Some(idx) = physics.find_idx(id) {
                    physics.entries[idx].ch = None;
                }
            }
            CommandType::SetCharacterUp => {
                let (ux, uy) = (rf32(&cmd.payload, 0), rf32(&cmd.payload, 4));
                let len = (ux * ux + uy * uy).sqrt();
                if len > 1e-6
                    && let Some(idx) = physics.find_idx(id)
                    && let Some(c) = physics.entries[idx].ch.as_mut()
                {
                    c.up = [ux / len, uy / len];
                    c.up_explicit = true;
                }
            }
            CommandType::SetCharacterConfigEx => {
                if let Some(idx) = physics.find_idx(id)
                    && let Some(c) = physics.entries[idx].ch.as_mut()
                {
                    let f = cmd.payload[0];
                    c.apply_impulses = f & 0x01 != 0;
                    c.follow_platform = f & 0x02 != 0;
                    if f & 0x10 != 0 {
                        c.mass = rf32(&cmd.payload, 8).max(0.01);
                    }
                }
            }
            CommandType::MoveCharacter => {
                if let Some(idx) = physics.find_idx(id)
                    && let Some(c) = physics.entries[idx].ch.as_mut()
                {
                    let (dx, dy) = (rf32(&cmd.payload, 0), rf32(&cmd.payload, 4));
                    if dx.is_finite() && dy.is_finite() {
                        c.pending_dx += dx;
                        c.pending_dy += dy;
                    }
                }
            }
            _ => crate::command_processor::apply_core_command(cmd, store),
        }
    }
}

// ── Geometry helpers (stack-allocated SAT / rays / projection) ──────────────

#[inline]
fn rf32(p: &[u8; 16], off: usize) -> f32 {
    f32::from_le_bytes(p[off..off + 4].try_into().unwrap())
}

#[inline]
fn ru32(p: &[u8; 16], off: usize) -> u32 {
    u32::from_le_bytes(p[off..off + 4].try_into().unwrap())
}

#[inline]
fn write_slot_pose(store: &mut HyperionStore, slot: usize, x: f32, y: f32, angle: f32) {
    let snapped = (store.flags[slot] & crate::store::FLAG_INTERP_SNAP) != 0;
    if store.is_2d(slot) {
        if store.pos[slot][0] != x || store.pos[slot][1] != y || store.rot[slot][0] != angle {
            if !snapped {
                store.record_prev_before_move(slot);
            }
            store.pos[slot][0] = x;
            store.pos[slot][1] = y;
            store.rot[slot][0] = angle;
            if snapped {
                store.snap_interpolation(slot);
            }
            store.dirty_tracker.mark_transform_dirty(slot);
        } else if snapped {
            store.snap_interpolation(slot);
        }
    } else {
        let new_q = glam::Quat::from_rotation_z(angle).to_array();
        if store.pos[slot][0] != x || store.pos[slot][1] != y || store.rot[slot] != new_q {
            if !snapped {
                store.record_prev_before_move(slot);
            }
            store.pos[slot][0] = x;
            store.pos[slot][1] = y;
            store.rot[slot] = new_q;
            if snapped {
                store.snap_interpolation(slot);
            }
            store.dirty_tracker.mark_transform_dirty(slot);
        } else if snapped {
            store.snap_interpolation(slot);
        }
    }
}

#[inline]
fn slot_angle(store: &HyperionStore, slot: usize) -> f32 {
    if store.is_2d(slot) {
        store.rot(slot)[0]
    } else {
        Rotation(glam::Quat::from_array(store.rot(slot)))
            .z_angle()
            .unwrap_or(0.0)
    }
}

fn build_lite_shape(kind: u8, p0: f32, p1: f32, extra: &[u8]) -> Option<LiteShape> {
    match kind {
        SHAPE_CIRCLE => (p0.is_finite() && p0 > 0.0).then_some(LiteShape::Circle { r: p0 }),
        SHAPE_BOX | SHAPE_ROUND_CUBOID => (p0.is_finite() && p1.is_finite() && p0 > 0.0 && p1 > 0.0)
            .then_some(LiteShape::Box { hx: p0 * 0.5, hy: p1 * 0.5 }),
        SHAPE_CAPSULE_Y => (p0.is_finite() && p1.is_finite() && p0 >= 0.0 && p1 > 0.0)
            .then_some(LiteShape::Box { hx: p1, hy: p0 + p1 }),
        SHAPE_CAPSULE_X => (p0.is_finite() && p1.is_finite() && p0 >= 0.0 && p1 > 0.0)
            .then_some(LiteShape::Box { hx: p0 + p1, hy: p1 }),
        SHAPE_SEGMENT => {
            if extra.len() >= 16 {
                let f = |o: usize| f32::from_le_bytes(extra[o..o + 4].try_into().unwrap());
                Some(LiteShape::Segment { ax: f(0), ay: f(4), bx: f(8), by: f(12) })
            } else {
                let hx = p0.abs() * 0.5;
                Some(LiteShape::Segment { ax: -hx, ay: 0.0, bx: hx, by: 0.0 })
            }
        }
        SHAPE_HALF_SPACE => {
            let len = (p0 * p0 + p1 * p1).sqrt();
            (len.is_finite() && len > 1e-6).then_some(LiteShape::HalfSpace { nx: p0 / len, ny: p1 / len })
        }
        SHAPE_CONVEX_POLYGON | SHAPE_ROUND_CONVEX_POLYGON => {
            let slice = if kind == SHAPE_ROUND_CONVEX_POLYGON && extra.len() > 4 {
                &extra[4..]
            } else {
                extra
            };
            let n = (slice.len() / 8).min(MAX_POLY_VERTS);
            if n < 3 {
                return None;
            }
            let mut pts = [[0.0f32; 2]; MAX_POLY_VERTS];
            for (i, pt) in pts.iter_mut().enumerate().take(n) {
                let x = f32::from_le_bytes(slice[i * 8..i * 8 + 4].try_into().unwrap());
                let y = f32::from_le_bytes(slice[i * 8 + 4..i * 8 + 8].try_into().unwrap());
                if !x.is_finite() || !y.is_finite() {
                    return None;
                }
                *pt = [x, y];
            }
            Some(LiteShape::Polygon { pts, len: n as u8 })
        }
        _ => None,
    }
}

#[inline]
fn xform(p: [f32; 2], pos: [f32; 2], rot: f32) -> [f32; 2] {
    let (s, c) = rot.sin_cos();
    [pos[0] + p[0] * c - p[1] * s, pos[1] + p[0] * s + p[1] * c]
}

fn fill_poly(s: &LiteShape, pos: [f32; 2], rot: f32) -> PolyBuf {
    let mut out = PolyBuf { pts: [[0.0; 2]; MAX_POLY_VERTS], len: 0 };
    match s {
        LiteShape::Box { hx, hy } => {
            out.pts[0] = xform([*hx, *hy], pos, rot);
            out.pts[1] = xform([-*hx, *hy], pos, rot);
            out.pts[2] = xform([-*hx, -*hy], pos, rot);
            out.pts[3] = xform([*hx, -*hy], pos, rot);
            out.len = 4;
        }
        LiteShape::Polygon { pts, len } => {
            let n = *len as usize;
            for (i, pt) in pts.iter().enumerate().take(n) {
                out.pts[i] = xform(*pt, pos, rot);
            }
            out.len = n;
        }
        _ => {}
    }
    out
}

fn polygon_area(v: &[[f32; 2]]) -> f32 {
    let mut sum = 0.0;
    for i in 0..v.len() {
        let a = v[i];
        let b = v[(i + 1) % v.len()];
        sum += a[0] * b[1] - b[0] * a[1];
    }
    sum.abs() * 0.5
}

fn shape_aabb(s: &LiteShape, pos: [f32; 2], rot: f32) -> (f32, f32, f32, f32) {
    match s {
        LiteShape::Circle { r } => (pos[0] - r, pos[1] - r, pos[0] + r, pos[1] + r),
        LiteShape::Box { hx, hy } => {
            let (si, co) = rot.sin_cos();
            let ex = hx.abs() * co.abs() + hy.abs() * si.abs();
            let ey = hx.abs() * si.abs() + hy.abs() * co.abs();
            (pos[0] - ex, pos[1] - ey, pos[0] + ex, pos[1] + ey)
        }
        LiteShape::Segment { ax, ay, bx, by } => {
            let a = xform([*ax, *ay], pos, rot);
            let b = xform([*bx, *by], pos, rot);
            (a[0].min(b[0]), a[1].min(b[1]), a[0].max(b[0]), a[1].max(b[1]))
        }
        LiteShape::HalfSpace { .. } => (-1e6, -1e6, 1e6, 1e6),
        LiteShape::Polygon { pts, len } => {
            let (mut min_x, mut min_y) = (f32::INFINITY, f32::INFINITY);
            let (mut max_x, mut max_y) = (f32::NEG_INFINITY, f32::NEG_INFINITY);
            for &v in &pts[..*len as usize] {
                let w = xform(v, pos, rot);
                min_x = min_x.min(w[0]);
                min_y = min_y.min(w[1]);
                max_x = max_x.max(w[0]);
                max_y = max_y.max(w[1]);
            }
            (min_x, min_y, max_x, max_y)
        }
    }
}

fn sat_poly_poly(a: &[[f32; 2]], b: &[[f32; 2]]) -> Option<Contact> {
    if a.len() < 3 || b.len() < 3 {
        return None;
    }
    let mut min_overlap = f32::INFINITY;
    let mut best_axis = [1.0f32, 0.0];
    for poly in [a, b] {
        for i in 0..poly.len() {
            let p0 = poly[i];
            let p1 = poly[(i + 1) % poly.len()];
            let (ex, ey) = (p1[0] - p0[0], p1[1] - p0[1]);
            let len = (ex * ex + ey * ey).sqrt();
            if len <= 1e-6 {
                continue;
            }
            let axis = [-ey / len, ex / len];
            let (mut min_a, mut max_a) = (f32::INFINITY, f32::NEG_INFINITY);
            for v in a {
                let d = v[0] * axis[0] + v[1] * axis[1];
                min_a = min_a.min(d);
                max_a = max_a.max(d);
            }
            let (mut min_b, mut max_b) = (f32::INFINITY, f32::NEG_INFINITY);
            for v in b {
                let d = v[0] * axis[0] + v[1] * axis[1];
                min_b = min_b.min(d);
                max_b = max_b.max(d);
            }
            let overlap = max_a.min(max_b) - min_a.max(min_b);
            if overlap <= 0.0 {
                return None;
            }
            if overlap < min_overlap {
                min_overlap = overlap;
                best_axis = axis;
            }
        }
    }
    let ca = centroid(a);
    let cb = centroid(b);
    if (cb[0] - ca[0]) * best_axis[0] + (cb[1] - ca[1]) * best_axis[1] < 0.0 {
        best_axis = [-best_axis[0], -best_axis[1]];
    }
    Some(Contact {
        normal: best_axis,
        depth: min_overlap,
        point: [(ca[0] + cb[0]) * 0.5, (ca[1] + cb[1]) * 0.5],
    })
}

fn centroid(v: &[[f32; 2]]) -> [f32; 2] {
    let n = v.len().max(1) as f32;
    let (mut sx, mut sy) = (0.0, 0.0);
    for p in v {
        sx += p[0];
        sy += p[1];
    }
    [sx / n, sy / n]
}

#[inline(never)]
fn test_shapes(sa: &LiteShape, pa: [f32; 2], ra: f32, sb: &LiteShape, pb: [f32; 2], rb: f32) -> Option<Contact> {
    match (sa, sb) {
        (LiteShape::Circle { r: r1 }, LiteShape::Circle { r: r2 }) => {
            let (dx, dy) = (pb[0] - pa[0], pb[1] - pa[1]);
            let d2 = dx * dx + dy * dy;
            let rsum = r1 + r2;
            if d2 >= rsum * rsum {
                return None;
            }
            let d = d2.sqrt();
            let n = if d > 1e-6 { [dx / d, dy / d] } else { [0.0, 1.0] };
            Some(Contact { normal: n, depth: rsum - d, point: [pa[0] + n[0] * r1, pa[1] + n[1] * r1] })
        }
        (LiteShape::Circle { r }, LiteShape::Box { hx, hy }) => {
            let (s, c) = (-rb).sin_cos();
            let (rx, ry) = (pa[0] - pb[0], pa[1] - pb[1]);
            let (lx, ly) = (rx * c - ry * s, rx * s + ry * c);
            let (cx, cy) = (lx.clamp(-*hx, *hx), ly.clamp(-*hy, *hy));
            let (dx, dy) = (cx - lx, cy - ly);
            let d2 = dx * dx + dy * dy;
            if d2 > r * r {
                return None;
            }
            let (ln, depth) = if d2 > 1e-8 {
                let d = d2.sqrt();
                ([dx / d, dy / d], r - d)
            } else {
                let (px, py) = (hx - lx.abs(), hy - ly.abs());
                if px < py {
                    ([if lx >= 0.0 { -1.0 } else { 1.0 }, 0.0], px + r)
                } else {
                    ([0.0, if ly >= 0.0 { -1.0 } else { 1.0 }], py + r)
                }
            };
            let (ws, wc) = rb.sin_cos();
            Some(Contact {
                normal: [ln[0] * wc - ln[1] * ws, ln[0] * ws + ln[1] * wc],
                depth,
                point: xform([cx, cy], pb, rb),
            })
        }
        (LiteShape::HalfSpace { nx, ny }, _) => {
            let (s, c) = ra.sin_cos();
            let wn = [nx * c - ny * s, nx * s + ny * c];
            let (min_d, wp) = match sb {
                LiteShape::Circle { r } => (
                    (pb[0] - pa[0]) * wn[0] + (pb[1] - pa[1]) * wn[1] - r,
                    [pb[0] - wn[0] * r, pb[1] - wn[1] * r],
                ),
                LiteShape::Box { .. } | LiteShape::Polygon { .. } => {
                    let poly = fill_poly(sb, pb, rb);
                    let mut md = f32::INFINITY;
                    let mut mp = pb;
                    for &v in poly.as_slice() {
                        let d = (v[0] - pa[0]) * wn[0] + (v[1] - pa[1]) * wn[1];
                        if d < md {
                            md = d;
                            mp = v;
                        }
                    }
                    (md, mp)
                }
                _ => return None,
            };
            (min_d < 0.0).then_some(Contact { normal: wn, depth: -min_d, point: wp })
        }
        (LiteShape::Circle { r }, LiteShape::Polygon { .. }) => {
            let poly = fill_poly(sb, pb, rb);
            let (cp, inside, dist) = project_point_poly(poly.as_slice(), pa, true);
            if inside {
                let (_, _, ed) = project_point_poly(poly.as_slice(), pa, false);
                let (dx, dy) = (cp[0] - pa[0], cp[1] - pa[1]);
                let len = (dx * dx + dy * dy).sqrt().max(1e-6);
                Some(Contact { normal: [dx / len, dy / len], depth: r + ed, point: cp })
            } else if dist < *r {
                let (dx, dy) = (cp[0] - pa[0], cp[1] - pa[1]);
                let n = if dist > 1e-6 { [dx / dist, dy / dist] } else { [0.0, 1.0] };
                Some(Contact { normal: n, depth: r - dist, point: cp })
            } else {
                None
            }
        }
        (LiteShape::Segment { ax, ay, bx, by }, _) => {
            let wa = xform([*ax, *ay], pa, ra);
            let wb = xform([*bx, *by], pa, ra);
            if let LiteShape::Circle { r } = sb {
                let cp = closest_on_segment(wa, wb, pb);
                let (dx, dy) = (pb[0] - cp[0], pb[1] - cp[1]);
                let d = (dx * dx + dy * dy).sqrt();
                (d < *r).then(|| Contact {
                    normal: if d > 1e-6 { [dx / d, dy / d] } else { [0.0, 1.0] },
                    depth: r - d,
                    point: cp,
                })
            } else {
                let poly = fill_poly(sb, pb, rb);
                sat_poly_poly(&[wa, wb, [wb[0], wb[1] - 0.01]], poly.as_slice())
            }
        }
        (LiteShape::Box { .. } | LiteShape::Polygon { .. }, LiteShape::Circle { .. })
        | (_, LiteShape::HalfSpace { .. })
        | (_, LiteShape::Segment { .. }) => {
            test_shapes(sb, pb, rb, sa, pa, ra).map(|mut c| {
                c.normal = [-c.normal[0], -c.normal[1]];
                c
            })
        }
        _ => {
            let va = fill_poly(sa, pa, ra);
            let vb = fill_poly(sb, pb, rb);
            sat_poly_poly(va.as_slice(), vb.as_slice())
        }
    }
}

#[inline]
fn closest_on_segment(a: [f32; 2], b: [f32; 2], p: [f32; 2]) -> [f32; 2] {
    let (abx, aby) = (b[0] - a[0], b[1] - a[1]);
    let denom = abx * abx + aby * aby;
    if denom <= 1e-8 {
        return a;
    }
    let t = (((p[0] - a[0]) * abx + (p[1] - a[1]) * aby) / denom).clamp(0.0, 1.0);
    [a[0] + abx * t, a[1] + aby * t]
}

fn project_point_poly(poly: &[[f32; 2]], pt: [f32; 2], solid: bool) -> ([f32; 2], bool, f32) {
    let mut inside = false;
    let n = poly.len();
    let mut j = n - 1;
    for i in 0..n {
        let (pi, pj) = (poly[i], poly[j]);
        if ((pi[1] > pt[1]) != (pj[1] > pt[1]))
            && (pt[0] < (pj[0] - pi[0]) * (pt[1] - pi[1]) / (pj[1] - pi[1] + 1e-12) + pi[0])
        {
            inside = !inside;
        }
        j = i;
    }
    if inside && solid {
        return (pt, true, 0.0);
    }
    let mut best_p = pt;
    let mut best_d2 = f32::INFINITY;
    for i in 0..n {
        let cp = closest_on_segment(poly[i], poly[(i + 1) % n], pt);
        let d2 = (cp[0] - pt[0]) * (cp[0] - pt[0]) + (cp[1] - pt[1]) * (cp[1] - pt[1]);
        if d2 < best_d2 {
            best_d2 = d2;
            best_p = cp;
        }
    }
    (best_p, inside, best_d2.sqrt())
}

#[inline(never)]
fn project_point_shape(s: &LiteShape, pos: [f32; 2], rot: f32, pt: [f32; 2], solid: bool) -> ([f32; 2], bool, f32) {
    match s {
        LiteShape::Circle { r } => {
            let (dx, dy) = (pt[0] - pos[0], pt[1] - pos[1]);
            let d = (dx * dx + dy * dy).sqrt();
            if d < *r {
                if solid {
                    (pt, true, 0.0)
                } else {
                    let n = if d > 1e-6 { [dx / d, dy / d] } else { [1.0, 0.0] };
                    ([pos[0] + n[0] * r, pos[1] + n[1] * r], true, r - d)
                }
            } else {
                let n = [dx / d.max(1e-6), dy / d.max(1e-6)];
                ([pos[0] + n[0] * r, pos[1] + n[1] * r], false, d - r)
            }
        }
        LiteShape::HalfSpace { nx, ny } => {
            let (si, co) = rot.sin_cos();
            let wn = [nx * co - ny * si, nx * si + ny * co];
            let d = (pt[0] - pos[0]) * wn[0] + (pt[1] - pos[1]) * wn[1];
            if d <= 0.0 && solid {
                (pt, true, 0.0)
            } else {
                ([pt[0] - wn[0] * d, pt[1] - wn[1] * d], d <= 0.0, d.abs())
            }
        }
        LiteShape::Segment { ax, ay, bx, by } => {
            let cp = closest_on_segment(xform([*ax, *ay], pos, rot), xform([*bx, *by], pos, rot), pt);
            (cp, false, (cp[0] - pt[0]).hypot(cp[1] - pt[1]))
        }
        _ => {
            let poly = fill_poly(s, pos, rot);
            project_point_poly(poly.as_slice(), pt, solid)
        }
    }
}

#[inline(never)]
fn raycast_shape(s: &LiteShape, pos: [f32; 2], rot: f32, o: [f32; 2], d: [f32; 2], max_toi: f32) -> Option<(f32, [f32; 2])> {
    match s {
        LiteShape::Circle { r } => {
            let (ocx, ocy) = (o[0] - pos[0], o[1] - pos[1]);
            let b = ocx * d[0] + ocy * d[1];
            let c = ocx * ocx + ocy * ocy - r * r;
            if c <= 0.0 {
                return Some((0.0, [-d[0], -d[1]]));
            }
            let disc = b * b - c;
            if disc < 0.0 {
                return None;
            }
            let t = -b - disc.sqrt();
            if t < 0.0 || t > max_toi {
                return None;
            }
            let (hx, hy) = (o[0] + d[0] * t - pos[0], o[1] + d[1] * t - pos[1]);
            let l = (hx * hx + hy * hy).sqrt().max(1e-6);
            Some((t, [hx / l, hy / l]))
        }
        LiteShape::HalfSpace { nx, ny } => {
            let (si, co) = rot.sin_cos();
            let wn = [nx * co - ny * si, nx * si + ny * co];
            let dist = (o[0] - pos[0]) * wn[0] + (o[1] - pos[1]) * wn[1];
            if dist <= 0.0 {
                return Some((0.0, wn));
            }
            let denom = d[0] * wn[0] + d[1] * wn[1];
            if denom >= -1e-6 {
                return None;
            }
            let t = -dist / denom;
            (t >= 0.0 && t <= max_toi).then_some((t, wn))
        }
        LiteShape::Segment { ax, ay, bx, by } => {
            ray_segment(o, d, xform([*ax, *ay], pos, rot), xform([*bx, *by], pos, rot), max_toi)
        }
        _ => {
            let poly = fill_poly(s, pos, rot);
            let sl = poly.as_slice();
            if project_point_poly(sl, o, true).1 {
                return Some((0.0, [-d[0], -d[1]]));
            }
            let mut best: Option<(f32, [f32; 2])> = None;
            for i in 0..sl.len() {
                if let Some(hit) = ray_segment(o, d, sl[i], sl[(i + 1) % sl.len()], max_toi)
                    && best.is_none_or(|b| hit.0 < b.0)
                {
                    best = Some(hit);
                }
            }
            best
        }
    }
}

#[inline]
fn ray_segment(o: [f32; 2], d: [f32; 2], a: [f32; 2], b: [f32; 2], max_toi: f32) -> Option<(f32, [f32; 2])> {
    let (sx, sy) = (b[0] - a[0], b[1] - a[1]);
    let denom = d[0] * sy - d[1] * sx;
    if denom.abs() <= 1e-8 {
        return None;
    }
    let (rx, ry) = (a[0] - o[0], a[1] - o[1]);
    let t = (rx * sy - ry * sx) / denom;
    let u = (rx * d[1] - ry * d[0]) / denom;
    if t < 0.0 || t > max_toi || !(0.0..=1.0).contains(&u) {
        return None;
    }
    let len = (sx * sx + sy * sy).sqrt().max(1e-6);
    let mut n = [-sy / len, sx / len];
    if n[0] * d[0] + n[1] * d[1] > 0.0 {
        n = [-n[0], -n[1]];
    }
    Some((t, n))
}
