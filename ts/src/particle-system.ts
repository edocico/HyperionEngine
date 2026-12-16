/**
 * GPU particle system: manages emitters, compute simulation, and instanced rendering.
 *
 * Particles are NOT ECS entities. They live entirely on the GPU as storage buffers,
 * simulated by compute shaders and rendered as instanced point-sprite quads.
 * Rendering happens AFTER the main RenderGraph, drawn on top of the swapchain
 * with `loadOp: 'load'`.
 */

import type { ParticleEmitterConfig, ParticleHandle } from './particle-types';
import { PARTICLE_STRIDE_BYTES } from './particle-types';

/** Size of the EmitterConfig uniform buffer in bytes (must be 16-byte aligned). */
const CONFIG_BUFFER_SIZE = 112;

// WebGPU usage flag constants (numeric values avoid runtime reference to
// browser-only globals like GPUBufferUsage, enabling headless unit tests).
const STORAGE = 0x0080;
const COPY_DST = 0x0008;
const UNIFORM = 0x0040;
const INDEX = 0x0010;

/** Size of the counter storage buffer: 2 atomic u32 (alive + spawn counter). */
const COUNTER_BUFFER_SIZE = 8;

/** Reusable 4-byte zero payload for resetting only `counter[0]` (aliveCount). */
const ZERO_ALIVE_COUNTER = new Uint32Array([0]);

/** Per-emitter GPU state. */
interface EmitterState {
  config: ParticleEmitterConfig;
  entityId: number | undefined;
  particleBuffer: GPUBuffer;
  counterBuffer: GPUBuffer;
  configBuffer: GPUBuffer;
  cameraBuffer: GPUBuffer;
  simulateBindGroup: GPUBindGroup | null;
  spawnBindGroup: GPUBindGroup | null;
  renderBindGroup: GPUBindGroup | null;
  spawnAccumulator: number;
}

/** The GPU pipelines a ParticleSystem draws with. */
export interface ParticlePipelines {
  simulate: GPUComputePipeline;
  spawn: GPUComputePipeline;
  render: GPURenderPipeline;
}

export class ParticleSystem {
  private readonly device: GPUDevice;
  private readonly emitters = new Map<number, EmitterState>();
  private nextHandle = 1;

  private simulatePipeline: GPUComputePipeline | null = null;
  private spawnPipeline: GPUComputePipeline | null = null;
  private renderPipeline: GPURenderPipeline | null = null;
  private indexBuffer: GPUBuffer | null = null;
  private readonly trackedPositions = new Map<number, [number, number]>();

  constructor(device: GPUDevice) {
    this.device = device;
  }

  /** Number of active emitters. */
  get emitterCount(): number {
    return this.emitters.size;
  }

  /**
   * Compile and install the compute and render pipelines from shader source.
   * Called once by the renderer after creation.
   */
  setupPipelines(
    simulateSource: string,
    renderSource: string,
    format: GPUTextureFormat,
  ): void {
    this.installPipelines({ ...this.buildSimulate(simulateSource), ...this.buildRender(renderSource, format) });
  }

  /**
   * Compile the simulate + spawn compute pipelines WITHOUT installing them,
   * so a hot-reload can have the GPU validate them first.
   */
  buildSimulate(simulateSource: string): Pick<ParticlePipelines, 'simulate' | 'spawn'> {
    const module = this.device.createShaderModule({ code: simulateSource });
    return {
      // Advance physics
      simulate: this.device.createComputePipeline({
        layout: 'auto',
        compute: { module, entryPoint: 'simulate' },
      }),
      // Spawn new particles
      spawn: this.device.createComputePipeline({
        layout: 'auto',
        compute: { module, entryPoint: 'spawn' },
      }),
    };
  }

  /** Compile the instanced point-sprite render pipeline WITHOUT installing it. */
  buildRender(renderSource: string, format: GPUTextureFormat): Pick<ParticlePipelines, 'render'> {
    const module = this.device.createShaderModule({ code: renderSource });
    return {
      render: this.device.createRenderPipeline({
        layout: 'auto',
        vertex: {
          module,
          entryPoint: 'vs_main',
        },
        fragment: {
          module,
          entryPoint: 'fs_main',
          targets: [{
            format,
            blend: {
              color: {
                srcFactor: 'src-alpha',
                dstFactor: 'one-minus-src-alpha',
                operation: 'add',
              },
              alpha: {
                srcFactor: 'one',
                dstFactor: 'one-minus-src-alpha',
                operation: 'add',
              },
            },
            writeMask: 0xF, // GPUColorWrite.ALL
          }],
        },
        primitive: {
          topology: 'triangle-strip',
          stripIndexFormat: 'uint16',
        },
      }),
    };
  }

  /**
   * Make the given pipelines current and rebind every emitter. Bind groups
   * built from an `'auto'` layout fit only the pipeline that produced it, so
   * an emitter left on the old ones would fail validation every frame.
   */
  installPipelines(pipelines: Partial<ParticlePipelines>): void {
    if (pipelines.simulate) this.simulatePipeline = pipelines.simulate;
    if (pipelines.spawn) this.spawnPipeline = pipelines.spawn;
    if (pipelines.render) this.renderPipeline = pipelines.render;

    // Shared index buffer for quad triangle strip: [0, 1, 2, 3]. Once — it
    // does not depend on the shaders.
    if (!this.indexBuffer) {
      this.indexBuffer = this.device.createBuffer({
        size: 8, // 4 x uint16
        usage: INDEX | COPY_DST,
      });
      this.device.queue.writeBuffer(
        this.indexBuffer, 0,
        new Uint16Array([0, 1, 2, 3]),
      );
    }

    for (const state of this.emitters.values()) this.rebuildBindGroups(state);
  }

  /**
   * Create a new particle emitter. Returns a handle for later management.
   * Optionally ties the emitter position to an entity (by external ID).
   */
  createEmitter(config: ParticleEmitterConfig, entityId?: number): ParticleHandle {
    const handle = this.nextHandle++ as ParticleHandle;

    // Particle storage buffer (zeroed = all dead particles)
    const particleBuffer = this.device.createBuffer({
      size: config.maxParticles * PARTICLE_STRIDE_BYTES,
      usage: STORAGE | COPY_DST,
    });

    // Counter buffer: [aliveCount, spawnCounter]
    const counterBuffer = this.device.createBuffer({
      size: COUNTER_BUFFER_SIZE,
      usage: STORAGE | COPY_DST,
    });

    // Config uniform buffer
    const configBuffer = this.device.createBuffer({
      size: CONFIG_BUFFER_SIZE,
      usage: UNIFORM | COPY_DST,
    });

    // Camera uniform buffer (mat4x4f = 64 bytes)
    const cameraBuffer = this.device.createBuffer({
      size: 64,
      usage: UNIFORM | COPY_DST,
    });

    const state: EmitterState = {
      config,
      entityId,
      particleBuffer,
      counterBuffer,
      configBuffer,
      cameraBuffer,
      simulateBindGroup: null,
      spawnBindGroup: null,
      renderBindGroup: null,
      spawnAccumulator: 0,
    };

    // Create bind groups
    this.rebuildBindGroups(state);

    this.emitters.set(handle, state);
    if (entityId !== undefined && !this.trackedPositions.has(entityId)) {
      this.trackedPositions.set(entityId, [0, 0]);
    }
    return handle;
  }

  /**
   * Stops every emitter that follows `entityId`: the entity is gone and its id
   * may be reused, so the emitter must not start following the next owner.
   * The emitter stays, at the origin, like one created without an entity.
   */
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
   * Update emitter world `[x, y]` positions in-place for only the entity IDs
   * tracked by active emitters, avoiding per-frame Map and pair allocations.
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

  /** Destroy a specific emitter and its GPU resources. */
  destroyEmitter(handle: ParticleHandle): void {
    const state = this.emitters.get(handle);
    if (!state) return;
    const entityId = state.entityId;
    state.particleBuffer.destroy();
    state.counterBuffer.destroy();
    state.configBuffer.destroy();
    state.cameraBuffer.destroy();
    this.emitters.delete(handle);
    this.pruneTrackedEntity(entityId);
  }

  /**
   * Per-frame update: simulate, spawn, and render all emitters.
   *
   * @param encoder - GPUCommandEncoder for compute passes
   * @param swapchainView - The swapchain texture view to render onto (loadOp: 'load')
   * @param cameraVP - Camera view-projection matrix (Float32Array of 16 f32)
   * @param dt - Delta time in seconds
   * @param entityPositions - Optional map of entityId -> [x, y] for position tracking
   */
  update(
    encoder: GPUCommandEncoder,
    swapchainView: GPUTextureView,
    cameraVP: Float32Array,
    dt: number,
    entityPositions?: Map<number, [number, number]>,
  ): void {
    if (!this.simulatePipeline || !this.spawnPipeline || !this.renderPipeline || !this.indexBuffer) return;
    if (this.emitters.size === 0) return;

    const clampedDt = Math.max(0, Math.min(dt, 0.1));
    const posMap = entityPositions ?? this.trackedPositions;

    for (const state of this.emitters.values()) {
      // Resolve emitter position from tracked entity if available
      let emitterX = 0;
      let emitterY = 0;
      if (state.entityId !== undefined) {
        const pos = posMap.get(state.entityId);
        if (pos) {
          emitterX = pos[0];
          emitterY = pos[1];
        }
      }

      // Accumulate fractional spawns across frames for accurate emission rates
      state.spawnAccumulator += state.config.emissionRate * clampedDt;
      const rawSpawn = Math.floor(state.spawnAccumulator);
      const spawnCount = Math.min(state.config.maxParticles, rawSpawn);
      state.spawnAccumulator -= rawSpawn;

      // Upload config uniform
      this.uploadConfig(state, emitterX, emitterY, clampedDt, spawnCount);

      // Upload camera VP for this emitter
      this.device.queue.writeBuffer(state.cameraBuffer, 0, cameraVP as Float32Array<ArrayBuffer>);

      // Reset only counter[0] (aliveCount) each frame; preserve counter[1] (spawn ring cursor).
      this.device.queue.writeBuffer(state.counterBuffer, 0, ZERO_ALIVE_COUNTER);

      // --- Compute: simulate ---
      const simPass = encoder.beginComputePass();
      simPass.setPipeline(this.simulatePipeline);
      simPass.setBindGroup(0, state.simulateBindGroup!);
      simPass.dispatchWorkgroups(Math.ceil(state.config.maxParticles / 64));
      simPass.end();

      // --- Compute: spawn ---
      if (spawnCount > 0) {
        const spawnPass = encoder.beginComputePass();
        spawnPass.setPipeline(this.spawnPipeline);
        spawnPass.setBindGroup(0, state.spawnBindGroup!);
        spawnPass.dispatchWorkgroups(Math.ceil(spawnCount / 64));
        spawnPass.end();
      }

      // --- Render: instanced point sprites ---
      const renderPass = encoder.beginRenderPass({
        colorAttachments: [{
          view: swapchainView,
          loadOp: 'load',
          storeOp: 'store',
        }],
      });
      renderPass.setPipeline(this.renderPipeline);
      renderPass.setBindGroup(0, state.renderBindGroup!);
      renderPass.setIndexBuffer(this.indexBuffer, 'uint16');
      renderPass.drawIndexed(4, state.config.maxParticles);
      renderPass.end();
    }
  }

  /** Destroy all emitters and shared resources. */
  destroy(): void {
    const handles = [...this.emitters.keys()];
    for (const handle of handles) {
      this.destroyEmitter(handle as ParticleHandle);
    }
    this.trackedPositions.clear();
    this.indexBuffer?.destroy();
    this.indexBuffer = null;
    this.simulatePipeline = null;
    this.spawnPipeline = null;
    this.renderPipeline = null;
  }

  private readonly configScratchData = new ArrayBuffer(CONFIG_BUFFER_SIZE);
  private readonly configScratchF32 = new Float32Array(this.configScratchData);
  private readonly configScratchU32 = new Uint32Array(this.configScratchData);

  /** Pack the EmitterConfig into the 112-byte uniform buffer matching the WGSL layout. */
  private uploadConfig(
    state: EmitterState,
    emitterX: number,
    emitterY: number,
    dt: number,
    spawnCount: number,
  ): void {
    const cfg = state.config;
    const data = this.configScratchData;
    const f32 = this.configScratchF32;
    const u32 = this.configScratchU32;

    // vec2f emitterPos (offset 0)
    f32[0] = emitterX;
    f32[1] = emitterY;
    // f32 dt (offset 8)
    f32[2] = dt;
    // f32 emissionRate (offset 12)
    f32[3] = cfg.emissionRate;
    // f32 lifetimeMin (offset 16)
    f32[4] = cfg.lifetime[0];
    // f32 lifetimeMax (offset 20)
    f32[5] = cfg.lifetime[1];
    // f32 velocityMinX (offset 24)
    f32[6] = cfg.velocityMin[0];
    // f32 velocityMinY (offset 28)
    f32[7] = cfg.velocityMin[1];
    // f32 velocityMaxX (offset 32)
    f32[8] = cfg.velocityMax[0];
    // f32 velocityMaxY (offset 36)
    f32[9] = cfg.velocityMax[1];
    // colorStart RGBA (offset 40-52)
    f32[10] = cfg.colorStart[0];
    f32[11] = cfg.colorStart[1];
    f32[12] = cfg.colorStart[2];
    f32[13] = cfg.colorStart[3];
    // colorEnd RGBA (offset 56-68)
    f32[14] = cfg.colorEnd[0];
    f32[15] = cfg.colorEnd[1];
    f32[16] = cfg.colorEnd[2];
    f32[17] = cfg.colorEnd[3];
    // f32 sizeStart (offset 72)
    f32[18] = cfg.sizeStart;
    // f32 sizeEnd (offset 76)
    f32[19] = cfg.sizeEnd;
    // f32 gravityX (offset 80)
    f32[20] = cfg.gravity[0];
    // f32 gravityY (offset 84)
    f32[21] = cfg.gravity[1];
    // u32 maxParticles (offset 88)
    u32[22] = cfg.maxParticles;
    // u32 spawnCount (offset 92)
    u32[23] = spawnCount;
    // u32 _pad0 (offset 96)
    u32[24] = 0;
    // u32 _pad1 (offset 100)
    u32[25] = 0;
    // Extra padding to 112 bytes
    u32[26] = 0;
    u32[27] = 0;

    this.device.queue.writeBuffer(state.configBuffer, 0, data);
  }

  /** Create or recreate bind groups for an emitter. */
  private rebuildBindGroups(state: EmitterState): void {
    if (!this.simulatePipeline || !this.spawnPipeline || !this.renderPipeline) return;

    // Every pipeline here uses `layout: 'auto'`. An auto layout accepts only
    // bind groups built from that same pipeline's getBindGroupLayout(), even
    // when another pipeline's looks identical. So simulate and spawn each get
    // their own, with the same buffers. Sharing one dropped every frame that
    // spawned a particle.
    const computeEntries = (): GPUBindGroupEntry[] => [
      { binding: 0, resource: { buffer: state.particleBuffer } },
      { binding: 1, resource: { buffer: state.configBuffer } },
      { binding: 2, resource: { buffer: state.counterBuffer } },
    ];
    state.simulateBindGroup = this.device.createBindGroup({
      layout: this.simulatePipeline.getBindGroupLayout(0),
      entries: computeEntries(),
    });
    state.spawnBindGroup = this.device.createBindGroup({
      layout: this.spawnPipeline.getBindGroupLayout(0),
      entries: computeEntries(),
    });

    // An auto layout also holds only the bindings the shader uses: binding a
    // buffer the render shader does not read is a createBindGroup error.
    state.renderBindGroup = this.device.createBindGroup({
      layout: this.renderPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: state.particleBuffer } },
        { binding: 1, resource: { buffer: state.cameraBuffer } },
      ],
    });
  }
}
