#!/usr/bin/env bash
set -euo pipefail

M=/home/edoardo/.gemini/antigravity/brain/8a677deb-98d4-4446-a90b-bed6cb7fbc08/scratch/step8b-mirror
E=/home/edoardo/Code/HyperionEngine/docs/plans/assets/2026-12-05-step8b/wip/evidence
OUT="$E/t13-mutants.txt"

cleanup() {
  git -C "$M" checkout -- .
}
trap cleanup EXIT

{
  killed=0
  total=4

  echo "=== M1 (size gate raised or check bypassed -> oversized fixture passes) ==="
  python3 - "$M/scripts/check-wasm-exports.mjs" <<'PY'
import sys
p = sys.argv[1]
with open(p, 'r', encoding='utf-8') as f:
    src = f.read()
old = 'export const PHYSICS_WASM_MAX_GZIP_BYTES = 409_600; // 400 KiB'
new = 'export const PHYSICS_WASM_MAX_GZIP_BYTES = 4_096_000; // mutated 10x limit'
assert old in src
with open(p, 'w', encoding='utf-8') as f:
    f.write(src.replace(old, new, 1))
PY
  m1_fail=0
  fnm exec --using=24 npx --prefix "$M/ts" vitest run --root "$M/ts" --no-cache src/check-wasm-exports.test.ts >/dev/null 2>&1 || m1_fail=1
  git -C "$M" checkout -- scripts/check-wasm-exports.mjs
  if [ "$m1_fail" -eq 1 ]; then
    echo "KILLED M1"
    killed=$((killed + 1))
  else
    echo "SURVIVED M1"
  fi

  echo "=== M2 (check-wasm-exports ignores core having a wiring export or physics missing dev-tools guard) ==="
  python3 - "$M/scripts/check-wasm-exports.mjs" <<'PY'
import sys
p = sys.argv[1]
with open(p, 'r', encoding='utf-8') as f:
    src = f.read()
old = '    if (coreSet.has(name)) {'
new = '    if (false && coreSet.has(name)) {'
assert old in src
with open(p, 'w', encoding='utf-8') as f:
    f.write(src.replace(old, new, 1))
PY
  m2_fail=0
  fnm exec --using=24 npx --prefix "$M/ts" vitest run --root "$M/ts" --no-cache src/check-wasm-exports.test.ts >/dev/null 2>&1 || m2_fail=1
  git -C "$M" checkout -- scripts/check-wasm-exports.mjs
  if [ "$m2_fail" -eq 1 ]; then
    echo "KILLED M2"
    killed=$((killed + 1))
  else
    echo "SURVIVED M2"
  fi

  echo "=== M3 (guard-stale-wasm.sh silent on missing ts/wasm-physics when URL carries physics) ==="
  python3 - "$M/.claude/hooks/guard-stale-wasm.sh" <<'PY'
import sys
p = sys.argv[1]
with open(p, 'r', encoding='utf-8') as f:
    src = f.read()
old = '  if [ "$url_has_physics" = "1" ]; then'
new = '  if false && [ "$url_has_physics" = "1" ]; then'
assert old in src
with open(p, 'w', encoding='utf-8') as f:
    f.write(src.replace(old, new, 1))
PY
  m3_fail=0
  sh "$M/.claude/hooks/tests/guard-stale-wasm.test.sh" >/dev/null 2>&1 || m3_fail=1
  git -C "$M" checkout -- .claude/hooks/guard-stale-wasm.sh
  if [ "$m3_fail" -eq 1 ]; then
    echo "KILLED M3"
    killed=$((killed + 1))
  else
    echo "SURVIVED M3"
  fi

  echo "=== M4 (tab-runner.js omits 'Physics': 'physics' key) ==="
  python3 - "$M/.claude/skills/gpu-check/scripts/tab-runner.js" <<'PY'
import sys
p = sys.argv[1]
with open(p, 'r', encoding='utf-8') as f:
    src = f.read()
old = ", 'Physics': 'physics'"
new = ""
assert old in src
with open(p, 'w', encoding='utf-8') as f:
    f.write(src.replace(old, new, 1))
PY
  m4_fail=0
  fnm exec --using=24 npx --prefix "$M/ts" vitest run --root "$M/ts" --no-cache src/check-wasm-exports.test.ts >/dev/null 2>&1 || m4_fail=1
  git -C "$M" checkout -- .claude/skills/gpu-check/scripts/tab-runner.js
  if [ "$m4_fail" -eq 1 ]; then
    echo "KILLED M4"
    killed=$((killed + 1))
  else
    echo "SURVIVED M4"
  fi

  echo "SUMMARY: $killed/$total killed"
  test "$killed" -eq "$total"
} | tee "$OUT"
