import os, re, subprocess, sys, pathlib
P = '/private/tmp/claude-501/s/071674104610/scratchpad/step8b/plan-8b'
C = P + '/tmp-task2'
RS = 'crates/hyperion-core/src/physics.rs'
TS = 'ts/src/physics-api.ts'
rust_cmd = 'cargo test -p hyperion-core --features physics-2d --test verify_physics'
ts_cmd = 'npx --prefix ts vitest run --root ts --no-cache src/physics-api.test.ts'
M = [
  ('R1 removed from event.started()', RS, [('removed: if event.removed() { 1 } else { 0 },', 'removed: if event.started() { 1 } else { 0 },')], rust_cmd),
  ('R2 removed always 0', RS, [('removed: if event.removed() { 1 } else { 0 },', 'removed: 0,')], rust_cmd),
  ('R3 _pad before removed', RS, [('        pub removed: u8,         // 1B, byte 10 (1 = a collider of the pair left the simulation)\n        pub _pad: u8,            // 1B alignment\n', '        pub _pad: u8,            // 1B alignment\n        pub removed: u8,         // 1B, byte 10 (1 = a collider of the pair left the simulation)\n')], rust_cmd),
  ('R4 removed from event.sensor()', RS, [('removed: if event.removed() { 1 } else { 0 },', 'removed: if event.sensor() { 1 } else { 0 },')], rust_cmd),
  ('R5 removed always 1', RS, [('removed: if event.removed() { 1 } else { 0 },', 'removed: 1,')], rust_cmd),
  ('T1 decode byte 11', TS, [('removed: dv.getUint8(off + 10) !== 0,', 'removed: dv.getUint8(off + 11) !== 0,')], ts_cmd),
  ('T2 removed always false', TS, [('removed: dv.getUint8(off + 10) !== 0,', 'removed: false,')], ts_cmd),
  ('T3 === 1 instead of !== 0', TS, [('removed: dv.getUint8(off + 10) !== 0,', 'removed: dv.getUint8(off + 10) === 1,')], ts_cmd),
  ('T4 collision callbacks without removed', TS, [('cb(e.entityA, e.entityB, e.isSensor, e.removed);', 'cb(e.entityA, e.entityB, e.isSensor);')], ts_cmd),
  ('T5 collision callbacks get isSensor as removed', TS, [('cb(e.entityA, e.entityB, e.isSensor, e.removed);', 'cb(e.entityA, e.entityB, e.isSensor, e.isSensor);')], ts_cmd),
  ('T6 sensor callbacks without removed', TS, [('cb(e.entityB, e.removed);', 'cb(e.entityB);'), ('cb(e.entityA, e.removed);', 'cb(e.entityA);')], ts_cmd),
  ('T7 sensor callbacks get !started as removed', TS, [('cb(e.entityB, e.removed);', 'cb(e.entityB, !e.started);'), ('cb(e.entityA, e.removed);', 'cb(e.entityA, !e.started);')], ts_cmd),
]
only = sys.argv[1:] 
env = dict(os.environ, CARGO_TARGET_DIR=P + '/target')
out = open(P + '/t2-mutants-detail.txt', 'a')
for name, f, reps, cmd in M:
    if only and not any(name.startswith(o) for o in only):
        continue
    path = pathlib.Path(C) / f
    s = path.read_text()
    for old, new in reps:
        assert s.count(old) == 1, (name, old, s.count(old))
        s = s.replace(old, new)
    path.write_text(s)
    r = subprocess.run(cmd, shell=True, cwd=C, env=env, capture_output=True, text=True)
    text = r.stdout + r.stderr
    subprocess.run(['git', 'checkout', '--', f], cwd=C, check=True)
    summary = [l for l in text.splitlines() if re.search(r'test result:|Tests +\d|^failures:|^    p\d|panicked at|left:|right:|^ FAIL |AssertionError|^error', l)]
    out.write('=' * 20 + ' ' + name + ' (exit %d)\n' % r.returncode + '\n'.join(summary) + '\n')
    print(name, 'exit', r.returncode, '|', ' / '.join(l.strip() for l in summary if 'test result' in l or 'Tests ' in l))
out.close()
