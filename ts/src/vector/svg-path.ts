import type { MeshData, VectorCap, VectorJoin } from '../types';
import { buildPolygonMesh, type Point2D } from './triangulate';
import { buildPolylineMesh } from './polyline';

export interface FlattenedSubpath {
  readonly points: Point2D[];
  readonly closed: boolean;
}

/** Adaptive subdivision of a cubic Bézier curve `p0..p3`. */
export function flattenCubicBezier(
  p0: Point2D,
  p1: Point2D,
  p2: Point2D,
  p3: Point2D,
  tolerance = 0.01,
  out: Point2D[] = [],
  depth = 0,
): Point2D[] {
  const dx = p3[0] - p0[0];
  const dy = p3[1] - p0[1];
  const d1 = Math.abs((p1[0] - p3[0]) * dy - (p1[1] - p3[1]) * dx);
  const d2 = Math.abs((p2[0] - p3[0]) * dy - (p2[1] - p3[1]) * dx);
  const lenSq = dx * dx + dy * dy;
  if (depth >= 10 || (d1 + d2) * (d1 + d2) <= tolerance * tolerance * Math.max(1e-6, lenSq)) {
    out.push(p3);
    return out;
  }
  const mid = (a: Point2D, b: Point2D): Point2D => [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5];
  const p01 = mid(p0, p1);
  const p12 = mid(p1, p2);
  const p23 = mid(p2, p3);
  const p012 = mid(p01, p12);
  const p123 = mid(p12, p23);
  const p0123 = mid(p012, p123);
  flattenCubicBezier(p0, p01, p012, p0123, tolerance, out, depth + 1);
  flattenCubicBezier(p0123, p123, p23, p3, tolerance, out, depth + 1);
  return out;
}

/** Adaptive subdivision of a quadratic Bézier curve `p0..p2`. */
export function flattenQuadraticBezier(
  p0: Point2D,
  p1: Point2D,
  p2: Point2D,
  tolerance = 0.01,
  out: Point2D[] = [],
  depth = 0,
): Point2D[] {
  const c1: Point2D = [p0[0] + (2 / 3) * (p1[0] - p0[0]), p0[1] + (2 / 3) * (p1[1] - p0[1])];
  const c2: Point2D = [p2[0] + (2 / 3) * (p1[0] - p2[0]), p2[1] + (2 / 3) * (p1[1] - p2[1])];
  return flattenCubicBezier(p0, c1, c2, p2, tolerance, out, depth);
}

/** Endpoint-to-center SVG elliptical arc flattening (SVG spec F.6.5). */
function flattenSvgArc(
  x1: number,
  y1: number,
  rxIn: number,
  ryIn: number,
  xAxisRotDeg: number,
  largeArc: boolean,
  sweep: boolean,
  x2: number,
  y2: number,
  tolerance: number,
  out: Point2D[],
): void {
  if (Math.hypot(x2 - x1, y2 - y1) < 1e-6) return;
  let rx = Math.abs(rxIn);
  let ry = Math.abs(ryIn);
  if (rx < 1e-6 || ry < 1e-6) {
    out.push([x2, y2]);
    return;
  }
  const phi = (xAxisRotDeg * Math.PI) / 180;
  const cosPhi = Math.cos(phi);
  const sinPhi = Math.sin(phi);
  const dx = (x1 - x2) * 0.5;
  const dy = (y1 - y2) * 0.5;
  const x1p = cosPhi * dx + sinPhi * dy;
  const y1p = -sinPhi * dx + cosPhi * dy;

  const lam = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lam > 1) {
    const s = Math.sqrt(lam);
    rx *= s;
    ry *= s;
  }

  const rx2 = rx * rx;
  const ry2 = ry * ry;
  const x1p2 = x1p * x1p;
  const y1p2 = y1p * y1p;
  const num = Math.max(0, rx2 * ry2 - rx2 * y1p2 - ry2 * x1p2);
  const den = Math.max(1e-12, rx2 * y1p2 + ry2 * x1p2);
  const coef = (largeArc === sweep ? -1 : 1) * Math.sqrt(num / den);
  const cxp = coef * ((rx * y1p) / ry);
  const cyp = coef * (-(ry * x1p) / rx);

  const cx = cosPhi * cxp - sinPhi * cyp + (x1 + x2) * 0.5;
  const cy = sinPhi * cxp + cosPhi * cyp + (y1 + y2) * 0.5;

  const angle = (ux: number, uy: number, vx: number, vy: number) => {
    const dot = ux * vx + uy * vy;
    const mag = Math.max(1e-12, Math.hypot(ux, uy) * Math.hypot(vx, vy));
    const a = Math.acos(Math.min(1, Math.max(-1, dot / mag)));
    return ux * vy - uy * vx < 0 ? -a : a;
  };

  const theta1 = angle(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
  let dTheta = angle(
    (x1p - cxp) / rx,
    (y1p - cyp) / ry,
    (-x1p - cxp) / rx,
    (-y1p - cyp) / ry,
  );
  if (!sweep && dTheta > 0) dTheta -= Math.PI * 2;
  if (sweep && dTheta < 0) dTheta += Math.PI * 2;

  const maxR = Math.max(rx, ry);
  const stepAngle = Math.max(0.05, Math.min(Math.PI / 4, Math.acos(Math.max(-1, 1 - tolerance / Math.max(maxR, 1e-4)))));
  const segs = Math.max(2, Math.ceil(Math.abs(dTheta) / stepAngle));
  for (let i = 1; i <= segs; i++) {
    const th = theta1 + (dTheta * i) / segs;
    const lx = rx * Math.cos(th);
    const ly = ry * Math.sin(th);
    out.push([
      cosPhi * lx - sinPhi * ly + cx,
      sinPhi * lx + cosPhi * ly + cy,
    ]);
  }
}

const TOKEN_RE = /[a-df-zA-DF-Z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g;

/** Parse an SVG path `d` string (`M/m/L/l/H/h/V/v/C/c/S/s/Q/q/T/t/A/a/Z/z`) into flattened subpaths. */
export function parseSvgPath(d: string, tolerance = 0.02): FlattenedSubpath[] {
  const tokens = d.match(TOKEN_RE) ?? [];
  const subpaths: FlattenedSubpath[] = [];
  let cur: FlattenedSubpath | null = null;
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  let lastCmd = '';
  let lastCtrlX = 0;
  let lastCtrlY = 0;
  let i = 0;

  const isCmd = (tok: string | undefined): boolean => tok !== undefined && /^[a-df-zA-DF-Z]$/.test(tok);
  const num = (): number => parseFloat(tokens[i++] ?? '0');

  let cmd = '';
  while (i < tokens.length) {
    if (isCmd(tokens[i])) {
      cmd = tokens[i++];
    } else if (!cmd) {
      break;
    }
    const rel = cmd === cmd.toLowerCase();
    const u = cmd.toUpperCase();

    if (u === 'M') {
      const x = num() + (rel ? cx : 0);
      const y = num() + (rel ? cy : 0);
      cur = { points: [[x, y]], closed: false };
      subpaths.push(cur);
      cx = sx = x;
      cy = sy = y;
      lastCmd = cmd;
      // Implicit L after first pair
      cmd = rel ? 'l' : 'L';
    } else if (u === 'L') {
      if (!cur) { cur = { points: [[cx, cy]], closed: false }; subpaths.push(cur); }
      const x = num() + (rel ? cx : 0);
      const y = num() + (rel ? cy : 0);
      cur.points.push([x, y]);
      cx = x; cy = y;
      lastCmd = cmd;
    } else if (u === 'H') {
      if (!cur) { cur = { points: [[cx, cy]], closed: false }; subpaths.push(cur); }
      const x = num() + (rel ? cx : 0);
      cur.points.push([x, cy]);
      cx = x;
      lastCmd = cmd;
    } else if (u === 'V') {
      if (!cur) { cur = { points: [[cx, cy]], closed: false }; subpaths.push(cur); }
      const y = num() + (rel ? cy : 0);
      cur.points.push([cx, y]);
      cy = y;
      lastCmd = cmd;
    } else if (u === 'C') {
      if (!cur) { cur = { points: [[cx, cy]], closed: false }; subpaths.push(cur); }
      const x1 = num() + (rel ? cx : 0);
      const y1 = num() + (rel ? cy : 0);
      const x2 = num() + (rel ? cx : 0);
      const y2 = num() + (rel ? cy : 0);
      const x = num() + (rel ? cx : 0);
      const y = num() + (rel ? cy : 0);
      flattenCubicBezier([cx, cy], [x1, y1], [x2, y2], [x, y], tolerance, cur.points);
      lastCtrlX = x2; lastCtrlY = y2;
      cx = x; cy = y;
      lastCmd = cmd;
    } else if (u === 'S') {
      if (!cur) { cur = { points: [[cx, cy]], closed: false }; subpaths.push(cur); }
      const prevC = lastCmd.toUpperCase() === 'C' || lastCmd.toUpperCase() === 'S';
      const x1 = prevC ? 2 * cx - lastCtrlX : cx;
      const y1 = prevC ? 2 * cy - lastCtrlY : cy;
      const x2 = num() + (rel ? cx : 0);
      const y2 = num() + (rel ? cy : 0);
      const x = num() + (rel ? cx : 0);
      const y = num() + (rel ? cy : 0);
      flattenCubicBezier([cx, cy], [x1, y1], [x2, y2], [x, y], tolerance, cur.points);
      lastCtrlX = x2; lastCtrlY = y2;
      cx = x; cy = y;
      lastCmd = cmd;
    } else if (u === 'Q') {
      if (!cur) { cur = { points: [[cx, cy]], closed: false }; subpaths.push(cur); }
      const x1 = num() + (rel ? cx : 0);
      const y1 = num() + (rel ? cy : 0);
      const x = num() + (rel ? cx : 0);
      const y = num() + (rel ? cy : 0);
      flattenQuadraticBezier([cx, cy], [x1, y1], [x, y], tolerance, cur.points);
      lastCtrlX = x1; lastCtrlY = y1;
      cx = x; cy = y;
      lastCmd = cmd;
    } else if (u === 'T') {
      if (!cur) { cur = { points: [[cx, cy]], closed: false }; subpaths.push(cur); }
      const prevQ = lastCmd.toUpperCase() === 'Q' || lastCmd.toUpperCase() === 'T';
      const x1 = prevQ ? 2 * cx - lastCtrlX : cx;
      const y1 = prevQ ? 2 * cy - lastCtrlY : cy;
      const x = num() + (rel ? cx : 0);
      const y = num() + (rel ? cy : 0);
      flattenQuadraticBezier([cx, cy], [x1, y1], [x, y], tolerance, cur.points);
      lastCtrlX = x1; lastCtrlY = y1;
      cx = x; cy = y;
      lastCmd = cmd;
    } else if (u === 'A') {
      if (!cur) { cur = { points: [[cx, cy]], closed: false }; subpaths.push(cur); }
      const rx = num();
      const ry = num();
      const rot = num();
      const largeArc = num() !== 0;
      const sweep = num() !== 0;
      const x = num() + (rel ? cx : 0);
      const y = num() + (rel ? cy : 0);
      flattenSvgArc(cx, cy, rx, ry, rot, largeArc, sweep, x, y, tolerance, cur.points);
      cx = x; cy = y;
      lastCmd = cmd;
    } else if (u === 'Z') {
      if (cur) {
        (cur as { closed: boolean }).closed = true;
      }
      cx = sx; cy = sy;
      lastCmd = cmd;
      cmd = '';
    } else {
      break;
    }
  }
  return subpaths;
}

function mergeMeshes(parts: readonly MeshData[]): MeshData {
  let totalVerts = 0;
  let totalInds = 0;
  for (const p of parts) {
    totalVerts += p.vertices.length / 8;
    totalInds += p.indices.length;
  }
  const vertices = new Float32Array(totalVerts * 8);
  const useU32 = totalVerts > 65535;
  const indices = useU32 ? new Uint32Array(totalInds) : new Uint16Array(totalInds);
  let vOff = 0;
  let iOff = 0;
  for (const p of parts) {
    vertices.set(p.vertices, vOff * 8);
    for (let k = 0; k < p.indices.length; k++) {
      indices[iOff + k] = p.indices[k] + vOff;
    }
    vOff += p.vertices.length / 8;
    iOff += p.indices.length;
  }
  return { vertices, indices };
}

function pointInRing(pt: Point2D, ring: readonly Point2D[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    if (((yi > pt[1]) !== (yj > pt[1])) && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

/** Triangulate and/or stroke an SVG path string into a single interleaved Mesh2D. */
export function buildSvgPathMesh(opts: {
  readonly d: string;
  readonly fill?: readonly [number, number, number, number];
  readonly stroke?: readonly [number, number, number, number];
  readonly strokeWidth?: number;
  readonly cap?: VectorCap;
  readonly join?: VectorJoin;
  readonly tolerance?: number;
}): MeshData {
  const subpaths = parseSvgPath(opts.d, opts.tolerance ?? 0.02);
  const parts: MeshData[] = [];

  if (opts.fill && opts.fill[3] > 0) {
    const rings = subpaths.filter((s) => s.points.length >= 3).map((s) => s.points);
    if (rings.length > 0) {
      // Assign odd-depth rings as holes of their enclosing outer ring (even-odd rule)
      const depths = rings.map((r, idx) => {
        let d = 0;
        for (let j = 0; j < rings.length; j++) {
          if (j !== idx && pointInRing(r[0], rings[j])) d++;
        }
        return d;
      });
      for (let i = 0; i < rings.length; i++) {
        if (depths[i] % 2 !== 0) continue;
        const holes: Point2D[][] = [];
        for (let j = 0; j < rings.length; j++) {
          if (depths[j] === depths[i] + 1 && pointInRing(rings[j][0], rings[i])) {
            holes.push(rings[j]);
          }
        }
        parts.push(buildPolygonMesh(rings[i], holes, opts.fill));
      }
    }
  }

  if (opts.stroke && opts.stroke[3] > 0) {
    for (const sp of subpaths) {
      if (sp.points.length < 2) continue;
      parts.push(buildPolylineMesh(sp.points, {
        width: opts.strokeWidth ?? 0.05,
        color: opts.stroke,
        cap: opts.cap,
        join: opts.join,
        closed: sp.closed,
      }));
    }
  }

  if (parts.length === 0) return { vertices: new Float32Array(0), indices: new Uint16Array(0) };
  return parts.length === 1 ? parts[0] : mergeMeshes(parts);
}
