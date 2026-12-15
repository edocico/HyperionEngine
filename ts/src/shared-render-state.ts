import type { GPURenderState } from './worker-bridge';
import type { WasmEngine } from './protocol.generated';
import type { WorkerRenderStateKind } from './worker-render-state';

const GLOBAL_HEADER_BYTES = 64;
const BANK_META_BYTES = 128;
const HEADER_TOTAL_BYTES = GLOBAL_HEADER_BYTES + BANK_META_BYTES * 2; // 320 B (64-byte aligned)

const HDR_ACTIVE_BANK = 0;
const HDR_SEQ = 1;
const HDR_CAPACITY = 2;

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

/** Total byte size required for a double-buffered SharedRenderState SAB of `capacity` entities. */
export function computeSharedRenderStateByteLength(capacity: number): number {
  const safeCap = Math.max(1, capacity | 0);
  const bank0 = computeBankLayout(safeCap, HEADER_TOTAL_BYTES);
  return HEADER_TOTAL_BYTES + bank0.bankByteLength * 2;
}

interface BankViews {
  readonly metaI32: Int32Array;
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

function createBankViews(sab: SharedArrayBuffer, capacity: number, bankIndex: 0 | 1): BankViews {
  const metaByteOffset = GLOBAL_HEADER_BYTES + bankIndex * BANK_META_BYTES;
  const bank0 = computeBankLayout(capacity, HEADER_TOTAL_BYTES);
  const base = bankIndex === 0 ? HEADER_TOTAL_BYTES : HEADER_TOTAL_BYTES + bank0.bankByteLength;
  const layout = computeBankLayout(capacity, base);
  return {
    metaI32: new Int32Array(sab, metaByteOffset, BANK_META_BYTES / 4),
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

function encodeOptionalU32(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) ? (value >>> 0) | 0 : -1;
}

function decodeOptionalU32(raw: number): number {
  return raw < 0 ? NaN : raw >>> 0;
}

export interface SharedRenderStateResizeResult {
  readonly resizedSab: SharedArrayBuffer;
  readonly capacity: number;
}

/**
 * Engine-worker producer writing SoA render state into the inactive SAB bank
 * directly from WASM linear memory, publishing lock-free for Main Thread reads.
 */
export class SharedRenderStateWriter {
  private capacity!: number;
  private readonly maxEntities: number;
  private header!: Int32Array;
  private banks!: [BankViews, BankViews];

  private activeBank: 0 | 1 = 0;
  private lastCount = 0;
  private otherBankNeedsFull = true;
  private prevDirtyBuf = EMPTY_U32;
  private prevDirtyLen = 0;
  private bankIdsGen: [number, number] = [NaN, NaN];
  private bankLightingGen: [number, number] = [NaN, NaN];
  private bankLastCount: [number, number] = [0, 0];

  constructor(sab: SharedArrayBuffer, capacity: number, maxEntities: number) {
    this.maxEntities = Math.max(1, maxEntities | 0);
    this.attachBuffer(sab, capacity, false);
  }

  private attachBuffer(sab: SharedArrayBuffer, capacity: number, isResize: boolean): void {
    this.capacity = Math.max(1, capacity | 0);
    this.header = new Int32Array(sab, 0, GLOBAL_HEADER_BYTES / 4);
    Atomics.store(this.header, HDR_ACTIVE_BANK, 0);
    Atomics.store(this.header, HDR_SEQ, 0);
    Atomics.store(this.header, HDR_CAPACITY, this.capacity);
    this.banks = [
      createBankViews(sab, this.capacity, 0),
      createBankViews(sab, this.capacity, 1),
    ];
    this.activeBank = 0;
    this.otherBankNeedsFull = true;
    this.prevDirtyLen = 0;
    this.bankIdsGen = [NaN, NaN];
    this.bankLightingGen = [NaN, NaN];
    this.bankLastCount = [0, 0];
    if (!isResize) {
      this.lastCount = 0;
    }
  }

  private growFor(neededCount: number): SharedRenderStateResizeResult {
    const capCeiling = Math.max(this.maxEntities, neededCount);
    let nextCap = Math.max(this.capacity * 2, 64);
    while (nextCap < neededCount) nextCap *= 2;
    if (nextCap > capCeiling) nextCap = capCeiling;
    const resizedSab = new SharedArrayBuffer(computeSharedRenderStateByteLength(nextCap));
    this.attachBuffer(resizedSab, nextCap, true);
    return { resizedSab, capacity: nextCap };
  }

  /**
   * Publish the latest WASM state after `engine_update()` into the inactive
   * SAB bank. Returns `{ resizedSab, capacity }` when capacity grew.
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

    const back: 0 | 1 = (1 - this.activeBank) as 0 | 1;
    const dst = this.banks[back];

    const transparentCount = wasm.engine_gpu_transparent_count?.() ?? NaN;
    const idsGen = wasm.engine_gpu_entity_ids_generation?.() ?? NaN;
    const hasLighting = typeof wasm.engine_gpu_light_slots_len === 'function';
    const lightingGen = wasm.engine_lighting_index_generation?.() ?? NaN;

    const metaI32 = dst.metaI32;
    const metaF32 = dst.metaF32;
    metaI32[META_ENTITY_COUNT] = count | 0;
    metaI32[META_TICK_COUNT] = tickCount | 0;
    metaI32[META_TRANSPARENT_COUNT] = encodeOptionalU32(transparentCount);
    metaI32[META_IDS_GEN] = encodeOptionalU32(idsGen);
    metaI32[META_LIGHTING_GEN] = encodeOptionalU32(lightingGen);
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
      metaI32[META_LIGHT_SLOTS_LEN] = 0;
      metaI32[META_OCCLUDER_SLOTS_LEN] = 0;
      metaI32[META_RECEIVER_SLOTS_LEN] = 0;
      this.lastCount = 0;
      this.otherBankNeedsFull = true;
      this.prevDirtyLen = 0;
      this.bankIdsGen = [NaN, NaN];
      this.bankLightingGen = [NaN, NaN];
      this.bankLastCount = [0, 0];

      this.activeBank = back;
      Atomics.store(this.header, HDR_ACTIVE_BANK, back);
      Atomics.add(this.header, HDR_SEQ, 1);
      return resized;
    }

    const memBuf = wasm.memory.buffer;
    const needFull =
      resized !== null ||
      kind === 'full' ||
      this.otherBankNeedsFull ||
      count !== this.lastCount ||
      this.bankLastCount[back] !== count;

    if (needFull) {
      this.copyFullColumns(wasm, memBuf, dst, count);
      this.bankLastCount[back] = count;
      if (kind === 'full' || count !== this.lastCount || resized !== null) {
        this.otherBankNeedsFull = true;
        this.prevDirtyLen = 0;
      } else {
        // Unchanged/scatter warmed up the second bank: both banks now have valid baselines.
        this.otherBankNeedsFull = false;
        if (kind === 'scatter') {
          this.saveCurrentDirtyIndices(wasm, memBuf, count);
        } else {
          this.prevDirtyLen = 0;
        }
      }
    } else if (kind === 'scatter') {
      if (this.prevDirtyLen > 0) {
        this.copyScatterSlots(wasm, memBuf, dst, this.prevDirtyBuf, this.prevDirtyLen, count);
      }
      const curDirty = this.saveCurrentDirtyIndices(wasm, memBuf, count);
      if (curDirty > 0) {
        this.copyScatterSlots(wasm, memBuf, dst, this.prevDirtyBuf, curDirty, count);
      }
    } else {
      // 'unchanged' with warm second bank: catch up prevDirty if any, otherwise 0 SoA copies.
      if (this.prevDirtyLen > 0) {
        this.copyScatterSlots(wasm, memBuf, dst, this.prevDirtyBuf, this.prevDirtyLen, count);
        this.prevDirtyLen = 0;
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
      metaI32[META_LIGHT_SLOTS_LEN] = lLen | 0;
      metaI32[META_OCCLUDER_SLOTS_LEN] = oLen | 0;
      metaI32[META_RECEIVER_SLOTS_LEN] = rLen | 0;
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
      metaI32[META_LIGHT_SLOTS_LEN] = 0;
      metaI32[META_OCCLUDER_SLOTS_LEN] = 0;
      metaI32[META_RECEIVER_SLOTS_LEN] = 0;
    }

    this.lastCount = count;
    this.activeBank = back;
    Atomics.store(this.header, HDR_ACTIVE_BANK, back);
    Atomics.add(this.header, HDR_SEQ, 1);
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

  private saveCurrentDirtyIndices(wasm: WasmEngine, memBuf: ArrayBuffer, count: number): number {
    const rawDirty = (wasm.engine_dirty_count?.() ?? 0) >>> 0;
    const ptr = (wasm.engine_staging_indices_ptr?.() ?? 0) >>> 0;
    const maxLen = (wasm.engine_staging_indices_len?.() ?? 0) >>> 0;
    const dc = Math.min(rawDirty, maxLen, count);
    if (dc === 0 || ptr === 0) {
      this.prevDirtyLen = 0;
      return 0;
    }
    if (this.prevDirtyBuf.length < dc) {
      let next = Math.max(64, this.prevDirtyBuf.length * 2);
      while (next < dc) next *= 2;
      this.prevDirtyBuf = new Uint32Array(next);
    }
    this.prevDirtyBuf.subarray(0, dc).set(new Uint32Array(memBuf, ptr, dc));
    this.prevDirtyLen = dc;
    return dc;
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
 * Main-thread zero-copy consumer of the double-buffered SharedRenderState SAB.
 * Exposes a standard `GPURenderState` backed by subarray views into the active bank.
 */
export class SharedRenderStateReader {
  private sab!: SharedArrayBuffer;
  private header!: Int32Array;
  private banks!: [BankViews, BankViews];
  private cachedSeq = -1;
  private cachedDebugLines: Float32Array | null = null;
  private cachedState: GPURenderState | null = null;

  constructor(sab: SharedArrayBuffer, capacity: number) {
    this.attach(sab, capacity);
  }

  attach(sab: SharedArrayBuffer, capacity: number): void {
    const safeCap = Math.max(1, capacity | 0);
    this.sab = sab;
    this.header = new Int32Array(sab, 0, GLOBAL_HEADER_BYTES / 4);
    this.banks = [
      createBankViews(sab, safeCap, 0),
      createBankViews(sab, safeCap, 1),
    ];
    this.cachedSeq = -1;
    this.cachedState = null;
  }

  get buffer(): SharedArrayBuffer {
    return this.sab;
  }

  reset(): void {
    this.cachedSeq = -1;
    this.cachedDebugLines = null;
    this.cachedState = null;
  }

  read(physicsDebugLines: Float32Array | null = null): GPURenderState | null {
    const seq = Atomics.load(this.header, HDR_SEQ);
    if (seq === 0) return null;
    if (this.cachedState && this.cachedSeq === seq && this.cachedDebugLines === physicsDebugLines) {
      return this.cachedState;
    }

    const bankIdx = (Atomics.load(this.header, HDR_ACTIVE_BANK) & 1) as 0 | 1;
    const bank = this.banks[bankIdx];
    const metaI32 = bank.metaI32;
    const metaF32 = bank.metaF32;

    const entityCount = metaI32[META_ENTITY_COUNT] >>> 0;
    const tickCount = metaI32[META_TICK_COUNT] >>> 0;
    const transparentCount = decodeOptionalU32(metaI32[META_TRANSPARENT_COUNT]);
    const entityIdsGeneration = decodeOptionalU32(metaI32[META_IDS_GEN]);
    const lightingIndexGeneration = decodeOptionalU32(metaI32[META_LIGHTING_GEN]);
    const lightingBackend = metaI32[META_LIGHTING_BACKEND] | 0;
    const hasLighting = metaI32[META_HAS_LIGHTING] === 1;

    const lightSlotsLen = metaI32[META_LIGHT_SLOTS_LEN] >>> 0;
    const occluderSlotsLen = metaI32[META_OCCLUDER_SLOTS_LEN] >>> 0;
    const receiverSlotsLen = metaI32[META_RECEIVER_SLOTS_LEN] >>> 0;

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

    this.cachedSeq = seq;
    this.cachedDebugLines = physicsDebugLines;
    this.cachedState = state;
    return state;
  }
}
