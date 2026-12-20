/** Tiled GID horizontal flip bit (`0x80000000`). */
export const FLIP_H = 0x80000000;
/** Tiled GID vertical flip bit (`0x40000000`). */
export const FLIP_V = 0x40000000;
/** Tiled GID anti-diagonal flip bit (`0x20000000`). */
export const FLIP_D = 0x20000000;
/** Bitmask stripping flip flags from a Tiled GID. */
export const GID_MASK = 0x1fffffff;

export interface TileCell {
  readonly tilesetIndex: number;
  readonly localId: number;
  readonly flipH: boolean;
  readonly flipV: boolean;
  readonly flipD: boolean;
}

export interface TileAnimationFrame {
  readonly tileId: number;
  readonly durationMs: number;
}

export interface TilesetData {
  readonly name: string;
  readonly firstGid: number;
  readonly tileWidth: number;
  readonly tileHeight: number;
  readonly tileCount: number;
  readonly columns: number;
  readonly image?: string;
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly margin: number;
  readonly spacing: number;
  readonly animations: ReadonlyMap<number, readonly TileAnimationFrame[]>;
  readonly tileProperties: ReadonlyMap<number, Readonly<Record<string, unknown>>>;
}

export interface TileLayerData {
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly visible: boolean;
  readonly opacity: number;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly parallaxX: number;
  readonly parallaxY: number;
  readonly cells: Array<TileCell | null>;
  readonly properties: Readonly<Record<string, unknown>>;
}

export interface TilemapObject {
  readonly id: number | string;
  readonly name: string;
  readonly type: string;
  /** World X coordinate (pixels from left edge, center of rect objects). */
  readonly x: number;
  /** World Y coordinate (Y-up pixels from bottom edge, center of rect objects). */
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly rotation: number;
  readonly properties: Readonly<Record<string, unknown>>;
}

export interface ObjectLayerData {
  readonly name: string;
  readonly visible: boolean;
  readonly objects: readonly TilemapObject[];
  readonly properties: Readonly<Record<string, unknown>>;
}

export interface TilemapData {
  readonly format: 'tiled' | 'ldtk';
  readonly width: number;
  readonly height: number;
  readonly tileWidth: number;
  readonly tileHeight: number;
  readonly tilesets: readonly TilesetData[];
  readonly layers: readonly TileLayerData[];
  readonly objectLayers: readonly ObjectLayerData[];
  /** Optional collision grid (1 = solid, 0 = empty), row-major top-down (`row * width + col`). */
  readonly solidGrid?: Uint8Array;
  readonly properties: Readonly<Record<string, unknown>>;
}

/** Merged axis-aligned rectangle in tile coordinates (row-major top-down). */
export interface SolidRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export type TilemapColliderMode = 'compound' | 'polyline' | 'boxes';
