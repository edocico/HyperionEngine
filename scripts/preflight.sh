#!/usr/bin/env bash
#
# Pipeline di validazione completa. Da lanciare dalla root del repo.
# Si ferma al primo errore.
#
#   scripts/preflight.sh          # test + lint + TypeScript  (~30 s)
#   scripts/preflight.sh --full   # + build WASM release e gate di dimensione
#
# Perché non basta `cargo test -p hyperion-core`:
#   - buona parte dei test è dietro feature flag (physics-2d, dev-tools,
#     physics-debug). L'invocazione di default compila ed esegue anche i file
#     in `tests/`, ma verify_physics.rs e verify_snapshot.rs riportano 0 test:
#     il loro contenuto è azzerato da #[cfg]. Serve la matrice completa.
#   - `cargo clippy` senza `--all-targets` linta solo il target lib, quindi
#     tutto il codice di test resta non lintato. Per questo il passo di lint
#     usa `--all-targets` — a `cargo test` non serve, i file in `tests/` li
#     compila comunque.
#   - Rust e TypeScript condividono la SSOT in `protocol/protocol.json`:
#     `scripts/gen-protocol.mjs --check` verifica che file generati, blocchi WGSL
#     ed export `lib.rs` restino allineati senza drift silenzioso.

set -euo pipefail

FULL=0
for arg in "$@"; do
  case "$arg" in
    --full) FULL=1 ;;
    -h|--help) awk 'NR>1 && /^#/ {sub(/^# ?/,""); print; next} NR>1 {exit}' "$0"; exit 0 ;;
    *) echo "opzione sconosciuta: $arg (usa --full o --help)" >&2; exit 2 ;;
  esac
done

BOLD=$'\033[1m'; GREEN=$'\033[32m'; RED=$'\033[31m'; DIM=$'\033[2m'; OFF=$'\033[0m'
step=0

run() {
  step=$((step + 1))
  printf '\n%s[%02d] %s%s\n' "$BOLD" "$step" "$1" "$OFF"
  printf '%s     $ %s%s\n' "$DIM" "$2" "$OFF"
  # Subshell: senza, un `cd ts` resterebbe attivo per i passi successivi.
  if ( eval "$2" ); then
    printf '%s     OK%s\n' "$GREEN" "$OFF"
  else
    printf '%s     FALLITO — mi fermo qui%s\n' "$RED" "$OFF"
    exit 1
  fi
}

cd "$(dirname "$0")/.."
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [ "$NODE_MAJOR" -lt 20 ]; then
  printf '%sERRORE: Node.js %s rilevato, richiesto Node >=20 (.nvmrc consigliato: 24).%s\n' "$RED" "$NODE_MAJOR" "$OFF" >&2
  printf 'Esegui con: fnm exec --using=24 bash scripts/preflight.sh%s\n' "$( [ "$FULL" = 1 ] && echo ' --full' )" >&2
  exit 1
fi
printf '%sPreflight — branch %s%s%s\n' \
  "$BOLD" "$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo '?')" \
  "$( [ "$FULL" = 1 ] && echo ' (--full)' )" "$OFF"

# ── Rust: matrice delle feature ────────────────────────────────
run "Rust — nessuna feature"        "cargo test -p hyperion-core"
run "Rust — physics-lite"           "cargo test -p hyperion-core --features physics-lite"
run "Rust — physics-2d"             "cargo test -p hyperion-core --features physics-2d"
run "Rust — dev-tools"              "cargo test -p hyperion-core --features dev-tools"
run "Rust — tutte le feature"       "cargo test -p hyperion-core --all-features"
run "Rust — hyperion-audio"         "cargo test -p hyperion-audio"

# ── Lint: zero warning, test inclusi ───────────────────────────
run "Clippy — physics-lite zero warning" \
    "cargo clippy -p hyperion-core --features physics-lite --all-targets -- -D warnings"
run "Clippy — zero warning" \
    "cargo clippy -p hyperion-core --all-features --all-targets -- -D warnings"
run "Clippy — hyperion-audio zero warning" \
    "cargo clippy -p hyperion-audio --all-targets -- -D warnings"

# ── WASM (--full: prima di tsc e vitest per i test L2 e il bundle) ─
if [ "$FULL" = 1 ]; then
  run "WASM — build standard (release)"     "cd ts && npm run build:wasm:release"
  run "WASM — gate dimensione <200KB"       "cd ts && npm run check:wasm-size"
  run "WASM — build physics-lite (release)" "cd ts && npm run build:wasm:physics-lite:release"
  run "WASM — gate dimensione physics-lite <95KiB / delta <40KiB" "cd ts && npm run check:wasm-size:physics-lite"
  run "WASM — build fisica (release)"       "cd ts && npm run build:wasm:physics:release"
  run "WASM — gate dimensione fisica <400KiB" "cd ts && npm run check:wasm-size:physics"
  run "WASM — build audio (release)"        "cd ts && npm run build:wasm:audio:release"
  run "WASM — gate dimensione audio <30KiB" "cd ts && npm run check:wasm-size:audio"
  run "WASM — build dev-tools (release)"    "cd ts && npm run build:wasm:dev"
  run "WASM — gate export core vs core-dev vs lite vs physics vs audio"  "cd ts && npm run check:wasm-exports"
fi

# ── TypeScript ─────────────────────────────────────────────────
run "TypeScript — type check"       "cd ts && npx tsc --noEmit"
if [ "$FULL" = 1 ]; then
  run "TypeScript — vitest (L2 obbligatorio)" "cd ts && HYPERION_REQUIRE_REAL_WASM=1 npm test"
  run "TypeScript — bundle vite build + cinque .wasm in dist (zero bindgen glue)" \
      "cd ts && npm run build && node -e \"const fs=require('fs');const files=fs.readdirSync('dist/assets');const w=files.filter(f=>f.endsWith('.wasm'));const glue=files.filter(f=>f.startsWith('wasm-glue-')&&f.endsWith('.js'));const coreSz=fs.statSync('wasm/hyperion_core.wasm').size;const devSz=fs.statSync('wasm-dev/hyperion_core.wasm').size;const liteSz=fs.statSync('wasm-physics/lite/hyperion_core.wasm').size;const physSz=fs.statSync('wasm-physics/hyperion_core.wasm').size;const audioSz=fs.statSync('wasm-audio/hyperion_audio.wasm').size;const sizes=new Set(w.map(f=>fs.statSync('dist/assets/'+f).size));console.log('dist .wasm:',w);if(glue.length>0){console.error('Unexpected wasm-bindgen glue chunks:',glue);process.exit(1)}if(!sizes.has(coreSz)||!sizes.has(devSz)||!sizes.has(liteSz)||!sizes.has(physSz)||!sizes.has(audioSz)){console.error('Expected core ('+coreSz+'), core-dev ('+devSz+'), lite ('+liteSz+'), physics ('+physSz+'), and audio ('+audioSz+') wasm assets in ts/dist/assets');process.exit(1)}\""
  run "Packaging — library ESM + .d.ts + consumer smoke test" \
      "cd ts && npm run build:lib && npm run test:pack-smoke"
  run "Game Kit — build ESM + .d.ts + vitest + pack smoke" \
      "node scripts/build-game-kit.mjs && npx --prefix ts vitest run --config packages/game-kit/vitest.config.ts && node scripts/smoke-game-kit.mjs"
  run "Canvas Kit — build ESM + .d.ts + vitest + pack smoke + Naga WGSL" \
      "node scripts/build-canvas-kit.mjs && npx --prefix ts vitest run --config packages/canvas-kit/vitest.config.ts && node scripts/smoke-canvas-kit.mjs"
  run "Framework Wrappers — build ESM + .d.ts + vitest (react/svelte/vue)" \
      "node scripts/build-wrappers.mjs && npx --prefix ts vitest run --config packages/react/vitest.config.ts && npx --prefix ts vitest run --config packages/svelte/vitest.config.ts && npx --prefix ts vitest run --config packages/vue/vitest.config.ts"
else
  run "TypeScript — vitest"         "cd ts && npm test"
  run "TypeScript — vite build"     "cd ts && npm run build"
  run "Game Kit — vitest"           "npx --prefix ts vitest run --config packages/game-kit/vitest.config.ts"
  run "Canvas Kit — vitest"         "npx --prefix ts vitest run --config packages/canvas-kit/vitest.config.ts"
  run "Framework Wrappers — vitest" "npx --prefix ts vitest run --config packages/react/vitest.config.ts && npx --prefix ts vitest run --config packages/svelte/vitest.config.ts && npx --prefix ts vitest run --config packages/vue/vitest.config.ts"
fi

# ── Shader WGSL (Naga su tutti gli shader attivi e composti) ───
run "WGSL — validazione Naga (attivi + composti + cull-atomic)" \
    "D=\"\$(mktemp -d)\" && trap 'rm -rf \"\$D\"' EXIT && if command -v cygpath >/dev/null 2>&1; then D=\"\$(cygpath -m \"\$D\")\"; fi && DUMP_WGSL_DIR=\"\$D\" npx --prefix ts vitest run --root ts src/render/dump-composed-wgsl.test.ts >/dev/null && node scripts/validate-wgsl-naga.mjs --skip=cull.wgsl ts/src/shaders \"\$D\""

# ── Coerenza del protocollo Rust <-> TypeScript ────────────────
run "Protocollo Rust <-> TypeScript (CommandType + MAX)" "bash scripts/check-protocol-drift.sh"

printf '\n%s%sTutti i controlli sono verdi.%s\n' "$BOLD" "$GREEN" "$OFF"
if [ "$FULL" = 0 ]; then
  printf '%s(build WASM e gate di dimensione saltati — rilancia con --full)%s\n' "$DIM" "$OFF"
fi
printf '%sWebGPU non è testabile headless: per il percorso di rendering serve\n' "$DIM"
printf 'comunque un giro a mano con `cd ts && npm run dev`.%s\n' "$OFF"
