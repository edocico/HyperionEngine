# Re-runs four mutants in the throwaway clone, with the clone's OWN target dir,
# to capture the failing test's print and panic message; restores each file.
import os, subprocess
P = '/private/tmp/claude-501/s/071674104610/scratchpad/step8b/plan-8b'
C = P + '/tmp-task3'
PH = 'crates/hyperion-core/src/physics.rs'
PC = 'crates/hyperion-core/src/physics_commands.rs'
EN = 'crates/hyperion-core/src/engine.rs'
BUILD = '        .active_collision_types(collision_types_for(pending.is_sensor))\n'
M = [
  ('S6', PC, 'collider.set_active_collision_types(collision_types_for(is_sensor));',
   'collider.set_active_collision_types(collision_types_for(true));', 'p36'),
  ('F3', PH, BUILD, BUILD + '        .contact_force_event_threshold(1.0e9)\n', 'p38'),
  ('F6', PH, '    let mut cmd = hecs::CommandBuffer::new();\n\n    // Pass 1:',
   '    for (_, b) in physics.rigid_body_set.iter_mut() { if b.is_dynamic() { b.wake_up(true); } }\n'
   '    let mut cmd = hecs::CommandBuffer::new();\n\n    // Pass 1:', 'p38'),
  ('F7', EN, '            self.physics.frame_contact_force_events.clear();\n', '', 'p38'),
]
env = dict(os.environ, CARGO_TARGET_DIR=C + '/target-red')
out = open(P + '/t3-mutants-msgs.txt', 'w')
for label, f, old, new, test in M:
    path = os.path.join(C, f)
    s = open(path).read()
    assert s.count(old) == 1, (label, 'anchor')
    open(path, 'w').write(s.replace(old, new))
    r = subprocess.run(['cargo', 'test', '-p', 'hyperion-core', '--all-features', '--test', 'verify_physics',
                        '--', test, '--nocapture'], cwd=C, env=env, capture_output=True, text=True)
    subprocess.run(['git', 'checkout', '-q', '--', f], cwd=C, check=True)
    lines = [l for l in (r.stdout + r.stderr).splitlines()
             if l.startswith(('P3', 'thread', 'assertion', '  left', ' right', 'test result'))
             or 'one event per' in l or 'falls asleep' in l]
    out.write(f'==== {label} exit {r.returncode}\n' + '\n'.join(l[:700] for l in lines) + '\n')
out.close()
print(subprocess.run(['git', 'status', '--short'], cwd=C, capture_output=True, text=True).stdout)
