import type { GPURenderState } from './worker-bridge';
import type { WasmEngine } from './protocol.generated';
import type { WorkerRenderStateKind } from './worker-render-state';

export const NUM_BANKS = 3;
export const NO_READER_BANK = -1;
export const MISSING_U32_SENTINEL = 0xffffffff;

export const HDR_ACTIVE_BANK = 0;
export const HDR_SEQ = 1;
export const HDR_CAPACITY = 2;
export const HDR_READER_BANK = 3;
export const HDR_FLAGS = 4;

export const HDR_FLAG_SUPERSEDED = 1;

const GLOBAL_HEADER_BYTES = 64;
const BANK_META_BYTES = 128;
const HEADER_TOTAL_BYTES = GLOBAL_HEADER_BYTES + BANK_META_BYTES * NUM_BANKS; // 448 B (64-byte aligned)
const MAX_READ_ATTEMPTS = 64;

type BankIndex = 0 | 1 | 2;

const META_ENTITY_COUNT = 0;
const META_TICK_COUNT = 1;
const META_TRANSPARENT_COUNT = 2;
const META_IDS_GEN = 3;
const META_LIGHTING_GEN = 4;
const META_LIGHTING_BACKEND = 5;
const META_HAS_LIGHTING = 6;
const META_LIGHT_SLOTS_LEN = 7;
const META_OCCLUDER_SLOTS_LEN = 8;
const META_RECEIVER_SLOTS_LEN = 9;
const META_LISTENER_X = 10;
const META_LISTENER_Y = 11;
const META_LISTENER_Z = 12;
const META_AMBIENT_R = 13;
const META_AMBIENT_G = 14;
const META_AMBIENT_B = 15;
const META_AMBIENT_INTENSITY = 16;

const EMPTY_F32 = new Float32Array(0);
const EMPTY_U32 = new Uint32Array(0);

function align64(n: number): number {
  return (n + 63) & ~63;
}

function ensureU32Capacity(
  buf: Uint32Array<ArrayBuffer>,
  needed: number,
  preserveLen: number,
): Uint32Array<ArrayBuffer> {
  if (buf.length >= needed) return buf;
  let nextCap = Math.max(64, buf.length * 2);
  while (nextCap < needed) nextCap *= 2;
  const grown = new Uint32Array(nextCap);
  if (preserveLen > 0) grown.set(buf.subarray(0, preserveLen));
  return grown;
}

interface BankLayout {
  readonly transformsOffset: number;
  readonly boundsOffset: number;
  readonly renderMetaOffset: number;
  readonly texIndicesOffset: number;
  readonly primParamsOffset: number;
  readonly entityIdsOffset: number;
  readonly lightSlotsOffset: number;
  readonly occluderSlotsOffset: number;
  readonly receiverSlotsOffset: number;
  readonly bankByteLength: number;
}

function computeBankLayout(capacity: number, baseOffset: number): BankLayout {
  let cursor = baseOffset;
  const transformsOffset = cursor;
  cursor += align64(capacity * 64);
  const boundsOffset = cursor;
  cursor += align64(capacity * 16);
  const renderMetaOffset = cursor;
  cursor += align64(capacity * 8);
  const texIndicesOffset = cursor;
  cursor += align64(capacity * 4);
  const primParamsOffset = cursor;
  cursor += align64(capacity * 32);
  const entityIdsOffset = cursor;
  cursor += align64(capacity * 4);
  const lightSlotsOffset = cursor;
  cursor += align64(capacity * 4);
  const occluderSlotsOffset = cursor;
  cursor += align64(capacity * 4);
  const receiverSlotsOffset = cursor;
  cursor += align64(capacity * 4);
  return {
    transformsOffset,
    boundsOffset,
    renderMetaOffset,
    texIndicesOffset,
    primParamsOffset,
    entityIdsOffset,
    lightSlotsOffset,
    occluderSlotsOffset,
    receiverSlotsOffset,
    bankByteLength: cursor - baseOffset,
  };
}

/** Total byte size required for a triple-buffered SharedRenderState SAB of `capacity` entities. */
export function computeSharedRenderStateByteLength(capacity: number): number {
  const safeCap = Math.max(1, capacity | 0);
  const bank0 = computeBankLayout(safeCap, HEADER_TOTAL_BYTES);
  return HEADER_TOTAL_BYTES + bank0.bankByteLength * NUM_BANKS;
}

interface BankViews {
  readonly metaI32: Int32Array;
  readonly metaU32: Uint32Array;
  readonly metaF32: Float32Array;
  readonly transforms: Float32Array;
  readonly bounds: Float32Array;
  readonly renderMeta: Uint32Array;
  readonly texIndices: Uint32Array;
  readonly primParams: Float32Array;
  readonly entityIds: Uint32Array;
  readonly lightSlots: Uint32Array;
  readonly occluderSlots: Uint32Array;
  readonly receiverSlots: Uint32Array;
}

function createBankViews(sab: SharedArrayBuffer, capacity: number, bankIndex: BankIndex): BankViews {
  const metaByteOffset = GLOBAL_HEADER_BYTES + bankIndex * BANK_META_BYTES;
  const bank0 = computeBankLayout(capacity, HEADER_TOTAL_BYTES);
  const base = HEADER_TOTAL_BYTES + bankIndex * bank0.bankByteLength;
  const layout = computeBankLayout(capacity, base);
  return {
    metaI32: new Int32Array(sab, metaByteOffset, BANK_META_BYTES / 4),
    metaU32: new Uint32Array(sab, metaByteOffset, BANK_META_BYTES / 4),
    metaF32: new Float32Array(sab, metaByteOffset, BANK_META_BYTES / 4),
    transforms: new Float32Array(sab, layout.transformsOffset, capacity * 16),
    bounds: new Float32Array(sab, layout.boundsOffset, capacity * 4),
    renderMeta: new Uint32Array(sab, layout.renderMetaOffset, capacity * 2),
    texIndices: new Uint32Array(sab, layout.texIndicesOffset, capacity),
    primParams: new Float32Array(sab, layout.primParamsOffset, capacity * 8),
    entityIds: new Uint32Array(sab, layout.entityIdsOffset, capacity),
    lightSlots: new Uint32Array(sab, layout.lightSlotsOffset, capacity),
    occluderSlots: new Uint32Array(sab, layout.occluderSlotsOffset, capacity),
    receiverSlots: new Uint32Array(sab, layout.receiverSlotsOffset, capacity),
  };
}

function normalizeOptionalU32(raw: number | undefined): number {
  return raw !== undefined && Number.isFinite(raw) ? raw >>> 0 : NaN;
}

/**
 * Encode an optional unsigned 32-bit integer into a SharedArrayBuffer slot,
 * reserving `MISSING_U32_SENTINEL` (`0xFFFFFFFF`) for `undefined`/`NaN`/non-finite.
 * Normalizes signed i32 WASM C-ABI returns via `>>> 0`.
 */
export function encodeOptionalU32(value: number | undefined): number {
  const u = normalizeOptionalU32(value);
  return Number.isNaN(u) ? MISSING_U32_SENTINEL : u;
}

/**
 * Decode an optional unsigned 32-bit integer encoded with `encodeOptionalU32`,
 * interpreting the value unsigned (`>>> 0`) so values >= `0x80000000` are preserved.
 */
export function decodeOptionalU32(raw: number): number {
  const u = raw >>> 0;
  return u === MISSING_U32_SENTINEL ? NaN : u;
}

export interface SharedRenderStateResizeResult {
  readonly resizedSab: SharedArrayBuffer;
  readonly capacity: number;
}

/**
 * Engine-worker producer writing SoA render state into a non-active, non-reader
 * SAB bank directly from WASM linear memory, publishing lock-free via triple
 * buffering + atomic seqlock ordering.
 */
export class SharedRenderStateWriter {
  private capacity!: number;
  private readonly initialCapacity: number;
  private readonly maxEntities: number;
  private header!: Int32Array;
  private banks!: [BankViews, BankViews, BankViews];

  private activeBank: BankIndex = 0;
  private lastCount = 0;
  private bankNeedsFull: [boolean, boolean, boolean] = [true, true, true];
  private curDirtyBuf = EMPTY_U32;
  private bankPendingBufs: [
    Uint32Array<ArrayBuffer>,
    Uint32Array<ArrayBuffer>,
    Uint32Array<ArrayBuffer>,
  ] = [
    EMPTY_U32,
    EMPTY_U32,
    EMPTY_U32,
  ];
  private bankPendingLen: [number, number, number] = [0, 0, 0];
  private bankIdsGen: [number, number, number] = [NaN, NaN, NaN];
  private bankLightingGen: [number, number, number] = [NaN, NaN, NaN];
  private bankLastCount: [number, number, number] = [0, 0, 0];

  constructor(sab: SharedArrayBuffer, capacity: number, maxEntities: number) {
    this.initialCapacity = Math.max(1, capacity | 0);
    this.maxEntities = Math.max(1, maxEntities | 0);
    this.attachBuffer(sab, capacity, false);
  }

  private attachBuffer(sab: SharedArrayBuffer, capacity: number, isResize: boolean): void {
    this.capacity = Math.max(1, capacity | 0);
    this.header = new Int32Array(sab, 0, GLOBAL_HEADER_BYTES / 4);
    Atomics.store(this.header, HDR_ACTIVE_BANK, 0);
    Atomics.store(this.header, HDR_SEQ, 0);
    Atomics.store(this.header, HDR_CAPACITY, this.capacity);
    Atomics.store(this.header, HDR_READER_BANK, NO_READER_BANK);
    Atomics.store(this.header, HDR_FLAGS, 0);
    this.banks = [
      createBankViews(sab, this.capacity, 0),
      createBankViews(sab, this.capacity, 1),
      createBankViews(sab, this.capacity, 2),
    ];
    this.activeBank = 0;
    this.bankNeedsFull = [true, true, true];
    this.bankPendingLen = [0, 0, 0];
    this.bankIdsGen = [NaN, NaN, NaN];
    this.bankLightingGen = [NaN, NaN, NaN];
    this.bankLastCount = [0, 0, 0];
    if (!isResize) {
      this.lastCount = 0;
    }
  }

  private growFor(neededCount: number): SharedRenderStateResizeResult {
    // Signal any stale reader still attached to the previous SAB to wait for the new SAB.
    Atomics.or(this.header, HDR_FLAGS, HDR_FLAG_SUPERSEDED);
    const capCeiling = Math.max(this.maxEntities, neededCount);
    let nextCap = Math.max(this.capacity * 2, 64);
    while (nextCap < neededCount) nextCap *= 2;
    if (nextCap > capCeiling) nextCap = capCeiling;
    const resizedSab = new SharedArrayBuffer(computeSharedRenderStateByteLength(nextCap));
    this.attachBuffer(resizedSab, nextCap, true);
    return { resizedSab, capacity: nextCap };
  }

  /**
   * Release oversized per-bank scratch and, when `capacity` significantly
   * exceeds live WASM entity count (or `aggressive` is true), reallocate a
   * smaller triple-buffered SAB, mark the previous SAB `HDR_FLAG_SUPERSEDED`,
   * and publish the latest WASM snapshot so `HDR_SEQ > 0` immediately.
   */
  compact(
    wasm: WasmEngine,
    tickCount: number,
    aggressive = false,
  ): SharedRenderStateResizeResult | null {
    this.curDirtyBuf = EMPTY_U32;
    for (let b = 0; b < NUM_BANKS; b++) {
      if (this.bankPendingLen[b] === 0 && this.bankPendingBufs[b].length > 0) {
        this.bankPendingBufs[b] = EMPTY_U32;
      }
    }

    const count = wasm.engine_gpu_entity_count() >>> 0;
    const floorCap = Math.min(this.initialCapacity, 64);
    let targetCap = Math.max(floorCap, 1);
    while (targetCap < count) targetCap *= 2;
    const capCeiling = Math.max(this.maxEntities, count);
    if (targetCap > capCeiling) targetCap = capCeiling;

    const shouldShrink =
      targetCap < this.capacity
      && (aggressive || this.capacity >= Math.max(targetCap * 2, count * 4));
    if (!shouldShrink) {
      return null;
    }

    Atomics.or(this.header, HDR_FLAGS, HDR_FLAG_SUPERSEDED);
    const resizedSab = new SharedArrayBuffer(computeSharedRenderStateByteLength(targetCap));
    this.attachBuffer(resizedSab, targetCap, true);
    this.bankPendingBufs = [EMPTY_U32, EMPTY_U32, EMPTY_U32];
    this.writeFromWasm(wasm, 'full', tickCount);
    return { resizedSab, capacity: targetCap };
  }

  private pickNextBank(): BankIndex {
    const rawReader = Atomics.load(this.header, HDR_READER_BANK);
    const readerBank = rawReader >= 0 && rawReader < NUM_BANKS ? rawReader : NO_READER_BANK;
    let candidate = (this.activeBank + 1) % NUM_BANKS;
    if (candidate === readerBank) {
      candidate = (candidate + 1) % NUM_BANKS;
    }
    return candidate as BankIndex;
  }

  private publishBank(back: BankIndex): void {
    this.activeBank = back;
    // Strict publication order: data & HDR_ACTIVE_BANK precede the HDR_SEQ release fence.
    Atomics.store(this.header, HDR_ACTIVE_BANK, back);
    Atomics.add(this.header, HDR_SEQ, 1);
  }

  /**
   * Publish the latest WASM state after `engine_update()` into a non-active,
   * non-reader SAB bank. Returns `{ resizedSab, capacity }` when capacity grew.
   */
  writeFromWasm(
    wasm: WasmEngine,
    kind: WorkerRenderStateKind,
    tickCount: number,
  ): SharedRenderStateResizeResult | null {
    const count = wasm.engine_gpu_entity_count() >>> 0;
    let resized: SharedRenderStateResizeResult | null = null;
    if (count > this.capacity) {
      resized = this.growFor(count);
    }

    const back = this.pickNextBank();
    const dst = this.banks[back];

    const transparentCount = normalizeOptionalU32(wasm.engine_gpu_transparent_count?.());
    const idsGen = normalizeOptionalU32(wasm.engine_gpu_entity_ids_generation?.());
    const hasLighting = typeof wasm.engine_gpu_light_slots_len === 'function';
    const lightingGen = normalizeOptionalU32(wasm.engine_lighting_index_generation?.());

    const metaI32 = dst.metaI32;
    const metaU32 = dst.metaU32;
    const metaF32 = dst.metaF32;
    metaU32[META_ENTITY_COUNT] = count;
    metaU32[META_TICK_COUNT] = tickCount >>> 0;
    metaU32[META_TRANSPARENT_COUNT] = encodeOptionalU32(transparentCount);
    metaU32[META_IDS_GEN] = encodeOptionalU32(idsGen);
    metaU32[META_LIGHTING_GEN] = encodeOptionalU32(lightingGen);
    metaI32[META_LIGHTING_BACKEND] = (wasm.engine_lighting_backend?.() ?? 0) | 0;
    metaI32[META_HAS_LIGHTING] = hasLighting ? 1 : 0;

    metaF32[META_LISTENER_X] = wasm.engine_listener_x();
    metaF32[META_LISTENER_Y] = wasm.engine_listener_y();
    metaF32[META_LISTENER_Z] = wasm.engine_listener_z();
    metaF32[META_AMBIENT_R] = wasm.engine_ambient_r?.() ?? 0;
    metaF32[META_AMBIENT_G] = wasm.engine_ambient_g?.() ?? 0;
    metaF32[META_AMBIENT_B] = wasm.engine_ambient_b?.() ?? 0;
    metaF32[META_AMBIENT_INTENSITY] = wasm.engine_ambient_intensity?.() ?? 1;

    if (count === 0) {
      metaU32[META_LIGHT_SLOTS_LEN] = 0;
      metaU32[META_OCCLUDER_SLOTS_LEN] = 0;
      metaU32[META_RECEIVER_SLOTS_LEN] = 0;
      this.lastCount = 0;
      this.bankNeedsFull = [true, true, true];
      this.bankPendingLen = [0, 0, 0];
      this.bankIdsGen = [NaN, NaN, NaN];
      this.bankLightingGen = [NaN, NaN, NaN];
      this.bankLastCount = [0, 0, 0];

      this.publishBank(back);
      return resized;
    }

    const memBuf = wasm.memory.buffer;
    const resetAllBanks = resized !== null || kind === 'full' || count !== this.lastCount;
    if (resetAllBanks) {
      this.bankNeedsFull = [true, true, true];
      this.bankPendingLen = [0, 0, 0];
    }

    const needFull =
      resetAllBanks ||
      this.bankNeedsFull[back] ||
      this.bankLastCount[back] !== count;

    if (needFull) {
      this.copyFullColumns(wasm, memBuf, dst, count);
      this.bankNeedsFull[back] = false;
      this.bankLastCount[back] = count;
      this.bankPendingLen[back] = 0;
    } else {
      const pendingLen = this.bankPendingLen[back];
      if (pendingLen > 0) {
        this.copyScatterSlots(wasm, memBuf, dst, this.bankPendingBufs[back], pendingLen, count);
        this.bankPendingLen[back] = 0;
      }
    }

    if (kind === 'scatter' && !resetAllBanks) {
      const curDirty = this.readCurrentDirtyIndices(wasm, memBuf, count);
      if (curDirty > 0) {
        if (!needFull) {
          this.copyScatterSlots(wasm, memBuf, dst, this.curDirtyBuf, curDirty, count);
        }
        for (let b = 0; b < NUM_BANKS; b++) {
          if (b !== back) {
            this.appendPendingDirty(b as BankIndex, this.curDirtyBuf, curDirty, count);
          }
        }
      }
    }

    // Sync entityIds if this bank's generation lags.
    if (Number.isNaN(idsGen) || this.bankIdsGen[back] !== idsGen || needFull) {
      const idsPtr = wasm.engine_gpu_entity_ids_ptr() >>> 0;
      const idsLen = Math.min(count, wasm.engine_gpu_entity_ids_len() >>> 0);
      if (idsPtr && idsLen > 0) {
        dst.entityIds.subarray(0, idsLen).set(new Uint32Array(memBuf, idsPtr, idsLen));
      }
      this.bankIdsGen[back] = idsGen;
    }

    // Sync lighting slot indices if enabled and this bank's generation lags.
    if (hasLighting) {
      const needLightCopy =
        needFull ||
        Number.isNaN(lightingGen) ||
        this.bankLightingGen[back] !== lightingGen;
      const lLen = Math.min(this.capacity, (wasm.engine_gpu_light_slots_len?.() ?? 0) >>> 0);
      const oLen = Math.min(this.capacity, (wasm.engine_gpu_occluder_slots_len?.() ?? 0) >>> 0);
      const rLen = Math.min(this.capacity, (wasm.engine_gpu_receiver_slots_len?.() ?? 0) >>> 0);
      metaU32[META_LIGHT_SLOTS_LEN] = lLen;
      metaU32[META_OCCLUDER_SLOTS_LEN] = oLen;
      metaU32[META_RECEIVER_SLOTS_LEN] = rLen;
      if (needLightCopy) {
        const lPtr = (wasm.engine_gpu_light_slots_ptr?.() ?? 0) >>> 0;
        const oPtr = (wasm.engine_gpu_occluder_slots_ptr?.() ?? 0) >>> 0;
        const rPtr = (wasm.engine_gpu_receiver_slots_ptr?.() ?? 0) >>> 0;
        if (lPtr && lLen > 0) dst.lightSlots.subarray(0, lLen).set(new Uint32Array(memBuf, lPtr, lLen));
        if (oPtr && oLen > 0) dst.occluderSlots.subarray(0, oLen).set(new Uint32Array(memBuf, oPtr, oLen));
        if (rPtr && rLen > 0) dst.receiverSlots.subarray(0, rLen).set(new Uint32Array(memBuf, rPtr, rLen));
        this.bankLightingGen[back] = lightingGen;
      }
    } else {
      metaU32[META_LIGHT_SLOTS_LEN] = 0;
      metaU32[META_OCCLUDER_SLOTS_LEN] = 0;
      metaU32[META_RECEIVER_SLOTS_LEN] = 0;
    }

    this.lastCount = count;
    this.publishBank(back);
    return resized;
  }

  private copyFullColumns(wasm: WasmEngine, memBuf: ArrayBuffer, dst: BankViews, count: number): void {
    const tPtr = wasm.engine_gpu_transforms_ptr() >>> 0;
    const tLen = Math.min(count * 16, wasm.engine_gpu_transforms_f32_len() >>> 0);
    if (tPtr && tLen > 0) dst.transforms.subarray(0, tLen).set(new Float32Array(memBuf, tPtr, tLen));

    const bPtr = wasm.engine_gpu_bounds_ptr() >>> 0;
    const bLen = Math.min(count * 4, wasm.engine_gpu_bounds_f32_len() >>> 0);
    if (bPtr && bLen > 0) dst.bounds.subarray(0, bLen).set(new Float32Array(memBuf, bPtr, bLen));

    const rmPtr = wasm.engine_gpu_render_meta_ptr() >>> 0;
    const rmLen = Math.min(count * 2, wasm.engine_gpu_render_meta_len() >>> 0);
    if (rmPtr && rmLen > 0) dst.renderMeta.subarray(0, rmLen).set(new Uint32Array(memBuf, rmPtr, rmLen));

    const tiPtr = wasm.engine_gpu_tex_indices_ptr() >>> 0;
    const tiLen = Math.min(count, wasm.engine_gpu_tex_indices_len() >>> 0);
    if (tiPtr && tiLen > 0) dst.texIndices.subarray(0, tiLen).set(new Uint32Array(memBuf, tiPtr, tiLen));

    const ppPtr = wasm.engine_gpu_prim_params_ptr() >>> 0;
    const ppLen = Math.min(count * 8, wasm.engine_gpu_prim_params_f32_len() >>> 0);
    if (ppPtr && ppLen > 0) dst.primParams.subarray(0, ppLen).set(new Float32Array(memBuf, ppPtr, ppLen));
  }

  private readCurrentDirtyIndices(wasm: WasmEngine, memBuf: ArrayBuffer, count: number): number {
    const rawDirty = (wasm.engine_dirty_count?.() ?? 0) >>> 0;
    const ptr = (wasm.engine_staging_indices_ptr?.() ?? 0) >>> 0;
    const maxLen = (wasm.engine_staging_indices_len?.() ?? 0) >>> 0;
    const dc = Math.min(rawDirty, maxLen, count);
    if (dc === 0 || ptr === 0) return 0;
    this.curDirtyBuf = ensureU32Capacity(this.curDirtyBuf, dc, 0);
    this.curDirtyBuf.subarray(0, dc).set(new Uint32Array(memBuf, ptr, dc));
    return dc;
  }

  private appendPendingDirty(bank: BankIndex, src: Uint32Array, len: number, count: number): void {
    if (this.bankNeedsFull[bank] || len === 0) return;
    const curLen = this.bankPendingLen[bank];
    if (curLen + len >= count) {
      // Accumulating >= count scattered slots is slower than a full column memcpy on next visit.
      this.bankNeedsFull[bank] = true;
      this.bankPendingLen[bank] = 0;
      return;
    }
    const needed = curLen + len;
    const buf = ensureU32Capacity(this.bankPendingBufs[bank], needed, curLen);
    this.bankPendingBufs[bank] = buf;
    buf.subarray(curLen, needed).set(src.subarray(0, len));
    this.bankPendingLen[bank] = needed;
  }

  private copyScatterSlots(
    wasm: WasmEngine,
    memBuf: ArrayBuffer,
    dst: BankViews,
    indices: Uint32Array,
    dirtyCount: number,
    count: number,
  ): void {
    const tPtr = wasm.engine_gpu_transforms_ptr() >>> 0;
    const bPtr = wasm.engine_gpu_bounds_ptr() >>> 0;
    const rmPtr = wasm.engine_gpu_render_meta_ptr() >>> 0;
    const tiPtr = wasm.engine_gpu_tex_indices_ptr() >>> 0;
    const ppPtr = wasm.engine_gpu_prim_params_ptr() >>> 0;
    if (!tPtr || !bPtr || !rmPtr || !tiPtr || !ppPtr) return;

    const srcT = new Float32Array(memBuf, tPtr, count * 16);
    const srcB = new Float32Array(memBuf, bPtr, count * 4);
    const srcRm = new Uint32Array(memBuf, rmPtr, count * 2);
    const srcTi = new Uint32Array(memBuf, tiPtr, count);
    const srcPp = new Float32Array(memBuf, ppPtr, count * 8);

    const dstT = dst.transforms;
    const dstB = dst.bounds;
    const dstRm = dst.renderMeta;
    const dstTi = dst.texIndices;
    const dstPp = dst.primParams;

    for (let i = 0; i < dirtyCount; i++) {
      const slot = indices[i] >>> 0;
      if (slot >= count) continue;

      const tOff = slot * 16;
      for (let k = 0; k < 16; k++) dstT[tOff + k] = srcT[tOff + k];

      const bOff = slot * 4;
      dstB[bOff] = srcB[bOff];
      dstB[bOff + 1] = srcB[bOff + 1];
      dstB[bOff + 2] = srcB[bOff + 2];
      dstB[bOff + 3] = srcB[bOff + 3];

      const rmOff = slot * 2;
      dstRm[rmOff] = srcRm[rmOff];
      dstRm[rmOff + 1] = srcRm[rmOff + 1];

      dstTi[slot] = srcTi[slot];

      const ppOff = slot * 8;
      for (let k = 0; k < 8; k++) dstPp[ppOff + k] = srcPp[ppOff + k];
    }
  }
}

/**
 * Main-thread zero-copy consumer of the triple-buffered SharedRenderState SAB.
 * Exposes a standard `GPURenderState` backed by subarray views into the pinned active bank.
 */
export class SharedRenderStateReader {
  private sab!: SharedArrayBuffer;
  private header!: Int32Array;
  private banks!: [BankViews, BankViews, BankViews];
  private cachedSeq = -1;
  private cachedDebugLines: Float32Array | null = null;
  private cachedState: GPURenderState | null = null;

  constructor(sab: SharedArrayBuffer, capacity: number) {
    this.attach(sab, capacity);
  }

  get buffer(): SharedArrayBuffer {
    return this.sab;
  }

  get superseded(): boolean {
    return (Atomics.load(this.header, HDR_FLAGS) & HDR_FLAG_SUPERSEDED) !== 0;
  }

  attach(sab: SharedArrayBuffer, capacity: number): void {
    const safeCap = Math.max(1, capacity | 0);
    if (this.header && this.sab !== sab) {
      Atomics.store(this.header, HDR_READER_BANK, NO_READER_BANK);
    }
    this.sab = sab;
    this.header = new Int32Array(sab, 0, GLOBAL_HEADER_BYTES / 4);
    this.banks = [
      createBankViews(sab, safeCap, 0),
      createBankViews(sab, safeCap, 1),
      createBankViews(sab, safeCap, 2),
    ];
    this.cachedSeq = -1;
    this.cachedDebugLines = null;
    this.cachedState = null;
  }

  reset(): void {
    this.invalidateCacheAndUnpin();
  }

  private invalidateCacheAndUnpin(): void {
    this.cachedSeq = -1;
    this.cachedDebugLines = null;
    this.cachedState = null;
    if (this.header) {
      Atomics.store(this.header, HDR_READER_BANK, NO_READER_BANK);
    }
  }

  read(physicsDebugLines: Float32Array | null = null): GPURenderState | null {
    for (let attempt = 0; attempt < MAX_READ_ATTEMPTS; attempt++) {
      if (this.superseded) {
        this.invalidateCacheAndUnpin();
        return null;
      }

      const seq1 = Atomics.load(this.header, HDR_SEQ);
      if (seq1 === 0) return null;
      if (this.cachedState && this.cachedSeq === seq1 && this.cachedDebugLines === physicsDebugLines) {
        return this.cachedState;
      }

      const rawBank = Atomics.load(this.header, HDR_ACTIVE_BANK);
      if (rawBank < 0 || rawBank >= NUM_BANKS) continue;
      const bankIdx = rawBank as BankIndex;

      // Pin active bank before re-reading HDR_SEQ (Dekker-style fence against writer wrap-around).
      Atomics.store(this.header, HDR_READER_BANK, bankIdx);

      if (this.superseded) {
        this.invalidateCacheAndUnpin();
        return null;
      }
      const seq2 = Atomics.load(this.header, HDR_SEQ);
      if (seq1 !== seq2) continue;

      const bank = this.banks[bankIdx];
      const metaI32 = bank.metaI32;
      const metaU32 = bank.metaU32;
      const metaF32 = bank.metaF32;

      const entityCount = metaU32[META_ENTITY_COUNT];
      const tickCount = metaU32[META_TICK_COUNT];
      const transparentCount = decodeOptionalU32(metaU32[META_TRANSPARENT_COUNT]);
      const entityIdsGeneration = decodeOptionalU32(metaU32[META_IDS_GEN]);
      const lightingIndexGeneration = decodeOptionalU32(metaU32[META_LIGHTING_GEN]);
      const lightingBackend = metaI32[META_LIGHTING_BACKEND] | 0;
      const hasLighting = metaI32[META_HAS_LIGHTING] === 1;

      const lightSlotsLen = metaU32[META_LIGHT_SLOTS_LEN];
      const occluderSlotsLen = metaU32[META_OCCLUDER_SLOTS_LEN];
      const receiverSlotsLen = metaU32[META_RECEIVER_SLOTS_LEN];

      const state: GPURenderState = {
        entityCount,
        transforms: entityCount > 0 ? bank.transforms.subarray(0, entityCount * 16) : EMPTY_F32,
        bounds: entityCount > 0 ? bank.bounds.subarray(0, entityCount * 4) : EMPTY_F32,
        renderMeta: entityCount > 0 ? bank.renderMeta.subarray(0, entityCount * 2) : EMPTY_U32,
        texIndices: entityCount > 0 ? bank.texIndices.subarray(0, entityCount) : EMPTY_U32,
        primParams: entityCount > 0 ? bank.primParams.subarray(0, entityCount * 8) : EMPTY_F32,
        entityIds: entityCount > 0 ? bank.entityIds.subarray(0, entityCount) : EMPTY_U32,
        listenerX: metaF32[META_LISTENER_X],
        listenerY: metaF32[META_LISTENER_Y],
        listenerZ: metaF32[META_LISTENER_Z],
        tickCount,
        dirtyCount: 0,
        dirtyRatio: 0,
        stagingData: null,
        dirtyIndices: null,
        physicsDebugLines,
        ambientR: metaF32[META_AMBIENT_R],
        ambientG: metaF32[META_AMBIENT_G],
        ambientB: metaF32[META_AMBIENT_B],
        ambientIntensity: metaF32[META_AMBIENT_INTENSITY],
        lightingBackend,
        transparentCount,
        entityIdsGeneration,
        lightingIndexGeneration,
        ...(hasLighting
          ? {
              lightSlots: lightSlotsLen > 0 ? bank.lightSlots.subarray(0, lightSlotsLen) : EMPTY_U32,
              occluderSlots: occluderSlotsLen > 0 ? bank.occluderSlots.subarray(0, occluderSlotsLen) : EMPTY_U32,
              receiverSlots: receiverSlotsLen > 0 ? bank.receiverSlots.subarray(0, receiverSlotsLen) : EMPTY_U32,
            }
          : {}),
      };

      this.cachedSeq = seq2;
      this.cachedDebugLines = physicsDebugLines;
      this.cachedState = state;
      return state;
    }

    this.invalidateCacheAndUnpin();
    return null;
  }
}
