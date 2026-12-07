#!/usr/bin/env bash
set -uo pipefail

M="/home/edoardo/.gemini/antigravity/brain/a5d2287e-7863-48bd-99fb-f001f3bb7181/scratch/step8b-mirror"
OUT="/home/edoardo/Code/HyperionEngine/docs/plans/assets/2026-12-05-step8b/wip/evidence/t7-mutants.txt"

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
    grep -E "(FAIL |AssertionError|expected |Error:|TypeError)" "$out_tmp" | head -n 10
    rm -f "$out_tmp"
    killed=$((killed + 1))
    git -C "$M" checkout -- .
    return 0
  fi
}

{
  echo "# Task 7 Mutation Testing Results ($(date -Iseconds))"
  echo "# Base commit in mirror: $(git -C "$M" rev-parse --short HEAD)"
  echo

  run_mutant "M1" \
    "featuresOf ignores export arity (removes fn.length === arity check)" \
    "ts/src/wasm-loader.ts" \
    "return typeof fn === 'function' && (fn as (...args: never[]) => unknown).length === arity;" \
    "return typeof fn === 'function';" \
    "fnm exec --using=24 npx --prefix ts vitest run --root ts --no-cache src/wasm-loader.test.ts" || true
  echo

  run_mutant "M2" \
    "Hyperion.create swallows WasmBuildError in fallback chain" \
    "ts/src/hyperion.ts" \
    "        if (err instanceof WasmBuildError) {
          throw err;
        }" \
    "        if (false) {
          throw err;
        }" \
    "fnm exec --using=24 npx --prefix ts vitest run --root ts --no-cache src/hyperion.test.ts" || true
  echo

  run_mutant "M3" \
    "Hyperion.create drops bridgeOptions on last-resort createDirectBridge" \
    "ts/src/hyperion.ts" \
    "    if (!bridge) {
      // Last resort: Mode C should always work
      bridge = await createDirectBridge(undefined, bridgeOptions);" \
    "    if (!bridge) {
      // Last resort: Mode C should always work
      bridge = await createDirectBridge();" \
    "fnm exec --using=24 npx --prefix ts vitest run --root ts --no-cache src/hyperion.test.ts" || true
  echo

  run_mutant "M4" \
    "createDirectBridge calls glue.default() a second time" \
    "ts/src/worker-bridge.ts" \
    "  const { glue } = await loadWasm(build);" \
    "  const { glue } = await loadWasm(build);
  await (glue as { default?: () => Promise<unknown> }).default?.();" \
    "fnm exec --using=24 npx --prefix ts vitest run --root ts --no-cache src/worker-bridge.test.ts" || true
  echo

  run_mutant "M5" \
    "createDirectBridge skips engine_physics_configure before ready" \
    "ts/src/worker-bridge.ts" \
    "  if (wasmFeatures.physics2d && options.physicsConfig) {
    const { gravity, unitsPerMeter } = options.physicsConfig;
    engine.engine_physics_configure?.(gravity.x, gravity.y, unitsPerMeter);
  }" \
    "  if (false && wasmFeatures.physics2d && options.physicsConfig) {
    const { gravity, unitsPerMeter } = options.physicsConfig;
    engine.engine_physics_configure?.(gravity.x, gravity.y, unitsPerMeter);
  }" \
    "fnm exec --using=24 npx --prefix ts vitest run --root ts --no-cache src/worker-bridge.test.ts" || true
  echo

  echo "SUMMARY: $killed/$total killed"
  test "$killed" -eq "$total"
} | tee "$OUT"
git -C "$M" checkout -- .
