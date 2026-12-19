import { describe, it, expect, vi } from 'vitest';
import { ParticlePass } from './particle-pass';
import type { ParticleSystem } from '../../particle-system';
import type { FrameState } from '../render-pass';
import type { ResourcePool } from '../resource-pool';

function makeFrame(overrides: Partial<FrameState> = {}): FrameState {
  return {
    entityCount: 0,
    canvasWidth: 800,
    canvasHeight: 600,
    deltaTime: 1 / 60,
    cameraViewProjection: new Float32Array(16),
    transparentCount: 0,
    frameStamp: 1,
    ...overrides,
  } as FrameState;
}

describe('ParticlePass (C5.4)', () => {
  it('declares optional read-modify-write on scene-hdr', () => {
    const pass = new ParticlePass({ emitterCount: 0 } as unknown as ParticleSystem);
    expect(pass.name).toBe('particles');
    expect(pass.reads).toEqual(['scene-hdr']);
    expect(pass.writes).toEqual(['scene-hdr']);
    expect(pass.optional).toBe(true);
  });

  it('no-ops when emitterCount is 0', () => {
    const simulate = vi.fn();
    const render = vi.fn();
    const pass = new ParticlePass({ emitterCount: 0, simulate, render } as unknown as ParticleSystem);
    const pool = { getTextureView: () => ({ label: 'scene-hdr' }) } as unknown as ResourcePool;

    pass.execute({} as GPUCommandEncoder, makeFrame(), pool);
    expect(simulate).not.toHaveBeenCalled();
    expect(render).not.toHaveBeenCalled();
  });

  it('forwards deltaTime, scene-hdr view, lightGroupCount, and profiler stages to ParticleSystem', () => {
    const stages: string[] = [];
    const simulate = vi.fn((_e, _dt, _pos, stage?: (n: string) => void) => stage?.('simulate'));
    const render = vi.fn((_e, _v, _vp, _r, _lg, _pos, stage?: (n: string) => void) => stage?.('render'));
    const pass = new ParticlePass({ emitterCount: 2, simulate, render } as unknown as ParticleSystem);
    const sceneView = { label: 'scene-hdr' } as unknown as GPUTextureView;
    const pool = { getTextureView: (n: string) => (n === 'scene-hdr' ? sceneView : null) } as unknown as ResourcePool;
    const frame = makeFrame({
      deltaTime: 0.032,
      lightGroups: { groups: [{ layers: 1, sdfSet: 0 }, { layers: 2, sdfSet: -1 }] } as FrameState['lightGroups'],
    });
    const encoder = {} as GPUCommandEncoder;

    pass.execute(encoder, frame, pool, (n) => stages.push(n));

    expect(stages).toEqual(['simulate', 'render']);
    expect(simulate).toHaveBeenCalledWith(encoder, 0.032, undefined, expect.any(Function));
    expect(render).toHaveBeenCalledWith(encoder, sceneView, frame.cameraViewProjection, pool, 2, undefined, expect.any(Function));
  });
});
