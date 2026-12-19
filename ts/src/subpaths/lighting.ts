/// <reference types="@webgpu/types" preserve="true" />
/**
 * Modular 2D lighting subpath (`hyperion-engine/lighting`) exposing `LightingAPI`,
 * light-group derivation, and SDF geometry helpers.
 */
export { LightingAPI, DEFAULT_LIGHTING_QUALITY } from '../lighting-api';
export type { LightingBackend, LightingQuality } from '../lighting-api';
export type { LightOptions, LightType, LightBlendMode } from '../entity-handle';
export {
  deriveLightGroups,
  LIGHT2D,
  LIT_PRIMITIVE_TYPES,
  SHADOWED_LIGHT_TYPES,
} from '../render/light-groups';
export type { LightGroup, LightGroups, LightGroupsInput } from '../render/light-groups';
export {
  computeSdfRect,
  scaledResolution,
  halfResolution,
} from '../render/sdf-geometry';
export type { SdfRect } from '../render/sdf-geometry';
