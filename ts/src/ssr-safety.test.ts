import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GameLoop } from './game-loop';
import { ProfilerOverlay } from './profiler';
import { ecsInspectorPlugin } from './debug/ecs-inspector';
import { cloneCanvasForFallback } from './resilience';
import { detectCapabilities, detectSubgroupSupport } from './capabilities';
import type { PluginContext } from './plugin-context';

const TS_ROOT = fileURLToPath(new URL('..', import.meta.url));

describe('SSR safety guards (C11.3)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('GameLoop falls back to setTimeout when requestAnimationFrame is unavailable in SSR/Node', async () => {
    vi.stubGlobal('requestAnimationFrame', undefined);
    vi.stubGlobal('cancelAnimationFrame', undefined);
    vi.stubGlobal('document', undefined);

    let ticks = 0;
    const loop = new GameLoop(() => {
      ticks += 1;
      if (ticks >= 2) loop.stop();
    });
    expect(() => loop.start()).not.toThrow();
    await new Promise((r) => setTimeout(r, 80));
    loop.stop();
    expect(ticks).toBeGreaterThanOrEqual(1);
  });

  it('ProfilerOverlay.show() is a safe no-op when document is undefined', () => {
    vi.stubGlobal('document', undefined);
    const overlay = new ProfilerOverlay();
    expect(() => overlay.show({ parentElement: null } as unknown as HTMLCanvasElement)).not.toThrow();
    expect(() => overlay.hide()).not.toThrow();
  });

  it('ecsInspectorPlugin toggle key handler is a safe no-op when document is undefined', () => {
    vi.stubGlobal('document', undefined);
    let keyCb: (() => void) | undefined;
    const plugin = ecsInspectorPlugin();
    const fakeCtx = {
      engine: {
        input: {
          onKey: (_code: string, cb: () => void) => {
            keyCb = cb;
            return () => {};
          },
        },
        selection: {
          isSelected: () => false,
          count: 0,
        },
      },
      systems: {
        addPostTick: () => {},
        removePostTick: () => {},
      },
    } as unknown as PluginContext;
    const cleanup = plugin.install(fakeCtx);
    expect(() => keyCb?.()).not.toThrow();
    if (typeof cleanup === 'function') cleanup();
  });

  it('cloneCanvasForFallback returns original canvas when document is undefined', () => {
    vi.stubGlobal('document', undefined);
    const stub = { parentNode: {} } as unknown as HTMLCanvasElement;
    expect(cloneCanvasForFallback(stub)).toBe(stub);
  });

  it('detectCapabilities and detectSubgroupSupport work with navigator undefined', () => {
    vi.stubGlobal('navigator', undefined);
    const caps = detectCapabilities();
    expect(caps.webgpu).toBe(false);
    expect(caps.webgpuInWorker).toBe(false);
    expect(detectSubgroupSupport(new Set(['subgroups']))).toEqual({
      supported: true,
      hasSubgroupId: false,
    });
  });

  it('platform-io.browser.ts contains zero node: imports or dynamic node specifiers', () => {
    const src = readFileSync(join(TS_ROOT, 'src/platform-io.browser.ts'), 'utf8');
    expect(src).not.toMatch(/node:/);
    expect(src).not.toMatch(/\bimport\s*\(/);
  });
});
