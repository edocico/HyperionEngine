import {
  PHYSICS_EXPORTS,
  HANDLE_BOUND_WASM_EXPORTS,
  DEV_TOOLS_EXPORT,
  PHYSICS_DEBUG_EXPORT,
  type PhysicsExportSpec,
} from './physics-exports';

export {
  PHYSICS_EXPORTS,
  HANDLE_BOUND_WASM_EXPORTS,
  DEV_TOOLS_EXPORT,
  PHYSICS_DEBUG_EXPORT,
  type PhysicsExportSpec,
};

export type WasmBuild = 'core' | 'core-dev' | 'physics' | 'physics-lite';

export type PhysicsBackendKind = 'none' | 'lite' | '2d';

export interface WasmFeatures {
  readonly physics2d: boolean;
  readonly physicsBackend?: PhysicsBackendKind;
  readonly devTools: boolean;
  readonly physicsDebug: boolean;
}

export const EMPTY_WASM_FEATURES: WasmFeatures = {
  physics2d: false,
  physicsBackend: 'none',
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
      : options.build === 'core-dev'
        ? `WASM build '${options.build}' is missing required dev-tools exports (${options.specifier})`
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
  'core-dev': { specifier: '../wasm-dev/hyperion_core.wasm', npmScript: 'build:wasm:dev' },
  physics: { specifier: '../wasm-physics/hyperion_core.wasm', npmScript: 'build:wasm:physics' },
  'physics-lite': {
    specifier: '../wasm-physics/lite/hyperion_core.wasm',
    npmScript: 'build:wasm:physics-lite',
  },
};

const DEFAULT_IMPORTERS: WasmAssetImporters = {
  core: () => import('./wasm-asset-core'),
  'core-dev': () => import('./wasm-asset-core-dev'),
  physics: () => import('./wasm-asset-physics'),
  'physics-lite': () => import('./wasm-asset-physics-lite'),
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
  let physicsBackend: PhysicsBackendKind = physics2d ? '2d' : 'none';
  if (typeof bag.engine_physics_backend_kind === 'function') {
    const kind = (bag.engine_physics_backend_kind as () => number)() >>> 0;
    physicsBackend = kind === 1 ? 'lite' : kind === 2 ? '2d' : 'none';
  }
  const devTools = typeof bag[DEV_TOOLS_EXPORT] === 'function';
  const physicsDebug = typeof bag[PHYSICS_DEBUG_EXPORT] === 'function';
  return { physics2d, physicsBackend, devTools, physicsDebug };
}

/**
 * Thrown when a WASM C-ABI call traps and populated the module's zero-import
 * linear-memory panic buffer (`engine_last_panic_ptr` / `engine_last_panic_len`).
 */
export class WasmPanicError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'WasmPanicError';
  }
}

const PANIC_TEXT_DECODER = typeof TextDecoder !== 'undefined' ? new TextDecoder() : null;

function readAndClearWasmPanic(
  rawExports: Record<string, unknown>,
  memory: WebAssembly.Memory,
): string | null {
  const ptrFn = rawExports.engine_last_panic_ptr;
  const lenFn = rawExports.engine_last_panic_len;
  const clearFn = rawExports.engine_clear_panic;
  if (typeof ptrFn !== 'function' || typeof lenFn !== 'function') {
    return null;
  }
  let len = 0;
  let ptr = 0;
  try {
    len = (lenFn as () => number)() >>> 0;
    ptr = (ptrFn as () => number)() >>> 0;
  } catch {
    return null;
  }
  if (len === 0) {
    return null;
  }
  const bytes = new Uint8Array(memory.buffer, ptr, len);
  const message = PANIC_TEXT_DECODER
    ? PANIC_TEXT_DECODER.decode(bytes)
    : Array.from(bytes, (b) => String.fromCharCode(b)).join('');
  if (typeof clearFn === 'function') {
    try {
      (clearFn as () => void)();
    } catch {
      // Ignore cleanup errors when already handling a trap.
    }
  }
  return message.length > 0 ? message : null;
}

type RawHandleFn = (handle: number, ...args: number[]) => unknown;

function wrapBoundExport(
  rawFn: RawHandleFn,
  arity: number,
  getHandle: () => number,
  rawExports: Record<string, unknown>,
  memory: WebAssembly.Memory,
): (...args: never[]) => unknown {
  const rethrowWithPanic = (err: unknown): never => {
    const panicMsg = readAndClearWasmPanic(rawExports, memory);
    if (panicMsg !== null) {
      throw new WasmPanicError(panicMsg, { cause: err });
    }
    throw err;
  };

  // Preserve exact `fn.length === arity` (required by `featuresOf()`) with zero rest-arg allocs.
  switch (arity) {
    case 0:
      return () => {
        try {
          return rawFn(getHandle());
        } catch (err) {
          return rethrowWithPanic(err);
        }
      };
    case 1:
      return (a0: number) => {
        try {
          return rawFn(getHandle(), a0);
        } catch (err) {
          return rethrowWithPanic(err);
        }
      };
    case 2:
      return (a0: number, a1: number) => {
        try {
          return rawFn(getHandle(), a0, a1);
        } catch (err) {
          return rethrowWithPanic(err);
        }
      };
    case 3:
      return (a0: number, a1: number, a2: number) => {
        try {
          return rawFn(getHandle(), a0, a1, a2);
        } catch (err) {
          return rethrowWithPanic(err);
        }
      };
    case 4:
      return (a0: number, a1: number, a2: number, a3: number) => {
        try {
          return rawFn(getHandle(), a0, a1, a2, a3);
        } catch (err) {
          return rethrowWithPanic(err);
        }
      };
    case 5:
      return (a0: number, a1: number, a2: number, a3: number, a4: number) => {
        try {
          return rawFn(getHandle(), a0, a1, a2, a3, a4);
        } catch (err) {
          return rethrowWithPanic(err);
        }
      };
    case 6:
      return (a0: number, a1: number, a2: number, a3: number, a4: number, a5: number) => {
        try {
          return rawFn(getHandle(), a0, a1, a2, a3, a4, a5);
        } catch (err) {
          return rethrowWithPanic(err);
        }
      };
    case 7:
      return (
        a0: number,
        a1: number,
        a2: number,
        a3: number,
        a4: number,
        a5: number,
        a6: number,
      ) => {
        try {
          return rawFn(getHandle(), a0, a1, a2, a3, a4, a5, a6);
        } catch (err) {
          return rethrowWithPanic(err);
        }
      };
    case 8:
      return (
        a0: number,
        a1: number,
        a2: number,
        a3: number,
        a4: number,
        a5: number,
        a6: number,
        a7: number,
      ) => {
        try {
          return rawFn(getHandle(), a0, a1, a2, a3, a4, a5, a6, a7);
        } catch (err) {
          return rethrowWithPanic(err);
        }
      };
    case 9:
      return (
        a0: number,
        a1: number,
        a2: number,
        a3: number,
        a4: number,
        a5: number,
        a6: number,
        a7: number,
        a8: number,
      ) => {
        try {
          return rawFn(getHandle(), a0, a1, a2, a3, a4, a5, a6, a7, a8);
        } catch (err) {
          return rethrowWithPanic(err);
        }
      };
    case 10:
      return (
        a0: number,
        a1: number,
        a2: number,
        a3: number,
        a4: number,
        a5: number,
        a6: number,
        a7: number,
        a8: number,
        a9: number,
      ) => {
        try {
          return rawFn(getHandle(), a0, a1, a2, a3, a4, a5, a6, a7, a8, a9);
        } catch (err) {
          return rethrowWithPanic(err);
        }
      };
    case 11:
      return (
        a0: number,
        a1: number,
        a2: number,
        a3: number,
        a4: number,
        a5: number,
        a6: number,
        a7: number,
        a8: number,
        a9: number,
        a10: number,
      ) => {
        try {
          return rawFn(getHandle(), a0, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10);
        } catch (err) {
          return rethrowWithPanic(err);
        }
      };
    case 12:
      return (
        a0: number,
        a1: number,
        a2: number,
        a3: number,
        a4: number,
        a5: number,
        a6: number,
        a7: number,
        a8: number,
        a9: number,
        a10: number,
        a11: number,
      ) => {
        try {
          return rawFn(getHandle(), a0, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11);
        } catch (err) {
          return rethrowWithPanic(err);
        }
      };
    default:
      throw new Error(`Unsupported WASM export arity ${arity}`);
  }
}

function attachConvenienceHelpers(
  wrapped: Record<string, unknown>,
  memory: WebAssembly.Memory,
): void {
  if (
    typeof wrapped.engine_cmd_scratch_ptr === 'function' &&
    typeof wrapped.engine_cmd_scratch_cap === 'function' &&
    typeof wrapped.engine_cmd_scratch_reserve === 'function' &&
    typeof wrapped.engine_process_cmd_scratch === 'function'
  ) {
    const scratchPtr = wrapped.engine_cmd_scratch_ptr as () => number;
    const scratchCap = wrapped.engine_cmd_scratch_cap as () => number;
    const scratchReserve = wrapped.engine_cmd_scratch_reserve as (minBytes: number) => number;
    const processScratch = wrapped.engine_process_cmd_scratch as (byteLen: number) => void;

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

  if (typeof wrapped.engine_physics_configure === 'function') {
    const rawConfigure = wrapped.engine_physics_configure as (
      gravityX: number,
      gravityY: number,
      unitsPerMeter: number,
    ) => number | boolean;
    // Keep exact 3-parameter signature so fn.length === 3 passes featuresOf().
    wrapped.engine_physics_configure = (
      gravityX: number,
      gravityY: number,
      unitsPerMeter: number,
    ): boolean => Boolean(rawConfigure(gravityX, gravityY, unitsPerMeter));
  }

  if (
    typeof wrapped.engine_snapshot_create === 'function' &&
    typeof wrapped.engine_snapshot_ptr === 'function' &&
    typeof wrapped.engine_snapshot_len === 'function' &&
    typeof wrapped.engine_snapshot_alloc === 'function' &&
    typeof wrapped.engine_snapshot_restore === 'function'
  ) {
    const snapCreate = wrapped.engine_snapshot_create as () => number;
    const snapPtr = wrapped.engine_snapshot_ptr as () => number;
    const snapAlloc = wrapped.engine_snapshot_alloc as (byteLen: number) => number;
    const snapRestore = wrapped.engine_snapshot_restore as (byteLen: number) => number;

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

  if (
    typeof wrapped.engine_debug_get_components === 'function' &&
    typeof wrapped.engine_cmd_scratch_ptr === 'function' &&
    typeof wrapped.engine_cmd_scratch_cap === 'function' &&
    typeof wrapped.engine_cmd_scratch_reserve === 'function'
  ) {
    const getComponents = wrapped.engine_debug_get_components as (
      entityId: number,
      outPtr: number,
      outLen: number,
    ) => number;
    const scratchPtr = wrapped.engine_cmd_scratch_ptr as () => number;
    const scratchCap = wrapped.engine_cmd_scratch_cap as () => number;
    const scratchReserve = wrapped.engine_cmd_scratch_reserve as (minBytes: number) => number;

    wrapped.debugGetComponents = (entityId: number, minBytes = 4096): Uint8Array => {
      const needed = Math.max(256, minBytes >>> 0);
      const cap = scratchCap() >>> 0;
      const ptr = (needed > cap ? scratchReserve(needed) : scratchPtr()) >>> 0;
      const outCap = Math.max(cap, needed);
      const written = getComponents(entityId >>> 0, ptr, outCap) >>> 0;
      if (written === 0) return new Uint8Array(0);
      return new Uint8Array(memory.buffer, ptr, written).slice();
    };
  }
}

function buildHandleBoundFacade(
  rawExports: Record<string, unknown>,
  memory: WebAssembly.Memory,
  initialHandle: number,
): Record<string, unknown> {
  const createFn = rawExports.engine_create as () => number;
  const destroyFn = rawExports.engine_destroy as ((handle: number) => number) | undefined;
  let activeHandle = initialHandle >>> 0;

  const wrapped: Record<string, unknown> = { ...rawExports, memory };
  const getHandle = (): number => activeHandle;

  for (const { name, arity } of HANDLE_BOUND_WASM_EXPORTS) {
    const rawFn = rawExports[name];
    if (typeof rawFn === 'function') {
      wrapped[name] = wrapBoundExport(
        rawFn as RawHandleFn,
        arity,
        getHandle,
        rawExports,
        memory,
      );
    }
  }

  wrapped.engine_init = (): void => {
    if (activeHandle !== 0 && destroyFn) {
      destroyFn(activeHandle);
    }
    try {
      activeHandle = createFn() >>> 0;
    } catch (err) {
      const panicMsg = readAndClearWasmPanic(rawExports, memory);
      if (panicMsg !== null) {
        throw new WasmPanicError(panicMsg, { cause: err });
      }
      throw err;
    }
  };

  wrapped.engine_destroy = (handleOverride?: number): boolean => {
    if (handleOverride !== undefined) {
      const target = handleOverride >>> 0;
      if (target === 0) return false;
      const ok = destroyFn ? destroyFn(target) !== 0 : true;
      if (target === activeHandle) {
        activeHandle = 0;
      }
      return ok;
    }
    const target = activeHandle;
    if (target === 0) return false;
    activeHandle = 0;
    return destroyFn ? destroyFn(target) !== 0 : true;
  };

  attachConvenienceHelpers(wrapped, memory);
  return wrapped;
}

/**
 * Bind an explicit engine handle returned by `engine_create()` on a shared
 * WASM module instance into the handle-less facade expected by `DirectWasmEngine`.
 */
export function bindWasmEngineHandle(
  rawExports: Record<string, unknown>,
  handle: number,
): Record<string, unknown> {
  const memory = rawExports.memory;
  if (!(memory instanceof WebAssembly.Memory)) {
    throw new Error("WASM instance is missing native 'memory' export");
  }
  if (typeof rawExports.engine_create !== 'function') {
    throw new Error("WASM instance does not support handle-based 'engine_create'");
  }
  return buildHandleBoundFacade(rawExports, memory, handle);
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

  if (typeof rawExports.engine_create === 'function') {
    return buildHandleBoundFacade(rawExports, memory, 0);
  }

  const wrapped: Record<string, unknown> = { ...rawExports, memory };
  attachConvenienceHelpers(wrapped, memory);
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
