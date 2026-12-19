import { describe, it, expect } from 'vitest';
import {
  linearSrgbToOklab,
  oklabToLinearSrgb,
  packAlphaPair,
  rasterizeGradientLut,
} from './gradient-lut';

describe('gradient-lut (C5.1)', () => {
  it('roundtrips linear sRGB through OkLab accurately', () => {
    const samples: Array<[number, number, number]> = [
      [0, 0, 0],
      [1, 1, 1],
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
      [0.2, 0.5, 0.8],
    ];
    for (const [r, g, b] of samples) {
      const lab = linearSrgbToOklab(r, g, b);
      const back = oklabToLinearSrgb(lab.l, lab.a, lab.b);
      expect(back[0]).toBeCloseTo(r, 4);
      expect(back[1]).toBeCloseTo(g, 4);
      expect(back[2]).toBeCloseTo(b, 4);
    }
  });

  it('rasterizes multi-stop gradients (>= 8 stops) and keeps OkLab midpoint distinct from linear RGB', () => {
    const stops = [
      { pos: 0, color: [1, 0, 0, 1] as const },
      { pos: 0.14, color: [1, 0.5, 0, 1] as const },
      { pos: 0.28, color: [1, 1, 0, 1] as const },
      { pos: 0.42, color: [0, 1, 0, 1] as const },
      { pos: 0.57, color: [0, 1, 1, 1] as const },
      { pos: 0.71, color: [0, 0, 1, 1] as const },
      { pos: 0.85, color: [0.5, 0, 1, 1] as const },
      { pos: 1, color: [1, 0, 1, 0.5] as const },
    ];
    const lut = rasterizeGradientLut(stops, 'oklab', 256, true);
    expect(lut.byteLength).toBe(256 * 4);
    expect(lut[0]).toBe(255);
    expect(lut[1]).toBe(0);
    expect(lut[2]).toBe(0);
    expect(lut[lut.length - 1]).toBe(128);

    // 2-stop red -> blue midpoint: OkLab stays perceptually brighter/different hue than linear RGB
    const pair = [
      { pos: 0, color: [1, 0, 0, 1] as const },
      { pos: 1, color: [0, 0, 1, 1] as const },
    ];
    const linLut = rasterizeGradientLut(pair, 'linear', 129, false);
    const okLut = rasterizeGradientLut(pair, 'oklab', 129, false);
    const mid = 64 * 4;
    const diff = Math.abs(linLut[mid] - okLut[mid]) + Math.abs(linLut[mid + 1] - okLut[mid + 1]) + Math.abs(linLut[mid + 2] - okLut[mid + 2]);
    expect(diff).toBeGreaterThan(20);
  });

  it('packs alpha pairs as exact 16-bit integer', () => {
    expect(packAlphaPair(0, 0)).toBe(0);
    expect(packAlphaPair(1, 1)).toBe(0xFFFF);
    expect(packAlphaPair(0.5, 0)).toBe(128 << 8);
  });
});
