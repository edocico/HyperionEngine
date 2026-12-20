import { afterEach, describe, expect, it, vi } from 'vitest';
import section from './rendering-fx';
import { createTestReporter } from './types';
import type { Hyperion } from '../hyperion';

/**
 * Mode A: the canvas belongs to the render worker, so the main thread has no
 * renderer. `engine.debug.probe` rejects, and the renderer-only calls throw
 * the way `Hyperion` does.
 */
function modeAEngine(): Hyperion {
  let nextId = 0;
  const spawn = () => {
    const handle = {
      id: nextId++,
      position: () => handle,
      depth: () => handle,
      scale: () => handle,
      rotation: () => handle,
      tint: () => handle,
      transparent: () => handle,
      gradient: () => handle,
      texture: () => handle,
      blendMode: () => handle,
      alphaTest: () => handle,
      clipRect: () => handle,
      clearClipRect: () => handle,
      stencilMask: () => handle,
      stencilTest: () => handle,
      clearStencil: () => handle,
      alphaMask: () => handle,
      material: () => handle,
      primitive: () => handle,
      destroy: () => {},
    };
    return handle;
  };
  return {
    batch: (fn: () => void) => fn(),
    spawn,
    cam: { position() {}, zoom() {}, viewProjection: Float32Array.from({ length: 16 }, (_, i) => (i === 5 ? 0.1 : 0)) },
    debug: { probe: () => Promise.reject(new Error('The debug probe needs the main-thread renderer of a dev build')) },
    enablePostProcessing() {},
    enableBloom: () => {
      throw new Error('Cannot enable bloom: no renderer available');
    },
    enableOutlines: () => {
      throw new Error('Cannot enable outlines: no renderer available');
    },
    disableBloom() {},
    disableOutlines() {},
    selection: { select() {}, clear() {} },
    resize() {},
    setMsaa() {},
    setClearColor() {},
    setViewports() {},
    clearViewports() {},
    createDynamicTexture: async () => 1,
    updateTexture() {},
    unloadTexture: () => true,
    createRenderTarget: async () => ({
      texture: 2,
      width: 128,
      height: 128,
      resize() {},
      setCamera() {},
      setClearColor() {},
      destroy() {},
    }),
    registerMaterial() {},
    unregisterMaterial() {},
    registerPrimitiveType() {},
    addPostProcessPass() {},
    removePostProcessPass() {},
  } as unknown as Hyperion;
}

afterEach(() => vi.unstubAllGlobals());

describe('Rendering FX section in Mode A', () => {
  it('runs all 18 checks (7 Rendering FX + 8 C4 + 3 C11) and fails none: there is no main-thread renderer to check', async () => {
    vi.stubGlobal('document', {
      getElementById: () => ({ width: 1280, height: 720 }),
      addEventListener() {},
      removeEventListener() {},
    });
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0));
    const engine = modeAEngine();
    const reporter = createTestReporter();
    try {
      await section.setup(engine, reporter);
    } finally {
      section.teardown(engine);
    }
    expect(reporter.results().map(({ name, status }) => [name, status])).toEqual([
      ['Bloom', 'skip'],
      ['Outline (all primitives + transparent)', 'skip'],
      ['Bloom + Outline combined', 'skip'],
      ['Tonemap switch (enablePostProcessing)', 'skip'],
      ['FXAA toggle', 'skip'],
      ['Resize (with Outline + Bloom active)', 'skip'],
      ['Mirrored 2D entity (cullMode: none)', 'skip'],
      ['C4: blend modes', 'skip'],
      ['C4: alpha cutout (opaque)', 'skip'],
      ['C4: clipRect + stencil + alphaMask', 'skip'],
      ['C4: RenderTarget (RTT)', 'skip'],
      ['C4: multi-viewport + clearColor', 'skip'],
      ['C4: MSAA 4x + Bloom 2.0', 'skip'],
      ['C4: Outline 2.0 alpha-aware + styles', 'skip'],
      ['C4: Material/Post-FX + WorkerPass plugin', 'skip'],
      ['C11: Fallback senza indirect-first-instance (multi-bucket + outline)', 'skip'],
      ['C11: cull.wgsl subgroups multi-width (subgroup_id + wg_sg_counter + atomic)', 'skip'],
      ['C11: Feature detection reale webgpuInWorker (no UA sniff)', 'pass'],
    ]);
  });
});
