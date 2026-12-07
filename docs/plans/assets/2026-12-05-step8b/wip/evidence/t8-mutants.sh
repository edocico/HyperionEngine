#!/usr/bin/env bash
set -euo pipefail

M=/home/edoardo/.gemini/antigravity/brain/a5d2287e-7863-48bd-99fb-f001f3bb7181/scratch/step8b-mirror
E=/home/edoardo/Code/HyperionEngine/docs/plans/assets/2026-12-05-step8b/wip/evidence
OUT="$E/t8-mutants.txt"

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

  run_mutant "M1 (capturePhysicsFrame reads engine_memory().buffer before counts/ptrs)" \
    "ts/src/physics-wire.ts" \
    "out = src.replace('export function capturePhysicsFrame(glue: PhysicsWireWasm): PhysicsFrame {\n  const colCount =', 'export function capturePhysicsFrame(glue: PhysicsWireWasm): PhysicsFrame {\n  const buf = glue.engine_memory().buffer;\n  const colCount =').replace('  const buf = glue.engine_memory().buffer;\n  return {', '  return {')" \
    "src/physics-wire.test.ts"

  run_mutant "M2 (PhysicsAPI._invokeSafe without try/catch isolation)" \
    "ts/src/physics-api.ts" \
    "old = '  private _invokeSafe(cb: Function, invoke: () => void): void {\n    try {\n      invoke();\n      this._failingCallbacks.delete(cb);\n    } catch (err) {\n      if (!this._failingCallbacks.has(cb)) {\n        this._failingCallbacks.add(cb);\n        console.error(\'[Hyperion] Physics callback threw an error:\', err);\n      }\n    }\n  }'
new = '  private _invokeSafe(_cb: Function, invoke: () => void): void {\n    invoke();\n  }'
assert old in src
out = src.replace(old, new, 1)" \
    "src/physics-api.test.ts"

  run_mutant "M3 (hyperion.ts runs ids.advance before second postFrames drain)" \
    "ts/src/hyperion.ts" \
    "old = '''    const postFrames = this.bridge.takePhysicsFrames?.();
    if (postFrames && postFrames.length > 0) {
      this.physicsApi._dispatchFrames(postFrames);
      if (this.destroyed) return;
    }
    // After the drain: a sensor's last exit event names the old entity.
    const processed = this.bridge.processed;
    if (processed) {
      for (const id of this.ids.advance(processed.seq, processed.tickCount)) {
        this.physicsApi._forgetEntity(id);
        this.eventBus.emit('entity:released', id);
        if (this.destroyed) return;
      }
    }'''
new = '''    const processed = this.bridge.processed;
    if (processed) {
      for (const id of this.ids.advance(processed.seq, processed.tickCount)) {
        this.physicsApi._forgetEntity(id);
        this.eventBus.emit('entity:released', id);
        if (this.destroyed) return;
      }
    }
    const postFrames = this.bridge.takePhysicsFrames?.();
    if (postFrames && postFrames.length > 0) {
      this.physicsApi._dispatchFrames(postFrames);
      if (this.destroyed) return;
    }'''
assert old in src
out = src.replace(old, new, 1)" \
    "src/hyperion.test.ts"

  run_mutant "M4 (encodeQueryFilter clears bit 0 by default)" \
    "ts/src/physics-wire.ts" \
    "old = 'let flags = options?.includeSensors ? 0 : QUERY_EXCLUDE_SENSORS;'
new = 'let flags = 0;'
assert old in src
out = src.replace(old, new, 1)" \
    "src/physics-wire.test.ts"

  run_mutant "M5 (hyperion.ts warns per call instead of once)" \
    "ts/src/hyperion.ts" \
    "old = 'if (this.warnedAbsentPhysics) return;'
new = 'if (false && this.warnedAbsentPhysics) return;'
assert old in src
out = src.replace(old, new, 1)" \
    "src/hyperion.test.ts"

  run_mutant "M6 (SetPhysicsDebugRender 47 added to PHYSICS_ONLY_COMMANDS)" \
    "ts/src/backpressure.ts" \
    "old = '  CommandType.SetCharacterUp,\n  CommandType.SetGravity,'
new = '  CommandType.SetPhysicsDebugRender,\n  CommandType.SetCharacterUp,\n  CommandType.SetGravity,'
assert old in src
out = src.replace(old, new, 1)" \
    "src/backpressure.test.ts"

  echo "SUMMARY: $killed/$total killed"
  test "$killed" -eq "$total"
} | tee "$OUT"
