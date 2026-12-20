import { Hyperion, WebGpuUnavailableError, probeWebGpuInWorker } from 'hyperion-engine';

declare global {
  interface Window {
    hyperionDesktop?: {
      platform: string;
      versions: { electron?: string; chrome?: string; node?: string };
    };
  }
}

const canvas = document.getElementById('canvas') as HTMLCanvasElement;
const diagEl = document.getElementById('diag') as HTMLDivElement;
const banner = document.getElementById('banner') as HTMLDivElement;

function showBanner(msg: string): void {
  banner.style.display = 'flex';
  banner.textContent = msg;
}

async function main(): Promise<void> {
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.max(1, Math.floor(window.innerWidth * dpr));
  canvas.height = Math.max(1, Math.floor(window.innerHeight * dpr));

  const workerGpu = await probeWebGpuInWorker();
  const engine = await Hyperion.create({
    canvas,
    preferredMode: 'auto',
  });

  const nodes = Array.from({ length: 16 }, (_, i) => {
    const angle = (i / 16) * Math.PI * 2;
    return {
      angle,
      handle: engine.spawn({ mode: '2d' })
        .position(Math.cos(angle) * 5, Math.sin(angle) * 4)
        .roundedRect(0.9, 0.9, {
          radii: 0.2,
          fill: [0.18 + 0.04 * i, 0.62, 1.0 - 0.04 * i, 1.0],
        }),
    };
  });

  engine.addHook('preTick', () => {
    const t = performance.now() * 0.001;
    for (const node of nodes) {
      const a = node.angle + t * 0.55;
      node.handle.position(Math.cos(a) * 5.2, Math.sin(a) * 3.8).rotation(a);
    }
  });

  const updateHud = () => {
    const diag = engine.crossOriginDiagnostics;
    const mem = engine.memoryStats;
    const host = window.hyperionDesktop;
    diagEl.textContent = [
      `Hyperion Desktop (Electron ${host?.versions.electron ?? 'browser-preview'})`,
      `Mode: ${engine.mode} (transport: ${engine.transport})`,
      `crossOriginIsolated: ${diag.isolated} | SAB: ${diag.sharedArrayBuffer}`,
      `probeWebGpuInWorker(): ${workerGpu}`,
      `Entities: ${engine.stats.entityCount} | WASM: ${(mem.wasmHeapBytes / 1024).toFixed(1)} KiB`,
      `GPU buffers: ${(mem.gpuBufferBytes / 1024).toFixed(1)} KiB`,
    ].join('\n');
  };

  updateHud();
  window.setInterval(updateHud, 500);
  engine.start();
}

main().catch((err) => {
  if (err instanceof WebGpuUnavailableError) {
    showBanner(`WebGPU unavailable (${err.reason}): ${err.message}`);
  } else {
    showBanner(`Failed to start Hyperion: ${err instanceof Error ? err.message : String(err)}`);
  }
});
