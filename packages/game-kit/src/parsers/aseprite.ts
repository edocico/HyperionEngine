import {
  computeFrameUv,
  isRecord,
  readPivot,
  readRect,
  readSize,
  type AtlasFrame,
  type AtlasLayer,
  type AtlasParseOptions,
  type AtlasSlice,
  type AtlasSliceKey,
  type AtlasTag,
  type AtlasTagDirection,
  type SpriteAtlasData,
} from './types';

const VALID_DIRECTIONS = new Set<AtlasTagDirection>([
  'forward',
  'reverse',
  'pingpong',
  'pingpong_reverse',
]);

function parseTagDirection(raw: unknown): AtlasTagDirection {
  if (typeof raw === 'string' && VALID_DIRECTIONS.has(raw as AtlasTagDirection)) {
    return raw as AtlasTagDirection;
  }
  return 'forward';
}

function parseRepeat(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = typeof raw === 'number' ? raw : Number.parseInt(String(raw), 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/**
 * Parse Aseprite JSON export (both Array and Hash frame formats) including
 * per-frame durations, `frameTags` (all 4 directions + `repeat`), `slices`, and `layers`.
 */
export function parseAseprite(json: unknown, opts: AtlasParseOptions = {}): SpriteAtlasData {
  if (!isRecord(json)) {
    throw new Error('Invalid Aseprite JSON: expected object');
  }
  const metaRaw = json.meta;
  if (!isRecord(metaRaw) || !isRecord(metaRaw.size)) {
    throw new Error('Invalid Aseprite JSON: missing meta.size');
  }
  const size = readSize(metaRaw.size);
  if (size.w <= 0 || size.h <= 0) {
    throw new Error(`Invalid Aseprite JSON: meta.size must be positive (${size.w}x${size.h})`);
  }

  const rawFrames = json.frames;
  if (!rawFrames || (typeof rawFrames !== 'object')) {
    throw new Error('Invalid Aseprite JSON: missing frames');
  }

  const defaultDuration = opts.defaultDurationMs ?? 100;
  const frames = new Map<string, AtlasFrame>();
  const frameList: AtlasFrame[] = [];

  const pushFrame = (name: string, entry: unknown): void => {
    if (!isRecord(entry)) {
      throw new Error(`Invalid Aseprite frame entry '${name}'`);
    }
    const rect = readRect(entry.frame);
    const rotated = Boolean(entry.rotated);
    const trimmed = Boolean(entry.trimmed);
    const sourceSize = entry.sourceSize ? readSize(entry.sourceSize) : { w: rect.w, h: rect.h };
    const spriteSourceSize = entry.spriteSourceSize
      ? readRect(entry.spriteSourceSize)
      : { x: 0, y: 0, w: rect.w, h: rect.h };
    const durationRaw = Number(entry.duration);
    const durationMs = Number.isFinite(durationRaw) && durationRaw > 0 ? durationRaw : defaultDuration;

    const uvW = rotated && opts.rotatedAtlasDimensions !== 'raw' ? rect.h : rect.w;
    const uvH = rotated && opts.rotatedAtlasDimensions !== 'raw' ? rect.w : rect.h;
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
        throw new Error(`Invalid Aseprite frame at index ${i}`);
      }
      const name = typeof entry.filename === 'string' ? entry.filename : String(i);
      pushFrame(name, entry);
    }
  } else {
    for (const [name, entry] of Object.entries(rawFrames)) {
      pushFrame(name, entry);
    }
  }

  const tags: AtlasTag[] = [];
  if (Array.isArray(metaRaw.frameTags)) {
    for (const t of metaRaw.frameTags) {
      if (!isRecord(t) || typeof t.name !== 'string') continue;
      const from = Number(t.from);
      const to = Number(t.to);
      if (!Number.isFinite(from) || !Number.isFinite(to)) continue;
      tags.push({
        name: t.name,
        from: Math.max(0, Math.floor(from)),
        to: Math.max(0, Math.floor(to)),
        direction: parseTagDirection(t.direction),
        repeat: parseRepeat(t.repeat),
      });
    }
  }

  const slices: AtlasSlice[] = [];
  if (Array.isArray(metaRaw.slices)) {
    for (const s of metaRaw.slices) {
      if (!isRecord(s) || typeof s.name !== 'string') continue;
      const keys: AtlasSliceKey[] = [];
      if (Array.isArray(s.keys)) {
        for (const k of s.keys) {
          if (!isRecord(k)) continue;
          const frameIdx = Number(k.frame);
          if (!Number.isFinite(frameIdx)) continue;
          keys.push({
            frame: Math.floor(frameIdx),
            bounds: readRect(k.bounds),
            center: k.center ? readRect(k.center) : undefined,
            pivot: k.pivot ? readPivot(k.pivot) : undefined,
          });
        }
      }
      slices.push({
        name: s.name,
        color: typeof s.color === 'string' ? s.color : undefined,
        data: typeof s.data === 'string' ? s.data : undefined,
        keys,
      });
    }
  }

  const layers: AtlasLayer[] = [];
  if (Array.isArray(metaRaw.layers)) {
    for (const l of metaRaw.layers) {
      if (!isRecord(l) || typeof l.name !== 'string') continue;
      layers.push({
        name: l.name,
        opacity: typeof l.opacity === 'number' ? l.opacity : undefined,
        blendMode: typeof l.blendMode === 'string' ? l.blendMode : undefined,
        group: typeof l.group === 'string' ? l.group : undefined,
      });
    }
  }

  const scaleRaw = Number(metaRaw.scale ?? 1);
  const scale = Number.isFinite(scaleRaw) && scaleRaw > 0 ? scaleRaw : 1;

  return {
    format: 'aseprite',
    meta: {
      image: typeof metaRaw.image === 'string' ? metaRaw.image : undefined,
      size,
      scale,
      format: typeof metaRaw.format === 'string' ? metaRaw.format : undefined,
    },
    frames,
    frameList,
    tags,
    animations: new Map(),
    slices,
    layers,
  };
}
