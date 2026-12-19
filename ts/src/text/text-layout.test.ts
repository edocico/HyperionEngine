import { describe, it, expect } from 'vitest';
import { getSelectionRects, hitTestText, layoutRichText, layoutText } from './text-layout';
import { parseFontAtlas, getKerning, type FontAtlas } from './font-atlas';

const mockAtlas: FontAtlas = {
  atlas: { type: 'msdf', distanceRange: 4, size: 32, width: 512, height: 512 },
  metrics: { lineHeight: 1.2, ascender: 0.8, descender: -0.2 },
  glyphs: [
    { unicode: 72, advance: 0.6, planeBounds: { left: 0, bottom: 0, right: 0.5, top: 0.8 }, atlasBounds: { left: 0, bottom: 0, right: 16, top: 26 } },
    { unicode: 105, advance: 0.3, planeBounds: { left: 0.05, bottom: 0, right: 0.25, top: 0.8 }, atlasBounds: { left: 20, bottom: 0, right: 26, top: 26 } },
    { unicode: 32, advance: 0.25 },
    { unicode: 65, advance: 0.6, planeBounds: { left: 0, bottom: 0, right: 0.55, top: 0.8 }, atlasBounds: { left: 30, bottom: 0, right: 48, top: 26 } },
    { unicode: 86, advance: 0.6, planeBounds: { left: 0, bottom: 0, right: 0.55, top: 0.8 }, atlasBounds: { left: 50, bottom: 0, right: 68, top: 26 } },
    { unicode: 0x05D0, advance: 0.5, planeBounds: { left: 0, bottom: 0, right: 0.45, top: 0.8 }, atlasBounds: { left: 70, bottom: 0, right: 86, top: 26 } }, // Hebrew Alef
    { unicode: 0x05D1, advance: 0.5, planeBounds: { left: 0, bottom: 0, right: 0.45, top: 0.8 }, atlasBounds: { left: 90, bottom: 0, right: 106, top: 26 } }, // Hebrew Bet
    { unicode: 0x1F600, advance: 1.0, planeBounds: { left: 0, bottom: 0, right: 0.9, top: 0.9 }, atlasBounds: { left: 0, bottom: 0, right: 32, top: 32 }, isEmoji: true },
  ],
  glyphMap: new Map(),
  kerningMap: new Map([['65:86', -0.1]]),
};
for (const g of mockAtlas.glyphs) mockAtlas.glyphMap.set(g.unicode, g);

describe('layoutText & layoutRichText (C5.2)', () => {
  it('should position glyphs sequentially (backward-compat 5-arg signature)', () => {
    const glyphs = layoutText('Hi', mockAtlas, 32, 100, 200);
    expect(glyphs).toHaveLength(2);
    expect(glyphs[0].unicode).toBe(72);
    expect(glyphs[0].x).toBe(100);
    expect(glyphs[1].x).toBeGreaterThan(glyphs[0].x);
  });

  it('should skip missing glyphs', () => {
    const glyphs = layoutText('H?i', mockAtlas, 32, 0, 0);
    expect(glyphs).toHaveLength(2);
  });

  it('should scale with fontSize', () => {
    const small = layoutText('H', mockAtlas, 16, 0, 0);
    const large = layoutText('H', mockAtlas, 64, 0, 0);
    expect(large[0].width).toBeGreaterThan(small[0].width);
  });

  it('parses kerning pairs from msdf-atlas-gen JSON', () => {
    const parsed = parseFontAtlas({
      atlas: mockAtlas.atlas,
      metrics: mockAtlas.metrics,
      glyphs: mockAtlas.glyphs,
      kerning: [{ unicode1: 65, unicode2: 86, advance: -0.12 }],
    });
    expect(getKerning(parsed, 65, 86)).toBeCloseTo(-0.12, 6);
    expect(getKerning(parsed, 72, 105)).toBe(0);
  });

  it('applies kerning, letterSpacing, multi-line \\r\\n, and word wrap', () => {
    const kerned = layoutRichText([{ text: 'AV' }], mockAtlas, 10, 0, 0, { kerning: true });
    const unkerned = layoutRichText([{ text: 'AV' }], mockAtlas, 10, 0, 0, { kerning: false });
    expect(kerned.width).toBeLessThan(unkerned.width);

    const wrapped = layoutRichText([{ text: 'Hi Hi\r\nHi' }], mockAtlas, 10, 0, 0, { maxWidth: 12, align: 'center' });
    expect(wrapped.lines.length).toBe(3);
    expect(wrapped.lines[0].glyphs[0].x).toBeGreaterThan(0); // centered inside maxWidth
  });

  it('handles UTF-16 surrogate pairs (emoji) and lightweight BiDi/RTL reordering', () => {
    const emojiRes = layoutRichText([{ text: 'H😀i' }], mockAtlas, 10, 0, 0);
    expect(emojiRes.glyphs.map((g) => g.unicode)).toEqual([72, 0x1F600, 105]);
    expect(emojiRes.glyphs[1].isEmoji).toBe(true);
    expect(emojiRes.glyphs[2].charIndex).toBe(3); // surrogate pair takes 2 UTF-16 code units

    const rtlRes = layoutRichText([{ text: 'אב' }], mockAtlas, 10, 0, 0, { rtl: 'auto' });
    expect(rtlRes.glyphs.map((g) => g.unicode)).toEqual([0x05D1, 0x05D0]); // visually reversed
  });

  it('supports rich spans, hitTestText, and getSelectionRects', () => {
    const res = layoutRichText(
      [
        { text: 'Hi', color: [1, 0, 0, 1], fontSize: 10 },
        { text: '\nAV', color: [0, 1, 0, 1], fontSize: 20 },
      ],
      mockAtlas,
      10,
      0,
      0,
      { verticalAlign: 'middle' },
    );
    expect(res.lines).toHaveLength(2);
    expect(res.glyphs[0].color).toEqual([1, 0, 0, 1]);
    expect(res.glyphs[2].fontSize).toBe(20);

    const hit = hitTestText(res, res.glyphs[1].x + 0.1, res.lines[0].baselineY - res.lines[0].height * 0.5);
    expect(hit.lineIndex).toBe(0);
    expect(hit.charIndex).toBe(1);

    const rects = getSelectionRects(res, 1, 5);
    expect(rects).toHaveLength(2);
    expect(rects[0].width).toBeGreaterThan(0);
    expect(rects[1].width).toBeGreaterThan(0);
  });
});
