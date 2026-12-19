// Node real-WASM fixture for L2 integration tests across Modes C, B and A.
// Owns the direct Node `.wasm` + JS glue loading path so engine-worker-runtime
// and createDirectBridge run unmodified against compiled `ts/wasm` and `ts/wasm-physics`.
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { vi } from 'vitest';
import { Hyperion } from './hyperion';
import { validateConfig, FIXED_TIMESTEP, type PhysicsConfigOptions } from './types';
import {
  loadEngineGlue,
  type InitializedWasm,
  type WasmBuild,
} from './wasm-loader';
import {
  createEngineWorkerRuntime,
  type EngineWorkerInMessage,
  type EngineWorkerOutMessage,
} from './engine-worker-runtime';
import {
  createDirectBridge,
  createFullIsolationBridge,
  createWorkerBridge,
  type EngineBridge,
  type GPURenderState,
} from './worker-bridge';
import type { WorkerRenderState } from './worker-render-state';

const DEFAULT_REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

export interface FreshnessResult {
  readonly ok: boolean;
  readonly reason: string;
  readonly build: WasmBuild;
  readonly wasmPath: string;
}

export interface GateStatus {
  readonly shouldRun: boolean;
  readonly reason: string;
}

function buildWasmPath(build: WasmBuild, repoRoot = DEFAULT_REPO_ROOT): string {
  if (repoRoot === DEFAULT_REPO_ROOT) {
    // Canonical URL references tracked by wasm-loader.test.ts P9 allowlist.
    const wasmUrl = build === 'physics'
      ? new URL('../wasm-physics/hyperion_core.wasm', import.meta.url)
      : build === 'physics-lite'
        ? new URL('../wasm-physics/lite/hyperion_core.wasm', import.meta.url)
        : build === 'core-dev'
          ? new URL('../wasm-dev/hyperion_core.wasm', import.meta.url)
          : new URL('../wasm/hyperion_core.wasm', import.meta.url);
    return fileURLToPath(wasmUrl);
  }
  const rel = build === 'physics'
    ? 'wasm-physics/hyperion_core.wasm'
    : build === 'physics-lite'
      ? 'wasm-physics/lite/hyperion_core.wasm'
      : build === 'core-dev'
        ? 'wasm-dev/hyperion_core.wasm'
        : 'wasm/hyperion_core.wasm';
  return join(repoRoot, 'ts', rel);
}

function newestRustSourceMtimeMs(repoRoot: string): { mtimeMs: number; newestFile: string } | null {
  const cargoToml = join(repoRoot, 'crates/hyperion-core/Cargo.toml');
  const srcDir = join(repoRoot, 'crates/hyperion-core/src');
  let maxMtime = -1;
  let newestFile = '';

  const visit = (path: string) => {
    if (!existsSync(path)) return;
    const st = statSync(path);
    if (st.isDirectory()) {
      for (const entry of readdirSync(path)) {
        visit(join(path, entry));
      }
      return;
    }
    if ((path.endsWith('.rs') || path.endsWith('Cargo.toml')) && st.mtimeMs > maxMtime) {
      maxMtime = st.mtimeMs;
      newestFile = path.slice(repoRoot.length + 1);
    }
  };

  visit(cargoToml);
  visit(srcDir);
  return maxMtime >= 0 ? { mtimeMs: maxMtime, newestFile } : null;
}

export function checkRealWasmFreshness(build: WasmBuild, repoRoot = DEFAULT_REPO_ROOT): FreshnessResult {
  const wasmPath = buildWasmPath(build, repoRoot);
  const npmScript = build === 'physics'
    ? 'build:wasm:physics'
    : build === 'physics-lite'
      ? 'build:wasm:physics-lite'
      : 'build:wasm';
  const relDir = build === 'physics'
    ? 'wasm-physics'
    : build === 'physics-lite'
      ? 'wasm-physics/lite'
      : 'wasm';
  if (!existsSync(wasmPath)) {
    return {
      ok: false,
      reason: `ts/${relDir} binary is missing; run \`npm --prefix ts run ${npmScript}\``,
      build,
      wasmPath,
    };
  }
  const newest = newestRustSourceMtimeMs(repoRoot);
  if (newest) {
    const wasmMtime = statSync(wasmPath).mtimeMs;
    if (newest.mtimeMs > wasmMtime) {
      return {
        ok: false,
        reason: `ts/${relDir} is older/stale compared to ${newest.newestFile}; run \`npm --prefix ts run ${npmScript}\``,
        build,
        wasmPath,
      };
    }
  }
  return { ok: true, reason: 'fresh', build, wasmPath };
}

export function evaluateRealWasmGate(
  repoRoot = DEFAULT_REPO_ROOT,
  _env: Record<string, string | undefined> = process.env,
): GateStatus {
  const core = checkRealWasmFreshness('core', repoRoot);
  if (!core.ok) return { shouldRun: false, reason: core.reason };
  const physics = checkRealWasmFreshness('physics', repoRoot);
  if (!physics.ok) return { shouldRun: false, reason: physics.reason };
  return { shouldRun: true, reason: 'both real WASM builds are fresh' };
}

export function requireRealWasmOrSkip(
  repoRoot = DEFAULT_REPO_ROOT,
  env: Record<string, string | undefined> = process.env,
): GateStatus {
  const status = evaluateRealWasmGate(repoRoot, env);
  if (!status.shouldRun && env.HYPERION_REQUIRE_REAL_WASM === '1') {
    throw new Error(`HYPERION_REQUIRE_REAL_WASM=1 set, cannot skip real-WASM L2 tests: ${status.reason}`);
  }
  return status;
}

export function realWasmBuildsAvailable(repoRoot = DEFAULT_REPO_ROOT): boolean {
  return evaluateRealWasmGate(repoRoot).shouldRun;
}

/**
 * Node loader matching the P9 `loadEngineGlue` contract: reads `.wasm` directly
 * from `file:` URL, instantiates with zero imports, and returns `{ glue, output }`.
 */
export async function loadNodeRealWasm(
  build: WasmBuild,
  repoRoot = DEFAULT_REPO_ROOT,
): Promise<InitializedWasm> {
  const wasmPath = buildWasmPath(build, repoRoot);
  const wasmUrl = pathToFileURL(wasmPath);
  return loadEngineGlue(build, {
    core: async () => ({ wasmUrl }),
    'core-dev': async () => ({ wasmUrl }),
    physics: async () => ({ wasmUrl }),
    'physics-lite': async () => ({ wasmUrl }),
  });
}

// ── Headless Loopback Workers (real engine-worker-runtime, no self stubbing) ─

class LoopbackPort {
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  peer!: LoopbackPort;

  postMessage(data: unknown, transfer?: Transferable[]): void {
    const abTransfer = Array.isArray(transfer)
      ? transfer.filter((t): t is ArrayBuffer => t instanceof ArrayBuffer)
      : [];
    const cloned = abTransfer.length > 0
      ? structuredClone(data, { transfer: abTransfer })
      : structuredClone(data);
    this.peer.onmessage?.({ data: cloned });
  }
}

class LoopbackMessageChannel {
  readonly port1 = new LoopbackPort();
  readonly port2 = new LoopbackPort();
  constructor() {
    this.port1.peer = this.port2;
    this.port2.peer = this.port1;
  }
}

interface PendingLoopbackWorker {
  flush(): Promise<void>;
}

function createLoopbackGlobals(
  repoRoot: string,
  forwardedRenderStates: WorkerRenderState[],
): { flush: () => Promise<void> } {
  const workers: PendingLoopbackWorker[] = [];

  class LoopbackWorker {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    onmessageerror: ((event: unknown) => void) | null = null;

    private terminated = false;
    private inChain: Promise<void> = Promise.resolve();
    private pendingTimers = new Set<ReturnType<typeof setTimeout>>();
    private activeInbound = 0;
    private readonly isRenderWorker: boolean;
    private readonly runtime: ReturnType<typeof createEngineWorkerRuntime> | null;

    constructor(url: URL) {
      this.isRenderWorker = String(url).includes('render-worker');
      this.runtime = this.isRenderWorker
        ? null
        : createEngineWorkerRuntime({
            loadWasm: (build) => loadNodeRealWasm(build, repoRoot),
            post: (msg: EngineWorkerOutMessage, transfer?: Transferable[]) => {
              if (this.terminated) return;
              const abTransfer = Array.isArray(transfer)
                ? transfer.filter((t): t is ArrayBuffer => t instanceof ArrayBuffer)
                : [];
              const cloned = abTransfer.length > 0
                ? structuredClone(msg, { transfer: abTransfer })
                : structuredClone(msg);
              const timer = setTimeout(() => {
                this.pendingTimers.delete(timer);
                if (!this.terminated) {
                  this.onmessage?.({ data: cloned });
                }
              }, 0);
              this.pendingTimers.add(timer);
            },
          });
      workers.push(this);
    }

    postMessage(msg: unknown, transfer?: unknown): void {
      if (this.terminated) return;
      if (this.isRenderWorker) {
        const data = msg as { type?: string; ecsPort?: LoopbackPort };
        if (data.type === 'prepare') {
          const timer = setTimeout(() => {
            this.pendingTimers.delete(timer);
            if (!this.terminated) {
              this.onmessage?.({ data: { type: 'prepared' } });
            }
          }, 0);
          this.pendingTimers.add(timer);
        } else if (data.type === 'attach-canvas') {
          if (data.ecsPort) {
            data.ecsPort.onmessage = (ev) => {
              const payload = ev.data as { renderState?: WorkerRenderState } | undefined;
              if (payload?.renderState) {
                forwardedRenderStates.push(payload.renderState);
              }
            };
          }
          const timer = setTimeout(() => {
            this.pendingTimers.delete(timer);
            if (!this.terminated) {
              this.onmessage?.({ data: { type: 'ready' } });
            }
          }, 0);
          this.pendingTimers.add(timer);
        }
        return;
      }

      const abTransfer = Array.isArray(transfer)
        ? transfer.filter((t): t is ArrayBuffer => t instanceof ArrayBuffer)
        : [];
      let cloned: EngineWorkerInMessage;
      if (typeof msg === 'object' && msg !== null && 'renderPort' in msg) {
        const { renderPort, ...rest } = msg as Record<string, unknown> & { renderPort: unknown };
        const clonedRest = abTransfer.length > 0
          ? structuredClone(rest, { transfer: abTransfer })
          : structuredClone(rest);
        cloned = { ...clonedRest, renderPort } as EngineWorkerInMessage;
      } else {
        cloned = (abTransfer.length > 0
          ? structuredClone(msg, { transfer: abTransfer })
          : structuredClone(msg)) as EngineWorkerInMessage;
      }

      this.activeInbound++;
      this.inChain = this.inChain
        .then(async () => {
          if (!this.terminated && this.runtime) {
            await this.runtime.onMessage(cloned);
          }
        })
        .catch((err) => {
          if (!this.terminated) {
            this.onerror?.(err);
          }
        })
        .finally(() => {
          this.activeInbound--;
        });
    }

    terminate(): void {
      this.terminated = true;
      for (const timer of this.pendingTimers) clearTimeout(timer);
      this.pendingTimers.clear();
    }

    async flush(): Promise<void> {
      while (!this.terminated && (this.activeInbound > 0 || this.pendingTimers.size > 0)) {
        await this.inChain;
        if (this.pendingTimers.size > 0) {
          await new Promise<void>((r) => setTimeout(r, 0));
        }
      }
    }
  }

  vi.stubGlobal('crossOriginIsolated', true);
  vi.stubGlobal('window', { devicePixelRatio: 1 });
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.stubGlobal('Worker', LoopbackWorker as unknown as typeof Worker);
  vi.stubGlobal('MessageChannel', LoopbackMessageChannel as unknown as typeof MessageChannel);

  return {
    async flush() {
      // Drain microtasks (e.g. queryBatcher) before flushing worker queues/timers.
      await Promise.resolve();
      await Promise.resolve();
      let more = true;
      while (more) {
        more = false;
        await Promise.all(workers.map((w) => w.flush()));
        // Re-check once after microtasks run on delivered replies
        await Promise.resolve();
        for (const w of workers) {
          if ((w as unknown as { activeInbound: number; pendingTimers: Set<unknown> }).activeInbound > 0
            || (w as unknown as { pendingTimers: Set<unknown> }).pendingTimers.size > 0) {
            more = true;
          }
        }
      }
    },
  };
}

const trackedEngines: Hyperion[] = [];

export function destroyTrackedEngines(): void {
  for (const engine of trackedEngines.splice(0)) {
    engine.destroy();
  }
  vi.unstubAllGlobals();
}

export async function createHeadlessRealEngine(opts: {
  mode: 'C' | 'B' | 'A';
  physics?: false | 'lite' | '2d';
  physicsConfig?: PhysicsConfigOptions;
  repoRoot?: string;
}): Promise<{ engine: Hyperion; advance: () => Promise<void>; forwardedRenderStates: WorkerRenderState[] }> {
  const repoRoot = opts.repoRoot ?? DEFAULT_REPO_ROOT;
  const build: WasmBuild = opts.physics === '2d' ? 'physics' : opts.physics === 'lite' ? 'physics-lite' : 'core';
  const canvas = {
    clientWidth: 800,
    clientHeight: 600,
    width: 800,
    height: 600,
    transferControlToOffscreen: () => ({ width: 800, height: 600 }),
  } as unknown as HTMLCanvasElement;

  const resolved = validateConfig({
    canvas,
    preferredMode: opts.mode,
    physics: opts.physics ?? false,
    physicsConfig: opts.physicsConfig,
  });

  const forwardedRenderStates: WorkerRenderState[] = [];
  const loopback = createLoopbackGlobals(repoRoot, forwardedRenderStates);
  const bridgeOptions = {
    build,
    physicsConfig: resolved.physicsConfig,
    commandBufferSize: resolved.commandBufferSize,
    backpressure: resolved.backpressure,
    onOverflow: resolved.onOverflow,
    loopConfig: {
      fixedTimestep: resolved.fixedTimestep,
      maxSubSteps: resolved.maxSubSteps,
      timeScale: resolved.timeScale,
      interpolation: resolved.interpolation,
    },
  };

  let bridge: EngineBridge;
  if (opts.mode === 'C') {
    bridge = await createDirectBridge(() => loadNodeRealWasm(build, repoRoot), bridgeOptions);
  } else if (opts.mode === 'B') {
    bridge = createWorkerBridge(bridgeOptions);
  } else {
    bridge = createFullIsolationBridge(canvas, { ...bridgeOptions, scatterThreshold: resolved.scatterThreshold });
  }

  try {
    await bridge.ready();
  } catch (err) {
    bridge.destroy();
    throw err;
  }

  const engine = Hyperion.fromParts(resolved, bridge, null);
  trackedEngines.push(engine);
  engine.start();

  let nowMs = 0;
  const advance = async () => {
    const loop = (engine as unknown as { loop: { frame(now: number): void } }).loop;
    loop.frame(nowMs);
    nowMs += FIXED_TIMESTEP * 1000;
    if (opts.mode !== 'C') {
      await loopback.flush();
    }
  };

  return { engine, advance, forwardedRenderStates };
}

export interface ParitySoASnapshot {
  readonly entityCount: number;
  readonly transforms: ArrayBuffer;
  readonly bounds: ArrayBuffer;
  readonly renderMeta: ArrayBuffer;
  readonly texIndices: ArrayBuffer;
  readonly primParams: ArrayBuffer;
  readonly entityIds: ArrayBuffer;
}

export async function runRawCommandParity(
  build: WasmBuild,
  repoRoot = DEFAULT_REPO_ROOT,
): Promise<ParitySoASnapshot> {
  vi.stubGlobal('crossOriginIsolated', true);
  const bridge = await createDirectBridge(() => loadNodeRealWasm(build, repoRoot), { build });
  try {
    await bridge.ready();
    const cb = bridge.commandBuffer;
    cb.spawnEntity(1, true);
    cb.setPosition(1, 3.5, -2.25, 0);
    cb.setRotation2D(1, 0.5);
    cb.setScale(1, 2, 3, 1);
    cb.setTextureLayer(1, 4);
    cb.spawnEntity(2, false);
    cb.setPosition(2, -1, 4, 2);
    for (let i = 0; i < 4; i++) {
      bridge.tick(1 / 60);
    }
    const rs: GPURenderState | null = bridge.latestRenderState;
    if (!rs) throw new Error(`Missing latestRenderState for build '${build}'`);
    return {
      entityCount: rs.entityCount,
      transforms: rs.transforms.slice().buffer,
      bounds: rs.bounds.slice().buffer,
      renderMeta: rs.renderMeta.slice().buffer,
      texIndices: rs.texIndices.slice().buffer,
      primParams: rs.primParams.slice().buffer,
      entityIds: rs.entityIds.slice().buffer,
    };
  } finally {
    bridge.destroy();
  }
}
