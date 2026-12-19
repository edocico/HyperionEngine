/** Glyph metrics from MSDF atlas JSON metadata (msdf-atlas-gen format). */
export interface GlyphMetrics {
  unicode: number;
  advance: number;
  planeBounds?: { left: number; bottom: number; right: number; top: number };
  atlasBounds?: { left: number; bottom: number; right: number; top: number };
  /** True when glyph lives in the companion sRGB color emoji atlas (C5.2). */
  isEmoji?: boolean;
}

/** Font atlas metadata parsed from msdf-atlas-gen JSON output. */
export interface FontAtlas {
  atlas: {
    type: 'msdf' | 'mtsdf' | 'sdf';
    distanceRange: number;
    size: number;
    width: number;
    height: number;
  };
  metrics: {
    lineHeight: number;
    ascender: number;
    descender: number;
  };
  glyphs: GlyphMetrics[];
  /** Indexed by unicode code point for O(1) lookup. */
  glyphMap: Map<number, GlyphMetrics>;
  /** Optional kerning pair adjustments indexed by `"${left}:${right}"` in em units (C5.2). */
  kerningMap?: Map<string, number>;
}

/** Look up horizontal kerning adjustment (in em units) between two Unicode code points. */
export function getKerning(atlas: FontAtlas, leftCp: number, rightCp: number): number {
  if (!atlas.kerningMap || atlas.kerningMap.size === 0) return 0;
  return atlas.kerningMap.get(`${leftCp}:${rightCp}`) ?? 0;
}

/** Parse msdf-atlas-gen JSON metadata into a FontAtlas (including optional kerning pairs). */
export function parseFontAtlas(json: unknown): FontAtlas {
  const data = json as {
    atlas: FontAtlas['atlas'];
    metrics: FontAtlas['metrics'];
    glyphs?: GlyphMetrics[];
    kerning?: Array<{ unicode1?: number; unicode2?: number; first?: number; second?: number; advance?: number; amount?: number }>;
    kernings?: Array<{ unicode1?: number; unicode2?: number; first?: number; second?: number; advance?: number; amount?: number }>;
  };
  const glyphs: GlyphMetrics[] = data.glyphs ?? [];
  const glyphMap = new Map<number, GlyphMetrics>();
  for (const g of glyphs) {
    glyphMap.set(g.unicode, g);
  }
  const kerningMap = new Map<string, number>();
  const rawKern = data.kerning ?? data.kernings ?? [];
  for (const k of rawKern) {
    const u1 = k.unicode1 ?? k.first;
    const u2 = k.unicode2 ?? k.second;
    const adv = k.advance ?? k.amount;
    if (typeof u1 === 'number' && typeof u2 === 'number' && typeof adv === 'number' && Number.isFinite(adv)) {
      kerningMap.set(`${u1}:${u2}`, adv);
    }
  }
  return {
    atlas: data.atlas,
    metrics: data.metrics,
    glyphs,
    glyphMap,
    kerningMap,
  };
}

/** Load a font atlas from URL (JSON metadata + PNG texture). */
export async function loadFontAtlas(
  jsonUrl: string,
  textureUrl: string,
): Promise<{ atlas: FontAtlas; bitmap: ImageBitmap }> {
  const [jsonResp, bitmapResp] = await Promise.all([
    fetch(jsonUrl).then((r) => r.json()),
    fetch(textureUrl).then((r) => r.blob()).then((b) => createImageBitmap(b)),
  ]);
  return { atlas: parseFontAtlas(jsonResp), bitmap: bitmapResp };
}
