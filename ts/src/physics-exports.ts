/**
 * Single source of truth for the physics WASM exports and their arities (step 8b, P4).
 *
 * Keep this module import-free and erasable-only TypeScript (no imports, no enums)
 * so Node verification scripts can import it directly with type stripping.
 */

export interface PhysicsExportSpec {
  readonly name: string;
  readonly arity: number;
}

/**
 * Exports required for a WASM build to provide `physics2d`, paired with the
 * wrapper/function arity (`fn.length`) expected after Task 6.
 */
export const PHYSICS_EXPORTS: readonly PhysicsExportSpec[] = [
  { name: 'engine_physics_configure', arity: 3 },
  { name: 'engine_collision_events_count', arity: 0 },
  { name: 'engine_collision_events_ptr', arity: 0 },
  { name: 'engine_contact_force_events_count', arity: 0 },
  { name: 'engine_contact_force_events_ptr', arity: 0 },
  { name: 'engine_physics_raycast', arity: 8 },
  { name: 'engine_physics_raycast_result_ptr', arity: 0 },
  { name: 'engine_physics_overlap_aabb', arity: 7 },
  { name: 'engine_physics_overlap_circle', arity: 6 },
  { name: 'engine_physics_overlap_results_ptr', arity: 0 },
  { name: 'engine_character_states_count', arity: 0 },
  { name: 'engine_character_states_ptr', arity: 0 },
];

export const DEV_TOOLS_EXPORT = 'engine_state_hash';
export const PHYSICS_DEBUG_EXPORT = 'engine_physics_debug_ptr';
