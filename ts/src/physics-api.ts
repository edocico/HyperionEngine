import type { BackpressuredProducer } from './backpressure';
import type { WasmBuild } from './wasm-loader';
import {
  BROKEN_JOINT_RECORD_BYTES,
  CHARACTER_DETAIL_RECORD_BYTES,
  COLLISION_RECORD_BYTES,
  CONTACT_FORCE_RECORD_BYTES,
  DETAILED_CONTACT_RECORD_BYTES,
  PHYSICS_SHAPE_KIND,
  lookupCharacterState,
  type PhysicsFrame,
  type PhysicsQueryOptions,
  type PhysicsQueryRequest,
  type PhysicsQueryResponse,
} from './physics-wire';

/** Opaque handle to a physics joint. */
export interface JointHandle {
  readonly __brand: 'JointHandle';
  readonly _jointId: number;
  readonly _entityA: number;
}

/** Configuration for a character controller. All fields optional with defaults. */
export interface CharacterControllerConfig {
  /** Enable wall sliding. Default: true. */
  slide?: boolean;
  /** Max climbable slope angle in radians. Default: π/4 (45°). */
  maxSlopeClimbAngle?: number;
  /** Min slope angle before auto-sliding. Default: π/4 (45°). */
  minSlopeSlideAngle?: number;
  /** Autostep config, or false to disable. Default: disabled. */
  autostep?: {
    maxHeight: number;
    minWidth: number;
    includeDynamic?: boolean;
    relative?: boolean;
  } | false;
  /** Snap-to-ground distance, or false to disable. Default: 0.2 relative. */
  snapToGround?: number | false;
  /** Whether snapToGround distance is relative to shape. Default: true. */
  snapRelative?: boolean;
}

// ── Types ──────────────────────────────────────────────────────

export interface CollisionEvent {
  entityA: number;
  entityB: number;
  started: boolean;
  isSensor: boolean;
  /**
   * True on the end of a pair one of whose colliders left the simulation: its
   * entity was destroyed (or spawned again on a live id), or its collider or
   * body was destroyed or replaced. False when the colliders separated, and on
   * every start. Pair-level: it does not say which side left. (Rapier also
   * reports a disabled collider as removed; Hyperion never disables one.)
   */
  removed: boolean;
}

export interface ContactForceEvent {
  entityA: number;
  entityB: number;
  totalForceMagnitude: number;
  directionX: number;
  directionY: number;
}

export interface RaycastHit {
  entityId: number;
  toi: number;
  normalX: number;
  normalY: number;
}

/** C6.2 detailed contact record (`36` bytes from `engine_detailed_contacts_ptr`). */
export interface DetailedContactEvent {
  entityA: number;
  entityB: number;
  tick: number;
  flags: number;
  started: boolean;
  stopped: boolean;
  isSensor: boolean;
  removed: boolean;
  isForce: boolean;
  isTickDelimiter: boolean;
  pointX: number;
  pointY: number;
  normalX: number;
  normalY: number;
  value: number;
}

/** C6.2 broken joint notification (`16` bytes from `engine_broken_joints_ptr`). */
export interface BrokenJointEvent {
  jointId: number;
  entityA: number;
  entityB: number;
  impulse: number;
}

/** C6.2 per-character movement summary (`16` bytes from `engine_character_details_ptr`). */
export interface CharacterDetail {
  entityId: number;
  dx: number;
  dy: number;
  collisionCount: number;
}

/** C6.2 live rigid body state readback. */
export interface BodyState {
  vx: number;
  vy: number;
  angVel: number;
  mass: number;
  inertia: number;
  sleeping: boolean;
  enabled: boolean;
  bodyType: 'dynamic' | 'fixed' | 'kinematic' | 'kinematicVelocity';
}

export interface ShapeCastHit {
  entityId: number;
  toi: number;
  witness1X: number;
  witness1Y: number;
  witness2X: number;
  witness2Y: number;
  normalX: number;
  normalY: number;
}

export interface PointProjection {
  entityId: number;
  pointX: number;
  pointY: number;
  isInside: boolean;
  distance: number;
}

export interface DistanceResult {
  entityId: number;
  distance: number;
  pointX: number;
  pointY: number;
  isInside: boolean;
}

export type CombineRule = 'average' | 'min' | 'multiply' | 'max';
export type MotorModel = 'accelerationBased' | 'forceBased';
export type ExtendedBodyType = 'dynamic' | 'static' | 'kinematic' | 'kinematicVelocity';

export interface IntegrationParamsConfig {
  numSolverIterations?: number;
  numInternalPgsIterations?: number;
  maxCcdSubsteps?: number;
  normalizedAllowedLinearError?: number;
  normalizedPredictionDistance?: number;
  contactDampingRatio?: number;
  contactNaturalFrequency?: number;
}

export interface ColliderExConfig {
  shape:
    | 'circle'
    | 'box'
    | 'capsule'
    | 'capsuleY'
    | 'capsuleX'
    | 'segment'
    | 'roundCuboid'
    | 'halfSpace'
    | 'convexPolygon'
    | 'roundConvexPolygon'
    | 'polyline'
    | 'triMesh'
    | 'heightField'
    | 'compound';
  p0?: number;
  p1?: number;
  aux?: number;
  extra?: Uint8Array;
  append?: boolean;
  standalone?: boolean;
  oneWay?: boolean;
  conveyor?: boolean;
  sensor?: boolean;
  events?: { collision?: boolean; contactForce?: boolean };
}

export interface CharacterControllerExConfig {
  applyImpulsesToDynamic?: boolean;
  followMovingPlatform?: boolean;
  offset?: number;
  offsetRelative?: boolean;
  mass?: number;
}

export const DETAILED_FLAG_STARTED = 1 << 0;
export const DETAILED_FLAG_STOPPED = 1 << 1;
export const DETAILED_FLAG_SENSOR = 1 << 2;
export const DETAILED_FLAG_REMOVED = 1 << 3;
export const DETAILED_FLAG_FORCE = 1 << 4;
export const DETAILED_FLAG_TICK_DELIMITER = 1 << 5;

export const COMBINE_RULE_IDS: Record<CombineRule, number> = {
  average: 0,
  min: 1,
  multiply: 2,
  max: 3,
};

export const MOTOR_MODEL_IDS: Record<MotorModel, number> = {
  accelerationBased: 0,
  forceBased: 1,
};

/** `removed`: see {@link CollisionEvent.removed}; always false on a start. */
type CollisionCallback = (entityA: number, entityB: number, isSensor: boolean, removed: boolean) => void;
type ContactForceCallback = (entityA: number, entityB: number, force: number, dirX: number, dirY: number) => void;
type DetailedContactCallback = (event: DetailedContactEvent) => void;
type JointBreakCallback = (event: BrokenJointEvent) => void;
/** `removed`: see {@link CollisionEvent.removed}; always false on an enter. */
type SensorCallback = (otherEntityId: number, removed: boolean) => void;

/** Bridge/engine query & capability port supplied to `PhysicsAPI`. */
export interface PhysicsPort {
  readonly hasPhysics: boolean;
  readonly build: WasmBuild;
  query?(request: PhysicsQueryRequest): Promise<PhysicsQueryResponse>;
  onAbsentPhysics?(): void;
}

// ── WASM interface (removed in Task 8: wire moved to physics-wire.ts) ──

// ── Drain functions (Mode B/A seam) ────────────────────────────

const COLLISION_EVENT_SIZE = 12;
const CONTACT_FORCE_EVENT_SIZE = 20;

/**
 * Parses `count` collision records of 12 bytes at `ptr` (Rust's
 * `HyperionCollisionEvent`, `#[repr(C)]`): entity_a u32 at 0, entity_b u32 at
 * 4, event_type u8 at 8 (0 started, 1 stopped), is_sensor u8 at 9, removed u8
 * at 10, a pad byte at 11. Any non-zero byte 10 reads as removed, so bits that
 * name the side that left can be added later.
 */
export function drainCollisionEvents(
  memory: ArrayBuffer, ptr: number, count: number,
): CollisionEvent[] {
  if (count === 0) return [];
  const dv = new DataView(memory);
  const events: CollisionEvent[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const off = ptr + i * COLLISION_EVENT_SIZE;
    events[i] = {
      entityA: dv.getUint32(off, true),
      entityB: dv.getUint32(off + 4, true),
      started: dv.getUint8(off + 8) === 0,
      isSensor: dv.getUint8(off + 9) !== 0,
      removed: dv.getUint8(off + 10) !== 0,
    };
  }
  return events;
}

export function drainContactForceEvents(
  memory: ArrayBuffer, ptr: number, count: number,
): ContactForceEvent[] {
  if (count === 0) return [];
  const dv = new DataView(memory);
  const events: ContactForceEvent[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const off = ptr + i * CONTACT_FORCE_EVENT_SIZE;
    events[i] = {
      entityA: dv.getUint32(off, true),
      entityB: dv.getUint32(off + 4, true),
      totalForceMagnitude: dv.getFloat32(off + 8, true),
      directionX: dv.getFloat32(off + 12, true),
      directionY: dv.getFloat32(off + 16, true),
    };
  }
  return events;
}

export function drainDetailedContacts(
  memory: ArrayBuffer, ptr: number, count: number,
): DetailedContactEvent[] {
  if (count === 0) return [];
  const dv = new DataView(memory);
  const out: DetailedContactEvent[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const off = ptr + i * DETAILED_CONTACT_RECORD_BYTES;
    const flags = dv.getUint32(off + 12, true);
    out[i] = {
      entityA: dv.getUint32(off, true),
      entityB: dv.getUint32(off + 4, true),
      tick: dv.getUint32(off + 8, true),
      flags,
      started: (flags & DETAILED_FLAG_STARTED) !== 0,
      stopped: (flags & DETAILED_FLAG_STOPPED) !== 0,
      isSensor: (flags & DETAILED_FLAG_SENSOR) !== 0,
      removed: (flags & DETAILED_FLAG_REMOVED) !== 0,
      isForce: (flags & DETAILED_FLAG_FORCE) !== 0,
      isTickDelimiter: (flags & DETAILED_FLAG_TICK_DELIMITER) !== 0,
      pointX: dv.getFloat32(off + 16, true),
      pointY: dv.getFloat32(off + 20, true),
      normalX: dv.getFloat32(off + 24, true),
      normalY: dv.getFloat32(off + 28, true),
      value: dv.getFloat32(off + 32, true),
    };
  }
  return out;
}

export function drainBrokenJoints(
  memory: ArrayBuffer, ptr: number, count: number,
): BrokenJointEvent[] {
  if (count === 0) return [];
  const dv = new DataView(memory);
  const out: BrokenJointEvent[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const off = ptr + i * BROKEN_JOINT_RECORD_BYTES;
    out[i] = {
      jointId: dv.getUint32(off, true),
      entityA: dv.getUint32(off + 4, true),
      entityB: dv.getUint32(off + 8, true),
      impulse: dv.getFloat32(off + 12, true),
    };
  }
  return out;
}

export function drainCharacterDetails(
  memory: ArrayBuffer, ptr: number, count: number,
): CharacterDetail[] {
  if (count === 0) return [];
  const dv = new DataView(memory);
  const out: CharacterDetail[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const off = ptr + i * CHARACTER_DETAIL_RECORD_BYTES;
    out[i] = {
      entityId: dv.getUint32(off, true),
      dx: dv.getFloat32(off + 4, true),
      dy: dv.getFloat32(off + 8, true),
      collisionCount: dv.getUint32(off + 12, true),
    };
  }
  return out;
}

// ── PhysicsAPI ─────────────────────────────────────────────────

export class PhysicsAPI {
  private _port: PhysicsPort | null = null;
  private _producer: BackpressuredProducer | null = null;
  private _characterStates = new Uint32Array(0);
  private _characterDetails = new Map<number, CharacterDetail>();
  private _startCbs: CollisionCallback[] = [];
  private _endCbs: CollisionCallback[] = [];
  private _forceCbs: ContactForceCallback[] = [];
  private _detailedCbs: DetailedContactCallback[] = [];
  private _jointBreakCbs: JointBreakCallback[] = [];
  private _sensorEnter = new Map<number, SensorCallback[]>();
  private _sensorExit = new Map<number, SensorCallback[]>();
  private _failingCallbacks = new WeakSet<Function>();
  private _destroyed = false;
  private _warnedAbsent = false;

  /** @internal Called by Hyperion to bind bridge capability & query port. */
  _initPort(port: PhysicsPort | null): void {
    this._port = port;
  }

  /** @internal Called by Hyperion to wire the command producer for joint convenience methods. */
  _initProducer(producer: BackpressuredProducer): void {
    this._producer = producer;
  }

  private _absentPhysicsMessage(): string {
    const build = this._port?.build ?? 'core';
    return `Physics query failed: loaded WASM build '${build}' lacks physics-2d. Pass physics: '2d' to Hyperion.create() (rebuild with: npm --prefix ts run build:wasm:physics).`;
  }

  private _notifyAbsentPhysics(): void {
    if (this._destroyed || this._port?.hasPhysics) return;
    if (this._port?.onAbsentPhysics) {
      this._port.onAbsentPhysics();
      return;
    }
    if (this._warnedAbsent) return;
    this._warnedAbsent = true;
    if (typeof __DEV__ === 'undefined' || !__DEV__) return;
    const build = this._port?.build ?? 'core';
    console.warn(
      `[Hyperion] Physics API used on WASM build '${build}' without physics-2d. Pass physics: '2d' to Hyperion.create() to enable 2D physics.`,
    );
  }

  private _invokeSafe(cb: Function, invoke: () => void): void {
    try {
      invoke();
      this._failingCallbacks.delete(cb);
    } catch (err) {
      if (!this._failingCallbacks.has(cb)) {
        this._failingCallbacks.add(cb);
        console.error('[Hyperion] Physics callback threw an error:', err);
      }
    }
  }

  // ── Joint convenience methods ──────────────────────────────

  /** Remove a joint. */
  removeJoint(joint: JointHandle): void {
    this._notifyAbsentPhysics();
    this._producer?.removeJoint(joint);
  }

  /** Set motor target velocity and max force on a joint. */
  setJointMotor(joint: JointHandle, targetVel: number, maxForce: number): void {
    this._notifyAbsentPhysics();
    this._producer?.setJointMotor(joint, targetVel, maxForce);
  }

  /** Set angular limits on a joint. */
  setJointLimits(joint: JointHandle, min: number, max: number): void {
    this._notifyAbsentPhysics();
    this._producer?.setJointLimits(joint, min, max);
  }

  /** Set spring stiffness and damping on a spring joint. */
  setSpringParams(joint: JointHandle, stiffness: number, damping: number): void {
    this._notifyAbsentPhysics();
    this._producer?.setSpringParams(joint, stiffness, damping);
  }

  /** Set anchor point on entity A of a joint. */
  setJointAnchorA(joint: JointHandle, ax: number, ay: number): void {
    this._notifyAbsentPhysics();
    this._producer?.setJointAnchorA(joint, ax, ay);
  }

  /** Set anchor point on entity B of a joint. */
  setJointAnchorB(joint: JointHandle, bx: number, by: number): void {
    this._notifyAbsentPhysics();
    this._producer?.setJointAnchorB(joint, bx, by);
  }

  /** Set runtime gravity `(gx, gy)` in world units/s². */
  setGravity(gx: number, gy: number): void {
    this._notifyAbsentPhysics();
    this._producer?.setGravity(gx, gy);
  }

  // ── C6.2: Extended joint & solver config ─────────────────────

  setIntegrationParams(config: IntegrationParamsConfig): void {
    this._notifyAbsentPhysics();
    if (!this._producer) return;
    if (config.numSolverIterations !== undefined) this._producer.setIntegrationParams(0, config.numSolverIterations);
    if (config.numInternalPgsIterations !== undefined) this._producer.setIntegrationParams(1, config.numInternalPgsIterations);
    if (config.maxCcdSubsteps !== undefined) this._producer.setIntegrationParams(2, config.maxCcdSubsteps);
    if (config.normalizedAllowedLinearError !== undefined) this._producer.setIntegrationParams(3, config.normalizedAllowedLinearError);
    if (config.normalizedPredictionDistance !== undefined) this._producer.setIntegrationParams(4, config.normalizedPredictionDistance);
    if (config.contactDampingRatio !== undefined || config.contactNaturalFrequency !== undefined) {
      this._producer.setIntegrationParams(5, config.contactDampingRatio ?? 0.3, config.contactNaturalFrequency ?? 30);
    }
  }

  createDistanceJoint(entityA: number, entityB: number, distance: number): JointHandle | null {
    this._notifyAbsentPhysics();
    return this._producer ? this._producer.createJointEx(entityA, entityB, 5, distance) : null;
  }

  createPinSlotJoint(entityA: number, entityB: number, axisAngleRad = 0): JointHandle | null {
    this._notifyAbsentPhysics();
    return this._producer ? this._producer.createJointEx(entityA, entityB, 6, axisAngleRad) : null;
  }

  setJointContactsEnabled(joint: JointHandle, enabled: boolean): void {
    this._notifyAbsentPhysics();
    this._producer?.setJointEx(joint, 0, enabled ? 1 : 0);
  }

  setJointMotorPosition(
    joint: JointHandle,
    axis: 'linX' | 'angX' | 'linY',
    targetPos: number,
    stiffness: number,
    damping?: number,
  ): void {
    this._notifyAbsentPhysics();
    const axisId = axis === 'angX' ? 1 : axis === 'linY' ? 2 : 0;
    this._producer?.setJointEx(joint, 1, axisId, 0, targetPos, stiffness);
    if (damping !== undefined) {
      this._producer?.setJointEx(joint, 5, axisId, 0, stiffness, damping);
    }
  }

  setJointMotorModel(joint: JointHandle, axis: 'linX' | 'angX' | 'linY', model: MotorModel): void {
    this._notifyAbsentPhysics();
    const axisId = axis === 'angX' ? 1 : axis === 'linY' ? 2 : 0;
    this._producer?.setJointEx(joint, 2, axisId, MOTOR_MODEL_IDS[model]);
  }

  setJointLocalFrameAngle(joint: JointHandle, body: 'a' | 'b', angleRad: number): void {
    this._notifyAbsentPhysics();
    this._producer?.setJointEx(joint, 3, body === 'b' ? 1 : 0, 0, angleRad);
  }

  setJointBreakForce(joint: JointHandle, maxImpulse: number): void {
    this._notifyAbsentPhysics();
    this._producer?.setJointEx(joint, 4, 0, 0, maxImpulse);
  }

  getCharacterDetail(entityId: number): CharacterDetail | null {
    if (!this._port?.hasPhysics) {
      this._notifyAbsentPhysics();
      return null;
    }
    return this._characterDetails.get(entityId) ?? null;
  }

  // ── Character Controller queries ───────────────────────────

  /** Returns true if the character is touching the ground. */
  isGrounded(entityId: number): boolean {
    if (!this._port?.hasPhysics) {
      this._notifyAbsentPhysics();
      return false;
    }
    return (lookupCharacterState(this._characterStates, entityId) & 1) !== 0;
  }

  /**
   * Enable Rapier event reporting for an entity's collider.
   *
   * Colliders are created with events OFF, so a callback registered through
   * `onCollisionStart` / `onSensorEnter` / `onContactForce` never fires for an
   * entity that has not opted in. `EntityHandle.collider({ sensor: true })`
   * opts in automatically, since a silent sensor is useless.
   */
  enableEvents(entityId: number, collision = true, contactForce = false): void {
    this._notifyAbsentPhysics();
    this._producer?.setColliderEvents(entityId, collision, contactForce);
  }

  /** Returns true if the character is sliding down a slope. */
  isSlidingDownSlope(entityId: number): boolean {
    if (!this._port?.hasPhysics) {
      this._notifyAbsentPhysics();
      return false;
    }
    return (lookupCharacterState(this._characterStates, entityId) & 2) !== 0;
  }

  onCollisionStart(cb: CollisionCallback): () => void {
    this._notifyAbsentPhysics();
    this._startCbs.push(cb);
    return () => { this._startCbs = this._startCbs.filter(c => c !== cb); };
  }

  /**
   * Called when two colliders stop touching, with `removed` last: true when a
   * collider of the pair left the simulation, false when they separated (see
   * {@link CollisionEvent.removed}). A collider replaced in place gives this
   * end, then a new start, in the same update.
   */
  onCollisionEnd(cb: CollisionCallback): () => void {
    this._notifyAbsentPhysics();
    this._endCbs.push(cb);
    return () => { this._endCbs = this._endCbs.filter(c => c !== cb); };
  }

  onContactForce(cb: ContactForceCallback): () => void {
    this._notifyAbsentPhysics();
    this._forceCbs.push(cb);
    return () => { this._forceCbs = this._forceCbs.filter(c => c !== cb); };
  }

  onDetailedContact(cb: DetailedContactCallback): () => void {
    this._notifyAbsentPhysics();
    this._detailedCbs.push(cb);
    return () => { this._detailedCbs = this._detailedCbs.filter(c => c !== cb); };
  }

  onJointBreak(cb: JointBreakCallback): () => void {
    this._notifyAbsentPhysics();
    this._jointBreakCbs.push(cb);
    return () => { this._jointBreakCbs = this._jointBreakCbs.filter(c => c !== cb); };
  }

  onSensorEnter(sensorEntityId: number, cb: SensorCallback): () => void {
    this._notifyAbsentPhysics();
    const arr = this._sensorEnter.get(sensorEntityId) ?? [];
    arr.push(cb);
    this._sensorEnter.set(sensorEntityId, arr);
    return () => {
      const a = this._sensorEnter.get(sensorEntityId);
      if (a) {
        const filtered = a.filter(c => c !== cb);
        if (filtered.length === 0) this._sensorEnter.delete(sensorEntityId);
        else this._sensorEnter.set(sensorEntityId, filtered);
      }
    };
  }

  /**
   * Called when a collider stops touching the sensor `sensorEntityId`, with
   * the other entity and `removed` last: true when a collider of the pair left
   * the simulation (a collected pickup, or the visitor destroyed), false when
   * it moved out (see {@link CollisionEvent.removed}).
   */
  onSensorExit(sensorEntityId: number, cb: SensorCallback): () => void {
    this._notifyAbsentPhysics();
    const arr = this._sensorExit.get(sensorEntityId) ?? [];
    arr.push(cb);
    this._sensorExit.set(sensorEntityId, arr);
    return () => {
      const a = this._sensorExit.get(sensorEntityId);
      if (a) {
        const filtered = a.filter(c => c !== cb);
        if (filtered.length === 0) this._sensorExit.delete(sensorEntityId);
        else this._sensorExit.set(sensorEntityId, filtered);
      }
    };
  }

  /**
   * @internal Called by Hyperion to dispatch one or more captured `PhysicsFrame`s
   * in FIFO order. Updates character states before each frame's callbacks run.
   */
  _dispatchFrames(frames: readonly PhysicsFrame[]): void {
    for (const frame of frames) {
      if (this._destroyed) return;

      this._characterStates = new Uint32Array(frame.characters);

      const colCount = Math.floor(frame.collisions.byteLength / COLLISION_RECORD_BYTES);
      const colEvents = colCount > 0 ? drainCollisionEvents(frame.collisions, 0, colCount) : null;
      const forceCount = Math.floor(frame.contactForces.byteLength / CONTACT_FORCE_RECORD_BYTES);
      const forceEvents = forceCount > 0 ? drainContactForceEvents(frame.contactForces, 0, forceCount) : null;

      if (colEvents) {
        const startCbs = [...this._startCbs];
        const endCbs = [...this._endCbs];
        for (const e of colEvents) {
          const cbs = e.started ? startCbs : endCbs;
          for (const cb of cbs) {
            if (this._destroyed) return;
            this._invokeSafe(cb, () => cb(e.entityA, e.entityB, e.isSensor, e.removed));
          }

          if (e.isSensor) {
            const map = e.started ? this._sensorEnter : this._sensorExit;
            const cbsA = map.get(e.entityA);
            if (cbsA) {
              for (const cb of [...cbsA]) {
                if (this._destroyed) return;
                this._invokeSafe(cb, () => cb(e.entityB, e.removed));
              }
            }
            const cbsB = map.get(e.entityB);
            if (cbsB) {
              for (const cb of [...cbsB]) {
                if (this._destroyed) return;
                this._invokeSafe(cb, () => cb(e.entityA, e.removed));
              }
            }
          }
        }
      }

      if (forceEvents) {
        const forceCbs = [...this._forceCbs];
        for (const e of forceEvents) {
          for (const cb of forceCbs) {
            if (this._destroyed) return;
            this._invokeSafe(cb, () => cb(e.entityA, e.entityB, e.totalForceMagnitude, e.directionX, e.directionY));
          }
        }
      }

      const cdetBuf = frame.characterDetails;
      if (cdetBuf && cdetBuf.byteLength >= CHARACTER_DETAIL_RECORD_BYTES) {
        const cdetCount = Math.floor(cdetBuf.byteLength / CHARACTER_DETAIL_RECORD_BYTES);
        for (const d of drainCharacterDetails(cdetBuf, 0, cdetCount)) {
          this._characterDetails.set(d.entityId, d);
        }
      }

      const detBuf = frame.detailedContacts;
      if (detBuf && detBuf.byteLength >= DETAILED_CONTACT_RECORD_BYTES && this._detailedCbs.length > 0) {
        const detCount = Math.floor(detBuf.byteLength / DETAILED_CONTACT_RECORD_BYTES);
        const detCbs = [...this._detailedCbs];
        for (const e of drainDetailedContacts(detBuf, 0, detCount)) {
          for (const cb of detCbs) {
            if (this._destroyed) return;
            this._invokeSafe(cb, () => cb(e));
          }
        }
      }

      const brkBuf = frame.brokenJoints;
      if (brkBuf && brkBuf.byteLength >= BROKEN_JOINT_RECORD_BYTES && this._jointBreakCbs.length > 0) {
        const brkCount = Math.floor(brkBuf.byteLength / BROKEN_JOINT_RECORD_BYTES);
        const brkCbs = [...this._jointBreakCbs];
        for (const e of drainBrokenJoints(brkBuf, 0, brkCount)) {
          for (const cb of brkCbs) {
            if (this._destroyed) return;
            this._invokeSafe(cb, () => cb(e));
          }
        }
      }
    }
  }

  private _runQuery(request: PhysicsQueryRequest): Promise<PhysicsQueryResponse> {
    if (this._destroyed) {
      return Promise.reject(new DOMException('Engine destroyed', 'AbortError'));
    }
    if (!this._port?.hasPhysics || !this._port.query) {
      this._notifyAbsentPhysics();
      return Promise.reject(new Error(this._absentPhysicsMessage()));
    }
    try {
      return Promise.resolve(this._port.query(request));
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }

  raycast(
    ox: number,
    oy: number,
    dx: number,
    dy: number,
    maxDist: number,
    options?: PhysicsQueryOptions,
  ): Promise<RaycastHit | null> {
    return this._runQuery({ type: 'raycast', ox, oy, dx, dy, maxToi: maxDist, options }).then((res) => {
      if (!res.ok) throw new Error(res.error);
      if (res.type !== 'raycast') throw new Error(`Unexpected physics query response type: ${res.type}`);
      return res.hit;
    });
  }

  queryAABB(
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
    options?: PhysicsQueryOptions,
  ): Promise<number[]> {
    return this._runQuery({ type: 'aabb', minX, minY, maxX, maxY, options }).then((res) => {
      if (!res.ok) throw new Error(res.error);
      if (res.type !== 'aabb') throw new Error(`Unexpected physics query response type: ${res.type}`);
      return res.entities;
    });
  }

  queryCircle(
    cx: number,
    cy: number,
    radius: number,
    options?: PhysicsQueryOptions,
  ): Promise<number[]> {
    return this._runQuery({ type: 'circle', cx, cy, radius, options }).then((res) => {
      if (!res.ok) throw new Error(res.error);
      if (res.type !== 'circle') throw new Error(`Unexpected physics query response type: ${res.type}`);
      return res.entities;
    });
  }

  bodyState(entityId: number): Promise<BodyState | null> {
    return this._runQuery({ type: 'bodyState', entityId }).then((res) => {
      if (!res.ok) throw new Error(res.error);
      if (res.type !== 'bodyState') throw new Error(`Unexpected physics query response type: ${res.type}`);
      return res.state;
    });
  }

  raycastAll(
    ox: number,
    oy: number,
    dx: number,
    dy: number,
    maxDist: number,
    options?: PhysicsQueryOptions,
  ): Promise<RaycastHit[]> {
    return this._runQuery({ type: 'raycastAll', ox, oy, dx, dy, maxToi: maxDist, options }).then((res) => {
      if (!res.ok) throw new Error(res.error);
      if (res.type !== 'raycastAll') throw new Error(`Unexpected physics query response type: ${res.type}`);
      return res.hits;
    });
  }

  castShape(
    shape: string | number,
    px: number,
    py: number,
    rot: number,
    p0: number,
    p1: number,
    vx: number,
    vy: number,
    maxToi: number,
    options?: PhysicsQueryOptions,
  ): Promise<ShapeCastHit | null> {
    const shapeKind = typeof shape === 'number' ? shape : (PHYSICS_SHAPE_KIND[shape] ?? 0);
    return this._runQuery({
      type: 'castShape',
      shapeKind,
      px,
      py,
      rot,
      p0,
      p1,
      vx,
      vy,
      maxToi,
      options,
    }).then((res) => {
      if (!res.ok) throw new Error(res.error);
      if (res.type !== 'castShape') throw new Error(`Unexpected physics query response type: ${res.type}`);
      return res.hit;
    });
  }

  projectPoint(x: number, y: number, options?: PhysicsQueryOptions): Promise<PointProjection | null> {
    return this._runQuery({ type: 'projectPoint', x, y, options }).then((res) => {
      if (!res.ok) throw new Error(res.error);
      if (res.type !== 'projectPoint') throw new Error(`Unexpected physics query response type: ${res.type}`);
      return res.projection;
    });
  }

  queryPoint(x: number, y: number, options?: PhysicsQueryOptions): Promise<number[]> {
    return this._runQuery({ type: 'queryPoint', x, y, options }).then((res) => {
      if (!res.ok) throw new Error(res.error);
      if (res.type !== 'queryPoint') throw new Error(`Unexpected physics query response type: ${res.type}`);
      return res.entities;
    });
  }

  distance(x: number, y: number, options?: PhysicsQueryOptions): Promise<DistanceResult | null> {
    return this._runQuery({ type: 'distance', x, y, options }).then((res) => {
      if (!res.ok) throw new Error(res.error);
      if (res.type !== 'distance') throw new Error(`Unexpected physics query response type: ${res.type}`);
      return res.result;
    });
  }

  overlapShape(
    shape: string | number,
    px: number,
    py: number,
    rot: number,
    p0: number,
    p1: number,
    options?: PhysicsQueryOptions,
  ): Promise<number[]> {
    const shapeKind = typeof shape === 'number' ? shape : (PHYSICS_SHAPE_KIND[shape] ?? 0);
    return this._runQuery({
      type: 'overlapShape',
      shapeKind,
      px,
      py,
      rot,
      p0,
      p1,
      options,
    }).then((res) => {
      if (!res.ok) throw new Error(res.error);
      if (res.type !== 'overlapShape') throw new Error(`Unexpected physics query response type: ${res.type}`);
      return res.entities;
    });
  }

  /**
   * @internal Called by Hyperion when a despawned entity's id is RELEASED for
   * reuse — not at destroy(), so the last sensor exit, produced by the next
   * physics step, still reaches the callbacks registered for the old entity.
   */
  _forgetEntity(entityId: number): void {
    this._sensorEnter.delete(entityId);
    this._sensorExit.delete(entityId);
    this._characterDetails.delete(entityId);
  }

  /** @internal Clear runtime physics state & sensor subscriptions on engine clear/reset without destroying ports. */
  _clear(clearListeners: boolean): void {
    this._characterStates = new Uint32Array(0);
    this._characterDetails.clear();
    this._sensorEnter.clear();
    this._sensorExit.clear();
    if (clearListeners) {
      this._startCbs.length = 0;
      this._endCbs.length = 0;
      this._forceCbs.length = 0;
      this._detailedCbs.length = 0;
      this._jointBreakCbs.length = 0;
    }
  }

  destroy(): void {
    this._destroyed = true;
    this._port = null;
    this._producer = null;
    this._characterStates = new Uint32Array(0);
    this._characterDetails.clear();
    this._startCbs.length = 0;
    this._endCbs.length = 0;
    this._forceCbs.length = 0;
    this._detailedCbs.length = 0;
    this._jointBreakCbs.length = 0;
    this._sensorEnter.clear();
    this._sensorExit.clear();
  }
}
