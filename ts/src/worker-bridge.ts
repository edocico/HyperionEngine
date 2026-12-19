import { parseImageDimensions } from "./asset-pipeline/image-dimensions";
import { ExecutionMode } from "./capabilities";
import type { LightingQuality } from "./lighting-api";
import type { ParticleEmitterConfig, ParticleHandle } from "./particle-types";
import { tileGridLayout } from "./sprite-atlas";
import { computeBitmapTargetSpec, NUM_TIERS, TIER_SIZES } from "./texture-manager";
import type {
  ActiveTransport,
  CameraViewport,
  CanvasAlphaMode,
  DynamicTextureSource,
  KTX2Variants,
  LoadTextureOptions,
  LoopConfigUpdate,
  PostProcessingOptions,
  RenderMode,
  RenderTargetHandle,
  RenderTargetOptions,
  ResolvedPhysicsConfig,
  TextureHandle,
  TextureInfo,
  TextureRegion,
  TiledTexture,
  WorkerTransport,
} from "./types";
import { FIXED_TIMESTEP, MAX_GPU_ENTITIES, RING_DEFAULT_CAPACITY, STAGING_STRIDE, type DirectWasmEngine } from "./protocol.generated";
import { RenderStateShadow } from "./render-state-shadow";
import type { SyncedEntityRenderStateSnapshot } from "./render/entity-render-state";
import { RemoteTextureMirror } from "./remote-texture-mirror";
import {
  resolveWorkerAssetUrl,
  type RemoteSelectionOp,
  type RenderOutlineOptions,
  type RenderWorkerOutMessage,
  type SerializedMaterialDescriptor,
  type TextureTiersState,
  type TiledTextureBitmapData,
  type TiledTextureBitmapTile,
} from "./render-worker-protocol";
import type { MaterialDescriptor } from "./render/material-registry";
import type { PixelProbeRequest, PixelProbeResult, TransformsProbeResult } from "./render/debug-probe";
import type { GpuPickRequest } from "./render/gpu-picker";
import type { GpuFrameTiming, PassTiming } from "./render/gpu-profiler";
import type { BloomConfig } from "./render/passes/bloom-pass";
import type { TransparentSortReadback } from "./render/transparent-sort-probe";
import { SharedRenderStateReader, computeSharedRenderStateByteLength } from "./shared-render-state";
import { collectRecyclableWorkerBuffers, type WorkerRenderState } from "./worker-render-state";
import {
  BUILD_META,
  EMPTY_WASM_FEATURES,
  WasmBuildError,
  WorkerStartError,
  featuresOf,
  loadEngineGlue,
  type WasmBuild,
  type WasmBuildErrorReason,
  type WasmFeatures,
  type WasmLoader,
} from "./wasm-loader";

function wasmBuildErrorFromMsg(msg: Record<string, unknown>, fallbackBuild: WasmBuild): WasmBuildError {
  const errBuild = (msg.build as WasmBuild | undefined) ?? fallbackBuild;
  const meta = BUILD_META[errBuild];
  return new WasmBuildError({
    build: errBuild,
    reason: (msg.reason as WasmBuildErrorReason | undefined) ?? "load",
    specifier: (msg.specifier as string | undefined) ?? meta.specifier,
    npmScript: (msg.npmScript as string | undefined) ?? meta.npmScript,
    cause: msg.error,
  });
}
import {
  createRingBuffer,
  RingBufferProducer,
  RingBufferReader,
} from "./ring-buffer";
import { BackpressuredProducer, type BackpressureMode } from "./backpressure";
import { CameraSyncRing } from "./camera-sync-ring";
import type { ImmediateOverrideRecord } from "./immediate-state";
import { WorkerSupervisor } from "./supervisor";
import { classifyWorkerError, type DeviceRecoveredEvent, type WorkerErrorKind } from "./resilience";
import { TickSequencer } from "./tick-sequencer";
import {
  EMPTY_PHYSICS_FRAME,
  capturePhysicsFrame,
  servePhysicsQuery,
  type BatchedPhysicsQuery,
  type BatchedPhysicsQueryResult,
  type PhysicsFrame,
  type PhysicsQueryRequest,
  type PhysicsQueryResponse,
  type PhysicsWireWasm,
} from "./physics-wire";
import { PendingRequests } from "./pending-requests";

export interface BridgeOptions {
  build?: WasmBuild;
  physicsConfig?: ResolvedPhysicsConfig;
  onDeviceLost?: (reason: string) => void;
  commandBufferSize?: number;
  backpressure?: BackpressureMode;
  onOverflow?: (count: number) => void;
  onWorkerTimeout?: (workerId: 1 | 2) => void;
  powerPreference?: GPUPowerPreference;
  scatterThreshold?: number;
  maxEntities?: number;
  /** Maximum unacknowledged ticks in flight for Modes A and B flow-control (default 2). */
  maxInFlightTicks?: number;
  /** Mode A RPC timeout in ms (textures/probes). Default 30000. */
  rpcTimeoutMs?: number;
  /** Initial simulation loop configuration (fixedTimestep, maxSubSteps, timeScale, interpolation). */
  readonly loopConfig?: LoopConfigUpdate;
  /** Render worker scheduling mode for Mode A (`'continuous'` or `'on-demand'`). */
  readonly renderMode?: RenderMode;
  readonly alphaMode?: CanvasAlphaMode;
  readonly clearColor?: readonly [number, number, number, number];
  readonly msaa?: 1 | 4;
  /** Worker command transport (`'auto'`, `'sab'`, or `'transferable'`). */
  readonly workerTransport?: WorkerTransport;
  /** Called on post-init worker runtime faults (`crash`, `timeout`, `wasm-trap`, `message-error`) (C9.2). */
  readonly onRuntimeFault?: (fault: { workerId: 1 | 2; kind: WorkerErrorKind; message: string }) => void;
  /** Supervisor heartbeat check interval in ms (default `1000`, C9.2). */
  readonly supervisorCheckIntervalMs?: number;
  /** Consecutive missed expected heartbeats before triggering timeout (default `3`, C9.2). */
  readonly supervisorMaxMissedBeats?: number;
  /** Existing producer to rebind during transparent restart/degradation (C9.2). */
  readonly existingCommandBuffer?: BackpressuredProducer;
  /** Internal Mode A device-lost callback so Hyperion can coordinate recovery without double-firing onDeviceLost (C9.3). */
  readonly onInternalDeviceLost?: (reason: string) => void;
}

export interface GpuUploadPlan {
  readonly mode: 'full' | 'scatter' | 'none';
  readonly dirtyCount: number;
  readonly dirtyRatio: number;
  readonly stagingData: Uint32Array | null;
  readonly dirtyIndices: Uint32Array | null;
}

/** Render state transferred from the engine each frame (SoA layout). */
export interface GPURenderState {
  entityCount: number;
  transforms: Float32Array;    // 16 f32/entity (mat4x4)
  bounds: Float32Array;        // 4 f32/entity (xyz + radius)
  renderMeta: Uint32Array;     // 2 u32/entity (meshHandle + renderPrimitive)
  texIndices: Uint32Array;     // 1 u32/entity
  primParams: Float32Array;    // 8 f32/entity (primitive parameters)
  entityIds: Uint32Array;      // 1 u32/entity (external entity ID)
  listenerX: number;           // audio listener world-space X
  listenerY: number;           // audio listener world-space Y
  listenerZ: number;           // audio listener world-space Z
  tickCount: number;           // cumulative WASM fixed-timestep tick count
  interpolationAlpha?: number; // sub-step interpolation factor [0, 1]
  // Dirty staging data (for scatter upload path)
  dirtyCount: number;
  dirtyRatio: number;
  stagingData: Uint32Array | null;    // 32 u32 per dirty entity
  dirtyIndices: Uint32Array | null;   // slot index per dirty entity
  /**
   * Optional stateful GPU upload selector provided by `RenderStateShadow` (P6a).
   * Consumes pending full/scatter deltas once so duplicate RAF renders or static
   * frames (`'none'`) skip redundant PCIe uploads cleanly.
   */
  consumeGpuUpload?: (scatterThreshold: number) => GpuUploadPlan;
  // Physics debug lines (Phase 16): 8 f32 per line [ax,ay,bx,by,r,g,b,a].
  // Non-null only on physics-debug builds while debug rendering is enabled.
  physicsDebugLines?: Float32Array | null;
  // Lighting engine-level state (Phase 17). Read back from WASM rather than
  // kept as a TypeScript copy for the same reason as the audio listener:
  // during a `ReplayPlayer` run the commands come off the tape, so a local
  // copy on this side would be stale.
  ambientR: number;
  ambientG: number;
  ambientB: number;
  ambientIntensity: number;
  lightingBackend: number;     // 0=off, 1=lit, 2=gi
  // Transparent sort inputs (phase 5b §4.2). Carried INSIDE the render state,
  // never on the message: Mode A forwards only `{ renderState }` to its render
  // worker. NaN when a WASM build or a transport site lacks them — never 0;
  // the renderer normalises (render/frame-inputs.ts).
  /** Live rows with the Transparent bit (Rust recount): sizes the sort's gather. */
  transparentCount: number;
  /** Changes whenever the slot -> external id mapping changed: gates the entity-ids upload. */
  entityIdsGeneration: number;
  /** Compact lighting indices (P6c) for O(L + O + R) deriveLightGroups. */
  lightingIndexGeneration?: number;
  lightSlots?: Uint32Array;
  occluderSlots?: Uint32Array;
  receiverSlots?: Uint32Array;
}

/**
 * Bridge between the main-thread `Hyperion` facade and the WASM simulation.
 *
 * Transport boundary (Mode A & B): renderer inputs travel *inside*
 * `renderState`, whereas main-thread-only data (`seq`, `tickCount`, and the
 * `physics` frame) travel *beside* `renderState` on `tick-done` so Mode A never
 * forwards physics frames or buffers to the render worker.
 */
export interface EngineBridge {
  mode: ExecutionMode;
  /** Active command transport backing this bridge (`'sab'`, `'transferable'`, or `'direct'`). */
  readonly transport?: ActiveTransport;
  commandBuffer: BackpressuredProducer;
  /** Compile-time WASM features detected once the build is ready. */
  readonly wasmFeatures?: WasmFeatures;
  /** Send a tick signal. In Mode C, this runs synchronously. */
  tick(dt: number): void;
  /** Latest sub-step interpolation factor `[0, 1]` reported by WASM. */
  readonly interpolationAlpha?: number;
  /** Update WASM fixed timestep / sub-steps / timeScale / interpolation parameters. */
  setLoopConfig?(config: LoopConfigUpdate): void;
  /** Step the simulation deterministically by `ticks` fixed ticks. */
  stepTicks?(ticks: number): void;
  /** Set Mode A RenderWorker scheduling mode (`'continuous'` or `'on-demand'`). */
  setRenderMode?(mode: RenderMode): void;
  /** Trigger a render pass on the Mode A RenderWorker (when running `'on-demand'`). */
  requestRender?(): void;
  /** Wait for the engine to be ready. */
  ready(): Promise<void>;
  /** Shut down the engine. */
  destroy(): void;
  /** Get the latest render state (SoA: transforms, bounds, renderMeta, texIndices). */
  latestRenderState: GPURenderState | null;
  /** Resize the rendering surface. Only needed for Mode A (render worker). */
  resize?(width: number, height: number): void;
  /**
   * Lighting quality for a renderer that is not on this thread: Mode A's
   * render worker. `LightingAPI.setQuality` emits no ring-buffer command.
   */
  setLightingQuality?(quality: LightingQuality): void;
  /** Post-processing options for a renderer running in Mode A's worker. */
  setPostProcessing?(options: PostProcessingOptions): void;
  /** Mode A RenderWorker Command Channel methods (absent in Modes B & C). */
  readonly hasRemoteRenderer?: boolean;
  setPaused?(paused: boolean): void;
  setCameraViewProjection?(vp: Float32Array): void;
  setBloom?(enabled: boolean, config?: BloomConfig): void;
  setOutlines?(enabled: boolean, options?: RenderOutlineOptions): void;
  setSelection?(op: RemoteSelectionOp, entityId?: number, styleIndex?: number): void;
  setMsaa?(samples: 1 | 4): void;
  setImmediateOverrides?(
    entries: ReadonlyArray<ImmediateOverrideRecord | readonly [number, number, number, number | null]>,
  ): void;
  syncEntityRenderState?(snapshot: SyncedEntityRenderStateSnapshot): void;
  setClearColor?(r: number, g: number, b: number, a?: number): void;
  setViewports?(viewports: readonly CameraViewport[] | null): void;
  createRenderTarget?(width: number, height: number, opts?: RenderTargetOptions): Promise<RenderTargetHandle>;
  loadTexture?(url: string, tierOrOpts?: number | LoadTextureOptions): Promise<TextureHandle>;
  unloadTexture?(handle: TextureHandle): boolean;
  getTextureInfo?(handle: TextureHandle): TextureInfo | null;
  loadTiledTexture?(url: string, opts?: { filter?: 'linear' | 'nearest'; mipmaps?: boolean }): Promise<TiledTexture>;
  unloadTiledTexture?(tiled: TiledTexture): boolean;
  createDynamicTexture?(width: number, height: number, opts?: LoadTextureOptions): Promise<TextureHandle>;
  updateTexture?(handle: TextureHandle, source: DynamicTextureSource, region?: TextureRegion): void;
  compactTextures?(): void;
  selectKTX2Variant?(variants: KTX2Variants): string | null;
  readonly compressionFormat?: GPUTextureFormat | null;
  readonly textureTiers?: TextureTiersState | null;
  readonly tierUtilization?: number[];
  readonly textureLayerCounts?: Uint16Array;
  readonly gpuTextureBytes?: number;
  createParticleEmitter?(config: ParticleEmitterConfig, entityId?: number): ParticleHandle;
  updateParticleEmitter?(handle: ParticleHandle, config: Partial<ParticleEmitterConfig>): void;
  burstParticles?(handle: ParticleHandle, count: number): void;
  controlParticleEmitter?(handle: ParticleHandle, action: 'pause' | 'resume' | 'stop'): void;
  destroyParticleEmitter?(handle: ParticleHandle): void;
  forgetParticleEntity?(entityId: number): void;
  recompileShader?(passName: string, shaderCode: string): void;
  readonly gpuProfilingSupported?: boolean;
  enableGpuProfiling?(): boolean;
  disableGpuProfiling?(): void;
  getGpuTimings?(): PassTiming[];
  getGpuFrameTiming?(): GpuFrameTiming | null;
  debugProbePixels?(request: PixelProbeRequest): Promise<PixelProbeResult>;
  debugProbeTransforms?(): Promise<TransformsProbeResult>;
  debugProbeSort?(): Promise<TransparentSortReadback>;
  gpuPickRect?(request: GpuPickRequest): Promise<number[]>;
  onGpuUncapturedError?(cb: (message: string) => void): () => void;
  registerMaterial?(id: number, descriptor: MaterialDescriptor): void;
  updateMaterialUniforms?(id: number, uniforms: Float32Array | readonly number[]): void;
  unregisterMaterial?(id: number): void;
  registerPrimitiveType?(typeId: number, wgslSource: string): void;
  createMesh?(handle: number, data: import('./types').MeshData): void;
  updateMesh?(handle: number, data: import('./types').MeshData): void;
  destroyMesh?(handle: number): void;
  addPostProcessPass?(name: string, wgslSource: string, uniforms?: Float32Array | readonly number[]): void;
  updatePostProcessUniforms?(name: string, uniforms: Float32Array | readonly number[]): void;
  removePostProcessPass?(name: string): void;
  registerWorkerPass?(name: string, moduleUrl: string, params?: Record<string, unknown>): void;
  updateWorkerPass?(name: string, params: Record<string, unknown>): void;
  unregisterWorkerPass?(name: string): void;
  /**
   * Determinism harness (Phase 16): canonical FNV-1a 64 state hash.
   * Resolves null on non-dev-tools WASM builds. Optional: present on all
   * built-in bridges.
   */
  getStateHash?(): Promise<bigint | null>;
  /**
   * The number the next tick will carry. Contract: once `processed.seq >= s`,
   * every command written before tick `s` was sent has been consumed — so a
   * command written now (every flush happens inside `tick()`, before the tick
   * is sent) is consumed by that tick at the latest. A custom bridge must keep
   * it, or the entity id quarantine releases ids too early.
   * Optional: a bridge without it never releases a freed id.
   */
  readonly nextTickSeq?: number;
  /** The latest tick the engine has fully processed, and its fixed-tick count after it. */
  readonly processed?: { readonly seq: number; readonly tickCount: number };
  /** Drain FIFO physics frames captured since the last call. */
  takePhysicsFrames?(): PhysicsFrame[];
  /** Execute a spatial physics query against the simulation thread. */
  physicsQuery?(query: PhysicsQueryRequest): Promise<PhysicsQueryResponse>;
  /** Reset the simulation world to empty (C2.2). */
  reset?(): Promise<void>;
  /** Capture portable WASM snapshot bytes + live external entity IDs (C2.2). */
  snapshotCreate?(): Promise<{ wasmBytes: Uint8Array; entityIds: number[] } | null>;
  /** Restore WASM world from snapshot bytes and return restored live entity IDs (C2.2). */
  snapshotRestore?(wasmBytes: Uint8Array): Promise<{ ok: boolean; entityIds: number[] }>;
  /** Push a raw Binary Protocol v2 command batch and advance `ticks` deterministically (C10.1). */
  replayCommands?(data: Uint8Array, ticks: number): Promise<{ entityIds: number[] }>;
  /** Read raw TLV component bytes for an entity when running a `dev-tools` WASM build (C10.2). */
  debugGetComponents?(entityId: number): Promise<Uint8Array | null>;
  /** Last simulation tick duration in ms reported by WASM worker or direct bridge (C10.4). */
  readonly lastSimMs?: number;
  /** Compact WASM allocations (`entityMap` / `renderState`) and CPU shadow/SAB buffers. */
  compactWasm?(opts: { entityMap: boolean; renderState: boolean; aggressive?: boolean }): void;
  /** Current WASM linear memory size in bytes (Modes A, B, C). */
  readonly wasmHeapBytes?: number;
  /** Current WASM EntityMap slot capacity (Modes A, B, C). */
  readonly entityMapCapacity?: number;
  /** Latest GPU entity/sort/scatter buffer allocation in Mode A's render worker. */
  readonly gpuBufferBytes?: number;
  /** Latest forward-pass draw call count in Mode A's render worker (C10.4). */
  readonly drawCalls?: number;
  /** Count of malformed/rejected commands observed in WASM since bridge creation. */
  readonly rejectedCommands?: number;
  /** Total dropped ring bytes on unknown-opcode resync in WASM since bridge creation. */
  readonly droppedCommandBytes?: number;
  /** Force a simulated worker fault for resilience testing/verification (C9.2). */
  forceFault?(workerId: 1 | 2, kind: WorkerErrorKind, message?: string): void;
  /** Restart only Worker 1 (ECS) inside Mode A while keeping Render Worker alive (C9.2). */
  restartEcsWorker?(): Promise<void>;
  /** Trigger transparent WebGPU device recovery inside Mode A's Render Worker (C9.3). */
  recoverDevice?(attempt?: number): Promise<DeviceRecoveredEvent>;
}

function createQueryBatcher(worker: Worker, pending: PendingRequests) {
  const queued: BatchedPhysicsQuery[] = [];
  const inFlightBatches: number[][] = [];
  let microtaskScheduled = false;

  const flush = (): void => {
    microtaskScheduled = false;
    if (queued.length === 0 || pending.isClosed) {
      queued.length = 0;
      return;
    }
    const batch = queued.splice(0);
    inFlightBatches.push(batch.map((item) => item.id));
    worker.postMessage({ type: "physics-query", batch });
  };

  return {
    enqueue(query: PhysicsQueryRequest): Promise<PhysicsQueryResponse> {
      const { id, promise } = pending.addQuery();
      if (!pending.isClosed) {
        queued.push({ id, query });
        if (!microtaskScheduled) {
          microtaskScheduled = true;
          queueMicrotask(flush);
        }
      }
      return promise;
    },
    flush,
    takeBatch(): number[] | undefined {
      return inFlightBatches.shift();
    },
    clear(): void {
      queued.length = 0;
      inFlightBatches.length = 0;
    },
  };
}

function settleQueryBatchResults(
  pending: PendingRequests,
  results: readonly BatchedPhysicsQueryResult[] | undefined,
  expectedIds?: readonly number[],
): void {
  if (results) {
    for (const item of results) {
      pending.settleQuery(item.id, item.response);
    }
  }
  if (expectedIds) {
    for (const id of expectedIds) {
      pending.settleQuery(id, { ok: false, error: "Missing physics query result from worker" });
    }
  }
}

/**
 * Create the engine bridge for Mode B (Partial Isolation: Worker ECS + Main Thread Render).
 */
export function createWorkerBridge(
  options: BridgeOptions = {},
): EngineBridge {
  const build: WasmBuild = options.build ?? "core";
  const ringCapacity = options.commandBufferSize ?? RING_DEFAULT_CAPACITY;
  const hasSab =
    typeof SharedArrayBuffer !== "undefined"
    && typeof crossOriginIsolated !== "undefined"
    && crossOriginIsolated;
  const useTransferable =
    options.workerTransport === "transferable"
    || (options.workerTransport !== "sab" && !hasSab);

  const ringBacking: SharedArrayBuffer | ArrayBuffer = useTransferable
    ? new ArrayBuffer(32 + ringCapacity)
    : createRingBuffer(ringCapacity);
  const supervisorHeader: SharedArrayBuffer | ArrayBuffer = useTransferable
    ? new ArrayBuffer(32)
    : ringBacking;
  const localReader = useTransferable ? new RingBufferReader(ringBacking) : null;
  const commandSlabPool: ArrayBuffer[] = [];
  const MAX_COMMAND_SLAB_POOL = 8;

  const producer = new RingBufferProducer(ringBacking);
  let commandBuffer: BackpressuredProducer;
  if (options.existingCommandBuffer) {
    options.existingCommandBuffer.rebindInner(producer);
    commandBuffer = options.existingCommandBuffer;
  } else {
    commandBuffer = new BackpressuredProducer(producer, {
      mode: options.backpressure,
      onOverflow: options.onOverflow,
    });
  }

  function drainTransferableCommands(): { commandBytes: ArrayBuffer; commandByteLength: number } | null {
    if (!useTransferable || !localReader) return null;
    commandBuffer.flush();
    const { bytes } = localReader.extractUnread(producer.writeHead);
    if (bytes.byteLength === 0) return null;
    let buf: ArrayBuffer | undefined;
    while (commandSlabPool.length > 0) {
      const candidate = commandSlabPool.pop()!;
      if (candidate.byteLength >= bytes.byteLength) {
        buf = candidate;
        break;
      }
    }
    if (!buf) {
      let nextCap = 4096;
      while (nextCap < bytes.byteLength) nextCap *= 2;
      buf = new ArrayBuffer(nextCap);
    }
    new Uint8Array(buf, 0, bytes.byteLength).set(bytes);
    return { commandBytes: buf, commandByteLength: bytes.byteLength };
  }

  function recycleCommandBuffers(buffers: readonly ArrayBuffer[] | undefined): void {
    if (!useTransferable || !Array.isArray(buffers)) return;
    for (const buf of buffers) {
      if (buf instanceof ArrayBuffer && buf.byteLength > 0 && commandSlabPool.length < MAX_COMMAND_SLAB_POOL) {
        commandSlabPool.push(buf);
      }
    }
  }

  let w1TicksSinceCheckB = 0;
  const maxInFlightTicks = Math.max(1, Math.floor(options.maxInFlightTicks ?? 2));
  const ticks = new TickSequencer();
  let faultedB = false;
  let settled = false;
  let destroyed = false;
  const emitFaultB = (kind: WorkerErrorKind, message: string): void => {
    if (destroyed || faultedB) return;
    faultedB = true;
    supervisor.recordError(1, kind, message);
    options.onRuntimeFault?.({ workerId: 1, kind, message });
  };
  const supervisor = new WorkerSupervisor(supervisorHeader, {
    maxMissedBeats: options.supervisorMaxMissedBeats,
    onTimeout: (workerId) => {
      if (options.onWorkerTimeout) options.onWorkerTimeout(workerId);
      else console.warn(`[Hyperion] Worker ${workerId} heartbeat timeout`);
      if (settled && !destroyed) {
        emitFaultB("timeout", `Worker ${workerId} heartbeat timeout`);
      }
    },
  });
  const supervisorInterval = setInterval(() => {
    const hasInFlightW1 = (ticks.nextSeq - 1) > ticks.processed.seq;
    const w1Expected = w1TicksSinceCheckB > 0 || hasInFlightW1;
    w1TicksSinceCheckB = 0;
    supervisor.check({ w1Expected });
  }, options.supervisorCheckIntervalMs ?? 1000);
  (supervisorInterval as { unref?: () => void }).unref?.();

  const worker = new Worker(
    new URL("./engine-worker.ts", import.meta.url),
    { type: "module" }
  );

  const pending = new PendingRequests();
  const queryBatcher = createQueryBatcher(worker, pending);
  const physicsFrames: PhysicsFrame[] = [];

  let readyResolve: () => void;
  let readyReject: (err: Error) => void;
  const readyPromise = new Promise<void>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  readyPromise.catch(() => {});

  let wasmFeatures: WasmFeatures = EMPTY_WASM_FEATURES;
  let latestRenderState: GPURenderState | null = null;
  let interpolationAlphaB = 1;
  let wasmHeapBytesB = 0;
  let entityMapCapacityB = 0;
  let rejectedCommandsB = 0;
  let droppedCommandBytesB = 0;
  let lastSimMsB = 0;

  const shadowB = new RenderStateShadow();

  function failWorker(err: Error) {
    pending.fail(err.message);
    queryBatcher.clear();
    if (!settled) {
      settled = true;
      readyReject(err);
    }
  }

  worker.onerror = (event) => {
    if (destroyed) return;
    const message = (event as { message?: string } | undefined)?.message ?? "Engine Worker failed to load";
    failWorker(new WorkerStartError(`Engine Worker failed: ${message}`));
    if (settled) emitFaultB(classifyWorkerError(message, "crash"), message);
  };
  worker.onmessageerror = () => {
    if (destroyed) return;
    const message = "Engine Worker message deserialization failed";
    failWorker(new WorkerStartError(message));
    if (settled) emitFaultB("message-error", message);
  };

  worker.onmessage = (event) => {
    if (destroyed) return;
    const msg = event.data;
    if (useTransferable) {
      supervisor.incrementHeartbeat(1);
      recycleCommandBuffers(msg.recycledCommandBuffers as readonly ArrayBuffer[] | undefined);
    }
    if (msg.type === "tick-done") {
      ticks.ack(msg.seq, msg.tickCount);
      if (typeof msg.interpolationAlpha === "number") interpolationAlphaB = msg.interpolationAlpha;
      if (typeof msg.wasmHeapBytes === "number") wasmHeapBytesB = msg.wasmHeapBytes;
      if (typeof msg.entityMapCapacity === "number") entityMapCapacityB = msg.entityMapCapacity;
      if (typeof msg.rejectedCommands === "number") rejectedCommandsB = msg.rejectedCommands;
      if (typeof msg.droppedCommandBytes === "number") droppedCommandBytesB = msg.droppedCommandBytes;
      if (typeof msg.lastSimMs === "number") lastSimMsB = msg.lastSimMs;
      if (wasmFeatures.physics2d) {
        physicsFrames.push((msg.physics as PhysicsFrame | undefined) ?? EMPTY_PHYSICS_FRAME);
      }
    }
    if (msg.type === "ready") {
      wasmFeatures = (msg.features as WasmFeatures | undefined) ?? EMPTY_WASM_FEATURES;
      if (typeof msg.entityMapCapacity === "number") entityMapCapacityB = msg.entityMapCapacity;
      if (!settled) {
        settled = true;
        readyResolve();
      }
    } else if (msg.type === "compact-done") {
      if (typeof msg.entityMapCapacity === "number") entityMapCapacityB = msg.entityMapCapacity;
      if (typeof msg.wasmHeapBytes === "number") wasmHeapBytesB = msg.wasmHeapBytes;
    } else if (msg.type === "reset-done") {
      if (typeof msg.entityMapCapacity === "number") entityMapCapacityB = msg.entityMapCapacity;
      if (typeof msg.wasmHeapBytes === "number") wasmHeapBytesB = msg.wasmHeapBytes;
      shadowB.reset();
      if (msg.renderState) {
        const rs = msg.renderState as WorkerRenderState;
        shadowB.applyWorkerState(rs, 0);
        latestRenderState = shadowB.toGPURenderState();
        const recyclable = collectRecyclableWorkerBuffers(rs);
        if (recyclable.length > 0 && !destroyed) {
          worker.postMessage({ type: "recycle", buffers: recyclable }, recyclable);
        }
      } else {
        latestRenderState = null;
      }
      physicsFrames.length = 0;
      pending.settleLifecycle<void>(msg.requestId as number, undefined);
    } else if (msg.type === "snapshot-create-result") {
      const result = msg.ok && msg.data instanceof ArrayBuffer
        ? { wasmBytes: new Uint8Array(msg.data), entityIds: (msg.entityIds as number[] | undefined) ?? [] }
        : null;
      pending.settleLifecycle(msg.requestId as number, result);
    } else if (msg.type === "snapshot-restore-result") {
      if (typeof msg.entityMapCapacity === "number") entityMapCapacityB = msg.entityMapCapacity;
      if (typeof msg.wasmHeapBytes === "number") wasmHeapBytesB = msg.wasmHeapBytes;
      if (msg.ok && msg.renderState) {
        const rs = msg.renderState as WorkerRenderState;
        shadowB.reset();
        shadowB.applyWorkerState(rs, rs.tickCount ?? 0);
        latestRenderState = shadowB.toGPURenderState();
        const recyclable = collectRecyclableWorkerBuffers(rs);
        if (recyclable.length > 0 && !destroyed) {
          worker.postMessage({ type: "recycle", buffers: recyclable }, recyclable);
        }
      }
      pending.settleLifecycle(msg.requestId as number, {
        ok: Boolean(msg.ok),
        entityIds: (msg.entityIds as number[] | undefined) ?? [],
      });
    } else if (msg.type === "replay-commands-done") {
      if (typeof msg.entityMapCapacity === "number") entityMapCapacityB = msg.entityMapCapacity;
      if (typeof msg.wasmHeapBytes === "number") wasmHeapBytesB = msg.wasmHeapBytes;
      if (msg.renderState) {
        const rs = msg.renderState as WorkerRenderState;
        shadowB.reset();
        shadowB.applyWorkerState(rs, rs.tickCount ?? 0);
        latestRenderState = shadowB.toGPURenderState();
        const recyclable = collectRecyclableWorkerBuffers(rs);
        if (recyclable.length > 0 && !destroyed) {
          worker.postMessage({ type: "recycle", buffers: recyclable }, recyclable);
        }
      }
      pending.settleLifecycle(msg.requestId as number, {
        entityIds: (msg.entityIds as number[] | undefined) ?? [],
      });
    } else if (msg.type === "error") {
      console.error("Engine Worker error:", msg.error);
      const errText = String(msg.error);
      if (msg.stage === "wasm-load") {
        failWorker(wasmBuildErrorFromMsg(msg, build));
      } else {
        failWorker(new WorkerStartError(`Engine Worker error: ${errText}`));
      }
      if (settled) emitFaultB(classifyWorkerError(errText, "crash"), errText);
    } else if (msg.type === "physics-query-result") {
      settleQueryBatchResults(
        pending,
        msg.results as readonly BatchedPhysicsQueryResult[] | undefined,
        queryBatcher.takeBatch(),
      );
    } else if (msg.type === "debug-get-components-result") {
      pending.settleLifecycle(
        msg.requestId as number,
        msg.ok && msg.data instanceof ArrayBuffer ? new Uint8Array(msg.data) : null,
      );
    } else if (msg.type === "state-hash-result") {
      pending.settleStateHash(
        msg.requestId as number,
        msg.hash === null || msg.hash === undefined ? null : BigInt(msg.hash),
      );
    } else if (msg.type === "tick-done" && msg.renderState) {
      const rs = msg.renderState as WorkerRenderState;
      shadowB.applyWorkerState(rs, msg.tickCount ?? 0);
      latestRenderState = shadowB.toGPURenderState();
      const recyclable = collectRecyclableWorkerBuffers(rs);
      if (recyclable.length > 0 && !destroyed) {
        worker.postMessage({ type: "recycle", buffers: recyclable }, recyclable);
      }
    }
  };

  worker.postMessage({
    type: "init",
    transport: useTransferable ? "transferable" : "sab",
    commandBuffer: useTransferable ? null : ringBacking,
    build,
    physicsConfig: options.physicsConfig,
    ...(options.scatterThreshold !== undefined ? { scatterThreshold: options.scatterThreshold } : {}),
    ...(options.loopConfig !== undefined ? { loopConfig: options.loopConfig } : {}),
  });

  return {
    mode: ExecutionMode.PartialIsolation,
    transport: useTransferable ? "transferable" : "sab",
    commandBuffer,
    get wasmFeatures() {
      return wasmFeatures;
    },
    get interpolationAlpha() {
      return interpolationAlphaB;
    },
    tick(dt: number) {
      if ((ticks.nextSeq - 1) - ticks.processed.seq >= maxInFlightTicks) return;
      w1TicksSinceCheckB++;
      queryBatcher.flush();
      if (useTransferable) {
        const drained = drainTransferableCommands();
        if (drained) {
          worker.postMessage(
            { type: "tick", dt, seq: ticks.send(), ...drained },
            [drained.commandBytes],
          );
        } else {
          worker.postMessage({ type: "tick", dt, seq: ticks.send() });
        }
        return;
      }
      commandBuffer.flush();
      const head = producer.writeHead;
      worker.postMessage({ type: "tick", dt, seq: ticks.send(), head });
    },
    setLoopConfig(config: LoopConfigUpdate) {
      if (destroyed) return;
      worker.postMessage({ type: "loop-config", config });
    },
    stepTicks(n: number) {
      if (destroyed) return;
      w1TicksSinceCheckB++;
      queryBatcher.flush();
      if (useTransferable) {
        const drained = drainTransferableCommands();
        if (drained) {
          worker.postMessage(
            { type: "step-ticks", ticks: n, seq: ticks.send(), ...drained },
            [drained.commandBytes],
          );
        } else {
          worker.postMessage({ type: "step-ticks", ticks: n, seq: ticks.send() });
        }
        return;
      }
      commandBuffer.flush();
      const head = producer.writeHead;
      worker.postMessage({ type: "step-ticks", ticks: n, seq: ticks.send(), head });
    },
    get nextTickSeq() {
      return ticks.nextSeq;
    },
    get processed() {
      return ticks.processed;
    },
    async ready() {
      await readyPromise;
    },
    destroy() {
      destroyed = true;
      shadowB.reset();
      queryBatcher.clear();
      physicsFrames.length = 0;
      pending.destroy();
      clearInterval(supervisorInterval);
      worker.terminate();
      if (!settled) {
        settled = true;
        readyReject(new DOMException("Engine destroyed", "AbortError"));
      }
    },
    get latestRenderState() {
      return latestRenderState;
    },
    get wasmHeapBytes() {
      return wasmHeapBytesB;
    },
    get entityMapCapacity() {
      return entityMapCapacityB;
    },
    get rejectedCommands() {
      return rejectedCommandsB;
    },
    get droppedCommandBytes() {
      return droppedCommandBytesB;
    },
    get lastSimMs() {
      return lastSimMsB;
    },
    forceFault(workerId: 1 | 2, kind: WorkerErrorKind, message = `Forced worker ${workerId} ${kind}`) {
      if (destroyed) return;
      if (workerId === 1) {
        try { worker.terminate(); } catch {}
      }
      emitFaultB(kind, message);
    },
    compactWasm(opts: { entityMap: boolean; renderState: boolean; aggressive?: boolean }) {
      if (destroyed) return;
      if (opts.renderState) {
        const live = latestRenderState?.entityCount ?? 0;
        if (shadowB.compact(live, opts.aggressive === true) && latestRenderState !== null) {
          latestRenderState = shadowB.toGPURenderState();
        }
      }
      if (opts.entityMap || opts.renderState) {
        worker.postMessage({
          type: "compact",
          entityMap: opts.entityMap,
          renderState: opts.renderState,
          ...(opts.aggressive !== undefined ? { aggressive: opts.aggressive } : {}),
        });
      }
    },
    takePhysicsFrames() {
      return physicsFrames.splice(0);
    },
    physicsQuery(query: PhysicsQueryRequest) {
      return queryBatcher.enqueue(query);
    },
    getStateHash() {
      const { id, promise } = pending.addStateHash();
      if (!pending.isClosed) {
        worker.postMessage({ type: "state-hash", requestId: id });
      }
      return promise;
    },
    reset() {
      const { id, promise } = pending.addLifecycle<void>();
      if (!pending.isClosed) {
        queryBatcher.clear();
        if (useTransferable) {
          const drained = drainTransferableCommands();
          if (drained) {
            worker.postMessage({ type: "reset", requestId: id, ...drained }, [drained.commandBytes]);
          } else {
            worker.postMessage({ type: "reset", requestId: id });
          }
        } else {
          commandBuffer.flush();
          worker.postMessage({ type: "reset", requestId: id, head: producer.writeHead });
        }
      }
      return promise;
    },
    snapshotCreate() {
      const { id, promise } = pending.addLifecycle<{ wasmBytes: Uint8Array; entityIds: number[] } | null>();
      if (!pending.isClosed) {
        worker.postMessage({ type: "snapshot-create", requestId: id });
      }
      return promise;
    },
    snapshotRestore(wasmBytes: Uint8Array) {
      const { id, promise } = pending.addLifecycle<{ ok: boolean; entityIds: number[] }>();
      if (!pending.isClosed) {
        queryBatcher.clear();
        const copy = new Uint8Array(wasmBytes.byteLength);
        copy.set(wasmBytes);
        if (useTransferable) {
          const drained = drainTransferableCommands();
          if (drained) {
            worker.postMessage(
              { type: "snapshot-restore", requestId: id, data: copy.buffer, ...drained },
              [copy.buffer, drained.commandBytes],
            );
          } else {
            worker.postMessage(
              { type: "snapshot-restore", requestId: id, data: copy.buffer },
              [copy.buffer],
            );
          }
        } else {
          commandBuffer.flush();
          worker.postMessage(
            { type: "snapshot-restore", requestId: id, data: copy.buffer, head: producer.writeHead },
            [copy.buffer],
          );
        }
      }
      return promise;
    },
    replayCommands(data: Uint8Array, ticks: number) {
      const { id, promise } = pending.addLifecycle<{ entityIds: number[] }>();
      if (!pending.isClosed) {
        queryBatcher.clear();
        const copy = new Uint8Array(data.byteLength);
        copy.set(data);
        worker.postMessage(
          { type: "replay-commands", requestId: id, data: copy.buffer, ticks },
          [copy.buffer],
        );
      }
      return promise;
    },
    debugGetComponents(entityId: number) {
      if (!wasmFeatures.devTools) return Promise.resolve(null);
      const { id, promise } = pending.addLifecycle<Uint8Array | null>();
      if (!pending.isClosed) {
        worker.postMessage({ type: "debug-get-components", requestId: id, entityId: entityId >>> 0 });
      }
      return promise;
    },
  };
}

/**
 * Create the engine bridge for Mode A (Full Isolation: ECS Worker + Render Worker).
 * The canvas is transferred to the Render Worker via OffscreenCanvas.
 */
export function createFullIsolationBridge(
  canvas: HTMLCanvasElement,
  options: BridgeOptions = {},
): EngineBridge {
  const build: WasmBuild = options.build ?? "core";
  let sab = createRingBuffer(options.commandBufferSize ?? RING_DEFAULT_CAPACITY) as SharedArrayBuffer;
  let producer = new RingBufferProducer(sab);
  let commandBuffer: BackpressuredProducer;
  if (options.existingCommandBuffer) {
    options.existingCommandBuffer.rebindInner(producer);
    commandBuffer = options.existingCommandBuffer;
  } else {
    commandBuffer = new BackpressuredProducer(producer, {
      mode: options.backpressure,
      onOverflow: options.onOverflow,
    });
  }

  let w1TicksSinceCheckA = 0;
  const ticksA = new TickSequencer();
  let faultedA = false;
  let restartEcsResolve: (() => void) | null = null;
  let restartEcsReject: ((err: Error) => void) | null = null;
  let pendingDeviceRecoveryResolve: ((ev: DeviceRecoveredEvent) => void) | null = null;
  let pendingDeviceRecoveryReject: ((err: Error) => void) | null = null;
  let pendingDeviceRecoveryTimer: ReturnType<typeof setTimeout> | undefined;
  const emitFaultA = (workerId: 1 | 2, kind: WorkerErrorKind, message: string): void => {
    if (destroyedA || faultedA) return;
    faultedA = true;
    supervisor.recordError(workerId, kind, message);
    options.onRuntimeFault?.({ workerId, kind, message });
  };
  const supervisor = new WorkerSupervisor(sab, {
    maxMissedBeats: options.supervisorMaxMissedBeats,
    onTimeout: (workerId) => {
      if (options.onWorkerTimeout) options.onWorkerTimeout(workerId);
      else console.warn(`[Hyperion] Worker ${workerId} heartbeat timeout`);
      if (settledA && !destroyedA) {
        emitFaultA(workerId, "timeout", `Worker ${workerId} heartbeat timeout`);
      }
    },
  });
  const supervisorInterval = setInterval(() => {
    const hasInFlightW1 = (ticksA.nextSeq - 1) > ticksA.processed.seq;
    const w1Expected = w1TicksSinceCheckA > 0 || hasInFlightW1;
    w1TicksSinceCheckA = 0;
    const pageHidden = typeof document !== "undefined" && document.visibilityState === "hidden";
    supervisor.check({ w1Expected, w2Expected: !pageHidden && !pausedA && renderModeA === "continuous" });
  }, options.supervisorCheckIntervalMs ?? 1000);
  (supervisorInterval as { unref?: () => void }).unref?.();

  let ecsWorker = new Worker(
    new URL("./engine-worker.ts", import.meta.url),
    { type: "module" }
  );
  const renderWorker = new Worker(
    new URL("./render-worker.ts", import.meta.url),
    { type: "module" }
  );

  const pendingA = new PendingRequests();
  let queryBatcherA = createQueryBatcher(ecsWorker, pendingA);
  const physicsFramesA: PhysicsFrame[] = [];

  // MessageChannel: ECS Worker -> Render Worker (direct state + buffer recycling).
  const channel = new MessageChannel();
  const maxInFlightTicksA = Math.max(1, Math.floor(options.maxInFlightTicks ?? 2));
  const cameraSyncRing = new CameraSyncRing();
  const initialSharedCap = Math.min(options.maxEntities ?? MAX_GPU_ENTITIES, 256);
  const initialSharedSab = new SharedArrayBuffer(computeSharedRenderStateByteLength(initialSharedCap));
  const sharedReader = new SharedRenderStateReader(initialSharedSab, initialSharedCap);
  let sharedDebugLines: Float32Array | null = null;
  const textureMirror = new RemoteTextureMirror();

  let readyResolve: () => void;
  let readyReject: (err: Error) => void;
  let settledA = false;
  let destroyedA = false;
  let pausedA = false;
  let renderModeA: RenderMode = options.renderMode ?? "continuous";
  let interpolationAlphaA = 1;
  let canvasTransferred = false;
  let attachSent = false;
  const readyPromise = new Promise<void>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  readyPromise.catch(() => {});

  let wasmFeaturesA: WasmFeatures = EMPTY_WASM_FEATURES;
  let ecsReady = false;
  let renderPrepared = false;
  let renderReady = false;
  let gpuProfilingSupportedA = false;
  let gpuProfilingActiveA = false;
  let latestTimingsA: PassTiming[] = [];
  let latestFrameTimingA: GpuFrameTiming | null = null;
  let nextParticleHandleA = 1;
  let nextRpcId = 1;
  const rpcTimeoutMs = options.rpcTimeoutMs ?? 30_000;
  const gpuErrorListeners = new Set<(message: string) => void>();

  interface PendingRpcEntry {
    readonly op: string;
    readonly resolve: (val: any) => void;
    readonly reject: (err: Error) => void;
    readonly timer: ReturnType<typeof setTimeout> | undefined;
    readonly isTextureLoad: boolean;
    url?: string;
    tierOrOpts?: number | LoadTextureOptions;
    tiledOpts?: { filter?: 'linear' | 'nearest'; mipmaps?: boolean };
    bitmapAttempted?: boolean;
  }
  const pendingRpcs = new Map<number, PendingRpcEntry>();
  const timedOutTextureRpcs = new Set<number>();

  async function loadFallbackBlob(
    reqUrl: string,
    workerBytes?: ArrayBuffer,
  ): Promise<{ blob: Blob; headerBytes: Uint8Array | null }> {
    if (workerBytes) {
      return {
        blob: new Blob([workerBytes]),
        headerBytes: new Uint8Array(workerBytes),
      };
    }
    const response = await fetch(reqUrl);
    if (!response.ok) throw new Error(`Failed to fetch ${reqUrl}: ${response.status}`);
    if (typeof (response as { blob?: unknown }).blob === "function") {
      const blob = await response.blob();
      const headerBytes = typeof blob.arrayBuffer === "function"
        ? new Uint8Array(await blob.arrayBuffer())
        : null;
      return { blob, headerBytes };
    }
    const ab = await response.arrayBuffer();
    return { blob: new Blob([ab]), headerBytes: new Uint8Array(ab) };
  }

  async function prepareMainThreadTextureBitmap(
    reqUrl: string,
    tierOrOpts: number | LoadTextureOptions | undefined,
    workerBytes?: ArrayBuffer,
  ): Promise<{ bitmap: ImageBitmap; origWidth?: number; origHeight?: number }> {
    const { blob, headerBytes } = await loadFallbackBlob(reqUrl, workerBytes);
    const dims = headerBytes ? parseImageDimensions(headerBytes) : null;
    const tierOverride = typeof tierOrOpts === "number" ? tierOrOpts : (tierOrOpts?.tier ?? -1);
    const preserveAspect = typeof tierOrOpts === "object" && tierOrOpts !== null
      ? (tierOrOpts.preserveAspect ?? false)
      : false;

    if (dims) {
      const spec = computeBitmapTargetSpec(dims.width, dims.height, tierOrOpts);
      const bitmap = spec.needsResize
        ? await createImageBitmap(blob, {
            resizeWidth: spec.width,
            resizeHeight: spec.height,
            resizeQuality: "high",
          })
        : await createImageBitmap(blob);
      return { bitmap, origWidth: dims.width, origHeight: dims.height };
    }

    if (tierOverride !== -1 && !preserveAspect) {
      const spec = computeBitmapTargetSpec(1, 1, tierOrOpts);
      const bitmap = await createImageBitmap(blob, {
        resizeWidth: spec.width,
        resizeHeight: spec.height,
        resizeQuality: "high",
      });
      return { bitmap };
    }

    const decoded = await createImageBitmap(blob);
    if (
      typeof decoded?.width === "number"
      && decoded.width > 0
      && typeof decoded?.height === "number"
      && decoded.height > 0
    ) {
      const origWidth = decoded.width;
      const origHeight = decoded.height;
      const spec = computeBitmapTargetSpec(origWidth, origHeight, tierOrOpts);
      if (!spec.needsResize) {
        return { bitmap: decoded, origWidth, origHeight };
      }
      try { decoded.close(); } catch {}
      const resized = await createImageBitmap(blob, {
        resizeWidth: spec.width,
        resizeHeight: spec.height,
        resizeQuality: "high",
      });
      return { bitmap: resized, origWidth, origHeight };
    }
    return { bitmap: decoded };
  }

  async function prepareMainThreadTiledBitmaps(
    reqUrl: string,
    workerBytes?: ArrayBuffer,
  ): Promise<TiledTextureBitmapData> {
    const { blob, headerBytes } = await loadFallbackBlob(reqUrl, workerBytes);
    let imgW: number;
    let imgH: number;
    const dims = headerBytes ? parseImageDimensions(headerBytes) : null;
    if (dims) {
      imgW = dims.width;
      imgH = dims.height;
    } else {
      const orig = await createImageBitmap(blob);
      imgW = orig.width;
      imgH = orig.height;
      try { orig.close(); } catch {}
    }

    const layout = tileGridLayout(imgW, imgH, TIER_SIZES[NUM_TIERS - 1]);
    const tiles: TiledTextureBitmapTile[] = [];
    try {
      for (const cell of layout.tiles) {
        const bitmap = await createImageBitmap(blob, cell.sx, cell.sy, cell.sw, cell.sh);
        tiles.push({
          col: cell.col,
          row: cell.row,
          sw: cell.sw,
          sh: cell.sh,
          uvRect: cell.uvRect,
          bitmap,
        });
      }
    } catch (err) {
      for (const t of tiles) {
        try { t.bitmap.close(); } catch {}
      }
      throw err;
    }

    return {
      width: imgW,
      height: imgH,
      cols: layout.cols,
      rows: layout.rows,
      tileSize: layout.tileSize,
      tiles,
    };
  }

  function settleAllRpcs(err: Error): void {
    for (const entry of pendingRpcs.values()) {
      if (entry.timer !== undefined) clearTimeout(entry.timer);
      if (entry.isTextureLoad) textureMirror.endPendingLoad();
      entry.reject(err);
    }
    pendingRpcs.clear();
    timedOutTextureRpcs.clear();
  }

  function resolveRpc(id: number, value: unknown): void {
    const entry = pendingRpcs.get(id);
    if (!entry) return;
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    pendingRpcs.delete(id);
    if (entry.isTextureLoad) textureMirror.endPendingLoad();
    entry.resolve(value);
  }

  function rejectRpc(id: number, message: string): void {
    const entry = pendingRpcs.get(id);
    if (!entry) return;
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    pendingRpcs.delete(id);
    if (entry.isTextureLoad) textureMirror.endPendingLoad();
    entry.reject(new Error(message));
  }

  function checkBothReady() {
    if (ecsReady && renderReady && !settledA) {
      settledA = true;
      readyResolve();
    }
  }
  function failWorkerA(err: Error) {
    pendingA.fail(err.message);
    queryBatcherA.clear();
    settleAllRpcs(err);
    if (!settledA) {
      settledA = true;
      readyReject(err);
    }
  }
  function tryAttachCanvas() {
    if (!ecsReady || !renderPrepared || attachSent || settledA || destroyedA) return;
    attachSent = true;
    let offscreen: OffscreenCanvas;
    try {
      offscreen = canvas.transferControlToOffscreen();
    } catch (err) {
      failWorkerA(new WorkerStartError(
        `Canvas transfer to OffscreenCanvas failed: ${String(err)}`,
        { cause: err, canvasTransferred: false },
      ));
      return;
    }
    canvasTransferred = true;
    const dpr = typeof window !== 'undefined' ? (window.devicePixelRatio || 1) : 1;
    try {
      renderWorker.postMessage(
        {
          type: "attach-canvas",
          canvas: offscreen,
          width: Math.max(1, Math.floor(canvas.clientWidth * dpr)),
          height: Math.max(1, Math.floor(canvas.clientHeight * dpr)),
          ecsPort: channel.port2,
          commandBuffer: sab,
          cameraSyncSab: cameraSyncRing.buffer,
          ...(options.scatterThreshold !== undefined ? { scatterThreshold: options.scatterThreshold } : {}),
          ...(options.maxEntities !== undefined ? { maxEntities: options.maxEntities } : {}),
          ...(options.alphaMode !== undefined ? { alphaMode: options.alphaMode } : {}),
          ...(options.clearColor !== undefined ? { clearColor: options.clearColor } : {}),
          ...(options.msaa !== undefined ? { msaa: options.msaa } : {}),
        },
        [offscreen, channel.port2],
      );
      if (renderModeA !== "continuous") {
        renderWorker.postMessage({ type: "set-render-mode", mode: renderModeA });
      }
    } catch (err) {
      failWorkerA(new WorkerStartError(
        `Render Worker attach-canvas failed: ${String(err)}`,
        { cause: err, canvasTransferred: true },
      ));
    }
  }

  let wasmHeapBytesA = 0;
  let entityMapCapacityA = 0;
  let gpuBufferBytesA = 0;
  let drawCallsA = 0;
  let rejectedCommandsA = 0;
  let droppedCommandBytesA = 0;
  let lastSimMsA = 0;

  const bindEcsHandlers = (w: Worker): void => {
    w.onerror = (event) => {
      if (destroyedA || w !== ecsWorker) return;
      const message = (event as { message?: string } | undefined)?.message ?? "ECS Worker failed to load";
      if (restartEcsReject) {
        const rej = restartEcsReject;
        restartEcsResolve = null;
        restartEcsReject = null;
        rej(new Error(message));
      }
      failWorkerA(new WorkerStartError(`ECS Worker failed: ${message}`, { canvasTransferred }));
      if (settledA) emitFaultA(1, classifyWorkerError(message, "crash"), message);
    };
    w.onmessageerror = () => {
      if (destroyedA || w !== ecsWorker) return;
      const message = "ECS Worker message deserialization failed";
      failWorkerA(new WorkerStartError(message, { canvasTransferred }));
      if (settledA) emitFaultA(1, "message-error", message);
    };
    w.onmessage = (event) => {
      if (destroyedA || w !== ecsWorker) return;
      const msg = event.data;
      if (msg.type === "tick-done") {
        ticksA.ack(msg.seq, msg.tickCount);
        if (typeof msg.interpolationAlpha === "number") interpolationAlphaA = msg.interpolationAlpha;
        if (typeof msg.wasmHeapBytes === "number") wasmHeapBytesA = msg.wasmHeapBytes;
        if (typeof msg.entityMapCapacity === "number") entityMapCapacityA = msg.entityMapCapacity;
        if (typeof msg.rejectedCommands === "number") rejectedCommandsA = msg.rejectedCommands;
        if (typeof msg.droppedCommandBytes === "number") droppedCommandBytesA = msg.droppedCommandBytes;
        if (typeof msg.lastSimMs === "number") lastSimMsA = msg.lastSimMs;
        if (msg.sharedStateSab instanceof SharedArrayBuffer && typeof msg.sharedStateCapacity === "number") {
          sharedReader.attach(msg.sharedStateSab, msg.sharedStateCapacity);
        }
        if (msg.physicsDebugLines instanceof ArrayBuffer && typeof msg.physicsDebugLinesLen === "number" && msg.physicsDebugLinesLen > 0) {
          sharedDebugLines = new Float32Array(msg.physicsDebugLines, 0, msg.physicsDebugLinesLen);
        } else {
          sharedDebugLines = null;
        }
        if (wasmFeaturesA.physics2d) {
          physicsFramesA.push((msg.physics as PhysicsFrame | undefined) ?? EMPTY_PHYSICS_FRAME);
        }
      }
      if (msg.type === "ready") {
        wasmFeaturesA = (msg.features as WasmFeatures | undefined) ?? EMPTY_WASM_FEATURES;
        if (typeof msg.entityMapCapacity === "number") entityMapCapacityA = msg.entityMapCapacity;
        if (build === "physics" && (!wasmFeaturesA.physics2d || wasmFeaturesA.physicsBackend === "lite")) {
          const err = new WasmBuildError({
            build: "physics",
            reason: "missing-feature",
            specifier: BUILD_META.physics.specifier,
            npmScript: BUILD_META.physics.npmScript,
          });
          if (restartEcsReject) {
            const rej = restartEcsReject;
            restartEcsResolve = null;
            restartEcsReject = null;
            rej(err);
          }
          failWorkerA(err);
          return;
        }
        if (build === "physics-lite" && (!wasmFeaturesA.physics2d || wasmFeaturesA.physicsBackend !== "lite")) {
          const err = new WasmBuildError({
            build: "physics-lite",
            reason: "missing-feature",
            specifier: BUILD_META["physics-lite"].specifier,
            npmScript: BUILD_META["physics-lite"].npmScript,
          });
          if (restartEcsReject) {
            const rej = restartEcsReject;
            restartEcsResolve = null;
            restartEcsReject = null;
            rej(err);
          }
          failWorkerA(err);
          return;
        }
        ecsReady = true;
        if (restartEcsResolve) {
          const res = restartEcsResolve;
          restartEcsResolve = null;
          restartEcsReject = null;
          supervisor.noteRestart(1);
          supervisor.reset();
          faultedA = false;
          res();
          return;
        }
        tryAttachCanvas();
      } else if (msg.type === "compact-done") {
        if (typeof msg.entityMapCapacity === "number") entityMapCapacityA = msg.entityMapCapacity;
        if (typeof msg.wasmHeapBytes === "number") wasmHeapBytesA = msg.wasmHeapBytes;
        if (msg.sharedStateSab instanceof SharedArrayBuffer && typeof msg.sharedStateCapacity === "number") {
          sharedReader.attach(msg.sharedStateSab, msg.sharedStateCapacity);
        }
      } else if (msg.type === "reset-done") {
        if (typeof msg.entityMapCapacity === "number") entityMapCapacityA = msg.entityMapCapacity;
        if (typeof msg.wasmHeapBytes === "number") wasmHeapBytesA = msg.wasmHeapBytes;
        if (msg.sharedStateSab instanceof SharedArrayBuffer && typeof msg.sharedStateCapacity === "number") {
          sharedReader.attach(msg.sharedStateSab, msg.sharedStateCapacity);
        }
        sharedDebugLines = null;
        physicsFramesA.length = 0;
        pendingA.settleLifecycle<void>(msg.requestId as number, undefined);
      } else if (msg.type === "snapshot-create-result") {
        const result = msg.ok && msg.data instanceof ArrayBuffer
          ? { wasmBytes: new Uint8Array(msg.data), entityIds: (msg.entityIds as number[] | undefined) ?? [] }
          : null;
        pendingA.settleLifecycle(msg.requestId as number, result);
      } else if (msg.type === "snapshot-restore-result") {
        if (typeof msg.entityMapCapacity === "number") entityMapCapacityA = msg.entityMapCapacity;
        if (typeof msg.wasmHeapBytes === "number") wasmHeapBytesA = msg.wasmHeapBytes;
        if (msg.sharedStateSab instanceof SharedArrayBuffer && typeof msg.sharedStateCapacity === "number") {
          sharedReader.attach(msg.sharedStateSab, msg.sharedStateCapacity);
        }
        pendingA.settleLifecycle(msg.requestId as number, {
          ok: Boolean(msg.ok),
          entityIds: (msg.entityIds as number[] | undefined) ?? [],
        });
      } else if (msg.type === "replay-commands-done") {
        if (typeof msg.entityMapCapacity === "number") entityMapCapacityA = msg.entityMapCapacity;
        if (typeof msg.wasmHeapBytes === "number") wasmHeapBytesA = msg.wasmHeapBytes;
        if (msg.sharedStateSab instanceof SharedArrayBuffer && typeof msg.sharedStateCapacity === "number") {
          sharedReader.attach(msg.sharedStateSab, msg.sharedStateCapacity);
        }
        pendingA.settleLifecycle(msg.requestId as number, {
          entityIds: (msg.entityIds as number[] | undefined) ?? [],
        });
      } else if (msg.type === "error") {
        const errText = String(msg.error);
        console.error("ECS Worker error:", errText);
        if (restartEcsReject) {
          const rej = restartEcsReject;
          restartEcsResolve = null;
          restartEcsReject = null;
          rej(new Error(errText));
        }
        if (msg.stage === "wasm-load") {
          failWorkerA(wasmBuildErrorFromMsg(msg, build));
        } else {
          failWorkerA(new WorkerStartError(`ECS Worker failed: ${errText}`, { canvasTransferred }));
        }
        if (settledA) emitFaultA(1, classifyWorkerError(errText, "crash"), errText);
      } else if (msg.type === "physics-query-result") {
        settleQueryBatchResults(
          pendingA,
          msg.results as readonly BatchedPhysicsQueryResult[] | undefined,
          queryBatcherA.takeBatch(),
        );
      } else if (msg.type === "debug-get-components-result") {
        pendingA.settleLifecycle(
          msg.requestId as number,
          msg.ok && msg.data instanceof ArrayBuffer ? new Uint8Array(msg.data) : null,
        );
      } else if (msg.type === "state-hash-result") {
        pendingA.settleStateHash(
          msg.requestId as number,
          msg.hash === null || msg.hash === undefined ? null : BigInt(msg.hash),
        );
      }
    };
  };

  bindEcsHandlers(ecsWorker);
  renderWorker.onerror = (event) => {
    if (destroyedA) return;
    const message = (event as { message?: string } | undefined)?.message ?? "Render Worker failed to load";
    failWorkerA(new WorkerStartError(`Render Worker failed: ${message}`, { canvasTransferred }));
    if (settledA) emitFaultA(2, classifyWorkerError(message, "crash"), message);
  };
  renderWorker.onmessageerror = () => {
    if (destroyedA) return;
    const message = "Render Worker message deserialization failed";
    failWorkerA(new WorkerStartError(message, { canvasTransferred }));
    if (settledA) emitFaultA(2, "message-error", message);
  };

  const makeTiledFacade = (
    data: Extract<RenderWorkerOutMessage, { type: 'tiled-texture-result'; ok: true }>,
  ): TiledTexture => {
    const tiled: TiledTexture = {
      width: data.width,
      height: data.height,
      cols: data.cols,
      rows: data.rows,
      tileSize: data.tileSize,
      tiles: data.tiles,
      unload() {
        bridge.unloadTiledTexture?.(tiled);
      },
    };
    return tiled;
  };

  renderWorker.onmessage = (event: MessageEvent<RenderWorkerOutMessage>) => {
    if (destroyedA) return;
    const msg = event.data;
    switch (msg.type) {
      case "prepared":
        renderPrepared = true;
        tryAttachCanvas();
        break;
      case "ready":
        renderReady = true;
        if (typeof msg.gpuBufferBytes === "number") gpuBufferBytesA = msg.gpuBufferBytes;
        if (typeof msg.gpuProfilingSupported === "boolean") gpuProfilingSupportedA = msg.gpuProfilingSupported;
        if (msg.textureTiers && msg.tierUtilization) {
          textureMirror.applyWorkerSnapshot({
            compressedFormat: msg.compressedFormat ?? null,
            textureTiers: msg.textureTiers,
            tierUtilization: msg.tierUtilization,
            ...(msg.gpuTextureBytes !== undefined ? { gpuTextureBytes: msg.gpuTextureBytes } : {}),
            ...(msg.stateSeq !== undefined ? { stateSeq: msg.stateSeq } : {}),
            ...(msg.ackSeq !== undefined ? { ackSeq: msg.ackSeq } : {}),
          });
        }
        supervisor.enableRenderWorkerMonitoring();
        checkBothReady();
        break;
      case "gpu-stats":
        if (typeof msg.gpuBufferBytes === "number") gpuBufferBytesA = msg.gpuBufferBytes;
        if (typeof msg.drawCalls === "number") drawCallsA = msg.drawCalls;
        break;
      case "texture-state":
        textureMirror.applyWorkerSnapshot({
          compressedFormat: msg.compressedFormat,
          textureTiers: msg.textureTiers,
          tierUtilization: msg.tierUtilization,
          ...(msg.gpuTextureBytes !== undefined ? { gpuTextureBytes: msg.gpuTextureBytes } : {}),
          ...(msg.stateSeq !== undefined ? { stateSeq: msg.stateSeq } : {}),
          ...(msg.ackSeq !== undefined ? { ackSeq: msg.ackSeq } : {}),
        });
        break;
      case "texture-result": {
        const entry = pendingRpcs.get(msg.requestId);
        if (!entry) {
          if (timedOutTextureRpcs.delete(msg.requestId) && msg.ok) {
            renderWorker.postMessage({ type: "unload-texture", handle: msg.handle });
          }
          break;
        }
        if (msg.ok) {
          textureMirror.recordLoad(msg.handle, msg.info, {
            compressedFormat: msg.compressedFormat,
            textureTiers: msg.textureTiers,
            tierUtilization: msg.tierUtilization,
            ...(msg.gpuTextureBytes !== undefined ? { gpuTextureBytes: msg.gpuTextureBytes } : {}),
            ...(msg.stateSeq !== undefined ? { stateSeq: msg.stateSeq } : {}),
            ...(msg.ackSeq !== undefined ? { ackSeq: msg.ackSeq } : {}),
          });
          resolveRpc(msg.requestId, msg.handle);
        } else if (
          msg.retryWithMainThreadBitmap
          && !entry.bitmapAttempted
          && entry.url
          && typeof createImageBitmap === "function"
        ) {
          entry.bitmapAttempted = true;
          const reqUrl = entry.url;
          const tierOrOpts = entry.tierOrOpts;
          prepareMainThreadTextureBitmap(reqUrl, tierOrOpts, msg.bytes)
            .then(({ bitmap, origWidth, origHeight }) => {
              if (destroyedA || !pendingRpcs.has(msg.requestId)) {
                timedOutTextureRpcs.delete(msg.requestId);
                try { bitmap.close(); } catch {}
                return;
              }
              renderWorker.postMessage(
                {
                  type: "load-texture",
                  requestId: msg.requestId,
                  url: reqUrl,
                  ...(tierOrOpts !== undefined ? { tierOrOpts } : {}),
                  bitmap,
                  ...(origWidth !== undefined && origHeight !== undefined ? { origWidth, origHeight } : {}),
                },
                [bitmap],
              );
            })
            .catch((err) => {
              rejectRpc(msg.requestId, err instanceof Error ? err.message : String(err));
            });
        } else {
          rejectRpc(msg.requestId, msg.error);
        }
        break;
      }
      case "tiled-texture-result": {
        const entry = pendingRpcs.get(msg.requestId);
        if (!entry) {
          if (timedOutTextureRpcs.delete(msg.requestId) && msg.ok) {
            const handles = msg.tiles.map((t) => t.handle);
            if (handles.length > 0) {
              renderWorker.postMessage({ type: "unload-tiled-texture", handles });
            }
          }
          break;
        }
        if (msg.ok) {
          const snapshot = {
            compressedFormat: msg.compressedFormat,
            textureTiers: msg.textureTiers,
            tierUtilization: msg.tierUtilization,
            ...(msg.gpuTextureBytes !== undefined ? { gpuTextureBytes: msg.gpuTextureBytes } : {}),
            ...(msg.stateSeq !== undefined ? { stateSeq: msg.stateSeq } : {}),
            ...(msg.ackSeq !== undefined ? { ackSeq: msg.ackSeq } : {}),
          };
          if (msg.tiles.length === 0) {
            textureMirror.applyWorkerSnapshot(snapshot);
          } else {
            const lastIdx = msg.tiles.length - 1;
            for (let i = 0; i < msg.tiles.length; i++) {
              textureMirror.recordLoad(
                msg.tiles[i].handle,
                msg.tileInfos[i] ?? null,
                i === lastIdx ? snapshot : undefined,
              );
            }
          }
          resolveRpc(msg.requestId, makeTiledFacade(msg));
        } else if (
          msg.retryWithMainThreadBitmap
          && !entry.bitmapAttempted
          && entry.url
          && typeof createImageBitmap === "function"
        ) {
          entry.bitmapAttempted = true;
          const reqUrl = entry.url;
          const tiledOpts = entry.tiledOpts;
          prepareMainThreadTiledBitmaps(reqUrl, msg.bytes)
            .then((tiledBitmaps) => {
              if (destroyedA || !pendingRpcs.has(msg.requestId)) {
                timedOutTextureRpcs.delete(msg.requestId);
                for (const t of tiledBitmaps.tiles) {
                  try { t.bitmap.close(); } catch {}
                }
                return;
              }
              renderWorker.postMessage(
                {
                  type: "load-tiled-texture",
                  requestId: msg.requestId,
                  url: reqUrl,
                  ...(tiledOpts !== undefined ? { opts: tiledOpts } : {}),
                  tiledBitmaps,
                },
                tiledBitmaps.tiles.map((t) => t.bitmap),
              );
            })
            .catch((err) => {
              rejectRpc(msg.requestId, err instanceof Error ? err.message : String(err));
            });
        } else {
          rejectRpc(msg.requestId, msg.error);
        }
        break;
      }
      case "render-target-result":
        if (msg.ok) resolveRpc(msg.requestId, msg);
        else rejectRpc(msg.requestId, msg.error);
        break;
      case "gpu-timings":
        if (gpuProfilingActiveA) {
          latestTimingsA = msg.timings;
          latestFrameTimingA = msg.frameTiming;
        }
        break;
      case "gpu-pick-result":
        if (msg.ok) resolveRpc(msg.requestId, msg.ids);
        else rejectRpc(msg.requestId, msg.error);
        break;
      case "debug-probe-pixels-result":
      case "debug-probe-transforms-result":
      case "debug-probe-sort-result":
        if (msg.ok) resolveRpc(msg.requestId, msg.result);
        else rejectRpc(msg.requestId, msg.error);
        break;
      case "gpu-uncaptured-error":
        for (const cb of gpuErrorListeners) {
          try { cb(msg.message); } catch {}
        }
        break;
      case "device-lost": {
        const reason = String(msg.reason ?? "unknown");
        settleAllRpcs(new Error(`GPU device lost: ${reason}`));
        if (options.onInternalDeviceLost) options.onInternalDeviceLost(reason);
        else options.onDeviceLost?.(reason);
        break;
      }
      case "device-recovered": {
        if (pendingDeviceRecoveryTimer !== undefined) {
          clearTimeout(pendingDeviceRecoveryTimer);
          pendingDeviceRecoveryTimer = undefined;
        }
        const res = pendingDeviceRecoveryResolve;
        pendingDeviceRecoveryResolve = null;
        pendingDeviceRecoveryReject = null;
        if (res) {
          res({
            ok: Boolean(msg.ok),
            attempt: typeof msg.attempt === "number" ? msg.attempt : 1,
            mode: "A",
            texturesRestored: typeof msg.texturesRestored === "number" ? msg.texturesRestored : 0,
            textureRemap: Array.isArray(msg.textureRemap) ? msg.textureRemap : [],
            ...(typeof msg.error === "string" ? { error: msg.error } : {}),
          });
        }
        break;
      }
      case "error":
        console.error("Render Worker error:", msg.error);
        failWorkerA(new WorkerStartError(`Render Worker failed: ${msg.error}`, { canvasTransferred }));
        break;
    }
  };

  function startRpc<T>(
    op: string,
    send: (requestId: number) => void,
    meta?: {
      url?: string;
      tierOrOpts?: number | LoadTextureOptions;
      tiledOpts?: { filter?: 'linear' | 'nearest'; mipmaps?: boolean };
    },
  ): Promise<T> {
    if (destroyedA) {
      return Promise.reject(new DOMException("Engine destroyed", "AbortError"));
    }
    const id = nextRpcId++;
    const isTextureLoad = op === "loadTexture" || op === "loadTiledTexture";
    if (isTextureLoad) textureMirror.beginPendingLoad();
    return new Promise<T>((resolve, reject) => {
      const timer = rpcTimeoutMs > 0
        ? setTimeout(() => {
            if (pendingRpcs.delete(id)) {
              if (isTextureLoad) {
                timedOutTextureRpcs.add(id);
                textureMirror.endPendingLoad();
              }
              reject(new Error(`RenderWorker RPC timeout (${rpcTimeoutMs}ms) during ${op}`));
            }
          }, rpcTimeoutMs)
        : undefined;
      if (timer && typeof (timer as { unref?: () => void }).unref === "function") {
        (timer as { unref: () => void }).unref();
      }
      pendingRpcs.set(id, {
        op,
        resolve,
        reject,
        timer,
        isTextureLoad,
        url: meta?.url,
        tierOrOpts: meta?.tierOrOpts,
        tiledOpts: meta?.tiledOpts,
        bitmapAttempted: false,
      });
      send(id);
    });
  }

  // Phase 1: acquire WebGPU adapter/device and load WASM before touching the DOM canvas.
  renderWorker.postMessage({
    type: "prepare",
    ...(options.powerPreference ? { powerPreference: options.powerPreference } : {}),
  });

  ecsWorker.postMessage(
    {
      type: "init",
      commandBuffer: sab,
      build,
      physicsConfig: options.physicsConfig,
      renderPort: channel.port1,
      sharedStateSab: initialSharedSab,
      sharedStateCapacity: initialSharedCap,
      ...(options.maxEntities !== undefined ? { maxEntities: options.maxEntities } : {}),
      ...(options.scatterThreshold !== undefined ? { scatterThreshold: options.scatterThreshold } : {}),
      ...(options.loopConfig !== undefined ? { loopConfig: options.loopConfig } : {}),
    },
    [channel.port1],
  );

  const bridge: EngineBridge = {
    mode: ExecutionMode.FullIsolation,
    transport: "sab",
    hasRemoteRenderer: true,
    commandBuffer,
    get wasmFeatures() {
      return wasmFeaturesA;
    },
    get interpolationAlpha() {
      return interpolationAlphaA;
    },
    tick(dt: number) {
      if ((ticksA.nextSeq - 1) - ticksA.processed.seq >= maxInFlightTicksA) return;
      w1TicksSinceCheckA++;
      queryBatcherA.flush();
      commandBuffer.flush();
      const head = producer.writeHead;
      ecsWorker.postMessage({ type: "tick", dt, seq: ticksA.send(), head });
    },
    setLoopConfig(config: LoopConfigUpdate) {
      if (destroyedA) return;
      ecsWorker.postMessage({ type: "loop-config", config });
    },
    stepTicks(n: number) {
      if (destroyedA) return;
      w1TicksSinceCheckA++;
      queryBatcherA.flush();
      commandBuffer.flush();
      const head = producer.writeHead;
      ecsWorker.postMessage({ type: "step-ticks", ticks: n, seq: ticksA.send(), head });
    },
    setRenderMode(mode: RenderMode) {
      renderModeA = mode;
      if (!destroyedA) {
        renderWorker.postMessage({ type: "set-render-mode", mode });
      }
    },
    requestRender() {
      if (!destroyedA) {
        renderWorker.postMessage({ type: "request-render" });
      }
    },
    get nextTickSeq() {
      return ticksA.nextSeq;
    },
    get processed() {
      return ticksA.processed;
    },
    takePhysicsFrames() {
      return physicsFramesA.splice(0);
    },
    physicsQuery(query: PhysicsQueryRequest) {
      return queryBatcherA.enqueue(query);
    },
    getStateHash() {
      const { id, promise } = pendingA.addStateHash();
      if (!pendingA.isClosed) {
        ecsWorker.postMessage({ type: "state-hash", requestId: id });
      }
      return promise;
    },
    reset() {
      const { id, promise } = pendingA.addLifecycle<void>();
      if (!pendingA.isClosed) {
        queryBatcherA.clear();
        commandBuffer.flush();
        ecsWorker.postMessage({ type: "reset", requestId: id, head: producer.writeHead });
      }
      return promise;
    },
    snapshotCreate() {
      const { id, promise } = pendingA.addLifecycle<{ wasmBytes: Uint8Array; entityIds: number[] } | null>();
      if (!pendingA.isClosed) {
        ecsWorker.postMessage({ type: "snapshot-create", requestId: id });
      }
      return promise;
    },
    snapshotRestore(wasmBytes: Uint8Array) {
      const { id, promise } = pendingA.addLifecycle<{ ok: boolean; entityIds: number[] }>();
      if (!pendingA.isClosed) {
        queryBatcherA.clear();
        commandBuffer.flush();
        const copy = new Uint8Array(wasmBytes.byteLength);
        copy.set(wasmBytes);
        ecsWorker.postMessage(
          { type: "snapshot-restore", requestId: id, data: copy.buffer, head: producer.writeHead },
          [copy.buffer],
        );
      }
      return promise;
    },
    replayCommands(data: Uint8Array, ticks: number) {
      const { id, promise } = pendingA.addLifecycle<{ entityIds: number[] }>();
      if (!pendingA.isClosed) {
        queryBatcherA.clear();
        const copy = new Uint8Array(data.byteLength);
        copy.set(data);
        ecsWorker.postMessage(
          { type: "replay-commands", requestId: id, data: copy.buffer, ticks },
          [copy.buffer],
        );
      }
      return promise;
    },
    debugGetComponents(entityId: number) {
      if (!wasmFeaturesA.devTools) return Promise.resolve(null);
      const { id, promise } = pendingA.addLifecycle<Uint8Array | null>();
      if (!pendingA.isClosed) {
        ecsWorker.postMessage({ type: "debug-get-components", requestId: id, entityId: entityId >>> 0 });
      }
      return promise;
    },
    async ready() {
      await readyPromise;
    },
    destroy() {
      if (destroyedA) return;
      destroyedA = true;
      sharedReader.reset();
      sharedDebugLines = null;
      gpuErrorListeners.clear();
      settleAllRpcs(new DOMException("Engine destroyed", "AbortError"));
      if (pendingDeviceRecoveryTimer !== undefined) {
        clearTimeout(pendingDeviceRecoveryTimer);
        pendingDeviceRecoveryTimer = undefined;
      }
      if (pendingDeviceRecoveryReject) {
        const rej = pendingDeviceRecoveryReject;
        pendingDeviceRecoveryResolve = null;
        pendingDeviceRecoveryReject = null;
        rej(new DOMException("Engine destroyed", "AbortError"));
      }
      queryBatcherA.clear();
      physicsFramesA.length = 0;
      pendingA.destroy();
      clearInterval(supervisorInterval);
      try { channel.port1.close?.(); } catch {}
      try { channel.port2.close?.(); } catch {}
      ecsWorker.terminate();
      let shutdownSent = false;
      try {
        renderWorker.postMessage({ type: "shutdown" });
        shutdownSent = true;
      } catch {}
      if (shutdownSent) {
        const terminateTimer = setTimeout(() => {
          try { renderWorker.terminate(); } catch {}
        }, 50);
        if (typeof (terminateTimer as { unref?: () => void }).unref === "function") {
          (terminateTimer as { unref: () => void }).unref();
        }
      } else {
        renderWorker.terminate();
      }
      if (!settledA) {
        settledA = true;
        readyReject(new DOMException("Engine destroyed", "AbortError"));
      }
    },
    setPaused(paused: boolean) {
      if (destroyedA) return;
      pausedA = paused;
      renderWorker.postMessage({ type: "set-paused", paused });
    },
    get latestRenderState() {
      if (destroyedA) return null;
      return sharedReader.read(sharedDebugLines);
    },
    get wasmHeapBytes() {
      return wasmHeapBytesA;
    },
    get entityMapCapacity() {
      return entityMapCapacityA;
    },
    get gpuBufferBytes() {
      return gpuBufferBytesA;
    },
    get drawCalls() {
      return drawCallsA;
    },
    get rejectedCommands() {
      return rejectedCommandsA;
    },
    get droppedCommandBytes() {
      return droppedCommandBytesA;
    },
    get lastSimMs() {
      return lastSimMsA;
    },
    forceFault(workerId: 1 | 2, kind: WorkerErrorKind, message = `Forced worker ${workerId} ${kind}`) {
      if (destroyedA) return;
      if (workerId === 1) {
        try { ecsWorker.terminate(); } catch {}
      } else {
        try { renderWorker.terminate(); } catch {}
      }
      emitFaultA(workerId, kind, message);
    },
    restartEcsWorker(): Promise<void> {
      if (destroyedA) return Promise.reject(new DOMException("Engine destroyed", "AbortError"));
      queryBatcherA.clear();
      pendingA.fail("ECS Worker restarted");
      try { ecsWorker.terminate(); } catch {}
      // Reuse the existing SAB so supervisor and renderWorker keep reading valid W1/W2 heartbeats.
      const header = new Int32Array(sab, 0, 8);
      Atomics.store(header, 0, 0);
      Atomics.store(header, 1, 0);
      producer = new RingBufferProducer(sab);
      commandBuffer.rebindInner(producer);
      const nextChannel = new MessageChannel();
      const nextEcs = new Worker(new URL("./engine-worker.ts", import.meta.url), { type: "module" });
      ecsWorker = nextEcs;
      queryBatcherA = createQueryBatcher(nextEcs, pendingA);
      physicsFramesA.length = 0;
      sharedDebugLines = null;
      ecsReady = false;
      bindEcsHandlers(nextEcs);
      renderWorker.postMessage({ type: "rebind-ecs-port", ecsPort: nextChannel.port2 }, [nextChannel.port2]);
      return new Promise<void>((resolve, reject) => {
        restartEcsResolve = resolve;
        restartEcsReject = reject;
        nextEcs.postMessage(
          {
            type: "init",
            commandBuffer: sab,
            build,
            physicsConfig: options.physicsConfig,
            renderPort: nextChannel.port1,
            sharedStateSab: initialSharedSab,
            sharedStateCapacity: initialSharedCap,
            ...(options.maxEntities !== undefined ? { maxEntities: options.maxEntities } : {}),
            ...(options.scatterThreshold !== undefined ? { scatterThreshold: options.scatterThreshold } : {}),
            ...(options.loopConfig !== undefined ? { loopConfig: options.loopConfig } : {}),
          },
          [nextChannel.port1],
        );
      });
    },
    recoverDevice(attempt = 1): Promise<DeviceRecoveredEvent> {
      if (destroyedA) return Promise.reject(new DOMException("Engine destroyed", "AbortError"));
      if (pendingDeviceRecoveryReject) {
        pendingDeviceRecoveryReject(new Error("Superseded by newer device recovery attempt"));
        pendingDeviceRecoveryResolve = null;
        pendingDeviceRecoveryReject = null;
      }
      if (pendingDeviceRecoveryTimer !== undefined) {
        clearTimeout(pendingDeviceRecoveryTimer);
        pendingDeviceRecoveryTimer = undefined;
      }
      return new Promise<DeviceRecoveredEvent>((resolve, reject) => {
        pendingDeviceRecoveryResolve = resolve;
        pendingDeviceRecoveryReject = reject;
        pendingDeviceRecoveryTimer = setTimeout(() => {
          if (pendingDeviceRecoveryResolve === resolve) {
            pendingDeviceRecoveryResolve = null;
            pendingDeviceRecoveryReject = null;
            pendingDeviceRecoveryTimer = undefined;
            resolve({
              ok: false,
              attempt,
              mode: "A",
              texturesRestored: 0,
              textureRemap: [],
              error: `RenderWorker device recovery timed out (${rpcTimeoutMs}ms)`,
            });
          }
        }, rpcTimeoutMs);
        if (typeof (pendingDeviceRecoveryTimer as { unref?: () => void }).unref === "function") {
          (pendingDeviceRecoveryTimer as { unref: () => void }).unref();
        }
        renderWorker.postMessage({ type: "recover-device", attempt });
      });
    },
    compactWasm(opts: { entityMap: boolean; renderState: boolean; aggressive?: boolean }) {
      if (destroyedA) return;
      if (opts.entityMap || opts.renderState) {
        ecsWorker.postMessage({
          type: "compact",
          entityMap: opts.entityMap,
          renderState: opts.renderState,
          ...(opts.aggressive !== undefined ? { aggressive: opts.aggressive } : {}),
        });
      }
    },
    resize(width: number, height: number) {
      renderWorker.postMessage({ type: "resize", width, height });
    },
    setCameraViewProjection(vp: Float32Array) {
      cameraSyncRing.write(ticksA.nextSeq, vp);
    },
    setLightingQuality(quality: LightingQuality) {
      renderWorker.postMessage({ type: "lighting-quality", quality });
    },
    setPostProcessing(opts: PostProcessingOptions) {
      renderWorker.postMessage({ type: "post-processing", options: opts });
    },
    setBloom(enabled: boolean, config?: BloomConfig) {
      renderWorker.postMessage({ type: "set-bloom", enabled, ...(config !== undefined ? { config } : {}) });
    },
    setOutlines(enabled: boolean, opts?: RenderOutlineOptions) {
      renderWorker.postMessage({ type: "set-outlines", enabled, ...(opts !== undefined ? { options: opts } : {}) });
    },
    setSelection(op: RemoteSelectionOp, entityId?: number, styleIndex?: number) {
      renderWorker.postMessage({
        type: "set-selection",
        op,
        ...(entityId !== undefined ? { entityId } : {}),
        ...(styleIndex !== undefined ? { styleIndex } : {}),
      });
    },
    setMsaa(samples: 1 | 4) {
      if (!destroyedA) renderWorker.postMessage({ type: "set-msaa", samples: samples === 4 ? 4 : 1 });
    },
    setImmediateOverrides(
      entries: ReadonlyArray<ImmediateOverrideRecord | readonly [number, number, number, number | null]>,
    ) {
      renderWorker.postMessage({ type: "immediate-patch", entries: [...entries] });
    },
    loadTexture(url: string, tierOrOpts?: number | LoadTextureOptions) {
      const resolvedUrl = resolveWorkerAssetUrl(url);
      return startRpc<TextureHandle>("loadTexture", (requestId) => {
        renderWorker.postMessage({
          type: "load-texture",
          requestId,
          url: resolvedUrl,
          ...(tierOrOpts !== undefined ? { tierOrOpts } : {}),
        });
      }, { url: resolvedUrl, tierOrOpts });
    },
    unloadTexture(handle: TextureHandle) {
      const ok = textureMirror.unload(handle);
      if (ok) {
        const clientSeq = textureMirror.nextClientSeq();
        renderWorker.postMessage({ type: "unload-texture", handle, clientSeq });
      }
      return ok;
    },
    getTextureInfo(handle: TextureHandle) {
      return textureMirror.getInfo(handle);
    },
    loadTiledTexture(url: string, opts?: { filter?: 'linear' | 'nearest'; mipmaps?: boolean }) {
      const resolvedUrl = resolveWorkerAssetUrl(url);
      return startRpc<TiledTexture>("loadTiledTexture", (requestId) => {
        renderWorker.postMessage({
          type: "load-tiled-texture",
          requestId,
          url: resolvedUrl,
          ...(opts !== undefined ? { opts } : {}),
        });
      }, { url: resolvedUrl, tiledOpts: opts });
    },
    unloadTiledTexture(tiled: TiledTexture) {
      let all = true;
      const handles: TextureHandle[] = [];
      for (const t of tiled.tiles) {
        handles.push(t.handle);
        if (!textureMirror.unload(t.handle)) all = false;
      }
      if (handles.length > 0) {
        const clientSeq = textureMirror.nextClientSeq();
        renderWorker.postMessage({ type: "unload-tiled-texture", handles, clientSeq });
      }
      return all;
    },
    createDynamicTexture(width: number, height: number, opts?: LoadTextureOptions) {
      return startRpc<TextureHandle>("createDynamicTexture", (requestId) => {
        renderWorker.postMessage({
          type: "create-dynamic-texture",
          requestId,
          width,
          height,
          ...(opts !== undefined ? { opts } : {}),
        });
      });
    },
    updateTexture(handle: TextureHandle, source: DynamicTextureSource, region?: TextureRegion) {
      if (destroyedA) return;
      if (source instanceof Uint8Array || ArrayBuffer.isView(source)) {
        const view = source instanceof Uint8Array
          ? source
          : new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
        const copy = new Uint8Array(view.byteLength);
        copy.set(view);
        renderWorker.postMessage(
          {
            type: "update-texture",
            handle,
            data: copy.buffer,
            ...(region ? { region, width: region.width, height: region.height } : {}),
          },
          [copy.buffer],
        );
        return;
      }
      const maybeImageData = source as { width?: number; height?: number; data?: Uint8ClampedArray };
      if (maybeImageData.data instanceof Uint8ClampedArray) {
        const copy = new Uint8Array(maybeImageData.data.byteLength);
        copy.set(maybeImageData.data);
        renderWorker.postMessage(
          {
            type: "update-texture",
            handle,
            width: maybeImageData.width,
            height: maybeImageData.height,
            data: copy.buffer,
            ...(region ? { region } : {}),
          },
          [copy.buffer],
        );
        return;
      }
      if (typeof ImageBitmap !== "undefined" && source instanceof ImageBitmap) {
        renderWorker.postMessage(
          {
            type: "update-texture",
            handle,
            width: source.width,
            height: source.height,
            bitmap: source,
            ...(region ? { region } : {}),
          },
          [source],
        );
        return;
      }
      if (typeof createImageBitmap === "function") {
        void createImageBitmap(source as ImageBitmapSource)
          .then((bitmap) => {
            if (destroyedA) {
              try { bitmap.close(); } catch {}
              return;
            }
            renderWorker.postMessage(
              {
                type: "update-texture",
                handle,
                width: bitmap.width,
                height: bitmap.height,
                bitmap,
                ...(region ? { region } : {}),
              },
              [bitmap],
            );
          })
          .catch(() => {});
      }
    },
    compactTextures() {
      textureMirror.compact();
      const clientSeq = textureMirror.nextClientSeq();
      renderWorker.postMessage({ type: "compact-textures", clientSeq });
    },
    selectKTX2Variant(variants: KTX2Variants) {
      return textureMirror.selectKTX2Variant(variants);
    },
    get compressionFormat() {
      return textureMirror.getCompressedFormat();
    },
    get textureTiers() {
      return textureMirror.getTextureTiers();
    },
    get tierUtilization() {
      return textureMirror.getTierUtilization();
    },
    get textureLayerCounts() {
      return textureMirror.getLayerCounts();
    },
    get gpuTextureBytes() {
      return textureMirror.getGpuTextureBytes();
    },
    createParticleEmitter(config: ParticleEmitterConfig, entityId?: number) {
      const remoteHandle = nextParticleHandleA++ as ParticleHandle;
      renderWorker.postMessage({
        type: "particle-create",
        remoteHandle,
        config,
        ...(entityId !== undefined ? { entityId } : {}),
      });
      return remoteHandle;
    },
    updateParticleEmitter(handle: ParticleHandle, config: Partial<ParticleEmitterConfig>) {
      renderWorker.postMessage({ type: "particle-update", remoteHandle: handle, config });
    },
    burstParticles(handle: ParticleHandle, count: number) {
      renderWorker.postMessage({ type: "particle-burst", remoteHandle: handle, count });
    },
    controlParticleEmitter(handle: ParticleHandle, action: 'pause' | 'resume' | 'stop') {
      renderWorker.postMessage({ type: "particle-control", remoteHandle: handle, action });
    },
    destroyParticleEmitter(handle: ParticleHandle) {
      renderWorker.postMessage({ type: "particle-destroy", remoteHandle: handle });
    },
    forgetParticleEntity(entityId: number) {
      renderWorker.postMessage({ type: "particle-forget-entity", entityId });
    },
    recompileShader(passName: string, shaderCode: string) {
      renderWorker.postMessage({ type: "recompile-shader", passName, shaderCode });
    },
    get gpuProfilingSupported() {
      return gpuProfilingSupportedA;
    },
    enableGpuProfiling() {
      if (!gpuProfilingSupportedA || destroyedA) return false;
      gpuProfilingActiveA = true;
      latestTimingsA = [];
      latestFrameTimingA = null;
      renderWorker.postMessage({ type: "gpu-profiling", enabled: true });
      return true;
    },
    disableGpuProfiling() {
      gpuProfilingActiveA = false;
      latestTimingsA = [];
      latestFrameTimingA = null;
      if (!destroyedA) {
        renderWorker.postMessage({ type: "gpu-profiling", enabled: false });
      }
    },
    getGpuTimings() {
      return latestTimingsA;
    },
    getGpuFrameTiming() {
      return latestFrameTimingA;
    },
    debugProbePixels(request: PixelProbeRequest) {
      return startRpc<PixelProbeResult>("debugProbePixels", (requestId) => {
        renderWorker.postMessage({ type: "debug-probe-pixels", requestId, request });
      });
    },
    debugProbeTransforms() {
      return startRpc<TransformsProbeResult>("debugProbeTransforms", (requestId) => {
        renderWorker.postMessage({ type: "debug-probe-transforms", requestId });
      });
    },
    debugProbeSort() {
      return startRpc<TransparentSortReadback>("debugProbeSort", (requestId) => {
        renderWorker.postMessage({ type: "debug-probe-sort", requestId });
      });
    },
    gpuPickRect(request: GpuPickRequest) {
      return startRpc<number[]>("gpuPickRect", (requestId) => {
        renderWorker.postMessage({ type: "gpu-pick", requestId, request });
      });
    },
    onGpuUncapturedError(cb: (message: string) => void) {
      gpuErrorListeners.add(cb);
      return () => { gpuErrorListeners.delete(cb); };
    },
    registerMaterial(id: number, descriptor: MaterialDescriptor) {
      const serialized: SerializedMaterialDescriptor = {
        ...(descriptor.uniforms !== undefined ? { uniforms: Array.from(descriptor.uniforms) } : {}),
        ...(descriptor.texture !== undefined ? { texture: descriptor.texture } : {}),
        ...(descriptor.wgslFragment !== undefined ? { wgslFragment: descriptor.wgslFragment } : {}),
      };
      renderWorker.postMessage({ type: "register-material", id, descriptor: serialized });
    },
    updateMaterialUniforms(id: number, uniforms: Float32Array | readonly number[]) {
      renderWorker.postMessage({ type: "update-material-uniforms", id, uniforms: Array.from(uniforms) });
    },
    unregisterMaterial(id: number) {
      renderWorker.postMessage({ type: "unregister-material", id });
    },
    registerPrimitiveType(typeId: number, wgslSource: string) {
      renderWorker.postMessage({ type: "register-primitive-type", typeId, wgslSource });
    },
    createMesh(handle: number, data: import('./types').MeshData) {
      const vCopy = data.vertices.slice().buffer as ArrayBuffer;
      const iCopy = data.indices.slice().buffer as ArrayBuffer;
      const indexFormat: 'uint16' | 'uint32' = data.indices instanceof Uint32Array ? 'uint32' : 'uint16';
      renderWorker.postMessage(
        { type: "create-mesh", handle, vertices: vCopy, indices: iCopy, indexFormat },
        [vCopy, iCopy],
      );
    },
    updateMesh(handle: number, data: import('./types').MeshData) {
      const vCopy = data.vertices.slice().buffer as ArrayBuffer;
      const iCopy = data.indices.slice().buffer as ArrayBuffer;
      const indexFormat: 'uint16' | 'uint32' = data.indices instanceof Uint32Array ? 'uint32' : 'uint16';
      renderWorker.postMessage(
        { type: "update-mesh", handle, vertices: vCopy, indices: iCopy, indexFormat },
        [vCopy, iCopy],
      );
    },
    destroyMesh(handle: number) {
      renderWorker.postMessage({ type: "destroy-mesh", handle });
    },
    addPostProcessPass(name: string, wgslSource: string, uniforms?: Float32Array | readonly number[]) {
      renderWorker.postMessage({
        type: "add-post-process",
        name,
        wgslSource,
        ...(uniforms !== undefined ? { uniforms: Array.from(uniforms) } : {}),
      });
    },
    updatePostProcessUniforms(name: string, uniforms: Float32Array | readonly number[]) {
      renderWorker.postMessage({ type: "update-post-process", name, uniforms: Array.from(uniforms) });
    },
    removePostProcessPass(name: string) {
      renderWorker.postMessage({ type: "remove-post-process", name });
    },
    registerWorkerPass(name: string, moduleUrl: string, params?: Record<string, unknown>) {
      renderWorker.postMessage({
        type: "register-worker-pass",
        name,
        moduleUrl,
        ...(params !== undefined ? { params } : {}),
      });
    },
    updateWorkerPass(name: string, params: Record<string, unknown>) {
      renderWorker.postMessage({ type: "update-worker-pass", name, params });
    },
    unregisterWorkerPass(name: string) {
      renderWorker.postMessage({ type: "unregister-worker-pass", name });
    },
    syncEntityRenderState(snapshot: SyncedEntityRenderStateSnapshot) {
      renderWorker.postMessage({ type: "sync-entity-render-state", snapshot });
    },
    setClearColor(r: number, g: number, b: number, a = 1) {
      if (!destroyedA) renderWorker.postMessage({ type: "set-clear-color", r, g, b, a });
    },
    setViewports(viewports: readonly CameraViewport[] | null) {
      if (destroyedA) return;
      renderWorker.postMessage({
        type: "set-viewports",
        viewports: viewports
          ? viewports.map((vp) => ({
              x: vp.x,
              y: vp.y,
              width: vp.width,
              height: vp.height,
              ...((vp.camera?.viewProjection ?? vp.viewProjection)
                ? { viewProjection: new Float32Array(vp.camera?.viewProjection ?? vp.viewProjection!) }
                : {}),
            }))
          : null,
      });
    },
    async createRenderTarget(width: number, height: number, opts?: RenderTargetOptions): Promise<RenderTargetHandle> {
      const camVP = opts?.camera
        ? new Float32Array(opts.camera instanceof Float32Array ? opts.camera : opts.camera.viewProjection)
        : undefined;
      const res = await startRpc<Extract<RenderWorkerOutMessage, { type: "render-target-result"; ok: true }>>(
        "createRenderTarget",
        (requestId) => {
          renderWorker.postMessage({
            type: "create-render-target",
            requestId,
            width,
            height,
            opts: {
              ...(opts?.filter !== undefined ? { filter: opts.filter } : {}),
              ...(opts?.colorSpace !== undefined ? { colorSpace: opts.colorSpace } : {}),
              ...(opts?.clearColor !== undefined ? { clearColor: opts.clearColor } : {}),
              ...(camVP !== undefined ? { cameraVP: camVP } : {}),
              ...(opts?.enabled !== undefined ? { enabled: opts.enabled } : {}),
              ...(opts?.excludeSelf !== undefined ? { excludeSelf: opts.excludeSelf } : {}),
            },
          });
        },
      );
      let curW = res.width;
      let curH = res.height;
      let alive = true;
      const assertAlive = () => {
        if (!alive || destroyedA) throw new Error(`RenderTarget ${res.id} has been destroyed`);
      };
      return {
        get id() { return res.id; },
        get texture() { return res.texture; },
        get width() { return curW; },
        get height() { return curH; },
        get alive() { return alive && !destroyedA; },
        resize(nw: number, nh: number) {
          assertAlive();
          curW = Math.max(1, Math.floor(nw));
          curH = Math.max(1, Math.floor(nh));
          renderWorker.postMessage({ type: "resize-render-target", id: res.id, width: curW, height: curH });
        },
        setCamera(camera: { readonly viewProjection: Float32Array } | Float32Array) {
          assertAlive();
          const vp = new Float32Array(camera instanceof Float32Array ? camera : camera.viewProjection);
          renderWorker.postMessage({ type: "update-render-target", id: res.id, cameraVP: vp });
        },
        setClearColor(r: number, g: number, b: number, a = 1) {
          assertAlive();
          renderWorker.postMessage({ type: "update-render-target", id: res.id, clearColor: [r, g, b, a] });
        },
        setEnabled(enabled: boolean) {
          assertAlive();
          renderWorker.postMessage({ type: "update-render-target", id: res.id, enabled });
        },
        destroy() {
          if (!alive) return;
          alive = false;
          if (!destroyedA) renderWorker.postMessage({ type: "destroy-render-target", id: res.id });
        },
      };
    },
  };

  return bridge;
}

/**
 * Create the engine bridge for Mode C (single-thread, no Worker).
 */
export async function createDirectBridge(
  /** Loads an initialized WASM module. A seam for tests, which cannot import the real one. */
  loadWasm: WasmLoader = loadEngineGlue,
  options: BridgeOptions = {},
): Promise<EngineBridge> {
  const build: WasmBuild = options.build ?? "core";
  const buffer = createRingBuffer(options.commandBufferSize ?? RING_DEFAULT_CAPACITY);
  const producer = new RingBufferProducer(buffer as SharedArrayBuffer);
  let commandBuffer: BackpressuredProducer;
  if (options.existingCommandBuffer) {
    options.existingCommandBuffer.rebindInner(producer);
    commandBuffer = options.existingCommandBuffer;
  } else {
    commandBuffer = new BackpressuredProducer(producer, {
      mode: options.backpressure,
      onOverflow: options.onOverflow,
    });
  }

  const { glue } = await loadWasm(build);
  const wasmFeatures = featuresOf(glue);
  if (build === 'core-dev' && !wasmFeatures.devTools) {
    throw new WasmBuildError({
      build,
      reason: 'missing-feature',
      specifier: BUILD_META[build].specifier,
      npmScript: BUILD_META[build].npmScript,
    });
  }

  const engine = glue as unknown as DirectWasmEngine;

  engine.engine_init();
  if (wasmFeatures.physics2d && options.physicsConfig) {
    const { gravity, unitsPerMeter } = options.physicsConfig;
    const ok = engine.engine_physics_configure?.(gravity.x, gravity.y, unitsPerMeter);
    if (ok === false || (ok as unknown) === 0) {
      throw new Error('Invalid physicsConfig: engine_physics_configure rejected configuration');
    }
  }

  let latestRenderState: GPURenderState | null = null;
  let interpolationAlphaC = 1;
  const ticksC = new TickSequencer();
  const physicsFrames: PhysicsFrame[] = [];
  const shadowC = new RenderStateShadow();
  const ringReaderC = new RingBufferReader(buffer);
  const scatterThresholdC = options.scatterThreshold ?? 0.3;
  let lastCountC = 0;
  let lastIdsGenC = NaN;
  let lastLightingGenC = NaN;
  let rejectedCommandsC = 0;
  let droppedCommandBytesC = 0;
  let lastSimMsC = 0;

  function applyDirectLoopConfig(cfg?: LoopConfigUpdate): void {
    if (!cfg) return;
    if (cfg.fixedTimestep !== undefined) engine.engine_set_fixed_timestep?.(cfg.fixedTimestep);
    if (cfg.maxSubSteps !== undefined) engine.engine_set_max_sub_steps?.(cfg.maxSubSteps);
    if (cfg.timeScale !== undefined) engine.engine_set_time_scale?.(cfg.timeScale);
    if (cfg.interpolation !== undefined) engine.engine_set_interpolation?.(cfg.interpolation ? 1 : 0);
  }
  applyDirectLoopConfig(options.loopConfig);

  function publishDirectState(seq: number): void {
    if (typeof engine.engine_rejected_command_count === 'function') {
      rejectedCommandsC = engine.engine_rejected_command_count() >>> 0;
    }
    if (typeof engine.engine_dropped_command_bytes === 'function') {
      droppedCommandBytesC = engine.engine_dropped_command_bytes() >>> 0;
    }
    interpolationAlphaC = engine.engine_interpolation_alpha?.() ?? 1;

    const tickCount = Number(engine.engine_tick_count());
    ticksC.ack(seq, tickCount); // push and update are synchronous here
    if (wasmFeatures.physics2d) {
      physicsFrames.push(capturePhysicsFrame(engine as unknown as PhysicsWireWasm));
    }
    const count = engine.engine_gpu_entity_count();
    // Read in both literals below, empty world included. NaN, never 0, when
    // the build lacks the export (render/frame-inputs.ts).
    const transparentCount = engine.engine_gpu_transparent_count?.() ?? NaN;
    const entityIdsGeneration = engine.engine_gpu_entity_ids_generation?.() ?? NaN;
    const lightingIndexGeneration = engine.engine_lighting_index_generation?.() ?? NaN;
    const scalars = {
      listenerX: engine.engine_listener_x(),
      listenerY: engine.engine_listener_y(),
      listenerZ: engine.engine_listener_z(),
      ambientR: engine.engine_ambient_r?.() ?? 0,
      ambientG: engine.engine_ambient_g?.() ?? 0,
      ambientB: engine.engine_ambient_b?.() ?? 0,
      ambientIntensity: engine.engine_ambient_intensity?.() ?? 1,
      lightingBackend: engine.engine_lighting_backend?.() ?? 0,
      transparentCount,
      entityIdsGeneration,
      lightingIndexGeneration,
      tickCount,
    };
    const memBuf = engine.memory.buffer;
    const hasLighting = typeof engine.engine_gpu_light_slots_len === 'function';

    if (count === 0) {
      shadowC.applyFullFromWasm(
        memBuf, 0, 0, 0, 0, 0, 0, 0, false, scalars,
        hasLighting ? {
          hasLighting: true, updateLighting: true,
          lightPtr: 0, lightLen: 0, occluderPtr: 0, occluderLen: 0, receiverPtr: 0, receiverLen: 0,
        } : undefined,
      );
      lastCountC = 0;
      lastIdsGenC = NaN;
      lastLightingGenC = NaN;
      latestRenderState = shadowC.toGPURenderState();
      return;
    }

    const dirtyCount = (engine.engine_dirty_count?.() ?? 0) >>> 0;
    const dirtyRatio = engine.engine_dirty_ratio?.() ?? 0;
    const stagingPtr = (engine.engine_staging_ptr?.() ?? 0) >>> 0;
    const stagingLen = (engine.engine_staging_u32_len?.() ?? 0) >>> 0;
    const indicesPtr = (engine.engine_staging_indices_ptr?.() ?? 0) >>> 0;
    const indicesLen = (engine.engine_staging_indices_len?.() ?? 0) >>> 0;

    const canScatter =
      shadowC.hasFullBaseline
      && lastCountC > 0
      && dirtyCount > 0
      && dirtyRatio <= scatterThresholdC
      && stagingPtr !== 0
      && indicesPtr !== 0
      && stagingLen >= dirtyCount * STAGING_STRIDE
      && indicesLen >= dirtyCount;

    const canUnchanged =
      shadowC.hasFullBaseline
      && lastCountC > 0
      && dirtyCount === 0
      && count <= lastCountC;

    const isFull = !canScatter && !canUnchanged;
    const updateIds =
      isFull
      || Number.isNaN(entityIdsGeneration)
      || entityIdsGeneration !== lastIdsGenC
      || count !== lastCountC;
    const updateLighting =
      hasLighting
      && (
        isFull
        || Number.isNaN(lightingIndexGeneration)
        || lightingIndexGeneration !== lastLightingGenC
        || count !== lastCountC
      );

    const lightingInfo = hasLighting
      ? {
          hasLighting: true,
          updateLighting,
          lightPtr: updateLighting ? (engine.engine_gpu_light_slots_ptr?.() ?? 0) >>> 0 : 0,
          lightLen: updateLighting ? (engine.engine_gpu_light_slots_len?.() ?? 0) >>> 0 : 0,
          occluderPtr: updateLighting ? (engine.engine_gpu_occluder_slots_ptr?.() ?? 0) >>> 0 : 0,
          occluderLen: updateLighting ? (engine.engine_gpu_occluder_slots_len?.() ?? 0) >>> 0 : 0,
          receiverPtr: updateLighting ? (engine.engine_gpu_receiver_slots_ptr?.() ?? 0) >>> 0 : 0,
          receiverLen: updateLighting ? (engine.engine_gpu_receiver_slots_len?.() ?? 0) >>> 0 : 0,
        }
      : undefined;

    const eidPtr = updateIds ? (engine.engine_gpu_entity_ids_ptr() >>> 0) : 0;
    const debugLen = (engine.engine_physics_debug_f32_len?.() ?? 0) >>> 0;
    const debugPtr = debugLen > 0 ? (engine.engine_physics_debug_ptr!() >>> 0) : 0;

    if (canScatter) {
      shadowC.applyScatterFromWasm(
        memBuf, count, dirtyCount, dirtyRatio, stagingPtr, indicesPtr,
        eidPtr, updateIds, scalars, lightingInfo, debugPtr, debugLen,
      );
    } else if (canUnchanged) {
      shadowC.applyUnchangedFromWasm(
        memBuf, count, eidPtr, updateIds, scalars, lightingInfo, debugPtr, debugLen,
      );
    } else {
      shadowC.applyFullFromWasm(
        memBuf, count,
        engine.engine_gpu_transforms_ptr() >>> 0,
        engine.engine_gpu_bounds_ptr() >>> 0,
        engine.engine_gpu_render_meta_ptr() >>> 0,
        engine.engine_gpu_tex_indices_ptr() >>> 0,
        engine.engine_gpu_prim_params_ptr() >>> 0,
        eidPtr, updateIds, scalars, lightingInfo, debugPtr, debugLen,
      );
    }

    lastCountC = count;
    lastIdsGenC = entityIdsGeneration;
    lastLightingGenC = lightingIndexGeneration;
    latestRenderState = shadowC.toGPURenderState();
  }

  function readDirectLiveEntityIds(): number[] {
    const count = engine.engine_gpu_entity_count() >>> 0;
    if (count === 0) return [];
    const ptr = engine.engine_gpu_entity_ids_ptr() >>> 0;
    return Array.from(new Uint32Array(engine.memory.buffer, ptr, count));
  }

  return {
    mode: ExecutionMode.SingleThread,
    transport: "direct",
    commandBuffer,
    wasmFeatures,
    get interpolationAlpha() {
      return interpolationAlphaC;
    },
    getStateHash() {
      return Promise.resolve(engine.engine_state_hash?.() ?? null);
    },
    debugGetComponents(entityId: number) {
      if (!wasmFeatures.devTools) return Promise.resolve(null);
      const helper = (engine as unknown as {
        debugGetComponents?: (entityId: number, minBytes?: number) => Uint8Array;
      }).debugGetComponents;
      if (typeof helper === 'function') {
        return Promise.resolve(helper(entityId >>> 0));
      }
      if (
        typeof engine.engine_debug_get_components === 'function' &&
        typeof engine.engine_cmd_scratch_cap === 'function' &&
        typeof engine.engine_cmd_scratch_reserve === 'function' &&
        typeof engine.engine_cmd_scratch_ptr === 'function'
      ) {
        const cap = engine.engine_cmd_scratch_cap() >>> 0;
        const needed = 4096;
        const ptr = (needed > cap ? engine.engine_cmd_scratch_reserve(needed) : engine.engine_cmd_scratch_ptr()) >>> 0;
        const written = engine.engine_debug_get_components(entityId >>> 0, ptr, Math.max(cap, needed)) >>> 0;
        return Promise.resolve(
          written > 0 ? new Uint8Array(engine.memory.buffer, ptr, written).slice() : new Uint8Array(0),
        );
      }
      return Promise.resolve(null);
    },
    reset() {
      commandBuffer.flush();
      ringReaderC.extractUnread(producer.writeHead);
      engine.engine_reset?.();
      shadowC.reset();
      physicsFrames.length = 0;
      lastCountC = 0;
      lastIdsGenC = NaN;
      lastLightingGenC = NaN;
      publishDirectState(ticksC.send());
      return Promise.resolve();
    },
    snapshotCreate() {
      let wasmBytes: Uint8Array | null = null;
      if (typeof engine.snapshotCreate === 'function') {
        wasmBytes = engine.snapshotCreate();
      } else if (typeof engine.engine_snapshot_create === 'function' && typeof engine.engine_snapshot_ptr === 'function') {
        const len = engine.engine_snapshot_create() >>> 0;
        const ptr = engine.engine_snapshot_ptr() >>> 0;
        wasmBytes = len > 0 ? new Uint8Array(engine.memory.buffer, ptr, len).slice() : new Uint8Array(0);
      }
      if (!wasmBytes) return Promise.resolve(null);
      return Promise.resolve({ wasmBytes, entityIds: readDirectLiveEntityIds() });
    },
    snapshotRestore(wasmBytes: Uint8Array) {
      commandBuffer.flush();
      ringReaderC.extractUnread(producer.writeHead);
      let ok = false;
      if (typeof engine.snapshotRestore === 'function') {
        ok = engine.snapshotRestore(wasmBytes);
      } else if (typeof engine.engine_snapshot_alloc === 'function' && typeof engine.engine_snapshot_restore === 'function') {
        const len = wasmBytes.byteLength >>> 0;
        const ptr = engine.engine_snapshot_alloc(len) >>> 0;
        if (len > 0) new Uint8Array(engine.memory.buffer, ptr, len).set(wasmBytes);
        ok = engine.engine_snapshot_restore(len) !== 0;
      }
      const entityIds = readDirectLiveEntityIds();
      if (ok) {
        shadowC.reset();
        physicsFrames.length = 0;
        lastCountC = 0;
        lastIdsGenC = NaN;
        lastLightingGenC = NaN;
        publishDirectState(ticksC.send());
      }
      return Promise.resolve({ ok, entityIds });
    },
    replayCommands(data: Uint8Array, ticks: number) {
      if (data.byteLength > 0) {
        engine.engine_push_commands(data);
      }
      const count = Math.max(0, Math.floor(ticks));
      if (count > 0) {
        const t0 = typeof performance !== 'undefined' ? performance.now() : 0;
        if (typeof engine.engine_step_ticks === 'function') {
          engine.engine_step_ticks(count);
        } else {
          for (let i = 0; i < count; i++) {
            engine.engine_update(FIXED_TIMESTEP);
          }
        }
        if (typeof performance !== 'undefined') lastSimMsC = performance.now() - t0;
      }
      const entityIds = readDirectLiveEntityIds();
      shadowC.reset();
      physicsFrames.length = 0;
      lastCountC = 0;
      lastIdsGenC = NaN;
      lastLightingGenC = NaN;
      publishDirectState(ticksC.send());
      return Promise.resolve({ entityIds });
    },
    setLoopConfig(config: LoopConfigUpdate) {
      applyDirectLoopConfig(config);
    },
    stepTicks(n: number) {
      commandBuffer.flush();
      const head = producer.writeHead;
      const seq = ticksC.send();
      const { bytes } = ringReaderC.extractUnread(head);
      if (bytes.length > 0) {
        engine.engine_push_commands(bytes);
      }
      if (typeof engine.engine_step_ticks === 'function') {
        engine.engine_step_ticks(n);
      } else {
        for (let i = 0; i < n; i++) {
          engine.engine_update(FIXED_TIMESTEP);
        }
      }
      publishDirectState(seq);
    },
    tick(dt: number) {
      commandBuffer.flush();
      const head = producer.writeHead;
      const seq = ticksC.send();
      const { bytes } = ringReaderC.extractUnread(head);
      if (bytes.length > 0) {
        engine.engine_push_commands(bytes);
      }
      const simT0 = typeof performance !== 'undefined' ? performance.now() : 0;
      engine.engine_update(dt);
      if (typeof performance !== 'undefined') lastSimMsC = performance.now() - simT0;
      publishDirectState(seq);
    },
    async ready() {
      // Already ready.
    },
    destroy() {
      engine.engine_destroy?.();
      shadowC.reset();
      physicsFrames.length = 0;
    },
    takePhysicsFrames() {
      return physicsFrames.splice(0);
    },
    physicsQuery(query: PhysicsQueryRequest) {
      if (!wasmFeatures.physics2d) {
        return Promise.resolve({
          ok: false as const,
          error: `Physics query failed: loaded WASM build '${build}' lacks physics-2d. Pass physics: '2d' to Hyperion.create() (rebuild with: npm --prefix ts run build:wasm:physics).`,
        });
      }
      return Promise.resolve(servePhysicsQuery(engine as unknown as PhysicsWireWasm, query));
    },
    get latestRenderState() {
      return latestRenderState;
    },
    get wasmHeapBytes() {
      return engine.memory.buffer.byteLength;
    },
    get entityMapCapacity() {
      return (engine.engine_entity_map_capacity?.() ?? 0) >>> 0;
    },
    get rejectedCommands() {
      return rejectedCommandsC;
    },
    get droppedCommandBytes() {
      return droppedCommandBytesC;
    },
    get lastSimMs() {
      return lastSimMsC;
    },
    compactWasm(opts: { entityMap: boolean; renderState: boolean; aggressive?: boolean }) {
      if (opts.entityMap) {
        engine.engine_compact_entity_map?.();
      }
      if (opts.renderState) {
        engine.engine_compact_render_state?.();
        const live = engine.engine_gpu_entity_count() >>> 0;
        if (shadowC.compact(live, opts.aggressive === true) && latestRenderState !== null) {
          latestRenderState = shadowC.toGPURenderState();
        }
      }
    },
    get nextTickSeq() {
      return ticksC.nextSeq;
    },
    get processed() {
      return ticksC.processed;
    },
  };
}
