export interface ImmediateTransformOptions {
  x?: number;
  y?: number;
  z?: number | null;
  rotZ?: number;
  rotation?: readonly [number, number, number, number];
  scaleX?: number;
  scaleY?: number;
  scaleZ?: number;
  /** Optional engine tickCount at which this override expires automatically. */
  expiresAtTick?: number;
}

export interface ImmediateOverrideRecord {
  entityId: number;
  hasPos: boolean;
  x: number;
  y: number;
  z: number | null;
  hasRot2D: boolean;
  rotZ: number;
  hasRotQuat: boolean;
  qx: number;
  qy: number;
  qz: number;
  qw: number;
  hasScale: boolean;
  scaleX: number;
  scaleY: number;
  scaleZ: number;
  expiresAtTick?: number;
}

const UNPARENT = 0xFFFFFFFF;
const EMPTY_U32 = new Uint32Array(0);

function nextSlotCap(current: number, needed: number): number {
  let cap = current > 0 ? current : 16;
  while (cap < needed) cap *= 2;
  return cap;
}

/** Multiply two column-major 4x4 matrices `a * b` into `out[outOff..outOff+16]`. */
function mulMat4(
  a: Float32Array,
  aOff: number,
  b: Float32Array,
  bOff: number,
  out: Float32Array,
  outOff: number,
): void {
  const a00 = a[aOff + 0], a10 = a[aOff + 1], a20 = a[aOff + 2], a30 = a[aOff + 3];
  const a01 = a[aOff + 4], a11 = a[aOff + 5], a21 = a[aOff + 6], a31 = a[aOff + 7];
  const a02 = a[aOff + 8], a12 = a[aOff + 9], a22 = a[aOff + 10], a32 = a[aOff + 11];
  const a03 = a[aOff + 12], a13 = a[aOff + 13], a23 = a[aOff + 14], a33 = a[aOff + 15];

  for (let col = 0; col < 4; col++) {
    const b0 = b[bOff + col * 4 + 0];
    const b1 = b[bOff + col * 4 + 1];
    const b2 = b[bOff + col * 4 + 2];
    const b3 = b[bOff + col * 4 + 3];
    out[outOff + col * 4 + 0] = a00 * b0 + a01 * b1 + a02 * b2 + a03 * b3;
    out[outOff + col * 4 + 1] = a10 * b0 + a11 * b1 + a12 * b2 + a13 * b3;
    out[outOff + col * 4 + 2] = a20 * b0 + a21 * b1 + a22 * b2 + a23 * b3;
    out[outOff + col * 4 + 3] = a30 * b0 + a31 * b1 + a32 * b2 + a33 * b3;
  }
}

/** Invert column-major affine 4x4 `m` into `out[0..16]`; returns false if singular. */
function invertAffine4(m: Float32Array, mOff: number, out: Float32Array): boolean {
  const m00 = m[mOff + 0], m10 = m[mOff + 1], m20 = m[mOff + 2];
  const m01 = m[mOff + 4], m11 = m[mOff + 5], m21 = m[mOff + 6];
  const m02 = m[mOff + 8], m12 = m[mOff + 9], m22 = m[mOff + 10];
  const m03 = m[mOff + 12], m13 = m[mOff + 13], m23 = m[mOff + 14];

  const c00 = m11 * m22 - m12 * m21;
  const c01 = m12 * m20 - m10 * m22;
  const c02 = m10 * m21 - m11 * m20;
  const det = m00 * c00 + m01 * c01 + m02 * c02;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return false;
  const invDet = 1.0 / det;

  const i00 = c00 * invDet;
  const i01 = (m02 * m21 - m01 * m22) * invDet;
  const i02 = (m01 * m12 - m02 * m11) * invDet;

  const i10 = c01 * invDet;
  const i11 = (m00 * m22 - m02 * m20) * invDet;
  const i12 = (m02 * m10 - m00 * m12) * invDet;

  const i20 = c02 * invDet;
  const i21 = (m01 * m20 - m00 * m21) * invDet;
  const i22 = (m00 * m11 - m01 * m10) * invDet;

  out[0] = i00; out[1] = i10; out[2] = i20; out[3] = 0;
  out[4] = i01; out[5] = i11; out[6] = i21; out[7] = 0;
  out[8] = i02; out[9] = i12; out[10] = i22; out[11] = 0;
  out[12] = -(i00 * m03 + i01 * m13 + i02 * m23);
  out[13] = -(i10 * m03 + i11 * m13 + i12 * m23);
  out[14] = -(i20 * m03 + i21 * m13 + i22 * m23);
  out[15] = 1;
  return true;
}

/**
 * Maintains shadow transform overrides for immediate-mode 2.0 rendering.
 *
 * Supports position, rotation (2D angle or quaternion), scale, parent->descendant
 * transform delta propagation, O(K) cached entityId->slot lookup, tick-based
 * auto-expiry, and deduplicated targeted GPU scatter slot collection.
 */
export class ImmediateState {
  private readonly overrides = new Map<number, ImmediateOverrideRecord>();
  private readonly parentOf = new Map<number, number>();
  private readonly childrenOf = new Map<number, Set<number>>();

  // O(K) entityId -> slot cache tied to entityIdsGeneration
  private readonly idToSlot = new Map<number, number>();
  private cachedGeneration = NaN;
  private cachedEntityCount = -1;

  // Non-destructive capture/restore state (grow-only, zero steady-state alloc)
  private savedIdx = new Uint32Array(0);
  private savedTransforms = new Float32Array(0);
  private savedBounds = new Float32Array(0);
  private savedCount = 0;
  private readonly patchedSlotSet = new Set<number>();

  // Targeted extra scatter slot tracking (active frame + previous frame for expiry restore)
  private curPatchedSlots = new Uint32Array(0);
  private curPatchedCount = 0;
  private prevPatchedSlots = new Uint32Array(0);
  private prevPatchedCount = 0;
  private unionScatterBuf = new Uint32Array(0);
  private readonly unionSeenSet = new Set<number>();

  // Scratch matrices for parent->child affine delta propagation
  private readonly _oldParentMat = new Float32Array(16);
  private readonly _invOldParent = new Float32Array(16);
  private readonly _deltaMat = new Float32Array(16);
  private readonly _childTmp = new Float32Array(16);
  private readonly _bfsQueue: number[] = [];

  private _version = 0;

  /** Monotonic version incremented whenever immediate overrides mutate. */
  get version(): number { return this._version; }

  /** Number of active entity overrides. */
  get count(): number { return this.overrides.size; }

  /** Snapshot current overrides as serializable records for Mode A worker sync. */
  entries(): ImmediateOverrideRecord[] {
    const out: ImmediateOverrideRecord[] = [];
    for (const rec of this.overrides.values()) {
      out.push({ ...rec });
    }
    return out;
  }

  /** Whether the given entity has a shadow override. */
  has(entityId: number): boolean { return this.overrides.has(entityId); }

  /** Legacy position getter: `[x, y, z | null]` if entity has an override. */
  get(entityId: number): [number, number, number | null] | undefined {
    const rec = this.overrides.get(entityId);
    if (!rec || !rec.hasPos) return undefined;
    return [rec.x, rec.y, rec.z];
  }

  /** Full override record getter. */
  getTransform(entityId: number): ImmediateOverrideRecord | undefined {
    return this.overrides.get(entityId);
  }

  /**
   * Set a shadow position override for an entity. `z = null` leaves the engine's
   * computed z untouched (2D entities).
   */
  set(entityId: number, x: number, y: number, z: number | null, expiresAtTick?: number): void {
    const existing = this.overrides.get(entityId);
    if (existing) {
      existing.hasPos = true;
      existing.x = x;
      existing.y = y;
      existing.z = z;
      if (expiresAtTick !== undefined) existing.expiresAtTick = expiresAtTick;
    } else {
      this.overrides.set(entityId, {
        entityId,
        hasPos: true,
        x,
        y,
        z,
        hasRot2D: false,
        rotZ: 0,
        hasRotQuat: false,
        qx: 0,
        qy: 0,
        qz: 0,
        qw: 1,
        hasScale: false,
        scaleX: 1,
        scaleY: 1,
        scaleZ: 1,
        ...(expiresAtTick !== undefined ? { expiresAtTick } : {}),
      });
    }
    this._version++;
  }

  /** Set full/partial transform override (position, rotation, scale, optional expiry tick). */
  setTransform(entityId: number, opts: ImmediateTransformOptions): void {
    let rec = this.overrides.get(entityId);
    if (!rec) {
      rec = {
        entityId,
        hasPos: false,
        x: 0,
        y: 0,
        z: null,
        hasRot2D: false,
        rotZ: 0,
        hasRotQuat: false,
        qx: 0,
        qy: 0,
        qz: 0,
        qw: 1,
        hasScale: false,
        scaleX: 1,
        scaleY: 1,
        scaleZ: 1,
      };
      this.overrides.set(entityId, rec);
    }
    if (opts.x !== undefined || opts.y !== undefined || opts.z !== undefined) {
      rec.hasPos = true;
      if (opts.x !== undefined) rec.x = opts.x;
      if (opts.y !== undefined) rec.y = opts.y;
      if (opts.z !== undefined) rec.z = opts.z;
    }
    if (opts.rotZ !== undefined) {
      rec.hasRot2D = true;
      rec.hasRotQuat = false;
      rec.rotZ = opts.rotZ;
    }
    if (opts.rotation !== undefined) {
      rec.hasRotQuat = true;
      rec.hasRot2D = false;
      rec.qx = opts.rotation[0];
      rec.qy = opts.rotation[1];
      rec.qz = opts.rotation[2];
      rec.qw = opts.rotation[3];
    }
    if (opts.scaleX !== undefined || opts.scaleY !== undefined || opts.scaleZ !== undefined) {
      rec.hasScale = true;
      if (opts.scaleX !== undefined) rec.scaleX = opts.scaleX;
      if (opts.scaleY !== undefined) rec.scaleY = opts.scaleY;
      if (opts.scaleZ !== undefined) rec.scaleZ = opts.scaleZ;
    }
    if (opts.expiresAtTick !== undefined) {
      rec.expiresAtTick = opts.expiresAtTick;
    }
    this._version++;
  }

  /** Register or clear a parent link so parent immediate overrides propagate to children. */
  setParent(childId: number, parentId: number): void {
    const prevParent = this.parentOf.get(childId);
    if (prevParent !== undefined) {
      const set = this.childrenOf.get(prevParent);
      set?.delete(childId);
      if (set?.size === 0) this.childrenOf.delete(prevParent);
    }
    if (parentId === UNPARENT || parentId === childId) {
      this.parentOf.delete(childId);
      return;
    }
    this.parentOf.set(childId, parentId);
    let children = this.childrenOf.get(parentId);
    if (!children) {
      children = new Set<number>();
      this.childrenOf.set(parentId, children);
    }
    children.add(childId);
  }

  /** Forget an entity's override and hierarchy links on despawn/release. */
  forgetEntity(entityId: number): void {
    this.clear(entityId);
    this.setParent(entityId, UNPARENT);
    const children = this.childrenOf.get(entityId);
    if (children) {
      for (const childId of children) {
        this.parentOf.delete(childId);
      }
      this.childrenOf.delete(entityId);
    }
  }

  /** Remove overrides whose `expiresAtTick <= currentTick`. Returns removed count. */
  pruneExpired(currentTick: number): number {
    if (this.overrides.size === 0) return 0;
    let removed = 0;
    for (const [id, rec] of this.overrides) {
      if (rec.expiresAtTick !== undefined && currentTick >= rec.expiresAtTick) {
        this.overrides.delete(id);
        removed++;
      }
    }
    if (removed > 0) this._version++;
    return removed;
  }

  /** Remove the shadow override for a single entity. */
  clear(entityId: number): void {
    if (this.overrides.delete(entityId)) this._version++;
  }

  /** Remove all active shadow overrides (preserves hierarchy links unless reset). */
  clearAll(): void {
    if (this.overrides.size > 0) {
      this.overrides.clear();
      this._version++;
    }
  }

  /** Patch the SoA transforms buffer directly (legacy/simple path). */
  patchTransforms(
    transforms: Float32Array,
    entityIds: Uint32Array,
    entityCount: number,
  ): void {
    if (this.overrides.size === 0) return;
    for (let i = 0; i < entityCount; i++) {
      const rec = this.overrides.get(entityIds[i]);
      if (rec) {
        this.applyOverrideToMatrix(transforms, i * 16, rec);
      }
    }
  }

  /** Patch the SoA bounds buffer directly (legacy/simple path). */
  patchBounds(
    bounds: Float32Array,
    entityIds: Uint32Array,
    entityCount: number,
  ): void {
    if (this.overrides.size === 0) return;
    for (let i = 0; i < entityCount; i++) {
      const rec = this.overrides.get(entityIds[i]);
      if (rec && rec.hasPos) {
        const base = i * 4;
        bounds[base] = rec.x;
        bounds[base + 1] = rec.y;
        if (rec.z !== null) bounds[base + 2] = rec.z;
      }
    }
  }

  private ensureSavedCapacity(needed: number): void {
    if (this.savedIdx.length >= needed) return;
    const cap = nextSlotCap(this.savedIdx.length, needed);
    const nextIdx = new Uint32Array(cap);
    const nextT = new Float32Array(cap * 16);
    const nextB = new Float32Array(cap * 4);
    if (this.savedCount > 0) {
      nextIdx.set(this.savedIdx.subarray(0, this.savedCount));
      nextT.set(this.savedTransforms.subarray(0, this.savedCount * 16));
      nextB.set(this.savedBounds.subarray(0, this.savedCount * 4));
    }
    this.savedIdx = nextIdx;
    this.savedTransforms = nextT;
    this.savedBounds = nextB;
  }

  private recordPatchedSlot(
    slot: number,
    transforms: Float32Array,
    bounds: Float32Array,
    recordForScatter: boolean,
  ): void {
    if (!this.patchedSlotSet.has(slot)) {
      this.patchedSlotSet.add(slot);
      const pos = this.savedCount;
      this.ensureSavedCapacity(pos + 1);
      this.savedIdx[pos] = slot;
      const tSrc = slot * 16;
      const tDst = pos * 16;
      for (let j = 0; j < 16; j++) this.savedTransforms[tDst + j] = transforms[tSrc + j];
      const bSrc = slot * 4;
      const bDst = pos * 4;
      for (let j = 0; j < 4; j++) this.savedBounds[bDst + j] = bounds[bSrc + j];
      this.savedCount++;

      if (recordForScatter) {
        if (this.curPatchedSlots.length <= this.curPatchedCount) {
          const nextCap = nextSlotCap(this.curPatchedSlots.length, this.curPatchedCount + 1);
          const nextCur = new Uint32Array(nextCap);
          nextCur.set(this.curPatchedSlots.subarray(0, this.curPatchedCount));
          this.curPatchedSlots = nextCur;
        }
        this.curPatchedSlots[this.curPatchedCount++] = slot;
      }
    }
  }

  private ensureIdToSlotMap(
    entityIds: Uint32Array,
    entityCount: number,
    entityIdsGeneration?: number,
  ): void {
    const validGen = entityIdsGeneration !== undefined && !Number.isNaN(entityIdsGeneration);
    if (
      validGen
      && entityIdsGeneration === this.cachedGeneration
      && entityCount === this.cachedEntityCount
    ) {
      return;
    }
    this.idToSlot.clear();
    for (let i = 0; i < entityCount; i++) {
      this.idToSlot.set(entityIds[i], i);
    }
    this.cachedGeneration = validGen ? entityIdsGeneration : NaN;
    this.cachedEntityCount = validGen ? entityCount : -1;
  }

  private applyOverrideToMatrix(transforms: Float32Array, mOff: number, rec: ImmediateOverrideRecord): void {
    if (rec.hasPos) {
      transforms[mOff + 12] = rec.x;
      transforms[mOff + 13] = rec.y;
      if (rec.z !== null) transforms[mOff + 14] = rec.z;
    }

    if (rec.hasRot2D || rec.hasRotQuat || rec.hasScale) {
      // Extract current column lengths (existing scale) when rotating only, or existing unit axes when scaling only
      const c0x = transforms[mOff + 0], c0y = transforms[mOff + 1], c0z = transforms[mOff + 2];
      const c1x = transforms[mOff + 4], c1y = transforms[mOff + 5], c1z = transforms[mOff + 6];
      const c2x = transforms[mOff + 8], c2y = transforms[mOff + 9], c2z = transforms[mOff + 10];
      const curSx = Math.hypot(c0x, c0y, c0z) || 1;
      const curSy = Math.hypot(c1x, c1y, c1z) || 1;
      const curSz = Math.hypot(c2x, c2y, c2z) || 1;

      const sx = rec.hasScale ? rec.scaleX : curSx;
      const sy = rec.hasScale ? rec.scaleY : curSy;
      const sz = rec.hasScale ? rec.scaleZ : curSz;

      if (rec.hasRot2D) {
        const s = Math.sin(rec.rotZ);
        const c = Math.cos(rec.rotZ);
        transforms[mOff + 0] = sx * c; transforms[mOff + 1] = sx * s; transforms[mOff + 2] = 0;
        transforms[mOff + 4] = -sy * s; transforms[mOff + 5] = sy * c; transforms[mOff + 6] = 0;
        transforms[mOff + 8] = 0; transforms[mOff + 9] = 0; transforms[mOff + 10] = sz;
      } else if (rec.hasRotQuat) {
        const { qx, qy, qz, qw } = rec;
        const x2 = qx + qx, y2 = qy + qy, z2 = qz + qz;
        const xx = qx * x2, xy = qx * y2, xz = qx * z2;
        const yy = qy * y2, yz = qy * z2, zz = qz * z2;
        const wx = qw * x2, wy = qw * y2, wz = qw * z2;
        transforms[mOff + 0] = (1 - (yy + zz)) * sx;
        transforms[mOff + 1] = (xy + wz) * sx;
        transforms[mOff + 2] = (xz - wy) * sx;
        transforms[mOff + 4] = (xy - wz) * sy;
        transforms[mOff + 5] = (1 - (xx + zz)) * sy;
        transforms[mOff + 6] = (yz + wx) * sy;
        transforms[mOff + 8] = (xz + wy) * sz;
        transforms[mOff + 9] = (yz - wx) * sz;
        transforms[mOff + 10] = (1 - (xx + yy)) * sz;
      } else {
        // Scale only: preserve existing normalized axes (fallback to identity axis if degenerate)
        const inv0 = 1 / curSx, inv1 = 1 / curSy, inv2 = 1 / curSz;
        const ux0 = c0x !== 0 || c0y !== 0 || c0z !== 0 ? c0x * inv0 : 1;
        const uy0 = c0x !== 0 || c0y !== 0 || c0z !== 0 ? c0y * inv0 : 0;
        const uz0 = c0x !== 0 || c0y !== 0 || c0z !== 0 ? c0z * inv0 : 0;
        const ux1 = c1x !== 0 || c1y !== 0 || c1z !== 0 ? c1x * inv1 : 0;
        const uy1 = c1x !== 0 || c1y !== 0 || c1z !== 0 ? c1y * inv1 : 1;
        const uz1 = c1x !== 0 || c1y !== 0 || c1z !== 0 ? c1z * inv1 : 0;
        const ux2 = c2x !== 0 || c2y !== 0 || c2z !== 0 ? c2x * inv2 : 0;
        const uy2 = c2x !== 0 || c2y !== 0 || c2z !== 0 ? c2y * inv2 : 0;
        const uz2 = c2x !== 0 || c2y !== 0 || c2z !== 0 ? c2z * inv2 : 1;
        transforms[mOff + 0] = ux0 * sx; transforms[mOff + 1] = uy0 * sx; transforms[mOff + 2] = uz0 * sx;
        transforms[mOff + 4] = ux1 * sy; transforms[mOff + 5] = uy1 * sy; transforms[mOff + 6] = uz1 * sy;
        transforms[mOff + 8] = ux2 * sz; transforms[mOff + 9] = uy2 * sz; transforms[mOff + 10] = uz2 * sz;
      }
    }
  }

  /**
   * Non-destructive immediate override for persistent `RenderStateShadow` buffers:
   * saves original SoA values into a grow-only scratch buffer before patching.
   * Uses `O(K)` cached lookup and propagates parent override deltas to descendants.
   */
  patchAndCapture(
    transforms: Float32Array,
    bounds: Float32Array,
    entityIds: Uint32Array,
    entityCount: number,
    entityIdsGeneration?: number,
    recordForScatter = true,
  ): boolean {
    this.savedCount = 0;
    if (recordForScatter) {
      this.curPatchedCount = 0;
    }
    this.patchedSlotSet.clear();
    if (this.overrides.size === 0 || entityCount <= 0) return false;

    this.ensureIdToSlotMap(entityIds, entityCount, entityIdsGeneration);

    for (const [entityId, rec] of this.overrides) {
      const slot = this.idToSlot.get(entityId);
      if (slot === undefined || slot >= entityCount) continue;

      const tOff = slot * 16;
      const bOff = slot * 4;
      const hasChildren = this.childrenOf.has(entityId);

      // Capture old matrix before mutating if descendants will inherit M_new * inv(M_old)
      if (hasChildren) {
        for (let j = 0; j < 16; j++) this._oldParentMat[j] = transforms[tOff + j];
      }

      this.recordPatchedSlot(slot, transforms, bounds, recordForScatter);
      this.applyOverrideToMatrix(transforms, tOff, rec);
      bounds[bOff] = transforms[tOff + 12];
      bounds[bOff + 1] = transforms[tOff + 13];
      if (!rec.hasPos || rec.z !== null) {
        bounds[bOff + 2] = transforms[tOff + 14];
      }

      if (hasChildren) {
        const invertible = invertAffine4(this._oldParentMat, 0, this._invOldParent);
        if (invertible) {
          mulMat4(transforms, tOff, this._invOldParent, 0, this._deltaMat, 0);
        } else {
          this._deltaMat.fill(0);
          this._deltaMat[0] = 1; this._deltaMat[5] = 1; this._deltaMat[10] = 1; this._deltaMat[15] = 1;
          this._deltaMat[12] = transforms[tOff + 12] - this._oldParentMat[12];
          this._deltaMat[13] = transforms[tOff + 13] - this._oldParentMat[13];
          this._deltaMat[14] = transforms[tOff + 14] - this._oldParentMat[14];
        }

        const q = this._bfsQueue;
        q.length = 0;
        for (const childId of this.childrenOf.get(entityId)!) q.push(childId);
        let qIdx = 0;
        while (qIdx < q.length) {
          const cid = q[qIdx++];
          const cSlot = this.idToSlot.get(cid);
          if (cSlot !== undefined && cSlot < entityCount) {
            this.recordPatchedSlot(cSlot, transforms, bounds, recordForScatter);
            const ctOff = cSlot * 16;
            const cbOff = cSlot * 4;
            mulMat4(this._deltaMat, 0, transforms, ctOff, this._childTmp, 0);
            for (let j = 0; j < 16; j++) transforms[ctOff + j] = this._childTmp[j];
            bounds[cbOff] = transforms[ctOff + 12];
            bounds[cbOff + 1] = transforms[ctOff + 13];
            bounds[cbOff + 2] = transforms[ctOff + 14];
          }
          const grandChildren = this.childrenOf.get(cid);
          if (grandChildren) {
            for (const gid of grandChildren) q.push(gid);
          }
        }
        q.length = 0;
      }
    }

    return this.savedCount > 0;
  }

  /**
   * Collect deduplicated GPU slot indices touched by this frame OR the previous
   * frame (for dirty restore when overrides expire/clear) without forcing full upload (`C1-D6`).
   */
  collectExtraScatterSlots(): Uint32Array {
    if (this.curPatchedCount === 0 && this.prevPatchedCount === 0) {
      return EMPTY_U32;
    }
    this.unionSeenSet.clear();
    const maxNeeded = this.curPatchedCount + this.prevPatchedCount;
    if (this.unionScatterBuf.length < maxNeeded) {
      this.unionScatterBuf = new Uint32Array(nextSlotCap(this.unionScatterBuf.length, maxNeeded));
    }
    let outLen = 0;
    for (let i = 0; i < this.curPatchedCount; i++) {
      const s = this.curPatchedSlots[i];
      if (!this.unionSeenSet.has(s)) {
        this.unionSeenSet.add(s);
        this.unionScatterBuf[outLen++] = s;
      }
    }
    for (let i = 0; i < this.prevPatchedCount; i++) {
      const s = this.prevPatchedSlots[i];
      if (!this.unionSeenSet.has(s)) {
        this.unionSeenSet.add(s);
        this.unionScatterBuf[outLen++] = s;
      }
    }

    // Advance history: prev <- cur, cur <- 0
    if (this.curPatchedCount > 0) {
      if (this.prevPatchedSlots.length < this.curPatchedCount) {
        this.prevPatchedSlots = new Uint32Array(nextSlotCap(this.prevPatchedSlots.length, this.curPatchedCount));
      }
      this.prevPatchedSlots.set(this.curPatchedSlots.subarray(0, this.curPatchedCount));
    }
    this.prevPatchedCount = this.curPatchedCount;
    this.curPatchedCount = 0;

    return this.unionScatterBuf.subarray(0, outLen);
  }

  /** Restore original SoA values captured by `patchAndCapture`. */
  restore(transforms: Float32Array, bounds: Float32Array): void {
    for (let k = this.savedCount - 1; k >= 0; k--) {
      const slot = this.savedIdx[k];
      const tSrc = k * 16;
      const tDst = slot * 16;
      for (let j = 0; j < 16; j++) transforms[tDst + j] = this.savedTransforms[tSrc + j];
      const bSrc = k * 4;
      const bDst = slot * 4;
      for (let j = 0; j < 4; j++) bounds[bDst + j] = this.savedBounds[bSrc + j];
    }
    this.savedCount = 0;
    this.patchedSlotSet.clear();
  }
}
