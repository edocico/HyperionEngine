import { describe, it, expect, vi } from 'vitest';
import { PluginRegistry, type HyperionPlugin } from './plugin';
import type { PluginContext } from './plugin-context';

function mockCtx(): PluginContext {
  return {} as PluginContext;
}

describe('PluginRegistry', () => {
  it('install adds a plugin and calls install(ctx)', () => {
    const registry = new PluginRegistry();
    const installFn = vi.fn();
    const plugin: HyperionPlugin = { name: 'test', version: '1.0.0', install: installFn };
    registry.install(plugin, mockCtx());
    expect(registry.has('test')).toBe(true);
    expect(installFn).toHaveBeenCalled();
  });

  it('uninstall calls returned cleanup function', () => {
    const registry = new PluginRegistry();
    const cleanup = vi.fn();
    const plugin: HyperionPlugin = {
      name: 'test', version: '1.0.0',
      install: () => cleanup,
    };
    registry.install(plugin, mockCtx());
    registry.uninstall('test');
    expect(registry.has('test')).toBe(false);
    expect(cleanup).toHaveBeenCalled();
  });

  it('uninstall works when plugin returns no cleanup', () => {
    const registry = new PluginRegistry();
    const plugin: HyperionPlugin = {
      name: 'test', version: '1.0.0',
      install: () => {},
    };
    registry.install(plugin, mockCtx());
    registry.uninstall('test');
    expect(registry.has('test')).toBe(false);
  });

  it('list returns installed plugin names', () => {
    const registry = new PluginRegistry();
    registry.install({ name: 'a', version: '1.0.0', install: vi.fn() }, mockCtx());
    registry.install({ name: 'b', version: '1.0.0', install: vi.fn() }, mockCtx());
    expect(registry.list()).toEqual(['a', 'b']);
  });

  it('get returns plugin by name', () => {
    const registry = new PluginRegistry();
    const plugin: HyperionPlugin = { name: 'test', version: '1.0.0', install: vi.fn() };
    registry.install(plugin, mockCtx());
    expect(registry.get('test')).toBe(plugin);
  });

  it('throws on duplicate plugin name', () => {
    const registry = new PluginRegistry();
    registry.install({ name: 'x', version: '1.0.0', install: vi.fn() }, mockCtx());
    expect(() =>
      registry.install({ name: 'x', version: '1.0.0', install: vi.fn() }, mockCtx()),
    ).toThrow('already installed');
  });

  describe('dependency resolution', () => {
    it('throws if dependency is missing', () => {
      const registry = new PluginRegistry();
      const plugin: HyperionPlugin = {
        name: 'child', version: '1.0.0',
        dependencies: ['parent'],
        install: vi.fn(),
      };
      expect(() => registry.install(plugin, mockCtx())).toThrow('Missing dependency');
    });

    it('installs when dependencies are satisfied', () => {
      const registry = new PluginRegistry();
      registry.install({ name: 'parent', version: '1.0.0', install: vi.fn() }, mockCtx());
      const child: HyperionPlugin = {
        name: 'child', version: '1.0.0',
        dependencies: ['parent'],
        install: vi.fn(),
      };
      registry.install(child, mockCtx());
      expect(registry.has('child')).toBe(true);
    });
  });

  it('destroyAll calls all cleanups', () => {
    const registry = new PluginRegistry();
    const c1 = vi.fn();
    const c2 = vi.fn();
    registry.install({ name: 'a', version: '1.0.0', install: () => c1 }, mockCtx());
    registry.install({ name: 'b', version: '1.0.0', install: () => c2 }, mockCtx());
    registry.destroyAll();
    expect(c1).toHaveBeenCalled();
    expect(c2).toHaveBeenCalled();
    expect(registry.list()).toEqual([]);
  });

  describe('error boundaries', () => {
    it('install catches and re-throws with plugin name context', () => {
      const registry = new PluginRegistry();
      const plugin: HyperionPlugin = {
        name: 'bad', version: '1.0.0',
        install: () => { throw new Error('boom'); },
      };
      expect(() => registry.install(plugin, mockCtx())).toThrow('Plugin "bad" install failed: boom');
    });

    it('failed install does not leave plugin registered', () => {
      const registry = new PluginRegistry();
      const plugin: HyperionPlugin = {
        name: 'bad', version: '1.0.0',
        install: () => { throw new Error('boom'); },
      };
      try { registry.install(plugin, mockCtx()); } catch {}
      expect(registry.has('bad')).toBe(false);
    });

    it('cleanup error is caught and does not throw from uninstall', () => {
      const registry = new PluginRegistry();
      const plugin: HyperionPlugin = {
        name: 'bad', version: '1.0.0',
        install: () => () => { throw new Error('cleanup boom'); },
      };
      registry.install(plugin, mockCtx());
      expect(() => registry.uninstall('bad')).not.toThrow();
    });

    it('destroyAll continues even if one cleanup throws', () => {
      const registry = new PluginRegistry();
      const c2 = vi.fn();
      registry.install({
        name: 'bad', version: '1.0.0',
        install: () => () => { throw new Error('boom'); },
      }, mockCtx());
      registry.install({
        name: 'good', version: '1.0.0',
        install: () => c2,
      }, mockCtx());
      registry.destroyAll();
      expect(c2).toHaveBeenCalled();
    });
  });

  describe('PluginSystem v3 lifecycle & topological teardown (C4.5)', () => {
    it('rejects uninstall while active dependents exist unless { cascade: true }, and destroys in reverse topological order', () => {
      const registry = new PluginRegistry();
      const order: string[] = [];
      const disposeCalls: string[] = [];

      const mkCtx = (label: string) => ({
        _dispose: () => { disposeCalls.push(label); },
      }) as unknown as PluginContext;

      registry.install({ name: 'core', version: '1.0.0', install: () => () => { order.push('core'); } }, mkCtx('core'));
      registry.install({ name: 'mid', version: '1.0.0', dependencies: ['core'], install: () => () => { order.push('mid'); } }, mkCtx('mid'));
      registry.install({ name: 'leaf', version: '1.0.0', dependencies: ['mid'], install: () => () => { order.push('leaf'); } }, mkCtx('leaf'));

      expect(() => registry.uninstall('core')).toThrow(/mid/);
      expect(() => registry.uninstall('mid')).toThrow(/leaf/);

      registry.uninstall('core', { cascade: true });
      expect(order).toEqual(['leaf', 'mid', 'core']);
      expect(disposeCalls).toEqual(['leaf', 'mid', 'core']);
      expect(registry.list()).toEqual([]);

      // Also test destroyAll ordering
      const order2: string[] = [];
      registry.install({ name: 'a', version: '1.0.0', install: () => () => { order2.push('a'); } }, mkCtx('a'));
      registry.install({ name: 'b', version: '1.0.0', dependencies: ['a'], install: () => () => { order2.push('b'); } }, mkCtx('b'));
      registry.destroyAll();
      expect(order2).toEqual(['b', 'a']);
    });
  });
});
