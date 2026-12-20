import type { SolidRect } from './types';

/** Rapier `SHAPE_BOX` discriminant matching `crates/hyperion-core/src/physics_ext.rs`. */
const SHAPE_BOX = 1;
/** Maximum sub-shapes per `CreateColliderEx(compound)` command in Rust. */
export const MAX_COMPOUND_PARTS = 64;
/** Maximum vertices per `CreateColliderEx(polyline)` command in Rust. */
export const MAX_POLYLINE_VERTICES = 1024;

/**
 * Greedy 2D maximal rectangle merging over a row-major `solid` mask (`1` = solid).
 * Dramatically reduces collider & shadow-occluder entity counts with 100% exact coverage.
 */
export function mergeSolidRects(solid: Uint8Array, width: number, height: number): SolidRect[] {
  const visited = new Uint8Array(width * height);
  const rects: SolidRect[] = [];

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      if (!solid[idx] || visited[idx]) continue;

      // Expand right
      let w = 1;
      while (x + w < width && solid[y * width + (x + w)] && !visited[y * width + (x + w)]) {
        w++;
      }

      // Expand down while entire span is solid and unvisited
      let h = 1;
      outer: while (y + h < height) {
        const rowOff = (y + h) * width;
        for (let k = 0; k < w; k++) {
          if (!solid[rowOff + x + k] || visited[rowOff + x + k]) {
            break outer;
          }
        }
        h++;
      }

      // Mark visited
      for (let ry = y; ry < y + h; ry++) {
        const rowOff = ry * width;
        for (let rx = x; rx < x + w; rx++) {
          visited[rowOff + rx] = 1;
        }
      }

      rects.push({ x, y, w, h });
    }
  }

  return rects;
}

/**
 * Trace simplified closed boundary polygon loops (in top-down grid-corner coordinates)
 * around all solid islands and internal holes in `solid`.
 */
export function traceGridContours(
  solid: Uint8Array,
  width: number,
  height: number,
): Array<Array<[number, number]>> {
  const isSolid = (x: number, y: number): boolean =>
    x >= 0 && y >= 0 && x < width && y < height && solid[y * width + x] !== 0;

  // Directed boundary edges keeping solid interior on the right side (CW outer, CCW hole)
  type Edge = [x0: number, y0: number, x1: number, y1: number];
  const outgoing = new Map<string, Edge[]>();
  const addEdge = (x0: number, y0: number, x1: number, y1: number): void => {
    const key = `${x0},${y0}`;
    const list = outgoing.get(key);
    if (list) list.push([x0, y0, x1, y1]);
    else outgoing.set(key, [[x0, y0, x1, y1]]);
  };

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!isSolid(x, y)) continue;
      if (!isSolid(x, y - 1)) addEdge(x, y, x + 1, y);         // top edge -> right
      if (!isSolid(x + 1, y)) addEdge(x + 1, y, x + 1, y + 1); // right edge -> down
      if (!isSolid(x, y + 1)) addEdge(x + 1, y + 1, x, y + 1); // bottom edge -> left
      if (!isSolid(x - 1, y)) addEdge(x, y + 1, x, y);         // left edge -> up
    }
  }

  const loops: Array<Array<[number, number]>> = [];
  while (outgoing.size > 0) {
    const firstKey = outgoing.keys().next().value;
    if (firstKey === undefined) break;
    const firstList = outgoing.get(firstKey)!;
    const startEdge = firstList.pop()!;
    if (firstList.length === 0) outgoing.delete(firstKey);

    const raw: Array<[number, number]> = [[startEdge[0], startEdge[1]]];
    let curX = startEdge[2];
    let curY = startEdge[3];
    let prevDx = curX - startEdge[0];
    let prevDy = curY - startEdge[1];
    const startX = startEdge[0];
    const startY = startEdge[1];

    let guard = 0;
    while ((curX !== startX || curY !== startY) && guard < 100000) {
      guard++;
      const key = `${curX},${curY}`;
      const list = outgoing.get(key);
      if (!list || list.length === 0) break;

      // Prefer turning right at saddle vertices to keep distinct loops minimal
      let pickIdx = 0;
      if (list.length > 1) {
        let bestScore = -99;
        for (let i = 0; i < list.length; i++) {
          const e = list[i];
          const dx = e[2] - e[0];
          const dy = e[3] - e[1];
          const cross = prevDx * dy - prevDy * dx;
          const dot = prevDx * dx + prevDy * dy;
          const score = cross > 0 ? 2 : dot > 0 ? 1 : 0;
          if (score > bestScore) {
            bestScore = score;
            pickIdx = i;
          }
        }
      }
      const nextEdge = list.splice(pickIdx, 1)[0];
      if (list.length === 0) outgoing.delete(key);

      raw.push([curX, curY]);
      prevDx = nextEdge[2] - curX;
      prevDy = nextEdge[3] - curY;
      curX = nextEdge[2];
      curY = nextEdge[3];
    }

    if (raw.length >= 3) {
      // Remove collinear vertices
      const simplified: Array<[number, number]> = [];
      const n = raw.length;
      for (let i = 0; i < n; i++) {
        const p = raw[(i - 1 + n) % n];
        const c = raw[i];
        const q = raw[(i + 1) % n];
        const cross = (c[0] - p[0]) * (q[1] - c[1]) - (c[1] - p[1]) * (q[0] - c[0]);
        if (cross !== 0) simplified.push(c);
      }
      if (simplified.length >= 3) loops.push(simplified);
    }
  }

  return loops;
}

export interface CompoundBoxSpec {
  readonly cx: number;
  readonly cy: number;
  /** Full box width (`p0` in `CreateColliderEx`, NOT half-extent). */
  readonly width: number;
  /** Full box height (`p1` in `CreateColliderEx`, NOT half-extent). */
  readonly height: number;
  readonly rotation?: number;
}

/**
 * Encode axis-aligned/rotated boxes into batches of `CreateColliderEx(shape='compound')`
 * binary payloads (24 bytes/record, max 64 parts per batch, matching Rust `physics_ext.rs`).
 */
export function encodeCompoundBoxes(boxes: readonly CompoundBoxSpec[]): Uint8Array[] {
  const batches: Uint8Array[] = [];
  for (let start = 0; start < boxes.length; start += MAX_COMPOUND_PARTS) {
    const end = Math.min(boxes.length, start + MAX_COMPOUND_PARTS);
    const count = end - start;
    const buf = new ArrayBuffer(count * 24);
    const dv = new DataView(buf);
    for (let i = 0; i < count; i++) {
      const b = boxes[start + i];
      const off = i * 24;
      dv.setUint8(off, SHAPE_BOX);
      dv.setFloat32(off + 4, b.cx, true);
      dv.setFloat32(off + 8, b.cy, true);
      dv.setFloat32(off + 12, b.rotation ?? 0, true);
      dv.setFloat32(off + 16, b.width, true);
      dv.setFloat32(off + 20, b.height, true);
    }
    batches.push(new Uint8Array(buf));
  }
  return batches;
}

/**
 * Encode a vertex list into a `CreateColliderEx(shape='polyline')` payload
 * (8 bytes/vertex `[x: f32 LE, y: f32 LE]`, capped at 1024 vertices).
 */
export function encodePolyline(points: readonly (readonly [number, number])[]): Uint8Array {
  const count = Math.min(points.length, MAX_POLYLINE_VERTICES);
  const buf = new ArrayBuffer(count * 8);
  const dv = new DataView(buf);
  for (let i = 0; i < count; i++) {
    dv.setFloat32(i * 8, points[i][0], true);
    dv.setFloat32(i * 8 + 4, points[i][1], true);
  }
  return new Uint8Array(buf);
}
