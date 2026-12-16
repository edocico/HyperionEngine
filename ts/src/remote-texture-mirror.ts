import type { RemoteTextureStateSnapshot, TextureTiersState } from './render-worker-protocol';
import { TEX_HANDLE_STANDALONE_TIER } from './protocol.generated';
import { NUM_TIERS, unpackTextureIndex } from './texture-manager';
import type { KTX2Variants, TextureHandle, TextureInfo } from './types';

interface MirroredSlot {
  info: TextureInfo | null;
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
  private lastWorkerStateSeq = -1;
  private minAcceptedStateSeq = 0;
  private localMutationSeq = 0;
  private pendingLoads = 0;
  private gpuTextureBytes = 0;

  /** Increment active Mode A texture load count tracked on Main Thread. */
  beginPendingLoad(): void {
    this.pendingLoads++;
  }

  /** Decrement active Mode A texture load count tracked on Main Thread. */
  endPendingLoad(): void {
    if (this.pendingLoads > 0) this.pendingLoads--;
  }

  /** Number of currently in-flight texture load RPCs on Main Thread. */
  get pendingLoadCount(): number {
    return this.pendingLoads;
  }

  /** Latest monotonic local mutation counter sent with unload/compact messages. */
  nextClientSeq(): number {
    return this.localMutationSeq;
  }

  applyWorkerSnapshot(snapshot: RemoteTextureStateSnapshot): boolean {
    if (snapshot.stateSeq !== undefined) {
      if (snapshot.stateSeq < this.minAcceptedStateSeq || snapshot.stateSeq < this.lastWorkerStateSeq) {
        return false;
      }
    }
    if (typeof snapshot.gpuTextureBytes === 'number') {
      this.gpuTextureBytes = snapshot.gpuTextureBytes;
    }
    if (snapshot.ackSeq !== undefined && snapshot.ackSeq < this.localMutationSeq) {
      // Snapshot pre-dates a newer local unload/compact; merge tier allocations without clobbering optimistic layer counts.
      this.compressedFormat = snapshot.compressedFormat;
      if (snapshot.stateSeq !== undefined && snapshot.stateSeq > this.lastWorkerStateSeq) {
        this.lastWorkerStateSeq = snapshot.stateSeq;
      }
      if (this.textureTiers) {
        this.textureTiers.compressedFormat = snapshot.textureTiers.compressedFormat;
        for (let i = 0; i < NUM_TIERS; i++) {
          const cur = this.textureTiers.tiers[i];
          const incoming = snapshot.textureTiers.tiers[i];
          if (cur && incoming) {
            if (incoming.allocated > cur.allocated) cur.allocated = incoming.allocated;
            if (incoming.overflowAllocated > cur.overflowAllocated) cur.overflowAllocated = incoming.overflowAllocated;
          }
        }
      } else {
        this.textureTiers = {
          compressedFormat: snapshot.textureTiers.compressedFormat,
          tiers: snapshot.textureTiers.tiers.map((t) => ({ ...t })),
        };
        for (let i = 0; i < NUM_TIERS; i++) {
          this.recomputeOptimisticTier(i, false);
          this.recomputeOptimisticTier(i, true);
        }
      }
      return false;
    }

    if (snapshot.stateSeq !== undefined) {
      this.lastWorkerStateSeq = snapshot.stateSeq;
      if (snapshot.stateSeq > this.minAcceptedStateSeq) {
        this.minAcceptedStateSeq = snapshot.stateSeq;
      }
    }
    this.compressedFormat = snapshot.compressedFormat;
    this.textureTiers = {
      compressedFormat: snapshot.textureTiers.compressedFormat,
      tiers: snapshot.textureTiers.tiers.map((t) => ({ ...t })),
    };
    this.tierUtilization = [...snapshot.tierUtilization];
    this.syncLayerCounts();
    return true;
  }

  recordLoad(
    handle: TextureHandle,
    info: TextureInfo | null,
    snapshot?: RemoteTextureStateSnapshot,
  ): void {
    const snapshotApplied = snapshot ? this.applyWorkerSnapshot(snapshot) : false;
    const { tier, layer, overflow, generation } = unpackTextureIndex(handle);
    const validTier = (tier >= 0 && tier < NUM_TIERS) || tier === TEX_HANDLE_STANDALONE_TIER;
    if (!validTier || layer < 1) return;
    const key = slotKey(tier, layer, overflow);
    const existing = this.slots.get(key);
    if (existing && existing.generation === generation) {
      existing.refCount++;
      if (info) {
        if (!existing.info) {
          existing.info = info;
        } else if (info.mipCount > existing.info.mipCount) {
          existing.info = { ...existing.info, mipCount: info.mipCount };
        }
      }
    } else {
      this.slots.set(key, { info, generation, refCount: 1 });
    }
    if (snapshot && !snapshotApplied && tier < NUM_TIERS) {
      this.recomputeOptimisticTier(tier, overflow);
    }
  }

  getInfo(handle: TextureHandle): TextureInfo | null {
    const { tier, layer, overflow, nearest, generation } = unpackTextureIndex(handle);
    const validTier = (tier >= 0 && tier < NUM_TIERS) || tier === TEX_HANDLE_STANDALONE_TIER;
    if (!validTier || layer < 1) return null;
    const rec = this.slots.get(slotKey(tier, layer, overflow));
    if (!rec || rec.generation !== generation || !rec.info) return null;
    if (rec.info.nearest === nearest) return rec.info;
    return { ...rec.info, nearest };
  }

  unload(handle: TextureHandle): boolean {
    const { tier, layer, overflow, generation } = unpackTextureIndex(handle);
    const validTier = (tier >= 0 && tier < NUM_TIERS) || tier === TEX_HANDLE_STANDALONE_TIER;
    if (!validTier || layer < 1) return false;
    const key = slotKey(tier, layer, overflow);
    const rec = this.slots.get(key);
    if (!rec || rec.generation !== generation) return false;
    this.localMutationSeq++;
    if (this.lastWorkerStateSeq >= 0) {
      this.minAcceptedStateSeq = Math.max(this.minAcceptedStateSeq, this.lastWorkerStateSeq + 1);
    }
    rec.refCount--;
    if (rec.refCount > 0) return true;
    this.slots.delete(key);
    if (tier < NUM_TIERS) {
      this.recomputeOptimisticTier(tier, overflow);
    }
    return true;
  }

  compact(): void {
    this.localMutationSeq++;
    if (this.lastWorkerStateSeq >= 0) {
      this.minAcceptedStateSeq = Math.max(this.minAcceptedStateSeq, this.lastWorkerStateSeq + 1);
    }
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

  getGpuTextureBytes(): number {
    return this.gpuTextureBytes;
  }

  selectKTX2Variant(variants: KTX2Variants): string | null {
    if (this.compressedFormat === 'bc7-rgba-unorm' && variants.bc7) return variants.bc7;
    if (this.compressedFormat === 'astc-4x4-unorm' && variants.astc) return variants.astc;
    if (this.compressedFormat === 'etc2-rgba8unorm' && variants.etc2) return variants.etc2;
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
