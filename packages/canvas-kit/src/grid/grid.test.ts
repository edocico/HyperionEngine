import { describe, it, expect, vi } from 'vitest';
import {
  INFINITE_GRID_WGSL,
  InfiniteGrid,
  computeAdaptiveGridStep,
  createInfiniteGridPlugin,
  type GridEngineLike,
} from './infinite-grid';

function makeGridEngine(): {
  engine: GridEngineLike;
  registered: Map<number, { uniforms?: Float32Array | readonly number[]; wgslFragment?: string }>;
  entityState: { x: number; y: number; sx: number; sy: number; depth: number; visible: boolean; destroyed: boolean; materialId: number };
} {
  const registered = new Map<number, { uniforms?: Float32Array | readonly number[]; wgslFragment?: string }>();
  const entityState = { x: 0, y: 0, sx: 1, sy: 1, depth: 0, visible: true, destroyed: false, materialId: 0 };
  const handle = {
    id: 77,
    position(x: number, y: number) { entityState.x = x; entityState.y = y; return handle; },
    scale(sx: number, sy: number) { entityState.sx = sx; entityState.sy = sy; return handle; },
    depth(d: number) { entityState.depth = d; return handle; },
    transparent() { return handle; },
    receivesLight() { return handle; },
    pickable() { return handle; },
    visible(v: boolean) { entityState.visible = v; return handle; },
    material(id: number) { entityState.materialId = id; return handle; },
    destroy() { entityState.destroyed = true; },
  };
  const engine: GridEngineLike = {
    viewportSize: [1280, 720],
    cam: { x: 5, y: -3, width: 35.555, height: 20, zoomLevel: 1, rotation: 0 },
    registerMaterial(id, desc) {
      registered.set(id, { uniforms: desc.uniforms, wgslFragment: desc.wgslFragment });
    },
    updateMaterialUniforms(id, uniforms) {
      const prev = registered.get(id);
      if (prev) prev.uniforms = Array.from(uniforms);
    },
    unregisterMaterial(id) {
      registered.delete(id);
    },
    spawn() {
      return handle;
    },
  };
  return { engine, registered, entityState };
}

describe('InfiniteGrid', () => {
  it('computes adaptive minor/major steps cleanly across extreme zoom ranges', () => {
    const zoomedIn = computeAdaptiveGridStep(0.002, 1, 5, 16);
    expect(zoomedIn.minorStep).toBeLessThan(1);
    expect(zoomedIn.majorStep).toBeCloseTo(zoomedIn.minorStep * 5, 6);
    expect(zoomedIn.minorFade).toBeGreaterThanOrEqual(0);
    expect(zoomedIn.minorFade).toBeLessThanOrEqual(1);

    const normal = computeAdaptiveGridStep(0.05, 1, 5, 16);
    expect(normal.minorStep).toBeCloseTo(1, 6);
    expect(normal.majorStep).toBeCloseTo(5, 6);

    const zoomedOut = computeAdaptiveGridStep(40, 1, 5, 16);
    expect(zoomedOut.minorStep).toBeGreaterThanOrEqual(100);
    expect(zoomedOut.majorStep).toBeCloseTo(zoomedOut.minorStep * 5, 6);
  });

  it('registers WGSL material with premultiplied linear alpha and uniform-control-flow fwidth', () => {
    expect(INFINITE_GRID_WGSL).toContain('fn material_fs(in: VertexOutput) -> vec4f');
    expect(INFINITE_GRID_WGSL).toContain('fwidth(worldPos)');
    expect(INFINITE_GRID_WGSL).toContain('srgbToLinear');
    expect(INFINITE_GRID_WGSL).toContain('outAlpha');
  });

  it('spawns a non-pickable background quad, syncs uniforms/scale for rotation, and cleans up', () => {
    const { engine, registered, entityState } = makeGridEngine();
    const grid = new InfiniteGrid(engine, { materialId: 101, style: 'lines', baseSpacing: 1, subdivisions: 5 });

    expect(grid.entityId).toBe(77);
    expect(entityState.materialId).toBe(101);
    expect(entityState.depth).toBe(-500);
    expect(entityState.sx).toBeGreaterThan(Math.hypot(engine.cam.width, engine.cam.height));

    const mat = registered.get(101)!;
    expect(mat.uniforms?.[0]).toBeCloseTo(5, 4);
    expect(mat.uniforms?.[1]).toBeCloseTo(-3, 4);
    expect(mat.uniforms?.[2]).toBeCloseTo(entityState.sx, 3);

    grid.setStyle('dots');
    expect(Math.floor(registered.get(101)!.uniforms![7])).toBe(1);

    grid.setVisible(false);
    expect(entityState.visible).toBe(false);

    grid.destroy();
    expect(entityState.destroyed).toBe(true);
    expect(registered.has(101)).toBe(false);
  });

  it('exposes a portable HyperionPlugin that auto-syncs and cleans up', () => {
    const { engine, registered } = makeGridEngine();
    const hooks: Array<() => void> = [];
    const removeHook = vi.fn();
    const plugin = createInfiniteGridPlugin({ materialId: 105 });
    const cleanup = plugin.install({
      engine: engine as never,
      systems: {
        addPreTick: (fn: () => void) => hooks.push(fn),
        removePreTick: removeHook,
        addPostTick: vi.fn(),
        removePostTick: vi.fn(),
        addFrameEnd: vi.fn(),
        removeFrameEnd: vi.fn(),
      },
    } as never);

    expect(registered.has(105)).toBe(true);
    expect(hooks).toHaveLength(1);
    engine.cam.x = 42;
    hooks[0]();
    expect(registered.get(105)!.uniforms![0]).toBeCloseTo(42, 4);

    if (typeof cleanup === 'function') cleanup();
    expect(removeHook).toHaveBeenCalledTimes(1);
    expect(registered.has(105)).toBe(false);
  });
});
