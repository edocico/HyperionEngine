// Apply a plan-writing workflow's confirmed critic pairs to the assembled plan, offline (lesson 9).
// node apply-pairs.mjs <plan.md> <pairs.json> <out.md> [--severity critical,important,minor]
// pairs.json: an array of {id, severity, oldText, newText} (the workflow's `confirmed`).
// Each pair is applied only when its oldText occurs exactly once in the text as it stands at that point;
// every other pair is reported and left out. Nothing is written when no pair applies.
import { readFileSync, writeFileSync } from 'node:fs'

const [planPath, pairsPath, outPath] = process.argv.slice(2)
if (!planPath || !pairsPath || !outPath) {
  console.error('usage: node apply-pairs.mjs <plan.md> <pairs.json> <out.md> [--severity a,b]')
  process.exit(2)
}
const sevArg = process.argv.indexOf('--severity')
const allowed = sevArg > 0 ? new Set(process.argv[sevArg + 1].split(',')) : null
let text = readFileSync(planPath, 'utf8')
const pairs = JSON.parse(readFileSync(pairsPath, 'utf8'))
const applied = []
const skipped = []
for (const p of pairs) {
  if (allowed && !allowed.has(p.severity)) {
    skipped.push({ id: p.id, why: `severity ${p.severity} not selected` })
    continue
  }
  if (!p.oldText) {
    skipped.push({ id: p.id, why: 'empty oldText' })
    continue
  }
  const n = text.split(p.oldText).length - 1
  if (n !== 1) {
    skipped.push({ id: p.id, why: `oldText found ${n} times` })
    continue
  }
  text = text.replace(p.oldText, () => p.newText)
  applied.push(p.id)
}
console.log(JSON.stringify({ applied, skipped }, null, 2))
if (applied.length) {
  writeFileSync(outPath, text)
  console.log(`wrote ${outPath}: ${applied.length} applied, ${skipped.length} skipped`)
} else {
  console.log('nothing applied, nothing written')
}
