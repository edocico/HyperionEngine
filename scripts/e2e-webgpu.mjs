#!/usr/bin/env node
/**
 * Playwright WebGPU E2E verification runner (C11.6).
 *
 * Installs `playwright-core` into gitignored `target/e2e-cache` if absent so
 * `ts/package.json` stays lean with zero extra runtime or dev dependencies.
 *
 * Usage:
 *   node scripts/e2e-webgpu.mjs --ci [--url http://localhost:5173] [--out target/gpu-check/e2e.json]
 *   node scripts/e2e-webgpu.mjs --full-matrix [--url http://localhost:5173] [--out target/gpu-check/c11-chrome-metal3.json]
 *
 * Flags:
 *   --ci           Headless SwiftShader WebGPU smoke matrix: Mode B (`Rendering FX`, `Debug Tools`,
 *                  `Lifecycle` — covers all 41 checks incl. C4/C9/C10/C11/C12 without duplicating
 *                  dedicated-GPUDevice checks), Mode C (`Scene Graph`, `Debug Tools`), Mode A
 *                  (`Debug Tools`) + `WebGpuUnavailableError` negative check.
 *   --full-matrix  All 6 bench URLs (`?mode=B&bench`, `?mode=C&bench`, `?mode=A&bench`, `?mode=auto&bench`,
 *                  `?physics&mode=B&bench`, `?physics&mode=A&bench`) + `?physics&mode=B` (11th `Physics` tab)
 *                  across EVERY tab + `WebGpuUnavailableError` negative check.
 *   --url <url>    Use an already running Vite dev server instead of spawning one.
 *   --out <file>   Write full JSON report to `<file>`.
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const E2E_CACHE = resolve(REPO_ROOT, 'target/e2e-cache');
const ANTI_RELOAD_PATH = resolve(REPO_ROOT, '.claude/skills/gpu-check/scripts/anti-reload-init.js');
const TAB_RUNNER_PATH = resolve(REPO_ROOT, '.claude/skills/gpu-check/scripts/tab-runner.js');
const MAC_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

function parseArgs(argv) {
  const opts = {
    ci: false,
    fullMatrix: false,
    url: null,
    out: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--ci') opts.ci = true;
    else if (a === '--full-matrix') opts.fullMatrix = true;
    else if (a === '--url') opts.url = argv[++i] ?? null;
    else if (a === '--out') opts.out = argv[++i] ?? null;
  }
  if (!opts.ci && !opts.fullMatrix) {
    opts.fullMatrix = true;
  }
  return opts;
}

async function loadPlaywrightCore() {
  const candidates = [
    process.env.PLAYWRIGHT_MODULE || null,
    join(E2E_CACHE, 'node_modules/playwright-core/index.mjs'),
    join(E2E_CACHE, 'node_modules/playwright-core/index.js'),
  ].filter(Boolean);

  for (const p of candidates) {
    if (existsSync(p)) {
      const mod = await import(pathToFileURL(p).href);
      return mod.chromium ? mod : mod.default;
    }
  }

  console.log(`[e2e-webgpu] Installing playwright-core into ${E2E_CACHE}...`);
  mkdirSync(E2E_CACHE, { recursive: true });
  const cachePkg = join(E2E_CACHE, 'package.json');
  if (!existsSync(cachePkg)) {
    writeFileSync(
      cachePkg,
      JSON.stringify({ name: 'hyperion-e2e-cache', private: true, version: '0.0.0' }, null, 2),
    );
  }
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  execFileSync(npmCmd, ['install', '--no-save', '--no-audit', '--no-fund', 'playwright-core'], {
    cwd: E2E_CACHE,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  const entry = [
    join(E2E_CACHE, 'node_modules/playwright-core/index.mjs'),
    join(E2E_CACHE, 'node_modules/playwright-core/index.js'),
  ].find((p) => existsSync(p));
  if (!entry) {
    throw new Error(`playwright-core installed in ${E2E_CACHE} but neither index.mjs nor index.js found`);
  }
  const mod = await import(pathToFileURL(entry).href);
  return mod.chromium ? mod : mod.default;
}

async function waitForServer(baseUrl, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(baseUrl);
      if (res.ok) return;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Timed out waiting for Vite server at ${baseUrl}`);
}

const START_TIME = Date.now();
function logProgress(msg) {
  process.stderr.write(`[e2e-webgpu] [+${Date.now() - START_TIME}ms] ${msg}\n`);
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms waiting for ${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function startDevServer(port = 5173) {
  const baseUrl = `http://localhost:${port}`;
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const child = spawn(npmCmd, ['--prefix', 'ts', 'run', 'dev', '--', '--strictPort', '--port', String(port)], {
    cwd: REPO_ROOT,
    stdio: 'pipe',
    detached: process.platform !== 'win32',
    shell: process.platform === 'win32',
  });
  let stderr = '';
  child.stdout?.on('data', () => {});
  child.stderr?.on('data', (chunk) => { stderr += String(chunk); });
  const stop = () => {
    if (process.platform !== 'win32' && child.pid) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
    } else {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
    }
    child.unref();
  };
  try {
    await waitForServer(baseUrl);
  } catch (err) {
    stop();
    throw new Error(`${err.message}\n${stderr}`);
  }
  return { baseUrl, stop };
}

function isFatalConsoleError(msg, ciMode = false) {
  if (/favicon\.ico/i.test(msg)) return false;
  // Expected error from C9.3 device.lost recovery test in Lifecycle tab
  if (/\[Hyperion\] (?:GPU device lost|Device lost callback): (?:Device was destroyed\.?|destroyed)/i.test(msg)) return false;
  // Expected warning from negative WebGPU-unavailable check or indirect-first-instance test
  if (/lacks 'indirect-first-instance'/i.test(msg)) return false;
  // Expected warning when CI intentionally requests --use-webgpu-adapter=swiftshader
  if (ciMode && /^\[Hyperion\] WebGPU adapter:.*SOFTWARE FALLBACK/i.test(msg)) return false;
  return /WebGPU|validation error|GPUValidationError|LeakDetector|GPU device lost:|Device lost callback:|\[Invalid (?:Device|Texture|Buffer|CommandBuffer)\]/i.test(msg);
}

async function runPageChecks(browser, baseUrl, query, tabsOnly, antiReloadCode, tabRunnerFnCode, ciMode) {
  const viewport = ciMode ? { width: 640, height: 480 } : { width: 1280, height: 800 };
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  const consoleMessages = [];
  const fatalMessages = [];
  const pageErrors = [];
  let adapterLine = null;

  logProgress(`START ${query} (tabs=${tabsOnly ? tabsOnly.join(',') : 'ALL'}, viewport=${viewport.width}x${viewport.height})`);

  page.on('console', (msg) => {
    const text = msg.text();
    const type = msg.type();
    if (text.includes('[Hyperion] WebGPU adapter:')) {
      adapterLine = text;
    }
    if (type === 'error' || type === 'warning') {
      consoleMessages.push({ type, text: text.slice(0, 400) });
      if (isFatalConsoleError(text, ciMode)) {
        fatalMessages.push({ type, text: text.slice(0, 400) });
      }
    }
  });
  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
  });
  page.on('crash', () => {
    logProgress(`CRASH ${query} renderer process crashed`);
    pageErrors.push('Page crashed');
  });

  await page.addInitScript({ content: antiReloadCode });
  if (ciMode) {
    await page.addInitScript(() => {
      window.__hyperionProbeTimeoutMs = 30000;
      window.__hyperionMaxMissedBeats = 30;
      window.__tabTimeoutMs = 240000;
    });
  }
  const url = `${baseUrl}/${query}`;
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForFunction(() => Boolean(window.__hyperion) && document.querySelectorAll('.tab').length >= 10, {
    timeout: 60_000,
  });
  logProgress(`READY ${query} (adapter=${adapterLine ? 'seen' : 'pending'})`);

  const engineInfo = await page.evaluate(() => {
    const h = window.__hyperion;
    return {
      mode: h.mode,
      hasRenderer: h.hasRenderer,
      wasmFeatures: h.wasmFeatures ?? null,
    };
  });

  if (tabsOnly && tabsOnly.length > 0) {
    await page.evaluate((only) => { window.__tabsOnly = only; }, tabsOnly);
  }

  const tabs = await withTimeout(
    page.evaluate(`(${tabRunnerFnCode})()`),
    ciMode ? 600_000 : 240_000,
    `tabRunner(${query})`,
  );
  const wsCloses = await page.evaluate(() => window.__viteWsCloses ?? []);

  const failedChecks = [];
  const skippedChecks = [];
  for (const [tabName, info] of Object.entries(tabs)) {
    if (info.failed && info.failed.length > 0) {
      for (const f of info.failed) failedChecks.push(`${tabName}: ${f}`);
    }
    if (info.skipped && info.skipped.length > 0) {
      for (const s of info.skipped) skippedChecks.push(`${tabName}: ${s}`);
    }
    if (info.timedOut) {
      failedChecks.push(`${tabName}: timedOut (${info.setupMs}ms)`);
    }
  }

  await withTimeout(context.close(), 15_000, `context.close(${query})`).catch((err) => {
    logProgress(`WARN ${err.message}`);
  });
  logProgress(`DONE ${query} failed=${failedChecks.length} skipped=${skippedChecks.length} fatal=${fatalMessages.length} pageErr=${pageErrors.length}`);
  const includeConsole = failedChecks.length > 0 || fatalMessages.length > 0 || pageErrors.length > 0 || (ciMode && skippedChecks.length > 0);
  return {
    query,
    engineInfo,
    adapterLine,
    tabs,
    wsCloses,
    failedChecks,
    skippedChecks,
    fatalMessages,
    pageErrors,
    consoleCount: consoleMessages.length,
    ...(includeConsole ? { consoleMessages: consoleMessages.slice(0, 60) } : {}),
  };
}

async function runNegativeNoWebGpuCheck(browser, baseUrl) {
  const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
  const page = await context.newPage();
  await page.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'gpu', {
      configurable: true,
      get: () => undefined,
    });
  });
  await page.goto(`${baseUrl}/?mode=C&bench`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForTimeout(1500);
  const outcome = await page.evaluate(() => {
    const overlay = document.getElementById('overlay');
    return {
      hasHyperion: Boolean(window.__hyperion),
      overlayText: overlay ? overlay.textContent?.trim().slice(0, 400) : '',
    };
  });
  await context.close();
  const ok = !outcome.hasHyperion && /WebGPU|unavailable|unsupported/i.test(outcome.overlayText ?? '');
  return { ok, ...outcome };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const antiReloadCode = readFileSync(ANTI_RELOAD_PATH, 'utf8');
  const tabRunnerFnCode = readFileSync(TAB_RUNNER_PATH, 'utf8');

  let server = null;
  let baseUrl = opts.url;
  if (!baseUrl) {
    server = await startDevServer(5173);
    baseUrl = server.baseUrl;
  }

  const pw = await loadPlaywrightCore();
  const customExe = process.env.PLAYWRIGHT_EXECUTABLE_PATH && existsSync(process.env.PLAYWRIGHT_EXECUTABLE_PATH)
    ? process.env.PLAYWRIGHT_EXECUTABLE_PATH
    : null;
  const useMacChrome = !opts.ci && process.platform === 'darwin' && existsSync(MAC_CHROME);

  const linuxSwiftShaderArgs = process.platform === 'linux'
    ? [
        '--enable-features=Vulkan',
        '--use-angle=vulkan',
        '--use-vulkan=swiftshader',
        '--disable-vulkan-surface',
      ]
    : ['--enable-features=Vulkan'];

  const launchArgs = opts.ci
    ? [
        '--enable-unsafe-webgpu',
        '--use-webgpu-adapter=swiftshader',
        '--enable-unsafe-swiftshader',
        '--ignore-gpu-blocklist',
        '--disable-gpu-sandbox',
        '--disable-gpu-watchdog',
        '--disable-dev-shm-usage',
        '--no-sandbox',
        ...linuxSwiftShaderArgs,
      ]
    : useMacChrome
      ? ['--enable-webgpu-developer-features']
      : ['--enable-unsafe-webgpu'];

  const launchOptions = opts.ci
    ? {
        headless: true,
        ...(customExe ? { executablePath: customExe } : process.platform === 'linux' ? {} : { channel: 'chromium' }),
        ...(process.env.E2E_DUMPIO === '1' ? { dumpio: true } : {}),
        args: launchArgs,
      }
    : {
        headless: !useMacChrome,
        ...(customExe ? { executablePath: customExe } : useMacChrome ? { executablePath: MAC_CHROME } : {}),
        args: launchArgs,
      };

  let browser;
  let exitCode = 0;
  try {
    logProgress(`Launching Chromium (ci=${opts.ci}, headless=${launchOptions.headless}, exe=${launchOptions.executablePath ?? launchOptions.channel ?? 'default'})`);
    browser = await pw.chromium.launch(launchOptions);

    const pages = opts.ci
      ? [
          { query: '?mode=B&bench', tabs: ['Rendering FX', 'Debug Tools', 'Lifecycle'] },
          { query: '?mode=C&bench', tabs: ['Scene Graph', 'Debug Tools'] },
          { query: '?mode=A&bench', tabs: ['Debug Tools'] },
        ]
      : [
          { query: '?mode=B&bench', tabs: null },
          { query: '?mode=C&bench', tabs: null },
          { query: '?mode=A&bench', tabs: null },
          { query: '?mode=auto&bench', tabs: null },
          { query: '?physics&mode=B&bench', tabs: null },
          { query: '?physics&mode=A&bench', tabs: null },
          { query: '?physics&mode=B', tabs: ['Physics'] },
        ];

    const results = [];
    for (const p of pages) {
      results.push(await runPageChecks(browser, baseUrl, p.query, p.tabs, antiReloadCode, tabRunnerFnCode, opts.ci));
    }

    logProgress('START negative no-WebGPU check');
    const negativeNoWebGpu = await runNegativeNoWebGpuCheck(browser, baseUrl);
    logProgress(`DONE negative no-WebGPU check ok=${negativeNoWebGpu.ok}`);

    const failures = [];
    for (const r of results) {
      if (r.failedChecks.length > 0) failures.push(`${r.query}: failed checks ${r.failedChecks.join('; ')}`);
      if (opts.ci && r.skippedChecks.length > 0) failures.push(`${r.query}: unexpected skipped checks ${r.skippedChecks.join('; ')}`);
      if (r.fatalMessages.length > 0) failures.push(`${r.query}: fatal console ${r.fatalMessages.map((m) => m.text).join('; ')}`);
      if (r.pageErrors.length > 0) failures.push(`${r.query}: page errors ${r.pageErrors.join('; ')}`);
    }
    if (!negativeNoWebGpu.ok) {
      failures.push(`negative no-WebGPU check failed: ${JSON.stringify(negativeNoWebGpu)}`);
    }

    const report = {
      ok: failures.length === 0,
      mode: opts.ci ? 'ci-swiftshader' : useMacChrome ? 'macos-chrome-metal' : 'default',
      baseUrl,
      results,
      negativeNoWebGpu,
      ...(failures.length ? { failures } : {}),
    };

    if (opts.out) {
      mkdirSync(dirname(resolve(opts.out)), { recursive: true });
      writeFileSync(resolve(opts.out), `${JSON.stringify(report, null, 2)}\n`);
    }
    console.log(JSON.stringify(report, null, 2));
    if (failures.length > 0) {
      exitCode = 1;
    }
  } catch (err) {
    console.error(err);
    exitCode = 1;
  } finally {
    if (browser) {
      await withTimeout(browser.close(), 15_000, 'browser.close').catch((err) => {
        logProgress(`WARN ${err.message}; killing browser process`);
        try { browser.process()?.kill('SIGKILL'); } catch { /* ignore */ }
      });
    }
    if (server) {
      server.stop();
    }
  }
  process.exit(exitCode);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
