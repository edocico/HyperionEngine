#!/bin/bash
set -u
export CARGO_TARGET_DIR=/private/tmp/claude-501/s/071674104610/scratchpad/step8b-panel/panel-target
cd /private/tmp/claude-501/s/071674104610/scratchpad/step8b-panel/tmp-product-quality-d2/ts
measure() { local d=$1; local w=$d/hyperion_core_bg.wasm; local raw=$(stat -f %z $w); local gz=$(gzip -6 -n -c $w | wc -c | tr -d ' '); echo "$2 raw=$raw gz6=$gz"; }
for spec in "pq-phys|physics-2d" "pq-physdbg|physics-2d physics-debug" "pq-physall|physics-2d physics-debug dev-tools" "pq-core|"; do
  dir=${spec%%|*}; feats=${spec#*|}
  start=$(date +%s)
  if [ -n "$feats" ]; then
    wasm-pack build ../crates/hyperion-core --target web --out-dir ../../ts/$dir -- --features "$feats" > /private/tmp/claude-501/s/071674104610/scratchpad/step8b-panel/pq-build-$dir.log 2>&1
  else
    wasm-pack build ../crates/hyperion-core --target web --out-dir ../../ts/$dir > /private/tmp/claude-501/s/071674104610/scratchpad/step8b-panel/pq-build-$dir.log 2>&1
  fi
  rc=$?; end=$(date +%s)
  echo "build $dir features=[$feats] rc=$rc secs=$((end-start))"
  [ $rc -eq 0 ] || continue
  measure $dir "  wasm-pack-release"
  wasm-opt -O3 --strip-debug --enable-simd $dir/hyperion_core_bg.wasm -o $dir/hyperion_core_bg.opt.wasm && cp $dir/hyperion_core_bg.opt.wasm $dir/opt.wasm && mkdir -p $dir/opt && mv $dir/hyperion_core_bg.opt.wasm $dir/opt/hyperion_core_bg.wasm && measure $dir/opt "  +wasm-opt -O3"
done
echo DONE
