/**
 * Node.js KTX2 header parser, extended metadata inspector, and pure-TS RGBA8
 * KTX2 v2.0 container builder for build-time asset pipelines.
 *
 * KTX2 header layout (first 80 bytes):
 *   [0-11]  magic (12 bytes)
 *   [12-15] vkFormat
 *   [16-19] typeSize
 *   [20-23] pixelWidth
 *   [24-27] pixelHeight
 *   [28-39] pixelDepth / layerCount / faceCount
 *   [40-43] levelCount
 *   [44-47] supercompressionScheme
 *   [48-51] dfdByteOffset
 *   [52-55] dfdByteLength
 *   [56-59] kvdByteOffset
 *   [60-63] kvdByteLength
 *   [64-71] sgdByteOffset
 *   [72-79] sgdByteLength
 */

const KTX2_MAGIC = [0xAB, 0x4B, 0x54, 0x58, 0x20, 0x32, 0x30, 0xBB, 0x0D, 0x0A, 0x1A, 0x0A] as const;
const VK_FORMAT_UNDEFINED = 0;
const VK_FORMAT_R8G8B8A8_UNORM = 37;
const VK_FORMAT_R8G8B8A8_SRGB = 43;
const VK_FORMAT_BC7_UNORM_BLOCK = 145;
const VK_FORMAT_BC7_SRGB_BLOCK = 146;
const VK_FORMAT_ETC2_R8G8B8A8_UNORM_BLOCK = 151;
const VK_FORMAT_ETC2_R8G8B8A8_SRGB_BLOCK = 152;
const VK_FORMAT_ASTC_4x4_UNORM_BLOCK = 157;
const VK_FORMAT_ASTC_4x4_SRGB_BLOCK = 158;

export interface KTX2HeaderInfo {
  width: number;
  height: number;
  compressed: boolean;
}

export type KTX2FormatTag = 'bc7' | 'astc' | 'etc2' | 'rgba8' | 'basis' | 'unknown';

export interface KTX2Metadata extends KTX2HeaderInfo {
  vkFormat: number;
  levelCount: number;
  supercompressionScheme: number;
  formatTag: KTX2FormatTag;
}

function classifyFormatTag(vkFormat: number): KTX2FormatTag {
  switch (vkFormat) {
    case VK_FORMAT_BC7_UNORM_BLOCK:
    case VK_FORMAT_BC7_SRGB_BLOCK:
      return 'bc7';
    case VK_FORMAT_ASTC_4x4_UNORM_BLOCK:
    case VK_FORMAT_ASTC_4x4_SRGB_BLOCK:
      return 'astc';
    case VK_FORMAT_ETC2_R8G8B8A8_UNORM_BLOCK:
    case VK_FORMAT_ETC2_R8G8B8A8_SRGB_BLOCK:
      return 'etc2';
    case VK_FORMAT_R8G8B8A8_UNORM:
    case VK_FORMAT_R8G8B8A8_SRGB:
      return 'rgba8';
    case VK_FORMAT_UNDEFINED:
      return 'basis';
    default:
      return 'unknown';
  }
}

/**
 * Parse the KTX2 header from a Buffer.
 * Returns `{ width, height, compressed }` or `null` if not a valid KTX2 file.
 */
export function parseKTX2Header(buf: Buffer): KTX2HeaderInfo | null {
  if (buf.length < 80) return null;

  for (let i = 0; i < 12; i++) {
    if (buf[i] !== KTX2_MAGIC[i]) return null;
  }

  const vkFormat = buf.readUInt32LE(12);
  const width = buf.readUInt32LE(20);
  const height = buf.readUInt32LE(24);
  const supercompressionScheme = buf.readUInt32LE(44);
  const compressed =
    supercompressionScheme !== 0 ||
    (vkFormat !== VK_FORMAT_R8G8B8A8_UNORM && vkFormat !== VK_FORMAT_R8G8B8A8_SRGB);

  return { width, height, compressed };
}

/**
 * Parse extended KTX2 header metadata including `vkFormat`, `levelCount`,
 * `supercompressionScheme`, and classified `formatTag`.
 */
export function parseKTX2Metadata(buf: Buffer): KTX2Metadata | null {
  const base = parseKTX2Header(buf);
  if (!base) return null;
  const vkFormat = buf.readUInt32LE(12);
  const levelCount = buf.readUInt32LE(40);
  const supercompressionScheme = buf.readUInt32LE(44);
  return {
    ...base,
    vkFormat,
    levelCount,
    supercompressionScheme,
    formatTag: classifyFormatTag(vkFormat),
  };
}

/**
 * Build a spec-compliant uncompressed RGBA8 KTX2 v2.0 container in pure TypeScript
 * (header + 1-level index + minimal DFD + `KTXorientation=rd` KVD + raw RGBA payload).
 */
export function buildRgba8Ktx2(
  rgba: Uint8Array,
  width: number,
  height: number,
  opts?: { readonly srgb?: boolean },
): Buffer {
  if (width <= 0 || height <= 0) {
    throw new Error(`Invalid KTX2 dimensions: ${width}x${height}`);
  }
  const expected = width * height * 4;
  if (rgba.byteLength !== expected) {
    throw new Error(`Invalid RGBA8 payload size: expected ${expected}, got ${rgba.byteLength}`);
  }

  const srgb = opts?.srgb ?? true;
  const vkFormat = srgb ? VK_FORMAT_R8G8B8A8_SRGB : VK_FORMAT_R8G8B8A8_UNORM;

  // Section layout:
  //   0..79:    KTX2 header (80 B)
  //   80..103:  Level index (1 level * 24 B)
  //   104..147: Basic DFD (44 B total: 4 B totalSize + 40 B descriptor)
  //   148..171: KVD (`KTXorientation\0rd\0`, length 18 + 4 B length prefix + 2 B pad = 24 B)
  //   172..:    Level 0 RGBA8 payload
  const headerSize = 80;
  const levelIndexSize = 24;
  const dfdOffset = headerSize + levelIndexSize;
  const dfdSize = 44;

  const kvdPayload = Buffer.from('KTXorientation\0rd\0', 'ascii');
  const kvdPaddedPayloadSize = Math.ceil(kvdPayload.length / 4) * 4;
  const kvdOffset = dfdOffset + dfdSize;
  const kvdSize = 4 + kvdPaddedPayloadSize;

  const dataOffset = kvdOffset + kvdSize;
  const totalSize = dataOffset + rgba.byteLength;
  const out = Buffer.alloc(totalSize);

  // Header
  for (let i = 0; i < 12; i++) out[i] = KTX2_MAGIC[i];
  out.writeUInt32LE(vkFormat, 12);
  out.writeUInt32LE(1, 16); // typeSize
  out.writeUInt32LE(width, 20);
  out.writeUInt32LE(height, 24);
  out.writeUInt32LE(0, 28); // pixelDepth
  out.writeUInt32LE(0, 32); // layerCount
  out.writeUInt32LE(1, 36); // faceCount
  out.writeUInt32LE(1, 40); // levelCount
  out.writeUInt32LE(0, 44); // supercompressionScheme
  out.writeUInt32LE(dfdOffset, 48);
  out.writeUInt32LE(dfdSize, 52);
  out.writeUInt32LE(kvdOffset, 56);
  out.writeUInt32LE(kvdSize, 60);
  // sgdByteOffset (64) & sgdByteLength (72) stay 0

  // Level 0 index (uint64 LE offset, byteLength, uncompressedByteLength)
  out.writeBigUInt64LE(BigInt(dataOffset), 80);
  out.writeBigUInt64LE(BigInt(rgba.byteLength), 88);
  out.writeBigUInt64LE(BigInt(rgba.byteLength), 96);

  // Minimal KTX2 Basic Data Format Descriptor (44 bytes)
  out.writeUInt32LE(dfdSize, dfdOffset); // dfdTotalSize
  out.writeUInt16LE(0, dfdOffset + 4); // vendorId
  out.writeUInt16LE(0, dfdOffset + 6); // descriptorType (BASICFORMAT)
  out.writeUInt16LE(2, dfdOffset + 8); // versionNumber
  out.writeUInt16LE(40, dfdOffset + 10); // descriptorBlockSize
  out[dfdOffset + 12] = 1; // colorModel (RGBSDA)
  out[dfdOffset + 13] = 1; // colorPrimaries (BT709)
  out[dfdOffset + 14] = srgb ? 2 : 1; // transferFunction (2 = sRGB, 1 = linear)
  out[dfdOffset + 15] = 0; // flags (straight alpha)

  // Key/Value Data: KTXorientation = "rd"
  out.writeUInt32LE(kvdPayload.length, kvdOffset);
  kvdPayload.copy(out, kvdOffset + 4);

  // Pixel data
  out.set(rgba, dataOffset);

  return out;
}
