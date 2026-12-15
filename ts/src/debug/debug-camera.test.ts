import { describe, it, expect, vi } from 'vitest';
import { debugCameraPlugin } from './debug-camera';

function mockPluginContext() {
  const scrollCallbacks: Array<(dx: number, dy: number) => void> = [];
  const keyCallbacks = new Map<string, Array<(code: string) => void>>();
  const preTickHooks: Array<(dt: number) => void> = [];
  const heldKeys = new Set<string>();

  const cam = {
    x: 0,
    y: 0,
    zoomLevel: 1,
    position: vi.fn((x: number, y: number, _z = 0) => {
      cam.x = x;
      cam.y = y;
    }),
    zoom: vi.fn((level: number) => {
      cam.zoomLevel = Math.max(0.01, level);
    }),
  };

  return {
    engine: {
      input: {
        isKeyDown: vi.fn((code: string) => heldKeys.has(code)),
        onKey: vi.fn((code: string, fn: (code: string) => void) => {
          const list = keyCallbacks.get(code) ?? [];
          list.push(fn);
          keyCallbacks.set(code, list);
          return () => {};
        }),
        onScroll: vi.fn((fn: (dx: number, dy: number) => void) => {
          scrollCallbacks.push(fn);
          return () => {};
        }),
      },
      cam,
    },
    systems: {
      addPreTick: vi.fn((fn: (dt: number) => void) => { preTickHooks.push(fn); }),
      removePreTick: vi.fn(),
      addPostTick: vi.fn(), removePostTick: vi.fn(),
      addFrameEnd: vi.fn(), removeFrameEnd: vi.fn(),
    },
    events: { on: vi.fn(), off: vi.fn(), once: vi.fn(), emit: vi.fn() },
    rendering: null, gpu: null,
    storage: { createMap: vi.fn(), getMap: vi.fn(), destroyAll: vi.fn() },
    _emitScroll: (dx: number, dy: number) => scrollCallbacks.forEach((fn) => fn(dx, dy)),
    _tick: (dt: number) => preTickHooks.forEach((fn) => fn(dt)),
    _setKeyDown: (code: string, down: boolean) => {
      if (down) heldKeys.add(code);
      else heldKeys.delete(code);
    },
  } as any;
}

describe('debugCameraPlugin', () => {
  it('has correct name and version', () => {
    const plugin = debugCameraPlugin();
    expect(plugin.name).toBe('debug-camera');
    expect(plugin.version).toBeDefined();
  });

  it('registers a preTick hook on install', () => {
    const ctx = mockPluginContext();
    debugCameraPlugin().install(ctx);
    expect(ctx.systems.addPreTick).toHaveBeenCalled();
  });

  it('returns cleanup function that removes hooks', () => {
    const ctx = mockPluginContext();
    const cleanup = debugCameraPlugin().install(ctx);
    expect(typeof cleanup).toBe('function');
    cleanup!();
    expect(ctx.systems.removePreTick).toHaveBeenCalled();
  });

  it('keeps zoomLevel in a reasonable range (0.5, 1.0) on standard DOM wheel dy = +100', () => {
    const ctx = mockPluginContext();
    debugCameraPlugin().install(ctx);

    ctx._emitScroll(0, 100);

    expect(ctx.engine.cam.zoomLevel).toBeGreaterThan(0.5);
    expect(ctx.engine.cam.zoomLevel).toBeLessThan(1.0);
  });

  it('clamps extreme wheel zoom and zooms in on negative dy', () => {
    const ctx = mockPluginContext();
    debugCameraPlugin().install(ctx);

    ctx._emitScroll(0, -100);
    expect(ctx.engine.cam.zoomLevel).toBeGreaterThan(1.0);
    expect(ctx.engine.cam.zoomLevel).toBeLessThan(1.5);

    ctx._emitScroll(0, 100_000);
    expect(ctx.engine.cam.zoomLevel).toBeCloseTo(0.01);

    ctx._emitScroll(0, -1_000_000);
    expect(Number.isFinite(ctx.engine.cam.zoomLevel)).toBe(true);
    expect(ctx.engine.cam.zoomLevel).toBeLessThanOrEqual(100);
  });

  it('reads live camera position after external moves and scales pan by 1 / zoomLevel', () => {
    const ctx = mockPluginContext();
    debugCameraPlugin().install(ctx);

    ctx.engine.cam.position(50, -30, 0);
    ctx._setKeyDown('KeyD', true);
    ctx._tick(1.0);

    // Default moveSpeed = 10 at zoomLevel = 1 -> 50 + 10 = 60, y stays -30
    expect(ctx.engine.cam.x).toBeCloseTo(60);
    expect(ctx.engine.cam.y).toBeCloseTo(-30);

    // At zoomLevel = 2, world pan speed halves (10 / 2 = 5)
    ctx.engine.cam.zoom(2);
    ctx._tick(1.0);
    expect(ctx.engine.cam.x).toBeCloseTo(65);
    expect(ctx.engine.cam.y).toBeCloseTo(-30);
  });
});
