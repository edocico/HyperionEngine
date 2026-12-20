#!/usr/bin/env node
/**
 * Consumer pack-smoke test for `@hyperion/game-kit`.
 *
 * Packs both `hyperion-engine` and `@hyperion/game-kit`, unpacks them into a
 * fresh temp directory, validates package.json invariants (zero runtime deps,
 * clean tarball contents), runs `node --check` on every ESM entrypoint, runs
 * strict `tsc --noEmit` on a consumer TS file importing all 7 entrypoints, and
 * executes a production Vite browser build.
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
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const TS_ROOT = resolve(REPO_ROOT, 'ts');
const PKG_ROOT = resolve(REPO_ROOT, 'packages/game-kit');
const isWin = process.platform === 'win32';
const npmCmd = isWin ? 'npm.cmd' : 'npm';

const SUBPATHS = ['parsers', 'animation', 'tilemap', 'timing', 'camera', 'skeleton'];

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

const tmpRoot = mkdtempSync(join(tmpdir(), 'hyperion-game-kit-smoke-'));
try {
  // 1. Validate package.json invariants
  const pkgJson = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8'));
  const depKeys = Object.keys(pkgJson.dependencies ?? {});
  if (depKeys.length > 0) {
    throw new Error(`@hyperion/game-kit must have zero runtime dependencies, found: ${depKeys.join(', ')}`);
  }
  if (!pkgJson.peerDependencies?.['hyperion-engine']) {
    throw new Error('@hyperion/game-kit must declare hyperion-engine in peerDependencies');
  }

  // 2. Pack both tarballs
  const engineTgz = packTarball(TS_ROOT, tmpRoot);
  const kitTgz = packTarball(PKG_ROOT, tmpRoot);

  // 3. Unpack into fresh consumer app
  const consumerDir = join(tmpRoot, 'consumer');
  mkdirSync(join(consumerDir, 'src'), { recursive: true });
  linkNodeModules(join(TS_ROOT, 'node_modules'), join(consumerDir, 'node_modules'));

  const engineDir = join(consumerDir, 'node_modules/hyperion-engine');
  mkdirSync(engineDir, { recursive: true });
  execFileSync('tar', ['-xzf', basename(engineTgz), '--strip-components=1', '-C', relative(tmpRoot, engineDir).replace(/\\/g, '/')], { cwd: tmpRoot });

  const kitDir = join(consumerDir, 'node_modules/@hyperion/game-kit');
  mkdirSync(kitDir, { recursive: true });
  execFileSync('tar', ['-xzf', basename(kitTgz), '--strip-components=1', '-C', relative(tmpRoot, kitDir).replace(/\\/g, '/')], { cwd: tmpRoot });

  // 4. Verify no test or source files leaked into the tarball
  if (existsSync(join(kitDir, 'src'))) {
    throw new Error('Tarball leak: src/ must not be packaged in @hyperion/game-kit');
  }
  const distFiles = readdirSync(join(kitDir, 'dist'));
  for (const name of ['index', ...SUBPATHS]) {
    const jsFile = join(kitDir, 'dist', `${name}.js`);
    if (!existsSync(jsFile)) {
      throw new Error(`Missing dist/${name}.js in @hyperion/game-kit tarball`);
    }
    execFileSync(process.execPath, ['--check', jsFile], { stdio: 'pipe' });
  }

  // 5. Strict TS consumer check across all 7 entrypoints
  writeFileSync(
    join(consumerDir, 'package.json'),
    JSON.stringify({ name: 'game-kit-smoke', private: true, type: 'module' }, null, 2),
  );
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
  writeFileSync(
    join(consumerDir, 'index.html'),
    '<!doctype html><html><body><script type="module" src="/src/main.ts"></script></body></html>',
  );
  writeFileSync(
    join(consumerDir, 'src/main.ts'),
    `import { parseAseprite, parseTexturePacker, parsePixiSpritesheet, parsePhaserAtlas, parseBMFont, bmfontToFontAtlas } from '@hyperion/game-kit/parsers';
import { SpriteAnimator, AnimationStateMachine } from '@hyperion/game-kit/animation';
import { parseTiledMap, parseLDtkProject, ChunkedTilemap, mergeSolidRects, traceGridContours } from '@hyperion/game-kit/tilemap';
import { TweenManager, TimerManager, EASINGS } from '@hyperion/game-kit/timing';
import { CameraController } from '@hyperion/game-kit/camera';
import { Skeleton, SkeletonPose, SkeletonAnimator, SkinnedMesh2D, solveTwoBoneIK, createRibbonSkinnedMesh } from '@hyperion/game-kit/skeleton';
import { Hyperion } from '@hyperion/game-kit';
export {
  Hyperion,
  parseAseprite,
  parseTexturePacker,
  parsePixiSpritesheet,
  parsePhaserAtlas,
  parseBMFont,
  bmfontToFontAtlas,
  SpriteAnimator,
  AnimationStateMachine,
  parseTiledMap,
  parseLDtkProject,
  ChunkedTilemap,
  mergeSolidRects,
  traceGridContours,
  TweenManager,
  TimerManager,
  EASINGS,
  CameraController,
  Skeleton,
  SkeletonPose,
  SkeletonAnimator,
  SkinnedMesh2D,
  solveTwoBoneIK,
  createRibbonSkinnedMesh,
};
`.replace("import { Hyperion } from '@hyperion/game-kit';", "import { Hyperion } from 'hyperion-engine';\nimport * as GameKit from '@hyperion/game-kit';\nexport { GameKit };"),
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

  console.log(JSON.stringify({
    ok: true,
    entrypoints: ['index', ...SUBPATHS],
    distFiles: distFiles.length,
    tarballBytes: readFileSync(kitTgz).byteLength,
  }, null, 2));
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
