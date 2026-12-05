"""Decision 3, cost-and-risk lens: apply fix F1 (reverse map keyed by the full
ColliderHandle + a list of removed handles purged after the next step) to a
throwaway clone. Every anchor must occur exactly once."""
import sys, pathlib

root = pathlib.Path(sys.argv[1])
P = root / "crates/hyperion-core/src/physics.rs"
C = root / "crates/hyperion-core/src/command_processor.rs"
E = root / "crates/hyperion-core/src/engine.rs"

def sub(path, old, new):
    text = path.read_text()
    n = text.count(old)
    assert n == 1, f"{path.name}: anchor found {n} times:\n{old}"
    path.write_text(text.replace(old, new))

# ---------------- production: physics.rs ----------------
sub(P, """        // Reverse map: ColliderHandle index -> external entity ID (for event translation)
        pub collider_to_entity: Vec<Option<u32>>,
""", """        // Reverse map: full ColliderHandle -> external entity ID (event translation
        // and queries). Keyed by the WHOLE handle: Rapier hands a removed
        // collider's arena index to the next insert at once (LIFO), while the
        // removal's `Stopped` arrives at the next step under the OLD handle. An
        // index-only key reported that Stopped against the new collider's entity.
        pub collider_to_entity: std::collections::HashMap<ColliderHandle, u32>,
        /// Colliders removed since the last step. Their entries stay in
        /// `collider_to_entity` until the step that reports their removal has
        /// translated it (P1-14c); `step` then purges them.
        pub removed_colliders: Vec<ColliderHandle>,
""")
sub(P, """                collider_to_entity: Vec::new(),
""", """                collider_to_entity: std::collections::HashMap::new(),
                removed_colliders: Vec::new(),
""")
sub(P, """            while let Ok(event) = self.force_recv.try_recv() {
                self.translate_contact_force(event);
            }
        }
""", """            while let Ok(event) = self.force_recv.try_recv() {
                self.translate_contact_force(event);
            }

            // Rapier took every removal queued before this step at its start
            // and has reported them all: their entries can go.
            for handle in self.removed_colliders.drain(..) {
                self.collider_to_entity.remove(&handle);
            }
        }
""")
sub(P, """        fn collider_handle_to_entity(&self, handle: ColliderHandle) -> Option<u32> {
            let idx = handle.0.into_raw_parts().0 as usize;
            self.collider_to_entity.get(idx).copied().flatten()
        }
""", """        fn collider_handle_to_entity(&self, handle: ColliderHandle) -> Option<u32> {
            self.collider_to_entity.get(&handle).copied()
        }
""")
sub(P, """            // Reverse map for event translation
            let idx = col_handle.0.into_raw_parts().0 as usize;
            if idx >= physics.collider_to_entity.len() {
                physics.collider_to_entity.resize(idx + 1, None);
            }
            // Always write the slot: Rapier recycles arena indices, so leaving a
            // stale entry behind mis-attributed the previous owner's collisions
            // (audit 2026-07, P3-5).
            physics.collider_to_entity[idx] = ext_id.map(|e| e.0);
""", """            // Reverse map for event translation, keyed by the full handle: a
            // recycled arena index carries a new generation, so the previous
            // owner's entry (kept until its removal is reported) stays apart.
            if let Some(e) = ext_id {
                physics.collider_to_entity.insert(col_handle, e.0);
            }
""")
sub(P, """            // Reverse map for event translation (mirrors physics_sync_pre).
            let idx = col_handle.0.into_raw_parts().0 as usize;
            if idx >= physics.collider_to_entity.len() {
                physics.collider_to_entity.resize(idx + 1, None);
            }
            physics.collider_to_entity[idx] = Some(ext_id);
""", """            // Reverse map for event translation (mirrors physics_sync_pre).
            physics.collider_to_entity.insert(col_handle, ext_id);
""")

# ---------------- production: command_processor.rs ----------------
sub(C, """        // Reverse-map entry intentionally left in place — see
        // `remove_body_and_colliders` for why (P1-14c).
        physics.collider_set.remove(
""", """        // The reverse-map entry stays until the next step — see
        // `remove_body_and_colliders` for why (P1-14c).
        physics.removed_colliders.push(h);
        physics.collider_set.remove(
""")
sub(C, """    // (audit 2026-07, P1-14c).
    //
    // The stale entry is NOT always harmless. Rapier frees the arena index at
    // once and reuses it (LIFO), and `collider_handle_to_entity` looks up by
    // index alone, ignoring the generation. A collider created before that next
    // step (Pass 2 of `physics_sync_pre`: in this frame, or in a later one if
    // this one runs no tick) overwrites the entry, and the removed collider's
    // Stopped event is then reported against the NEW collider's entity:
    // despawn(1) + a collider for 3 in the same frame gave Stopped(3, 2).
    // Known, not fixed (id-reuse design §3): the map needs the generation.
    // Once that step has run, the entry is read again only for a collider
    // that recycles the index, and Pass 2 overwrites it when that one is made.
    physics.rigid_body_set.remove(
""", """    // (audit 2026-07, P1-14c). The entries are keyed by the full handle, so a
    // collider that recycles the arena index before that step (Rapier reuses
    // it at once, LIFO) cannot take the Stopped over; `step` purges the
    // removed handles once it has run.
    if let Some(rb) = physics.rigid_body_set.get(body_handle) {
        physics.removed_colliders.extend_from_slice(rb.colliders());
    }
    physics.rigid_body_set.remove(
""")

# ---------------- tests: 8 sites in physics.rs, 1 in engine.rs ----------------
sub(P, """        // Register reverse mapping
        let idx_a = col_handle_a.0.into_raw_parts().0 as usize;
        let idx_b = col_handle_b.0.into_raw_parts().0 as usize;
        let max_idx = idx_a.max(idx_b);
        pw.collider_to_entity.resize(max_idx + 1, None);
        pw.collider_to_entity[idx_a] = Some(100); // external entity id
        pw.collider_to_entity[idx_b] = Some(200);
""", """        // Register reverse mapping
        pw.collider_to_entity.insert(col_handle_a, 100); // external entity id
        pw.collider_to_entity.insert(col_handle_b, 200);
""")
sub(P, """        // Register mapping
        let idx_a = col_handle_a.0.into_raw_parts().0 as usize;
        let idx_b = col_handle_b.0.into_raw_parts().0 as usize;
        let max_idx = idx_a.max(idx_b);
        pw.collider_to_entity.resize(max_idx + 1, None);
        pw.collider_to_entity[idx_a] = Some(10);
        pw.collider_to_entity[idx_b] = Some(20);
""", """        // Register mapping
        pw.collider_to_entity.insert(col_handle_a, 10);
        pw.collider_to_entity.insert(col_handle_b, 20);
""")
sub(P, """        // Register reverse mapping
        let idx_a = col_handle_a.0.into_raw_parts().0 as usize;
        let idx_b = col_handle_b.0.into_raw_parts().0 as usize;
        let max_idx = idx_a.max(idx_b);
        pw.collider_to_entity.resize(max_idx + 1, None);
        pw.collider_to_entity[idx_a] = Some(10);
        pw.collider_to_entity[idx_b] = Some(20);
""", """        // Register reverse mapping
        pw.collider_to_entity.insert(col_handle_a, 10);
        pw.collider_to_entity.insert(col_handle_b, 20);
""")
for val in ("42", "77", "88"):
    sub(P, f"""        let idx = col_handle.0.into_raw_parts().0 as usize;
        pw.collider_to_entity.resize(idx + 1, None);
        pw.collider_to_entity[idx] = Some({val});
""", f"""        pw.collider_to_entity.insert(col_handle, {val});
""")
sub(P, """            let idx = col_handle.0.into_raw_parts().0 as usize;
            if idx >= pw.collider_to_entity.len() {
                pw.collider_to_entity.resize(idx + 1, None);
            }
            pw.collider_to_entity[idx] = Some(ext_id);
""", """            pw.collider_to_entity.insert(col_handle, ext_id);
""")
sub(P, """            let idx = ch.0.into_raw_parts().0 as usize;
            if idx >= pw.collider_to_entity.len() {
                pw.collider_to_entity.resize(idx + 1, None);
            }
            pw.collider_to_entity[idx] = Some(99);
""", """            pw.collider_to_entity.insert(ch, 99);
""")
sub(E, """        let idx = col_handle.0.into_raw_parts().0 as usize;
        assert_eq!(engine.physics.collider_to_entity[idx], Some(0));
""", """        assert_eq!(engine.physics.collider_to_entity.get(&col_handle), Some(&0));
""")
print("F1 applied")
