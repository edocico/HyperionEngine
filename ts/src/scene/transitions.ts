import type { Hyperion } from '../hyperion';
import type { EntityHandle } from '../entity-handle';
import type { SceneTransition } from './types';

function defaultDelay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/** Instant scene swap with zero delay or overlay. */
export function instantTransition(): SceneTransition {
  return { mode: 'sequential' };
}

export interface FadeTransitionOptions {
  /** Total duration of ONE half (out or in) in milliseconds. Default: `250`. */
  readonly durationMs?: number;
  /** Fade color in `[r, g, b]` linear/sRGB 0..1. Default: black `[0, 0, 0]`. */
  readonly color?: readonly [number, number, number];
  /** Number of discrete interpolation steps per half. Default: `8`. */
  readonly steps?: number;
  /** Spawn a GPU quad overlay covering the viewport when `engine.hasRenderer`. Default: `true`. */
  readonly overlay?: boolean;
  /** Optional callback receiving fade opacity `[0..1]` for UI/DOM overlays. */
  readonly onAlpha?: (alpha: number) => void;
  /** Injectable delay function for deterministic tests. */
  readonly delay?: (ms: number) => Promise<void>;
}

/**
 * Fade-to-color transition using a temporary viewport-covering quad (when
 * rendering is available) and/or an `onAlpha(a)` callback. Guarantees cleanup
 * of the overlay quad even if scene teardown or setup throws.
 */
export function createFadeTransition(opts?: FadeTransitionOptions): SceneTransition {
  const durationMs = Math.max(0, opts?.durationMs ?? 250);
  const steps = Math.max(1, Math.floor(opts?.steps ?? 8));
  const color = opts?.color ?? [0, 0, 0];
  const useOverlay = opts?.overlay !== false;
  const delay = opts?.delay ?? defaultDelay;
  const stepMs = durationMs / steps;
  let overlayEntity: EntityHandle | null = null;

  const ensureOverlay = (engine: Hyperion): EntityHandle | null => {
    if (!useOverlay || !engine.hasRenderer) return null;
    if (overlayEntity && overlayEntity.alive) return overlayEntity;
    const w = Math.max(100, engine.cam.width * 4);
    const h = Math.max(100, engine.cam.height * 4);
    overlayEntity = engine.spawn({ mode: '2d' })
      .position(engine.cam.x, engine.cam.y)
      .scale(w, h)
      .depth(-0.9)
      .transparent()
      .tint(color[0], color[1], color[2], 1)
      .alpha(0);
    return overlayEntity;
  };

  const destroyOverlay = (): void => {
    if (overlayEntity && overlayEntity.alive) {
      overlayEntity.destroy();
    }
    overlayEntity = null;
  };

  return {
    mode: 'sequential',
    async out(engine) {
      const quad = ensureOverlay(engine);
      for (let i = 1; i <= steps; i++) {
        const a = i / steps;
        if (quad && quad.alive) quad.alpha(a);
        opts?.onAlpha?.(a);
        if (stepMs > 0) await delay(stepMs);
      }
    },
    async in(engine) {
      const quad = ensureOverlay(engine);
      try {
        for (let i = 1; i <= steps; i++) {
          const a = 1 - i / steps;
          if (quad && quad.alive) quad.alpha(a);
          opts?.onAlpha?.(a);
          if (stepMs > 0 && i < steps) await delay(stepMs);
        }
      } finally {
        destroyOverlay();
      }
    },
  };
}

export interface CrossfadeTransitionOptions {
  /** Total crossfade duration in milliseconds. Default: `300`. */
  readonly durationMs?: number;
  /** Number of interpolation steps. Default: `8`. */
  readonly steps?: number;
  /** Receives normalized weights `(fromWeight, toWeight)` summing to `1`. */
  readonly onWeight?: (fromWeight: number, toWeight: number) => void;
  /** Injectable delay function for deterministic tests. */
  readonly delay?: (ms: number) => Promise<void>;
}

/**
 * Crossfade transition keeping both outgoing and incoming scenes alive while
 * interpolating weights from `(1, 0)` to `(0, 1)`.
 */
export function createCrossfadeTransition(opts?: CrossfadeTransitionOptions): SceneTransition {
  const durationMs = Math.max(0, opts?.durationMs ?? 300);
  const steps = Math.max(1, Math.floor(opts?.steps ?? 8));
  const delay = opts?.delay ?? defaultDelay;
  const stepMs = durationMs / steps;

  return {
    mode: 'crossfade',
    async crossfade() {
      for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        opts?.onWeight?.(1 - t, t);
        if (stepMs > 0 && i < steps) await delay(stepMs);
      }
    },
  };
}
