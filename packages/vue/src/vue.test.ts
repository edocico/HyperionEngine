import { describe, it, expect, vi } from 'vitest';

vi.mock('vue', () => ({
  ref: (v: unknown) => ({ value: v }),
  shallowRef: (v: unknown) => ({ value: v }),
  onMounted: vi.fn(),
  onBeforeUnmount: vi.fn(),
  watch: vi.fn(),
  provide: vi.fn(),
  inject: vi.fn(),
  h: vi.fn(),
  defineComponent: (o: unknown) => o,
}));

import { mountHyperionInVue } from './composables';

describe('@hyperion/vue', () => {
  it('cancels pending mount cleanly on unmount without leaking engine', async () => {
    let resolveEngine!: (eng: never) => void;
    const pending = new Promise<never>((r) => { resolveEngine = r; });
    const destroyed = vi.fn();
    const canvas = { tagName: 'CANVAS' } as unknown as HTMLCanvasElement;

    const handle = mountHyperionInVue(canvas, { headless: true }, {
      createEngine: () => pending,
    });
    handle.cancel();
    resolveEngine({ mode: 'B', start: vi.fn(), destroy: destroyed } as never);
    await handle.promise;
    expect(destroyed).toHaveBeenCalledTimes(1);
  });
});
