"""Throwaway: apply the full-handle collider map fix to the panel clone."""
import re
import sys

root = sys.argv[1]
phys = f"{root}/crates/hyperion-core/src/physics.rs"
cp = f"{root}/crates/hyperion-core/src/command_processor.rs"
eng = f"{root}/crates/hyperion-core/src/engine.rs"


def sub_exact(text, old, new, count, label):
    n = text.count(old)
    if n != count:
        raise SystemExit(f"{label}: expected {count} match(es), found {n}")
    return text.replace(old, new)


def sub_re(text, pattern, repl, count, label):
    new, n = re.subn(pattern, repl, text)
    if n != count:
        raise SystemExit(f"{label}: expected {count} regex match(es), found {n}")
    return new


p = open(phys).read()
p = sub_exact(p,
    "        // Reverse map: ColliderHandle index -> external entity ID (for event translation)\n"
    "        pub collider_to_entity: Vec<Option<u32>>,\n",
    "        // Reverse map: FULL ColliderHandle (index + generation) -> external entity ID.\n"
    "        // A removed collider keeps its entry until the step after its removal has\n"
    "        // translated its last Stopped (P1-14c); `step()` then purges it.\n"
    "        pub collider_to_entity: std::collections::HashMap<ColliderHandle, u32>,\n"
    "        /// Set when a collider leaves the set; the next `step()` purges dead entries.\n"
    "        pub colliders_removed: bool,\n",
    1, "field")
p = sub_exact(p,
    "                collider_to_entity: Vec::new(),\n",
    "                collider_to_entity: std::collections::HashMap::new(),\n"
    "                colliders_removed: false,\n",
    1, "init")
p = sub_exact(p,
    "            // Drain contact force events\n"
    "            while let Ok(event) = self.force_recv.try_recv() {\n"
    "                self.translate_contact_force(event);\n"
    "            }\n"
    "        }\n",
    "            // Drain contact force events\n"
    "            while let Ok(event) = self.force_recv.try_recv() {\n"
    "                self.translate_contact_force(event);\n"
    "            }\n"
    "\n"
    "            // Colliders removed before this step had their last Stopped emitted and\n"
    "            // translated above: drop their entries now, never earlier (an update\n"
    "            // can run 0 steps, and the Stopped comes only with the next one).\n"
    "            if std::mem::take(&mut self.colliders_removed) {\n"
    "                let live = &self.collider_set;\n"
    "                self.collider_to_entity.retain(|h, _| live.contains(*h));\n"
    "            }\n"
    "        }\n",
    1, "purge")
p = sub_exact(p,
    "            let idx = handle.0.into_raw_parts().0 as usize;\n"
    "            self.collider_to_entity.get(idx).copied().flatten()\n",
    "            self.collider_to_entity.get(&handle).copied()\n",
    1, "lookup")
p = sub_exact(p,
    "            // Reverse map for event translation\n"
    "            let idx = col_handle.0.into_raw_parts().0 as usize;\n"
    "            if idx >= physics.collider_to_entity.len() {\n"
    "                physics.collider_to_entity.resize(idx + 1, None);\n"
    "            }\n"
    "            // Always write the slot: Rapier recycles arena indices, so leaving a\n"
    "            // stale entry behind mis-attributed the previous owner's collisions\n"
    "            // (audit 2026-07, P3-5).\n"
    "            physics.collider_to_entity[idx] = ext_id.map(|e| e.0);\n",
    "            // Reverse map, keyed by the full handle: a recycled arena index has a\n"
    "            // new generation, so the previous owner's entry (kept for its last\n"
    "            // Stopped) never answers for this collider (P3-5, P1-14c).\n"
    "            if let Some(e) = ext_id {\n"
    "                physics.collider_to_entity.insert(col_handle, e.0);\n"
    "            }\n",
    1, "pass2")
p = sub_exact(p,
    "            let idx = col_handle.0.into_raw_parts().0 as usize;\n"
    "            if idx >= physics.collider_to_entity.len() {\n"
    "                physics.collider_to_entity.resize(idx + 1, None);\n"
    "            }\n"
    "            physics.collider_to_entity[idx] = Some(ext_id);\n",
    "            physics.collider_to_entity.insert(col_handle, ext_id);\n",
    1, "restore")
# Test sites: two-handle registrations (3 sites).
p = sub_re(p,
    r"        let idx_a = col_handle_a\.0\.into_raw_parts\(\)\.0 as usize;\n"
    r"        let idx_b = col_handle_b\.0\.into_raw_parts\(\)\.0 as usize;\n"
    r"        let max_idx = idx_a\.max\(idx_b\);\n"
    r"        pw\.collider_to_entity\.resize\(max_idx \+ 1, None\);\n"
    r"        pw\.collider_to_entity\[idx_a\] = Some\((\d+)\);[^\n]*\n"
    r"        pw\.collider_to_entity\[idx_b\] = Some\((\d+)\);\n",
    r"        pw.collider_to_entity.insert(col_handle_a, \1);\n"
    r"        pw.collider_to_entity.insert(col_handle_b, \2);\n",
    3, "tests-two")
# Single-handle registrations (3 sites).
p = sub_re(p,
    r"        let idx = col_handle\.0\.into_raw_parts\(\)\.0 as usize;\n"
    r"        pw\.collider_to_entity\.resize\(idx \+ 1, None\);\n"
    r"        pw\.collider_to_entity\[idx\] = Some\((\d+)\);\n",
    r"        pw.collider_to_entity.insert(col_handle, \1);\n",
    3, "tests-one")
# Loop registrations (2 sites).
p = sub_re(p,
    r"            let idx = (col_handle|ch)\.0\.into_raw_parts\(\)\.0 as usize;\n"
    r"            if idx >= pw\.collider_to_entity\.len\(\) \{\n"
    r"                pw\.collider_to_entity\.resize\(idx \+ 1, None\);\n"
    r"            \}\n"
    r"            pw\.collider_to_entity\[idx\] = Some\((\w+)\);\n",
    r"            pw.collider_to_entity.insert(\1, \2);\n",
    2, "tests-loop")
open(phys, "w").write(p)

c = open(cp).read()
c = sub_exact(c,
    "            &mut physics.rigid_body_set,\n"
    "            true,\n"
    "        );\n"
    "        let _ = world.remove_one::<crate::physics::PhysicsColliderHandle>(entity);\n",
    "            &mut physics.rigid_body_set,\n"
    "            true,\n"
    "        );\n"
    "        physics.colliders_removed = true;\n"
    "        let _ = world.remove_one::<crate::physics::PhysicsColliderHandle>(entity);\n",
    1, "remove_live_collider")
c = sub_exact(c,
    "        true, // remove_attached_colliders\n"
    "    );\n"
    "    true\n",
    "        true, // remove_attached_colliders\n"
    "    );\n"
    "    physics.colliders_removed = true;\n"
    "    true\n",
    1, "remove_body_and_colliders")
open(cp, "w").write(c)

e = open(eng).read()
e = sub_exact(e,
    "        let idx = col_handle.0.into_raw_parts().0 as usize;\n"
    "        assert_eq!(engine.physics.collider_to_entity[idx], Some(0));\n",
    "        assert_eq!(engine.physics.collider_to_entity.get(&col_handle), Some(&0));\n",
    1, "engine-test")
open(eng, "w").write(e)
print("patched")
