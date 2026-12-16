// ts/src/demo/lighting-oversize.ts — Lighting tab checks for Step 8c:
// symmetric SDF padding (`sdfOversize`) and off-screen `pointShadow` SDF exit.
//
// Isolated at OVERSIZE_SCENE = [-200, 0] (West of the main scene, orthogonal to
// SUN_SCENE [0, 200], MIX_SCENE [0, -200], and SPRITE_SCENE [200, 0]).
// Every handle is destroyed in `finally` and `sdfOversize` is restored to 1.0.
import type { Hyperion } from '../hyperion';
import type { EntityHandle } from '../entity-handle';
import { DEFAULT_LIGHTING_QUALITY } from '../lighting-api';
import type { TestReporter } from './types';
import type { Rgb } from './blend-expect';
import { linearRgbToSrgb } from '../color';
import { pixelCheck, fmt, fitView, frames, luminance, viewBounds, type Rgba } from './probe-checks';

export const OVERSIZE_SCENE: readonly [number, number] = [-200, 0];
export const OVERSIZE_CHECK_NAMES = [
  'SDF oversize casts off-screen shadow',
  'Off-screen point light stops at SDF exit',
] as const;

const SUB_HALF_WIDTH = 17.6;
const SUN_COLOR: Rgb = [1, 0.9, 0.7];
const POINT_COLOR: Rgb = [1, 0.85, 0.55];
const TOL = 0.04;

export interface OversizeReads {
  sdfSets1: number;
  s1: Rgba;
  o1: Rgba;
  sdfSets2: number;
  s2: Rgba;
  o2: Rgba;
}

export interface OffscreenPointReads {
  qClear: Rgba;
  qRef: Rgba;
  qShadow: Rgba;
}

function closeRgb(a: readonly number[], b: readonly number[]): boolean {
  return [0, 1, 2].every((c) => Math.abs(a[c] - b[c]) <= TOL);
}

/**
 * Verdict for Check 1 (`'SDF oversize casts off-screen shadow'`):
 * - At `sdfOversize = 1.0`: off-screen caster creates no SDF set (`sdfSets1 === 0`),
 *   and `S1` matches `O1` (lit `floor + sun`).
 * - At `sdfOversize = 1.2`: widened frustum sees the off-screen caster (`sdfSets2 === 1`),
 *   `S2` falls into its shadow (`≈ floor`), while `O2` stays lit (`≈ floor + sun`).
 */
export function oversizeVerdict(r: OversizeReads, floor: Rgb, sun: Rgb): { ok: boolean; detail: string } {
  const litExpected: Rgb = [floor[0] + sun[0], floor[1] + sun[1], floor[2] + sun[2]];
  const problems: string[] = [];

  if (r.sdfSets1 !== 0) {
    problems.push(`sdfOversize=1.0 built sdfSets=${r.sdfSets1} (expected 0)`);
  }
  if (!closeRgb(r.s1, litExpected) || !closeRgb(r.o1, litExpected)) {
    problems.push(`at sdfOversize=1.0 expected lit ${fmt(litExpected)}, got S1=${fmt(r.s1)} O1=${fmt(r.o1)}`);
  }

  if (r.sdfSets2 < 1) {
    problems.push(`at sdfOversize=1.2 expected sdfSets>=1 (got sdfSets=${r.sdfSets2}: off-screen caster was culled)`);
  }
  if (!closeRgb(r.s2, floor)) {
    problems.push(`at sdfOversize=1.2 no off-screen shadow at S2: expected floor ${fmt(floor)}, got ${fmt(r.s2)}`);
  }
  if (!closeRgb(r.o2, litExpected)) {
    problems.push(`at sdfOversize=1.2 open reference O2 shifted/darkened: expected ${fmt(litExpected)}, got ${fmt(r.o2)}`);
  }

  const detail = `1.0 (sets=${r.sdfSets1}, S=${fmt([luminance(r.s1)])}, O=${fmt([luminance(r.o1)])}); `
    + `1.2 (sets=${r.sdfSets2}, S=${fmt([luminance(r.s2)])}, O=${fmt([luminance(r.o2)])})`;
  return { ok: problems.length === 0, detail: problems.length ? `${detail}; ${problems.join('; ')}` : detail };
}

/**
 * Verdict for Check 2 (`'Off-screen point light stops at SDF exit'`):
 * - Off-screen point light `P` at `(xL - 6, cy + 5)` + border caster `W_edge` at `(xL, cy + 3)` (`0.8 x 2`).
 * - Symmetric `Q_ref = (xL + 1, cy + 9)` must be lit above `floor`.
 * - `Q_clear = (xL + 1, cy + 1)` exits the SDF below `W_edge` and must match `Q_ref` (not darkened by border clamping).
 * - `Q_shadow = (xL + 2, cy + 2)` hits `W_edge` inside the SDF and must be dark compared to `Q_ref`.
 */
export function offscreenPointExitVerdict(r: OffscreenPointReads, floor: Rgb): { ok: boolean; detail: string } {
  const floorLum = luminance([floor[0], floor[1], floor[2], 1]);
  const refLum = luminance(r.qRef);
  const clearLum = luminance(r.qClear);
  const shadowLum = luminance(r.qShadow);
  const gain = refLum - floorLum;
  const problems: string[] = [];

  const allFinite =
    [floor[0], floor[1], floor[2]].every(Number.isFinite) &&
    [r.qClear, r.qRef, r.qShadow].every((pt) => pt.slice(0, 3).every(Number.isFinite));

  if (!allFinite) {
    problems.push(`non-finite probe sample (clear=${fmt(r.qClear)}, ref=${fmt(r.qRef)}, shadow=${fmt(r.qShadow)})`);
  } else if (gain <= 0.08) {
    problems.push(`off-screen point light never reached Q_ref (refLum=${fmt([refLum])}, floorLum=${fmt([floorLum])})`);
  } else {
    if (!closeRgb(r.qClear, r.qRef)) {
      problems.push(`Q_clear darkened/shifted vs symmetric Q_ref (border clamping extrusion?): clear=${fmt(r.qClear)}, ref=${fmt(r.qRef)}`);
    }
    if (shadowLum > floorLum + 0.35 * gain) {
      problems.push(`Q_shadow behind border caster was not shadowed: shadowLum=${fmt([shadowLum])}, refLum=${fmt([refLum])}`);
    }
  }

  const detail = `clear lum=${fmt([clearLum])}, ref lum=${fmt([refLum])}, shadow lum=${fmt([shadowLum])}, floor lum=${fmt([floorLum])}`;
  return { ok: problems.length === 0, detail: problems.length ? `${detail}; ${problems.join('; ')}` : detail };
}

export async function checkOversize(
  engine: Hyperion,
  reporter: TestReporter,
  entities: EntityHandle[],
  floor: Rgb,
  restoreView: () => void,
): Promise<void> {
  const [cx, cy] = OVERSIZE_SCENE;
  const scene: EntityHandle[] = [];
  const keep = (h: EntityHandle): EntityHandle => {
    scene.push(h);
    entities.push(h);
    return h;
  };
  const floorGroup = (): number => (engine.lighting.groups?.layerToGroup[0] ?? 0) & 0xf;

  try {
    fitView(engine, cx, cy, SUB_HALF_WIDTH);
    const [xL] = viewBounds(engine.cam.viewProjection);

    // ── 1. SDF oversize (1.0 -> 1.2) casts off-screen shadow ─────────────
    let wOff!: EntityHandle;
    let sun!: EntityHandle;
    engine.batch(() => {
      keep(engine.spawn().position(cx, cy).depth(0.5).scale(200, 100, 1).receivesLight(true));
      wOff = keep(engine.spawn().position(xL - 1.5, cy).scale(0.6, 2).castsShadow(true));
      sun = keep(engine.spawn().rotation(0).light({
        type: 'directional', color: linearRgbToSrgb(SUN_COLOR), energy: 1, shadowIntensity: 1, range: 100,
      }));
    });
    engine.lighting.setQuality({ sdfOversize: 1.0 });
    await frames(4);

    const shadowPt: [number, number] = [xL + 2, cy];
    const openPt: [number, number] = [xL + 2, cy + 5];
    await pixelCheck(reporter, OVERSIZE_CHECK_NAMES[0], engine, async (probe) => {
      const [s1, o1] = await probe('light-buffer', [shadowPt, openPt], floorGroup());
      const sdfSets1 = engine.lighting.groups?.sdfSets.length ?? 0;

      engine.lighting.setQuality({ sdfOversize: 1.2 });
      await frames(4);
      const [s2, o2] = await probe('light-buffer', [shadowPt, openPt], floorGroup());
      const sdfSets2 = engine.lighting.groups?.sdfSets.length ?? 0;

      return oversizeVerdict({ sdfSets1, s1, o1, sdfSets2, s2, o2 }, floor, SUN_COLOR);
    });

    // Reset before Check 2 (point exit at default sdfOversize = 1.0).
    engine.lighting.setQuality({ sdfOversize: DEFAULT_LIGHTING_QUALITY.sdfOversize });
    wOff.destroy();
    sun.destroy();

    // ── 2. Off-screen point light stops cleanly at SDF exit ──────────────
    engine.batch(() => {
      keep(engine.spawn().position(xL, cy + 3).scale(0.8, 2).castsShadow(true));
      keep(engine.spawn().position(xL - 6, cy + 5).light({
        type: 'point', color: linearRgbToSrgb(POINT_COLOR), energy: 2, range: 20, falloff: 1, shadowIntensity: 1,
      }));
    });
    await frames(4);

    const qClear: [number, number] = [xL + 1, cy + 1];
    const qRef: [number, number] = [xL + 1, cy + 9];
    const qShadow: [number, number] = [xL + 2, cy + 2];
    await pixelCheck(reporter, OVERSIZE_CHECK_NAMES[1], engine, async (probe) => {
      const [rClear, rRef, rShadow] = await probe('light-buffer', [qClear, qRef, qShadow], floorGroup());
      return offscreenPointExitVerdict({ qClear: rClear, qRef: rRef, qShadow: rShadow }, floor);
    });
  } finally {
    engine.lighting.setQuality({ sdfOversize: DEFAULT_LIGHTING_QUALITY.sdfOversize });
    for (const h of scene) h.destroy();
    await frames(4);
    restoreView();
  }
}
