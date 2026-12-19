import { describe, it, expect } from 'vitest';
import { buildPolygonMesh, triangulatePolygon, type Point2D } from './triangulate';

function meshArea(vertices: Float32Array, indices: Uint16Array | Uint32Array): number {
  let total = 0;
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i] * 8;
    const b = indices[i + 1] * 8;
    const c = indices[i + 2] * 8;
    const ax = vertices[a], ay = vertices[a + 1];
    const bx = vertices[b], by = vertices[b + 1];
    const cx = vertices[c], cy = vertices[c + 1];
    total += Math.abs((bx - ax) * (cy - ay) - (cx - ax) * (by - ay)) * 0.5;
  }
  return total;
}

describe('triangulate (C5.1)', () => {
  it('triangulates convex quad into 2 triangles with exact area', () => {
    const square: Point2D[] = [[0, 0], [4, 0], [4, 3], [0, 3]];
    const mesh = buildPolygonMesh(square);
    expect(mesh.indices.length).toBe(6);
    expect(meshArea(mesh.vertices, mesh.indices)).toBeCloseTo(12, 5);
  });

  it('triangulates concave L-shape and star with exact area', () => {
    const lShape: Point2D[] = [[0, 0], [4, 0], [4, 1], [1, 1], [1, 4], [0, 4]];
    const mesh = buildPolygonMesh(lShape);
    expect(mesh.indices.length).toBe((lShape.length - 2) * 3);
    expect(meshArea(mesh.vertices, mesh.indices)).toBeCloseTo(7, 5);

    const star: Point2D[] = [];
    for (let i = 0; i < 10; i++) {
      const ang = (i * Math.PI) / 5;
      const r = i % 2 === 0 ? 2 : 0.8;
      star.push([Math.cos(ang) * r, Math.sin(ang) * r]);
    }
    const tris = triangulatePolygon(star);
    expect(tris.length).toBe((star.length - 2) * 3);
  });

  it('triangulates polygon with hole matching outer - hole area', () => {
    const outer: Point2D[] = [[0, 0], [10, 0], [10, 10], [0, 10]];
    const hole: Point2D[] = [[3, 3], [7, 3], [7, 7], [3, 7]];
    const mesh = buildPolygonMesh(outer, [hole], [0.2, 0.8, 0.4, 1]);
    expect(meshArea(mesh.vertices, mesh.indices)).toBeCloseTo(100 - 16, 4);
    expect(mesh.vertices.length).toBe(8 * 8);
  });
});
