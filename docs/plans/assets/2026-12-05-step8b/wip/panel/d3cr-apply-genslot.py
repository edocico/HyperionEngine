"""Rejected variant G: one slot per arena index holding (generation, entity),
the lookup comparing the generation. Production sites only (the 9 test sites
would also need changing; this run only checks p15 and the reuse tests)."""
import sys, pathlib

root = pathlib.Path(sys.argv[1])
P = root / "crates/hyperion-core/src/physics.rs"

def sub(path, old, new):
    text = path.read_text()
    n = text.count(old)
    assert n == 1, f"{path.name}: anchor found {n} times:\n{old}"
    path.write_text(text.replace(old, new))

sub(P, "        pub collider_to_entity: Vec<Option<u32>>,\n",
       "        pub collider_to_entity: Vec<Option<(u32, u32)>>,\n")
sub(P, """            let idx = handle.0.into_raw_parts().0 as usize;
            self.collider_to_entity.get(idx).copied().flatten()
""", """            let (idx, generation) = handle.0.into_raw_parts();
            match self.collider_to_entity.get(idx as usize).copied().flatten() {
                Some((g, e)) if g == generation => Some(e),
                _ => None,
            }
""")
sub(P, "            physics.collider_to_entity[idx] = ext_id.map(|e| e.0);\n",
       "            physics.collider_to_entity[idx] = ext_id.map(|e| (col_handle.0.into_raw_parts().1, e.0));\n")
sub(P, "            physics.collider_to_entity[idx] = Some(ext_id);\n",
       "            physics.collider_to_entity[idx] = Some((col_handle.0.into_raw_parts().1, ext_id));\n")
print("generation-slot variant applied")
