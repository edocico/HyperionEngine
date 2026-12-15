import { describe, it, expect } from 'vitest';
import { RemoteTextureMirror } from './remote-texture-mirror';
import { packTextureIndex, TIER_SIZES } from './texture-manager';
import type { TextureInfo } from './types';
import type { RemoteTextureStateSnapshot } from './render-worker-protocol';

function makeSnapshot(overrides: Partial<RemoteTextureStateSnapshot> = {}): RemoteTextureStateSnapshot {
  return {
    compressedFormat: null,
    textureTiers: {
      compressedFormat: null,
      tiers: TIER_SIZES.map((size) => ({
        size,
        layers: 0,
        allocated: 0,
        overflowLayers: 0,
        overflowAllocated: 0,
      })),
    },
    tierUtilization: [0, 0, 0, 0],
    ...overrides,
  };
}

describe('RemoteTextureMirror (P8b)', () => {
  it('tracks handles, refCounts, getTextureInfo, unload, compact, and textureLayerCounts synchronously', () => {
    const mirror = new RemoteTextureMirror();
    mirror.applyWorkerSnapshot(makeSnapshot());

    const h1 = packTextureIndex(0, 1, false, true, 0);
    const info1: TextureInfo = {
      width: 32, height: 32, tier: 0, layer: 1, overflow: false,
      nearest: true, generation: 0, uvRect: [0, 0, 1, 1], mipCount: 1,
    };
    const snap1 = makeSnapshot({ tierUtilization: [1 / 16, 0, 0, 0] });
    snap1.textureTiers.tiers[0] = { size: 64, layers: 2, allocated: 16, overflowLayers: 0, overflowAllocated: 0 };

    mirror.recordLoad(h1, info1, snap1);
    mirror.recordLoad(h1, info1, snap1); // refCount = 2

    expect(mirror.getInfo(h1)).toEqual(info1);
    expect(Array.from(mirror.getLayerCounts())).toEqual([2, 0, 0, 0, 0, 0, 0, 0]);
    expect(mirror.getTierUtilization()).toEqual([1 / 16, 0, 0, 0]);

    // First unload decrements refCount -> still alive
    expect(mirror.unload(h1)).toBe(true);
    expect(mirror.getInfo(h1)).toEqual(info1);

    // Second unload frees slot
    expect(mirror.unload(h1)).toBe(true);
    expect(mirror.getInfo(h1)).toBeNull();
    expect(mirror.unload(h1)).toBe(false);

    // Compact shrinks empty tier optimistically to 0
    mirror.compact();
    expect(mirror.getTextureTiers()?.tiers[0]).toEqual({
      size: 64, layers: 0, allocated: 0, overflowLayers: 0, overflowAllocated: 0,
    });
    expect(Array.from(mirror.getLayerCounts())).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
  });

  it('selectKTX2Variant matches TextureManager logic', () => {
    const mirror = new RemoteTextureMirror();
    const v = { bc7: 'a.bc7.ktx2', astc: 'a.astc.ktx2', rgba8: 'a.rgba8.ktx2', fallback: 'a.png' };
    expect(mirror.selectKTX2Variant(v)).toBe('a.rgba8.ktx2');

    mirror.applyWorkerSnapshot(makeSnapshot({ compressedFormat: 'bc7-rgba-unorm' }));
    expect(mirror.selectKTX2Variant(v)).toBe('a.bc7.ktx2');

    mirror.applyWorkerSnapshot(makeSnapshot({ compressedFormat: 'astc-4x4-unorm' }));
    expect(mirror.selectKTX2Variant(v)).toBe('a.astc.ktx2');
  });
});
