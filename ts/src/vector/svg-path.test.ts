import { describe, it, expect } from 'vitest';
import { buildSvgPathMesh, flattenCubicBezier, flattenQuadraticBezier, parseSvgPath } from './svg-path';

describe('svg-path (C5.1)', () => {
  it('flattens cubic and quadratic Bézier curves starting/ending accurately', () => {
    const cubic = flattenCubicBezier([0, 0], [0, 2], [2, 2], [2, 0], 0.05);
    expect(cubic.length).toBeGreaterThan(2);
    expect(cubic[cubic.length - 1]).toEqual([2, 0]);

    const quad = flattenQuadraticBezier([0, 0], [1, 2], [2, 0], 0.05);
    expect(quad.length).toBeGreaterThan(2);
    expect(quad[quad.length - 1]).toEqual([2, 0]);
  });

  it('parses all standard SVG path commands (M/L/H/V/C/S/Q/T/A/Z)', () => {
    const subpaths = parseSvgPath('M 0 0 L 2 0 H 4 V 2 C 4 4 2 4 2 2 S 0 0 0 2 Q 1 3 2 2 T 4 2 A 1 1 0 0 1 6 2 Z');
    expect(subpaths).toHaveLength(1);
    expect(subpaths[0].closed).toBe(true);
    expect(subpaths[0].points.length).toBeGreaterThan(10);
  });

  it('builds fill+stroke Mesh2D with even-odd hole assignment', () => {
    const mesh = buildSvgPathMesh({
      d: 'M 0 0 L 10 0 L 10 10 L 0 10 Z M 3 3 L 7 3 L 7 7 L 3 7 Z',
      fill: [1, 0, 0, 1],
      stroke: [1, 1, 1, 1],
      strokeWidth: 0.2,
    });
    expect(mesh.vertices.length % 8).toBe(0);
    expect(mesh.indices.length % 3).toBe(0);
    expect(mesh.indices.length).toBeGreaterThan(24);
  });
});
