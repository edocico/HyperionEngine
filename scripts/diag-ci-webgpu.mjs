#!/usr/bin/env node
/**
 * Temporary 6-case diagnostic probe for Linux CI WebGPU (SwiftShader / Lavapipe).
 * Runs ONLY on diagnostic branch `fix/ci-linux-webgpu-probe`.
 * Every sub-test calls `navigator.gpu.requestAdapter()` fresh so no adapter is consumed.
 */
import http from 'node:http';
import os from 'node:os';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const E2E_CACHE = resolve(REPO_ROOT, 'target/e2e-cache');

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timeout ${ms}ms: ${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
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
  throw new Error(`playwright-core not found in ${E2E_CACHE}`);
}

const BASE_SWIFTSHADER = [
  '--enable-unsafe-webgpu',
  '--use-webgpu-adapter=swiftshader',
  '--enable-unsafe-swiftshader',
  '--ignore-gpu-blocklist',
  '--disable-gpu-sandbox',
  '--disable-gpu-watchdog',
  '--disable-dev-shm-usage',
  '--no-sandbox',
];

const A_ARGS = [
  ...BASE_SWIFTSHADER,
  '--enable-features=Vulkan',
  '--use-angle=vulkan',
  '--use-vulkan=swiftshader',
  '--disable-vulkan-surface',
];

const CASES = [
  {
    name: 'B_vulkan_swiftshader_no_angle_vulkan',
    launch: {
      channel: 'chromium',
      headless: true,
      dumpio: false,
      args: [...BASE_SWIFTSHADER, '--enable-features=Vulkan', '--use-vulkan=swiftshader'],
    },
  },
  {
    name: 'C_no_vulkan_feature',
    launch: { channel: 'chromium', headless: true, dumpio: false, args: [...BASE_SWIFTSHADER] },
  },
  {
    name: 'D_headless_shell_vulkan_swiftshader',
    launch: { headless: true, dumpio: false, args: A_ARGS },
  },
  {
    name: 'E_lavapipe_mesa_vulkan',
    launch: {
      channel: 'chromium',
      headless: true,
      dumpio: false,
      args: [
        '--enable-unsafe-webgpu',
        '--ignore-gpu-blocklist',
        '--disable-gpu-sandbox',
        '--disable-gpu-watchdog',
        '--disable-dev-shm-usage',
        '--no-sandbox',
        '--enable-features=Vulkan',
        '--use-angle=vulkan',
        '--disable-vulkan-surface',
      ],
    },
  },
  {
    name: 'F_angle_swiftshader_gl',
    launch: {
      channel: 'chromium',
      headless: true,
      dumpio: false,
      args: [...BASE_SWIFTSHADER, '--use-gl=angle', '--use-angle=swiftshader'],
    },
  },
  {
    name: 'G_in_process_gpu',
    launch: { channel: 'chromium', headless: true, dumpio: false, args: [...A_ARGS, '--in-process-gpu'] },
  },
];

async function runSubTests() {
  const out = {
    adapter: null,
    compute_basic: null,
    compute_subgroups_full_features: null,
    canvas_render: null,
    canvas_swapchain_probe: null,
  };
  if (typeof navigator === 'undefined' || !navigator.gpu) {
    out.adapter = { ok: false, error: 'navigator.gpu unavailable' };
    return out;
  }

  async function freshAdapter() {
    const a = await navigator.gpu.requestAdapter();
    if (!a) throw new Error('requestAdapter returned null');
    return a;
  }

  try {
    const a = await freshAdapter();
    const info = a.info || {};
    out.adapter = {
      ok: true,
      vendor: info.vendor ?? null,
      architecture: info.architecture ?? null,
      device: info.device ?? null,
      isFallbackAdapter: info.isFallbackAdapter ?? null,
      subgroupMinSize: info.subgroupMinSize ?? null,
      subgroupMaxSize: info.subgroupMaxSize ?? null,
      hasSubgroups: a.features.has('subgroups'),
      hasIndirectFirstInstance: a.features.has('indirect-first-instance'),
      hasTimestampQuery: a.features.has('timestamp-query'),
      hasBc: a.features.has('texture-compression-bc'),
    };
  } catch (err) {
    out.adapter = { ok: false, error: err?.message ?? String(err) };
    return out;
  }

  // 1. compute_basic
  try {
    const a = await freshAdapter();
    const device = await a.requestDevice({ requiredFeatures: [] });
    let lost = null;
    device.lost.then((info) => { lost = `${info.reason}:${info.message}`; });
    device.pushErrorScope('validation');
    const storage = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const read = device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const mod = device.createShaderModule({
      code: '@group(0) @binding(0) var<storage, read_write> out: array<u32>; @compute @workgroup_size(1) fn main() { out[0] = 42u; }',
    });
    const pipe = device.createComputePipeline({ layout: 'auto', compute: { module: mod, entryPoint: 'main' } });
    const bg = device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: storage } }] });
    const enc = device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(pipe);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(1);
    pass.end();
    enc.copyBufferToBuffer(storage, 0, read, 0, 16);
    device.queue.submit([enc.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const val = new Uint32Array(read.getMappedRange())[0];
    read.unmap();
    const err = await device.popErrorScope();
    device.destroy();
    out.compute_basic = { ok: val === 42 && !err && !lost, val, error: err?.message ?? null, lost };
  } catch (err) {
    out.compute_basic = { ok: false, error: err?.message ?? String(err) };
  }

  // 2. compute_subgroups_full_features (exact Hyperion feature set)
  try {
    const a = await freshAdapter();
    if (!a.features.has('subgroups')) {
      out.compute_subgroups_full_features = { skipped: true, reason: 'subgroups not in adapter.features' };
    } else {
      const want = ['texture-compression-bc', 'subgroups', 'timestamp-query', 'indirect-first-instance'].filter((f) => a.features.has(f));
      const device = await a.requestDevice({ requiredFeatures: want });
      let lost = null;
      device.lost.then((info) => { lost = `${info.reason}:${info.message}`; });
      device.pushErrorScope('validation');
      const storage = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
      const read = device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      const mod = device.createShaderModule({
        code: 'enable subgroups; @group(0) @binding(0) var<storage, read_write> out: array<u32>; @compute @workgroup_size(4) fn main(@builtin(local_invocation_index) idx: u32) { let s = subgroupAdd(1u); if (idx == 0u) { out[0] = s; } }',
      });
      const pipe = device.createComputePipeline({ layout: 'auto', compute: { module: mod, entryPoint: 'main' } });
      const bg = device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: storage } }] });
      const enc = device.createCommandEncoder();
      const pass = enc.beginComputePass();
      pass.setPipeline(pipe);
      pass.setBindGroup(0, bg);
      pass.dispatchWorkgroups(1);
      pass.end();
      enc.copyBufferToBuffer(storage, 0, read, 0, 16);
      device.queue.submit([enc.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const val = new Uint32Array(read.getMappedRange())[0];
      read.unmap();
      const err = await device.popErrorScope();
      device.destroy();
      out.compute_subgroups_full_features = { ok: val >= 1 && val <= 4 && !err && !lost, val, requested: want, error: err?.message ?? null, lost };
    }
  } catch (err) {
    out.compute_subgroups_full_features = { ok: false, error: err?.message ?? String(err) };
  }

  // 3. canvas_render + offscreen rgba16float readback
  try {
    const a = await freshAdapter();
    const device = await a.requestDevice({ requiredFeatures: [] });
    let lost = null;
    device.lost.then((info) => { lost = `${info.reason}:${info.message}`; });
    device.pushErrorScope('validation');
    const canvas = document.getElementById('c');
    const ctx = canvas.getContext('webgpu');
    if (!ctx) throw new Error('canvas.getContext("webgpu") returned null');
    const format = navigator.gpu.getPreferredCanvasFormat();
    ctx.configure({ device, format, alphaMode: 'opaque' });
    const offscreen = device.createTexture({
      size: [8, 8, 1],
      format: 'rgba16float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    const read = device.createBuffer({ size: 256, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const enc = device.createCommandEncoder();
    const p1 = enc.beginRenderPass({
      colorAttachments: [{ view: ctx.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 1, g: 0, b: 0, a: 1 } }],
    });
    p1.end();
    const p2 = enc.beginRenderPass({
      colorAttachments: [{ view: offscreen.createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 0.5, g: 0.25, b: 0.75, a: 1 } }],
    });
    p2.end();
    enc.copyTextureToBuffer({ texture: offscreen }, { buffer: read, bytesPerRow: 256 }, [8, 8, 1]);
    device.queue.submit([enc.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const bytes = new Uint8Array(read.getMappedRange()).slice(0, 8);
    const nonZero = bytes.some((b) => b !== 0);
    read.unmap();
    const err = await device.popErrorScope();
    offscreen.destroy();
    device.destroy();
    out.canvas_render = { ok: nonZero && !err && !lost, format, sampleBytes: [...bytes], error: err?.message ?? null, lost };
  } catch (err) {
    out.canvas_render = { ok: false, error: err?.message ?? String(err) };
  }

  // 4. canvas_swapchain_probe (configure with TEXTURE_BINDING and textureLoad via compute)
  try {
    const a = await freshAdapter();
    const device = await a.requestDevice({ requiredFeatures: [] });
    let lost = null;
    device.lost.then((info) => { lost = `${info.reason}:${info.message}`; });
    device.pushErrorScope('validation');
    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 64;
    document.body.appendChild(canvas);
    const ctx = canvas.getContext('webgpu');
    if (!ctx) throw new Error('swapchain canvas.getContext("webgpu") returned null');
    const format = navigator.gpu.getPreferredCanvasFormat();
    ctx.configure({
      device,
      format,
      alphaMode: 'opaque',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    const swapTex = ctx.getCurrentTexture();
    const storage = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const read = device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const mod = device.createShaderModule({
      code: [
        '@group(0) @binding(0) var swapTex: texture_2d<f32>;',
        '@group(0) @binding(1) var<storage, read_write> out: array<vec4f>;',
        '@compute @workgroup_size(1) fn main() { out[0] = textureLoad(swapTex, vec2i(0, 0), 0); }',
      ].join('\n'),
    });
    const pipe = device.createComputePipeline({ layout: 'auto', compute: { module: mod, entryPoint: 'main' } });
    const bg = device.createBindGroup({
      layout: pipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: swapTex.createView() },
        { binding: 1, resource: { buffer: storage } },
      ],
    });
    const enc = device.createCommandEncoder();
    const rp = enc.beginRenderPass({
      colorAttachments: [{ view: swapTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 1, g: 0.5, b: 0, a: 1 } }],
    });
    rp.end();
    const cp = enc.beginComputePass();
    cp.setPipeline(pipe);
    cp.setBindGroup(0, bg);
    cp.dispatchWorkgroups(1);
    cp.end();
    enc.copyBufferToBuffer(storage, 0, read, 0, 16);
    device.queue.submit([enc.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const rgba = [...new Float32Array(read.getMappedRange()).slice(0, 4)];
    read.unmap();
    const err = await device.popErrorScope();
    canvas.remove();
    device.destroy();
    const ok = rgba[0] > 0.9 && rgba[1] > 0.4 && rgba[2] < 0.1 && !err && !lost;
    out.canvas_swapchain_probe = { ok, rgba, format, error: err?.message ?? null, lost };
  } catch (err) {
    out.canvas_swapchain_probe = { ok: false, error: err?.message ?? String(err) };
  }

  return out;
}

async function main() {
  const sysInfo = {
    platform: process.platform,
    arch: process.arch,
    release: os.release(),
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? null,
    DISPLAY: process.env.DISPLAY ?? null,
    VK_ICD_FILENAMES: process.env.VK_ICD_FILENAMES ?? null,
    vulkanIcdDir: process.platform === 'linux' && existsSync('/usr/share/vulkan/icd.d')
      ? readdirSync('/usr/share/vulkan/icd.d').sort()
      : null,
  };
  console.log('=== DIAG SYS INFO ===');
  console.log(JSON.stringify(sysInfo, null, 2));

  const pw = await loadPlaywrightCore();
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body><canvas id="c" width="64" height="64"></canvas></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}/`;

  const summary = [];
  for (const c of CASES) {
    console.log(`\n========== CASE START: ${c.name} ==========`);
    let browser = null;
    const consoleLines = [];
    const pageErrors = [];
    try {
      browser = await withTimeout(pw.chromium.launch(c.launch), 30_000, `launch(${c.name})`);
      const context = await browser.newContext({ viewport: { width: 640, height: 480 } });
      const page = await context.newPage();
      page.on('console', (msg) => {
        if (msg.type() === 'error' || msg.type() === 'warning') {
          consoleLines.push(`${msg.type()}: ${msg.text().slice(0, 300)}`);
        }
      });
      page.on('pageerror', (err) => pageErrors.push(err.message));
      await withTimeout(page.goto(url, { waitUntil: 'domcontentloaded' }), 30_000, `goto(${c.name})`);
      const result = await withTimeout(page.evaluate(runSubTests), 30_000, `eval(${c.name})`);
      summary.push({ case: c.name, ...result, consoleLines, pageErrors });
      await withTimeout(context.close(), 10_000, `context.close(${c.name})`).catch(() => {});
    } catch (err) {
      summary.push({ case: c.name, fatalError: err?.message ?? String(err), consoleLines, pageErrors });
    } finally {
      if (browser) {
        await withTimeout(browser.close(), 10_000, `browser.close(${c.name})`).catch(() => {
          try { browser.process()?.kill('SIGKILL'); } catch { /* ignore */ }
        });
      }
    }
    console.log(`========== CASE END: ${c.name} ==========`);
  }

  server.close();
  console.log('\n=== DIAG SUMMARY ===');
  console.log(JSON.stringify(summary, null, 2));
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(0);
});
