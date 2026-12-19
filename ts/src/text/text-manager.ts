import { loadFontAtlas, type FontAtlas } from './font-atlas';
import {
  getSelectionRects,
  hitTestText,
  layoutRichText,
  type SelectionRect,
  type TextLayoutOptions,
  type TextLayoutResult,
  type TextSpan,
} from './text-layout';
import { DynamicGlyphAtlas } from './dynamic-glyph-atlas';
import type { TextureManager } from '../texture-manager';
import type { DynamicTextureSource, TextureHandle, TextureRegion } from '../types';
import { packRgb24 } from '../prim-params-schema';

/** Options for creating or updating a managed text block (C5.2). */
export interface TextOptions extends TextLayoutOptions {
  readonly font?: string;
  readonly fontSize?: number;
  readonly color?: readonly [number, number, number, number];
  readonly outlineColor?: readonly [number, number, number];
  readonly outlineWidth?: number;
  readonly glow?: number;
  readonly shadow?: number;
  readonly receivesLight?: boolean;
}

/** Minimal host callbacks so `TextManager` works across Mode A/B/C and headless tests. */
export interface TextGlyphHost {
  readonly textureManager?: TextureManager;
  readonly createDynamicTexture?: (width: number, height: number, colorSpace: 'linear' | 'srgb') => TextureHandle | null;
  readonly updateTexture?: (handle: TextureHandle, data: DynamicTextureSource, region?: TextureRegion) => void;
  readonly releaseTexture?: (handle: TextureHandle) => void;
  readonly spawnGlyphEntity?: (parentId: number) => GlyphEntityAdapter;
}

/** Adapter over `EntityHandle` (or mock in tests) representing a single pooled glyph child entity. */
export interface GlyphEntityAdapter {
  readonly id: number;
  position(x: number, y: number, z?: number): unknown;
  scale(x: number, y: number, z?: number): unknown;
  texture(handle: TextureHandle): unknown;
  primitive(type: number): unknown;
  primParams0(a: number, b: number, c: number, d: number): unknown;
  primParams1(a: number, b: number, c: number, d: number): unknown;
  transparent(): unknown;
  visible(v: boolean): unknown;
  setExtraParams?(z: number, w: number): unknown;
  receivesLight?(v: boolean): unknown;
  destroy(): void;
}

interface FontEntry {
  readonly atlas: FontAtlas;
  readonly textureHandle: TextureHandle;
  readonly dynamicAtlas?: DynamicGlyphAtlas;
}

interface TextInstance {
  readonly parentId: number;
  readonly glyphs: GlyphEntityAdapter[];
  layout: TextLayoutResult;
  options: TextOptions;
  content: string | readonly TextSpan[];
}

/** Encode MSDF outline/glow/shadow packed bits into `ext0.w` (exact 24-bit integer float). */
export function packMsdfEffects(outlineWidth = 0, glow = 0, shadow = 0): number {
  const ow = Math.min(255, Math.max(0, Math.round(outlineWidth * 510)));
  const gw = Math.min(255, Math.max(0, Math.round(glow * 510)));
  const sh = Math.min(255, Math.max(0, Math.round(shadow * 510)));
  return ow | (gw << 8) | (sh << 16);
}

/**
 * Manages MSDF & dynamic runtime glyph atlases and pooled child glyph entities
 * for `engine.text` and `entity.text(...)` (C5.2).
 */
export class TextManager {
  private readonly fonts = new Map<string, FontEntry>();
  private readonly instances = new Map<number, TextInstance>();
  private readonly host: TextGlyphHost;
  /** Retained for direct `new TextManager(textureManager)` backward compatibility. */
  textureManager: TextureManager | undefined;

  /** Swap the backing TextureManager after a WebGPU device.lost recovery. */
  setTextureManager(tm: TextureManager | undefined): void {
    this.textureManager = tm;
  }
  private defaultDynamic: FontEntry | null = null;

  constructor(textureManagerOrHost?: TextureManager | TextGlyphHost) {
    if (textureManagerOrHost && 'loadTexture' in textureManagerOrHost) {
      const tm = textureManagerOrHost as TextureManager;
      this.textureManager = tm;
      this.host = {
        textureManager: tm,
        createDynamicTexture: (w, h, cs) => tm.createDynamicTexture(w, h, { colorSpace: cs, filter: 'linear' }),
        updateTexture: (h, data, region) => tm.updateTexture(h, data, region),
        releaseTexture: (h) => tm.unloadTexture(h),
      };
    } else {
      this.host = textureManagerOrHost ?? {};
      this.textureManager = this.host.textureManager;
    }
  }

  /** Register a pre-parsed `FontAtlas` with its GPU `TextureHandle`. */
  registerFont(name: string, atlas: FontAtlas, textureHandle: TextureHandle): FontAtlas {
    this.fonts.set(name, { atlas, textureHandle });
    return atlas;
  }

  /** Load an MSDF font atlas from URLs (routes `>= 1024/2048` atlases via standalone lane when supported). */
  async loadFont(name: string, jsonUrl: string, textureUrl: string): Promise<FontAtlas> {
    const { atlas, bitmap } = await loadFontAtlas(jsonUrl, textureUrl);
    let texHandle: TextureHandle = 0 as TextureHandle;
    if (this.textureManager) {
      try {
        texHandle = await this.textureManager.loadTexture(textureUrl, {
          colorSpace: 'linear',
          filter: 'linear',
        });
      } catch {
        texHandle = 0 as TextureHandle;
      }
    }
    bitmap.close();
    this.fonts.set(name, { atlas, textureHandle: texHandle });
    return atlas;
  }

  /** Ensure a dynamic runtime SDF + emoji glyph atlas exists under `name`. */
  ensureDynamicFont(name = 'default', fontFamily = 'sans-serif', fontSize = 48): DynamicGlyphAtlas {
    const existing = this.fonts.get(name)?.dynamicAtlas;
    if (existing) return existing;
    const dyn = new DynamicGlyphAtlas({
      width: 1024,
      height: 1024,
      fontSize,
      fontFamily,
      createDynamicTexture: this.host.createDynamicTexture,
      updateTexture: this.host.updateTexture,
      releaseTexture: this.host.releaseTexture,
    });
    const entry: FontEntry = {
      atlas: dyn.asFontAtlas(),
      textureHandle: (dyn.getTextureHandle() ?? 0) as TextureHandle,
      dynamicAtlas: dyn,
    };
    this.fonts.set(name, entry);
    if (name === 'default') this.defaultDynamic = entry;
    return dyn;
  }

  getAtlas(name: string): { atlas: FontAtlas; textureLayer: number; textureHandle: TextureHandle } | undefined {
    const entry = this.fonts.get(name);
    if (!entry) return undefined;
    const texHandle = entry.dynamicAtlas?.getTextureHandle() ?? entry.textureHandle;
    return { atlas: entry.atlas, textureLayer: texHandle & 0xFFFF, textureHandle: texHandle };
  }

  private resolveFont(name?: string, sampleText?: string): { atlas: FontAtlas; sdfHandle: TextureHandle; emojiHandle: TextureHandle } {
    let entry = name ? this.fonts.get(name) : (this.defaultDynamic ?? this.fonts.values().next().value);
    if (!entry) {
      const dyn = this.ensureDynamicFont(name ?? 'default');
      entry = this.fonts.get(name ?? 'default')!;
      if (sampleText) dyn.ensureGlyphs(sampleText);
    } else if (entry.dynamicAtlas && sampleText) {
      entry.dynamicAtlas.ensureGlyphs(sampleText);
    }
    const atlas = entry.dynamicAtlas ? entry.dynamicAtlas.asFontAtlas() : entry.atlas;
    const sdfHandle = (entry.dynamicAtlas?.getTextureHandle() ?? entry.textureHandle ?? 0) as TextureHandle;
    const emojiHandle = (entry.dynamicAtlas?.getEmojiTextureHandle() ?? sdfHandle) as TextureHandle;
    return { atlas, sdfHandle, emojiHandle };
  }

  /** Layout and measure text without spawning any GPU entities. */
  measureText(content: string | readonly TextSpan[], opts: TextOptions = {}): TextLayoutResult {
    const spans: readonly TextSpan[] = typeof content === 'string' ? [{ text: content }] : content;
    const flatText = spans.map((s) => s.text).join('');
    const { atlas } = this.resolveFont(opts.font, flatText);
    return layoutRichText(spans, atlas, opts.fontSize ?? 1, 0, 0, opts);
  }

  /** Attach or update pooled MSDF glyph child entities on `parentId`. */
  setText(parentId: number, content: string | readonly TextSpan[], opts: TextOptions = {}): TextLayoutResult {
    const spans: readonly TextSpan[] = typeof content === 'string' ? [{ text: content }] : content;
    const flatText = spans.map((s) => s.text).join('');
    const { atlas, sdfHandle, emojiHandle } = this.resolveFont(opts.font, flatText);
    const layout = layoutRichText(spans, atlas, opts.fontSize ?? 1, 0, 0, opts);

    let inst = this.instances.get(parentId);
    if (!inst) {
      inst = { parentId, glyphs: [], layout, options: opts, content };
      this.instances.set(parentId, inst);
    } else {
      inst.layout = layout;
      inst.options = opts;
      inst.content = content;
    }

    const spawner = this.host.spawnGlyphEntity;
    if (!spawner) return layout;

    const unitRange = atlas.atlas.distanceRange / Math.max(1, atlas.atlas.width);
    const baseColor = opts.color ?? [1, 1, 1, 1];
    const invW = 1 / Math.max(1, atlas.atlas.width);
    const invH = 1 / Math.max(1, atlas.atlas.height);

    // Grow pool if needed
    while (inst.glyphs.length < layout.glyphs.length) {
      inst.glyphs.push(spawner(parentId));
    }

    for (let i = 0; i < layout.glyphs.length; i++) {
      const lg = layout.glyphs[i];
      const ent = inst.glyphs[i];
      const ab = lg.metrics.atlasBounds;
      if (!ab) {
        ent.visible(false);
        continue;
      }
      const isEmoji = Boolean(lg.isEmoji);
      const col = lg.color ?? baseColor;
      const oCol = lg.outlineColor ?? opts.outlineColor;
      const oW = lg.outlineWidth ?? opts.outlineWidth ?? 0;
      const glow = opts.glow ?? 0;
      const shadow = opts.shadow ?? 0;

      ent.position(lg.x + lg.width * 0.5, lg.y + lg.height * 0.5, 0);
      ent.scale(Math.max(1e-4, lg.width), Math.max(1e-4, lg.height), 1);
      ent.texture(isEmoji ? emojiHandle : sdfHandle);
      ent.primitive(isEmoji ? 0 : 2); // Quad for color emoji, SDFGlyph for MSDF/SDF
      ent.primParams0(ab.left * invW, ab.bottom * invH, ab.right * invW, ab.top * invH);
      ent.primParams1(unitRange, col[0], col[1], col[2]);
      if (!isEmoji && (oCol || oW > 0 || glow > 0 || shadow > 0)) {
        const rgb24 = oCol ? packRgb24(oCol[0], oCol[1], oCol[2]) + 1 : packRgb24(0, 0, 0) + 1;
        ent.setExtraParams?.(rgb24, packMsdfEffects(oW, glow, shadow));
      } else {
        ent.setExtraParams?.(0, 0);
      }
      ent.receivesLight?.(Boolean(opts.receivesLight));
      ent.transparent();
      ent.visible(true);
    }

    // Hide surplus pooled glyph entities (no despawn churn on text edits)
    for (let i = layout.glyphs.length; i < inst.glyphs.length; i++) {
      inst.glyphs[i].visible(false);
    }
    return layout;
  }

  /** Hit-test local `(x, y)` coordinates against a managed text block. */
  hitTest(parentId: number, x: number, y: number): { charIndex: number; lineIndex: number; column: number } | null {
    const inst = this.instances.get(parentId);
    if (!inst) return null;
    return hitTestText(inst.layout, x, y);
  }

  /** Selection highlight rects for `[start, end)` inside a managed text block. */
  getSelectionRects(parentId: number, start: number, end: number): SelectionRect[] {
    const inst = this.instances.get(parentId);
    if (!inst) return [];
    return getSelectionRects(inst.layout, start, end);
  }

  /** Return current pooled glyph count for `parentId`. */
  glyphPoolSize(parentId: number): number {
    return this.instances.get(parentId)?.glyphs.length ?? 0;
  }

  /** Release all pooled glyph child entities owned by `parentId`. */
  destroyText(parentId: number): void {
    const inst = this.instances.get(parentId);
    if (!inst) return;
    for (const g of inst.glyphs) {
      g.destroy();
    }
    inst.glyphs.length = 0;
    this.instances.delete(parentId);
  }

  destroyAll(): void {
    for (const id of [...this.instances.keys()]) {
      this.destroyText(id);
    }
    for (const f of this.fonts.values()) {
      f.dynamicAtlas?.destroy();
    }
    this.fonts.clear();
    this.defaultDynamic = null;
  }
}
