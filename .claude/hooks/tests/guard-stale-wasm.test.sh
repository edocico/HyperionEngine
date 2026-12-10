#!/bin/sh
# Hermetic tests for ../guard-stale-wasm.sh under sh, dash (when installed) and bash.
set -u

here=$(cd "$(dirname "$0")" && pwd) || exit 1
hook="$here/../guard-stale-wasm.sh"
[ -f "$hook" ] || { echo "FAIL: $hook not found"; exit 1; }

command -v jq >/dev/null 2>&1 || { echo "SKIP: jq not found"; exit 0; }

tmp=${TMPDIR:-/tmp}
base=$(mktemp -d "${tmp%/}/guard-stale-wasm-test.XXXXXX") || exit 1
cleanup() {
  rm -rf "$base"
}
trap cleanup EXIT

repo="$base/repo"
mkdir -p "$repo/crates/hyperion-core/src" "$repo/ts/wasm" "$repo/ts/wasm-physics"
printf '[package]\nname = "hyperion-core"\n' > "$repo/crates/hyperion-core/Cargo.toml"
printf 'pub fn ping() {}\n' > "$repo/crates/hyperion-core/src/lib.rs"

shells=""
for s in sh dash bash; do
  if command -v "$s" >/dev/null 2>&1; then
    shells="$shells $s"
  fi
done

failures=0
cases=0

assert_case() {
  shell_bin="$1"
  label="$2"
  url="$3"
  expect_pattern="$4" # "EMPTY" or substring

  cases=$((cases + 1))
  out=$(printf '{"cwd":"%s","tool_input":{"url":"%s"}}' "$repo" "$url" | CLAUDE_PROJECT_DIR="$repo" "$shell_bin" "$hook")
  rc=$?
  if [ "$rc" -ne 0 ]; then
    echo "FAIL [$shell_bin] $label: exit $rc"
    failures=$((failures + 1))
    return
  fi
  if [ "$expect_pattern" = "EMPTY" ]; then
    if [ -n "$out" ]; then
      echo "FAIL [$shell_bin] $label: expected empty output, got: $out"
      failures=$((failures + 1))
    fi
  else
    note=$(printf '%s' "$out" | jq -r '.hookSpecificOutput.additionalContext // empty' 2>/dev/null || true)
    case "$note" in
      *"$expect_pattern"*) ;;
      *)
        echo "FAIL [$shell_bin] $label: expected '$expect_pattern', got: $out"
        failures=$((failures + 1))
        ;;
    esac
  fi
}

t_old=202501010000.00
t_mid=202501010001.00
t_new=202501010002.00

for s in $shells; do
  # Reset sources old
  TZ=UTC0 touch -t "$t_old" "$repo/crates/hyperion-core/Cargo.toml" "$repo/crates/hyperion-core/src/lib.rs"
  rm -f "$repo/ts/wasm/hyperion_core_bg.wasm" "$repo/ts/wasm-physics/hyperion_core_bg.wasm"

  # 1. Missing core on default URL -> warns about ts/wasm
  assert_case "$s" "missing-core-default" "http://localhost:5173/?mode=B" "ts/wasm/hyperion_core_bg.wasm does not exist"

  # 2. Fresh core + missing physics on default URL -> silent
  : > "$repo/ts/wasm/hyperion_core_bg.wasm"
  TZ=UTC0 touch -t "$t_mid" "$repo/ts/wasm/hyperion_core_bg.wasm"
  assert_case "$s" "fresh-core-no-physics-default" "http://localhost:5173/?mode=B" "EMPTY"

  # 3. Fresh core + missing physics on ?physics URL -> warns about ts/wasm-physics
  assert_case "$s" "fresh-core-missing-physics-url" "http://localhost:5173/?physics&mode=B" "ts/wasm-physics/hyperion_core_bg.wasm does not exist"

  # 4. Both fresh on ?physics URL -> silent
  : > "$repo/ts/wasm-physics/hyperion_core_bg.wasm"
  TZ=UTC0 touch -t "$t_mid" "$repo/ts/wasm-physics/hyperion_core_bg.wasm"
  assert_case "$s" "both-fresh-physics-url" "http://localhost:5173/?physics&mode=B" "EMPTY"

  # 5. Physics stale (only physics older than rust source) -> warns about ts/wasm-physics
  TZ=UTC0 touch -t "$t_new" "$repo/crates/hyperion-core/src/lib.rs"
  TZ=UTC0 touch -t "$t_new" "$repo/ts/wasm/hyperion_core_bg.wasm"
  assert_case "$s" "stale-physics" "http://localhost:5173/?mode=B" "The physics harness WASM (ts/wasm-physics) is older than the Rust source"

  # 6. Core stale -> warns about ts/wasm (and never claims physics is only verified by Rust tests)
  TZ=UTC0 touch -t "$t_mid" "$repo/ts/wasm/hyperion_core_bg.wasm"
  TZ=UTC0 touch -t "$t_new" "$repo/ts/wasm-physics/hyperion_core_bg.wasm"
  assert_case "$s" "stale-core" "http://localhost:5173/?mode=B" "The harness WASM (ts/wasm) is older than the Rust source"
  raw=$(printf '{"cwd":"%s","tool_input":{"url":"http://localhost:5173/?mode=B"}}' "$repo" | CLAUDE_PROJECT_DIR="$repo" "$s" "$hook")
  case "$raw" in
    *"Physics is not in that build at all"*)
      echo "FAIL [$s] stale-core: obsolete disclaimer still present"
      failures=$((failures + 1))
      ;;
  esac
done

echo "guard-stale-wasm.test.sh: shells=[$shells] cases=$cases failures=$failures"
test "$failures" -eq 0
