#!/usr/bin/env bash
# Verify Single Source of Truth synchronization between protocol/protocol.json,
# Rust (protocol_gen.rs, lib.rs), TypeScript (protocol.generated.ts,
# physics-exports.ts), and WGSL fenced protocol blocks.
#
# Exit codes:
#   0 = in sync
#   1 = protocol drift detected
set -uo pipefail

root="${1:-$(cd "$(dirname "$0")/.." && pwd)}"

[ -f "$root/protocol/protocol.json" ] && [ -f "$root/scripts/gen-protocol.mjs" ] || exit 0

exec node "$root/scripts/gen-protocol.mjs" --check
