import {
  computeFrameUv,
  isRecord,
  readPivot,
  readRect,
  readSize,
  type AtlasFrame,
  type AtlasParseOptions,
  type SpriteAtlasData,
} from './types';

/**
 * Corner UV mapping for a quad (top-left image coordinates `[u, v]`).
 * When a frame is `rotated: true` (90° CW packed in TexturePacker), the corners
 * un-rotate back to the upright sprite orientation for `Mesh2D` quads.
 */
export interface QuadUvCorners {
  readonly tl: readonly [number, number];
  readonly tr: readonly [number, number];
  readonly br: readonly [number, number];
  readonly bl: readonly [number, number];
}

/**
 * Return top-left image UV corners for an {@link AtlasFrame}, automatically
 * un-rotating 90° CW TexturePacker frames when `frame.rotated === true`.
 */
export function rotatedQuadUvCorners(frame: AtlasFrame): QuadUvCorners {
  const [u0, v0, u1, v1] = frame.uvRect;
  if (!frame.rotated) {
    return {
      tl: [u0, v0],
      tr: [u1, v0],
      br: [u1, v1],
      bl: [u0, v1],
    };
  }
  // TexturePacker stores rotated sprites 90° clockwise:
  // original TL sits at atlas TR, TR at atlas BR, BR at atlas BL, BL at atlas TL.
  return {
    tl: [u1, v0],
    tr: [u1, v1],
    br: [u0, v1],
    bl: [u0, v0],
  };
}

/**
 * Parse TexturePacker JSON (Hash or Array format), supporting `rotated: true`,
 * `trimmed`, `spriteSourceSize`, `sourceSize`, `pivot`, and `meta.scale`.
 */
export function parseTexturePacker(json: unknown, opts: AtlasParseOptions = {}): SpriteAtlasData {
  if (!isRecord(json)) {
    throw new Error('Invalid TexturePacker JSON: expected object');
  }
  const metaRaw = json.meta;
  if (!isRecord(metaRaw) || !isRecord(metaRaw.size)) {
    throw new Error('Invalid TexturePacker JSON: missing meta.size');
  }
  const size = readSize(metaRaw.size);
  if (size.w <= 0 || size.h <= 0) {
    throw new Error(`Invalid TexturePacker JSON: meta.size must be positive (${size.w}x${size.h})`);
  }
  const rawFrames = json.frames;
  if (!rawFrames || typeof rawFrames !== 'object') {
    throw new Error('Invalid TexturePacker JSON: missing frames');
  }

  const defaultDuration = opts.defaultDurationMs ?? 100;
  const swapRotated = opts.rotatedAtlasDimensions !== 'raw';
  const frames = new Map<string, AtlasFrame>();
  const frameList: AtlasFrame[] = [];

  const pushFrame = (name: string, entry: unknown): void => {
    if (!isRecord(entry)) {
      throw new Error(`Invalid TexturePacker frame entry '${name}'`);
    }
    const rect = readRect(entry.frame);
    const rotated = Boolean(entry.rotated);
    const trimmed = Boolean(entry.trimmed);
    const sourceSize = entry.sourceSize ? readSize(entry.sourceSize) : { w: rect.w, h: rect.h };
    const spriteSourceSize = entry.spriteSourceSize
      ? readRect(entry.spriteSourceSize)
      : { x: 0, y: 0, w: rect.w, h: rect.h };
    const uvW = rotated && swapRotated ? rect.h : rect.w;
    const uvH = rotated && swapRotated ? rect.w : rect.h;
    const durationRaw = Number(entry.duration);
    const durationMs = Number.isFinite(durationRaw) && durationRaw > 0 ? durationRaw : defaultDuration;

    const parsed: AtlasFrame = {
      name,
      frame: rect,
      rotated,
      trimmed,
      spriteSourceSize,
      sourceSize,
      pivot: readPivot(entry.pivot ?? entry.anchor),
      uvRect: computeFrameUv(rect.x, rect.y, uvW, uvH, size.w, size.h, opts.baseRect),
      durationMs,
    };
    frames.set(name, parsed);
    frameList.push(parsed);
  };

  if (Array.isArray(rawFrames)) {
    for (let i = 0; i < rawFrames.length; i++) {
      const entry = rawFrames[i];
      if (!isRecord(entry)) {
        throw new Error(`Invalid TexturePacker frame at index ${i}`);
      }
      const name = typeof entry.filename === 'string' ? entry.filename : String(i);
      pushFrame(name, entry);
    }
  } else {
    for (const [name, entry] of Object.entries(rawFrames)) {
      pushFrame(name, entry);
    }
  }

  const scaleRaw = Number(metaRaw.scale ?? 1);
  const scale = Number.isFinite(scaleRaw) && scaleRaw > 0 ? scaleRaw : 1;

  return {
    format: 'texturepacker',
    meta: {
      image: typeof metaRaw.image === 'string' ? metaRaw.image : undefined,
      size,
      scale,
      format: typeof metaRaw.format === 'string' ? metaRaw.format : undefined,
    },
    frames,
    frameList,
    tags: [],
    animations: new Map(),
    slices: [],
    layers: [],
  };
}
