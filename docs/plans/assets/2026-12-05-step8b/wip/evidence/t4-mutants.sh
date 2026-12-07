#!/usr/bin/env bash
set -uo pipefail

M="/home/edoardo/.gemini/antigravity/brain/a5d2287e-7863-48bd-99fb-f001f3bb7181/scratch/step8b-mirror"
OUT="/home/edoardo/Code/HyperionEngine/docs/plans/assets/2026-12-05-step8b/wip/evidence/t4-mutants.txt"

cleanup() {
  git -C "$M" checkout -- . >/dev/null 2>&1 || true
}
trap cleanup EXIT

killed=0
total=7

run_mutant() {
  local id="$1"
  local desc="$2"
  local file="$3"
  local old="$4"
  local new="$5"
  local cmd="$6"

  git -C "$M" checkout -- .
  python3 - "$M/$file" "$old" "$new" <<'PY'
import sys
path, old, new = sys.argv[1], sys.argv[2], sys.argv[3]
text = open(path, 'r', encoding='utf-8').read()
count = text.count(old)
if count != 1:
    sys.stderr.write(f"ERROR: expected 1 occurrence of {old!r} in {path}, found {count}\n")
    sys.exit(2)
open(path, 'w', encoding='utf-8').write(text.replace(old, new, 1))
PY

  echo "=== $id: $desc ==="
  local out_tmp
  out_tmp=$(mktemp)
  if bash -c "cd '$M' && $cmd" >"$out_tmp" 2>&1; then
    echo "RESULT: SURVIVED (exit 0)"
    tail -n 15 "$out_tmp"
    rm -f "$out_tmp"
    git -C "$M" checkout -- .
    return 1
  else
    echo "RESULT: KILLED (non-zero exit)"
    grep -E "(test .* FAILED|FAIL |AssertionError|expected |panicked at|Error:)" "$out_tmp" | head -n 10
    rm -f "$out_tmp"
    killed=$((killed + 1))
    git -C "$M" checkout -- .
    return 0
  fi
}

{
  echo "# Task 4 Mutation Testing Results ($(date -Iseconds))"
  echo "# Base commit in mirror: $(git -C "$M" rev-parse --short HEAD)"
  echo

  run_mutant "M1" \
    "PhysicsConfig::default() gravity y flipped to +9.81" \
    "crates/hyperion-core/src/physics.rs" \
    "Self { units_per_meter: 1.0, gravity: Vector::new(0.0, -9.81) }" \
    "Self { units_per_meter: 1.0, gravity: Vector::new(0.0, 9.81) }" \
    "cargo test -p hyperion-core --features physics-2d" || true
  echo

  run_mutant "M2" \
    "PhysicsConfig::is_valid() accepts units_per_meter == 0.0 (>= 0.0)" \
    "crates/hyperion-core/src/physics.rs" \
    "self.gravity.is_finite() && self.units_per_meter.is_finite() && self.units_per_meter > 0.0" \
    "self.gravity.is_finite() && self.units_per_meter.is_finite() && self.units_per_meter >= 0.0" \
    "cargo test -p hyperion-core --features physics-2d" || true
  echo

  run_mutant "M3" \
    "Engine::reset() reconstructs physics with new() instead of with_config(self.physics_base)" \
    "crates/hyperion-core/src/engine.rs" \
    "self.physics = crate::physics::HyperionPhysicsWorld::with_config(self.physics_base);" \
    "self.physics = crate::physics::HyperionPhysicsWorld::new();" \
    "cargo test -p hyperion-core --all-features --test verify_physics" || true
  echo

  run_mutant "M4" \
    "restore_physics() skips !config.is_valid() check" \
    "crates/hyperion-core/src/physics.rs" \
    "        if !config.is_valid() {
            return false;
        }" \
    "        if false {
            return false;
        }" \
    "cargo test -p hyperion-core --all-features --test verify_physics" || true
  echo

  run_mutant "M5" \
    "Engine::snapshot_restore() uses new() instead of with_config(self.physics_base)" \
    "crates/hyperion-core/src/engine.rs" \
    "let mut new_physics = crate::physics::HyperionPhysicsWorld::with_config(self.physics_base);" \
    "let mut new_physics = crate::physics::HyperionPhysicsWorld::new();" \
    "cargo test -p hyperion-core --all-features --test verify_physics" || true
  echo

  run_mutant "M6" \
    "TS resolvePhysicsConfig() defaults gravity y to +9.81 * unitsPerMeter" \
    "ts/src/types.ts" \
    "const gravity = options.gravity ?? { x: 0, y: -9.81 * unitsPerMeter };" \
    "const gravity = options.gravity ?? { x: 0, y: 9.81 * unitsPerMeter };" \
    "fnm exec --using=24 npx --prefix ts vitest run --root ts --no-cache src/types.test.ts" || true
  echo

  run_mutant "M7" \
    "TS resolvePhysicsConfig() accepts unitsPerMeter == 0 (< 0 instead of <= 0)" \
    "ts/src/types.ts" \
    "if (!Number.isFinite(unitsPerMeter) || unitsPerMeter <= 0)" \
    "if (!Number.isFinite(unitsPerMeter) || unitsPerMeter < 0)" \
    "fnm exec --using=24 npx --prefix ts vitest run --root ts --no-cache src/types.test.ts" || true
  echo

  echo "SUMMARY: $killed/$total killed"
  test "$killed" -eq "$total"
} | tee "$OUT"
git -C "$M" checkout -- .
