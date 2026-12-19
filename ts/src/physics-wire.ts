import type {
  BodyState,
  DistanceResult,
  PointProjection,
  RaycastHit,
  ShapeCastHit,
} from './physics-api';

/**
 * Byte size of one `HyperionCollisionEvent` record in WASM linear memory.
 */
export const COLLISION_RECORD_BYTES = 12;

/**
 * Byte size of one `HyperionContactForceEvent` record in WASM linear memory.
 */
export const CONTACT_FORCE_RECORD_BYTES = 20;

/**
 * Byte size of one `[entity_id: u32, bits: u32]` record in the sorted
 * character states table (`engine_character_states_ptr`).
 */
export const CHARACTER_STATE_RECORD_BYTES = 8;

/** Byte size of one `HyperionDetailedContact` record (`engine_detailed_contacts_ptr`, C6.2). */
export const DETAILED_CONTACT_RECORD_BYTES = 36;

/** Byte size of one `HyperionBrokenJoint` record (`engine_broken_joints_ptr`, C6.2). */
export const BROKEN_JOINT_RECORD_BYTES = 16;

/** Byte size of one `HyperionCharacterDetail` record (`engine_character_details_ptr`, C6.2). */
export const CHARACTER_DETAIL_RECORD_BYTES = 16;

const QUERY_EXCLUDE_SENSORS = 1;
const QUERY_USE_GROUPS = 2;
const QUERY_USE_EXCLUDE = 4;
const QUERY_EXCLUDE_FIXED = 8;
const QUERY_EXCLUDE_DYNAMIC = 16;
const QUERY_EXCLUDE_KINEMATIC = 32;

/** Shape discriminants shared with Rust `physics_ext.rs` and `physics_lite.rs`. */
export const PHYSICS_SHAPE_KIND: Record<string, number> = {
  circle: 0,
  box: 1,
  capsule: 2,
  capsuleY: 2,
  segment: 3,
  capsuleX: 4,
  roundCuboid: 5,
  halfSpace: 6,
  convexPolygon: 7,
  roundConvexPolygon: 8,
  polyline: 9,
  triMesh: 10,
  heightField: 11,
  compound: 12,
};

/**
 * Isolated per-tick physics outputs captured from WASM linear memory after
 * `engine_update`. Each buffer is an independent `.slice()` copy safe to hold
 * across memory growth or transfer across `MessagePort`/`Worker` boundaries.
 */
export interface PhysicsFrame {
  readonly collisions: ArrayBuffer;
  readonly contactForces: ArrayBuffer;
  readonly characters: ArrayBuffer;
  readonly detailedContacts?: ArrayBuffer;
  readonly brokenJoints?: ArrayBuffer;
  readonly characterDetails?: ArrayBuffer;
}

/** Shared empty physics frame (never passed directly to transfer lists). */
export const EMPTY_PHYSICS_FRAME: PhysicsFrame = {
  collisions: new ArrayBuffer(0),
  contactForces: new ArrayBuffer(0),
  characters: new ArrayBuffer(0),
  detailedContacts: new ArrayBuffer(0),
  brokenJoints: new ArrayBuffer(0),
  characterDetails: new ArrayBuffer(0),
};

/** Optional query filter parameters supported by raycast / overlap / extended queries. */
export interface PhysicsQueryOptions {
  /** Include sensor colliders in query hits/overlaps. Default: false. */
  includeSensors?: boolean;
  /** Interaction group bitmasks: low 16 bits membership, high 16 bits filter. */
  groups?: {
    membership: number;
    filter: number;
  };
  /** Entity ID whose rigid body should be excluded from results. */
  exclude?: number;
  /** Exclude fixed rigid bodies (and standalone colliders). */
  excludeFixed?: boolean;
  /** Exclude dynamic rigid bodies. */
  excludeDynamic?: boolean;
  /** Exclude kinematic rigid bodies. */
  excludeKinematic?: boolean;
  /** Treat shapes as solid interiors for `projectPoint`. Default: true. */
  solid?: boolean;
}

/** Packed wire tuple passed to WASM physics query exports. */
export interface EncodedQueryFilter {
  readonly flags: number;
  readonly groups: number;
  readonly exclude: number;
}

/** Discriminated union of physics spatial queries routed over a bridge/worker. */
export type PhysicsQueryRequest =
  | {
      readonly type: 'raycast';
      readonly ox: number;
      readonly oy: number;
      readonly dx: number;
      readonly dy: number;
      readonly maxToi: number;
      readonly options?: PhysicsQueryOptions;
    }
  | {
      readonly type: 'raycastAll';
      readonly ox: number;
      readonly oy: number;
      readonly dx: number;
      readonly dy: number;
      readonly maxToi: number;
      readonly options?: PhysicsQueryOptions;
    }
  | {
      readonly type: 'aabb';
      readonly minX: number;
      readonly minY: number;
      readonly maxX: number;
      readonly maxY: number;
      readonly options?: PhysicsQueryOptions;
    }
  | {
      readonly type: 'circle';
      readonly cx: number;
      readonly cy: number;
      readonly radius: number;
      readonly options?: PhysicsQueryOptions;
    }
  | {
      readonly type: 'bodyState';
      readonly entityId: number;
    }
  | {
      readonly type: 'castShape';
      readonly shapeKind: number;
      readonly px: number;
      readonly py: number;
      readonly rot: number;
      readonly p0: number;
      readonly p1: number;
      readonly vx: number;
      readonly vy: number;
      readonly maxToi: number;
      readonly options?: PhysicsQueryOptions;
    }
  | {
      readonly type: 'projectPoint';
      readonly x: number;
      readonly y: number;
      readonly options?: PhysicsQueryOptions;
    }
  | {
      readonly type: 'queryPoint';
      readonly x: number;
      readonly y: number;
      readonly options?: PhysicsQueryOptions;
    }
  | {
      readonly type: 'distance';
      readonly x: number;
      readonly y: number;
      readonly options?: PhysicsQueryOptions;
    }
  | {
      readonly type: 'overlapShape';
      readonly shapeKind: number;
      readonly px: number;
      readonly py: number;
      readonly rot: number;
      readonly p0: number;
      readonly p1: number;
      readonly options?: PhysicsQueryOptions;
    };

/** Response returned by `servePhysicsQuery` and bridge/worker query channels. */
export type PhysicsQueryResponse =
  | { readonly ok: true; readonly type: 'raycast'; readonly hit: RaycastHit | null }
  | { readonly ok: true; readonly type: 'raycastAll'; readonly hits: RaycastHit[] }
  | { readonly ok: true; readonly type: 'aabb' | 'circle' | 'queryPoint' | 'overlapShape'; readonly entities: number[] }
  | { readonly ok: true; readonly type: 'bodyState'; readonly state: BodyState | null }
  | { readonly ok: true; readonly type: 'castShape'; readonly hit: ShapeCastHit | null }
  | { readonly ok: true; readonly type: 'projectPoint'; readonly projection: PointProjection | null }
  | { readonly ok: true; readonly type: 'distance'; readonly result: DistanceResult | null }
  | { readonly ok: false; readonly error: string };

/** One physics query tagged with a bridge request id inside a worker batch. */
export interface BatchedPhysicsQuery {
  readonly id: number;
  readonly query: PhysicsQueryRequest;
}

/** One physics query reply tagged with its matching bridge request id. */
export interface BatchedPhysicsQueryResult {
  readonly id: number;
  readonly response: PhysicsQueryResponse;
}

/** True when a `PhysicsFrame` carries zero events and zero character controller states. */
export function isPhysicsFrameEmpty(frame: PhysicsFrame): boolean {
  return (
    frame.collisions.byteLength === 0 &&
    frame.contactForces.byteLength === 0 &&
    frame.characters.byteLength === 0 &&
    (frame.detailedContacts?.byteLength ?? 0) === 0 &&
    (frame.brokenJoints?.byteLength ?? 0) === 0 &&
    (frame.characterDetails?.byteLength ?? 0) === 0
  );
}

import type { PhysicsWireWasm } from './protocol.generated';

export type { PhysicsWireWasm };

/**
 * Capture collision events, contact force events, sorted character controller
 * states, and C6.2 detailed contact / broken joint / character detail buffers
 * into isolated `ArrayBuffer` slices.
 *
 * All WASM count/ptr exports run before `memory.buffer` is read once,
 * preventing detached-buffer errors if any export grows linear memory (P4).
 */
export function capturePhysicsFrame(glue: PhysicsWireWasm): PhysicsFrame {
  const colCount = glue.engine_collision_events_count() >>> 0;
  const colPtr = glue.engine_collision_events_ptr() >>> 0;
  const forceCount = glue.engine_contact_force_events_count() >>> 0;
  const forcePtr = glue.engine_contact_force_events_ptr() >>> 0;
  const charCount = glue.engine_character_states_count() >>> 0;
  const charPtr = glue.engine_character_states_ptr() >>> 0;
  const detCount = (glue.engine_detailed_contacts_count?.() ?? 0) >>> 0;
  const detPtr = (glue.engine_detailed_contacts_ptr?.() ?? 0) >>> 0;
  const brkCount = (glue.engine_broken_joints_count?.() ?? 0) >>> 0;
  const brkPtr = (glue.engine_broken_joints_ptr?.() ?? 0) >>> 0;
  const cdetCount = (glue.engine_character_details_count?.() ?? 0) >>> 0;
  const cdetPtr = (glue.engine_character_details_ptr?.() ?? 0) >>> 0;

  if (
    colCount === 0 &&
    forceCount === 0 &&
    charCount === 0 &&
    detCount === 0 &&
    brkCount === 0 &&
    cdetCount === 0
  ) {
    return EMPTY_PHYSICS_FRAME;
  }

  const buf = glue.memory.buffer;
  return {
    collisions:
      colCount > 0 && colPtr !== 0
        ? buf.slice(colPtr, colPtr + colCount * COLLISION_RECORD_BYTES)
        : new ArrayBuffer(0),
    contactForces:
      forceCount > 0 && forcePtr !== 0
        ? buf.slice(forcePtr, forcePtr + forceCount * CONTACT_FORCE_RECORD_BYTES)
        : new ArrayBuffer(0),
    characters:
      charCount > 0 && charPtr !== 0
        ? buf.slice(charPtr, charPtr + charCount * CHARACTER_STATE_RECORD_BYTES)
        : new ArrayBuffer(0),
    detailedContacts:
      detCount > 0 && detPtr !== 0
        ? buf.slice(detPtr, detPtr + detCount * DETAILED_CONTACT_RECORD_BYTES)
        : new ArrayBuffer(0),
    brokenJoints:
      brkCount > 0 && brkPtr !== 0
        ? buf.slice(brkPtr, brkPtr + brkCount * BROKEN_JOINT_RECORD_BYTES)
        : new ArrayBuffer(0),
    characterDetails:
      cdetCount > 0 && cdetPtr !== 0
        ? buf.slice(cdetPtr, cdetPtr + cdetCount * CHARACTER_DETAIL_RECORD_BYTES)
        : new ArrayBuffer(0),
  };
}

/**
 * Collect the non-empty transferable `ArrayBuffer`s backing a `PhysicsFrame`.
 */
export function physicsFrameTransferables(frame: PhysicsFrame): Transferable[] {
  const transfer: Transferable[] = [];
  if (frame.collisions.byteLength > 0) transfer.push(frame.collisions);
  if (frame.contactForces.byteLength > 0) transfer.push(frame.contactForces);
  if (frame.characters.byteLength > 0) transfer.push(frame.characters);
  if (frame.detailedContacts && frame.detailedContacts.byteLength > 0) transfer.push(frame.detailedContacts);
  if (frame.brokenJoints && frame.brokenJoints.byteLength > 0) transfer.push(frame.brokenJoints);
  if (frame.characterDetails && frame.characterDetails.byteLength > 0) transfer.push(frame.characterDetails);
  return transfer;
}

/**
 * Encode `PhysicsQueryOptions` into the `(flags, groups, exclude)` ABI tuple
 * decoded by `physics::build_query_filter` and `physics_ext::build_extended_query_filter`.
 */
export function encodeQueryFilter(options?: PhysicsQueryOptions): EncodedQueryFilter {
  let flags = options?.includeSensors ? 0 : QUERY_EXCLUDE_SENSORS;
  let groups = 0;
  let exclude = 0;

  if (options?.groups !== undefined) {
    flags |= QUERY_USE_GROUPS;
    groups = (((options.groups.filter & 0xffff) << 16) | (options.groups.membership & 0xffff)) >>> 0;
  }
  if (options?.exclude !== undefined) {
    const ex = options.exclude;
    if (Number.isInteger(ex) && ex >= 0 && ex <= 0xffffffff) {
      flags |= QUERY_USE_EXCLUDE;
      exclude = ex;
    }
  }
  if (options?.excludeFixed) flags |= QUERY_EXCLUDE_FIXED;
  if (options?.excludeDynamic) flags |= QUERY_EXCLUDE_DYNAMIC;
  if (options?.excludeKinematic) flags |= QUERY_EXCLUDE_KINEMATIC;

  return { flags, groups, exclude };
}

/**
 * Execute one spatial physics query against `glue` and copy its result out of
 * WASM linear memory. Any thrown WASM/runtime error is returned as `{ ok: false, error }`.
 */
export function servePhysicsQuery(
  glue: PhysicsWireWasm,
  query: PhysicsQueryRequest,
): PhysicsQueryResponse {
  try {
    if (query.type === 'bodyState') {
      const ok = glue.engine_physics_body_state(query.entityId) >>> 0;
      if (ok === 0) return { ok: true, type: 'bodyState', state: null };
      const ptr = glue.engine_physics_query_buf_ptr() >>> 0;
      const v = new Float32Array(glue.memory.buffer, ptr, 8);
      const bodyTypes: readonly BodyState['bodyType'][] = [
        'dynamic',
        'fixed',
        'kinematic',
        'kinematicVelocity',
      ];
      return {
        ok: true,
        type: 'bodyState',
        state: {
          vx: v[0],
          vy: v[1],
          angVel: v[2],
          mass: v[3],
          inertia: v[4],
          sleeping: v[5] !== 0,
          enabled: v[6] !== 0,
          bodyType: bodyTypes[v[7] | 0] ?? 'dynamic',
        },
      };
    }

    const { flags, groups, exclude } = encodeQueryFilter(query.options);

    if (query.type === 'raycast') {
      const entityId = glue.engine_physics_raycast(
        query.ox,
        query.oy,
        query.dx,
        query.dy,
        query.maxToi,
        flags,
        groups,
        exclude,
      );
      if (entityId < 0) {
        return { ok: true, type: 'raycast', hit: null };
      }
      const ptr = glue.engine_physics_raycast_result_ptr() >>> 0;
      const view = new Float32Array(glue.memory.buffer, ptr, 3);
      return {
        ok: true,
        type: 'raycast',
        hit: {
          entityId,
          toi: view[0],
          normalX: view[1],
          normalY: view[2],
        },
      };
    }

    if (query.type === 'raycastAll') {
      const count = glue.engine_physics_raycast_all(
        query.ox,
        query.oy,
        query.dx,
        query.dy,
        query.maxToi,
        flags,
        groups,
        exclude,
      ) >>> 0;
      if (count === 0) return { ok: true, type: 'raycastAll', hits: [] };
      const ptr = glue.engine_physics_query_buf_ptr() >>> 0;
      const dv = new DataView(glue.memory.buffer, ptr, count * 16);
      const hits: RaycastHit[] = new Array(count);
      for (let i = 0; i < count; i++) {
        const o = i * 16;
        hits[i] = {
          entityId: dv.getUint32(o, true),
          toi: dv.getFloat32(o + 4, true),
          normalX: dv.getFloat32(o + 8, true),
          normalY: dv.getFloat32(o + 12, true),
        };
      }
      return { ok: true, type: 'raycastAll', hits };
    }

    if (query.type === 'castShape') {
      const entityId = glue.engine_physics_cast_shape(
        query.shapeKind,
        query.px,
        query.py,
        query.rot,
        query.p0,
        query.p1,
        query.vx,
        query.vy,
        query.maxToi,
        flags,
        groups,
        exclude,
      );
      if (entityId < 0) return { ok: true, type: 'castShape', hit: null };
      const ptr = glue.engine_physics_query_buf_ptr() >>> 0;
      const v = new Float32Array(glue.memory.buffer, ptr, 7);
      return {
        ok: true,
        type: 'castShape',
        hit: {
          entityId,
          toi: v[0],
          witness1X: v[1],
          witness1Y: v[2],
          witness2X: v[3],
          witness2Y: v[4],
          normalX: v[5],
          normalY: v[6],
        },
      };
    }

    if (query.type === 'projectPoint') {
      const solid = query.options?.solid === false ? 0 : 1;
      const entityId = glue.engine_physics_project_point(
        query.x,
        query.y,
        solid,
        flags,
        groups,
        exclude,
      );
      if (entityId < 0) return { ok: true, type: 'projectPoint', projection: null };
      const ptr = glue.engine_physics_query_buf_ptr() >>> 0;
      const dv = new DataView(glue.memory.buffer, ptr, 16);
      return {
        ok: true,
        type: 'projectPoint',
        projection: {
          entityId,
          pointX: dv.getFloat32(0, true),
          pointY: dv.getFloat32(4, true),
          isInside: dv.getUint32(8, true) !== 0,
          distance: dv.getFloat32(12, true),
        },
      };
    }

    if (query.type === 'distance') {
      const entityId = glue.engine_physics_distance(query.x, query.y, flags, groups, exclude);
      if (entityId < 0) return { ok: true, type: 'distance', result: null };
      const ptr = glue.engine_physics_query_buf_ptr() >>> 0;
      const dv = new DataView(glue.memory.buffer, ptr, 16);
      return {
        ok: true,
        type: 'distance',
        result: {
          entityId,
          distance: dv.getFloat32(0, true),
          pointX: dv.getFloat32(4, true),
          pointY: dv.getFloat32(8, true),
          isInside: dv.getUint32(12, true) !== 0,
        },
      };
    }

    if (query.type === 'queryPoint' || query.type === 'overlapShape') {
      const count =
        query.type === 'queryPoint'
          ? glue.engine_physics_query_point(query.x, query.y, flags, groups, exclude) >>> 0
          : glue.engine_physics_overlap_shape(
              query.shapeKind,
              query.px,
              query.py,
              query.rot,
              query.p0,
              query.p1,
              flags,
              groups,
              exclude,
            ) >>> 0;
      if (count === 0) return { ok: true, type: query.type, entities: [] };
      const ptr = glue.engine_physics_query_buf_ptr() >>> 0;
      return {
        ok: true,
        type: query.type,
        entities: Array.from(new Uint32Array(glue.memory.buffer, ptr, count)),
      };
    }

    const count =
      query.type === 'aabb'
        ? glue.engine_physics_overlap_aabb(
            query.minX,
            query.minY,
            query.maxX,
            query.maxY,
            flags,
            groups,
            exclude,
          )
        : glue.engine_physics_overlap_circle(
            query.cx,
            query.cy,
            query.radius,
            flags,
            groups,
            exclude,
          );
    if (count === 0) {
      return { ok: true, type: query.type, entities: [] };
    }
    const ptr = glue.engine_physics_overlap_results_ptr() >>> 0;
    const view = new Uint32Array(glue.memory.buffer, ptr, count);
    return { ok: true, type: query.type, entities: Array.from(view) };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Binary-search a sorted `[entityId: u32, statusBits: u32]` character states table.
 * Returns `0` when the entity has no character controller entry.
 */
export function lookupCharacterState(characters: Uint32Array, entityId: number): number {
  let lo = 0;
  let hi = (characters.length >>> 1) - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const id = characters[mid * 2];
    if (id === entityId) return characters[mid * 2 + 1];
    if (id < entityId) lo = mid + 1;
    else hi = mid - 1;
  }
  return 0;
}
