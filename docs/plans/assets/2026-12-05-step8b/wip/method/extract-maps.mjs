// Build maps.json and maps-digest.txt from the step-8b code-maps workflow's journal.
// node extract-maps.mjs <journal.jsonl> <outDir>
import { readFileSync, writeFileSync } from 'node:fs'

const [journal, outDir] = process.argv.slice(2)
const lines = readFileSync(journal, 'utf8').split('\n').filter((l) => l.trim())
const labelOf = new Map()
const results = []
for (const l of lines) {
  let r
  try { r = JSON.parse(l) } catch { continue }
  if (r.type === 'started') labelOf.set(r.agentId, r.label)
  if (r.type === 'result') results.push(r)
}
const maps = []
let critic = null
for (const r of results) {
  const label = labelOf.get(r.agentId) || ''
  if (label.startsWith('map:')) maps.push({ key: label.slice(4), ...r.result })
  else if (label.startsWith('critic:')) critic = r.result
}
const order = ['physics-api', 'bridges', 'rust-physics', 'builds', 'harness', 'docs-history']
maps.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key))
writeFileSync(`${outDir}/maps.json`, JSON.stringify({ maps, critic }, null, 1))
const digest = [
  ...maps.map((m) => `### map ${m.key}\n${m.summary}\n(${m.facts.length} facts, ${m.risks.length} risks, ${m.unknowns.length} unknowns)`),
  critic ? `### completeness critic\n${typeof critic === 'string' ? critic : JSON.stringify(critic).slice(0, 12000)}` : '### completeness critic: MISSING',
].join('\n\n')
writeFileSync(`${outDir}/maps-digest.txt`, digest)
console.log(JSON.stringify({ maps: maps.map((m) => m.key), critic: !!critic, mapsBytes: JSON.stringify({ maps, critic }).length, digestBytes: digest.length }))
