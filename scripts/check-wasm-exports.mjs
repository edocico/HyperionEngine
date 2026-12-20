// Verifies compile-time WASM export boundaries for `ts/wasm` (core) and `ts/wasm-physics` (release physics-2d).
// Reads the SSOT directly from `protocol/protocol.json` so it runs cleanly on Node 20, 22, and 24.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

export const PHYSICS_WASM_MAX_GZIP_BYTES = 409_600; // 400 KiB

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

const protocolSchema = JSON.parse(readFileSync(resolve(REPO_ROOT, 'protocol/protocol.json'), 'utf8'));
const CORE_WASM_EXPORTS = protocolSchema.wasmExports
  .filter((e) =>
    e.group === 'core'
    || e.group === 'coreOptional'
    || e.group === 'cmdScratch'
    || e.group === 'staging'
    || e.group === 'compaction')
  .map((e) => ({ name: e.name, arity: e.arity }));
const PHYSICS_EXPORTS = protocolSchema.wasmExports
  .filter((e) => e.group === 'physicsWiring')
  .map((e) => ({ name: e.name, arity: e.arity }));
const DEV_TOOLS_EXPORT = 'engine_debug_entity_count';
const PHYSICS_DEBUG_EXPORT = 'engine_physics_debug_ptr';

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
  const coreDevPath = resolve(repoRoot, 'ts/wasm-dev/hyperion_core.wasm');
  const physicsPath = resolve(repoRoot, 'ts/wasm-physics/hyperion_core.wasm');
  const litePath = resolve(repoRoot, 'ts/wasm-physics/lite/hyperion_core.wasm');
  const core = inspectModule(corePath);
  const coreDev = inspectModule(coreDevPath);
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
  checkBackend('ts/wasm-dev', coreDevPath, 0);
  checkBackend('ts/wasm-physics/lite', litePath, 1);
  checkBackend('ts/wasm-physics', physicsPath, 2);

  // Validate core-dev WASM binary (zero imports, core exports + dev-tools exports)
  const coreDevSet = new Set(coreDev.exports);
  if (coreDev.imports.length > 0) {
    res.errors.push(`ts/wasm-dev unexpectedly requires WASM imports: ${coreDev.imports.join(', ')}`);
  }
  if (!coreDevSet.has('memory')) {
    res.errors.push("ts/wasm-dev missing native 'memory' export");
  }
  for (const { name } of CORE_WASM_EXPORTS) {
    if (!coreDevSet.has(name)) {
      res.errors.push(`ts/wasm-dev missing required core export '${name}'`);
    }
  }
  for (const name of [
    'engine_debug_entity_count',
    'engine_debug_list_entities',
    'engine_debug_get_components',
    'engine_debug_generate_lines',
  ]) {
    if (!coreDevSet.has(name)) {
      res.errors.push(`ts/wasm-dev missing required dev-tools export '${name}'`);
    }
  }
  if (coreDev.imports.length === 0 && coreDevSet.has('engine_create') && coreDevSet.has('engine_debug_entity_count') && coreDevSet.has('engine_destroy')) {
    const devMod = new WebAssembly.Module(readFileSync(coreDevPath));
    const devInst = new WebAssembly.Instance(devMod, {});
    const h = devInst.exports.engine_create();
    if (!h) {
      res.errors.push('ts/wasm-dev engine_create() returned 0');
    } else {
      const cnt = devInst.exports.engine_debug_entity_count(h);
      if (cnt !== 0) {
        res.errors.push(`ts/wasm-dev fresh engine_debug_entity_count(h) expected 0, got ${cnt}`);
      }
      devInst.exports.engine_destroy(h);
    }
  }

  // Validate hyperion-audio DSP WASM binary (zero-import + 18 audio_dsp_* exports + smoke run)
  const audioPath = resolve(repoRoot, 'ts/wasm-audio/hyperion_audio.wasm');
  const REQUIRED_AUDIO_EXPORTS = [
    'memory',
    'audio_dsp_create',
    'audio_dsp_destroy',
    'audio_dsp_reset',
    'audio_dsp_max_block_size',
    'audio_dsp_input_left_ptr',
    'audio_dsp_input_right_ptr',
    'audio_dsp_output_left_ptr',
    'audio_dsp_output_right_ptr',
    'audio_dsp_set_core',
    'audio_dsp_set_svf',
    'audio_dsp_set_reverb',
    'audio_dsp_set_limiter',
    'audio_dsp_process',
    'audio_dsp_meter_peak_l',
    'audio_dsp_meter_peak_r',
    'audio_dsp_meter_rms_l',
    'audio_dsp_meter_rms_r',
    'audio_dsp_meter_gain_reduction_db',
  ];
  const audio = inspectModule(audioPath);
  if (audio.imports.length > 0) {
    res.errors.push(`ts/wasm-audio unexpectedly requires WASM imports: ${audio.imports.join(', ')}`);
  }
  const audioSet = new Set(audio.exports);
  for (const name of REQUIRED_AUDIO_EXPORTS) {
    if (!audioSet.has(name)) {
      res.errors.push(`ts/wasm-audio missing required export '${name}'`);
    }
  }
  if (audio.imports.length === 0 && audioSet.has('audio_dsp_create') && audioSet.has('audio_dsp_process') && audioSet.has('audio_dsp_destroy')) {
    const audioMod = new WebAssembly.Module(readFileSync(audioPath));
    const audioInst = new WebAssembly.Instance(audioMod, {});
    const h = audioInst.exports.audio_dsp_create(48000);
    if (!h) {
      res.errors.push('ts/wasm-audio audio_dsp_create(48000) returned 0');
    } else {
      const processed = audioInst.exports.audio_dsp_process(h, 128);
      if (processed !== 128) {
        res.errors.push(`ts/wasm-audio audio_dsp_process(h, 128) returned ${processed}`);
      }
      audioInst.exports.audio_dsp_destroy(h);
    }
  }

  res.ok = res.errors.length === 0;
  if (!res.ok) {
    for (const err of res.errors) console.error(`ERROR: ${err}`);
    process.exitCode = 1;
    return res;
  }
  console.log(
    `PASS: core=${core.exports.length} exports (backend=0, imports=0), core-dev=${coreDev.exports.length} exports (backend=0, dev-tools, imports=0), physics-lite=${lite.exports.length} exports (backend=1, imports=0), physics=${physics.exports.length} exports (backend=2, imports=0, ${CORE_WASM_EXPORTS.length} core + all ${PHYSICS_EXPORTS.length} wiring, release-only), audio=${audio.exports.length} exports (imports=0)`,
  );
  return res;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCli();
}
