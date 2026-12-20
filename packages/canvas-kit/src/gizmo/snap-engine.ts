export interface SnapBounds {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

export interface SnapTarget {
  readonly id: number;
  readonly bounds: SnapBounds;
}

export interface SmartGuideLine {
  readonly axis: 'x' | 'y';
  readonly kind: 'edge' | 'center' | 'spacing' | 'grid';
  /** Coordinate on the guide axis (`x` for vertical line, `y` for horizontal line). */
  readonly position: number;
  readonly start: number;
  readonly end: number;
  readonly label?: string;
}

export interface SmartSnapOptions {
  toleranceWorld: number;
  gridStep?: number;
  snapToGrid?: boolean;
  snapToObjects?: boolean;
  detectSpacing?: boolean;
}

export interface SmartSnapResult {
  readonly dx: number;
  readonly dy: number;
  readonly snappedX: boolean;
  readonly snappedY: boolean;
  readonly guides: readonly SmartGuideLine[];
}

export function snapValueToGrid(value: number, step: number, threshold = step * 0.5): number {
  if (!Number.isFinite(step) || step <= 0) return value;
  const snapped = Math.round(value / step) * step;
  return Math.abs(snapped - value) <= threshold ? snapped : value;
}

export function snapAngle(radians: number, stepDeg = 15): number {
  if (!Number.isFinite(stepDeg) || stepDeg <= 0) return radians;
  const stepRad = (stepDeg * Math.PI) / 180;
  return Math.round(radians / stepRad) * stepRad;
}

export function computeSmartGuides(
  moving: SnapBounds,
  targets: readonly SnapTarget[],
  options: SmartSnapOptions,
): SmartSnapResult {
  const tol = Math.max(1e-5, options.toleranceWorld);
  const snapToObjects = options.snapToObjects !== false;
  const snapToGrid = Boolean(options.snapToGrid && options.gridStep && options.gridStep > 0);
  const detectSpacing = options.detectSpacing !== false;
  const guides: SmartGuideLine[] = [];

  let bestDx = 0;
  let bestDistX = tol + 1e-9;
  let bestGuideX: SmartGuideLine | null = null;

  let bestDy = 0;
  let bestDistY = tol + 1e-9;
  let bestGuideY: SmartGuideLine | null = null;

  const mCx = (moving.minX + moving.maxX) * 0.5;
  const mCy = (moving.minY + moving.maxY) * 0.5;
  const mXPoints: Array<[number, 'edge' | 'center']> = [
    [moving.minX, 'edge'],
    [mCx, 'center'],
    [moving.maxX, 'edge'],
  ];
  const mYPoints: Array<[number, 'edge' | 'center']> = [
    [moving.minY, 'edge'],
    [mCy, 'center'],
    [moving.maxY, 'edge'],
  ];

  if (snapToObjects) {
    for (const target of targets) {
      const tb = target.bounds;
      const tCx = (tb.minX + tb.maxX) * 0.5;
      const tCy = (tb.minY + tb.maxY) * 0.5;
      const tXPoints = [tb.minX, tCx, tb.maxX];
      const tYPoints = [tb.minY, tCy, tb.maxY];

      for (const [mp, kind] of mXPoints) {
        for (const tp of tXPoints) {
          const d = tp - mp;
          const ad = Math.abs(d);
          if (ad < bestDistX) {
            bestDistX = ad;
            bestDx = d;
            bestGuideX = {
              axis: 'x',
              kind,
              position: tp,
              start: Math.min(moving.minY, tb.minY),
              end: Math.max(moving.maxY, tb.maxY),
            };
          }
        }
      }

      for (const [mp, kind] of mYPoints) {
        for (const tp of tYPoints) {
          const d = tp - mp;
          const ad = Math.abs(d);
          if (ad < bestDistY) {
            bestDistY = ad;
            bestDy = d;
            bestGuideY = {
              axis: 'y',
              kind,
              position: tp,
              start: Math.min(moving.minX, tb.minX),
              end: Math.max(moving.maxX, tb.maxX),
            };
          }
        }
      }
    }

    if (detectSpacing && targets.length >= 2) {
      const sortedX = [...targets].sort((a, b) => a.bounds.minX - b.bounds.minX);
      for (let i = 0; i < sortedX.length - 1; i++) {
        const a = sortedX[i].bounds;
        const b = sortedX[i + 1].bounds;
        const gap = b.minX - a.maxX;
        if (gap <= 1e-4) continue;
        // Candidate 1: moving sits to the left of `a` with same gap
        const desiredMaxLeft = a.minX - gap;
        const dLeft = desiredMaxLeft - moving.maxX;
        if (Math.abs(dLeft) < bestDistX) {
          bestDistX = Math.abs(dLeft);
          bestDx = dLeft;
          bestGuideX = {
            axis: 'x',
            kind: 'spacing',
            position: desiredMaxLeft + gap * 0.5,
            start: Math.min(moving.minY, a.minY, b.minY),
            end: Math.max(moving.maxY, a.maxY, b.maxY),
            label: gap.toFixed(2),
          };
        }
        // Candidate 2: moving sits to the right of `b` with same gap
        const desiredMinRight = b.maxX + gap;
        const dRight = desiredMinRight - moving.minX;
        if (Math.abs(dRight) < bestDistX) {
          bestDistX = Math.abs(dRight);
          bestDx = dRight;
          bestGuideX = {
            axis: 'x',
            kind: 'spacing',
            position: b.maxX + gap * 0.5,
            start: Math.min(moving.minY, a.minY, b.minY),
            end: Math.max(moving.maxY, a.maxY, b.maxY),
            label: gap.toFixed(2),
          };
        }
      }

      const sortedY = [...targets].sort((a, b) => a.bounds.minY - b.bounds.minY);
      for (let i = 0; i < sortedY.length - 1; i++) {
        const a = sortedY[i].bounds;
        const b = sortedY[i + 1].bounds;
        const gap = b.minY - a.maxY;
        if (gap <= 1e-4) continue;
        const desiredMaxBot = a.minY - gap;
        const dBot = desiredMaxBot - moving.maxY;
        if (Math.abs(dBot) < bestDistY) {
          bestDistY = Math.abs(dBot);
          bestDy = dBot;
          bestGuideY = {
            axis: 'y',
            kind: 'spacing',
            position: desiredMaxBot + gap * 0.5,
            start: Math.min(moving.minX, a.minX, b.minX),
            end: Math.max(moving.maxX, a.maxX, b.maxX),
            label: gap.toFixed(2),
          };
        }
        const desiredMinTop = b.maxY + gap;
        const dTop = desiredMinTop - moving.minY;
        if (Math.abs(dTop) < bestDistY) {
          bestDistY = Math.abs(dTop);
          bestDy = dTop;
          bestGuideY = {
            axis: 'y',
            kind: 'spacing',
            position: b.maxY + gap * 0.5,
            start: Math.min(moving.minX, a.minX, b.minX),
            end: Math.max(moving.maxX, a.maxX, b.maxX),
            label: gap.toFixed(2),
          };
        }
      }
    }
  }

  let snappedX = bestGuideX !== null;
  let snappedY = bestGuideY !== null;

  if (!snappedX && snapToGrid && options.gridStep) {
    const snapped = snapValueToGrid(mCx, options.gridStep, tol);
    if (snapped !== mCx) {
      bestDx = snapped - mCx;
      snappedX = true;
    }
  }
  if (!snappedY && snapToGrid && options.gridStep) {
    const snapped = snapValueToGrid(mCy, options.gridStep, tol);
    if (snapped !== mCy) {
      bestDy = snapped - mCy;
      snappedY = true;
    }
  }

  if (bestGuideX) guides.push(bestGuideX);
  if (bestGuideY) guides.push(bestGuideY);

  return { dx: bestDx, dy: bestDy, snappedX, snappedY, guides };
}
