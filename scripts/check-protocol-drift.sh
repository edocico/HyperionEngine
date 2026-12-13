#!/usr/bin/env bash
# Verify synchronization of CommandType enum variants and MAX_COMMAND_TYPE
# between Rust (crates/hyperion-core/src/ring_buffer.rs) and TypeScript
# (ts/src/ring-buffer.ts, ts/src/backpressure.ts).
#
# Exit codes:
#   0 = in sync (or layout missing)
#   1 = protocol drift detected
set -uo pipefail

root="${1:-$(cd "$(dirname "$0")/.." && pwd)}"

rust_file="$root/crates/hyperion-core/src/ring_buffer.rs"
ts_enum_file="$root/ts/src/ring-buffer.ts"
ts_max_file="$root/ts/src/backpressure.ts"

[ -f "$rust_file" ] && [ -f "$ts_enum_file" ] && [ -f "$ts_max_file" ] || exit 0

extract_pairs() {
  sed -n '/enum CommandType {/,/^}/p' "$1" \
    | grep -oE '^[[:space:]]*[A-Za-z][A-Za-z0-9_]* = [0-9]+,' \
    | sed -E 's/^[[:space:]]*//; s/ = /=/; s/,$//' \
    | sort
}

rust_pairs=$(extract_pairs "$rust_file")
ts_pairs=$(extract_pairs "$ts_enum_file")

if [ -z "$rust_pairs" ] || [ -z "$ts_pairs" ]; then
  echo "protocol-drift: unable to parse CommandType pairs" >&2
  exit 1
fi

rust_max=$(grep -oE 'MAX_COMMAND_TYPE: u8 = [0-9]+' "$rust_file" | grep -oE '[0-9]+$' | head -1)
ts_max=$(grep -oE 'MAX_COMMAND_TYPE = [0-9]+' "$ts_max_file" | grep -oE '[0-9]+$' | head -1)
rust_top=$(printf '%s\n' "$rust_pairs" | sed -E 's/.*=//' | sort -n | tail -1)

problems=""

only_rust=$(comm -23 <(printf '%s\n' "$rust_pairs") <(printf '%s\n' "$ts_pairs"))
only_ts=$(comm -13 <(printf '%s\n' "$rust_pairs") <(printf '%s\n' "$ts_pairs"))

if [ -n "$only_rust" ]; then
  problems="${problems}
  In ring_buffer.rs but NOT in ts/src/ring-buffer.ts:
$(printf '%s\n' "$only_rust" | sed 's/^/    /')"
fi

if [ -n "$only_ts" ]; then
  problems="${problems}
  In ts/src/ring-buffer.ts but NOT in ring_buffer.rs:
$(printf '%s\n' "$only_ts" | sed 's/^/    /')"
fi

if [ -n "$rust_max" ] && [ -n "$ts_max" ] && [ "$rust_max" != "$ts_max" ]; then
  problems="${problems}
  MAX_COMMAND_TYPE disagrees:
    ring_buffer.rs   = $rust_max
    backpressure.ts  = $ts_max"
fi

if [ -n "$rust_max" ] && [ -n "$rust_top" ] && [ "$rust_max" -ne $((rust_top + 1)) ]; then
  problems="${problems}
  MAX_COMMAND_TYPE is not one past the last discriminant:
    highest variant  = $rust_top
    MAX_COMMAND_TYPE = $rust_max  (expected $((rust_top + 1)))"
fi

if [ -z "$problems" ]; then
  echo "OK: Rust <-> TS CommandType sync verified (MAX_COMMAND_TYPE=$rust_max, top=$rust_top)"
  exit 0
fi

printf 'protocol-drift detected:%s\n' "$problems" >&2
exit 1
