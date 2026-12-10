import {
  PHYSICS_EXPORTS,
  DEV_TOOLS_EXPORT,
  PHYSICS_DEBUG_EXPORT,
  type PhysicsExportSpec,
} from './physics-exports';

export {
  PHYSICS_EXPORTS,
  DEV_TOOLS_EXPORT,
  PHYSICS_DEBUG_EXPORT,
  type PhysicsExportSpec,
};

export type WasmBuild = 'core' | 'physics';

export interface WasmFeatures {
  readonly physics2d: boolean;
  readonly devTools: boolean;
  readonly physicsDebug: boolean;
}

export const EMPTY_WASM_FEATURES: WasmFeatures = {
  physics2d: false,
  devTools: false,
  physicsDebug: false,
};

export type WasmBuildErrorReason = 'load' | 'missing-feature';

export interface WasmBuildErrorOptions {
  build: WasmBuild;
  reason: WasmBuildErrorReason;
  specifier: string;
  npmScript: string;
  cause?: unknown;
}

/**
 * Thrown when the requested WASM build fails to load or lacks a required
 * feature. `Hyperion.create()` rethrows this immediately instead of falling
 * back across execution modes (P3).
 */
export class WasmBuildError extends Error {
  readonly build: WasmBuild;
  readonly reason: WasmBuildErrorReason;
  readonly specifier: string;
  readonly npmScript: string;

  constructor(options: WasmBuildErrorOptions) {
    const action = options.reason === 'load'
      ? `Failed to load WASM build '${options.build}' (${options.specifier})`
      : `WASM build '${options.build}' is missing required physics-2d exports (${options.specifier})`;
    super(`${action}. Rebuild with: npm --prefix ts run ${options.npmScript}`, { cause: options.cause });
    this.name = 'WasmBuildError';
    this.build = options.build;
    this.reason = options.reason;
    this.specifier = options.specifier;
    this.npmScript = options.npmScript;
  }
}

/**
 * Thrown when a worker fails to start or crashes for reasons unrelated to
 * loading the WASM build. Triggers A -> B -> C mode fallback in `Hyperion.create()` (P3),
 * unless `canvasTransferred` is true (P16: canvas already committed to OffscreenCanvas).
 */
export class WorkerStartError extends Error {
  readonly canvasTransferred: boolean;

  constructor(message: string, options?: { cause?: unknown; canvasTransferred?: boolean }) {
    super(message, options);
    this.name = 'WorkerStartError';
    this.canvasTransferred = options?.canvasTransferred ?? false;
  }
}

export interface InitializedWasm {
  readonly glue: Record<string, unknown>;
  readonly output: unknown;
}

export type WasmLoader = (build: WasmBuild) => Promise<InitializedWasm>;

export type GlueImporters = Record<
  WasmBuild,
  () => Promise<Record<string, unknown> & { default(): Promise<unknown> }>
>;

export const BUILD_META: Record<WasmBuild, { specifier: string; npmScript: string }> = {
  core: { specifier: '../wasm/hyperion_core.js', npmScript: 'build:wasm' },
  physics: { specifier: '../wasm-physics/hyperion_core.js', npmScript: 'build:wasm:physics' },
};

const DEFAULT_IMPORTERS: GlueImporters = {
  core: () => import('./wasm-glue-core') as unknown as Promise<Record<string, unknown> & { default(): Promise<unknown> }>,
  physics: () => import('./wasm-glue-physics') as unknown as Promise<Record<string, unknown> & { default(): Promise<unknown> }>,
};

/**
 * Inspect a loaded WASM glue module (or `InitOutput`) to determine which
 * compile-time features are present, pinning export arities via `fn.length` (P4).
 */
export function featuresOf(exportsObj: unknown): WasmFeatures {
  if (!exportsObj || typeof exportsObj !== 'object') {
    return EMPTY_WASM_FEATURES;
  }
  const bag = exportsObj as Record<string, unknown>;
  const physics2d = PHYSICS_EXPORTS.every(({ name, arity }) => {
    const fn = bag[name];
    return typeof fn === 'function' && (fn as (...args: never[]) => unknown).length === arity;
  });
  const devTools = typeof bag[DEV_TOOLS_EXPORT] === 'function';
  const physicsDebug = typeof bag[PHYSICS_DEBUG_EXPORT] === 'function';
  return { physics2d, devTools, physicsDebug };
}

/**
 * Import and initialize the selected WASM build (`core` or `physics`).
 * Calls `glue.default()` once and returns `{ glue, output }` (P9).
 * Throws `WasmBuildError({ reason: 'load', ... })` on any import or init error.
 */
export async function loadEngineGlue(
  build: WasmBuild,
  importers: GlueImporters = DEFAULT_IMPORTERS,
): Promise<InitializedWasm> {
  const meta = BUILD_META[build];
  try {
    const glue = await importers[build]();
    const output = await glue.default();
    return { glue, output };
  } catch (err) {
    if (err instanceof WasmBuildError) {
      throw err;
    }
    throw new WasmBuildError({
      build,
      reason: 'load',
      specifier: meta.specifier,
      npmScript: meta.npmScript,
      cause: err,
    });
  }
}
