import type { MeshData } from '../types';

export type Point2D = readonly [number, number];

interface Node {
  i: number;
  x: number;
  y: number;
  prev: Node;
  next: Node;
  steiner: boolean;
}

function createNode(i: number, x: number, y: number): Node {
  const n = { i, x, y, prev: null as unknown as Node, next: null as unknown as Node, steiner: false };
  n.prev = n;
  n.next = n;
  return n;
}

function insertNode(i: number, x: number, y: number, last: Node | null): Node {
  const p = createNode(i, x, y);
  if (!last) {
    p.prev = p;
    p.next = p;
  } else {
    p.next = last.next;
    p.prev = last;
    last.next.prev = p;
    last.next = p;
  }
  return p;
}

function removeNode(p: Node): void {
  p.next.prev = p.prev;
  p.prev.next = p.next;
}

function area(p: Node, q: Node, r: Node): number {
  return (q.y - p.y) * (r.x - q.x) - (q.x - p.x) * (r.y - q.y);
}

function equals(p1: Node, p2: Node): boolean {
  return p1.x === p2.x && p1.y === p2.y;
}

function signedArea(ring: readonly Point2D[]): number {
  let sum = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    sum += (ring[j][0] - ring[i][0]) * (ring[i][1] + ring[j][1]);
  }
  return sum;
}

function pointInTriangle(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, px: number, py: number): boolean {
  return (cx - px) * (ay - py) >= (ax - px) * (cy - py)
    && (ax - px) * (by - py) >= (bx - px) * (ay - py)
    && (bx - px) * (cy - py) >= (cx - px) * (by - py);
}

function filterPoints(start: Node | null, end?: Node | null): Node | null {
  if (!start) return null;
  let last = end ?? start;
  let p = start;
  let again: boolean;
  do {
    again = false;
    if (!p.steiner && (equals(p, p.next) || Math.abs(area(p.prev, p, p.next)) < 1e-12)) {
      removeNode(p);
      p = last = p.prev;
      if (p === p.next) break;
      again = true;
    } else {
      p = p.next;
    }
  } while (again || p !== last);
  return last;
}

function linkedList(ring: readonly Point2D[], indexOffset: number, clockwise: boolean): Node | null {
  const sum = signedArea(ring);
  let last: Node | null = null;
  const wantForward = clockwise === (sum > 0);
  if (wantForward) {
    for (let i = 0; i < ring.length; i++) {
      last = insertNode(indexOffset + i, ring[i][0], ring[i][1], last);
    }
  } else {
    for (let i = ring.length - 1; i >= 0; i--) {
      last = insertNode(indexOffset + i, ring[i][0], ring[i][1], last);
    }
  }
  if (last && equals(last, last.next)) {
    removeNode(last);
    last = last.next;
  }
  return last;
}

function getLeftmost(start: Node): Node {
  let p = start;
  let leftmost = start;
  do {
    if (p.x < leftmost.x || (p.x === leftmost.x && p.y < leftmost.y)) leftmost = p;
    p = p.next;
  } while (p !== start);
  return leftmost;
}

function locallyInside(a: Node, b: Node): boolean {
  return area(a.prev, a, a.next) < 0
    ? area(a, b, a.next) >= 0 && area(a, a.prev, b) >= 0
    : area(a, b, a.prev) < 0 || area(a, a.next, b) < 0;
}

function sectorContainsSector(m: Node, p: Node): boolean {
  return area(m.prev, m, p.prev) < 0 && area(p.next, m, m.next) < 0;
}

function findHoleBridge(hole: Node, outerNode: Node): Node | null {
  let p = outerNode;
  const hx = hole.x;
  const hy = hole.y;
  let qx = -Infinity;
  let m: Node | null = null;

  do {
    if (hy <= p.y && hy >= p.next.y && p.next.y !== p.y) {
      const x = p.x + (hy - p.y) * (p.next.x - p.x) / (p.next.y - p.y);
      if (x <= hx && x > qx) {
        qx = x;
        m = p.x < p.next.x ? p : p.next;
        if (x === hx) return m;
      }
    }
    p = p.next;
  } while (p !== outerNode);

  if (!m) return null;

  const stop = m;
  const mx = m.x;
  const my = m.y;
  let tanMin = Infinity;
  p = m;
  do {
    if (
      hx >= p.x && p.x >= mx && hx !== p.x
      && pointInTriangle(hy < my ? hx : qx, hy, mx, my, hy < my ? qx : hx, hy, p.x, p.y)
    ) {
      const tan = Math.abs(hy - p.y) / (hx - p.x);
      if (locallyInside(p, hole) && (tan < tanMin || (tan === tanMin && (p.x > m.x || sectorContainsSector(m, p))))) {
        m = p;
        tanMin = tan;
      }
    }
    p = p.next;
  } while (p !== stop);
  return m;
}

function splitPolygon(a: Node, b: Node): Node {
  const a2 = createNode(a.i, a.x, a.y);
  const b2 = createNode(b.i, b.x, b.y);
  const an = a.next;
  const bp = b.prev;
  a.next = b;
  b.prev = a;
  a2.next = an;
  an.prev = a2;
  b2.next = a2;
  a2.prev = b2;
  bp.next = b2;
  b2.prev = bp;
  return b2;
}

function eliminateHole(hole: Node, outerNode: Node): Node {
  const bridge = findHoleBridge(hole, outerNode);
  if (!bridge) return outerNode;
  const bridgeReverse = splitPolygon(bridge, hole);
  filterPoints(bridgeReverse, bridgeReverse.next);
  return filterPoints(bridge, bridge.next) ?? outerNode;
}

function eliminateHoles(holes: readonly (readonly Point2D[])[], holeOffsets: readonly number[], outerNode: Node): Node {
  const queue: Node[] = [];
  for (let i = 0; i < holes.length; i++) {
    if (holes[i].length < 3) continue;
    const list = linkedList(holes[i], holeOffsets[i], false);
    if (!list) continue;
    if (list === list.next) list.steiner = true;
    queue.push(getLeftmost(list));
  }
  queue.sort((a, b) => a.x - b.x || a.y - b.y);
  let node = outerNode;
  for (let i = 0; i < queue.length; i++) {
    node = eliminateHole(queue[i], node);
  }
  return node;
}

function isEar(ear: Node): boolean {
  const a = ear.prev;
  const b = ear;
  const c = ear.next;
  if (area(a, b, c) >= 0) return false;
  let p = ear.next.next;
  while (p !== ear.prev) {
    if (pointInTriangle(a.x, a.y, b.x, b.y, c.x, c.y, p.x, p.y) && area(p.prev, p, p.next) >= 0) {
      return false;
    }
    p = p.next;
  }
  return true;
}

function onSegment(p: Node, q: Node, r: Node): boolean {
  return q.x <= Math.max(p.x, r.x) && q.x >= Math.min(p.x, r.x)
    && q.y <= Math.max(p.y, r.y) && q.y >= Math.min(p.y, r.y);
}

function intersects(p1: Node, q1: Node, p2: Node, q2: Node): boolean {
  const o1 = Math.sign(area(p1, q1, p2));
  const o2 = Math.sign(area(p1, q1, q2));
  const o3 = Math.sign(area(p2, q2, p1));
  const o4 = Math.sign(area(p2, q2, q1));
  if (o1 !== o2 && o3 !== o4) return true;
  if (o1 === 0 && onSegment(p1, p2, q1)) return true;
  if (o2 === 0 && onSegment(p1, q2, q1)) return true;
  if (o3 === 0 && onSegment(p2, p1, q2)) return true;
  if (o4 === 0 && onSegment(p2, q1, q2)) return true;
  return false;
}

function intersectsPolygon(a: Node, b: Node): boolean {
  let p = a;
  do {
    if (p.i !== a.i && p.next.i !== a.i && p.i !== b.i && p.next.i !== b.i && intersects(p, p.next, a, b)) {
      return true;
    }
    p = p.next;
  } while (p !== a);
  return false;
}

function isValidDiagonal(a: Node, b: Node): boolean {
  return a.next.i !== b.i && a.prev.i !== b.i && !intersectsPolygon(a, b)
    && ((locallyInside(a, b) && locallyInside(b, a))
      || (equals(a, b) && area(a.prev, a, a.next) > 0 && area(b.prev, b, b.next) > 0));
}

function cureLocalIntersections(start: Node, triangles: number[]): Node {
  let p = start;
  do {
    const a = p.prev;
    const b = p.next.next;
    if (!equals(a, b) && intersects(a, p, p.next, b) && locallyInside(a, b) && locallyInside(b, a)) {
      triangles.push(a.i, p.i, b.i);
      removeNode(p);
      removeNode(p.next);
      p = start = b;
    }
    p = p.next;
  } while (p !== start);
  return filterPoints(p) ?? p;
}

function splitEarcut(start: Node, triangles: number[]): void {
  let a = start;
  do {
    let b = a.next.next;
    while (b !== a.prev) {
      if (a.i !== b.i && isValidDiagonal(a, b)) {
        let c = splitPolygon(a, b);
        a = filterPoints(a, a.next) ?? a;
        c = filterPoints(c, c.next) ?? c;
        earcutLinked(a, triangles, 0);
        earcutLinked(c, triangles, 0);
        return;
      }
      b = b.next;
    }
    a = a.next;
  } while (a !== start);
}

function earcutLinked(ear: Node | null, triangles: number[], pass: number): void {
  if (!ear) return;
  let stop = ear;
  let cur: Node = ear;
  while (cur.prev !== cur.next) {
    const prev = cur.prev;
    const next = cur.next;
    if (isEar(cur)) {
      triangles.push(prev.i, cur.i, next.i);
      removeNode(cur);
      cur = next.next;
      stop = next.next;
      continue;
    }
    cur = next;
    if (cur === stop) {
      if (pass === 0) {
        earcutLinked(filterPoints(cur), triangles, 1);
      } else if (pass === 1) {
        const cured = cureLocalIntersections(filterPoints(cur) ?? cur, triangles);
        earcutLinked(cured, triangles, 2);
      } else if (pass === 2) {
        splitEarcut(cur, triangles);
      }
      break;
    }
  }
}

/** Triangulate a simple 2D polygon with optional holes into triangle indices (pure Earcut). */
export function triangulatePolygon(
  outer: readonly Point2D[],
  holes: readonly (readonly Point2D[])[] = [],
): number[] {
  if (outer.length < 3) return [];
  let outerNode = linkedList(outer, 0, true);
  if (!outerNode || outerNode.next === outerNode.prev) return [];

  if (holes.length > 0) {
    const offsets: number[] = [];
    let off = outer.length;
    for (const h of holes) {
      offsets.push(off);
      off += h.length;
    }
    outerNode = eliminateHoles(holes, offsets, outerNode);
  }

  const triangles: number[] = [];
  earcutLinked(outerNode, triangles, 0);
  return triangles;
}

/** Build an interleaved Mesh2D buffer (`[x, y, u, v, r, g, b, a]` stride 8 f32) from polygon + holes. */
export function buildPolygonMesh(
  outer: readonly Point2D[],
  holes: readonly (readonly Point2D[])[] = [],
  color: readonly [number, number, number, number] = [1, 1, 1, 1],
): MeshData {
  const allPts: Point2D[] = [...outer];
  for (const h of holes) {
    for (const p of h) allPts.push(p);
  }
  const indices = triangulatePolygon(outer, holes);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of allPts) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  const spanX = Math.max(1e-6, maxX - minX);
  const spanY = Math.max(1e-6, maxY - minY);

  const vertices = new Float32Array(allPts.length * 8);
  for (let i = 0; i < allPts.length; i++) {
    const [x, y] = allPts[i];
    const off = i * 8;
    vertices[off] = x;
    vertices[off + 1] = y;
    vertices[off + 2] = (x - minX) / spanX;
    vertices[off + 3] = (y - minY) / spanY;
    vertices[off + 4] = color[0];
    vertices[off + 5] = color[1];
    vertices[off + 6] = color[2];
    vertices[off + 7] = color[3];
  }
  return {
    vertices,
    indices: allPts.length <= 65535 ? new Uint16Array(indices) : new Uint32Array(indices),
  };
}
