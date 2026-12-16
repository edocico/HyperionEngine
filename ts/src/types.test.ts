import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  validateConfig,
  MAX_GPU_ENTITIES,
  FIXED_TIMESTEP,
  WebGpuUnavailableError,
  serializeSnapshot,
  deserializeSnapshot,
  type HyperionConfig,
} from './types';
import {
  DEFAULT_PHYSICS_GRAVITY_X,
  DEFAULT_PHYSICS_GRAVITY_Y,
  DEFAULT_PHYSICS_UNITS_PER_METER,
  FIXED_TIMESTEP as PROTO_FIXED_TIMESTEP,
  MAX_GPU_ENTITIES as PROTO_MAX_GPU_ENTITIES,
  RING_MIN_CAPACITY,
} from './protocol.generated';

describe('validateConfig', () => {
  it('returns defaults for minimal config', () => {
    const canvas = {} as HTMLCanvasElement;
    const cfg = validateConfig({ canvas });
    expect(cfg.canvas).toBe(canvas);
    expect(cfg.maxEntities).toBe(100_000);
    expect(cfg.commandBufferSize).toBe(2 * 1024 * 1024);
    expect(cfg.backpressure).toBe('retry-queue');
    expect(cfg.preferredMode).toBe('auto');
    expect(cfg.scatterThreshold).toBe(0.3);
    expect(cfg.fixedTimestep).toBe(FIXED_TIMESTEP);
    expect('textureStreaming' in cfg).toBe(false);
    expect('streamingBudgetBytesPerFrame' in cfg).toBe(false);
    expect(FIXED_TIMESTEP).toBe(PROTO_FIXED_TIMESTEP);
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
    expect(() => validateConfig({ canvas, maxEntities: 10.5 })).toThrow('maxEntities');
    expect(() => validateConfig({ canvas, maxEntities: Number.NaN })).toThrow('maxEntities');
  });

  it('validates commandBufferSize, backpressure, preferredMode, and scatterThreshold bounds (P5)', () => {
    const canvas = {} as HTMLCanvasElement;
    expect(validateConfig({ canvas, commandBufferSize: RING_MIN_CAPACITY }).commandBufferSize).toBe(RING_MIN_CAPACITY);
    expect(validateConfig({ canvas, scatterThreshold: 0 }).scatterThreshold).toBe(0);
    expect(validateConfig({ canvas, scatterThreshold: 1 }).scatterThreshold).toBe(1);

    for (const badSize of [32, 102, 128.5, Number.NaN, Infinity]) {
      expect(() => validateConfig({ canvas, commandBufferSize: badSize }), String(badSize)).toThrow(/commandBufferSize/);
    }
    expect(() => validateConfig({ canvas, backpressure: 'invalid' as never })).toThrow(/backpressure/);
    expect(() => validateConfig({ canvas, preferredMode: 'D' as never })).toThrow(/preferredMode/);
    for (const badScatter of [-0.1, 1.1, Number.NaN, Infinity, -Infinity]) {
      expect(() => validateConfig({ canvas, scatterThreshold: badScatter }), String(badScatter)).toThrow(/scatterThreshold/);
    }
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
  it('has zero hardcoded 100_000 literals outside protocol SSOT', () => {
    const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
    const literals = (src: string) => (src.match(/\b100_000\b/g) ?? []).length;
    expect(MAX_GPU_ENTITIES).toBe(PROTO_MAX_GPU_ENTITIES);
    expect(literals(read('./types.ts')), 'types.ts').toBe(0);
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

  it('matches protocol SSOT defaults shared with PhysicsConfig::default()', () => {
    const unitsPerMeter = DEFAULT_PHYSICS_UNITS_PER_METER;
    const gx = DEFAULT_PHYSICS_GRAVITY_X;
    const gy = DEFAULT_PHYSICS_GRAVITY_Y;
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

describe('powerPreference and onWorkerTimeout config options (R2, R3)', () => {
  const canvas = {} as HTMLCanvasElement;

  it('accepts undefined, low-power, and high-performance powerPreference and rejects invalid strings', () => {
    expect(validateConfig({ canvas }).powerPreference).toBeUndefined();
    expect(validateConfig({ canvas, powerPreference: 'low-power' }).powerPreference).toBe('low-power');
    expect(validateConfig({ canvas, powerPreference: 'high-performance' }).powerPreference).toBe('high-performance');
    expect(() => validateConfig({ canvas, powerPreference: 'invalid' as never })).toThrow(/powerPreference/);
  });

  it('forwards onWorkerTimeout callback onto ResolvedConfig', () => {
    const onWorkerTimeout = () => {};
    expect(validateConfig({ canvas, onWorkerTimeout }).onWorkerTimeout).toBe(onWorkerTimeout);
  });
});

describe('headless config option and WebGpuUnavailableError (Task 11, Decision 5A)', () => {
  const canvas = {} as HTMLCanvasElement;

  it('defaults headless to false, accepts booleans, and rejects non-boolean values', () => {
    expect(validateConfig({ canvas }).headless).toBe(false);
    expect(validateConfig({ canvas, headless: false }).headless).toBe(false);
    expect(validateConfig({ canvas, headless: true }).headless).toBe(true);
    expect(() => validateConfig({ canvas, headless: 'yes' as never })).toThrow(/headless/);
  });

  it('WebGpuUnavailableError preserves name, reason, default message, and cause', () => {
    const cause = new DOMException('already transferred', 'InvalidStateError');
    const err = new WebGpuUnavailableError('canvas-already-transferred', undefined, { cause });
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('WebGpuUnavailableError');
    expect(err.reason).toBe('canvas-already-transferred');
    expect(err.message).toContain('OffscreenCanvas');
    expect(err.cause).toBe(cause);
  });
});

describe('spatialConfig option (Task 22)', () => {
  const canvas = {} as HTMLCanvasElement;

  it('forwards valid partial spatialConfig and omits when unset', () => {
    expect(validateConfig({ canvas }).spatialConfig).toBeUndefined();
    const spatialConfig = { panSpread: 40, maxDistance: 200 };
    const resolved = validateConfig({ canvas, spatialConfig });
    expect(resolved.spatialConfig).toEqual({ panSpread: 40, maxDistance: 200 });
    expect(resolved.spatialConfig).not.toBe(spatialConfig);
  });

  it('throws on non-finite or non-positive spatialConfig values', () => {
    for (const bad of [0, -10, Number.NaN, Infinity]) {
      expect(() => validateConfig({ canvas, spatialConfig: { panSpread: bad } })).toThrow(/panSpread/);
      expect(() => validateConfig({ canvas, spatialConfig: { rolloff: bad } })).toThrow(/rolloff/);
      expect(() => validateConfig({ canvas, spatialConfig: { maxDistance: bad } })).toThrow(/maxDistance/);
    }
  });
});

describe('C2.1 loop, timing & renderMode config options', () => {
  const canvas = {} as HTMLCanvasElement;

  it('applies C2.1 loop defaults and validates overrides', () => {
    const def = validateConfig({ canvas });
    expect(def.fixedTimestep).toBeCloseTo(1 / 60, 8);
    expect(def.maxSubSteps).toBe(10);
    expect(def.timeScale).toBe(1);
    expect(def.interpolation).toBe(true);
    expect(def.maxDeltaTime).toBe(0.1);
    expect(def.renderMode).toBe('continuous');

    const custom = validateConfig({
      canvas,
      fixedTimestep: 0,
      maxSubSteps: 4,
      timeScale: 0.5,
      interpolation: false,
      maxDeltaTime: 0.05,
      renderMode: 'on-demand',
    });
    expect(custom.fixedTimestep).toBe(0);
    expect(custom.maxSubSteps).toBe(4);
    expect(custom.timeScale).toBe(0.5);
    expect(custom.interpolation).toBe(false);
    expect(custom.maxDeltaTime).toBe(0.05);
    expect(custom.renderMode).toBe('on-demand');

    expect(() => validateConfig({ canvas, timeScale: -1 })).toThrow(/timeScale/);
    expect(() => validateConfig({ canvas, fixedTimestep: -0.01 })).toThrow(/fixedTimestep/);
    expect(() => validateConfig({ canvas, maxSubSteps: 0 })).toThrow(/maxSubSteps/);
    expect(() => validateConfig({ canvas, maxDeltaTime: 0 })).toThrow(/maxDeltaTime/);
    expect(() => validateConfig({ canvas, renderMode: 'bogus' as never })).toThrow(/renderMode/);
  });

  it('C2.2: validates entityIdReusePolicy and round-trips serializeSnapshot/deserializeSnapshot', () => {
    expect(validateConfig({ canvas }).entityIdReusePolicy).toBe('fresh-first');
    expect(validateConfig({ canvas, entityIdReusePolicy: 'eager' }).entityIdReusePolicy).toBe('eager');
    expect(() => validateConfig({ canvas, entityIdReusePolicy: 'bad' as never })).toThrow(/entityIdReusePolicy/);

    const raw = serializeSnapshot({
      version: 1,
      wasmBytes: new Uint8Array([1, 2, 3, 4]),
      textures: { 65537: { url: '/tex/hero.png', opts: { filter: 'nearest' } } },
      entityIds: [0, 3, 9],
      loopConfig: { timeScale: 0.5, fixedTimestep: 1 / 120 },
    });
    const decoded = deserializeSnapshot(raw);
    expect(decoded.version).toBe(1);
    expect(decoded.wasmBytes).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(decoded.textures[65537]).toEqual({ url: '/tex/hero.png', opts: { filter: 'nearest' } });
    expect(decoded.entityIds).toEqual([0, 3, 9]);
    expect(decoded.loopConfig).toEqual({ timeScale: 0.5, fixedTimestep: 1 / 120 });

    expect(() => deserializeSnapshot(new Uint8Array([0, 1, 2]))).toThrow(/HYPS/);
  });
});
