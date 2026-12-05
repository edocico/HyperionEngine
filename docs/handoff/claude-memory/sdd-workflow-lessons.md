---
name: sdd-workflow-lessons
description: "Lessons from driving superpowers:subagent-driven-development through Workflow scripts (steps 6-7): report files, scriptPath vs script, verifier checklists, improvising GPU runners, Mode A canvas, git restore, fix-wave convergence, two-seat final review"
metadata:
  node_type: memory
  type: feedback
  originSessionId: 2ef53b3c-133d-4e10-84f7-d3d84a6c6b56
  modified: 2026-10-06T22:24:07.741Z
---

When the SDD loop (implementer → review → fix rounds) runs inside Workflow scripts, as in round step 6, three things went wrong once each on 2026-10-06:

1. **Workflow subagents cannot Write report files.** The harness refuses the write with "Subagents should return findings as text, not write report files". One implementer lost its report that way. Briefs must ask for the full report in a field of the structured output (`report`). The controller then persists it into the SDD workspace, e.g. `task-N-report.md`. Evidence files are not affected: JSON through chrome-devtools `filePath`, or node scripts.
2. **Never pass `scriptPath` together with `script` to the Workflow tool.** `scriptPath` takes precedence. The tool silently re-ran an OLD script, the previous residual-fix round, with a stale base and brief. It was stopped within seconds, before its agent changed anything. Pass a new script inline with `script` only, and use `scriptPath` only to re-run that exact file.
3. **A controller heuristic in a verifier's checklist is not a plan criterion.** The checklist said "GPU within about 0.03 of the CPU model". The verifier then marked a leg FAIL although every plan expectation held. Label such tolerances as "report, do not gate", or keep them out of the expectation list.

**Why:** each of these cost a round trip, or could have corrupted the branch. The user runs long autonomous rounds and reviews the result afterwards.
**How to apply:** for every Workflow-driven SDD loop:
- ask for reports in the structured output;
- launch new scripts inline only;
- give verifiers only the plan's expectations as gates.

Round step 7 (2026-10-10) added five more:
4. **A gpu-leg runner improvises.** In leg 9a it ran its own `fetch(…, {cache: 'only-if-cached'})` probes of Vite's 304s after the data was written, and their `ERR_CACHE_MISS` errors failed the console expectation. Put in every leg's `context`: 'run no evaluate_script, fetch or curl the steps do not give; a suspicion goes into anomalies', and say that Vite's 304s under `ignoreCache` are expected (weak ETag over the code).
5. **Expectations about Mode A pages:** the canvas element reads 300 × 150 until the render worker presents a frame (an empty `?bench` world presents none). Never gate a Mode A page on its canvas size before a frame (now in the gpu-check skill §7).
6. **To run an older `ts/src` exactly, use `git restore --source=<rev> --staged --worktree -- ts/src`**, then `--source=HEAD` to come back: `git checkout <rev> -- ts/src` leaves the files added since in place.
7. **Fix waves converge only by ruling.** Each review of a minor fix found smaller minors (8f1-8f3 → 8f4 → 8f5 → 8f6). Split a big wave into focused `sdd-tasks` tasks (string ids like '8f1' work), and before the GPU verification rule that only a Critical or Important reopens code; park the rest for the next step.
8. **The final whole-branch review as two seats** (code and plan with the code-reviewer template; docs against the committed evidence, re-deriving the exit criterion clause by clause) found 14 doc and traceability minors that every code-focused review had missed. Commit the evidence the docs cite (leg verdicts, measurement harnesses), with local paths replaced by placeholders.

Round step 8's plan writing (2026-10-14) added four:
9. **A plan past ~250 KB cannot travel in one agent's structured output.** The step-8 reviser hit the output limit at ~370 KB, wrote the plan to a scratch file and returned a pointer; the workflow then applied its 25 confirmed critic pairs to the pointer, i.e. to nothing, and the dry run executed the pre-fix file. Have big-plan revisers write to a named scratch file from the start, pass that PATH to critics and dry runs, and apply pairs offline (the session's `assemble-plan*.mjs` pattern: unique old_text only, everything else reported), then re-verify any code a pair changed in the mirror.
10. **Never `ln -s` into a mirror whose base already tracks the link.** A clone or `git archive` of a tree that tracks `ts/node_modules` as a symlink already has it; a second `ln -s` follows it and created `ts/node_modules/node_modules -> ts/node_modules` inside the REAL repo (found and removed 2026-10-14).
11. **Run vitest in a mirror with `--no-cache`:** through the node_modules symlink it rewrites the real repo's `.vite/vitest/.../results.json`.
12. **A plan-writing workflow can take the owner's delegated sub-decisions too:** three lenses per fork (user quality, engine consistency, cost/risk) plus a judge that verifies the disputed claims in the code gave evidence-backed choices (models, mirror clones, naga runs); record them with pros/cons in the round plan section 2 in the same commit as the plan.

**Saved, generalized versions since 2026-10-09:** `.claude/workflows/sdd-tasks.js` (the loop of steps 6-7, args instead of step text; it already asks for reports in the structured output) and `.claude/workflows/gpu-leg.js` (one GPU leg + an independent verifier; `pass` only when both agree; the leg touches a freshness marker first). Run them by name (`Workflow({name: 'sdd-tasks', args})`), not from per-step copies in the SDD workspace.

Related: [[open-items-round-2026-09-27]], [[mac-sleep-kills-agents]].
