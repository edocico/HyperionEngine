/** Normalized top-left UV rectangle `[u0, v0, u1, v1]` in image coordinates. */
export type UvRect = readonly [u0: number, v0: number, u1: number, v1: number];

/** Pixel-space rectangle inside a sprite sheet or source frame. */
export interface PixelRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** 2D pixel size. */
export interface Size2D {
  readonly w: number;
  readonly h: number;
}

/** Normalized pivot/anchor coordinates `[0..1]` (top-left origin `(0, 0)`, center `(0.5, 0.5)`). */
export interface Pivot2D {
  readonly x: number;
  readonly y: number;
}

/** Playback direction for Aseprite frame tags. */
export type AtlasTagDirection = 'forward' | 'reverse' | 'pingpong' | 'pingpong_reverse';

/** Frame metadata normalized across Aseprite, TexturePacker, PixiJS, and Phaser 3. */
export interface AtlasFrame {
  readonly name: string;
  readonly frame: PixelRect;
  readonly rotated: boolean;
  readonly trimmed: boolean;
  readonly spriteSourceSize: PixelRect;
  readonly sourceSize: Size2D;
  readonly pivot: Pivot2D;
  /** Normalized `[u0, v0, u1, v1]` in top-left image space. */
  readonly uvRect: UvRect;
  /** Frame duration in milliseconds (defaults to `100` when absent in format). */
  readonly durationMs: number;
}

/** Animation tag range metadata (from Aseprite `meta.frameTags`). */
export interface AtlasTag {
  readonly name: string;
  readonly from: number;
  readonly to: number;
  readonly direction: AtlasTagDirection;
  readonly repeat?: number;
}

/** One keyframe entry inside an Aseprite slice. */
export interface AtlasSliceKey {
  readonly frame: number;
  readonly bounds: PixelRect;
  readonly center?: PixelRect;
  readonly pivot?: Pivot2D;
}

/** Named slice metadata (9-slice centers / attachment pivots from Aseprite). */
export interface AtlasSlice {
  readonly name: string;
  readonly color?: string;
  readonly data?: string;
  readonly keys: readonly AtlasSliceKey[];
}

/** Layer metadata from Aseprite `meta.layers`. */
export interface AtlasLayer {
  readonly name: string;
  readonly opacity?: number;
  readonly blendMode?: string;
  readonly group?: string;
}

/** Normalized sprite atlas shared by all JSON parsers. */
export interface SpriteAtlasData {
  readonly format: 'aseprite' | 'texturepacker' | 'pixi' | 'phaser';
  readonly meta: {
    readonly image?: string;
    readonly size: Size2D;
    readonly scale: number;
    readonly format?: string;
  };
  readonly frames: ReadonlyMap<string, AtlasFrame>;
  readonly frameList: readonly AtlasFrame[];
  readonly tags: readonly AtlasTag[];
  readonly animations: ReadonlyMap<string, readonly string[]>;
  readonly slices: readonly AtlasSlice[];
  readonly layers: readonly AtlasLayer[];
}

/** Options shared by sprite sheet / atlas JSON parsers. */
export interface AtlasParseOptions {
  /**
   * Optional sub-rectangle `[u0, v0, u1, v1]` when the atlas image is nested
   * inside a larger GPU texture tier (e.g. `engine.getTextureInfo(handle).uvRect`).
   */
  readonly baseRect?: UvRect;
  /**
   * How rotated TexturePacker/Phaser frames store their width/height in `frame`.
   * - `'swapped'` (default): `frame.w` & `frame.h` are the untrimmed/original orientation so the atlas footprint is `frame.h × frame.w`.
   * - `'raw'`: `frame.w` & `frame.h` already represent the packed atlas footprint.
   */
  readonly rotatedAtlasDimensions?: 'swapped' | 'raw';
  /** Default duration in milliseconds when a format does not encode per-frame timing. */
  readonly defaultDurationMs?: number;
}

/**
 * Convert a pixel-space rectangle inside a `(sheetW, sheetH)` atlas into a
 * normalized top-left `[u0, v0, u1, v1]` UV rect, optionally composed inside `baseRect`.
 */
export function computeFrameUv(
  x: number,
  y: number,
  w: number,
  h: number,
  sheetW: number,
  sheetH: number,
  baseRect?: UvRect,
): UvRect {
  if (sheetW <= 0 || sheetH <= 0) {
    throw new Error(`Invalid atlas dimensions (${sheetW}x${sheetH})`);
  }
  const u0 = x / sheetW;
  const v0 = y / sheetH;
  const u1 = (x + w) / sheetW;
  const v1 = (y + h) / sheetH;
  if (!baseRect) return [u0, v0, u1, v1];
  const [bu0, bv0, bu1, bv1] = baseRect;
  const bw = bu1 - bu0;
  const bh = bv1 - bv0;
  return [bu0 + u0 * bw, bv0 + v0 * bh, bu0 + u1 * bw, bv0 + v1 * bh];
}

/**
 * Compute Y-up pixel offset from the untrimmed frame center to the trimmed
 * frame center so trimmed sprites stay visually anchored when animated.
 */
export function computeTrimOffset(frame: AtlasFrame): [number, number] {
  if (!frame.trimmed) return [0, 0];
  const srcCx = frame.sourceSize.w * 0.5;
  const srcCy = frame.sourceSize.h * 0.5;
  const trimCx = frame.spriteSourceSize.x + frame.spriteSourceSize.w * 0.5;
  const trimCy = frame.spriteSourceSize.y + frame.spriteSourceSize.h * 0.5;
  return [trimCx - srcCx, -(trimCy - srcCy)];
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function readRect(raw: unknown, fallback?: PixelRect): PixelRect {
  if (!isRecord(raw)) {
    if (fallback) return fallback;
    throw new Error('Expected rectangle object { x, y, w, h }');
  }
  const x = Number(raw.x);
  const y = Number(raw.y);
  const w = Number(raw.w);
  const h = Number(raw.h);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) {
    throw new Error('Rectangle fields x, y, w, h must be finite numbers');
  }
  return { x, y, w, h };
}

export function readSize(raw: unknown, fallback?: Size2D): Size2D {
  if (!isRecord(raw)) {
    if (fallback) return fallback;
    throw new Error('Expected size object { w, h }');
  }
  const w = Number(raw.w);
  const h = Number(raw.h);
  if (!Number.isFinite(w) || !Number.isFinite(h)) {
    throw new Error('Size fields w, h must be finite numbers');
  }
  return { w, h };
}

export function readPivot(raw: unknown): Pivot2D {
  if (!isRecord(raw)) return { x: 0.5, y: 0.5 };
  const x = Number(raw.x);
  const y = Number(raw.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return { x: 0.5, y: 0.5 };
  return { x, y };
}
