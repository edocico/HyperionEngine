import { getKerning, type FontAtlas, type GlyphMetrics } from './font-atlas';

export type TextAlign = 'left' | 'center' | 'right';
export type TextVerticalAlign = 'top' | 'middle' | 'bottom';

/** Styled span inside rich text layout (C5.2). */
export interface TextSpan {
  readonly text: string;
  readonly color?: readonly [number, number, number, number];
  readonly fontSize?: number;
  readonly outlineColor?: readonly [number, number, number];
  readonly outlineWidth?: number;
  readonly letterSpacing?: number;
}

/** Extended layout options (all optional for backward compatibility). */
export interface TextLayoutOptions {
  readonly maxWidth?: number;
  readonly align?: TextAlign;
  readonly verticalAlign?: TextVerticalAlign;
  readonly lineHeight?: number;
  readonly letterSpacing?: number;
  readonly kerning?: boolean;
  readonly rtl?: boolean | 'auto';
}

/** Positioned glyph for rendering. */
export interface LayoutGlyph {
  unicode: number;
  metrics: GlyphMetrics;
  x: number;
  y: number;
  width: number;
  height: number;
  charIndex?: number;
  lineIndex?: number;
  advance?: number;
  fontSize?: number;
  color?: readonly [number, number, number, number];
  outlineColor?: readonly [number, number, number];
  outlineWidth?: number;
  isEmoji?: boolean;
}

/** Single laid-out line with hit-testing / selection bounds. */
export interface LayoutLine {
  readonly index: number;
  readonly y: number;
  readonly baselineY: number;
  readonly width: number;
  readonly height: number;
  readonly startChar: number;
  readonly endChar: number;
  readonly glyphs: LayoutGlyph[];
}

/** Full layout result returned by {@link layoutRichText}. */
export interface TextLayoutResult {
  readonly glyphs: LayoutGlyph[];
  readonly lines: LayoutLine[];
  readonly width: number;
  readonly height: number;
}

/** Selection highlight rectangle returned by {@link getSelectionRects}. */
export interface SelectionRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly lineIndex: number;
}

interface CharToken {
  readonly cp: number;
  readonly charIndex: number;
  readonly charLen: number;
  readonly fontSize: number;
  readonly letterSpacing: number;
  readonly color?: readonly [number, number, number, number];
  readonly outlineColor?: readonly [number, number, number];
  readonly outlineWidth?: number;
  readonly isNewline: boolean;
  readonly isSpace: boolean;
  readonly isRtl: boolean;
}

function isRtlCodePoint(cp: number): boolean {
  return (cp >= 0x0590 && cp <= 0x08FF) || (cp >= 0xFB1D && cp <= 0xFDFF) || (cp >= 0xFE70 && cp <= 0xFEFF);
}

function tokenizeSpans(
  spans: readonly TextSpan[],
  defaultFontSize: number,
  defaultLetterSpacing: number,
): CharToken[] {
  const tokens: CharToken[] = [];
  let charIndex = 0;
  for (const span of spans) {
    const s = span.text;
    const fSize = span.fontSize ?? defaultFontSize;
    const ls = span.letterSpacing ?? defaultLetterSpacing;
    let i = 0;
    while (i < s.length) {
      const cp = s.codePointAt(i)!;
      const charLen = cp > 0xFFFF ? 2 : 1;
      if (cp === 13 && i + 1 < s.length && s.charCodeAt(i + 1) === 10) {
        // Collapse \r\n into a single newline token spanning 2 UTF-16 code units
        tokens.push({
          cp: 10,
          charIndex,
          charLen: 2,
          fontSize: fSize,
          letterSpacing: ls,
          color: span.color,
          outlineColor: span.outlineColor,
          outlineWidth: span.outlineWidth,
          isNewline: true,
          isSpace: false,
          isRtl: false,
        });
        i += 2;
        charIndex += 2;
        continue;
      }
      tokens.push({
        cp,
        charIndex,
        charLen,
        fontSize: fSize,
        letterSpacing: ls,
        color: span.color,
        outlineColor: span.outlineColor,
        outlineWidth: span.outlineWidth,
        isNewline: cp === 10,
        isSpace: cp === 32 || cp === 9,
        isRtl: isRtlCodePoint(cp),
      });
      i += charLen;
      charIndex += charLen;
    }
  }
  return tokens;
}

/** Lightweight BiDi visual reordering: reverse contiguous RTL runs (preserving LTR runs). */
function applyLightBidi(line: CharToken[], rtlMode: boolean | 'auto'): CharToken[] {
  const hasRtl = rtlMode === true || (rtlMode === 'auto' && line.some((t) => t.isRtl));
  if (!hasRtl) return line;
  if (rtlMode === true && !line.some((t) => !t.isRtl && !t.isSpace && t.cp >= 0x41 && t.cp <= 0x7A)) {
    return [...line].reverse();
  }
  const out: CharToken[] = [];
  let i = 0;
  while (i < line.length) {
    if (!line[i].isRtl) {
      out.push(line[i++]);
      continue;
    }
    let j = i;
    while (j < line.length && (line[j].isRtl || (line[j].isSpace && j + 1 < line.length && line[j + 1].isRtl))) {
      j++;
    }
    for (let k = j - 1; k >= i; k--) out.push(line[k]);
    i = j;
  }
  return out;
}

/** Advance width of a single token including kerning against `prevCp`. */
function measureToken(
  token: CharToken,
  prevCp: number,
  atlas: FontAtlas,
  useKerning: boolean,
): number {
  const glyph = atlas.glyphMap.get(token.cp);
  if (!glyph) return 0;
  const kern = useKerning && prevCp >= 0 ? getKerning(atlas, prevCp, token.cp) * token.fontSize : 0;
  return glyph.advance * token.fontSize + token.letterSpacing + kern;
}

/** Rich multi-line, word-wrap, kerning, BiDi/RTL, aligned text layout (C5.2). */
export function layoutRichText(
  spans: readonly TextSpan[],
  atlas: FontAtlas,
  defaultFontSize: number,
  startX = 0,
  startY = 0,
  options: TextLayoutOptions = {},
): TextLayoutResult {
  const maxWidth = options.maxWidth ?? 0;
  const align: TextAlign = options.align ?? 'left';
  const vAlign: TextVerticalAlign = options.verticalAlign ?? 'top';
  const lineHeightFactor = options.lineHeight ?? atlas.metrics.lineHeight ?? 1.2;
  const letterSpacing = options.letterSpacing ?? 0;
  const useKerning = options.kerning !== false;
  const rtlMode = options.rtl ?? 'auto';

  const tokens = tokenizeSpans(spans, defaultFontSize, letterSpacing);

  // Split into explicit lines and apply greedy word-wrap when maxWidth > 0.
  const wrappedLines: Array<{ tokens: CharToken[]; startChar: number; endChar: number }> = [];
  let hardLine: CharToken[] = [];
  const flushHardLine = (endCharFallback: number) => {
    if (hardLine.length === 0) {
      wrappedLines.push({ tokens: [], startChar: endCharFallback, endChar: endCharFallback });
      return;
    }
    if (maxWidth <= 0) {
      wrappedLines.push({
        tokens: hardLine,
        startChar: hardLine[0].charIndex,
        endChar: hardLine[hardLine.length - 1].charIndex + hardLine[hardLine.length - 1].charLen,
      });
      hardLine = [];
      return;
    }
    let cur: CharToken[] = [];
    let curW = 0;
    let lastSpaceIdx = -1;
    let prevCp = -1;
    for (let i = 0; i < hardLine.length; i++) {
      const tok = hardLine[i];
      const adv = measureToken(tok, prevCp, atlas, useKerning);
      if (cur.length > 0 && curW + adv > maxWidth && !tok.isSpace) {
        if (lastSpaceIdx >= 0) {
          const piece = cur.slice(0, lastSpaceIdx);
          wrappedLines.push({
            tokens: piece,
            startChar: piece[0]?.charIndex ?? tok.charIndex,
            endChar: piece.length > 0 ? piece[piece.length - 1].charIndex + piece[piece.length - 1].charLen : tok.charIndex,
          });
          cur = cur.slice(lastSpaceIdx + 1);
          curW = 0;
          prevCp = -1;
          for (const rem of cur) {
            curW += measureToken(rem, prevCp, atlas, useKerning);
            prevCp = rem.cp;
          }
          lastSpaceIdx = -1;
        } else {
          wrappedLines.push({
            tokens: cur,
            startChar: cur[0].charIndex,
            endChar: cur[cur.length - 1].charIndex + cur[cur.length - 1].charLen,
          });
          cur = [];
          curW = 0;
          prevCp = -1;
        }
      }
      if (tok.isSpace) lastSpaceIdx = cur.length;
      cur.push(tok);
      curW += adv;
      prevCp = tok.cp;
    }
    if (cur.length > 0) {
      wrappedLines.push({
        tokens: cur,
        startChar: cur[0].charIndex,
        endChar: cur[cur.length - 1].charIndex + cur[cur.length - 1].charLen,
      });
    }
    hardLine = [];
  };

  for (const tok of tokens) {
    if (tok.isNewline) {
      flushHardLine(tok.charIndex);
    } else {
      hardLine.push(tok);
    }
  }
  const endAll = tokens.length > 0 ? tokens[tokens.length - 1].charIndex + tokens[tokens.length - 1].charLen : 0;
  if (hardLine.length > 0 || wrappedLines.length === 0) {
    flushHardLine(endAll);
  }

  // Compute line widths and total block height
  const lineMetrics = wrappedLines.map((wl) => {
    const ordered = applyLightBidi(wl.tokens, rtlMode);
    let maxFontSize = defaultFontSize;
    let w = 0;
    let prevCp = -1;
    for (const tok of ordered) {
      if (tok.fontSize > maxFontSize) maxFontSize = tok.fontSize;
      w += measureToken(tok, prevCp, atlas, useKerning);
      prevCp = tok.cp;
    }
    return {
      ordered,
      width: w,
      lineHeight: maxFontSize * lineHeightFactor,
      startChar: wl.startChar,
      endChar: wl.endChar,
    };
  });

  const blockWidth = lineMetrics.reduce((m, l) => Math.max(m, l.width), 0);
  const blockHeight = lineMetrics.reduce((sum, l) => sum + l.lineHeight, 0);
  const alignRefWidth = maxWidth > 0 ? maxWidth : blockWidth;

  let vOffset = 0;
  if (vAlign === 'middle') vOffset = blockHeight * 0.5;
  else if (vAlign === 'bottom') vOffset = blockHeight;

  const allGlyphs: LayoutGlyph[] = [];
  const lines: LayoutLine[] = [];
  let lineTopOffset = 0;

  for (let li = 0; li < lineMetrics.length; li++) {
    const lm = lineMetrics[li];
    const baselineY = startY + vOffset - lineTopOffset;
    const xOffset = align === 'center'
      ? (alignRefWidth - lm.width) * 0.5
      : align === 'right'
        ? (alignRefWidth - lm.width)
        : 0;
    let cursorX = startX + xOffset;
    let prevCp = -1;
    const lineGlyphs: LayoutGlyph[] = [];

    for (const tok of lm.ordered) {
      const glyph = atlas.glyphMap.get(tok.cp);
      if (!glyph) continue;
      const kern = useKerning && prevCp >= 0 ? getKerning(atlas, prevCp, tok.cp) * tok.fontSize : 0;
      cursorX += kern;
      const advance = glyph.advance * tok.fontSize + tok.letterSpacing;
      if (glyph.planeBounds && glyph.atlasBounds) {
        const pb = glyph.planeBounds;
        const lg: LayoutGlyph = {
          unicode: tok.cp,
          metrics: glyph,
          x: cursorX + pb.left * tok.fontSize,
          y: baselineY + pb.bottom * tok.fontSize,
          width: (pb.right - pb.left) * tok.fontSize,
          height: (pb.top - pb.bottom) * tok.fontSize,
          charIndex: tok.charIndex,
          lineIndex: li,
          advance,
          fontSize: tok.fontSize,
          color: tok.color,
          outlineColor: tok.outlineColor,
          outlineWidth: tok.outlineWidth,
          isEmoji: glyph.isEmoji,
        };
        lineGlyphs.push(lg);
        allGlyphs.push(lg);
      }
      cursorX += advance;
      prevCp = tok.cp;
    }

    lines.push({
      index: li,
      y: baselineY - lm.lineHeight,
      baselineY,
      width: lm.width,
      height: lm.lineHeight,
      startChar: lm.startChar,
      endChar: lm.endChar,
      glyphs: lineGlyphs,
    });
    lineTopOffset += lm.lineHeight;
  }

  return { glyphs: allGlyphs, lines, width: blockWidth, height: blockHeight };
}

/**
 * Layout a string into positioned glyphs using atlas metrics.
 * Preserves the original 5-arg signature with optional 6th `options`.
 */
export function layoutText(
  text: string,
  atlas: FontAtlas,
  fontSize: number,
  startX: number,
  startY: number,
  options?: TextLayoutOptions,
): LayoutGlyph[] {
  if (!options) {
    // Fast exact legacy path preserving original single-line behavior
    const scale = fontSize / atlas.atlas.size;
    const result: LayoutGlyph[] = [];
    let cursorX = startX;
    let prevCp = -1;
    for (let i = 0; i < text.length; ) {
      const code = text.codePointAt(i)!;
      const step = code > 0xFFFF ? 2 : 1;
      const glyph = atlas.glyphMap.get(code);
      if (glyph) {
        if (prevCp >= 0) cursorX += getKerning(atlas, prevCp, code) * fontSize;
        if (glyph.planeBounds && glyph.atlasBounds) {
          const pb = glyph.planeBounds;
          result.push({
            unicode: code,
            metrics: glyph,
            x: cursorX + pb.left * fontSize,
            y: startY + pb.bottom * fontSize,
            width: (pb.right - pb.left) * fontSize,
            height: (pb.top - pb.bottom) * fontSize,
            charIndex: i,
            lineIndex: 0,
            advance: glyph.advance * fontSize,
            fontSize,
            isEmoji: glyph.isEmoji,
          });
        }
        cursorX += glyph.advance * scale * atlas.atlas.size;
        prevCp = code;
      }
      i += step;
    }
    return result;
  }
  return layoutRichText([{ text }], atlas, fontSize, startX, startY, options).glyphs;
}

/** Map a `(x, y)` point in layout coordinates to the nearest UTF-16 character index. */
export function hitTestText(
  layout: TextLayoutResult,
  x: number,
  y: number,
): { charIndex: number; lineIndex: number; column: number } {
  if (layout.lines.length === 0) {
    return { charIndex: 0, lineIndex: 0, column: 0 };
  }
  let bestLine = layout.lines[0];
  let bestDist = Infinity;
  for (const line of layout.lines) {
    const midY = line.baselineY - line.height * 0.5;
    const d = Math.abs(y - midY);
    if (d < bestDist) {
      bestDist = d;
      bestLine = line;
    }
  }
  let charIndex = bestLine.startChar;
  let column = 0;
  for (let i = 0; i < bestLine.glyphs.length; i++) {
    const g = bestLine.glyphs[i];
    const midX = g.x + (g.advance ?? g.width) * 0.5;
    if (x < midX) {
      charIndex = g.charIndex ?? (bestLine.startChar + i);
      column = i;
      return { charIndex, lineIndex: bestLine.index, column };
    }
    charIndex = (g.charIndex ?? (bestLine.startChar + i)) + (g.unicode > 0xFFFF ? 2 : 1);
    column = i + 1;
  }
  return { charIndex: Math.min(charIndex, bestLine.endChar), lineIndex: bestLine.index, column };
}

/** Return per-line highlight rectangles for the UTF-16 range `[start, end)`. */
export function getSelectionRects(
  layout: TextLayoutResult,
  start: number,
  end: number,
): SelectionRect[] {
  const lo = Math.min(start, end);
  const hi = Math.max(start, end);
  if (hi <= lo) return [];
  const rects: SelectionRect[] = [];
  for (const line of layout.lines) {
    let minX = Infinity;
    let maxX = -Infinity;
    for (const g of line.glyphs) {
      const ci = g.charIndex ?? -1;
      const cl = g.unicode > 0xFFFF ? 2 : 1;
      if (ci < hi && ci + cl > lo) {
        minX = Math.min(minX, g.x);
        maxX = Math.max(maxX, g.x + Math.max(g.width, g.advance ?? 0));
      }
    }
    if (minX < maxX) {
      rects.push({
        x: minX,
        y: line.y,
        width: maxX - minX,
        height: line.height,
        lineIndex: line.index,
      });
    }
  }
  return rects;
}
