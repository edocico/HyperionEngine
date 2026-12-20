// ts/src/demo/rendering-fx.ts — Demo section: composable Bloom + Outlines, Tonemap, FXAA, Resize, cullMode none
import type { Hyperion } from '../hyperion';
import type { DemoSection, TestReporter } from './types';
import type { EntityHandle } from '../entity-handle';
import { pixelCheck, near, fmt, frames, canvasExtent } from './probe-checks';
import { runC4Checks } from './c4-checks';
import { runC11Checks, teardownC11Checks } from './c11-checks';

const entities: EntityHandle[] = [];

/** 4x4 grid of 1x1 white quads, 3 apart: centres at -4.5, -1.5, 1.5, 4.5. */
const at = (row: number, col: number): [number, number] => [(col - 1.5) * 3, (row - 1.5) * 3];

const isOrangeRing = (px: [number, number, number, number]): boolean =>
  px[0] > 0.6 && px[1] > 0.2 && px[1] < 0.8 && px[2] < 0.3;

const section: DemoSection = {
  name: 'rendering-fx',
  label: 'Rendering FX (Bloom / Outlines / Tonemap / FXAA / Resize / Mirror)',

  async setup(engine: Hyperion, reporter: TestReporter) {
    engine.batch(() => {
      for (let row = 0; row < 4; row++) {
        for (let col = 0; col < 4; col++) {
          entities.push(engine.spawn().position(...at(row, col), 0).scale(1, 1, 1));
        }
      }
    });
    engine.cam.position(0, 0, 0);
    engine.cam.zoom(1);
    engine.enablePostProcessing({ fxaa: true, tonemapping: 'none' });
    await frames(4);

    const canvas = document.getElementById('canvas') as HTMLCanvasElement | null;
    const worldPerPx = () => {
      const [, ch] = canvasExtent(engine, canvas, 1);
      return 2 / engine.cam.viewProjection[5] / Math.max(1, ch);
    };
    const [qx, qy] = at(0, 0);
    const [x1, y1] = at(0, 1);
    const outside = (px: number): [number, number] => [qx + 0.5 + px * worldPerPx(), qy];

    const recordError = (name: string, err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('no renderer')) reporter.skip(name, 'no renderer available');
      else reporter.check(name, false, `threw: ${msg}`);
    };

    // ── 1. Bloom (linear HDR): glow around bright quad without altering far clear ─
    try {
      await pixelCheck(reporter, 'Bloom', engine, async (probe) => {
        try {
          engine.disableBloom();
          engine.disableOutlines();
          engine.enablePostProcessing({ fxaa: true, tonemapping: 'none' });
          await frames(6);
          const [before, bgBefore] = await probe('swapchain', [outside(6), [0, 0]]);
          engine.enableBloom({ threshold: 0.8, intensity: 0.5 });
          await frames(8);
          const [after, centre, bgAfter] = await probe('swapchain', [outside(6), [qx, qy], [0, 0]]);
          const glowOk = after[0] > before[0] + 0.01;
          const centerOk = centre[0] > 0.9;
          const bgStable = near(bgAfter[0], bgBefore[0], 0.015);
          return {
            ok: glowOk && centerOk && bgStable,
            detail: `6px outside: ${fmt([before[0]])}->${fmt([after[0]])}, center=${fmt([centre[0]])}, clear=${fmt([bgBefore[0]])}->${fmt([bgAfter[0]])}`,
          };
        } finally {
          engine.disableBloom();
          await frames(4);
        }
      });
    } catch (err) {
      recordError('Bloom', err);
    }

    // ── 2. Outline (all primitives + transparent, pixel-space width) ─────────
    const transpGrad = engine.spawn({ mode: '2d' }).position(0, 0).scale(1, 1).transparent().gradient({
      type: 'linear',
      angle: 0,
      stops: [
        { pos: 0, color: [0, 0.4, 1, 0.6] },
        { pos: 1, color: [0, 1, 0.4, 0.6] },
      ],
    });
    entities.push(transpGrad);
    try {
      engine.selection?.select(entities[0].id);
      engine.selection?.select(transpGrad.id);
      engine.enableOutlines({ color: [1, 0.5, 0, 1], width: 3 });
      await frames(8);
      await pixelCheck(reporter, 'Outline (all primitives + transparent)', engine, async (probe) => {
        const px = 1.5 * worldPerPx();
        const [ringH, ringV, ringTransp, neighbour] = await probe('swapchain', [
          [qx + 0.5 + px, qy],
          [qx, qy + 0.5 + px],
          [0.5 + px, 0],
          [x1 + 0.5 + px, y1],
        ]);
        const ok = isOrangeRing(ringH) && isOrangeRing(ringV) && isOrangeRing(ringTransp) && neighbour[0] < 0.2;
        return {
          ok,
          detail: `H(${fmt(ringH.slice(0, 3))}) V(${fmt(ringV.slice(0, 3))}) transp(${fmt(ringTransp.slice(0, 3))}) unsel(${fmt(neighbour.slice(0, 3))})`,
        };
      });
    } catch (err) {
      recordError('Outline (all primitives + transparent)', err);
    } finally {
      try { engine.disableOutlines(); } catch { /* ignore */ }
      engine.selection?.clear();
      transpGrad.destroy();
      const idx = entities.indexOf(transpGrad);
      if (idx >= 0) entities.splice(idx, 1);
      await frames(3);
    }

    // ── 3. Bloom + Outline combined (orthogonal composition) ────────────────
    try {
      engine.selection?.select(entities[0].id);
      engine.enableOutlines({ color: [1, 0.5, 0, 1], width: 3 });
      engine.enableBloom({ threshold: 0.8, intensity: 0.6 });
      await frames(8);
      await pixelCheck(reporter, 'Bloom + Outline combined', engine, async (probe) => {
        const px = worldPerPx();
        const [ring, halo] = await probe('swapchain', [
          [qx + 0.5 + 1.5 * px, qy],
          [x1 + 0.5 + 6.0 * px, y1],
        ]);
        const outlinePresent = ring[0] > 0.6 && ring[0] - ring[2] > 0.3;
        const bloomPresent = halo[0] > 0.085 && Math.abs(halo[0] - halo[2]) < 0.05;
        return {
          ok: outlinePresent && bloomPresent,
          detail: `ring(${fmt(ring.slice(0, 3))}), unselected+6px bloom(${fmt(halo.slice(0, 3))})`,
        };
      });
    } catch (err) {
      recordError('Bloom + Outline combined', err);
    } finally {
      try { engine.disableBloom(); } catch { /* ignore */ }
      try { engine.disableOutlines(); } catch { /* ignore */ }
      engine.selection?.clear();
      await frames(4);
    }

    // ── 4. Tonemap switch (enablePostProcessing) ─────────────────────────────
    try {
      await pixelCheck(reporter, 'Tonemap switch (enablePostProcessing)', engine, async (probe) => {
        try {
          engine.enablePostProcessing({ fxaa: true, tonemapping: 'none' });
          await frames(3);
          const [bgNone, whiteNone] = await probe('swapchain', [[0, 0], [qx, qy]]);

          engine.enablePostProcessing({ fxaa: true, tonemapping: 'pbr-neutral' });
          await frames(3);
          const [bgPbr, whitePbr] = await probe('swapchain', [[0, 0], [qx, qy]]);

          engine.enablePostProcessing({ fxaa: true, tonemapping: 'aces' });
          await frames(3);
          const [bgAces, whiteAces] = await probe('swapchain', [[0, 0], [qx, qy]]);

          const noneOk = near(bgNone[0], 0.067, 0.02) && whiteNone[0] > 0.95;
          const pbrOk = bgPbr[0] < 0.045 && whitePbr[0] > 0.90 && whitePbr[0] < 0.97;
          const acesOk = whiteAces[0] > 0.86 && whiteAces[0] < 0.94 &&
            (Math.abs(bgAces[0] - bgPbr[0]) > 0.01 || Math.abs(whiteAces[0] - whitePbr[0]) > 0.02);
          return {
            ok: noneOk && pbrOk && acesOk,
            detail: `none=(${bgNone[0].toFixed(3)},${whiteNone[0].toFixed(3)}) pbr=(${bgPbr[0].toFixed(3)},${whitePbr[0].toFixed(3)}) aces=(${bgAces[0].toFixed(3)},${whiteAces[0].toFixed(3)})`,
          };
        } finally {
          engine.enablePostProcessing({ fxaa: true, tonemapping: 'none' });
          await frames(3);
        }
      });
    } catch (err) {
      recordError('Tonemap switch (enablePostProcessing)', err);
    }

    // ── 5. FXAA toggle ───────────────────────────────────────────────────────
    const theta = 0.35;
    const rotQuad = engine.spawn({ mode: '2d' }).position(0, 0).scale(2.5, 2.5).rotation(theta);
    entities.push(rotQuad);
    try {
      await pixelCheck(reporter, 'FXAA toggle', engine, async (probe) => {
        const px = worldPerPx();
        const edgeX = -1.25 * Math.sin(theta) + 0.5 * Math.cos(theta);
        const edgeY = 1.25 * Math.cos(theta) + 0.5 * Math.sin(theta);
        const pts: [number, number][] = Array.from({ length: 16 }, (_, i) => [edgeX, edgeY + (i - 8) * px]);
        const countMid = (vals: [number, number, number, number][]) =>
          vals.filter((v) => v[0] > 0.12 && v[0] < 0.88).length;

        engine.enablePostProcessing({ fxaa: false, tonemapping: 'none' });
        await frames(4);
        const offVals = await probe('swapchain', pts);
        const midOff = countMid(offVals);

        engine.enablePostProcessing({ fxaa: true, tonemapping: 'none' });
        await frames(4);
        const onVals = await probe('swapchain', pts);
        const midOn = countMid(onVals);

        return {
          ok: midOff === 0 && midOn > 0,
          detail: `rotated edge intermediate pixels: fxaa=false -> ${midOff}, fxaa=true -> ${midOn}`,
        };
      });
    } catch (err) {
      recordError('FXAA toggle', err);
    } finally {
      try { engine.enablePostProcessing({ fxaa: true, tonemapping: 'none' }); } catch { /* ignore */ }
      rotQuad.destroy();
      const idx = entities.indexOf(rotQuad);
      if (idx >= 0) entities.splice(idx, 1);
      await frames(3);
    }

    // ── 6. Resize (with Outline + Bloom active) ──────────────────────────────
    const [origW, origH] = canvasExtent(engine, canvas, 1280);
    const restoreH = origH || 720;
    try {
      engine.selection?.select(entities[0].id);
      engine.enableBloom({ threshold: 0.8, intensity: 0.4 });
      engine.enableOutlines({ color: [1, 0.5, 0, 1], width: 3 });
      await frames(8);

      await pixelCheck(reporter, 'Resize (with Outline + Bloom active)', engine, async (probe) => {
        const sizeOf = async () => {
          await probe('scene-hdr', [[0, 0]]);
          return (await engine.debug!.probe({ target: 'scene-hdr', uv: [[0.5, 0.5]] })).targetSize;
        };
        let small: [number, number];
        let smallRing: [number, number, number, number];
        try {
          engine.resize(800, 600);
          await frames(4);
          small = await sizeOf();
          const pxSmall = 1.5 * worldPerPx();
          [smallRing] = await probe('swapchain', [[qx + 0.5 + pxSmall, qy]]);
        } finally {
          engine.resize(origW, restoreH);
        }
        await frames(4);
        const restored = await sizeOf();
        const ok = small[0] === 800 && small[1] === 600 && isOrangeRing(smallRing) &&
          restored[0] === origW && restored[1] === restoreH;
        return {
          ok,
          detail: `scene-hdr ${small.join('x')} (ring ${fmt(smallRing.slice(0, 3))}), restored ${restored.join('x')}`,
        };
      });
    } catch (err) {
      engine.resize(origW, restoreH);
      recordError('Resize (with Outline + Bloom active)', err);
    } finally {
      try { engine.disableBloom(); } catch { /* ignore */ }
      try { engine.disableOutlines(); } catch { /* ignore */ }
      engine.selection?.clear();
      await frames(4);
    }

    // ── 7. Mirrored 2D entity (cullMode: none) ───────────────────────────────
    const mirrored = engine.spawn({ mode: '2d' }).position(0, 0).scale(-2, 2);
    entities.push(mirrored);
    try {
      engine.selection?.select(mirrored.id);
      engine.enableOutlines({ color: [1, 0.5, 0, 1], width: 3 });
      await frames(8);
      await pixelCheck(reporter, 'Mirrored 2D entity (cullMode: none)', engine, async (probe) => {
        const px = 1.5 * worldPerPx();
        const [interior, ring] = await probe('swapchain', [[0, 0], [1 + px, 0]]);
        const ok = interior[0] > 0.9 && isOrangeRing(ring);
        return {
          ok,
          detail: `interior=${fmt(interior.slice(0, 3))}, outline=${fmt(ring.slice(0, 3))}`,
        };
      });
    } catch (err) {
      recordError('Mirrored 2D entity (cullMode: none)', err);
    } finally {
      try { engine.disableOutlines(); } catch { /* ignore */ }
      engine.selection?.clear();
      mirrored.destroy();
      const idx = entities.indexOf(mirrored);
      if (idx >= 0) entities.splice(idx, 1);
      await frames(3);
    }

    // ── 8..15: Milestone C4 live GPU checks ─────────────────────────────────
    await runC4Checks(engine, reporter, canvas);

    // ── 16..18: Milestone C11 live GPU checks ───────────────────────────────
    await runC11Checks(engine, reporter);

    // Interactive preview: both Bloom and first-quad Outline left active cleanly for visual inspection.
    try {
      engine.selection?.select(entities[0].id);
      engine.enableOutlines({ color: [1, 0.5, 0, 1], width: 3 });
      engine.enableBloom({ threshold: 0.6, intensity: 0.4 });
    } catch {
      // No renderer — fine
    }
  },

  teardown(engine: Hyperion) {
    teardownC11Checks();
    try { engine.enablePostProcessing({ fxaa: true, tonemapping: 'none' }); } catch { /* may not have renderer */ }
    try { engine.disableBloom(); } catch { /* may not have renderer */ }
    try { engine.disableOutlines(); } catch { /* may not have renderer */ }
    engine.selection?.clear();
    for (const e of entities) e.destroy();
    entities.length = 0;
  },
};

export default section;
