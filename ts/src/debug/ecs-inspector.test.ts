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

  it('registers postTick hook on install', () => {
    const ctx = mockCtx();
    ecsInspectorPlugin().install(ctx);
    expect(ctx.systems.addPostTick).toHaveBeenCalled();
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

    const cleanup = ecsInspectorPlugin().install(ctx);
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
    const cleanupNull = ecsInspectorPlugin().install(nullSelectionCtx);
    keyCb!('F12');
    postTickCb!(1 / 60, { ...views, entityIds: new Uint32Array([11, 12]) });
    const row11 = rows.find((r) => r.textContent === 'Entity #11');
    expect(() => row11?.clickHandler?.()).not.toThrow();

    (cleanup as (() => void) | undefined)?.();
    (cleanupNull as (() => void) | undefined)?.();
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
