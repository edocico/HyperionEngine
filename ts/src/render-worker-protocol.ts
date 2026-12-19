import { collectUniqueTransferables } from './buffer-pool';
import type { LightingQuality } from './lighting-api';
import type { ImmediateOverrideRecord } from './immediate-state';
import type { ParticleEmitterConfig } from './particle-types';
import type { RenderWorkerCommandType, RenderWorkerEventType } from './protocol.generated';
import type { PixelProbeRequest, PixelProbeResult, TransformsProbeResult } from './render/debug-probe';
import type { GpuPickRequest } from './render/gpu-picker';
import type { GpuFrameTiming, PassTiming } from './render/gpu-profiler';
import type { BloomConfig } from './render/passes/bloom-pass';
import type { TransparentSortReadback } from './render/transparent-sort-probe';
import type { SyncedEntityRenderStateSnapshot } from './render/entity-render-state';
import type {
  CanvasAlphaMode,
  LoadTextureOptions,
  OutlineStyleOptions,
  PostProcessingOptions,
  RenderMode,
  TextureColorSpace,
  TextureHandle,
  TextureInfo,
  TextureRegion,
  TiledTextureTile,
} from './types';
import type { UvRect } from './sprite-atlas';

/** Pre-cropped tile bitmap transferred from Main Thread to Render Worker for `load-tiled-texture` fallback. */
export interface TiledTextureBitmapTile {
  readonly col: number;
  readonly row: number;
  readonly sw: number;
  readonly sh: number;
  readonly uvRect: UvRect;
  readonly bitmap: ImageBitmap;
}

/** Pre-decoded tiled bitmap payload for Mode A Main Thread fallback. */
export interface TiledTextureBitmapData {
  readonly width: number;
  readonly height: number;
  readonly cols: number;
  readonly rows: number;
  readonly tileSize: number;
  readonly tiles: readonly TiledTextureBitmapTile[];
}

/** Options for selection outlines (`Renderer.enableOutlines` / `Hyperion.enableOutlines`). */
export interface RenderOutlineOptions {
  color: [number, number, number, number];
  width: number;
  styles?: Readonly<Record<number, OutlineStyleOptions>>;
}

/** Per-tier texture layer counts reported by `engine.debug.textureTiers()`. */
export interface TextureTiersState {
  /** The primary tiers' format, null for rgba8unorm (then PNG and JPEG go to the primary tiers too). */
  compressedFormat: GPUTextureFormat | null;
  /** Per tier (TIER_SIZES): layers used (the reserved layer 0 included) and allocated, primary and overflow. */
  tiers: Array<{
    size: number;
    layers: number;
    allocated: number;
    overflowLayers: number;
    overflowAllocated: number;
  }>;
}

/** Snapshot of TextureManager metadata synced from the Render Worker to Main Thread. */
export interface RemoteTextureStateSnapshot {
  readonly compressedFormat: GPUTextureFormat | null;
  readonly textureTiers: TextureTiersState;
  readonly tierUtilization: number[];
  readonly gpuTextureBytes?: number;
  readonly stateSeq?: number;
  readonly ackSeq?: number;
}

export type RemoteSelectionOp = 'select' | 'deselect' | 'clear';

export interface SerializedMaterialDescriptor {
  readonly uniforms?: readonly number[];
  readonly texture?: TextureHandle | null;
  readonly wgslFragment?: string;
}

export interface SerializedViewport {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly viewProjection?: Float32Array;
}

export interface SerializedRenderTargetOptions {
  readonly filter?: 'linear' | 'nearest';
  readonly colorSpace?: TextureColorSpace;
  readonly clearColor?: readonly [number, number, number, number];
  readonly cameraVP?: Float32Array;
  readonly enabled?: boolean;
  readonly excludeSelf?: boolean;
}

/** Inbound command channel messages (Main Thread -> Render Worker). */
export type RenderWorkerInMessage =
  | { readonly type: 'prepare'; readonly powerPreference?: GPUPowerPreference }
  | {
      readonly type: 'attach-canvas';
      readonly canvas: OffscreenCanvas;
      readonly width: number;
      readonly height: number;
      readonly ecsPort: MessagePort;
      readonly commandBuffer?: SharedArrayBuffer;
      readonly cameraSyncSab?: SharedArrayBuffer | ArrayBuffer;
      readonly scatterThreshold?: number;
      readonly maxEntities?: number;
      readonly alphaMode?: CanvasAlphaMode;
      readonly clearColor?: readonly [number, number, number, number];
      readonly msaa?: 1 | 4;
    }
  | { readonly type: 'resize'; readonly width: number; readonly height: number }
  | { readonly type: 'camera-update'; readonly viewProjection: Float32Array }
  | { readonly type: 'lighting-quality'; readonly quality: LightingQuality }
  | { readonly type: 'post-processing'; readonly options: PostProcessingOptions }
  | { readonly type: 'set-msaa'; readonly samples: 1 | 4 }
  | { readonly type: 'set-bloom'; readonly enabled: boolean; readonly config?: BloomConfig }
  | { readonly type: 'set-outlines'; readonly enabled: boolean; readonly options?: RenderOutlineOptions }
  | { readonly type: 'set-selection'; readonly op: RemoteSelectionOp; readonly entityId?: number; readonly styleIndex?: number }
  | {
      readonly type: 'load-texture';
      readonly requestId: number;
      readonly url: string;
      readonly tierOrOpts?: number | LoadTextureOptions;
      readonly bitmap?: ImageBitmap;
      readonly origWidth?: number;
      readonly origHeight?: number;
    }
  | { readonly type: 'unload-texture'; readonly handle: TextureHandle; readonly clientSeq?: number }
  | {
      readonly type: 'load-tiled-texture';
      readonly requestId: number;
      readonly url: string;
      readonly opts?: { filter?: 'linear' | 'nearest'; mipmaps?: boolean };
      readonly tiledBitmaps?: TiledTextureBitmapData;
    }
  | { readonly type: 'unload-tiled-texture'; readonly handles: readonly TextureHandle[]; readonly clientSeq?: number }
  | {
      readonly type: 'create-dynamic-texture';
      readonly requestId: number;
      readonly width: number;
      readonly height: number;
      readonly opts?: LoadTextureOptions;
    }
  | {
      readonly type: 'update-texture';
      readonly handle: TextureHandle;
      readonly width?: number;
      readonly height?: number;
      readonly data?: ArrayBuffer;
      readonly bitmap?: ImageBitmap;
      readonly region?: TextureRegion;
    }
  | { readonly type: 'compact-textures'; readonly clientSeq?: number }
  | {
      readonly type: 'create-render-target';
      readonly requestId: number;
      readonly width: number;
      readonly height: number;
      readonly opts?: SerializedRenderTargetOptions;
    }
  | {
      readonly type: 'update-render-target';
      readonly id: number;
      readonly clearColor?: readonly [number, number, number, number];
      readonly cameraVP?: Float32Array;
      readonly enabled?: boolean;
      readonly excludeSelf?: boolean;
    }
  | { readonly type: 'resize-render-target'; readonly id: number; readonly width: number; readonly height: number }
  | { readonly type: 'destroy-render-target'; readonly id: number }
  | { readonly type: 'set-viewports'; readonly viewports: readonly SerializedViewport[] | null }
  | { readonly type: 'set-clear-color'; readonly r: number; readonly g: number; readonly b: number; readonly a: number }
  | {
      readonly type: 'particle-create';
      readonly remoteHandle: number;
      readonly config: ParticleEmitterConfig;
      readonly entityId?: number;
    }
  | {
      readonly type: 'particle-update';
      readonly remoteHandle: number;
      readonly config: Partial<ParticleEmitterConfig>;
    }
  | {
      readonly type: 'particle-burst';
      readonly remoteHandle: number;
      readonly count: number;
    }
  | {
      readonly type: 'particle-control';
      readonly remoteHandle: number;
      readonly action: 'pause' | 'resume' | 'stop';
    }
  | { readonly type: 'particle-destroy'; readonly remoteHandle: number }
  | { readonly type: 'particle-forget-entity'; readonly entityId: number }
  | {
      readonly type: 'immediate-patch';
      readonly entries: ReadonlyArray<ImmediateOverrideRecord | readonly [number, number, number, number | null]>;
    }
  | { readonly type: 'sync-entity-render-state'; readonly snapshot: SyncedEntityRenderStateSnapshot }
  | { readonly type: 'recompile-shader'; readonly passName: string; readonly shaderCode: string }
  | { readonly type: 'gpu-profiling'; readonly enabled: boolean }
  | { readonly type: 'debug-probe-pixels'; readonly requestId: number; readonly request: PixelProbeRequest }
  | { readonly type: 'debug-probe-transforms'; readonly requestId: number }
  | { readonly type: 'debug-probe-sort'; readonly requestId: number }
  | { readonly type: 'register-material'; readonly id: number; readonly descriptor: SerializedMaterialDescriptor }
  | { readonly type: 'update-material-uniforms'; readonly id: number; readonly uniforms: readonly number[] }
  | { readonly type: 'unregister-material'; readonly id: number }
  | { readonly type: 'register-primitive-type'; readonly typeId: number; readonly wgslSource: string }
  | { readonly type: 'add-post-process'; readonly name: string; readonly wgslSource: string; readonly uniforms?: readonly number[] }
  | { readonly type: 'update-post-process'; readonly name: string; readonly uniforms: readonly number[] }
  | { readonly type: 'remove-post-process'; readonly name: string }
  | { readonly type: 'register-worker-pass'; readonly name: string; readonly moduleUrl: string; readonly params?: Record<string, unknown> }
  | { readonly type: 'update-worker-pass'; readonly name: string; readonly params: Record<string, unknown> }
  | { readonly type: 'unregister-worker-pass'; readonly name: string }
  | { readonly type: 'create-mesh'; readonly handle: number; readonly vertices: ArrayBuffer; readonly indices: ArrayBuffer; readonly indexFormat: 'uint16' | 'uint32' }
  | { readonly type: 'update-mesh'; readonly handle: number; readonly vertices: ArrayBuffer; readonly indices: ArrayBuffer; readonly indexFormat: 'uint16' | 'uint32' }
  | { readonly type: 'destroy-mesh'; readonly handle: number }
  | { readonly type: 'set-paused'; readonly paused: boolean }
  | { readonly type: 'set-render-mode'; readonly mode: RenderMode }
  | { readonly type: 'request-render' }
  | { readonly type: 'gpu-pick'; readonly requestId: number; readonly request: GpuPickRequest }
  | { readonly type: 'rebind-ecs-port'; readonly ecsPort: MessagePort }
  | { readonly type: 'recover-device'; readonly attempt?: number }
  | { readonly type: 'shutdown' };

/** Outbound event channel messages (Render Worker -> Main Thread). */
export type RenderWorkerOutMessage =
  | { readonly type: 'prepared' }
  | {
      readonly type: 'ready';
      readonly gpuBufferBytes?: number;
      readonly gpuTextureBytes?: number;
      readonly compressedFormat?: GPUTextureFormat | null;
      readonly gpuProfilingSupported?: boolean;
      readonly textureTiers?: TextureTiersState;
      readonly tierUtilization?: number[];
      readonly stateSeq?: number;
      readonly ackSeq?: number;
    }
  | { readonly type: 'gpu-stats'; readonly gpuBufferBytes: number; readonly drawCalls?: number }
  | {
      readonly type: 'texture-state';
      readonly compressedFormat: GPUTextureFormat | null;
      readonly textureTiers: TextureTiersState;
      readonly tierUtilization: number[];
      readonly gpuTextureBytes?: number;
      readonly stateSeq?: number;
      readonly ackSeq?: number;
    }
  | {
      readonly type: 'texture-result';
      readonly requestId: number;
      readonly ok: true;
      readonly handle: TextureHandle;
      readonly info: TextureInfo | null;
      readonly compressedFormat: GPUTextureFormat | null;
      readonly textureTiers: TextureTiersState;
      readonly tierUtilization: number[];
      readonly gpuTextureBytes?: number;
      readonly stateSeq?: number;
      readonly ackSeq?: number;
    }
  | {
      readonly type: 'texture-result';
      readonly requestId: number;
      readonly ok: false;
      readonly error: string;
      readonly retryWithMainThreadBitmap?: boolean;
      readonly bytes?: ArrayBuffer;
    }
  | {
      readonly type: 'tiled-texture-result';
      readonly requestId: number;
      readonly ok: true;
      readonly width: number;
      readonly height: number;
      readonly cols: number;
      readonly rows: number;
      readonly tileSize: number;
      readonly tiles: readonly TiledTextureTile[];
      readonly tileInfos: readonly TextureInfo[];
      readonly compressedFormat: GPUTextureFormat | null;
      readonly textureTiers: TextureTiersState;
      readonly tierUtilization: number[];
      readonly gpuTextureBytes?: number;
      readonly stateSeq?: number;
      readonly ackSeq?: number;
    }
  | {
      readonly type: 'tiled-texture-result';
      readonly requestId: number;
      readonly ok: false;
      readonly error: string;
      readonly retryWithMainThreadBitmap?: boolean;
      readonly bytes?: ArrayBuffer;
    }
  | {
      readonly type: 'render-target-result';
      readonly requestId: number;
      readonly ok: true;
      readonly id: number;
      readonly texture: TextureHandle;
      readonly width: number;
      readonly height: number;
    }
  | {
      readonly type: 'render-target-result';
      readonly requestId: number;
      readonly ok: false;
      readonly error: string;
    }
  | {
      readonly type: 'gpu-timings';
      readonly timings: PassTiming[];
      readonly frameTiming: GpuFrameTiming | null;
    }
  | {
      readonly type: 'debug-probe-pixels-result';
      readonly requestId: number;
      readonly ok: true;
      readonly result: PixelProbeResult;
    }
  | {
      readonly type: 'debug-probe-pixels-result';
      readonly requestId: number;
      readonly ok: false;
      readonly error: string;
    }
  | {
      readonly type: 'debug-probe-transforms-result';
      readonly requestId: number;
      readonly ok: true;
      readonly result: TransformsProbeResult;
    }
  | {
      readonly type: 'debug-probe-transforms-result';
      readonly requestId: number;
      readonly ok: false;
      readonly error: string;
    }
  | {
      readonly type: 'debug-probe-sort-result';
      readonly requestId: number;
      readonly ok: true;
      readonly result: TransparentSortReadback;
    }
  | {
      readonly type: 'debug-probe-sort-result';
      readonly requestId: number;
      readonly ok: false;
      readonly error: string;
    }
  | { readonly type: 'gpu-uncaptured-error'; readonly message: string }
  | { readonly type: 'device-lost'; readonly reason: string }
  | {
      readonly type: 'device-recovered';
      readonly ok: boolean;
      readonly attempt: number;
      readonly texturesRestored: number;
      readonly textureRemap: readonly (readonly [number, number])[];
      readonly error?: string;
    }
  | { readonly type: 'gpu-pick-result'; readonly requestId: number; readonly ok: true; readonly ids: number[] }
  | { readonly type: 'gpu-pick-result'; readonly requestId: number; readonly ok: false; readonly error: string }
  | { readonly type: 'error'; readonly error: string };

// Compile-time SSOT exhaustiveness checks against protocol/protocol.json.
type _AssertAllCmdsCovered = Exclude<RenderWorkerCommandType, RenderWorkerInMessage['type']> extends never ? true : never;
type _AssertNoExtraCmds = Exclude<RenderWorkerInMessage['type'], RenderWorkerCommandType> extends never ? true : never;
type _AssertAllEventsCovered = Exclude<RenderWorkerEventType, RenderWorkerOutMessage['type']> extends never ? true : never;
type _AssertNoExtraEvents = Exclude<RenderWorkerOutMessage['type'], RenderWorkerEventType> extends never ? true : never;
const _EXHAUSTIVE_CMDS: [_AssertAllCmdsCovered, _AssertNoExtraCmds] = [true, true];
const _EXHAUSTIVE_EVENTS: [_AssertAllEventsCovered, _AssertNoExtraEvents] = [true, true];
void _EXHAUSTIVE_CMDS;
void _EXHAUSTIVE_EVENTS;

const HAS_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/**
 * Resolve relative asset URLs on the Main Thread before sending to Render Worker,
 * because a bundled worker module at `/assets/render-worker-HASH.js` would
 * otherwise resolve relative `fetch(url)` paths against `/assets/`.
 */
export function resolveWorkerAssetUrl(url: string): string {
  if (!url || HAS_SCHEME_RE.test(url)) return url;
  const g = globalThis as unknown as {
    document?: { baseURI?: string };
    location?: { href?: string };
  };
  const base = g.document?.baseURI || g.location?.href;
  if (!base) return url;
  try {
    return new URL(url, base).href;
  } catch {
    return url;
  }
}

export type DebugProbeTransferPayload =
  | { readonly kind: 'pixels'; readonly result: PixelProbeResult }
  | { readonly kind: 'transforms'; readonly result: TransformsProbeResult }
  | { readonly kind: 'sort'; readonly result: TransparentSortReadback };

/** Collect unique ArrayBuffer transferables from a dev probe readback result. */
export function collectDebugProbeTransferables(payload: DebugProbeTransferPayload): ArrayBuffer[] {
  switch (payload.kind) {
    case 'pixels':
      return collectUniqueTransferables([payload.result.viewProjection.buffer as ArrayBuffer]);
    case 'transforms':
      return collectUniqueTransferables([
        payload.result.gpuRows.buffer as ArrayBuffer,
        payload.result.cpuRows.buffer as ArrayBuffer,
        payload.result.entityIds.buffer as ArrayBuffer,
      ]);
    case 'sort': {
      const r = payload.result;
      return collectUniqueTransferables([
        r.frame.viewProjection.buffer as ArrayBuffer,
        r.frame.bounds.buffer as ArrayBuffer,
        r.frame.entityIds.buffer as ArrayBuffer,
        r.frame.renderMeta.buffer as ArrayBuffer,
        r.frame.texIndices.buffer as ArrayBuffer,
        r.diag.buffer as ArrayBuffer,
        r.gathered.lo.buffer as ArrayBuffer,
        r.gathered.hi.buffer as ArrayBuffer,
        r.gathered.vals.buffer as ArrayBuffer,
        r.digitBase.buffer as ArrayBuffer,
        r.order.buffer as ArrayBuffer,
      ]);
    }
  }
}
