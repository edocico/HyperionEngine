import { describe, it, expect, vi } from 'vitest';
import {
  EMPTY_PHYSICS_FRAME,
  capturePhysicsFrame,
  physicsFrameTransferables,
  encodeQueryFilter,
  servePhysicsQuery,
  lookupCharacterState,
  type PhysicsWireWasm,
} from './physics-wire';

describe('physics-wire', () => {
  it('EMPTY_PHYSICS_FRAME has zero-length ArrayBuffers and no transferables', () => {
    expect(EMPTY_PHYSICS_FRAME.collisions.byteLength).toBe(0);
    expect(EMPTY_PHYSICS_FRAME.contactForces.byteLength).toBe(0);
    expect(EMPTY_PHYSICS_FRAME.characters.byteLength).toBe(0);
    expect(physicsFrameTransferables(EMPTY_PHYSICS_FRAME)).toEqual([]);
  });

  it('capturePhysicsFrame calls all counts and ptrs before reading memory.buffer once and slices exact sizes', () => {
    const mem = new WebAssembly.Memory({ initial: 1 });
    const dv = new DataView(mem.buffer);

    // 1 collision event (12 B at offset 64): entityA=10, entityB=20, stopped(1), sensor(1), removed(1)
    dv.setUint32(64, 10, true);
    dv.setUint32(68, 20, true);
    dv.setUint8(72, 1);
    dv.setUint8(73, 1);
    dv.setUint8(74, 1);

    // 1 contact force event (20 B at offset 128): entityA=3, entityB=4, mag=42.5, nx=0, ny=1
    dv.setUint32(128, 3, true);
    dv.setUint32(132, 4, true);
    dv.setFloat32(136, 42.5, true);
    dv.setFloat32(140, 0, true);
    dv.setFloat32(144, 1, true);

    // 2 character states (16 B at offset 256): [7, 1], [12, 3]
    dv.setUint32(256, 7, true);
    dv.setUint32(260, 1, true);
    dv.setUint32(264, 12, true);
    dv.setUint32(268, 3, true);

    const callOrder: string[] = [];
    const glue: PhysicsWireWasm = {
      engine_collision_events_count: () => { callOrder.push('colCount'); return 1; },
      engine_collision_events_ptr: () => { callOrder.push('colPtr'); return 64; },
      engine_contact_force_events_count: () => { callOrder.push('forceCount'); return 1; },
      engine_contact_force_events_ptr: () => { callOrder.push('forcePtr'); return 128; },
      engine_character_states_count: () => { callOrder.push('charCount'); return 2; },
      engine_character_states_ptr: () => {
        callOrder.push('charPtr');
        // Grow WASM memory right before memory.buffer is read: detaches previous ArrayBuffer.
        mem.grow(1);
        return 256;
      },
      get memory() { callOrder.push('memory'); return mem; },
      engine_physics_raycast: () => -1,
      engine_physics_raycast_result_ptr: () => 0,
      engine_physics_overlap_aabb: () => 0,
      engine_physics_overlap_circle: () => 0,
      engine_physics_overlap_results_ptr: () => 0,
      engine_detailed_contacts_count: () => { callOrder.push('detCount'); return 0; },
      engine_detailed_contacts_ptr: () => { callOrder.push('detPtr'); return 0; },
      engine_broken_joints_count: () => { callOrder.push('brkCount'); return 0; },
      engine_broken_joints_ptr: () => { callOrder.push('brkPtr'); return 0; },
      engine_character_details_count: () => { callOrder.push('cdetCount'); return 0; },
      engine_character_details_ptr: () => { callOrder.push('cdetPtr'); return 0; },
      engine_physics_body_state: () => 0,
      engine_physics_query_buf_ptr: () => 0,
      engine_physics_raycast_all: () => 0,
      engine_physics_cast_shape: () => -1,
      engine_physics_project_point: () => -1,
      engine_physics_query_point: () => 0,
      engine_physics_distance: () => -1,
      engine_physics_overlap_shape: () => 0,
    };

    const frame = capturePhysicsFrame(glue);

    expect(callOrder).toEqual([
      'colCount',
      'colPtr',
      'forceCount',
      'forcePtr',
      'charCount',
      'charPtr',
      'detCount',
      'detPtr',
      'brkCount',
      'brkPtr',
      'cdetCount',
      'cdetPtr',
      'memory',
    ]);
    expect(frame.collisions.byteLength).toBe(12);
    expect(frame.contactForces.byteLength).toBe(20);
    expect(frame.characters.byteLength).toBe(16);

    // Mutate WASM memory after capture: frame copies must remain isolated.
    new Uint8Array(mem.buffer).fill(0xff, 64, 272);
    expect(new DataView(frame.collisions).getUint32(0, true)).toBe(10);
    expect(new DataView(frame.contactForces).getFloat32(8, true)).toBeCloseTo(42.5);
    expect(new Uint32Array(frame.characters)).toEqual(new Uint32Array([7, 1, 12, 3]));
    expect(physicsFrameTransferables(frame)).toEqual([
      frame.collisions,
      frame.contactForces,
      frame.characters,
    ]);
  });

  it('encodeQueryFilter sets bit 0 by default, clears it for includeSensors, and packs groups + exclude', () => {
    expect(encodeQueryFilter()).toEqual({ flags: 1, groups: 0, exclude: 0 });
    expect(encodeQueryFilter({})).toEqual({ flags: 1, groups: 0, exclude: 0 });
    expect(encodeQueryFilter({ includeSensors: true })).toEqual({ flags: 0, groups: 0, exclude: 0 });
    expect(encodeQueryFilter({ groups: { membership: 0x0005, filter: 0x8002 } })).toEqual({
      flags: 3,
      groups: ((0x8002 << 16) | 0x0005) >>> 0,
      exclude: 0,
    });
    expect(encodeQueryFilter({ exclude: 99 })).toEqual({ flags: 5, groups: 0, exclude: 99 });
    expect(
      encodeQueryFilter({
        includeSensors: true,
        groups: { membership: 1, filter: 2 },
        exclude: 7,
      }),
    ).toEqual({
      flags: 6,
      groups: 0x00020001,
      exclude: 7,
    });
  });

  it('servePhysicsQuery handles raycast, aabb, circle, memory growth, and thrown exports', () => {
    const mem = new WebAssembly.Memory({ initial: 1 });
    const dv = new DataView(mem.buffer);
    // Raycast result [toi, nx, ny] at offset 32
    dv.setFloat32(32, 3.5, true);
    dv.setFloat32(36, 0, true);
    dv.setFloat32(40, 1, true);
    // Overlap entity IDs [11, 22] at offset 64
    dv.setUint32(64, 11, true);
    dv.setUint32(68, 22, true);

    const raycastSpy = vi.fn(() => 7);
    const aabbSpy = vi.fn(() => 2);
    const circleSpy = vi.fn(() => 0);

    const glue: PhysicsWireWasm = {
      engine_collision_events_count: () => 0,
      engine_collision_events_ptr: () => 0,
      engine_contact_force_events_count: () => 0,
      engine_contact_force_events_ptr: () => 0,
      engine_character_states_count: () => 0,
      engine_character_states_ptr: () => 0,
      memory: mem,
      engine_physics_raycast: raycastSpy,
      engine_physics_raycast_result_ptr: () => 32,
      engine_physics_overlap_aabb: aabbSpy,
      engine_physics_overlap_circle: circleSpy,
      engine_physics_overlap_results_ptr: () => {
        mem.grow(1);
        return 64;
      },
      engine_detailed_contacts_count: () => 0,
      engine_detailed_contacts_ptr: () => 0,
      engine_broken_joints_count: () => 0,
      engine_broken_joints_ptr: () => 0,
      engine_character_details_count: () => 0,
      engine_character_details_ptr: () => 0,
      engine_physics_body_state: () => 0,
      engine_physics_query_buf_ptr: () => 0,
      engine_physics_raycast_all: () => 0,
      engine_physics_cast_shape: () => -1,
      engine_physics_project_point: () => -1,
      engine_physics_query_point: () => 0,
      engine_physics_distance: () => -1,
      engine_physics_overlap_shape: () => 0,
    };

    const rayRes = servePhysicsQuery(glue, {
      type: 'raycast',
      ox: 0, oy: 1, dx: 1, dy: 0, maxToi: 50,
      options: { exclude: 5 },
    });
    expect(raycastSpy).toHaveBeenCalledWith(0, 1, 1, 0, 50, 5, 0, 5);
    expect(rayRes).toEqual({
      ok: true,
      type: 'raycast',
      hit: { entityId: 7, toi: 3.5, normalX: 0, normalY: 1 },
    });

    const aabbRes = servePhysicsQuery(glue, {
      type: 'aabb',
      minX: -1, minY: -2, maxX: 3, maxY: 4,
      options: { includeSensors: true, groups: { membership: 2, filter: 4 } },
    });
    expect(aabbSpy).toHaveBeenCalledWith(-1, -2, 3, 4, 2, 0x00040002, 0);
    expect(aabbRes).toEqual({ ok: true, type: 'aabb', entities: [11, 22] });

    const circleRes = servePhysicsQuery(glue, {
      type: 'circle',
      cx: 0, cy: 0, radius: 5,
    });
    expect(circleSpy).toHaveBeenCalledWith(0, 0, 5, 1, 0, 0);
    expect(circleRes).toEqual({ ok: true, type: 'circle', entities: [] });

    const throwingGlue: PhysicsWireWasm = {
      ...glue,
      engine_physics_raycast: () => {
        throw new Error('wasm trap');
      },
    };
    expect(
      servePhysicsQuery(throwingGlue, {
        type: 'raycast',
        ox: 0, oy: 0, dx: 1, dy: 0, maxToi: 10,
      }),
    ).toEqual({ ok: false, error: 'wasm trap' });
  });

  it('lookupCharacterState binary-searches sorted [entityId, bits] pairs', () => {
    const empty = new Uint32Array(0);
    expect(lookupCharacterState(empty, 5)).toBe(0);

    const table = new Uint32Array([2, 1, 7, 2, 15, 3, 40, 0]);
    expect(lookupCharacterState(table, 2)).toBe(1);
    expect(lookupCharacterState(table, 7)).toBe(2);
    expect(lookupCharacterState(table, 15)).toBe(3);
    expect(lookupCharacterState(table, 40)).toBe(0);
    expect(lookupCharacterState(table, 1)).toBe(0);
    expect(lookupCharacterState(table, 10)).toBe(0);
    expect(lookupCharacterState(table, 99)).toBe(0);
  });

  it('encodeQueryFilter ignores non-integer / NaN / out-of-range exclude IDs instead of aliasing entity 0 (L3-6b)', () => {
    expect(encodeQueryFilter({ exclude: NaN }).flags & 4).toBe(0);
    expect(encodeQueryFilter({ exclude: -1 }).flags & 4).toBe(0);
    expect(encodeQueryFilter({ exclude: 1.5 }).flags & 4).toBe(0);
    expect(encodeQueryFilter({ exclude: 0x1_0000_0000 }).flags & 4).toBe(0);
    const validZero = encodeQueryFilter({ exclude: 0 });
    expect(validZero.flags & 4).toBe(4);
    expect(validZero.exclude).toBe(0);
  });
});
