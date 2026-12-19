import { describe, it, expect, vi } from 'vitest';
import { composeRenderGraph, type GraphMode } from './graph-assembly';
import type { RenderPass } from './render-pass';
import { FinalCompositePass } from './passes/fxaa-tonemap-pass';
import { BloomPass } from './passes/bloom-pass';
import { OutlinePass } from './passes/outline-pass';
import { DebugLinePass, LineBatchPass } from './passes/debug-line-pass';
import { ForwardPass } from './passes/forward-pass';
import { LightGroupsPass } from './passes/light-groups-pass';
import { ScatterPass } from './passes/scatter-pass';
import { CullPass } from './passes/cull-pass';
import { TransparentSortPass } from './passes/transparent-sort-pass';

function mockPass(name: string, reads: string[], writes: string[]): RenderPass {
  return {
    name, reads, writes, optional: false,
    setup: vi.fn(), prepare: () => {}, execute: () => {}, resize: () => {}, destroy: () => {},
  };
}

function scene(mode?: GraphMode): RenderPass[] {
  return [
    mockPass('cull', ['entity-transforms'], ['visible-indices', 'indirect-args']),
    new ForwardPass({ lit: mode?.lighting ?? false }),
  ];
}

function factories() {
  return {
    scene: vi.fn(scene),
    outline: vi.fn(() => [new OutlinePass()]),
    bloom: vi.fn(() => new BloomPass()),
    fxaaTonemap: vi.fn(() => new FinalCompositePass()),
    lighting: vi.fn(() => [new LightGroupsPass({})]),
  };
}

const ALL_MODES: GraphMode[] = [];
for (const outlines of [false, true]) {
  for (const bloom of [false, true]) {
    for (const lighting of [false, true]) {
      ALL_MODES.push({ outlines, bloom, lighting });
    }
  }
}

describe('composeRenderGraph (orthogonal post-processing)', () => {
  for (const mode of ALL_MODES) {
    const label = `outlines=${mode.outlines} bloom=${mode.bloom} lighting=${mode.lighting}`;

    it(`${label}: compiles with single FinalCompositePass on swapchain in strict order`, () => {
      const { graph } = composeRenderGraph(mode, factories(), []);
      const order = graph.compile();
      const at = (n: string) => order.indexOf(n);

      expect(order.filter((n) => n === 'fxaa-tonemap')).toHaveLength(1);
      expect(at('forward')).toBeGreaterThan(-1);
      if (mode.lighting) {
        expect(at('light-groups')).toBeGreaterThan(-1);
        expect(at('forward')).toBeGreaterThan(at('light-groups'));
      } else {
        expect(at('light-groups')).toBe(-1);
      }

      if (mode.bloom) {
        expect(at('bloom')).toBeGreaterThan(at('forward'));
        expect(at('fxaa-tonemap')).toBeGreaterThan(at('bloom'));
      } else {
        expect(at('bloom')).toBe(-1);
      }

      if (mode.outlines) {
        expect(at('outline')).toBeGreaterThan(at('forward'));
        if (mode.bloom) expect(at('outline')).toBeGreaterThan(at('bloom'));
        expect(at('fxaa-tonemap')).toBeGreaterThan(at('outline'));
      } else {
        expect(at('outline')).toBe(-1);
      }
    });

    it(`${label}: a plugin overlay executes after FinalCompositePass`, () => {
      const order = composeRenderGraph(mode, factories(), [new DebugLinePass()]).graph.compile();
      expect(order.indexOf('fxaa-tonemap')).toBeGreaterThan(-1);
      expect(order[order.length - 1]).toBe('physics-debug');
    });
  }

  it('constructs BloomPass and OutlinePass only when enabled', () => {
    const f = factories();
    composeRenderGraph({ outlines: false, bloom: false, lighting: false }, f, []);
    expect(f.bloom).not.toHaveBeenCalled();
    expect(f.outline).not.toHaveBeenCalled();
    expect(f.fxaaTonemap).toHaveBeenCalledTimes(1);
  });

  it('overlays execute in registration order', () => {
    const overlays = [new DebugLinePass(), new LineBatchPass('bounds-visualizer', 64)];
    const { graph } = composeRenderGraph({ outlines: true, bloom: true, lighting: false }, factories(), overlays);
    expect(graph.compile().slice(-2)).toEqual(['physics-debug', 'bounds-visualizer']);
  });

  it('owned lists bloom + outline + fxaa-tonemap when both are enabled, never external overlays', () => {
    const { owned } = composeRenderGraph({ outlines: true, bloom: true, lighting: false }, factories(), [new DebugLinePass()]);
    expect(owned.map((p) => p.name)).toEqual(['cull', 'forward', 'bloom', 'outline', 'fxaa-tonemap']);
  });

  it('does no GPU work: no pass is set up', () => {
    const passes = scene();
    for (const p of passes) vi.spyOn(p, 'setup');
    const f = factories();
    f.scene = vi.fn(() => passes);
    composeRenderGraph({ outlines: true, bloom: true, lighting: false }, f, []);
    for (const p of passes) expect(p.setup).not.toHaveBeenCalled();
  });

  it('throws when the graph does not compile, e.g. an overlay named like a mode pass', () => {
    expect(() => composeRenderGraph({ outlines: false, bloom: true, lighting: false }, factories(), [new LineBatchPass('bloom', 8)]))
      .toThrow(/already registered/);
    expect(() => composeRenderGraph({ outlines: true, bloom: false, lighting: false }, factories(), [new LineBatchPass('outline', 8)]))
      .toThrow(/already registered/);
  });
});

describe('composeRenderGraph — transparent sort', () => {
  const realScene = (mode: GraphMode): RenderPass[] => [
    new ScatterPass(), new CullPass(), new TransparentSortPass(), new ForwardPass({ lit: mode.lighting }),
  ];
  for (const mode of ALL_MODES) {
    it(`outlines=${mode.outlines} bloom=${mode.bloom} lighting=${mode.lighting}: transparent-sort runs before forward`, () => {
      const f = { ...factories(), scene: vi.fn(realScene) };
      const order = composeRenderGraph(mode, f, []).graph.compile();
      const at = (name: string) => order.indexOf(name);
      expect(at('cull')).toBeGreaterThan(-1);
      expect(at('transparent-sort')).toBeGreaterThan(at('cull'));
      expect(at('forward')).toBeGreaterThan(at('transparent-sort'));
      if (mode.outlines) expect(at('outline')).toBeGreaterThan(at('transparent-sort'));
    });
  }
});

describe('composeRenderGraph — particles (C5.4)', () => {
  for (const mode of ALL_MODES) {
    it(`outlines=${mode.outlines} bloom=${mode.bloom} lighting=${mode.lighting}: particles runs after forward/lighting and before bloom/outline/fxaa-tonemap`, () => {
      const f = {
        ...factories(),
        particles: vi.fn(() => mockPass('particles', ['scene-hdr'], ['scene-hdr'])),
      };
      const order = composeRenderGraph(mode, f, []).graph.compile();
      const at = (name: string) => order.indexOf(name);
      expect(at('particles')).toBeGreaterThan(at('forward'));
      if (mode.lighting) expect(at('particles')).toBeGreaterThan(at('light-groups'));
      if (mode.bloom) expect(at('bloom')).toBeGreaterThan(at('particles'));
      if (mode.outlines) expect(at('outline')).toBeGreaterThan(at('particles'));
      expect(at('fxaa-tonemap')).toBeGreaterThan(at('particles'));
    });
  }
});
