//! Rapier2D physics integration.
//!
//! All types and functions in this module are behind `#[cfg(feature = "physics-2d")]`.

#[cfg(feature = "physics-2d")]
pub mod types {
    /// Pending rigid body creation. Accumulates override commands before
    /// physics_sync_pre() creates the actual Rapier body.
    pub struct PendingRigidBody {
        pub body_type: u8, // 0=dynamic, 1=fixed, 2=kinematic-pos, 3=kinematic-vel
        pub gravity_scale: f32,
        pub linear_damping: f32,
        pub angular_damping: f32,
        pub ccd_enabled: bool,
        pub locked_axes: u8,
        pub can_sleep: bool,
        pub enabled: bool,
        pub dominance: i8,
        pub soft_ccd: f32,
        pub linvel: Option<[f32; 2]>,
        pub angvel: Option<f32>,
    }

    /// Pending extended collider creation (C6.2).
    pub struct PendingColliderEx {
        pub ext_id: u32,
        pub shape_kind: u8,
        pub flags: u8,
        pub active_events: u8,
        pub is_sensor: bool,
        pub p0: f32,
        pub p1: f32,
        pub aux: f32,
        pub extra: Vec<u8>,
    }

    /// Pending force/impulse/torque/reset operations staged while the target
    /// body or its pending collider is being constructed in `physics_sync_pre`.
    #[derive(Debug, Clone, Copy, Default)]
    pub struct PendingBodyForces {
        pub reset_forces: bool,
        pub force: [f32; 2],
        pub impulse: [f32; 2],
        pub torque_force: f32,
        pub torque_impulse: f32,
    }

    impl Default for PendingRigidBody {
        fn default() -> Self {
            Self {
                body_type: 0,
                gravity_scale: 1.0,
                linear_damping: 0.0,
                angular_damping: 0.0,
                ccd_enabled: false,
                locked_axes: 0,
                can_sleep: true,
                enabled: true,
                dominance: 0,
                soft_ccd: 0.0,
                linvel: None,
                angvel: None,
            }
        }
    }

    impl PendingRigidBody {
        pub fn new(body_type: u8) -> Self {
            Self {
                body_type,
                ..Default::default()
            }
        }
    }

    /// Pending collider creation. Consumed in physics_sync_pre().
    pub struct PendingCollider {
        pub shape_type: u8,
        pub shape_params: [f32; 4],
        pub density: f32,
        pub restitution: f32,
        pub friction: f32,
        pub is_sensor: bool,
        pub groups: u32,
        /// bit 0=COLLISION_EVENTS, bit 1=CONTACT_FORCE_EVENTS
        pub active_events: u8,
    }

    impl Default for PendingCollider {
        fn default() -> Self {
            Self {
                shape_type: 0,
                shape_params: [0.0; 4],
                density: 1.0,
                restitution: 0.0,
                friction: 0.5,
                is_sensor: false,
                groups: 0xFFFF_FFFF,
                active_events: 0,
            }
        }
    }

    impl PendingCollider {
        pub fn new(shape_type: u8, params: [f32; 4]) -> Self {
            Self {
                shape_type,
                shape_params: params,
                ..Default::default()
            }
        }

        /// Construct a Segment collider from a 16-byte ring buffer payload.
        /// Layout: `[ax: f32 LE][ay: f32 LE][bx: f32 LE][by: f32 LE]`
        pub fn from_segment_payload(payload: &[u8; 16]) -> Self {
            let mut shape_params = [0.0f32; 4];
            for (i, param) in shape_params.iter_mut().enumerate() {
                let offset = i * 4;
                *param = f32::from_le_bytes(
                    payload[offset..offset + 4].try_into().unwrap(),
                );
            }
            Self {
                shape_type: 3,
                shape_params,
                ..Default::default()
            }
        }

        /// Construct from a 16-byte ring buffer payload.
        /// Layout: `[shape_type: u8][param0: f32 LE][param1: f32 LE][param2: f32 LE]`
        pub fn from_payload(payload: &[u8; 16]) -> Self {
            let shape_type = payload[0];
            let mut shape_params = [0.0f32; 4];
            for (i, param) in shape_params.iter_mut().enumerate().take(3) {
                let offset = 1 + i * 4;
                if offset + 4 <= 16 {
                    *param = f32::from_le_bytes(
                        payload[offset..offset + 4].try_into().unwrap(),
                    );
                }
            }
            Self {
                shape_type,
                shape_params,
                ..Default::default()
            }
        }
    }

    /// State result from the last `move_shape()` call.
    #[derive(Default)]
    pub struct CharacterState {
        pub grounded: bool,
        pub is_sliding_down_slope: bool,
    }

    /// A character controller entry: Rapier KCC + last-frame state.
    pub struct CharacterEntry {
        pub controller: rapier2d::control::KinematicCharacterController,
        pub state: CharacterState,
        /// True after `SetCharacterUp` gave this controller an explicit `up`.
        /// Derived controllers follow runtime `SetGravity` changes; explicit ones keep theirs.
        pub up_explicit: bool,
        /// C6.2: apply reaction impulses to dynamic bodies pushed by the character.
        pub apply_impulses_to_dynamic: bool,
        /// C6.2: mass used for `solve_character_collision_impulses`.
        pub mass_override: f32,
        /// C6.2: follow kinematic platforms underneath when grounded.
        pub follow_moving_platform: bool,
        pub last_ground_body: Option<(u32, [f32; 2])>,
    }

    /// A live joint tracked in HyperionPhysicsWorld.joint_map.
    pub struct JointEntry {
        pub handle: rapier2d::prelude::ImpulseJointHandle,
        pub entity_a: u32,
        pub entity_b: u32,
        /// Joint kind, recorded at creation (Phase 16, snapshot readback).
        /// 0=Revolute, 1=Prismatic, 2=Fixed, 3=Rope, 4=Spring.
        /// Deriving the kind from a live `GenericJoint`'s locked-axes mask is
        /// fragile; one byte at creation time is not.
        pub kind: u8,
    }

    /// `JointEntry.kind` discriminants.
    pub const JOINT_KIND_REVOLUTE: u8 = 0;
    pub const JOINT_KIND_PRISMATIC: u8 = 1;
    pub const JOINT_KIND_FIXED: u8 = 2;
    pub const JOINT_KIND_ROPE: u8 = 3;
    pub const JOINT_KIND_SPRING: u8 = 4;
    pub const JOINT_KIND_DISTANCE: u8 = 5;
    pub const JOINT_KIND_PIN_SLOT: u8 = 6;

    /// The type of joint to create, parsed from ring buffer payloads.
    pub enum PendingJointType {
        Revolute { anchor_ax: f32, anchor_ay: f32 },
        Prismatic { axis_x: f32, axis_y: f32 },
        Fixed,
        Rope { max_dist: f32 },
        Spring { rest_length: f32 },
        Distance { dist: f32 },
        PinSlot { axis_x: f32, axis_y: f32 },
    }

    /// A queued body reposition, consumed at the start of `physics_sync_pre`.
    ///
    /// Rapier owns the transform of every body it simulates, so writing
    /// `Position`/`Transform2D` from a command was silently reverted on the next
    /// step for dynamic and fixed bodies — there was no teleport path at all
    /// (audit 2026-07, P1-9).
    pub struct PendingTeleport {
        pub ext_id: u32,
        pub x: f32,
        pub y: f32,
        /// `None` keeps the body's current rotation.
        pub rot: Option<f32>,
        /// Clear linear/angular velocity and accumulated forces (respawn semantics).
        pub zero_velocity: bool,
    }

    /// Staged mutations issued before `physics_sync_pre` Pass 4 consumes a `PendingJoint`.
    #[derive(Debug, Clone, Copy, Default)]
    pub struct PendingJointOverrides {
        pub anchor_a: Option<(f32, f32)>,
        pub anchor_b: Option<(f32, f32)>,
        pub motor: Option<(f32, f32)>,
        pub limits: Option<(f32, f32)>,
        pub spring: Option<(f32, f32)>,
        pub contacts_enabled: Option<bool>,
        pub motor_pos: Option<(u8, f32, f32, f32)>,
        pub motor_model: Option<(u8, u8)>,
        pub frame1_angle: Option<f32>,
        pub frame2_angle: Option<f32>,
        pub break_force: Option<f32>,
    }

    /// A pending joint creation. Consumed in physics_sync_pre() step 4.
    pub struct PendingJoint {
        pub joint_id: u32,
        pub entity_a_ext: u32,
        pub entity_b_ext: u32,
        pub joint_type: PendingJointType,
    }
}

#[cfg(feature = "physics-2d")]
pub use types::*;

// ---------------------------------------------------------------------------
// HyperionPhysicsWorld — wraps ALL Rapier simulation state
// ---------------------------------------------------------------------------

#[cfg(feature = "physics-2d")]
mod world {
    use rapier2d::prelude::*;

    /// Collision event translated to external entity IDs.
    ///
    /// `removed` is Rapier's REMOVED flag: 1 on the `Stopped` of a pair one of
    /// whose colliders left the collider set (its entity despawned or spawned
    /// again on a live id, its collider or body destroyed or replaced), 0 on a
    /// separation and on every `Started`. It is pair-level: it does not say
    /// which side left. Rapier also reports a disabled collider as removed;
    /// Hyperion never disables one.
    #[repr(C)]
    #[derive(Debug, Clone, Copy, PartialEq)]
    pub struct HyperionCollisionEvent {
        pub entity_a: u32,       // 4B
        pub entity_b: u32,       // 4B
        pub event_type: u8,      // 1B (0=started, 1=stopped)
        pub is_sensor: u8,       // 1B
        pub removed: u8,         // 1B, byte 10 (1 = a collider of the pair left the simulation)
        pub _pad: u8,            // 1B alignment
    }  // 12 bytes total, 4-byte aligned

    /// Contact force event translated to external entity IDs.
    ///
    /// Rapier reports a pair when its summed contact force is ABOVE the
    /// threshold of its colliders with `CONTACT_FORCE_EVENTS`, and Hyperion
    /// leaves that threshold at Rapier's 0: a pair in contact that pushes (a
    /// ball pressed on a wall) reports once per fixed step, every step kept,
    /// so an update of N ticks gives N events, for as long as its dynamic
    /// bodies are awake. A pair touching without pushing reports nothing, and
    /// so does a sleeping one (2 s below 0.4 × length_unit units/s; a
    /// persistent force does not keep a body awake). Callers filter by
    /// magnitude.
    #[repr(C)]
    #[derive(Debug, Clone, Copy, PartialEq)]
    pub struct HyperionContactForceEvent {
        pub entity_a: u32,                  // 4B
        pub entity_b: u32,                  // 4B
        pub total_force_magnitude: f32,     // 4B
        pub max_force_direction_x: f32,     // 4B
        pub max_force_direction_y: f32,     // 4B
    }  // 20 bytes total, naturally aligned

    pub const MAX_REMOVED_COLLIDERS: usize = 1024;

    pub const QUERY_EXCLUDE_SENSORS: u32 = 1 << 0;
    pub const QUERY_USE_GROUPS: u32 = 1 << 1;
    pub const QUERY_USE_EXCLUDE: u32 = 1 << 2;

    /// Build a Rapier `QueryFilter` from the wire `(flags, groups, exclude_body)` tuple.
    /// Bit 0 (`QUERY_EXCLUDE_SENSORS`) calls `.exclude_sensors()`.
    /// Bit 1 (`QUERY_USE_GROUPS`) applies `InteractionGroups` with low 16 bits
    /// membership and high 16 bits filter under `InteractionTestMode::And`
    /// (matching `CommandType::SetCollisionGroups`).
    /// Bit 2 (`QUERY_USE_EXCLUDE`) excludes `exclude_body` when resolved.
    pub fn build_query_filter(
        flags: u32,
        groups: u32,
        exclude_body: Option<RigidBodyHandle>,
    ) -> QueryFilter<'static> {
        let mut filter = QueryFilter::default();
        if flags & QUERY_EXCLUDE_SENSORS != 0 {
            filter = filter.exclude_sensors();
        }
        if flags & QUERY_USE_GROUPS != 0 {
            filter = filter.groups(InteractionGroups::new(
                Group::from_bits_truncate(groups & 0xFFFF),
                Group::from_bits_truncate(groups >> 16),
                InteractionTestMode::And,
            ));
        }
        if flags & QUERY_USE_EXCLUDE != 0
            && let Some(body_handle) = exclude_body
        {
            filter = filter.exclude_rigid_body(body_handle);
        }
        filter
    }

    /// The physics world's scale and gravity (step 8b, decision 4 (iii)).
    ///
    /// `Engine::configure_physics` validates one, applies it and keeps it as
    /// the engine's base: `reset` rebuilds the world from the base, and so
    /// does `snapshot_restore`, before the snapshot's own gravity and length
    /// unit replace it.
    #[derive(Clone, Copy, Debug, PartialEq)]
    pub struct PhysicsConfig {
        /// World units per meter: Rapier's `length_unit`. Rapier scales its
        /// tolerances with it (a prediction distance of 0.002 × it) and its
        /// sleep threshold (0.4 × it units/s, held for 2 s).
        pub units_per_meter: f32,
        /// Gravity, in world units per second squared.
        pub gravity: Vector,
    }

    impl Default for PhysicsConfig {
        /// y-up at one world unit per meter, under standard gravity: the unit
        /// world of the default camera, 20 units tall. A pixel world passes
        /// `units_per_meter` 100 and gravity (0, -981). `validateConfig`
        /// (`ts/src/types.ts`) resolves the same defaults, and `types.test.ts`
        /// reads this literal to pin them.
        fn default() -> Self {
            Self {
                units_per_meter: crate::protocol_gen::DEFAULT_PHYSICS_UNITS_PER_METER,
                gravity: Vector::new(
                    crate::protocol_gen::DEFAULT_PHYSICS_GRAVITY_X,
                    crate::protocol_gen::DEFAULT_PHYSICS_GRAVITY_Y,
                ),
            }
        }
    }

    impl PhysicsConfig {
        /// A finite gravity, and a `units_per_meter` that is a finite number
        /// above 0: what `Engine::configure_physics` accepts, and what the
        /// snapshot restore accepts from a snapshot.
        pub fn is_valid(&self) -> bool {
            self.gravity.is_finite() && self.units_per_meter.is_finite() && self.units_per_meter > 0.0
        }
    }

    /// Wraps the complete Rapier2D simulation state.
    ///
    /// All fields are public so that `physics_sync_pre` / `physics_sync_post`
    /// (Task 3+) can directly access body/collider sets.
    ///
    /// The `Hyperion` prefix is deliberate and must NOT be dropped: rapier 0.33
    /// added its own `PhysicsWorld` to `rapier2d::prelude`. While our struct was
    /// also called `PhysicsWorld`, every scope globbing both this module and the
    /// rapier prelude needed an explicit `use super::PhysicsWorld;` to disambiguate
    /// — and in a *function body* the rapier glob silently won instead of raising
    /// `E0659`, so the bare name resolved to rapier's unrelated type with no error.
    /// The prefix retires that whole class of bug.
    ///
    /// NOTE: `gravity` is stored as `rapier2d::math::Vector`. Since the glam
    /// unification (glam 0.33 + rapier 0.34) that is *the same type* as our
    /// `glam::Vec2` — one compiled glam in the graph — so it assigns across with
    /// no conversion. Before the unification these were two distinct glam copies.
    ///
    /// NOTE: `QueryPipeline` is NOT stored — it is a short-lived view obtained
    /// from `BroadPhaseBvh::as_query_pipeline()` (verified through rapier2d 0.34).
    /// Create it on-the-fly when raycasts are needed.
    pub struct HyperionPhysicsWorld {
        // Rapier core
        pub gravity: Vector,
        pub integration_parameters: IntegrationParameters,
        pub physics_pipeline: PhysicsPipeline,
        pub island_manager: IslandManager,
        pub broad_phase: DefaultBroadPhase,
        pub narrow_phase: NarrowPhase,
        pub rigid_body_set: RigidBodySet,
        pub collider_set: ColliderSet,
        pub impulse_joint_set: ImpulseJointSet,
        pub multibody_joint_set: MultibodyJointSet,
        pub ccd_solver: CCDSolver,

        // Zero-alloc reusable event scratch buffers (replaces std::sync::mpsc channels — C6.1).
        raw_collision_scratch: Vec<CollisionEvent>,
        raw_force_scratch: Vec<ContactForceEvent>,
        // Reusable scratch buffer for `refill_character_states` (zero-alloc per frame — C6.1).
        character_id_scratch: Vec<u32>,
        // Reusable scratch buffers for `sync_query_structures` (0-tick queries — C6.1).
        query_modified_colliders: Vec<ColliderHandle>,
        query_pair_events: Vec<BroadPhasePairEvent>,
        pub queries_dirty: bool,

        // Frame event buffers — cleared in Engine::update(), accumulated across N ticks
        pub frame_collision_events: Vec<HyperionCollisionEvent>,
        pub frame_contact_force_events: Vec<HyperionContactForceEvent>,
        /// Sorted `[entity_id, grounded | (sliding << 1), ...]` pairs refilled at
        /// the end of every `Engine::update` for bulk WASM transfer (step 8b).
        pub frame_character_states: Vec<u32>,

        /// Reverse map: collider -> external entity ID, for event translation
        /// and the scene queries. Keyed by the WHOLE handle (index and
        /// generation): Rapier hands a removed collider's arena index to the
        /// next insert at once (LIFO), while the removal's `Stopped` arrives
        /// at the next step under the OLD handle, so an index-only key named
        /// whichever entity had taken the index (step 8b). Never iterate it
        /// unsorted (Invariant I-2): only `get`, `insert` and `remove` touch it.
        pub collider_to_entity: std::collections::HashMap<ColliderHandle, u32>,
        /// Colliders removed since the last step. Filled only by the two
        /// removal helpers of `command_processor.rs` (`remove_live_collider`,
        /// `remove_body_and_colliders`); `step` drains it, and drops their
        /// map entries, once it has translated that step's events.
        pub removed_colliders: Vec<ColliderHandle>,

        // Entity-to-Rapier deterministic lookup & staging tables (P3: decoupled from ECS)
        pub body_handles: std::collections::BTreeMap<u32, RigidBodyHandle>,
        pub body_to_entity: std::collections::HashMap<RigidBodyHandle, u32>,
        pub kinematic_bodies: Vec<(u32, RigidBodyHandle)>,
        pub kinematic_idx: std::collections::HashMap<u32, usize>,
        pub collider_handles: std::collections::BTreeMap<u32, ColliderHandle>,
        pub pending_bodies: std::collections::BTreeMap<u32, super::types::PendingRigidBody>,
        pub pending_colliders: std::collections::BTreeMap<u32, super::types::PendingCollider>,
        pub pending_colliders_ex: Vec<super::types::PendingColliderEx>,
        pub pending_collider_ops: Vec<crate::ring_buffer::Command>,
        pub pending_body_forces: std::collections::BTreeMap<u32, super::types::PendingBodyForces>,
        pub pending_body_ops: Vec<crate::ring_buffer::Command>,

        // Joint tracking (with O(1) per-entity and per-joint index maps — C6.1)
        pub joint_map: std::collections::HashMap<u32, super::types::JointEntry>,
        pub entity_joints: std::collections::HashMap<u32, Vec<u32>>,
        pub pending_joints: Vec<super::types::PendingJoint>,
        pub pending_joint_idx: std::collections::HashMap<u32, usize>,
        pub entity_pending_joints: std::collections::HashMap<u32, Vec<u32>>,
        pub pending_joint_overrides: std::collections::HashMap<u32, super::types::PendingJointOverrides>,

        /// Persistent rapier debug-render pipeline (Phase 16 Track A).
        /// Kept across frames: construction tessellates instance meshes.
        #[cfg(feature = "physics-debug")]
        pub debug_pipeline: rapier2d::pipeline::DebugRenderPipeline,

        /// Character controller entries keyed by external entity ID.
        pub character_map: std::collections::HashMap<u32, super::types::CharacterEntry>,
        /// Pending MoveCharacter commands: (ext_id, dx, dy).
        /// Populated by process_commands (accumulated per entity), consumed
        /// once per FRAME by `Engine::update` before the tick loop.
        pub pending_moves: Vec<(u32, f32, f32)>,
        pub pending_move_idx: std::collections::HashMap<u32, usize>,
        /// Queued body repositions, consumed at the start of `physics_sync_pre`.
        pub pending_teleports: Vec<super::types::PendingTeleport>,
        pub pending_teleport_idx: std::collections::HashMap<u32, usize>,
        // C6.2 extended event & readback buffers
        pub tick_counter: u32,
        pub frame_detailed_contacts: Vec<crate::physics_ext::HyperionDetailedContact>,
        pub frame_broken_joints: Vec<crate::physics_ext::HyperionBrokenJoint>,
        pub frame_character_details: Vec<crate::physics_ext::HyperionCharacterDetail>,
        pub entity_colliders: std::collections::HashMap<u32, Vec<ColliderHandle>>,
        pub collider_hooks: std::collections::HashMap<ColliderHandle, crate::physics_ext::ColliderHookEntry>,
        pub joint_break_forces: std::collections::HashMap<u32, f32>,
        /// Shared raw output buffer for extended spatial queries and `body_state` (C6.2).
        pub query_buf: Vec<u8>,
        raw_detailed_scratch: Vec<crate::physics_ext::HyperionDetailedContact>,
        /// Result of the most recent raycast query `[toi, normal_x, normal_y]`.
        pub raycast_result: [f32; 3],
        /// Entity IDs collected by the most recent overlap query (deduplicated).
        pub overlap_results: Vec<u32>,
    }

    impl HyperionPhysicsWorld {
        /// The "up" axis a character controller should use, derived from gravity.
        ///
        /// `KinematicCharacterController::default()` hardcodes +Y, which points
        /// the same way as a gravity pulling toward +Y (the engine's default
        /// until step 8b: (0, +980), down in pixel coordinates). With up ==
        /// gravity direction every floor normal reads as a ceiling, so
        /// `grounded` was permanently false and `is_sliding_down_slope`
        /// permanently true (audit 2026-07, P1-11).
        ///
        /// Falls back to +Y for zero (top-down) gravity, matching the previous
        /// behaviour for scenes that never relied on ground detection.
        pub fn default_character_up(&self) -> Vector {
            let g = self.gravity;
            let len = (g.x * g.x + g.y * g.y).sqrt();
            if !len.is_finite() || len <= f32::EPSILON {
                return Vector::new(0.0, 1.0);
            }
            Vector::new(-g.x / len, -g.y / len)
        }

        /// Create a physics world with the default config
        /// (`PhysicsConfig::default()`): y-up, one world unit per meter,
        /// gravity (0, -9.81).
        pub fn new() -> Self {
            Self::with_config(PhysicsConfig::default())
        }

        /// Create a physics world with `config`'s gravity and length unit.
        /// `config` must be valid (`PhysicsConfig::is_valid`): the engine
        /// builds worlds only from its validated base.
        pub fn with_config(config: PhysicsConfig) -> Self {
            Self {
                gravity: config.gravity,
                integration_parameters: IntegrationParameters {
                    length_unit: config.units_per_meter,
                    ..Default::default()
                },
                physics_pipeline: PhysicsPipeline::new(),
                island_manager: IslandManager::new(),
                broad_phase: DefaultBroadPhase::new(),
                narrow_phase: NarrowPhase::new(),
                rigid_body_set: RigidBodySet::new(),
                collider_set: ColliderSet::new(),
                impulse_joint_set: ImpulseJointSet::new(),
                multibody_joint_set: MultibodyJointSet::new(),
                ccd_solver: CCDSolver::new(),
                raw_collision_scratch: Vec::new(),
                raw_force_scratch: Vec::new(),
                character_id_scratch: Vec::new(),
                query_modified_colliders: Vec::new(),
                query_pair_events: Vec::new(),
                queries_dirty: false,
                frame_collision_events: Vec::new(),
                frame_contact_force_events: Vec::new(),
                frame_character_states: Vec::new(),
                collider_to_entity: std::collections::HashMap::new(),
                removed_colliders: Vec::new(),
                body_handles: std::collections::BTreeMap::new(),
                body_to_entity: std::collections::HashMap::new(),
                kinematic_bodies: Vec::new(),
                kinematic_idx: std::collections::HashMap::new(),
                collider_handles: std::collections::BTreeMap::new(),
                pending_bodies: std::collections::BTreeMap::new(),
                pending_colliders: std::collections::BTreeMap::new(),
                pending_colliders_ex: Vec::new(),
                pending_collider_ops: Vec::new(),
                pending_body_forces: std::collections::BTreeMap::new(),
                pending_body_ops: Vec::new(),
                joint_map: std::collections::HashMap::new(),
                entity_joints: std::collections::HashMap::new(),
                pending_joints: Vec::new(),
                pending_joint_idx: std::collections::HashMap::new(),
                entity_pending_joints: std::collections::HashMap::new(),
                pending_joint_overrides: std::collections::HashMap::new(),
                #[cfg(feature = "physics-debug")]
                debug_pipeline: rapier2d::pipeline::DebugRenderPipeline::default(),
                character_map: std::collections::HashMap::new(),
                pending_moves: Vec::new(),
                pending_move_idx: std::collections::HashMap::new(),
                pending_teleports: Vec::new(),
                pending_teleport_idx: std::collections::HashMap::new(),
                tick_counter: 0,
                frame_detailed_contacts: Vec::new(),
                frame_broken_joints: Vec::new(),
                frame_character_details: Vec::new(),
                entity_colliders: std::collections::HashMap::new(),
                collider_hooks: std::collections::HashMap::new(),
                joint_break_forces: std::collections::HashMap::new(),
                query_buf: Vec::new(),
                raw_detailed_scratch: Vec::new(),
                raycast_result: [0.0; 3],
                overlap_results: Vec::new(),
            }
        }

        /// True when `ext_id` has any staged physics state requiring cleanup on despawn.
        #[inline]
        pub fn has_pending_for(&self, ext_id: u32) -> bool {
            self.body_handles.contains_key(&ext_id)
                || self.collider_handles.contains_key(&ext_id)
                || self.entity_colliders.contains_key(&ext_id)
                || self.pending_bodies.contains_key(&ext_id)
                || self.pending_colliders.contains_key(&ext_id)
                || !self.pending_colliders_ex.is_empty() && self.pending_colliders_ex.iter().any(|p| p.ext_id == ext_id)
                || !self.pending_collider_ops.is_empty() && self.pending_collider_ops.iter().any(|c| c.entity_id == ext_id)
                || self.pending_body_forces.contains_key(&ext_id)
                || !self.pending_body_ops.is_empty() && self.pending_body_ops.iter().any(|c| c.entity_id == ext_id)
                || self.character_map.contains_key(&ext_id)
                || self.pending_move_idx.contains_key(&ext_id)
                || self.pending_teleport_idx.contains_key(&ext_id)
                || self.entity_joints.contains_key(&ext_id)
                || self.entity_pending_joints.contains_key(&ext_id)
        }

        /// True when pending staging needs flushing before a 0-tick spatial query.
        #[inline]
        pub fn needs_query_sync(&self) -> bool {
            self.queries_dirty
                || !self.pending_bodies.is_empty()
                || !self.pending_colliders.is_empty()
                || !self.pending_colliders_ex.is_empty()
                || !self.pending_collider_ops.is_empty()
                || !self.pending_teleports.is_empty()
                || !self.pending_body_forces.is_empty()
                || !self.pending_body_ops.is_empty()
        }

        /// Propagate modified rigid body positions into colliders and refresh the BVH broad phase
        /// so spatial queries reflect freshly spawned/teleported entities without stepping ticks.
        pub fn sync_query_structures(&mut self) {
            self.rigid_body_set
                .propagate_modified_body_positions_to_colliders(&mut self.collider_set);
            self.query_modified_colliders.clear();
            for (handle, _) in self.collider_set.iter() {
                self.query_modified_colliders.push(handle);
            }
            self.query_pair_events.clear();
            self.broad_phase.update(
                &self.integration_parameters,
                &self.collider_set,
                &self.rigid_body_set,
                &self.query_modified_colliders,
                &self.removed_colliders,
                &mut self.query_pair_events,
            );
            self.queries_dirty = false;
        }

        /// Track a newly created rigid body handle for O(1) reverse lookup and kinematic fast-path.
        #[inline]
        pub fn track_body_inserted(&mut self, ext_id: u32, handle: RigidBodyHandle, is_kinematic: bool) {
            self.body_handles.insert(ext_id, handle);
            self.body_to_entity.insert(handle, ext_id);
            if is_kinematic {
                self.set_body_kinematic_tracked(ext_id, handle, true);
            }
        }

        /// Remove a rigid body handle from all lookup/fast-path indices.
        #[inline]
        pub fn untrack_body(&mut self, ext_id: u32) -> Option<RigidBodyHandle> {
            let handle = self.body_handles.remove(&ext_id)?;
            self.body_to_entity.remove(&handle);
            self.set_body_kinematic_tracked(ext_id, handle, false);
            Some(handle)
        }

        /// Add or swap-remove `(ext_id, handle)` in the compact kinematic list (O(1)).
        #[inline]
        pub fn set_body_kinematic_tracked(&mut self, ext_id: u32, handle: RigidBodyHandle, is_kinematic: bool) {
            if is_kinematic {
                if let Some(&idx) = self.kinematic_idx.get(&ext_id) {
                    self.kinematic_bodies[idx] = (ext_id, handle);
                } else {
                    let idx = self.kinematic_bodies.len();
                    self.kinematic_bodies.push((ext_id, handle));
                    self.kinematic_idx.insert(ext_id, idx);
                }
            } else if let Some(idx) = self.kinematic_idx.remove(&ext_id) {
                let last = self.kinematic_bodies.len() - 1;
                self.kinematic_bodies.swap_remove(idx);
                if idx < last {
                    let moved_id = self.kinematic_bodies[idx].0;
                    self.kinematic_idx.insert(moved_id, idx);
                }
            }
        }

        /// Insert a live joint entry and index it under both endpoints (O(1)).
        #[inline]
        pub fn track_joint_inserted(&mut self, joint_id: u32, entry: super::types::JointEntry) {
            let a = entry.entity_a;
            let b = entry.entity_b;
            self.joint_map.insert(joint_id, entry);
            self.entity_joints.entry(a).or_default().push(joint_id);
            if b != a {
                self.entity_joints.entry(b).or_default().push(joint_id);
            }
        }

        /// Remove a live joint entry and unlink it from both endpoint lists.
        #[inline]
        pub fn untrack_joint(&mut self, joint_id: u32) -> Option<super::types::JointEntry> {
            let entry = self.joint_map.remove(&joint_id)?;
            for ep in [entry.entity_a, entry.entity_b] {
                if let Some(list) = self.entity_joints.get_mut(&ep) {
                    list.retain(|&id| id != joint_id);
                    if list.is_empty() {
                        self.entity_joints.remove(&ep);
                    }
                }
            }
            Some(entry)
        }

        /// Queue a pending joint with O(1) id and endpoint indexing.
        #[inline]
        pub fn push_pending_joint(&mut self, pending: super::types::PendingJoint) {
            let idx = self.pending_joints.len();
            let jid = pending.joint_id;
            let a = pending.entity_a_ext;
            let b = pending.entity_b_ext;
            self.pending_joint_idx.insert(jid, idx);
            self.entity_pending_joints.entry(a).or_default().push(jid);
            if b != a {
                self.entity_pending_joints.entry(b).or_default().push(jid);
            }
            self.pending_joints.push(pending);
        }

        /// Remove a pending joint by id in O(1) swap-remove.
        #[inline]
        pub fn remove_pending_joint(&mut self, joint_id: u32) {
            if let Some(idx) = self.pending_joint_idx.remove(&joint_id) {
                let last = self.pending_joints.len() - 1;
                let removed = self.pending_joints.swap_remove(idx);
                if idx < last {
                    let moved_id = self.pending_joints[idx].joint_id;
                    self.pending_joint_idx.insert(moved_id, idx);
                }
                for ep in [removed.entity_a_ext, removed.entity_b_ext] {
                    if let Some(list) = self.entity_pending_joints.get_mut(&ep) {
                        list.retain(|&id| id != joint_id);
                        if list.is_empty() {
                            self.entity_pending_joints.remove(&ep);
                        }
                    }
                }
            }
            self.pending_joint_overrides.remove(&joint_id);
        }

        /// True if `joint_id` exists in either live or pending joint tables (O(1) when indexed).
        #[inline]
        pub fn has_pending_joint(&self, joint_id: u32) -> bool {
            self.pending_joint_idx.contains_key(&joint_id)
        }

        /// Queue/coalesce a character move in O(1).
        #[inline]
        pub fn push_pending_move(&mut self, ext_id: u32, dx: f32, dy: f32) {
            if let Some(&idx) = self.pending_move_idx.get(&ext_id) {
                self.pending_moves[idx].1 += dx;
                self.pending_moves[idx].2 += dy;
            } else {
                let idx = self.pending_moves.len();
                self.pending_moves.push((ext_id, dx, dy));
                self.pending_move_idx.insert(ext_id, idx);
            }
        }

        /// Remove a queued character move by `ext_id` in O(1).
        #[inline]
        pub fn remove_pending_move(&mut self, ext_id: u32) {
            if let Some(idx) = self.pending_move_idx.remove(&ext_id) {
                let last = self.pending_moves.len() - 1;
                self.pending_moves.swap_remove(idx);
                if idx < last {
                    let moved_id = self.pending_moves[idx].0;
                    self.pending_move_idx.insert(moved_id, idx);
                }
            }
        }

        /// Look up an already-queued teleport for `ext_id` in O(1).
        #[inline]
        pub fn get_pending_teleport(&self, ext_id: u32) -> Option<&super::types::PendingTeleport> {
            self.pending_teleport_idx
                .get(&ext_id)
                .and_then(|&idx| self.pending_teleports.get(idx))
        }

        /// Insert or overwrite a pending teleport for `ext_id` in O(1).
        #[inline]
        pub fn upsert_pending_teleport(&mut self, tp: super::types::PendingTeleport) {
            let ext_id = tp.ext_id;
            if let Some(&idx) = self.pending_teleport_idx.get(&ext_id) {
                self.pending_teleports[idx] = tp;
            } else {
                let idx = self.pending_teleports.len();
                self.pending_teleports.push(tp);
                self.pending_teleport_idx.insert(ext_id, idx);
            }
            self.queries_dirty = true;
        }

        /// Remove a pending teleport for `ext_id` in O(1).
        #[inline]
        pub fn remove_pending_teleport(&mut self, ext_id: u32) {
            if let Some(idx) = self.pending_teleport_idx.remove(&ext_id) {
                let last = self.pending_teleports.len() - 1;
                self.pending_teleports.swap_remove(idx);
                if idx < last {
                    let moved_id = self.pending_teleports[idx].ext_id;
                    self.pending_teleport_idx.insert(moved_id, idx);
                }
            }
        }

        /// Remove all tracked and pending joints involving `ext_id` in O(deg(ext_id)) (C6.1).
        pub fn clear_joints_for_entity(&mut self, ext_id: u32) {
            if let Some(jids) = self.entity_joints.remove(&ext_id) {
                for jid in jids {
                    self.joint_break_forces.remove(&jid);
                    if let Some(entry) = self.joint_map.remove(&jid) {
                        let other = if entry.entity_a == ext_id {
                            entry.entity_b
                        } else {
                            entry.entity_a
                        };
                        if other != ext_id
                            && let Some(list) = self.entity_joints.get_mut(&other)
                        {
                            list.retain(|&id| id != jid);
                            if list.is_empty() {
                                self.entity_joints.remove(&other);
                            }
                        }
                    }
                }
            }
            if let Some(pjids) = self.entity_pending_joints.remove(&ext_id) {
                for jid in pjids {
                    self.joint_break_forces.remove(&jid);
                    self.remove_pending_joint(jid);
                }
            }
        }

        /// Queue a removed collider handle for `collider_to_entity` cleanup on
        /// the next `step()`, evicting the oldest entries if `MAX_REMOVED_COLLIDERS`
        /// is exceeded while the simulation runs zero ticks.
        pub fn record_removed_collider(&mut self, handle: ColliderHandle) {
            self.removed_colliders.push(handle);
            self.enforce_removed_colliders_cap();
        }

        /// Evict oldest `removed_colliders` and their `collider_to_entity` map
        /// entries whenever the queue exceeds `MAX_REMOVED_COLLIDERS`.
        pub fn enforce_removed_colliders_cap(&mut self) {
            if self.removed_colliders.len() > MAX_REMOVED_COLLIDERS {
                let excess = self.removed_colliders.len() - MAX_REMOVED_COLLIDERS;
                for handle in self.removed_colliders.drain(..excess) {
                    self.collider_to_entity.remove(&handle);
                }
            }
        }

        /// Advance the physics simulation by one integration step.
        ///
        /// Drains Rapier event channels and translates ColliderHandle pairs
        /// into external entity IDs via `collider_to_entity`. Events are
        /// **accumulated** into `frame_collision_events` /
        /// `frame_contact_force_events` (caller clears per frame).
        ///
        /// Then drops the map entries of `removed_colliders`: Rapier takes
        /// every removal queued before the step at its start and reports it
        /// within the step, so their last `Stopped` has just been translated.
        /// Here and nowhere else: an `update` can run no tick, and a purge at
        /// the end of a frame would drop the Stopped of that frame's removals.
        pub fn step(&mut self) {
            let collisions_buf = std::mem::take(&mut self.raw_collision_scratch);
            let forces_buf = std::mem::take(&mut self.raw_force_scratch);
            let detailed_buf = std::mem::take(&mut self.raw_detailed_scratch);
            let tick = self.tick_counter;
            self.tick_counter = self.tick_counter.wrapping_add(1);
            let event_handler = DirectEventCollector {
                collisions: std::sync::Mutex::new(collisions_buf),
                forces: std::sync::Mutex::new(forces_buf),
                detailed: std::sync::Mutex::new(detailed_buf),
                tick,
            };
            let hooks = crate::physics_ext::HyperionPhysicsHooks {
                hooks: &self.collider_hooks,
            };

            self.physics_pipeline.step(
                self.gravity,
                &self.integration_parameters,
                &mut self.island_manager,
                &mut self.broad_phase,
                &mut self.narrow_phase,
                &mut self.rigid_body_set,
                &mut self.collider_set,
                &mut self.impulse_joint_set,
                &mut self.multibody_joint_set,
                &mut self.ccd_solver,
                &hooks,
                &event_handler,
            );

            let mut drained_collisions = event_handler
                .collisions
                .into_inner()
                .unwrap_or_else(|e| e.into_inner());
            let mut drained_forces = event_handler
                .forces
                .into_inner()
                .unwrap_or_else(|e| e.into_inner());
            let mut drained_detailed = event_handler
                .detailed
                .into_inner()
                .unwrap_or_else(|e| e.into_inner());

            for event in drained_collisions.drain(..) {
                self.translate_collision(event);
            }
            for event in drained_forces.drain(..) {
                self.translate_contact_force(event);
            }
            if !drained_detailed.is_empty() {
                for mut rec in drained_detailed.drain(..) {
                    rec.tick = tick;
                    self.frame_detailed_contacts.push(rec);
                }
                self.frame_detailed_contacts.push(crate::physics_ext::HyperionDetailedContact {
                    entity_a: 0,
                    entity_b: 0,
                    tick,
                    flags: crate::physics_ext::DETAILED_FLAG_TICK_DELIMITER,
                    px: 0.0,
                    py: 0.0,
                    nx: 0.0,
                    ny: 0.0,
                    value: 0.0,
                });
            }
            self.raw_collision_scratch = drained_collisions;
            self.raw_force_scratch = drained_forces;
            self.raw_detailed_scratch = drained_detailed;

            // C6.2: evaluate breakable joints against impulse threshold.
            if !self.joint_break_forces.is_empty() {
                let mut to_break = Vec::new();
                for (&jid, &max_f) in &self.joint_break_forces {
                    if let Some(entry) = self.joint_map.get(&jid)
                        && let Some(j) = self.impulse_joint_set.get(entry.handle)
                    {
                        let mut imp = j.impulses.length();
                        for lim in &j.data.limits {
                            imp = imp.max(lim.impulse.abs());
                        }
                        for mot in &j.data.motors {
                            imp = imp.max(mot.impulse.abs());
                        }
                        if imp > max_f {
                            to_break.push((jid, entry.entity_a, entry.entity_b, imp));
                        }
                    }
                }
                for (jid, ea, eb, imp) in to_break {
                    self.joint_break_forces.remove(&jid);
                    if let Some(entry) = self.untrack_joint(jid) {
                        self.impulse_joint_set.remove(entry.handle, true);
                    }
                    self.frame_broken_joints.push(crate::physics_ext::HyperionBrokenJoint {
                        joint_id: jid,
                        entity_a: ea,
                        entity_b: eb,
                        impulse: imp,
                    });
                }
            }

            // Every removal queued before this step was reported in it (Rapier
            // takes them at the step's start): their entries can go.
            for handle in self.removed_colliders.drain(..) {
                self.collider_to_entity.remove(&handle);
                self.collider_hooks.remove(&handle);
            }
            self.queries_dirty = false;
        }

        /// Number of rigid bodies currently in the simulation.
        pub fn body_count(&self) -> u32 {
            self.rigid_body_set.len() as u32
        }

        /// Release excess heap capacity across auxiliary physics containers.
        pub fn shrink_to_fit(&mut self) {
            self.raw_collision_scratch.clear();
            self.raw_collision_scratch.shrink_to_fit();
            self.raw_force_scratch.clear();
            self.raw_force_scratch.shrink_to_fit();
            self.character_id_scratch.clear();
            self.character_id_scratch.shrink_to_fit();
            self.query_modified_colliders.clear();
            self.query_modified_colliders.shrink_to_fit();
            self.query_pair_events.clear();
            self.query_pair_events.shrink_to_fit();
            self.frame_collision_events.shrink_to_fit();
            self.frame_contact_force_events.shrink_to_fit();
            self.frame_character_states.shrink_to_fit();
            self.collider_to_entity.shrink_to_fit();
            self.removed_colliders.shrink_to_fit();
            self.body_to_entity.shrink_to_fit();
            self.kinematic_bodies.shrink_to_fit();
            self.kinematic_idx.shrink_to_fit();
            self.joint_map.shrink_to_fit();
            self.entity_joints.shrink_to_fit();
            self.pending_joints.shrink_to_fit();
            self.pending_joint_idx.shrink_to_fit();
            self.entity_pending_joints.shrink_to_fit();
            self.pending_joint_overrides.shrink_to_fit();
            self.character_map.shrink_to_fit();
            self.pending_moves.shrink_to_fit();
            self.pending_move_idx.shrink_to_fit();
            self.pending_teleports.shrink_to_fit();
            self.pending_teleport_idx.shrink_to_fit();
            self.overlap_results.clear();
            self.overlap_results.shrink_to_fit();
            self.frame_detailed_contacts.shrink_to_fit();
            self.frame_broken_joints.shrink_to_fit();
            self.frame_character_details.shrink_to_fit();
            self.entity_colliders.shrink_to_fit();
            self.collider_hooks.shrink_to_fit();
            self.joint_break_forces.shrink_to_fit();
            self.query_buf.clear();
            self.query_buf.shrink_to_fit();
            self.pending_collider_ops.shrink_to_fit();
            self.pending_body_ops.shrink_to_fit();
            self.pending_colliders_ex.shrink_to_fit();
            self.raw_detailed_scratch.clear();
            self.raw_detailed_scratch.shrink_to_fit();
        }

        /// Rebuild `frame_character_states` sorted by external entity id (zero-alloc via scratch Vec):
        /// `[entity_id, grounded | (is_sliding_down_slope << 1), ...]`.
        pub fn refill_character_states(&mut self) {
            self.frame_character_states.clear();
            self.character_id_scratch.clear();
            self.character_id_scratch.extend(self.character_map.keys().copied());
            self.character_id_scratch.sort_unstable();
            self.frame_character_states.reserve(self.character_id_scratch.len() * 2);
            for i in 0..self.character_id_scratch.len() {
                let ext_id = self.character_id_scratch[i];
                let s = &self.character_map[&ext_id].state;
                let bits = u32::from(s.grounded) | (u32::from(s.is_sliding_down_slope) << 1);
                self.frame_character_states.push(ext_id);
                self.frame_character_states.push(bits);
            }
        }

        /// Cast a ray and return the external entity ID of the closest hit, or -1.
        /// Results (toi, normal) written to `self.raycast_result`.
        /// Uses `QueryFilter::default()` (unfiltered); see `raycast_filtered`.
        pub fn raycast(&mut self, ox: f32, oy: f32, dx: f32, dy: f32, max_toi: f32) -> i32 {
            self.raycast_filtered(ox, oy, dx, dy, max_toi, QueryFilter::default())
        }

        /// Cast a ray with a caller-supplied `QueryFilter`.
        ///
        /// The ray stays solid (`solid = true`): a ray whose origin is inside
        /// a collider hits that collider immediately at `toi = 0.0` unless it
        /// is filtered out (for example via `QUERY_USE_EXCLUDE`).
        pub fn raycast_filtered(
            &mut self,
            ox: f32,
            oy: f32,
            dx: f32,
            dy: f32,
            max_toi: f32,
            filter: QueryFilter<'_>,
        ) -> i32 {
            // Normalise the direction so `max_toi` and the reported `toi` are
            // in world units regardless of what the caller passed. Before the
            // 2026-07 audit (P1-14) both were implicitly scaled by |dir|, so an
            // un-normalised direction produced hits well past the requested
            // maximum distance.
            if !ox.is_finite()
                || !oy.is_finite()
                || !dx.is_finite()
                || !dy.is_finite()
                || !max_toi.is_finite()
                || max_toi < 0.0
            {
                return -1;
            }
            let len = (dx * dx + dy * dy).sqrt();
            if !len.is_finite() || len <= f32::EPSILON {
                return -1;
            }
            let ray = Ray::new(Vector::new(ox, oy), Vector::new(dx / len, dy / len));
            let hit_opt = {
                let qp = self.broad_phase.as_query_pipeline(
                    self.narrow_phase.query_dispatcher(),
                    &self.rigid_body_set,
                    &self.collider_set,
                    filter,
                );
                qp.cast_ray_and_get_normal(&ray, max_toi, true)
            };
            match hit_opt {
                Some((col_handle, hit)) => {
                    self.raycast_result = [
                        hit.time_of_impact,
                        hit.normal.x,
                        hit.normal.y,
                    ];
                    self.collider_handle_to_entity(col_handle)
                        .map(|id| id as i32)
                        .unwrap_or(-1)
                }
                None => -1,
            }
        }

        /// Find all entities whose colliders overlap the given AABB.
        /// Returns the count; entity IDs written to `self.overlap_results` (deduplicated).
        pub fn overlap_aabb(&mut self, min_x: f32, min_y: f32, max_x: f32, max_y: f32) -> u32 {
            self.overlap_aabb_filtered(min_x, min_y, max_x, max_y, QueryFilter::default())
        }

        /// Filtered AABB overlap query; see `overlap_aabb`.
        pub fn overlap_aabb_filtered(
            &mut self,
            min_x: f32,
            min_y: f32,
            max_x: f32,
            max_y: f32,
            filter: QueryFilter<'_>,
        ) -> u32 {
            self.overlap_results.clear();
            if !min_x.is_finite()
                || !min_y.is_finite()
                || !max_x.is_finite()
                || !max_y.is_finite()
                || min_x > max_x
                || min_y > max_y
            {
                return 0;
            }
            let aabb = Aabb::new(Vector::new(min_x, min_y), Vector::new(max_x, max_y));
            // NOTE: broad-phase conservative — a rotated or round collider whose
            // AABB overlaps but whose actual shape does not is still reported.
            // `overlap_circle` below uses the exact test; the difference is
            // documented rather than "fixed", because an AABB query with exact
            // semantics would need a cuboid shape cast and change the cost
            // profile of what is meant to be the cheap query.
            {
                let qp = self.broad_phase.as_query_pipeline(
                    self.narrow_phase.query_dispatcher(),
                    &self.rigid_body_set,
                    &self.collider_set,
                    filter,
                );
                for (col_handle, _collider) in qp.intersect_aabb_conservative(aabb) {
                    if let Some(&ext_id) = self.collider_to_entity.get(&col_handle) {
                        self.overlap_results.push(ext_id);
                    }
                }
            }
            self.overlap_results.sort_unstable();
            self.overlap_results.dedup();
            self.overlap_results.len() as u32
        }

        /// Find all entities whose colliders overlap a circle at (cx, cy) with given radius.
        /// Returns the count; entity IDs written to `self.overlap_results` (deduplicated, shared with overlap_aabb).
        pub fn overlap_circle(&mut self, cx: f32, cy: f32, radius: f32) -> u32 {
            self.overlap_circle_filtered(cx, cy, radius, QueryFilter::default())
        }

        /// Filtered circle overlap query; see `overlap_circle`.
        pub fn overlap_circle_filtered(
            &mut self,
            cx: f32,
            cy: f32,
            radius: f32,
            filter: QueryFilter<'_>,
        ) -> u32 {
            self.overlap_results.clear();
            if !cx.is_finite() || !cy.is_finite() || !radius.is_finite() || radius <= 0.0 {
                return 0;
            }
            let shape = Ball::new(radius);
            let pose = Pose::translation(cx, cy);
            {
                let qp = self.broad_phase.as_query_pipeline(
                    self.narrow_phase.query_dispatcher(),
                    &self.rigid_body_set,
                    &self.collider_set,
                    filter,
                );
                for (col_handle, _collider) in qp.intersect_shape(pose, &shape) {
                    if let Some(&ext_id) = self.collider_to_entity.get(&col_handle) {
                        self.overlap_results.push(ext_id);
                    }
                }
            }
            self.overlap_results.sort_unstable();
            self.overlap_results.dedup();
            self.overlap_results.len() as u32
        }

        // --- C6.2 extended readbacks & spatial queries (written into `self.query_buf`) ---

        /// Read live rigid body state into `self.query_buf` (32 bytes = 8 × f32):
        /// `[vx, vy, angvel, mass, inertia, sleeping, enabled, body_type]`.
        pub fn body_state(&mut self, ext_id: u32) -> u32 {
            self.query_buf.clear();
            let Some(&h) = self.body_handles.get(&ext_id) else {
                return 0;
            };
            let Some(rb) = self.rigid_body_set.get(h) else {
                return 0;
            };
            let lv = rb.linvel();
            let bt = match rb.body_type() {
                RigidBodyType::Dynamic => 0.0f32,
                RigidBodyType::Fixed => 1.0,
                RigidBodyType::KinematicPositionBased => 2.0,
                RigidBodyType::KinematicVelocityBased => 3.0,
            };
            let vals = [
                lv.x,
                lv.y,
                rb.angvel(),
                rb.mass(),
                rb.mass_properties().local_mprops.principal_inertia(),
                if rb.is_sleeping() { 1.0 } else { 0.0 },
                if rb.is_enabled() { 1.0 } else { 0.0 },
                bt,
            ];
            self.query_buf.reserve(32);
            for v in vals {
                self.query_buf.extend_from_slice(&v.to_le_bytes());
            }
            1
        }

        /// Cast a ray and return ALL hits sorted by ascending TOI into `self.query_buf`.
        /// Each record is 16 bytes: `[entity_id: u32, toi: f32, nx: f32, ny: f32]`.
        #[allow(clippy::too_many_arguments)]
        pub fn raycast_all_filtered(
            &mut self,
            ox: f32,
            oy: f32,
            dx: f32,
            dy: f32,
            max_toi: f32,
            filter: QueryFilter<'_>,
        ) -> u32 {
            self.query_buf.clear();
            if !ox.is_finite()
                || !oy.is_finite()
                || !dx.is_finite()
                || !dy.is_finite()
                || !max_toi.is_finite()
                || max_toi < 0.0
            {
                return 0;
            }
            let len = (dx * dx + dy * dy).sqrt();
            if !len.is_finite() || len <= f32::EPSILON {
                return 0;
            }
            let ray = Ray::new(Vector::new(ox, oy), Vector::new(dx / len, dy / len));
            let mut hits: Vec<(u32, f32, f32, f32)> = Vec::new();
            {
                let qp = self.broad_phase.as_query_pipeline(
                    self.narrow_phase.query_dispatcher(),
                    &self.rigid_body_set,
                    &self.collider_set,
                    filter,
                );
                for (col_handle, _collider, hit) in qp.intersect_ray(ray, max_toi, true) {
                    if let Some(&ext_id) = self.collider_to_entity.get(&col_handle) {
                        hits.push((ext_id, hit.time_of_impact, hit.normal.x, hit.normal.y));
                    }
                }
            }
            hits.sort_by(|a, b| a.1.total_cmp(&b.1).then_with(|| a.0.cmp(&b.0)));
            self.query_buf.reserve(hits.len() * 16);
            for (id, toi, nx, ny) in &hits {
                self.query_buf.extend_from_slice(&id.to_le_bytes());
                self.query_buf.extend_from_slice(&toi.to_le_bytes());
                self.query_buf.extend_from_slice(&nx.to_le_bytes());
                self.query_buf.extend_from_slice(&ny.to_le_bytes());
            }
            hits.len() as u32
        }

        /// Sweep a shape along `(vx, vy)` up to `max_toi`. Returns closest hit entity ID or -1.
        /// Writes 28 bytes into `self.query_buf`: `[toi, w1x, w1y, w2x, w2y, nx, ny]`.
        #[allow(clippy::too_many_arguments)]
        pub fn cast_shape_filtered(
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
            filter: QueryFilter<'_>,
        ) -> i32 {
            self.query_buf.clear();
            let Some(shape) = crate::physics_ext::build_shape_from_ext(shape_kind, p0, p1, &[]) else {
                return -1;
            };
            if !px.is_finite()
                || !py.is_finite()
                || !rot.is_finite()
                || !vx.is_finite()
                || !vy.is_finite()
                || !max_toi.is_finite()
                || max_toi < 0.0
            {
                return -1;
            }
            let pose = Pose::new(Vector::new(px, py), rot);
            let opts = rapier2d::parry::query::ShapeCastOptions {
                max_time_of_impact: max_toi,
                stop_at_penetration: true,
                ..Default::default()
            };
            let hit = {
                let qp = self.broad_phase.as_query_pipeline(
                    self.narrow_phase.query_dispatcher(),
                    &self.rigid_body_set,
                    &self.collider_set,
                    filter,
                );
                qp.cast_shape(&pose, Vector::new(vx, vy), &*shape, opts)
            };
            match hit {
                Some((col_handle, h)) => {
                    let vals = [
                        h.time_of_impact,
                        h.witness1.x,
                        h.witness1.y,
                        h.witness2.x,
                        h.witness2.y,
                        h.normal1.x,
                        h.normal1.y,
                    ];
                    self.query_buf.reserve(28);
                    for v in vals {
                        self.query_buf.extend_from_slice(&v.to_le_bytes());
                    }
                    self.collider_handle_to_entity(col_handle)
                        .map(|id| id as i32)
                        .unwrap_or(-1)
                }
                None => -1,
            }
        }

        /// Project `(x, y)` onto the nearest collider surface. Returns entity ID or -1.
        /// Writes 16 bytes into `self.query_buf`: `[px: f32, py: f32, is_inside: u32, dist: f32]`.
        pub fn project_point_filtered(
            &mut self,
            x: f32,
            y: f32,
            solid: bool,
            filter: QueryFilter<'_>,
        ) -> i32 {
            self.query_buf.clear();
            if !x.is_finite() || !y.is_finite() {
                return -1;
            }
            let pt = Vector::new(x, y);
            let hit = {
                let qp = self.broad_phase.as_query_pipeline(
                    self.narrow_phase.query_dispatcher(),
                    &self.rigid_body_set,
                    &self.collider_set,
                    filter,
                );
                qp.project_point(pt, f32::MAX, solid)
            };
            match hit {
                Some((col_handle, proj)) => {
                    let dx = proj.point.x - x;
                    let dy = proj.point.y - y;
                    let dist = (dx * dx + dy * dy).sqrt();
                    self.query_buf.reserve(16);
                    self.query_buf.extend_from_slice(&proj.point.x.to_le_bytes());
                    self.query_buf.extend_from_slice(&proj.point.y.to_le_bytes());
                    self.query_buf
                        .extend_from_slice(&u32::from(proj.is_inside).to_le_bytes());
                    self.query_buf.extend_from_slice(&dist.to_le_bytes());
                    self.collider_handle_to_entity(col_handle)
                        .map(|id| id as i32)
                        .unwrap_or(-1)
                }
                None => -1,
            }
        }

        /// Find all entities whose colliders contain point `(x, y)`.
        /// Writes sorted, deduplicated `u32` entity IDs into `self.query_buf`.
        pub fn query_point_filtered(&mut self, x: f32, y: f32, filter: QueryFilter<'_>) -> u32 {
            self.query_buf.clear();
            if !x.is_finite() || !y.is_finite() {
                return 0;
            }
            let pt = Vector::new(x, y);
            let mut ids: Vec<u32> = Vec::new();
            {
                let qp = self.broad_phase.as_query_pipeline(
                    self.narrow_phase.query_dispatcher(),
                    &self.rigid_body_set,
                    &self.collider_set,
                    filter,
                );
                for (col_handle, _collider) in qp.intersect_point(pt) {
                    if let Some(&ext_id) = self.collider_to_entity.get(&col_handle) {
                        ids.push(ext_id);
                    }
                }
            }
            ids.sort_unstable();
            ids.dedup();
            self.query_buf.reserve(ids.len() * 4);
            for id in &ids {
                self.query_buf.extend_from_slice(&id.to_le_bytes());
            }
            ids.len() as u32
        }

        /// Return closest entity ID to `(x, y)` (or -1) and write signed-aware distance record
        /// into `self.query_buf` (16 bytes): `[dist: f32, px: f32, py: f32, is_inside: u32]`.
        pub fn distance_filtered(&mut self, x: f32, y: f32, filter: QueryFilter<'_>) -> i32 {
            self.query_buf.clear();
            if !x.is_finite() || !y.is_finite() {
                return -1;
            }
            let pt = Vector::new(x, y);
            let hit = {
                let qp = self.broad_phase.as_query_pipeline(
                    self.narrow_phase.query_dispatcher(),
                    &self.rigid_body_set,
                    &self.collider_set,
                    filter,
                );
                qp.project_point(pt, f32::MAX, false)
            };
            match hit {
                Some((col_handle, proj)) => {
                    let dx = proj.point.x - x;
                    let dy = proj.point.y - y;
                    let raw_dist = (dx * dx + dy * dy).sqrt();
                    let signed = if proj.is_inside { -raw_dist } else { raw_dist };
                    self.query_buf.reserve(16);
                    self.query_buf.extend_from_slice(&signed.to_le_bytes());
                    self.query_buf.extend_from_slice(&proj.point.x.to_le_bytes());
                    self.query_buf.extend_from_slice(&proj.point.y.to_le_bytes());
                    self.query_buf
                        .extend_from_slice(&u32::from(proj.is_inside).to_le_bytes());
                    self.collider_handle_to_entity(col_handle)
                        .map(|id| id as i32)
                        .unwrap_or(-1)
                }
                None => -1,
            }
        }

        /// Find all entities overlapping an arbitrary shape at `(px, py, rot)`.
        /// Writes sorted, deduplicated `u32` entity IDs into `self.query_buf`.
        #[allow(clippy::too_many_arguments)]
        pub fn overlap_shape_filtered(
            &mut self,
            shape_kind: u8,
            px: f32,
            py: f32,
            rot: f32,
            p0: f32,
            p1: f32,
            filter: QueryFilter<'_>,
        ) -> u32 {
            self.query_buf.clear();
            if !px.is_finite() || !py.is_finite() || !rot.is_finite() {
                return 0;
            }
            let Some(shape) = crate::physics_ext::build_shape_from_ext(shape_kind, p0, p1, &[]) else {
                return 0;
            };
            let pose = Pose::new(Vector::new(px, py), rot);
            let mut ids: Vec<u32> = Vec::new();
            {
                let qp = self.broad_phase.as_query_pipeline(
                    self.narrow_phase.query_dispatcher(),
                    &self.rigid_body_set,
                    &self.collider_set,
                    filter,
                );
                for (col_handle, _collider) in qp.intersect_shape(pose, &*shape) {
                    if let Some(&ext_id) = self.collider_to_entity.get(&col_handle) {
                        ids.push(ext_id);
                    }
                }
            }
            ids.sort_unstable();
            ids.dedup();
            self.query_buf.reserve(ids.len() * 4);
            for id in &ids {
                self.query_buf.extend_from_slice(&id.to_le_bytes());
            }
            ids.len() as u32
        }

        // --- Private event translation helpers ---

        fn collider_handle_to_entity(&self, handle: ColliderHandle) -> Option<u32> {
            self.collider_to_entity.get(&handle).copied()
        }

        fn translate_collision(&mut self, event: CollisionEvent) {
            let h1 = event.collider1();
            let h2 = event.collider2();

            if let (Some(entity_a), Some(entity_b)) =
                (self.collider_handle_to_entity(h1), self.collider_handle_to_entity(h2))
            {
                self.frame_collision_events.push(HyperionCollisionEvent {
                    entity_a,
                    entity_b,
                    event_type: if event.started() { 0 } else { 1 },
                    is_sensor: if event.sensor() { 1 } else { 0 },
                    removed: if event.removed() { 1 } else { 0 },
                    _pad: 0,
                });
            }
        }

        fn translate_contact_force(&mut self, event: ContactForceEvent) {
            if let (Some(entity_a), Some(entity_b)) = (
                self.collider_handle_to_entity(event.collider1),
                self.collider_handle_to_entity(event.collider2),
            ) {
                self.frame_contact_force_events.push(HyperionContactForceEvent {
                    entity_a,
                    entity_b,
                    total_force_magnitude: event.total_force_magnitude,
                    max_force_direction_x: event.max_force_direction.x,
                    max_force_direction_y: event.max_force_direction.y,
                });
            }
        }
    }

    impl Default for HyperionPhysicsWorld {
        fn default() -> Self {
            Self::new()
        }
    }

    /// Zero-allocation event collector replacing `std::sync::mpsc::channel` (C6.1/C6.2).
    struct DirectEventCollector {
        collisions: std::sync::Mutex<Vec<CollisionEvent>>,
        forces: std::sync::Mutex<Vec<ContactForceEvent>>,
        detailed: std::sync::Mutex<Vec<crate::physics_ext::HyperionDetailedContact>>,
        tick: u32,
    }

    impl EventHandler for DirectEventCollector {
        fn handle_collision_event(
            &self,
            _bodies: &RigidBodySet,
            colliders: &ColliderSet,
            event: CollisionEvent,
            contact_pair: Option<&ContactPair>,
        ) {
            if let Ok(mut buf) = self.collisions.lock() {
                buf.push(event);
            }
            if let Ok(mut dbuf) = self.detailed.lock() {
                let mut flags = if event.started() {
                    crate::physics_ext::DETAILED_FLAG_STARTED
                } else {
                    crate::physics_ext::DETAILED_FLAG_STOPPED
                };
                if event.sensor() {
                    flags |= crate::physics_ext::DETAILED_FLAG_SENSOR;
                }
                if event.removed() {
                    flags |= crate::physics_ext::DETAILED_FLAG_REMOVED;
                }
                let c1 = colliders.get(event.collider1());
                let (px, py, nx, ny, val) = if let Some(cp) = contact_pair
                    && let Some(m) = cp.manifolds.first()
                {
                    let n = m.data.normal;
                    let (p, dist) = m
                        .points
                        .first()
                        .map(|pt| {
                            let wp = c1
                                .map(|c| c.position().transform_point(pt.local_p1))
                                .unwrap_or(pt.local_p1);
                            (wp, pt.dist)
                        })
                        .unwrap_or((Vector::ZERO, 0.0));
                    (p.x, p.y, n.x, n.y, dist)
                } else {
                    (0.0, 0.0, 0.0, 0.0, 0.0)
                };
                let ea = c1.map(|c| c.user_data as u32).unwrap_or(0);
                let eb = colliders
                    .get(event.collider2())
                    .map(|c| c.user_data as u32)
                    .unwrap_or(0);
                dbuf.push(crate::physics_ext::HyperionDetailedContact {
                    entity_a: ea,
                    entity_b: eb,
                    tick: self.tick,
                    flags,
                    px,
                    py,
                    nx,
                    ny,
                    value: val,
                });
            }
        }

        fn handle_contact_force_event(
            &self,
            _dt: f32,
            _bodies: &RigidBodySet,
            colliders: &ColliderSet,
            contact_pair: &ContactPair,
            total_force_magnitude: f32,
        ) {
            let max_dir = contact_pair
                .manifolds
                .first()
                .map(|m| m.data.normal)
                .unwrap_or(Vector::ZERO);
            if let Ok(mut buf) = self.forces.lock() {
                buf.push(ContactForceEvent {
                    collider1: contact_pair.collider1,
                    collider2: contact_pair.collider2,
                    total_force: max_dir * total_force_magnitude,
                    total_force_magnitude,
                    max_force_direction: max_dir,
                    max_force_magnitude: total_force_magnitude,
                });
            }
            if let Ok(mut dbuf) = self.detailed.lock() {
                let c1 = colliders.get(contact_pair.collider1);
                let (px, py) = if let Some(m) = contact_pair.manifolds.first()
                    && let Some(pt) = m.points.first()
                {
                    let wp = c1
                        .map(|c| c.position().transform_point(pt.local_p1))
                        .unwrap_or(pt.local_p1);
                    (wp.x, wp.y)
                } else {
                    (0.0, 0.0)
                };
                let ea = c1.map(|c| c.user_data as u32).unwrap_or(0);
                let eb = colliders
                    .get(contact_pair.collider2)
                    .map(|c| c.user_data as u32)
                    .unwrap_or(0);
                dbuf.push(crate::physics_ext::HyperionDetailedContact {
                    entity_a: ea,
                    entity_b: eb,
                    tick: self.tick,
                    flags: crate::physics_ext::DETAILED_FLAG_FORCE,
                    px,
                    py,
                    nx: max_dir.x,
                    ny: max_dir.y,
                    value: total_force_magnitude,
                });
            }
        }
    }
}

#[cfg(feature = "physics-2d")]
pub use world::*;

// ---------------------------------------------------------------------------
// physics_sync_pre — consume pending bodies/colliders into Rapier
// ---------------------------------------------------------------------------

#[cfg(feature = "physics-2d")]
pub fn physics_sync_pre(
    store: &mut crate::store::HyperionStore,
    physics: &mut HyperionPhysicsWorld,
    dt: f32,
) {
    use rapier2d::prelude::*;
    use crate::components::Rotation;

    // Pass 1: Consume pending_bodies (BTreeMap order = deterministic ext_id order)
    if !physics.pending_bodies.is_empty() {
        let queued = std::mem::take(&mut physics.pending_bodies);
        for (ext_id, pending) in queued {
            let Some(slot) = store.slot_of(ext_id) else {
                continue;
            };
            let translation = Vector::new(store.pos[slot][0], store.pos[slot][1]);
            let angle = if store.is_2d(slot) {
                store.rot[slot][0]
            } else {
                Rotation(glam::Quat::from_array(store.rot[slot]))
                    .z_angle()
                    .unwrap_or(0.0)
            };

            let mut rb_builder = match pending.body_type {
                0 => RigidBodyBuilder::dynamic(),
                1 => RigidBodyBuilder::fixed(),
                2 => RigidBodyBuilder::kinematic_position_based(),
                3 => RigidBodyBuilder::kinematic_velocity_based(),
                _ => continue,
            }
            .translation(translation)
            .rotation(angle)
            .gravity_scale(pending.gravity_scale)
            .linear_damping(pending.linear_damping)
            .angular_damping(pending.angular_damping)
            .ccd_enabled(pending.ccd_enabled)
            .locked_axes(crate::physics_ext::decode_locked_axes(pending.locked_axes))
            .can_sleep(pending.can_sleep)
            .enabled(pending.enabled)
            .dominance_group(pending.dominance);
            if pending.soft_ccd > 0.0 && pending.soft_ccd.is_finite() {
                rb_builder = rb_builder.soft_ccd_prediction(pending.soft_ccd);
            }
            if let Some([vx, vy]) = pending.linvel {
                rb_builder = rb_builder.linvel(Vector::new(vx, vy));
            }
            if let Some(av) = pending.angvel {
                rb_builder = rb_builder.angvel(av);
            }
            let rb = rb_builder.build();

            let is_kinematic = pending.body_type == 2;
            let handle = physics.rigid_body_set.insert(rb);
            physics.track_body_inserted(ext_id, handle, is_kinematic);
            store.set_physics_controlled(slot, true);
            physics.queries_dirty = true;
        }
    }

    // Pass 2: Consume pending_colliders (entities now have body_handles)
    if !physics.pending_colliders.is_empty() {
        let queued = std::mem::take(&mut physics.pending_colliders);
        for (ext_id, pending) in queued {
            let Some(&body_handle) = physics.body_handles.get(&ext_id) else {
                store.entity_map.note_rejected_id();
                continue;
            };
            if let Some(builder) = build_collider_shape(&pending) {
                let collider = builder.user_data(ext_id as u128).build();
                let col_handle = physics.collider_set.insert_with_parent(
                    collider,
                    body_handle,
                    &mut physics.rigid_body_set,
                );
                physics.collider_to_entity.insert(col_handle, ext_id);
                physics.collider_handles.insert(ext_id, col_handle);
                physics.entity_colliders.entry(ext_id).or_default().push(col_handle);
                physics.queries_dirty = true;
            } else {
                store.entity_map.note_rejected_id();
            }
        }
    }

    // Pass 2b-ex: Consume pending_colliders_ex (C6.2 multi-collider & extended shapes)
    if !physics.pending_colliders_ex.is_empty() {
        let mut queued = std::mem::take(&mut physics.pending_colliders_ex);
        for p in queued.drain(..) {
            attach_collider_ex(&p, store, physics);
        }
        physics.pending_colliders_ex = queued;
    }

    // Pass 2b-ops: Flush deferred C6.2 collider material / 32-bit group mutators
    if !physics.pending_collider_ops.is_empty() {
        let mut ops = std::mem::take(&mut physics.pending_collider_ops);
        for cmd in ops.drain(..) {
            crate::physics_commands::apply_deferred_collider_op(&cmd, store, physics);
        }
        physics.pending_collider_ops = ops;
    }

    // Pass 2a: Apply pending forces/impulses/torques/resets AFTER body and collider creation
    // so Rapier has computed mass and angular inertia.
    if !physics.pending_body_forces.is_empty() {
        let queued = std::mem::take(&mut physics.pending_body_forces);
        for (ext_id, f) in queued {
            let Some(&handle) = physics.body_handles.get(&ext_id) else {
                continue;
            };
            let Some(rb) = physics.rigid_body_set.get_mut(handle) else {
                continue;
            };
            if f.reset_forces {
                rb.reset_forces(true);
                rb.reset_torques(true);
            }
            if (f.force[0] != 0.0 || f.force[1] != 0.0)
                && f.force[0].is_finite()
                && f.force[1].is_finite()
            {
                rb.add_force(Vector::new(f.force[0], f.force[1]), true);
            }
            if f.torque_force != 0.0 && f.torque_force.is_finite() {
                rb.add_torque(f.torque_force, true);
            }
            if (f.impulse[0] != 0.0 || f.impulse[1] != 0.0)
                && f.impulse[0].is_finite()
                && f.impulse[1].is_finite()
            {
                rb.apply_impulse(Vector::new(f.impulse[0], f.impulse[1]), true);
            }
            if (f.torque_impulse != 0.0) && f.torque_impulse.is_finite() {
                rb.apply_torque_impulse(f.torque_impulse, true);
            }
        }
    }

    // Pass 2a-ops: Flush deferred C6.2 body ops (mass props, force/impulse at point)
    if !physics.pending_body_ops.is_empty() {
        let mut ops = std::mem::take(&mut physics.pending_body_ops);
        for cmd in ops.drain(..) {
            crate::physics_commands::apply_deferred_body_op(&cmd, physics);
        }
        physics.pending_body_ops = ops;
    }

    // Pass 2b: Consume queued teleports.
    if !physics.pending_teleports.is_empty() {
        physics.pending_teleport_idx.clear();
        let queued = std::mem::take(&mut physics.pending_teleports);
        for t in queued {
            let Some(&handle) = physics.body_handles.get(&t.ext_id) else {
                continue;
            };
            let Some(body) = physics.rigid_body_set.get_mut(handle) else {
                continue;
            };
            body.set_translation(Vector::new(t.x, t.y), true);
            if let Some(rot) = t.rot {
                body.set_rotation(rapier2d::math::Rotation::from_angle(rot), true);
            }
            if body.is_kinematic() {
                body.set_next_kinematic_translation(Vector::new(t.x, t.y));
                if let Some(rot) = t.rot {
                    body.set_next_kinematic_rotation(rapier2d::math::Rotation::from_angle(rot));
                }
            }
            if t.zero_velocity {
                body.set_linvel(Vector::new(0.0, 0.0), true);
                body.set_angvel(0.0, true);
                body.reset_forces(true);
                body.reset_torques(true);
            }
            if let Some(slot) = store.slot_of(t.ext_id) {
                store.pos[slot][0] = t.x;
                store.pos[slot][1] = t.y;
                if let Some(rot) = t.rot {
                    if store.is_2d(slot) {
                        store.rot[slot][0] = rot;
                    } else {
                        store.rot[slot] = glam::Quat::from_rotation_z(rot).to_array();
                    }
                }
                store.mark_physics_teleport_snap(slot);
                store.dirty_tracker.mark_transform_dirty(slot);
            }
        }
    }

    // Pass 3: Kinematic body sync — O(K) over tracked kinematic bodies only (C6.1).
    for &(ext_id, handle) in &physics.kinematic_bodies {
        let Some(slot) = store.slot_of(ext_id) else {
            continue;
        };
        let Some(body) = physics.rigid_body_set.get_mut(handle) else {
            continue;
        };
        if body.body_type() == RigidBodyType::KinematicPositionBased {
            let [x, y, _] = store.pos[slot];
            body.set_next_kinematic_translation(Vector::new(x, y));
            let angle = if store.is_2d(slot) {
                Some(store.rot[slot][0])
            } else {
                Rotation(glam::Quat::from_array(store.rot[slot])).z_angle()
            };
            if let Some(a) = angle {
                body.set_next_kinematic_rotation(rapier2d::math::Rotation::from_angle(a));
            }
        }
    }

    // Pass 4: Consume pending joints (AFTER all bodies exist in Rapier)
    physics.pending_joint_idx.clear();
    physics.entity_pending_joints.clear();
    let mut queued_joints = std::mem::take(&mut physics.pending_joints);
    for pending in queued_joints.drain(..) {
        let Some(&handle_a) = physics.body_handles.get(&pending.entity_a_ext) else {
            physics.pending_joint_overrides.remove(&pending.joint_id);
            continue;
        };
        let Some(&handle_b) = physics.body_handles.get(&pending.entity_b_ext) else {
            physics.pending_joint_overrides.remove(&pending.joint_id);
            continue;
        };

        let (mut joint, kind): (GenericJoint, u8) = match pending.joint_type {
            PendingJointType::Revolute { anchor_ax, anchor_ay } => {
                if !anchor_ax.is_finite() || !anchor_ay.is_finite() {
                    physics.pending_joint_overrides.remove(&pending.joint_id);
                    continue;
                }
                (
                    RevoluteJointBuilder::new()
                        .local_anchor1(point![anchor_ax, anchor_ay].into())
                        .build()
                        .into(),
                    crate::physics::types::JOINT_KIND_REVOLUTE,
                )
            }
            PendingJointType::Prismatic { axis_x, axis_y } => {
                let len = (axis_x * axis_x + axis_y * axis_y).sqrt();
                if !len.is_finite() || len <= f32::EPSILON {
                    physics.pending_joint_overrides.remove(&pending.joint_id);
                    continue;
                }
                (
                    PrismaticJointBuilder::new(vector![axis_x / len, axis_y / len].into())
                        .build()
                        .into(),
                    crate::physics::types::JOINT_KIND_PRISMATIC,
                )
            }
            PendingJointType::Fixed => (
                FixedJointBuilder::new().build().into(),
                crate::physics::types::JOINT_KIND_FIXED,
            ),
            PendingJointType::Rope { max_dist } => {
                if !max_dist.is_finite() || max_dist < 0.0 {
                    physics.pending_joint_overrides.remove(&pending.joint_id);
                    continue;
                }
                (
                    RopeJointBuilder::new(max_dist).build().into(),
                    crate::physics::types::JOINT_KIND_ROPE,
                )
            }
            PendingJointType::Spring { rest_length } => {
                if !rest_length.is_finite() || rest_length < 0.0 {
                    physics.pending_joint_overrides.remove(&pending.joint_id);
                    continue;
                }
                (
                    SpringJointBuilder::new(rest_length, 100.0, 5.0).build().into(),
                    crate::physics::types::JOINT_KIND_SPRING,
                )
            }
            PendingJointType::Distance { dist } => {
                if !dist.is_finite() || dist < 0.0 {
                    physics.pending_joint_overrides.remove(&pending.joint_id);
                    continue;
                }
                let mut j: GenericJoint = RopeJointBuilder::new(dist).build().into();
                j.set_limits(JointAxis::LinX, [dist, dist]);
                (j, crate::physics::types::JOINT_KIND_DISTANCE)
            }
            PendingJointType::PinSlot { axis_x, axis_y } => {
                let len = (axis_x * axis_x + axis_y * axis_y).sqrt();
                if !len.is_finite() || len <= f32::EPSILON {
                    physics.pending_joint_overrides.remove(&pending.joint_id);
                    continue;
                }
                (
                    PinSlotJointBuilder::new(vector![axis_x / len, axis_y / len].into())
                        .build()
                        .into(),
                    crate::physics::types::JOINT_KIND_PIN_SLOT,
                )
            }
        };

        let mut break_force = None;
        if let Some(ov) = physics.pending_joint_overrides.remove(&pending.joint_id) {
            break_force = ov.break_force;
            crate::physics_commands::apply_pending_joint_overrides(&mut joint, kind, &ov);
        }

        let jh = physics.impulse_joint_set.insert(handle_a, handle_b, joint, true);
        if let Some(bf) = break_force
            && bf.is_finite()
            && bf > 0.0
        {
            physics.joint_break_forces.insert(pending.joint_id, bf);
        }
        physics.track_joint_inserted(
            pending.joint_id,
            JointEntry {
                handle: jh,
                entity_a: pending.entity_a_ext,
                entity_b: pending.entity_b_ext,
                kind,
            },
        );
    }
    physics.pending_joints = queued_joints;

    // Pass 5: Character controller moves.
    physics.pending_move_idx.clear();
    for (ext_id, dx, dy) in physics.pending_moves.drain(..) {
        let Some(entry) = physics.character_map.get_mut(&ext_id) else {
            continue;
        };
        let Some(&body_handle) = physics.body_handles.get(&ext_id) else {
            continue;
        };

        let body = &physics.rigid_body_set[body_handle];
        if !body.is_kinematic() {
            continue;
        }
        let colliders_slice = body.colliders();
        if colliders_slice.is_empty() {
            continue;
        }

        let collider = &physics.collider_set[colliders_slice[0]];
        let shape = collider.shared_shape().clone();
        let pos = *body.position();

        let mut desired = Vector::new(dx, dy);
        if entry.follow_moving_platform
            && let Some((plat_id, prev_pos)) = entry.last_ground_body
            && let Some(&plat_h) = physics.body_handles.get(&plat_id)
            && let Some(plat_rb) = physics.rigid_body_set.get(plat_h)
        {
            let cur_p = plat_rb.translation();
            desired.x += cur_p.x - prev_pos[0];
            desired.y += cur_p.y - prev_pos[1];
        }

        let mut collisions = Vec::new();
        let corrected = {
            let qp = physics.broad_phase.as_query_pipeline(
                physics.narrow_phase.query_dispatcher(),
                &physics.rigid_body_set,
                &physics.collider_set,
                QueryFilter::default()
                    .exclude_sensors()
                    .exclude_rigid_body(body_handle)
                    .groups(collider.collision_groups()),
            );
            entry.controller.move_shape(
                dt,
                &qp,
                &*shape,
                &pos,
                desired,
                |c| collisions.push(c),
            )
        };

        if entry.apply_impulses_to_dynamic && !collisions.is_empty() {
            let char_mass = entry.mass_override.max(0.01);
            let mut qp_mut = physics.broad_phase.as_query_pipeline_mut(
                physics.narrow_phase.query_dispatcher(),
                &mut physics.rigid_body_set,
                &mut physics.collider_set,
                QueryFilter::default()
                    .exclude_sensors()
                    .exclude_rigid_body(body_handle),
            );
            entry.controller.solve_character_collision_impulses(
                dt,
                &mut qp_mut,
                &*shape,
                char_mass,
                &collisions,
            );
        }

        entry.last_ground_body = None;
        if corrected.grounded && entry.follow_moving_platform {
            for c in &collisions {
                if let Some(&gid) = physics.collider_to_entity.get(&c.handle)
                    && let Some(&gh) = physics.body_handles.get(&gid)
                    && let Some(grb) = physics.rigid_body_set.get(gh)
                    && grb.is_kinematic()
                {
                    let gt = grb.translation();
                    entry.last_ground_body = Some((gid, [gt.x, gt.y]));
                    break;
                }
            }
        }

        let body_mut = &mut physics.rigid_body_set[body_handle];
        let cur_translation = body_mut.translation();
        let new_pos = Vector::new(
            cur_translation.x + corrected.translation.x,
            cur_translation.y + corrected.translation.y,
        );
        body_mut.set_next_kinematic_translation(new_pos);

        entry.state.grounded = corrected.grounded;
        entry.state.is_sliding_down_slope = corrected.is_sliding_down_slope;
        physics.frame_character_details.push(crate::physics_ext::HyperionCharacterDetail {
            entity_id: ext_id,
            dx: corrected.translation.x,
            dy: corrected.translation.y,
            collision_count: collisions.len() as u32,
        });
    }
}

/// The rigid-body pairs a collider is tested against, from whether it is a
/// sensor.
///
/// Rapier's default (dynamic-dynamic, dynamic-kinematic, dynamic-fixed) drops
/// the kinematic-fixed and kinematic-kinematic pairs, so a kinematic character
/// walking into a fixed trigger zone fired nothing. A sensor takes those two
/// pairs too. Rapier drops a pair only when BOTH colliders reject it, so the
/// sensor's side is enough, and a sensor pair is an intersection test: no
/// contacts, no forces. Solids keep the default: kinematic-fixed and
/// kinematic-kinematic contacts would fire contact events within the
/// prediction distance for pairs no solver ever pushes apart.
///
/// Applied wherever a collider gets its type: `build_collider_shape`, the live
/// `SetColliderSensor` and the snapshot restore. The types derive from
/// `is_sensor`, which the snapshot already carries.
#[cfg(feature = "physics-2d")]
pub(crate) fn collision_types_for(is_sensor: bool) -> rapier2d::prelude::ActiveCollisionTypes {
    use rapier2d::prelude::ActiveCollisionTypes;
    if is_sensor {
        ActiveCollisionTypes::default()
            | ActiveCollisionTypes::KINEMATIC_FIXED
            | ActiveCollisionTypes::KINEMATIC_KINEMATIC
    } else {
        ActiveCollisionTypes::default()
    }
}

#[cfg(feature = "physics-2d")]
fn build_collider_shape(pending: &PendingCollider) -> Option<rapier2d::prelude::ColliderBuilder> {
    use rapier2d::prelude::*;
    let p = &pending.shape_params;
    // Validate before handing anything to Rapier.
    //
    // A negative radius produced an inverted AABB that could never overlap
    // anything in the BVH (an invisible collider that still carried mass), and a
    // NaN dimension produced a NaN mass that propagated back into the ECS
    // transform and from there into the GPU model matrix
    // (audit 2026-07, P1-13).
    let builder = match pending.shape_type {
        0 => {
            if !(p[0].is_finite() && p[0] > 0.0) {
                return None;
            }
            ColliderBuilder::ball(p[0])
        }
        1 => {
            if !(p[0].is_finite() && p[1].is_finite() && p[0] > 0.0 && p[1] > 0.0) {
                return None;
            }
            ColliderBuilder::cuboid(p[0] / 2.0, p[1] / 2.0)
        }
        2 => {
            // params are (half_height, radius) — matches the TS overload
            // `collider('capsule', { halfHeight, radius })`.
            if !(p[0].is_finite() && p[1].is_finite() && p[0] > 0.0 && p[1] > 0.0) {
                return None;
            }
            ColliderBuilder::capsule_y(p[0], p[1])
        }
        3 => {
            // params are (ax, ay, bx, by) — matches `collider('segment', { ax, ay, bx, by })`.
            let seg_len = (p[2] - p[0]).hypot(p[3] - p[1]);
            if !(p.iter().all(|v| v.is_finite()) && seg_len.is_finite() && seg_len > 0.0) {
                return None;
            }
            ColliderBuilder::segment(Vector::new(p[0], p[1]), Vector::new(p[2], p[3]))
        }
        _ => return None,
    };
    if !(pending.density.is_finite()
        && pending.restitution.is_finite()
        && pending.friction.is_finite())
    {
        return None;
    }
    let mut builder = builder
        .density(pending.density)
        .restitution(pending.restitution)
        .friction(pending.friction)
        .sensor(pending.is_sensor)
        .active_collision_types(collision_types_for(pending.is_sensor))
        .collision_groups(InteractionGroups::new(
            Group::from_bits_truncate(pending.groups & 0xFFFF),
            Group::from_bits_truncate(pending.groups >> 16),
            InteractionTestMode::And,
        ));

    let mut events = ActiveEvents::empty();
    if pending.active_events & 0x01 != 0 {
        events |= ActiveEvents::COLLISION_EVENTS;
    }
    if pending.active_events & 0x02 != 0 {
        events |= ActiveEvents::CONTACT_FORCE_EVENTS;
    }
    if events != ActiveEvents::empty() {
        builder = builder.active_events(events);
    }

    Some(builder)
}

/// Build and attach/insert an extended collider from `PendingColliderEx` (C6.2).
#[cfg(feature = "physics-2d")]
pub(crate) fn attach_collider_ex(
    p: &PendingColliderEx,
    store: &mut crate::store::HyperionStore,
    physics: &mut HyperionPhysicsWorld,
) -> Option<rapier2d::prelude::ColliderHandle> {
    use rapier2d::prelude::*;
    use crate::physics_ext::{
        COLLIDER_EX_APPEND, COLLIDER_EX_CONVEYOR, COLLIDER_EX_ONE_WAY, COLLIDER_EX_STANDALONE,
        ColliderHookEntry, build_shape_from_ext,
    };

    let Some(shape) = build_shape_from_ext(p.shape_kind, p.p0, p.p1, &p.extra) else {
        store.entity_map.note_rejected_id();
        return None;
    };

    let mut builder = ColliderBuilder::new(shape)
        .sensor(p.is_sensor)
        .active_collision_types(collision_types_for(p.is_sensor))
        .user_data(p.ext_id as u128);

    let mut events = ActiveEvents::empty();
    if p.active_events & 0x01 != 0 {
        events |= ActiveEvents::COLLISION_EVENTS;
    }
    if p.active_events & 0x02 != 0 {
        events |= ActiveEvents::CONTACT_FORCE_EVENTS;
    }
    if events != ActiveEvents::empty() {
        builder = builder.active_events(events);
    }

    let one_way = (p.flags & COLLIDER_EX_ONE_WAY) != 0;
    let conveyor = (p.flags & COLLIDER_EX_CONVEYOR) != 0;
    if one_way || conveyor {
        builder = builder.active_hooks(ActiveHooks::FILTER_CONTACT_PAIRS | ActiveHooks::MODIFY_SOLVER_CONTACTS);
    }

    let standalone = (p.flags & COLLIDER_EX_STANDALONE) != 0;
    let append = (p.flags & COLLIDER_EX_APPEND) != 0;

    let col_handle = if standalone {
        if let Some(slot) = store.slot_of(p.ext_id) {
            let [x, y, _] = store.pos[slot];
            let angle = if store.is_2d(slot) {
                store.rot[slot][0]
            } else {
                crate::components::Rotation(glam::Quat::from_array(store.rot[slot]))
                    .z_angle()
                    .unwrap_or(0.0)
            };
            builder = builder.position(Pose::new(Vector::new(x, y), angle));
        }
        let h = physics.collider_set.insert(builder.build());
        physics.collider_handles.entry(p.ext_id).or_insert(h);
        h
    } else {
        let Some(&body_handle) = physics.body_handles.get(&p.ext_id) else {
            store.entity_map.note_rejected_id();
            return None;
        };
        if !append
            && let Some(old) = physics.collider_handles.remove(&p.ext_id)
            && physics
                .collider_set
                .remove(
                    old,
                    &mut physics.island_manager,
                    &mut physics.rigid_body_set,
                    true,
                )
                .is_some()
        {
            physics.record_removed_collider(old);
            physics.collider_hooks.remove(&old);
            if let Some(list) = physics.entity_colliders.get_mut(&p.ext_id) {
                list.retain(|&c| c != old);
            }
        }
        let h = physics.collider_set.insert_with_parent(
            builder.build(),
            body_handle,
            &mut physics.rigid_body_set,
        );
        if !append || !physics.collider_handles.contains_key(&p.ext_id) {
            physics.collider_handles.insert(p.ext_id, h);
        }
        h
    };

    physics.collider_to_entity.insert(col_handle, p.ext_id);
    physics
        .entity_colliders
        .entry(p.ext_id)
        .or_default()
        .push(col_handle);
    if one_way || conveyor {
        let mut entry = ColliderHookEntry::default();
        if one_way {
            let (s, c) = p.aux.sin_cos();
            entry.one_way_normal = Some([c, s]);
        }
        if conveyor {
            entry.conveyor_speed = if p.aux.is_finite() { p.aux } else { 0.0 };
        }
        physics.collider_hooks.insert(col_handle, entry);
    }
    physics.queries_dirty = true;
    Some(col_handle)
}

// ---------------------------------------------------------------------------
// physics_sync_post — write Rapier body state back to ECS components
// ---------------------------------------------------------------------------

#[cfg(feature = "physics-2d")]
pub fn physics_sync_post(
    store: &mut crate::store::HyperionStore,
    physics: &HyperionPhysicsWorld,
) {
    // O(awake) fast-path: iterate only active islands instead of every body in BTreeMap (C6.1).
    for handle in physics.island_manager.active_bodies() {
        let Some(&ext_id) = physics.body_to_entity.get(&handle) else {
            continue;
        };
        let Some(body) = physics.rigid_body_set.get(handle) else {
            continue;
        };
        if body.is_fixed() || body.is_sleeping() {
            continue;
        }
        let Some(slot) = store.slot_of(ext_id) else {
            continue;
        };
        let t = body.translation();
        let angle = body.rotation().angle();
        let snapped = (store.flags[slot] & crate::store::FLAG_INTERP_SNAP) != 0;
        if store.is_2d(slot) {
            if store.pos[slot][0] != t.x
                || store.pos[slot][1] != t.y
                || store.rot[slot][0] != angle
            {
                if !snapped {
                    store.record_prev_before_move(slot);
                }
                store.pos[slot][0] = t.x;
                store.pos[slot][1] = t.y;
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
            if store.pos[slot][0] != t.x || store.pos[slot][1] != t.y || store.rot[slot] != new_q
            {
                if !snapped {
                    store.record_prev_before_move(slot);
                }
                store.pos[slot][0] = t.x;
                store.pos[slot][1] = t.y;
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
}

// ---------------------------------------------------------------------------
// debug — rapier debug-render line extraction (Phase 16 Track A)
// ---------------------------------------------------------------------------

#[cfg(feature = "physics-debug")]
pub mod debug {
    use super::HyperionPhysicsWorld;
    use rapier2d::math::Vector;
    use rapier2d::pipeline::{DebugColor, DebugRenderBackend, DebugRenderObject};

    /// Converts rapier's HSLA debug colors (hue in degrees) to RGBA 0-1.
    fn hsla_to_rgba(c: DebugColor) -> [f32; 4] {
        let [h, s, l, a] = c;
        let c1 = (1.0 - (2.0 * l - 1.0).abs()) * s;
        let hp = (h / 60.0).rem_euclid(6.0);
        let x = c1 * (1.0 - (hp % 2.0 - 1.0).abs());
        let (r, g, b) = match hp as u32 {
            0 => (c1, x, 0.0),
            1 => (x, c1, 0.0),
            2 => (0.0, c1, x),
            3 => (0.0, x, c1),
            4 => (x, 0.0, c1),
            _ => (c1, 0.0, x),
        };
        let m = l - c1 / 2.0;
        [r + m, g + m, b + m, a]
    }

    /// DebugRenderBackend that flattens lines into 8-f32 records:
    /// `[ax, ay, bx, by, r, g, b, a]` per line (RGBA, ready for the GPU).
    struct LineCollector<'a> {
        out: &'a mut Vec<f32>,
    }

    impl DebugRenderBackend for LineCollector<'_> {
        fn draw_line(&mut self, _object: DebugRenderObject, a: Vector, b: Vector, color: DebugColor) {
            let rgba = hsla_to_rgba(color);
            self.out
                .extend_from_slice(&[a.x, a.y, b.x, b.y, rgba[0], rgba[1], rgba[2], rgba[3]]);
        }
    }

    impl HyperionPhysicsWorld {
        /// Run the rapier debug pipeline (collider shapes + joints + body
        /// axes, the `DebugRenderMode` default) and fill `out` with 8-f32
        /// line records. Called once per FRAME when enabled (Invariant I-1),
        /// never per tick.
        pub fn debug_render(&mut self, out: &mut Vec<f32>) {
            out.clear();
            let mut backend = LineCollector { out };
            self.debug_pipeline.render(
                &mut backend,
                &self.rigid_body_set,
                &self.collider_set,
                &self.impulse_joint_set,
                &self.multibody_joint_set,
                &self.narrow_phase,
            );
        }
    }
}

// ---------------------------------------------------------------------------
// snapshot — physics section serialization (Phase 16 Track C)
//
// Rebuild-from-state: records are read back from the live Rapier sets at
// snapshot time and the world is rebuilt from them on restore. Solver caches
// (warm-start impulses, manifolds, islands) are intentionally NOT serialized:
// two restores of the same snapshot are identical to each other, but not to
// the uninterrupted original run (design doc §3.6, Invariant I-5).
// ---------------------------------------------------------------------------

#[cfg(feature = "physics-2d")]
pub mod snapshot {
    use super::*;
    use crate::store::HyperionStore;
    use rapier2d::control::{CharacterAutostep, CharacterLength};
    use rapier2d::prelude::*;

    // Per-axis serialized joint state: motor (5 f32) + limits (2 f32).
    const AXES: usize = 3; // 2D: LinX, LinY, AngX

    fn push_f32(buf: &mut Vec<u8>, v: f32) {
        buf.extend_from_slice(&v.to_le_bytes());
    }
    fn push_u32(buf: &mut Vec<u8>, v: u32) {
        buf.extend_from_slice(&v.to_le_bytes());
    }

    struct Reader<'a> {
        data: &'a [u8],
        cursor: usize,
    }
    impl<'a> Reader<'a> {
        fn u8(&mut self) -> Option<u8> {
            let v = *self.data.get(self.cursor)?;
            self.cursor += 1;
            Some(v)
        }
        fn u32(&mut self) -> Option<u32> {
            let s = self.data.get(self.cursor..self.cursor + 4)?;
            self.cursor += 4;
            Some(u32::from_le_bytes(s.try_into().unwrap()))
        }
        fn f32(&mut self) -> Option<f32> {
            let s = self.data.get(self.cursor..self.cursor + 4)?;
            self.cursor += 4;
            Some(f32::from_le_bytes(s.try_into().unwrap()))
        }
    }

    fn character_length_parts(cl: &CharacterLength) -> (bool, f32) {
        match cl {
            CharacterLength::Relative(v) => (true, *v),
            CharacterLength::Absolute(v) => (false, *v),
        }
    }

    /// Serialize the physics section (bodies, colliders, joints, character
    /// controllers) into `buf`. Records are ordered by external ID / joint ID
    /// so the byte stream is deterministic (Invariant I-2).
    pub fn serialize_physics(buf: &mut Vec<u8>, physics: &HyperionPhysicsWorld) {
        // ── World config (engine_physics_configure knobs) ──
        push_f32(buf, physics.gravity.x);
        push_f32(buf, physics.gravity.y);
        push_f32(buf, physics.integration_parameters.length_unit);

        // ── Bodies (`body_handles` is already sorted by `ext_id`) ──
        push_u32(buf, physics.body_handles.len() as u32);
        for (&ext_id, &handle) in &physics.body_handles {
            let body = &physics.rigid_body_set[handle];
            push_u32(buf, ext_id);
            let body_type: u8 = match body.body_type() {
                RigidBodyType::Dynamic => 0,
                RigidBodyType::Fixed => 1,
                RigidBodyType::KinematicPositionBased => 2,
                RigidBodyType::KinematicVelocityBased => 3,
            };
            buf.push(body_type);
            let mut flags = 0u8;
            if body.is_sleeping() {
                flags |= 1;
            }
            if body.is_ccd_enabled() {
                flags |= 2;
            }
            buf.push(flags);
            let t = body.translation();
            push_f32(buf, t.x);
            push_f32(buf, t.y);
            push_f32(buf, body.rotation().angle());
            let lv = body.linvel();
            push_f32(buf, lv.x);
            push_f32(buf, lv.y);
            push_f32(buf, body.angvel());
            push_f32(buf, body.gravity_scale());
            push_f32(buf, body.linear_damping());
            push_f32(buf, body.angular_damping());
        }

        // ── Colliders (`collider_handles` is already sorted by `ext_id`) ──
        push_u32(buf, physics.collider_handles.len() as u32);
        for (&ext_id, &handle) in &physics.collider_handles {
            let collider = &physics.collider_set[handle];
            push_u32(buf, ext_id);
            let (shape_type, params, extra_p3): (u8, [f32; 3], Option<f32>) = match collider.shape().as_typed_shape() {
                TypedShape::Ball(b) => (0, [b.radius, 0.0, 0.0], None),
                TypedShape::Cuboid(c) => (1, [c.half_extents.x, c.half_extents.y, 0.0], None),
                TypedShape::Capsule(c) => (2, [c.half_height(), c.radius, 0.0], None),
                TypedShape::Segment(s) => (3, [s.a.x, s.a.y, s.b.x], Some(s.b.y)),
                // Fallback for unexpected shapes: serialize as a zero-size ball
                // rather than corrupting the stream.
                _ => (0, [0.0, 0.0, 0.0], None),
            };
            buf.push(shape_type);
            buf.push(u8::from(collider.is_sensor()));
            for p in params {
                push_f32(buf, p);
            }
            if let Some(p3) = extra_p3 {
                push_f32(buf, p3);
            }
            push_f32(buf, collider.density());
            push_f32(buf, collider.friction());
            push_f32(buf, collider.restitution());
            let groups = collider.collision_groups();
            push_u32(buf, groups.memberships.bits());
            push_u32(buf, groups.filter.bits());
            push_u32(buf, collider.active_events().bits());
        }

        // ── Joints ──
        let mut joint_ids: Vec<u32> = physics.joint_map.keys().copied().collect();
        joint_ids.sort_unstable();

        push_u32(buf, joint_ids.len() as u32);
        for joint_id in &joint_ids {
            let entry = &physics.joint_map[joint_id];
            push_u32(buf, *joint_id);
            buf.push(entry.kind);
            push_u32(buf, entry.entity_a);
            push_u32(buf, entry.entity_b);

            // A removed Rapier joint with a stale map entry is a bug, but
            // serialize defaults rather than panicking inside a snapshot.
            let data: GenericJoint = physics
                .impulse_joint_set
                .get(entry.handle)
                .map(|j| j.data)
                .unwrap_or_default();

            let f1 = &data.local_frame1;
            push_f32(buf, f1.translation.x);
            push_f32(buf, f1.translation.y);
            push_f32(buf, f1.rotation.angle());
            let f2 = &data.local_frame2;
            push_f32(buf, f2.translation.x);
            push_f32(buf, f2.translation.y);
            push_f32(buf, f2.rotation.angle());

            buf.push(data.locked_axes.bits());
            buf.push(data.limit_axes.bits());
            buf.push(data.motor_axes.bits());
            buf.push(data.coupled_axes.bits());
            buf.push(u8::from(data.contacts_enabled));

            for i in 0..AXES {
                let m = &data.motors[i];
                push_f32(buf, m.target_vel);
                push_f32(buf, m.target_pos);
                push_f32(buf, m.stiffness);
                push_f32(buf, m.damping);
                push_f32(buf, m.max_force);
                buf.push(match m.model {
                    MotorModel::AccelerationBased => 0,
                    MotorModel::ForceBased => 1,
                });
                let l = &data.limits[i];
                push_f32(buf, l.min);
                push_f32(buf, l.max);
            }
        }

        // ── Character controllers ──
        let mut cc_ids: Vec<u32> = physics.character_map.keys().copied().collect();
        cc_ids.sort_unstable();

        push_u32(buf, cc_ids.len() as u32);
        for ext_id in &cc_ids {
            let entry = &physics.character_map[ext_id];
            let c = &entry.controller;
            push_u32(buf, *ext_id);

            let mut flags = 0u8;
            if c.slide {
                flags |= 0x01;
            }
            let (mut step_h, mut step_w) = (0.0f32, 0.0f32);
            if let Some(autostep) = &c.autostep {
                flags |= 0x02;
                if autostep.include_dynamic_bodies {
                    flags |= 0x04;
                }
                let (rel_h, h) = character_length_parts(&autostep.max_height);
                let (rel_w, w) = character_length_parts(&autostep.min_width);
                if rel_h {
                    flags |= 0x10;
                }
                if rel_w {
                    flags |= 0x20;
                }
                step_h = h;
                step_w = w;
            }
            let mut snap_d = 0.0f32;
            if let Some(snap) = &c.snap_to_ground {
                flags |= 0x08;
                let (rel_s, s) = character_length_parts(snap);
                if rel_s {
                    flags |= 0x40;
                }
                snap_d = s;
            }
            buf.push(flags);
            push_f32(buf, c.max_slope_climb_angle);
            push_f32(buf, c.min_slope_slide_angle);
            push_f32(buf, step_h);
            push_f32(buf, step_w);
            push_f32(buf, snap_d);

            let mut state = 0u8;
            if entry.state.grounded {
                state |= 1;
            }
            if entry.state.is_sliding_down_slope {
                state |= 2;
            }
            buf.push(state);
            // HSNP v4: character up vector + explicit flag
            push_f32(buf, c.up.x);
            push_f32(buf, c.up.y);
            buf.push(u8::from(entry.up_explicit));
        }
    }

    /// Rebuild a fresh `HyperionPhysicsWorld` from a serialized physics section
    /// and update physics flags in `HyperionStore`.
    pub fn restore_physics(
        section: &[u8],
        store: &mut HyperionStore,
        physics: &mut HyperionPhysicsWorld,
        version: u32,
    ) -> bool {
        let mut r = Reader { data: section, cursor: 0 };
        macro_rules! read {
            ($m:ident) => {
                match r.$m() {
                    Some(v) => v,
                    None => return false,
                }
            };
        }

        // ── World config ──
        let gx = read!(f32);
        let gy = read!(f32);
        let length_unit = read!(f32);
        let config = PhysicsConfig { units_per_meter: length_unit, gravity: Vector::new(gx, gy) };
        if !config.is_valid() {
            return false;
        }
        let mut new_physics = HyperionPhysicsWorld::with_config(config);
        let mut controlled_slots = Vec::new();

        // ── Bodies ──
        let body_count = read!(u32);
        for _ in 0..body_count {
            let ext_id = read!(u32);
            let body_type = read!(u8);
            let flags = read!(u8);
            let tx = read!(f32);
            let ty = read!(f32);
            let rot = read!(f32);
            let lvx = read!(f32);
            let lvy = read!(f32);
            let angv = read!(f32);
            let gravity_scale = read!(f32);
            let lin_damping = read!(f32);
            let ang_damping = read!(f32);

            if ![tx, ty, rot, lvx, lvy, angv, gravity_scale, lin_damping, ang_damping]
                .iter()
                .all(|v| v.is_finite())
                || lin_damping < 0.0
                || ang_damping < 0.0
            {
                return false;
            }

            let builder = match body_type {
                0 => RigidBodyBuilder::dynamic(),
                1 => RigidBodyBuilder::fixed(),
                2 => RigidBodyBuilder::kinematic_position_based(),
                3 => RigidBodyBuilder::kinematic_velocity_based(),
                _ => return false,
            };

            let Some(slot) = store.slot_of(ext_id) else {
                continue;
            };

            let rb = builder
                .translation(Vector::new(tx, ty))
                .rotation(rot)
                .linvel(Vector::new(lvx, lvy))
                .angvel(angv)
                .gravity_scale(gravity_scale)
                .linear_damping(lin_damping)
                .angular_damping(ang_damping)
                .ccd_enabled(flags & 2 != 0)
                .build();

            let handle = new_physics.rigid_body_set.insert(rb);
            if flags & 1 != 0 {
                new_physics.rigid_body_set[handle].sleep();
            }
            let is_kinematic = new_physics.rigid_body_set[handle].is_kinematic();
            new_physics.track_body_inserted(ext_id, handle, is_kinematic);
            new_physics.queries_dirty = true;
            controlled_slots.push(slot);
        }

        // ── Colliders ──
        let collider_count = read!(u32);
        for _ in 0..collider_count {
            let ext_id = read!(u32);
            let shape_type = read!(u8);
            let is_sensor = read!(u8);
            let p0 = read!(f32);
            let p1 = read!(f32);
            let p2 = read!(f32);
            let p3 = if shape_type == 3 { read!(f32) } else { 0.0 };
            let density = read!(f32);
            let friction = read!(f32);
            let restitution = read!(f32);
            let memberships = read!(u32);
            let filter = read!(u32);
            let active_events = read!(u32);

            if ![p0, p1, p2, p3, density, friction, restitution]
                .iter()
                .all(|v| v.is_finite())
                || density < 0.0
                || friction < 0.0
                || restitution < 0.0
            {
                return false;
            }

            let builder = match shape_type {
                0 => {
                    if p0 <= 0.0 {
                        return false;
                    }
                    ColliderBuilder::ball(p0)
                }
                1 => {
                    if p0 <= 0.0 || p1 <= 0.0 {
                        return false;
                    }
                    ColliderBuilder::cuboid(p0, p1)
                }
                2 => {
                    if p0 <= 0.0 || p1 <= 0.0 {
                        return false;
                    }
                    ColliderBuilder::capsule_y(p0, p1)
                }
                3 => {
                    let seg_len = (p2 - p0).hypot(p3 - p1);
                    if !seg_len.is_finite() || seg_len <= 0.0 {
                        return false;
                    }
                    ColliderBuilder::segment(Vector::new(p0, p1), Vector::new(p2, p3))
                }
                _ => return false,
            };

            if store.slot_of(ext_id).is_none() {
                continue;
            };
            let Some(&body_handle) = new_physics.body_handles.get(&ext_id) else {
                continue;
            };

            let collider = builder
                .sensor(is_sensor != 0)
                .active_collision_types(collision_types_for(is_sensor != 0))
                .density(density)
                .friction(friction)
                .restitution(restitution)
                .collision_groups(InteractionGroups::new(
                    Group::from_bits_truncate(memberships),
                    Group::from_bits_truncate(filter),
                    InteractionTestMode::And,
                ))
                .active_events(ActiveEvents::from_bits_truncate(active_events))
                .user_data(ext_id as u128)
                .build();

            let col_handle = new_physics.collider_set.insert_with_parent(
                collider,
                body_handle,
                &mut new_physics.rigid_body_set,
            );

            new_physics.collider_to_entity.insert(col_handle, ext_id);
            new_physics.collider_handles.insert(ext_id, col_handle);
            new_physics.entity_colliders.entry(ext_id).or_default().push(col_handle);
        }

        // ── Joints ──
        let joint_count = read!(u32);
        for _ in 0..joint_count {
            let joint_id = read!(u32);
            let kind = read!(u8);
            let entity_a = read!(u32);
            let entity_b = read!(u32);
            let f1x = read!(f32);
            let f1y = read!(f32);
            let f1a = read!(f32);
            let f2x = read!(f32);
            let f2y = read!(f32);
            let f2a = read!(f32);
            let locked = read!(u8);
            let limit_axes = read!(u8);
            let motor_axes = read!(u8);
            let coupled = read!(u8);
            let contacts = read!(u8);

            if kind > types::JOINT_KIND_SPRING
                || ![f1x, f1y, f1a, f2x, f2y, f2a].iter().all(|v| v.is_finite())
            {
                return false;
            }

            let mut motors = [JointMotor::default(); AXES];
            let mut limits = [JointLimits::default(); AXES];
            for i in 0..AXES {
                motors[i].target_vel = read!(f32);
                motors[i].target_pos = read!(f32);
                motors[i].stiffness = read!(f32);
                motors[i].damping = read!(f32);
                motors[i].max_force = read!(f32);
                motors[i].model = match read!(u8) {
                    0 => MotorModel::AccelerationBased,
                    1 => MotorModel::ForceBased,
                    _ => return false,
                };
                limits[i].min = read!(f32);
                limits[i].max = read!(f32);

                if ![
                    motors[i].target_vel,
                    motors[i].target_pos,
                    motors[i].stiffness,
                    motors[i].damping,
                    motors[i].max_force,
                    limits[i].min,
                    limits[i].max,
                ]
                .iter()
                .all(|v| v.is_finite())
                    || limits[i].min > limits[i].max
                {
                    return false;
                }
            }

            let Some(locked_axes) = JointAxesMask::from_bits(locked) else {
                return false;
            };

            let (Some(&ha), Some(&hb)) = (
                new_physics.body_handles.get(&entity_a),
                new_physics.body_handles.get(&entity_b),
            ) else {
                continue;
            };

            let mut data = GenericJoint::new(locked_axes);
            data.local_frame1 = Pose::new(Vector::new(f1x, f1y), f1a);
            data.local_frame2 = Pose::new(Vector::new(f2x, f2y), f2a);
            data.limit_axes = JointAxesMask::from_bits(limit_axes).unwrap_or(locked_axes);
            data.motor_axes = JointAxesMask::from_bits(motor_axes).unwrap_or(locked_axes);
            data.coupled_axes = JointAxesMask::from_bits(coupled).unwrap_or(locked_axes);
            data.contacts_enabled = contacts != 0;
            data.motors = motors;
            data.limits = limits;

            let handle = new_physics.impulse_joint_set.insert(ha, hb, data, true);
            new_physics.track_joint_inserted(
                joint_id,
                JointEntry { handle, entity_a, entity_b, kind },
            );
        }

        // ── Character controllers ──
        let default_up = new_physics.default_character_up();
        let cc_count = read!(u32);
        for _ in 0..cc_count {
            let ext_id = read!(u32);
            let flags = read!(u8);
            let climb = read!(f32);
            let slide_angle = read!(f32);
            let step_h = read!(f32);
            let step_w = read!(f32);
            let snap_d = read!(f32);
            let state = read!(u8);

            if !climb.is_finite()
                || !slide_angle.is_finite()
                || !step_h.is_finite()
                || step_h < 0.0
                || !step_w.is_finite()
                || step_w < 0.0
                || !snap_d.is_finite()
                || snap_d < 0.0
            {
                return false;
            }

            let (up, up_explicit) = if version >= 4 {
                let ux = read!(f32);
                let uy = read!(f32);
                let exp_byte = read!(u8);
                let len2 = ux * ux + uy * uy;
                if !ux.is_finite() || !uy.is_finite() || !len2.is_finite() || len2 <= 1e-12 || exp_byte > 1 {
                    return false;
                }
                let len = len2.sqrt();
                (Vector::new(ux / len, uy / len), exp_byte != 0)
            } else {
                (default_up, false)
            };

            let controller = rapier2d::control::KinematicCharacterController {
                slide: flags & 0x01 != 0,
                max_slope_climb_angle: climb,
                min_slope_slide_angle: slide_angle,
                autostep: if flags & 0x02 != 0 {
                    Some(CharacterAutostep {
                        max_height: if flags & 0x10 != 0 {
                            CharacterLength::Relative(step_h)
                        } else {
                            CharacterLength::Absolute(step_h)
                        },
                        min_width: if flags & 0x20 != 0 {
                            CharacterLength::Relative(step_w)
                        } else {
                            CharacterLength::Absolute(step_w)
                        },
                        include_dynamic_bodies: flags & 0x04 != 0,
                    })
                } else {
                    None
                },
                snap_to_ground: if flags & 0x08 != 0 {
                    Some(if flags & 0x40 != 0 {
                        CharacterLength::Relative(snap_d)
                    } else {
                        CharacterLength::Absolute(snap_d)
                    })
                } else {
                    None
                },
                up,
                ..Default::default()
            };

            new_physics.character_map.insert(
                ext_id,
                CharacterEntry {
                    controller,
                    state: CharacterState {
                        grounded: state & 1 != 0,
                        is_sliding_down_slope: state & 2 != 0,
                    },
                    up_explicit,
                    apply_impulses_to_dynamic: false,
                    mass_override: 1.0,
                    follow_moving_platform: false,
                    last_ground_body: None,
                },
            );
        }

        // The entire section must have been consumed.
        if r.cursor != section.len() {
            return false;
        }
        for slot in controlled_slots {
            store.set_physics_controlled(slot, true);
        }
        *physics = new_physics;
        true
    }
}

#[cfg(feature = "physics-2d")]
#[cfg(test)]
mod tests {
    use super::types::*;
    use super::world::*;

    #[test]
    fn pending_rigid_body_defaults() {
        let pending = PendingRigidBody::default();
        assert_eq!(pending.body_type, 0);
        assert_eq!(pending.gravity_scale, 1.0);
        assert_eq!(pending.linear_damping, 0.0);
        assert_eq!(pending.angular_damping, 0.0);
        assert!(!pending.ccd_enabled);
    }

    #[test]
    fn pending_collider_defaults() {
        let pending = PendingCollider::default();
        assert_eq!(pending.shape_type, 0);
        assert_eq!(pending.density, 1.0);
        assert_eq!(pending.restitution, 0.0);
        assert!((pending.friction - 0.5).abs() < f32::EPSILON);
        assert!(!pending.is_sensor);
        assert_eq!(pending.groups, 0xFFFF_FFFF);
    }

    #[test]
    fn pending_rigid_body_new_sets_body_type() {
        let pending = PendingRigidBody::new(1); // fixed
        assert_eq!(pending.body_type, 1);
        assert_eq!(pending.gravity_scale, 1.0); // other fields default
    }

    #[test]
    fn pending_collider_from_payload() {
        let mut payload = [0u8; 16];
        payload[0] = 0; // circle
        payload[1..5].copy_from_slice(&10.0f32.to_le_bytes()); // radius
        let pending = PendingCollider::from_payload(&payload);
        assert_eq!(pending.shape_type, 0);
        assert!((pending.shape_params[0] - 10.0).abs() < f32::EPSILON);
        assert_eq!(pending.active_events, 0);
    }

    #[test]
    fn pending_collider_has_active_events_field() {
        let mut pending = PendingCollider::default();
        assert_eq!(pending.active_events, 0);
        pending.active_events = 0x01;
        assert_eq!(pending.active_events, 0x01);
    }

    // --- HyperionPhysicsWorld tests ---

    /// Step 8b (decision 4 (iii-b), P1): the default world is y-up at one
    /// world unit per meter, under standard gravity.
    #[test]
    fn physics_config_default_is_a_y_up_unit_world() {
        let cfg = PhysicsConfig::default();
        assert_eq!(cfg.units_per_meter, 1.0, "one world unit per meter");
        assert_eq!((cfg.gravity.x, cfg.gravity.y), (0.0, -9.81), "y-up: gravity pulls toward -y");
        assert!(cfg.is_valid());
    }

    /// A world is valid with a finite gravity (zero included) and a
    /// units_per_meter that is a finite number above 0.
    #[test]
    fn physics_config_validity() {
        use rapier2d::prelude::Vector;
        let ok = PhysicsConfig { units_per_meter: 100.0, gravity: Vector::new(0.0, 980.0) };
        assert!(ok.is_valid());
        assert!(PhysicsConfig { gravity: Vector::new(0.0, 0.0), ..ok }.is_valid(), "zero gravity is a world");
        for (name, bad) in [
            ("NaN gravity x", PhysicsConfig { gravity: Vector::new(f32::NAN, 0.0), ..ok }),
            ("infinite gravity y", PhysicsConfig { gravity: Vector::new(0.0, f32::INFINITY), ..ok }),
            ("NaN units_per_meter", PhysicsConfig { units_per_meter: f32::NAN, ..ok }),
            ("infinite units_per_meter", PhysicsConfig { units_per_meter: f32::INFINITY, ..ok }),
            ("units_per_meter 0", PhysicsConfig { units_per_meter: 0.0, ..ok }),
            ("units_per_meter -0", PhysicsConfig { units_per_meter: -0.0, ..ok }),
            ("units_per_meter -1", PhysicsConfig { units_per_meter: -1.0, ..ok }),
        ] {
            assert!(!bad.is_valid(), "{name} is not a world");
        }
    }

    #[test]
    fn physics_world_default_gravity() {
        let pw = HyperionPhysicsWorld::new();
        assert_eq!((pw.gravity.x, pw.gravity.y), (0.0, -9.81), "y-up: the default world pulls toward -y");
    }

    #[test]
    fn physics_world_default_length_unit() {
        let pw = HyperionPhysicsWorld::new();
        assert_eq!(pw.integration_parameters.length_unit, 1.0, "one world unit per meter");
    }

    /// with_config builds the world it is given; new() is with_config of the default.
    #[test]
    fn physics_world_with_config() {
        use rapier2d::prelude::Vector;
        let pw = HyperionPhysicsWorld::with_config(PhysicsConfig {
            units_per_meter: 100.0,
            gravity: Vector::new(3.0, 980.0),
        });
        assert_eq!((pw.gravity.x, pw.gravity.y, pw.integration_parameters.length_unit), (3.0, 980.0, 100.0));
        let (new, default) = (HyperionPhysicsWorld::new(), HyperionPhysicsWorld::with_config(PhysicsConfig::default()));
        assert_eq!(
            (new.gravity, new.integration_parameters.length_unit),
            (default.gravity, default.integration_parameters.length_unit),
            "new() is with_config(PhysicsConfig::default())"
        );
    }

    #[test]
    fn physics_world_step_does_not_panic() {
        let mut pw = HyperionPhysicsWorld::new();
        pw.step();
    }

    #[test]
    fn physics_world_configure() {
        use rapier2d::prelude::Vector;
        let mut pw = HyperionPhysicsWorld::new();
        pw.gravity = Vector::new(0.0, -9.81);
        pw.integration_parameters.length_unit = 1.0;
        assert!((pw.gravity.y - (-9.81)).abs() < f32::EPSILON);
        assert!((pw.integration_parameters.length_unit - 1.0).abs() < f32::EPSILON);
    }

    #[test]
    fn physics_world_body_count_empty() {
        let pw = HyperionPhysicsWorld::new();
        assert_eq!(pw.body_count(), 0);
    }

    #[test]
    fn physics_world_body_count_after_insert() {
        use rapier2d::prelude::*;
        let mut pw = HyperionPhysicsWorld::new();
        let rb = RigidBodyBuilder::dynamic().build();
        pw.rigid_body_set.insert(rb);
        assert_eq!(pw.body_count(), 1);
    }

    #[test]
    fn physics_world_default_trait() {
        let pw = HyperionPhysicsWorld::default();
        assert_eq!((pw.gravity.x, pw.gravity.y), (0.0, -9.81));
        assert_eq!(pw.body_count(), 0);
    }

    #[test]
    fn physics_world_step_moves_dynamic_body() {
        use rapier2d::prelude::*;
        let mut pw = HyperionPhysicsWorld::new();
        // The default world: gravity (0, -9.81), the body falls toward -y.
        let rb = RigidBodyBuilder::dynamic()
            .translation(Vector::new(0.0, 0.0))
            .build();
        let handle = pw.rigid_body_set.insert(rb);
        // Attach a collider to give the body mass
        let collider = ColliderBuilder::ball(5.0).density(1.0).build();
        pw.collider_set.insert_with_parent(collider, handle, &mut pw.rigid_body_set);
        // Step several times to accumulate visible movement
        for _ in 0..10 {
            pw.step();
        }
        let body = &pw.rigid_body_set[handle];
        assert!(
            (-0.2..-0.1).contains(&body.translation().y),
            "10 steps at 9.81 units/s^2 toward -y: y = {}",
            body.translation().y
        );
    }

    #[test]
    fn physics_world_events_empty_without_collisions() {
        let mut pw = HyperionPhysicsWorld::new();
        pw.step();
        assert!(pw.frame_collision_events.is_empty());
        assert!(pw.frame_contact_force_events.is_empty());
    }

    #[test]
    fn physics_world_collision_event_translation() {
        use rapier2d::prelude::*;
        let mut pw = HyperionPhysicsWorld::new();

        // Create two dynamic bodies that overlap, with collision events enabled
        let rb_a = RigidBodyBuilder::dynamic()
            .translation(Vector::new(0.0, 0.0))
            .build();
        let handle_a = pw.rigid_body_set.insert(rb_a);
        let col_a = ColliderBuilder::ball(10.0)
            .active_events(ActiveEvents::COLLISION_EVENTS)
            .build();
        let col_handle_a = pw.collider_set.insert_with_parent(
            col_a,
            handle_a,
            &mut pw.rigid_body_set,
        );

        let rb_b = RigidBodyBuilder::dynamic()
            .translation(Vector::new(5.0, 0.0)) // overlapping
            .build();
        let handle_b = pw.rigid_body_set.insert(rb_b);
        let col_b = ColliderBuilder::ball(10.0)
            .active_events(ActiveEvents::COLLISION_EVENTS)
            .build();
        let col_handle_b = pw.collider_set.insert_with_parent(
            col_b,
            handle_b,
            &mut pw.rigid_body_set,
        );

        // Register reverse mapping
        pw.collider_to_entity.insert(col_handle_a, 100); // external entity id
        pw.collider_to_entity.insert(col_handle_b, 200);

        // Step should generate a collision Started event
        pw.step();

        assert!(
            !pw.frame_collision_events.is_empty(),
            "expected at least one collision event from overlapping bodies"
        );
        let evt = &pw.frame_collision_events[0];
        // The two entities should be 100 and 200 (order may vary)
        let ids = [evt.entity_a, evt.entity_b];
        assert!(ids.contains(&100));
        assert!(ids.contains(&200));
        assert_eq!(evt.event_type, 0);
    }

    #[test]
    fn physics_world_events_skipped_without_mapping() {
        use rapier2d::prelude::*;
        let mut pw = HyperionPhysicsWorld::new();

        // Create overlapping bodies with collision events, but NO reverse mapping
        let rb_a = RigidBodyBuilder::dynamic()
            .translation(Vector::new(0.0, 0.0))
            .build();
        let handle_a = pw.rigid_body_set.insert(rb_a);
        let col_a = ColliderBuilder::ball(10.0)
            .active_events(ActiveEvents::COLLISION_EVENTS)
            .build();
        pw.collider_set.insert_with_parent(
            col_a,
            handle_a,
            &mut pw.rigid_body_set,
        );

        let rb_b = RigidBodyBuilder::dynamic()
            .translation(Vector::new(5.0, 0.0))
            .build();
        let handle_b = pw.rigid_body_set.insert(rb_b);
        let col_b = ColliderBuilder::ball(10.0)
            .active_events(ActiveEvents::COLLISION_EVENTS)
            .build();
        pw.collider_set.insert_with_parent(
            col_b,
            handle_b,
            &mut pw.rigid_body_set,
        );

        // collider_to_entity is empty — events should be silently dropped
        pw.step();
        assert!(
            pw.frame_collision_events.is_empty(),
            "events should be dropped when collider_to_entity mapping is absent"
        );
    }

    #[test]
    fn physics_world_events_accumulate_across_steps() {
        use rapier2d::prelude::*;
        let mut pw = HyperionPhysicsWorld::new();

        // Create overlapping bodies
        let rb_a = RigidBodyBuilder::dynamic()
            .translation(Vector::new(0.0, 0.0))
            .build();
        let handle_a = pw.rigid_body_set.insert(rb_a);
        let col_a = ColliderBuilder::ball(10.0)
            .active_events(ActiveEvents::COLLISION_EVENTS)
            .build();
        let col_handle_a = pw.collider_set.insert_with_parent(
            col_a,
            handle_a,
            &mut pw.rigid_body_set,
        );

        let rb_b = RigidBodyBuilder::dynamic()
            .translation(Vector::new(5.0, 0.0))
            .build();
        let handle_b = pw.rigid_body_set.insert(rb_b);
        let col_b = ColliderBuilder::ball(10.0)
            .active_events(ActiveEvents::COLLISION_EVENTS)
            .build();
        let col_handle_b = pw.collider_set.insert_with_parent(
            col_b,
            handle_b,
            &mut pw.rigid_body_set,
        );

        // Register mapping
        pw.collider_to_entity.insert(col_handle_a, 10);
        pw.collider_to_entity.insert(col_handle_b, 20);

        // Step twice — events should accumulate
        pw.step();
        let count_after_first = pw.frame_collision_events.len();
        pw.step();
        // After second step, we should have at least as many events
        // (bodies may separate and re-collide, or just the initial Started stays)
        assert!(pw.frame_collision_events.len() >= count_after_first);
    }

    // --- physics_sync_pre tests ---

    #[test]
    fn physics_sync_pre_consumes_pending_rigid_body_dynamic() {
        let mut store = crate::store::HyperionStore::new();
        let mut physics = HyperionPhysicsWorld::new();
        let s = store.spawn(0, true).unwrap();
        store.pos[s][0] = 100.0;
        store.pos[s][1] = 200.0;
        physics.pending_bodies.insert(0, PendingRigidBody::new(0));

        super::physics_sync_pre(&mut store, &mut physics, 1.0 / 60.0);

        assert!(!physics.pending_bodies.contains_key(&0));
        assert!(physics.body_handles.contains_key(&0));
        assert!(store.is_physics_controlled(s));
        assert_eq!(physics.rigid_body_set.len(), 1);
    }

    #[test]
    fn physics_sync_pre_consumes_pending_collider_circle() {
        let mut store = crate::store::HyperionStore::new();
        let mut physics = HyperionPhysicsWorld::new();
        store.spawn(42, true);
        physics.pending_bodies.insert(42, PendingRigidBody::new(0));
        physics.pending_colliders.insert(42, PendingCollider::new(0, [10.0, 0.0, 0.0, 0.0]));

        super::physics_sync_pre(&mut store, &mut physics, 1.0 / 60.0);

        assert!(!physics.pending_bodies.contains_key(&42));
        assert!(!physics.pending_colliders.contains_key(&42));
        assert!(physics.collider_handles.contains_key(&42));
        assert_eq!(physics.collider_set.len(), 1);
    }

    #[test]
    fn physics_sync_pre_consumes_pending_collider_box() {
        let mut store = crate::store::HyperionStore::new();
        let mut physics = HyperionPhysicsWorld::new();
        store.spawn(0, true);
        physics.pending_bodies.insert(0, PendingRigidBody::new(0));
        physics.pending_colliders.insert(0, PendingCollider::new(1, [32.0, 48.0, 0.0, 0.0]));

        super::physics_sync_pre(&mut store, &mut physics, 1.0 / 60.0);

        assert!(physics.collider_handles.contains_key(&0));
        assert_eq!(physics.collider_set.len(), 1);
    }

    #[test]
    fn physics_sync_pre_consumes_pending_collider_capsule() {
        let mut store = crate::store::HyperionStore::new();
        let mut physics = HyperionPhysicsWorld::new();
        store.spawn(0, true);
        physics.pending_bodies.insert(0, PendingRigidBody::new(0));
        physics.pending_colliders.insert(0, PendingCollider::new(2, [20.0, 5.0, 0.0, 0.0]));

        super::physics_sync_pre(&mut store, &mut physics, 1.0 / 60.0);

        assert!(physics.collider_handles.contains_key(&0));
        assert_eq!(physics.collider_set.len(), 1);
    }

    // --- physics_sync_post tests ---

    fn pixel_world() -> HyperionPhysicsWorld {
        HyperionPhysicsWorld::with_config(PhysicsConfig {
            units_per_meter: 100.0,
            gravity: rapier2d::prelude::Vector::new(0.0, 980.0),
        })
    }

    #[test]
    fn physics_sync_post_writes_back_transform2d() {
        let mut store = crate::store::HyperionStore::new();
        let mut physics = pixel_world();
        let s = store.spawn(0, true).unwrap();
        physics.pending_bodies.insert(0, PendingRigidBody::new(0));
        physics.pending_colliders.insert(0, PendingCollider::new(0, [5.0, 0.0, 0.0, 0.0]));

        super::physics_sync_pre(&mut store, &mut physics, 1.0 / 60.0);
        for _ in 0..10 {
            physics.step();
        }
        super::physics_sync_post(&mut store, &physics);

        assert!(store.pos[s][1] > 0.1, "body should have fallen: y={}", store.pos[s][1]);
    }

    #[test]
    fn physics_sync_post_skips_sleeping_bodies() {
        let mut store = crate::store::HyperionStore::new();
        let mut physics = HyperionPhysicsWorld::new();
        let s = store.spawn(0, true).unwrap();
        store.pos[s][0] = 50.0;
        store.pos[s][1] = 50.0;
        physics.pending_bodies.insert(0, PendingRigidBody::new(1));

        super::physics_sync_pre(&mut store, &mut physics, 1.0 / 60.0);
        physics.step();
        super::physics_sync_post(&mut store, &physics);

        assert!((store.pos[s][0] - 50.0).abs() < 0.01);
        assert!((store.pos[s][1] - 50.0).abs() < 0.01);
    }

    #[test]
    fn collision_event_repr_c_size() {
        assert_eq!(std::mem::size_of::<HyperionCollisionEvent>(), 12);
    }

    #[test]
    fn collision_event_has_is_sensor_field() {
        let evt = HyperionCollisionEvent {
            entity_a: 1,
            entity_b: 2,
            event_type: 0,
            is_sensor: 1,
            removed: 0,
            _pad: 0,
        };
        assert_eq!(evt.is_sensor, 1);
        assert_eq!(evt.event_type, 0);
    }

    #[test]
    fn contact_force_event_repr_c_size() {
        assert_eq!(std::mem::size_of::<HyperionContactForceEvent>(), 20);
    }

    #[test]
    fn sensor_event_flagged_correctly() {
        use rapier2d::prelude::*;
        let mut pw = HyperionPhysicsWorld::new();
        pw.gravity = Vector::new(0.0, 0.0);

        // Body A: dynamic with sensor collider
        let rb_a = RigidBodyBuilder::dynamic()
            .translation(Vector::new(0.0, 0.0))
            .build();
        let handle_a = pw.rigid_body_set.insert(rb_a);
        let col_a = ColliderBuilder::ball(10.0)
            .sensor(true)
            .active_events(ActiveEvents::COLLISION_EVENTS)
            .build();
        let col_handle_a = pw.collider_set.insert_with_parent(
            col_a, handle_a, &mut pw.rigid_body_set,
        );

        // Body B: dynamic with normal collider, overlapping
        let rb_b = RigidBodyBuilder::dynamic()
            .translation(Vector::new(5.0, 0.0))
            .build();
        let handle_b = pw.rigid_body_set.insert(rb_b);
        let col_b = ColliderBuilder::ball(10.0)
            .active_events(ActiveEvents::COLLISION_EVENTS)
            .build();
        let col_handle_b = pw.collider_set.insert_with_parent(
            col_b, handle_b, &mut pw.rigid_body_set,
        );

        // Register reverse mapping
        pw.collider_to_entity.insert(col_handle_a, 10);
        pw.collider_to_entity.insert(col_handle_b, 20);

        pw.step();

        assert!(
            !pw.frame_collision_events.is_empty(),
            "expected sensor collision event"
        );
        let evt = &pw.frame_collision_events[0];
        assert_eq!(evt.is_sensor, 1, "sensor flag should be set");
        assert_eq!(evt.event_type, 0, "should be a started event");
    }

    // --- Raycast tests ---

    #[test]
    fn raycast_hits_collider() {
        use rapier2d::prelude::*;
        let mut pw = HyperionPhysicsWorld::new();
        pw.gravity = Vector::new(0.0, 0.0);

        // Static body with circle at (100, 0), radius 10
        let rb = RigidBodyBuilder::fixed()
            .translation(Vector::new(100.0, 0.0))
            .build();
        let handle = pw.rigid_body_set.insert(rb);
        let col = ColliderBuilder::ball(10.0).build();
        let col_handle = pw.collider_set.insert_with_parent(
            col, handle, &mut pw.rigid_body_set,
        );
        pw.collider_to_entity.insert(col_handle, 42);

        // Step once so BVH is built
        pw.step();

        // Ray from origin → +X, should hit at toi ~ 90 (100 - 10 radius)
        let entity_id = pw.raycast(0.0, 0.0, 1.0, 0.0, 200.0);
        assert_eq!(entity_id, 42);

        let result = pw.raycast_result;
        assert!((result[0] - 90.0).abs() < 1.0, "toi should be ~90, got {}", result[0]);
    }

    #[test]
    fn raycast_misses_empty_world() {
        let mut pw = HyperionPhysicsWorld::new();
        pw.step();

        let entity_id = pw.raycast(0.0, 0.0, 1.0, 0.0, 100.0);
        assert_eq!(entity_id, -1);
    }

    // --- AABB overlap tests ---

    #[test]
    fn overlap_aabb_finds_entities() {
        use rapier2d::prelude::*;
        let mut pw = HyperionPhysicsWorld::new();
        pw.gravity = Vector::new(0.0, 0.0);

        for (x, ext_id) in [(50.0, 10u32), (80.0, 20u32)] {
            let rb = RigidBodyBuilder::fixed()
                .translation(Vector::new(x, 0.0))
                .build();
            let handle = pw.rigid_body_set.insert(rb);
            let col = ColliderBuilder::ball(5.0).build();
            let col_handle = pw.collider_set.insert_with_parent(
                col, handle, &mut pw.rigid_body_set,
            );
            pw.collider_to_entity.insert(col_handle, ext_id);
        }

        pw.step();

        let count = pw.overlap_aabb(0.0, -50.0, 100.0, 50.0);
        assert!(count >= 2, "expected at least 2 entities, got {}", count);

        let results = &pw.overlap_results;
        assert!(results.contains(&10));
        assert!(results.contains(&20));
    }

    #[test]
    fn overlap_aabb_deduplicates() {
        use rapier2d::prelude::*;
        let mut pw = HyperionPhysicsWorld::new();
        pw.gravity = Vector::new(0.0, 0.0);

        let rb = RigidBodyBuilder::fixed()
            .translation(Vector::new(50.0, 0.0))
            .build();
        let handle = pw.rigid_body_set.insert(rb);

        let col1 = ColliderBuilder::ball(5.0).build();
        let ch1 = pw.collider_set.insert_with_parent(col1, handle, &mut pw.rigid_body_set);
        let col2 = ColliderBuilder::ball(3.0).build();
        let ch2 = pw.collider_set.insert_with_parent(col2, handle, &mut pw.rigid_body_set);

        for ch in [ch1, ch2] {
            pw.collider_to_entity.insert(ch, 99);
        }

        pw.step();

        let count = pw.overlap_aabb(0.0, -50.0, 100.0, 50.0);
        let results = &pw.overlap_results;
        let occurrences = results.iter().filter(|&&id| id == 99).count();
        assert_eq!(occurrences, 1, "entity should be deduplicated, found {} times", occurrences);
        assert_eq!(count as usize, results.len());
    }

    // --- Circle overlap tests ---

    #[test]
    fn overlap_circle_finds_entities() {
        use rapier2d::prelude::*;
        let mut pw = HyperionPhysicsWorld::new();
        pw.gravity = Vector::new(0.0, 0.0);

        let rb = RigidBodyBuilder::fixed()
            .translation(Vector::new(50.0, 0.0))
            .build();
        let handle = pw.rigid_body_set.insert(rb);
        let col = ColliderBuilder::ball(5.0).build();
        let col_handle = pw.collider_set.insert_with_parent(
            col, handle, &mut pw.rigid_body_set,
        );
        pw.collider_to_entity.insert(col_handle, 77);

        pw.step();

        let count = pw.overlap_circle(50.0, 0.0, 20.0);
        assert!(count >= 1, "expected at least 1 entity, got {}", count);
        let results = &pw.overlap_results;
        assert!(results.contains(&77));
    }

    #[test]
    fn overlap_circle_excludes_outside() {
        use rapier2d::prelude::*;
        let mut pw = HyperionPhysicsWorld::new();
        pw.gravity = Vector::new(0.0, 0.0);

        let rb = RigidBodyBuilder::fixed()
            .translation(Vector::new(1000.0, 1000.0))
            .build();
        let handle = pw.rigid_body_set.insert(rb);
        let col = ColliderBuilder::ball(5.0).build();
        let col_handle = pw.collider_set.insert_with_parent(
            col, handle, &mut pw.rigid_body_set,
        );
        pw.collider_to_entity.insert(col_handle, 88);

        pw.step();

        let count = pw.overlap_circle(0.0, 0.0, 10.0);
        assert_eq!(count, 0, "expected 0 entities, got {}", count);
    }

    #[test]
    fn query_results_are_isolated_per_world_instance() {
        use rapier2d::prelude::*;
        let mut pw1 = HyperionPhysicsWorld::new();
        pw1.gravity = Vector::new(0.0, 0.0);
        let mut pw2 = HyperionPhysicsWorld::new();
        pw2.gravity = Vector::new(0.0, 0.0);

        let add_box = |pw: &mut HyperionPhysicsWorld, x: f32, ext_id: u32| {
            let rb = RigidBodyBuilder::fixed().translation(Vector::new(x, 0.0)).build();
            let h = pw.rigid_body_set.insert(rb);
            let ch = pw.collider_set.insert_with_parent(
                ColliderBuilder::cuboid(5.0, 5.0).build(),
                h,
                &mut pw.rigid_body_set,
            );
            pw.collider_to_entity.insert(ch, ext_id);
            pw.step();
        };

        add_box(&mut pw1, 20.0, 1);
        add_box(&mut pw2, 50.0, 2);

        assert_eq!(pw1.raycast(0.0, 0.0, 1.0, 0.0, 100.0), 1);
        assert_eq!(pw2.raycast(0.0, 0.0, 1.0, 0.0, 100.0), 2);
        assert!((pw1.raycast_result[0] - 15.0).abs() < 0.5);
        assert!((pw2.raycast_result[0] - 45.0).abs() < 0.5);

        assert_eq!(pw1.overlap_aabb(10.0, -10.0, 30.0, 10.0), 1);
        assert_eq!(pw2.overlap_aabb(40.0, -10.0, 60.0, 10.0), 1);
        assert_eq!(pw1.overlap_results, vec![1]);
        assert_eq!(pw2.overlap_results, vec![2]);
    }

    // --- Joint type tests ---

    #[test]
    fn joint_entry_fields() {
        use rapier2d::prelude::*;
        let mut pw = HyperionPhysicsWorld::new();
        // Create two bodies so we can get a real ImpulseJointHandle
        let rb_a = RigidBodyBuilder::dynamic().build();
        let h_a = pw.rigid_body_set.insert(rb_a);
        let rb_b = RigidBodyBuilder::dynamic().build();
        let h_b = pw.rigid_body_set.insert(rb_b);
        let joint = RevoluteJointBuilder::new().build();
        let jh = pw.impulse_joint_set.insert(h_a, h_b, joint, true);

        let entry = JointEntry {
            handle: jh,
            entity_a: 10,
            entity_b: 20,
            kind: JOINT_KIND_REVOLUTE,
        };
        assert_eq!(entry.entity_a, 10);
        assert_eq!(entry.entity_b, 20);
        assert_eq!(entry.handle, jh);
    }

    #[test]
    fn pending_joint_staging_buffer() {
        let mut pw = HyperionPhysicsWorld::new();
        assert!(pw.pending_joints.is_empty());

        pw.pending_joints.push(PendingJoint {
            joint_id: 1,
            entity_a_ext: 100,
            entity_b_ext: 200,
            joint_type: PendingJointType::Revolute { anchor_ax: 5.0, anchor_ay: 10.0 },
        });
        assert_eq!(pw.pending_joints.len(), 1);
        assert_eq!(pw.pending_joints[0].joint_id, 1);
        assert_eq!(pw.pending_joints[0].entity_a_ext, 100);
        assert_eq!(pw.pending_joints[0].entity_b_ext, 200);
    }

    // --- Joint consumption tests (physics_sync_pre step 4) ---

    fn setup_two_body_entities() -> (crate::store::HyperionStore, HyperionPhysicsWorld) {
        let mut store = crate::store::HyperionStore::new();
        let mut physics = HyperionPhysicsWorld::new();
        store.spawn(0, true);
        physics.pending_bodies.insert(0, PendingRigidBody::new(0));
        physics.pending_colliders.insert(0, PendingCollider::new(0, [5.0, 0.0, 0.0, 0.0]));

        store.spawn(1, true);
        physics.pending_bodies.insert(1, PendingRigidBody::new(0));
        physics.pending_colliders.insert(1, PendingCollider::new(0, [5.0, 0.0, 0.0, 0.0]));

        super::physics_sync_pre(&mut store, &mut physics, 1.0 / 60.0);
        assert_eq!(physics.rigid_body_set.len(), 2);
        assert_eq!(physics.collider_set.len(), 2);

        (store, physics)
    }

    #[test]
    fn revolute_joint_creates_rapier_joint() {
        let (mut store, mut physics) = setup_two_body_entities();

        physics.pending_joints.push(PendingJoint {
            joint_id: 1,
            entity_a_ext: 0,
            entity_b_ext: 1,
            joint_type: PendingJointType::Revolute { anchor_ax: 0.0, anchor_ay: 0.0 },
        });

        super::physics_sync_pre(&mut store, &mut physics, 1.0 / 60.0);

        assert!(physics.pending_joints.is_empty(), "pending_joints should be drained");
        assert_eq!(physics.joint_map.len(), 1);
        assert!(physics.joint_map.contains_key(&1));
        let entry = &physics.joint_map[&1];
        assert_eq!(entry.entity_a, 0);
        assert_eq!(entry.entity_b, 1);
        assert!(physics.impulse_joint_set.get(entry.handle).is_some());
    }

    #[test]
    fn prismatic_joint_creation() {
        let (mut store, mut physics) = setup_two_body_entities();

        physics.pending_joints.push(PendingJoint {
            joint_id: 2,
            entity_a_ext: 0,
            entity_b_ext: 1,
            joint_type: PendingJointType::Prismatic { axis_x: 1.0, axis_y: 0.0 },
        });

        super::physics_sync_pre(&mut store, &mut physics, 1.0 / 60.0);

        assert_eq!(physics.joint_map.len(), 1);
        assert!(physics.joint_map.contains_key(&2));
        assert!(physics.impulse_joint_set.get(physics.joint_map[&2].handle).is_some());
    }

    #[test]
    fn fixed_joint_creation() {
        let (mut store, mut physics) = setup_two_body_entities();

        physics.pending_joints.push(PendingJoint {
            joint_id: 3,
            entity_a_ext: 0,
            entity_b_ext: 1,
            joint_type: PendingJointType::Fixed,
        });

        super::physics_sync_pre(&mut store, &mut physics, 1.0 / 60.0);

        assert_eq!(physics.joint_map.len(), 1);
        assert!(physics.joint_map.contains_key(&3));
        assert!(physics.impulse_joint_set.get(physics.joint_map[&3].handle).is_some());
    }

    #[test]
    fn rope_joint_creation() {
        let (mut store, mut physics) = setup_two_body_entities();

        physics.pending_joints.push(PendingJoint {
            joint_id: 4,
            entity_a_ext: 0,
            entity_b_ext: 1,
            joint_type: PendingJointType::Rope { max_dist: 50.0 },
        });

        super::physics_sync_pre(&mut store, &mut physics, 1.0 / 60.0);

        assert_eq!(physics.joint_map.len(), 1);
        assert!(physics.joint_map.contains_key(&4));
        assert!(physics.impulse_joint_set.get(physics.joint_map[&4].handle).is_some());
    }

    #[test]
    fn spring_joint_creation() {
        let (mut store, mut physics) = setup_two_body_entities();

        physics.pending_joints.push(PendingJoint {
            joint_id: 5,
            entity_a_ext: 0,
            entity_b_ext: 1,
            joint_type: PendingJointType::Spring { rest_length: 30.0 },
        });

        super::physics_sync_pre(&mut store, &mut physics, 1.0 / 60.0);

        assert_eq!(physics.joint_map.len(), 1);
        assert!(physics.joint_map.contains_key(&5));
        assert!(physics.impulse_joint_set.get(physics.joint_map[&5].handle).is_some());
    }

    #[test]
    fn joint_entry_records_kind_per_type() {
        let (mut store, mut physics) = setup_two_body_entities();

        let types = [
            PendingJointType::Revolute { anchor_ax: 0.0, anchor_ay: 0.0 },
            PendingJointType::Prismatic { axis_x: 1.0, axis_y: 0.0 },
            PendingJointType::Fixed,
            PendingJointType::Rope { max_dist: 50.0 },
            PendingJointType::Spring { rest_length: 30.0 },
        ];
        for (i, joint_type) in types.into_iter().enumerate() {
            physics.pending_joints.push(PendingJoint {
                joint_id: i as u32 + 1,
                entity_a_ext: 0,
                entity_b_ext: 1,
                joint_type,
            });
        }

        super::physics_sync_pre(&mut store, &mut physics, 1.0 / 60.0);

        assert_eq!(physics.joint_map.len(), 5);
        assert_eq!(physics.joint_map[&1].kind, JOINT_KIND_REVOLUTE);
        assert_eq!(physics.joint_map[&2].kind, JOINT_KIND_PRISMATIC);
        assert_eq!(physics.joint_map[&3].kind, JOINT_KIND_FIXED);
        assert_eq!(physics.joint_map[&4].kind, JOINT_KIND_ROPE);
        assert_eq!(physics.joint_map[&5].kind, JOINT_KIND_SPRING);
    }

    #[test]
    fn joint_consumption_order() {
        let mut store = crate::store::HyperionStore::new();
        let mut physics = HyperionPhysicsWorld::new();
        store.spawn(0, true);
        physics.pending_bodies.insert(0, PendingRigidBody::new(0));
        physics.pending_colliders.insert(0, PendingCollider::new(0, [5.0, 0.0, 0.0, 0.0]));
        store.spawn(1, true);
        physics.pending_bodies.insert(1, PendingRigidBody::new(0));
        physics.pending_colliders.insert(1, PendingCollider::new(0, [5.0, 0.0, 0.0, 0.0]));

        physics.pending_joints.push(PendingJoint {
            joint_id: 99,
            entity_a_ext: 0,
            entity_b_ext: 1,
            joint_type: PendingJointType::Revolute { anchor_ax: 0.0, anchor_ay: 0.0 },
        });

        super::physics_sync_pre(&mut store, &mut physics, 1.0 / 60.0);

        assert_eq!(physics.rigid_body_set.len(), 2);
        assert_eq!(physics.joint_map.len(), 1);
        assert!(physics.joint_map.contains_key(&99));
    }

    #[test]
    fn pass3_kinematic_rotation_syncs_from_store_to_rapier() {
        let mut store = crate::store::HyperionStore::new();
        let mut physics = HyperionPhysicsWorld::new();
        let slot = store.spawn(0, true).unwrap();
        physics.pending_bodies.insert(0, PendingRigidBody::new(2)); // kinematic position-based
        physics.pending_colliders.insert(0, PendingCollider::new(0, [5.0, 0.0, 0.0, 0.0]));

        super::physics_sync_pre(&mut store, &mut physics, 1.0 / 60.0);
        physics.step();

        // Update store rotation directly (no pending_teleports) to exercise Pass 3 directly.
        store.rot[slot][0] = 1.25;
        super::physics_sync_pre(&mut store, &mut physics, 1.0 / 60.0);
        physics.step();

        let h = physics.body_handles[&0];
        let angle = physics.rigid_body_set[h].rotation().angle();
        assert!((angle - 1.25).abs() < 1e-4, "Pass 3 next_kinematic_rotation mismatch: {angle}");
    }

    fn seg_payload(ax: f32, ay: f32, bx: f32, by: f32) -> [u8; 16] {
        let mut p = [0u8; 16];
        p[0..4].copy_from_slice(&ax.to_le_bytes());
        p[4..8].copy_from_slice(&ay.to_le_bytes());
        p[8..12].copy_from_slice(&bx.to_le_bytes());
        p[12..16].copy_from_slice(&by.to_le_bytes());
        p
    }

    #[test]
    fn segment_collider_stops_falling_ball_and_answers_raycast() {
        use crate::ring_buffer::{Command, CommandType};
        use rapier2d::prelude::TypedShape;

        let mut store = crate::store::HyperionStore::new();
        let mut physics = HyperionPhysicsWorld::new();
        store.spawn(1, true);
        store.spawn(2, true);
        let slot2 = store.slot_of(2).unwrap();
        store.pos[slot2][1] = 5.0;

        let cmds = [
            Command { cmd_type: CommandType::CreateRigidBody, entity_id: 1, payload: { let mut p = [0u8; 16]; p[0] = 1; p } },
            Command { cmd_type: CommandType::CreateSegmentCollider, entity_id: 1, payload: seg_payload(-10.0, 0.0, 10.0, 0.0) },
            Command { cmd_type: CommandType::CreateRigidBody, entity_id: 2, payload: [0u8; 16] },
            Command { cmd_type: CommandType::CreateCollider, entity_id: 2, payload: { let mut p = [0u8; 16]; p[0] = 0; p[1..5].copy_from_slice(&0.5f32.to_le_bytes()); p } },
        ];
        crate::physics_commands::process_commands_with_physics(&cmds, &mut store, &mut physics);

        for _ in 0..90 {
            super::physics_sync_pre(&mut store, &mut physics, 1.0 / 60.0);
            physics.step();
            super::physics_sync_post(&mut store, &physics);
        }

        let seg_h = *physics.collider_handles.get(&1).expect("segment collider should be created");
        match physics.collider_set[seg_h].shape().as_typed_shape() {
            TypedShape::Segment(s) => {
                assert!((s.a.x + 10.0).abs() < 1e-5 && s.a.y.abs() < 1e-5);
                assert!((s.b.x - 10.0).abs() < 1e-5 && s.b.y.abs() < 1e-5);
            }
            _ => panic!("expected TypedShape::Segment"),
        }

        let ball_y = store.pos[store.slot_of(2).unwrap()][1];
        assert!((0.45..1.5).contains(&ball_y), "ball should rest on segment floor, got y={ball_y}");

        let hit = physics.raycast(0.0, 5.0, 0.0, -1.0, 20.0);
        assert!(hit == 1 || hit == 2, "raycast hits ball or segment floor, got {hit}");
    }

    #[test]
    fn degenerate_or_nan_segment_collider_is_rejected() {
        use crate::ring_buffer::{Command, CommandType};
        let mut store = crate::store::HyperionStore::new();
        let mut physics = HyperionPhysicsWorld::new();
        store.spawn(1, true);
        store.spawn(2, true);
        let cmds = [
            Command { cmd_type: CommandType::CreateRigidBody, entity_id: 1, payload: { let mut p = [0u8; 16]; p[0] = 1; p } },
            Command { cmd_type: CommandType::CreateSegmentCollider, entity_id: 1, payload: seg_payload(2.0, 3.0, 2.0, 3.0) },
            Command { cmd_type: CommandType::CreateRigidBody, entity_id: 2, payload: { let mut p = [0u8; 16]; p[0] = 1; p } },
            Command { cmd_type: CommandType::CreateSegmentCollider, entity_id: 2, payload: seg_payload(0.0, f32::NAN, 4.0, 0.0) },
        ];
        crate::physics_commands::process_commands_with_physics(&cmds, &mut store, &mut physics);
        super::physics_sync_pre(&mut store, &mut physics, 1.0 / 60.0);

        assert!(!physics.collider_handles.contains_key(&1));
        assert!(!physics.collider_handles.contains_key(&2));
    }

    #[test]
    fn snapshot_round_trip_preserves_segment_and_existing_shapes() {
        use crate::ring_buffer::{Command, CommandType};
        use rapier2d::prelude::TypedShape;

        let mut store = crate::store::HyperionStore::new();
        let mut physics = HyperionPhysicsWorld::new();
        for id in 1..=4 {
            store.spawn(id, true);
        }
        let cmds = [
            // 1: ball, 2: box, 3: capsule, 4: segment
            Command { cmd_type: CommandType::CreateRigidBody, entity_id: 1, payload: [0u8; 16] },
            Command { cmd_type: CommandType::CreateCollider, entity_id: 1, payload: { let mut p = [0u8; 16]; p[0] = 0; p[1..5].copy_from_slice(&1.5f32.to_le_bytes()); p } },
            Command { cmd_type: CommandType::CreateRigidBody, entity_id: 2, payload: [0u8; 16] },
            Command { cmd_type: CommandType::CreateCollider, entity_id: 2, payload: { let mut p = [0u8; 16]; p[0] = 1; p[1..5].copy_from_slice(&4.0f32.to_le_bytes()); p[5..9].copy_from_slice(&6.0f32.to_le_bytes()); p } },
            Command { cmd_type: CommandType::CreateRigidBody, entity_id: 3, payload: [0u8; 16] },
            Command { cmd_type: CommandType::CreateCollider, entity_id: 3, payload: { let mut p = [0u8; 16]; p[0] = 2; p[1..5].copy_from_slice(&3.0f32.to_le_bytes()); p[5..9].copy_from_slice(&0.5f32.to_le_bytes()); p } },
            Command { cmd_type: CommandType::CreateRigidBody, entity_id: 4, payload: { let mut p = [0u8; 16]; p[0] = 1; p } },
            Command { cmd_type: CommandType::CreateSegmentCollider, entity_id: 4, payload: seg_payload(-3.5, 1.25, 7.5, -2.75) },
        ];
        crate::physics_commands::process_commands_with_physics(&cmds, &mut store, &mut physics);
        super::physics_sync_pre(&mut store, &mut physics, 1.0 / 60.0);

        let mut buf = Vec::new();
        super::snapshot::serialize_physics(&mut buf, &physics);

        let mut restored = HyperionPhysicsWorld::new();
        assert!(super::snapshot::restore_physics(&buf, &mut store, &mut restored, 4));

        assert!(matches!(restored.collider_set[restored.collider_handles[&1]].shape().as_typed_shape(), TypedShape::Ball(_)));
        assert!(matches!(restored.collider_set[restored.collider_handles[&2]].shape().as_typed_shape(), TypedShape::Cuboid(_)));
        assert!(matches!(restored.collider_set[restored.collider_handles[&3]].shape().as_typed_shape(), TypedShape::Capsule(_)));
        match restored.collider_set[restored.collider_handles[&4]].shape().as_typed_shape() {
            TypedShape::Segment(s) => {
                assert!((s.a.x + 3.5).abs() < 1e-5 && (s.a.y - 1.25).abs() < 1e-5);
                assert!((s.b.x - 7.5).abs() < 1e-5 && (s.b.y + 2.75).abs() < 1e-5);
            }
            _ => panic!("expected restored Segment shape"),
        }
    }
}
