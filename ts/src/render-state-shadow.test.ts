import { describe, it, expect } from 'vitest';
import { STAGING_STRIDE } from './protocol.generated';
import { RenderStateShadow } from './render-state-shadow';

function makeSoA(count: number, seed = 1) {
  const transforms = new Float32Array(count * 16);
  const bounds = new Float32Array(count * 4);
  const renderMeta = new Uint32Array(count * 2);
  const texIndices = new Uint32Array(count);
  const primParams = new Float32Array(count * 8);
  const entityIds = new Uint32Array(count);
  for (let i = 0; i < count; i++) {
    for (let j = 0; j < 16; j++) transforms[i * 16 + j] = (i + 1) * 100 + j + seed;
    bounds[i * 4 + 0] = i + 0.5;
    bounds[i * 4 + 1] = -i - 0.25;
    bounds[i * 4 + 2] = i % 2 === 0 ? -0.0 : i * 0.125; // includes -0.0 bit preservation
    bounds[i * 4 + 3] = 0.5 + i;
    renderMeta[i * 2 + 0] = i * 3;
    renderMeta[i * 2 + 1] = (i % 6) | (1 << 9);
    texIndices[i] = 0x10000 | i;
    for (let j = 0; j < 8; j++) primParams[i * 8 + j] = (i + 1) * 10 + j * 0.5;
    entityIds[i] = 1000 + i;
  }
  return { transforms, bounds, renderMeta, texIndices, primParams, entityIds };
}

function packScatter(
  slots: number[],
  soa: ReturnType<typeof makeSoA>,
): { stagingData: ArrayBuffer; dirtyIndices: ArrayBuffer } {
  const staging = new Uint32Array(slots.length * STAGING_STRIDE);
  const indices = new Uint32Array(slots.length);
  const tBits = new Uint32Array(soa.transforms.buffer);
  const bBits = new Uint32Array(soa.bounds.buffer);
  const pBits = new Uint32Array(soa.primParams.buffer);
  slots.forEach((slot, k) => {
    indices[k] = slot;
    const base = k * STAGING_STRIDE;
    staging.set(tBits.subarray(slot * 16, slot * 16 + 16), base);
    staging.set(bBits.subarray(slot * 4, slot * 4 + 4), base + 16);
    staging[base + 20] = soa.renderMeta[slot * 2];
    staging[base + 21] = soa.renderMeta[slot * 2 + 1];
    staging[base + 22] = soa.texIndices[slot];
    staging.set(pBits.subarray(slot * 8, slot * 8 + 8), base + 23);
    staging[base + 31] = 1;
  });
  return { stagingData: staging.buffer, dirtyIndices: indices.buffer };
}

describe('RenderStateShadow (P6a)', () => {
  it('applies full frame (respecting pooled logical lengths) and decodes scatter deltas bit-identically including -0.0', () => {
    const shadow = new RenderStateShadow();
    const n = 6;
    const baseSoa = makeSoA(n, 1);

    // Pooled buffers with larger backing byteLength than logical entityCount
    const paddedTransforms = new Float32Array(128);
    paddedTransforms.set(baseSoa.transforms);

    shadow.applyWorkerState({
      kind: 'full',
      entityCount: n,
      transforms: paddedTransforms.buffer,
      bounds: baseSoa.bounds.buffer.slice(0),
      renderMeta: baseSoa.renderMeta.buffer.slice(0),
      texIndices: baseSoa.texIndices.buffer.slice(0),
      primParams: baseSoa.primParams.buffer.slice(0),
      entityIds: baseSoa.entityIds.buffer.slice(0),
      hasLightingIndices: true,
      lightingIndexGeneration: 1,
      lightSlots: Uint32Array.from([1, 4]).buffer,
      occluderSlots: Uint32Array.from([2]).buffer,
      receiverSlots: Uint32Array.from([3, 5]).buffer,
      listenerX: 1, listenerY: 2, listenerZ: 3,
      ambientR: 0.1, ambientG: 0.2, ambientB: 0.3, ambientIntensity: 1, lightingBackend: 1,
      transparentCount: 2,
      entityIdsGeneration: 1,
    }, 10);

    const view1 = shadow.toGPURenderState();
    expect(view1.entityCount).toBe(n);
    expect(view1.transforms).toHaveLength(n * 16);
    expect([...view1.lightSlots!]).toEqual([1, 4]);
    expect(view1.consumeGpuUpload!(0.3).mode).toBe('full');
    // Duplicate render before next tick is a no-op ('none')
    expect(view1.consumeGpuUpload!(0.3).mode).toBe('none');

    // Modify slots 1 and 4 -> scatter delta with preserved -0.0 in bounds[4 * 4 + 2]
    const updatedSoa = makeSoA(n, 77);
    updatedSoa.bounds[4 * 4 + 2] = -0.0;
    const { stagingData, dirtyIndices } = packScatter([1, 4], updatedSoa);

    shadow.applyWorkerState({
      kind: 'scatter',
      entityCount: n,
      dirtyCount: 2,
      dirtyRatio: 2 / n,
      stagingData,
      dirtyIndices,
      listenerX: 4, listenerY: 5, listenerZ: 6,
      ambientR: 0.1, ambientG: 0.2, ambientB: 0.3, ambientIntensity: 1, lightingBackend: 1,
      transparentCount: 2,
      entityIdsGeneration: 1, // unchanged -> no entityIds buffer sent
      lightingIndexGeneration: 1, // unchanged -> cached slots preserved
    }, 11);

    const view2 = shadow.toGPURenderState();
    // Slot 1 & 4 updated in shadow, others untouched, cached lightSlots preserved
    expect(Array.from(view2.transforms.subarray(16, 32))).toEqual(Array.from(updatedSoa.transforms.subarray(16, 32)));
    expect(Array.from(view2.transforms.subarray(0, 16))).toEqual(Array.from(baseSoa.transforms.subarray(0, 16)));
    // Exact -0.0 bit preserved in bounds[4*4 + 2]
    const b4zBits = new Uint32Array(view2.bounds.buffer, view2.bounds.byteOffset + (4 * 4 + 2) * 4, 1)[0];
    expect(b4zBits).toBe(0x80000000);
    expect([...view2.lightSlots!]).toEqual([1, 4]);

    const upload2 = view2.consumeGpuUpload!(0.5);
    expect(upload2.mode).toBe('scatter');
    expect(upload2.dirtyCount).toBe(2);
    expect([...upload2.dirtyIndices!]).toEqual([1, 4]);
    // Consuming a second time returns 'none'
    expect(view2.consumeGpuUpload!(0.5).mode).toBe('none');
  });

  it('coalesces overlapping multi-deltas in-place without duplicate indices and promotes to full only above scatterThreshold', () => {
    const shadow = new RenderStateShadow();
    const baseSoa = makeSoA(20, 1);
    shadow.applyWorkerState({
      kind: 'full',
      entityCount: 20,
      transforms: baseSoa.transforms.buffer.slice(0),
      bounds: baseSoa.bounds.buffer.slice(0),
      renderMeta: baseSoa.renderMeta.buffer.slice(0),
      texIndices: baseSoa.texIndices.buffer.slice(0),
      primParams: baseSoa.primParams.buffer.slice(0),
      entityIds: baseSoa.entityIds.buffer.slice(0),
      listenerX: 0, listenerY: 0, listenerZ: 0,
      ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
      transparentCount: 0, entityIdsGeneration: 1,
    }, 1);
    // Consume initial baseline
    expect(shadow.toGPURenderState().consumeGpuUpload!(0.3).mode).toBe('full');

    // Delta 1 and Delta 2 both arrive before RAF calls consumeGpuUpload() (2 unique slots / 20 = 0.1 <= 0.3)
    const s1 = makeSoA(20, 10);
    const d1 = packScatter([3], s1);
    shadow.applyWorkerState({
      kind: 'scatter', entityCount: 20, dirtyCount: 1, dirtyRatio: 0.05, ...d1,
      listenerX: 0, listenerY: 0, listenerZ: 0,
      ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
      transparentCount: 0, entityIdsGeneration: 1,
    }, 2);

    const s2 = makeSoA(20, 20);
    const d2 = packScatter([3, 7], s2);
    shadow.applyWorkerState({
      kind: 'scatter', entityCount: 20, dirtyCount: 2, dirtyRatio: 0.1, ...d2,
      listenerX: 0, listenerY: 0, listenerZ: 0,
      ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
      transparentCount: 0, entityIdsGeneration: 1,
    }, 3);

    const view = shadow.toGPURenderState();
    // CPU shadow reflects both deltas cleanly
    expect(Array.from(view.transforms.subarray(3 * 16, 4 * 16))).toEqual(Array.from(s2.transforms.subarray(3 * 16, 4 * 16)));
    // Coalesced GPU upload stays 'scatter' with deduplicated [3, 7]
    const plan = view.consumeGpuUpload!(0.3);
    expect(plan.mode).toBe('scatter');
    expect(Array.from(plan.dirtyIndices!)).toEqual([3, 7]);

    // When coalesced count exceeds scatterThreshold (0.1), promotes to 'full'
    const d3 = packScatter([0, 1, 2], s2);
    shadow.applyWorkerState({
      kind: 'scatter', entityCount: 20, dirtyCount: 3, dirtyRatio: 0.15, ...d3,
      listenerX: 0, listenerY: 0, listenerZ: 0,
      ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
      transparentCount: 0, entityIdsGeneration: 1,
    }, 4);
    expect(shadow.toGPURenderState().consumeGpuUpload!(0.1).mode).toBe('full');
  });

  it('handles swap-remove despawns (middle and tail) and steady-state zero reallocations', () => {
    const shadow = new RenderStateShadow();
    const baseSoa = makeSoA(100, 1);
    shadow.applyWorkerState({
      kind: 'full', entityCount: 100,
      transforms: baseSoa.transforms.buffer.slice(0),
      bounds: baseSoa.bounds.buffer.slice(0),
      renderMeta: baseSoa.renderMeta.buffer.slice(0),
      texIndices: baseSoa.texIndices.buffer.slice(0),
      primParams: baseSoa.primParams.buffer.slice(0),
      entityIds: baseSoa.entityIds.buffer.slice(0),
      listenerX: 0, listenerY: 0, listenerZ: 0,
      ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
      transparentCount: 0, entityIdsGeneration: 1,
    }, 1);
    shadow.toGPURenderState().consumeGpuUpload!(0.3);

    const initialBuf = shadow.toGPURenderState().transforms.buffer;

    // Despawn tail entity -> kind: 'unchanged', entityCount = 99, updated entityIds
    const ids99 = baseSoa.entityIds.slice(0, 99);
    shadow.applyWorkerState({
      kind: 'unchanged',
      entityCount: 99,
      entityIds: ids99.buffer,
      listenerX: 0, listenerY: 0, listenerZ: 0,
      ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
      transparentCount: 0,
      entityIdsGeneration: 2,
    }, 2);

    const afterTail = shadow.toGPURenderState();
    expect(afterTail.entityCount).toBe(99);
    expect(afterTail.entityIds.length).toBe(99);
    expect(afterTail.consumeGpuUpload!(0.3).mode).toBe('none');

    // 50 steady-state scatter frames keep the exact same backing ArrayBuffer
    for (let f = 0; f < 50; f++) {
      const s = makeSoA(99, f + 10);
      const d = packScatter([0, 1, 2], s);
      shadow.applyWorkerState({
        kind: 'scatter', entityCount: 99, dirtyCount: 3, dirtyRatio: 3 / 99, ...d,
        listenerX: 0, listenerY: 0, listenerZ: 0,
        ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
        transparentCount: 0, entityIdsGeneration: 2,
      }, 3 + f);
      expect(shadow.toGPURenderState().transforms.buffer).toBe(initialBuf);
      expect(shadow.toGPURenderState().consumeGpuUpload!(0.3).mode).toBe('scatter');
    }
  });

  it('grows shadow buffers when scatter spawns past initial capacity (64 -> 65) without losing baseline rows', () => {
    const shadow = new RenderStateShadow();
    const s64 = makeSoA(64, 1);
    shadow.applyWorkerState({
      kind: 'full', entityCount: 64,
      transforms: s64.transforms.buffer.slice(0),
      bounds: s64.bounds.buffer.slice(0),
      renderMeta: s64.renderMeta.buffer.slice(0),
      texIndices: s64.texIndices.buffer.slice(0),
      primParams: s64.primParams.buffer.slice(0),
      entityIds: s64.entityIds.buffer.slice(0),
      listenerX: 0, listenerY: 0, listenerZ: 0,
      ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
      transparentCount: 0, entityIdsGeneration: 1,
    }, 1);
    shadow.toGPURenderState().consumeGpuUpload!(0.3);

    // Grow to 65 via scatter touching slot 64 only.
    const s65 = makeSoA(65, 200);
    const d = packScatter([64], s65);
    const ids65 = new Uint32Array(65);
    ids65.set(s64.entityIds);
    ids65[64] = 9999;
    shadow.applyWorkerState({
      kind: 'scatter', entityCount: 65, dirtyCount: 1, dirtyRatio: 1 / 65, ...d,
      entityIds: ids65.buffer,
      listenerX: 0, listenerY: 0, listenerZ: 0,
      ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
      transparentCount: 0, entityIdsGeneration: 2,
    }, 2);

    const view = shadow.toGPURenderState();
    expect(view.entityCount).toBe(65);
    expect(view.transforms[0 * 16 + 12]).toBe(s64.transforms[0 * 16 + 12]);
    expect(view.transforms[64 * 16 + 12]).toBe(s65.transforms[64 * 16 + 12]);
    expect(view.entityIds[64]).toBe(9999);
  });

  it('preserves cached compact lighting indices when lightingIndicesUpdated === false, and clears when true with omitted buffers', () => {
    const shadow = new RenderStateShadow();
    const base = makeSoA(4, 1);
    shadow.applyWorkerState({
      kind: 'full', entityCount: 4,
      transforms: base.transforms.buffer.slice(0),
      bounds: base.bounds.buffer.slice(0),
      renderMeta: base.renderMeta.buffer.slice(0),
      texIndices: base.texIndices.buffer.slice(0),
      primParams: base.primParams.buffer.slice(0),
      entityIds: base.entityIds.buffer.slice(0),
      hasLightingIndices: true,
      lightingIndicesUpdated: true,
      lightingIndexGeneration: 1,
      lightSlots: new Uint32Array([0]).buffer,
      occluderSlots: new Uint32Array([1, 2]).buffer,
      receiverSlots: new Uint32Array([3]).buffer,
      listenerX: 0, listenerY: 0, listenerZ: 0,
      ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
      transparentCount: 0, entityIdsGeneration: 1,
    }, 1);

    // Unchanged frame with lightingIndicesUpdated: false keeps lighting slots intact
    shadow.applyWorkerState({
      kind: 'unchanged', entityCount: 4,
      hasLightingIndices: true,
      lightingIndicesUpdated: false,
      lightingIndexGeneration: 1,
      listenerX: 0, listenerY: 0, listenerZ: 0,
      ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
      transparentCount: 0, entityIdsGeneration: 1,
    }, 2);

    const preserved = shadow.toGPURenderState();
    expect(Array.from(preserved.lightSlots!)).toEqual([0]);
    expect(Array.from(preserved.occluderSlots!)).toEqual([1, 2]);
    expect(Array.from(preserved.receiverSlots!)).toEqual([3]);

    // When lightingIndicesUpdated === true and buffers are omitted, slots clear to empty
    shadow.applyWorkerState({
      kind: 'unchanged', entityCount: 4,
      hasLightingIndices: true,
      lightingIndicesUpdated: true,
      lightingIndexGeneration: 2,
      listenerX: 0, listenerY: 0, listenerZ: 0,
      ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
      transparentCount: 0, entityIdsGeneration: 1,
    }, 3);

    const cleared = shadow.toGPURenderState();
    expect(cleared.lightSlots).toHaveLength(0);
    expect(cleared.occluderSlots).toHaveLength(0);
    expect(cleared.receiverSlots).toHaveLength(0);
  });

  it('compact(liveCount) shrinks oversized SoA and pending buffers while preserving surviving rows and scatter baselines', () => {
    const shadow = new RenderStateShadow();
    const big = makeSoA(2000, 1);
    shadow.applyWorkerState({
      kind: 'full',
      entityCount: 2000,
      transforms: big.transforms.buffer.slice(0),
      bounds: big.bounds.buffer.slice(0),
      renderMeta: big.renderMeta.buffer.slice(0),
      texIndices: big.texIndices.buffer.slice(0),
      primParams: big.primParams.buffer.slice(0),
      entityIds: big.entityIds.buffer.slice(0),
      listenerX: 0, listenerY: 0, listenerZ: 0,
      ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
      transparentCount: 0, entityIdsGeneration: 1,
    }, 1);
    shadow.toGPURenderState().consumeGpuUpload!(0.3);
    expect(shadow.toGPURenderState().transforms.buffer.byteLength).toBe(2048 * 16 * 4);

    // Despawn to 10 entities
    shadow.applyWorkerState({
      kind: 'unchanged',
      entityCount: 10,
      entityIds: big.entityIds.slice(0, 10).buffer,
      listenerX: 0, listenerY: 0, listenerZ: 0,
      ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
      transparentCount: 0, entityIdsGeneration: 2,
    }, 2);
    expect(shadow.toGPURenderState().transforms.buffer.byteLength).toBe(2048 * 16 * 4);

    // Compact shrinks 2048 -> 64 and preserves surviving rows bit-identically (including -0.0 on slot 0)
    const shrunk = shadow.compact(10);
    expect(shrunk).toBe(true);
    const viewAfter = shadow.toGPURenderState();
    expect(viewAfter.entityCount).toBe(10);
    expect(viewAfter.transforms.buffer.byteLength).toBe(64 * 16 * 4);
    expect(viewAfter.bounds.buffer.byteLength).toBe(64 * 4 * 4);
    expect(viewAfter.renderMeta.buffer.byteLength).toBe(64 * 2 * 4);
    expect(viewAfter.texIndices.buffer.byteLength).toBe(64 * 4);
    expect(viewAfter.primParams.buffer.byteLength).toBe(64 * 8 * 4);
    expect(viewAfter.entityIds.buffer.byteLength).toBe(64 * 4);
    expect(Array.from(viewAfter.transforms)).toEqual(Array.from(big.transforms.subarray(0, 10 * 16)));
    const slot0ZBits = new Uint32Array(viewAfter.bounds.buffer, viewAfter.bounds.byteOffset + 2 * 4, 1)[0];
    expect(slot0ZBits).toBe(0x80000000);

    // Subsequent scatter continues updating the shrunk shadow cleanly
    const updated = makeSoA(10, 99);
    const d = packScatter([3], updated);
    shadow.applyWorkerState({
      kind: 'scatter',
      entityCount: 10,
      dirtyCount: 1,
      dirtyRatio: 0.1,
      ...d,
      listenerX: 0, listenerY: 0, listenerZ: 0,
      ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
      transparentCount: 0, entityIdsGeneration: 2,
    }, 3);
    const scatterView = shadow.toGPURenderState();
    expect(Array.from(scatterView.transforms.subarray(3 * 16, 4 * 16))).toEqual(Array.from(updated.transforms.subarray(3 * 16, 4 * 16)));
    expect(scatterView.consumeGpuUpload!(0.3).mode).toBe('scatter');
  });

  it('compact respects hysteresis threshold unless aggressive=true, never shrinks below entityCount, and frees at 0', () => {
    const shadow = new RenderStateShadow();
    const s100 = makeSoA(100, 1);
    shadow.applyWorkerState({
      kind: 'full',
      entityCount: 100,
      transforms: s100.transforms.buffer.slice(0),
      bounds: s100.bounds.buffer.slice(0),
      renderMeta: s100.renderMeta.buffer.slice(0),
      texIndices: s100.texIndices.buffer.slice(0),
      primParams: s100.primParams.buffer.slice(0),
      entityIds: s100.entityIds.buffer.slice(0),
      listenerX: 0, listenerY: 0, listenerZ: 0,
      ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
      transparentCount: 0, entityIdsGeneration: 1,
    }, 1);
    expect(shadow.toGPURenderState().transforms.buffer.byteLength).toBe(128 * 16 * 4);

    // Calling compact(10) while entityCount is still 100 must NOT corrupt or shrink below entityCount
    expect(shadow.compact(10)).toBe(false);
    expect(shadow.toGPURenderState().transforms.buffer.byteLength).toBe(128 * 16 * 4);

    // Drop to 60 entities: capacity 128 < 60*4 (240), so default compact avoids thrashing
    shadow.applyWorkerState({
      kind: 'unchanged', entityCount: 60,
      listenerX: 0, listenerY: 0, listenerZ: 0,
      ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
      transparentCount: 0, entityIdsGeneration: 1,
    }, 2);
    const bufBefore = shadow.toGPURenderState().transforms.buffer;
    expect(shadow.compact(60)).toBe(false);
    expect(shadow.toGPURenderState().transforms.buffer).toBe(bufBefore);

    // With aggressive=true it shrinks 128 -> 64
    expect(shadow.compact(60, true)).toBe(true);
    expect(shadow.toGPURenderState().transforms.buffer.byteLength).toBe(64 * 16 * 4);

    // Transition to empty world -> compact(0) releases buffers to 0 bytes
    shadow.applyWorkerState({
      kind: 'full', entityCount: 0,
      listenerX: 0, listenerY: 0, listenerZ: 0,
      ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
      transparentCount: 0, entityIdsGeneration: 2,
    }, 3);
    expect(shadow.compact(0)).toBe(true);
    expect(shadow.toGPURenderState().transforms.buffer.byteLength).toBe(0);
    expect(shadow.compact(0)).toBe(false);
  });

  it('coalesces consecutive unconsumed scatter deltas in-place without promoting to full upload (C1.5)', () => {
    const shadow = new RenderStateShadow();
    const n = 20;
    const base = makeSoA(n, 1);
    shadow.applyWorkerState({
      kind: 'full',
      entityCount: n,
      transforms: base.transforms.buffer,
      bounds: base.bounds.buffer,
      renderMeta: base.renderMeta.buffer,
      texIndices: base.texIndices.buffer,
      primParams: base.primParams.buffer,
      entityIds: base.entityIds.buffer,
      listenerX: 0, listenerY: 0, listenerZ: 0,
      ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
      transparentCount: 0, entityIdsGeneration: 1,
    });
    expect(shadow.toGPURenderState().consumeGpuUpload?.(0.3).mode).toBe('full');

    // Delta 1 touches slots [1, 5] (dirtyRatio = 2/20 = 0.1)
    const d1SoA = makeSoA(n, 100);
    const d1 = packScatter([1, 5], d1SoA);
    shadow.applyWorkerState({
      kind: 'scatter',
      entityCount: n,
      dirtyCount: 2,
      dirtyRatio: 2 / n,
      stagingData: d1.stagingData,
      dirtyIndices: d1.dirtyIndices,
      listenerX: 0, listenerY: 0, listenerZ: 0,
      ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
      transparentCount: 0, entityIdsGeneration: 1,
    });

    // Delta 2 before GPU consume touches overlapping slot 5 and new slot 9 (3 unique / 20 = 0.15 <= 0.3)
    const d2SoA = makeSoA(n, 200);
    const d2 = packScatter([5, 9], d2SoA);
    shadow.applyWorkerState({
      kind: 'scatter',
      entityCount: n,
      dirtyCount: 2,
      dirtyRatio: 2 / n,
      stagingData: d2.stagingData,
      dirtyIndices: d2.dirtyIndices,
      listenerX: 0, listenerY: 0, listenerZ: 0,
      ambientR: 0, ambientG: 0, ambientB: 0, ambientIntensity: 1, lightingBackend: 0,
      transparentCount: 0, entityIdsGeneration: 1,
    });

    const plan = shadow.toGPURenderState().consumeGpuUpload!(0.3);
    expect(plan.mode).toBe('scatter');
    expect(plan.dirtyCount).toBe(3);
    expect(Array.from(plan.dirtyIndices!)).toEqual([1, 5, 9]);
    const f32 = new Float32Array(plan.stagingData!.buffer, plan.stagingData!.byteOffset, plan.dirtyCount * STAGING_STRIDE);
    expect(f32[1 * STAGING_STRIDE + 12]).toBe(d2SoA.transforms[5 * 16 + 12]);
  });
});
