import type { HyperionStats, MemoryStats } from './types';
import type { PassTiming } from './render/gpu-profiler';

export interface ProfilerConfig {
  position?: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';
  mount?: HTMLElement;
  updateIntervalMs?: number;
  showSparkline?: boolean;
}

export interface ProfilerExtraStats {
  memoryStats?: MemoryStats;
  gpuTimings?: readonly PassTiming[];
  gpuFrameMs?: number | null;
  drawCalls?: number;
  simMs?: number;
}

const SPARKLINE_SAMPLES = 60;
const SPARKLINE_WIDTH = 180;
const SPARKLINE_HEIGHT = 36;

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

/**
 * Throttled performance overlay (ProfilerOverlay 2.0) displaying live engine stats,
 * WASM/GPU memory, draw calls, simulation/GPU timings, top GPU passes, and a 60-sample
 * frame-time sparkline canvas.
 */
export class ProfilerOverlay {
  private container: HTMLDivElement | null = null;
  private parent: HTMLElement | null = null;
  private statsText: HTMLPreElement | null = null;
  private sparklineCanvas: HTMLCanvasElement | null = null;
  private readonly config: ProfilerConfig;
  private readonly updateIntervalMs: number;
  private readonly showSparkline: boolean;
  private readonly frameRing = new Float32Array(SPARKLINE_SAMPLES);
  private frameRingIdx = 0;
  private frameRingCount = 0;
  private lastRenderTime = -Infinity;

  constructor(config?: ProfilerConfig) {
    this.config = config ?? {};
    this.updateIntervalMs = Math.max(0, config?.updateIntervalMs ?? 100);
    this.showSparkline = config?.showSparkline ?? true;
  }

  show(canvas: HTMLCanvasElement): void {
    if (this.container || typeof document === 'undefined') return;
    this.parent = this.config.mount ?? canvas.parentElement;
    if (!this.parent) return;

    this.container = document.createElement('div');
    this.container.style.cssText = this.positionStyle();
    this.container.style.position = 'absolute';
    this.container.style.background = 'rgba(0,0,0,0.78)';
    this.container.style.color = '#0f0';
    this.container.style.fontFamily = 'monospace';
    this.container.style.fontSize = '11px';
    this.container.style.padding = '8px';
    this.container.style.borderRadius = '4px';
    this.container.style.pointerEvents = 'none';
    this.container.style.zIndex = '9999';
    this.container.style.lineHeight = '1.35';

    this.statsText = document.createElement('pre');
    this.statsText.style.margin = '0';
    this.container.appendChild(this.statsText);

    if (this.showSparkline) {
      const sp = document.createElement('canvas');
      sp.width = SPARKLINE_WIDTH;
      sp.height = SPARKLINE_HEIGHT;
      sp.style.display = 'block';
      sp.style.marginTop = '6px';
      sp.style.background = 'rgba(0, 32, 0, 0.45)';
      sp.style.border = '1px solid rgba(0, 255, 0, 0.25)';
      this.sparklineCanvas = sp;
      this.container.appendChild(sp);
    }

    this.parent.appendChild(this.container);
    this.lastRenderTime = -Infinity;
  }

  hide(): void {
    if (this.container && this.parent) {
      this.parent.removeChild(this.container);
      this.container = null;
      this.statsText = null;
      this.sparklineCanvas = null;
      this.parent = null;
    }
  }

  update(stats: HyperionStats, extra?: ProfilerExtraStats, force = false): void {
    const dtMs = Math.max(0, stats.frameDt * 1000);
    this.frameRing[this.frameRingIdx] = dtMs;
    this.frameRingIdx = (this.frameRingIdx + 1) % SPARKLINE_SAMPLES;
    if (this.frameRingCount < SPARKLINE_SAMPLES) this.frameRingCount += 1;

    if (!this.statsText) return;

    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (!force && this.lastRenderTime > -Infinity && now - this.lastRenderTime < this.updateIntervalMs) {
      return;
    }
    this.lastRenderTime = now;

    const lines = [
      `FPS: ${stats.fps}  Mode: ${stats.mode}`,
      `Entities: ${stats.entityCount}  Ticks: ${stats.tickCount}`,
      `Frame: ${dtMs.toFixed(1)}ms  Avg: ${(stats.frameTimeAvg * 1000).toFixed(1)}ms  Max: ${(stats.frameTimeMax * 1000).toFixed(1)}ms`,
    ];

    if (extra?.simMs !== undefined) {
      lines.push(`Sim: ${extra.simMs.toFixed(2)}ms${extra.drawCalls !== undefined ? `  Draws: ${extra.drawCalls}` : ''}`);
    } else if (extra?.drawCalls !== undefined) {
      lines.push(`Draws: ${extra.drawCalls}`);
    }

    if (typeof extra?.gpuFrameMs === 'number' && Number.isFinite(extra.gpuFrameMs)) {
      lines.push(`GPU: ${extra.gpuFrameMs.toFixed(2)}ms`);
    }

    if (extra?.memoryStats) {
      const m = extra.memoryStats;
      lines.push(`WASM: ${formatMiB(m.wasmHeapBytes)}  GPU Buf: ${formatMiB(m.gpuBufferBytes)}  Tex: ${formatMiB(m.gpuTextureBytes)}`);
    }

    if (extra?.gpuTimings && extra.gpuTimings.length > 0) {
      const top = [...extra.gpuTimings]
        .sort((a, b) => b.averageMs - a.averageMs)
        .slice(0, 3);
      for (const p of top) {
        lines.push(`  ${p.name}: ${p.averageMs.toFixed(2)}ms`);
      }
    }

    lines.push(`Overflow: ${stats.overflowCount}`);
    this.statsText.textContent = lines.join('\n');

    this.drawSparkline();
  }

  private drawSparkline(): void {
    const canvas = this.sparklineCanvas;
    if (!canvas || typeof canvas.getContext !== 'function' || this.frameRingCount === 0) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = canvas.width || SPARKLINE_WIDTH;
    const h = canvas.height || SPARKLINE_HEIGHT;
    ctx.clearRect(0, 0, w, h);

    let maxMs = 16.7;
    for (let i = 0; i < this.frameRingCount; i++) {
      if (this.frameRing[i] > maxMs) maxMs = this.frameRing[i];
    }
    const scaleMax = Math.max(16.7, maxMs * 1.15);

    // 16.67ms (60 FPS) budget reference line
    const y60 = h - (16.67 / scaleMax) * h;
    ctx.strokeStyle = 'rgba(255, 255, 0, 0.35)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, y60);
    ctx.lineTo(w, y60);
    ctx.stroke();

    ctx.strokeStyle = '#00ff66';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    const start = (this.frameRingIdx - this.frameRingCount + SPARKLINE_SAMPLES) % SPARKLINE_SAMPLES;
    const stepX = w / Math.max(1, SPARKLINE_SAMPLES - 1);
    for (let i = 0; i < this.frameRingCount; i++) {
      const sample = this.frameRing[(start + i) % SPARKLINE_SAMPLES];
      const x = i * stepX;
      const y = h - Math.min(1, sample / scaleMax) * (h - 2) - 1;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }

  destroy(): void {
    this.hide();
  }

  private positionStyle(): string {
    const pos = this.config.position ?? 'top-left';
    switch (pos) {
      case 'top-left': return 'top:0;left:0;';
      case 'top-right': return 'top:0;right:0;';
      case 'bottom-left': return 'bottom:0;left:0;';
      case 'bottom-right': return 'bottom:0;right:0;';
    }
  }
}
