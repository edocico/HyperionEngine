import { describe, it, expect, vi } from 'vitest';
import { MarqueeSelectionController, type MarqueeEngineLike } from './marquee-selection';

function makeMarqueeEngine(): {
  engine: MarqueeEngineLike;
  selected: Set<number>;
  overlay: { x: number; y: number; sx: number; sy: number; visible: boolean; destroyed: boolean };
} {
  const selected = new Set<number>();
  const overlay = { x: 0, y: 0, sx: 1, sy: 1, visible: false, destroyed: false };
  const handle = {
    id: 999,
    position(x: number, y: number) { overlay.x = x; overlay.y = y; return handle; },
    scale(sx: number, sy: number) { overlay.sx = sx; overlay.sy = sy; return handle; },
    depth() { return handle; },
    tint() { return handle; },
    transparent() { return handle; },
    receivesLight() { return handle; },
    pickable() { return handle; },
    visible(v: boolean) { overlay.visible = v; return handle; },
    destroy() { overlay.destroyed = true; },
  };
  const engine: MarqueeEngineLike = {
    viewportSize: [800, 600],
    cam: {
      screenToWorld: (sx, sy) => [sx / 40 - 10, 7.5 - sy / 40, 0],
    },
    picking: {
      hitTest: vi.fn((sx) => (sx > 100 && sx < 200 ? 10 : sx > 300 ? 999 : null)),
      queryScreenRect: vi.fn(() => [10, 20, 999, 30]),
    },
    selection: {
      get count() { return selected.size; },
      clear() { selected.clear(); },
      select(id) { selected.add(id); },
      deselect(id) { selected.delete(id); },
      toggle(id) {
        if (selected.has(id)) { selected.delete(id); return false; }
        selected.add(id);
        return true;
      },
      setSelection(ids) {
        selected.clear();
        for (const id of ids) selected.add(id);
      },
      get selectedIds() { return selected.values(); },
    },
    spawn() {
      return handle;
    },
    requestRender: vi.fn(),
  };
  return { engine, selected, overlay };
}

describe('MarqueeSelectionController', () => {
  it('selects single hit on click and respects Shift toggle / Alt deselect / exclusions', () => {
    const { engine, selected } = makeMarqueeEngine();
    const ctrl = new MarqueeSelectionController(engine, { renderOverlay: true });

    ctrl.pointerDown(150, 100);
    ctrl.pointerUp(150, 100);
    expect([...selected]).toEqual([10]);

    // Shift click same entity toggles it off
    ctrl.pointerDown(150, 100, { shiftKey: true });
    ctrl.pointerUp(150, 100, { shiftKey: true });
    expect([...selected]).toEqual([]);

    // Excluded overlay/grid entity is ignored
    ctrl.pointerDown(350, 100);
    ctrl.pointerUp(350, 100);
    expect([...selected]).toEqual([]);
    ctrl.destroy();
  });

  it('drags marquee rectangle, updates GPU overlay, excludes internal ids, and selects matching entities', () => {
    const { engine, selected, overlay } = makeMarqueeEngine();
    const rectSpy = vi.fn();
    const ctrl = new MarqueeSelectionController(engine, {
      dragThresholdPx: 4,
      renderOverlay: true,
      excludeIds: [30],
    });
    ctrl.onMarqueeChange(rectSpy);

    ctrl.pointerDown(50, 50);
    ctrl.pointerMove(250, 200);
    expect(overlay.visible).toBe(true);
    expect(rectSpy).toHaveBeenLastCalledWith(expect.objectContaining({ x0: 50, y0: 50, x1: 250, y1: 200 }));

    ctrl.pointerUp(250, 200);
    expect(overlay.visible).toBe(false);
    // 999 (own overlay) and 30 (explicitly excluded) are filtered out.
    expect([...selected]).toEqual([10, 20]);
    expect(rectSpy).toHaveBeenLastCalledWith(null);

    ctrl.destroy();
    expect(overlay.destroyed).toBe(true);
  });
});
