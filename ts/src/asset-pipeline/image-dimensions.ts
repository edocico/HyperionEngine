/**
 * Zero-dependency pure TypeScript binary header parser for extracting image
 * dimensions (`width`, `height`) from PNG, JPEG, WebP (VP8, VP8L, VP8X), GIF,
 * and KTX2 containers without external npm dependencies.
 */

export interface ImageDimensions {
  width: number;
  height: number;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const KTX2_SIGNATURE = [0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a] as const;

function matchesBytes(buf: Uint8Array, offset: number, sig: readonly number[]): boolean {
  if (offset + sig.length > buf.length) return false;
  for (let i = 0; i < sig.length; i++) {
    if (buf[offset + i] !== sig[i]) return false;
  }
  return true;
}

function validDims(width: number, height: number): ImageDimensions | null {
  if (width > 0 && height > 0) return { width, height };
  return null;
}

function parsePng(buf: Uint8Array, dv: DataView): ImageDimensions | null {
  if (buf.length < 24 || !matchesBytes(buf, 0, PNG_SIGNATURE)) return null;
  // IHDR chunk starts at byte 12 ("IHDR")
  if (buf[12] !== 0x49 || buf[13] !== 0x48 || buf[14] !== 0x44 || buf[15] !== 0x52) {
    return null;
  }
  return validDims(dv.getUint32(16, false), dv.getUint32(20, false));
}

function parseGif(buf: Uint8Array, dv: DataView): ImageDimensions | null {
  if (buf.length < 10) return null;
  if (buf[0] !== 0x47 || buf[1] !== 0x49 || buf[2] !== 0x46 || buf[3] !== 0x38) return null;
  if ((buf[4] !== 0x37 && buf[4] !== 0x39) || buf[5] !== 0x61) return null;
  return validDims(dv.getUint16(6, true), dv.getUint16(8, true));
}

function parseWebp(buf: Uint8Array, dv: DataView): ImageDimensions | null {
  if (buf.length < 25) return null;
  // "RIFF" at 0..3, "WEBP" at 8..11
  if (
    buf[0] !== 0x52 || buf[1] !== 0x49 || buf[2] !== 0x46 || buf[3] !== 0x46 ||
    buf[8] !== 0x57 || buf[9] !== 0x45 || buf[10] !== 0x42 || buf[11] !== 0x50
  ) {
    return null;
  }
  const c0 = buf[12], c1 = buf[13], c2 = buf[14], c3 = buf[15];
  // "VP8 " (lossy keyframe)
  if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x20) {
    if (buf.length < 30) return null;
    if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null;
    const width = dv.getUint16(26, true) & 0x3fff;
    const height = dv.getUint16(28, true) & 0x3fff;
    return validDims(width, height);
  }
  // "VP8L" (lossless)
  if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x4c) {
    if (buf[20] !== 0x2f) return null;
    const bits = dv.getUint32(21, true);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return validDims(width, height);
  }
  // "VP8X" (extended)
  if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x58) {
    if (buf.length < 30) return null;
    const width = (buf[24] | (buf[25] << 8) | (buf[26] << 16)) + 1;
    const height = (buf[27] | (buf[28] << 8) | (buf[29] << 16)) + 1;
    return validDims(width, height);
  }
  return null;
}

function isJpegSofMarker(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

function parseJpeg(buf: Uint8Array, dv: DataView): ImageDimensions | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  while (offset < buf.length) {
    // Skip any 0xFF fill bytes before marker
    while (offset < buf.length && buf[offset] === 0xff) {
      offset++;
    }
    if (offset >= buf.length) return null;
    const marker = buf[offset++];
    // Standalone markers without length field
    if (marker === 0x00 || marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    // End of image / start of scan (compressed bitstream follows)
    if (marker === 0xd9 || marker === 0xda) return null;
    if (offset + 2 > buf.length) return null;
    const segLen = dv.getUint16(offset, false);
    if (segLen < 2 || offset + segLen > buf.length) return null;
    if (isJpegSofMarker(marker)) {
      if (segLen < 7) return null;
      const height = dv.getUint16(offset + 3, false);
      const width = dv.getUint16(offset + 5, false);
      return validDims(width, height);
    }
    offset += segLen;
  }
  return null;
}

function parseKtx2(buf: Uint8Array, dv: DataView): ImageDimensions | null {
  if (buf.length < 80 || !matchesBytes(buf, 0, KTX2_SIGNATURE)) return null;
  return validDims(dv.getUint32(20, true), dv.getUint32(24, true));
}

/**
 * Parse pixel dimensions from an encoded image file buffer.
 * Returns `{ width, height }` or `null` if truncated, unsupported, or invalid.
 */
export function parseImageDimensions(buf: Uint8Array): ImageDimensions | null {
  if (buf.byteLength === 0) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return (
    parsePng(buf, dv) ??
    parseJpeg(buf, dv) ??
    parseWebp(buf, dv) ??
    parseGif(buf, dv) ??
    parseKtx2(buf, dv)
  );
}
