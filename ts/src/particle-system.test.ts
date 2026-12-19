import { describe, it, expect, vi } from 'vitest';
import { ParticleSystem } from './particle-system';
import { DEFAULT_PARTICLE_CONFIG } from './particle-types';
import particleRenderSource from './shaders/particle-render.wgsl?raw';
import particleSimulateSource from './shaders/particle-simulate.wgsl?raw';

function mockDevice(): GPUDevice {
  return {
    createBuffer: vi.fn(() => ({
      destroy: vi.fn(),
      size: 0,
      mapAsync: vi.fn(),
      getMappedRange: vi.fn(),
      unmap: vi.fn(),
    })),
    createShaderModule: vi.fn(() => ({})),
    createTexture: vi.fn(() => ({
      destroy: vi.fn(),
      createView: vi.fn(() => ({})),
    })),
    createSampler: vi.fn(() => ({})),
    createComputePipeline: vi.fn(() => ({
      getBindGroupLayout: vi.fn(() => ({})),
    })),
    createRenderPipeline: vi.fn(() => ({
      getBindGroupLayout: vi.fn(() => ({})),
    })),
    createBindGroupLayout: vi.fn(() => ({})),
    createPipelineLayout: vi.fn(() => ({})),
    createBindGroup: vi.fn(() => ({})),
    queue: { writeBuffer: vi.fn() },
  } as unknown as GPUDevice;
}

describe('ParticleSystem', () => {
  it('constructs with a device', () => {
    const device = mockDevice();
    const ps = new ParticleSystem(device);
    expect(ps).toBeInstanceOf(ParticleSystem);
    expect(ps.emitterCount).toBe(0);
  });

  it('createEmitter returns a handle and increments count', () => {
    const device = mockDevice();
    const ps = new ParticleSystem(device);
    ps.setupPipelines('simulate code', 'render code', 'bgra8unorm' as GPUTextureFormat);
    const handle = ps.createEmitter(DEFAULT_PARTICLE_CONFIG);
    expect(typeof handle).toBe('number');
    expect(ps.emitterCount).toBe(1);
  });

  it('destroyEmitter removes the emitter', () => {
    const device = mockDevice();
    const ps = new ParticleSystem(device);
    ps.setupPipelines('simulate code', 'render code', 'bgra8unorm' as GPUTextureFormat);
    const handle = ps.createEmitter(DEFAULT_PARTICLE_CONFIG);
    expect(ps.emitterCount).toBe(1);
    ps.destroyEmitter(handle);
    expect(ps.emitterCount).toBe(0);
  });

  it('emitterCount reflects active emitters', () => {
    const device = mockDevice();
    const ps = new ParticleSystem(device);
    ps.setupPipelines('simulate code', 'render code', 'bgra8unorm' as GPUTextureFormat);
    const h1 = ps.createEmitter(DEFAULT_PARTICLE_CONFIG);
    const h2 = ps.createEmitter({ ...DEFAULT_PARTICLE_CONFIG, maxParticles: 500 });
    expect(ps.emitterCount).toBe(2);
    ps.destroyEmitter(h1);
    expect(ps.emitterCount).toBe(1);
    ps.destroyEmitter(h2);
    expect(ps.emitterCount).toBe(0);
  });

  it('destroy cleans up all emitters', () => {
    const device = mockDevice();
    const ps = new ParticleSystem(device);
    ps.setupPipelines('simulate code', 'render code', 'bgra8unorm' as GPUTextureFormat);
    ps.createEmitter(DEFAULT_PARTICLE_CONFIG);
    ps.createEmitter(DEFAULT_PARTICLE_CONFIG);
    expect(ps.emitterCount).toBe(2);
    ps.destroy();
    expect(ps.emitterCount).toBe(0);
  });

  describe('shader hot-reload', () => {
    const FORMAT = 'bgra8unorm' as GPUTextureFormat;

    it('installing new pipelines rebinds every existing emitter', () => {
      // Bind groups made from a 'auto'-layout pipeline fit only that pipeline:
      // an emitter left on the old ones fails validation every frame.
      const device = mockDevice();
      const ps = new ParticleSystem(device);
      ps.setupPipelines('sim v1', 'render v1', FORMAT);
      ps.createEmitter(DEFAULT_PARTICLE_CONFIG);
      ps.createEmitter(DEFAULT_PARTICLE_CONFIG);
      const bindGroups = vi.mocked(device.createBindGroup).mock.calls.length;

      ps.installPipelines(ps.buildRender('render v2', FORMAT));

      expect(vi.mocked(device.createBindGroup).mock.calls.length).toBe(bindGroups + 6); // 3 per emitter: simulate, spawn, render
    });

    it('building pipelines does not install them', () => {
      const device = mockDevice();
      const ps = new ParticleSystem(device);
      ps.setupPipelines('sim v1', 'render v1', FORMAT);
      ps.createEmitter(DEFAULT_PARTICLE_CONFIG);
      const bindGroups = vi.mocked(device.createBindGroup).mock.calls.length;

      ps.buildSimulate('sim v2');
      ps.buildRender('render v2', FORMAT);

      expect(vi.mocked(device.createBindGroup).mock.calls.length).toBe(bindGroups);
    });

    it('the quad index buffer is created once, not on every reload', () => {
      const device = mockDevice();
      const ps = new ParticleSystem(device);
      ps.setupPipelines('sim v1', 'render v1', FORMAT);
      ps.setupPipelines('sim v2', 'render v2', FORMAT);
      const indexBuffers = vi.mocked(device.createBuffer).mock.calls
        .filter(([desc]) => (desc as GPUBufferDescriptor).size === 8);
      expect(indexBuffers).toHaveLength(1);
    });
  });
});

// Every particle pipeline uses `layout: 'auto'`. An auto layout is compatible
// only with bind groups built from THAT pipeline's getBindGroupLayout(), even
// when another pipeline's layout looks identical. It also contains only the
// bindings the shader actually uses. Breaking either rule is a validation error
// at encode time, which drops the whole frame. That happened on every frame
// with a live emitter, and went unseen because particles never ran on the main
// thread in Mode A.
describe('particle bind groups match their pipelines', () => {
  function recordFrame() {
    const layoutOf = new Map<object, object>();
    const pipeline = () => {
      const layout = {};
      const p = { getBindGroupLayout: () => layout };
      layoutOf.set(p, layout);
      return p;
    };
    const device = {
      createBuffer: () => ({ destroy() {} }),
      createShaderModule: () => ({}),
      createTexture: () => ({ destroy() {}, createView: () => ({}) }),
      createSampler: () => ({}),
      createBindGroupLayout: (d: GPUBindGroupLayoutDescriptor) => ({ desc: d }),
      createPipelineLayout: (d: GPUPipelineLayoutDescriptor) => ({ bindGroupLayouts: d.bindGroupLayouts }),
      createComputePipeline: pipeline,
      createRenderPipeline: pipeline,
      createBindGroup: (d: GPUBindGroupDescriptor) => ({ layout: d.layout, bindings: [...d.entries].map((e) => e.binding) }),
      queue: { writeBuffer() {} },
    } as unknown as GPUDevice;

    const uses: Array<{ kind: string; group: number; pipeline: object; bindGroup: { layout: object; bindings: number[] } }> = [];
    const passEncoder = (kind: string) => {
      let current: object | null = null;
      return {
        setPipeline: (p: object) => { current = p; },
        setBindGroup: (i: number, bg: { layout: object; bindings: number[] }) => { uses.push({ kind, group: i, pipeline: current!, bindGroup: bg }); },
        dispatchWorkgroups() {}, setIndexBuffer() {}, drawIndexed() {}, end() {},
      };
    };
    const encoder = {
      beginComputePass: () => passEncoder('compute'),
      beginRenderPass: () => passEncoder('render'),
    } as unknown as GPUCommandEncoder;

    const ps = new ParticleSystem(device);
    ps.setupPipelines('simulate code', 'render code', 'bgra8unorm' as GPUTextureFormat);
    ps.createEmitter({ ...DEFAULT_PARTICLE_CONFIG, emissionRate: 600 });
    ps.update(encoder, {} as GPUTextureView, new Float32Array(16), 1 / 60);
    return { uses, layoutOf };
  }

  it('builds each bind group from the layout of the pipeline it is used with', () => {
    const { uses } = recordFrame();
    const computeUses = uses.filter((u) => u.kind === 'compute');
    const renderUses = uses.filter((u) => u.kind === 'render');
    expect(computeUses).toHaveLength(2); // simulate, spawn
    expect(renderUses).toHaveLength(2); // group 1 shared, group 0 emitter
    expect(computeUses[0].bindGroup.layout).toBe(computeUses[1].bindGroup.layout);
    expect(renderUses.find((u) => u.group === 0)?.bindGroup.bindings).toEqual([0, 1, 2]);
    expect(renderUses.find((u) => u.group === 1)?.bindGroup.bindings).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it('binds, for rendering, exactly the bindings the render shader uses', () => {
    const code = particleRenderSource.replace(/\/\/[^\n]*/g, '');
    const g0Used = [...code.matchAll(/@group\(0\)\s*@binding\((\d+)\)\s*var(?:<[^>]*>)?\s+(\w+)/g)]
      .filter(([, , name]) => (code.match(new RegExp(`\\b${name}\\b`, 'g')) ?? []).length > 1)
      .map(([, binding]) => Number(binding));
    const g1Used = [...code.matchAll(/@group\(1\)\s*@binding\((\d+)\)\s*var(?:<[^>]*>)?\s+(\w+)/g)]
      .filter(([, , name]) => (code.match(new RegExp(`\\b${name}\\b`, 'g')) ?? []).length > 1)
      .map(([, binding]) => Number(binding));
    const uses = recordFrame().uses.filter((u) => u.kind === 'render');
    expect(uses.find((u) => u.group === 0)!.bindGroup.bindings.sort()).toEqual(g0Used.sort());
    expect(uses.find((u) => u.group === 1)!.bindGroup.bindings.sort()).toEqual(g1Used.sort());
  });
});

describe('ParticleSystem entity tracking', () => {
  function frame(ps: ParticleSystem, positions: Map<number, [number, number]>): void {
    const pass = { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, setIndexBuffer() {}, drawIndexed() {}, end() {} };
    const encoder = { beginComputePass: () => pass, beginRenderPass: () => pass } as unknown as GPUCommandEncoder;
    ps.update(encoder, {} as GPUTextureView, new Float32Array(16), 1 / 60, positions);
  }

  it('forgetEntity stops an emitter from following that id (the id may be reused)', () => {
    const ps = new ParticleSystem(mockDevice());
    ps.setupPipelines('simulate code', 'render code', 'bgra8unorm' as GPUTextureFormat);
    ps.createEmitter(DEFAULT_PARTICLE_CONFIG, 7);
    const upload = vi.spyOn(ps as unknown as { uploadConfig: (...a: unknown[]) => void }, 'uploadConfig');
    const positions = new Map<number, [number, number]>([[7, [3, 4]]]);

    frame(ps, positions);
    expect(upload.mock.calls[0].slice(1, 3)).toEqual([3, 4]);
    ps.forgetEntity(7);
    frame(ps, positions);
    expect(upload.mock.calls[1].slice(1, 3)).toEqual([0, 0]);
  });

  it('particle-simulate.wgsl uses O(1) atomicAdd slot allocation without linear scan loop in spawn', () => {
    expect(particleSimulateSource).toContain('atomicAdd(&counter[1], 1u)');
    const spawnFn = particleSimulateSource.slice(particleSimulateSource.indexOf('fn spawn('));
    expect(spawnFn).not.toMatch(/for\s*\(\s*var\s+i\s*=\s*0u/);
  });

  it('update() resets only counter[0] (4 bytes at offset 0) so GPU spawn cursor counter[1] survives frames', () => {
    const device = mockDevice();
    const ps = new ParticleSystem(device);
    ps.setupPipelines('sim', 'render', 'bgra8unorm' as GPUTextureFormat);
    ps.createEmitter(DEFAULT_PARTICLE_CONFIG);
    const pass = { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, setIndexBuffer() {}, drawIndexed() {}, end() {} };
    const encoder = { beginComputePass: () => pass, beginRenderPass: () => pass } as unknown as GPUCommandEncoder;

    ps.update(encoder, {} as GPUTextureView, new Float32Array(16), 1 / 60);
    const counterWrite = vi.mocked(device.queue.writeBuffer).mock.calls.find(
      ([, offset, data]) => offset === 0 && data instanceof Uint32Array && data.byteLength === 4,
    );
    expect(counterWrite).toBeDefined();
    expect((counterWrite![2] as Uint32Array).byteLength).toBe(4);
    expect((counterWrite![2] as Uint32Array)[0]).toBe(0);
  });

  it('syncEntityPositions tracks only emitter-bound entity IDs in-place and feeds update() with zero per-frame Map allocation', () => {
    const ps = new ParticleSystem(mockDevice());
    ps.setupPipelines('sim', 'render', 'bgra8unorm' as GPUTextureFormat);
    const h = ps.createEmitter(DEFAULT_PARTICLE_CONFIG, 42);
    const upload = vi.spyOn(ps as unknown as { uploadConfig: (...a: unknown[]) => void }, 'uploadConfig');

    const entityIds = new Uint32Array([10, 42, 99]);
    const transforms = new Float32Array(3 * 16);
    transforms[1 * 16 + 12] = 123;
    transforms[1 * 16 + 13] = -45;
    transforms[0 * 16 + 12] = 999;

    ps.syncEntityPositions(entityIds, transforms, 3);
    const pass = { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, setIndexBuffer() {}, drawIndexed() {}, end() {} };
    const encoder = { beginComputePass: () => pass, beginRenderPass: () => pass } as unknown as GPUCommandEncoder;
    ps.update(encoder, {} as GPUTextureView, new Float32Array(16), 1 / 60);
    expect(upload.mock.calls[0].slice(1, 3)).toEqual([123, -45]);

    transforms[1 * 16 + 12] = 200;
    transforms[1 * 16 + 13] = 300;
    ps.syncEntityPositions(entityIds, transforms, 3);
    ps.update(encoder, {} as GPUTextureView, new Float32Array(16), 1 / 60);
    expect(upload.mock.calls[1].slice(1, 3)).toEqual([200, 300]);

    ps.destroyEmitter(h);
    expect((ps as unknown as { trackedPositions: Map<number, unknown> }).trackedPositions.size).toBe(0);
  });

  it('clamps dt to 0.1s and caps spawnCount to maxParticles when dt = 600', () => {
    const device = mockDevice();
    const ps = new ParticleSystem(device);
    ps.setupPipelines('sim', 'render', 'bgra8unorm' as GPUTextureFormat);
    ps.createEmitter({ ...DEFAULT_PARTICLE_CONFIG, emissionRate: 1000, maxParticles: 500 });

    const computeDispatches: number[] = [];
    const computePass = {
      setPipeline() {},
      setBindGroup() {},
      dispatchWorkgroups(x: number) { computeDispatches.push(x); },
      end() {},
    };
    const renderPass = {
      setPipeline() {},
      setBindGroup() {},
      setIndexBuffer() {},
      drawIndexed() {},
      end() {},
    };
    const encoder = {
      beginComputePass: () => computePass,
      beginRenderPass: () => renderPass,
    } as unknown as GPUCommandEncoder;

    const upload = vi.spyOn(ps as unknown as { uploadConfig: (...a: unknown[]) => void }, 'uploadConfig');

    ps.update(encoder, {} as GPUTextureView, new Float32Array(16), 600);

    // 1st dispatch = simulate (ceil(500 / 64) = 8), 2nd dispatch = spawn
    expect(computeDispatches).toHaveLength(2);
    const maxWorkgroups = Math.ceil(500 / 64);
    expect(computeDispatches[1]).toBeLessThanOrEqual(maxWorkgroups);
    // With dt clamped to 0.1s and emissionRate 1000 -> 100 particles -> ceil(100 / 64) = 2
    expect(computeDispatches[1]).toBe(Math.ceil(100 / 64));
    expect(upload.mock.calls[0][3]).toBeCloseTo(0.1, 6);
    expect(upload.mock.calls[0][4]).toBe(100);

    // Even with extreme emissionRate where clamped dt * rate > maxParticles, spawnCount is capped at maxParticles
    ps.createEmitter({ ...DEFAULT_PARTICLE_CONFIG, emissionRate: 100_000, maxParticles: 500 });
    computeDispatches.length = 0;
    ps.update(encoder, {} as GPUTextureView, new Float32Array(16), 600);
    // 2nd emitter's spawn dispatch is the 4th compute dispatch
    expect(computeDispatches[3]).toBe(maxWorkgroups);
  });

  it('reuses config scratch ArrayBuffer across uploadConfig() updates (C1.4)', () => {
    const device = mockDevice();
    const ps = new ParticleSystem(device);
    ps.setupPipelines('sim', 'render', 'bgra8unorm' as GPUTextureFormat);
    ps.createEmitter(DEFAULT_PARTICLE_CONFIG);

    const pass = { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, setIndexBuffer() {}, drawIndexed() {}, end() {} };
    const encoder = { beginComputePass: () => pass, beginRenderPass: () => pass } as unknown as GPUCommandEncoder;
    const writeSpy = vi.mocked(device.queue.writeBuffer);

    ps.update(encoder, {} as GPUTextureView, new Float32Array(16), 1 / 60);
    const firstBuf = writeSpy.mock.calls.find((c) => c[2] instanceof ArrayBuffer && c[2].byteLength === 272)?.[2];
    expect(firstBuf).toBeDefined();

    writeSpy.mockClear();
    ps.update(encoder, {} as GPUTextureView, new Float32Array(16), 1 / 60);
    const secondBuf = writeSpy.mock.calls.find((c) => c[2] instanceof ArrayBuffer && c[2].byteLength === 272)?.[2];
    expect(secondBuf).toBe(firstBuf);
  });

  it('supports C5.4 lifecycle (burst, updateEmitter, pause, resume, stop), O(tracked) lookup sync, and additive indirect batching', () => {
    const device = mockDevice();
    const ps = new ParticleSystem(device);
    ps.setupPipelines('sim', 'render', 'rgba16float' as GPUTextureFormat);

    const hAlpha = ps.createEmitter({ ...DEFAULT_PARTICLE_CONFIG, maxParticles: 128, emissionRate: 0, blendMode: 'alpha' }, 7);
    const hAdd = ps.createEmitter({ ...DEFAULT_PARTICLE_CONFIG, maxParticles: 128, emissionRate: 0, blendMode: 'additive' });

    const transforms = new Float32Array(32);
    transforms[16 + 12] = 55;
    transforms[16 + 13] = -22;
    const slotOf = vi.fn((id: number) => (id === 7 ? 1 : undefined));
    ps.syncEntityPositionsByLookup(slotOf, transforms, 2);
    expect(slotOf).toHaveBeenCalledTimes(1);
    expect(slotOf).toHaveBeenCalledWith(7);

    const dispatches: number[] = [];
    const indirectCalls: number[] = [];
    const pipelinesUsed: unknown[] = [];
    const computePass = {
      setPipeline() {},
      setBindGroup() {},
      dispatchWorkgroups(x: number) { dispatches.push(x); },
      end() {},
    };
    const renderPass = {
      setPipeline(p: unknown) { pipelinesUsed.push(p); },
      setBindGroup() {},
      setIndexBuffer() {},
      drawIndexedIndirect(_buf: unknown, offset: number) { indirectCalls.push(offset); },
      end() {},
    };
    const encoder = {
      beginComputePass: () => computePass,
      beginRenderPass: () => renderPass,
    } as unknown as GPUCommandEncoder;

    // Pause blocks burst until resumed
    ps.pauseEmitter(hAlpha);
    ps.burst(hAlpha, 32);
    ps.simulate(encoder, 0.016);
    expect(dispatches).toHaveLength(2); // simulate only for both emitters (no spawn)

    // Resume fires queued burst (32 particles -> 1 workgroup)
    dispatches.length = 0;
    ps.resumeEmitter(hAlpha);
    ps.simulate(encoder, 0.016);
    expect(dispatches).toHaveLength(3); // sim(alpha), spawn(alpha), sim(add)

    // Stop suppresses continuous emission even with high rate
    ps.updateEmitter(hAdd, { emissionRate: 10_000 });
    ps.stopEmitter(hAdd);
    dispatches.length = 0;
    ps.simulate(encoder, 0.016);
    expect(dispatches).toHaveLength(2);

    // Render batches alpha then additive with drawIndexedIndirect
    ps.render(encoder, {} as GPUTextureView, new Float32Array(16));
    expect(pipelinesUsed).toHaveLength(2);
    expect(pipelinesUsed[0]).not.toBe(pipelinesUsed[1]);
    expect(indirectCalls).toEqual([0, 0]);
  });
});
