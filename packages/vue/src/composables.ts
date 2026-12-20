import {
  inject,
  onBeforeUnmount,
  onMounted,
  ref,
  shallowRef,
  watch,
  type InjectionKey,
  type Ref,
  type ShallowRef,
} from 'vue';
import {
  Hyperion,
  type EntityHandle,
  type HookFn,
  type HookPhase,
  type HyperionConfig,
  type HyperionStats,
  type WebGpuUnavailableError,
} from 'hyperion-engine';

export type HyperionCanvasConfig = Omit<HyperionConfig, 'canvas'>;

export interface HyperionVueContext {
  readonly engine: ShallowRef<Hyperion | null>;
  readonly status: Ref<'idle' | 'loading' | 'ready' | 'error'>;
  readonly error: ShallowRef<WebGpuUnavailableError | Error | null>;
}

export const HYPERION_INJECTION_KEY: InjectionKey<HyperionVueContext> = Symbol('hyperion-engine');

export function useHyperionContext(): HyperionVueContext {
  const ctx = inject(HYPERION_INJECTION_KEY);
  if (!ctx) {
    throw new Error('useHyperionContext() must be called inside a <HyperionCanvas> component tree');
  }
  return ctx;
}

export interface UseHyperionOptions extends Omit<HyperionCanvasConfig, 'onError'> {
  autoStart?: boolean;
  onReady?: (engine: Hyperion) => void;
  onError?: (err: WebGpuUnavailableError | Error) => void;
}

export function mountHyperionInVue(
  target: HTMLCanvasElement | HTMLDivElement,
  config: HyperionCanvasConfig,
  callbacks: {
    onLoading?: () => void;
    onReady?: (engine: Hyperion) => void;
    onError?: (err: WebGpuUnavailableError | Error) => void;
    createEngine?: (cfg: HyperionConfig) => Promise<Hyperion>;
    autoStart?: boolean;
  } = {},
): { cancel(): void; promise: Promise<Hyperion | null> } {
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
    canvas = target as HTMLCanvasElement;
  }

  callbacks.onLoading?.();
  const factory = callbacks.createEngine ?? ((cfg: HyperionConfig) => Hyperion.create(cfg));
  const promise = factory({ ...config, canvas }).then(
    (eng) => {
      if (cancelled) {
        eng.destroy();
        return null;
      }
      instance = eng;
      if (callbacks.autoStart !== false) eng.start();
      callbacks.onReady?.(eng);
      return eng;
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

export function useHyperion(
  targetRef: Ref<HTMLCanvasElement | HTMLDivElement | null>,
  options: UseHyperionOptions = {},
): HyperionVueContext {
  const engine = shallowRef<Hyperion | null>(null);
  const status = ref<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const error = shallowRef<WebGpuUnavailableError | Error | null>(null);
  let handle: { cancel(): void } | null = null;

  onMounted(() => {
    const el = targetRef.value;
    if (!el) return;
    const { autoStart, onReady, onError, ...config } = options;
    handle = mountHyperionInVue(el, config, {
      autoStart,
      onLoading: () => {
        status.value = 'loading';
        error.value = null;
      },
      onReady: (eng) => {
        engine.value = eng;
        status.value = 'ready';
        onReady?.(eng);
      },
      onError: (err) => {
        engine.value = null;
        status.value = 'error';
        error.value = err;
        onError?.(err);
      },
    });
  });

  onBeforeUnmount(() => {
    handle?.cancel();
    handle = null;
    engine.value = null;
    status.value = 'idle';
  });

  return { engine, status, error };
}

export function useEntity(
  configure?: (entity: EntityHandle, engine: Hyperion) => void,
): ShallowRef<EntityHandle | null> {
  const { engine } = useHyperionContext();
  const entity = shallowRef<EntityHandle | null>(null);

  watch(
    () => engine.value,
    (eng, _prev, onCleanup) => {
      if (!eng) {
        entity.value = null;
        return;
      }
      const handle = eng.spawn({ mode: '2d' });
      configure?.(handle, eng);
      entity.value = handle;
      onCleanup(() => {
        if (handle.alive) {
          try { handle.destroy(); } catch { /* ignore */ }
        }
        entity.value = null;
      });
    },
    { immediate: true },
  );

  return entity;
}

export function useHyperionHook(phase: HookPhase, fn: HookFn, priority = 0): void {
  const { engine } = useHyperionContext();
  watch(
    () => engine.value,
    (eng, _prev, onCleanup) => {
      if (!eng) return;
      eng.addHook(phase, fn, priority);
      onCleanup(() => {
        try { eng.removeHook(phase, fn); } catch { /* ignore */ }
      });
    },
    { immediate: true },
  );
}

export function useSelection(explicitEngine?: ShallowRef<Hyperion | null>): Ref<readonly number[]> {
  const source = explicitEngine ?? useHyperionContext().engine;
  const selected = ref<readonly number[]>([]);
  watch(
    () => source.value,
    (eng, _prev, onCleanup) => {
      const sel = eng?.selection;
      if (!sel) {
        selected.value = [];
        return;
      }
      selected.value = Array.from(sel.selectedIds);
      const unsub = sel.onChange((ev) => {
        selected.value = ev.selected;
      });
      onCleanup(unsub);
    },
    { immediate: true },
  );
  return selected;
}

export function useHyperionStats(intervalMs = 250, explicitEngine?: ShallowRef<Hyperion | null>): ShallowRef<HyperionStats | null> {
  const source = explicitEngine ?? useHyperionContext().engine;
  const stats = shallowRef<HyperionStats | null>(null);
  watch(
    () => source.value,
    (eng, _prev, onCleanup) => {
      if (!eng) {
        stats.value = null;
        return;
      }
      stats.value = eng.stats;
      const id = setInterval(() => {
        stats.value = eng.stats;
      }, Math.max(50, intervalMs));
      onCleanup(() => clearInterval(id));
    },
    { immediate: true },
  );
  return stats;
}
