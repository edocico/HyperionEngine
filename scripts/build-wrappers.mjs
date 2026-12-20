#!/usr/bin/env node
/**
 * Builds `@hyperion/react`, `@hyperion/svelte`, and `@hyperion/vue` into their
 * respective `dist/` directories (ESM + sourcemaps + `.d.ts` compiled strictly
 * against `ts/dist-lib/types/`).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const TS_ROOT = resolve(REPO_ROOT, 'ts');

if (!existsSync(resolve(TS_ROOT, 'dist-lib/types/index.d.ts'))) {
  throw new Error('ts/dist-lib/types/index.d.ts not found — run `npm --prefix ts run build:lib` first');
}

const esbuild = await import(pathToFileURL(join(TS_ROOT, 'node_modules/esbuild/lib/main.js')).href);
const tscBin = join(TS_ROOT, 'node_modules/typescript/bin/tsc');

const WRAPPERS = [
  { name: 'react', externals: ['hyperion-engine', 'hyperion-engine/*', 'react', 'react-dom'] },
  { name: 'svelte', externals: ['hyperion-engine', 'hyperion-engine/*', 'svelte'] },
  { name: 'vue', externals: ['hyperion-engine', 'hyperion-engine/*', 'vue'] },
];

for (const w of WRAPPERS) {
  const pkgRoot = resolve(REPO_ROOT, 'packages', w.name);
  const distDir = resolve(pkgRoot, 'dist');
  rmSync(distDir, { recursive: true, force: true });
  mkdirSync(distDir, { recursive: true });

  await esbuild.build({
    entryPoints: { index: resolve(pkgRoot, 'src/index.ts') },
    outdir: distDir,
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    sourcemap: true,
    external: w.externals,
    logLevel: 'silent',
  });

  execFileSync(process.execPath, [tscBin, '-p', resolve(pkgRoot, 'tsconfig.json')], {
    cwd: pkgRoot,
    stdio: 'inherit',
  });

  const bytes = statSync(join(distDir, 'index.js')).size;
  console.log(`@hyperion/${w.name} dist built cleanly (${bytes}B)`);
}
