import { ExecutionMode } from "./capabilities";
import type { LightingQuality } from "./lighting-api";
import type { ResolvedPhysicsConfig } from "./types";
import { RING_DEFAULT_CAPACITY, type DirectWasmEngine } from "./protocol.generated";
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
  extractUnread,
} from "./ring-buffer";
import { BackpressuredProducer, type BackpressureMode } from "./backpressure";
import { WorkerSupervisor } from "./supervisor";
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
  scatterThreshold?: number;
  maxEntities?: number;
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
  // Dirty staging data (for scatter upload path)
  dirtyCount: number;
  dirtyRatio: number;
  stagingData: Uint32Array | null;    // 32 u32 per dirty entity
  dirtyIndices: Uint32Array | null;   // slot index per dirty entity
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
  commandBuffer: BackpressuredProducer;
  /** Compile-time WASM features detected once the build is ready. */
  readonly wasmFeatures?: WasmFeatures;
  /** Send a tick signal. In Mode C, this runs synchronously. */
  tick(dt: number): void;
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
  setPostProcessing?(options: import('./types').PostProcessingOptions): void;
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
  /** Current WASM linear memory size in bytes (Modes A, B, C). */
  readonly wasmHeapBytes?: number;
  /** Latest GPU entity/sort/scatter buffer allocation in Mode A's render worker. */
  readonly gpuBufferBytes?: number;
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
  const sab = createRingBuffer(options.commandBufferSize ?? RING_DEFAULT_CAPACITY) as SharedArrayBuffer;
  const producer = new RingBufferProducer(sab);
  const commandBuffer = new BackpressuredProducer(producer, {
    mode: options.backpressure,
    onOverflow: options.onOverflow,
  });

  const supervisor = new WorkerSupervisor(sab, {
    // TODO(Phase 5): escalate to worker restart or user-visible error state
    onTimeout: (workerId) => {
      console.warn(`[Hyperion] Worker ${workerId} heartbeat timeout`);
    },
  });
  const supervisorInterval = setInterval(() => supervisor.check(), 1000);

  const worker = new Worker(
    new URL("./engine-worker.ts", import.meta.url),
    { type: "module" }
  );

  const pending = new PendingRequests();
  const queryBatcher = createQueryBatcher(worker, pending);
  const physicsFrames: PhysicsFrame[] = [];

  let readyResolve: () => void;
  let readyReject: (err: Error) => void;
  let settled = false;
  let destroyed = false;
  const readyPromise = new Promise<void>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  readyPromise.catch(() => {});

  let wasmFeatures: WasmFeatures = EMPTY_WASM_FEATURES;
  let latestRenderState: GPURenderState | null = null;
  let wasmHeapBytesB = 0;

  const ticks = new TickSequencer();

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
  };
  worker.onmessageerror = () => {
    if (destroyed) return;
    failWorker(new WorkerStartError("Engine Worker message deserialization failed"));
  };

  worker.onmessage = (event) => {
    if (destroyed) return;
    const msg = event.data;
    if (msg.type === "tick-done") {
      ticks.ack(msg.seq, msg.tickCount);
      if (typeof msg.wasmHeapBytes === "number") wasmHeapBytesB = msg.wasmHeapBytes;
      if (wasmFeatures.physics2d) {
        physicsFrames.push((msg.physics as PhysicsFrame | undefined) ?? EMPTY_PHYSICS_FRAME);
      }
    }
    if (msg.type === "ready") {
      wasmFeatures = (msg.features as WasmFeatures | undefined) ?? EMPTY_WASM_FEATURES;
      if (!settled) {
        settled = true;
        readyResolve();
      }
    } else if (msg.type === "error") {
      console.error("Engine Worker error:", msg.error);
      if (msg.stage === "wasm-load") {
        failWorker(wasmBuildErrorFromMsg(msg, build));
      } else {
        failWorker(new WorkerStartError(`Engine Worker error: ${String(msg.error)}`));
      }
    } else if (msg.type === "physics-query-result") {
      settleQueryBatchResults(
        pending,
        msg.results as readonly BatchedPhysicsQueryResult[] | undefined,
        queryBatcher.takeBatch(),
      );
    } else if (msg.type === "state-hash-result") {
      pending.settleStateHash(
        msg.requestId as number,
        msg.hash === null || msg.hash === undefined ? null : BigInt(msg.hash),
      );
    } else if (msg.type === "tick-done" && msg.renderState) {
      const rs = msg.renderState;
      latestRenderState = {
        entityCount: rs.entityCount,
        transforms: rs.transforms ? new Float32Array(rs.transforms) : new Float32Array(0),
        bounds: rs.bounds ? new Float32Array(rs.bounds) : new Float32Array(0),
        renderMeta: rs.renderMeta ? new Uint32Array(rs.renderMeta) : new Uint32Array(0),
        texIndices: rs.texIndices ? new Uint32Array(rs.texIndices) : new Uint32Array(0),
        primParams: rs.primParams ? new Float32Array(rs.primParams) : new Float32Array(0),
        entityIds: rs.entityIds ? new Uint32Array(rs.entityIds) : new Uint32Array(0),
        listenerX: rs.listenerX ?? 0,
        listenerY: rs.listenerY ?? 0,
        listenerZ: rs.listenerZ ?? 0,
        ambientR: rs.ambientR ?? 0,
        ambientG: rs.ambientG ?? 0,
        ambientB: rs.ambientB ?? 0,
        ambientIntensity: rs.ambientIntensity ?? 1,
        lightingBackend: rs.lightingBackend ?? 0,
        transparentCount: rs.transparentCount ?? NaN,
        entityIdsGeneration: rs.entityIdsGeneration ?? NaN,
        lightingIndexGeneration: rs.lightingIndexGeneration ?? NaN,
        ...(rs.hasLightingIndices ? {
          lightSlots: rs.lightSlots ? new Uint32Array(rs.lightSlots) : new Uint32Array(0),
          occluderSlots: rs.occluderSlots ? new Uint32Array(rs.occluderSlots) : new Uint32Array(0),
          receiverSlots: rs.receiverSlots ? new Uint32Array(rs.receiverSlots) : new Uint32Array(0),
        } : {}),
        tickCount: msg.tickCount ?? 0,
        dirtyCount: rs.dirtyCount ?? 0,
        dirtyRatio: rs.dirtyRatio ?? 0,
        stagingData: rs.stagingData ? new Uint32Array(rs.stagingData) : null,
        dirtyIndices: rs.dirtyIndices ? new Uint32Array(rs.dirtyIndices) : null,
        physicsDebugLines: rs.physicsDebugLines ? new Float32Array(rs.physicsDebugLines) : null,
      };
    }
  };

  worker.postMessage({
    type: "init",
    commandBuffer: sab,
    build,
    physicsConfig: options.physicsConfig,
  });

  return {
    mode: ExecutionMode.PartialIsolation,
    commandBuffer,
    get wasmFeatures() {
      return wasmFeatures;
    },
    tick(dt: number) {
      queryBatcher.flush();
      commandBuffer.flush();
      const head = producer.writeHead;
      worker.postMessage({ type: "tick", dt, seq: ticks.send(), head });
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
  const sab = createRingBuffer(options.commandBufferSize ?? RING_DEFAULT_CAPACITY) as SharedArrayBuffer;
  const producer = new RingBufferProducer(sab);
  const commandBuffer = new BackpressuredProducer(producer, {
    mode: options.backpressure,
    onOverflow: options.onOverflow,
  });

  const supervisor = new WorkerSupervisor(sab, {
    // TODO(Phase 5): escalate to worker restart or user-visible error state
    onTimeout: (workerId) => {
      console.warn(`[Hyperion] Worker ${workerId} heartbeat timeout`);
    },
  });
  const supervisorInterval = setInterval(() => supervisor.check(), 1000);

  const ecsWorker = new Worker(
    new URL("./engine-worker.ts", import.meta.url),
    { type: "module" }
  );
  const renderWorker = new Worker(
    new URL("./render-worker.ts", import.meta.url),
    { type: "module" }
  );

  const pendingA = new PendingRequests();
  const queryBatcherA = createQueryBatcher(ecsWorker, pendingA);
  const physicsFramesA: PhysicsFrame[] = [];

  // MessageChannel: ECS Worker tick-done -> Render Worker.
  const channel = new MessageChannel();

  let readyResolve: () => void;
  let readyReject: (err: Error) => void;
  let settledA = false;
  let destroyedA = false;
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
  function checkBothReady() {
    if (ecsReady && renderReady && !settledA) {
      settledA = true;
      readyResolve();
    }
  }
  function failWorkerA(err: Error) {
    pendingA.fail(err.message);
    queryBatcherA.clear();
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
    const dpr = window.devicePixelRatio || 1;
    try {
      renderWorker.postMessage(
        {
          type: "attach-canvas",
          canvas: offscreen,
          width: Math.max(1, Math.floor(canvas.clientWidth * dpr)),
          height: Math.max(1, Math.floor(canvas.clientHeight * dpr)),
          ecsPort: channel.port2,
          ...(options.scatterThreshold !== undefined ? { scatterThreshold: options.scatterThreshold } : {}),
          ...(options.maxEntities !== undefined ? { maxEntities: options.maxEntities } : {}),
        },
        [offscreen, channel.port2],
      );
    } catch (err) {
      failWorkerA(new WorkerStartError(
        `Render Worker attach-canvas failed: ${String(err)}`,
        { cause: err, canvasTransferred: true },
      ));
    }
  }

  let latestRenderState: GPURenderState | null = null;
  let wasmHeapBytesA = 0;
  let gpuBufferBytesA = 0;
  const ticksA = new TickSequencer();

  ecsWorker.onerror = (event) => {
    if (destroyedA) return;
    const message = (event as { message?: string } | undefined)?.message ?? "ECS Worker failed to load";
    failWorkerA(new WorkerStartError(`ECS Worker failed: ${message}`, { canvasTransferred }));
  };
  ecsWorker.onmessageerror = () => {
    if (destroyedA) return;
    failWorkerA(new WorkerStartError("ECS Worker message deserialization failed", { canvasTransferred }));
  };
  renderWorker.onerror = (event) => {
    if (destroyedA) return;
    const message = (event as { message?: string } | undefined)?.message ?? "Render Worker failed to load";
    failWorkerA(new WorkerStartError(`Render Worker failed: ${message}`, { canvasTransferred }));
  };
  renderWorker.onmessageerror = () => {
    if (destroyedA) return;
    failWorkerA(new WorkerStartError("Render Worker message deserialization failed", { canvasTransferred }));
  };

  ecsWorker.onmessage = (event) => {
    if (destroyedA) return;
    const msg = event.data;
    // Before state forwarding: an empty world still processed the tick
    // and still produces collision/sensor-exit/character events.
    if (msg.type === "tick-done") {
      ticksA.ack(msg.seq, msg.tickCount);
      if (typeof msg.wasmHeapBytes === "number") wasmHeapBytesA = msg.wasmHeapBytes;
      if (wasmFeaturesA.physics2d) {
        physicsFramesA.push((msg.physics as PhysicsFrame | undefined) ?? EMPTY_PHYSICS_FRAME);
      }
    }
    if (msg.type === "ready") {
      wasmFeaturesA = (msg.features as WasmFeatures | undefined) ?? EMPTY_WASM_FEATURES;
      if (build === "physics" && !wasmFeaturesA.physics2d) {
        failWorkerA(new WasmBuildError({
          build: "physics",
          reason: "missing-feature",
          specifier: BUILD_META.physics.specifier,
          npmScript: BUILD_META.physics.npmScript,
        }));
        return;
      }
      ecsReady = true;
      tryAttachCanvas();
    } else if (msg.type === "error") {
      console.error("ECS Worker error:", msg.error);
      if (msg.stage === "wasm-load") {
        failWorkerA(wasmBuildErrorFromMsg(msg, build));
      } else {
        failWorkerA(new WorkerStartError(`ECS Worker failed: ${msg.error}`, { canvasTransferred }));
      }
    } else if (msg.type === "physics-query-result") {
      settleQueryBatchResults(
        pendingA,
        msg.results as readonly BatchedPhysicsQueryResult[] | undefined,
        queryBatcherA.takeBatch(),
      );
    } else if (msg.type === "state-hash-result") {
      pendingA.settleStateHash(
        msg.requestId as number,
        msg.hash === null || msg.hash === undefined ? null : BigInt(msg.hash),
      );
    } else if (msg.type === "tick-done" && msg.renderState) {
      const rs = msg.renderState;

      // Copy all SoA data for main-thread SystemViews, picking + audio
      // before transferring the ArrayBuffers to the render worker.
      latestRenderState = {
        entityCount: rs.entityCount,
        transforms: rs.transforms ? new Float32Array(new Float32Array(rs.transforms)) : new Float32Array(0),
        bounds: rs.bounds ? new Float32Array(new Float32Array(rs.bounds)) : new Float32Array(0),
        renderMeta: rs.renderMeta ? new Uint32Array(new Uint32Array(rs.renderMeta)) : new Uint32Array(0),
        texIndices: rs.texIndices ? new Uint32Array(new Uint32Array(rs.texIndices)) : new Uint32Array(0),
        primParams: rs.primParams ? new Float32Array(new Float32Array(rs.primParams)) : new Float32Array(0),
        entityIds: rs.entityIds ? new Uint32Array(new Uint32Array(rs.entityIds)) : new Uint32Array(0),
        listenerX: rs.listenerX ?? 0,
        listenerY: rs.listenerY ?? 0,
        listenerZ: rs.listenerZ ?? 0,
        ambientR: rs.ambientR ?? 0,
        ambientG: rs.ambientG ?? 0,
        ambientB: rs.ambientB ?? 0,
        ambientIntensity: rs.ambientIntensity ?? 1,
        lightingBackend: rs.lightingBackend ?? 0,
        transparentCount: rs.transparentCount ?? NaN,
        entityIdsGeneration: rs.entityIdsGeneration ?? NaN,
        lightingIndexGeneration: rs.lightingIndexGeneration ?? NaN,
        ...(rs.hasLightingIndices ? {
          lightSlots: rs.lightSlots ? new Uint32Array(new Uint32Array(rs.lightSlots)) : new Uint32Array(0),
          occluderSlots: rs.occluderSlots ? new Uint32Array(new Uint32Array(rs.occluderSlots)) : new Uint32Array(0),
          receiverSlots: rs.receiverSlots ? new Uint32Array(new Uint32Array(rs.receiverSlots)) : new Uint32Array(0),
        } : {}),
        tickCount: msg.tickCount ?? 0,
        dirtyCount: rs.dirtyCount ?? 0,
        dirtyRatio: rs.dirtyRatio ?? 0,
        stagingData: rs.stagingData ? new Uint32Array(new Uint32Array(rs.stagingData)) : null,
        dirtyIndices: rs.dirtyIndices ? new Uint32Array(new Uint32Array(rs.dirtyIndices)) : null,
        physicsDebugLines: rs.physicsDebugLines ? new Float32Array(new Float32Array(rs.physicsDebugLines)) : null,
      };

      // Forward full render state (empty world included) to Render Worker.
      const transferables: Transferable[] = [];
      for (const col of [
        rs.transforms, rs.bounds, rs.renderMeta,
        rs.texIndices, rs.primParams, rs.entityIds,
        rs.lightSlots, rs.occluderSlots, rs.receiverSlots,
        rs.physicsDebugLines,
      ]) {
        if (col instanceof ArrayBuffer) transferables.push(col);
      }
      channel.port1.postMessage(
        { renderState: rs },
        transferables,
      );
    }
  };

  renderWorker.onmessage = (event) => {
    if (destroyedA) return;
    const msg = event.data;
    if (msg.type === "prepared") {
      renderPrepared = true;
      tryAttachCanvas();
    } else if (msg.type === "ready") {
      renderReady = true;
      if (typeof msg.gpuBufferBytes === "number") gpuBufferBytesA = msg.gpuBufferBytes;
      checkBothReady();
    } else if (msg.type === "gpu-stats") {
      if (typeof msg.gpuBufferBytes === "number") gpuBufferBytesA = msg.gpuBufferBytes;
    } else if (msg.type === "device-lost") {
      if (!destroyedA) {
        options.onDeviceLost?.(String(msg.reason ?? "unknown"));
      }
    } else if (msg.type === "error") {
      console.error("Render Worker error:", msg.error);
      failWorkerA(new WorkerStartError(`Render Worker failed: ${msg.error}`, { canvasTransferred }));
    }
  };

  // Phase 1: acquire WebGPU adapter/device and load WASM before touching the DOM canvas.
  renderWorker.postMessage({ type: "prepare" });

  ecsWorker.postMessage({
    type: "init",
    commandBuffer: sab,
    build,
    physicsConfig: options.physicsConfig,
  });

  return {
    mode: ExecutionMode.FullIsolation,
    commandBuffer,
    get wasmFeatures() {
      return wasmFeaturesA;
    },
    tick(dt: number) {
      queryBatcherA.flush();
      commandBuffer.flush();
      const head = producer.writeHead;
      ecsWorker.postMessage({ type: "tick", dt, seq: ticksA.send(), head });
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
    async ready() {
      await readyPromise;
    },
    destroy() {
      destroyedA = true;
      queryBatcherA.clear();
      physicsFramesA.length = 0;
      pendingA.destroy();
      clearInterval(supervisorInterval);
      try { channel.port1.close?.(); } catch {}
      try { channel.port2.close?.(); } catch {}
      ecsWorker.terminate();
      renderWorker.terminate();
      if (!settledA) {
        settledA = true;
        readyReject(new DOMException("Engine destroyed", "AbortError"));
      }
    },
    get latestRenderState() {
      return latestRenderState;
    },
    get wasmHeapBytes() {
      return wasmHeapBytesA;
    },
    get gpuBufferBytes() {
      return gpuBufferBytesA;
    },
    resize(width: number, height: number) {
      renderWorker.postMessage({ type: "resize", width, height });
    },
    setLightingQuality(quality: LightingQuality) {
      renderWorker.postMessage({ type: "lighting-quality", quality });
    },
    setPostProcessing(options) {
      renderWorker.postMessage({ type: "post-processing", options });
    },
  };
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
  const commandBuffer = new BackpressuredProducer(producer, {
    mode: options.backpressure,
    onOverflow: options.onOverflow,
  });

  const { glue } = await loadWasm(build);
  const wasmFeatures = featuresOf(glue);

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
  const ticksC = new TickSequencer();
  const physicsFrames: PhysicsFrame[] = [];

  return {
    mode: ExecutionMode.SingleThread,
    commandBuffer,
    wasmFeatures,
    getStateHash() {
      return Promise.resolve(engine.engine_state_hash?.() ?? null);
    },
    tick(dt: number) {
      commandBuffer.flush();
      const head = producer.writeHead;
      const seq = ticksC.send();
      const { bytes } = extractUnread(buffer as SharedArrayBuffer, head);
      if (bytes.length > 0) {
        engine.engine_push_commands(bytes);
      }
      engine.engine_update(dt);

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

      // Read dirty staging data from WASM
      const dirtyCount = engine.engine_dirty_count();
      const dirtyRatio = engine.engine_dirty_ratio();
      let stagingData: Uint32Array | null = null;
      let dirtyIndicesArr: Uint32Array | null = null;

      if (dirtyCount > 0) {
        const stagingPtr = engine.engine_staging_ptr() >>> 0;
        const stagingLen = engine.engine_staging_u32_len() >>> 0;
        const indicesPtr = engine.engine_staging_indices_ptr() >>> 0;
        const indicesLen = engine.engine_staging_indices_len() >>> 0;

        // Copy from WASM memory (same pattern as SoA data — views become stale after next engine_update)
        const mem = engine.memory;
        stagingData = stagingPtr
          ? new Uint32Array(new Uint32Array(mem.buffer, stagingPtr, stagingLen))
          : null;
        dirtyIndicesArr = indicesPtr
          ? new Uint32Array(new Uint32Array(mem.buffer, indicesPtr, indicesLen))
          : null;
      }

      if (count > 0) {
        const tPtr = engine.engine_gpu_transforms_ptr() >>> 0;
        const tLen = engine.engine_gpu_transforms_f32_len() >>> 0;
        const bPtr = engine.engine_gpu_bounds_ptr() >>> 0;
        const bLen = engine.engine_gpu_bounds_f32_len() >>> 0;
        const mPtr = engine.engine_gpu_render_meta_ptr() >>> 0;
        const mLen = engine.engine_gpu_render_meta_len() >>> 0;
        const texPtr = engine.engine_gpu_tex_indices_ptr() >>> 0;
        const texLen = engine.engine_gpu_tex_indices_len() >>> 0;
        const ppPtr = engine.engine_gpu_prim_params_ptr() >>> 0;
        const ppLen = engine.engine_gpu_prim_params_f32_len() >>> 0;
        const eidPtr = engine.engine_gpu_entity_ids_ptr() >>> 0;
        const eidLen = engine.engine_gpu_entity_ids_len() >>> 0;

        // Copy from WASM memory — live views become stale after next engine_update().
        const memBuf = engine.memory.buffer;
        const hasLighting = typeof engine.engine_gpu_light_slots_len === 'function';
        const copyU32 = (ptrFn: (() => number) | undefined, lenFn: (() => number) | undefined): Uint32Array => {
          if (!ptrFn || !lenFn) return new Uint32Array(0);
          const len = lenFn() >>> 0;
          if (len === 0) return new Uint32Array(0);
          const ptr = ptrFn() >>> 0;
          return ptr ? new Uint32Array(new Uint32Array(memBuf, ptr, len)) : new Uint32Array(0);
        };
        latestRenderState = {
          entityCount: count,
          transforms: tPtr ? new Float32Array(new Float32Array(memBuf, tPtr, tLen)) : new Float32Array(0),
          bounds: bPtr ? new Float32Array(new Float32Array(memBuf, bPtr, bLen)) : new Float32Array(0),
          renderMeta: mPtr ? new Uint32Array(new Uint32Array(memBuf, mPtr, mLen)) : new Uint32Array(0),
          texIndices: texPtr ? new Uint32Array(new Uint32Array(memBuf, texPtr, texLen)) : new Uint32Array(0),
          primParams: ppPtr ? new Float32Array(new Float32Array(memBuf, ppPtr, ppLen)) : new Float32Array(0),
          entityIds: eidPtr ? new Uint32Array(new Uint32Array(memBuf, eidPtr, eidLen)) : new Uint32Array(0),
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
          lightingIndexGeneration: engine.engine_lighting_index_generation?.() ?? NaN,
          ...(hasLighting ? {
            lightSlots: copyU32(engine.engine_gpu_light_slots_ptr, engine.engine_gpu_light_slots_len),
            occluderSlots: copyU32(engine.engine_gpu_occluder_slots_ptr, engine.engine_gpu_occluder_slots_len),
            receiverSlots: copyU32(engine.engine_gpu_receiver_slots_ptr, engine.engine_gpu_receiver_slots_len),
          } : {}),
          tickCount,
          dirtyCount,
          dirtyRatio,
          stagingData,
          dirtyIndices: dirtyIndicesArr,
          physicsDebugLines: (() => {
            const len = (engine.engine_physics_debug_f32_len?.() ?? 0) >>> 0;
            if (len === 0) return null;
            const ptr = engine.engine_physics_debug_ptr!() >>> 0;
            return ptr ? new Float32Array(new Float32Array(engine.memory.buffer, ptr, len)) : null;
          })(),
        };
      } else {
        latestRenderState = {
          entityCount: 0,
          transforms: new Float32Array(0),
          bounds: new Float32Array(0),
          renderMeta: new Uint32Array(0),
          texIndices: new Uint32Array(0),
          primParams: new Float32Array(0),
          entityIds: new Uint32Array(0),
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
          tickCount,
          dirtyCount: 0,
          dirtyRatio: 0,
          stagingData: null,
          dirtyIndices: null,
        };
      }
    },
    async ready() {
      // Already ready.
    },
    destroy() {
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
    get nextTickSeq() {
      return ticksC.nextSeq;
    },
    get processed() {
      return ticksC.processed;
    },
  };
}
