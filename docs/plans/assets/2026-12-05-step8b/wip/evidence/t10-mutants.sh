#!/usr/bin/env bash
set -euo pipefail

M=/home/edoardo/.gemini/antigravity/brain/a5d2287e-7863-48bd-99fb-f001f3bb7181/scratch/step8b-mirror
E=/home/edoardo/Code/HyperionEngine/docs/plans/assets/2026-12-05-step8b/wip/evidence
OUT="$E/t10-mutants.txt"

cleanup() {
  git -C "$M" checkout -- .
}
trap cleanup EXIT

{
  killed=0
  total=6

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

  run_mutant "M1 (Mode B latest-wins instead of FIFO for physics frames)" \
    "ts/src/worker-bridge.ts" \
    "old = '        physicsFrames.push((msg.physics as PhysicsFrame | undefined) ?? EMPTY_PHYSICS_FRAME);'
new = '        physicsFrames[0] = (msg.physics as PhysicsFrame | undefined) ?? EMPTY_PHYSICS_FRAME;'
assert old in src
out = src.replace(old, new, 1)" \
    "src/worker-bridge.test.ts"

  run_mutant "M2 (engine-worker-runtime skips capturePhysicsFrame on empty world)" \
    "ts/src/engine-worker-runtime.ts" \
    "old = '          if (features.physics2d) {'
new = '          if (features.physics2d && renderState.entityCount > 0) {'
assert old in src
out = src.replace(old, new, 1)" \
    "src/engine-worker-runtime.test.ts"

  run_mutant "M3 (Mode A forwards physics field to render worker, violating P17)" \
    "ts/src/worker-bridge.ts" \
    "old = '      channel.port1.postMessage(\n        { renderState: rs },'
new = '      channel.port1.postMessage(\n        { renderState: rs, physics: msg.physics },'
assert old in src
out = src.replace(old, new, 1)" \
    "src/worker-bridge.test.ts"

  run_mutant "M4 (Mode B flushes queryBatcher after posting tick)" \
    "ts/src/worker-bridge.ts" \
    "old = '''    tick(dt: number) {
      queryBatcher.flush();
      commandBuffer.flush();
      const head = producer.writeHead;
      worker.postMessage({ type: \"tick\", dt, seq: ticks.send(), head });
    },'''
new = '''    tick(dt: number) {
      commandBuffer.flush();
      const head = producer.writeHead;
      worker.postMessage({ type: \"tick\", dt, seq: ticks.send(), head });
      queryBatcher.flush();
    },'''
assert old in src
out = src.replace(old, new, 1)" \
    "src/worker-bridge.test.ts"

  run_mutant "M5 (PendingRequests rejects state-hash instead of resolving null)" \
    "ts/src/pending-requests.ts" \
    "old = '''    const pendingHashes = [...this.hashes.values()];
    this.hashes.clear();
    for (const h of pendingHashes) h.resolve(null);'''
new = '''    const pendingHashes = [...this.hashes.values()];
    this.hashes.clear();
    for (const h of pendingHashes) (h.resolve as unknown as (v: unknown) => void)(new Error(\"hash aborted\"));'''
assert old in src
out = src.replace(old, new, 1)" \
    "src/pending-requests.test.ts"

  run_mutant "M6 (PendingRequests.settleQuery does not delete settled id)" \
    "ts/src/pending-requests.ts" \
    "old = '''    const entry = this.queries.get(id);
    if (!entry) return false;
    this.queries.delete(id);'''
new = '''    const entry = this.queries.get(id);
    if (!entry) return false;'''
assert old in src
out = src.replace(old, new, 1)" \
    "src/pending-requests.test.ts"

  echo "SUMMARY: $killed/$total killed"
  test "$killed" -eq "$total"
} | tee "$OUT"
