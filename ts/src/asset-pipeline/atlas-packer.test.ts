import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { decodePng, encodePng } from './png-codec';
import { packAtlasFromFiles, packSpriteAtlas } from './atlas-packer';

function getPx(data: Uint8Array, width: number, x: number, y: number): number[] {
  const o = (y * width + x) * 4;
  return [data[o], data[o + 1], data[o + 2], data[o + 3]];
}

describe('atlas-packer', () => {
  it('packs sprites with edge extrusion replicating all 4 edges and all 4 corners while keeping inner UV rects', () => {
    const sprite = {
      id: 'quad',
      width: 2,
      height: 2,
      data: new Uint8Array([
        255, 0, 0, 255,     0, 255, 0, 255,   // TL=red,  TR=green
        0, 0, 255, 255,     255, 255, 0, 255, // BL=blue, BR=yellow
      ]),
    };

    const res = packSpriteAtlas([sprite], { extrude: 2, padding: 1, powerOfTwo: true });
    expect(res.unplaced).toEqual([]);
    expect(res.atlasWidth).toBe(8); // 2 + 2*2 = 6 -> next pow2 = 8
    expect(res.atlasHeight).toBe(8);
    expect(res.placements).toHaveLength(1);

    const p = res.placements[0];
    // Inner rect starts at (extrude, extrude) = (2, 2)
    expect(p.x).toBe(2);
    expect(p.y).toBe(2);
    expect(p.width).toBe(2);
    expect(p.height).toBe(2);
    expect(p.uvRect).toEqual([2 / 8, 2 / 8, 4 / 8, 4 / 8]);

    // Corners replicated across 2x2 extrusion blocks
    expect(getPx(res.image.data, res.atlasWidth, 0, 0)).toEqual([255, 0, 0, 255]); // TL
    expect(getPx(res.image.data, res.atlasWidth, 1, 1)).toEqual([255, 0, 0, 255]);
    expect(getPx(res.image.data, res.atlasWidth, 4, 0)).toEqual([0, 255, 0, 255]); // TR
    expect(getPx(res.image.data, res.atlasWidth, 5, 1)).toEqual([0, 255, 0, 255]);
    expect(getPx(res.image.data, res.atlasWidth, 0, 4)).toEqual([0, 0, 255, 255]); // BL
    expect(getPx(res.image.data, res.atlasWidth, 1, 5)).toEqual([0, 0, 255, 255]);
    expect(getPx(res.image.data, res.atlasWidth, 4, 4)).toEqual([255, 255, 0, 255]); // BR
    expect(getPx(res.image.data, res.atlasWidth, 5, 5)).toEqual([255, 255, 0, 255]);

    // Edges replicated
    expect(getPx(res.image.data, res.atlasWidth, 2, 0)).toEqual([255, 0, 0, 255]); // top edge
    expect(getPx(res.image.data, res.atlasWidth, 3, 5)).toEqual([255, 255, 0, 255]); // bottom edge
    expect(getPx(res.image.data, res.atlasWidth, 0, 3)).toEqual([0, 0, 255, 255]); // left edge
    expect(getPx(res.image.data, res.atlasWidth, 5, 2)).toEqual([0, 255, 0, 255]); // right edge
  });

  it('packs PNG files from disk and writes atlas PNG + JSON manifest', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hyperion-atlas-'));
    try {
      const aPath = join(dir, 'a.png');
      const bPath = join(dir, 'b.png');
      const outPng = join(dir, 'atlas.png');
      const outJson = join(dir, 'atlas.json');

      writeFileSync(aPath, encodePng({ width: 4, height: 4, data: new Uint8Array(4 * 4 * 4).fill(200) }));
      writeFileSync(bPath, encodePng({ width: 6, height: 4, data: new Uint8Array(6 * 4 * 4).fill(100) }));

      const res = packAtlasFromFiles([aPath, bPath], outPng, {
        extrude: 1,
        padding: 2,
        powerOfTwo: true,
        manifestPath: outJson,
      });

      expect(res.unplaced).toEqual([]);
      expect(res.placements.map((p) => p.id).sort()).toEqual(['a', 'b']);

      const diskPng = decodePng(readFileSync(outPng));
      expect(diskPng.width).toBe(res.atlasWidth);
      expect(diskPng.height).toBe(res.atlasHeight);

      const manifest = JSON.parse(readFileSync(outJson, 'utf8')) as {
        width: number;
        height: number;
        frames: Record<string, { uvRect: number[] }>;
      };
      expect(manifest.width).toBe(res.atlasWidth);
      expect(manifest.frames.a.uvRect).toHaveLength(4);
      expect(manifest.frames.b.uvRect).toHaveLength(4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
