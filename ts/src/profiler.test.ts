import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ProfilerOverlay } from './profiler';

// Mock minimal DOM element with style property
function mockElement(): any {
  return {
    style: {} as Record<string, string>,
    textContent: '',
    appendChild: vi.fn(),
    removeChild: vi.fn(),
  };
}

// Mock minimal canvas with parentElement
function mockCanvas(): HTMLCanvasElement {
  return {
    parentElement: {
      appendChild: vi.fn(),
      removeChild: vi.fn(),
    },
    style: {},
  } as any;
}

// Stub document.createElement since we're in node (no DOM)
beforeEach(() => {
  vi.stubGlobal('document', {
    createElement: vi.fn(() => mockElement()),
  });
  return () => vi.unstubAllGlobals();
});

describe('ProfilerOverlay', () => {
  it('creates without throwing', () => {
    expect(() => new ProfilerOverlay()).not.toThrow();
  });

  it('show attaches DOM element to parent', () => {
    const profiler = new ProfilerOverlay();
    const canvas = mockCanvas();
    profiler.show(canvas);
    expect(canvas.parentElement!.appendChild).toHaveBeenCalled();
  });

  it('hide removes DOM element', () => {
    const profiler = new ProfilerOverlay();
    const canvas = mockCanvas();
    profiler.show(canvas);
    profiler.hide();
    expect(canvas.parentElement!.removeChild).toHaveBeenCalled();
  });

  it('update formats stats into display', () => {
    const profiler = new ProfilerOverlay();
    // update without show — should not throw
    profiler.update({
      fps: 60, entityCount: 1000, mode: 'C', tickCount: 500,
      overflowCount: 0, rejectedCommands: 0, droppedCommandBytes: 0,
      frameDt: 0.016, frameTimeAvg: 0.016, frameTimeMax: 0.02,
    });
  });

  it('C10.4 throttles DOM writes, renders extended VRAM/GPU/drawCalls/simMs, supports mount and sparkline ring', () => {
    let nowMs = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
    const created: any[] = [];
    const ctx2d = {
      clearRect: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(),
      fillRect: vi.fn(),
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
    };
    vi.stubGlobal('document', {
      createElement: vi.fn((tag: string) => {
        const el: any = {
          tagName: tag.toUpperCase(),
          style: {} as Record<string, string>,
          textContent: '',
          width: 0,
          height: 0,
          children: [] as any[],
          appendChild(child: any) { this.children.push(child); return child; },
          removeChild(child: any) {
            const idx = this.children.indexOf(child);
            if (idx >= 0) this.children.splice(idx, 1);
          },
          getContext: tag === 'canvas' ? vi.fn(() => ctx2d) : undefined,
        };
        created.push(el);
        return el;
      }),
    });

    const mount: any = {
      children: [] as any[],
      appendChild(c: any) { this.children.push(c); return c; },
      removeChild(c: any) {
        const idx = this.children.indexOf(c);
        if (idx >= 0) this.children.splice(idx, 1);
      },
    };

    const profiler = new ProfilerOverlay({
      mount,
      updateIntervalMs: 100,
      showSparkline: true,
    } as any);
    profiler.show(mockCanvas());
    expect((mount as any).children.length).toBe(1);

    const baseStats = {
      fps: 60, entityCount: 42, mode: 'A', tickCount: 10,
      overflowCount: 0, rejectedCommands: 0, droppedCommandBytes: 0,
      frameDt: 0.016, frameTimeAvg: 0.016, frameTimeMax: 0.02,
    };
    const extra = {
      memoryStats: {
        wasmHeapBytes: 2 * 1024 * 1024,
        gpuBufferBytes: 512 * 1024,
        gpuTextureBytes: 4 * 1024 * 1024,
        entityMapUtilization: 0.1,
        entityMapCapacity: 1024,
        tierUtilization: [0.1, 0, 0, 0],
      },
      gpuFrameMs: 1.85,
      gpuTimings: [
        { name: 'forward', averageMs: 0.9, lastMs: 0.9, sampleCount: 40 },
        { name: 'lighting', averageMs: 0.5, lastMs: 0.5, sampleCount: 40 },
      ],
      drawCalls: 7,
      simMs: 0.42,
    };

    // First update renders immediately
    (profiler as any).update(baseStats, extra);
    const pre = created.find((e) => e.tagName === 'PRE');
    expect(pre.textContent).toContain('FPS: 60');
    expect(pre.textContent).toContain('Draws: 7');
    expect(pre.textContent).toContain('Sim: 0.42ms');
    expect(pre.textContent).toContain('GPU: 1.85ms');
    expect(pre.textContent).toContain('forward');
    expect(pre.textContent).toContain('WASM:');

    // Within 100ms interval -> DOM text must NOT be rewritten
    nowMs = 1050;
    (profiler as any).update({ ...baseStats, fps: 120 }, extra);
    expect(pre.textContent).toContain('FPS: 60');

    // After 100ms interval -> updates DOM and draws sparkline with 60-sample ring
    for (let i = 0; i < 65; i++) {
      nowMs = 1100 + i * 10;
      (profiler as any).update({ ...baseStats, fps: 90 + i, frameDt: 0.008 + (i % 5) * 0.002 }, extra);
    }
    expect(pre.textContent).toContain('FPS: 150');
    expect(ctx2d.stroke).toHaveBeenCalled();

    profiler.destroy();
    expect((mount as any).children.length).toBe(0);
  });
});
