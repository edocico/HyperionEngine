import { Hyperion, type HyperionConfig, type WebGpuUnavailableError } from 'hyperion-engine';

export type HyperionActionConfig = Omit<HyperionConfig, 'canvas'>;

export interface HyperionActionParams {
  config?: HyperionActionConfig;
  autoStart?: boolean;
  onReady?: (engine: Hyperion) => void;
  onError?: (err: WebGpuUnavailableError | Error) => void;
  onDestroy?: () => void;
  /** Optional custom factory for tests/mocks. */
  createEngine?: (cfg: HyperionConfig) => Promise<Hyperion>;
}

export interface HyperionActionHandle {
  update(next?: HyperionActionParams): void;
  destroy(): void;
}

/**
 * Svelte 4/5 action mounting a `Hyperion` engine on a `<div>` container
 * (creating a managed `<canvas>`) or directly on an `<canvas>` element.
 */
export function hyperionCanvas(
  node: HTMLCanvasElement | HTMLDivElement,
  params: HyperionActionParams = {},
): HyperionActionHandle {
  let current = params;
  let cancelled = false;
  let engine: Hyperion | null = null;
  let createdCanvas: HTMLCanvasElement | null = null;
  let canvas: HTMLCanvasElement;

  const isDiv = typeof HTMLDivElement !== 'undefined' && node instanceof HTMLDivElement
    ? true
    : node.tagName?.toUpperCase() === 'DIV';

  if (isDiv) {
    createdCanvas = document.createElement('canvas');
    createdCanvas.style.width = '100%';
    createdCanvas.style.height = '100%';
    createdCanvas.style.display = 'block';
    const rect = node.getBoundingClientRect?.();
    const dpr = typeof window !== 'undefined' ? (window.devicePixelRatio || 1) : 1;
    createdCanvas.width = Math.max(1, Math.floor((rect?.width || node.clientWidth || 300) * dpr));
    createdCanvas.height = Math.max(1, Math.floor((rect?.height || node.clientHeight || 150) * dpr));
    node.appendChild(createdCanvas);
    canvas = createdCanvas;
  } else {
    canvas = node as HTMLCanvasElement;
  }

  const factory = current.createEngine ?? ((cfg: HyperionConfig) => Hyperion.create(cfg));
  void factory({ ...(current.config ?? {}), canvas }).then(
    (eng) => {
      if (cancelled) {
        eng.destroy();
        return;
      }
      engine = eng;
      if (current.autoStart !== false) {
        eng.start();
      }
      current.onReady?.(eng);
    },
    (err: unknown) => {
      if (cancelled) return;
      const normalized = err instanceof Error ? err : new Error(String(err));
      current.onError?.(normalized as WebGpuUnavailableError | Error);
    },
  );

  return {
    update(next = {}) {
      current = next;
      if (!engine) return;
      if (next.config?.timeScale !== undefined) {
        // Reactive hook point for future mutable config properties.
      }
    },
    destroy() {
      if (cancelled) return;
      cancelled = true;
      if (engine) {
        engine.destroy();
        engine = null;
      }
      if (createdCanvas && createdCanvas.parentNode) {
        createdCanvas.parentNode.removeChild(createdCanvas);
        createdCanvas = null;
      }
      current.onDestroy?.();
    },
  };
}
