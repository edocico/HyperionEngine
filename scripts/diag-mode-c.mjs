#!/usr/bin/env node
/**
 * Temporary 5-way diagnostic for Linux CI Mode C / cull.wgsl GPU crash.
 * Runs ONLY on diagnostic branch `fix/ci-linux-webgpu-probe`.
 */
import http from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const E2E_CACHE = resolve(REPO_ROOT, 'target/e2e-cache');
const PW164_CACHE = '/tmp/pw164';
const ANTI_RELOAD_PATH = resolve(REPO_ROOT, '.claude/skills/gpu-check/scripts/anti-reload-init.js');
const TAB_RUNNER_PATH = resolve(REPO_ROOT, '.claude/skills/gpu-check/scripts/tab-runner.js');
const CULL_WGSL_PATH = resolve(REPO_ROOT, 'ts/src/shaders/cull.wgsl');

const ONLY_U24 = process.argv.includes('--only-u24');

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timeout ${ms}ms: ${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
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

async function startDevServer(port = 5173) {
  const baseUrl = `http://localhost:${port}`;
  const child = spawn('npm', ['--prefix', 'ts', 'run', 'dev', '--', '--strictPort', '--port', String(port)], {
    cwd: REPO_ROOT,
    stdio: 'pipe',
    detached: true,
  });
  let stderr = '';
  child.stdout?.on('data', () => {});
  child.stderr?.on('data', (chunk) => { stderr += String(chunk); });
  const stop = () => {
    if (child.pid) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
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

async function loadPwFrom(cacheDir) {
  const candidates = [
    join(cacheDir, 'node_modules/playwright-core/index.mjs'),
    join(cacheDir, 'node_modules/playwright-core/index.js'),
  ];
  for (const p of candidates) {
    if (existsSync(p)) {
      const mod = await import(pathToFileURL(p).href);
      return mod.chromium ? mod : mod.default;
    }
  }
  throw new Error(`playwright-core not found in ${cacheDir}`);
}

function prepareCullSource(baseSource, useSubgroups, useSubgroupId) {
  const SUBGROUP_REGION = /^[ \t]*\/\/ BEGIN-SUBGROUPS-ONLY[\s\S]*?\/\/ END-SUBGROUPS-ONLY[ \t]*\r?\n/m;
  const SUBGROUP_ID_PARAMS = /^[ \t]*\/\/ BEGIN-SUBGROUP-ID-PARAMS[\s\S]*?\/\/ END-SUBGROUP-ID-PARAMS[ \t]*\r?\n/m;
  const SUBGROUP_ID_ONLY = /^[ \t]*\/\/ BEGIN-SUBGROUP-ID-ONLY[\s\S]*?\/\/ END-SUBGROUP-ID-ONLY[ \t]*\r?\n/m;
  const SUBGROUP_FALLBACK_VAR = /^[ \t]*\/\/ BEGIN-SUBGROUP-FALLBACK-VAR[\s\S]*?\/\/ END-SUBGROUP-FALLBACK-VAR[ \t]*\r?\n/m;
  const SUBGROUP_FALLBACK_ONLY = /^[ \t]*\/\/ BEGIN-SUBGROUP-FALLBACK-ONLY[\s\S]*?\/\/ END-SUBGROUP-FALLBACK-ONLY[ \t]*\r?\n/m;
  if (!useSubgroups) {
    return baseSource
      .replace(SUBGROUP_REGION, '')
      .replace(SUBGROUP_ID_PARAMS, '')
      .replace(SUBGROUP_FALLBACK_VAR, '');
  }
  if (useSubgroupId) {
    return 'enable subgroups;\nrequires subgroup_id;\n'
      + baseSource
        .replace(SUBGROUP_FALLBACK_VAR, '')
        .replace(SUBGROUP_FALLBACK_ONLY, '');
  }
  return 'enable subgroups;\n'
    + baseSource
      .replace(SUBGROUP_ID_PARAMS, '')
      .replace(SUBGROUP_ID_ONLY, '');
}

const LOG_ARGS = ['--enable-logging=stderr', '--v=0'];
const D_ARGS = [
  '--enable-unsafe-webgpu',
  '--use-webgpu-adapter=swiftshader',
  '--enable-unsafe-swiftshader',
  '--ignore-gpu-blocklist',
  '--disable-gpu-sandbox',
  '--disable-gpu-watchdog',
  '--disable-dev-shm-usage',
  '--no-sandbox',
  '--enable-features=Vulkan',
  '--use-angle=vulkan',
  '--use-vulkan=swiftshader',
  '--disable-vulkan-surface',
  ...LOG_ARGS,
];

const LAVAPIPE_ARGS = [
  '--enable-unsafe-webgpu',
  '--ignore-gpu-blocklist',
  '--disable-gpu-sandbox',
  '--disable-gpu-watchdog',
  '--disable-dev-shm-usage',
  '--no-sandbox',
  '--enable-features=Vulkan',
  '--use-angle=vulkan',
  '--use-vulkan=native',
  '--disable-vulkan-surface',
  ...LOG_ARGS,
];

async function runCullIsolated(pwDir, launchOpts, baseCullWgsl) {
  console.log('\n========== EXP START: exp1_cull_isolated ==========');
  const sources = [
    { label: 'atomic', useSubgroups: false, useSubgroupId: false, code: prepareCullSource(baseCullWgsl, false, false) },
    { label: 'wg_sg_counter', useSubgroups: true, useSubgroupId: false, code: prepareCullSource(baseCullWgsl, true, false) },
    { label: 'subgroup_id', useSubgroups: true, useSubgroupId: true, code: prepareCullSource(baseCullWgsl, true, true) },
  ];
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body>cull probe</body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}/`;

  let browser = null;
  const consoleMessages = [];
  try {
    const pw = await loadPwFrom(pwDir);
    browser = await withTimeout(pw.chromium.launch({ ...launchOpts, dumpio: true }), 30_000, 'launch(cull)');
    const context = await browser.newContext({ viewport: { width: 640, height: 480 } });
    const page = await context.newPage();
    page.on('console', (msg) => {
      if (msg.type() === 'error' || msg.type() === 'warning') {
        consoleMessages.push(`${msg.type()}: ${msg.text().slice(0, 300)}`);
      }
    });
    await withTimeout(page.goto(url, { waitUntil: 'domcontentloaded' }), 30_000, 'goto(cull)');
    const results = await withTimeout(page.evaluate(async (variants) => {
      const TOTAL_BUCKETS = 24;
      const OPAQUE_BUCKETS = 12;
      const N = 320;
      const capPerBucket = 512;
      const out = [];
      for (const v of variants) {
        try {
          const adapter = await navigator.gpu.requestAdapter();
          if (!adapter) {
            out.push({ label: v.label, ok: false, error: 'no adapter' });
            continue;
          }
          const hasSg = adapter.features.has('subgroups');
          const hasSgId = hasSg && Boolean(navigator.gpu.wgslLanguageFeatures?.has('subgroup_id'));
          if (v.useSubgroups && !hasSg) {
            out.push({ label: v.label, skipped: true, reason: 'no subgroups feature' });
            continue;
          }
          if (v.useSubgroupId && !hasSgId) {
            out.push({ label: v.label, skipped: true, reason: 'no subgroup_id language feature' });
            continue;
          }
          const device = await adapter.requestDevice({ requiredFeatures: v.useSubgroups ? ['subgroups'] : [] });
          let lost = null;
          device.lost.then((info) => { lost = `${info.reason}:${info.message}`; });
          device.pushErrorScope('validation');

          const bounds = new Float32Array(N * 4);
          const renderMeta = new Uint32Array(N * 2);
          const texIndices = new Uint32Array(N);
          let expectedTotal = 0;
          for (let i = 0; i < N; i++) {
            const outOfFrustum = i % 7 === 0;
            bounds[i * 4 + 0] = outOfFrustum ? 999 : 0;
            bounds[i * 4 + 3] = 1;
            const primType = i % 6;
            const isTransp = i % 3 === 0;
            const isTier1 = i % 2 === 1;
            renderMeta[i * 2 + 1] = primType | (isTransp ? (1 << 8) : 0);
            texIndices[i] = isTier1 ? (1 << 16) : 0;
            if (!outOfFrustum) expectedTotal++;
          }
          const cullBufData = new ArrayBuffer(112);
          new Float32Array(cullBufData, 0, 24).set([
            1, 0, 0, 10, -1, 0, 0, 10,
            0, 1, 0, 10, 0, -1, 0, 10,
            0, 0, 1, 10, 0, 0, -1, 10,
          ]);
          const cu = new Uint32Array(cullBufData, 96, 4);
          cu[0] = N;
          cu[1] = capPerBucket;

          const mkBuf = (size, usage, data) => {
            const b = device.createBuffer({ size, usage });
            if (data) device.queue.writeBuffer(b, 0, data);
            return b;
          };
          const cullUniformBuf = mkBuf(112, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, cullBufData);
          const boundsBuf = mkBuf(bounds.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, bounds);
          const metaBuf = mkBuf(renderMeta.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, renderMeta);
          const texBuf = mkBuf(texIndices.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, texIndices);
          const visBytes = TOTAL_BUCKETS * capPerBucket * 4;
          const argsBytes = TOTAL_BUCKETS * 5 * 4;
          const resetArgs = new Uint32Array(TOTAL_BUCKETS * 5);
          for (let i = 0; i < TOTAL_BUCKETS; i++) {
            resetArgs[i * 5 + 0] = 6;
            resetArgs[i * 5 + 4] = i * capPerBucket;
          }
          const visibleBuf = mkBuf(visBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
          const argsBuf = mkBuf(argsBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC, resetArgs);
          const argsRead = mkBuf(argsBytes, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);

          const mod = device.createShaderModule({ code: v.code });
          const pipe = device.createComputePipeline({
            layout: 'auto',
            compute: {
              module: mod,
              entryPoint: 'cull_main',
              constants: {
                USE_SUBGROUPS: v.useSubgroups ? 1 : 0,
                SUBGROUP_SIZE: adapter.info?.subgroupMinSize ?? 32,
                USE_SUBGROUP_ID: v.useSubgroupId ? 1 : 0,
              },
            },
          });
          const bg = device.createBindGroup({
            layout: pipe.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: { buffer: cullUniformBuf } },
              { binding: 1, resource: { buffer: boundsBuf } },
              { binding: 2, resource: { buffer: visibleBuf } },
              { binding: 3, resource: { buffer: argsBuf } },
              { binding: 4, resource: { buffer: metaBuf } },
              { binding: 5, resource: { buffer: texBuf } },
            ],
          });
          const enc = device.createCommandEncoder();
          const pass = enc.beginComputePass();
          pass.setPipeline(pipe);
          pass.setBindGroup(0, bg);
          pass.dispatchWorkgroups(Math.ceil(N / 256));
          pass.end();
          enc.copyBufferToBuffer(argsBuf, 0, argsRead, 0, argsBytes);
          device.queue.submit([enc.finish()]);
          await argsRead.mapAsync(GPUMapMode.READ);
          const argsOut = new Uint32Array(argsRead.getMappedRange().slice(0));
          argsRead.unmap();
          let gotTotal = 0;
          for (let bk = 0; bk < TOTAL_BUCKETS; bk++) gotTotal += argsOut[bk * 5 + 1];
          const err = await device.popErrorScope();
          device.destroy();
          out.push({
            label: v.label,
            ok: gotTotal === expectedTotal && !err && !lost,
            gotTotal,
            expectedTotal,
            error: err?.message ?? null,
            lost,
            opaqueBuckets: OPAQUE_BUCKETS,
          });
        } catch (err) {
          out.push({ label: v.label, ok: false, error: err?.message ?? String(err) });
        }
      }
      return out;
    }, sources), 60_000, 'eval(cull)');
    await withTimeout(context.close(), 10_000, 'context.close(cull)').catch(() => {});
    return { label: 'exp1_cull_isolated', results, consoleMessages };
  } catch (err) {
    return { label: 'exp1_cull_isolated', fatalError: err?.message ?? String(err), consoleMessages };
  } finally {
    if (browser) {
      await withTimeout(browser.close(), 10_000, 'browser.close(cull)').catch(() => {
        try { browser.process()?.kill('SIGKILL'); } catch { /* ignore */ }
      });
    }
    server.close();
    console.log('========== EXP END: exp1_cull_isolated ==========');
  }
}

async function runSceneGraphCheck(label, pwDir, launchOpts, baseUrl, antiReloadCode, tabRunnerFnCode) {
  console.log(`\n========== EXP START: ${label} ==========`);
  let browser = null;
  const consoleMessages = [];
  let adapterLine = null;
  try {
    const pw = await loadPwFrom(pwDir);
    browser = await withTimeout(pw.chromium.launch({ ...launchOpts, dumpio: true }), 30_000, `launch(${label})`);
    const context = await browser.newContext({ viewport: { width: 640, height: 480 } });
    const page = await context.newPage();
    page.on('console', (msg) => {
      const text = msg.text();
      if (text.includes('[Hyperion] WebGPU adapter:')) adapterLine = text;
      if (msg.type() === 'error' || msg.type() === 'warning') {
        consoleMessages.push(`${msg.type()}: ${text.slice(0, 300)}`);
      }
    });
    page.on('pageerror', (err) => consoleMessages.push(`pageerror: ${err.message}`));
    page.on('crash', () => consoleMessages.push('crash: renderer process crashed'));
    await page.addInitScript({ content: antiReloadCode });
    await page.addInitScript(() => {
      window.__hyperionProbeTimeoutMs = 20000;
      window.__hyperionMaxMissedBeats = 30;
      window.__tabTimeoutMs = 90000;
    });
    await withTimeout(page.goto(`${baseUrl}/?mode=C&bench`, { waitUntil: 'domcontentloaded' }), 60_000, `goto(${label})`);
    await page.waitForFunction(() => Boolean(window.__hyperion) && document.querySelectorAll('.tab').length >= 10, { timeout: 60_000 });
    await page.evaluate(() => { window.__tabsOnly = ['Scene Graph']; });
    const tabs = await withTimeout(page.evaluate(`(${tabRunnerFnCode})()`), 90_000, `tabRunner(${label})`);
    const sg = tabs['Scene Graph'] ?? null;
    await withTimeout(context.close(), 10_000, `context.close(${label})`).catch(() => {});
    return {
      label,
      adapterLine,
      summary: sg?.summary ?? null,
      failed: sg?.failed ?? [],
      skipped: sg?.skipped ?? [],
      setupMs: sg?.setupMs ?? null,
      timedOut: sg?.timedOut ?? false,
      consoleMessages: consoleMessages.slice(0, 30),
    };
  } catch (err) {
    return {
      label,
      adapterLine,
      fatalError: err?.message ?? String(err),
      consoleMessages: consoleMessages.slice(0, 30),
    };
  } finally {
    if (browser) {
      await withTimeout(browser.close(), 10_000, `browser.close(${label})`).catch(() => {
        try { browser.process()?.kill('SIGKILL'); } catch { /* ignore */ }
      });
    }
    console.log(`========== EXP END: ${label} ==========`);
  }
}

async function main() {
  const antiReloadCode = readFileSync(ANTI_RELOAD_PATH, 'utf8');
  const tabRunnerFnCode = readFileSync(TAB_RUNNER_PATH, 'utf8');
  const baseCullWgsl = readFileSync(CULL_WGSL_PATH, 'utf8');

  const server = await startDevServer(5173);
  const summary = [];
  try {
    if (ONLY_U24) {
      summary.push(await runSceneGraphCheck(
        'u24_modeC_chrome161',
        E2E_CACHE,
        { headless: true, args: D_ARGS },
        server.baseUrl,
        antiReloadCode,
        tabRunnerFnCode,
      ));
    } else {
      summary.push(await runCullIsolated(
        E2E_CACHE,
        { headless: true, args: D_ARGS },
        baseCullWgsl,
      ));
      summary.push(await runSceneGraphCheck(
        'exp2_modeC_chrome161',
        E2E_CACHE,
        { headless: true, args: D_ARGS },
        server.baseUrl,
        antiReloadCode,
        tabRunnerFnCode,
      ));
      summary.push(await runSceneGraphCheck(
        'exp3_modeC_lavapipe',
        E2E_CACHE,
        {
          headless: true,
          env: { ...process.env, VK_ICD_FILENAMES: '/usr/share/vulkan/icd.d/lvp_icd.json' },
          args: LAVAPIPE_ARGS,
        },
        server.baseUrl,
        antiReloadCode,
        tabRunnerFnCode,
      ));
      if (existsSync(join(PW164_CACHE, 'node_modules/playwright-core'))) {
        summary.push(await runSceneGraphCheck(
          'exp4_modeC_pw164',
          PW164_CACHE,
          { headless: true, args: D_ARGS },
          server.baseUrl,
          antiReloadCode,
          tabRunnerFnCode,
        ));
      } else {
        summary.push({ label: 'exp4_modeC_pw164', skipped: true, reason: `${PW164_CACHE} not installed` });
      }
    }
  } finally {
    server.stop();
  }

  console.log('\n=== MODE-C DIAG SUMMARY ===');
  console.log(JSON.stringify(summary, null, 2));
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(0);
});
