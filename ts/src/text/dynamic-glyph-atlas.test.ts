import { describe, it, expect } from 'vitest';
import { compute2dEdtSdf, DynamicGlyphAtlas, isColorEmojiCodePoint } from './dynamic-glyph-atlas';
import type { TextureHandle, TextureRegion } from '../types';

describe('DynamicGlyphAtlas & 2D EDT SDF (C5.2)', () => {
  it('computes accurate signed Euclidean distance field via Felzenszwalb-Huttenlocher EDT', () => {
    const w = 17;
    const h = 17;
    const mask = new Uint8Array(w * h);
    for (let y = 6; y <= 10; y++) {
      for (let x = 6; x <= 10; x++) mask[y * w + x] = 255;
    }
    const sdf = compute2dEdtSdf(mask, w, h, 4);
    expect(sdf[8 * w + 8]).toBeGreaterThan(128); // center well inside
    expect(sdf[0]).toBe(0); // corner well outside
    expect(sdf[8 * w + 4]).toBeLessThan(128); // 2 px outside
    expect(sdf[8 * w + 4]).toBe(sdf[8 * w + 12]); // symmetric left/right
  });

  it('routes regular glyphs to SDF atlas and color emoji to companion sRGB atlas with incremental uploads', () => {
    const created: Array<{ w: number; h: number; cs: string }> = [];
    const updates: Array<{ h: number; region?: TextureRegion }> = [];
    const released: number[] = [];
    let nextH = 1;

    const dyn = new DynamicGlyphAtlas({
      width: 1024,
      height: 1024,
      fontSize: 32,
      spread: 4,
      createDynamicTexture: (w, h, cs) => {
        created.push({ w, h, cs });
        return (nextH++) as TextureHandle;
      },
      updateTexture: (h, _data, region) => {
        updates.push({ h, region });
      },
      releaseTexture: (h) => released.push(h),
    });

    const added1 = dyn.ensureGlyphs('AB😀');
    expect(added1).toBe(3);
    expect(dyn.ensureGlyphs('AB😀')).toBe(0); // cached
    expect(created).toEqual([
      { w: 1024, h: 1024, cs: 'linear' },
      { w: 1024, h: 1024, cs: 'srgb' },
    ]);
    expect(updates).toHaveLength(3);
    expect(updates[0].h).toBe(1); // SDF
    expect(updates[2].h).toBe(2); // emoji
    expect(isColorEmojiCodePoint(0x1F600)).toBe(true);
    expect(isColorEmojiCodePoint(65)).toBe(false);

    const atlas = dyn.asFontAtlas();
    expect(atlas.glyphMap.get(65)?.atlasBounds).toBeDefined();
    expect(atlas.glyphMap.get(0x1F600)?.isEmoji).toBe(true);

    dyn.destroy();
    expect(released).toEqual([1, 2]);
  });
});
