//! Rapier2D 2.0 extensions (C6.2):
//! - Detailed contact records (36 B) & broken joint records (16 B) & character details (16 B)
//! - Zero-overhead `PhysicsHooks` for one-way platforms and conveyor belts
//! - Extended collider shapes (RoundCuboid, CapsuleX, HalfSpace, ConvexPolygon,
//!   RoundConvexPolygon, Polyline, TriMesh, HeightField, Compound)
//! - Extended query filters, combine rules, motor models, and joint helpers.

#[cfg(feature = "physics-2d")]
use std::collections::HashMap;

#[cfg(feature = "physics-2d")]
use rapier2d::prelude::*;

/// Detailed contact record (`36` bytes, `#[repr(C)]`) exposed via `engine_detailed_contacts_ptr`.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct HyperionDetailedContact {
    pub entity_a: u32,
    pub entity_b: u32,
    pub tick: u32,
    /// bit0=started, bit1=stopped, bit2=sensor, bit3=removed, bit4=force, bit5=tick_delimiter
    pub flags: u32,
    pub px: f32,
    pub py: f32,
    pub nx: f32,
    pub ny: f32,
    /// Penetration depth (negative when penetrating) for collisions, or force magnitude for force events.
    pub value: f32,
}

/// Broken joint notification (`16` bytes, `#[repr(C)]`).
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct HyperionBrokenJoint {
    pub joint_id: u32,
    pub entity_a: u32,
    pub entity_b: u32,
    pub impulse: f32,
}

/// Per-character movement & collision summary (`16` bytes, `#[repr(C)]`).
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct HyperionCharacterDetail {
    pub entity_id: u32,
    pub dx: f32,
    pub dy: f32,
    pub collision_count: u32,
}

pub const DETAILED_FLAG_STARTED: u32 = 1 << 0;
pub const DETAILED_FLAG_STOPPED: u32 = 1 << 1;
pub const DETAILED_FLAG_SENSOR: u32 = 1 << 2;
pub const DETAILED_FLAG_REMOVED: u32 = 1 << 3;
pub const DETAILED_FLAG_FORCE: u32 = 1 << 4;
pub const DETAILED_FLAG_TICK_DELIMITER: u32 = 1 << 5;

/// Extended query filter bitflags shared between `physics-2d`, `physics-lite`, and TypeScript.
pub const QUERY_FLAG_EXCLUDE_SENSORS: u32 = 1 << 0;
pub const QUERY_FLAG_USE_GROUPS: u32 = 1 << 1;
pub const QUERY_FLAG_USE_EXCLUDE: u32 = 1 << 2;
pub const QUERY_FLAG_EXCLUDE_FIXED: u32 = 1 << 3;
pub const QUERY_FLAG_EXCLUDE_DYNAMIC: u32 = 1 << 4;
pub const QUERY_FLAG_EXCLUDE_KINEMATIC: u32 = 1 << 5;

/// Shape discriminants for `CreateColliderEx` and extended queries (`cast_shape` / `overlap_shape`).
pub const SHAPE_CIRCLE: u8 = 0;
pub const SHAPE_BOX: u8 = 1;
pub const SHAPE_CAPSULE_Y: u8 = 2;
pub const SHAPE_SEGMENT: u8 = 3;
pub const SHAPE_CAPSULE_X: u8 = 4;
pub const SHAPE_ROUND_CUBOID: u8 = 5;
pub const SHAPE_HALF_SPACE: u8 = 6;
pub const SHAPE_CONVEX_POLYGON: u8 = 7;
pub const SHAPE_ROUND_CONVEX_POLYGON: u8 = 8;
pub const SHAPE_POLYLINE: u8 = 9;
pub const SHAPE_TRI_MESH: u8 = 10;
pub const SHAPE_HEIGHT_FIELD: u8 = 11;
pub const SHAPE_COMPOUND: u8 = 12;

/// Joint kind discriminants for `CreateJointEx`.
pub const JOINT_KIND_DISTANCE: u8 = 5;
pub const JOINT_KIND_PIN_SLOT: u8 = 6;

/// `CreateColliderEx` flag bits.
pub const COLLIDER_EX_APPEND: u8 = 1 << 0;
pub const COLLIDER_EX_STANDALONE: u8 = 1 << 1;
pub const COLLIDER_EX_ONE_WAY: u8 = 1 << 2;
pub const COLLIDER_EX_CONVEYOR: u8 = 1 << 3;

/// Per-collider hook configuration for one-way platforms and conveyor belts (C6.2).
#[cfg(feature = "physics-2d")]
#[derive(Clone, Copy, Debug, Default)]
pub struct ColliderHookEntry {
    /// Outward pass-through normal (unit vector). Entities approaching opposite to this normal collide;
    /// entities moving with it pass through.
    pub one_way_normal: Option<[f32; 2]>,
    /// Tangent conveyor surface speed (positive moves along `(-normal.y, normal.x)`).
    pub conveyor_speed: f32,
}

/// Zero-overhead `PhysicsHooks` view borrowing `ColliderHookEntry` map during `step()`.
#[cfg(feature = "physics-2d")]
pub struct HyperionPhysicsHooks<'a> {
    pub hooks: &'a HashMap<ColliderHandle, ColliderHookEntry>,
}

#[cfg(feature = "physics-2d")]
impl<'a> PhysicsHooks for HyperionPhysicsHooks<'a> {
    fn filter_contact_pair(&self, _context: &PairFilterContext) -> Option<SolverFlags> {
        Some(SolverFlags::COMPUTE_IMPULSES)
    }

    fn modify_solver_contacts(&self, context: &mut ContactModificationContext) {
        let h1 = self.hooks.get(&context.collider1);
        let h2 = self.hooks.get(&context.collider2);
        let one_way = h1
            .and_then(|e| e.one_way_normal)
            .map(|n| (n, 1.0f32))
            .or_else(|| h2.and_then(|e| e.one_way_normal).map(|n| (n, -1.0f32)));
        if let Some(([nx, ny], sign)) = one_way {
            const STATE_UNKNOWN: u32 = 0;
            const STATE_ALLOWED: u32 = 1;
            const STATE_FORBIDDEN: u32 = 2;
            const MIN_ALIGNMENT: f32 = 0.2;
            let dot = context.normal.x * nx * sign + context.normal.y * ny * sign;
            let ok = dot >= MIN_ALIGNMENT;
            match *context.user_data {
                STATE_UNKNOWN => {
                    if ok {
                        *context.user_data = STATE_ALLOWED;
                    } else {
                        context.solver_contacts.clear();
                        if context.normal.length_squared() > 0.1 {
                            *context.user_data = STATE_FORBIDDEN;
                        }
                        return;
                    }
                }
                STATE_FORBIDDEN => {
                    if ok && context.solver_contacts.iter().all(|c| c.dist > 0.0) {
                        *context.user_data = STATE_ALLOWED;
                    } else {
                        context.solver_contacts.clear();
                        return;
                    }
                }
                STATE_ALLOWED => {
                    if context.solver_contacts.is_empty() {
                        *context.user_data = STATE_UNKNOWN;
                    }
                }
                _ => {
                    *context.user_data = STATE_UNKNOWN;
                }
            }
        }
        let conveyor = h1.map(|e| e.conveyor_speed).unwrap_or(0.0)
            + h2.map(|e| e.conveyor_speed).unwrap_or(0.0);
        if conveyor.abs() > 1e-6 {
            let n = *context.normal;
            // Right-hand tangent: for floor normal (0, +1), positive speed pushes resting bodies in +X.
            let tangent = Vector::new(n.y, -n.x) * conveyor;
            for sc in context.solver_contacts.iter_mut() {
                sc.tangent_velocity = tangent;
            }
        }
    }
}

/// Convert wire byte `0..=3` to Rapier `CoefficientCombineRule`.
#[cfg(feature = "physics-2d")]
#[inline]
pub fn decode_combine_rule(v: u8) -> CoefficientCombineRule {
    match v {
        1 => CoefficientCombineRule::Min,
        2 => CoefficientCombineRule::Multiply,
        3 => CoefficientCombineRule::Max,
        _ => CoefficientCombineRule::Average,
    }
}

/// Convert wire byte `0..=1` to Rapier `MotorModel`.
#[cfg(feature = "physics-2d")]
#[inline]
pub fn decode_motor_model(v: u8) -> MotorModel {
    match v {
        1 => MotorModel::ForceBased,
        _ => MotorModel::AccelerationBased,
    }
}

/// Convert `body_type` byte (`0=dynamic, 1=fixed, 2=kinematic-pos, 3=kinematic-vel`) to Rapier type.
#[cfg(feature = "physics-2d")]
#[inline]
pub fn decode_body_type(v: u8) -> Option<RigidBodyType> {
    match v {
        0 => Some(RigidBodyType::Dynamic),
        1 => Some(RigidBodyType::Fixed),
        2 => Some(RigidBodyType::KinematicPositionBased),
        3 => Some(RigidBodyType::KinematicVelocityBased),
        _ => None,
    }
}

/// Convert 3-bit locked axes mask (`bit0=X, bit1=Y, bit2=Rot`) to Rapier `LockedAxes`.
#[cfg(feature = "physics-2d")]
#[inline]
pub fn decode_locked_axes(bits: u8) -> LockedAxes {
    let mut axes = LockedAxes::empty();
    if bits & 0x01 != 0 {
        axes |= LockedAxes::TRANSLATION_LOCKED_X;
    }
    if bits & 0x02 != 0 {
        axes |= LockedAxes::TRANSLATION_LOCKED_Y;
    }
    if bits & 0x04 != 0 {
        axes |= LockedAxes::ROTATION_LOCKED;
    }
    axes
}

/// Build an extended Rapier `SharedShape` from discriminant + inline/extra parameters.
#[cfg(feature = "physics-2d")]
pub fn build_shape_from_ext(kind: u8, p0: f32, p1: f32, extra: &[u8]) -> Option<SharedShape> {
    let read_f32_at = |buf: &[u8], off: usize| -> Option<f32> {
        if off + 4 > buf.len() {
            return None;
        }
        let v = f32::from_le_bytes(buf[off..off + 4].try_into().ok()?);
        v.is_finite().then_some(v)
    };
    let read_u32_at = |buf: &[u8], off: usize| -> Option<u32> {
        if off + 4 > buf.len() {
            return None;
        }
        Some(u32::from_le_bytes(buf[off..off + 4].try_into().ok()?))
    };

    match kind {
        SHAPE_CIRCLE => {
            (p0.is_finite() && p0 > 0.0).then(|| SharedShape::ball(p0))
        }
        SHAPE_BOX => {
            (p0.is_finite() && p1.is_finite() && p0 > 0.0 && p1 > 0.0)
                .then(|| SharedShape::cuboid(p0 * 0.5, p1 * 0.5))
        }
        SHAPE_CAPSULE_Y => {
            (p0.is_finite() && p1.is_finite() && p0 >= 0.0 && p1 > 0.0)
                .then(|| SharedShape::capsule_y(p0, p1))
        }
        SHAPE_SEGMENT => {
            if extra.len() >= 16 {
                let ax = read_f32_at(extra, 0)?;
                let ay = read_f32_at(extra, 4)?;
                let bx = read_f32_at(extra, 8)?;
                let by = read_f32_at(extra, 12)?;
                Some(SharedShape::segment(Vector::new(ax, ay), Vector::new(bx, by)))
            } else {
                let hx = p0.abs() * 0.5;
                Some(SharedShape::segment(Vector::new(-hx, 0.0), Vector::new(hx, 0.0)))
            }
        }
        SHAPE_CAPSULE_X => {
            (p0.is_finite() && p1.is_finite() && p0 >= 0.0 && p1 > 0.0)
                .then(|| SharedShape::capsule_x(p0, p1))
        }
        SHAPE_ROUND_CUBOID => {
            let br = read_f32_at(extra, 0).unwrap_or(0.05).max(0.0);
            (p0.is_finite() && p1.is_finite() && p0 > 0.0 && p1 > 0.0)
                .then(|| SharedShape::round_cuboid(p0 * 0.5, p1 * 0.5, br))
        }
        SHAPE_HALF_SPACE => {
            let len = (p0 * p0 + p1 * p1).sqrt();
            if !len.is_finite() || len <= 1e-6 {
                return None;
            }
            let dir = Vector::new(p0 / len, p1 / len);
            Some(SharedShape::halfspace(dir))
        }
        SHAPE_CONVEX_POLYGON => {
            let count = (extra.len() / 8).min(256);
            if count < 3 {
                return None;
            }
            let mut pts = Vec::with_capacity(count);
            for i in 0..count {
                pts.push(Vector::new(read_f32_at(extra, i * 8)?, read_f32_at(extra, i * 8 + 4)?));
            }
            SharedShape::convex_hull(&pts)
        }
        SHAPE_ROUND_CONVEX_POLYGON => {
            if extra.len() < 4 + 24 {
                return None;
            }
            let br = read_f32_at(extra, 0)?.max(0.0);
            let rem = &extra[4..];
            let count = (rem.len() / 8).min(256);
            if count < 3 {
                return None;
            }
            let mut pts = Vec::with_capacity(count);
            for i in 0..count {
                pts.push(Vector::new(read_f32_at(rem, i * 8)?, read_f32_at(rem, i * 8 + 4)?));
            }
            SharedShape::round_convex_hull(&pts, br)
        }
        SHAPE_POLYLINE => {
            let count = (extra.len() / 8).min(1024);
            if count < 2 {
                return None;
            }
            let mut pts = Vec::with_capacity(count);
            for i in 0..count {
                pts.push(Vector::new(read_f32_at(extra, i * 8)?, read_f32_at(extra, i * 8 + 4)?));
            }
            let closed = p0 > 0.5;
            let indices = if closed && count >= 3 {
                let mut idx = Vec::with_capacity(count);
                for i in 0..count {
                    idx.push([i as u32, ((i + 1) % count) as u32]);
                }
                Some(idx)
            } else {
                None
            };
            Some(SharedShape::polyline(pts, indices))
        }
        SHAPE_TRI_MESH => {
            // extra: [num_verts: u32][verts: num_verts * 2 f32][indices: M * 3 u32]
            let nv = read_u32_at(extra, 0)? as usize;
            if !(3..=4096).contains(&nv) {
                return None;
            }
            let v_bytes = nv * 8;
            if extra.len() < 4 + v_bytes + 12 {
                return None;
            }
            let mut verts = Vec::with_capacity(nv);
            for i in 0..nv {
                verts.push(Vector::new(
                    read_f32_at(extra, 4 + i * 8)?,
                    read_f32_at(extra, 4 + i * 8 + 4)?,
                ));
            }
            let idx_slice = &extra[4 + v_bytes..];
            let nt = idx_slice.len() / 12;
            let mut tris = Vec::with_capacity(nt);
            for i in 0..nt {
                let a = read_u32_at(idx_slice, i * 12)?;
                let b = read_u32_at(idx_slice, i * 12 + 4)?;
                let c = read_u32_at(idx_slice, i * 12 + 8)?;
                if (a as usize) < nv && (b as usize) < nv && (c as usize) < nv {
                    tris.push([a, b, c]);
                }
            }
            if tris.is_empty() {
                return None;
            }
            SharedShape::trimesh(verts, tris).ok()
        }
        SHAPE_HEIGHT_FIELD => {
            // extra: [heights: N * f32]; scale = (p0, p1)
            let n = extra.len() / 4;
            if n < 2 || !p0.is_finite() || !p1.is_finite() || p0 <= 0.0 || p1 <= 0.0 {
                return None;
            }
            let mut heights = Vec::with_capacity(n);
            for i in 0..n {
                heights.push(read_f32_at(extra, i * 4)?);
            }
            Some(SharedShape::heightfield(heights, Vector::new(p0, p1)))
        }
        SHAPE_COMPOUND => {
            // extra: sequence of 24-byte entries [kind: u8, pad3, ox: f32, oy: f32, orot: f32, p0: f32, p1: f32]
            const REC: usize = 24;
            let count = (extra.len() / REC).min(64);
            if count == 0 {
                return None;
            }
            let mut parts = Vec::with_capacity(count);
            for i in 0..count {
                let base = i * REC;
                let sk = extra[base];
                let ox = read_f32_at(extra, base + 4)?;
                let oy = read_f32_at(extra, base + 8)?;
                let orot = read_f32_at(extra, base + 12)?;
                let sp0 = read_f32_at(extra, base + 16)?;
                let sp1 = read_f32_at(extra, base + 20)?;
                if let Some(sh) = build_shape_from_ext(sk, sp0, sp1, &[]) {
                    parts.push((Pose::new(Vector::new(ox, oy), orot), sh));
                }
            }
            (!parts.is_empty()).then(|| SharedShape::compound(parts))
        }
        _ => None,
    }
}

/// Apply `build_extended_query_filter` flags including body-type exclusions (C6.2).
#[cfg(feature = "physics-2d")]
pub fn build_extended_query_filter<'a>(
    flags: u32,
    groups: u32,
    exclude_handle: Option<RigidBodyHandle>,
) -> QueryFilter<'a> {
    let mut filter = QueryFilter::default();
    if flags & QUERY_FLAG_EXCLUDE_SENSORS != 0 {
        filter.flags |= QueryFilterFlags::EXCLUDE_SENSORS;
    }
    if flags & QUERY_FLAG_USE_GROUPS != 0 {
        let membership = Group::from_bits_truncate(groups & 0xFFFF);
        let group_filter = Group::from_bits_truncate((groups >> 16) & 0xFFFF);
        filter = filter.groups(InteractionGroups::new(
            membership,
            group_filter,
            InteractionTestMode::And,
        ));
    }
    if flags & QUERY_FLAG_USE_EXCLUDE != 0
        && let Some(h) = exclude_handle
    {
        filter = filter.exclude_rigid_body(h);
    }
    if flags & QUERY_FLAG_EXCLUDE_FIXED != 0 {
        filter.flags |= QueryFilterFlags::EXCLUDE_FIXED;
    }
    if flags & QUERY_FLAG_EXCLUDE_DYNAMIC != 0 {
        filter.flags |= QueryFilterFlags::EXCLUDE_DYNAMIC;
    }
    if flags & QUERY_FLAG_EXCLUDE_KINEMATIC != 0 {
        filter.flags |= QueryFilterFlags::EXCLUDE_KINEMATIC;
    }
    filter
}

/// Check if a 32-bit membership/filter pair passes symmetric interaction test.
#[inline]
pub fn groups32_interact(m_a: u32, f_a: u32, m_b: u32, f_b: u32) -> bool {
    (m_a & f_b) != 0 && (m_b & f_a) != 0
}
