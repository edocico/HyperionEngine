#![cfg(feature = "physics-2d")]
// Throwaway probe (never committed): the reported contact-force magnitude of a
// pressed ball for several solver iteration counts.
use hyperion_core::engine::{Engine, FIXED_DT};
use hyperion_core::rapier2d;
use hyperion_core::ring_buffer::{Command, CommandType};

fn cmd(t: CommandType, id: u32, payload: [u8; 16]) -> Command {
    Command { cmd_type: t, entity_id: id, payload }
}
fn f2(t: CommandType, id: u32, a: f32, b: f32) -> Command {
    let mut p = [0u8; 16];
    p[0..4].copy_from_slice(&a.to_le_bytes());
    p[4..8].copy_from_slice(&b.to_le_bytes());
    cmd(t, id, p)
}
fn spawn2d(id: u32) -> Command { let mut p = [0u8; 16]; p[0] = 1; cmd(CommandType::SpawnEntity, id, p) }
fn body(id: u32, kind: u8) -> Command { let mut p = [0u8; 16]; p[0] = kind; cmd(CommandType::CreateRigidBody, id, p) }
fn collider(id: u32, shape: u8, a: f32, b: f32) -> Command {
    let mut p = [0u8; 16]; p[0] = shape;
    p[1..5].copy_from_slice(&a.to_le_bytes()); p[5..9].copy_from_slice(&b.to_le_bytes());
    cmd(CommandType::CreateCollider, id, p)
}
fn events(id: u32, m: u8) -> Command { let mut p = [0u8; 16]; p[0] = m; cmd(CommandType::SetColliderEvents, id, p) }

#[test]
fn magnitudes() {
    for (n, lu) in [(1usize, 100.0f32), (2, 100.0), (4, 100.0), (8, 100.0), (4, 1.0)] {
        let mut e = Engine::new();
        e.physics.gravity = rapier2d::math::Vector::new(0.0, 0.0);
        e.physics.integration_parameters.length_unit = lu;
        e.physics.integration_parameters.num_solver_iterations = n;
        e.process_commands(&[
            spawn2d(1), f2(CommandType::SetPosition, 1, 50.0, 0.0), body(1, 1), collider(1, 1, 10.0, 200.0),
            spawn2d(0), f2(CommandType::SetPosition, 0, 40.0, 0.0), body(0, 0), collider(0, 0, 5.0, 0.0), events(0, 0x02),
        ]);
        e.update(FIXED_DT);
        e.process_commands(&[f2(CommandType::ApplyForce, 0, 1000.0, 0.0)]);
        let mut mags = Vec::new();
        for _ in 0..4 {
            e.update(FIXED_DT);
            mags.extend(e.physics.frame_contact_force_events.iter().map(|ev| ev.total_force_magnitude));
        }
        println!("MAG n={n} length_unit={lu}: {mags:?}");
    }
}
