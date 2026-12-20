import type { Hyperion } from '../hyperion';
import type { EntityHandle } from '../entity-handle';
import type { HookFn, HookPhase } from '../game-loop';
import type { PrefabInstance } from '../prefab/instance';
import type { SpawnOverrides } from '../prefab/types';
import type { SpawnOptions } from '../types';
import {
  deserializeScene,
  parseSceneJson,
  restoreSceneSnapshot,
  serializeScene,
  serializeSceneJson,
} from './serializer';
import { instantTransition } from './transitions';
import type {
  AdditiveSceneOptions,
  DeserializeSceneOptions,
  SceneContext,
  SceneDefinition,
  SceneLoadOptions,
  SceneState,
  SceneTransition,
  SerializedScene,
  SerializeSceneOptions,
} from './types';

interface ActiveSceneRecord {
  readonly def: SceneDefinition;
  readonly ctx: SceneContext;
  readonly isAdditive: boolean;
  readonly entities: Set<EntityHandle>;
  readonly prefabs: Set<PrefabInstance>;
  readonly hookCleanups: Array<() => void>;
  readonly customCleanups: Array<() => void | Promise<void>>;
  readonly bundles: string[];
  readonly pausedByAdditive: Set<string>;
  state: SceneState;
}

/**
 * Manages level/screen lifecycles, additive scenes (HUD, pause menus, overlays),
 * async transitions (fade, crossfade, custom), and JSON scene serialization.
 */
export class SceneManager {
  private readonly engine: Hyperion;
  private readonly definitions = new Map<string, SceneDefinition>();
  private readonly active = new Map<string, ActiveSceneRecord>();
  private _current: string | null = null;
  private transitioning = false;

  constructor(engine: Hyperion) {
    this.engine = engine;
  }

  /** Register a scene definition. Throws on duplicate names. */
  register(def: SceneDefinition): void;
  register(name: string, def: Omit<SceneDefinition, 'name'>): void;
  register(nameOrDef: string | SceneDefinition, maybeDef?: Omit<SceneDefinition, 'name'>): void {
    const def: SceneDefinition = typeof nameOrDef === 'string'
      ? { name: nameOrDef, ...(maybeDef as Omit<SceneDefinition, 'name'>) }
      : nameOrDef;
    if (!def.name || typeof def.name !== 'string') {
      throw new Error('SceneDefinition.name must be a non-empty string');
    }
    if (this.definitions.has(def.name)) {
      throw new Error(`Scene '${def.name}' is already registered`);
    }
    this.definitions.set(def.name, def);
  }

  /** Unregister a scene definition (no-op if not found). */
  unregister(name: string): void {
    this.definitions.delete(name);
  }

  /** Check if a scene definition is registered. */
  has(name: string): boolean {
    return this.definitions.has(name);
  }

  /** List all registered scene names in registration order. */
  list(): string[] {
    return [...this.definitions.keys()];
  }

  /** Name of the active primary scene, or `null` if none is loaded. */
  get current(): string | null {
    return this._current;
  }

  /** Names of all currently loaded scenes (primary + additive) in load order. */
  get activeScenes(): string[] {
    return [...this.active.keys()];
  }

  /** Lifecycle state of a scene (`'unloaded'` when not active). */
  getState(name: string): SceneState {
    return this.active.get(name)?.state ?? 'unloaded';
  }

  /** Retrieve the active {@link SceneContext} for a loaded scene (`undefined` if inactive). */
  getContext(name: string): SceneContext | undefined {
    return this.active.get(name)?.ctx;
  }

  private createRecord(def: SceneDefinition, isAdditive: boolean, initialData?: Record<string, unknown>): ActiveSceneRecord {
    const entities = new Set<EntityHandle>();
    const prefabs = new Set<PrefabInstance>();
    const hookCleanups: Array<() => void> = [];
    const customCleanups: Array<() => void | Promise<void>> = [];
    const data: Record<string, unknown> = { ...(def.data ?? {}), ...(initialData ?? {}) };

    const record: ActiveSceneRecord = {
      def,
      ctx: null as unknown as SceneContext,
      isAdditive,
      entities,
      prefabs,
      hookCleanups,
      customCleanups,
      bundles: def.bundles ? [...def.bundles] : [],
      pausedByAdditive: new Set<string>(),
      state: 'loading',
    };

    const engine = this.engine;
    const ctx: SceneContext = {
      name: def.name,
      engine,
      data,
      spawn(options?: SpawnOptions): EntityHandle {
        const handle = engine.spawn(options);
        entities.add(handle);
        return handle;
      },
      spawnPrefab(prefabName: string, overrides?: SpawnOverrides): PrefabInstance {
        const inst = engine.prefabs.spawn(prefabName, overrides);
        prefabs.add(inst);
        return inst;
      },
      trackEntity(handle: EntityHandle): EntityHandle {
        entities.add(handle);
        return handle;
      },
      addHook(phase: HookPhase, fn: HookFn, priority = 0): () => void {
        const wrapped: HookFn = (dt) => {
          if (record.state !== 'active') return;
          fn(dt);
        };
        engine.addHook(phase, wrapped, priority);
        let removed = false;
        const remove = () => {
          if (removed) return;
          removed = true;
          engine.removeHook(phase, wrapped);
        };
        hookCleanups.push(remove);
        return remove;
      },
      onCleanup(fn: () => void | Promise<void>): void {
        customCleanups.push(fn);
      },
      getEntities(): EntityHandle[] {
        return [...entities].filter((h) => h.alive);
      },
      getPrefabs(): PrefabInstance[] {
        return [...prefabs];
      },
    };

    (record as { ctx: SceneContext }).ctx = ctx;
    return record;
  }

  private async activateRecord(record: ActiveSceneRecord, signal?: AbortSignal): Promise<void> {
    this.engine.events.emit('scene:loading', { name: record.def.name, additive: record.isAdditive });
    this.active.set(record.def.name, record);
    const loadedBundles: string[] = [];

    try {
      for (const bundleName of record.bundles) {
        await this.engine.assets.loadBundle(bundleName, { signal });
        loadedBundles.push(bundleName);
      }

      await record.def.setup(record.ctx);

      if (record.def.onUpdate) {
        const onUpdate = record.def.onUpdate;
        record.ctx.addHook('preTick', (dt) => onUpdate(dt, record.ctx));
      }

      record.state = 'active';
      this.engine.events.emit('scene:loaded', { name: record.def.name, additive: record.isAdditive });
    } catch (err) {
      await this.disposeRecord(record, loadedBundles, false);
      this.active.delete(record.def.name);
      throw err;
    }
  }

  private async disposeRecord(
    record: ActiveSceneRecord,
    bundlesToUnload: readonly string[] = record.bundles,
    callTeardown = true,
  ): Promise<void> {
    record.state = 'unloading';
    if (callTeardown && record.def.teardown) {
      await record.def.teardown(record.ctx);
    }

    for (const removeHook of record.hookCleanups) {
      try { removeHook(); } catch { /* ignore */ }
    }
    record.hookCleanups.length = 0;

    for (let i = record.customCleanups.length - 1; i >= 0; i--) {
      try { await record.customCleanups[i](); } catch { /* ignore */ }
    }
    record.customCleanups.length = 0;

    for (const inst of record.prefabs) {
      try { inst.destroyAll(); } catch { /* ignore */ }
    }
    record.prefabs.clear();

    for (const handle of record.entities) {
      try {
        if (handle.alive) handle.destroy();
      } catch { /* ignore */ }
    }
    record.entities.clear();

    for (const bundleName of bundlesToUnload) {
      try { this.engine.assets.unloadBundle(bundleName); } catch { /* ignore */ }
    }

    record.state = 'unloaded';
  }

  /** Load a primary scene, unloading the previous primary scene (and non-preserved additives). */
  async load(name: string, opts?: SceneLoadOptions): Promise<SceneContext> {
    const def = this.definitions.get(name);
    if (!def) throw new Error(`Scene '${name}' is not registered`);

    if (!opts?.preserveAdditive) {
      const addNames = [...this.active.values()].filter((r) => r.isAdditive).map((r) => r.def.name);
      for (const addName of addNames.reverse()) {
        await this.unloadAdditive(addName);
      }
    }

    if (this._current !== null) {
      await this.unload(this._current);
    }

    const record = this.createRecord(def, false, opts?.data);
    await this.activateRecord(record, opts?.signal);
    this._current = name;
    return record.ctx;
  }

  /** Push an additive scene layered on top of the active scene(s). */
  async pushAdditive(name: string, opts?: AdditiveSceneOptions): Promise<SceneContext> {
    const def = this.definitions.get(name);
    if (!def) throw new Error(`Scene '${name}' is not registered`);
    if (this.active.has(name)) {
      throw new Error(`Scene '${name}' is already loaded`);
    }

    const record = this.createRecord(def, true, opts?.data);
    if (opts?.pauseUnderlying) {
      for (const other of this.active.values()) {
        if (other.state === 'active') {
          this.pause(other.def.name);
          record.pausedByAdditive.add(other.def.name);
        }
      }
    }

    try {
      await this.activateRecord(record, opts?.signal);
      return record.ctx;
    } catch (err) {
      for (const pausedName of record.pausedByAdditive) {
        this.resume(pausedName);
      }
      throw err;
    }
  }

  /** Unload a specific additive scene and resume any underlying scenes it paused. */
  async unloadAdditive(name: string): Promise<void> {
    const record = this.active.get(name);
    if (!record) return;
    await this.unload(name);
    for (const pausedName of record.pausedByAdditive) {
      this.resume(pausedName);
    }
    record.pausedByAdditive.clear();
  }

  /** Unload any active scene (primary or additive). No-op if not loaded. */
  async unload(name: string): Promise<void> {
    const record = this.active.get(name);
    if (!record) return;
    await this.disposeRecord(record);
    this.active.delete(name);
    if (this._current === name) {
      this._current = null;
    }
    this.engine.events.emit('scene:unloaded', { name, additive: record.isAdditive });
  }

  /** Pause an active scene (skips its `onUpdate` and `ctx.addHook` callbacks). */
  pause(name: string): void {
    const record = this.active.get(name);
    if (!record || record.state !== 'active') return;
    record.state = 'paused';
    record.def.onPause?.(record.ctx);
    this.engine.events.emit('scene:paused', { name });
  }

  /** Resume a paused scene. */
  resume(name: string): void {
    const record = this.active.get(name);
    if (!record || record.state !== 'paused') return;
    record.state = 'active';
    record.def.onResume?.(record.ctx);
    this.engine.events.emit('scene:resumed', { name });
  }

  /** Transition from the current primary scene to `toName` using a {@link SceneTransition}. */
  async transitionTo(
    toName: string,
    transition: SceneTransition = instantTransition(),
    opts?: SceneLoadOptions,
  ): Promise<SceneContext> {
    if (this.transitioning) {
      throw new Error('A scene transition is already in progress');
    }
    const def = this.definitions.get(toName);
    if (!def) throw new Error(`Scene '${toName}' is not registered`);

    const fromName = this._current;
    this.transitioning = true;
    this.engine.events.emit('scene:transition', { from: fromName, to: toName, phase: 'start' });

    try {
      if (transition.mode === 'crossfade') {
        const nextRecord = this.createRecord(def, false, opts?.data);
        await this.activateRecord(nextRecord, opts?.signal);
        this._current = toName;
        if (transition.crossfade) {
          await transition.crossfade(this.engine, fromName, toName);
        }
        if (fromName !== null && fromName !== toName) {
          await this.unload(fromName);
        }
        this.engine.events.emit('scene:transition', { from: fromName, to: toName, phase: 'end' });
        return nextRecord.ctx;
      }

      if (transition.out) {
        await transition.out(this.engine, fromName, toName);
      }
      const ctx = await this.load(toName, opts);
      if (transition.in) {
        await transition.in(this.engine, fromName, toName);
      }
      this.engine.events.emit('scene:transition', { from: fromName, to: toName, phase: 'end' });
      return ctx;
    } finally {
      this.transitioning = false;
    }
  }

  /** Serialize the named active scene (or whole engine if omitted) to JSON. */
  save(name?: string, opts?: SerializeSceneOptions): string {
    const record = name ? this.active.get(name) : undefined;
    const doc = serializeScene(this.engine, {
      name: name ?? this._current ?? undefined,
      ...(record ? { entities: record.ctx.getEntities(), bundles: record.bundles, data: record.ctx.data } : {}),
      ...opts,
    });
    return serializeSceneJson(doc);
  }

  /** Load entities, prefabs, camera, and lighting from a JSON string or {@link SerializedScene}. */
  async loadFromJson(
    sceneOrJson: string | SerializedScene,
    opts?: DeserializeSceneOptions,
  ): Promise<EntityHandle[]> {
    const doc = typeof sceneOrJson === 'string' ? parseSceneJson(sceneOrJson) : sceneOrJson;
    if (opts?.restoreSnapshot && doc.snapshotBase64) {
      return await restoreSceneSnapshot(this.engine, doc, opts);
    }
    if (opts?.loadBundles !== false && doc.bundles) {
      for (const b of doc.bundles) {
        await this.engine.assets.loadBundle(b);
      }
    }
    if (opts?.clearExisting && !opts.context) {
      await this.engine.clear();
    }
    return deserializeScene(this.engine, doc, opts);
  }

  /** Save a serialized scene into `localStorage` (throws if storage unavailable). */
  saveToStorage(storageKey: string, name?: string, opts?: SerializeSceneOptions): void {
    if (typeof localStorage === 'undefined') {
      throw new Error('localStorage is not available in this environment');
    }
    localStorage.setItem(storageKey, this.save(name, opts));
  }

  /** Load a serialized scene from `localStorage` (`null` if key is missing). */
  async loadFromStorage(
    storageKey: string,
    opts?: DeserializeSceneOptions,
  ): Promise<EntityHandle[] | null> {
    if (typeof localStorage === 'undefined') {
      throw new Error('localStorage is not available in this environment');
    }
    const raw = localStorage.getItem(storageKey);
    if (raw === null) return null;
    return await this.loadFromJson(raw, opts);
  }

  /** Synchronously tear down all active scenes (used during `Hyperion.destroy()`). */
  destroy(): void {
    for (const record of [...this.active.values()].reverse()) {
      for (const removeHook of record.hookCleanups) {
        try { removeHook(); } catch { /* ignore */ }
      }
      record.hookCleanups.length = 0;
      for (const inst of record.prefabs) {
        try { inst.destroyAll(); } catch { /* ignore */ }
      }
      record.prefabs.clear();
      for (const handle of record.entities) {
        try {
          if (handle.alive) handle.destroy();
        } catch { /* ignore */ }
      }
      record.entities.clear();
      record.state = 'unloaded';
    }
    this.active.clear();
    this._current = null;
    this.transitioning = false;
  }
}
