// docs/plans/assets/2026-12-05-step8b/tools/step8b-compare.mjs: the offline
// status gates of the step-8b GPU legs (round step 8b, the PhysicsAPI wired to
// the WASM). Prints JSON; exits 0 equal, 1 different, 2 bad usage or input.
//   node step8b-compare.mjs tabs <run.json> <base.json>
//     Every tab of the base must be in the run, with the same summary line
//     ('N/M passed · K skipped'), the same failed checks and the same pending
//     checks (tab-runner.js's fields). setupMs and timedOut are timings, not
//     statuses: never compared. A tab only the run has (the Physics tab of a
//     ?physics page against a ten-tab base) is listed in extraRun and never
//     compared; a base tab missing from the run fails (missingInRun). The
//     totals of each side (pass, skip, failed, pending, checks), summed from
//     the summary lines, are printed for the leg's totals, never compared.
//     Each file is a harness evidence file ({ tabs: { [label]: ... } }: the
//     step-8 harness-m2-*.json, this step's tab-details.js output) or a bare
//     tab-runner.js result ({ [label]: ... }).
//   node step8b-compare.mjs checks <a.json> <b.json>
//     One tab's checks ({ checks: [{ name, status, detail }] }: tab-details.js
//     and prod-tab.js; the step-8 harness files keep the Lighting tab's under
//     `lighting`): the same names in the same order with the same statuses.
//     Details are not compared: they carry entity ids, which depend on the
//     tabs a page ran before.
import { readFileSync } from 'node:fs';

const tabsOf = (x) => {
  const t = x && typeof x === 'object' && x.tabs && typeof x.tabs === 'object' ? x.tabs : x;
  if (!t || typeof t !== 'object' || Array.isArray(t) || Object.keys(t).length === 0) throw new Error('no tabs object');
  return t;
};
const checksOf = (x) => {
  const c = x?.checks ?? x?.lighting;
  if (!Array.isArray(c) || c.length === 0) throw new Error('no checks array');
  return c.map((k) => ({ name: k?.name ?? null, status: k?.status ?? null }));
};
const pick = (t) => ({ summary: t?.summary ?? null, failed: t?.failed ?? [], pending: t?.pending ?? [] });
// main.ts's summary line: 'P/T passed', then ' · S skipped' and ' · F failed' when non-zero.
const SUMMARY = /^(\d+)\/(\d+) passed(?: · (\d+) skipped)?(?: · (\d+) failed)?$/;
const totalsOf = (tabs) => {
  const t = { pass: 0, skip: 0, failed: 0, pending: 0, checks: 0, unparsed: [] };
  for (const [label, tab] of Object.entries(tabs)) {
    const m = SUMMARY.exec(String(tab?.summary ?? ''));
    if (!m) { t.unparsed.push(label); continue; }
    const [p, n, s, f] = [m[1], m[2], m[3] ?? '0', m[4] ?? '0'].map(Number);
    Object.assign(t, { pass: t.pass + p, skip: t.skip + s, failed: t.failed + f, pending: t.pending + n - p - s - f, checks: t.checks + n });
  }
  return t;
};
const [command, fileA, fileB, ...rest] = process.argv.slice(2);
let out;
try {
  if (!['tabs', 'checks'].includes(command) || !fileA || !fileB || rest.length > 0) throw new Error('usage: tabs <run.json> <base.json> | checks <a.json> <b.json>');
  const [a, b] = [fileA, fileB].map((f) => JSON.parse(readFileSync(f, 'utf8')));
  if (command === 'tabs') {
    const [run, base] = [tabsOf(a), tabsOf(b)];
    const missingInRun = Object.keys(base).filter((label) => !(label in run));
    const extraRun = Object.keys(run).filter((label) => !(label in base));
    const tabs = Object.keys(base).filter((label) => label in run).map((label) => {
      const r = pick(run[label]), s = pick(base[label]);
      const diffs = ['summary', 'failed', 'pending'].filter((k) => JSON.stringify(r[k]) !== JSON.stringify(s[k]));
      return { label, ok: diffs.length === 0, diffs, run: r, base: s };
    });
    out = { ok: missingInRun.length === 0 && tabs.every((t) => t.ok), compared: tabs.length, missingInRun, extraRun, totals: { run: totalsOf(run), base: totalsOf(base) }, tabs };
  } else {
    const [ca, cb] = [checksOf(a), checksOf(b)];
    const n = Math.max(ca.length, cb.length);
    const rows = Array.from({ length: n }, (_, i) => ({ i, a: ca[i] ?? null, b: cb[i] ?? null }))
      .map((r) => ({ ...r, ok: r.a !== null && r.b !== null && r.a.name === r.b.name && r.a.status === r.b.status }));
    out = { ok: rows.every((r) => r.ok), compared: n, differ: rows.filter((r) => !r.ok) };
  }
} catch (err) {
  console.error(`step8b-compare: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(2);
}
console.log(JSON.stringify(out, null, 2));
process.exitCode = out.ok ? 0 : 1;
