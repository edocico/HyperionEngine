import { Hyperion, WebGpuUnavailableError } from 'hyperion-engine';
import { ProfilerOverlay } from 'hyperion-engine/debug';

const canvas = document.getElementById('canvas') as HTMLCanvasElement;
const selEl = document.getElementById('sel') as HTMLElement;
const marqueeEl = document.getElementById('marquee') as HTMLDivElement;
const toggleProfilerBtn = document.getElementById('toggle-profiler') as HTMLButtonElement;
const banner = document.getElementById('banner') as HTMLDivElement;

function showBanner(msg: string): void {
  banner.style.display = 'flex';
  banner.textContent = msg;
}

async function main(): Promise<void> {
  const engine = await Hyperion.create({
    canvas,
    preferredMode: 'B',
    renderMode: 'on-demand',
  });

  // Soft drop shadow behind artboard
  engine.spawn()
    .position(-2.5, 0.2)
    .depth(-0.2)
    .boxShadow(4.2, 2.8, 0.22, 0.45, 0, 0, 0, 0.45)
    .transparent();

  // Vector artboard card
  engine.spawn()
    .position(-2.5, 0.35)
    .roundedRect(4.2, 2.8, {
      radii: 0.22,
      fill: [0.16, 0.2, 0.29, 1.0],
      stroke: [0.38, 0.65, 1.0, 1.0],
      strokeWidth: 0.04,
    });

  // Gradient card
  engine.spawn()
    .position(3.0, 1.2)
    .scale(2.8, 2.0)
    .gradient({
      type: 'linear',
      angle: 0.6,
      stops: [
        { pos: 0, color: [0.95, 0.35, 0.55, 1] },
        { pos: 1, color: [0.25, 0.55, 1.0, 1] },
      ],
    });

  // Circle badge
  engine.spawn()
    .position(2.8, -1.6)
    .circle(1.0, {
      fill: [0.12, 0.78, 0.58, 1.0],
      stroke: [0.85, 1.0, 0.94, 1.0],
      strokeWidth: 0.06,
    });

  // Divider line
  engine.spawn()
    .position(-2.5, -1.8)
    .line(-2.2, 0, 2.2, 0, 0.06);

  engine.selection?.onChange((ev) => {
    selEl.textContent = String(ev.selected.length);
  });
  engine.enableOutlines({ color: [0.22, 0.74, 0.97, 1.0], width: 2.5 });

  let zoom = 1;
  let camX = 0;
  let camY = 0;
  let dragMode: 'none' | 'pan' | 'marquee' = 'none';
  let startX = 0;
  let startY = 0;

  canvas.addEventListener('pointerdown', (e) => {
    startX = e.clientX;
    startY = e.clientY;
    if (e.altKey || e.button === 1) {
      dragMode = 'pan';
    } else {
      dragMode = 'marquee';
      marqueeEl.style.display = 'block';
      marqueeEl.style.left = `${startX}px`;
      marqueeEl.style.top = `${startY}px`;
      marqueeEl.style.width = '0px';
      marqueeEl.style.height = '0px';
    }
  });

  window.addEventListener('pointermove', (e) => {
    if (dragMode === 'pan') {
      const dx = (e.clientX - startX) / Math.max(1, canvas.clientHeight) * (20 / zoom);
      const dy = (e.clientY - startY) / Math.max(1, canvas.clientHeight) * (20 / zoom);
      camX -= dx;
      camY += dy;
      startX = e.clientX;
      startY = e.clientY;
      engine.cam.position(camX, camY, 0);
      engine.requestRender();
    } else if (dragMode === 'marquee') {
      const left = Math.min(startX, e.clientX);
      const top = Math.min(startY, e.clientY);
      marqueeEl.style.left = `${left}px`;
      marqueeEl.style.top = `${top}px`;
      marqueeEl.style.width = `${Math.abs(e.clientX - startX)}px`;
      marqueeEl.style.height = `${Math.abs(e.clientY - startY)}px`;
    }
  });

  window.addEventListener('pointerup', (e) => {
    if (dragMode === 'marquee') {
      marqueeEl.style.display = 'none';
      const moved = Math.hypot(e.clientX - startX, e.clientY - startY);
      if (moved < 4) {
        const hit = engine.picking.hitTest(e.clientX, e.clientY);
        engine.selection?.clear();
        if (hit !== null) engine.selection?.select(hit);
      } else {
        const ids = engine.picking.queryScreenRect(startX, startY, e.clientX, e.clientY);
        engine.selection?.clear();
        for (const id of ids) engine.selection?.select(id);
      }
      engine.requestRender();
    }
    dragMode = 'none';
  });

  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.1 : 1 / 1.1;
    zoom = Math.max(0.25, Math.min(8, zoom * factor));
    engine.cam.zoomAtPoint(zoom, e.clientX, e.clientY);
    camX = engine.cam.x;
    camY = engine.cam.y;
    engine.requestRender();
  }, { passive: false });

  const profiler = new ProfilerOverlay({ updateIntervalMs: 120, position: 'bottom-right' });
  let profilerVisible = false;
  toggleProfilerBtn.addEventListener('click', () => {
    profilerVisible = !profilerVisible;
    if (profilerVisible) {
      profiler.show(canvas);
    } else {
      profiler.hide();
    }
  });

  engine.addHook('frameEnd', () => {
    if (profilerVisible) {
      profiler.update(engine.stats, {
        memoryStats: engine.memoryStats,
      });
    }
  });

  engine.start();
  engine.requestRender();
}

main().catch((err) => {
  if (err instanceof WebGpuUnavailableError) {
    showBanner(`WebGPU is required for this example (${err.reason}): ${err.message}`);
  } else {
    showBanner(`Failed to start Hyperion: ${err instanceof Error ? err.message : String(err)}`);
  }
});
