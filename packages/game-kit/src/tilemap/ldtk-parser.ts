import type {
  ObjectLayerData,
  TileCell,
  TileLayerData,
  TilemapData,
  TilemapObject,
  TilesetData,
} from './types';

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export interface LDtkParseOptions {
  /** Level identifier (string) or index (number). Defaults to first level (`0`). */
  readonly level?: string | number;
  /** Which IntGrid values are treated as solid (`undefined` = any value > 0). */
  readonly solidIntGridValues?: readonly number[];
  /** Explicit IntGrid layer name to extract `solidGrid` from (defaults to first non-empty IntGrid). */
  readonly collisionLayer?: string;
}

/**
 * Parse an LDtk JSON project (`.ldtk`) into the normalized {@link TilemapData}
 * format, supporting `IntGrid`, `Tiles`, `AutoLayer`, `Entities`, flip flags,
 * and parallax factors.
 */
export function parseLDtkProject(json: unknown, opts: LDtkParseOptions = {}): TilemapData {
  if (!isRecord(json) || !Array.isArray(json.levels) || json.levels.length === 0) {
    throw new Error('Invalid LDtk JSON: expected object with non-empty levels[]');
  }

  let levelRaw: Record<string, unknown> | undefined;
  if (typeof opts.level === 'string') {
    levelRaw = json.levels.find((l) => isRecord(l) && l.identifier === opts.level) as Record<string, unknown> | undefined;
  } else {
    const idx = opts.level ?? 0;
    const candidate = json.levels[idx];
    if (isRecord(candidate)) levelRaw = candidate;
  }
  if (!levelRaw) {
    throw new Error(`LDtk level '${String(opts.level ?? 0)}' not found`);
  }

  const defs = isRecord(json.defs) ? json.defs : {};
  const tilesets: TilesetData[] = [];
  const tilesetUidToIdx = new Map<number, number>();
  let nextFirstGid = 1;

  if (Array.isArray(defs.tilesets)) {
    for (const rawTs of defs.tilesets) {
      if (!isRecord(rawTs)) continue;
      const uid = Number(rawTs.uid ?? 0);
      const grid = Math.max(1, Number(rawTs.tileGridSize ?? 16));
      const spacing = Number(rawTs.spacing ?? 0) || 0;
      const padding = Number(rawTs.padding ?? 0) || 0;
      const pxWid = Math.max(1, Number(rawTs.pxWid ?? grid));
      const pxHei = Math.max(1, Number(rawTs.pxHei ?? grid));
      const cols = Math.max(1, Math.floor((pxWid - padding * 2 + spacing) / (grid + spacing)));
      const rows = Math.max(1, Math.floor((pxHei - padding * 2 + spacing) / (grid + spacing)));
      const count = cols * rows;

      tilesetUidToIdx.set(uid, tilesets.length);
      tilesets.push({
        name: typeof rawTs.identifier === 'string' ? rawTs.identifier : `tileset_${tilesets.length}`,
        firstGid: nextFirstGid,
        tileWidth: grid,
        tileHeight: grid,
        tileCount: count,
        columns: cols,
        image: typeof rawTs.relPath === 'string' ? rawTs.relPath : undefined,
        imageWidth: pxWid,
        imageHeight: pxHei,
        margin: padding,
        spacing,
        animations: new Map(),
        tileProperties: new Map(),
      });
      nextFirstGid += count;
    }
  }

  const layerParallax = new Map<string, { px: number; py: number }>();
  if (Array.isArray(defs.layers)) {
    for (const rawL of defs.layers) {
      if (!isRecord(rawL) || typeof rawL.identifier !== 'string') continue;
      // LDtk parallaxFactor 0 = normal (1.0), negative = slower background
      const fx = Number(rawL.parallaxFactorX ?? 0);
      const fy = Number(rawL.parallaxFactorY ?? 0);
      layerParallax.set(rawL.identifier, { px: 1 + fx, py: 1 + fy });
    }
  }

  const levelPxW = Math.max(1, Number(levelRaw.pxWid ?? 16));
  const levelPxH = Math.max(1, Number(levelRaw.pxHei ?? 16));
  const rawInstances = Array.isArray(levelRaw.layerInstances) ? levelRaw.layerInstances : [];

  // LDtk stores layerInstances top-to-bottom; reverse for back-to-front draw order.
  const orderedInstances = [...rawInstances].reverse();
  const layers: TileLayerData[] = [];
  const objectLayers: ObjectLayerData[] = [];
  let solidGrid: Uint8Array | undefined;
  let mapW = 0;
  let mapH = 0;
  let mapTileW = 16;
  let mapTileH = 16;

  const solidSet = opts.solidIntGridValues ? new Set(opts.solidIntGridValues) : null;

  for (const inst of orderedInstances) {
    if (!isRecord(inst)) continue;
    const name = typeof inst.__identifier === 'string' ? inst.__identifier : `layer_${layers.length}`;
    const type = String(inst.__type ?? '');
    const gridSize = Math.max(1, Number(inst.__gridSize ?? 16));
    const cWid = Math.max(1, Number(inst.__cWid ?? Math.ceil(levelPxW / gridSize)));
    const cHei = Math.max(1, Number(inst.__cHei ?? Math.ceil(levelPxH / gridSize)));
    if (mapW === 0) {
      mapW = cWid;
      mapH = cHei;
      mapTileW = gridSize;
      mapTileH = gridSize;
    }

    const par = layerParallax.get(name) ?? { px: 1, py: 1 };
    const visible = inst.visible !== false;
    const opacity = typeof inst.__opacity === 'number' ? inst.__opacity : 1;

    if (type === 'Entities') {
      const objects: TilemapObject[] = [];
      if (Array.isArray(inst.entityInstances)) {
        for (const ent of inst.entityInstances) {
          if (!isRecord(ent)) continue;
          const px = Array.isArray(ent.px) ? ent.px : [0, 0];
          const w = Number(ent.width ?? 0) || 0;
          const h = Number(ent.height ?? 0) || 0;
          const props: Record<string, unknown> = {};
          if (Array.isArray(ent.fieldInstances)) {
            for (const f of ent.fieldInstances) {
              if (isRecord(f) && typeof f.__identifier === 'string') {
                props[f.__identifier] = f.__value;
              }
            }
          }
          objects.push({
            id: typeof ent.iid === 'string' ? ent.iid : objects.length,
            name: typeof ent.__identifier === 'string' ? ent.__identifier : '',
            type: typeof ent.__identifier === 'string' ? ent.__identifier : '',
            x: Number(px[0] ?? 0),
            y: levelPxH - Number(px[1] ?? 0),
            width: w,
            height: h,
            rotation: 0,
            properties: props,
          });
        }
      }
      objectLayers.push({ name, visible, objects, properties: {} });
      continue;
    }

    if (type === 'IntGrid' && Array.isArray(inst.intGridCsv)) {
      const shouldCapture = opts.collisionLayer ? name === opts.collisionLayer : !solidGrid;
      if (shouldCapture) {
        const sg = new Uint8Array(cWid * cHei);
        for (let i = 0; i < Math.min(sg.length, inst.intGridCsv.length); i++) {
          const val = Number(inst.intGridCsv[i] ?? 0);
          sg[i] = solidSet ? (solidSet.has(val) ? 1 : 0) : (val > 0 ? 1 : 0);
        }
        solidGrid = sg;
      }
    }

    const tileList = type === 'Tiles'
      ? (Array.isArray(inst.gridTiles) ? inst.gridTiles : [])
      : (Array.isArray(inst.autoLayerTiles) ? inst.autoLayerTiles : []);

    const tsUid = Number(inst.__tilesetDefUid ?? -1);
    const tsIdx = tilesetUidToIdx.get(tsUid) ?? 0;
    const ts = tilesets[tsIdx];
    const cells = new Array<TileCell | null>(cWid * cHei).fill(null);

    if (ts && tileList.length > 0) {
      const step = ts.tileWidth + ts.spacing;
      for (const t of tileList) {
        if (!isRecord(t)) continue;
        const px = Array.isArray(t.px) ? t.px : [0, 0];
        const col = Math.floor(Number(px[0] ?? 0) / gridSize);
        const row = Math.floor(Number(px[1] ?? 0) / gridSize);
        if (col < 0 || row < 0 || col >= cWid || row >= cHei) continue;

        let localId = 0;
        if (typeof t.t === 'number' && Number.isFinite(t.t)) {
          localId = Math.max(0, Math.floor(t.t));
        } else if (Array.isArray(t.src)) {
          const sc = Math.floor((Number(t.src[0] ?? 0) - ts.margin) / step);
          const sr = Math.floor((Number(t.src[1] ?? 0) - ts.margin) / step);
          localId = Math.max(0, sr * ts.columns + sc);
        }
        const flip = Number(t.f ?? 0) | 0;
        cells[row * cWid + col] = {
          tilesetIndex: tsIdx,
          localId,
          flipH: (flip & 1) !== 0,
          flipV: (flip & 2) !== 0,
          flipD: false,
        };
      }
    }

    if (tileList.length > 0 || type === 'IntGrid') {
      layers.push({
        name,
        width: cWid,
        height: cHei,
        visible,
        opacity,
        offsetX: Number(inst.__pxTotalOffsetX ?? 0) || 0,
        offsetY: Number(inst.__pxTotalOffsetY ?? 0) || 0,
        parallaxX: par.px,
        parallaxY: par.py,
        cells,
        properties: { ldtkType: type },
      });
    }
  }

  return {
    format: 'ldtk',
    width: Math.max(1, mapW),
    height: Math.max(1, mapH),
    tileWidth: mapTileW,
    tileHeight: mapTileH,
    tilesets,
    layers,
    objectLayers,
    solidGrid,
    properties: { level: levelRaw.identifier },
  };
}
