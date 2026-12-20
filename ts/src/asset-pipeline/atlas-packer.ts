import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, resolve } from 'node:path';
import { packShelfRects, type AtlasPlacement, type UvRect } from '../sprite-atlas';
import { decodePng, encodePng, type RgbaImage } from './png-codec';

/** One input image for {@link packSpriteAtlas}. */
export interface AtlasImageInput extends RgbaImage {
  readonly id: string;
}

/** Options controlling shelf packing and edge extrusion. */
export interface PackAtlasOptions {
  /** Pixels replicated outward around each sprite to eliminate bilinear bleed. Default: `1`. */
  readonly extrude?: number;
  /** Extra transparent gap between extruded sprite cells. Default: `2`. */
  readonly padding?: number;
  /** Maximum atlas width in pixels. Default: `2048`. */
  readonly maxWidth?: number;
  /** Maximum atlas height in pixels. Default: `2048`. */
  readonly maxHeight?: number;
  /** Choose the smallest power-of-2 atlas dimensions fitting all sprites. Default: `true`. */
  readonly powerOfTwo?: boolean;
}

/** Result returned by {@link packSpriteAtlas}. */
export interface PackedAtlasResult {
  readonly atlasWidth: number;
  readonly atlasHeight: number;
  readonly extrude: number;
  readonly padding: number;
  /** Inner sprite placements (excluding the extruded border). */
  readonly placements: readonly AtlasPlacement[];
  readonly unplaced: readonly string[];
  readonly image: RgbaImage;
}

export interface PackAtlasFilesOptions extends PackAtlasOptions {
  /** Optional output path for JSON UV frame manifest. */
  readonly manifestPath?: string;
}

export interface PackedAtlasFilesResult extends PackedAtlasResult {
  readonly pngPath: string;
  readonly manifestPath?: string;
}

function nextPowerOfTwo(n: number): number {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

function copyPixel(
  dst: Uint8Array,
  dstW: number,
  dx: number,
  dy: number,
  src: Uint8Array,
  srcW: number,
  sx: number,
  sy: number,
): void {
  const s = (sy * srcW + sx) * 4;
  const d = (dy * dstW + dx) * 4;
  dst[d] = src[s];
  dst[d + 1] = src[s + 1];
  dst[d + 2] = src[s + 2];
  dst[d + 3] = src[s + 3];
}

function blitWithExtrusion(
  atlasData: Uint8Array,
  atlasWidth: number,
  sprite: AtlasImageInput,
  innerX: number,
  innerY: number,
  extrude: number,
): void {
  const { width: sw, height: sh, data: src } = sprite;

  // Inner pixels
  for (let y = 0; y < sh; y++) {
    const srcOff = y * sw * 4;
    const dstOff = ((innerY + y) * atlasWidth + innerX) * 4;
    atlasData.set(src.subarray(srcOff, srcOff + sw * 4), dstOff);
  }

  if (extrude <= 0) return;

  // Top and bottom extruded edges
  for (let e = 1; e <= extrude; e++) {
    for (let x = 0; x < sw; x++) {
      copyPixel(atlasData, atlasWidth, innerX + x, innerY - e, src, sw, x, 0);
      copyPixel(atlasData, atlasWidth, innerX + x, innerY + sh - 1 + e, src, sw, x, sh - 1);
    }
  }

  // Left and right extruded edges
  for (let e = 1; e <= extrude; e++) {
    for (let y = 0; y < sh; y++) {
      copyPixel(atlasData, atlasWidth, innerX - e, innerY + y, src, sw, 0, y);
      copyPixel(atlasData, atlasWidth, innerX + sw - 1 + e, innerY + y, src, sw, sw - 1, y);
    }
  }

  // Four corner blocks
  for (let ey = 1; ey <= extrude; ey++) {
    for (let ex = 1; ex <= extrude; ex++) {
      copyPixel(atlasData, atlasWidth, innerX - ex, innerY - ey, src, sw, 0, 0); // TL
      copyPixel(atlasData, atlasWidth, innerX + sw - 1 + ex, innerY - ey, src, sw, sw - 1, 0); // TR
      copyPixel(atlasData, atlasWidth, innerX - ex, innerY + sh - 1 + ey, src, sw, 0, sh - 1); // BL
      copyPixel(atlasData, atlasWidth, innerX + sw - 1 + ex, innerY + sh - 1 + ey, src, sw, sw - 1, sh - 1); // BR
    }
  }
}

/**
 * Pack RGBA sprite images into a single atlas using {@link packShelfRects}
 * and replicate edge/corner pixels outward by `extrude` pixels.
 * Returned `placements` report strictly inner pixel coordinates and UV rects.
 */
export function packSpriteAtlas(
  inputs: readonly AtlasImageInput[],
  opts?: PackAtlasOptions,
): PackedAtlasResult {
  const extrude = Math.max(0, Math.min(8, Math.floor(opts?.extrude ?? 1)));
  const padding = Math.max(0, Math.floor(opts?.padding ?? 2));
  const maxWidth = Math.max(1, Math.floor(opts?.maxWidth ?? 2048));
  const maxHeight = Math.max(1, Math.floor(opts?.maxHeight ?? 2048));
  const powerOfTwo = opts?.powerOfTwo ?? true;

  const byId = new Map<string, AtlasImageInput>();
  const outerItems = inputs.map((img) => {
    byId.set(img.id, img);
    return {
      id: img.id,
      width: img.width + extrude * 2,
      height: img.height + extrude * 2,
    };
  });

  // Start with full max bounds, then shrink cleanly to tight/power-of-two bounds if everything fits.
  let chosenW = maxWidth;
  let chosenH = maxHeight;
  let packed = packShelfRects(outerItems, maxWidth, maxHeight, padding);

  if (powerOfTwo && packed.unplaced.length === 0 && packed.placements.length > 0) {
    const candidates: Array<[number, number]> = [];
    for (let w = 1; w <= maxWidth; w <<= 1) {
      for (let h = 1; h <= maxHeight; h <<= 1) {
        candidates.push([w, h]);
      }
    }
    candidates.sort((a, b) => (a[0] * a[1]) - (b[0] * b[1]) || Math.abs(a[0] - a[1]) - Math.abs(b[0] - b[1]));
    for (const [w, h] of candidates) {
      const attempt = packShelfRects(outerItems, w, h, padding);
      if (attempt.unplaced.length === 0) {
        chosenW = w;
        chosenH = h;
        packed = attempt;
        break;
      }
    }
  } else if (!powerOfTwo && packed.placements.length > 0) {
    let usedW = 1;
    let usedH = 1;
    for (const p of packed.placements) {
      usedW = Math.max(usedW, p.x + p.width);
      usedH = Math.max(usedH, p.y + p.height);
    }
    chosenW = usedW;
    chosenH = usedH;
  } else if (packed.placements.length === 0) {
    chosenW = Math.min(maxWidth, Math.max(1, nextPowerOfTwo(1)));
    chosenH = Math.min(maxHeight, Math.max(1, nextPowerOfTwo(1)));
  }

  const atlasData = new Uint8Array(chosenW * chosenH * 4);
  const innerPlacements: AtlasPlacement[] = [];

  for (const outer of packed.placements) {
    const sprite = byId.get(outer.id);
    if (!sprite) continue;
    const ix = outer.x + extrude;
    const iy = outer.y + extrude;
    blitWithExtrusion(atlasData, chosenW, sprite, ix, iy, extrude);
    const uvRect: UvRect = [
      ix / chosenW,
      iy / chosenH,
      (ix + sprite.width) / chosenW,
      (iy + sprite.height) / chosenH,
    ];
    innerPlacements.push({
      id: sprite.id,
      x: ix,
      y: iy,
      width: sprite.width,
      height: sprite.height,
      uvRect,
    });
  }

  return {
    atlasWidth: chosenW,
    atlasHeight: chosenH,
    extrude,
    padding,
    placements: innerPlacements,
    unplaced: packed.unplaced,
    image: {
      width: chosenW,
      height: chosenH,
      data: atlasData,
    },
  };
}

/** Decode PNG files from disk, pack them with edge extrusion, and write the atlas PNG (+ optional JSON manifest). */
export function packAtlasFromFiles(
  filePaths: readonly string[],
  outputPngPath: string,
  opts?: PackAtlasFilesOptions,
): PackedAtlasFilesResult {
  const inputs: AtlasImageInput[] = filePaths.map((p) => {
    const abs = resolve(p);
    const id = basename(abs, extname(abs));
    const img = decodePng(readFileSync(abs));
    return { id, ...img };
  });

  const result = packSpriteAtlas(inputs, opts);
  const absPng = resolve(outputPngPath);
  const pngDir = dirname(absPng);
  if (!existsSync(pngDir)) mkdirSync(pngDir, { recursive: true });
  writeFileSync(absPng, encodePng(result.image));

  let absManifest: string | undefined;
  if (opts?.manifestPath) {
    absManifest = resolve(opts.manifestPath);
    const mDir = dirname(absManifest);
    if (!existsSync(mDir)) mkdirSync(mDir, { recursive: true });
    const frames: Record<string, { x: number; y: number; width: number; height: number; uvRect: UvRect }> = {};
    for (const p of result.placements) {
      frames[p.id] = { x: p.x, y: p.y, width: p.width, height: p.height, uvRect: p.uvRect };
    }
    writeFileSync(
      absManifest,
      JSON.stringify(
        {
          width: result.atlasWidth,
          height: result.atlasHeight,
          extrude: result.extrude,
          padding: result.padding,
          frames,
        },
        null,
        2,
      ),
      'utf-8',
    );
  }

  return {
    ...result,
    pngPath: absPng,
    ...(absManifest ? { manifestPath: absManifest } : {}),
  };
}
