import { describe, it, expect, vi } from 'vitest';
import { createEngineWorkerRuntime } from './engine-worker-runtime';
import { WasmBuildError, type WasmLoader } from './wasm-loader';
import { RingBufferProducer } from './ring-buffer';
import { computeSharedRenderStateByteLength, SharedRenderStateReader } from './shared-render-state';

const HEADER_SIZE = 32;

function makePhysicsWorkerGlue(opts: {
  entityCount?: () => number;
  collisionCount?: () => number;
  charCount?: () => number;
  onRaycast?: () => number;
  onConfigure?: (gx: number, gy: number, upm: number) => void;
  onInit?: () => void;
  stateHash?: () => bigint;
}) {
  const mem = new WebAssembly.Memory({ initial: 1 });
  const dv = new DataView(mem.buffer);
  // One collision event at offset 256 (12B): [7, 8, stopped=1, sensor=1, removed=1]
  dv.setUint32(256, 7, true);
  dv.setUint32(260, 8, true);
  dv.setUint8(264, 1);
  dv.setUint8(265, 1);
  dv.setUint8(266, 1);
  // Raycast hit [toi, nx, ny] at offset 512
  dv.setFloat32(512, 1.25, true);
  dv.setFloat32(516, 0, true);
  dv.setFloat32(520, 1, true);
  // AABB entity [44] at offset 640
  dv.setUint32(640, 44, true);

  return {
    mem,
    glue: {
      engine_init: () => opts.onInit?.(),
      engine_push_commands: vi.fn(),
      engine_update: vi.fn(),
      engine_tick_count: () => 5n,
      engine_gpu_entity_count: () => opts.entityCount?.() ?? 0,
      engine_gpu_transforms_ptr: () => 0,
      engine_gpu_transforms_f32_len: () => 0,
      engine_gpu_bounds_ptr: () => 0,
      engine_gpu_bounds_f32_len: () => 0,
      engine_gpu_render_meta_ptr: () => 0,
      engine_gpu_render_meta_len: () => 0,
      engine_gpu_tex_indices_ptr: () => 0,
      engine_gpu_tex_indices_len: () => 0,
      engine_gpu_prim_params_ptr: () => 0,
      engine_gpu_prim_params_f32_len: () => 0,
      engine_gpu_entity_ids_ptr: () => 0,
      engine_gpu_entity_ids_len: () => 0,
      engine_listener_x: () => 0,
      engine_listener_y: () => 0,
      engine_listener_z: () => 0,
      memory: mem,
      engine_state_hash: opts.stateHash,
      engine_physics_configure: (gx: number, gy: number, upm: number) => {
        opts.onConfigure?.(gx, gy, upm);
        return true;
      },
      engine_collision_events_count: () => opts.collisionCount?.() ?? 0,
      engine_collision_events_ptr: () => 256,
      engine_contact_force_events_count: () => 0,
      engine_contact_force_events_ptr: () => 0,
      engine_physics_raycast: (_a: number, _b: number, _c: number, _d: number, _e: number, _f: number, _g: number, _h: number) =>
        opts.onRaycast ? opts.onRaycast() : 10,
      engine_physics_raycast_result_ptr: () => 512,
      engine_physics_overlap_aabb: (_a: number, _b: number, _c: number, _d: number, _e: number, _f: number, _g: number) => 1,
      engine_physics_overlap_circle: (_a: number, _b: number, _c: number, _d: number, _e: number, _f: number) => 0,
      engine_physics_overlap_results_ptr: () => 640,
      engine_character_states_count: () => opts.charCount?.() ?? 0,
      engine_character_states_ptr: () => 0,
      engine_detailed_contacts_ptr: () => 0,
      engine_detailed_contacts_count: () => 0,
      engine_broken_joints_ptr: () => 0,
      engine_broken_joints_count: () => 0,
      engine_character_details_ptr: () => 0,
      engine_character_details_count: () => 0,
      engine_physics_body_state: (_id: number) => 0,
      engine_physics_query_buf_ptr: () => 0,
      engine_physics_raycast_all: (_a: number, _b: number, _c: number, _d: number, _e: number, _f: number, _g: number, _h: number) => 0,
      engine_physics_cast_shape: (_a: number, _b: number, _c: number, _d: number, _e: number, _f: number, _g: number, _h: number, _i: number, _j: number, _k: number, _l: number) => -1,
      engine_physics_project_point: (_a: number, _b: number, _c: number, _d: number, _e: number, _f: number) => -1,
      engine_physics_query_point: (_a: number, _b: number, _c: number, _d: number, _e: number) => 0,
      engine_physics_distance: (_a: number, _b: number, _c: number, _d: number, _e: number) => -1,
      engine_physics_overlap_shape: (_a: number, _b: number, _c: number, _d: number, _e: number, _f: number, _g: number, _h: number, _i: number) => 0,
    },
  };
}

describe('engine-worker-runtime', () => {
  it('init applies physicsConfig before posting ready with detected features', async () => {
    const events: string[] = [];
    const { glue } = makePhysicsWorkerGlue({
      onInit: () => events.push('init'),
      onConfigure: (gx, gy, upm) => events.push(`configure(${gx},${gy},${upm})`),
    });
    const posted: unknown[] = [];
    const runtime = createEngineWorkerRuntime({
      post: (msg) => {
        events.push(`post:${msg.type}`);
        posted.push(msg);
      },
      loadWasm: async () => ({ glue, output: {} }),
    });

    const sab = new SharedArrayBuffer(HEADER_SIZE + 256);
    await runtime.onMessage({
      type: 'init',
      commandBuffer: sab,
      build: 'physics',
      physicsConfig: { unitsPerMeter: 100, gravity: { x: 0, y: -981 } },
    });

    expect(events).toEqual(['init', 'configure(0,-981,100)', 'post:ready']);
    expect(posted[0]).toEqual({
      type: 'ready',
      features: { physics2d: true, physicsBackend: '2d', devTools: false, physicsDebug: false },
    });
  });

  it('init load failure posts error with stage wasm-load', async () => {
    const posted: unknown[] = [];
    const loadWasm: WasmLoader = async () => {
      throw new WasmBuildError({
        build: 'physics',
        reason: 'load',
        specifier: '../wasm-physics/hyperion_core.wasm',
        npmScript: 'build:wasm:physics',
      });
    };
    const runtime = createEngineWorkerRuntime({
      post: (msg) => posted.push(msg),
      loadWasm,
    });

    await runtime.onMessage({
      type: 'init',
      commandBuffer: new SharedArrayBuffer(HEADER_SIZE + 64),
      build: 'physics',
    });

    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({
      type: 'error',
      stage: 'wasm-load',
      build: 'physics',
      npmScript: 'build:wasm:physics',
    });
  });

  it('tick carries physics beside renderState on empty world with events, with buffers in transfer list; omits when frame is empty', async () => {
    let colCount = 1;
    const { glue } = makePhysicsWorkerGlue({
      entityCount: () => 0, // empty world!
      collisionCount: () => colCount,
    });
    const posted: Array<{ msg: any; transfer: Transferable[] }> = [];
    const runtime = createEngineWorkerRuntime({
      post: (msg, transfer = []) => posted.push({ msg, transfer }),
      loadWasm: async () => ({ glue, output: {} }),
    });

    const sab = new SharedArrayBuffer(HEADER_SIZE + 256);
    const prod = new RingBufferProducer(sab);
    await runtime.onMessage({ type: 'init', commandBuffer: sab, build: 'physics' });

    prod.spawnEntity(1);
    await runtime.onMessage({ type: 'tick', dt: 1 / 60, seq: 1, head: prod.writeHead });
    expect(glue.engine_push_commands).toHaveBeenCalledTimes(1);

    const tick1 = posted[1];
    expect(tick1.msg.type).toBe('tick-done');
    expect(tick1.msg.renderState.entityCount).toBe(0);
    expect(tick1.msg.physics).toBeDefined();
    expect(tick1.msg.physics.collisions.byteLength).toBe(12);
    expect(tick1.transfer).toContain(tick1.msg.physics.collisions);

    // Tick 2 with 0 events and 0 characters omits physics field.
    colCount = 0;
    await runtime.onMessage({ type: 'tick', dt: 1 / 60, seq: 2, head: prod.writeHead });
    const tick2 = posted[2];
    expect(tick2.msg.type).toBe('tick-done');
    expect('physics' in tick2.msg && tick2.msg.physics !== undefined).toBe(false);
    expect(tick2.transfer).toEqual([]);
  });

  it('physics-query batch returns one physics-query-result in order, isolates thrown export errors, and answers while paused', async () => {
    let throwRaycast = false;
    const { glue } = makePhysicsWorkerGlue({
      onRaycast: () => {
        if (throwRaycast) throw new Error('raycast exploded');
        return 10;
      },
      stateHash: () => 0xabcdef123456n,
    });
    const posted: any[] = [];
    const runtime = createEngineWorkerRuntime({
      post: (msg) => posted.push(msg),
      loadWasm: async () => ({ glue, output: {} }),
    });

    await runtime.onMessage({
      type: 'init',
      commandBuffer: new SharedArrayBuffer(HEADER_SIZE + 64),
      build: 'physics',
    });

    // Trigger batch WITHOUT calling tick (paused) and with throwing raycast.
    throwRaycast = true;
    await runtime.onMessage({
      type: 'physics-query',
      batch: [
        { id: 101, query: { type: 'raycast', ox: 0, oy: 0, dx: 1, dy: 0, maxToi: 10 } },
        { id: 102, query: { type: 'aabb', minX: 0, minY: 0, maxX: 5, maxY: 5 } },
      ],
    });

    expect(posted[1]).toEqual({
      type: 'physics-query-result',
      results: [
        { id: 101, response: { ok: false, error: 'raycast exploded' } },
        { id: 102, response: { ok: true, type: 'aabb', entities: [44] } },
      ],
    });

    await runtime.onMessage({ type: 'state-hash', requestId: 7 });
    expect(posted[2]).toEqual({
      type: 'state-hash-result',
      requestId: 7,
      hash: BigInt('0xabcdef123456').toString(),
    });
  });

  it('serializes tick, physics-query, and state-hash behind async init and resets state if configure rejects', async () => {
    let resolveLoad!: (val: { glue: Record<string, unknown>; output: unknown }) => void;
    const loadPromise = new Promise<{ glue: Record<string, unknown>; output: unknown }>((r) => {
      resolveLoad = r;
    });
    const { glue } = makePhysicsWorkerGlue({
      stateHash: () => 0x1234n,
      onRaycast: () => 9,
    });
    const posted: any[] = [];
    const runtime = createEngineWorkerRuntime({
      post: (msg) => posted.push(msg),
      loadWasm: () => loadPromise,
    });

    const sab = new SharedArrayBuffer(HEADER_SIZE + 64);
    const pInit = runtime.onMessage({ type: 'init', commandBuffer: sab, build: 'physics' });
    const pQuery = runtime.onMessage({
      type: 'physics-query',
      batch: [{ id: 1, query: { type: 'raycast', ox: 0, oy: 0, dx: 1, dy: 0, maxToi: 5 } }],
    });
    const pHash = runtime.onMessage({ type: 'state-hash', requestId: 2 });
    const pTick = runtime.onMessage({ type: 'tick', dt: 1 / 60, seq: 1, head: 0 });

    resolveLoad({ glue, output: {} });
    await Promise.all([pInit, pQuery, pHash, pTick]);

    expect(posted.map((m) => m.type)).toEqual([
      'ready',
      'physics-query-result',
      'state-hash-result',
      'tick-done',
    ]);
    expect(posted[2].hash).toBe(BigInt('0x1234').toString());

    // Rejecting configure_physics must post an error (not ready) and leave wasm unset.
    const { glue: badGlue } = makePhysicsWorkerGlue({});
    (badGlue as Record<string, unknown>).engine_physics_configure = (_gx: number, _gy: number, _upm: number) => false;
    const postedBad: any[] = [];
    const badRuntime = createEngineWorkerRuntime({
      post: (msg) => postedBad.push(msg),
      loadWasm: async () => ({ glue: badGlue, output: {} }),
    });
    await badRuntime.onMessage({
      type: 'init',
      commandBuffer: sab,
      build: 'physics',
      physicsConfig: { gravity: { x: 0, y: -9.81 }, unitsPerMeter: 1 },
    });
    await badRuntime.onMessage({ type: 'tick', dt: 1 / 60, seq: 1, head: 0 });

    expect(postedBad.map((m) => m.type)).toEqual(['error']);
  });

  it('rejects build physics lacking physics2d with stage=wasm-load, reason=missing-feature and surfaces post-init runtime errors (L2-1, L2-2)', async () => {
    const coreGlue = {
      engine_init: vi.fn(),
      engine_update: vi.fn(),
      engine_tick_count: vi.fn(() => 0n),
      engine_push_commands: vi.fn(),
      engine_gpu_entity_count: vi.fn(() => 0),
    };
    const postedMissing: any[] = [];
    const rtMissing = createEngineWorkerRuntime({
      post: (msg) => postedMissing.push(msg),
      loadWasm: async () => ({ glue: coreGlue, output: {} }),
    });
    const sab = new SharedArrayBuffer(128);
    await rtMissing.onMessage({ type: 'init', commandBuffer: sab, build: 'physics' });
    expect(coreGlue.engine_init).not.toHaveBeenCalled();
    expect(postedMissing).toHaveLength(1);
    expect(postedMissing[0]).toMatchObject({
      type: 'error',
      stage: 'wasm-load',
      reason: 'missing-feature',
      build: 'physics',
    });

    // physics-query before init must post an error instead of dropping silently
    await rtMissing.onMessage({ type: 'physics-query', batch: [{ id: 1, query: { type: 'raycast', ox: 0, oy: 0, dx: 1, dy: 0, maxToi: 10 } }] });
    expect(postedMissing[1]).toMatchObject({ type: 'error' });

    // Runtime throws in tick / state-hash must post { type: 'error' } instead of rejecting unhandled
    const postedCrash: any[] = [];
    const crashRt = createEngineWorkerRuntime({
      post: (msg) => postedCrash.push(msg),
      loadWasm: async () => ({
        glue: {
          ...coreGlue,
          engine_update: () => { throw new Error('wasm unreachable'); },
          engine_state_hash: () => { throw new Error('hash trap'); },
        },
        output: {},
      }),
    });
    await crashRt.onMessage({ type: 'init', commandBuffer: sab, build: 'core' });
    await crashRt.onMessage({ type: 'tick', dt: 1 / 60, seq: 1, head: 0 });
    await crashRt.onMessage({ type: 'state-hash', requestId: 7 });
    expect(postedCrash.map((m) => m.type)).toEqual(['ready', 'error', 'error']);
    expect(postedCrash[1].error).toContain('wasm unreachable');
    expect(postedCrash[2].error).toContain('hash trap');
  });

  it('recycles transferred renderState buffers via recycle message and emits scatter/unchanged frames (Phase 6a)', async () => {
    const mem = new WebAssembly.Memory({ initial: 2 });
    const count = 4;
    let dirtyCount = 0;
    let dirtyRatio = 0;
    const BASE = 4096;
    const tPtr = BASE;
    const bPtr = BASE + count * 64;
    const rmPtr = bPtr + count * 16;
    const tiPtr = rmPtr + count * 8;
    const ppPtr = tiPtr + count * 4;
    const idsPtr = ppPtr + count * 32;
    const stagePtr = idsPtr + count * 4 + 256;
    const idxPtr = stagePtr + 32 * 4;
    new Float32Array(mem.buffer, tPtr, count * 16).fill(1);
    new Uint32Array(mem.buffer, idsPtr, count).set([1, 2, 3, 4]);
    new Uint32Array(mem.buffer, stagePtr, 32).fill(9);
    new Uint32Array(mem.buffer, idxPtr, 1).set([0]);

    const glue = {
      engine_init: vi.fn(),
      engine_push_commands: vi.fn(),
      engine_update: vi.fn(),
      engine_tick_count: () => 1n,
      engine_gpu_entity_count: () => count,
      engine_gpu_transforms_ptr: () => tPtr,
      engine_gpu_transforms_f32_len: () => count * 16,
      engine_gpu_bounds_ptr: () => bPtr,
      engine_gpu_bounds_f32_len: () => count * 4,
      engine_gpu_render_meta_ptr: () => rmPtr,
      engine_gpu_render_meta_len: () => count * 2,
      engine_gpu_tex_indices_ptr: () => tiPtr,
      engine_gpu_tex_indices_len: () => count,
      engine_gpu_prim_params_ptr: () => ppPtr,
      engine_gpu_prim_params_f32_len: () => count * 8,
      engine_gpu_entity_ids_ptr: () => idsPtr,
      engine_gpu_entity_ids_len: () => count,
      engine_gpu_entity_ids_generation: () => 1,
      engine_gpu_lighting_generation: () => 1,
      engine_dirty_count: () => dirtyCount,
      engine_dirty_ratio: () => dirtyRatio,
      engine_staging_ptr: () => (dirtyCount > 0 ? stagePtr : 0),
      engine_staging_u32_len: () => dirtyCount * 32,
      engine_staging_indices_ptr: () => (dirtyCount > 0 ? idxPtr : 0),
      engine_staging_indices_len: () => dirtyCount,
      engine_listener_x: () => 0,
      engine_listener_y: () => 0,
      engine_listener_z: () => 0,
      memory: mem,
    };

    const posted: Array<{ msg: any; transfer: Transferable[] }> = [];
    const runtime = createEngineWorkerRuntime({
      post: (msg, transfer = []) => posted.push({ msg, transfer }),
      loadWasm: async () => ({ glue, output: {} }),
    });
    const sab = new SharedArrayBuffer(HEADER_SIZE + 128);
    await runtime.onMessage({ type: 'init', commandBuffer: sab, build: 'core', scatterThreshold: 0.4 });

    // Tick 1: baseline full frame
    await runtime.onMessage({ type: 'tick', dt: 1 / 60, seq: 1, head: 0 });
    const f1 = posted[1];
    expect(f1.msg.renderState.kind).toBe('full');
    const firstTransformsBuf = f1.msg.renderState.transforms as ArrayBuffer;

    // Tick 2: static -> unchanged, 0 buffers transferred
    await runtime.onMessage({ type: 'tick', dt: 1 / 60, seq: 2, head: 0 });
    const f2 = posted[2];
    expect(f2.msg.renderState.kind).toBe('unchanged');
    expect(f2.transfer).toEqual([]);

    // Tick 3: 1 dirty entity (ratio 0.25 <= scatterThreshold 0.4) -> scatter!
    dirtyCount = 1;
    dirtyRatio = 0.25;
    await runtime.onMessage({ type: 'tick', dt: 1 / 60, seq: 3, head: 0 });
    const f3 = posted[3];
    expect(f3.msg.renderState.kind).toBe('scatter');
    expect(f3.transfer).toHaveLength(2);

    // Recycle tick 1 buffers, then emit another full frame (ratio 0.5 > 0.4): must reuse firstTransformsBuf!
    await runtime.onMessage({ type: 'recycle', buffers: [firstTransformsBuf] } as any);
    dirtyCount = 2;
    dirtyRatio = 0.5;
    await runtime.onMessage({ type: 'tick', dt: 1 / 60, seq: 4, head: 0 });
    const f4 = posted[4];
    expect(f4.msg.renderState.kind).toBe('full');
    expect(f4.msg.renderState.transforms).toBe(firstTransformsBuf);
  });

  it('Mode A (P8b): sends renderState directly to renderPort, recycles directly on renderPort, updates SharedRenderState SAB, and posts scalar-only tick-done', async () => {
    const mem = new WebAssembly.Memory({ initial: 2 });
    const BASE = 4096;
    const count = 2;
    new Float32Array(mem.buffer, BASE, count * 16).set([
      1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 7, 8, 0, 1,
      1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 11, 12, 0, 1,
    ]);
    new Uint32Array(mem.buffer, BASE + 2048, count).set([901, 902]);

    const glue = {
      engine_init: () => {},
      engine_push_commands: () => {},
      engine_update: () => {},
      engine_tick_count: () => 42n,
      engine_gpu_entity_count: () => count,
      engine_gpu_transforms_ptr: () => BASE,
      engine_gpu_transforms_f32_len: () => count * 16,
      engine_gpu_bounds_ptr: () => BASE + 512,
      engine_gpu_bounds_f32_len: () => count * 4,
      engine_gpu_render_meta_ptr: () => BASE + 1024,
      engine_gpu_render_meta_len: () => count * 2,
      engine_gpu_tex_indices_ptr: () => BASE + 1536,
      engine_gpu_tex_indices_len: () => count,
      engine_gpu_prim_params_ptr: () => BASE + 1792,
      engine_gpu_prim_params_f32_len: () => count * 8,
      engine_gpu_entity_ids_ptr: () => BASE + 2048,
      engine_gpu_entity_ids_len: () => count,
      engine_gpu_entity_ids_generation: () => 1,
      engine_dirty_count: () => 0,
      engine_dirty_ratio: () => 0,
      engine_staging_ptr: () => 0,
      engine_staging_u32_len: () => 0,
      engine_staging_indices_ptr: () => 0,
      engine_staging_indices_len: () => 0,
      engine_listener_x: () => 3,
      engine_listener_y: () => 4,
      engine_listener_z: () => 0,
      memory: mem,
    };

    const mainPosted: Array<{ msg: any; transfer: Transferable[] }> = [];
    const renderPosted: Array<{ msg: any; transfer: Transferable[] }> = [];
    const renderPort = {
      onmessage: null as ((e: { data: any }) => void) | null,
      postMessage: vi.fn((msg: any, transfer: Transferable[] = []) => {
        renderPosted.push({ msg, transfer });
      }),
    };

    const runtime = createEngineWorkerRuntime({
      post: (msg, transfer = []) => mainPosted.push({ msg, transfer }),
      loadWasm: async () => ({ glue, output: {} }),
    });

    const sab = new SharedArrayBuffer(HEADER_SIZE + 128);
    const sharedCap = 16;
    const sharedStateSab = new SharedArrayBuffer(computeSharedRenderStateByteLength(sharedCap));
    const reader = new SharedRenderStateReader(sharedStateSab, sharedCap);

    await runtime.onMessage({
      type: 'init',
      commandBuffer: sab,
      build: 'core',
      renderPort: renderPort as unknown as MessagePort,
      sharedStateSab,
      sharedStateCapacity: sharedCap,
      maxEntities: 1024,
    });

    expect(renderPort.onmessage).toBeTypeOf('function');
    await runtime.onMessage({ type: 'tick', dt: 1 / 60, seq: 1, head: 0 });

    // Main thread receives scalar-only tick-done (no renderState field, no SoA buffers)
    expect(mainPosted).toHaveLength(2); // ready + tick-done
    expect(mainPosted[1].msg.type).toBe('tick-done');
    expect(mainPosted[1].msg.tickCount).toBe(42);
    expect(mainPosted[1].msg.renderState).toBeUndefined();
    expect(mainPosted[1].transfer).toEqual([]);

    // Render port receives full WorkerRenderState directly with tickCount stamped
    expect(renderPosted).toHaveLength(1);
    expect(renderPosted[0].msg.renderState.kind).toBe('full');
    expect(renderPosted[0].msg.renderState.tickCount).toBe(42);
    expect(renderPosted[0].transfer.length).toBeGreaterThan(0);

    // Main-thread SharedRenderStateReader sees the full state without copying via postMessage
    const sharedView = reader.read()!;
    expect(sharedView.entityCount).toBe(2);
    expect(sharedView.tickCount).toBe(42);
    expect(sharedView.transforms[12]).toBe(7);
    expect(sharedView.transforms[16 + 12]).toBe(11);
    expect(Array.from(sharedView.entityIds)).toEqual([901, 902]);
    expect(sharedView.listenerX).toBe(3);

    // Simulate Render Worker posting recycle directly back to ECS Worker via renderPort
    const firstTransformsBuf = renderPosted[0].msg.renderState.transforms as ArrayBuffer;
    renderPort.onmessage?.({ data: { type: 'recycle', buffers: [firstTransformsBuf] } });

    // Trigger another full frame via entity count change or forced full? Instead modify entityIds or keep test clean
    // Verify buffer was returned into pool by resetting runtime? Wait: simulate empty->2 entities full frame to check reuse!
    (glue as { engine_gpu_entity_count: () => number }).engine_gpu_entity_count = () => 0;
    await runtime.onMessage({ type: 'tick', dt: 1 / 60, seq: 2, head: 0 });
    expect(reader.read()!.entityCount).toBe(0);
    (glue as { engine_gpu_entity_count: () => number }).engine_gpu_entity_count = () => count;
    await runtime.onMessage({ type: 'tick', dt: 1 / 60, seq: 3, head: 0 });
    expect(renderPosted[2].msg.renderState.transforms).toBe(firstTransformsBuf);
  });

  it('handles compact message: calls WASM compact exports, shrinks SharedRenderState SAB, forwards compact-shadow on renderPort, and posts compact-done', async () => {
    const mem = new WebAssembly.Memory({ initial: 4 });
    let count = 200;
    let entityMapCap = 256;
    const compactMap = vi.fn(() => { entityMapCap = count; });
    const compactState = vi.fn();

    const glue = {
      engine_init: () => {},
      engine_push_commands: () => {},
      engine_update: () => {},
      engine_tick_count: () => 5n,
      engine_gpu_entity_count: () => count,
      engine_gpu_transforms_ptr: () => 4096,
      engine_gpu_transforms_f32_len: () => count * 16,
      engine_gpu_bounds_ptr: () => 4096 + 256 * 64,
      engine_gpu_bounds_f32_len: () => count * 4,
      engine_gpu_render_meta_ptr: () => 4096 + 256 * 80,
      engine_gpu_render_meta_len: () => count * 2,
      engine_gpu_tex_indices_ptr: () => 4096 + 256 * 88,
      engine_gpu_tex_indices_len: () => count,
      engine_gpu_prim_params_ptr: () => 4096 + 256 * 92,
      engine_gpu_prim_params_f32_len: () => count * 8,
      engine_gpu_entity_ids_ptr: () => 4096 + 256 * 124,
      engine_gpu_entity_ids_len: () => count,
      engine_entity_map_capacity: () => entityMapCap,
      engine_compact_entity_map: compactMap,
      engine_compact_render_state: compactState,
      engine_listener_x: () => 0,
      engine_listener_y: () => 0,
      engine_listener_z: () => 0,
      memory: mem,
    };

    const mainPosted: Array<{ msg: any }> = [];
    const renderPosted: Array<{ msg: any }> = [];
    const renderPort = {
      onmessage: null as ((e: { data: any }) => void) | null,
      postMessage: vi.fn((msg: any) => renderPosted.push({ msg })),
    };

    const runtime = createEngineWorkerRuntime({
      post: (msg) => mainPosted.push({ msg }),
      loadWasm: async () => ({ glue, output: {} }),
    });

    const sab = new SharedArrayBuffer(HEADER_SIZE + 128);
    const sharedCap = 16;
    const sharedStateSab = new SharedArrayBuffer(computeSharedRenderStateByteLength(sharedCap));
    const reader = new SharedRenderStateReader(sharedStateSab, sharedCap);

    await runtime.onMessage({
      type: 'init',
      commandBuffer: sab,
      build: 'core',
      renderPort: renderPort as unknown as MessagePort,
      sharedStateSab,
      sharedStateCapacity: sharedCap,
      maxEntities: 1024,
    });

    // Tick 1 grows SharedRenderState SAB to 256
    await runtime.onMessage({ type: 'tick', dt: 1 / 60, seq: 1, head: 0 });
    const tick1 = mainPosted.find((p) => p.msg.type === 'tick-done')!.msg;
    expect(tick1.sharedStateCapacity).toBe(256);
    reader.attach(tick1.sharedStateSab, tick1.sharedStateCapacity);

    // Despawn down to 4 entities and send compact
    count = 4;
    await runtime.onMessage({ type: 'tick', dt: 1 / 60, seq: 2, head: 0 });
    await runtime.onMessage({ type: 'compact', entityMap: true, renderState: true });

    expect(compactMap).toHaveBeenCalledTimes(1);
    expect(compactState).toHaveBeenCalledTimes(1);
    const compactDone = mainPosted.find((p) => p.msg.type === 'compact-done')!.msg;
    expect(compactDone.entityMapCapacity).toBe(4);
    expect(compactDone.sharedStateCapacity).toBe(16);
    expect(compactDone.sharedStateSab).toBeInstanceOf(SharedArrayBuffer);
    expect(renderPosted.at(-1)!.msg).toEqual({ type: 'compact-shadow', liveCount: 4 });

    reader.attach(compactDone.sharedStateSab, compactDone.sharedStateCapacity);
    expect(reader.read()!.entityCount).toBe(4);
  });
});
