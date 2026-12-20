import { describe, it, expect, vi } from 'vitest';
import { computeSmartGuides, snapAngle, snapValueToGrid } from './snap-engine';
import { TransformGizmoController, type EntityTransformSnapshot, type TransformTargetAdapter } from './transform-gizmo';

describe('SnapEngine', () => {
  it('snaps scalar values to grid and angles to degree increments', () => {
    expect(snapValueToGrid(1.08, 0.5, 0.12)).toBeCloseTo(1.0, 6);
    expect(snapValueToGrid(1.22, 0.5, 0.12)).toBeCloseTo(1.22, 6);
    expect(snapAngle((14 * Math.PI) / 180, 15)).toBeCloseTo((15 * Math.PI) / 180, 6);
  });

  it('computes edge/center smart guides and equal spacing guides', () => {
    const moving = { minX: 1.92, minY: 0, maxX: 3.92, maxY: 2 };
    const targets = [
      { id: 1, bounds: { minX: 2.0, minY: 5, maxX: 4.0, maxY: 7 } },
      { id: 2, bounds: { minX: 10, minY: 0, maxX: 12, maxY: 2 } },
      { id: 3, bounds: { minX: 14, minY: 0, maxX: 16, maxY: 2 } },
    ];
    const res = computeSmartGuides(moving, targets, { toleranceWorld: 0.2, snapToObjects: true, detectSpacing: true });
    expect(res.snappedX).toBe(true);
    expect(res.dx).toBeCloseTo(0.08, 4);
    expect(res.guides.length).toBeGreaterThanOrEqual(1);
    expect(res.guides.some((g) => g.axis === 'x')).toBe(true);

    // Move near equal-spacing position left of target 2 (gap = 2 -> maxX = 8)
    const spacingRes = computeSmartGuides(
      { minX: 5.95, minY: 0, maxX: 7.95, maxY: 2 },
      targets.slice(1),
      { toleranceWorld: 0.2, snapToObjects: true, detectSpacing: true },
    );
    expect(spacingRes.snappedX).toBe(true);
    expect(spacingRes.dx).toBeCloseTo(0.05, 4);
    expect(spacingRes.guides.some((g) => g.kind === 'spacing')).toBe(true);
  });
});

describe('TransformGizmoController', () => {
  function makeAdapter(initial: EntityTransformSnapshot[]): {
    adapter: TransformTargetAdapter;
    store: Map<number, EntityTransformSnapshot>;
  } {
    const store = new Map(initial.map((s) => [s.id, { ...s }]));
    const adapter: TransformTargetAdapter = {
      getSelectedIds: () => Array.from(store.keys()),
      getAllIds: () => Array.from(store.keys()),
      read: (id) => {
        const s = store.get(id);
        return s ? { ...s } : null;
      },
      write: (snap) => {
        store.set(snap.id, { ...snap });
      },
    };
    return { adapter, store };
  }

  it('hit-tests handles, drags to move with smart guides, scales with aspect lock, and rotates with angle snap', () => {
    const { adapter, store } = makeAdapter([
      { id: 1, x: 0, y: 0, scaleX: 4, scaleY: 2, rotation: 0 },
    ]);
    const endSpy = vi.fn();
    const gizmo = new TransformGizmoController(adapter, {
      onTransformEnd: endSpy,
      snapAngleDeg: 15,
    });

    // Move drag from center
    expect(gizmo.hitTestHandle(0, 0, 0.02)).toBe('move');
    expect(gizmo.beginDrag(0, 0, 0.02)).toBe('move');
    gizmo.updateDrag(3, 1, { shiftKey: false });
    gizmo.endDrag();
    expect(store.get(1)!.x).toBeCloseTo(3, 4);
    expect(store.get(1)!.y).toBeCloseTo(1, 4);
    expect(endSpy).toHaveBeenCalledTimes(1);

    // NE scale handle at (3 + 2, 1 + 1) = (5, 2)
    expect(gizmo.hitTestHandle(5, 2, 0.02)).toBe('ne');
    gizmo.beginDrag(5, 2, 0.02);
    gizmo.updateDrag(7, 4, { shiftKey: true });
    gizmo.endDrag();
    expect(store.get(1)!.scaleX / store.get(1)!.scaleY).toBeCloseTo(2, 2);

    // Rotate handle above top edge
    const b = gizmo.getBounds()!;
    const rotY = b.maxY + 28 * 0.02;
    expect(gizmo.hitTestHandle(b.centerX, rotY, 0.02)).toBe('rotate');
    gizmo.beginDrag(b.centerX, rotY, 0.02);
    const angle = (44 * Math.PI) / 180;
    gizmo.updateDrag(b.centerX + Math.sin(angle) * 2, b.centerY + Math.cos(angle) * 2, { shiftKey: true });
    gizmo.endDrag();
    // Clockwise from +Y by ~45 deg -> rotation ~ -45 deg
    expect(Math.abs(store.get(1)!.rotation)).toBeCloseTo((45 * Math.PI) / 180, 2);
    gizmo.destroy();
  });

  it('supports custom pivot offset drag and resetPivot()', () => {
    const { adapter } = makeAdapter([
      { id: 1, x: 0, y: 0, scaleX: 4, scaleY: 4, rotation: 0 },
    ]);
    const gizmo = new TransformGizmoController(adapter);
    expect(gizmo.hitTestHandle(0, 0, 0.02)).toBe('move');
    gizmo.setPivotWorld(1, 1);
    expect(gizmo.hitTestHandle(1, 1, 0.02)).toBe('pivot');
    gizmo.resetPivot();
    expect(gizmo.getPivotOffset()).toEqual([0, 0]);
    gizmo.destroy();
  });
});
