import { premultiplyRgba8Srgb } from './color';
import { isKTX2, parseKTX2, VK_FORMAT } from './ktx2-parser';
import { BasisTranscoder, type TranscodeTarget } from './basis-transcoder';
import { BasisWorkerPool } from './basis-worker-pool';
import { KTX2StreamLoader, type KTX2StreamHeader } from './ktx2-stream-loader';
import { StreamingScheduler } from './texture-streaming';
import { GpuMipmapGenerator } from './render/mipmap-generator';
import { isCompressedFormat, toSrgbFormat, toUnormFormat } from './render/formats';
import type { RemoteTextureStateSnapshot, TiledTextureBitmapData } from './render-worker-protocol';
import { tileGridLayout, type UvRect } from './sprite-atlas';
import type {
  DynamicTextureSource,
  KTX2Variants,
  LoadTextureOptions,
  StandaloneTexture,
  TextureAddressMode,
  TextureColorSpace,
  TextureHandle,
  TextureInfo,
  TextureRegion,
  TiledTexture,
  TiledTextureTile,
} from './types';

import {
  TEX_HANDLE_GENERATION_MASK,
  TEX_HANDLE_GENERATION_SHIFT,
  TEX_HANDLE_LAYER_MASK,
  TEX_HANDLE_NEAREST_BIT,
  TEX_HANDLE_OVERFLOW_BIT,
  TEX_HANDLE_STANDALONE_TIER,
  TEX_HANDLE_TIER_MASK,
  TEX_HANDLE_TIER_SHIFT,
} from './protocol.generated';

/** Texture2DArray size tiers (pixels). */
export const TIER_SIZES = [64, 128, 256, 512] as const;
export const NUM_TIERS = TIER_SIZES.length;
export const MAX_LAYERS_PER_TIER = 256;
export const MAX_STANDALONE_SLOTS = 6;
const OVERFLOW_TIER_FORMAT: GPUTextureFormat = 'rgba8unorm-srgb';

const TEX_TABLE_BUCKETS = 9; // 0..3 primary, 4..7 overflow, 8 standalone
const TEX_TABLE_ENTRY_WORDS = 4; // 16 bytes per TexTableEntry
const TEX_TABLE_TOTAL_ENTRIES = TEX_TABLE_BUCKETS * MAX_LAYERS_PER_TIER; // 2304
const TEX_TABLE_BYTES = TEX_TABLE_TOTAL_ENTRIES * TEX_TABLE_ENTRY_WORDS * 4; // 36,864 B
const TEX_FLAG_TRACKED = 0x80000000;
const TEX_FLAG_PREMULTIPLIED = 1 << 24;

const GENERATION_MASK = TEX_HANDLE_GENERATION_MASK;
const NEAREST_BIT = TEX_HANDLE_NEAREST_BIT;
const OVERFLOW_BIT = TEX_HANDLE_OVERFLOW_BIT;

/**
 * Compute the number of mip levels for a square texture of the given size.
 * E.g. 64→7, 128→8, 256→9, 512→10.
 */
export function mipLevelCount(size: number): number {
  return Math.floor(Math.log2(size)) + 1;
}

/**
 * Compute copy extent for `mip` when transferring or uploading tier textures.
 * Block-compressed formats (BC7 / ASTC 4x4) require extents aligned to multiples
 * of the 4x4 block size (covering both NPOT and sub-block mips).
 */
export function mipCopyExtent(baseSize: number, mip: number, isCompressed: boolean): number {
  const raw = Math.max(1, baseSize >> mip);
  return isCompressed ? Math.ceil(raw / 4) * 4 : raw;
}

/** Exponential growth steps for lazy tier allocation. */
const GROWTH_STEPS = [16, 32, 64, 128, 256] as const;

/**
 * Select the appropriate tier for an image based on its largest dimension.
 * Images fit inside the smallest tier >= `max(width, height)`.
 */
export function selectTier(width: number, height: number): number {
  const maxDim = Math.max(width, height);
  for (let i = 0; i < TIER_SIZES.length; i++) {
    if (maxDim <= TIER_SIZES[i]) return i;
  }
  return TIER_SIZES.length - 1;
}

export interface BitmapTargetSpec {
  readonly tier: number;
  readonly tierSize: number;
  readonly width: number;
  readonly height: number;
  readonly needsResize: boolean;
  readonly uvRect: UvRect;
}

/**
 * Compute target tier, upload dimensions, whether resizing is required, and
 * normalized UV rect for an image of original dimensions `(origWidth, origHeight)`.
 */
export function computeBitmapTargetSpec(
  origWidth: number,
  origHeight: number,
  tierOrOpts?: number | LoadTextureOptions,
): BitmapTargetSpec {
  const tierOverride = typeof tierOrOpts === 'number' ? tierOrOpts : (tierOrOpts?.tier ?? -1);
  if (tierOverride !== -1 && (tierOverride < 0 || tierOverride >= NUM_TIERS)) {
    throw new Error(`Invalid tier override: ${tierOverride}, must be 0-${NUM_TIERS - 1}`);
  }
  const preserveAspect = typeof tierOrOpts === 'object' && tierOrOpts !== null
    ? (tierOrOpts.preserveAspect ?? false)
    : false;
  const tier = tierOverride === -1 ? selectTier(origWidth, origHeight) : tierOverride;
  const tierSize = TIER_SIZES[tier];
  if (preserveAspect) {
    if (origWidth <= tierSize && origHeight <= tierSize) {
      return {
        tier,
        tierSize,
        width: origWidth,
        height: origHeight,
        needsResize: false,
        uvRect: [0, 0, origWidth / tierSize, origHeight / tierSize],
      };
    }
    const scale = tierSize / Math.max(origWidth, origHeight);
    const width = Math.max(1, Math.round(origWidth * scale));
    const height = Math.max(1, Math.round(origHeight * scale));
    return {
      tier,
      tierSize,
      width,
      height,
      needsResize: true,
      uvRect: [0, 0, width / tierSize, height / tierSize],
    };
  }
  return {
    tier,
    tierSize,
    width: tierSize,
    height: tierSize,
    needsResize: origWidth !== tierSize || origHeight !== tierSize,
    uvRect: [0, 0, 1, 1],
  };
}

const fetchedErrorBytes = new WeakMap<object, ArrayBuffer>();

function attachFetchedBytes(err: unknown, bytes: ArrayBuffer): Error {
  const error = err instanceof Error ? err : new Error(String(err));
  if (!fetchedErrorBytes.has(error)) {
    fetchedErrorBytes.set(error, bytes);
  }
  return error;
}

/** Retrieve and consume raw fetched bytes attached to a failed worker decode error. */
export function takeFetchedErrorBytes(err: unknown): ArrayBuffer | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const bytes = fetchedErrorBytes.get(err);
  if (bytes) fetchedErrorBytes.delete(err);
  return bytes;
}

/**
 * Pack tier, layer, overflow flag, nearest sampler bit, and 11-bit generation
 * into a single branded `TextureHandle` (`i32`/`u32` wire representation):
 * `[overflow:31][nearest:30][generation:29..19][tier:18..16][layer:15..0]`.
 *
 * Notice we intentionally keep signed bitwise `|` (no `>>> 0`) so legacy bit
 * equality checks like `(0x80000000 | (tier << 16) | layer)` match identically
 * when `nearest = false` and `generation = 0`.
 */
export function packTextureIndex(
  tier: number,
  layer: number,
  overflow = false,
  nearest = false,
  generation = 0,
): TextureHandle {
  return (
    (overflow ? OVERFLOW_BIT : 0) |
    (nearest ? NEAREST_BIT : 0) |
    ((generation & GENERATION_MASK) << TEX_HANDLE_GENERATION_SHIFT) |
    ((tier & TEX_HANDLE_TIER_MASK) << TEX_HANDLE_TIER_SHIFT) |
    (layer & TEX_HANDLE_LAYER_MASK)
  ) as TextureHandle;
}

/**
 * Unpack tier, layer, overflow flag, nearest flag, and 11-bit generation
 * from a packed `TextureHandle`.
 */
export function unpackTextureIndex(packed: number): {
  tier: number;
  layer: number;
  overflow: boolean;
  nearest: boolean;
  generation: number;
} {
  return {
    overflow: (packed & OVERFLOW_BIT) !== 0,
    nearest: (packed & NEAREST_BIT) !== 0,
    generation: (packed >>> TEX_HANDLE_GENERATION_SHIFT) & GENERATION_MASK,
    tier: (packed >>> TEX_HANDLE_TIER_SHIFT) & TEX_HANDLE_TIER_MASK,
    layer: packed & TEX_HANDLE_LAYER_MASK,
  };
}

/** Toggle the nearest-sampler bit (bit 30) on an existing {@link TextureHandle}. */
export function withNearestFilter(handle: TextureHandle, nearest = true): TextureHandle {
  const cleared = handle & ~NEAREST_BIT;
  return (nearest ? (cleared | NEAREST_BIT) : cleared) as TextureHandle;
}

/**
 * Min-heap priority queue for texture loading prioritization.
 * Lower priority value = higher urgency (closer to camera = load first).
 */
export class TexturePriorityQueue {
  private heap: { url: string; priority: number }[] = [];
  private urlToIndex: Map<string, number> = new Map();

  get size(): number {
    return this.heap.length;
  }

  /** Add a URL with a given priority. If the URL already exists, updates its priority. */
  enqueue(url: string, priority: number): void {
    if (this.urlToIndex.has(url)) {
      this.updatePriority(url, priority);
      return;
    }
    const idx = this.heap.length;
    this.heap.push({ url, priority });
    this.urlToIndex.set(url, idx);
    this._bubbleUp(idx);
  }

  /** Remove and return the URL with the lowest priority value (highest urgency). */
  dequeue(): string | null {
    if (this.heap.length === 0) return null;
    const top = this.heap[0];
    const last = this.heap.pop()!;
    this.urlToIndex.delete(top.url);
    if (this.heap.length > 0) {
      this.heap[0] = last;
      this.urlToIndex.set(last.url, 0);
      this._sinkDown(0);
    }
    return top.url;
  }

  /** Return the URL with the lowest priority value without removing it. */
  peek(): string | null {
    if (this.heap.length === 0) return null;
    return this.heap[0].url;
  }

  /** Update the priority for an existing URL. No-op if URL is not in the queue. */
  updatePriority(url: string, priority: number): void {
    const idx = this.urlToIndex.get(url);
    if (idx === undefined) return;
    const old = this.heap[idx].priority;
    this.heap[idx].priority = priority;
    if (priority < old) this._bubbleUp(idx);
    else this._sinkDown(idx);
  }

  /** Remove all entries from the queue. */
  clear(): void {
    this.heap.length = 0;
    this.urlToIndex.clear();
  }

  private _bubbleUp(idx: number): void {
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (this.heap[parent].priority <= this.heap[idx].priority) break;
      this._swap(parent, idx);
      idx = parent;
    }
  }

  private _sinkDown(idx: number): void {
    const len = this.heap.length;
    while (true) {
      let smallest = idx;
      const left = 2 * idx + 1;
      const right = 2 * idx + 2;
      if (left < len && this.heap[left].priority < this.heap[smallest].priority) smallest = left;
      if (right < len && this.heap[right].priority < this.heap[smallest].priority) smallest = right;
      if (smallest === idx) break;
      this._swap(smallest, idx);
      idx = smallest;
    }
  }

  private _swap(a: number, b: number): void {
    [this.heap[a], this.heap[b]] = [this.heap[b], this.heap[a]];
    this.urlToIndex.set(this.heap[a].url, a);
    this.urlToIndex.set(this.heap[b].url, b);
  }
}

const MAX_CONCURRENT_FETCHES = 6;

interface NormalizedLoadOptions {
  tierOverride: number;
  filter: 'linear' | 'nearest';
  preserveAspect: boolean;
  mipmaps: boolean;
  addressModeU: TextureAddressMode;
  addressModeV: TextureAddressMode;
  anisotropy: boolean;
  colorSpace: TextureColorSpace;
  samplerMode: number;
  cacheKey: string;
}

interface StandaloneEntry {
  slot: number;
  extSlot: number;
  texture: GPUTexture;
  view: GPUTextureView;
  width: number;
  height: number;
  mipCount: number;
  format: GPUTextureFormat;
  colorSpace: TextureColorSpace;
  samplerMode: number;
  premultiplied?: boolean;
  refCount: number;
  generation: number;
  cacheKey: string | null;
  dynamic: boolean;
}

function normalizeAnisotropy(anisotropy?: boolean | number): boolean {
  return typeof anisotropy === 'number' ? anisotropy > 1 : Boolean(anisotropy);
}

/**
 * Resolves base GPU sampler mode (wrap + anisotropy). Nearest vs linear is
 * carried orthogonally per handle in `TEX_HANDLE_NEAREST_BIT` so both share one
 * GPU layer and `texTable` entry cleanly while preserving wrap modes.
 */
function resolveSamplerMode(opts?: {
  filter?: 'linear' | 'nearest';
  addressModeU?: TextureAddressMode;
  addressModeV?: TextureAddressMode;
  anisotropy?: boolean | number;
}): number {
  const u = opts?.addressModeU ?? 'clamp';
  const v = opts?.addressModeV ?? 'clamp';
  const aniso = normalizeAnisotropy(opts?.anisotropy);
  if (u === 'mirror' || u === 'mirror-repeat' || v === 'mirror' || v === 'mirror-repeat') return 3;
  if (u === 'repeat' || v === 'repeat') return aniso ? 5 : 2;
  if (aniso) return 4;
  return 0;
}

interface FetchJob {
  url: string;
  queueKey: string;
  options: NormalizedLoadOptions;
  priority: number;
  resolve: (packed: TextureHandle) => void;
  reject: (err: Error) => void;
}

interface InFlightEntry {
  readonly promise: Promise<TextureHandle>;
  readonly filter: 'linear' | 'nearest';
  readonly mipmaps: boolean;
  readonly job: FetchJob;
}

interface SlotRecord {
  cacheKey: string;
  bitmapKey: string;
  refCount: number;
  width: number;
  height: number;
  uvRect: UvRect;
  mipCount: number;
  baseHandle: TextureHandle;
  samplerMode?: number;
  premultiplied?: boolean;
}

/** Per-tier state for lazy allocation, generational free-list reuse, defragmentation, and mipmaps. */
interface TierState {
  size: number;
  format: GPUTextureFormat;
  texture: GPUTexture | null;
  view: GPUTextureView | null;
  mipCount: number;
  allocatedLayers: number;
  nextFreeLayer: number;
  highWaterLayer: number;
  activeLayers: number;
  freeList: number[];
  generations: Uint16Array;
  slots: Array<SlotRecord | null>;
  logicalToPhysical: Int16Array;
  physicalToLogical: Int16Array;
  physicalNextFreeLayer: number;
  physicalHighWaterLayer: number;
  physicalFreeList: number[];
  // Overflow (rgba8unorm-srgb for PNG/JPEG on compressed-primary devices)
  overflowTexture: GPUTexture | null;
  overflowView: GPUTextureView | null;
  overflowMipCount: number;
  overflowAllocatedLayers: number;
  overflowNextFreeLayer: number;
  overflowHighWaterLayer: number;
  overflowActiveLayers: number;
  overflowFreeList: number[];
  overflowGenerations: Uint16Array;
  overflowSlots: Array<SlotRecord | null>;
  overflowLogicalToPhysical: Int16Array;
  overflowPhysicalToLogical: Int16Array;
  overflowPhysicalNextFreeLayer: number;
  overflowPhysicalHighWaterLayer: number;
  overflowPhysicalFreeList: number[];
}

function normalizeOptions(
  url: string,
  tierOrOpts?: number | LoadTextureOptions,
): NormalizedLoadOptions {
  if (typeof tierOrOpts === 'number' || tierOrOpts === undefined) {
    const tierOverride = tierOrOpts ?? -1;
    // Plain loadTexture(url) or loadTexture(url, tier) keeps raw URL as cacheKey for exact compatibility.
    return {
      tierOverride,
      filter: 'linear',
      preserveAspect: false,
      mipmaps: false,
      addressModeU: 'clamp',
      addressModeV: 'clamp',
      anisotropy: false,
      colorSpace: 'srgb',
      samplerMode: 0,
      cacheKey: url,
    };
  }
  const tierOverride = tierOrOpts.tier ?? -1;
  const filter = tierOrOpts.filter ?? 'linear';
  const preserveAspect = tierOrOpts.preserveAspect ?? false;
  const mipmaps = tierOrOpts.mipmaps ?? false;
  const addressModeU = tierOrOpts.addressModeU ?? 'clamp';
  const addressModeV = tierOrOpts.addressModeV ?? 'clamp';
  const anisotropy = normalizeAnisotropy(tierOrOpts.anisotropy);
  const colorSpace = tierOrOpts.colorSpace ?? 'srgb';
  const samplerMode = resolveSamplerMode({ filter, addressModeU, addressModeV, anisotropy });
  // Linear vs nearest clamp shares the exact same GPU layer and cache entry!
  const nonFilterSamplerMode = filter === 'nearest'
    ? resolveSamplerMode({ filter: 'linear', addressModeU, addressModeV, anisotropy })
    : samplerMode;
  const cacheKey = !preserveAspect && tierOverride === -1 && nonFilterSamplerMode === 0 && colorSpace === 'srgb'
    ? url
    : `${url}#t=${tierOverride},a=${preserveAspect ? 1 : 0},s=${nonFilterSamplerMode},c=${colorSpace}`;
  return {
    tierOverride,
    filter,
    preserveAspect,
    mipmaps,
    addressModeU,
    addressModeV,
    anisotropy,
    colorSpace,
    samplerMode,
    cacheKey,
  };
}

function smallestGrowthStep(needed: number): number {
  let chosen = MAX_LAYERS_PER_TIER;
  for (const step of GROWTH_STEPS) {
    if (step >= needed) {
      chosen = step;
      break;
    }
  }
  return Math.min(chosen, MAX_LAYERS_PER_TIER);
}

/**
 * Manages 4 tiers of Texture2DArray (64, 128, 256, 512 px), generational
 * layer reuse (`freeList`), `nearest`/`linear` samplers, opt-in GPU mipmap
 * generation, non-square aspect sub-rects, tiled/standalone large images, and
 * pre-compressed KTX2 direct upload (P7).
 */
export class TextureManager {
  private readonly device: GPUDevice;
  private readonly tiers: TierState[];
  private readonly _sampler: GPUSampler;
  private readonly _nearestSampler: GPUSampler;
  private readonly _repeatSampler: GPUSampler;
  private readonly _mirrorSampler: GPUSampler;
  private readonly _anisoSampler: GPUSampler;
  private readonly _repeatAnisoSampler: GPUSampler;
  private mipmapGenerator: GpuMipmapGenerator | null = null;
  private readonly premultiplyScratch = new Map<string, GPUTexture>();
  private activeFetches = 0;
  private readonly fetchQueue: FetchJob[] = [];
  private readonly priorityQueue = new TexturePriorityQueue();
  private readonly jobByUrl = new Map<string, FetchJob>();
  private readonly cache = new Map<string, TextureHandle>();
  private readonly inFlight = new Map<string, InFlightEntry>();
  private readonly inFlightRefs = new Map<string, number>();
  private readonly bitmapCache = new Map<string, ImageBitmap>();
  private readonly zeroBuffers = new Map<number, Uint8Array<ArrayBuffer>>();
  private readonly standaloneTextures = new Set<StandaloneTexture>();
  private readonly standaloneGenerations = new Uint16Array(MAX_LAYERS_PER_TIER);
  private readonly standaloneEntries = new Array<StandaloneEntry | null>(MAX_LAYERS_PER_TIER).fill(null);
  private readonly standaloneFreeSlots: number[] = [];
  private standaloneNextSlot = 1;
  private basisPool: BasisWorkerPool | null = null;
  private streamingScheduler: StreamingScheduler | null = null;
  private readonly activeStreams = new Map<string, {
    url: string;
    options: NormalizedLoadOptions;
    priority: number;
    layer: number;
    physLayer: number;
    isOverflow: boolean;
    actualTier: number;
    target: TranscodeTarget;
    targetFormat: GPUTextureFormat;
    allocated: boolean;
    uploadedMips: number;
    resolve: (h: TextureHandle) => void;
    reject: (err: Error) => void;
  }>();
  private readonly extBindings = new Array<StandaloneEntry | null>(MAX_STANDALONE_SLOTS).fill(null);
  private readonly extPlaceholders = new Array<{ texture: GPUTexture; view: GPUTextureView } | null>(MAX_STANDALONE_SLOTS).fill(null);
  private readonly texTableData = new Uint32Array(TEX_TABLE_TOTAL_ENTRIES * TEX_TABLE_ENTRY_WORDS);
  private texTableBuffer: GPUBuffer | null = null;
  private loaded = 0;
  private total = 0;
  private _stateSeq = 0;
  onProgress: ((loaded: number, total: number) => void) | null = null;

  /**
   * Called after a tier or overflow tier grows, shrinks, or upgrades mipmaps.
   * Growth/shrink replaces the tier's texture and view and destroys the old
   * texture, so whoever registered a view (`getTierView`, `getOverflowTierView`)
   * must fetch it again.
   */
  onViewsChanged: (() => void) | null = null;

  /** When true, ImageBitmaps are kept in memory after upload for device-lost re-upload. */
  readonly retainBitmaps: boolean;

  /** The compressed texture format for primary tiers, or null for rgba8unorm. */
  readonly compressedFormat: GPUTextureFormat | null;

  constructor(
    device: GPUDevice,
    opts?: {
      retainBitmaps?: boolean;
      compressedFormat?: GPUTextureFormat | null;
      generateMipmaps?: boolean;
    },
  ) {
    this.device = device;
    this.retainBitmaps = opts?.retainBitmaps ?? false;
    this.compressedFormat = opts?.compressedFormat ?? null;
    const defaultMips = opts?.generateMipmaps ?? false;

    this._sampler = device.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
    });
    this._nearestSampler = device.createSampler({
      magFilter: 'nearest',
      minFilter: 'nearest',
      mipmapFilter: 'nearest',
    });
    this._repeatSampler = device.createSampler({
      addressModeU: 'repeat',
      addressModeV: 'repeat',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
    });
    this._mirrorSampler = device.createSampler({
      addressModeU: 'mirror-repeat',
      addressModeV: 'mirror-repeat',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
    });
    this._anisoSampler = device.createSampler({
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
      maxAnisotropy: 16,
    });
    this._repeatAnisoSampler = device.createSampler({
      addressModeU: 'repeat',
      addressModeV: 'repeat',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
      maxAnisotropy: 16,
    });

    this.tiers = [];
    for (let tier = 0; tier < NUM_TIERS; tier++) {
      const size = TIER_SIZES[tier];
      const primaryFormat = toSrgbFormat(this.compressedFormat ?? 'rgba8unorm');
      const primaryMips = defaultMips && !isCompressedFormat(primaryFormat) ? mipLevelCount(size) : 1;
      const overflowMips = defaultMips ? mipLevelCount(size) : 1;
      this.tiers.push({
        size,
        format: primaryFormat,
        texture: null,
        view: null,
        mipCount: primaryMips,
        allocatedLayers: 0,
        nextFreeLayer: 0,
        highWaterLayer: 0,
        activeLayers: 0,
        freeList: [],
        generations: new Uint16Array(MAX_LAYERS_PER_TIER),
        slots: new Array<SlotRecord | null>(MAX_LAYERS_PER_TIER).fill(null),
        logicalToPhysical: new Int16Array(MAX_LAYERS_PER_TIER).fill(-1),
        physicalToLogical: new Int16Array(MAX_LAYERS_PER_TIER).fill(-1),
        physicalNextFreeLayer: 0,
        physicalHighWaterLayer: 0,
        physicalFreeList: [],
        overflowTexture: null,
        overflowView: null,
        overflowMipCount: overflowMips,
        overflowAllocatedLayers: 0,
        overflowNextFreeLayer: 0,
        overflowHighWaterLayer: 0,
        overflowActiveLayers: 0,
        overflowFreeList: [],
        overflowGenerations: new Uint16Array(MAX_LAYERS_PER_TIER),
        overflowSlots: new Array<SlotRecord | null>(MAX_LAYERS_PER_TIER).fill(null),
        overflowLogicalToPhysical: new Int16Array(MAX_LAYERS_PER_TIER).fill(-1),
        overflowPhysicalToLogical: new Int16Array(MAX_LAYERS_PER_TIER).fill(-1),
        overflowPhysicalNextFreeLayer: 0,
        overflowPhysicalHighWaterLayer: 0,
        overflowPhysicalFreeList: [],
      });
    }

    if (typeof device.createBuffer === 'function' && typeof device.queue?.writeBuffer === 'function') {
      const storageUsage = typeof GPUBufferUsage !== 'undefined'
        ? (GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST)
        : (0x80 | 0x08);
      this.texTableBuffer = device.createBuffer({
        label: 'tex-table',
        size: TEX_TABLE_BYTES,
        usage: storageUsage,
      });
      device.queue.writeBuffer(this.texTableBuffer, 0, this.texTableData);
    }
  }

  /** Returns the GPU storage buffer backing the 2304-entry `texTable`, or `null` in minimal mocks. */
  getTexTableBuffer(): GPUBuffer | null {
    return this.texTableBuffer;
  }

  private texTableBucket(tier: number, overflow: boolean): number {
    if (tier === TEX_HANDLE_STANDALONE_TIER) return 8;
    return overflow ? 4 + tier : tier;
  }

  private writeTexTableEntry(
    bucket: number,
    slot: number,
    opts: {
      physLayer: number;
      physTier: number;
      overflow: boolean;
      samplerMode: number;
      linear: boolean;
      premultiplied?: boolean;
      generation: number;
      standaloneSlot: number;
      width: number;
      height: number;
      tracked: boolean;
    },
  ): void {
    const wordOff = (bucket * MAX_LAYERS_PER_TIER + (slot & 0xFF)) * TEX_TABLE_ENTRY_WORDS;
    const flags =
      ((opts.tracked ? TEX_FLAG_TRACKED : 0)
        | (opts.premultiplied ? TEX_FLAG_PREMULTIPLIED : 0)
        | ((opts.standaloneSlot & 0x1F) << 19)
        | ((opts.generation & GENERATION_MASK) << 8)
        | ((opts.linear ? 1 : 0) << 7)
        | ((opts.samplerMode & 0x7) << 4)
        | ((opts.overflow ? 1 : 0) << 3)
        | (opts.physTier & 0x7)) >>> 0;
    this.texTableData[wordOff] = opts.physLayer >>> 0;
    this.texTableData[wordOff + 1] = flags;
    this.texTableData[wordOff + 2] = opts.width >>> 0;
    this.texTableData[wordOff + 3] = opts.height >>> 0;
    if (this.texTableBuffer && typeof this.device.queue?.writeBuffer === 'function') {
      this.device.queue.writeBuffer(
        this.texTableBuffer,
        wordOff * 4,
        this.texTableData,
        wordOff,
        TEX_TABLE_ENTRY_WORDS,
      );
    }
  }

  /** Monotonic sequence incremented on every TextureManager state mutation. */
  get stateSeq(): number {
    return this._stateSeq;
  }

  private getZeroBuffer(tierSize: number): Uint8Array<ArrayBuffer> {
    let buf = this.zeroBuffers.get(tierSize);
    if (!buf) {
      buf = new Uint8Array(new ArrayBuffer(tierSize * tierSize * 4));
      this.zeroBuffers.set(tierSize, buf);
    }
    return buf;
  }

  private clearLayerIfPartialReuse(
    texture: GPUTexture,
    format: GPUTextureFormat,
    tierSize: number,
    layer: number,
    reused: boolean,
    width: number,
    height: number,
  ): void {
    if (!reused || isCompressedFormat(format)) return;
    if (width >= tierSize && height >= tierSize) return;
    this.device.queue.writeTexture(
      { texture, mipLevel: 0, origin: { x: 0, y: 0, z: layer } },
      this.getZeroBuffer(tierSize),
      { bytesPerRow: tierSize * 4, rowsPerImage: tierSize },
      { width: tierSize, height: tierSize, depthOrArrayLayers: 1 },
    );
  }

  private getMipmapGenerator(): GpuMipmapGenerator {
    if (!this.mipmapGenerator) {
      this.mipmapGenerator = new GpuMipmapGenerator(this.device, OVERFLOW_TIER_FORMAT);
    }
    return this.mipmapGenerator;
  }

  private premultiplyAndGenerateMips(
    targetTexture: GPUTexture,
    format: GPUTextureFormat,
    tierSize: number,
    layer: number,
    contentWidth: number,
    contentHeight: number,
    mips: number,
    premultiply: boolean,
  ): boolean {
    const isUncompressed = !isCompressedFormat(format);
    const canUniformPass =
      typeof this.device.createBuffer === 'function'
      && typeof this.device.createBindGroupLayout === 'function'
      && typeof this.device.queue?.writeBuffer === 'function';
    const needPremultiply = premultiply && isUncompressed && canUniformPass;
    const needMips = mips > 1 && isUncompressed;
    if (!needPremultiply && !needMips) return false;

    const gen = this.getMipmapGenerator();
    gen.beginBatch();
    const encoder = this.device.createCommandEncoder();
    let didPremultiply = false;

    if (needPremultiply && typeof encoder.copyTextureToTexture === 'function') {
      didPremultiply = true;
      const scratchKey = `${tierSize}:${format}`;
      let scratch = this.premultiplyScratch.get(scratchKey);
      if (!scratch) {
        scratch = this.device.createTexture({
          label: `premul-scratch-${scratchKey}`,
          size: { width: tierSize, height: tierSize, depthOrArrayLayers: 1 },
          format,
          usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
        });
        this.premultiplyScratch.set(scratchKey, scratch);
      }
      encoder.copyTextureToTexture(
        { texture: targetTexture, mipLevel: 0, origin: { x: 0, y: 0, z: layer } },
        { texture: scratch, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
        { width: contentWidth, height: contentHeight, depthOrArrayLayers: 1 },
      );
      gen.premultiplyIntoLayer(encoder, scratch, targetTexture, layer, contentWidth, contentHeight, format);
    }

    if (needMips) {
      gen.generateLayer(encoder, targetTexture, layer, mips, contentWidth, contentHeight, tierSize, tierSize, format);
    }
    this.device.queue.submit([encoder.finish()]);
    return didPremultiply;
  }

  private slotRecord(tier: number, layer: number, overflow: boolean): SlotRecord | null {
    const state = this.tiers[tier];
    if (!state || layer < 1 || layer >= MAX_LAYERS_PER_TIER) return null;
    return overflow ? state.overflowSlots[layer] : state.slots[layer];
  }

  private generationOf(tier: number, layer: number, overflow: boolean): number {
    const state = this.tiers[tier];
    if (!state || layer < 0 || layer >= MAX_LAYERS_PER_TIER) return -1;
    return overflow ? state.overflowGenerations[layer] : state.generations[layer];
  }

  private enableTierMipmaps(tierIdx: number, overflow: boolean): void {
    const state = this.tiers[tierIdx];
    const format = overflow ? OVERFLOW_TIER_FORMAT : state.format;
    if (isCompressedFormat(format)) return;
    this.upgradeTierMipCount(tierIdx, overflow);
  }

  /**
   * Expand a primary or overflow tier array from its current mipCount to the full
   * mip chain (`mipLevelCount(state.size)`). For uncompressed tiers, also generates GPU
   * mipmaps for existing layers; for compressed tiers, copies existing mips only.
   */
  private upgradeTierMipCount(tierIdx: number, overflow: boolean): void {
    const state = this.tiers[tierIdx];
    const format = overflow ? OVERFLOW_TIER_FORMAT : state.format;
    const isCompressed = isCompressedFormat(format);

    const targetMips = mipLevelCount(state.size);
    const currentMips = overflow ? state.overflowMipCount : state.mipCount;
    if (currentMips >= targetMips) return;

    if (overflow) state.overflowMipCount = targetMips;
    else state.mipCount = targetMips;

    const oldTexture = overflow ? state.overflowTexture : state.texture;
    const allocated = overflow ? state.overflowAllocatedLayers : state.allocatedLayers;
    if (allocated === 0 || oldTexture === null) return;

    const size = state.size;
    const newTexture = this.device.createTexture({
      size: { width: size, height: size, depthOrArrayLayers: allocated },
      format,
      mipLevelCount: targetMips,
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.COPY_SRC |
        (isCompressed ? 0 : GPUTextureUsage.RENDER_ATTACHMENT),
    });

    const highWater = Math.max(1, overflow ? state.overflowPhysicalNextFreeLayer : state.physicalNextFreeLayer);
    const layersToCopy = Math.min(highWater, allocated);
    const encoder = this.device.createCommandEncoder();
    for (let mip = 0; mip < currentMips; mip++) {
      const mipSize = mipCopyExtent(size, mip, isCompressed);
      encoder.copyTextureToTexture(
        { texture: oldTexture, mipLevel: mip, origin: { x: 0, y: 0, z: 0 } },
        { texture: newTexture, mipLevel: mip, origin: { x: 0, y: 0, z: 0 } },
        { width: mipSize, height: mipSize, depthOrArrayLayers: layersToCopy },
      );
    }

    if (!isCompressed) {
      const gen = this.getMipmapGenerator();
      gen.beginBatch();
      gen.generateLayer(encoder, newTexture, 0, targetMips, size, size, size, size, format);
      const slots = overflow ? state.overflowSlots : state.slots;
      const p2l = overflow ? state.overflowPhysicalToLogical : state.physicalToLogical;
      for (let physLayer = 1; physLayer < highWater; physLayer++) {
        const logical = p2l[physLayer];
        const rec = logical >= 0 ? slots[logical] : null;
        if (rec) {
          gen.generateLayer(encoder, newTexture, physLayer, targetMips, rec.width, rec.height, size, size, format);
          rec.mipCount = targetMips;
        }
      }
    }
    this.device.queue.submit([encoder.finish()]);
    oldTexture.destroy();

    const newView = newTexture.createView({ dimension: '2d-array' });
    if (overflow) {
      state.overflowTexture = newTexture;
      state.overflowView = newView;
    } else {
      state.texture = newTexture;
      state.view = newView;
    }
    this._stateSeq++;
    this.onViewsChanged?.();
  }

  /**
   * Allocate a logical slot (`layer` encoded in caller TextureHandle) and a physical
   * GPU array slice (`physLayer`, movable during defragmentation).
   */
  private allocateLayer(
    tierIdx: number,
    overflow: boolean,
  ): { layer: number; physLayer: number; reused: boolean } {
    const state = this.tiers[tierIdx];
    const freeList = overflow ? state.overflowFreeList : state.freeList;
    const physFreeList = overflow ? state.overflowPhysicalFreeList : state.physicalFreeList;
    const l2p = overflow ? state.overflowLogicalToPhysical : state.logicalToPhysical;
    const p2l = overflow ? state.overflowPhysicalToLogical : state.physicalToLogical;

    let logicalSlot: number;
    if (freeList.length > 0) {
      logicalSlot = freeList.pop()!;
    } else if (overflow) {
      this.ensureOverflowCapacity(tierIdx, state.overflowNextFreeLayer + 1);
      logicalSlot = state.overflowNextFreeLayer;
      if (logicalSlot >= MAX_LAYERS_PER_TIER) {
        throw new Error(`Overflow tier ${tierIdx} (${state.size}px) is full`);
      }
      state.overflowNextFreeLayer++;
      if (logicalSlot >= state.overflowHighWaterLayer) state.overflowHighWaterLayer = logicalSlot + 1;
    } else {
      this.ensureTierCapacity(tierIdx, state.nextFreeLayer + 1);
      logicalSlot = state.nextFreeLayer;
      if (logicalSlot >= MAX_LAYERS_PER_TIER) {
        throw new Error(
          `Tier ${tierIdx} (${state.size}px) is full — max ${MAX_LAYERS_PER_TIER} layers`,
        );
      }
      state.nextFreeLayer++;
      if (logicalSlot >= state.highWaterLayer) state.highWaterLayer = logicalSlot + 1;
    }

    let physLayer: number;
    let reused: boolean;
    if (physFreeList.length > 0) {
      physLayer = physFreeList.pop()!;
      reused = true;
    } else if (overflow) {
      this.ensureOverflowCapacity(tierIdx, state.overflowPhysicalNextFreeLayer + 1);
      physLayer = state.overflowPhysicalNextFreeLayer;
      if (physLayer >= MAX_LAYERS_PER_TIER) {
        throw new Error(`Overflow tier ${tierIdx} (${state.size}px) physical storage is full`);
      }
      state.overflowPhysicalNextFreeLayer++;
      reused = physLayer < state.overflowPhysicalHighWaterLayer;
      if (!reused) state.overflowPhysicalHighWaterLayer = physLayer + 1;
    } else {
      this.ensureTierCapacity(tierIdx, state.physicalNextFreeLayer + 1);
      physLayer = state.physicalNextFreeLayer;
      if (physLayer >= MAX_LAYERS_PER_TIER) {
        throw new Error(`Tier ${tierIdx} (${state.size}px) physical storage is full`);
      }
      state.physicalNextFreeLayer++;
      reused = physLayer < state.physicalHighWaterLayer;
      if (!reused) state.physicalHighWaterLayer = physLayer + 1;
    }

    if (overflow) {
      state.overflowActiveLayers++;
    } else {
      state.activeLayers++;
    }
    l2p[logicalSlot] = physLayer;
    p2l[physLayer] = logicalSlot;
    return { layer: logicalSlot, physLayer, reused };
  }

  /**
   * Returns the Texture2DArray view for a given tier (for bind group creation).
   * If the tier has not been allocated yet, lazily creates a minimal 1-layer
   * placeholder texture so that bind groups are always valid.
   */
  getTierView(tier: number): GPUTextureView {
    const state = this.tiers[tier];
    if (state.view === null) {
      const size = state.size;
      const isCompressed = isCompressedFormat(state.format);
      state.texture = this.device.createTexture({
        size: { width: size, height: size, depthOrArrayLayers: 1 },
        format: state.format,
        mipLevelCount: 1,
        usage:
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_DST |
          GPUTextureUsage.COPY_SRC |
          (isCompressed ? 0 : GPUTextureUsage.RENDER_ATTACHMENT),
      });
      if (!isCompressed) {
        const white = new Uint8Array(size * size * 4);
        white.fill(255);
        this.device.queue.writeTexture(
          { texture: state.texture, origin: { x: 0, y: 0, z: 0 } },
          white,
          { bytesPerRow: size * 4, rowsPerImage: size },
          { width: size, height: size, depthOrArrayLayers: 1 },
        );
      }
      state.view = state.texture.createView({ dimension: '2d-array' });
    }
    return state.view;
  }

  /** Returns the shared linear sampler. */
  getSampler(): GPUSampler {
    return this._sampler;
  }

  /** Returns the shared nearest-neighbor sampler (for pixel art). */
  getNearestSampler(): GPUSampler {
    return this._nearestSampler;
  }

  /** Returns the shared linear repeat sampler (mode 2). */
  getRepeatSampler(): GPUSampler {
    return this._repeatSampler;
  }

  /** Returns the shared linear mirror-repeat sampler (mode 3). */
  getMirrorSampler(): GPUSampler {
    return this._mirrorSampler;
  }

  /** Returns the shared clamp anisotropic (16x) sampler (mode 4). */
  getAnisoSampler(): GPUSampler {
    return this._anisoSampler;
  }

  /** Returns the shared repeat anisotropic (16x) sampler (mode 5). */
  getRepeatAnisoSampler(): GPUSampler {
    return this._repeatAnisoSampler;
  }

  /**
   * Returns the 2D view for standalone fallback bank slot `0..5` (`ext0..ext5`).
   * Creates a lazy 1x1 white placeholder texture when the slot is unbound.
   */
  getExtView(slot: number): GPUTextureView {
    if (slot < 0 || slot >= MAX_STANDALONE_SLOTS) {
      throw new Error(`Invalid standalone ext slot ${slot}, must be 0-${MAX_STANDALONE_SLOTS - 1}`);
    }
    const active = this.extBindings[slot];
    if (active) return active.view;
    let placeholder = this.extPlaceholders[slot];
    if (!placeholder) {
      const texture = this.device.createTexture({
        label: `ext-placeholder-${slot}`,
        size: { width: 1, height: 1, depthOrArrayLayers: 1 },
        format: OVERFLOW_TIER_FORMAT,
        mipLevelCount: 1,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      this.device.queue.writeTexture(
        { texture, origin: { x: 0, y: 0, z: 0 } },
        new Uint8Array([255, 255, 255, 255]),
        { bytesPerRow: 4, rowsPerImage: 1 },
        { width: 1, height: 1, depthOrArrayLayers: 1 },
      );
      placeholder = { texture, view: texture.createView({ dimension: '2d' }) };
      this.extPlaceholders[slot] = placeholder;
    }
    return placeholder.view;
  }

  private allocateStandaloneSlot(): { slot: number; extSlot: number; generation: number } {
    const extSlot = this.extBindings.findIndex((e) => e === null);
    if (extSlot === -1) {
      throw new Error(
        `Standalone texture bank full (max ${MAX_STANDALONE_SLOTS} concurrent standalone/dynamic textures)`,
      );
    }
    let slot: number;
    if (this.standaloneFreeSlots.length > 0) {
      slot = this.standaloneFreeSlots.pop()!;
    } else {
      if (this.standaloneNextSlot >= MAX_LAYERS_PER_TIER) {
        throw new Error(`Standalone logical handle table is full (max ${MAX_LAYERS_PER_TIER - 1})`);
      }
      slot = this.standaloneNextSlot++;
    }
    return { slot, extSlot, generation: this.standaloneGenerations[slot] };
  }

  private mipChainByteSize(
    width: number,
    height: number,
    layers: number,
    format: GPUTextureFormat,
    mipCount: number,
  ): number {
    if (layers <= 0) return 0;
    const isCompressed = isCompressedFormat(format);
    const bytesPerBlock = isCompressed ? 16 : 4;
    let perLayer = 0;
    for (let mip = 0; mip < mipCount; mip++) {
      const mw = Math.max(1, width >> mip);
      const mh = Math.max(1, height >> mip);
      if (isCompressed) {
        perLayer += Math.ceil(mw / 4) * Math.ceil(mh / 4) * bytesPerBlock;
      } else {
        perLayer += mw * mh * 4;
      }
    }
    return perLayer * layers;
  }

  /** Total GPU memory currently allocated across tier arrays and standalone textures (bytes). */
  getGpuTextureBytes(): number {
    let total = 0;
    for (const state of this.tiers) {
      total += this.mipChainByteSize(
        state.size,
        state.size,
        state.allocatedLayers,
        state.format,
        state.mipCount,
      );
      total += this.mipChainByteSize(
        state.size,
        state.size,
        state.overflowAllocatedLayers,
        OVERFLOW_TIER_FORMAT,
        state.overflowMipCount,
      );
    }
    const countedStandalone = new Set<GPUTexture>();
    for (const entry of this.standaloneEntries) {
      if (!entry) continue;
      countedStandalone.add(entry.texture);
      total += this.mipChainByteSize(entry.width, entry.height, 1, entry.format, entry.mipCount);
    }
    for (const tex of this.standaloneTextures) {
      if (countedStandalone.has(tex.texture)) continue;
      total += this.mipChainByteSize(tex.width, tex.height, 1, OVERFLOW_TIER_FORMAT, tex.mipCount);
    }
    return total;
  }

  /** High-water mark of physical layers in a tier (including reserved layer 0). */
  getLayerCount(tier: number): number {
    return this.tiers[tier].physicalNextFreeLayer;
  }

  /** Number of currently active (loaded, non-unloaded) layers in a tier (excluding layer 0). */
  getActiveLayerCount(tier: number): number {
    return this.tiers[tier].activeLayers;
  }

  /** Returns the current allocated layer capacity for a tier (0 if not yet allocated). */
  getAllocatedLayers(tierIdx: number): number {
    return this.tiers[tierIdx].allocatedLayers;
  }

  /** High-water mark of physical layers in a tier's overflow array (including reserved layer 0). */
  getOverflowLayerCount(tier: number): number {
    return this.tiers[tier].overflowPhysicalNextFreeLayer;
  }

  /** Number of currently active layers in a tier's overflow array (excluding layer 0). */
  getOverflowActiveLayerCount(tier: number): number {
    return this.tiers[tier].overflowActiveLayers;
  }

  /** Returns the current allocated layer capacity for a tier's overflow array (0 if not yet allocated). */
  getOverflowAllocatedLayers(tierIdx: number): number {
    return this.tiers[tierIdx].overflowAllocatedLayers;
  }

  /** Per-tier active utilization in `[0, 1]` across all 4 tiers (primary + overflow). */
  getTierUtilization(): number[] {
    return this.tiers.map((t) => {
      const cap = t.allocatedLayers + t.overflowAllocatedLayers;
      if (cap === 0) return 0;
      return (t.activeLayers + t.overflowActiveLayers) / cap;
    });
  }

  /** Return metadata tracked for an active {@link TextureHandle}, or `null` if stale/invalid. */
  getTextureInfo(handle: TextureHandle): TextureInfo | null {
    const { tier, layer, overflow, nearest, generation } = unpackTextureIndex(handle);
    if (tier === TEX_HANDLE_STANDALONE_TIER) {
      if (overflow || layer < 1 || layer >= MAX_LAYERS_PER_TIER) return null;
      if (this.standaloneGenerations[layer] !== generation) return null;
      const entry = this.standaloneEntries[layer];
      if (!entry) return null;
      return {
        width: entry.width,
        height: entry.height,
        tier: TEX_HANDLE_STANDALONE_TIER,
        layer,
        overflow: false,
        nearest,
        generation,
        uvRect: [0, 0, 1, 1],
        mipCount: entry.mipCount,
      };
    }
    if (tier < 0 || tier >= NUM_TIERS) return null;
    if (this.generationOf(tier, layer, overflow) !== generation) return null;
    const rec = this.slotRecord(tier, layer, overflow);
    if (!rec) return null;
    return {
      width: rec.width,
      height: rec.height,
      tier,
      layer,
      overflow,
      nearest,
      generation,
      uvRect: rec.uvRect,
      mipCount: rec.mipCount,
    };
  }

  /**
   * Returns the overflow Texture2DArray view for a given tier (for bind group creation).
   * Overflow tiers are always rgba8unorm, used for PNG/JPEG on compressed-primary devices.
   */
  getOverflowTierView(tier: number): GPUTextureView {
    const state = this.tiers[tier];
    if (state.overflowView === null) {
      const size = state.size;
      state.overflowTexture = this.device.createTexture({
        size: { width: size, height: size, depthOrArrayLayers: 1 },
        format: OVERFLOW_TIER_FORMAT,
        mipLevelCount: 1,
        usage:
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_DST |
          GPUTextureUsage.COPY_SRC |
          GPUTextureUsage.RENDER_ATTACHMENT,
      });
      const white = new Uint8Array(size * size * 4);
      white.fill(255);
      this.device.queue.writeTexture(
        { texture: state.overflowTexture, origin: { x: 0, y: 0, z: 0 } },
        white,
        { bytesPerRow: size * 4, rowsPerImage: size },
        { width: size, height: size, depthOrArrayLayers: 1 },
      );
      state.overflowView = state.overflowTexture.createView({ dimension: '2d-array' });
    }
    return state.overflowView;
  }

  /**
   * Ensures the overflow tier has at least `neededLayers` allocated.
   * Growth follows exponential steps: 16 -> 32 -> 64 -> 128 -> 256.
   */
  ensureOverflowCapacity(tierIdx: number, neededLayers: number): void {
    const state = this.tiers[tierIdx];
    if (neededLayers <= state.overflowAllocatedLayers) return;

    const newAllocation = smallestGrowthStep(neededLayers);
    const size = state.size;
    const isFirstAllocation = state.overflowAllocatedLayers === 0;
    const oldTexture = state.overflowTexture;
    const oldAllocatedLayers = state.overflowAllocatedLayers;
    const mips = state.overflowMipCount;

    const newTexture = this.device.createTexture({
      size: { width: size, height: size, depthOrArrayLayers: newAllocation },
      format: OVERFLOW_TIER_FORMAT,
      mipLevelCount: mips,
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.RENDER_ATTACHMENT,
    });

    if (isFirstAllocation) {
      const white = new Uint8Array(size * size * 4);
      white.fill(255);
      this.device.queue.writeTexture(
        { texture: newTexture, origin: { x: 0, y: 0, z: 0 } },
        white,
        { bytesPerRow: size * 4, rowsPerImage: size },
        { width: size, height: size, depthOrArrayLayers: 1 },
      );
      if (mips > 1) {
        const enc = this.device.createCommandEncoder();
        const gen = this.getMipmapGenerator();
        gen.beginBatch();
        gen.generateLayer(enc, newTexture, 0, mips, size, size, size, size, OVERFLOW_TIER_FORMAT);
        this.device.queue.submit([enc.finish()]);
      }
      if (state.overflowNextFreeLayer === 0) {
        state.overflowNextFreeLayer = 1;
        state.overflowHighWaterLayer = 1;
      }
      if (state.overflowPhysicalNextFreeLayer === 0) {
        state.overflowPhysicalNextFreeLayer = 1;
        state.overflowPhysicalHighWaterLayer = 1;
      }
    } else if (oldTexture !== null && oldAllocatedLayers > 0) {
      const encoder = this.device.createCommandEncoder();
      for (let mip = 0; mip < mips; mip++) {
        const mipSize = Math.max(1, size >> mip);
        encoder.copyTextureToTexture(
          { texture: oldTexture, mipLevel: mip, origin: { x: 0, y: 0, z: 0 } },
          { texture: newTexture, mipLevel: mip, origin: { x: 0, y: 0, z: 0 } },
          { width: mipSize, height: mipSize, depthOrArrayLayers: oldAllocatedLayers },
        );
      }
      this.device.queue.submit([encoder.finish()]);
    }

    if (oldTexture !== null) oldTexture.destroy();
    state.overflowTexture = newTexture;
    state.overflowView = newTexture.createView({ dimension: '2d-array' });
    state.overflowAllocatedLayers = newAllocation;
    this.onViewsChanged?.();
  }

  /**
   * Ensures a tier has at least `neededLayers` allocated.
   * Growth follows exponential steps: 0 -> 16 -> 32 -> 64 -> 128 -> 256.
   */
  ensureTierCapacity(tierIdx: number, neededLayers: number): void {
    const state = this.tiers[tierIdx];
    if (neededLayers <= state.allocatedLayers) return;

    const newAllocation = smallestGrowthStep(neededLayers);
    const size = state.size;
    const isFirstAllocation = state.allocatedLayers === 0;
    const oldTexture = state.texture;
    const oldAllocatedLayers = state.allocatedLayers;
    const isCompressed = isCompressedFormat(state.format);
    const mips = state.mipCount;

    const newTexture = this.device.createTexture({
      size: { width: size, height: size, depthOrArrayLayers: newAllocation },
      format: state.format,
      mipLevelCount: mips,
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.COPY_SRC |
        (isCompressed ? 0 : GPUTextureUsage.RENDER_ATTACHMENT),
    });

    if (isFirstAllocation) {
      if (!isCompressed) {
        const white = new Uint8Array(size * size * 4);
        white.fill(255);
        this.device.queue.writeTexture(
          { texture: newTexture, origin: { x: 0, y: 0, z: 0 } },
          white,
          { bytesPerRow: size * 4, rowsPerImage: size },
          { width: size, height: size, depthOrArrayLayers: 1 },
        );
        if (mips > 1) {
          const enc = this.device.createCommandEncoder();
          const gen = this.getMipmapGenerator();
          gen.beginBatch();
          gen.generateLayer(enc, newTexture, 0, mips, size, size, size, size, state.format);
          this.device.queue.submit([enc.finish()]);
        }
      }
      if (state.nextFreeLayer === 0) {
        state.nextFreeLayer = 1;
        state.highWaterLayer = 1;
      }
      if (state.physicalNextFreeLayer === 0) {
        state.physicalNextFreeLayer = 1;
        state.physicalHighWaterLayer = 1;
      }
    } else if (oldTexture !== null && oldAllocatedLayers > 0) {
      const encoder = this.device.createCommandEncoder();
      for (let mip = 0; mip < mips; mip++) {
        const mipSize = mipCopyExtent(size, mip, isCompressed);
        encoder.copyTextureToTexture(
          { texture: oldTexture, mipLevel: mip, origin: { x: 0, y: 0, z: 0 } },
          { texture: newTexture, mipLevel: mip, origin: { x: 0, y: 0, z: 0 } },
          { width: mipSize, height: mipSize, depthOrArrayLayers: oldAllocatedLayers },
        );
      }
      this.device.queue.submit([encoder.finish()]);
    }

    if (oldTexture !== null) oldTexture.destroy();
    state.texture = newTexture;
    state.view = newTexture.createView({ dimension: '2d-array' });
    state.allocatedLayers = newAllocation;
    this.onViewsChanged?.();
  }

  /**
   * Release one reference to a loaded texture handle. When refCount reaches 0,
   * returns its layer to the tier's `freeList`, increments the slot's 11-bit
   * generation counter (preventing ABA reuse bugs), trims trailing unused
   * `nextFreeLayer`, and clears caches. Returns `false` for stale/invalid handles.
   */
  unloadTexture(handle: TextureHandle): boolean {
    const { tier, layer, overflow, generation } = unpackTextureIndex(handle);
    if (tier === TEX_HANDLE_STANDALONE_TIER) {
      if (overflow || layer < 1 || layer >= MAX_LAYERS_PER_TIER) return false;
      if (this.standaloneGenerations[layer] !== generation) return false;
      const entry = this.standaloneEntries[layer];
      if (!entry) return false;

      entry.refCount--;
      if (entry.refCount > 0) {
        this._stateSeq++;
        return true;
      }

      if (entry.cacheKey !== null) {
        this.cache.delete(entry.cacheKey);
      }
      this.standaloneEntries[layer] = null;
      if (this.extBindings[entry.extSlot] === entry) {
        this.extBindings[entry.extSlot] = null;
      }
      const nextGen = (generation + 1) & GENERATION_MASK;
      this.standaloneGenerations[layer] = nextGen;
      this.standaloneFreeSlots.push(layer);
      entry.texture.destroy();

      this.writeTexTableEntry(this.texTableBucket(TEX_HANDLE_STANDALONE_TIER, false), layer, {
        physLayer: 0,
        physTier: TEX_HANDLE_STANDALONE_TIER,
        overflow: false,
        samplerMode: 0,
        linear: false,
        generation: nextGen,
        standaloneSlot: 0,
        width: 0,
        height: 0,
        tracked: true,
      });

      this._stateSeq++;
      this.onViewsChanged?.();
      return true;
    }
    if (tier < 0 || tier >= NUM_TIERS || layer < 1 || layer >= MAX_LAYERS_PER_TIER) {
      return false;
    }
    const state = this.tiers[tier];
    const gens = overflow ? state.overflowGenerations : state.generations;
    const slots = overflow ? state.overflowSlots : state.slots;
    if (gens[layer] !== generation) return false;
    const rec = slots[layer];
    if (!rec) return false;

    rec.refCount--;
    if (rec.refCount > 0) {
      this._stateSeq++;
      return true;
    }

    this.cache.delete(rec.cacheKey);
    const bm = this.bitmapCache.get(rec.bitmapKey);
    if (bm) {
      bm.close();
      this.bitmapCache.delete(rec.bitmapKey);
    }

    slots[layer] = null;
    const nextGen = (gens[layer] + 1) & GENERATION_MASK;
    gens[layer] = nextGen;

    const l2p = overflow ? state.overflowLogicalToPhysical : state.logicalToPhysical;
    const p2l = overflow ? state.overflowPhysicalToLogical : state.physicalToLogical;
    const physLayer = l2p[layer];
    l2p[layer] = -1;
    if (physLayer >= 1) {
      p2l[physLayer] = -1;
    }

    this.writeTexTableEntry(this.texTableBucket(tier, overflow), layer, {
      physLayer: 0,
      physTier: tier,
      overflow,
      samplerMode: 0,
      linear: false,
      generation: nextGen,
      standaloneSlot: 0,
      width: 0,
      height: 0,
      tracked: true,
    });

    if (overflow) {
      state.overflowActiveLayers = Math.max(0, state.overflowActiveLayers - 1);
      state.overflowFreeList.push(layer);
      while (state.overflowNextFreeLayer > 1 && state.overflowSlots[state.overflowNextFreeLayer - 1] === null) {
        state.overflowNextFreeLayer--;
      }
      if (state.overflowFreeList.length > 0) {
        state.overflowFreeList = state.overflowFreeList.filter((l) => l < state.overflowNextFreeLayer);
      }
      if (physLayer >= 1) {
        state.overflowPhysicalFreeList.push(physLayer);
        while (state.overflowPhysicalNextFreeLayer > 1 && state.overflowPhysicalToLogical[state.overflowPhysicalNextFreeLayer - 1] === -1) {
          state.overflowPhysicalNextFreeLayer--;
        }
        if (state.overflowPhysicalFreeList.length > 0) {
          state.overflowPhysicalFreeList = state.overflowPhysicalFreeList.filter(
            (p) => p < state.overflowPhysicalNextFreeLayer,
          );
        }
      }
    } else {
      state.activeLayers = Math.max(0, state.activeLayers - 1);
      state.freeList.push(layer);
      while (state.nextFreeLayer > 1 && state.slots[state.nextFreeLayer - 1] === null) {
        state.nextFreeLayer--;
      }
      if (state.freeList.length > 0) {
        state.freeList = state.freeList.filter((l) => l < state.nextFreeLayer);
      }
      if (physLayer >= 1) {
        state.physicalFreeList.push(physLayer);
        while (state.physicalNextFreeLayer > 1 && state.physicalToLogical[state.physicalNextFreeLayer - 1] === -1) {
          state.physicalNextFreeLayer--;
        }
        if (state.physicalFreeList.length > 0) {
          state.physicalFreeList = state.physicalFreeList.filter((p) => p < state.physicalNextFreeLayer);
        }
      }
    }
    this._stateSeq++;
    return true;
  }

  /**
   * Compact sparse physical layers `[1 .. physicalNextFreeLayer - 1]` down into
   * dense `[1 .. activeLayers]` inside the current array texture and update
   * `texTable[logicalSlot].physLayer` so caller handles stay immutable.
   */
  private compactPhysicalLayers(tierIdx: number, overflow: boolean): boolean {
    const state = this.tiers[tierIdx];
    const active = overflow ? state.overflowActiveLayers : state.activeLayers;
    const texture = overflow ? state.overflowTexture : state.texture;
    const highWater = overflow ? state.overflowPhysicalNextFreeLayer : state.physicalNextFreeLayer;
    if (active <= 0 || texture === null || highWater <= active + 1) return false;

    const l2p = overflow ? state.overflowLogicalToPhysical : state.logicalToPhysical;
    const p2l = overflow ? state.overflowPhysicalToLogical : state.physicalToLogical;
    const slots = overflow ? state.overflowSlots : state.slots;
    const gens = overflow ? state.overflowGenerations : state.generations;
    const format = overflow ? OVERFLOW_TIER_FORMAT : state.format;
    const isCompressed = isCompressedFormat(format);
    const mips = overflow ? state.overflowMipCount : state.mipCount;
    const size = state.size;
    const bucket = this.texTableBucket(tierIdx, overflow);

    const moves: Array<{ dst: number; src: number; logical: number }> = [];
    let dst = 1;
    let src = highWater - 1;
    while (dst < src) {
      while (dst < src && p2l[dst] !== -1) dst++;
      while (dst < src && p2l[src] === -1) src--;
      if (dst >= src) break;
      const logical = p2l[src];
      l2p[logical] = dst;
      p2l[dst] = logical;
      p2l[src] = -1;
      moves.push({ dst, src, logical });
      dst++;
      src--;
    }

    if (moves.length > 0) {
      const encoder = this.device.createCommandEncoder();
      for (const m of moves) {
        for (let mip = 0; mip < mips; mip++) {
          const mipSize = mipCopyExtent(size, mip, isCompressed);
          encoder.copyTextureToTexture(
            { texture, mipLevel: mip, origin: { x: 0, y: 0, z: m.src } },
            { texture, mipLevel: mip, origin: { x: 0, y: 0, z: m.dst } },
            { width: mipSize, height: mipSize, depthOrArrayLayers: 1 },
          );
        }
        const rec = slots[m.logical];
        if (rec) {
        this.writeTexTableEntry(bucket, m.logical, {
            physLayer: m.dst,
            physTier: tierIdx,
            overflow,
            samplerMode: rec.samplerMode ?? 0,
            linear: false,
            premultiplied: rec.premultiplied ?? false,
            generation: gens[m.logical],
            standaloneSlot: 0,
            width: rec.width,
            height: rec.height,
            tracked: true,
          });
        }
      }
      this.device.queue.submit([encoder.finish()]);
    }

    if (overflow) {
      state.overflowPhysicalNextFreeLayer = active + 1;
      state.overflowPhysicalHighWaterLayer = active + 1;
      state.overflowPhysicalFreeList.length = 0;
    } else {
      state.physicalNextFreeLayer = active + 1;
      state.physicalHighWaterLayer = active + 1;
      state.physicalFreeList.length = 0;
    }
    return moves.length > 0;
  }

  /**
   * Reclaim GPU VRAM from empty or over-allocated tiers:
   * - Empty tiers (`activeLayers === 0`) destroy their texture and reset `allocatedLayers` to 0
   *   (next `onViewsChanged()` call recreates a minimal 1-layer placeholder if bound).
   * - Partially used tiers whose `nextFreeLayer` fits into a smaller `GROWTH_STEPS` bucket shrink
   *   via GPU copy-on-shrink.
   * Returns the number of arrays shrunk or freed.
   */
  shrinkUnusedTiers(): number {
    let changed = 0;

    for (let tierIdx = 0; tierIdx < NUM_TIERS; tierIdx++) {
      const state = this.tiers[tierIdx];
      const size = state.size;
      const isCompressed = isCompressedFormat(state.format);

      // Primary array
      if (state.allocatedLayers > 0) {
        if (state.activeLayers === 0) {
          state.texture?.destroy();
          state.texture = null;
          state.view = null;
          state.allocatedLayers = 0;
          state.nextFreeLayer = 0;
          state.highWaterLayer = 0;
          state.freeList.length = 0;
          state.logicalToPhysical.fill(-1);
          state.physicalToLogical.fill(-1);
          state.physicalNextFreeLayer = 0;
          state.physicalHighWaterLayer = 0;
          state.physicalFreeList.length = 0;
          changed++;
        } else {
          const defragged = this.compactPhysicalLayers(tierIdx, false);
          const targetAlloc = smallestGrowthStep(state.physicalNextFreeLayer);
          if (targetAlloc < state.allocatedLayers && state.texture !== null) {
            const oldTexture = state.texture;
            const mips = state.mipCount;
            const newTexture = this.device.createTexture({
              size: { width: size, height: size, depthOrArrayLayers: targetAlloc },
              format: state.format,
              mipLevelCount: mips,
              usage:
                GPUTextureUsage.TEXTURE_BINDING |
                GPUTextureUsage.COPY_DST |
                GPUTextureUsage.COPY_SRC |
                (isCompressed ? 0 : GPUTextureUsage.RENDER_ATTACHMENT),
            });
            const encoder = this.device.createCommandEncoder();
            for (let mip = 0; mip < mips; mip++) {
              const mipSize = mipCopyExtent(size, mip, isCompressed);
              encoder.copyTextureToTexture(
                { texture: oldTexture, mipLevel: mip, origin: { x: 0, y: 0, z: 0 } },
                { texture: newTexture, mipLevel: mip, origin: { x: 0, y: 0, z: 0 } },
                { width: mipSize, height: mipSize, depthOrArrayLayers: state.physicalNextFreeLayer },
              );
            }
            this.device.queue.submit([encoder.finish()]);
            oldTexture.destroy();
            state.texture = newTexture;
            state.view = newTexture.createView({ dimension: '2d-array' });
            state.allocatedLayers = targetAlloc;
            changed++;
          } else if (defragged) {
            changed++;
          }
        }
      }

      // Overflow array
      if (state.overflowAllocatedLayers > 0) {
        if (state.overflowActiveLayers === 0) {
          state.overflowTexture?.destroy();
          state.overflowTexture = null;
          state.overflowView = null;
          state.overflowAllocatedLayers = 0;
          state.overflowNextFreeLayer = 0;
          state.overflowHighWaterLayer = 0;
          state.overflowFreeList.length = 0;
          state.overflowLogicalToPhysical.fill(-1);
          state.overflowPhysicalToLogical.fill(-1);
          state.overflowPhysicalNextFreeLayer = 0;
          state.overflowPhysicalHighWaterLayer = 0;
          state.overflowPhysicalFreeList.length = 0;
          changed++;
        } else {
          const defragged = this.compactPhysicalLayers(tierIdx, true);
          const targetAlloc = smallestGrowthStep(state.overflowPhysicalNextFreeLayer);
          if (targetAlloc < state.overflowAllocatedLayers && state.overflowTexture !== null) {
            const oldTexture = state.overflowTexture;
            const mips = state.overflowMipCount;
            const newTexture = this.device.createTexture({
              size: { width: size, height: size, depthOrArrayLayers: targetAlloc },
              format: OVERFLOW_TIER_FORMAT,
              mipLevelCount: mips,
              usage:
                GPUTextureUsage.TEXTURE_BINDING |
                GPUTextureUsage.COPY_DST |
                GPUTextureUsage.COPY_SRC |
                GPUTextureUsage.RENDER_ATTACHMENT,
            });
            const encoder = this.device.createCommandEncoder();
            for (let mip = 0; mip < mips; mip++) {
              const mipSize = Math.max(1, size >> mip);
              encoder.copyTextureToTexture(
                { texture: oldTexture, mipLevel: mip, origin: { x: 0, y: 0, z: 0 } },
                { texture: newTexture, mipLevel: mip, origin: { x: 0, y: 0, z: 0 } },
                { width: mipSize, height: mipSize, depthOrArrayLayers: state.overflowPhysicalNextFreeLayer },
              );
            }
            this.device.queue.submit([encoder.finish()]);
            oldTexture.destroy();
            state.overflowTexture = newTexture;
            state.overflowView = newTexture.createView({ dimension: '2d-array' });
            state.overflowAllocatedLayers = targetAlloc;
            changed++;
          } else if (defragged) {
            changed++;
          }
        }
      }
    }

    if (changed > 0) {
      this._stateSeq++;
      this.onViewsChanged?.();
    }
    return changed;
  }

  /** Select the best URL from pre-compressed KTX2 variants based on device capabilities. */
  selectKTX2Variant(variants: KTX2Variants): string | null {
    if (this.compressedFormat === 'bc7-rgba-unorm' && variants.bc7) return variants.bc7;
    if (this.compressedFormat === 'astc-4x4-unorm' && variants.astc) return variants.astc;
    if (this.compressedFormat === 'etc2-rgba8unorm' && variants.etc2) return variants.etc2;
    if (variants.rgba8) return variants.rgba8;
    return variants.fallback ?? null;
  }

  private getBasisPool(): BasisWorkerPool {
    if (!this.basisPool) {
      this.basisPool = new BasisWorkerPool();
    }
    return this.basisPool;
  }

  /** Whether any progressive KTX2 streams are waiting for ticks. */
  hasPendingStreams(): boolean {
    return this.activeStreams.size > 0 || (this.streamingScheduler?.pendingCount ?? 0) > 0;
  }

  private getStreamingScheduler(loader?: KTX2StreamLoader): StreamingScheduler {
    if (!this.streamingScheduler || loader) {
      this.streamingScheduler = new StreamingScheduler(undefined, loader ?? new KTX2StreamLoader());
    }
    return this.streamingScheduler;
  }

  /** Advance active progressive KTX2 streams by one frame budget tick. */
  async tickStreaming(): Promise<void> {
    if (!this.streamingScheduler || this.activeStreams.size === 0) return;
    await this.streamingScheduler.tick();
    for (const [url, stream] of Array.from(this.activeStreams.entries())) {
      const state = this.streamingScheduler.getState(url);
      if (!state) continue;
      if (state === 'error') {
        this.activeStreams.delete(url);
        this.streamingScheduler.remove(url);
        this.loadTextureWithPriority(stream.url, stream.priority, {
          ...(stream.options.tierOverride !== -1 ? { tier: stream.options.tierOverride } : {}),
          filter: stream.options.filter,
          preserveAspect: stream.options.preserveAspect,
          mipmaps: stream.options.mipmaps,
          addressModeU: stream.options.addressModeU,
          addressModeV: stream.options.addressModeV,
          anisotropy: stream.options.anisotropy,
          colorSpace: stream.options.colorSpace,
        }).then(stream.resolve, stream.reject);
        continue;
      }
      if (state === 'complete') {
        if (!stream.allocated) {
          this.activeStreams.delete(url);
          this.streamingScheduler.remove(url);
          this.loadTextureWithPriority(stream.url, stream.priority, {
            ...(stream.options.tierOverride !== -1 ? { tier: stream.options.tierOverride } : {}),
            filter: stream.options.filter,
            preserveAspect: stream.options.preserveAspect,
            mipmaps: stream.options.mipmaps,
            addressModeU: stream.options.addressModeU,
            addressModeV: stream.options.addressModeV,
            anisotropy: stream.options.anisotropy,
            colorSpace: stream.options.colorSpace,
          }).then(stream.resolve, stream.reject);
          continue;
        }
        const tierState = this.tiers[stream.actualTier];
        const gens = stream.isOverflow ? tierState.overflowGenerations : tierState.generations;
        const slots = stream.isOverflow ? tierState.overflowSlots : tierState.slots;
        const hdr = this.streamingScheduler.getHeader(url)!;
        const generation = gens[stream.layer];
        const uvRect: UvRect = stream.options.preserveAspect
          ? [0, 0, hdr.pixelWidth / tierState.size, hdr.pixelHeight / tierState.size]
          : [0, 0, 1, 1];
        const baseHandle = packTextureIndex(stream.actualTier, stream.layer, stream.isOverflow, false, generation);
        slots[stream.layer] = {
          cacheKey: stream.options.cacheKey,
          bitmapKey: stream.options.cacheKey,
          refCount: 1,
          width: hdr.pixelWidth,
          height: hdr.pixelHeight,
          uvRect,
          mipCount: stream.uploadedMips,
          baseHandle,
          samplerMode: stream.options.samplerMode,
        };
        this.writeTexTableEntry(this.texTableBucket(stream.actualTier, stream.isOverflow), stream.layer, {
          physLayer: stream.physLayer,
          physTier: stream.actualTier,
          overflow: stream.isOverflow,
          samplerMode: stream.options.samplerMode,
          linear: false,
          generation,
          standaloneSlot: 0,
          width: hdr.pixelWidth,
          height: hdr.pixelHeight,
          tracked: true,
        });
        this.cache.set(stream.options.cacheKey, baseHandle);
        this._stateSeq++;
        this.activeStreams.delete(url);
        this.streamingScheduler.remove(url);
        stream.resolve(
          packTextureIndex(
            stream.actualTier,
            stream.layer,
            stream.isOverflow,
            stream.options.filter === 'nearest',
            generation,
          ),
        );
      }
    }
  }

  /**
   * Progressively stream a KTX2 texture via HTTP Range (coarsest mip first),
   * falling back cleanly to {@link loadTextureWithPriority} for non-Range servers
   * or supercompressed Basis files.
   */
  streamTexture(
    url: string,
    priority = 0,
    tierOrOpts?: number | LoadTextureOptions,
    loaderOverride?: KTX2StreamLoader,
  ): Promise<TextureHandle> {
    const opts = normalizeOptions(url, tierOrOpts);
    const cached = this.cache.get(opts.cacheKey);
    if (cached !== undefined) {
      const u = unpackTextureIndex(cached);
      const rec = this.slotRecord(u.tier, u.layer, u.overflow);
      if (rec) {
        rec.refCount++;
        this._stateSeq++;
        return Promise.resolve(withNearestFilter(cached, opts.filter === 'nearest'));
      }
      this.cache.delete(opts.cacheKey);
    }

    const scheduler = this.getStreamingScheduler(loaderOverride);
    return new Promise<TextureHandle>((resolve, reject) => {
      const streamEntry = {
        url,
        options: opts,
        priority,
        layer: 0,
        physLayer: 0,
        isOverflow: false,
        actualTier: 0,
        target: 'rgba8' as TranscodeTarget,
        targetFormat: OVERFLOW_TIER_FORMAT as GPUTextureFormat,
        allocated: false,
        uploadedMips: 0,
        resolve,
        reject,
      };
      this.activeStreams.set(url, streamEntry);
      scheduler.enqueue(url, priority, (level: number, data: ArrayBuffer, header: KTX2StreamHeader) => {
        if (header.supercompressionScheme !== 0 || header.vkFormat === VK_FORMAT.UNDEFINED) {
          // Cannot progressively upload single BasisLZ/UASTC mips without full container; abort stream -> fallback.
          scheduler.remove(url);
          this.activeStreams.delete(url);
          this.loadTextureWithPriority(url, priority, tierOrOpts).then(resolve, reject);
          return;
        }
        if (!streamEntry.allocated) {
          const isBC7 = header.vkFormat === VK_FORMAT.BC7_UNORM_BLOCK || header.vkFormat === VK_FORMAT.BC7_SRGB_BLOCK;
          const isASTC = header.vkFormat === VK_FORMAT.ASTC_4x4_UNORM_BLOCK || header.vkFormat === VK_FORMAT.ASTC_4x4_SRGB_BLOCK;
          const isETC2 = header.vkFormat === VK_FORMAT.ETC2_R8G8B8A8_UNORM_BLOCK || header.vkFormat === VK_FORMAT.ETC2_R8G8B8A8_SRGB_BLOCK;
          const isRGBA8 = header.vkFormat === VK_FORMAT.R8G8B8A8_UNORM || header.vkFormat === VK_FORMAT.R8G8B8A8_SRGB;
          streamEntry.actualTier = opts.tierOverride === -1
            ? selectTier(header.pixelWidth, header.pixelHeight)
            : opts.tierOverride;
          const tierState = this.tiers[streamEntry.actualTier];
          streamEntry.isOverflow = isRGBA8 && this.compressedFormat !== null;
          streamEntry.targetFormat = streamEntry.isOverflow ? OVERFLOW_TIER_FORMAT : tierState.format;
          const baseFormat = toUnormFormat(streamEntry.targetFormat);
          const formatMatches =
            (baseFormat === 'bc7-rgba-unorm' && isBC7)
            || (baseFormat === 'astc-4x4-unorm' && isASTC)
            || (baseFormat === 'etc2-rgba8unorm' && isETC2)
            || (baseFormat === 'rgba8unorm' && isRGBA8);
          if (!formatMatches || header.pixelWidth > tierState.size || header.pixelHeight > tierState.size) {
            scheduler.remove(url);
            this.activeStreams.delete(url);
            reject(new Error(`Stream KTX2 format/size mismatch for ${url}`));
            return;
          }
          streamEntry.target =
            baseFormat === 'bc7-rgba-unorm' ? 'bc7'
              : baseFormat === 'astc-4x4-unorm' ? 'astc'
                : baseFormat === 'etc2-rgba8unorm' ? 'etc2'
                  : 'rgba8';
          if (header.levelCount > 1) {
            this.upgradeTierMipCount(streamEntry.actualTier, streamEntry.isOverflow);
          }
          const alloc = this.allocateLayer(streamEntry.actualTier, streamEntry.isOverflow);
          streamEntry.layer = alloc.layer;
          streamEntry.physLayer = alloc.physLayer;
          streamEntry.allocated = true;
        }
        const tierState = this.tiers[streamEntry.actualTier];
        const tex = streamEntry.isOverflow ? tierState.overflowTexture! : tierState.texture!;
        const tierMips = streamEntry.isOverflow ? tierState.overflowMipCount : tierState.mipCount;
        if (level < tierMips) {
          this.writeKtx2Level(
            tex,
            streamEntry.physLayer,
            level,
            header.pixelWidth,
            header.pixelHeight,
            streamEntry.target,
            new Uint8Array(data),
          );
          streamEntry.uploadedMips++;
        }
      });
    });
  }

  /** Alias for {@link streamTexture}. */
  streamKTX2Texture = this.streamTexture.bind(this);

  /**
   * Load a texture from an already-decoded and pre-sized `ImageBitmap` produced
   * on the Main Thread (Mode A fallback), using `origWidth`/`origHeight` for
   * tier selection so `createImageBitmap` is never invoked inside a Worker.
   */
  async loadTextureFromPreSizedBitmap(
    url: string,
    bitmap: ImageBitmap,
    tierOrOpts?: number | LoadTextureOptions,
    origWidth?: number,
    origHeight?: number,
  ): Promise<TextureHandle> {
    return this.loadBitmapInternal(url, bitmap, tierOrOpts, true, origWidth, origHeight);
  }

  /**
   * Load a texture from an already-decoded `ImageBitmap` (used by Mode A
   * main-thread fallback when Worker `createImageBitmap` is unavailable).
   */
  async loadTextureFromBitmap(
    url: string,
    orig: ImageBitmap,
    tierOrOpts?: number | LoadTextureOptions,
  ): Promise<TextureHandle> {
    return this.loadBitmapInternal(url, orig, tierOrOpts, false);
  }

  private async loadBitmapInternal(
    url: string,
    orig: ImageBitmap,
    tierOrOpts: number | LoadTextureOptions | undefined,
    preSized: boolean,
    origWidth?: number,
    origHeight?: number,
  ): Promise<TextureHandle> {
    const opts = normalizeOptions(url, tierOrOpts);
    if (opts.tierOverride !== -1 && (opts.tierOverride < 0 || opts.tierOverride >= NUM_TIERS)) {
      orig.close();
      throw new Error(`Invalid tier override: ${opts.tierOverride}, must be 0-${NUM_TIERS - 1}`);
    }

    const cached = this.cache.get(opts.cacheKey);
    if (cached !== undefined) {
      const u = unpackTextureIndex(cached);
      if (u.tier === TEX_HANDLE_STANDALONE_TIER) {
        const entry = this.standaloneEntries[u.layer];
        if (entry && this.standaloneGenerations[u.layer] === u.generation) {
          entry.refCount++;
          this._stateSeq++;
          orig.close();
          return withNearestFilter(cached, opts.filter === 'nearest');
        }
      } else {
        const rec = this.slotRecord(u.tier, u.layer, u.overflow);
        if (rec) {
          rec.refCount++;
          if (opts.mipmaps && rec.mipCount === 1) {
            this.enableTierMipmaps(u.tier, u.overflow);
          }
          this._stateSeq++;
          orig.close();
          return withNearestFilter(cached, opts.filter === 'nearest');
        }
      }
      this.cache.delete(opts.cacheKey);
    }

    let bitmap: ImageBitmap = orig;
    try {
      const refW = origWidth !== undefined && origWidth > 0 ? origWidth : orig.width;
      const refH = origHeight !== undefined && origHeight > 0 ? origHeight : orig.height;
      const spec = computeBitmapTargetSpec(refW, refH, tierOrOpts);
      const actualTier = spec.tier;
      const tierSize = spec.tierSize;
      let uploadedWidth: number;
      let uploadedHeight: number;
      let uvRect: UvRect;

      const fitsTier = orig.width <= tierSize && orig.height <= tierSize;
      const exactSquare = orig.width === tierSize && orig.height === tierSize;

      if (opts.preserveAspect) {
        if (fitsTier) {
          uploadedWidth = orig.width;
          uploadedHeight = orig.height;
          uvRect = [0, 0, uploadedWidth / tierSize, uploadedHeight / tierSize];
        } else if (preSized || typeof createImageBitmap !== 'function') {
          throw new Error(
            `ImageBitmap (${orig.width}x${orig.height}) exceeds tier ${actualTier} (${tierSize}px) and cannot be resized without createImageBitmap`,
          );
        } else {
          uploadedWidth = spec.width;
          uploadedHeight = spec.height;
          bitmap = await createImageBitmap(orig, {
            resizeWidth: uploadedWidth,
            resizeHeight: uploadedHeight,
            resizeQuality: 'high',
            premultiplyAlpha: 'none',
          });
          orig.close();
          uvRect = [0, 0, uploadedWidth / tierSize, uploadedHeight / tierSize];
        }
      } else if (exactSquare) {
        uploadedWidth = tierSize;
        uploadedHeight = tierSize;
        uvRect = [0, 0, 1, 1];
      } else if (preSized || typeof createImageBitmap !== 'function') {
        if (!fitsTier) {
          throw new Error(
            `ImageBitmap (${orig.width}x${orig.height}) exceeds tier ${actualTier} (${tierSize}px) and cannot be resized without createImageBitmap`,
          );
        }
        uploadedWidth = orig.width;
        uploadedHeight = orig.height;
        uvRect = [0, 0, uploadedWidth / tierSize, uploadedHeight / tierSize];
      } else {
        bitmap = await createImageBitmap(orig, {
          resizeWidth: tierSize,
          resizeHeight: tierSize,
          resizeQuality: 'high',
          premultiplyAlpha: 'none',
        });
        orig.close();
        uploadedWidth = tierSize;
        uploadedHeight = tierSize;
        uvRect = [0, 0, 1, 1];
      }

      this.total++;
      return this.commitBitmapUpload(bitmap, actualTier, uploadedWidth, uploadedHeight, uvRect, opts, 1);
    } catch (err) {
      try { bitmap.close(); } catch {}
      if (bitmap !== orig) {
        try { orig.close(); } catch {}
      }
      throw err;
    }
  }

  /**
   * Load a texture from a URL into the appropriate tier.
   * Returns a branded `TextureHandle` encoding overflow, nearest, generation, tier, and layer.
   */
  loadTexture(url: string, tierOrOpts?: number | LoadTextureOptions): Promise<TextureHandle> {
    const opts = normalizeOptions(url, tierOrOpts);
    return this.enqueueLoad(url, opts);
  }

  /**
   * Load a texture with an explicit priority (lower value = loaded first).
   */
  loadTextureWithPriority(
    url: string,
    priority: number,
    tierOrOpts?: number | LoadTextureOptions,
  ): Promise<TextureHandle> {
    const opts = normalizeOptions(url, tierOrOpts);
    return this.enqueueLoad(url, opts, priority);
  }

  private enqueueLoad(
    url: string,
    opts: NormalizedLoadOptions,
    priority?: number,
  ): Promise<TextureHandle> {
    if (opts.tierOverride !== -1 && (opts.tierOverride < 0 || opts.tierOverride >= NUM_TIERS)) {
      return Promise.reject(
        new Error(`Invalid tier override: ${opts.tierOverride}, must be 0-${NUM_TIERS - 1}`),
      );
    }

    const cached = this.cache.get(opts.cacheKey);
    if (cached !== undefined) {
      const u = unpackTextureIndex(cached);
      if (u.tier === TEX_HANDLE_STANDALONE_TIER) {
        const entry = this.standaloneEntries[u.layer];
        if (entry && this.standaloneGenerations[u.layer] === u.generation) {
          entry.refCount++;
          this._stateSeq++;
          return Promise.resolve(withNearestFilter(cached, opts.filter === 'nearest'));
        }
      } else {
        const rec = this.slotRecord(u.tier, u.layer, u.overflow);
        if (rec) {
          rec.refCount++;
          if (opts.mipmaps && rec.mipCount === 1) {
            this.enableTierMipmaps(u.tier, u.overflow);
          }
          this._stateSeq++;
          return Promise.resolve(withNearestFilter(cached, opts.filter === 'nearest'));
        }
      }
      this.cache.delete(opts.cacheKey);
    }

    const existing = this.inFlight.get(opts.cacheKey);
    if (existing !== undefined) {
      this.inFlightRefs.set(opts.cacheKey, (this.inFlightRefs.get(opts.cacheKey) ?? 1) + 1);
      if (priority !== undefined) {
        this.priorityQueue.updatePriority(opts.cacheKey, priority);
      }
      const needsFilterChange = opts.filter !== existing.filter;
      const needsMipUpgrade = opts.mipmaps && !existing.mipmaps;
      if (opts.mipmaps) {
        existing.job.options.mipmaps = true;
      }
      if (!needsFilterChange && !needsMipUpgrade) {
        return existing.promise;
      }
      return existing.promise.then((handle) => {
        if (opts.mipmaps) {
          const u = unpackTextureIndex(handle);
          const rec = this.slotRecord(u.tier, u.layer, u.overflow);
          if (rec && rec.mipCount === 1) {
            this.enableTierMipmaps(u.tier, u.overflow);
          }
        }
        return withNearestFilter(handle, opts.filter === 'nearest');
      });
    }

    this.total++;
    this.inFlightRefs.set(opts.cacheKey, 1);
    let job!: FetchJob;
    const promise = new Promise<TextureHandle>((resolve, reject) => {
      job = {
        url,
        queueKey: opts.cacheKey,
        options: opts,
        priority: priority ?? Infinity,
        resolve,
        reject,
      };
      if (priority !== undefined) {
        this.priorityQueue.enqueue(opts.cacheKey, priority);
        this.jobByUrl.set(opts.cacheKey, job);
      } else {
        this.fetchQueue.push(job);
      }
      this.drainFetchQueue();
    }).finally(() => {
      this.inFlight.delete(opts.cacheKey);
      this.inFlightRefs.delete(opts.cacheKey);
    });
    this.inFlight.set(opts.cacheKey, {
      promise,
      filter: opts.filter,
      mipmaps: opts.mipmaps,
      job,
    });
    return promise;
  }

  /**
   * Update load priorities based on camera position and known texture positions.
   */
  updatePriorities(
    cameraX: number,
    cameraY: number,
    texturePositions: Map<string, { x: number; y: number }>,
  ): void {
    for (const [url, pos] of texturePositions) {
      const dx = pos.x - cameraX;
      const dy = pos.y - cameraY;
      this.priorityQueue.updatePriority(url, Math.sqrt(dx * dx + dy * dy));
    }
  }

  /** Number of textures waiting in the priority queue. */
  get pendingPriorityCount(): number {
    return this.priorityQueue.size;
  }

  /** Loads currently fetching or queued. */
  get pendingLoads(): number {
    return this.activeFetches + this.fetchQueue.length + this.priorityQueue.size;
  }

  private uploadSingleTile(
    url: string,
    cell: { col: number; row: number; sw: number; sh: number; uvRect: UvRect },
    crop: ImageBitmap,
    tierIdx: number,
    useOverflow: boolean,
    opts?: { filter?: 'linear' | 'nearest'; mipmaps?: boolean },
  ): { handle: TextureHandle; tile: TiledTextureTile } {
    const tierSize = TIER_SIZES[tierIdx];
    try {
      if (cell.sw <= 0 || cell.sh <= 0 || cell.sw > tierSize || cell.sh > tierSize) {
        throw new Error(`Invalid tile dimensions (${cell.sw}x${cell.sh}) for tier ${tierIdx} (${tierSize}px)`);
      }
      const { layer, physLayer, reused } = this.allocateLayer(tierIdx, useOverflow);
      const state = this.tiers[tierIdx];
      const targetTex = useOverflow ? state.overflowTexture! : state.texture!;
      const format = useOverflow ? OVERFLOW_TIER_FORMAT : state.format;
      const gens = useOverflow ? state.overflowGenerations : state.generations;
      const slots = useOverflow ? state.overflowSlots : state.slots;
      const mips = useOverflow ? state.overflowMipCount : state.mipCount;

      this.clearLayerIfPartialReuse(targetTex, format, tierSize, physLayer, reused, cell.sw, cell.sh);

      this.device.queue.copyExternalImageToTexture(
        { source: crop },
        { texture: targetTex, origin: { x: 0, y: 0, z: physLayer } },
        { width: cell.sw, height: cell.sh },
      );

      const didPremultiply = this.premultiplyAndGenerateMips(targetTex, format, tierSize, physLayer, cell.sw, cell.sh, mips, true);

      const samplerMode = 0;
      const handle = packTextureIndex(
        tierIdx,
        layer,
        useOverflow,
        opts?.filter === 'nearest',
        gens[layer],
      );
      const tileKey = `${url}#tile=${cell.col},${cell.row}`;
      slots[layer] = {
        cacheKey: tileKey,
        bitmapKey: tileKey,
        refCount: 1,
        width: cell.sw,
        height: cell.sh,
        uvRect: cell.uvRect,
        mipCount: mips,
        baseHandle: handle,
        samplerMode,
        premultiplied: didPremultiply,
      };
      this.writeTexTableEntry(this.texTableBucket(tierIdx, useOverflow), layer, {
        physLayer,
        physTier: tierIdx,
        overflow: useOverflow,
        samplerMode,
        linear: false,
        premultiplied: didPremultiply,
        generation: gens[layer],
        standaloneSlot: 0,
        width: cell.sw,
        height: cell.sh,
        tracked: true,
      });
      this._stateSeq++;
      return {
        handle,
        tile: {
          handle,
          col: cell.col,
          row: cell.row,
          width: cell.sw,
          height: cell.sh,
          uvRect: cell.uvRect,
        },
      };
    } finally {
      try { crop.close(); } catch {}
    }
  }

  /**
   * Upload pre-cropped tile `ImageBitmap`s (Mode A Main Thread fallback) into
   * Tier 3 512×512 tiles without invoking `createImageBitmap` inside a Worker.
   */
  async loadTiledTextureFromBitmaps(
    url: string,
    data: TiledTextureBitmapData,
    opts?: { filter?: 'linear' | 'nearest'; mipmaps?: boolean },
  ): Promise<TiledTexture> {
    const tierIdx = NUM_TIERS - 1;
    const useOverflow = this.compressedFormat !== null;
    const tiles: TiledTextureTile[] = [];
    const tileHandles: TextureHandle[] = [];

    try {
      if (opts?.mipmaps) {
        this.enableTierMipmaps(tierIdx, useOverflow);
      }
      for (const cell of data.tiles) {
        const uploaded = this.uploadSingleTile(url, cell, cell.bitmap, tierIdx, useOverflow, opts);
        tileHandles.push(uploaded.handle);
        tiles.push(uploaded.tile);
      }
    } catch (err) {
      for (const cell of data.tiles) {
        try { cell.bitmap.close(); } catch {}
      }
      for (const h of tileHandles) this.unloadTexture(h);
      throw err;
    }

    const manager = this;
    const tiled: TiledTexture = {
      width: data.width,
      height: data.height,
      cols: data.cols,
      rows: data.rows,
      tileSize: data.tileSize,
      tiles,
      unload() {
        manager.unloadTiledTexture(tiled);
      },
    };
    return tiled;
  }

  /**
   * Load an image of arbitrary dimensions (>512 px) partitioned across Tier 3
   * 512×512 tiles, returning per-tile handles and edge UV sub-rects.
   */
  async loadTiledTexture(
    url: string,
    opts?: { filter?: 'linear' | 'nearest'; mipmaps?: boolean },
  ): Promise<TiledTexture> {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Failed to fetch ${url}: ${response.status}`);
    const arrayBuffer = await response.arrayBuffer();
    const blob = new Blob([arrayBuffer]);
    let imgW: number;
    let imgH: number;
    try {
      const orig = await createImageBitmap(blob, { premultiplyAlpha: 'none' });
      imgW = orig.width;
      imgH = orig.height;
      orig.close();
    } catch (err) {
      throw attachFetchedBytes(err, arrayBuffer);
    }

    const layout = tileGridLayout(imgW, imgH, TIER_SIZES[NUM_TIERS - 1]);
    const tierIdx = NUM_TIERS - 1;
    const useOverflow = this.compressedFormat !== null;
    if (opts?.mipmaps) {
      this.enableTierMipmaps(tierIdx, useOverflow);
    }

    const tiles: TiledTextureTile[] = [];
    const tileHandles: TextureHandle[] = [];

    try {
      for (const cell of layout.tiles) {
        let crop: ImageBitmap;
        try {
          crop = await createImageBitmap(blob, cell.sx, cell.sy, cell.sw, cell.sh, { premultiplyAlpha: 'none' });
        } catch (err) {
          throw attachFetchedBytes(err, arrayBuffer);
        }
        const uploaded = this.uploadSingleTile(url, cell, crop, tierIdx, useOverflow, opts);
        tileHandles.push(uploaded.handle);
        tiles.push(uploaded.tile);
      }
    } catch (err) {
      for (const h of tileHandles) this.unloadTexture(h);
      throw err;
    }

    const manager = this;
    const tiled: TiledTexture = {
      width: imgW,
      height: imgH,
      cols: layout.cols,
      rows: layout.rows,
      tileSize: layout.tileSize,
      tiles,
      unload() {
        manager.unloadTiledTexture(tiled);
      },
    };
    return tiled;
  }

  /** Release every tile allocated by {@link loadTiledTexture}. */
  unloadTiledTexture(tiled: TiledTexture): boolean {
    let all = true;
    for (const tile of tiled.tiles) {
      if (!this.unloadTexture(tile.handle)) all = false;
    }
    return all;
  }

  /**
   * Load an image into a standalone `GPUTexture` (2D) at native resolution (capped
   * to device limits), suitable for custom render passes / full-resolution canvases.
   */
  async loadStandaloneTexture(
    url: string,
    opts?: { mipmaps?: boolean; colorSpace?: TextureColorSpace; filter?: 'linear' | 'nearest'; addressModeU?: TextureAddressMode; addressModeV?: TextureAddressMode; anisotropy?: boolean | number },
  ): Promise<StandaloneTexture> {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Failed to fetch ${url}: ${response.status}`);
    const arrayBuffer = await response.arrayBuffer();
    const blob = new Blob([arrayBuffer]);
    const bitmap = await createImageBitmap(blob, { premultiplyAlpha: 'none' });
    const norm = normalizeOptions(url, opts);
    const { entry, handle } = this.uploadStandaloneEntryFromBitmap(bitmap, norm, 1, false);
    const manager = this;
    const standalone: StandaloneTexture = {
      texture: entry.texture,
      view: entry.view,
      width: entry.width,
      height: entry.height,
      mipCount: entry.mipCount,
      handle,
      destroy: () => {
        manager.unloadStandaloneTexture(standalone);
      },
    };
    this.standaloneTextures.add(standalone);
    return standalone;
  }

  /** Destroy a standalone 2D texture created by {@link loadStandaloneTexture}. */
  unloadStandaloneTexture(tex: StandaloneTexture): boolean {
    if (!this.standaloneTextures.delete(tex)) return false;
    return this.unloadTexture(tex.handle);
  }

  private uploadStandaloneEntryFromBitmap(
    bitmap: ImageBitmap,
    options: NormalizedLoadOptions,
    refCount: number,
    registerCache: boolean,
  ): { entry: StandaloneEntry; handle: TextureHandle } {
    const width = bitmap.width;
    const height = bitmap.height;
    const isLinear = options.colorSpace === 'linear';
    const format: GPUTextureFormat = isLinear ? 'rgba8unorm' : OVERFLOW_TIER_FORMAT;
    const mipCount = options.mipmaps ? mipLevelCount(Math.max(width, height)) : 1;

    let slot: number;
    let extSlot: number;
    let generation: number;
    try {
      ({ slot, extSlot, generation } = this.allocateStandaloneSlot());
    } catch (err) {
      bitmap.close();
      throw err;
    }

    const texture = this.device.createTexture({
      size: { width, height, depthOrArrayLayers: 1 },
      format,
      mipLevelCount: mipCount,
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.RENDER_ATTACHMENT,
    });
    this.device.queue.copyExternalImageToTexture(
      { source: bitmap },
      { texture, origin: { x: 0, y: 0, z: 0 } },
      { width, height },
    );
    bitmap.close();

    const canUniformPass =
      typeof this.device.createBuffer === 'function'
      && typeof this.device.createBindGroupLayout === 'function'
      && typeof this.device.queue?.writeBuffer === 'function';
    let didPremultiply = false;
    if ((!isLinear && canUniformPass) || mipCount > 1) {
      const enc = this.device.createCommandEncoder();
      const gen = this.getMipmapGenerator();
      gen.beginBatch();
      if (!isLinear && canUniformPass && typeof enc.copyTextureToTexture === 'function') {
        didPremultiply = true;
        const scratchKey = `${width}x${height}:${format}`;
        let scratch = this.premultiplyScratch.get(scratchKey);
        if (!scratch) {
          scratch = this.device.createTexture({
            label: `premul-scratch-${scratchKey}`,
            size: { width, height, depthOrArrayLayers: 1 },
            format,
            usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
          });
          this.premultiplyScratch.set(scratchKey, scratch);
        }
        enc.copyTextureToTexture(
          { texture, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
          { texture: scratch, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
          { width, height, depthOrArrayLayers: 1 },
        );
        gen.premultiplyIntoLayer(enc, scratch, texture, 0, width, height, format);
      }
      if (mipCount > 1) {
        gen.generate2D(enc, texture, mipCount, format);
      }
      this.device.queue.submit([enc.finish()]);
    }

    const view = texture.createView({ dimension: '2d' });
    const entry: StandaloneEntry = {
      slot,
      extSlot,
      texture,
      view,
      width,
      height,
      mipCount,
      format,
      colorSpace: options.colorSpace,
      samplerMode: options.samplerMode,
      premultiplied: didPremultiply,
      refCount,
      generation,
      cacheKey: registerCache ? options.cacheKey : null,
      dynamic: false,
    };
    this.standaloneEntries[slot] = entry;
    this.extBindings[extSlot] = entry;

    this.writeTexTableEntry(this.texTableBucket(TEX_HANDLE_STANDALONE_TIER, false), slot, {
      physLayer: 0,
      physTier: TEX_HANDLE_STANDALONE_TIER,
      overflow: false,
      samplerMode: options.samplerMode,
      linear: isLinear,
      premultiplied: didPremultiply,
      generation,
      standaloneSlot: extSlot,
      width,
      height,
      tracked: true,
    });

    const baseHandle = packTextureIndex(
      TEX_HANDLE_STANDALONE_TIER,
      slot,
      false,
      false,
      generation,
    );
    if (registerCache) {
      this.cache.set(options.cacheKey, baseHandle);
    }
    this._stateSeq++;
    this.onViewsChanged?.();
    return {
      entry,
      handle: packTextureIndex(
        TEX_HANDLE_STANDALONE_TIER,
        slot,
        false,
        options.filter === 'nearest',
        generation,
      ),
    };
  }

  /**
   * Create an empty GPU 2D dynamic texture on the unified standalone lane
   * (`TIER = 4`), writable frame-by-frame via {@link updateTexture}.
   */
  createDynamicTexture(
    width: number,
    height: number,
    opts?: {
      colorSpace?: TextureColorSpace;
      filter?: 'linear' | 'nearest';
      addressModeU?: TextureAddressMode;
      addressModeV?: TextureAddressMode;
      anisotropy?: boolean | number;
    },
  ): TextureHandle {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      throw new Error(`Invalid dynamic texture dimensions (${width}x${height}), must be > 0`);
    }
    const w = Math.floor(width);
    const h = Math.floor(height);
    const colorSpace: TextureColorSpace = opts?.colorSpace ?? 'srgb';
    const isLinear = colorSpace === 'linear';
    const format: GPUTextureFormat = isLinear ? 'rgba8unorm' : OVERFLOW_TIER_FORMAT;
    const samplerMode = resolveSamplerMode(opts);
    const { slot, extSlot, generation } = this.allocateStandaloneSlot();

    const texture = this.device.createTexture({
      label: `dynamic-tex-${slot}`,
      size: { width: w, height: h, depthOrArrayLayers: 1 },
      format,
      mipLevelCount: 1,
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.RENDER_ATTACHMENT,
    });
    const view = texture.createView({ dimension: '2d' });
    const entry: StandaloneEntry = {
      slot,
      extSlot,
      texture,
      view,
      width: w,
      height: h,
      mipCount: 1,
      format,
      colorSpace,
      samplerMode,
      premultiplied: !isLinear,
      refCount: 1,
      generation,
      cacheKey: null,
      dynamic: true,
    };
    this.standaloneEntries[slot] = entry;
    this.extBindings[extSlot] = entry;

    this.writeTexTableEntry(this.texTableBucket(TEX_HANDLE_STANDALONE_TIER, false), slot, {
      physLayer: 0,
      physTier: TEX_HANDLE_STANDALONE_TIER,
      overflow: false,
      samplerMode,
      linear: isLinear,
      premultiplied: !isLinear,
      generation,
      standaloneSlot: extSlot,
      width: w,
      height: h,
      tracked: true,
    });
    this._stateSeq++;
    this.onViewsChanged?.();
    return packTextureIndex(
      TEX_HANDLE_STANDALONE_TIER,
      slot,
      false,
      opts?.filter === 'nearest',
      generation,
    );
  }

  /**
   * Allocate an offscreen render-target 2D texture on the standalone lane (`TIER = 4`),
   * returning a `TextureHandle` usable directly by sprites/quads (`entity.texture(handle)`).
   */
  createRenderTargetTexture(
    width: number,
    height: number,
    opts?: {
      filter?: 'linear' | 'nearest';
      colorSpace?: TextureColorSpace;
    },
  ): TextureHandle {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      throw new Error(`Invalid render target dimensions (${width}x${height}), must be > 0`);
    }
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    const colorSpace: TextureColorSpace = opts?.colorSpace ?? 'srgb';
    const isLinear = colorSpace === 'linear';
    const format: GPUTextureFormat = isLinear ? 'rgba8unorm' : OVERFLOW_TIER_FORMAT;
    const samplerMode = resolveSamplerMode(opts);
    const { slot, extSlot, generation } = this.allocateStandaloneSlot();

    const texture = this.device.createTexture({
      label: `render-target-${slot}`,
      size: { width: w, height: h, depthOrArrayLayers: 1 },
      format,
      mipLevelCount: 1,
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.RENDER_ATTACHMENT |
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.COPY_DST,
    });
    const view = texture.createView({ dimension: '2d' });
    const entry: StandaloneEntry = {
      slot,
      extSlot,
      texture,
      view,
      width: w,
      height: h,
      mipCount: 1,
      format,
      colorSpace,
      samplerMode,
      premultiplied: true,
      refCount: 1,
      generation,
      cacheKey: null,
      dynamic: true,
    };
    this.standaloneEntries[slot] = entry;
    this.extBindings[extSlot] = entry;

    this.writeTexTableEntry(this.texTableBucket(TEX_HANDLE_STANDALONE_TIER, false), slot, {
      physLayer: 0,
      physTier: TEX_HANDLE_STANDALONE_TIER,
      overflow: false,
      samplerMode,
      linear: isLinear,
      premultiplied: true,
      generation,
      standaloneSlot: extSlot,
      width: w,
      height: h,
      tracked: true,
    });
    this._stateSeq++;
    this.onViewsChanged?.();
    return packTextureIndex(
      TEX_HANDLE_STANDALONE_TIER,
      slot,
      false,
      opts?.filter === 'nearest',
      generation,
    );
  }

  /** Return the current 2D `GPUTextureView` for a live render-target texture, or `null` if invalid/stale. */
  getRenderTargetView(handle: TextureHandle): GPUTextureView | null {
    const { tier, layer, overflow, generation } = unpackTextureIndex(handle);
    if (tier !== TEX_HANDLE_STANDALONE_TIER || overflow || layer < 1 || layer >= MAX_LAYERS_PER_TIER) {
      return null;
    }
    if (this.standaloneGenerations[layer] !== generation) return null;
    return this.standaloneEntries[layer]?.view ?? null;
  }

  private readonly layer2DViewCache = new WeakMap<GPUTexture, Map<number, GPUTextureView>>();

  /**
   * Return a single-layer 2D `GPUTextureView` for any live `TextureHandle`
   * (standalone/RTT/dynamic or tier 0..3 array layer) for `@group(3) @binding(1)`.
   */
  get2DView(handle: TextureHandle): GPUTextureView | null {
    const standalone = this.getRenderTargetView(handle);
    if (standalone) return standalone;
    const { tier, layer, overflow, generation } = unpackTextureIndex(handle);
    if (tier < 0 || tier >= this.tiers.length || layer < 1 || layer >= MAX_LAYERS_PER_TIER) {
      return null;
    }
    const state = this.tiers[tier];
    const gens = overflow ? state.overflowGenerations : state.generations;
    if (gens[layer] !== generation) return null;
    const tex = overflow ? state.overflowTexture : state.texture;
    if (!tex) return null;
    let map = this.layer2DViewCache.get(tex);
    if (!map) {
      map = new Map<number, GPUTextureView>();
      this.layer2DViewCache.set(tex, map);
    }
    let view = map.get(layer);
    if (!view) {
      view = tex.createView({ dimension: '2d', baseArrayLayer: layer, arrayLayerCount: 1 });
      map.set(layer, view);
    }
    return view;
  }

  /** Return render-target dimensions and format for a live RTT handle, or `null` if invalid/stale. */
  getRenderTargetInfo(handle: TextureHandle): {
    width: number;
    height: number;
    format: GPUTextureFormat;
    colorSpace: TextureColorSpace;
  } | null {
    const { tier, layer, overflow, generation } = unpackTextureIndex(handle);
    if (tier !== TEX_HANDLE_STANDALONE_TIER || overflow || layer < 1 || layer >= MAX_LAYERS_PER_TIER) {
      return null;
    }
    if (this.standaloneGenerations[layer] !== generation) return null;
    const entry = this.standaloneEntries[layer];
    if (!entry) return null;
    return { width: entry.width, height: entry.height, format: entry.format, colorSpace: entry.colorSpace };
  }

  /**
   * Resize a render-target texture in-place on the SAME standalone slot/generation
   * so existing entity `.texture(handle)` references stay valid across resizes.
   */
  resizeRenderTargetTexture(handle: TextureHandle, width: number, height: number): boolean {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      throw new Error(`Invalid render target dimensions (${width}x${height}), must be > 0`);
    }
    const { tier, layer, overflow, generation } = unpackTextureIndex(handle);
    if (tier !== TEX_HANDLE_STANDALONE_TIER || overflow || layer < 1 || layer >= MAX_LAYERS_PER_TIER) {
      return false;
    }
    if (this.standaloneGenerations[layer] !== generation) return false;
    const entry = this.standaloneEntries[layer];
    if (!entry) return false;

    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    if (entry.width === w && entry.height === h) return true;

    const oldTexture = entry.texture;
    const texture = this.device.createTexture({
      label: `render-target-${layer}`,
      size: { width: w, height: h, depthOrArrayLayers: 1 },
      format: entry.format,
      mipLevelCount: 1,
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.RENDER_ATTACHMENT |
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.COPY_DST,
    });
    entry.texture = texture;
    entry.view = texture.createView({ dimension: '2d' });
    entry.width = w;
    entry.height = h;
    oldTexture.destroy();

    this.writeTexTableEntry(this.texTableBucket(TEX_HANDLE_STANDALONE_TIER, false), layer, {
      physLayer: 0,
      physTier: TEX_HANDLE_STANDALONE_TIER,
      overflow: false,
      samplerMode: entry.samplerMode,
      linear: entry.colorSpace === 'linear',
      premultiplied: true,
      generation: entry.generation,
      standaloneSlot: entry.extSlot,
      width: w,
      height: h,
      tracked: true,
    });
    this._stateSeq++;
    this.onViewsChanged?.();
    return true;
  }

  /** Destroy a render-target texture allocated via {@link createRenderTargetTexture}. */
  destroyRenderTargetTexture(handle: TextureHandle): boolean {
    return this.unloadTexture(handle);
  }

  /**
   * Update all or a sub-region of a standalone/dynamic texture created via
   * {@link createDynamicTexture}. Straight sRGB CPU byte uploads are premultiplied
   * through IEC 61966-2-1 linear light before `queue.writeTexture`; linear textures
   * preserve raw channel values unchanged.
   */
  updateTexture(
    handle: TextureHandle,
    source: DynamicTextureSource,
    region?: TextureRegion,
  ): void {
    const { tier, layer, overflow, generation } = unpackTextureIndex(handle);
    if (tier !== TEX_HANDLE_STANDALONE_TIER || overflow || layer < 1 || layer >= MAX_LAYERS_PER_TIER) {
      throw new Error(`Invalid dynamic texture handle: tier=${tier} layer=${layer}`);
    }
    if (this.standaloneGenerations[layer] !== generation) {
      throw new Error(`Stale texture handle (layer=${layer}, generation=${generation})`);
    }
    const entry = this.standaloneEntries[layer];
    if (!entry) {
      throw new Error(`Texture slot ${layer} is not active`);
    }

    const x = region?.x ?? 0;
    const y = region?.y ?? 0;

    if (source instanceof Uint8Array || ArrayBuffer.isView(source)) {
      const rawBytes = source instanceof Uint8Array
        ? source
        : new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
      const w = region?.width ?? entry.width;
      const h = region?.height ?? entry.height;
      const uploadBytes = entry.colorSpace === 'srgb'
        ? premultiplyRgba8Srgb(rawBytes)
        : rawBytes;
      this.device.queue.writeTexture(
        { texture: entry.texture, mipLevel: 0, origin: { x, y, z: 0 } },
        uploadBytes as Uint8Array<ArrayBuffer>,
        { bytesPerRow: w * 4, rowsPerImage: h },
        { width: w, height: h, depthOrArrayLayers: 1 },
      );
      this._stateSeq++;
      return;
    }

    if (typeof ImageData !== 'undefined' && source instanceof ImageData) {
      const w = region?.width ?? source.width;
      const h = region?.height ?? source.height;
      const rawBytes = new Uint8Array(source.data.buffer, source.data.byteOffset, source.data.byteLength);
      const uploadBytes = entry.colorSpace === 'srgb'
        ? premultiplyRgba8Srgb(rawBytes)
        : rawBytes;
      this.device.queue.writeTexture(
        { texture: entry.texture, mipLevel: 0, origin: { x, y, z: 0 } },
        uploadBytes as Uint8Array<ArrayBuffer>,
        { bytesPerRow: w * 4, rowsPerImage: h },
        { width: w, height: h, depthOrArrayLayers: 1 },
      );
      this._stateSeq++;
      return;
    }

    const srcDim = source as { width?: number; height?: number; displayWidth?: number; displayHeight?: number; data?: Uint8ClampedArray };
    if (srcDim.data instanceof Uint8ClampedArray) {
      const w = region?.width ?? srcDim.width ?? entry.width;
      const h = region?.height ?? srcDim.height ?? entry.height;
      const rawBytes = new Uint8Array(srcDim.data.buffer, srcDim.data.byteOffset, srcDim.data.byteLength);
      const uploadBytes = entry.colorSpace === 'srgb'
        ? premultiplyRgba8Srgb(rawBytes)
        : rawBytes;
      this.device.queue.writeTexture(
        { texture: entry.texture, mipLevel: 0, origin: { x, y, z: 0 } },
        uploadBytes as Uint8Array<ArrayBuffer>,
        { bytesPerRow: w * 4, rowsPerImage: h },
        { width: w, height: h, depthOrArrayLayers: 1 },
      );
      this._stateSeq++;
      return;
    }

    const w = region?.width ?? srcDim.displayWidth ?? srcDim.width ?? entry.width;
    const h = region?.height ?? srcDim.displayHeight ?? srcDim.height ?? entry.height;
    this.device.queue.copyExternalImageToTexture(
      { source: source as GPUCopyExternalImageSource },
      { texture: entry.texture, origin: { x, y, z: 0 } },
      { width: w, height: h },
    );
    const canUniformPass =
      typeof this.device.createBuffer === 'function'
      && typeof this.device.createBindGroupLayout === 'function'
      && typeof this.device.queue?.writeBuffer === 'function';
    if (entry.colorSpace === 'srgb' && canUniformPass) {
      const enc = this.device.createCommandEncoder();
      if (typeof enc.copyTextureToTexture === 'function') {
        const scratchKey = `${entry.width}x${entry.height}:${entry.format}`;
        let scratch = this.premultiplyScratch.get(scratchKey);
        if (!scratch) {
          scratch = this.device.createTexture({
            label: `premul-scratch-${scratchKey}`,
            size: { width: entry.width, height: entry.height, depthOrArrayLayers: 1 },
            format: entry.format,
            usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
          });
          this.premultiplyScratch.set(scratchKey, scratch);
        }
        enc.copyTextureToTexture(
          { texture: entry.texture, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
          { texture: scratch, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
          { width: entry.width, height: entry.height, depthOrArrayLayers: 1 },
        );
        const gen = this.getMipmapGenerator();
        gen.beginBatch();
        gen.premultiplyIntoLayer(enc, scratch, entry.texture, 0, entry.width, entry.height, entry.format);
        this.device.queue.submit([enc.finish()]);
      }
    }
    this._stateSeq++;
  }

  private drainFetchQueue(): void {
    while (this.activeFetches < MAX_CONCURRENT_FETCHES) {
      const nextPriorityKey = this.priorityQueue.peek();
      if (nextPriorityKey !== null) {
        this.priorityQueue.dequeue();
        const job = this.jobByUrl.get(nextPriorityKey);
        this.jobByUrl.delete(nextPriorityKey);
        if (job) {
          this.activeFetches++;
          this.executeFetch(job);
          continue;
        }
      }

      if (this.fetchQueue.length > 0) {
        const job = this.fetchQueue.shift()!;
        this.activeFetches++;
        this.executeFetch(job);
        continue;
      }

      break;
    }
  }

  private async executeFetch(job: FetchJob): Promise<void> {
    try {
      const response = await fetch(job.url);
      if (!response.ok) {
        throw new Error(`Failed to fetch ${job.url}: ${response.status}`);
      }
      const arrayBuffer = await response.arrayBuffer();

      if (isKTX2(arrayBuffer)) {
        try {
          await this.handleKTX2(arrayBuffer, job);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (/ktx2|basis/i.test(message)) throw err;
          throw new Error(`KTX2 decode failed: ${message}`);
        }
      } else {
        await this.handleImageBitmap(arrayBuffer, job);
      }
    } catch (err) {
      job.reject(err instanceof Error ? err : new Error(String(err)));
    } finally {
      this.activeFetches--;
      this.drainFetchQueue();
    }
  }

  private async handleImageBitmap(arrayBuffer: ArrayBuffer, job: FetchJob): Promise<void> {
    const { options } = job;
    const blob = new Blob([arrayBuffer]);

    let actualTier: number;
    let bitmap: ImageBitmap;
    let uploadedWidth: number;
    let uploadedHeight: number;
    let uvRect: UvRect;

    try {
      if (options.preserveAspect || options.tierOverride === -1) {
        const orig = await createImageBitmap(blob, { premultiplyAlpha: 'none' });
        try {
          const maxTierSize = TIER_SIZES[NUM_TIERS - 1];
          const nonTierFilling =
            orig.width !== orig.height || !(TIER_SIZES as readonly number[]).includes(orig.width);
          const hasNonClamp =
            (options.addressModeU !== 'clamp' && options.addressModeU !== 'clamp-to-edge')
            || (options.addressModeV !== 'clamp' && options.addressModeV !== 'clamp-to-edge');
          const wrappedNpot =
            options.preserveAspect
            && hasNonClamp
            && nonTierFilling;
          const needsStandalone =
            options.tierOverride === -1 &&
            (orig.width > maxTierSize || orig.height > maxTierSize || options.colorSpace === 'linear' || wrappedNpot);
          if (needsStandalone) {
            const { handle } = this.uploadStandaloneEntryFromBitmap(
              orig,
              options,
              this.inFlightRefs.get(options.cacheKey) ?? 1,
              true,
            );
            this.loaded++;
            this.onProgress?.(this.loaded, this.total);
            job.resolve(handle);
            return;
          }
          const spec = computeBitmapTargetSpec(orig.width, orig.height, {
            ...(options.tierOverride !== -1 ? { tier: options.tierOverride } : {}),
            preserveAspect: options.preserveAspect,
          });
          actualTier = spec.tier;
          uploadedWidth = spec.width;
          uploadedHeight = spec.height;
          uvRect = spec.uvRect;
          if (!spec.needsResize) {
            bitmap = orig;
          } else {
            orig.close();
            bitmap = await createImageBitmap(blob, {
              resizeWidth: uploadedWidth,
              resizeHeight: uploadedHeight,
              resizeQuality: 'high',
              premultiplyAlpha: 'none',
            });
          }
        } catch (err) {
          try { orig.close(); } catch {}
          throw err;
        }
      } else {
        actualTier = options.tierOverride;
        const targetSize = TIER_SIZES[actualTier];
        bitmap = await createImageBitmap(blob, {
          resizeWidth: targetSize,
          resizeHeight: targetSize,
          resizeQuality: 'high',
          premultiplyAlpha: 'none',
        });
        uploadedWidth = targetSize;
        uploadedHeight = targetSize;
        uvRect = [0, 0, 1, 1];
      }
    } catch (err) {
      throw attachFetchedBytes(err, arrayBuffer);
    }

    const handle = this.commitBitmapUpload(
      bitmap,
      actualTier,
      uploadedWidth,
      uploadedHeight,
      uvRect,
      options,
      this.inFlightRefs.get(options.cacheKey) ?? 1,
    );
    job.resolve(handle);
  }

  private commitBitmapUpload(
    bitmap: ImageBitmap,
    actualTier: number,
    uploadedWidth: number,
    uploadedHeight: number,
    uvRect: UvRect,
    options: NormalizedLoadOptions,
    refCount: number,
  ): TextureHandle {
    const isOverflow = this.compressedFormat !== null;
    if (options.mipmaps) {
      this.enableTierMipmaps(actualTier, isOverflow);
    }

    let layer: number;
    let physLayer: number;
    let reused: boolean;
    try {
      ({ layer, physLayer, reused } = this.allocateLayer(actualTier, isOverflow));
    } catch (err) {
      bitmap.close();
      throw err;
    }

    const state = this.tiers[actualTier];
    const targetTexture = isOverflow ? state.overflowTexture! : state.texture!;
    const format = isOverflow ? OVERFLOW_TIER_FORMAT : state.format;
    const mips = isOverflow ? state.overflowMipCount : state.mipCount;
    const gens = isOverflow ? state.overflowGenerations : state.generations;
    const slots = isOverflow ? state.overflowSlots : state.slots;

    this.clearLayerIfPartialReuse(
      targetTexture,
      format,
      state.size,
      physLayer,
      reused,
      bitmap.width,
      bitmap.height,
    );

    this.device.queue.copyExternalImageToTexture(
      { source: bitmap },
      { texture: targetTexture, origin: { x: 0, y: 0, z: physLayer } },
      { width: bitmap.width, height: bitmap.height },
    );

    const didPremultiply = this.premultiplyAndGenerateMips(
      targetTexture,
      format,
      state.size,
      physLayer,
      bitmap.width,
      bitmap.height,
      mips,
      true,
    );

    if (this.retainBitmaps) {
      this.bitmapCache.set(options.cacheKey, bitmap);
    } else {
      bitmap.close();
    }

    const generation = gens[layer];
    const samplerMode = options.samplerMode;
    const baseHandle = packTextureIndex(actualTier, layer, isOverflow, false, generation);
    slots[layer] = {
      cacheKey: options.cacheKey,
      bitmapKey: options.cacheKey,
      refCount,
      width: uploadedWidth,
      height: uploadedHeight,
      uvRect,
      mipCount: mips,
      baseHandle,
      samplerMode,
      premultiplied: didPremultiply,
    };
    this.writeTexTableEntry(this.texTableBucket(actualTier, isOverflow), layer, {
      physLayer,
      physTier: actualTier,
      overflow: isOverflow,
      samplerMode,
      linear: false,
      premultiplied: didPremultiply,
      generation,
      standaloneSlot: 0,
      width: uploadedWidth,
      height: uploadedHeight,
      tracked: true,
    });

    this.cache.set(options.cacheKey, baseHandle);
    this._stateSeq++;
    this.loaded++;
    this.onProgress?.(this.loaded, this.total);
    return packTextureIndex(actualTier, layer, isOverflow, options.filter === 'nearest', generation);
  }

  private writeKtx2Level(
    targetTexture: GPUTexture,
    layer: number,
    mip: number,
    baseWidth: number,
    baseHeight: number,
    target: TranscodeTarget,
    data: Uint8Array,
  ): void {
    const isCompressed = target !== 'rgba8';
    const w = mipCopyExtent(baseWidth, mip, isCompressed);
    const h = mipCopyExtent(baseHeight, mip, isCompressed);
    const bytesPerRow = BasisTranscoder.blockBytesPerRow(w, target);
    const rowsPerImage = isCompressed ? Math.ceil(h / 4) : h;
    this.device.queue.writeTexture(
      { texture: targetTexture, mipLevel: mip, origin: { x: 0, y: 0, z: layer } },
      data as Uint8Array<ArrayBuffer>,
      { bytesPerRow, rowsPerImage },
      { width: w, height: h, depthOrArrayLayers: 1 },
    );
  }

  private finalizeKtx2Upload(
    job: FetchJob,
    actualTier: number,
    layer: number,
    physLayer: number,
    isOverflow: boolean,
    width: number,
    height: number,
    mipCount: number,
    premultiplied = false,
  ): void {
    const { options } = job;
    const state = this.tiers[actualTier];
    const gens = isOverflow ? state.overflowGenerations : state.generations;
    const slots = isOverflow ? state.overflowSlots : state.slots;
    const tierSize = state.size;
    const uvRect: UvRect = options.preserveAspect
      ? [0, 0, width / tierSize, height / tierSize]
      : [0, 0, 1, 1];
    const generation = gens[layer];
    const samplerMode = options.samplerMode;
    const baseHandle = packTextureIndex(actualTier, layer, isOverflow, false, generation);
    slots[layer] = {
      cacheKey: options.cacheKey,
      bitmapKey: options.cacheKey,
      refCount: this.inFlightRefs.get(options.cacheKey) ?? 1,
      width,
      height,
      uvRect,
      mipCount,
      baseHandle,
      samplerMode,
      premultiplied,
    };
    this.writeTexTableEntry(this.texTableBucket(actualTier, isOverflow), layer, {
      physLayer,
      physTier: actualTier,
      overflow: isOverflow,
      samplerMode,
      linear: false,
      premultiplied,
      generation,
      standaloneSlot: 0,
      width,
      height,
      tracked: true,
    });
    this.cache.set(options.cacheKey, baseHandle);
    this._stateSeq++;
    this.loaded++;
    this.onProgress?.(this.loaded, this.total);
    job.resolve(packTextureIndex(actualTier, layer, isOverflow, options.filter === 'nearest', generation));
  }

  private async handleKTX2(arrayBuffer: ArrayBuffer, job: FetchJob): Promise<void> {
    const { options } = job;
    const container = parseKTX2(arrayBuffer);
    if (container.pixelWidth === 0 || container.pixelHeight === 0) {
      throw new Error('Invalid KTX2: 2D texture dimensions must be > 0');
    }
    const actualTier = options.tierOverride === -1
      ? selectTier(container.pixelWidth, container.pixelHeight)
      : options.tierOverride;
    const state = this.tiers[actualTier];

    const needsTranscoding =
      container.supercompressionScheme !== 0 || container.vkFormat === VK_FORMAT.UNDEFINED;

    if (needsTranscoding) {
      const cf = this.compressedFormat ? toUnormFormat(this.compressedFormat) : null;
      const target: TranscodeTarget =
        cf === 'bc7-rgba-unorm' ? 'bc7'
          : cf === 'astc-4x4-unorm' ? 'astc'
            : cf === 'etc2-rgba8unorm' ? 'etc2'
              : 'rgba8';
      const mips = await this.getBasisPool().transcodeAllMips(new Uint8Array(arrayBuffer), target);
      if (mips.length === 0) {
        throw new Error('BasisTranscoder: zero mip levels produced');
      }
      const baseW = mips[0].width;
      const baseH = mips[0].height;
      if (baseW > state.size || baseH > state.size) {
        throw new Error(
          `KTX2 dimensions (${baseW}x${baseH}) exceed tier ${actualTier} (${state.size}px)`,
        );
      }

      if (mips.length > 1) {
        this.upgradeTierMipCount(actualTier, false);
      } else if (target === 'rgba8' && options.mipmaps) {
        this.enableTierMipmaps(actualTier, false);
      }
      const { layer, physLayer, reused } = this.allocateLayer(actualTier, false);
      this.clearLayerIfPartialReuse(
        state.texture!,
        state.format,
        state.size,
        physLayer,
        reused,
        baseW,
        baseH,
      );
      const maxUploadMips = Math.min(mips.length, state.mipCount);
      for (let m = 0; m < maxUploadMips; m++) {
        const mipRes = mips[m];
        const uploadData =
          target === 'rgba8' && container.isSRGB && !container.isPremultiplied
            ? premultiplyRgba8Srgb(mipRes.data)
            : mipRes.data;
        this.writeKtx2Level(state.texture!, physLayer, mipRes.level, baseW, baseH, target, uploadData);
      }

      let reportedMipCount = maxUploadMips;
      if (target === 'rgba8' && maxUploadMips === 1 && state.mipCount > 1) {
        const encoder = this.device.createCommandEncoder();
        const gen = this.getMipmapGenerator();
        gen.beginBatch();
        gen.generateLayer(encoder, state.texture!, physLayer, state.mipCount, baseW, baseH, state.size, state.size, state.format);
        this.device.queue.submit([encoder.finish()]);
        reportedMipCount = state.mipCount;
      }

      const didPremultiply = container.isPremultiplied || (target === 'rgba8' && container.isSRGB);
      this.finalizeKtx2Upload(job, actualTier, layer, physLayer, false, baseW, baseH, reportedMipCount, didPremultiply);
      return;
    }

    // Direct upload — fast path for pre-compressed KTX2 (BC7 / ASTC / ETC2 / R8G8B8A8)
    const isBC7 =
      container.vkFormat === VK_FORMAT.BC7_UNORM_BLOCK ||
      container.vkFormat === VK_FORMAT.BC7_SRGB_BLOCK;
    const isASTC =
      container.vkFormat === VK_FORMAT.ASTC_4x4_UNORM_BLOCK ||
      container.vkFormat === VK_FORMAT.ASTC_4x4_SRGB_BLOCK;
    const isETC2 =
      container.vkFormat === VK_FORMAT.ETC2_R8G8B8A8_UNORM_BLOCK ||
      container.vkFormat === VK_FORMAT.ETC2_R8G8B8A8_SRGB_BLOCK;
    const isRGBA8 =
      container.vkFormat === VK_FORMAT.R8G8B8A8_UNORM ||
      container.vkFormat === VK_FORMAT.R8G8B8A8_SRGB;

    const isOverflow = isRGBA8 && this.compressedFormat !== null;
    const targetFormat: GPUTextureFormat = isOverflow ? OVERFLOW_TIER_FORMAT : state.format;
    const baseFormat = toUnormFormat(targetFormat);
    const formatMatchesTier =
      (baseFormat === 'bc7-rgba-unorm' && isBC7) ||
      (baseFormat === 'astc-4x4-unorm' && isASTC) ||
      (baseFormat === 'etc2-rgba8unorm' && isETC2) ||
      (baseFormat === 'rgba8unorm' && isRGBA8);

    if (!formatMatchesTier) {
      throw new Error(
        `KTX2 vkFormat ${container.vkFormat} does not match tier format ${targetFormat}`,
      );
    }
    if (container.pixelWidth > state.size || container.pixelHeight > state.size) {
      throw new Error(
        `KTX2 dimensions (${container.pixelWidth}x${container.pixelHeight}) exceed tier ${actualTier} (${state.size}px)`,
      );
    }

    const target: TranscodeTarget =
      baseFormat === 'bc7-rgba-unorm' ? 'bc7'
        : baseFormat === 'astc-4x4-unorm' ? 'astc'
          : baseFormat === 'etc2-rgba8unorm' ? 'etc2'
            : 'rgba8';
    const isCompressed = target !== 'rgba8';

    if (container.levels.length > 1) {
      this.upgradeTierMipCount(actualTier, isOverflow);
    } else if (!isCompressed && options.mipmaps) {
      this.enableTierMipmaps(actualTier, isOverflow);
    }

    const { layer, physLayer, reused } = this.allocateLayer(actualTier, isOverflow);
    const targetTexture = isOverflow ? state.overflowTexture! : state.texture!;
    const tierMips = isOverflow ? state.overflowMipCount : state.mipCount;

    this.clearLayerIfPartialReuse(
      targetTexture,
      targetFormat,
      state.size,
      physLayer,
      reused,
      container.pixelWidth,
      container.pixelHeight,
    );

    const maxUploadMips = Math.min(container.levels.length, tierMips);
    for (let mip = 0; mip < maxUploadMips; mip++) {
      const level = container.levels[mip];
      const rawLevelData = new Uint8Array(arrayBuffer, level.offset, level.length);
      const levelData =
        isRGBA8 && container.isSRGB && !container.isPremultiplied
          ? premultiplyRgba8Srgb(rawLevelData)
          : rawLevelData;
      this.writeKtx2Level(
        targetTexture,
        physLayer,
        mip,
        container.pixelWidth,
        container.pixelHeight,
        target,
        levelData,
      );
    }

    let reportedMipCount = maxUploadMips;
    if (!isCompressed && options.mipmaps && maxUploadMips === 1 && tierMips > 1) {
      const encoder = this.device.createCommandEncoder();
      const gen = this.getMipmapGenerator();
      gen.beginBatch();
      gen.generateLayer(encoder, targetTexture, physLayer, tierMips, container.pixelWidth, container.pixelHeight, state.size, state.size, targetFormat);
      this.device.queue.submit([encoder.finish()]);
      reportedMipCount = tierMips;
    }

    const didPremultiply = container.isPremultiplied || (isRGBA8 && container.isSRGB);
    this.finalizeKtx2Upload(
      job,
      actualTier,
      layer,
      physLayer,
      isOverflow,
      container.pixelWidth,
      container.pixelHeight,
      reportedMipCount,
      didPremultiply,
    );
  }

  /** Destroy all GPU textures and release retained bitmaps. */
  destroy(): void {
    for (const state of this.tiers) {
      if (state.texture !== null) {
        state.texture.destroy();
        state.texture = null;
        state.view = null;
      }
      if (state.overflowTexture !== null) {
        state.overflowTexture.destroy();
        state.overflowTexture = null;
        state.overflowView = null;
      }
      state.slots.fill(null);
      state.overflowSlots.fill(null);
      state.freeList.length = 0;
      state.overflowFreeList.length = 0;
      state.logicalToPhysical.fill(-1);
      state.physicalToLogical.fill(-1);
      state.physicalFreeList.length = 0;
      state.overflowLogicalToPhysical.fill(-1);
      state.overflowPhysicalToLogical.fill(-1);
      state.overflowPhysicalFreeList.length = 0;
    }
    this.texTableBuffer?.destroy();
    this.texTableBuffer = null;
    for (let i = 0; i < this.standaloneEntries.length; i++) {
      const entry = this.standaloneEntries[i];
      if (entry) {
        entry.texture.destroy();
        this.standaloneEntries[i] = null;
      }
    }
    this.standaloneFreeSlots.length = 0;
    this.extBindings.fill(null);
    for (let i = 0; i < this.extPlaceholders.length; i++) {
      this.extPlaceholders[i]?.texture.destroy();
      this.extPlaceholders[i] = null;
    }
    for (const tex of this.standaloneTextures) {
      tex.texture.destroy();
    }
    this.standaloneTextures.clear();
    for (const tex of this.premultiplyScratch.values()) {
      tex.destroy();
    }
    this.premultiplyScratch.clear();
    this.mipmapGenerator?.destroy();
    this.basisPool?.destroy();
    this.basisPool = null;
    this.streamingScheduler?.destroy();
    this.streamingScheduler = null;
    this.activeStreams.clear();
    for (const bm of this.bitmapCache.values()) bm.close();
    this.bitmapCache.clear();
  }
}

/** Snapshot TextureManager tier/utilization state for Mode A worker -> main sync. */
export function snapshotTextureState(tm: TextureManager): RemoteTextureStateSnapshot {
  const seq = (tm as { stateSeq?: number }).stateSeq;
  const gpuTextureBytes = typeof tm.getGpuTextureBytes === 'function' ? tm.getGpuTextureBytes() : undefined;
  return {
    compressedFormat: tm.compressedFormat,
    textureTiers: {
      compressedFormat: tm.compressedFormat,
      tiers: TIER_SIZES.map((size, tier) => ({
        size,
        layers: tm.getLayerCount(tier),
        allocated: tm.getAllocatedLayers(tier),
        overflowLayers: tm.getOverflowLayerCount(tier),
        overflowAllocated: tm.getOverflowAllocatedLayers(tier),
      })),
    },
    tierUtilization: tm.getTierUtilization(),
    ...(gpuTextureBytes !== undefined ? { gpuTextureBytes } : {}),
    ...(typeof seq === 'number' ? { stateSeq: seq } : {}),
  };
}
