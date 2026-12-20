import {
  FLIP_D,
  FLIP_H,
  FLIP_V,
  GID_MASK,
  type ObjectLayerData,
  type TileAnimationFrame,
  type TileCell,
  type TileLayerData,
  type TilemapData,
  type TilemapObject,
  type TilesetData,
} from './types';

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseTiledProperties(raw: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!Array.isArray(raw)) return out;
  for (const p of raw) {
    if (isRecord(p) && typeof p.name === 'string') {
      out[p.name] = p.value;
    }
  }
  return out;
}

/** Pure-JS base64 decoder working identically in Node, browsers, and workers. */
function decodeBase64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/[\s\r\n]+/g, '');
  if (typeof atob === 'function') {
    const bin = atob(clean);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const lookup = new Int16Array(128).fill(-1);
  for (let i = 0; i < alphabet.length; i++) lookup[alphabet.charCodeAt(i)] = i;
  const pad = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  const outLen = Math.floor((clean.length * 3) / 4) - pad;
  const out = new Uint8Array(outLen);
  let pos = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const a = lookup[clean.charCodeAt(i)] ?? 0;
    const b = lookup[clean.charCodeAt(i + 1)] ?? 0;
    const c = lookup[clean.charCodeAt(i + 2)] ?? 0;
    const d = lookup[clean.charCodeAt(i + 3)] ?? 0;
    const triple = (a << 18) | (b << 12) | (c << 6) | d;
    if (pos < outLen) out[pos++] = (triple >> 16) & 0xff;
    if (pos < outLen) out[pos++] = (triple >> 8) & 0xff;
    if (pos < outLen) out[pos++] = triple & 0xff;
  }
  return out;
}

function decodeGidArray(raw: unknown, encoding: unknown, compression: unknown): number[] {
  if (Array.isArray(raw)) {
    return raw.map((v) => Number(v) >>> 0);
  }
  if (typeof raw === 'string') {
    if (encoding === 'base64') {
      if (compression && compression !== '') {
        throw new Error(`Unsupported Tiled layer compression '${String(compression)}': export uncompressed base64 or CSV`);
      }
      const bytes = decodeBase64ToBytes(raw);
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const count = Math.floor(bytes.byteLength / 4);
      const out = new Array<number>(count);
      for (let i = 0; i < count; i++) out[i] = dv.getUint32(i * 4, true);
      return out;
    }
    if (encoding === 'csv') {
      return raw
        .split(',')
        .map((s) => Number(s.trim()) >>> 0);
    }
  }
  return [];
}

function resolveGid(rawGid: number, tilesets: readonly TilesetData[]): TileCell | null {
  const gid = rawGid >>> 0;
  if (gid === 0) return null;
  const flipH = (gid & FLIP_H) !== 0;
  const flipV = (gid & FLIP_V) !== 0;
  const flipD = (gid & FLIP_D) !== 0;
  const bare = gid & GID_MASK;
  if (bare === 0) return null;

  let tsIdx = -1;
  for (let i = tilesets.length - 1; i >= 0; i--) {
    if (bare >= tilesets[i].firstGid) {
      tsIdx = i;
      break;
    }
  }
  if (tsIdx < 0) return null;
  return {
    tilesetIndex: tsIdx,
    localId: bare - tilesets[tsIdx].firstGid,
    flipH,
    flipV,
    flipD,
  };
}

/**
 * Parse a Tiled JSON map (`.tmj` / `.json`) including orthogonal tile layers,
 * CSV/array/uncompressed-base64 data, infinite map chunks, nested group layers
 * (composing parallax/offset/opacity/visibility), multi-tileset `firstgid`,
 * tile animations, custom properties, and Y-up object layers.
 */
export function parseTiledMap(json: unknown): TilemapData {
  if (!isRecord(json)) {
    throw new Error('Invalid Tiled map JSON: expected object');
  }
  const mapW = Math.max(1, Number(json.width ?? 0) | 0);
  const mapH = Math.max(1, Number(json.height ?? 0) | 0);
  const tileW = Math.max(1, Number(json.tilewidth ?? 16));
  const tileH = Math.max(1, Number(json.tileheight ?? 16));
  const mapHeightPx = mapH * tileH;

  const tilesets: TilesetData[] = [];
  if (Array.isArray(json.tilesets)) {
    for (const rawTs of json.tilesets) {
      if (!isRecord(rawTs)) continue;
      const firstGid = Math.max(1, Number(rawTs.firstgid ?? 1) | 0);
      const tw = Math.max(1, Number(rawTs.tilewidth ?? tileW));
      const th = Math.max(1, Number(rawTs.tileheight ?? tileH));
      const imgW = Math.max(1, Number(rawTs.imagewidth ?? tw));
      const imgH = Math.max(1, Number(rawTs.imageheight ?? th));
      const margin = Number(rawTs.margin ?? 0) || 0;
      const spacing = Number(rawTs.spacing ?? 0) || 0;
      const columns = Number(rawTs.columns ?? 0) || Math.max(1, Math.floor((imgW - margin * 2 + spacing) / (tw + spacing)));
      const tileCount = Number(rawTs.tilecount ?? 0) || columns * Math.max(1, Math.floor((imgH - margin * 2 + spacing) / (th + spacing)));

      const animations = new Map<number, readonly TileAnimationFrame[]>();
      const tileProperties = new Map<number, Readonly<Record<string, unknown>>>();

      if (Array.isArray(rawTs.tiles)) {
        for (const tile of rawTs.tiles) {
          if (!isRecord(tile)) continue;
          const id = Number(tile.id);
          if (!Number.isFinite(id)) continue;
          if (Array.isArray(tile.properties)) {
            tileProperties.set(id, parseTiledProperties(tile.properties));
          }
          if (Array.isArray(tile.animation)) {
            const frames: TileAnimationFrame[] = [];
            for (const f of tile.animation) {
              if (!isRecord(f)) continue;
              const tid = Number(f.tileid);
              const dur = Number(f.duration);
              if (Number.isFinite(tid) && Number.isFinite(dur) && dur > 0) {
                frames.push({ tileId: tid, durationMs: dur });
              }
            }
            if (frames.length > 0) animations.set(id, frames);
          }
        }
      }

      tilesets.push({
        name: typeof rawTs.name === 'string' ? rawTs.name : `tileset_${tilesets.length}`,
        firstGid,
        tileWidth: tw,
        tileHeight: th,
        tileCount,
        columns,
        image: typeof rawTs.image === 'string' ? rawTs.image : undefined,
        imageWidth: imgW,
        imageHeight: imgH,
        margin,
        spacing,
        animations,
        tileProperties,
      });
    }
  }
  tilesets.sort((a, b) => a.firstGid - b.firstGid);

  const layers: TileLayerData[] = [];
  const objectLayers: ObjectLayerData[] = [];

  const visitLayers = (
    list: unknown,
    parentVisible: boolean,
    parentOpacity: number,
    parentOffsetX: number,
    parentOffsetY: number,
    parentParallaxX: number,
    parentParallaxY: number,
  ): void => {
    if (!Array.isArray(list)) return;
    for (const raw of list) {
      if (!isRecord(raw)) continue;
      const visible = parentVisible && raw.visible !== false;
      const opacity = parentOpacity * (typeof raw.opacity === 'number' ? raw.opacity : 1);
      const offsetX = parentOffsetX + (typeof raw.offsetx === 'number' ? raw.offsetx : 0);
      const offsetY = parentOffsetY + (typeof raw.offsety === 'number' ? raw.offsety : 0);
      const parallaxX = parentParallaxX * (typeof raw.parallaxx === 'number' ? raw.parallaxx : 1);
      const parallaxY = parentParallaxY * (typeof raw.parallaxy === 'number' ? raw.parallaxy : 1);
      const props = parseTiledProperties(raw.properties);
      const type = raw.type;

      if (type === 'group') {
        visitLayers(raw.layers, visible, opacity, offsetX, offsetY, parallaxX, parallaxY);
      } else if (type === 'tilelayer') {
        const lw = Math.max(1, Number(raw.width ?? mapW) | 0);
        const lh = Math.max(1, Number(raw.height ?? mapH) | 0);
        const cells = new Array<TileCell | null>(lw * lh).fill(null);

        if (Array.isArray(raw.chunks)) {
          for (const chunk of raw.chunks) {
            if (!isRecord(chunk)) continue;
            const cx = Number(chunk.x ?? 0) | 0;
            const cy = Number(chunk.y ?? 0) | 0;
            const cw = Number(chunk.width ?? 0) | 0;
            const ch = Number(chunk.height ?? 0) | 0;
            const gids = decodeGidArray(chunk.data, raw.encoding, raw.compression);
            for (let r = 0; r < ch; r++) {
              for (let c = 0; c < cw; c++) {
                const tx = cx + c;
                const ty = cy + r;
                if (tx < 0 || ty < 0 || tx >= lw || ty >= lh) continue;
                cells[ty * lw + tx] = resolveGid(gids[r * cw + c] ?? 0, tilesets);
              }
            }
          }
        } else {
          const gids = decodeGidArray(raw.data, raw.encoding, raw.compression);
          const count = Math.min(gids.length, cells.length);
          for (let i = 0; i < count; i++) {
            cells[i] = resolveGid(gids[i], tilesets);
          }
        }

        layers.push({
          name: typeof raw.name === 'string' ? raw.name : `layer_${layers.length}`,
          width: lw,
          height: lh,
          visible,
          opacity,
          offsetX,
          offsetY,
          parallaxX,
          parallaxY,
          cells,
          properties: props,
        });
      } else if (type === 'objectgroup') {
        const objects: TilemapObject[] = [];
        if (Array.isArray(raw.objects)) {
          for (const o of raw.objects) {
            if (!isRecord(o)) continue;
            const ow = Number(o.width ?? 0) || 0;
            const oh = Number(o.height ?? 0) || 0;
            const ox = Number(o.x ?? 0) + offsetX + ow * 0.5;
            const oyDown = Number(o.y ?? 0) + offsetY + oh * 0.5;
            objects.push({
              id: (o.id as number | string) ?? objects.length,
              name: typeof o.name === 'string' ? o.name : '',
              type: typeof o.type === 'string' ? o.type : (typeof o.class === 'string' ? o.class : ''),
              x: ox,
              y: mapHeightPx - oyDown,
              width: ow,
              height: oh,
              rotation: -((Number(o.rotation ?? 0) || 0) * Math.PI) / 180,
              properties: parseTiledProperties(o.properties),
            });
          }
        }
        objectLayers.push({
          name: typeof raw.name === 'string' ? raw.name : `objects_${objectLayers.length}`,
          visible,
          objects,
          properties: props,
        });
      }
    }
  };

  visitLayers(json.layers, true, 1, 0, 0, 1, 1);

  return {
    format: 'tiled',
    width: mapW,
    height: mapH,
    tileWidth: tileW,
    tileHeight: tileH,
    tilesets,
    layers,
    objectLayers,
    properties: parseTiledProperties(json.properties),
  };
}
