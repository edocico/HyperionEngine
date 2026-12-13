/**
 * In-house pure-TS sprite sheet, UV sub-rect, shelf atlas packing, and tiling
 * helpers (P7). Zero external dependencies.
 */

/** Normalized top-left UV rectangle `[u0, v0, u1, v1]`. */
export type UvRect = readonly [u0: number, v0: number, u1: number, v1: number];

/** Pixel-space rectangle inside a sprite sheet or texture. */
export interface PixelRegion {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Input rectangle item for {@link packShelfRects}. */
export interface AtlasItemInput {
  readonly id: string;
  readonly width: number;
  readonly height: number;
}

/** Placed rectangle produced by {@link packShelfRects}. */
export interface AtlasPlacement {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly uvRect: UvRect;
}

/** Result of {@link packShelfRects}. */
export interface AtlasPackResult {
  readonly atlasWidth: number;
  readonly atlasHeight: number;
  readonly placements: readonly AtlasPlacement[];
  readonly unplaced: readonly string[];
}

/** One tile descriptor produced by {@link tileGridLayout}. */
export interface TileGridCell {
  readonly col: number;
  readonly row: number;
  readonly sx: number;
  readonly sy: number;
  readonly sw: number;
  readonly sh: number;
  readonly uvRect: UvRect;
}

/** Result of {@link tileGridLayout}. */
export interface TileGridLayout {
  readonly cols: number;
  readonly rows: number;
  readonly tileSize: number;
  readonly tiles: readonly TileGridCell[];
}

function composeSubRect(
  u0: number,
  v0: number,
  u1: number,
  v1: number,
  baseRect?: UvRect,
): UvRect {
  if (!baseRect) return [u0, v0, u1, v1];
  const [bu0, bv0, bu1, bv1] = baseRect;
  const bw = bu1 - bu0;
  const bh = bv1 - bv0;
  return [bu0 + u0 * bw, bv0 + v0 * bh, bu0 + u1 * bw, bv0 + v1 * bh];
}

/**
 * Convert a pixel-space sub-rectangle within an image of size
 * `(sheetWidth, sheetHeight)` to a normalized `[u0, v0, u1, v1]` UV rect.
 * Pass `baseRect` (e.g. from `getTextureInfo(handle).uvRect`) when the sprite
 * sheet is stored inside a larger power-of-2 tier texture.
 */
export function subRectUv(
  region: PixelRegion,
  sheetWidth: number,
  sheetHeight: number,
  baseRect?: UvRect,
): UvRect {
  if (sheetWidth <= 0 || sheetHeight <= 0) {
    throw new Error(`Invalid sheet dimensions (${sheetWidth}x${sheetHeight})`);
  }
  const u0 = region.x / sheetWidth;
  const v0 = region.y / sheetHeight;
  const u1 = (region.x + region.width) / sheetWidth;
  const v1 = (region.y + region.height) / sheetHeight;
  return composeSubRect(u0, v0, u1, v1, baseRect);
}

/**
 * Compute normalized `[u0, v0, u1, v1]` for cell `(col, row)` in a uniform
 * `cols × rows` sprite sheet. Pass `baseRect` when nested inside a non-square tier sub-rect.
 */
export function gridFrameUv(
  col: number,
  row: number,
  cols: number,
  rows: number,
  baseRect?: UvRect,
): UvRect {
  if (!Number.isInteger(cols) || cols <= 0 || !Number.isInteger(rows) || rows <= 0) {
    throw new Error(`Invalid sprite sheet grid (${cols}x${rows})`);
  }
  if (!Number.isInteger(col) || col < 0 || col >= cols || !Number.isInteger(row) || row < 0 || row >= rows) {
    throw new Error(`Sprite frame (${col}, ${row}) out of bounds for ${cols}x${rows} grid`);
  }
  return composeSubRect(col / cols, row / rows, (col + 1) / cols, (row + 1) / rows, baseRect);
}

/**
 * Deterministic height-sorted Shelf packer for combining sprites into an atlas
 * with configurable inter-item `padding` (pixels) to prevent texel bleed.
 */
export function packShelfRects(
  items: readonly AtlasItemInput[],
  maxWidth: number,
  maxHeight: number,
  padding = 1,
): AtlasPackResult {
  if (maxWidth <= 0 || maxHeight <= 0 || padding < 0) {
    throw new Error(`Invalid atlas packing bounds (${maxWidth}x${maxHeight}, padding=${padding})`);
  }
  const sorted = [...items].sort((a, b) => b.height - a.height || b.width - a.width || a.id.localeCompare(b.id));
  const placements: AtlasPlacement[] = [];
  const unplaced: string[] = [];

  let cursorX = 0;
  let cursorY = 0;
  let shelfHeight = 0;

  for (const item of sorted) {
    if (item.width <= 0 || item.height <= 0 || item.width > maxWidth || item.height > maxHeight) {
      unplaced.push(item.id);
      continue;
    }
    const needX = cursorX === 0 ? item.width : cursorX + padding + item.width;
    if (needX <= maxWidth && cursorY + item.height <= maxHeight) {
      const x = cursorX === 0 ? 0 : cursorX + padding;
      const y = cursorY;
      placements.push({
        id: item.id,
        x,
        y,
        width: item.width,
        height: item.height,
        uvRect: [x / maxWidth, y / maxHeight, (x + item.width) / maxWidth, (y + item.height) / maxHeight],
      });
      cursorX = x + item.width;
      shelfHeight = Math.max(shelfHeight, item.height);
      continue;
    }

    const nextY = cursorY === 0 && cursorX === 0 ? 0 : cursorY + shelfHeight + padding;
    if (nextY + item.height <= maxHeight) {
      cursorY = nextY;
      cursorX = item.width;
      shelfHeight = item.height;
      placements.push({
        id: item.id,
        x: 0,
        y: cursorY,
        width: item.width,
        height: item.height,
        uvRect: [0, cursorY / maxHeight, item.width / maxWidth, (cursorY + item.height) / maxHeight],
      });
    } else {
      unplaced.push(item.id);
    }
  }

  return {
    atlasWidth: maxWidth,
    atlasHeight: maxHeight,
    placements,
    unplaced,
  };
}

/**
 * Partition an image of `(imageWidth, imageHeight)` into `tileSize × tileSize`
 * tiles (default 512 px for Tier 3), preserving exact UV sub-rects on partial
 * right/bottom edge tiles.
 */
export function tileGridLayout(
  imageWidth: number,
  imageHeight: number,
  tileSize = 512,
): TileGridLayout {
  if (imageWidth <= 0 || imageHeight <= 0 || tileSize <= 0) {
    throw new Error(`Invalid tile grid inputs (${imageWidth}x${imageHeight}, tileSize=${tileSize})`);
  }
  const cols = Math.ceil(imageWidth / tileSize);
  const rows = Math.ceil(imageHeight / tileSize);
  const tiles: TileGridCell[] = [];
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const sx = col * tileSize;
      const sy = row * tileSize;
      const sw = Math.min(tileSize, imageWidth - sx);
      const sh = Math.min(tileSize, imageHeight - sy);
      tiles.push({
        col,
        row,
        sx,
        sy,
        sw,
        sh,
        uvRect: [0, 0, sw / tileSize, sh / tileSize],
      });
    }
  }
  return { cols, rows, tileSize, tiles };
}
