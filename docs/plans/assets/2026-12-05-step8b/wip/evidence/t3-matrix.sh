#!/bin/bash
# Runs the four-config matrix in the mirror; one output file per config.
cd /private/tmp/claude-501/s/071674104610/scratchpad/step8b/plan-8b/mirror || exit 1
export CARGO_TARGET_DIR=/private/tmp/claude-501/s/071674104610/scratchpad/step8b/plan-8b/target
run() {
  label=$1; shift
  out=../t3-m-$label.txt
  cargo test -p hyperion-core "$@" > "$out" 2>&1
  code=$?
  lib=$(grep -E 'Running unittests src/lib.rs' -A 400 "$out" | grep -oE '^test result: [a-zA-Z]+\. [0-9]+ passed; [0-9]+ failed' | head -1)
  total=$(grep -oE 'ok\. [0-9]+ passed' "$out" | awk '{s+=$2} END {print s}')
  failed=$(grep -oE '[0-9]+ failed' "$out" | awk '{s+=$1} END {print s}')
  echo "$label exit=$code lib=[$lib] total=$total failed=$failed"
}
run default
run physics --features physics-2d
run devtools --features dev-tools
run all --all-features
