import { describe, it, expect } from 'vitest';
import { parseImageDimensions } from './image-dimensions';

function makePng(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(24);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const dv = new DataView(buf.buffer);
  dv.setUint32(8, 13, false); // IHDR length
  buf.set([0x49, 0x48, 0x44, 0x52], 12); // "IHDR"
  dv.setUint32(16, width, false);
  dv.setUint32(20, height, false);
  return buf;
}

function makeJpeg(width: number, height: number, sofMarker = 0xc0): Uint8Array {
  // SOI + APP0 (4 bytes payload) + SOF0/SOF2
  const buf = new Uint8Array([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x06, 0x4a, 0x46, 0x49, 0x46,
    0xff, sofMarker, 0x00, 0x0b, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x11, 0x00,
  ]);
  return buf;
}

function makeWebpVp8(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(30);
  buf.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  buf.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  buf.set([0x56, 0x50, 0x38, 0x20], 12); // "VP8 "
  buf.set([0x9d, 0x01, 0x2a], 23);
  const dv = new DataView(buf.buffer);
  dv.setUint16(26, width & 0x3fff, true);
  dv.setUint16(28, height & 0x3fff, true);
  return buf;
}

function makeWebpVp8L(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(25);
  buf.set([0x52, 0x49, 0x46, 0x46], 0);
  buf.set([0x57, 0x45, 0x42, 0x50], 8);
  buf.set([0x56, 0x50, 0x38, 0x4c], 12); // "VP8L"
  buf[20] = 0x2f;
  const packed = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  new DataView(buf.buffer).setUint32(21, packed, true);
  return buf;
}

function makeWebpVp8X(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(30);
  buf.set([0x52, 0x49, 0x46, 0x46], 0);
  buf.set([0x57, 0x45, 0x42, 0x50], 8);
  buf.set([0x56, 0x50, 0x38, 0x58], 12); // "VP8X"
  const w = width - 1;
  const h = height - 1;
  buf[24] = w & 0xff;
  buf[25] = (w >> 8) & 0xff;
  buf[26] = (w >> 16) & 0xff;
  buf[27] = h & 0xff;
  buf[28] = (h >> 8) & 0xff;
  buf[29] = (h >> 16) & 0xff;
  return buf;
}

function makeGif(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(10);
  buf.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0); // GIF89a
  const dv = new DataView(buf.buffer);
  dv.setUint16(6, width, true);
  dv.setUint16(8, height, true);
  return buf;
}

describe('parseImageDimensions (pure TS binary header parser)', () => {
  it('parses PNG IHDR dimensions', () => {
    expect(parseImageDimensions(makePng(512, 256))).toEqual({ width: 512, height: 256 });
  });

  it('parses JPEG SOF0 and progressive SOF2 dimensions after skipped segments', () => {
    expect(parseImageDimensions(makeJpeg(1024, 768, 0xc0))).toEqual({ width: 1024, height: 768 });
    expect(parseImageDimensions(makeJpeg(640, 480, 0xc2))).toEqual({ width: 640, height: 480 });
  });

  it('parses WebP VP8, VP8L and VP8X dimensions', () => {
    expect(parseImageDimensions(makeWebpVp8(320, 180))).toEqual({ width: 320, height: 180 });
    expect(parseImageDimensions(makeWebpVp8L(128, 64))).toEqual({ width: 128, height: 64 });
    expect(parseImageDimensions(makeWebpVp8X(2048, 1024))).toEqual({ width: 2048, height: 1024 });
  });

  it('parses GIF89a dimensions', () => {
    expect(parseImageDimensions(makeGif(48, 96))).toEqual({ width: 48, height: 96 });
  });

  it('returns null on truncated, unknown, zero-dimension, or malformed JPEG segments', () => {
    expect(parseImageDimensions(new Uint8Array(0))).toBeNull();
    expect(parseImageDimensions(new Uint8Array([1, 2, 3, 4]))).toBeNull();
    expect(parseImageDimensions(makePng(0, 128))).toBeNull();
    // JPEG with invalid segment length (< 2) must terminate cleanly without hanging
    expect(parseImageDimensions(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01]))).toBeNull();
  });
});
