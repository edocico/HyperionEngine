import type { RemoteTextureStateSnapshot, TextureTiersState } from './render-worker-protocol';
import { NUM_TIERS, unpackTextureIndex } from './texture-manager';
import type { KTX2Variants, TextureHandle, TextureInfo } from './types';

interface MirroredSlot {
  readonly info: TextureInfo;
  readonly generation: number;
  refCount: number;
}

const GROWTH_STEPS = [16, 32, 64, 128, 256] as const;

function smallestGrowthStep(needed: number): number {
  for (const step of GROWTH_STEPS) {
    if (step >= needed) return step;
  }
  return GROWTH_STEPS[GROWTH_STEPS.length - 1];
}

function slotKey(tier: number, layer: number, overflow: boolean): number {
  return ((overflow ? 1 : 0) << 12) | ((tier & 0xF) << 8) | (layer & 0xFF);
}

/**
 * Synchronous main-thread mirror of worker `TextureManager` metadata for Mode A,
 * backing `getTextureInfo()`, `unloadTexture()`, `compact({ textures })`,
 * `compressionFormat`, `memoryStats.tierUtilization`, `debug.textureTiers()`,
 * and `LightingAPI.groups` layer counts without async round-trips.
 */
export class RemoteTextureMirror {
  private compressedFormat: GPUTextureFormat | null = null;
  private textureTiers: TextureTiersState | null = null;
  private tierUtilization: number[] = [0, 0, 0, 0];
  private readonly layerCounts = new Uint16Array(8);
  private readonly slots = new Map<number, MirroredSlot>();

  applyWorkerSnapshot(snapshot: RemoteTextureStateSnapshot): void {
    this.compressedFormat = snapshot.compressedFormat;
    this.textureTiers = {
      compressedFormat: snapshot.textureTiers.compressedFormat,
      tiers: snapshot.textureTiers.tiers.map((t) => ({ ...t })),
    };
    this.tierUtilization = [...snapshot.tierUtilization];
    this.syncLayerCounts();
  }

  recordLoad(
    handle: TextureHandle,
    info: TextureInfo | null,
    snapshot?: RemoteTextureStateSnapshot,
  ): void {
    if (snapshot) this.applyWorkerSnapshot(snapshot);
    const { tier, layer, overflow, generation } = unpackTextureIndex(handle);
    if (tier < 0 || tier >= NUM_TIERS || layer < 1) return;
    const key = slotKey(tier, layer, overflow);
    const existing = this.slots.get(key);
    if (existing && existing.generation === generation) {
      existing.refCount++;
      return;
    }
    if (!info) return;
    this.slots.set(key, { info, generation, refCount: 1 });
  }

  getInfo(handle: TextureHandle): TextureInfo | null {
    const { tier, layer, overflow, nearest, generation } = unpackTextureIndex(handle);
    if (tier < 0 || tier >= NUM_TIERS || layer < 1) return null;
    const rec = this.slots.get(slotKey(tier, layer, overflow));
    if (!rec || rec.generation !== generation) return null;
    if (rec.info.nearest === nearest) return rec.info;
    return { ...rec.info, nearest };
  }

  unload(handle: TextureHandle): boolean {
    const { tier, layer, overflow, generation } = unpackTextureIndex(handle);
    if (tier < 0 || tier >= NUM_TIERS || layer < 1) return false;
    const key = slotKey(tier, layer, overflow);
    const rec = this.slots.get(key);
    if (!rec || rec.generation !== generation) return false;
    rec.refCount--;
    if (rec.refCount > 0) return true;
    this.slots.delete(key);
    this.recomputeOptimisticTier(tier, overflow);
    return true;
  }

  compact(): void {
    if (!this.textureTiers) return;
    for (let tier = 0; tier < NUM_TIERS; tier++) {
      this.compactArray(tier, false);
      this.compactArray(tier, true);
    }
    this.syncLayerCounts();
  }

  getCompressedFormat(): GPUTextureFormat | null {
    return this.compressedFormat;
  }

  getTextureTiers(): TextureTiersState | null {
    if (!this.textureTiers) return null;
    return {
      compressedFormat: this.textureTiers.compressedFormat,
      tiers: this.textureTiers.tiers.map((t) => ({ ...t })),
    };
  }

  getTierUtilization(): number[] {
    return [...this.tierUtilization];
  }

  getLayerCounts(): Uint16Array {
    return this.layerCounts;
  }

  selectKTX2Variant(variants: KTX2Variants): string | null {
    if (this.compressedFormat === 'bc7-rgba-unorm' && variants.bc7) return variants.bc7;
    if (this.compressedFormat === 'astc-4x4-unorm' && variants.astc) return variants.astc;
    if (variants.rgba8) return variants.rgba8;
    return variants.fallback ?? null;
  }

  private maxActiveLayerAndCount(tier: number, overflow: boolean): { count: number; maxLayer: number } {
    let count = 0;
    let maxLayer = 0;
    for (const key of this.slots.keys()) {
      const kOverflow = (key & (1 << 12)) !== 0;
      const kTier = (key >> 8) & 0xF;
      const kLayer = key & 0xFF;
      if (kOverflow === overflow && kTier === tier) {
        count++;
        if (kLayer > maxLayer) maxLayer = kLayer;
      }
    }
    return { count, maxLayer };
  }

  private recomputeOptimisticTier(tier: number, overflow: boolean): void {
    if (!this.textureTiers) return;
    const t = this.textureTiers.tiers[tier];
    if (!t) return;
    const { count, maxLayer } = this.maxActiveLayerAndCount(tier, overflow);
    if (overflow) {
      if (t.overflowAllocated > 0) {
        t.overflowLayers = maxLayer > 0 ? maxLayer + 1 : 1;
      }
    } else if (t.allocated > 0) {
      t.layers = maxLayer > 0 ? maxLayer + 1 : 1;
    }
    const pri = this.maxActiveLayerAndCount(tier, false).count;
    const ov = this.maxActiveLayerAndCount(tier, true).count;
    const cap = t.allocated + t.overflowAllocated;
    this.tierUtilization[tier] = cap === 0 ? 0 : (pri + ov) / cap;
    void count;
    this.syncLayerCounts();
  }

  private compactArray(tier: number, overflow: boolean): void {
    if (!this.textureTiers) return;
    const t = this.textureTiers.tiers[tier];
    if (!t) return;
    const { count, maxLayer } = this.maxActiveLayerAndCount(tier, overflow);
    if (overflow) {
      if (t.overflowAllocated > 0) {
        if (count === 0) {
          t.overflowLayers = 0;
          t.overflowAllocated = 0;
        } else {
          t.overflowLayers = maxLayer + 1;
          t.overflowAllocated = Math.min(t.overflowAllocated, smallestGrowthStep(t.overflowLayers));
        }
      }
    } else if (t.allocated > 0) {
      if (count === 0) {
        t.layers = 0;
        t.allocated = 0;
      } else {
        t.layers = maxLayer + 1;
        t.allocated = Math.min(t.allocated, smallestGrowthStep(t.layers));
      }
    }
    const pri = this.maxActiveLayerAndCount(tier, false).count;
    const ov = this.maxActiveLayerAndCount(tier, true).count;
    const cap = t.allocated + t.overflowAllocated;
    this.tierUtilization[tier] = cap === 0 ? 0 : (pri + ov) / cap;
  }

  private syncLayerCounts(): void {
    if (!this.textureTiers) return;
    for (let i = 0; i < NUM_TIERS; i++) {
      this.layerCounts[i] = this.textureTiers.tiers[i].layers;
      this.layerCounts[4 + i] = this.textureTiers.tiers[i].overflowLayers;
    }
  }
}
