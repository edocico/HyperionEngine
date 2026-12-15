import { describe, it, expect } from 'vitest';
import { Camera, extractFrustumPlanes, isSphereInFrustum } from '../camera';
import { computeSdfRect, DEFAULT_MAX_TEXTURE_DIM, halfResolution, scaledResolution, widenViewProjection } from './sdf-geometry';

// ---------------------------------------------------------------------------
// Pure f64 CPU reference model of light-accum.wgsl Step 8c maths:
// - `toSdfTexel(uv, rect)`: viewport UV [0, 1] -> padded SDF texels
// - `pointShadow` with true-distance penumbra angle + `exitDistance` clamp
// - `sunShadow` with oversized SDF margin and buffer-sized world->texel reach
// ---------------------------------------------------------------------------

interface RectBox {
  cx: number;
  cy: number;
  hw: number;
  hh: number;
}

function makeTestCamera(w: number, h: number, cx = 0, cy = 0, viewHeight = 20): Camera {
  const aspect = w / h;
  const cam = new Camera();
  cam.setOrthographic(viewHeight * aspect, viewHeight, -1, 1000);
  cam.setPosition(cx, cy, 0);
  return cam;
}

function projectUv(vp: Float32Array, x: number, y: number): [number, number] {
  const cx = vp[0] * x + vp[4] * y + vp[12];
  const cy = vp[1] * x + vp[5] * y + vp[13];
  return [cx * 0.5 + 0.5, 0.5 - cy * 0.5];
}

function toSdfTexel(uv: [number, number], rect: ReturnType<typeof computeSdfRect>): [number, number] {
  return [uv[0] * rect.bufWidth + rect.padX, uv[1] * rect.bufHeight + rect.padY];
}

function exactBoxSdfTexels(
  tx: number,
  ty: number,
  sdfVP: Float32Array,
  sdfW: number,
  sdfH: number,
  boxes: readonly RectBox[],
): number {
  if (boxes.length === 0) return 1e6;
  // Approximate pixel centre in world coords via linear inverse of ortho sdfVP
  const invA = 1 / sdfVP[0];
  const invB = 1 / sdfVP[5];
  const ndcX = (tx / sdfW) * 2 - 1;
  const ndcY = 1 - (ty / sdfH) * 2;
  const wx = (ndcX - sdfVP[12]) * invA;
  const wy = (ndcY - sdfVP[13]) * invB;
  const pxPerUnitX = Math.abs(sdfVP[0]) * 0.5 * sdfW;
  const pxPerUnitY = Math.abs(sdfVP[5]) * 0.5 * sdfH;
  let best = 1e6;
  for (const b of boxes) {
    const dx = Math.abs(wx - b.cx) - b.hw;
    const dy = Math.abs(wy - b.cy) - b.hh;
    const txDx = dx * pxPerUnitX;
    const txDy = dy * pxPerUnitY;
    const out = Math.hypot(Math.max(txDx, 0), Math.max(txDy, 0));
    const inn = Math.min(Math.max(txDx, txDy), 0);
    best = Math.min(best, out + inn);
  }
  return best;
}

function exitDistance(ox: number, oy: number, dx: number, dy: number, w: number, h: number): number {
  const tx = Math.abs(dx) > 1e-6 ? ((dx > 0 ? w : 0) - ox) / dx : 1e30;
  const ty = Math.abs(dy) > 1e-6 ? ((dy > 0 ? h : 0) - oy) / dy : 1e30;
  return Math.min(tx, ty);
}

function cpuShadow(
  ox: number,
  oy: number,
  dx: number,
  dy: number,
  travel: number,
  angle: number,
  fadeReach: number,
  steps: number,
  sdfVP: Float32Array,
  sdfW: number,
  sdfH: number,
  boxes: readonly RectBox[],
  clampSample: boolean,
): number {
  const sampleAt = (px: number, py: number) => {
    const qx = clampSample ? Math.min(Math.max(px, 0.5), sdfW - 0.5) : px;
    const qy = clampSample ? Math.min(Math.max(py, 0.5), sdfH - 0.5) : py;
    return exactBoxSdfTexels(Math.floor(qx) + 0.5, Math.floor(qy) + 0.5, sdfVP, sdfW, sdfH, boxes);
  };
  let t = 0;
  let h = sampleAt(ox, oy);
  let i = 0;
  while (h <= 0 && i < steps) {
    t += Math.max(-h, 1);
    if (t >= travel) return 1;
    h = sampleAt(ox + dx * t, oy + dy * t);
    i++;
  }
  if (h <= 0) return 1;
  const start = t;
  let res = 1;
  t += Math.max(h, 1);
  for (; i < steps; i++) {
    if (t >= travel) break;
    h = sampleAt(ox + dx * t, oy + dy * t);
    if (h <= 0) return fadeReach > 0 ? Math.min(res, 0) : 0;
    const q = h / ((t - start) * angle);
    res = Math.min(res, q);
    t += h;
  }
  if (t < travel) {
    const q = h / ((travel - start) * angle);
    res = Math.min(res, q);
  }
  return Math.min(Math.max(res, 0), 1);
}

describe('computeSdfRect', () => {
  it('keeps SDF equal to halfResolution at sdfOversize = 1.0', () => {
    expect(computeSdfRect(1920, 1080, 1.0)).toEqual({
      bufWidth: 960,
      bufHeight: 540,
      padX: 0,
      padY: 0,
      sdfWidth: 960,
      sdfHeight: 540,
      scaleX: 1,
      scaleY: 1,
      clamped: false,
    });
  });

  it('rounds per-side padding cleanly on 1.1 and 1.2 without IEEE-754 ceil drift', () => {
    // 960 * (1.1 - 1) in IEEE-754 is 96.00000000000009 -> Math.round yields 96 (ceil would give 97).
    expect(computeSdfRect(1920, 1080, 1.1)).toEqual({
      bufWidth: 960,
      bufHeight: 540,
      padX: 96,
      padY: 54,
      sdfWidth: 1152,
      sdfHeight: 648,
      scaleX: 1.2,
      scaleY: 1.2,
      clamped: false,
    });
    expect(computeSdfRect(1920, 1080, 1.2)).toEqual({
      bufWidth: 960,
      bufHeight: 540,
      padX: 192,
      padY: 108,
      sdfWidth: 1344,
      sdfHeight: 756,
      scaleX: 1.4,
      scaleY: 1.4,
      clamped: false,
    });
  });

  it('guarantees at least 1 texel of padding per side whenever oversize > 1 on tiny canvases', () => {
    expect(computeSdfRect(20, 20, 1.001)).toEqual({
      bufWidth: 10,
      bufHeight: 10,
      padX: 1,
      padY: 1,
      sdfWidth: 12,
      sdfHeight: 12,
      scaleX: 1.2,
      scaleY: 1.2,
      clamped: false,
    });
  });

  it('clamps padded dimensions to maxTextureDimension2D and reports clamped = true', () => {
    const r = computeSdfRect(1920, 1080, 10, 4096);
    expect(r.clamped).toBe(true);
    expect(r.sdfWidth).toBeLessThanOrEqual(4096);
    expect(r.sdfHeight).toBeLessThanOrEqual(4096);
    expect((r.sdfWidth - r.bufWidth) % 2).toBe(0);
    expect((r.sdfHeight - r.bufHeight) % 2).toBe(0);
    expect(DEFAULT_MAX_TEXTURE_DIM).toBeGreaterThanOrEqual(8192);
  });

  it('handles odd canvas dimensions and sanitizes non-finite or < 1 oversize', () => {
    expect(computeSdfRect(801, 601, 1.2)).toEqual({
      bufWidth: 400,
      bufHeight: 300,
      padX: 80,
      padY: 60,
      sdfWidth: 560,
      sdfHeight: 420,
      scaleX: 1.4,
      scaleY: 1.4,
      clamped: false,
    });
    for (const bad of [NaN, Infinity, -1, 0.5]) {
      expect(computeSdfRect(800, 600, bad)).toEqual(computeSdfRect(800, 600, 1.0));
    }
    expect(halfResolution(801, 601)).toEqual([400, 300]);
  });
});

describe('widenViewProjection', () => {
  it('returns bit-identical values when scaleX === 1 and scaleY === 1', () => {
    const cam = makeTestCamera(1920, 1080, 12, -5);
    const widened = widenViewProjection(cam.viewProjection, 1, 1);
    expect(Array.from(widened)).toEqual(Array.from(cam.viewProjection));
  });

  it('maps viewport edges exactly to padX and padX + bufWidth across even and odd canvases', () => {
    for (const [w, h] of [[1920, 1080], [801, 601]] as const) {
      const rect = computeSdfRect(w, h, 1.2);
      const cam = makeTestCamera(w, h, -7, 3);
      const sdfVP = widenViewProjection(cam.viewProjection, rect.scaleX, rect.scaleY);
      const xL = -7 - 10 * (w / h);
      const xR = -7 + 10 * (w / h);
      const uvL = projectUv(sdfVP, xL, 3);
      const uvR = projectUv(sdfVP, xR, 3);
      expect(uvL[0] * rect.sdfWidth).toBeCloseTo(rect.padX, 4);
      expect(uvR[0] * rect.sdfWidth).toBeCloseTo(rect.padX + rect.bufWidth, 4);
    }
  });

  it('widens frustum planes to keep off-screen margin occluders while culling distant ones', () => {
    const cam = makeTestCamera(1920, 1080); // view half-width ~ 17.778
    const rect = computeSdfRect(1920, 1080, 1.2); // 1.4x width => half-width ~ 24.889
    const viewportPlanes = extractFrustumPlanes(cam.viewProjection);
    const sdfPlanes = extractFrustumPlanes(widenViewProjection(cam.viewProjection, rect.scaleX, rect.scaleY));

    // At x = -21, radius 0.5: outside viewport (17.778), inside 1.4x margin (24.889)
    expect(isSphereInFrustum(viewportPlanes, -21, 0, 0, 0.5)).toBe(false);
    expect(isSphereInFrustum(sdfPlanes, -21, 0, 0, 0.5)).toBe(true);
    // At x = -30, radius 0.5: outside both
    expect(isSphereInFrustum(sdfPlanes, -30, 0, 0, 0.5)).toBe(false);
  });

  it('cancels scale in line_vs pixel-width math: (sdfVP * v).xy * (canvas * scale) == (vp * v).xy * canvas', () => {
    const [w, h] = [1280, 720];
    const rect = computeSdfRect(w, h, 1.15);
    const cam = makeTestCamera(w, h, 5, -4);
    const sdfVP = widenViewProjection(cam.viewProjection, rect.scaleX, rect.scaleY);
    const vx = 0.6;
    const vy = -0.8;
    const origPxX = (cam.viewProjection[0] * vx + cam.viewProjection[4] * vy) * w;
    const origPxY = (cam.viewProjection[1] * vx + cam.viewProjection[5] * vy) * h;
    const sdfPxX = (sdfVP[0] * vx + sdfVP[4] * vy) * (w * rect.scaleX);
    const sdfPxY = (sdfVP[1] * vx + sdfVP[5] * vy) * (h * rect.scaleY);
    expect(sdfPxX).toBeCloseTo(origPxX, 5);
    expect(sdfPxY).toBeCloseTo(origPxY, 5);
  });
});

describe('CPU reference model for toSdfTexel, pointShadow SDF exit, and sunShadow oversize', () => {
  it('stops pointShadow at exitDistance so off-screen light does not extrude border casters', () => {
    const [w, h] = [1280, 720];
    const rect = computeSdfRect(w, h, 1.0);
    const cam = makeTestCamera(w, h);
    const xL = -10 * (w / h);
    const caster: RectBox = { cx: xL, cy: 3, hw: 0.4, hh: 1.0 }; // overlaps left border at y in [2, 4]
    const light = { x: xL - 6, y: 5, range: 20 };

    const lightUV = projectUv(cam.viewProjection, light.x, light.y);
    const lightTex = toSdfTexel(lightUV, rect);

    // Q_clear = (xL + 1, 1) -> light (xL - 6, 5): ray crosses x = xL at y = 1.57 (below
    // caster y in [2, 4]). Without exitDistance clamping, clamped border reads along x = xL
    // hit y in [2, 4] as y climbs toward 5, falsely darkening Q_clear.
    const qClearUV = projectUv(cam.viewProjection, xL + 1, 1);
    const qClearTex = toSdfTexel(qClearUV, rect);
    const distClear = Math.hypot(lightTex[0] - qClearTex[0], lightTex[1] - qClearTex[1]);
    const dirClear: [number, number] = [(lightTex[0] - qClearTex[0]) / distClear, (lightTex[1] - qClearTex[1]) / distClear];
    const sourceRadius = Math.max(1, (Math.abs(cam.viewProjection[0]) * 0.5 * rect.bufWidth) * light.range * 0.02);
    const angle = Math.min(1 / 8, sourceRadius / distClear);
    const clampedTravel = Math.min(distClear, exitDistance(qClearTex[0], qClearTex[1], dirClear[0], dirClear[1], rect.sdfWidth, rect.sdfHeight));

    const withExit = cpuShadow(qClearTex[0], qClearTex[1], dirClear[0], dirClear[1], clampedTravel, angle, 0, 48, cam.viewProjection, rect.sdfWidth, rect.sdfHeight, [caster], true);
    const withoutExit = cpuShadow(qClearTex[0], qClearTex[1], dirClear[0], dirClear[1], distClear, angle, 0, 48, cam.viewProjection, rect.sdfWidth, rect.sdfHeight, [caster], true);
    expect(withExit).toBeGreaterThan(0.95);
    expect(withoutExit).toBe(0);

    // Q_shadow = (xL + 2, 2.5) is directly behind caster (xL, 3): blocked BEFORE exiting SDF!
    const qShadUV = projectUv(cam.viewProjection, xL + 2, 2.5);
    const qShadTex = toSdfTexel(qShadUV, rect);
    const distShad = Math.hypot(lightTex[0] - qShadTex[0], lightTex[1] - qShadTex[1]);
    const dirShad: [number, number] = [(lightTex[0] - qShadTex[0]) / distShad, (lightTex[1] - qShadTex[1]) / distShad];
    const shadTravel = Math.min(distShad, exitDistance(qShadTex[0], qShadTex[1], dirShad[0], dirShad[1], rect.sdfWidth, rect.sdfHeight));
    const shadVal = cpuShadow(qShadTex[0], qShadTex[1], dirShad[0], dirShad[1], shadTravel, Math.min(1 / 8, sourceRadius / distShad), 0, 48, cam.viewProjection, rect.sdfWidth, rect.sdfHeight, [caster], true);
    expect(shadVal).toBe(0);
  });

  it('catches off-screen sun shadow when sdfOversize = 1.2 and keeps shadow reach equal to bufWidth units', () => {
    const [w, h] = [1280, 720];
    const cam = makeTestCamera(w, h);
    const xL = -10 * (w / h);
    const offscreenWall: RectBox = { cx: xL - 1.5, cy: 0, hw: 0.3, hh: 2.0 };
    const probeUV = projectUv(cam.viewProjection, xL + 2, 0);

    for (const oversize of [1.0, 1.2] as const) {
      const rect = computeSdfRect(w, h, oversize);
      const sdfVP = widenViewProjection(cam.viewProjection, rect.scaleX, rect.scaleY);
      const origin = toSdfTexel(probeUV, rect);
      const reach = 100 * Math.abs(cam.viewProjection[0]) * 0.5 * rect.bufWidth;
      const travel = Math.min(reach, exitDistance(origin[0], origin[1], -1, 0, rect.sdfWidth, rect.sdfHeight));
      const lit = cpuShadow(origin[0], origin[1], -1, 0, travel, 0.02, reach, 192, sdfVP, rect.sdfWidth, rect.sdfHeight, oversize > 1 ? [offscreenWall] : [], true);
      if (oversize === 1.0) {
        expect(lit).toBe(1);
      } else {
        expect(lit).toBe(0);
      }
    }
  });
});

describe('scaledResolution & computeSdfRect bufferScale (R4)', () => {
  it('scales canvas dimensions across valid bufferScale values and clamps to [1, maxTextureDimension2D]', () => {
    expect(scaledResolution(1920, 1080, 0.5)).toEqual([960, 540]);
    expect(scaledResolution(1920, 1080, 1.0)).toEqual([1920, 1080]);
    expect(scaledResolution(1920, 1080, 0.25)).toEqual([480, 270]);
    expect(scaledResolution(1, 1, 0.25)).toEqual([1, 1]);
    expect(scaledResolution(8192, 4096, 1.0, 4096)).toEqual([4096, 4096]);
  });

  it('computeSdfRect honours bufferScale as 5th parameter for buf and sdf dimensions', () => {
    const full = computeSdfRect(1920, 1080, 1.0, DEFAULT_MAX_TEXTURE_DIM, 1.0);
    expect(full.bufWidth).toBe(1920);
    expect(full.bufHeight).toBe(1080);
    expect(full.sdfWidth).toBe(1920);
    expect(full.sdfHeight).toBe(1080);

    const quarter = computeSdfRect(1920, 1080, 1.2, DEFAULT_MAX_TEXTURE_DIM, 0.25);
    expect(quarter.bufWidth).toBe(480);
    expect(quarter.bufHeight).toBe(270);
    // padded = round(480 * 1.4) = 672, padX = 96 -> total 672
    expect(quarter.sdfWidth).toBe(672);
    expect(quarter.sdfHeight).toBe(378);
    expect(quarter.clamped).toBe(false);
  });
});
