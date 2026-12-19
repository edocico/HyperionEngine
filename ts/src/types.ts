import type { BackpressureMode } from './backpressure';
import type { UvRect } from './sprite-atlas';
import type { SpatialConfig } from './audio-types';
export type { SpatialConfig } from './audio-types';
import {
  DEFAULT_PHYSICS_GRAVITY_X,
  DEFAULT_PHYSICS_GRAVITY_Y,
  DEFAULT_PHYSICS_UNITS_PER_METER,
  FIXED_TIMESTEP,
  MAX_EXTERNAL_ID,
  MAX_GPU_ENTITIES,
  RING_DEFAULT_CAPACITY,
  RING_MIN_CAPACITY,
} from './protocol.generated';

export { MAX_EXTERNAL_ID, MAX_GPU_ENTITIES, FIXED_TIMESTEP };

declare const TEXTURE_HANDLE_BRAND: unique symbol;

/** Opaque branded texture handle returned by engine.loadTexture(). */
export type TextureHandle = number & { readonly [TEXTURE_HANDLE_BRAND]: 'TextureHandle' };

/** Address mode along an axis for sampled textures (`clamp`, `clamp-to-edge`, `repeat`, `mirror`, `mirror-repeat`). */
export type TextureAddressMode = 'clamp' | 'clamp-to-edge' | 'repeat' | 'mirror' | 'mirror-repeat';

/** Color space interpretation for texture sampling and premultiplication (`srgb` default, `linear` for raw data). */
export type TextureColorSpace = 'srgb' | 'linear';

/** Pixel payload accepted by {@link Hyperion.updateTexture} / {@link TextureManager.updateTexture}. */
export type DynamicTextureSource =
  | ImageBitmap
  | ImageData
  | HTMLCanvasElement
  | OffscreenCanvas
  | HTMLVideoElement
  | VideoFrame
  | Uint8Array
  | Uint8ClampedArray;

/** Sub-rectangle region for partial {@link updateTexture} writes. */
export interface TextureRegion {
  readonly x?: number;
  readonly y?: number;
  readonly width?: number;
  readonly height?: number;
}

/** Options for {@link Hyperion.loadTexture}, {@link TextureManager.loadTexture}, and {@link createDynamicTexture}. */
export interface LoadTextureOptions {
  /** Force allocation into a specific tier (`0..3`). */
  tier?: number;
  /** Sampling filter mode selected in the shader (`texSampler` vs `texSamplerNearest`). Default `'linear'`. */
  filter?: 'linear' | 'nearest';
  /** Preserve original aspect ratio inside the tier without stretching to a square. Default `false`. */
  preserveAspect?: boolean;
  /** Opt-in GPU mipmap generation (for uncompressed primary/overflow/standalone textures). Default `false`. */
  mipmaps?: boolean;
  /** Horizontal texture wrap mode (`'clamp'` default). */
  addressModeU?: TextureAddressMode;
  /** Vertical texture wrap mode (`'clamp'` default). */
  addressModeV?: TextureAddressMode;
  /** Enable anisotropic filtering (16× when `true` or numeric > 1). Default `false`. */
  anisotropy?: boolean | number;
  /** Color space of stored texels (`'srgb'` hardware decode by default, `'linear'` for data maps). */
  colorSpace?: TextureColorSpace;
}

/** Metadata tracked per loaded texture handle. */
export interface TextureInfo {
  readonly width: number;
  readonly height: number;
  readonly tier: number;
  readonly layer: number;
  readonly overflow: boolean;
  readonly nearest: boolean;
  readonly generation: number;
  readonly uvRect: UvRect;
  readonly mipCount: number;
}

/** One tile of a {@link TiledTexture}. */
export interface TiledTextureTile {
  readonly handle: TextureHandle;
  readonly col: number;
  readonly row: number;
  readonly width: number;
  readonly height: number;
  readonly uvRect: UvRect;
}

/** Large image automatically partitioned into Tier 3 (512 px) tiles. */
export interface TiledTexture {
  readonly width: number;
  readonly height: number;
  readonly cols: number;
  readonly rows: number;
  readonly tileSize: number;
  readonly tiles: readonly TiledTextureTile[];
  unload(): void;
}

/** Standalone 2D GPU texture bypassing the 512 px tier cap. */
export interface StandaloneTexture {
  readonly texture: GPUTexture;
  readonly view: GPUTextureView;
  readonly width: number;
  readonly height: number;
  readonly mipCount: number;
  readonly handle: TextureHandle;
  destroy(): void;
}

/** Supported display-space tonemapping curves in {@link FinalCompositePass}. */
export type TonemapMode = 'none' | 'pbr-neutral' | 'aces';

/** Options for {@link Hyperion.enablePostProcessing}. */
export interface PostProcessingOptions {
  /** Toggle FXAA edge anti-aliasing. Default `true` (disable for crisp pixel art/UI). */
  fxaa?: boolean;
  /** Display-space tonemap curve applied before FXAA. Default `'none'`. */
  tonemapping?: TonemapMode;
}

/** Map a {@link TonemapMode} string to its WGSL uniform enum index (`0|1|2`). */
export function tonemapModeToIndex(mode: TonemapMode): number {
  switch (mode) {
    case 'pbr-neutral':
      return 1;
    case 'aces':
      return 2;
    case 'none':
    default:
      return 0;
  }
}

/** Pre-compressed KTX2 variant URLs keyed by GPU format target. */
export interface KTX2Variants {
  bc7?: string;
  astc?: string;
  etc2?: string;
  rgba8?: string;
  fallback?: string;
}

/** Machine-readable reason why WebGPU initialization failed. */
export type WebGpuUnavailableReason =
  | 'unsupported'
  | 'adapter-unavailable'
  | 'context-failed'
  | 'canvas-already-transferred';

const WEBGPU_UNAVAILABLE_MESSAGES: Record<WebGpuUnavailableReason, string> = {
  unsupported:
    'WebGPU is not supported in this environment (navigator.gpu is unavailable). Pass { headless: true } for simulation-only execution.',
  'adapter-unavailable':
    'No WebGPU adapter or device could be acquired. Pass { headless: true } for simulation-only execution.',
  'context-failed':
    'Failed to acquire or configure a WebGPU canvas context.',
  'canvas-already-transferred':
    'Canvas control has already been transferred to an OffscreenCanvas (for example during a React StrictMode double mount).',
};

/**
 * Thrown by `Hyperion.create()` when WebGPU rendering cannot be initialized
 * and `{ headless: true }` was not explicitly requested (Decision 5A).
 */
export class WebGpuUnavailableError extends Error {
  readonly reason: WebGpuUnavailableReason;

  constructor(
    reason: WebGpuUnavailableReason,
    message: string = WEBGPU_UNAVAILABLE_MESSAGES[reason],
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'WebGpuUnavailableError';
    this.reason = reason;
  }
}

/** Frame execution scheduling mode for rendering. */
export type RenderMode = 'continuous' | 'on-demand';

/** External entity ID reuse policy for `EntityIdAllocator`. */
export type EntityIdReusePolicy = 'fresh-first' | 'eager';

/** Texture asset URL metadata stored alongside a `HyperionSnapshot`. */
export interface SnapshotTextureRecord {
  readonly url: string;
  readonly opts?: LoadTextureOptions;
}

/** Portable engine snapshot combining WASM binary state, asset URLs, live IDs, and loop timing config. */
export interface HyperionSnapshot {
  readonly version: 1;
  readonly wasmBytes: Uint8Array;
  readonly textures: Readonly<Record<number, SnapshotTextureRecord>>;
  readonly entityIds: readonly number[];
  readonly loopConfig: LoopConfigUpdate;
}

/** Encode a `HyperionSnapshot` into standalone binary bytes (`"HYPS"` v1). */
export function serializeSnapshot(snapshot: HyperionSnapshot): Uint8Array {
  const metaJson = JSON.stringify({
    textures: snapshot.textures,
    entityIds: snapshot.entityIds,
    loopConfig: snapshot.loopConfig,
  });
  const metaBytes = new TextEncoder().encode(metaJson);
  const wasmBytes = snapshot.wasmBytes;
  const total = 12 + metaBytes.byteLength + 4 + wasmBytes.byteLength;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  out[0] = 0x48; // 'H'
  out[1] = 0x59; // 'Y'
  out[2] = 0x50; // 'P'
  out[3] = 0x53; // 'S'
  view.setUint32(4, snapshot.version, true);
  view.setUint32(8, metaBytes.byteLength, true);
  out.set(metaBytes, 12);
  view.setUint32(12 + metaBytes.byteLength, wasmBytes.byteLength, true);
  out.set(wasmBytes, 16 + metaBytes.byteLength);
  return out;
}

/** Decode binary `"HYPS"` v1 bytes back into a `HyperionSnapshot`. */
export function deserializeSnapshot(bytes: Uint8Array): HyperionSnapshot {
  if (
    bytes.byteLength < 16
    || bytes[0] !== 0x48
    || bytes[1] !== 0x59
    || bytes[2] !== 0x50
    || bytes[3] !== 0x53
  ) {
    throw new Error('Invalid Hyperion snapshot: missing HYPS header');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint32(4, true);
  if (version !== 1) {
    throw new Error(`Unsupported Hyperion snapshot version: ${version}`);
  }
  const metaLen = view.getUint32(8, true);
  const wasmLenOff = 12 + metaLen;
  if (wasmLenOff + 4 > bytes.byteLength) {
    throw new Error('Corrupt Hyperion snapshot: metadata length out of bounds');
  }
  const wasmLen = view.getUint32(wasmLenOff, true);
  if (wasmLenOff + 4 + wasmLen > bytes.byteLength) {
    throw new Error('Corrupt Hyperion snapshot: payload length out of bounds');
  }
  const meta = JSON.parse(new TextDecoder().decode(bytes.subarray(12, wasmLenOff))) as {
    textures?: Record<number, SnapshotTextureRecord>;
    entityIds?: number[];
    loopConfig?: LoopConfigUpdate;
  };
  return {
    version: 1,
    wasmBytes: bytes.slice(wasmLenOff + 4, wasmLenOff + 4 + wasmLen),
    textures: meta.textures ?? {},
    entityIds: Array.isArray(meta.entityIds) ? meta.entityIds : [],
    loopConfig: meta.loopConfig ?? {},
  };
}

/** Partial runtime loop/timing parameters forwarded to WASM/workers. */
export interface LoopConfigUpdate {
  readonly fixedTimestep?: number;
  readonly maxSubSteps?: number;
  readonly timeScale?: number;
  readonly interpolation?: boolean;
}

/** Preferred Worker command transport mode (`'auto'` uses SAB when isolated, else `'transferable'`). */
export type WorkerTransport = 'auto' | 'sab' | 'transferable';

/** Active command transport backing the engine bridge. */
export type ActiveTransport = 'sab' | 'transferable' | 'direct';

/** Configuration for Hyperion.create(). */
export interface HyperionConfig {
  canvas: HTMLCanvasElement;
  maxEntities?: number;
  commandBufferSize?: number;
  backpressure?: BackpressureMode;
  preferredMode?: 'auto' | 'A' | 'B' | 'C';
  /** Preferred Worker transport (`'auto'`, `'sab'`, or `'transferable'` for non-COOP/COEP environments). */
  workerTransport?: WorkerTransport;
  onModeChange?: (from: string, to: string, reason: string) => void;
  /** Called on any flush that overflows the ring buffer, with `droppedCount + pendingCount`. */
  onOverflow?: (count: number) => void;
  onDeviceLost?: (reason: string) => void;
  /** Called when an uncaught error is thrown inside the per-frame tick. */
  onError?: (err: unknown) => void;
  /** Called if Worker 1 (ECS) or Worker 2 (Render) misses `maxMissedBeats` expected heartbeats. */
  onWorkerTimeout?: (workerId: 1 | 2) => void;
  /** Enable automatic worker restart/degradation A -> B -> C on runtime faults (default `true`, C9.2). */
  workerRecovery?: boolean;
  /** Maximum in-mode worker restart attempts before degrading to the next mode (default `1`, C9.2). */
  maxWorkerRestarts?: number;
  /** Supervisor heartbeat check interval in ms (default `1000`, C9.2). */
  supervisorCheckIntervalMs?: number;
  /** Consecutive missed expected heartbeats before triggering recovery (default `3`, C9.2). */
  supervisorMaxMissedBeats?: number;
  /** Periodic automatic snapshot checkpoint interval in ticks (`0` disables, default `120`, C9.2). */
  snapshotCheckpointIntervalTicks?: number;
  /** Fired whenever a worker runtime fault is detected (C9.2). */
  onWorkerError?: (event: import('./resilience').WorkerErrorEvent) => void;
  /** Fired after a worker restart or mode degradation completes (C9.2). */
  onWorkerRecovered?: (event: import('./resilience').WorkerRecoveredEvent) => void;
  /** Enable automatic transparent `device.lost` recovery (default `true`, C9.3). */
  deviceLostRecovery?: boolean;
  /** Maximum GPU device recovery attempts (default `3`, C9.3). */
  maxDeviceRecoveryAttempts?: number;
  /** Linear backoff base delay in ms between GPU recovery attempts (default `150`, C9.3). */
  deviceRecoveryDelayMs?: number;
  /** Fired after `device.lost` recovery succeeds or exhausts attempts (C9.3). */
  onDeviceRecovered?: (event: import('./resilience').DeviceRecoveredEvent) => void;
  /** WebGPU adapter power preference (`'low-power'` or `'high-performance'`). */
  powerPreference?: GPUPowerPreference;
  /** Dirty ratio threshold for scatter upload vs full upload. Default 0.3 */
  scatterThreshold?: number;
  /** Maximum unacknowledged worker ticks in flight in Modes A and B. Default 2. */
  maxInFlightTicks?: number;
  /** Fixed simulation timestep in seconds (`0` enables variable-dt). Default `1/60`. */
  fixedTimestep?: number;
  /** Spiral-of-death cap: maximum fixed sub-steps executed per frame. Default `10`. */
  maxSubSteps?: number;
  /** Simulation time multiplier (`>= 0`). Default `1.0`. */
  timeScale?: number;
  /** Enable sub-tick render transform interpolation (`>60 Hz` smoothing). Default `true`. */
  interpolation?: boolean;
  /** Maximum frame delta time passed to the loop (clamps tab-switch spikes). Default `0.1`. */
  maxDeltaTime?: number;
  /** Render scheduling mode: `'continuous'` (RAF loop) or `'on-demand'` (explicit requestRender). Default `'continuous'`. */
  renderMode?: RenderMode;
  /** External entity ID reuse policy (`'fresh-first'` default or `'eager'`). */
  entityIdReusePolicy?: EntityIdReusePolicy;
  /**
   * The physics world's scale and gravity. Default: y-up at one world unit
   * per meter, gravity (0, -9.81). `validateConfig` fills the defaults and
   * validates it, in every build.
   */
  physicsConfig?: PhysicsConfigOptions;
  /** Which WASM build to load: `false` (core, default), `'lite'` (`ts/wasm-physics/lite`), or `'2d'` (`ts/wasm-physics`). */
  physics?: false | 'lite' | '2d';
  /** Load the optional `core-dev` WASM build (`--features dev-tools`) for real TLV ECS inspection (C10.2). */
  devToolsWasm?: boolean;
  /**
   * Opt in to simulation-only execution without a WebGPU renderer
   * (`engine.hasRenderer === false`). Default `false`.
   */
  headless?: boolean;
  /** Spatial audio configuration forwarded to `AudioManager`. */
  spatialConfig?: Partial<SpatialConfig>;
  /** WebGPU swapchain canvas alpha compositing mode (`'opaque'` default or `'premultiplied'` for transparent overlays, C4.2). */
  alphaMode?: CanvasAlphaMode;
  /** Default linear clear color `[r, g, b, a]` used for `scene-hdr` (C4.2). */
  clearColor?: readonly [number, number, number, number];
  /** Optional scene MSAA sample count (`1` default or `4`, C4.3). */
  msaa?: 1 | 4;
  /** Automatically observe canvas element resizes with `ResizeObserver` and invoke `engine.resize()` (C4.4). */
  autoResize?: boolean;
  /** Plugins installed automatically at the end of `Hyperion.create()` (C4.5). */
  plugins?: readonly import('./plugin').HyperionPlugin[];
}

/** The physics world's scale and gravity, both optional (`physicsConfig`). */
export interface PhysicsConfigOptions {
  /**
   * World units per meter: Rapier's `length_unit`, which scales its
   * tolerances and its sleep threshold. Default 1, the unit world of the
   * default camera (20 units tall); a pixel world passes 100. A finite number
   * above 0.
   */
  unitsPerMeter?: number;
  /**
   * Gravity in world units per second squared. Default (0, -9.81 ×
   * unitsPerMeter): y-up, standard gravity at the world's scale. Finite.
   */
  gravity?: { x: number; y: number };
}

/** `physicsConfig` with its defaults filled in. */
export interface ResolvedPhysicsConfig {
  unitsPerMeter: number;
  gravity: { x: number; y: number };
}

/** Resolved config with all defaults applied. */
export interface ResolvedConfig {
  canvas: HTMLCanvasElement;
  maxEntities: number;
  commandBufferSize: number;
  backpressure: BackpressureMode;
  preferredMode: 'auto' | 'A' | 'B' | 'C';
  workerTransport?: WorkerTransport;
  onModeChange?: (from: string, to: string, reason: string) => void;
  onOverflow?: (count: number) => void;
  onDeviceLost?: (reason: string) => void;
  onError?: (err: unknown) => void;
  onWorkerTimeout?: (workerId: 1 | 2) => void;
  workerRecovery: boolean;
  maxWorkerRestarts: number;
  supervisorCheckIntervalMs?: number;
  supervisorMaxMissedBeats?: number;
  snapshotCheckpointIntervalTicks: number;
  onWorkerError?: (event: import('./resilience').WorkerErrorEvent) => void;
  onWorkerRecovered?: (event: import('./resilience').WorkerRecoveredEvent) => void;
  deviceLostRecovery: boolean;
  maxDeviceRecoveryAttempts: number;
  deviceRecoveryDelayMs?: number;
  onDeviceRecovered?: (event: import('./resilience').DeviceRecoveredEvent) => void;
  powerPreference?: GPUPowerPreference;
  scatterThreshold: number;
  maxInFlightTicks?: number;
  fixedTimestep?: number;
  maxSubSteps?: number;
  timeScale?: number;
  interpolation?: boolean;
  maxDeltaTime?: number;
  renderMode?: RenderMode;
  entityIdReusePolicy?: EntityIdReusePolicy;
  physicsConfig: ResolvedPhysicsConfig;
  physics: false | 'lite' | '2d';
  devToolsWasm?: boolean;
  headless: boolean;
  spatialConfig?: Partial<SpatialConfig>;
  alphaMode?: CanvasAlphaMode;
  clearColor?: readonly [number, number, number, number];
  msaa?: 1 | 4;
  autoResize?: boolean;
  plugins?: readonly import('./plugin').HyperionPlugin[];
}

/** Live engine statistics. */
export interface HyperionStats {
  fps: number;
  entityCount: number;
  mode: string;
  tickCount: number;
  overflowCount: number;
  rejectedCommands: number;
  droppedCommandBytes: number;
  frameDt: number;
  frameTimeAvg: number;
  frameTimeMax: number;
}

/** Memory statistics (subset of stats). */
export interface MemoryStats {
  wasmHeapBytes: number;
  gpuBufferBytes: number;
  gpuTextureBytes: number;
  entityMapUtilization: number;
  entityMapCapacity: number;
  tierUtilization: number[];
}

/**
 * Largest external entity id and GPU row capacity are defined in `protocol/protocol.json`
 * and re-exported above from `protocol.generated.ts`.
 */

/** Options of `engine.spawn()`, `engine.raw.spawn()` and a prefab template. */
export interface SpawnOptions {
  /**
   * `'2d'` (the default, Decision 1): the compact Transform2D archetype
   * (x, y, angle, sx, sy — 20 bytes of ECS component, against 40), drawn at
   * z = -depth (`handle.depth()`, 0 by default). Pass `{ mode: '3d' }` for the
   * 3D Position + Rotation + Scale archetype (`position()` z, `sz`, `vz`, tilted
   * quaternions).
   * What only 3D has — a z, `sz`, `vz`, a quaternion tilted off the Z axis —
   * is ignored on 2D entities; an `EntityHandle` says so once, in dev builds
   * (the raw API does not check).
   */
  mode?: '2d' | '3d';
}

/** Whether `options` asks for a 2D entity. Throws on an unknown mode. Defaults to `'2d'` (Decision 1). */
export function spawnIs2D(options?: SpawnOptions): boolean {
  const mode = options?.mode ?? '2d';
  if (mode !== '2d' && mode !== '3d') throw new Error(`Unknown spawn mode '${String(mode)}': use '2d' or '3d'`);
  return mode === '2d';
}

/** Compaction options for engine.compact(). */
export interface CompactOptions {
  entityMap?: boolean;
  textures?: boolean;
  renderState?: boolean;
  aggressive?: boolean;
}

export function validateConfig(config: HyperionConfig): ResolvedConfig {
  if (!config.canvas) {
    throw new Error('canvas is required');
  }
  const maxEntities = config.maxEntities ?? MAX_GPU_ENTITIES;
  if (!Number.isInteger(maxEntities) || maxEntities <= 0) {
    throw new Error('maxEntities must be a positive integer');
  }
  if (maxEntities > MAX_GPU_ENTITIES) {
    throw new Error(`maxEntities (${maxEntities}) exceeds MAX_GPU_ENTITIES (${MAX_GPU_ENTITIES}): the GPU buffers hold that many rows`);
  }
  const commandBufferSize = config.commandBufferSize ?? RING_DEFAULT_CAPACITY;
  if (!Number.isInteger(commandBufferSize) || commandBufferSize < RING_MIN_CAPACITY || commandBufferSize % 4 !== 0) {
    throw new Error(
      `commandBufferSize must be an integer >= ${RING_MIN_CAPACITY} and a multiple of 4, got ${String(commandBufferSize)}`,
    );
  }
  const backpressure = config.backpressure ?? 'retry-queue';
  if (backpressure !== 'retry-queue' && backpressure !== 'drop') {
    throw new Error(`Invalid backpressure mode '${String(backpressure)}': expected 'retry-queue' or 'drop'`);
  }
  const preferredMode = config.preferredMode ?? 'auto';
  if (preferredMode !== 'auto' && preferredMode !== 'A' && preferredMode !== 'B' && preferredMode !== 'C') {
    throw new Error(`Invalid preferredMode '${String(preferredMode)}': expected 'auto', 'A', 'B', or 'C'`);
  }
  const scatterThreshold = config.scatterThreshold ?? 0.3;
  if (!Number.isFinite(scatterThreshold) || scatterThreshold < 0 || scatterThreshold > 1) {
    throw new Error(`scatterThreshold must be a finite number in [0, 1], got ${String(scatterThreshold)}`);
  }
  const maxInFlightTicks = config.maxInFlightTicks ?? 2;
  if (!Number.isInteger(maxInFlightTicks) || maxInFlightTicks < 1) {
    throw new Error(`maxInFlightTicks must be a positive integer >= 1, got ${String(maxInFlightTicks)}`);
  }
  const fixedTimestep = config.fixedTimestep ?? FIXED_TIMESTEP;
  if (!Number.isFinite(fixedTimestep) || fixedTimestep < 0) {
    throw new Error(`fixedTimestep must be a finite number >= 0, got ${String(fixedTimestep)}`);
  }
  const maxSubSteps = config.maxSubSteps ?? 10;
  if (!Number.isInteger(maxSubSteps) || maxSubSteps < 1) {
    throw new Error(`maxSubSteps must be a positive integer >= 1, got ${String(maxSubSteps)}`);
  }
  const timeScale = config.timeScale ?? 1.0;
  if (!Number.isFinite(timeScale) || timeScale < 0) {
    throw new Error(`timeScale must be a finite number >= 0, got ${String(timeScale)}`);
  }
  const interpolation = config.interpolation ?? true;
  if (typeof interpolation !== 'boolean') {
    throw new Error(`interpolation must be a boolean, got ${String(interpolation)}`);
  }
  const maxDeltaTime = config.maxDeltaTime ?? 0.1;
  if (!Number.isFinite(maxDeltaTime) || maxDeltaTime <= 0) {
    throw new Error(`maxDeltaTime must be a finite number > 0, got ${String(maxDeltaTime)}`);
  }
  const renderMode = config.renderMode ?? 'continuous';
  if (renderMode !== 'continuous' && renderMode !== 'on-demand') {
    throw new Error(`Invalid renderMode '${String(renderMode)}': expected 'continuous' or 'on-demand'`);
  }
  const entityIdReusePolicy = config.entityIdReusePolicy ?? 'fresh-first';
  if (entityIdReusePolicy !== 'fresh-first' && entityIdReusePolicy !== 'eager') {
    throw new Error(`Invalid entityIdReusePolicy '${String(entityIdReusePolicy)}': expected 'fresh-first' or 'eager'`);
  }
  const physics = config.physics === undefined ? false : config.physics;
  if (physics !== false && physics !== 'lite' && physics !== '2d') {
    throw new Error(`Invalid physics option '${String(physics)}': expected false, 'lite', or '2d'`);
  }
  const powerPreference = config.powerPreference;
  if (
    powerPreference !== undefined
    && powerPreference !== 'low-power'
    && powerPreference !== 'high-performance'
  ) {
    throw new Error(
      `Invalid powerPreference '${String(powerPreference)}': expected 'low-power' or 'high-performance'`,
    );
  }
  const headless = config.headless ?? false;
  if (typeof headless !== 'boolean') {
    throw new Error(`Invalid headless option '${String(headless)}': expected boolean`);
  }
  const spatialConfig = resolveSpatialConfig(config.spatialConfig);
  const alphaMode: CanvasAlphaMode = config.alphaMode ?? 'opaque';
  if (alphaMode !== 'opaque' && alphaMode !== 'premultiplied') {
    throw new Error(`Invalid alphaMode '${String(alphaMode)}': expected 'opaque' or 'premultiplied'`);
  }
  const clearColor = config.clearColor
    ? ([
        Number(config.clearColor[0]),
        Number(config.clearColor[1]),
        Number(config.clearColor[2]),
        Number(config.clearColor[3]),
      ] as const)
    : undefined;
  const msaa: 1 | 4 = config.msaa ?? 1;
  if (msaa !== 1 && msaa !== 4) {
    throw new Error(`Invalid msaa '${String(msaa)}': expected 1 or 4`);
  }
  const workerTransport = config.workerTransport;
  if (
    workerTransport !== undefined
    && workerTransport !== 'auto'
    && workerTransport !== 'sab'
    && workerTransport !== 'transferable'
  ) {
    throw new Error(
      `Invalid workerTransport '${String(workerTransport)}': expected 'auto', 'sab', or 'transferable'`,
    );
  }
  const workerRecovery = config.workerRecovery ?? true;
  const maxWorkerRestarts = Math.max(0, Math.floor(config.maxWorkerRestarts ?? 1));
  const snapshotCheckpointIntervalTicks = Math.max(0, Math.floor(config.snapshotCheckpointIntervalTicks ?? 120));
  const deviceLostRecovery = config.deviceLostRecovery ?? true;
  const maxDeviceRecoveryAttempts = Math.max(0, Math.floor(config.maxDeviceRecoveryAttempts ?? 3));
  return {
    canvas: config.canvas,
    maxEntities,
    commandBufferSize,
    backpressure,
    preferredMode,
    ...(workerTransport !== undefined ? { workerTransport } : {}),
    onModeChange: config.onModeChange,
    onOverflow: config.onOverflow,
    onDeviceLost: config.onDeviceLost,
    onError: config.onError,
    onWorkerTimeout: config.onWorkerTimeout,
    workerRecovery,
    maxWorkerRestarts,
    snapshotCheckpointIntervalTicks,
    deviceLostRecovery,
    maxDeviceRecoveryAttempts,
    ...(config.supervisorCheckIntervalMs !== undefined ? { supervisorCheckIntervalMs: config.supervisorCheckIntervalMs } : {}),
    ...(config.supervisorMaxMissedBeats !== undefined ? { supervisorMaxMissedBeats: config.supervisorMaxMissedBeats } : {}),
    ...(config.onWorkerError ? { onWorkerError: config.onWorkerError } : {}),
    ...(config.onWorkerRecovered ? { onWorkerRecovered: config.onWorkerRecovered } : {}),
    ...(config.deviceRecoveryDelayMs !== undefined ? { deviceRecoveryDelayMs: config.deviceRecoveryDelayMs } : {}),
    ...(config.onDeviceRecovered ? { onDeviceRecovered: config.onDeviceRecovered } : {}),
    powerPreference,
    scatterThreshold,
    maxInFlightTicks,
    fixedTimestep,
    maxSubSteps,
    timeScale,
    interpolation,
    maxDeltaTime,
    renderMode,
    entityIdReusePolicy,
    physicsConfig: resolvePhysicsConfig(config.physicsConfig),
    physics,
    ...(config.devToolsWasm ? { devToolsWasm: true } : {}),
    headless,
    alphaMode,
    msaa,
    ...(config.autoResize ? { autoResize: true } : {}),
    ...(config.plugins ? { plugins: [...config.plugins] } : {}),
    ...(clearColor !== undefined ? { clearColor } : {}),
    ...(spatialConfig !== undefined ? { spatialConfig } : {}),
  };
}

function resolveSpatialConfig(options?: Partial<SpatialConfig>): Partial<SpatialConfig> | undefined {
  if (!options) return undefined;
  for (const key of ['panSpread', 'rolloff', 'maxDistance', 'refDistance', 'speedOfSound'] as const) {
    const value = options[key];
    if (value !== undefined && (!Number.isFinite(value) || value <= 0)) {
      throw new Error(`spatialConfig.${key} must be a finite number above 0, got ${String(value)}`);
    }
  }
  if (options.mode !== undefined && options.mode !== 'stereo' && options.mode !== 'hrtf' && options.mode !== 'equalpower') {
    throw new Error(`spatialConfig.mode must be 'stereo', 'hrtf', or 'equalpower', got ${String(options.mode)}`);
  }
  if (
    options.distanceModel !== undefined
    && options.distanceModel !== 'hyperion'
    && options.distanceModel !== 'inverse'
    && options.distanceModel !== 'linear'
    && options.distanceModel !== 'exponential'
  ) {
    throw new Error(`spatialConfig.distanceModel must be 'hyperion', 'inverse', 'linear', or 'exponential', got ${String(options.distanceModel)}`);
  }
  if (options.dopplerFactor !== undefined && (!Number.isFinite(options.dopplerFactor) || options.dopplerFactor < 0)) {
    throw new Error(`spatialConfig.dopplerFactor must be a finite number >= 0, got ${String(options.dopplerFactor)}`);
  }
  for (const key of ['coneInnerAngle', 'coneOuterAngle'] as const) {
    const value = options[key];
    if (value !== undefined && (!Number.isFinite(value) || value < 0 || value > 360)) {
      throw new Error(`spatialConfig.${key} must be a finite number in [0, 360], got ${String(value)}`);
    }
  }
  if (options.coneOuterGain !== undefined && (!Number.isFinite(options.coneOuterGain) || options.coneOuterGain < 0 || options.coneOuterGain > 1)) {
    throw new Error(`spatialConfig.coneOuterGain must be a finite number in [0, 1], got ${String(options.coneOuterGain)}`);
  }
  return { ...options };
}

/**
 * `physicsConfig` with its defaults: one world unit per meter and a gravity
 * of (0, -9.81 × unitsPerMeter), the defaults of `PhysicsConfig::default()` in
 * `physics.rs` (`types.test.ts` reads them there). Throws on a unitsPerMeter
 * that is not a finite number above 0 and on a non-finite gravity, the rule
 * of `PhysicsConfig::is_valid`. The gravity is copied.
 */
function resolvePhysicsConfig(options: PhysicsConfigOptions = {}): ResolvedPhysicsConfig {
  const unitsPerMeter = options.unitsPerMeter ?? DEFAULT_PHYSICS_UNITS_PER_METER;
  if (!Number.isFinite(unitsPerMeter) || unitsPerMeter <= 0) {
    throw new Error(`physicsConfig.unitsPerMeter must be a finite number above 0, got ${String(unitsPerMeter)}`);
  }
  const baseGx = DEFAULT_PHYSICS_GRAVITY_X / DEFAULT_PHYSICS_UNITS_PER_METER;
  const baseGy = DEFAULT_PHYSICS_GRAVITY_Y / DEFAULT_PHYSICS_UNITS_PER_METER;
  const gravity = options.gravity ?? { x: baseGx * unitsPerMeter, y: baseGy * unitsPerMeter };
  if (!Number.isFinite(gravity.x) || !Number.isFinite(gravity.y)) {
    throw new Error(`physicsConfig.gravity must have a finite x and y, got (${String(gravity.x)}, ${String(gravity.y)})`);
  }
  return { unitsPerMeter, gravity: { x: gravity.x, y: gravity.y } };
}

/** Per-entity blend mode names supported in premultiplied HDR color space (C4.1). */
export type BlendModeName = 'normal' | 'additive' | 'multiply' | 'screen' | 'erase';

/** Wire discriminant table matching `EntityBlendMode` in protocol SSOT. */
export const BLEND_MODE_IDS: Record<BlendModeName, number> = {
  normal: 0,
  additive: 1,
  multiply: 2,
  screen: 3,
  erase: 4,
};

/** Canvas-space scissor rectangle (`x`, `y` top-left origin in physical pixels). */
export interface ClipRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Stencil test/write mode for depth-stencil masking (C4.1). */
export type StencilMode = 'write' | 'equal' | 'not-equal';

/** Per-entity depth-stencil configuration (C4.1). */
export interface StencilConfig {
  readonly mode: StencilMode;
  readonly ref: number;
  readonly writeColor?: boolean;
}

/** Serializable per-entity extended render state entry synced across main thread and RenderWorker (C4.1/C5.1/C5.3). */
export interface EntityRenderStateEntry {
  readonly blendMode: number;
  readonly alphaTest: number;
  readonly clipRect: ClipRect | null;
  readonly stencil: StencilConfig | null;
  readonly alphaMask: number;
  readonly materialId: number;
  readonly customPrimType: number;
  readonly extraZ?: number;
  readonly extraW?: number;
  readonly normalMap?: number;
  readonly emissiveMap?: number;
  readonly specularPacked?: number;
  readonly emissiveIntensity?: number;
  readonly receiverLayers?: number;
  readonly occluderLayers?: number;
  readonly sourceAngle?: number;
  readonly shadowHardness?: number;
  readonly meshHandle?: number;
}

/** Opaque handle identifying a GPU 2D mesh registered via `engine.createMesh` (C5.1). */
export type MeshHandle = number & { readonly __brand: 'MeshHandle' };

/** Interleaved vertex (`posX, posY, u, v, r, g, b, a` = 8 f32 / 32 B) + index buffer data for Mesh2D (C5.1). */
export interface MeshData {
  readonly vertices: Float32Array;
  readonly indices: Uint16Array | Uint32Array;
}

export type VectorCap = 'butt' | 'round' | 'square';
export type VectorJoin = 'miter' | 'round' | 'bevel';

export interface GradientStop {
  readonly pos: number;
  readonly color: readonly [number, number, number, number];
}

export interface Gradient2Options {
  readonly type: 'linear' | 'radial' | 'conic';
  readonly stops: readonly GradientStop[];
  readonly interpolation?: 'linear' | 'oklab';
  readonly angle?: number;
  readonly focal?: readonly [number, number];
  readonly radius?: readonly [number, number];
  readonly clipShape?: 'rect' | 'rounded-rect' | 'circle';
  readonly clipRadius?: number;
  readonly lutWidth?: number;
}

export interface RoundedRectOptions {
  readonly radii: number | readonly [number, number, number, number];
  readonly fill?: readonly [number, number, number, number];
  readonly stroke?: readonly [number, number, number, number];
  readonly strokeWidth?: number;
}

export interface CircleArcOptions {
  readonly innerRadius?: number;
  readonly startAngle?: number;
  readonly sweepAngle?: number;
  readonly strokeWidth?: number;
  readonly fill?: readonly [number, number, number, number];
  readonly stroke?: readonly [number, number, number, number];
  readonly mode?: 'ring' | 'sector' | 'arc';
}

export interface NineSliceOptions {
  readonly texture: TextureHandle;
  readonly insets: readonly [number, number, number, number]; // [left, right, top, bottom] in UV [0..1]
  readonly dstInsets?: readonly [number, number, number, number]; // [left, right, top, bottom] in local [0..1]
  readonly tint?: readonly [number, number, number, number];
}

export interface PolylineOptions {
  readonly points: ReadonlyArray<readonly [number, number]>;
  readonly width?: number;
  readonly color?: readonly [number, number, number, number];
  readonly cap?: VectorCap;
  readonly join?: VectorJoin;
  readonly miterLimit?: number;
  readonly closed?: boolean;
}

export interface CubicBezierOptions {
  readonly p0: readonly [number, number];
  readonly p1: readonly [number, number];
  readonly p2: readonly [number, number];
  readonly p3: readonly [number, number];
  readonly width?: number;
  readonly color?: readonly [number, number, number, number];
  readonly cap?: VectorCap;
  readonly tolerance?: number;
}

export interface PolygonOptions {
  readonly outer: ReadonlyArray<readonly [number, number]>;
  readonly holes?: ReadonlyArray<ReadonlyArray<readonly [number, number]>>;
  readonly fill?: readonly [number, number, number, number];
  readonly stroke?: readonly [number, number, number, number];
  readonly strokeWidth?: number;
  readonly join?: VectorJoin;
}

export interface SvgPathOptions {
  readonly d: string;
  readonly fill?: readonly [number, number, number, number];
  readonly stroke?: readonly [number, number, number, number];
  readonly strokeWidth?: number;
  readonly cap?: VectorCap;
  readonly join?: VectorJoin;
  readonly tolerance?: number;
}

/** Swapchain compositing mode (C4.2). */
export type CanvasAlphaMode = 'opaque' | 'premultiplied';

/** Sub-viewport entry for multi-camera split-screen / minimap rendering (C4.2). */
export interface CameraViewport {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly viewProjection?: Float32Array;
  readonly camera?: { readonly viewProjection: Float32Array };
}

/** Options for {@link Hyperion.createRenderTarget} (C4.2). */
export interface RenderTargetOptions {
  readonly filter?: 'linear' | 'nearest';
  readonly colorSpace?: TextureColorSpace;
  readonly clearColor?: readonly [number, number, number, number];
  readonly camera?: { readonly viewProjection: Float32Array } | Float32Array;
  readonly enabled?: boolean;
  readonly excludeSelf?: boolean;
}

/** Offscreen Render-to-Texture (RTT) target handle usable directly in `entity.texture(rt.texture)` (C4.2). */
export interface RenderTargetHandle {
  readonly id: number;
  readonly texture: TextureHandle;
  readonly width: number;
  readonly height: number;
  readonly alive: boolean;
  resize(width: number, height: number): void;
  setCamera(camera: { readonly viewProjection: Float32Array } | Float32Array): void;
  setClearColor(r: number, g: number, b: number, a?: number): void;
  setEnabled(enabled: boolean): void;
  destroy(): void;
}

/** Per-style color and width entry for multi-style selection outlines (C4.3). */
export interface OutlineStyleOptions {
  readonly color: readonly [number, number, number, number];
  readonly width: number;
}
