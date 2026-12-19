#!/usr/bin/env node
/**
 * Builds the standalone ESM distribution of `hyperion-engine` into `ts/dist-lib/`.
 *
 * Emits:
 * - Pass 1a (`ts/dist-lib/`): Browser ESM bundles with `platform-io.browser.ts`
 *   (strictly zero `node:*` imports, 100% relative imports for Vanilla ESM / Webpack 5 /
 *   Next.js / Rollup / esbuild / Vite), sourcemaps, worker chunks, and modular subpaths.
 * - Pass 1b (`ts/dist-lib/node/`): Node ESM bundles with real `node:fs/promises`
 *   support sharing the single copy of `../wasm/*.wasm` and `../vendor/basis_transcoder.wasm`.
 * - Pass 2 (`ts/dist-lib/asset-pipeline.js`): Node build-time asset & Vite plugin bundle.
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
const NODE_OUT_DIR = resolve(OUT_DIR, 'node');

const CORE_WASM_SRC = resolve(TS_ROOT, 'wasm/hyperion_core.wasm');
const CORE_DEV_WASM_SRC = resolve(TS_ROOT, 'wasm-dev/hyperion_core.wasm');
const PHYSICS_WASM_SRC = resolve(TS_ROOT, 'wasm-physics/hyperion_core.wasm');
const PHYSICS_LITE_WASM_SRC = resolve(TS_ROOT, 'wasm-physics/lite/hyperion_core.wasm');
const AUDIO_WASM_SRC = resolve(TS_ROOT, 'wasm-audio/hyperion_audio.wasm');
const BASIS_WASM_SRC = resolve(TS_ROOT, 'vendor/basis_transcoder.wasm');
const LICENSE_SRC = resolve(REPO_ROOT, 'LICENSE');

for (const [label, path, hint] of [
  ['core WASM', CORE_WASM_SRC, 'npm --prefix ts run build:wasm:release'],
  ['core-dev WASM', CORE_DEV_WASM_SRC, 'npm --prefix ts run build:wasm:dev'],
  ['physics WASM', PHYSICS_WASM_SRC, 'npm --prefix ts run build:wasm:physics:release'],
  ['physics-lite WASM', PHYSICS_LITE_WASM_SRC, 'npm --prefix ts run build:wasm:physics-lite:release'],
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
mkdirSync(NODE_OUT_DIR, { recursive: true });

const SUBPATH_ENTRIES = {
  index: resolve(TS_ROOT, 'src/index.ts'),
  physics: resolve(TS_ROOT, 'src/subpaths/physics.ts'),
  'physics-lite': resolve(TS_ROOT, 'src/subpaths/physics-lite.ts'),
  basis: resolve(TS_ROOT, 'src/subpaths/basis.ts'),
  lighting: resolve(TS_ROOT, 'src/subpaths/lighting.ts'),
  audio: resolve(TS_ROOT, 'src/subpaths/audio.ts'),
  replay: resolve(TS_ROOT, 'src/subpaths/replay.ts'),
  debug: resolve(TS_ROOT, 'src/subpaths/debug.ts'),
};

function createHyperionLibPlugin({ targetEnv }) {
  const isBrowser = targetEnv === 'browser';
  const relPrefix = isBrowser ? './' : '../';
  return {
    name: `hyperion-lib-${targetEnv}`,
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

      if (isBrowser) {
        build.onResolve({ filter: /^(?:\.\.?\/)+platform-io$/ }, () => ({
          path: resolve(TS_ROOT, 'src/platform-io.browser.ts'),
        }));
      }

      build.onResolve({ filter: /^(?:\.\.?\/)+wasm-asset-(core-dev|core|physics-lite|physics|audio)$/ }, (args) => {
        const base = args.path.split('/').pop();
        return {
          path: `./${base}.js`,
          external: true,
        };
      });

      build.onLoad({ filter: /worker-bridge\.ts$/ }, (args) => {
        let source = readFileSync(args.path, 'utf8');
        source = source
          .replaceAll('new URL("./engine-worker.ts", import.meta.url)', `new URL("${relPrefix}engine-worker.js", import.meta.url)`)
          .replaceAll("new URL('./engine-worker.ts', import.meta.url)", `new URL("${relPrefix}engine-worker.js", import.meta.url)`)
          .replaceAll('new URL("./render-worker.ts", import.meta.url)', `new URL("${relPrefix}render-worker.js", import.meta.url)`)
          .replaceAll("new URL('./render-worker.ts', import.meta.url)", `new URL("${relPrefix}render-worker.js", import.meta.url)`);
        return { contents: source, loader: 'ts' };
      });

      build.onLoad({ filter: /basis-worker-pool\.ts$/ }, (args) => {
        let source = readFileSync(args.path, 'utf8');
        source = source
          .replaceAll('new URL("./basis-worker.ts", import.meta.url)', `new URL("${relPrefix}basis-worker.js", import.meta.url)`)
          .replaceAll("new URL('./basis-worker.ts', import.meta.url)", `new URL("${relPrefix}basis-worker.js", import.meta.url)`);
        return { contents: source, loader: 'ts' };
      });

      build.onLoad({ filter: /basis-transcoder\.ts$/ }, (args) => {
        let source = readFileSync(args.path, 'utf8');
        source = source
          .replaceAll("'../vendor/basis_transcoder.wasm'", `'${relPrefix}vendor/basis_transcoder.wasm'`)
          .replaceAll('"../vendor/basis_transcoder.wasm"', `"${relPrefix}vendor/basis_transcoder.wasm"`);
        return { contents: source, loader: 'ts' };
      });

      build.onLoad({ filter: /basis_transcoder\.js$/ }, (args) => {
        const raw = readFileSync(args.path, 'utf8');
        if (!raw.includes('require("fs")')) {
          throw new Error(`Expected require("fs") in ${args.path}; inspect vendored basis_transcoder.js`);
        }
        if (isBrowser) {
          const nodeFlag = 'var ENVIRONMENT_IS_NODE=globalThis.process?.versions?.node&&globalThis.process?.type!="renderer";';
          if (!raw.includes(nodeFlag)) {
            throw new Error(`Expected ENVIRONMENT_IS_NODE guard in ${args.path}; inspect vendored basis_transcoder.js`);
          }
          const patched = raw
            .replace(nodeFlag, 'var ENVIRONMENT_IS_NODE=false;')
            .replaceAll('require("fs")', 'null');
          const contents = `const exports = {}; const module = { exports };\n${patched}\nexport default module.exports.default ?? module.exports;\n`;
          return { contents, loader: 'js' };
        }
        const patched = raw.replaceAll('require("fs")', '__hyperionNodeFs');
        const contents = [
          "import * as __hyperionNodeFs from 'node:fs';",
          "import { dirname as __hyperionDirname } from 'node:path';",
          "import { fileURLToPath as __hyperionFileURLToPath } from 'node:url';",
          'const __dirname = __hyperionDirname(__hyperionFileURLToPath(import.meta.url));',
          'const exports = {}; const module = { exports };',
          patched,
          'export default module.exports.default ?? module.exports;',
        ].join('\n');
        return { contents, loader: 'js' };
      });
    },
  };
}

// Pass 1a: Browser/Worker runtime ESM (zero node:* imports, relative chunks + sourcemaps)
await esbuild.build({
  entryPoints: {
    ...SUBPATH_ENTRIES,
    'engine-worker': resolve(TS_ROOT, 'src/engine-worker.ts'),
    'render-worker': resolve(TS_ROOT, 'src/render-worker.ts'),
    'basis-worker': resolve(TS_ROOT, 'src/basis-worker.ts'),
  },
  outdir: OUT_DIR,
  bundle: true,
  splitting: true,
  sourcemap: true,
  format: 'esm',
  target: 'es2022',
  platform: 'browser',
  chunkNames: 'chunk-[hash]',
  minifySyntax: true,
  define: {
    'import.meta.hot': 'false',
    __DEV__: 'false',
  },
  plugins: [createHyperionLibPlugin({ targetEnv: 'browser' })],
});

// Pass 1b: Node runtime ESM (real node:fs/promises, shares ../wasm/*.wasm)
await esbuild.build({
  entryPoints: { ...SUBPATH_ENTRIES },
  outdir: NODE_OUT_DIR,
  bundle: true,
  splitting: true,
  sourcemap: true,
  format: 'esm',
  target: 'node20',
  platform: 'node',
  external: ['node:*'],
  chunkNames: 'chunk-[hash]',
  minifySyntax: true,
  define: {
    'import.meta.hot': 'false',
    __DEV__: 'false',
  },
  plugins: [createHyperionLibPlugin({ targetEnv: 'node' })],
});

// Pass 2: Node asset-pipeline ESM (keeps node:fs / node:path external)
await esbuild.build({
  entryPoints: [resolve(TS_ROOT, 'src/asset-pipeline/index.ts')],
  outfile: resolve(OUT_DIR, 'asset-pipeline.js'),
  bundle: true,
  sourcemap: true,
  format: 'esm',
  target: 'node20',
  platform: 'node',
  external: ['node:*'],
});

// Emit lazy WASM asset pointers for browser (./wasm/*.wasm) and Node (../wasm/*.wasm)
const WASM_ASSET_MAP = [
  ['wasm-asset-core.js', 'core.wasm'],
  ['wasm-asset-core-dev.js', 'core-dev.wasm'],
  ['wasm-asset-physics.js', 'physics.wasm'],
  ['wasm-asset-physics-lite.js', 'physics-lite.wasm'],
  ['wasm-asset-audio.js', 'audio.wasm'],
];
for (const [jsName, wasmName] of WASM_ASSET_MAP) {
  writeFileSync(
    resolve(OUT_DIR, jsName),
    `export const wasmUrl = new URL("./wasm/${wasmName}", import.meta.url);\n`,
  );
  writeFileSync(
    resolve(NODE_OUT_DIR, jsName),
    `export const wasmUrl = new URL("../wasm/${wasmName}", import.meta.url);\n`,
  );
}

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

// Integrity verification — browser dist-lib/*.js must have zero node:* references,
// zero bare specifiers, zero inlined WASM, zero raw WGSL imports, and matching .js.map.
const STATIC_IMPORT_RE = /(?:^|\n)\s*(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;
for (const entry of readdirSync(OUT_DIR)) {
  if (!entry.endsWith('.js')) continue;
  const text = readFileSync(join(OUT_DIR, entry), 'utf8');
  const isAssetPipeline = entry === 'asset-pipeline.js';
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
  if (!isAssetPipeline) {
    if (
      text.includes('node:fs')
      || text.includes('node:path')
      || text.includes('node:url')
      || text.includes('node:module')
      || text.includes('require("fs")')
      || /from\s+['"](?:fs|path)['"]/.test(text)
    ) {
      console.error(`ERROR: Node-only reference leaked into browser bundle dist-lib/${entry}`);
      process.exit(1);
    }
    const hasUnresolvedBasis = text
      .split('\n')
      .some((line) => !line.trimStart().startsWith('//') && !line.trimStart().startsWith('*') && line.includes('basis_transcoder.js'));
    if (hasUnresolvedBasis) {
      console.error(`ERROR: Unresolved basis_transcoder.js reference leaked into dist-lib/${entry}`);
      process.exit(1);
    }
    for (const match of text.matchAll(STATIC_IMPORT_RE)) {
      const spec = match[1];
      if (!spec.startsWith('./') && !spec.startsWith('../')) {
        console.error(`ERROR: Bare import '${spec}' in browser bundle dist-lib/${entry} (breaks Vanilla ESM)`);
        process.exit(1);
      }
    }
  }
  if (!entry.startsWith('wasm-asset-') && !existsSync(join(OUT_DIR, `${entry}.map`))) {
    console.error(`ERROR: Missing sourcemap dist-lib/${entry}.map`);
    process.exit(1);
  }
}

for (const entry of readdirSync(NODE_OUT_DIR)) {
  if (!entry.endsWith('.js') || entry.startsWith('wasm-asset-')) continue;
  if (!existsSync(join(NODE_OUT_DIR, `${entry}.map`))) {
    console.error(`ERROR: Missing sourcemap dist-lib/node/${entry}.map`);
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

console.log(`dist-lib built cleanly (browser + node + sourcemaps): core.wasm=${coreOutSize}B, core-dev.wasm=${coreDevOutSize}B, physics.wasm=${physicsOutSize}B, physics-lite.wasm=${liteOutSize}B, audio.wasm=${audioOutSize}B`);
