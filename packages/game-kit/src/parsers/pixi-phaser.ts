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

/** Result of parsing a Phaser 3 single-atlas or MultiAtlas JSON file. */
export interface PhaserAtlasResult {
  readonly atlases: ReadonlyMap<string, SpriteAtlasData>;
  readonly allFrames: ReadonlyMap<string, { readonly texture: string; readonly frame: AtlasFrame }>;
  getFrame(name: string): { readonly texture: string; readonly frame: AtlasFrame } | undefined;
}

/**
 * Parse PixiJS spritesheet JSON (`frames` + optional `animations` + `meta`),
 * supporting per-frame `anchor`/`pivot`, `rotated`, and `trimmed`.
 */
export function parsePixiSpritesheet(json: unknown, opts: AtlasParseOptions = {}): SpriteAtlasData {
  if (!isRecord(json)) {
    throw new Error('Invalid PixiJS spritesheet JSON: expected object');
  }
  const metaRaw = json.meta;
  if (!isRecord(metaRaw) || !isRecord(metaRaw.size)) {
    throw new Error('Invalid PixiJS spritesheet JSON: missing meta.size');
  }
  const size = readSize(metaRaw.size);
  if (size.w <= 0 || size.h <= 0) {
    throw new Error(`Invalid PixiJS spritesheet JSON: meta.size must be positive (${size.w}x${size.h})`);
  }
  const rawFrames = json.frames;
  if (!isRecord(rawFrames)) {
    throw new Error('Invalid PixiJS spritesheet JSON: expected frames hash object');
  }

  const defaultDuration = opts.defaultDurationMs ?? 100;
  const swapRotated = opts.rotatedAtlasDimensions !== 'raw';
  const frames = new Map<string, AtlasFrame>();
  const frameList: AtlasFrame[] = [];

  for (const [name, entry] of Object.entries(rawFrames)) {
    if (!isRecord(entry)) {
      throw new Error(`Invalid PixiJS frame entry '${name}'`);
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

    const parsed: AtlasFrame = {
      name,
      frame: rect,
      rotated,
      trimmed,
      spriteSourceSize,
      sourceSize,
      pivot: readPivot(entry.anchor ?? entry.pivot),
      uvRect: computeFrameUv(rect.x, rect.y, uvW, uvH, size.w, size.h, opts.baseRect),
      durationMs: defaultDuration,
    };
    frames.set(name, parsed);
    frameList.push(parsed);
  }

  const animations = new Map<string, readonly string[]>();
  if (isRecord(json.animations)) {
    for (const [animName, names] of Object.entries(json.animations)) {
      if (Array.isArray(names)) {
        animations.set(
          animName,
          names.filter((n): n is string => typeof n === 'string'),
        );
      }
    }
  }

  const scaleRaw = Number(metaRaw.scale ?? 1);
  const scale = Number.isFinite(scaleRaw) && scaleRaw > 0 ? scaleRaw : 1;

  return {
    format: 'pixi',
    meta: {
      image: typeof metaRaw.image === 'string' ? metaRaw.image : undefined,
      size,
      scale,
      format: typeof metaRaw.format === 'string' ? metaRaw.format : undefined,
    },
    frames,
    frameList,
    tags: [],
    animations,
    slices: [],
    layers: [],
  };
}

function parseSinglePhaserTexture(
  texRaw: Record<string, unknown>,
  opts: AtlasParseOptions,
): SpriteAtlasData {
  const size = readSize(texRaw.size);
  if (size.w <= 0 || size.h <= 0) {
    throw new Error(`Invalid Phaser atlas texture size (${size.w}x${size.h})`);
  }
  const rawFrames = texRaw.frames;
  if (!rawFrames || typeof rawFrames !== 'object') {
    throw new Error('Invalid Phaser atlas texture: missing frames');
  }
  const defaultDuration = opts.defaultDurationMs ?? 100;
  const swapRotated = opts.rotatedAtlasDimensions !== 'raw';
  const frames = new Map<string, AtlasFrame>();
  const frameList: AtlasFrame[] = [];

  const pushFrame = (name: string, entry: unknown): void => {
    if (!isRecord(entry)) {
      throw new Error(`Invalid Phaser frame entry '${name}'`);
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

    const parsed: AtlasFrame = {
      name,
      frame: rect,
      rotated,
      trimmed,
      spriteSourceSize,
      sourceSize,
      pivot: readPivot(entry.anchor ?? entry.pivot),
      uvRect: computeFrameUv(rect.x, rect.y, uvW, uvH, size.w, size.h, opts.baseRect),
      durationMs: defaultDuration,
    };
    frames.set(name, parsed);
    frameList.push(parsed);
  };

  if (Array.isArray(rawFrames)) {
    for (let i = 0; i < rawFrames.length; i++) {
      const entry = rawFrames[i];
      if (!isRecord(entry)) throw new Error(`Invalid Phaser frame at index ${i}`);
      pushFrame(typeof entry.filename === 'string' ? entry.filename : String(i), entry);
    }
  } else {
    for (const [name, entry] of Object.entries(rawFrames)) {
      pushFrame(name, entry);
    }
  }

  const scaleRaw = Number(texRaw.scale ?? 1);
  const scale = Number.isFinite(scaleRaw) && scaleRaw > 0 ? scaleRaw : 1;

  return {
    format: 'phaser',
    meta: {
      image: typeof texRaw.image === 'string' ? texRaw.image : undefined,
      size,
      scale,
      format: typeof texRaw.format === 'string' ? texRaw.format : undefined,
    },
    frames,
    frameList,
    tags: [],
    animations: new Map(),
    slices: [],
    layers: [],
  };
}

/**
 * Parse Phaser 3 single-atlas JSON or MultiAtlas JSON (`textures: [...]`).
 */
export function parsePhaserAtlas(json: unknown, opts: AtlasParseOptions = {}): PhaserAtlasResult {
  if (!isRecord(json)) {
    throw new Error('Invalid Phaser atlas JSON: expected object');
  }
  const atlases = new Map<string, SpriteAtlasData>();
  const allFrames = new Map<string, { readonly texture: string; readonly frame: AtlasFrame }>();

  if (Array.isArray(json.textures)) {
    for (let i = 0; i < json.textures.length; i++) {
      const rawTex = json.textures[i];
      if (!isRecord(rawTex)) {
        throw new Error(`Invalid Phaser MultiAtlas texture at index ${i}`);
      }
      const key = typeof rawTex.image === 'string' ? rawTex.image : `texture_${i}`;
      const atlas = parseSinglePhaserTexture(rawTex, opts);
      atlases.set(key, atlas);
      for (const frame of atlas.frameList) {
        allFrames.set(frame.name, { texture: key, frame });
      }
    }
  } else if (isRecord(json.meta) && json.frames) {
    const texKey = typeof json.meta.image === 'string' ? json.meta.image : 'default';
    const atlas = parseSinglePhaserTexture(
      {
        image: texKey,
        size: json.meta.size,
        scale: json.meta.scale,
        format: json.meta.format,
        frames: json.frames,
      },
      opts,
    );
    atlases.set(texKey, atlas);
    for (const frame of atlas.frameList) {
      allFrames.set(frame.name, { texture: texKey, frame });
    }
  } else {
    throw new Error('Invalid Phaser atlas JSON: expected textures[] or frames + meta');
  }

  return {
    atlases,
    allFrames,
    getFrame: (name: string) => allFrames.get(name),
  };
}
