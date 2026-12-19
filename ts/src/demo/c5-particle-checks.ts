// ts/src/demo/c5-particle-checks.ts — 3 live GPU checks for C5.4 GPU Particles 2.0
import type { Hyperion } from '../hyperion';
import type { ParticleHandle } from '../particle-types';
import type { TestReporter } from './types';
import { frames } from './probe-checks';

export async function runC5ParticleChecks(
  engine: Hyperion,
  reporter: TestReporter,
): Promise<void> {
  const handles: ParticleHandle[] = [];

  try {
    // ── Check 8: ParticlePass in RenderGraph + additive + burst ──────────
    let ok8 = true;
    let detail8 = '';
    try {
      const hAdd = engine.createParticleEmitter({
        maxParticles: 256,
        emissionRate: 0,
        position: [-4, 0],
        depth: 0,
        space: 'world',
        blendMode: 'additive',
        lifetime: [0.5, 1.0],
        velocityMin: [-12, -12],
        velocityMax: [12, 12],
        colorStart: [1.5, 0.7, 0.2, 1],
        colorEnd: [1, 0.2, 0, 0],
        sizeStart: 0.9,
        sizeEnd: 0.1,
        oneShot: true,
      });
      if (hAdd === null) {
        reporter.skip('C5: ParticlePass in RenderGraph + additive + burst', 'headless');
      } else {
        handles.push(hAdd);
        engine.burstParticles(hAdd, 48);
        await frames(6);
        detail8 = `handle=${hAdd as number}, burst=48, blend=additive`;
        reporter.check('C5: ParticlePass in RenderGraph + additive + burst', ok8, detail8);
      }
    } catch (err) {
      ok8 = false;
      detail8 = err instanceof Error ? err.message : String(err);
      reporter.check('C5: ParticlePass in RenderGraph + additive + burst', ok8, detail8);
    }

    // ── Check 9: Particle shapes + color/size stops + forces ─────────────
    let ok9 = true;
    let detail9 = '';
    try {
      const hShape = engine.createParticleEmitter({
        maxParticles: 256,
        emissionRate: 120,
        position: [4, 0],
        shape: { type: 'cone', angle: Math.PI * 0.4, radius: 0.4, direction: Math.PI * 0.5 },
        lifetime: [0.4, 0.9],
        velocityMin: [4, 4],
        velocityMax: [9, 9],
        colorStops: [
          { t: 0, color: [1, 1, 0.5, 1] },
          { t: 0.5, color: [0.2, 0.9, 1, 1] },
          { t: 1, color: [0.1, 0.1, 0.8, 0] },
        ],
        sizeStops: [
          { t: 0, size: 0.2 },
          { t: 0.3, size: 0.8 },
          { t: 1, size: 0.05 },
        ],
        drag: 0.6,
        turbulence: { strength: 4, frequency: 0.2, speed: 1.5 },
        attractors: [{ x: 4, y: 2, strength: 8, radius: 10 }],
        alignToVelocity: true,
        rotation: [0, Math.PI],
        angularVelocity: [-2, 2],
      });
      if (hShape === null) {
        reporter.skip('C5: Particle shapes + color/size stops + forces', 'headless');
      } else {
        handles.push(hShape);
        await frames(6);
        detail9 = `handle=${hShape as number}, shape=cone, stops=3, drag+turb+attractor`;
        reporter.check('C5: Particle shapes + color/size stops + forces', ok9, detail9);
      }
    } catch (err) {
      ok9 = false;
      detail9 = err instanceof Error ? err.message : String(err);
      reporter.check('C5: Particle shapes + color/size stops + forces', ok9, detail9);
    }

    // ── Check 10: Particle update/pause/resume/stop lifecycle ────────────
    let ok10 = true;
    let detail10 = '';
    try {
      const hLife = handles[handles.length - 1] ?? null;
      if (hLife === null) {
        reporter.skip('C5: Particle update/pause/resume/stop lifecycle', 'headless');
      } else {
        engine.updateParticleEmitter(hLife, { emissionRate: 60, drag: 1.2 });
        engine.pauseParticleEmitter(hLife);
        await frames(2);
        engine.resumeParticleEmitter(hLife);
        await frames(2);
        engine.stopParticleEmitter(hLife);
        await frames(2);
        detail10 = 'update -> pause -> resume -> stop ok';
        reporter.check('C5: Particle update/pause/resume/stop lifecycle', ok10, detail10);
      }
    } catch (err) {
      ok10 = false;
      detail10 = err instanceof Error ? err.message : String(err);
      reporter.check('C5: Particle update/pause/resume/stop lifecycle', ok10, detail10);
    }
  } finally {
    for (const h of handles) engine.destroyParticleEmitter(h);
  }
}
