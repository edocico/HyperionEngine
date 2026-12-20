import { Hyperion, type HyperionConfig, type HyperionStats, type WebGpuUnavailableError } from 'hyperion-engine';

export type Unsubscriber = () => void;
export type Subscriber<T> = (value: T) => void;

export interface ReadableStore<T> {
  subscribe(run: Subscriber<T>): Unsubscriber;
}

export interface HyperionStoreState {
  readonly engine: Hyperion | null;
  readonly status: 'idle' | 'loading' | 'ready' | 'error';
  readonly error: WebGpuUnavailableError | Error | null;
  readonly mode: string | null;
}

export interface HyperionStore extends ReadableStore<HyperionStoreState> {
  mount(canvas: HTMLCanvasElement, config?: Omit<HyperionConfig, 'canvas'>): Promise<Hyperion | null>;
  destroy(): void;
  getEngine(): Hyperion | null;
}

function createReadable<T>(initial: T): {
  store: ReadableStore<T>;
  set: (next: T) => void;
  get: () => T;
} {
  let value = initial;
  const subs = new Set<Subscriber<T>>();
  return {
    store: {
      subscribe(run) {
        subs.add(run);
        run(value);
        return () => {
          subs.delete(run);
        };
      },
    },
    set(next) {
      value = next;
      for (const s of subs) s(value);
    },
    get: () => value,
  };
}

export function createHyperionStore(
  createEngine: (cfg: HyperionConfig) => Promise<Hyperion> = (cfg) => Hyperion.create(cfg),
): HyperionStore {
  const { store, set, get } = createReadable<HyperionStoreState>({
    engine: null,
    status: 'idle',
    error: null,
    mode: null,
  });
  let gen = 0;

  return {
    subscribe: store.subscribe,
    getEngine: () => get().engine,
    async mount(canvas, config = {}) {
      const myGen = ++gen;
      const prev = get().engine;
      if (prev) {
        prev.destroy();
      }
      set({ engine: null, status: 'loading', error: null, mode: null });
      try {
        const eng = await createEngine({ ...config, canvas });
        if (myGen !== gen) {
          eng.destroy();
          return null;
        }
        set({ engine: eng, status: 'ready', error: null, mode: eng.mode });
        return eng;
      } catch (err) {
        if (myGen !== gen) return null;
        const normalized = err instanceof Error ? err : new Error(String(err));
        set({ engine: null, status: 'error', error: normalized as WebGpuUnavailableError | Error, mode: null });
        return null;
      }
    },
    destroy() {
      gen += 1;
      const eng = get().engine;
      if (eng) eng.destroy();
      set({ engine: null, status: 'idle', error: null, mode: null });
    },
  };
}

export function createSelectionStore(engine: Hyperion | null): ReadableStore<readonly number[]> {
  return {
    subscribe(run) {
      const sel = engine?.selection;
      if (!sel) {
        run([]);
        return () => {};
      }
      run(Array.from(sel.selectedIds));
      return sel.onChange((ev) => run(ev.selected));
    },
  };
}

export function createStatsStore(engine: Hyperion | null, intervalMs = 250): ReadableStore<HyperionStats | null> {
  return {
    subscribe(run) {
      if (!engine) {
        run(null);
        return () => {};
      }
      run(engine.stats);
      const id = setInterval(() => run(engine.stats), Math.max(50, intervalMs));
      return () => clearInterval(id);
    },
  };
}
