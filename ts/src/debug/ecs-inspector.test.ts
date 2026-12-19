import { describe, it, expect, vi, afterEach } from 'vitest';
import { ecsInspectorPlugin } from './ecs-inspector';
import { SelectionManager } from '../selection';
import type { SystemViews } from '../system-views';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ECS Inspector Plugin', () => {
  it('has correct name and version', () => {
    expect(ecsInspectorPlugin().name).toBe('ecs-inspector');
  });

  it('install returns cleanup function', () => {
    const ctx = mockCtx();
    const cleanup = ecsInspectorPlugin().install(ctx);
    expect(typeof cleanup).toBe('function');
  });

  it('registers postTick hook on install with default toggleKey F9', () => {
    const ctx = mockCtx();
    const plugin = ecsInspectorPlugin();
    expect(plugin.version).toBe('2.0.0');
    plugin.install(ctx);
    expect(ctx.systems.addPostTick).toHaveBeenCalled();
    expect(ctx.engine.input.onKey).toHaveBeenCalledWith('F9', expect.any(Function));
  });

  it('toggles panel and renders selected entities using real SelectionManager without throwing', () => {
    const selection = new SelectionManager(16);
    selection.select(7);
    let keyCb: ((code: string) => void) | undefined;
    let postTickCb: ((dt: number, views?: SystemViews) => void) | undefined;
    const rows: Array<{ style: { cssText: string }; textContent: string | null; clickHandler?: () => void }> = [];

    const makeEl = () => {
      const el: any = {
        style: { cssText: '' },
        textContent: '',
        children: [] as any[],
        appendChild(child: any) {
          this.children.push(child);
          return child;
        },
        addEventListener(type: string, fn: () => void) {
          if (type === 'click') el.clickHandler = fn;
        },
        remove: vi.fn(),
      };
      rows.push(el);
      return el;
    };
    const fakeDoc = {
      body: { appendChild: vi.fn() },
      createElement: vi.fn(() => makeEl()),
    };
    vi.stubGlobal('document', fakeDoc);

    const ctx = {
      engine: {
        input: {
          onKey: vi.fn((_code: string, fn: (code: string) => void) => {
            keyCb = fn;
            return () => {};
          }),
        },
        selection,
      },
      systems: {
        addPreTick: vi.fn(), removePreTick: vi.fn(),
        addPostTick: vi.fn((fn: (dt: number, views?: SystemViews) => void) => { postTickCb = fn; }),
        removePostTick: vi.fn(),
        addFrameEnd: vi.fn(), removeFrameEnd: vi.fn(),
      },
      events: { on: vi.fn(), off: vi.fn(), once: vi.fn(), emit: vi.fn() },
      rendering: null, gpu: null,
      storage: { createMap: vi.fn(), getMap: vi.fn(), destroyAll: vi.fn() },
    } as any;

    const cleanup = ecsInspectorPlugin({ toggleKey: 'F12' }).install(ctx);
    keyCb!('F12');

    const views: SystemViews = {
      entityCount: 2,
      entityIds: new Uint32Array([7, 9]),
      transforms: new Float32Array(32),
      bounds: new Float32Array(8),
      renderMeta: new Uint32Array(4),
      texIndices: new Uint32Array(2),
      primParams: new Float32Array(16),
      slotOf: (id) => (id === 7 ? 0 : id === 9 ? 1 : -1),
    };
    postTickCb!(1 / 60, views);

    const selectedRow = rows.find((r) => r.textContent === 'Entity #7');
    const unselectedRow = rows.find((r) => r.textContent === 'Entity #9');
    expect(selectedRow?.style.cssText).toContain('background:#335;');
    expect(unselectedRow?.style.cssText).not.toContain('background:#335;');
    unselectedRow?.clickHandler?.();
    expect(selection.isSelected(9)).toBe(true);
    // Selection highlight updates even while views.entityIds is unchanged (L4-1)
    postTickCb!(1 / 60, views);
    const refreshedRow7 = rows.filter((r) => r.textContent === 'Entity #7').at(-1);
    const refreshedRow9 = rows.filter((r) => r.textContent === 'Entity #9').at(-1);
    expect(refreshedRow9?.style.cssText).toContain('background:#335;');
    expect(refreshedRow7?.style.cssText).toContain('background:#335;');

    // Also survives Mode A / headless where selection is null
    const nullSelectionCtx = {
      ...ctx,
      engine: { input: { onKey: vi.fn((_c: string, fn: (c: string) => void) => { keyCb = fn; return () => {}; }) }, selection: null },
      systems: { ...ctx.systems, addPostTick: vi.fn((fn: (dt: number, v?: SystemViews) => void) => { postTickCb = fn; }) },
    };
    const cleanupNull = ecsInspectorPlugin({ toggleKey: 'F12' }).install(nullSelectionCtx);
    keyCb!('F12');
    postTickCb!(1 / 60, { ...views, entityIds: new Uint32Array([11, 12]) });
    const row11 = rows.find((r) => r.textContent === 'Entity #11');
    expect(() => row11?.clickHandler?.()).not.toThrow();

    (cleanup as (() => void) | undefined)?.();
    (cleanupNull as (() => void) | undefined)?.();
  });

  it('virtualizes 100k entities to <=40 DOM rows, filters by #id, and supports custom mount', () => {
    let keyCb: ((code: string) => void) | undefined;
    let postTickCb: ((dt: number, views?: SystemViews) => void) | undefined;
    const allEls: any[] = [];
    const makeEl = (tag: string) => {
      const listeners = new Map<string, Array<(ev?: any) => void>>();
      const el: any = {
        tagName: tag.toUpperCase(),
        style: { cssText: '', height: '', display: '' },
        textContent: '',
        value: '',
        scrollTop: 0,
        children: [] as any[],
        parentNode: null as any,
        appendChild(child: any) {
          child.parentNode = this;
          this.children.push(child);
          return child;
        },
        removeChild(child: any) {
          const i = this.children.indexOf(child);
          if (i >= 0) this.children.splice(i, 1);
          child.parentNode = null;
          return child;
        },
        addEventListener(type: string, fn: (ev?: any) => void) {
          const list = listeners.get(type) ?? [];
          list.push(fn);
          listeners.set(type, list);
        },
        dispatch(type: string, ev?: any) {
          for (const fn of listeners.get(type) ?? []) fn(ev);
        },
      };
      allEls.push(el);
      return el;
    };
    const mount = makeEl('div');
    vi.stubGlobal('document', {
      body: makeEl('body'),
      createElement: vi.fn((tag: string) => makeEl(tag)),
    });

    const ctx = {
      engine: {
        input: { onKey: vi.fn((_c: string, fn: (c: string) => void) => { keyCb = fn; return () => {}; }) },
        selection: new SelectionManager(100_000),
      },
      systems: {
        addPreTick: vi.fn(), removePreTick: vi.fn(),
        addPostTick: vi.fn((fn: (dt: number, v?: SystemViews) => void) => { postTickCb = fn; }),
        removePostTick: vi.fn(),
        addFrameEnd: vi.fn(), removeFrameEnd: vi.fn(),
      },
      events: { on: vi.fn(), off: vi.fn(), once: vi.fn(), emit: vi.fn() },
      rendering: null, gpu: null,
      storage: { createMap: vi.fn(), getMap: vi.fn(), destroyAll: vi.fn() },
    } as any;

    const cleanup = ecsInspectorPlugin({ mount } as any).install(ctx);
    keyCb!('F9');
    expect(mount.children.length).toBe(1);

    const N = 100_000;
    const entityIds = new Uint32Array(N);
    for (let i = 0; i < N; i++) entityIds[i] = i + 1;
    const views: SystemViews = {
      entityCount: N,
      entityIds,
      transforms: new Float32Array(0),
      bounds: new Float32Array(0),
      renderMeta: new Uint32Array(0),
      texIndices: new Uint32Array(0),
      primParams: new Float32Array(0),
      slotOf: (id) => (id >= 1 && id <= N ? id - 1 : -1),
    };
    postTickCb!(1 / 60, views);

    const viewport = allEls.find((e) => e.dataset?.role === 'ecs-viewport' || e.style.cssText.includes('overflow-y:auto'));
    const rowEls = allEls.filter((e) => typeof e.textContent === 'string' && e.textContent.startsWith('Entity #'));
    expect(rowEls.length).toBeGreaterThan(0);
    expect(rowEls.length).toBeLessThanOrEqual(40);
    expect(viewport).toBeDefined();

    // Filter by #99995
    const searchInput = allEls.find((e) => e.tagName === 'INPUT');
    expect(searchInput).toBeDefined();
    searchInput.value = '99995';
    searchInput.dispatch('input');
    postTickCb!(1 / 60, views);
    const filteredRows = allEls.filter((e) => e.textContent === 'Entity #99995');
    expect(filteredRows.length).toBeGreaterThan(0);

    (cleanup as () => void)();
    expect(mount.children.length).toBe(0);
  });

  it('supports single, Ctrl/Meta toggle, and Shift range multi-select with MouseEvent', () => {
    const selection = new SelectionManager(16);
    let keyCb: ((code: string) => void) | undefined;
    let postTickCb: ((dt: number, views?: SystemViews) => void) | undefined;
    let currentRows: any[] = [];
    const makeEl = (tag: string) => {
      const listeners = new Map<string, Array<(ev?: any) => void>>();
      const el: any = {
        tagName: tag.toUpperCase(),
        style: { cssText: '', display: '' },
        textContent: '',
        children: [] as any[],
        appendChild(c: any) { this.children.push(c); currentRows.push(c); return c; },
        removeChild() {},
        addEventListener(type: string, fn: (ev?: any) => void) {
          listeners.set(type, [...(listeners.get(type) ?? []), fn]);
        },
        click(ev?: any) {
          for (const fn of listeners.get('click') ?? []) fn(ev);
        },
      };
      return el;
    };
    const mount = makeEl('div');
    vi.stubGlobal('document', { body: makeEl('body'), createElement: (t: string) => makeEl(t) });

    const ctx = {
      engine: {
        input: { onKey: vi.fn((_c: string, fn: (c: string) => void) => { keyCb = fn; return () => {}; }) },
        selection,
      },
      systems: {
        addPreTick: vi.fn(), removePreTick: vi.fn(),
        addPostTick: vi.fn((fn: (dt: number, v?: SystemViews) => void) => { postTickCb = fn; }),
        removePostTick: vi.fn(),
        addFrameEnd: vi.fn(), removeFrameEnd: vi.fn(),
      },
      events: { on: vi.fn(), off: vi.fn(), once: vi.fn(), emit: vi.fn() },
      rendering: null, gpu: null,
      storage: { createMap: vi.fn(), getMap: vi.fn(), destroyAll: vi.fn() },
    } as any;

    const cleanup = ecsInspectorPlugin({ mount } as any).install(ctx);
    keyCb!('F9');
    const views: SystemViews = {
      entityCount: 5,
      entityIds: new Uint32Array([10, 20, 30, 40, 50]),
      transforms: new Float32Array(5 * 16),
      bounds: new Float32Array(5 * 4),
      renderMeta: new Uint32Array(5 * 2),
      texIndices: new Uint32Array(5),
      primParams: new Float32Array(5 * 8),
      slotOf: (id) => [10, 20, 30, 40, 50].indexOf(id),
    };
    const findRow = (id: number) => currentRows.filter((r) => r.textContent === `Entity #${id}`).at(-1);

    postTickCb!(1 / 60, views);
    findRow(20).click({ ctrlKey: false, metaKey: false, shiftKey: false });
    expect([...selection.selectedIds]).toEqual([20]);

    postTickCb!(1 / 60, views);
    findRow(40).click({ ctrlKey: true, metaKey: false, shiftKey: false });
    expect(new Set(selection.selectedIds)).toEqual(new Set([20, 40]));

    postTickCb!(1 / 60, views);
    findRow(20).click({ ctrlKey: true, metaKey: false, shiftKey: false });
    expect([...selection.selectedIds]).toEqual([40]);

    postTickCb!(1 / 60, views);
    findRow(10).click({ ctrlKey: false, metaKey: false, shiftKey: true });
    expect(new Set(selection.selectedIds)).toEqual(new Set([10, 20, 30, 40]));

    postTickCb!(1 / 60, views);
    findRow(50).click({ ctrlKey: false, metaKey: false, shiftKey: false });
    expect([...selection.selectedIds]).toEqual([50]);

    (cleanup as () => void)();
  });

  it('fetches real TLV components via engine.debug.getEntityComponents and ignores stale responses', async () => {
    let keyCb: ((code: string) => void) | undefined;
    let postTickCb: ((dt: number, views?: SystemViews) => void) | undefined;
    const created: any[] = [];
    const makeEl = (tag: string) => {
      const listeners = new Map<string, Array<(ev?: any) => void>>();
      const el: any = {
        tagName: tag.toUpperCase(),
        style: { cssText: '', display: '' },
        textContent: '',
        children: [] as any[],
        appendChild(c: any) { this.children.push(c); return c; },
        removeChild() {},
        addEventListener(type: string, fn: (ev?: any) => void) {
          listeners.set(type, [...(listeners.get(type) ?? []), fn]);
        },
        click(ev?: any) {
          for (const fn of listeners.get('click') ?? []) fn(ev);
        },
      };
      created.push(el);
      return el;
    };
    const mount = makeEl('div');
    vi.stubGlobal('document', { body: makeEl('body'), createElement: (t: string) => makeEl(t) });

    let resolveFirst!: (val: any) => void;
    let resolveSecond!: (val: any) => void;
    const getEntityComponents = vi.fn((id: number) => {
      if (id === 1) return new Promise((r) => { resolveFirst = r; });
      return new Promise((r) => { resolveSecond = r; });
    });

    const ctx = {
      engine: {
        input: { onKey: vi.fn((_c: string, fn: (c: string) => void) => { keyCb = fn; return () => {}; }) },
        selection: new SelectionManager(16),
        debug: { getEntityComponents },
      },
      systems: {
        addPreTick: vi.fn(), removePreTick: vi.fn(),
        addPostTick: vi.fn((fn: (dt: number, v?: SystemViews) => void) => { postTickCb = fn; }),
        removePostTick: vi.fn(),
        addFrameEnd: vi.fn(), removeFrameEnd: vi.fn(),
      },
      events: { on: vi.fn(), off: vi.fn(), once: vi.fn(), emit: vi.fn() },
      rendering: null, gpu: null,
      storage: { createMap: vi.fn(), getMap: vi.fn(), destroyAll: vi.fn() },
    } as any;

    const cleanup = ecsInspectorPlugin({ mount, pollIntervalMs: 0 } as any).install(ctx);
    keyCb!('F9');
    const views: SystemViews = {
      entityCount: 2,
      entityIds: new Uint32Array([1, 2]),
      transforms: new Float32Array(32),
      bounds: new Float32Array(8),
      renderMeta: new Uint32Array(4),
      texIndices: new Uint32Array(2),
      primParams: new Float32Array(16),
      slotOf: (id) => (id === 1 ? 0 : 1),
    };
    postTickCb!(1 / 60, views);
    created.filter((e) => e.textContent === 'Entity #1').at(-1).click({ ctrlKey: false });
    postTickCb!(1 / 60, views);
    created.filter((e) => e.textContent === 'Entity #2').at(-1).click({ ctrlKey: false });
    postTickCb!(1 / 60, views);

    resolveSecond([{ type: 1, name: 'Position', values: { x: 9, y: 8, z: 0 } }]);
    await Promise.resolve();
    await Promise.resolve();
    // Now resolve stale first request — must NOT overwrite entity #2 detail
    resolveFirst([{ type: 1, name: 'Position', values: { x: 1, y: 1, z: 1 } }]);
    await Promise.resolve();
    await Promise.resolve();

    const detail = created.find((e) => typeof e.textContent === 'string' && e.textContent.includes('Entity #2') && e.textContent.includes('\n'));
    expect(detail?.textContent).toContain('Position');
    expect(detail?.textContent).toContain('9');
    expect(detail?.textContent).not.toContain('Entity #1');

    (cleanup as () => void)();
  });

  it('exports ecsInspectorPlugin, parseTLV, and COMPONENT_NAMES from src/index.ts', async () => {
    const idx = await import('../index');
    expect(typeof idx.ecsInspectorPlugin).toBe('function');
    expect(typeof idx.parseTLV).toBe('function');
    expect((idx as Record<string, unknown>).COMPONENT_NAMES).toBeDefined();
  });
});

function mockCtx() {
  return {
    engine: {
      input: { onKey: vi.fn(() => () => {}) },
      selection: { select: vi.fn(), deselect: vi.fn(), isSelected: vi.fn(() => false), get selectedIds() { return new Set<number>().values(); } },
    },
    systems: {
      addPreTick: vi.fn(), removePreTick: vi.fn(),
      addPostTick: vi.fn(), removePostTick: vi.fn(),
      addFrameEnd: vi.fn(), removeFrameEnd: vi.fn(),
    },
    events: { on: vi.fn(), off: vi.fn(), once: vi.fn(), emit: vi.fn() },
    rendering: null, gpu: null,
    storage: { createMap: vi.fn(), getMap: vi.fn(), destroyAll: vi.fn() },
  } as any;
}
