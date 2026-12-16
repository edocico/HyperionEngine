/**
 * KTX2 magic bytes (12 bytes).
 * Spec: https://registry.khronos.org/KTX/specs/2.0/ktxspec.v2.html
 */
export const KTX2_MAGIC = new Uint8Array([
  0xAB, 0x4B, 0x54, 0x58, 0x20, 0x32, 0x30, 0xBB, 0x0D, 0x0A, 0x1A, 0x0A,
]);

/** Parsed KTX2 container (header + level index). */
export interface KTX2Container {
  vkFormat: number;
  pixelWidth: number;
  pixelHeight: number;
  supercompressionScheme: number;
  levels: Array<{ offset: number; length: number }>;
  data: ArrayBuffer;
  orientation?: string;
  isSRGB: boolean;
  isPremultiplied: boolean;
}

/** Well-known Vulkan format values used by KTX2. */
export const VK_FORMAT = {
  UNDEFINED: 0,
  R8G8B8A8_UNORM: 37,
  R8G8B8A8_SRGB: 43,
  BC7_UNORM_BLOCK: 145,
  BC7_SRGB_BLOCK: 146,
  ETC2_R8G8B8A8_UNORM_BLOCK: 151,
  ETC2_R8G8B8A8_SRGB_BLOCK: 152,
  ASTC_4x4_UNORM_BLOCK: 157,
  ASTC_4x4_SRGB_BLOCK: 158,
} as const;

const HEADER_SIZE = 80;

function parseDFDMetadata(
  buffer: ArrayBuffer,
  view: DataView,
  dfdByteOffset: number,
  dfdByteLength: number,
  vkFormat: number,
): { isSRGB: boolean; isPremultiplied: boolean } {
  if (
    dfdByteLength >= 16 &&
    dfdByteOffset >= HEADER_SIZE &&
    dfdByteOffset + dfdByteLength <= buffer.byteLength
  ) {
    const transferFunction = view.getUint8(dfdByteOffset + 14);
    const flags = view.getUint8(dfdByteOffset + 15);
    return {
      isSRGB: transferFunction === 2,
      isPremultiplied: (flags & 1) !== 0,
    };
  }
  const srgbFromFormat =
    vkFormat === VK_FORMAT.R8G8B8A8_SRGB ||
    vkFormat === VK_FORMAT.BC7_SRGB_BLOCK ||
    vkFormat === VK_FORMAT.ETC2_R8G8B8A8_SRGB_BLOCK ||
    vkFormat === VK_FORMAT.ASTC_4x4_SRGB_BLOCK ||
    vkFormat === VK_FORMAT.UNDEFINED;
  return { isSRGB: srgbFromFormat, isPremultiplied: false };
}
const LEVEL_INDEX_ENTRY_SIZE = 24;
const textDecoder = new TextDecoder('utf-8');

/** Parse `KTXorientation` from the KTX2 Key/Value Data section if present. */
function parseKVDOrientation(
  buffer: ArrayBuffer,
  view: DataView,
  kvdByteOffset: number,
  kvdByteLength: number,
): string | undefined {
  if (kvdByteLength === 0) return undefined;
  if (kvdByteOffset < HEADER_SIZE || kvdByteOffset + kvdByteLength > buffer.byteLength) {
    throw new Error('Invalid KTX2: key/value data extends past buffer bounds');
  }

  let pos = kvdByteOffset;
  const kvdEnd = kvdByteOffset + kvdByteLength;
  while (pos + 4 <= kvdEnd) {
    const entryLength = view.getUint32(pos, true);
    if (entryLength === 0 || pos + 4 + entryLength > kvdEnd) break;
    const entryBytes = new Uint8Array(buffer, pos + 4, entryLength);
    const nulIdx = entryBytes.indexOf(0);
    if (nulIdx > 0) {
      const key = textDecoder.decode(entryBytes.subarray(0, nulIdx));
      if (key === 'KTXorientation') {
        const rawVal = entryBytes.subarray(nulIdx + 1);
        const valEnd = rawVal.indexOf(0);
        const valSlice = valEnd >= 0 ? rawVal.subarray(0, valEnd) : rawVal;
        return textDecoder.decode(valSlice);
      }
    }
    // Each KVD entry is padded to a 4-byte boundary.
    pos += 4 + Math.ceil(entryLength / 4) * 4;
  }
  return undefined;
}

/**
 * Parse a KTX2 file from an ArrayBuffer.
 * Extracts header fields, level index, and optional KTXorientation;
 * validates 2D single-layer single-face geometry; does NOT decompress or transcode.
 */
export function parseKTX2(buffer: ArrayBuffer): KTX2Container {
  if (buffer.byteLength < HEADER_SIZE) {
    throw new Error('Invalid KTX2: buffer too small for header');
  }

  const magic = new Uint8Array(buffer, 0, 12);
  for (let i = 0; i < 12; i++) {
    if (magic[i] !== KTX2_MAGIC[i]) {
      throw new Error('Invalid KTX2: magic bytes do not match');
    }
  }

  const view = new DataView(buffer);
  const vkFormat = view.getUint32(12, true);
  const pixelWidth = view.getUint32(20, true);
  const pixelHeight = view.getUint32(24, true);
  const pixelDepth = view.getUint32(28, true);
  const layerCount = view.getUint32(32, true);
  const faceCount = view.getUint32(36, true);
  const levelCount = view.getUint32(40, true);
  const supercompressionScheme = view.getUint32(44, true);
  const dfdByteOffset = view.getUint32(48, true);
  const dfdByteLength = view.getUint32(52, true);
  const kvdByteOffset = view.getUint32(56, true);
  const kvdByteLength = view.getUint32(60, true);

  if (pixelDepth !== 0) {
    throw new Error(`Invalid KTX2: 3D textures (pixelDepth=${pixelDepth}) are not supported`);
  }
  if (layerCount > 1) {
    throw new Error(`Invalid KTX2: texture arrays (layerCount=${layerCount}) are not supported`);
  }
  if (faceCount > 1) {
    throw new Error(`Invalid KTX2: cubemap/multi-face textures (faceCount=${faceCount}) are not supported`);
  }
  if (levelCount === 0) {
    throw new Error('Invalid KTX2: levelCount must be > 0');
  }
  const requiredSize = HEADER_SIZE + levelCount * LEVEL_INDEX_ENTRY_SIZE;
  if (buffer.byteLength < requiredSize) {
    throw new Error('Invalid KTX2: buffer too small for level index');
  }

  const levels: Array<{ offset: number; length: number }> = [];
  for (let i = 0; i < levelCount; i++) {
    const base = HEADER_SIZE + i * LEVEL_INDEX_ENTRY_SIZE;
    const byteOffset = Number(view.getBigUint64(base, true));
    const byteLength = Number(view.getBigUint64(base + 8, true));
    if (byteOffset < 0 || byteLength < 0 || byteOffset + byteLength > buffer.byteLength) {
      throw new Error(`Invalid KTX2: level ${i} extends past buffer bounds`);
    }
    levels.push({ offset: byteOffset, length: byteLength });
  }

  const orientation = parseKVDOrientation(buffer, view, kvdByteOffset, kvdByteLength);
  const dfd = parseDFDMetadata(buffer, view, dfdByteOffset, dfdByteLength, vkFormat);
  if (
    orientation !== undefined &&
    (orientation.length >= 2 ? orientation[1] === 'u' : orientation === 'u') &&
    typeof __DEV__ !== 'undefined' &&
    __DEV__
  ) {
    console.warn(
      `[Hyperion] KTX2 orientation "${orientation}" is bottom-up; Hyperion expects top-down ('rd') textures`,
    );
  }

  return {
    vkFormat,
    pixelWidth,
    pixelHeight,
    supercompressionScheme,
    levels,
    data: buffer,
    ...(orientation !== undefined ? { orientation } : {}),
    isSRGB: dfd.isSRGB,
    isPremultiplied: dfd.isPremultiplied,
  };
}

/** Check if the first 12 bytes of an ArrayBuffer are the KTX2 magic. */
export function isKTX2(buffer: ArrayBuffer): boolean {
  if (buffer.byteLength < 12) return false;
  const bytes = new Uint8Array(buffer, 0, 12);
  for (let i = 0; i < 12; i++) {
    if (bytes[i] !== KTX2_MAGIC[i]) return false;
  }
  return true;
}
