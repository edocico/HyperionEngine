#!/usr/bin/env bash
set -euo pipefail

M=/home/edoardo/.gemini/antigravity/brain/8a677deb-98d4-4446-a90b-bed6cb7fbc08/scratch/step8b-mirror
E=/home/edoardo/Code/HyperionEngine/docs/plans/assets/2026-12-05-step8b/wip/evidence
OUT="$E/t12-mutants.txt"

ORIG_RS_MTIME=$(stat -c '%Y' "$M/crates/hyperion-core/src/lib.rs")

cleanup() {
  git -C "$M" checkout -- .
  touch -d "@$ORIG_RS_MTIME" "$M/crates/hyperion-core/src/lib.rs"
}
trap cleanup EXIT

{
  killed=0
  total=4

  echo "=== M1 (worker runtime drops physics frame on empty world -> fails B and A only, C still passes) ==="
  python3 - "$M/ts/src/engine-worker-runtime.ts" <<'PY'
import sys
p = sys.argv[1]
with open(p, 'r', encoding='utf-8') as f:
    src = f.read()
old = '          if (features.physics2d) {'
new = '          if (features.physics2d && renderState.entityCount > 0) {'
assert old in src
with open(p, 'w', encoding='utf-8') as f:
    f.write(src.replace(old, new, 1))
PY
  c_ok=0
  b_fail=0
  a_fail=0
  HYPERION_REQUIRE_REAL_WASM=1 fnm exec --using=24 npx --prefix "$M/ts" vitest run --root "$M/ts" --no-cache src/real-wasm.test.ts -t "Mode C" >/dev/null 2>&1 && c_ok=1 || true
  HYPERION_REQUIRE_REAL_WASM=1 fnm exec --using=24 npx --prefix "$M/ts" vitest run --root "$M/ts" --no-cache src/real-wasm.test.ts -t "Mode B" >/dev/null 2>&1 || b_fail=1
  HYPERION_REQUIRE_REAL_WASM=1 fnm exec --using=24 npx --prefix "$M/ts" vitest run --root "$M/ts" --no-cache src/real-wasm.test.ts -t "Mode A" >/dev/null 2>&1 || a_fail=1
  git -C "$M" checkout -- ts/src/engine-worker-runtime.ts
  if [ "$c_ok" -eq 1 ] && [ "$b_fail" -eq 1 ] && [ "$a_fail" -eq 1 ]; then
    echo "KILLED M1 (C passed, B failed, A failed)"
    killed=$((killed + 1))
  else
    echo "SURVIVED M1 (c_ok=$c_ok b_fail=$b_fail a_fail=$a_fail)"
  fi

  echo "=== M2 (stale .rs source skips without env and fails under HYPERION_REQUIRE_REAL_WASM=1) ==="
  touch -d "+10 minutes" "$M/crates/hyperion-core/src/lib.rs"
  skip_out=$(fnm exec --using=24 npx --prefix "$M/ts" vitest run --root "$M/ts" --no-cache --reporter=verbose src/real-wasm.test.ts 2>&1 || true)
  req_fail=0
  HYPERION_REQUIRE_REAL_WASM=1 fnm exec --using=24 npx --prefix "$M/ts" vitest run --root "$M/ts" --no-cache src/real-wasm.test.ts >/dev/null 2>&1 || req_fail=1
  touch -d "@$ORIG_RS_MTIME" "$M/crates/hyperion-core/src/lib.rs"
  if printf '%s' "$skip_out" | grep -q "real-WASM L2 suite skipped:" && printf '%s' "$skip_out" | grep -q "8 skipped" && [ "$req_fail" -eq 1 ]; then
    echo "KILLED M2 (8 skipped with reason without env, failed with HYPERION_REQUIRE_REAL_WASM=1)"
    killed=$((killed + 1))
  else
    echo "SURVIVED M2 (req_fail=$req_fail)"
  fi

  echo "=== M3 (flipped default gravity sign +9.81 in types.ts fails default fall test) ==="
  python3 - "$M/ts/src/types.ts" <<'PY'
import sys
p = sys.argv[1]
with open(p, 'r', encoding='utf-8') as f:
    src = f.read()
old = '  const gravity = options.gravity ?? { x: 0, y: -9.81 * unitsPerMeter };'
new = '  const gravity = options.gravity ?? { x: 0, y: 9.81 * unitsPerMeter };'
assert old in src
with open(p, 'w', encoding='utf-8') as f:
    f.write(src.replace(old, new, 1))
PY
  m3_fail=0
  HYPERION_REQUIRE_REAL_WASM=1 fnm exec --using=24 npx --prefix "$M/ts" vitest run --root "$M/ts" --no-cache src/real-wasm.test.ts -t "applies default y-up world" >/dev/null 2>&1 || m3_fail=1
  git -C "$M" checkout -- ts/src/types.ts
  if [ "$m3_fail" -eq 1 ]; then
    echo "KILLED M3"
    killed=$((killed + 1))
  else
    echo "SURVIVED M3"
  fi

  echo "=== M4 (unauthorized glue import in physics-flag.ts caught by wasm-loader.test.ts) ==="
  python3 - "$M/ts/src/demo/physics-flag.ts" <<'PY'
import sys
p = sys.argv[1]
with open(p, 'r', encoding='utf-8') as f:
    src = f.read()
out = "import '../wasm/hyperion_core.js';\n" + src
with open(p, 'w', encoding='utf-8') as f:
    f.write(out)
PY
  m4_fail=0
  fnm exec --using=24 npx --prefix "$M/ts" vitest run --root "$M/ts" --no-cache src/wasm-loader.test.ts >/dev/null 2>&1 || m4_fail=1
  git -C "$M" checkout -- ts/src/demo/physics-flag.ts
  if [ "$m4_fail" -eq 1 ]; then
    echo "KILLED M4"
    killed=$((killed + 1))
  else
    echo "SURVIVED M4"
  fi

  echo "SUMMARY: $killed/$total killed"
  test "$killed" -eq "$total"
} | tee "$OUT"
