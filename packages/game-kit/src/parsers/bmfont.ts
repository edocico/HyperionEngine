import type { FontAtlas, GlyphMetrics, MeshData, MeshHandle, TextureHandle } from 'hyperion-engine';
import { isRecord, type UvRect } from './types';

export interface BMFontInfo {
  readonly face: string;
  readonly size: number;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly unicode: boolean;
  readonly smooth: boolean;
  readonly padding: readonly [number, number, number, number];
  readonly spacing: readonly [number, number];
}

export interface BMFontCommon {
  readonly lineHeight: number;
  readonly base: number;
  readonly scaleW: number;
  readonly scaleH: number;
  readonly pages: number;
  readonly packed: boolean;
}

export interface BMFontPage {
  readonly id: number;
  readonly file: string;
}

export interface BMFontChar {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly xoffset: number;
  readonly yoffset: number;
  readonly xadvance: number;
  readonly page: number;
  readonly chnl: number;
}

export interface BMFontKerning {
  readonly first: number;
  readonly second: number;
  readonly amount: number;
}

export interface BMFontData {
  readonly info: BMFontInfo;
  readonly common: BMFontCommon;
  readonly pages: readonly BMFontPage[];
  readonly chars: ReadonlyMap<number, BMFontChar>;
  readonly kernings: readonly BMFontKerning[];
  readonly kerningMap: ReadonlyMap<string, number>;
}

export interface BMFontToFontAtlasOptions {
  readonly type?: 'msdf' | 'mtsdf' | 'sdf';
  readonly distanceRange?: number;
  /** Default `'top'` (matches Hyperion `DynamicGlyphAtlas`). */
  readonly atlasYOrigin?: 'top' | 'bottom';
}

export interface BitmapTextLayoutOptions {
  readonly fontSize?: number;
  readonly align?: 'left' | 'center' | 'right';
  readonly maxWidth?: number;
  readonly lineHeight?: number;
  readonly letterSpacing?: number;
  readonly kerning?: boolean;
}

export interface BitmapTextGlyphPlacement {
  readonly id: number;
  readonly char: BMFontChar;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly u0: number;
  readonly v0: number;
  readonly u1: number;
  readonly v1: number;
}

export interface BitmapTextLayout {
  readonly glyphs: readonly BitmapTextGlyphPlacement[];
  readonly width: number;
  readonly height: number;
  readonly lineCount: number;
}

export interface BitmapTextMeshOptions extends BitmapTextLayoutOptions {
  readonly color?: readonly [number, number, number, number];
  /** Optional base UV rect when the BMFont page is packed inside a GPU texture tier. */
  readonly baseRect?: UvRect;
  /** Anchor offset relative to layout width/height (`(0.5, 0.5)` centers around local origin). */
  readonly anchorX?: number;
  readonly anchorY?: number;
}

export interface BitmapTextEngineLike {
  createMesh(data: MeshData): MeshHandle;
  updateMesh(handle: MeshHandle, data: MeshData): boolean;
  destroyMesh(handle: MeshHandle): boolean;
  spawn(opts?: { mode?: '2d' | '3d' }): BitmapTextEntityLike;
}

export interface BitmapTextEntityLike {
  mesh2D(handle: MeshHandle): this;
  texture(handle: TextureHandle): this;
  boundingRadius(radius: number): this;
  transparent(): this;
  position(x: number, y: number, z?: number): this;
  depth(d: number): this;
  destroy(): void;
}

/** Tokenize a single AngelCode `.fnt` key=value line preserving quoted strings with spaces. */
function parseKvLine(line: string): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  // Skip record tag word (info, common, page, char, kerning, ...)
  while (i < line.length && line[i] !== ' ' && line[i] !== '\t') i++;
  while (i < line.length) {
    while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i++;
    if (i >= line.length) break;
    const eq = line.indexOf('=', i);
    if (eq < 0) break;
    const key = line.slice(i, eq).trim();
    i = eq + 1;
    if (line[i] === '"') {
      i++;
      const start = i;
      while (i < line.length && line[i] !== '"') i++;
      out[key] = line.slice(start, i);
      if (i < line.length) i++;
    } else {
      const start = i;
      while (i < line.length && line[i] !== ' ' && line[i] !== '\t') i++;
      out[key] = line.slice(start, i);
    }
  }
  return out;
}

function parseQuadTuple(raw: string | readonly number[] | undefined): [number, number, number, number] {
  if (Array.isArray(raw)) {
    return [Number(raw[0] ?? 0), Number(raw[1] ?? 0), Number(raw[2] ?? 0), Number(raw[3] ?? 0)];
  }
  if (typeof raw === 'string') {
    const parts = raw.split(',').map((p) => Number(p.trim()));
    return [parts[0] || 0, parts[1] || 0, parts[2] || 0, parts[3] || 0];
  }
  return [0, 0, 0, 0];
}

function parsePairTuple(raw: string | readonly number[] | undefined): [number, number] {
  if (Array.isArray(raw)) {
    return [Number(raw[0] ?? 0), Number(raw[1] ?? 0)];
  }
  if (typeof raw === 'string') {
    const parts = raw.split(',').map((p) => Number(p.trim()));
    return [parts[0] || 0, parts[1] || 0];
  }
  return [0, 0];
}

function parseBMFontText(text: string): BMFontData {
  let info: BMFontInfo = {
    face: '',
    size: 16,
    bold: false,
    italic: false,
    unicode: true,
    smooth: false,
    padding: [0, 0, 0, 0],
    spacing: [0, 0],
  };
  let common: BMFontCommon = {
    lineHeight: 16,
    base: 12,
    scaleW: 1,
    scaleH: 1,
    pages: 1,
    packed: false,
  };
  const pages: BMFontPage[] = [];
  const chars = new Map<number, BMFontChar>();
  const kernings: BMFontKerning[] = [];
  const kerningMap = new Map<string, number>();

  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const tagEnd = line.search(/[ \t]/);
    const tag = tagEnd < 0 ? line : line.slice(0, tagEnd);
    const kv = parseKvLine(line);

    if (tag === 'info') {
      info = {
        face: kv.face ?? '',
        size: Math.abs(Number(kv.size ?? 16)) || 16,
        bold: kv.bold === '1',
        italic: kv.italic === '1',
        unicode: kv.unicode !== '0',
        smooth: kv.smooth === '1',
        padding: parseQuadTuple(kv.padding),
        spacing: parsePairTuple(kv.spacing),
      };
    } else if (tag === 'common') {
      common = {
        lineHeight: Number(kv.lineHeight ?? 16) || 16,
        base: Number(kv.base ?? 12) || 12,
        scaleW: Math.max(1, Number(kv.scaleW ?? 1) || 1),
        scaleH: Math.max(1, Number(kv.scaleH ?? 1) || 1),
        pages: Math.max(1, Number(kv.pages ?? 1) || 1),
        packed: kv.packed === '1',
      };
    } else if (tag === 'page') {
      pages.push({
        id: Number(kv.id ?? 0) || 0,
        file: kv.file ?? '',
      });
    } else if (tag === 'char') {
      const id = Number(kv.id);
      if (!Number.isFinite(id)) continue;
      chars.set(id, {
        id,
        x: Number(kv.x ?? 0) || 0,
        y: Number(kv.y ?? 0) || 0,
        width: Number(kv.width ?? 0) || 0,
        height: Number(kv.height ?? 0) || 0,
        xoffset: Number(kv.xoffset ?? 0) || 0,
        yoffset: Number(kv.yoffset ?? 0) || 0,
        xadvance: Number(kv.xadvance ?? 0) || 0,
        page: Number(kv.page ?? 0) || 0,
        chnl: Number(kv.chnl ?? 15) || 15,
      });
    } else if (tag === 'kerning') {
      const first = Number(kv.first);
      const second = Number(kv.second);
      const amount = Number(kv.amount);
      if (Number.isFinite(first) && Number.isFinite(second) && Number.isFinite(amount)) {
        kernings.push({ first, second, amount });
        kerningMap.set(`${first}:${second}`, amount);
      }
    }
  }

  return { info, common, pages, chars, kernings, kerningMap };
}

function parseBMFontJson(obj: Record<string, unknown>): BMFontData {
  const infoRaw = isRecord(obj.info) ? obj.info : {};
  const commonRaw = isRecord(obj.common) ? obj.common : {};

  const info: BMFontInfo = {
    face: typeof infoRaw.face === 'string' ? infoRaw.face : '',
    size: Math.abs(Number(infoRaw.size ?? 16)) || 16,
    bold: Boolean(infoRaw.bold),
    italic: Boolean(infoRaw.italic),
    unicode: infoRaw.unicode !== 0 && infoRaw.unicode !== false,
    smooth: Boolean(infoRaw.smooth),
    padding: parseQuadTuple(infoRaw.padding as string | readonly number[] | undefined),
    spacing: parsePairTuple(infoRaw.spacing as string | readonly number[] | undefined),
  };

  const common: BMFontCommon = {
    lineHeight: Number(commonRaw.lineHeight ?? info.size) || info.size,
    base: Number(commonRaw.base ?? info.size) || info.size,
    scaleW: Math.max(1, Number(commonRaw.scaleW ?? 1) || 1),
    scaleH: Math.max(1, Number(commonRaw.scaleH ?? 1) || 1),
    pages: Math.max(1, Number(commonRaw.pages ?? 1) || 1),
    packed: Boolean(commonRaw.packed),
  };

  const pages: BMFontPage[] = [];
  if (Array.isArray(obj.pages)) {
    for (let i = 0; i < obj.pages.length; i++) {
      const p = obj.pages[i];
      if (typeof p === 'string') {
        pages.push({ id: i, file: p });
      } else if (isRecord(p)) {
        pages.push({ id: Number(p.id ?? i) || i, file: typeof p.file === 'string' ? p.file : '' });
      }
    }
  }

  const chars = new Map<number, BMFontChar>();
  if (Array.isArray(obj.chars)) {
    for (const c of obj.chars) {
      if (!isRecord(c)) continue;
      const id = Number(c.id);
      if (!Number.isFinite(id)) continue;
      chars.set(id, {
        id,
        x: Number(c.x ?? 0) || 0,
        y: Number(c.y ?? 0) || 0,
        width: Number(c.width ?? 0) || 0,
        height: Number(c.height ?? 0) || 0,
        xoffset: Number(c.xoffset ?? 0) || 0,
        yoffset: Number(c.yoffset ?? 0) || 0,
        xadvance: Number(c.xadvance ?? 0) || 0,
        page: Number(c.page ?? 0) || 0,
        chnl: Number(c.chnl ?? 15) || 15,
      });
    }
  }

  const kernings: BMFontKerning[] = [];
  const kerningMap = new Map<string, number>();
  if (Array.isArray(obj.kernings)) {
    for (const k of obj.kernings) {
      if (!isRecord(k)) continue;
      const first = Number(k.first);
      const second = Number(k.second);
      const amount = Number(k.amount);
      if (Number.isFinite(first) && Number.isFinite(second) && Number.isFinite(amount)) {
        kernings.push({ first, second, amount });
        kerningMap.set(`${first}:${second}`, amount);
      }
    }
  }

  return { info, common, pages, chars, kernings, kerningMap };
}

/**
 * Parse AngelCode BMFont in either classic text `.fnt` format or JSON format.
 */
export function parseBMFont(input: string | Record<string, unknown>): BMFontData {
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (trimmed.startsWith('{')) {
      return parseBMFontJson(JSON.parse(trimmed) as Record<string, unknown>);
    }
    return parseBMFontText(trimmed);
  }
  if (isRecord(input)) {
    return parseBMFontJson(input);
  }
  throw new Error('Invalid BMFont input: expected .fnt string or JSON object');
}

/**
 * Convert a parsed {@link BMFontData} into a Hyperion {@link FontAtlas} usable
 * directly with `engine.text.registerFont(name, atlas, textureHandle)`.
 */
export function bmfontToFontAtlas(
  font: BMFontData,
  opts: BMFontToFontAtlasOptions = {},
): FontAtlas {
  const size = Math.max(1, font.info.size);
  const invSize = 1 / size;
  const base = font.common.base;
  const yOrigin = opts.atlasYOrigin ?? 'top';
  const glyphs: GlyphMetrics[] = [];
  const glyphMap = new Map<number, GlyphMetrics>();

  for (const ch of font.chars.values()) {
    const hasQuad = ch.width > 0 && ch.height > 0;
    const atlasBounds = hasQuad
      ? yOrigin === 'top'
        ? {
            left: ch.x,
            bottom: ch.y,
            right: ch.x + ch.width,
            top: ch.y + ch.height,
          }
        : {
            left: ch.x,
            bottom: font.common.scaleH - (ch.y + ch.height),
            right: ch.x + ch.width,
            top: font.common.scaleH - ch.y,
          }
      : undefined;

    const metrics: GlyphMetrics = {
      unicode: ch.id,
      advance: ch.xadvance * invSize,
      planeBounds: hasQuad
        ? {
            left: ch.xoffset * invSize,
            top: (base - ch.yoffset) * invSize,
            right: (ch.xoffset + ch.width) * invSize,
            bottom: (base - ch.yoffset - ch.height) * invSize,
          }
        : undefined,
      atlasBounds,
    };
    glyphs.push(metrics);
    glyphMap.set(ch.id, metrics);
  }

  const kerningMap = new Map<string, number>();
  for (const k of font.kernings) {
    kerningMap.set(`${k.first}:${k.second}`, k.amount * invSize);
  }

  return {
    atlas: {
      type: opts.type ?? 'sdf',
      distanceRange: opts.distanceRange ?? 4,
      size,
      width: font.common.scaleW,
      height: font.common.scaleH,
    },
    metrics: {
      lineHeight: font.common.lineHeight * invSize,
      ascender: base * invSize,
      descender: (base - font.common.lineHeight) * invSize,
    },
    glyphs,
    glyphMap,
    kerningMap,
  };
}

/**
 * Compute Y-up glyph placements for a raster BMFont (with kerning, alignment, and optional word wrap).
 */
export function layoutBitmapText(
  font: BMFontData,
  text: string,
  opts: BitmapTextLayoutOptions = {},
): BitmapTextLayout {
  const fontSize = opts.fontSize ?? font.info.size;
  const scale = fontSize / Math.max(1, font.info.size);
  const lineHeight = (opts.lineHeight ?? font.common.lineHeight / Math.max(1, font.info.size)) * fontSize;
  const letterSpacing = opts.letterSpacing ?? 0;
  const useKerning = opts.kerning !== false;
  const align = opts.align ?? 'left';
  const maxWidth = opts.maxWidth ?? 0;
  const invW = 1 / Math.max(1, font.common.scaleW);
  const invH = 1 / Math.max(1, font.common.scaleH);

  const measureChar = (cp: number, prevCp: number): number => {
    const ch = font.chars.get(cp);
    if (!ch) return 0;
    const kern = useKerning && prevCp >= 0 ? (font.kerningMap.get(`${prevCp}:${cp}`) ?? 0) * scale : 0;
    return kern + ch.xadvance * scale + letterSpacing;
  };

  // Split into wrapped lines
  const lines: string[] = [];
  for (const hardLine of text.split(/\r?\n/)) {
    if (maxWidth <= 0 || hardLine.length === 0) {
      lines.push(hardLine);
      continue;
    }
    let cur = '';
    let curW = 0;
    let prevCp = -1;
    let lastSpace = -1;
    for (let i = 0; i < hardLine.length; ) {
      const cp = hardLine.codePointAt(i)!;
      const len = cp > 0xffff ? 2 : 1;
      const chStr = hardLine.slice(i, i + len);
      const adv = measureChar(cp, prevCp);
      if (cur.length > 0 && curW + adv > maxWidth && cp !== 32) {
        if (lastSpace >= 0) {
          lines.push(cur.slice(0, lastSpace));
          cur = cur.slice(lastSpace + 1);
          curW = 0;
          prevCp = -1;
          for (let j = 0; j < cur.length; ) {
            const c2 = cur.codePointAt(j)!;
            curW += measureChar(c2, prevCp);
            prevCp = c2;
            j += c2 > 0xffff ? 2 : 1;
          }
          lastSpace = -1;
        } else {
          lines.push(cur);
          cur = '';
          curW = 0;
          prevCp = -1;
        }
      }
      if (cp === 32) lastSpace = cur.length;
      cur += chStr;
      curW += adv;
      prevCp = cp;
      i += len;
    }
    lines.push(cur);
  }

  const lineWidths = lines.map((ln) => {
    let w = 0;
    let prev = -1;
    for (let i = 0; i < ln.length; ) {
      const cp = ln.codePointAt(i)!;
      w += measureChar(cp, prev);
      prev = cp;
      i += cp > 0xffff ? 2 : 1;
    }
    return w;
  });

  const blockWidth = lineWidths.reduce((m, w) => Math.max(m, w), 0);
  const blockHeight = lines.length * lineHeight;
  const alignWidth = maxWidth > 0 ? maxWidth : blockWidth;

  const glyphs: BitmapTextGlyphPlacement[] = [];
  for (let li = 0; li < lines.length; li++) {
    const ln = lines[li];
    const xOff = align === 'center' ? (alignWidth - lineWidths[li]) * 0.5 : align === 'right' ? alignWidth - lineWidths[li] : 0;
    const lineTopY = -li * lineHeight;
    let cx = xOff;
    let prev = -1;
    for (let i = 0; i < ln.length; ) {
      const cp = ln.codePointAt(i)!;
      const ch = font.chars.get(cp);
      if (ch) {
        const kern = useKerning && prev >= 0 ? (font.kerningMap.get(`${prev}:${cp}`) ?? 0) * scale : 0;
        cx += kern;
        if (ch.width > 0 && ch.height > 0) {
          const gw = ch.width * scale;
          const gh = ch.height * scale;
          const gx = cx + ch.xoffset * scale;
          const gTop = lineTopY - ch.yoffset * scale;
          glyphs.push({
            id: cp,
            char: ch,
            x: gx,
            y: gTop - gh,
            width: gw,
            height: gh,
            u0: ch.x * invW,
            v0: ch.y * invH,
            u1: (ch.x + ch.width) * invW,
            v1: (ch.y + ch.height) * invH,
          });
        }
        cx += ch.xadvance * scale + letterSpacing;
        prev = cp;
      }
      i += cp > 0xffff ? 2 : 1;
    }
  }

  return { glyphs, width: blockWidth, height: blockHeight, lineCount: lines.length };
}

/**
 * Build a single-draw-call `Mesh2D` geometry for raster pixel-art BMFont text.
 * Uses `v = 1 - imgV` to match `Mesh2D`'s `sampleTierOrWhite` convention.
 */
export function buildBitmapTextMesh(
  font: BMFontData,
  text: string,
  opts: BitmapTextMeshOptions = {},
): { readonly mesh: MeshData; readonly width: number; readonly height: number; readonly boundingRadius: number } {
  const layout = layoutBitmapText(font, text, opts);
  const count = layout.glyphs.length;
  const vertices = new Float32Array(count * 4 * 8);
  const useU32 = count * 4 > 65535;
  const indices = useU32 ? new Uint32Array(count * 6) : new Uint16Array(count * 6);
  const color = opts.color ?? [1, 1, 1, 1];
  const r = color[0];
  const g = color[1];
  const b = color[2];
  const a = color[3];
  const anchorX = opts.anchorX ?? 0;
  const anchorY = opts.anchorY ?? 0;
  const offX = -layout.width * anchorX;
  const offY = layout.height * anchorY;
  const baseRect = opts.baseRect;
  const bu0 = baseRect ? baseRect[0] : 0;
  const bv0 = baseRect ? baseRect[1] : 0;
  const bw = baseRect ? baseRect[2] - baseRect[0] : 1;
  const bh = baseRect ? baseRect[3] - baseRect[1] : 1;

  let maxRadSq = 0;

  for (let i = 0; i < count; i++) {
    const gl = layout.glyphs[i];
    const x0 = gl.x + offX;
    const y0 = gl.y + offY;
    const x1 = x0 + gl.width;
    const y1 = y0 + gl.height;

    const u0 = bu0 + gl.u0 * bw;
    const u1 = bu0 + gl.u1 * bw;
    const imgV0 = bv0 + gl.v0 * bh;
    const imgV1 = bv0 + gl.v1 * bh;
    // Mesh2D calls sampleTierOrWhite which flips v -> (1 - v).
    const vTop = 1 - imgV0;
    const vBot = 1 - imgV1;

    const vb = i * 32;
    // 0: top-left
    vertices[vb + 0] = x0; vertices[vb + 1] = y1; vertices[vb + 2] = u0; vertices[vb + 3] = vTop;
    vertices[vb + 4] = r; vertices[vb + 5] = g; vertices[vb + 6] = b; vertices[vb + 7] = a;
    // 1: top-right
    vertices[vb + 8] = x1; vertices[vb + 9] = y1; vertices[vb + 10] = u1; vertices[vb + 11] = vTop;
    vertices[vb + 12] = r; vertices[vb + 13] = g; vertices[vb + 14] = b; vertices[vb + 15] = a;
    // 2: bottom-right
    vertices[vb + 16] = x1; vertices[vb + 17] = y0; vertices[vb + 18] = u1; vertices[vb + 19] = vBot;
    vertices[vb + 20] = r; vertices[vb + 21] = g; vertices[vb + 22] = b; vertices[vb + 23] = a;
    // 3: bottom-left
    vertices[vb + 24] = x0; vertices[vb + 25] = y0; vertices[vb + 26] = u0; vertices[vb + 27] = vBot;
    vertices[vb + 28] = r; vertices[vb + 29] = g; vertices[vb + 30] = b; vertices[vb + 31] = a;

    const ib = i * 6;
    const baseV = i * 4;
    indices[ib + 0] = baseV;
    indices[ib + 1] = baseV + 2;
    indices[ib + 2] = baseV + 1;
    indices[ib + 3] = baseV;
    indices[ib + 4] = baseV + 3;
    indices[ib + 5] = baseV + 2;

    maxRadSq = Math.max(
      maxRadSq,
      x0 * x0 + y0 * y0,
      x1 * x1 + y0 * y0,
      x1 * x1 + y1 * y1,
      x0 * x0 + y1 * y1,
    );
  }

  return {
    mesh: { vertices, indices },
    width: layout.width,
    height: layout.height,
    boundingRadius: Math.max(0.5, Math.sqrt(maxRadSq)),
  };
}

/**
 * Single-draw-call raster BMFont label rendered via Hyperion `Mesh2D`.
 * Supports in-place updates via `setText()` and `setColor()`.
 */
export class BitmapText implements Disposable {
  readonly entity: BitmapTextEntityLike;
  readonly meshHandle: MeshHandle;
  private readonly engine: BitmapTextEngineLike;
  private readonly font: BMFontData;
  private opts: BitmapTextMeshOptions;
  private text: string;
  private disposed = false;

  constructor(
    engine: BitmapTextEngineLike,
    font: BMFontData,
    texture: TextureHandle,
    initialText: string,
    opts: BitmapTextMeshOptions = {},
  ) {
    this.engine = engine;
    this.font = font;
    this.opts = { ...opts };
    this.text = initialText;

    const built = buildBitmapTextMesh(font, initialText, this.opts);
    this.meshHandle = engine.createMesh(built.mesh);
    this.entity = engine
      .spawn({ mode: '2d' })
      .mesh2D(this.meshHandle)
      .texture(texture)
      .boundingRadius(built.boundingRadius)
      .transparent();
  }

  get currentText(): string {
    return this.text;
  }

  setText(next: string): this {
    if (this.disposed || next === this.text) return this;
    this.text = next;
    const built = buildBitmapTextMesh(this.font, next, this.opts);
    this.engine.updateMesh(this.meshHandle, built.mesh);
    this.entity.boundingRadius(built.boundingRadius);
    return this;
  }

  setColor(r: number, g: number, b: number, a = 1): this {
    if (this.disposed) return this;
    this.opts = { ...this.opts, color: [r, g, b, a] };
    const built = buildBitmapTextMesh(this.font, this.text, this.opts);
    this.engine.updateMesh(this.meshHandle, built.mesh);
    return this;
  }

  position(x: number, y: number): this {
    if (!this.disposed) this.entity.position(x, y);
    return this;
  }

  depth(d: number): this {
    if (!this.disposed) this.entity.depth(d);
    return this;
  }

  destroy(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.entity.destroy();
    this.engine.destroyMesh(this.meshHandle);
  }

  [Symbol.dispose](): void {
    this.destroy();
  }
}
