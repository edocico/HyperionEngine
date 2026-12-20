import { describe, expect, it, vi } from 'vitest';
import {
  EASINGS,
  cubicBezier,
  step,
  spring,
  TweenManager,
  TimerManager,
} from './index';

describe('easings', () => {
  it('all 31 standard easing functions hit f(0)=0 and f(1)=1', () => {
    const keys = Object.keys(EASINGS);
    expect(keys.length).toBeGreaterThanOrEqual(31);
    for (const key of keys) {
      const fn = EASINGS[key as keyof typeof EASINGS];
      expect(fn(0), `${key}(0)`).toBeCloseTo(0, 5);
      expect(fn(1), `${key}(1)`).toBeCloseTo(1, 5);
    }
  });

  it('supports cubicBezier, step, and spring custom curves', () => {
    const bez = cubicBezier(0.42, 0, 0.58, 1);
    expect(bez(0)).toBeCloseTo(0, 5);
    expect(bez(0.5)).toBeCloseTo(0.5, 2);
    expect(bez(1)).toBeCloseTo(1, 5);

    const st = step(4);
    expect(st(0.24)).toBe(0);
    expect(st(0.5)).toBe(0.5);
    expect(st(1)).toBe(1);

    const sp = spring(180, 12);
    expect(sp(0)).toBeCloseTo(0, 5);
    expect(sp(1)).toBeCloseTo(1, 2);
  });
});

describe('TweenManager (zero-alloc SoA pool)', () => {
  it('reuses slots safely with generational handles, supports delay, yoyo, repeat, pause & groups', () => {
    const tm = new TweenManager(4);
    let val = 0;
    let completed = 0;
    const h = tm.to({
      from: 0,
      to: 100,
      duration: 1.0,
      delay: 0.5,
      yoyo: true,
      repeat: 1,
      group: 'ui',
      onUpdate: (v) => { val = v; },
      onComplete: () => { completed++; },
    });

    // Still in delay
    tm.update(0.4);
    expect(val).toBe(0);

    // Pause group 'ui'
    tm.pauseGroup('ui');
    tm.update(2.0);
    expect(val).toBe(0);
    tm.resumeGroup('ui');

    // Finish delay (0.1) + half forward (0.5)
    tm.update(0.6);
    expect(val).toBeCloseTo(50, 3);

    // Finish forward (0.5) + half yoyo reverse (0.5)
    tm.update(1.0);
    expect(val).toBeCloseTo(50, 3);

    // Finish reverse (0.5)
    tm.update(0.6);
    expect(val).toBeCloseTo(0, 3);
    expect(completed).toBe(1);
    expect(tm.isActive(h)).toBe(false);

    // Allocate a new tween reusing slot 0 -> old handle stays inactive!
    const h2 = tm.to({ from: 0, to: 10, duration: 1, onUpdate: () => {} });
    expect(tm.isActive(h)).toBe(false);
    expect(tm.isActive(h2)).toBe(true);
    tm.cancel(h); // must NOT cancel h2
    expect(tm.isActive(h2)).toBe(true);
  });

  it('binds directly to EntityHandle properties and supports sequence/parallel', () => {
    const ent = {
      _x: 0, _y: 0, _a: 1, _r: 0, _sx: 1, _sy: 1,
      position(x?: number, y?: number) {
        if (x === undefined) return [this._x, this._y, 0] as [number, number, number];
        this._x = x; this._y = y!; return this;
      },
      rotation(r?: number) {
        if (r === undefined) return this._r;
        this._r = r; return this;
      },
      scale(sx?: number, sy?: number) {
        if (sx === undefined) return [this._sx, this._sy, 1] as [number, number, number];
        this._sx = sx; this._sy = sy!; return this;
      },
      alpha(a?: number) {
        if (a === undefined) return this._a;
        this._a = a; return this;
      },
    };

    const tm = new TweenManager();
    const order: string[] = [];
    tm.sequence([
      () => tm.toEntity(ent, 'x', 10, 0.5, { onComplete: () => order.push('x') }),
      () => tm.toEntity(ent, 'y', 20, 0.5, { onComplete: () => order.push('y') }),
    ]);

    tm.update(0.6);
    expect(ent._x).toBeCloseTo(10, 3);
    expect(order).toEqual(['x']);
    tm.update(0.6);
    expect(ent._y).toBeCloseTo(20, 3);
    expect(order).toEqual(['x', 'y']);
  });
});

describe('TimerManager (zero-alloc pausable timers)', () => {
  it('supports after, every, finite repeat, groups, timeScale, and cancel inside callback', () => {
    const timers = new TimerManager(8);
    let shots = 0;
    let ticks = 0;

    const h1 = timers.after(1.0, () => { shots++; }, { group: 'fx' });
    const h2 = timers.every(0.5, () => {
      ticks++;
      if (ticks === 2) timers.cancel(h2);
    });

    timers.setGroupTimeScale('fx', 0.5);
    timers.update(0.6);
    expect(shots).toBe(0);
    expect(ticks).toBe(1);
    expect(timers.remaining(h1)).toBeCloseTo(0.7, 3);

    timers.update(1.0);
    expect(ticks).toBe(2);
    expect(timers.isActive(h2)).toBe(false);
    expect(shots).toBe(0); // 0.5 + 0.3 = 0.8 < 1.0

    timers.update(0.5);
    expect(shots).toBe(1);
    expect(timers.activeCount).toBe(0);
  });
});
