#!/usr/bin/env node
/**
 * Consumer pack-smoke test & Naga WGSL validation for `@hyperion/canvas-kit`.
 */
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const TS_ROOT = resolve(REPO_ROOT, 'ts');
const PKG_ROOT = resolve(REPO_ROOT, 'packages/canvas-kit');
const isWin = process.platform === 'win32';
const npmCmd = isWin ? 'npm.cmd' : 'npm';

const SUBPATHS = ['viewport', 'grid', 'marquee', 'gizmo', 'history', 'crdt', 'export'];

function runNpm(args, opts = {}) {
  return execFileSync(npmCmd, args, { shell: isWin, ...opts });
}

function packTarball(cwd, dest) {
  const out = runNpm(['pack', '--silent', '--pack-destination', dest], {
    encoding: 'utf8',
    cwd,
  }).trim();
  const tgzName = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).at(-1);
  if (!tgzName || !tgzName.endsWith('.tgz')) {
    throw new Error(`Unexpected npm pack output from ${cwd}: ${out}`);
  }
  return resolve(dest, tgzName);
}

function linkNodeModules(srcDir, dstDir) {
  mkdirSync(dstDir, { recursive: true });
  const linkType = isWin ? 'junction' : 'dir';
  for (const entry of readdirSync(srcDir)) {
    if (entry === '.vite' || entry === 'hyperion-engine' || entry === '@hyperion') continue;
    const dst = join(dstDir, entry);
    if (existsSync(dst)) continue;
    symlinkSync(join(srcDir, entry), dst, linkType);
  }
}

const tmpRoot = mkdtempSync(join(tmpdir(), 'hyperion-canvas-kit-smoke-'));
try {
  // 1. Validate package.json invariants
  const pkgJson = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8'));
  const depKeys = Object.keys(pkgJson.dependencies ?? {});
  if (depKeys.length > 0) {
    throw new Error(`@hyperion/canvas-kit must have zero runtime dependencies, found: ${depKeys.join(', ')}`);
  }
  if (!pkgJson.peerDependencies?.['hyperion-engine']) {
    throw new Error('@hyperion/canvas-kit must declare hyperion-engine in peerDependencies');
  }

  // 2. Pack both tarballs
  const engineTgz = packTarball(TS_ROOT, tmpRoot);
  const kitTgz = packTarball(PKG_ROOT, tmpRoot);

  // 3. Unpack into fresh consumer app using POSIX relative paths for `tar -C`
  const consumerDir = join(tmpRoot, 'consumer');
  mkdirSync(join(consumerDir, 'src'), { recursive: true });
  linkNodeModules(join(TS_ROOT, 'node_modules'), join(consumerDir, 'node_modules'));

  const engineDir = join(consumerDir, 'node_modules/hyperion-engine');
  mkdirSync(engineDir, { recursive: true });
  execFileSync('tar', ['-xzf', basename(engineTgz), '--strip-components=1', '-C', relative(tmpRoot, engineDir).replace(/\\/g, '/')], { cwd: tmpRoot });

  const kitDir = join(consumerDir, 'node_modules/@hyperion/canvas-kit');
  mkdirSync(kitDir, { recursive: true });
  execFileSync('tar', ['-xzf', basename(kitTgz), '--strip-components=1', '-C', relative(tmpRoot, kitDir).replace(/\\/g, '/')], { cwd: tmpRoot });

  // 4. Verify no source/test leak & check ESM syntax
  if (existsSync(join(kitDir, 'src'))) {
    throw new Error('Tarball leak: src/ must not be packaged in @hyperion/canvas-kit');
  }
  const distFiles = readdirSync(join(kitDir, 'dist'));
  for (const name of ['index', ...SUBPATHS]) {
    const jsFile = join(kitDir, 'dist', `${name}.js`);
    if (!existsSync(jsFile)) {
      throw new Error(`Missing dist/${name}.js in @hyperion/canvas-kit tarball`);
    }
    execFileSync(process.execPath, ['--check', jsFile], { stdio: 'pipe' });
  }

  // 5. Strict TS consumer check across all 8 entrypoints
  writeFileSync(join(consumerDir, 'package.json'), JSON.stringify({ name: 'canvas-kit-smoke', private: true, type: 'module' }, null, 2));
  writeFileSync(
    join(consumerDir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        lib: ['ES2022', 'DOM', 'DOM.Iterable', 'ESNext.Disposable'],
        module: 'ESNext',
        moduleResolution: 'bundler',
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        isolatedModules: true,
      },
      include: ['src'],
    }, null, 2),
  );
  writeFileSync(
    join(consumerDir, 'vite.config.mjs'),
    `import { defineConfig } from 'vite';
import { hyperionVite } from 'hyperion-engine/asset-pipeline';
export default defineConfig({ plugins: [hyperionVite()] });
`,
  );
  writeFileSync(join(consumerDir, 'index.html'), '<!doctype html><html><body><script type="module" src="/src/main.ts"></script></body></html>');
  writeFileSync(
    join(consumerDir, 'src/main.ts'),
    `import { Hyperion } from 'hyperion-engine';
import * as CanvasKit from '@hyperion/canvas-kit';
import { InfiniteViewportController } from '@hyperion/canvas-kit/viewport';
import { InfiniteGrid, INFINITE_GRID_WGSL, computeAdaptiveGridStep, createInfiniteGridPlugin } from '@hyperion/canvas-kit/grid';
import { MarqueeSelectionController } from '@hyperion/canvas-kit/marquee';
import { TransformGizmoController, computeSmartGuides, createEngineTransformAdapter } from '@hyperion/canvas-kit/gizmo';
import { CommandHistory, createTransformHistoryCommand } from '@hyperion/canvas-kit/history';
import { CanvasDocument, MemoryCrdtAdapter, createYjsAdapter, createLoroAdapter, BroadcastChannelTransport, CrdtBridge, createCrdtPlugin } from '@hyperion/canvas-kit/crdt';
import { exportSceneToSvg, exportSceneToPdf, exportSceneToPng, exportCanvasToPng, encodeRgbaToPng } from '@hyperion/canvas-kit/export';

export {
  Hyperion,
  CanvasKit,
  InfiniteViewportController,
  InfiniteGrid,
  INFINITE_GRID_WGSL,
  computeAdaptiveGridStep,
  createInfiniteGridPlugin,
  MarqueeSelectionController,
  TransformGizmoController,
  computeSmartGuides,
  createEngineTransformAdapter,
  CommandHistory,
  createTransformHistoryCommand,
  CanvasDocument,
  MemoryCrdtAdapter,
  createYjsAdapter,
  createLoroAdapter,
  BroadcastChannelTransport,
  CrdtBridge,
  createCrdtPlugin,
  exportSceneToSvg,
  exportSceneToPdf,
  exportSceneToPng,
  exportCanvasToPng,
  encodeRgbaToPng,
};
`,
  );

  execFileSync(process.execPath, [join(TS_ROOT, 'node_modules/typescript/bin/tsc'), '--noEmit'], {
    cwd: consumerDir,
    stdio: 'pipe',
  });

  // 6. Vite browser build
  execFileSync(process.execPath, [join(TS_ROOT, 'node_modules/vite/bin/vite.js'), 'build'], {
    cwd: consumerDir,
    stdio: 'pipe',
  });

  // 7. Naga WGSL validation of INFINITE_GRID_WGSL composed with engine prelude + quad
  const gridMod = await import(pathToFileURL(join(kitDir, 'dist/grid.js')).href);
  const engineMod = await import(pathToFileURL(join(engineDir, 'dist-lib/node/index.js')).href);
  const prelude = readFileSync(join(TS_ROOT, 'src/shaders/primitives/prelude.wgsl'), 'utf8');
  const quad = readFileSync(join(TS_ROOT, 'src/shaders/primitives/quad.wgsl'), 'utf8');
  const composed = engineMod.composeMaterialShader(prelude, quad, gridMod.INFINITE_GRID_WGSL);
  const wgslDir = join(tmpRoot, 'wgsl');
  mkdirSync(wgslDir, { recursive: true });
  writeFileSync(join(wgslDir, 'infinite-grid-material.wgsl'), composed);
  execFileSync(process.execPath, [resolve(REPO_ROOT, 'scripts/validate-wgsl-naga.mjs'), wgslDir], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
  });

  console.log(JSON.stringify({
    ok: true,
    entrypoints: ['index', ...SUBPATHS],
    distFiles: distFiles.length,
    tarballBytes: readFileSync(kitTgz).byteLength,
    nagaWgsl: 'infinite-grid-material.wgsl valid',
  }, null, 2));
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
