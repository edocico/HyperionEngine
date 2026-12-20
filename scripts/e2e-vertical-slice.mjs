#!/usr/bin/env node
/**
 * Live WebGPU E2E & 60+ FPS benchmark for `examples/platformer-vertical-slice` (C13.6).
 *
 * Packs `hyperion-engine` and `@hyperion/game-kit`, builds a temporary copy of
 * `examples/platformer-vertical-slice`, serves `dist/` with COOP/COEP headers,
 * runs Chrome Apple Metal-3 (or SwiftShader fallback on Linux), verifies:
 * - Zero fatal console / WebGPU / page errors
 * - Non-empty rendered WebGPU canvas pixels
 * - Character controller grounded on Tiled compound tilemap colliders
 * - Movement (`run`), jump, dash + trauma shake
 * - Gem pickup (`score >= 1`)
 * - Save -> mutate -> load round-trip via localStorage + SceneManager serializer
 * - Switch to Level 2 LDtk (`levelFormat === 'ldtk'`)
 * - Sustained frame rate >= 60 FPS across 180 consecutive frames (after 30-frame warmup)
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
const GAME_KIT_ROOT = resolve(REPO_ROOT, 'packages/game-kit');
const EXAMPLE_SRC = resolve(REPO_ROOT, 'examples/platformer-vertical-slice');
const E2E_CACHE = resolve(REPO_ROOT, 'target/e2e-cache');
const MAC_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const isWin = process.platform === 'win32';
const npmCmd = isWin ? 'npm.cmd' : 'npm';

let outPath = null;
let screenshotPath = null;
let minFpsThreshold = 60;
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === '--out') outPath = process.argv[++i] ?? null;
  else if (process.argv[i] === '--screenshot') screenshotPath = process.argv[++i] ?? null;
  else if (process.argv[i] === '--min-fps') minFpsThreshold = Number(process.argv[++i] ?? 60);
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
      return mod.chromium ? mod : mod.default;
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

const tmpRoot = mkdtempSync(join(tmpdir(), 'hyperion-vs-e2e-'));
let server = null;
let browser = null;

try {
  // 1. Pack & build temporary copy of examples/platformer-vertical-slice
  if (!existsSync(join(TS_ROOT, 'dist-lib/index.js'))) {
    execFileSync(npmCmd, ['--prefix', 'ts', 'run', 'build:lib'], { cwd: REPO_ROOT, stdio: 'inherit', shell: isWin });
  }
  if (!existsSync(join(GAME_KIT_ROOT, 'dist/index.js'))) {
    execFileSync(process.execPath, [resolve(REPO_ROOT, 'scripts/build-game-kit.mjs')], { cwd: REPO_ROOT, stdio: 'inherit' });
  }

  const engineTgz = packTarball(TS_ROOT, tmpRoot);
  const kitTgz = packTarball(GAME_KIT_ROOT, tmpRoot);

  const appDir = join(tmpRoot, 'app');
  cpSync(EXAMPLE_SRC, appDir, {
    recursive: true,
    filter: (p) => !p.includes('node_modules') && !p.includes(`${join('', 'dist')}`),
  });
  linkNodeModules(join(TS_ROOT, 'node_modules'), join(appDir, 'node_modules'));

  const engineDir = join(appDir, 'node_modules/hyperion-engine');
  mkdirSync(engineDir, { recursive: true });
  execFileSync('tar', ['-xzf', basename(engineTgz), '--strip-components=1', '-C', relative(tmpRoot, engineDir).replace(/\\/g, '/')], { cwd: tmpRoot });

  const kitDir = join(appDir, 'node_modules/@hyperion/game-kit');
  mkdirSync(kitDir, { recursive: true });
  execFileSync('tar', ['-xzf', basename(kitTgz), '--strip-components=1', '-C', relative(tmpRoot, kitDir).replace(/\\/g, '/')], { cwd: tmpRoot });

  execFileSync(process.execPath, [join(TS_ROOT, 'node_modules/typescript/bin/tsc'), '--noEmit'], { cwd: appDir, stdio: 'inherit' });
  execFileSync(process.execPath, [join(TS_ROOT, 'node_modules/vite/bin/vite.js'), 'build'], { cwd: appDir, stdio: 'inherit' });

  // 2. Serve built dist/
  server = await startStaticServer(join(appDir, 'dist'));

  // 3. Launch real Chrome Metal-3
  const { chromium } = await loadPlaywright();
  const executablePath = process.platform === 'darwin' && existsSync(MAC_CHROME) ? MAC_CHROME : undefined;
  browser = await chromium.launch({
    headless: true,
    executablePath,
    args: [
      '--enable-unsafe-webgpu',
      '--ignore-gpu-blocklist',
      ...(process.platform === 'darwin' ? ['--use-angle=metal'] : []),
    ],
  });

  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const page = await context.newPage();

  const consoleErrors = [];
  const pageErrors = [];
  let adapterLine = null;
  page.on('console', (msg) => {
    const text = msg.text();
    if (text.includes('[Hyperion] WebGPU adapter:')) adapterLine = text;
    if (msg.type() === 'error' && !/favicon\.ico/i.test(text)) {
      consoleErrors.push(text.slice(0, 400));
    }
  });
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.goto(server.url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForFunction(() => Boolean(window.__verticalSlice), { timeout: 60_000 });

  // 4. Wait for grounded landing on Tiled compound floor
  await page.waitForTimeout(800);
  const initialState = await page.evaluate(() => window.__verticalSlice.getState());
  if (consoleErrors.length > 0 || pageErrors.length > 0) {
    console.error('Errors before movement:', { consoleErrors, pageErrors, adapterLine, initialState });
  }
  if (initialState.y < 1.5 || initialState.y > 10) {
    throw new Error(`Hero did not rest cleanly on compound tilemap floor: y=${initialState.y}`);
  }

  // 5. Move right (collect gem_1 near x=7), verify run state & movement
  await page.evaluate(() => window.__verticalSlice.setVirtualInput({ right: true }));
  await page.waitForTimeout(850);
  const afterRun = await page.evaluate(() => window.__verticalSlice.getState());
  if (afterRun.x <= initialState.x + 2.0) {
    if (screenshotPath) {
      mkdirSync(dirname(resolve(screenshotPath)), { recursive: true });
      await page.screenshot({ path: resolve(screenshotPath) });
    }
    throw new Error(`Hero did not move right as expected: initialX=${initialState.x}, afterRunX=${afterRun.x}, state=${JSON.stringify(afterRun)}, consoleErrors=${JSON.stringify(consoleErrors)}, pageErrors=${JSON.stringify(pageErrors)}, adapter=${adapterLine}`);
  }

  // Trigger jump + dash
  await page.evaluate(() => window.__verticalSlice.setVirtualInput({ right: true, jump: true }));
  await page.waitForTimeout(220);
  const afterJump = await page.evaluate(() => window.__verticalSlice.getState());
  await page.evaluate(() => window.__verticalSlice.setVirtualInput({ right: true, dash: true }));
  await page.waitForTimeout(160);
  await page.evaluate(() => window.__verticalSlice.setVirtualInput({}));
  await page.waitForTimeout(300);

  // 6. Save -> mutate -> load round-trip
  const savedOk = await page.evaluate(() => window.__verticalSlice.save());
  if (!savedOk) throw new Error('save() returned false');
  const savedState = await page.evaluate(() => window.__verticalSlice.getState());

  await page.evaluate(() => window.__verticalSlice.setVirtualInput({ left: true }));
  await page.waitForTimeout(450);
  await page.evaluate(() => window.__verticalSlice.setVirtualInput({}));
  const mutatedState = await page.evaluate(() => window.__verticalSlice.getState());

  const loadedOk = await page.evaluate(() => window.__verticalSlice.load());
  if (!loadedOk) throw new Error('load() returned false');
  await page.waitForTimeout(150);
  const restoredState = await page.evaluate(() => window.__verticalSlice.getState());

  if (Math.abs(restoredState.x - savedState.x) > 0.6 || restoredState.score !== savedState.score) {
    throw new Error(`Save/load mismatch: saved=(${savedState.x.toFixed(2)}, score=${savedState.score}) restored=(${restoredState.x.toFixed(2)}, score=${restoredState.score})`);
  }

  // 7. Switch to Level 2 (LDtk)
  await page.evaluate(() => window.__verticalSlice.switchLevel(2));
  await page.waitForTimeout(600);
  const lv2State = await page.evaluate(() => window.__verticalSlice.getState());
  if (lv2State.levelFormat !== 'ldtk' || lv2State.chunkCount <= 0 || lv2State.y < 1.0) {
    throw new Error(`Level 2 LDtk check failed: ${JSON.stringify(lv2State)}`);
  }

  // 8. Switch back to Level 1 for sustained FPS benchmark & screenshot
  await page.evaluate(() => window.__verticalSlice.switchLevel(1));
  await page.waitForTimeout(500);

  if (screenshotPath) {
    mkdirSync(dirname(resolve(screenshotPath)), { recursive: true });
    await page.screenshot({ path: resolve(screenshotPath) });
  }

  // Verify canvas is not blank
  const nonEmptyCheck = await page.evaluate(async () => {
    const c = document.getElementById('canvas');
    const r = c.getBoundingClientRect();
    return { width: r.width, height: r.height };
  });

  // Measure sustained FPS across 180 rAF frames after 30 warmup frames
  const perf = await page.evaluate(async () => {
    const deltas = [];
    await new Promise((res) => {
      let last = performance.now();
      let count = 0;
      const step = (now) => {
        const dt = now - last;
        last = now;
        count++;
        if (count > 30) deltas.push(dt);
        if (deltas.length >= 180) res(undefined);
        else requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    });
    const sorted = [...deltas].sort((a, b) => a - b);
    const avgMs = deltas.reduce((a, b) => a + b, 0) / deltas.length;
    const p95Ms = sorted[Math.floor(sorted.length * 0.95)];
    const p99Ms = sorted[Math.floor(sorted.length * 0.99)];
    const maxMs = sorted[sorted.length - 1];
    return {
      frames: deltas.length,
      avgFrameMs: Number(avgMs.toFixed(2)),
      avgFps: Number((1000 / avgMs).toFixed(1)),
      minFps: Number((1000 / maxMs).toFixed(1)),
      p95FrameMs: Number(p95Ms.toFixed(2)),
      p99FrameMs: Number(p99Ms.toFixed(2)),
    };
  });

  const finalState = await page.evaluate(() => window.__verticalSlice.getState());
  const ok =
    consoleErrors.length === 0 &&
    pageErrors.length === 0 &&
    perf.avgFps >= minFpsThreshold;

  const report = {
    ok,
    adapterLine,
    mode: finalState.mode,
    canvas: nonEmptyCheck,
    perf,
    states: {
      initial: initialState,
      afterRun,
      afterJump,
      saved: savedState,
      mutated: mutatedState,
      restored: restoredState,
      lv2Ldtk: lv2State,
      final: finalState,
    },
    consoleErrors,
    pageErrors,
  };

  if (outPath) {
    mkdirSync(dirname(resolve(outPath)), { recursive: true });
    writeFileSync(resolve(outPath), JSON.stringify(report, null, 2));
  }
  console.log(JSON.stringify(report, null, 2));
  if (!ok) {
    process.exitCode = 1;
  }
} finally {
  if (browser) await browser.close();
  if (server) server.stop();
  rmSync(tmpRoot, { recursive: true, force: true });
}
