//! Regression tests for scene-graph lifecycle (audit 2026-07, P2-1).
//!
//! Before the audit `DespawnEntity` never touched the hierarchy: a despawned
//! parent left its children pointing at a dead external id (which TS then
//! recycled, silently re-parenting the orphan under a stranger), a despawned
//! child stayed in its parent's `Children` forever, and a despawn/respawn round
//! trip could list the same child twice — after which nothing could remove it.

use hyperion_core::engine::Engine;
use hyperion_core::ring_buffer::{Command, CommandType};
use hyperion_core::store::NO_LINK;

fn c(t: CommandType, id: u32, p: [u8; 16]) -> Command {
    Command { cmd_type: t, entity_id: id, payload: p }
}
fn spawn(id: u32) -> Command { c(CommandType::SpawnEntity, id, [0u8; 16]) }
fn parent(child: u32, par: u32) -> Command {
    let mut p = [0u8; 16];
    p[0..4].copy_from_slice(&par.to_le_bytes());
    c(CommandType::SetParent, child, p)
}
fn despawn(id: u32) -> Command { c(CommandType::DespawnEntity, id, [0u8; 16]) }

fn child_count(e: &Engine, ext_id: u32) -> usize {
    let slot = e.store.slot_of(ext_id).unwrap();
    let mut kids = Vec::new();
    e.store.collect_children_ext(slot, &mut kids);
    kids.len()
}

#[test]
fn h1_despawning_a_parent_orphans_its_children_cleanly() {
    let mut e = Engine::new();
    e.process_commands(&[spawn(0), spawn(1), parent(1, 0)]);
    e.update(1.0 / 60.0);
    e.process_commands(&[despawn(0)]);
    e.update(1.0 / 60.0);

    let child_slot = e.store.slot_of(1).unwrap();
    let p = e.store.parent_ext(child_slot);
    assert_eq!(p, NO_LINK, "the child must become a root, not keep a dangling link");

    e.process_commands(&[spawn(0)]);
    e.update(1.0 / 60.0);
    assert_eq!(child_count(&e, 0), 0);
    assert_eq!(e.store.parent_ext(e.store.slot_of(1).unwrap()), NO_LINK,
        "id reuse must not resurrect the old link");
}

#[test]
fn h2_despawning_a_child_removes_it_from_the_parent() {
    let mut e = Engine::new();
    e.process_commands(&[spawn(0), spawn(1), parent(1, 0)]);
    e.update(1.0 / 60.0);
    assert_eq!(child_count(&e, 0), 1);

    e.process_commands(&[despawn(1)]);
    e.update(1.0 / 60.0);
    assert_eq!(child_count(&e, 0), 0, "dead child ids must be removed from parent");
}

#[test]
fn h3_children_list_never_holds_duplicates() {
    let mut e = Engine::new();
    e.process_commands(&[spawn(0), spawn(1), parent(1, 0)]);
    e.update(1.0 / 60.0);
    e.process_commands(&[despawn(1)]);
    e.process_commands(&[spawn(1)]);
    e.process_commands(&[parent(1, 0)]);
    e.update(1.0 / 60.0);
    assert_eq!(child_count(&e, 0), 1, "the same child must appear exactly once");

    e.process_commands(&[parent(1, NO_LINK)]);
    e.update(1.0 / 60.0);
    assert_eq!(child_count(&e, 0), 0, "unparenting must leave no phantom child behind");
}

#[test]
fn h4_parenting_to_an_unknown_id_is_rejected() {
    let mut e = Engine::new();
    e.process_commands(&[spawn(1), parent(1, 77)]);
    e.update(1.0 / 60.0);
    let p = e.store.parent_ext(e.store.slot_of(1).unwrap());
    assert_eq!(p, NO_LINK, "no half-link may be created");

    e.process_commands(&[spawn(77)]);
    e.update(1.0 / 60.0);
    assert_eq!(e.store.parent_ext(e.store.slot_of(1).unwrap()), NO_LINK);
    assert_eq!(child_count(&e, 77), 0);
}

#[test]
fn h5_overflow_children_are_removed_on_despawn() {
    let mut e = Engine::new();
    let mut cmds = vec![spawn(0)];
    for id in 1..=40u32 {
        cmds.push(spawn(id));
    }
    e.process_commands(&cmds);
    let links: Vec<Command> = (1..=40u32).map(|id| parent(id, 0)).collect();
    e.process_commands(&links);
    e.update(1.0 / 60.0);

    assert_eq!(child_count(&e, 0), 40);

    let kills: Vec<Command> = (1..=40u32).map(despawn).collect();
    e.process_commands(&kills);
    e.update(1.0 / 60.0);
    assert_eq!(child_count(&e, 0), 0);
}

// ─────────────────────────────────────────────────────────────────
// H6/H7 (found 2026-09-26): the GPU rows of a child are in WORLD space.
//
// The SoA writers took world-space data from LOCAL components, which match
// the world only for a root. `write_slot_2d` built the transform row of every
// 2D entity from its own Transform2D, so a 2D child was drawn at its local
// offset from the origin, even with nothing moving. Both writers also took the
// culling sphere's centre from the local position, so a child of any
// archetype was culled against a sphere somewhere else, and could vanish while
// on screen. The world transform of every entity is its ModelMatrix, which
// `propagate_transforms` composes for children.
// ─────────────────────────────────────────────────────────────────
fn spawn2d(id: u32) -> Command {
    let mut p = [0u8; 16];
    p[0] = 1;
    c(CommandType::SpawnEntity, id, p)
}
fn setpos(id: u32, x: f32, y: f32) -> Command {
    let mut p = [0u8; 16];
    p[0..4].copy_from_slice(&x.to_le_bytes());
    p[4..8].copy_from_slice(&y.to_le_bytes());
    c(CommandType::SetPosition, id, p)
}
fn gpu_row(e: &Engine, id: u32) -> (Vec<f32>, [f32; 4], [f32; 16]) {
    let s = e.store.slot_of(id).unwrap();
    let t = e.store.gpu_transforms()[s * 16..s * 16 + 16].to_vec();
    let b = e.store.gpu_bounds()[s * 4..s * 4 + 4].try_into().unwrap();
    (t, b, *e.store.model_matrix(s))
}

#[test]
fn h6_a_2d_child_is_drawn_at_its_world_position() {
    let mut e = Engine::new();
    e.process_commands(&[spawn2d(0), setpos(0, 100.0, 50.0), spawn2d(1), setpos(1, 10.0, 0.0), parent(1, 0)]);
    e.update(1.0 / 60.0);

    let (gpu, _, world) = gpu_row(&e, 1);
    println!("H6 2D child: world t=({}, {}), GPU t=({}, {})", world[12], world[13], gpu[12], gpu[13]);
    assert_eq!((world[12], world[13]), (110.0, 50.0), "the ECS composes the parent in");
    for i in 0..16 {
        assert!((gpu[i] - world[i]).abs() < 1e-4, "GPU word {i} = {}, world = {}", gpu[i], world[i]);
    }
}

#[test]
fn h7_every_culling_sphere_is_centred_on_the_world_position() {
    let mut e = Engine::new();
    e.process_commands(&[
        spawn2d(0), setpos(0, 100.0, 50.0),               // 2D root
        spawn2d(1), setpos(1, 10.0, 0.0), parent(1, 0),   // 2D child
        spawn(2), setpos(2, -40.0, 0.0),                  // 3D root
        spawn(3), setpos(3, 0.0, 7.0), parent(3, 2),      // 3D child
        spawn(4), setpos(4, 1.0, 1.0), parent(4, 3),      // 3D grandchild
    ]);
    e.update(1.0 / 60.0);

    for id in 0..5 {
        let (_, bounds, world) = gpu_row(&e, id);
        println!("H7 id {id}: sphere centre ({}, {}, {}), world t ({}, {}, {})",
            bounds[0], bounds[1], bounds[2], world[12], world[13], world[14]);
        for k in 0..3 {
            assert!((bounds[k] - world[12 + k]).abs() < 1e-4,
                "id {id}: sphere centre[{k}] = {}, world translation = {}", bounds[k], world[12 + k]);
        }
    }
}

// ─────────────────────────────────────────────────────────────────
// H8 (found 2026-09-26 by review): an orphan is re-staged at once.
//
// Despawning a parent, or re-spawning its external id, turns each child into a
// root: `unlink_hierarchy` sets Parent to u32::MAX. Nothing marked the child
// dirty, so its GPU row and culling sphere stayed at the dead parent's world
// position for as long as nothing else touched it. Its ECS ModelMatrix had
// already moved back to the local offset.
// ─────────────────────────────────────────────────────────────────
#[test]
fn h8_an_orphaned_child_is_restaged_at_its_new_world_position() {
    for child_2d in [true, false] {
        for respawn in [false, true] {
            let mut e = Engine::new();
            let child = if child_2d { spawn2d(1) } else { spawn(1) };
            e.process_commands(&[
                spawn2d(0), setpos(0, 100.0, 50.0),
                child, setpos(1, 10.0, 0.0), parent(1, 0),
                spawn(2), // filler, so the child is not in the swap-remove last slot
                spawn(3), setpos(3, 1.0, 0.0), parent(3, 1), // grandchild
            ]);
            e.update(1.0 / 60.0);

            let orphaning = if respawn { spawn(0) } else { despawn(0) };
            e.process_commands(&[orphaning]);
            e.update(1.0 / 60.0);

            let (gpu, bounds, world) = gpu_row(&e, 1);
            let case = format!("child_2d={child_2d} respawn={respawn}");
            println!("H8 {case}: world t=({}, {}), GPU t=({}, {}), sphere=({}, {})",
                world[12], world[13], gpu[12], gpu[13], bounds[0], bounds[1]);
            assert_eq!((world[12], world[13]), (10.0, 0.0), "{case}: the orphan is a root at its local offset");
            assert_eq!((gpu[12], gpu[13]), (10.0, 0.0), "{case}: GPU transform row");
            assert_eq!((bounds[0], bounds[1]), (10.0, 0.0), "{case}: culling sphere centre");

            let (gpu, bounds, world) = gpu_row(&e, 3);
            assert_eq!((world[12], world[13]), (11.0, 0.0), "{case}: grandchild follows the orphan");
            assert_eq!((gpu[12], gpu[13]), (11.0, 0.0), "{case}: grandchild GPU transform row");
            assert_eq!((bounds[0], bounds[1]), (11.0, 0.0), "{case}: grandchild culling sphere centre");
        }
    }
}

#[test]
fn h9_reparenting_deep_chains_past_max_depth_is_rejected() {
    let mut e = Engine::new();
    // Chain 1: 0 -> 1 -> ... -> 40 (depth 40)
    // Chain 2: 100 -> 101 -> ... -> 140 (subtree depth 40)
    let mut cmds = Vec::new();
    for id in 0..=40u32 {
        cmds.push(spawn(id));
        cmds.push(setpos(id, 1.0, 0.0));
        if id > 0 {
            cmds.push(parent(id, id - 1));
        }
    }
    for id in 100..=140u32 {
        cmds.push(spawn(id));
        cmds.push(setpos(id, 1.0, 0.0));
        if id > 100 {
            cmds.push(parent(id, id - 1));
        }
    }
    e.process_commands(&cmds);
    e.update(1.0 / 60.0);

    // Combining two chains of depth 40 would produce depth 81 > MAX_HIERARCHY_DEPTH (64).
    assert!(
        !e.store.set_parent(100, 40),
        "reparenting a depth-40 subtree under a depth-40 node must be rejected"
    );
    e.process_commands(&[parent(100, 40)]);
    e.update(1.0 / 60.0);
    assert_eq!(
        e.store.parent_ext(e.store.slot_of(100).unwrap()),
        NO_LINK,
        "command-path SetParent must also leave root_chain_2 unparented"
    );
    assert_eq!(child_count(&e, 40), 0);
    e.store.assert_invariants();
}

#[test]
fn h10_reparenting_exact_depth_64_accepted_and_65_rejected() {
    let mut e = Engine::new();
    let mut cmds = Vec::new();
    // Upper chain: 0 -> 1 -> ... -> 32 (depth 32, 33 nodes)
    for id in 0..=32u32 {
        cmds.push(spawn(id));
        cmds.push(setpos(id, 1.0, 0.0));
        if id > 0 {
            cmds.push(parent(id, id - 1));
        }
    }
    // Lower chain: 100 -> 101 -> ... -> 131 (subtree depth 31, 32 nodes)
    for id in 100..=131u32 {
        cmds.push(spawn(id));
        cmds.push(setpos(id, 1.0, 0.0));
        if id > 100 {
            cmds.push(parent(id, id - 1));
        }
    }
    cmds.push(spawn(132));
    cmds.push(setpos(132, 1.0, 0.0));
    // Shallow branch under 100 to verify DFS scans all branches, not only first child.
    cmds.push(spawn(200));
    cmds.push(parent(200, 100));
    // Anchor node at depth 1 to test preservation of existing parent on rejected reparent.
    cmds.push(spawn(300));
    cmds.push(parent(300, 0));

    e.process_commands(&cmds);
    e.update(1.0 / 60.0);

    // Exact depth 64: 32 + 1 + 31 = 64 -> ACCEPTED and propagated all the way to 131.
    assert!(
        e.store.set_parent(100, 32),
        "total depth 32 + 1 + 31 == 64 must be accepted"
    );
    e.update(1.0 / 60.0);
    let (_, _, world_131) = gpu_row(&e, 131);
    assert_eq!(
        world_131[12], 65.0,
        "depth-64 leaf must accumulate all 65 transforms (0..=32 and 100..=131)"
    );

    // Moving root 0 propagates down to depth 64 (Pass C).
    e.process_commands(&[setpos(0, 10.0, 0.0)]);
    e.update(1.0 / 60.0);
    assert_eq!(gpu_row(&e, 131).2[12], 74.0);

    // Moving depth-64 leaf directly updates cleanly (Pass B).
    e.process_commands(&[setpos(131, 2.0, 0.0)]);
    e.update(1.0 / 60.0);
    assert_eq!(gpu_row(&e, 131).2[12], 75.0);

    // Appending depth 65 leaf must be rejected.
    assert!(
        !e.store.set_parent(132, 131),
        "appending under a depth-64 node (total depth 65) must be rejected"
    );

    // Reparent 100 under 300 (depth 1 -> total depth 33), then extend lower chain to 32 (132 under 131).
    assert!(e.store.set_parent(100, 300));
    assert!(e.store.set_parent(132, 131));
    // Now reparenting 100 (subtree depth 32) under 32 (ancestor depth 32) -> 32 + 1 + 32 = 65 > 64 -> REJECTED!
    assert!(
        !e.store.set_parent(100, 32),
        "total depth 32 + 1 + 32 == 65 must be rejected"
    );
    assert_eq!(
        e.store.parent_ext(e.store.slot_of(100).unwrap()),
        300,
        "rejected reparent must preserve previous parent link"
    );
    assert_eq!(child_count(&e, 32), 0);
    e.store.assert_invariants();
}

#[test]
fn h11_single_chain_exact_boundary_depth_64_accepted_and_65_rejected() {
    let mut e = Engine::new();
    let mut cmds = Vec::new();
    for id in 0..=65u32 {
        cmds.push(spawn(id));
        cmds.push(setpos(id, 1.0, 0.0));
    }
    e.process_commands(&cmds);

    for id in 1..=64u32 {
        assert!(
            e.store.set_parent(id, id - 1),
            "attaching node {id} at depth {id} <= 64 must be accepted"
        );
    }
    assert!(
        !e.store.set_parent(65, 64),
        "attaching node 65 at depth 65 > 64 must be rejected"
    );
    e.update(1.0 / 60.0);
    assert_eq!(gpu_row(&e, 64).2[12], 65.0);
    assert_eq!(e.store.parent_ext(e.store.slot_of(65).unwrap()), NO_LINK);
    e.store.assert_invariants();
}
