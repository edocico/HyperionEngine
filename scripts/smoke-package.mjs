#!/usr/bin/env node
/**
 * External consumer package smoke test for `hyperion-engine` (P9).
 *
 * Verifies:
 * 1. `npm --prefix ts pack` produces a clean tarball with `dist-lib/` only
 *    (no `src/`, no `*.test.*`, no `*.fixture.*`, no `demo/`, no `wasm-glue-*`,
 *    no leaked `public/` assets, and non-duplicated `core.wasm` & `physics.wasm`).
 * 2. Strict `tsc --noEmit` in a separate consumer project without manual
 *    `"types": ["@webgpu/types"]` succeeds cleanly.
 * 3. Node 24 ESM imports `'hyperion-engine'` and `'hyperion-engine/asset-pipeline'`,
 *    boots both `core` and `physics` WASM builds, verifies `featuresOf`, and
 *    rejects non-exported internal paths (`ERR_PACKAGE_PATH_NOT_EXPORTED`).
 * 4. Consumer `vite build` (configured with `hyperionVite()`) bundles successfully
 *    and emits both `.wasm` binaries and ES-module workers into `dist/assets/`.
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
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const TS_ROOT = resolve(REPO_ROOT, 'ts');
const DIST_LIB = resolve(TS_ROOT, 'dist-lib');
const keepTmp = process.argv.includes('--keep-tmp');

for (const reqPath of [
  resolve(DIST_LIB, 'index.js'),
  resolve(DIST_LIB, 'asset-pipeline.js'),
  resolve(DIST_LIB, 'engine-worker.js'),
  resolve(DIST_LIB, 'render-worker.js'),
  resolve(DIST_LIB, 'wasm/core.wasm'),
  resolve(DIST_LIB, 'wasm/core-dev.wasm'),
  resolve(DIST_LIB, 'wasm/physics.wasm'),
  resolve(DIST_LIB, 'wasm/physics-lite.wasm'),
  resolve(DIST_LIB, 'wasm/audio.wasm'),
  resolve(DIST_LIB, 'types/index.d.ts'),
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

const tmpRoot = mkdtempSync(join(tmpdir(), 'hyperion-pack-smoke-'));
let succeeded = false;

try {
  // 1. Pack tarball via npm pack (pin cache inside tmpRoot for sandbox/offline isolation)
  const npmCache = join(tmpRoot, '.npm-cache');
  const packStdout = execFileSync(
    'npm',
    ['pack', '--silent', '--pack-destination', tmpRoot],
    {
      encoding: 'utf8',
      cwd: TS_ROOT,
      env: { ...process.env, npm_config_cache: npmCache, HOME: tmpRoot },
    },
  ).trim();
  const tgzName = packStdout.split('\n').map((l) => l.trim()).filter(Boolean).at(-1);
  if (!tgzName || !tgzName.endsWith('.tgz')) {
    throw new Error(`Unexpected npm pack output: ${packStdout}`);
  }
  const tgzPath = resolve(tmpRoot, tgzName);
  const tarballBytes = statSync(tgzPath).size;

  // 2. Inspect tarball contents
  const entries = execFileSync('tar', ['-tzf', tgzPath], { encoding: 'utf8' })
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  for (const required of [
    'package/package.json',
    'package/dist-lib/index.js',
    'package/dist-lib/asset-pipeline.js',
    'package/dist-lib/engine-worker.js',
    'package/dist-lib/render-worker.js',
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
    'package/dist-lib/types/asset-pipeline/index.d.ts',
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

  const coreEntries = entries.filter((e) => e.endsWith('/core.wasm'));
  const physicsEntries = entries.filter((e) => e.endsWith('/physics.wasm'));
  if (coreEntries.length !== 1 || physicsEntries.length !== 1) {
    throw new Error(`Expected single core.wasm and physics.wasm in tarball, got core=${coreEntries.length}, physics=${physicsEntries.length}`);
  }

  // 3. Extract into isolated external consumer project
  const consumerDir = join(tmpRoot, 'consumer');
  const consumerNodeModules = join(consumerDir, 'node_modules');
  const pkgInstallDir = join(consumerNodeModules, 'hyperion-engine');
  mkdirSync(pkgInstallDir, { recursive: true });
  mkdirSync(join(consumerDir, 'src'), { recursive: true });

  execFileSync('tar', ['-xzf', tgzPath, '--strip-components=1', '-C', pkgInstallDir]);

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

  // Symlink toolchain/peer packages from ts/node_modules for 100% offline execution
  const tsNodeModules = resolve(TS_ROOT, 'node_modules');
  for (const entry of readdirSync(tsNodeModules)) {
    if (entry === '.vite' || entry === 'hyperion-engine') continue;
    symlinkSync(join(tsNodeModules, entry), join(consumerNodeModules, entry), 'dir');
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
  RenderPrimitiveType,
  FIXED_TIMESTEP,
  loadEngineGlue,
  loadAudioWasmBytes,
  featuresOf,
  type HyperionConfig,
  type RenderPass,
  type FrameState,
  type ResourcePool,
  type LightOptions,
  type PhysicsFrame,
} from 'hyperion-engine';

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
void _lightSample;
void _prim;
void FIXED_TIMESTEP;
void customPass;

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
  void latestPhysics;
  void e;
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
import { Hyperion, FIXED_TIMESTEP, RenderPrimitiveType, loadEngineGlue, loadAudioWasmBytes, featuresOf } from 'hyperion-engine';
import { hyperionVite, generateAssetCode } from 'hyperion-engine/asset-pipeline';

assert.equal(typeof Hyperion.create, 'function');
assert.equal(FIXED_TIMESTEP, 1 / 60);
assert.equal(RenderPrimitiveType.Quad, 0);

const core = await loadEngineGlue('core');
const coreFeatures = featuresOf(core.glue);
assert.equal(coreFeatures.physics2d, false);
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
const audioMod = new WebAssembly.Module(audioBytes);
assert.equal(WebAssembly.Module.imports(audioMod).length, 0);
const audioInst = new WebAssembly.Instance(audioMod, {});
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
const engine = await Hyperion.create({
  canvas: stubCanvas,
  preferredMode: 'C',
  headless: true,
});
assert.equal(engine.hasRenderer, false);
assert.equal(engine.debug, null, 'Production dist-lib build must have engine.debug === null');
engine.destroy();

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

  // 4a. Strict TypeScript check in consumer
  const tscBin = join(consumerNodeModules, '.bin/tsc');
  execFileSync(tscBin, ['--noEmit'], { cwd: consumerDir, stdio: 'inherit' });

  // 4b. Node 24 ESM + dual WASM + private export guard check
  const nodeOut = execFileSync(process.execPath, ['src/node-check.mjs'], {
    cwd: consumerDir,
    encoding: 'utf8',
  }).trim();
  if (!nodeOut.includes('NODE_ESM_CHECK_OK')) {
    throw new Error(`Node ESM check failed: ${nodeOut}`);
  }

  // 4c. Vite consumer build
  const viteBin = join(consumerNodeModules, '.bin/vite');
  execFileSync(viteBin, ['build'], { cwd: consumerDir, stdio: 'pipe' });

  const assetsDir = join(consumerDir, 'dist/assets');
  const assetFiles = readdirSync(assetsDir);
  const distWasmSizes = new Set(
    assetFiles.filter((f) => f.endsWith('.wasm')).map((f) => statSync(join(assetsDir, f)).size),
  );
  if (!distWasmSizes.has(coreWasmBytes) || !distWasmSizes.has(coreDevWasmBytes) || !distWasmSizes.has(physicsLiteWasmBytes) || !distWasmSizes.has(physicsWasmBytes) || !distWasmSizes.has(audioWasmBytes)) {
    throw new Error(`Consumer dist/assets missing core (${coreWasmBytes}), core-dev (${coreDevWasmBytes}), physics-lite (${physicsLiteWasmBytes}), physics (${physicsWasmBytes}), or audio (${audioWasmBytes}) wasm: ${assetFiles.join(', ')}`);
  }
  const hasEngineWorker = assetFiles.some((f) => f.includes('engine-worker') && f.endsWith('.js'));
  const hasRenderWorker = assetFiles.some((f) => f.includes('render-worker') && f.endsWith('.js'));
  if (!hasEngineWorker || !hasRenderWorker) {
    throw new Error(`Consumer dist/assets missing worker chunks: ${assetFiles.join(', ')}`);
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
    ...(keepTmp ? { tmpRoot, consumerDir } : {}),
  }, null, 2));
} finally {
  if (!keepTmp || !succeeded) {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}
