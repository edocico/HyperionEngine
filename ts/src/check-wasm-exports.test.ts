import { describe, expect, it } from 'vitest';
import { gzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PHYSICS_EXPORTS,
  DEV_TOOLS_EXPORT,
  PHYSICS_DEBUG_EXPORT,
} from './physics-exports';
// @ts-ignore — Node-executable ES module under scripts/, verified directly by vitest & Node 24
import { validateWasmExports, checkPhysicsSizeBytes, PHYSICS_WASM_MAX_GZIP_BYTES } from '../../scripts/check-wasm-exports.mjs';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const ALL_PHYSICS_NAMES = PHYSICS_EXPORTS.map((e) => e.name);

describe('check-wasm-exports and physics size gate contract (step 8b, q2, P4, P5b)', () => {
  it('passes valid release physics exports (all 12 wiring exports, no devTools/physicsDebug, zero imports) and core exports (0 wiring exports, memory)', () => {
    const res = validateWasmExports({
      coreExports: ['memory', 'engine_init', 'engine_update'],
      physicsExports: ['memory', 'engine_init', 'engine_update', ...ALL_PHYSICS_NAMES],
      coreImports: [],
      physicsImports: [],
    });
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
  });

  it('rejects a physics build missing any wiring export or shipping dev-tools / physics-debug exports', () => {
    const missingOne = validateWasmExports({
      coreExports: ['memory', 'engine_init'],
      physicsExports: ['memory', ...ALL_PHYSICS_NAMES.slice(0, -1)],
    });
    expect(missingOne.ok).toBe(false);
    expect(missingOne.errors.join('\n')).toContain(ALL_PHYSICS_NAMES[ALL_PHYSICS_NAMES.length - 1]);

    const withDevTools = validateWasmExports({
      coreExports: ['memory', 'engine_init'],
      physicsExports: ['memory', ...ALL_PHYSICS_NAMES, DEV_TOOLS_EXPORT],
    });
    expect(withDevTools.ok).toBe(false);
    expect(withDevTools.errors.join('\n')).toContain(DEV_TOOLS_EXPORT);

    const withDebug = validateWasmExports({
      coreExports: ['memory', 'engine_init'],
      physicsExports: ['memory', ...ALL_PHYSICS_NAMES, PHYSICS_DEBUG_EXPORT],
    });
    expect(withDebug.ok).toBe(false);
    expect(withDebug.errors.join('\n')).toContain(PHYSICS_DEBUG_EXPORT);
  });

  it('rejects missing memory export or non-empty WASM host imports on either build', () => {
    const missingMem = validateWasmExports({
      coreExports: ['engine_init'],
      physicsExports: ALL_PHYSICS_NAMES,
    });
    expect(missingMem.ok).toBe(false);
    expect(missingMem.errors.join('\n')).toContain('memory');

    const withImports = validateWasmExports({
      coreExports: ['memory', 'engine_init'],
      physicsExports: ['memory', ...ALL_PHYSICS_NAMES],
      coreImports: ['wbg.__wbindgen_throw'],
      physicsImports: ['env.js_log'],
    });
    expect(withImports.ok).toBe(false);
    expect(withImports.errors.join('\n')).toContain('wbg.__wbindgen_throw');
    expect(withImports.errors.join('\n')).toContain('env.js_log');
  });

  it('rejects a core build containing any physics wiring export', () => {
    const pollutedCore = validateWasmExports({
      coreExports: ['memory', 'engine_init', 'engine_physics_raycast'],
      physicsExports: ['memory', ...ALL_PHYSICS_NAMES],
    });
    expect(pollutedCore.ok).toBe(false);
    expect(pollutedCore.errors.join('\n')).toContain('engine_physics_raycast');
  });

  it('rejects incompressible physics fixtures above 409,600 B gzip while keeping 409,600 as limit', () => {
    expect(PHYSICS_WASM_MAX_GZIP_BYTES).toBe(409_600);
    // Incompressible deterministic PRNG payload > 409,600 B gzipped
    const big = new Uint8Array(450_000);
    let x = 0x12345678;
    for (let i = 0; i < big.length; i++) {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      big[i] = x & 0xff;
    }
    const gzLen = gzipSync(big).length;
    expect(gzLen).toBeGreaterThan(PHYSICS_WASM_MAX_GZIP_BYTES);
    const over = checkPhysicsSizeBytes(big);
    expect(over.ok).toBe(false);
    expect(over.gzipBytes).toBeGreaterThan(PHYSICS_WASM_MAX_GZIP_BYTES);
  });

  it('registers Physics tab in tab-runner KEYS and check:wasm-size:physics / check:wasm-exports in package.json', () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'ts/package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts['check:wasm-size:physics']).toBeTruthy();
    expect(pkg.scripts['check:wasm-exports']).toBeTruthy();

    const tabRunner = readFileSync(join(REPO_ROOT, '.claude/skills/gpu-check/scripts/tab-runner.js'), 'utf8');
    expect(tabRunner).toMatch(/['"]Physics['"]\s*:\s*['"]physics['"]/);
  });
});
