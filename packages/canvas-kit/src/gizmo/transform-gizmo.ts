import {
  computeSmartGuides,
  snapAngle,
  type SmartGuideLine,
  type SnapBounds,
  type SnapTarget,
} from './snap-engine';

export type GizmoHandle =
  | 'move'
  | 'axis-x'
  | 'axis-y'
  | 'nw'
  | 'n'
  | 'ne'
  | 'e'
  | 'se'
  | 's'
  | 'sw'
  | 'w'
  | 'rotate'
  | 'pivot';

export interface EntityTransformSnapshot {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly rotation: number;
}

export interface GizmoBounds extends SnapBounds {
  readonly centerX: number;
  readonly centerY: number;
  readonly width: number;
  readonly height: number;
}

export interface TransformTargetAdapter {
  getSelectedIds(): number[];
  getAllIds(): number[];
  read(id: number): EntityTransformSnapshot | null;
  write(snapshot: EntityTransformSnapshot): void;
  getBounds?(id: number): SnapBounds | null;
}

export interface GizmoOverlayHandleLike {
  readonly id: number;
  position(x: number, y: number): GizmoOverlayHandleLike;
  scale(sx: number, sy: number): GizmoOverlayHandleLike;
  rotation(angle: number): GizmoOverlayHandleLike;
  depth(d: number): GizmoOverlayHandleLike;
  tint(r: number, g: number, b: number, a?: number): GizmoOverlayHandleLike;
  transparent(): GizmoOverlayHandleLike;
  receivesLight(enabled: boolean): GizmoOverlayHandleLike;
  pickable(enabled: boolean): GizmoOverlayHandleLike;
  visible(v: boolean): GizmoOverlayHandleLike;
  destroy(): void;
}

export interface GizmoEngineLike {
  readonly selection: {
    readonly selectedIds: IterableIterator<number>;
    getStyle?(id: number): number;
  } | null;
  readonly cam: { readonly height: number };
  readonly viewportSize: readonly [number, number];
  getEntity(id: number): {
    readonly id: number;
    readonly alive: boolean;
    getPosition(): readonly [number, number, number];
    getScale(): readonly [number, number, number];
    getRotation2D(): number;
    positionImmediate(x: number, y: number): unknown;
    scaleImmediate(sx: number, sy: number): unknown;
    rotationImmediate(angle: number): unknown;
  } | null;
  getEntities(): Array<{ readonly id: number; readonly alive: boolean }>;
  spawn(options?: { mode?: '2d' | '3d' }): GizmoOverlayHandleLike;
  requestRender?(): void;
}

export interface TransformDragModifiers {
  shiftKey?: boolean;
  altKey?: boolean;
}

export interface TransformGizmoOptions {
  handleRadiusPx?: number;
  rotateOffsetPx?: number;
  minScale?: number;
  snapTolerancePx?: number;
  snapAngleDeg?: number;
  gridStep?: number;
  snapToGrid?: boolean;
  snapToObjects?: boolean;
  detectSpacing?: boolean;
  overlayEngine?: GizmoEngineLike;
  excludeIds?: Iterable<number>;
  onTransformStart?: (snapshots: readonly EntityTransformSnapshot[]) => void;
  onTransformUpdate?: (snapshots: readonly EntityTransformSnapshot[], guides: readonly SmartGuideLine[]) => void;
  onTransformEnd?: (before: readonly EntityTransformSnapshot[], after: readonly EntityTransformSnapshot[]) => void;
}

type ScaleHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';
const SCALE_HANDLES: readonly ScaleHandle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
const MAX_GUIDE_LINES = 8;

export function createEngineTransformAdapter(
  engine: GizmoEngineLike,
  excludeIds?: Set<number>,
): TransformTargetAdapter {
  return {
    getSelectedIds: () => {
      if (!engine.selection) return [];
      const out: number[] = [];
      for (const id of engine.selection.selectedIds) {
        if (excludeIds?.has(id)) continue;
        // Remote peer JFA outlines use styleIndex >= 2; keep local gizmo bound to style 1.
        if (engine.selection.getStyle && engine.selection.getStyle(id) !== 1) continue;
        out.push(id);
      }
      return out;
    },
    getAllIds: () => engine.getEntities()
      .filter((h) => h.alive && !excludeIds?.has(h.id))
      .map((h) => h.id),
    read: (id) => {
      const h = engine.getEntity(id);
      if (!h || !h.alive) return null;
      const p = h.getPosition();
      const s = h.getScale();
      return {
        id: h.id,
        x: p[0],
        y: p[1],
        scaleX: s[0],
        scaleY: s[1],
        rotation: h.getRotation2D(),
      };
    },
    write: (snap) => {
      const h = engine.getEntity(snap.id);
      if (!h || !h.alive) return;
      h.positionImmediate(snap.x, snap.y);
      h.scaleImmediate(snap.scaleX, snap.scaleY);
      h.rotationImmediate(snap.rotation);
      engine.requestRender?.();
    },
  };
}

function defaultBoundsFor(snap: EntityTransformSnapshot): SnapBounds {
  const hw = Math.abs(snap.scaleX) * 0.5;
  const hh = Math.abs(snap.scaleY) * 0.5;
  const cos = Math.abs(Math.cos(snap.rotation));
  const sin = Math.abs(Math.sin(snap.rotation));
  const rx = hw * cos + hh * sin;
  const ry = hw * sin + hh * cos;
  return {
    minX: snap.x - rx,
    minY: snap.y - ry,
    maxX: snap.x + rx,
    maxY: snap.y + ry,
  };
}

export class TransformGizmoController {
  private readonly adapter: TransformTargetAdapter;
  private readonly handleRadiusPx: number;
  private readonly rotateOffsetPx: number;
  private readonly minScale: number;
  private readonly snapTolerancePx: number;
  private readonly snapAngleDeg: number;
  private gridStep?: number;
  private snapToGrid: boolean;
  private snapToObjects: boolean;
  private detectSpacing: boolean;
  private readonly overlayEngine?: GizmoEngineLike;
  private readonly excludeIds = new Set<number>();
  private readonly onTransformStart?: TransformGizmoOptions['onTransformStart'];
  private readonly onTransformUpdate?: TransformGizmoOptions['onTransformUpdate'];
  private readonly onTransformEnd?: TransformGizmoOptions['onTransformEnd'];

  private pivotOffsetX = 0;
  private pivotOffsetY = 0;
  private activeHandle: GizmoHandle | null = null;
  private dragStartWorldX = 0;
  private dragStartWorldY = 0;
  private dragStartWpp = 0.02;
  private dragStartBounds: GizmoBounds | null = null;
  private dragStartPivot: readonly [number, number] = [0, 0];
  private dragStartAngle = 0;
  private dragBefore: EntityTransformSnapshot[] = [];
  private activeGuides: SmartGuideLine[] = [];

  // Optional GPU overlay entities (all depth 0.72..0.84, pickable(false))
  private readonly overlayEntities: GizmoOverlayHandleLike[] = [];
  private boxEdges: GizmoOverlayHandleLike[] = [];
  private handleQuads = new Map<GizmoHandle, GizmoOverlayHandleLike>();
  private rotateStem: GizmoOverlayHandleLike | null = null;
  private pivotH: GizmoOverlayHandleLike | null = null;
  private pivotV: GizmoOverlayHandleLike | null = null;
  private guideLines: GizmoOverlayHandleLike[] = [];

  constructor(adapter: TransformTargetAdapter, options: TransformGizmoOptions = {}) {
    this.adapter = adapter;
    this.handleRadiusPx = options.handleRadiusPx ?? 10;
    this.rotateOffsetPx = options.rotateOffsetPx ?? 28;
    this.minScale = Math.max(0.01, options.minScale ?? 0.05);
    this.snapTolerancePx = options.snapTolerancePx ?? 7;
    this.snapAngleDeg = options.snapAngleDeg ?? 15;
    this.gridStep = options.gridStep;
    this.snapToGrid = options.snapToGrid ?? false;
    this.snapToObjects = options.snapToObjects ?? true;
    this.detectSpacing = options.detectSpacing ?? true;
    this.overlayEngine = options.overlayEngine;
    this.onTransformStart = options.onTransformStart;
    this.onTransformUpdate = options.onTransformUpdate;
    this.onTransformEnd = options.onTransformEnd;
    if (options.excludeIds) {
      for (const id of options.excludeIds) this.excludeIds.add(id);
    }
    if (this.overlayEngine) {
      this.buildOverlay();
    }
  }

  private spawnOverlay(depth: number, r: number, g: number, b: number, a = 1): GizmoOverlayHandleLike {
    const h = this.overlayEngine!.spawn({ mode: '2d' })
      .depth(depth)
      .tint(r, g, b, a)
      .transparent()
      .receivesLight(false)
      .pickable(false)
      .visible(false);
    this.overlayEntities.push(h);
    this.excludeIds.add(h.id);
    return h;
  }

  private buildOverlay(): void {
    // Negative depth sits in front of 2D content (`systems.rs:70`: `z = -depth`).
    this.boxEdges = [
      this.spawnOverlay(-0.75, 0.22, 0.74, 0.97, 0.95),
      this.spawnOverlay(-0.75, 0.22, 0.74, 0.97, 0.95),
      this.spawnOverlay(-0.75, 0.22, 0.74, 0.97, 0.95),
      this.spawnOverlay(-0.75, 0.22, 0.74, 0.97, 0.95),
    ];
    for (const h of SCALE_HANDLES) {
      this.handleQuads.set(h, this.spawnOverlay(-0.80, 0.96, 0.98, 1.0, 1.0));
    }
    this.rotateStem = this.spawnOverlay(-0.75, 0.22, 0.74, 0.97, 0.9);
    this.handleQuads.set('rotate', this.spawnOverlay(-0.81, 0.22, 0.74, 0.97, 1.0));
    this.pivotH = this.spawnOverlay(-0.82, 0.98, 0.75, 0.14, 0.95);
    this.pivotV = this.spawnOverlay(-0.82, 0.98, 0.75, 0.14, 0.95);
    for (let i = 0; i < MAX_GUIDE_LINES; i++) {
      this.guideLines.push(this.spawnOverlay(-0.72, 0.96, 0.25, 0.62, 0.92));
    }
  }

  getOverlayEntityIds(): number[] {
    return this.overlayEntities.map((h) => h.id);
  }

  get isDragging(): boolean {
    return this.activeHandle !== null;
  }

  get currentHandle(): GizmoHandle | null {
    return this.activeHandle;
  }

  get guides(): readonly SmartGuideLine[] {
    return this.activeGuides;
  }

  setSnapOptions(opts: Partial<Pick<TransformGizmoOptions, 'gridStep' | 'snapToGrid' | 'snapToObjects' | 'detectSpacing'>>): void {
    if (opts.gridStep !== undefined) this.gridStep = opts.gridStep;
    if (opts.snapToGrid !== undefined) this.snapToGrid = opts.snapToGrid;
    if (opts.snapToObjects !== undefined) this.snapToObjects = opts.snapToObjects;
    if (opts.detectSpacing !== undefined) this.detectSpacing = opts.detectSpacing;
  }

  getPivotOffset(): readonly [number, number] {
    return [this.pivotOffsetX, this.pivotOffsetY];
  }

  setPivotWorld(wx: number, wy: number): void {
    const b = this.getBounds();
    if (!b) return;
    this.pivotOffsetX = wx - b.centerX;
    this.pivotOffsetY = wy - b.centerY;
    this.syncOverlay();
  }

  resetPivot(): void {
    this.pivotOffsetX = 0;
    this.pivotOffsetY = 0;
    this.syncOverlay();
  }

  getBounds(): GizmoBounds | null {
    const ids = this.adapter.getSelectedIds();
    if (ids.length === 0) return null;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let count = 0;
    for (const id of ids) {
      if (this.excludeIds.has(id)) continue;
      const snap = this.adapter.read(id);
      if (!snap) continue;
      const b = this.adapter.getBounds?.(id) ?? defaultBoundsFor(snap);
      if (b.minX < minX) minX = b.minX;
      if (b.minY < minY) minY = b.minY;
      if (b.maxX > maxX) maxX = b.maxX;
      if (b.maxY > maxY) maxY = b.maxY;
      count++;
    }
    if (count === 0) return null;
    return {
      minX,
      minY,
      maxX,
      maxY,
      width: Math.max(0, maxX - minX),
      height: Math.max(0, maxY - minY),
      centerX: (minX + maxX) * 0.5,
      centerY: (minY + maxY) * 0.5,
    };
  }

  private handlePositions(b: GizmoBounds, wpp: number): Record<Exclude<GizmoHandle, 'move' | 'axis-x' | 'axis-y'>, readonly [number, number]> {
    return {
      nw: [b.minX, b.maxY],
      n: [b.centerX, b.maxY],
      ne: [b.maxX, b.maxY],
      e: [b.maxX, b.centerY],
      se: [b.maxX, b.minY],
      s: [b.centerX, b.minY],
      sw: [b.minX, b.minY],
      w: [b.minX, b.centerY],
      rotate: [b.centerX, b.maxY + this.rotateOffsetPx * wpp],
      pivot: [b.centerX + this.pivotOffsetX, b.centerY + this.pivotOffsetY],
    };
  }

  hitTestHandle(worldX: number, worldY: number, worldUnitsPerPx: number): GizmoHandle | null {
    const b = this.getBounds();
    if (!b) return null;
    const r = this.handleRadiusPx * Math.max(1e-5, worldUnitsPerPx);
    const pos = this.handlePositions(b, Math.max(1e-5, worldUnitsPerPx));

    if (Math.hypot(worldX - pos.rotate[0], worldY - pos.rotate[1]) <= r * 1.15) return 'rotate';
    for (const h of SCALE_HANDLES) {
      if (Math.hypot(worldX - pos[h][0], worldY - pos[h][1]) <= r) return h;
    }
    if (
      (Math.abs(this.pivotOffsetX) > 1e-4 || Math.abs(this.pivotOffsetY) > 1e-4)
      && Math.hypot(worldX - pos.pivot[0], worldY - pos.pivot[1]) <= r * 0.9
    ) {
      return 'pivot';
    }
    if (worldX >= b.minX - r * 0.5 && worldX <= b.maxX + r * 0.5 && worldY >= b.minY - r * 0.5 && worldY <= b.maxY + r * 0.5) {
      return 'move';
    }
    return null;
  }

  beginDrag(worldX: number, worldY: number, worldUnitsPerPx: number, forcedHandle?: GizmoHandle): GizmoHandle | null {
    const b = this.getBounds();
    if (!b) return null;
    const handle = forcedHandle ?? this.hitTestHandle(worldX, worldY, worldUnitsPerPx);
    if (!handle) return null;

    const before: EntityTransformSnapshot[] = [];
    for (const id of this.adapter.getSelectedIds()) {
      if (this.excludeIds.has(id)) continue;
      const s = this.adapter.read(id);
      if (s) before.push(s);
    }
    if (before.length === 0) return null;

    this.activeHandle = handle;
    this.dragStartWorldX = worldX;
    this.dragStartWorldY = worldY;
    this.dragStartWpp = Math.max(1e-5, worldUnitsPerPx);
    this.dragStartBounds = b;
    this.dragStartPivot = [b.centerX + this.pivotOffsetX, b.centerY + this.pivotOffsetY];
    this.dragStartAngle = Math.atan2(worldY - this.dragStartPivot[1], worldX - this.dragStartPivot[0]);
    this.dragBefore = before;
    this.activeGuides = [];
    this.onTransformStart?.(before);
    return handle;
  }

  updateDrag(worldX: number, worldY: number, mods: TransformDragModifiers = {}): readonly EntityTransformSnapshot[] {
    if (!this.activeHandle || !this.dragStartBounds) return [];
    const sb = this.dragStartBounds;
    const [px, py] = this.dragStartPivot;
    let dx = worldX - this.dragStartWorldX;
    let dy = worldY - this.dragStartWorldY;
    const updated: EntityTransformSnapshot[] = [];
    this.activeGuides = [];

    if (this.activeHandle === 'pivot') {
      this.pivotOffsetX = worldX - sb.centerX;
      this.pivotOffsetY = worldY - sb.centerY;
      this.syncOverlay();
      return this.dragBefore;
    }

    if (this.activeHandle === 'move' || this.activeHandle === 'axis-x' || this.activeHandle === 'axis-y') {
      if (this.activeHandle === 'axis-x' || (mods.shiftKey && Math.abs(dx) >= Math.abs(dy))) dy = 0;
      else if (this.activeHandle === 'axis-y' || (mods.shiftKey && Math.abs(dy) > Math.abs(dx))) dx = 0;

      const selectedSet = new Set(this.dragBefore.map((s) => s.id));
      const targets: SnapTarget[] = [];
      for (const id of this.adapter.getAllIds()) {
        if (selectedSet.has(id) || this.excludeIds.has(id)) continue;
        const s = this.adapter.read(id);
        if (!s) continue;
        targets.push({ id, bounds: this.adapter.getBounds?.(id) ?? defaultBoundsFor(s) });
      }
      const moving: SnapBounds = {
        minX: sb.minX + dx,
        minY: sb.minY + dy,
        maxX: sb.maxX + dx,
        maxY: sb.maxY + dy,
      };
      const snap = computeSmartGuides(moving, targets, {
        toleranceWorld: this.snapTolerancePx * this.dragStartWpp,
        gridStep: this.gridStep,
        snapToGrid: this.snapToGrid,
        snapToObjects: this.snapToObjects,
        detectSpacing: this.detectSpacing,
      });
      dx += snap.dx;
      dy += snap.dy;
      this.activeGuides = [...snap.guides];

      for (const s of this.dragBefore) {
        const next: EntityTransformSnapshot = { ...s, x: s.x + dx, y: s.y + dy };
        this.adapter.write(next);
        updated.push(next);
      }
    } else if (this.activeHandle === 'rotate') {
      let delta = Math.atan2(worldY - py, worldX - px) - this.dragStartAngle;
      if (mods.shiftKey) {
        delta = snapAngle(delta, this.snapAngleDeg);
      }
      const cos = Math.cos(delta);
      const sin = Math.sin(delta);
      for (const s of this.dragBefore) {
        const ox = s.x - px;
        const oy = s.y - py;
        const next: EntityTransformSnapshot = {
          ...s,
          x: px + ox * cos - oy * sin,
          y: py + ox * sin + oy * cos,
          rotation: s.rotation + delta,
        };
        this.adapter.write(next);
        updated.push(next);
      }
    } else {
      // 8-handle scale
      const h = this.activeHandle;
      const sxSign = h.includes('e') ? 1 : h.includes('w') ? -1 : 0;
      const sySign = h.includes('n') ? 1 : h.includes('s') ? -1 : 0;
      const anchorX = mods.altKey ? px : (sxSign > 0 ? sb.minX : sxSign < 0 ? sb.maxX : sb.centerX);
      const anchorY = mods.altKey ? py : (sySign > 0 ? sb.minY : sySign < 0 ? sb.maxY : sb.centerY);

      const baseW = Math.max(1e-4, mods.altKey ? sb.width * 0.5 : sb.width);
      const baseH = Math.max(1e-4, mods.altKey ? sb.height * 0.5 : sb.height);
      let fx = sxSign !== 0 ? (sxSign * (worldX - anchorX)) / baseW : 1;
      let fy = sySign !== 0 ? (sySign * (worldY - anchorY)) / baseH : 1;

      if (mods.shiftKey) {
        if (sxSign !== 0 && sySign !== 0) {
          const uniform = Math.max(Math.abs(fx), Math.abs(fy));
          fx = Math.sign(fx || 1) * uniform;
          fy = Math.sign(fy || 1) * uniform;
        } else if (sxSign !== 0) {
          fy = fx;
        } else {
          fx = fy;
        }
      }

      fx = Math.sign(fx || 1) * Math.max(this.minScale / Math.max(0.1, sb.width), Math.abs(fx));
      fy = Math.sign(fy || 1) * Math.max(this.minScale / Math.max(0.1, sb.height), Math.abs(fy));

      for (const s of this.dragBefore) {
        const next: EntityTransformSnapshot = {
          ...s,
          x: anchorX + (s.x - anchorX) * fx,
          y: anchorY + (s.y - anchorY) * fy,
          scaleX: Math.sign(s.scaleX || 1) * Math.max(this.minScale, Math.abs(s.scaleX * fx)),
          scaleY: Math.sign(s.scaleY || 1) * Math.max(this.minScale, Math.abs(s.scaleY * fy)),
        };
        this.adapter.write(next);
        updated.push(next);
      }
    }

    this.onTransformUpdate?.(updated, this.activeGuides);
    this.syncOverlay();
    return updated;
  }

  endDrag(): void {
    if (!this.activeHandle) return;
    const before = this.dragBefore;
    const handle = this.activeHandle;
    this.activeHandle = null;
    this.dragStartBounds = null;
    this.activeGuides = [];
    if (handle !== 'pivot' && before.length > 0) {
      const after: EntityTransformSnapshot[] = [];
      for (const b of before) {
        const cur = this.adapter.read(b.id);
        if (cur) after.push(cur);
      }
      this.onTransformEnd?.(before, after);
    }
    this.syncOverlay();
  }

  syncOverlay(): void {
    if (!this.overlayEngine || this.overlayEntities.length === 0) return;
    const b = this.getBounds();
    if (!b) {
      for (const h of this.overlayEntities) h.visible(false);
      return;
    }
    const vpH = Math.max(1, this.overlayEngine.viewportSize[1]);
    const wpp = Math.max(1e-5, this.overlayEngine.cam.height / vpH);
    const lineT = Math.max(wpp * 1.5, 1e-4);
    const handleS = Math.max(wpp * 8.5, 1e-3);

    // Box edges: top, bottom, left, right
    this.boxEdges[0].position(b.centerX, b.maxY).scale(Math.max(b.width, lineT), lineT).visible(true);
    this.boxEdges[1].position(b.centerX, b.minY).scale(Math.max(b.width, lineT), lineT).visible(true);
    this.boxEdges[2].position(b.minX, b.centerY).scale(lineT, Math.max(b.height, lineT)).visible(true);
    this.boxEdges[3].position(b.maxX, b.centerY).scale(lineT, Math.max(b.height, lineT)).visible(true);

    const pos = this.handlePositions(b, wpp);
    for (const h of SCALE_HANDLES) {
      const q = this.handleQuads.get(h);
      q?.position(pos[h][0], pos[h][1]).scale(handleS, handleS).visible(true);
    }
    const stemLen = this.rotateOffsetPx * wpp;
    this.rotateStem?.position(b.centerX, b.maxY + stemLen * 0.5).scale(lineT, stemLen).visible(true);
    this.handleQuads.get('rotate')?.position(pos.rotate[0], pos.rotate[1]).scale(handleS * 1.1, handleS * 1.1).visible(true);

    const pLen = handleS * 1.25;
    this.pivotH?.position(pos.pivot[0], pos.pivot[1]).scale(pLen, lineT).visible(true);
    this.pivotV?.position(pos.pivot[0], pos.pivot[1]).scale(lineT, pLen).visible(true);

    for (let i = 0; i < this.guideLines.length; i++) {
      const g = this.activeGuides[i];
      const entity = this.guideLines[i];
      if (!g) {
        entity.visible(false);
        continue;
      }
      const len = Math.max(wpp * 4, Math.abs(g.end - g.start));
      const mid = (g.start + g.end) * 0.5;
      if (g.axis === 'x') {
        entity.position(g.position, mid).scale(lineT * 1.2, len).visible(true);
      } else {
        entity.position(mid, g.position).scale(len, lineT * 1.2).visible(true);
      }
    }
    this.overlayEngine.requestRender?.();
  }

  destroy(): void {
    this.activeHandle = null;
    this.activeGuides = [];
    for (const h of this.overlayEntities) {
      try { h.destroy(); } catch { /* ignore */ }
    }
    this.overlayEntities.length = 0;
  }
}
