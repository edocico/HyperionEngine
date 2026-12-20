import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { EntityHandle, HookFn, HookPhase, Hyperion, HyperionStats } from 'hyperion-engine';
import { useHyperionContext } from './context';

/** Spawns an entity inside the active `Hyperion` engine and destroys it on unmount. */
export function useEntity(
  configure?: (entity: EntityHandle, engine: Hyperion) => void,
  deps: readonly unknown[] = [],
): EntityHandle | null {
  const { engine } = useHyperionContext();
  const [entity, setEntity] = useState<EntityHandle | null>(null);
  const configureRef = useRef(configure);
  configureRef.current = configure;

  useEffect(() => {
    if (!engine) {
      setEntity(null);
      return;
    }
    const handle = engine.spawn({ mode: '2d' });
    configureRef.current?.(handle, engine);
    setEntity(handle);
    return () => {
      if (handle.alive) {
        try { handle.destroy(); } catch { /* ignore if engine destroyed */ }
      }
      setEntity(null);
    };
  }, [engine, ...deps]);

  return entity;
}

/** Registers a game-loop hook (`preTick` / `postTick` / `frameEnd`) with automatic cleanup. */
export function useHyperionHook(phase: HookPhase, fn: HookFn, priority = 0): void {
  const { engine } = useHyperionContext();
  const fnRef = useRef(fn);
  fnRef.current = fn;

  useEffect(() => {
    if (!engine) return;
    const wrapper: HookFn = (dt) => fnRef.current(dt);
    engine.addHook(phase, wrapper, priority);
    return () => {
      try { engine.removeHook(phase, wrapper); } catch { /* ignore */ }
    };
  }, [engine, phase, priority]);
}

const EMPTY_SELECTION: readonly number[] = Object.freeze([]);

/** Subscribes reactively to `engine.selection` via `useSyncExternalStore`. */
export function useSelection(explicitEngine?: Hyperion | null): readonly number[] {
  const ctx = useHyperionContext();
  const engine = explicitEngine !== undefined ? explicitEngine : ctx.engine;
  const cacheRef = useRef<readonly number[]>(EMPTY_SELECTION);

  return useSyncExternalStore(
    (onStoreChange) => {
      const sel = engine?.selection;
      if (!sel) {
        cacheRef.current = EMPTY_SELECTION;
        return () => {};
      }
      cacheRef.current = Array.from(sel.selectedIds);
      return sel.onChange((ev) => {
        cacheRef.current = ev.selected;
        onStoreChange();
      });
    },
    () => cacheRef.current,
    () => EMPTY_SELECTION,
  );
}

/** Polls `engine.stats` on a configurable interval without re-rendering every frame. */
export function useHyperionStats(intervalMs = 250, explicitEngine?: Hyperion | null): HyperionStats | null {
  const ctx = useHyperionContext();
  const engine = explicitEngine !== undefined ? explicitEngine : ctx.engine;
  const [stats, setStats] = useState<HyperionStats | null>(null);

  useEffect(() => {
    if (!engine) {
      setStats(null);
      return;
    }
    setStats(engine.stats);
    const id = setInterval(() => {
      setStats(engine.stats);
    }, Math.max(50, intervalMs));
    return () => clearInterval(id);
  }, [engine, intervalMs]);

  return stats;
}
