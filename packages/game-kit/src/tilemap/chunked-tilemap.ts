import type { ColliderExConfig, MeshData, MeshHandle, TextureHandle } from 'hyperion-engine';
import {
  encodeCompoundBoxes,
  encodePolyline,
  mergeSolidRects,
  traceGridContours,
} from './geometry';
import type {
  TileCell,
  TileLayerData,
  TilemapColliderMode,
  TilemapData,
  TilesetData,
} from './types';

export interface TilemapEntityLike {
  mesh2D(handle: MeshHandle): this;
  texture(handle: TextureHandle): this;
  position(x: number, y: number, z?: number): this;
  scale(x: number, y: number, z?: number): this;
  depth(d: number): this;
  boundingRadius(radius: number): this;
  transparent(): this;
  visible(v: boolean): this;
  tint(r: number, g: number, b: number, a?: number): this;
  castsShadow(enabled?: boolean): this;
  occluderLayers(mask: number | undefined): this;
  rigidBody(type: 'dynamic' | 'static' | 'kinematic' | 'kinematicVelocity'): this;
  collider(shape: 'box', opts: { width: number; height: number; sensor?: boolean; friction?: number; restitution?: number; groups?: { membership: number; filter: number }; events?: { collision?: boolean; contactForce?: boolean } }): this;
  colliderEx(config: ColliderExConfig): this;
  friction?(f: number): this;
  restitution?(r: number): this;
  collisionGroups?(membership: number, filter: number): this;
  oneWayPlatform?(nx: number, ny: number, enabled?: boolean): this;
  destroy(): void;
}

export interface TilemapEngineLike {
  createMesh(data: MeshData): MeshHandle;
  updateMesh(handle: MeshHandle, data: MeshData): boolean;
  destroyMesh(handle: MeshHandle): boolean;
  spawn(opts?: { mode?: '2d' | '3d' }): TilemapEntityLike;
}

export interface ChunkedTilemapOptions {
  /** Tiles per spatial chunk edge (default `16`). */
  readonly chunkSize?: number;
  /** World units per tile width (default `1`). Height scales proportionally unless `tileUnitHeight` is set. */
  readonly tileUnitSize?: number;
  readonly tileUnitHeight?: number;
  /** World-space origin `(originX, originY)` of the map's bottom-left corner (default `(0, 0)`). */
  readonly originX?: number;
  readonly originY?: number;
  /** Base depth of layer 0 (default `0`). Higher layers subtract `depthStep` so they render closer to camera. */
  readonly baseDepth?: number;
  readonly depthStep?: number;
  /** Extra world margin around camera viewport before hiding chunks (default `1`). */
  readonly cullMargin?: number;
  /** Inset tile UVs by this fraction of a texel to avoid bleeding (default `0.002`). */
  readonly uvInsetPx?: number;
}

export interface TilemapColliderOptions {
  readonly mode?: TilemapColliderMode;
  readonly layers?: readonly string[];
  readonly solidPredicate?: (cell: TileCell, layer: TileLayerData, col: number, row: number) => boolean;
  readonly oneWay?: boolean;
  readonly friction?: number;
  readonly restitution?: number;
  readonly groups?: { readonly membership: number; readonly filter: number };
  readonly events?: { readonly collision?: boolean; readonly contactForce?: boolean };
}

export interface TilemapOccluderOptions {
  readonly layers?: readonly string[];
  readonly solidPredicate?: (cell: TileCell, layer: TileLayerData, col: number, row: number) => boolean;
  readonly occluderLayers?: number;
  readonly depthOffset?: number;
  readonly color?: readonly [number, number, number, number];
}

export interface CameraBoundsLike {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface ChunkRecord {
  readonly layerIndex: number;
  readonly tilesetIndex: number;
  readonly chunkX: number;
  readonly chunkY: number;
  readonly startCol: number;
  readonly startRow: number;
  readonly endCol: number;
  readonly endRow: number;
  readonly baseCenterX: number;
  readonly baseCenterY: number;
  readonly halfW: number;
  readonly halfH: number;
  readonly parallaxX: number;
  readonly parallaxY: number;
  readonly meshHandle: MeshHandle;
  readonly entity: TilemapEntityLike;
  hasAnimatedTiles: boolean;
  dirty: boolean;
}

interface AnimTracker {
  readonly tilesetIndex: number;
  readonly baseTileId: number;
  readonly frames: readonly { readonly tileId: number; readonly durationMs: number }[];
  frameIdx: number;
  elapsedMs: number;
  currentTileId: number;
}

/** Compute transformed `[u, v]` image-space corners for a tile under Tiled flip flags. */
function computeFlippedTileCorners(
  localX: number,
  localY: number,
  flipH: boolean,
  flipV: boolean,
  flipD: boolean,
): [number, number] {
  let x = localX;
  let y = localY;
  if (flipH) x = 1 - x;
  if (flipV) y = 1 - y;
  if (flipD) {
    const tmp = x;
    x = y;
    y = tmp;
  }
  return [x, y];
}

/**
 * GPU chunked tilemap renderer and physics/shadow builder for Hyperion Engine.
 *
 * Groups tiles into `chunkSize × chunkSize` `Mesh2D` chunks (1 draw call per chunk),
 * applies frustum culling, camera parallax, animated tile updates via `updateMesh`,
 * greedy-merged `compound` / `polyline` / `boxes` colliders, and merged shadow occluders.
 */
export class ChunkedTilemap implements Disposable {
  readonly data: TilemapData;
  readonly tileUnitW: number;
  readonly tileUnitH: number;
  readonly originX: number;
  readonly originY: number;
  readonly chunkSize: number;

  private readonly engine: TilemapEngineLike;
  private readonly tilesetTextures: ReadonlyMap<number, TextureHandle>;
  private readonly baseDepth: number;
  private readonly depthStep: number;
  private readonly cullMargin: number;
  private readonly uvInsetPx: number;

  private readonly chunks: ChunkRecord[] = [];
  private readonly chunkLookup = new Map<string, ChunkRecord>();
  private readonly animTrackers: AnimTracker[] = [];
  private readonly animCurrentId = new Map<string, number>();
  private readonly colliders: TilemapEntityLike[] = [];
  private readonly occluders: TilemapEntityLike[] = [];
  private disposed = false;

  constructor(
    engine: TilemapEngineLike,
    data: TilemapData,
    tilesetTextures: ReadonlyMap<number, TextureHandle>,
    opts: ChunkedTilemapOptions = {},
  ) {
    this.engine = engine;
    this.data = data;
    this.tilesetTextures = tilesetTextures;
    this.chunkSize = Math.max(1, Math.floor(opts.chunkSize ?? 16));
    this.tileUnitW = opts.tileUnitSize ?? 1;
    this.tileUnitH = opts.tileUnitHeight ?? (this.tileUnitW * (data.tileHeight / Math.max(1, data.tileWidth)));
    this.originX = opts.originX ?? 0;
    this.originY = opts.originY ?? 0;
    this.baseDepth = opts.baseDepth ?? 0;
    this.depthStep = opts.depthStep ?? 0.1;
    this.cullMargin = opts.cullMargin ?? 1;
    this.uvInsetPx = opts.uvInsetPx ?? 0.002;

    // Register animated tile trackers
    for (let tsIdx = 0; tsIdx < data.tilesets.length; tsIdx++) {
      const ts = data.tilesets[tsIdx];
      for (const [baseTileId, frames] of ts.animations.entries()) {
        if (frames.length <= 1) continue;
        const firstId = frames[0].tileId;
        this.animTrackers.push({
          tilesetIndex: tsIdx,
          baseTileId,
          frames,
          frameIdx: 0,
          elapsedMs: 0,
          currentTileId: firstId,
        });
        this.animCurrentId.set(`${tsIdx}:${baseTileId}`, firstId);
      }
    }

    // Build chunks for every visible tile layer
    for (let layerIdx = 0; layerIdx < data.layers.length; layerIdx++) {
      const layer = data.layers[layerIdx];
      if (!layer.visible) continue;
      const chunksX = Math.ceil(layer.width / this.chunkSize);
      const chunksY = Math.ceil(layer.height / this.chunkSize);
      const depth = this.baseDepth - layerIdx * this.depthStep;

      for (let cy = 0; cy < chunksY; cy++) {
        for (let cx = 0; cx < chunksX; cx++) {
          const startCol = cx * this.chunkSize;
          const startRow = cy * this.chunkSize;
          const endCol = Math.min(layer.width, startCol + this.chunkSize);
          const endRow = Math.min(layer.height, startRow + this.chunkSize);

          // Discover tilesets referenced in this chunk
          const usedTilesets = new Set<number>();
          for (let r = startRow; r < endRow; r++) {
            for (let c = startCol; c < endCol; c++) {
              const cell = layer.cells[r * layer.width + c];
              if (cell && this.tilesetTextures.has(cell.tilesetIndex)) {
                usedTilesets.add(cell.tilesetIndex);
              }
            }
          }

          for (const tsIdx of usedTilesets) {
            const tex = this.tilesetTextures.get(tsIdx)!;
            const worldMinX = this.originX + startCol * this.tileUnitW + (layer.offsetX / Math.max(1, data.tileWidth)) * this.tileUnitW;
            const worldMaxX = this.originX + endCol * this.tileUnitW + (layer.offsetX / Math.max(1, data.tileWidth)) * this.tileUnitW;
            const worldMinY = this.originY + (layer.height - endRow) * this.tileUnitH - (layer.offsetY / Math.max(1, data.tileHeight)) * this.tileUnitH;
            const worldMaxY = this.originY + (layer.height - startRow) * this.tileUnitH - (layer.offsetY / Math.max(1, data.tileHeight)) * this.tileUnitH;
            const centerX = (worldMinX + worldMaxX) * 0.5;
            const centerY = (worldMinY + worldMaxY) * 0.5;
            const halfW = (worldMaxX - worldMinX) * 0.5;
            const halfH = (worldMaxY - worldMinY) * 0.5;
            const radius = Math.hypot(halfW, halfH) + 0.05;

            const built = this.buildChunkMesh(layer, tsIdx, startCol, startRow, endCol, endRow, centerX, centerY);
            const mh = this.engine.createMesh(built.mesh);
            const ent = this.engine
              .spawn({ mode: '2d' })
              .mesh2D(mh)
              .texture(tex)
              .position(centerX, centerY)
              .depth(depth)
              .boundingRadius(radius)
              .transparent();

            const rec: ChunkRecord = {
              layerIndex: layerIdx,
              tilesetIndex: tsIdx,
              chunkX: cx,
              chunkY: cy,
              startCol,
              startRow,
              endCol,
              endRow,
              baseCenterX: centerX,
              baseCenterY: centerY,
              halfW,
              halfH,
              parallaxX: layer.parallaxX,
              parallaxY: layer.parallaxY,
              meshHandle: mh,
              entity: ent,
              hasAnimatedTiles: built.hasAnimated,
              dirty: false,
            };
            this.chunks.push(rec);
            this.chunkLookup.set(`${layerIdx}:${tsIdx}:${cx}:${cy}`, rec);
          }
        }
      }
    }
  }

  get chunkCount(): number {
    return this.chunks.length;
  }

  get worldWidth(): number {
    return this.data.width * this.tileUnitW;
  }

  get worldHeight(): number {
    return this.data.height * this.tileUnitH;
  }

  /** Advance tile animations, update parallax positions, and frustum-cull chunks against `camera`. */
  update(dtSeconds: number, camera?: CameraBoundsLike): void {
    if (this.disposed) return;

    // 1. Advance animated tiles
    const dtMs = dtSeconds * 1000;
    if (dtMs > 0 && this.animTrackers.length > 0) {
      const changedTilesets = new Set<number>();
      for (let i = 0; i < this.animTrackers.length; i++) {
        const tr = this.animTrackers[i];
        tr.elapsedMs += dtMs;
        let safety = 0;
        while (safety < 64) {
          safety++;
          const curDur = Math.max(1, tr.frames[tr.frameIdx].durationMs);
          if (tr.elapsedMs + 1e-6 < curDur) break;
          tr.elapsedMs -= curDur;
          tr.frameIdx = (tr.frameIdx + 1) % tr.frames.length;
          const nextId = tr.frames[tr.frameIdx].tileId;
          if (nextId !== tr.currentTileId) {
            tr.currentTileId = nextId;
            this.animCurrentId.set(`${tr.tilesetIndex}:${tr.baseTileId}`, nextId);
            changedTilesets.add(tr.tilesetIndex);
          }
        }
      }
      if (changedTilesets.size > 0) {
        for (let i = 0; i < this.chunks.length; i++) {
          const ch = this.chunks[i];
          if (ch.hasAnimatedTiles && changedTilesets.has(ch.tilesetIndex)) {
            ch.dirty = true;
          }
        }
      }
    }

    // 2. Rebuild dirty chunks + apply parallax + frustum cull
    const camMinX = camera ? camera.x - camera.width * 0.5 - this.cullMargin : -Infinity;
    const camMaxX = camera ? camera.x + camera.width * 0.5 + this.cullMargin : Infinity;
    const camMinY = camera ? camera.y - camera.height * 0.5 - this.cullMargin : -Infinity;
    const camMaxY = camera ? camera.y + camera.height * 0.5 + this.cullMargin : Infinity;

    for (let i = 0; i < this.chunks.length; i++) {
      const ch = this.chunks[i];
      if (ch.dirty) {
        ch.dirty = false;
        const layer = this.data.layers[ch.layerIndex];
        const built = this.buildChunkMesh(
          layer,
          ch.tilesetIndex,
          ch.startCol,
          ch.startRow,
          ch.endCol,
          ch.endRow,
          ch.baseCenterX,
          ch.baseCenterY,
        );
        ch.hasAnimatedTiles = built.hasAnimated;
        this.engine.updateMesh(ch.meshHandle, built.mesh);
      }

      let px = ch.baseCenterX;
      let py = ch.baseCenterY;
      if (camera) {
        if (ch.parallaxX !== 1) px += camera.x * (1 - ch.parallaxX);
        if (ch.parallaxY !== 1) py += camera.y * (1 - ch.parallaxY);
        if (ch.parallaxX !== 1 || ch.parallaxY !== 1) {
          ch.entity.position(px, py);
        }
        const visible =
          px + ch.halfW >= camMinX &&
          px - ch.halfW <= camMaxX &&
          py + ch.halfH >= camMinY &&
          py - ch.halfH <= camMaxY;
        ch.entity.visible(visible);
      }
    }
  }

  /** Modify a tile at runtime and rebuild only its owning GPU chunk immediately. */
  setTile(layerName: string, col: number, row: number, cell: TileCell | null): boolean {
    if (this.disposed) return false;
    const layerIdx = this.data.layers.findIndex((l) => l.name === layerName);
    if (layerIdx < 0) return false;
    const layer = this.data.layers[layerIdx];
    if (col < 0 || row < 0 || col >= layer.width || row >= layer.height) return false;

    const prev = layer.cells[row * layer.width + col];
    layer.cells[row * layer.width + col] = cell;

    const cx = Math.floor(col / this.chunkSize);
    const cy = Math.floor(row / this.chunkSize);
    const rebuildKey = (tsIdx: number) => `${layerIdx}:${tsIdx}:${cx}:${cy}`;

    if (prev) {
      const ch = this.chunkLookup.get(rebuildKey(prev.tilesetIndex));
      if (ch) this.rebuildChunkNow(ch);
    }
    if (cell && (!prev || cell.tilesetIndex !== prev.tilesetIndex)) {
      const existing = this.chunkLookup.get(rebuildKey(cell.tilesetIndex));
      if (existing) {
        this.rebuildChunkNow(existing);
      } else if (this.tilesetTextures.has(cell.tilesetIndex)) {
        // Lazily spawn a new chunk for this tileset
        const tex = this.tilesetTextures.get(cell.tilesetIndex)!;
        const startCol = cx * this.chunkSize;
        const startRow = cy * this.chunkSize;
        const endCol = Math.min(layer.width, startCol + this.chunkSize);
        const endRow = Math.min(layer.height, startRow + this.chunkSize);
        const worldMinX = this.originX + startCol * this.tileUnitW;
        const worldMaxX = this.originX + endCol * this.tileUnitW;
        const worldMinY = this.originY + (layer.height - endRow) * this.tileUnitH;
        const worldMaxY = this.originY + (layer.height - startRow) * this.tileUnitH;
        const centerX = (worldMinX + worldMaxX) * 0.5;
        const centerY = (worldMinY + worldMaxY) * 0.5;
        const halfW = (worldMaxX - worldMinX) * 0.5;
        const halfH = (worldMaxY - worldMinY) * 0.5;
        const built = this.buildChunkMesh(layer, cell.tilesetIndex, startCol, startRow, endCol, endRow, centerX, centerY);
        const mh = this.engine.createMesh(built.mesh);
        const ent = this.engine
          .spawn({ mode: '2d' })
          .mesh2D(mh)
          .texture(tex)
          .position(centerX, centerY)
          .depth(this.baseDepth - layerIdx * this.depthStep)
          .boundingRadius(Math.hypot(halfW, halfH) + 0.05)
          .transparent();
        const rec: ChunkRecord = {
          layerIndex: layerIdx,
          tilesetIndex: cell.tilesetIndex,
          chunkX: cx,
          chunkY: cy,
          startCol,
          startRow,
          endCol,
          endRow,
          baseCenterX: centerX,
          baseCenterY: centerY,
          halfW,
          halfH,
          parallaxX: layer.parallaxX,
          parallaxY: layer.parallaxY,
          meshHandle: mh,
          entity: ent,
          hasAnimatedTiles: built.hasAnimated,
          dirty: false,
        };
        this.chunks.push(rec);
        this.chunkLookup.set(rebuildKey(cell.tilesetIndex), rec);
      }
    }
    return true;
  }

  /** Build merged static physics colliders (`'compound'` | `'polyline'` | `'boxes'`). */
  buildColliders(opts: TilemapColliderOptions = {}): TilemapEntityLike[] {
    const mode = opts.mode ?? 'compound';
    const solid = this.computeSolidMask(opts.layers, opts.solidPredicate);
    const created: TilemapEntityLike[] = [];
    const mapH = this.data.height;

    const applyCommon = (ent: TilemapEntityLike): void => {
      if (opts.friction !== undefined && ent.friction) ent.friction(opts.friction);
      if (opts.restitution !== undefined && ent.restitution) ent.restitution(opts.restitution);
      if (opts.groups && ent.collisionGroups) ent.collisionGroups(opts.groups.membership, opts.groups.filter);
      if (opts.oneWay && ent.oneWayPlatform) ent.oneWayPlatform(0, 1, true);
    };

    if (mode === 'polyline') {
      const loops = traceGridContours(solid, this.data.width, this.data.height);
      for (const loop of loops) {
        const worldPts: Array<[number, number]> = loop.map(([gx, gy]) => [
          this.originX + gx * this.tileUnitW,
          this.originY + (mapH - gy) * this.tileUnitH,
        ]);
        const ent = this.engine
          .spawn({ mode: '2d' })
          .rigidBody('static')
          .colliderEx({
            shape: 'polyline',
            p0: 1, // closed loop
            extra: encodePolyline(worldPts),
            events: opts.events,
          });
        applyCommon(ent);
        this.colliders.push(ent);
        created.push(ent);
      }
      return created;
    }

    const rects = mergeSolidRects(solid, this.data.width, this.data.height);
    if (rects.length === 0) return created;

    if (mode === 'boxes') {
      for (const r of rects) {
        const w = r.w * this.tileUnitW;
        const h = r.h * this.tileUnitH;
        const cx = this.originX + (r.x + r.w * 0.5) * this.tileUnitW;
        const cy = this.originY + (mapH - (r.y + r.h * 0.5)) * this.tileUnitH;
        const ent = this.engine
          .spawn({ mode: '2d' })
          .position(cx, cy)
          .rigidBody('static')
          .collider('box', {
            width: w,
            height: h,
            friction: opts.friction,
            restitution: opts.restitution,
            groups: opts.groups,
            events: opts.events,
          });
        if (opts.oneWay && ent.oneWayPlatform) ent.oneWayPlatform(0, 1, true);
        this.colliders.push(ent);
        created.push(ent);
      }
      return created;
    }

    // Default: 'compound' (batched <= 64 boxes per static entity)
    const boxSpecs = rects.map((r) => ({
      cx: this.originX + (r.x + r.w * 0.5) * this.tileUnitW,
      cy: this.originY + (mapH - (r.y + r.h * 0.5)) * this.tileUnitH,
      width: r.w * this.tileUnitW,
      height: r.h * this.tileUnitH,
    }));
    const batches = encodeCompoundBoxes(boxSpecs);
    for (const extra of batches) {
      const ent = this.engine
        .spawn({ mode: '2d' })
        .rigidBody('static')
        .colliderEx({
          shape: 'compound',
          extra,
          events: opts.events,
        });
      applyCommon(ent);
      this.colliders.push(ent);
      created.push(ent);
    }
    return created;
  }

  /**
   * Build merged shadow occluder quads (`castsShadow(true)`).
   * Note: Hyperion's `quad_occluder` requires `visible(true)` and `alpha >= 0.5`,
   * so occluders sit behind the tilemap at `baseDepth + depthOffset` (default `+0.01`).
   */
  buildOccluders(opts: TilemapOccluderOptions = {}): TilemapEntityLike[] {
    const solid = this.computeSolidMask(opts.layers, opts.solidPredicate);
    const rects = mergeSolidRects(solid, this.data.width, this.data.height);
    const created: TilemapEntityLike[] = [];
    const mapH = this.data.height;
    const depth = this.baseDepth + (opts.depthOffset ?? 0.01);
    const color = opts.color ?? [0, 0, 0, 1];

    for (const r of rects) {
      const w = r.w * this.tileUnitW;
      const h = r.h * this.tileUnitH;
      const cx = this.originX + (r.x + r.w * 0.5) * this.tileUnitW;
      const cy = this.originY + (mapH - (r.y + r.h * 0.5)) * this.tileUnitH;
      const ent = this.engine
        .spawn({ mode: '2d' })
        .position(cx, cy)
        .scale(w, h)
        .depth(depth)
        .tint(color[0], color[1], color[2], color[3])
        .castsShadow(true);
      if (opts.occluderLayers !== undefined) {
        ent.occluderLayers(opts.occluderLayers);
      }
      this.occluders.push(ent);
      created.push(ent);
    }
    return created;
  }

  /** Compute merged solid cell mask (`1` = solid) across selected layers or LDtk `solidGrid`. */
  private computeSolidMask(
    layerNames?: readonly string[],
    predicate?: (cell: TileCell, layer: TileLayerData, col: number, row: number) => boolean,
  ): Uint8Array {
    const w = this.data.width;
    const h = this.data.height;
    if (!layerNames && !predicate && this.data.solidGrid && this.data.solidGrid.length === w * h) {
      return new Uint8Array(this.data.solidGrid);
    }
    const mask = new Uint8Array(w * h);
    const filterSet = layerNames ? new Set(layerNames) : null;

    for (let li = 0; li < this.data.layers.length; li++) {
      const layer = this.data.layers[li];
      if (filterSet && !filterSet.has(layer.name)) continue;
      if (!filterSet && !layer.properties.collidable && !layer.properties.solid) continue;
      for (let r = 0; r < Math.min(h, layer.height); r++) {
        for (let c = 0; c < Math.min(w, layer.width); c++) {
          const cell = layer.cells[r * layer.width + c];
          if (!cell) continue;
          const solid = predicate ? predicate(cell, layer, c, r) : true;
          if (solid) mask[r * w + c] = 1;
        }
      }
    }
    return mask;
  }

  private rebuildChunkNow(ch: ChunkRecord): void {
    const layer = this.data.layers[ch.layerIndex];
    const built = this.buildChunkMesh(
      layer,
      ch.tilesetIndex,
      ch.startCol,
      ch.startRow,
      ch.endCol,
      ch.endRow,
      ch.baseCenterX,
      ch.baseCenterY,
    );
    ch.hasAnimatedTiles = built.hasAnimated;
    this.engine.updateMesh(ch.meshHandle, built.mesh);
  }

  private buildChunkMesh(
    layer: TileLayerData,
    tsIdx: number,
    startCol: number,
    startRow: number,
    endCol: number,
    endRow: number,
    centerX: number,
    centerY: number,
  ): { readonly mesh: MeshData; readonly hasAnimated: boolean } {
    const ts: TilesetData = this.data.tilesets[tsIdx];
    const mapH = layer.height;
    const tw = this.tileUnitW;
    const th = this.tileUnitH;
    const offX = (layer.offsetX / Math.max(1, this.data.tileWidth)) * tw;
    const offY = (layer.offsetY / Math.max(1, this.data.tileHeight)) * th;
    const opacity = layer.opacity;
    const insetU = this.uvInsetPx / Math.max(1, ts.imageWidth);
    const insetV = this.uvInsetPx / Math.max(1, ts.imageHeight);

    let tileCount = 0;
    for (let r = startRow; r < endRow; r++) {
      for (let c = startCol; c < endCol; c++) {
        const cell = layer.cells[r * layer.width + c];
        if (cell && cell.tilesetIndex === tsIdx) tileCount++;
      }
    }

    const vertices = new Float32Array(tileCount * 4 * 8);
    const useU32 = tileCount * 4 > 65535;
    const indices = useU32 ? new Uint32Array(tileCount * 6) : new Uint16Array(tileCount * 6);
    let cursor = 0;
    let hasAnimated = false;

    for (let r = startRow; r < endRow; r++) {
      for (let c = startCol; c < endCol; c++) {
        const cell = layer.cells[r * layer.width + c];
        if (!cell || cell.tilesetIndex !== tsIdx) continue;

        let localId = cell.localId;
        const animKey = `${tsIdx}:${localId}`;
        const animTile = this.animCurrentId.get(animKey);
        if (animTile !== undefined) {
          localId = animTile;
          hasAnimated = true;
        }

        const tc = localId % ts.columns;
        const tr = Math.floor(localId / ts.columns);
        const px = ts.margin + tc * (ts.tileWidth + ts.spacing);
        const py = ts.margin + tr * (ts.tileHeight + ts.spacing);

        const u0 = px / ts.imageWidth + insetU;
        const imgV0 = py / ts.imageHeight + insetV;
        const u1 = (px + ts.tileWidth) / ts.imageWidth - insetU;
        const imgV1 = (py + ts.tileHeight) / ts.imageHeight - insetV;

        const [tlx, tly] = computeFlippedTileCorners(0, 0, cell.flipH, cell.flipV, cell.flipD);
        const [trx, try_] = computeFlippedTileCorners(1, 0, cell.flipH, cell.flipV, cell.flipD);
        const [brx, bry] = computeFlippedTileCorners(1, 1, cell.flipH, cell.flipV, cell.flipD);
        const [blx, bly] = computeFlippedTileCorners(0, 1, cell.flipH, cell.flipV, cell.flipD);

        const uTL = u0 + tlx * (u1 - u0);
        const vTL = 1 - (imgV0 + tly * (imgV1 - imgV0));
        const uTR = u0 + trx * (u1 - u0);
        const vTR = 1 - (imgV0 + try_ * (imgV1 - imgV0));
        const uBR = u0 + brx * (u1 - u0);
        const vBR = 1 - (imgV0 + bry * (imgV1 - imgV0));
        const uBL = u0 + blx * (u1 - u0);
        const vBL = 1 - (imgV0 + bly * (imgV1 - imgV0));

        const x0 = this.originX + c * tw + offX - centerX;
        const x1 = x0 + tw;
        const y0 = this.originY + (mapH - 1 - r) * th - offY - centerY;
        const y1 = y0 + th;

        const vb = cursor * 32;
        // 0: TL
        vertices[vb + 0] = x0; vertices[vb + 1] = y1; vertices[vb + 2] = uTL; vertices[vb + 3] = vTL;
        vertices[vb + 4] = 1; vertices[vb + 5] = 1; vertices[vb + 6] = 1; vertices[vb + 7] = opacity;
        // 1: TR
        vertices[vb + 8] = x1; vertices[vb + 9] = y1; vertices[vb + 10] = uTR; vertices[vb + 11] = vTR;
        vertices[vb + 12] = 1; vertices[vb + 13] = 1; vertices[vb + 14] = 1; vertices[vb + 15] = opacity;
        // 2: BR
        vertices[vb + 16] = x1; vertices[vb + 17] = y0; vertices[vb + 18] = uBR; vertices[vb + 19] = vBR;
        vertices[vb + 20] = 1; vertices[vb + 21] = 1; vertices[vb + 22] = 1; vertices[vb + 23] = opacity;
        // 3: BL
        vertices[vb + 24] = x0; vertices[vb + 25] = y0; vertices[vb + 26] = uBL; vertices[vb + 27] = vBL;
        vertices[vb + 28] = 1; vertices[vb + 29] = 1; vertices[vb + 30] = 1; vertices[vb + 31] = opacity;

        const ib = cursor * 6;
        const baseV = cursor * 4;
        indices[ib + 0] = baseV;
        indices[ib + 1] = baseV + 2;
        indices[ib + 2] = baseV + 1;
        indices[ib + 3] = baseV;
        indices[ib + 4] = baseV + 3;
        indices[ib + 5] = baseV + 2;
        cursor++;
      }
    }

    return { mesh: { vertices, indices }, hasAnimated };
  }

  destroy(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (let i = 0; i < this.chunks.length; i++) {
      this.chunks[i].entity.destroy();
      this.engine.destroyMesh(this.chunks[i].meshHandle);
    }
    for (let i = 0; i < this.colliders.length; i++) this.colliders[i].destroy();
    for (let i = 0; i < this.occluders.length; i++) this.occluders[i].destroy();
    this.chunks.length = 0;
    this.colliders.length = 0;
    this.occluders.length = 0;
    this.chunkLookup.clear();
  }

  [Symbol.dispose](): void {
    this.destroy();
  }
}
