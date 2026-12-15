import { describe, it, expect } from 'vitest';
import {
  computeSharedRenderStateByteLength,
  SharedRenderStateReader,
  SharedRenderStateWriter,
} from './shared-render-state';
import { STAGING_STRIDE, type WasmEngine } from './protocol.generated';

interface MockWasmState {
  memory: WebAssembly.Memory;
  entityCount: number;
  dirtyCount: number;
  dirtyRatio: number;
  idsGen: number;
  lightingGen: number;
  transparentCount: number;
  lightingBackend: number;
  ambient: [number, number, number, number];
  listener: [number, number, number];
  tPtr: number;
  bPtr: number;
  rmPtr: number;
  tiPtr: number;
  ppPtr: number;
  idsPtr: number;
  stagePtr: number;
  idxPtr: number;
  lsPtr: number;
  osPtr: number;
  rsPtr: number;
  lsLen: number;
  osLen: number;
  rsLen: number;
  wasm: WasmEngine;
}

function createMockWasm(maxSlots = 1024): MockWasmState {
  const memory = new WebAssembly.Memory({ initial: 16 });
  let cur = 4096;
  const alloc = (bytes: number) => {
    const p = cur;
    cur += Math.ceil(bytes / 64) * 64;
    return p;
  };
  const tPtr = alloc(maxSlots * 64);
  const bPtr = alloc(maxSlots * 16);
  const rmPtr = alloc(maxSlots * 8);
  const tiPtr = alloc(maxSlots * 4);
  const ppPtr = alloc(maxSlots * 32);
  const idsPtr = alloc(maxSlots * 4);
  const stagePtr = alloc(maxSlots * STAGING_STRIDE * 4);
  const idxPtr = alloc(maxSlots * 4);
  const lsPtr = alloc(maxSlots * 4);
  const osPtr = alloc(maxSlots * 4);
  const rsPtr = alloc(maxSlots * 4);

  const state: MockWasmState = {
    memory,
    entityCount: 0,
    dirtyCount: 0,
    dirtyRatio: 0,
    idsGen: 1,
    lightingGen: 1,
    transparentCount: 0,
    lightingBackend: 0,
    ambient: [0.1, 0.2, 0.3, 0.8],
    listener: [1, 2, 3],
    tPtr,
    bPtr,
    rmPtr,
    tiPtr,
    ppPtr,
    idsPtr,
    stagePtr,
    idxPtr,
    lsPtr,
    osPtr,
    rsPtr,
    lsLen: 0,
    osLen: 0,
    rsLen: 0,
    wasm: null as unknown as WasmEngine,
  };

  state.wasm = {
    memory,
    engine_init: () => {},
    engine_push_commands: () => {},
    engine_update: () => {},
    engine_tick_count: () => 0n,
    engine_gpu_entity_count: () => state.entityCount,
    engine_gpu_transforms_ptr: () => tPtr,
    engine_gpu_transforms_f32_len: () => state.entityCount * 16,
    engine_gpu_bounds_ptr: () => bPtr,
    engine_gpu_bounds_f32_len: () => state.entityCount * 4,
    engine_gpu_render_meta_ptr: () => rmPtr,
    engine_gpu_render_meta_len: () => state.entityCount * 2,
    engine_gpu_tex_indices_ptr: () => tiPtr,
    engine_gpu_tex_indices_len: () => state.entityCount,
    engine_gpu_prim_params_ptr: () => ppPtr,
    engine_gpu_prim_params_f32_len: () => state.entityCount * 8,
    engine_gpu_entity_ids_ptr: () => idsPtr,
    engine_gpu_entity_ids_len: () => state.entityCount,
    engine_gpu_transparent_count: () => state.transparentCount,
    engine_gpu_entity_ids_generation: () => state.idsGen,
    engine_gpu_light_slots_ptr: () => lsPtr,
    engine_gpu_light_slots_len: () => state.lsLen,
    engine_gpu_occluder_slots_ptr: () => osPtr,
    engine_gpu_occluder_slots_len: () => state.osLen,
    engine_gpu_receiver_slots_ptr: () => rsPtr,
    engine_gpu_receiver_slots_len: () => state.rsLen,
    engine_lighting_index_generation: () => state.lightingGen,
    engine_dirty_count: () => state.dirtyCount,
    engine_dirty_ratio: () => state.dirtyRatio,
    engine_staging_ptr: () => stagePtr,
    engine_staging_u32_len: () => state.dirtyCount * STAGING_STRIDE,
    engine_staging_indices_ptr: () => idxPtr,
    engine_staging_indices_len: () => state.dirtyCount,
    engine_listener_x: () => state.listener[0],
    engine_listener_y: () => state.listener[1],
    engine_listener_z: () => state.listener[2],
    engine_ambient_r: () => state.ambient[0],
    engine_ambient_g: () => state.ambient[1],
    engine_ambient_b: () => state.ambient[2],
    engine_ambient_intensity: () => state.ambient[3],
    engine_lighting_backend: () => state.lightingBackend,
  } as unknown as WasmEngine;

  return state;
}

function setSlot(m: MockWasmState, slot: number, id: number, x: number, y: number, r = 1): void {
  const t = new Float32Array(m.memory.buffer, m.tPtr, (slot + 1) * 16);
  t[slot * 16] = 1;
  t[slot * 16 + 5] = 1;
  t[slot * 16 + 10] = 1;
  t[slot * 16 + 12] = x;
  t[slot * 16 + 13] = y;
  t[slot * 16 + 15] = 1;

  const b = new Float32Array(m.memory.buffer, m.bPtr, (slot + 1) * 4);
  b[slot * 4] = x;
  b[slot * 4 + 1] = y;
  b[slot * 4 + 2] = 0;
  b[slot * 4 + 3] = r;

  const rm = new Uint32Array(m.memory.buffer, m.rmPtr, (slot + 1) * 2);
  rm[slot * 2] = 1;
  rm[slot * 2 + 1] = slot;

  const ti = new Uint32Array(m.memory.buffer, m.tiPtr, slot + 1);
  ti[slot] = slot + 10;

  const pp = new Float32Array(m.memory.buffer, m.ppPtr, (slot + 1) * 8);
  pp[slot * 8] = x * 0.1;

  const ids = new Uint32Array(m.memory.buffer, m.idsPtr, slot + 1);
  ids[slot] = id;
}

describe('SharedRenderState double-buffered SAB (P8b)', () => {
  it('allocates compact initial SAB (<100 KB for 256 cap) and returns null before first publish', () => {
    const sab = new SharedArrayBuffer(computeSharedRenderStateByteLength(256));
    expect(sab.byteLength).toBeLessThan(100 * 1024);

    const reader = new SharedRenderStateReader(sab, 256);
    expect(reader.read()).toBeNull();
  });

  it('publishes full baseline, keeps double banks consistent across scatter deltas, and handles unchanged frames', () => {
    const m = createMockWasm();
    m.entityCount = 3;
    setSlot(m, 0, 101, 1, 2);
    setSlot(m, 1, 102, 3, 4);
    setSlot(m, 2, 103, 5, 6);
    m.lsLen = 1;
    new Uint32Array(m.memory.buffer, m.lsPtr, 1)[0] = 0;
    m.lightingBackend = 1;
    m.transparentCount = 2;

    const sab = new SharedArrayBuffer(computeSharedRenderStateByteLength(16));
    const writer = new SharedRenderStateWriter(sab, 16, 1024);
    const reader = new SharedRenderStateReader(sab, 16);

    // Tick 1: full
    writer.writeFromWasm(m.wasm, 'full', 1);
    const s1 = reader.read()!;
    expect(s1.entityCount).toBe(3);
    expect(s1.tickCount).toBe(1);
    expect(s1.transforms[12]).toBe(1);
    expect(s1.transforms[16 + 12]).toBe(3);
    expect(s1.transforms[32 + 12]).toBe(5);
    expect(Array.from(s1.entityIds)).toEqual([101, 102, 103]);
    expect(Array.from(s1.lightSlots!)).toEqual([0]);
    expect(s1.lightingBackend).toBe(1);
    expect(s1.transparentCount).toBe(2);

    // Tick 2: scatter mutating slot 1 (x: 3 -> 33)
    setSlot(m, 1, 102, 33, 44);
    m.dirtyCount = 1;
    m.dirtyRatio = 1 / 3;
    new Uint32Array(m.memory.buffer, m.idxPtr, 1)[0] = 1;
    writer.writeFromWasm(m.wasm, 'scatter', 2);
    const s2 = reader.read()!;
    expect(s2.tickCount).toBe(2);
    expect(s2.transforms[16 + 12]).toBe(33);
    expect(s2.bounds[4]).toBe(33);

    // Tick 3: scatter mutating ONLY slot 2 (x: 5 -> 55).
    // Slot 1 in bank back MUST also reflect 33 (not stale 3 from Tick 1)!
    setSlot(m, 2, 103, 55, 66);
    m.dirtyCount = 1;
    new Uint32Array(m.memory.buffer, m.idxPtr, 1)[0] = 2;
    writer.writeFromWasm(m.wasm, 'scatter', 3);
    const s3 = reader.read()!;
    expect(s3.tickCount).toBe(3);
    expect(s3.transforms[16 + 12]).toBe(33);
    expect(s3.transforms[32 + 12]).toBe(55);

    // Tick 4: unchanged frame -> still sees both 33 and 55 on next flip
    m.dirtyCount = 0;
    writer.writeFromWasm(m.wasm, 'unchanged', 4);
    const s4 = reader.read()!;
    expect(s4.tickCount).toBe(4);
    expect(s4.transforms[16 + 12]).toBe(33);
    expect(s4.transforms[32 + 12]).toBe(55);

    // Tick 5: unchanged again -> both banks converged
    writer.writeFromWasm(m.wasm, 'unchanged', 5);
    const s5 = reader.read()!;
    expect(s5.tickCount).toBe(5);
    expect(s5.transforms[16 + 12]).toBe(33);
    expect(s5.transforms[32 + 12]).toBe(55);
  });

  it('grows SAB dynamically up to maxEntities when entityCount exceeds initial capacity', () => {
    const m = createMockWasm(128);
    m.entityCount = 2;
    setSlot(m, 0, 1, 10, 0);
    setSlot(m, 1, 2, 20, 0);

    const sab = new SharedArrayBuffer(computeSharedRenderStateByteLength(4));
    const writer = new SharedRenderStateWriter(sab, 4, 64);
    const reader = new SharedRenderStateReader(sab, 4);

    const r1 = writer.writeFromWasm(m.wasm, 'full', 1);
    expect(r1).toBeNull();
    expect(reader.read()!.entityCount).toBe(2);

    // Exceed capacity (4 -> 10 entities)
    m.entityCount = 10;
    for (let i = 0; i < 10; i++) setSlot(m, i, i + 1, i * 10, i * 2);
    const r2 = writer.writeFromWasm(m.wasm, 'scatter', 2);
    expect(r2).not.toBeNull();
    expect(r2!.capacity).toBeGreaterThanOrEqual(10);
    expect(r2!.capacity).toBeLessThanOrEqual(64);

    reader.attach(r2!.resizedSab, r2!.capacity);
    const s2 = reader.read()!;
    expect(s2.entityCount).toBe(10);
    expect(s2.transforms[9 * 16 + 12]).toBe(90);
    expect(s2.entityIds[9]).toBe(10);
  });

  it('handles empty world after non-empty frames and preserves NaN sentinels', () => {
    const m = createMockWasm();
    m.entityCount = 1;
    m.transparentCount = NaN;
    m.idsGen = NaN;
    m.lightingGen = NaN;
    setSlot(m, 0, 77, 8, 9);

    const sab = new SharedArrayBuffer(computeSharedRenderStateByteLength(8));
    const writer = new SharedRenderStateWriter(sab, 8, 64);
    const reader = new SharedRenderStateReader(sab, 8);

    writer.writeFromWasm(m.wasm, 'full', 1);
    const s1 = reader.read()!;
    expect(s1.transparentCount).toBeNaN();
    expect(s1.entityIdsGeneration).toBeNaN();
    expect(s1.lightingIndexGeneration).toBeNaN();

    // Transition to empty world
    m.entityCount = 0;
    m.transparentCount = 0;
    m.idsGen = 2;
    m.listener = [9, 8, 7];
    writer.writeFromWasm(m.wasm, 'full', 2);
    const s2 = reader.read(new Float32Array([1, 2, 3, 4, 5, 6, 7, 8]))!;
    expect(s2.entityCount).toBe(0);
    expect(s2.transforms).toHaveLength(0);
    expect(s2.entityIds).toHaveLength(0);
    expect(s2.listenerX).toBe(9);
    expect(s2.physicsDebugLines).toHaveLength(8);

    const s3 = reader.read(null)!;
    expect(s3.physicsDebugLines).toBeNull();
  });
});
