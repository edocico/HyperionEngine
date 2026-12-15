/**
 * Maintains shadow position overrides for immediate-mode rendering.
 *
 * When a user drags an entity, the new position is sent through the ring buffer
 * (which incurs a 1-frame delay through WASM) AND stored here as a shadow override.
 * Before GPU upload, `patchTransforms()` writes these shadow positions directly into
 * the SoA transforms buffer, providing zero-latency visual feedback.
 */
export class ImmediateState {
  /** z `null`: patch x and y only, keep the z the engine computed (2D entities). */
  private readonly overrides = new Map<number, [number, number, number | null]>();
  private readonly saved: Array<{
    idx: number;
    tx: number;
    ty: number;
    tz: number;
    bx: number;
    by: number;
    bz: number;
  }> = [];
  private savedCount = 0;
  private _version = 0;

  /** Monotonic version incremented whenever immediate overrides mutate. */
  get version(): number { return this._version; }

  /** Number of active position overrides. */
  get count(): number { return this.overrides.size; }

  /** Snapshot current overrides as `[entityId, x, y, z]` tuples for Mode A worker sync. */
  entries(): Array<readonly [number, number, number, number | null]> {
    const out: Array<readonly [number, number, number, number | null]> = [];
    for (const [id, [x, y, z]] of this.overrides) {
      out.push([id, x, y, z]);
    }
    return out;
  }

  /** Whether the given entity has a shadow position override. */
  has(entityId: number): boolean { return this.overrides.has(entityId); }

  /** Get the shadow position for an entity, or undefined if none. */
  get(entityId: number): [number, number, number | null] | undefined {
    return this.overrides.get(entityId);
  }

  /**
   * Set a shadow position override for an entity. `z = null` leaves the z of
   * the row as the engine computed it: a 2D entity's is -depth, its parent's
   * depth composed in, which the handle does not know.
   */
  set(entityId: number, x: number, y: number, z: number | null): void {
    this.overrides.set(entityId, [x, y, z]);
    this._version++;
  }

  /** Remove the shadow position override for a single entity. */
  clear(entityId: number): void {
    if (this.overrides.delete(entityId)) this._version++;
  }

  /** Remove all shadow position overrides. */
  clearAll(): void {
    if (this.overrides.size > 0) {
      this.overrides.clear();
      this._version++;
    }
  }

  /**
   * Patch the SoA transforms buffer with immediate-mode overrides.
   *
   * For each overridden entity, finds its SoA index via entityIds lookup
   * and writes the shadow position into transform matrix column 3
   * (offsets 12, 13, 14 for x, y, z in column-major mat4x4).
   */
  patchTransforms(
    transforms: Float32Array,
    entityIds: Uint32Array,
    entityCount: number,
  ): void {
    if (this.overrides.size === 0) return;
    for (let i = 0; i < entityCount; i++) {
      const pos = this.overrides.get(entityIds[i]);
      if (pos) {
        const base = i * 16;
        transforms[base + 12] = pos[0];
        transforms[base + 13] = pos[1];
        if (pos[2] !== null) transforms[base + 14] = pos[2];
      }
    }
  }

  /**
   * Patch the SoA bounds buffer with immediate-mode overrides.
   *
   * For each overridden entity, finds its SoA index via entityIds lookup
   * and writes the shadow position into bounds xyz (offsets 0, 1, 2
   * in the 4-float-per-entity layout). Radius (offset 3) is NOT patched.
   */
  patchBounds(
    bounds: Float32Array,
    entityIds: Uint32Array,
    entityCount: number,
  ): void {
    if (this.overrides.size === 0) return;
    for (let i = 0; i < entityCount; i++) {
      const pos = this.overrides.get(entityIds[i]);
      if (pos) {
        const base = i * 4; // bounds layout: [x, y, z, radius]
        bounds[base]     = pos[0]; // x
        bounds[base + 1] = pos[1]; // y
        if (pos[2] !== null) bounds[base + 2] = pos[2]; // z
        // bounds[base + 3] = radius — intentionally NOT patched
      }
    }
  }

  /**
   * Non-destructive immediate override for persistent `RenderStateShadow` buffers:
   * saves original SoA values into a grow-only scratch array before patching.
   * Returns `true` when at least one live entity was patched.
   */
  patchAndCapture(
    transforms: Float32Array,
    bounds: Float32Array,
    entityIds: Uint32Array,
    entityCount: number,
  ): boolean {
    this.savedCount = 0;
    if (this.overrides.size === 0 || entityCount <= 0) return false;
    for (let i = 0; i < entityCount; i++) {
      const pos = this.overrides.get(entityIds[i]);
      if (!pos) continue;
      const tBase = i * 16;
      const bBase = i * 4;
      let rec = this.saved[this.savedCount];
      if (!rec) {
        rec = { idx: i, tx: 0, ty: 0, tz: 0, bx: 0, by: 0, bz: 0 };
        this.saved.push(rec);
      }
      rec.idx = i;
      rec.tx = transforms[tBase + 12];
      rec.ty = transforms[tBase + 13];
      rec.tz = transforms[tBase + 14];
      rec.bx = bounds[bBase];
      rec.by = bounds[bBase + 1];
      rec.bz = bounds[bBase + 2];
      this.savedCount++;

      transforms[tBase + 12] = pos[0];
      transforms[tBase + 13] = pos[1];
      bounds[bBase] = pos[0];
      bounds[bBase + 1] = pos[1];
      if (pos[2] !== null) {
        transforms[tBase + 14] = pos[2];
        bounds[bBase + 2] = pos[2];
      }
    }
    return this.savedCount > 0;
  }

  /** Restore original SoA values captured by `patchAndCapture`. */
  restore(transforms: Float32Array, bounds: Float32Array): void {
    for (let k = this.savedCount - 1; k >= 0; k--) {
      const rec = this.saved[k];
      const tBase = rec.idx * 16;
      const bBase = rec.idx * 4;
      transforms[tBase + 12] = rec.tx;
      transforms[tBase + 13] = rec.ty;
      transforms[tBase + 14] = rec.tz;
      bounds[bBase] = rec.bx;
      bounds[bBase + 1] = rec.by;
      bounds[bBase + 2] = rec.bz;
    }
    this.savedCount = 0;
  }
}
