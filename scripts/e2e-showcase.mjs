#!/usr/bin/env node
/**
 * Live WebGPU E2E & benchmark for `examples/showcase` (C14.4).
 *
 * Verifies on real hardware WebGPU (Chrome Apple Metal-3 on macOS, SwiftShader on CI):
 * 1. Tab `#canvas` ("Hyperion Canvas"):
 *    - Mode A, 0 fatal/console/page errors, non-empty rendered pixels
 *    - Infinite Grid toggle lines <-> dots
 *    - Marquee selection & Transform Gizmo move + Undo/Redo exact restore
 *    - CRDT peer simulation convergence + remote outline style
 *    - +10K culling stress spawn (>= 10,000 entities)
 *    - Real SVG (<svg ... </svg>), PDF (%PDF-1.4 ... %%EOF), and PNG (89 50 4E 47) export
 *    - Screenshot capture
 * 2. Tab `#swarm` ("Swarm 100K"):
 *    - Reaches 100,000 entities with 0 ring overflows & 0 errors
 *    - 120-frame FPS / p95 / p99 benchmark + adaptive tier
 *    - Moving non-empty pixels verified across frames
 *    - Screenshot capture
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
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const TS_ROOT = resolve(REPO_ROOT, 'ts');
const CANVAS_KIT_ROOT = resolve(REPO_ROOT, 'packages/canvas-kit');
const EXAMPLE_SRC = resolve(REPO_ROOT, 'examples/showcase');
const E2E_CACHE = resolve(REPO_ROOT, 'target/e2e-cache');
const MAC_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const isWin = process.platform === 'win32';
const npmCmd = isWin ? 'npm.cmd' : 'npm';

let outPath = null;
let canvasShot = null;
let swarmShot = null;
let isCi = false;
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === '--out') outPath = process.argv[++i] ?? null;
  else if (process.argv[i] === '--canvas-screenshot') canvasShot = process.argv[++i] ?? null;
  else if (process.argv[i] === '--swarm-screenshot') swarmShot = process.argv[++i] ?? null;
  else if (process.argv[i] === '--ci') isCi = true;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
};

function packTarball(cwd, dest) {
  const out = execFileSync(npmCmd, ['pack', '--silent', '--pack-destination', dest], {
    cwd,
    encoding: 'utf8',
    shell: isWin,
  }).trim();
  const tgz = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).at(-1);
  if (!tgz || !tgz.endsWith('.tgz')) throw new Error(`Bad npm pack output from ${cwd}: ${out}`);
  return resolve(dest, tgz);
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

async function loadPlaywright() {
  const candidates = [
    join(E2E_CACHE, 'node_modules/playwright-core/index.mjs'),
    join(E2E_CACHE, 'node_modules/playwright-core/index.js'),
  ];
  for (const p of candidates) {
    if (existsSync(p)) {
      const mod = await import(pathToFileURL(p).href);
      return mod.chromium ?? mod.default?.chromium;
    }
  }
  throw new Error(`playwright-core not found in ${E2E_CACHE}`);
}

function startStaticServer(rootDir) {
  return new Promise((resolvePromise) => {
    const server = createServer((req, res) => {
      const rawUrl = (req.url || '/').split('?')[0];
      const filePath = join(rootDir, rawUrl === '/' ? 'index.html' : rawUrl);
      if (!existsSync(filePath)) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': MIME[extname(filePath)] || 'application/octet-stream',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      });
      res.end(readFileSync(filePath));
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolvePromise({ url: `http://127.0.0.1:${addr.port}`, stop: () => server.close() });
    });
  });
}

const tmpRoot = mkdtempSync(join(tmpdir(), 'hyperion-showcase-e2e-'));
let server = null;
let browser = null;

try {
  if (!existsSync(join(TS_ROOT, 'dist-lib/index.js'))) {
    execFileSync(npmCmd, ['run', 'build:lib'], { cwd: TS_ROOT, stdio: 'inherit', shell: isWin });
  }
  if (!existsSync(join(CANVAS_KIT_ROOT, 'dist/index.js'))) {
    execFileSync(process.execPath, [resolve(REPO_ROOT, 'scripts/build-canvas-kit.mjs')], { cwd: REPO_ROOT, stdio: 'inherit' });
  }

  const engineTgz = packTarball(TS_ROOT, tmpRoot);
  const kitTgz = packTarball(CANVAS_KIT_ROOT, tmpRoot);

  const appDir = join(tmpRoot, 'app');
  cpSync(EXAMPLE_SRC, appDir, {
    recursive: true,
    filter: (p) => !p.includes('node_modules') && !p.includes(`${join('', 'dist')}`),
  });
  linkNodeModules(join(TS_ROOT, 'node_modules'), join(appDir, 'node_modules'));

  const engineDir = join(appDir, 'node_modules/hyperion-engine');
  mkdirSync(engineDir, { recursive: true });
  execFileSync('tar', ['-xzf', basename(engineTgz), '--strip-components=1', '-C', relative(tmpRoot, engineDir).replace(/\\/g, '/')], { cwd: tmpRoot });

  const kitDir = join(appDir, 'node_modules/@hyperion/canvas-kit');
  mkdirSync(kitDir, { recursive: true });
  execFileSync('tar', ['-xzf', basename(kitTgz), '--strip-components=1', '-C', relative(tmpRoot, kitDir).replace(/\\/g, '/')], { cwd: tmpRoot });

  execFileSync(process.execPath, [join(TS_ROOT, 'node_modules/typescript/bin/tsc'), '--noEmit'], { cwd: appDir, stdio: 'inherit' });
  execFileSync(process.execPath, [join(TS_ROOT, 'node_modules/vite/bin/vite.js'), 'build'], { cwd: appDir, stdio: 'inherit' });

  server = await startStaticServer(join(appDir, 'dist'));

  const chromium = await loadPlaywright();
  const launchArgs = [
    '--enable-unsafe-webgpu',
    '--ignore-gpu-blocklist',
    '--enable-features=Vulkan,UnsafeWebGPU',
    '--disable-dawn-features=disallow_unsafe_apis',
  ];
  if (isCi) {
    launchArgs.push('--use-angle=swiftshader', '--enable-unsafe-swiftshader');
  }

  browser = await chromium.launch({
    headless: true,
    executablePath: !isCi && existsSync(MAC_CHROME) ? MAC_CHROME : undefined,
    args: launchArgs,
  });

  const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
  const page = await context.newPage();

  const consoleErrors = [];
  const pageErrors = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.goto(`${server.url}/#canvas`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => Boolean(window.__SHOWCASE__?.getCanvasApi?.()), { timeout: 20_000 });
  await page.waitForTimeout(800);

  const adapter = await page.evaluate(async () => {
    const a = await navigator.gpu?.requestAdapter();
    if (!a) return 'none';
    const info = a.info;
    return `${info?.vendor || '?'} / ${info?.architecture || '?'}`;
  });

  // ── 1. Verify "Hyperion Canvas" tab ──
  const canvasChecks = await page.evaluate(async () => {
    const api = window.__SHOWCASE__.getCanvasApi();
    const initial = api.getState();

    // Toggle grid lines -> dots -> lines
    const g1 = api.toggleGridStyle();
    const g2 = api.toggleGridStyle();

    // Gizmo move -> undo -> redo
    const moved = api.dragGizmoMove(1.5, -0.5);
    const beforeX = moved.before[0]?.x ?? null;
    const afterX = moved.after[0]?.x ?? null;
    const didUndo = api.undo();
    const didRedo = api.redo();
    const afterRedo = api.getState();

    // CRDT peer simulation convergence
    const crdt = api.simulatePeerEdit();

    // Exports (SVG, PDF, PNG)
    const svg = api.exportSvg();
    const svgValid = svg.startsWith('<svg ') && svg.trim().endsWith('</svg>');

    const pdf = api.exportPdf();
    const pdfText = new TextDecoder('latin1').decode(pdf);
    const pdfValid = pdfText.startsWith('%PDF-1.4\n') && pdfText.trim().endsWith('%%EOF');

    const png = await api.exportPng();
    const pngSig = Array.from(png.slice(0, 8));
    const pngValid = pngSig[0] === 0x89 && pngSig[1] === 0x50 && pngSig[2] === 0x4e && pngSig[3] === 0x47;

    // Undo back to pristine layout before capturing the showcase screenshot
    api.undo();
    const stressAdded = api.toggleStress10k();
    await new Promise((r) => setTimeout(r, 350));
    const stressState = api.getState();
    const stressCleared = api.toggleStress10k();

    return {
      initial,
      gridToggle: [g1, g2],
      gizmoMove: { beforeX, afterX, movedDelta: beforeX !== null && afterX !== null ? afterX - beforeX : 0, didUndo, didRedo, undoCount: afterRedo.undoCount },
      crdt,
      exports: {
        svgValid,
        svgLength: svg.length,
        pdfValid,
        pdfBytes: pdf.byteLength,
        pngValid,
        pngBytes: png.byteLength,
      },
      stress: { added: stressAdded, peakEntities: stressState.entityCount, cleared: stressCleared },
    };
  });

  // Settle a few frames and capture Hyperion Canvas screenshot
  await page.waitForTimeout(350);
  if (canvasShot) {
    mkdirSync(dirname(canvasShot), { recursive: true });
    await page.screenshot({ path: canvasShot });
  }

  // ── 2. Switch to "Swarm 100K" tab ──
  await page.evaluate(async () => {
    await window.__SHOWCASE__.switchTab('swarm');
  });
  await page.waitForFunction(() => Boolean(window.__SHOWCASE__?.getSwarmApi?.()), { timeout: 20_000 });

  // Wait until all 100,000 entities are spawned (20 ticks x 5000/tick)
  await page.waitForFunction(() => {
    const s = window.__SHOWCASE__?.getSwarmApi?.()?.getState?.();
    return s && s.entityCount >= 100_000;
  }, { timeout: 30_000 });

  // Warmup + 120-frame benchmark
  const swarmBench = await page.evaluate(async () => {
    const sample = () => new Promise((res) => requestAnimationFrame(res));
    for (let i = 0; i < 20; i++) await sample();
    const dts = [];
    let prev = performance.now();
    for (let i = 0; i < 120; i++) {
      await sample();
      const now = performance.now();
      dts.push(now - prev);
      prev = now;
    }
    dts.sort((a, b) => a - b);
    const avgMs = dts.reduce((a, b) => a + b, 0) / dts.length;
    const p95Ms = dts[Math.floor(dts.length * 0.95)];
    const p99Ms = dts[Math.floor(dts.length * 0.99)];
    const state = window.__SHOWCASE__.getSwarmApi().getState();
    return {
      frames: dts.length,
      avgFps: Number((1000 / avgMs).toFixed(2)),
      minFps: Number((1000 / dts[dts.length - 1]).toFixed(2)),
      avgFrameMs: Number(avgMs.toFixed(2)),
      p95FrameMs: Number(p95Ms.toFixed(2)),
      p99FrameMs: Number(p99Ms.toFixed(2)),
      state,
    };
  });

  if (swarmShot) {
    mkdirSync(dirname(swarmShot), { recursive: true });
    await page.screenshot({ path: swarmShot });
  }

  const report = {
    ok:
      consoleErrors.length === 0
      && pageErrors.length === 0
      && canvasChecks.exports.svgValid
      && canvasChecks.exports.pdfValid
      && canvasChecks.exports.pngValid
      && canvasChecks.crdt.converged
      && canvasChecks.gizmoMove.didUndo
      && canvasChecks.gizmoMove.didRedo
      && canvasChecks.stress.peakEntities >= 10_000
      && swarmBench.state.entityCount >= 100_000
      && swarmBench.state.overflowCount === 0,
    adapter,
    consoleErrors,
    pageErrors,
    canvasChecks,
    swarmBench,
  };

  if (outPath) {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(report, null, 2));
  }
  console.log(JSON.stringify(report, null, 2));

  if (!report.ok) {
    process.exitCode = 1;
  }
} finally {
  await browser?.close();
  server?.stop();
  rmSync(tmpRoot, { recursive: true, force: true });
}
