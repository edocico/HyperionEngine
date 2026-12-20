import { describe, it, expect } from 'vitest';
import { deflateSync } from 'node:zlib';
import { decodePng, encodePng } from './png-codec';
import { parseImageDimensions } from './image-dimensions';

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c ^= bytes[i];
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  out.set(data, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function buildCustomPng(width: number, height: number, colorType: number, scanlines: Uint8Array, extraChunks: Buffer[] = []): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const idat = deflateSync(scanlines);
  return Buffer.concat([sig, makeChunk('IHDR', ihdr), ...extraChunks, makeChunk('IDAT', idat), makeChunk('IEND', new Uint8Array(0))]);
}

describe('png-codec', () => {
  it('round-trips RGBA images cleanly and matches parseImageDimensions', () => {
    const data = new Uint8Array([
      255, 0, 0, 255,    0, 255, 0, 128,
      0, 0, 255, 255,    255, 255, 0, 0,
    ]);
    const encoded = encodePng({ width: 2, height: 2, data });
    expect(parseImageDimensions(encoded)).toEqual({ width: 2, height: 2 });
    const decoded = decodePng(encoded);
    expect(decoded.width).toBe(2);
    expect(decoded.height).toBe(2);
    expect(Array.from(decoded.data)).toEqual(Array.from(data));
  });

  it('decodes RGB (colorType=2), Gray (0), Gray+Alpha (4), and Indexed PLTE+tRNS (3)', () => {
    // RGB 2x1 with filter Sub (1) on row 0
    const rgbRaw = new Uint8Array([1, 10, 20, 30, 15, 25, 35]); // second pixel becomes (25, 45, 65)
    const rgb = decodePng(buildCustomPng(2, 1, 2, rgbRaw));
    expect(Array.from(rgb.data)).toEqual([10, 20, 30, 255, 25, 45, 65, 255]);

    // Gray 2x1
    const grayRaw = new Uint8Array([0, 42, 200]);
    const gray = decodePng(buildCustomPng(2, 1, 0, grayRaw));
    expect(Array.from(gray.data)).toEqual([42, 42, 42, 255, 200, 200, 200, 255]);

    // Gray+Alpha 1x1
    const gaRaw = new Uint8Array([0, 99, 123]);
    const ga = decodePng(buildCustomPng(1, 1, 4, gaRaw));
    expect(Array.from(ga.data)).toEqual([99, 99, 99, 123]);

    // Indexed 2x1 with PLTE + tRNS
    const plte = makeChunk('PLTE', new Uint8Array([255, 0, 0, 0, 128, 255]));
    const trns = makeChunk('tRNS', new Uint8Array([100, 255]));
    const idxRaw = new Uint8Array([0, 0, 1]);
    const idx = decodePng(buildCustomPng(2, 1, 3, idxRaw, [plte, trns]));
    expect(Array.from(idx.data)).toEqual([255, 0, 0, 100, 0, 128, 255, 255]);
  });

  it('decodes Up (2), Average (3), and Paeth (4) filtered scanlines accurately', () => {
    const w = 2, h = 2;
    const row0 = new Uint8Array([0, 10, 20, 30, 255, 50, 60, 70, 255]);
    // Row 1 using Up (2) adding +5 to every channel
    const row1Up = new Uint8Array([2, 5, 5, 5, 0, 10, 10, 10, 0]);
    const decodedUp = decodePng(buildCustomPng(w, h, 6, Buffer.concat([row0, row1Up])));
    expect(Array.from(decodedUp.data.slice(8))).toEqual([15, 25, 35, 255, 60, 70, 80, 255]);

    // Row 1 using Average (3) on pixel 0 (left=0, up=[10,20,30,255] => avg=[5,10,15,127])
    const row1Avg = new Uint8Array([3, 1, 2, 3, 128, 0, 0, 0, 0]);
    const decodedAvg = decodePng(buildCustomPng(w, h, 6, Buffer.concat([row0, row1Avg])));
    expect(Array.from(decodedAvg.data.slice(8, 12))).toEqual([6, 12, 18, 255]);

    // Row 1 using Paeth (4): pixel 0 predicts up=[10,20,30,255]
    const row1Paeth = new Uint8Array([4, 2, 3, 4, 0, 0, 0, 0, 0]);
    const decodedPaeth = decodePng(buildCustomPng(w, h, 6, Buffer.concat([row0, row1Paeth])));
    expect(Array.from(decodedPaeth.data.slice(8, 12))).toEqual([12, 23, 34, 255]);
  });
});
