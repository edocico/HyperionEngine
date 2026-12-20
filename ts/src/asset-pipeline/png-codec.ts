import { deflateSync, inflateSync } from 'node:zlib';

/** Decoded 8-bit straight RGBA pixel buffer. */
export interface RgbaImage {
  readonly width: number;
  readonly height: number;
  /** Length must be `width * height * 4`. */
  readonly data: Uint8Array;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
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

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Decode an 8-bit non-interlaced PNG buffer into RGBA8 pixels.
 * Supports color types 0 (Gray), 2 (RGB), 3 (Indexed PLTE+tRNS), 4 (Gray+Alpha),
 * and 6 (RGBA) across all 5 PNG scanline filters (None, Sub, Up, Average, Paeth).
 */
export function decodePng(buf: Uint8Array): RgbaImage {
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (b.length < 33) throw new Error('Invalid PNG: buffer too small');
  for (let i = 0; i < 8; i++) {
    if (b[i] !== PNG_SIGNATURE[i]) throw new Error('Invalid PNG: bad signature');
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatChunks: Uint8Array[] = [];

  let offset = 8;
  while (offset + 8 <= b.length) {
    const length = b.readUInt32BE(offset);
    const type = b.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > b.length) throw new Error(`Invalid PNG: truncated chunk '${type}'`);
    const data = b.subarray(dataStart, dataEnd);

    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
      if (bitDepth !== 8) {
        throw new Error(`Unsupported PNG bit depth ${bitDepth} (expected 8)`);
      }
      if (interlace !== 0) {
        throw new Error('Unsupported interlaced PNG (Adam7)');
      }
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }

    offset = dataEnd + 4;
  }

  if (width <= 0 || height <= 0) {
    throw new Error('Invalid PNG: missing or zero dimensions in IHDR');
  }

  const bppMap: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const bpp = bppMap[colorType];
  if (!bpp) throw new Error(`Unsupported PNG color type ${colorType}`);

  const inflated = inflateSync(Buffer.concat(idatChunks));
  const stride = width * bpp;
  const expected = height * (1 + stride);
  if (inflated.length < expected) {
    throw new Error(`Invalid PNG: decompressed data too short (${inflated.length} < ${expected})`);
  }

  const recon = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = inflated[y * (1 + stride)];
    const srcRow = y * (1 + stride) + 1;
    const dstRow = y * stride;
    const prevRow = (y - 1) * stride;

    for (let x = 0; x < stride; x++) {
      const raw = inflated[srcRow + x];
      const left = x >= bpp ? recon[dstRow + x - bpp] : 0;
      const up = y > 0 ? recon[prevRow + x] : 0;
      const upLeft = (y > 0 && x >= bpp) ? recon[prevRow + x - bpp] : 0;
      let val: number;
      switch (filter) {
        case 0: val = raw; break;
        case 1: val = (raw + left) & 0xff; break;
        case 2: val = (raw + up) & 0xff; break;
        case 3: val = (raw + ((left + up) >>> 1)) & 0xff; break;
        case 4: val = (raw + paethPredictor(left, up, upLeft)) & 0xff; break;
        default: throw new Error(`Unsupported PNG filter type ${filter}`);
      }
      recon[dstRow + x] = val;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  if (colorType === 6) {
    rgba.set(recon);
  } else if (colorType === 2) {
    for (let i = 0, j = 0; i < width * height; i++, j += 3) {
      rgba[i * 4 + 0] = recon[j];
      rgba[i * 4 + 1] = recon[j + 1];
      rgba[i * 4 + 2] = recon[j + 2];
      rgba[i * 4 + 3] = 255;
    }
  } else if (colorType === 0) {
    for (let i = 0; i < width * height; i++) {
      const g = recon[i];
      rgba[i * 4 + 0] = g;
      rgba[i * 4 + 1] = g;
      rgba[i * 4 + 2] = g;
      rgba[i * 4 + 3] = 255;
    }
  } else if (colorType === 4) {
    for (let i = 0, j = 0; i < width * height; i++, j += 2) {
      const g = recon[j];
      rgba[i * 4 + 0] = g;
      rgba[i * 4 + 1] = g;
      rgba[i * 4 + 2] = g;
      rgba[i * 4 + 3] = recon[j + 1];
    }
  } else if (colorType === 3) {
    if (!palette) throw new Error('Invalid indexed PNG: missing PLTE chunk');
    for (let i = 0; i < width * height; i++) {
      const idx = recon[i];
      const pOff = idx * 3;
      rgba[i * 4 + 0] = palette[pOff] ?? 0;
      rgba[i * 4 + 1] = palette[pOff + 1] ?? 0;
      rgba[i * 4 + 2] = palette[pOff + 2] ?? 0;
      rgba[i * 4 + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }

  return { width, height, data: rgba };
}

/** Encode an 8-bit RGBA image buffer into a valid PNG `Buffer`. */
export function encodePng(img: RgbaImage): Buffer {
  const { width, height, data } = img;
  if (width <= 0 || height <= 0) {
    throw new Error(`Invalid PNG dimensions: ${width}x${height}`);
  }
  const expected = width * height * 4;
  if (data.length !== expected) {
    throw new Error(`Invalid RGBA buffer length: expected ${expected}, got ${data.length}`);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // adaptive filter
  ihdr[12] = 0; // non-interlaced

  const stride = width * 4;
  const raw = Buffer.alloc(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    const dst = y * (1 + stride);
    raw[dst] = 0; // Filter: None
    raw.set(data.subarray(y * stride, (y + 1) * stride), dst + 1);
  }

  const idat = deflateSync(raw);
  return Buffer.concat([
    Buffer.from(PNG_SIGNATURE),
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', idat),
    makeChunk('IEND', new Uint8Array(0)),
  ]);
}
