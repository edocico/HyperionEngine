/**
 * SpatialGrid — zero-alloc uniform 2D spatial hash grid.
 *
 * Flat Int32Array backing store (zero GC pressure).
 * Three-pass rebuild: count, prefix-sum, scatter.
 * Bounds-based multi-cell insertion (center +/- radius).
 * 3x3 neighborhood query with sort+compact dedup.
 *
 * Designed for the engine's SoA bounds format: Float32Array stride 4 (x, y, z, radius).
 */

import {
  RenderPrimitiveType,
  RENDER_META_HIDDEN_BIT,
  RENDER_META_PRIM_TYPE_MASK,
} from './protocol.generated';

/**
 * Upper bound on finite bounding radii handled by CPU spatial indexing and
 * debug bounds visualization. Directional/global Light2D entities carry
 * `f32::MAX` (~3.4e38) so GPU frustum culling never drops them; inserting them
 * into SpatialGrid or generating wireframes overflows cell/vertex math.
 */
export const MAX_FINITE_BOUND_RADIUS = 1e15;

/**
 * Returns `true` when entity `index` should be skipped by bounding-sphere
 * consumers (`SpatialGrid`, `BoundsVisualizerPass`): non-positive, non-finite,
 * or oversized (`> MAX_FINITE_BOUND_RADIUS`) radius, non-finite center, or
 * (when `renderMeta` is provided) `Hidden` / `Light2D` entities.
 */
export function shouldSkipBoundEntity(
  bounds: Float32Array,
  index: number,
  renderMeta?: Uint32Array,
): boolean {
  const base = index * 4;
  const cx = bounds[base];
  const cy = bounds[base + 1];
  const r = bounds[base + 3];
  if (!Number.isFinite(r) || r <= 0 || r > MAX_FINITE_BOUND_RADIUS) return true;
  if (!Number.isFinite(cx) || !Number.isFinite(cy)) return true;

  if (renderMeta !== undefined) {
    const metaOffset = index * 2 + 1;
    if (metaOffset < renderMeta.length) {
      const meta1 = renderMeta[metaOffset];
      if ((meta1 & RENDER_META_HIDDEN_BIT) !== 0) return true;
      if ((meta1 & RENDER_META_PRIM_TYPE_MASK) === RenderPrimitiveType.Light2D) return true;
    }
  }
  return false;
}

export interface QueryResult {
  readonly indices: Int32Array;
  readonly count: number;
}

function nextPowerOf2(v: number): number {
  v = Math.max(v, 1);
  v--;
  v |= v >> 1;
  v |= v >> 2;
  v |= v >> 4;
  v |= v >> 8;
  v |= v >> 16;
  return v + 1;
}

export class SpatialGrid {
  private readonly maxCells: number;
  private readonly cellMask: number;

  /** Per-cell entry count (used during rebuild). */
  private readonly cellCounts: Int32Array;
  /** Exclusive prefix sum of cellCounts — start offset for each cell's entries. */
  private readonly cellOffsets: Int32Array;
  /** Scattered entity indices, indexed by cellOffsets. May be reallocated on overflow. */
  private cellEntities: Int32Array;
  /** Reusable output buffer for query results. */
  private readonly queryBuffer: Int32Array;

  /** Current cell size (world units). Updated on rebuild. */
  private cellSize = 1;
  /** Inverse cell size for fast division. */
  private invCellSize = 1;
  /** Total entries scattered in current build. */
  private totalEntries = 0;
  /** Current entity count in grid. */
  private entityCount = 0;

  /** Last bounds buffer passed to `rebuild()` (used by linear fallback on huge `queryRect`/`queryCircle`). */
  private lastBounds: Float32Array | null = null;
  private lastRenderMeta: Uint32Array | undefined = undefined;

  constructor(maxEntities: number) {
    this.maxCells = nextPowerOf2(maxEntities * 2);
    this.cellMask = this.maxCells - 1;

    this.cellCounts = new Int32Array(this.maxCells);
    this.cellOffsets = new Int32Array(this.maxCells);
    // Conservative: each entity can span up to ~4 cells on average (2x2 overlap).
    this.cellEntities = new Int32Array(maxEntities * 4);
    this.queryBuffer = new Int32Array(maxEntities);
  }

  /**
   * Hash cell coordinates to a bucket index.
   * Uses well-distributed multiplicative hash with power-of-2 modulo.
   */
  private hash(ix: number, iy: number): number {
    return (Math.imul(ix, 92837111) ^ Math.imul(iy, 689287499)) & this.cellMask;
  }

  /**
   * Rebuild the grid from SoA bounds data.
   * @param bounds Float32Array with stride 4: [x, y, z, radius] per entity
   * @param entityCount Number of entities in the bounds array
   * @param renderMeta Optional SoA render metadata (2 u32/entity); when given, Hidden and Light2D entities are skipped
   */
  rebuild(bounds: Float32Array, entityCount: number, renderMeta?: Uint32Array): void {
    this.entityCount = entityCount;
    this.lastBounds = bounds;
    this.lastRenderMeta = renderMeta;

    if (entityCount === 0) {
      this.totalEntries = 0;
      return;
    }

    // --- Compute AABB of all entities to determine world area ---
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let validCount = 0;

    for (let i = 0; i < entityCount; i++) {
      if (shouldSkipBoundEntity(bounds, i, renderMeta)) continue;
      validCount++;
      const base = i * 4;
      const cx = bounds[base];
      const cy = bounds[base + 1];
      const r = bounds[base + 3];
      const lo_x = cx - r;
      const lo_y = cy - r;
      const hi_x = cx + r;
      const hi_y = cy + r;
      if (lo_x < minX) minX = lo_x;
      if (lo_y < minY) minY = lo_y;
      if (hi_x > maxX) maxX = hi_x;
      if (hi_y > maxY) maxY = hi_y;
    }

    if (validCount === 0) {
      this.totalEntries = 0;
      return;
    }

    const worldW = maxX - minX;
    const worldH = maxY - minY;
    const worldArea = Math.max(worldW * worldH, 1);

    // Cell size: sqrt(worldArea / entityCount) * 2
    this.cellSize = Math.max(Math.sqrt(worldArea / validCount) * 2, 1);
    this.invCellSize = 1 / this.cellSize;

    // --- Pass 1: Count entries per cell ---
    this.cellCounts.fill(0);

    for (let i = 0; i < entityCount; i++) {
      if (shouldSkipBoundEntity(bounds, i, renderMeta)) continue;

      const base = i * 4;
      const cx = bounds[base];
      const cy = bounds[base + 1];
      const r = bounds[base + 3];
      const cellMinX = Math.floor((cx - r) * this.invCellSize);
      const cellMinY = Math.floor((cy - r) * this.invCellSize);
      const cellMaxX = Math.floor((cx + r) * this.invCellSize);
      const cellMaxY = Math.floor((cy + r) * this.invCellSize);

      for (let gx = cellMinX; gx <= cellMaxX; gx++) {
        for (let gy = cellMinY; gy <= cellMaxY; gy++) {
          const h = this.hash(gx, gy);
          this.cellCounts[h]++;
        }
      }
    }

    // --- Pass 2: Exclusive prefix sum on cellCounts -> cellOffsets ---
    let sum = 0;
    for (let i = 0; i < this.maxCells; i++) {
      this.cellOffsets[i] = sum;
      sum += this.cellCounts[i];
    }
    this.totalEntries = sum;

    // Realloc if prefix sum exceeds buffer capacity (pathological: entities >> cell size)
    if (sum > this.cellEntities.length) {
      this.cellEntities = new Int32Array(sum);
    }

    // --- Pass 3: Scatter entity indices into cellEntities ---
    // Reset counts to use as running insert cursors
    this.cellCounts.fill(0);

    for (let i = 0; i < entityCount; i++) {
      if (shouldSkipBoundEntity(bounds, i, renderMeta)) continue;

      const base = i * 4;
      const cx = bounds[base];
      const cy = bounds[base + 1];
      const r = bounds[base + 3];
      const cellMinX = Math.floor((cx - r) * this.invCellSize);
      const cellMinY = Math.floor((cy - r) * this.invCellSize);
      const cellMaxX = Math.floor((cx + r) * this.invCellSize);
      const cellMaxY = Math.floor((cy + r) * this.invCellSize);

      for (let gx = cellMinX; gx <= cellMaxX; gx++) {
        for (let gy = cellMinY; gy <= cellMaxY; gy++) {
          const h = this.hash(gx, gy);
          const offset = this.cellOffsets[h] + this.cellCounts[h];
          this.cellEntities[offset] = i;
          this.cellCounts[h]++;
        }
      }
    }
  }

  /**
   * Query the grid for candidate entity indices near a world-space point.
   * Scans a 3x3 neighborhood of cells around the query position.
   * Returns deduplicated results via sort+compact.
   *
   * **Aliasing warning:** The returned `indices` buffer is reused across calls.
   * Contents are invalidated on the next call to `query()`. Copy the subarray
   * (`indices.subarray(0, count).slice()`) if you need to retain results.
   *
   * @param wx World-space X coordinate
   * @param wy World-space Y coordinate
   * @returns QueryResult with indices subarray and count
   */
  query(wx: number, wy: number): QueryResult {
    if (this.entityCount === 0 || this.totalEntries === 0) {
      return { indices: this.queryBuffer, count: 0 };
    }

    const cellX = Math.floor(wx * this.invCellSize);
    const cellY = Math.floor(wy * this.invCellSize);

    let writePos = 0;

    // Scan 3x3 neighborhood
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const h = this.hash(cellX + dx, cellY + dy);
        const start = this.cellOffsets[h];
        const count = this.cellCounts[h];
        for (let k = 0; k < count; k++) {
          const offset = start + k;
          if (offset < this.cellEntities.length && writePos < this.queryBuffer.length) {
            this.queryBuffer[writePos++] = this.cellEntities[offset];
          }
        }
      }
    }

    if (writePos === 0) {
      return { indices: this.queryBuffer, count: 0 };
    }

    // Dedup via sort + compact
    const sub = this.queryBuffer.subarray(0, writePos);
    sub.sort();

    let unique = 1;
    for (let i = 1; i < writePos; i++) {
      if (sub[i] !== sub[i - 1]) {
        sub[unique++] = sub[i];
      }
    }

    return { indices: this.queryBuffer, count: unique };
  }

  /**
   * Zero-alloc AABB broadphase query returning deduplicated candidate entity indices.
   * Falls back cleanly to a linear radius-overlap scan when the spanned cell count
   * exceeds `maxCells` (e.g. giant marquee boxes).
   */
  queryRect(minX: number, minY: number, maxX: number, maxY: number): QueryResult {
    if (this.entityCount === 0 || this.totalEntries === 0) {
      return { indices: this.queryBuffer, count: 0 };
    }
    const loX = Math.min(minX, maxX);
    const hiX = Math.max(minX, maxX);
    const loY = Math.min(minY, maxY);
    const hiY = Math.max(minY, maxY);

    const cellMinX = Math.floor(loX * this.invCellSize);
    const cellMaxX = Math.floor(hiX * this.invCellSize);
    const cellMinY = Math.floor(loY * this.invCellSize);
    const cellMaxY = Math.floor(hiY * this.invCellSize);
    const spanX = cellMaxX - cellMinX + 1;
    const spanY = cellMaxY - cellMinY + 1;

    let writePos = 0;
    if (spanX * spanY > this.maxCells && this.lastBounds) {
      const bounds = this.lastBounds;
      const meta = this.lastRenderMeta;
      for (let i = 0; i < this.entityCount; i++) {
        if (shouldSkipBoundEntity(bounds, i, meta)) continue;
        const base = i * 4;
        const cx = bounds[base];
        const cy = bounds[base + 1];
        const r = bounds[base + 3];
        if (cx + r >= loX && cx - r <= hiX && cy + r >= loY && cy - r <= hiY) {
          if (writePos < this.queryBuffer.length) {
            this.queryBuffer[writePos++] = i;
          }
        }
      }
      return { indices: this.queryBuffer, count: writePos };
    }

    for (let gx = cellMinX; gx <= cellMaxX; gx++) {
      for (let gy = cellMinY; gy <= cellMaxY; gy++) {
        const h = this.hash(gx, gy);
        const start = this.cellOffsets[h];
        const count = this.cellCounts[h];
        for (let k = 0; k < count; k++) {
          const offset = start + k;
          if (offset < this.cellEntities.length && writePos < this.queryBuffer.length) {
            this.queryBuffer[writePos++] = this.cellEntities[offset];
          }
        }
      }
    }

    if (writePos === 0) {
      return { indices: this.queryBuffer, count: 0 };
    }

    const sub = this.queryBuffer.subarray(0, writePos);
    sub.sort();
    let unique = 1;
    for (let i = 1; i < writePos; i++) {
      if (sub[i] !== sub[i - 1]) {
        sub[unique++] = sub[i];
      }
    }
    return { indices: this.queryBuffer, count: unique };
  }

  /**
   * Zero-alloc circle broadphase query returning deduplicated candidate entity indices.
   */
  queryCircle(cx: number, cy: number, radius: number): QueryResult {
    const r = Math.max(0, radius);
    return this.queryRect(cx - r, cy - r, cx + r, cy + r);
  }
}
