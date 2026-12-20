#!/usr/bin/env node
/**
 * Cross-OS external consumer package smoke test for `hyperion-engine` (C11.4).
 *
 * Verifies:
 * 1. `npm pack` produces a clean public tarball with `dist-lib/` (browser + node + sourcemaps +
 *    types + declarationMaps + single copy of 5 `.wasm` + `basis_transcoder.wasm`), `LICENSE`,
 *    and zero leaked `src/`, `*.test.*`, `demo/`, `wasm-glue-*`, or Node built-ins in browser bundles.
 * 2. Strict `tsc --noEmit` in an isolated consumer project without manual `"types": ["@webgpu/types"]`
 *    across all 9 JS entrypoints (`.`, 7 subpaths, `./asset-pipeline`).
 * 3. Node ESM & SSR check across all 9 JS entrypoints + all 5 WASM builds + `BasisTranscoder`
 *    in Node ESM + `WebGpuUnavailableError` + `{ headless: true }` + `GameLoop` without RAF/document.
 * 4. Real consumer builds with Vite, esbuild (`platform: 'browser'`), Rollup, plus Vanilla ESM
 *    module syntax & relative-import validation.
 */
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const TS_ROOT = resolve(REPO_ROOT, 'ts');
const DIST_LIB = resolve(TS_ROOT, 'dist-lib');
const keepTmp = process.argv.includes('--keep-tmp');
const isWin = process.platform === 'win32';
const npmCmd = isWin ? 'npm.cmd' : 'npm';

const SUBPATHS = ['physics', 'physics-lite', 'basis', 'lighting', 'audio', 'replay', 'debug'];

for (const reqPath of [
  resolve(DIST_LIB, 'index.js'),
  resolve(DIST_LIB, 'node/index.js'),
  resolve(DIST_LIB, 'asset-pipeline.js'),
  resolve(DIST_LIB, 'engine-worker.js'),
  resolve(DIST_LIB, 'render-worker.js'),
  resolve(DIST_LIB, 'basis-worker.js'),
  ...SUBPATHS.map((s) => resolve(DIST_LIB, `${s}.js`)),
  ...SUBPATHS.map((s) => resolve(DIST_LIB, `node/${s}.js`)),
  resolve(DIST_LIB, 'wasm/core.wasm'),
  resolve(DIST_LIB, 'wasm/core-dev.wasm'),
  resolve(DIST_LIB, 'wasm/physics.wasm'),
  resolve(DIST_LIB, 'wasm/physics-lite.wasm'),
  resolve(DIST_LIB, 'wasm/audio.wasm'),
  resolve(DIST_LIB, 'vendor/basis_transcoder.wasm'),
  resolve(DIST_LIB, 'types/index.d.ts'),
  resolve(DIST_LIB, 'types/index.d.ts.map'),
  resolve(DIST_LIB, 'types/asset-pipeline/index.d.ts'),
  resolve(DIST_LIB, 'LICENSE'),
]) {
  if (!existsSync(reqPath)) {
    console.error(`ERROR: Missing dist-lib artifact: ${reqPath}. Run: npm --prefix ts run build:lib`);
    process.exit(1);
  }
}

const coreWasmBytes = statSync(resolve(TS_ROOT, 'wasm/hyperion_core.wasm')).size;
const coreDevWasmBytes = statSync(resolve(TS_ROOT, 'wasm-dev/hyperion_core.wasm')).size;
const physicsLiteWasmBytes = statSync(resolve(TS_ROOT, 'wasm-physics/lite/hyperion_core.wasm')).size;
const physicsWasmBytes = statSync(resolve(TS_ROOT, 'wasm-physics/hyperion_core.wasm')).size;
const audioWasmBytes = statSync(resolve(TS_ROOT, 'wasm-audio/hyperion_audio.wasm')).size;

function runNpm(args, opts = {}) {
  return execFileSync(npmCmd, args, {
    shell: isWin,
    ...opts,
  });
}

function runBin(relModuleJs, args, opts = {}) {
  const full = join(TS_ROOT, 'node_modules', relModuleJs);
  if (!existsSync(full)) {
    throw new Error(`Missing local CLI script: ${full}`);
  }
  return execFileSync(process.execPath, [full, ...args], opts);
}

const tmpRoot = mkdtempSync(join(tmpdir(), 'hyperion-pack-smoke-'));
let succeeded = false;

try {
  // 1. Pack tarball via npm pack (isolated cache inside tmpRoot)
  const npmCache = join(tmpRoot, '.npm-cache');
  const packStdout = runNpm(
    ['pack', '--silent', '--pack-destination', tmpRoot],
    {
      encoding: 'utf8',
      cwd: TS_ROOT,
      env: { ...process.env, npm_config_cache: npmCache, HOME: tmpRoot, USERPROFILE: tmpRoot },
    },
  ).trim();
  const tgzName = packStdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).at(-1);
  if (!tgzName || !tgzName.endsWith('.tgz')) {
    throw new Error(`Unexpected npm pack output: ${packStdout}`);
  }
  const tgzPath = resolve(tmpRoot, tgzName);
  const tarballBytes = statSync(tgzPath).size;

  // 2. Inspect tarball contents (use relative archive name + cwd for Windows bsdtar safety)
  const entries = execFileSync('tar', ['-tzf', basename(tgzPath)], {
    cwd: tmpRoot,
    encoding: 'utf8',
  })
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  for (const required of [
    'package/package.json',
    'package/README.md',
    'package/CHANGELOG.md',
    'package/LICENSE',
    'package/dist-lib/index.js',
    'package/dist-lib/index.js.map',
    'package/dist-lib/node/index.js',
    'package/dist-lib/node/index.js.map',
    'package/dist-lib/asset-pipeline.js',
    'package/dist-lib/asset-pipeline.js.map',
    'package/dist-lib/engine-worker.js',
    'package/dist-lib/render-worker.js',
    'package/dist-lib/basis-worker.js',
    ...SUBPATHS.flatMap((s) => [
      `package/dist-lib/${s}.js`,
      `package/dist-lib/${s}.js.map`,
      `package/dist-lib/node/${s}.js`,
      `package/dist-lib/node/${s}.js.map`,
      `package/dist-lib/types/subpaths/${s}.d.ts`,
      `package/dist-lib/types/subpaths/${s}.d.ts.map`,
    ]),
    'package/dist-lib/wasm-asset-core.js',
    'package/dist-lib/wasm-asset-core-dev.js',
    'package/dist-lib/wasm-asset-physics.js',
    'package/dist-lib/wasm-asset-physics-lite.js',
    'package/dist-lib/wasm-asset-audio.js',
    'package/dist-lib/wasm/core.wasm',
    'package/dist-lib/wasm/core-dev.wasm',
    'package/dist-lib/wasm/physics.wasm',
    'package/dist-lib/wasm/physics-lite.wasm',
    'package/dist-lib/wasm/audio.wasm',
    'package/dist-lib/vendor/basis_transcoder.wasm',
    'package/dist-lib/types/index.d.ts',
    'package/dist-lib/types/index.d.ts.map',
    'package/dist-lib/types/asset-pipeline/index.d.ts',
    'package/dist-lib/types/asset-pipeline/index.d.ts.map',
    'package/dist-lib/LICENSE',
  ]) {
    if (!entries.includes(required)) {
      throw new Error(`Tarball missing required entry: ${required}`);
    }
  }

  for (const forbidden of entries) {
    if (
      forbidden.startsWith('package/src/')
      || /\.test\.[jt]s$/.test(forbidden)
      || /\.fixture\.[jt]s$/.test(forbidden)
      || forbidden.includes('/demo/')
      || forbidden.includes('wasm-glue-')
      || forbidden.startsWith('package/dist-lib/sfx/')
      || forbidden.startsWith('package/dist-lib/textures/')
    ) {
      throw new Error(`Tarball contains forbidden entry: ${forbidden}`);
    }
  }

  for (const wasmName of ['core.wasm', 'core-dev.wasm', 'physics.wasm', 'physics-lite.wasm', 'audio.wasm', 'basis_transcoder.wasm']) {
    const matches = entries.filter((e) => e.endsWith(`/${wasmName}`));
    if (matches.length !== 1) {
      throw new Error(`Expected single ${wasmName} in tarball, got ${matches.length}: ${matches.join(', ')}`);
    }
  }

  // 3. Extract into isolated external consumer project
  const consumerDir = join(tmpRoot, 'consumer');
  const consumerNodeModules = join(consumerDir, 'node_modules');
  const pkgInstallDir = join(consumerNodeModules, 'hyperion-engine');
  mkdirSync(pkgInstallDir, { recursive: true });
  mkdirSync(join(consumerDir, 'src'), { recursive: true });

  execFileSync('tar', ['-xzf', basename(tgzPath), '--strip-components=1', '-C', relative(tmpRoot, pkgInstallDir).replace(/\\/g, '/')], {
    cwd: tmpRoot,
  });

  // Verify published package.json contract
  const packedPkg = JSON.parse(readFileSync(join(pkgInstallDir, 'package.json'), 'utf8'));
  if (packedPkg.private !== undefined) {
    throw new Error('Packed package.json must not have "private"');
  }
  if (packedPkg.sideEffects !== false) {
    throw new Error('Packed package.json must have "sideEffects": false');
  }
  if (packedPkg.engines?.node !== '>=20') {
    throw new Error(`Expected engines.node === ">=20", got ${packedPkg.engines?.node}`);
  }
  if (Object.keys(packedPkg.dependencies ?? {}).join(',') !== '@webgpu/types') {
    throw new Error(`Expected strictly @webgpu/types dependency, got ${JSON.stringify(packedPkg.dependencies)}`);
  }
  const exportKeys = Object.keys(packedPkg.exports ?? {});
  if (exportKeys.length !== 14) {
    throw new Error(`Expected 14 package exports, got ${exportKeys.length}: ${exportKeys.join(', ')}`);
  }

  // Verify published .d.ts files contain no vite/client references or ambient __DEV__
  const verifyTypesDir = (dir) => {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, item.name);
      if (item.isDirectory()) {
        verifyTypesDir(fullPath);
      } else if (item.name.endsWith('.d.ts')) {
        const dts = readFileSync(fullPath, 'utf8');
        if (dts.includes('vite/client')) {
          throw new Error(`Published declaration leaks vite/client reference: ${fullPath}`);
        }
        if (/\bdeclare\s+const\s+__DEV__\b/.test(dts)) {
          throw new Error(`Published declaration leaks ambient __DEV__: ${fullPath}`);
        }
      }
    }
  };
  verifyTypesDir(join(pkgInstallDir, 'dist-lib/types'));

  // Verify browser dist-lib/*.js has zero node:* / require("fs") / bare imports
  const STATIC_IMPORT_RE = /(?:^|\n)\s*(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  for (const entry of readdirSync(join(pkgInstallDir, 'dist-lib'))) {
    if (!entry.endsWith('.js') || entry === 'asset-pipeline.js') continue;
    const text = readFileSync(join(pkgInstallDir, 'dist-lib', entry), 'utf8');
    if (
      text.includes('node:fs')
      || text.includes('node:path')
      || text.includes('require("fs")')
      || /from\s+['"](?:fs|path)['"]/.test(text)
    ) {
      throw new Error(`Browser bundle dist-lib/${entry} leaks Node built-in`);
    }
    for (const match of text.matchAll(STATIC_IMPORT_RE)) {
      const spec = match[1];
      if (!spec.startsWith('./') && !spec.startsWith('../')) {
        throw new Error(`Browser bundle dist-lib/${entry} contains bare import '${spec}'`);
      }
    }
  }

  // Symlink toolchain/peer packages from ts/node_modules for offline execution (junction on Windows)
  const tsNodeModules = resolve(TS_ROOT, 'node_modules');
  const linkType = isWin ? 'junction' : 'dir';
  for (const entry of readdirSync(tsNodeModules)) {
    if (entry === '.vite' || entry === 'hyperion-engine') continue;
    symlinkSync(join(tsNodeModules, entry), join(consumerNodeModules, entry), linkType);
  }

  writeFileSync(
    join(consumerDir, 'package.json'),
    JSON.stringify({
      name: 'hyperion-external-consumer-smoke',
      version: '0.0.1',
      private: true,
      type: 'module',
      dependencies: {
        'hyperion-engine': '0.1.0',
        '@webgpu/types': '^0.1.71',
      },
      devDependencies: {
        typescript: '^5.7',
        vite: '^6.1',
      },
    }, null, 2),
  );

  // Deliberately omit compilerOptions.types so /// <reference types="@webgpu/types" /> is proven
  writeFileSync(
    join(consumerDir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        lib: ['ES2022', 'DOM', 'ESNext.Disposable'],
        module: 'ESNext',
        moduleResolution: 'bundler',
        strict: true,
        noEmit: true,
        skipLibCheck: true,
      },
      include: ['src'],
    }, null, 2),
  );

  writeFileSync(
    join(consumerDir, 'vite.config.ts'),
    `import { defineConfig } from 'vite';
import { hyperionVite } from 'hyperion-engine/asset-pipeline';

export default defineConfig({
  plugins: [hyperionVite()],
});
`,
  );

  writeFileSync(
    join(consumerDir, 'index.html'),
    `<!DOCTYPE html>
<html lang="en">
  <head><meta charset="UTF-8" /><title>Hyperion External Consumer Smoke</title></head>
  <body>
    <canvas id="c" width="256" height="256"></canvas>
    <script type="module" src="/src/main.ts"></script>
  </body>
</html>
`,
  );

  writeFileSync(
    join(consumerDir, 'src/main.ts'),
    `import {
  Hyperion,
  WebGpuUnavailableError,
  RenderPrimitiveType,
  FIXED_TIMESTEP,
  loadEngineGlue,
  loadAudioWasmBytes,
  featuresOf,
  probeWebGpuInWorker,
  type HyperionConfig,
  type RenderPass,
  type FrameState,
  type ResourcePool,
  type LightOptions,
  type PhysicsFrame,
} from 'hyperion-engine';
import { PhysicsAPI } from 'hyperion-engine/physics';
import { loadPhysicsLiteWasm } from 'hyperion-engine/physics-lite';
import { BasisTranscoder } from 'hyperion-engine/basis';
import { LightingAPI, type LightGroupsInput } from 'hyperion-engine/lighting';
import { AudioManager } from 'hyperion-engine/audio';
import { ReplayPlayer } from 'hyperion-engine/replay';
import { ecsInspectorPlugin, debugCameraPlugin } from 'hyperion-engine/debug';

const customPass: RenderPass = {
  name: 'smoke-noop',
  reads: [],
  writes: [],
  optional: true,
  setup(_device: GPUDevice, _resources: ResourcePool) {},
  prepare(_device: GPUDevice, _frame: FrameState) {},
  execute(_encoder: GPUCommandEncoder, _frame: FrameState, _resources: ResourcePool) {},
  resize(_w: number, _h: number) {},
  destroy() {},
};

const _lightSample: LightOptions = { type: 'point', color: [1, 1, 1], range: 5 };
const _prim = RenderPrimitiveType.Quad;
const _lg: LightGroupsInput | undefined = undefined;
void [_lightSample, _prim, _lg, FIXED_TIMESTEP, customPass, WebGpuUnavailableError, probeWebGpuInWorker];
void [PhysicsAPI, loadPhysicsLiteWasm, BasisTranscoder, LightingAPI, AudioManager, ReplayPlayer, ecsInspectorPlugin, debugCameraPlugin];

declare global {
  interface Window {
    __smokeRun?: () => Promise<Record<string, unknown>>;
  }
}

window.__smokeRun = async () => {
  const canvas = document.getElementById('c') as HTMLCanvasElement;
  const cfg: HyperionConfig = { canvas, preferredMode: 'auto', maxEntities: 1024 };
  const engine = await Hyperion.create(cfg);
  const e = engine.spawn({ mode: '2d' }).position(0, 0).scale(1, 1);
  engine.start();
  await new Promise((r) => setTimeout(r, 80));
  const stats = engine.memoryStats;
  const mode = engine.mode;
  const latestPhysics: PhysicsFrame[] | undefined = undefined;
  void [latestPhysics, e];
  engine.destroy();

  const physWasm = await loadEngineGlue('physics');
  const physFeatures = featuresOf(physWasm.glue);
  const audioBytes = await loadAudioWasmBytes();

  return {
    crossOriginIsolated: window.crossOriginIsolated,
    mode,
    memoryStats: stats,
    physFeatures,
    audioBytes: audioBytes ? audioBytes.byteLength : 0,
  };
};
`,
  );

  writeFileSync(
    join(consumerDir, 'src/node-check.mjs'),
    `import assert from 'node:assert/strict';
import {
  Hyperion,
  WebGpuUnavailableError,
  FIXED_TIMESTEP,
  RenderPrimitiveType,
  loadEngineGlue,
  loadAudioWasmBytes,
  featuresOf,
} from 'hyperion-engine';
import * as physMod from 'hyperion-engine/physics';
import * as physLiteMod from 'hyperion-engine/physics-lite';
import { BasisTranscoder } from 'hyperion-engine/basis';
import * as lightMod from 'hyperion-engine/lighting';
import * as audioMod from 'hyperion-engine/audio';
import * as replayMod from 'hyperion-engine/replay';
import * as debugMod from 'hyperion-engine/debug';
import { hyperionVite, generateAssetCode } from 'hyperion-engine/asset-pipeline';

assert.equal(typeof Hyperion.create, 'function');
assert.equal(typeof physMod, 'object');
assert.equal(typeof physLiteMod, 'object');
assert.equal(typeof lightMod.LightingAPI, 'function');
assert.equal(typeof audioMod.AudioManager, 'function');
assert.equal(typeof replayMod.ReplayPlayer, 'function');
assert.equal(typeof debugMod.ecsInspectorPlugin, 'function');
assert.equal(typeof debugMod.debugCameraPlugin, 'function');
assert.equal(FIXED_TIMESTEP, 1 / 60);
assert.equal(RenderPrimitiveType.Quad, 0);

// BasisTranscoder loads cleanly in Node ESM via dist-lib/node/basis.js
const basis = await BasisTranscoder.getInstance();
assert.equal(typeof basis.transcode, 'function');

// All 5 WASM binaries boot cleanly in Node
const core = await loadEngineGlue('core');
assert.equal(featuresOf(core.glue).physics2d, false);
core.glue.engine_init();
core.glue.engine_update(1 / 60);
assert.equal(core.glue.engine_tick_count(), 1n);

const coreDev = await loadEngineGlue('core-dev');
const coreDevFeatures = featuresOf(coreDev.glue);
assert.equal(coreDevFeatures.physics2d, false);
assert.equal(coreDevFeatures.devTools, true);
coreDev.glue.engine_init();
assert.equal(typeof coreDev.glue.debugGetComponents, 'function');
coreDev.glue.engine_update(1 / 60);
assert.equal(coreDev.glue.engine_tick_count(), 1n);

const physics = await loadEngineGlue('physics');
const physFeatures = featuresOf(physics.glue);
assert.equal(physFeatures.physics2d, true);
assert.equal(physFeatures.physicsBackend, '2d');
physics.glue.engine_init();
physics.glue.engine_update(1 / 60);
assert.equal(physics.glue.engine_tick_count(), 1n);

const physicsLite = await loadEngineGlue('physics-lite');
const liteFeatures = featuresOf(physicsLite.glue);
assert.equal(liteFeatures.physics2d, true);
assert.equal(liteFeatures.physicsBackend, 'lite');
physicsLite.glue.engine_init();
physicsLite.glue.engine_update(1 / 60);
assert.equal(physicsLite.glue.engine_tick_count(), 1n);

const audioBytes = await loadAudioWasmBytes();
assert.ok(audioBytes instanceof ArrayBuffer && audioBytes.byteLength > 0);
const audioModWasm = new WebAssembly.Module(audioBytes);
assert.equal(WebAssembly.Module.imports(audioModWasm).length, 0);
const audioInst = new WebAssembly.Instance(audioModWasm, {});
const audioH = audioInst.exports.audio_dsp_create(48000);
assert.ok(audioH > 0);
assert.equal(audioInst.exports.audio_dsp_process(audioH, 128), 128);
assert.equal(audioInst.exports.audio_dsp_destroy(audioH), 1);

const plugin = hyperionVite();
assert.equal(plugin.name, 'hyperion-vite');
assert.equal(plugin.config().worker.format, 'es');
assert.equal(plugin.config({}, { command: 'serve' }).define.__DEV__, 'true');
assert.equal(plugin.config({}, { command: 'build' }).define.__DEV__, 'false');
assert.ok(generateAssetCode([]).includes('export const Textures'));

const stubCanvas = {
  width: 256,
  height: 256,
  clientWidth: 256,
  clientHeight: 256,
  addEventListener() {},
  removeEventListener() {},
};

// WebGPU-only contract: non-headless rejects with WebGpuUnavailableError when navigator.gpu is absent
let gpuErr = null;
try {
  await Hyperion.create({ canvas: stubCanvas, preferredMode: 'C' });
} catch (err) {
  gpuErr = err;
}
assert.ok(gpuErr instanceof WebGpuUnavailableError, 'Expected WebGpuUnavailableError in Node without navigator.gpu');
assert.equal(gpuErr.reason, 'unsupported');

// Headless contract + internal GameLoop ticking in SSR/Node without requestAnimationFrame / document
const engine = await Hyperion.create({
  canvas: stubCanvas,
  preferredMode: 'C',
  headless: true,
});
assert.equal(engine.hasRenderer, false);
assert.equal(engine.debug, null, 'Production dist-lib build must have engine.debug === null');
engine.start();
await new Promise((r) => setTimeout(r, 80));
assert.ok(engine.stats.tickCount >= 1, 'Headless engine GameLoop must tick without requestAnimationFrame');
engine.destroy();

// Internal paths blocked by package.json exports
let blocked = false;
try {
  await import('hyperion-engine/src/hyperion');
} catch (err) {
  blocked = err?.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED';
}
assert.equal(blocked, true, 'Internal package paths must be blocked by package.json exports');
console.log('NODE_ESM_CHECK_OK');
`,
  );

  // 4a. Strict TypeScript check in consumer across all 9 JS entrypoints
  runBin('typescript/bin/tsc', ['--noEmit'], { cwd: consumerDir, stdio: 'inherit' });

  // 4b. Node ESM + SSR + 5 WASMs + Basis + WebGpuUnavailableError check
  const nodeOut = execFileSync(process.execPath, ['src/node-check.mjs'], {
    cwd: consumerDir,
    encoding: 'utf8',
  }).trim();
  if (!nodeOut.includes('NODE_ESM_CHECK_OK')) {
    throw new Error(`Node ESM check failed: ${nodeOut}`);
  }

  // 4c. Vite consumer build
  runBin('vite/bin/vite.js', ['build'], { cwd: consumerDir, stdio: 'pipe' });

  const assetsDir = join(consumerDir, 'dist/assets');
  const assetFiles = readdirSync(assetsDir);
  const distWasmSizes = new Set(
    assetFiles.filter((f) => f.endsWith('.wasm')).map((f) => statSync(join(assetsDir, f)).size),
  );
  if (
    !distWasmSizes.has(coreWasmBytes)
    || !distWasmSizes.has(coreDevWasmBytes)
    || !distWasmSizes.has(physicsLiteWasmBytes)
    || !distWasmSizes.has(physicsWasmBytes)
    || !distWasmSizes.has(audioWasmBytes)
  ) {
    throw new Error(`Consumer dist/assets missing one or more WASM binaries: ${assetFiles.join(', ')}`);
  }
  const hasEngineWorker = assetFiles.some((f) => f.includes('engine-worker') && f.endsWith('.js'));
  const hasRenderWorker = assetFiles.some((f) => f.includes('render-worker') && f.endsWith('.js'));
  if (!hasEngineWorker || !hasRenderWorker) {
    throw new Error(`Consumer dist/assets missing worker chunks: ${assetFiles.join(', ')}`);
  }

  // 4d. esbuild browser consumer build
  const esbuildEntry = join(consumerDir, 'src/browser-entry.mjs');
  writeFileSync(
    esbuildEntry,
    `export * as core from 'hyperion-engine';
export * as physics from 'hyperion-engine/physics';
export * as physicsLite from 'hyperion-engine/physics-lite';
export * as basis from 'hyperion-engine/basis';
export * as lighting from 'hyperion-engine/lighting';
export * as audio from 'hyperion-engine/audio';
export * as replay from 'hyperion-engine/replay';
export * as debug from 'hyperion-engine/debug';
`,
  );
  const esbuildMod = await import(new URL(`file://${join(TS_ROOT, 'node_modules/esbuild/lib/main.js').replaceAll('\\', '/')}`).href);
  await esbuildMod.build({
    entryPoints: [esbuildEntry],
    outdir: join(consumerDir, 'dist-esbuild'),
    bundle: true,
    splitting: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    logLevel: 'silent',
  });

  // 4e. Rollup browser consumer build (using relative dist-lib/index.js to stay offline without extra plugin)
  const rollupOut = join(consumerDir, 'dist-rollup');
  writeFileSync(
    join(consumerDir, 'src/rollup-entry.js'),
    `export { Hyperion, FIXED_TIMESTEP, WebGpuUnavailableError } from './../node_modules/hyperion-engine/dist-lib/index.js';
export { BasisTranscoder } from './../node_modules/hyperion-engine/dist-lib/basis.js';
`,
  );
  runBin(
    'rollup/dist/bin/rollup',
    [
      join(consumerDir, 'src/rollup-entry.js'),
      '--format', 'es',
      '--dir', rollupOut,
      '--silent',
    ],
    { cwd: consumerDir, stdio: 'pipe' },
  );

  // 4f. Vanilla ESM parse check on every browser entry file
  for (const rel of ['index.js', ...SUBPATHS.map((s) => `${s}.js`), 'engine-worker.js', 'render-worker.js', 'basis-worker.js']) {
    execFileSync(process.execPath, ['--check', join(pkgInstallDir, 'dist-lib', rel)], { stdio: 'pipe' });
  }

  succeeded = true;
  console.log(JSON.stringify({
    ok: true,
    tarballBytes,
    tarballFileCount: entries.length,
    coreWasmBytes,
    coreDevWasmBytes,
    physicsLiteWasmBytes,
    physicsWasmBytes,
    audioWasmBytes,
    consumerDistAssets: assetFiles.sort(),
    verified: ['npm-pack', 'types-no-webgpu-ambient', 'node-esm-ssr-5wasm', 'vite', 'esbuild', 'rollup', 'vanilla-esm'],
    ...(keepTmp ? { tmpRoot, consumerDir } : {}),
  }, null, 2));
} finally {
  if (!keepTmp || !succeeded) {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}
