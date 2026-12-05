import os, subprocess, sys, re
sys.path.insert(0, '/private/tmp/claude-501/s/071674104610/scratchpad/step8b/plan-8b-scripts')
import t1_mutants_lib as L
env = dict(os.environ, CARGO_TARGET_DIR=L.TARGET)
L.restore()
L.m5()
L.edit(L.VP, """    assert_eq!(e.physics.collider_to_entity.len(), e.physics.collider_set.len() + 1,
        "the removed collider's entry survives a frame that ran no step");
""", "")
r = subprocess.run(['cargo', 'test', '-p', 'hyperion-core', '--features', 'physics-2d', '--test', 'verify_physics', '--', 'p26'],
                   cwd=L.CLONE, env=env, capture_output=True, text=True)
out = r.stdout + r.stderr
for m in re.finditer(r"thread '([^']+)'[^\n]*panicked at [^\n]*\n((?:[^\n]*\n){1,3})", out):
    print('M5b', m.group(1), '=>', m.group(2).strip().replace('\n', ' | '))
print(re.findall(r'^test result: .*$', out, re.M))
L.restore()
subprocess.run(['git', 'status', '--short'], cwd=L.CLONE)
