import { describe, it, expect, vi } from 'vitest';
import {
  selectExecutionMode,
  ExecutionMode,
  diagnoseCrossOriginIsolation,
  type Capabilities,
} from './capabilities';
import {
  createEngineWorkerRuntime,
  type EngineWorkerOutMessage,
} from './engine-worker-runtime';
import { createRingBuffer, RingBufferProducer, RingBufferReader } from './ring-buffer';
import { loadEngineGlue } from './wasm-loader';

function makeCaps(overrides: Partial<Capabilities> = {}): Capabilities {
  return {
    crossOriginIsolated: true,
    sharedArrayBuffer: true,
    offscreenCanvas: true,
    webgpu: true,
    webgpuInWorker: true,
    webWorker: true,
    coepCredentiallessSupported: true,
    ...overrides,
  };
}

describe('C9.1 selectExecutionMode & diagnoseCrossOriginIsolation', () => {
  it('selects Mode B (Transferable) when SharedArrayBuffer is unavailable but Web Worker + WebGPU exist', () => {
    expect(
      selectExecutionMode(makeCaps({
        crossOriginIsolated: false,
        sharedArrayBuffer: false,
        webgpuInWorker: false,
        webWorker: true,
        webgpu: true,
      })),
    ).toBe(ExecutionMode.PartialIsolation);
  });

  it('keeps Mode C when neither SharedArrayBuffer nor webWorker is available', () => {
    expect(
      selectExecutionMode(makeCaps({
        crossOriginIsolated: false,
        sharedArrayBuffer: false,
        webgpuInWorker: false,
        webWorker: false,
        webgpu: true,
      })),
    ).toBe(ExecutionMode.SingleThread);
  });

  it('diagnoses COOP/COEP isolation and recommends COEP: credentialless for non-SAB environments', () => {
    const sab = diagnoseCrossOriginIsolation(makeCaps());
    expect(sab.isolated).toBe(true);
    expect(sab.recommendedTransport).toBe('sab');

    const transferable = diagnoseCrossOriginIsolation(makeCaps({
      crossOriginIsolated: false,
      sharedArrayBuffer: false,
      webWorker: true,
      coepCredentiallessSupported: true,
    }));
    expect(transferable.isolated).toBe(false);
    expect(transferable.recommendedTransport).toBe('transferable');
    expect(transferable.recommendedHeaders).toContain('Cross-Origin-Embedder-Policy: credentialless');
    expect(transferable.message).toMatch(/credentialless/i);

    const direct = diagnoseCrossOriginIsolation(makeCaps({
      crossOriginIsolated: false,
      sharedArrayBuffer: false,
      webWorker: false,
      coepCredentiallessSupported: false,
    }));
    expect(direct.recommendedTransport).toBe('direct');
  });
});

describe('C9.1 EngineWorkerRuntime transferable (Non-SAB) loopback (real WASM)', () => {
  function encodeCommands(fn: (p: RingBufferProducer) => void): {
    commandBytes: ArrayBuffer;
    commandByteLength: number;
  } {
    const localRing = new ArrayBuffer(32 + 4096);
    const producer = new RingBufferProducer(localRing);
    const reader = new RingBufferReader(localRing);
    fn(producer);
    const { bytes } = reader.extractUnread(producer.writeHead);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return { commandBytes: copy.buffer, commandByteLength: copy.byteLength };
  }

  it('runs init, tick, step-ticks, reset, and snapshot round-trip with commandBuffer=null and recycles commandBytes', async () => {
    const messages: EngineWorkerOutMessage[] = [];
    const runtime = createEngineWorkerRuntime({
      post: (msg) => {
        messages.push(msg);
      },
      loadWasm: (build) => loadEngineGlue(build),
    });

    await runtime.onMessage({
      type: 'init',
      transport: 'transferable',
      commandBuffer: null,
      build: 'core',
    });

    const ready = messages.find((m) => m.type === 'ready');
    expect(ready).toBeDefined();

    // Tick with transferable SpawnEntity + SetPosition
    const batch1 = encodeCommands((p) => {
      p.spawnEntity(42, true);
      p.setPosition(42, 7.5, -3.25, 0);
    });
    await runtime.onMessage({
      type: 'tick',
      dt: 1 / 60,
      seq: 1,
      ...batch1,
    });

    const tick1 = messages.find((m) => m.type === 'tick-done');
    expect(tick1).toBeDefined();
    expect(tick1?.type).toBe('tick-done');
    if (tick1?.type === 'tick-done') {
      expect(tick1.recycledCommandBuffers).toContain(batch1.commandBytes);
      expect(tick1.renderState?.entityCount).toBe(1);
      const t = new Float32Array(tick1.renderState!.transforms!);
      expect(t[12]).toBeCloseTo(7.5, 4);
      expect(t[13]).toBeCloseTo(-3.25, 4);
    }

    // step-ticks with transferable SetPosition
    const batch2 = encodeCommands((p) => {
      p.setPosition(42, -12, 4, 0);
    });
    await runtime.onMessage({
      type: 'step-ticks',
      ticks: 2,
      seq: 2,
      ...batch2,
    });

    const tick2 = messages.filter((m) => m.type === 'tick-done').at(-1);
    expect(tick2?.type).toBe('tick-done');
    if (tick2?.type === 'tick-done') {
      expect(tick2.recycledCommandBuffers).toContain(batch2.commandBytes);
      const t = new Float32Array(tick2.renderState!.transforms!);
      expect(t[12]).toBeCloseTo(-12, 4);
      expect(t[13]).toBeCloseTo(4, 4);
    }

    // Snapshot create
    await runtime.onMessage({ type: 'snapshot-create', requestId: 10 });
    const snapRes = messages.find((m) => m.type === 'snapshot-create-result');
    expect(snapRes?.type).toBe('snapshot-create-result');
    const snapData = snapRes?.type === 'snapshot-create-result' ? snapRes.data : null;
    expect(snapData).not.toBeNull();

    // Reset with transferable pending buffer
    const resetBatch = encodeCommands((p) => {
      p.spawnEntity(99, true);
    });
    await runtime.onMessage({ type: 'reset', requestId: 11, ...resetBatch });
    const resetRes = messages.find((m) => m.type === 'reset-done');
    expect(resetRes?.type).toBe('reset-done');
    if (resetRes?.type === 'reset-done') {
      expect(resetRes.recycledCommandBuffers).toContain(resetBatch.commandBytes);
      expect(resetRes.renderState?.entityCount).toBe(0);
    }

    // Snapshot restore
    const restoreBatch = encodeCommands(() => {});
    await runtime.onMessage({
      type: 'snapshot-restore',
      requestId: 12,
      data: snapData!,
      ...restoreBatch,
    });
    const restoreRes = messages.find((m) => m.type === 'snapshot-restore-result');
    expect(restoreRes?.type).toBe('snapshot-restore-result');
    if (restoreRes?.type === 'snapshot-restore-result') {
      expect(restoreRes.ok).toBe(true);
      expect(restoreRes.entityIds).toContain(42);
      expect(restoreRes.renderState?.entityCount).toBe(1);
    }

    // Keep createRingBuffer referenced so import stays used only if needed
    expect(createRingBuffer(64).byteLength).toBe(96);
    vi.restoreAllMocks();
  });

  it('Hyperion.create passes workerTransport: transferable and exposes engine.transport + crossOriginDiagnostics', async () => {
    const posted: unknown[] = [];
    class FakeWorker {
      onmessage: ((e: { data: unknown }) => void) | null = null;
      onerror: ((e: unknown) => void) | null = null;
      onmessageerror: ((e: unknown) => void) | null = null;
      postMessage(msg: unknown) {
        posted.push(msg);
        const rec = msg as { type?: string };
        if (rec?.type === 'init') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: {
                type: 'ready',
                features: { physics2d: false, physicsBackend: 'none', devTools: false, physicsDebug: false },
              },
            });
          });
        }
      }
      terminate() {}
    }

    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('crossOriginIsolated', false);
    const { Hyperion } = await import('./hyperion');
    const canvas = { addEventListener: vi.fn(), removeEventListener: vi.fn(), width: 128, height: 128 } as unknown as HTMLCanvasElement;
    const engine = await Hyperion.create({
      canvas,
      preferredMode: 'B',
      workerTransport: 'transferable',
      headless: true,
    });
    try {
      expect(engine.mode).toBe('B');
      expect(engine.transport).toBe('transferable');
      expect(engine.crossOriginDiagnostics.isolated).toBe(false);
      expect(engine.crossOriginDiagnostics.recommendedTransport).toBe('transferable');
      expect(posted[0]).toMatchObject({ type: 'init', transport: 'transferable', commandBuffer: null });
    } finally {
      engine.destroy();
      vi.unstubAllGlobals();
    }
  });
});
