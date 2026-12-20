import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import ts from 'typescript';
import {
  computeSharedRenderStateByteLength,
  SharedRenderStateReader,
  SharedRenderStateWriter,
  encodeOptionalU32,
  decodeOptionalU32,
  MISSING_U32_SENTINEL,
  NUM_BANKS,
  NO_READER_BANK,
  HDR_ACTIVE_BANK,
  HDR_SEQ,
  HDR_READER_BANK,
  HDR_FLAGS,
  HDR_FLAG_SUPERSEDED,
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

describe('SharedRenderState triple-buffered SAB (P8b / C0.3)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('allocates compact initial triple-buffered SAB (<128 KB for 256 cap) and returns null before first publish', () => {
    const sab = new SharedArrayBuffer(computeSharedRenderStateByteLength(256));
    expect(sab.byteLength).toBeLessThan(128 * 1024);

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

  it('preserves unsigned optional u32 values >= 0x80000000 (e.g. 0x80000001 and signed i32 WASM returns like -2147483647) and decodes MISSING_U32_SENTINEL as NaN', () => {
    expect(MISSING_U32_SENTINEL).toBe(0xffffffff);
    expect(encodeOptionalU32(0x80000001)).toBe(0x80000001);
    expect(encodeOptionalU32(-2147483647)).toBe(0x80000001);
    expect(encodeOptionalU32(-1)).toBe(MISSING_U32_SENTINEL);
    expect(decodeOptionalU32(encodeOptionalU32(0x80000001))).toBe(0x80000001);
    expect(decodeOptionalU32(encodeOptionalU32(-2147483647))).toBe(0x80000001);
    expect(decodeOptionalU32(-2147483647)).toBe(0x80000001);
    expect(decodeOptionalU32(encodeOptionalU32(0))).toBe(0);
    expect(decodeOptionalU32(encodeOptionalU32(0xfffffffe))).toBe(0xfffffffe);
    expect(encodeOptionalU32(NaN)).toBe(MISSING_U32_SENTINEL);
    expect(encodeOptionalU32(undefined)).toBe(MISSING_U32_SENTINEL);
    expect(decodeOptionalU32(MISSING_U32_SENTINEL)).toBeNaN();
    expect(decodeOptionalU32(-1)).toBeNaN();

    const m = createMockWasm();
    m.entityCount = 1;
    // Simulate real C-ABI WASM i32 returns for u32 values >= 0x80000000 (arrive negative in JS).
    m.idsGen = 0x80000001 | 0; // -2147483647
    m.lightingGen = 0x80000002 | 0; // -2147483646
    m.transparentCount = 0x80000003 | 0; // -2147483645
    setSlot(m, 0, 10, 1, 2);

    const sab = new SharedArrayBuffer(computeSharedRenderStateByteLength(8));
    const writer = new SharedRenderStateWriter(sab, 8, 64);
    const reader = new SharedRenderStateReader(sab, 8);

    writer.writeFromWasm(m.wasm, 'full', 1);
    const s1 = reader.read()!;
    expect(s1.entityIdsGeneration).toBe(0x80000001);
    expect(s1.lightingIndexGeneration).toBe(0x80000002);
    expect(s1.transparentCount).toBe(0x80000003);

    // Consecutive frame keeping same signed i32 generation also stays unsigned & avoids redundant copies
    setSlot(m, 0, 99, 1, 2);
    writer.writeFromWasm(m.wasm, 'unchanged', 2);
    const s2b = reader.read()!;
    expect(s2b.entityIdsGeneration).toBe(0x80000001);
    expect(s2b.lightingIndexGeneration).toBe(0x80000002);

    m.idsGen = NaN;
    m.lightingGen = NaN;
    m.transparentCount = NaN;
    writer.writeFromWasm(m.wasm, 'full', 3);
    const s2 = reader.read()!;
    expect(s2.entityIdsGeneration).toBeNaN();
    expect(s2.lightingIndexGeneration).toBeNaN();
    expect(s2.transparentCount).toBeNaN();
  });

  it('uses 3 banks + HDR_READER_BANK pinning so writer never overwrites the bank held by reader across S+1..S+4', () => {
    expect(NUM_BANKS).toBe(3);

    const m = createMockWasm();
    m.entityCount = 2;
    setSlot(m, 0, 101, 10, 20);
    setSlot(m, 1, 102, 30, 40);

    const sab = new SharedArrayBuffer(computeSharedRenderStateByteLength(8));
    const header = new Int32Array(sab, 0, 16);
    const writer = new SharedRenderStateWriter(sab, 8, 64);
    const reader = new SharedRenderStateReader(sab, 8);

    expect(Atomics.load(header, HDR_READER_BANK)).toBe(NO_READER_BANK);

    // Frame S = 1
    writer.writeFromWasm(m.wasm, 'full', 1);
    const heldS = reader.read()!;
    const pinnedBank = Atomics.load(header, HDR_READER_BANK);
    expect(pinnedBank).toBeGreaterThanOrEqual(0);
    expect(pinnedBank).toBeLessThan(3);
    expect(heldS.tickCount).toBe(1);
    expect(heldS.transforms[12]).toBe(10);
    expect(heldS.entityIds[0]).toBe(101);

    // Writer writes S+1..S+4 while reader still holds S
    for (let tick = 2; tick <= 5; tick++) {
      setSlot(m, 0, 101 + tick * 100, tick * 100, tick * 200);
      setSlot(m, 1, 102 + tick * 100, tick * 100 + 1, tick * 200 + 1);
      m.idsGen = tick;
      writer.writeFromWasm(m.wasm, 'full', tick);

      expect(Atomics.load(header, HDR_ACTIVE_BANK)).not.toBe(pinnedBank);
      // Views held from frame S MUST remain untouched!
      expect(heldS.tickCount).toBe(1);
      expect(heldS.transforms[12]).toBe(10);
      expect(heldS.transforms[16 + 12]).toBe(30);
      expect(heldS.entityIds[0]).toBe(101);
      expect(heldS.entityIds[1]).toBe(102);
    }

    // Reader advances to latest frame 5
    const s5 = reader.read()!;
    expect(s5.tickCount).toBe(5);
    expect(s5.transforms[12]).toBe(500);
    expect(s5.entityIds[0]).toBe(601);
    expect(Atomics.load(header, HDR_READER_BANK)).toBe(Atomics.load(header, HDR_ACTIVE_BANK));
  });

  it('keeps per-bank scatter baselines consistent across all 3 banks while 1 bank is pinned', () => {
    const m = createMockWasm();
    m.entityCount = 3;
    setSlot(m, 0, 101, 1, 2);
    setSlot(m, 1, 102, 3, 4);
    setSlot(m, 2, 103, 5, 6);

    const sab = new SharedArrayBuffer(computeSharedRenderStateByteLength(16));
    const writer = new SharedRenderStateWriter(sab, 16, 1024);
    const reader = new SharedRenderStateReader(sab, 16);

    // Tick 1 (full): reader pins initial active bank
    writer.writeFromWasm(m.wasm, 'full', 1);
    const held1 = reader.read()!;
    expect(held1.transforms[12]).toBe(1);
    expect(held1.transforms[16 + 12]).toBe(3);
    expect(held1.transforms[32 + 12]).toBe(5);

    // Ticks 2, 3, 4: scatter single slot per tick while reader keeps bank from tick 1 pinned
    setSlot(m, 1, 102, 33, 44);
    m.dirtyCount = 1;
    new Uint32Array(m.memory.buffer, m.idxPtr, 1)[0] = 1;
    writer.writeFromWasm(m.wasm, 'scatter', 2);

    setSlot(m, 2, 103, 55, 66);
    m.dirtyCount = 1;
    new Uint32Array(m.memory.buffer, m.idxPtr, 1)[0] = 2;
    writer.writeFromWasm(m.wasm, 'scatter', 3);

    setSlot(m, 0, 101, 11, 22);
    m.dirtyCount = 1;
    new Uint32Array(m.memory.buffer, m.idxPtr, 1)[0] = 0;
    writer.writeFromWasm(m.wasm, 'scatter', 4);

    // Held frame 1 must still be intact
    expect(held1.transforms[12]).toBe(1);
    expect(held1.transforms[16 + 12]).toBe(3);
    expect(held1.transforms[32 + 12]).toBe(5);

    // Reader catches up to frame 4 -> must have ALL 3 scattered slots (11, 33, 55)
    const s4 = reader.read()!;
    expect(s4.tickCount).toBe(4);
    expect(s4.transforms[12]).toBe(11);
    expect(s4.transforms[16 + 12]).toBe(33);
    expect(s4.transforms[32 + 12]).toBe(55);
    expect(s4.bounds[0]).toBe(11);
    expect(s4.bounds[4]).toBe(33);
    expect(s4.bounds[8]).toBe(55);

    // Now frame 4's bank is pinned; scatter 3 more times so previously pinned bank 1 is reused & must catch up all deltas!
    setSlot(m, 1, 102, 333, 444);
    m.dirtyCount = 1;
    new Uint32Array(m.memory.buffer, m.idxPtr, 1)[0] = 1;
    writer.writeFromWasm(m.wasm, 'scatter', 5);

    setSlot(m, 2, 103, 555, 666);
    m.dirtyCount = 1;
    new Uint32Array(m.memory.buffer, m.idxPtr, 1)[0] = 2;
    writer.writeFromWasm(m.wasm, 'scatter', 6);

    setSlot(m, 0, 101, 111, 222);
    m.dirtyCount = 1;
    new Uint32Array(m.memory.buffer, m.idxPtr, 1)[0] = 0;
    writer.writeFromWasm(m.wasm, 'scatter', 7);

    // Held frame 4 still intact
    expect(s4.transforms[12]).toBe(11);
    expect(s4.transforms[16 + 12]).toBe(33);
    expect(s4.transforms[32 + 12]).toBe(55);

    const s7 = reader.read()!;
    expect(s7.tickCount).toBe(7);
    expect(s7.transforms[12]).toBe(111);
    expect(s7.transforms[16 + 12]).toBe(333);
    expect(s7.transforms[32 + 12]).toBe(555);
  });

  it('publishes HDR_ACTIVE_BANK strictly before Atomics.add(HDR_SEQ, 1) and retries when seq1 !== seq2', () => {
    const m = createMockWasm();
    m.entityCount = 1;
    setSlot(m, 0, 101, 10, 20);

    const sab = new SharedArrayBuffer(computeSharedRenderStateByteLength(8));
    const header = new Int32Array(sab, 0, 16);
    const writer = new SharedRenderStateWriter(sab, 8, 64);
    const reader = new SharedRenderStateReader(sab, 8);

    writer.writeFromWasm(m.wasm, 'full', 1);
    expect(reader.read()!.tickCount).toBe(1);

    // Intercept Atomics.add on HDR_SEQ: immediately after HDR_SEQ increments,
    // reader.read() MUST already see the new HDR_ACTIVE_BANK and tickCount === 2.
    setSlot(m, 0, 202, 99, 88);
    const realAdd = Atomics.add as (ta: Int32Array, idx: number, val: number) => number;
    let observedTickOnSeqBump = -1;
    let observedXOnSeqBump = -1;
    vi.spyOn(Atomics, 'add').mockImplementation(((typedArray: Int32Array, index: number, value: number) => {
      const prev = realAdd.call(Atomics, typedArray, index, value);
      if (typedArray.buffer === sab && index === HDR_SEQ) {
        const snap = reader.read();
        observedTickOnSeqBump = snap?.tickCount ?? -1;
        observedXOnSeqBump = snap?.transforms[12] ?? -1;
      }
      return prev;
    }) as typeof Atomics.add);

    writer.writeFromWasm(m.wasm, 'full', 2);
    expect(observedTickOnSeqBump).toBe(2);
    expect(observedXOnSeqBump).toBe(99);
    vi.restoreAllMocks();

    // Simulate seq1 !== seq2 race once during read(), then stabilize: reader retries and succeeds.
    setSlot(m, 0, 303, 777, 888);
    writer.writeFromWasm(m.wasm, 'full', 3);
    const realLoad = Atomics.load as (ta: Int32Array, idx: number) => number;
    let seqLoadCount = 0;
    vi.spyOn(Atomics, 'load').mockImplementation(((typedArray: Int32Array, index: number) => {
      const val = realLoad.call(Atomics, typedArray, index);
      if (typedArray.buffer === sab && index === HDR_SEQ) {
        seqLoadCount++;
        // On attempt 0's seq2 load (the 2nd load of HDR_SEQ), return val + 1 to force retry.
        if (seqLoadCount === 2) return val + 1;
      }
      return val;
    }) as typeof Atomics.load);

    const retried = reader.read()!;
    expect(retried).not.toBeNull();
    expect(retried.tickCount).toBe(3);
    expect(retried.transforms[12]).toBe(777);
    expect(seqLoadCount).toBeGreaterThanOrEqual(4);
    vi.restoreAllMocks();

    // Infinite contention mock: bounded retry terminates and returns null without leaving a pinned bank.
    let changingSeq = 100;
    vi.spyOn(Atomics, 'load').mockImplementation(((typedArray: Int32Array, index: number) => {
      if (typedArray.buffer === sab && index === HDR_SEQ) {
        return changingSeq++;
      }
      return realLoad.call(Atomics, typedArray, index);
    }) as typeof Atomics.load);
    expect(reader.read()).toBeNull();
    vi.restoreAllMocks();
    expect(Atomics.load(header, HDR_READER_BANK)).toBe(NO_READER_BANK);
  });

  it('marks old SAB header with HDR_FLAG_SUPERSEDED in growFor so stale readers wait for the resized SAB', () => {
    const m = createMockWasm(128);
    m.entityCount = 2;
    setSlot(m, 0, 1, 10, 0);
    setSlot(m, 1, 2, 20, 0);

    const oldSab = new SharedArrayBuffer(computeSharedRenderStateByteLength(4));
    const oldHeader = new Int32Array(oldSab, 0, 16);
    const writer = new SharedRenderStateWriter(oldSab, 4, 64);
    const reader = new SharedRenderStateReader(oldSab, 4);

    writer.writeFromWasm(m.wasm, 'full', 1);
    expect(reader.superseded).toBe(false);
    expect(reader.read()!.entityCount).toBe(2);
    expect(Atomics.load(oldHeader, HDR_FLAGS) & HDR_FLAG_SUPERSEDED).toBe(0);

    // Exceed capacity (4 -> 10 entities): growFor marks oldSab SUPERSEDED
    m.entityCount = 10;
    for (let i = 0; i < 10; i++) setSlot(m, i, i + 1, i * 10, i * 2);
    const resized = writer.writeFromWasm(m.wasm, 'full', 2)!;
    expect(resized).not.toBeNull();

    // Stale reader on oldSab detects SUPERSEDED and returns null instead of stale cached state
    expect(Atomics.load(oldHeader, HDR_FLAGS) & HDR_FLAG_SUPERSEDED).toBe(HDR_FLAG_SUPERSEDED);
    expect(reader.superseded).toBe(true);
    expect(reader.read()).toBeNull();

    // New SAB starts clean without SUPERSEDED flag
    const newHeader = new Int32Array(resized.resizedSab, 0, 16);
    expect(Atomics.load(newHeader, HDR_FLAGS) & HDR_FLAG_SUPERSEDED).toBe(0);

    reader.attach(resized.resizedSab, resized.capacity);
    expect(reader.superseded).toBe(false);
    const s2 = reader.read()!;
    expect(s2.entityCount).toBe(10);
    expect(s2.tickCount).toBe(2);
    expect(s2.transforms[9 * 16 + 12]).toBe(90);
  });

  it('stays atomic and consistent under real multi-threaded 2:1/3:1 contention with worker_threads', async () => {
    const cap = 16;
    const entityCount = 4;
    const totalTicks = 2000;
    const burstSize = 100;
    const sab = new SharedArrayBuffer(computeSharedRenderStateByteLength(cap));
    // [0]=started, [1]=done, [2]=error/abort, [3]=readerObservedDistinctReads, [4]=cadenceYieldSlot
    const control = new Int32Array(new SharedArrayBuffer(20));
    const reader = new SharedRenderStateReader(sab, cap);
    const sourceUrl = new URL('./shared-render-state.ts', import.meta.url);
    const sourceText = readFileSync(sourceUrl, 'utf8');
    const transpiled = ts.transpileModule(sourceText, {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
      },
    }).outputText;
    const moduleUrl = `data:text/javascript;base64,${Buffer.from(transpiled, 'utf8').toString('base64')}`;

    const workerScript = `
      import { parentPort, workerData } from 'node:worker_threads';
      import { SharedRenderStateWriter } from ${JSON.stringify(moduleUrl)};

      const { sab, cap, entityCount, totalTicks, burstSize, controlBuf } = workerData;
      const control = new Int32Array(controlBuf);
      const memory = new WebAssembly.Memory({ initial: 2 });
      let cur = 4096;
      const alloc = (bytes) => { const p = cur; cur += Math.ceil(bytes / 64) * 64; return p; };
      const tPtr = alloc(cap * 64);
      const bPtr = alloc(cap * 16);
      const rmPtr = alloc(cap * 8);
      const tiPtr = alloc(cap * 4);
      const ppPtr = alloc(cap * 32);
      const idsPtr = alloc(cap * 4);
      const idxPtr = alloc(cap * 4);
      const lsPtr = alloc(cap * 4);
      const osPtr = alloc(cap * 4);
      const rsPtr = alloc(cap * 4);

      const tArr = new Float32Array(memory.buffer, tPtr, entityCount * 16);
      const bArr = new Float32Array(memory.buffer, bPtr, entityCount * 4);
      const rmArr = new Uint32Array(memory.buffer, rmPtr, entityCount * 2);
      const tiArr = new Uint32Array(memory.buffer, tiPtr, entityCount);
      const ppArr = new Float32Array(memory.buffer, ppPtr, entityCount * 8);
      const idsArr = new Uint32Array(memory.buffer, idsPtr, entityCount);
      const idxArr = new Uint32Array(memory.buffer, idxPtr, entityCount);

      let dirtyCount = 0;
      let curIdsGen = 0x80000001;
      let curLightGen = 0x80000001;
      let curTransCount = 0x80000001;

      const wasm = {
        memory,
        engine_gpu_entity_count: () => entityCount,
        engine_gpu_transforms_ptr: () => tPtr,
        engine_gpu_transforms_f32_len: () => entityCount * 16,
        engine_gpu_bounds_ptr: () => bPtr,
        engine_gpu_bounds_f32_len: () => entityCount * 4,
        engine_gpu_render_meta_ptr: () => rmPtr,
        engine_gpu_render_meta_len: () => entityCount * 2,
        engine_gpu_tex_indices_ptr: () => tiPtr,
        engine_gpu_tex_indices_len: () => entityCount,
        engine_gpu_prim_params_ptr: () => ppPtr,
        engine_gpu_prim_params_f32_len: () => entityCount * 8,
        engine_gpu_entity_ids_ptr: () => idsPtr,
        engine_gpu_entity_ids_len: () => entityCount,
        engine_gpu_transparent_count: () => curTransCount,
        engine_gpu_entity_ids_generation: () => curIdsGen,
        engine_gpu_light_slots_ptr: () => lsPtr,
        engine_gpu_light_slots_len: () => 0,
        engine_gpu_occluder_slots_ptr: () => osPtr,
        engine_gpu_occluder_slots_len: () => 0,
        engine_gpu_receiver_slots_ptr: () => rsPtr,
        engine_gpu_receiver_slots_len: () => 0,
        engine_lighting_index_generation: () => curLightGen,
        engine_dirty_count: () => dirtyCount,
        engine_staging_indices_ptr: () => idxPtr,
        engine_staging_indices_len: () => dirtyCount,
        engine_listener_x: () => 1,
        engine_listener_y: () => 2,
        engine_listener_z: () => 3,
        engine_ambient_r: () => 0.1,
        engine_ambient_g: () => 0.2,
        engine_ambient_b: () => 0.3,
        engine_ambient_intensity: () => 1,
        engine_lighting_backend: () => 1,
      };

      const writer = new SharedRenderStateWriter(sab, cap, 64);
      Atomics.store(control, 0, 1);
      Atomics.notify(control, 0);
      parentPort?.postMessage('ready');

      for (let tick = 1; tick <= totalTicks; tick++) {
        // Real WASM C-ABI returns signed i32 for u32 >= 0x80000000 (negative in JS).
        curIdsGen = (0x80000000 + tick) | 0;
        curLightGen = (0x80000000 + tick * 2) | 0;
        curTransCount = (0x80000000 + (tick % 100)) | 0;
        const mode = tick === 1 || tick % 17 === 0 ? 'full' : 'scatter';
        if (mode === 'full') {
          for (let s = 0; s < entityCount; s++) {
            const val = tick * 10 + s;
            tArr[s * 16 + 12] = val;
            bArr[s * 4] = val;
            rmArr[s * 2 + 1] = tick;
            tiArr[s] = val;
            ppArr[s * 8] = val;
            idsArr[s] = tick * 100 + s;
          }
          dirtyCount = 0;
        } else {
          const s = tick % entityCount;
          const val = tick * 10 + s;
          tArr[s * 16 + 12] = val;
          bArr[s * 4] = val;
          rmArr[s * 2 + 1] = tick;
          tiArr[s] = val;
          ppArr[s * 8] = val;
          idsArr[s] = tick * 100 + s;
          idxArr[0] = s;
          dirtyCount = 1;
        }
        writer.writeFromWasm(wasm, mode, tick);
        // Yield slightly every 3 writes to vary 2:1 / 3:1 contention cadence.
        if (tick % 3 === 0) Atomics.wait(control, 4, 0, 0);
        // Pace at burst checkpoints so heavy CI CPU load cannot starve the reader
        // below 1 read per burst while keeping each 100-tick burst tightly contended.
        if (tick % burstSize === 0 && tick < totalTicks) {
          const requiredReads = tick / burstSize;
          while (Atomics.load(control, 2) === 0) {
            const seen = Atomics.load(control, 3);
            if (seen >= requiredReads) break;
            Atomics.wait(control, 3, seen, 50);
          }
          if (Atomics.load(control, 2) !== 0) break;
        }
      }

      Atomics.store(control, 1, 1);
    `;

    const execArgv = process.allowedNodeEnvironmentFlags.has('--no-experimental-strip-types')
      ? ['--no-experimental-strip-types']
      : [];
    const worker = new Worker(workerScript, {
      eval: true,
      execArgv,
      workerData: {
        sab,
        cap,
        entityCount,
        totalTicks,
        burstSize,
        controlBuf: control.buffer,
      },
    });

    let workerError: Error | null = null;
    worker.on('error', (err) => {
      workerError = err;
      Atomics.store(control, 2, 1);
      Atomics.store(control, 1, 1);
      Atomics.notify(control, 0);
      Atomics.notify(control, 3);
    });

    const workerReady = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('Timed out waiting for contention worker ready signal'));
      }, 5000);
      const cleanup = () => {
        clearTimeout(timer);
        worker.off('message', onMsg);
        worker.off('error', onErr);
        worker.off('exit', onExit);
      };
      const onMsg = (msg: unknown) => {
        if (msg === 'ready') {
          cleanup();
          resolve();
        }
      };
      const onErr = (err: Error) => {
        cleanup();
        reject(err);
      };
      const onExit = (code: number) => {
        cleanup();
        if (code !== 0) {
          reject(new Error(`Contention worker exited early with code ${code}`));
        } else {
          resolve();
        }
      };
      worker.on('message', onMsg);
      worker.on('error', onErr);
      worker.on('exit', onExit);
    });

    try {
      await workerReady;

      let observedReads = 0;
      let lastTick = 0;
      const startTime = Date.now();

      while (Atomics.load(control, 1) === 0 || lastTick < totalTicks) {
        if (Atomics.load(control, 2) !== 0) {
          throw workerError ?? new Error('Contention worker errored');
        }
        if (Date.now() - startTime > 10_000) {
          throw new Error(`Timed out waiting for contention test (lastTick=${lastTick})`);
        }
        const state = reader.read();
        if (!state || state.tickCount === lastTick) continue;

        observedReads++;
        const tick = state.tickCount;
        expect(tick).toBeGreaterThan(lastTick);
        lastTick = tick;

        // Unsigned generations >= 0x80000000 must never become NaN
        expect(state.entityIdsGeneration).toBe((0x80000000 + tick) >>> 0);
        expect(state.lightingIndexGeneration).toBe((0x80000000 + tick * 2) >>> 0);
        expect(state.transparentCount).toBe((0x80000000 + (tick % 100)) >>> 0);

        // Verify all columns match the exact expected tick for each slot (testing partial scatter
        // catch-up across all 3 banks) before and after a short spin while Worker writes ahead.
        const lastFull = tick >= 17 ? Math.floor(tick / 17) * 17 : 1;
        for (let pass = 0; pass < 2; pass++) {
          for (let s = 0; s < entityCount; s++) {
            const lastMod = tick - ((tick - s + entityCount) % entityCount);
            const slotTick = Math.max(lastFull, lastMod >= 1 ? lastMod : 1);
            const expectedVal = slotTick * 10 + s;
            expect(state.transforms[s * 16 + 12]).toBe(expectedVal);
            expect(state.bounds[s * 4]).toBe(expectedVal);
            expect(state.renderMeta[s * 2 + 1]).toBe(slotTick);
            expect(state.texIndices[s]).toBe(expectedVal);
            expect(state.primParams[s * 8]).toBe(expectedVal);
            expect(state.entityIds[s]).toBe(slotTick * 100 + s);
          }
          if (pass === 0) {
            // Brief spin so writer advances 1-3+ ticks while we hold `state`
            const spinUntil = performance.now() + 0.05;
            while (performance.now() < spinUntil) {}
          }
        }
        Atomics.store(control, 3, observedReads);
        Atomics.notify(control, 3);
      }

      expect(observedReads).toBeGreaterThan(10);
      expect(lastTick).toBe(totalTicks);
    } finally {
      Atomics.store(control, 2, 1);
      Atomics.notify(control, 3);
      await worker.terminate();
    }
  });

  it('shrinks oversized SAB via compact(), preserves HDR_FLAG_SUPERSEDED + triple-buffer seqlock invariants, and publishes valid live snapshot', () => {
    const m = createMockWasm(2048);
    m.entityCount = 2000;
    for (let i = 0; i < 2000; i++) setSlot(m, i, i, i * 2, -i);

    const initSab = new SharedArrayBuffer(computeSharedRenderStateByteLength(16));
    const writer = new SharedRenderStateWriter(initSab, 16, 4096);
    const reader = new SharedRenderStateReader(initSab, 16);

    const grown = writer.writeFromWasm(m.wasm, 'full', 1)!;
    expect(grown).not.toBeNull();
    expect(grown.capacity).toBe(2048);
    reader.attach(grown.resizedSab, grown.capacity);
    expect(reader.read()!.entityCount).toBe(2000);

    // Despawn down to 10 entities
    m.entityCount = 10;
    writer.writeFromWasm(m.wasm, 'full', 2);
    expect(reader.read()!.entityCount).toBe(10);

    // Compact shrinks 2048 -> 16, marks 2048 SAB SUPERSEDED, and publishes tick 2 onto new SAB (HDR_SEQ > 0)
    const shrunk = writer.compact(m.wasm, 2)!;
    expect(shrunk).not.toBeNull();
    expect(shrunk.capacity).toBe(16);
    expect(shrunk.resizedSab.byteLength).toBe(computeSharedRenderStateByteLength(16));

    // Stale reader still on 2048 SAB sees HDR_FLAG_SUPERSEDED and returns null
    expect(reader.superseded).toBe(true);
    expect(reader.read()).toBeNull();

    // Attaching new shrunk SAB yields immediate valid snapshot without waiting for another tick
    reader.attach(shrunk.resizedSab, shrunk.capacity);
    expect(reader.superseded).toBe(false);
    const snap = reader.read()!;
    expect(snap).not.toBeNull();
    expect(snap.entityCount).toBe(10);
    expect(snap.tickCount).toBe(2);
    expect(snap.transforms[9 * 16 + 12]).toBe(18);
    expect(snap.entityIds[9]).toBe(9);

    // Idempotent when already compact, and handles 0-entity compact cleanly
    expect(writer.compact(m.wasm, 2)).toBeNull();
    m.entityCount = 0;
    const emptyResized = writer.compact(m.wasm, 3, true);
    if (emptyResized) {
      reader.attach(emptyResized.resizedSab, emptyResized.capacity);
    } else {
      writer.writeFromWasm(m.wasm, 'full', 3);
    }
    expect(reader.read()!.entityCount).toBe(0);
  });
});
