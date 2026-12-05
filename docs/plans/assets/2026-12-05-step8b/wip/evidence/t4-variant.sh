#!/bin/sh
# usage: t4-variant.sh <gx> <gy> <lu> <label>
set -e
M=/private/tmp/claude-501/s/071674104610/scratchpad/step8b/plan-8b/mirror
OUT=/private/tmp/claude-501/s/071674104610/scratchpad/step8b/plan-8b/t4-variant-$4.txt
cd "$M"
python3 - "$1" "$2" "$3" <<'PY'
import sys
gx,gy,lu=sys.argv[1:4]
p='crates/hyperion-core/src/physics.rs'
s=open(p).read()
a="gravity: Vector::new(0.0, 980.0),\n                integration_parameters: IntegrationParameters {\n                    length_unit: 100.0,"
assert s.count(a)==1, s.count(a)
s=s.replace(a,f"gravity: Vector::new({gx}, {gy}),\n                integration_parameters: IntegrationParameters {{\n                    length_unit: {lu},")
open(p,'w').write(s)
PY
CARGO_TARGET_DIR=/private/tmp/claude-501/s/071674104610/scratchpad/step8b/plan-8b/target cargo test -p hyperion-core --all-features --no-fail-fast 2>&1 | grep -E "^test .* FAILED|^    [a-z0-9_:]+$|test result" > "$OUT" || true
git checkout -- crates/hyperion-core/src/physics.rs
echo "done $4"; grep -c "FAILED$" "$OUT" || true
