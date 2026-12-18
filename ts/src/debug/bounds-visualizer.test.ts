// ts/src/debug/bounds-visualizer.test.ts
import { describe, it, expect, vi } from 'vitest';
import { BoundsVisualizerPass, boundsVisualizerPlugin } from './bounds-visualizer';
import type { PluginContext } from '../plugin-context';
import { RenderPrimitiveType, RENDER_META_HIDDEN_BIT } from '../protocol.generated';

class InspectableBoundsPass extends BoundsVisualizerPass {
  get positions(): Float32Array {
    return this.vertStaging;
  }
}

function mockCtx(): PluginContext {
  const hooks: Array<{ phase: string; fn: Function }> = [];
  return {
    engine: {
      input: { onKey: vi.fn(() => vi.fn()) },
    },
    systems: {
      addPostTick: vi.fn((fn) => hooks.push({ phase: 'postTick', fn })),
      removePostTick: vi.fn(),
      addPreTick: vi.fn(),
      removePreTick: vi.fn(),
      addFrameEnd: vi.fn(),
      removeFrameEnd: vi.fn(),
    },
    events: { on: vi.fn(), off: vi.fn(), once: vi.fn(), emit: vi.fn() },
    rendering: {
      addPass: vi.fn(),
      removePass: vi.fn(),
    },
    gpu: {
      device: {} as GPUDevice,
      createBuffer: vi.fn(() => ({ destroy: vi.fn(), size: 0, mapState: 'unmapped' })),
      createTexture: vi.fn(),
      destroyTracked: vi.fn(),
    },
    storage: {
      createMap: vi.fn(() => new Map()),
      getMap: vi.fn(),
      destroyAll: vi.fn(),
    },
  } as unknown as PluginContext;
}

describe('boundsVisualizerPlugin', () => {
  it('returns a valid HyperionPlugin', () => {
    const plugin = boundsVisualizerPlugin();
    expect(plugin.name).toBe('bounds-visualizer');
    expect(typeof plugin.install).toBe('function');
  });

  it('accepts custom options', () => {
    const plugin = boundsVisualizerPlugin({ toggleKey: 'F3', maxEntities: 500 });
    expect(plugin.name).toBe('bounds-visualizer');
  });

  it('registers a postTick hook on install', () => {
    const ctx = mockCtx();
    const plugin = boundsVisualizerPlugin();
    plugin.install(ctx);
    expect(ctx.systems.addPostTick).toHaveBeenCalled();
  });

  it('registers a render pass on install', () => {
    const ctx = mockCtx();
    const plugin = boundsVisualizerPlugin();
    plugin.install(ctx);
    expect(ctx.rendering!.addPass).toHaveBeenCalled();
  });

  it('cleanup removes hook and pass', () => {
    const ctx = mockCtx();
    const plugin = boundsVisualizerPlugin();
    const cleanup = plugin.install(ctx) as () => void;
    expect(typeof cleanup).toBe('function');
    cleanup();
    expect(ctx.systems.removePostTick).toHaveBeenCalled();
    expect(ctx.rendering!.removePass).toHaveBeenCalledWith('bounds-visualizer');
  });

  it('an empty world clears the circles (the last frame\'s used to stay drawn)', () => {
    const ctx = mockCtx();
    boundsVisualizerPlugin().install(ctx);
    const hook = (ctx.systems.addPostTick as ReturnType<typeof vi.fn>).mock.calls[0][0];
    const pass = (ctx.rendering!.addPass as ReturnType<typeof vi.fn>).mock.calls[0][0];
    const generate = vi.spyOn(pass, 'generateFromBounds');
    hook(1 / 60, { entityCount: 1, bounds: new Float32Array([0, 0, 0, 1]) });
    hook(1 / 60, { entityCount: 0, bounds: new Float32Array(0) });
    expect(generate).toHaveBeenLastCalledWith(expect.any(Float32Array), 0);
  });

  it('returns void when no rendering API (headless)', () => {
    const ctx = mockCtx();
    (ctx as any).rendering = null;
    (ctx as any).gpu = null;
    const plugin = boundsVisualizerPlugin();
    const result = plugin.install(ctx);
    // Should gracefully degrade — no pass registered
    expect(result).toBeUndefined();
  });

  it('forwards views.renderMeta to pass.generateFromBounds in postTick hook', () => {
    const ctx = mockCtx();
    boundsVisualizerPlugin().install(ctx);
    const hook = (ctx.systems.addPostTick as ReturnType<typeof vi.fn>).mock.calls[0][0];
    const pass = (ctx.rendering!.addPass as ReturnType<typeof vi.fn>).mock.calls[0][0];
    const generate = vi.spyOn(pass, 'generateFromBounds');
    const bounds = new Float32Array([0, 0, 0, 1]);
    const renderMeta = new Uint32Array([0, RenderPrimitiveType.Quad]);

    hook(1 / 60, { entityCount: 1, bounds, renderMeta });
    expect(generate).toHaveBeenLastCalledWith(bounds, 1, renderMeta);
  });
});

describe('BoundsVisualizerPass', () => {
  it('skips Hidden (bit 7), Light2D (primType === 6), and non-finite / oversized (> 1e15) bounds', () => {
    const pass = new InspectableBoundsPass(16);
    const F32_MAX = 3.4028235e38;
    const bounds = new Float32Array([
      10, 20, 0, 2,         // 0: visible Quad -> drawn
      0, 0, 0, 5,           // 1: Hidden Quad -> skipped
      0, 0, 0, 50,          // 2: Light2D -> skipped
      0, 0, 0, F32_MAX,     // 3: f32::MAX radius -> skipped
      0, 0, 0, Infinity,    // 4: Infinity radius -> skipped
      0, 0, 0, NaN,         // 5: NaN radius -> skipped
      0, 0, 0, 1e16,        // 6: > 1e15 radius -> skipped
      0, 0, 0, 0,           // 7: zero radius -> skipped
      0, 0, 0, -2,          // 8: negative radius -> skipped
      Infinity, 0, 0, 1,    // 9: non-finite center -> skipped
      -5, 3, 1, 1,          // 10: visible Quad -> drawn
    ]);
    const renderMeta = new Uint32Array([
      0, RenderPrimitiveType.Quad,
      0, RenderPrimitiveType.Quad | RENDER_META_HIDDEN_BIT,
      0, RenderPrimitiveType.Light2D,
      0, RenderPrimitiveType.Quad,
      0, RenderPrimitiveType.Quad,
      0, RenderPrimitiveType.Quad,
      0, RenderPrimitiveType.Quad,
      0, RenderPrimitiveType.Quad,
      0, RenderPrimitiveType.Quad,
      0, RenderPrimitiveType.Quad,
      0, RenderPrimitiveType.Quad,
    ]);

    pass.generateFromBounds(bounds, 11, renderMeta);

    // Only entities 0 and 10 are drawn: 2 * 32 = 64 vertices.
    expect(pass.stagedVertexCount).toBe(64);
    const coords = pass.positions.subarray(0, 64 * 3);
    for (let i = 0; i < coords.length; i++) {
      expect(Number.isFinite(coords[i])).toBe(true);
    }
    // First segment of entity 0 starts at (cx + r, cy, cz) = (12, 20, 0).
    expect(coords[0]).toBeCloseTo(12, 5);
    expect(coords[1]).toBeCloseTo(20, 5);
    expect(coords[2]).toBeCloseTo(0, 5);
    // First segment of entity 10 starts at (-4, 3, 1).
    expect(coords[32 * 3]).toBeCloseTo(-4, 5);
    expect(coords[32 * 3 + 1]).toBeCloseTo(3, 5);
    expect(coords[32 * 3 + 2]).toBeCloseTo(1, 5);
  });

  it('skips f32::MAX and non-finite bounds even when renderMeta is omitted', () => {
    const pass = new InspectableBoundsPass(8);
    const bounds = new Float32Array([
      0, 0, 0, 3.4028235e38,
      0, 0, 0, Infinity,
      1, 2, 0, 0.5,
    ]);

    pass.generateFromBounds(bounds, 3);
    expect(pass.stagedVertexCount).toBe(32);
    expect(pass.positions[0]).toBeCloseTo(1.5, 5);
    expect(pass.positions[1]).toBeCloseTo(2, 5);
  });

  it('uses ctx.rendering.registerWorkerPass/updateWorkerPass/unregisterWorkerPass in Mode A (ctx.gpu === null)', () => {
    const onKey = vi.fn((_code: string, _fn: () => void) => vi.fn());
    const reg = vi.fn();
    const upd = vi.fn();
    const unreg = vi.fn();
    const ctx = {
      engine: {},
      input: { onKey },
      systems: {},
      events: {},
      rendering: {
        registerWorkerPass: reg,
        updateWorkerPass: upd,
        unregisterWorkerPass: unreg,
      },
      gpu: null,
      storage: {},
    } as unknown as PluginContext;

    const cleanup = boundsVisualizerPlugin({ maxEntities: 250, toggleKey: 'F4' }).install(ctx) as () => void;
    expect(reg).toHaveBeenCalledWith('bounds-visualizer', 'hyperion:bounds-visualizer', {
      enabled: true,
      maxItems: 250,
    });
    const toggleCb = onKey.mock.calls[0][1] as () => void;
    toggleCb();
    expect(upd).toHaveBeenCalledWith('bounds-visualizer', { enabled: false, maxItems: 250 });
    cleanup();
    expect(unreg).toHaveBeenCalledWith('bounds-visualizer');
  });
});
