import { describe, expect, it, vi } from 'vitest';
import { SpatialGrid } from './spatial-grid';
import { hitTestEntityAnalytic } from './hit-tester';
import { SelectionManager } from './selection';
import { PickingSystem } from './picking-system';
import { Camera } from './camera';
import { InputManager } from './input-manager';
import { ImmediateState } from './immediate-state';
import { EntityRenderState } from './render/entity-render-state';
import { TextManager } from './text/text-manager';
import { RenderPrimitiveType } from './protocol.generated';
import type { GPURenderState } from './worker-bridge';

function makeMat4(tx: number, ty: number, tz: number, sx = 1, sy = 1, rot = 0): number[] {
  const c = Math.cos(rot);
  const s = Math.sin(rot);
  return [
    c * sx, s * sx, 0, 0,
    -s * sy, c * sy, 0, 0,
    0, 0, 1, 0,
    tx, ty, tz, 1,
  ];
}

function makeState(items: Array<{
  id: number;
  tx: number;
  ty: number;
  tz?: number;
  sx?: number;
  sy?: number;
  rot?: number;
  radius?: number;
  primType?: number;
  params?: number[];
}>): GPURenderState {
  const n = items.length;
  const transforms = new Float32Array(n * 16);
  const bounds = new Float32Array(n * 4);
  const renderMeta = new Uint32Array(n * 2);
  const texIndices = new Uint32Array(n);
  const primParams = new Float32Array(n * 8);
  const entityIds = new Uint32Array(n);

  for (let i = 0; i < n; i++) {
    const it = items[i];
    transforms.set(makeMat4(it.tx, it.ty, it.tz ?? 0, it.sx ?? 1, it.sy ?? 1, it.rot ?? 0), i * 16);
    const r = it.radius ?? Math.hypot((it.sx ?? 1) * 0.5, (it.sy ?? 1) * 0.5);
    bounds.set([it.tx, it.ty, it.tz ?? 0, r], i * 4);
    renderMeta[i * 2 + 1] = it.primType ?? RenderPrimitiveType.Quad;
    entityIds[i] = it.id;
    if (it.params) {
      primParams.set(it.params.slice(0, 8), i * 8);
    }
  }
  return {
    entityCount: n,
    transforms,
    bounds,
    renderMeta,
    texIndices,
    primParams,
    entityIds,
    listenerX: 0,
    listenerY: 0,
    listenerZ: 0,
    tickCount: 1,
    dirtyCount: 0,
    dirtyRatio: 0,
    stagingData: null,
    dirtyIndices: null,
    ambientR: 0,
    ambientG: 0,
    ambientB: 0,
    ambientIntensity: 1,
    lightingBackend: 0,
    transparentCount: 0,
    entityIdsGeneration: 1,
  };
}

describe('C7.3 SpatialGrid queryRect / queryCircle', () => {
  it('returns deduplicated matches and falls back cleanly on huge marquee boxes', () => {
    const grid = new SpatialGrid(64);
    const bounds = new Float32Array([
      0, 0, 0, 0.5,
      5, 0, 0, 0.5,
      50, 50, 0, 0.5,
    ]);
    grid.rebuild(bounds, 3);

    const r1 = grid.queryRect(-1, -1, 6, 1);
    const r1Arr = Array.from(r1.indices.subarray(0, r1.count));
    expect(r1Arr).toContain(0);
    expect(r1Arr).toContain(1);

    const c1 = grid.queryCircle(0, 0, 1.5);
    expect(Array.from(c1.indices.subarray(0, c1.count))).toContain(0);

    // Giant marquee exceeding maxCells triggers linear fallback safely
    const huge = grid.queryRect(-100000, -100000, 100000, 100000);
    expect(Array.from(huge.indices.subarray(0, huge.count)).sort((a, b) => a - b)).toEqual([0, 1, 2]);
  });
});

describe('C7.3 Analytic narrowphase hit testing', () => {
  it('distinguishes rotated OBB corners, RoundedRect corners, CircleArc sectors, Lines, and Beziers', () => {
    // 1. Rotated 4x1 quad at 45 deg: (0.9, 0.9) is inside; (-0.9, 0.9) is outside
    const stObb = makeState([{ id: 1, tx: 0, ty: 0, sx: 4, sy: 1, rot: Math.PI / 4 }]);
    expect(hitTestEntityAnalytic(0.9, 0.9, 0, stObb.transforms, stObb.bounds, stObb.renderMeta, stObb.primParams)).toBe(true);
    expect(hitTestEntityAnalytic(-0.9, 0.9, 0, stObb.transforms, stObb.bounds, stObb.renderMeta, stObb.primParams)).toBe(false);

    // 2. RoundedRect (type 7) with large corner radius 0.45: corner (0.48, 0.48) misses, center hits
    const stRr = makeState([{
      id: 2, tx: 0, ty: 0, sx: 2, sy: 2, primType: 7,
      params: [1, 1, 0.45, 0.45, 0.45, 0.45, 0, 0],
    }]);
    expect(hitTestEntityAnalytic(0, 0, 0, stRr.transforms, stRr.bounds, stRr.renderMeta, stRr.primParams)).toBe(true);
    expect(hitTestEntityAnalytic(0.96, 0.96, 0, stRr.transforms, stRr.bounds, stRr.renderMeta, stRr.primParams)).toBe(false);

    // 3. CircleArc ring sector (type 8): top-right quadrant [0, PI/2], innerR=0.25, outerR=0.5
    const stCa = makeState([{
      id: 3, tx: 0, ty: 0, sx: 2, sy: 2, primType: 8,
      params: [0.5, 0.25, 0, Math.PI / 2, 0, 1, 0, 0],
    }]);
    expect(hitTestEntityAnalytic(0.55, 0.55, 0, stCa.transforms, stCa.bounds, stCa.renderMeta, stCa.primParams)).toBe(true);
    expect(hitTestEntityAnalytic(0.05, 0.05, 0, stCa.transforms, stCa.bounds, stCa.renderMeta, stCa.primParams)).toBe(false); // inner hole
    expect(hitTestEntityAnalytic(-0.55, 0.55, 0, stCa.transforms, stCa.bounds, stCa.renderMeta, stCa.primParams)).toBe(false); // wrong quadrant

    // 4. Line (type 1): horizontal segment (-0.5, 0) -> (0.5, 0), width 0.1
    const stLine = makeState([{
      id: 4, tx: 0, ty: 0, sx: 4, sy: 4, primType: RenderPrimitiveType.Line,
      params: [-0.5, 0, 0.5, 0, 0.1, 0, 0, 0],
    }]);
    expect(hitTestEntityAnalytic(0, 0.05, 0, stLine.transforms, stLine.bounds, stLine.renderMeta, stLine.primParams)).toBe(true);
    expect(hitTestEntityAnalytic(0, 1.0, 0, stLine.transforms, stLine.bounds, stLine.renderMeta, stLine.primParams)).toBe(false);

    // 5. BezierPath (type 3): UV arch (0,0) -> (0.5,1) -> (1,0), width 0.1
    const stBez = makeState([{
      id: 5, tx: 0, ty: 0, sx: 2, sy: 2, primType: RenderPrimitiveType.BezierPath,
      params: [0, 0, 0.5, 1, 1, 0, 0.1, 0],
    }]);
    // Midpoint at t=0.5 is UV (0.5, 0.5) => local (0, 0)
    expect(hitTestEntityAnalytic(0, 0, 0, stBez.transforms, stBez.bounds, stBez.renderMeta, stBez.primParams)).toBe(true);
    expect(hitTestEntityAnalytic(0, -0.8, 0, stBez.transforms, stBez.bounds, stBez.renderMeta, stBez.primParams)).toBe(false);
  });
});

describe('C7.3 PickingSystem & InteractionDispatcher', () => {
  it('supports depth ordering, hitTestAll, marquee queryRect/queryCircle, layer masks, and bubbling + stopPropagation', () => {
    const cam = new Camera();
    cam.setOrthographic(20, 20, -100, 100);
    cam.setPosition(0, 0, 0);
    const input = new InputManager();
    const state = makeState([
      { id: 10, tx: 0, ty: 0, tz: 0.1, sx: 4, sy: 4 }, // parent back
      { id: 20, tx: 0, ty: 0, tz: 0.9, sx: 2, sy: 2 }, // child front
      { id: 30, tx: 6, ty: 0, tz: 0.0, sx: 2, sy: 2 }, // separate right
    ]);
    const parents = new Map<number, number>([[20, 10]]);
    const picking = new PickingSystem({
      camera: cam,
      input,
      immediateState: new ImmediateState(),
      entityRenderState: new EntityRenderState(),
      textManager: new TextManager(),
      getLatestState: () => state,
      getCssSize: () => [200, 200],
      getParentId: (id) => parents.get(id),
    });

    // Center (100, 100) maps to world (0, 0)
    expect(picking.hitTest(100, 100)).toBe(20);
    expect(picking.hitTestAll(100, 100).map((h) => h.entityId)).toEqual([20, 10]);

    // Pickable & layerMask filters
    picking.setPickable(20, false);
    expect(picking.hitTest(100, 100)).toBe(10);
    picking.setPickable(20, true);
    picking.setHitLayer(20, 1 << 4);
    expect(picking.hitTest(100, 100, { layerMask: 1 })).toBe(10);
    expect(picking.hitTest(100, 100, { layerMask: 1 << 4 })).toBe(20);

    // Marquee queryRect & queryCircle (intersects vs contains)
    expect(picking.queryRect(-1, -1, 1, 1, { mode: 'contains' })).toEqual([]);
    expect(picking.queryRect(-2, -2, 2, 2, { mode: 'contains' })).toEqual([20]);
    expect(picking.queryScreenRect(90, 90, 110, 110).sort((a, b) => a - b)).toEqual([10, 20]);
    expect(picking.queryCircle(6, 0, 1.6)).toEqual([30]);

    // Bubbling, stopPropagation, hover enter/leave & cursor
    picking.setCursor(20, 'pointer');
    const log: string[] = [];
    picking.on(10, 'click', (e) => log.push(`parent:${e.target}:${e.currentTarget}`));
    picking.on(20, 'pointerenter', () => log.push('enter:20'));
    picking.on(20, 'pointerleave', () => log.push('leave:20'));
    let stop = false;
    picking.on(20, 'click', (e) => {
      log.push(`child:${e.target}:${e.currentTarget}`);
      if (stop) e.stopPropagation();
    });

    input.handlePointerMove(100, 100);
    expect(input.getCursor()).toBe('pointer');
    input.handlePointerDown(0, 100, 100);
    input.handlePointerUp(0, 100, 100);
    expect(log).toEqual(['enter:20', 'child:20:20', 'parent:20:10']);

    stop = true;
    log.length = 0;
    input.handlePointerDown(0, 100, 100);
    input.handlePointerUp(0, 100, 100);
    expect(log).toEqual(['child:20:20']);

    input.handlePointerMove(0, 0);
    expect(input.getCursor()).toBe('default');
    expect(log.at(-1)).toBe('leave:20');

    picking.destroy();
  });
});

describe('C7.3 SelectionManager 2.0', () => {
  it('supports batched onChange, selectAll, setSelection, and world-space getBounds', () => {
    const sel = new SelectionManager(64);
    const onChange = vi.fn();
    sel.onChange(onChange);

    sel.selectAll([1, 2]);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0]).toEqual({ added: [1, 2], removed: [], selected: [1, 2] });

    sel.setSelection([2, 3]);
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange.mock.calls[1][0]).toEqual({ added: [3], removed: [1], selected: [2, 3] });

    const st = makeState([
      { id: 1, tx: -100, ty: 0, radius: 1 },
      { id: 2, tx: 0, ty: 0, radius: 1 },
      { id: 3, tx: 10, ty: 4, radius: 2 },
    ]);
    const b = sel.getBounds(st.transforms, st.bounds, st.entityIds, st.entityCount);
    expect(b).toEqual({
      minX: -1,
      minY: -1,
      maxX: 12,
      maxY: 6,
      width: 13,
      height: 7,
      centerX: 5.5,
      centerY: 2.5,
      count: 2,
    });

    sel.clear();
    expect(sel.getBounds(st.transforms, st.bounds, st.entityIds, st.entityCount)).toBeNull();
  });

  it('uses SpatialGrid broadphase accurately for >64 entities and skips Light2D/Hidden', () => {
    const cam = new Camera();
    cam.setOrthographic(200, 200, -100, 100);
    cam.setPosition(0, 0, 0);
    const items: Array<{ id: number; tx: number; ty: number; radius?: number; primType?: number }> = [];
    for (let i = 0; i < 98; i++) {
      const col = i % 10;
      const row = Math.floor(i / 10);
      items.push({ id: i + 1, tx: col * 10 - 45, ty: row * 10 - 45, radius: 0.75 });
    }
    // Add Light2D (type 6) with huge range and a hidden quad at origin
    items.push({ id: 999, tx: 0, ty: 0, radius: 1e6, primType: RenderPrimitiveType.Light2D });
    items.push({ id: 1000, tx: -45, ty: -45, radius: 1, primType: (1 << 7) });
    const state = makeState(items);

    const picking = new PickingSystem({
      camera: cam,
      input: new InputManager(),
      immediateState: new ImmediateState(),
      entityRenderState: new EntityRenderState(),
      textManager: new TextManager(),
      getLatestState: () => state,
      getCssSize: () => [200, 200],
      getParentId: () => undefined,
    });

    // Entity 1 is at (-45, -45); hidden 1000 and Light2D 999 must not be hit
    expect(picking.hitTestWorld(-45, -45)).toBe(1);
    const rectIds = picking.queryRect(-46, -46, -34, -44).sort((a, b) => a - b);
    expect(rectIds).toEqual([1, 2]);
    const circleIds = picking.queryCircle(-45, -45, 1.5);
    expect(circleIds).toEqual([1]);
    picking.destroy();
  });

  it('dispatchPointer bubbles click and respects stopPropagation without firing InputManager listeners', () => {
    const cam = new Camera();
    cam.setOrthographic(20, 20, -100, 100);
    cam.setPosition(0, 0, 0);
    const input = new InputManager();
    const externalClick = vi.fn();
    input.onClick(externalClick);

    const state = makeState([
      { id: 10, tx: 0, ty: 0, tz: 0.1, sx: 4, sy: 4 },
      { id: 20, tx: 0, ty: 0, tz: 0.9, sx: 2, sy: 2 },
    ]);
    const parents = new Map<number, number>([[20, 10]]);
    const picking = new PickingSystem({
      camera: cam,
      input,
      immediateState: new ImmediateState(),
      entityRenderState: new EntityRenderState(),
      textManager: new TextManager(),
      getLatestState: () => state,
      getCssSize: () => [200, 200],
      getParentId: (id) => parents.get(id),
    });

    const log: string[] = [];
    let stop = false;
    picking.on(10, 'click', () => log.push('parent'));
    picking.on(20, 'pointerenter', () => log.push('enter'));
    picking.on(20, 'pointerleave', () => log.push('leave'));
    picking.on(20, 'click', (e) => {
      log.push('child');
      if (stop) e.stopPropagation();
    });

    picking.dispatchPointer('move', 100, 100);
    picking.dispatchPointer('down', 100, 100);
    picking.dispatchPointer('up', 100, 100);
    expect(log).toEqual(['enter', 'child', 'parent']);
    expect(externalClick).not.toHaveBeenCalled();

    stop = true;
    log.length = 0;
    picking.dispatchPointer('down', 100, 100);
    picking.dispatchPointer('up', 100, 100);
    expect(log).toEqual(['child']);

    picking.dispatchPointer('move', 0, 0);
    expect(log.at(-1)).toBe('leave');
    picking.destroy();
  });
});
