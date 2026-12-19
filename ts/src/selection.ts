/**
 * Manages the map of selected entity IDs to outline style indices (1..15).
 *
 * Maintains a CPU-side `Map<number, number>` of selected external entity ids,
 * and uploads the selection mask the `OutlinePass` seed stage reads: one u32
 * per GPU SLOT (0 = unselected, 1..15 = outline style index), since
 * selection-seed.wgsl indexes it with `visibleIndices`, which are slots.
 */

export interface SelectionChangeEvent {
  readonly added: readonly number[];
  readonly removed: readonly number[];
  readonly selected: readonly number[];
}

export interface SelectionBounds {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly width: number;
  readonly height: number;
  readonly centerX: number;
  readonly centerY: number;
  readonly count: number;
}

export type SelectionChangeCallback = (event: SelectionChangeEvent) => void;
export type SelectionUnsubscribe = () => void;

export class SelectionManager {
  private selected = new Map<number, number>();
  private dirty = false;
  private lastUploadedGen = -1;
  private lastUploadedCount = -1;
  private readonly maxEntities: number;
  private readonly onSync?: (op: 'select' | 'deselect' | 'clear', entityId?: number, styleIndex?: number) => void;
  private readonly changeListeners = new Set<SelectionChangeCallback>();
  /** Scratch mask by slot, reused across frames. */
  private slotMask = new Uint32Array(0);

  constructor(
    maxEntities: number,
    onSync?: (op: 'select' | 'deselect' | 'clear', entityId?: number, styleIndex?: number) => void,
  ) {
    this.maxEntities = maxEntities;
    this.onSync = onSync;
  }

  private static normalizeStyle(styleIndex: number): number {
    if (!Number.isFinite(styleIndex)) return 1;
    return Math.max(1, Math.min(15, Math.floor(styleIndex)));
  }

  /** Subscribe to batched selection changes (`{ added, removed, selected }`). */
  onChange(cb: SelectionChangeCallback): SelectionUnsubscribe {
    this.changeListeners.add(cb);
    return () => {
      this.changeListeners.delete(cb);
    };
  }

  private emitChange(added: number[], removed: number[]): void {
    if (this.changeListeners.size === 0 || (added.length === 0 && removed.length === 0)) return;
    const ev: SelectionChangeEvent = {
      added,
      removed,
      selected: Array.from(this.selected.keys()),
    };
    for (const cb of this.changeListeners) {
      cb(ev);
    }
  }

  /** Mark an entity as selected with an optional style index (1..15, default 1). */
  select(entityId: number, styleIndex = 1): void {
    const s = SelectionManager.normalizeStyle(styleIndex);
    const prev = this.selected.get(entityId);
    if (prev === s) return;
    const wasSelected = prev !== undefined;
    this.selected.set(entityId, s);
    this.dirty = true;
    this.onSync?.('select', entityId, s);
    if (!wasSelected) {
      this.emitChange([entityId], []);
    }
  }

  /** Select multiple entities in one batched notification. */
  selectAll(entityIds: Iterable<number>, styleIndex = 1): void {
    const s = SelectionManager.normalizeStyle(styleIndex);
    const added: number[] = [];
    for (const id of entityIds) {
      const prev = this.selected.get(id);
      if (prev === s) continue;
      if (prev === undefined) added.push(id);
      this.selected.set(id, s);
      this.dirty = true;
      this.onSync?.('select', id, s);
    }
    this.emitChange(added, []);
  }

  /** Replace the entire selection atomically with one batched notification. */
  setSelection(entityIds: Iterable<number>, styleIndex = 1): void {
    const s = SelectionManager.normalizeStyle(styleIndex);
    const nextSet = new Set<number>(entityIds);
    const removed: number[] = [];
    const added: number[] = [];

    for (const id of [...this.selected.keys()]) {
      if (!nextSet.has(id)) {
        this.selected.delete(id);
        removed.push(id);
        this.dirty = true;
        this.onSync?.('deselect', id);
      }
    }
    for (const id of nextSet) {
      const prev = this.selected.get(id);
      if (prev !== s) {
        if (prev === undefined) added.push(id);
        this.selected.set(id, s);
        this.dirty = true;
        this.onSync?.('select', id, s);
      }
    }
    if (added.length > 0 || removed.length > 0) {
      this.emitChange(added, removed);
    }
  }

  /** Remove an entity from the selection set. */
  deselect(entityId: number): void {
    // Only a real change re-uploads the mask: the facade deselects every id it
    // frees, and with outlines on each upload is a full-size mask.
    if (this.selected.delete(entityId)) {
      this.dirty = true;
      this.onSync?.('deselect', entityId);
      this.emitChange([], [entityId]);
    }
  }

  /** Toggle an entity's selection state. Returns the new state. */
  toggle(entityId: number, styleIndex = 1): boolean {
    if (this.selected.has(entityId)) {
      this.selected.delete(entityId);
      this.dirty = true;
      this.onSync?.('deselect', entityId);
      this.emitChange([], [entityId]);
      return false;
    } else {
      const s = SelectionManager.normalizeStyle(styleIndex);
      this.selected.set(entityId, s);
      this.dirty = true;
      this.onSync?.('select', entityId, s);
      this.emitChange([entityId], []);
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
    const removed = Array.from(this.selected.keys());
    this.selected.clear();
    this.dirty = true;
    this.onSync?.('clear');
    this.emitChange([], removed);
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

  /** Compute axis-aligned world-space bounding box of all currently selected live entities. */
  getBounds(
    transforms: Float32Array,
    bounds: Float32Array,
    entityIds: Uint32Array,
    entityCount: number,
  ): SelectionBounds | null {
    if (this.selected.size === 0 || entityCount === 0) return null;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let found = 0;
    const n = Math.min(entityCount, entityIds.length);
    for (let slot = 0; slot < n; slot++) {
      if (!this.selected.has(entityIds[slot])) continue;
      const bb = slot * 4;
      const r = bounds[bb + 3];
      const cx = transforms[slot * 16 + 12];
      const cy = transforms[slot * 16 + 13];
      const half = Number.isFinite(r) && r > 0 && r < 1e15 ? r : 0;
      const x0 = (Number.isFinite(cx) ? cx : bounds[bb]) - half;
      const y0 = (Number.isFinite(cy) ? cy : bounds[bb + 1]) - half;
      const x1 = (Number.isFinite(cx) ? cx : bounds[bb]) + half;
      const y1 = (Number.isFinite(cy) ? cy : bounds[bb + 1]) + half;
      if (x0 < minX) minX = x0;
      if (y0 < minY) minY = y0;
      if (x1 > maxX) maxX = x1;
      if (y1 > maxY) maxY = y1;
      found++;
    }
    if (found === 0) return null;
    const width = maxX - minX;
    const height = maxY - minY;
    return {
      minX,
      minY,
      maxX,
      maxY,
      width,
      height,
      centerX: (minX + maxX) * 0.5,
      centerY: (minY + maxY) * 0.5,
      count: found,
    };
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
    this.changeListeners.clear();
    this.dirty = false;
    this.lastUploadedGen = -1;
    this.lastUploadedCount = -1;
  }
}
