import { describe, it, expect, vi } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PHYSICS_EXPORTS,
  DEV_TOOLS_EXPORT,
  PHYSICS_DEBUG_EXPORT,
  WasmBuildError,
  WorkerStartError,
  featuresOf,
  loadEngineGlue,
} from './wasm-loader';

function makePhysicsStubs(overrides: Record<string, (...args: never[]) => unknown> = {}): Record<string, unknown> {
  const fns: Record<string, (...args: never[]) => unknown> = {
    engine_physics_configure: (_gx: number, _gy: number, _upm: number) => true,
    engine_collision_events_count: () => 0,
    engine_collision_events_ptr: () => 0,
    engine_contact_force_events_count: () => 0,
    engine_contact_force_events_ptr: () => 0,
    engine_physics_raycast: (_ox: number, _oy: number, _dx: number, _dy: number, _t: number, _f: number, _g: number, _e: number) => -1,
    engine_physics_raycast_result_ptr: () => 0,
    engine_physics_overlap_aabb: (_a: number, _b: number, _c: number, _d: number, _f: number, _g: number, _e: number) => 0,
    engine_physics_overlap_circle: (_x: number, _y: number, _r: number, _f: number, _g: number, _e: number) => 0,
    engine_physics_overlap_results_ptr: () => 0,
    engine_character_states_count: () => 0,
    engine_character_states_ptr: () => 0,
    ...overrides,
  };
  return fns;
}

describe('PHYSICS_EXPORTS and featuresOf (step 8b, P4)', () => {
  it('declares the 12 physics exports with their post-Task-6 arities', () => {
    expect(PHYSICS_EXPORTS).toHaveLength(12);
    const byName = Object.fromEntries(PHYSICS_EXPORTS.map((s) => [s.name, s.arity]));
    expect(byName).toEqual({
      engine_physics_configure: 3,
      engine_collision_events_count: 0,
      engine_collision_events_ptr: 0,
      engine_contact_force_events_count: 0,
      engine_contact_force_events_ptr: 0,
      engine_physics_raycast: 8,
      engine_physics_raycast_result_ptr: 0,
      engine_physics_overlap_aabb: 7,
      engine_physics_overlap_circle: 6,
      engine_physics_overlap_results_ptr: 0,
      engine_character_states_count: 0,
      engine_character_states_ptr: 0,
    });
  });

  it('detects core, full physics, stale physics arity, devTools and physicsDebug', () => {
    expect(featuresOf({})).toEqual({
      physics2d: false,
      devTools: false,
      physicsDebug: false,
    });

    const full = makePhysicsStubs();
    expect(featuresOf(full)).toEqual({
      physics2d: true,
      devTools: false,
      physicsDebug: false,
    });

    // Stale wasm-physics build (pre-Task-6 5-arg raycast): rejected by arity check.
    const stale = makePhysicsStubs({
      engine_physics_raycast: (_ox: number, _oy: number, _dx: number, _dy: number, _t: number) => -1,
    });
    expect(featuresOf(stale).physics2d).toBe(false);

    expect(featuresOf({ [DEV_TOOLS_EXPORT]: () => 0n })).toEqual({
      physics2d: false,
      devTools: true,
      physicsDebug: false,
    });
    expect(featuresOf({ [PHYSICS_DEBUG_EXPORT]: () => 0 })).toEqual({
      physics2d: false,
      devTools: false,
      physicsDebug: true,
    });
  });
});

describe('loadEngineGlue (step 8b, P3, P9)', () => {
  it('loads the selected build, calls default() once, and returns { glue, output }', async () => {
    const fakeOutput = { memory: new WebAssembly.Memory({ initial: 1 }) };
    const defaultFn = vi.fn(async () => fakeOutput);
    const coreGlue = { default: defaultFn, engine_init: vi.fn() };
    const physicsGlue = { default: vi.fn(async () => fakeOutput), engine_init: vi.fn() };

    const res = await loadEngineGlue('core', {
      core: async () => coreGlue,
      physics: async () => physicsGlue,
    });
    expect(defaultFn).toHaveBeenCalledTimes(1);
    expect(res).toEqual({ glue: coreGlue, output: fakeOutput });
    expect(physicsGlue.default).not.toHaveBeenCalled();
  });

  it('maps import failures and default() rejections to WasmBuildError with reason load', async () => {
    const boom = new Error('404 Not Found');
    await expect(
      loadEngineGlue('physics', {
        core: async () => ({ default: async () => ({}) }),
        physics: async () => { throw boom; },
      }),
    ).rejects.toMatchObject({
      name: 'WasmBuildError',
      build: 'physics',
      reason: 'load',
      npmScript: 'build:wasm:physics',
    });

    await expect(
      loadEngineGlue('core', {
        core: async () => ({ default: async () => { throw new Error('bad wasm'); } }),
        physics: async () => ({ default: async () => ({}) }),
      }),
    ).rejects.toBeInstanceOf(WasmBuildError);
  });

  it('WorkerStartError keeps a distinct class and name', () => {
    const err = new WorkerStartError('worker failed');
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('WorkerStartError');
  });
});

describe('WASM import isolation and worker bundler format (step 8b, P8, P9)', () => {
  it('allows only wasm-glue-core.ts, wasm-glue-physics.ts and real-wasm.fixture.ts to load ts/wasm* glues in ts/src', () => {
    const srcRoot = fileURLToPath(new URL('.', import.meta.url));
    const wasmImportRe = /(?:from\s+|import\s+|import\s*\([^)]*|new\s+URL\s*\(\s*)['"](?:\.\.\/)+wasm(?:-physics)?\/hyperion_core\.js['"]/;
    const offenders: string[] = [];

    function walk(dir: string) {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) {
          walk(full);
          continue;
        }
        if (!entry.endsWith('.ts')) continue;
        const text = readFileSync(full, 'utf8');
        if (wasmImportRe.test(text)) {
          offenders.push(full.slice(srcRoot.length));
        }
      }
    }
    walk(srcRoot);
    expect(offenders.sort()).toEqual([
      'real-wasm.fixture.ts',
      'wasm-glue-core.ts',
      'wasm-glue-physics.ts',
    ]);
  });

  it('configures Vite worker.format as es for ES module code splitting', () => {
    const viteConfig = readFileSync(new URL('../vite.config.ts', import.meta.url), 'utf8');
    expect(viteConfig).toMatch(/worker\s*:\s*\{[^}]*format\s*:\s*['"]es['"]/);
  });
});
