import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  checkDirectional, directionalShadowVerdict, edgePopVerdict, shadowLengthVerdict, sunPoints,
} from './lighting-directional';
import { createTestReporter } from './types';
import { Camera } from '../camera';
import { CameraAPI } from '../camera-api';
import type { Hyperion } from '../hyperion';
import type { EntityHandle } from '../entity-handle';
import type { Rgba } from './probe-checks';
import type { Rgb } from './blend-expect';

// The light buffer of the Lighting tab: the ambient plus its weak global
// light (floor), and the sub-scene's sun on top of it where it reaches.
const floor: Rgb = [0.185, 0.17, 0.295];
const sun: Rgb = [1, 0.9, 0.7];
const lit: Rgb = [floor[0] + sun[0], floor[1] + sun[1], floor[2] + sun[2]];

/** The light buffer where the sun arrives at strength f: floor + f·sun. */
const at = (f: number): Rgba => [floor[0] + f * sun[0], floor[1] + f * sun[1], floor[2] + f * sun[2], 1];

const ONE_SET = { groups: 1, sdfSets: 1 };

describe('sunPoints', () => {
  it('sunPoints: S downwind, U upwind, Rx and Ry the mirrors across the axes', () => {
    const theta = -Math.PI / 6;
    const c: [number, number] = [0, 200];
    const points = sunPoints(c, theta, 2.5);
    const dir = [Math.cos(theta), Math.sin(theta)];
    // Along the sun, and across it (a quarter turn counter-clockwise).
    const frame = ([x, y]: [number, number]) => [
      (x - c[0]) * dir[0] + (y - c[1]) * dir[1],
      -(x - c[0]) * dir[1] + (y - c[1]) * dir[0],
    ];
    const want = { S: [2.5, 0], U: [-2.5, 0], Ry: [1.25, 2.165], Rx: [-1.25, -2.165] } as const;
    for (const key of ['S', 'U', 'Ry', 'Rx'] as const) {
      const [along, across] = frame(points[key]);
      expect(along, `${key} along`).toBeCloseTo(want[key][0], 3);
      expect(across, `${key} across`).toBeCloseTo(want[key][1], 3);
    }
  });
});

describe('directionalShadowVerdict', () => {
  it('directionalShadowVerdict: a sun behind a wall darkens the far side', () => {
    const v = directionalShadowVerdict({ S: at(0), U: at(1), Rx: at(1), Ry: at(1) }, floor, sun, ONE_SET);
    expect(v.ok, v.detail).toBe(true);
    expect(v.detail).toContain('1 group, 1 SDF set');
  });

  it('directionalShadowVerdict names the bug', () => {
    const upwind = directionalShadowVerdict({ S: at(1), U: at(0), Rx: at(1), Ry: at(1) }, floor, sun, ONE_SET);
    expect(upwind.ok).toBe(false);
    expect(upwind.detail).toContain('upwind');
    expect(upwind.detail).not.toContain('y-mirror');
    expect(upwind.detail).not.toContain('x-mirror');
    const yMirror = directionalShadowVerdict({ S: at(1), U: at(1), Rx: at(1), Ry: at(0) }, floor, sun, ONE_SET);
    expect(yMirror.ok).toBe(false);
    expect(yMirror.detail).toContain('y-mirror');
    expect(yMirror.detail).not.toContain('upwind');
    expect(yMirror.detail).not.toContain('x-mirror');
    const xMirror = directionalShadowVerdict({ S: at(1), U: at(1), Rx: at(0), Ry: at(1) }, floor, sun, ONE_SET);
    expect(xMirror.ok).toBe(false);
    expect(xMirror.detail).toContain('x-mirror');
    expect(xMirror.detail).not.toContain('upwind');
    expect(xMirror.detail).not.toContain('y-mirror');
  });

  it('shadowLengthVerdict never formats a sub-8 density (e.g. 7.99994) as "8.000 ... below the window (8 and up)" (5d)', () => {
    const profile = [at(0), at(0), at(0), at(0.5), at(1)];
    const v = shadowLengthVerdict(profile, at(1), sun, 7.99994);
    expect(v.detail).toContain('below the window');
    expect(v.detail).not.toContain('8.000 texels per world unit');
    expect(v.detail).toContain('7.99994 texels per world unit');
  });

  it('directionalShadowVerdict: no SDF set means the grouping does not count the sun as shadowed', () => {
    // Even with the pixels right: the counts are a condition of their own.
    const shadowed = { S: at(0), U: at(1), Rx: at(1), Ry: at(1) };
    const noSet = directionalShadowVerdict(shadowed, floor, sun, { groups: 1, sdfSets: 0 });
    expect(noSet.ok).toBe(false);
    expect(noSet.detail).toContain('does not count the directional light as shadowed');
    const split = directionalShadowVerdict(shadowed, floor, sun, { groups: 2, sdfSets: 2 });
    expect(split.ok).toBe(false);
    expect(split.detail).toContain('2 groups, 2 SDF sets (expected 1 and 1)');
  });
});

describe('shadowLengthVerdict', () => {
  it('shadowLengthVerdict: dark at the caster, half faded 5.25 past it, lit past the range, never darker farther away', () => {
    // The march model (march-model.test.mjs, check 2) and the M2's read (step 6).
    for (const f of [[0, 0, 0, 0.503, 1], [0, 0, 0, 0.508, 1]]) {
      const v = shadowLengthVerdict(f.map(at), lit, sun);
      expect(v.ok, v.detail).toBe(true);
      expect(v.detail).toContain('range 6');
      expect(v.detail).toContain(`the sun's share 5.25 past the caster ${f[3].toFixed(3)}`);
    }
  });

  it('shadowLengthVerdict passes correct code on coarse canvases, where the share 5.25 past the caster drifts with the texels', () => {
    // Review of Task 9fix (Important 1): the march model's profiles on the
    // tab's framing (fitView) at 8 to 16 light-buffer texels per unit,
    // against 27 at 1080p: an 800x600 canvas (0.635), then the highest
    // (576x320, 0.709) and the lowest (588x420, 0.448) share on the grid of
    // march-model.test.mjs's 8-16 sweep (heights every 20 px, aspects in
    // tenths). Those are that grid's extremes, not the domain's: over a finer
    // sweep of canvases from 8 texels per unit up the model puts correct code
    // at about 0.44 to 0.72 (0.716 at 565x320, 0.437 at 699x349). With
    // FADE_SHARE at [0.40, 0.60] the first two failed as a shadow shorter
    // than its range.
    for (const f of [[0, 0, 0, 0.635, 1], [0, 0, 0, 0.709, 1], [0, 0, 0, 0.448, 1]]) {
      const v = shadowLengthVerdict(f.map(at), lit, sun);
      expect(v.ok, v.detail).toBe(true);
    }
  });

  it("shadowLengthVerdict fails a range 0.5 off: the march model at 1080p, and nearest the window on the 8-16 sweep's grid", () => {
    // Ranges 5.5 and 6.5 at range 6's points: 0.915 and 0.137 at 1080p;
    // 0.877 (588x420) and 0.300 (576x320), the closest to FADE_SHARE on the
    // grids of march-model.test.mjs's sweeps, both on the 8-16 one (heights
    // every 20 px, aspects in tenths). Those are the grid's: over a finer
    // sweep of canvases from 8 texels per unit up the model puts a range 0.5
    // off at about 0.31 or less, or 0.87 or more (0.306 at 565x320, 0.868 at
    // 699x349).
    for (const share of [0.915, 0.877]) {
      const v = shadowLengthVerdict([0, 0, 0, share, 1].map(at), lit, sun);
      expect(v.ok).toBe(false);
      expect(v.detail).toContain('shorter than its range');
    }
    for (const share of [0.137, 0.3]) {
      const v = shadowLengthVerdict([0, 0, 0, share, 1].map(at), lit, sun);
      expect(v.ok).toBe(false);
      expect(v.detail).toContain('longer than its range');
    }
  });

  it('shadowLengthVerdict fails a shadow half its range long, a hard cut, a fade from the caster, and a shadow twice its range', () => {
    // Review wf_cf354af4-c53 [7], [9]: the first two passed every rule. The
    // profiles are the march model's at a reach of 3 (directionalRay's
    // `* 0.25 * size` mutant) and of 12 (`size` without its 0.5); a hard cut
    // and a linear fade from the caster (SUN_FADE_START 0, not 0.75) by hand.
    const short = shadowLengthVerdict([0, 0, 1, 1, 1].map(at), lit, sun);
    expect(short.ok).toBe(false);
    expect(short.detail).toContain('shorter than its range');
    const hardCut = shadowLengthVerdict([0, 0, 0, 0, 1].map(at), lit, sun);
    expect(hardCut.ok).toBe(false);
    expect(hardCut.detail).toContain('no fade');
    expect(shadowLengthVerdict([0.08, 0.33, 0.67, 0.88, 1].map(at), lit, sun).ok).toBe(false);
    expect(shadowLengthVerdict([0, 0, 0, 0, 0].map(at), lit, sun).ok).toBe(false);
  });

  it('shadowLengthVerdict fails a shadow that never ends, or ends too early', () => {
    expect(shadowLengthVerdict([0, 0, 0, 0, 0].map(at), lit, sun).ok).toBe(false);
    expect(shadowLengthVerdict([1, 1, 1, 1, 1].map(at), lit, sun).ok).toBe(false);
  });

  it('shadowLengthVerdict fails a shadow that gets darker farther from its caster', () => {
    const v = shadowLengthVerdict([0, 0.5, 0.2, 0.8, 1].map(at), lit, sun);
    expect(v.ok).toBe(false);
    expect(v.detail).toContain('darker at 4 than at 2');
  });

  it("shadowLengthVerdict prints the run's light-buffer texels per world unit, and marks a run below 8, the window's validated domain", () => {
    // The march model's texPerUnit at 1080p (27), at 565x320 (8, the domain's
    // edge, inside it) and at 290x580 (4.119, fitView zoomed out).
    const profile = [0, 0, 0, 0.503, 1].map(at);
    const below = "below the window's validated domain";
    const dense = shadowLengthVerdict(profile, lit, sun, 27);
    expect(dense.detail).toContain('light buffer 27.000 texels per world unit');
    expect(dense.detail).not.toContain(below);
    const edge = shadowLengthVerdict(profile, lit, sun, 8);
    expect(edge.detail).toContain('light buffer 8.000 texels per world unit');
    expect(edge.detail).not.toContain(below);
    const coarse = shadowLengthVerdict(profile, lit, sun, 4.119);
    expect(coarse.detail).toContain('light buffer 4.119 texels per world unit');
    expect(coarse.detail).toContain(below);
    // Without the parameter, the detail of before.
    expect(shadowLengthVerdict(profile, lit, sun).detail).not.toContain('texels per world unit');
  });

  it('shadowLengthVerdict: the texels per unit change no verdict, on every profile these tests judge, and only add their part to the detail', () => {
    const profiles = [
      [0, 0, 0, 0.503, 1], [0, 0, 0, 0.508, 1], [0, 0, 0, 0.5, 1], // 1080p, the M2, checkDirectional's fake
      [0, 0, 0, 0.635, 1], [0, 0, 0, 0.709, 1], [0, 0, 0, 0.448, 1], // coarse canvases
      [0, 0, 0, 0.915, 1], [0, 0, 0, 0.877, 1], [0, 0, 0, 0.137, 1], [0, 0, 0, 0.3, 1], // a range 0.5 off
      [0, 0, 1, 1, 1], [0, 0, 0, 0, 1], [0.08, 0.33, 0.67, 0.88, 1], // half the range, a hard cut, a fade from the caster
      [0, 0, 0, 0, 0], [1, 1, 1, 1, 1], [0, 0.5, 0.2, 0.8, 1], // never ends, no shadow, darker farther away
    ];
    for (const f of profiles) {
      const without = shadowLengthVerdict(f.map(at), lit, sun);
      for (const texelsPerUnit of [27, 8, 7.99, 4.119]) {
        const v = shadowLengthVerdict(f.map(at), lit, sun, texelsPerUnit);
        expect(v.ok, `${f.join(', ')} at ${texelsPerUnit} texels per unit`).toBe(without.ok);
        expect(v.detail.replace(/; light buffer [^;]*/, ''), `${f.join(', ')} at ${texelsPerUnit} texels per unit`).toBe(without.detail);
      }
    }
  });
});

describe('edgePopVerdict', () => {
  const ds = Array.from({ length: 34 }, (_, i) => i + 1);
  const meta = { viewWidth: 35.2, zoom: 0.99, canvas: [2400, 1378] as [number, number] };
  /** W_in casts across the whole row, W_out (off screen) nothing, E lit. */
  const rows = () => ({ out: ds.map(() => at(1)), inn: ds.map(() => at(0)), ref: ds.map(() => at(1)), e: at(1) });

  it('edgePopVerdict measures the pop and pins the step-6 edge rule', () => {
    const v = edgePopVerdict(rows(), ds, sun, meta);
    expect(v.ok, v.detail).toBe(true);
    for (const p of v.pop) expect(p).toBeCloseTo(1, 6);
    for (const part of ['max', 'far edge', '% of the width', 'range 100', '2400×1378', '1200×689']) {
      expect(v.detail).toContain(part);
    }
  });

  it('edgePopVerdict fails when the march reads past the SDF, an off-screen caster casts, or the caster in view casts nothing', () => {
    const pastSdf = edgePopVerdict({ ...rows(), e: at(0.2) }, ds, sun, meta);
    expect(pastSdf.ok).toBe(false);
    expect(pastSdf.detail).toContain('past the SDF');
    // Padding (step 8c): W_out's shadow reaches into the view too.
    const offScreen = edgePopVerdict({ ...rows(), out: ds.map(() => at(0)) }, ds, sun, meta);
    expect(offScreen.ok).toBe(false);
    expect(offScreen.detail).toMatch(/off-screen caster already casts .*unexpected sdfOversize/);
    const nothing = edgePopVerdict({ ...rows(), inn: ds.map(() => at(1)) }, ds, sun, meta);
    expect(nothing.ok).toBe(false);
    expect(nothing.detail).toContain('casts nothing');
  });

  it("edgePopVerdict passes correct code on a 4:1 canvas, where W_in's penumbra reaches the open row (the march model's rows)", () => {
    // Review wf_cf354af4-c53 [8]: 3840x960, a view 80 units wide (d = 1 to
    // 79), the sun's 192 steps; march-model.test.mjs pins these values. W_in's
    // penumbra, about 0.02·d wide, reaches the open row 1.5 below it from
    // d = 76, while W_out's row, 4 below, stays lit: compared both ways, the
    // rows differed by 0.033 and 0.043 at d = 78 and 79, and the check failed.
    const wide = Array.from({ length: 79 }, (_, i) => i + 1);
    const refAt: Record<number, number> = { 76: 0.9921, 77: 0.9795, 78: 0.9673, 79: 0.9566 };
    const innAt: Record<number, number> = { 76: 0.0014, 77: 0.0107, 78: 0.0287, 79: 0.055 };
    const v = edgePopVerdict(
      { out: wide.map(() => at(1)), inn: wide.map((d) => at(innAt[d] ?? 0)), ref: wide.map((d) => at(refAt[d] ?? 1)), e: at(1) },
      wide,
      sun,
      { viewWidth: 80, zoom: 1, canvas: [3840, 960] },
    );
    expect(v.ok, v.detail).toBe(true);
  });

  it('edgePopVerdict on a march that reads past the SDF names that defect alone: the open row is no reference then', () => {
    // The march model's rows for that defect (1080p, the sun's 192 steps): E
    // 0.256, the open row 0.931 along the clamped edge, W_out's row lit. The
    // step-8c message about off-screen casters used to ride along.
    const v = edgePopVerdict({ out: ds.map(() => at(1)), inn: ds.map(() => at(0)), ref: ds.map(() => at(0.931)), e: at(0.256) }, ds, sun, meta);
    expect(v.ok).toBe(false);
    expect(v.detail).toContain('past the SDF');
    expect(v.detail).not.toContain('off-screen caster');
  });
});

/** A handle of the fake engine: every builder call chains, `destroy` is recorded. */
interface FakeHandle {
  destroyed: boolean;
  position(): FakeHandle;
  depth(): FakeHandle;
  rotation(): FakeHandle;
  scale(): FakeHandle;
  castsShadow(): FakeHandle;
  receivesLight(): FakeHandle;
  light(): FakeHandle;
  destroy(): void;
}

interface ProbeRequest {
  target: string;
  world: [number, number][];
  layer?: number;
}

/**
 * An engine with the real camera (the sub-scene is placed from its
 * view-projection at 16:9), the given probe and light groups, and handles
 * that record their destruction.
 */
function fakeEngine(
  probe: (request: ProbeRequest) => Promise<{ values: Rgba[] }>,
  groups: unknown,
): { engine: Hyperion; handles: FakeHandle[] } {
  const handles: FakeHandle[] = [];
  const spawn = () => {
    const h: FakeHandle = {
      destroyed: false,
      position: () => h,
      depth: () => h,
      rotation: () => h,
      scale: () => h,
      castsShadow: () => h,
      receivesLight: () => h,
      light: () => h,
      destroy: () => {
        h.destroyed = true;
      },
    };
    handles.push(h);
    return h;
  };
  const cam = new CameraAPI(new Camera());
  cam.setOrthographic((20 * 1280) / 720, 20);
  const engine = { batch: (fn: () => void) => fn(), spawn, cam, lighting: { groups }, debug: { probe } } as unknown as Hyperion;
  return { engine, handles };
}

/**
 * Mode A: the canvas belongs to the render worker, so the main thread has no
 * renderer and `engine.debug.probe` rejects.
 */
function modeAEngine(): { engine: Hyperion; handles: FakeHandle[] } {
  return fakeEngine(() => Promise.reject(new Error('The debug probe needs the main-thread renderer of a dev build')), null);
}

describe('checkDirectional', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('checkDirectional in Mode A: three skips, every handle destroyed, the view restored', async () => {
    vi.stubGlobal('document', { getElementById: () => ({ width: 1280, height: 720 }) });
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0));
    const { engine, handles } = modeAEngine();
    const reporter = createTestReporter();
    const entities: EntityHandle[] = [];
    const restoreView = vi.fn();
    await checkDirectional(engine, reporter, entities, floor, restoreView);
    expect(reporter.results().map(({ name, status }) => [name, status])).toEqual([
      ['Directional shadow', 'skip'],
      ['Directional shadow length', 'skip'],
      ['Directional edge pop (measured)', 'skip'],
    ]);
    // The floor, wall A, the sun, W_out and W_in.
    expect(handles).toHaveLength(5);
    for (const h of handles) {
      expect(h.destroyed).toBe(true);
      expect(entities).toContain(h);
    }
    expect(entities).toHaveLength(5);
    expect(restoreView).toHaveBeenCalledTimes(1);
  });

  it('checkDirectional with a probe: one read of the light buffer per check, at the sub-scene\'s points, three passes', async () => {
    vi.stubGlobal('document', { getElementById: () => ({ width: 1920, height: 1080 }) });
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0));
    // What the CPU model of the march predicts, read by read.
    const answers = [
      () => [at(0), at(1), at(1), at(1)], // S, U, Rx, Ry
      () => [at(0), at(0), at(0), at(0.5), at(1), at(1)], // five points along the short shadow, then U
      (n: number) => [...Array(n).fill(at(1)), ...Array(n).fill(at(0)), ...Array(n).fill(at(1)), at(1)], // out, in, ref, E
    ];
    const requests: ProbeRequest[] = [];
    const probe = async (request: ProbeRequest) => {
      requests.push(request);
      return { values: answers[requests.length - 1]((request.world.length - 1) / 3) };
    };
    const { engine, handles } = fakeEngine(probe, { groups: [{ layers: 1, sdfSet: 0 }], sdfSets: [{ occluderLayers: 1 }], layerToGroup: [0, 0] });
    const reporter = createTestReporter();
    const restoreView = vi.fn();
    await checkDirectional(engine, reporter, [], floor, restoreView);

    expect(reporter.results().map(({ name, status }) => [name, status])).toEqual([
      ['Directional shadow', 'pass'],
      ['Directional shadow length', 'pass'],
      ['Directional edge pop (measured)', 'pass'],
    ]);
    expect(requests.map(({ target, layer }) => [target, layer])).toEqual(Array(3).fill(['light-buffer', 0]));
    const near = (p: [number, number], want: [number, number]) => {
      expect(p[0]).toBeCloseTo(want[0], 3);
      expect(p[1]).toBeCloseTo(want[1], 3);
    };
    // 1: S, U, Rx, Ry around (0, 200), the sun along (cos, sin)(-30 degrees).
    const [c, s] = [2.5 * Math.cos(-Math.PI / 6), 2.5 * Math.sin(-Math.PI / 6)];
    const [S, U, Rx, Ry] = requests[0].world;
    near(S, [c, 200 + s]);
    near(U, [-c, 200 - s]);
    near(Rx, [-c, 200 + s]);
    near(Ry, [c, 200 - s]);
    // 2: 0.5, 2, 4, 5.25 and 7.5 past wall A's far face (0.25 from the centre), then U.
    [0.5, 2, 4, 5.25, 7.5].forEach((d, i) => near(requests[1].world[i], [(c / 2.5) * (0.25 + d), 200 + (s / 2.5) * (0.25 + d)]));
    near(requests[1].world[5], U);
    // 3: the three rows from d = 1 to 35 (the view is 35.56 wide at 16:9), then E.
    const xL = -(20 * 1920) / 1080 / 2;
    const edge = requests[2].world;
    expect(edge).toHaveLength(3 * 35 + 1);
    near(edge[0], [xL + 1, 203]);
    near(edge[34], [xL + 35, 203]);
    near(edge[35], [xL + 1, 208]);
    near(edge[70], [xL + 1, 205.5]);
    near(edge[105], [xL + 1, 206.6]);
    expect(reporter.results()[2].detail).toContain('canvas 1920×1080, light buffer 960×540');
    // The light buffer's 540 rows over the view's 20 units: the march model's 27 at 1080p.
    expect(reporter.results()[1].detail).toContain('light buffer 27.000 texels per world unit');
    expect(reporter.results()[1].detail).not.toContain('below the window');
    expect(handles.every((h) => h.destroyed)).toBe(true);
    expect(restoreView).toHaveBeenCalledTimes(1);

    // Wiring guard (5e): swapping groups and sdfSets length would go undetected if only {1, 1} was tested.
    const answersNoSet = [
      () => [at(1), at(1), at(1), at(1)],
      () => [at(1), at(1), at(1), at(1), at(1), at(1)],
      (n: number) => Array(3 * n + 1).fill(at(1)),
    ];
    let idxNoSet = 0;
    const { engine: engineNoSet } = fakeEngine(
      async (req) => ({ values: answersNoSet[idxNoSet++]((req.world.length - 1) / 3) }),
      { groups: [{ layers: 1, sdfSet: -1 }], sdfSets: [], layerToGroup: [0, 0] },
    );
    const repNoSet = createTestReporter();
    await checkDirectional(engineNoSet, repNoSet, [], floor, vi.fn());
    const dirCheck = repNoSet.results().find((r) => r.name === 'Directional shadow');
    expect(dirCheck?.status).toBe('fail');
    expect(dirCheck?.detail).toContain("no SDF set for the sun's group: deriveLightGroups does not count the directional light as shadowed");
  });

  it("checkDirectional on a 290x580 canvas: 'Directional shadow length' prints 4.119 texels per world unit and marks the run below the window's domain, with the same verdict", async () => {
    // engine.resize(290, 580) makes the view 10 x 20 units at zoom 1; fitView
    // zooms out to 0.284 so that 17.6 units fit on each side, a view 70.4
    // units tall over halfResolution's 290 rows: the march model's 4.119
    // (march-model.test.mjs, below 8 texels per unit).
    vi.stubGlobal('document', { getElementById: () => ({ width: 290, height: 580 }) });
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0));
    const answers = [
      () => [at(0), at(1), at(1), at(1)],
      () => [at(0), at(0), at(0), at(0.5), at(1), at(1)],
      (n: number) => [...Array(n).fill(at(1)), ...Array(n).fill(at(0)), ...Array(n).fill(at(1)), at(1)],
    ];
    let reads = 0;
    const probe = async (request: ProbeRequest) => ({ values: answers[reads++]((request.world.length - 1) / 3) });
    const { engine } = fakeEngine(probe, { groups: [{ layers: 1, sdfSet: 0 }], sdfSets: [{ occluderLayers: 1 }], layerToGroup: [0, 0] });
    engine.cam.setOrthographic(20 * (290 / 580), 20);
    const reporter = createTestReporter();
    await checkDirectional(engine, reporter, [], floor, vi.fn());

    expect(reporter.results().map(({ name, status }) => [name, status])).toEqual([
      ['Directional shadow', 'pass'],
      ['Directional shadow length', 'pass'],
      ['Directional edge pop (measured)', 'pass'],
    ]);
    expect(reporter.results()[1].detail).toContain("light buffer 4.119 texels per world unit, below the window's validated domain");
  });

  it('edgePopVerdict fails on NaN in out[1..], inn[1..], or ref[1..] (L4-2)', () => {
    const cleanRows = {
      e: at(1),
      inn: [at(0), at(1)],
      out: [at(1), at(1)],
      ref: [at(1), at(1)],
    };
    expect(edgePopVerdict(cleanRows, [0, 5], sun, { viewWidth: 35, zoom: 1, canvas: [1920, 1080] }).ok).toBe(true);

    const nanSample: Rgba = [NaN, 1, 1, 1];
    const nanOut = { ...cleanRows, out: [at(1), nanSample] };
    expect(edgePopVerdict(nanOut, [0, 5], sun, { viewWidth: 35, zoom: 1, canvas: [1920, 1080] }).ok).toBe(false);

    const nanRef = { ...cleanRows, ref: [at(1), nanSample] };
    expect(edgePopVerdict(nanRef, [0, 5], sun, { viewWidth: 35, zoom: 1, canvas: [1920, 1080] }).ok).toBe(false);
  });
});
