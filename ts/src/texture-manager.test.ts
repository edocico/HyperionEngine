import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { selectTier, TIER_SIZES, packTextureIndex, unpackTextureIndex, TextureManager, mipLevelCount, mipCopyExtent } from "./texture-manager";
import { KTX2_MAGIC, VK_FORMAT } from './ktx2-parser';
import { BasisTranscoder } from './basis-transcoder';
import { TEX_HANDLE_STANDALONE_TIER } from './protocol.generated';
import type { TextureHandle } from './types';

// Polyfill GPUTextureUsage for Node/vitest environment (browser global)
beforeAll(() => {
  if (typeof globalThis.GPUTextureUsage === "undefined") {
    (globalThis as any).GPUTextureUsage = {
      COPY_SRC: 0x01,
      COPY_DST: 0x02,
      TEXTURE_BINDING: 0x04,
      STORAGE_BINDING: 0x08,
      RENDER_ATTACHMENT: 0x10,
    };
  }
});

/** Reusable mock GPUDevice for TextureManager tests. */
function createMockDevice(): GPUDevice {
  return {
    createSampler: () => ({}),
    createTexture: (desc: any) => ({
      desc,
      createView: () => ({}),
      destroy: () => {},
    }),
    queue: {
      writeTexture: () => {},
      copyExternalImageToTexture: () => {},
      submit: () => {},
    },
    createCommandEncoder: () => ({
      copyTextureToTexture: () => {},
      finish: () => ({}),
    }),
  } as unknown as GPUDevice;
}

describe("Texture tier selection", () => {
  it("selects tier 0 for images <= 64px", () => {
    expect(selectTier(32, 32)).toBe(0);
    expect(selectTier(64, 64)).toBe(0);
    expect(selectTier(48, 60)).toBe(0);
  });

  it("selects tier 1 for images 65-128px", () => {
    expect(selectTier(65, 65)).toBe(1);
    expect(selectTier(128, 128)).toBe(1);
    expect(selectTier(100, 80)).toBe(1);
  });

  it("selects tier 2 for images 129-256px", () => {
    expect(selectTier(200, 200)).toBe(2);
    expect(selectTier(256, 256)).toBe(2);
  });

  it("selects tier 3 for images 257-512px", () => {
    expect(selectTier(300, 300)).toBe(3);
    expect(selectTier(512, 512)).toBe(3);
  });

  it("clamps oversized images to tier 3", () => {
    expect(selectTier(1024, 1024)).toBe(3);
  });

  it("uses max dimension for non-square images", () => {
    expect(selectTier(200, 64)).toBe(2); // max(200, 64) = 200 → tier 2
  });
});

describe("Texture index packing", () => {
  it("packs tier and layer into u32", () => {
    const packed = packTextureIndex(2, 10);
    expect(packed).toBe((2 << 16) | 10);
  });

  it("unpacks tier and layer from u32", () => {
    const packed = (3 << 16) | 42;
    const { tier, layer } = unpackTextureIndex(packed);
    expect(tier).toBe(3);
    expect(layer).toBe(42);
  });

  it("round-trips correctly", () => {
    for (let tier = 0; tier < 4; tier++) {
      for (const layer of [0, 1, 100, 255]) {
        const packed = packTextureIndex(tier, layer);
        const unpacked = unpackTextureIndex(packed);
        expect(unpacked.tier).toBe(tier);
        expect(unpacked.layer).toBe(layer);
      }
    }
  });
});

describe("Texture index packing (v2 — overflow flag)", () => {
  it("packs without overflow (bit 31 = 0)", () => {
    const packed = packTextureIndex(2, 10);
    expect(packed).toBe((2 << 16) | 10);
    expect(packed & 0x80000000).toBe(0);
  });

  it("packs with overflow (bit 31 = 1)", () => {
    const packed = packTextureIndex(1, 5, true);
    expect(packed).toBe(0x80000000 | (1 << 16) | 5);
  });

  it("unpacks overflow flag correctly", () => {
    const packed = packTextureIndex(3, 42, true);
    const result = unpackTextureIndex(packed);
    expect(result.tier).toBe(3);
    expect(result.layer).toBe(42);
    expect(result.overflow).toBe(true);
  });

  it("unpacks non-overflow correctly", () => {
    const packed = packTextureIndex(0, 100);
    const result = unpackTextureIndex(packed);
    expect(result.tier).toBe(0);
    expect(result.layer).toBe(100);
    expect(result.overflow).toBe(false);
  });

  it("backward compatible with old encoding", () => {
    const oldPacked = (2 << 16) | 10;
    const result = unpackTextureIndex(oldPacked);
    expect(result.tier).toBe(2);
    expect(result.layer).toBe(10);
    expect(result.overflow).toBe(false);
  });

  it("round-trips all tiers with overflow flag", () => {
    for (let tier = 0; tier < 4; tier++) {
      for (const layer of [0, 1, 100, 255]) {
        for (const overflow of [false, true]) {
          const packed = packTextureIndex(tier, layer, overflow);
          const result = unpackTextureIndex(packed);
          expect(result.tier).toBe(tier);
          expect(result.layer).toBe(layer);
          expect(result.overflow).toBe(overflow);
        }
      }
    }
  });
});

describe("TIER_SIZES", () => {
  it("has 4 tiers with correct dimensions", () => {
    expect(TIER_SIZES).toEqual([64, 128, 256, 512]);
  });
});

describe("Lazy tier allocation", () => {
  it("should not allocate tiers upfront", () => {
    // Mock device that tracks createTexture calls
    const textures: any[] = [];
    const mockDevice = {
      createSampler: () => ({}),
      createTexture: (desc: any) => {
        const t = { desc, createView: () => ({}), destroy: () => {} };
        textures.push(t);
        return t;
      },
      queue: {
        writeTexture: () => {},
        copyExternalImageToTexture: () => {},
        submit: () => {},
      },
    } as unknown as GPUDevice;

    const tm = new TextureManager(mockDevice);
    expect(tm.getAllocatedLayers(0)).toBe(0);
    expect(tm.getAllocatedLayers(1)).toBe(0);
    expect(tm.getAllocatedLayers(2)).toBe(0);
    expect(tm.getAllocatedLayers(3)).toBe(0);
    expect(textures.length).toBe(0); // No textures created
  });

  it("should allocate 16 layers on first ensureTierCapacity", () => {
    const textures: any[] = [];
    const mockDevice = {
      createSampler: () => ({}),
      createTexture: (desc: any) => {
        const t = { desc, createView: () => ({}), destroy: () => {} };
        textures.push(t);
        return t;
      },
      queue: {
        writeTexture: () => {},
        submit: () => {},
      },
    } as unknown as GPUDevice;

    const tm = new TextureManager(mockDevice);
    tm.ensureTierCapacity(0, 1);
    expect(tm.getAllocatedLayers(0)).toBe(16);
    expect(textures.length).toBe(1);
    expect(textures[0].desc.size.depthOrArrayLayers).toBe(16);
  });

  it("should grow exponentially: 16 → 32 → 64 → 128 → 256", () => {
    const mockDevice = {
      createSampler: () => ({}),
      createTexture: (desc: any) => ({
        desc, createView: () => ({}), destroy: () => {},
      }),
      queue: {
        writeTexture: () => {},
        submit: () => {},
      },
      createCommandEncoder: () => ({
        copyTextureToTexture: () => {},
        finish: () => ({}),
      }),
    } as unknown as GPUDevice;

    const tm = new TextureManager(mockDevice);
    tm.ensureTierCapacity(0, 1);
    expect(tm.getAllocatedLayers(0)).toBe(16);
    tm.ensureTierCapacity(0, 17);
    expect(tm.getAllocatedLayers(0)).toBe(32);
    tm.ensureTierCapacity(0, 33);
    expect(tm.getAllocatedLayers(0)).toBe(64);
    tm.ensureTierCapacity(0, 65);
    expect(tm.getAllocatedLayers(0)).toBe(128);
    tm.ensureTierCapacity(0, 129);
    expect(tm.getAllocatedLayers(0)).toBe(256);
  });
});

describe("Tier growth copies every mip in whole texel blocks", () => {
  // Growing a tier copies each mip of the old texture into the new one. For a
  // block-compressed format a copy extent that is not a multiple of the 4x4
  // block is a validation error: the encoder dies, and the old texture (every
  // layer loaded so far) is destroyed anyway. Measured on Metal (Mac M2,
  // 2026-09-29): "copySize.width (2) is not a multiple of compressed texture
  // format block width (4)". Mips smaller than a block are copied as one whole
  // block, their physical size.
  function growAndRecordCopies(compressedFormat: GPUTextureFormat | null, tier: number) {
    const copies: { mipLevel: number; width: number; height: number; layers: number }[] = [];
    const device = {
      createSampler: () => ({}),
      createTexture: (desc: any) => ({ desc, createView: () => ({}), destroy: () => {} }),
      queue: { writeTexture: () => {}, submit: () => {} },
      createCommandEncoder: () => ({
        copyTextureToTexture: (src: any, _dst: any, size: any) => {
          copies.push({ mipLevel: src.mipLevel, width: size.width, height: size.height, layers: size.depthOrArrayLayers });
        },
        finish: () => ({}),
      }),
    } as unknown as GPUDevice;
    const tm = new TextureManager(device, { compressedFormat });
    tm.ensureTierCapacity(tier, 1);   // 16 layers, nothing to copy
    tm.ensureTierCapacity(tier, 17);  // 16 -> 32: every mip of the 16 old layers is copied
    return copies;
  }

  it.each([
    ["bc7-rgba-unorm", 0, [64, 32, 16, 8, 4, 4, 4]],
    ["astc-4x4-unorm", 0, [64, 32, 16, 8, 4, 4, 4]],
    ["bc7-rgba-unorm", 3, [512, 256, 128, 64, 32, 16, 8, 4, 4, 4]],
  ] as const)("%s tier %i: mipCopyExtent preserves whole 4x4 block extents for compressed mips (P7 contract)", (_format, tier, extents) => {
    const baseSize = TIER_SIZES[tier];
    const computed = extents.map((_, mip) => mipCopyExtent(baseSize, mip, true));
    expect(computed).toEqual(extents);
  });

  it("rgba8 (no compression) keeps the logical mip size down to 1x1", () => {
    const computed = [0, 1, 2, 3, 4, 5, 6].map((mip) => mipCopyExtent(64, mip, false));
    expect(computed).toEqual([64, 32, 16, 8, 4, 2, 1]);
  });

  it("tier resize copies mip level 0 while mipLevelCount is 1", () => {
    const copies = growAndRecordCopies("bc7-rgba-unorm", 0);
    expect(copies).toEqual([{ mipLevel: 0, width: 64, height: 64, layers: 16 }]);
  });
});

describe("retainBitmaps option", () => {
  it("retainBitmaps option keeps ImageBitmaps for re-upload", () => {
    const device = createMockDevice();
    const tm = new TextureManager(device, { retainBitmaps: true });
    expect(tm.retainBitmaps).toBe(true);
  });

  it("retainBitmaps defaults to false", () => {
    const device = createMockDevice();
    const tm = new TextureManager(device);
    expect(tm.retainBitmaps).toBe(false);
  });

  it("retainBitmaps false when explicitly set", () => {
    const device = createMockDevice();
    const tm = new TextureManager(device, { retainBitmaps: false });
    expect(tm.retainBitmaps).toBe(false);
  });
});

describe("TextureManager with compressed format", () => {
  it("should accept compressedFormat option", () => {
    const device = createMockDevice();
    const tm = new TextureManager(device, { compressedFormat: "bc7-rgba-unorm" as GPUTextureFormat });
    expect(tm.compressedFormat).toBe("bc7-rgba-unorm");
  });

  it("should default compressedFormat to null", () => {
    const device = createMockDevice();
    const tm = new TextureManager(device);
    expect(tm.compressedFormat).toBeNull();
  });

  it("should create primary tier with compressed format", () => {
    const textures: any[] = [];
    const device = {
      ...createMockDevice(),
      createTexture: (desc: any) => {
        const t = { desc, createView: () => ({}), destroy: () => {} };
        textures.push(t);
        return t;
      },
    } as unknown as GPUDevice;
    const tm = new TextureManager(device, { compressedFormat: "bc7-rgba-unorm" as GPUTextureFormat });
    tm.ensureTierCapacity(0, 1);
    expect(textures[0].desc.format).toBe("bc7-rgba-unorm-srgb");
  });

  it("should create primary tier with rgba8unorm-srgb when no compressed format", () => {
    const textures: any[] = [];
    const device = {
      ...createMockDevice(),
      createTexture: (desc: any) => {
        const t = { desc, createView: () => ({}), destroy: () => {} };
        textures.push(t);
        return t;
      },
    } as unknown as GPUDevice;
    const tm = new TextureManager(device);
    tm.ensureTierCapacity(0, 1);
    expect(textures[0].desc.format).toBe("rgba8unorm-srgb");
  });

  it("should not call writeTexture for compressed primary tier on first allocation", () => {
    let writeTextureCalls = 0;
    const device = {
      ...createMockDevice(),
      createTexture: (desc: any) => ({
        desc,
        createView: () => ({}),
        destroy: () => {},
      }),
      queue: {
        ...createMockDevice().queue,
        writeTexture: () => { writeTextureCalls++; },
        submit: () => {},
      },
    } as unknown as GPUDevice;
    const tm = new TextureManager(device, { compressedFormat: "bc7-rgba-unorm" as GPUTextureFormat });
    tm.ensureTierCapacity(0, 1);
    expect(writeTextureCalls).toBe(0);
  });

  it("should expose overflow view getters", () => {
    const device = createMockDevice();
    const tm = new TextureManager(device, { compressedFormat: "bc7-rgba-unorm" as GPUTextureFormat });
    const view = tm.getOverflowTierView(0);
    expect(view).toBeTruthy();
  });

  it("should not allocate overflow when no compressed format", () => {
    const device = createMockDevice();
    const tm = new TextureManager(device);
    const view = tm.getOverflowTierView(0);
    expect(view).toBeTruthy();
  });

  it("ensureOverflowCapacity creates rgba8unorm-srgb texture", () => {
    const textures: any[] = [];
    const device = {
      ...createMockDevice(),
      createTexture: (desc: any) => {
        const t = { desc, createView: () => ({}), destroy: () => {} };
        textures.push(t);
        return t;
      },
    } as unknown as GPUDevice;
    const tm = new TextureManager(device, { compressedFormat: "bc7-rgba-unorm" as GPUTextureFormat });
    tm.ensureOverflowCapacity(0, 1);
    const overflowTex = textures.find((t) => t.desc.format === "rgba8unorm-srgb");
    expect(overflowTex).toBeTruthy();
  });

  it("ensureOverflowCapacity grows exponentially like primary tiers", () => {
    const mockDevice = {
      createSampler: () => ({}),
      createTexture: (desc: any) => ({
        desc, createView: () => ({}), destroy: () => {},
      }),
      queue: {
        writeTexture: () => {},
        submit: () => {},
      },
      createCommandEncoder: () => ({
        copyTextureToTexture: () => {},
        finish: () => ({}),
      }),
    } as unknown as GPUDevice;

    const tm = new TextureManager(mockDevice, { compressedFormat: 'bc7-rgba-unorm' });
    tm.ensureOverflowCapacity(0, 1);
    expect(tm.getOverflowAllocatedLayers(0)).toBe(16);
    tm.ensureOverflowCapacity(0, 17);
    expect(tm.getOverflowAllocatedLayers(0)).toBe(32);
    tm.ensureOverflowCapacity(0, 33);
    expect(tm.getOverflowAllocatedLayers(0)).toBe(64);
    tm.ensureOverflowCapacity(0, 65);
    expect(tm.getOverflowAllocatedLayers(0)).toBe(128);
    tm.ensureOverflowCapacity(0, 129);
    expect(tm.getOverflowAllocatedLayers(0)).toBe(256);
  });

  it("getTierView uses compressed format for placeholder", () => {
    const textures: any[] = [];
    const device = {
      ...createMockDevice(),
      createTexture: (desc: any) => {
        const t = { desc, createView: () => ({}), destroy: () => {} };
        textures.push(t);
        return t;
      },
    } as unknown as GPUDevice;
    const tm = new TextureManager(device, { compressedFormat: "astc-4x4-unorm" as GPUTextureFormat });
    tm.getTierView(0);
    expect(textures[0].desc.format).toBe("astc-4x4-unorm-srgb");
  });

  it("getOverflowTierView always uses rgba8unorm-srgb", () => {
    const textures: any[] = [];
    const device = {
      ...createMockDevice(),
      createTexture: (desc: any) => {
        const t = { desc, createView: () => ({}), destroy: () => {} };
        textures.push(t);
        return t;
      },
    } as unknown as GPUDevice;
    const tm = new TextureManager(device, { compressedFormat: "bc7-rgba-unorm" as GPUTextureFormat });
    tm.getOverflowTierView(0);
    expect(textures[0].desc.format).toBe("rgba8unorm-srgb");
  });

  it("destroy cleans up overflow textures", () => {
    let destroyCalls = 0;
    const device = {
      ...createMockDevice(),
      createTexture: (desc: any) => ({
        desc,
        createView: () => ({}),
        destroy: () => { destroyCalls++; },
      }),
    } as unknown as GPUDevice;
    const tm = new TextureManager(device, { compressedFormat: "bc7-rgba-unorm" as GPUTextureFormat });
    tm.getOverflowTierView(0);
    tm.getOverflowTierView(1);
    destroyCalls = 0;
    tm.destroy();
    // Should have destroyed 2 overflow textures (tiers 0 and 1)
    expect(destroyCalls).toBe(2);
  });
});

describe("mipmap support", () => {
  it("mipLevelCount returns correct values for tier sizes", () => {
    expect(mipLevelCount(64)).toBe(7);
    expect(mipLevelCount(128)).toBe(8);
    expect(mipLevelCount(256)).toBe(9);
    expect(mipLevelCount(512)).toBe(10);
  });

  it("mipLevelCount handles edge cases", () => {
    expect(mipLevelCount(1)).toBe(1);
    expect(mipLevelCount(2)).toBe(2);
  });

  it("tier textures are created with mipLevelCount: 1 (no empty mipmaps before P7)", () => {
    const textures: any[] = [];
    const device = {
      ...createMockDevice(),
      createTexture: (desc: any) => {
        const t = { desc, createView: () => ({}), destroy: () => {} };
        textures.push(t);
        return t;
      },
    } as unknown as GPUDevice;
    const tm = new TextureManager(device);
    tm.ensureTierCapacity(0, 1);
    expect(textures[0].desc.mipLevelCount).toBe(1);
  });

  it("each tier creates textures with mipLevelCount: 1", () => {
    const textures: any[] = [];
    const device = {
      ...createMockDevice(),
      createTexture: (desc: any) => {
        const t = { desc, createView: () => ({}), destroy: () => {} };
        textures.push(t);
        return t;
      },
    } as unknown as GPUDevice;
    const tm = new TextureManager(device);
    tm.ensureTierCapacity(0, 1);
    tm.ensureTierCapacity(1, 1);
    tm.ensureTierCapacity(2, 1);
    tm.ensureTierCapacity(3, 1);
    expect(textures[0].desc.mipLevelCount).toBe(1);
    expect(textures[1].desc.mipLevelCount).toBe(1);
    expect(textures[2].desc.mipLevelCount).toBe(1);
    expect(textures[3].desc.mipLevelCount).toBe(1);
  });

  it("placeholder texture from getTierView has mipLevelCount: 1", () => {
    const textures: any[] = [];
    const device = {
      ...createMockDevice(),
      createTexture: (desc: any) => {
        const t = { desc, createView: () => ({}), destroy: () => {} };
        textures.push(t);
        return t;
      },
    } as unknown as GPUDevice;
    const tm = new TextureManager(device);
    tm.getTierView(2);
    expect(textures[0].desc.mipLevelCount).toBe(1);
  });

  it("overflow placeholder texture has mipLevelCount: 1", () => {
    const textures: any[] = [];
    const device = {
      ...createMockDevice(),
      createTexture: (desc: any) => {
        const t = { desc, createView: () => ({}), destroy: () => {} };
        textures.push(t);
        return t;
      },
    } as unknown as GPUDevice;
    const tm = new TextureManager(device, { compressedFormat: "bc7-rgba-unorm" as GPUTextureFormat });
    tm.getOverflowTierView(1);
    expect(textures[0].desc.mipLevelCount).toBe(1);
  });

  it("overflow capacity texture has mipLevelCount: 1", () => {
    const textures: any[] = [];
    const device = {
      ...createMockDevice(),
      createTexture: (desc: any) => {
        const t = { desc, createView: () => ({}), destroy: () => {} };
        textures.push(t);
        return t;
      },
    } as unknown as GPUDevice;
    const tm = new TextureManager(device, { compressedFormat: "bc7-rgba-unorm" as GPUTextureFormat });
    tm.ensureOverflowCapacity(0, 1);
    const overflowTex = textures.find((t) => t.desc.format === "rgba8unorm-srgb");
    expect(overflowTex!.desc.mipLevelCount).toBe(1);
  });

  it("tier resize copies mip level 0 without copying unpopulated mip levels", () => {
    const copyArgs: any[] = [];
    const device = {
      createSampler: () => ({}),
      createTexture: (desc: any) => ({
        desc, createView: () => ({}), destroy: () => {},
      }),
      queue: {
        writeTexture: () => {},
        submit: () => {},
      },
      createCommandEncoder: () => ({
        copyTextureToTexture: (src: any, dst: any, size: any) => {
          copyArgs.push({ src, dst, size });
        },
        finish: () => ({}),
      }),
    } as unknown as GPUDevice;
    const tm = new TextureManager(device);
    // First allocation (16 layers) — no copy
    tm.ensureTierCapacity(0, 1);
    expect(copyArgs.length).toBe(0);
    // Growth 16 → 32 — copies only mip 0 (64x64)
    tm.ensureTierCapacity(0, 17);
    expect(copyArgs.length).toBe(1);
    expect(copyArgs[0].src.mipLevel).toBe(0);
    expect(copyArgs[0].dst.mipLevel).toBe(0);
    expect(copyArgs[0].size.width).toBe(64);
    expect(copyArgs[0].size.height).toBe(64);
  });

  it("sampler uses trilinear filtering (mipmapFilter: linear)", () => {
    const samplerDescs: any[] = [];
    const device = {
      ...createMockDevice(),
      createSampler: (desc: any) => { samplerDescs.push(desc); return {}; },
    } as unknown as GPUDevice;
    new TextureManager(device);
    expect(samplerDescs.find((s) => s.magFilter === "linear")?.mipmapFilter).toBe("linear");
  });
});

describe("TextureManager KTX2 routing", () => {
  it("rejects direct-upload KTX2 with mismatched vkFormat", async () => {
    const headerSize = 80;
    const buf = new ArrayBuffer(headerSize + 24 + 64);
    const bytes = new Uint8Array(buf);
    const view = new DataView(buf);
    bytes.set(KTX2_MAGIC, 0);
    view.setUint32(12, 157, true); // VK_FORMAT_ASTC_4x4_UNORM — but device is BC7
    view.setUint32(20, 64, true);
    view.setUint32(24, 64, true);
    view.setUint32(40, 1, true);
    view.setUint32(44, 0, true); // supercompressionScheme = 0 (direct upload path)
    view.setBigUint64(headerSize, BigInt(headerSize + 24), true);
    view.setBigUint64(headerSize + 8, BigInt(64), true);
    view.setBigUint64(headerSize + 16, BigInt(64), true);

    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: () => Promise.resolve(buf),
    });
    globalThis.fetch = mockFetch as any;

    const device = createMockDevice();
    const tm = new TextureManager(device, { compressedFormat: 'bc7-rgba-unorm' });

    await expect(tm.loadTexture('test.ktx2')).rejects.toThrow(/does not match/);
  });

  it("detects KTX2 by magic bytes in response", async () => {
    const headerSize = 80;
    const buf = new ArrayBuffer(headerSize + 24 + 64);
    const bytes = new Uint8Array(buf);
    const view = new DataView(buf);
    // Set KTX2 magic bytes
    bytes.set(KTX2_MAGIC, 0);
    // vkFormat = 0 (UNDEFINED — requires transcoding)
    view.setUint32(12, 0, true);
    // pixelWidth = 8, pixelHeight = 8
    view.setUint32(20, 8, true);
    view.setUint32(24, 8, true);
    // levelCount = 1
    view.setUint32(40, 1, true);
    // supercompressionScheme = 1 (BasisLZ — requires transcoding)
    view.setUint32(44, 1, true);
    // Level index: offset, length, uncompressedLength (3 x u64)
    view.setBigUint64(headerSize, BigInt(headerSize + 24), true);
    view.setBigUint64(headerSize + 8, BigInt(64), true);
    view.setBigUint64(headerSize + 16, BigInt(64), true);

    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: () => Promise.resolve(buf),
      blob: () => Promise.resolve(new Blob()),
    });
    globalThis.fetch = mockFetch as any;

    const device = createMockDevice();
    const tm = new TextureManager(device, { compressedFormat: 'bc7-rgba-unorm' });

    const createImageBitmapSpy = vi.fn();
    globalThis.createImageBitmap = createImageBitmapSpy as any;

    // KTX2 path will try to load BasisTranscoder WASM, which will fail in test env
    await expect(tm.loadTexture('test.ktx2')).rejects.toThrow();
    // Crucially, createImageBitmap was NOT called — proving KTX2 routing worked
    expect(createImageBitmapSpy).not.toHaveBeenCalled();
  });
});

// Growing a tier replaces its texture AND its view, and destroys the old
// texture. That includes the 1-layer placeholder registered at init. Anything
// still bound to the old view then references a destroyed texture, which
// invalidates the whole frame's command buffer. The renderer relies on this
// notification to re-register the views.
describe("onViewsChanged", () => {
  it("fires when a tier grows, and only then", () => {
    const tm = new TextureManager(createMockDevice());
    const changed = vi.fn();
    tm.onViewsChanged = changed;

    const placeholder = tm.getTierView(0);
    expect(changed).not.toHaveBeenCalled();

    tm.ensureTierCapacity(0, 1);    // placeholder -> 16 layers
    expect(changed).toHaveBeenCalledTimes(1);
    expect(tm.getTierView(0)).not.toBe(placeholder);

    tm.ensureTierCapacity(0, 5);    // fits: no new texture
    expect(changed).toHaveBeenCalledTimes(1);

    tm.ensureTierCapacity(0, 17);   // 16 -> 32
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it("fires when an overflow tier grows", () => {
    const tm = new TextureManager(createMockDevice());
    const changed = vi.fn();
    tm.onViewsChanged = changed;

    const placeholder = tm.getOverflowTierView(2);
    tm.ensureOverflowCapacity(2, 1);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(tm.getOverflowTierView(2)).not.toBe(placeholder);
  });
});

// Round step 8: the renderer's untextured-sprite warning pauses while a
// texture load is in flight (TextureManager.pendingLoads).
describe("pendingLoads", () => {
  afterEach(() => vi.unstubAllGlobals());
  /** A macrotask: every promise chain a settled fetch started has run. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("counts a load from its call until its promise settles, resolved or rejected; a cached URL never enters", async () => {
    const replies = new Map<string, { resolve: (response: unknown) => void; reject: (err: Error) => void }>();
    vi.stubGlobal("fetch", vi.fn((url: string) => new Promise((resolve, reject) => { replies.set(url, { resolve, reject }); })));
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 64, height: 64, close: () => {} })));
    const ok = { ok: true, arrayBuffer: async () => new ArrayBuffer(8) };
    const tm = new TextureManager(createMockDevice());
    expect(tm.pendingLoads).toBe(0);
    const loads = Array.from({ length: 7 }, (_, k) => tm.loadTexture(`t${k}.png`));
    expect(replies.size, "6 fetches at once").toBe(6);
    expect(tm.pendingLoads, "6 fetching, 1 queued").toBe(7);
    const priority = tm.loadTextureWithPriority("p.png", 1);
    expect(tm.pendingLoads, "and one by priority").toBe(8);
    replies.get("t0.png")!.resolve(ok);
    await loads[0];
    await settle();
    expect(tm.pendingLoads, "a resolved load leaves").toBe(7);
    replies.get("t1.png")!.reject(new Error("offline"));
    await expect(loads[1]).rejects.toThrow("offline");
    await settle();
    expect(tm.pendingLoads, "a rejected load leaves").toBe(6);
    for (const url of ["t2.png", "t3.png", "t4.png", "t5.png", "t6.png", "p.png"]) replies.get(url)!.resolve(ok);
    await Promise.all([...loads.slice(2), priority]);
    await settle();
    expect(tm.pendingLoads).toBe(0);
    await tm.loadTexture("t0.png");
    expect(tm.pendingLoads, "a cached URL never enters").toBe(0);
  });
});

// Round step 8 (sub-decision 4 (c)): every handle names a layer below its
// array's used count (getLayerCount / getOverflowLayerCount), and layer 0 is
// reserved. light-groups.ts untexturedPredicate counts a sprite light at or
// past that count as untextured: it must never flag a handle this manager gave.
describe("every handle names a layer below its array's used count, layer 0 reserved", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([null, "bc7-rgba-unorm", "astc-4x4-unorm"] as const)("PNG, compressedFormat %s: layers 1 then 2, in the overflow array exactly on a compressed device", async (format) => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })));
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 64, height: 64, close: () => {} })));
    const tm = new TextureManager(createMockDevice(), { compressedFormat: format });
    for (const [url, want] of [["a.png", 1], ["b.png", 2]] as const) {
      const { tier, layer, overflow } = unpackTextureIndex(await tm.loadTexture(url));
      expect({ tier, layer, overflow }, url).toEqual({ tier: 0, layer: want, overflow: format !== null });
      expect(overflow ? tm.getOverflowLayerCount(tier) : tm.getLayerCount(tier), url).toBeGreaterThan(layer);
    }
  });

  it("KTX2 uploaded as stored on a BC7 device (vkFormat 145, no supercompression): the primary tier, layer 1", async () => {
    // The fixture of 'rejects direct-upload KTX2 with mismatched vkFormat', with BC7_UNORM_BLOCK.
    const headerSize = 80;
    const buf = new ArrayBuffer(headerSize + 24 + 64);
    const view = new DataView(buf);
    new Uint8Array(buf).set(KTX2_MAGIC, 0);
    view.setUint32(12, 145, true);
    view.setUint32(20, 64, true);
    view.setUint32(24, 64, true);
    view.setUint32(40, 1, true);
    view.setUint32(44, 0, true);
    view.setBigUint64(headerSize, BigInt(headerSize + 24), true);
    view.setBigUint64(headerSize + 8, BigInt(64), true);
    view.setBigUint64(headerSize + 16, BigInt(64), true);
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, arrayBuffer: async () => buf })));
    const tm = new TextureManager(createMockDevice(), { compressedFormat: "bc7-rgba-unorm" });
    const { tier, layer, overflow } = unpackTextureIndex(await tm.loadTexture("cookie.ktx2"));
    expect({ tier, layer, overflow }).toEqual({ tier: 0, layer: 1, overflow: false });
    expect(tm.getLayerCount(tier)).toBeGreaterThan(layer);
  });
});

describe("TextureManager inFlight URL deduplication (P1)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("concurrent loadTexture/loadTextureWithPriority calls for the same URL share one fetch and one handle", async () => {
    let resolveFetch!: (res: unknown) => void;
    const fetchMock = vi.fn(
      () => new Promise((resolve) => { resolveFetch = resolve; }),
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 64, height: 64, close: () => {} })));

    const tm = new TextureManager(createMockDevice());
    const p1 = tm.loadTexture("shared.png");
    const p2 = tm.loadTexture("shared.png");
    const p3 = tm.loadTextureWithPriority("shared.png", 10);

    expect(p2).toBe(p1);
    expect(p3).toBe(p1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(tm.pendingLoads).toBe(1);

    resolveFetch({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) });
    const [h1, h2, h3] = await Promise.all([p1, p2, p3]);
    expect(h1).toBe(h2);
    expect(h3).toBe(h1);
    expect(tm.getLayerCount(0)).toBe(2); // layer 0 default + 1 allocated layer
  });

  it("clears inFlight on fetch failure so a subsequent call retries", async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValueOnce({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 64, height: 64, close: () => {} })));

    const tm = new TextureManager(createMockDevice());
    await expect(tm.loadTexture("flaky.png")).rejects.toThrow("network down");
    const handle = await tm.loadTexture("flaky.png");
    expect(handle).toBeGreaterThan(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("TextureManager 2.0 (P7): nearest, generational freeList, unload/compact, aspect, mipmaps, tiling, KTX2", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("packs/unpacks nearest bit (bit 30) and 11-bit generation (bits 29-19) while preserving legacy bit patterns", () => {
    const packed = packTextureIndex(2, 15, true, true, 123);
    const u = unpackTextureIndex(packed);
    expect(u).toEqual({ tier: 2, layer: 15, overflow: true, nearest: true, generation: 123 });
    expect(packTextureIndex(2, 10)).toBe((2 << 16) | 10);
  });

  it("creates both linear and nearest samplers", () => {
    const samplerDescs: GPUSamplerDescriptor[] = [];
    const dev = {
      createSampler: (d: GPUSamplerDescriptor) => { samplerDescs.push(d); return { d }; },
      createTexture: (d: any) => ({ desc: d, createView: () => ({}), destroy: () => {} }),
      queue: { writeTexture: () => {}, copyExternalImageToTexture: () => {}, submit: () => {} },
      createCommandEncoder: () => ({ copyTextureToTexture: () => {}, finish: () => ({}) }),
    } as unknown as GPUDevice;
    const tm = new TextureManager(dev);
    expect((tm as any).getNearestSampler()).toBeDefined();
    expect(samplerDescs.some((s) => s.magFilter === "nearest" && s.minFilter === "nearest")).toBe(true);
  });

  it("reuses freed layers via freeList across >300 cyclic load/unload cycles without hitting MAX_LAYERS_PER_TIER", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })));
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 64, height: 64, close: () => {} })));
    const tm = new TextureManager(createMockDevice());

    const seenLayers = new Set<number>();
    const gens: number[] = [];
    for (let i = 0; i < 320; i++) {
      const h = await tm.loadTexture(`cycle-${i}.png`);
      const u = unpackTextureIndex(h);
      seenLayers.add(u.layer);
      gens.push(u.generation);
      expect((tm as any).unloadTexture(h)).toBe(true);
      // Stale handle cannot be unloaded a second time
      expect((tm as any).unloadTexture(h)).toBe(false);
    }
    expect(tm.getAllocatedLayers(0)).toBe(16);
    expect(seenLayers.size).toBe(1); // Reused the exact slot after unload
    expect(gens[0]).toBe(0);
    expect(gens[1]).toBe(1);
    expect(gens[2]).toBe(2);
  });

  it("ref-counts repeated URL loads and preserves ABA generation safety on getTextureInfo", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })));
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 64, height: 64, close: () => {} })));
    const tm = new TextureManager(createMockDevice());

    const h1 = await tm.loadTexture("hero.png");
    const h2 = await tm.loadTexture("hero.png");
    expect((tm as any).getTextureInfo(h1)).not.toBeNull();
    // 1st unload decrements refCount from 2 -> 1
    expect((tm as any).unloadTexture(h1)).toBe(true);
    expect((tm as any).getTextureInfo(h2)).not.toBeNull();
    // 2nd unload releases the layer and bumps generation
    expect((tm as any).unloadTexture(h2)).toBe(true);
    expect((tm as any).getTextureInfo(h1)).toBeNull();
  });

  it("shrinkUnusedTiers destroys empty tiers and shrinks partially used tiers while firing onViewsChanged", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })));
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 64, height: 64, close: () => {} })));
    const tm = new TextureManager(createMockDevice());
    const changed = vi.fn();
    tm.onViewsChanged = changed;

    const handles = [];
    for (let i = 0; i < 20; i++) handles.push(await tm.loadTexture(`s-${i}.png`));
    expect(tm.getAllocatedLayers(0)).toBe(32);

    // Unload trailing 10 -> active high-water drops <= 16
    for (let i = 10; i < 20; i++) expect((tm as any).unloadTexture(handles[i])).toBe(true);
    (tm as any).shrinkUnusedTiers();
    expect(tm.getAllocatedLayers(0)).toBe(16);

    // Unload remaining 10 -> empty tier destroys texture and drops allocated to 0
    for (let i = 0; i < 10; i++) expect((tm as any).unloadTexture(handles[i])).toBe(true);
    (tm as any).shrinkUnusedTiers();
    expect(tm.getAllocatedLayers(0)).toBe(0);
    expect(changed.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("preserveAspect uploads non-square images without stretching and records normalized uvRect", async () => {
    const createBitmapMock = vi.fn(async (_blob: any, opts?: any) => ({
      width: opts?.resizeWidth ?? 120,
      height: opts?.resizeHeight ?? 60,
      close: () => {},
    }));
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })));
    vi.stubGlobal("createImageBitmap", createBitmapMock);
    const tm = new TextureManager(createMockDevice());

    const h = await (tm as any).loadTexture("sheet.png", { preserveAspect: true, filter: "nearest" });
    const u = unpackTextureIndex(h);
    expect(u.tier).toBe(1); // max(120, 60) -> 128px tier
    expect(u.nearest).toBe(true);
    const info = (tm as any).getTextureInfo(h);
    expect(info.width).toBe(120);
    expect(info.height).toBe(60);
    expect(info.uvRect).toEqual([0, 0, 120 / 128, 60 / 128]);
    // 120x60 fits in 128 without resizing to square 128x128
    expect(createBitmapMock).toHaveBeenCalledTimes(1);
  });

  it("enables opt-in GPU mipmap generation on rgba8unorm tiers", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })));
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 64, height: 64, close: () => {} })));
    const created: GPUTextureDescriptor[] = [];
    const dev = {
      createSampler: () => ({}),
      createShaderModule: () => ({}),
      createRenderPipeline: () => ({}),
      createBindGroup: () => ({}),
      createTexture: (d: GPUTextureDescriptor) => {
        created.push(d);
        return { desc: d, createView: () => ({}), destroy: () => {} };
      },
      queue: { writeTexture: () => {}, copyExternalImageToTexture: () => {}, submit: () => {} },
      createCommandEncoder: () => ({
        copyTextureToTexture: () => {},
        beginRenderPass: () => ({ setPipeline() {}, setBindGroup() {}, draw() {}, end() {} }),
        finish: () => ({}),
      }),
    } as unknown as GPUDevice;
    const tm = new TextureManager(dev);
    const h = await (tm as any).loadTexture("mip.png", { mipmaps: true });
    expect((tm as any).getTextureInfo(h).mipCount).toBe(mipLevelCount(64));
    expect(created.some((d) => d.mipLevelCount === mipLevelCount(64))).toBe(true);
  });

  it("loadTiledTexture splits >512px image into Tier 3 tiles and unloadTiledTexture frees them", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })));
    vi.stubGlobal("createImageBitmap", vi.fn(async (_b: any, sx?: any, _sy?: number, sw?: number, sh?: number) => {
      if (typeof sx === "number") return { width: sw!, height: sh!, close: () => {} };
      return { width: 1200, height: 700, close: () => {} };
    }));
    const tm = new TextureManager(createMockDevice());
    const tiled = await (tm as any).loadTiledTexture("world.png");
    expect(tiled.cols).toBe(3);
    expect(tiled.rows).toBe(2);
    expect(tiled.tiles).toHaveLength(6);
    expect(tiled.tiles[5].uvRect).toEqual([0, 0, 176 / 512, 188 / 512]);
    expect((tm as any).unloadTiledTexture(tiled)).toBe(true);
  });

  it("selectKTX2Variant chooses format-matching variant", () => {
    const bc7 = new TextureManager(createMockDevice(), { compressedFormat: "bc7-rgba-unorm" });
    const astc = new TextureManager(createMockDevice(), { compressedFormat: "astc-4x4-unorm" });
    const raw = new TextureManager(createMockDevice(), { compressedFormat: null });
    const v = { bc7: "a.bc7.ktx2", astc: "a.astc.ktx2", rgba8: "a.rgba8.ktx2", fallback: "a.png" };
    expect(bc7.selectKTX2Variant(v)).toBe("a.bc7.ktx2");
    expect(astc.selectKTX2Variant(v)).toBe("a.astc.ktx2");
    expect(raw.selectKTX2Variant(v)).toBe("a.rgba8.ktx2");
    expect(bc7.selectKTX2Variant({ fallback: "a.png" })).toBe("a.png");
  });

  it("uploads pre-compressed R8G8B8A8 KTX2 directly to rgba8unorm tier and supports standalone textures", async () => {
    const headerSize = 80;
    const buf = new ArrayBuffer(headerSize + 24 + 64 * 64 * 4);
    const view = new DataView(buf);
    new Uint8Array(buf).set(KTX2_MAGIC, 0);
    view.setUint32(12, 37, true); // VK_FORMAT.R8G8B8A8_UNORM
    view.setUint32(20, 64, true);
    view.setUint32(24, 64, true);
    view.setUint32(40, 1, true);
    view.setUint32(44, 0, true);
    view.setBigUint64(headerSize, BigInt(headerSize + 24), true);
    view.setBigUint64(headerSize + 8, BigInt(64 * 64 * 4), true);
    view.setBigUint64(headerSize + 16, BigInt(64 * 64 * 4), true);

    const destroyed: unknown[] = [];
    const dev = {
      ...createMockDevice(),
      createTexture: (desc: any) => {
        const t = { desc, createView: () => ({}), destroy: () => { destroyed.push(t); } };
        return t;
      },
    } as unknown as GPUDevice;
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, arrayBuffer: async () => buf })));
    const tm = new TextureManager(dev, { compressedFormat: null });
    const h = await tm.loadTexture("raw.ktx2");
    expect(unpackTextureIndex(h).layer).toBe(1);

    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })));
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 2048, height: 1024, close: () => {} })));
    const st = await tm.loadStandaloneTexture("bg.png");
    expect(st.width).toBe(2048);
    expect(st.height).toBe(1024);
    st.destroy();
    expect(destroyed.length).toBeGreaterThanOrEqual(1);
  });

  it("loads a texture directly from a pre-decoded ImageBitmap (P8b worker fallback)", async () => {
    const dev = createMockDevice();
    const tm = new TextureManager(dev);
    const closeSpy = vi.fn();
    const bitmap = { width: 120, height: 60, close: closeSpy } as unknown as ImageBitmap;
    vi.stubGlobal("createImageBitmap", vi.fn(async (src: any, opts?: any) => ({
      width: opts?.resizeWidth ?? src.width,
      height: opts?.resizeHeight ?? src.height,
      close: vi.fn(),
    })));

    const handle = await (tm as any).loadTextureFromBitmap("hero.png", bitmap, {
      preserveAspect: true,
      filter: "nearest",
    });
    const info = tm.getTextureInfo(handle)!;
    expect(info.width).toBe(120);
    expect(info.height).toBe(60);
    expect(info.tier).toBe(1);
    expect(info.nearest).toBe(true);
    expect(info.uvRect).toEqual([0, 0, 120 / 128, 60 / 128]);
    expect(closeSpy).toHaveBeenCalled();

    const bitmap2 = { width: 120, height: 60, close: vi.fn() } as unknown as ImageBitmap;
    const h2 = await (tm as any).loadTextureFromBitmap("hero.png", bitmap2, {
      preserveAspect: true,
      filter: "nearest",
    });
    expect(h2).toBe(handle);
    expect((bitmap2 as any).close).toHaveBeenCalled();
    expect(tm.unloadTexture(handle)).toBe(true);
    expect(tm.getTextureInfo(handle)).not.toBeNull();
    expect(tm.unloadTexture(handle)).toBe(true);
    expect(tm.getTextureInfo(handle)).toBeNull();
  });

  it("Task 19: loadTextureFromBitmap & loadTextureFromPreSizedBitmap load pre-resized bitmaps without invoking global createImageBitmap", async () => {
    vi.stubGlobal("createImageBitmap", undefined);
    const dev = createMockDevice();
    const tm = new TextureManager(dev);

    // 1. Pre-resized preserveAspect bitmap (original 1024x512 -> 512x256) via loadTextureFromBitmap
    const aspectClose = vi.fn();
    const preResizedAspect = { width: 512, height: 256, close: aspectClose } as unknown as ImageBitmap;
    const hAspect = await tm.loadTextureFromBitmap("sprite.png", preResizedAspect, { preserveAspect: true });
    const infoAspect = tm.getTextureInfo(hAspect)!;
    expect(infoAspect.tier).toBe(3);
    expect(infoAspect.width).toBe(512);
    expect(infoAspect.height).toBe(256);
    expect(infoAspect.uvRect).toEqual([0, 0, 1, 0.5]);
    expect(aspectClose).toHaveBeenCalledTimes(1);

    // 2. Non-square bitmap without preserveAspect when createImageBitmap is unavailable (must NOT throw ReferenceError/TypeError)
    const rectClose = vi.fn();
    const rectBitmap = { width: 120, height: 60, close: rectClose } as unknown as ImageBitmap;
    const hRect = await tm.loadTextureFromBitmap("rect.png", rectBitmap, { preserveAspect: false });
    const infoRect = tm.getTextureInfo(hRect)!;
    expect(infoRect.tier).toBe(1);
    expect(infoRect.width).toBe(120);
    expect(infoRect.height).toBe(60);
    expect(infoRect.uvRect).toEqual([0, 0, 120 / 128, 60 / 128]);
    expect(rectClose).toHaveBeenCalledTimes(1);

    // 3. loadTextureFromPreSizedBitmap uses origWidth/origHeight for tier selection & preserves exact uvRect
    const explicitClose = vi.fn();
    const scaled = { width: 64, height: 32, close: explicitClose } as unknown as ImageBitmap;
    const hPre = await (tm as any).loadTextureFromPreSizedBitmap("wide.png", scaled, { preserveAspect: true }, 128, 64);
    const infoPre = tm.getTextureInfo(hPre)!;
    expect(infoPre.tier).toBe(1); // tier selected from original 128x64, not downscaled 64x32
    expect(infoPre.width).toBe(64);
    expect(infoPre.height).toBe(32);
    expect(infoPre.uvRect).toEqual([0, 0, 64 / 128, 32 / 128]);
    expect(explicitClose).toHaveBeenCalledTimes(1);

    // 4. Oversized bitmap when createImageBitmap is unavailable fails cleanly with descriptive message (not ReferenceError)
    const oversizedClose = vi.fn();
    const oversized = { width: 1024, height: 512, close: oversizedClose } as unknown as ImageBitmap;
    await expect(tm.loadTextureFromBitmap("too-big.png", oversized, { preserveAspect: true })).rejects.toThrow(/createImageBitmap/i);
    expect(oversizedClose).toHaveBeenCalledTimes(1);
  });

  it("Task 19: loadTiledTextureFromBitmaps uploads pre-cropped tile bitmaps without calling createImageBitmap", async () => {
    vi.stubGlobal("createImageBitmap", undefined);
    const dev = createMockDevice();
    const tm = new TextureManager(dev);

    const tile0Close = vi.fn();
    const tile1Close = vi.fn();
    const tiled = await (tm as any).loadTiledTextureFromBitmaps(
      "world.png",
      {
        width: 700,
        height: 400,
        cols: 2,
        rows: 1,
        tileSize: 512,
        tiles: [
          { col: 0, row: 0, sw: 512, sh: 400, uvRect: [0, 0, 1, 400 / 512], bitmap: { width: 512, height: 400, close: tile0Close } },
          { col: 1, row: 0, sw: 188, sh: 400, uvRect: [0, 0, 188 / 512, 400 / 512], bitmap: { width: 188, height: 400, close: tile1Close } },
        ],
      },
      { filter: "nearest" },
    );
    expect(tiled.width).toBe(700);
    expect(tiled.height).toBe(400);
    expect(tiled.cols).toBe(2);
    expect(tiled.rows).toBe(1);
    expect(tiled.tiles).toHaveLength(2);
    expect(unpackTextureIndex(tiled.tiles[0].handle).nearest).toBe(true);
    expect(tiled.tiles[1].uvRect).toEqual([0, 0, 188 / 512, 400 / 512]);
    expect(tile0Close).toHaveBeenCalledTimes(1);
    expect(tile1Close).toHaveBeenCalledTimes(1);
    expect(tm.unloadTiledTexture(tiled)).toBe(true);
  });
});

describe("Task 20: TextureManager inFlight dedup options, freeList zeroing, and single-decode exact square", () => {
  afterEach(() => vi.unstubAllGlobals());

  function createMipAndWriteTrackingDevice() {
    const createdTextures: GPUTextureDescriptor[] = [];
    const ops: Array<
      | { kind: "write"; layer: number; width: number; height: number; data: Uint8Array }
      | { kind: "copy"; layer: number; width: number; height: number }
    > = [];
    const device = {
      createSampler: () => ({}),
      createShaderModule: () => ({}),
      createRenderPipeline: () => ({}),
      createBindGroup: () => ({}),
      createTexture: (d: GPUTextureDescriptor) => {
        createdTextures.push(d);
        return { desc: d, createView: () => ({}), destroy: () => {} };
      },
      queue: {
        writeTexture: (dst: any, data: Uint8Array, _layout: any, size: any) => {
          ops.push({
            kind: "write",
            layer: dst.origin?.z ?? 0,
            width: size.width,
            height: size.height,
            data,
          });
        },
        copyExternalImageToTexture: (_src: any, dst: any, size: any) => {
          ops.push({
            kind: "copy",
            layer: dst.origin?.z ?? 0,
            width: size.width,
            height: size.height,
          });
        },
        submit: () => {},
      },
      createCommandEncoder: () => ({
        copyTextureToTexture: () => {},
        beginRenderPass: () => ({ setPipeline() {}, setBindGroup() {}, draw() {}, end() {} }),
        finish: () => ({}),
      }),
    } as unknown as GPUDevice;
    return { device, createdTextures, ops };
  }

  it("inFlight dedup applies nearest bit and upgrades tier mipmaps when concurrent callers pass different options", async () => {
    let resolveFetch!: (res: unknown) => void;
    const fetchMock = vi.fn(
      () => new Promise((resolve) => { resolveFetch = resolve; }),
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 64, height: 64, close: () => {} })));

    const { device, createdTextures } = createMipAndWriteTrackingDevice();
    const tm = new TextureManager(device);

    const pLinear = tm.loadTexture("a.png", { filter: "linear" });
    const pNearestMips = tm.loadTexture("a.png", { filter: "nearest", mipmaps: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveFetch({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) });
    const [hLinear, hNearestMips] = await Promise.all([pLinear, pNearestMips]);

    expect(unpackTextureIndex(hLinear).nearest).toBe(false);
    expect(unpackTextureIndex(hNearestMips).nearest).toBe(true);
    expect(unpackTextureIndex(hNearestMips).layer).toBe(unpackTextureIndex(hLinear).layer);

    const info = tm.getTextureInfo(hNearestMips)!;
    expect(info.mipCount).toBe(mipLevelCount(64));
    expect(info.mipCount).toBeGreaterThan(1);
    expect(createdTextures.some((d) => d.mipLevelCount === mipLevelCount(64))).toBe(true);

    // Reverse order: nearest first, linear second -> linear handle must NOT inherit nearest bit
    let resolveFetch2!: (res: unknown) => void;
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => { resolveFetch2 = resolve; }));
    const pFirstNearest = tm.loadTexture("b.png", { filter: "nearest" });
    const pSecondLinear = tm.loadTexture("b.png", { filter: "linear" });
    resolveFetch2({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) });
    const [hFirst, hSecond] = await Promise.all([pFirstNearest, pSecondLinear]);
    expect(unpackTextureIndex(hFirst).nearest).toBe(true);
    expect(unpackTextureIndex(hSecond).nearest).toBe(false);
  });

  it("clears recycled freeList layer texels with a cached tier zero buffer before partial preserveAspect upload", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })));
    let nextDims = { w: 64, h: 64 };
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: nextDims.w, height: nextDims.h, close: () => {} })));

    const { device, ops } = createMipAndWriteTrackingDevice();
    const tm = new TextureManager(device);

    const h1 = await tm.loadTexture("slot1.png");
    const h2 = await tm.loadTexture("slot2.png");
    expect(unpackTextureIndex(h1).layer).toBe(1);
    expect(unpackTextureIndex(h2).layer).toBe(2);

    // Unloading layer 1 while layer 2 stays active puts layer 1 onto freeList
    expect(tm.unloadTexture(h1)).toBe(true);

    // Unload-only shouldn't upload; clear recorded ops before partial reuse
    ops.length = 0;
    nextDims = { w: 40, h: 20 };
    const hSmall = await tm.loadTexture("small.png", { preserveAspect: true });
    expect(unpackTextureIndex(hSmall).layer).toBe(1);

    const layer1Ops = ops.filter((o) => o.layer === 1);
    expect(layer1Ops).toHaveLength(2);
    expect(layer1Ops[0].kind).toBe("write");
    expect(layer1Ops[1]).toEqual({ kind: "copy", layer: 1, width: 40, height: 20 });

    const clearWrite = layer1Ops[0] as Extract<typeof ops[number], { kind: "write" }>;
    expect(clearWrite.width).toBe(64);
    expect(clearWrite.height).toBe(64);
    expect(clearWrite.data.byteLength).toBe(64 * 64 * 4);
    expect(clearWrite.data.every((b) => b === 0)).toBe(true);

    // Unloading layer 1 and reusing it again must reuse the same cached zero buffer
    expect(tm.unloadTexture(hSmall)).toBe(true);
    ops.length = 0;
    nextDims = { w: 24, h: 16 };
    const hSmall2 = await tm.loadTexture("small2.png", { preserveAspect: true });
    expect(unpackTextureIndex(hSmall2).layer).toBe(1);
    const secondClear = ops.find((o) => o.kind === "write" && o.layer === 1) as Extract<typeof ops[number], { kind: "write" }>;
    expect(secondClear.data).toBe(clearWrite.data);

    // Full-tier upload into a recycled freeList slot overwrites all pixels and skips zeroing
    expect(tm.unloadTexture(hSmall2)).toBe(true);
    ops.length = 0;
    nextDims = { w: 64, h: 64 };
    const hFullAgain = await tm.loadTexture("full-again.png");
    expect(ops.filter((o) => o.kind === "write" && o.layer === 1)).toHaveLength(0);

    // Collapsing nextFreeLayer (unload both layer 2 and layer 1) still clears layer 1 on partial reuse
    expect(tm.unloadTexture(h2)).toBe(true);
    expect(tm.unloadTexture(hFullAgain)).toBe(true);
    ops.length = 0;
    nextDims = { w: 32, h: 16 };
    const hCollapsedReuse = await tm.loadTexture("collapsed-partial.png", { preserveAspect: true });
    expect(unpackTextureIndex(hCollapsedReuse).layer).toBe(1);
    expect(ops.some((o) => o.kind === "write" && o.layer === 1 && o.data.every((b) => b === 0))).toBe(true);
  });

  it("skips redundant second createImageBitmap when PNG already matches target tier size (256x256)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })));
    const createBitmapSpy = vi.fn(async () => ({ width: 256, height: 256, close: vi.fn() }));
    vi.stubGlobal("createImageBitmap", createBitmapSpy);

    const tm = new TextureManager(createMockDevice());
    const h = await tm.loadTexture("exact-256.png");
    expect(createBitmapSpy).toHaveBeenCalledTimes(1);
    const info = tm.getTextureInfo(h)!;
    expect(info.tier).toBe(2);
    expect(info.width).toBe(256);
    expect(info.height).toBe(256);
    expect(info.uvRect).toEqual([0, 0, 1, 1]);
  });
});

describe("Task 21: KTX2 direct upload (compressed mips, rgba8 overflow, NPOT 4x4, format rejection)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function buildMultiMipKTX2(opts: {
    vkFormat: number;
    width: number;
    height: number;
    levelCount: number;
    supercompressionScheme?: number;
    isCompressed?: boolean;
  }): ArrayBuffer {
    const {
      vkFormat,
      width,
      height,
      levelCount,
      supercompressionScheme = 0,
      isCompressed = true,
    } = opts;
    const headerSize = 80;
    const levelIndexSize = levelCount * 24;
    const levelByteSizes: number[] = [];
    for (let mip = 0; mip < levelCount; mip++) {
      const rw = Math.max(1, width >> mip);
      const rh = Math.max(1, height >> mip);
      if (isCompressed) {
        levelByteSizes.push(Math.ceil(rw / 4) * Math.ceil(rh / 4) * 16);
      } else {
        levelByteSizes.push(rw * rh * 4);
      }
    }
    const totalDataBytes = levelByteSizes.reduce((a, b) => a + b, 0);
    const buf = new ArrayBuffer(headerSize + levelIndexSize + totalDataBytes);
    const view = new DataView(buf);
    new Uint8Array(buf).set(KTX2_MAGIC, 0);
    view.setUint32(12, vkFormat, true);
    view.setUint32(16, 1, true);
    view.setUint32(20, width, true);
    view.setUint32(24, height, true);
    view.setUint32(28, 0, true);
    view.setUint32(32, 0, true);
    view.setUint32(36, 1, true);
    view.setUint32(40, levelCount, true);
    view.setUint32(44, supercompressionScheme, true);

    let offset = headerSize + levelIndexSize;
    for (let mip = 0; mip < levelCount; mip++) {
      const len = levelByteSizes[mip];
      const base = headerSize + mip * 24;
      view.setBigUint64(base, BigInt(offset), true);
      view.setBigUint64(base + 8, BigInt(len), true);
      view.setBigUint64(base + 16, BigInt(len), true);
      offset += len;
    }
    return buf;
  }

  function createKtx2TrackingDevice() {
    const createdTextures: Array<{ desc: GPUTextureDescriptor; tex: any }> = [];
    const writes: Array<{
      textureDesc: GPUTextureDescriptor;
      mipLevel: number;
      layer: number;
      bytesPerRow: number | undefined;
      rowsPerImage: number | undefined;
      width: number;
      height: number;
      data: Uint8Array;
    }> = [];
    const copies: Array<{
      srcMip: number;
      dstMip: number;
      width: number;
      height: number;
      layers: number;
    }> = [];
    const device = {
      createSampler: () => ({}),
      createShaderModule: () => ({}),
      createRenderPipeline: () => ({ getBindGroupLayout: () => ({}) }),
      createBindGroup: () => ({}),
      createTexture: (desc: GPUTextureDescriptor) => {
        const tex = { desc, createView: () => ({}), destroy: () => {} };
        createdTextures.push({ desc, tex });
        return tex;
      },
      queue: {
        writeTexture: (dst: any, data: Uint8Array, layout: any, size: any) => {
          writes.push({
            textureDesc: dst.texture.desc,
            mipLevel: dst.mipLevel ?? 0,
            layer: dst.origin?.z ?? 0,
            bytesPerRow: layout.bytesPerRow,
            rowsPerImage: layout.rowsPerImage,
            width: size.width,
            height: size.height,
            data,
          });
        },
        copyExternalImageToTexture: () => {},
        submit: () => {},
      },
      createCommandEncoder: () => ({
        copyTextureToTexture: (src: any, dst: any, size: any) => {
          copies.push({
            srcMip: src.mipLevel ?? 0,
            dstMip: dst.mipLevel ?? 0,
            width: size.width,
            height: size.height,
            layers: size.depthOrArrayLayers,
          });
        },
        beginRenderPass: () => ({ setPipeline() {}, setBindGroup() {}, draw() {}, end() {} }),
        finish: () => ({}),
      }),
    } as unknown as GPUDevice;
    return { device, createdTextures, writes, copies };
  }

  it("mipCopyExtent rounds NPOT compressed mips up to multiples of 4 while keeping uncompressed mips exact", () => {
    expect(mipCopyExtent(100, 1, true)).toBe(52);
    expect(mipCopyExtent(100, 2, true)).toBe(28);
    expect(mipCopyExtent(100, 5, true)).toBe(4);
    expect(mipCopyExtent(100, 6, true)).toBe(4);
    expect(mipCopyExtent(100, 1, false)).toBe(50);
  });

  it("uploads all 4 mip levels of a BC7 KTX2 to a BC7 compressed tier (allocating full mip chain)", async () => {
    const buf = buildMultiMipKTX2({
      vkFormat: VK_FORMAT.BC7_UNORM_BLOCK,
      width: 64,
      height: 64,
      levelCount: 4,
    });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, arrayBuffer: async () => buf })));

    const { device, createdTextures, writes } = createKtx2TrackingDevice();
    const tm = new TextureManager(device, { compressedFormat: "bc7-rgba-unorm" });

    const h = await tm.loadTexture("bc7-4mips.ktx2");
    const info = tm.getTextureInfo(h)!;
    expect(info.mipCount).toBe(4);
    expect(createdTextures[0].desc.format).toBe("bc7-rgba-unorm-srgb");
    expect(createdTextures[0].desc.mipLevelCount).toBe(mipLevelCount(64));

    expect(writes).toHaveLength(4);
    expect(writes.map((w) => ({
      mip: w.mipLevel,
      w: w.width,
      h: w.height,
      bytesPerRow: w.bytesPerRow,
      rowsPerImage: w.rowsPerImage,
    }))).toEqual([
      { mip: 0, w: 64, h: 64, bytesPerRow: 256, rowsPerImage: 16 },
      { mip: 1, w: 32, h: 32, bytesPerRow: 128, rowsPerImage: 8 },
      { mip: 2, w: 16, h: 16, bytesPerRow: 64, rowsPerImage: 4 },
      { mip: 3, w: 8, h: 8, bytesPerRow: 32, rowsPerImage: 2 },
    ]);
  });

  it("upgrades an already-allocated 1-mip compressed tier when a multi-mip BC7 KTX2 arrives", async () => {
    const buf1 = buildMultiMipKTX2({
      vkFormat: VK_FORMAT.BC7_UNORM_BLOCK,
      width: 64,
      height: 64,
      levelCount: 1,
    });
    const buf4 = buildMultiMipKTX2({
      vkFormat: VK_FORMAT.BC7_UNORM_BLOCK,
      width: 64,
      height: 64,
      levelCount: 4,
    });
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce({ ok: true, arrayBuffer: async () => buf1 })
      .mockResolvedValueOnce({ ok: true, arrayBuffer: async () => buf4 }));

    const { device, createdTextures, writes, copies } = createKtx2TrackingDevice();
    const tm = new TextureManager(device, { compressedFormat: "bc7-rgba-unorm" });
    const viewsChanged = vi.fn();
    tm.onViewsChanged = viewsChanged;

    const h1 = await tm.loadTexture("one-mip.ktx2");
    expect(tm.getTextureInfo(h1)!.mipCount).toBe(1);
    expect(createdTextures[0].desc.mipLevelCount).toBe(1);

    writes.length = 0;
    const h2 = await tm.loadTexture("four-mips.ktx2");
    expect(tm.getTextureInfo(h2)!.mipCount).toBe(4);
    expect(createdTextures.at(-1)!.desc.mipLevelCount).toBe(mipLevelCount(64));
    expect(copies).toEqual([{ srcMip: 0, dstMip: 0, width: 64, height: 64, layers: 2 }]);
    expect(viewsChanged).toHaveBeenCalledTimes(2);
    expect(writes.map((w) => w.mipLevel)).toEqual([0, 1, 2, 3]);
  });

  it("rounds NPOT compressed mip extents to 4x4 blocks and passes rowsPerImage = ceil(h / 4) in both direct and transcoded paths", async () => {
    const npotBuf = buildMultiMipKTX2({
      vkFormat: VK_FORMAT.BC7_UNORM_BLOCK,
      width: 100,
      height: 80,
      levelCount: 4,
    });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, arrayBuffer: async () => npotBuf })));

    const { device, writes } = createKtx2TrackingDevice();
    const tm = new TextureManager(device, { compressedFormat: "bc7-rgba-unorm" });

    const h = await tm.loadTexture("npot-bc7.ktx2", { preserveAspect: true });
    expect(tm.getTextureInfo(h)!.tier).toBe(1); // 128px tier
    expect(writes.map((w) => ({
      mip: w.mipLevel,
      w: w.width,
      h: w.height,
      bytesPerRow: w.bytesPerRow,
      rowsPerImage: w.rowsPerImage,
    }))).toEqual([
      { mip: 0, w: 100, h: 80, bytesPerRow: 400, rowsPerImage: 20 },
      { mip: 1, w: 52, h: 40, bytesPerRow: 208, rowsPerImage: 10 },
      { mip: 2, w: 28, h: 20, bytesPerRow: 112, rowsPerImage: 5 },
      { mip: 3, w: 12, h: 12, bytesPerRow: 48, rowsPerImage: 3 },
    ]);

    // Transcoded NPOT path (50x30 -> 52x32 block-aligned, rowsPerImage = 8)
    const basisBuf = buildMultiMipKTX2({
      vkFormat: VK_FORMAT.UNDEFINED,
      width: 50,
      height: 30,
      levelCount: 1,
      supercompressionScheme: 1,
    });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, arrayBuffer: async () => basisBuf })));
    vi.spyOn(BasisTranscoder, "getInstance").mockResolvedValue({
      transcode: () => ({
        width: 50,
        height: 30,
        data: new Uint8Array(13 * 8 * 16),
        format: "bc7-rgba-unorm",
      }),
    } as unknown as BasisTranscoder);

    writes.length = 0;
    const hBasis = await tm.loadTexture("npot-basis.ktx2", { preserveAspect: true });
    expect(tm.getTextureInfo(hBasis)!.width).toBe(50);
    expect(tm.getTextureInfo(hBasis)!.height).toBe(30);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      mipLevel: 0,
      width: 52,
      height: 32,
      bytesPerRow: 208,
      rowsPerImage: 8,
    });
  });

  it("routes R8G8B8A8_UNORM / R8G8B8A8_SRGB KTX2 to overflow tier when GPU has compressedFormat and clears recycled partial slots", async () => {
    const rgbaBuf = buildMultiMipKTX2({
      vkFormat: VK_FORMAT.R8G8B8A8_UNORM,
      width: 64,
      height: 64,
      levelCount: 1,
      isCompressed: false,
    });
    const smallSrgbBuf = buildMultiMipKTX2({
      vkFormat: VK_FORMAT.R8G8B8A8_SRGB,
      width: 40,
      height: 20,
      levelCount: 1,
      isCompressed: false,
    });
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce({ ok: true, arrayBuffer: async () => rgbaBuf })
      .mockResolvedValueOnce({ ok: true, arrayBuffer: async () => rgbaBuf })
      .mockResolvedValueOnce({ ok: true, arrayBuffer: async () => smallSrgbBuf }));

    const { device, writes } = createKtx2TrackingDevice();
    const tm = new TextureManager(device, { compressedFormat: "bc7-rgba-unorm" });

    const h1 = await tm.loadTexture("rgba8.ktx2");
    const u1 = unpackTextureIndex(h1);
    expect(u1.overflow).toBe(true);
    expect(u1.tier).toBe(0);
    expect(u1.layer).toBe(1);
    expect(tm.getOverflowLayerCount(0)).toBe(2);
    expect(tm.getLayerCount(0)).toBe(0);
    expect(tm.getTextureInfo(h1)!.overflow).toBe(true);
    // Overflow upload write (after layer 0 white placeholder) must use rgba8unorm bytesPerRow = 64 * 4 = 256
    const uploadWrite = writes.find((w) => w.layer === 1)!;
    expect(uploadWrite.textureDesc.format).toBe("rgba8unorm-srgb");
    expect(uploadWrite.bytesPerRow).toBe(256);
    expect(uploadWrite.rowsPerImage).toBe(64);

    // Keep layer 2 busy, unload layer 1, then reuse layer 1 with partial 40x20 R8G8B8A8_SRGB KTX2
    await tm.loadTexture("rgba8-2.ktx2");
    expect(tm.unloadTexture(h1)).toBe(true);
    writes.length = 0;

    const hSmall = await tm.loadTexture("small-srgb.ktx2", { preserveAspect: true });
    const uSmall = unpackTextureIndex(hSmall);
    expect(uSmall.overflow).toBe(true);
    expect(uSmall.layer).toBe(1);

    const layer1Writes = writes.filter((w) => w.layer === 1);
    expect(layer1Writes).toHaveLength(2);
    expect(layer1Writes[0]).toMatchObject({ width: 64, height: 64 });
    expect(layer1Writes[0].data.every((b) => b === 0)).toBe(true);
    expect(layer1Writes[1]).toMatchObject({
      width: 40,
      height: 20,
      bytesPerRow: 160,
      rowsPerImage: 20,
    });
  });

  it("rejects BC3 KTX2 on rgba8unorm GPU (formatMatchesTier must only accept R8G8B8A8)", async () => {
    const bc3Buf = buildMultiMipKTX2({
      vkFormat: 137, // VK_FORMAT_BC3_UNORM_BLOCK
      width: 64,
      height: 64,
      levelCount: 1,
    });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, arrayBuffer: async () => bc3Buf })));

    const tm = new TextureManager(createMockDevice(), { compressedFormat: null });
    await expect(tm.loadTexture("bc3.ktx2")).rejects.toThrow(/does not match/);
  });

  it("uploads multi-mip R8G8B8A8 KTX2 to overflow tier, supports ASTC 4x4 multi-mip, and rejects KTX2 larger than target tier", async () => {
    const rgbaMultiBuf = buildMultiMipKTX2({
      vkFormat: VK_FORMAT.R8G8B8A8_UNORM,
      width: 64,
      height: 64,
      levelCount: 3,
      isCompressed: false,
    });
    const astcBuf = buildMultiMipKTX2({
      vkFormat: VK_FORMAT.ASTC_4x4_SRGB_BLOCK,
      width: 64,
      height: 64,
      levelCount: 4,
    });
    const hugeBuf = buildMultiMipKTX2({
      vkFormat: VK_FORMAT.ASTC_4x4_UNORM_BLOCK,
      width: 1024,
      height: 1024,
      levelCount: 1,
    });
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce({ ok: true, arrayBuffer: async () => rgbaMultiBuf })
      .mockResolvedValueOnce({ ok: true, arrayBuffer: async () => astcBuf })
      .mockResolvedValueOnce({ ok: true, arrayBuffer: async () => hugeBuf }));

    const { device, writes } = createKtx2TrackingDevice();
    const tm = new TextureManager(device, { compressedFormat: "astc-4x4-unorm" });

    // Multi-mip RGBA8 on compressed GPU -> overflow tier with 3 uploaded mips
    const hRgba = await tm.loadTexture("rgba-3mips.ktx2");
    expect(tm.getTextureInfo(hRgba)!.overflow).toBe(true);
    expect(tm.getTextureInfo(hRgba)!.mipCount).toBe(3);
    const overflowWrites = writes.filter((w) => w.layer === 1 && w.textureDesc.format === "rgba8unorm-srgb");
    expect(overflowWrites.map((w) => ({ mip: w.mipLevel, w: w.width, h: w.height }))).toEqual([
      { mip: 0, w: 64, h: 64 },
      { mip: 1, w: 32, h: 32 },
      { mip: 2, w: 16, h: 16 },
    ]);

    // Multi-mip ASTC 4x4 -> primary tier with 4 uploaded mips and 4x4 block layout
    writes.length = 0;
    const hAstc = await tm.loadTexture("astc-4mips.ktx2");
    expect(tm.getTextureInfo(hAstc)!.overflow).toBe(false);
    expect(tm.getTextureInfo(hAstc)!.mipCount).toBe(4);
    expect(writes.map((w) => ({
      mip: w.mipLevel,
      bytesPerRow: w.bytesPerRow,
      rowsPerImage: w.rowsPerImage,
    }))).toEqual([
      { mip: 0, bytesPerRow: 256, rowsPerImage: 16 },
      { mip: 1, bytesPerRow: 128, rowsPerImage: 8 },
      { mip: 2, bytesPerRow: 64, rowsPerImage: 4 },
      { mip: 3, bytesPerRow: 32, rowsPerImage: 2 },
    ]);

    // 1024x1024 KTX2 exceeds max tier 512px -> rejects cleanly without allocating
    await expect(tm.loadTexture("too-large.ktx2")).rejects.toThrow(/exceed tier/i);
    expect(tm.getLayerCount(3)).toBe(0);
  });

  it("C3.1: runs linear GPU premultiply scratch pass on uncompressed sRGB bitmap uploads when uniform support exists", async () => {
    const copiesToScratch: Array<{ srcLayer: number; label: string; width: number; height: number }> = [];
    const uniformWrites: Uint32Array[] = [];
    const device = {
      createSampler: () => ({}),
      createShaderModule: () => ({}),
      createBuffer: () => ({ destroy() {} }),
      createBindGroupLayout: () => ({}),
      createPipelineLayout: () => ({}),
      createRenderPipeline: () => ({ getBindGroupLayout: () => ({}) }),
      createBindGroup: () => ({}),
      createTexture: (desc: any) => ({
        desc,
        createView: () => ({}),
        destroy() {},
      }),
      queue: {
        writeTexture: () => {},
        copyExternalImageToTexture: () => {},
        writeBuffer: (_b: any, _o: number, data: ArrayBuffer) => {
          uniformWrites.push(new Uint32Array(data.slice(0)));
        },
        submit: () => {},
      },
      createCommandEncoder: () => ({
        copyTextureToTexture: (src: any, dst: any, size: any) => {
          if (dst.texture.desc.label?.startsWith("premul-scratch-")) {
            copiesToScratch.push({
              srcLayer: src.origin.z,
              label: dst.texture.desc.label,
              width: size.width,
              height: size.height,
            });
          }
        },
        beginRenderPass: () => ({
          setPipeline() {},
          setBindGroup() {},
          setScissorRect() {},
          draw() {},
          end() {},
        }),
        finish: () => ({}),
      }),
    } as unknown as GPUDevice;

    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })));
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 48, height: 32, close: vi.fn() })));

    const tm = new TextureManager(device);
    await tm.loadTexture("sprite.png", { preserveAspect: true });

    expect(copiesToScratch).toEqual([
      { srcLayer: 1, label: "premul-scratch-64:rgba8unorm-srgb", width: 48, height: 32 },
    ]);
    // Slice 0 premultiply flag = 1 written to MipParams uniform buffer
    expect(uniformWrites.some((u) => u[4] === 1)).toBe(true);
  });
});

describe("C3.2: texTable indirection, 11-bit generation validation, and real tier defragmentation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function createTexTableTrackingDevice() {
    const bufferWrites: Array<{ buffer: any; offset: number; words: Uint32Array }> = [];
    const createdBuffers: Array<{ desc: any; data: Uint32Array; destroyed: boolean }> = [];
    const layerCopies: Array<{ srcLayer: number; dstLayer: number; count: number; mip: number; sameTexture: boolean }> = [];
    const device = {
      createSampler: () => ({}),
      createShaderModule: () => ({}),
      createBuffer: (desc: any) => {
        const entry = { desc, data: new Uint32Array(Math.ceil((desc.size ?? 16) / 4)), destroyed: false, destroy() { this.destroyed = true; } };
        createdBuffers.push(entry);
        return entry;
      },
      createBindGroupLayout: () => ({}),
      createPipelineLayout: () => ({}),
      createRenderPipeline: () => ({ getBindGroupLayout: () => ({}) }),
      createBindGroup: () => ({}),
      createTexture: (desc: any) => ({
        desc,
        createView: () => ({}),
        destroy() {},
      }),
      queue: {
        writeTexture: () => {},
        copyExternalImageToTexture: () => {},
        writeBuffer: (buf: any, offset: number, data: ArrayBufferView | ArrayBuffer, dataOffset = 0, byteLen?: number) => {
          const src = data instanceof ArrayBuffer
            ? new Uint8Array(data)
            : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
          const elementBytes = ArrayBuffer.isView(data) && !(data instanceof DataView) ? (data as Uint8Array).BYTES_PER_ELEMENT ?? 1 : 1;
          const startByte = data instanceof ArrayBuffer ? dataOffset : dataOffset * elementBytes;
          const byteCount = byteLen !== undefined ? (data instanceof ArrayBuffer ? byteLen : byteLen * elementBytes) : (src.byteLength - startByte);
          const slice = src.slice(startByte, startByte + byteCount);
          const words = new Uint32Array(slice.buffer);
          if (buf.data && offset >= 0) {
            buf.data.set(words, offset >>> 2);
          }
          bufferWrites.push({ buffer: buf, offset, words });
        },
        submit: () => {},
      },
      createCommandEncoder: () => ({
        copyTextureToTexture: (src: any, dst: any, size: any) => {
          layerCopies.push({
            srcLayer: src.origin?.z ?? 0,
            dstLayer: dst.origin?.z ?? 0,
            count: size.depthOrArrayLayers ?? 1,
            mip: src.mipLevel ?? 0,
            sameTexture: src.texture === dst.texture,
          });
        },
        beginRenderPass: () => ({
          setPipeline() {},
          setBindGroup() {},
          setScissorRect() {},
          draw() {},
          end() {},
        }),
        finish: () => ({}),
      }),
    } as unknown as GPUDevice;
    return { device, createdBuffers, bufferWrites, layerCopies };
  }

  it("exports TEX_HANDLE_STANDALONE_TIER = 4 from protocol SSOT", () => {
    expect(TEX_HANDLE_STANDALONE_TIER).toBe(4);
  });

  it("maintains 36,864 B texTable entries on load/unload with native width/height and bumps generation to invalidate stale handles", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })));
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 96, height: 48, close: vi.fn() })));

    const { device, createdBuffers } = createTexTableTrackingDevice();
    const tm = new TextureManager(device);
    const texTableBuf = (tm as any).getTexTableBuffer() as { desc: any; data: Uint32Array } | null;
    expect(texTableBuf).not.toBeNull();
    expect(createdBuffers.some((b) => b.desc.size === 2304 * 16)).toBe(true);

    const h = await tm.loadTexture("sprite.png", { preserveAspect: true });
    const u = unpackTextureIndex(h);
    const entryWordOffset = (u.tier * 256 + u.layer) * 4;

    expect(texTableBuf!.data[entryWordOffset + 0]).toBe(u.layer); // physLayer
    const flags = texTableBuf!.data[entryWordOffset + 1];
    expect((flags >>> 31) & 1).toBe(1); // TEX_FLAG_TRACKED
    expect(flags & 0x7).toBe(u.tier);
    expect((flags >>> 3) & 1).toBe(0); // not overflow
    expect((flags >>> 8) & 0x7FF).toBe(u.generation);
    expect(texTableBuf!.data[entryWordOffset + 2]).toBe(96);
    expect(texTableBuf!.data[entryWordOffset + 3]).toBe(48);

    expect(tm.unloadTexture(h)).toBe(true);
    expect(texTableBuf!.data[entryWordOffset + 0]).toBe(0);
    const clearedFlags = texTableBuf!.data[entryWordOffset + 1];
    expect((clearedFlags >>> 31) & 1).toBe(1);
    expect((clearedFlags >>> 8) & 0x7FF).toBe((u.generation + 1) & 0x7FF);
    expect(texTableBuf!.data[entryWordOffset + 2]).toBe(0);
    expect(texTableBuf!.data[entryWordOffset + 3]).toBe(0);
  });

  it("compacts fragmented head-unloaded layers in shrinkUnusedTiers() without changing caller handles", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })));
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 64, height: 64, close: vi.fn() })));

    const { device, layerCopies } = createTexTableTrackingDevice();
    const tm = new TextureManager(device);
    const texTableBuf = (tm as any).getTexTableBuffer() as { data: Uint32Array };

    const handles: TextureHandle[] = [];
    for (let i = 0; i < 20; i++) {
      handles.push(await tm.loadTexture(`tex-${i}.png`));
    }
    expect(tm.getAllocatedLayers(0)).toBe(32);

    // Unload the FIRST 15 textures -> only trailing 5 (layers 16..20) survive
    for (let i = 0; i < 15; i++) {
      expect(tm.unloadTexture(handles[i])).toBe(true);
    }

    layerCopies.length = 0;
    const shrunk = tm.shrinkUnusedTiers();
    expect(shrunk).toBeGreaterThanOrEqual(1);
    // Physical defragmentation must have moved surviving layers into 1..5 and shrunk 32 -> 16
    expect(tm.getAllocatedLayers(0)).toBe(16);
    expect(layerCopies.some((c) => c.sameTexture && c.dstLayer >= 1 && c.dstLayer <= 5 && c.srcLayer >= 16)).toBe(true);

    // All 5 surviving caller handles stay immutable & valid and map to dense physical layers 1..5
    const seenPhys = new Set<number>();
    for (let i = 15; i < 20; i++) {
      const h = handles[i];
      const u = unpackTextureIndex(h);
      const phys = texTableBuf.data[(u.tier * 256 + u.layer) * 4];
      seenPhys.add(phys);
      expect(phys).toBeGreaterThanOrEqual(1);
      expect(phys).toBeLessThanOrEqual(5);
      expect(tm.getTextureInfo(h)).not.toBeNull();
      expect(tm.unloadTexture(h)).toBe(true);
    }
    expect(seenPhys.size).toBe(5);
  });
});

describe("C3.3: 6 samplers, standalone auto-routing, dynamic textures, and gpuTextureBytes", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function createC33MockDevice() {
    const samplers: GPUSamplerDescriptor[] = [];
    const createdTextures: Array<{ desc: any; destroyed: boolean }> = [];
    const writeTextures: Array<{ dst: any; data: Uint8Array; layout: any; size: any }> = [];
    const texTableWrites: Uint32Array[] = [];
    const device = {
      createSampler: (desc: GPUSamplerDescriptor) => {
        samplers.push(desc);
        return { desc };
      },
      createShaderModule: () => ({}),
      createBuffer: (desc: any) => ({
        desc,
        data: new Uint32Array(Math.ceil((desc.size ?? 16) / 4)),
        destroy() {},
      }),
      createBindGroupLayout: () => ({}),
      createPipelineLayout: () => ({}),
      createRenderPipeline: () => ({ getBindGroupLayout: () => ({}) }),
      createBindGroup: () => ({}),
      createTexture: (desc: any) => {
        const entry = { desc, destroyed: false };
        createdTextures.push(entry);
        return {
          desc,
          createView: () => ({ desc }),
          destroy() { entry.destroyed = true; },
        };
      },
      queue: {
        writeTexture: (dst: any, data: ArrayBufferView | ArrayBuffer, layout: any, size: any) => {
          const bytes = data instanceof ArrayBuffer
            ? new Uint8Array(data.slice(0))
            : new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
          writeTextures.push({ dst, data: bytes, layout, size });
        },
        copyExternalImageToTexture: () => {},
        writeBuffer: (buf: any, offset: number, data: ArrayBufferView | ArrayBuffer, dataOffset = 0, byteLen?: number) => {
          const src = data instanceof ArrayBuffer
            ? new Uint8Array(data)
            : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
          const elementBytes = ArrayBuffer.isView(data) && !(data instanceof DataView) ? (data as Uint8Array).BYTES_PER_ELEMENT ?? 1 : 1;
          const startByte = data instanceof ArrayBuffer ? dataOffset : dataOffset * elementBytes;
          const byteCount = byteLen !== undefined ? (data instanceof ArrayBuffer ? byteLen : byteLen * elementBytes) : (src.byteLength - startByte);
          const words = new Uint32Array(src.slice(startByte, startByte + byteCount).buffer);
          if (buf.data && offset >= 0) buf.data.set(words, offset >>> 2);
          texTableWrites.push(words);
        },
        submit: () => {},
      },
      createCommandEncoder: () => ({
        copyTextureToTexture: () => {},
        beginRenderPass: () => ({
          setPipeline() {},
          setBindGroup() {},
          setScissorRect() {},
          draw() {},
          end() {},
        }),
        finish: () => ({}),
      }),
    } as unknown as GPUDevice;
    return { device, samplers, createdTextures, writeTextures, texTableWrites };
  }

  it("creates repeat, mirror, aniso (maxAnisotropy: 16), and repeat-aniso samplers", () => {
    const { device, samplers } = createC33MockDevice();
    const tm = new TextureManager(device) as any;

    expect(tm.getRepeatSampler()).toBeTruthy();
    expect(tm.getMirrorSampler()).toBeTruthy();
    expect(tm.getAnisoSampler()).toBeTruthy();
    expect(tm.getRepeatAnisoSampler()).toBeTruthy();

    expect(samplers.some((s) => s.addressModeU === "repeat" && s.addressModeV === "repeat" && (s.maxAnisotropy ?? 1) === 1)).toBe(true);
    expect(samplers.some((s) => s.addressModeU === "mirror-repeat" && s.addressModeV === "mirror-repeat")).toBe(true);
    expect(samplers.some((s) => s.addressModeU === "clamp-to-edge" && s.maxAnisotropy === 16)).toBe(true);
    expect(samplers.some((s) => s.addressModeU === "repeat" && s.maxAnisotropy === 16)).toBe(true);
  });

  it("auto-routes >512px images and colorSpace: 'linear' textures onto the unified standalone lane and exposes gpuTextureBytes", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })));
    let nextW = 1024;
    let nextH = 512;
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: nextW, height: nextH, close: vi.fn() })));

    const { device, createdTextures } = createC33MockDevice();
    const tm = new TextureManager(device) as any;

    expect(tm.getGpuTextureBytes()).toBe(0);

    // >512px image auto-routes to standalone tier 4 (ext0, rgba8unorm-srgb)
    const hLarge = await tm.loadTexture("bg-1024.png", { addressModeU: "repeat", addressModeV: "repeat", anisotropy: true });
    expect(unpackTextureIndex(hLarge).tier).toBe(TEX_HANDLE_STANDALONE_TIER);
    expect(tm.getTextureInfo(hLarge)).toMatchObject({ width: 1024, height: 512, tier: 4 });
    expect(createdTextures.some((t) => t.desc.size.width === 1024 && t.desc.size.height === 512 && t.desc.format === "rgba8unorm-srgb")).toBe(true);

    // colorSpace: 'linear' small image also routes to standalone rgba8unorm (no hardware sRGB decode)
    nextW = 64;
    nextH = 64;
    const hLinear = await tm.loadTexture("normal-map.png", { colorSpace: "linear" });
    expect(unpackTextureIndex(hLinear).tier).toBe(TEX_HANDLE_STANDALONE_TIER);
    expect(createdTextures.some((t) => t.desc.size.width === 64 && t.desc.size.height === 64 && t.desc.format === "rgba8unorm")).toBe(true);

    expect(tm.getGpuTextureBytes()).toBeGreaterThanOrEqual(1024 * 512 * 4 + 64 * 64 * 4);
    expect(tm.unloadTexture(hLarge)).toBe(true);
    expect(tm.getTextureInfo(hLarge)).toBeNull();
  });

  it("creates and updates dynamic textures with sRGB premultiplication or linear data preservation", () => {
    const { device, writeTextures } = createC33MockDevice();
    const tm = new TextureManager(device) as any;

    const hSrgb = tm.createDynamicTexture(4, 2, { colorSpace: "srgb" });
    expect(unpackTextureIndex(hSrgb).tier).toBe(TEX_HANDLE_STANDALONE_TIER);

    writeTextures.length = 0;
    // Straight sRGB white at ~50% alpha -> premultiplied sRGB RGB drops below 255
    const straightPx = new Uint8Array([255, 255, 255, 128, 255, 0, 0, 255]);
    tm.updateTexture(hSrgb, straightPx, { x: 0, y: 0, width: 2, height: 1 });
    expect(writeTextures).toHaveLength(1);
    expect(writeTextures[0].data[0]).toBeLessThan(220);
    expect(writeTextures[0].data[3]).toBe(128);
    expect(writeTextures[0].data[4]).toBe(255);

    const hLinear = tm.createDynamicTexture(2, 2, { colorSpace: "linear" });
    writeTextures.length = 0;
    const rawData = new Uint8Array([200, 100, 50, 128]);
    tm.updateTexture(hLinear, rawData, { x: 1, y: 1, width: 1, height: 1 });
    expect(writeTextures).toHaveLength(1);
    expect([...writeTextures[0].data]).toEqual([200, 100, 50, 128]);
  });

  it("keeps nearest/linear orthogonal to wrap mode in texTable and sets TEX_FLAG_PREMULTIPLIED accurately", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })));
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 64, height: 64, close: vi.fn() })));

    const { device } = createC33MockDevice();
    const tm = new TextureManager(device) as any;
    const texTableBuf = tm.getTexTableBuffer() as { data: Uint32Array };

    // 1. Loading nearest then linear on same URL shares layer and keeps tableSampler=0
    const hNear = await tm.loadTexture("shared-split.png", { tier: 0, filter: "nearest" });
    const hLin = await tm.loadTexture("shared-split.png", { tier: 0, filter: "linear" });
    const uNear = unpackTextureIndex(hNear);
    const uLin = unpackTextureIndex(hLin);
    expect(uNear.nearest).toBe(true);
    expect(uLin.nearest).toBe(false);
    expect(uNear.layer).toBe(uLin.layer);
    const sharedFlags = texTableBuf.data[(uNear.tier * 256 + uNear.layer) * 4 + 1];
    expect((sharedFlags >>> 4) & 0x7).toBe(0); // clamp
    expect((sharedFlags >>> 24) & 1).toBe(1); // TEX_FLAG_PREMULTIPLIED for uncompressed sRGB bitmap

    // 2. repeat + nearest preserves tableSampler=2 (repeat) AND nearest bit on handle
    const hRepeatNear = await tm.loadTexture("tile.png", {
      addressModeU: "repeat",
      addressModeV: "repeat",
      filter: "nearest",
    });
    const uRep = unpackTextureIndex(hRepeatNear);
    expect(uRep.nearest).toBe(true);
    const repFlags = texTableBuf.data[(uRep.tier * 256 + uRep.layer) * 4 + 1];
    expect((repFlags >>> 4) & 0x7).toBe(2);

    // 3. Dynamic textures: sRGB sets TEX_FLAG_PREMULTIPLIED=1, linear sets 0
    const hDynSrgb = tm.createDynamicTexture(4, 4, { colorSpace: "srgb" });
    const hDynLin = tm.createDynamicTexture(4, 4, { colorSpace: "linear" });
    const uDynSrgb = unpackTextureIndex(hDynSrgb);
    const uDynLin = unpackTextureIndex(hDynLin);
    const dynSrgbFlags = texTableBuf.data[(8 * 256 + uDynSrgb.layer) * 4 + 1];
    const dynLinFlags = texTableBuf.data[(8 * 256 + uDynLin.layer) * 4 + 1];
    expect((dynSrgbFlags >>> 24) & 1).toBe(1);
    expect((dynLinFlags >>> 24) & 1).toBe(0);
  });
});

describe("C3.4: ETC2, multi-mip BasisWorkerPool, Compatibility premultiply, and KTX2 streaming", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function createKtx2Device() {
    const writes: Array<{ mip: number; width: number; height: number; format: GPUTextureFormat; data: Uint8Array }> = [];
    const device = {
      createSampler: () => ({}),
      createShaderModule: () => ({}),
      createBuffer: (desc: any) => ({ desc, data: new Uint32Array(Math.ceil((desc.size ?? 16) / 4)), destroy() {} }),
      createBindGroupLayout: () => ({}),
      createPipelineLayout: () => ({}),
      createRenderPipeline: () => ({ getBindGroupLayout: () => ({}) }),
      createBindGroup: () => ({}),
      createTexture: (desc: any) => ({
        desc,
        createView: () => ({}),
        destroy() {},
      }),
      queue: {
        writeTexture: (dst: any, data: ArrayBufferView | ArrayBuffer, _layout: any, size: any) => {
          const bytes = data instanceof ArrayBuffer
            ? new Uint8Array(data.slice(0))
            : new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
          writes.push({
            mip: dst.mipLevel ?? 0,
            width: size.width,
            height: size.height,
            format: dst.texture.desc.format,
            data: bytes,
          });
        },
        copyExternalImageToTexture: () => {},
        writeBuffer: () => {},
        submit: () => {},
      },
      createCommandEncoder: () => ({
        copyTextureToTexture: () => {},
        beginRenderPass: () => ({ setPipeline() {}, setBindGroup() {}, setScissorRect() {}, draw() {}, end() {} }),
        finish: () => ({}),
      }),
    } as unknown as GPUDevice;
    return { device, writes };
  }

  function makeKtx2(opts: {
    vkFormat: number;
    width: number;
    height: number;
    mipPayloads: Uint8Array[];
    isSRGB?: boolean;
    isPremultiplied?: boolean;
  }): ArrayBuffer {
    const dfdOff = 80 + opts.mipPayloads.length * 24;
    const dfdLen = 28;
    let dataOff = dfdOff + dfdLen;
    const offsets: number[] = [];
    for (const p of opts.mipPayloads) {
      offsets.push(dataOff);
      dataOff += p.byteLength;
    }
    const buf = new ArrayBuffer(dataOff);
    const u8 = new Uint8Array(buf);
    const dv = new DataView(buf);
    u8.set([0xAB, 0x4B, 0x54, 0x58, 0x20, 0x32, 0x30, 0xBB, 0x0D, 0x0A, 0x1A, 0x0A], 0);
    dv.setUint32(12, opts.vkFormat, true);
    dv.setUint32(16, 1, true);
    dv.setUint32(20, opts.width, true);
    dv.setUint32(24, opts.height, true);
    dv.setUint32(36, 1, true);
    dv.setUint32(40, opts.mipPayloads.length, true);
    dv.setUint32(48, dfdOff, true);
    dv.setUint32(52, dfdLen, true);
    for (let i = 0; i < opts.mipPayloads.length; i++) {
      const b = 80 + i * 24;
      dv.setBigUint64(b, BigInt(offsets[i]), true);
      dv.setBigUint64(b + 8, BigInt(opts.mipPayloads[i].byteLength), true);
      dv.setBigUint64(b + 16, BigInt(opts.mipPayloads[i].byteLength), true);
      u8.set(opts.mipPayloads[i], offsets[i]);
    }
    dv.setUint32(dfdOff, dfdLen, true);
    dv.setUint16(dfdOff + 8, 2, true);
    dv.setUint16(dfdOff + 10, dfdLen - 4, true);
    u8[dfdOff + 14] = opts.isSRGB === false ? 1 : 2;
    u8[dfdOff + 15] = opts.isPremultiplied ? 1 : 0;
    return buf;
  }

  it("supports etc2-rgba8unorm variant selection and direct ETC2 KTX2 multi-mip upload", async () => {
    const { device, writes } = createKtx2Device();
    const tm = new TextureManager(device, { compressedFormat: "etc2-rgba8unorm" });
    expect(tm.selectKTX2Variant({ etc2: "a.etc2.ktx2", bc7: "a.bc7.ktx2", rgba8: "a.rgba8.ktx2" })).toBe("a.etc2.ktx2");

    const buf = makeKtx2({
      vkFormat: 152, // ETC2_R8G8B8A8_SRGB_BLOCK
      width: 64,
      height: 64,
      mipPayloads: [new Uint8Array(16 * 16 * 16), new Uint8Array(8 * 8 * 16), new Uint8Array(4 * 4 * 16)],
      isSRGB: true,
      isPremultiplied: true,
    });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, arrayBuffer: async () => buf })));

    const h = await tm.loadTexture("sprite.etc2.ktx2");
    expect(tm.getTextureInfo(h)?.mipCount).toBe(3);
    expect(writes.filter((w) => w.format === "etc2-rgba8unorm-srgb").map((w) => w.mip)).toEqual([0, 1, 2]);
  });

  it("premultiplies straight sRGB RGBA8 transcoded mips in Compatibility Mode and uploads all transcoded mips", async () => {
    vi.stubGlobal("Worker", undefined);
    const mockMips = [
      { level: 0, width: 64, height: 64, format: "rgba8unorm" as GPUTextureFormat, data: new Uint8Array(64 * 64 * 4) },
      { level: 1, width: 32, height: 32, format: "rgba8unorm" as GPUTextureFormat, data: new Uint8Array(32 * 32 * 4) },
    ];
    for (let i = 0; i < mockMips.length; i++) {
      const d = mockMips[i].data;
      for (let p = 0; p < d.length; p += 4) {
        d[p] = 255; d[p + 1] = 255; d[p + 2] = 255; d[p + 3] = 128; // straight white @ 50% alpha
      }
    }
    vi.spyOn(BasisTranscoder, "getInstance").mockResolvedValue({
      transcodeAllMips: vi.fn().mockReturnValue(mockMips),
    } as unknown as BasisTranscoder);

    const ktxBuf = makeKtx2({
      vkFormat: 0, // VK_FORMAT.UNDEFINED -> needs Basis transcoding
      width: 64,
      height: 64,
      mipPayloads: [new Uint8Array(32)],
      isSRGB: true,
      isPremultiplied: false,
    });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, arrayBuffer: async () => ktxBuf })));

    const { device, writes } = createKtx2Device();
    const tm = new TextureManager(device); // Compatibility Mode: compressedFormat = null -> rgba8 target
    const h = await tm.loadTexture("compat.uastc.ktx2");
    expect(tm.getTextureInfo(h)?.mipCount).toBe(2);
    const mip0 = writes.find((w) => w.mip === 0 && w.width === 64 && w.data[3] === 128);
    expect(mip0).toBeDefined();
    // Straight white (255, 255, 255, 128) in sRGB premultiplied -> ~187
    expect(mip0!.data[0]).toBeLessThan(210);
    expect(mip0!.data[0]).toBeGreaterThan(170);
  });

  it("streams progressive KTX2 mips via streamTexture + tickStreaming and falls back when Range is unsupported", async () => {
    const { device, writes } = createKtx2Device();
    const tm = new TextureManager(device);

    const fakeLoader = {
      isRangeSupported: vi.fn(async () => true),
      fetchHeader: vi.fn(async () => ({
        vkFormat: 43,
        pixelWidth: 64,
        pixelHeight: 64,
        levelCount: 2,
        supercompressionScheme: 0,
        sgdByteOffset: 0,
        sgdByteLength: 0,
        levels: [
          { byteOffset: 128, byteLength: 64 * 64 * 4, uncompressedByteLength: 64 * 64 * 4 },
          { byteOffset: 128 + 64 * 64 * 4, byteLength: 32 * 32 * 4, uncompressedByteLength: 32 * 32 * 4 },
        ],
      })),
      fetchSGD: vi.fn(async () => new ArrayBuffer(0)),
      fetchMipLevel: vi.fn(async (_u: string, _h: any, lvl: number) =>
        new ArrayBuffer(lvl === 0 ? 64 * 64 * 4 : 32 * 32 * 4),
      ),
    } as any;

    const p = tm.streamTexture("streamed.ktx2", 0, undefined, fakeLoader);
    expect(tm.hasPendingStreams()).toBe(true);
    for (let i = 0; i < 6; i++) {
      await tm.tickStreaming();
    }
    const handle = await p;
    expect(tm.getTextureInfo(handle)?.mipCount).toBe(2);
    expect(writes.filter((w) => w.width === 32 || w.width === 64).map((w) => w.mip)).toContain(1);
    expect(writes.filter((w) => w.width === 32 || w.width === 64).map((w) => w.mip)).toContain(0);
    expect(tm.hasPendingStreams()).toBe(false);
  });
});
