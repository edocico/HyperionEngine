import { describe, it, expect } from 'vitest';
import {
  RENDER_META_HIDDEN_BIT,
  RENDER_META_TRANSPARENT_BIT,
} from '../protocol.generated';
import { EntityRenderState, packEntityExtBuffer } from './entity-render-state';

describe('EntityRenderState (C4.1)', () => {
  it('stays in fast indirect path when only default state or opaque alphaTest is set', () => {
    const state = new EntityRenderState();
    expect(state.hasSpecialState).toBe(false);

    state.setAlphaTest(1, 0.5);
    expect(state.hasSpecialState).toBe(false);

    state.setBlendMode(1, 'additive');
    expect(state.hasSpecialState).toBe(true);

    state.setBlendMode(1, 'normal');
    expect(state.hasSpecialState).toBe(false);

    state.setClipRect(2, { x: 10, y: 20, width: 100, height: 80 });
    expect(state.hasSpecialState).toBe(true);
    state.clearClipRect(2);
    expect(state.hasSpecialState).toBe(false);

    state.setStencil(3, { mode: 'write', ref: 1, writeColor: false });
    expect(state.hasSpecialState).toBe(true);
    state.clearStencil(3);
    expect(state.hasSpecialState).toBe(false);

    state.setAlphaMask(4, 0x4004_0001);
    expect(state.hasSpecialState).toBe(true);
    state.setAlphaMask(4, 0);
    expect(state.hasSpecialState).toBe(false);

    state.setMaterial(5, 3);
    expect(state.hasSpecialState).toBe(true);
    state.setMaterial(5, 0);
    expect(state.hasSpecialState).toBe(false);
  });

  it('resolves hierarchical clipRect intersections and clamps to canvas bounds', () => {
    const state = new EntityRenderState();
    state.setClipRect(10, { x: 50, y: 50, width: 200, height: 150 });
    state.setClipRect(20, { x: 100, y: 25, width: 300, height: 100 });
    state.setParent(20, 10);

    // Intersection of [50..250, 50..200] and [100..400, 25..125] -> [100..250, 50..125]
    expect(state.resolveHierarchicalClipRect(20, 800, 600)).toEqual({
      x: 100,
      y: 50,
      width: 150,
      height: 75,
    });

    // Disjoint child clip yields zero-area rect
    state.setClipRect(30, { x: 300, y: 300, width: 40, height: 40 });
    state.setParent(30, 20);
    expect(state.resolveHierarchicalClipRect(30, 800, 600)).toEqual({
      x: 0,
      y: 0,
      width: 0,
      height: 0,
    });

    // Cycle protection terminates cleanly
    state.setParent(10, 30);
    expect(() => state.resolveHierarchicalClipRect(30, 800, 600)).not.toThrow();
  });

  it('packs entityExt vec4f preserving unsigned 32-bit mask handle bits and material id', () => {
    const state = new EntityRenderState();
    state.setAlphaTest(10, 0.35);
    const highBitMask = (0x8004_0002 | 0) as number;
    state.setAlphaMask(10, highBitMask);
    state.setMaterial(10, 7);

    const entityIds = new Uint32Array([10, 11]);
    const f32 = new Float32Array(8);
    const u32 = new Uint32Array(f32.buffer);
    packEntityExtBuffer(state, entityIds, 2, f32, u32);

    expect(f32[0]).toBeCloseTo(0.35, 6);
    expect(u32[1]).toBe(0x8004_0002);
    expect(u32[2]).toBe(7);
    expect(u32[3]).toBe(0);

    expect(f32[4]).toBe(0);
    expect(u32[5]).toBe(0);
    expect(u32[6]).toBe(0);
    expect(u32[7]).toBe(0);
  });

  it('builds coalesced ordered draw runs without duplicating entities and skips hidden/Light2D/zero-clipped', () => {
    const state = new EntityRenderState();
    // 5 entities in slots 0..4 (ids 100..104)
    // 100: quad, normal, clipRect A
    // 101: quad, normal, clipRect A -> coalesced with 100!
    // 102: hidden -> skipped
    // 103: Light2D (prim 6) -> skipped
    // 104: quad, additive, transparent -> separate run
    state.setClipRect(100, { x: 10, y: 10, width: 100, height: 100 });
    state.setClipRect(101, { x: 10, y: 10, width: 100, height: 100 });
    state.setBlendMode(104, 'additive');

    const entityIds = new Uint32Array([100, 101, 102, 103, 104]);
    const renderMeta = new Uint32Array(10);
    // slot 0 (100): prim 0, opaque
    // slot 1 (101): prim 0, opaque
    // slot 2 (102): hidden
    renderMeta[2 * 2 + 1] = RENDER_META_HIDDEN_BIT;
    // slot 3 (103): prim 6 (Light2D)
    renderMeta[3 * 2 + 0] = 6;
    // slot 4 (104): prim 0, transparent + additive
    renderMeta[4 * 2 + 1] = RENDER_META_TRANSPARENT_BIT | (1 << 11);

    const outOrder = new Uint32Array(8);
    const runs = state.buildOrderedDrawRuns(entityIds, renderMeta, 5, 800, 600, outOrder);

    expect(runs).toHaveLength(2);
    expect(runs[0]).toMatchObject({
      primType: 0,
      isTransparent: false,
      blendMode: 0,
      firstInstance: 0,
      count: 2,
      clipRect: { x: 10, y: 10, width: 100, height: 100 },
    });
    expect(runs[1]).toMatchObject({
      primType: 0,
      isTransparent: true,
      blendMode: 1,
      firstInstance: 2,
      count: 1,
      clipRect: null,
    });
    expect(Array.from(outOrder.subarray(0, 3))).toEqual([0, 1, 4]);
  });

  it('evicts entity state on deleteEntity', () => {
    const state = new EntityRenderState();
    state.setBlendMode(77, 'multiply');
    state.setClipRect(77, { x: 0, y: 0, width: 10, height: 10 });
    expect(state.hasSpecialState).toBe(true);
    state.deleteEntity(77);
    expect(state.hasSpecialState).toBe(false);
    expect(state.getEntry(77)).toBeUndefined();
  });
});
