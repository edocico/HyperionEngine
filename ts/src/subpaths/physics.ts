/// <reference types="@webgpu/types" preserve="true" />
/**
 * Modular physics subpath (`hyperion-engine/physics`) exposing Rapier2D APIs,
 * event drain helpers, wire constants, and lazy WASM loader.
 */
export { PhysicsAPI } from '../physics-api';
export type {
  CollisionEvent,
  ContactForceEvent,
  DetailedContactEvent,
  BrokenJointEvent,
  CharacterDetail,
  BodyState,
  ShapeCastHit,
  PointProjection,
  DistanceResult,
  CombineRule,
  MotorModel,
  ExtendedBodyType,
  IntegrationParamsConfig,
  ColliderExConfig,
  CharacterControllerExConfig,
  RaycastHit,
  JointHandle,
  CharacterControllerConfig,
  PhysicsPort,
} from '../physics-api';
export {
  drainCollisionEvents,
  drainContactForceEvents,
  drainDetailedContacts,
  drainBrokenJoints,
  drainCharacterDetails,
  DETAILED_FLAG_STARTED,
  DETAILED_FLAG_STOPPED,
  DETAILED_FLAG_SENSOR,
  DETAILED_FLAG_REMOVED,
  DETAILED_FLAG_FORCE,
  DETAILED_FLAG_TICK_DELIMITER,
  COMBINE_RULE_IDS,
  MOTOR_MODEL_IDS,
} from '../physics-api';
export {
  EMPTY_PHYSICS_FRAME,
  DETAILED_CONTACT_RECORD_BYTES,
  BROKEN_JOINT_RECORD_BYTES,
  CHARACTER_DETAIL_RECORD_BYTES,
  PHYSICS_SHAPE_KIND,
} from '../physics-wire';
export type {
  PhysicsFrame,
  PhysicsQueryOptions,
  PhysicsQueryRequest,
  PhysicsQueryResponse,
} from '../physics-wire';
export { PHYSICS_EXPORTS, loadEngineGlue } from '../wasm-loader';
export { wasmUrl as physicsWasmUrl } from '../wasm-asset-physics';

import { loadEngineGlue, type InitializedWasm } from '../wasm-loader';

/** Load and instantiate the full Rapier2D physics WASM build (`physics-2d`). */
export function loadPhysicsWasm(): Promise<InitializedWasm> {
  return loadEngineGlue('physics');
}
