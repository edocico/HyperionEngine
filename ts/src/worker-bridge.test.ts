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
  readonly postMessage = vi.fn((_msg: unknown, _transfer?: unknown) => {});
  constructor(readonly url: URL, _options?: unknown) {
    FakeWorker.all.push(this);
  }
  terminate(): void {}
  deliver(data: unknown): void {
    this.onmessage?.({ data });
  }
}

/** A MessageChannel whose port1 records what the bridge forwards (Mode A). */
class FakeChannel {
  static last: FakeChannel | null = null;
  port1 = { postMessage: vi.fn() };
  port2 = {};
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
    default: vi.fn(async () => ({ memory })),
    engine_init: () => {},
    engine_push_commands: () => {},
    engine_update: () => {},
    engine_tick_count: () => 1n,
    engine_gpu_entity_count: () => count,
    engine_memory: () => memory,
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
      specifier: '../wasm-physics/hyperion_core.js', npmScript: 'build:wasm:physics',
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

  it('Mode C never re-calls default() and applies physicsConfig after engine_init before ready', async () => {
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
    expect(loadWasm).toHaveBeenCalledWith('physics');
    expect(glue.default).not.toHaveBeenCalled();
    expect(order).toEqual(['init', 'configure']);
    expect(glue.engine_physics_configure).toHaveBeenCalledExactlyOnceWith(1, -981, 100);
    expect(bridge.wasmFeatures?.physics2d).toBe(true);
    bridge.destroy();
  });

  it('Mode C captures physics frames via engine_memory() (no .memory property) in both empty and non-empty count branches, and answers physicsQuery', async () => {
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
      default: vi.fn(),
      engine_init: () => {},
      engine_push_commands: () => {},
      engine_update: () => {},
      engine_render_state_count: () => entityCount,
      engine_render_state_ptr: () => 0,
      engine_render_state_f32_len: () => 0,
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
      engine_memory: () => mem, // NOTE: deliberately NO `.memory` property on glue!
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
