#!/usr/bin/env node
/**
 * Real-runtime & strict-TypeScript smoke test for `@hyperion/react` (React 19 StrictMode),
 * `@hyperion/svelte` (Svelte 5 compiler + action/store runtime), and `@hyperion/vue` (Vue 3).
 *
 * Installs peer framework packages into the gitignored `target/bundler-smoke-cache`
 * so `ts/package.json` stays lean.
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
const CACHE_DIR = resolve(REPO_ROOT, 'target/bundler-smoke-cache');
const isWin = process.platform === 'win32';
const npmCmd = isWin ? 'npm.cmd' : 'npm';

function runNpm(args, opts = {}) {
  return execFileSync(npmCmd, args, { shell: isWin, ...opts });
}

function packTarball(cwd, dest) {
  const out = runNpm(['pack', '--silent', '--pack-destination', dest], {
    encoding: 'utf8',
    cwd,
  }).trim();
  const tgz = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).at(-1);
  if (!tgz || !tgz.endsWith('.tgz')) throw new Error(`Bad npm pack output from ${cwd}: ${out}`);
  return resolve(dest, tgz);
}

function linkNodeModules(srcDir, dstDir, skip = new Set()) {
  if (!existsSync(srcDir)) return;
  mkdirSync(dstDir, { recursive: true });
  const linkType = isWin ? 'junction' : 'dir';
  for (const entry of readdirSync(srcDir)) {
    if (skip.has(entry) || entry === '.vite' || entry === 'hyperion-engine' || entry === '@hyperion') continue;
    const dst = join(dstDir, entry);
    if (existsSync(dst)) continue;
    symlinkSync(join(srcDir, entry), dst, linkType);
  }
}

function ensureWrapperDeps() {
  const pkgJsonPath = join(CACHE_DIR, 'package.json');
  const existing = existsSync(pkgJsonPath)
    ? JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
    : { name: 'hyperion-bundler-smoke-cache', private: true, version: '0.0.0', dependencies: {} };

  const needed = {
    react: '^19.1.0',
    'react-dom': '^19.1.0',
    '@types/react': '^19.1.0',
    '@types/react-dom': '^19.1.0',
    vue: '^3.5.13',
    svelte: '^5.20.0',
    'happy-dom': '^17.4.4',
  };
  let changed = false;
  existing.dependencies = existing.dependencies ?? {};
  for (const [k, v] of Object.entries(needed)) {
    if (!existing.dependencies[k]) {
      existing.dependencies[k] = v;
      changed = true;
    }
  }
  const requiredPaths = [
    join(CACHE_DIR, 'node_modules/vue/package.json'),
    join(CACHE_DIR, 'node_modules/svelte/package.json'),
    join(CACHE_DIR, 'node_modules/happy-dom/package.json'),
    join(CACHE_DIR, 'node_modules/react/package.json'),
    join(CACHE_DIR, 'node_modules/react-dom/package.json'),
  ];
  if (!changed && requiredPaths.every((p) => existsSync(p))) return;

  console.log(`[smoke-wrappers] Installing Vue/Svelte/happy-dom into ${CACHE_DIR}...`);
  mkdirSync(CACHE_DIR, { recursive: true });
  writeFileSync(pkgJsonPath, JSON.stringify(existing, null, 2));
  runNpm(['install', '--no-audit', '--no-fund'], { cwd: CACHE_DIR, stdio: 'inherit' });
}

const tmpRoot = mkdtempSync(join(tmpdir(), 'hyperion-wrappers-smoke-'));
try {
  ensureWrapperDeps();

  // 1. Validate package.json invariants and pack all tarballs
  const engineTgz = packTarball(TS_ROOT, tmpRoot);
  const tarballs = {};
  for (const name of ['react', 'svelte', 'vue']) {
    const pkgDir = resolve(REPO_ROOT, 'packages', name);
    const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
    if (Object.keys(pkg.dependencies ?? {}).length > 0) {
      throw new Error(`@hyperion/${name} must have zero runtime dependencies`);
    }
    if (!pkg.peerDependencies?.['hyperion-engine']) {
      throw new Error(`@hyperion/${name} must list hyperion-engine in peerDependencies`);
    }
    tarballs[name] = packTarball(pkgDir, tmpRoot);
  }

  // 2. Unpack into shared consumer directory with real React 19, Vue 3, Svelte 5
  const consumerDir = join(tmpRoot, 'consumer');
  mkdirSync(join(consumerDir, 'src'), { recursive: true });
  linkNodeModules(join(CACHE_DIR, 'node_modules'), join(consumerDir, 'node_modules'));
  linkNodeModules(join(TS_ROOT, 'node_modules'), join(consumerDir, 'node_modules'));

  const unpack = (tgz, sub) => {
    const dst = join(consumerDir, 'node_modules', sub);
    mkdirSync(dst, { recursive: true });
    execFileSync('tar', ['-xzf', basename(tgz), '--strip-components=1', '-C', relative(tmpRoot, dst).replace(/\\/g, '/')], { cwd: tmpRoot });
    return dst;
  };

  unpack(engineTgz, 'hyperion-engine');
  for (const name of ['react', 'svelte', 'vue']) {
    const dst = unpack(tarballs[name], `@hyperion/${name}`);
    if (existsSync(join(dst, 'src')) || existsSync(join(dst, 'types-shims'))) {
      throw new Error(`Tarball leak in @hyperion/${name}`);
    }
    execFileSync(process.execPath, ['--check', join(dst, 'dist/index.js')], { stdio: 'pipe' });
  }

  // 3. Strict TypeScript check against real @types/react, vue, svelte
  writeFileSync(join(consumerDir, 'package.json'), JSON.stringify({ name: 'wrappers-smoke', private: true, type: 'module' }, null, 2));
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
    join(consumerDir, 'src/typecheck.ts'),
    `import { HyperionCanvas as ReactCanvas, useHyperion, useEntity, useSelection, useHyperionHook, useHyperionStats } from '@hyperion/react';
import { hyperionCanvas, createHyperionStore, createSelectionStore, createStatsStore } from '@hyperion/svelte';
import { HyperionCanvas as VueCanvas, useHyperion as useVueHyperion, useHyperionContext, useEntity as useVueEntity, useSelection as useVueSelection } from '@hyperion/vue';
export { ReactCanvas, useHyperion, useEntity, useSelection, useHyperionHook, useHyperionStats, hyperionCanvas, createHyperionStore, createSelectionStore, createStatsStore, VueCanvas, useVueHyperion, useHyperionContext, useVueEntity, useVueSelection };
`,
  );
  execFileSync(process.execPath, [join(TS_ROOT, 'node_modules/typescript/bin/tsc'), '--noEmit'], {
    cwd: consumerDir,
    stdio: 'pipe',
  });

  // 4. Real Svelte 5 compiler check
  const svelteCompiler = await import(pathToFileURL(join(CACHE_DIR, 'node_modules/svelte/src/compiler/index.js')).href);
  const compiled = svelteCompiler.compile(
    `<script lang="ts">
  import { hyperionCanvas, createHyperionStore } from '@hyperion/svelte';
  const store = createHyperionStore();
</script>
<div use:hyperionCanvas={{ config: { headless: true } }} data-status={$store.status}></div>
`,
    { filename: 'App.svelte' },
  );
  if (!compiled.js?.code?.includes('hyperionCanvas')) {
    throw new Error('Svelte 5 compiler output missing hyperionCanvas action');
  }

  // 5. Real runtime tests inside happy-dom (React 19 StrictMode, Vue 3, Svelte action/store)
  writeFileSync(
    join(consumerDir, 'run-runtime.mjs'),
    `import { GlobalWindow } from 'happy-dom';

const win = new GlobalWindow({ url: 'http://localhost/' });
globalThis.window = win;
globalThis.document = win.document;
globalThis.Node = win.Node;
globalThis.Element = win.Element;
globalThis.HTMLElement = win.HTMLElement;
globalThis.SVGElement = win.SVGElement;
globalThis.MathMLElement = win.MathMLElement;
globalThis.HTMLDivElement = win.HTMLDivElement;
globalThis.HTMLCanvasElement = win.HTMLCanvasElement;
globalThis.Event = win.Event;
globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 16);
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const { default: React, StrictMode, act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { createApp, h, defineComponent } = await import('vue');
const { HyperionCanvas: ReactCanvas, useEntity, useHyperionContext, useSelection } = await import('@hyperion/react');
const { HyperionCanvas: VueCanvas, useHyperionContext: useVueCtx, useSelection: useVueSel } = await import('@hyperion/vue');
const { hyperionCanvas, createHyperionStore } = await import('@hyperion/svelte');

// ── A. React 19 <StrictMode> real double-mount verification ──
const reactContainer = document.createElement('div');
document.body.appendChild(reactContainer);
let readyCount = 0;
let liveEngine = null;
const errors = [];
let seenSelection = [];

const ReactChild = () => {
  const { engine, status } = useHyperionContext();
  const sel = useSelection();
  useEntity((e) => { e.position(2, 3); });
  seenSelection = sel;
  return React.createElement('span', { 'data-status': status, 'data-has-engine': Boolean(engine) });
};

const root = createRoot(reactContainer);
await act(async () => {
  root.render(
    React.createElement(
      StrictMode,
      null,
      React.createElement(
        ReactCanvas,
        {
          config: { headless: true, preferredMode: 'C' },
          onReady: (eng) => { readyCount += 1; liveEngine = eng; },
          onError: (err) => { errors.push(['react', err]); console.error('[react onError]', err); },
        },
        React.createElement(ReactChild),
      ),
    ),
  );
  await new Promise((r) => setTimeout(r, 300));
});
// Extra flush so React useEntity effect runs after onReady state update
await act(async () => {
  await new Promise((r) => setTimeout(r, 50));
});

const reactCanvases = reactContainer.querySelectorAll('canvas');
if (errors.length > 0) throw new Error('Wrapper mount errors: ' + errors.map(([k, e]) => k + ': ' + (e?.stack || e)).join('; '));
if (reactCanvases.length !== 1) throw new Error('Expected 1 canvas after React StrictMode, got ' + reactCanvases.length);
if (!liveEngine || liveEngine.stats.entityCount !== 1) throw new Error('Expected 1 live entity in React StrictMode, got ' + liveEngine?.stats?.entityCount);
if (!Array.isArray(seenSelection)) throw new Error('Expected useSelection() array in headless mode');

await act(async () => {
  root.unmount();
  await new Promise((r) => setTimeout(r, 50));
});
if (reactContainer.querySelectorAll('canvas').length !== 0) throw new Error('Expected 0 canvases after React unmount');

// ── B. Vue 3 real mount/inject/unmount verification ──
const vueEl = document.createElement('div');
document.body.appendChild(vueEl);
let vueEngine = null;
const VueChild = defineComponent({
  setup() {
    const ctx = useVueCtx();
    const sel = useVueSel();
    return () => h('span', { 'data-status': ctx.status.value, 'data-sel': sel.value.length });
  },
});
const vueApp = createApp({
  render() {
    return h(VueCanvas, {
      config: { headless: true, preferredMode: 'C' },
      onReady: (eng) => { vueEngine = eng; },
      onError: (err) => { errors.push(['vue', err]); console.error('[vue onError]', err); },
    }, { default: () => h(VueChild) });
  },
});
vueApp.mount(vueEl);
await new Promise((r) => setTimeout(r, 300));
if (errors.length > 0) throw new Error('Vue mount errors: ' + errors.map(([k, e]) => k + ': ' + (e?.stack || e)).join('; '));
if (!vueEngine || vueEl.querySelectorAll('canvas').length !== 1) {
  throw new Error('Vue 3 HyperionCanvas failed to mount cleanly');
}
vueApp.unmount();
if (vueEl.querySelectorAll('canvas').length !== 0) throw new Error('Expected 0 canvases after Vue unmount');

// ── C. Svelte action & store real runtime verification ──
const svelteDiv = document.createElement('div');
document.body.appendChild(svelteDiv);
let svelteEngine = null;
const action = hyperionCanvas(svelteDiv, {
  config: { headless: true, preferredMode: 'C' },
  onReady: (eng) => { svelteEngine = eng; },
  onError: (err) => { errors.push(['svelte', err]); console.error('[svelte onError]', err); },
});
await new Promise((r) => setTimeout(r, 300));
if (errors.length > 0) throw new Error('Svelte mount errors: ' + errors.map(([k, e]) => k + ': ' + (e?.stack || e)).join('; '));
if (!svelteEngine || svelteDiv.querySelectorAll('canvas').length !== 1) {
  throw new Error('Svelte hyperionCanvas action failed to mount cleanly');
}
action.destroy();
if (svelteDiv.querySelectorAll('canvas').length !== 0) throw new Error('Expected 0 canvases after Svelte destroy');

const svelteStore = createHyperionStore();
const svelteCanvas = document.createElement('canvas');
const mounted = await svelteStore.mount(svelteCanvas, { headless: true, preferredMode: 'C' });
if (!mounted) throw new Error('Svelte createHyperionStore.mount failed');
svelteStore.destroy();

console.log(JSON.stringify({
  ok: true,
  reactStrictMode: { readyCount, survivingCanvases: 1, unmountedCleanly: true },
  vue3: { mounted: true, unmountedCleanly: true },
  svelte5: { compiled: true, actionMounted: true, storeMounted: true },
}));
`,
  );
  execFileSync(process.execPath, ['run-runtime.mjs'], {
    cwd: consumerDir,
    stdio: 'inherit',
  });

  // 6. Real Vite consumer build importing all 3 wrappers with hyperionVite()
  writeFileSync(
    join(consumerDir, 'vite.config.mjs'),
    `import { defineConfig } from 'vite';
import { hyperionVite } from 'hyperion-engine/asset-pipeline';
export default defineConfig({ plugins: [hyperionVite()] });
`,
  );
  writeFileSync(join(consumerDir, 'index.html'), '<!doctype html><html><body><script type="module" src="/src/typecheck.ts"></script></body></html>');
  execFileSync(process.execPath, [join(TS_ROOT, 'node_modules/vite/bin/vite.js'), 'build'], {
    cwd: consumerDir,
    stdio: 'pipe',
  });
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
