import os, re, subprocess, sys, pathlib
P = '/private/tmp/claude-501/s/071674104610/scratchpad/step8b/plan-8b'
C = P + '/tmp-task3'
PH = 'crates/hyperion-core/src/physics.rs'
PC = 'crates/hyperion-core/src/physics_commands.rs'
RP = 'vendor/rapier2d/src/pipeline/physics_pipeline.rs'
CT = 'Cargo.toml'
phys = 'cargo test -p hyperion-core --features physics-2d --test verify_physics'
allf = 'cargo test -p hyperion-core --all-features --test verify_physics'
HELPER_OLD = '''    if is_sensor {
        ActiveCollisionTypes::default()
            | ActiveCollisionTypes::KINEMATIC_FIXED
            | ActiveCollisionTypes::KINEMATIC_KINEMATIC
    } else {
        ActiveCollisionTypes::default()
    }'''
BUILD = ('        .active_collision_types(collision_types_for(pending.is_sensor))\n', '')
RESTORE = ('                .active_collision_types(collision_types_for(is_sensor != 0))\n', '')
LIVE = ('                collider.set_active_collision_types(collision_types_for(is_sensor));\n', '')
PATCH = ('[profile.release]', '[patch.crates-io]\nrapier2d = { path = "vendor/rapier2d" }\n\n[profile.release]')
M = [
  ('S1 the helper gives sensors the default (the fix undone)', [(PH, [(HELPER_OLD, '    let _ = is_sensor;\n    ActiveCollisionTypes::default()')])], allf),
  ('S2 types only at the build site', [(PH, [RESTORE]), (PC, [LIVE])], allf),
  ('S3 not at the live SetColliderSensor', [(PC, [LIVE])], allf),
  ('S4 not in the restore chain', [(PH, [RESTORE])], allf),
  ('S5 types on every collider', [(PH, [(HELPER_OLD, '    let _ = is_sensor;\n    ActiveCollisionTypes::default()\n        | ActiveCollisionTypes::KINEMATIC_FIXED\n        | ActiveCollisionTypes::KINEMATIC_KINEMATIC')])], allf),
  ('S6 the live arm always gives the sensor types', [(PC, [('collider.set_active_collision_types(collision_types_for(is_sensor));', 'collider.set_active_collision_types(collision_types_for(true));')])], allf),
  ('S7 KINEMATIC_FIXED only', [(PH, [(HELPER_OLD, HELPER_OLD.replace('\n            | ActiveCollisionTypes::KINEMATIC_KINEMATIC', ''))])], allf),
  ('S8 KINEMATIC_KINEMATIC only', [(PH, [(HELPER_OLD, HELPER_OLD.replace('\n            | ActiveCollisionTypes::KINEMATIC_FIXED', ''))])], allf),
  ('F1 threshold below 0 (-1, the same as >= at 0)', [(PH, [('        .active_collision_types(collision_types_for(pending.is_sensor))\n', '        .active_collision_types(collision_types_for(pending.is_sensor))\n        .contact_force_event_threshold(-1.0)\n')])], allf),
  ('F2 Rapier compares with >=', [(RP, [('if total_magnitude > threshold {', 'if total_magnitude >= threshold {')]), (CT, [PATCH])], allf),
  ('F3 threshold above the force (1e9)', [(PH, [('        .active_collision_types(collision_types_for(pending.is_sensor))\n', '        .active_collision_types(collision_types_for(pending.is_sensor))\n        .contact_force_event_threshold(1.0e9)\n')])], allf),
  ('F4 contact-force events cleared at every tick', [(PH, [('            self.physics_pipeline.step(\n                self.gravity,', '            self.frame_contact_force_events.clear();\n            self.physics_pipeline.step(\n                self.gravity,')])], allf),
  ('F5 one contact-force event per pair per frame', [(PH, [('                self.frame_contact_force_events.push(HyperionContactForceEvent {', '                if self.frame_contact_force_events.iter().any(|f| f.entity_a == entity_a && f.entity_b == entity_b) { return; }\n                self.frame_contact_force_events.push(HyperionContactForceEvent {')])], allf),
  ('F6 every dynamic body woken at every tick', [(PH, [('    let mut cmd = hecs::CommandBuffer::new();\n\n    // Pass 1:', '    for (_, b) in physics.rigid_body_set.iter_mut() { if b.is_dynamic() { b.wake_up(true); } }\n    let mut cmd = hecs::CommandBuffer::new();\n\n    // Pass 1:')])], allf),
  ('F7 frame contact-force events never cleared', [('crates/hyperion-core/src/engine.rs', [('            self.physics.frame_contact_force_events.clear();\n', '')])], allf),
]
only = sys.argv[1:]
env = dict(os.environ, CARGO_TARGET_DIR=P + '/target')
out = open(P + '/t3-mutants-detail.txt', 'a')
for name, files, cmd in M:
    if only and not any(name.startswith(o) for o in only):
        continue
    originals = {}
    for f, reps in files:
        path = pathlib.Path(C) / f
        s = path.read_text()
        originals[f] = s
        for old, new in reps:
            assert s.count(old) == 1, (name, f, old, s.count(old))
            s = s.replace(old, new)
        path.write_text(s)
    r = subprocess.run(cmd, shell=True, cwd=C, env=env, capture_output=True, text=True)
    text = r.stdout + r.stderr
    for f, s in originals.items():
        (pathlib.Path(C) / f).write_text(s)
    summary = [l for l in text.splitlines() if re.search(r'test result:|^failures:|^    p\d|panicked at|left:|right:|assertion|^error', l)]
    out.write('=' * 20 + ' ' + name + ' (exit %d)\n' % r.returncode + '\n'.join(summary) + '\n')
    failed = [l.strip() for l in text.splitlines() if re.match(r'^    p\d+\w*$', l)]
    print(name, '| exit', r.returncode, '|', ' / '.join(l.strip() for l in summary if 'test result' in l), '| failed:', ' '.join(sorted(set(failed))))
out.close()
