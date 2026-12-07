# Critica a 5 lenti e verifica scettica sul piano Step 8b

Data: 2026-12-07
Piano verificato: `docs/plans/2026-12-05-step8b-physics-api-wiring-plan.md`

## Esito delle 5 lenti indipendenti

| Lente | Critical | Important | Minor | Esito verifica scettica (`Group A`, `Group B`, `Group C`) |
|---|---:|---:|---:|---|
| `code-fidelity` | 0 | 1 | 3 | Confermato |
| `tdd-teeth` | 0 | 3 | 2 | Confermato |
| `modes-protocol` | 0 | 0 | 4 | Confermato |
| `executability` | 0 | 4 | 6 | Confermato |
| `exit-docs-gpu` | 0 | 4 | 4 | Confermato |

Nessun difetto **Critical** rilevato: i prototipi `0001..0013` in `wip/prototypes/` e le evidenze in `wip/evidence/` (compreso `t13-preflight-full.txt` con L2 reale in Mode C, B e A e bundle `vite build`) non hanno richiesto rigenerazione delle patch.

## Principali correzioni applicate al piano

1. **Conteggi Rust e output attesi (`code-fidelity`, `tdd-teeth`, `executability`, `Group A`):**
   - Corretto `225/269` -> `225/270` (no-feat) e `256/305` -> `256/306` (`dev-tools`) nell'intestazione (`Prototipi`) e nel Task 13 (`t13-preflight-full.txt` include `r4_duplicate_id_inside_one_spawn_run_leaves_one_entity`).
   - Chiarita in Task 6 (`t6-red-rust.txt`) l'interruzione su 2 `E0425` in `(lib test)` prima della compilazione di `verify_physics` / `verify_snapshot`, aggiunta la dicitura `Errors  1 error` in Task 10 (`t10-red-vitest.txt`), e documentata la copertura dei passaggi aggregati `t5`–`t7` in `t8-vitest.txt` e `t13-preflight-full.txt`.
2. **Politica `PendingRequests.fail(reason)` e confini Mode A (`modes-protocol`, `Group C`):**
   - Riallineata la nota P5 in `Vincoli globali` a `0010` (`pending-requests.ts`) e Task 10: a `destroy()` le query rifiutano con `DOMException('AbortError')`, in `fail(reason)` rifiutano con `Error(reason)`, e `getStateHash` risolve sempre `null`.
   - Corretto il riferimento al filtro mondo vuoto Mode A nei rischi finali (`worker-bridge.ts:272`, non `:474`).
3. **Eseguibilità Antigravity / Node 24 (`executability`, `Group A`):**
   - Inserito il prefisso `fnm exec --using=24` su `npm`, `npx`, `node` e `scripts/preflight.sh` (`ts/.npmrc` impone `engine-strict` per `node ^24` contro Node 26 di sistema).
   - Corretto il comando `vite preview` in Gamba `17e` (`fnm exec --using=24 npx --prefix ts vite preview ts --strictPort --port 4173`), l'esclusione locale `.git/info/exclude` per `.superpowers/` nel Task 0 Step 3, l'esecuzione manuale di `guard-protocol-drift.sh` nel Task 5 Step 5, e l'invocazione di `claude-md-auditor.md` tramite subagente `research` nel Task 18 Step 2.
4. **Documentazione, agent e gambe GPU (`exit-docs-gpu`, `Group B`, `Group C`):**
   - Completata la lista dei punti da aggiornare in `CLAUDE.md` (Task 14 Step 1): `:52-58`, `:177-242`, `:535`, `:552`, `:568` (`HyperionCollisionEvent` con `removed` al byte 10), `:701` (`guard-stale-wasm.sh`), `:764-768` e `:846`, più allineamento indici `open-items-round-plan.md` (`:251`, `:334`, `:395`).
   - Chiarito in Task 14 Step 2 che `PROJECT_ARCHITECTURE.md` oggi non possiede una sezione fisica dedicata (va aggiunta), e in Step 3 che `.claude/agents/protocol-sync-checker.md` deve coprire anche i layout byte di `PhysicsFrame`/eventi e i nuovi moduli `physics-exports.ts`, `wasm-loader.ts`, `physics-wire.ts` ed `engine-worker-runtime.ts`.
   - Precisati in Task 17 i flussi esatti degli script GPU: `17b` (`tab-runner.js` -> `tab-details.js` -> `step8b-compare.mjs tabs` sui soli 10 tab condivisi), `17e` (`prod-tab.js` -> `step8b-compare.mjs checks` con annotazione `hasDevFacade: false`), `17f` (`overlay-read.js` come prima chiamata `evaluate_script`, polling 12 s, assenza adapter log WebGPU e `hasEngine: false`).
   - Aggiunto `docs/handoff/claude-memory/open-items-round-2026-09-27.md` agli aggiornamenti del Task 18 Step 5.
