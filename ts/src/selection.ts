/**
 * Manages the map of selected entity IDs to outline style indices (1..15).
 *
 * Maintains a CPU-side `Map<number, number>` of selected external entity ids,
 * and uploads the selection mask the `OutlinePass` seed stage reads: one u32
 * per GPU SLOT (0 = unselected, 1..15 = outline style index), since
 * selection-seed.wgsl indexes it with `visibleIndices`, which are slots.
 */
export class SelectionManager {
  private selected = new Map<number, number>();
  private dirty = false;
  private lastUploadedGen = -1;
  private lastUploadedCount = -1;
  private readonly maxEntities: number;
  private readonly onChange?: (op: 'select' | 'deselect' | 'clear', entityId?: number, styleIndex?: number) => void;
  /** Scratch mask by slot, reused across frames. */
  private slotMask = new Uint32Array(0);

  constructor(
    maxEntities: number,
    onChange?: (op: 'select' | 'deselect' | 'clear', entityId?: number, styleIndex?: number) => void,
  ) {
    this.maxEntities = maxEntities;
    this.onChange = onChange;
  }

  private static normalizeStyle(styleIndex: number): number {
    if (!Number.isFinite(styleIndex)) return 1;
    return Math.max(1, Math.min(15, Math.floor(styleIndex)));
  }

  /** Mark an entity as selected with an optional style index (1..15, default 1). */
  select(entityId: number, styleIndex = 1): void {
    const s = SelectionManager.normalizeStyle(styleIndex);
    const prev = this.selected.get(entityId);
    if (prev === s) return;
    this.selected.set(entityId, s);
    this.dirty = true;
    this.onChange?.('select', entityId, s);
  }

  /** Remove an entity from the selection set. */
  deselect(entityId: number): void {
    // Only a real change re-uploads the mask: the facade deselects every id it
    // frees, and with outlines on each upload is a full-size mask.
    if (this.selected.delete(entityId)) {
      this.dirty = true;
      this.onChange?.('deselect', entityId);
    }
  }

  /** Toggle an entity's selection state. Returns the new state. */
  toggle(entityId: number, styleIndex = 1): boolean {
    if (this.selected.has(entityId)) {
      this.selected.delete(entityId);
      this.dirty = true;
      this.onChange?.('deselect', entityId);
      return false;
    } else {
      const s = SelectionManager.normalizeStyle(styleIndex);
      this.selected.set(entityId, s);
      this.dirty = true;
      this.onChange?.('select', entityId, s);
      return true;
    }
  }

  /** Return the style index (`1..15`) for a selected entity, or `0` if unselected. */
  getStyle(entityId: number): number {
    return this.selected.get(entityId) ?? 0;
  }

  /** Clear all selections. */
  clear(): void {
    if (this.selected.size === 0) return;
    this.selected.clear();
    this.dirty = true;
    this.onChange?.('clear');
  }

  /** Whether a specific entity is currently selected. */
  isSelected(entityId: number): boolean {
    return this.selected.has(entityId);
  }

  /** The number of currently selected entities. */
  get count(): number {
    return this.selected.size;
  }

  /** Whether any selection has changed since the last upload. */
  get isDirty(): boolean {
    return this.dirty;
  }

  /** Iterator over all currently selected entity IDs. */
  get selectedIds(): IterableIterator<number> {
    return this.selected.keys();
  }

  /** Mark the mask dirty so the next upload refreshes GPU state (e.g. after lazy mask creation). */
  markDirty(): void {
    this.dirty = true;
    this.lastUploadedGen = -1;
    this.lastUploadedCount = -1;
  }

  /**
   * Upload the selection mask: `mask[slot] = styleIndex (1..15)` where the
   * frame's `entityIds[slot]` is selected. Skips both the CPU scan and
   * `writeBuffer` when neither the selection nor `idsGeneration` / `entityCount`
   * changed since the last upload. With nothing selected it clears once, then
   * uploads nothing.
   */
  uploadMask(
    device: GPUDevice,
    buffer: GPUBuffer,
    entityIds?: Uint32Array,
    entityCount = 0,
    idsGeneration = NaN,
  ): void {
    if (this.selected.size === 0) {
      if (!this.dirty) return;
      if (this.slotMask.length < this.maxEntities) this.slotMask = new Uint32Array(this.maxEntities);
      else this.slotMask.fill(0, 0, this.maxEntities);
      device.queue.writeBuffer(buffer, 0, this.slotMask, 0, this.maxEntities);
      this.dirty = false;
      this.lastUploadedGen = idsGeneration;
      this.lastUploadedCount = 0;
      return;
    }
    const count = Math.min(entityCount, this.maxEntities, entityIds?.length ?? 0);
    if (!this.dirty && !Number.isNaN(idsGeneration) && idsGeneration === this.lastUploadedGen && count === this.lastUploadedCount) {
      return;
    }
    if (this.slotMask.length < count) this.slotMask = new Uint32Array(count);
    const mask = this.slotMask;
    for (let slot = 0; slot < count; slot++) {
      mask[slot] = this.selected.get(entityIds![slot]) ?? 0;
    }
    if (count > 0) device.queue.writeBuffer(buffer, 0, mask, 0, count);
    this.dirty = false;
    this.lastUploadedGen = idsGeneration;
    this.lastUploadedCount = count;
  }

  /** Release all internal state. */
  destroy(): void {
    this.selected.clear();
    this.dirty = false;
    this.lastUploadedGen = -1;
    this.lastUploadedCount = -1;
  }
}
