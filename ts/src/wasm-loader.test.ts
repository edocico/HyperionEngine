import { describe, it, expect, vi } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  PHYSICS_EXPORTS,
  DEV_TOOLS_EXPORT,
  PHYSICS_DEBUG_EXPORT,
  WasmBuildError,
  WorkerStartError,
  featuresOf,
  instantiateWasmUrl,
  loadEngineGlue,
  wrapWasmExports,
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
    engine_detailed_contacts_ptr: () => 0,
    engine_detailed_contacts_count: () => 0,
    engine_broken_joints_ptr: () => 0,
    engine_broken_joints_count: () => 0,
    engine_character_details_ptr: () => 0,
    engine_character_details_count: () => 0,
    engine_physics_body_state: (_id: number) => 0,
    engine_physics_query_buf_ptr: () => 0,
    engine_physics_raycast_all: (_ox: number, _oy: number, _dx: number, _dy: number, _t: number, _f: number, _g: number, _e: number) => 0,
    engine_physics_cast_shape: (_k: number, _px: number, _py: number, _r: number, _p0: number, _p1: number, _vx: number, _vy: number, _t: number, _f: number, _g: number, _e: number) => -1,
    engine_physics_project_point: (_x: number, _y: number, _s: number, _f: number, _g: number, _e: number) => -1,
    engine_physics_query_point: (_x: number, _y: number, _f: number, _g: number, _e: number) => 0,
    engine_physics_distance: (_x: number, _y: number, _f: number, _g: number, _e: number) => -1,
    engine_physics_overlap_shape: (_k: number, _px: number, _py: number, _r: number, _p0: number, _p1: number, _f: number, _g: number, _e: number) => 0,
    ...overrides,
  };
  return fns;
}

describe('PHYSICS_EXPORTS and featuresOf (step 8b, P4)', () => {
  it('declares the 26 physics exports with their C6.2 arities', () => {
    expect(PHYSICS_EXPORTS).toHaveLength(26);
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
      engine_detailed_contacts_ptr: 0,
      engine_detailed_contacts_count: 0,
      engine_broken_joints_ptr: 0,
      engine_broken_joints_count: 0,
      engine_character_details_ptr: 0,
      engine_character_details_count: 0,
      engine_physics_body_state: 1,
      engine_physics_query_buf_ptr: 0,
      engine_physics_raycast_all: 8,
      engine_physics_cast_shape: 12,
      engine_physics_project_point: 6,
      engine_physics_query_point: 5,
      engine_physics_distance: 5,
      engine_physics_overlap_shape: 9,
    });
  });

  it('detects core, full physics, stale physics arity, devTools and physicsDebug', () => {
    expect(featuresOf({})).toEqual({
      physics2d: false,
      physicsBackend: 'none',
      devTools: false,
      physicsDebug: false,
    });

    const full = makePhysicsStubs();
    expect(featuresOf(full)).toEqual({
      physics2d: true,
      physicsBackend: '2d',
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
      physicsBackend: 'none',
      devTools: true,
      physicsDebug: false,
    });
    expect(featuresOf({ [PHYSICS_DEBUG_EXPORT]: () => 0 })).toEqual({
      physics2d: false,
      physicsBackend: 'none',
      devTools: false,
      physicsDebug: true,
    });
    expect(featuresOf(makePhysicsStubs({ engine_physics_backend_kind: () => 1 })).physicsBackend).toBe('lite');
  });
});

describe('wrapWasmExports (P5b pure C-ABI adapters)', () => {
  it('requires linear memory export and throws if missing', () => {
    expect(() => wrapWasmExports({})).toThrow(/memory/i);
  });

  it('routes engine_push_commands via CMD_SCRATCH without reserve below cap, and re-reads memory.buffer after memory.grow() in reserve', () => {
    const memory = new WebAssembly.Memory({ initial: 1 });
    let scratchPtr = 1024;
    let scratchCap = 8;
    const processed: Uint8Array[] = [];
    const reserveSpy = vi.fn((minBytes: number) => {
      // Simulate WASM heap allocation growing linear memory (detaches prior memory.buffer!).
      memory.grow(1);
      scratchPtr = 65_536;
      scratchCap = Math.max(scratchCap, minBytes);
      return scratchPtr;
    });

    const raw = {
      memory,
      engine_cmd_scratch_ptr: () => scratchPtr,
      engine_cmd_scratch_cap: () => scratchCap,
      engine_cmd_scratch_reserve: reserveSpy,
      engine_process_cmd_scratch: (byteLen: number) => {
        processed.push(new Uint8Array(memory.buffer, scratchPtr, byteLen).slice());
      },
    };
    const wrapped = wrapWasmExports(raw);

    // Empty push is a no-op
    (wrapped.engine_push_commands as (b: Uint8Array) => void)(new Uint8Array(0));
    expect(reserveSpy).not.toHaveBeenCalled();
    expect(processed).toHaveLength(0);

    // Small push (<= 8 B) reuses existing scratch without calling reserve
    const small = new Uint8Array([1, 2, 3, 4]);
    (wrapped.engine_push_commands as (b: Uint8Array) => void)(small);
    expect(reserveSpy).not.toHaveBeenCalled();
    expect(processed[0]).toEqual(small);

    // Oversized push (> 8 B) invokes reserve, survives memory.grow(), and copies into new buffer
    const big = new Uint8Array([9, 8, 7, 6, 5, 4, 3, 2, 1, 0, 42]);
    (wrapped.engine_push_commands as (b: Uint8Array) => void)(big);
    expect(reserveSpy).toHaveBeenCalledExactlyOnceWith(big.byteLength);
    expect(processed[1]).toEqual(big);
  });

  it('wraps engine_physics_configure u32 (1/0) to boolean while preserving arity 3 for featuresOf()', () => {
    const memory = new WebAssembly.Memory({ initial: 1 });
    const raw = {
      memory,
      ...makePhysicsStubs({
        engine_physics_configure: (_gx: number, _gy: number, upm: number) => (upm > 0 ? 1 : 0),
      }),
    };
    const wrapped = wrapWasmExports(raw);
    const fn = wrapped.engine_physics_configure as (gx: number, gy: number, upm: number) => boolean;
    expect(fn.length).toBe(3);
    expect(fn(0, -9.81, 100)).toBe(true);
    expect(fn(0, -9.81, 0)).toBe(false);
    expect(featuresOf(wrapped).physics2d).toBe(true);
  });

  it('wraps dev-tools snapshot C-ABI exports into snapshotCreate/snapshotRestore across memory.grow()', () => {
    const memory = new WebAssembly.Memory({ initial: 1 });
    let snapPtr = 512;
    let snapLen = 0;
    let stored = new Uint8Array(0);
    const raw = {
      memory,
      engine_snapshot_create: () => {
        const bytes = new Uint8Array([0x48, 0x53, 0x4e, 0x50, 7, 8, 9]);
        new Uint8Array(memory.buffer, snapPtr, bytes.length).set(bytes);
        snapLen = bytes.length;
        return snapLen;
      },
      engine_snapshot_ptr: () => snapPtr,
      engine_snapshot_len: () => snapLen,
      engine_snapshot_alloc: (byteLen: number) => {
        memory.grow(1); // Detach old buffer before JS copies input snapshot bytes!
        snapPtr = 65_536;
        snapLen = byteLen;
        return snapPtr;
      },
      engine_snapshot_restore: (byteLen: number) => {
        stored = new Uint8Array(memory.buffer, snapPtr, byteLen).slice();
        return stored[0] === 0x48 ? 1 : 0;
      },
    };
    const wrapped = wrapWasmExports(raw);
    const created = (wrapped.snapshotCreate as () => Uint8Array)();
    expect(created).toEqual(new Uint8Array([0x48, 0x53, 0x4e, 0x50, 7, 8, 9]));
    expect((wrapped.snapshotRestore as (d: Uint8Array) => boolean)(created)).toBe(true);
    expect(stored).toEqual(created);
    expect((wrapped.snapshotRestore as (d: Uint8Array) => boolean)(new Uint8Array([0x00]))).toBe(false);
  });

  it('routes handle-bound C-ABI exports through engine_create/engine_destroy, preserves arities, and decodes zero-import WasmPanicError', async () => {
    const { bindWasmEngineHandle, WasmPanicError } = await import('./wasm-loader');
    const memory = new WebAssembly.Memory({ initial: 1 });
    const counts = new Map<number, number>();
    let nextHandle = 0x0001_0001;
    let panicText = '';
    const panicPtr = 2048;

    const raw: Record<string, unknown> = {
      memory,
      engine_create: () => {
        const h = nextHandle;
        nextHandle += 0x0001_0001;
        counts.set(h, 0);
        return h;
      },
      engine_destroy: (h: number) => (counts.delete(h) ? 1 : 0),
      engine_update: (h: number, dt: number) => {
        if (dt < 0) {
          panicText = 'panicked at core: negative dt';
          const enc = new TextEncoder().encode(panicText);
          new Uint8Array(memory.buffer, panicPtr, enc.length).set(enc);
          throw new WebAssembly.RuntimeError('unreachable');
        }
        counts.set(h, (counts.get(h) ?? 0) + 1);
      },
      engine_gpu_entity_count: (h: number) => counts.get(h) ?? 0,
      engine_physics_configure: (_h: number, _gx: number, _gy: number, upm: number) => (upm > 0 ? 1 : 0),
      engine_physics_raycast: (_h: number, _ox: number, _oy: number, _dx: number, _dy: number, _t: number, _f: number, _g: number, _e: number) => -1,
      engine_last_panic_ptr: () => panicPtr,
      engine_last_panic_len: () => panicText.length,
      engine_clear_panic: () => { panicText = ''; },
    };

    const a = wrapWasmExports(raw);
    const hB = (raw.engine_create as () => number)();
    const b = bindWasmEngineHandle(raw, hB);

    (a.engine_init as () => void)();
    expect((a.engine_update as (dt: number) => void).length).toBe(1);
    expect((a.engine_physics_configure as (gx: number, gy: number, upm: number) => boolean).length).toBe(3);
    expect((a.engine_physics_raycast as (...args: number[]) => number).length).toBe(8);

    (a.engine_update as (dt: number) => void)(1 / 60);
    (a.engine_update as (dt: number) => void)(1 / 60);
    (b.engine_update as (dt: number) => void)(1 / 60);
    expect((a.engine_gpu_entity_count as () => number)()).toBe(2);
    expect((b.engine_gpu_entity_count as () => number)()).toBe(1);

    expect(() => (a.engine_update as (dt: number) => void)(-1)).toThrow(WasmPanicError);
    expect(panicText).toBe(''); // cleared after reading
    expect((a.engine_destroy as () => boolean)()).toBe(true);
    expect((a.engine_gpu_entity_count as () => number)()).toBe(0);
    expect((b.engine_gpu_entity_count as () => number)()).toBe(1);
    expect((b.engine_destroy as () => boolean)()).toBe(true);
  });
});

describe('instantiateWasmUrl and loadEngineGlue (step 8b, P3, P5b, P9)', () => {
  // Minimal valid WASM module: exports `memory` (1 page), 0 imports.
  const MINIMAL_WASM = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, // \0asm
    0x01, 0x00, 0x00, 0x00, // version 1
    0x05, 0x03, 0x01, 0x00, 0x01, // memory section: 1 memory, min=1 page
    0x07, 0x0a, 0x01, 0x06, 0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00, // export "memory"
  ]);

  it('instantiates a minimal zero-import .wasm file URL cleanly and wraps memory', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hyperion-wasm-loader-'));
    try {
      const wasmPath = join(dir, 'test.wasm');
      writeFileSync(wasmPath, MINIMAL_WASM);
      const { glue, output } = await instantiateWasmUrl(pathToFileURL(wasmPath));
      expect(glue.memory).toBeInstanceOf(WebAssembly.Memory);
      expect((output as WebAssembly.Exports).memory).toBe(glue.memory);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('caches compiled WebAssembly.Module per URL across instantiations while isolating linear memories, and evicts on error', async () => {
    const { clearWasmModuleCache } = await import('./wasm-loader');
    clearWasmModuleCache();
    const dir = mkdtempSync(join(tmpdir(), 'hyperion-wasm-cache-'));
    const compileSpy = vi.spyOn(WebAssembly, 'compile');
    try {
      const wasmPath = join(dir, 'cached.wasm');
      writeFileSync(wasmPath, MINIMAL_WASM);
      const url = pathToFileURL(wasmPath);

      const first = await instantiateWasmUrl(url);
      const second = await instantiateWasmUrl(url);
      expect(compileSpy).toHaveBeenCalledTimes(1);
      expect(first.glue.memory).not.toBe(second.glue.memory);

      // Eviction on error: missing URL rejects, then once created succeeds.
      const missingUrl = pathToFileURL(join(dir, 'late.wasm'));
      await expect(instantiateWasmUrl(missingUrl)).rejects.toThrow();
      writeFileSync(join(dir, 'late.wasm'), MINIMAL_WASM);
      const recovered = await instantiateWasmUrl(missingUrl);
      expect(recovered.glue.memory).toBeInstanceOf(WebAssembly.Memory);
    } finally {
      compileSpy.mockRestore();
      clearWasmModuleCache();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('loads the selected asset build, invokes instantiate once, and returns { glue, output }', async () => {
    const fakeOutput = { memory: new WebAssembly.Memory({ initial: 1 }) };
    const wrappedGlue = { memory: fakeOutput.memory, engine_init: vi.fn() };
    const coreUrl = new URL('file:///tmp/core.wasm');
    const physicsUrl = new URL('file:///tmp/physics.wasm');
    const instantiateFn = vi.fn(async () => ({ glue: wrappedGlue, output: fakeOutput }));

    const res = await loadEngineGlue(
      'core',
      {
        core: async () => ({ wasmUrl: coreUrl }),
        'core-dev': async () => ({ wasmUrl: new URL('file:///tmp/core-dev.wasm') }),
        physics: async () => ({ wasmUrl: physicsUrl }),
        'physics-lite': async () => ({ wasmUrl: new URL('file:///tmp/physics-lite.wasm') }),
      },
      instantiateFn,
    );
    expect(instantiateFn).toHaveBeenCalledExactlyOnceWith(coreUrl);
    expect(res).toEqual({ glue: wrappedGlue, output: fakeOutput });
  });

  it('maps asset import failures and instantiation rejections to WasmBuildError with reason load', async () => {
    const boom = new Error('404 Not Found');
    await expect(
      loadEngineGlue(
        'physics',
        {
          core: async () => ({ wasmUrl: new URL('file:///tmp/core.wasm') }),
          'core-dev': async () => ({ wasmUrl: new URL('file:///tmp/core-dev.wasm') }),
          physics: async () => { throw boom; },
          'physics-lite': async () => ({ wasmUrl: new URL('file:///tmp/physics-lite.wasm') }),
        },
        vi.fn(),
      ),
    ).rejects.toMatchObject({
      name: 'WasmBuildError',
      build: 'physics',
      reason: 'load',
      specifier: '../wasm-physics/hyperion_core.wasm',
      npmScript: 'build:wasm:physics',
    });

    await expect(
      loadEngineGlue(
        'core',
        {
          core: async () => ({ wasmUrl: new URL('file:///tmp/core.wasm') }),
          'core-dev': async () => ({ wasmUrl: new URL('file:///tmp/core-dev.wasm') }),
          physics: async () => ({ wasmUrl: new URL('file:///tmp/physics.wasm') }),
          'physics-lite': async () => ({ wasmUrl: new URL('file:///tmp/physics-lite.wasm') }),
        },
        async () => { throw new Error('bad wasm'); },
      ),
    ).rejects.toBeInstanceOf(WasmBuildError);
  });

  it('WorkerStartError keeps a distinct class and name', () => {
    const err = new WorkerStartError('worker failed');
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('WorkerStartError');
  });
});

describe('WASM import isolation and worker bundler format (step 8b, P5b, P8, P9)', () => {
  it('removes legacy wasm-glue-*.ts and allows only wasm-asset-*.ts and real-wasm.fixture.ts to reference ts/wasm*/hyperion_core.wasm', () => {
    const srcRoot = fileURLToPath(new URL('.', import.meta.url));
    expect(existsSync(join(srcRoot, 'wasm-glue-core.ts'))).toBe(false);
    expect(existsSync(join(srcRoot, 'wasm-glue-physics.ts'))).toBe(false);

    const legacyRe = /hyperion_core\.js|hyperion_core_bg\.wasm/;
    const wasmAssetRe = /(?:from\s+|import\s+|import\s*\([^)]*|new\s+URL\s*\(\s*)['"](?:\.\.\/)+wasm(?:-dev|-physics(?:\/lite)?)?\/hyperion_core\.wasm['"]/;
    const legacyOffenders: string[] = [];
    const assetRefs: string[] = [];

    function walk(dir: string) {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) {
          walk(full);
          continue;
        }
        if (!entry.endsWith('.ts') || entry.endsWith('.test.ts')) continue;
        const text = readFileSync(full, 'utf8');
        if (legacyRe.test(text)) {
          legacyOffenders.push(full.slice(srcRoot.length));
        }
        if (wasmAssetRe.test(text)) {
          assetRefs.push(full.slice(srcRoot.length));
        }
      }
    }
    walk(srcRoot);
    expect(legacyOffenders).toEqual([]);
    expect(assetRefs.sort()).toEqual([
      'real-wasm.fixture.ts',
      'wasm-asset-core-dev.ts',
      'wasm-asset-core.ts',
      'wasm-asset-physics-lite.ts',
      'wasm-asset-physics.ts',
    ]);
  });

  it('configures Vite worker.format as es for ES module code splitting', () => {
    const viteConfig = readFileSync(new URL('../vite.config.ts', import.meta.url), 'utf8');
    expect(viteConfig).toMatch(/worker\s*:\s*\{[^}]*format\s*:\s*['"]es['"]/);
  });
});
