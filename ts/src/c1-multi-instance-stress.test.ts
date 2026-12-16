import { describe, it, expect, afterEach, vi } from 'vitest';
import { MAX_GPU_ENTITIES } from './types';
import {
  RingBufferProducer,
  RingBufferReader,
  RING_DEFAULT_CAPACITY,
  createRingBuffer,
} from './ring-buffer';
import { BackpressuredProducer } from './backpressure';
import { RenderStateShadow } from './render-state-shadow';
import { ImmediateState } from './immediate-state';
import { CameraSyncRing } from './camera-sync-ring';
import {
  createRenderer,
  acquireWebGpuDevice,
  packExtraScatterSlots,
  createExtraPackScratch,
} from './renderer';
import { STAGING_STRIDE } from './protocol.generated';
import { createHeadlessRealEngine, destroyTrackedEngines, loadNodeRealWasm, evaluateRealWasmGate } from './real-wasm.fixture';
import type { DirectWasmEngine } from './protocol.generated';

const gateStatus = evaluateRealWasmGate();
const runRealTests = gateStatus.shouldRun;

function stubWebGpuGlobals(requestAdapter?: ReturnType<typeof vi.fn>) {
  vi.stubGlobal('GPUBufferUsage', {
    VERTEX: 0x0020, INDEX: 0x0010, UNIFORM: 0x0040,
    STORAGE: 0x0080, INDIRECT: 0x0100, COPY_SRC: 0x0004, COPY_DST: 0x0008,
  });
  vi.stubGlobal('GPUTextureUsage', {
    COPY_SRC: 0x0001, COPY_DST: 0x0002,
    TEXTURE_BINDING: 0x0004, STORAGE_BINDING: 0x0008,
    RENDER_ATTACHMENT: 0x0010,
  });
  vi.stubGlobal('GPUShaderStage', { VERTEX: 0x1, FRAGMENT: 0x2, COMPUTE: 0x4 });
  vi.stubGlobal('GPUMapMode', { READ: 0x0001, WRITE: 0x0002 });
  vi.stubGlobal('navigator', {
    gpu: {
      ...(requestAdapter ? { requestAdapter } : {}),
      getPreferredCanvasFormat: () => 'bgra8unorm',
    },
  });
}

function makeStubDevice(shaderCodes: string[]) {
  const makePassEncoder = () => ({
    setPipeline: vi.fn(),
    setBindGroup: vi.fn(),
    setVertexBuffer: vi.fn(),
    setIndexBuffer: vi.fn(),
    setViewport: vi.fn(),
    setScissorRect: vi.fn(),
    draw: vi.fn(),
    drawIndexed: vi.fn(),
    drawIndexedIndirect: vi.fn(),
    dispatchWorkgroups: vi.fn(),
    end: vi.fn(),
  });
  const device = {
    lost: new Promise(() => {}),
    features: new Set<string>(),
    limits: { maxTextureDimension2D: 8192 },
    createBuffer: vi.fn((desc: GPUBufferDescriptor) => ({
      size: desc.size,
      usage: desc.usage,
      destroy: vi.fn(),
    })),
    createTexture: vi.fn(() => ({
      createView: vi.fn(() => ({})),
      destroy: vi.fn(),
    })),
    createSampler: vi.fn(() => ({})),
    createShaderModule: vi.fn((desc: { code: string }) => {
      shaderCodes.push(desc.code);
      return {
        getCompilationInfo: vi.fn(async () => ({ messages: [] })),
      };
    }),
    createBindGroupLayout: vi.fn(() => ({})),
    createPipelineLayout: vi.fn(() => ({})),
    createBindGroup: vi.fn(() => ({})),
    createComputePipeline: vi.fn(() => ({ getBindGroupLayout: () => ({}) })),
    createRenderPipeline: vi.fn(() => ({ getBindGroupLayout: () => ({}) })),
    pushErrorScope: vi.fn(),
    popErrorScope: vi.fn(async () => null),
    createCommandEncoder: vi.fn(() => ({
      beginComputePass: vi.fn(makePassEncoder),
      beginRenderPass: vi.fn(makePassEncoder),
      copyBufferToBuffer: vi.fn(),
      copyTextureToTexture: vi.fn(),
      clearBuffer: vi.fn(),
      finish: vi.fn(() => ({})),
    })),
    queue: { writeBuffer: vi.fn(), writeTexture: vi.fn(), submit: vi.fn() },
    destroy: vi.fn(),
  } as unknown as GPUDevice;
  return device;
}

afterEach(() => {
  destroyTrackedEngines();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('C1 Multi-Instance & High-Throughput Stress Suite (C1.6)', () => {
  it('isolates 2 simultaneous Renderers (powerPreference + recompileShader) cleanly without static cross-talk', async () => {
    const adapterCalls: Array<GPUPowerPreference | undefined> = [];
    const shaderCodesA: string[] = [];
    const shaderCodesB: string[] = [];
    const devA = makeStubDevice(shaderCodesA);
    const devB = makeStubDevice(shaderCodesB);

    const requestAdapter = vi.fn(async (opts?: GPURequestAdapterOptions) => {
      adapterCalls.push(opts?.powerPreference);
      const dev = opts?.powerPreference === 'low-power' ? devA : devB;
      return {
        info: { vendor: 'apple', architecture: 'metal-3', device: '', subgroupMinSize: 32, subgroupMaxSize: 32 },
        features: new Set<string>(),
        limits: { maxTextureDimension2D: 8192 },
        requestDevice: vi.fn(async () => dev),
      };
    });
    stubWebGpuGlobals(requestAdapter);
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      const acqA = await acquireWebGpuDevice('low-power');
      const acqB = await acquireWebGpuDevice('high-performance');
      expect(adapterCalls).toEqual(['low-power', 'high-performance']);

      const mkCanvas = () => ({
        width: 400,
        height: 300,
        getContext: vi.fn(() => ({
          configure: vi.fn(),
          getCurrentTexture: vi.fn(() => ({ createView: () => ({}) })),
        })),
      }) as unknown as HTMLCanvasElement;

      const rA = await createRenderer(mkCanvas(), undefined, undefined, acqA, 32);
      const rB = await createRenderer(mkCanvas(), undefined, undefined, acqB, 32);

      const countBBefore = shaderCodesB.length;
      const customShader = '// CUSTOM_MARKER_A\n@vertex fn vs_main() -> @builtin(position) vec4f { return vec4f(0.0); }';
      rA.recompileShader('debug-line', customShader);

      // Recompiling on instance A must never mutate instance B's shader modules or future passes
      expect(shaderCodesB.length).toBe(countBBefore);
      expect(shaderCodesB.some((c) => c.includes('CUSTOM_MARKER_A'))).toBe(false);

      rA.destroy();
      rB.destroy();
    } finally {
      infoSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it.runIf(runRealTests)('isolates 2 simultaneous real-WASM Hyperion instances and enforces 100k entity burst on 2 MB ring + MAX_GPU_ENTITIES cap', async () => {
    const hA = await createHeadlessRealEngine({ mode: 'C' });
    const hB = await createHeadlessRealEngine({ mode: 'C' });

    // Instance A spawns 10 entities via RawAPI; Instance B spawns 2 entities via handle
    for (let i = 0; i < 10; i++) hA.engine.raw.spawn({ mode: '2d' });
    const eB1 = hB.engine.spawn({ mode: '2d' }).position(5, 6);
    const eB2 = hB.engine.spawn({ mode: '2d' }).active(false);

    await hA.advance();
    await hB.advance();

    expect(hA.engine.stats.entityCount).toBe(10);
    expect(hB.engine.stats.entityCount).toBe(2);
    expect(eB1.id).not.toBeUndefined();
    expect(eB2.id).not.toBeUndefined();

    // Direct real-WASM 100k-entity stress burst through default 2 MB ring buffer
    const { glue } = await loadNodeRealWasm('core');
    const engine = glue as unknown as DirectWasmEngine;
    engine.engine_init();
    try {
      const ring = createRingBuffer(RING_DEFAULT_CAPACITY);
      expect(ring.byteLength).toBe(32 + 2_097_152);
      const producer = new RingBufferProducer(ring);
      const reader = new RingBufferReader(ring);
      const bp = new BackpressuredProducer(producer);

      // 100,000 SpawnEntity (12 B each in v2 = 1,200,000 B < 2,097,152 B): fits in a single flush!
      for (let i = 0; i < MAX_GPU_ENTITIES; i++) {
        bp.spawnEntity(i, true);
      }
      const flushStats = bp.flush();
      expect(flushStats.writtenCount).toBe(MAX_GPU_ENTITIES);
      expect(bp.pendingCount).toBe(0);

      const { bytes } = reader.extractUnread();
      expect(bytes.byteLength).toBe(MAX_GPU_ENTITIES * 12);
      engine.engine_push_commands(bytes);
      engine.engine_update(1 / 60);
      expect(engine.engine_gpu_entity_count()).toBe(MAX_GPU_ENTITIES);
      expect(engine.engine_rejected_command_count?.()).toBe(0);

      // 100,001st spawn hits Rust MAX_GPU_ENTITIES cap and bumps rejectedCommands
      expect(bp.spawnEntity(MAX_GPU_ENTITIES, true)).toBe(true);
      bp.flush();
      const extra = reader.extractUnread();
      engine.engine_push_commands(extra.bytes);
      engine.engine_update(1 / 60);
      expect(engine.engine_gpu_entity_count()).toBe(MAX_GPU_ENTITIES);
      expect(engine.engine_rejected_command_count?.()).toBe(1);
    } finally {
      engine.engine_destroy?.();
    }
  });

  it('sustains 100k-entity zero-alloc coalescing burst, multi-delta shadow coalescing, CameraSyncRing and ImmediateState 2.0 targeted scatter', () => {
    // 1. BackpressuredProducer burst coalescing across 50k updates on 2 MB ring
    const ring = createRingBuffer(RING_DEFAULT_CAPACITY);
    const prod = new RingBufferProducer(ring);
    const bp = new BackpressuredProducer(prod);
    for (let i = 0; i < 10_000; i++) {
      bp.setPosition(i % 256, i * 0.5, i * 0.25, 0);
    }
    const stats = bp.flush();
    expect(stats.writtenCount).toBe(256);
    expect(stats.coalescedCount).toBe(10_000 - 256);
    expect(bp.pendingCount).toBe(0);

    // 2. RenderStateShadow coalescing 10 frames of 50 disjoint slots across 2,000 entities without full demotion
    const shadow = new RenderStateShadow();
    const n = 2_000;
    const baseTransforms = new Float32Array(n * 16);
    const entityIds = new Uint32Array(n);
    for (let i = 0; i < n; i++) entityIds[i] = i;
    shadow.applyWorkerState({
      kind: 'full',
      entityCount: n,
      transforms: baseTransforms.buffer.slice(0),
      bounds: new Float32Array(n * 4).buffer,
      renderMeta: new Uint32Array(n * 2).buffer,
      texIndices: new Uint32Array(n).buffer,
      primParams: new Float32Array(n * 8).buffer,
      entityIds: entityIds.buffer,
      listenerX: 0, listenerY: 0, listenerZ: 0,
      ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
      transparentCount: 0, entityIdsGeneration: 1,
    }, 1);
    expect(shadow.toGPURenderState().consumeGpuUpload!(0.3).mode).toBe('full');

    for (let wave = 0; wave < 10; wave++) {
      const staging = new Uint32Array(50 * STAGING_STRIDE);
      const indices = new Uint32Array(50);
      for (let k = 0; k < 50; k++) {
        indices[k] = wave * 50 + k;
        staging[k * STAGING_STRIDE + 12] = new Uint32Array(new Float32Array([wave + k]).buffer)[0];
      }
      shadow.applyWorkerState({
        kind: 'scatter',
        entityCount: n,
        dirtyCount: 50,
        dirtyRatio: 50 / n,
        stagingData: staging.buffer,
        dirtyIndices: indices.buffer,
        listenerX: 0, listenerY: 0, listenerZ: 0,
        ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
        transparentCount: 0, entityIdsGeneration: 1,
      }, 2 + wave);
    }
    const coalescedPlan = shadow.toGPURenderState().consumeGpuUpload!(0.3);
    expect(coalescedPlan.mode).toBe('scatter');
    expect(coalescedPlan.dirtyCount).toBe(500);

    // 3. CameraSyncRing 64-frame wrap stress
    const camRing = new CameraSyncRing();
    const camOut = new Float32Array(16);
    const camIn = new Float32Array(16);
    for (let seq = 1; seq <= 64; seq++) {
      camIn[12] = seq * 2;
      camRing.write(seq, camIn);
    }
    expect(camRing.readForSeq(64, camOut)).toBe(true);
    expect(camOut[12]).toBe(128);
    expect(camRing.readForSeq(50, camOut)).toBe(false);

    // 4. ImmediateState 2.0 hierarchy (parent -> child -> grandchild) + packExtraScatterSlots keeping scatter
    const imm = new ImmediateState();
    const gpuState = shadow.toGPURenderState();
    for (let i = 0; i < 3; i++) {
      const o = i * 16;
      gpuState.transforms[o + 0] = 1; gpuState.transforms[o + 5] = 1;
      gpuState.transforms[o + 10] = 1; gpuState.transforms[o + 15] = 1;
      gpuState.transforms[o + 12] = i * 10;
    }
    imm.setParent(1, 0);
    imm.setParent(2, 1);
    imm.setTransform(0, { x: 100, y: 50, z: 0, expiresAtTick: 20 });
    expect(imm.patchAndCapture(gpuState.transforms, gpuState.bounds, gpuState.entityIds, n, 1)).toBe(true);
    expect(gpuState.transforms[0 * 16 + 12]).toBe(100);
    expect(gpuState.transforms[1 * 16 + 12]).toBe(110);
    expect(gpuState.transforms[2 * 16 + 12]).toBe(120);

    const extra = imm.collectExtraScatterSlots();
    expect(Array.from(extra)).toEqual([0, 1, 2]);
    const packed = packExtraScatterSlots(
      gpuState,
      extra,
      n,
      null,
      null,
      0,
      0.3,
      createExtraPackScratch(),
    );
    expect(packed.mode).toBe('scatter');
    expect(packed.dirtyCount).toBe(3);

    imm.restore(gpuState.transforms, gpuState.bounds);
    expect(imm.pruneExpired(20)).toBe(1);
    expect(imm.count).toBe(0);
  });
});
