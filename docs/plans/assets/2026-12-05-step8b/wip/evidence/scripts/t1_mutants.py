import os, re, subprocess, sys, json
CLONE = '/private/tmp/claude-501/s/071674104610/scratchpad/step8b/plan-8b/tmp-task1'
TARGET = '/private/tmp/claude-501/s/071674104610/scratchpad/step8b/plan-8b/target'
OUT = '/private/tmp/claude-501/s/071674104610/scratchpad/step8b/plan-8b/t1-mutants.txt'
PHY = 'crates/hyperion-core/src/physics.rs'
CP = 'crates/hyperion-core/src/command_processor.rs'
ENG = 'crates/hyperion-core/src/engine.rs'
VP = 'crates/hyperion-core/tests/verify_physics.rs'

PURGE = """
            // Every removal queued before this step was reported in it (Rapier
            // takes them at the step's start): their entries can go.
            for handle in self.removed_colliders.drain(..) {
                self.collider_to_entity.remove(&handle);
            }
"""
DRAIN_ANCHOR = "            // Drain collision events (accumulative across ticks within a frame)\n"
EXTEND = """    if let Some(rb) = physics.rigid_body_set.get(body_handle) {
        physics.removed_colliders.extend_from_slice(rb.colliders());
    }
"""
TICK_LOOP = """        while self.accumulator >= FIXED_DT {
            self.fixed_tick();
            self.accumulator -= FIXED_DT;
            self.tick_count += 1;
        }
"""
END_PURGE = TICK_LOOP + """        #[cfg(feature = "physics-2d")]
        for handle in self.physics.removed_colliders.drain(..) {
            self.physics.collider_to_entity.remove(&handle);
        }
"""
PASS2_NEW = """            if let Some(e) = ext_id {
                physics.collider_to_entity.insert(col_handle, e.0);
            }
"""
PASS2_SLOT = """            let idx = col_handle.0.into_raw_parts().0 as usize;
            if idx >= physics.collider_to_entity.len() {
                physics.collider_to_entity.resize(idx + 1, None);
            }
            physics.collider_to_entity[idx] = ext_id.map(|e| (col_handle, e.0));
"""

def edit(path, old, new, count=1):
    p = os.path.join(CLONE, path)
    s = open(p).read()
    n = s.count(old)
    assert n == count, (path, n, old[:70])
    open(p, 'w').write(s.replace(old, new))

def restore():
    subprocess.run(['git', 'checkout', '-q', 'HEAD', '--', 'crates'], cwd=CLONE, check=True)

def run(label, extra_args=()):
    env = dict(os.environ, CARGO_TARGET_DIR=TARGET)
    cmd = ['cargo', 'test', '-p', 'hyperion-core', '--features', 'physics-2d', '--test', 'verify_physics', *extra_args]
    r = subprocess.run(cmd, cwd=CLONE, env=env, capture_output=True, text=True)
    out = r.stdout + r.stderr
    failed = sorted(set(re.findall(r'^test (\S+) \.\.\. FAILED', out, re.M)))
    result = re.findall(r'^test result: .*$', out, re.M)
    errors = re.findall(r'^error(?:\[\w+\])?: .*$', out, re.M)
    panics = re.findall(r"panicked at [^\n]*\n([^\n]*)", out)
    rec = {'label': label, 'exit': r.returncode, 'result': result, 'failed': failed, 'errors': errors[:5], 'first_panics': panics[:4]}
    with open(OUT, 'a') as f:
        f.write(json.dumps(rec) + '\n')
    print(label, r.returncode, result, failed, errors[:3])

def m1():
    edit(PHY, PURGE, "")
    edit(PHY, DRAIN_ANCHOR, """            for handle in self.removed_colliders.drain(..) {
                self.collider_to_entity.remove(&handle);
            }
""" + DRAIN_ANCHOR)
def m2():
    edit(CP, EXTEND, "")
def m3():
    edit(CP, "            physics.removed_colliders.push(h);\n", "            let _ = h;\n")
def m4():
    edit(PHY, PURGE, "")
def m5():
    edit(PHY, PURGE, "")
    edit(ENG, TICK_LOOP, END_PURGE)
def m6():
    edit(PHY, "pub collider_to_entity: std::collections::HashMap<ColliderHandle, u32>,",
              "pub collider_to_entity: Vec<Option<(ColliderHandle, u32)>>,")
    edit(PHY, "collider_to_entity: std::collections::HashMap::new(),", "collider_to_entity: Vec::new(),")
    edit(PHY, "                self.collider_to_entity.remove(&handle);\n", "                let _ = handle;\n")
    edit(PHY, "self.collider_to_entity.get(&handle).copied()",
              "self.collider_to_entity.get(handle.0.into_raw_parts().0 as usize).copied().flatten()"
              ".filter(|(h, _)| *h == handle).map(|(_, e)| e)")
    edit(PHY, PASS2_NEW, PASS2_SLOT)
def v1a():
    edit(VP, "    e.physics.integration_parameters.length_unit = 100.0;\n",
              "    e.physics.integration_parameters.length_unit = 1.0;\n")
def v1b():
    subprocess.run(['git', 'checkout', '-q', 'b60ba08', '--', 'crates/hyperion-core/src'], cwd=CLONE, check=True)
    v1a()
def v2():
    edit(PHY, "                    length_unit: 100.0,\n", "                    length_unit: 1.0,\n")

open(OUT, 'w').close()
for label, fn in [('M1 purge before the drains', m1), ('M2 no extend in remove_body_and_colliders', m2),
                  ('M3 no push in remove_live_collider', m3), ('M4 no purge', m4),
                  ('M5 purge at the end of update', m5), ('M6 per-index generation slot', m6),
                  ('V1a fix, weightless_world length_unit 1', v1a), ('V1b HEAD src, weightless_world length_unit 1', v1b),
                  ('V2 fix, default length_unit 1', v2)]:
    restore()
    fn()
    run(label)
restore()
subprocess.run(['git', 'status', '--short'], cwd=CLONE)
