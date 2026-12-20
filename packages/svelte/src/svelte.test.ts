import { describe, it, expect, vi } from 'vitest';
import { hyperionCanvas } from './action';
import { createHyperionStore, createSelectionStore } from './store';

describe('@hyperion/svelte', () => {
  it('mounts and destroys hyperionCanvas action safely even on late async resolution', async () => {
    let resolveEngine!: (eng: never) => void;
    const pending = new Promise<never>((r) => { resolveEngine = r; });
    const destroyed = vi.fn();

    const canvas = { tagName: 'CANVAS' } as unknown as HTMLCanvasElement;
    const action = hyperionCanvas(canvas, {
      createEngine: () => pending,
    });
    action.update({ config: { headless: true } });
    action.destroy();

    resolveEngine({ mode: 'B', start: vi.fn(), destroy: destroyed } as never);
    await pending;
    await Promise.resolve();
    expect(destroyed).toHaveBeenCalledTimes(1);
  });

  it('exposes Svelte-compatible readable stores for engine lifecycle and selection', async () => {
    const destroyed = vi.fn();
    let selCb: ((ev: { selected: number[] }) => void) | null = null;
    const mockEngine = {
      mode: 'C',
      destroy: destroyed,
      selection: {
        selectedIds: [1, 2][Symbol.iterator](),
        onChange(cb: (ev: { selected: number[] }) => void) {
          selCb = cb;
          return () => { selCb = null; };
        },
      },
    };
    const store = createHyperionStore(() => Promise.resolve(mockEngine as never));
    const states: string[] = [];
    const unsub = store.subscribe((s) => states.push(s.status));

    await store.mount({} as HTMLCanvasElement, { headless: true });
    expect(states).toEqual(['idle', 'loading', 'ready']);
    expect(store.getEngine()).toBe(mockEngine);

    const selValues: number[][] = [];
    const unsubSel = createSelectionStore(mockEngine as never).subscribe((v) => selValues.push([...v]));
    selCb!({ selected: [5, 8] });
    expect(selValues).toEqual([[1, 2], [5, 8]]);

    unsubSel();
    store.destroy();
    expect(destroyed).toHaveBeenCalledTimes(1);
    unsub();
  });
});
