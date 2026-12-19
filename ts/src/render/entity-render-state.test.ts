import { describe, it, expect } from 'vitest';
import {
  RENDER_META_HIDDEN_BIT,
  RENDER_META_TRANSPARENT_BIT,
} from '../protocol.generated';
import { ENTITY_EXT_FLOATS_PER_SLOT, EntityRenderState, packEntityExtBuffer } from './entity-render-state';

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

  it('packs stride-2 entityExt (2 vec4f = 32 B/entity) preserving unsigned 32-bit handle bits', () => {
    const state = new EntityRenderState();
    state.setAlphaTest(10, 0.35);
    const highBitMask = (0x8004_0002 | 0) as number;
    state.setAlphaMask(10, highBitMask);
    state.setExtraParams(10, 12.5, -3.25);
    state.setNormalMap(10, 0x8001_0003 | 0);
    state.setEmissiveMap(10, 0x4002_0004 | 0);
    state.setSpecular(10, 0x0000_80FF, 2.5);

    const entityIds = new Uint32Array([10, 11]);
    const f32 = new Float32Array(2 * ENTITY_EXT_FLOATS_PER_SLOT);
    const u32 = new Uint32Array(f32.buffer);
    packEntityExtBuffer(state, entityIds, 2, f32, u32);

    // Slot 0: ext0
    expect(f32[0]).toBeCloseTo(0.35, 6);
    expect(u32[1]).toBe(0x8004_0002);
    expect(f32[2]).toBeCloseTo(12.5, 6);
    expect(f32[3]).toBeCloseTo(-3.25, 6);
    // Slot 0: ext1
    expect(u32[4]).toBe(0x8001_0003);
    expect(u32[5]).toBe(0x4002_0004);
    expect(u32[6]).toBe(0x0000_80FF);
    expect(f32[7]).toBeCloseTo(2.5, 6);

    // Slot 1: zeroed
    for (let i = 8; i < 16; i++) expect(u32[i]).toBe(0);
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
    // slot 0 (100): m0 has non-zero alpha bits, m1 = Line (1) -> decoded from m1, not m0!
    renderMeta[0 * 2 + 0] = 0x1234 << 16;
    renderMeta[0 * 2 + 1] = 1;
    // slot 1 (101): m0 has non-zero alpha bits, m1 = Line (1) -> coalesced with 100
    renderMeta[1 * 2 + 0] = 0x5678 << 16;
    renderMeta[1 * 2 + 1] = 1;
    // slot 2 (102): hidden
    renderMeta[2 * 2 + 1] = RENDER_META_HIDDEN_BIT;
    // slot 3 (103): m0 has non-zero mesh bits, m1 = Light2D (6) -> skipped cleanly
    renderMeta[3 * 2 + 0] = 0x0009;
    renderMeta[3 * 2 + 1] = 6;
    // slot 4 (104): prim 0, transparent + additive
    renderMeta[4 * 2 + 1] = RENDER_META_TRANSPARENT_BIT | (1 << 11);

    const outOrder = new Uint32Array(8);
    const runs = state.buildOrderedDrawRuns(entityIds, renderMeta, 5, 800, 600, outOrder);

    expect(runs).toHaveLength(2);
    expect(runs[0]).toMatchObject({
      primType: 1,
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

  it('coalesces multiple entities sharing the same non-zero meshHandle into one instanced run', () => {
    const state = new EntityRenderState();
    state.setCustomPrimType(1, 11);
    state.setMeshHandle(1, 42);
    state.setCustomPrimType(2, 11);
    state.setMeshHandle(2, 42);
    state.setCustomPrimType(3, 11);
    state.setMeshHandle(3, 43);

    const entityIds = new Uint32Array([1, 2, 3]);
    const renderMeta = new Uint32Array([0, 11, 0, 11, 0, 11]);
    const outOrder = new Uint32Array(4);
    const runs = state.buildOrderedDrawRuns(entityIds, renderMeta, 3, 800, 600, outOrder);

    expect(runs).toHaveLength(2);
    expect(runs[0]).toMatchObject({ primType: 11, meshHandle: 42, firstInstance: 0, count: 2 });
    expect(runs[1]).toMatchObject({ primType: 11, meshHandle: 43, firstInstance: 2, count: 1 });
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
