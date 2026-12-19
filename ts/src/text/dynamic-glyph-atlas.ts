import type { FontAtlas, GlyphMetrics } from './font-atlas';
import type { DynamicTextureSource, TextureHandle, TextureRegion } from '../types';

const INF = 1e20;

/** 1D squared Euclidean distance transform (Felzenszwalb-Huttenlocher, O(n)). */
function edt1d(f: Float64Array, n: number, d: Float64Array): void {
  const v = new Int32Array(n);
  const z = new Float64Array(n + 1);
  let k = 0;
  v[0] = 0;
  z[0] = -INF;
  z[1] = INF;
  for (let q = 1; q < n; q++) {
    let s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    while (s <= z[k]) {
      k--;
      s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    }
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = INF;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    const dx = q - v[k];
    d[q] = dx * dx + f[v[k]];
  }
}

function edt2d(grid: Float64Array, width: number, height: number): void {
  const maxDim = Math.max(width, height);
  const f = new Float64Array(maxDim);
  const d = new Float64Array(maxDim);
  // Columns
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) f[y] = grid[y * width + x];
    edt1d(f, height, d);
    for (let y = 0; y < height; y++) grid[y * width + x] = d[y];
  }
  // Rows
  for (let y = 0; y < height; y++) {
    const off = y * width;
    for (let x = 0; x < width; x++) f[x] = grid[off + x];
    edt1d(f, width, d);
    for (let x = 0; x < width; x++) grid[off + x] = d[x];
  }
}

/**
 * Compute an 8-bit signed distance field from a binary/alpha mask (`0..255`)
 * using the exact Felzenszwalb-Huttenlocher 2D Euclidean Distance Transform.
 * Inside edge maps to values `>= 128`, outside `< 128`, normalized by `spread`.
 */
export function compute2dEdtSdf(
  mask: Uint8Array,
  width: number,
  height: number,
  spread = 6,
): Uint8Array {
  const len = width * height;
  const safeSpread = Math.max(1, spread);
  const outer = new Float64Array(len);
  const inner = new Float64Array(len);

  for (let i = 0; i < len; i++) {
    const a = mask[i] / 255;
    if (a >= 0.5) {
      outer[i] = 0;
      inner[i] = a >= 1 ? INF : Math.pow(a - 0.5, 2);
    } else {
      outer[i] = a <= 0 ? INF : Math.pow(0.5 - a, 2);
      inner[i] = 0;
    }
  }
  edt2d(outer, width, height);
  edt2d(inner, width, height);

  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    const sd = Math.sqrt(inner[i]) - Math.sqrt(outer[i]); // positive inside
    const v = 0.5 + sd / (2 * safeSpread);
    out[i] = Math.round(Math.min(1, Math.max(0, v)) * 255);
  }
  return out;
}

/** Heuristic identifying Unicode color emoji code points routed to the companion sRGB atlas. */
export function isColorEmojiCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1F300 && cp <= 0x1FAFF)
    || (cp >= 0x2600 && cp <= 0x27BF)
    || (cp >= 0x1F000 && cp <= 0x1F02F)
    || (cp >= 0x1F1E6 && cp <= 0x1F1FF)
  );
}

export interface DynamicGlyphAtlasOptions {
  readonly width?: number;
  readonly height?: number;
  readonly fontSize?: number;
  readonly fontFamily?: string;
  readonly spread?: number;
  readonly createDynamicTexture?: (width: number, height: number, colorSpace: 'linear' | 'srgb') => TextureHandle | null;
  readonly updateTexture?: (handle: TextureHandle, data: DynamicTextureSource, region?: TextureRegion) => void;
  readonly releaseTexture?: (handle: TextureHandle) => void;
}

interface ShelfState {
  cursorX: number;
  cursorY: number;
  rowHeight: number;
}

/**
 * Runtime shelf-packed 1024×1024 SDF glyph atlas (Felzenszwalb-Huttenlocher 2D EDT)
 * with a companion 1024×1024 sRGB color emoji atlas and incremental GPU region upload (C5.2).
 * Falls back cleanly to a deterministic bitmap rasterizer when `OffscreenCanvas` 2D is unavailable.
 */
export class DynamicGlyphAtlas {
  readonly width: number;
  readonly height: number;
  readonly fontSize: number;
  readonly fontFamily: string;
  readonly spread: number;

  private readonly glyphs = new Map<number, GlyphMetrics>();
  private readonly sdfShelf: ShelfState = { cursorX: 1, cursorY: 1, rowHeight: 0 };
  private readonly emojiShelf: ShelfState = { cursorX: 1, cursorY: 1, rowHeight: 0 };
  private readonly createTex: DynamicGlyphAtlasOptions['createDynamicTexture'];
  private readonly updateTex: DynamicGlyphAtlasOptions['updateTexture'];
  private readonly releaseTex: DynamicGlyphAtlasOptions['releaseTexture'];
  private sdfTexHandle: TextureHandle | null = null;
  private emojiTexHandle: TextureHandle | null = null;
  private canvas: OffscreenCanvas | null = null;
  private ctx: OffscreenCanvasRenderingContext2D | null = null;

  constructor(opts: DynamicGlyphAtlasOptions = {}) {
    this.width = opts.width ?? 1024;
    this.height = opts.height ?? 1024;
    this.fontSize = opts.fontSize ?? 48;
    this.fontFamily = opts.fontFamily ?? 'sans-serif';
    this.spread = opts.spread ?? 6;
    this.createTex = opts.createDynamicTexture;
    this.updateTex = opts.updateTexture;
    this.releaseTex = opts.releaseTexture;

    if (typeof OffscreenCanvas !== 'undefined') {
      try {
        this.canvas = new OffscreenCanvas(this.fontSize * 3, this.fontSize * 3);
        this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
      } catch {
        this.canvas = null;
        this.ctx = null;
      }
    }
  }

  getTextureHandle(): TextureHandle | null {
    return this.sdfTexHandle;
  }

  getEmojiTextureHandle(): TextureHandle | null {
    return this.emojiTexHandle;
  }

  get glyphCount(): number {
    return this.glyphs.size;
  }

  private ensureSdfTexture(): TextureHandle | null {
    if (this.sdfTexHandle === null && this.createTex) {
      this.sdfTexHandle = this.createTex(this.width, this.height, 'linear');
    }
    return this.sdfTexHandle;
  }

  private ensureEmojiTexture(): TextureHandle | null {
    if (this.emojiTexHandle === null && this.createTex) {
      this.emojiTexHandle = this.createTex(this.width, this.height, 'srgb');
    }
    return this.emojiTexHandle;
  }

  private packSlot(shelf: ShelfState, w: number, h: number): { x: number; y: number } | null {
    const pad = 1;
    if (shelf.cursorX + w + pad > this.width) {
      shelf.cursorX = pad;
      shelf.cursorY += shelf.rowHeight + pad;
      shelf.rowHeight = 0;
    }
    if (shelf.cursorY + h + pad > this.height) {
      return null;
    }
    const x = shelf.cursorX;
    const y = shelf.cursorY;
    shelf.cursorX += w + pad;
    if (h > shelf.rowHeight) shelf.rowHeight = h;
    return { x, y };
  }

  private rasterizeGlyphFallback(cp: number, isEmoji: boolean): { rgba: Uint8Array; w: number; h: number; advance: number } {
    const pad = this.spread;
    const innerW = cp === 32 ? Math.round(this.fontSize * 0.3) : Math.max(8, Math.round(this.fontSize * 0.55));
    const innerH = Math.max(8, Math.round(this.fontSize * 0.72));
    const w = innerW + pad * 2;
    const h = innerH + pad * 2;
    if (isEmoji) {
      const rgba = new Uint8Array(w * h * 4);
      const r = (cp * 53) & 0xFF;
      const g = (cp * 97) & 0xFF;
      const b = (cp * 193) & 0xFF;
      for (let py = pad; py < h - pad; py++) {
        for (let px = pad; px < w - pad; px++) {
          const dx = (px - w * 0.5) / (innerW * 0.5);
          const dy = (py - h * 0.5) / (innerH * 0.5);
          if (dx * dx + dy * dy <= 1) {
            const o = (py * w + px) * 4;
            rgba[o] = r;
            rgba[o + 1] = g;
            rgba[o + 2] = b;
            rgba[o + 3] = 255;
          }
        }
      }
      return { rgba, w, h, advance: 1.0 };
    }
    const mask = new Uint8Array(w * h);
    if (cp !== 32 && cp !== 9) {
      // Deterministic crisp rectangular/hash glyph silhouette for headless tests
      for (let py = pad; py < h - pad; py++) {
        for (let px = pad; px < w - pad; px++) {
          const border = px === pad || px === w - pad - 1 || py === pad || py === h - pad - 1;
          const bar = ((px + py + cp) % 5) === 0;
          if (border || bar) mask[py * w + px] = 255;
        }
      }
    }
    const sdf = compute2dEdtSdf(mask, w, h, this.spread);
    const rgba = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      const v = sdf[i];
      rgba[i * 4] = v;
      rgba[i * 4 + 1] = v;
      rgba[i * 4 + 2] = v;
      rgba[i * 4 + 3] = 255;
    }
    return { rgba, w, h, advance: innerW / this.fontSize + 0.08 };
  }

  private rasterizeGlyphCanvas(ch: string, cp: number, isEmoji: boolean): { rgba: Uint8Array; w: number; h: number; advance: number } | null {
    if (!this.ctx || !this.canvas) return this.rasterizeGlyphFallback(cp, isEmoji);
    const ctx = this.ctx;
    const font = `${this.fontSize}px ${this.fontFamily}`;
    ctx.font = font;
    const metrics = ctx.measureText(ch);
    const advPx = Math.max(1, metrics.width || this.fontSize * 0.5);
    const pad = this.spread;
    const w = Math.min(this.canvas.width, Math.max(pad * 2 + 2, Math.ceil(advPx) + pad * 2));
    const h = Math.min(this.canvas.height, Math.max(pad * 2 + 2, Math.ceil(this.fontSize * 1.2) + pad * 2));

    ctx.clearRect(0, 0, w, h);
    ctx.font = font;
    ctx.textBaseline = 'top';
    ctx.fillStyle = '#ffffff';
    ctx.fillText(ch, pad, pad);
    const img = ctx.getImageData(0, 0, w, h);
    if (isEmoji) {
      return { rgba: new Uint8Array(img.data.buffer.slice(0)), w, h, advance: advPx / this.fontSize };
    }
    const mask = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) mask[i] = img.data[i * 4 + 3];
    const sdf = compute2dEdtSdf(mask, w, h, this.spread);
    const rgba = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      const v = sdf[i];
      rgba[i * 4] = v;
      rgba[i * 4 + 1] = v;
      rgba[i * 4 + 2] = v;
      rgba[i * 4 + 3] = 255;
    }
    return { rgba, w, h, advance: advPx / this.fontSize };
  }

  /** Rasterize and pack any missing code points from `text`; returns count of newly packed glyphs. */
  ensureGlyphs(text: string): number {
    let added = 0;
    for (const ch of text) {
      const cp = ch.codePointAt(0)!;
      if (cp === 10 || cp === 13 || this.glyphs.has(cp)) continue;
      const emoji = isColorEmojiCodePoint(cp);
      const rast = this.rasterizeGlyphCanvas(ch, cp, emoji);
      if (!rast) continue;
      const slot = this.packSlot(emoji ? this.emojiShelf : this.sdfShelf, rast.w, rast.h);
      if (!slot) continue;

      const handle = emoji ? this.ensureEmojiTexture() : this.ensureSdfTexture();
      if (handle !== null && this.updateTex) {
        this.updateTex(handle, rast.rgba, { x: slot.x, y: slot.y, width: rast.w, height: rast.h });
      }

      const wEm = rast.w / this.fontSize;
      const hEm = rast.h / this.fontSize;
      const metrics: GlyphMetrics = {
        unicode: cp,
        advance: rast.advance,
        planeBounds: cp === 32 ? undefined : { left: -this.spread / this.fontSize, bottom: -0.2, right: wEm - this.spread / this.fontSize, top: hEm - 0.2 },
        atlasBounds: cp === 32 ? undefined : { left: slot.x, bottom: slot.y, right: slot.x + rast.w, top: slot.y + rast.h },
        isEmoji: emoji,
      };
      this.glyphs.set(cp, metrics);
      added++;
    }
    return added;
  }

  /** Build a `FontAtlas` view compatible with `layoutText` / `layoutRichText`. */
  asFontAtlas(): FontAtlas {
    return {
      atlas: {
        type: 'sdf',
        distanceRange: this.spread * 2,
        size: this.fontSize,
        width: this.width,
        height: this.height,
      },
      metrics: {
        lineHeight: 1.2,
        ascender: 0.85,
        descender: -0.2,
      },
      glyphs: Array.from(this.glyphs.values()),
      glyphMap: this.glyphs,
    };
  }

  destroy(): void {
    if (this.sdfTexHandle !== null) {
      this.releaseTex?.(this.sdfTexHandle);
      this.sdfTexHandle = null;
    }
    if (this.emojiTexHandle !== null) {
      this.releaseTex?.(this.emojiTexHandle);
      this.emojiTexHandle = null;
    }
    this.glyphs.clear();
    this.canvas = null;
    this.ctx = null;
  }
}
