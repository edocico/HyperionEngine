/** Engine WASM builds the facade can load (panel experiment, glob variant). */
export type EngineBuild = 'core' | 'physics-2d';

// Only the builds present at bundle time are in the map: a missing one is a
// runtime error for the config that asks for it, not a build error for all.
const GLUES = import.meta.glob(['../wasm/hyperion_core.js', '../wasm-physics/hyperion_core.js']);
const KEY: Record<EngineBuild, string> = {
  core: '../wasm/hyperion_core.js',
  'physics-2d': '../wasm-physics/hyperion_core.js',
};

export function importEngineGlue(build: EngineBuild): Promise<unknown> {
  const load = GLUES[KEY[build]];
  if (!load) return Promise.reject(new Error(`Hyperion: the '${build}' WASM build is not in this bundle (${KEY[build]})`));
  return load();
}
