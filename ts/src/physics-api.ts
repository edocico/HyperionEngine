import type { BackpressuredProducer } from './backpressure';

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

/** `removed`: see {@link CollisionEvent.removed}; always false on a start. */
type CollisionCallback = (entityA: number, entityB: number, isSensor: boolean, removed: boolean) => void;
type ContactForceCallback = (entityA: number, entityB: number, force: number, dirX: number, dirY: number) => void;
/** `removed`: see {@link CollisionEvent.removed}; always false on an enter. */
type SensorCallback = (otherEntityId: number, removed: boolean) => void;

// ── WASM interface ─────────────────────────────────────────────

interface PhysicsWasmExports {
  memory: WebAssembly.Memory;
  engine_collision_events_ptr(): number;
  engine_collision_events_count(): number;
  engine_contact_force_events_ptr(): number;
  engine_contact_force_events_count(): number;
  engine_physics_raycast(ox: number, oy: number, dx: number, dy: number, max_toi: number): number;
  engine_physics_raycast_result_ptr(): number;
  engine_physics_overlap_aabb(min_x: number, min_y: number, max_x: number, max_y: number): number;
  engine_physics_overlap_circle(cx: number, cy: number, radius: number): number;
  engine_physics_overlap_results_ptr(): number;
  engine_character_grounded(entity_id: number): number;
  engine_character_sliding(entity_id: number): number;
}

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

// ── PhysicsAPI ─────────────────────────────────────────────────

export class PhysicsAPI {
  private _wasm: PhysicsWasmExports | null = null;
  private _producer: BackpressuredProducer | null = null;
  private _startCbs: CollisionCallback[] = [];
  private _endCbs: CollisionCallback[] = [];
  private _forceCbs: ContactForceCallback[] = [];
  private _sensorEnter = new Map<number, SensorCallback[]>();
  private _sensorExit = new Map<number, SensorCallback[]>();

  /** @internal Called by Hyperion when physics WASM build is loaded. */
  _init(wasm: PhysicsWasmExports): void {
    this._wasm = wasm;
  }

  /** @internal Called by Hyperion to wire the command producer for joint convenience methods. */
  _initProducer(producer: BackpressuredProducer): void {
    this._producer = producer;
  }

  // ── Joint convenience methods ──────────────────────────────

  /** Remove a joint. */
  removeJoint(joint: JointHandle): void {
    this._producer?.removeJoint(joint);
  }

  /** Set motor target velocity and max force on a joint. */
  setJointMotor(joint: JointHandle, targetVel: number, maxForce: number): void {
    this._producer?.setJointMotor(joint, targetVel, maxForce);
  }

  /** Set angular limits on a joint. */
  setJointLimits(joint: JointHandle, min: number, max: number): void {
    this._producer?.setJointLimits(joint, min, max);
  }

  /** Set spring stiffness and damping on a spring joint. */
  setSpringParams(joint: JointHandle, stiffness: number, damping: number): void {
    this._producer?.setSpringParams(joint, stiffness, damping);
  }

  /** Set anchor point on entity A of a joint. */
  setJointAnchorA(joint: JointHandle, ax: number, ay: number): void {
    this._producer?.setJointAnchorA(joint, ax, ay);
  }

  /** Set anchor point on entity B of a joint. */
  setJointAnchorB(joint: JointHandle, bx: number, by: number): void {
    this._producer?.setJointAnchorB(joint, bx, by);
  }

  /** Set runtime gravity `(gx, gy)` in world units/s². */
  setGravity(gx: number, gy: number): void {
    this._producer?.setGravity(gx, gy);
  }

  // ── Character Controller queries ───────────────────────────

  /** Returns true if the character is touching the ground. */
  isGrounded(entityId: number): boolean {
    if (!this._wasm) return false;
    return this._wasm.engine_character_grounded(entityId) === 1;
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
    this._producer?.setColliderEvents(entityId, collision, contactForce);
  }

  /** Returns true if the character is sliding down a slope. */
  isSlidingDownSlope(entityId: number): boolean {
    if (!this._wasm) return false;
    return this._wasm.engine_character_sliding(entityId) === 1;
  }

  onCollisionStart(cb: CollisionCallback): () => void {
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
    this._endCbs.push(cb);
    return () => { this._endCbs = this._endCbs.filter(c => c !== cb); };
  }

  onContactForce(cb: ContactForceCallback): () => void {
    this._forceCbs.push(cb);
    return () => { this._forceCbs = this._forceCbs.filter(c => c !== cb); };
  }

  onSensorEnter(sensorEntityId: number, cb: SensorCallback): () => void {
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

  /** @internal Called after engine_update in tick loop. Two-phase dispatch. */
  _dispatch(): void {
    if (!this._wasm) return;

    // Phase 1: Copy ALL data out of WASM memory (before any callbacks)
    const mem = this._wasm.memory.buffer;
    const colCount = this._wasm.engine_collision_events_count();
    const colEvents = colCount > 0
      ? drainCollisionEvents(mem, this._wasm.engine_collision_events_ptr(), colCount)
      : null;
    const forceCount = this._wasm.engine_contact_force_events_count();
    const forceEvents = forceCount > 0
      ? drainContactForceEvents(mem, this._wasm.engine_contact_force_events_ptr(), forceCount)
      : null;

    // Phase 2: Dispatch from copied data (WASM memory no longer referenced)
    if (colEvents) {
      const startCbs = [...this._startCbs];
      const endCbs = [...this._endCbs];
      for (const e of colEvents) {
        const cbs = e.started ? startCbs : endCbs;
        for (const cb of cbs) cb(e.entityA, e.entityB, e.isSensor, e.removed);

        if (e.isSensor) {
          const map = e.started ? this._sensorEnter : this._sensorExit;
          const cbsA = map.get(e.entityA);
          if (cbsA) for (const cb of cbsA) cb(e.entityB, e.removed);
          const cbsB = map.get(e.entityB);
          if (cbsB) for (const cb of cbsB) cb(e.entityA, e.removed);
        }
      }
    }

    if (forceEvents) {
      const forceCbs = [...this._forceCbs];
      for (const e of forceEvents) {
        for (const cb of forceCbs) cb(e.entityA, e.entityB, e.totalForceMagnitude, e.directionX, e.directionY);
      }
    }
  }

  raycast(ox: number, oy: number, dx: number, dy: number, maxDist: number): RaycastHit | null {
    if (!this._wasm) return null;
    const entityId = this._wasm.engine_physics_raycast(ox, oy, dx, dy, maxDist);
    if (entityId < 0) return null;
    const ptr = this._wasm.engine_physics_raycast_result_ptr();
    const dv = new DataView(this._wasm.memory.buffer);
    return {
      entityId,
      toi: dv.getFloat32(ptr, true),
      normalX: dv.getFloat32(ptr + 4, true),
      normalY: dv.getFloat32(ptr + 8, true),
    };
  }

  queryAABB(minX: number, minY: number, maxX: number, maxY: number): number[] {
    if (!this._wasm) return [];
    const count = this._wasm.engine_physics_overlap_aabb(minX, minY, maxX, maxY);
    if (count === 0) return [];
    const ptr = this._wasm.engine_physics_overlap_results_ptr();
    return Array.from(new Uint32Array(this._wasm.memory.buffer, ptr, count));
  }

  queryCircle(cx: number, cy: number, radius: number): number[] {
    if (!this._wasm) return [];
    const count = this._wasm.engine_physics_overlap_circle(cx, cy, radius);
    if (count === 0) return [];
    const ptr = this._wasm.engine_physics_overlap_results_ptr();
    return Array.from(new Uint32Array(this._wasm.memory.buffer, ptr, count));
  }

  /**
   * @internal Called by Hyperion when a despawned entity's id is RELEASED for
   * reuse — not at destroy(), so the last sensor exit, produced by the next
   * physics step, still reaches the callbacks registered for the old entity.
   */
  _forgetEntity(entityId: number): void {
    this._sensorEnter.delete(entityId);
    this._sensorExit.delete(entityId);
  }

  destroy(): void {
    this._wasm = null;
    this._producer = null;
    this._startCbs.length = 0;
    this._endCbs.length = 0;
    this._forceCbs.length = 0;
    this._sensorEnter.clear();
    this._sensorExit.clear();
  }
}
