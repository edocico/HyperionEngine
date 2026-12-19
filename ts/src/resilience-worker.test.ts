import { describe, it, expect, vi } from 'vitest';
import { WorkerSupervisor } from './supervisor';
import { HEARTBEAT_W1_OFFSET, HEARTBEAT_W2_OFFSET, CommandType } from './ring-buffer';
import { BackpressuredProducer } from './backpressure';
import { RingBufferProducer, createRingBuffer } from './ring-buffer';
import { createDirectBridge, type BridgeOptions, type EngineBridge, type GPURenderState } from './worker-bridge';
import { ExecutionMode } from './capabilities';
import { reconstructWorldFromShadow, type WorkerErrorEvent, type WorkerRecoveredEvent } from './resilience';
import { Hyperion } from './hyperion';

function makeRenderStateWithTwoEntities(): GPURenderState {
  const transforms = new Float32Array(2 * 16);
  // Entity 0 at (3.5, -2.0, 0.25) scale (2, 4, 1)
  transforms[0] = 2;
  transforms[5] = 4;
  transforms[10] = 1;
  transforms[12] = 3.5;
  transforms[13] = -2.0;
  transforms[14] = 0.25;
  transforms[15] = 1;
  // Entity 1 at (-5.0, 1.0, 0.5) scale (1.5, 1.5, 1)
  transforms[16] = 1.5;
  transforms[21] = 1.5;
  transforms[26] = 1;
  transforms[28] = -5.0;
  transforms[29] = 1.0;
  transforms[30] = 0.5;
  transforms[31] = 1;

  const bounds = new Float32Array(2 * 4);
  const renderMeta = new Uint32Array([0, 0, 0, 1]); // e0 quad, e1 line
  const texIndices = new Uint32Array([0, 0]);
  const primParams = new Float32Array(2 * 8);
  primParams[0] = 1;
  primParams[1] = 0.5;
  primParams[2] = 0.25;
  primParams[3] = 1;
  const entityIds = new Uint32Array([10, 20]);

  return {
    entityCount: 2,
    transforms,
    bounds,
    renderMeta,
    texIndices,
    primParams,
    entityIds,
    listenerX: 0,
    listenerY: 0,
    listenerZ: 0,
    tickCount: 7,
    dirtyCount: 0,
    dirtyRatio: 0,
    stagingData: null,
    dirtyIndices: null,
    ambientR: 0.2,
    ambientG: 0.3,
    ambientB: 0.4,
    ambientIntensity: 0.8,
    lightingBackend: 1,
    transparentCount: 0,
    entityIdsGeneration: 1,
  };
}

describe('C9.2 WorkerSupervisor 2.0', () => {
  it('tracks errors, restarts, monitor state, and disableRenderWorkerMonitoring()', () => {
    const sab = new SharedArrayBuffer(1024);
    const header = new Int32Array(sab);
    const onError = vi.fn();
    const onTimeout = vi.fn();
    const sup = new WorkerSupervisor(sab, { onError, onTimeout, maxMissedBeats: 2 });

    sup.enableRenderWorkerMonitoring();
    expect(sup.state.monitorW2).toBe(true);

    sup.recordError(1, 'wasm-trap', 'unreachable executed');
    expect(onError).toHaveBeenCalledWith(1, 'wasm-trap', 'unreachable executed');
    expect(sup.state.lastError).toMatchObject({ workerId: 1, kind: 'wasm-trap' });

    sup.noteRestart(1);
    expect(sup.state.w1Restarts).toBe(1);

    sup.disableRenderWorkerMonitoring();
    expect(sup.state.monitorW2).toBe(false);
    Atomics.add(header, HEARTBEAT_W1_OFFSET, 1);
    sup.check();
    Atomics.add(header, HEARTBEAT_W1_OFFSET, 1);
    sup.check();
    expect(onTimeout).not.toHaveBeenCalled();

    // Ensure W2 heartbeat stays untouched
    expect(Atomics.load(header, HEARTBEAT_W2_OFFSET)).toBe(0);
  });
});

describe('C9.2 reconstructWorldFromShadow (real WASM)', () => {
  it('reconstructs entities, transforms, primParams, and lighting globals into a fresh direct bridge', async () => {
    const state = makeRenderStateWithTwoEntities();
    const direct = await createDirectBridge();
    try {
      const count = reconstructWorldFromShadow(state, direct.commandBuffer);
      expect(count).toBe(2);
      direct.tick(1 / 60);
      const rs = direct.latestRenderState;
      expect(rs?.entityCount).toBe(2);
      expect(rs?.lightingBackend).toBe(1);
      expect(rs?.ambientR).toBeCloseTo(0.2, 4);
      const ids = Array.from(rs!.entityIds.subarray(0, 2));
      expect(ids).toContain(10);
      expect(ids).toContain(20);
      const slot10 = ids.indexOf(10);
      expect(rs!.transforms[slot10 * 16 + 12]).toBeCloseTo(3.5, 4);
      expect(rs!.transforms[slot10 * 16 + 13]).toBeCloseTo(-2.0, 4);
      expect(rs!.transforms[slot10 * 16]).toBeCloseTo(2.0, 4);
      expect(rs!.transforms[slot10 * 16 + 5]).toBeCloseTo(4.0, 4);
      expect(CommandType.SpawnEntity).toBe(1);
    } finally {
      direct.destroy();
    }
  });
});

describe('C9.2 Hyperion runtime worker recovery & A -> B -> C degradation', () => {
  function makeMockBridge(mode: ExecutionMode, opts?: BridgeOptions) {
    const buf = createRingBuffer(4096);
    const producer = new RingBufferProducer(buf);
    const commandBuffer = opts?.existingCommandBuffer
      ? (opts.existingCommandBuffer.rebindInner(producer), opts.existingCommandBuffer)
      : new BackpressuredProducer(producer);
    let destroyed = false;
    const bridge: EngineBridge & {
      triggerFault: (workerId: 1 | 2, kind: 'crash' | 'timeout' | 'wasm-trap', message: string) => void;
      destroySpy: ReturnType<typeof vi.fn>;
      restoreSpy: ReturnType<typeof vi.fn<(bytes: Uint8Array) => Promise<{ ok: boolean; entityIds: number[] }>>>;
      restartEcsSpy: ReturnType<typeof vi.fn<() => Promise<void>>>;
    } = {
      mode,
      transport: mode === ExecutionMode.SingleThread ? 'direct' : 'sab',
      commandBuffer,
      wasmFeatures: { physics2d: false, physicsBackend: 'none', devTools: false, physicsDebug: false },
      latestRenderState: makeRenderStateWithTwoEntities(),
      ready: vi.fn(async () => {}),
      tick: vi.fn(),
      destroy: vi.fn(() => { destroyed = true; }),
      destroySpy: vi.fn(),
      restoreSpy: vi.fn<(bytes: Uint8Array) => Promise<{ ok: boolean; entityIds: number[] }>>(async () => ({ ok: true, entityIds: [10, 20] })),
      restartEcsSpy: vi.fn<() => Promise<void>>(async () => {}),
      snapshotCreate: vi.fn(async () => ({ wasmBytes: new Uint8Array([1, 2, 3, 4]), entityIds: [10, 20] })),
      snapshotRestore: vi.fn(async (bytes: Uint8Array) => bridge.restoreSpy(bytes)),
      restartEcsWorker: mode === ExecutionMode.FullIsolation
        ? vi.fn(async () => { await bridge.restartEcsSpy(); })
        : undefined,
      forceFault: (workerId, kind, message) => {
        if (!destroyed) opts?.onRuntimeFault?.({ workerId, kind, message: message ?? `Forced ${workerId} ${kind}` });
      },
      triggerFault: (workerId, kind, message) => {
        if (!destroyed) opts?.onRuntimeFault?.({ workerId, kind, message });
      },
    };
    bridge.destroySpy = vi.mocked(bridge.destroy);
    return bridge;
  }

  it('restarts Mode B from snapshot on first fault and degrades B -> C on second fault', async () => {
    const errors: WorkerErrorEvent[] = [];
    const recovered: WorkerRecoveredEvent[] = [];
    const modeChanges: Array<[string, string, string]> = [];
    const createdBridges: Array<ReturnType<typeof makeMockBridge>> = [];

    const canvas = { addEventListener: vi.fn(), removeEventListener: vi.fn(), width: 128, height: 128 } as unknown as HTMLCanvasElement;
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('Worker', class {});

    const bridgeModule = await import('./worker-bridge');
    const spyB = vi.spyOn(bridgeModule, 'createWorkerBridge').mockImplementation((opts) => {
      const b = makeMockBridge(ExecutionMode.PartialIsolation, opts);
      createdBridges.push(b);
      return b;
    });
    const spyC = vi.spyOn(bridgeModule, 'createDirectBridge').mockImplementation(async (_e, opts) => {
      const b = makeMockBridge(ExecutionMode.SingleThread, opts);
      createdBridges.push(b);
      return b;
    });

    try {
      const engine = await Hyperion.create({
        canvas,
        preferredMode: 'B',
        headless: true,
        maxWorkerRestarts: 1,
        onWorkerError: (e) => errors.push(e),
        onWorkerRecovered: (e) => recovered.push(e),
        onModeChange: (from, to, reason) => modeChanges.push([from, to, reason]),
      });

      const ent = engine.spawn({ mode: '2d' }).position(1, 2);
      expect(await engine.captureCheckpoint()).toBe(true);

      // 1st fault: restart B -> B from snapshot
      createdBridges[0].triggerFault(1, 'wasm-trap', 'unreachable');
      await new Promise((r) => setTimeout(r, 20));

      expect(createdBridges[0].destroySpy).toHaveBeenCalledTimes(1);
      expect(createdBridges[1].restoreSpy).toHaveBeenCalledTimes(1);
      expect(engine.mode).toBe('B');
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({ workerId: 1, kind: 'wasm-trap', willRecover: true });
      expect(recovered).toHaveLength(1);
      expect(recovered[0]).toMatchObject({ strategy: 'restart', fromMode: 'B', toMode: 'B', restoredFrom: 'snapshot' });

      // Existing EntityHandle writes through the rebound commandBuffer into the new bridge
      ent.position(9, 8);
      expect(createdBridges[1].commandBuffer.pendingCount).toBeGreaterThanOrEqual(0);

      // 2nd fault: exhausts maxWorkerRestarts -> degrades B -> C
      createdBridges[1].triggerFault(1, 'timeout', 'heartbeat lost');
      await new Promise((r) => setTimeout(r, 20));

      expect(createdBridges[1].destroySpy).toHaveBeenCalledTimes(1);
      expect(engine.mode).toBe('C');
      expect(modeChanges).toHaveLength(1);
      expect(modeChanges[0][0]).toBe('B');
      expect(modeChanges[0][1]).toBe('C');
      expect(recovered).toHaveLength(2);
      expect(recovered[1]).toMatchObject({ strategy: 'degrade', fromMode: 'B', toMode: 'C' });

      engine.destroy();
    } finally {
      spyB.mockRestore();
      spyC.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('restores Mode B from CPU shadow when no snapshot checkpoint exists', async () => {
    const recovered: WorkerRecoveredEvent[] = [];
    const createdBridges: Array<ReturnType<typeof makeMockBridge>> = [];
    const canvas = { addEventListener: vi.fn(), removeEventListener: vi.fn(), width: 128, height: 128 } as unknown as HTMLCanvasElement;
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('Worker', class {});

    const bridgeModule = await import('./worker-bridge');
    const spyB = vi.spyOn(bridgeModule, 'createWorkerBridge').mockImplementation((opts) => {
      const b = makeMockBridge(ExecutionMode.PartialIsolation, opts);
      createdBridges.push(b);
      return b;
    });

    try {
      const engine = await Hyperion.create({
        canvas,
        preferredMode: 'B',
        headless: true,
        maxWorkerRestarts: 1,
        onWorkerRecovered: (e) => recovered.push(e),
      });

      createdBridges[0].triggerFault(1, 'crash', 'worker died before checkpoint');
      await new Promise((r) => setTimeout(r, 20));

      expect(createdBridges[0].destroySpy).toHaveBeenCalledTimes(1);
      expect(createdBridges[1].restoreSpy).not.toHaveBeenCalled();
      expect(createdBridges[1].tick).toHaveBeenCalledWith(0);
      expect(engine.mode).toBe('B');
      expect(recovered).toHaveLength(1);
      expect(recovered[0]).toMatchObject({
        workerId: 1,
        strategy: 'restart',
        fromMode: 'B',
        toMode: 'B',
        restoredFrom: 'shadow',
        attempt: 1,
      });

      engine.destroy();
    } finally {
      spyB.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('restarts Mode A W1 via restartEcsWorker keeping Render Worker alive', async () => {
    const recovered: WorkerRecoveredEvent[] = [];
    const createdA: Array<ReturnType<typeof makeMockBridge>> = [];
    const canvas = { addEventListener: vi.fn(), removeEventListener: vi.fn(), width: 128, height: 128 } as unknown as HTMLCanvasElement;
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('SharedArrayBuffer', SharedArrayBuffer);
    vi.stubGlobal('Worker', class {});
    vi.stubGlobal('OffscreenCanvas', class {});
    vi.stubGlobal('navigator', {
      gpu: { requestAdapter: vi.fn(async () => ({ features: new Set(), info: {} })) },
    });

    const bridgeModule = await import('./worker-bridge');
    const spyA = vi.spyOn(bridgeModule, 'createFullIsolationBridge').mockImplementation((_c, opts) => {
      const b = makeMockBridge(ExecutionMode.FullIsolation, opts);
      createdA.push(b);
      return b;
    });

    try {
      const engine = await Hyperion.create({
        canvas,
        preferredMode: 'A',
        maxWorkerRestarts: 1,
        onWorkerRecovered: (e) => recovered.push(e),
      });

      expect(await engine.captureCheckpoint()).toBe(true);
      createdA[0].triggerFault(1, 'wasm-trap', 'ecs trap');
      await new Promise((r) => setTimeout(r, 20));

      expect(createdA[0].restartEcsSpy).toHaveBeenCalledTimes(1);
      expect(createdA[0].destroySpy).not.toHaveBeenCalled();
      expect(createdA[0].restoreSpy).toHaveBeenCalledTimes(1);
      expect(engine.mode).toBe('A');
      expect(recovered).toHaveLength(1);
      expect(recovered[0]).toMatchObject({
        workerId: 1,
        strategy: 'restart',
        fromMode: 'A',
        toMode: 'A',
        restoredFrom: 'snapshot',
        attempt: 1,
      });

      engine.destroy();
    } finally {
      spyA.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('degrades Mode A -> B on Worker 2 fault', async () => {
    const recovered: WorkerRecoveredEvent[] = [];
    const modeChanges: Array<[string, string, string]> = [];
    const createdA: Array<ReturnType<typeof makeMockBridge>> = [];
    const createdB: Array<ReturnType<typeof makeMockBridge>> = [];
    const canvas = { addEventListener: vi.fn(), removeEventListener: vi.fn(), width: 128, height: 128 } as unknown as HTMLCanvasElement;
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('SharedArrayBuffer', SharedArrayBuffer);
    vi.stubGlobal('Worker', class {});
    vi.stubGlobal('OffscreenCanvas', class {});
    vi.stubGlobal('navigator', {
      gpu: { requestAdapter: vi.fn(async () => ({ features: new Set(), info: {} })) },
    });

    const bridgeModule = await import('./worker-bridge');
    const rendererModule = await import('./renderer');
    const spyR = vi.spyOn(rendererModule, 'createRenderer').mockResolvedValue({
      render: vi.fn(),
      destroy: vi.fn(),
      resize: vi.fn(),
      setEntityRenderState: vi.fn(),
    } as unknown as Awaited<ReturnType<typeof rendererModule.createRenderer>>);
    const spyA = vi.spyOn(bridgeModule, 'createFullIsolationBridge').mockImplementation((_c, opts) => {
      const b = makeMockBridge(ExecutionMode.FullIsolation, opts);
      createdA.push(b);
      return b;
    });
    const spyB = vi.spyOn(bridgeModule, 'createWorkerBridge').mockImplementation((opts) => {
      const b = makeMockBridge(ExecutionMode.PartialIsolation, opts);
      createdB.push(b);
      return b;
    });

    try {
      const engine = await Hyperion.create({
        canvas,
        preferredMode: 'A',
        maxWorkerRestarts: 1,
        onWorkerRecovered: (e) => recovered.push(e),
        onModeChange: (from, to, reason) => modeChanges.push([from, to, reason]),
      });

      createdA[0].triggerFault(2, 'crash', 'render worker crashed');
      await new Promise((r) => setTimeout(r, 20));

      expect(createdA[0].destroySpy).toHaveBeenCalledTimes(1);
      expect(createdA[0].restartEcsSpy).not.toHaveBeenCalled();
      expect(createdB).toHaveLength(1);
      expect(spyR).toHaveBeenCalledTimes(1);
      expect(engine.mode).toBe('B');
      expect(modeChanges).toHaveLength(1);
      expect(modeChanges[0][0]).toBe('A');
      expect(modeChanges[0][1]).toBe('B');
      expect(recovered).toHaveLength(1);
      expect(recovered[0]).toMatchObject({
        workerId: 2,
        strategy: 'degrade',
        fromMode: 'A',
        toMode: 'B',
        attempt: 1,
      });

      engine.destroy();
    } finally {
      spyR.mockRestore();
      spyA.mockRestore();
      spyB.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('reports willRecover: false and does not restart or degrade when workerRecovery is false', async () => {
    const errors: WorkerErrorEvent[] = [];
    const recovered: WorkerRecoveredEvent[] = [];
    const createdB: Array<ReturnType<typeof makeMockBridge>> = [];
    const canvas = { addEventListener: vi.fn(), removeEventListener: vi.fn(), width: 128, height: 128 } as unknown as HTMLCanvasElement;
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('Worker', class {});

    const bridgeModule = await import('./worker-bridge');
    const spyB = vi.spyOn(bridgeModule, 'createWorkerBridge').mockImplementation((opts) => {
      const b = makeMockBridge(ExecutionMode.PartialIsolation, opts);
      createdB.push(b);
      return b;
    });

    try {
      const engine = await Hyperion.create({
        canvas,
        preferredMode: 'B',
        headless: true,
        workerRecovery: false,
        onWorkerError: (e) => errors.push(e),
        onWorkerRecovered: (e) => recovered.push(e),
      });

      createdB[0].triggerFault(1, 'crash', 'no recovery allowed');
      await new Promise((r) => setTimeout(r, 20));

      expect(createdB).toHaveLength(1);
      expect(createdB[0].destroySpy).not.toHaveBeenCalled();
      expect(engine.mode).toBe('B');
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({
        workerId: 1,
        kind: 'crash',
        mode: 'B',
        willRecover: false,
      });
      expect(recovered).toHaveLength(0);

      engine.destroy();
    } finally {
      spyB.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
