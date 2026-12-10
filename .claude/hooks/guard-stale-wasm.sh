#!/bin/sh
# PreToolUse(chrome-devtools navigate_page) — say so when the WASM the harness
# loads (ts/wasm, and ts/wasm-physics on ?physics or when already built) is
# missing or older than the Rust source.
#
# Advisory, never blocking: it adds context to the navigation and exits 0.
# Staleness is by modification time, as cargo itself decides.
set -u

input=$(cat)
root="${CLAUDE_PROJECT_DIR:-}"
if [ -z "$root" ]; then
  root=$(printf '%s' "$input" | jq -r '.cwd // empty' 2>/dev/null || true)
fi
[ -n "$root" ] && [ -d "$root/crates/hyperion-core" ] || exit 0

url=$(printf '%s' "$input" | jq -r '.tool_input.url // empty' 2>/dev/null || true)
url_has_physics=0
case "$url" in
  *physics*) url_has_physics=1 ;;
esac

notes=""
append_note() {
  if [ -z "$notes" ]; then
    notes="$1"
  else
    notes="$notes $1"
  fi
}

core_wasm="$root/ts/wasm/hyperion_core_bg.wasm"
if [ ! -f "$core_wasm" ]; then
  append_note "ts/wasm/hyperion_core_bg.wasm does not exist: run \`npm --prefix ts run build:wasm\` before loading the harness."
else
  core_newer=$(find "$root/crates/hyperion-core/src" "$root/crates/hyperion-core/Cargo.toml" \
    -newer "$core_wasm" \( -name '*.rs' -o -name 'Cargo.toml' \) 2>/dev/null | head -3 | sed "s|$root/||" | tr '\n' ' ')
  if [ -n "$core_newer" ]; then
    append_note "The harness WASM (ts/wasm) is older than the Rust source (${core_newer}). Run \`npm --prefix ts run build:wasm\` first, or this GPU check exercises the old engine."
  fi
fi

physics_wasm="$root/ts/wasm-physics/hyperion_core_bg.wasm"
if [ ! -f "$physics_wasm" ]; then
  if [ "$url_has_physics" = "1" ]; then
    append_note "ts/wasm-physics/hyperion_core_bg.wasm does not exist for URL '$url': run \`npm --prefix ts run build:wasm:physics\` before loading a physics harness page."
  fi
else
  phys_newer=$(find "$root/crates/hyperion-core/src" "$root/crates/hyperion-core/Cargo.toml" \
    -newer "$physics_wasm" \( -name '*.rs' -o -name 'Cargo.toml' \) 2>/dev/null | head -3 | sed "s|$root/||" | tr '\n' ' ')
  if [ -n "$phys_newer" ]; then
    append_note "The physics harness WASM (ts/wasm-physics) is older than the Rust source (${phys_newer}). Run \`npm --prefix ts run build:wasm:physics\` first."
  fi
fi

[ -n "$notes" ] || exit 0

jq -n --arg note "$notes" \
  '{hookSpecificOutput: {hookEventName: "PreToolUse", additionalContext: $note}}'
exit 0
