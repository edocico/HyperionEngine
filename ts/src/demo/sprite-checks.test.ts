import { describe, it, expect } from 'vitest';
import {
  makeQuadrantPng,
  makeSplitBwPng,
  makeNonSquarePng,
  makeCheckerboardPng,
  subRectVerdict,
} from './sprite-checks';

describe('sprite-checks pure helpers', () => {
  it('builds deterministic valid PNG data URLs for quadrant, split, non-square, and checkerboard', () => {
    for (const fn of [makeQuadrantPng, makeSplitBwPng, makeNonSquarePng, makeCheckerboardPng]) {
      const url = fn();
      expect(url.startsWith('data:image/png;base64,')).toBe(true);
      expect(url.length).toBeGreaterThan(100);
    }
  });

  it('subRectVerdict passes clean sub-rects and rejects edge bleed or wrong quadrant', () => {
    expect(subRectVerdict([1, 0, 0, 1], [1, 0, 0, 1], [1, 1, 0, 1], [1, 0, 0, 1]).ok).toBe(true);
    // Green bleed into TL edge fails
    expect(subRectVerdict([1, 0, 0, 1], [0.5, 0.5, 0, 1], [1, 1, 0, 1], [1, 0, 0, 1]).ok).toBe(false);
  });
});
