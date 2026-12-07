#!/usr/bin/env bash
set -uo pipefail

M="/home/edoardo/.gemini/antigravity/brain/a5d2287e-7863-48bd-99fb-f001f3bb7181/scratch/step8b-mirror"
OUT="/home/edoardo/Code/HyperionEngine/docs/plans/assets/2026-12-05-step8b/wip/evidence/t6-mutants.txt"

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
  echo "# Task 6 Mutation Testing Results ($(date -Iseconds))"
  echo "# Base commit in mirror: $(git -C "$M" rev-parse --short HEAD)"
  echo

  run_mutant "M1" \
    "refill_character_states sorts descending instead of ascending (unsorted/wrong order)" \
    "crates/hyperion-core/src/physics.rs" \
    "            ids.sort_unstable();" \
    "            ids.sort_unstable_by(|a, b| b.cmp(a));" \
    "cargo test -p hyperion-core --features physics-2d --test verify_physics" || true
  echo

  run_mutant "M2" \
    "build_query_filter swaps membership and filter halves in QUERY_USE_GROUPS" \
    "crates/hyperion-core/src/physics.rs" \
    "                Group::from_bits_truncate(groups & 0xFFFF),
                Group::from_bits_truncate(groups >> 16)," \
    "                Group::from_bits_truncate(groups >> 16),
                Group::from_bits_truncate(groups & 0xFFFF)," \
    "cargo test -p hyperion-core --features physics-2d --test verify_physics" || true
  echo

  run_mutant "M3" \
    "build_query_filter ignores QUERY_USE_EXCLUDE" \
    "crates/hyperion-core/src/physics.rs" \
    "        if flags & QUERY_USE_EXCLUDE != 0
            && let Some(body_handle) = exclude_body" \
    "        if false
            && let Some(body_handle) = exclude_body" \
    "cargo test -p hyperion-core --features physics-2d --test verify_physics" || true
  echo

  run_mutant "M4" \
    "build_query_filter ignores QUERY_EXCLUDE_SENSORS" \
    "crates/hyperion-core/src/physics.rs" \
    "        if flags & QUERY_EXCLUDE_SENSORS != 0 {" \
    "        if false {" \
    "cargo test -p hyperion-core --features physics-2d --test verify_physics" || true
  echo

  run_mutant "M5" \
    "Engine::update omits refill_character_states()" \
    "crates/hyperion-core/src/engine.rs" \
    "        #[cfg(feature = \"physics-2d\")]
        {
            self.physics.refill_character_states();
        }" \
    "        #[cfg(feature = \"physics-2d\")]
        {
            // omitted refill_character_states()
        }" \
    "cargo test -p hyperion-core --features physics-2d --test verify_physics" || true
  echo

  echo "SUMMARY: $killed/$total killed"
  test "$killed" -eq "$total"
} | tee "$OUT"
git -C "$M" checkout -- .
