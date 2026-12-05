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
