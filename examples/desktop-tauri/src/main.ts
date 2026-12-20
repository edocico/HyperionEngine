import {
  Hyperion,
  WebGpuUnavailableError,
  probeWebGpuInWorker,
} from 'hyperion-engine';

const canvas = document.getElementById('canvas') as HTMLCanvasElement;
const diagEl = document.getElementById('diag') as HTMLDivElement;
const banner = document.getElementById('banner') as HTMLDivElement;

function showBanner(msg: string): void {
  banner.style.display = 'flex';
  banner.textContent = msg;
}

async function main(): Promise<void> {
  const workerGpu = await probeWebGpuInWorker();
  const engine = await Hyperion.create({
    canvas,
    preferredMode: 'auto',
  });

  const nodes = Array.from({ length: 12 }, (_, i) => {
    const angle = (i / 12) * Math.PI * 2;
    return {
      angle,
      handle: engine.spawn()
        .position(Math.cos(angle) * 4, Math.sin(angle) * 4)
        .roundedRect(0.85, 0.85, {
          radii: 0.18,
          fill: [0.2 + 0.06 * i, 0.55, 1.0 - 0.05 * i, 1.0],
        }),
    };
  });

  engine.addHook('preTick', () => {
    const t = performance.now() * 0.001;
    for (const node of nodes) {
      const a = node.angle + t * 0.5;
      node.handle.position(Math.cos(a) * 4, Math.sin(a) * 3).rotation(a);
    }
  });

  const updateHud = () => {
    const diag = engine.crossOriginDiagnostics;
    const mem = engine.memoryStats;
    diagEl.textContent = [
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
