import {
  detectCapabilities,
  diagnoseCrossOriginIsolation,
  probeWebGpuInWorker,
  selectExecutionMode,
  ExecutionMode,
  type CrossOriginDiagnostics,
} from './capabilities';
import type { EngineBridge, BridgeOptions, GPURenderState } from './worker-bridge';
import {
  createWorkerBridge,
  createDirectBridge,
  createFullIsolationBridge,
} from './worker-bridge';
import {
  BUILD_META,
  EMPTY_WASM_FEATURES,
  WasmBuildError,
  WorkerStartError,
  type WasmBuild,
  type WasmFeatures,
} from './wasm-loader';
import type { Renderer, OutlineOptions } from './renderer';
import type { TextureTiersState } from './render-worker-protocol';
export type { TextureTiersState };
import type { GpuFrameTiming, PassTiming } from './render/gpu-profiler';
import type { PixelProbeRequest, PixelProbeResult, TransformsProbeResult } from './render/debug-probe';
import type { TransparentSortReadback } from './render/transparent-sort-probe';
import type { BloomConfig } from './render/passes/bloom-pass';
import { createRenderer } from './renderer';
import { SelectionManager } from './selection';
import { TextManager, type GlyphEntityAdapter } from './text/text-manager';
import type {
  ActiveTransport,
  ResolvedConfig, HyperionConfig, TextureHandle, HyperionStats, MemoryStats,
  CompactOptions, SpawnOptions, LoadTextureOptions, TextureInfo,
  TiledTexture, StandaloneTexture, KTX2Variants, PostProcessingOptions,
  RenderMode, HyperionSnapshot, SnapshotTextureRecord, LoopConfigUpdate,
  DynamicTextureSource, TextureRegion, TextureAddressMode, TextureColorSpace,
  CameraViewport, RenderTargetHandle, RenderTargetOptions, MeshData, MeshHandle,
} from './types';
import { WebGpuUnavailableError, validateConfig, spawnIs2D, FIXED_TIMESTEP, MAX_EXTERNAL_ID } from './types';
import { EntityIdAllocator, type IdOwner } from './entity-id-allocator';
import { EntityHandle, type EntityHierarchyHooks, type EntityReadbackContext } from './entity-handle';
import { GameLoop } from './game-loop';
import { Camera } from './camera';
import { CameraAPI } from './camera-api';
import { LeakDetector } from './leak-detector';
import { RawAPI } from './raw-api';
import { PluginRegistry, type HyperionPlugin, type PluginUninstallOptions } from './plugin';
import { PluginContext, type WorkerRenderingBridge } from './plugin-context';
import { EventBus, type HyperionEventMap } from './event-bus';
import type { MaterialDescriptor } from './render/material-registry';
import type { HookPhase, HookFn } from './game-loop';
import { InputManager } from './input-manager';
import { ImmediateState } from './immediate-state';
import { PickingSystem } from './picking-system';
import type { GpuPickRequest } from './render/gpu-picker';
import type { SelectionBounds } from './selection';
import { AudioManager } from './audio-manager';
import {
  GpuStateJournal,
  cloneCanvasForFallback,
  reconstructWorldFromShadow,
  replayGpuJournalToRenderer,
  type WorkerErrorKind,
  type WorkerErrorEvent,
  type WorkerRecoveredEvent,
  type DeviceRecoveredEvent,
} from './resilience';
import { ProfilerOverlay } from './profiler';
import type { ProfilerConfig } from './profiler';
import { DEFAULT_PARTICLE_CONFIG } from './particle-types';
import type { ParticleEmitterConfig, ParticleHandle } from './particle-types';
import { PrefabRegistry } from './prefab/registry';
import { AssetManager } from './assets/asset-manager';
import { SceneManager } from './scene/scene-manager';
import {
  CommandTapeRecorder,
  deserializeCommandTape,
  deserializeCommandTapeBinary,
  serializeCommandTapeBinary,
  serializeCommandTapeJson,
} from './replay/command-tape';
import type { CommandTape } from './replay/command-tape';
import { ReplayPlayer } from './replay/replay-player';
import type { ReplayPlayerOptions } from './replay/replay-player';
import { SnapshotManager } from './replay/snapshot-manager';
import { parseTLV, type ParsedComponent } from './debug/tlv-parser';
import { PhysicsAPI } from './physics-api';
import { LightingAPI } from './lighting-api';
import { TIER_SIZES } from './texture-manager';
import { textureLayerCounts } from './render/frame-inputs';
import { EntityRenderState } from './render/entity-render-state';

const NO_DEBUG_PROBE = 'The debug probe needs the main-thread renderer of a dev build (not headless)';
const PROBE_PAUSED = 'The engine is paused: the debug probe reads the next rendered frame';

function isInvalidStateError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: unknown; message?: unknown; cause?: unknown };
  if (e.name === 'InvalidStateError') return true;
  if (
    typeof e.message === 'string'
    && /InvalidStateError|already been transferred|Cannot transfer control/i.test(e.message)
  ) {
    return true;
  }
  if (e.cause !== undefined && e.cause !== err) {
    return isInvalidStateError(e.cause);
  }
  return false;
}

function classifyWebGpuError(err: unknown): WebGpuUnavailableError {
  if (err instanceof WebGpuUnavailableError) return err;
  if (isInvalidStateError(err)) {
    return new WebGpuUnavailableError('canvas-already-transferred', undefined, { cause: err });
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (typeof navigator === 'undefined' || !navigator.gpu || /webgpu.*not supported|navigator\.gpu/i.test(msg)) {
    return new WebGpuUnavailableError('unsupported', undefined, { cause: err });
  }
  if (/no webgpu adapter|requestadapter|requestdevice/i.test(msg)) {
    return new WebGpuUnavailableError('adapter-unavailable', undefined, { cause: err });
  }
  return new WebGpuUnavailableError('context-failed', undefined, { cause: err });
}

/**
 * Top-level engine facade. Owns the bridge, renderer, camera, game loop,
 * entity id allocation, and leak detector. Provides the public API surface
 * for spawning entities, controlling the loop, and tearing down resources.
 *
 * Construct via `Hyperion.create(config)` for production use, or
 * `Hyperion.fromParts(config, bridge, renderer)` for testing.
 *
 * Implements `Disposable` for use with `using` declarations.
 */
export class Hyperion implements Disposable {
  private readonly config: ResolvedConfig;
  private bridge: EngineBridge;
  private renderer: Renderer | null;
  private readonly camera: Camera;
  private readonly cameraApi: CameraAPI;
  private readonly loop: GameLoop;
  private readonly leakDetector: LeakDetector;
  private readonly rawApi: RawAPI;
  private readonly pluginRegistry: PluginRegistry;
  private readonly inputManager: InputManager;
  private readonly immediateState: ImmediateState;
  private readonly entityRenderState: EntityRenderState;
  private readonly audioManager: AudioManager;
  private readonly eventBus: EventBus<HyperionEventMap>;
  private readonly sharedStorageMaps = new Map<string, Map<number, unknown>>();
  private readonly physicsApi: PhysicsAPI;
  private readonly lightingApi: LightingAPI;
  private readonly prefabRegistry: PrefabRegistry;
  private readonly assetManager: AssetManager;
  private readonly sceneManager: SceneManager;
  private readonly remoteSelection: SelectionManager | null;
  private readonly pickingSystem: PickingSystem;
  private readonly textManager: TextManager;
  private unsubSelectionChange: (() => void) | null = null;

  /** External entity ids, reused under quarantine (not readonly: tests shrink it). */
  private ids: EntityIdAllocator;
  private readonly handlesById = new Map<number, EntityHandle>();
  private readonly parentOf = new Map<number, number>();
  private readonly childrenOf = new Map<number, Set<number>>();
  private readonly pendingRecursiveDespawns = new Map<number, number[][]>();
  private readonly loadedTextures = new Map<number, SnapshotTextureRecord>();
  private nextMeshHandle = 1;
  private readonly liveMeshHandles = new Set<number>();
  private slotCache = new Map<number, number>();
  private slotCacheGen = -1;
  private slotCacheIdsRef: Uint32Array | null = null;
  private slotCacheCount = -1;
  private readbackTick = 0;
  private warnedRawDespawn = false;
  private warnedAbsentPhysics = false;
  private entityCount = 0;
  private destroyed = false;
  private profiler: ProfilerOverlay | null = null;
  private profilerHook: ((dt: number) => void) | null = null;
  private recorder: CommandTapeRecorder | null = null;
  private recordingTick = 0;
  private replayPlayer: ReplayPlayer | null = null;
  private replaySnapshots: SnapshotManager | null = null;
  private lastRecordedTape: CommandTape | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private viewportWidth = 0;
  private viewportHeight = 0;
  private lastCameraVersion = -1;
  private lastImmediateVersion = -1;
  private lastEntityRenderStateVersion = -1;
  private lastRejectedCommands = 0;
  private lastDroppedCommandBytes = 0;
  private _timeScale: number;
  private _fixedTimestep: number;
  private _maxSubSteps: number;
  private _interpolation: boolean;
  private _msaa: 1 | 4;
  private readonly gpuJournal = new GpuStateJournal();
  private lastCheckpointBytes: Uint8Array | null = null;
  private checkpointInFlight = false;
  private lastCheckpointTick = 0;
  private workerRestartsUsed = 0;
  private workerRecoveryQueue: Promise<void> = Promise.resolve();
  private deviceRecoveryQueue: Promise<void> = Promise.resolve();

  private constructor(
    config: ResolvedConfig,
    bridge: EngineBridge,
    renderer: Renderer | null,
  ) {
    this.config = config;
    this.bridge = bridge;
    this.renderer = renderer;
    if (
      !renderer
      && bridge.hasRemoteRenderer
      && config.canvas
      && config.canvas.clientWidth > 0
      && config.canvas.clientHeight > 0
    ) {
      const dpr = typeof window !== 'undefined' ? (window.devicePixelRatio || 1) : 1;
      this.viewportWidth = Math.max(1, Math.floor(config.canvas.clientWidth * dpr));
      this.viewportHeight = Math.max(1, Math.floor(config.canvas.clientHeight * dpr));
    } else {
      const cw = config.canvas?.width ?? 0;
      const ch = config.canvas?.height ?? 0;
      this.viewportWidth = cw > 0 ? cw : 0;
      this.viewportHeight = ch > 0 ? ch : 0;
    }
    this.camera = new Camera();
    this.cameraApi = new CameraAPI(this.camera, () => this.viewportSize);
    if (this.viewportWidth > 0 && this.viewportHeight > 0) {
      this.cameraApi.applyDefaultOrthographic(20 * (this.viewportWidth / this.viewportHeight), 20);
    }
    this.leakDetector = new LeakDetector();
    this.immediateState = new ImmediateState();
    this.entityRenderState = new EntityRenderState();
    renderer?.setEntityRenderState?.(this.entityRenderState);
    this.rawApi = new RawAPI(bridge.commandBuffer, {
      allocate: () => this.allocateRawId(),
      release: (id) => this.releaseRawId(id),
      releaseRecursive: (id) => this.releaseRawSubtree(id),
      onSetParent: (id, parentId) => this.recordParentLink(id, parentId),
      onSetBlendMode: (id, mode) => this.entityRenderState.setBlendMode(id, mode),
      onSetAlphaTest: (id, threshold) => this.entityRenderState.setAlphaTest(id, threshold),
      onSetClipRect: (id, rect) => {
        if (rect === null) this.entityRenderState.clearClipRect(id);
        else this.entityRenderState.setClipRect(id, rect);
      },
      onSetStencil: (id, cfg) => {
        if (cfg === null) this.entityRenderState.clearStencil(id);
        else this.entityRenderState.setStencil(id, cfg);
      },
      onSetAlphaMask: (id, tex) => this.entityRenderState.setAlphaMask(id, tex),
      onSetMaterial: (id, matId) => this.entityRenderState.setMaterial(id, matId),
      onSetCustomPrimType: (id, pt) => this.entityRenderState.setCustomPrimType(id, pt),
      immediateState: this.immediateState,
      isLive: (id) => this.ids.isLive(id),
    });
    // The quarantine of a freed id starts when its DespawnEntity is WRITTEN:
    // it is consumed by the next tick the bridge sends at the latest.
    bridge.commandBuffer.setDespawnWrittenListener((id) =>
      this.ids.written(id, bridge.nextTickSeq ?? Number.POSITIVE_INFINITY));
    bridge.commandBuffer.setDespawnRecursiveWrittenListener?.((rootId) => {
      const seq = this.bridge.nextTickSeq ?? Number.POSITIVE_INFINITY;
      this.ids.written(rootId, seq);
      const q = this.pendingRecursiveDespawns.get(rootId);
      const desc = q?.shift();
      if (q && q.length === 0) this.pendingRecursiveDespawns.delete(rootId);
      if (desc) {
        for (const cid of desc) this.ids.written(cid, seq);
      }
    });
    bridge.commandBuffer.setReferenceGuard((id) => !this.ids.isQuarantined(id));
    this.pluginRegistry = new PluginRegistry();
    this.inputManager = new InputManager();
    this.audioManager = new AudioManager({ spatial: config.spatialConfig });
    this.audioManager._setEntityPositionResolver((entityId) => {
      const imm = this.immediateState.get(entityId);
      if (imm) {
        return [imm[0], imm[1], imm[2] ?? 0];
      }
      const state = this.bridge.latestRenderState;
      if (!state || state.entityCount <= 0) return null;
      const slot = this.slotOf(entityId);
      if (slot < 0) return null;
      const base = slot * 16;
      if (base + 14 >= state.transforms.length) return null;
      return [state.transforms[base + 12], state.transforms[base + 13], state.transforms[base + 14]];
    });
    this.eventBus = new EventBus();
    this.physicsApi = new PhysicsAPI();
    this.physicsApi._initProducer(bridge.commandBuffer);
    const hasPhysics = Boolean(bridge.wasmFeatures?.physics2d);
    const loadedBuild: WasmBuild =
      config.physics === '2d'
        ? 'physics'
        : config.physics === 'lite'
          ? 'physics-lite'
          : (config.devToolsWasm ? 'core-dev' : 'core');
    const warnAbsentPhysics = (): void => {
      if (this.warnedAbsentPhysics) return;
      this.warnedAbsentPhysics = true;
      if (typeof __DEV__ === 'undefined' || !__DEV__) return;
      console.warn(
        `[Hyperion] Physics API used on WASM build '${loadedBuild}' without physics. Pass physics: 'lite' or '2d' to Hyperion.create() to enable 2D physics.`,
      );
    };
    this.physicsApi._initPort({
      hasPhysics,
      build: loadedBuild,
      query: hasPhysics && bridge.physicsQuery ? (q) => bridge.physicsQuery!(q) : undefined,
      onAbsentPhysics: hasPhysics ? undefined : warnAbsentPhysics,
    });
    if (!hasPhysics) {
      bridge.commandBuffer.setAbsentPhysicsHook?.(warnAbsentPhysics);
    }
    this.lightingApi = new LightingAPI();
    this.lightingApi._init(bridge.commandBuffer, bridge, () => this.camera.viewProjection,
      () => (this.renderer ? textureLayerCounts(this.renderer.textureManager) : this.bridge.textureLayerCounts),
      () => {
        const [w, h] = this.viewportSize;
        return w > 0 && h > 0 ? [w, h] : undefined;
      });
    this.remoteSelection = !renderer && bridge.setSelection
      ? new SelectionManager(config.maxEntities, (op, id, styleIndex) => {
          if (op === 'select' && styleIndex !== undefined && styleIndex !== 1) {
            bridge.setSelection!(op, id, styleIndex);
          } else {
            bridge.setSelection!(op, id);
          }
        })
      : null;
    this.prefabRegistry = new PrefabRegistry(this);
    this.assetManager = new AssetManager({
      loadTexture: (url, opts) => this.loadTexture(url, opts),
      unloadTexture: (handle) => this.unloadTexture(handle),
      selectKTX2Variant: (variants) => this.selectKTX2Variant(variants),
      loadAudio: (url, opts) => this.audioManager.load(url, opts),
      loadAudioStream: (url, opts) => this.audioManager.loadStream(url, opts),
      unloadAudio: (handle) => this.audioManager.unload(handle),
      registerFont: (name, atlas, texHandle) => {
        this.textManager.registerFont(name, atlas, texHandle);
      },
      registerPrefab: (name, tpl) => this.prefabRegistry.register(name, tpl),
      unregisterPrefab: (name) => this.prefabRegistry.unregister(name),
      hasPrefab: (name) => this.prefabRegistry.has(name),
    });
    this.sceneManager = new SceneManager(this);
    const activeSelection = this.renderer?.selectionManager ?? this.remoteSelection;
    if (activeSelection) {
      this.unsubSelectionChange = activeSelection.onChange((ev) => {
        this.eventBus.emit('selection:changed', ev);
      });
    }
    this.textManager = new TextManager({
      ...(renderer ? { textureManager: renderer.textureManager } : {}),
      createDynamicTexture: (w: number, h: number, cs: 'linear' | 'srgb') => {
        if (this.renderer) {
          return this.renderer.textureManager.createDynamicTexture(w, h, { colorSpace: cs, filter: 'linear' });
        }
        return null;
      },
      updateTexture: (h: TextureHandle, data: DynamicTextureSource, region?: TextureRegion) => {
        if (this.renderer) this.renderer.textureManager.updateTexture(h, data, region);
        else this.bridge.updateTexture?.(h, data, region);
      },
      releaseTexture: (h: TextureHandle) => {
        if (this.destroyed) return;
        if (this.renderer) this.renderer.textureManager.unloadTexture(h);
        else this.bridge.unloadTexture?.(h);
      },
      spawnGlyphEntity: (parentId: number): GlyphEntityAdapter => {
        const child = this.spawn({ mode: '2d' });
        const parent = this.handlesById.get(parentId);
        if (parent?.alive) child.parent(parent.id);
        return {
          id: child.id,
          position: (x, y, z) => child.position(x, y, z),
          scale: (x, y, z) => child.scale(x, y, z),
          texture: (h) => child.texture(h),
          primitive: (t) => child.primitive(t),
          primParams0: (a, b, c, d) => this.bridge.commandBuffer.setPrimParams0(child.id, a, b, c, d),
          primParams1: (a, b, c, d) => this.bridge.commandBuffer.setPrimParams1(child.id, a, b, c, d),
          transparent: () => child.transparent(),
          visible: (v) => child.visible(v),
          setExtraParams: (z, w) => this.entityRenderState.setExtraParams(child.id, z, w),
          receivesLight: (v) => child.receivesLight(v),
          destroy: () => child.destroy(),
        };
      },
    });
    this.ids = new EntityIdAllocator(MAX_EXTERNAL_ID, config.entityIdReusePolicy ?? 'fresh-first');
    this._timeScale = config.timeScale ?? 1;
    this._fixedTimestep = config.fixedTimestep ?? FIXED_TIMESTEP;
    this._maxSubSteps = config.maxSubSteps ?? 10;
    this._interpolation = config.interpolation ?? true;
    this._msaa = config.msaa === 4 ? 4 : 1;
    this.bridge.setLoopConfig?.({
      fixedTimestep: this._fixedTimestep,
      maxSubSteps: this._maxSubSteps,
      timeScale: this._timeScale,
      interpolation: this._interpolation,
    });
    this.loop = new GameLoop((dt) => this.tick(dt), config.onError, {
      maxDeltaTime: config.maxDeltaTime,
      renderMode: config.renderMode,
    });
    this.pickingSystem = new PickingSystem({
      camera: this.camera,
      input: this.inputManager,
      immediateState: this.immediateState,
      entityRenderState: this.entityRenderState,
      textManager: this.textManager,
      getLatestState: () => this.bridge.latestRenderState,
      getCssSize: () => {
        const [vw, vh] = this.viewportSize;
        const canvas = this.config.canvas;
        const hasCssSize = Boolean(canvas && canvas.clientWidth > 0 && canvas.clientHeight > 0);
        return [hasCssSize ? canvas.clientWidth : vw, hasCssSize ? canvas.clientHeight : vh];
      },
      getParentId: (entityId) => this.parentOf.get(entityId),
      gpuPick: (cssX, cssY, opts) => {
        if (!this.renderer?.gpuPickRect && !this.bridge.gpuPickRect) {
          return Promise.resolve(this.pickingSystem.hitTest(cssX, cssY));
        }
        const req = this.cssRectToGpuPick(cssX, cssY, cssX + 1, cssY + 1, opts?.alphaThreshold, true);
        if (!req) return Promise.resolve(null);
        return this.dispatchGpuPickRect(req).then((ids) => (ids.length > 0 ? ids[0] : null));
      },
      gpuPickRect: (x0, y0, x1, y1, opts) => {
        if (!this.renderer?.gpuPickRect && !this.bridge.gpuPickRect) {
          return Promise.resolve(this.pickingSystem.queryScreenRect(x0, y0, x1, y1));
        }
        const req = this.cssRectToGpuPick(x0, y0, x1, y1, opts?.alphaThreshold, false);
        if (!req) return Promise.resolve([]);
        return this.dispatchGpuPickRect(req);
      },
    });
    // Poll gamepads and update ActionMap input buffering BEFORE user preTick hooks.
    this.loop.addHook('preTick', () => {
      this.inputManager.pollFrame();
    }, Number.NEGATIVE_INFINITY);
    // Reset per-frame input edge triggers, deltas, scroll, and gesture state AFTER
    // all user preTick, postTick, and frameEnd hooks have observed them.
    this.loop.addHook('frameEnd', () => {
      this.inputManager.resetFrame();
    }, Number.POSITIVE_INFINITY);
    if (config.autoResize && config.canvas && typeof ResizeObserver !== 'undefined') {
      try {
        const ro = new ResizeObserver((entries) => {
          if (this.destroyed) return;
          const rect = entries[0]?.contentRect;
          const cssW = rect?.width ?? (config.canvas as HTMLCanvasElement).clientWidth ?? 0;
          const cssH = rect?.height ?? (config.canvas as HTMLCanvasElement).clientHeight ?? 0;
          if (cssW <= 0 || cssH <= 0) return;
          const dpr = typeof window !== 'undefined' ? (window.devicePixelRatio || 1) : 1;
          const pw = Math.max(1, Math.floor(cssW * dpr));
          const ph = Math.max(1, Math.floor(cssH * dpr));
          if (pw !== this.viewportWidth || ph !== this.viewportHeight) {
            this.resize(pw, ph);
          }
        });
        ro.observe(config.canvas as unknown as Element);
        this.resizeObserver = ro;
      } catch {
        // Non-DOM / headless canvas stubs may not implement Element for ResizeObserver.observe().
      }
    }
  }

  /** Logical canvas pixel dimensions `[width, height]` preserved across Mode A OffscreenCanvas transfer. */
  get viewportSize(): readonly [number, number] {
    const w = this.viewportWidth > 0 ? this.viewportWidth : (this.config.canvas?.width ?? 0);
    const h = this.viewportHeight > 0 ? this.viewportHeight : (this.config.canvas?.height ?? 0);
    return [w, h];
  }

  /**
   * Build a Hyperion instance from pre-constructed dependencies.
   * Used for testing and by `Hyperion.create()` internally.
   */
  static fromParts(
    config: ResolvedConfig,
    bridge: EngineBridge,
    renderer: Renderer | null,
  ): Hyperion {
    return new Hyperion(config, bridge, renderer);
  }

  /**
   * Async factory: detect capabilities, select execution mode,
   * create bridge + renderer, and return a ready-to-use Hyperion instance.
   */
  static async create(userConfig: HyperionConfig): Promise<Hyperion> {
    const config = validateConfig(userConfig);

    const caps = detectCapabilities();
    if (
      config.preferredMode === 'auto'
      && !config.headless
      && caps.sharedArrayBuffer
      && caps.offscreenCanvas
      && caps.webgpu
      && caps.webWorker
    ) {
      caps.webgpuInWorker = await probeWebGpuInWorker();
    }
    const modeMap: Record<string, ExecutionMode> = {
      A: ExecutionMode.FullIsolation,
      B: ExecutionMode.PartialIsolation,
      C: ExecutionMode.SingleThread,
    };
    const preferredMode = config.preferredMode === 'auto'
      ? (config.headless
          ? ((caps.sharedArrayBuffer || (caps.webWorker === true && config.workerTransport !== 'sab'))
              ? ExecutionMode.PartialIsolation
              : ExecutionMode.SingleThread)
          : selectExecutionMode(caps))
      : modeMap[config.preferredMode] ?? selectExecutionMode(caps);

    // Build the fallback chain: try preferred mode, then degrade gracefully
    const fallbackChain: ExecutionMode[] = [];
    if (preferredMode === ExecutionMode.FullIsolation) {
      fallbackChain.push(ExecutionMode.FullIsolation, ExecutionMode.PartialIsolation, ExecutionMode.SingleThread);
    } else if (preferredMode === ExecutionMode.PartialIsolation) {
      fallbackChain.push(ExecutionMode.PartialIsolation, ExecutionMode.SingleThread);
    } else {
      fallbackChain.push(ExecutionMode.SingleThread);
    }

    const build: WasmBuild =
      config.physics === '2d'
        ? 'physics'
        : config.physics === 'lite'
          ? 'physics-lite'
          : (config.devToolsWasm ? 'core-dev' : 'core');
    let engineRef: Hyperion | null = null;
    const bridgeOptions: BridgeOptions = {
      build,
      physicsConfig: config.physicsConfig,
      commandBufferSize: config.commandBufferSize,
      backpressure: config.backpressure,
      onOverflow: config.onOverflow,
      onWorkerTimeout: config.onWorkerTimeout,
      powerPreference: config.powerPreference,
      scatterThreshold: config.scatterThreshold,
      maxInFlightTicks: config.maxInFlightTicks,
      maxEntities: config.maxEntities,
      loopConfig: {
        fixedTimestep: config.fixedTimestep,
        maxSubSteps: config.maxSubSteps,
        timeScale: config.timeScale,
        interpolation: config.interpolation,
      },
      renderMode: config.renderMode,
      ...(config.supervisorCheckIntervalMs !== undefined ? { supervisorCheckIntervalMs: config.supervisorCheckIntervalMs } : {}),
      ...(config.supervisorMaxMissedBeats !== undefined ? { supervisorMaxMissedBeats: config.supervisorMaxMissedBeats } : {}),
      onRuntimeFault: (fault) => {
        engineRef?.enqueueWorkerFault(fault.workerId, fault.kind, fault.message);
      },
    };

    let bridge: EngineBridge | null = null;
    let rendererOnMain = true;
    const degradeReasons: string[] = [];

    for (const mode of fallbackChain) {
      try {
        if (mode === ExecutionMode.FullIsolation) {
          if (!caps.sharedArrayBuffer || !caps.offscreenCanvas) {
            degradeReasons.push('SharedArrayBuffer or OffscreenCanvas unavailable');
            console.warn('[Hyperion] SharedArrayBuffer or OffscreenCanvas unavailable, skipping Mode A');
            continue;
          }
          if (config.headless) {
            degradeReasons.push('Headless mode disables Mode A RenderWorker');
            console.warn('[Hyperion] Headless mode requested, skipping Mode A RenderWorker');
            continue;
          }
          // Quick adapter check — transferControlToOffscreen is irreversible,
          // so verify WebGPU works before committing the canvas to a worker.
          const adapter = await navigator.gpu?.requestAdapter(
            config.powerPreference ? { powerPreference: config.powerPreference } : undefined,
          );
          if (!adapter) {
            degradeReasons.push('No WebGPU adapter on main thread');
            console.warn('[Hyperion] No WebGPU adapter on main thread, skipping Mode A');
            continue;
          }
          bridge = createFullIsolationBridge(config.canvas, {
            ...bridgeOptions,
            onDeviceLost: config.onDeviceLost,
            onInternalDeviceLost: (reason) => {
              engineRef?.enqueueDeviceLost(reason);
            },
            scatterThreshold: config.scatterThreshold,
            alphaMode: config.alphaMode,
            ...(config.clearColor !== undefined ? { clearColor: config.clearColor } : {}),
            ...(config.msaa !== undefined ? { msaa: config.msaa } : {}),
          });
          rendererOnMain = false;
        } else if (mode === ExecutionMode.PartialIsolation) {
          const canTransferable = caps.webWorker === true && config.workerTransport !== 'sab';
          if (!caps.sharedArrayBuffer && !canTransferable) {
            degradeReasons.push('SharedArrayBuffer unavailable for Mode B');
            console.warn('[Hyperion] SharedArrayBuffer unavailable, skipping Mode B');
            continue;
          }
          const modeBOpts = config.workerTransport !== undefined
            ? { ...bridgeOptions, workerTransport: config.workerTransport }
            : (!caps.sharedArrayBuffer
                ? { ...bridgeOptions, workerTransport: 'transferable' as const }
                : bridgeOptions);
          bridge = createWorkerBridge(modeBOpts);
          rendererOnMain = true;
        } else {
          bridge = await createDirectBridge(undefined, bridgeOptions);
          rendererOnMain = true;
        }
        await bridge.ready();
        break;
      } catch (err) {
        bridge?.destroy();
        bridge = null;
        rendererOnMain = true;
        if (err instanceof WasmBuildError || (err instanceof WorkerStartError && err.canvasTransferred)) {
          throw err;
        }
        if (!config.headless && err instanceof WorkerStartError && isInvalidStateError(err.cause)) {
          throw new WebGpuUnavailableError('canvas-already-transferred', undefined, { cause: err });
        }
        degradeReasons.push(err instanceof Error ? err.message : String(err));
        console.warn(`[Hyperion] Mode ${mode} failed, trying next fallback:`, err);
      }
    }

    if (!bridge) {
      // Last resort: Mode C should always work
      bridge = await createDirectBridge(undefined, bridgeOptions);
      try {
        await bridge.ready();
      } catch (err) {
        bridge.destroy();
        throw err;
      }
      rendererOnMain = true;
    }

    const features = bridge.wasmFeatures ?? EMPTY_WASM_FEATURES;
    if (
      (config.physics === '2d' && (!features.physics2d || features.physicsBackend === 'lite')) ||
      (config.physics === 'lite' && (!features.physics2d || features.physicsBackend !== 'lite'))
    ) {
      bridge.destroy();
      const targetBuild: WasmBuild = config.physics === 'lite' ? 'physics-lite' : 'physics';
      const meta = BUILD_META[targetBuild];
      throw new WasmBuildError({
        build: targetBuild,
        reason: 'missing-feature',
        specifier: meta.specifier,
        npmScript: meta.npmScript,
      });
    }
    if (config.physics === false && features.physics2d) {
      console.warn("[Hyperion] Loaded WASM build includes physics even though config.physics is false");
    }

    let renderer: Renderer | null = null;
    if (rendererOnMain && !config.headless) {
      if (!caps.webgpu) {
        bridge.destroy();
        throw new WebGpuUnavailableError('unsupported');
      }
      try {
        renderer = await createRenderer(
          config.canvas,
          (reason) => {
            if (engineRef) engineRef.enqueueDeviceLost(reason);
            else config.onDeviceLost?.(reason);
          },
          config.scatterThreshold,
          undefined,
          config.maxEntities,
          config.powerPreference,
          config.alphaMode,
          config.clearColor,
          config.msaa,
        );
      } catch (err) {
        bridge.destroy();
        throw classifyWebGpuError(err);
      }
    }

    if (bridge.mode !== preferredMode) {
      config.onModeChange?.(
        preferredMode,
        bridge.mode,
        degradeReasons.join('; ') || 'Fallback to lower execution mode',
      );
    }

    const instance = new Hyperion(config, bridge, renderer);
    engineRef = instance;
    instance.inputManager.attach(config.canvas, { autoFocus: false });
    if (config.plugins) {
      for (const plugin of config.plugins) {
        instance.use(plugin);
      }
    }
    return instance;
  }

  /** Compile-time WASM features reported by the loaded engine build. */
  get wasmFeatures(): WasmFeatures {
    return this.bridge.wasmFeatures ?? EMPTY_WASM_FEATURES;
  }

  /** The execution mode label (e.g., "A", "B", "C"). */
  get mode(): string {
    return this.bridge.mode;
  }

  /** Active command transport backing this engine (`'sab'`, `'transferable'`, or `'direct'`). */
  get transport(): ActiveTransport {
    if (this.bridge.transport) return this.bridge.transport;
    return this.bridge.mode === ExecutionMode.SingleThread ? 'direct' : 'sab';
  }

  /** Cross-origin isolation / COEP diagnostics and transport recommendation (C9.1). */
  get crossOriginDiagnostics(): CrossOriginDiagnostics {
    return diagnoseCrossOriginIsolation(detectCapabilities());
  }

  /**
   * Whether this engine instance has an active WebGPU renderer (either on
   * the main thread in Mode B/C or in the Mode A Render Worker). `false` when
   * created with `{ headless: true }` or `fromParts(..., null)`.
   */
  get hasRenderer(): boolean {
    return Boolean(this.renderer || this.bridge.hasRemoteRenderer);
  }

  /** High-level camera API with zoom support. */
  get cam(): CameraAPI {
    return this.cameraApi;
  }

  /** Low-level numeric ID interface for bulk or performance-critical operations. */
  get raw(): RawAPI {
    return this.rawApi;
  }

  /** Installed plugin registry. */
  get plugins(): PluginRegistry {
    return this.pluginRegistry;
  }

  /** Prefab registry for declarative entity composition. */
  get prefabs(): PrefabRegistry {
    return this.prefabRegistry;
  }

  /** Unified manifest-driven asset manager (`Assets`, C12.3). */
  get assets(): AssetManager {
    return this.assetManager;
  }

  /** Scene lifecycle, additive scenes, transitions, and JSON serialization manager (C12.2). */
  get scenes(): SceneManager {
    return this.sceneManager;
  }

  /** Input manager for keyboard, pointer, and scroll state. */
  get input(): InputManager {
    return this.inputManager;
  }

  /** Audio manager for loading and playing sounds with 2D spatial audio. */
  get audio(): AudioManager {
    return this.audioManager;
  }

  /** Physics API for collision events, sensor callbacks, and scene queries. */
  get physics(): PhysicsAPI {
    return this.physicsApi;
  }

  /**
   * 2D lighting (Phase 17).
   *
   * Individual lights are entities — `engine.spawn().light({...})`. This
   * sub-API is only the engine-wide state: which backend runs, the ambient
   * term, and the quality knobs.
   */
  get lighting(): LightingAPI {
    return this.lightingApi;
  }

  /** Managed MSDF & dynamic runtime glyph text system (C5.2). */
  get text(): TextManager {
    return this.textManager;
  }

  /**
   * Debug API for time-travel recording controls.
   * Start/stop command recording to produce a CommandTape snapshot.
   * Returns null in production builds (__DEV__ === false) to enable
   * tree-shaking of debug/replay modules.
   */
  get debug() {
    if (typeof __DEV__ === 'undefined' || !__DEV__) return null;
    const self = this;
    return {
      get isRecording(): boolean {
        return self.recorder !== null;
      },
      startRecording(config?: {
        maxEntries?: number;
        captureInitialSnapshot?: boolean;
        snapshotIntervalTicks?: number;
      }): void {
        if (self.recorder) return;
        const features = self.wasmFeatures;
        const startTick = self.bridge.latestRenderState?.tickCount ?? 0;
        self.recordingTick = startTick;
        const recorder = new CommandTapeRecorder({
          maxEntries: config?.maxEntries,
          tickRate: FIXED_TIMESTEP,
          startTick,
          wasmFeatures: features,
          ...(features.physics2d ? { physicsConfig: self.config.physicsConfig } : {}),
        });
        self.recorder = recorder;
        self.bridge.commandBuffer.setRecordingTap((type, entityId, payload, flags) => {
          recorder.record({
            tick: self.recordingTick,
            timestamp: performance.now(),
            type,
            entityId,
            payload: new Uint8Array(payload),
            ...(flags ? { flags } : {}),
          });
        });
        if (config?.captureInitialSnapshot !== false && self.entityCount > 0 && self.bridge.snapshotCreate) {
          void self.bridge.snapshotCreate().then((snap) => {
            if (snap && self.recorder === recorder) {
              recorder.setInitialSnapshot(snap.wasmBytes, startTick);
            }
          }).catch(() => {});
        }
      },
      async startRecordingAsync(config?: {
        maxEntries?: number;
        captureInitialSnapshot?: boolean;
        snapshotIntervalTicks?: number;
      }): Promise<void> {
        if (self.recorder) return;
        const features = self.wasmFeatures;
        const startTick = self.bridge.latestRenderState?.tickCount ?? 0;
        self.recordingTick = startTick;
        let initialSnapshot: Uint8Array | undefined;
        if (config?.captureInitialSnapshot !== false && self.entityCount > 0 && self.bridge.snapshotCreate) {
          const snap = await self.bridge.snapshotCreate();
          if (snap) initialSnapshot = snap.wasmBytes;
        }
        if (self.recorder) return;
        const recorder = new CommandTapeRecorder({
          maxEntries: config?.maxEntries,
          tickRate: FIXED_TIMESTEP,
          startTick,
          ...(initialSnapshot ? { initialSnapshot } : {}),
          wasmFeatures: features,
          ...(features.physics2d ? { physicsConfig: self.config.physicsConfig } : {}),
        });
        self.recorder = recorder;
        self.bridge.commandBuffer.setRecordingTap((type, entityId, payload, flags) => {
          recorder.record({
            tick: self.recordingTick,
            timestamp: performance.now(),
            type,
            entityId,
            payload: new Uint8Array(payload),
            ...(flags ? { flags } : {}),
          });
        });
      },
      stopRecording(): CommandTape | null {
        if (!self.recorder) return null;
        const tape = self.recorder.stop();
        self.recorder = null;
        self.lastRecordedTape = tape;
        self.bridge.commandBuffer.setRecordingTap(null);
        return tape;
      },
      loadTape(
        tape: CommandTape,
        opts?: ReplayPlayerOptions & { snapshotIntervalTicks?: number; maxSnapshots?: number },
      ): void {
        self.replaySnapshots = new SnapshotManager({
          intervalTicks: opts?.snapshotIntervalTicks ?? 30,
          maxSnapshots: opts?.maxSnapshots ?? 32,
          snapshotCreateAsync: self.bridge.snapshotCreate
            ? async () => {
                const snap = await self.bridge.snapshotCreate!();
                return snap ? snap.wasmBytes : new Uint8Array(0);
              }
            : undefined,
        });
        let pendingBatch: Uint8Array | null = null;
        self.replayPlayer = new ReplayPlayer(
          tape,
          {
            reset: async () => {
              pendingBatch = null;
              if (self.bridge.reset) {
                await self.bridge.reset();
                self.syncAfterReplay(self.bridge.latestRenderState?.entityIds ?? []);
              }
            },
            restoreSnapshot: async (data) => {
              pendingBatch = null;
              if (!self.bridge.snapshotRestore) {
                throw new Error('Active bridge does not support snapshotRestore()');
              }
              const res = await self.bridge.snapshotRestore(data);
              if (!res.ok) {
                throw new Error('Failed to restore replay snapshot');
              }
              self.syncAfterReplay(res.entityIds);
            },
            pushCommands: (data) => {
              pendingBatch = data;
            },
            update: async (dt) => {
              if (self.bridge.replayCommands) {
                const batch = pendingBatch ?? new Uint8Array(0);
                pendingBatch = null;
                const res = await self.bridge.replayCommands(batch, 1);
                self.syncAfterReplay(res.entityIds);
              } else {
                pendingBatch = null;
                self.bridge.tick(dt);
                self.syncAfterReplay(self.bridge.latestRenderState?.entityIds ?? []);
              }
            },
          },
          {
            wasmFeatures: opts?.wasmFeatures ?? self.wasmFeatures,
            physicsConfig: opts?.physicsConfig ?? self.config.physicsConfig,
            ...(opts?.onMismatch ? { onMismatch: opts.onMismatch } : {}),
          },
        );
      },
      exportTapeJson(tape?: CommandTape): string {
        const target = tape ?? self.lastRecordedTape;
        if (!target) throw new Error('No CommandTape available to export');
        return serializeCommandTapeJson(target);
      },
      exportTapeBinary(tape?: CommandTape): Uint8Array {
        const target = tape ?? self.lastRecordedTape;
        if (!target) throw new Error('No CommandTape available to export');
        return serializeCommandTapeBinary(target);
      },
      importTape(raw: string | Uint8Array): CommandTape {
        return typeof raw === 'string'
          ? deserializeCommandTape(raw)
          : deserializeCommandTapeBinary(raw);
      },
      async seek(tick: number): Promise<number> {
        if (!self.replayPlayer) throw new Error('No CommandTape loaded. Call debug.loadTape() first.');
        const current = await self.replayPlayer.seek(tick, self.replaySnapshots ?? undefined);
        self.recordingTick = self.bridge.latestRenderState?.tickCount ?? current;
        return current;
      },
      async replayFromTick(fromTick: number, toTick?: number): Promise<number> {
        if (!self.replayPlayer) throw new Error('No CommandTape loaded. Call debug.loadTape() first.');
        const current = await self.replayPlayer.replayFromTick(fromTick, toTick, self.replaySnapshots ?? undefined);
        self.recordingTick = self.bridge.latestRenderState?.tickCount ?? current;
        return current;
      },
      async stepForward(steps = 1): Promise<number> {
        if (!self.replayPlayer) throw new Error('No CommandTape loaded. Call debug.loadTape() first.');
        const current = await self.replayPlayer.stepForward(steps, self.replaySnapshots ?? undefined);
        self.recordingTick = self.bridge.latestRenderState?.tickCount ?? current;
        return current;
      },
      async stepBackward(steps = 1): Promise<number> {
        if (!self.replayPlayer) throw new Error('No CommandTape loaded. Call debug.loadTape() first.');
        const current = await self.replayPlayer.stepBackward(steps, self.replaySnapshots ?? undefined);
        self.recordingTick = self.bridge.latestRenderState?.tickCount ?? current;
        return current;
      },
      get timeTravel(): {
        loaded: boolean;
        currentTick: number;
        startTick: number;
        endTick: number;
        snapshotCount: number;
      } {
        if (!self.replayPlayer) {
          return { loaded: false, currentTick: 0, startTick: 0, endTick: 0, snapshotCount: 0 };
        }
        return {
          loaded: true,
          currentTick: self.replayPlayer.currentTick,
          startTick: self.replayPlayer.startTick,
          endTick: self.replayPlayer.endTick,
          snapshotCount: self.replaySnapshots?.count ?? 0,
        };
      },
      /**
       * Reads pixels of the NEXT rendered frame: `scene-hdr` and `light-buffer`
       * in linear HDR, the `swapchain` as displayed (0-1). Points in world
       * units (placed with that frame's camera) or UV. Works across Mode A/B/C
       * via either the main-thread renderer or Render Worker Command Channel;
       * rejects in headless builds and while paused. An empty world renders too
       * (its frame is the clear).
       */
      probe(request: PixelProbeRequest): Promise<PixelProbeResult> {
        if (self.loop.paused) return Promise.reject(new Error(PROBE_PAUSED));
        const probe = self.renderer?.debugProbe;
        if (probe) return probe.pixels(request);
        if (self.bridge.debugProbePixels) {
          self.syncRenderWorkerState();
          return self.bridge.debugProbePixels(request);
        }
        return Promise.reject(new Error(NO_DEBUG_PROBE));
      },
      /**
       * Reads the `entity-transforms` rows back at the next rendered frame,
       * next to the CPU rows of that frame and whether it used the scatter
       * upload. Same availability as `probe`.
       */
      readEntityTransforms(): Promise<TransformsProbeResult> {
        if (self.loop.paused) return Promise.reject(new Error(PROBE_PAUSED));
        const probe = self.renderer?.debugProbe;
        if (probe) return probe.transforms();
        if (self.bridge.debugProbeTransforms) {
          self.syncRenderWorkerState();
          return self.bridge.debugProbeTransforms();
        }
        return Promise.reject(new Error(NO_DEBUG_PROBE));
      },
      /**
       * Reads the transparent sort of the NEXT rendered frame (design
       * 2026-09-27 §6.5): the gathered keys and slots, `digitBase`, the header
       * counts and the sorted order, next to a copy of that frame's CPU rows.
       * Rejects when that frame's sort did not run (no transparent entity), on
       * a GPU error in the frame, and, like `probe`, without a renderer
       * of a dev build or while paused. N calls read N consecutive frames.
       */
      readTransparentSort(): Promise<TransparentSortReadback> {
        if (self.loop.paused) return Promise.reject(new Error(PROBE_PAUSED));
        const probe = self.renderer?.sortProbe;
        if (probe) return probe.request();
        if (self.bridge.debugProbeSort) {
          self.syncRenderWorkerState();
          return self.bridge.debugProbeSort();
        }
        return Promise.reject(new Error(NO_DEBUG_PROBE));
      },
      /**
       * The texture tiers' layer counts now (round step 8): per tier, used
       * (the reserved layer 0 included) and allocated, primary and rgba8
       * overflow. `null` when headless.
       */
      textureTiers(): TextureTiersState | null {
        const tm = self.renderer?.textureManager;
        if (tm) {
          return {
            compressedFormat: tm.compressedFormat,
            tiers: TIER_SIZES.map((size, tier) => ({
              size,
              layers: tm.getLayerCount(tier),
              allocated: tm.getAllocatedLayers(tier),
              overflowLayers: tm.getOverflowLayerCount(tier),
              overflowAllocated: tm.getOverflowAllocatedLayers(tier),
            })),
          };
        }
        return self.bridge.textureTiers ?? null;
      },
      /** Subscribe to uncaptured GPU errors (main-thread device or Mode A Render Worker). */
      onGpuUncapturedError(cb: (message: string) => void): (() => void) | null {
        const device = self.renderer?.device;
        if (device && typeof device.addEventListener === 'function') {
          const handler = (event: Event) => {
            cb((event as GPUUncapturedErrorEvent).error?.message ?? event.type);
          };
          device.addEventListener('uncapturederror', handler);
          return () => device.removeEventListener('uncapturederror', handler);
        }
        if (self.bridge.onGpuUncapturedError) {
          return self.bridge.onGpuUncapturedError(cb);
        }
        return null;
      },
      /**
       * Toggle physics debug rendering (Phase 16). Sends CommandType 47;
       * only effective on physics-debug WASM builds (no-op otherwise).
       */
      setPhysicsDebugRender(enabled: boolean): void {
        self.bridge.commandBuffer.setPhysicsDebugRender(enabled);
      },
      /**
       * Determinism harness (Phase 16): canonical FNV-1a 64 state hash.
       * Resolves null on non-dev-tools WASM builds.
       */
      stateHash(): Promise<bigint | null> {
        return self.bridge.getStateHash?.() ?? Promise.resolve(null);
      },
      /**
       * Read and decode real WASM TLV components for an entity (`dev-tools` builds only).
       * Returns `null` when the loaded WASM build lacks `dev-tools`, or `[]` if the entity is unmapped.
       */
      async getEntityComponents(entityId: number): Promise<ParsedComponent[] | null> {
        if (!self.bridge.debugGetComponents) return null;
        const bytes = await self.bridge.debugGetComponents(entityId >>> 0);
        if (bytes === null) return null;
        if (bytes.byteLength === 0) return [];
        return parseTLV(bytes);
      },
    };
  }

  /**
   * Picking & Interaction 2.0 API (C7.3): `hitTest`, `hitTestAll`, `queryRect`,
   * `queryScreenRect`, `queryCircle`, `pickable`/`interactive`/`hitLayer`,
   * scene-graph pointer bubbling, and `gpuPick`/`gpuPickRect`.
   */
  get picking(): PickingSystem {
    this.checkDestroyed();
    return this.pickingSystem;
  }

  private cssRectToGpuPick(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    alphaThreshold: number | undefined,
    singlePixel: boolean,
  ): GpuPickRequest | null {
    const [devW, devH] = this.viewportSize;
    const canvas = this.config.canvas;
    const hasCssSize = Boolean(canvas && canvas.clientWidth > 0 && canvas.clientHeight > 0);
    const cssW = hasCssSize ? canvas.clientWidth : devW;
    const cssH = hasCssSize ? canvas.clientHeight : devH;
    if (devW <= 0 || devH <= 0 || cssW <= 0 || cssH <= 0) return null;
    const scaleX = devW / cssW;
    const scaleY = devH / cssH;
    if (singlePixel) {
      const px = Math.floor(x0 * scaleX);
      const py = Math.floor(y0 * scaleY);
      if (px < 0 || py < 0 || px >= devW || py >= devH) return null;
      return { x: px, y: py, width: 1, height: 1, alphaThreshold };
    }
    const cx0 = Math.max(0, Math.min(devW, Math.floor(Math.min(x0, x1) * scaleX)));
    const cy0 = Math.max(0, Math.min(devH, Math.floor(Math.min(y0, y1) * scaleY)));
    const cx1 = Math.max(0, Math.min(devW, Math.ceil(Math.max(x0, x1) * scaleX)));
    const cy1 = Math.max(0, Math.min(devH, Math.ceil(Math.max(y0, y1) * scaleY)));
    if (cx1 <= cx0 || cy1 <= cy0) return null;
    return { x: cx0, y: cy0, width: cx1 - cx0, height: cy1 - cy0, alphaThreshold };
  }

  private dispatchGpuPickRect(req: GpuPickRequest): Promise<number[]> {
    if (this.renderer?.gpuPickRect) {
      const p = this.renderer.gpuPickRect(req);
      if (this.loop.paused && this.bridge.latestRenderState) {
        this.renderer.render(this.bridge.latestRenderState, this.camera, 0);
      } else if (this.loop.renderMode === 'on-demand') {
        this.requestRender();
      }
      return p;
    }
    if (this.bridge.gpuPickRect) {
      return this.bridge.gpuPickRect(req);
    }
    return Promise.resolve([]);
  }

  /** World-space bounding box of all currently selected live entities (`null` if none). */
  getSelectionBounds(): SelectionBounds | null {
    this.checkDestroyed();
    const sel = this.selection;
    const state = this.bridge.latestRenderState;
    if (!sel || !state || state.entityCount === 0 || !state.entityIds) return null;
    return sel.getBounds(state.transforms, state.bounds, state.entityIds, state.entityCount);
  }

  /**
   * Install a plugin. The plugin's `install()` callback is invoked
   * immediately with a PluginContext providing sub-APIs for systems,
   * events, input, rendering (A/B/C parity), GPU resources, and storage.
   */
  use(plugin: HyperionPlugin): void {
    this.checkDestroyed();
    const hasWorkerRendering = Boolean(
      !this.renderer && (
        this.bridge.hasRemoteRenderer
        || this.bridge.registerWorkerPass
        || this.bridge.registerMaterial
        || this.bridge.registerPrimitiveType
        || this.bridge.addPostProcessPass
      ),
    );
    const workerRendering: WorkerRenderingBridge | undefined = hasWorkerRendering
      ? {
          registerWorkerPass: (name, moduleUrl, params) => this.bridge.registerWorkerPass?.(name, moduleUrl, params),
          updateWorkerPass: (name, params) => this.bridge.updateWorkerPass?.(name, params),
          unregisterWorkerPass: (name) => this.bridge.unregisterWorkerPass?.(name),
          registerMaterial: (id, desc) => this.bridge.registerMaterial?.(id, desc),
          updateMaterialUniforms: (id, uniforms) => this.bridge.updateMaterialUniforms?.(id, uniforms),
          unregisterMaterial: (id) => this.bridge.unregisterMaterial?.(id),
          registerPrimitiveType: (typeId, wgslSource) => this.bridge.registerPrimitiveType?.(typeId, wgslSource),
          addPostProcessPass: (name, wgslSource, uniforms) => this.bridge.addPostProcessPass?.(name, wgslSource, uniforms),
          updatePostProcessUniforms: (name, uniforms) => this.bridge.updatePostProcessUniforms?.(name, uniforms),
          removePostProcessPass: (name) => this.bridge.removePostProcessPass?.(name),
        }
      : undefined;
    const ctx = new PluginContext({
      engine: this,
      loop: this.loop,
      eventBus: this.eventBus,
      renderer: this.renderer,
      input: this.inputManager,
      storageMaps: this.sharedStorageMaps,
      ...(workerRendering ? { workerRendering } : {}),
    });
    this.pluginRegistry.install(plugin, ctx);
    this.eventBus.emit('plugin:installed', { name: plugin.name });
  }

  /**
   * Uninstall a plugin by name, invoking its cleanup and automatically
   * disposing all context-tracked hooks, listeners, passes, GPU objects, and maps.
   */
  unuse(name: string, options?: PluginUninstallOptions): void {
    this.checkDestroyed();
    const existed = this.pluginRegistry.has(name);
    this.pluginRegistry.uninstall(name, options);
    if (existed) {
      this.eventBus.emit('plugin:uninstalled', { name });
    }
  }

  /** Access the typed engine event bus (`entity:spawned`, `entity:released`, `resize`, etc., C4.5). */
  get events(): EventBus<HyperionEventMap> {
    return this.eventBus;
  }

  /** Register a hook to run during a specific game loop phase (lower priority runs earlier). */
  addHook(phase: HookPhase, fn: HookFn, priority = 0): void {
    this.loop.addHook(phase, fn, priority);
  }

  /** Remove a previously registered game loop hook. */
  removeHook(phase: HookPhase, fn: HookFn): void {
    this.loop.removeHook(phase, fn);
  }

  /** Live engine statistics snapshot. */
  get stats(): HyperionStats {
    return {
      fps: this.loop.fps,
      entityCount: this.entityCount,
      mode: this.mode,
      tickCount: this.bridge.latestRenderState?.tickCount ?? 0,
      overflowCount: this.bridge.commandBuffer.overflowCount ?? this.bridge.commandBuffer.pendingCount,
      rejectedCommands: this.bridge.rejectedCommands ?? 0,
      droppedCommandBytes: this.bridge.droppedCommandBytes ?? 0,
      frameDt: this.loop.frameDt,
      frameTimeAvg: this.loop.frameTimeAvg,
      frameTimeMax: this.loop.frameTimeMax,
    };
  }

  /** Memory statistics snapshot. */
  get memoryStats(): MemoryStats {
    return {
      wasmHeapBytes: this.bridge.wasmHeapBytes ?? 0,
      gpuBufferBytes: this.renderer?.gpuBufferBytes ?? this.bridge.gpuBufferBytes ?? 0,
      gpuTextureBytes: this.renderer?.gpuTextureBytes ?? this.bridge.gpuTextureBytes ?? 0,
      entityMapUtilization: this.entityCount / this.config.maxEntities,
      entityMapCapacity: this.bridge.entityMapCapacity ?? 0,
      tierUtilization: this.renderer?.textureManager?.getTierUtilization?.() ?? this.bridge.tierUtilization ?? [],
    };
  }

  /**
   * Spawn a new entity and return its handle.
   * The handle provides a fluent builder API for setting components.
   * `spawn({ mode: '2d' })` makes a Transform2D entity (see `SpawnOptions`).
   */
  spawn(options?: SpawnOptions): EntityHandle {
    this.checkDestroyed();
    const is2D = spawnIs2D(options);
    if (this.entityCount >= this.config.maxEntities) {
      throw new Error(
        `Entity limit reached (${this.config.maxEntities}). ` +
        `Destroy existing entities before spawning more.`,
      );
    }
    const id = this.allocateId('handle');
    this.bridge.commandBuffer.spawnEntity(id, is2D);
    this.entityCount++;

    const hierarchyHooks = this.entityHooks();
    const handle = new EntityHandle(
      id,
      this.bridge.commandBuffer,
      this.immediateState,
      this.releaseHandle,
      is2D,
      hierarchyHooks,
      this.createReadbackContext(),
    );
    this.handlesById.set(id, handle);
    this.leakDetector.register(handle, id);
    this.eventBus.emit('entity:spawned', id);
    return handle;
  }

  /**
   * O(1) lookup from external entity ID to dense GPU SoA slot (`-1` if absent or before first upload).
   * Rebuilds an internal hash map only when `entityIdsGeneration` (or backing buffer identity) changes.
   */
  slotOf(extId: number): number {
    this.checkDestroyed();
    const state = this.bridge.latestRenderState;
    if (!state || state.entityCount <= 0) return -1;
    const gen = state.entityIdsGeneration ?? 0;
    if (
      gen !== this.slotCacheGen
      || state.entityIds !== this.slotCacheIdsRef
      || state.entityCount !== this.slotCacheCount
    ) {
      this.slotCache.clear();
      const ids = state.entityIds;
      const n = Math.min(state.entityCount, ids.length);
      for (let i = 0; i < n; i++) {
        this.slotCache.set(ids[i], i);
      }
      this.slotCacheGen = gen;
      this.slotCacheIdsRef = ids;
      this.slotCacheCount = state.entityCount;
    }
    return this.slotCache.get(extId) ?? -1;
  }

  /**
   * Return the {@link EntityHandle} for a live handle-owned entity ID, lazily materializing
   * one after `restoreSnapshot()`. Returns `null` for dead, unknown, or `RawAPI`-owned IDs.
   */
  getEntity(id: number): EntityHandle | null {
    this.checkDestroyed();
    if (this.ids.ownerOf(id) !== 'handle') return null;
    const existing = this.handlesById.get(id);
    if (existing && existing.alive) return existing;
    const hierarchyHooks = this.entityHooks();
    const handle = new EntityHandle(
      id,
      this.bridge.commandBuffer,
      this.immediateState,
      this.releaseHandle,
      spawnIs2D(),
      hierarchyHooks,
      this.createReadbackContext(),
    );
    this.handlesById.set(id, handle);
    this.leakDetector.register(handle, id);
    return handle;
  }

  /** Return all currently live handle-owned entities (C12.2). */
  getEntities(): EntityHandle[] {
    this.checkDestroyed();
    const out: EntityHandle[] = [];
    for (const handle of this.handlesById.values()) {
      if (handle.alive) out.push(handle);
    }
    return out;
  }

  /** @internal Collect all plugin/entity storage data entries for a single entity ID. */
  _getEntityData(id: number): Record<string, unknown> | undefined {
    let out: Record<string, unknown> | undefined;
    for (const [key, map] of this.sharedStorageMaps) {
      if (map.has(id)) {
        if (!out) out = {};
        out[key] = map.get(id);
      }
    }
    return out;
  }

  /** @internal Read-only extended render state entry for `SceneSerializer`. */
  _getEntityRenderState(id: number) {
    return this.entityRenderState.getEntry(id);
  }

  private entityHooks(): EntityHierarchyHooks {
    return {
      onSetParent: (cid, pid) => this.recordParentLink(cid, pid),
      onDestroyRecursive: (h) => this.releaseSubtree(h),
      onSetBlendMode: (id, mode) => this.entityRenderState.setBlendMode(id, mode),
      onSetAlphaTest: (id, threshold) => this.entityRenderState.setAlphaTest(id, threshold),
      onSetClipRect: (id, rect) => {
        if (rect === null) this.entityRenderState.clearClipRect(id);
        else this.entityRenderState.setClipRect(id, rect);
      },
      onSetStencil: (id, cfg) => {
        if (cfg === null) this.entityRenderState.clearStencil(id);
        else this.entityRenderState.setStencil(id, cfg);
      },
      onSetAlphaMask: (id, tex) => this.entityRenderState.setAlphaMask(id, tex),
      onSetMaterial: (id, matId) => this.entityRenderState.setMaterial(id, matId),
      onSetCustomPrimType: (id, pt) => this.entityRenderState.setCustomPrimType(id, pt),
      onSetExtraParams: (id, z, w) => this.entityRenderState.setExtraParams(id, z, w),
      onSetMeshHandle: (id, mh) => this.entityRenderState.setMeshHandle(id, mh),
      onSetNormalMap: (id, tex) => this.entityRenderState.setNormalMap(id, tex),
      onSetEmissiveMap: (id, tex, intensity) => {
        this.entityRenderState.setEmissiveMap(id, tex);
        if (intensity !== undefined) this.entityRenderState.setEmissiveIntensity(id, intensity);
      },
      onSetSpecular: (id, packed) => this.entityRenderState.setSpecular(id, packed),
      onSetReceiverLayers: (id, mask) => this.entityRenderState.setReceiverLayers(id, mask),
      onSetOccluderLayers: (id, mask) => this.entityRenderState.setOccluderLayers(id, mask),
      onSetLightShadowParams: (id, sa, sh) => this.entityRenderState.setLightShadowParams(id, sa, sh),
      onCreateMesh: (data) => (this.renderer || this.bridge.createMesh ? this.createMesh(data) : null),
      onDestroyMesh: (mh) => { this.destroyMesh(mh as MeshHandle); },
      onSetText: (id, content, opts) => { this.textManager.setText(id, content, opts); },
      onDestroyText: (id) => { this.textManager.destroyText(id); },
      onUploadGradientLut: (bytes, width, onAsyncReady) => {
        if (this.renderer) {
          const handle = this.renderer.textureManager.createDynamicTexture(width, 1, {
            colorSpace: 'srgb',
            filter: 'linear',
          });
          this.renderer.textureManager.updateTexture(handle, bytes);
          return handle;
        }
        if (this.bridge.createDynamicTexture && this.bridge.updateTexture) {
          void this.bridge.createDynamicTexture(width, 1, {
            colorSpace: 'srgb',
            filter: 'linear',
          }).then((handle) => {
            if (this.destroyed) {
              this.bridge.unloadTexture?.(handle);
              return;
            }
            this.bridge.updateTexture?.(handle, bytes);
            onAsyncReady?.(handle);
          }).catch(() => {});
        }
        return null;
      },
      onReleaseOwnedTexture: (handle) => {
        if (this.destroyed) return;
        if (this.renderer) this.renderer.textureManager.unloadTexture(handle);
        else this.bridge.unloadTexture?.(handle);
      },
      onDataGet: (id, key) => this.sharedStorageMaps.get(key)?.get(id),
      onDataSet: (id, key, val) => {
        let map = this.sharedStorageMaps.get(key);
        if (!map) {
          map = new Map();
          this.sharedStorageMaps.set(key, map);
        }
        map.set(id, val);
      },
      onSetPickable: (id, v) => this.pickingSystem.setPickable(id, v),
      onSetInteractive: (id, v) => this.pickingSystem.setInteractive(id, v),
      onSetHitLayer: (id, mask) => this.pickingSystem.setHitLayer(id, mask),
      onSetCursor: (id, cursor) => this.pickingSystem.setCursor(id, cursor),
      onEntityPointer: (id, type, fn) => this.pickingSystem.on(id, type, fn),
    };
  }

  private createReadbackContext(): EntityReadbackContext {
    return {
      slotOf: (id) => this.slotOf(id),
      getRenderState: () => this.bridge.latestRenderState,
      getTickCount: () => this.readbackTick,
      getParentId: (id) => this.parentOf.get(id) ?? 0xFFFFFFFF,
      getChildren: (id) => {
        const set = this.childrenOf.get(id);
        return set ? [...set] : [];
      },
    };
  }

  /**
   * Frees a destroyed handle's slot: its `destroy()` calls this once. The
   * handle is not recycled, so a stale reference can never alias a newer
   * entity; its id goes into quarantine (EntityIdAllocator).
   */
  private readonly releaseHandle = (handle: EntityHandle): void => {
    this.leakDetector.unregister(handle);
    this.handlesById.delete(handle.id);
    this.unlinkEntityFromHierarchy(handle.id);
    this.entityCount--;
    this.ids.free(handle.id);
    this.forgetId(handle.id);
  };

  private recordParentLink(childId: number, parentId: number): void {
    const prev = this.parentOf.get(childId);
    if (prev !== undefined) {
      const siblings = this.childrenOf.get(prev);
      siblings?.delete(childId);
      if (siblings && siblings.size === 0) this.childrenOf.delete(prev);
      this.parentOf.delete(childId);
    }
    if (parentId === 0xFFFFFFFF || parentId === childId) {
      this.entityRenderState.setParent(childId, 0xFFFFFFFF);
      return;
    }
    // Reject cycles on TS side so subtree traversal never loops.
    let cur: number | undefined = parentId;
    while (cur !== undefined) {
      if (cur === childId) return;
      cur = this.parentOf.get(cur);
    }
    this.parentOf.set(childId, parentId);
    this.entityRenderState.setParent(childId, parentId);
    let children = this.childrenOf.get(parentId);
    if (!children) {
      children = new Set();
      this.childrenOf.set(parentId, children);
    }
    children.add(childId);
  }

  private unlinkEntityFromHierarchy(id: number): void {
    this.recordParentLink(id, 0xFFFFFFFF);
    const children = this.childrenOf.get(id);
    if (children) {
      for (const cid of children) {
        if (this.parentOf.get(cid) === id) {
          this.parentOf.delete(cid);
          this.entityRenderState.setParent(cid, 0xFFFFFFFF);
        }
      }
      this.childrenOf.delete(id);
    }
  }

  private collectDescendantsBfs(rootId: number): number[] {
    const descendants: number[] = [];
    const visited = new Set<number>([rootId]);
    const queue: number[] = [rootId];
    for (let i = 0; i < queue.length; i++) {
      const cur = queue[i];
      const children = this.childrenOf.get(cur);
      if (!children) continue;
      for (const cid of children) {
        if (!visited.has(cid)) {
          visited.add(cid);
          descendants.push(cid);
          queue.push(cid);
        }
      }
    }
    return descendants;
  }

  private releaseSubtree(rootHandle: EntityHandle): void {
    this.freeSubtreeEntities(rootHandle.id, rootHandle);
  }

  private clearHierarchyAndHandles(): void {
    for (const map of this.sharedStorageMaps.values()) {
      map.clear();
    }
    for (const handle of this.handlesById.values()) {
      this.leakDetector.unregister(handle);
      handle._markCascadeDestroyed();
    }
    this.handlesById.clear();
    this.parentOf.clear();
    this.childrenOf.clear();
    this.pendingRecursiveDespawns.clear();
    this.entityRenderState.clear();
    this.pickingSystem.clear();
    this.slotCache.clear();
    this.slotCacheGen = -1;
    this.slotCacheIdsRef = null;
    this.slotCacheCount = -1;
  }

  /**
   * Allocates an external id. A reused one is scrubbed again first: state can
   * be set on an id after it was freed (a selection from a pick on the
   * previous frame's state, an emitter), and none of it may reach the new
   * entity.
   */
  private allocateId(owner: IdOwner): number {
    const reused = this.ids.willReuseNext;
    const id = this.ids.allocate(owner);
    if (reused) {
      this.forgetId(id);
      this.physicsApi._forgetEntity(id);
    }
    return id;
  }

  private allocateRawId(): number {
    if (this.entityCount >= this.config.maxEntities) {
      throw new Error(
        `Entity limit reached (${this.config.maxEntities}). ` +
        `Destroy existing entities before spawning more.`,
      );
    }
    const id = this.allocateId('raw');
    this.entityCount++;
    this.eventBus.emit('entity:spawned', id);
    return id;
  }

  /** `raw.despawn(id)`: returns whether the despawn should be sent. */
  private releaseRawId(id: number): boolean {
    const owner = this.ids.ownerOf(id);
    if (owner === 'handle') {
      throw new Error(`Entity ${id} belongs to an EntityHandle: destroy it with handle.destroy(), not raw.despawn().`);
    }
    if (owner === null) {
      if (!this.warnedRawDespawn && typeof __DEV__ !== 'undefined' && __DEV__) {
        this.warnedRawDespawn = true;
        console.warn(`[Hyperion] raw.despawn(${id}): not a live entity (already despawned, or never spawned). Ignored; further ones are silent.`);
      }
      return false;
    }
    this.unlinkEntityFromHierarchy(id);
    this.entityCount--;
    this.ids.free(id);
    this.forgetId(id);
    return true;
  }

  /** `raw.despawnRecursive(id)`: frees root + descendants and emits DespawnRecursive. */
  private releaseRawSubtree(rootId: number): boolean {
    const owner = this.ids.ownerOf(rootId);
    if (owner === 'handle') {
      throw new Error(`Entity ${rootId} belongs to an EntityHandle: destroy it with handle.despawnRecursive(), not raw.despawnRecursive().`);
    }
    if (owner === null) {
      if (!this.warnedRawDespawn && typeof __DEV__ !== 'undefined' && __DEV__) {
        this.warnedRawDespawn = true;
        console.warn(`[Hyperion] raw.despawnRecursive(${rootId}): not a live entity (already despawned, or never spawned). Ignored; further ones are silent.`);
      }
      return false;
    }
    this.freeSubtreeEntities(rootId, null);
    return true;
  }

  private freeSubtreeEntities(rootId: number, rootHandle: EntityHandle | null): void {
    const descendants = this.collectDescendantsBfs(rootId);
    const queue = this.pendingRecursiveDespawns.get(rootId) ?? [];
    queue.push(descendants);
    this.pendingRecursiveDespawns.set(rootId, queue);

    // Emit command BEFORE freeing/clearing so setDespawnRecursiveWrittenListener finds queued descendants.
    this.bridge.commandBuffer.despawnRecursive(rootId);

    for (const id of [rootId, ...descendants]) {
      const h = id === rootId ? rootHandle : this.handlesById.get(id);
      if (h) {
        this.leakDetector.unregister(h);
        this.handlesById.delete(id);
        h._markCascadeDestroyed();
      }
      this.unlinkEntityFromHierarchy(id);
      if (this.ids.isLive(id)) {
        this.entityCount--;
        this.ids.free(id);
        this.forgetId(id);
      }
    }
  }

  private forgetId(id: number): void {
    this.immediateState.forgetEntity(id);
    this.entityRenderState.deleteEntity(id);
    for (const map of this.sharedStorageMaps.values()) {
      map.delete(id);
    }
    this.selection?.deselect(id);
    this.pickingSystem.forgetEntity(id);
    this.audioManager._forgetEntity(id);
    this.renderer?.particleSystem.forgetEntity(id);
    this.bridge.forgetParticleEntity?.(id);
    this.textManager.destroyText(id);
  }

  /**
   * Load a single texture from a URL (`blob:` and `data:` URLs too). Returns a
   * packed TextureHandle (overflow << 31 | tier << 16 | layer) for
   * `entity.texture(handle)`: a quad's image, a sprite light's cookie, shown
   * upright (the image keeps its row order: nothing is flipped at upload;
   * see `EntityHandle.texture`). A PNG
   * or JPEG is resized to the square of the smallest tier that holds its
   * larger side (64, 128, 256 or 512 px; a larger image to 512) and, on a
   * device with a compressed format (BC7/ASTC), goes to the rgba8 overflow
   * tiers. `tier` (0-3), when given, forces the tier of a load that fetches:
   * a PNG or JPEG is then resized to that tier's square whatever its own size
   * (a 512-px image loaded with tier 0 is stored at 64 px; a KTX2 is never
   * resized). The URL + options (`cacheKey`) deduplicate both resolved and
   * in-flight loads: a cached or concurrent load sharing the same `cacheKey`
   * reuses one fetch and one texture layer (incrementing its refcount), valid
   * in this session only. So await the handle before the spawn chain that
   * uses it (`const cookie = await engine.loadTexture(url)` before the spawns:
   * see `LightType`'s `sprite`).
   * Throws if headless (no renderer and no Mode A Render Worker Command Channel)
   * or when the target array of that tier (primary, or the rgba8 overflow array
   * on a device with a compressed format) already holds 255 textures (256
   * layers, layer 0 reserved).
   */
  async loadTexture(url: string, tierOrOpts?: number | LoadTextureOptions): Promise<TextureHandle> {
    this.checkDestroyed();
    let handle: TextureHandle;
    if (this.renderer) handle = await this.renderer.textureManager.loadTexture(url, tierOrOpts);
    else if (this.bridge.loadTexture) handle = await this.bridge.loadTexture(url, tierOrOpts);
    else throw new Error('Cannot load textures: no renderer available');
    const opts: LoadTextureOptions | undefined = typeof tierOrOpts === 'number'
      ? { tier: tierOrOpts }
      : tierOrOpts;
    this.loadedTextures.set(Number(handle) >>> 0, {
      url,
      ...(opts !== undefined ? { opts } : {}),
    });
    this.gpuJournal.recordUrlTexture(Number(handle) >>> 0, url, opts);
    return handle;
  }

  /**
   * Stream a KTX2 texture progressively via HTTP Range requests (coarsest mip
   * first, falling back cleanly to {@link loadTexture} if Range is unavailable).
   */
  async streamTexture(
    url: string,
    priority = 0,
    tierOrOpts?: number | LoadTextureOptions,
  ): Promise<TextureHandle> {
    this.checkDestroyed();
    let handle: TextureHandle;
    if (this.renderer) handle = await this.renderer.textureManager.streamTexture(url, priority, tierOrOpts);
    else if (this.bridge.loadTexture) handle = await this.bridge.loadTexture(url, tierOrOpts);
    else throw new Error('Cannot stream textures: no renderer available');
    const opts: LoadTextureOptions | undefined = typeof tierOrOpts === 'number'
      ? { tier: tierOrOpts }
      : tierOrOpts;
    this.loadedTextures.set(Number(handle) >>> 0, {
      url,
      ...(opts !== undefined ? { opts } : {}),
    });
    this.gpuJournal.recordUrlTexture(Number(handle) >>> 0, url, opts);
    return handle;
  }

  /** Decrement refcount and free a loaded texture layer when unused. Returns `false` if stale or without a renderer. */
  unloadTexture(handle: TextureHandle): boolean {
    this.checkDestroyed();
    const removed = this.renderer
      ? this.renderer.textureManager.unloadTexture(handle)
      : (this.bridge.unloadTexture?.(handle) ?? false);
    if (removed) {
      this.loadedTextures.delete(Number(handle) >>> 0);
      this.gpuJournal.deleteTexture(Number(handle) >>> 0);
    }
    return removed;
  }

  /** Return dimensions, normalized UV sub-rect, and mip/filter metadata for a live {@link TextureHandle}. */
  getTextureInfo(handle: TextureHandle): TextureInfo | null {
    this.checkDestroyed();
    if (this.renderer) return this.renderer.textureManager.getTextureInfo(handle);
    return this.bridge.getTextureInfo?.(handle) ?? null;
  }

  /** Load a large image (`>512 px`) split across Tier 3 tiles with exact edge UV sub-rects. */
  async loadTiledTexture(
    url: string,
    opts?: { filter?: 'linear' | 'nearest'; mipmaps?: boolean },
  ): Promise<TiledTexture> {
    this.checkDestroyed();
    if (this.renderer) return this.renderer.textureManager.loadTiledTexture(url, opts);
    if (this.bridge.loadTiledTexture) return this.bridge.loadTiledTexture(url, opts);
    throw new Error('Cannot load textures: no renderer available');
  }

  /** Free all tiles allocated by {@link loadTiledTexture}. */
  unloadTiledTexture(tiled: TiledTexture): boolean {
    this.checkDestroyed();
    if (this.renderer) return this.renderer.textureManager.unloadTiledTexture(tiled);
    return this.bridge.unloadTiledTexture?.(tiled) ?? false;
  }

  /** Load an image into a standalone native-resolution 2D GPU texture. */
  async loadStandaloneTexture(url: string, opts?: { mipmaps?: boolean }): Promise<StandaloneTexture> {
    this.checkDestroyed();
    if (!this.renderer) {
      if (this.bridge.hasRemoteRenderer) {
        throw new Error(
          'Cannot load standalone GPUTexture in Mode A: GPUDevice lives in the Render Worker (use loadTexture or loadTiledTexture)',
        );
      }
      throw new Error('Cannot load textures: no renderer available');
    }
    return this.renderer.textureManager.loadStandaloneTexture(url, opts);
  }

  /** Destroy a standalone 2D texture created by {@link loadStandaloneTexture}. */
  unloadStandaloneTexture(tex: StandaloneTexture): boolean {
    this.checkDestroyed();
    if (!this.renderer) return false;
    return this.renderer.textureManager.unloadStandaloneTexture(tex);
  }

  /** Current MSAA sample count (`1` or `4`, C4.3). */
  get msaa(): 1 | 4 {
    return this.renderer?.msaa ?? this._msaa;
  }

  /** Toggle optional scene MSAA (`1` or `4`, C4.3) at runtime across Modes A/B/C. */
  setMsaa(samples: 1 | 4): void {
    this.checkDestroyed();
    const next: 1 | 4 = samples === 4 ? 4 : 1;
    this._msaa = next;
    this.gpuJournal.msaa = next;
    if (this.renderer) this.renderer.setMsaa?.(next);
    else this.bridge.setMsaa?.(next);
  }

  /** Configure the linear RGBA scene clear color `[r, g, b, a]` (C4.2). */
  setClearColor(r: number, g: number, b: number, a = 1): void {
    this.checkDestroyed();
    this.gpuJournal.clearColor = [r, g, b, a];
    if (this.renderer) this.renderer.setClearColor?.(r, g, b, a);
    else this.bridge.setClearColor?.(r, g, b, a);
  }

  /** Configure multi-camera viewports (`CameraViewport[]`) for split-screen / minimap rendering (C4.2). */
  setViewports(viewports: readonly CameraViewport[]): void {
    this.checkDestroyed();
    this.gpuJournal.viewports = viewports.map((v) => ({ ...v }));
    if (this.renderer) this.renderer.setViewports?.(viewports);
    else this.bridge.setViewports?.(viewports);
  }

  /** Clear multi-camera viewports and restore full-canvas rendering (C4.2). */
  clearViewports(): void {
    this.checkDestroyed();
    this.gpuJournal.viewports = null;
    if (this.renderer) this.renderer.clearViewports?.();
    else this.bridge.setViewports?.(null);
  }

  /** Register a declarative or custom Bind Group 3 material across Modes A/B/C (C4.5). */
  registerMaterial(id: number, descriptor: MaterialDescriptor): void {
    this.checkDestroyed();
    if (this.renderer) this.renderer.registerMaterial?.(id, descriptor);
    else if (this.bridge.registerMaterial) this.bridge.registerMaterial(id, descriptor);
    else throw new Error('Cannot registerMaterial: no renderer available');
    this.gpuJournal.recordMaterial(id, descriptor);
  }

  /** Update a registered material's uniform vec4 block (`@group(3) @binding(0)`) without pipeline rebuilds (C4.5). */
  updateMaterialUniforms(id: number, uniforms: Float32Array | readonly number[]): void {
    this.checkDestroyed();
    this.gpuJournal.recordMaterialUniforms(id, uniforms);
    if (this.renderer) this.renderer.updateMaterialUniforms?.(id, uniforms);
    else this.bridge.updateMaterialUniforms?.(id, uniforms);
  }

  /** Unregister and destroy a previously registered material (C4.5). */
  unregisterMaterial(id: number): void {
    this.checkDestroyed();
    this.gpuJournal.deleteMaterial(id);
    if (this.renderer) this.renderer.unregisterMaterial?.(id);
    else this.bridge.unregisterMaterial?.(id);
  }

  /** Register a custom plugin primitive type shader (`64..127`) across Modes A/B/C (C4.5). */
  registerPrimitiveType(typeId: number, wgslSource: string): void {
    this.checkDestroyed();
    if (this.renderer) this.renderer.registerPrimitiveType?.(typeId, wgslSource);
    else if (this.bridge.registerPrimitiveType) this.bridge.registerPrimitiveType(typeId, wgslSource);
    else throw new Error('Cannot registerPrimitiveType: no renderer available');
    this.gpuJournal.customPrimitives.set(typeId, wgslSource);
  }

  /** Create a GPU 2D mesh (`posX, posY, u, v, r, g, b, a` = 8 f32 / 32 B stride) across Modes A/B/C (C5.1). */
  createMesh(data: MeshData): MeshHandle {
    this.checkDestroyed();
    const start = this.nextMeshHandle;
    while (this.liveMeshHandles.has(this.nextMeshHandle) || this.nextMeshHandle === 0 || this.nextMeshHandle > 65535) {
      this.nextMeshHandle = this.nextMeshHandle >= 65535 ? 1 : this.nextMeshHandle + 1;
      if (this.nextMeshHandle === start) {
        throw new Error('Hyperion.createMesh: handle space exhausted (max 65535)');
      }
    }
    const handle = this.nextMeshHandle as MeshHandle;
    this.nextMeshHandle = handle >= 65535 ? 1 : handle + 1;
    this.liveMeshHandles.add(handle);
    if (this.renderer?.createMesh) {
      this.renderer.createMesh(data, handle);
    } else if (this.bridge.createMesh) {
      this.bridge.createMesh(handle, data);
    } else {
      this.liveMeshHandles.delete(handle);
      throw new Error('Cannot createMesh: no renderer available');
    }
    this.gpuJournal.recordMesh(handle, data);
    return handle;
  }

  /** Update vertex/index buffers of an existing GPU 2D mesh across Modes A/B/C (C5.1). */
  updateMesh(handle: MeshHandle, data: MeshData): boolean {
    this.checkDestroyed();
    if (!this.liveMeshHandles.has(handle)) return false;
    this.gpuJournal.recordMesh(handle, data);
    if (this.renderer?.updateMesh) return this.renderer.updateMesh(handle, data);
    if (this.bridge.updateMesh) {
      this.bridge.updateMesh(handle, data);
      return true;
    }
    return false;
  }

  /** Destroy a GPU 2D mesh handle across Modes A/B/C (C5.1). */
  destroyMesh(handle: MeshHandle): boolean {
    if (!this.liveMeshHandles.delete(handle)) return false;
    this.gpuJournal.deleteMesh(handle);
    if (this.destroyed) return true;
    if (this.renderer?.destroyMesh) return this.renderer.destroyMesh(handle);
    if (this.bridge.destroyMesh) {
      this.bridge.destroyMesh(handle);
      return true;
    }
    return false;
  }

  /** Add a custom full-screen WGSL post-process pass over `scene-hdr` across Modes A/B/C (C4.5). */
  addPostProcessPass(name: string, wgslSource: string, uniforms?: Float32Array | readonly number[]): void {
    this.checkDestroyed();
    if (this.renderer) this.renderer.addPostProcessPass?.(name, wgslSource, uniforms);
    else if (this.bridge.addPostProcessPass) this.bridge.addPostProcessPass(name, wgslSource, uniforms);
    else throw new Error('Cannot addPostProcessPass: no renderer available');
    this.gpuJournal.recordPostProcess(name, wgslSource, uniforms);
  }

  /** Update uniforms of a registered custom post-process pass (C4.5). */
  updatePostProcessUniforms(name: string, uniforms: Float32Array | readonly number[]): void {
    this.checkDestroyed();
    this.gpuJournal.recordPostProcessUniforms(name, uniforms);
    if (this.renderer) this.renderer.updatePostProcessUniforms?.(name, uniforms);
    else this.bridge.updatePostProcessUniforms?.(name, uniforms);
  }

  /** Remove and destroy a registered custom post-process pass (C4.5). */
  removePostProcessPass(name: string): void {
    this.checkDestroyed();
    this.gpuJournal.deletePostProcess(name);
    if (this.renderer) this.renderer.removePostProcessPass?.(name);
    else this.bridge.removePostProcessPass?.(name);
  }

  /** Create an offscreen RenderTarget usable directly as a sprite/quad `.texture(rt.texture)` across Modes A/B/C (C4.2). */
  async createRenderTarget(width: number, height: number, opts?: RenderTargetOptions): Promise<RenderTargetHandle> {
    this.checkDestroyed();
    if (this.renderer?.createRenderTarget) {
      return this.renderer.createRenderTarget(width, height, opts);
    }
    if (this.bridge.createRenderTarget) {
      return this.bridge.createRenderTarget(width, height, opts);
    }
    throw new Error('Cannot create RenderTarget: no renderer available');
  }

  /**
   * Create a writable GPU 2D dynamic texture on the unified standalone lane
   * (`TIER = 4`), usable across Modes A, B, and C.
   */
  async createDynamicTexture(
    width: number,
    height: number,
    opts?: {
      colorSpace?: TextureColorSpace;
      filter?: 'linear' | 'nearest';
      addressModeU?: TextureAddressMode;
      addressModeV?: TextureAddressMode;
      anisotropy?: boolean | number;
    },
  ): Promise<TextureHandle> {
    this.checkDestroyed();
    let handle: TextureHandle;
    if (this.renderer) handle = this.renderer.textureManager.createDynamicTexture(width, height, opts);
    else if (this.bridge.createDynamicTexture) handle = await this.bridge.createDynamicTexture(width, height, opts);
    else throw new Error('Cannot create dynamic textures: no renderer available');
    this.gpuJournal.recordDynamicTexture(Number(handle) >>> 0, width, height, opts);
    return handle;
  }

  /**
   * Update pixel contents (whole or sub-region) of a texture handle created by
   * {@link createDynamicTexture}.
   */
  updateTexture(
    handle: TextureHandle,
    source: DynamicTextureSource,
    region?: TextureRegion,
  ): void {
    this.checkDestroyed();
    this.gpuJournal.recordDynamicTextureUpdate(Number(handle) >>> 0, source, region);
    if (this.renderer) {
      this.renderer.textureManager.updateTexture(handle, source, region);
      return;
    }
    if (this.bridge.updateTexture) {
      this.bridge.updateTexture(handle, source, region);
      return;
    }
    throw new Error('Cannot update textures: no renderer available');
  }

  /** Select the best pre-compressed KTX2 variant URL for the active WebGPU device. */
  selectKTX2Variant(variants: KTX2Variants): string | null {
    this.checkDestroyed();
    if (this.renderer) return this.renderer.textureManager.selectKTX2Variant(variants);
    if (this.bridge.selectKTX2Variant) return this.bridge.selectKTX2Variant(variants);
    return variants.rgba8 ?? variants.fallback ?? null;
  }

  /**
   * Load multiple textures concurrently using a bounded worker pool
   * (`concurrency` defaults to `6`, minimum `1`). Returns an array of
   * TextureHandles in the same order as the input URLs. An optional `onProgress`
   * callback is invoked after each texture finishes loading. Throws like `loadTexture`.
   */
  async loadTextures(
    urls: string[],
    opts?: { onProgress?: (loaded: number, total: number) => void; concurrency?: number },
  ): Promise<TextureHandle[]> {
    this.checkDestroyed();
    if (!this.renderer && !this.bridge.loadTexture) {
      throw new Error('Cannot load textures: no renderer available');
    }
    if (urls.length === 0) return [];

    const requested = opts?.concurrency ?? 6;
    const concurrency = Number.isNaN(requested)
      ? 6
      : Math.max(1, Math.floor(requested));
    const workerCount = Math.min(urls.length, concurrency);
    const results = new Array<TextureHandle>(urls.length);
    let nextIndex = 0;
    let loaded = 0;

    const runWorker = async (): Promise<void> => {
      while (nextIndex < urls.length) {
        const idx = nextIndex++;
        results[idx] = await this.loadTexture(urls[idx]);
        loaded++;
        opts?.onProgress?.(loaded, urls.length);
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    return results;
  }

  /** Whether the game loop is currently started (`start()` called without `stop()`). */
  get running(): boolean {
    return this.loop.running;
  }

  /** Whether the game loop is currently paused. */
  get paused(): boolean {
    return this.loop.paused;
  }

  /** Simulation time multiplier (`>= 0`, `1` = normal speed, `0` = frozen simulation). */
  get timeScale(): number {
    return this._timeScale;
  }

  set timeScale(value: number) {
    this.checkDestroyed();
    if (!Number.isFinite(value) || value < 0) {
      throw new RangeError(`Hyperion.timeScale must be finite >= 0, got ${String(value)}`);
    }
    this._timeScale = value;
    this.bridge.setLoopConfig?.({ timeScale: value });
  }

  /** Fixed simulation timestep in seconds (`> 0`), or `0` for variable-dt mode. */
  get fixedTimestep(): number {
    return this._fixedTimestep;
  }

  set fixedTimestep(value: number) {
    this.checkDestroyed();
    if (!Number.isFinite(value) || value < 0) {
      throw new RangeError(`Hyperion.fixedTimestep must be finite >= 0, got ${String(value)}`);
    }
    this._fixedTimestep = value;
    this.bridge.setLoopConfig?.({ fixedTimestep: value });
  }

  /** Maximum fixed sub-steps executed per frame (spiral-of-death cap, integer `>= 1`). */
  get maxSubSteps(): number {
    return this._maxSubSteps;
  }

  set maxSubSteps(value: number) {
    this.checkDestroyed();
    if (!Number.isInteger(value) || value < 1) {
      throw new RangeError(`Hyperion.maxSubSteps must be an integer >= 1, got ${String(value)}`);
    }
    this._maxSubSteps = value;
    this.bridge.setLoopConfig?.({ maxSubSteps: value });
  }

  /** Whether sub-step render transform interpolation between fixed ticks is enabled. */
  get interpolation(): boolean {
    return this._interpolation;
  }

  set interpolation(enabled: boolean) {
    this.checkDestroyed();
    this._interpolation = Boolean(enabled);
    this.bridge.setLoopConfig?.({ interpolation: this._interpolation });
  }

  /** Latest sub-step interpolation factor `[0, 1]` produced by the simulation engine. */
  get interpolationAlpha(): number {
    return this.bridge.interpolationAlpha ?? 1;
  }

  /** Scheduling mode: `'continuous'` (RAF loop) or `'on-demand'` (explicit `requestRender`). */
  get renderMode(): RenderMode {
    return this.loop.renderMode;
  }

  set renderMode(mode: RenderMode) {
    this.checkDestroyed();
    if (mode !== 'continuous' && mode !== 'on-demand') {
      throw new RangeError(`Hyperion.renderMode must be 'continuous' or 'on-demand', got ${String(mode)}`);
    }
    this.loop.setRenderMode(mode);
    this.bridge.setRenderMode?.(mode);
  }

  /** Start the game loop (requestAnimationFrame). */
  start(): void {
    this.checkDestroyed();
    const wasRunning = this.loop.running;
    this.loop.start();
    if (!wasRunning) this.bridge.setPaused?.(false);
  }

  /** Stop the game loop and cancel any scheduled frame. */
  stop(): void {
    this.loop.stop();
    this.inputManager.resetFrame();
    void this.audioManager.suspend();
    if (!this.destroyed) this.bridge.setPaused?.(true);
  }

  /** Request a single rendered frame when running in `'on-demand'` renderMode. */
  requestRender(): void {
    this.checkDestroyed();
    this.loop.requestFrame();
    this.bridge.requestRender?.();
  }

  /** Advance simulation + hooks + render synchronously by `dt` seconds without RAF. */
  step(dt: number): void {
    this.checkDestroyed();
    if (!Number.isFinite(dt) || dt < 0) {
      throw new RangeError(`Hyperion.step(dt) must be finite >= 0, got ${String(dt)}`);
    }
    this.loop.stepOnce(dt);
  }

  /** Advance simulation synchronously by an exact integer number of fixed ticks. */
  stepTicks(ticks: number): void {
    this.checkDestroyed();
    if (!Number.isInteger(ticks) || ticks < 0) {
      throw new RangeError(`Hyperion.stepTicks(ticks) must be an integer >= 0, got ${String(ticks)}`);
    }
    const tickDt = this._fixedTimestep > 0 ? this._fixedTimestep : FIXED_TIMESTEP;
    const totalDt = ticks * tickDt;
    this.loop.stepWith(totalDt, () => {
      this.runTickStep(0, () => {
        if (this.bridge.stepTicks) {
          this.bridge.stepTicks(ticks);
        } else {
          for (let i = 0; i < ticks; i++) {
            this.bridge.tick(tickDt);
          }
        }
      });
    });
  }

  /**
   * Clear all entities and transient world state in WASM & JS while preserving
   * loaded textures, camera state, and current loop configuration.
   */
  async clear(): Promise<void> {
    this.checkDestroyed();
    await this.clearWorldState(false);
  }

  /**
   * Reset the engine back to a clean initial state (empty world, default loop
   * timing, and camera reset at origin).
   */
  async reset(): Promise<void> {
    this.checkDestroyed();
    await this.clearWorldState(true);
  }

  private async clearWorldState(resetLoopAndCamera: boolean): Promise<void> {
    if (!this.bridge.reset) {
      throw new Error('Active bridge does not support reset()');
    }
    await this.bridge.reset();
    this.clearHierarchyAndHandles();
    this.entityCount = 0;
    this.ids.reset();
    this.immediateState.clearAll();
    this.audioManager._clearEntityAttachments();
    this.selection?.clear();
    this.physicsApi._clear(resetLoopAndCamera);
    if (resetLoopAndCamera) {
      this._timeScale = this.config.timeScale ?? 1;
      this._fixedTimestep = this.config.fixedTimestep ?? FIXED_TIMESTEP;
      this._maxSubSteps = this.config.maxSubSteps ?? 10;
      this._interpolation = this.config.interpolation ?? true;
      this.cameraApi.position(0, 0, 0);
    }
    this.bridge.setLoopConfig?.({
      fixedTimestep: this._fixedTimestep,
      maxSubSteps: this._maxSubSteps,
      timeScale: this._timeScale,
      interpolation: this._interpolation,
    });
  }

  /** Capture a portable snapshot of WASM simulation state, texture asset URLs, and loop config. */
  async createSnapshot(): Promise<HyperionSnapshot> {
    this.checkDestroyed();
    if (!this.bridge.snapshotCreate) {
      throw new Error('Active bridge does not support snapshotCreate()');
    }
    const result = await this.bridge.snapshotCreate();
    if (!result) {
      throw new Error('Failed to create WASM engine snapshot');
    }
    const textures: Record<number, SnapshotTextureRecord> = {};
    for (const [handle, rec] of this.loadedTextures) {
      textures[handle] = { ...rec };
    }
    return {
      version: 1,
      wasmBytes: result.wasmBytes,
      textures,
      entityIds: [...result.entityIds],
      loopConfig: {
        fixedTimestep: this._fixedTimestep,
        maxSubSteps: this._maxSubSteps,
        timeScale: this._timeScale,
        interpolation: this._interpolation,
      },
    };
  }

  /** Restore engine state from a {@link HyperionSnapshot}, resyncing IDs and reloading texture URLs if needed. */
  async restoreSnapshot(snapshot: HyperionSnapshot): Promise<boolean> {
    this.checkDestroyed();
    if (snapshot.version !== 1) {
      throw new Error(`Unsupported snapshot version: ${String(snapshot.version)}`);
    }
    if (!this.bridge.snapshotRestore) {
      throw new Error('Active bridge does not support snapshotRestore()');
    }
    const res = await this.bridge.snapshotRestore(snapshot.wasmBytes);
    if (!res.ok) return false;

    const restoredIds = res.entityIds.length > 0 ? res.entityIds : snapshot.entityIds;
    this.clearHierarchyAndHandles();
    this.ids.resyncLive(restoredIds, 'handle');
    this.entityCount = restoredIds.length;
    this.immediateState.clearAll();
    this.audioManager._clearEntityAttachments();
    this.selection?.clear();
    this.physicsApi._clear(false);

    const cfg: LoopConfigUpdate = snapshot.loopConfig ?? {};
    if (cfg.fixedTimestep !== undefined) this._fixedTimestep = cfg.fixedTimestep;
    if (cfg.maxSubSteps !== undefined) this._maxSubSteps = cfg.maxSubSteps;
    if (cfg.timeScale !== undefined) this._timeScale = cfg.timeScale;
    if (cfg.interpolation !== undefined) this._interpolation = cfg.interpolation;
    this.bridge.setLoopConfig?.({
      fixedTimestep: this._fixedTimestep,
      maxSubSteps: this._maxSubSteps,
      timeScale: this._timeScale,
      interpolation: this._interpolation,
    });

    const texEntries = Object.entries(snapshot.textures);
    if (texEntries.length > 0 && this.hasRenderer) {
      const remap = new Map<number, number>();
      for (const [oldStr, rec] of texEntries) {
        const oldHandle = Number(oldStr) >>> 0;
        const existing = this.loadedTextures.get(oldHandle);
        if (existing && existing.url === rec.url) continue;
        const newHandle = await this.loadTexture(rec.url, rec.opts);
        const newVal = Number(newHandle) >>> 0;
        if (newVal !== oldHandle) {
          remap.set(oldHandle, newVal);
        }
      }
      if (remap.size > 0 && this.bridge.latestRenderState) {
        const st = this.bridge.latestRenderState;
        let remappedAny = false;
        for (let i = 0; i < st.entityCount; i++) {
          const oldTex = st.texIndices[i] >>> 0;
          const nextTex = remap.get(oldTex);
          if (nextTex !== undefined) {
            this.bridge.commandBuffer.setTextureLayer(st.entityIds[i], nextTex);
            remappedAny = true;
          }
        }
        if (remappedAny) {
          this.step(0);
        }
      }
    }
    return true;
  }

  /** Compute the canonical 64-bit FNV-1a simulation state hash (available in production too). */
  getStateHash(): Promise<bigint | null> {
    this.checkDestroyed();
    return this.bridge.getStateHash?.() ?? Promise.resolve(null);
  }

  /**
   * Capture a binary WASM snapshot checkpoint for transparent worker restart/degradation (C9.2).
   * Returns `false` if snapshotting is unavailable or fails.
   */
  async captureCheckpoint(): Promise<boolean> {
    if (this.destroyed || this.checkpointInFlight || !this.bridge.snapshotCreate) {
      return false;
    }
    this.checkpointInFlight = true;
    try {
      const snap = await this.bridge.snapshotCreate();
      if (!snap || this.destroyed) return false;
      this.lastCheckpointBytes = snap.wasmBytes.slice();
      this.lastCheckpointTick = this.bridge.latestRenderState?.tickCount ?? this.lastCheckpointTick;
      return true;
    } catch {
      return false;
    } finally {
      this.checkpointInFlight = false;
    }
  }

  /**
   * Trigger a simulated worker fault for resilience testing/verification (C9.2).
   */
  forceWorkerFault(workerId: 1 | 2, kind: WorkerErrorKind, message?: string): void {
    this.checkDestroyed();
    if (typeof this.bridge.forceFault === 'function') {
      this.bridge.forceFault(workerId, kind, message);
      return;
    }
    this.enqueueWorkerFault(workerId, kind, message ?? `Forced worker ${workerId} ${kind}`);
  }

  private enqueueWorkerFault(workerId: 1 | 2, kind: WorkerErrorKind, message: string): void {
    if (this.destroyed) return;
    this.workerRecoveryQueue = this.workerRecoveryQueue
      .then(() => this.handleWorkerFault(workerId, kind, message))
      .catch((err) => {
        if (!this.destroyed) this.config.onError?.(err);
      });
  }

  /**
   * Trigger a simulated WebGPU `device.lost` for resilience testing/verification (C9.3).
   * On main-thread renderers with a live `GPUDevice`, calls `device.destroy()` to fire the real WebGPU loss event.
   */
  forceDeviceLost(reason = 'forced-device-lost'): void {
    this.checkDestroyed();
    if (this.renderer?.device && typeof this.renderer.device.destroy === 'function') {
      this.renderer.device.destroy();
      return;
    }
    this.enqueueDeviceLost(reason);
  }

  private enqueueDeviceLost(reason: string): void {
    if (this.destroyed) return;
    this.deviceRecoveryQueue = this.deviceRecoveryQueue
      .then(() => this.handleDeviceLost(reason))
      .catch((err) => {
        if (!this.destroyed) this.config.onError?.(err);
      });
  }

  private applyTextureRemap(remap: ReadonlyArray<readonly [number, number]>): void {
    if (remap.length === 0 || !this.bridge.latestRenderState) return;
    const remapMap = new Map<number, number>(remap.map(([o, n]) => [o >>> 0, n >>> 0]));
    const st = this.bridge.latestRenderState;
    let remappedAny = false;
    for (let i = 0; i < st.entityCount; i++) {
      const oldTex = st.texIndices[i] >>> 0;
      const nextTex = remapMap.get(oldTex);
      if (nextTex !== undefined && nextTex !== oldTex) {
        this.bridge.commandBuffer.setTextureLayer(st.entityIds[i], nextTex);
        remappedAny = true;
      }
    }
    if (remappedAny) {
      this.bridge.commandBuffer.flush();
      this.bridge.tick(0);
    }
    const nextLoaded = new Map<number, { url: string; opts?: LoadTextureOptions }>();
    for (const [k, v] of this.loadedTextures) {
      nextLoaded.set(remapMap.get(k) ?? k, v);
    }
    this.loadedTextures.clear();
    for (const [k, v] of nextLoaded) this.loadedTextures.set(k, v);
  }

  private async handleDeviceLost(reason: string): Promise<void> {
    if (this.destroyed) return;
    this.config.onDeviceLost?.(reason);
    this.eventBus.emit('device:lost', { reason });
    if (!this.config.deviceLostRecovery || this.config.headless) return;

    const maxAttempts = Math.max(1, this.config.maxDeviceRecoveryAttempts ?? 3);
    const baseDelayMs = Math.max(0, this.config.deviceRecoveryDelayMs ?? 150);
    const wait = (ms: number) => (ms > 0 ? new Promise<void>((r) => setTimeout(r, ms)) : Promise.resolve());

    if (this.lightingApi._needsRebuild) {
      this.gpuJournal.lightingQuality = { ...this.lightingApi.quality };
    }

    // Mode A: Render Worker owns the GPUDevice.
    if (this.bridge.mode === ExecutionMode.FullIsolation && typeof this.bridge.recoverDevice === 'function') {
      let lastError = 'Device recovery failed';
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (this.destroyed) return;
        if (attempt > 1) await wait(baseDelayMs * (attempt - 1));
        if (this.destroyed) return;
        try {
          const ev = await this.bridge.recoverDevice(attempt);
          if (this.destroyed) return;
          if (ev.ok) {
            this.applyTextureRemap(ev.textureRemap);
            this.config.onDeviceRecovered?.(ev);
            this.eventBus.emit('device:recovered', ev);
            return;
          }
          lastError = ev.error ?? lastError;
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
        }
      }
      const failEv: DeviceRecoveredEvent = {
        ok: false,
        attempt: maxAttempts,
        mode: 'A',
        texturesRestored: 0,
        textureRemap: [],
        error: lastError,
      };
      this.config.onDeviceRecovered?.(failEv);
      this.eventBus.emit('device:recovered', failEv);
      if (this.config.workerRecovery && !this.destroyed) {
        await this.handleWorkerFault(2, 'crash', `Device recovery exhausted: ${lastError}`);
      }
      return;
    }

    // Mode B / C: main-thread renderer owns the GPUDevice.
    const oldRenderer = this.renderer;
    const selectionPairs: Array<[number, number]> = [];
    if (oldRenderer?.selectionManager) {
      for (const eid of oldRenderer.selectionManager.selectedIds) {
        selectionPairs.push([eid, oldRenderer.selectionManager.getStyle(eid)]);
      }
    }
    this.unsubSelectionChange?.();
    this.unsubSelectionChange = null;
    if (oldRenderer) {
      this.renderer = null;
      this.textManager.setTextureManager(undefined);
      try { oldRenderer.destroy(); } catch {}
    }

    let lastError = 'Device recovery failed';
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (this.destroyed) return;
      if (attempt > 1) await wait(baseDelayMs * (attempt - 1));
      if (this.destroyed) return;
      try {
        const nextRenderer = await createRenderer(
          this.config.canvas,
          (r) => { this.enqueueDeviceLost(r); },
          this.config.scatterThreshold,
          undefined,
          this.config.maxEntities,
          this.config.powerPreference,
          this.config.alphaMode,
          this.config.clearColor,
          this._msaa,
        );
        if (this.destroyed) {
          try { nextRenderer.destroy(); } catch {}
          return;
        }
        nextRenderer.setEntityRenderState?.(this.entityRenderState);
        this.textManager.setTextureManager(nextRenderer.textureManager);
        const { texturesRestored, textureRemap } = await replayGpuJournalToRenderer(
          this.gpuJournal,
          nextRenderer,
          selectionPairs,
        );
        this.renderer = nextRenderer;
        if (nextRenderer.selectionManager) {
          this.unsubSelectionChange = nextRenderer.selectionManager.onChange((ev) => {
            this.eventBus.emit('selection:changed', ev);
          });
        }
        this.applyTextureRemap(textureRemap);
        const okEv: DeviceRecoveredEvent = {
          ok: true,
          attempt,
          mode: this.bridge.mode,
          texturesRestored,
          textureRemap,
        };
        this.config.onDeviceRecovered?.(okEv);
        this.eventBus.emit('device:recovered', okEv);
        return;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }

    const failEv: DeviceRecoveredEvent = {
      ok: false,
      attempt: maxAttempts,
      mode: this.bridge.mode,
      texturesRestored: 0,
      textureRemap: [],
      error: lastError,
    };
    this.config.onDeviceRecovered?.(failEv);
    this.eventBus.emit('device:recovered', failEv);
  }

  private async handleWorkerFault(
    workerId: 1 | 2,
    kind: WorkerErrorKind,
    message: string,
  ): Promise<void> {
    if (this.destroyed) return;
    const fromMode = this.bridge.mode;
    const canRecover = this.config.workerRecovery && fromMode !== ExecutionMode.SingleThread;
    const errEvent: WorkerErrorEvent = {
      workerId,
      kind,
      message,
      mode: fromMode,
      willRecover: canRecover,
    };
    this.config.onWorkerError?.(errEvent);
    this.eventBus.emit('worker:error', errEvent);
    if (!canRecover) return;

    const prevState = this.bridge.latestRenderState;
    const checkpoint = this.lastCheckpointBytes ? this.lastCheckpointBytes.slice() : null;
    const build: WasmBuild =
      this.config.physics === '2d' ? 'physics' : this.config.physics === 'lite' ? 'physics-lite' : 'core';
    const baseBridgeOpts: BridgeOptions = {
      build,
      physicsConfig: this.config.physicsConfig,
      commandBufferSize: this.config.commandBufferSize,
      backpressure: this.config.backpressure,
      onOverflow: this.config.onOverflow,
      onWorkerTimeout: this.config.onWorkerTimeout,
      powerPreference: this.config.powerPreference,
      scatterThreshold: this.config.scatterThreshold,
      maxInFlightTicks: this.config.maxInFlightTicks,
      maxEntities: this.config.maxEntities,
      existingCommandBuffer: this.bridge.commandBuffer,
      loopConfig: {
        fixedTimestep: this._fixedTimestep,
        maxSubSteps: this._maxSubSteps,
        timeScale: this._timeScale,
        interpolation: this._interpolation,
      },
      renderMode: this.config.renderMode,
      ...(this.config.supervisorCheckIntervalMs !== undefined ? { supervisorCheckIntervalMs: this.config.supervisorCheckIntervalMs } : {}),
      ...(this.config.supervisorMaxMissedBeats !== undefined ? { supervisorMaxMissedBeats: this.config.supervisorMaxMissedBeats } : {}),
      onRuntimeFault: (fault) => {
        this.enqueueWorkerFault(fault.workerId, fault.kind, fault.message);
      },
    };

    const restoreIntoBridge = async (target: EngineBridge): Promise<'snapshot' | 'shadow' | 'empty'> => {
      if (checkpoint && target.snapshotRestore) {
        try {
          const res = await target.snapshotRestore(checkpoint);
          if (res.ok) {
            this.ids.resyncLive(res.entityIds, 'handle');
            this.entityCount = res.entityIds.length;
            return 'snapshot';
          }
        } catch {
          // Fall through to shadow reconstruction
        }
      }
      if (prevState && prevState.entityCount > 0) {
        reconstructWorldFromShadow(prevState, target.commandBuffer);
        target.tick(0);
        return 'shadow';
      }
      return 'empty';
    };

    // Case 1: Worker 1 fault in Mode A with restart budget -> keep Render Worker alive
    if (
      fromMode === ExecutionMode.FullIsolation
      && workerId === 1
      && this.workerRestartsUsed < this.config.maxWorkerRestarts
      && typeof this.bridge.restartEcsWorker === 'function'
    ) {
      this.workerRestartsUsed++;
      try {
        await this.bridge.restartEcsWorker();
        if (this.destroyed) return;
        const restoredFrom = await restoreIntoBridge(this.bridge);
        const recEvent: WorkerRecoveredEvent = {
          workerId,
          strategy: 'restart',
          fromMode,
          toMode: ExecutionMode.FullIsolation,
          restoredFrom,
          attempt: this.workerRestartsUsed,
        };
        this.config.onWorkerRecovered?.(recEvent);
        this.eventBus.emit('worker:recovered', recEvent);
        return;
      } catch {
        // Fall through to degrade A -> B
      }
    }

    // Case 2: Worker 1 fault in Mode B with restart budget -> restart Mode B bridge
    if (
      fromMode === ExecutionMode.PartialIsolation
      && workerId === 1
      && this.workerRestartsUsed < this.config.maxWorkerRestarts
    ) {
      this.workerRestartsUsed++;
      const oldBridge = this.bridge;
      oldBridge.destroy();
      try {
        const nextBridge = createWorkerBridge({
          ...baseBridgeOpts,
          ...(oldBridge.transport === 'transferable' ? { workerTransport: 'transferable' as const } : {}),
        });
        await nextBridge.ready();
        if (this.destroyed) {
          nextBridge.destroy();
          return;
        }
        this.bridge = nextBridge;
        this.lightingApi._rebindBridge(nextBridge);
        this.physicsApi._initPort({
          hasPhysics: Boolean(nextBridge.wasmFeatures?.physics2d),
          build,
          query: nextBridge.wasmFeatures?.physics2d && nextBridge.physicsQuery
            ? (q) => nextBridge.physicsQuery!(q)
            : undefined,
        });
        const restoredFrom = await restoreIntoBridge(nextBridge);
        const recEvent: WorkerRecoveredEvent = {
          workerId,
          strategy: 'restart',
          fromMode,
          toMode: ExecutionMode.PartialIsolation,
          restoredFrom,
          attempt: this.workerRestartsUsed,
        };
        this.config.onWorkerRecovered?.(recEvent);
        this.eventBus.emit('worker:recovered', recEvent);
        return;
      } catch {
        // Fall through to degrade B -> C
      }
    }

    // Case 3: Degradation (A -> B, or B -> C, or A -> C if B fails)
    const oldBridge = this.bridge;
    oldBridge.destroy();

    if (fromMode === ExecutionMode.FullIsolation) {
      // Canvas was transferred irreversibly to Render Worker -> replace DOM canvas clone
      const oldCanvas = this.config.canvas;
      const nextCanvas = cloneCanvasForFallback(oldCanvas);
      if (nextCanvas !== oldCanvas) {
        this.config.canvas = nextCanvas;
        this.inputManager.detach();
        this.inputManager.attach(nextCanvas, { autoFocus: false });
        if (this.resizeObserver) {
          try { this.resizeObserver.unobserve(oldCanvas); } catch {}
          try { this.resizeObserver.observe(nextCanvas); } catch {}
        }
      }
      if (!this.config.headless && !this.renderer) {
        try {
          const nextRenderer = await createRenderer(
            this.config.canvas,
            (reason) => { this.enqueueDeviceLost(reason); },
            this.config.scatterThreshold,
            undefined,
            this.config.maxEntities,
            this.config.powerPreference,
            this.config.alphaMode,
            this.config.clearColor,
            this._msaa,
          );
          if (this.destroyed) {
            nextRenderer.destroy();
            return;
          }
          nextRenderer.setEntityRenderState?.(this.entityRenderState);
          this.textManager.setTextureManager(nextRenderer.textureManager);
          const selPairs: Array<[number, number]> = this.selection
            ? Array.from(this.selection.selectedIds, (eid) => [eid, this.selection!.getStyle(eid)] as [number, number])
            : [];
          const { textureRemap } = await replayGpuJournalToRenderer(
            this.gpuJournal,
            nextRenderer,
            selPairs,
          );
          this.renderer = nextRenderer;
          this.unsubSelectionChange?.();
          if (nextRenderer.selectionManager) {
            this.unsubSelectionChange = nextRenderer.selectionManager.onChange((ev) => {
              this.eventBus.emit('selection:changed', ev);
            });
          }
          this.applyTextureRemap(textureRemap);
        } catch (err) {
          this.config.onError?.(err);
        }
      }
      // Try degrading A -> B first
      try {
        const nextB = createWorkerBridge(baseBridgeOpts);
        await nextB.ready();
        if (this.destroyed) {
          nextB.destroy();
          return;
        }
        this.bridge = nextB;
        this.workerRestartsUsed = 0;
        this.lightingApi._rebindBridge(nextB);
        this.physicsApi._initPort({
          hasPhysics: Boolean(nextB.wasmFeatures?.physics2d),
          build,
          query: nextB.wasmFeatures?.physics2d && nextB.physicsQuery ? (q) => nextB.physicsQuery!(q) : undefined,
        });
        const restoredFrom = await restoreIntoBridge(nextB);
        this.config.onModeChange?.(fromMode, nextB.mode, message);
        this.eventBus.emit('mode:changed', { from: fromMode, to: nextB.mode, reason: message });
        const recEvent: WorkerRecoveredEvent = {
          workerId,
          strategy: 'degrade',
          fromMode,
          toMode: nextB.mode,
          restoredFrom,
          attempt: 1,
        };
        this.config.onWorkerRecovered?.(recEvent);
        this.eventBus.emit('worker:recovered', recEvent);
        return;
      } catch {
        // Fall through to C
      }
    }

    // Final degradation target: Mode C (direct single-thread)
    const nextC = await createDirectBridge(undefined, baseBridgeOpts);
    await nextC.ready();
    if (this.destroyed) {
      nextC.destroy();
      return;
    }
    this.bridge = nextC;
    this.workerRestartsUsed = 0;
    this.lightingApi._rebindBridge(nextC);
    this.physicsApi._initPort({
      hasPhysics: Boolean(nextC.wasmFeatures?.physics2d),
      build,
      query: nextC.wasmFeatures?.physics2d && nextC.physicsQuery ? (q) => nextC.physicsQuery!(q) : undefined,
    });
    const restoredFrom = await restoreIntoBridge(nextC);
    this.config.onModeChange?.(fromMode, nextC.mode, message);
    this.eventBus.emit('mode:changed', { from: fromMode, to: nextC.mode, reason: message });
    const recEvent: WorkerRecoveredEvent = {
      workerId,
      strategy: 'degrade',
      fromMode,
      toMode: nextC.mode,
      restoredFrom,
      attempt: 1,
    };
    this.config.onWorkerRecovered?.(recEvent);
    this.eventBus.emit('worker:recovered', recEvent);
  }

  /** Pause the game loop (stops scheduling frames and skips ticks until resumed). */
  pause(): void {
    this.loop.pause();
    this.inputManager.resetFrame();
    void this.audioManager.suspend();
    if (!this.destroyed) this.bridge.setPaused?.(true);
  }

  /** Resume the game loop after a pause. */
  resume(): void {
    this.loop.resume();
    void this.audioManager.resume();
    if (!this.destroyed) this.bridge.setPaused?.(false);
  }

  /**
   * Update the camera projection for a new viewport size.
   * Uses a fixed vertical extent of 20 world units (or preserves any
   * custom height, near/far planes, and zoom set via `cam.setOrthographic`),
   * scaling the horizontal extent by aspect ratio.
   */
  resize(width: number, height: number): void {
    this.checkDestroyed();
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return;
    }
    this.viewportWidth = width;
    this.viewportHeight = height;
    const aspect = width / height;
    if (this.cameraApi.projectionMode === 'perspective') {
      this.cameraApi.updateAspect(width, height);
    } else if (this.cameraApi.hasCustomOrtho) {
      const h = this.cameraApi.orthoHeight;
      this.cameraApi.setOrthographic(h * aspect, h, this.cameraApi.near, this.cameraApi.far);
    } else {
      this.cameraApi.applyDefaultOrthographic(20 * aspect, 20);
    }
    // Sync camera, immediate overrides, and lighting quality before Mode A resize
    // so an immediate paused repaint in RenderWorker sees the updated projection.
    this.syncRenderWorkerState();
    // In Mode A the canvas is owned by the render worker — forward resize there.
    // In Mode B/C the main thread owns the canvas — set dimensions directly.
    if (this.bridge.resize) {
      this.bridge.resize(width, height);
    } else {
      this.config.canvas.width = width;
      this.config.canvas.height = height;
    }
    // Mode B/C skips ticks while paused; repaint immediately so the resized swapchain is not stale.
    if (this.renderer && this.loop.paused && this.bridge.latestRenderState) {
      this.renderFrame(this.bridge.latestRenderState, 0);
    } else if (this.renderer && this.loop.running && !this.loop.paused && this.loop.renderMode === 'on-demand') {
      this.loop.requestFrame();
    }
    this.eventBus.emit('resize', { width, height });
  }

  /**
   * Tear down all resources: stop the loop, destroy the bridge and renderer,
   * switch the leak detector off. Idempotent -- calling more than once is safe.
   */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    // First, before anything below that can throw and leave it armed: an engine
    // that is gone has no leak left to report, and the registry calls back
    // whenever V8 collects, possibly while the host is closing.
    this.leakDetector.dispose();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.disableProfiler();
    this.sceneManager.destroy();
    this.assetManager.destroy();
    this.pluginRegistry.destroyAll();
    this.loop.stop();
    this.inputManager.destroy();
    this.pickingSystem.destroy();
    this.unsubSelectionChange?.();
    this.immediateState.clearAll();
    this.eventBus.destroy();
    void this.audioManager.destroy();
    this.physicsApi.destroy();
    this.remoteSelection?.destroy();
    this.textManager.destroyAll();
    for (const mh of this.liveMeshHandles) {
      this.bridge.destroyMesh?.(mh);
    }
    this.liveMeshHandles.clear();
    this.gpuJournal.clear();
    this.bridge.destroy();
    this.renderer?.destroy();
  }

  /** Disposable protocol -- delegates to `destroy()`. */
  [Symbol.dispose](): void {
    this.destroy();
  }

  /**
   * Execute a batch of commands synchronously.
   * Currently a passthrough -- future versions may defer flushing
   * or group commands for optimized ring buffer writes.
   */
  batch(fn: () => void): void {
    this.checkDestroyed();
    const cb = this.bridge.commandBuffer as { batch?: (fn: () => void) => void };
    if (typeof cb.batch === 'function') {
      cb.batch(fn);
    } else {
      fn();
    }
  }

  /**
   * Compact internal memory by releasing unused allocations.
   * Call after large batch despawns to reclaim memory.
   *
   * Options control which subsystems are compacted:
   * - `entityMap`: compact the WASM entity map (default: true)
   * - `renderState`: compact WASM render state buffers (default: true)
   * - `textures`: shrink unused texture tiers (default: true)
   */
  compact(opts?: CompactOptions): void {
    this.checkDestroyed();
    const entityMap = opts?.entityMap !== false;
    const renderState = opts?.renderState !== false;
    const textures = opts?.textures !== false;
    const aggressive = opts?.aggressive === true;

    if (entityMap || renderState) {
      this.bridge.compactWasm?.({
        entityMap,
        renderState,
        ...(aggressive ? { aggressive: true } : {}),
      });
    }
    if (textures) {
      if (this.renderer?.textureManager?.shrinkUnusedTiers) {
        this.renderer.textureManager.shrinkUnusedTiers();
      } else {
        this.bridge.compactTextures?.();
      }
    }
  }

  /** Configure display-space tonemapping and FXAA on the final composite pass. */
  enablePostProcessing(options: PostProcessingOptions): void {
    this.checkDestroyed();
    this.gpuJournal.postProcessing = { ...options };
    if (this.renderer) this.renderer.setPostProcessing(options);
    else this.bridge.setPostProcessing?.(options);
  }

  /** Show a performance profiler overlay on the canvas. */
  enableProfiler(config?: ProfilerConfig): void {
    this.checkDestroyed();
    if (this.profiler) return;
    this.profiler = new ProfilerOverlay(config);
    this.profiler.show(this.config.canvas);
    this.profilerHook = () => {
      if (!this.profiler) return;
      const frameTiming = this.getGpuFrameTiming();
      const gpuTimings = this.getGpuTimings();
      this.profiler.update(this.stats, {
        memoryStats: this.memoryStats,
        gpuTimings,
        gpuFrameMs: frameTiming ? frameTiming.averageMs : null,
        drawCalls: this.renderer?.lastDrawCalls ?? this.bridge.drawCalls,
        simMs: this.bridge.lastSimMs,
      });
    };
    this.loop.addHook('postTick', this.profilerHook);
  }

  /** Hide the performance profiler overlay. */
  disableProfiler(): void {
    if (!this.profiler) return;
    if (this.profilerHook) {
      this.loop.removeHook('postTick', this.profilerHook);
      this.profilerHook = null;
    }
    this.profiler.destroy();
    this.profiler = null;
  }

  /**
   * Whether per-pass GPU timing is available — requires a WebGPU device
   * (main-thread or Mode A Render Worker) that exposes the `timestamp-query`
   * feature.
   *
   * Not the same thing as {@link enableProfiler}, which is a DOM overlay of CPU
   * frame stats. This one measures where the frame actually goes on the GPU.
   */
  get gpuProfilingSupported(): boolean {
    return this.renderer?.gpuProfilingSupported ?? this.bridge.gpuProfilingSupported ?? false;
  }

  /**
   * Start measuring per-pass GPU time. Returns false when the feature is
   * missing or in headless mode without any renderer.
   *
   * Read the numbers back with {@link getGpuTimings}, and quote `averageMs`
   * rather than `lastMs`: Chrome rounds GPU timestamps to 65 536 ns (65.5 us)
   * unless started with --enable-webgpu-developer-features or
   * --enable-unsafe-webgpu, so only the rolling mean carries usable
   * resolution.
   */
  enableGpuProfiling(): boolean {
    this.checkDestroyed();
    const ok = this.renderer
      ? this.renderer.enableGpuProfiling()
      : (this.bridge.enableGpuProfiling?.() ?? false);
    this.gpuJournal.gpuProfilingEnabled = ok;
    return ok;
  }

  /** Stop measuring per-pass GPU time. */
  disableGpuProfiling(): void {
    this.gpuJournal.gpuProfilingEnabled = false;
    if (this.renderer) this.renderer.disableGpuProfiling();
    else this.bridge.disableGpuProfiling?.();
  }

  /**
   * Per-pass GPU timings (a staged pass reports `pass/stage` entries), one
   * entry per name measured in the last 120 resolved frames: a frame without
   * it counts as 0 ms, so every `averageMs` is a mean per frame and every
   * entry has the same `sampleCount`. Empty when profiling is off,
   * unsupported, or still warming up — treat a `sampleCount` below ~30 as not
   * yet meaningful. Each entry is an interval, not a cost: on some GPUs (the
   * Apple M2) passes overlap even along a dependency chain, so one entry can
   * exceed the frame and the entries can add up to several frames. The frame
   * is {@link getGpuFrameTiming}.
   */
  getGpuTimings(): PassTiming[] {
    return this.renderer?.getGpuTimings() ?? this.bridge.getGpuTimings?.() ?? [];
  }

  /**
   * The GPU frame span, from the first measured pass beginning to the last
   * end, over the same frames as {@link getGpuTimings}. Passes can overlap on
   * the GPU, even along a dependency chain, so the span can be much less than
   * the sum of the getGpuTimings() entries. Quote `averageMs`, not `lastMs`
   * (see {@link enableGpuProfiling}). Null when profiling is off,
   * unsupported, headless without a renderer, or before the first valid frame.
   */
  getGpuFrameTiming(): GpuFrameTiming | null {
    return this.renderer?.getGpuFrameTiming() ?? this.bridge.getGpuFrameTiming?.() ?? null;
  }

  /**
   * Access the selection manager for selecting/deselecting entities (backed by
   * the main-thread renderer or synced to the Mode A Render Worker).
   * Returns null in headless mode without a renderer.
   */
  get selection(): SelectionManager | null {
    return this.renderer?.selectionManager ?? this.remoteSelection;
  }

  /** GPU-compressed texture format in use, or null if unsupported. */
  get compressionFormat(): GPUTextureFormat | null {
    return this.renderer?.textureManager.compressedFormat ?? this.bridge.compressionFormat ?? null;
  }

  /**
   * Enable selection outlines around selected entities.
   * Uses the JFA (Jump Flood Algorithm) for GPU-based outline rendering.
   *
   * @param options.color - RGBA outline color, each component 0-1
   * @param options.width - Outline width in pixels
   */
  enableOutlines(options: OutlineOptions): void {
    this.checkDestroyed();
    this.gpuJournal.outlines = { enabled: true, options: { ...options } };
    if (this.renderer) this.renderer.enableOutlines(options);
    else if (this.bridge.setOutlines) this.bridge.setOutlines(true, options);
    else throw new Error('Cannot enable outlines: no renderer available');
  }

  /** Disable selection outlines while keeping any active bloom intact. */
  disableOutlines(): void {
    this.checkDestroyed();
    this.gpuJournal.outlines = { enabled: false };
    if (this.renderer) this.renderer.disableOutlines();
    else this.bridge.setOutlines?.(false);
  }

  /**
   * Enable Dual Kawase bloom post-processing (linear HDR, composable with outlines).
   *
   * @param config - Optional bloom configuration (threshold, intensity)
   * @throws If no renderer is available (headless mode)
   */
  enableBloom(config?: BloomConfig): void {
    this.checkDestroyed();
    this.gpuJournal.bloom = { enabled: true, ...(config !== undefined ? { config: { ...config } } : {}) };
    if (this.renderer) this.renderer.enableBloom(config);
    else if (this.bridge.setBloom) this.bridge.setBloom(true, config);
    else throw new Error('Cannot enable bloom: no renderer available');
  }

  /** Disable bloom post-processing while keeping outlines and FinalCompositePass intact. */
  disableBloom(): void {
    this.checkDestroyed();
    this.gpuJournal.bloom = { enabled: false };
    if (this.renderer) this.renderer.disableBloom();
    else this.bridge.setBloom?.(false);
  }

  /**
   * Recompile a named shader pass with new WGSL source (dev tool). For the
   * primitive shaders the name is a piece — 'prelude', 'quad' (alias
   * 'basic'), 'line', 'msdf-text', 'bezier', 'gradient', 'box-shadow' — and
   * the source is that piece, not a complete module.
   */
  recompileShader(passName: string, shaderCode: string): void {
    this.checkDestroyed();
    this.gpuJournal.shaderRecompiles.set(passName, shaderCode);
    if (this.renderer) this.renderer.recompileShader(passName, shaderCode);
    else this.bridge.recompileShader?.(passName, shaderCode);
  }

  /**
   * Create a GPU particle emitter. Particles are simulated and rendered
   * entirely on the GPU, independent of the ECS. Optionally tracks an
   * entity's position as the emitter origin.
   *
   * @param config - Partial config merged with DEFAULT_PARTICLE_CONFIG
   * @param entityId - Optional external entity ID to track position from
   * @returns ParticleHandle for later destruction, or null if headless
   */
  createParticleEmitter(config: Partial<ParticleEmitterConfig>, entityId?: number): ParticleHandle | null {
    this.checkDestroyed();
    const merged = { ...DEFAULT_PARTICLE_CONFIG, ...config };
    let handle: ParticleHandle | null = null;
    if (this.renderer) handle = this.renderer.particleSystem.createEmitter(merged, entityId);
    else if (this.bridge.createParticleEmitter) handle = this.bridge.createParticleEmitter(merged, entityId);
    if (handle !== null) this.gpuJournal.recordParticle(handle, merged, entityId);
    return handle;
  }

  /**
   * Destroy a GPU particle emitter and release its GPU resources.
   * Safe to call even without a renderer (no-op).
   */
  destroyParticleEmitter(handle: ParticleHandle | null): void {
    this.checkDestroyed();
    if (handle === null) return;
    this.gpuJournal.deleteParticle(handle);
    if (this.renderer) this.renderer.particleSystem.destroyEmitter(handle);
    else this.bridge.destroyParticleEmitter?.(handle);
  }

  /** Update an existing GPU particle emitter's configuration dynamically (C5.4). */
  updateParticleEmitter(handle: ParticleHandle | null, config: Partial<ParticleEmitterConfig>): void {
    this.checkDestroyed();
    if (handle === null) return;
    this.gpuJournal.updateParticle(handle, config);
    if (this.renderer) this.renderer.particleSystem.updateEmitter(handle, config);
    else this.bridge.updateParticleEmitter?.(handle, config);
  }

  /** Trigger an immediate one-shot burst of `count` particles (C5.4). */
  burstParticles(handle: ParticleHandle | null, count: number): void {
    this.checkDestroyed();
    if (handle === null || count <= 0) return;
    if (this.renderer) this.renderer.particleSystem.burst(handle, count);
    else this.bridge.burstParticles?.(handle, count);
  }

  /** Pause simulation & emission for an emitter (C5.4). */
  pauseParticleEmitter(handle: ParticleHandle | null): void {
    this.checkDestroyed();
    if (handle === null) return;
    this.gpuJournal.controlParticle(handle, 'pause');
    if (this.renderer) this.renderer.particleSystem.pauseEmitter(handle);
    else this.bridge.controlParticleEmitter?.(handle, 'pause');
  }

  /** Resume simulation & emission for an emitter (C5.4). */
  resumeParticleEmitter(handle: ParticleHandle | null): void {
    this.checkDestroyed();
    if (handle === null) return;
    this.gpuJournal.controlParticle(handle, 'resume');
    if (this.renderer) this.renderer.particleSystem.resumeEmitter(handle);
    else this.bridge.controlParticleEmitter?.(handle, 'resume');
  }

  /** Stop further emission while letting already-alive particles finish their lifetime (C5.4). */
  stopParticleEmitter(handle: ParticleHandle | null): void {
    this.checkDestroyed();
    if (handle === null) return;
    this.gpuJournal.controlParticle(handle, 'stop');
    if (this.renderer) this.renderer.particleSystem.stopEmitter(handle);
    else this.bridge.controlParticleEmitter?.(handle, 'stop');
  }

  /** Flush camera, immediate overrides, and lighting quality updates to Render Worker / local renderer. */
  private syncRenderWorkerState(): void {
    if (this.bridge.setCameraViewProjection && this.camera.version !== this.lastCameraVersion) {
      this.lastCameraVersion = this.camera.version;
      this.bridge.setCameraViewProjection(this.camera.viewProjection);
    }
    if (this.bridge.setImmediateOverrides && this.immediateState.version !== this.lastImmediateVersion) {
      this.lastImmediateVersion = this.immediateState.version;
      this.bridge.setImmediateOverrides(this.immediateState.entries());
    }
    if (this.bridge.syncEntityRenderState && this.entityRenderState.version !== this.lastEntityRenderStateVersion) {
      this.lastEntityRenderStateVersion = this.entityRenderState.version;
      this.bridge.syncEntityRenderState(this.entityRenderState.exportSnapshot());
    }
    if (this.lightingApi._needsRebuild) {
      const quality = this.lightingApi.quality;
      this.gpuJournal.lightingQuality = { ...quality };
      if (this.renderer) this.renderer.setLightingQuality(quality);
      else this.bridge.setLightingQuality?.(quality);
      this.lightingApi._clearRebuildFlag();
    }
  }

  /** Per-frame tick: advance the ECS then render if state is available. */
  private tick(dt: number): void {
    this.runTickStep(dt, () => this.bridge.tick(dt));
  }

  private runTickStep(dt: number, advanceBridge: () => void): void {
    // Send camera position to WASM before tick so it can extrapolate during simulation
    if (this.audioManager.autoFollowCamera) {
      this.bridge.commandBuffer.setListenerPosition(this.cameraApi.x, this.cameraApi.y, 0);
    }

    const preFrames = this.bridge.takePhysicsFrames?.();
    if (preFrames && preFrames.length > 0) {
      this.physicsApi._dispatchFrames(preFrames);
      if (this.destroyed) return;
    }

    advanceBridge();
    if (this.destroyed) return;
    if (this.recorder) {
      this.recordingTick += 1;
    }
    this.readbackTick += 1;
    this.checkCommandRejectionCounters();

    const postFrames = this.bridge.takePhysicsFrames?.();
    if (postFrames && postFrames.length > 0) {
      this.physicsApi._dispatchFrames(postFrames);
      if (this.destroyed) return;
    }
    // After the drain: a sensor's last exit event names the old entity.
    const processed = this.bridge.processed;
    if (processed) {
      for (const id of this.ids.advance(processed.seq, processed.tickCount)) {
        this.physicsApi._forgetEntity(id);
        for (const map of this.sharedStorageMaps.values()) {
          map.delete(id);
        }
        this.eventBus.emit('entity:released', id);
        if (this.destroyed) return;
      }
    }
    const state = this.bridge.latestRenderState;

    // Update SystemViews for plugin hooks.
    // preTick hooks see the *previous* frame's views (already set before tickFn runs),
    // postTick/frameEnd hooks see the *current* frame's views (set here).
    if (state) {
      this.loop.setSystemViews({
        entityCount: state.entityCount,
        transforms: state.transforms,
        bounds: state.bounds,
        texIndices: state.texIndices,
        renderMeta: state.renderMeta,
        primParams: state.primParams,
        entityIds: state.entityIds,
        slotOf: (extId) => this.slotOf(extId),
      });
    }

    // Flush camera, immediate overrides, and lighting quality before rendering / worker sync.
    this.syncRenderWorkerState();
    // An empty world renders too: the frame is the clear. Skipping it left the
    // last image on screen after the last entity was destroyed.
    if (this.renderer && state) {
      this.renderFrame(state, dt);
    }

    // Read WASM-extrapolated listener pose and update entity-attached spatial audio
    if (state && this.audioManager.isInitialized) {
      if (this.audioManager.autoFollowCamera) {
        this.audioManager._syncListenerPose(
          state.listenerX,
          state.listenerY,
          state.listenerZ,
          this.cameraApi.rotation,
          dt,
        );
      }
      this.audioManager._updateSpatial(dt);
    }

    // Periodic non-blocking snapshot checkpoint for Mode A/B worker recovery (C9.2)
    if (
      state
      && this.config.workerRecovery
      && this.config.snapshotCheckpointIntervalTicks > 0
      && this.bridge.mode !== ExecutionMode.SingleThread
      && this.entityCount > 0
      && !this.checkpointInFlight
      && state.tickCount - this.lastCheckpointTick >= this.config.snapshotCheckpointIntervalTicks
    ) {
      this.lastCheckpointTick = state.tickCount;
      void this.captureCheckpoint();
    }
  }

  /** Render one frame through the main-thread renderer, applying and restoring any immediate overrides. */
  private renderFrame(state: GPURenderState, dt: number): void {
    if (!this.renderer) return;
    this.immediateState.pruneExpired(state.tickCount);
    let patchedImmediate = false;
    if (state.entityIds && this.immediateState.count > 0) {
      patchedImmediate = this.immediateState.patchAndCapture(
        state.transforms,
        state.bounds,
        state.entityIds,
        state.entityCount,
        state.entityIdsGeneration,
      );
    }
    const extraSlots = this.immediateState.collectExtraScatterSlots();
    try {
      if (extraSlots.length > 0) {
        this.renderer.render(state, this.camera, dt, false, extraSlots);
      } else {
        this.renderer.render(state, this.camera, dt, false);
      }
    } finally {
      if (patchedImmediate) {
        this.immediateState.restore(state.transforms, state.bounds);
      }
    }
  }

  private checkCommandRejectionCounters(): void {
    const rejected = this.bridge.rejectedCommands ?? 0;
    const dropped = this.bridge.droppedCommandBytes ?? 0;
    if (rejected > this.lastRejectedCommands || dropped > this.lastDroppedCommandBytes) {
      if (typeof __DEV__ !== 'undefined' && __DEV__) {
        console.warn(
          `[Hyperion] WASM rejected/dropped ring commands: rejectedCommands=${rejected}, droppedCommandBytes=${dropped}.`,
        );
      }
      this.lastRejectedCommands = rejected;
      this.lastDroppedCommandBytes = dropped;
    }
  }

  private syncAfterReplay(entityIds: readonly number[] | Uint32Array): void {
    const idsArray = entityIds instanceof Uint32Array ? Array.from(entityIds) : entityIds;
    this.ids.resyncLive(idsArray, 'handle');
    this.entityCount = idsArray.length;
    this.slotCacheGen = -1;
    this.slotCacheCount = -1;
    this.slotCacheIdsRef = null;
    this.slotCache.clear();
  }

  private checkDestroyed(): void {
    if (this.destroyed) throw new Error('Hyperion instance has been destroyed');
  }
}
