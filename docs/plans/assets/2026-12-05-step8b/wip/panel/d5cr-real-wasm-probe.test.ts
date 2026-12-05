// Throwaway probe (panel decision 5, cost/risk lens): can vitest drive the
// facade over the REAL ts/wasm-physics build in Mode C, through the loadWasm
// seam, and skip cleanly when the (gitignored) build is absent?
import { describe, it, expect, vi, afterEach } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Hyperion } from './hyperion';
import { createDirectBridge } from './worker-bridge';
import type { ResolvedConfig } from './types';

const jsUrl = new URL('../wasm-physics/hyperion_core.js', import.meta.url);
const wasmPath = fileURLToPath(new URL('../wasm-physics/hyperion_core_bg.wasm', import.meta.url));
const available = existsSync(fileURLToPath(jsUrl)) && existsSync(wasmPath);

function config(): ResolvedConfig {
  return {
    canvas: {} as HTMLCanvasElement, maxEntities: 100_000, commandBufferSize: 64 * 1024,
    backpressure: 'retry-queue', fixedTimestep: 1 / 60, preferredMode: 'C', scatterThreshold: 0.3,
    textureStreaming: false, streamingBudgetBytesPerFrame: 256 * 1024,
  };
}

const engines: Hyperion[] = [];
afterEach(() => {
  for (const e of engines.splice(0)) e.destroy();
  vi.unstubAllGlobals();
});

async function physicsEngine() {
  vi.stubGlobal('crossOriginIsolated', true);
  const t0 = performance.now();
  const mod = (await import(/* @vite-ignore */ jsUrl.href)) as Record<string, any>;
  await mod.default({ module_or_path: readFileSync(wasmPath) });
  const loadMs = performance.now() - t0;
  const bridge = await createDirectBridge(async () => ({ ...mod, default: async () => {} }));
  const engine = Hyperion.fromParts(config(), bridge, null);
  engines.push(engine);
  // What 8b's Mode C wiring would do: hand PhysicsAPI the module plus `memory`.
  engine.physics._init({ ...(mod as any), memory: mod.engine_memory() });
  const tick = () => (engine as unknown as { tick(dt: number): void }).tick(1 / 60);
  return { engine, tick, loadMs, mod };
}

describe.skipIf(!available)('PhysicsAPI over the real physics build (Mode C)', () => {
  it('sensor enter/exit, raycast, AABB/circle queries and isGrounded', async () => {
    const { engine, tick, loadMs } = await physicsEngine();
    const sensor = engine.spawn({ mode: '2d' }).position(0, 0)
      .rigidBody('static').collider('box', { width: 4, height: 4, sensor: true });
    const ball = engine.spawn({ mode: '2d' }).position(10, 0)
      .rigidBody('dynamic').gravityScale(0).collider('circle', { radius: 0.5 });
    const wall = engine.spawn({ mode: '2d' }).position(0, 10)
      .rigidBody('static').collider('box', { width: 2, height: 2 });
    const enter = vi.fn();
    const exit = vi.fn();
    engine.physics.onSensorEnter(sensor.id, enter);
    engine.physics.onSensorExit(sensor.id, exit);

    tick(); tick();
    expect(enter).not.toHaveBeenCalled();
    // Commands reach Rapier inside a fixed tick: the queries see the colliders now.
    const hit = engine.physics.raycast(0, 5, 0, 1, 100);
    expect(hit?.entityId).toBe(wall.id);
    expect(hit?.toi).toBeCloseTo(4, 4); // wall bottom face at y = 9
    expect(hit?.normalY).toBeCloseTo(-1, 4);
    // Sensors are hit by queries (QueryFilter::default)
    expect(engine.physics.raycast(-5, 0, 1, 0, 100)?.entityId).toBe(sensor.id);
    expect(engine.physics.queryAABB(-0.1, 9.9, 0.1, 10.1)).toEqual([wall.id]);
    expect(engine.physics.queryCircle(10, 0, 0.1)).toEqual([ball.id]);
    expect(engine.physics.queryCircle(50, 50, 0.1)).toEqual([]);

    ball.teleport(0, 0);
    tick();
    expect(enter).toHaveBeenCalledWith(ball.id);
    ball.teleport(10, 0);
    tick();
    expect(exit).toHaveBeenCalledWith(ball.id);
    console.log(`[probe] real wasm-physics load+init ${loadMs.toFixed(1)} ms`);
  });

  it('isGrounded with the pixel-space default gravity (+Y)', async () => {
    const { engine, tick } = await physicsEngine();
    engine.spawn({ mode: '2d' }).position(0, 2)
      .rigidBody('static').collider('box', { width: 20, height: 0.5 });
    const hero = engine.spawn({ mode: '2d' }).position(0, 0)
      .rigidBody('kinematic').collider('circle', { radius: 0.5 }).characterController();
    tick();
    expect(engine.physics.isGrounded(hero.id)).toBe(false);
    for (let i = 0; i < 30; i++) { hero.moveCharacter(0, 0.2); tick(); }
    expect(engine.physics.isGrounded(hero.id)).toBe(true);
  });

  it('a despawn inside a sensor: the exit names the old id, before the id is released', async () => {
    const { engine, tick, mod } = await physicsEngine();
    const sensor = engine.spawn({ mode: '2d' }).position(0, 0)
      .rigidBody('static').collider('box', { width: 4, height: 4, sensor: true });
    const ball = engine.spawn({ mode: '2d' }).position(0, 0)
      .rigidBody('dynamic').gravityScale(0).collider('circle', { radius: 0.5 });
    const log: string[] = [];
    engine.physics.onSensorEnter(sensor.id, (o) => log.push(`enter ${o}`));
    engine.physics.onSensorExit(sensor.id, (o) => log.push(`exit ${o}`));
    (engine as unknown as { eventBus: { on(e: string, f: (d: unknown) => void): void } })
      .eventBus.on('entity:released', (id) => log.push(`released ${id}`));
    tick(); tick();
    // Loopback: the records the worker would post survive a structured clone with transfer.
    const id = ball.id;
    ball.destroy();
    tick();
    const n = mod.engine_collision_events_count();
    const ptr = mod.engine_collision_events_ptr();
    const copy = new Uint8Array(mod.engine_memory().buffer, ptr, n * 12).slice().buffer;
    const cloned = structuredClone({ collisions: copy }, { transfer: [copy] });
    expect(copy.byteLength).toBe(0); // transferred
    const { drainCollisionEvents } = await import('./physics-api');
    const events = drainCollisionEvents(cloned.collisions, 0, n);
    expect(events).toEqual([{ entityA: sensor.id, entityB: id, started: false, isSensor: true }].map((e) =>
      events[0]?.entityA === id ? { ...e, entityA: id, entityB: sensor.id } : e));
    for (let i = 0; i < 3; i++) tick();
    expect(log).toEqual([`enter ${id}`, `exit ${id}`, `released ${id}`]);
  });

  it('contact-force events need a pair pressed together', async () => {
    const { engine, tick } = await physicsEngine();
    const floor = engine.spawn({ mode: '2d' }).position(0, 2)
      .rigidBody('static').collider('box', { width: 20, height: 0.5 });
    const box = engine.spawn({ mode: '2d' }).position(0, 1)
      .rigidBody('dynamic').collider('box', { width: 1, height: 1 }).colliderEvents(true, true);
    const forces = vi.fn();
    const starts = vi.fn();
    engine.physics.onContactForce(forces);
    engine.physics.onCollisionStart(starts);
    for (let i = 0; i < 30; i++) tick();
    expect(starts).toHaveBeenCalled();
    expect(forces).toHaveBeenCalled();
    const [a, b] = forces.mock.calls[0];
    expect([a, b].sort()).toEqual([floor.id, box.id].sort());
  });
});

describe.skipIf(available)('real physics build absent', () => {
  it('skips', () => { expect(available).toBe(false); });
});
