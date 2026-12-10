# Passo 9 — Piano di Chiusura Finale del Giro (Su Ramo `feat/step9-round-closeout`)

**Data:** 2026-12-10
**Riferimento:** [`docs/plans/2026-09-27-open-items-round-plan.md`](2026-09-27-open-items-round-plan.md) §2–§5 (`Passo 9`)

## Obiettivo e Perimetro Piattaforma

Chiudere tutte le voci di codice, test, diagnostica, documentazione obsoleta (`§5` e derive `CLAUDE.md`), `adversarial-review` su `185358e..HEAD`, `claude-md-auditor` su tutto il giro, e verifiche GPU Chrome su AMD Phoenix1 (incluso nuovo baseline M4 post-8c):

1. **Batch 1A — U4 `CommandTape`, `ecs-inspector.ts`, `falloff=0` NaN, `persistentWarning.done`:** TDD RED → GREEN + `naga`.
2. **Batch 1B — Fix locale Audio A.1 e minor passi 6–8 (`5a`–`5j`):** TDD RED → GREEN su `audio.ts`, `main.ts`, `tab-runner.js`, `entity-handle`, `lighting-directional`, `lighting-mix`, `lighting-sprite`, `forward-pass.test.ts`.
3. **Documenti obsoleti §5 e 24 derive `CLAUDE.md`:** chiusura completa su `CLAUDE.md`, `hyperion-masterplan.md:275`, `components.rs`, `ring_buffer.rs` (`// SAFETY:`), `forward-pass.ts`, `phase13-optimization-tier3-design.md`, `phase17-light-layer-groups-design.md`, `.claude/agents/claude-md-auditor.md` e `.claude/hooks/*`.
4. **Review formali (`adversarial-review` 2 fasi `Find → Verify` su `185358e..HEAD` + `claude-md-auditor` 13 classi):** correzione TDD di ogni finding confermato.
5. **GPU Live su AMD Phoenix1 (`chrome-devtools-gpu`):** 6 pagine harness (`B/C/A` default e `?physics`), verifica `falloff = 0` su `light-buffer`, cattura nuovo baseline AMD M4 (`capture.js` + `compare.mjs` B/C vs `?physics&bench`).
6. **Nota piattaforma (Opzione 2B, 2026-12-06):** la sola gamba macOS/Safari (`safaridriver` committato, Safari B/C/A, gamba Safari `uber-ab`, ricattura M4 su Apple M2) resta differita alla sessione sul Mac e dichiarata esplicitamente alla chiusura.
