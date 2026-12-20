#!/usr/bin/env node
/**
 * Full 6-bundler + standalone examples smoke test against the packed `hyperion-engine-*.tgz` (C11.4).
 *
 * Installs external bundler devDependencies (webpack, webpack-cli, next, react, react-dom,
 * @rollup/plugin-node-resolve) into a gitignored cache under `target/bundler-smoke-cache` so
 * `ts/package.json` stays lean with zero extra runtime or dev dependencies.
 *
 * Verifies:
 * 1. Vite 6 (with `hyperionVite()`)
 * 2. Webpack 5 (`target: 'web'`, root + all 7 subpaths including `./basis`)
 * 3. Rollup 4 (with `@rollup/plugin-node-resolve`, root + subpaths)
 * 4. esbuild (`platform: 'browser'`, `splitting: true`, root + subpaths)
 * 5. Next.js App Router (`next build` with Server Component + `'use client'` Component)
 * 6. Vanilla ESM (relative-only imports + syntax check across all browser entrypoints)
 * 7. Standalone examples (`examples/game-arcade`, `examples/canvas-editor`, `examples/desktop-tauri`)
 *    when present.
 */
import { execFileSync } from 'node:child_process';
import {
  cpSync,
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
const GAME_KIT_ROOT = resolve(REPO_ROOT, 'packages/game-kit');
const CANVAS_KIT_ROOT = resolve(REPO_ROOT, 'packages/canvas-kit');
const CACHE_DIR = resolve(REPO_ROOT, 'target/bundler-smoke-cache');
const EXAMPLES_DIR = resolve(REPO_ROOT, 'examples');
const isWin = process.platform === 'win32';
const npmCmd = isWin ? 'npm.cmd' : 'npm';
const keepTmp = process.argv.includes('--keep-tmp');

const SUBPATHS = ['physics', 'physics-lite', 'basis', 'lighting', 'audio', 'replay', 'debug'];

function runNpm(args, opts = {}) {
  return execFileSync(npmCmd, args, {
    shell: isWin,
    ...opts,
  });
}

function linkNodeModules(srcDir, dstDir, skip = new Set()) {
  if (!existsSync(srcDir)) return;
  mkdirSync(dstDir, { recursive: true });
  const linkType = isWin ? 'junction' : 'dir';
  for (const entry of readdirSync(srcDir)) {
    if (skip.has(entry) || entry === '.vite' || entry === 'hyperion-engine') continue;
    const dst = join(dstDir, entry);
    if (existsSync(dst)) continue;
    symlinkSync(join(srcDir, entry), dst, linkType);
  }
}

function ensureCacheInstalled() {
  const pkgJsonPath = join(CACHE_DIR, 'package.json');
  const required = [
    join(CACHE_DIR, 'node_modules/webpack/bin/webpack.js'),
    join(CACHE_DIR, 'node_modules/next/dist/bin/next'),
    join(CACHE_DIR, 'node_modules/react/package.json'),
    join(CACHE_DIR, 'node_modules/react-dom/package.json'),
    join(CACHE_DIR, 'node_modules/typescript/package.json'),
    join(CACHE_DIR, 'node_modules/@types/react/package.json'),
    join(CACHE_DIR, 'node_modules/@types/react-dom/package.json'),
    join(CACHE_DIR, 'node_modules/@types/node/package.json'),
    join(CACHE_DIR, 'node_modules/@swc/helpers/package.json'),
    join(CACHE_DIR, 'node_modules/@rollup/plugin-node-resolve/package.json'),
  ];
  if (required.every((p) => existsSync(p))) {
    return;
  }
  console.log(`[smoke-bundlers] Installing external bundler toolchain into ${CACHE_DIR}...`);
  mkdirSync(CACHE_DIR, { recursive: true });
  writeFileSync(
    pkgJsonPath,
    JSON.stringify({
      name: 'hyperion-bundler-smoke-cache',
      private: true,
      version: '0.0.0',
      dependencies: {
        webpack: '^5.99.0',
        'webpack-cli': '^6.0.1',
        next: '^15.3.0',
        react: '^19.1.0',
        'react-dom': '^19.1.0',
        typescript: '^5.7.0',
        '@types/react': '^19.1.0',
        '@types/react-dom': '^19.1.0',
        '@types/node': '^24.10.1',
        '@rollup/plugin-node-resolve': '^16.0.1',
      },
    }, null, 2),
  );
  runNpm(['install', '--no-audit', '--no-fund'], {
    cwd: CACHE_DIR,
    stdio: 'inherit',
  });
}

const tmpRoot = mkdtempSync(join(tmpdir(), 'hyperion-bundlers-smoke-'));
let succeeded = false;
const results = {};

try {
  ensureCacheInstalled();

  // Pack tarball once
  const packStdout = runNpm(
    ['pack', '--silent', '--pack-destination', tmpRoot],
    { encoding: 'utf8', cwd: TS_ROOT },
  ).trim();
  const tgzName = packStdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).at(-1);
  if (!tgzName || !tgzName.endsWith('.tgz')) {
    throw new Error(`Unexpected npm pack output: ${packStdout}`);
  }
  const tgzPath = resolve(tmpRoot, tgzName);

  const installHyperionInto = (projectDir) => {
    const pkgDir = join(projectDir, 'node_modules/hyperion-engine');
    mkdirSync(pkgDir, { recursive: true });
    execFileSync('tar', ['-xzf', basename(tgzPath), '--strip-components=1', '-C', relative(tmpRoot, pkgDir).replace(/\\/g, '/')], {
      cwd: tmpRoot,
    });
    return pkgDir;
  };

  let kitTgzPath = null;
  if (existsSync(GAME_KIT_ROOT)) {
    if (!existsSync(join(GAME_KIT_ROOT, 'dist/index.js'))) {
      execFileSync(process.execPath, [resolve(REPO_ROOT, 'scripts/build-game-kit.mjs')], {
        cwd: REPO_ROOT,
        stdio: 'pipe',
      });
    }
    const kitPackStdout = runNpm(
      ['pack', '--silent', '--pack-destination', tmpRoot],
      { encoding: 'utf8', cwd: GAME_KIT_ROOT },
    ).trim();
    const kitTgzName = kitPackStdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).at(-1);
    if (!kitTgzName || !kitTgzName.endsWith('.tgz')) {
      throw new Error(`Unexpected npm pack output for @hyperion/game-kit: ${kitPackStdout}`);
    }
    kitTgzPath = resolve(tmpRoot, kitTgzName);
  }

  const installGameKitInto = (projectDir) => {
    if (!kitTgzPath) return null;
    const pkgDir = join(projectDir, 'node_modules/@hyperion/game-kit');
    mkdirSync(pkgDir, { recursive: true });
    execFileSync('tar', ['-xzf', basename(kitTgzPath), '--strip-components=1', '-C', relative(tmpRoot, pkgDir).replace(/\\/g, '/')], {
      cwd: tmpRoot,
    });
    return pkgDir;
  };

  let canvasKitTgzPath = null;
  if (existsSync(CANVAS_KIT_ROOT)) {
    if (!existsSync(join(CANVAS_KIT_ROOT, 'dist/index.js'))) {
      execFileSync(process.execPath, [resolve(REPO_ROOT, 'scripts/build-canvas-kit.mjs')], {
        cwd: REPO_ROOT,
        stdio: 'pipe',
      });
    }
    const ckPackStdout = runNpm(
      ['pack', '--silent', '--pack-destination', tmpRoot],
      { encoding: 'utf8', cwd: CANVAS_KIT_ROOT },
    ).trim();
    const ckTgzName = ckPackStdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).at(-1);
    if (!ckTgzName || !ckTgzName.endsWith('.tgz')) {
      throw new Error(`Unexpected npm pack output for @hyperion/canvas-kit: ${ckPackStdout}`);
    }
    canvasKitTgzPath = resolve(tmpRoot, ckTgzName);
  }

  const installCanvasKitInto = (projectDir) => {
    if (!canvasKitTgzPath) return null;
    const pkgDir = join(projectDir, 'node_modules/@hyperion/canvas-kit');
    mkdirSync(pkgDir, { recursive: true });
    execFileSync('tar', ['-xzf', basename(canvasKitTgzPath), '--strip-components=1', '-C', relative(tmpRoot, pkgDir).replace(/\\/g, '/')], {
      cwd: tmpRoot,
    });
    return pkgDir;
  };

  const sharedEntryCode = `
import { Hyperion, WebGpuUnavailableError, FIXED_TIMESTEP, RenderPrimitiveType, probeWebGpuInWorker } from 'hyperion-engine';
import { PhysicsAPI } from 'hyperion-engine/physics';
import { loadPhysicsLiteWasm } from 'hyperion-engine/physics-lite';
import { BasisTranscoder } from 'hyperion-engine/basis';
import { LightingAPI } from 'hyperion-engine/lighting';
import { AudioManager } from 'hyperion-engine/audio';
import { ReplayPlayer } from 'hyperion-engine/replay';
import { ecsInspectorPlugin, debugCameraPlugin } from 'hyperion-engine/debug';
export {
  Hyperion,
  WebGpuUnavailableError,
  FIXED_TIMESTEP,
  RenderPrimitiveType,
  probeWebGpuInWorker,
  PhysicsAPI,
  loadPhysicsLiteWasm,
  BasisTranscoder,
  LightingAPI,
  AudioManager,
  ReplayPlayer,
  ecsInspectorPlugin,
  debugCameraPlugin,
};
`;

  // ── 1. Vite 6 ────────────────────────────────────────────────────────────
  {
    const dir = join(tmpRoot, 'vite-app');
    mkdirSync(join(dir, 'src'), { recursive: true });
    linkNodeModules(join(TS_ROOT, 'node_modules'), join(dir, 'node_modules'));
    installHyperionInto(dir);
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'vite-smoke', private: true, type: 'module' }, null, 2));
    writeFileSync(
      join(dir, 'vite.config.mjs'),
      `import { defineConfig } from 'vite';
import { hyperionVite } from 'hyperion-engine/asset-pipeline';
export default defineConfig({ plugins: [hyperionVite()] });
`,
    );
    writeFileSync(join(dir, 'index.html'), '<!doctype html><html><body><script type="module" src="/src/main.js"></script></body></html>');
    writeFileSync(join(dir, 'src/main.js'), sharedEntryCode);
    execFileSync(process.execPath, [join(TS_ROOT, 'node_modules/vite/bin/vite.js'), 'build'], { cwd: dir, stdio: 'pipe' });
    const wasmCount = readdirSync(join(dir, 'dist/assets')).filter((f) => f.endsWith('.wasm')).length;
    results.vite = { ok: true, wasmCount };
  }

  // ── 2. Webpack 5 ─────────────────────────────────────────────────────────
  {
    const dir = join(tmpRoot, 'webpack-app');
    mkdirSync(join(dir, 'src'), { recursive: true });
    linkNodeModules(join(CACHE_DIR, 'node_modules'), join(dir, 'node_modules'));
    linkNodeModules(join(TS_ROOT, 'node_modules'), join(dir, 'node_modules'));
    installHyperionInto(dir);
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'webpack-smoke', private: true, type: 'module' }, null, 2));
    writeFileSync(join(dir, 'src/index.js'), sharedEntryCode);
    writeFileSync(
      join(dir, 'webpack.config.cjs'),
      `const path = require('node:path');
module.exports = {
  mode: 'production',
  target: 'web',
  entry: './src/index.js',
  output: {
    path: path.resolve(__dirname, 'dist'),
    filename: 'bundle.js',
    clean: true,
  },
  experiments: {
    asyncWebAssembly: false,
  },
  resolve: {
    conditionNames: ['browser', 'import', 'module', 'default'],
  },
};
`,
    );
    execFileSync(process.execPath, [join(CACHE_DIR, 'node_modules/webpack/bin/webpack.js'), '--config', 'webpack.config.cjs'], {
      cwd: dir,
      stdio: 'pipe',
    });
    results.webpack5 = { ok: true, outFiles: readdirSync(join(dir, 'dist')).length };
  }

  // ── 3. Rollup 4 + @rollup/plugin-node-resolve ────────────────────────────
  {
    const dir = join(tmpRoot, 'rollup-app');
    mkdirSync(join(dir, 'src'), { recursive: true });
    linkNodeModules(join(CACHE_DIR, 'node_modules'), join(dir, 'node_modules'));
    linkNodeModules(join(TS_ROOT, 'node_modules'), join(dir, 'node_modules'));
    installHyperionInto(dir);
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'rollup-smoke', private: true, type: 'module' }, null, 2));
    writeFileSync(join(dir, 'src/index.js'), sharedEntryCode);
    writeFileSync(
      join(dir, 'rollup.config.mjs'),
      `import { nodeResolve } from '@rollup/plugin-node-resolve';
export default {
  input: 'src/index.js',
  output: { dir: 'dist', format: 'es' },
  plugins: [nodeResolve({ browser: true, exportConditions: ['browser', 'import', 'default'] })],
};
`,
    );
    execFileSync(
      process.execPath,
      [join(TS_ROOT, 'node_modules/rollup/dist/bin/rollup'), '-c', 'rollup.config.mjs', '--silent'],
      { cwd: dir, stdio: 'pipe' },
    );
    results.rollup4 = { ok: true, outFiles: readdirSync(join(dir, 'dist')).length };
  }

  // ── 4. esbuild (browser + splitting) ─────────────────────────────────────
  {
    const dir = join(tmpRoot, 'esbuild-app');
    mkdirSync(join(dir, 'src'), { recursive: true });
    linkNodeModules(join(TS_ROOT, 'node_modules'), join(dir, 'node_modules'));
    installHyperionInto(dir);
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'esbuild-smoke', private: true, type: 'module' }, null, 2));
    writeFileSync(join(dir, 'src/index.js'), sharedEntryCode);
    const esbuildMod = await import(new URL(`file://${join(TS_ROOT, 'node_modules/esbuild/lib/main.js').replaceAll('\\', '/')}`).href);
    await esbuildMod.build({
      entryPoints: [join(dir, 'src/index.js')],
      outdir: join(dir, 'dist'),
      bundle: true,
      splitting: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      logLevel: 'silent',
    });
    results.esbuild = { ok: true, outFiles: readdirSync(join(dir, 'dist')).length };
  }

  // ── 5. Next.js App Router (SSR Server Component + 'use client') ──────────
  {
    const dir = join(tmpRoot, 'next-app');
    mkdirSync(join(dir, 'app'), { recursive: true });
    linkNodeModules(join(CACHE_DIR, 'node_modules'), join(dir, 'node_modules'));
    installHyperionInto(dir);
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({
        name: 'next-smoke',
        private: true,
        scripts: { build: 'next build' },
        dependencies: {
          next: '^15.3.0',
          react: '^19.1.0',
          'react-dom': '^19.1.0',
          'hyperion-engine': '0.1.0',
        },
      }, null, 2),
    );
    writeFileSync(
      join(dir, 'next.config.mjs'),
      `/** @type {import('next').NextConfig} */
export default {
  eslint: { ignoreDuringBuilds: true },
  typescript: { ignoreBuildErrors: false },
};
`,
    );
    writeFileSync(
      join(dir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          lib: ['dom', 'dom.iterable', 'es2022'],
          allowJs: true,
          skipLibCheck: true,
          strict: true,
          noEmit: true,
          esModuleInterop: true,
          module: 'esnext',
          moduleResolution: 'bundler',
          resolveJsonModule: true,
          isolatedModules: true,
          jsx: 'preserve',
          incremental: true,
          plugins: [{ name: 'next' }],
        },
        include: ['next-env.d.ts', '**/*.ts', '**/*.tsx', '.next/types/**/*.ts'],
        exclude: ['node_modules'],
      }, null, 2),
    );
    writeFileSync(
      join(dir, 'app/layout.tsx'),
      `import type { ReactNode } from 'react';
export default function RootLayout({ children }: { children: ReactNode }) {
  return <html lang="en"><body>{children}</body></html>;
}
`,
    );
    writeFileSync(
      join(dir, 'app/HyperionClient.tsx'),
      `'use client';
import { useEffect, useRef } from 'react';
import { Hyperion, WebGpuUnavailableError, FIXED_TIMESTEP } from 'hyperion-engine';
import { BasisTranscoder } from 'hyperion-engine/basis';
import { ecsInspectorPlugin } from 'hyperion-engine/debug';

export function HyperionClient() {
  const ref = useRef<HTMLCanvasElement | null>(null);
  useEffect(() => {
    void [WebGpuUnavailableError, FIXED_TIMESTEP, BasisTranscoder, ecsInspectorPlugin];
    if (!ref.current) return;
    void Hyperion.create({ canvas: ref.current, headless: true }).then((e) => e.destroy());
  }, []);
  return <canvas ref={ref} width={128} height={128} />;
}
`,
    );
    writeFileSync(
      join(dir, 'app/page.tsx'),
      `import { FIXED_TIMESTEP, RenderPrimitiveType } from 'hyperion-engine';
import { HyperionClient } from './HyperionClient';

export default function Page() {
  return (
    <main data-timestep={FIXED_TIMESTEP} data-quad={RenderPrimitiveType.Quad}>
      <HyperionClient />
    </main>
  );
}
`,
    );
    execFileSync(process.execPath, [join(CACHE_DIR, 'node_modules/next/dist/bin/next'), 'build'], {
      cwd: dir,
      stdio: 'pipe',
      env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1' },
    });
    results.nextjs = { ok: true, hasBuildId: existsSync(join(dir, '.next/BUILD_ID')) };
  }

  // ── 6. Vanilla ESM ───────────────────────────────────────────────────────
  {
    const dir = join(tmpRoot, 'vanilla-esm');
    const pkgDir = installHyperionInto(dir);
    const STATIC_IMPORT_RE = /(?:^|\n)\s*(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;
    const files = ['index.js', ...SUBPATHS.map((s) => `${s}.js`), 'engine-worker.js', 'render-worker.js', 'basis-worker.js'];
    for (const file of files) {
      const full = join(pkgDir, 'dist-lib', file);
      const src = readFileSync(full, 'utf8');
      for (const m of src.matchAll(STATIC_IMPORT_RE)) {
        if (!m[1].startsWith('./') && !m[1].startsWith('../')) {
          throw new Error(`Vanilla ESM check failed: bare import '${m[1]}' in ${file}`);
        }
      }
      execFileSync(process.execPath, ['--check', full], { stdio: 'pipe' });
    }
    results.vanillaEsm = { ok: true, checkedFiles: files.length };
  }

  // ── 7. Standalone examples (C11.5 / C13.6 / C14.3) ───────────────────────
  const exampleNames = ['game-arcade', 'canvas-editor', 'desktop-tauri', 'desktop-electron', 'platformer-vertical-slice', 'showcase'];
  const exampleResults = {};
  for (const name of exampleNames) {
    const srcExample = join(EXAMPLES_DIR, name);
    if (!existsSync(srcExample)) continue;
    const dstExample = join(tmpRoot, `example-${name}`);
    cpSync(srcExample, dstExample, {
      recursive: true,
      filter: (p) => !p.includes(`${join('', 'node_modules')}`) && !p.includes(`${join('', 'dist')}`) && !p.includes('src-tauri/target'),
    });
    linkNodeModules(join(TS_ROOT, 'node_modules'), join(dstExample, 'node_modules'), new Set(['@hyperion']));
    installHyperionInto(dstExample);
    if (name === 'platformer-vertical-slice') {
      installGameKitInto(dstExample);
    }
    if (name === 'showcase') {
      installCanvasKitInto(dstExample);
    }
    if (name === 'desktop-electron') {
      execFileSync(process.execPath, ['--check', join(dstExample, 'electron/main.cjs')], { stdio: 'pipe' });
      execFileSync(process.execPath, ['--check', join(dstExample, 'electron/preload.cjs')], { stdio: 'pipe' });
    }
    execFileSync(process.execPath, [join(TS_ROOT, 'node_modules/typescript/bin/tsc'), '--noEmit'], {
      cwd: dstExample,
      stdio: 'pipe',
    });
    execFileSync(process.execPath, [join(TS_ROOT, 'node_modules/vite/bin/vite.js'), 'build'], {
      cwd: dstExample,
      stdio: 'pipe',
    });
    exampleResults[name] = { ok: true, outFiles: readdirSync(join(dstExample, 'dist')).length };
  }
  if (Object.keys(exampleResults).length > 0) {
    results.examples = exampleResults;
  }

  // ── 8. Framework wrappers real-runtime smoke (React 19 StrictMode, Vue 3, Svelte 5) ──
  if (existsSync(resolve(REPO_ROOT, 'scripts/smoke-wrappers.mjs'))) {
    execFileSync(process.execPath, [resolve(REPO_ROOT, 'scripts/build-wrappers.mjs')], { cwd: REPO_ROOT, stdio: 'pipe' });
    execFileSync(process.execPath, [resolve(REPO_ROOT, 'scripts/smoke-wrappers.mjs')], { cwd: REPO_ROOT, stdio: 'pipe' });
    results.wrappers = { ok: true, frameworks: ['react-19-strictmode', 'vue-3', 'svelte-5'] };
  }

  succeeded = true;
  console.log(JSON.stringify({ ok: true, results, ...(keepTmp ? { tmpRoot } : {}) }, null, 2));
} finally {
  if (!keepTmp || !succeeded) {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}
