#!/usr/bin/env bash
set -euo pipefail

M=/home/edoardo/.gemini/antigravity/brain/8a677deb-98d4-4446-a90b-bed6cb7fbc08/scratch/step8b-mirror
E=/home/edoardo/Code/HyperionEngine/docs/plans/assets/2026-12-05-step8b/wip/evidence
OUT="$E/t11-mutants.txt"

cleanup() {
  git -C "$M" checkout -- .
}
trap cleanup EXIT

{
  killed=0
  total=6

  run_mutant() {
    local id="$1"
    local file="$2"
    local py_patch="$3"
    local test_file="$4"

    echo "=== $id ==="
    python3 - "$M/$file" "$py_patch" <<'PY'
import sys
path, code = sys.argv[1], sys.argv[2]
with open(path, 'r', encoding='utf-8') as f:
    src = f.read()
ns = {'src': src}
exec(code, ns)
if ns['out'] == src:
    raise SystemExit(f"Mutant patch did not change {path}")
with open(path, 'w', encoding='utf-8') as f:
    f.write(ns['out'])
PY
    if fnm exec --using=24 npx --prefix "$M/ts" vitest run --root "$M/ts" --no-cache "$test_file" >/dev/null 2>&1; then
      echo "SURVIVED $id"
    else
      echo "KILLED $id"
      killed=$((killed + 1))
    fi
    git -C "$M" checkout -- "$file"
  }

  run_mutant "M1 (physicsFlag treats invalid value as null)" \
    "ts/src/demo/physics-flag.ts" \
    "old = '  return { invalid: raw };'
new = '  return null;'
assert old in src
out = src.replace(old, new, 1)" \
    "src/demo/physics-flag.test.ts"

  run_mutant "M2 (main.ts retries createEngine without physics on rejection, violating P6)" \
    "ts/src/main.ts" \
    "old = '''  } catch (err) {
    const msg = formatOverlayError(err);
    overlay.textContent = msg;
    console.error('[Hyperion] Failed to initialize harness:', err);
    return;
  }'''
new = '''  } catch {
    engine = await createEngine({ canvas, preferredMode });
  }'''
assert old in src
out = src.replace(old, new, 1)" \
    "src/demo/physics-flag.test.ts"

  run_mutant "M3 (main.ts appends Physics tab on ?physics&bench, violating P7)" \
    "ts/src/main.ts" \
    "old = \"  const activeTabs: TabDef[] = physFlag === '2d' && !bench\"
new = \"  const activeTabs: TabDef[] = physFlag === '2d'\"
assert old in src
out = src.replace(old, new, 1)" \
    "src/demo/physics-flag.test.ts"

  run_mutant "M4 (sensorVerdict ignores teleportRemovedFlags)" \
    "ts/src/demo/physics.ts" \
    "old = '  if (input.teleportRemovedFlags.some((f) => f)) {'
new = '  if (false && input.teleportRemovedFlags.some((f) => f)) {'
assert old in src
out = src.replace(old, new, 1)" \
    "src/demo/physics.test.ts"

  run_mutant "M5 (releaseOrderVerdict skips exitIdx < relIdx ordering check)" \
    "ts/src/demo/physics.ts" \
    "old = '  if (exitIdx >= 0 && relIdx >= 0 && exitIdx >= relIdx) {'
new = '  if (false && exitIdx >= 0 && relIdx >= 0 && exitIdx >= relIdx) {'
assert old in src
out = src.replace(old, new, 1)" \
    "src/demo/physics.test.ts"

  run_mutant "M6 (gravityVerdict uses Math.abs on gravity sign)" \
    "ts/src/demo/physics.ts" \
    "old = '    if (ey !== 0 && Math.sign(a0.ay) !== Math.sign(ey) && Math.abs(Math.abs(a0.ay) - Math.abs(ey)) < 2) {'
new = '    if (false && ey !== 0 && Math.sign(a0.ay) !== Math.sign(ey)) {'
assert old in src
out = src.replace(old, new, 1)
old2 = '    } else if (Math.abs(a0.ax - ex) > tol || Math.abs(a0.ay - ey) > tol) {'
new2 = '    } else if (Math.abs(a0.ax - ex) > tol || Math.abs(Math.abs(a0.ay) - Math.abs(ey)) > tol) {'
assert old2 in out
out = out.replace(old2, new2, 1)" \
    "src/demo/physics.test.ts"

  echo "SUMMARY: $killed/$total killed"
  test "$killed" -eq "$total"
} | tee "$OUT"