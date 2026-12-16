/**
 * The `renderState` of a `tick-done` message, at both ends of the wire.
 *
 * The engine worker (Modes A and B) builds it with `captureRenderState`;
 * Mode A's render worker turns the forwarded copy back into a
 * `GPURenderState` with `toGPURenderState`. Both used to be inline literals in
 * the two worker modules, where no test could reach them — and a field one
 * of them forgets still compiles, because the receiving end is untyped
 * (phase 5b §4.2: `transparentCount` and `entityIdsGeneration`).
 */
import { ArrayBufferPool, collectUniqueTransferables } from './buffer-pool';
import { STAGING_STRIDE, type WasmEngine } from './protocol.generated';
import type { GPURenderState } from './worker-bridge';

export type { WasmEngine };

export type WorkerRenderStateKind = 'full' | 'scatter' | 'unchanged';

/** Mutable delta classification state kept per producer (engine worker / Mode C). */
export interface WorkerRenderStateDeltaTracker {
  hasBaseline: boolean;
  lastCount: number;
  lastIdsGen: number;
  lastLightingGen: number;
  reset(): void;
}

export function createWorkerRenderStateDeltaTracker(): WorkerRenderStateDeltaTracker {
  return {
    hasBaseline: false,
    lastCount: 0,
    lastIdsGen: NaN,
    lastLightingGen: NaN,
    reset() {
      this.hasBaseline = false;
      this.lastCount = 0;
      this.lastIdsGen = NaN;
      this.lastLightingGen = NaN;
    },
  };
}

/** `renderState` of a `tick-done` message. */
export interface WorkerRenderState {
  /** Frame transport kind (P6a); absent in legacy test mocks defaults to 'full'. */
  kind?: WorkerRenderStateKind;
  entityCount: number;
  // The SoA columns, as transferable buffers (sent only on 'full' frames).
  transforms?: ArrayBuffer;
  transformsLen?: number;
  bounds?: ArrayBuffer;
  boundsLen?: number;
  renderMeta?: ArrayBuffer;
  renderMetaLen?: number;
  texIndices?: ArrayBuffer;
  texIndicesLen?: number;
  primParams?: ArrayBuffer;
  primParamsLen?: number;
  /** Entity IDs column (sent on baseline and whenever entityIdsGeneration moves). */
  entityIds?: ArrayBuffer;
  entityIdsLen?: number;
  // Scatter delta payload (sent only on 'scatter' frames).
  dirtyCount?: number;
  dirtyRatio?: number;
  stagingData?: ArrayBuffer;
  stagingDataLen?: number;
  dirtyIndices?: ArrayBuffer;
  dirtyIndicesLen?: number;
  listenerX: number;
  listenerY: number;
  listenerZ: number;
  ambientR: number;
  ambientG: number;
  ambientB: number;
  ambientIntensity: number;
  lightingBackend: number;
  /**
   * Phase 5b. NaN when the WASM build lacks the export, never 0: the renderer
   * normalises NaN to "count = entityCount" and "upload every frame".
   */
  transparentCount: number;
  entityIdsGeneration: number;
  hasLightingIndices?: boolean;
  lightingIndicesUpdated?: boolean;
  lightingIndexGeneration?: number;
  lightSlots?: ArrayBuffer;
  lightSlotsLen?: number;
  occluderSlots?: ArrayBuffer;
  occluderSlotsLen?: number;
  receiverSlots?: ArrayBuffer;
  receiverSlotsLen?: number;
  physicsDebugLines?: ArrayBuffer;
  physicsDebugLinesLen?: number;
  /**
   * Never set by the engine worker: `tickCount` travels on the message, and
   * Mode A's bridge forwards only `{ renderState }`, so its render worker reads 0.
   */
  tickCount?: number;
  /** Monotonic ECS tick sequence stamped in Mode A for CameraSyncRing correlation (`C1-D5`). */
  tickSeq?: number;
}

/** Collect unique non-empty transferable `ArrayBuffer`s attached to a `WorkerRenderState`. */
export function collectRecyclableWorkerBuffers(rs: WorkerRenderState): ArrayBuffer[] {
  return collectUniqueTransferables([
    rs.transforms,
    rs.bounds,
    rs.renderMeta,
    rs.texIndices,
    rs.primParams,
    rs.entityIds,
    rs.stagingData,
    rs.dirtyIndices,
    rs.lightSlots,
    rs.occluderSlots,
    rs.receiverSlots,
    rs.physicsDebugLines,
  ]);
}

function copyWasmF32(
  wasmMem: ArrayBuffer,
  ptr: number,
  len: number,
  pool?: ArrayBufferPool,
): { buf: ArrayBuffer; len: number } {
  const out = pool ? pool.acquireFloat32(len) : new Float32Array(len);
  if (ptr && len > 0) {
    out.set(new Float32Array(wasmMem, ptr, len));
  }
  return { buf: out.buffer as ArrayBuffer, len };
}

function copyWasmU32(
  wasmMem: ArrayBuffer,
  ptr: number,
  len: number,
  pool?: ArrayBufferPool,
): { buf: ArrayBuffer; len: number } {
  const out = pool ? pool.acquireUint32(len) : new Uint32Array(len);
  if (ptr && len > 0) {
    out.set(new Uint32Array(wasmMem, ptr, len));
  }
  return { buf: out.buffer as ArrayBuffer, len };
}

/**
 * Copy this frame's render state out of WASM memory into transferable
 * buffers. `transfer` lists the buffers to hand to `postMessage` (empty for
 * an empty world or `'unchanged'` frames). Call it after `engine_update`:
 * the pointers are valid for that frame only.
 */
export function captureRenderState(
  wasm: WasmEngine,
  pool?: ArrayBufferPool,
  tracker?: WorkerRenderStateDeltaTracker,
  scatterThreshold = 0.3,
): {
  renderState: WorkerRenderState;
  transfer: ArrayBuffer[];
} {
  const count = wasm.engine_gpu_entity_count();
  const hasLightingIndices = typeof wasm.engine_gpu_light_slots_len === 'function';
  const scalars = {
    listenerX: wasm.engine_listener_x(),
    listenerY: wasm.engine_listener_y(),
    listenerZ: wasm.engine_listener_z(),
    ambientR: wasm.engine_ambient_r?.() ?? 0,
    ambientG: wasm.engine_ambient_g?.() ?? 0,
    ambientB: wasm.engine_ambient_b?.() ?? 0,
    ambientIntensity: wasm.engine_ambient_intensity?.() ?? 1,
    lightingBackend: wasm.engine_lighting_backend?.() ?? 0,
    transparentCount: wasm.engine_gpu_transparent_count?.() ?? NaN,
    entityIdsGeneration: wasm.engine_gpu_entity_ids_generation?.() ?? NaN,
    hasLightingIndices,
    lightingIndexGeneration: wasm.engine_lighting_index_generation?.() ?? NaN,
  };
  if (count === 0) {
    tracker?.reset();
    return {
      renderState: {
        kind: 'full',
        entityCount: 0,
        ...(hasLightingIndices ? { lightingIndicesUpdated: true } : {}),
        ...scalars,
      },
      transfer: [],
    };
  }

  const memBuf = wasm.memory.buffer;
  const dirtyCount = (wasm.engine_dirty_count?.() ?? 0) >>> 0;
  const dirtyRatio = wasm.engine_dirty_ratio?.() ?? 0;
  const stagingPtr = (wasm.engine_staging_ptr?.() ?? 0) >>> 0;
  const stagingLen = (wasm.engine_staging_u32_len?.() ?? 0) >>> 0;
  const indicesPtr = (wasm.engine_staging_indices_ptr?.() ?? 0) >>> 0;
  const indicesLen = (wasm.engine_staging_indices_len?.() ?? 0) >>> 0;

  let kind: WorkerRenderStateKind = 'full';
  if (tracker) {
    const canTryScatter =
      tracker.hasBaseline
      && tracker.lastCount > 0
      && dirtyCount > 0
      && dirtyRatio <= scatterThreshold
      && stagingPtr !== 0
      && indicesPtr !== 0
      && stagingLen >= dirtyCount * STAGING_STRIDE
      && indicesLen >= dirtyCount;
    const canTryUnchanged =
      tracker.hasBaseline
      && tracker.lastCount > 0
      && dirtyCount === 0
      && count <= tracker.lastCount;
    if (canTryScatter) {
      kind = 'scatter';
    } else if (canTryUnchanged) {
      kind = 'unchanged';
    }
  }

  const sendIds =
    !tracker
    || kind === 'full'
    || Number.isNaN(scalars.entityIdsGeneration)
    || scalars.entityIdsGeneration !== tracker.lastIdsGen
    || count !== tracker.lastCount;

  const sendLighting =
    hasLightingIndices
    && (
      !tracker
      || kind === 'full'
      || Number.isNaN(scalars.lightingIndexGeneration)
      || scalars.lightingIndexGeneration !== tracker.lastLightingGen
      || count !== tracker.lastCount
    );

  const renderState: WorkerRenderState = {
    kind,
    entityCount: count,
    ...scalars,
    ...(hasLightingIndices ? { lightingIndicesUpdated: sendLighting } : {}),
  };

  if (kind === 'full') {
    const t = copyWasmF32(
      memBuf,
      wasm.engine_gpu_transforms_ptr() >>> 0,
      wasm.engine_gpu_transforms_f32_len() >>> 0,
      pool,
    );
    const b = copyWasmF32(
      memBuf,
      wasm.engine_gpu_bounds_ptr() >>> 0,
      wasm.engine_gpu_bounds_f32_len() >>> 0,
      pool,
    );
    const m = copyWasmU32(
      memBuf,
      wasm.engine_gpu_render_meta_ptr() >>> 0,
      wasm.engine_gpu_render_meta_len() >>> 0,
      pool,
    );
    const tex = copyWasmU32(
      memBuf,
      wasm.engine_gpu_tex_indices_ptr() >>> 0,
      wasm.engine_gpu_tex_indices_len() >>> 0,
      pool,
    );
    const pp = copyWasmF32(
      memBuf,
      wasm.engine_gpu_prim_params_ptr() >>> 0,
      wasm.engine_gpu_prim_params_f32_len() >>> 0,
      pool,
    );
    renderState.transforms = t.buf;
    renderState.transformsLen = t.len;
    renderState.bounds = b.buf;
    renderState.boundsLen = b.len;
    renderState.renderMeta = m.buf;
    renderState.renderMetaLen = m.len;
    renderState.texIndices = tex.buf;
    renderState.texIndicesLen = tex.len;
    renderState.primParams = pp.buf;
    renderState.primParamsLen = pp.len;
  } else if (kind === 'scatter') {
    const st = copyWasmU32(memBuf, stagingPtr, dirtyCount * STAGING_STRIDE, pool);
    const di = copyWasmU32(memBuf, indicesPtr, dirtyCount, pool);
    renderState.dirtyCount = dirtyCount;
    renderState.dirtyRatio = dirtyRatio;
    renderState.stagingData = st.buf;
    renderState.stagingDataLen = st.len;
    renderState.dirtyIndices = di.buf;
    renderState.dirtyIndicesLen = di.len;
  }

  if (sendIds) {
    const eid = copyWasmU32(
      memBuf,
      wasm.engine_gpu_entity_ids_ptr() >>> 0,
      wasm.engine_gpu_entity_ids_len() >>> 0,
      pool,
    );
    renderState.entityIds = eid.buf;
    renderState.entityIdsLen = eid.len;
  }

  if (sendLighting) {
    const readU32Slice = (
      ptrFn: (() => number) | undefined,
      lenFn: (() => number) | undefined,
    ): { buf: ArrayBuffer; len: number } | undefined => {
      if (!ptrFn || !lenFn) return undefined;
      const len = lenFn() >>> 0;
      if (len === 0) return undefined;
      return copyWasmU32(memBuf, ptrFn() >>> 0, len, pool);
    };
    const ls = readU32Slice(wasm.engine_gpu_light_slots_ptr, wasm.engine_gpu_light_slots_len);
    const os = readU32Slice(wasm.engine_gpu_occluder_slots_ptr, wasm.engine_gpu_occluder_slots_len);
    const rcv = readU32Slice(wasm.engine_gpu_receiver_slots_ptr, wasm.engine_gpu_receiver_slots_len);
    if (ls) {
      renderState.lightSlots = ls.buf;
      renderState.lightSlotsLen = ls.len;
    }
    if (os) {
      renderState.occluderSlots = os.buf;
      renderState.occluderSlotsLen = os.len;
    }
    if (rcv) {
      renderState.receiverSlots = rcv.buf;
      renderState.receiverSlotsLen = rcv.len;
    }
  }

  // Physics debug lines (physics-debug builds only, empty when disabled)
  const dbgLen = (wasm.engine_physics_debug_f32_len?.() ?? 0) >>> 0;
  if (dbgLen > 0) {
    const dbgPtr = wasm.engine_physics_debug_ptr!() >>> 0;
    const dbg = copyWasmF32(memBuf, dbgPtr, dbgLen, pool);
    renderState.physicsDebugLines = dbg.buf;
    renderState.physicsDebugLinesLen = dbg.len;
  }

  if (tracker) {
    tracker.hasBaseline = true;
    tracker.lastCount = count;
    tracker.lastIdsGen = scalars.entityIdsGeneration;
    tracker.lastLightingGen = scalars.lightingIndexGeneration;
  }

  const transfer = tracker
    ? collectRecyclableWorkerBuffers(renderState)
    : (() => {
        const list: ArrayBuffer[] = [
          renderState.transforms!,
          renderState.bounds!,
          renderState.renderMeta!,
          renderState.texIndices!,
          renderState.primParams!,
          renderState.entityIds!,
        ];
        if (renderState.lightSlots) list.push(renderState.lightSlots);
        if (renderState.occluderSlots) list.push(renderState.occluderSlots);
        if (renderState.receiverSlots) list.push(renderState.receiverSlots);
        if (renderState.physicsDebugLines) list.push(renderState.physicsDebugLines);
        return list;
      })();
  return { renderState, transfer };
}

const EMPTY_F32 = new Float32Array(0);
const EMPTY_U32 = new Uint32Array(0);

function sliceF32(buf: ArrayBuffer | undefined, len: number | undefined): Float32Array {
  if (!buf || buf.byteLength === 0) return EMPTY_F32;
  const maxElems = buf.byteLength >>> 2;
  const actual = len !== undefined ? Math.min(maxElems, len) : maxElems;
  return new Float32Array(buf, 0, actual);
}

function sliceU32(buf: ArrayBuffer | undefined, len: number | undefined): Uint32Array {
  if (!buf || buf.byteLength === 0) return EMPTY_U32;
  const maxElems = buf.byteLength >>> 2;
  const actual = len !== undefined ? Math.min(maxElems, len) : maxElems;
  return new Uint32Array(buf, 0, actual);
}

/**
 * Mode A's render worker fallback: turns a standalone full `WorkerRenderState`
 * into a `GPURenderState` using logical slice lengths for pooled buffers.
 */
export function toGPURenderState(rs: WorkerRenderState): GPURenderState {
  const hasLighting = rs.hasLightingIndices === true;
  return {
    entityCount: rs.entityCount,
    transforms: sliceF32(rs.transforms, rs.transformsLen),
    bounds: sliceF32(rs.bounds, rs.boundsLen),
    renderMeta: sliceU32(rs.renderMeta, rs.renderMetaLen),
    texIndices: sliceU32(rs.texIndices, rs.texIndicesLen),
    primParams: sliceF32(rs.primParams, rs.primParamsLen),
    entityIds: sliceU32(rs.entityIds, rs.entityIdsLen),
    listenerX: rs.listenerX ?? 0,
    listenerY: rs.listenerY ?? 0,
    listenerZ: rs.listenerZ ?? 0,
    ambientR: rs.ambientR ?? 0,
    ambientG: rs.ambientG ?? 0,
    ambientB: rs.ambientB ?? 0,
    ambientIntensity: rs.ambientIntensity ?? 1,
    lightingBackend: rs.lightingBackend ?? 0,
    // The stored state came through an untyped port: `?? NaN`, never `?? 0`.
    transparentCount: rs.transparentCount ?? NaN,
    entityIdsGeneration: rs.entityIdsGeneration ?? NaN,
    lightingIndexGeneration: rs.lightingIndexGeneration ?? NaN,
    ...(hasLighting ? {
      lightSlots: sliceU32(rs.lightSlots, rs.lightSlotsLen),
      occluderSlots: sliceU32(rs.occluderSlots, rs.occluderSlotsLen),
      receiverSlots: sliceU32(rs.receiverSlots, rs.receiverSlotsLen),
    } : {}),
    tickCount: rs.tickCount ?? 0,
    dirtyCount: 0,
    dirtyRatio: 0,
    stagingData: null,
    dirtyIndices: null,
  };
}
