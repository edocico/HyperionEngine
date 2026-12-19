import type { GradientStop } from '../types';
import { srgbToLinear, linearToSrgb } from '../color';

export interface Oklab {
  readonly l: number;
  readonly a: number;
  readonly b: number;
}

/** Convert linear sRGB `[0..1]` to perceptual OkLab (Björn Ottosson). */
export function linearSrgbToOklab(r: number, g: number, b: number): Oklab {
  const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
  const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
  const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;
  const l_ = Math.cbrt(Math.max(0, l));
  const m_ = Math.cbrt(Math.max(0, m));
  const s_ = Math.cbrt(Math.max(0, s));
  return {
    l: 0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_,
    a: 1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_,
    b: 0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_,
  };
}

/** Convert OkLab back to clamped linear sRGB `[0..1]`. */
export function oklabToLinearSrgb(L: number, a: number, b: number): [number, number, number] {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.2914855480 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  const r = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const bl = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;
  return [
    Math.min(1, Math.max(0, r)),
    Math.min(1, Math.max(0, g)),
    Math.min(1, Math.max(0, bl)),
  ];
}

/** Convert sRGB `[0..1]` color to OkLab. */
export function srgbToOklab(r: number, g: number, b: number): Oklab {
  return linearSrgbToOklab(srgbToLinear(r), srgbToLinear(g), srgbToLinear(b));
}

/**
 * Pack 24-bit sRGB `[0..1]` into an exact integer float in `[0, 16777215]`.
 * Zero maps cleanly to black; callers distinguish unset vs black via alpha or sentinel.
 */
export function packRgb24(r: number, g: number, b: number): number {
  const ri = Math.round(Math.min(1, Math.max(0, r)) * 255);
  const gi = Math.round(Math.min(1, Math.max(0, g)) * 255);
  const bi = Math.round(Math.min(1, Math.max(0, b)) * 255);
  return (ri << 16) | (gi << 8) | bi;
}

/** Pack two `[0..1]` alpha values into a single exact 16-bit integer float `(a0_u8 << 8) | a1_u8`. */
export function packAlphaPair(a0: number, a1: number): number {
  const i0 = Math.round(Math.min(1, Math.max(0, a0)) * 255);
  const i1 = Math.round(Math.min(1, Math.max(0, a1)) * 255);
  return (i0 << 8) | i1;
}

/**
 * Rasterize arbitrary multi-stop gradients (`>= 1` stops, supports `>= 8` stops)
 * into a `width x 1` RGBA8 `Uint8Array` LUT in either `'linear'` or `'oklab'` space.
 * Output bytes are sRGB-encoded when uploaded with `colorSpace: 'srgb'`.
 */
export function rasterizeGradientLut(
  stops: readonly GradientStop[],
  interpolation: 'linear' | 'oklab' = 'linear',
  width = 256,
  encodeSrgb = true,
): Uint8Array {
  const w = Math.max(2, Math.floor(width));
  const out = new Uint8Array(w * 4);
  if (stops.length === 0) {
    out.fill(255);
    return out;
  }

  const sorted = [...stops]
    .map((s) => ({
      pos: Math.min(1, Math.max(0, s.pos)),
      r: srgbToLinear(s.color[0]),
      g: srgbToLinear(s.color[1]),
      b: srgbToLinear(s.color[2]),
      a: Math.min(1, Math.max(0, s.color[3])),
    }))
    .sort((a, b) => a.pos - b.pos);

  const labStops = interpolation === 'oklab'
    ? sorted.map((s) => ({ ...s, lab: linearSrgbToOklab(s.r, s.g, s.b) }))
    : null;

  for (let i = 0; i < w; i++) {
    const t = i / (w - 1);
    let idx = 0;
    while (idx + 1 < sorted.length && t > sorted[idx + 1].pos) idx++;
    const s0 = sorted[idx];
    const s1 = sorted[Math.min(idx + 1, sorted.length - 1)];
    const span = s1.pos - s0.pos;
    const f = span > 1e-6 ? Math.min(1, Math.max(0, (t - s0.pos) / span)) : 0;

    let lr: number;
    let lg: number;
    let lb: number;
    if (labStops) {
      const l0 = labStops[idx].lab;
      const l1 = labStops[Math.min(idx + 1, labStops.length - 1)].lab;
      [lr, lg, lb] = oklabToLinearSrgb(
        l0.l + (l1.l - l0.l) * f,
        l0.a + (l1.a - l0.a) * f,
        l0.b + (l1.b - l0.b) * f,
      );
    } else {
      lr = s0.r + (s1.r - s0.r) * f;
      lg = s0.g + (s1.g - s0.g) * f;
      lb = s0.b + (s1.b - s0.b) * f;
    }
    const a = s0.a + (s1.a - s0.a) * f;

    const rOut = encodeSrgb ? linearToSrgb(lr) : lr;
    const gOut = encodeSrgb ? linearToSrgb(lg) : lg;
    const bOut = encodeSrgb ? linearToSrgb(lb) : lb;
    const off = i * 4;
    out[off] = Math.round(Math.min(1, Math.max(0, rOut)) * 255);
    out[off + 1] = Math.round(Math.min(1, Math.max(0, gOut)) * 255);
    out[off + 2] = Math.round(Math.min(1, Math.max(0, bOut)) * 255);
    out[off + 3] = Math.round(Math.min(1, Math.max(0, a)) * 255);
  }
  return out;
}
