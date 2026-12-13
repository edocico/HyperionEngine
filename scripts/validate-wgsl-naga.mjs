// Validate every .wgsl file of one or more directories with naga, the WGSL
// front-end Firefox uses (Phase 5b, spec §7.3.2).
//
//   node scripts/validate-wgsl-naga.mjs [--skip=<filename>] <dir> [dir2 ...]
//
// The composed primitive modules (and preprocessed cull-atomic.wgsl) exist only
// as TypeScript output, so a vitest file writes them first:
//
//   D="$(mktemp -d)"
//   DUMP_WGSL_DIR="$D" npx --prefix ts vitest run --root ts src/render/dump-composed-wgsl.test.ts
//   node scripts/validate-wgsl-naga.mjs --skip=cull.wgsl ts/src/shaders "$D"
//
// naga comes from `cargo install naga-cli --locked` (the `diagnostic`
// directive the uber module starts with needs naga 23 or later). With an
// input file and no output file, naga parses and validates it: exit status 0
// and "Validation successful" when it is valid, non-zero with the error
// otherwise.
//
// Exit status: 0 when every file validates, 1 when any does not, 2 on a
// usage problem (no directory, no .wgsl file, naga not installed).
import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const dirs = [];
const skips = new Set();
for (const arg of process.argv.slice(2)) {
  if (arg.startsWith('--skip=')) {
    skips.add(arg.slice('--skip='.length));
  } else {
    dirs.push(arg);
  }
}

if (dirs.length === 0) {
  console.error('usage: node scripts/validate-wgsl-naga.mjs [--skip=<file>] <dir> [dir2 ...]');
  process.exit(2);
}

const targets = [];
for (const dir of dirs) {
  const root = resolve(dir);
  const files = readdirSync(root)
    .filter((f) => f.endsWith('.wgsl') && !skips.has(f))
    .sort();
  for (const file of files) {
    targets.push({ label: `${dir}/${file}`, path: join(root, file) });
  }
}

if (targets.length === 0) {
  console.error(`no .wgsl file in ${dirs.join(', ')}`);
  process.exit(2);
}

let failed = 0;
for (const target of targets) {
  const run = spawnSync('naga', [target.path], { encoding: 'utf8' });
  if (run.error) {
    console.error(`cannot run naga (${run.error.message}): cargo install naga-cli --locked`);
    process.exit(2);
  }
  const ok = run.status === 0;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${target.label}`);
  if (!ok) {
    failed++;
    const output = `${run.stdout}${run.stderr}`.trim();
    console.log(output.split('\n').map((line) => `     ${line}`).join('\n'));
  }
}
console.log(`${targets.length - failed}/${targets.length} valid (naga)`);
process.exit(failed === 0 ? 0 : 1);
