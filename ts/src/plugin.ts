// plugin.ts — HyperionPlugin interface and PluginRegistry v3 (C4.5)

import type { PluginContext } from './plugin-context';

export type PluginCleanup = () => void;

export interface PluginUninstallOptions {
  /** Also uninstall dependent plugins in reverse topological order before removing this plugin. */
  cascade?: boolean;
}

export interface HyperionPlugin {
  readonly name: string;
  readonly version: string;
  readonly dependencies?: string[];
  install(ctx: PluginContext): PluginCleanup | void;
}

export class PluginRegistry {
  private readonly plugins = new Map<string, HyperionPlugin>();
  private readonly contexts = new Map<string, PluginContext>();
  private readonly cleanups = new Map<string, PluginCleanup>();

  install(plugin: HyperionPlugin, ctx: PluginContext): void {
    if (this.plugins.has(plugin.name)) {
      throw new Error(`Plugin "${plugin.name}" is already installed`);
    }
    if (plugin.dependencies) {
      for (const dep of plugin.dependencies) {
        if (!this.plugins.has(dep)) {
          throw new Error(`Missing dependency "${dep}" required by plugin "${plugin.name}"`);
        }
      }
    }
    this.plugins.set(plugin.name, plugin);
    this.contexts.set(plugin.name, ctx);
    try {
      const cleanup = plugin.install(ctx);
      if (cleanup) this.cleanups.set(plugin.name, cleanup);
    } catch (e) {
      this.plugins.delete(plugin.name);
      this.contexts.delete(plugin.name);
      try { (ctx as { _dispose?: () => void })?._dispose?.(); } catch {}
      throw new Error(`Plugin "${plugin.name}" install failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private dependentsOf(name: string): string[] {
    const out: string[] = [];
    for (const [candidate, plugin] of this.plugins) {
      if (candidate !== name && plugin.dependencies?.includes(name)) {
        out.push(candidate);
      }
    }
    return out;
  }

  uninstall(name: string, options?: PluginUninstallOptions): void {
    if (!this.plugins.has(name)) return;
    const deps = this.dependentsOf(name);
    if (deps.length > 0) {
      if (!options?.cascade) {
        throw new Error(`Cannot uninstall plugin "${name}" while active plugins depend on it: ${deps.join(', ')}`);
      }
      for (const dep of deps) {
        if (this.plugins.has(dep)) {
          this.uninstall(dep, options);
        }
      }
    }

    const cleanup = this.cleanups.get(name);
    if (cleanup) {
      try { cleanup(); } catch (e) {
        console.warn(`[Hyperion] Plugin "${name}" cleanup failed:`, e);
      }
      this.cleanups.delete(name);
    }
    const ctx = this.contexts.get(name);
    if (ctx) {
      try { (ctx as { _dispose?: () => void })._dispose?.(); } catch (e) {
        console.warn(`[Hyperion] Plugin "${name}" context disposal failed:`, e);
      }
      this.contexts.delete(name);
    }
    this.plugins.delete(name);
  }

  has(name: string): boolean {
    return this.plugins.has(name);
  }

  get(name: string): HyperionPlugin | undefined {
    return this.plugins.get(name);
  }

  list(): string[] {
    return [...this.plugins.keys()];
  }

  destroyAll(): void {
    // Uninstall in reverse topological order (leaves/dependents before dependencies).
    while (this.plugins.size > 0) {
      const names = [...this.plugins.keys()];
      let picked: string | undefined;
      for (let i = names.length - 1; i >= 0; i--) {
        if (this.dependentsOf(names[i]).length === 0) {
          picked = names[i];
          break;
        }
      }
      const target = picked ?? names[names.length - 1];
      this.uninstall(target, { cascade: true });
    }
    this.cleanups.clear();
    this.contexts.clear();
  }
}
