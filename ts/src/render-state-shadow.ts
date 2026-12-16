import { STAGING_STRIDE } from './protocol.generated';
import type { GPURenderState, GpuUploadPlan } from './worker-bridge';
import type { WorkerRenderState } from './worker-render-state';

const EMPTY_F32 = new Float32Array(0);
const EMPTY_U32 = new Uint32Array(0);
const NO_UPLOAD: GpuUploadPlan = {
  mode: 'none',
  dirtyCount: 0,
  dirtyRatio: 0,
  stagingData: null,
  dirtyIndices: null,
};

function nextCap(current: number, needed: number): number {
  let cap = current > 0 ? current : 64;
  while (cap < needed) cap *= 2;
  return cap;
}

/**
 * Persistent grow-only CPU shadow of GPU SoA columns (P6a).
 *
 * Keeps `SystemViews`, picking, `ImmediateState`, particle sync, and
 * `deriveLightGroups` seeing a complete dense SoA view even when the transport
 * only shipped a compact `'scatter'` delta or `'unchanged'` frame.
 *
 * Steady-state scatter and static frames incur **zero** SoA heap allocations.
 */
export class RenderStateShadow {
  private capacity = 0;
  private entityCount = 0;
  private hasBaseline = false;

  // Backing SoA buffers + aliased u32 views for bit-exact scatter copy
  private transformsBuf = EMPTY_F32;
  private transformsBits = EMPTY_U32;
  private boundsBuf = EMPTY_F32;
  private boundsBits = EMPTY_U32;
  private renderMetaBuf = EMPTY_U32;
  private texIndicesBuf = EMPTY_U32;
  private primParamsBuf = EMPTY_F32;
  private primParamsBits = EMPTY_U32;
  private entityIdsBuf = EMPTY_U32;

  // Logical view lengths (supports partial test mocks and pooled backing capacity)
  private viewCount = -1;
  private transformsLen = 0;
  private boundsLen = 0;
  private renderMetaLen = 0;
  private texIndicesLen = 0;
  private primParamsLen = 0;
  private entityIdsLen = 0;
  private transformsView = EMPTY_F32;
  private boundsView = EMPTY_F32;
  private renderMetaView = EMPTY_U32;
  private texIndicesView = EMPTY_U32;
  private primParamsView = EMPTY_F32;
  private entityIdsView = EMPTY_U32;

  // Persistent cached compact lighting indices
  private hasLighting = false;
  private lightSlotsCache = EMPTY_U32;
  private occluderSlotsCache = EMPTY_U32;
  private receiverSlotsCache = EMPTY_U32;
  private debugLinesCache: Float32Array | null = null;

  // Reusable scatter staging buffers for GPU upload
  private pendingStagingBuf = EMPTY_U32;
  private pendingIndicesBuf = EMPTY_U32;
  private pendingSlotPos: Int32Array = new Int32Array(0);
  private pendingDirtyCount = 0;
  private pendingDirtyRatio = 0;
  private gpuNeedsFullUpload = true;

  // Latest scalar state
  private listenerX = 0;
  private listenerY = 0;
  private listenerZ = 0;
  private ambientR = 0;
  private ambientG = 0;
  private ambientB = 0;
  private ambientIntensity = 1;
  private lightingBackend = 0;
  private transparentCount = NaN;
  private entityIdsGeneration = NaN;
  private lightingIndexGeneration = NaN;
  private tickCount = 0;
  private hasFrame = false;

  // Cached output state object (reused on repeated reads when nothing mutated)
  private cachedState: GPURenderState | null = null;
  private readonly consumeUploadFn: (scatterThreshold: number) => GpuUploadPlan;

  constructor() {
    this.consumeUploadFn = (scatterThreshold: number) => this.consumeGpuUpload(scatterThreshold);
  }

  get hasFullBaseline(): boolean {
    return this.hasBaseline;
  }

  get hasReceivedFrame(): boolean {
    return this.hasFrame;
  }

  reset(): void {
    this.entityCount = 0;
    this.hasBaseline = false;
    this.hasFrame = false;
    this.gpuNeedsFullUpload = true;
    this.clearPendingScatter();
    this.hasLighting = false;
    this.debugLinesCache = null;
    this.cachedState = null;
  }

  /**
   * Release excess CPU shadow capacity when `capacity` significantly exceeds
   * live entity count (`>= 4x` or `aggressive`, or when `liveCount === 0`),
   * never shrinking below `this.entityCount`. Returns `true` if reallocated.
   */
  compact(liveCount = this.entityCount, aggressive = false): boolean {
    const needed = Math.max(this.entityCount, Math.max(0, liveCount | 0));
    const minCap = needed === 0 ? 0 : nextCap(0, needed);

    if (this.pendingDirtyCount === 0 && this.pendingIndicesBuf.length > 0) {
      if (minCap === 0 || aggressive || this.pendingIndicesBuf.length >= Math.max(128, needed * 4)) {
        this.pendingStagingBuf = EMPTY_U32;
        this.pendingIndicesBuf = EMPTY_U32;
      }
    }

    if (this.entityCount === 0 && minCap === 0) {
      this.debugLinesCache = null;
      if (this.lightSlotsCache.length === 0) this.lightSlotsCache = EMPTY_U32;
      if (this.occluderSlotsCache.length === 0) this.occluderSlotsCache = EMPTY_U32;
      if (this.receiverSlotsCache.length === 0) this.receiverSlotsCache = EMPTY_U32;
    }

    const shouldShrink = minCap < this.capacity && (
      minCap === 0
      || aggressive
      || this.capacity >= needed * 4
    );
    if (!shouldShrink) {
      return false;
    }

    if (minCap === 0) {
      this.transformsBuf = EMPTY_F32;
      this.transformsBits = EMPTY_U32;
      this.boundsBuf = EMPTY_F32;
      this.boundsBits = EMPTY_U32;
      this.renderMetaBuf = EMPTY_U32;
      this.texIndicesBuf = EMPTY_U32;
      this.primParamsBuf = EMPTY_F32;
      this.primParamsBits = EMPTY_U32;
      this.entityIdsBuf = EMPTY_U32;
      this.pendingSlotPos = new Int32Array(0);
      this.pendingDirtyCount = 0;
      this.pendingDirtyRatio = 0;
      this.transformsLen = 0;
      this.boundsLen = 0;
      this.renderMetaLen = 0;
      this.texIndicesLen = 0;
      this.primParamsLen = 0;
      this.entityIdsLen = 0;
      this.capacity = 0;
      this.hasBaseline = false;
      this.viewCount = -1;
      this.cachedState = null;
      return true;
    }

    const copyColF32 = (oldArr: Float32Array, stride: number, len: number): Float32Array<ArrayBuffer> => {
      const next = new Float32Array(minCap * stride);
      if (len > 0) next.set(oldArr.subarray(0, len));
      return next;
    };
    const copyColU32 = (oldArr: Uint32Array, stride: number, len: number): Uint32Array<ArrayBuffer> => {
      const next = new Uint32Array(minCap * stride);
      if (len > 0) next.set(oldArr.subarray(0, len));
      return next;
    };

    this.transformsLen = Math.min(this.transformsLen, this.entityCount * 16);
    this.boundsLen = Math.min(this.boundsLen, this.entityCount * 4);
    this.renderMetaLen = Math.min(this.renderMetaLen, this.entityCount * 2);
    this.texIndicesLen = Math.min(this.texIndicesLen, this.entityCount);
    this.primParamsLen = Math.min(this.primParamsLen, this.entityCount * 8);
    this.entityIdsLen = Math.min(this.entityIdsLen, this.entityCount);

    this.transformsBuf = copyColF32(this.transformsBuf, 16, this.transformsLen);
    this.transformsBits = new Uint32Array(this.transformsBuf.buffer);
    this.boundsBuf = copyColF32(this.boundsBuf, 4, this.boundsLen);
    this.boundsBits = new Uint32Array(this.boundsBuf.buffer);
    this.renderMetaBuf = copyColU32(this.renderMetaBuf, 2, this.renderMetaLen);
    this.texIndicesBuf = copyColU32(this.texIndicesBuf, 1, this.texIndicesLen);
    this.primParamsBuf = copyColF32(this.primParamsBuf, 8, this.primParamsLen);
    this.primParamsBits = new Uint32Array(this.primParamsBuf.buffer);
    this.entityIdsBuf = copyColU32(this.entityIdsBuf, 1, this.entityIdsLen);

    this.capacity = minCap;
    if (this.pendingSlotPos.length > minCap) {
      const shrunk = new Int32Array(minCap);
      shrunk.set(this.pendingSlotPos.subarray(0, minCap));
      this.pendingSlotPos = shrunk;
    }
    this.viewCount = -1;
    this.cachedState = null;
    return true;
  }

  /** Apply an incoming `WorkerRenderState` (full, scatter delta, or unchanged). */
  applyWorkerState(rs: WorkerRenderState, tickCount = rs.tickCount ?? 0): void {
    this.hasFrame = true;
    this.cachedState = null;
    this.copyScalars(
      rs.listenerX ?? 0,
      rs.listenerY ?? 0,
      rs.listenerZ ?? 0,
      rs.ambientR ?? 0,
      rs.ambientG ?? 0,
      rs.ambientB ?? 0,
      rs.ambientIntensity ?? 1,
      rs.lightingBackend ?? 0,
      rs.transparentCount ?? NaN,
      rs.entityIdsGeneration ?? NaN,
      rs.lightingIndexGeneration ?? NaN,
      tickCount,
    );

    const count = Math.max(0, rs.entityCount | 0);
    const kind = rs.kind ?? 'full';

    if (count === 0) {
      this.entityCount = 0;
      this.hasBaseline = false;
      this.viewCount = -1;
      this.transformsLen = 0;
      this.boundsLen = 0;
      this.renderMetaLen = 0;
      this.texIndicesLen = 0;
      this.primParamsLen = 0;
      this.entityIdsLen = 0;
      this.clearPendingScatter();
      this.gpuNeedsFullUpload = false;
      this.debugLinesCache = null;
      this.updateLightingFromWorker(rs);
      return;
    }

    const canScatter = kind === 'scatter' && this.hasBaseline;
    const canUnchanged = kind === 'unchanged' && this.hasBaseline && count <= this.capacity;

    if (canScatter) {
      this.ensureCapacity(count, true);
      this.entityCount = count;
      this.setStandardLogicalLengths(count);
      this.copyWorkerIdsAndLighting(rs, count);
      const rawDirty = rs.dirtyCount ?? 0;
      const dirtyRatio = rs.dirtyRatio ?? 0;
      if (rawDirty > 0 && rs.stagingData && rs.dirtyIndices) {
        const stMax = Math.min(rs.stagingDataLen ?? (rs.stagingData.byteLength >>> 2), rs.stagingData.byteLength >>> 2);
        const ixMax = Math.min(rs.dirtyIndicesLen ?? (rs.dirtyIndices.byteLength >>> 2), rs.dirtyIndices.byteLength >>> 2);
        const dc = Math.min(rawDirty, ixMax, Math.floor(stMax / STAGING_STRIDE));
        if (dc > 0) {
          const staging = new Uint32Array(rs.stagingData, 0, dc * STAGING_STRIDE);
          const indices = new Uint32Array(rs.dirtyIndices, 0, dc);
          this.applyScatterSlices(staging, indices, dc, dirtyRatio);
        }
      }
      this.copyWorkerDebugLines(rs);
      return;
    }

    if (canUnchanged) {
      this.entityCount = count;
      this.copyWorkerIdsAndLighting(rs, count);
      this.copyWorkerDebugLines(rs);
      return;
    }

    // Full sync (or promoted fallback if scatter arrived without a baseline)
    this.ensureCapacity(count, false);
    this.entityCount = count;
    const copyColF32 = (dst: Float32Array, buf: ArrayBuffer | undefined, optLen: number | undefined, maxLen: number): number => {
      if (!buf || buf.byteLength === 0) return 0;
      const actual = Math.min(maxLen, optLen ?? (buf.byteLength >>> 2), buf.byteLength >>> 2);
      if (actual > 0) dst.set(new Float32Array(buf, 0, actual));
      return actual;
    };
    const copyColU32 = (dst: Uint32Array, buf: ArrayBuffer | undefined, optLen: number | undefined, maxLen: number): number => {
      if (!buf || buf.byteLength === 0) return 0;
      const actual = Math.min(maxLen, optLen ?? (buf.byteLength >>> 2), buf.byteLength >>> 2);
      if (actual > 0) dst.set(new Uint32Array(buf, 0, actual));
      return actual;
    };
    this.transformsLen = copyColF32(this.transformsBuf, rs.transforms, rs.transformsLen, count * 16);
    this.boundsLen = copyColF32(this.boundsBuf, rs.bounds, rs.boundsLen, count * 4);
    this.renderMetaLen = copyColU32(this.renderMetaBuf, rs.renderMeta, rs.renderMetaLen, count * 2);
    this.texIndicesLen = copyColU32(this.texIndicesBuf, rs.texIndices, rs.texIndicesLen, count);
    this.primParamsLen = copyColF32(this.primParamsBuf, rs.primParams, rs.primParamsLen, count * 8);
    this.entityIdsLen = Math.min(this.entityIdsLen, count);
    this.copyWorkerIdsAndLighting(rs, count);
    this.copyWorkerDebugLines(rs);
    this.viewCount = -1;

    this.hasBaseline = true;
    this.gpuNeedsFullUpload = true;
    this.clearPendingScatter();
  }

  /** Direct WASM -> CPU shadow update for Mode C (full copy, reusing buffers). */
  applyFullFromWasm(
    memBuf: ArrayBuffer,
    count: number,
    tPtr: number,
    bPtr: number,
    mPtr: number,
    texPtr: number,
    ppPtr: number,
    eidPtr: number,
    updateIds: boolean,
    scalars: {
      listenerX: number; listenerY: number; listenerZ: number;
      ambientR: number; ambientG: number; ambientB: number;
      ambientIntensity: number; lightingBackend: number;
      transparentCount: number; entityIdsGeneration: number;
      lightingIndexGeneration: number; tickCount: number;
    },
    lighting?: {
      hasLighting: boolean;
      updateLighting: boolean;
      lightPtr: number; lightLen: number;
      occluderPtr: number; occluderLen: number;
      receiverPtr: number; receiverLen: number;
    },
    debugPtr = 0,
    debugLen = 0,
  ): void {
    this.hasFrame = true;
    this.cachedState = null;
    this.copyScalars(
      scalars.listenerX, scalars.listenerY, scalars.listenerZ,
      scalars.ambientR, scalars.ambientG, scalars.ambientB,
      scalars.ambientIntensity, scalars.lightingBackend,
      scalars.transparentCount, scalars.entityIdsGeneration,
      scalars.lightingIndexGeneration, scalars.tickCount,
    );

    if (count === 0) {
      this.entityCount = 0;
      this.hasBaseline = false;
      this.viewCount = -1;
      this.transformsLen = 0;
      this.boundsLen = 0;
      this.renderMetaLen = 0;
      this.texIndicesLen = 0;
      this.primParamsLen = 0;
      this.entityIdsLen = 0;
      this.gpuNeedsFullUpload = false;
      this.clearPendingScatter();
      this.debugLinesCache = null;
      if (lighting) this.copyWasmLighting(memBuf, lighting);
      return;
    }

    this.ensureCapacity(count, false);
    this.entityCount = count;
    this.setStandardLogicalLengths(count);
    if (tPtr) this.transformsBuf.set(new Float32Array(memBuf, tPtr, count * 16));
    if (bPtr) this.boundsBuf.set(new Float32Array(memBuf, bPtr, count * 4));
    if (mPtr) this.renderMetaBuf.set(new Uint32Array(memBuf, mPtr, count * 2));
    if (texPtr) this.texIndicesBuf.set(new Uint32Array(memBuf, texPtr, count));
    if (ppPtr) this.primParamsBuf.set(new Float32Array(memBuf, ppPtr, count * 8));
    if (updateIds && eidPtr) this.entityIdsBuf.set(new Uint32Array(memBuf, eidPtr, count));
    if (lighting) this.copyWasmLighting(memBuf, lighting);
    this.copyWasmDebugLines(memBuf, debugPtr, debugLen);
    this.viewCount = -1;

    this.hasBaseline = true;
    this.gpuNeedsFullUpload = true;
    this.clearPendingScatter();
  }

  /** Direct WASM -> CPU shadow update for Mode C scatter frame (zero full-SoA copy). */
  applyScatterFromWasm(
    memBuf: ArrayBuffer,
    count: number,
    dirtyCount: number,
    dirtyRatio: number,
    stagingPtr: number,
    indicesPtr: number,
    eidPtr: number,
    updateIds: boolean,
    scalars: {
      listenerX: number; listenerY: number; listenerZ: number;
      ambientR: number; ambientG: number; ambientB: number;
      ambientIntensity: number; lightingBackend: number;
      transparentCount: number; entityIdsGeneration: number;
      lightingIndexGeneration: number; tickCount: number;
    },
    lighting?: {
      hasLighting: boolean;
      updateLighting: boolean;
      lightPtr: number; lightLen: number;
      occluderPtr: number; occluderLen: number;
      receiverPtr: number; receiverLen: number;
    },
    debugPtr = 0,
    debugLen = 0,
  ): void {
    this.hasFrame = true;
    this.cachedState = null;
    this.copyScalars(
      scalars.listenerX, scalars.listenerY, scalars.listenerZ,
      scalars.ambientR, scalars.ambientG, scalars.ambientB,
      scalars.ambientIntensity, scalars.lightingBackend,
      scalars.transparentCount, scalars.entityIdsGeneration,
      scalars.lightingIndexGeneration, scalars.tickCount,
    );
    if (count > 0) this.ensureCapacity(count, true);
    this.entityCount = count;
    this.setStandardLogicalLengths(count);
    if (updateIds && eidPtr && count > 0) {
      this.entityIdsBuf.set(new Uint32Array(memBuf, eidPtr, count));
    }
    if (lighting) this.copyWasmLighting(memBuf, lighting);
    if (dirtyCount > 0 && stagingPtr && indicesPtr) {
      const stagingView = new Uint32Array(memBuf, stagingPtr, dirtyCount * STAGING_STRIDE);
      const indicesView = new Uint32Array(memBuf, indicesPtr, dirtyCount);
      this.applyScatterSlices(stagingView, indicesView, dirtyCount, dirtyRatio);
    }
    this.copyWasmDebugLines(memBuf, debugPtr, debugLen);
    this.viewCount = -1;
  }

  /** Direct WASM -> CPU shadow update when dirtyCount === 0 (zero SoA copies). */
  applyUnchangedFromWasm(
    memBuf: ArrayBuffer,
    count: number,
    eidPtr: number,
    updateIds: boolean,
    scalars: {
      listenerX: number; listenerY: number; listenerZ: number;
      ambientR: number; ambientG: number; ambientB: number;
      ambientIntensity: number; lightingBackend: number;
      transparentCount: number; entityIdsGeneration: number;
      lightingIndexGeneration: number; tickCount: number;
    },
    lighting?: {
      hasLighting: boolean;
      updateLighting: boolean;
      lightPtr: number; lightLen: number;
      occluderPtr: number; occluderLen: number;
      receiverPtr: number; receiverLen: number;
    },
    debugPtr = 0,
    debugLen = 0,
  ): void {
    this.hasFrame = true;
    this.cachedState = null;
    this.copyScalars(
      scalars.listenerX, scalars.listenerY, scalars.listenerZ,
      scalars.ambientR, scalars.ambientG, scalars.ambientB,
      scalars.ambientIntensity, scalars.lightingBackend,
      scalars.transparentCount, scalars.entityIdsGeneration,
      scalars.lightingIndexGeneration, scalars.tickCount,
    );
    this.entityCount = count;
    this.entityIdsLen = Math.min(this.entityIdsLen, count);
    if (updateIds && eidPtr && count > 0) {
      this.ensureCapacity(count, true);
      this.entityIdsBuf.set(new Uint32Array(memBuf, eidPtr, count));
      this.entityIdsLen = count;
    }
    if (lighting) this.copyWasmLighting(memBuf, lighting);
    this.copyWasmDebugLines(memBuf, debugPtr, debugLen);
    this.viewCount = -1;
  }

  /** Consume pending GPU upload once for the current render frame. */
  consumeGpuUpload(scatterThreshold: number): GpuUploadPlan {
    if (this.entityCount === 0) {
      this.gpuNeedsFullUpload = false;
      this.clearPendingScatter();
      this.cachedState = null;
      return NO_UPLOAD;
    }
    if (this.gpuNeedsFullUpload) {
      this.gpuNeedsFullUpload = false;
      this.clearPendingScatter();
      this.cachedState = null;
      return {
        mode: 'full',
        dirtyCount: 0,
        dirtyRatio: 0,
        stagingData: null,
        dirtyIndices: null,
      };
    }
    if (this.pendingDirtyCount > 0) {
      const dc = this.pendingDirtyCount;
      const dr = this.pendingDirtyRatio;
      this.cachedState = null;
      if (dr <= scatterThreshold) {
        for (let i = 0; i < dc; i++) {
          const slot = this.pendingIndicesBuf[i];
          if (slot < this.pendingSlotPos.length) this.pendingSlotPos[slot] = -1;
        }
        this.pendingDirtyCount = 0;
        this.pendingDirtyRatio = 0;
        return {
          mode: 'scatter',
          dirtyCount: dc,
          dirtyRatio: dr,
          stagingData: this.pendingStagingBuf.subarray(0, dc * STAGING_STRIDE),
          dirtyIndices: this.pendingIndicesBuf.subarray(0, dc),
        };
      }
      this.clearPendingScatter();
      return {
        mode: 'full',
        dirtyCount: 0,
        dirtyRatio: 0,
        stagingData: null,
        dirtyIndices: null,
      };
    }
    return NO_UPLOAD;
  }

  /** Return a `GPURenderState` view over the persistent shadow SoA columns. */
  toGPURenderState(): GPURenderState {
    if (this.cachedState) return this.cachedState;
    this.refreshViews();
    const dc = this.gpuNeedsFullUpload ? 0 : this.pendingDirtyCount;
    const state: GPURenderState = {
      entityCount: this.entityCount,
      transforms: this.transformsView,
      bounds: this.boundsView,
      renderMeta: this.renderMetaView,
      texIndices: this.texIndicesView,
      primParams: this.primParamsView,
      entityIds: this.entityIdsView,
      listenerX: this.listenerX,
      listenerY: this.listenerY,
      listenerZ: this.listenerZ,
      ambientR: this.ambientR,
      ambientG: this.ambientG,
      ambientB: this.ambientB,
      ambientIntensity: this.ambientIntensity,
      lightingBackend: this.lightingBackend,
      transparentCount: this.transparentCount,
      entityIdsGeneration: this.entityIdsGeneration,
      lightingIndexGeneration: this.lightingIndexGeneration,
      ...(this.hasLighting ? {
        lightSlots: this.lightSlotsCache,
        occluderSlots: this.occluderSlotsCache,
        receiverSlots: this.receiverSlotsCache,
      } : {}),
      tickCount: this.tickCount,
      dirtyCount: dc,
      dirtyRatio: dc > 0 ? this.pendingDirtyRatio : 0,
      stagingData: dc > 0 ? this.pendingStagingBuf.subarray(0, dc * STAGING_STRIDE) : null,
      dirtyIndices: dc > 0 ? this.pendingIndicesBuf.subarray(0, dc) : null,
      ...(this.debugLinesCache !== null ? { physicsDebugLines: this.debugLinesCache } : { physicsDebugLines: null }),
      consumeGpuUpload: this.consumeUploadFn,
    };
    this.cachedState = state;
    return state;
  }

  private ensureCapacity(needed: number, preserveExisting: boolean): void {
    if (needed <= this.capacity) return;
    const cap = nextCap(this.capacity, needed);
    const oldCount = preserveExisting ? this.entityCount : 0;

    const alloc = <T extends Float32Array | Uint32Array>(
      ctor: { new(len: number): T },
      oldArr: T,
      stride: number,
    ): T => {
      const next = new ctor(cap * stride);
      if (oldCount > 0) next.set(oldArr.subarray(0, oldCount * stride));
      return next;
    };

    this.transformsBuf = alloc(Float32Array, this.transformsBuf, 16);
    this.transformsBits = new Uint32Array(this.transformsBuf.buffer);
    this.boundsBuf = alloc(Float32Array, this.boundsBuf, 4);
    this.boundsBits = new Uint32Array(this.boundsBuf.buffer);
    this.renderMetaBuf = alloc(Uint32Array, this.renderMetaBuf, 2);
    this.texIndicesBuf = alloc(Uint32Array, this.texIndicesBuf, 1);
    this.primParamsBuf = alloc(Float32Array, this.primParamsBuf, 8);
    this.primParamsBits = new Uint32Array(this.primParamsBuf.buffer);
    this.entityIdsBuf = alloc(Uint32Array, this.entityIdsBuf, 1);

    if (this.pendingSlotPos.length < cap) {
      const nextPos = new Int32Array(cap);
      nextPos.fill(-1);
      if (this.pendingSlotPos.length > 0) {
        nextPos.set(this.pendingSlotPos);
      }
      this.pendingSlotPos = nextPos;
    }

    this.capacity = cap;
    this.viewCount = -1;
  }

  private setStandardLogicalLengths(count: number): void {
    this.transformsLen = count * 16;
    this.boundsLen = count * 4;
    this.renderMetaLen = count * 2;
    this.texIndicesLen = count;
    this.primParamsLen = count * 8;
    this.entityIdsLen = count;
    this.viewCount = -1;
  }

  private refreshViews(): void {
    const n = this.entityCount;
    if (n === this.viewCount) return;
    this.viewCount = n;
    if (n === 0) {
      this.transformsView = EMPTY_F32;
      this.boundsView = EMPTY_F32;
      this.renderMetaView = EMPTY_U32;
      this.texIndicesView = EMPTY_U32;
      this.primParamsView = EMPTY_F32;
      this.entityIdsView = EMPTY_U32;
      return;
    }
    this.transformsView = this.transformsBuf.subarray(0, this.transformsLen);
    this.boundsView = this.boundsBuf.subarray(0, this.boundsLen);
    this.renderMetaView = this.renderMetaBuf.subarray(0, this.renderMetaLen);
    this.texIndicesView = this.texIndicesBuf.subarray(0, this.texIndicesLen);
    this.primParamsView = this.primParamsBuf.subarray(0, this.primParamsLen);
    this.entityIdsView = this.entityIdsBuf.subarray(0, this.entityIdsLen);
  }

  private clearPendingScatter(): void {
    for (let i = 0; i < this.pendingDirtyCount; i++) {
      const slot = this.pendingIndicesBuf[i];
      if (slot < this.pendingSlotPos.length) {
        this.pendingSlotPos[slot] = -1;
      }
    }
    this.pendingDirtyCount = 0;
    this.pendingDirtyRatio = 0;
  }

  private ensurePendingCapacity(dirtyCount: number): void {
    const neededStaging = dirtyCount * STAGING_STRIDE;
    if (this.pendingStagingBuf.length < neededStaging) {
      const nextSt = new Uint32Array(nextCap(this.pendingStagingBuf.length, neededStaging));
      if (this.pendingDirtyCount > 0) {
        nextSt.set(this.pendingStagingBuf.subarray(0, this.pendingDirtyCount * STAGING_STRIDE));
      }
      this.pendingStagingBuf = nextSt;
    }
    if (this.pendingIndicesBuf.length < dirtyCount) {
      const nextIx = new Uint32Array(nextCap(this.pendingIndicesBuf.length, dirtyCount));
      if (this.pendingDirtyCount > 0) {
        nextIx.set(this.pendingIndicesBuf.subarray(0, this.pendingDirtyCount));
      }
      this.pendingIndicesBuf = nextIx;
    }
  }

  private applyScatterSlices(
    staging: Uint32Array,
    indices: Uint32Array,
    dirtyCount: number,
    _dirtyRatio: number,
  ): void {
    // 1. Apply to CPU shadow columns in-place (bit-exact via u32 aliased views)
    const tBits = this.transformsBits;
    const bBits = this.boundsBits;
    const meta = this.renderMetaBuf;
    const tex = this.texIndicesBuf;
    const pBits = this.primParamsBits;
    const maxSlot = this.entityCount;

    for (let i = 0; i < dirtyCount; i++) {
      const dst = indices[i];
      if (dst >= maxSlot) continue;
      const src = i * STAGING_STRIDE;

      const t = dst * 16;
      for (let j = 0; j < 16; j++) tBits[t + j] = staging[src + j];

      const b = dst * 4;
      for (let j = 0; j < 4; j++) bBits[b + j] = staging[src + 16 + j];

      const m = dst * 2;
      meta[m] = staging[src + 20];
      meta[m + 1] = staging[src + 21];

      tex[dst] = staging[src + 22];

      const p = dst * 8;
      for (let j = 0; j < 8; j++) pBits[p + j] = staging[src + 23 + j];
    }

    if (this.gpuNeedsFullUpload) return;

    const wasEmpty = this.pendingDirtyCount === 0;

    // Prune any previously queued slots that fell outside shrunk entityCount.
    let pruneIdx = 0;
    while (pruneIdx < this.pendingDirtyCount) {
      const existingSlot = this.pendingIndicesBuf[pruneIdx];
      if (existingSlot >= maxSlot) {
        if (existingSlot < this.pendingSlotPos.length) {
          this.pendingSlotPos[existingSlot] = -1;
        }
        const last = --this.pendingDirtyCount;
        if (pruneIdx < last) {
          const movedSlot = this.pendingIndicesBuf[last];
          this.pendingIndicesBuf[pruneIdx] = movedSlot;
          this.pendingSlotPos[movedSlot] = pruneIdx;
          const dOff = pruneIdx * STAGING_STRIDE;
          const sOff = last * STAGING_STRIDE;
          for (let w = 0; w < STAGING_STRIDE; w++) {
            this.pendingStagingBuf[dOff + w] = this.pendingStagingBuf[sOff + w];
          }
        }
        continue;
      }
      pruneIdx++;
    }

    // 2. Coalesce into pending scatter list in-place without promoting to full upload (C1.5).
    this.ensurePendingCapacity(this.pendingDirtyCount + dirtyCount);
    for (let i = 0; i < dirtyCount; i++) {
      const dst = indices[i];
      if (dst >= maxSlot) continue;
      let pos = this.pendingSlotPos[dst];
      if (pos < 0) {
        pos = this.pendingDirtyCount++;
        this.pendingIndicesBuf[pos] = dst;
        this.pendingSlotPos[dst] = pos;
      }
      const dOff = pos * STAGING_STRIDE;
      const sOff = i * STAGING_STRIDE;
      for (let w = 0; w < STAGING_STRIDE; w++) {
        this.pendingStagingBuf[dOff + w] = staging[sOff + w];
      }
    }
    this.pendingDirtyRatio = wasEmpty
      ? _dirtyRatio
      : (maxSlot > 0 ? this.pendingDirtyCount / maxSlot : 0);
  }

  private copyWorkerIdsAndLighting(rs: WorkerRenderState, count: number): void {
    if (rs.entityIds && rs.entityIds.byteLength > 0) {
      const actual = Math.min(count, rs.entityIdsLen ?? (rs.entityIds.byteLength >>> 2), rs.entityIds.byteLength >>> 2);
      if (actual > 0) {
        this.entityIdsBuf.set(new Uint32Array(rs.entityIds, 0, actual));
      }
      this.entityIdsLen = actual;
      this.viewCount = -1;
    } else if (this.entityIdsLen > count) {
      this.entityIdsLen = count;
      this.viewCount = -1;
    }
    this.updateLightingFromWorker(rs);
  }

  private updateLightingFromWorker(rs: WorkerRenderState): void {
    if (rs.hasLightingIndices) {
      this.hasLighting = true;
      if (rs.entityCount === 0 || rs.lightingIndicesUpdated !== false) {
        const copySlice = (buf: ArrayBuffer | undefined, optLen: number | undefined): Uint32Array<ArrayBuffer> => {
          if (!buf || buf.byteLength === 0) return EMPTY_U32;
          const actual = Math.min(optLen ?? (buf.byteLength >>> 2), buf.byteLength >>> 2);
          return actual > 0 ? new Uint32Array(new Uint32Array(buf, 0, actual)) : EMPTY_U32;
        };
        this.lightSlotsCache = copySlice(rs.lightSlots, rs.lightSlotsLen);
        this.occluderSlotsCache = copySlice(rs.occluderSlots, rs.occluderSlotsLen);
        this.receiverSlotsCache = copySlice(rs.receiverSlots, rs.receiverSlotsLen);
      }
    }
  }

  private copyWorkerDebugLines(rs: WorkerRenderState): void {
    if (rs.physicsDebugLines && rs.physicsDebugLines.byteLength > 0) {
      const len = rs.physicsDebugLinesLen ?? (rs.physicsDebugLines.byteLength >>> 2);
      if (len > 0) {
        if (!this.debugLinesCache || this.debugLinesCache.length !== len) {
          this.debugLinesCache = new Float32Array(len);
        }
        this.debugLinesCache.set(new Float32Array(rs.physicsDebugLines, 0, len));
        return;
      }
    }
    this.debugLinesCache = null;
  }

  private copyWasmLighting(
    memBuf: ArrayBuffer,
    lighting: {
      hasLighting: boolean;
      updateLighting: boolean;
      lightPtr: number; lightLen: number;
      occluderPtr: number; occluderLen: number;
      receiverPtr: number; receiverLen: number;
    },
  ): void {
    if (!lighting.hasLighting) return;
    this.hasLighting = true;
    if (!lighting.updateLighting) return;
    this.lightSlotsCache = lighting.lightLen > 0 && lighting.lightPtr
      ? new Uint32Array(memBuf, lighting.lightPtr, lighting.lightLen).slice()
      : EMPTY_U32;
    this.occluderSlotsCache = lighting.occluderLen > 0 && lighting.occluderPtr
      ? new Uint32Array(memBuf, lighting.occluderPtr, lighting.occluderLen).slice()
      : EMPTY_U32;
    this.receiverSlotsCache = lighting.receiverLen > 0 && lighting.receiverPtr
      ? new Uint32Array(memBuf, lighting.receiverPtr, lighting.receiverLen).slice()
      : EMPTY_U32;
  }

  private copyWasmDebugLines(memBuf: ArrayBuffer, ptr: number, len: number): void {
    if (len === 0 || !ptr) {
      this.debugLinesCache = null;
      return;
    }
    if (!this.debugLinesCache || this.debugLinesCache.length !== len) {
      this.debugLinesCache = new Float32Array(len);
    }
    this.debugLinesCache.set(new Float32Array(memBuf, ptr, len));
  }

  private copyScalars(
    lx: number, ly: number, lz: number,
    ar: number, ag: number, ab: number, ai: number,
    lb: number, tc: number, eidGen: number, lightGen: number,
    tick: number,
  ): void {
    this.listenerX = lx;
    this.listenerY = ly;
    this.listenerZ = lz;
    this.ambientR = ar;
    this.ambientG = ag;
    this.ambientB = ab;
    this.ambientIntensity = ai;
    this.lightingBackend = lb;
    this.transparentCount = tc;
    this.entityIdsGeneration = eidGen;
    this.lightingIndexGeneration = lightGen;
    this.tickCount = tick;
  }
}
