// Verifies compile-time WASM export boundaries for `ts/wasm` (core) and `ts/wasm-physics` (release physics-2d).
// Uses Node 24 native TypeScript type-stripping on the single canonical export list in `ts/src/physics-exports.ts`.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import {
  CORE_WASM_EXPORTS,
  PHYSICS_EXPORTS,
  DEV_TOOLS_EXPORT,
  PHYSICS_DEBUG_EXPORT,
} from '../ts/src/physics-exports.ts';

export const PHYSICS_WASM_MAX_GZIP_BYTES = 409_600; // 400 KiB

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

/**
 * Validate export/import lists of both builds against P4/P5b contracts:
 * - zero WASM host imports on both builds (`WebAssembly.Module.imports(mod).length === 0`);
 * - native `memory` export present on both builds;
 * - release physics has all 12 wiring exports and neither devTools nor physicsDebug;
 * - core has 0 wiring exports.
 */
export function validateWasmExports({
  coreExports,
  physicsExports,
  coreImports = [],
  physicsImports = [],
}) {
  const coreSet = new Set(coreExports);
  const physicsSet = new Set(physicsExports);
  const errors = [];

  if (coreImports.length > 0) {
    errors.push(`ts/wasm (core) unexpectedly requires WASM imports: ${coreImports.join(', ')}`);
  }
  if (physicsImports.length > 0) {
    errors.push(`ts/wasm-physics unexpectedly requires WASM imports: ${physicsImports.join(', ')}`);
  }
  if (!coreSet.has('memory')) {
    errors.push("ts/wasm (core) missing native 'memory' export");
  }
  if (!physicsSet.has('memory')) {
    errors.push("ts/wasm-physics missing native 'memory' export");
  }

  for (const { name } of PHYSICS_EXPORTS) {
    if (!physicsSet.has(name)) {
      errors.push(`ts/wasm-physics missing required wiring export '${name}'`);
    }
    if (coreSet.has(name)) {
      errors.push(`ts/wasm (core) unexpectedly exports physics function '${name}'`);
    }
  }

  if (physicsSet.has(DEV_TOOLS_EXPORT)) {
    errors.push(`ts/wasm-physics release build unexpectedly exports '${DEV_TOOLS_EXPORT}' (dev-tools leaked)`);
  }
  if (physicsSet.has(PHYSICS_DEBUG_EXPORT)) {
    errors.push(`ts/wasm-physics release build unexpectedly exports '${PHYSICS_DEBUG_EXPORT}' (physics-debug leaked)`);
  }

  return { ok: errors.length === 0, errors };
}

export function checkPhysicsSizeBytes(wasmBytes) {
  const rawBytes = wasmBytes.byteLength;
  const gzipBytes = gzipSync(wasmBytes).length;
  return {
    ok: gzipBytes <= PHYSICS_WASM_MAX_GZIP_BYTES,
    rawBytes,
    gzipBytes,
    limitBytes: PHYSICS_WASM_MAX_GZIP_BYTES,
  };
}

function inspectModule(wasmPath) {
  const bytes = readFileSync(wasmPath);
  const mod = new WebAssembly.Module(bytes);
  return {
    exports: WebAssembly.Module.exports(mod).map((e) => e.name),
    imports: WebAssembly.Module.imports(mod).map((i) => `${i.module}.${i.name}`),
  };
}

export function runCli(repoRoot = REPO_ROOT) {
  const corePath = resolve(repoRoot, 'ts/wasm/hyperion_core.wasm');
  const physicsPath = resolve(repoRoot, 'ts/wasm-physics/hyperion_core.wasm');
  const litePath = resolve(repoRoot, 'ts/wasm-physics/lite/hyperion_core.wasm');
  const core = inspectModule(corePath);
  const physics = inspectModule(physicsPath);
  const lite = inspectModule(litePath);
  const res = validateWasmExports({
    coreExports: core.exports,
    physicsExports: physics.exports,
    coreImports: core.imports,
    physicsImports: physics.imports,
  });
  const liteRes = validateWasmExports({
    coreExports: core.exports,
    physicsExports: lite.exports,
    coreImports: core.imports,
    physicsImports: lite.imports,
  });
  for (const err of liteRes.errors) {
    res.errors.push(err.replaceAll('ts/wasm-physics', 'ts/wasm-physics/lite'));
  }
  const coreSet = new Set(core.exports);
  const physicsSet = new Set(physics.exports);
  const liteSet = new Set(lite.exports);
  for (const { name } of CORE_WASM_EXPORTS) {
    if (!coreSet.has(name)) {
      res.errors.push(`ts/wasm (core) missing required core export '${name}'`);
    }
    if (!physicsSet.has(name)) {
      res.errors.push(`ts/wasm-physics missing required core export '${name}'`);
    }
    if (!liteSet.has(name)) {
      res.errors.push(`ts/wasm-physics/lite missing required core export '${name}'`);
    }
  }
  const checkBackend = (label, wasmPath, expected) => {
    const mod = new WebAssembly.Module(readFileSync(wasmPath));
    const inst = new WebAssembly.Instance(mod, {});
    const kind = inst.exports.engine_physics_backend_kind();
    if (kind !== expected) {
      res.errors.push(`${label}: expected engine_physics_backend_kind() === ${expected}, got ${kind}`);
    }
  };
  checkBackend('ts/wasm (core)', corePath, 0);
  checkBackend('ts/wasm-physics/lite', litePath, 1);
  checkBackend('ts/wasm-physics', physicsPath, 2);
  res.ok = res.errors.length === 0;
  if (!res.ok) {
    for (const err of res.errors) console.error(`ERROR: ${err}`);
    process.exitCode = 1;
    return res;
  }
  console.log(
    `PASS: core=${core.exports.length} exports (backend=0, imports=0), physics-lite=${lite.exports.length} exports (backend=1, imports=0), physics=${physics.exports.length} exports (backend=2, imports=0, ${CORE_WASM_EXPORTS.length} core + all ${PHYSICS_EXPORTS.length} wiring, release-only)`,
  );
  return res;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCli();
}
