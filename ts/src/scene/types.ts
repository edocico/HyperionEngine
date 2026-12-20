import type { EntityHandle } from '../entity-handle';
import type { Hyperion } from '../hyperion';
import type { HookFn, HookPhase } from '../game-loop';
import type { PrefabInstance } from '../prefab/instance';
import type { PrefabNode, PrefabTemplate, SpawnOverrides } from '../prefab/types';
import type { LightingBackend, LightingQuality } from '../lighting-api';
import type { ProjectionMode } from '../camera';
import type { SpawnOptions } from '../types';

/** Lifecycle state of a registered scene. */
export type SceneState = 'unloaded' | 'loading' | 'active' | 'paused' | 'unloading';

/** Context passed to scene lifecycle hooks; automatically tracks spawned entities, prefabs, hooks, and cleanups. */
export interface SceneContext {
  readonly name: string;
  readonly engine: Hyperion;
  readonly data: Record<string, unknown>;
  /** Spawn an entity tracked by this scene (automatically destroyed on unload). */
  spawn(options?: SpawnOptions): EntityHandle;
  /** Spawn a registered prefab tracked by this scene (automatically destroyed on unload). */
  spawnPrefab(name: string, overrides?: SpawnOverrides): PrefabInstance;
  /** Register an existing entity handle so this scene destroys it on unload. */
  trackEntity(handle: EntityHandle): EntityHandle;
  /** Register a loop hook automatically skipped while this scene is paused and removed on unload. */
  addHook(phase: HookPhase, fn: HookFn, priority?: number): () => void;
  /** Register an arbitrary cleanup callback invoked when the scene unloads. */
  onCleanup(fn: () => void | Promise<void>): void;
  /** All tracked live entities owned by this scene. */
  getEntities(): EntityHandle[];
  /** All tracked prefab instances owned by this scene. */
  getPrefabs(): PrefabInstance[];
}

/** Definition of a game/application level managed by {@link SceneManager}. */
export interface SceneDefinition {
  readonly name: string;
  /** Optional asset bundle names loaded before `setup` and unloaded after `teardown`. */
  readonly bundles?: readonly string[];
  /** Called after required bundles are loaded. */
  setup(ctx: SceneContext): void | Promise<void>;
  /** Called before tracked entities/hooks/bundles are destroyed on unload. */
  teardown?(ctx: SceneContext): void | Promise<void>;
  /** Optional per-frame update hook (automatically skipped while scene is paused). */
  onUpdate?(dt: number, ctx: SceneContext): void;
  /** Called when the scene transitions to `'paused'`. */
  onPause?(ctx: SceneContext): void;
  /** Called when the scene resumes from `'paused'` to `'active'`. */
  onResume?(ctx: SceneContext): void;
  /** Optional default custom data cloned into `ctx.data` on each load. */
  readonly data?: Record<string, unknown>;
}

/** Options passed to `SceneManager.load()`. */
export interface SceneLoadOptions {
  /** Override/merge initial `ctx.data` for this load. */
  readonly data?: Record<string, unknown>;
  /** Keep any currently loaded additive scenes alive. Default: `false`. */
  readonly preserveAdditive?: boolean;
  /** Abort signal forwarded to bundle loading. */
  readonly signal?: AbortSignal;
}

/** Options passed to `SceneManager.pushAdditive()`. */
export interface AdditiveSceneOptions {
  /** Override/merge initial `ctx.data`. */
  readonly data?: Record<string, unknown>;
  /** Automatically pause the underlying scene(s) and resume them when this additive scene unloads. */
  readonly pauseUnderlying?: boolean;
  /** Abort signal forwarded to bundle loading. */
  readonly signal?: AbortSignal;
}

/** Transition runner passed to `SceneManager.transitionTo()`. */
export interface SceneTransition {
  /** `'sequential'` unloads the outgoing scene before setting up the incoming one; `'crossfade'` overlaps both. */
  readonly mode: 'sequential' | 'crossfade';
  /** Outgoing phase (`0 -> 1`). Only invoked for `'sequential'` transitions. */
  out?(engine: Hyperion, from: string | null, to: string): Promise<void>;
  /** Incoming phase (`0 -> 1`). Only invoked for `'sequential'` transitions. */
  in?(engine: Hyperion, from: string | null, to: string): Promise<void>;
  /** Combined crossfade interpolation between live outgoing and incoming scenes. */
  crossfade?(engine: Hyperion, from: string | null, to: string): Promise<void>;
}

/** Serialized camera state stored inside a {@link SerializedScene}. */
export interface SerializedCamera {
  readonly mode: ProjectionMode;
  readonly position: readonly [number, number, number];
  readonly rotation: number;
  readonly zoom: number;
  readonly width?: number;
  readonly height?: number;
  readonly near?: number;
  readonly far?: number;
  readonly fov?: number;
  readonly aspect?: number;
}

/** Serialized global 2D lighting state stored inside a {@link SerializedScene}. */
export interface SerializedLighting {
  readonly backend: LightingBackend;
  readonly ambient: readonly [number, number, number, number];
  readonly quality: LightingQuality;
}

/** Serialized entity record stored inside a {@link SerializedScene}. */
export interface SerializedEntity {
  readonly id: string;
  readonly mode: '2d' | '3d';
  readonly parentId?: string;
  readonly node: PrefabNode;
  readonly data?: Record<string, unknown>;
}

/** Portable JSON-serializable scene document (`version: 1`). */
export interface SerializedScene {
  readonly version: 1;
  readonly name?: string;
  readonly bundles?: readonly string[];
  readonly camera?: SerializedCamera;
  readonly lighting?: SerializedLighting;
  readonly prefabs?: Record<string, PrefabTemplate>;
  readonly entities: readonly SerializedEntity[];
  readonly data?: Record<string, unknown>;
  /** Optional base64-encoded binary WASM snapshot captured by `saveSceneWithSnapshot`. */
  readonly snapshotBase64?: string;
}

/** Options for `serializeScene` / `SceneManager.save`. */
export interface SerializeSceneOptions {
  readonly name?: string;
  readonly includePrefabs?: boolean;
  readonly includeCamera?: boolean;
  readonly includeLighting?: boolean;
  readonly bundles?: readonly string[];
  readonly data?: Record<string, unknown>;
  /** Restrict serialization to a specific subset of entity handles. */
  readonly entities?: readonly EntityHandle[];
}

/** Options for `deserializeScene` / `SceneManager.loadFromJson`. */
export interface DeserializeSceneOptions {
  /** Load referenced bundles before spawning entities. Default: `true`. */
  readonly loadBundles?: boolean;
  /** Destroy/clear existing entities before loading (ignored when `ctx` is supplied). Default: `false`. */
  readonly clearExisting?: boolean;
  /** Optional scene context to track every spawned entity automatically. */
  readonly context?: SceneContext;
  /** Restore camera state if present. Default: `true`. */
  readonly restoreCamera?: boolean;
  /** Restore lighting state if present. Default: `true`. */
  readonly restoreLighting?: boolean;
  /** Register embedded prefabs if not already registered. Default: `true`. */
  readonly registerPrefabs?: boolean;
  /** Restore binary WASM snapshot if `snapshotBase64` is present. Default: `false`. */
  readonly restoreSnapshot?: boolean;
}
