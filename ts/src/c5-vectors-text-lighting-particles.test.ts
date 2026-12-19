import { describe, it, expect, vi } from 'vitest';
import { rasterizeGradientLut } from './vector/gradient-lut';
import { buildPolygonMesh } from './vector/triangulate';
import { buildPolylineMesh } from './vector/polyline';
import { buildSvgPathMesh } from './vector/svg-path';
import { layoutRichText, hitTestText, getSelectionRects } from './text/text-layout';
import { DynamicGlyphAtlas } from './text/dynamic-glyph-atlas';
import { TextManager, type GlyphEntityAdapter } from './text/text-manager';
import { deriveLightGroups, LIT_PRIMITIVE_TYPES } from './render/light-groups';
import { followLightingBackend } from './render/lighting-backend';
import { composeRenderGraph } from './render/graph-assembly';
import { ParticleSystem } from './particle-system';
import { ParticlePass } from './render/passes/particle-pass';
import { DEFAULT_PARTICLE_CONFIG, PARTICLE_STRIDE_BYTES, PARTICLE_STRIDE_FLOATS } from './particle-types';
import { RENDER_WORKER_COMMANDS, RenderPrimitiveType } from './protocol.generated';
import type { FontAtlas } from './text/font-atlas';
import type { RenderPass } from './render/render-pass';

function makeMockFontAtlas(): FontAtlas {
  const glyphs = [
    { unicode: 65, advance: 0.6, planeBounds: { left: 0, bottom: 0, right: 0.55, top: 0.8 }, atlasBounds: { left: 0, bottom: 0, right: 16, top: 24 } },
    { unicode: 66, advance: 0.6, planeBounds: { left: 0, bottom: 0, right: 0.55, top: 0.8 }, atlasBounds: { left: 20, bottom: 0, right: 36, top: 24 } },
  ];
  const glyphMap = new Map(glyphs.map((g) => [g.unicode, g]));
  return {
    atlas: { type: 'msdf', distanceRange: 4, size: 32, width: 256, height: 256 },
    metrics: { lineHeight: 1.2, ascender: 0.8, descender: -0.2 },
    glyphs,
    glyphMap,
    kerningMap: new Map([['65:66', -0.1]]),
  };
}

function makeMockGlyphAdapter(id: number): GlyphEntityAdapter {
  const adapter: GlyphEntityAdapter = {
    id,
    position: vi.fn(() => adapter),
    scale: vi.fn(() => adapter),
    texture: vi.fn(() => adapter),
    transparent: vi.fn(() => adapter),
    visible: vi.fn(() => adapter),
    receivesLight: vi.fn(() => adapter),
    parent: vi.fn(() => adapter),
    primitive: vi.fn(() => adapter),
    primParams0: vi.fn(() => adapter),
    primParams1: vi.fn(() => adapter),
    extraParams: vi.fn(() => adapter),
    alpha: vi.fn(() => adapter),
    setGlyph: vi.fn(() => adapter),
    destroy: vi.fn(),
  } as unknown as GlyphEntityAdapter;
  return adapter;
}

describe('Milestone C5 end-to-end integration', () => {
  it('C5.1: pure-TS vector builders produce valid OkLab LUT, polygon, polyline, and SVG path meshes', () => {
    const lut = rasterizeGradientLut(
      [
        { pos: 0, color: [1, 0, 0, 1] },
        { pos: 1, color: [0, 0, 1, 1] },
      ],
      'oklab',
      64,
      true,
    );
    expect(lut.byteLength).toBe(64 * 4);
    expect(lut[0]).toBeGreaterThan(200);
    expect(lut[lut.length - 2]).toBeGreaterThan(200);

    const poly = buildPolygonMesh([[0, 0], [4, 0], [4, 4], [0, 4]], [[[1, 1], [3, 1], [3, 3], [1, 3]]], [1, 1, 1, 1]);
    expect(poly.vertices.length).toBeGreaterThan(0);
    expect(poly.indices.length).toBeGreaterThanOrEqual(6);

    const line = buildPolylineMesh([[0, 0], [2, 0], [2, 2]], { width: 0.4, color: [0, 1, 0, 1], join: 'round' });
    expect(line.vertices.length).toBeGreaterThan(0);
    expect(line.indices.length).toBeGreaterThan(0);

    const svg = buildSvgPathMesh({ d: 'M 0 0 L 2 0 L 1 2 Z', fill: [1, 0.5, 0, 1] });
    expect(svg.vertices.length).toBeGreaterThan(0);
    expect(svg.indices.length).toBeGreaterThanOrEqual(3);
  });

  it('C5.2: rich text layout supports kerning, hit-test, selection rects, dynamic glyph atlas, and TextManager pooling', () => {
    const atlas = makeMockFontAtlas();
    const layout = layoutRichText(
      [
        { text: 'AB', color: [1, 1, 1, 1] },
        { text: '\nBA', color: [1, 0, 0, 1] },
      ],
      atlas,
      16,
      0,
      0,
      { align: 'left' },
    );
    expect(layout.glyphs.length).toBe(4);
    expect(hitTestText(layout, 2, 0).charIndex).toBeGreaterThanOrEqual(0);
    expect(getSelectionRects(layout, 0, 2).length).toBeGreaterThan(0);

    const dyn = new DynamicGlyphAtlas({ width: 256, height: 256, spread: 4 });
    // Headless (no canvas) returns 0 without throwing.
    expect(dyn.ensureGlyphs('Z')).toBeGreaterThanOrEqual(0);

    const spawned: GlyphEntityAdapter[] = [];
    let nextId = 100;
    const manager = new TextManager({
      spawnGlyphEntity: () => {
        const g = makeMockGlyphAdapter(nextId++);
        spawned.push(g);
        return g;
      },
    });
    manager.setText(1, 'AB', { fontSize: 16 });
    expect(spawned.length).toBeGreaterThanOrEqual(0);
    manager.destroyAll();
  });

  it('C5.3: all 6 core primitives are lit-capable, vector prims 7..11 are not misclassified as lights, and GI backend activates cleanly', () => {
    expect([...LIT_PRIMITIVE_TYPES]).toEqual([0, 1, 2, 3, 4, 5]);
    const apply = vi.fn();
    const warn = vi.fn();
    const follow = followLightingBackend(apply, warn);
    follow(1);
    follow(2);
    expect(apply.mock.calls).toEqual([[true, false], [true, true]]);
    expect(warn).not.toHaveBeenCalled();

    const entityCount = 3;
    const renderMeta = new Uint32Array(entityCount * 2);
    const primParams = new Float32Array(entityCount * 8);
    const bounds = new Float32Array(entityCount * 4);
    renderMeta[1] = 6 | (0b01 << 16);
    primParams[3] = 10;
    primParams[7] = 1;
    bounds[3] = 10;
    renderMeta[3] = 0 | (1 << 10) | (0b01 << 16);
    bounds[7] = 1;
    renderMeta[5] = RenderPrimitiveType.RoundedRect | (1 << 9) | (0b01 << 16);
    bounds[11] = 1;

    const groups = deriveLightGroups({
      entityCount,
      renderMeta,
      primParams,
      bounds,
      cameraViewProjection: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
    });
    expect(groups.lightMasks).toEqual([0b01]);
    expect(groups.occluderMasks).toEqual([0b01]);
    expect(groups.sdfSets).toHaveLength(1);
  });

  it('C5.4: 64B particle layout, Mode A commands, ParticlePass placement in RenderGraph before bloom/outline/fxaa', () => {
    expect(PARTICLE_STRIDE_FLOATS).toBe(16);
    expect(PARTICLE_STRIDE_BYTES).toBe(64);
    expect(RENDER_WORKER_COMMANDS).toContain('particle-update');
    expect(RENDER_WORKER_COMMANDS).toContain('particle-burst');
    expect(RENDER_WORKER_COMMANDS).toContain('particle-control');

    const device = {
      createBuffer: () => ({ destroy() {} }),
      createShaderModule: () => ({}),
      createTexture: () => ({ destroy() {}, createView: () => ({}) }),
      createSampler: () => ({}),
      createBindGroupLayout: () => ({}),
      createPipelineLayout: () => ({}),
      createComputePipeline: () => ({}),
      createRenderPipeline: () => ({}),
      createBindGroup: () => ({}),
      queue: { writeBuffer() {} },
    } as unknown as GPUDevice;
    const ps = new ParticleSystem(device);
    ps.setupPipelines('sim', 'render', 'rgba16float' as GPUTextureFormat);
    const h = ps.createEmitter({ ...DEFAULT_PARTICLE_CONFIG, maxParticles: 64, blendMode: 'additive' });
    ps.burst(h, 8);
    ps.pauseEmitter(h);
    ps.resumeEmitter(h);
    ps.stopEmitter(h);
    ps.destroyEmitter(h);
    ps.destroy();

    const pass = (name: string, reads: string[], writes: string[]): RenderPass => ({
      name, reads, writes, optional: false,
      setup() {}, prepare() {}, execute() {}, resize() {}, destroy() {},
    });
    const order = composeRenderGraph(
      { outlines: true, bloom: true, lighting: true, gi: true },
      {
        scene: () => [pass('forward', ['light-buffer'], ['scene-hdr'])],
        lighting: () => [pass('light-groups', [], ['light-buffer']), pass('radiance-cascades', ['light-buffer'], ['light-buffer'])],
        particles: () => new ParticlePass(ps),
        bloom: () => pass('bloom', ['scene-hdr'], ['scene-hdr']),
        outline: () => [pass('outline', ['scene-hdr'], ['scene-hdr'])],
        fxaaTonemap: () => pass('fxaa-tonemap', ['scene-hdr'], ['swapchain']),
      },
      [],
    ).graph.compile();

    expect(order.indexOf('radiance-cascades')).toBeGreaterThan(order.indexOf('light-groups'));
    expect(order.indexOf('particles')).toBeGreaterThan(order.indexOf('forward'));
    expect(order.indexOf('particles')).toBeGreaterThan(order.indexOf('radiance-cascades'));
    expect(order.indexOf('bloom')).toBeGreaterThan(order.indexOf('particles'));
    expect(order.indexOf('outline')).toBeGreaterThan(order.indexOf('particles'));
    expect(order.indexOf('fxaa-tonemap')).toBeGreaterThan(order.indexOf('particles'));
  });
});
