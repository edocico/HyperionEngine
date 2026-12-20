export { FLIP_H, FLIP_V, FLIP_D, GID_MASK } from './types';
export type {
  TileCell,
  TileAnimationFrame,
  TilesetData,
  TileLayerData,
  TilemapObject,
  ObjectLayerData,
  TilemapData,
  SolidRect,
  TilemapColliderMode,
} from './types';

export { parseTiledMap } from './tiled-parser';
export { parseLDtkProject } from './ldtk-parser';
export type { LDtkParseOptions } from './ldtk-parser';

export {
  mergeSolidRects,
  traceGridContours,
  encodeCompoundBoxes,
  encodePolyline,
  MAX_COMPOUND_PARTS,
  MAX_POLYLINE_VERTICES,
} from './geometry';
export type { CompoundBoxSpec } from './geometry';

export { ChunkedTilemap } from './chunked-tilemap';
export type {
  TilemapEntityLike,
  TilemapEngineLike,
  ChunkedTilemapOptions,
  TilemapColliderOptions,
  TilemapOccluderOptions,
  CameraBoundsLike,
} from './chunked-tilemap';
