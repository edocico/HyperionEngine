import { describe, it, expect, vi } from 'vitest';
import { InfiniteViewportController, type ViewportEngineLike } from './viewport-controller';

function makeMockEngine(width = 800, height = 600): ViewportEngineLike & {
  renderRequests: number;
  camState: { x: number; y: number; z: number; zoom: number; width: number; height: number };
} {
  const camState = { x: 0, y: 0, z: 0, zoom: 1, width: 20 * (width / height), height: 20 };
  const engine: ViewportEngineLike & {
    renderRequests: number;
    camState: typeof camState;
  } = {
    renderRequests: 0,
    camState,
    viewportSize: [width, height],
    cam: {
      get x() { return camState.x; },
      get y() { return camState.y; },
      get z() { return camState.z; },
      get zoomLevel() { return camState.zoom; },
      get width() { return camState.width / camState.zoom; },
      get height() { return camState.height / camState.zoom; },
      position(x, y, z = camState.z) {
        camState.x = x;
        camState.y = y;
        camState.z = z;
      },
      zoom(level) {
        camState.zoom = Math.max(0.01, level);
      },
      screenToWorld(sx, sy, cw = width, ch = height) {
        const vw = camState.width / camState.zoom;
        const vh = camState.height / camState.zoom;
        return [
          camState.x + (sx / cw - 0.5) * vw,
          camState.y + (0.5 - sy / ch) * vh,
          0,
        ];
      },
      zoomAtPoint(newZoom, sx, sy, cw = width, ch = height) {
        const before = engine.cam.screenToWorld(sx, sy, cw, ch);
        camState.zoom = Math.max(0.01, newZoom);
        const after = engine.cam.screenToWorld(sx, sy, cw, ch);
        camState.x += before[0] - after[0];
        camState.y += before[1] - after[1];
      },
    },
    requestRender() {
      engine.renderRequests += 1;
    },
    getSelectionBounds() {
      return { minX: -2, minY: -1, maxX: 4, maxY: 3, width: 6, height: 4, centerX: 1, centerY: 1, count: 2 };
    },
  };
  return engine;
}

describe('InfiniteViewportController', () => {
  it('pans proportionally in world space and requests render for on-demand mode', () => {
    const engine = makeMockEngine(800, 600);
    const ctrl = new InfiniteViewportController(engine);
    const onChange = vi.fn();
    const unsub = ctrl.onChange(onChange);

    ctrl.panByScreen(80, -60);
    // 600 px height maps to 20 world units -> 1 px = 1/30 world unit.
    expect(engine.cam.x).toBeCloseTo(-80 / 30, 4);
    expect(engine.cam.y).toBeCloseTo(-60 / 30, 4);
    expect(engine.renderRequests).toBe(1);
    expect(onChange).toHaveBeenCalledTimes(1);

    unsub();
    ctrl.panByScreen(10, 0);
    expect(onChange).toHaveBeenCalledTimes(1);
    ctrl.destroy();
  });

  it('zooms around cursor anchor while clamping to minZoom/maxZoom', () => {
    const engine = makeMockEngine(800, 600);
    const ctrl = new InfiniteViewportController(engine, { minZoom: 0.25, maxZoom: 4 });

    const beforeWorld = engine.cam.screenToWorld(200, 150, 800, 600);
    ctrl.zoomAtScreen(2, 200, 150);
    const afterWorld = engine.cam.screenToWorld(200, 150, 800, 600);

    expect(engine.cam.zoomLevel).toBeCloseTo(2, 5);
    expect(afterWorld[0]).toBeCloseTo(beforeWorld[0], 4);
    expect(afterWorld[1]).toBeCloseTo(beforeWorld[1], 4);

    ctrl.zoomAtScreen(100, 400, 300);
    expect(engine.cam.zoomLevel).toBe(4);
    ctrl.zoomAtScreen(0.01, 400, 300);
    expect(engine.cam.zoomLevel).toBe(0.25);
    ctrl.destroy();
  });

  it('fits bounds and current selection with pixel padding and resets cleanly', () => {
    const engine = makeMockEngine(800, 600);
    const ctrl = new InfiniteViewportController(engine);

    ctrl.zoomToSelection(60);
    expect(engine.cam.x).toBeCloseTo(1, 4);
    expect(engine.cam.y).toBeCloseTo(1, 4);
    expect(engine.cam.zoomLevel).toBeGreaterThan(2);

    ctrl.fitBounds({ minX: -20, minY: -10, maxX: 20, maxY: 10 }, 0);
    expect(engine.cam.x).toBeCloseTo(0, 4);
    expect(engine.cam.y).toBeCloseTo(0, 4);
    expect(engine.cam.zoomLevel).toBeCloseTo((20 * 800 / 600) / 40, 4);

    ctrl.reset();
    expect(engine.cam.x).toBe(0);
    expect(engine.cam.y).toBe(0);
    expect(engine.cam.zoomLevel).toBe(1);
    ctrl.destroy();
  });

  it('applies pan inertia damping across update(dt) ticks', () => {
    const engine = makeMockEngine(800, 600);
    const ctrl = new InfiniteViewportController(engine, { inertia: true, damping: 8 });
    ctrl.injectVelocity(10, -5);
    const changed = ctrl.update(0.016);
    expect(changed).toBe(true);
    expect(engine.cam.x).toBeGreaterThan(0);
    expect(engine.cam.y).toBeLessThan(0);

    for (let i = 0; i < 120; i++) ctrl.update(0.016);
    expect(ctrl.update(0.016)).toBe(false);
    ctrl.destroy();
  });
});
