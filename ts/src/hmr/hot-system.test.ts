import { describe, it, expect, vi } from 'vitest';
import { createHotSystem } from './hot-system';

describe('createHotSystem', () => {
  it('returns initial state when hot is undefined (production)', () => {
    const { state, system } = createHotSystem('test', undefined, {
      initialState: () => ({ count: 0, name: 'default' }),
      preTick: (s, _dt) => { s.count++; },
    });
    expect(state.count).toBe(0);
    expect(state.name).toBe('default');
    expect(typeof system).toBe('function');
  });

  it('system function mutates state', () => {
    const { state, system } = createHotSystem('test', undefined, {
      initialState: () => ({ count: 0 }),
      preTick: (s) => { s.count++; },
    });
    system(1 / 60);
    expect(state.count).toBe(1);
  });

  it('restores state from HMR data', () => {
    const hot = { data: { test: { count: 42 } }, dispose: vi.fn() };
    const { state } = createHotSystem('test', hot as any, {
      initialState: () => ({ count: 0 }),
      preTick: () => {},
    });
    expect(state.count).toBe(42);
  });

  it('merges schema evolution (new fields get defaults)', () => {
    const hot = { data: { test: { count: 42 } }, dispose: vi.fn() };
    const { state } = createHotSystem('test', hot as any, {
      initialState: () => ({ count: 0, name: 'default' }),
      preTick: () => {},
    });
    expect(state.count).toBe(42);
    expect(state.name).toBe('default');
  });

  it('registers dispose callback that saves state', () => {
    const disposeFns: Function[] = [];
    const hot = {
      data: {} as any,
      dispose: (fn: Function) => disposeFns.push(fn),
    };
    const { state } = createHotSystem('test', hot as any, {
      initialState: () => ({ count: 0 }),
      preTick: () => {},
    });
    state.count = 99;
    disposeFns[0]();
    expect(hot.data.test).toEqual({ count: 99 });
  });

  it('does not register dispose when hot is undefined', () => {
    const { state } = createHotSystem('test', undefined, {
      initialState: () => ({ count: 0 }),
      preTick: () => {},
    });
    expect(state.count).toBe(0);
  });

  it('C10.4 supports multi-phase preTick/postTick/frameEnd, auto hot accept, onDispose, and zero duplicate hooks across reloads', () => {
    const hotData: Record<string, unknown> = {};
    let disposeCbs: Array<() => void> = [];
    const acceptFn = vi.fn();
    const hot = {
      data: hotData,
      dispose: (fn: () => void) => disposeCbs.push(fn),
      accept: acceptFn,
    };

    const preHooks: Array<(dt: number, views?: unknown) => void> = [];
    const postHooks: Array<(dt: number, views?: unknown) => void> = [];
    const endHooks: Array<(dt: number, views?: unknown) => void> = [];
    const engine = {
      addHook(phase: 'preTick' | 'postTick' | 'frameEnd', fn: (dt: number, views?: any) => void) {
        if (phase === 'preTick') preHooks.push(fn);
        else if (phase === 'postTick') postHooks.push(fn);
        else endHooks.push(fn);
      },
      removeHook(phase: 'preTick' | 'postTick' | 'frameEnd', fn: (dt: number, views?: any) => void) {
        const list = phase === 'preTick' ? preHooks : phase === 'postTick' ? postHooks : endHooks;
        const i = list.indexOf(fn);
        if (i >= 0) list.splice(i, 1);
      },
    };

    const onDispose = vi.fn();
    for (let reload = 0; reload < 3; reload++) {
      disposeCbs = [];
      const handle = createHotSystem('multi', hot as any, {
        initialState: () => ({ hits: 0, schemaTag: reload === 0 ? undefined : 'v2' }),
        preTick: (s) => { s.hits += 1; },
        postTick: (s) => { s.hits += 10; },
        frameEnd: (s) => { s.hits += 100; },
        onDispose,
      });

      expect(typeof handle.register).toBe('function');
      handle.register(engine);
      expect(preHooks.length).toBe(1);
      expect(postHooks.length).toBe(1);
      expect(endHooks.length).toBe(1);

      preHooks[0](1 / 60);
      postHooks[0](1 / 60);
      endHooks[0](1 / 60);
      expect(handle.state.hits).toBe(111 * (reload + 1));

      if (reload === 2) {
        expect(handle.state.schemaTag).toBe('v2');
      }
      // Simulate HMR module dispose before next reload
      for (const fn of disposeCbs) fn();
      expect(preHooks.length).toBe(0);
      expect(postHooks.length).toBe(0);
      expect(endHooks.length).toBe(0);
    }

    expect(acceptFn).toHaveBeenCalledTimes(3);
    expect(onDispose).toHaveBeenCalledTimes(3);
  });
});
