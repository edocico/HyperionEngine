// ts/src/demo/probe-checks.ts — pixel checks for the harness, on engine.debug.probe.
//
// Values are what the GPU drew: linear HDR for scene-hdr / light-buffer, the
// displayed 0-1 value for the swapchain. Static colours are checked as
// absolute values with a tolerance, light and shadow as ratios between points
// of ONE read (animated lights move between reads).

import type { Hyperion } from '../hyperion';
import type { ProbeTarget, TransformsProbeResult } from '../render/debug-probe';
import type { TestReporter } from './types';
import type { TransparentSortReadback } from '../render/transparent-sort-probe';

export type Rgba = [number, number, number, number];
export type Probe = (target: ProbeTarget, world: [number, number][], layer?: number) => Promise<Rgba[]>;
/** `engine.debug.readEntityTransforms()`, under the same timeout and skip rule as `Probe`. */
export type ReadTransforms = () => Promise<TransformsProbeResult>;
/** `engine.debug.readTransparentSort()`, under the same timeout and skip rule as `Probe`. */
export type ReadSort = () => Promise<TransparentSortReadback>;

/**
 * A probe is served by the next rendered frame. When none comes (the loop is
 * stuck, or nothing renders) the check fails after this long, instead of
 * hanging the section's setup — and with it every later tab switch.
 */
export const PROBE_TIMEOUT_MS = 3000;

/**
 * Returns the active probe timeout in milliseconds.
 * CI SwiftShader runs may set `globalThis.__hyperionProbeTimeoutMs` (>= `PROBE_TIMEOUT_MS`)
 * so initial LLVM shader JIT stalls do not trip the hardware-tuned 3 s deadline.
 */
export function effectiveProbeTimeoutMs(): number {
  const override = (globalThis as { __hyperionProbeTimeoutMs?: unknown }).__hyperionProbeTimeoutMs;
  if (typeof override === 'number' && Number.isFinite(override) && override >= PROBE_TIMEOUT_MS) {
    return override;
  }
  return PROBE_TIMEOUT_MS;
}

/** Probe rejections that mean "no probe here", not "wrong pixels". */
const UNAVAILABLE = /main-thread renderer|DebugProbe destroyed|TransparentSortProbe destroyed/;

/**
 * What `Hyperion.enableBloom`, `enableOutlines` and `loadTexture` throw without
 * a main-thread renderer (Mode A): an environment limit wherever it surfaces.
 */
const NO_RENDERER = /no renderer available/;

class ProbeUnavailable extends Error {}

/**
 * Runs one pixel check: `check` reads pixels with the given probe (or GPU rows
 * with `readTransforms`, the transparent sort with `readSort`) and returns the
 * verdict. Where the probe does not exist (Mode A, no renderer, a production
 * build) the check is skipped with the reason, never failed. So is a check that
 * reaches for the renderer itself before its first probe (the Bloom check turns
 * the bloom graph on) and gets "no renderer available" from the engine.
 */
export async function pixelCheck(
  reporter: TestReporter,
  name: string,
  engine: Hyperion,
  check: (probe: Probe, readTransforms: ReadTransforms, readSort: ReadSort) => Promise<{ ok: boolean; detail: string }>,
): Promise<void> {
  const debug = engine.debug;
  if (!debug) {
    reporter.skip(name, 'pixel probe unavailable: production build');
    return;
  }
  const guarded = async <T>(request: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutMs = effectiveProbeTimeoutMs();
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no frame served the probe within ${timeoutMs} ms`)), timeoutMs);
    });
    try {
      return await Promise.race([request, timeout]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw UNAVAILABLE.test(msg) ? new ProbeUnavailable(msg) : err;
    } finally {
      clearTimeout(timer);
    }
  };
  const probe: Probe = async (target, world, layer) => (await guarded(debug.probe({ target, world, layer }))).values;
  const readTransforms: ReadTransforms = () => guarded(debug.readEntityTransforms());
  const readSort: ReadSort = () => guarded(debug.readTransparentSort());
  try {
    const { ok, detail } = await check(probe, readTransforms, readSort);
    reporter.check(name, ok, detail);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (err instanceof ProbeUnavailable) reporter.skip(name, `pixel probe unavailable: ${msg}`);
    else if (NO_RENDERER.test(msg)) reporter.skip(name, `no renderer: ${msg}`);
    else reporter.check(name, false, `probe error: ${msg}`);
  }
}

/**
 * Reports check `name` after its test texture `url` failed to load. Only a
 * missing main-thread renderer (Mode A) is an environment limit, a skip; any
 * other error (a missing or undecodable file, a full tier) is a broken build:
 * a failure with the error text.
 */
export function reportTextureLoadFailure(reporter: TestReporter, name: string, url: string, err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err);
  if (NO_RENDERER.test(msg)) reporter.skip(name, `no main-thread renderer: ${msg}`);
  else reporter.check(name, false, `cannot load ${url}: ${msg}`);
}

/** The GPU errors nobody captured on the main-thread device: see {@link gpuErrorWitness}. */
export interface GpuErrorWitness {
  /** Uncaptured errors since the witness was installed. */
  readonly count: number;
  /** Their messages, oldest first (the first 10). */
  readonly messages: readonly string[];
  /** Uninstalls the witness. */
  stop(): void;
}

/**
 * Counts every uncaptured GPU error on the main-thread device (a dropped
 * frame's submit, a tier growth's copy, a texture upload), which reaches its
 * `uncapturederror` event: the probe's error scope covers its own dispatch
 * only, so a dropped frame leaves it answering the last good pixels; a frame
 * the renderer scopes for a transparent-sort readback keeps its errors in
 * that scope. A plugin (`engine.use`, for `gpu.device`) under `name`,
 * replacing one a dead run left; never preventDefault (the console keeps the
 * errors). `null`, nothing installed, without a main-thread renderer (Mode A,
 * headless).
 */
export function gpuErrorWitness(engine: Hyperion, name = 'harness-gpu-error-witness'): GpuErrorWitness | null {
  let count = 0;
  const messages: string[] = [];
  const installed = { device: null as GPUDevice | null };
  const onError = (event: Event): void => {
    count++;
    if (messages.length < 10) messages.push((event as GPUUncapturedErrorEvent).error?.message ?? event.type);
  };
  engine.unuse(name);
  engine.use({
    name,
    version: '1.0.0',
    install(ctx) {
      installed.device = ctx.gpu?.device ?? null;
      installed.device?.addEventListener('uncapturederror', onError);
      return () => installed.device?.removeEventListener('uncapturederror', onError);
    },
  });
  if (!installed.device) {
    const unsubWorker = engine.debug?.onGpuUncapturedError?.((msg) => {
      count++;
      if (messages.length < 10) messages.push(msg);
    });
    if (!unsubWorker) {
      engine.unuse(name);
      return null;
    }
    return {
      get count() { return count; },
      get messages() { return messages; },
      stop: () => {
        unsubWorker();
        engine.unuse(name);
      },
    };
  }
  return {
    get count() { return count; },
    get messages() { return messages; },
    stop: () => engine.unuse(name),
  };
}

/**
 * Logical canvas pixel size `[width, height]`. Reads `engine.viewportSize` first
 * because DOM `canvas.width/height` freeze at their pre-transfer dimensions after
 * `transferControlToOffscreen()` in Mode A.
 */
export function canvasExtent(
  engine: { readonly viewportSize?: readonly [number, number] },
  canvas?: { readonly width?: number; readonly height?: number } | null,
  fallback = 0,
): readonly [number, number] {
  const vp = engine.viewportSize;
  if (vp && vp[0] > 0 && vp[1] > 0) return vp;
  return [canvas?.width ?? fallback, canvas?.height ?? fallback];
}

export function near(value: number, want: number, tolerance: number): boolean {
  return Math.abs(value - want) <= tolerance;
}

/** Rec. 709 luminance, as the tonemappers weigh a colour. */
export function luminance([r, g, b]: Rgba): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Three decimals, for check details. */
export function fmt(values: number[]): string {
  return values.map((v) => v.toFixed(3)).join(', ');
}

/**
 * Centres the camera on (cx, cy) and zooms out — never in — until `halfWidth`
 * world units fit on each side: the scene, and so every probe point, stays in
 * view at any canvas aspect (a narrow window used to push probes off the target).
 */
export function fitView(engine: Hyperion, cx: number, cy: number, halfWidth: number): void {
  engine.cam.position(cx, cy, 0);
  engine.cam.zoom(1);
  const visibleHalfWidth = 1 / engine.cam.viewProjection[0];
  engine.cam.zoom(Math.min(1, visibleHalfWidth / halfWidth));
}

/** The world rectangle an orthographic, unrotated view-projection shows: [xMin, xMax, yMin, yMax]. */
export function viewBounds(vp: Float32Array): [number, number, number, number] {
  return [(-1 - vp[12]) / vp[0], (1 - vp[12]) / vp[0], (-1 - vp[13]) / vp[5], (1 - vp[13]) / vp[5]];
}

/** Waits `n` animation frames: what was just spawned reaches the GPU (Mode B lags one or two). */
export function frames(n: number): Promise<void> {
  return new Promise((resolve) => {
    const step = (left: number) => (left <= 0 ? resolve() : requestAnimationFrame(() => step(left - 1)));
    step(n);
  });
}
