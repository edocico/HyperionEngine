export interface MarqueeRect {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
  readonly worldMinX: number;
  readonly worldMinY: number;
  readonly worldMaxX: number;
  readonly worldMaxY: number;
}

export interface MarqueeOverlayHandleLike {
  readonly id: number;
  position(x: number, y: number): MarqueeOverlayHandleLike;
  scale(sx: number, sy: number): MarqueeOverlayHandleLike;
  depth(d: number): MarqueeOverlayHandleLike;
  tint(r: number, g: number, b: number, a?: number): MarqueeOverlayHandleLike;
  transparent(): MarqueeOverlayHandleLike;
  receivesLight(enabled: boolean): MarqueeOverlayHandleLike;
  pickable(enabled: boolean): MarqueeOverlayHandleLike;
  visible(v: boolean): MarqueeOverlayHandleLike;
  destroy(): void;
}

export interface MarqueeSelectionLike {
  readonly count: number;
  readonly selectedIds: IterableIterator<number>;
  clear(): void;
  select(id: number, styleIndex?: number): void;
  deselect(id: number): void;
  toggle(id: number, styleIndex?: number): boolean;
  setSelection(ids: Iterable<number>, styleIndex?: number): void;
}

export interface MarqueeEngineLike {
  readonly viewportSize: readonly [number, number];
  readonly cam: {
    screenToWorld(sx: number, sy: number, canvasWidth?: number, canvasHeight?: number, targetZ?: number): [number, number, number];
  };
  readonly picking: {
    hitTest(sx: number, sy: number, opts?: { filter?: (id: number) => boolean; layerMask?: number }): number | null;
    queryScreenRect(x0: number, y0: number, x1: number, y1: number, opts?: { filter?: (id: number) => boolean; layerMask?: number; mode?: 'intersects' | 'contains' }): number[];
  };
  readonly selection: MarqueeSelectionLike | null;
  spawn(options?: { mode?: '2d' | '3d' }): MarqueeOverlayHandleLike;
  requestRender?(): void;
}

export interface MarqueeOptions {
  dragThresholdPx?: number;
  styleIndex?: number;
  mode?: 'intersects' | 'contains';
  layerMask?: number;
  renderOverlay?: boolean;
  overlayColor?: readonly [number, number, number, number];
  overlayDepth?: number;
  livePreview?: boolean;
  excludeIds?: Iterable<number>;
  excludePredicate?: (entityId: number) => boolean;
}

export interface MarqueeModifiers {
  shiftKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
}

export type MarqueeChangeListener = (rect: MarqueeRect | null) => void;

export class MarqueeSelectionController {
  private readonly engine: MarqueeEngineLike;
  private readonly dragThresholdPx: number;
  private readonly styleIndex: number;
  private readonly mode: 'intersects' | 'contains';
  private readonly layerMask?: number;
  private readonly livePreview: boolean;
  private readonly excludeIds = new Set<number>();
  private readonly excludePredicate?: (entityId: number) => boolean;
  private readonly overlay: MarqueeOverlayHandleLike | null = null;
  private readonly listeners = new Set<MarqueeChangeListener>();

  private active = false;
  private dragging = false;
  private startX = 0;
  private startY = 0;
  private currentRect: MarqueeRect | null = null;

  constructor(engine: MarqueeEngineLike, options: MarqueeOptions = {}) {
    this.engine = engine;
    this.dragThresholdPx = options.dragThresholdPx ?? 4;
    this.styleIndex = options.styleIndex ?? 1;
    this.mode = options.mode ?? 'intersects';
    this.layerMask = options.layerMask;
    this.livePreview = options.livePreview ?? false;
    this.excludePredicate = options.excludePredicate;

    if (options.excludeIds) {
      for (const id of options.excludeIds) this.excludeIds.add(id);
    }

    if (options.renderOverlay !== false) {
      const col = options.overlayColor ?? [0.22, 0.74, 0.97, 0.16];
      this.overlay = engine.spawn({ mode: '2d' })
        .depth(options.overlayDepth ?? -0.85)
        .tint(col[0], col[1], col[2], col[3])
        .transparent()
        .receivesLight(false)
        .pickable(false)
        .visible(false);
      this.excludeIds.add(this.overlay.id);
    }
  }

  get overlayEntityId(): number | null {
    return this.overlay?.id ?? null;
  }

  get rect(): MarqueeRect | null {
    return this.currentRect;
  }

  get isDragging(): boolean {
    return this.dragging;
  }

  isExcluded(entityId: number): boolean {
    return this.excludeIds.has(entityId) || Boolean(this.excludePredicate?.(entityId));
  }

  addExcludedIds(...ids: number[]): void {
    for (const id of ids) this.excludeIds.add(id);
  }

  removeExcludedIds(...ids: number[]): void {
    for (const id of ids) this.excludeIds.delete(id);
  }

  onMarqueeChange(listener: MarqueeChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitRect(rect: MarqueeRect | null): void {
    this.currentRect = rect;
    for (const cb of this.listeners) cb(rect);
  }

  private makeRect(x0: number, y0: number, x1: number, y1: number): MarqueeRect {
    const left = Math.min(x0, x1);
    const right = Math.max(x0, x1);
    const top = Math.min(y0, y1);
    const bottom = Math.max(y0, y1);
    const p0 = this.engine.cam.screenToWorld(left, top);
    const p1 = this.engine.cam.screenToWorld(right, bottom);
    return {
      x0: left,
      y0: top,
      x1: right,
      y1: bottom,
      worldMinX: Math.min(p0[0], p1[0]),
      worldMinY: Math.min(p0[1], p1[1]),
      worldMaxX: Math.max(p0[0], p1[0]),
      worldMaxY: Math.max(p0[1], p1[1]),
    };
  }

  private updateOverlay(rect: MarqueeRect | null): void {
    if (!this.overlay) return;
    if (!rect) {
      this.overlay.visible(false);
    } else {
      const cx = (rect.worldMinX + rect.worldMaxX) * 0.5;
      const cy = (rect.worldMinY + rect.worldMaxY) * 0.5;
      const w = Math.max(1e-4, rect.worldMaxX - rect.worldMinX);
      const h = Math.max(1e-4, rect.worldMaxY - rect.worldMinY);
      this.overlay.position(cx, cy).scale(w, h).visible(true);
    }
    this.engine.requestRender?.();
  }

  pointerDown(sx: number, sy: number, _mods: MarqueeModifiers = {}): void {
    this.active = true;
    this.dragging = false;
    this.startX = sx;
    this.startY = sy;
  }

  pointerMove(sx: number, sy: number, mods: MarqueeModifiers = {}): void {
    if (!this.active) return;
    if (!this.dragging && Math.hypot(sx - this.startX, sy - this.startY) >= this.dragThresholdPx) {
      this.dragging = true;
    }
    if (!this.dragging) return;
    const rect = this.makeRect(this.startX, this.startY, sx, sy);
    this.updateOverlay(rect);
    this.emitRect(rect);
    if (this.livePreview) {
      this.applyRectSelection(rect, mods);
    }
  }

  pointerUp(sx: number, sy: number, mods: MarqueeModifiers = {}): number[] {
    if (!this.active) return [];
    const wasDragging = this.dragging;
    this.active = false;
    this.dragging = false;
    this.updateOverlay(null);
    this.emitRect(null);

    if (!wasDragging) {
      const hit = this.engine.picking.hitTest(sx, sy, {
        ...(this.layerMask !== undefined ? { layerMask: this.layerMask } : {}),
        filter: (id) => !this.isExcluded(id),
      });
      const sel = this.engine.selection;
      if (!sel) return hit !== null && !this.isExcluded(hit) ? [hit] : [];
      const validHit = hit !== null && !this.isExcluded(hit) ? hit : null;
      if (validHit === null) {
        if (!mods.shiftKey && !mods.altKey) sel.clear();
        return [];
      }
      if (mods.altKey) {
        sel.deselect(validHit);
      } else if (mods.shiftKey) {
        sel.toggle(validHit, this.styleIndex);
      } else {
        sel.setSelection([validHit], this.styleIndex);
      }
      this.engine.requestRender?.();
      return [validHit];
    }

    const rect = this.makeRect(this.startX, this.startY, sx, sy);
    return this.applyRectSelection(rect, mods);
  }

  private applyRectSelection(rect: MarqueeRect, mods: MarqueeModifiers): number[] {
    const rawIds = this.engine.picking.queryScreenRect(rect.x0, rect.y0, rect.x1, rect.y1, {
      mode: this.mode,
      ...(this.layerMask !== undefined ? { layerMask: this.layerMask } : {}),
      filter: (id) => !this.isExcluded(id),
    });
    const ids = rawIds.filter((id) => !this.isExcluded(id));
    const sel = this.engine.selection;
    if (sel) {
      if (mods.altKey) {
        for (const id of ids) sel.deselect(id);
      } else if (mods.shiftKey) {
        const merged = new Set<number>(sel.selectedIds);
        for (const id of ids) merged.add(id);
        sel.setSelection(merged, this.styleIndex);
      } else {
        sel.setSelection(ids, this.styleIndex);
      }
      this.engine.requestRender?.();
    }
    return ids;
  }

  cancel(): void {
    this.active = false;
    this.dragging = false;
    this.updateOverlay(null);
    this.emitRect(null);
  }

  destroy(): void {
    this.cancel();
    this.listeners.clear();
    if (this.overlay) {
      try { this.overlay.destroy(); } catch { /* ignore */ }
    }
  }
}
