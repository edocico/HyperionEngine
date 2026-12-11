import type { RaycastHit } from './physics-api';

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

const QUERY_EXCLUDE_SENSORS = 1;
const QUERY_USE_GROUPS = 2;
const QUERY_USE_EXCLUDE = 4;

/**
 * Isolated per-tick physics outputs captured from WASM linear memory after
 * `engine_update`. Each buffer is an independent `.slice()` copy safe to hold
 * across memory growth or transfer across `MessagePort`/`Worker` boundaries.
 */
export interface PhysicsFrame {
  readonly collisions: ArrayBuffer;
  readonly contactForces: ArrayBuffer;
  readonly characters: ArrayBuffer;
}

/** Shared empty physics frame (never passed directly to transfer lists). */
export const EMPTY_PHYSICS_FRAME: PhysicsFrame = {
  collisions: new ArrayBuffer(0),
  contactForces: new ArrayBuffer(0),
  characters: new ArrayBuffer(0),
};

/** Optional Rapier query filter parameters supported by raycast / overlap queries. */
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
    };

/** Response returned by `servePhysicsQuery` and bridge/worker query channels. */
export type PhysicsQueryResponse =
  | { readonly ok: true; readonly type: 'raycast'; readonly hit: RaycastHit | null }
  | { readonly ok: true; readonly type: 'aabb' | 'circle'; readonly entities: number[] }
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
    frame.characters.byteLength === 0
  );
}

/** Minimal WASM export surface used to capture physics frames and serve queries. */
export interface PhysicsWireWasm {
  engine_memory(): WebAssembly.Memory;
  engine_collision_events_count(): number;
  engine_collision_events_ptr(): number;
  engine_contact_force_events_count(): number;
  engine_contact_force_events_ptr(): number;
  engine_character_states_count(): number;
  engine_character_states_ptr(): number;
  engine_physics_raycast(
    ox: number,
    oy: number,
    dx: number,
    dy: number,
    maxToi: number,
    flags: number,
    groups: number,
    exclude: number,
  ): number;
  engine_physics_raycast_result_ptr(): number;
  engine_physics_overlap_aabb(
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
    flags: number,
    groups: number,
    exclude: number,
  ): number;
  engine_physics_overlap_circle(
    cx: number,
    cy: number,
    radius: number,
    flags: number,
    groups: number,
    exclude: number,
  ): number;
  engine_physics_overlap_results_ptr(): number;
}

/**
 * Capture collision events, contact force events, and sorted character controller
 * states into isolated `ArrayBuffer` slices.
 *
 * All WASM count/ptr exports run before `engine_memory().buffer` is read once,
 * preventing detached-buffer errors if any export grows linear memory (P4).
 */
export function capturePhysicsFrame(glue: PhysicsWireWasm): PhysicsFrame {
  const colCount = glue.engine_collision_events_count();
  const colPtr = glue.engine_collision_events_ptr();
  const forceCount = glue.engine_contact_force_events_count();
  const forcePtr = glue.engine_contact_force_events_ptr();
  const charCount = glue.engine_character_states_count();
  const charPtr = glue.engine_character_states_ptr();

  if (colCount === 0 && forceCount === 0 && charCount === 0) {
    return EMPTY_PHYSICS_FRAME;
  }

  const buf = glue.engine_memory().buffer;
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
  return transfer;
}

/**
 * Encode `PhysicsQueryOptions` into the `(flags, groups, exclude)` ABI tuple
 * decoded by `physics::build_query_filter` in Rust.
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
      const ptr = glue.engine_physics_raycast_result_ptr();
      const view = new Float32Array(glue.engine_memory().buffer, ptr, 3);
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
    const ptr = glue.engine_physics_overlap_results_ptr();
    const view = new Uint32Array(glue.engine_memory().buffer, ptr, count);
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
