import { describe, expect, it, vi } from 'vitest';
import { physicsFlag, formatOverlayError } from './physics-flag';
import { startHarness, type HarnessDeps } from '../main';
import { WasmBuildError } from '../wasm-loader';

describe('physicsFlag', () => {
  it('parses ?physics and ?physics=2d as 2d, absent as null, and anything else as invalid', () => {
    expect(physicsFlag('')).toBeNull();
    expect(physicsFlag('?mode=B&bench')).toBeNull();
    expect(physicsFlag('?physics')).toBe('2d');
    expect(physicsFlag('?mode=C&physics=2d')).toBe('2d');
    expect(physicsFlag('?physics=2D')).toBe('2d');
    expect(physicsFlag('?physics=3d')).toEqual({ invalid: '3d' });
    expect(physicsFlag('?physics=rapier')).toEqual({ invalid: 'rapier' });
  });
});

describe('formatOverlayError', () => {
  it('formats WasmBuildError with name, build, reason and npm script', () => {
    const err = new WasmBuildError({
      build: 'physics',
      reason: 'load',
      specifier: '../wasm-physics/hyperion_core.wasm',
      npmScript: 'build:wasm:physics',
    });
    const text = formatOverlayError(err);
    expect(text).toContain('WasmBuildError');
    expect(text).toContain('physics');
    expect(text).toContain('load');
    expect(text).toContain('build:wasm:physics');
  });
});

function fakeHarnessEnv(search: string, createEngine: HarnessDeps['createEngine']) {
  const overlay = { textContent: '' };
  const tabChildren: Array<{ className: string; textContent: string; listeners: Record<string, () => void> }> = [];
  const makeEl = (tag: string) => {
    const children: unknown[] = [];
    const listeners: Record<string, () => void> = {};
    const el = {
      tag,
      id: '',
      className: '',
      textContent: '',
      children,
      listeners,
      classList: { add: () => {}, remove: () => {} },
      appendChild(c: unknown) { children.push(c); return c; },
      removeChild(c: unknown) { const i = children.indexOf(c); if (i >= 0) children.splice(i, 1); },
      get firstChild() { return children[0] ?? null; },
      addEventListener(ev: string, fn: () => void) { listeners[ev] = fn; },
    };
    return el;
  };
  const tabBar = makeEl('div');
  const checkList = makeEl('div');
  const checkSummary = makeEl('div');
  const canvas = { clientWidth: 800, clientHeight: 600, width: 800, height: 600 } as unknown as HTMLCanvasElement;
  const doc = {
    getElementById(id: string) {
      if (id === 'overlay') return overlay;
      if (id === 'canvas') return canvas;
      if (id === 'tab-bar') return tabBar;
      if (id === 'check-list') return checkList;
      if (id === 'check-summary') return checkSummary;
      return null;
    },
    createElement: (tag: string) => {
      const el = makeEl(tag);
      tabChildren.push(el);
      return el;
    },
  };
  const win = {
    devicePixelRatio: 1,
    addEventListener: vi.fn(),
    location: { search },
  };
  return { overlay, tabBar, checkList, tabChildren, doc, win, createEngine };
}

function fakeEngineStub(mode = 'B') {
  return {
    stats: { mode, fps: 60, entityCount: 0 },
    wasmFeatures: { physics2d: true, devTools: false, physicsDebug: false },
    resize: vi.fn(),
    addHook: vi.fn(),
    start: vi.fn(),
  };
}

describe('main.ts harness page wiring (P6, P7, U5)', () => {
  it('invalid ?physics flag writes accepted values to #overlay, skips Hyperion.create and builds 0 tabs', async () => {
    const createEngine = vi.fn();
    const env = fakeHarnessEnv('?physics=3d', createEngine);
    await startHarness({
      doc: env.doc as unknown as Document,
      search: '?physics=3d',
      createEngine,
      win: env.win as unknown as Window,
      setIntervalFn: (() => 0) as unknown as typeof setInterval,
    });
    expect(createEngine).not.toHaveBeenCalled();
    expect(env.overlay.textContent).toContain('3d');
    expect(env.overlay.textContent).toMatch(/\?physics=2d|\?physics/);
    expect(env.tabBar.children).toHaveLength(0);
  });

  it('rejected create() on ?physics writes WasmBuildError details to #overlay, never retries without physics and builds 0 tabs', async () => {
    const createEngine = vi.fn().mockRejectedValue(
      new WasmBuildError({
        build: 'physics',
        reason: 'load',
        specifier: '../wasm-physics/hyperion_core.wasm',
        npmScript: 'build:wasm:physics',
      }),
    );
    const env = fakeHarnessEnv('?physics', createEngine);
    await startHarness({
      doc: env.doc as unknown as Document,
      search: '?physics',
      createEngine,
      win: env.win as unknown as Window,
      setIntervalFn: (() => 0) as unknown as typeof setInterval,
    });
    expect(createEngine).toHaveBeenCalledTimes(1);
    expect(createEngine).toHaveBeenCalledWith(expect.objectContaining({
      physics: '2d',
      physicsConfig: { gravity: { x: 0, y: -20 } },
    }));
    expect(env.overlay.textContent).toContain('WasmBuildError');
    expect(env.overlay.textContent).toContain('physics');
    expect(env.overlay.textContent).toContain('load');
    expect(env.overlay.textContent).toContain('build:wasm:physics');
    expect(env.tabBar.children).toHaveLength(0);
    expect((env.win as { __hyperion?: unknown }).__hyperion).toBeUndefined();
  });

  it('appends the Physics tab (11th) only on non-bench ?physics pages; default keeps 10 tabs and ?physics&bench uses the same create options', async () => {
    const defaultCreate = vi.fn().mockResolvedValue(fakeEngineStub('B'));
    const envDefault = fakeHarnessEnv('', defaultCreate);
    await startHarness({
      doc: envDefault.doc as unknown as Document,
      search: '',
      createEngine: defaultCreate,
      win: envDefault.win as unknown as Window,
      setIntervalFn: (() => 0) as unknown as typeof setInterval,
    });
    expect(defaultCreate).toHaveBeenCalledWith(expect.objectContaining({ preferredMode: 'B' }));
    expect(defaultCreate.mock.calls[0][0].physics).toBeUndefined();
    // 10 tabs + 1 export button = 11 children in tabBar
    expect(envDefault.tabBar.children).toHaveLength(11);

    const physCreate = vi.fn().mockResolvedValue(fakeEngineStub('B'));
    const envPhys = fakeHarnessEnv('?physics=2d', physCreate);
    await startHarness({
      doc: envPhys.doc as unknown as Document,
      search: '?physics=2d',
      createEngine: physCreate,
      win: envPhys.win as unknown as Window,
      setIntervalFn: (() => 0) as unknown as typeof setInterval,
    });
    expect(physCreate).toHaveBeenCalledWith(expect.objectContaining({
      physics: '2d',
      physicsConfig: { gravity: { x: 0, y: -20 } },
      onDeviceLost: expect.any(Function),
    }));
    // 11 tabs + 1 export button = 12 children
    expect(envPhys.tabBar.children).toHaveLength(12);

    const benchCreate = vi.fn().mockResolvedValue(fakeEngineStub('B'));
    const envBench = fakeHarnessEnv('?physics&bench', benchCreate);
    await startHarness({
      doc: envBench.doc as unknown as Document,
      search: '?physics&bench',
      createEngine: benchCreate,
      win: envBench.win as unknown as Window,
      setIntervalFn: (() => 0) as unknown as typeof setInterval,
    });
    expect(benchCreate).toHaveBeenCalledWith(expect.objectContaining({
      physics: '2d',
      physicsConfig: { gravity: { x: 0, y: -20 } },
    }));
    expect(envBench.tabBar.children).toHaveLength(11);
  });

  it('passes onDeviceLost to createEngine and records lost reasons onto window.__hyperionDeviceLost', async () => {
    const captureCreate = vi.fn().mockResolvedValue(fakeEngineStub('A'));
    const env = fakeHarnessEnv('?mode=A', captureCreate);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await startHarness({
        doc: env.doc as unknown as Document,
        search: '?mode=A',
        createEngine: captureCreate,
        win: env.win as unknown as Window,
        setIntervalFn: (() => 0) as unknown as typeof setInterval,
      });
      const cfg = captureCreate.mock.calls[0][0] as { onDeviceLost?: (r: string) => void };
      expect(typeof cfg.onDeviceLost).toBe('function');
      expect((env.win as unknown as { __hyperionDeviceLost?: string[] }).__hyperionDeviceLost).toEqual([]);
      cfg.onDeviceLost!('VK_ERROR_DEVICE_LOST');
      expect((env.win as unknown as { __hyperionDeviceLost?: string[] }).__hyperionDeviceLost).toEqual(['VK_ERROR_DEVICE_LOST']);
    } finally {
      errSpy.mockRestore();
    }
  });

  it("shows a generic pending 'setup running' row while a section setup() is in flight and removes it when setup completes (A.1)", async () => {
    const create = vi.fn().mockResolvedValue(fakeEngineStub('B'));
    const env = fakeHarnessEnv('?mode=B&bench', create);
    let resolveSetup!: () => void;
    const setupPromise = new Promise<void>((r) => {
      resolveSetup = r;
    });
    const loadSection = vi.fn(async () => ({
      default: {
        name: 'audio',
        label: 'Audio',
        setup: async (_e: unknown, rep: { check: (n: string, ok: boolean) => void }) => {
          rep.check('Early', true);
          await setupPromise;
        },
      },
    }));

    await startHarness({
      doc: env.doc as unknown as Document,
      search: '?mode=B&bench',
      createEngine: create,
      win: env.win as unknown as Window,
      setIntervalFn: (() => 0) as unknown as typeof setInterval,
      loadSection: loadSection as unknown as HarnessDeps['loadSection'],
    });

    // Click Audio tab (index 3)
    const audioTab = env.tabBar.children[3] as { listeners: Record<string, () => void> };
    audioTab.listeners.click();
    // Wait for async module load to enter setup()
    await new Promise((r) => setTimeout(r, 0));

    const namesDuring = env.checkList.children
      .flatMap((c: any) => c.children ?? [])
      .map((s: any) => s.textContent);
    expect(namesDuring).toContain('setup running');

    resolveSetup();
    await new Promise((r) => setTimeout(r, 0));

    const namesAfter = env.checkList.children
      .flatMap((c: any) => c.children ?? [])
      .map((s: any) => s.textContent);
    expect(namesAfter).not.toContain('setup running');
    expect(namesAfter).toContain('Early');
  });
});
