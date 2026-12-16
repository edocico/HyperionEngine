import { describe, it, expect, afterEach, vi } from 'vitest';
import { parseKTX2, KTX2_MAGIC, VK_FORMAT, isKTX2 } from './ktx2-parser';

/** Build a minimal valid KTX2 buffer with given header fields and optional KVD entries. */
function buildKTX2Buffer(opts: {
  vkFormat?: number;
  pixelWidth?: number;
  pixelHeight?: number;
  pixelDepth?: number;
  layerCount?: number;
  faceCount?: number;
  supercompressionScheme?: number;
  levelCount?: number;
  /** Raw level 0 data bytes */
  levelData?: Uint8Array;
  kvdEntries?: Array<{ key: string; value: string; terminateValue?: boolean }>;
  kvdByteOffsetOverride?: number;
  kvdByteLengthOverride?: number;
} = {}): ArrayBuffer {
  const {
    vkFormat = 0,
    pixelWidth = 8,
    pixelHeight = 8,
    pixelDepth = 0,
    layerCount = 0,
    faceCount = 1,
    supercompressionScheme = 0,
    levelCount = 1,
    levelData = new Uint8Array(64),
    kvdEntries = [],
    kvdByteOffsetOverride,
    kvdByteLengthOverride,
  } = opts;

  const encoder = new TextEncoder();
  const encodedEntries: Uint8Array[] = kvdEntries.map((entry) => {
    const keyBytes = encoder.encode(entry.key);
    const valBytes = encoder.encode(entry.value);
    const nulVal = entry.terminateValue === false ? 0 : 1;
    const kvLen = keyBytes.length + 1 + valBytes.length + nulVal;
    const paddedKvLen = Math.ceil(kvLen / 4) * 4;
    const chunk = new Uint8Array(4 + paddedKvLen);
    const chunkView = new DataView(chunk.buffer);
    chunkView.setUint32(0, kvLen, true);
    chunk.set(keyBytes, 4);
    chunk[4 + keyBytes.length] = 0;
    chunk.set(valBytes, 4 + keyBytes.length + 1);
    return chunk;
  });

  const kvdByteLength = encodedEntries.reduce((sum, e) => sum + e.byteLength, 0);
  const levelIndexSize = levelCount * 24;
  const headerSize = 80;
  const kvdOffset = kvdByteLength > 0 ? headerSize + levelIndexSize : 0;
  const dataOffset = headerSize + levelIndexSize + kvdByteLength;
  const totalSize = dataOffset + levelData.byteLength;

  const buf = new ArrayBuffer(totalSize);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);

  bytes.set(KTX2_MAGIC, 0);
  view.setUint32(12, vkFormat, true);
  view.setUint32(16, 1, true);
  view.setUint32(20, pixelWidth, true);
  view.setUint32(24, pixelHeight, true);
  view.setUint32(28, pixelDepth, true);
  view.setUint32(32, layerCount, true);
  view.setUint32(36, faceCount, true);
  view.setUint32(40, levelCount, true);
  view.setUint32(44, supercompressionScheme, true);
  view.setUint32(56, kvdByteOffsetOverride ?? kvdOffset, true);
  view.setUint32(60, kvdByteLengthOverride ?? kvdByteLength, true);

  let writePos = kvdOffset;
  for (const chunk of encodedEntries) {
    bytes.set(chunk, writePos);
    writePos += chunk.byteLength;
  }

  view.setBigUint64(headerSize, BigInt(dataOffset), true);
  view.setBigUint64(headerSize + 8, BigInt(levelData.byteLength), true);
  view.setBigUint64(headerSize + 16, BigInt(levelData.byteLength), true);

  bytes.set(levelData, dataOffset);
  return buf;
}

describe('KTX2_MAGIC', () => {
  it('is 12 bytes', () => {
    expect(KTX2_MAGIC.length).toBe(12);
  });
});

describe('parseKTX2', () => {
  it('parses a valid KTX2 header', () => {
    const buf = buildKTX2Buffer({
      vkFormat: 145,
      pixelWidth: 256,
      pixelHeight: 256,
      supercompressionScheme: 0,
    });
    const result = parseKTX2(buf);
    expect(result.vkFormat).toBe(145);
    expect(result.pixelWidth).toBe(256);
    expect(result.pixelHeight).toBe(256);
    expect(result.supercompressionScheme).toBe(0);
    expect(result.levels).toHaveLength(1);
  });

  it('extracts level data offset and length', () => {
    const levelData = new Uint8Array(128);
    levelData.fill(0xAB);
    const buf = buildKTX2Buffer({ levelData });
    const result = parseKTX2(buf);
    expect(result.levels[0].length).toBe(128);
    const slice = new Uint8Array(result.data, result.levels[0].offset, result.levels[0].length);
    expect(slice[0]).toBe(0xAB);
  });

  it('parses BasisLZ supercompression scheme', () => {
    const buf = buildKTX2Buffer({ supercompressionScheme: 1 });
    const result = parseKTX2(buf);
    expect(result.supercompressionScheme).toBe(1);
  });

  it('throws on invalid magic bytes', () => {
    const buf = new ArrayBuffer(128);
    expect(() => parseKTX2(buf)).toThrow(/invalid KTX2/i);
  });

  it('throws on truncated buffer (< 80 bytes)', () => {
    const buf = new ArrayBuffer(40);
    const bytes = new Uint8Array(buf);
    bytes.set(KTX2_MAGIC, 0);
    expect(() => parseKTX2(buf)).toThrow();
  });

  it('handles multiple mip levels', () => {
    const vkFormat = 145;
    const headerSize = 80;
    const levelIndexSize = 2 * 24;
    const level0Data = new Uint8Array(256);
    const level1Data = new Uint8Array(64);
    const dataOffset0 = headerSize + levelIndexSize;
    const dataOffset1 = dataOffset0 + level0Data.byteLength;
    const totalSize = dataOffset1 + level1Data.byteLength;

    const buf = new ArrayBuffer(totalSize);
    const view = new DataView(buf);
    const bytes = new Uint8Array(buf);

    bytes.set(KTX2_MAGIC, 0);
    view.setUint32(12, vkFormat, true);
    view.setUint32(20, 16, true);
    view.setUint32(24, 16, true);
    view.setUint32(40, 2, true);

    view.setBigUint64(headerSize, BigInt(dataOffset0), true);
    view.setBigUint64(headerSize + 8, BigInt(level0Data.byteLength), true);
    view.setBigUint64(headerSize + 16, BigInt(level0Data.byteLength), true);
    view.setBigUint64(headerSize + 24, BigInt(dataOffset1), true);
    view.setBigUint64(headerSize + 32, BigInt(level1Data.byteLength), true);
    view.setBigUint64(headerSize + 40, BigInt(level1Data.byteLength), true);

    bytes.set(level0Data, dataOffset0);
    bytes.set(level1Data, dataOffset1);

    const result = parseKTX2(buf);
    expect(result.levels).toHaveLength(2);
    expect(result.levels[0].length).toBe(256);
    expect(result.levels[1].length).toBe(64);
  });
});

describe('Task 21: parseKTX2 2D validation & KTXorientation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('rejects texture arrays with layerCount > 1', () => {
    const buf = buildKTX2Buffer({ layerCount: 2 });
    expect(() => parseKTX2(buf)).toThrow(/invalid ktx2/i);
  });

  it('accepts single-layer textures with layerCount === 0 or layerCount === 1', () => {
    expect(parseKTX2(buildKTX2Buffer({ layerCount: 0 })).levels).toHaveLength(1);
    expect(parseKTX2(buildKTX2Buffer({ layerCount: 1 })).levels).toHaveLength(1);
  });

  it('rejects cubemaps / multi-face textures with faceCount > 1', () => {
    const buf = buildKTX2Buffer({ faceCount: 6 });
    expect(() => parseKTX2(buf)).toThrow(/invalid ktx2/i);
  });

  it('rejects 3D textures with pixelDepth > 0', () => {
    const buf = buildKTX2Buffer({ pixelDepth: 4 });
    expect(() => parseKTX2(buf)).toThrow(/invalid ktx2/i);
  });

  it('rejects out-of-bounds key/value data section', () => {
    const buf = buildKTX2Buffer({
      kvdByteOffsetOverride: 80 + 24,
      kvdByteLengthOverride: 1024,
    });
    expect(() => parseKTX2(buf)).toThrow(/invalid ktx2/i);
  });

  it('parses KTXorientation from Key/Value Data with 4-byte padded preceding entries and emits no warning for top-down rd', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const buf = buildKTX2Buffer({
      kvdEntries: [
        { key: 'KTXwriter', value: 'toktx v4.0' },
        { key: 'KTXorientation', value: 'rd' },
      ],
    });
    const parsed = parseKTX2(buf);
    expect(parsed.orientation).toBe('rd');
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('parses KTXorientation without trailing value NUL and warns in dev when bottom-up (ru / lu)', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bufRu = buildKTX2Buffer({
      kvdEntries: [{ key: 'KTXorientation', value: 'ru', terminateValue: false }],
    });
    const parsedRu = parseKTX2(bufRu);
    expect(parsedRu.orientation).toBe('ru');
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toMatch(/bottom-up|ru/i);

    // Production builds (__DEV__ === false) suppress the dev warning
    warnSpy.mockClear();
    vi.stubGlobal('__DEV__', false);
    const bufLu = buildKTX2Buffer({
      kvdEntries: [{ key: 'KTXorientation', value: 'lu' }],
    });
    const parsedLu = parseKTX2(bufLu);
    expect(parsedLu.orientation).toBe('lu');
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe('isKTX2', () => {
  it('returns true for a valid KTX2 buffer', () => {
    const buf = buildKTX2Buffer();
    expect(isKTX2(buf)).toBe(true);
  });

  it('returns false for a buffer shorter than 12 bytes', () => {
    const buf = new ArrayBuffer(8);
    expect(isKTX2(buf)).toBe(false);
  });

  it('returns false for wrong magic bytes', () => {
    const buf = new ArrayBuffer(128);
    expect(isKTX2(buf)).toBe(false);
  });
});

describe('C3.4: ETC2 formats and KTX2 DFD parsing', () => {
  it('exposes ETC2_R8G8B8A8_UNORM_BLOCK (151) and ETC2_R8G8B8A8_SRGB_BLOCK (152)', () => {
    expect((VK_FORMAT as Record<string, number>).ETC2_R8G8B8A8_UNORM_BLOCK).toBe(151);
    expect((VK_FORMAT as Record<string, number>).ETC2_R8G8B8A8_SRGB_BLOCK).toBe(152);
  });

  it('parses DFD block to extract isSRGB (transferFunction === 2) and isPremultiplied (flags bit 0)', () => {
    // 80-byte header + 24-byte level index + 28-byte minimal DFD block (totalSize=28) + 64-byte level0
    const dfdOffset = 80 + 24;
    const dfdLength = 28;
    const dataOffset = dfdOffset + dfdLength;
    const buf = new ArrayBuffer(dataOffset + 64);
    const u8 = new Uint8Array(buf);
    const view = new DataView(buf);
    u8.set(KTX2_MAGIC, 0);
    view.setUint32(12, VK_FORMAT.UNDEFINED, true);
    view.setUint32(16, 1, true);
    view.setUint32(20, 64, true);
    view.setUint32(24, 64, true);
    view.setUint32(36, 1, true);
    view.setUint32(40, 1, true);
    view.setUint32(48, dfdOffset, true); // dfdByteOffset
    view.setUint32(52, dfdLength, true); // dfdByteLength
    view.setBigUint64(80, BigInt(dataOffset), true);
    view.setBigUint64(88, 64n, true);
    view.setBigUint64(96, 64n, true);

    // KTX2 DFD totalSize (u32) + basic DFD header:
    // +4: vendorId(u16) + descriptorType(u16)
    // +8: versionNumber(u16) + descriptorBlockSize(u16)
    // +12: colorModel(u8), colorPrimaries(u8), transferFunction(u8), flags(u8)
    view.setUint32(dfdOffset + 0, dfdLength, true);
    view.setUint16(dfdOffset + 4, 0, true);
    view.setUint16(dfdOffset + 6, 0, true);
    view.setUint16(dfdOffset + 8, 2, true);
    view.setUint16(dfdOffset + 10, dfdLength - 4, true);
    u8[dfdOffset + 12] = 166; // KHR_DF_MODEL_UASTC
    u8[dfdOffset + 13] = 1;   // BT709
    u8[dfdOffset + 14] = 2;   // KHR_DF_TRANSFER_SRGB
    u8[dfdOffset + 15] = 0;   // straight alpha (not premultiplied)

    const parsedStraight = parseKTX2(buf);
    expect((parsedStraight as { isSRGB?: boolean }).isSRGB).toBe(true);
    expect((parsedStraight as { isPremultiplied?: boolean }).isPremultiplied).toBe(false);

    // Flip flags bit 0 -> premultiplied = true, transferFunction = 1 -> linear
    u8[dfdOffset + 14] = 1;
    u8[dfdOffset + 15] = 1;
    const parsedLinearPremul = parseKTX2(buf);
    expect((parsedLinearPremul as { isSRGB?: boolean }).isSRGB).toBe(false);
    expect((parsedLinearPremul as { isPremultiplied?: boolean }).isPremultiplied).toBe(true);
  });
});
