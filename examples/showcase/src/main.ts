import { WebGpuUnavailableError } from 'hyperion-engine';
import { startCanvasDemo, type ActiveDemoController, type CanvasDemoAPI } from './canvas-demo';
import { startSwarmDemo, type SwarmDemoAPI } from './swarm-demo';

type TabId = 'canvas' | 'swarm';

const mountEl = document.getElementById('canvas-mount') as HTMLDivElement;
const banner = document.getElementById('banner') as HTMLDivElement;
const panelCanvas = document.getElementById('panel-canvas') as HTMLElement;
const panelSwarm = document.getElementById('panel-swarm') as HTMLElement;
const tierPill = document.getElementById('hud-tier-pill') as HTMLElement;
const hudFps = document.getElementById('hud-fps') as HTMLElement;
const hudMs = document.getElementById('hud-ms') as HTMLElement;
const hudEntities = document.getElementById('hud-entities') as HTMLElement;
const hudMode = document.getElementById('hud-mode') as HTMLElement;
const hudTransport = document.getElementById('hud-transport') as HTMLElement;
const hudTier = document.getElementById('hud-tier') as HTMLElement;
const canvasStatus = document.getElementById('canvas-status') as HTMLElement;
const swarmStatus = document.getElementById('swarm-status') as HTMLElement;

let activeTab: TabId = 'canvas';
let activeDemo: ActiveDemoController | null = null;
let canvasApi: CanvasDemoAPI | null = null;
let swarmApi: SwarmDemoAPI | null = null;
let switchToken = 0;

function showBanner(msg: string): void {
  banner.style.display = 'flex';
  banner.textContent = msg;
}

async function switchTab(tab: TabId): Promise<void> {
  const token = ++switchToken;
  activeTab = tab;
  if (location.hash !== `#${tab}`) {
    history.replaceState(null, '', `#${tab}`);
  }

  document.querySelectorAll('.tab').forEach((el) => {
    el.classList.toggle('active', (el as HTMLElement).dataset.tab === tab);
  });
  panelCanvas.style.display = tab === 'canvas' ? 'block' : 'none';
  panelSwarm.style.display = tab === 'swarm' ? 'block' : 'none';
  tierPill.style.display = tab === 'swarm' ? 'inline-block' : 'none';

  if (activeDemo) {
    activeDemo.destroy();
    activeDemo = null;
    canvasApi = null;
    swarmApi = null;
  }
  mountEl.innerHTML = '';

  const canvas = document.createElement('canvas');
  const rect = mountEl.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.max(1, Math.floor((rect.width || window.innerWidth) * dpr));
  canvas.height = Math.max(1, Math.floor((rect.height || (window.innerHeight - 48)) * dpr));
  mountEl.appendChild(canvas);

  try {
    if (tab === 'canvas') {
      const demo = await startCanvasDemo(canvas, (msg) => { canvasStatus.textContent = msg; });
      if (token !== switchToken) { demo.destroy(); return; }
      activeDemo = demo;
      canvasApi = demo.api;
    } else {
      const demo = await startSwarmDemo(canvas, (msg) => { swarmStatus.textContent = msg; });
      if (token !== switchToken) { demo.destroy(); return; }
      activeDemo = demo;
      swarmApi = demo.api;
    }
    banner.style.display = 'none';
  } catch (err) {
    if (err instanceof WebGpuUnavailableError) {
      showBanner(`WebGPU is required for Hyperion Showcase (${err.reason}): ${err.message}`);
    } else {
      showBanner(`Showcase failed to initialize: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

document.querySelectorAll<HTMLButtonElement>('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    const tab = (btn.dataset.tab === 'swarm' ? 'swarm' : 'canvas') as TabId;
    void switchTab(tab);
  });
});

window.setInterval(() => {
  if (!activeDemo) return;
  const s = activeDemo.engine.stats;
  hudFps.textContent = String(Math.round(s.fps || 0));
  hudMs.textContent = `${((s.frameTimeAvg || 0) * 1000).toFixed(1)}ms`;
  hudEntities.textContent = s.entityCount.toLocaleString();
  hudMode.textContent = activeDemo.engine.mode;
  hudTransport.textContent = activeDemo.engine.transport;
  if (swarmApi) {
    hudTier.textContent = swarmApi.getState().tier;
  }
}, 200);

// Automation / telemetry hook for Playwright E2E verification
(window as unknown as Record<string, unknown>).__SHOWCASE__ = {
  getActiveTab: () => activeTab,
  switchTab,
  getCanvasApi: () => canvasApi,
  getSwarmApi: () => swarmApi,
  getStats: () => activeDemo ? {
    tab: activeTab,
    mode: activeDemo.engine.mode,
    transport: activeDemo.engine.transport,
    stats: activeDemo.engine.stats,
    extra: activeDemo.getExtraInfo(),
  } : null,
};

const initial: TabId = location.hash === '#swarm' ? 'swarm' : 'canvas';
void switchTab(initial);
