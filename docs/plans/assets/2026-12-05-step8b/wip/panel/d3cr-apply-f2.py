"""Decision 3, cost-and-risk lens: fix F2 — keep the index-keyed Vec for live
colliders, add a side list of removed (full handle, entity) consulted first and
cleared after the next step. Anchors must be unique."""
import sys, pathlib

root = pathlib.Path(sys.argv[1])
P = root / "crates/hyperion-core/src/physics.rs"
C = root / "crates/hyperion-core/src/command_processor.rs"

def sub(path, old, new):
    text = path.read_text()
    n = text.count(old)
    assert n == 1, f"{path.name}: anchor found {n} times:\n{old}"
    path.write_text(text.replace(old, new))

sub(P, """        pub collider_to_entity: Vec<Option<u32>>,
""", """        pub collider_to_entity: Vec<Option<u32>>,
        /// Colliders removed since the last step, with their entity, looked up
        /// by FULL handle before the index: Pass 2 may hand a removed index to a
        /// new collider before the step that reports the removal (P1-14c).
        pub removed_colliders: Vec<(ColliderHandle, Option<u32>)>,
""")
sub(P, """                collider_to_entity: Vec::new(),
""", """                collider_to_entity: Vec::new(),
                removed_colliders: Vec::new(),
""")
sub(P, """            while let Ok(event) = self.force_recv.try_recv() {
                self.translate_contact_force(event);
            }
        }
""", """            while let Ok(event) = self.force_recv.try_recv() {
                self.translate_contact_force(event);
            }

            // Every removal queued before this step has been reported.
            self.removed_colliders.clear();
        }

        /// Record a collider about to be removed, with its entity, so the Stopped
        /// that reports its removal at the next step still names it.
        pub fn note_removed_collider(&mut self, handle: ColliderHandle) {
            let idx = handle.0.into_raw_parts().0 as usize;
            let ext = self.collider_to_entity.get(idx).copied().flatten();
            self.removed_colliders.push((handle, ext));
        }
""")
sub(P, """        fn collider_handle_to_entity(&self, handle: ColliderHandle) -> Option<u32> {
            let idx = handle.0.into_raw_parts().0 as usize;
""", """        fn collider_handle_to_entity(&self, handle: ColliderHandle) -> Option<u32> {
            if let Some(&(_, ext)) = self.removed_colliders.iter().find(|(h, _)| *h == handle) {
                return ext;
            }
            let idx = handle.0.into_raw_parts().0 as usize;
""")
sub(C, """        // Reverse-map entry intentionally left in place — see
        // `remove_body_and_colliders` for why (P1-14c).
        physics.collider_set.remove(
""", """        // Reverse-map entry intentionally left in place — see
        // `remove_body_and_colliders` for why (P1-14c).
        physics.note_removed_collider(h);
        physics.collider_set.remove(
""")
sub(C, """    physics.rigid_body_set.remove(
        body_handle,
        &mut physics.island_manager,
        &mut physics.collider_set,
""", """    let attached: Vec<_> = physics
        .rigid_body_set
        .get(body_handle)
        .map(|b| b.colliders().to_vec())
        .unwrap_or_default();
    for h in attached {
        physics.note_removed_collider(h);
    }
    physics.rigid_body_set.remove(
        body_handle,
        &mut physics.island_manager,
        &mut physics.collider_set,
""")
print("F2 applied")
