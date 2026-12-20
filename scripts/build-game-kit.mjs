#!/usr/bin/env node
/**
 * Builds `@hyperion/game-kit` into `packages/game-kit/dist/` as publishable ESM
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
const PKG_ROOT = resolve(REPO_ROOT, 'packages/game-kit');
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
  parsers: resolve(PKG_ROOT, 'src/parsers/index.ts'),
  animation: resolve(PKG_ROOT, 'src/animation/index.ts'),
  tilemap: resolve(PKG_ROOT, 'src/tilemap/index.ts'),
  timing: resolve(PKG_ROOT, 'src/timing/index.ts'),
  camera: resolve(PKG_ROOT, 'src/camera/index.ts'),
  skeleton: resolve(PKG_ROOT, 'src/skeleton/index.ts'),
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

// Generate .d.ts & .d.ts.map strictly against hyperion-engine public types
const tscBin = join(TS_ROOT, 'node_modules/typescript/bin/tsc');
execFileSync(process.execPath, [tscBin, '-p', resolve(PKG_ROOT, 'tsconfig.json')], {
  cwd: PKG_ROOT,
  stdio: 'inherit',
});

let totalBytes = 0;
for (const name of Object.keys(entryPoints)) {
  const file = join(DIST_DIR, `${name}.js`);
  totalBytes += statSync(file).size;
}
console.log(`@hyperion/game-kit dist built cleanly (${Object.keys(entryPoints).length} entrypoints, entry bytes=${totalBytes}B)`);
