import { describe, it, expect, vi } from 'vitest';
import { loadEngineGlue, featuresOf, type WasmBuild } from './wasm-loader';
import { parseTLV } from './debug/tlv-parser';
import { Hyperion } from './hyperion';
import { createDirectBridge } from './worker-bridge';
import { createEngineWorkerRuntime, type EngineWorkerOutMessage } from './engine-worker-runtime';

function makeStubCanvas(): HTMLCanvasElement {
  return {
    width: 128,
    height: 128,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  } as unknown as HTMLCanvasElement;
}

describe('C10.2 core-dev WASM build & real TLV RPC', () => {
  it('loads core-dev WASM build with devTools feature and debugGetComponents helper', async () => {
    const { glue } = await loadEngineGlue('core-dev' as WasmBuild);
    const features = featuresOf(glue);
    expect(features.devTools).toBe(true);
    expect(features.physics2d).toBe(false);

    const engine = glue as {
      engine_init(): void;
      engine_update(dt: number): void;
      debugGetComponents?(id: number): Uint8Array;
    };
    engine.engine_init();
    expect(typeof engine.debugGetComponents).toBe('function');
  });

  it('exposes engine.debug.getEntityComponents(id) via Hyperion devToolsWasm in Mode C', async () => {
    const engine = await Hyperion.create({
      canvas: makeStubCanvas(),
      preferredMode: 'C',
      headless: true,
      devToolsWasm: true,
    } as never);

    try {
      expect(engine.wasmFeatures.devTools).toBe(true);
      const ent = engine.spawn({ mode: '2d' }).position(12, -34).scale(2, 3);
      engine.step(1 / 60);

      const comps = await (engine.debug as unknown as {
        getEntityComponents(id: number): Promise<Array<{ type: number; name: string; values: Record<string, unknown> }> | null>;
      }).getEntityComponents(ent.id);

      expect(comps).not.toBeNull();
      expect(Array.isArray(comps)).toBe(true);
      const names = comps!.map((c) => c.name);
      expect(names).toContain('ExternalId');
      expect(names).toContain('RenderPrimitive');
      expect(names.some((n) => n === 'Transform2D' || n === 'Position')).toBe(true);

      const unknown = await (engine.debug as unknown as {
        getEntityComponents(id: number): Promise<unknown[] | null>;
      }).getEntityComponents(999_999);
      expect(unknown).toEqual([]);
    } finally {
      engine.destroy();
    }
  });

  it('returns null from engine.debug.getEntityComponents(id) on non-dev-tools core build', async () => {
    const bridge = await createDirectBridge();
    const engine = Hyperion.fromParts(
      {
        canvas: makeStubCanvas(),
        maxEntities: 1024,
        commandBufferSize: 64 * 1024,
        backpressure: 'retry-queue',
        preferredMode: 'C',
        scatterThreshold: 0.3,
        physicsConfig: { unitsPerMeter: 1, gravity: { x: 0, y: -9.81 } },
        physics: false,
        headless: true,
        workerRecovery: true,
        maxWorkerRestarts: 1,
        snapshotCheckpointIntervalTicks: 60,
        deviceLostRecovery: true,
        maxDeviceRecoveryAttempts: 3,
      },
      bridge,
      null,
    );

    try {
      const ent = engine.spawn({ mode: '2d' });
      engine.step(1 / 60);
      const comps = await (engine.debug as unknown as {
        getEntityComponents(id: number): Promise<unknown[] | null>;
      }).getEntityComponents(ent.id);
      expect(comps).toBeNull();
    } finally {
      engine.destroy();
    }
  });

  it('serves debug-get-components RPC in createEngineWorkerRuntime for core-dev and rejects on core', async () => {
    const messagesDev: EngineWorkerOutMessage[] = [];
    const runtimeDev = createEngineWorkerRuntime({
      post: (msg) => { messagesDev.push(msg); },
      loadWasm: (b) => loadEngineGlue(b),
    });
    await runtimeDev.onMessage({ type: 'init', build: 'core-dev' as WasmBuild, transport: 'transferable' });
    const readyDev = messagesDev.find((m) => m.type === 'ready');
    expect(readyDev && readyDev.type === 'ready' ? readyDev.features.devTools : false).toBe(true);

    // Spawn entity #7 via raw Binary Protocol v2 command batch
    const batch = new Uint8Array(12);
    const dv = new DataView(batch.buffer);
    batch[0] = 1; // SpawnEntity
    batch[1] = 0; // flags = 0 (not batch-cont)
    dv.setUint16(2, 1, true); // payload len = 1
    dv.setUint32(4, 7, true); // entityId = 7
    batch[8] = 1; // spawn 2D payload
    await runtimeDev.onMessage({
      type: 'tick',
      dt: 1 / 60,
      commandBytes: batch.buffer,
      commandByteLength: batch.byteLength,
    });

    await runtimeDev.onMessage({
      type: 'debug-get-components',
      requestId: 42,
      entityId: 7,
    } as never);
    const resDev = messagesDev.find((m) => (m as { type: string }).type === 'debug-get-components-result') as
      | { type: string; requestId: number; ok: boolean; data: ArrayBuffer | null }
      | undefined;
    expect(resDev?.ok).toBe(true);
    expect(resDev?.requestId).toBe(42);
    expect(resDev?.data).toBeInstanceOf(ArrayBuffer);
    const parsed = parseTLV(new Uint8Array(resDev!.data!));
    expect(parsed.some((c) => c.name === 'ExternalId')).toBe(true);

    const messagesCore: EngineWorkerOutMessage[] = [];
    const runtimeCore = createEngineWorkerRuntime({
      post: (msg) => { messagesCore.push(msg); },
      loadWasm: (b) => loadEngineGlue(b),
    });
    await runtimeCore.onMessage({ type: 'init', build: 'core', transport: 'transferable' });
    await runtimeCore.onMessage({
      type: 'debug-get-components',
      requestId: 99,
      entityId: 7,
    } as never);
    const resCore = messagesCore.find((m) => (m as { type: string }).type === 'debug-get-components-result') as
      | { type: string; requestId: number; ok: boolean; data: ArrayBuffer | null }
      | undefined;
    expect(resCore?.ok).toBe(false);
    expect(resCore?.data).toBeNull();
  });
});
