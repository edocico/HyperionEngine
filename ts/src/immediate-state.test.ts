import { describe, it, expect } from 'vitest';
import { ImmediateState } from './immediate-state';
import { hitTestRay } from './hit-tester';
import type { Ray } from './hit-tester';

describe('ImmediateState', () => {
  it('starts empty', () => {
    const state = new ImmediateState();
    expect(state.count).toBe(0);
    expect(state.has(1)).toBe(false);
    expect(state.get(1)).toBeUndefined();
  });

  it('stores and retrieves position override', () => {
    const state = new ImmediateState();
    state.set(42, 1.5, 2.5, 3.5);
    expect(state.count).toBe(1);
    expect(state.has(42)).toBe(true);
    expect(state.get(42)).toEqual([1.5, 2.5, 3.5]);
  });

  it('overwrites existing override', () => {
    const state = new ImmediateState();
    state.set(10, 1, 2, 3);
    state.set(10, 4, 5, 6);
    expect(state.count).toBe(1);
    expect(state.get(10)).toEqual([4, 5, 6]);
  });

  it('clears a single entity override', () => {
    const state = new ImmediateState();
    state.set(10, 1, 2, 3);
    state.set(20, 4, 5, 6);
    state.clear(10);
    expect(state.count).toBe(1);
    expect(state.has(10)).toBe(false);
    expect(state.has(20)).toBe(true);
  });

  it('clears all overrides', () => {
    const state = new ImmediateState();
    state.set(10, 1, 2, 3);
    state.set(20, 4, 5, 6);
    state.set(30, 7, 8, 9);
    state.clearAll();
    expect(state.count).toBe(0);
    expect(state.has(10)).toBe(false);
    expect(state.has(20)).toBe(false);
    expect(state.has(30)).toBe(false);
  });

  it('patchTransforms modifies transform buffer at correct offsets', () => {
    const state = new ImmediateState();
    // 2 entities, each with a 4x4 identity matrix (column-major)
    const transforms = new Float32Array(2 * 16);
    // Set identity matrices
    for (let e = 0; e < 2; e++) {
      const base = e * 16;
      transforms[base + 0] = 1; // m00
      transforms[base + 5] = 1; // m11
      transforms[base + 10] = 1; // m22
      transforms[base + 15] = 1; // m33
      // Column 3 (translation) starts at offset 12
      transforms[base + 12] = 0;
      transforms[base + 13] = 0;
      transforms[base + 14] = 0;
    }

    const entityIds = new Uint32Array([10, 20]);

    // Override entity 20 to position (7, 8, 9)
    state.set(20, 7, 8, 9);

    state.patchTransforms(transforms, entityIds, 2);

    // Entity 10 (index 0) should be unchanged
    expect(transforms[0 * 16 + 12]).toBe(0);
    expect(transforms[0 * 16 + 13]).toBe(0);
    expect(transforms[0 * 16 + 14]).toBe(0);

    // Entity 20 (index 1) should have overridden position
    expect(transforms[1 * 16 + 12]).toBe(7);
    expect(transforms[1 * 16 + 13]).toBe(8);
    expect(transforms[1 * 16 + 14]).toBe(9);

    // Rest of the identity matrix for entity 20 should be intact
    expect(transforms[1 * 16 + 0]).toBe(1); // m00
    expect(transforms[1 * 16 + 5]).toBe(1); // m11
    expect(transforms[1 * 16 + 10]).toBe(1); // m22
    expect(transforms[1 * 16 + 15]).toBe(1); // m33
  });

  it('patchBounds modifies bounds buffer at correct offsets', () => {
    const state = new ImmediateState();
    // 2 entities, bounds layout: [x, y, z, radius] per entity
    const bounds = new Float32Array([
      0, 0, -5, 1.0,   // entity 10: position (0,0,-5), radius 1
      5, 5, -3, 2.0,   // entity 20: position (5,5,-3), radius 2
    ]);
    const entityIds = new Uint32Array([10, 20]);

    // Override entity 20 to position (7, 8, 9)
    state.set(20, 7, 8, 9);

    state.patchBounds(bounds, entityIds, 2);

    // Entity 10 (index 0) should be unchanged
    expect(bounds[0]).toBe(0);
    expect(bounds[1]).toBe(0);
    expect(bounds[2]).toBe(-5);
    expect(bounds[3]).toBe(1.0); // radius preserved

    // Entity 20 (index 1) should have overridden xyz
    expect(bounds[4]).toBe(7);
    expect(bounds[5]).toBe(8);
    expect(bounds[6]).toBe(9);
    expect(bounds[7]).toBe(2.0); // radius preserved!
  });

  it('patchBounds skips entities not in override map', () => {
    const state = new ImmediateState();
    const bounds = new Float32Array([10, 20, 30, 1.5]);
    const entityIds = new Uint32Array([42]);

    // Override entity 999 which is NOT in the SoA
    state.set(999, 7, 8, 9);

    state.patchBounds(bounds, entityIds, 1);

    // Original values should be unchanged
    expect(bounds[0]).toBe(10);
    expect(bounds[1]).toBe(20);
    expect(bounds[2]).toBe(30);
    expect(bounds[3]).toBe(1.5);
  });

  it('patchTransforms skips entities not in SoA', () => {
    const state = new ImmediateState();
    // 2 entities
    const transforms = new Float32Array(2 * 16);
    // Set known values at translation columns
    transforms[0 * 16 + 12] = 100;
    transforms[0 * 16 + 13] = 200;
    transforms[0 * 16 + 14] = 300;
    transforms[1 * 16 + 12] = 400;
    transforms[1 * 16 + 13] = 500;
    transforms[1 * 16 + 14] = 600;

    const entityIds = new Uint32Array([10, 20]);

    // Override entity 999 which is NOT in the SoA
    state.set(999, 7, 8, 9);

    state.patchTransforms(transforms, entityIds, 2);

    // All original values should be unchanged — no corruption
    expect(transforms[0 * 16 + 12]).toBe(100);
    expect(transforms[0 * 16 + 13]).toBe(200);
    expect(transforms[0 * 16 + 14]).toBe(300);
    expect(transforms[1 * 16 + 12]).toBe(400);
    expect(transforms[1 * 16 + 13]).toBe(500);
    expect(transforms[1 * 16 + 14]).toBe(600);
  });
});

describe('integration: immediate mode + picking', () => {
  it('hitTest uses patched bounds — desync fixed', () => {
    const state = new ImmediateState();

    // Entity at WASM position (0, 0, -5) with radius 1
    const bounds = new Float32Array([0, 0, -5, 1]);
    const transforms = new Float32Array(16);
    transforms[0] = 1; transforms[5] = 1; transforms[10] = 1; transforms[15] = 1;
    transforms[12] = 0; transforms[13] = 0; transforms[14] = -5;
    const entityIds = new Uint32Array([42]);

    // Override entity 42 to position (10, 10, -5) via immediate mode
    state.set(42, 10, 10, -5);
    state.patchTransforms(transforms, entityIds, 1);
    state.patchBounds(bounds, entityIds, 1);

    // Transforms are patched (rendering will show entity at 10, 10)
    expect(transforms[12]).toBe(10);
    expect(transforms[13]).toBe(10);

    // Bounds are NOW also patched — hitTestRay reads from patched bounds
    expect(bounds[0]).toBe(10);
    expect(bounds[1]).toBe(10);

    // A ray at the OLD position should now MISS (bounds moved)
    const ray: Ray = { origin: [0, 0, 100], direction: [0, 0, -1] };
    const result = hitTestRay(ray, bounds, entityIds);
    expect(result).toBeNull(); // miss: bounds moved to (10, 10, -5)

    // A ray at the NEW position should HIT (bounds patched!)
    const rayAtNew: Ray = { origin: [10, 10, 100], direction: [0, 0, -1] };
    const result2 = hitTestRay(rayAtNew, bounds, entityIds);
    expect(result2).toBe(42); // hit! bounds are now at (10, 10, -5)
  });
});

describe('ImmediateState — a shadow without z (2D entities)', () => {
  it('patches x and y and keeps the z the engine computed, in the row and the bounds', () => {
    const imm = new ImmediateState();
    imm.set(3, 5, 6, null);
    const transforms = new Float32Array(16);
    transforms[14] = -4; // the row's z: -depth, relative depths composed
    const bounds = new Float32Array([0, 0, -4, 1]);
    imm.patchTransforms(transforms, new Uint32Array([3]), 1);
    imm.patchBounds(bounds, new Uint32Array([3]), 1);
    expect([transforms[12], transforms[13], transforms[14]]).toEqual([5, 6, -4]);
    expect(Array.from(bounds)).toEqual([5, 6, -4, 1]);
  });

  it('patchAndCapture patches transforms+bounds and restore brings back the exact shadow values', () => {
    const imm = new ImmediateState();
    const transforms = new Float32Array(2 * 16);
    transforms[12] = 1; transforms[13] = 2; transforms[14] = 3;
    transforms[16 + 12] = 4; transforms[16 + 13] = 5; transforms[16 + 14] = -6;
    const bounds = new Float32Array([1, 2, 3, 1.5, 4, 5, -6, 2.5]);
    const entityIds = new Uint32Array([10, 20]);

    imm.set(10, 100, 200, 300);
    imm.set(20, 400, 500, null);
    imm.set(999, 1, 1, 1); // absent from live slots -> ignored

    const changed = (imm as any).patchAndCapture(transforms, bounds, entityIds, 2);
    expect(changed).toBe(true);
    expect([transforms[12], transforms[13], transforms[14]]).toEqual([100, 200, 300]);
    expect([transforms[16 + 12], transforms[16 + 13], transforms[16 + 14]]).toEqual([400, 500, -6]);
    expect(Array.from(bounds)).toEqual([100, 200, 300, 1.5, 400, 500, -6, 2.5]);

    (imm as any).restore(transforms, bounds);
    expect([transforms[12], transforms[13], transforms[14]]).toEqual([1, 2, 3]);
    expect([transforms[16 + 12], transforms[16 + 13], transforms[16 + 14]]).toEqual([4, 5, -6]);
    expect(Array.from(bounds)).toEqual([1, 2, 3, 1.5, 4, 5, -6, 2.5]);
  });
});

describe('ImmediateState 2.0 (C1.5)', () => {
  it('propagates parent override delta to children, saves/restores full mat4, expires by tick, and emits deduplicated extraScatterSlots', () => {
    const imm = new ImmediateState() as any;
    const transforms = new Float32Array(2 * 16);
    // Parent slot 0 at (10, 0, 0), child slot 1 at (15, 2, 0) (relative offset (5, 2, 0))
    transforms[0] = 1; transforms[5] = 1; transforms[10] = 1; transforms[15] = 1;
    transforms[12] = 10; transforms[13] = 0; transforms[14] = 0;
    transforms[16 + 0] = 1; transforms[16 + 5] = 1; transforms[16 + 10] = 1; transforms[16 + 15] = 1;
    transforms[16 + 12] = 15; transforms[16 + 13] = 2; transforms[16 + 14] = 0;
    const bounds = new Float32Array([10, 0, 0, 1, 15, 2, 0, 1]);
    const entityIds = new Uint32Array([100, 101]);

    imm.setParent(101, 100);
    imm.setTransform(100, { x: 20, y: 0, z: 0, scaleX: 2, scaleY: 2, expiresAtTick: 5 });

    const patched = imm.patchAndCapture(transforms, bounds, entityIds, 2, 1);
    expect(patched).toBe(true);
    expect(transforms[12]).toBe(20);
    // Child rotated/scaled around parent pivot (10 -> 20, rel x=5 scaled 2x -> 10 => world x = 30, y = 4)
    expect(transforms[16 + 12]).toBeCloseTo(30, 5);
    expect(transforms[16 + 13]).toBeCloseTo(4, 5);

    const extraActive = imm.collectExtraScatterSlots() as Uint32Array;
    expect(Array.from(extraActive)).toEqual([0, 1]);

    imm.restore(transforms, bounds);
    expect(transforms[12]).toBe(10);
    expect(transforms[16 + 12]).toBe(15);

    // Tick 5 auto-expires override; first unpatched frame still includes previously touched slots [0, 1]
    const expiredCount = imm.pruneExpired(5);
    expect(expiredCount).toBe(1);
    expect(imm.patchAndCapture(transforms, bounds, entityIds, 2, 1)).toBe(false);
    const extraAfterClear = imm.collectExtraScatterSlots() as Uint32Array;
    expect(Array.from(extraAfterClear)).toEqual([0, 1]);
    // Steady frame after that emits 0 extra slots
    expect(imm.collectExtraScatterSlots().length).toBe(0);
  });
});
