import { ArrayBufferPool } from './buffer-pool';
import { RingBufferReader, HEARTBEAT_W1_OFFSET } from './ring-buffer';

const EMPTY_TRANSFER: Transferable[] = [];
const HAS_SHARED_ARRAY_BUFFER = typeof SharedArrayBuffer !== 'undefined';
import { MAX_GPU_ENTITIES } from './protocol.generated';
import { SharedRenderStateWriter } from './shared-render-state';
import type { LoopConfigUpdate, ResolvedPhysicsConfig } from './types';
import {
  BUILD_META,
  EMPTY_WASM_FEATURES,
  featuresOf,
  loadEngineGlue,
  WasmBuildError,
  type WasmBuild,
  type WasmBuildErrorReason,
  type WasmFeatures,
  type WasmLoader,
} from './wasm-loader';
import {
  captureRenderState,
  createWorkerRenderStateDeltaTracker,
  type WasmEngine,
  type WorkerRenderState,
} from './worker-render-state';
import {
  capturePhysicsFrame,
  isPhysicsFrameEmpty,
  physicsFrameTransferables,
  servePhysicsQuery,
  type BatchedPhysicsQuery,
  type BatchedPhysicsQueryResult,
  type PhysicsFrame,
  type PhysicsWireWasm,
} from './physics-wire';

export type PhysicsWasmEngine = WasmEngine;

/** Canonical inbound messages accepted by the Engine Worker runtime (P12). */
export type EngineWorkerInMessage =
  | {
      readonly type: 'init';
      readonly commandBuffer?: SharedArrayBuffer | null;
      readonly transport?: 'sab' | 'transferable';
      readonly build?: WasmBuild;
      readonly physicsConfig?: ResolvedPhysicsConfig;
      readonly scatterThreshold?: number;
      /** Mode A (P8b): direct ECS -> Render Worker port bypassing Main Thread. */
      readonly renderPort?: MessagePort;
      readonly sharedStateSab?: SharedArrayBuffer;
      readonly sharedStateCapacity?: number;
      readonly maxEntities?: number;
      readonly loopConfig?: LoopConfigUpdate;
    }
  | {
      readonly type: 'recycle';
      readonly buffers: readonly ArrayBuffer[];
    }
  | {
      readonly type: 'tick';
      readonly dt: number;
      readonly seq?: number;
      readonly head?: number;
      readonly commandBytes?: ArrayBuffer;
      readonly commandByteLength?: number;
    }
  | {
      readonly type: 'loop-config';
      readonly config: LoopConfigUpdate;
    }
  | {
      readonly type: 'step-ticks';
      readonly ticks: number;
      readonly seq?: number;
      readonly head?: number;
      readonly commandBytes?: ArrayBuffer;
      readonly commandByteLength?: number;
    }
  | {
      readonly type: 'physics-query';
      readonly batch: readonly BatchedPhysicsQuery[];
    }
  | {
      readonly type: 'state-hash';
      readonly requestId: number;
    }
  | {
      readonly type: 'compact';
      readonly entityMap: boolean;
      readonly renderState: boolean;
      readonly aggressive?: boolean;
    }
  | {
      readonly type: 'reset';
      readonly requestId: number;
      readonly head?: number;
      readonly commandBytes?: ArrayBuffer;
      readonly commandByteLength?: number;
    }
  | {
      readonly type: 'snapshot-create';
      readonly requestId: number;
    }
  | {
      readonly type: 'snapshot-restore';
      readonly requestId: number;
      readonly data: ArrayBuffer;
      readonly head?: number;
      readonly commandBytes?: ArrayBuffer;
      readonly commandByteLength?: number;
    }
  | {
      readonly type: 'replay-commands';
      readonly requestId: number;
      readonly data: ArrayBuffer;
      readonly ticks: number;
    }
  | {
      readonly type: 'debug-get-components';
      readonly requestId: number;
      readonly entityId: number;
    };

/** Canonical outbound messages posted by the Engine Worker runtime (P12). */
export type EngineWorkerOutMessage =
  | {
      readonly type: 'ready';
      readonly features: WasmFeatures;
      readonly entityMapCapacity?: number;
    }
  | {
      readonly type: 'error';
      readonly error: string;
      readonly stage?: 'wasm-load';
      readonly reason?: WasmBuildErrorReason;
      readonly build?: WasmBuild;
      readonly specifier?: string;
      readonly npmScript?: string;
    }
  | {
      readonly type: 'tick-done';
      readonly dt: number;
      readonly seq?: number;
      readonly tickCount: number;
      readonly lastSimMs?: number;
      readonly interpolationAlpha?: number;
      readonly wasmHeapBytes?: number;
      readonly entityMapCapacity?: number;
      readonly rejectedCommands?: number;
      readonly droppedCommandBytes?: number;
      /** Omitted in Mode A (P8b) when renderState flows directly over `renderPort`. */
      readonly renderState?: WorkerRenderState;
      /** Emitted when SharedRenderState SAB grew for a larger entityCount (Mode A). */
      readonly sharedStateSab?: SharedArrayBuffer;
      readonly sharedStateCapacity?: number;
      /** Debug-only Rapier wireframes for main-thread inspection if requested in Mode A. */
      readonly physicsDebugLines?: ArrayBuffer;
      readonly physicsDebugLinesLen?: number;
      /** Main-thread-only physics frame shipped BESIDE `renderState`. */
      readonly physics?: PhysicsFrame;
      /** Non-SAB transferable command buffers returned for reuse on the main thread. */
      readonly recycledCommandBuffers?: readonly ArrayBuffer[];
    }
  | {
      readonly type: 'physics-query-result';
      readonly results: readonly BatchedPhysicsQueryResult[];
    }
  | {
      readonly type: 'state-hash-result';
      readonly requestId: number;
      readonly hash: string | null;
    }
  | {
      readonly type: 'compact-done';
      readonly entityMapCapacity?: number;
      readonly wasmHeapBytes?: number;
      readonly sharedStateSab?: SharedArrayBuffer;
      readonly sharedStateCapacity?: number;
    }
  | {
      readonly type: 'reset-done';
      readonly requestId: number;
      readonly entityMapCapacity?: number;
      readonly wasmHeapBytes?: number;
      readonly renderState?: WorkerRenderState;
      readonly sharedStateSab?: SharedArrayBuffer;
      readonly sharedStateCapacity?: number;
      readonly recycledCommandBuffers?: readonly ArrayBuffer[];
    }
  | {
      readonly type: 'snapshot-create-result';
      readonly requestId: number;
      readonly ok: boolean;
      readonly data: ArrayBuffer | null;
      readonly entityIds: readonly number[];
    }
  | {
      readonly type: 'snapshot-restore-result';
      readonly requestId: number;
      readonly ok: boolean;
      readonly entityIds: readonly number[];
      readonly entityMapCapacity?: number;
      readonly wasmHeapBytes?: number;
      readonly renderState?: WorkerRenderState;
      readonly sharedStateSab?: SharedArrayBuffer;
      readonly sharedStateCapacity?: number;
      readonly recycledCommandBuffers?: readonly ArrayBuffer[];
    }
  | {
      readonly type: 'replay-commands-done';
      readonly requestId: number;
      readonly entityIds: readonly number[];
      readonly entityMapCapacity?: number;
      readonly wasmHeapBytes?: number;
      readonly renderState?: WorkerRenderState;
      readonly sharedStateSab?: SharedArrayBuffer;
      readonly sharedStateCapacity?: number;
    }
  | {
      readonly type: 'debug-get-components-result';
      readonly requestId: number;
      readonly ok: boolean;
      readonly data: ArrayBuffer | null;
    };

export interface EngineWorkerRuntimeDeps {
  readonly post: (msg: EngineWorkerOutMessage, transfer?: Transferable[]) => void;
  readonly loadWasm?: WasmLoader;
}

/**
 * Pure message handler backing `engine-worker.ts` and headless loopback tests.
 * Keeps no direct reference to `self`, letting Vitest run the real worker protocol.
 */
export function createEngineWorkerRuntime(deps: EngineWorkerRuntimeDeps): {
  onMessage(msg: EngineWorkerInMessage): Promise<void>;
} {
  const loadWasm = deps.loadWasm ?? loadEngineGlue;
  let wasm: PhysicsWasmEngine | null = null;
  let features: WasmFeatures = EMPTY_WASM_FEATURES;
  let loadedBuild: WasmBuild = 'core';
  let transportMode: 'sab' | 'transferable' = 'sab';
  let commandBuffer: SharedArrayBuffer | ArrayBuffer | null = null;
  let ringReader: RingBufferReader | null = null;
  let commandHeader: Int32Array | null = null;
  let commandBufferShared = false;
  let scatterThreshold = 0.3;
  const bufferPool = new ArrayBufferPool();
  const deltaTracker = createWorkerRenderStateDeltaTracker();
  let renderPort: MessagePort | null = null;
  let sharedWriter: SharedRenderStateWriter | null = null;
  let queue: Promise<void> = Promise.resolve();

  function applyLoopConfig(instance: PhysicsWasmEngine, cfg?: LoopConfigUpdate): void {
    if (!cfg) return;
    if (cfg.fixedTimestep !== undefined) instance.engine_set_fixed_timestep?.(cfg.fixedTimestep);
    if (cfg.maxSubSteps !== undefined) instance.engine_set_max_sub_steps?.(cfg.maxSubSteps);
    if (cfg.timeScale !== undefined) instance.engine_set_time_scale?.(cfg.timeScale);
    if (cfg.interpolation !== undefined) instance.engine_set_interpolation?.(cfg.interpolation ? 1 : 0);
  }

  function readLiveEntityIds(instance: PhysicsWasmEngine): number[] {
    const count = instance.engine_gpu_entity_count() >>> 0;
    if (count === 0) return [];
    const ptr = instance.engine_gpu_entity_ids_ptr() >>> 0;
    return Array.from(new Uint32Array(instance.memory.buffer, ptr, count));
  }

  function emitTickOutputs(
    dt: number,
    seq: number | undefined,
    recycledCmdBuf?: ArrayBuffer,
    lastSimMs?: number,
  ): void {
    if (!wasm) return;
    if (commandHeader) {
      if (commandBufferShared) {
        Atomics.add(commandHeader, HEARTBEAT_W1_OFFSET, 1);
      } else {
        commandHeader[HEARTBEAT_W1_OFFSET] = (commandHeader[HEARTBEAT_W1_OFFSET] + 1) | 0;
      }
    }

    const tickCount = Number(wasm.engine_tick_count());
    const interpolationAlpha = typeof wasm.engine_interpolation_alpha === 'function'
      ? wasm.engine_interpolation_alpha()
      : 1;
    const { renderState, transfer } = captureRenderState(
      wasm,
      bufferPool,
      deltaTracker,
      scatterThreshold,
    );

    let physics: PhysicsFrame | undefined;
    let mainTransfer: Transferable[] = EMPTY_TRANSFER;
    if (features.physics2d) {
      const captured = capturePhysicsFrame(wasm as unknown as PhysicsWireWasm);
      if (!isPhysicsFrameEmpty(captured)) {
        physics = captured;
        mainTransfer = physicsFrameTransferables(captured);
      }
    }

    const entityMapCapacity = typeof wasm.engine_entity_map_capacity === 'function'
      ? (wasm.engine_entity_map_capacity() >>> 0)
      : undefined;
    const rejectedCommands = typeof wasm.engine_rejected_command_count === 'function'
      ? (wasm.engine_rejected_command_count() >>> 0)
      : undefined;
    const droppedCommandBytes = typeof wasm.engine_dropped_command_bytes === 'function'
      ? (wasm.engine_dropped_command_bytes() >>> 0)
      : undefined;

    if (renderPort) {
      let dbgCopy: ArrayBuffer | undefined;
      let dbgLen = 0;
      if (renderState.physicsDebugLines && renderState.physicsDebugLinesLen) {
        dbgLen = renderState.physicsDebugLinesLen;
        const copy = new Float32Array(dbgLen);
        copy.set(new Float32Array(renderState.physicsDebugLines, 0, dbgLen));
        dbgCopy = copy.buffer;
        if (mainTransfer === EMPTY_TRANSFER) {
          mainTransfer = [dbgCopy];
        } else {
          mainTransfer.push(dbgCopy);
        }
      }
      const resized = sharedWriter?.writeFromWasm(
        wasm,
        renderState.kind ?? 'full',
        tickCount,
      ) ?? null;

      renderState.tickCount = tickCount;
      renderState.tickSeq = seq;
      renderPort.postMessage({ renderState }, transfer);

      deps.post(
        {
          type: 'tick-done',
          dt,
          seq,
          tickCount,
          ...(lastSimMs !== undefined ? { lastSimMs } : {}),
          interpolationAlpha,
          wasmHeapBytes: wasm.memory.buffer.byteLength,
          ...(entityMapCapacity !== undefined ? { entityMapCapacity } : {}),
          ...(rejectedCommands !== undefined ? { rejectedCommands } : {}),
          ...(droppedCommandBytes !== undefined ? { droppedCommandBytes } : {}),
          ...(physics ? { physics } : {}),
          ...(resized ? { sharedStateSab: resized.resizedSab, sharedStateCapacity: resized.capacity } : {}),
          ...(dbgCopy ? { physicsDebugLines: dbgCopy, physicsDebugLinesLen: dbgLen } : {}),
        },
        mainTransfer,
      );
    } else {
      const recycled = recycledCmdBuf ? [recycledCmdBuf] : undefined;
      const allTransfer = (
        mainTransfer.length === 0
          ? (transfer.length === 0 ? [] : [...transfer])
          : (transfer.length === 0 ? [...mainTransfer] : [...transfer, ...mainTransfer])
      );
      if (recycledCmdBuf) allTransfer.push(recycledCmdBuf);
      deps.post(
        {
          type: 'tick-done',
          dt,
          seq,
          tickCount,
          ...(lastSimMs !== undefined ? { lastSimMs } : {}),
          interpolationAlpha,
          wasmHeapBytes: wasm.memory.buffer.byteLength,
          ...(entityMapCapacity !== undefined ? { entityMapCapacity } : {}),
          ...(rejectedCommands !== undefined ? { rejectedCommands } : {}),
          ...(droppedCommandBytes !== undefined ? { droppedCommandBytes } : {}),
          renderState,
          ...(physics ? { physics } : {}),
          ...(recycled ? { recycledCommandBuffers: recycled } : {}),
        },
        allTransfer.length > 0 ? allTransfer : EMPTY_TRANSFER,
      );
    }
  }

  const handleMessage = async (msg: EngineWorkerInMessage): Promise<void> => {
      switch (msg.type) {
        case 'init': {
          const build: WasmBuild = msg.build ?? 'core';
          loadedBuild = build;
          try {
            const { glue } = await loadWasm(build);
            const detected = featuresOf(glue);
            if (
              (build === 'physics' && (!detected.physics2d || detected.physicsBackend === 'lite')) ||
              (build === 'physics-lite' && (!detected.physics2d || detected.physicsBackend !== 'lite')) ||
              (build === 'core-dev' && !detected.devTools)
            ) {
              throw new WasmBuildError({
                build,
                reason: 'missing-feature',
                specifier: BUILD_META[build].specifier,
                npmScript: BUILD_META[build].npmScript,
              });
            }
            wasm?.engine_destroy?.();
            const instance = glue as unknown as PhysicsWasmEngine;

            instance.engine_init();
            applyLoopConfig(instance, msg.loopConfig);
            if (detected.physics2d && msg.physicsConfig) {
              const { gravity, unitsPerMeter } = msg.physicsConfig;
              const ok = instance.engine_physics_configure?.(gravity.x, gravity.y, unitsPerMeter);
              if (ok === false || (ok as unknown) === 0) {
                throw new Error('Invalid physicsConfig: engine_physics_configure rejected configuration');
              }
            }

            wasm = instance;
            features = detected;
            transportMode = msg.transport === 'transferable' || !msg.commandBuffer ? 'transferable' : 'sab';
            commandBuffer = msg.commandBuffer ?? null;
            ringReader = commandBuffer ? new RingBufferReader(commandBuffer) : null;
            commandHeader = commandBuffer ? new Int32Array(commandBuffer, 0, 8) : null;
            commandBufferShared = Boolean(
              commandBuffer && HAS_SHARED_ARRAY_BUFFER && commandBuffer instanceof SharedArrayBuffer,
            );
            scatterThreshold = msg.scatterThreshold ?? 0.3;
            deltaTracker.reset();
            bufferPool.clear();
            if (renderPort) {
              try { renderPort.onmessage = null; } catch {}
            }
            renderPort = msg.renderPort ?? null;
            if (renderPort) {
              renderPort.onmessage = (e: MessageEvent) => {
                const data = e.data as { type?: string; buffers?: ArrayBuffer[] } | undefined;
                if (data?.type === 'recycle' && Array.isArray(data.buffers)) {
                  bufferPool.releaseAll(data.buffers);
                }
              };
            }
            sharedWriter = msg.sharedStateSab
              ? new SharedRenderStateWriter(
                  msg.sharedStateSab,
                  msg.sharedStateCapacity ?? 256,
                  msg.maxEntities ?? MAX_GPU_ENTITIES,
                )
              : null;
            const hasEntityMapCap = typeof instance.engine_entity_map_capacity === 'function';
            deps.post({
              type: 'ready',
              features,
              ...(hasEntityMapCap ? { entityMapCapacity: instance.engine_entity_map_capacity!() >>> 0 } : {}),
            });
          } catch (e) {
            wasm = null;
            features = EMPTY_WASM_FEATURES;
            commandBuffer = null;
            ringReader = null;
            commandHeader = null;
            commandBufferShared = false;
            renderPort = null;
            sharedWriter = null;
            if (e instanceof WasmBuildError) {
              deps.post({
                type: 'error',
                error: e.message,
                stage: 'wasm-load',
                reason: e.reason,
                build: e.build,
                specifier: e.specifier,
                npmScript: e.npmScript,
              });
            } else {
              deps.post({ type: 'error', error: String(e) });
            }
          }
          break;
        }

        case 'state-hash': {
          try {
            // Determinism harness (Phase 16): dev-tools builds only.
            const hash = wasm?.engine_state_hash?.() ?? null;
            deps.post({
              type: 'state-hash-result',
              requestId: msg.requestId,
              // BigInt does not survive structured clone limits in all targets —
              // ship as string, parse bridge-side.
              hash: hash === null ? null : hash.toString(),
            });
          } catch (e) {
            deps.post({ type: 'error', error: e instanceof Error ? e.message : String(e) });
          }
          break;
        }

        case 'physics-query': {
          try {
            if (!wasm) {
              deps.post({ type: 'error', error: 'Engine Worker received physics-query before init' });
              return;
            }
            const wireWasm = wasm as unknown as PhysicsWireWasm;
            const results: BatchedPhysicsQueryResult[] = msg.batch.map((item) => ({
              id: item.id,
              response: features.physics2d
                ? servePhysicsQuery(wireWasm, item.query)
                : {
                    ok: false,
                    error: `Physics query failed: loaded WASM build '${loadedBuild}' lacks physics-2d. Pass physics: '2d' to Hyperion.create() (rebuild with: npm --prefix ts run build:wasm:physics).`,
                  },
            }));
            deps.post({ type: 'physics-query-result', results });
          } catch (e) {
            deps.post({ type: 'error', error: e instanceof Error ? e.message : String(e) });
          }
          break;
        }

        case 'loop-config': {
          if (wasm) applyLoopConfig(wasm, msg.config);
          return;
        }

        case 'step-ticks': {
          if (!wasm) return;
          if (transportMode === 'sab' && (!commandBuffer || !ringReader || !commandHeader)) return;
          try {
            let recycledCmdBuf: ArrayBuffer | undefined;
            if (transportMode === 'transferable') {
              if (msg.commandBytes instanceof ArrayBuffer) {
                const len = Math.min(
                  msg.commandBytes.byteLength,
                  msg.commandByteLength ?? msg.commandBytes.byteLength,
                );
                if (len > 0) {
                  wasm.engine_push_commands(new Uint8Array(msg.commandBytes, 0, len));
                }
                recycledCmdBuf = msg.commandBytes;
              }
            } else {
              const { bytes } = ringReader!.extractUnread(msg.head);
              if (bytes.length > 0) {
                wasm.engine_push_commands(bytes);
              }
            }
            const simStart = performance.now();
            wasm.engine_step_ticks?.(msg.ticks);
            const lastSimMs = performance.now() - simStart;
            emitTickOutputs(0, msg.seq, recycledCmdBuf, lastSimMs);
          } catch (e) {
            deps.post({ type: 'error', error: e instanceof Error ? e.message : String(e) });
          }
          break;
        }

        case 'tick': {
          if (!wasm) return;
          if (transportMode === 'sab' && (!commandBuffer || !ringReader || !commandHeader)) return;
          try {
            let recycledCmdBuf: ArrayBuffer | undefined;
            if (transportMode === 'transferable') {
              if (msg.commandBytes instanceof ArrayBuffer) {
                const len = Math.min(
                  msg.commandBytes.byteLength,
                  msg.commandByteLength ?? msg.commandBytes.byteLength,
                );
                if (len > 0) {
                  wasm.engine_push_commands(new Uint8Array(msg.commandBytes, 0, len));
                }
                recycledCmdBuf = msg.commandBytes;
              }
            } else {
              const { bytes } = ringReader!.extractUnread(msg.head);
              if (bytes.length > 0) {
                wasm.engine_push_commands(bytes);
              }
            }
            const simStart = performance.now();
            wasm.engine_update(msg.dt);
            const lastSimMs = performance.now() - simStart;
            emitTickOutputs(msg.dt, msg.seq, recycledCmdBuf, lastSimMs);
          } catch (e) {
            deps.post({ type: 'error', error: e instanceof Error ? e.message : String(e) });
          }
          break;
        }

        case 'compact': {
          if (!wasm) return;
          try {
            if (msg.entityMap) {
              wasm.engine_compact_entity_map?.();
            }
            if (msg.renderState) {
              wasm.engine_compact_render_state?.();
              bufferPool.clear();
            }
            const tickCount = Number(wasm.engine_tick_count());
            const resized = msg.renderState
              ? (sharedWriter?.compact(wasm, tickCount, msg.aggressive === true) ?? null)
              : null;
            if (msg.renderState && renderPort) {
              const liveCount = wasm.engine_gpu_entity_count() >>> 0;
              renderPort.postMessage({
                type: 'compact-shadow',
                liveCount,
                ...(msg.aggressive !== undefined ? { aggressive: msg.aggressive } : {}),
              });
            }
            const hasEntityMapCap = typeof wasm.engine_entity_map_capacity === 'function';
            deps.post({
              type: 'compact-done',
              wasmHeapBytes: wasm.memory.buffer.byteLength,
              ...(hasEntityMapCap ? { entityMapCapacity: wasm.engine_entity_map_capacity!() >>> 0 } : {}),
              ...(resized ? { sharedStateSab: resized.resizedSab, sharedStateCapacity: resized.capacity } : {}),
            });
          } catch (e) {
            deps.post({ type: 'error', error: e instanceof Error ? e.message : String(e) });
          }
          break;
        }

        case 'reset': {
          if (!wasm) {
            deps.post({ type: 'error', error: 'Engine Worker received reset before init' });
            return;
          }
          try {
            if (typeof msg.head === 'number') {
              ringReader?.extractUnread(msg.head);
            }
            const recycledCmdBuf = msg.commandBytes instanceof ArrayBuffer ? msg.commandBytes : undefined;
            wasm.engine_reset?.();
            deltaTracker.reset();
            const tickCount = Number(wasm.engine_tick_count());
            const { renderState, transfer } = captureRenderState(
              wasm,
              bufferPool,
              deltaTracker,
              scatterThreshold,
            );
            const hasEntityMapCap = typeof wasm.engine_entity_map_capacity === 'function';
            const entityMapCapacity = hasEntityMapCap ? (wasm.engine_entity_map_capacity!() >>> 0) : undefined;
            if (renderPort) {
              const resized = sharedWriter?.writeFromWasm(wasm, renderState.kind ?? 'full', tickCount) ?? null;
              renderState.tickCount = tickCount;
              renderPort.postMessage({ renderState }, transfer);
              deps.post({
                type: 'reset-done',
                requestId: msg.requestId,
                wasmHeapBytes: wasm.memory.buffer.byteLength,
                ...(entityMapCapacity !== undefined ? { entityMapCapacity } : {}),
                ...(resized ? { sharedStateSab: resized.resizedSab, sharedStateCapacity: resized.capacity } : {}),
                ...(recycledCmdBuf ? { recycledCommandBuffers: [recycledCmdBuf] } : {}),
              }, recycledCmdBuf ? [recycledCmdBuf] : EMPTY_TRANSFER);
            } else {
              const allTransfer = recycledCmdBuf ? [...transfer, recycledCmdBuf] : transfer;
              deps.post(
                {
                  type: 'reset-done',
                  requestId: msg.requestId,
                  wasmHeapBytes: wasm.memory.buffer.byteLength,
                  ...(entityMapCapacity !== undefined ? { entityMapCapacity } : {}),
                  renderState,
                  ...(recycledCmdBuf ? { recycledCommandBuffers: [recycledCmdBuf] } : {}),
                },
                allTransfer.length > 0 ? allTransfer : EMPTY_TRANSFER,
              );
            }
          } catch (e) {
            deps.post({ type: 'error', error: e instanceof Error ? e.message : String(e) });
          }
          break;
        }

        case 'snapshot-create': {
          if (!wasm) {
            deps.post({ type: 'error', error: 'Engine Worker received snapshot-create before init' });
            return;
          }
          try {
            let snap: Uint8Array | null = null;
            if (typeof wasm.snapshotCreate === 'function') {
              snap = wasm.snapshotCreate();
            } else if (typeof wasm.engine_snapshot_create === 'function' && typeof wasm.engine_snapshot_ptr === 'function') {
              const len = wasm.engine_snapshot_create() >>> 0;
              const ptr = wasm.engine_snapshot_ptr() >>> 0;
              snap = len > 0 ? new Uint8Array(wasm.memory.buffer, ptr, len).slice() : new Uint8Array(0);
            }
            const entityIds = readLiveEntityIds(wasm);
            if (!snap) {
              deps.post({
                type: 'snapshot-create-result',
                requestId: msg.requestId,
                ok: false,
                data: null,
                entityIds,
              });
            } else {
              const copy = new Uint8Array(snap.byteLength);
              copy.set(snap);
              deps.post(
                {
                  type: 'snapshot-create-result',
                  requestId: msg.requestId,
                  ok: true,
                  data: copy.buffer,
                  entityIds,
                },
                [copy.buffer],
              );
            }
          } catch (e) {
            deps.post({ type: 'error', error: e instanceof Error ? e.message : String(e) });
          }
          break;
        }

        case 'snapshot-restore': {
          if (!wasm) {
            deps.post({ type: 'error', error: 'Engine Worker received snapshot-restore before init' });
            return;
          }
          try {
            if (typeof msg.head === 'number') {
              ringReader?.extractUnread(msg.head);
            }
            const recycledCmdBuf = msg.commandBytes instanceof ArrayBuffer ? msg.commandBytes : undefined;
            const bytes = new Uint8Array(msg.data);
            let ok = false;
            if (typeof wasm.snapshotRestore === 'function') {
              ok = wasm.snapshotRestore(bytes);
            } else if (typeof wasm.engine_snapshot_alloc === 'function' && typeof wasm.engine_snapshot_restore === 'function') {
              const len = bytes.byteLength >>> 0;
              const ptr = wasm.engine_snapshot_alloc(len) >>> 0;
              if (len > 0) new Uint8Array(wasm.memory.buffer, ptr, len).set(bytes);
              ok = wasm.engine_snapshot_restore(len) !== 0;
            }
            const entityIds = readLiveEntityIds(wasm);
            const hasEntityMapCap = typeof wasm.engine_entity_map_capacity === 'function';
            const entityMapCapacity = hasEntityMapCap ? (wasm.engine_entity_map_capacity!() >>> 0) : undefined;
            if (!ok) {
              deps.post({
                type: 'snapshot-restore-result',
                requestId: msg.requestId,
                ok: false,
                entityIds,
                wasmHeapBytes: wasm.memory.buffer.byteLength,
                ...(entityMapCapacity !== undefined ? { entityMapCapacity } : {}),
                ...(recycledCmdBuf ? { recycledCommandBuffers: [recycledCmdBuf] } : {}),
              }, recycledCmdBuf ? [recycledCmdBuf] : EMPTY_TRANSFER);
              return;
            }
            deltaTracker.reset();
            const tickCount = Number(wasm.engine_tick_count());
            const { renderState, transfer } = captureRenderState(
              wasm,
              bufferPool,
              deltaTracker,
              scatterThreshold,
            );
            if (renderPort) {
              const resized = sharedWriter?.writeFromWasm(wasm, renderState.kind ?? 'full', tickCount) ?? null;
              renderState.tickCount = tickCount;
              renderPort.postMessage({ renderState }, transfer);
              deps.post({
                type: 'snapshot-restore-result',
                requestId: msg.requestId,
                ok: true,
                entityIds,
                wasmHeapBytes: wasm.memory.buffer.byteLength,
                ...(entityMapCapacity !== undefined ? { entityMapCapacity } : {}),
                ...(resized ? { sharedStateSab: resized.resizedSab, sharedStateCapacity: resized.capacity } : {}),
                ...(recycledCmdBuf ? { recycledCommandBuffers: [recycledCmdBuf] } : {}),
              }, recycledCmdBuf ? [recycledCmdBuf] : EMPTY_TRANSFER);
            } else {
              const allTransfer = recycledCmdBuf ? [...transfer, recycledCmdBuf] : transfer;
              deps.post(
                {
                  type: 'snapshot-restore-result',
                  requestId: msg.requestId,
                  ok: true,
                  entityIds,
                  wasmHeapBytes: wasm.memory.buffer.byteLength,
                  ...(entityMapCapacity !== undefined ? { entityMapCapacity } : {}),
                  renderState,
                  ...(recycledCmdBuf ? { recycledCommandBuffers: [recycledCmdBuf] } : {}),
                },
                allTransfer.length > 0 ? allTransfer : EMPTY_TRANSFER,
              );
            }
          } catch (e) {
            deps.post({ type: 'error', error: e instanceof Error ? e.message : String(e) });
          }
          break;
        }

        case 'replay-commands': {
          if (!wasm) {
            deps.post({ type: 'error', error: 'Engine Worker received replay-commands before init' });
            return;
          }
          try {
            const bytes = new Uint8Array(msg.data);
            if (bytes.byteLength > 0) {
              wasm.engine_push_commands(bytes);
            }
            const ticks = Math.max(0, Math.floor(msg.ticks));
            if (ticks > 0) {
              wasm.engine_step_ticks?.(ticks);
            }
            const entityIds = readLiveEntityIds(wasm);
            const hasEntityMapCap = typeof wasm.engine_entity_map_capacity === 'function';
            const entityMapCapacity = hasEntityMapCap ? (wasm.engine_entity_map_capacity!() >>> 0) : undefined;
            deltaTracker.reset();
            const tickCount = Number(wasm.engine_tick_count());
            const { renderState, transfer } = captureRenderState(
              wasm,
              bufferPool,
              deltaTracker,
              scatterThreshold,
            );
            if (renderPort) {
              const resized = sharedWriter?.writeFromWasm(wasm, renderState.kind ?? 'full', tickCount) ?? null;
              renderState.tickCount = tickCount;
              renderPort.postMessage({ renderState }, transfer);
              deps.post({
                type: 'replay-commands-done',
                requestId: msg.requestId,
                entityIds,
                wasmHeapBytes: wasm.memory.buffer.byteLength,
                ...(entityMapCapacity !== undefined ? { entityMapCapacity } : {}),
                ...(resized ? { sharedStateSab: resized.resizedSab, sharedStateCapacity: resized.capacity } : {}),
              });
            } else {
              deps.post(
                {
                  type: 'replay-commands-done',
                  requestId: msg.requestId,
                  entityIds,
                  wasmHeapBytes: wasm.memory.buffer.byteLength,
                  ...(entityMapCapacity !== undefined ? { entityMapCapacity } : {}),
                  renderState,
                },
                transfer.length > 0 ? transfer : EMPTY_TRANSFER,
              );
            }
          } catch (e) {
            deps.post({ type: 'error', error: e instanceof Error ? e.message : String(e) });
          }
          break;
        }
        case 'debug-get-components': {
          if (!wasm || !features.devTools) {
            deps.post({
              type: 'debug-get-components-result',
              requestId: msg.requestId,
              ok: false,
              data: null,
            });
            break;
          }
          try {
            const helper = (wasm as unknown as {
              debugGetComponents?: (entityId: number, minBytes?: number) => Uint8Array;
            }).debugGetComponents;
            let bytes: Uint8Array | null = null;
            if (typeof helper === 'function') {
              bytes = helper(msg.entityId >>> 0);
            } else if (
              typeof wasm.engine_debug_get_components === 'function' &&
              typeof wasm.engine_cmd_scratch_cap === 'function' &&
              typeof wasm.engine_cmd_scratch_reserve === 'function' &&
              typeof wasm.engine_cmd_scratch_ptr === 'function'
            ) {
              const cap = wasm.engine_cmd_scratch_cap() >>> 0;
              const needed = 4096;
              const ptr = (needed > cap ? wasm.engine_cmd_scratch_reserve(needed) : wasm.engine_cmd_scratch_ptr()) >>> 0;
              const written = wasm.engine_debug_get_components(msg.entityId >>> 0, ptr, Math.max(cap, needed)) >>> 0;
              bytes = written > 0 ? new Uint8Array(wasm.memory.buffer, ptr, written).slice() : new Uint8Array(0);
            }
            if (!bytes) {
              deps.post({
                type: 'debug-get-components-result',
                requestId: msg.requestId,
                ok: false,
                data: null,
              });
            } else {
              const copy = new Uint8Array(bytes.byteLength);
              copy.set(bytes);
              deps.post(
                {
                  type: 'debug-get-components-result',
                  requestId: msg.requestId,
                  ok: true,
                  data: copy.buffer,
                },
                [copy.buffer],
              );
            }
          } catch (e) {
            deps.post({ type: 'error', error: e instanceof Error ? e.message : String(e) });
          }
          break;
        }
      }
  };

  return {
    onMessage(msg: EngineWorkerInMessage): Promise<void> {
      if (msg.type === 'recycle') {
        bufferPool.releaseAll(msg.buffers);
        return Promise.resolve();
      }
      const next = queue.then(() => handleMessage(msg));
      queue = next.catch(() => {});
      return next;
    },
  };
}
