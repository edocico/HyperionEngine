### Task 13: Gli strumenti: gate della build fisica, `preflight --full`, hook e skill `/gpu-check`

**Files:**
- Create: `scripts/check-wasm-exports.mjs` (`validateWasmExports`, `checkPhysicsSizeBytes`, `runCli`: importa nativamente in Node 24 la sola fonte P4 `ts/src/physics-exports.ts`, controlla con `WebAssembly.Module.exports` che `ts/wasm-physics` abbia tutti e 12 gli export fisici e nessun export `dev-tools`/`physics-debug`, e che `ts/wasm` non abbia alcun export fisico di collegamento)
- Create: `ts/src/check-wasm-exports.test.ts` (test RED-first su set validi core/physics, violazioni singole su export mancante/inquinante/debug, fixture incompressibile sopra `409 600 B` gz, script npm e chiave `'Physics'` di `tab-runner.js`)
- Modify: `ts/package.json` (aggiunge `check:wasm-size:physics` a limite `409600` B gz e `check:wasm-exports`)
- Modify: `scripts/preflight.sh` (modalità senza flag invariata; in `--full` sposta `build:wasm:release`, `check:wasm-size`, `build:wasm:physics:release`, `check:wasm-size:physics` e `check:wasm-exports` **prima** di `tsc` e `vitest`, impone `HYPERION_REQUIRE_REAL_WASM=1` su `npm test`, esegue `npm run build` e verifica che `ts/dist/assets/` contenga entrambi i binari `.wasm` distinti per dimensione)
- Modify: `.claude/hooks/guard-stale-wasm.sh` (riscritto compatibile POSIX `sh`: controlla sia `ts/wasm` sia `ts/wasm-physics`, avvisa su `ts/wasm-physics` mancante solo quando l'URL contiene `physics` e sempre quando è più vecchio dei sorgenti Rust; rimossa la frase obsoleta sull'assenza della fisica nel harness)
- Create: `.claude/hooks/tests/guard-stale-wasm.test.sh` (suite ermetica POSIX sotto `sh`, `dash` se presente, e `bash`: 6 scenari per shell su core mancante/stantio, physics mancante con/senza `?physics`, physics stantia, entrambi freschi e assenza della nota obsoleta)
- Modify: `.claude/skills/gpu-check/scripts/gpu-infra.sh` (`root_notes` segnala anche `ts/wasm-physics` mancante o stantio)
- Modify: `.claude/skills/gpu-check/scripts/tab-runner.js` (`KEYS` aggiunge `'Physics': 'physics'`)
- Modify: `.claude/skills/gpu-check/SKILL.md` (aggiorna §1, §4, §7 e `Report`: `?physics` su B `69/5/4`, C `70/4/4`, A `26/48/4` di 78 + `?physics&bench`; pagina di default invariata a 68 check; `"physics NOT covered"` solo quando `?physics` viene saltata)

**Interfaces:**
- Limite build fisica (`ts/package.json` / `scripts/check-wasm-exports.mjs`): `PHYSICS_WASM_MAX_GZIP_BYTES = 409_600` (`400 KiB` gzip livello default `zlib.gzipSync`).
- Ordine `scripts/preflight.sh --full` (P9): Rust 4 configurazioni + clippy -> `build:wasm:release` -> `check:wasm-size` -> `build:wasm:physics:release` -> `check:wasm-size:physics` -> `check:wasm-exports` -> `tsc --noEmit` -> `HYPERION_REQUIRE_REAL_WASM=1 npm test` -> `npm run build` + verifica 2 `.wasm` in `ts/dist/assets/` -> coerenza protocollo (`58 = 58`).

---

- [ ] **Step 1: Scrivere il test RED (`ts/src/check-wasm-exports.test.ts`) e catturare `t13-red-vitest.txt`**

1. Creare `ts/src/check-wasm-exports.test.ts` per verificare `validateWasmExports`, `checkPhysicsSizeBytes`, gli script npm in `ts/package.json` e la voce `'Physics': 'physics'` in `tab-runner.js`.
2. Eseguire il RED con Vitest:

```sh
npx --prefix ts vitest run --root ts --no-cache src/check-wasm-exports.test.ts
```

Atteso (`evidence/t13-red-vitest.txt`): `Test Files  1 failed (1)` (`Cannot find module '../../scripts/check-wasm-exports.mjs'`).

---

- [ ] **Step 2: Implementare script, gate `package.json`, `preflight --full`, hook WASM + test ermetico e `/gpu-check`**

1. Creare `scripts/check-wasm-exports.mjs` importando `PHYSICS_EXPORTS`, `DEV_TOOLS_EXPORT` e `PHYSICS_DEBUG_EXPORT` da `../ts/src/physics-exports.ts` (compatibile Node 24 native type-stripping).
2. Aggiungere `check:wasm-size:physics` e `check:wasm-exports` in `ts/package.json`.
3. Aggiornare `scripts/preflight.sh` mantenendo intatto il percorso base senza `--full` e portando le due build release + gate prima di `tsc`/`vitest` e `npm run build` in `--full`.
4. Aggiornare `.claude/hooks/guard-stale-wasm.sh` (POSIX `sh`, compatibile anche con `dash`/macOS `bash 3.2`) e creare `.claude/hooks/tests/guard-stale-wasm.test.sh` (`chmod +x`).
5. Aggiornare `.claude/skills/gpu-check/scripts/gpu-infra.sh`, `.claude/skills/gpu-check/scripts/tab-runner.js` e `.claude/skills/gpu-check/SKILL.md`.

---

- [ ] **Step 3: Verifica GREEN completa (`guard-stale-wasm.test.sh`, `scripts/preflight.sh --full`) e mutazione M1–M4**

```sh
sh .claude/hooks/tests/guard-stale-wasm.test.sh
bash .claude/hooks/tests/guard-stale-wasm.test.sh
scripts/preflight.sh --full
```

Output osservato nello specchio (`evidence/t13-hook-test.txt` e `evidence/t13-preflight-full.txt`, con `HYPERION_REQUIRE_REAL_WASM=1`):
- `guard-stale-wasm.test.sh`: `shells=[ sh bash] cases=12 failures=0` (`dash` non installato sull'host Linux).
- Rust: `225/269` (no feat), `307/428` (`physics-2d`), `256/305` (`dev-tools`), `353/490` (`--all-features`); `cargo clippy --all-features --all-targets -- -D warnings`: `0` warning.
- `check:wasm-size`: `Raw: 200097 (195KB)`, `Gzipped: 70825 (69KB)`, `PASS`.
- `check:wasm-size:physics`: `Physics Raw: 876240 (856KB)`, `Physics Gzipped: 340733 (333KB)`, `PASS`.
- `check:wasm-exports`: `PASS: core=52 exports (0 physics wiring), physics=67 exports (all 12 wiring, release-only)`.
- `tsc --noEmit`: exit `0`.
- `vitest` (`HYPERION_REQUIRE_REAL_WASM=1`): `Test Files  124 passed (124)`, `Tests  2336 passed | 7 skipped (2343)`.
- `vite build`: exit `0` in `1.19s`, `dist .wasm: [ 'hyperion_core_bg-BttrQ7IB.wasm', 'hyperion_core_bg-D4PshBwl.wasm' ]`.
- Coerenza protocollo: `Rust=58  TypeScript=58  OK`.

Mutazione controllata M1–M4 (`evidence/t13-mutants.sh` -> `4/4 killed`):

| ID | Mutazione iniettata | Comando di verifica | Test che uccidono il mutante |
|---|---|---|---|
| **M1** | `PHYSICS_WASM_MAX_GZIP_BYTES` alzato a `4_096_000` in `scripts/check-wasm-exports.mjs` | `npx --prefix ts vitest run --root ts --no-cache src/check-wasm-exports.test.ts` | `rejects incompressible physics fixtures above 409,600 B gzip while keeping 409,600 as limit` |
| **M2** | `validateWasmExports` salta `if (coreSet.has(name))` | `npx --prefix ts vitest run --root ts --no-cache src/check-wasm-exports.test.ts` | `rejects a core build containing any physics wiring export` |
| **M3** | `guard-stale-wasm.sh` ignora `url_has_physics = 1` su `ts/wasm-physics` mancante | `sh .claude/hooks/tests/guard-stale-wasm.test.sh` | caso `fresh-core-missing-physics-url` (fallisce sotto `sh` e `bash`) |
| **M4** | `tab-runner.js` rimuove `'Physics': 'physics'` da `KEYS` | `npx --prefix ts vitest run --root ts --no-cache src/check-wasm-exports.test.ts` | `registers Physics tab in tab-runner KEYS and check:wasm-size:physics / check:wasm-exports in package.json` |

---

- [ ] **Step 4: Commit atomico dei 9 file**

```sh
git add \
  .claude/hooks/guard-stale-wasm.sh \
  .claude/hooks/tests/guard-stale-wasm.test.sh \
  .claude/skills/gpu-check/SKILL.md \
  .claude/skills/gpu-check/scripts/gpu-infra.sh \
  .claude/skills/gpu-check/scripts/tab-runner.js \
  scripts/check-wasm-exports.mjs \
  scripts/preflight.sh \
  ts/package.json \
  ts/src/check-wasm-exports.test.ts
git commit -m "build(8b): gate build fisica, check export, preflight --full, hook WASM stantia e /gpu-check"
```
