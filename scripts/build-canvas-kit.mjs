#!/usr/bin/env node
/**
 * Builds `@hyperion/canvas-kit` into `packages/canvas-kit/dist/` as publishable ESM
 * entrypoints with sourcemaps and TypeScript declarations compiled strictly
 * against `hyperion-engine`'s public `dist-lib/types/` surface.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, rmSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const TS_ROOT = resolve(REPO_ROOT, 'ts');
const PKG_ROOT = resolve(REPO_ROOT, 'packages/canvas-kit');
const DIST_DIR = resolve(PKG_ROOT, 'dist');

if (!existsSync(resolve(TS_ROOT, 'dist-lib/types/index.d.ts'))) {
  throw new Error('ts/dist-lib/types/index.d.ts not found — run `npm --prefix ts run build:lib` first');
}

const esbuildPath = join(TS_ROOT, 'node_modules/esbuild/lib/main.js');
const esbuild = await import(pathToFileURL(esbuildPath).href);

rmSync(DIST_DIR, { recursive: true, force: true });
mkdirSync(DIST_DIR, { recursive: true });

const entryPoints = {
  index: resolve(PKG_ROOT, 'src/index.ts'),
  viewport: resolve(PKG_ROOT, 'src/viewport/index.ts'),
  grid: resolve(PKG_ROOT, 'src/grid/index.ts'),
  marquee: resolve(PKG_ROOT, 'src/marquee/index.ts'),
  gizmo: resolve(PKG_ROOT, 'src/gizmo/index.ts'),
  history: resolve(PKG_ROOT, 'src/history/index.ts'),
  crdt: resolve(PKG_ROOT, 'src/crdt/index.ts'),
  export: resolve(PKG_ROOT, 'src/export/index.ts'),
};

await esbuild.build({
  entryPoints,
  outdir: DIST_DIR,
  bundle: true,
  splitting: true,
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  sourcemap: true,
  external: ['hyperion-engine', 'hyperion-engine/*'],
  chunkNames: 'chunks/[name]-[hash]',
  logLevel: 'info',
});

const tscBin = join(TS_ROOT, 'node_modules/typescript/bin/tsc');
execFileSync(process.execPath, [tscBin, '-p', resolve(PKG_ROOT, 'tsconfig.json')], {
  cwd: PKG_ROOT,
  stdio: 'inherit',
});

let totalBytes = 0;
for (const name of Object.keys(entryPoints)) {
  totalBytes += statSync(join(DIST_DIR, `${name}.js`)).size;
}
console.log(`@hyperion/canvas-kit dist built cleanly (${Object.keys(entryPoints).length} entrypoints, entry bytes=${totalBytes}B)`);
