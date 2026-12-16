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

export type WasmAssetImporters = Record<
  WasmBuild,
  () => Promise<{ wasmUrl: URL }>
>;

export type WasmInstantiator = (url: URL) => Promise<InitializedWasm>;

export const BUILD_META: Record<WasmBuild, { specifier: string; npmScript: string }> = {
  core: { specifier: '../wasm/hyperion_core.wasm', npmScript: 'build:wasm' },
  physics: { specifier: '../wasm-physics/hyperion_core.wasm', npmScript: 'build:wasm:physics' },
};

const DEFAULT_IMPORTERS: WasmAssetImporters = {
  core: () => import('./wasm-asset-core'),
  physics: () => import('./wasm-asset-physics'),
};

/**
 * Inspect a loaded WASM exports object to determine which compile-time
 * features are present, pinning export arities via `fn.length` (P4).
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
 * Wrap raw `WebAssembly.Instance.exports` from our zero-import pure C-ABI module
 * into the typed TypeScript surface expected by `WasmEngine` / `DirectWasmEngine`.
 */
export function wrapWasmExports(rawExports: Record<string, unknown>): Record<string, unknown> {
  const memory = rawExports.memory;
  if (!(memory instanceof WebAssembly.Memory)) {
    throw new Error("WASM instance is missing native 'memory' export");
  }

  const wrapped: Record<string, unknown> = { ...rawExports, memory };

  if (
    typeof rawExports.engine_cmd_scratch_ptr === 'function' &&
    typeof rawExports.engine_cmd_scratch_cap === 'function' &&
    typeof rawExports.engine_cmd_scratch_reserve === 'function' &&
    typeof rawExports.engine_process_cmd_scratch === 'function'
  ) {
    const scratchPtr = rawExports.engine_cmd_scratch_ptr as () => number;
    const scratchCap = rawExports.engine_cmd_scratch_cap as () => number;
    const scratchReserve = rawExports.engine_cmd_scratch_reserve as (minBytes: number) => number;
    const processScratch = rawExports.engine_process_cmd_scratch as (byteLen: number) => void;

    wrapped.engine_push_commands = (data: Uint8Array): void => {
      if (data.byteLength === 0) return;
      const needed = data.byteLength >>> 0;
      const cap = scratchCap() >>> 0;
      const ptr = (needed > cap ? scratchReserve(needed) : scratchPtr()) >>> 0;
      // Re-read memory.buffer after potential reserve() resize (memory.grow detaches old buffers).
      new Uint8Array(memory.buffer, ptr, needed).set(data);
      processScratch(needed);
    };
  }

  if (typeof rawExports.engine_physics_configure === 'function') {
    const rawConfigure = rawExports.engine_physics_configure as (
      gravityX: number,
      gravityY: number,
      unitsPerMeter: number,
    ) => number;
    // Keep exact 3-parameter signature so fn.length === 3 passes featuresOf().
    wrapped.engine_physics_configure = (
      gravityX: number,
      gravityY: number,
      unitsPerMeter: number,
    ): boolean => rawConfigure(gravityX, gravityY, unitsPerMeter) !== 0;
  }

  if (
    typeof rawExports.engine_snapshot_create === 'function' &&
    typeof rawExports.engine_snapshot_ptr === 'function' &&
    typeof rawExports.engine_snapshot_len === 'function' &&
    typeof rawExports.engine_snapshot_alloc === 'function' &&
    typeof rawExports.engine_snapshot_restore === 'function'
  ) {
    const snapCreate = rawExports.engine_snapshot_create as () => number;
    const snapPtr = rawExports.engine_snapshot_ptr as () => number;
    const snapAlloc = rawExports.engine_snapshot_alloc as (byteLen: number) => number;
    const snapRestore = rawExports.engine_snapshot_restore as (byteLen: number) => number;

    wrapped.snapshotCreate = (): Uint8Array => {
      const len = snapCreate() >>> 0;
      if (len === 0) return new Uint8Array(0);
      const ptr = snapPtr() >>> 0;
      return new Uint8Array(memory.buffer, ptr, len).slice();
    };
    wrapped.snapshotRestore = (data: Uint8Array): boolean => {
      const len = data.byteLength >>> 0;
      const ptr = snapAlloc(len) >>> 0;
      if (len > 0) {
        new Uint8Array(memory.buffer, ptr, len).set(data);
      }
      return snapRestore(len) !== 0;
    };
  }

  return wrapped;
}

const compiledModuleCache = new Map<string, Promise<WebAssembly.Module>>();

/** Clear cached compiled `WebAssembly.Module` entries (intended for tests). */
export function clearWasmModuleCache(): void {
  compiledModuleCache.clear();
}

async function compileWasmModuleUncached(url: URL): Promise<WebAssembly.Module> {
  if (url.protocol === 'file:') {
    const fsModule = 'node:fs/promises';
    const { readFile } = (await import(/* @vite-ignore */ fsModule)) as {
      readFile: (path: URL) => Promise<Uint8Array>;
    };
    const raw = await readFile(url);
    const buffer: ArrayBuffer =
      raw.buffer instanceof ArrayBuffer &&
      raw.byteOffset === 0 &&
      raw.byteLength === raw.buffer.byteLength
        ? raw.buffer
        : raw.slice().buffer;
    return await WebAssembly.compile(buffer);
  }

  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} fetching WASM asset ${url.href}`);
  }
  if (typeof WebAssembly.compileStreaming === 'function') {
    try {
      return await WebAssembly.compileStreaming(response.clone());
    } catch {
      const bytes = await response.arrayBuffer();
      return await WebAssembly.compile(bytes);
    }
  }
  const bytes = await response.arrayBuffer();
  return await WebAssembly.compile(bytes);
}

function getCachedWasmModule(url: URL): Promise<WebAssembly.Module> {
  const key = url.href;
  let cached = compiledModuleCache.get(key);
  if (!cached) {
    cached = compileWasmModuleUncached(url).catch((err) => {
      if (compiledModuleCache.get(key) === cached) {
        compiledModuleCache.delete(key);
      }
      throw err;
    });
    compiledModuleCache.set(key, cached);
  }
  return cached;
}

/**
 * Instantiate a zero-import WASM binary from a `URL` (supporting `file:` under
 * Node 24 and `fetch` + `WebAssembly.compileStreaming` in browsers/workers).
 * Compiled `WebAssembly.Module` instances are cached per URL while each call
 * creates an isolated `WebAssembly.Instance` with its own linear memory.
 */
export async function instantiateWasmUrl(url: URL): Promise<InitializedWasm> {
  const mod = await getCachedWasmModule(url);
  const instance = await WebAssembly.instantiate(mod, {});
  const glue = wrapWasmExports(instance.exports as unknown as Record<string, unknown>);
  return { glue, output: instance.exports };
}

/**
 * Import and instantiate the selected WASM build (`core` or `physics`) using
 * the custom zero-dependency ESM loader (P5b, P9).
 * Throws `WasmBuildError({ reason: 'load', ... })` on any load/init error.
 */
export async function loadEngineGlue(
  build: WasmBuild,
  importers: WasmAssetImporters = DEFAULT_IMPORTERS,
  instantiate: WasmInstantiator = instantiateWasmUrl,
): Promise<InitializedWasm> {
  const meta = BUILD_META[build];
  try {
    const asset = await importers[build]();
    return await instantiate(asset.wasmUrl);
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
