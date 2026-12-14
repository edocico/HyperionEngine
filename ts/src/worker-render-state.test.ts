import { describe, it, expect } from 'vitest';
import {
  captureRenderState, toGPURenderState, type WasmEngine, type WorkerRenderState,
} from './worker-render-state';

/**
 * A WASM stand-in: `count` entities whose entity-ids column (at byte 1024 of a
 * real WebAssembly.Memory) holds 10, 11, ...; the other columns are empty
 * (pointer 0). `sort` adds the two phase-5b exports.
 */
function fakeWasm(count: number, sort?: { transparent: number; generation: number }): WasmEngine {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const IDS_PTR = 1024;
  new Uint32Array(memory.buffer, IDS_PTR, count).set(Array.from({ length: count }, (_, i) => 10 + i));
  const zero = () => 0;
  const wasm = {
    engine_init() {}, engine_push_commands() {}, engine_update() {},
    engine_tick_count: () => 1n,
    engine_gpu_entity_count: () => count,
    engine_gpu_transforms_ptr: zero, engine_gpu_transforms_f32_len: zero,
    engine_gpu_bounds_ptr: zero, engine_gpu_bounds_f32_len: zero,
    engine_gpu_render_meta_ptr: zero, engine_gpu_render_meta_len: zero,
    engine_gpu_tex_indices_ptr: zero, engine_gpu_tex_indices_len: zero,
    engine_gpu_prim_params_ptr: zero, engine_gpu_prim_params_f32_len: zero,
    engine_gpu_entity_ids_ptr: () => (count > 0 ? IDS_PTR : 0),
    engine_gpu_entity_ids_len: () => count,
    engine_listener_x: zero, engine_listener_y: zero, engine_listener_z: zero,
    memory,
  } as WasmEngine;
  if (sort) {
    wasm.engine_gpu_transparent_count = () => sort.transparent;
    wasm.engine_gpu_entity_ids_generation = () => sort.generation;
  }
  return wasm;
}

describe('captureRenderState (engine worker, Modes A and B)', () => {
  it('carries the transparent count and the ids generation in a non-empty state', () => {
    const { renderState, transfer } = captureRenderState(fakeWasm(3, { transparent: 2, generation: 41 }));
    expect(renderState.entityCount).toBe(3);
    expect(renderState.transparentCount).toBe(2);
    expect(renderState.entityIdsGeneration).toBe(41);
    expect(Array.from(new Uint32Array(renderState.entityIds!))).toEqual([10, 11, 12]);
    expect(transfer).toContain(renderState.entityIds);
    expect(transfer).toHaveLength(6);
  });

  it('carries them in the empty-world state too, which transfers nothing', () => {
    const { renderState, transfer } = captureRenderState(fakeWasm(0, { transparent: 0, generation: 42 }));
    expect(renderState.entityCount).toBe(0);
    expect(renderState.transparentCount).toBe(0);
    expect(renderState.entityIdsGeneration).toBe(42);
    expect(renderState.entityIds).toBeUndefined();
    expect(transfer).toEqual([]);
  });

  it('sends NaN, never 0, when the WASM build lacks the exports', () => {
    for (const count of [3, 0]) {
      const { renderState } = captureRenderState(fakeWasm(count));
      expect(renderState.transparentCount, `count ${count}`).toBeNaN();
      expect(renderState.entityIdsGeneration, `count ${count}`).toBeNaN();
    }
  });
});

describe('toGPURenderState (Mode A render worker)', () => {
  const forwarded = (extra: Partial<WorkerRenderState>): WorkerRenderState => ({
    entityCount: 1,
    transforms: new Float32Array(16).buffer, bounds: new Float32Array(4).buffer,
    renderMeta: new Uint32Array(2).buffer, texIndices: new Uint32Array(1).buffer,
    primParams: new Float32Array(8).buffer, entityIds: new Uint32Array([9]).buffer,
    listenerX: 0, listenerY: 0, listenerZ: 0,
    ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
    transparentCount: 1, entityIdsGeneration: 5,
    ...extra,
  });

  it('keeps the two phase-5b fields', () => {
    const s = toGPURenderState(forwarded({ transparentCount: 1, entityIdsGeneration: 5 }));
    expect(s.transparentCount).toBe(1);
    expect(s.entityIdsGeneration).toBe(5);
    expect(Array.from(s.entityIds)).toEqual([9]);
    expect(s.dirtyCount).toBe(0);
    expect(s.stagingData).toBeNull();
  });

  it('turns fields a stale engine worker never sent into NaN', () => {
    // What arrives through the port is untyped: an old worker omits the fields.
    const old = forwarded({}) as Partial<WorkerRenderState>;
    delete old.transparentCount;
    delete old.entityIdsGeneration;
    const s = toGPURenderState(old as WorkerRenderState);
    expect(s.transparentCount).toBeNaN();
    expect(s.entityIdsGeneration).toBeNaN();
  });
});

describe('delta transport & pooled captureRenderState (Phase 6a)', () => {
  function fakeDirtyWasm(opts: {
    count: number;
    dirtyCount: number;
    dirtyRatio: number;
    idsGen?: number;
    lightingGen?: number;
  }): WasmEngine {
    const mem = new WebAssembly.Memory({ initial: 2 });
    const BASE = 4096;
    const tPtr = BASE;
    const bPtr = BASE + opts.count * 64;
    const rmPtr = bPtr + opts.count * 16;
    const tiPtr = rmPtr + opts.count * 8;
    const ppPtr = tiPtr + opts.count * 4;
    const idsPtr = ppPtr + opts.count * 32;
    const stagePtr = idsPtr + opts.count * 4 + 256;
    const idxPtr = stagePtr + Math.max(1, opts.dirtyCount) * 32 * 4;

    if (opts.count > 0) {
      new Float32Array(mem.buffer, tPtr, opts.count * 16).fill(1);
      new Float32Array(mem.buffer, bPtr, opts.count * 4).fill(2);
      new Uint32Array(mem.buffer, rmPtr, opts.count * 2).fill(3);
      new Uint32Array(mem.buffer, tiPtr, opts.count).fill(4);
      new Float32Array(mem.buffer, ppPtr, opts.count * 8).fill(5);
      new Uint32Array(mem.buffer, idsPtr, opts.count).set(
        Array.from({ length: opts.count }, (_, i) => 100 + i),
      );
    }
    if (opts.dirtyCount > 0) {
      new Uint32Array(mem.buffer, stagePtr, opts.dirtyCount * 32).fill(77);
      new Uint32Array(mem.buffer, idxPtr, opts.dirtyCount).set(
        Array.from({ length: opts.dirtyCount }, (_, i) => i),
      );
    }

    return {
      engine_init() {}, engine_push_commands() {}, engine_update() {},
      engine_tick_count: () => 1n,
      engine_gpu_entity_count: () => opts.count,
      engine_gpu_transforms_ptr: () => (opts.count > 0 ? tPtr : 0),
      engine_gpu_transforms_f32_len: () => opts.count * 16,
      engine_gpu_bounds_ptr: () => (opts.count > 0 ? bPtr : 0),
      engine_gpu_bounds_f32_len: () => opts.count * 4,
      engine_gpu_render_meta_ptr: () => (opts.count > 0 ? rmPtr : 0),
      engine_gpu_render_meta_len: () => opts.count * 2,
      engine_gpu_tex_indices_ptr: () => (opts.count > 0 ? tiPtr : 0),
      engine_gpu_tex_indices_len: () => opts.count,
      engine_gpu_prim_params_ptr: () => (opts.count > 0 ? ppPtr : 0),
      engine_gpu_prim_params_f32_len: () => opts.count * 8,
      engine_gpu_entity_ids_ptr: () => (opts.count > 0 ? idsPtr : 0),
      engine_gpu_entity_ids_len: () => opts.count,
      engine_gpu_transparent_count: () => 0,
      engine_gpu_entity_ids_generation: () => opts.idsGen ?? 1,
      engine_gpu_lighting_generation: () => opts.lightingGen ?? 1,
      engine_dirty_count: () => opts.dirtyCount,
      engine_dirty_ratio: () => opts.dirtyRatio,
      engine_staging_ptr: () => (opts.dirtyCount > 0 ? stagePtr : 0),
      engine_staging_u32_len: () => opts.dirtyCount * 32,
      engine_staging_indices_ptr: () => (opts.dirtyCount > 0 ? idxPtr : 0),
      engine_staging_indices_len: () => opts.dirtyCount,
      engine_listener_x: () => 0, engine_listener_y: () => 0, engine_listener_z: () => 0,
      memory: mem,
    } as WasmEngine;
  }

  it('emits full baseline, then scatter delta without SoA columns, then unchanged without buffers, and recycles via pool', async () => {
    const mod = await import('./worker-render-state');
    const poolMod = await import('./buffer-pool');
    const tracker = mod.createWorkerRenderStateDeltaTracker();
    const pool = new poolMod.ArrayBufferPool();

    // Frame 1: no baseline yet -> full frame carrying all 6 columns.
    const f1 = mod.captureRenderState(
      fakeDirtyWasm({ count: 4, dirtyCount: 0, dirtyRatio: 0, idsGen: 1 }),
      pool,
      tracker,
      0.3,
    );
    expect(f1.renderState.kind).toBe('full');
    expect(f1.renderState.transforms?.byteLength).toBeGreaterThanOrEqual(4 * 16 * 4);
    expect(f1.renderState.transformsLen).toBe(4 * 16);
    expect(f1.transfer.length).toBeGreaterThanOrEqual(6);

    // Return buffers to the pool (simulating cross-thread recycle).
    const recycled1 = mod.collectRecyclableWorkerBuffers(f1.renderState);
    expect(recycled1.length).toBe(f1.transfer.length);
    pool.releaseAll(recycled1);
    const prevIdsRef = f1.renderState.entityIds!;

    // Frame 2: small dirty update (1/4 <= 0.3) -> scatter without SoA columns or unchanged entityIds!
    const f2 = mod.captureRenderState(
      fakeDirtyWasm({ count: 4, dirtyCount: 1, dirtyRatio: 0.25, idsGen: 1 }),
      pool,
      tracker,
      0.3,
    );
    expect(f2.renderState.kind).toBe('scatter');
    expect(f2.renderState.dirtyCount).toBe(1);
    expect(f2.renderState.transforms).toBeUndefined();
    expect(f2.renderState.bounds).toBeUndefined();
    expect(f2.renderState.renderMeta).toBeUndefined();
    expect(f2.renderState.texIndices).toBeUndefined();
    expect(f2.renderState.primParams).toBeUndefined();
    expect(f2.renderState.entityIds).toBeUndefined();
    expect(f2.renderState.stagingDataLen).toBe(32);
    expect(f2.renderState.dirtyIndicesLen).toBe(1);
    expect(f2.transfer).toHaveLength(2);

    pool.releaseAll(mod.collectRecyclableWorkerBuffers(f2.renderState));

    // Frame 3: static frame with same count and gens -> unchanged, 0 buffers transferred!
    const f3 = mod.captureRenderState(
      fakeDirtyWasm({ count: 4, dirtyCount: 0, dirtyRatio: 0, idsGen: 1 }),
      pool,
      tracker,
      0.3,
    );
    expect(f3.renderState.kind).toBe('unchanged');
    expect(f3.transfer).toEqual([]);

    // Frame 4: high dirty ratio (> 0.3) -> full frame, reuses pooled ArrayBuffer from frame 1!
    const f4 = mod.captureRenderState(
      fakeDirtyWasm({ count: 4, dirtyCount: 3, dirtyRatio: 0.75, idsGen: 2 }),
      pool,
      tracker,
      0.3,
    );
    expect(f4.renderState.kind).toBe('full');
    expect(f4.renderState.entityIds).toBeDefined();
    expect(f4.transfer).toContain(prevIdsRef);
  });
});
