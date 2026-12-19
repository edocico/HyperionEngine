import { describe, it, expect, vi, afterEach } from 'vitest';
import { createDirectBridge, createWorkerBridge, createFullIsolationBridge } from './worker-bridge';
import { WasmBuildError, WorkerStartError, type InitializedWasm } from './wasm-loader';
import { EMPTY_PHYSICS_FRAME } from './physics-wire';
import { extractUnread, HEARTBEAT_W2_OFFSET } from './ring-buffer';
import { SharedRenderStateWriter } from './shared-render-state';
import { packTextureIndex } from './texture-manager';
import type { WasmEngine } from './protocol.generated';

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
    } else if (typeof msg === 'object' && msg !== null && 'bitmap' in msg) {
      structuredClone({ ...(msg as Record<string, unknown>), bitmap: null });
    } else if (typeof msg === 'object' && msg !== null && 'tiledBitmaps' in msg) {
      const tb = (msg as { tiledBitmaps?: { tiles: Array<{ bitmap: unknown }> } }).tiledBitmaps;
      structuredClone({
        ...(msg as Record<string, unknown>),
        tiledBitmaps: tb ? { ...tb, tiles: tb.tiles.map((t) => ({ ...t, bitmap: null })) } : undefined,
      });
    } else if (typeof msg === 'object' && msg !== null && !('ecsPort' in msg) && !('renderPort' in msg)) {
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
    vi.stubGlobal('location', { href: 'http://localhost:5173/app/' });
    const canvas = {
      clientWidth: 800,
      clientHeight: 600,
      transferControlToOffscreen: () => ({}),
    } as unknown as HTMLCanvasElement;
    const bridge = createFullIsolationBridge(canvas);
    const ecs = FakeWorker.all.find((w) => w.url.href.includes('engine-worker'))!;
    const initCall = ecs.postMessage.mock.calls[0] as [
      { renderPort: unknown; sharedStateSab: SharedArrayBuffer; sharedStateCapacity: number },
      unknown[],
    ];
    const writer = new SharedRenderStateWriter(
      initCall[0].sharedStateSab,
      initCall[0].sharedStateCapacity,
      initCall[0].sharedStateCapacity,
    );
    return { bridge, ecs, initCall, writer };
  }

  it('reads them from SharedRenderState on the main thread and transfers renderPort directly to the ECS worker', () => {
    const { bridge, ecs, initCall, writer } = setUpModeA();
    expect(initCall[0].renderPort).toBe(FakeChannel.last!.port1);
    expect(initCall[1]).toContain(FakeChannel.last!.port1);

    const wasm = fakeWasmModule(1, { transparent: 5, generation: 11 }) as unknown as WasmEngine;
    writer.writeFromWasm(wasm, 'full', 1);
    ecs.deliver({ type: 'tick-done', seq: 1, tickCount: 1 });

    expect(bridge.latestRenderState?.transparentCount).toBe(5);
    expect(bridge.latestRenderState?.entityIdsGeneration).toBe(11);
    // Main Thread no longer relays renderState via MessageChannel.
    expect(FakeChannel.last!.port1.postMessage).not.toHaveBeenCalled();
    bridge.destroy();
  });

  it('turns missing fields into NaN on the main thread', () => {
    const { bridge, ecs, writer } = setUpModeA();
    const wasm = fakeWasmModule(1) as unknown as WasmEngine;
    writer.writeFromWasm(wasm, 'full', 1);
    ecs.deliver({ type: 'tick-done', seq: 1, tickCount: 1 });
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
    vi.stubGlobal('location', { href: 'http://localhost:5173/app/' });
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
    glue.engine_detailed_contacts_ptr = () => 0;
    glue.engine_detailed_contacts_count = () => 0;
    glue.engine_broken_joints_ptr = () => 0;
    glue.engine_broken_joints_count = () => 0;
    glue.engine_character_details_ptr = () => 0;
    glue.engine_character_details_count = () => 0;
    glue.engine_physics_body_state = (_id: number) => 0;
    glue.engine_physics_query_buf_ptr = () => 0;
    glue.engine_physics_raycast_all = (_a: number, _b: number, _c: number, _d: number, _e: number, _f: number, _g: number, _h: number) => 0;
    glue.engine_physics_cast_shape = (_a: number, _b: number, _c: number, _d: number, _e: number, _f: number, _g: number, _h: number, _i: number, _j: number, _k: number, _l: number) => -1;
    glue.engine_physics_project_point = (_a: number, _b: number, _c: number, _d: number, _e: number, _f: number) => -1;
    glue.engine_physics_query_point = (_a: number, _b: number, _c: number, _d: number, _e: number) => 0;
    glue.engine_physics_distance = (_a: number, _b: number, _c: number, _d: number, _e: number) => -1;
    glue.engine_physics_overlap_shape = (_a: number, _b: number, _c: number, _d: number, _e: number, _f: number, _g: number, _h: number, _i: number) => 0;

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
    expect(bytes1.length).toBe(12);
    expect(new DataView(bytes1.buffer, bytes1.byteOffset).getUint32(4, true)).toBe(10);

    const bytes2 = extractUnread(initB.commandBuffer, tick2Msg.head).bytes;
    expect(bytes2.length).toBe(12);
    expect(new DataView(bytes2.buffer, bytes2.byteOffset).getUint32(4, true)).toBe(20);
    bridgeB.destroy();

    // Mode A also stamps post-flush head on tick messages.
    const canvas = { clientWidth: 100, clientHeight: 100, transferControlToOffscreen: () => ({}) } as unknown as HTMLCanvasElement;
    vi.stubGlobal('window', { devicePixelRatio: 1 });
    vi.stubGlobal('location', { href: 'http://localhost:5173/app/' });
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
    expect(tickA.head).toBe(12);
    bridgeA.destroy();
  });

  it('Task 9 Mode C: reads up to post-flush head on each tick', async () => {
    vi.stubGlobal('crossOriginIsolated', true);
    const pushed: number[] = [];
    const base = fakeInitWasm(0);
    const glue = {
      ...base.glue,
      engine_push_commands: (bytes: Uint8Array) => {
        for (let off = 0; off + 12 <= bytes.length; off += 12) {
          pushed.push(new DataView(bytes.buffer, bytes.byteOffset + off).getUint32(4, true));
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

  it('Mode A (P17): empty-world physics frames reach takePhysicsFrames via scalar tick-done, SharedRenderState updates entityCount to 0, and renderWorker never receives physics buffers', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('MessageChannel', FakeChannel);
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('window', { devicePixelRatio: 1 });
    vi.stubGlobal('location', { href: 'http://localhost:5173/app/' });

    const canvas = { clientWidth: 100, clientHeight: 100, transferControlToOffscreen: () => ({}) } as unknown as HTMLCanvasElement;
    const bridge = createFullIsolationBridge(canvas, { build: 'physics' });
    const ecsWorker = FakeWorker.all[FakeWorker.all.length - 2];
    const renderWorker = FakeWorker.all[FakeWorker.all.length - 1];
    const initArgs = ecsWorker.postMessage.mock.calls[0][0] as {
      sharedStateSab: SharedArrayBuffer;
      sharedStateCapacity: number;
    };
    const writer = new SharedRenderStateWriter(
      initArgs.sharedStateSab,
      initArgs.sharedStateCapacity,
      initArgs.sharedStateCapacity,
    );

    ecsWorker.deliver({ type: 'ready', features: physicsFeatures });
    renderWorker.deliver({ type: 'prepared' });
    renderWorker.deliver({ type: 'ready' });
    await bridge.ready();

    // Non-empty tick with physics frame: scalar tick-done + SharedRenderState SAB write.
    const colNonEmpty = makeCollisionArrayBuffer(1, 2, 0);
    const charNonEmpty = new Uint32Array([7, 1]).buffer;
    writer.writeFromWasm(fakeWasmModule(1) as unknown as WasmEngine, 'full', 1);
    ecsWorker.deliver(
      {
        type: 'tick-done',
        dt: 1 / 60,
        seq: 1,
        tickCount: 1,
        physics: { collisions: colNonEmpty, contactForces: new ArrayBuffer(0), characters: charNonEmpty },
      },
      [colNonEmpty, charNonEmpty],
    );

    expect(FakeChannel.last!.port1.postMessage).not.toHaveBeenCalled();
    expect(bridge.latestRenderState?.entityCount).toBe(1);

    // Empty-world tick (entityCount: 0) with physics frame: resets SharedRenderState and delivers physics frame.
    const colEmpty = makeCollisionArrayBuffer(5, 6, 1);
    writer.writeFromWasm(fakeWasmModule(0) as unknown as WasmEngine, 'full', 2);
    ecsWorker.deliver(
      {
        type: 'tick-done',
        dt: 1 / 60,
        seq: 2,
        tickCount: 2,
        physics: { collisions: colEmpty, contactForces: new ArrayBuffer(0), characters: new ArrayBuffer(0) },
      },
      [colEmpty],
    );

    expect(FakeChannel.last!.port1.postMessage).not.toHaveBeenCalled();
    expect(bridge.latestRenderState?.entityCount).toBe(0);

    const frames = bridge.takePhysicsFrames!();
    expect(frames).toHaveLength(2);
    expect(new DataView(frames[0].collisions).getUint32(0, true)).toBe(1);
    expect(new Uint32Array(frames[0].characters)).toEqual(new Uint32Array([7, 1]));
    expect(new DataView(frames[1].collisions).getUint32(0, true)).toBe(5);
    for (const [msg] of renderWorker.postMessage.mock.calls as [Record<string, unknown>][]) {
      expect('physics' in msg).toBe(false);
    }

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
    vi.stubGlobal('location', { href: 'http://localhost:5173/app/' });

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
    vi.stubGlobal('location', { href: 'http://localhost:5173/app/' });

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

  it('updates SharedRenderState for empty-world ticks after non-empty frames and resets main-thread latestRenderState', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('MessageChannel', FakeChannel);
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('window', { devicePixelRatio: 2 });

    const { canvas } = createMockCanvas();
    const bridge = createFullIsolationBridge(canvas);
    const ecs = FakeWorker.all.find((w) => w.url.href.includes('engine-worker'))!;
    const render = FakeWorker.all.find((w) => w.url.href.includes('render-worker'))!;
    const initArgs = ecs.postMessage.mock.calls[0][0] as {
      sharedStateSab: SharedArrayBuffer;
      sharedStateCapacity: number;
    };
    const writer = new SharedRenderStateWriter(
      initArgs.sharedStateSab,
      initArgs.sharedStateCapacity,
      initArgs.sharedStateCapacity,
    );

    ecs.deliver({ type: 'ready', features: { physics2d: false, devTools: false, physicsDebug: false } });
    render.deliver({ type: 'prepared' });
    render.deliver({ type: 'ready' });
    await bridge.ready();

    const wasmNonEmpty = fakeWasmModule(3, { transparent: 1, generation: 4 });
    wasmNonEmpty.engine_lighting_backend = () => 1;
    wasmNonEmpty.engine_ambient_intensity = () => 0.7;
    writer.writeFromWasm(wasmNonEmpty as unknown as WasmEngine, 'full', 1);
    const dbg = new Float32Array([1, 2, 3, 4]).buffer;
    ecs.deliver(
      {
        type: 'tick-done',
        seq: 1,
        tickCount: 1,
        physicsDebugLines: dbg,
        physicsDebugLinesLen: 4,
      },
      [dbg],
    );
    expect(bridge.latestRenderState?.entityCount).toBe(3);
    expect(bridge.latestRenderState?.lightingBackend).toBe(1);
    expect(bridge.latestRenderState?.ambientIntensity).toBeCloseTo(0.7);
    expect(bridge.latestRenderState?.transparentCount).toBe(1);
    expect(bridge.latestRenderState?.entityIdsGeneration).toBe(4);
    expect(bridge.latestRenderState?.transforms).toHaveLength(48);
    expect(bridge.latestRenderState?.bounds).toHaveLength(12);
    expect(bridge.latestRenderState?.renderMeta).toHaveLength(6);
    expect(bridge.latestRenderState?.texIndices).toHaveLength(3);
    expect(bridge.latestRenderState?.primParams).toHaveLength(24);
    expect(bridge.latestRenderState?.entityIds).toHaveLength(3);
    expect(bridge.latestRenderState?.physicsDebugLines).toHaveLength(4);

    const wasmEmpty = fakeWasmModule(0, { transparent: 0, generation: 5 });
    wasmEmpty.engine_listener_x = () => 9;
    wasmEmpty.engine_listener_y = () => 8;
    wasmEmpty.engine_listener_z = () => 7;
    wasmEmpty.engine_ambient_r = () => 0.2;
    wasmEmpty.engine_ambient_g = () => 0.3;
    wasmEmpty.engine_ambient_b = () => 0.4;
    wasmEmpty.engine_ambient_intensity = () => 0.5;
    wasmEmpty.engine_lighting_backend = () => 0;
    writer.writeFromWasm(wasmEmpty as unknown as WasmEngine, 'full', 2);
    ecs.deliver({ type: 'tick-done', seq: 2, tickCount: 2 });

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
    vi.stubGlobal('location', { href: 'http://localhost:5173/app/' });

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
    vi.stubGlobal('location', { href: 'http://localhost:5173/app/' });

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
    vi.stubGlobal('location', { href: 'http://localhost:5173/app/' });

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
    vi.stubGlobal('location', { href: 'http://localhost:5173/app/' });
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
    vi.stubGlobal('location', { href: 'http://localhost:5173/app/' });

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

    // --- Mode A: SharedRenderStateReader reads scatter updates written by ECS worker + direct renderPort transferred ---
    FakeWorker.all = [];
    const { canvas } = createMockCanvas();
    const bA = createFullIsolationBridge(canvas, { scatterThreshold: 0.4 });
    const ecsA = FakeWorker.all.find((w) => w.url.href.includes('engine-worker'))!;
    const initArgsA = ecsA.postMessage.mock.calls[0][0] as {
      scatterThreshold: number;
      renderPort: unknown;
      sharedStateSab: SharedArrayBuffer;
      sharedStateCapacity: number;
    };
    expect(initArgsA).toMatchObject({
      type: 'init',
      scatterThreshold: 0.4,
      renderPort: FakeChannel.last!.port1,
    });

    const wasmA = fakeWasmModule(2, { transparent: 0, generation: 1 });
    const memA = wasmA.memory as WebAssembly.Memory;
    const BASE_A = 4096;
    const tPtrA = BASE_A;
    const stPtrA = BASE_A + 2 * 64 + 128;
    const diPtrA = stPtrA + 32 * 4;
    let dirtyCountA = 0;
    let dirtyRatioA = 0;
    wasmA.engine_gpu_transforms_ptr = () => tPtrA;
    wasmA.engine_gpu_transforms_f32_len = () => 2 * 16;
    wasmA.engine_dirty_count = () => dirtyCountA;
    wasmA.engine_dirty_ratio = () => dirtyRatioA;
    wasmA.engine_staging_ptr = () => (dirtyCountA > 0 ? stPtrA : 0);
    wasmA.engine_staging_u32_len = () => dirtyCountA * 32;
    wasmA.engine_staging_indices_ptr = () => (dirtyCountA > 0 ? diPtrA : 0);
    wasmA.engine_staging_indices_len = () => dirtyCountA;

    const writerA = new SharedRenderStateWriter(
      initArgsA.sharedStateSab,
      initArgsA.sharedStateCapacity,
      initArgsA.sharedStateCapacity,
    );
    writerA.writeFromWasm(wasmA as unknown as WasmEngine, 'full', 1);
    ecsA.deliver({ type: 'tick-done', seq: 1, tickCount: 1 });

    dirtyCountA = 1;
    dirtyRatioA = 0.1;
    new Float32Array(memA.buffer, tPtrA, 32)[1 * 16 + 12] = 77;
    new Uint32Array(memA.buffer, diPtrA, 1).set([1]);
    writerA.writeFromWasm(wasmA as unknown as WasmEngine, 'scatter', 2);
    ecsA.deliver({ type: 'tick-done', seq: 2, tickCount: 2 });

    expect(bA.latestRenderState?.transforms[1 * 16 + 12]).toBe(77);
    expect(FakeChannel.last!.port1.postMessage).not.toHaveBeenCalled();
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

describe('P8b Mode A RenderWorker Command Channel, SAB growth, RPC lifecycle, and W2 supervisor', () => {
  function bootModeABridge(extraOpts: Record<string, unknown> = {}) {
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('MessageChannel', FakeChannel);
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('window', { devicePixelRatio: 1, location: { href: 'http://localhost:5173/app/' } });
    vi.stubGlobal('location', { href: 'http://localhost:5173/app/' });
    const canvas = {
      clientWidth: 800,
      clientHeight: 600,
      transferControlToOffscreen: () => ({}),
    } as unknown as HTMLCanvasElement;
    const bridge = createFullIsolationBridge(canvas, extraOpts);
    const ecs = FakeWorker.all.find((w) => w.url.href.includes('engine-worker'))!;
    const render = FakeWorker.all.find((w) => w.url.href.includes('render-worker'))!;
    const initArgs = ecs.postMessage.mock.calls[0][0] as {
      commandBuffer: SharedArrayBuffer;
      sharedStateSab: SharedArrayBuffer;
      sharedStateCapacity: number;
    };
    return { bridge, ecs, render, initArgs };
  }

  it('re-attaches SharedRenderStateReader when tick-done delivers a resized SAB', async () => {
    const { bridge, ecs, render, initArgs } = bootModeABridge();
    ecs.deliver({ type: 'ready', features: { physics2d: false, devTools: false, physicsDebug: false } });
    render.deliver({ type: 'prepared' });
    render.deliver({ type: 'ready' });
    await bridge.ready();

    const writer = new SharedRenderStateWriter(
      initArgs.sharedStateSab,
      initArgs.sharedStateCapacity,
      512,
    );
    const grownWasm = fakeWasmModule(300) as unknown as WasmEngine;
    const resize = writer.writeFromWasm(grownWasm, 'full', 3);
    expect(resize).not.toBeNull();

    ecs.deliver({
      type: 'tick-done',
      seq: 1,
      tickCount: 3,
      sharedStateSab: resize!.resizedSab,
      sharedStateCapacity: resize!.capacity,
    });
    expect(bridge.latestRenderState?.entityCount).toBe(300);
    expect(bridge.latestRenderState?.transforms).toHaveLength(300 * 16);
    bridge.destroy();
  });

  it('handles loadTexture RPC, RemoteTextureMirror state updates, and 1x main-thread ImageBitmap retry fallback', async () => {
    const mockBitmap = { close: vi.fn() };
    const fetchMock = vi.fn(async () => ({ ok: true, blob: async () => new Blob(['png']) }));
    const createBitmapMock = vi.fn(async () => mockBitmap);
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('createImageBitmap', createBitmapMock);

    const makeTiersSnapshot = (tier0Layers: number) => ({
      compressedFormat: 'bc7-rgba-unorm' as GPUTextureFormat,
      textureTiers: {
        compressedFormat: 'bc7-rgba-unorm' as GPUTextureFormat,
        tiers: [64, 128, 256, 512].map((size, i) => ({
          size,
          layers: i === 0 ? tier0Layers : 0,
          allocated: i === 0 ? 16 : 0,
          overflowLayers: 0,
          overflowAllocated: 0,
        })),
      },
      tierUtilization: [tier0Layers > 1 ? 1 / 16 : 0, 0, 0, 0],
    });

    const { bridge, ecs, render } = bootModeABridge();
    ecs.deliver({ type: 'ready', features: { physics2d: false, devTools: false, physicsDebug: false } });
    render.deliver({ type: 'prepared' });
    render.deliver({
      type: 'ready',
      gpuBufferBytes: 4096,
      gpuProfilingSupported: true,
      ...makeTiersSnapshot(1),
    });
    await bridge.ready();

    expect(bridge.gpuBufferBytes).toBe(4096);
    expect(bridge.gpuProfilingSupported).toBe(true);
    expect(bridge.compressionFormat).toBe('bc7-rgba-unorm');

    // Start loadTexture: worker requests main-thread bitmap fallback once.
    const loadPromise = bridge.loadTexture!('assets/hero.png', { tier: 0 });
    const reqCall = render.postMessage.mock.calls.find(
      (c) => (c[0] as { type: string }).type === 'load-texture',
    )!;
    const reqMsg = reqCall[0] as { requestId: number; url: string };
    expect(reqMsg.url).toBe('http://localhost:5173/app/assets/hero.png');

    render.deliver({
      type: 'texture-result',
      requestId: reqMsg.requestId,
      ok: false,
      error: 'createImageBitmap missing in worker',
      retryWithMainThreadBitmap: true,
    });

    await vi.waitFor(() => {
      expect(
        render.postMessage.mock.calls.filter((c) => (c[0] as { type: string }).type === 'load-texture'),
      ).toHaveLength(2);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(createBitmapMock).toHaveBeenCalledTimes(1);

    const packedHandle = packTextureIndex(0, 2);
    const info = {
      width: 64,
      height: 64,
      tier: 0,
      layer: 2,
      overflow: false,
      nearest: false,
      generation: 0,
      uvRect: [0, 0, 1, 1] as [number, number, number, number],
      mipCount: 7,
    };
    render.deliver({
      type: 'texture-result',
      requestId: reqMsg.requestId,
      ok: true,
      handle: packedHandle,
      info,
      ...makeTiersSnapshot(3),
    });

    const handle = await loadPromise;
    expect(handle).toBe(packedHandle);
    expect(bridge.getTextureInfo?.(packedHandle)).toEqual(info);
    expect(bridge.textureLayerCounts?.[0]).toBe(3);
    expect(bridge.unloadTexture?.(packedHandle)).toBe(true);
    expect(bridge.getTextureInfo?.(packedHandle)).toBeNull();
    bridge.destroy();
  });

  it('Task 19: pre-resizes oversized preserveAspect images on Main Thread, skips fetch when worker sends bytes, and handles loadTiledTexture fallback', async () => {
    function makePngHeader(width: number, height: number): Uint8Array<ArrayBuffer> {
      const buf = new Uint8Array(new ArrayBuffer(24));
      buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
      const dv = new DataView(buf.buffer);
      dv.setUint32(8, 13, false);
      buf.set([0x49, 0x48, 0x44, 0x52], 12); // IHDR
      dv.setUint32(16, width, false);
      dv.setUint32(20, height, false);
      return buf;
    }

    const png1024x512 = makePngHeader(1024, 512);
    const png1200x700 = makePngHeader(1200, 700);
    const fetchMock = vi.fn(async (url: string) => ({
      ok: true,
      blob: async () => new Blob([url.includes('world') ? png1200x700 : png1024x512]),
    }));
    const createBitmapMock = vi.fn(async (_blob: any, sxOrOpts?: any, _sy?: number, sw?: number, sh?: number) => {
      if (typeof sxOrOpts === 'number') {
        return { width: sw!, height: sh!, close: vi.fn() };
      }
      if (sxOrOpts && typeof sxOrOpts.resizeWidth === 'number') {
        return { width: sxOrOpts.resizeWidth, height: sxOrOpts.resizeHeight, close: vi.fn() };
      }
      return { width: 1024, height: 512, close: vi.fn() };
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('createImageBitmap', createBitmapMock);

    const emptySnapshot = {
      compressedFormat: null as GPUTextureFormat | null,
      textureTiers: {
        compressedFormat: null as GPUTextureFormat | null,
        tiers: [64, 128, 256, 512].map((size) => ({
          size, layers: 0, allocated: 0, overflowLayers: 0, overflowAllocated: 0,
        })),
      },
      tierUtilization: [0, 0, 0, 0],
    };

    const { bridge, ecs, render } = bootModeABridge();
    ecs.deliver({ type: 'ready', features: { physics2d: false, devTools: false, physicsDebug: false } });
    render.deliver({ type: 'prepared' });
    render.deliver({ type: 'ready', ...emptySnapshot });
    await bridge.ready();

    // 1. Oversized non-square preserveAspect image (1024x512) -> resized on Main Thread to 512x256 + origWidth/origHeight sent
    const pAspect = bridge.loadTexture!('assets/wide.png', { preserveAspect: true });
    const req1 = render.postMessage.mock.calls.find(
      (c) => (c[0] as { type: string }).type === 'load-texture',
    )![0] as { requestId: number };

    render.deliver({
      type: 'texture-result',
      requestId: req1.requestId,
      ok: false,
      error: 'createImageBitmap is unavailable in worker',
      retryWithMainThreadBitmap: true,
    });

    await vi.waitFor(() => {
      expect(
        render.postMessage.mock.calls.filter((c) => (c[0] as { type: string }).type === 'load-texture'),
      ).toHaveLength(2);
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(createBitmapMock).toHaveBeenCalledTimes(1);
    expect(createBitmapMock).toHaveBeenCalledWith(expect.anything(), {
      resizeWidth: 512,
      resizeHeight: 256,
      resizeQuality: 'high',
    });
    const retryCall = render.postMessage.mock.calls
      .filter((c) => (c[0] as { type: string }).type === 'load-texture')[1] as [any, Transferable[]];
    expect(retryCall[0]).toMatchObject({
      type: 'load-texture',
      requestId: req1.requestId,
      origWidth: 1024,
      origHeight: 512,
    });
    expect(retryCall[0].bitmap.width).toBe(512);
    expect(retryCall[0].bitmap.height).toBe(256);
    expect(retryCall[1]).toEqual([retryCall[0].bitmap]);

    const hAspect = packTextureIndex(3, 1);
    render.deliver({
      type: 'texture-result',
      requestId: req1.requestId,
      ok: true,
      handle: hAspect,
      info: {
        width: 512, height: 256, tier: 3, layer: 1, overflow: false,
        nearest: false, generation: 0, uvRect: [0, 0, 1, 0.5], mipCount: 1,
      },
      ...emptySnapshot,
    });
    expect(await pAspect).toBe(hAspect);

    // 2. When worker transfers already-fetched bytes on retry, Main Thread must NOT re-fetch
    fetchMock.mockClear();
    createBitmapMock.mockClear();
    const pReused = bridge.loadTexture!('assets/already-fetched.png', { preserveAspect: false });
    const req2 = render.postMessage.mock.calls
      .filter((c) => (c[0] as { type: string }).type === 'load-texture')
      .at(-1)![0] as { requestId: number };
    const workerBytes = makePngHeader(100, 50).buffer;
    render.deliver(
      {
        type: 'texture-result',
        requestId: req2.requestId,
        ok: false,
        error: 'ImageBitmap decode failed in worker',
        retryWithMainThreadBitmap: true,
        bytes: workerBytes,
      },
      [workerBytes],
    );

    await vi.waitFor(() => {
      expect(
        render.postMessage.mock.calls.filter((c) => (c[0] as { type: string }).type === 'load-texture'),
      ).toHaveLength(4);
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(createBitmapMock).toHaveBeenCalledWith(expect.anything(), {
      resizeWidth: 128,
      resizeHeight: 128,
      resizeQuality: 'high',
    });
    const hReused = packTextureIndex(1, 1);
    render.deliver({
      type: 'texture-result',
      requestId: req2.requestId,
      ok: true,
      handle: hReused,
      info: {
        width: 128, height: 128, tier: 1, layer: 1, overflow: false,
        nearest: false, generation: 0, uvRect: [0, 0, 1, 1], mipCount: 1,
      },
      ...emptySnapshot,
    });
    expect(await pReused).toBe(hReused);

    // 3. loadTiledTexture fallback crops tiles on Main Thread and transfers tiledBitmaps
    fetchMock.mockClear();
    createBitmapMock.mockClear();
    const pTiled = bridge.loadTiledTexture!('assets/world.png', { filter: 'nearest' });
    const tiledReq = render.postMessage.mock.calls.find(
      (c) => (c[0] as { type: string }).type === 'load-tiled-texture',
    )![0] as { requestId: number };

    render.deliver({
      type: 'tiled-texture-result',
      requestId: tiledReq.requestId,
      ok: false,
      error: 'createImageBitmap is unavailable in worker',
      retryWithMainThreadBitmap: true,
    } as any);

    await vi.waitFor(() => {
      expect(
        render.postMessage.mock.calls.filter((c) => (c[0] as { type: string }).type === 'load-tiled-texture'),
      ).toHaveLength(2);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(createBitmapMock).toHaveBeenCalledTimes(6); // 3x2 grid from parsed 1200x700 PNG header
    const tiledRetry = render.postMessage.mock.calls
      .filter((c) => (c[0] as { type: string }).type === 'load-tiled-texture')[1] as [any, Transferable[]];
    expect(tiledRetry[0].tiledBitmaps).toMatchObject({
      width: 1200,
      height: 700,
      cols: 3,
      rows: 2,
      tileSize: 512,
    });
    expect(tiledRetry[0].tiledBitmaps.tiles).toHaveLength(6);
    expect(tiledRetry[1]).toHaveLength(6);

    const tileHandle = packTextureIndex(3, 2, false, true);
    render.deliver({
      type: 'tiled-texture-result',
      requestId: tiledReq.requestId,
      ok: true,
      width: 1200,
      height: 700,
      cols: 3,
      rows: 2,
      tileSize: 512,
      tiles: [{ handle: tileHandle, col: 0, row: 0, width: 512, height: 512, uvRect: [0, 0, 1, 1] }],
      tileInfos: [{
        width: 512, height: 512, tier: 3, layer: 2, overflow: false,
        nearest: true, generation: 0, uvRect: [0, 0, 1, 1], mipCount: 1,
      }],
      ...emptySnapshot,
    });
    const tiledRes = await pTiled;
    expect(tiledRes.width).toBe(1200);
    expect(tiledRes.cols).toBe(3);
    expect(tiledRes.tiles).toHaveLength(1);

    // 4. loadTiledTexture with worker-transferred bytes skips Main Thread fetch
    fetchMock.mockClear();
    createBitmapMock.mockClear();
    const pTiledBytes = bridge.loadTiledTexture!('assets/world-cached.png');
    const tiledReq2 = render.postMessage.mock.calls
      .filter((c) => (c[0] as { type: string }).type === 'load-tiled-texture')
      .at(-1)![0] as { requestId: number };
    const tiledBytes = makePngHeader(1200, 700).buffer;
    render.deliver(
      {
        type: 'tiled-texture-result',
        requestId: tiledReq2.requestId,
        ok: false,
        error: 'ImageBitmap decode failed in worker',
        retryWithMainThreadBitmap: true,
        bytes: tiledBytes,
      },
      [tiledBytes],
    );
    await vi.waitFor(() => {
      expect(
        render.postMessage.mock.calls.filter((c) => (c[0] as { type: string }).type === 'load-tiled-texture'),
      ).toHaveLength(4);
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(createBitmapMock).toHaveBeenCalledTimes(6);
    render.deliver({
      type: 'tiled-texture-result',
      requestId: tiledReq2.requestId,
      ok: true,
      width: 1200,
      height: 700,
      cols: 3,
      rows: 2,
      tileSize: 512,
      tiles: [{ handle: tileHandle, col: 0, row: 0, width: 512, height: 512, uvRect: [0, 0, 1, 1] }],
      tileInfos: [{
        width: 512, height: 512, tier: 3, layer: 2, overflow: false,
        nearest: true, generation: 0, uvRect: [0, 0, 1, 1], mipCount: 1,
      }],
      ...emptySnapshot,
    });
    expect((await pTiledBytes).width).toBe(1200);
    bridge.destroy();
  });

  it('rejects pending RPCs on timeout, device-lost, and destroy(), and forwards gpu-uncaptured-error + gpu-timings', async () => {
    vi.useFakeTimers();
    try {
      const { bridge, ecs, render } = bootModeABridge({ rpcTimeoutMs: 500 });
      ecs.deliver({ type: 'ready', features: { physics2d: false, devTools: false, physicsDebug: false } });
      render.deliver({ type: 'prepared' });
      render.deliver({ type: 'ready', gpuProfilingSupported: true });
      await bridge.ready();

      // 1. Timeout rejects pending RPC
      const timedOut = bridge.debugProbeTransforms!();
      vi.advanceTimersByTime(501);
      await expect(timedOut).rejects.toThrow(/RPC timeout \(500ms\)/);

      // 2. gpu-uncaptured-error notifies subscribers cleanly until unsubscribed
      const errors: string[] = [];
      const unsub = bridge.onGpuUncapturedError!((m) => errors.push(m));
      render.deliver({ type: 'gpu-uncaptured-error', message: 'validation error #1' });
      unsub();
      render.deliver({ type: 'gpu-uncaptured-error', message: 'validation error #2' });
      expect(errors).toEqual(['validation error #1']);

      // 3. GPU profiling forwards gpu-profiling and records gpu-timings while active
      expect(bridge.enableGpuProfiling?.()).toBe(true);
      render.deliver({
        type: 'gpu-timings',
        timings: [{ pass: 'sprite', gpuTimeMs: 0.42 }],
        frameTiming: { totalGpuMs: 0.42, passCount: 1 },
      });
      expect(bridge.getGpuTimings?.()).toEqual([{ pass: 'sprite', gpuTimeMs: 0.42 }]);
      expect(bridge.getGpuFrameTiming?.()).toEqual({ totalGpuMs: 0.42, passCount: 1 });
      bridge.disableGpuProfiling?.();
      expect(bridge.getGpuTimings?.()).toEqual([]);

      // 4. device-lost rejects in-flight RPCs
      const lostRpc = bridge.debugProbeSort!();
      render.deliver({ type: 'device-lost', reason: 'destroyed' });
      await expect(lostRpc).rejects.toThrow(/GPU device lost: destroyed/);

      // 5. destroy() aborts any remaining RPCs
      const abortRpc = bridge.debugProbePixels!({ target: 'swapchain', world: [[0, 0]] });
      bridge.destroy();
      await expect(abortRpc).rejects.toThrow(/Engine destroyed/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('enables W2 RenderWorker supervisor monitoring only after renderReady', async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { bridge, ecs, render, initArgs } = bootModeABridge();
      ecs.deliver({ type: 'ready', features: { physics2d: false, devTools: false, physicsDebug: false } });
      render.deliver({ type: 'prepared' });

      // Before renderReady, W2 timeout must not fire even across 4 supervisor intervals.
      const header = new Int32Array(initArgs.commandBuffer, 0, 8);
      for (let i = 0; i < 4; i++) {
        Atomics.add(header, 4, 1); // keep W1 alive via HEARTBEAT_W1_OFFSET (=4)
        vi.advanceTimersByTime(1000);
      }
      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('Worker 2'));

      // After renderReady, 3 missed W2 heartbeats trigger Worker 2 timeout warning; bumping W2 keeps it alive.
      render.deliver({ type: 'ready' });
      await bridge.ready();

      Atomics.add(header, HEARTBEAT_W2_OFFSET, 1);
      Atomics.add(header, 4, 1);
      vi.advanceTimersByTime(1000);
      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('Worker 2'));

      for (let i = 0; i < 3; i++) {
        Atomics.add(header, 4, 1);
        vi.advanceTimersByTime(1000);
      }
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Worker 2'));
      bridge.destroy();
    } finally {
      warnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('suppresses W1 timeout when idle or acked, fires onWorkerTimeout(1) on stalled ticks, suppresses W2 while hidden, and forwards powerPreference (R2, R3)', async () => {
    vi.useFakeTimers();
    try {
      const onWorkerTimeout = vi.fn();
      const { bridge, ecs, render } = bootModeABridge({
        onWorkerTimeout,
        powerPreference: 'low-power',
      });
      const prepareCall = render.postMessage.mock.calls.find(
        (c) => (c[0] as { type: string }).type === 'prepare',
      );
      expect(prepareCall?.[0]).toEqual({ type: 'prepare', powerPreference: 'low-power' });

      ecs.deliver({ type: 'ready', features: { physics2d: false, devTools: false, physicsDebug: false } });
      render.deliver({ type: 'prepared' });
      render.deliver({ type: 'ready' });
      await bridge.ready();

      // Hide document so W2 RAF throttling does not fire timeout while checking W1
      vi.stubGlobal('document', { visibilityState: 'hidden' });

      // 5 seconds idle (no tick() called) -> W1 timeout must NEVER fire
      vi.advanceTimersByTime(5000);
      expect(onWorkerTimeout).not.toHaveBeenCalled();

      // Send ticks that get acked -> W1 timeout still must not fire
      bridge.tick(1 / 60);
      ecs.deliver({ type: 'tick-done', seq: 1, tickCount: 1 });
      vi.advanceTimersByTime(4000);
      expect(onWorkerTimeout).not.toHaveBeenCalled();

      // Send a tick that never gets acked (W1 heartbeat never advances) -> fires onWorkerTimeout(1) after 3s
      bridge.tick(1 / 60);
      vi.advanceTimersByTime(3000);
      expect(onWorkerTimeout).toHaveBeenCalledTimes(1);
      expect(onWorkerTimeout).toHaveBeenCalledWith(1);

      bridge.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('guards window.devicePixelRatio when window is undefined during Mode A attach-canvas', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('MessageChannel', FakeChannel);
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('location', { href: 'http://localhost:5173/app/' });
    // Ensure window is undefined (SSR / non-DOM test environment)
    vi.stubGlobal('window', undefined);

    const canvas = {
      clientWidth: 640,
      clientHeight: 360,
      transferControlToOffscreen: () => ({}),
    } as unknown as HTMLCanvasElement;
    const bridge = createFullIsolationBridge(canvas);
    const ecs = FakeWorker.all.find((w) => w.url.href.includes('engine-worker'))!;
    const render = FakeWorker.all.find((w) => w.url.href.includes('render-worker'))!;

    ecs.deliver({ type: 'ready', features: { physics2d: false, devTools: false, physicsDebug: false } });
    render.deliver({ type: 'prepared' });
    render.deliver({ type: 'ready' });
    await bridge.ready();

    const attachCall = render.postMessage.mock.calls.find(
      (c) => (c[0] as { type: string }).type === 'attach-canvas',
    );
    expect(attachCall?.[0]).toMatchObject({
      type: 'attach-canvas',
      width: 640,
      height: 360,
    });
    bridge.destroy();
  });

  it('Task 12: unrefs supervisor intervals in Mode B and Mode A', () => {
    const unrefSpies: Array<ReturnType<typeof vi.fn>> = [];
    const realSetInterval = globalThis.setInterval;
    vi.stubGlobal('setInterval', ((fn: (...args: any[]) => void, ms?: number, ...args: any[]) => {
      const handle = realSetInterval(fn, ms, ...args);
      const unrefSpy = vi.fn();
      unrefSpies.push(unrefSpy);
      if (handle && typeof handle === 'object') {
        (handle as unknown as { unref: () => void }).unref = unrefSpy;
      }
      return handle;
    }) as typeof setInterval);

    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('MessageChannel', FakeChannel);
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('window', { devicePixelRatio: 1 });
    vi.stubGlobal('location', { href: 'http://localhost:5173/app/' });

    const bridgeB = createWorkerBridge();
    expect(unrefSpies).toHaveLength(1);
    expect(unrefSpies[0]).toHaveBeenCalledTimes(1);
    bridgeB.destroy();

    FakeWorker.all = [];
    const { bridge: bridgeA } = bootModeABridge();
    expect(unrefSpies).toHaveLength(2);
    expect(unrefSpies[1]).toHaveBeenCalledTimes(1);
    bridgeA.destroy();
  });

  it('Task 12: propagates Mode A setPaused, suppresses W2 timeout while paused, and sends shutdown before terminate()', async () => {
    vi.useFakeTimers();
    try {
      const onWorkerTimeout = vi.fn();
      const { bridge, ecs, render } = bootModeABridge({ onWorkerTimeout });
      const terminateRenderSpy = vi.spyOn(render, 'terminate');
      const terminateEcsSpy = vi.spyOn(ecs, 'terminate');

      ecs.deliver({ type: 'ready', features: { physics2d: false, devTools: false, physicsDebug: false } });
      render.deliver({ type: 'prepared' });
      render.deliver({ type: 'ready' });
      await bridge.ready();

      // Pause forwards set-paused(true) and suppresses W2 supervisor timeout while paused
      bridge.setPaused?.(true);
      expect(render.postMessage).toHaveBeenCalledWith({ type: 'set-paused', paused: true });
      vi.advanceTimersByTime(4000);
      expect(onWorkerTimeout).not.toHaveBeenCalled();

      // Resume forwards set-paused(false) and restores W2 monitoring
      bridge.setPaused?.(false);
      expect(render.postMessage).toHaveBeenCalledWith({ type: 'set-paused', paused: false });
      vi.advanceTimersByTime(3000);
      expect(onWorkerTimeout).toHaveBeenCalledWith(2);

      // Destroy sends shutdown to renderWorker before terminating it after micro-wait
      bridge.destroy();
      expect(terminateEcsSpy).toHaveBeenCalledTimes(1);
      expect(render.postMessage).toHaveBeenCalledWith({ type: 'shutdown' });
      expect(terminateRenderSpy).not.toHaveBeenCalled();

      vi.advanceTimersByTime(60);
      expect(terminateRenderSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('Task 18: Mode B & Mode A compactWasm posts compact to ecsWorker, updates entityMapCapacity, and re-attaches shrunk SAB / shadow', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('MessageChannel', FakeChannel);
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('window', { devicePixelRatio: 1 });
    vi.stubGlobal('location', { href: 'http://localhost:5173/app/' });

    // Mode B
    const bridgeB = createWorkerBridge();
    const wB = FakeWorker.all.at(-1)!;
    wB.deliver({ type: 'ready', features: { physics2d: false, devTools: false, physicsDebug: false }, entityMapCapacity: 0 });
    await bridgeB.ready();

    // Grow shadowB to 256 then shrink entityCount to 4
    wB.deliver({
      type: 'tick-done', seq: 1, tickCount: 1, entityMapCapacity: 256,
      renderState: {
        kind: 'full', entityCount: 200,
        transforms: new Float32Array(200 * 16).buffer,
        bounds: new Float32Array(200 * 4).buffer,
        renderMeta: new Uint32Array(200 * 2).buffer,
        texIndices: new Uint32Array(200).buffer,
        primParams: new Float32Array(200 * 8).buffer,
        entityIds: new Uint32Array(200).buffer,
        listenerX: 0, listenerY: 0, listenerZ: 0,
        ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
        transparentCount: 0, entityIdsGeneration: 1,
      },
    });
    expect(bridgeB.entityMapCapacity).toBe(256);
    expect(bridgeB.latestRenderState!.transforms.buffer.byteLength).toBe(256 * 16 * 4);

    wB.deliver({
      type: 'tick-done', seq: 2, tickCount: 2, entityMapCapacity: 256,
      renderState: {
        kind: 'unchanged', entityCount: 4,
        listenerX: 0, listenerY: 0, listenerZ: 0,
        ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
        transparentCount: 0, entityIdsGeneration: 2,
      },
    });

    bridgeB.compactWasm?.({ entityMap: true, renderState: true });
    expect(wB.postMessage).toHaveBeenLastCalledWith({ type: 'compact', entityMap: true, renderState: true });
    expect(bridgeB.latestRenderState!.transforms.buffer.byteLength).toBe(64 * 16 * 4);
    wB.deliver({ type: 'compact-done', entityMapCapacity: 4, wasmHeapBytes: 131_072 });
    expect(bridgeB.entityMapCapacity).toBe(4);
    expect(bridgeB.wasmHeapBytes).toBe(131_072);
    bridgeB.destroy();

    // Mode A
    FakeWorker.all = [];
    const canvas = { clientWidth: 800, clientHeight: 600, transferControlToOffscreen: () => ({}) } as unknown as HTMLCanvasElement;
    const bridgeA = createFullIsolationBridge(canvas);
    const ecsA = FakeWorker.all.find((w) => w.url.href.includes('engine-worker'))!;
    const renderA = FakeWorker.all.find((w) => w.url.href.includes('render-worker'))!;
    ecsA.deliver({ type: 'ready', features: { physics2d: false, devTools: false, physicsDebug: false }, entityMapCapacity: 256 });
    renderA.deliver({ type: 'prepared' });
    renderA.deliver({ type: 'ready' });
    await bridgeA.ready();
    expect(bridgeA.entityMapCapacity).toBe(256);

    bridgeA.compactWasm?.({ entityMap: true, renderState: true });
    expect(ecsA.postMessage).toHaveBeenLastCalledWith({ type: 'compact', entityMap: true, renderState: true });

    const { computeSharedRenderStateByteLength } = await import('./shared-render-state');
    const shrunkSab = new SharedArrayBuffer(computeSharedRenderStateByteLength(64));
    const shrunkWriter = new SharedRenderStateWriter(shrunkSab, 64, 1024);
    const mem = new WebAssembly.Memory({ initial: 1 });
    const mockWasm = {
      memory: mem,
      engine_gpu_entity_count: () => 4,
      engine_gpu_transforms_ptr: () => 4096,
      engine_gpu_transforms_f32_len: () => 64,
      engine_gpu_bounds_ptr: () => 4096,
      engine_gpu_bounds_f32_len: () => 16,
      engine_gpu_render_meta_ptr: () => 4096,
      engine_gpu_render_meta_len: () => 8,
      engine_gpu_tex_indices_ptr: () => 4096,
      engine_gpu_tex_indices_len: () => 4,
      engine_gpu_prim_params_ptr: () => 4096,
      engine_gpu_prim_params_f32_len: () => 32,
      engine_gpu_entity_ids_ptr: () => 4096,
      engine_gpu_entity_ids_len: () => 4,
      engine_listener_x: () => 0, engine_listener_y: () => 0, engine_listener_z: () => 0,
    } as unknown as WasmEngine;
    shrunkWriter.writeFromWasm(mockWasm, 'full', 9);
    ecsA.deliver({ type: 'compact-done', entityMapCapacity: 4, wasmHeapBytes: 65_536, sharedStateSab: shrunkSab, sharedStateCapacity: 64 });
    expect(bridgeA.entityMapCapacity).toBe(4);
    expect(bridgeA.latestRenderState?.entityCount).toBe(4);
    expect(bridgeA.latestRenderState?.tickCount).toBe(9);
    expect(bridgeA.latestRenderState?.transforms.buffer.byteLength).toBe(shrunkSab.byteLength);
    bridgeA.destroy();
  });

  it('Task 20: Mode A emits cleanup unload-texture on late RPC after timeout, blocks stale stateSeq snapshots, and allows double unload across pending loads', async () => {
    vi.useFakeTimers();
    try {
      const { bridge, ecs, render } = bootModeABridge({ rpcTimeoutMs: 500 });
      ecs.deliver({ type: 'ready', features: { physics2d: false, devTools: false, physicsDebug: false } });
      render.deliver({ type: 'prepared' });

      const makeSnap = (tier0Layers: number, stateSeq: number, ackSeq?: number) => ({
        compressedFormat: null as GPUTextureFormat | null,
        textureTiers: {
          compressedFormat: null as GPUTextureFormat | null,
          tiers: [64, 128, 256, 512].map((size, i) => ({
            size,
            layers: i === 0 ? tier0Layers : 0,
            allocated: i === 0 ? 16 : 0,
            overflowLayers: 0,
            overflowAllocated: 0,
          })),
        },
        tierUtilization: [tier0Layers > 1 ? (tier0Layers - 1) / 16 : 0, 0, 0, 0],
        stateSeq,
        ...(ackSeq !== undefined ? { ackSeq } : {}),
      });

      render.deliver({ type: 'ready', ...makeSnap(1, 0) });
      await bridge.ready();

      // 1. Timed-out loadTexture RPC resolving later must send cleanup unload-texture to worker
      const timedOutLoad = bridge.loadTexture!('slow.png');
      const slowReq = render.postMessage.mock.calls
        .filter((c) => (c[0] as { type: string }).type === 'load-texture')
        .at(-1)![0] as { requestId: number };

      vi.advanceTimersByTime(501);
      await expect(timedOutLoad).rejects.toThrow(/RPC timeout \(500ms\)/);

      const lateHandle = packTextureIndex(0, 1);
      render.deliver({
        type: 'texture-result',
        requestId: slowReq.requestId,
        ok: true,
        handle: lateHandle,
        info: {
          width: 64, height: 64, tier: 0, layer: 1, overflow: false,
          nearest: false, generation: 0, uvRect: [0, 0, 1, 1], mipCount: 1,
        },
        ...makeSnap(2, 1),
      });

      expect(render.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'unload-texture', handle: lateHandle }),
      );
      expect(bridge.getTextureInfo?.(lateHandle)).toBeNull();

      // 2. Concurrent loads p1 & p2 for same asset: p1 resolves -> unloadTexture -> stale snapshot blocked -> p2 resolves -> 2nd unloadTexture succeeds
      const p1 = bridge.loadTexture!('shared.png');
      const p2 = bridge.loadTexture!('shared.png');
      const reqs = render.postMessage.mock.calls
        .filter((c) => (c[0] as { type: string }).type === 'load-texture' && (c[0] as { url: string }).url.includes('shared.png'))
        .map((c) => (c[0] as { requestId: number }).requestId);
      expect(reqs).toHaveLength(2);

      const hShared = packTextureIndex(0, 2);
      const sharedInfo = {
        width: 64, height: 64, tier: 0, layer: 2, overflow: false,
        nearest: false, generation: 0, uvRect: [0, 0, 1, 1] as [number, number, number, number], mipCount: 1,
      };
      render.deliver({
        type: 'texture-result',
        requestId: reqs[0],
        ok: true,
        handle: hShared,
        info: sharedInfo,
        ...makeSnap(3, 2),
      });
      const h1 = await p1;
      expect(bridge.textureLayerCounts?.[0]).toBe(3);

      // First unloadTexture runs while p2 is still pending
      expect(bridge.unloadTexture?.(h1)).toBe(true);
      expect(bridge.textureLayerCounts?.[0]).toBe(1);

      // Stale worker snapshot with older stateSeq (<= 2) must not clobber the local unload
      render.deliver({ type: 'texture-state', ...makeSnap(3, 2) });
      expect(bridge.textureLayerCounts?.[0]).toBe(1);

      // Now p2 (pending load from before unload) resolves with stale stateSeq 2 -> must NOT block 2nd unloadTexture!
      render.deliver({
        type: 'texture-result',
        requestId: reqs[1],
        ok: true,
        handle: hShared,
        info: sharedInfo,
        ...makeSnap(3, 2),
      });
      const h2 = await p2;
      expect(bridge.unloadTexture?.(h2)).toBe(true);

      const unloadCalls = render.postMessage.mock.calls.filter(
        (c) => (c[0] as { type: string; handle?: number }).type === 'unload-texture' && (c[0] as { handle?: number }).handle === hShared,
      );
      expect(unloadCalls).toHaveLength(2);

      // 3. Concurrent loadTiledTexture timeout emits cleanup unload-tiled-texture, and unacked stateSeq (ackSeq < clientSeq) preserves optimistic unload
      const timedOutTiled = bridge.loadTiledTexture!('slow-tiled.png');
      const tiledReq = render.postMessage.mock.calls
        .filter((c) => (c[0] as { type: string }).type === 'load-tiled-texture')
        .at(-1)![0] as { requestId: number };
      vi.advanceTimersByTime(501);
      await expect(timedOutTiled).rejects.toThrow(/RPC timeout \(500ms\)/);

      const tileH = packTextureIndex(3, 1);
      render.deliver({
        type: 'tiled-texture-result',
        requestId: tiledReq.requestId,
        ok: true,
        width: 1024,
        height: 512,
        cols: 2,
        rows: 1,
        tileSize: 512,
        tiles: [{ handle: tileH, col: 0, row: 0, width: 512, height: 512, uvRect: [0, 0, 1, 1] }],
        tileInfos: [{
          width: 512, height: 512, tier: 3, layer: 1, overflow: false,
          nearest: false, generation: 0, uvRect: [0, 0, 1, 1], mipCount: 1,
        }],
        ...makeSnap(1, 3),
      });
      expect(render.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'unload-tiled-texture', handles: [tileH] }),
      );

      // 4. Unacked worker snapshot (ackSeq < clientSeq) from an in-flight Tier 1 load preserves Tier 0 local unload
      const pTier0 = bridge.loadTexture!('t0.png');
      const reqT0 = render.postMessage.mock.calls
        .filter((c) => (c[0] as { type: string }).type === 'load-texture')
        .at(-1)![0] as { requestId: number };
      const hT0 = packTextureIndex(0, 1);
      render.deliver({
        type: 'texture-result',
        requestId: reqT0.requestId,
        ok: true,
        handle: hT0,
        info: {
          width: 64, height: 64, tier: 0, layer: 1, overflow: false,
          nearest: false, generation: 0, uvRect: [0, 0, 1, 1], mipCount: 1,
        },
        ...makeSnap(2, 3, 2),
      });
      await pTier0;

      const pTier1 = bridge.loadTexture!('t1.png');
      const reqT1 = render.postMessage.mock.calls
        .filter((c) => (c[0] as { type: string }).type === 'load-texture')
        .at(-1)![0] as { requestId: number };

      expect(bridge.unloadTexture?.(hT0)).toBe(true);
      expect(bridge.textureLayerCounts?.[0]).toBe(1);

      const hT1 = packTextureIndex(1, 1);
      const snapRace = makeSnap(2, 4, 2);
      snapRace.textureTiers.tiers[1] = { size: 128, layers: 2, allocated: 16, overflowLayers: 0, overflowAllocated: 0 };
      snapRace.tierUtilization = [1 / 16, 1 / 16, 0, 0];
      render.deliver({
        type: 'texture-result',
        requestId: reqT1.requestId,
        ok: true,
        handle: hT1,
        info: {
          width: 128, height: 128, tier: 1, layer: 1, overflow: false,
          nearest: false, generation: 0, uvRect: [0, 0, 1, 1], mipCount: 1,
        },
        ...snapRace,
      });
      await pTier1;
      // Tier 0 stayed 1 (not reverted to 2 by unacked snapshot) while Tier 1 updated to 2
      expect(bridge.textureLayerCounts?.[0]).toBe(1);
      expect(bridge.textureLayerCounts?.[1]).toBe(2);

      bridge.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('enforces maxInFlightTicks flow-control in Modes A and B without losing queued commands (C1.5)', () => {
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('MessageChannel', FakeChannel);
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('window', { devicePixelRatio: 1 });

    // Mode B with maxInFlightTicks = 2
    FakeWorker.all = [];
    const bB = createWorkerBridge({ maxInFlightTicks: 2 } as any);
    const wB = FakeWorker.all[0];
    bB.commandBuffer.spawnEntity(1, true);
    bB.tick(1 / 60); // inFlight = 1 (seq 1)
    bB.tick(1 / 60); // inFlight = 2 (seq 2)
    bB.commandBuffer.setPosition(1, 5, 6, 0);
    bB.tick(1 / 60); // skipped because 2 ticks already in flight

    const sentTicksB1 = wB.postMessage.mock.calls.filter((c) => (c[0] as { type: string }).type === 'tick');
    expect(sentTicksB1).toHaveLength(2);

    // Ack seq 1 -> frees a slot -> next tick sends seq 3
    wB.deliver({ type: 'tick-done', seq: 1, tickCount: 1 });
    bB.tick(1 / 60);
    const sentTicksB2 = wB.postMessage.mock.calls.filter((c) => (c[0] as { type: string }).type === 'tick');
    expect(sentTicksB2).toHaveLength(3);
    expect((sentTicksB2[2][0] as { seq: number }).seq).toBe(3);
    bB.destroy();

    // Mode A with maxInFlightTicks = 1
    FakeWorker.all = [];
    const canvas = {
      clientWidth: 800,
      clientHeight: 600,
      transferControlToOffscreen: () => ({}),
    } as unknown as HTMLCanvasElement;
    const bA = createFullIsolationBridge(canvas, { maxInFlightTicks: 1 } as any);
    const ecsA = FakeWorker.all.find((w) => w.url.href.includes('engine-worker'))!;
    bA.tick(1 / 60); // seq 1
    bA.tick(1 / 60); // capped
    expect(ecsA.postMessage.mock.calls.filter((c) => (c[0] as { type: string }).type === 'tick')).toHaveLength(1);
    ecsA.deliver({ type: 'tick-done', seq: 1, tickCount: 1 });
    bA.tick(1 / 60); // seq 2 allowed
    expect(ecsA.postMessage.mock.calls.filter((c) => (c[0] as { type: string }).type === 'tick')).toHaveLength(2);
    bA.destroy();
  });

  it('forwards C2.1 loopConfig, stepTicks, interpolationAlpha, and on-demand renderMode across Modes A, B, and C', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('MessageChannel', FakeChannel);
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('window', { devicePixelRatio: 1 });

    // Mode B
    FakeWorker.all = [];
    const bB = createWorkerBridge({
      loopConfig: { fixedTimestep: 1 / 120, maxSubSteps: 6, timeScale: 0.5, interpolation: true },
    });
    const wB = FakeWorker.all[0];
    const initB = wB.postMessage.mock.calls.find((c) => (c[0] as { type: string }).type === 'init')?.[0] as Record<string, unknown>;
    expect(initB.loopConfig).toEqual({ fixedTimestep: 1 / 120, maxSubSteps: 6, timeScale: 0.5, interpolation: true });
    bB.setLoopConfig?.({ timeScale: 2 });
    expect(wB.postMessage).toHaveBeenCalledWith({ type: 'loop-config', config: { timeScale: 2 } });
    bB.stepTicks?.(4);
    const stepMsgB = wB.postMessage.mock.calls.find((c) => (c[0] as { type: string }).type === 'step-ticks')?.[0] as Record<string, unknown>;
    expect(stepMsgB.ticks).toBe(4);
    wB.deliver({ type: 'tick-done', seq: stepMsgB.seq, tickCount: 4, interpolationAlpha: 0.375 });
    expect(bB.interpolationAlpha).toBeCloseTo(0.375, 5);
    bB.destroy();

    // Mode A on-demand + heartbeat supervisor expectation
    vi.useFakeTimers();
    try {
      FakeWorker.all = [];
      const canvas = {
        clientWidth: 800,
        clientHeight: 600,
        transferControlToOffscreen: () => ({}),
      } as unknown as HTMLCanvasElement;
      const timeouts: number[] = [];
      const bA = createFullIsolationBridge(canvas, {
        renderMode: 'on-demand',
        loopConfig: { fixedTimestep: 0, interpolation: false },
        onWorkerTimeout: (id) => timeouts.push(id),
      });
      const ecsA = FakeWorker.all.find((w) => w.url.href.includes('engine-worker'))!;
      const renderA = FakeWorker.all.find((w) => w.url.href.includes('render-worker'))!;

      const initA = ecsA.postMessage.mock.calls.find((c) => (c[0] as { type: string }).type === 'init')?.[0] as Record<string, unknown>;
      expect(initA.loopConfig).toEqual({ fixedTimestep: 0, interpolation: false });

      ecsA.deliver({ type: 'ready', features: { physics2d: false, compiled: true } });
      renderA.deliver({ type: 'prepared', gpuProfilingSupported: false });
      expect(renderA.postMessage).toHaveBeenCalledWith({ type: 'set-render-mode', mode: 'on-demand' });

      // Advance supervisor >3s without RenderWorker RAF frames: Worker 2 must NOT timeout while on-demand
      vi.advanceTimersByTime(5000);
      expect(timeouts).not.toContain(2);

      bA.requestRender?.();
      expect(renderA.postMessage).toHaveBeenCalledWith({ type: 'request-render' });
      bA.setRenderMode?.('continuous');
      expect(renderA.postMessage).toHaveBeenCalledWith({ type: 'set-render-mode', mode: 'continuous' });

      bA.stepTicks?.(3);
      const stepMsgA = ecsA.postMessage.mock.calls.find((c) => (c[0] as { type: string }).type === 'step-ticks')?.[0] as Record<string, unknown>;
      expect(stepMsgA.ticks).toBe(3);
      ecsA.deliver({ type: 'tick-done', seq: stepMsgA.seq, tickCount: 3, interpolationAlpha: 0.75 });
      expect(bA.interpolationAlpha).toBeCloseTo(0.75, 5);
      bA.destroy();
    } finally {
      vi.useRealTimers();
    }

    // Mode C
    const glue = fakeWasmModule(1);
    const setFixed = vi.fn();
    const setMaxSub = vi.fn();
    const setScale = vi.fn();
    const setInterp = vi.fn();
    const stepWasm = vi.fn();
    (glue as Record<string, unknown>).engine_set_fixed_timestep = setFixed;
    (glue as Record<string, unknown>).engine_set_max_sub_steps = setMaxSub;
    (glue as Record<string, unknown>).engine_set_time_scale = setScale;
    (glue as Record<string, unknown>).engine_set_interpolation = setInterp;
    (glue as Record<string, unknown>).engine_step_ticks = stepWasm;
    (glue as Record<string, unknown>).engine_interpolation_alpha = () => 0.25;

    const bC = await createDirectBridge(async () => ({ glue, output: {} }), {
      loopConfig: { fixedTimestep: 1 / 120, maxSubSteps: 8, timeScale: 0.5, interpolation: true },
    });
    expect(setFixed).toHaveBeenCalledWith(1 / 120);
    expect(setMaxSub).toHaveBeenCalledWith(8);
    expect(setScale).toHaveBeenCalledWith(0.5);
    expect(setInterp).toHaveBeenCalledWith(1);

    bC.stepTicks?.(2);
    expect(stepWasm).toHaveBeenCalledWith(2);
    expect(bC.interpolationAlpha).toBeCloseTo(0.25, 5);
    bC.destroy();
  });

  it('C2.2: reset(), snapshotCreate(), and snapshotRestore() work across Modes A, B, and C', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('MessageChannel', FakeChannel);
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('window', { devicePixelRatio: 1 });

    // Mode B
    FakeWorker.all = [];
    const bB = createWorkerBridge();
    const wB = FakeWorker.all[0];
    const pResetB = bB.reset!();
    const resetMsgB = wB.postMessage.mock.calls.find((c) => (c[0] as { type: string }).type === 'reset')![0] as { requestId: number };
    wB.deliver({ type: 'reset-done', requestId: resetMsgB.requestId });
    await pResetB;

    const pCreateB = bB.snapshotCreate!();
    const createMsgB = wB.postMessage.mock.calls.find((c) => (c[0] as { type: string }).type === 'snapshot-create')![0] as { requestId: number };
    wB.deliver({
      type: 'snapshot-create-result',
      requestId: createMsgB.requestId,
      ok: true,
      data: new Uint8Array([9, 8, 7]).buffer,
      entityIds: [0, 2],
    });
    const snapB = await pCreateB;
    expect(snapB?.wasmBytes).toEqual(new Uint8Array([9, 8, 7]));
    expect(snapB?.entityIds).toEqual([0, 2]);

    const pRestoreB = bB.snapshotRestore!(new Uint8Array([9, 8, 7]));
    const restoreMsgB = wB.postMessage.mock.calls.find((c) => (c[0] as { type: string }).type === 'snapshot-restore')![0] as { requestId: number };
    wB.deliver({ type: 'snapshot-restore-result', requestId: restoreMsgB.requestId, ok: true, entityIds: [0, 2] });
    expect(await pRestoreB).toEqual({ ok: true, entityIds: [0, 2] });
    bB.destroy();

    // Mode A
    FakeWorker.all = [];
    const canvas = { clientWidth: 800, clientHeight: 600, transferControlToOffscreen: () => ({}) } as unknown as HTMLCanvasElement;
    const bA = createFullIsolationBridge(canvas);
    const ecsA = FakeWorker.all.find((w) => w.url.href.includes('engine-worker'))!;
    const pResetA = bA.reset!();
    const resetMsgA = ecsA.postMessage.mock.calls.find((c) => (c[0] as { type: string }).type === 'reset')![0] as { requestId: number };
    ecsA.deliver({ type: 'reset-done', requestId: resetMsgA.requestId });
    await pResetA;
    bA.destroy();

    // Mode C
    const glue = fakeWasmModule(1);
    const resetWasm = vi.fn();
    const restoreWasm = vi.fn(() => true);
    (glue as Record<string, unknown>).engine_reset = resetWasm;
    (glue as Record<string, unknown>).snapshotCreate = () => new Uint8Array([5, 6]);
    (glue as Record<string, unknown>).snapshotRestore = restoreWasm;
    const bC = await createDirectBridge(async () => ({ glue, output: {} }));
    await bC.reset!();
    expect(resetWasm).toHaveBeenCalledTimes(1);
    const snapC = await bC.snapshotCreate!();
    expect(snapC?.wasmBytes).toEqual(new Uint8Array([5, 6]));
    const resC = await bC.snapshotRestore!(new Uint8Array([5, 6]));
    expect(resC.ok).toBe(true);
    expect(restoreWasm).toHaveBeenCalledWith(new Uint8Array([5, 6]));
    bC.destroy();
  });
});
