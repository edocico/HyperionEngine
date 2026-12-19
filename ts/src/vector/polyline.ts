import type { MeshData, VectorCap, VectorJoin } from '../types';
import type { Point2D } from './triangulate';

export interface PolylineBuildOptions {
  readonly width?: number;
  readonly color?: readonly [number, number, number, number];
  readonly cap?: VectorCap;
  readonly join?: VectorJoin;
  readonly miterLimit?: number;
  readonly closed?: boolean;
  readonly arcSegments?: number;
}

/**
 * Expand a 2D polyline into an interleaved Mesh2D (`pos(2), uv(2), color(4)` stride 8 f32)
 * with analytical `butt`/`round`/`square` caps and `miter`/`round`/`bevel` joins.
 */
export function buildPolylineMesh(
  rawPoints: readonly Point2D[],
  opts: PolylineBuildOptions = {},
): MeshData {
  const width = opts.width ?? 0.05;
  const half = Math.max(1e-6, width * 0.5);
  const color = opts.color ?? [1, 1, 1, 1];
  const cap: VectorCap = opts.cap ?? 'butt';
  const join: VectorJoin = opts.join ?? 'miter';
  const miterLimit = Math.max(1, opts.miterLimit ?? 4);
  const closed = opts.closed ?? false;
  const arcSegs = Math.max(3, Math.floor(opts.arcSegments ?? 8));

  // Deduplicate adjacent identical points
  const pts: Point2D[] = [];
  for (const p of rawPoints) {
    const prev = pts[pts.length - 1];
    if (!prev || Math.hypot(p[0] - prev[0], p[1] - prev[1]) > 1e-6) {
      pts.push(p);
    }
  }
  if (closed && pts.length > 2) {
    const first = pts[0];
    const last = pts[pts.length - 1];
    if (Math.hypot(first[0] - last[0], first[1] - last[1]) <= 1e-6) pts.pop();
  }
  if (pts.length < 2) {
    return { vertices: new Float32Array(0), indices: new Uint16Array(0) };
  }

  const verts: number[] = [];
  const inds: number[] = [];
  const pushVert = (x: number, y: number, u: number, v: number): number => {
    const idx = verts.length / 8;
    verts.push(x, y, u, v, color[0], color[1], color[2], color[3]);
    return idx;
  };
  const pushTri = (a: number, b: number, c: number) => inds.push(a, b, c);
  const pushFan = (cx: number, cy: number, a0: number, sweep: number) => {
    const cIdx = pushVert(cx, cy, 0.5, 0.5);
    const steps = Math.max(2, Math.ceil(Math.abs(sweep) / (Math.PI / arcSegs)));
    let prev = pushVert(cx + Math.cos(a0) * half, cy + Math.sin(a0) * half, 0.5, 0.5);
    for (let s = 1; s <= steps; s++) {
      const ang = a0 + (sweep * s) / steps;
      const cur = pushVert(cx + Math.cos(ang) * half, cy + Math.sin(ang) * half, 0.5, 0.5);
      pushTri(cIdx, prev, cur);
      prev = cur;
    }
  };

  const segCount = closed ? pts.length : pts.length - 1;
  const segDirs: Array<[number, number]> = [];
  const segNormals: Array<[number, number]> = [];
  const segLens: number[] = [];
  let totalLen = 0;
  for (let i = 0; i < segCount; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.max(1e-6, Math.hypot(dx, dy));
    const ux = dx / len;
    const uy = dy / len;
    segDirs.push([ux, uy]);
    segNormals.push([-uy, ux]);
    segLens.push(len);
    totalLen += len;
  }
  totalLen = Math.max(1e-6, totalLen);

  // Emit each straight segment quad
  let dist = 0;
  for (let i = 0; i < segCount; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    const [dx, dy] = segDirs[i];
    const [nx, ny] = segNormals[i];
    const u0 = dist / totalLen;
    const u1 = (dist + segLens[i]) / totalLen;
    dist += segLens[i];

    let ax = a[0];
    let ay = a[1];
    let bx = b[0];
    let by = b[1];
    if (!closed && cap === 'square') {
      if (i === 0) { ax -= dx * half; ay -= dy * half; }
      if (i === segCount - 1) { bx += dx * half; by += dy * half; }
    }

    const i0 = pushVert(ax + nx * half, ay + ny * half, u0, 1);
    const i1 = pushVert(ax - nx * half, ay - ny * half, u0, 0);
    const i2 = pushVert(bx + nx * half, by + ny * half, u1, 1);
    const i3 = pushVert(bx - nx * half, by - ny * half, u1, 0);
    pushTri(i0, i1, i2);
    pushTri(i2, i1, i3);
  }

  // Round caps at endpoints (open polyline only)
  if (!closed && cap === 'round') {
    const [n0x, n0y] = segNormals[0];
    pushFan(pts[0][0], pts[0][1], Math.atan2(n0y, n0x), Math.PI);
    const lastIdx = segCount - 1;
    const [n1x, n1y] = segNormals[lastIdx];
    pushFan(pts[pts.length - 1][0], pts[pts.length - 1][1], Math.atan2(-n1y, -n1x), Math.PI);
  }

  // Joins between adjacent segments
  const joinStart = closed ? 0 : 1;
  const joinEnd = closed ? pts.length : pts.length - 1;
  for (let i = joinStart; i < joinEnd; i++) {
    const prevSeg = (i - 1 + segCount) % segCount;
    const curSeg = i % segCount;
    const p = pts[i];
    const [d0x, d0y] = segDirs[prevSeg];
    const [d1x, d1y] = segDirs[curSeg];
    const [n0x, n0y] = segNormals[prevSeg];
    const [n1x, n1y] = segNormals[curSeg];
    const cross = d0x * d1y - d0y * d1x;
    if (Math.abs(cross) < 1e-5) continue;

    // Outer side depends on turn direction
    const sign = cross > 0 ? -1 : 1;
    const o0x = p[0] + n0x * sign * half;
    const o0y = p[1] + n0y * sign * half;
    const o1x = p[0] + n1x * sign * half;
    const o1y = p[1] + n1y * sign * half;

    if (join === 'bevel') {
      const c = pushVert(p[0], p[1], 0.5, 0.5);
      pushTri(c, pushVert(o0x, o0y, 0.5, 0.5), pushVert(o1x, o1y, 0.5, 0.5));
    } else if (join === 'round') {
      const a0 = Math.atan2(n0y * sign, n0x * sign);
      let a1 = Math.atan2(n1y * sign, n1x * sign);
      let sweep = a1 - a0;
      if (cross > 0 && sweep < 0) sweep += Math.PI * 2;
      if (cross < 0 && sweep > 0) sweep -= Math.PI * 2;
      pushFan(p[0], p[1], a0, sweep);
    } else {
      // Miter with fallback to bevel when exceeding miterLimit
      const mx = n0x * sign + n1x * sign;
      const my = n0y * sign + n1y * sign;
      const mLen = Math.hypot(mx, my);
      if (mLen < 1e-5) {
        const c = pushVert(p[0], p[1], 0.5, 0.5);
        pushTri(c, pushVert(o0x, o0y, 0.5, 0.5), pushVert(o1x, o1y, 0.5, 0.5));
      } else {
        const ux = mx / mLen;
        const uy = my / mLen;
        const denom = Math.max(1e-5, ux * n0x * sign + uy * n0y * sign);
        const miterDist = half / denom;
        if (miterDist / half > miterLimit) {
          const c = pushVert(p[0], p[1], 0.5, 0.5);
          pushTri(c, pushVert(o0x, o0y, 0.5, 0.5), pushVert(o1x, o1y, 0.5, 0.5));
        } else {
          const tip = pushVert(p[0] + ux * miterDist, p[1] + uy * miterDist, 0.5, 0.5);
          const c = pushVert(p[0], p[1], 0.5, 0.5);
          const v0 = pushVert(o0x, o0y, 0.5, 0.5);
          const v1 = pushVert(o1x, o1y, 0.5, 0.5);
          pushTri(c, v0, tip);
          pushTri(c, tip, v1);
        }
      }
    }
  }

  const vertexCount = verts.length / 8;
  return {
    vertices: new Float32Array(verts),
    indices: vertexCount <= 65535 ? new Uint16Array(inds) : new Uint32Array(inds),
  };
}
