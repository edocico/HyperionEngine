import {
  RENDER_META_ENTITY_BLEND_MASK,
  RENDER_META_ENTITY_BLEND_SHIFT,
  RENDER_META_HIDDEN_BIT,
  RENDER_META_PRIM_TYPE_MASK,
  RENDER_META_TRANSPARENT_BIT,
  RenderPrimitiveType,
} from '../protocol.generated';
import {
  BLEND_MODE_IDS,
  type BlendModeName,
  type ClipRect,
  type EntityRenderStateEntry,
  type StencilConfig,
  type StencilMode,
} from '../types';

export interface DrawRun {
  readonly primType: number;
  readonly isTransparent: boolean;
  readonly blendMode: number;
  readonly stencilMode: StencilMode | null;
  readonly stencilRef: number;
  readonly writeColor: boolean;
  readonly clipRect: ClipRect | null;
  readonly materialId: number;
  readonly firstInstance: number;
  readonly count: number;
}

export interface SyncedEntityRenderStateSnapshot {
  readonly entries: ReadonlyArray<readonly [entityId: number, entry: EntityRenderStateEntry]>;
  readonly parents: ReadonlyArray<readonly [entityId: number, parentId: number]>;
}

const MAX_PARENT_WALK = 64;
const UNPARENT = 0xFFFFFFFF;
const LIGHT2D_TYPE = RenderPrimitiveType.Light2D;

function normalizeClipRect(rect: ClipRect): ClipRect {
  return {
    x: Math.floor(rect.x),
    y: Math.floor(rect.y),
    width: Math.max(0, Math.floor(rect.width)),
    height: Math.max(0, Math.floor(rect.height)),
  };
}

function intersectRects(a: ClipRect, b: ClipRect): ClipRect {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.width, b.x + b.width);
  const y1 = Math.min(a.y + a.height, b.y + b.height);
  if (x1 <= x0 || y1 <= y0) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

function clipRectsEqual(a: ClipRect | null, b: ClipRect | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function isDefaultEntry(e: EntityRenderStateEntry): boolean {
  return (
    e.blendMode === 0
    && e.alphaTest === 0
    && e.clipRect === null
    && e.stencil === null
    && e.alphaMask === 0
    && e.materialId === 0
    && e.customPrimType === 0
  );
}

function entryTriggersSpecialPath(e: EntityRenderStateEntry): boolean {
  return (
    e.blendMode !== 0
    || e.clipRect !== null
    || e.stencil !== null
    || e.alphaMask !== 0
    || e.materialId !== 0
    || e.customPrimType >= 64
  );
}

interface DrawItem {
  slot: number;
  entityId: number;
  primType: number;
  isTransparent: boolean;
  blendMode: number;
  stencilMode: StencilMode | null;
  stencilRef: number;
  writeColor: boolean;
  clipRect: ClipRect | null;
  materialId: number;
  worldZ: number;
  phaseWeight: number;
}

/**
 * Tracks per-entity extended render state (C4.1/C4.5): blend mode, alphaTest threshold,
 * hierarchical scissor clipRect, depth-stencil config, alphaMask texture handle, material ID,
 * and custom plugin primitive types (`64..127`).
 */
export class EntityRenderState {
  private readonly entries = new Map<number, EntityRenderStateEntry>();
  private readonly parents = new Map<number, number>();
  private specialCount = 0;
  private extCount = 0;
  private _version = 0;

  get version(): number {
    return this._version;
  }

  /** True when at least one entity needs ordered custom state / blend / scissor / stencil / material / plugin prim. */
  get hasSpecialState(): boolean {
    return this.specialCount > 0;
  }

  /** True when at least one entity has non-zero `entityExt` data (`alphaTest`, `alphaMask`, or `materialId`). */
  get hasExtData(): boolean {
    return this.extCount > 0;
  }

  getEntry(entityId: number): EntityRenderStateEntry | undefined {
    return this.entries.get(entityId);
  }

  private writeEntry(entityId: number, patch: Partial<EntityRenderStateEntry>): void {
    const prev = this.entries.get(entityId);
    const base: EntityRenderStateEntry = prev ?? {
      blendMode: 0,
      alphaTest: 0,
      clipRect: null,
      stencil: null,
      alphaMask: 0,
      materialId: 0,
      customPrimType: 0,
    };
    const next: EntityRenderStateEntry = { ...base, ...patch };
    const wasSpecial = prev ? entryTriggersSpecialPath(prev) : false;
    const isSpecial = entryTriggersSpecialPath(next);
    if (wasSpecial !== isSpecial) this.specialCount += isSpecial ? 1 : -1;

    const hadExt = prev ? (prev.alphaTest !== 0 || prev.alphaMask !== 0 || prev.materialId !== 0) : false;
    const hasExt = next.alphaTest !== 0 || next.alphaMask !== 0 || next.materialId !== 0;
    if (hadExt !== hasExt) this.extCount += hasExt ? 1 : -1;

    if (isDefaultEntry(next)) {
      this.entries.delete(entityId);
    } else {
      this.entries.set(entityId, next);
    }
    this._version++;
  }

  setBlendMode(entityId: number, mode: BlendModeName | number): void {
    const modeId = typeof mode === 'number' ? mode : (BLEND_MODE_IDS[mode] ?? 0);
    const clamped = Number.isInteger(modeId) && modeId >= 0 && modeId <= 4 ? modeId : 0;
    this.writeEntry(entityId, { blendMode: clamped });
  }

  setAlphaTest(entityId: number, threshold: number): void {
    const valid = Number.isFinite(threshold) && threshold > 0 ? Math.min(1, threshold) : 0;
    this.writeEntry(entityId, { alphaTest: valid });
  }

  setClipRect(entityId: number, rect: ClipRect): void {
    this.writeEntry(entityId, { clipRect: normalizeClipRect(rect) });
  }

  clearClipRect(entityId: number): void {
    this.writeEntry(entityId, { clipRect: null });
  }

  setStencil(entityId: number, config: StencilConfig): void {
    const ref = Number.isFinite(config.ref) ? (config.ref & 0xFF) : 0;
    this.writeEntry(entityId, {
      stencil: {
        mode: config.mode,
        ref,
        writeColor: config.writeColor ?? (config.mode !== 'write'),
      },
    });
  }

  clearStencil(entityId: number): void {
    this.writeEntry(entityId, { stencil: null });
  }

  setAlphaMask(entityId: number, texHandle: number): void {
    const normalized = texHandle >>> 0;
    this.writeEntry(entityId, { alphaMask: normalized });
  }

  setMaterial(entityId: number, materialId: number): void {
    const id = Number.isInteger(materialId) && materialId > 0 ? (materialId >>> 0) : 0;
    this.writeEntry(entityId, { materialId: id });
  }

  setCustomPrimType(entityId: number, primType: number): void {
    const pt = Number.isInteger(primType) && primType >= 64 && primType <= 127 ? primType : 0;
    this.writeEntry(entityId, { customPrimType: pt });
  }

  setParent(entityId: number, parentId: number): void {
    if (parentId === UNPARENT || parentId === entityId) {
      if (this.parents.delete(entityId)) this._version++;
    } else {
      if (this.parents.get(entityId) !== parentId) {
        this.parents.set(entityId, parentId);
        this._version++;
      }
    }
  }

  deleteEntity(entityId: number): void {
    const prev = this.entries.get(entityId);
    let changed = false;
    if (prev) {
      if (entryTriggersSpecialPath(prev)) this.specialCount--;
      if (prev.alphaTest !== 0 || prev.alphaMask !== 0 || prev.materialId !== 0) this.extCount--;
      this.entries.delete(entityId);
      changed = true;
    }
    if (this.parents.delete(entityId)) changed = true;
    if (changed) this._version++;
  }

  clear(): void {
    if (this.entries.size === 0 && this.parents.size === 0) return;
    this.entries.clear();
    this.parents.clear();
    this.specialCount = 0;
    this.extCount = 0;
    this._version++;
  }

  exportSnapshot(): SyncedEntityRenderStateSnapshot {
    return {
      entries: Array.from(this.entries.entries()),
      parents: Array.from(this.parents.entries()),
    };
  }

  applySnapshot(snapshot: SyncedEntityRenderStateSnapshot): void {
    this.entries.clear();
    this.parents.clear();
    this.specialCount = 0;
    this.extCount = 0;
    for (const [id, entry] of snapshot.entries) {
      this.entries.set(id, entry);
      if (entryTriggersSpecialPath(entry)) this.specialCount++;
      if (entry.alphaTest !== 0 || entry.alphaMask !== 0 || entry.materialId !== 0) this.extCount++;
    }
    for (const [id, pid] of snapshot.parents) {
      this.parents.set(id, pid);
    }
    this._version++;
  }

  resolveHierarchicalClipRect(entityId: number, canvasW: number, canvasH: number): ClipRect | null {
    const w = Math.max(0, Math.floor(canvasW));
    const h = Math.max(0, Math.floor(canvasH));
    let acc: ClipRect | null = null;
    let cur: number | undefined = entityId;
    const seen = new Set<number>();

    for (let step = 0; step < MAX_PARENT_WALK && cur !== undefined && cur !== UNPARENT; step++) {
      if (seen.has(cur)) break;
      seen.add(cur);
      const rect = this.entries.get(cur)?.clipRect;
      if (rect) {
        acc = acc ? intersectRects(rect, acc) : { ...rect };
        if (acc.width <= 0 || acc.height <= 0) {
          return { x: 0, y: 0, width: 0, height: 0 };
        }
      }
      cur = this.parents.get(cur);
    }

    if (!acc) return null;
    return intersectRects(acc, { x: 0, y: 0, width: w, height: h });
  }

  buildOrderedDrawRuns(
    entityIds: Uint32Array,
    renderMeta: Uint32Array,
    entityCount: number,
    canvasW: number,
    canvasH: number,
    outOrder: Uint32Array,
    transforms?: Float32Array,
    texIndices?: Uint32Array,
    excludeTexHandle = 0,
  ): DrawRun[] {
    const items: DrawItem[] = [];
    const n = Math.min(entityCount, entityIds.length, outOrder.length);
    const exHandleU32 = excludeTexHandle >>> 0;

    for (let slot = 0; slot < n; slot++) {
      const m0 = renderMeta[slot * 2];
      const m1 = renderMeta[slot * 2 + 1];
      if ((m1 & RENDER_META_HIDDEN_BIT) !== 0) continue;
      if (exHandleU32 !== 0 && texIndices && (texIndices[slot] >>> 0) === exHandleU32) continue;

      const entityId = entityIds[slot];
      const entry = this.entries.get(entityId);
      const metaPrim = m0 & RENDER_META_PRIM_TYPE_MASK;
      const primType = entry && entry.customPrimType >= 64 ? entry.customPrimType : metaPrim;
      if (primType === LIGHT2D_TYPE) continue;

      const clipRect = this.resolveHierarchicalClipRect(entityId, canvasW, canvasH);
      if (clipRect && (clipRect.width <= 0 || clipRect.height <= 0)) continue;

      const metaBlend = (m1 & RENDER_META_ENTITY_BLEND_MASK) >>> RENDER_META_ENTITY_BLEND_SHIFT;
      const blendMode = entry ? entry.blendMode : metaBlend;
      const isTransparent = (m1 & RENDER_META_TRANSPARENT_BIT) !== 0 || blendMode !== 0;
      const stencil = entry?.stencil ?? null;
      const stencilMode = stencil?.mode ?? null;
      const stencilRef = stencil?.ref ?? 0;
      const writeColor = stencil ? (stencil.writeColor ?? stencilMode !== 'write') : true;
      const materialId = entry?.materialId ?? 0;
      const worldZ = transforms && (slot * 16 + 14) < transforms.length ? transforms[slot * 16 + 14] : 0;

      // Phase order:
      // 0 = opaque stencil writers
      // 1 = opaque non-writers
      // 2 = transparent stencil writers
      // 3 = transparent non-writers (sorted back-to-front by Z)
      const phaseWeight = (isTransparent ? 2 : 0) + (stencilMode === 'write' ? 0 : 1);
      items.push({
        slot,
        entityId,
        primType,
        isTransparent,
        blendMode,
        stencilMode,
        stencilRef,
        writeColor,
        clipRect,
        materialId,
        worldZ,
        phaseWeight,
      });
    }

    items.sort((a, b) => {
      if (a.phaseWeight !== b.phaseWeight) return a.phaseWeight - b.phaseWeight;
      if (a.isTransparent) {
        if (a.worldZ !== b.worldZ) return a.worldZ - b.worldZ;
        return a.slot - b.slot;
      }
      if (a.primType !== b.primType) return a.primType - b.primType;
      if (a.blendMode !== b.blendMode) return a.blendMode - b.blendMode;
      if (a.materialId !== b.materialId) return a.materialId - b.materialId;
      return a.slot - b.slot;
    });

    const runs: DrawRun[] = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      outOrder[i] = it.slot;
      const last = runs.length > 0 ? runs[runs.length - 1] : null;
      if (
        last
        && last.primType === it.primType
        && last.isTransparent === it.isTransparent
        && last.blendMode === it.blendMode
        && last.stencilMode === it.stencilMode
        && last.stencilRef === it.stencilRef
        && last.writeColor === it.writeColor
        && last.materialId === it.materialId
        && clipRectsEqual(last.clipRect, it.clipRect)
      ) {
        runs[runs.length - 1] = { ...last, count: last.count + 1 };
      } else {
        runs.push({
          primType: it.primType,
          isTransparent: it.isTransparent,
          blendMode: it.blendMode,
          stencilMode: it.stencilMode,
          stencilRef: it.stencilRef,
          writeColor: it.writeColor,
          clipRect: it.clipRect,
          materialId: it.materialId,
          firstInstance: i,
          count: 1,
        });
      }
    }
    return runs;
  }
}

/**
 * Pack per-slot `vec4f` extended render data (`entityExt` storage buffer):
 * `[x = alphaTestThreshold (f32), y = alphaMaskHandle (bitcast u32), z = materialId (bitcast u32), w = 0]`.
 */
export function packEntityExtBuffer(
  state: EntityRenderState,
  entityIds: Uint32Array,
  entityCount: number,
  f32Out: Float32Array,
  u32Out: Uint32Array,
): void {
  const n = Math.min(entityCount, entityIds.length, Math.floor(f32Out.length / 4));
  if (!state.hasExtData) {
    f32Out.fill(0, 0, n * 4);
    return;
  }
  for (let slot = 0; slot < n; slot++) {
    const off = slot * 4;
    const entry = state.getEntry(entityIds[slot]);
    if (!entry) {
      f32Out[off] = 0;
      u32Out[off + 1] = 0;
      u32Out[off + 2] = 0;
      u32Out[off + 3] = 0;
      continue;
    }
    f32Out[off] = entry.alphaTest;
    u32Out[off + 1] = entry.alphaMask >>> 0;
    u32Out[off + 2] = entry.materialId >>> 0;
    u32Out[off + 3] = 0;
  }
}
