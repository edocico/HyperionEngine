import { describe, it, expect } from 'vitest';
import { subRectUv, gridFrameUv, packShelfRects, tileGridLayout } from './sprite-atlas';

describe('sprite-atlas (in-house P7 utilities)', () => {
  it('subRectUv maps pixel regions to normalized top-left UVs and composes baseRect', () => {
    expect(subRectUv({ x: 32, y: 16, width: 64, height: 32 }, 128, 64)).toEqual([0.25, 0.25, 0.75, 0.75]);
    expect(subRectUv({ x: 16, y: 0, width: 16, height: 32 }, 64, 32, [0, 0, 0.5, 0.5])).toEqual([
      0.125, 0, 0.25, 0.5,
    ]);
  });

  it('gridFrameUv selects grid cell UVs and throws on out-of-range coordinates', () => {
    expect(gridFrameUv(1, 2, 4, 4)).toEqual([0.25, 0.5, 0.5, 0.75]);
    expect(gridFrameUv(1, 0, 2, 2, [0, 0, 0.5, 0.5])).toEqual([0.25, 0, 0.5, 0.25]);
    expect(() => gridFrameUv(-1, 0, 4, 4)).toThrow();
    expect(() => gridFrameUv(4, 0, 4, 4)).toThrow();
  });

  it('packShelfRects packs non-overlapping padded items and reports unplaced overflow', () => {
    const res = packShelfRects(
      [
        { id: 'a', width: 20, height: 10 },
        { id: 'b', width: 30, height: 24 },
        { id: 'c', width: 20, height: 20 },
        { id: 'huge', width: 100, height: 100 },
      ],
      64,
      64,
      2,
    );
    expect(res.unplaced).toEqual(['huge']);
    expect(res.placements).toHaveLength(3);
    for (let i = 0; i < res.placements.length; i++) {
      const p = res.placements[i];
      expect(p.x).toBeGreaterThanOrEqual(0);
      expect(p.y).toBeGreaterThanOrEqual(0);
      expect(p.x + p.width).toBeLessThanOrEqual(64);
      expect(p.y + p.height).toBeLessThanOrEqual(64);
      for (let j = i + 1; j < res.placements.length; j++) {
        const q = res.placements[j];
        const overlap =
          p.x < q.x + q.width + 2 &&
          q.x < p.x + p.width + 2 &&
          p.y < q.y + q.height + 2 &&
          q.y < p.y + p.height + 2;
        expect(overlap).toBe(false);
      }
    }
  });

  it('tileGridLayout splits >512px images into <=512px tiles with exact edge uvRects', () => {
    const layout = tileGridLayout(1200, 700, 512);
    expect(layout.cols).toBe(3);
    expect(layout.rows).toBe(2);
    expect(layout.tiles).toHaveLength(6);
    expect(layout.tiles[0]).toEqual({
      col: 0,
      row: 0,
      sx: 0,
      sy: 0,
      sw: 512,
      sh: 512,
      uvRect: [0, 0, 1, 1],
    });
    const last = layout.tiles[5];
    expect(last.sw).toBe(176); // 1200 - 1024
    expect(last.sh).toBe(188); // 700 - 512
    expect(last.uvRect).toEqual([0, 0, 176 / 512, 188 / 512]);
  });
});
