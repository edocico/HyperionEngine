import { useEffect, useRef, useState, type RefObject } from 'react';
import { Hyperion, type HyperionConfig, type WebGpuUnavailableError } from 'hyperion-engine';
import type { HyperionStatus } from './context';

export type HyperionCanvasConfig = Omit<HyperionConfig, 'canvas'>;

export interface UseHyperionResult {
  readonly engine: Hyperion | null;
  readonly status: HyperionStatus;
  readonly error: WebGpuUnavailableError | Error | null;
  readonly mode: string | null;
}

/**
 * Weakly tracks canvas elements already passed to `Hyperion.create()` in non-headless
 * mode so React 18/19 `<StrictMode>` double-mounts never call
 * `transferControlToOffscreen()` twice on the same element.
 */
const usedCanvases = new WeakSet<HTMLCanvasElement>();

export function ensureFreshCanvas(el: HTMLCanvasElement): HTMLCanvasElement {
  if (!usedCanvases.has(el)) {
    return el;
  }
  const parent = el.parentNode;
  if (!parent || typeof document === 'undefined') {
    return el;
  }
  const clone = document.createElement('canvas');
  clone.width = el.width;
  clone.height = el.height;
  clone.className = el.className;
  if (el.id) clone.id = el.id;
  if (el.style?.cssText) clone.style.cssText = el.style.cssText;
  parent.replaceChild(clone, el);
  return clone;
}

export interface ManagedMountHandle {
  readonly cancel: () => void;
  readonly promise: Promise<Hyperion | null>;
}

export function mountHyperionStrictSafe(
  target: HTMLCanvasElement | HTMLDivElement,
  config: HyperionCanvasConfig,
  callbacks: {
    onLoading?: () => void;
    onReady?: (engine: Hyperion) => void;
    onError?: (err: WebGpuUnavailableError | Error) => void;
    createEngine?: (cfg: HyperionConfig) => Promise<Hyperion>;
    autoStart?: boolean;
  } = {},
): ManagedMountHandle {
  let cancelled = false;
  let instance: Hyperion | null = null;
  let createdCanvas: HTMLCanvasElement | null = null;
  let canvas: HTMLCanvasElement;

  const isDiv = typeof HTMLDivElement !== 'undefined' && target instanceof HTMLDivElement
    ? true
    : target.tagName?.toUpperCase() === 'DIV';

  if (isDiv) {
    createdCanvas = document.createElement('canvas');
    createdCanvas.style.width = '100%';
    createdCanvas.style.height = '100%';
    createdCanvas.style.display = 'block';
    const rect = target.getBoundingClientRect?.();
    const dpr = typeof window !== 'undefined' ? (window.devicePixelRatio || 1) : 1;
    createdCanvas.width = Math.max(1, Math.floor((rect?.width || target.clientWidth || 300) * dpr));
    createdCanvas.height = Math.max(1, Math.floor((rect?.height || target.clientHeight || 150) * dpr));
    target.appendChild(createdCanvas);
    canvas = createdCanvas;
  } else {
    canvas = ensureFreshCanvas(target as HTMLCanvasElement);
  }

  if (!config.headless) {
    usedCanvases.add(canvas);
  }

  callbacks.onLoading?.();
  const factory = callbacks.createEngine ?? ((cfg: HyperionConfig) => Hyperion.create(cfg));
  const promise = factory({ ...config, canvas }).then(
    (engine) => {
      if (cancelled) {
        engine.destroy();
        return null;
      }
      instance = engine;
      if (callbacks.autoStart !== false) {
        engine.start();
      }
      callbacks.onReady?.(engine);
      return engine;
    },
    (err: unknown) => {
      if (cancelled) return null;
      const normalized = err instanceof Error ? err : new Error(String(err));
      callbacks.onError?.(normalized as WebGpuUnavailableError | Error);
      return null;
    },
  );

  return {
    promise,
    cancel() {
      if (cancelled) return;
      cancelled = true;
      if (instance) {
        instance.destroy();
        instance = null;
      }
      if (createdCanvas && createdCanvas.parentNode) {
        createdCanvas.parentNode.removeChild(createdCanvas);
        createdCanvas = null;
      }
    },
  };
}

export interface UseHyperionOptions extends Omit<HyperionCanvasConfig, 'onError'> {
  autoStart?: boolean;
  onReady?: (engine: Hyperion) => void;
  onError?: (err: WebGpuUnavailableError | Error) => void;
}

/**
 * React 18/19 `StrictMode`-safe hook managing a `Hyperion` engine lifecycle on a
 * container `<div>` or `<canvas>` ref.
 */
export function useHyperion(
  targetRef: RefObject<HTMLCanvasElement | HTMLDivElement>,
  options: UseHyperionOptions = {},
): UseHyperionResult {
  const [engine, setEngine] = useState<Hyperion | null>(null);
  const [status, setStatus] = useState<HyperionStatus>('idle');
  const [error, setError] = useState<WebGpuUnavailableError | Error | null>(null);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const key = JSON.stringify({
    headless: Boolean(options.headless),
    preferredMode: options.preferredMode ?? 'auto',
    physics: options.physics ?? false,
    renderMode: options.renderMode ?? 'continuous',
    maxEntities: options.maxEntities,
    msaa: options.msaa,
    alphaMode: options.alphaMode,
  });

  useEffect(() => {
    const target = targetRef.current;
    if (!target) return;
    const latest = optionsRef.current;
    const { autoStart, onReady, onError, ...engineConfig } = latest;
    const handle = mountHyperionStrictSafe(target, engineConfig, {
      autoStart,
      onLoading: () => {
        setStatus('loading');
        setError(null);
      },
      onReady: (eng) => {
        setEngine(eng);
        setStatus('ready');
        onReady?.(eng);
      },
      onError: (err) => {
        setEngine(null);
        setStatus('error');
        setError(err);
        onError?.(err);
      },
    });
    return () => {
      handle.cancel();
      setEngine(null);
      setStatus('idle');
    };
  }, [targetRef, key]);

  return {
    engine,
    status,
    error,
    mode: engine?.mode ?? null,
  };
}
