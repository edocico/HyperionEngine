import { describe, it, expect, vi } from 'vitest';
import { PluginContext } from './plugin-context';
import { GameLoop } from './game-loop';
import { EventBus } from './event-bus';
import { RenderGraph } from './render/render-graph';
import { LineBatchPass } from './render/passes/debug-line-pass';

function createTestContext() {
  const loop = new GameLoop(vi.fn());
  const bus = new EventBus();
  const ctx = new PluginContext({ engine: {} as any, loop, eventBus: bus, renderer: null });
  return { ctx, loop, bus };
}

describe('PluginContext', () => {
  it('engine is accessible', () => {
    const { ctx } = createTestContext();
    expect(ctx.engine).toBeDefined();
  });
});

describe('PluginSystemsAPI', () => {
  it('addPreTick/removePreTick delegates to GameLoop', () => {
    const { ctx } = createTestContext();
    const fn = vi.fn();
    ctx.systems.addPreTick(fn);
    ctx.systems.removePreTick(fn);
  });

  it('addPostTick/removePostTick delegates to GameLoop', () => {
    const { ctx } = createTestContext();
    const fn = vi.fn();
    ctx.systems.addPostTick(fn);
    ctx.systems.removePostTick(fn);
  });

  it('addFrameEnd/removeFrameEnd delegates to GameLoop', () => {
    const { ctx } = createTestContext();
    const fn = vi.fn();
    ctx.systems.addFrameEnd(fn);
    ctx.systems.removeFrameEnd(fn);
  });
});

describe('PluginEventAPI', () => {
  it('emit/on communicates between contexts sharing a bus', () => {
    const loop = new GameLoop(vi.fn());
    const bus = new EventBus();
    const ctx1 = new PluginContext({ engine: {} as any, loop, eventBus: bus, renderer: null });
    const ctx2 = new PluginContext({ engine: {} as any, loop, eventBus: bus, renderer: null });
    const fn = vi.fn();
    ctx2.events.on('chat', fn);
    ctx1.events.emit('chat', { msg: 'hello' });
    expect(fn).toHaveBeenCalledWith({ msg: 'hello' });
  });
});

describe('PluginRenderingAPI', () => {
  it('is null when no renderer', () => {
    const { ctx } = createTestContext();
    expect(ctx.rendering).toBeNull();
  });

  it('routes passes through the renderer, not into the graph it will replace', () => {
    // The renderer swaps in a new RenderGraph on every outline/bloom toggle;
    // a pass added to the current graph directly died with it.
    const graph = new RenderGraph();
    const renderer = { graph, device: {} as GPUDevice, addPass: vi.fn(), removePass: vi.fn() };
    const ctx = new PluginContext({
      engine: {} as any, loop: new GameLoop(vi.fn()), eventBus: new EventBus(), renderer: renderer as any,
    });
    const pass = new LineBatchPass('overlay', 8);

    ctx.rendering!.addPass(pass);
    ctx.rendering!.removePass('overlay');

    expect(renderer.addPass).toHaveBeenCalledWith(pass);
    expect(renderer.removePass).toHaveBeenCalledWith('overlay');
    expect(graph.compile()).toEqual([]);
  });
});

describe('PluginGpuAPI', () => {
  it('is null when no renderer', () => {
    const { ctx } = createTestContext();
    expect(ctx.gpu).toBeNull();
  });
});

describe('PluginStorageAPI', () => {
  it('createMap returns a Map', () => {
    const { ctx } = createTestContext();
    const map = ctx.storage.createMap<number>('health');
    expect(map).toBeInstanceOf(Map);
  });

  it('getMap retrieves existing map', () => {
    const { ctx } = createTestContext();
    const m1 = ctx.storage.createMap<string>('names');
    const m2 = ctx.storage.getMap<string>('names');
    expect(m1).toBe(m2);
  });

  it('destroyAll clears all maps', () => {
    const { ctx } = createTestContext();
    const map = ctx.storage.createMap<number>('hp');
    map.set(1, 100);
    ctx.storage.destroyAll();
    expect(ctx.storage.getMap('hp')).toBeUndefined();
  });
});

describe('PluginContext v3 (C4.5 Mode A parity, input tracking, _dispose)', () => {
  it('auto-cleans hooks, events, inputs, passes, worker passes, materials, post-FX, GPU buffers, and shared storage on _dispose()', () => {
    const loop = new GameLoop(vi.fn());
    const bus = new EventBus();
    const unsubKey = vi.fn();
    const input = {
      isKeyDown: () => false,
      isMouseButtonDown: () => false,
      pointerX: 0,
      pointerY: 0,
      scrollDeltaX: 0,
      scrollDeltaY: 0,
      onKey: vi.fn(() => unsubKey),
      onClick: vi.fn(() => vi.fn()),
      onPointerMove: vi.fn(() => vi.fn()),
      onScroll: vi.fn(() => vi.fn()),
    };
    const bufDestroy = vi.fn();
    const renderer = {
      graph: new RenderGraph(),
      device: {
        createBuffer: () => ({ destroy: bufDestroy }),
        createTexture: () => ({ destroy: vi.fn() }),
      },
      addPass: vi.fn(),
      removePass: vi.fn(),
      registerMaterial: vi.fn(),
      unregisterMaterial: vi.fn(),
      addPostProcessPass: vi.fn(),
      removePostProcessPass: vi.fn(),
    };
    const sharedMaps = new Map<string, Map<number, unknown>>();
    const ctx = new PluginContext({
      engine: {} as any,
      loop,
      eventBus: bus,
      renderer: renderer as any,
      input: input as any,
      storageMaps: sharedMaps,
    });

    const hookFn = vi.fn();
    const evFn = vi.fn();
    ctx.systems.addPostTick(hookFn, 5);
    ctx.events.on('entity:spawned', evFn);
    ctx.input!.onKey('Space', vi.fn());
    ctx.rendering!.addPass(new LineBatchPass('test-pass', 4));
    ctx.rendering!.registerMaterial(7, { uniforms: [1, 2, 3, 4] });
    ctx.rendering!.addPostProcessPass('fx', 'fn post_fs(u: vec2f, c: vec4f) -> vec4f { return c; }');
    ctx.gpu!.createBuffer({ size: 16, usage: 0x40 });
    ctx.storage.createMap<number>('hp').set(1, 50);

    ctx._dispose();

    loop.stepOnce(1 / 60);
    expect(hookFn).not.toHaveBeenCalled();
    bus.emit('entity:spawned', 1);
    expect(evFn).not.toHaveBeenCalled();
    expect(unsubKey).toHaveBeenCalledTimes(1);
    expect(renderer.removePass).toHaveBeenCalledWith('test-pass');
    expect(renderer.unregisterMaterial).toHaveBeenCalledWith(7);
    expect(renderer.removePostProcessPass).toHaveBeenCalledWith('fx');
    expect(bufDestroy).toHaveBeenCalledTimes(1);
    expect(sharedMaps.has('hp')).toBe(false);
  });

  it('provides non-null rendering API in Mode A over workerRendering while rejecting addPass/removePass', () => {
    const workerRendering = {
      registerWorkerPass: vi.fn(),
      updateWorkerPass: vi.fn(),
      unregisterWorkerPass: vi.fn(),
      registerMaterial: vi.fn(),
      updateMaterialUniforms: vi.fn(),
      unregisterMaterial: vi.fn(),
      registerPrimitiveType: vi.fn(),
      addPostProcessPass: vi.fn(),
      updatePostProcessUniforms: vi.fn(),
      removePostProcessPass: vi.fn(),
    };
    const ctx = new PluginContext({
      engine: {} as any,
      loop: new GameLoop(vi.fn()),
      eventBus: new EventBus(),
      renderer: null,
      workerRendering,
    });

    expect(ctx.rendering).not.toBeNull();
    expect(() => ctx.rendering!.addPass(new LineBatchPass('x', 4))).toThrow(/Mode A/);
    ctx.rendering!.registerWorkerPass('custom', '/plugins/pass.js', { alpha: 0.5 });
    ctx.rendering!.registerMaterial(3, { uniforms: [1, 0, 0, 1] });
    ctx.rendering!.addPostProcessPass('vignette', '// wgsl');
    expect(workerRendering.registerWorkerPass).toHaveBeenCalledWith('custom', '/plugins/pass.js', { alpha: 0.5 });
    expect(workerRendering.registerMaterial).toHaveBeenCalledWith(3, { uniforms: [1, 0, 0, 1] });
    expect(workerRendering.addPostProcessPass).toHaveBeenCalledWith('vignette', '// wgsl', undefined);

    ctx._dispose();
    expect(workerRendering.unregisterWorkerPass).toHaveBeenCalledWith('custom');
    expect(workerRendering.unregisterMaterial).toHaveBeenCalledWith(3);
    expect(workerRendering.removePostProcessPass).toHaveBeenCalledWith('vignette');
  });

  it('tears down local builtin worker pass by pass.name when registered under an alias and updated with maxItems', () => {
    const activePasses = new Map<string, { destroy: () => void }>();
    const addPass = vi.fn((pass: { name: string; destroy: () => void }) => {
      if (activePasses.has(pass.name)) {
        throw new Error(`RenderPass '${pass.name}' already registered`);
      }
      activePasses.set(pass.name, pass);
    });
    const removePass = vi.fn((name: string) => activePasses.delete(name));

    const ctx = new PluginContext({
      engine: {} as any,
      loop: new GameLoop(vi.fn()),
      eventBus: new EventBus(),
      renderer: { addPass, removePass } as any,
    });

    ctx.rendering!.registerWorkerPass('custom-alias', 'hyperion:bounds-visualizer', { enabled: false, maxItems: 64 });
    expect(addPass).toHaveBeenCalledTimes(1);
    expect(() =>
      ctx.rendering!.updateWorkerPass('custom-alias', { enabled: false, maxItems: 32 }),
    ).not.toThrow();
    expect(removePass).toHaveBeenCalledWith('bounds-visualizer');
    expect(addPass).toHaveBeenCalledTimes(2);

    ctx.rendering!.unregisterWorkerPass('custom-alias');
    expect(removePass).toHaveBeenCalledTimes(2);
    expect(activePasses.size).toBe(0);
    ctx._dispose();
  });
});
