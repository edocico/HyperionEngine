import { describe, it, expect } from 'vitest';
import { buildPolylineMesh } from './polyline';

describe('polyline (C5.1)', () => {
  it('returns empty mesh for fewer than 2 distinct points', () => {
    const mesh = buildPolylineMesh([[1, 1], [1, 1]]);
    expect(mesh.vertices.length).toBe(0);
    expect(mesh.indices.length).toBe(0);
  });

  it('supports butt, square, and round caps', () => {
    const pts: Array<[number, number]> = [[0, 0], [4, 0]];
    const butt = buildPolylineMesh(pts, { width: 1, cap: 'butt' });
    const square = buildPolylineMesh(pts, { width: 1, cap: 'square' });
    const round = buildPolylineMesh(pts, { width: 1, cap: 'round' });

    expect(butt.indices.length).toBe(6);
    expect(square.vertices[0]).toBeCloseTo(-0.5, 5);
    expect(round.indices.length).toBeGreaterThan(butt.indices.length);
  });

  it('emits miter, round, bevel joins and closed loops', () => {
    const corner: Array<[number, number]> = [[0, 0], [2, 0], [2, 2]];
    const miter = buildPolylineMesh(corner, { width: 0.4, join: 'miter' });
    const bevel = buildPolylineMesh(corner, { width: 0.4, join: 'bevel' });
    const round = buildPolylineMesh(corner, { width: 0.4, join: 'round' });
    const limited = buildPolylineMesh([[0, 0], [2, 0], [0.05, 0.05]], { width: 0.4, join: 'miter', miterLimit: 1.5 });
    const closed = buildPolylineMesh([[0, 0], [2, 0], [2, 2], [0, 2]], { width: 0.2, closed: true });

    expect(miter.indices.length).toBeGreaterThan(12);
    expect(bevel.indices.length).toBe(15);
    expect(round.indices.length).toBeGreaterThan(bevel.indices.length);
    expect(limited.indices.length).toBe(15); // miter exceeded -> fell back to bevel
    expect(closed.indices.length).toBeGreaterThanOrEqual(4 * 6);
  });
});
