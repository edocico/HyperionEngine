import { describe, it, expect } from 'vitest';
import { validateTemplate } from './types';
import type { PrefabTemplate } from './types';

describe('validateTemplate', () => {
  it('accepts minimal template with root only', () => {
    const t: PrefabTemplate = { root: {} };
    expect(() => validateTemplate(t)).not.toThrow();
  });

  it('accepts template with children', () => {
    const t: PrefabTemplate = {
      root: { position: [0, 0, 0] },
      children: {
        turret: { position: [1, 2, 3], scale: 0.5 },
        shield: { rotation: Math.PI / 4 },
      },
    };
    expect(() => validateTemplate(t)).not.toThrow();
  });

  it('rejects template without root', () => {
    expect(() => validateTemplate({} as PrefabTemplate)).toThrow('must have a root node');
    expect(() => validateTemplate(null as any)).toThrow('must have a root node');
  });

  it('rejects scale array with wrong length', () => {
    const t: PrefabTemplate = { root: { scale: [1, 2, 3, 4] as any } };
    expect(() => validateTemplate(t)).toThrow('root.scale must be a number, [sx, sy] or [sx, sy, sz]');
  });

  it('z is optional: 2-element position, velocity and scale are accepted', () => {
    const t: PrefabTemplate = { root: { position: [1, 2], velocity: [3, 4], scale: [2, 2] } };
    expect(() => validateTemplate(t)).not.toThrow();
    expect(() => validateTemplate({ root: { position: [1] as any } })).toThrow('root.position must be [x, y] or [x, y, z]');
  });

  it('accepts mode 2d and 3d, rejects anything else', () => {
    expect(() => validateTemplate({ mode: '2d', root: {} })).not.toThrow();
    expect(() => validateTemplate({ mode: '3d', root: {} })).not.toThrow();
    expect(() => validateTemplate({ mode: '4d' as never, root: {} })).toThrow(/mode/);
  });

  it('accepts numeric scale (uniform)', () => {
    const t: PrefabTemplate = { root: { scale: 2.5 } };
    expect(() => validateTemplate(t)).not.toThrow();
  });

  it('accepts 3-element scale array', () => {
    const t: PrefabTemplate = { root: { scale: [1, 2, 3] } };
    expect(() => validateTemplate(t)).not.toThrow();
  });

  it('validates recursive children, rejects invalid child names and colliding keys', () => {
    expect(() =>
      validateTemplate({
        root: {
          children: {
            turret: {
              position: [0, 1],
              children: {
                muzzle: { position: [2, 0], depth: 0.5, transparent: true },
              },
            },
          },
        },
      }),
    ).not.toThrow();

    expect(() => validateTemplate({ root: { children: { '': {} } } })).toThrow(/child name/i);
    expect(() => validateTemplate({ root: { children: { 'a.b': {} } } })).toThrow(/child name/i);
    expect(() => validateTemplate({ root: { children: { root: {} } } })).toThrow(/child name/i);

    expect(() =>
      validateTemplate({
        root: { children: { gun: {} } },
        children: { gun: {} },
      }),
    ).toThrow(/duplicate|collid/i);
  });

  it('rejects non-finite numbers, invalid alpha/alphaTest/uvRect/tint/shadows, and bad nested prefab names', () => {
    expect(() => validateTemplate({ root: { position: [NaN, 0] } })).toThrow(/finite/i);
    expect(() => validateTemplate({ root: { velocity: [Infinity, 0] } })).toThrow(/finite/i);
    expect(() => validateTemplate({ root: { scale: -1 } })).not.toThrow(); // mirror scale is legal
    expect(() => validateTemplate({ root: { scale: NaN } })).toThrow(/finite/i);
    expect(() => validateTemplate({ root: { rotation: Infinity } })).toThrow(/finite/i);
    expect(() => validateTemplate({ root: { depth: NaN } })).toThrow(/finite/i);
    expect(() => validateTemplate({ root: { pivot: [0] as any } })).toThrow(/pivot/i);
    expect(() => validateTemplate({ root: { anchor: [0.5, NaN] } })).toThrow(/finite/i);
    expect(() => validateTemplate({ root: { skew: [0, Infinity] } })).toThrow(/finite/i);
    expect(() => validateTemplate({ root: { alpha: 1.5 } })).toThrow(/alpha/i);
    expect(() => validateTemplate({ root: { alphaTest: -0.1 } })).toThrow(/alphaTest/i);
    expect(() => validateTemplate({ root: { uvRect: [0, 0, 1] as any } })).toThrow(/uvRect/i);
    expect(() => validateTemplate({ root: { tint: [1, 1] as any } })).toThrow(/tint/i);
    expect(() => validateTemplate({ root: { shadows: -1 } })).toThrow(/shadows/i);
    expect(() => validateTemplate({ root: { prefab: '' } })).toThrow(/prefab/i);
    expect(() => validateTemplate({ root: { boundingRadius: NaN } })).toThrow(/finite/i);
  });

  it('validates quaternion rotation tuples, light, physics, vector shapes, and joints', () => {
    expect(() =>
      validateTemplate({
        root: {
          rotation: [0, 0, 0, 1],
          light: { type: 'point', color: '#ffcc88', range: 120, energy: 2 },
          rigidBody: { type: 'dynamic', gravityScale: 1, linearDamping: 0.2 },
          collider: { shape: 'box', width: 2, height: 1 },
          roundedRect: { width: 4, height: 2, options: { radii: 0.25 } },
          circle: { radius: 1 },
          ellipse: { rx: 2, ry: 1 },
          arc: { radius: 1, startAngle: 0, sweepAngle: Math.PI },
          sector: { radius: 1, startAngle: 0, sweepAngle: Math.PI / 2 },
          boxShadow: { rectW: 4, rectH: 2, cornerRadius: 0.5, blur: 1, color: [0, 0, 0, 0.5] },
          line: { x0: 0, y0: 0, x1: 1, y1: 1, width: 0.1 },
          bezier: { p0: [0, 0], p1: [1, 2], p2: [2, 0], width: 0.1 },
          children: { arm: { rigidBody: 'dynamic', collider: { shape: 'circle', radius: 0.5 } } },
        },
        joints: [{ from: 'root', to: 'arm', kind: 'revolute', anchorAx: 0, anchorAy: 0.5 }],
      }),
    ).not.toThrow();

    expect(() => validateTemplate({ root: { rotation: [0, 0, 1] as any } })).toThrow(/rotation/i);
    expect(() => validateTemplate({ root: { light: { range: NaN } } })).toThrow(/finite/i);
    expect(() => validateTemplate({ root: { joints: [] } as any })).not.toThrow();
    expect(() =>
      validateTemplate({
        root: {},
        joints: [{ from: 'root', to: 'arm', kind: 'invalid' as any }],
      }),
    ).toThrow(/joint/i);
    expect(() =>
      validateTemplate({
        root: {},
        joints: [{ from: '', to: 'arm', kind: 'fixed' }],
      }),
    ).toThrow(/joint/i);
  });

  it('rejects hierarchies deeper than MAX_PREFAB_DEPTH', () => {
    let node: any = {};
    for (let i = 0; i < 34; i++) {
      node = { children: { c: node } };
    }
    expect(() => validateTemplate({ root: node })).toThrow(/depth/i);
  });
});
