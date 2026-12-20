import { describe, it, expect, vi } from 'vitest';

vi.mock('react', () => ({
  createContext: (d: unknown) => ({ Provider: () => null, defaultValue: d }),
  useContext: (c: { defaultValue: unknown }) => c.defaultValue,
  useState: (i: unknown) => [typeof i === 'function' ? (i as () => unknown)() : i, vi.fn()],
  useEffect: vi.fn(),
  useRef: (i: unknown) => ({ current: i }),
  useMemo: (f: () => unknown) => f(),
  useSyncExternalStore: (_sub: unknown, snap: () => unknown) => snap(),
  createElement: vi.fn(),
}));

import { ensureFreshCanvas, mountHyperionStrictSafe } from './use-hyperion';

function makeFakeDom() {
  const children: FakeEl[] = [];
  interface FakeEl {
    tagName: string;
    width: number;
    height: number;
    clientWidth: number;
    clientHeight: number;
    className: string;
    id: string;
    style: Record<string, string>;
    parentNode: FakeEl | null;
    appendChild(child: FakeEl): FakeEl;
    removeChild(child: FakeEl): FakeEl;
    replaceChild(next: FakeEl, prev: FakeEl): FakeEl;
    getBoundingClientRect(): { width: number; height: number };
  }
  const createEl = (tag: string): FakeEl => {
    const el: FakeEl = {
      tagName: tag.toUpperCase(),
      width: 300,
      height: 150,
      clientWidth: 640,
      clientHeight: 360,
      className: '',
      id: '',
      style: {},
      parentNode: null,
      appendChild(c) { c.parentNode = el; children.push(c); return c; },
      removeChild(c) {
        const idx = children.indexOf(c);
        if (idx >= 0) children.splice(idx, 1);
        c.parentNode = null;
        return c;
      },
      replaceChild(next, prev) {
        const idx = children.indexOf(prev);
        if (idx >= 0) children[idx] = next;
        prev.parentNode = null;
        next.parentNode = el;
        return prev;
      },
      getBoundingClientRect: () => ({ width: 640, height: 360 }),
    };
    return el;
  };
  return { createEl, children };
}

describe('@hyperion/react StrictMode lifecycle', () => {
  it('destroys pending engine and removes canvas on StrictMode mount-1 cleanup, keeping mount-2 isolated', async () => {
    const dom = makeFakeDom();
    const prevDoc = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = { createElement: dom.createEl };

    try {
      const container = dom.createEl('div') as unknown as HTMLDivElement;
      const seenCanvases: unknown[] = [];
      const destroyed: string[] = [];
      let resolveFirst!: (eng: never) => void;
      const firstPromise = new Promise<never>((r) => { resolveFirst = r; });

      let call = 0;
      const createEngine = vi.fn((cfg: { canvas: unknown }) => {
        call += 1;
        seenCanvases.push(cfg.canvas);
        if (call === 1) return firstPromise;
        return Promise.resolve({
          mode: 'A',
          start: vi.fn(),
          destroy: () => destroyed.push('eng-2'),
        } as never);
      });

      // StrictMode mount 1
      const m1 = mountHyperionStrictSafe(container, { headless: false }, { createEngine });
      expect(dom.children).toHaveLength(1);
      // StrictMode cleanup 1 BEFORE mount 1 resolves
      m1.cancel();
      expect(dom.children).toHaveLength(0);

      // StrictMode mount 2 gets a brand-new canvas
      const m2 = mountHyperionStrictSafe(container, { headless: false }, { createEngine });
      expect(dom.children).toHaveLength(1);
      expect(seenCanvases[0]).not.toBe(seenCanvases[1]);

      // Resolve mount 1 late -> MUST destroy immediately!
      resolveFirst({
        mode: 'A',
        start: vi.fn(),
        destroy: () => destroyed.push('eng-1'),
      } as never);
      await Promise.all([m1.promise, m2.promise]);
      expect(destroyed).toEqual(['eng-1']);

      m2.cancel();
      expect(destroyed).toEqual(['eng-1', 'eng-2']);
      expect(dom.children).toHaveLength(0);
    } finally {
      (globalThis as { document?: unknown }).document = prevDoc;
    }
  });

  it('clones an already-used direct canvas element on StrictMode remount', async () => {
    const dom = makeFakeDom();
    const prevDoc = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = { createElement: dom.createEl };
    try {
      const parent = dom.createEl('div');
      const rawCanvas = dom.createEl('canvas');
      parent.appendChild(rawCanvas);

      const m1 = mountHyperionStrictSafe(rawCanvas as unknown as HTMLCanvasElement, { headless: false }, {
        createEngine: () => Promise.resolve({ mode: 'B', start: vi.fn(), destroy: vi.fn() } as never),
      });
      await m1.promise;
      m1.cancel();

      const fresh = ensureFreshCanvas(rawCanvas as unknown as HTMLCanvasElement);
      expect(fresh).not.toBe(rawCanvas);
    } finally {
      (globalThis as { document?: unknown }).document = prevDoc;
    }
  });
});
