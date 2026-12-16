import { describe, it, expect } from 'vitest';
import { SpatialGrid } from './spatial-grid';

describe('SpatialGrid', () => {
  function makeBounds(entities: Array<[number, number, number, number]>): Float32Array {
    const b = new Float32Array(entities.length * 4);
    for (let i = 0; i < entities.length; i++) {
      b[i * 4] = entities[i][0];
      b[i * 4 + 1] = entities[i][1];
      b[i * 4 + 2] = entities[i][2];
      b[i * 4 + 3] = entities[i][3];
    }
    return b;
  }

  it('returns empty candidates for empty grid', () => {
    const grid = new SpatialGrid(1024);
    grid.rebuild(new Float32Array(0), 0);
    const result = grid.query(0, 0);
    expect(result.count).toBe(0);
  });

  it('finds entity at query position', () => {
    const grid = new SpatialGrid(1024);
    const bounds = makeBounds([[100, 200, 0, 10]]);
    grid.rebuild(bounds, 1);
    const result = grid.query(100, 200);
    expect(result.count).toBeGreaterThan(0);
    const indices = Array.from(result.indices.subarray(0, result.count));
    expect(indices).toContain(0);
  });

  it('does not find entity far from query position', () => {
    const grid = new SpatialGrid(1024);
    const bounds = makeBounds([[100, 200, 0, 10]]);
    grid.rebuild(bounds, 1);
    const result = grid.query(5000, 5000);
    const indices = Array.from(result.indices.subarray(0, result.count));
    expect(indices).not.toContain(0);
  });

  it('finds entity straddling cell boundary via 3x3 neighborhood', () => {
    const grid = new SpatialGrid(64);
    const bounds = makeBounds([[50, 50, 0, 40]]);
    grid.rebuild(bounds, 1);
    const result = grid.query(85, 50);
    const indices = Array.from(result.indices.subarray(0, result.count));
    expect(indices).toContain(0);
  });

  it('skips entities with zero radius', () => {
    const grid = new SpatialGrid(1024);
    const bounds = makeBounds([[100, 100, 0, 0], [200, 200, 0, 10]]);
    grid.rebuild(bounds, 2);
    const result = grid.query(100, 100);
    const indices = Array.from(result.indices.subarray(0, result.count));
    expect(indices).not.toContain(0);
  });

  it('handles many entities without throwing', () => {
    const grid = new SpatialGrid(4096);
    const count = 1000;
    const entities: Array<[number, number, number, number]> = [];
    for (let i = 0; i < count; i++) {
      entities.push([i * 10, (i % 100) * 10, 0, 5]);
    }
    grid.rebuild(makeBounds(entities), count);
    const result = grid.query(500, 50);
    expect(result.count).toBeGreaterThan(0);
  });

  it('handles entities at negative world coordinates', () => {
    const grid = new SpatialGrid(1024);
    const bounds = makeBounds([
      [-500, -300, 0, 15],
      [-100, -200, 0, 10],
      [0, 0, 0, 5],
      [100, 200, 0, 10],
    ]);
    grid.rebuild(bounds, 4);

    // Query near negative-coordinate entity — must find it as candidate
    const r1 = grid.query(-500, -300);
    const indices1 = Array.from(r1.indices.subarray(0, r1.count));
    expect(indices1).toContain(0);

    const r2 = grid.query(-100, -200);
    const indices2 = Array.from(r2.indices.subarray(0, r2.count));
    expect(indices2).toContain(1);

    // Positive-coordinate entity must be found near its own position
    const r3 = grid.query(100, 200);
    const indices3 = Array.from(r3.indices.subarray(0, r3.count));
    expect(indices3).toContain(3);
  });

  it('matches brute-force results for random queries', () => {
    const grid = new SpatialGrid(2048);
    const count = 500;
    const bounds = new Float32Array(count * 4);
    for (let i = 0; i < count; i++) {
      bounds[i * 4] = Math.random() * 1000;
      bounds[i * 4 + 1] = Math.random() * 1000;
      bounds[i * 4 + 2] = 0;
      bounds[i * 4 + 3] = 5 + Math.random() * 20;
    }
    grid.rebuild(bounds, count);

    for (let q = 0; q < 100; q++) {
      const qx = Math.random() * 1000;
      const qy = Math.random() * 1000;
      const result = grid.query(qx, qy);
      const gridIndices = new Set(Array.from(result.indices.subarray(0, result.count)));

      for (let i = 0; i < count; i++) {
        const cx = bounds[i * 4];
        const cy = bounds[i * 4 + 1];
        const r = bounds[i * 4 + 3];
        if (r <= 0) continue;
        const dx = qx - cx;
        const dy = qy - cy;
        if (dx * dx + dy * dy <= r * r) {
          expect(gridIndices.has(i)).toBe(true);
        }
      }
    }
  });

  it('skips f32::MAX directional/global light bounds without breaking normal entity queries', () => {
    const grid = new SpatialGrid(1024);
    const F32_MAX = 3.4028235e38;
    const entities: Array<[number, number, number, number]> = [
      [0, 0, 0, F32_MAX], // entity 0: directional/global light
      [0, 0, 0, 1],       // entity 1: normal quad at origin
    ];
    for (let i = 0; i < 40; i++) {
      entities.push([2 + i * 0.1, 2, 0, 0.5]); // entities 2..41 clustered near origin
    }
    const farIdx = entities.length;
    entities.push([500, 500, 0, 1]); // distant quad
    const bounds = makeBounds(entities);

    grid.rebuild(bounds, entities.length);

    const { cellSize, invCellSize } = grid as unknown as { cellSize: number; invCellSize: number };
    expect(Number.isFinite(cellSize)).toBe(true);
    expect(Number.isFinite(invCellSize)).toBe(true);
    expect(cellSize).toBeLessThan(1000);

    const originRes = grid.query(0, 0);
    const originIndices = Array.from(originRes.indices.subarray(0, originRes.count));
    expect(originIndices).toContain(1);
    expect(originIndices).not.toContain(0);
    expect(originIndices).not.toContain(farIdx);

    const farRes = grid.query(500, 500);
    const farIndices = Array.from(farRes.indices.subarray(0, farRes.count));
    expect(farIndices).toContain(farIdx);
    expect(farIndices).not.toContain(0);
    expect(farIndices).not.toContain(1);
  });

  it('skips non-finite and oversized radii without producing NaN/Infinity cell math', () => {
    const grid = new SpatialGrid(1024);
    const bounds = makeBounds([
      [0, 0, 0, Infinity],
      [0, 0, 0, NaN],
      [0, 0, 0, 1e16],
      [Infinity, 0, 0, 1],
      [0, 0, 0, 1],
    ]);

    grid.rebuild(bounds, 5);
    const res = grid.query(0, 0);
    const indices = Array.from(res.indices.subarray(0, res.count));
    expect(indices).toEqual([4]);

    // Grid containing only f32::MAX / non-finite bounds yields zero results.
    grid.rebuild(makeBounds([[0, 0, 0, 3.4028235e38], [0, 0, 0, Infinity]]), 2);
    expect(grid.query(0, 0).count).toBe(0);
  });

  it('skips Hidden and Light2D entities when renderMeta is provided', () => {
    const grid = new SpatialGrid(64);
    const HIDDEN = 1 << 7;
    const LIGHT2D = 6;
    const bounds = makeBounds([
      [0, 0, 0, 1],  // 0: visible quad
      [0, 0, 0, 2],  // 1: hidden quad
      [0, 0, 0, 10], // 2: point light
    ]);
    const renderMeta = new Uint32Array([
      0, 0,
      0, HIDDEN,
      0, LIGHT2D,
    ]);

    grid.rebuild(bounds, 3, renderMeta);
    const res = grid.query(0, 0);
    expect(Array.from(res.indices.subarray(0, res.count))).toEqual([0]);
  });
});
