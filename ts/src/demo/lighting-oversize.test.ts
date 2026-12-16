import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Rgba } from './probe-checks';
import type { Rgb } from './blend-expect';
import {
  oversizeVerdict,
  offscreenPointExitVerdict,
  checkOversize,
  OVERSIZE_CHECK_NAMES,
} from './lighting-oversize';
import { createTestReporter } from './types';
import { DEFAULT_LIGHTING_QUALITY } from '../lighting-api';
import type { Hyperion } from '../hyperion';
import type { EntityHandle } from '../entity-handle';

const FLOOR: Rgb = [0.185, 0.17, 0.295];
const SUN: Rgb = [1, 0.9, 0.7];
const rgba = (rgb: readonly [number, number, number]): Rgba => [rgb[0], rgb[1], rgb[2], 1];
const add = (a: Rgb, b: Rgb): Rgba => [a[0] + b[0], a[1] + b[1], a[2] + b[2], 1];

describe('oversizeVerdict', () => {
  const good = {
    sdfSets1: 0,
    s1: add(FLOOR, SUN),
    o1: add(FLOOR, SUN),
    sdfSets2: 1,
    s2: rgba(FLOOR),
    o2: add(FLOOR, SUN),
  };

  it('passes when default sdfOversize=1.0 ignores the off-screen caster and 1.2 casts a dark shadow at S2 while O2 stays lit', () => {
    const v = oversizeVerdict(good, FLOOR, SUN);
    expect(v.ok, v.detail).toBe(true);
    expect(v.detail).toContain('1.0');
    expect(v.detail).toContain('1.2');
  });

  it('fails if sdfSets at 1.0 is non-zero or S1 is already shadowed', () => {
    const badSet = oversizeVerdict({ ...good, sdfSets1: 1 }, FLOOR, SUN);
    expect(badSet.ok).toBe(false);
    expect(badSet.detail).toContain('sdfOversize=1.0');

    const badShadow = oversizeVerdict({ ...good, s1: rgba(FLOOR) }, FLOOR, SUN);
    expect(badShadow.ok).toBe(false);
    expect(badShadow.detail).toContain('1.0');
  });

  it('fails cleanly on every defect at sdfOversize=1.2: missing sdfSet, missing shadow, or darkened/shifted open point', () => {
    const noSet = oversizeVerdict({ ...good, sdfSets2: 0 }, FLOOR, SUN);
    expect(noSet.ok).toBe(false);
    expect(noSet.detail).toContain('sdfSets=0');

    const noShadow = oversizeVerdict({ ...good, s2: add(FLOOR, SUN) }, FLOOR, SUN);
    expect(noShadow.ok).toBe(false);
    expect(noShadow.detail).toContain('no off-screen shadow');

    const darkOpen = oversizeVerdict({ ...good, o2: rgba(FLOOR) }, FLOOR, SUN);
    expect(darkOpen.ok).toBe(false);
    expect(darkOpen.detail).toContain('open');

    const darkO1 = oversizeVerdict({ ...good, o1: rgba(FLOOR) }, FLOOR, SUN);
    expect(darkO1.ok).toBe(false);
    expect(darkO1.detail).toContain('O1');

    const nearPass = oversizeVerdict({ ...good, s1: [good.s1[0] + 0.039, good.s1[1], good.s1[2], 1] }, FLOOR, SUN);
    expect(nearPass.ok).toBe(true);
    const overTolFail = oversizeVerdict({ ...good, s1: [good.s1[0] + 0.041, good.s1[1], good.s1[2], 1] }, FLOOR, SUN);
    expect(overTolFail.ok).toBe(false);
  });
});

describe('offscreenPointExitVerdict', () => {
  const POINT_LIGHT: Rgb = [0.9, 0.7, 0.4];
  const good = {
    qClear: add(FLOOR, POINT_LIGHT),
    qRef: add(FLOOR, POINT_LIGHT),
    qShadow: rgba(FLOOR),
  };

  it('passes when Q_clear matches symmetric Q_ref while Q_shadow behind the caster stays dark', () => {
    const v = offscreenPointExitVerdict(good, FLOOR);
    expect(v.ok, v.detail).toBe(true);
    expect(v.detail).toContain('clear');
    expect(v.detail).toContain('shadow');
  });

  it('fails if Q_ref is unlit, Q_clear is darkened by border clamping, or Q_shadow fails to shadow', () => {
    const unlit = offscreenPointExitVerdict({ qClear: rgba(FLOOR), qRef: rgba(FLOOR), qShadow: rgba(FLOOR) }, FLOOR);
    expect(unlit.ok).toBe(false);
    expect(unlit.detail).toContain('reached');

    const clamped = offscreenPointExitVerdict({ ...good, qClear: rgba(FLOOR) }, FLOOR);
    expect(clamped.ok).toBe(false);
    expect(clamped.detail).toContain('border');

    const unshadowed = offscreenPointExitVerdict({ ...good, qShadow: add(FLOOR, POINT_LIGHT) }, FLOOR);
    expect(unshadowed.ok).toBe(false);
    expect(unshadowed.detail).toContain('Q_shadow');
  });

  it('rejects non-finite / NaN probe channels rather than silently passing', () => {
    const nanShadow = offscreenPointExitVerdict({ ...good, qShadow: [Number.NaN, 0, 0, 1] }, FLOOR);
    expect(nanShadow.ok).toBe(false);
    expect(nanShadow.detail).toContain('non-finite');

    const nanRef = offscreenPointExitVerdict({ ...good, qRef: [Number.NaN, 0, 0, 1] }, FLOOR);
    expect(nanRef.ok).toBe(false);
    expect(nanRef.detail).toContain('non-finite');

    const nanClear = offscreenPointExitVerdict({ ...good, qClear: [Number.NaN, 0, 0, 1] }, FLOOR);
    expect(nanClear.ok).toBe(false);
    expect(nanClear.detail).toContain('non-finite');
  });
});

describe('checkOversize (end-to-end model)', () => {
  afterEach(() => vi.unstubAllGlobals());

  function fakeEngine(modeA = false, defect: 'none' | 'no-exit' | 'no-oversize' = 'none') {
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0));
    let oversize = DEFAULT_LIGHTING_QUALITY.sdfOversize;
    const setQuality = vi.fn((q: { sdfOversize?: number }) => {
      if (q.sdfOversize !== undefined) oversize = q.sdfOversize;
    });
    const spawned: Array<{ destroyed: boolean; kind: string; opts?: Record<string, unknown> }> = [];
    const spawn = () => {
      const rec = { destroyed: false, kind: 'entity', opts: undefined as Record<string, unknown> | undefined };
      spawned.push(rec);
      const h = {
        position: () => h,
        depth: () => h,
        rotation: () => h,
        scale: () => h,
        receivesLight: () => h,
        castsShadow: () => h,
        light: (o: Record<string, unknown>) => { rec.kind = String(o.type ?? 'entity'); rec.opts = o; return h; },
        destroy: () => { rec.destroyed = true; },
      };
      return h;
    };
    const probe = vi.fn(async (req: { world: [number, number][] }) => {
      // Check 1 calls with 2 points [S, O]; Check 2 calls with 3 points [qClear, qRef, qShadow].
      if (req.world.length === 2) {
        const shadowed = defect !== 'no-oversize' && oversize > 1;
        return { values: [shadowed ? rgba(FLOOR) : add(FLOOR, SUN), add(FLOOR, SUN)] };
      }
      const litPt = add(FLOOR, [0.8, 0.6, 0.3]);
      return {
        values: [
          defect === 'no-exit' ? rgba(FLOOR) : litPt,
          litPt,
          rgba(FLOOR),
        ],
      };
    });
    const vp = new Float32Array([1 / 17.6, 0, 0, 0, 0, 0.1, 0, 0, 0, 0, 1, 0, -200 * (1 / 17.6), 0, 0, 1]);
    const engine = {
      spawn,
      batch: (fn: () => void) => fn(),
      cam: { position: vi.fn(), zoom: vi.fn(), zoomLevel: 1, viewProjection: vp },
      lighting: {
        setQuality,
        get quality() { return { ...DEFAULT_LIGHTING_QUALITY, sdfOversize: oversize }; },
        get groups() {
          const sdfSets = oversize > 1 && defect !== 'no-oversize' ? [{ occluderLayers: 1 }] : [];
          return { groups: [{ layers: 1, sdfSet: sdfSets.length ? 0 : -1 }], sdfSets, layerToGroup: [0, 0] };
        },
      },
      debug: modeA ? {
        probe: async () => { throw new Error('The debug probe needs the main-thread renderer of a dev build'); },
      } : { probe },
    } as unknown as Hyperion;
    return { engine, setQuality, spawned, getOversize: () => oversize };
  }

  it('passes both checks in dev Mode B/C, restores sdfOversize=1.0, and destroys all spawned entities', async () => {
    const { engine, spawned, getOversize } = fakeEngine(false, 'none');
    const reporter = createTestReporter();
    const entities: EntityHandle[] = [];
    const restoreView = vi.fn();
    await checkOversize(engine, reporter, entities, FLOOR, restoreView);
    const results = reporter.results();
    expect(results.map((r) => [r.name, r.status])).toEqual([
      [OVERSIZE_CHECK_NAMES[0], 'pass'],
      [OVERSIZE_CHECK_NAMES[1], 'pass'],
    ]);
    expect(getOversize()).toBe(1);
    expect(restoreView).toHaveBeenCalledTimes(1);
    expect(spawned.every((s) => s.destroyed)).toBe(true);
  });

  it('skips both checks cleanly in Mode A and cleans up', async () => {
    const { engine, spawned, getOversize } = fakeEngine(true);
    const reporter = createTestReporter();
    const restoreView = vi.fn();
    await checkOversize(engine, reporter, [], FLOOR, restoreView);
    const results = reporter.results();
    expect(results.map((r) => [r.name, r.status])).toEqual([
      [OVERSIZE_CHECK_NAMES[0], 'skip'],
      [OVERSIZE_CHECK_NAMES[1], 'skip'],
    ]);
    expect(getOversize()).toBe(1);
    expect(restoreView).toHaveBeenCalledTimes(1);
    expect(spawned.every((s) => s.destroyed)).toBe(true);
  });

  it('fails the exact check named by each injected engine defect', async () => {
    for (const [defect, failing] of [
      ['no-oversize', OVERSIZE_CHECK_NAMES[0]],
      ['no-exit', OVERSIZE_CHECK_NAMES[1]],
    ] as const) {
      const { engine } = fakeEngine(false, defect);
      const reporter = createTestReporter();
      await checkOversize(engine, reporter, [], FLOOR, vi.fn());
      const failed = reporter.results().filter((r) => r.status === 'fail').map((r) => r.name);
      expect(failed).toEqual([failing]);
    }
  });

  it('probes light-buffer and cleans up entities, quality, and view even if probe throws unexpectedly', async () => {
    const { engine, spawned, getOversize } = fakeEngine(false, 'none');
    const calls: Array<{ target: string; layer?: number; count: number }> = [];
    (engine.debug as unknown as { probe: (r: { target: string; layer?: number; world: unknown[] }) => Promise<unknown> }).probe = async (req) => {
      calls.push({ target: req.target, layer: req.layer, count: req.world.length });
      if (calls.length === 2) throw new Error('boom');
      return { values: [add(FLOOR, SUN), add(FLOOR, SUN)] };
    };
    const reporter = createTestReporter();
    const restoreView = vi.fn();
    await checkOversize(engine, reporter, [], FLOOR, restoreView);
    const results = reporter.results();
    expect(results[0].status).toBe('fail');
    expect(results[0].detail).toContain('boom');
    expect(calls[0]).toEqual({ target: 'light-buffer', layer: 0, count: 2 });
    expect(getOversize()).toBe(1);
    expect(restoreView).toHaveBeenCalledTimes(1);
    expect(spawned.every((s) => s.destroyed)).toBe(true);
  });
});
