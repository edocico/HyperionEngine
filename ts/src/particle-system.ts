/**
 * GPU particle system (C5.4): manages emitters, compute simulation, alive-only
 * indirect draw, and batching by blend state inside `RenderGraph` (`scene-hdr`).
 *
 * Particles are NOT ECS entities. They live entirely on the GPU as 64-byte
 * storage structs, simulated by compute shaders and rendered via
 * `drawIndexedIndirect` inside `ParticlePass` before Bloom/Outline/FXAA.
 */

import type {
  ParticleColorStop,
  ParticleEmissionShape,
  ParticleEmitterConfig,
  ParticleHandle,
  ParticleSizeStop,
} from './particle-types';
import { PARTICLE_STRIDE_BYTES } from './particle-types';
import type { ResourcePool } from './render/resource-pool';
import { SCENE_HDR_FORMAT } from './render/formats';

/** Size of the EmitterConfig uniform buffer in bytes (17 x 16 = 272 B). */
const CONFIG_BUFFER_SIZE = 272;

/** Size of the RenderUniform buffer in bytes (7 x 16 = 112 B). */
const RENDER_UNIFORM_SIZE = 112;

/** Size of the counter storage buffer: 2 atomic u32 (alive + spawn cursor). */
const COUNTER_BUFFER_SIZE = 8;

/** Size of the indirect draw args buffer: [indexCount, instanceCount, firstIndex, baseVertex, firstInstance]. */
const INDIRECT_ARGS_SIZE = 20;

// WebGPU usage flag constants (numeric values avoid runtime reference to
// browser-only globals, enabling headless unit tests).
const COPY_DST = 0x0008;
const INDEX = 0x0010;
const UNIFORM = 0x0040;
const STORAGE = 0x0080;
const INDIRECT = 0x0100;
const TEXTURE_BINDING = 0x0004;

const STAGE_VERTEX = 0x1;
const STAGE_FRAGMENT = 0x2;
const STAGE_COMPUTE = 0x4;

/** Reset payload for `counter[0]` (aliveCount). */
const ZERO_ALIVE_COUNTER = new Uint32Array([0]);

/** Reset payload for `indirectArgs` (`indexCount = 4` for quad strip, `instanceCount = 0`). */
const RESET_INDIRECT_ARGS = new Uint32Array([4, 0, 0, 0, 0]);

/** Per-emitter GPU state. */
interface EmitterState {
  config: ParticleEmitterConfig;
  entityId: number | undefined;
  particleBuffer: GPUBuffer;
  counterBuffer: GPUBuffer;
  aliveIndicesBuffer: GPUBuffer;
  indirectArgsBuffer: GPUBuffer;
  configBuffer: GPUBuffer;
  renderUniformBuffer: GPUBuffer;
  simulateBindGroup: GPUBindGroup | null;
  spawnBindGroup: GPUBindGroup | null;
  renderBindGroup: GPUBindGroup | null;
  spawnAccumulator: number;
  elapsed: number;
  paused: boolean;
  stopped: boolean;
  pendingBurst: number;
  burstsFired: Set<number>;
}

/** The GPU pipelines a ParticleSystem draws with. */
export interface ParticlePipelines {
  simulate: GPUComputePipeline;
  spawn: GPUComputePipeline;
  render: GPURenderPipeline;
  renderAdditive?: GPURenderPipeline;
}

const ALPHA_BLEND: GPUBlendState = {
  color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
};

const ADDITIVE_BLEND: GPUBlendState = {
  color: { srcFactor: 'src-alpha', dstFactor: 'one', operation: 'add' },
  alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
};

function encodeShape(shape: ParticleEmissionShape | undefined): {
  type: number;
  edgeOnly: boolean;
  p0: number;
  p1: number;
  p2: number;
} {
  if (!shape || shape.type === 'point') {
    return { type: 0, edgeOnly: false, p0: 0, p1: 0, p2: 0 };
  }
  switch (shape.type) {
    case 'circle':
      return { type: 1, edgeOnly: Boolean(shape.edgeOnly), p0: shape.radius, p1: 0, p2: 0 };
    case 'ring':
      return { type: 2, edgeOnly: false, p0: shape.innerRadius, p1: shape.outerRadius, p2: 0 };
    case 'box':
      return { type: 3, edgeOnly: false, p0: shape.width, p1: shape.height, p2: 0 };
    case 'cone':
      return { type: 4, edgeOnly: false, p0: shape.angle, p1: shape.radius ?? 0, p2: shape.direction ?? Math.PI * 0.5 };
  }
}

function normalizeColorStops(cfg: ParticleEmitterConfig): ParticleColorStop[] {
  if (cfg.colorStops && cfg.colorStops.length > 0) {
    return cfg.colorStops.slice(0, 4).sort((a, b) => a.t - b.t);
  }
  return [
    { t: 0, color: cfg.colorStart },
    { t: 1, color: cfg.colorEnd },
  ];
}

function normalizeSizeStops(cfg: ParticleEmitterConfig): ParticleSizeStop[] {
  if (cfg.sizeStops && cfg.sizeStops.length > 0) {
    return cfg.sizeStops.slice(0, 4).sort((a, b) => a.t - b.t);
  }
  return [
    { t: 0, size: cfg.sizeStart },
    { t: 1, size: cfg.sizeEnd },
  ];
}

export class ParticleSystem {
  private readonly device: GPUDevice;
  private readonly emitters = new Map<number, EmitterState>();
  private nextHandle = 1;

  private simulatePipeline: GPUComputePipeline | null = null;
  private spawnPipeline: GPUComputePipeline | null = null;
  private renderPipeline: GPURenderPipeline | null = null;
  private renderAdditivePipeline: GPURenderPipeline | null = null;

  private computeLayout: GPUBindGroupLayout | null = null;
  private renderGroup0Layout: GPUBindGroupLayout | null = null;
  private renderGroup1Layout: GPUBindGroupLayout | null = null;
  private sharedGroup1BindGroup: GPUBindGroup | null = null;
  private sharedGroup1Refs: readonly unknown[] | null = null;

  private fallbackTierTex: GPUTexture | null = null;
  private fallbackTierView: GPUTextureView | null = null;
  private fallbackSampler: GPUSampler | null = null;
  private fallbackTexTable: GPUBuffer | null = null;

  private indexBuffer: GPUBuffer | null = null;
  private readonly trackedPositions = new Map<number, [number, number]>();

  private readonly configScratchData = new ArrayBuffer(CONFIG_BUFFER_SIZE);
  private readonly configScratchF32 = new Float32Array(this.configScratchData);
  private readonly configScratchU32 = new Uint32Array(this.configScratchData);

  private readonly renderScratchData = new ArrayBuffer(RENDER_UNIFORM_SIZE);
  private readonly renderScratchF32 = new Float32Array(this.renderScratchData);
  private readonly renderScratchU32 = new Uint32Array(this.renderScratchData);

  constructor(device: GPUDevice) {
    this.device = device;
  }

  /** Number of active emitters. */
  get emitterCount(): number {
    return this.emitters.size;
  }

  /** Lazily create explicit bind group layouts shared by compute and alpha/additive render pipelines. */
  private ensureLayouts(): void {
    if (!this.computeLayout) {
      this.computeLayout = this.device.createBindGroupLayout({
        entries: [
          { binding: 0, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
          { binding: 1, visibility: STAGE_COMPUTE, buffer: { type: 'uniform', minBindingSize: CONFIG_BUFFER_SIZE } },
          { binding: 2, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
          { binding: 3, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
          { binding: 4, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
        ],
      });
    }
    if (!this.renderGroup0Layout) {
      this.renderGroup0Layout = this.device.createBindGroupLayout({
        entries: [
          { binding: 0, visibility: STAGE_VERTEX, buffer: { type: 'read-only-storage' } },
          { binding: 1, visibility: STAGE_VERTEX, buffer: { type: 'read-only-storage' } },
          { binding: 2, visibility: STAGE_VERTEX | STAGE_FRAGMENT, buffer: { type: 'uniform', minBindingSize: RENDER_UNIFORM_SIZE } },
        ],
      });
    }
    if (!this.renderGroup1Layout) {
      this.renderGroup1Layout = this.device.createBindGroupLayout({
        entries: [
          { binding: 0, visibility: STAGE_FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
          { binding: 1, visibility: STAGE_FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
          { binding: 2, visibility: STAGE_FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
          { binding: 3, visibility: STAGE_FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
          { binding: 4, visibility: STAGE_FRAGMENT, sampler: { type: 'filtering' } },
          { binding: 5, visibility: STAGE_FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
          { binding: 6, visibility: STAGE_FRAGMENT, buffer: { type: 'read-only-storage' } },
        ],
      });
    }
  }

  private ensureFallbackGroup1Resources(): void {
    if (!this.fallbackTierTex && typeof this.device.createTexture === 'function') {
      this.fallbackTierTex = this.device.createTexture({
        size: { width: 1, height: 1, depthOrArrayLayers: 1 },
        format: SCENE_HDR_FORMAT,
        usage: TEXTURE_BINDING,
        textureBindingViewDimension: '2d-array',
        label: 'particle-fallback-tier',
      });
      this.fallbackTierView = this.fallbackTierTex.createView({ dimension: '2d-array' });
    }
    if (!this.fallbackSampler && typeof this.device.createSampler === 'function') {
      this.fallbackSampler = this.device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    }
    if (!this.fallbackTexTable) {
      this.fallbackTexTable = this.device.createBuffer({
        size: 16,
        usage: STORAGE | COPY_DST,
        label: 'particle-fallback-tex-table',
      });
    }
  }

  /**
   * Compile and install compute + alpha/additive render pipelines from shader source.
   */
  setupPipelines(
    simulateSource: string,
    renderSource: string,
    format: GPUTextureFormat = SCENE_HDR_FORMAT,
  ): void {
    this.installPipelines({ ...this.buildSimulate(simulateSource), ...this.buildRender(renderSource, format) });
  }

  /** Compile simulate + spawn compute pipelines WITHOUT installing them (hot-reload validation). */
  buildSimulate(simulateSource: string): Pick<ParticlePipelines, 'simulate' | 'spawn'> {
    this.ensureLayouts();
    const module = this.device.createShaderModule({ code: simulateSource });
    const layout = this.device.createPipelineLayout({ bindGroupLayouts: [this.computeLayout!] });
    return {
      simulate: this.device.createComputePipeline({
        layout,
        compute: { module, entryPoint: 'simulate' },
      }),
      spawn: this.device.createComputePipeline({
        layout,
        compute: { module, entryPoint: 'spawn' },
      }),
    };
  }

  /** Compile alpha & additive instanced render pipelines WITHOUT installing them (hot-reload validation). */
  buildRender(renderSource: string, format: GPUTextureFormat): Pick<ParticlePipelines, 'render' | 'renderAdditive'> {
    this.ensureLayouts();
    const module = this.device.createShaderModule({ code: renderSource });
    const layout = this.device.createPipelineLayout({
      bindGroupLayouts: [this.renderGroup0Layout!, this.renderGroup1Layout!],
    });
    const make = (blend: GPUBlendState): GPURenderPipeline => this.device.createRenderPipeline({
      layout,
      vertex: { module, entryPoint: 'vs_main' },
      fragment: {
        module,
        entryPoint: 'fs_main',
        targets: [{ format, blend, writeMask: 0xF }],
      },
      primitive: { topology: 'triangle-strip', stripIndexFormat: 'uint16' },
    });
    return {
      render: make(ALPHA_BLEND),
      renderAdditive: make(ADDITIVE_BLEND),
    };
  }

  /** Install compiled pipelines and rebind every emitter. */
  installPipelines(pipelines: Partial<ParticlePipelines>): void {
    if (pipelines.simulate) this.simulatePipeline = pipelines.simulate;
    if (pipelines.spawn) this.spawnPipeline = pipelines.spawn;
    if (pipelines.render) this.renderPipeline = pipelines.render;
    if (pipelines.renderAdditive) this.renderAdditivePipeline = pipelines.renderAdditive;
    else if (pipelines.render && !this.renderAdditivePipeline) this.renderAdditivePipeline = pipelines.render;

    if (!this.indexBuffer) {
      this.indexBuffer = this.device.createBuffer({
        size: 8, // 4 x uint16
        usage: INDEX | COPY_DST,
      });
      this.device.queue.writeBuffer(this.indexBuffer, 0, new Uint16Array([0, 1, 2, 3]));
    }

    for (const state of this.emitters.values()) this.rebuildBindGroups(state);
  }

  /** Create a new particle emitter. Optionally tracks an entity's world `[x, y]`. */
  createEmitter(config: ParticleEmitterConfig, entityId?: number): ParticleHandle {
    const handle = this.nextHandle++ as ParticleHandle;
    return this.createEmitterWithHandle(handle, config, entityId);
  }

  /** Create a particle emitter using an explicit handle (used by device.lost recovery). */
  createEmitterWithHandle(handle: ParticleHandle, config: ParticleEmitterConfig, entityId?: number): ParticleHandle {
    const numericHandle = Number(handle);
    if (Number.isFinite(numericHandle) && numericHandle >= this.nextHandle) {
      this.nextHandle = Math.trunc(numericHandle) + 1;
    }
    const maxParticles = Math.max(1, Math.trunc(config.maxParticles));
    const normalized: ParticleEmitterConfig = { ...config, maxParticles };

    const particleBuffer = this.device.createBuffer({
      size: maxParticles * PARTICLE_STRIDE_BYTES,
      usage: STORAGE | COPY_DST,
    });
    const counterBuffer = this.device.createBuffer({
      size: COUNTER_BUFFER_SIZE,
      usage: STORAGE | COPY_DST,
    });
    const aliveIndicesBuffer = this.device.createBuffer({
      size: maxParticles * 4,
      usage: STORAGE | COPY_DST,
    });
    const indirectArgsBuffer = this.device.createBuffer({
      size: INDIRECT_ARGS_SIZE,
      usage: STORAGE | INDIRECT | COPY_DST,
    });
    this.device.queue.writeBuffer(indirectArgsBuffer, 0, RESET_INDIRECT_ARGS);

    const configBuffer = this.device.createBuffer({
      size: CONFIG_BUFFER_SIZE,
      usage: UNIFORM | COPY_DST,
    });
    const renderUniformBuffer = this.device.createBuffer({
      size: RENDER_UNIFORM_SIZE,
      usage: UNIFORM | COPY_DST,
    });

    const state: EmitterState = {
      config: normalized,
      entityId,
      particleBuffer,
      counterBuffer,
      aliveIndicesBuffer,
      indirectArgsBuffer,
      configBuffer,
      renderUniformBuffer,
      simulateBindGroup: null,
      spawnBindGroup: null,
      renderBindGroup: null,
      spawnAccumulator: 0,
      elapsed: 0,
      paused: false,
      stopped: false,
      pendingBurst: 0,
      burstsFired: new Set<number>(),
    };

    this.rebuildBindGroups(state);
    this.emitters.set(handle, state);
    if (entityId !== undefined && !this.trackedPositions.has(entityId)) {
      this.trackedPositions.set(entityId, [0, 0]);
    }
    return handle;
  }

  /** Update an existing emitter's configuration dynamically (keeps GPU buffers alive). */
  updateEmitter(handle: ParticleHandle, patch: Partial<ParticleEmitterConfig>): void {
    const state = this.emitters.get(handle);
    if (!state) return;
    // Never shrink/grow buffer capacity in place; ignore maxParticles changes safely.
    const { maxParticles: _ignored, ...rest } = patch;
    state.config = { ...state.config, ...rest, maxParticles: state.config.maxParticles };
    if (patch.bursts !== undefined) {
      state.burstsFired.clear();
    }
  }

  /** Queue an immediate burst of `count` particles on the next simulate step. */
  burst(handle: ParticleHandle, count: number): void {
    const state = this.emitters.get(handle);
    if (!state || count <= 0) return;
    state.pendingBurst += Math.trunc(count);
  }

  /** Pause both simulation and emission for an emitter. */
  pauseEmitter(handle: ParticleHandle): void {
    const state = this.emitters.get(handle);
    if (state) state.paused = true;
  }

  /** Resume simulation and emission for an emitter. */
  resumeEmitter(handle: ParticleHandle): void {
    const state = this.emitters.get(handle);
    if (state) state.paused = false;
  }

  /** Stop further emission while letting surviving particles finish their lifetime. */
  stopEmitter(handle: ParticleHandle): void {
    const state = this.emitters.get(handle);
    if (state) state.stopped = true;
  }

  /** Stop every emitter tracking `entityId` (called when that entity is destroyed). */
  forgetEntity(entityId: number): void {
    for (const state of this.emitters.values()) {
      if (state.entityId === entityId) state.entityId = undefined;
    }
    this.trackedPositions.delete(entityId);
  }

  private pruneTrackedEntity(entityId: number | undefined): void {
    if (entityId === undefined) return;
    for (const state of this.emitters.values()) {
      if (state.entityId === entityId) return;
    }
    this.trackedPositions.delete(entityId);
  }

  /**
   * O(N) fallback sync of tracked entity `[x, y]` positions from flat columns.
   * Prefer `syncEntityPositionsByLookup` when an O(1) id->slot lookup is available.
   */
  syncEntityPositions(
    entityIds: Uint32Array,
    transforms: Float32Array,
    entityCount: number,
  ): void {
    if (this.trackedPositions.size === 0) return;
    for (let i = 0; i < entityCount; i++) {
      const pos = this.trackedPositions.get(entityIds[i]);
      if (pos !== undefined) {
        const base = i * 16;
        pos[0] = transforms[base + 12];
        pos[1] = transforms[base + 13];
      }
    }
  }

  /**
   * O(tracked) sync of tracked entity `[x, y]` positions using an O(1) `slotOf(entityId)` lookup.
   */
  syncEntityPositionsByLookup(
    slotOf: (entityId: number) => number | undefined,
    transforms: Float32Array,
    entityCount: number,
  ): void {
    if (this.trackedPositions.size === 0) return;
    for (const [entityId, pos] of this.trackedPositions) {
      const slot = slotOf(entityId);
      if (slot !== undefined && slot >= 0 && slot < entityCount) {
        const base = slot * 16;
        pos[0] = transforms[base + 12];
        pos[1] = transforms[base + 13];
      }
    }
  }

  /** Destroy a specific emitter and release its GPU resources. */
  destroyEmitter(handle: ParticleHandle): void {
    const state = this.emitters.get(handle);
    if (!state) return;
    const entityId = state.entityId;
    state.particleBuffer.destroy();
    state.counterBuffer.destroy();
    state.aliveIndicesBuffer.destroy();
    state.indirectArgsBuffer.destroy();
    state.configBuffer.destroy();
    state.renderUniformBuffer.destroy();
    this.emitters.delete(handle);
    this.pruneTrackedEntity(entityId);
  }

  private resolveEmitterPos(state: EmitterState, posMap: Map<number, [number, number]>): [number, number] {
    if (state.entityId !== undefined) {
      const pos = posMap.get(state.entityId);
      if (pos) return [pos[0], pos[1]];
    }
    const p = state.config.position;
    return p ? [p[0], p[1]] : [0, 0];
  }

  /**
   * Step 1 (compute): simulate surviving particles, emit continuous/burst spawns,
   * compact alive indices, and populate each emitter's indirect draw arguments.
   */
  simulate(
    encoder: GPUCommandEncoder,
    dt: number,
    entityPositions?: Map<number, [number, number]>,
    stage?: (name: string) => void,
  ): void {
    if (!this.simulatePipeline || !this.spawnPipeline || this.emitters.size === 0) return;
    const clampedDt = Math.max(0, Math.min(dt, 0.1));
    const posMap = entityPositions ?? this.trackedPositions;

    stage?.('simulate');
    for (const state of this.emitters.values()) {
      const [emitterX, emitterY] = this.resolveEmitterPos(state, posMap);
      let stepDt = 0;
      let spawnCount = 0;

      if (!state.paused) {
        stepDt = clampedDt;
        state.elapsed += clampedDt;

        // Scheduled bursts.
        const bursts = state.config.bursts;
        if (bursts) {
          for (let i = 0; i < bursts.length; i++) {
            const b = bursts[i];
            if (!state.burstsFired.has(i) && state.elapsed >= b.time) {
              state.burstsFired.add(i);
              state.pendingBurst += Math.max(0, Math.trunc(b.count));
            }
          }
        }

        if (state.pendingBurst > 0) {
          spawnCount += state.pendingBurst;
          state.pendingBurst = 0;
        }

        const allowContinuous = !state.stopped && !state.config.oneShot;
        if (allowContinuous && state.config.emissionRate > 0) {
          state.spawnAccumulator += state.config.emissionRate * clampedDt;
          const rawSpawn = Math.floor(state.spawnAccumulator);
          spawnCount += rawSpawn;
          state.spawnAccumulator -= rawSpawn;
        }
        spawnCount = Math.min(state.config.maxParticles, spawnCount);
      }

      // Reset alive counter and indirect instance count while keeping ring cursor counter[1].
      this.device.queue.writeBuffer(state.counterBuffer, 0, ZERO_ALIVE_COUNTER);
      this.device.queue.writeBuffer(state.indirectArgsBuffer, 0, RESET_INDIRECT_ARGS);
      this.uploadConfig(state, emitterX, emitterY, stepDt, spawnCount);

      const simPass = encoder.beginComputePass();
      simPass.setPipeline(this.simulatePipeline);
      simPass.setBindGroup(0, state.simulateBindGroup!);
      simPass.dispatchWorkgroups(Math.ceil(state.config.maxParticles / 64));
      simPass.end();

      if (spawnCount > 0) {
        const spawnPass = encoder.beginComputePass();
        spawnPass.setPipeline(this.spawnPipeline);
        spawnPass.setBindGroup(0, state.spawnBindGroup!);
        spawnPass.dispatchWorkgroups(Math.ceil(spawnCount / 64));
        spawnPass.end();
      }
    }
  }

  private resolveGroup1BindGroup(resources?: ResourcePool): GPUBindGroup | null {
    this.ensureLayouts();
    this.ensureFallbackGroup1Resources();
    if (!this.renderGroup1Layout) return null;

    const t0 = resources?.getTextureView('tier0') ?? this.fallbackTierView;
    const t1 = resources?.getTextureView('tier1') ?? this.fallbackTierView;
    const t2 = resources?.getTextureView('tier2') ?? this.fallbackTierView;
    const t3 = resources?.getTextureView('tier3') ?? this.fallbackTierView;
    const smp = resources?.getSampler('texSampler') ?? this.fallbackSampler;
    const lb = resources?.getTextureView('light-buffer') ?? this.fallbackTierView;
    const tbl = resources?.getBuffer('tex-table') ?? this.fallbackTexTable;
    if (!t0 || !t1 || !t2 || !t3 || !smp || !lb || !tbl) return null;

    const prev = this.sharedGroup1Refs;
    if (
      this.sharedGroup1BindGroup &&
      prev &&
      prev[0] === t0 &&
      prev[1] === t1 &&
      prev[2] === t2 &&
      prev[3] === t3 &&
      prev[4] === smp &&
      prev[5] === lb &&
      prev[6] === tbl
    ) {
      return this.sharedGroup1BindGroup;
    }
    this.sharedGroup1BindGroup = this.device.createBindGroup({
      layout: this.renderGroup1Layout,
      entries: [
        { binding: 0, resource: t0 },
        { binding: 1, resource: t1 },
        { binding: 2, resource: t2 },
        { binding: 3, resource: t3 },
        { binding: 4, resource: smp },
        { binding: 5, resource: lb },
        { binding: 6, resource: { buffer: tbl } },
      ],
    });
    this.sharedGroup1Refs = [t0, t1, t2, t3, smp, lb, tbl];
    return this.sharedGroup1BindGroup;
  }

  /**
   * Step 2 (render): single render pass onto `targetView` (`scene-hdr`), batched
   * by pipeline state (`alpha` then `additive`) using alive-only indirect draws.
   */
  render(
    encoder: GPUCommandEncoder,
    targetView: GPUTextureView,
    cameraVP: Float32Array,
    resources?: ResourcePool,
    lightGroupCount = 0,
    entityPositions?: Map<number, [number, number]>,
    stage?: (name: string) => void,
  ): void {
    if (!this.renderPipeline || !this.indexBuffer || this.emitters.size === 0) return;
    const group1 = this.resolveGroup1BindGroup(resources);
    if (!group1) return;

    const posMap = entityPositions ?? this.trackedPositions;
    const alphaBatch: EmitterState[] = [];
    const additiveBatch: EmitterState[] = [];

    for (const state of this.emitters.values()) {
      const [ex, ey] = this.resolveEmitterPos(state, posMap);
      this.uploadRenderUniform(state, cameraVP, ex, ey, lightGroupCount);
      if (state.config.blendMode === 'additive') additiveBatch.push(state);
      else alphaBatch.push(state);
    }

    stage?.('render');
    const pass = encoder.beginRenderPass({
      colorAttachments: [{ view: targetView, loadOp: 'load', storeOp: 'store' }],
    });
    pass.setIndexBuffer(this.indexBuffer, 'uint16');
    pass.setBindGroup(1, group1);

    const drawBatch = (pipeline: GPURenderPipeline, batch: EmitterState[]) => {
      if (batch.length === 0) return;
      pass.setPipeline(pipeline);
      for (const state of batch) {
        pass.setBindGroup(0, state.renderBindGroup!);
        if (typeof pass.drawIndexedIndirect === 'function') {
          pass.drawIndexedIndirect(state.indirectArgsBuffer, 0);
        } else {
          pass.drawIndexed(4, state.config.maxParticles);
        }
      }
    };

    drawBatch(this.renderPipeline, alphaBatch);
    drawBatch(this.renderAdditivePipeline ?? this.renderPipeline, additiveBatch);
    pass.end();
  }

  /**
   * Combined backwards-compatible update (`simulate` + `render`) used by standalone unit tests.
   */
  update(
    encoder: GPUCommandEncoder,
    targetView: GPUTextureView,
    cameraVP: Float32Array,
    dt: number,
    entityPositions?: Map<number, [number, number]>,
  ): void {
    if (!this.simulatePipeline || !this.spawnPipeline || !this.renderPipeline || !this.indexBuffer) return;
    if (this.emitters.size === 0) return;
    this.simulate(encoder, dt, entityPositions);
    this.render(encoder, targetView, cameraVP, undefined, 0, entityPositions);
  }

  /** Destroy all emitters and shared GPU resources. */
  destroy(): void {
    const handles = [...this.emitters.keys()];
    for (const handle of handles) {
      this.destroyEmitter(handle as ParticleHandle);
    }
    this.trackedPositions.clear();
    this.indexBuffer?.destroy();
    this.indexBuffer = null;
    this.fallbackTierTex?.destroy();
    this.fallbackTierTex = null;
    this.fallbackTierView = null;
    this.fallbackSampler = null;
    this.fallbackTexTable?.destroy();
    this.fallbackTexTable = null;
    this.sharedGroup1BindGroup = null;
    this.sharedGroup1Refs = null;
    this.simulatePipeline = null;
    this.spawnPipeline = null;
    this.renderPipeline = null;
    this.renderAdditivePipeline = null;
    this.computeLayout = null;
    this.renderGroup0Layout = null;
    this.renderGroup1Layout = null;
  }

  /** Pack EmitterConfig into the 272-byte uniform buffer matching `particle-simulate.wgsl`. */
  private uploadConfig(
    state: EmitterState,
    emitterX: number,
    emitterY: number,
    dt: number,
    spawnCount: number,
  ): void {
    const cfg = state.config;
    const f32 = this.configScratchF32;
    const u32 = this.configScratchU32;
    f32.fill(0);

    const shape = encodeShape(cfg.shape);
    const colorStops = normalizeColorStops(cfg);
    const sizeStops = normalizeSizeStops(cfg);
    const attractors = (cfg.attractors ?? []).slice(0, 2);

    let flags = 0;
    if (cfg.alignToVelocity) flags |= 1;
    if (shape.edgeOnly) flags |= 2;
    if (cfg.space === 'local') flags |= 4;

    f32[0] = emitterX;
    f32[1] = emitterY;
    f32[2] = dt;
    f32[3] = state.elapsed;
    f32[4] = cfg.lifetime[0];
    f32[5] = cfg.lifetime[1];
    f32[6] = cfg.velocityMin[0];
    f32[7] = cfg.velocityMin[1];
    f32[8] = cfg.velocityMax[0];
    f32[9] = cfg.velocityMax[1];
    f32[10] = cfg.sizeStart;
    f32[11] = cfg.sizeEnd;
    f32[12] = cfg.gravity[0];
    f32[13] = cfg.gravity[1];
    f32[14] = Math.max(0, cfg.drag ?? 0);
    u32[15] = cfg.maxParticles;

    u32[16] = spawnCount;
    u32[17] = shape.type;
    u32[18] = flags;
    u32[19] = colorStops.length;
    u32[20] = sizeStops.length;
    u32[21] = attractors.length;
    f32[22] = cfg.rotation ? cfg.rotation[0] : 0;
    f32[23] = cfg.rotation ? cfg.rotation[1] : 0;
    f32[24] = cfg.angularVelocity ? cfg.angularVelocity[0] : 0;
    f32[25] = cfg.angularVelocity ? cfg.angularVelocity[1] : 0;
    f32[26] = shape.p0;
    f32[27] = shape.p1;
    f32[28] = shape.p2;
    f32[29] = cfg.turbulence?.strength ?? 0;
    f32[30] = cfg.turbulence?.frequency ?? 0.05;
    f32[31] = cfg.turbulence?.speed ?? 1;

    // colorStops: 4 x vec4f starting at float offset 32 (byte 128)
    for (let i = 0; i < colorStops.length; i++) {
      const c = colorStops[i].color;
      f32[32 + i * 4] = c[0];
      f32[32 + i * 4 + 1] = c[1];
      f32[32 + i * 4 + 2] = c[2];
      f32[32 + i * 4 + 3] = c[3];
      f32[48 + i] = colorStops[i].t;
    }

    // sizeStops: values at float offset 52 (byte 208), times at 56 (byte 224)
    for (let i = 0; i < sizeStops.length; i++) {
      f32[52 + i] = sizeStops[i].size;
      f32[56 + i] = sizeStops[i].t;
    }

    // attractors: 2 x vec4f starting at float offset 60 (byte 240)
    for (let i = 0; i < attractors.length; i++) {
      const a = attractors[i];
      f32[60 + i * 4] = a.x;
      f32[60 + i * 4 + 1] = a.y;
      f32[60 + i * 4 + 2] = a.strength;
      f32[60 + i * 4 + 3] = a.radius;
    }

    this.device.queue.writeBuffer(state.configBuffer, 0, this.configScratchData);
  }

  /** Pack RenderUniform into the 112-byte uniform buffer matching `particle-render.wgsl`. */
  private uploadRenderUniform(
    state: EmitterState,
    cameraVP: Float32Array,
    emitterX: number,
    emitterY: number,
    lightGroupCount: number,
  ): void {
    const cfg = state.config;
    const f32 = this.renderScratchF32;
    const u32 = this.renderScratchU32;
    f32.fill(0);

    f32.set(cameraVP.subarray(0, 16), 0);
    f32[16] = emitterX;
    f32[17] = emitterY;
    f32[18] = cfg.depth ?? 0;
    f32[19] = state.elapsed;
    u32[20] = cfg.texture ?? 0;
    u32[21] = cfg.flipbook ? Math.max(1, Math.trunc(cfg.flipbook.cols)) : 1;
    u32[22] = cfg.flipbook ? Math.max(1, Math.trunc(cfg.flipbook.rows)) : 1;
    f32[23] = cfg.flipbook?.fps ?? 0;

    let flags = 0;
    if (cfg.space === 'local') flags |= 1;
    if (cfg.receivesLight) flags |= 2;
    if (cfg.flipbook?.loop !== false) flags |= 4;
    if (cfg.flipbook?.randomStart) flags |= 8;
    u32[24] = flags;
    u32[25] = Math.max(0, Math.trunc(lightGroupCount));

    this.device.queue.writeBuffer(state.renderUniformBuffer, 0, this.renderScratchData);
  }

  /** Create or recreate group 0 bind groups for an emitter. */
  private rebuildBindGroups(state: EmitterState): void {
    if (!this.simulatePipeline || !this.spawnPipeline || !this.renderPipeline) return;
    this.ensureLayouts();
    const computeEntries = (): GPUBindGroupEntry[] => [
      { binding: 0, resource: { buffer: state.particleBuffer } },
      { binding: 1, resource: { buffer: state.configBuffer } },
      { binding: 2, resource: { buffer: state.counterBuffer } },
      { binding: 3, resource: { buffer: state.aliveIndicesBuffer } },
      { binding: 4, resource: { buffer: state.indirectArgsBuffer } },
    ];
    state.simulateBindGroup = this.device.createBindGroup({
      layout: this.computeLayout!,
      entries: computeEntries(),
    });
    state.spawnBindGroup = this.device.createBindGroup({
      layout: this.computeLayout!,
      entries: computeEntries(),
    });
    state.renderBindGroup = this.device.createBindGroup({
      layout: this.renderGroup0Layout!,
      entries: [
        { binding: 0, resource: { buffer: state.particleBuffer } },
        { binding: 1, resource: { buffer: state.aliveIndicesBuffer } },
        { binding: 2, resource: { buffer: state.renderUniformBuffer } },
      ],
    });
  }
}
