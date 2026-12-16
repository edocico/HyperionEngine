import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestReporter } from './demo/types';
import { checkPhysics, gravityVerdict, PHYSICS_CHECK_NAMES, type GravitySample } from './demo/physics';
import type { SystemViews } from './system-views';
import type { DirectWasmEngine } from './protocol.generated';
import { computeSharedRenderStateByteLength } from './shared-render-state';
import {
  checkRealWasmFreshness,
  createHeadlessRealEngine,
  destroyTrackedEngines,
  evaluateRealWasmGate,
  loadNodeRealWasm,
  realWasmBuildsAvailable,
  requireRealWasmOrSkip,
  runRawCommandParity,
} from './real-wasm.fixture';

const gateStatus = evaluateRealWasmGate();
const runRealTests = gateStatus.shouldRun;

afterEach(() => {
  destroyTrackedEngines();
});

describe('real-WASM L2 gate contract (step 8b, P9)', () => {
  it('detects missing and stale builds by mtime and switches skip vs fail via HYPERION_REQUIRE_REAL_WASM=1', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hyperion-l2-gate-'));
    try {
      mkdirSync(join(dir, 'crates/hyperion-core/src'), { recursive: true });
      mkdirSync(join(dir, 'ts/wasm'), { recursive: true });
      mkdirSync(join(dir, 'ts/wasm-physics'), { recursive: true });
      const cargoToml = join(dir, 'crates/hyperion-core/Cargo.toml');
      const rsFile = join(dir, 'crates/hyperion-core/src/lib.rs');
      writeFileSync(cargoToml, '[package]\nname = "hyperion-core"\n');
      writeFileSync(rsFile, 'pub fn f() {}');

      // Missing binaries
      const missingCore = checkRealWasmFreshness('core', dir);
      expect(missingCore.ok).toBe(false);
      expect(missingCore.reason).toContain('missing');

      const skipGate = evaluateRealWasmGate(dir, undefined);
      expect(skipGate.shouldRun).toBe(false);
      expect(skipGate.reason).toContain('missing');
      expect(() => requireRealWasmOrSkip(dir, { HYPERION_REQUIRE_REAL_WASM: '1' })).toThrow(/missing/i);

      // Fresh binaries (mtime newer than Rust sources)
      const tOld = new Date(1_700_000_000_000);
      const tNew = new Date(1_700_000_060_000);
      utimesSync(cargoToml, tOld, tOld);
      utimesSync(rsFile, tOld, tOld);
      for (const b of ['wasm', 'wasm-physics']) {
        const w = join(dir, 'ts', b, 'hyperion_core.wasm');
        writeFileSync(w, new Uint8Array([0x00, 0x61, 0x73, 0x6d]));
        utimesSync(w, tNew, tNew);
      }
      expect(evaluateRealWasmGate(dir, undefined).shouldRun).toBe(true);

      // Touching a .rs file makes the build stale: skip without env, fail under HYPERION_REQUIRE_REAL_WASM=1
      const tStale = new Date(1_700_000_120_000);
      utimesSync(rsFile, tStale, tStale);
      const staleGate = evaluateRealWasmGate(dir, undefined);
      expect(staleGate.shouldRun).toBe(false);
      expect(staleGate.reason).toMatch(/older|stale/i);
      expect(() => requireRealWasmOrSkip(dir, { HYPERION_REQUIRE_REAL_WASM: '1' })).toThrow(/older|stale/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  if (process.env.HYPERION_REQUIRE_REAL_WASM === '1') {
    it('enforces fresh real WASM builds when HYPERION_REQUIRE_REAL_WASM=1 is set', () => {
      expect(gateStatus.shouldRun, gateStatus.reason).toBe(true);
      expect(realWasmBuildsAvailable()).toBe(true);
    });
  } else if (!runRealTests) {
    it.skip(`real-WASM L2 suite skipped: ${gateStatus.reason}`, () => {});
  }
});

describe.skipIf(!runRealTests).each(['C', 'B', 'A'] as const)(
  'real physics WASM end-to-end in Mode %s (step 8b, L2)',
  (mode) => {
    it(`runs checkPhysics cleanly on real wasm-physics in Mode ${mode}`, async () => {
      const { engine, advance } = await createHeadlessRealEngine({
        mode,
        physics: '2d',
        physicsConfig: { gravity: { x: 0, y: -20 } },
      });

      const reporter = createTestReporter();
      const entities: never[] = [];
      await checkPhysics(engine, reporter, entities, {
        requestedMode: mode,
        advance,
      });

      const results = reporter.results();
      expect(results).toHaveLength(PHYSICS_CHECK_NAMES.length);
      for (const r of results) {
        if (r.name === 'Physics debug lines' && !engine.wasmFeatures.physicsDebug) {
          expect(r.status, `${r.name}: ${r.detail}`).toBe('skip');
          expect(r.detail).toContain('build:wasm:physics:dev');
        } else {
          expect(r.status, `${r.name}: ${r.detail}`).toBe('pass');
        }
      }
      expect(results[0].detail).toContain(`mode=${mode}`);
      expect(results[0].detail).toContain('physics2d=true');
    });

    if (mode === 'A') {
      it('forwards empty-world renderState (entityCount === 0) to the Mode A render worker when the last entity is destroyed', async () => {
        const { engine, advance, forwardedRenderStates } = await createHeadlessRealEngine({
          mode: 'A',
          physics: false,
        });
        const q = engine.spawn({ mode: '2d' }).position(0, 0);
        await advance();
        expect(forwardedRenderStates.at(-1)?.entityCount).toBe(1);
        expect(engine.stats.entityCount).toBe(1);

        q.destroy();
        await advance();
        expect(engine.stats.entityCount).toBe(0);
        expect(forwardedRenderStates.at(-1)?.entityCount).toBe(0);
      });
    }

    it(`applies default y-up world (0, -9.81) at unitsPerMeter 1 and create-time physicsConfig before tick 1 in Mode ${mode}`, async () => {
      // 1. Default world (no physicsConfig passed)
      {
        const { engine, advance } = await createHeadlessRealEngine({
          mode,
          physics: '2d',
        });
        const mover = engine.spawn({ mode: '2d' })
          .position(0, 0)
          .rigidBody('dynamic')
          .gravityScale(1)
          .collider('circle', { radius: 0.5 });

        const samples: GravitySample[] = [];
        const collect = (_dt: number, views?: SystemViews) => {
          if (!views) return;
          for (let s = 0; s < views.entityCount; s++) {
            if (views.entityIds[s] === mover.id) {
              const t = engine.stats.tickCount;
              if (samples.length === 0 || samples[samples.length - 1].tickCount !== t) {
                samples.push({
                  tickCount: t,
                  x: views.transforms[s * 16 + 12],
                  y: views.transforms[s * 16 + 13],
                });
              }
              break;
            }
          }
        };
        engine.addHook('postTick', collect);
        for (let i = 0; i < 16; i++) {
          await advance();
        }
        engine.removeHook('postTick', collect);
        mover.destroy();
        await advance();

        expect(samples.length).toBeGreaterThanOrEqual(8);
        const v = gravityVerdict({
          dt: 1 / 60,
          samplesBefore: samples.slice(2, 10),
          samplesAfter: samples.slice(2, 10),
          expectInitial: [0, -9.81],
          expectRuntime: [0, -9.81],
        });
        expect(v.ok, v.detail).toBe(true);
      }

      // 2. Non-default physicsConfig ({ unitsPerMeter: 100 } -> default gravity -981) active before first tick
      {
        const { engine, advance } = await createHeadlessRealEngine({
          mode,
          physics: '2d',
          physicsConfig: { unitsPerMeter: 100 },
        });
        const mover = engine.spawn({ mode: '2d' })
          .position(0, 0)
          .rigidBody('dynamic')
          .gravityScale(1)
          .collider('circle', { radius: 0.5 });

        const samples: GravitySample[] = [];
        const collect = (_dt: number, views?: SystemViews) => {
          if (!views) return;
          for (let s = 0; s < views.entityCount; s++) {
            if (views.entityIds[s] === mover.id) {
              const t = engine.stats.tickCount;
              if (samples.length === 0 || samples[samples.length - 1].tickCount !== t) {
                samples.push({
                  tickCount: t,
                  x: views.transforms[s * 16 + 12],
                  y: views.transforms[s * 16 + 13],
                });
              }
              break;
            }
          }
        };
        engine.addHook('postTick', collect);
        for (let i = 0; i < 12; i++) {
          await advance();
        }
        engine.removeHook('postTick', collect);
        mover.destroy();
        await advance();

        // With default sub-step interpolation active and alpha=0 at exact 60Hz tick boundaries,
        // tick 1's rendered pose reflects t=0 (0), and tick 2 reveals tick 1's physics step (-0.2725 << -0.1).
        expect(samples[0].tickCount).toBe(1);
        expect(samples[1].tickCount).toBe(2);
        expect(samples[1].y).toBeLessThan(-0.1);
        const v = gravityVerdict({
          dt: 1 / 60,
          samplesBefore: samples.slice(2, 9),
          samplesAfter: samples.slice(2, 9),
          expectInitial: [0, -981],
          expectRuntime: [0, -981],
        });
        expect(v.ok, v.detail).toBe(true);
      }
    });

    it(`compacts WASM entityMapCapacity and shrinks CPU shadow/SAB after 2000 -> 10 despawn in Mode ${mode}`, async () => {
      const { engine, advance } = await createHeadlessRealEngine({
        mode,
        physics: false,
      });

      let latestViews: SystemViews | null = null;
      const hook = (_dt: number, views?: SystemViews) => {
        if (views) latestViews = views;
      };
      engine.addHook('postTick', hook);

      // Spawn 2000 entities (extId 0..1999)
      const handles = Array.from({ length: 2000 }, () => engine.spawn({ mode: '2d' }).position(1, 2));
      expect(handles[1999].id).toBe(1999);
      await advance();
      await advance();

      expect(engine.stats.entityCount).toBe(2000);
      expect(engine.memoryStats.entityMapCapacity).toBeGreaterThanOrEqual(2000);
      expect(latestViews).not.toBeNull();
      const beforeBytes = latestViews!.transforms.buffer.byteLength;
      if (mode === 'A') {
        expect(beforeBytes).toBeGreaterThanOrEqual(computeSharedRenderStateByteLength(2000));
      } else {
        expect(beforeBytes).toBeGreaterThanOrEqual(2000 * 16 * 4);
      }

      // Despawn 1990 entities, keeping extId < 10
      for (let i = 10; i < 2000; i++) {
        handles[i].destroy();
      }
      await advance();
      await advance();

      expect(engine.stats.entityCount).toBe(10);
      expect(latestViews!.entityCount).toBe(10);
      // Before compact(), EntityMap and shadow/SAB retain peak capacity >= 2000
      expect(engine.memoryStats.entityMapCapacity).toBeGreaterThanOrEqual(2000);
      expect(latestViews!.transforms.buffer.byteLength).toBe(beforeBytes);

      engine.compact({ entityMap: true, renderState: true, textures: false });
      if (mode === 'C') {
        expect(engine.memoryStats.entityMapCapacity).toBe(1024);
      }
      await advance();
      await advance();

      expect(engine.memoryStats.entityMapCapacity).toBe(1024);
      expect(latestViews!.entityCount).toBe(10);
      const afterBytes = latestViews!.transforms.buffer.byteLength;
      expect(afterBytes).toBeLessThan(beforeBytes);
      if (mode === 'A') {
        expect(afterBytes).toBe(computeSharedRenderStateByteLength(64));
      } else {
        expect(afterBytes).toBe(64 * 16 * 4);
      }
      expect(Array.from(latestViews!.entityIds).sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);

      engine.removeHook('postTick', hook);
      for (let i = 0; i < 10; i++) handles[i].destroy();
      await advance();
    });
  },
);

describe.skipIf(!runRealTests)('real core vs physics SoA parity (step 8b, L2, P9)', () => {
  it('produces byte-identical SoA render buffers on real core and physics builds for the same command stream', async () => {
    const core = await runRawCommandParity('core');
    const phys = await runRawCommandParity('physics');

    expect(phys.entityCount).toBe(core.entityCount);
    expect(phys.entityCount).toBeGreaterThan(0);
    expect(Array.from(new Uint8Array(phys.transforms))).toEqual(Array.from(new Uint8Array(core.transforms)));
    expect(Array.from(new Uint8Array(phys.bounds))).toEqual(Array.from(new Uint8Array(core.bounds)));
    expect(Array.from(new Uint8Array(phys.renderMeta))).toEqual(Array.from(new Uint8Array(core.renderMeta)));
    expect(Array.from(new Uint8Array(phys.texIndices))).toEqual(Array.from(new Uint8Array(core.texIndices)));
    expect(Array.from(new Uint8Array(phys.primParams))).toEqual(Array.from(new Uint8Array(core.primParams)));
    expect(Array.from(new Uint8Array(phys.entityIds))).toEqual(Array.from(new Uint8Array(core.entityIds)));
  });

  it('ships zero WASM host imports on both builds, grows CMD_SCRATCH past 64 KB without truncation, and returns boolean false for invalid physics config', async () => {
    const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
    for (const rel of ['ts/wasm/hyperion_core.wasm', 'ts/wasm-physics/hyperion_core.wasm']) {
      const mod = new WebAssembly.Module(readFileSync(join(repoRoot, rel)));
      expect(WebAssembly.Module.imports(mod)).toEqual([]);
    }

    // 1. > 64 KB command packet (12,000 v2 SpawnEntity packets = 144,000 B > 65,536 B INITIAL_CMD_SCRATCH_CAP)
    const { glue: coreGlue } = await loadNodeRealWasm('core');
    const engine = coreGlue as unknown as DirectWasmEngine;
    engine.engine_init();
    const spawnCount = 12_000;
    const packet = new Uint8Array(spawnCount * 12);
    const dv = new DataView(packet.buffer);
    for (let i = 0; i < spawnCount; i++) {
      const off = i * 12;
      packet[off] = 1; // CommandType.SpawnEntity
      dv.setUint16(off + 2, 1, true);
      dv.setUint32(off + 4, i + 1, true);
      packet[off + 8] = 1; // 2D
    }
    expect(packet.byteLength).toBe(144_000);
    engine.engine_push_commands(packet);
    engine.engine_update(1 / 60);
    expect(engine.engine_dropped_command_bytes?.()).toBe(0);
    expect(engine.engine_rejected_command_count?.()).toBe(0);
    expect(engine.engine_gpu_entity_count()).toBe(spawnCount);
    expect(engine.engine_cmd_scratch_cap?.()).toBeGreaterThanOrEqual(144_000);

    // 2. engine_physics_configure returns real JS boolean false (not numeric 0) on invalid inputs
    const { glue: physGlue } = await loadNodeRealWasm('physics');
    const physEngine = physGlue as unknown as DirectWasmEngine;
    physEngine.engine_init();
    expect(physEngine.engine_physics_configure?.(0, Number.NaN, 100)).toBe(false);
    expect(physEngine.engine_physics_configure?.(0, -9.81, 100)).toBe(true);
  });

  it('isolates multiple generational engine handles on a single real WebAssembly.Instance (C1.2)', async () => {
    const { bindWasmEngineHandle } = await import('./wasm-loader');
    const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
    const mod = new WebAssembly.Module(readFileSync(join(repoRoot, 'ts/wasm/hyperion_core.wasm')));
    const instance = await WebAssembly.instantiate(mod, {});
    const raw = instance.exports as unknown as Record<string, unknown>;
    const createHandle = raw.engine_create as () => number;

    const h1 = createHandle() >>> 0;
    const h2 = createHandle() >>> 0;
    expect(h1).not.toBe(0);
    expect(h2).not.toBe(0);
    expect(h1).not.toBe(h2);

    const eng1 = bindWasmEngineHandle(raw, h1) as unknown as DirectWasmEngine;
    const eng2 = bindWasmEngineHandle(raw, h2) as unknown as DirectWasmEngine;

    const makeSpawns = (count: number, idOffset: number): Uint8Array => {
      const buf = new Uint8Array(count * 12);
      const dv = new DataView(buf.buffer);
      for (let i = 0; i < count; i++) {
        const off = i * 12;
        buf[off] = 1; // SpawnEntity
        dv.setUint16(off + 2, 1, true);
        dv.setUint32(off + 4, idOffset + i + 1, true);
        buf[off + 8] = 1; // 2D
      }
      return buf;
    };

    eng1.engine_push_commands(makeSpawns(3, 0));
    eng1.engine_update(1 / 60);
    eng2.engine_push_commands(makeSpawns(7, 100));
    eng2.engine_update(1 / 60);

    expect(eng1.engine_gpu_entity_count()).toBe(3);
    expect(eng2.engine_gpu_entity_count()).toBe(7);

    expect(eng1.engine_destroy?.()).toBe(true);
    expect(eng1.engine_destroy?.()).toBe(false);
    expect(eng1.engine_gpu_entity_count()).toBe(0);
    expect(eng2.engine_gpu_entity_count()).toBe(7);

    const h3 = createHandle() >>> 0;
    expect(h3).not.toBe(h1); // generation incremented on slot reuse
    const eng3 = bindWasmEngineHandle(raw, h3) as unknown as DirectWasmEngine;
    expect(eng3.engine_gpu_entity_count()).toBe(0);
    expect(eng2.engine_destroy?.()).toBe(true);
    expect(eng3.engine_destroy?.()).toBe(true);
  });
});
