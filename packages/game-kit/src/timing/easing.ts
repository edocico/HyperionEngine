/** Easing function mapping normalized time `t ∈ [0, 1]` to eased progress. */
export type EasingFn = (t: number) => number;

const C1 = 1.70158;
const C2 = C1 * 1.525;
const C3 = C1 + 1;
const C4 = (2 * Math.PI) / 3;
const C5 = (2 * Math.PI) / 4.5;

function bounceOut(x: number): number {
  const n1 = 7.5625;
  const d1 = 2.75;
  if (x < 1 / d1) return n1 * x * x;
  if (x < 2 / d1) {
    const t = x - 1.5 / d1;
    return n1 * t * t + 0.75;
  }
  if (x < 2.5 / d1) {
    const t = x - 2.25 / d1;
    return n1 * t * t + 0.9375;
  }
  const t = x - 2.625 / d1;
  return n1 * t * t + 0.984375;
}

/** Standard library of 31 Robert Penner easing functions. */
export const EASINGS = {
  linear: (t: number): number => t,

  quadIn: (t: number): number => t * t,
  quadOut: (t: number): number => 1 - (1 - t) * (1 - t),
  quadInOut: (t: number): number => (t < 0.5 ? 2 * t * t : 1 - ((-2 * t + 2) ** 2) / 2),

  cubicIn: (t: number): number => t * t * t,
  cubicOut: (t: number): number => 1 - (1 - t) ** 3,
  cubicInOut: (t: number): number => (t < 0.5 ? 4 * t * t * t : 1 - ((-2 * t + 2) ** 3) / 2),

  quartIn: (t: number): number => t * t * t * t,
  quartOut: (t: number): number => 1 - (1 - t) ** 4,
  quartInOut: (t: number): number => (t < 0.5 ? 8 * t * t * t * t : 1 - ((-2 * t + 2) ** 4) / 2),

  quintIn: (t: number): number => t * t * t * t * t,
  quintOut: (t: number): number => 1 - (1 - t) ** 5,
  quintInOut: (t: number): number => (t < 0.5 ? 16 * t * t * t * t * t : 1 - ((-2 * t + 2) ** 5) / 2),

  sineIn: (t: number): number => 1 - Math.cos((t * Math.PI) / 2),
  sineOut: (t: number): number => Math.sin((t * Math.PI) / 2),
  sineInOut: (t: number): number => -(Math.cos(Math.PI * t) - 1) / 2,

  expoIn: (t: number): number => (t === 0 ? 0 : Math.pow(2, 10 * t - 10)),
  expoOut: (t: number): number => (t === 1 ? 1 : 1 - Math.pow(2, -10 * t)),
  expoInOut: (t: number): number =>
    t === 0 ? 0 : t === 1 ? 1 : t < 0.5 ? Math.pow(2, 20 * t - 10) / 2 : (2 - Math.pow(2, -20 * t + 10)) / 2,

  circIn: (t: number): number => 1 - Math.sqrt(Math.max(0, 1 - t * t)),
  circOut: (t: number): number => Math.sqrt(Math.max(0, 1 - (t - 1) * (t - 1))),
  circInOut: (t: number): number =>
    t < 0.5
      ? (1 - Math.sqrt(Math.max(0, 1 - (2 * t) ** 2))) / 2
      : (Math.sqrt(Math.max(0, 1 - (-2 * t + 2) ** 2)) + 1) / 2,

  backIn: (t: number): number => C3 * t * t * t - C1 * t * t,
  backOut: (t: number): number => 1 + C3 * (t - 1) ** 3 + C1 * (t - 1) ** 2,
  backInOut: (t: number): number =>
    t < 0.5
      ? (((2 * t) ** 2) * ((C2 + 1) * 2 * t - C2)) / 2
      : (((2 * t - 2) ** 2) * ((C2 + 1) * (t * 2 - 2) + C2) + 2) / 2,

  elasticIn: (t: number): number =>
    t === 0 ? 0 : t === 1 ? 1 : -Math.pow(2, 10 * t - 10) * Math.sin((t * 10 - 10.75) * C4),
  elasticOut: (t: number): number =>
    t === 0 ? 0 : t === 1 ? 1 : Math.pow(2, -10 * t) * Math.sin((t * 10 - 0.75) * C4) + 1,
  elasticInOut: (t: number): number =>
    t === 0
      ? 0
      : t === 1
        ? 1
        : t < 0.5
          ? -(Math.pow(2, 20 * t - 10) * Math.sin((20 * t - 11.125) * C5)) / 2
          : (Math.pow(2, -20 * t + 10) * Math.sin((20 * t - 11.125) * C5)) / 2 + 1,

  bounceIn: (t: number): number => 1 - bounceOut(1 - t),
  bounceOut,
  bounceInOut: (t: number): number =>
    t < 0.5 ? (1 - bounceOut(1 - 2 * t)) / 2 : (1 + bounceOut(2 * t - 1)) / 2,
} as const satisfies Record<string, EasingFn>;

export type EasingName = keyof typeof EASINGS;

/** Resolve an easing name or custom function, defaulting to `EASINGS.linear`. */
export function resolveEasing(easing?: EasingName | EasingFn): EasingFn {
  if (!easing) return EASINGS.linear;
  return typeof easing === 'function' ? easing : (EASINGS[easing] ?? EASINGS.linear);
}

/**
 * Create a CSS-style cubic Bézier easing curve `cubicBezier(x1, y1, x2, y2)`
 * solved with Newton-Raphson + bisection fallback.
 */
export function cubicBezier(x1: number, y1: number, x2: number, y2: number): EasingFn {
  const cx = 3 * x1;
  const bx = 3 * (x2 - x1) - cx;
  const ax = 1 - cx - bx;
  const cy = 3 * y1;
  const by = 3 * (y2 - y1) - cy;
  const ay = 1 - cy - by;

  const sampleX = (u: number) => ((ax * u + bx) * u + cx) * u;
  const sampleY = (u: number) => ((ay * u + by) * u + cy) * u;
  const sampleDx = (u: number) => (3 * ax * u + 2 * bx) * u + cx;

  return (t: number): number => {
    if (t <= 0) return 0;
    if (t >= 1) return 1;
    let u = t;
    for (let i = 0; i < 6; i++) {
      const err = sampleX(u) - t;
      if (Math.abs(err) < 1e-6) return sampleY(u);
      const dx = sampleDx(u);
      if (Math.abs(dx) < 1e-6) break;
      u -= err / dx;
    }
    let lo = 0;
    let hi = 1;
    u = t;
    for (let i = 0; i < 16; i++) {
      const x = sampleX(u);
      if (Math.abs(x - t) < 1e-6) break;
      if (x < t) lo = u;
      else hi = u;
      u = (lo + hi) * 0.5;
    }
    return sampleY(u);
  };
}

/** Quantized step easing (`steps` discrete jumps). */
export function step(steps: number, jump: 'start' | 'end' = 'end'): EasingFn {
  const n = Math.max(1, Math.floor(steps));
  return (t: number): number => {
    if (t <= 0) return 0;
    if (t >= 1) return 1;
    return jump === 'start' ? Math.ceil(t * n) / n : Math.floor(t * n) / n;
  };
}

/** Critically/under-damped spring curve normalized to hit `0` at `t=0` and `1` at `t=1`. */
export function spring(stiffness = 180, damping = 12): EasingFn {
  const w0 = Math.sqrt(Math.max(1e-3, stiffness));
  const zeta = damping / (2 * w0);
  const evalRaw = (t: number): number => {
    if (zeta < 1) {
      const wd = w0 * Math.sqrt(1 - zeta * zeta);
      return 1 - Math.exp(-zeta * w0 * t) * (Math.cos(wd * t) + ((zeta * w0) / wd) * Math.sin(wd * t));
    }
    return 1 - Math.exp(-w0 * t) * (1 + w0 * t);
  };
  const end = evalRaw(1);
  return (t: number): number => {
    if (t <= 0) return 0;
    if (t >= 1) return 1;
    return evalRaw(t) / (Math.abs(end) < 1e-6 ? 1 : end);
  };
}
