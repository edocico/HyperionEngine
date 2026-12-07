#!/usr/bin/env bash
set -uo pipefail

M="/home/edoardo/.gemini/antigravity/brain/a5d2287e-7863-48bd-99fb-f001f3bb7181/scratch/step8b-mirror"
OUT="/home/edoardo/Code/HyperionEngine/docs/plans/assets/2026-12-05-step8b/wip/evidence/t5-mutants.txt"

cleanup() {
  git -C "$M" checkout -- . >/dev/null 2>&1 || true
}
trap cleanup EXIT

killed=0
total=5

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
    grep -E "(test .* FAILED|FAIL |AssertionError|expected |panicked at|Error:|error\[)" "$out_tmp" | head -n 10
    rm -f "$out_tmp"
    killed=$((killed + 1))
    git -C "$M" checkout -- .
    return 0
  fi
}

{
  echo "# Task 5 Mutation Testing Results ($(date -Iseconds))"
  echo "# Base commit in mirror: $(git -C "$M" rev-parse --short HEAD)"
  echo

  run_mutant "M1" \
    "SetGravity skips waking dynamic bodies on gravity change" \
    "crates/hyperion-core/src/engine.rs" \
    "                    for handle in dynamic_handles {
                        self.physics.island_manager.wake_up(
                            &mut self.physics.rigid_body_set,
                            handle,
                            true,
                        );
                    }" \
    "                    let _ = dynamic_handles;" \
    "cargo test -p hyperion-core --features physics-2d --test verify_physics" || true
  echo

  run_mutant "M2" \
    "SetGravity re-derives explicit controller ups too (ignores !entry.up_explicit)" \
    "crates/hyperion-core/src/engine.rs" \
    "                        if !entry.up_explicit {
                            entry.controller.up = new_up;
                        }" \
    "                        entry.controller.up = new_up;" \
    "cargo test -p hyperion-core --features physics-2d --test verify_physics" || true
  echo

  run_mutant "M3" \
    "CommandType::from_u8 returns None for 57 (simulates core missing SetGravity support)" \
    "crates/hyperion-core/src/ring_buffer.rs" \
    "            57 => Some(Self::SetGravity)," \
    "            // 57 omitted" \
    "cargo test -p hyperion-core --lib" || true
  echo

  run_mutant "M4" \
    "Engine::state_hash skips integration_parameters.length_unit" \
    "crates/hyperion-core/src/engine.rs" \
    "            h.f32(self.physics.gravity.x);
            h.f32(self.physics.gravity.y);
            h.f32(self.physics.integration_parameters.length_unit);" \
    "            h.f32(self.physics.gravity.x);
            h.f32(self.physics.gravity.y);" \
    "cargo test -p hyperion-core --all-features --test verify_physics" || true
  echo

  run_mutant "M5" \
    "TS ENGINE_LEVEL_COMMANDS omits CommandType.SetGravity" \
    "ts/src/backpressure.ts" \
    "  CommandType.SetLightingBackend,    // 56
  CommandType.SetGravity,            // 57" \
    "  CommandType.SetLightingBackend,    // 56" \
    "fnm exec --using=24 npx --prefix ts vitest run --root ts --no-cache src/backpressure.test.ts" || true
  echo

  echo "SUMMARY: $killed/$total killed"
  test "$killed" -eq "$total"
} | tee "$OUT"
git -C "$M" checkout -- .
