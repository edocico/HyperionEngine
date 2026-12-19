import { describe, expect, it, vi } from 'vitest';
import { GpuPicker, alignBytesPerRow, decodePickReadback } from './gpu-picker';
import { ResourcePool } from './resource-pool';
import { createRenderWorkerRuntime, type RenderWorkerOutMessage } from '../render-worker-runtime';
import {
  RENDER_META_HIDDEN_BIT,
  RENDER_META_PRIM_TYPE_MASK,
  RenderPrimitiveType,
} from '../protocol.generated';
import { stripComments } from '../shaders/wgsl-analysis';
import pickIdShaderSource from '../shaders/pick-id.wgsl?raw';

const g = globalThis as unknown as Record<string, Record<string, number> | undefined>;
if (g.GPUShaderStage === undefined) {
  g.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
}
if (g.GPUBufferUsage === undefined) {
  g.GPUBufferUsage = {
    MAP_READ: 1,
    MAP_WRITE: 2,
    COPY_SRC: 4,
    COPY_DST: 8,
    INDEX: 16,
    VERTEX: 32,
    UNIFORM: 64,
    STORAGE: 128,
    INDIRECT: 256,
  };
}
if (g.GPUTextureUsage === undefined) {
  g.GPUTextureUsage = {
    COPY_SRC: 1,
    COPY_DST: 2,
    TEXTURE_BINDING: 4,
    STORAGE_BINDING: 8,
    RENDER_ATTACHMENT: 16,
  };
}
if (g.GPUMapMode === undefined) {
  g.GPUMapMode = { READ: 1, WRITE: 2 };
}

function makeMockResourcePool(): ResourcePool {
  const pool = new ResourcePool();
  const buf = (label: string) => ({ label, size: 256, destroy: vi.fn() } as unknown as GPUBuffer);
  pool.setBuffer('entity-transforms', buf('transforms'));
  pool.setBuffer('entity-ids', buf('ids'));
  pool.setBuffer('render-meta', buf('meta'));
  pool.setBuffer('prim-params', buf('params'));
  pool.setBuffer('tex-indices', buf('texIdx'));
  pool.setBuffer('tex-table', buf('texTable'));
  const view = (label: string) => ({ label } as unknown as GPUTextureView);
  const sampler = (label: string) => ({ label } as unknown as GPUSampler);
  for (const k of ['tier0', 'tier1', 'tier2', 'tier3', 'ovf0', 'ovf1', 'ovf2', 'ovf3', 'ext0', 'ext1', 'ext2', 'ext3', 'ext4', 'ext5']) {
    pool.setTextureView(k, view(k));
  }
  for (const k of ['texSampler', 'texSamplerNearest', 'texSamplerRepeat', 'texSamplerMirror', 'texSamplerAniso', 'texSamplerRepeatAniso']) {
    pool.setSampler(k, sampler(k));
  }
  return pool;
}

function makeMockDevice(readbackWords: Uint32Array, validationError: string | null = null) {
  const createdTextures: Array<{ desc: GPUTextureDescriptor; destroy: ReturnType<typeof vi.fn> }> = [];
  const createdBuffers: Array<{ desc: GPUBufferDescriptor; destroy: ReturnType<typeof vi.fn>; unmap: ReturnType<typeof vi.fn> }> = [];
  const createdPipelines: GPURenderPipelineDescriptor[] = [];
  const copyCalls: Array<{ bytesPerRow: number; width: number; height: number; x: number; y: number }> = [];

  const device = {
    createBuffer: vi.fn((desc: GPUBufferDescriptor) => {
      const destroy = vi.fn();
      const unmap = vi.fn();
      const entry = { desc, destroy, unmap };
      createdBuffers.push(entry);
      return {
        label: desc.label,
        size: desc.size,
        destroy,
        unmap,
        mapAsync: vi.fn(async () => {}),
        getMappedRange: vi.fn(() => {
          const copy = new Uint8Array(desc.size);
          copy.set(new Uint8Array(readbackWords.buffer, readbackWords.byteOffset, Math.min(readbackWords.byteLength, desc.size)));
          return copy.buffer;
        }),
      } as unknown as GPUBuffer;
    }),
    createTexture: vi.fn((desc: GPUTextureDescriptor) => {
      const destroy = vi.fn();
      createdTextures.push({ desc, destroy });
      return {
        label: desc.label,
        destroy,
        createView: vi.fn(() => ({ label: `${desc.label}-view` })),
      } as unknown as GPUTexture;
    }),
    createBindGroupLayout: vi.fn((desc: GPUBindGroupLayoutDescriptor) => ({ label: desc.label })),
    createPipelineLayout: vi.fn((desc: GPUPipelineLayoutDescriptor) => desc),
    createShaderModule: vi.fn((desc: GPUShaderModuleDescriptor) => desc),
    createRenderPipeline: vi.fn((desc: GPURenderPipelineDescriptor) => {
      createdPipelines.push(desc);
      return { label: desc.label } as unknown as GPURenderPipeline;
    }),
    createBindGroup: vi.fn((desc: GPUBindGroupDescriptor) => ({ label: desc.label })),
    createCommandEncoder: vi.fn(() => {
      const pass = {
        setPipeline: vi.fn(),
        setBindGroup: vi.fn(),
        setVertexBuffer: vi.fn(),
        setIndexBuffer: vi.fn(),
        drawIndexed: vi.fn(),
        end: vi.fn(),
      };
      return {
        beginRenderPass: vi.fn(() => pass),
        copyTextureToBuffer: vi.fn((src: GPUImageCopyTexture, dst: GPUImageCopyBuffer, ext: GPUExtent3DDictStrict) => {
          copyCalls.push({
            bytesPerRow: dst.bytesPerRow ?? 0,
            width: ext.width,
            height: ext.height ?? 1,
            x: (src.origin as GPUOrigin3DDict)?.x ?? 0,
            y: (src.origin as GPUOrigin3DDict)?.y ?? 0,
          });
        }),
        finish: vi.fn(() => ({})),
      };
    }),
    queue: {
      writeBuffer: vi.fn(),
      submit: vi.fn(),
    },
    pushErrorScope: vi.fn(),
    popErrorScope: vi.fn(async () => (validationError ? { message: validationError } : null)),
  } as unknown as GPUDevice;

  return { device, createdTextures, createdBuffers, createdPipelines, copyCalls };
}

describe('GpuPicker helpers', () => {
  it('aligns bytesPerRow to WebGPU 256-byte boundary', () => {
    expect(alignBytesPerRow(1)).toBe(256);
    expect(alignBytesPerRow(64)).toBe(256);
    expect(alignBytesPerRow(65)).toBe(512);
    expect(alignBytesPerRow(128)).toBe(512);
  });

  it('decodes unique entity IDs skipping 0u background across padded row strides', () => {
    const bpr = alignBytesPerRow(3);
    const stride = bpr >>> 2;
    const words = new Uint32Array(stride * 2);
    // Row 0: empty, entity 0 (encoded 1), entity 41 (encoded 42)
    words[0] = 0;
    words[1] = 1;
    words[2] = 42;
    // Row 1: entity 41 dup, entity 7 (encoded 8), empty
    words[stride + 0] = 42;
    words[stride + 1] = 8;
    words[stride + 2] = 0;
    expect(decodePickReadback(words, 3, 2, bpr)).toEqual([0, 41, 7]);
  });
});

describe('GpuPicker lifecycle & shader parity', () => {
  it('allocates zero GPU resources lazily until first serve()', () => {
    const { device, createdTextures, createdBuffers, createdPipelines } = makeMockDevice(new Uint32Array(64));
    const picker = new GpuPicker(device, pickIdShaderSource);
    expect(picker.hasPending).toBe(false);
    expect(createdTextures).toHaveLength(0);
    expect(createdBuffers).toHaveLength(0);
    expect(createdPipelines).toHaveLength(0);
    picker.destroy();
  });

  it('creates r32uint + depth24plus pipeline, reads back aligned rect, and destroys staging buffers', async () => {
    const words = new Uint32Array(64 * 2);
    words[0] = 1; // entityId = 0
    words[1] = 11; // entityId = 10
    const { device, createdTextures, createdBuffers, createdPipelines, copyCalls } = makeMockDevice(words);
    const picker = new GpuPicker(device, pickIdShaderSource);
    const pool = makeMockResourcePool();
    const vp = new Float32Array(16);
    vp[0] = 1; vp[5] = 1; vp[10] = 1; vp[15] = 1;

    const pSingle = picker.pick(10, 20, 0.5);
    const pRect = picker.pickRect({ x: 4, y: 8, width: 2, height: 1 });
    expect(picker.hasPending).toBe(true);

    picker.serve(pool, { entityCount: 2, cameraViewProjection: vp, canvasWidth: 100, canvasHeight: 100 });
    expect(picker.hasPending).toBe(false);

    expect(await pSingle).toBe(0);
    expect(await pRect).toEqual([0, 10]);

    expect(createdPipelines).toHaveLength(1);
    const targets = Array.from(createdPipelines[0].fragment?.targets ?? []);
    const target = targets[0] as GPUColorTargetState;
    expect(target.format).toBe('r32uint');
    expect(target.blend).toBeUndefined();
    expect(createdPipelines[0].depthStencil?.format).toBe('depth24plus');
    expect(createdPipelines[0].depthStencil?.depthCompare).toBe('less-equal');
    expect(createdTextures.map((t) => t.desc.format)).toEqual(['r32uint', 'depth24plus']);
    expect(copyCalls[0]).toEqual({ bytesPerRow: 256, width: 1, height: 1, x: 10, y: 20 });
    expect(copyCalls[1]).toEqual({ bytesPerRow: 256, width: 2, height: 1, x: 4, y: 8 });

    // Every staging buffer created for the 2 requests must be unmapped & destroyed
    const staging = createdBuffers.filter((b) => b.desc.label === 'gpu-pick-staging');
    expect(staging).toHaveLength(2);
    for (const s of staging) {
      expect(s.unmap).toHaveBeenCalledTimes(1);
      expect(s.destroy).toHaveBeenCalledTimes(1);
    }

    picker.destroy();
    for (const t of createdTextures) {
      expect(t.destroy).toHaveBeenCalledTimes(1);
    }
  });

  it('rejects cleanly on WebGPU validation error scope and still destroys staging buffer', async () => {
    const { device, createdBuffers } = makeMockDevice(new Uint32Array(64), 'simulated validation error');
    const picker = new GpuPicker(device, pickIdShaderSource);
    const pool = makeMockResourcePool();
    const vp = new Float32Array(16);
    vp[0] = 1; vp[5] = 1; vp[10] = 1; vp[15] = 1;

    const p = picker.pick(0, 0);
    picker.serve(pool, { entityCount: 1, cameraViewProjection: vp, canvasWidth: 32, canvasHeight: 32 });
    await expect(p).rejects.toThrow(/validation error/i);

    const staging = createdBuffers.filter((b) => b.desc.label === 'gpu-pick-staging');
    expect(staging).toHaveLength(1);
    expect(staging[0].destroy).toHaveBeenCalledTimes(1);
    picker.destroy();
  });

  it('matches protocol.generated.ts constants in pick-id.wgsl', () => {
    expect(pickIdShaderSource).toContain(`const PRIM_TYPE_MASK: u32 = 0x${RENDER_META_PRIM_TYPE_MASK.toString(16).toUpperCase()}u;`);
    expect(pickIdShaderSource).toContain(`const HIDDEN_BIT: u32 = 1u << ${Math.log2(RENDER_META_HIDDEN_BIT)}u;`);
    expect(pickIdShaderSource).toContain(`const PRIM_TYPE_QUAD: u32 = ${RenderPrimitiveType.Quad}u;`);
    expect(pickIdShaderSource).toContain(`const PRIM_TYPE_LINE: u32 = ${RenderPrimitiveType.Line}u;`);
    expect(pickIdShaderSource).toContain(`const PRIM_TYPE_BEZIER: u32 = ${RenderPrimitiveType.BezierPath}u;`);
    expect(pickIdShaderSource).toContain(`const PRIM_TYPE_BOX_SHADOW: u32 = ${RenderPrimitiveType.BoxShadow}u;`);
    expect(pickIdShaderSource).toContain(`const PRIM_TYPE_LIGHT2D: u32 = ${RenderPrimitiveType.Light2D}u;`);
    expect(pickIdShaderSource).toContain(`const PRIM_TYPE_ROUNDED_RECT: u32 = ${RenderPrimitiveType.RoundedRect}u;`);
    expect(pickIdShaderSource).toContain(`const PRIM_TYPE_CIRCLE_ARC: u32 = ${RenderPrimitiveType.CircleArc}u;`);
    const stripped = stripComments(pickIdShaderSource);
    expect(stripped).not.toMatch(/\bfwidth\s*\(/);
    expect(stripped).not.toMatch(/\btextureSample\s*\(/);
  });
});

describe('Mode A render-worker gpu-pick RPC', () => {
  it('forwards gpu-pick to renderer.gpuPickRect, replies gpu-pick-result, and renders immediately when paused', async () => {
    const posted: RenderWorkerOutMessage[] = [];
    let pendingResolve: ((ids: number[]) => void) | null = null;
    const mockRender = vi.fn(() => {
      pendingResolve?.([42]);
    });
    const mockGpuPickRect = vi.fn(
      () => new Promise<number[]>((resolve) => { pendingResolve = resolve; }),
    );
    const mockRenderer = {
      render: mockRender,
      textureManager: {
        getGpuTextureBytes: () => 0,
        getTierUtilization: () => [0, 0, 0, 0],
        getTextureTiers: () => ({ compressedFormat: null, tiers: [] }),
        destroy: vi.fn(),
      },
      selectionManager: { destroy: vi.fn(), select: vi.fn(), deselect: vi.fn(), clear: vi.fn() },
      particleSystem: { destroy: vi.fn() },
      graph: {},
      device: { destroy: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() },
      setEntityRenderState: vi.fn(),
      setLightingQuality: vi.fn(),
      setPostProcessing: vi.fn(),
      gpuPickRect: mockGpuPickRect,
      destroy: vi.fn(),
    };

    const port = { onmessage: null as ((ev: MessageEvent) => void) | null, start: vi.fn(), close: vi.fn() };
    const runtime = createRenderWorkerRuntime({
      post: (msg) => posted.push(msg),
      acquireDevice: async () => ({} as never),
      createRenderer: async () => mockRenderer as never,
      requestFrame: () => 1,
      cancelFrame: () => {},
    });

    await runtime.onMessage({
      type: 'attach-canvas',
      canvas: { width: 100, height: 100 } as OffscreenCanvas,
      width: 100,
      height: 100,
      ecsPort: port as unknown as MessagePort,
    });
    // Seed one shadow frame via ecsPort
    port.onmessage?.({
      data: {
        renderState: {
          entityCount: 1,
          transforms: new Float32Array(16),
          bounds: new Float32Array(4),
          renderMeta: new Uint32Array(2),
          texIndices: new Uint32Array(1),
          primParams: new Float32Array(8),
          entityIds: new Uint32Array([42]),
          listenerX: 0, listenerY: 0, listenerZ: 0, tickCount: 1,
          dirtyCount: 0, dirtyRatio: 0,
          stagingData: null, dirtyIndices: null,
          ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1,
          lightingBackend: 0, transparentCount: 0, entityIdsGeneration: 1,
        },
      },
    } as MessageEvent);

    await runtime.onMessage({ type: 'set-paused', paused: true });
    mockRender.mockClear();

    await runtime.onMessage({
      type: 'gpu-pick',
      requestId: 7,
      request: { x: 10, y: 10, width: 1, height: 1, alphaThreshold: 0.5 },
    });

    expect(mockGpuPickRect).toHaveBeenCalledTimes(1);
    expect(mockRender).toHaveBeenCalledTimes(1);
    expect(posted).toContainEqual({
      type: 'gpu-pick-result',
      requestId: 7,
      ok: true,
      ids: [42],
    });
    await runtime.onMessage({ type: 'shutdown' });
  });
});
