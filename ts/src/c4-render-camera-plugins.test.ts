import { describe, it, expect, vi, afterEach } from 'vitest';
import { Hyperion } from './index';
import { Camera } from './camera';
import { EntityRenderState } from './render/entity-render-state';
import { MaterialRegistry } from './render/material-registry';
import { CustomPostProcessPass } from './render/passes/custom-post-pass';
import { SelectionManager } from './selection';
import { ExecutionMode } from './capabilities';
import { RingBufferProducer, CommandType, extractUnread } from './ring-buffer';
import { BackpressuredProducer } from './backpressure';
import { validateConfig, type ResolvedConfig, type TextureHandle, type BlendModeName } from './types';
import type { EngineBridge } from './worker-bridge';
import type { HyperionPlugin } from './plugin';
import type { Renderer } from './renderer';
import {
  RENDER_META_PRIM_TYPE_MASK,
  RENDER_META_TRANSPARENT_BIT,
} from './protocol.generated';

const createdEngines: Hyperion[] = [];

function trackEngine(engine: Hyperion): Hyperion {
  createdEngines.push(engine);
  return engine;
}

afterEach(() => {
  while (createdEngines.length > 0) {
    createdEngines.pop()!.destroy();
  }
  vi.unstubAllGlobals();
});

function defaultConfig(overrides: Partial<ResolvedConfig> = {}): ResolvedConfig {
  return {
    canvas: { width: 800, height: 600, clientWidth: 800, clientHeight: 600 } as unknown as HTMLCanvasElement,
    maxEntities: 100_000,
    commandBufferSize: 64 * 1024,
    backpressure: 'retry-queue',
    preferredMode: 'auto',
    scatterThreshold: 0.3,
    physicsConfig: { unitsPerMeter: 1, gravity: { x: 0, y: -9.81 } },
    physics: false,
    headless: false,
    workerRecovery: true,
    maxWorkerRestarts: 1,
    snapshotCheckpointIntervalTicks: 60,
    deviceLostRecovery: true,
    maxDeviceRecoveryAttempts: 3,
    ...overrides,
  };
}

function makeTestBridge(opts: { remoteRenderer?: boolean } = {}): {
  bridge: EngineBridge;
  sab: SharedArrayBuffer;
  spies: Record<string, ReturnType<typeof vi.fn>>;
} {
  const sab = new SharedArrayBuffer(64 * 1024);
  const ringProducer = new RingBufferProducer(sab);
  const backpressured = new BackpressuredProducer(ringProducer);

  const spies: Record<string, ReturnType<typeof vi.fn>> = {
    tick: vi.fn(() => {
      backpressured.flush();
    }),
    setMsaa: vi.fn(),
    setClearColor: vi.fn(),
    setViewports: vi.fn(),
    createRenderTarget: vi.fn(async (width: number, height: number) => ({
      texture: 77 as TextureHandle,
      width,
      height,
      resize: vi.fn(),
      setCamera: vi.fn(),
      setClearColor: vi.fn(),
      destroy: vi.fn(),
    })),
    setBloom: vi.fn(),
    setOutlines: vi.fn(),
    setSelection: vi.fn(),
    syncEntityRenderState: vi.fn(),
    registerMaterial: vi.fn(),
    updateMaterialUniforms: vi.fn(),
    unregisterMaterial: vi.fn(),
    registerPrimitiveType: vi.fn(),
    addPostProcessPass: vi.fn(),
    updatePostProcessUniforms: vi.fn(),
    removePostProcessPass: vi.fn(),
    registerWorkerPass: vi.fn(),
    updateWorkerPass: vi.fn(),
    unregisterWorkerPass: vi.fn(),
  };

  const bridge = {
    mode: opts.remoteRenderer ? ExecutionMode.FullIsolation : ExecutionMode.SingleThread,
    hasRemoteRenderer: opts.remoteRenderer ?? false,
    commandBuffer: backpressured,
    tick: spies.tick,
    ready: vi.fn(async () => {}),
    destroy: vi.fn(),
    latestRenderState: null,
    setMsaa: spies.setMsaa,
    setClearColor: spies.setClearColor,
    setViewports: spies.setViewports,
    createRenderTarget: spies.createRenderTarget,
    setBloom: spies.setBloom,
    setOutlines: spies.setOutlines,
    setSelection: spies.setSelection,
    syncEntityRenderState: spies.syncEntityRenderState,
    registerMaterial: spies.registerMaterial,
    updateMaterialUniforms: spies.updateMaterialUniforms,
    unregisterMaterial: spies.unregisterMaterial,
    registerPrimitiveType: spies.registerPrimitiveType,
    addPostProcessPass: spies.addPostProcessPass,
    updatePostProcessUniforms: spies.updatePostProcessUniforms,
    removePostProcessPass: spies.removePostProcessPass,
    registerWorkerPass: spies.registerWorkerPass,
    updateWorkerPass: spies.updateWorkerPass,
    unregisterWorkerPass: spies.unregisterWorkerPass,
  } as unknown as EngineBridge;

  return { bridge, sab, spies };
}

function makeMockRenderer(): { renderer: Renderer; spies: Record<string, ReturnType<typeof vi.fn>> } {
  const spies: Record<string, ReturnType<typeof vi.fn>> = {
    render: vi.fn(),
    setMsaa: vi.fn(),
    setClearColor: vi.fn(),
    setViewports: vi.fn(),
    clearViewports: vi.fn(),
    createRenderTarget: vi.fn((width: number, height: number) => ({
      texture: 88 as TextureHandle,
      width,
      height,
      resize: vi.fn(),
      setCamera: vi.fn(),
      setClearColor: vi.fn(),
      destroy: vi.fn(),
    })),
    enableBloom: vi.fn(),
    disableBloom: vi.fn(),
    enableOutlines: vi.fn(),
    disableOutlines: vi.fn(),
    registerMaterial: vi.fn(),
    updateMaterialUniforms: vi.fn(),
    unregisterMaterial: vi.fn(),
    registerPrimitiveType: vi.fn(),
    addPostProcessPass: vi.fn(),
    updatePostProcessUniforms: vi.fn(),
    removePostProcessPass: vi.fn(),
    addPass: vi.fn(),
    removePass: vi.fn(),
    destroy: vi.fn(),
  };

  const renderer = {
    render: spies.render,
    setMsaa: spies.setMsaa,
    setClearColor: spies.setClearColor,
    setViewports: spies.setViewports,
    clearViewports: spies.clearViewports,
    createRenderTarget: spies.createRenderTarget,
    textureManager: {
      loadTexture: vi.fn(async () => 0),
      getTierView: vi.fn(),
      getSampler: vi.fn(),
      destroy: vi.fn(),
    } as unknown as Renderer['textureManager'],
    selectionManager: new SelectionManager(100_000),
    particleSystem: {
      createEmitter: vi.fn(() => 1),
      destroyEmitter: vi.fn(),
      forgetEntity: vi.fn(),
      emitterCount: 0,
      destroy: vi.fn(),
    } as unknown as Renderer['particleSystem'],
    graph: { addPass: vi.fn(), removePass: vi.fn(), destroy: vi.fn() } as unknown as Renderer['graph'],
    addPass: spies.addPass,
    removePass: spies.removePass,
    device: {} as GPUDevice,
    enableOutlines: spies.enableOutlines,
    disableOutlines: spies.disableOutlines,
    outlinesEnabled: false,
    enableBloom: spies.enableBloom,
    disableBloom: spies.disableBloom,
    bloomEnabled: false,
    recompileShader: vi.fn(),
    gpuProfilingSupported: false,
    enableGpuProfiling: vi.fn(() => false),
    disableGpuProfiling: vi.fn(),
    getGpuTimings: vi.fn(() => []),
    getGpuFrameTiming: vi.fn(() => null),
    lightingEnabled: false,
    setLightingQuality: vi.fn(),
    setPostProcessing: vi.fn(),
    postProcessing: { fxaa: true, tonemapping: 'none' },
    debugProbe: null,
    sortProbe: null,
    registerMaterial: spies.registerMaterial,
    updateMaterialUniforms: spies.updateMaterialUniforms,
    unregisterMaterial: spies.unregisterMaterial,
    registerPrimitiveType: spies.registerPrimitiveType,
    addPostProcessPass: spies.addPostProcessPass,
    updatePostProcessUniforms: spies.updatePostProcessUniforms,
    removePostProcessPass: spies.removePostProcessPass,
    destroy: spies.destroy,
  } as unknown as Renderer;

  return { renderer, spies };
}

describe('C4 integration suite (Blend/Clip/Mask/RTT/MSAA/Bloom/Outline/Camera/Plugins)', () => {
  it('C4.1: emits blend modes, opaque alphaTest, hierarchical clipRect, stencil, alphaMask, material, and custom primitive 64..127', () => {
    const { bridge, sab, spies } = makeTestBridge({ remoteRenderer: true });
    const engine = trackEngine(Hyperion.fromParts(defaultConfig(), bridge, null));

    const parent = engine.spawn({ mode: '2d' }).clipRect({ x: 10, y: 20, width: 200, height: 150 });
    const child = engine.spawn({ mode: '2d' }).parent(parent.id)
      .clipRect({ x: 50, y: 40, width: 100, height: 200 })
      .blendMode('additive')
      .stencilMask(3, { writeColor: false })
      .alphaMask(42 as TextureHandle)
      .material(7)
      .primitive(64);
    const cutout = engine.spawn({ mode: '2d' }).alphaTest(0.5);

    const modes: BlendModeName[] = ['normal', 'additive', 'multiply', 'screen', 'erase'];
    for (const m of modes) {
      cutout.blendMode(m);
    }
    cutout.blendMode('normal');
    child.clearClipRect().stencilTest('equal', 3).clearStencil();

    engine.step(1 / 60);

    const { bytes } = extractUnread(sab);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const types: number[] = [];
    for (let off = 0; off + 8 <= bytes.byteLength; ) {
      types.push(bytes[off]);
      const payloadLen = dv.getUint16(off + 2, true);
      off += 8 + ((payloadLen + 3) & ~3);
    }
    expect(types).toContain(CommandType.SetBlendMode);
    expect(types).toContain(CommandType.SetAlphaTest);
    expect(types).toContain(CommandType.SetRenderPrimitive);
    expect(spies.syncEntityRenderState).toHaveBeenCalled();

    // EntityRenderState merges hierarchical clipRect and distinguishes opaque alphaTest vs transparent blendMode
    const ers = new EntityRenderState();
    ers.setParent(2, 1);
    ers.setClipRect(1, { x: 10, y: 20, width: 200, height: 150 });
    ers.setClipRect(2, { x: 50, y: 40, width: 220, height: 100 }); // intersected with parent => x:50, y:40, w:160, h:100
    ers.setBlendMode(2, 1); // additive -> transparent run
    ers.setMaterial(2, 7);
    ers.setStencil(2, { mode: 'equal', ref: 3, writeColor: true });

    const ids = new Uint32Array([1, 2, 3]);
    const meta = new Uint32Array([
      0, 0, // entity 1: opaque default quad
      0, 64 & RENDER_META_PRIM_TYPE_MASK, // entity 2: custom prim 64, blendMode 1 makes it transparent
      0, 0, // entity 3: alpha cutout entity remains opaque (no TRANSPARENT_BIT)
    ]);
    const order = new Uint32Array(3);
    const runs = ers.buildOrderedDrawRuns(ids, meta, 3, 800, 600, order);
    expect(runs).toHaveLength(3);
    expect(runs[0].isTransparent).toBe(false);
    expect(runs[1].isTransparent).toBe(false);
    expect(runs[2].isTransparent).toBe(true);
    expect(runs[2].blendMode).toBe(1);
    expect(runs[2].materialId).toBe(7);
    expect(runs[2].stencilMode).toBe('equal');
    expect(runs[2].stencilRef).toBe(3);
    expect(runs[2].clipRect).toEqual({ x: 50, y: 40, width: 160, height: 100 });
    expect((meta[4 + 1] & RENDER_META_TRANSPARENT_BIT)).toBe(0);
  });

  it('C4.2 & C4.3: forwards RTT, viewports, clearColor, MSAA 4x, Bloom 2.0, and Outline 2.0 across Mode A and B/C', async () => {
    // Mode B/C (renderer present)
    const { bridge: bridgeB } = makeTestBridge({ remoteRenderer: false });
    const { renderer, spies: rSpies } = makeMockRenderer();
    const engB = trackEngine(Hyperion.fromParts(defaultConfig(), bridgeB, renderer));

    const rt = await engB.createRenderTarget(256, 256, { clearColor: [0.1, 0.2, 0.3, 1], excludeSelf: true });
    expect(rt.texture).toBe(88);
    rt.resize(512, 512);
    rt.setCamera(new Float32Array(16));
    rt.setClearColor(0.2, 0.3, 0.4, 1);
    rt.destroy();

    engB.setMsaa(4);
    engB.setClearColor(0.1, 0.2, 0.3, 1);
    engB.setViewports([{ x: 0, y: 0, width: 400, height: 600 }]);
    engB.clearViewports();
    engB.enableBloom({ threshold: 0.75, intensity: 0.65, levels: 5, softKnee: 0.4 });
    engB.enableOutlines({
      color: [1, 0, 0, 1],
      width: 4,
      styles: { 1: { color: [0, 1, 0, 1], width: 6 } },
    });
    engB.selection?.select(12, 1);

    expect(rSpies.createRenderTarget).toHaveBeenCalledTimes(1);
    expect(rSpies.setMsaa).toHaveBeenCalledWith(4);
    expect(rSpies.setClearColor).toHaveBeenCalledWith(0.1, 0.2, 0.3, 1);
    expect(rSpies.setViewports).toHaveBeenCalledTimes(1);
    expect(rSpies.clearViewports).toHaveBeenCalledTimes(1);
    expect(rSpies.enableBloom).toHaveBeenCalledWith(expect.objectContaining({ levels: 5, softKnee: 0.4 }));
    expect(rSpies.enableOutlines).toHaveBeenCalledWith(expect.objectContaining({
      styles: expect.objectContaining({ 1: { color: [0, 1, 0, 1], width: 6 } }),
    }));
    expect(engB.selection?.getStyle(12)).toBe(1);

    // Mode A (remote renderer bridge)
    const { bridge: bridgeA, spies: aSpies } = makeTestBridge({ remoteRenderer: true });
    const engA = trackEngine(Hyperion.fromParts(defaultConfig(), bridgeA, null));
    const rtA = await engA.createRenderTarget(128, 128);
    expect(rtA.texture).toBe(77);
    engA.setMsaa(4);
    engA.setClearColor(0.25, 0.5, 0.75, 1);
    engA.setViewports([{ x: 0, y: 0, width: 800, height: 600 }]);
    engA.clearViewports();
    engA.enableBloom({ threshold: 0.5, intensity: 0.8, levels: 4, softKnee: 0.5 });
    engA.enableOutlines({ color: [1, 1, 0, 1], width: 3, styles: { 2: { color: [0, 1, 1, 1], width: 5 } } });
    engA.selection?.select(99, 2);

    expect(aSpies.createRenderTarget).toHaveBeenCalledWith(128, 128, undefined);
    expect(aSpies.setMsaa).toHaveBeenCalledWith(4);
    expect(aSpies.setClearColor).toHaveBeenCalledWith(0.25, 0.5, 0.75, 1);
    expect(aSpies.setViewports).toHaveBeenNthCalledWith(1, [{ x: 0, y: 0, width: 800, height: 600 }]);
    expect(aSpies.setViewports).toHaveBeenNthCalledWith(2, null);
    expect(aSpies.setBloom).toHaveBeenCalledWith(true, expect.objectContaining({ levels: 4, softKnee: 0.5 }));
    expect(aSpies.setOutlines).toHaveBeenCalledWith(true, expect.objectContaining({
      styles: expect.objectContaining({ 2: { color: [0, 1, 1, 1], width: 5 } }),
    }));
    expect(aSpies.setSelection).toHaveBeenCalledWith('select', 99, 2);
  });

  it('C4.4: Camera 2.0 handles rotation, rotated screenToWorld/worldToScreen, zoomAtPoint, and perspective resize', () => {
    const cam = new Camera();
    cam.setOrthographic(10, 8, -100, 100);
    cam.setPosition(4, -2, 0);
    cam.setRotation(Math.PI / 4);

    const worldPt: [number, number] = [6.25, 1.5];
    const screenPt = cam.worldToScreen(worldPt[0], worldPt[1], 0, 800, 640);
    const roundtrip = cam.screenToWorld(screenPt[0], screenPt[1], 800, 640);
    expect(roundtrip[0]).toBeCloseTo(worldPt[0], 4);
    expect(roundtrip[1]).toBeCloseTo(worldPt[1], 4);

    const cam2 = new Camera();
    cam2.setOrthographic(20, 16, -100, 100);
    cam2.setRotation(Math.PI / 6);
    const sx = 520;
    const sy = 210;
    const targetBefore = cam2.screenToWorld(sx, sy, 800, 640);
    cam2.setOrthographic(8, 6.4, -100, 100);
    const targetAfter = cam2.screenToWorld(sx, sy, 800, 640);
    expect(Math.hypot(targetAfter[0] - targetBefore[0], targetAfter[1] - targetBefore[1])).toBeGreaterThan(0.1);

    // Engine CameraAPI zoomAtPoint + resize aspect update
    const { bridge } = makeTestBridge();
    const { renderer } = makeMockRenderer();
    const engine = trackEngine(Hyperion.fromParts(defaultConfig(), bridge, renderer));
    engine.cam.setPerspective(Math.PI / 3, 800 / 600, 0.1, 100);
    engine.resize(1200, 600);
    expect(engine.cam.aspect).toBeCloseTo(2, 5);

    engine.cam.setOrthographic(20, 10, -100, 100);
    engine.cam.rotate(Math.PI / 8);
    expect(engine.cam.rotation).toBeCloseTo(Math.PI / 8, 5);
    const anchorBefore = engine.cam.screenToWorld(700, 180, 1200, 600);
    engine.cam.zoomAtPoint(2.0, 700, 180);
    const anchorAfter = engine.cam.screenToWorld(700, 180, 1200, 600);
    expect(anchorAfter[0]).toBeCloseTo(anchorBefore[0], 3);
    expect(anchorAfter[1]).toBeCloseTo(anchorBefore[1], 3);
  });

  it('C4.5: exercises MaterialRegistry, CustomPostProcessPass, WorkerPass ESM Mode A parity, PluginSystem v3 priority/cascade/auto-cleanup, and EntityHandle.data()', async () => {
    // 1. Validate shader helpers directly
    expect(() =>
      new CustomPostProcessPass('p', 'fn post_fs(uv: vec2f, c: vec4f) -> vec4f { return c * params.p0; }', [1, 2, 3, 4]),
    ).not.toThrow();
    expect(() => new MaterialRegistry()).not.toThrow();

    // 2. Mode A WorkerPass + declarative Material / Primitive / Post-FX forwarding + Plugin auto-cleanup
    const { bridge: bridgeA, spies: aSpies } = makeTestBridge({ remoteRenderer: true });
    const engA = trackEngine(Hyperion.fromParts(defaultConfig({ headless: true }), bridgeA, null));
    const execOrder: string[] = [];

    const depBase: HyperionPlugin = {
      name: 'base',
      version: '1.0.0',
      install(ctx) {
        expect(ctx.engine).toBe(engA);
        ctx.systems.addPreTick(() => execOrder.push('base-p20'), 20);
        ctx.events.on('plugin:installed', (ev) => execOrder.push(`evt:${ev.name}`));
        ctx.rendering?.registerWorkerPass('overlay', 'hyperion:bounds-visualizer', { enabled: true });
      },
    };
    const depChild: HyperionPlugin = {
      name: 'child',
      version: '1.0.0',
      dependencies: ['base'],
      install(ctx) {
        ctx.systems.addPreTick(() => execOrder.push('child-p5'), 5);
        expect(() =>
          ctx.rendering?.addPass({
            name: 'bad',
            reads: [],
            writes: [],
            optional: false,
            setup() {},
            prepare() {},
            execute() {},
            resize() {},
            destroy() {},
          }),
        ).toThrow(/Mode A/);
      },
    };

    expect(validateConfig({ ...defaultConfig(), headless: true, plugins: [depBase] }).plugins).toHaveLength(1);
    engA.use(depBase);
    engA.use(depChild);
    expect(aSpies.registerWorkerPass).toHaveBeenCalledWith('overlay', 'hyperion:bounds-visualizer', { enabled: true });

    engA.step(1 / 60);
    // lower priority executes first
    expect(execOrder.indexOf('child-p5')).toBeGreaterThanOrEqual(0);
    expect(execOrder.indexOf('child-p5')).toBeLessThan(execOrder.indexOf('base-p20'));

    // Uninstalling dependency without cascade throws; with cascade tears down child -> base cleanly & auto-unregisters worker pass
    expect(() => engA.unuse('base')).toThrow(/child/);
    engA.unuse('base', { cascade: true });
    expect(engA.plugins.has('child')).toBe(false);
    expect(engA.plugins.has('base')).toBe(false);
    expect(aSpies.unregisterWorkerPass).toHaveBeenCalledWith('overlay');

    // 3. EntityHandle.data() unified with ctx.storage and evicted on destroy/tick advance
    const { bridge: bridgeB } = makeTestBridge();
    const { renderer } = makeMockRenderer();
    const engB = trackEngine(Hyperion.fromParts(defaultConfig(), bridgeB, renderer));

    let tagMap!: Map<number, unknown>;
    engB.use({
      name: 'entity-data-plugin',
      version: '1.0.0',
      install(ctx) {
        tagMap = ctx.storage.createMap('unit-tags');
      },
    });

    const ent = engB.spawn({ mode: '2d' });
    ent.data('unit-tags', { team: 'alpha' });
    expect(ent.data('unit-tags')).toEqual({ team: 'alpha' });
    expect(tagMap.get(ent.id)).toEqual({ team: 'alpha' });

    engB.registerMaterial(5, { uniforms: [1, 0, 0, 1] });
    engB.updateMaterialUniforms(5, [0, 1, 0, 1]);
    engB.unregisterMaterial(5);
    engB.registerPrimitiveType(65, 'fn custom_fs(in: VertexOutput) -> vec4f { return vec4f(1.0); }');
    engB.addPostProcessPass('fx1', 'fn post_fs(uv: vec2f, c: vec4f) -> vec4f { return c; }', [1]);
    engB.updatePostProcessUniforms('fx1', [2]);
    engB.removePostProcessPass('fx1');

    ent.destroy();
    engB.step(1 / 60);
    expect(tagMap.has(ent.id)).toBe(false);
  });
});
