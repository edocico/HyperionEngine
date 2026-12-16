import { describe, it, expect } from 'vitest';
import {
  srgbToLinear,
  linearToSrgb,
  srgbRgbToLinear,
  linearRgbToSrgb,
  premultiplyRgba8Srgb,
  premultiplyRgba8Linear,
  SCENE_CLEAR_SRGB,
  SCENE_CLEAR_LINEAR,
} from './color';

describe('color (IEC 61966-2-1 sRGB <-> Linear & premultiply)', () => {
  it('matches exact IEC 61966-2-1 transfer endpoints and mid-gray', () => {
    expect(srgbToLinear(0)).toBe(0);
    expect(srgbToLinear(-0.5)).toBe(0);
    expect(srgbToLinear(1)).toBeCloseTo(1, 6);
    expect(srgbToLinear(0.5)).toBeCloseTo(0.21404114, 6);
    expect(srgbToLinear(0.04045)).toBeCloseTo(0.04045 / 12.92, 6);
    expect(linearToSrgb(0)).toBe(0);
    expect(linearToSrgb(1)).toBeCloseTo(1, 6);
    expect(linearToSrgb(0.21404114)).toBeCloseTo(0.5, 5);
  });

  it('round-trips sRGB -> linear -> sRGB across [0, 1] and preserves HDR > 1', () => {
    for (let i = 0; i <= 255; i++) {
      const s = i / 255;
      expect(linearToSrgb(srgbToLinear(s))).toBeCloseTo(s, 5);
    }
    expect(srgbToLinear(1.5)).toBeGreaterThan(1.5);
    expect(linearToSrgb(srgbToLinear(1.5))).toBeCloseTo(1.5, 5);
  });

  it('converts RGB tuples and scene clear constant consistently', () => {
    const lin = srgbRgbToLinear([1, 0.5, 0]);
    expect(lin[0]).toBeCloseTo(1, 6);
    expect(lin[1]).toBeCloseTo(0.21404114, 5);
    expect(lin[2]).toBe(0);
    const back = linearRgbToSrgb(lin);
    expect(back[0]).toBeCloseTo(1, 5);
    expect(back[1]).toBeCloseTo(0.5, 5);
    expect(back[2]).toBe(0);
    expect(SCENE_CLEAR_SRGB).toBeCloseTo(0.067, 6);
    expect(SCENE_CLEAR_LINEAR).toBeCloseTo(srgbToLinear(0.067), 7);
    expect(linearToSrgb(SCENE_CLEAR_LINEAR)).toBeCloseTo(0.067, 6);
  });

  it('premultiplies sRGB RGBA8 bytes in linear space accurately (immune to gamma halo)', () => {
    // 50% opaque pure white (sRGB 255 -> linear 1.0 * 0.502 = 0.502 -> sRGB ~188),
    // whereas naive sRGB premultiply would yield 128!
    const alpha50 = Math.round(0.5 * 255); // 128 -> a = 128/255 = 0.50196
    const src = new Uint8Array([255, 128, 0, alpha50, 0, 0, 0, 0]);
    const dst = premultiplyRgba8Srgb(src);

    const a = alpha50 / 255;
    expect(dst[0]).toBe(Math.round(linearToSrgb(1 * a) * 255));
    expect(dst[0]).toBeGreaterThan(180); // NOT ~128
    expect(dst[1]).toBe(Math.round(linearToSrgb(srgbToLinear(128 / 255) * a) * 255));
    expect(dst[2]).toBe(0);
    expect(dst[3]).toBe(alpha50);
    expect([...dst.subarray(4, 8)]).toEqual([0, 0, 0, 0]);
  });

  it('premultiplies linear RGBA8 bytes cleanly', () => {
    const src = new Uint8Array([200, 100, 50, 128, 255, 255, 255, 0]);
    const dst = premultiplyRgba8Linear(src);
    expect(dst[0]).toBe(Math.round(200 * (128 / 255)));
    expect(dst[1]).toBe(Math.round(100 * (128 / 255)));
    expect(dst[2]).toBe(Math.round(50 * (128 / 255)));
    expect(dst[3]).toBe(128);
    expect([...dst.subarray(4, 8)]).toEqual([0, 0, 0, 0]);
  });
});
