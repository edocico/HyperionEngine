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
 * Validate export lists of both builds against P4's canonical list:
 * - release physics has all 12 wiring exports and neither devTools nor physicsDebug;
 * - core has 0 wiring exports.
 */
export function validateWasmExports({ coreExports, physicsExports }) {
  const coreSet = new Set(coreExports);
  const physicsSet = new Set(physicsExports);
  const errors = [];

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

function readExportNames(wasmPath) {
  const bytes = readFileSync(wasmPath);
  const mod = new WebAssembly.Module(bytes);
  return WebAssembly.Module.exports(mod).map((e) => e.name);
}

export function runCli(repoRoot = REPO_ROOT) {
  const corePath = resolve(repoRoot, 'ts/wasm/hyperion_core_bg.wasm');
  const physicsPath = resolve(repoRoot, 'ts/wasm-physics/hyperion_core_bg.wasm');
  const coreExports = readExportNames(corePath);
  const physicsExports = readExportNames(physicsPath);
  const res = validateWasmExports({ coreExports, physicsExports });
  const coreSet = new Set(coreExports);
  const physicsSet = new Set(physicsExports);
  for (const { name } of CORE_WASM_EXPORTS) {
    if (!coreSet.has(name)) {
      res.errors.push(`ts/wasm (core) missing required core export '${name}'`);
    }
    if (!physicsSet.has(name)) {
      res.errors.push(`ts/wasm-physics missing required core export '${name}'`);
    }
  }
  res.ok = res.errors.length === 0;
  if (!res.ok) {
    for (const err of res.errors) console.error(`ERROR: ${err}`);
    process.exitCode = 1;
    return res;
  }
  console.log(
    `PASS: core=${coreExports.length} exports (${CORE_WASM_EXPORTS.length} core, 0 physics wiring), physics=${physicsExports.length} exports (${CORE_WASM_EXPORTS.length} core + all ${PHYSICS_EXPORTS.length} wiring, release-only)`,
  );
  return res;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCli();
}
