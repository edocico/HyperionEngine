#!/usr/bin/env bash
set -euo pipefail

M=/home/edoardo/.gemini/antigravity/brain/a5d2287e-7863-48bd-99fb-f001f3bb7181/scratch/step8b-mirror
E=/home/edoardo/Code/HyperionEngine/docs/plans/assets/2026-12-05-step8b/wip/evidence
OUT="$E/t9-mutants.txt"

cleanup() {
  git -C "$M" checkout -- .
}
trap cleanup EXIT

{
  killed=0
  total=3

  run_mutant() {
    local id="$1"
    local file="$2"
    local py_patch="$3"
    local test_file="$4"

    echo "=== $id ==="
    python3 - "$M/$file" "$py_patch" <<'PY'
import sys
path, code = sys.argv[1], sys.argv[2]
with open(path, 'r', encoding='utf-8') as f:
    src = f.read()
ns = {'src': src}
exec(code, ns)
if ns['out'] == src:
    raise SystemExit(f"Mutant patch did not change {path}")
with open(path, 'w', encoding='utf-8') as f:
    f.write(ns['out'])
PY
    if fnm exec --using=24 npx --prefix "$M/ts" vitest run --root "$M/ts" --no-cache "$test_file" >/dev/null 2>&1; then
      echo "SURVIVED $id"
    else
      echo "KILLED $id"
      killed=$((killed + 1))
    fi
    git -C "$M" checkout -- "$file"
  }

  run_mutant "M1 (extractUnread ignores limit parameter)" \
    "ts/src/ring-buffer.ts" \
    "old = '  const writeHead = limit !== undefined ? limit : Atomics.load(header, WRITE_HEAD_OFFSET);'
new = '  const writeHead = Atomics.load(header, WRITE_HEAD_OFFSET);'
assert old in src
out = src.replace(old, new, 1)" \
    "src/ring-buffer.test.ts"

  run_mutant "M2 (extractUnread off-by-one at wrap: data.slice(0, writeHead + 1))" \
    "ts/src/ring-buffer.ts" \
    "old = '    const part2 = data.slice(0, writeHead);'
new = '    const part2 = data.slice(0, writeHead + 1);'
assert old in src
out = src.replace(old, new, 1)" \
    "src/ring-buffer.test.ts"

  run_mutant "M3 (Mode B reads producer.writeHead before commandBuffer.flush())" \
    "ts/src/worker-bridge.ts" \
    "old = '''    tick(dt: number) {
      commandBuffer.flush();
      const head = producer.writeHead;
      worker.postMessage({ type: \"tick\", dt, seq: ticks.send(), head });
    },'''
new = '''    tick(dt: number) {
      const head = producer.writeHead;
      commandBuffer.flush();
      worker.postMessage({ type: \"tick\", dt, seq: ticks.send(), head });
    },'''
assert old in src
out = src.replace(old, new, 1)" \
    "src/worker-bridge.test.ts"

  echo "SUMMARY: $killed/$total killed"
  test "$killed" -eq "$total"
} | tee "$OUT"
