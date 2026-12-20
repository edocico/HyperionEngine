/// <reference types="@webgpu/types" preserve="true" />
/**
 * Modular lightweight physics subpath (`hyperion-engine/physics-lite`) for
 * collision, trigger, raycast, and castShape workloads without Rapier2D overhead.
 */
export { PhysicsAPI } from '../physics-api';
export type {
  CollisionEvent,
  ContactForceEvent,
  DetailedContactEvent,
  BodyState,
  ShapeCastHit,
  PointProjection,
  DistanceResult,
  CombineRule,
  ExtendedBodyType,
  ColliderExConfig,
  RaycastHit,
  PhysicsPort,
} from '../physics-api';
export {
  drainCollisionEvents,
  drainContactForceEvents,
  drainDetailedContacts,
  DETAILED_FLAG_STARTED,
  DETAILED_FLAG_STOPPED,
  DETAILED_FLAG_SENSOR,
  DETAILED_FLAG_REMOVED,
  DETAILED_FLAG_FORCE,
  DETAILED_FLAG_TICK_DELIMITER,
  COMBINE_RULE_IDS,
} from '../physics-api';
export {
  EMPTY_PHYSICS_FRAME,
  DETAILED_CONTACT_RECORD_BYTES,
  PHYSICS_SHAPE_KIND,
} from '../physics-wire';
export type {
  PhysicsFrame,
  PhysicsQueryOptions,
  PhysicsQueryRequest,
  PhysicsQueryResponse,
} from '../physics-wire';
export { PHYSICS_EXPORTS, loadEngineGlue } from '../wasm-loader';
export { wasmUrl as physicsLiteWasmUrl } from '../wasm-asset-physics-lite';

import { loadEngineGlue, type InitializedWasm } from '../wasm-loader';

/** Load and instantiate the lightweight `physics-lite` WASM build. */
export function loadPhysicsLiteWasm(): Promise<InitializedWasm> {
  return loadEngineGlue('physics-lite');
}
