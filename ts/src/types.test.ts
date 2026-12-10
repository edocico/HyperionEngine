import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { validateConfig, MAX_GPU_ENTITIES, type HyperionConfig } from './types';

describe('validateConfig', () => {
  it('returns defaults for minimal config', () => {
    const canvas = {} as HTMLCanvasElement;
    const cfg = validateConfig({ canvas });
    expect(cfg.canvas).toBe(canvas);
    expect(cfg.maxEntities).toBe(100_000);
    expect(cfg.commandBufferSize).toBe(64 * 1024);
    expect(cfg.backpressure).toBe('retry-queue');
    expect(cfg.fixedTimestep).toBeCloseTo(1 / 60);
    expect(cfg.preferredMode).toBe('auto');
  });

  it('preserves user overrides', () => {
    const canvas = {} as HTMLCanvasElement;
    const cfg = validateConfig({
      canvas,
      maxEntities: 50_000,
      backpressure: 'drop',
      preferredMode: 'C',
    });
    expect(cfg.maxEntities).toBe(50_000);
    expect(cfg.backpressure).toBe('drop');
    expect(cfg.preferredMode).toBe('C');
  });

  it('throws on missing canvas', () => {
    expect(() => validateConfig({} as HyperionConfig)).toThrow('canvas is required');
  });

  it('throws on invalid maxEntities', () => {
    const canvas = {} as HTMLCanvasElement;
    expect(() => validateConfig({ canvas, maxEntities: -1 })).toThrow('maxEntities');
    expect(() => validateConfig({ canvas, maxEntities: 0 })).toThrow('maxEntities');
  });

  it('defaults maxEntities to MAX_GPU_ENTITIES and accepts exactly that many', () => {
    const canvas = {} as HTMLCanvasElement;
    expect(validateConfig({ canvas }).maxEntities).toBe(MAX_GPU_ENTITIES);
    expect(validateConfig({ canvas, maxEntities: MAX_GPU_ENTITIES }).maxEntities).toBe(MAX_GPU_ENTITIES);
  });

  it('rejects maxEntities above MAX_GPU_ENTITIES, naming the limit', () => {
    const canvas = {} as HTMLCanvasElement;
    expect(() => validateConfig({ canvas, maxEntities: MAX_GPU_ENTITIES + 1 }))
      .toThrow(`maxEntities (${MAX_GPU_ENTITIES + 1}) exceeds MAX_GPU_ENTITIES (${MAX_GPU_ENTITIES})`);
  });
});

describe('MAX_GPU_ENTITIES', () => {
  it('is the only copy of the GPU capacity (phase 5b §6.4)', () => {
    const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
    const literals = (src: string) => (src.match(/\b100_000\b/g) ?? []).length;
    expect(literals(read('./types.ts')), 'types.ts: the declaration only').toBe(1);
    expect(literals(read('./renderer.ts')), 'renderer.ts').toBe(0);
    expect(literals(read('./render/passes/cull-pass.ts')), 'cull-pass.ts').toBe(0);
  });
});

describe('physicsConfig (step 8b, decision 4 (iii-b), U2)', () => {
  const canvas = {} as HTMLCanvasElement;
  const resolve = (physicsConfig?: HyperionConfig['physicsConfig']) =>
    validateConfig({ canvas, physicsConfig }).physicsConfig;

  it('resolves the y-up unit world by default', () => {
    expect(resolve()).toEqual({ unitsPerMeter: 1, gravity: { x: 0, y: -9.81 } });
    expect(resolve({})).toEqual({ unitsPerMeter: 1, gravity: { x: 0, y: -9.81 } });
  });

  it('scales the default gravity with unitsPerMeter', () => {
    expect(resolve({ unitsPerMeter: 100 })).toEqual({ unitsPerMeter: 100, gravity: { x: 0, y: -981 } });
    expect(resolve({ unitsPerMeter: 2 }).gravity).toEqual({ x: 0, y: -9.81 * 2 });
  });

  it('keeps a gravity given explicitly, as a copy', () => {
    const gravity = { x: 1, y: 2 };
    const resolved = resolve({ unitsPerMeter: 100, gravity });
    expect(resolved).toEqual({ unitsPerMeter: 100, gravity: { x: 1, y: 2 } });
    expect(resolved.gravity).not.toBe(gravity);
    expect(resolve({ gravity: { x: 0, y: 0 } })).toEqual({ unitsPerMeter: 1, gravity: { x: 0, y: 0 } });
  });

  it('throws on a unitsPerMeter that is not a finite number above 0', () => {
    for (const unitsPerMeter of [Number.NaN, Infinity, -Infinity, 0, -1]) {
      expect(() => resolve({ unitsPerMeter }), String(unitsPerMeter))
        .toThrow(`physicsConfig.unitsPerMeter must be a finite number above 0, got ${unitsPerMeter}`);
    }
  });

  it('throws on a gravity that is not finite', () => {
    for (const gravity of [{ x: Number.NaN, y: 0 }, { x: 0, y: Infinity }, { x: 0, y: -Infinity }]) {
      expect(() => resolve({ gravity }), `(${gravity.x}, ${gravity.y})`)
        .toThrow(`physicsConfig.gravity must have a finite x and y, got (${gravity.x}, ${gravity.y})`);
    }
  });

  it('matches PhysicsConfig::default() in physics.rs', () => {
    const rust = readFileSync(new URL('../../crates/hyperion-core/src/physics.rs', import.meta.url), 'utf8');
    const m = /impl Default for PhysicsConfig \{[\s\S]*?Self \{ units_per_meter: (-?[0-9.]+), gravity: Vector::new\((-?[0-9.]+), (-?[0-9.]+)\) \}/
      .exec(rust);
    expect(m, 'the literal of PhysicsConfig::default()').not.toBeNull();
    const [unitsPerMeter, gx, gy] = [Number(m![1]), Number(m![2]), Number(m![3])];
    expect(resolve()).toEqual({ unitsPerMeter, gravity: { x: gx, y: gy } });
    // The default gravity scales with unitsPerMeter from the same per-unit value.
    expect(resolve({ unitsPerMeter: 100 }).gravity)
      .toEqual({ x: (gx / unitsPerMeter) * 100, y: (gy / unitsPerMeter) * 100 });
  });
});

describe('physics build option (step 8b, Task 7)', () => {
  const canvas = {} as HTMLCanvasElement;

  it('defaults physics to false and accepts false or 2d', () => {
    expect(validateConfig({ canvas }).physics).toBe(false);
    expect(validateConfig({ canvas, physics: false }).physics).toBe(false);
    expect(validateConfig({ canvas, physics: '2d' }).physics).toBe('2d');
  });

  it('throws on any value other than false or 2d', () => {
    for (const bad of ['3d', true, 'yes', 1, null] as unknown[]) {
      expect(() => validateConfig({ canvas, physics: bad as never }), String(bad)).toThrow();
    }
  });
});
