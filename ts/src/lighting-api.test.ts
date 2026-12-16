import { describe, it, expect, beforeEach } from 'vitest';
import { LightingAPI, DEFAULT_LIGHTING_QUALITY } from './lighting-api';
import { BackpressuredProducer } from './backpressure';
import { RingBufferProducer, extractUnread, CommandType } from './ring-buffer';
import type { EngineBridge, GPURenderState } from './worker-bridge';
import { makeRenderState as emptyRenderState } from './render-state.fixture';

const HEADER = 32;

function setup() {
  // Not `createRingBuffer()`: it reads `crossOriginIsolated`, which the node
  // test environment does not define. Same shortcut as backpressure.test.ts.
  const sab = new SharedArrayBuffer(HEADER + 4096);
  const producer = new BackpressuredProducer(new RingBufferProducer(sab));
  let renderState: GPURenderState | null = null;
  const bridge = {
    get latestRenderState() { return renderState; },
  } as unknown as EngineBridge;
  const api = new LightingAPI();
  api._init(producer, bridge);
  return {
    api, producer, sab,
    setRenderState(rs: GPURenderState | null) { renderState = rs; },
    flush(): Uint8Array {
      producer.flush();
      return extractUnread(sab).bytes;
    },
  };
}

describe('LightingAPI — backend', () => {
  let t: ReturnType<typeof setup>;
  beforeEach(() => { t = setup(); });

  it('emits SetLightingBackend against the entity-0 sentinel', () => {
    t.api.setBackend('lit');
    const bytes = t.flush();
    expect(bytes[0]).toBe(CommandType.SetLightingBackend);
    expect(new DataView(bytes.buffer, bytes.byteOffset).getUint32(4, true)).toBe(0);
    expect(bytes[8]).toBe(1);
  });

  it('maps every backend name to its wire id', () => {
    for (const [name, id] of [['off', 0], ['lit', 1], ['gi', 2]] as const) {
      const s = setup();
      s.api.setBackend(name);
      expect(s.flush()[8], name).toBe(id);
    }
  });

  it('rejects an unknown backend instead of silently doing nothing', () => {
    // @ts-expect-error deliberately outside the union
    expect(() => t.api.setBackend('raytraced')).toThrow(/Unknown lighting backend/);
  });

  it('reads the backend back from the engine, not from a local copy', () => {
    // Nothing has ticked yet: the command is still in flight.
    t.api.setBackend('gi');
    expect(t.api.backend).toBe('off');
    // After the engine has processed it and reported back:
    t.setRenderState(emptyRenderState({ lightingBackend: 2 }));
    expect(t.api.backend).toBe('gi');
  });

  it('reports off when an unknown backend id comes back', () => {
    t.setRenderState(emptyRenderState({ lightingBackend: 99 }));
    expect(t.api.backend).toBe('off');
  });
});

describe('LightingAPI — ambient', () => {
  let t: ReturnType<typeof setup>;
  beforeEach(() => { t = setup(); });

  it('emits 4 f32 for a hex colour', () => {
    t.api.setAmbient('#4080c0', 2);
    const bytes = t.flush();
    expect(bytes[0]).toBe(CommandType.SetAmbientLight);
    const dv = new DataView(bytes.buffer, bytes.byteOffset);
    expect(dv.getFloat32(8, true)).toBeCloseTo(0x40 / 255, 5);
    expect(dv.getFloat32(12, true)).toBeCloseTo(0x80 / 255, 5);
    expect(dv.getFloat32(16, true)).toBeCloseTo(0xc0 / 255, 5);
    expect(dv.getFloat32(20, true)).toBeCloseTo(2);
  });

  it('accepts 3-digit hex, 6-digit hex and a numeric triple alike', () => {
    for (const c of ['#f00', '#ff0000', [1, 0, 0] as const]) {
      const s = setup();
      s.api.setAmbient(c);
      const bytes = s.flush();
      const dv = new DataView(bytes.buffer, bytes.byteOffset);
      expect(dv.getFloat32(8, true), String(c)).toBeCloseTo(1);
      expect(dv.getFloat32(12, true), String(c)).toBeCloseTo(0);
      expect(dv.getFloat32(16, true), String(c)).toBeCloseTo(0);
    }
  });

  it('defaults intensity to 1', () => {
    t.api.setAmbient('#ffffff');
    const bytes = t.flush();
    expect(new DataView(bytes.buffer, bytes.byteOffset).getFloat32(20, true)).toBeCloseTo(1);
  });

  it('rejects a malformed colour rather than emitting garbage', () => {
    expect(() => t.api.setAmbient('#12')).toThrow(/Invalid ambient color/);
    expect(() => t.api.setAmbient('nope')).toThrow(/Invalid ambient color/);
  });

  it('rejects a non-finite intensity — it would become the clear colour', () => {
    expect(() => t.api.setAmbient('#fff', NaN)).toThrow(/must be finite/);
    expect(() => t.api.setAmbient('#fff', Infinity)).toThrow(/must be finite/);
  });

  it('reads ambient back from the engine', () => {
    t.setRenderState(emptyRenderState({
      ambientR: 0.1, ambientG: 0.2, ambientB: 0.3, ambientIntensity: 1.5,
    }));
    expect(t.api.ambient).toEqual([0.1, 0.2, 0.3, 1.5]);
  });

  it('reports black at intensity 1 before the first tick', () => {
    expect(t.api.ambient).toEqual([0, 0, 0, 1]);
  });
});

describe('LightingAPI — quality', () => {
  let t: ReturnType<typeof setup>;
  beforeEach(() => { t = setup(); });

  it('starts at the documented defaults', () => {
    expect(t.api.quality).toEqual(DEFAULT_LIGHTING_QUALITY);
    expect(t.api.quality.sdfOversize).toBe(1.0);   // NOT Godot's 1.2 — see the doc comment
    expect(t.api.quality.deterministic).toBe(true);
    // 48, not the 16-32 of the literature: at 24 a ray grazing a sprite's face
    // spends its budget 1-2 texels at a time and leaks light behind a wall.
    // Measured 2026-09-26 on the AMD iGPU: 48 removes every leaking pixel of
    // the repro for +2% light-accum time (most rays end early anyway).
    expect(t.api.quality.shadowSteps).toBe(48);
  });

  it('merges partial updates instead of replacing the whole object', () => {
    t.api.setQuality({ shadowSteps: 32 });
    expect(t.api.quality.shadowSteps).toBe(32);
    expect(t.api.quality.bufferScale).toBe(DEFAULT_LIGHTING_QUALITY.bufferScale);
  });

  it('returns a copy, so a caller cannot mutate settings behind the API', () => {
    const q = t.api.quality;
    q.shadowSteps = 999;
    expect(t.api.quality.shadowSteps).toBe(DEFAULT_LIGHTING_QUALITY.shadowSteps);
  });

  it('emits no ring-buffer command — quality is renderer-side only', () => {
    t.api.setQuality({ bufferScale: 1, cascades: 4 });
    expect(t.flush().length).toBe(0);
  });

  it('rejects values that would produce a zero-sized or inverted texture', () => {
    expect(() => t.api.setQuality({ bufferScale: 0 })).toThrow(/bufferScale/);
    expect(() => t.api.setQuality({ bufferScale: -1 })).toThrow(/bufferScale/);
    expect(() => t.api.setQuality({ bufferScale: 1.5 })).toThrow(/bufferScale/);
    expect(() => t.api.setQuality({ sdfOversize: 0.5 })).toThrow(/sdfOversize/);
    expect(() => t.api.setQuality({ shadowSteps: 0 })).toThrow(/shadowSteps/);
    expect(() => t.api.setQuality({ bufferScale: NaN })).toThrow(/must be finite/);
  });

  it('flags a rebuild until the renderer consumes it', () => {
    expect(t.api._needsRebuild).toBe(false);
    t.api.setQuality({ shadowSteps: 16 });
    expect(t.api._needsRebuild).toBe(true);
    t.api._clearRebuildFlag();
    expect(t.api._needsRebuild).toBe(false);
  });
});

describe('LightingAPI — before wiring', () => {
  it('is a safe no-op with no producer, like AudioManager before init', () => {
    const api = new LightingAPI();
    expect(() => api.setBackend('lit')).not.toThrow();
    expect(() => api.setAmbient('#fff')).not.toThrow();
    expect(api.backend).toBe('off');
    expect(api.ambient).toEqual([0, 0, 0, 1]);
  });
});

// Light layers (design 2026-09-26): which layers share a light buffer and an
// SDF is derived from the frame's state, so a stray lightLayers() call that
// adds a whole SDF flood (~1.8 ms at 1080p on an iGPU) can be seen from code.
describe('LightingAPI — groups (light layers)', () => {
  const LIGHT = 6, RECV = 1 << 10;
  const view = new Float32Array([0.1, 0, 0, 0, 0, 0.1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

  function withState(rs: GPURenderState | null, viewProjection?: () => Float32Array, textureLayersUsed?: () => ArrayLike<number> | undefined) {
    const sab = new SharedArrayBuffer(HEADER + 4096);
    const producer = new BackpressuredProducer(new RingBufferProducer(sab));
    const bridge = { get latestRenderState() { return rs; } } as unknown as EngineBridge;
    const api = new LightingAPI();
    api._init(producer, bridge, viewProjection, textureLayersUsed);
    return api;
  }

  it('is null before wiring, without a frame, or without a camera', () => {
    expect(new LightingAPI().groups).toBeNull();
    expect(withState(null, () => view).groups).toBeNull();
    expect(withState(emptyRenderState(), undefined).groups).toBeNull();
  });

  it('reports the groups the renderer forms this frame', () => {
    const renderMeta = new Uint32Array([
      0, (LIGHT | (0b01 << 16)) >>> 0,
      0, (LIGHT | (0b10 << 16)) >>> 0,
      0, (RECV | (0b01 << 16)) >>> 0,
      0, (RECV | (0b10 << 16)) >>> 0,
    ]);
    const bounds = new Float32Array(16).fill(0);
    for (let i = 0; i < 4; i++) bounds[i * 4 + 3] = 1;
    const api = withState(emptyRenderState({ entityCount: 4, renderMeta, bounds, primParams: new Float32Array(32) }), () => view);
    const groups = api.groups!;
    expect(groups.groups).toEqual([{ layers: 0b01, sdfSet: -1 }, { layers: 0b10, sdfSet: -1 }]);
    expect(groups.lightMasks.sort()).toEqual([0b01, 0b10]);
  });

  it('reports a shadowed global light (shadowedGlobalLight), which the lit backend ignores', () => {
    const GLOBAL = 3;
    const renderMeta = new Uint32Array([0, (LIGHT | (GLOBAL << 11) | (0xffff << 16)) >>> 0, 0, RECV]);
    const bounds = new Float32Array([0, 0, 0, 3.4e38, 0, 0, 0, 1]);
    const primParams = new Float32Array(16);
    primParams[7] = 1;
    const groups = withState(emptyRenderState({ entityCount: 2, renderMeta, bounds, primParams }), () => view).groups!;
    expect(groups.shadowedGlobalLight).toBe(true);
    expect(groups.sdfSets).toEqual([]);
  });

  it("reports the light list in draw order, keyed by the render state's entity ids (round step 7)", () => {
    const MIX = 2;  // LightBlendMode::Mix, at bits 14-15 (light-groups.test.ts ties both to Rust)
    const renderMeta = new Uint32Array([
      0, (LIGHT | (MIX << 14) | (0xffff << 16)) >>> 0, // slot 0: mix at z 0, id 5
      0, (LIGHT | (0xffff << 16)) >>> 0,                // slot 1: add at z 0.5, id 9
      0, (LIGHT | (0xffff << 16)) >>> 0,                // slot 2: add at z 0, id 2
    ]);
    const bounds = new Float32Array([0, 0, 0, 1, 0, 0, 0.5, 1, 0, 0, 0, 1]);
    const rs = emptyRenderState({ entityCount: 3, renderMeta, bounds, primParams: new Float32Array(24), entityIds: new Uint32Array([5, 9, 2]) });
    const groups = withState(rs, () => view).groups!;
    expect([...groups.lightOrder]).toEqual([2, 1, 0]);
    expect([...groups.lightIds]).toEqual([2, 9, 5]);
  });

  it('reports a sprite light without a texture (untexturedSpriteLight), from the render state\'s tex-indices column (round step 8)', () => {
    const SPRITE = 4;  // LightType::Sprite, at bits 11-13
    const renderMeta = new Uint32Array([0, (LIGHT | (SPRITE << 11) | (0xffff << 16)) >>> 0]);
    const rs = (texIndices?: Uint32Array) => emptyRenderState({
      entityCount: 1, renderMeta, bounds: new Float32Array([0, 0, 0, 1]), primParams: new Float32Array(8), ...(texIndices ? { texIndices } : {}),
    });
    expect(withState(rs(new Uint32Array([0])), () => view).groups!.untexturedSpriteLight).toBe(true);
    expect(withState(rs(new Uint32Array([(1 << 16) | 1])), () => view).groups!.untexturedSpriteLight).toBe(false);
    // makeRenderState's default column is empty: shorter than entityCount, ignored whole.
    expect(withState(rs(), () => view).groups!.untexturedSpriteLight).toBe(false);
  });

  it("passes the renderer's texture counts on (the 4th accessor): a sprite light past its array's used layers is untextured (round step 8)", () => {
    const SPRITE = 4;
    const renderMeta = new Uint32Array([0, (LIGHT | (SPRITE << 11) | (0xffff << 16)) >>> 0]);
    const rs = emptyRenderState({
      entityCount: 1, renderMeta, bounds: new Float32Array([0, 0, 0, 1]), primParams: new Float32Array(8),
      texIndices: new Uint32Array([(1 << 16) | 3]),  // primary tier 1, layer 3
    });
    const counts = (tier1: number) => () => Uint16Array.from([1, tier1, 0, 0, 0, 0, 0, 0]);
    expect(withState(rs, () => view, counts(4)).groups!.untexturedSpriteLight, 'layer 3 below the 4 in use').toBe(false);
    expect(withState(rs, () => view, counts(3)).groups!.untexturedSpriteLight, 'layer 3 at the count').toBe(true);
    expect(withState(rs, () => view).groups!.untexturedSpriteLight, 'no accessor (Mode A): layer 0 alone').toBe(false);
  });

  it("orders by slot when the render state has no id column (makeRenderState's default)", () => {
    const renderMeta = new Uint32Array([0, (LIGHT | (0xffff << 16)) >>> 0, 0, (LIGHT | (0xffff << 16)) >>> 0]);
    const rs = emptyRenderState({ entityCount: 2, renderMeta, bounds: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1]), primParams: new Float32Array(16) });
    expect([...withState(rs, () => view).groups!.lightIds]).toEqual([0, 1]);
  });

  it('forwards quality.sdfOversize and optional canvasSize (5th _init accessor) into groups()', () => {
    const CAST = 1 << 9;
    const renderMeta = new Uint32Array([
      0, (LIGHT | (0xffff << 16)) >>> 0,
      0, RECV,
      0, CAST,
    ]);
    // Caster at x = -12.5, r = 0.5: outside viewport [-10, 10], inside 1.2 oversize [-14, 14].
    const bounds = new Float32Array([
      0, 0, 0, 100,
      0, 0, 0, 1,
      -12.5, 0, 0, 0.5,
    ]);
    const primParams = new Float32Array(24);
    primParams[3] = 100;
    primParams[7] = 1;
    const sab = new SharedArrayBuffer(HEADER + 4096);
    const producer = new BackpressuredProducer(new RingBufferProducer(sab));
    const rs = emptyRenderState({ entityCount: 3, renderMeta, bounds, primParams });
    const bridge = { get latestRenderState() { return rs; } } as unknown as EngineBridge;
    const api = new LightingAPI();
    api._init(producer, bridge, () => view, undefined, () => [1920, 1080]);

    expect(api.groups!.sdfSets).toEqual([]);
    // Switching back works cleanly
    api.setQuality({ sdfOversize: 1.2 });
    expect(api.groups!.sdfSets).toEqual([{ occluderLayers: 1 }]);
    expect([...api.groups!.occluderOrder]).toEqual([2]);
  });

  it('forwards quality.bufferScale into groups() so SDF clamping at 1.0 takes effect (R4)', () => {
    const CAST = 1 << 9;
    const renderMeta = new Uint32Array([
      0, (LIGHT | (0xffff << 16)) >>> 0,
      0, RECV,
      0, CAST,
    ]);
    // Caster at x = -12.5, r = 0.5: visible when sdfWidth expands > 4096 (8192*0.5*1.4 = 5734),
    // clamped out when bufferScale = 1.0 already saturates maxTextureDimension2D (8192).
    const bounds = new Float32Array([
      0, 0, 0, 100,
      0, 0, 0, 1,
      -12.5, 0, 0, 0.5,
    ]);
    const primParams = new Float32Array(24);
    primParams[3] = 100;
    primParams[7] = 1;
    const sab = new SharedArrayBuffer(HEADER + 4096);
    const producer = new BackpressuredProducer(new RingBufferProducer(sab));
    const rs = emptyRenderState({ entityCount: 3, renderMeta, bounds, primParams });
    const bridge = { get latestRenderState() { return rs; } } as unknown as EngineBridge;
    const api = new LightingAPI();
    api._init(producer, bridge, () => view, undefined, () => [8192, 8192]);

    api.setQuality({ sdfOversize: 1.2, bufferScale: 0.5 });
    expect(api.groups!.sdfSets).toEqual([{ occluderLayers: 1 }]);

    api.setQuality({ sdfOversize: 1.2, bufferScale: 1.0 });
    expect(api.groups!.sdfSets).toEqual([]);
  });
});
