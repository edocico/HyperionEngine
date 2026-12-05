// Build the step-8b decisions file from the decision panel's journal.
// node build-decisions.mjs <journal.jsonl> <out.md> [rulings.md] [verdicts.json]
// The judges' verdicts (labels judge:<key>) in q1..q5 order, then the coherence critic,
// then the controller's rulings on it (a Markdown file written by the controller), if given.
import { readFileSync, writeFileSync, existsSync } from 'node:fs'

const [journal, out, rulings, verdictsOut] = process.argv.slice(2)
const TITLES = {
  'q1-query-shape': '(1) The shape of physics queries and per-entity state in Modes A and B, and how events travel there',
  'q2-physics-build': '(2) How an app and the harness get the physics build',
  'q3-handle-generation': '(3) Whether the fix of collider_handle_to_entity, which ignores the generation (crates/hyperion-core/src/physics.rs around 471-474), goes into this step, and in what form',
  'q4-event-scope': '(4) The scope of what the wired physics delivers: kinematic pairs, contact-force volume, gravity/scale configuration, callback robustness',
  'q5-harness-and-tests': '(5) The harness check on the physics build and the wiring tests in every mode',
}
const ORDER = Object.keys(TITLES)
const labelOf = new Map()
const judges = new Map()
let coherence = null
for (const l of readFileSync(journal, 'utf8').split('\n')) {
  if (!l.trim()) continue
  let r
  try { r = JSON.parse(l) } catch { continue }
  if (r.type === 'started') labelOf.set(r.agentId, r.label)
  if (r.type !== 'result' || !r.result) continue
  const label = labelOf.get(r.agentId) || ''
  if (label.startsWith('judge:')) judges.set(label.slice(6), r.result)
  if (label === 'coherence') coherence = r.result
}
const missing = ORDER.filter((k) => !judges.has(k))
if (missing.length) console.error('MISSING judges: ' + missing.join(', '))
if (!coherence) console.error('MISSING coherence')

const list = (xs) => xs.map((x) => `- ${x}`).join('\n')
const parts = [
  '# Passo 8b — le decisioni del controller (pannello `wf_8a4584d0-dca`, delega del proprietario)',
  '',
  'Five decisions, each judged by one judge over three lenses (product quality, correctness and determinism, cost and risk), then one coherence critic over all five. The controller\'s rulings on the critic come FIRST below: they are binding and OVERRIDE the verdicts where they differ, and they end with the final Italian record for the round plan §2 (Task 0, Step 0), which supersedes the judges\' own Italian records (left out of this file). Then the five verdicts, then the coherence critic, kept as evidence for the rulings.',
  '',
]
const haveRulings = rulings && existsSync(rulings)
if (haveRulings) parts.push('## The controller\'s rulings on the coherence critic (BINDING; they override the verdicts below)', '', readFileSync(rulings, 'utf8').trim(), '')
for (const k of ORDER) {
  const j = judges.get(k)
  parts.push(`## ${k}: ${TITLES[k]}`, '')
  if (!j) { parts.push('**MISSING VERDICT**', ''); continue }
  parts.push(`**Decision:** ${j.decision}`, '', `**Chosen:** ${j.chosen}`, '', '### Options as weighed', '')
  for (const o of j.options) {
    parts.push(`- **${o.option}** — ${o.description}`)
    if (o.pros.length) parts.push(`  - Pros: ${o.pros.join(' · ')}`)
    if (o.cons.length) parts.push(`  - Cons: ${o.cons.join(' · ')}`)
  }
  parts.push('', '### Sub-decisions', '')
  for (const s of j.subDecisions) parts.push(`- **${s.question}** → ${s.chosen} (why: ${s.why})`)
  parts.push('', '### Reasoning', '', j.reasoning, '', '### Design notes for the plan', '', list(j.designNotes), '', '### Revisit if', '', list(j.revisitIf), '')
  if (!haveRulings) parts.push('### Record for the round plan §2 (Italian)', '', j.recordIt, '')
}
parts.push(haveRulings ? '## Coherence critic (evidence; every problem is resolved by a ruling above)' : '## Coherence critic', '')
if (coherence) {
  parts.push(`**Verdict:** ${coherence.verdict}`, '', '### Problems', '')
  for (const p of coherence.problems) parts.push(`- **[${p.decision}]** ${p.problem}\n  - Evidence: ${p.evidence}\n  - Suggested change: ${p.change}`)
  parts.push('', '### Undecided', '', coherence.undecided.length ? list(coherence.undecided) : '(none)', '')
} else parts.push('**MISSING**', '')
writeFileSync(out, parts.join('\n'))
if (verdictsOut) writeFileSync(verdictsOut, JSON.stringify({ judges: Object.fromEntries(judges), coherence }, null, 1))
console.log(JSON.stringify({ judges: [...judges.keys()], coherence: !!coherence, bytes: parts.join('\n').length }))
