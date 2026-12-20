// ts/src/demo/c9-checks.ts — 3 live GPU checks for Milestone C9:
// 1. Mode B-Transferable (Non-SAB) worker & COEP diagnostics
// 2. Worker Supervisor 2.0 kill, snapshot recovery & B -> C degradation
// 3. Transparent device.lost recovery & texture re-upload
import { Hyperion } from '../hyperion';
import type { WorkerRecoveredEvent, DeviceRecoveredEvent } from '../resilience';
import type { TestReporter } from './types';
import { effectiveProbeTimeoutMs, fitView, fmt, frames, type Rgba } from './probe-checks';

const activeCanvases = new Set<HTMLCanvasElement>();
const activeEngines = new Set<Hyperion>();
const activeBlobUrls = new Set<string>();

function createTempCanvas(size = 128): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  canvas.style.position = 'fixed';
  canvas.style.left = '-9999px';
  canvas.style.top = '-9999px';
  canvas.style.width = `${size}px`;
  canvas.style.height = `${size}px`;
  canvas.style.pointerEvents = 'none';
  document.body.appendChild(canvas);
  activeCanvases.add(canvas);
  return canvas;
}

function cleanupTemp(engine: Hyperion | null, canvas: HTMLCanvasElement | null, blobUrl?: string): void {
  if (engine) {
    activeEngines.delete(engine);
    try { engine.destroy(); } catch { /* ignore */ }
  }
  if (canvas) {
    activeCanvases.delete(canvas);
    try { canvas.remove(); } catch { /* ignore */ }
  }
  if (blobUrl) {
    activeBlobUrls.delete(blobUrl);
    try { URL.revokeObjectURL(blobUrl); } catch { /* ignore */ }
  }
}

async function makeMagentaPngBlobUrl(): Promise<string> {
  const c = document.createElement('canvas');
  c.width = 16;
  c.height = 16;
  const ctx = c.getContext('2d');
  if (!ctx) throw new Error('2D canvas context unavailable for C9 magenta texture');
  ctx.fillStyle = '#ff00ff';
  ctx.fillRect(0, 0, 16, 16);
  const blob = await new Promise<Blob>((resolve, reject) => {
    c.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob returned null'))), 'image/png');
  });
  const url = URL.createObjectURL(blob);
  activeBlobUrls.add(url);
  return url;
}

async function probeSceneHdr(engine: Hyperion, world: [number, number][]): Promise<Rgba[] | null> {
  if (!engine.debug) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutMs = effectiveProbeTimeoutMs();
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no frame served the probe within ${timeoutMs} ms`)), timeoutMs);
  });
  try {
    const res = await Promise.race([
      engine.debug.probe({ target: 'scene-hdr', world }),
      timeout,
    ]);
    return res.values;
  } finally {
    clearTimeout(timer);
  }
}

function waitWithTimeout<T>(promise: Promise<T>, label: string, ms = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const effectiveMs = Math.max(ms, effectiveProbeTimeoutMs());
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label} (${effectiveMs} ms)`)), effectiveMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const isWhite = (p: Rgba): boolean => p[0] > 0.9 && p[1] > 0.9 && p[2] > 0.9;
const isMagenta = (p: Rgba): boolean => p[0] > 0.8 && p[1] < 0.1 && p[2] > 0.8;

export async function runC9Checks(_engine: Hyperion, reporter: TestReporter): Promise<void> {
  // ── 7. C9: Mode B-Transferable (Non-SAB) worker & COEP diagnostics ──────
  {
    const name = 'C9: Mode B-Transferable (Non-SAB) worker & COEP diagnostics';
    let canvas: HTMLCanvasElement | null = null;
    let tmp: Hyperion | null = null;
    try {
      canvas = createTempCanvas(128);
      tmp = await Hyperion.create({
        canvas,
        preferredMode: 'B',
        workerTransport: 'transferable',
      });
      activeEngines.add(tmp);

      const diag = tmp.crossOriginDiagnostics;
      const diagOk = typeof diag.recommendedTransport === 'string'
        && Array.isArray(diag.recommendedHeaders)
        && (diag.isolated ? diag.recommendedHeaders.length === 0 : diag.recommendedHeaders.length > 0)
        && typeof diag.message === 'string'
        && diag.message.length > 0;
      const modeOk = tmp.mode === 'B' && tmp.transport === 'transferable';

      tmp.resize(128, 128);
      fitView(tmp, 0, 0, 5);
      tmp.spawn().position(0, 0, 0).scale(4, 4, 1);
      tmp.start();
      await frames(6);

      const probed = await probeSceneHdr(tmp, [[0, 0]]);
      const pixelOk = probed === null ? true : isWhite(probed[0]);
      const ok = modeOk && diagOk && pixelOk;
      reporter.check(
        name,
        ok,
        `mode=${tmp.mode}, transport=${tmp.transport}, rec=${diag.recommendedTransport}, headers=${diag.recommendedHeaders.length}, center=${probed ? fmt(probed[0]) : 'prod-skip'}`,
      );
    } catch (err) {
      reporter.check(name, false, err instanceof Error ? err.message : String(err));
    } finally {
      cleanupTemp(tmp, canvas);
    }
  }

  // ── 8. C9: Worker Supervisor 2.0 kill, snapshot recovery & B->C degradation ──
  {
    const name = 'C9: Worker Supervisor 2.0 kill, snapshot recovery & B->C degradation';
    let canvas: HTMLCanvasElement | null = null;
    let tmp: Hyperion | null = null;
    try {
      canvas = createTempCanvas(128);
      let resolveFirst!: (ev: WorkerRecoveredEvent) => void;
      let resolveSecond!: (ev: WorkerRecoveredEvent) => void;
      const firstRec = new Promise<WorkerRecoveredEvent>((r) => { resolveFirst = r; });
      const secondRec = new Promise<WorkerRecoveredEvent>((r) => { resolveSecond = r; });
      let recCount = 0;

      tmp = await Hyperion.create({
        canvas,
        preferredMode: 'B',
        maxWorkerRestarts: 1,
        onWorkerRecovered: (ev) => {
          recCount++;
          if (recCount === 1) resolveFirst(ev);
          else if (recCount === 2) resolveSecond(ev);
        },
      });
      activeEngines.add(tmp);

      tmp.resize(128, 128);
      fitView(tmp, 0, 0, 5);
      tmp.spawn().position(0, 0, 0).scale(4, 4, 1);
      tmp.start();
      await frames(6);

      const cpOk = await tmp.captureCheckpoint();
      if (!cpOk) throw new Error('captureCheckpoint() returned false');

      tmp.forceWorkerFault(1, 'wasm-trap', 'c9-live-trap');
      const r1 = await waitWithTimeout(firstRec, 'Mode B worker restart');
      await frames(6);
      const afterRestart = await probeSceneHdr(tmp, [[0, 0]]);
      const r1Ok = r1.strategy === 'restart' && r1.toMode === 'B' && r1.restoredFrom === 'snapshot';
      const p1Ok = afterRestart === null ? true : isWhite(afterRestart[0]);

      tmp.forceWorkerFault(1, 'timeout', 'c9-live-timeout');
      const r2 = await waitWithTimeout(secondRec, 'Mode B->C degradation');
      await frames(6);
      const afterDegrade = await probeSceneHdr(tmp, [[0, 0]]);
      const r2Ok = r2.strategy === 'degrade' && r2.fromMode === 'B' && r2.toMode === 'C' && tmp.mode === 'C';
      const p2Ok = afterDegrade === null ? true : isWhite(afterDegrade[0]);

      reporter.check(
        name,
        r1Ok && p1Ok && r2Ok && p2Ok,
        `r1=${r1.strategy}:${r1.fromMode}->${r1.toMode}(${r1.restoredFrom}) px=${afterRestart ? fmt([afterRestart[0][0]]) : 'skip'}, r2=${r2.strategy}:${r2.fromMode}->${r2.toMode}(${r2.restoredFrom}) px=${afterDegrade ? fmt([afterDegrade[0][0]]) : 'skip'}`,
      );
    } catch (err) {
      reporter.check(name, false, err instanceof Error ? err.message : String(err));
    } finally {
      cleanupTemp(tmp, canvas);
    }
  }

  // ── 9. C9: Transparent device.lost recovery & texture re-upload ──────────
  {
    const name = 'C9: Transparent device.lost recovery & texture re-upload';
    let canvas: HTMLCanvasElement | null = null;
    let tmp: Hyperion | null = null;
    let blobUrl: string | undefined;
    try {
      blobUrl = await makeMagentaPngBlobUrl();
      canvas = createTempCanvas(128);
      let resolveRec!: (ev: DeviceRecoveredEvent) => void;
      const recovered = new Promise<DeviceRecoveredEvent>((r) => { resolveRec = r; });

      tmp = await Hyperion.create({
        canvas,
        preferredMode: 'B',
        deviceLostRecovery: true,
        deviceRecoveryDelayMs: 20,
        onDeviceRecovered: (ev) => resolveRec(ev),
      });
      activeEngines.add(tmp);

      const tex = await tmp.loadTexture(blobUrl);
      tmp.resize(128, 128);
      fitView(tmp, 0, 0, 5);
      tmp.spawn().position(0, 0, 0).scale(4, 4, 1).texture(tex);
      tmp.start();
      await frames(6);

      const before = await probeSceneHdr(tmp, [[0, 0]]);
      const beforeOk = before === null ? true : isMagenta(before[0]);

      tmp.forceDeviceLost('c9-live-device-lost');
      const ev = await waitWithTimeout(recovered, 'device.lost recovery');
      await frames(6);

      const after = await probeSceneHdr(tmp, [[0, 0]]);
      const afterOk = after === null ? true : isMagenta(after[0]);
      const ok = beforeOk && ev.ok && ev.texturesRestored >= 1 && afterOk;

      reporter.check(
        name,
        ok,
        `before=${before ? fmt(before[0]) : 'skip'}, rec={ok:${ev.ok},attempt:${ev.attempt},restored:${ev.texturesRestored},remap:${ev.textureRemap.length}}, after=${after ? fmt(after[0]) : 'skip'}${ev.error ? ` err=${ev.error}` : ''}`,
      );
    } catch (err) {
      reporter.check(name, false, err instanceof Error ? err.message : String(err));
    } finally {
      cleanupTemp(tmp, canvas, blobUrl);
    }
  }
}

export function teardownC9Checks(): void {
  for (const e of Array.from(activeEngines)) {
    try { e.destroy(); } catch { /* ignore */ }
    activeEngines.delete(e);
  }
  for (const c of Array.from(activeCanvases)) {
    try { c.remove(); } catch { /* ignore */ }
    activeCanvases.delete(c);
  }
  for (const u of Array.from(activeBlobUrls)) {
    try { URL.revokeObjectURL(u); } catch { /* ignore */ }
    activeBlobUrls.delete(u);
  }
}
