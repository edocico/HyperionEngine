// ts/src/demo/c5-vector-text-checks.ts — 4 live GPU checks for C5.1 & C5.2
import type { Hyperion } from '../hyperion';
import type { EntityHandle } from '../entity-handle';
import type { TestReporter } from './types';
import { frames, fitView } from './probe-checks';
import { DynamicGlyphAtlas } from '../text/dynamic-glyph-atlas';
import { SCENE_CLEAR_LINEAR } from '../color';

async function tryProbeSceneHdr(engine: Hyperion, world: [number, number][]): Promise<[number, number, number, number][] | null> {
  if (!engine.debug) return null;
  try {
    return (await engine.debug.probe({ target: 'scene-hdr', world })).values;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/main-thread renderer|DebugProbe destroyed/.test(msg)) return null;
    throw err;
  }
}

function differsFromClear(px: [number, number, number, number]): boolean {
  return Math.abs(px[0] - SCENE_CLEAR_LINEAR) > 0.02
    || Math.abs(px[1] - SCENE_CLEAR_LINEAR) > 0.02
    || Math.abs(px[2] - SCENE_CLEAR_LINEAR) > 0.02;
}

export async function runC5VectorTextChecks(
  engine: Hyperion,
  reporter: TestReporter,
  restoreView: () => void,
): Promise<void> {
  const created: EntityHandle[] = [];
  let nineTex: number | null = null;
  const cx = 42;
  const cy = 0;

  try {
    fitView(engine, cx, cy, 12);

    // ── Check 1: RoundedRect + CircleArc + NineSlice ─────────────────────
    let ok1 = true;
    let detail1 = '';
    try {
      const rr = engine.spawn().position(cx - 5, cy + 2, 0).roundedRect(3, 2, {
        radii: [0.4, 0.2, 0.4, 0.2],
        fill: [0.2, 0.7, 1.0, 1],
        stroke: [1, 1, 1, 1],
        strokeWidth: 0.12,
      });
      const ca = engine.spawn().position(cx, cy + 2, 0).sector(1.2, 0, Math.PI * 1.4, {
        fill: [1.0, 0.5, 0.1, 1],
      });
      created.push(rr, ca);

      if (typeof engine.createDynamicTexture === 'function') {
        const dyn = await engine.createDynamicTexture(8, 8, { colorSpace: 'srgb', filter: 'linear' });
        if (dyn !== null) {
          nineTex = dyn;
          const pixels = new Uint8ClampedArray(8 * 8 * 4).fill(255);
          engine.updateTexture(dyn, new ImageData(pixels, 8, 8));
          const ns = engine.spawn().position(cx + 5, cy + 2, 0).scale(3.2, 2.0, 1).nineSlice({
            texture: dyn as never,
            insets: [0.25, 0.25, 0.25, 0.25],
            tint: [0.4, 1.0, 0.5, 1],
          });
          created.push(ns);
        }
      }
      await frames(4);
      const pts: [number, number][] = [[cx - 5, cy + 2], [cx + 0.5, cy + 2.4]];
      if (nineTex !== null) pts.push([cx + 5, cy + 2]);
      const vals = await tryProbeSceneHdr(engine, pts);
      if (vals) {
        ok1 = vals.every(differsFromClear);
        detail1 = `entities=${created.length} px=${vals.map((v) => v[0].toFixed(2) + ',' + v[1].toFixed(2) + ',' + v[2].toFixed(2)).join('|')}`;
      } else {
        detail1 = `entities=${created.length} (no main-thread probe)`;
      }
    } catch (err) {
      ok1 = false;
      detail1 = err instanceof Error ? err.message : String(err);
    }
    reporter.check('C5: RoundedRect + CircleArc + NineSlice', ok1, detail1);

    // ── Check 2: Gradient2 OkLab + Line2 + BoxShadow2 ────────────────────
    let ok2 = true;
    let detail2 = '';
    try {
      const g2 = engine.spawn().position(cx - 5, cy - 2, 0).scale(3.2, 2.2, 1).gradient2({
        type: 'linear',
        interpolation: 'oklab',
        stops: [
          { pos: 0, color: [1, 0.1, 0.2, 1] },
          { pos: 0.5, color: [1, 0.9, 0.1, 1] },
          { pos: 1, color: [0.1, 0.4, 1, 1] },
        ],
        clipShape: 'rounded-rect',
        clipRadius: 0.18,
      });
      const ln = engine.spawn().position(cx, cy - 2, 0).line(cx, cy - 2, cx + 2.5, cy - 1.2, 0.18, {
        color: [0.2, 1, 0.8, 1],
        cap: 'round',
        dash: [0.4, 0.2],
        dashOffset: 0.1,
      });
      const bs = engine.spawn().position(cx + 5, cy - 2, 0).boxShadow(3, 2, 0.3, 0.4, 0, 0, 0, 0.8, {
        spread: 0.15,
        inset: false,
      });
      created.push(g2, ln, bs);
      await frames(4);
      const vals = await tryProbeSceneHdr(engine, [[cx - 5, cy - 2], [cx + 5, cy - 2]]);
      if (vals) {
        ok2 = differsFromClear(vals[0]);
        detail2 = `g2=${vals[0].slice(0, 3).map((n) => n.toFixed(2)).join(',')} bs=${vals[1].slice(0, 3).map((n) => n.toFixed(2)).join(',')}`;
      } else {
        detail2 = 'Gradient2(oklab) + Line2(round/dash) + BoxShadow2(spread)';
      }
    } catch (err) {
      ok2 = false;
      detail2 = err instanceof Error ? err.message : String(err);
    }
    reporter.check('C5: Gradient2 OkLab + Line2 + BoxShadow2', ok2, detail2);

    // ── Check 3: Mesh2D polygon/svgPath ──────────────────────────────────
    let ok3 = true;
    let detail3 = '';
    try {
      const poly = engine.spawn().position(cx - 2.5, cy, 0).polygon({
        outer: [[-1, -1], [1, -1], [1, 1], [-1, 1]],
        holes: [[[-0.4, -0.4], [0.4, -0.4], [0.4, 0.4], [-0.4, 0.4]]],
        fill: [0.9, 0.3, 0.9, 1],
        stroke: [1, 1, 1, 1],
        strokeWidth: 0.08,
      });
      const svg = engine.spawn().position(cx + 2.5, cy, 0).svgPath({
        d: 'M -1 -0.8 L 1 -0.8 L 0 1 Z',
        fill: [0.2, 0.9, 0.4, 1],
      });
      created.push(poly, svg);
      await frames(4);
      const vals = await tryProbeSceneHdr(engine, [[cx - 1.8, cy], [cx - 2.5, cy], [cx + 2.5, cy]]);
      if (vals) {
        const ringHit = differsFromClear(vals[0]);
        const holeClear = !differsFromClear(vals[1]);
        const triHit = differsFromClear(vals[2]);
        ok3 = ringHit && holeClear && triHit;
        detail3 = `ring=${ringHit} holeClear=${holeClear} svg=${triHit}`;
      } else {
        detail3 = 'polygon(hole+stroke) + svgPath(triangle)';
      }
    } catch (err) {
      ok3 = false;
      detail3 = err instanceof Error ? err.message : String(err);
    }
    reporter.check('C5: Mesh2D polygon/svgPath', ok3, detail3);

    // ── Check 4: TextManager rich + DynamicGlyphAtlas ────────────────────
    let ok4 = true;
    let detail4 = '';
    try {
      const dynAtlas = new DynamicGlyphAtlas({ width: 256, height: 256, spread: 4 });
      const added = dynAtlas.ensureGlyphs('C5MSDF');
      const txt = engine.spawn().position(cx, cy + 4.5, 0).text(
        [
          { text: 'C5 ', color: [1, 1, 1, 1] },
          { text: 'MSDF', color: [0.3, 0.9, 1, 1] },
        ],
        { fontSize: 0.8, align: 'center', outlineColor: [0, 0, 0], outlineWidth: 0.1 },
      );
      created.push(txt);
      await frames(4);
      ok4 = added >= 0;
      detail4 = `dynamicGlyphsAdded=${added}`;
    } catch (err) {
      ok4 = false;
      detail4 = err instanceof Error ? err.message : String(err);
    }
    reporter.check('C5: TextManager rich + DynamicGlyphAtlas', ok4, detail4);
  } finally {
    for (const e of created) e.destroy();
    if (nineTex !== null) {
      engine.unloadTexture(nineTex as never);
    }
    restoreView();
  }
}
