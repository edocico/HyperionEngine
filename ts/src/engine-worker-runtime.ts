import { ArrayBufferPool } from './buffer-pool';
import { extractUnread, HEARTBEAT_W1_OFFSET } from './ring-buffer';
import type { ResolvedPhysicsConfig } from './types';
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
      readonly commandBuffer: SharedArrayBuffer;
      readonly build?: WasmBuild;
      readonly physicsConfig?: ResolvedPhysicsConfig;
      readonly scatterThreshold?: number;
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
    }
  | {
      readonly type: 'physics-query';
      readonly batch: readonly BatchedPhysicsQuery[];
    }
  | {
      readonly type: 'state-hash';
      readonly requestId: number;
    };

/** Canonical outbound messages posted by the Engine Worker runtime (P12). */
export type EngineWorkerOutMessage =
  | {
      readonly type: 'ready';
      readonly features: WasmFeatures;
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
      readonly wasmHeapBytes?: number;
      readonly renderState: WorkerRenderState;
      /**
       * Main-thread-only physics frame shipped BESIDE `renderState` (never inside
       * it, so Mode A's render-worker forward never touches frame buffers).
       */
      readonly physics?: PhysicsFrame;
    }
  | {
      readonly type: 'physics-query-result';
      readonly results: readonly BatchedPhysicsQueryResult[];
    }
  | {
      readonly type: 'state-hash-result';
      readonly requestId: number;
      readonly hash: string | null;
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
  let commandBuffer: SharedArrayBuffer | null = null;
  let scatterThreshold = 0.3;
  const bufferPool = new ArrayBufferPool();
  const deltaTracker = createWorkerRenderStateDeltaTracker();
  let queue: Promise<void> = Promise.resolve();

  const handleMessage = async (msg: EngineWorkerInMessage): Promise<void> => {
      switch (msg.type) {
        case 'init': {
          const build: WasmBuild = msg.build ?? 'core';
          loadedBuild = build;
          try {
            const { glue } = await loadWasm(build);
            const detected = featuresOf(glue);
            if (build === 'physics' && !detected.physics2d) {
              throw new WasmBuildError({
                build: 'physics',
                reason: 'missing-feature',
                specifier: BUILD_META.physics.specifier,
                npmScript: BUILD_META.physics.npmScript,
              });
            }
            const instance = glue as unknown as PhysicsWasmEngine;

            instance.engine_init();
            if (detected.physics2d && msg.physicsConfig) {
              const { gravity, unitsPerMeter } = msg.physicsConfig;
              const ok = instance.engine_physics_configure?.(gravity.x, gravity.y, unitsPerMeter);
              if (ok === false || (ok as unknown) === 0) {
                throw new Error('Invalid physicsConfig: engine_physics_configure rejected configuration');
              }
            }

            wasm = instance;
            features = detected;
            commandBuffer = msg.commandBuffer;
            scatterThreshold = msg.scatterThreshold ?? 0.3;
            deltaTracker.reset();
            bufferPool.clear();
            deps.post({ type: 'ready', features });
          } catch (e) {
            wasm = null;
            features = EMPTY_WASM_FEATURES;
            commandBuffer = null;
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

        case 'tick': {
          if (!wasm || !commandBuffer) return;
          try {
            const { bytes } = extractUnread(commandBuffer, msg.head);
            if (bytes.length > 0) {
              wasm.engine_push_commands(bytes);
            }
            wasm.engine_update(msg.dt);

            // Increment heartbeat for supervisor monitoring
            const header = new Int32Array(commandBuffer, 0, 8);
            Atomics.add(header, HEARTBEAT_W1_OFFSET, 1);

            const tickCount = Number(wasm.engine_tick_count());
            // One message per tick, empty world included (its renderState carries
            // no arrays and transfers nothing): see worker-render-state.ts.
            const { renderState, transfer } = captureRenderState(
              wasm,
              bufferPool,
              deltaTracker,
              scatterThreshold,
            );
            const allTransfer: Transferable[] = [...transfer];
            let physics: PhysicsFrame | undefined;
            if (features.physics2d) {
              const captured = capturePhysicsFrame(wasm as unknown as PhysicsWireWasm);
              if (!isPhysicsFrameEmpty(captured)) {
                physics = captured;
                allTransfer.push(...physicsFrameTransferables(captured));
              }
            }

            deps.post(
              physics
                ? { type: 'tick-done', dt: msg.dt, seq: msg.seq, tickCount, wasmHeapBytes: wasm.memory.buffer.byteLength, renderState, physics }
                : { type: 'tick-done', dt: msg.dt, seq: msg.seq, tickCount, wasmHeapBytes: wasm.memory.buffer.byteLength, renderState },
              allTransfer,
            );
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
