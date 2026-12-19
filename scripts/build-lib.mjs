#!/usr/bin/env node
/**
 * Builds the standalone ESM distribution of `hyperion-engine` into `ts/dist-lib/`.
 *
 * Uses esbuild (with code-splitting across `index`, `engine-worker`, and `render-worker`)
 * so `.wasm` assets stay separate relocatable files under `dist-lib/wasm/` and worker
 * `new URL("./*-worker.js", import.meta.url)` references stay relative for downstream
 * bundlers and Node 24 ESM consumers alike.
 */
import { createRequire } from 'node:module';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const TS_ROOT = resolve(REPO_ROOT, 'ts');
const OUT_DIR = resolve(TS_ROOT, 'dist-lib');

const CORE_WASM_SRC = resolve(TS_ROOT, 'wasm/hyperion_core.wasm');
const CORE_DEV_WASM_SRC = resolve(TS_ROOT, 'wasm-dev/hyperion_core.wasm');
const PHYSICS_WASM_SRC = resolve(TS_ROOT, 'wasm-physics/hyperion_core.wasm');
const PHYSICS_LITE_WASM_SRC = resolve(TS_ROOT, 'wasm-physics/lite/hyperion_core.wasm');
const AUDIO_WASM_SRC = resolve(TS_ROOT, 'wasm-audio/hyperion_audio.wasm');
const BASIS_WASM_SRC = resolve(TS_ROOT, 'vendor/basis_transcoder.wasm');
const LICENSE_SRC = resolve(REPO_ROOT, 'LICENSE');

for (const [label, path, hint] of [
  ['core WASM', CORE_WASM_SRC, 'fnm exec --using=24 npm --prefix ts run build:wasm:release'],
  ['core-dev WASM', CORE_DEV_WASM_SRC, 'npm --prefix ts run build:wasm:dev'],
  ['physics WASM', PHYSICS_WASM_SRC, 'fnm exec --using=24 npm --prefix ts run build:wasm:physics:release'],
  ['physics-lite WASM', PHYSICS_LITE_WASM_SRC, 'fnm exec --using=24 npm --prefix ts run build:wasm:physics-lite:release'],
  ['audio WASM', AUDIO_WASM_SRC, 'npm --prefix ts run build:wasm:audio:release'],
  ['Basis WASM', BASIS_WASM_SRC, 'ts/vendor/basis_transcoder.wasm'],
  ['LICENSE', LICENSE_SRC, 'LICENSE'],
]) {
  if (!existsSync(path)) {
    console.error(`ERROR: Missing ${label} at ${path}. Run: ${hint}`);
    process.exit(1);
  }
}

const require = createRequire(import.meta.url);
const esbuild = require(resolve(TS_ROOT, 'node_modules/esbuild'));

rmSync(OUT_DIR, { recursive: true, force: true });
mkdirSync(OUT_DIR, { recursive: true });

function hyperionLibPlugin() {
  return {
    name: 'hyperion-lib',
    setup(build) {
      build.onResolve({ filter: /\.wgsl\?raw$/ }, (args) => {
        const cleanRel = args.path.slice(0, -4);
        return {
          path: resolve(args.resolveDir, cleanRel),
          namespace: 'wgsl-raw',
        };
      });

      build.onLoad({ filter: /.*/, namespace: 'wgsl-raw' }, (args) => {
        const contents = readFileSync(args.path, 'utf8');
        return { contents, loader: 'text' };
      });

      build.onResolve({ filter: /^\.\/wasm-asset-(core-dev|core|physics-lite|physics|audio)$/ }, (args) => ({
        path: `${args.path}.js`,
        external: true,
      }));

      build.onLoad({ filter: /worker-bridge\.ts$/ }, (args) => {
        let source = readFileSync(args.path, 'utf8');
        source = source
          .replaceAll('new URL("./engine-worker.ts", import.meta.url)', 'new URL("./engine-worker.js", import.meta.url)')
          .replaceAll("new URL('./engine-worker.ts', import.meta.url)", 'new URL("./engine-worker.js", import.meta.url)')
          .replaceAll('new URL("./render-worker.ts", import.meta.url)', 'new URL("./render-worker.js", import.meta.url)')
          .replaceAll("new URL('./render-worker.ts', import.meta.url)", 'new URL("./render-worker.js", import.meta.url)');
        return { contents: source, loader: 'ts' };
      });

      build.onLoad({ filter: /basis-worker-pool\.ts$/ }, (args) => {
        let source = readFileSync(args.path, 'utf8');
        source = source
          .replaceAll('new URL("./basis-worker.ts", import.meta.url)', 'new URL("./basis-worker.js", import.meta.url)')
          .replaceAll("new URL('./basis-worker.ts', import.meta.url)", 'new URL("./basis-worker.js", import.meta.url)');
        return { contents: source, loader: 'ts' };
      });

      build.onLoad({ filter: /basis-transcoder\.ts$/ }, (args) => {
        let source = readFileSync(args.path, 'utf8');
        source = source
          .replaceAll("'../vendor/basis_transcoder.wasm'", "'./vendor/basis_transcoder.wasm'")
          .replaceAll('"../vendor/basis_transcoder.wasm"', '"./vendor/basis_transcoder.wasm"');
        return { contents: source, loader: 'ts' };
      });

      build.onLoad({ filter: /basis_transcoder\.js$/ }, (args) => {
        const raw = readFileSync(args.path, 'utf8');
        const contents = `const exports = {}; const module = { exports };\n${raw}\nexport default module.exports.default ?? module.exports;\n`;
        return { contents, loader: 'js' };
      });
    },
  };
}

// Pass 1: Browser/Worker runtime ESM with shared chunk splitting
await esbuild.build({
  entryPoints: {
    index: resolve(TS_ROOT, 'src/index.ts'),
    'engine-worker': resolve(TS_ROOT, 'src/engine-worker.ts'),
    'render-worker': resolve(TS_ROOT, 'src/render-worker.ts'),
    'basis-worker': resolve(TS_ROOT, 'src/basis-worker.ts'),
  },
  outdir: OUT_DIR,
  bundle: true,
  splitting: true,
  format: 'esm',
  target: 'es2022',
  platform: 'browser',
  chunkNames: 'chunk-[hash]',
  minifySyntax: true,
  external: ['node:*', 'fs'],
  define: {
    'import.meta.hot': 'false',
    __DEV__: 'false',
  },
  plugins: [hyperionLibPlugin()],
});

// Pass 2: Node asset-pipeline ESM (keeps node:fs / node:path external)
await esbuild.build({
  entryPoints: [resolve(TS_ROOT, 'src/asset-pipeline/index.ts')],
  outfile: resolve(OUT_DIR, 'asset-pipeline.js'),
  bundle: true,
  format: 'esm',
  target: 'node24',
  platform: 'node',
  external: ['node:*'],
});

// Emit lazy WASM asset pointers + binaries + license
writeFileSync(
  resolve(OUT_DIR, 'wasm-asset-core.js'),
  'export const wasmUrl = new URL("./wasm/core.wasm", import.meta.url);\n',
);
writeFileSync(
  resolve(OUT_DIR, 'wasm-asset-core-dev.js'),
  'export const wasmUrl = new URL("./wasm/core-dev.wasm", import.meta.url);\n',
);
writeFileSync(
  resolve(OUT_DIR, 'wasm-asset-physics.js'),
  'export const wasmUrl = new URL("./wasm/physics.wasm", import.meta.url);\n',
);
writeFileSync(
  resolve(OUT_DIR, 'wasm-asset-physics-lite.js'),
  'export const wasmUrl = new URL("./wasm/physics-lite.wasm", import.meta.url);\n',
);
writeFileSync(
  resolve(OUT_DIR, 'wasm-asset-audio.js'),
  'export const wasmUrl = new URL("./wasm/audio.wasm", import.meta.url);\n',
);

const wasmOutDir = resolve(OUT_DIR, 'wasm');
mkdirSync(wasmOutDir, { recursive: true });
copyFileSync(CORE_WASM_SRC, resolve(wasmOutDir, 'core.wasm'));
copyFileSync(CORE_DEV_WASM_SRC, resolve(wasmOutDir, 'core-dev.wasm'));
copyFileSync(PHYSICS_WASM_SRC, resolve(wasmOutDir, 'physics.wasm'));
copyFileSync(PHYSICS_LITE_WASM_SRC, resolve(wasmOutDir, 'physics-lite.wasm'));
copyFileSync(AUDIO_WASM_SRC, resolve(wasmOutDir, 'audio.wasm'));

const vendorOutDir = resolve(OUT_DIR, 'vendor');
mkdirSync(vendorOutDir, { recursive: true });
copyFileSync(BASIS_WASM_SRC, resolve(vendorOutDir, 'basis_transcoder.wasm'));

copyFileSync(LICENSE_SRC, resolve(OUT_DIR, 'LICENSE'));

// Integrity verification
for (const entry of readdirSync(OUT_DIR)) {
  if (!entry.endsWith('.js')) continue;
  const text = readFileSync(join(OUT_DIR, entry), 'utf8');
  const hasRawImport = text
    .split('\n')
    .some((line) => !line.trimStart().startsWith('*') && /(?:from|import\s*\()\s*['"][^'"]*\.wgsl\?raw['"]/.test(line));
  if (
    text.includes('data:application/wasm')
    || text.includes('.accept(')
    || hasRawImport
    || text.includes('"/assets/')
  ) {
    console.error(`ERROR: Disallowed asset reference or inlined WASM found in dist-lib/${entry}`);
    process.exit(1);
  }
}

const coreOutSize = statSync(resolve(wasmOutDir, 'core.wasm')).size;
const coreDevOutSize = statSync(resolve(wasmOutDir, 'core-dev.wasm')).size;
const physicsOutSize = statSync(resolve(wasmOutDir, 'physics.wasm')).size;
const liteOutSize = statSync(resolve(wasmOutDir, 'physics-lite.wasm')).size;
const audioOutSize = statSync(resolve(wasmOutDir, 'audio.wasm')).size;
if (
  coreOutSize !== statSync(CORE_WASM_SRC).size
  || coreDevOutSize !== statSync(CORE_DEV_WASM_SRC).size
  || physicsOutSize !== statSync(PHYSICS_WASM_SRC).size
  || liteOutSize !== statSync(PHYSICS_LITE_WASM_SRC).size
  || audioOutSize !== statSync(AUDIO_WASM_SRC).size
) {
  console.error('ERROR: Emitted WASM sizes do not match source builds');
  process.exit(1);
}

console.log(`dist-lib built cleanly: core.wasm=${coreOutSize}B, core-dev.wasm=${coreDevOutSize}B, physics.wasm=${physicsOutSize}B, physics-lite.wasm=${liteOutSize}B, audio.wasm=${audioOutSize}B`);
