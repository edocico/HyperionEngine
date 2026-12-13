#!/usr/bin/env bash
# PreToolUse(Bash) — refuse `git commit` while the Rust and TypeScript
# ring-buffer command tables disagree.
#
# WHY THIS EXISTS
# The command protocol is defined twice: once in crates/hyperion-core/src/ring_buffer.rs
# (compiled into the WASM binary) and once in ts/src/ring-buffer.ts (compiled into the
# producer). Nothing in either toolchain checks that they agree. When they drift, the
# failure is silent and data-dependent: the consumer hits an opcode it does not know,
# discards the remainder of the batch, and bumps engine_dropped_command_bytes(). Entities
# stop responding for reasons that look like a renderer bug.
#
# Bypass for a single commit:  touch .claude/.skip-drift-guard
#
# Contract: exit 2 blocks the Bash call and feeds stderr back to Claude.
set -uo pipefail

input=$(cat)
cmd=$(printf '%s' "$input" | jq -r '.tool_input.command // empty' 2>/dev/null)
[ -n "$cmd" ] || exit 0

# Only guard commits. `git commit --amend`, `git commit -m ...` all match.
case "$cmd" in
  *"git commit"*) ;;
  *) exit 0 ;;
esac

root="${CLAUDE_PROJECT_DIR:-}"
if [ -z "$root" ]; then
  root=$(printf '%s' "$input" | jq -r '.cwd // empty' 2>/dev/null)
fi
[ -n "$root" ] && [ -d "$root" ] || exit 0

# Explicit escape hatch for mid-refactor commits.
if [ -f "$root/.claude/.skip-drift-guard" ]; then
  rm -f "$root/.claude/.skip-drift-guard"
  echo "protocol-drift-guard: bypassed via .claude/.skip-drift-guard (flag consumed)"
  exit 0
fi

drift_script="$root/scripts/check-protocol-drift.sh"
if [ -x "$drift_script" ] || [ -f "$drift_script" ]; then
  if problems=$(bash "$drift_script" "$root" 2>&1 >/dev/null); then
    exit 0
  fi
else
  exit 0
fi

cat >&2 <<EOF
BLOCKED: ring-buffer protocol drift between Rust and TypeScript.
$problems

Commands the consumer does not recognise are discarded along with the REST of the
batch, and counted by engine_dropped_command_bytes(). This fails silently at runtime.

Fix both sides (see the /new-command checklist), or bypass this once with:
  touch .claude/.skip-drift-guard
EOF
exit 2
