import { describe, it, expect } from 'vitest';
import { buildRgba8Ktx2, parseKTX2Header, parseKTX2Metadata } from './ktx2-node';
import { parseKTX2 } from '../ktx2-parser';

// KTX2 magic: 0xAB, 0x4B, 0x54, 0x58, 0x20, 0x32, 0x30, 0xBB, 0x0D, 0x0A, 0x1A, 0x0A
const KTX2_MAGIC = new Uint8Array([0xAB, 0x4B, 0x54, 0x58, 0x20, 0x32, 0x30, 0xBB, 0x0D, 0x0A, 0x1A, 0x0A]);

function makeKTX2Header(
  width: number,
  height: number,
  vkFormat: number = 0,
  supercompressionScheme: number = 0,
): Buffer {
  // KTX2 header is 80 bytes minimum
  const buf = Buffer.alloc(80);
  // Magic (12 bytes)
  KTX2_MAGIC.forEach((b, i) => buf[i] = b);
  // vkFormat (4 bytes at offset 12)
  buf.writeUInt32LE(vkFormat, 12);
  // typeSize (4 bytes at offset 16)
  buf.writeUInt32LE(1, 16);
  // pixelWidth (4 bytes at offset 20)
  buf.writeUInt32LE(width, 20);
  // pixelHeight (4 bytes at offset 24)
  buf.writeUInt32LE(height, 24);
  // pixelDepth (4 bytes at offset 28)
  buf.writeUInt32LE(0, 28);
  // layerCount (4 bytes at offset 32)
  buf.writeUInt32LE(0, 32);
  // faceCount (4 bytes at offset 36)
  buf.writeUInt32LE(1, 36);
  // levelCount (4 bytes at offset 40)
  buf.writeUInt32LE(1, 40);
  // supercompressionScheme (4 bytes at offset 44)
  buf.writeUInt32LE(supercompressionScheme, 44);
  return buf;
}

describe('parseKTX2Header', () => {
  it('extracts width and height from valid KTX2', () => {
    const buf = makeKTX2Header(128, 256);
    const result = parseKTX2Header(buf);
    expect(result).toEqual({ width: 128, height: 256, compressed: true });
  });

  it('returns compressed: false for R8G8B8A8_UNORM (vkFormat=37) without supercompression', () => {
    const buf = makeKTX2Header(128, 128, 37, 0);
    expect(parseKTX2Header(buf)).toEqual({ width: 128, height: 128, compressed: false });
  });

  it('returns compressed: false for R8G8B8A8_SRGB (vkFormat=43) without supercompression', () => {
    const buf = makeKTX2Header(64, 64, 43, 0);
    expect(parseKTX2Header(buf)).toEqual({ width: 64, height: 64, compressed: false });
  });

  it('returns compressed: true when supercompressionScheme is non-zero even for R8G8B8A8', () => {
    const buf = makeKTX2Header(64, 64, 37, 2);
    expect(parseKTX2Header(buf)).toEqual({ width: 64, height: 64, compressed: true });
  });

  it('returns compressed: true for block-compressed vkFormat (e.g. BC7=145)', () => {
    const buf = makeKTX2Header(256, 256, 145, 0);
    expect(parseKTX2Header(buf)).toEqual({ width: 256, height: 256, compressed: true });
  });

  it('returns null for non-KTX2 buffer', () => {
    const buf = Buffer.from('not a ktx2 file');
    expect(parseKTX2Header(buf)).toBeNull();
  });

  it('returns null for buffer too small', () => {
    const buf = Buffer.alloc(10);
    expect(parseKTX2Header(buf)).toBeNull();
  });

  it('handles square textures', () => {
    const buf = makeKTX2Header(64, 64);
    const result = parseKTX2Header(buf);
    expect(result).toEqual({ width: 64, height: 64, compressed: true });
  });
});

describe('parseKTX2Metadata & buildRgba8Ktx2', () => {
  it('builds a spec-compliant RGBA8 KTX2 v2.0 buffer readable by both node and runtime parsers', () => {
    const rgba = new Uint8Array([
      255, 0, 0, 255,   0, 255, 0, 255,
      0, 0, 255, 255,   255, 255, 255, 255,
    ]);
    const buf = buildRgba8Ktx2(rgba, 2, 2, { srgb: true });
    expect(parseKTX2Header(buf)).toEqual({ width: 2, height: 2, compressed: false });
    expect(parseKTX2Metadata(buf)).toEqual({
      width: 2,
      height: 2,
      compressed: false,
      vkFormat: 43,
      levelCount: 1,
      supercompressionScheme: 0,
      formatTag: 'rgba8',
    });

    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
    const runtime = parseKTX2(ab);
    expect(runtime.pixelWidth).toBe(2);
    expect(runtime.pixelHeight).toBe(2);
    expect(runtime.isSRGB).toBe(true);
    expect(runtime.orientation).toBe('rd');
    const levelBytes = new Uint8Array(ab, runtime.levels[0].offset, runtime.levels[0].length);
    expect(Array.from(levelBytes)).toEqual(Array.from(rgba));
  });

  it('classifies BC7, ASTC, ETC2, and Basis format tags in parseKTX2Metadata', () => {
    expect(parseKTX2Metadata(makeKTX2Header(64, 64, 145, 0))?.formatTag).toBe('bc7');
    expect(parseKTX2Metadata(makeKTX2Header(64, 64, 158, 0))?.formatTag).toBe('astc');
    expect(parseKTX2Metadata(makeKTX2Header(64, 64, 152, 0))?.formatTag).toBe('etc2');
    expect(parseKTX2Metadata(makeKTX2Header(64, 64, 0, 0))?.formatTag).toBe('basis');
  });
});
