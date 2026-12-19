/**
 * PickingSystem & InteractionDispatcher (C7.3):
 * - Lazily cached `SpatialGrid` broadphase
 * - Analytic narrowphase per primitive (OBB, RoundedRect, CircleArc, Line, Bezier, BoxShadow, Text caret)
 * - World & screen marquee `queryRect` / `queryScreenRect` / `queryCircle`
 * - Per-entity `pickable`, `interactive`, `hitLayer` (32-bit mask), hover `cursor`
 * - Scene-graph pointer event bubbling with `stopPropagation()` and zero-cost idle fast path
 */

import type { Camera } from './camera';
import type { ImmediateState } from './immediate-state';
import type { ActivePointer, InputManager, Unsubscribe } from './input-manager';
import type { EntityRenderState } from './render/entity-render-state';
import type { GPURenderState } from './worker-bridge';
import type { TextManager } from './text/text-manager';
import { SpatialGrid } from './spatial-grid';
import { hitTestEntityAnalytic, worldToEntityLocal } from './hit-tester';
import {
  RenderPrimitiveType,
  RENDER_META_HIDDEN_BIT,
  RENDER_META_PRIM_TYPE_MASK,
} from './protocol.generated';

export type PointerEventType =
  | 'pointerdown'
  | 'pointerup'
  | 'pointermove'
  | 'click'
  | 'dblclick'
  | 'wheel'
  | 'pointerenter'
  | 'pointerleave'
  | 'pointerover'
  | 'pointerout';

export interface EntityPointerEvent {
  readonly type: PointerEventType;
  readonly target: number;
  currentTarget: number;
  readonly worldX: number;
  readonly worldY: number;
  readonly cssX: number;
  readonly cssY: number;
  readonly button: number;
  readonly pointerId: number;
  readonly deltaX: number;
  readonly deltaY: number;
  readonly modifiers: { shift: boolean; ctrl: boolean; alt: boolean; meta: boolean };
  stopped: boolean;
  stopPropagation(): void;
}

export type EntityPointerCallback = (event: EntityPointerEvent) => void;

export interface PickHit {
  readonly entityId: number;
  readonly slot: number;
  readonly worldX: number;
  readonly worldY: number;
  readonly worldZ: number;
  readonly localX: number;
  readonly localY: number;
  readonly textCharIndex?: number;
}

export interface PickOptions {
  /** Bitmask matched against entity `hitLayer` (`(entityMask & layerMask) !== 0`). Default `0xFFFFFFFF`. */
  readonly layerMask?: number;
  /** Optional custom predicate filter. */
  readonly filter?: (entityId: number, slot: number) => boolean;
  /** Include entities marked `pickable(false)`. Default `false`. */
  readonly includeNonPickable?: boolean;
  /** Only return entities marked `interactive(true)`. Default `false`. */
  readonly onlyInteractive?: boolean;
  /** Use analytic per-primitive narrowphase (default `true`). */
  readonly analytic?: boolean;
}

export interface PickQueryOptions extends PickOptions {
  /** `'intersects'` (default) or `'contains'` (entire bounding sphere inside region). */
  readonly mode?: 'intersects' | 'contains';
}

export interface GpuPickOptions {
  /** Minimum alpha to treat a texel as solid (default `0.5`). Pass `0` to disable alpha discard. */
  readonly alphaThreshold?: number;
}

export interface PickingSystemDeps {
  readonly camera: Camera;
  readonly input: InputManager;
  readonly immediateState: ImmediateState;
  readonly entityRenderState: EntityRenderState;
  readonly textManager: TextManager;
  readonly getLatestState: () => GPURenderState | null;
  readonly getCssSize: () => readonly [number, number];
  readonly getParentId: (entityId: number) => number | undefined;
  readonly gpuPick?: (cssX: number, cssY: number, opts?: GpuPickOptions) => Promise<number | null>;
  readonly gpuPickRect?: (
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    opts?: GpuPickOptions,
  ) => Promise<number[]>;
}

interface EntityInteractionMeta {
  pickable: boolean;
  interactive: boolean;
  hitLayer: number;
  cursor?: string;
}

const DEFAULT_META: EntityInteractionMeta = {
  pickable: true,
  interactive: false,
  hitLayer: 1,
};

const MAX_BUBBLE_DEPTH = 64;
const SPATIAL_GRID_THRESHOLD = 64;

export class PickingSystem {
  private readonly deps: PickingSystemDeps;
  private readonly meta = new Map<number, EntityInteractionMeta>();
  private readonly listeners = new Map<number, Map<PointerEventType, Set<EntityPointerCallback>>>();
  private interactiveCount = 0;
  private listenerCount = 0;
  private hoveredId: number | null = null;
  private hoveredCursorApplied = false;
  private grid: SpatialGrid | null = null;
  private gridCap = 0;
  private gridStamp = '';
  private readonly unsubs: Unsubscribe[] = [];

  constructor(deps: PickingSystemDeps) {
    this.deps = deps;
    this.attachInputDispatcher();
  }

  // ── Per-entity metadata ───────────────────────────────────────────

  private getOrCreateMeta(id: number): EntityInteractionMeta {
    let m = this.meta.get(id);
    if (!m) {
      m = { pickable: true, interactive: false, hitLayer: 1 };
      this.meta.set(id, m);
    }
    return m;
  }

  setPickable(entityId: number, pickable: boolean): void {
    const m = this.getOrCreateMeta(entityId);
    m.pickable = Boolean(pickable);
  }

  isPickable(entityId: number): boolean {
    return this.meta.get(entityId)?.pickable ?? true;
  }

  setInteractive(entityId: number, interactive: boolean): void {
    const m = this.getOrCreateMeta(entityId);
    const next = Boolean(interactive);
    if (m.interactive !== next) {
      m.interactive = next;
      this.interactiveCount += next ? 1 : -1;
    }
  }

  isInteractive(entityId: number): boolean {
    return this.meta.get(entityId)?.interactive ?? false;
  }

  setHitLayer(entityId: number, mask: number): void {
    const m = this.getOrCreateMeta(entityId);
    m.hitLayer = mask >>> 0;
  }

  getHitLayer(entityId: number): number {
    return this.meta.get(entityId)?.hitLayer ?? 1;
  }

  setCursor(entityId: number, cursor: string | undefined): void {
    const m = this.getOrCreateMeta(entityId);
    m.cursor = cursor;
  }

  getCursor(entityId: number): string | undefined {
    return this.meta.get(entityId)?.cursor;
  }

  /** Subscribe to scene-graph pointer events on `entityId` (automatically marks it interactive). */
  on(entityId: number, type: PointerEventType, fn: EntityPointerCallback): Unsubscribe {
    let byType = this.listeners.get(entityId);
    if (!byType) {
      byType = new Map();
      this.listeners.set(entityId, byType);
    }
    let set = byType.get(type);
    if (!set) {
      set = new Set();
      byType.set(type, set);
    }
    if (!set.has(fn)) {
      set.add(fn);
      this.listenerCount++;
      this.setInteractive(entityId, true);
    }
    return () => {
      const s = this.listeners.get(entityId)?.get(type);
      if (s && s.delete(fn)) {
        this.listenerCount--;
        if (s.size === 0) {
          this.listeners.get(entityId)?.delete(type);
          if (this.listeners.get(entityId)?.size === 0) {
            this.listeners.delete(entityId);
          }
        }
      }
    };
  }

  forgetEntity(entityId: number): void {
    const m = this.meta.get(entityId);
    if (m?.interactive) this.interactiveCount = Math.max(0, this.interactiveCount - 1);
    this.meta.delete(entityId);
    const byType = this.listeners.get(entityId);
    if (byType) {
      for (const set of byType.values()) {
        this.listenerCount = Math.max(0, this.listenerCount - set.size);
      }
      this.listeners.delete(entityId);
    }
    if (this.hoveredId === entityId) {
      this.hoveredId = null;
      if (this.hoveredCursorApplied) {
        this.deps.input.setCursor('default');
        this.hoveredCursorApplied = false;
      }
    }
  }

  clear(): void {
    this.meta.clear();
    this.listeners.clear();
    this.interactiveCount = 0;
    this.listenerCount = 0;
    this.hoveredId = null;
    this.gridStamp = '';
  }

  destroy(): void {
    for (const u of this.unsubs) u();
    this.unsubs.length = 0;
    this.clear();
    this.grid = null;
  }

  // ── Queries ───────────────────────────────────────────────────────

  hitTest(cssX: number, cssY: number, opts?: PickOptions): number | null {
    const hits = this.hitTestAll(cssX, cssY, opts);
    return hits.length > 0 ? hits[0].entityId : null;
  }

  hitTestAll(cssX: number, cssY: number, opts?: PickOptions): PickHit[] {
    const [cssW, cssH] = this.deps.getCssSize();
    const [wx, wy] = this.deps.camera.screenToWorld(cssX, cssY, Math.max(1, cssW), Math.max(1, cssH));
    return this.hitTestWorldInternal(wx, wy, cssX, cssY, opts);
  }

  hitTestWorld(wx: number, wy: number, opts?: PickOptions): number | null {
    const hits = this.hitTestWorldAll(wx, wy, opts);
    return hits.length > 0 ? hits[0].entityId : null;
  }

  hitTestWorldAll(wx: number, wy: number, opts?: PickOptions): PickHit[] {
    return this.hitTestWorldInternal(wx, wy, undefined, undefined, opts);
  }

  queryRect(
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
    opts: PickQueryOptions = {},
  ): number[] {
    const state = this.deps.getLatestState();
    if (!state || state.entityCount === 0 || !state.entityIds) return [];
    const loX = Math.min(minX, maxX);
    const hiX = Math.max(minX, maxX);
    const loY = Math.min(minY, maxY);
    const hiY = Math.max(minY, maxY);
    const mode = opts.mode ?? 'intersects';

    return this.withPatchedState(state, () => {
      const out: number[] = [];
      const checkSlot = (slot: number) => {
        if (slot < 0 || slot >= state.entityCount) return;
        const id = state.entityIds[slot];
        if (!this.matchesFilter(id, slot, state, opts)) return;
        const bb = slot * 4;
        const cx = state.bounds[bb];
        const cy = state.bounds[bb + 1];
        const r = state.bounds[bb + 3];
        if (!Number.isFinite(r) || r <= 0 || r > 1e15) return;
        if (mode === 'contains') {
          if (cx - r < loX || cx + r > hiX || cy - r < loY || cy + r > hiY) return;
        } else {
          if (cx + r < loX || cx - r > hiX || cy + r < loY || cy - r > hiY) return;
        }
        out.push(id);
      };

      if (state.entityCount <= SPATIAL_GRID_THRESHOLD) {
        for (let slot = 0; slot < state.entityCount; slot++) checkSlot(slot);
      } else {
        const grid = this.ensureGrid(state);
        const { indices, count } = grid.queryRect(loX, loY, hiX, hiY);
        for (let k = 0; k < count; k++) checkSlot(indices[k]);
      }
      return out;
    });
  }

  queryScreenRect(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    opts: PickQueryOptions = {},
  ): number[] {
    const [cssW, cssH] = this.deps.getCssSize();
    const w = Math.max(1, cssW);
    const h = Math.max(1, cssH);
    const c0 = this.deps.camera.screenToWorld(x0, y0, w, h);
    const c1 = this.deps.camera.screenToWorld(x1, y0, w, h);
    const c2 = this.deps.camera.screenToWorld(x0, y1, w, h);
    const c3 = this.deps.camera.screenToWorld(x1, y1, w, h);
    const minX = Math.min(c0[0], c1[0], c2[0], c3[0]);
    const maxX = Math.max(c0[0], c1[0], c2[0], c3[0]);
    const minY = Math.min(c0[1], c1[1], c2[1], c3[1]);
    const maxY = Math.max(c0[1], c1[1], c2[1], c3[1]);
    return this.queryRect(minX, minY, maxX, maxY, opts);
  }

  queryCircle(
    cx: number,
    cy: number,
    radius: number,
    opts: PickQueryOptions = {},
  ): number[] {
    const state = this.deps.getLatestState();
    if (!state || state.entityCount === 0 || !state.entityIds || radius < 0) return [];
    const mode = opts.mode ?? 'intersects';

    return this.withPatchedState(state, () => {
      const out: number[] = [];
      const checkSlot = (slot: number) => {
        if (slot < 0 || slot >= state.entityCount) return;
        const id = state.entityIds[slot];
        if (!this.matchesFilter(id, slot, state, opts)) return;
        const bb = slot * 4;
        const ex = state.bounds[bb];
        const ey = state.bounds[bb + 1];
        const er = state.bounds[bb + 3];
        if (!Number.isFinite(er) || er <= 0 || er > 1e15) return;
        const dist = Math.hypot(ex - cx, ey - cy);
        if (mode === 'contains') {
          if (dist + er > radius) return;
        } else {
          if (dist > radius + er) return;
        }
        out.push(id);
      };

      if (state.entityCount <= SPATIAL_GRID_THRESHOLD) {
        for (let slot = 0; slot < state.entityCount; slot++) checkSlot(slot);
      } else {
        const grid = this.ensureGrid(state);
        const { indices, count } = grid.queryCircle(cx, cy, radius);
        for (let k = 0; k < count; k++) checkSlot(indices[k]);
      }
      return out;
    });
  }

  gpuPick(cssX: number, cssY: number, opts?: GpuPickOptions): Promise<number | null> {
    if (!this.deps.gpuPick) {
      return Promise.resolve(this.hitTest(cssX, cssY));
    }
    return this.deps.gpuPick(cssX, cssY, opts);
  }

  gpuPickRect(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    opts?: GpuPickOptions,
  ): Promise<number[]> {
    if (!this.deps.gpuPickRect) {
      return Promise.resolve(this.queryScreenRect(x0, y0, x1, y1));
    }
    return this.deps.gpuPickRect(x0, y0, x1, y1, opts);
  }

  // ── Internal: broadphase + narrowphase ────────────────────────────

  private withPatchedState<T>(state: GPURenderState, fn: () => T): T {
    let patched = false;
    if (this.deps.immediateState.count > 0) {
      this.deps.immediateState.pruneExpired(state.tickCount);
      patched = this.deps.immediateState.patchAndCapture(
        state.transforms,
        state.bounds,
        state.entityIds,
        state.entityCount,
        state.entityIdsGeneration,
        false,
      );
    }
    try {
      return fn();
    } finally {
      if (patched) {
        this.deps.immediateState.restore(state.transforms, state.bounds);
      }
    }
  }

  private ensureGrid(state: GPURenderState): SpatialGrid {
    const cap = Math.max(64, state.entityCount);
    if (!this.grid || this.gridCap < state.entityCount) {
      this.gridCap = Math.max(cap, this.gridCap * 2);
      this.grid = new SpatialGrid(this.gridCap);
      this.gridStamp = '';
    }
    const stamp = `${state.tickCount}:${state.entityCount}:${state.entityIdsGeneration}:${this.deps.immediateState.version}`;
    if (this.gridStamp !== stamp) {
      this.grid.rebuild(state.bounds, state.entityCount, state.renderMeta);
      this.gridStamp = stamp;
    }
    return this.grid;
  }

  private matchesFilter(
    id: number,
    slot: number,
    state: GPURenderState,
    opts: PickOptions,
  ): boolean {
    if (state.renderMeta) {
      const word = state.renderMeta[slot * 2 + 1];
      if ((word & RENDER_META_HIDDEN_BIT) !== 0) return false;
      if ((word & RENDER_META_PRIM_TYPE_MASK) === RenderPrimitiveType.Light2D) return false;
    }
    const m = this.meta.get(id) ?? DEFAULT_META;
    if (!opts.includeNonPickable && !m.pickable) return false;
    if (opts.onlyInteractive && !m.interactive) return false;
    if (opts.layerMask !== undefined && ((m.hitLayer & (opts.layerMask >>> 0)) === 0)) return false;
    if (opts.filter && !opts.filter(id, slot)) return false;
    return true;
  }

  private hitTestWorldInternal(
    wx: number,
    wy: number,
    cssX: number | undefined,
    cssY: number | undefined,
    opts: PickOptions = {},
  ): PickHit[] {
    const state = this.deps.getLatestState();
    if (!state || state.entityCount === 0 || !state.entityIds) return [];
    const useAnalytic = opts.analytic !== false;
    const [cssW, cssH] = this.deps.getCssSize();
    const worldUnitsPerCssPx = cssH > 0 ? this.computeWorldUnitsPerPx(cssW, cssH) : 1;

    return this.withPatchedState(state, () => {
      const hits: PickHit[] = [];
      const testSlot = (slot: number) => {
        if (slot < 0 || slot >= state.entityCount) return;
        const id = state.entityIds[slot];
        if (!this.matchesFilter(id, slot, state, opts)) return;

        let ok = false;
        if (useAnalytic) {
          const entry = this.deps.entityRenderState.getEntry(id);
          const clipRect = cssX !== undefined && cssY !== undefined && entry
            ? this.deps.entityRenderState.resolveHierarchicalClipRect(id, cssW, cssH)
            : null;
          ok = hitTestEntityAnalytic(
            wx,
            wy,
            slot,
            state.transforms,
            state.bounds,
            state.renderMeta,
            state.primParams,
            {
              worldUnitsPerCssPx,
              clipRect,
              cssX,
              cssY,
              circleAspect: entry?.extraW,
            },
          );
        } else {
          const bb = slot * 4;
          const dx = wx - state.bounds[bb];
          const dy = wy - state.bounds[bb + 1];
          const r = state.bounds[bb + 3];
          ok = r > 0 && dx * dx + dy * dy <= r * r;
        }
        if (!ok) return;

        const local = worldToEntityLocal(wx, wy, state.transforms, slot);
        const lx = local ? local[0] : 0;
        const ly = local ? local[1] : 0;
        const worldZ = state.transforms[slot * 16 + 14];
        const textHit = this.deps.textManager.hitTest(id, lx, ly);
        hits.push({
          entityId: id,
          slot,
          worldX: wx,
          worldY: wy,
          worldZ,
          localX: lx,
          localY: ly,
          ...(textHit ? { textCharIndex: textHit.charIndex } : {}),
        });
      };

      if (state.entityCount <= SPATIAL_GRID_THRESHOLD) {
        for (let slot = 0; slot < state.entityCount; slot++) testSlot(slot);
      } else {
        const grid = this.ensureGrid(state);
        const { indices, count } = grid.query(wx, wy);
        for (let k = 0; k < count; k++) testSlot(indices[k]);
      }

      // Front-to-back: higher worldZ first (closer to camera), tie-break higher entityId.
      hits.sort((a, b) => {
        if (a.worldZ !== b.worldZ) return b.worldZ - a.worldZ;
        return b.entityId - a.entityId;
      });
      return hits;
    });
  }

  private computeWorldUnitsPerPx(cssW: number, cssH: number): number {
    if (cssH <= 0) return 1;
    const p0 = this.deps.camera.screenToWorld(0, 0, Math.max(1, cssW), Math.max(1, cssH));
    const p1 = this.deps.camera.screenToWorld(0, 1, Math.max(1, cssW), Math.max(1, cssH));
    const d = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
    return Number.isFinite(d) && d > 0 ? d : 1;
  }

  // ── InteractionDispatcher (bubbling + hover + cursor) ─────────────

  /**
   * Programmatically dispatch a pointer event directly through the scene-graph
   * interaction dispatcher without firing external `InputManager` listeners.
   */
  dispatchPointer(type: 'move' | 'down' | 'up', cssX: number, cssY: number, button = 0): void {
    if (type === 'move') {
      this.dispatchMove(cssX, cssY);
    } else if (type === 'down') {
      this.dispatchAt('pointerdown', cssX, cssY, button);
    } else {
      this.dispatchAt('pointerup', cssX, cssY, button);
      this.dispatchAt('click', cssX, cssY, button);
    }
  }

  private attachInputDispatcher(): void {
    const input = this.deps.input;
    this.unsubs.push(
      input.onPointerDown((button, x, y, ptr) => this.dispatchAt('pointerdown', x, y, button, ptr)),
      input.onPointerUp((button, x, y, ptr) => this.dispatchAt('pointerup', x, y, button, ptr)),
      input.onPointerMove((x, y) => this.dispatchMove(x, y)),
      input.onClick((button, x, y) => this.dispatchAt('click', x, y, button)),
      input.onDoubleClick((button, x, y) => this.dispatchAt('dblclick', x, y, button)),
      input.onScroll((dx, dy) => {
        if (this.interactiveCount === 0 && this.listenerCount === 0) return;
        this.dispatchAt('wheel', input.pointerX, input.pointerY, -1, undefined, dx, dy);
      }),
    );
  }

  private dispatchMove(cssX: number, cssY: number): void {
    // Zero-cost idle fast path when nothing is interactive or listening.
    if (this.interactiveCount === 0 && this.listenerCount === 0) return;
    const hit = this.hitTest(cssX, cssY, { onlyInteractive: true });
    const prev = this.hoveredId;

    if (hit !== prev) {
      if (prev !== null) {
        this.fireBubble('pointerout', prev, cssX, cssY, -1, 0, 0, 0);
        this.fireDirect('pointerleave', prev, cssX, cssY, -1, 0, 0, 0);
      }
      this.hoveredId = hit;
      if (hit !== null) {
        this.fireBubble('pointerover', hit, cssX, cssY, -1, 0, 0, 0);
        this.fireDirect('pointerenter', hit, cssX, cssY, -1, 0, 0, 0);
        const cur = this.getCursor(hit);
        if (cur) {
          this.deps.input.setCursor(cur);
          this.hoveredCursorApplied = true;
        } else if (this.hoveredCursorApplied) {
          this.deps.input.setCursor('default');
          this.hoveredCursorApplied = false;
        }
      } else if (this.hoveredCursorApplied) {
        this.deps.input.setCursor('default');
        this.hoveredCursorApplied = false;
      }
    }

    if (hit !== null) {
      this.fireBubble(
        'pointermove',
        hit,
        cssX,
        cssY,
        -1,
        0,
        this.deps.input.pointerDeltaX,
        this.deps.input.pointerDeltaY,
      );
    }
  }

  private dispatchAt(
    type: PointerEventType,
    cssX: number,
    cssY: number,
    button: number,
    ptr?: ActivePointer,
    deltaX = 0,
    deltaY = 0,
  ): void {
    if (this.interactiveCount === 0 && this.listenerCount === 0) return;
    const hit = this.hitTest(cssX, cssY, { onlyInteractive: true });
    if (hit === null) return;
    this.fireBubble(type, hit, cssX, cssY, button, ptr?.pointerId ?? 0, deltaX, deltaY);
  }

  private makeEvent(
    type: PointerEventType,
    target: number,
    cssX: number,
    cssY: number,
    button: number,
    pointerId: number,
    deltaX: number,
    deltaY: number,
  ): EntityPointerEvent {
    const [cssW, cssH] = this.deps.getCssSize();
    const [wx, wy] = this.deps.camera.screenToWorld(cssX, cssY, Math.max(1, cssW), Math.max(1, cssH));
    let stopped = false;
    return {
      type,
      target,
      currentTarget: target,
      worldX: wx,
      worldY: wy,
      cssX,
      cssY,
      button,
      pointerId,
      deltaX,
      deltaY,
      modifiers: { ...this.deps.input.modifiers },
      get stopped() {
        return stopped;
      },
      stopPropagation() {
        stopped = true;
      },
    };
  }

  private fireDirect(
    type: PointerEventType,
    target: number,
    cssX: number,
    cssY: number,
    button: number,
    pointerId: number,
    deltaX: number,
    deltaY: number,
  ): void {
    const set = this.listeners.get(target)?.get(type);
    if (!set || set.size === 0) return;
    const ev = this.makeEvent(type, target, cssX, cssY, button, pointerId, deltaX, deltaY);
    for (const fn of [...set]) {
      fn(ev);
    }
  }

  private fireBubble(
    type: PointerEventType,
    target: number,
    cssX: number,
    cssY: number,
    button: number,
    pointerId: number,
    deltaX: number,
    deltaY: number,
  ): void {
    const ev = this.makeEvent(type, target, cssX, cssY, button, pointerId, deltaX, deltaY);
    let cur: number | undefined = target;
    const seen = new Set<number>();
    for (let step = 0; step < MAX_BUBBLE_DEPTH && cur !== undefined; step++) {
      if (seen.has(cur)) break;
      seen.add(cur);
      ev.currentTarget = cur;
      const set = this.listeners.get(cur)?.get(type);
      if (set) {
        for (const fn of [...set]) {
          fn(ev);
          if (ev.stopped) return;
        }
      }
      const next = this.deps.getParentId(cur);
      cur = next !== undefined && next !== 0xFFFFFFFF ? next : undefined;
    }
  }
}
