import { extractFrustumPlanes, isSphereInFrustum } from '../camera';
import { computeSdfRect, widenViewProjection } from './sdf-geometry';
import { PRIMITIVE_LIBRARIES } from './primitive-shaders';
import { sortableZBits } from './passes/transparent-sort-constants';
import {
  LIGHT2D,
  BLEND_MIX,
  SHADOWED_LIGHT_TYPES,
  RENDER_META_CASTS_SHADOW_BIT as CASTS_SHADOW,
  RENDER_META_RECEIVES_LIGHT_BIT as RECEIVES_LIGHT,
  RENDER_META_HIDDEN_BIT as HIDDEN_BIT,
  RENDER_META_PRIM_TYPE_MASK as PRIM_TYPE_MASK,
  RENDER_META_LIGHT_TYPE_SHIFT as LIGHT_TYPE_SHIFT,
  RENDER_META_LIGHT_TYPE_MASK as LIGHT_TYPE_MASK,
  RENDER_META_LIGHT_BLEND_SHIFT as LIGHT_BLEND_SHIFT,
  RENDER_META_LIGHT_BLEND_MASK as LIGHT_BLEND_MASK,
  RENDER_META_LIGHT_MASK_SHIFT as LIGHT_MASK_SHIFT,
  RENDER_META_LIGHT_MASK_MASK as LIGHT_MASK_MASK,
  LIGHT_TYPE_GLOBAL as GLOBAL,
  LIGHT_TYPE_SPRITE as SPRITE,
  TEX_HANDLE_LAYER_MASK as TEXTURE_LAYER_MASK,
  TEX_HANDLE_TIER_SHIFT,
  TEX_HANDLE_TIER_MASK,
  TEX_HANDLE_OVERFLOW_SHIFT,
} from '../protocol.generated';

/**
 * Light layers (Phase 17, design 2026-09-26): which receiver layers share a
 * light buffer, and which of those share an SDF.
 *
 * The one mask field in renderMeta word 1, bits 16-31, has a role per entity:
 * - light (primType 6): the layers it lights; 0 lights nothing;
 * - receiver (bit 10, on a primitive in LIT_PRIMITIVE_TYPES): ONE layer, its
 *   lowest bit; 0 is layer 0;
 * - occluder (bit 9): the layers it shadows; 0 is every layer.
 *
 * Two occupied layers share a group when the same lights reach them and, if a
 * shadowed light reaches them, the same casters shadow them. That is Unity's
 * `LayerUtility.CanBatchLightsInLayer`, minus its "consecutive layers" rule:
 * Unity draws sprites per sorting-layer range, Hyperion in one ForwardPass.
 * Groups whose caster part is the same share one SDF set; a group that no
 * shadowed light reaches has none.
 *
 * Keys come from the distinct mask VALUES, not from entities, so moving things
 * around does not regroup by itself. The groups change when a value appears or
 * goes, or when a light, an occluder or a lit receiver enters or leaves the
 * view — a lone receiver on its own layer can bring a whole SDF set with it.
 *
 * The same scan builds the frame's light list (round step 7): the order in
 * which LightAccumStage draws every light, into every group. It holds each
 * Light2D the cull's EXACT sphere-frustum test keeps (cull.wgsl; the grouping
 * keeps its margin), sorted by blend class (add and sub before mix), then world
 * z back to front, then external id, the higher id last: the 5b rule of the
 * transparent sort, and a function of the ECS state, never of the slots or of
 * the cull's atomics.
 */

export interface LightGroup {
  /** The receiver layers of this group, as a 16-bit mask. */
  layers: number;
  /** Index into `sdfSets`, or -1: no shadowed light reaches this group. */
  sdfSet: number;
}

export interface LightGroups {
  /** At least one: a fictitious `{layers: 1, sdfSet: -1}` when there is no receiver. */
  groups: LightGroup[];
  /** One per distinct caster set. `occluderLayers`: the layers of the groups that use it. */
  sdfSets: Array<{ occluderLayers: number }>;
  /** Layer → group index, 4 bits per layer: [layers 0-7, layers 8-15]. */
  layerToGroup: [number, number];
  /** A receiver had more than one layer bit: only its lowest counts. */
  multiBitReceiver: boolean;
  /**
   * A global light in view has shadowIntensity > 0. The lit backend ignores it:
   * a global light has no position and no direction to cast from. The renderer
   * warns once (dev builds); use a directional light for a sun.
   */
  shadowedGlobalLight: boolean;
  /**
   * A sprite light in the light list has no texture this renderer loaded
   * (untexturedPredicate: layer 0, or a layer at or past its array's used
   * count when `textureLayersUsed` is given), so it lights nothing (round
   * step 8; a layer an ASTC array (a primary tier of an ASTC device)
   * allocated but never loaded shows the error colour instead; in an rgba8
   * overflow array, where PNG and JPEG cookies live, it holds zeroes and
   * lights nothing). The renderer warns once (dev builds)
   * when one such light stays so for UNTEXTURED_SPRITE_MS of lit time with
   * no texture load in flight, each light timed on its own
   * (`untexturedSpriteKeys` in frame-inputs.ts). Never raised without a
   * usable `texIndices` column.
   */
  untexturedSpriteLight: boolean;
  /** The distinct light mask values in view: what splits the groups. */
  lightMasks: number[];
  /** The distinct occluder mask values in view, 0 normalised to 0xFFFF. */
  occluderMasks: number[];
  /**
   * The light list (round step 7): the slots of the lights the cull's exact
   * sphere-frustum test keeps, whatever their mask or type, in draw order —
   * blend class (add and sub before mix), then sortableZBits of the row's z,
   * then external id, the higher id last. A new array on every call.
   */
  lightOrder: Uint32Array<ArrayBuffer>;
  /**
   * The external ids of `lightOrder`, in the same order (a new array too). The
   * slot stands in for every id when `entityIds` is missing or shorter than
   * `entityCount`.
   */
  lightIds: Uint32Array<ArrayBuffer>;
  /**
   * Slot indices of shadow-casting entities (`CASTS_SHADOW` on primitive types
   * `0..5`) inside the widened SDF frustum, packed contiguously by `primType`.
   */
  occluderOrder: Uint32Array<ArrayBuffer>;
  /**
   * `[firstInstance, count]` slice inside `occluderOrder` for each primitive
   * type `0..5` (used by `OccluderSeedStage` for direct `drawIndexed`).
   */
  occluderRanges: ReadonlyArray<readonly [number, number]>;
}

/** The SoA columns of `GPURenderState` / `FrameState` the grouping and the light list read. */
export interface LightGroupsInput {
  entityCount: number;
  renderMeta: Uint32Array;
  primParams: Float32Array;
  bounds: Float32Array;
  cameraViewProjection: Float32Array;
  /**
   * Slot -> external id: the light list's tie-break. A column shorter than
   * `entityCount`, or none, is ignored whole, and the slot stands in for the
   * id: an order that holds from frame to frame, but not across a despawn or a
   * restore.
   */
  entityIds?: Uint32Array;
  /**
   * Slot -> packed texture index (round step 8): a sprite light's cookie. A
   * sprite light without one (layer 0, TEXTURE_LAYER_MASK; with
   * `textureLayersUsed`, also a layer at or past its array's used count
   * (`untexturedPredicate`)) draws nothing (a layer an ASTC array allocated
   * but never loaded shows the error colour instead, as
   * `untexturedSpriteLight` says), so its shadows need no SDF. A
   * column shorter than `entityCount`, or none, is ignored whole, and every
   * sprite light counts as textured: a flood too many costs time, one too few
   * would cost shadows.
   */
  texIndices?: Uint32Array;
  /**
   * The layers in use of each texture array (round step 8, sub-decision 4
   * (c)): primary tiers 0-3, then overflow tiers 0-3, the reserved layer 0
   * included, 0 for an array never allocated (`textureLayerCounts`). A sprite
   * light whose cookie's layer is at or past its array's count names no
   * texture this renderer loaded: untextured, like layer 0. A tier past 3
   * reads tier 0's count, as sampleTier's default arm samples tier 0. Absent,
   * or shorter than 8 (Mode A's main thread, tests): layer 0 alone is
   * untextured.
   */
  textureLayersUsed?: ArrayLike<number>;
  /** SDF padding factor (>= 1.0). Values > 1 widen caster culling to cover the padded SDF rect. */
  sdfOversize?: number;
  /** Light-buffer resolution scale in `(0, 1]` (`LightingQuality.bufferScale`, default 0.5). */
  bufferScale?: number;
  /** Canvas pixel dimensions + device texture limit for exact quantized SDF frustum scaling. */
  canvasWidth?: number;
  canvasHeight?: number;
  maxTextureDimension2D?: number;
  /**
   * Compact slot indices from `HyperionStore` (`P6c`): when all three are
   * provided, `deriveLightGroups` iterates in `O(L + O + R)` instead of `O(N)`.
   */
  lightSlots?: Uint32Array;
  occluderSlots?: Uint32Array;
  receiverSlots?: Uint32Array;
  /** C5.3: optional per-entity render state for separate receiverLayers / occluderLayers masks. */
  entityRenderState?: import('./entity-render-state').EntityRenderState;
  /** C5.3: maximum distinct SDF sets before merging excess sets (default 8). */
  maxSdfSets?: number;
}

/**
 * The Light2D primitive type, the last one: PRIM_TYPE_LIGHT2D in components.rs,
 * NUM_PRIM_TYPES - 1 in cull.wgsl, RenderPrimitiveType.Light2D. Since round
 * step 7 the light list's type gate, so what LightAccumStage draws as a light:
 * light-accum.wgsl tests no primitive type. light-groups.test.ts pins it to all
 * three. A plain number, not the const enum: the scan runs every frame, and a
 * const enum imported from another module is not inlined by vitest's per-file
 * transform.
 */
export { LIGHT2D, BLEND_MIX, SHADOWED_LIGHT_TYPES, TEXTURE_LAYER_MASK };
const SHADOWED = new Uint8Array(8);
for (const type of SHADOWED_LIGHT_TYPES) SHADOWED[type] = 1;
/**
 * The grouping keeps every entity the GPU could draw, and a few more: the
 * cull's sphere-frustum test with a slightly larger radius. A receiver or a
 * caster the GPU draws but the CPU left out of the keys could land in a group
 * it was not keyed for. Lights are drawn from the light list, which takes the
 * exact test (round step 7): every listed light is inside this margin too, so
 * its mask is among the keys.
 */
const MARGIN_SCALE = 1.01;
const MARGIN_ADD = 1e-3;

/**
 * The layer field of a packed texture index (bits 0-15): `TEX_HANDLE_LAYER_MASK`.
 */
export function untexturedPredicate(input: Pick<LightGroupsInput, 'entityCount' | 'texIndices' | 'textureLayersUsed'>): (slot: number) => boolean {
  const tex = input.texIndices !== undefined && input.texIndices.length >= input.entityCount ? input.texIndices : null;
  const used = input.textureLayersUsed !== undefined && input.textureLayersUsed.length >= 8 ? input.textureLayersUsed : null;
  return (slot) => {
    if (tex === null) return false;
    const packed = tex[slot];
    const layer = packed & TEXTURE_LAYER_MASK;
    if (layer === 0) return true;
    if (used === null) return false;
    const tier = (packed >>> TEX_HANDLE_TIER_SHIFT) & TEX_HANDLE_TIER_MASK;
    return layer >= used[(packed >>> TEX_HANDLE_OVERFLOW_SHIFT) * 4 + (tier < 4 ? tier : 0)];
  };
}

/**
 * The primitive types whose shader samples the light buffer: the `lit` rows of
 * PRIMITIVE_LIBRARIES (Quad and Gradient), whose `<prefix>_fs` calls the
 * prelude's `applyLighting`. A receiver of any other type is drawn unlit
 * whatever its flag, so its layer needs no group. `light-groups.test.ts`
 * checks the table against what the composed modules' fs_main reaches.
 */
export const LIT_PRIMITIVE_TYPES: readonly number[] = PRIMITIVE_LIBRARIES.filter((l) => l.lit).map((l) => l.type);
const LIT = new Uint8Array(256);
for (const type of LIT_PRIMITIVE_TYPES) LIT[type] = 1;
for (let t = 7; t <= 11; t++) LIT[t] = 1;
for (let t = 64; t <= 127; t++) LIT[t] = 1;

/** A receiver's layer: the lowest set bit of its mask, 0 for mask 0. */
export function receiverLayer(mask: number): number {
  return mask === 0 ? 0 : 31 - Math.clz32(mask & -mask);
}

/**
 * The light list's order: blend class, then sortableZBits of the row's z (the
 * bits the GPU holds: a view over `bounds`, no float round trip, so -0 is +0
 * and a NaN has a fixed place), then the id, then the slot. Every key is an
 * integer and the slots are unique, so the comparator is a total order: one
 * sorted permutation, whatever the sort algorithm.
 */
const INSERTION_SORT_THRESHOLD = 64;

let orderScratchCap = 0;
let orderSlotsScratch = new Uint32Array(0);
let orderClsScratch = new Uint8Array(0);
let orderZKeyScratch = new Uint32Array(0);
let orderIdScratch = new Uint32Array(0);
let orderIdxAScratch = new Uint32Array(0);
let orderIdxBScratch = new Uint32Array(0);
const radixCounts = new Uint32Array(256);

function ensureOrderScratch(k: number): void {
  if (k <= orderScratchCap) return;
  let cap = Math.max(64, orderScratchCap);
  while (cap < k) cap *= 2;
  orderScratchCap = cap;
  orderSlotsScratch = new Uint32Array(cap);
  orderClsScratch = new Uint8Array(cap);
  orderZKeyScratch = new Uint32Array(cap);
  orderIdScratch = new Uint32Array(cap);
  orderIdxAScratch = new Uint32Array(cap);
  orderIdxBScratch = new Uint32Array(cap);
}

function radixPass32(
  src: Uint32Array,
  dst: Uint32Array,
  k: number,
  keys: Uint32Array,
  shift: number,
): void {
  radixCounts.fill(0);
  for (let j = 0; j < k; j++) {
    radixCounts[(keys[src[j]] >>> shift) & 0xff]++;
  }
  let pos = 0;
  for (let b = 0; b < 256; b++) {
    const c = radixCounts[b];
    radixCounts[b] = pos;
    pos += c;
  }
  for (let j = 0; j < k; j++) {
    const idx = src[j];
    const bucket = (keys[idx] >>> shift) & 0xff;
    dst[radixCounts[bucket]++] = idx;
  }
}

function orderLights(
  slots: readonly number[],
  renderMeta: Uint32Array,
  bounds: Float32Array,
  ids: Uint32Array | null,
): { lightOrder: Uint32Array<ArrayBuffer>; lightIds: Uint32Array<ArrayBuffer> } {
  const k = slots.length;
  const lightOrder = new Uint32Array(k);
  const lightIds = new Uint32Array(k);
  if (k === 0) return { lightOrder, lightIds };

  ensureOrderScratch(k);
  const zBits = new Uint32Array(bounds.buffer, bounds.byteOffset, bounds.length);
  const sBuf = orderSlotsScratch;
  const cls = orderClsScratch;
  const zKey = orderZKeyScratch;
  const id = orderIdScratch;
  let src = orderIdxAScratch;
  let dst = orderIdxBScratch;

  let sOr = 0;
  let sAnd = 0xffff_ffff;
  let zOr = 0;
  let zAnd = 0xffff_ffff;
  let iOr = 0;
  let iAnd = 0xffff_ffff;
  let ones = 0;

  for (let j = 0; j < k; j++) {
    const s = slots[j] >>> 0;
    const c = ((renderMeta[s * 2 + 1] >>> LIGHT_BLEND_SHIFT) & LIGHT_BLEND_MASK) === BLEND_MIX ? 1 : 0;
    const z = sortableZBits(zBits[s * 4 + 2]);
    const ext = (ids === null ? s : ids[s]) >>> 0;
    sBuf[j] = s;
    cls[j] = c;
    zKey[j] = z;
    id[j] = ext;
    src[j] = j;
    ones += c;
    sOr |= s;
    sAnd &= s;
    zOr |= z;
    zAnd &= z;
    iOr |= ext;
    iAnd &= ext;
  }

  if (k <= INSERTION_SORT_THRESHOLD) {
    for (let j = 1; j < k; j++) {
      const cur = src[j];
      const cCur = cls[cur];
      const zCur = zKey[cur];
      const iCur = id[cur];
      const sCur = sBuf[cur];
      let p = j - 1;
      while (p >= 0) {
        const prev = src[p];
        const cmp = (cls[prev] - cCur) || (zKey[prev] - zCur) || (id[prev] - iCur) || (sBuf[prev] - sCur);
        if (cmp <= 0) break;
        src[p + 1] = prev;
        p--;
      }
      src[p + 1] = cur;
    }
  } else {
    const sDiff = sOr ^ sAnd;
    for (let shift = 0; shift < 32; shift += 8) {
      if (((sDiff >>> shift) & 0xff) !== 0) {
        radixPass32(src, dst, k, sBuf, shift);
        const tmp = src; src = dst; dst = tmp;
      }
    }
    const iDiff = iOr ^ iAnd;
    for (let shift = 0; shift < 32; shift += 8) {
      if (((iDiff >>> shift) & 0xff) !== 0) {
        radixPass32(src, dst, k, id, shift);
        const tmp = src; src = dst; dst = tmp;
      }
    }
    const zDiff = zOr ^ zAnd;
    for (let shift = 0; shift < 32; shift += 8) {
      if (((zDiff >>> shift) & 0xff) !== 0) {
        radixPass32(src, dst, k, zKey, shift);
        const tmp = src; src = dst; dst = tmp;
      }
    }
    if (ones > 0 && ones < k) {
      let p0 = 0;
      let p1 = k - ones;
      for (let j = 0; j < k; j++) {
        const idx = src[j];
        if (cls[idx] === 0) dst[p0++] = idx;
        else dst[p1++] = idx;
      }
      const tmp = src; src = dst; dst = tmp;
    }
  }

  for (let j = 0; j < k; j++) {
    const idx = src[j];
    lightOrder[j] = sBuf[idx];
    lightIds[j] = id[idx];
  }
  return { lightOrder, lightIds };
}

export function deriveLightGroups(input: LightGroupsInput): LightGroups {
  const { entityCount, renderMeta, primParams, bounds } = input;
  const planes = extractFrustumPlanes(input.cameraViewProjection);
  const oversize = Number.isFinite(input.sdfOversize) && (input.sdfOversize as number) > 1 ? (input.sdfOversize as number) : 1;
  let sdfPlanes = planes;
  if (oversize > 1) {
    let scaleX = 2 * oversize - 1;
    let scaleY = scaleX;
    if (input.canvasWidth && input.canvasHeight && input.canvasWidth > 0 && input.canvasHeight > 0) {
      const rect = computeSdfRect(input.canvasWidth, input.canvasHeight, oversize, input.maxTextureDimension2D, input.bufferScale);
      scaleX = rect.scaleX;
      scaleY = rect.scaleY;
    }
    if (scaleX > 1 || scaleY > 1) {
      sdfPlanes = extractFrustumPlanes(widenViewProjection(input.cameraViewProjection, scaleX, scaleY));
    }
  }
  const inView = (i: number): boolean => isSphereInFrustum(
    planes, bounds[i * 4], bounds[i * 4 + 1], bounds[i * 4 + 2], bounds[i * 4 + 3] * MARGIN_SCALE + MARGIN_ADD,
  );
  const inSdfView = (i: number): boolean => isSphereInFrustum(
    sdfPlanes, bounds[i * 4], bounds[i * 4 + 1], bounds[i * 4 + 2], bounds[i * 4 + 3] * MARGIN_SCALE + MARGIN_ADD,
  );
  // All or nothing: a short column is a transport bug, and mixing ids with
  // slots as keys would compare two numberings.
  const ids = input.entityIds !== undefined && input.entityIds.length >= entityCount ? input.entityIds : null;
  // The same all-or-nothing rule for the cookies (untexturedPredicate):
  // without a usable column every sprite light counts as textured.
  const untextured = untexturedPredicate(input);
  const listed: number[] = [];
  const occludersByType: number[][] = Array.from({ length: LIGHT2D }, () => []);

  const lightMasks = new Set<number>();
  const occluderMasks = new Set<number>();
  let shadowedLayers = 0;
  let receiverLayers = 0;
  let multiBitReceiver = false;
  let shadowedGlobalLight = false;
  let untexturedSpriteLight = false;

  const processLight = (i: number, word: number): void => {
    const mask = (word >>> LIGHT_MASK_SHIFT) & LIGHT_MASK_MASK;
    // The cull's own test, radius as is: the light list decides what is drawn.
    const drawn = isSphereInFrustum(planes, bounds[i * 4], bounds[i * 4 + 1], bounds[i * 4 + 2], bounds[i * 4 + 3]);
    // `drawn ||` keeps every listed light among the keys, whatever its radius.
    if (!drawn && !inView(i)) return;
    if (drawn) listed.push(i);
    lightMasks.add(mask);
    // The shader's gate (shadowedLightType in light-accum.wgsl): point,
    // spot, directional or sprite, with a shadow strength above 0. A global
    // light's strength is ignored there: flag it for the renderer's warning.
    const type = (word >>> LIGHT_TYPE_SHIFT) & LIGHT_TYPE_MASK;
    // Listed only, as LightAccumStage gets the lights: the renderer's warning.
    if (drawn && type === SPRITE && untextured(i)) untexturedSpriteLight = true;
    const strength = Math.min(Math.max(primParams[i * 8 + 7], 0), 1);
    if (strength > 0) {
      if (SHADOWED[type] === 1) {
        // Only a light that reads the flood asks for one, and none does
        // with a range of 0 or less: sunShadow returns before its first SDF
        // read, fs_main discards every point or spot pixel at d >= range
        // before its march, and vs_main drops such a sprite light. Nor does
        // a sprite light untexturedPredicate flags: vs_main drops layer 0,
        // fs_main discards a layer past its array, and a layer this renderer
        // never loaded holds no cookie (zeroes, or ASTC's error colour, which
        // the dev warning reports).
        if (primParams[i * 8 + 3] > 0 && (type !== SPRITE || !untextured(i))) shadowedLayers |= mask;
      } else if (type === GLOBAL) {
        shadowedGlobalLight = true;
      }
    }
  };

  const ers = input.entityRenderState;
  const maxSdfSets = Math.max(1, Math.trunc(input.maxSdfSets ?? 16));
  const { lightSlots, occluderSlots, receiverSlots } = input;
  if (lightSlots !== undefined && occluderSlots !== undefined && receiverSlots !== undefined) {
    for (let k = 0; k < lightSlots.length; k++) {
      const i = lightSlots[k];
      if (i >= entityCount) continue;
      const word = renderMeta[i * 2 + 1];
      if ((word & HIDDEN_BIT) !== 0) continue;
      if ((word & PRIM_TYPE_MASK) !== LIGHT2D) continue;
      processLight(i, word);
    }

    for (let k = 0; k < occluderSlots.length; k++) {
      const i = occluderSlots[k];
      if (i >= entityCount) continue;
      const word = renderMeta[i * 2 + 1];
      if ((word & HIDDEN_BIT) !== 0) continue;
      const rawPrim = word & PRIM_TYPE_MASK;
      if (rawPrim === LIGHT2D) continue;
      if ((word & CASTS_SHADOW) !== 0 && inSdfView(i)) {
        const override = ers && ids ? ers.getEntry(ids[i])?.occluderLayers : undefined;
        const mask = override !== undefined ? override : ((word >>> LIGHT_MASK_SHIFT) & LIGHT_MASK_MASK);
        occluderMasks.add(mask === 0 ? LIGHT_MASK_MASK : mask);
        if (rawPrim < LIGHT2D) occludersByType[rawPrim].push(i);
      }
    }
    // Preserve ascending slot order across compacted O(1) swap-remove ordering.
    for (let t = 0; t < LIGHT2D; t++) {
      if (occludersByType[t].length > 1) occludersByType[t].sort((a, b) => a - b);
    }

    for (let k = 0; k < receiverSlots.length; k++) {
      const i = receiverSlots[k];
      if (i >= entityCount) continue;
      const word = renderMeta[i * 2 + 1];
      if ((word & HIDDEN_BIT) !== 0) continue;
      const rawPrim = word & PRIM_TYPE_MASK;
      if (rawPrim === LIGHT2D) continue;
      if ((word & RECEIVES_LIGHT) !== 0 && LIT[rawPrim] === 1) {
        const override = ers && ids ? ers.getEntry(ids[i])?.receiverLayers : undefined;
        const mask = override !== undefined ? override : ((word >>> LIGHT_MASK_SHIFT) & LIGHT_MASK_MASK);
        if ((mask & (mask - 1)) !== 0) multiBitReceiver = true;
        const bit = 1 << receiverLayer(mask);
        if ((receiverLayers & bit) === 0 && inView(i)) receiverLayers |= bit;
      }
    }
  } else {
    for (let i = 0; i < entityCount; i++) {
      const word = renderMeta[i * 2 + 1];
      if ((word & HIDDEN_BIT) !== 0) continue;
      const baseMask = (word >>> LIGHT_MASK_SHIFT) & LIGHT_MASK_MASK;
      const rawPrim = word & PRIM_TYPE_MASK;
      if (rawPrim === LIGHT2D) {
        processLight(i, word);
        continue;
      }
      const entry = ers && ids ? ers.getEntry(ids[i]) : undefined;
      // Shadow casters use the widened SDF frustum (`inSdfView`) so off-screen
      // occluders inside the oversize margin still split groups and enter `occluderOrder`.
      if ((word & CASTS_SHADOW) !== 0 && inSdfView(i)) {
        const occMask = entry?.occluderLayers !== undefined ? entry.occluderLayers : baseMask;
        occluderMasks.add(occMask === 0 ? LIGHT_MASK_MASK : occMask);
        if (rawPrim < LIGHT2D) occludersByType[rawPrim].push(i);
      }
      if ((word & RECEIVES_LIGHT) !== 0 && LIT[rawPrim] === 1) {
        // A layer nobody on screen samples would still get a group, and its own
        // SDF set if the casters in view split it off. Same conservative test
        // as lights, so every receiver the GPU draws keeps its layer mapped.
        const rcvMask = entry?.receiverLayers !== undefined ? entry.receiverLayers : baseMask;
        if ((rcvMask & (rcvMask - 1)) !== 0) multiBitReceiver = true;
        const bit = 1 << receiverLayer(rcvMask);
        if ((receiverLayers & bit) === 0 && inView(i)) receiverLayers |= bit;
      }
    }
  }

  const lights = [...lightMasks].sort((a, b) => a - b);
  const occluders = [...occluderMasks].sort((a, b) => a - b);
  const groups: LightGroup[] = [];
  const sdfSets: Array<{ occluderLayers: number }> = [];
  const groupByKey = new Map<string, number>();
  const setByKey = new Map<string, number>();
  const table = [0, 0];

  for (let layer = 0; layer < 16; layer++) {
    if (((receiverLayers >>> layer) & 1) === 0) continue;
    let lightKey = '';
    for (const m of lights) lightKey += (m >>> layer) & 1;
    // Casters matter only where a shadowed light arrives: elsewhere they would
    // split groups for nothing (Unity splits on any differing caster).
    let casterKey = '-';
    if (((shadowedLayers >>> layer) & 1) !== 0) {
      casterKey = '';
      for (const o of occluders) casterKey += (o >>> layer) & 1;
      // No caster shadows this layer: marching "no occluder" gives the same
      // light as an SDF flooded from an empty seed, for none of its ~1.8 ms.
      if (!casterKey.includes('1')) casterKey = '-';
    }
    const key = `${lightKey}|${casterKey}`;
    let group = groupByKey.get(key);
    if (group === undefined) {
      let set = -1;
      if (casterKey !== '-') {
        set = setByKey.get(casterKey) ?? -1;
        if (set === -1) {
          if (sdfSets.length >= maxSdfSets) {
            set = maxSdfSets - 1;
          } else {
            set = sdfSets.length;
            setByKey.set(casterKey, set);
            sdfSets.push({ occluderLayers: 0 });
          }
        }
      }
      group = groups.length;
      groupByKey.set(key, group);
      groups.push({ layers: 0, sdfSet: set });
    }
    groups[group].layers |= 1 << layer;
    const set = groups[group].sdfSet;
    if (set >= 0) sdfSets[set].occluderLayers |= 1 << layer;
    table[layer >> 3] = (table[layer >> 3] | (group << ((layer & 7) * 4))) >>> 0;
  }

  if (groups.length === 0) groups.push({ layers: 1, sdfSet: -1 });

  let totalOccluders = 0;
  for (let t = 0; t < LIGHT2D; t++) totalOccluders += occludersByType[t].length;
  const occluderOrder = new Uint32Array(totalOccluders);
  const occluderRanges: Array<readonly [number, number]> = [];
  let cursor = 0;
  for (let t = 0; t < LIGHT2D; t++) {
    const list = occludersByType[t];
    occluderRanges.push([cursor, list.length] as const);
    for (let k = 0; k < list.length; k++) occluderOrder[cursor++] = list[k];
  }

  return {
    groups,
    sdfSets,
    layerToGroup: [table[0] >>> 0, table[1] >>> 0],
    multiBitReceiver,
    shadowedGlobalLight,
    untexturedSpriteLight,
    lightMasks: lights,
    occluderMasks: occluders,
    ...orderLights(listed, renderMeta, bounds, ids),
    occluderOrder,
    occluderRanges,
  };
}

/**
 * The external ids of the listed sprite lights without a texture
 * (untexturedPredicate), in list order: the keys the renderer's dev warning
 * times, each light on its own, and the ids it names (round step 8,
 * `untexturedSpriteKeys`). Empty unless `entityIds` covers `entityCount` (a
 * slot is no id to name) and `texIndices` does (no rule without it).
 */
export function untexturedSpriteIds(groups: Pick<LightGroups, 'lightOrder' | 'lightIds'>, input: LightGroupsInput): number[] {
  if (input.entityIds === undefined || input.entityIds.length < input.entityCount) return [];
  const untextured = untexturedPredicate(input);
  const ids: number[] = [];
  for (let j = 0; j < groups.lightOrder.length; j++) {
    const slot = groups.lightOrder[j];
    if (((input.renderMeta[slot * 2 + 1] >>> LIGHT_TYPE_SHIFT) & LIGHT_TYPE_MASK) === SPRITE && untextured(slot)) ids.push(groups.lightIds[j]);
  }
  return ids;
}
