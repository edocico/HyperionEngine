import { describe, it, expect, vi, afterEach } from 'vitest';
import { createDirectBridge, createWorkerBridge, createFullIsolationBridge } from './worker-bridge';
import { WasmBuildError, WorkerStartError, type InitializedWasm } from './wasm-loader';
import { EMPTY_PHYSICS_FRAME } from './physics-wire';
import { extractUnread } from './ring-buffer';

// Phase 5b §4.2: `transparentCount` and `entityIdsGeneration` must reach
// `latestRenderState` in every mode. The worker messages are untyped, so these
// tests are what sees a transport site that drops them.

/** A Worker that records what it is sent and lets a test deliver its replies. */
class FakeWorker {
  static all: FakeWorker[] = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onmessageerror: ((event: unknown) => void) | null = null;
  readonly postMessage = vi.fn((msg: unknown, transfer?: unknown) => {
    const abTransfer = Array.isArray(transfer)
      ? transfer.filter((t): t is ArrayBuffer => t instanceof ArrayBuffer)
      : [];
    if (abTransfer.length > 0) {
      structuredClone(msg, { transfer: abTransfer });
    } else if (typeof msg === 'object' && msg !== null && !('ecsPort' in msg)) {
      structuredClone(msg);
    }
  });
  constructor(readonly url: URL, _options?: unknown) {
    FakeWorker.all.push(this);
  }
  terminate(): void {}
  deliver(data: unknown, transfer: Transferable[] = []): void {
    const abTransfer = transfer.filter((t): t is ArrayBuffer => t instanceof ArrayBuffer);
    const cloned =
      abTransfer.length > 0
        ? structuredClone(data, { transfer: abTransfer })
        : structuredClone(data);
    this.onmessage?.({ data: cloned });
  }
}

/** A MessageChannel whose port1 records what the bridge forwards (Mode A). */
class FakeChannel {
  static last: FakeChannel | null = null;
  port1 = {
    onmessage: null as ((ev: { data: unknown }) => void) | null,
    postMessage: vi.fn((msg: unknown, transfer?: unknown) => {
      const abTransfer = Array.isArray(transfer)
        ? transfer.filter((t): t is ArrayBuffer => t instanceof ArrayBuffer)
        : [];
      if (abTransfer.length > 0) {
        structuredClone(msg, { transfer: abTransfer });
      } else {
        structuredClone(msg);
      }
    }),
    close: vi.fn(),
  };
  port2 = { close: vi.fn() };
  constructor() {
    FakeChannel.last = this;
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  FakeWorker.all = [];
  FakeChannel.last = null;
});

/** A non-empty `renderState` as the engine worker posts it. */
function wireState(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    entityCount: 1,
    transforms: new Float32Array(16).buffer,
    bounds: new Float32Array(4).buffer,
    renderMeta: new Uint32Array(2).buffer,
    texIndices: new Uint32Array(1).buffer,
    primParams: new Float32Array(8).buffer,
    entityIds: new Uint32Array([9]).buffer,
    listenerX: 0, listenerY: 0, listenerZ: 0,
    ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
    ...extra,
  };
}

/** A WASM module stand-in for Mode C: every column empty, `count` entities. */
function fakeWasmModule(count: number, sort?: { transparent: number; generation: number }): Record<string, unknown> {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const zero = () => 0;
  const m: Record<string, unknown> = {
    engine_init: () => {},
    engine_push_commands: () => {},
    engine_update: () => {},
    engine_tick_count: () => 1n,
    engine_gpu_entity_count: () => count,
    memory,
    engine_listener_x: zero, engine_listener_y: zero, engine_listener_z: zero,
    engine_dirty_count: zero, engine_dirty_ratio: zero,
    engine_staging_ptr: zero, engine_staging_u32_len: zero,
    engine_staging_indices_ptr: zero, engine_staging_indices_len: zero,
  };
  for (const col of ['transforms', 'bounds', 'prim_params']) {
    m[`engine_gpu_${col}_ptr`] = zero;
    m[`engine_gpu_${col}_f32_len`] = zero;
  }
  for (const col of ['render_meta', 'tex_indices', 'entity_ids']) {
    m[`engine_gpu_${col}_ptr`] = zero;
    m[`engine_gpu_${col}_len`] = zero;
  }
  if (sort) {
    m.engine_gpu_transparent_count = () => sort.transparent;
    m.engine_gpu_entity_ids_generation = () => sort.generation;
  }
  return m;
}

function fakeInitWasm(count: number, sort?: { transparent: number; generation: number }): InitializedWasm {
  const glue = fakeWasmModule(count, sort);
  return { glue, output: {} };
}

describe('Mode C bridge carries the transparent sort inputs', () => {
  it('reads both exports into the non-empty and the empty-world state', async () => {
    vi.stubGlobal('crossOriginIsolated', true);
    for (const count of [3, 0]) {
      const bridge = await createDirectBridge(async () => fakeInitWasm(count, { transparent: 2, generation: 17 }));
      bridge.tick(1 / 60);
      expect(bridge.latestRenderState?.entityCount).toBe(count);
      expect(bridge.latestRenderState?.transparentCount, `count ${count}`).toBe(2);
      expect(bridge.latestRenderState?.entityIdsGeneration, `count ${count}`).toBe(17);
    }
  });

  it('turns missing exports into NaN, never 0', async () => {
    vi.stubGlobal('crossOriginIsolated', true);
    for (const count of [3, 0]) {
      const bridge = await createDirectBridge(async () => fakeInitWasm(count));
      bridge.tick(1 / 60);
      expect(bridge.latestRenderState?.transparentCount, `count ${count}`).toBeNaN();
      expect(bridge.latestRenderState?.entityIdsGeneration, `count ${count}`).toBeNaN();
    }
  });
});

describe('Mode B bridge carries the transparent sort inputs', () => {
  it('copies them from the tick-done renderState', () => {
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('Worker', FakeWorker);
    const bridge = createWorkerBridge();
    FakeWorker.all[0].deliver({
      type: 'tick-done', seq: 1, tickCount: 1,
      renderState: wireState({ transparentCount: 7, entityIdsGeneration: 3 }),
    });
    expect(bridge.latestRenderState?.transparentCount).toBe(7);
    expect(bridge.latestRenderState?.entityIdsGeneration).toBe(3);
    bridge.destroy();
  });

  it('turns fields an older engine worker never sent into NaN', () => {
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('Worker', FakeWorker);
    const bridge = createWorkerBridge();
    FakeWorker.all[0].deliver({ type: 'tick-done', seq: 1, tickCount: 1, renderState: wireState({}) });
    expect(bridge.latestRenderState?.transparentCount).toBeNaN();
    expect(bridge.latestRenderState?.entityIdsGeneration).toBeNaN();
    bridge.destroy();
  });
});

describe('Mode A bridge carries the transparent sort inputs to both threads', () => {
  function setUpModeA() {
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('MessageChannel', FakeChannel);
    vi.stubGlobal('window', { devicePixelRatio: 1 });
    const canvas = {
      clientWidth: 800,
      clientHeight: 600,
      transferControlToOffscreen: () => ({}),
    } as unknown as HTMLCanvasElement;
    const bridge = createFullIsolationBridge(canvas);
    const ecs = FakeWorker.all.find((w) => w.url.href.includes('engine-worker'))!;
    return { bridge, ecs };
  }

  it('copies them for the main thread and forwards them to the render worker', () => {
    const { bridge, ecs } = setUpModeA();
    ecs.deliver({
      type: 'tick-done', seq: 1, tickCount: 1,
      renderState: wireState({ transparentCount: 5, entityIdsGeneration: 11 }),
    });
    expect(bridge.latestRenderState?.transparentCount).toBe(5);
    expect(bridge.latestRenderState?.entityIdsGeneration).toBe(11);
    // The render worker rebuilds its state from this object (toGPURenderState).
    const [message] = FakeChannel.last!.port1.postMessage.mock.calls[0] as [{ renderState: Record<string, unknown> }];
    expect(message.renderState.transparentCount).toBe(5);
    expect(message.renderState.entityIdsGeneration).toBe(11);
    bridge.destroy();
  });

  it('turns missing fields into NaN on the main thread', () => {
    const { bridge, ecs } = setUpModeA();
    ecs.deliver({ type: 'tick-done', seq: 1, tickCount: 1, renderState: wireState({}) });
    expect(bridge.latestRenderState?.transparentCount).toBeNaN();
    expect(bridge.latestRenderState?.entityIdsGeneration).toBeNaN();
    bridge.destroy();
  });
});

describe('Task 7 build options, ready features, error classes, and physicsConfig', () => {
  const physicsConfig = { unitsPerMeter: 100, gravity: { x: 1, y: -981 } };

  it('Mode B sends { build, physicsConfig }, sets wasmFeatures, and splits WasmBuildError from WorkerStartError', async () => {
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('Worker', FakeWorker);

    const b1 = createWorkerBridge({ build: 'physics', physicsConfig });
    const [initMsg] = FakeWorker.all[0].postMessage.mock.calls[0] as [Record<string, unknown>];
    expect(initMsg).toMatchObject({ type: 'init', build: 'physics', physicsConfig });
    const features = { physics2d: true, devTools: false, physicsDebug: false };
    FakeWorker.all[0].deliver({ type: 'ready', features });
    await b1.ready();
    expect(b1.wasmFeatures).toEqual(features);
    b1.destroy();

    const b2 = createWorkerBridge({ build: 'physics', physicsConfig });
    FakeWorker.all[1].deliver({
      type: 'error', stage: 'wasm-load', build: 'physics',
      specifier: '../wasm-physics/hyperion_core.wasm', npmScript: 'build:wasm:physics',
      error: 'missing',
    });
    await expect(b2.ready()).rejects.toBeInstanceOf(WasmBuildError);
    b2.destroy();

    const b3 = createWorkerBridge({ build: 'core', physicsConfig });
    FakeWorker.all[2].onerror?.({ message: 'script error' });
    await expect(b3.ready()).rejects.toBeInstanceOf(WorkerStartError);
    b3.destroy();
  });

  it('Mode A sends { build, physicsConfig }, sets wasmFeatures, and rejects both error classes', async () => {
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('MessageChannel', FakeChannel);
    vi.stubGlobal('window', { devicePixelRatio: 1 });
    const canvas = {
      clientWidth: 800, clientHeight: 600,
      transferControlToOffscreen: () => ({}),
    } as unknown as HTMLCanvasElement;

    const a1 = createFullIsolationBridge(canvas, { build: 'physics', physicsConfig });
    const ecs1 = FakeWorker.all.find((w) => w.url.href.includes('engine-worker'))!;
    const render1 = FakeWorker.all.find((w) => w.url.href.includes('render-worker'))!;
    const [initMsg] = ecs1.postMessage.mock.calls[0] as [Record<string, unknown>];
    expect(initMsg).toMatchObject({ type: 'init', build: 'physics', physicsConfig });
    const features = { physics2d: true, devTools: false, physicsDebug: false };
    ecs1.deliver({ type: 'ready', features });
    render1.deliver({ type: 'prepared' });
    render1.deliver({ type: 'ready' });
    await a1.ready();
    expect(a1.wasmFeatures).toEqual(features);
    a1.destroy();

    FakeWorker.all = [];
    const a2 = createFullIsolationBridge(canvas, { build: 'physics', physicsConfig });
    const ecs2 = FakeWorker.all.find((w) => w.url.href.includes('engine-worker'))!;
    ecs2.deliver({ type: 'error', stage: 'wasm-load', build: 'physics', error: '404' });
    await expect(a2.ready()).rejects.toBeInstanceOf(WasmBuildError);
    a2.destroy();

    FakeWorker.all = [];
    const a3 = createFullIsolationBridge(canvas, { build: 'core', physicsConfig });
    const render3 = FakeWorker.all.find((w) => w.url.href.includes('render-worker'))!;
    render3.onerror?.({ message: 'render crash' });
    await expect(a3.ready()).rejects.toBeInstanceOf(WorkerStartError);
    a3.destroy();
  });

  it('Mode C initializes once via loadWasm and applies physicsConfig after engine_init before ready', async () => {
    vi.stubGlobal('crossOriginIsolated', true);
    const order: string[] = [];
    const glue = fakeWasmModule(0);
    glue.engine_init = () => { order.push('init'); };
    glue.engine_physics_configure = vi.fn((_gx: number, _gy: number, _upm: number) => {
      order.push('configure');
      return true;
    });
    glue.engine_collision_events_count = () => 0;
    glue.engine_collision_events_ptr = () => 0;
    glue.engine_contact_force_events_count = () => 0;
    glue.engine_contact_force_events_ptr = () => 0;
    glue.engine_physics_raycast = (_a: number, _b: number, _c: number, _d: number, _e: number, _f: number, _g: number, _h: number) => -1;
    glue.engine_physics_raycast_result_ptr = () => 0;
    glue.engine_physics_overlap_aabb = (_a: number, _b: number, _c: number, _d: number, _e: number, _f: number, _g: number) => 0;
    glue.engine_physics_overlap_circle = (_a: number, _b: number, _c: number, _d: number, _e: number, _f: number) => 0;
    glue.engine_physics_overlap_results_ptr = () => 0;
    glue.engine_character_states_count = () => 0;
    glue.engine_character_states_ptr = () => 0;

    const loadWasm = vi.fn(async () => ({ glue, output: {} }));
    const bridge = await createDirectBridge(loadWasm, { build: 'physics', physicsConfig });
    expect(loadWasm).toHaveBeenCalledExactlyOnceWith('physics');
    expect(order).toEqual(['init', 'configure']);
    expect(glue.engine_physics_configure).toHaveBeenCalledExactlyOnceWith(1, -981, 100);
    expect(bridge.wasmFeatures?.physics2d).toBe(true);
    bridge.destroy();
  });

  it('Mode C captures physics frames via direct .memory export in both empty and non-empty count branches, and answers physicsQuery', async () => {
    const mem = new WebAssembly.Memory({ initial: 1 });
    const dv = new DataView(mem.buffer);
    let entityCount = 0;

    // 1 collision event at offset 512 (12 B): entityA=10, entityB=20, stopped=1, sensor=1, removed=1
    dv.setUint32(512, 10, true);
    dv.setUint32(516, 20, true);
    dv.setUint8(520, 1);
    dv.setUint8(521, 1);
    dv.setUint8(522, 1);
    // 1 character state at offset 640 (8 B): [entity=7, bits=3]
    dv.setUint32(640, 7, true);
    dv.setUint32(644, 3, true);
    // Raycast hit [toi, nx, ny] at offset 768
    dv.setFloat32(768, 4.5, true);
    dv.setFloat32(772, 0, true);
    dv.setFloat32(776, -1, true);

    const glue: Record<string, unknown> = {
      engine_init: () => {},
      engine_push_commands: () => {},
      engine_update: () => {},
      engine_gpu_entity_count: () => entityCount,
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
      engine_tick_count: () => 1n,
      memory: mem,
      engine_dirty_count: () => 0,
      engine_dirty_ratio: () => 0,
      engine_staging_ptr: () => 0,
      engine_staging_u32_len: () => 0,
      engine_staging_indices_ptr: () => 0,
      engine_staging_indices_len: () => 0,
      engine_physics_configure: (_gx: number, _gy: number, _upm: number) => true,
      engine_collision_events_count: () => 1,
      engine_collision_events_ptr: () => 512,
      engine_contact_force_events_count: () => 0,
      engine_contact_force_events_ptr: () => 0,
      engine_physics_raycast: (_a: number, _b: number, _c: number, _d: number, _e: number, _f: number, _g: number, _h: number) => 10,
      engine_physics_raycast_result_ptr: () => 768,
      engine_physics_overlap_aabb: (_a: number, _b: number, _c: number, _d: number, _e: number, _f: number, _g: number) => 0,
      engine_physics_overlap_circle: (_a: number, _b: number, _c: number, _d: number, _e: number, _f: number) => 0,
      engine_physics_overlap_results_ptr: () => 0,
      engine_character_states_count: () => 1,
      engine_character_states_ptr: () => 640,
    };

    vi.stubGlobal('crossOriginIsolated', true);
    const bridge = await createDirectBridge(async () => ({ glue, output: {} }), { build: 'physics' });

    // Empty world (count === 0) still captures physics frames.
    entityCount = 0;
    bridge.tick(1 / 60);
    // Non-empty world (count > 0) also captures physics frames, queued FIFO.
    entityCount = 2;
    bridge.tick(1 / 60);

    const frames = bridge.takePhysicsFrames!();
    expect(frames).toHaveLength(2);
    expect(new DataView(frames[0].collisions).getUint32(0, true)).toBe(10);
    expect(new Uint32Array(frames[1].characters)).toEqual(new Uint32Array([7, 3]));
    expect(bridge.takePhysicsFrames!()).toEqual([]);

    const qRes = await bridge.physicsQuery!({
      type: 'raycast',
      ox: 0, oy: 0, dx: 1, dy: 0, maxToi: 20,
    });
    expect(qRes).toEqual({
      ok: true,
      type: 'raycast',
      hit: { entityId: 10, toi: 4.5, normalX: 0, normalY: -1 },
    });

    bridge.destroy();
  });

  it('Mode C plain core glue does not throw on tick, takePhysicsFrames, or physicsQuery', async () => {
    vi.stubGlobal('crossOriginIsolated', true);
    const coreBridge = await createDirectBridge(async () => fakeInitWasm(0));
    expect(coreBridge.wasmFeatures?.physics2d).toBe(false);
    expect(() => coreBridge.tick(1 / 60)).not.toThrow();
    expect(coreBridge.takePhysicsFrames?.() ?? []).toEqual([]);
    const qRes = await coreBridge.physicsQuery!({
      type: 'raycast',
      ox: 0, oy: 0, dx: 1, dy: 0, maxToi: 10,
    });
    expect(qRes.ok).toBe(false);
    if (!qRes.ok) {
      expect(qRes.error).toMatch(/core.*physics: '2d'/);
    }
    expect(EMPTY_PHYSICS_FRAME.collisions.byteLength).toBe(0);
    coreBridge.destroy();
  });

  it('Task 9 Mode B & A: tick messages carry post-flush head so a lagging worker reads only each tick\'s commands', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('MessageChannel', FakeChannel);
    vi.stubGlobal('crossOriginIsolated', true);

    const bridgeB = createWorkerBridge();
    const wB = FakeWorker.all.at(-1)!;
    const initB = wB.postMessage.mock.calls[0][0] as { type: string; commandBuffer: SharedArrayBuffer };
    wB.deliver({ type: 'ready', features: { physics2d: false, devTools: false, physicsDebug: false } });
    await bridgeB.ready();

    // Flush tick 1 (entity 10) and tick 2 (entity 20) BEFORE worker processes tick 1.
    bridgeB.commandBuffer.spawnEntity(10);
    bridgeB.tick(1 / 60);
    const tick1Msg = wB.postMessage.mock.calls.at(-1)![0] as { type: string; seq: number; head?: number };
    expect(tick1Msg.head).toBeTypeOf('number');
    expect(tick1Msg.head!).toBeGreaterThan(0);

    bridgeB.commandBuffer.spawnEntity(20);
    bridgeB.tick(1 / 60);
    const tick2Msg = wB.postMessage.mock.calls.at(-1)![0] as { type: string; seq: number; head?: number };
    expect(tick2Msg.head!).toBeGreaterThan(tick1Msg.head!);

    // Lagging worker drains tick 1 up to tick1Msg.head, then tick 2 up to tick2Msg.head:
    const bytes1 = extractUnread(initB.commandBuffer, tick1Msg.head).bytes;
    expect(bytes1.length).toBe(6);
    expect(new DataView(bytes1.buffer, bytes1.byteOffset).getUint32(1, true)).toBe(10);

    const bytes2 = extractUnread(initB.commandBuffer, tick2Msg.head).bytes;
    expect(bytes2.length).toBe(6);
    expect(new DataView(bytes2.buffer, bytes2.byteOffset).getUint32(1, true)).toBe(20);
    bridgeB.destroy();

    // Mode A also stamps post-flush head on tick messages.
    const canvas = { clientWidth: 100, clientHeight: 100, transferControlToOffscreen: () => ({}) } as unknown as HTMLCanvasElement;
    vi.stubGlobal('window', { devicePixelRatio: 1 });
    const bridgeA = createFullIsolationBridge(canvas);
    const ecsWorker = FakeWorker.all[FakeWorker.all.length - 2];
    const renderWorker = FakeWorker.all[FakeWorker.all.length - 1];
    ecsWorker.deliver({ type: 'ready', features: { physics2d: false, devTools: false, physicsDebug: false } });
    renderWorker.deliver({ type: 'prepared' });
    renderWorker.deliver({ type: 'ready' });
    await bridgeA.ready();

    bridgeA.commandBuffer.spawnEntity(33);
    bridgeA.tick(1 / 60);
    const tickA = ecsWorker.postMessage.mock.calls.at(-1)![0] as { type: string; head?: number };
    expect(tickA.head).toBe(6);
    bridgeA.destroy();
  });

  it('Task 9 Mode C: reads up to post-flush head on each tick', async () => {
    vi.stubGlobal('crossOriginIsolated', true);
    const pushed: number[] = [];
    const base = fakeInitWasm(0);
    const glue = {
      ...base.glue,
      engine_push_commands: (bytes: Uint8Array) => {
        for (let off = 0; off + 6 <= bytes.length; off += 6) {
          pushed.push(new DataView(bytes.buffer, bytes.byteOffset + off).getUint32(1, true));
        }
      },
    };
    const bridge = await createDirectBridge(async () => ({ glue, output: base.output }));
    bridge.commandBuffer.spawnEntity(41);
    bridge.tick(1 / 60);
    bridge.commandBuffer.spawnEntity(42);
    bridge.tick(1 / 60);
    expect(pushed).toEqual([41, 42]);
    bridge.destroy();
  });
});

describe('Task 10 Mode B & A worker protocol', () => {
  const physicsFeatures = { physics2d: true, devTools: false, physicsDebug: false };

  function makeCollisionArrayBuffer(entityA: number, entityB: number, removed = 0): ArrayBuffer {
    const buf = new ArrayBuffer(12);
    const dv = new DataView(buf);
    dv.setUint32(0, entityA, true);
    dv.setUint32(4, entityB, true);
    dv.setUint8(8, 1); // stopped
    dv.setUint8(9, 1); // sensor
    dv.setUint8(10, removed);
    return buf;
  }

  it('Mode B: two tick-done messages queue physics frames FIFO, fill omitted physics with EMPTY_PHYSICS_FRAME, and ack before dispatch', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('crossOriginIsolated', true);

    const bridge = createWorkerBridge({ build: 'physics' });
    const w = FakeWorker.all.at(-1)!;
    w.deliver({ type: 'ready', features: physicsFeatures });
    await bridge.ready();

    bridge.tick(1 / 60);
    bridge.tick(1 / 60);
    const col1 = makeCollisionArrayBuffer(10, 20, 0);
    const col2 = makeCollisionArrayBuffer(30, 40, 1);

    // Two tick-done messages before takePhysicsFrames(): BOTH must be kept FIFO,
    // while renderState stays latest-wins (seq 2).
    w.deliver(
      {
        type: 'tick-done',
        dt: 1 / 60,
        seq: 1,
        tickCount: 1,
        renderState: wireState({ transparentCount: 1 }),
        physics: { collisions: col1, contactForces: new ArrayBuffer(0), characters: new ArrayBuffer(0) },
      },
      [col1],
    );
    w.deliver(
      {
        type: 'tick-done',
        dt: 1 / 60,
        seq: 2,
        tickCount: 2,
        renderState: wireState({ transparentCount: 5 }),
        physics: { collisions: col2, contactForces: new ArrayBuffer(0), characters: new ArrayBuffer(0) },
      },
      [col2],
    );
    // Third tick-done on physics build with omitted physics pushes EMPTY_PHYSICS_FRAME
    w.deliver({
      type: 'tick-done',
      dt: 1 / 60,
      seq: 3,
      tickCount: 3,
      renderState: { entityCount: 0, listenerX: 0, listenerY: 0, listenerZ: 0, ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0, transparentCount: NaN, entityIdsGeneration: NaN },
    });

    expect(bridge.processed).toEqual({ seq: 3, tickCount: 3 });
    expect(bridge.latestRenderState?.entityCount).toBe(0);

    const frames = bridge.takePhysicsFrames!();
    expect(frames).toHaveLength(3);
    expect(new DataView(frames[0].collisions).getUint32(0, true)).toBe(10);
    expect(new DataView(frames[1].collisions).getUint32(0, true)).toBe(30);
    expect(frames[2].collisions.byteLength).toBe(0);
    expect(bridge.takePhysicsFrames!()).toEqual([]);

    bridge.destroy();
  });

  it('Mode A (P17): empty-world physics frames reach takePhysicsFrames, empty renderState forwards with empty transfer list, and render-worker forwards never carry physics or frame buffers', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('MessageChannel', FakeChannel);
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('window', { devicePixelRatio: 1 });

    const canvas = { clientWidth: 100, clientHeight: 100, transferControlToOffscreen: () => ({}) } as unknown as HTMLCanvasElement;
    const bridge = createFullIsolationBridge(canvas, { build: 'physics' });
    const ecsWorker = FakeWorker.all[FakeWorker.all.length - 2];
    const renderWorker = FakeWorker.all[FakeWorker.all.length - 1];
    ecsWorker.deliver({ type: 'ready', features: physicsFeatures });
    renderWorker.deliver({ type: 'prepared' });
    renderWorker.deliver({ type: 'ready' });
    await bridge.ready();

    // Non-empty tick with physics frame: forwarded to render worker WITHOUT physics field or buffers.
    const colNonEmpty = makeCollisionArrayBuffer(1, 2, 0);
    const charNonEmpty = new Uint32Array([7, 1]).buffer;
    const rsNonEmpty = wireState({});
    ecsWorker.deliver(
      {
        type: 'tick-done',
        dt: 1 / 60,
        seq: 1,
        tickCount: 1,
        renderState: rsNonEmpty,
        physics: { collisions: colNonEmpty, contactForces: new ArrayBuffer(0), characters: charNonEmpty },
      },
      [colNonEmpty, charNonEmpty],
    );

    const fwdCalls = FakeChannel.last!.port1.postMessage.mock.calls;
    expect(fwdCalls).toHaveLength(1);
    const [fwdMsg, fwdTransfer] = fwdCalls[0] as [Record<string, unknown>, Transferable[]];
    expect('physics' in fwdMsg).toBe(false);
    expect('physics' in (fwdMsg.renderState as Record<string, unknown>)).toBe(false);

    // Empty-world tick (entityCount: 0) with physics frame: MUST now forward renderState (with empty transfer list)
    // AND STILL reach takePhysicsFrames, never carrying physics or PhysicsFrame buffers to render worker!
    const colEmpty = makeCollisionArrayBuffer(5, 6, 1);
    ecsWorker.deliver(
      {
        type: 'tick-done',
        dt: 1 / 60,
        seq: 2,
        tickCount: 2,
        renderState: { entityCount: 0, listenerX: 0, listenerY: 0, listenerZ: 0, ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0, transparentCount: NaN, entityIdsGeneration: NaN },
        physics: { collisions: colEmpty, contactForces: new ArrayBuffer(0), characters: new ArrayBuffer(0) },
      },
      [colEmpty],
    );

    expect(FakeChannel.last!.port1.postMessage).toHaveBeenCalledTimes(2);
    const [emptyFwdMsg, emptyFwdTransfer] = fwdCalls[1] as [{ renderState: { entityCount: number } }, unknown[]];
    expect(emptyFwdMsg.renderState.entityCount).toBe(0);
    expect('physics' in emptyFwdMsg).toBe(false);
    expect('physics' in (emptyFwdMsg.renderState as unknown as Record<string, unknown>)).toBe(false);
    expect(emptyFwdTransfer).toEqual([]);
    expect(bridge.latestRenderState?.entityCount).toBe(0);

    const frames = bridge.takePhysicsFrames!();
    expect(frames).toHaveLength(2);
    expect(new DataView(frames[0].collisions).getUint32(0, true)).toBe(1);
    expect(new Uint32Array(frames[0].characters)).toEqual(new Uint32Array([7, 1]));
    expect(fwdTransfer).not.toContain(frames[0].collisions);
    expect(fwdTransfer).not.toContain(frames[0].characters);
    expect(new DataView(frames[1].collisions).getUint32(0, true)).toBe(5);

    bridge.destroy();
  });

  it('Mode B & A query batching: pre-tick queries flush in one batch ahead of tick; paused queries flush on microtask', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('crossOriginIsolated', true);

    const bridge = createWorkerBridge({ build: 'physics' });
    const w = FakeWorker.all.at(-1)!;
    w.deliver({ type: 'ready', features: physicsFeatures });
    await bridge.ready();

    // Two queries before tick() -> one physics-query message ahead of tick message.
    const p1 = bridge.physicsQuery!({ type: 'raycast', ox: 0, oy: 0, dx: 1, dy: 0, maxToi: 10 });
    const p2 = bridge.physicsQuery!({ type: 'circle', cx: 1, cy: 2, radius: 3 });
    bridge.tick(1 / 60);

    const sentTypes = w.postMessage.mock.calls.map((c) => (c[0] as { type: string }).type);
    expect(sentTypes).toEqual(['init', 'physics-query', 'tick']);
    const queryMsg = w.postMessage.mock.calls[1][0] as { type: string; batch: Array<{ id: number; query: unknown }> };
    expect(queryMsg.batch).toHaveLength(2);

    w.deliver({
      type: 'physics-query-result',
      results: [
        { id: queryMsg.batch[0].id, response: { ok: true, type: 'raycast', hit: null } },
        { id: queryMsg.batch[1].id, response: { ok: true, type: 'circle', entities: [8, 9] } },
      ],
    });
    await expect(p1).resolves.toEqual({ ok: true, type: 'raycast', hit: null });
    await expect(p2).resolves.toEqual({ ok: true, type: 'circle', entities: [8, 9] });

    // Paused query (no tick call) flushes via microtask.
    const pPaused = bridge.physicsQuery!({ type: 'aabb', minX: 0, minY: 0, maxX: 1, maxY: 1 });
    await Promise.resolve();
    const pausedCall = w.postMessage.mock.calls.at(-1)![0] as { type: string; batch: Array<{ id: number }> };
    expect(pausedCall.type).toBe('physics-query');
    w.deliver({
      type: 'physics-query-result',
      results: [{ id: pausedCall.batch[0].id, response: { ok: true, type: 'aabb', entities: [42] } }],
    });
    await expect(pPaused).resolves.toEqual({ ok: true, type: 'aabb', entities: [42] });

    bridge.destroy();
  });

  it('Mode B & A close policies: destroy rejects queries with AbortError and resolves state-hash with null; post-ready fail rejects queries with Error and resolves state-hash with null', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('MessageChannel', FakeChannel);
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('window', { devicePixelRatio: 1 });

    // Destroy policy on Mode B
    const b1 = createWorkerBridge({ build: 'physics' });
    const w1 = FakeWorker.all.at(-1)!;
    w1.deliver({ type: 'ready', features: physicsFeatures });
    await b1.ready();
    const qDestroy = b1.physicsQuery!({ type: 'raycast', ox: 0, oy: 0, dx: 1, dy: 0, maxToi: 10 });
    const hDestroy = b1.getStateHash!();
    b1.destroy();
    await expect(qDestroy).rejects.toSatisfy(
      (e: unknown) => e instanceof DOMException && e.name === 'AbortError',
    );
    await expect(hDestroy).resolves.toBeNull();

    // Fail-after-ready policy on Mode A (ecsWorker onerror)
    const canvas = { clientWidth: 100, clientHeight: 100, transferControlToOffscreen: () => ({}) } as unknown as HTMLCanvasElement;
    const bA = createFullIsolationBridge(canvas, { build: 'physics' });
    const ecsW = FakeWorker.all[FakeWorker.all.length - 2];
    const rndW = FakeWorker.all[FakeWorker.all.length - 1];
    ecsW.deliver({ type: 'ready', features: physicsFeatures });
    rndW.deliver({ type: 'prepared' });
    rndW.deliver({ type: 'ready' });
    await bA.ready();

    const qFail = bA.physicsQuery!({ type: 'circle', cx: 0, cy: 0, radius: 5 });
    const hFail = bA.getStateHash!();
    ecsW.onerror?.({ message: 'worker died' });
    await expect(qFail).rejects.toThrow(/worker died/);
    await expect(hFail).resolves.toBeNull();
    bA.destroy();
  });

  it('Mode C throws when engine_physics_configure returns false; Mode B & A settle missing query batch entries instead of leaking', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('MessageChannel', FakeChannel);
    vi.stubGlobal('crossOriginIsolated', false);
    vi.stubGlobal('window', { devicePixelRatio: 1 });

    const { glue } = (() => {
      const mem = new WebAssembly.Memory({ initial: 1 });
      return {
        glue: {
          engine_init: () => {},
          engine_push_commands: () => {},
          engine_update: () => {},
          engine_gpu_entity_count: () => 0,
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
          engine_tick_count: () => 0n,
          memory: mem,
          engine_dirty_count: () => 0,
          engine_dirty_ratio: () => 0,
          engine_staging_ptr: () => 0,
          engine_staging_u32_len: () => 0,
          engine_staging_indices_ptr: () => 0,
          engine_staging_indices_len: () => 0,
          engine_physics_configure: (_gx: number, _gy: number, _upm: number) => false,
          engine_collision_events_count: () => 0,
          engine_collision_events_ptr: () => 0,
          engine_contact_force_events_count: () => 0,
          engine_contact_force_events_ptr: () => 0,
          engine_physics_raycast: (_a: number, _b: number, _c: number, _d: number, _e: number, _f: number, _g: number, _h: number) => -1,
          engine_physics_raycast_result_ptr: () => 0,
          engine_physics_overlap_aabb: (_a: number, _b: number, _c: number, _d: number, _e: number, _f: number, _g: number) => 0,
          engine_physics_overlap_circle: (_a: number, _b: number, _c: number, _d: number, _e: number, _f: number) => 0,
          engine_physics_overlap_results_ptr: () => 0,
          engine_character_states_count: () => 0,
          engine_character_states_ptr: () => 0,
        },
      };
    })();

    await expect(
      createDirectBridge(async () => ({ glue, output: {} }), {
        build: 'physics',
        physicsConfig: { gravity: { x: 0, y: -9.81 }, unitsPerMeter: 1 },
      }),
    ).rejects.toThrow(/configure/i);

    vi.stubGlobal('crossOriginIsolated', true);

    // Mode B partial / undefined batch reply settles missing IDs instead of hanging.
    const b = createWorkerBridge({ build: 'physics' });
    const w = FakeWorker.all.at(-1)!;
    w.deliver({ type: 'ready', features: physicsFeatures });
    await b.ready();

    const q1 = b.physicsQuery!({ type: 'raycast', ox: 0, oy: 0, dx: 1, dy: 0, maxToi: 5 });
    const q2 = b.physicsQuery!({ type: 'circle', cx: 0, cy: 0, radius: 1 });
    b.tick(1 / 60);
    const queryCall = w.postMessage.mock.calls.find((c) => (c[0] as { type: string }).type === 'physics-query')!;
    const queryMsg = queryCall[0] as { type: string; batch: Array<{ id: number }> };
    expect(queryMsg.batch).toHaveLength(2);
    w.deliver({
      type: 'physics-query-result',
      results: [{ id: queryMsg.batch[0].id, response: { ok: true, type: 'raycast', hit: null } }],
    });

    await expect(q1).resolves.toEqual({ ok: true, type: 'raycast', hit: null });
    await expect(q2).resolves.toEqual({
      ok: false,
      error: expect.stringMatching(/Missing physics query result/i),
    });

    // Mode A undefined results also settles the batch entry.
    const canvas = { clientWidth: 100, clientHeight: 100, transferControlToOffscreen: () => ({}) } as unknown as HTMLCanvasElement;
    const bA = createFullIsolationBridge(canvas, { build: 'physics' });
    const ecsW = FakeWorker.all[FakeWorker.all.length - 2];
    const rndW = FakeWorker.all[FakeWorker.all.length - 1];
    ecsW.deliver({ type: 'ready', features: physicsFeatures });
    rndW.deliver({ type: 'prepared' });
    rndW.deliver({ type: 'ready' });
    await bA.ready();

    const qA = bA.physicsQuery!({ type: 'aabb', minX: 0, minY: 0, maxX: 1, maxY: 1 });
    bA.tick(1 / 60);
    ecsW.deliver({ type: 'physics-query-result', results: undefined });
    await expect(qA).resolves.toEqual({
      ok: false,
      error: expect.stringMatching(/Missing physics query result/i),
    });

    b.destroy();
    bA.destroy();
  });
});

describe('Mode A Step 10: empty world, device-lost forwarding, and P16 two-phase canvas transfer', () => {
  function createMockCanvas(transferImpl?: () => unknown) {
    const transferControlToOffscreen = vi.fn(transferImpl ?? (() => ({})));
    const canvas = {
      clientWidth: 640,
      clientHeight: 360,
      transferControlToOffscreen,
    } as unknown as HTMLCanvasElement;
    return { canvas, transferControlToOffscreen };
  }

  it('forwards empty-world renderState after non-empty frames and resets main-thread latestRenderState', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('MessageChannel', FakeChannel);
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('window', { devicePixelRatio: 2 });

    const { canvas } = createMockCanvas();
    const bridge = createFullIsolationBridge(canvas);
    const ecs = FakeWorker.all.find((w) => w.url.href.includes('engine-worker'))!;
    const render = FakeWorker.all.find((w) => w.url.href.includes('render-worker'))!;

    ecs.deliver({ type: 'ready', features: { physics2d: false, devTools: false, physicsDebug: false } });
    render.deliver({ type: 'prepared' });
    render.deliver({ type: 'ready' });
    await bridge.ready();

    const rs1 = wireState({ entityCount: 3, lightingBackend: 1, ambientIntensity: 0.7, transparentCount: 1, entityIdsGeneration: 4 });
    rs1.physicsDebugLines = new Float32Array([1, 2, 3, 4]).buffer;
    ecs.deliver({
      type: 'tick-done',
      seq: 1,
      tickCount: 1,
      renderState: rs1,
    });
    expect(bridge.latestRenderState?.entityCount).toBe(3);
    expect(bridge.latestRenderState?.transforms).toHaveLength(16);
    expect(bridge.latestRenderState?.bounds).toHaveLength(4);
    expect(bridge.latestRenderState?.renderMeta).toHaveLength(2);
    expect(bridge.latestRenderState?.texIndices).toHaveLength(1);
    expect(bridge.latestRenderState?.primParams).toHaveLength(8);
    expect(bridge.latestRenderState?.entityIds).toHaveLength(1);
    expect(bridge.latestRenderState?.physicsDebugLines).toHaveLength(4);
    const [, firstTransfer] = FakeChannel.last!.port1.postMessage.mock.calls[0] as [unknown, Transferable[]];
    expect(firstTransfer).toHaveLength(7);

    ecs.deliver({
      type: 'tick-done',
      seq: 2,
      tickCount: 2,
      renderState: {
        entityCount: 0,
        listenerX: 9, listenerY: 8, listenerZ: 7,
        ambientR: 0.2, ambientG: 0.3, ambientB: 0.4, ambientIntensity: 0.5, lightingBackend: 0,
        transparentCount: 0, entityIdsGeneration: 5,
      },
    });

    expect(bridge.latestRenderState).toMatchObject({
      entityCount: 0,
      listenerX: 9,
      listenerY: 8,
      listenerZ: 7,
      ambientIntensity: 0.5,
      lightingBackend: 0,
      transparentCount: 0,
      entityIdsGeneration: 5,
    });
    expect(bridge.latestRenderState?.transforms).toHaveLength(0);
    expect(bridge.latestRenderState?.bounds).toHaveLength(0);
    expect(bridge.latestRenderState?.renderMeta).toHaveLength(0);
    expect(bridge.latestRenderState?.texIndices).toHaveLength(0);
    expect(bridge.latestRenderState?.primParams).toHaveLength(0);
    expect(bridge.latestRenderState?.entityIds).toHaveLength(0);
    expect(bridge.latestRenderState?.physicsDebugLines).toBeNull();
    expect(FakeChannel.last!.port1.postMessage).toHaveBeenCalledTimes(2);
    const [emptyMsg, emptyTransfer] = FakeChannel.last!.port1.postMessage.mock.calls[1] as [
      { renderState: { entityCount: number } },
      Transferable[],
    ];
    expect(emptyMsg.renderState.entityCount).toBe(0);
    expect(emptyTransfer).toEqual([]);

    // resize & setLightingQuality forward to renderWorker cleanly
    bridge.resize?.(1024, 576);
    bridge.setLightingQuality?.({
      bufferScale: 0.5,
      sdfOversize: 1.1,
      shadowSteps: 16,
      cascades: 4,
      deterministic: false,
    });
    expect(render.postMessage).toHaveBeenCalledWith({ type: 'resize', width: 1024, height: 576 });
    expect(render.postMessage).toHaveBeenCalledWith({
      type: 'lighting-quality',
      quality: { bufferScale: 0.5, sdfOversize: 1.1, shadowSteps: 16, cascades: 4, deterministic: false },
    });

    bridge.destroy();
  });

  it('forwards render-worker device-lost to options.onDeviceLost and ignores late events after destroy()', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('MessageChannel', FakeChannel);
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('window', { devicePixelRatio: 1 });

    const { canvas } = createMockCanvas();
    const onDeviceLost = vi.fn();
    const bridge = createFullIsolationBridge(canvas, { onDeviceLost });
    const ecs = FakeWorker.all.find((w) => w.url.href.includes('engine-worker'))!;
    const render = FakeWorker.all.find((w) => w.url.href.includes('render-worker'))!;

    ecs.deliver({ type: 'ready', features: { physics2d: false, devTools: false, physicsDebug: false } });
    render.deliver({ type: 'prepared' });
    render.deliver({ type: 'ready' });
    await bridge.ready();

    render.deliver({ type: 'device-lost', reason: 'gpu crashed' });
    expect(onDeviceLost).toHaveBeenCalledTimes(1);
    expect(onDeviceLost).toHaveBeenCalledWith('gpu crashed');

    bridge.destroy();
    render.deliver({ type: 'device-lost', reason: 'late' });
    expect(onDeviceLost).toHaveBeenCalledTimes(1);
    expect(FakeChannel.last!.port1.close).toHaveBeenCalledTimes(1);
  });

  it('P16 Phase 1: pre-transfer failures (WasmBuildError, ecsWorker error, renderWorker prepare error) never call transferControlToOffscreen', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('MessageChannel', FakeChannel);
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('window', { devicePixelRatio: 1 });

    const c1 = createMockCanvas();
    const b1 = createFullIsolationBridge(c1.canvas, { build: 'physics' });
    const ecs1 = FakeWorker.all.find((w) => w.url.href.includes('engine-worker'))!;
    const rnd1 = FakeWorker.all.find((w) => w.url.href.includes('render-worker'))!;
    expect((rnd1.postMessage.mock.calls[0][0] as { type: string }).type).toBe('prepare');
    ecs1.deliver({ type: 'error', stage: 'wasm-load', build: 'physics', error: '404' });
    await expect(b1.ready()).rejects.toBeInstanceOf(WasmBuildError);
    expect(c1.transferControlToOffscreen).not.toHaveBeenCalled();
    b1.destroy();

    FakeWorker.all = [];
    const c2 = createMockCanvas();
    const b2 = createFullIsolationBridge(c2.canvas);
    const rnd2 = FakeWorker.all.find((w) => w.url.href.includes('render-worker'))!;
    rnd2.deliver({ type: 'error', error: 'No WebGPU adapter' });
    const err2 = await b2.ready().catch((e) => e);
    expect(err2).toBeInstanceOf(WorkerStartError);
    expect((err2 as WorkerStartError).canvasTransferred).toBe(false);
    expect(c2.transferControlToOffscreen).not.toHaveBeenCalled();
    b2.destroy();

    FakeWorker.all = [];
    const c3 = createMockCanvas(() => {
      throw new DOMException('InvalidStateError');
    });
    const b3 = createFullIsolationBridge(c3.canvas);
    const ecs3 = FakeWorker.all.find((w) => w.url.href.includes('engine-worker'))!;
    const rnd3 = FakeWorker.all.find((w) => w.url.href.includes('render-worker'))!;
    ecs3.deliver({ type: 'ready', features: { physics2d: false, devTools: false, physicsDebug: false } });
    rnd3.deliver({ type: 'prepared' });
    const err3 = await b3.ready().catch((e) => e);
    expect(err3).toBeInstanceOf(WorkerStartError);
    expect((err3 as WorkerStartError).canvasTransferred).toBe(false);
    b3.destroy();
  });

  it('P16 Phase 2: transfers OffscreenCanvas only after both ecsReady and renderPrepared, and sets canvasTransferred=true on post-transfer failure', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('MessageChannel', FakeChannel);
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('window', { devicePixelRatio: 2 });

    const offscreen = { id: 'offscreen' };
    const { canvas, transferControlToOffscreen } = createMockCanvas(() => offscreen);
    const bridge = createFullIsolationBridge(canvas);
    const ecs = FakeWorker.all.find((w) => w.url.href.includes('engine-worker'))!;
    const render = FakeWorker.all.find((w) => w.url.href.includes('render-worker'))!;

    render.deliver({ type: 'prepared' });
    expect(transferControlToOffscreen).not.toHaveBeenCalled();

    ecs.deliver({ type: 'ready', features: { physics2d: false, devTools: false, physicsDebug: false } });
    expect(transferControlToOffscreen).toHaveBeenCalledTimes(1);
    const attachCall = render.postMessage.mock.calls.find(
      (c) => (c[0] as { type: string }).type === 'attach-canvas',
    );
    expect(attachCall).toBeDefined();
    expect(attachCall![0]).toMatchObject({
      type: 'attach-canvas',
      canvas: offscreen,
      width: 1280,
      height: 720,
    });
    expect(attachCall![1]).toEqual([offscreen, FakeChannel.last!.port2]);

    render.deliver({ type: 'error', error: 'context configure failed' });
    const err = await bridge.ready().catch((e) => e);
    expect(err).toBeInstanceOf(WorkerStartError);
    expect((err as WorkerStartError).canvasTransferred).toBe(true);
    bridge.destroy();
  });

  it('P16 abort guard prevents transferControlToOffscreen after pre-transfer failure or destroy(), and sets canvasTransferred=true on post-transfer ECS/postMessage failures', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('MessageChannel', FakeChannel);
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('window', { devicePixelRatio: 1 });

    // Case 1: first worker fails in Phase 1 -> second worker becoming ready afterwards must NOT transfer canvas.
    const c1 = createMockCanvas();
    const b1 = createFullIsolationBridge(c1.canvas);
    const ecs1 = FakeWorker.all.find((w) => w.url.href.includes('engine-worker'))!;
    const rnd1 = FakeWorker.all.find((w) => w.url.href.includes('render-worker'))!;
    rnd1.deliver({ type: 'error', error: 'No adapter' });
    await expect(b1.ready()).rejects.toThrow();
    ecs1.deliver({ type: 'ready', features: { physics2d: false, devTools: false, physicsDebug: false } });
    expect(c1.transferControlToOffscreen).not.toHaveBeenCalled();
    b1.destroy();

    // Case 2: destroy() before Phase 2 -> later ready/prepared must NOT transfer canvas.
    FakeWorker.all = [];
    const c2 = createMockCanvas();
    const b2 = createFullIsolationBridge(c2.canvas);
    const ecs2 = FakeWorker.all.find((w) => w.url.href.includes('engine-worker'))!;
    const rnd2 = FakeWorker.all.find((w) => w.url.href.includes('render-worker'))!;
    b2.destroy();
    ecs2.deliver({ type: 'ready', features: { physics2d: false, devTools: false, physicsDebug: false } });
    rnd2.deliver({ type: 'prepared' });
    expect(c2.transferControlToOffscreen).not.toHaveBeenCalled();

    // Case 3: post-transfer ECS non-wasm error preserves canvasTransferred=true.
    FakeWorker.all = [];
    const c3 = createMockCanvas();
    const b3 = createFullIsolationBridge(c3.canvas);
    const ecs3 = FakeWorker.all.find((w) => w.url.href.includes('engine-worker'))!;
    const rnd3 = FakeWorker.all.find((w) => w.url.href.includes('render-worker'))!;
    ecs3.deliver({ type: 'ready', features: { physics2d: false, devTools: false, physicsDebug: false } });
    rnd3.deliver({ type: 'prepared' });
    ecs3.deliver({ type: 'error', error: 'late ecs crash' });
    const err3 = await b3.ready().catch((e) => e);
    expect(err3).toBeInstanceOf(WorkerStartError);
    expect((err3 as WorkerStartError).canvasTransferred).toBe(true);
    b3.destroy();

    // Case 4: attach-canvas postMessage throws synchronously -> canvasTransferred=true.
    FakeWorker.all = [];
    const c4 = createMockCanvas();
    const b4 = createFullIsolationBridge(c4.canvas);
    const ecs4 = FakeWorker.all.find((w) => w.url.href.includes('engine-worker'))!;
    const rnd4 = FakeWorker.all.find((w) => w.url.href.includes('render-worker'))!;
    rnd4.postMessage.mockImplementation((msg: unknown) => {
      if ((msg as { type?: string }).type === 'attach-canvas') {
        throw new Error('DataCloneError');
      }
    });
    ecs4.deliver({ type: 'ready', features: { physics2d: false, devTools: false, physicsDebug: false } });
    rnd4.deliver({ type: 'prepared' });
    const err4 = await b4.ready().catch((e) => e);
    expect(err4).toBeInstanceOf(WorkerStartError);
    expect((err4 as WorkerStartError).canvasTransferred).toBe(true);
    b4.destroy();
  });

  it('Mode A rejects physics build without physics2d BEFORE transferring canvas, settles destroy() before ready(), and ignores post-destroy ecsWorker messages (L2-1, L2-3, L2-4)', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('MessageChannel', FakeChannel);
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('window', { devicePixelRatio: 2 });
    FakeWorker.all = [];
    const { canvas, transferControlToOffscreen } = createMockCanvas();
    const b1 = createFullIsolationBridge(canvas, { build: 'physics' });
    const ecs1 = FakeWorker.all.find((w) => w.url.href.includes('engine-worker'))!;
    const rnd1 = FakeWorker.all.find((w) => w.url.href.includes('render-worker'))!;
    rnd1.deliver({ type: 'prepared' });
    // Even if ecsWorker posts 'ready' with physics2d: false, Mode A must NOT transfer canvas
    ecs1.deliver({ type: 'ready', features: { physics2d: false, devTools: false, physicsDebug: false } });
    const err1 = await b1.ready().catch((e) => e);
    expect(err1).toBeInstanceOf(WasmBuildError);
    expect((err1 as WasmBuildError).reason).toBe('missing-feature');
    expect(transferControlToOffscreen).not.toHaveBeenCalled();
    b1.destroy();

    // L2-3: destroy() before ready() settles ready() in both Mode A and Mode B
    FakeWorker.all = [];
    const cA = createMockCanvas();
    const bA = createFullIsolationBridge(cA.canvas);
    const pA = bA.ready();
    bA.destroy();
    await expect(pA).rejects.toThrow();
    // L2-4: post-destroy ecsWorker message must not update latestRenderState or throw
    const ecsA = FakeWorker.all.find((w) => w.url.href.includes('engine-worker'))!;
    ecsA.deliver({ type: 'tick-done', seq: 1, tickCount: 1, dt: 1 / 60, renderState: { entityCount: 1 } });
    expect(bA.latestRenderState).toBeNull();

    FakeWorker.all = [];
    const bB = createWorkerBridge();
    const pB = bB.ready();
    bB.destroy();
    await expect(pB).rejects.toThrow();
  });

  it('wires commandBufferSize, backpressure, onOverflow across A/B/C and scatterThreshold in Mode A attach-canvas (P5)', async () => {
    vi.stubGlobal('crossOriginIsolated', true);
    const onOverflowC = vi.fn();
    const bC = await createDirectBridge(async () => fakeInitWasm(0), {
      commandBufferSize: 128,
      backpressure: 'drop',
      onOverflow: onOverflowC,
    });
    expect(bC.commandBuffer.ringBufferCapacity).toBe(128);
    expect(bC.commandBuffer.backpressureMode).toBe('drop');
    for (let id = 1; id <= 10; id++) {
      bC.commandBuffer.setPosition(id, id, 0, 0); // 170B into 127B usable
    }
    bC.tick(1 / 60);
    expect(onOverflowC).toHaveBeenCalled();
    expect(bC.commandBuffer.overflowCount).toBeGreaterThan(0);
    bC.destroy();

    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('MessageChannel', FakeChannel);
    vi.stubGlobal('window', { devicePixelRatio: 1 });
    FakeWorker.all = [];
    const onOverflowB = vi.fn();
    const bB = createWorkerBridge({
      commandBufferSize: 256,
      backpressure: 'drop',
      onOverflow: onOverflowB,
    });
    expect(bB.commandBuffer.ringBufferCapacity).toBe(256);
    expect(bB.commandBuffer.backpressureMode).toBe('drop');
    bB.destroy();

    FakeWorker.all = [];
    const { canvas } = createMockCanvas();
    const onOverflowA = vi.fn();
    const bA = createFullIsolationBridge(canvas, {
      commandBufferSize: 512,
      backpressure: 'drop',
      onOverflow: onOverflowA,
      scatterThreshold: 0.72,
    });
    expect(bA.commandBuffer.ringBufferCapacity).toBe(512);
    expect(bA.commandBuffer.backpressureMode).toBe('drop');
    const ecsA = FakeWorker.all.find((w) => w.url.href.includes('engine-worker'))!;
    const rndA = FakeWorker.all.find((w) => w.url.href.includes('render-worker'))!;
    ecsA.deliver({ type: 'ready', features: { physics2d: false, devTools: false, physicsDebug: false } });
    rndA.deliver({ type: 'prepared' });
    const attachCall = rndA.postMessage.mock.calls.find(
      (c) => (c[0] as { type: string }).type === 'attach-canvas',
    );
    expect(attachCall?.[0]).toMatchObject({
      type: 'attach-canvas',
      scatterThreshold: 0.72,
    });
    bA.destroy();
  });

  it('Mode B, Mode A, and Mode C maintain RenderStateShadow, recycle buffers across threads, and classify scatter/none uploads (P6a)', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('MessageChannel', FakeChannel);
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('window', { devicePixelRatio: 1 });

    // --- Mode B: full -> scatter -> unchanged + recycle ---
    FakeWorker.all = [];
    const bB = createWorkerBridge({ scatterThreshold: 0.35 });
    const wB = FakeWorker.all[0];
    expect(wB.postMessage.mock.calls[0][0]).toMatchObject({ type: 'init', scatterThreshold: 0.35 });

    const tBuf = new Float32Array(2 * 16).fill(1).buffer;
    const bBuf = new Float32Array(2 * 4).fill(2).buffer;
    const mBuf = new Uint32Array(2 * 2).fill(3).buffer;
    const tiBuf = new Uint32Array(2).fill(4).buffer;
    const ppBuf = new Float32Array(2 * 8).fill(5).buffer;
    const idsBuf = new Uint32Array([10, 20]).buffer;

    wB.deliver({
      type: 'tick-done', seq: 1, tickCount: 1,
      renderState: {
        kind: 'full', entityCount: 2,
        transforms: tBuf, bounds: bBuf, renderMeta: mBuf, texIndices: tiBuf, primParams: ppBuf, entityIds: idsBuf,
        listenerX: 0, listenerY: 0, listenerZ: 0,
        ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
        transparentCount: 0, entityIdsGeneration: 1,
      },
    }, [tBuf, bBuf, mBuf, tiBuf, ppBuf, idsBuf]);

    // Mode B must recycle the received buffers back to the engine worker
    const recycleB = wB.postMessage.mock.calls.find((c) => (c[0] as { type: string }).type === 'recycle');
    expect(recycleB).toBeDefined();
    expect((recycleB![0] as { buffers: ArrayBuffer[] }).buffers).toHaveLength(6);
    expect(bB.latestRenderState?.consumeGpuUpload?.(0.35).mode).toBe('full');

    // Deliver scatter delta touching slot 1 only
    const staging = new Uint32Array(32).fill(0);
    staging[12] = new Uint32Array(new Float32Array([99]).buffer)[0];
    const dIdx = new Uint32Array([1]);
    wB.deliver({
      type: 'tick-done', seq: 2, tickCount: 2,
      renderState: {
        kind: 'scatter', entityCount: 2, dirtyCount: 1, dirtyRatio: 0.2,
        stagingData: staging.buffer, dirtyIndices: dIdx.buffer,
        listenerX: 0, listenerY: 0, listenerZ: 0,
        ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
        transparentCount: 0, entityIdsGeneration: 1,
      },
    }, [staging.buffer, dIdx.buffer]);

    expect(bB.latestRenderState?.transforms[1 * 16 + 12]).toBe(99);
    expect(bB.latestRenderState?.consumeGpuUpload?.(0.35).mode).toBe('scatter');
    bB.destroy();

    // --- Mode A: main shadow + forwards delta + relays recycle from port1 to ecsWorker ---
    FakeWorker.all = [];
    const { canvas } = createMockCanvas();
    const bA = createFullIsolationBridge(canvas, { scatterThreshold: 0.4 });
    const ecsA = FakeWorker.all.find((w) => w.url.href.includes('engine-worker'))!;
    expect(ecsA.postMessage.mock.calls[0][0]).toMatchObject({ type: 'init', scatterThreshold: 0.4 });

    const stA = new Uint32Array(32).buffer;
    const diA = new Uint32Array([0]).buffer;
    // Deliver baseline full then scatter delta
    ecsA.deliver({
      type: 'tick-done', seq: 1, tickCount: 1,
      renderState: wireState({ kind: 'full' }),
    });
    ecsA.deliver({
      type: 'tick-done', seq: 2, tickCount: 2,
      renderState: {
        kind: 'scatter', entityCount: 1, dirtyCount: 1, dirtyRatio: 0.1,
        stagingData: stA, dirtyIndices: diA,
        listenerX: 0, listenerY: 0, listenerZ: 0,
        ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
        transparentCount: 0, entityIdsGeneration: 1,
      },
    }, [stA, diA]);

    const fwdScatter = FakeChannel.last!.port1.postMessage.mock.calls[1] as [{ renderState: { kind: string } }, Transferable[]];
    expect(fwdScatter[0].renderState.kind).toBe('scatter');
    expect(fwdScatter[1]).toHaveLength(2);

    const recBuf = new ArrayBuffer(256);
    FakeChannel.last!.port1.onmessage?.({ data: { type: 'recycle', buffers: [recBuf] } });
    const relayCall = ecsA.postMessage.mock.calls.find((c) => (c[0] as { type: string }).type === 'recycle');
    expect(relayCall).toBeDefined();
    expect(relayCall![1]).toHaveLength(1);
    bA.destroy();

    // --- Mode C: direct WASM skips SoA pointer reads on scatter & unchanged ---
    const mem = new WebAssembly.Memory({ initial: 2 });
    const BASE = 4096;
    const tPtr = BASE;
    const bPtr = BASE + 2 * 64;
    const rmPtr = bPtr + 2 * 16;
    const tiPtr = rmPtr + 2 * 8;
    const ppPtr = tiPtr + 2 * 4;
    const idsPtr = ppPtr + 2 * 32;
    const stagePtr = idsPtr + 2 * 4 + 256;
    const idxPtr = stagePtr + 32 * 4;
    new Float32Array(mem.buffer, tPtr, 2 * 16).fill(1);
    new Uint32Array(mem.buffer, idsPtr, 2).set([10, 20]);
    const stView = new Float32Array(mem.buffer, stagePtr, 32);
    stView[12] = 42;
    new Uint32Array(mem.buffer, idxPtr, 1).set([1]);

    let dirtyCount = 0;
    let dirtyRatio = 0;
    let transformsPtrCalls = 0;
    const glueC: Record<string, unknown> = {
      engine_init: () => {},
      engine_push_commands: () => {},
      engine_update: () => {},
      engine_tick_count: () => 1n,
      engine_gpu_entity_count: () => 2,
      engine_gpu_transforms_ptr: () => { transformsPtrCalls++; return tPtr; },
      engine_gpu_transforms_f32_len: () => 2 * 16,
      engine_gpu_bounds_ptr: () => bPtr,
      engine_gpu_bounds_f32_len: () => 2 * 4,
      engine_gpu_render_meta_ptr: () => rmPtr,
      engine_gpu_render_meta_len: () => 2 * 2,
      engine_gpu_tex_indices_ptr: () => tiPtr,
      engine_gpu_tex_indices_len: () => 2,
      engine_gpu_prim_params_ptr: () => ppPtr,
      engine_gpu_prim_params_f32_len: () => 2 * 8,
      engine_gpu_entity_ids_ptr: () => idsPtr,
      engine_gpu_entity_ids_len: () => 2,
      engine_gpu_transparent_count: () => 0,
      engine_gpu_entity_ids_generation: () => 1,
      engine_gpu_lighting_generation: () => 1,
      engine_dirty_count: () => dirtyCount,
      engine_dirty_ratio: () => dirtyRatio,
      engine_staging_ptr: () => (dirtyCount > 0 ? stagePtr : 0),
      engine_staging_u32_len: () => dirtyCount * 32,
      engine_staging_indices_ptr: () => (dirtyCount > 0 ? idxPtr : 0),
      engine_staging_indices_len: () => dirtyCount,
      engine_listener_x: () => 0, engine_listener_y: () => 0, engine_listener_z: () => 0,
      memory: mem,
    };

    const bC = await createDirectBridge(async () => ({ glue: glueC, output: {} }), { scatterThreshold: 0.3 });
    bC.tick(1 / 60); // baseline full
    expect(transformsPtrCalls).toBe(1);
    expect(bC.latestRenderState?.consumeGpuUpload?.(0.3).mode).toBe('full');

    dirtyCount = 1; dirtyRatio = 0.2;
    bC.tick(1 / 60); // scatter: must NOT call engine_gpu_transforms_ptr again!
    expect(transformsPtrCalls).toBe(1);
    expect(bC.latestRenderState?.transforms[1 * 16 + 12]).toBe(42);
    expect(bC.latestRenderState?.consumeGpuUpload?.(0.3).mode).toBe('scatter');

    dirtyCount = 0; dirtyRatio = 0;
    bC.tick(1 / 60); // unchanged: must NOT call engine_gpu_transforms_ptr again!
    expect(transformsPtrCalls).toBe(1);
    expect(bC.latestRenderState?.consumeGpuUpload?.(0.3).mode).toBe('none');
    bC.destroy();
  });
});
