import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { linearToSrgb, premultiplyRgba8Srgb, srgbToLinear } from './color';
import { parseKTX2, VK_FORMAT } from './ktx2-parser';
import { BasisTranscoder } from './basis-transcoder';
import { TextureManager, unpackTextureIndex } from './texture-manager';
import { TEX_HANDLE_STANDALONE_TIER } from './protocol.generated';

(globalThis as Record<string, unknown>).GPUTextureUsage ??= {
  COPY_SRC: 0x01,
  COPY_DST: 0x02,
  TEXTURE_BINDING: 0x04,
  STORAGE_BINDING: 0x08,
  RENDER_ATTACHMENT: 0x10,
};

const FIXTURES_DIR = resolve(__dirname, '../public/textures');

function createIntegrationDevice() {
  const createdTextures: Array<{ desc: any; destroyed: boolean }> = [];
  const writes: Array<{ mip: number; width: number; height: number; format: GPUTextureFormat; data: Uint8Array }> = [];
  const texTableDataRef: { buf?: Uint32Array } = {};

  const device = {
    createSampler: (desc: GPUSamplerDescriptor) => ({ desc }),
    createShaderModule: () => ({}),
    createBuffer: (desc: any) => {
      const data = new Uint32Array(Math.ceil((desc.size ?? 16) / 4));
      if (desc.label === 'tex-table') texTableDataRef.buf = data;
      return { desc, data, destroy() {} };
    },
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createRenderPipeline: () => ({ getBindGroupLayout: () => ({}) }),
    createBindGroup: () => ({}),
    createTexture: (desc: any) => {
      const rec = { desc, destroyed: false };
      createdTextures.push(rec);
      return {
        desc,
        createView: () => ({ desc }),
        destroy() {
          rec.destroyed = true;
        },
      };
    },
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
      writeBuffer: (buf: any, offset: number, data: ArrayBufferView | ArrayBuffer, dataOffset = 0, byteLen?: number) => {
        const src = data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        const elemBytes = ArrayBuffer.isView(data) && !(data instanceof DataView)
          ? (data as Uint8Array).BYTES_PER_ELEMENT ?? 1
          : 1;
        const start = data instanceof ArrayBuffer ? dataOffset : dataOffset * elemBytes;
        const count = byteLen !== undefined ? (data instanceof ArrayBuffer ? byteLen : byteLen * elemBytes) : (src.byteLength - start);
        const words = new Uint32Array(src.slice(start, start + count).buffer);
        if (buf.data && offset >= 0) buf.data.set(words, offset >>> 2);
      },
      submit: () => {},
    },
    createCommandEncoder: () => ({
      copyTextureToTexture: () => {},
      beginRenderPass: () => ({ setPipeline() {}, setBindGroup() {}, setScissorRect() {}, draw() {}, end() {} }),
      finish: () => ({}),
    }),
  } as unknown as GPUDevice;

  return { device, createdTextures, writes, texTableDataRef };
}

describe('C3 Integration: Texture Model 3.0, sRGB/Linear Color & KTX2/Basis', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('C3.1: computes exact IEC 61966-2-1 linear/sRGB transfer and linear premultiplication without dark fringe', () => {
    // Blending 50% white over black in linear space encodes to ~188 sRGB (0.735), not ~128 (0.5)
    expect(linearToSrgb(0.5)).toBeCloseTo(0.7353569, 4);
    expect(srgbToLinear(0.7353569)).toBeCloseTo(0.5, 4);

    // Straight sRGB white (255,255,255) @ ~50% alpha (128) premultiplies through linear 0.5 -> ~188 sRGB
    const straight = new Uint8Array([255, 255, 255, 128, 255, 0, 0, 128]);
    const premul = premultiplyRgba8Srgb(straight);
    expect(premul[0]).toBeGreaterThanOrEqual(185);
    expect(premul[0]).toBeLessThanOrEqual(190);
    expect(premul[3]).toBe(128);
    expect(premul[4]).toBeGreaterThanOrEqual(185);
    expect(premul[4]).toBeLessThanOrEqual(190);
    expect(premul[5]).toBe(0);
  });

  it('C3.2 + C3.3: integrates texTable generation validation, VRAM compaction, >512px standalone, wrap/aniso, dynamic textures, and gpuTextureBytes', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })));
    let nextW = 1024;
    let nextH = 512;
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: nextW, height: nextH, close: vi.fn() })));

    const { device, texTableDataRef } = createIntegrationDevice();
    const tm = new TextureManager(device);

    // >512px auto-routes to Tier 4 with repeat + aniso samplerMode = 5
    const hBg = await tm.loadTexture('world-bg.png', { addressModeU: 'repeat', addressModeV: 'repeat', anisotropy: true });
    const uBg = unpackTextureIndex(hBg);
    expect(uBg.tier).toBe(TEX_HANDLE_STANDALONE_TIER);
    const bgWordOff = (8 * 256 + uBg.layer) * 4;
    expect((texTableDataRef.buf![bgWordOff + 1] >>> 4) & 0x7).toBe(5); // repeat-aniso
    expect(texTableDataRef.buf![bgWordOff + 2]).toBe(1024);
    expect(texTableDataRef.buf![bgWordOff + 3]).toBe(512);

    // Dynamic sRGB texture + VRAM tracking
    const hDyn = tm.createDynamicTexture(8, 8, { colorSpace: 'srgb' });
    tm.updateTexture(hDyn, new Uint8Array(8 * 8 * 4).fill(255));
    expect(tm.getGpuTextureBytes()).toBeGreaterThanOrEqual(1024 * 512 * 4 + 8 * 8 * 4);

    // Tier 0 head-unload + shrinkUnusedTiers keeps surviving handles valid
    nextW = 64;
    nextH = 64;
    const hList: number[] = [];
    for (let i = 0; i < 18; i++) {
      hList.push(await tm.loadTexture(`t0-${i}.png`));
    }
    const stale = hList[0];
    for (let i = 0; i < 14; i++) expect(tm.unloadTexture(hList[i] as any)).toBe(true);
    expect(tm.getTextureInfo(stale as any)).toBeNull();
    expect(tm.shrinkUnusedTiers()).toBeGreaterThanOrEqual(1);
    expect(tm.getAllocatedLayers(0)).toBe(16);
    expect(tm.getTextureInfo(hList[17] as any)).not.toBeNull();

    tm.destroy();
  });

  it('C3.4: decodes real c3-quadrant-{rgba8-srgb,uastc}.ktx2 fixtures on disk with real BasisTranscoder WASM across bc7/astc/etc2/rgba8', async () => {
    const rgbaBuf = readFileSync(resolve(FIXTURES_DIR, 'c3-quadrant-rgba8-srgb.ktx2'));
    const uastcBuf = readFileSync(resolve(FIXTURES_DIR, 'c3-quadrant-uastc.ktx2'));

    const parsedRgba = parseKTX2(rgbaBuf.buffer.slice(rgbaBuf.byteOffset, rgbaBuf.byteOffset + rgbaBuf.byteLength));
    expect(parsedRgba.vkFormat).toBe(VK_FORMAT.R8G8B8A8_SRGB);
    expect(parsedRgba.pixelWidth).toBe(64);
    expect(parsedRgba.pixelHeight).toBe(64);
    expect(parsedRgba.levels).toHaveLength(4);
    expect(parsedRgba.isSRGB).toBe(true);
    expect(parsedRgba.isPremultiplied).toBe(true);
    expect(parsedRgba.orientation).toBe('rd');

    const parsedUastc = parseKTX2(uastcBuf.buffer.slice(uastcBuf.byteOffset, uastcBuf.byteOffset + uastcBuf.byteLength));
    expect(parsedUastc.vkFormat).toBe(VK_FORMAT.UNDEFINED);
    expect(parsedUastc.levels).toHaveLength(4);
    expect(parsedUastc.isSRGB).toBe(true);
    expect(parsedUastc.isPremultiplied).toBe(true);

    const transcoder = await BasisTranscoder.getInstance();
    for (const target of ['bc7', 'astc', 'etc2', 'rgba8'] as const) {
      const mips = transcoder.transcodeAllMips(new Uint8Array(uastcBuf), target);
      expect(mips.map((m) => [m.level, m.width, m.height])).toEqual([
        [0, 64, 64],
        [1, 32, 32],
        [2, 16, 16],
        [3, 8, 8],
      ]);
      if (target === 'rgba8') {
        const mip0 = mips[0].data;
        const px = (x: number, y: number) => [...mip0.slice((y * 64 + x) * 4, (y * 64 + x) * 4 + 4)];
        expect(px(8, 8)).toEqual([255, 0, 0, 255]);     // TL Red
        expect(px(40, 8)).toEqual([0, 255, 0, 255]);    // TR Green
        expect(px(8, 40)).toEqual([0, 0, 255, 255]);    // BL Blue
        expect(px(40, 40)).toEqual([255, 255, 0, 255]); // BR Yellow
      }
    }
  });
});
