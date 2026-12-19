/**
 * CPU-side ray-sphere hit testing for entity picking.
 *
 * Casts a ray against all entity bounding spheres and returns the
 * entityId of the closest hit (smallest positive t), or null on miss.
 *
 * Works with the SoA bounds buffer format: [x, y, z, radius] per entity,
 * parallel-indexed with entityIds.
 *
 * When a SpatialGrid is provided, candidates are narrowed via a 3x3
 * neighbourhood query (typically ~10-30 entities), avoiding O(n) brute-force.
 * The brute-force path remains as fallback when no grid is supplied.
 */

import type { SpatialGrid } from './spatial-grid';
import type { ClipRect } from './types';
import {
  RenderPrimitiveType,
  RENDER_META_HIDDEN_BIT,
  RENDER_META_PRIM_TYPE_MASK,
} from './protocol.generated';

export interface Ray {
  origin: [number, number, number];
  direction: [number, number, number]; // must be normalized
}

export interface AnalyticHitOptions {
  /** World units per CSS pixel (for pixel-width `Line` primitives). */
  worldUnitsPerCssPx?: number;
  /** Optional hierarchical screen clip rect (CSS px) to test before narrowphase. */
  clipRect?: ClipRect | null;
  /** Screen CSS coordinates matching `clipRect`. */
  cssX?: number;
  cssY?: number;
  /** Optional aspect override (`width / height`) for `CircleArc` (from `ext0.w`). */
  circleAspect?: number;
}

function sdRoundedBox(
  px: number,
  py: number,
  bx: number,
  by: number,
  rBR: number,
  rTR: number,
  rBL: number,
  rTL: number,
): number {
  const rx0 = px > 0 ? rBR : rBL;
  const rx1 = px > 0 ? rTR : rTL;
  const radius = py > 0 ? rx1 : rx0;
  const cr = Math.max(0, Math.min(Math.min(bx, by), radius));
  const qx = Math.abs(px) - bx + cr;
  const qy = Math.abs(py) - by + cr;
  return Math.min(Math.max(qx, qy), 0) + Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) - cr;
}

function distToSegment(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const abx = bx - ax;
  const aby = by - ay;
  const lenSq = abx * abx + aby * aby;
  if (lenSq <= 1e-12) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * abx + (py - ay) * aby) / lenSq));
  return Math.hypot(px - (ax + abx * t), py - (ay + aby * t));
}

function distToQuadraticBezier(
  px: number,
  py: number,
  p0x: number,
  p0y: number,
  p1x: number,
  p1y: number,
  p2x: number,
  p2y: number,
  segments = 16,
): number {
  let minD = Infinity;
  let prevX = p0x;
  let prevY = p0y;
  for (let i = 1; i <= segments; i++) {
    const t = i / segments;
    const inv = 1 - t;
    const x = inv * inv * p0x + 2 * inv * t * p1x + t * t * p2x;
    const y = inv * inv * p0y + 2 * inv * t * p1y + t * t * p2y;
    const d = distToSegment(px, py, prevX, prevY, x, y);
    if (d < minD) minD = d;
    prevX = x;
    prevY = y;
  }
  return minD;
}

/**
 * Invert the 2D upper-left affine matrix of column-major `transforms[slot*16..+16]`
 * to transform world `(wx, wy)` into entity-local `(lx, ly)`.
 * Returns `null` for degenerate/singular matrices.
 */
export function worldToEntityLocal(
  wx: number,
  wy: number,
  transforms: Float32Array,
  slot: number,
): [number, number] | null {
  const o = slot * 16;
  const a = transforms[o];
  const b = transforms[o + 1];
  const c = transforms[o + 4];
  const d = transforms[o + 5];
  const tx = transforms[o + 12];
  const ty = transforms[o + 13];
  const det = a * d - b * c;
  if (!Number.isFinite(det) || Math.abs(det) <= 1e-10) return null;
  const dx = wx - tx;
  const dy = wy - ty;
  const invDet = 1 / det;
  return [(d * dx - c * dy) * invDet, (-b * dx + a * dy) * invDet];
}

/**
 * Analytic narrowphase hit test for a single entity slot against world `(wx, wy)`.
 * Handles rotation, non-uniform scale, skew, anchor/pivot, and per-primitive SDFs.
 */
export function hitTestEntityAnalytic(
  wx: number,
  wy: number,
  slot: number,
  transforms: Float32Array,
  bounds: Float32Array,
  renderMeta: Uint32Array | undefined,
  primParams: Float32Array | undefined,
  opts: AnalyticHitOptions = {},
): boolean {
  if (renderMeta !== undefined) {
    const word = renderMeta[slot * 2 + 1];
    if ((word & RENDER_META_HIDDEN_BIT) !== 0) return false;
    if ((word & RENDER_META_PRIM_TYPE_MASK) === RenderPrimitiveType.Light2D) return false;
  }

  if (opts.clipRect && opts.cssX !== undefined && opts.cssY !== undefined) {
    const cr = opts.clipRect;
    if (
      opts.cssX < cr.x
      || opts.cssY < cr.y
      || opts.cssX >= cr.x + cr.width
      || opts.cssY >= cr.y + cr.height
    ) {
      return false;
    }
  }

  const local = worldToEntityLocal(wx, wy, transforms, slot);
  if (!local) {
    // Fallback to bounding sphere when transform matrix is singular
    const bb = slot * 4;
    const dx = wx - bounds[bb];
    const dy = wy - bounds[bb + 1];
    const r = bounds[bb + 3];
    return r > 0 && dx * dx + dy * dy <= r * r;
  }
  const [lx, ly] = local;
  const primType = renderMeta !== undefined
    ? (renderMeta[slot * 2 + 1] & RENDER_META_PRIM_TYPE_MASK)
    : RenderPrimitiveType.Quad;
  const pBase = slot * 8;
  const hasParams = primParams !== undefined && pBase + 7 < primParams.length;

  switch (primType) {
    case RenderPrimitiveType.Quad:
    case RenderPrimitiveType.Gradient:
    case RenderPrimitiveType.SDFGlyph:
    case 9: // NineSlice
    case 10: // Gradient2
      return Math.abs(lx) <= 0.5 && Math.abs(ly) <= 0.5;

    case RenderPrimitiveType.Line: {
      if (!hasParams) return Math.abs(lx) <= 0.5 && Math.abs(ly) <= 0.5;
      const ax = primParams![pBase];
      const ay = primParams![pBase + 1];
      const bx = primParams![pBase + 2];
      const by = primParams![pBase + 3];
      const width = Math.max(primParams![pBase + 4], 1e-4);
      const isPixelWidth = primParams![pBase + 7] > 0.5;
      let halfW = width * 0.5;
      if (isPixelWidth && opts.worldUnitsPerCssPx !== undefined) {
        const o = slot * 16;
        const scale = Math.max(1e-4, Math.hypot(transforms[o], transforms[o + 1]));
        halfW = (width * 0.5 * opts.worldUnitsPerCssPx) / scale;
      }
      return distToSegment(lx, ly, ax, ay, bx, by) <= halfW;
    }

    case RenderPrimitiveType.BezierPath: {
      if (!hasParams) return Math.abs(lx) <= 0.5 && Math.abs(ly) <= 0.5;
      const u = lx + 0.5;
      const v = ly + 0.5;
      const p0x = primParams![pBase];
      const p0y = primParams![pBase + 1];
      const p1x = primParams![pBase + 2];
      const p1y = primParams![pBase + 3];
      const p2x = primParams![pBase + 4];
      const p2y = primParams![pBase + 5];
      const halfW = Math.max(primParams![pBase + 6], 0.01) * 0.5;
      if (u < -halfW || u > 1 + halfW || v < -halfW || v > 1 + halfW) return false;
      return distToQuadraticBezier(u, v, p0x, p0y, p1x, p1y, p2x, p2y, 16) <= halfW;
    }

    case RenderPrimitiveType.BoxShadow: {
      if (!hasParams) return Math.abs(lx) <= 0.5 && Math.abs(ly) <= 0.5;
      const w = Math.max(primParams![pBase], 1e-4);
      const h = Math.max(primParams![pBase + 1], 1e-4);
      const r = Math.max(primParams![pBase + 2], 0);
      return sdRoundedBox(lx * w, ly * h, w * 0.5, h * 0.5, r, r, r, r) <= 0;
    }

    case 7: { // RoundedRect
      if (!hasParams) return Math.abs(lx) <= 0.5 && Math.abs(ly) <= 0.5;
      const w = Math.max(primParams![pBase], 1e-4);
      const h = Math.max(primParams![pBase + 1], 1e-4);
      const rTL = primParams![pBase + 2];
      const rTR = primParams![pBase + 3];
      const rBR = primParams![pBase + 4];
      const rBL = primParams![pBase + 5];
      const strokeW = Math.max(primParams![pBase + 6], 0);
      const d = sdRoundedBox(lx * w, ly * h, w * 0.5, h * 0.5, rBR, rTR, rBL, rTL);
      return d <= strokeW * 0.5;
    }

    case 8: { // CircleArc
      if (!hasParams) return lx * lx + ly * ly <= 0.25;
      const outerR = primParams![pBase] > 0 ? primParams![pBase] : 0.5;
      const innerR = Math.max(primParams![pBase + 1], 0);
      const startA = primParams![pBase + 2];
      const sweepA = primParams![pBase + 3];
      const strokeW = Math.max(primParams![pBase + 4], 0);
      const mode = Math.round(Math.max(0, Math.min(2, primParams![pBase + 5])));
      const aspect = opts.circleAspect && opts.circleAspect > 1e-4 ? opts.circleAspect : 1;
      const px = lx * aspect;
      const py = ly;
      const scaleRef = Math.min(aspect, 1);
      const rOuter = outerR * scaleRef;
      const rInner = innerR * scaleRef;
      const dist = Math.hypot(px, py);

      const tau = Math.PI * 2;
      const rawAngle = Math.atan2(py, px) - startA;
      const wrapped = rawAngle - Math.floor(rawAngle / tau) * tau;
      const absSweep = Math.min(tau, Math.abs(sweepA));
      const isFull = absSweep <= 1e-4 || absSweep >= tau - 1e-3;
      const ang = sweepA >= 0 ? wrapped : tau - wrapped;
      if (!isFull && ang > absSweep) return false;

      if (mode === 2) {
        const wHalf = (strokeW > 0 ? strokeW * 0.5 : 0.025) * scaleRef;
        return Math.abs(dist - rOuter) <= wHalf;
      }
      if (dist > rOuter + strokeW * scaleRef * 0.5) return false;
      if (rInner > 0 && dist < rInner - strokeW * scaleRef * 0.5) return false;
      return true;
    }

    default: {
      // Mesh2D (11) and custom plugin primitives (64..127)
      return Math.abs(lx) <= 0.5 && Math.abs(ly) <= 0.5;
    }
  }
}

/**
 * Ray-sphere intersection for a single entity index.
 * Returns the smallest positive t, or -1 on miss.
 */
function raySphereT(
  ox: number, oy: number, oz: number,
  dx: number, dy: number, dz: number,
  bounds: Float32Array, i: number,
): number {
  const base = i * 4;
  const cx = bounds[base];
  const cy = bounds[base + 1];
  const cz = bounds[base + 2];
  const r = bounds[base + 3];

  const ocx = ox - cx;
  const ocy = oy - cy;
  const ocz = oz - cz;

  const b = 2 * (ocx * dx + ocy * dy + ocz * dz);
  const c = ocx * ocx + ocy * ocy + ocz * ocz - r * r;

  const discriminant = b * b - 4 * c;
  if (discriminant < 0) return -1;

  const sqrtDisc = Math.sqrt(discriminant);

  let t = (-b - sqrtDisc) / 2;
  if (t < 0) {
    t = (-b + sqrtDisc) / 2;
  }
  return t >= 0 ? t : -1;
}

/**
 * Cast a ray against entity bounding spheres and return the closest hit.
 *
 * When a {@link SpatialGrid} is provided, only candidates from the grid's
 * 3x3 neighbourhood around the ray origin are tested — O(1) amortised
 * instead of O(n). The brute-force loop is used as fallback when `grid`
 * is omitted.
 *
 * @param ray - The ray to cast (direction must be normalized).
 * @param bounds - SoA bounding data: [cx, cy, cz, r] per entity (length = entityCount * 4).
 * @param entityIds - Parallel array of entity IDs (length = entityCount).
 * @param grid - Optional SpatialGrid for accelerated candidate lookup.
 * @param renderMeta - Optional SoA render metadata (2 u32 per entity). When
 *   given, lights (primType Light2D) are never hit: a light's bounding sphere
 *   is its range (a sprite light's, range·√2), and a global or directional
 *   light's covers the world.
 * @returns The entityId of the closest intersected sphere, or null if no hit.
 */
export function hitTestRay(
  ray: Ray,
  bounds: Float32Array,
  entityIds: Uint32Array,
  grid?: SpatialGrid,
  renderMeta?: Uint32Array,
): number | null {
  const entityCount = entityIds.length;
  if (entityCount === 0) return null;
  // renderMeta word 1: bits 0-6 primType, bit 7 hidden (RENDER_META_HIDDEN_BIT).
  const isSkipped = (i: number): boolean => {
    if (renderMeta === undefined) return false;
    const word = renderMeta[i * 2 + 1];
    return (word & RENDER_META_HIDDEN_BIT) !== 0 || (word & RENDER_META_PRIM_TYPE_MASK) === RenderPrimitiveType.Light2D;
  };

  const [ox, oy, oz] = ray.origin;
  const [dx, dy, dz] = ray.direction;

  // --- Grid-accelerated path ---
  if (grid) {
    const { indices, count } = grid.query(ox, oy);

    let bestT = Infinity;
    let bestId: number | null = null;

    for (let k = 0; k < count; k++) {
      const i = indices[k];
      if (i < 0 || i >= entityCount || isSkipped(i)) continue;

      const t = raySphereT(ox, oy, oz, dx, dy, dz, bounds, i);
      if (t >= 0 && t < bestT) {
        bestT = t;
        bestId = entityIds[i];
      }
    }

    return bestId;
  }

  // --- Brute-force fallback ---
  let bestT = Infinity;
  let bestId: number | null = null;

  for (let i = 0; i < entityCount; i++) {
    if (isSkipped(i)) continue;
    const t = raySphereT(ox, oy, oz, dx, dy, dz, bounds, i);
    if (t >= 0 && t < bestT) {
      bestT = t;
      bestId = entityIds[i];
    }
  }

  return bestId;
}
