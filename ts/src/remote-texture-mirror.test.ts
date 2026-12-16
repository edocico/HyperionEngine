import { describe, it, expect } from 'vitest';
import { RemoteTextureMirror } from './remote-texture-mirror';
import { TEX_HANDLE_STANDALONE_TIER } from './protocol.generated';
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

  it('Task 20: ignores snapshots with older stateSeq after local unload and updates existing.info on mipCount upgrade', () => {
    const mirror = new RemoteTextureMirror();
    const h1 = packTextureIndex(0, 1, false, false, 0);
    const h1Nearest = packTextureIndex(0, 1, false, true, 0);
    const info1: TextureInfo = {
      width: 64, height: 64, tier: 0, layer: 1, overflow: false,
      nearest: false, generation: 0, uvRect: [0, 0, 1, 1], mipCount: 1,
    };
    const snap2 = makeSnapshot({ stateSeq: 2, tierUtilization: [1 / 16, 0, 0, 0] });
    snap2.textureTiers.tiers[0] = { size: 64, layers: 2, allocated: 16, overflowLayers: 0, overflowAllocated: 0 };

    mirror.recordLoad(h1, info1, snap2);
    expect(mirror.getInfo(h1)?.mipCount).toBe(1);

    // Tier upgrades mipCount while handle slot already exists in mirror
    const infoUpgraded: TextureInfo = { ...info1, nearest: true, mipCount: 7 };
    const snap3 = makeSnapshot({ stateSeq: 3, tierUtilization: [1 / 16, 0, 0, 0] });
    snap3.textureTiers.tiers[0] = { size: 64, layers: 2, allocated: 16, overflowLayers: 0, overflowAllocated: 0 };
    mirror.recordLoad(h1Nearest, infoUpgraded, snap3);
    expect(mirror.getInfo(h1)?.mipCount).toBe(7);
    expect(mirror.getInfo(h1)?.nearest).toBe(false);
    expect(mirror.getInfo(h1Nearest)?.mipCount).toBe(7);
    expect(mirror.getInfo(h1Nearest)?.nearest).toBe(true);

    // Drop refCount 2 -> 1 -> 0 so local unload runs at stateSeq 3
    expect(mirror.unload(h1)).toBe(true);
    expect(mirror.unload(h1Nearest)).toBe(true);
    expect(Array.from(mirror.getLayerCounts())).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
    expect(mirror.getTierUtilization()).toEqual([0, 0, 0, 0]);

    // Stale worker snapshots (stateSeq <= 3) must NOT overwrite the newer local unload
    mirror.applyWorkerSnapshot(snap2);
    expect(Array.from(mirror.getLayerCounts())).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
    expect(mirror.getTierUtilization()).toEqual([0, 0, 0, 0]);

    mirror.applyWorkerSnapshot(snap3);
    expect(Array.from(mirror.getLayerCounts())).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);

    // Newer worker snapshot (stateSeq 4) emitted after unload IS accepted
    const snap4 = makeSnapshot({ stateSeq: 4, tierUtilization: [0, 0, 0, 0] });
    snap4.textureTiers.tiers[0] = { size: 64, layers: 1, allocated: 16, overflowLayers: 0, overflowAllocated: 0 };
    mirror.applyWorkerSnapshot(snap4);
    expect(Array.from(mirror.getLayerCounts())).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
  });

  it('C3.3: tracks standalone tier 4 handles and gpuTextureBytes across worker snapshots', () => {
    const mirror = new RemoteTextureMirror();
    const hStandalone = packTextureIndex(TEX_HANDLE_STANDALONE_TIER, 1, false, false, 3);
    const info: TextureInfo = {
      width: 1024, height: 512, tier: TEX_HANDLE_STANDALONE_TIER, layer: 1,
      overflow: false, nearest: false, generation: 3, uvRect: [0, 0, 1, 1], mipCount: 1,
    };
    const snap = makeSnapshot({ gpuTextureBytes: 2_097_152, stateSeq: 1 });
    mirror.recordLoad(hStandalone, info, snap);
    expect(mirror.getInfo(hStandalone)).toEqual(info);
    expect(mirror.getGpuTextureBytes()).toBe(2_097_152);
    expect(mirror.unload(hStandalone)).toBe(true);
    expect(mirror.getInfo(hStandalone)).toBeNull();
  });
});
