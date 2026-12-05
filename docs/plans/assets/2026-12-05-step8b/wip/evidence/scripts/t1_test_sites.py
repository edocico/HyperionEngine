import sys
root = sys.argv[1]
def sub(path, old, new, count):
    p = root + '/' + path
    s = open(p).read()
    n = s.count(old)
    assert n == count, (path, n, count, old[:60])
    s = s.replace(old, new)
    open(p, 'w').write(s)

A_OLD = """        let idx_a = col_handle_a.0.into_raw_parts().0 as usize;
        let idx_b = col_handle_b.0.into_raw_parts().0 as usize;
        let max_idx = idx_a.max(idx_b);
        pw.collider_to_entity.resize(max_idx + 1, None);
        pw.collider_to_entity[idx_a] = Some(100); // external entity id
        pw.collider_to_entity[idx_b] = Some(200);
"""
A_NEW = """        pw.collider_to_entity.insert(col_handle_a, 100); // external entity id
        pw.collider_to_entity.insert(col_handle_b, 200);
"""
B_OLD = """        let idx_a = col_handle_a.0.into_raw_parts().0 as usize;
        let idx_b = col_handle_b.0.into_raw_parts().0 as usize;
        let max_idx = idx_a.max(idx_b);
        pw.collider_to_entity.resize(max_idx + 1, None);
        pw.collider_to_entity[idx_a] = Some(10);
        pw.collider_to_entity[idx_b] = Some(20);
"""
B_NEW = """        pw.collider_to_entity.insert(col_handle_a, 10);
        pw.collider_to_entity.insert(col_handle_b, 20);
"""
def c_old(n):
    return f"""        let idx = col_handle.0.into_raw_parts().0 as usize;
        pw.collider_to_entity.resize(idx + 1, None);
        pw.collider_to_entity[idx] = Some({n});
"""
def c_new(n):
    return f"""        pw.collider_to_entity.insert(col_handle, {n});
"""
D_OLD = """            let idx = col_handle.0.into_raw_parts().0 as usize;
            if idx >= pw.collider_to_entity.len() {
                pw.collider_to_entity.resize(idx + 1, None);
            }
            pw.collider_to_entity[idx] = Some(ext_id);
"""
D_NEW = """            pw.collider_to_entity.insert(col_handle, ext_id);
"""
E_OLD = """            let idx = ch.0.into_raw_parts().0 as usize;
            if idx >= pw.collider_to_entity.len() {
                pw.collider_to_entity.resize(idx + 1, None);
            }
            pw.collider_to_entity[idx] = Some(99);
"""
E_NEW = """            pw.collider_to_entity.insert(ch, 99);
"""
ENG_OLD = """        let idx = col_handle.0.into_raw_parts().0 as usize;
        assert_eq!(engine.physics.collider_to_entity[idx], Some(0));
"""
ENG_NEW = """        assert_eq!(engine.physics.collider_to_entity.get(&col_handle), Some(&0));
"""
P = 'crates/hyperion-core/src/physics.rs'
sub(P, A_OLD, A_NEW, 1)
sub(P, B_OLD, B_NEW, 2)
for n in (42, 77, 88):
    sub(P, c_old(n), c_new(n), 1)
sub(P, D_OLD, D_NEW, 1)
sub(P, E_OLD, E_NEW, 1)
sub('crates/hyperion-core/src/engine.rs', ENG_OLD, ENG_NEW, 1)
print("ok")
