# AGENTS.md: Hyperion Engine

Hyperion is a web game engine. The simulation is Rust compiled to WASM (`crates/hyperion-core`: `HyperionStore` GPU-native dense SoA, with Rapier2D behind the `physics-2d` feature). Browser integration and WebGPU rendering are TypeScript (`ts/`). The engine runs in three execution modes, A, B and C.

`CLAUDE.md` is the project's knowledge base: architecture, every build and test command, and the gotchas. It was written for Claude Code; the handoff maps its Claude Code tooling to Antigravity.

## First session

1. **Read the handoff:** `docs/handoff/2026-12-05-antigravity-handoff.md` (Italian). Done when you can say which round step is in progress, its state, and the next action.
2. **Read `CLAUDE.md` once, end to end, before touching code.** Each bullet of its Gotchas section records a trap that has already cost a debugging session. Done when you know where Build & Test Commands, Architecture and Gotchas are, and can tell which of its sections describe Claude Code tooling.
3. **Prove the base:** `git status` clean on `master`, then `scripts/preflight.sh`. Done when it ends green and its test counts match `CLAUDE.md` (Build & Test Commands; how to read them in preflight's output: handoff §2.1). A command that fails with `Operation not permitted` on `target/`, `ts/node_modules/` or `ts/wasm*/` has hit Antigravity's terminal sandbox (handoff §1.7): ask the owner to run it outside the sandbox, and keep `.gitignore` as it is.

## The owner's working rules

- **Language.** Reply to the owner in Italian. Write in Italian the commit messages (after an English conventional prefix such as `fix(8b): …`) and the designs, plans, briefs and handoffs under `docs/`. Write in English the code, comments, `CLAUDE.md`, this file, skills, agents, hooks and the memory copy in `docs/handoff/claude-memory/`. A document already in English stays in English.
- **Commit trailers.** The plans' commit commands end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`, Claude Code's attribution. Write your own commits without that line.
- **Authority.** `hyperion-masterplan.md` is the authority. When the work departs from it, say so plainly, and list every deviation first in the report to the owner.
- **Verify before asserting.** Check every claim against the source or a run before you write it down or act on it: a `file:line`, a count, a behaviour, or a premise of the owner. Report what you measured, with the command, and say what you did not check.
- **Discrepancies.** Report them, even when the wrong premise is the owner's own; never work around one silently.
- **Test first.** Write the failing test first and show its RED output. Then write the code (GREEN), and give a mutation argument: why the test fails on the defect it names.
- **Round autonomy.** The open-items round is `docs/plans/2026-09-27-open-items-round-plan.md`.
  - Each step is a feature branch. After `scripts/preflight.sh --full` and the branch review (handoff §2.5), merge it into `master` with `--no-ff` and push, without asking.
  - The design sub-decisions inside a step are yours. Write the options, pros, cons and the reason in the round plan §2, and choose the best product quality, not the cheapest option.
  - Ask the owner before deciding what the round plan reserves to them, anything outside the round, and any action outside the round's established practice that is hard to reverse or faces outward: a force push, a history rewrite of a pushed branch, deleting branches or data.
  - **Push.** On this Mac `git push` has repeatedly hung or failed on the osxkeychain credential helper; the owner pushed `b60ba08` by hand. Give a push two minutes. If it has not finished, stop it, keep the commits local, and ask the owner to push. Leave the git credential configuration as it is.
- **Validation.** `scripts/preflight.sh` is the single definition of "validated"; run it before every commit to this repository. A prototype commit in a step's throwaway clone follows that step's wip README instead (for 8b: vitest with `--no-cache`). The Claude Code hooks in `.claude/hooks/`, which guarded edits and commits, do not run under Antigravity; the handoff lists which of their checks to run by hand.
- **Durable knowledge lives in the repository.** Facts about the code go in `CLAUDE.md`, decisions and found items in the round plan, a step's state in its plan and its `docs/plans/assets/` folder. The next tool or agent reads only the repository.

## Two traps to keep in mind every turn

- `ts/wasm/` and `ts/wasm-physics/` are build outputs. Regenerate them with `npm --prefix ts run build:wasm` and `npm --prefix ts run build:wasm:physics`.
- Run npm from the repo root with `--prefix`: `npm --prefix ts test`, `npx --prefix ts vitest run --root ts src/<file>.test.ts`. The repository root has no `package.json`.

## Where things are

| Need | Look in |
|---|---|
| Current state, next action, how to resume, the tooling map | `docs/handoff/2026-12-05-antigravity-handoff.md` |
| The round: decisions (§2), exit criteria (§3), items found along the way (§4) | `docs/plans/2026-09-27-open-items-round-plan.md` |
| Step 8b, in progress | `docs/plans/assets/2026-12-05-step8b/wip/README.md` |
| Procedures: validate, build WASM, GPU check, new command, new primitive, phase start and close | `.claude/skills/*/SKILL.md` (loaded as skills through `.agents/skills.json`) |
| Review checklists: protocol sync, WGSL, render passes, physics integration, harness checks, CLAUDE.md drift | `.claude/agents/*.md` (give one to a subagent as its brief) |
| Phase designs and plans; GPU evidence | `docs/plans/`, `docs/plans/assets/` |
