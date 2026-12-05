/** Engine WASM builds the facade can load (panel experiment). */
export type EngineBuild = 'core' | 'physics-2d';

/** The wasm-bindgen glue of a build; each glue fetches its own .wasm next to itself. */
export function importEngineGlue(build: EngineBuild): Promise<unknown> {
  return build === 'physics-2d'
    ? import('../wasm-physics/hyperion_core.js')
    : import('../wasm/hyperion_core.js');
}
