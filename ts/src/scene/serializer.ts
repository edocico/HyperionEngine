import type { Hyperion } from '../hyperion';
import type { EntityHandle } from '../entity-handle';
import type { PrefabNode, PrefabTemplate } from '../prefab/types';
import { applyPrefabNode, validateTemplate } from '../prefab';
import {
  BLEND_MODE_IDS,
  deserializeSnapshot,
  serializeSnapshot,
  type BlendModeName,
  type EntityRenderStateEntry,
  type TextureHandle,
} from '../types';
import type {
  DeserializeSceneOptions,
  SerializedCamera,
  SerializedEntity,
  SerializedLighting,
  SerializedScene,
  SerializeSceneOptions,
} from './types';

const BLEND_MODE_NAMES: Record<number, BlendModeName> = Object.fromEntries(
  Object.entries(BLEND_MODE_IDS).map(([k, v]) => [v, k as BlendModeName]),
) as Record<number, BlendModeName>;

/** Browser- and Node-safe base64 encoder with zero `node:*` dependencies. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** Browser- and Node-safe base64 decoder with zero `node:*` dependencies. */
export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function sanitizeJsonData(raw: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  const out: Record<string, unknown> = {};
  let hasAny = false;
  for (const [key, val] of Object.entries(raw)) {
    if (val === undefined || typeof val === 'function' || typeof val === 'symbol') continue;
    try {
      const roundTripped = JSON.parse(JSON.stringify(val));
      out[key] = roundTripped;
      hasAny = true;
    } catch {
      // Skip non-JSON-serializable entries cleanly (e.g. cyclic refs or BigInt).
    }
  }
  return hasAny ? out : undefined;
}

function topologicalSortEntities(entities: readonly SerializedEntity[]): SerializedEntity[] {
  const byId = new Map<string, SerializedEntity>();
  for (const e of entities) byId.set(e.id, e);
  const state = new Map<string, 1 | 2>(); // 1 = visiting, 2 = done
  const sorted: SerializedEntity[] = [];

  const visit = (e: SerializedEntity): void => {
    const s = state.get(e.id);
    if (s === 2) return;
    if (s === 1) throw new Error(`Parent cycle detected in serialized scene at entity '${e.id}'`);
    state.set(e.id, 1);
    if (e.parentId !== undefined) {
      const parent = byId.get(e.parentId);
      if (parent) visit(parent);
    }
    state.set(e.id, 2);
    sorted.push(e);
  };

  for (const e of entities) visit(e);
  return sorted;
}

/** Validate structure and acyclicity of a {@link SerializedScene} document. */
export function validateSerializedScene(scene: SerializedScene): void {
  if (!scene || typeof scene !== 'object') {
    throw new Error('SerializedScene must be an object');
  }
  if (scene.version !== 1) {
    throw new Error(`Unsupported SerializedScene version: ${String(scene.version)}`);
  }
  if (!Array.isArray(scene.entities)) {
    throw new Error('SerializedScene.entities must be an array');
  }
  const seen = new Set<string>();
  for (let i = 0; i < scene.entities.length; i++) {
    const ent = scene.entities[i];
    if (!ent || typeof ent !== 'object') {
      throw new Error(`SerializedScene.entities[${i}] must be an object`);
    }
    if (typeof ent.id !== 'string' || ent.id.length === 0) {
      throw new Error(`SerializedScene.entities[${i}].id must be a non-empty string`);
    }
    if (seen.has(ent.id)) {
      throw new Error(`Duplicate entity id '${ent.id}' in SerializedScene`);
    }
    seen.add(ent.id);
    if (ent.mode !== '2d' && ent.mode !== '3d') {
      throw new Error(`SerializedScene.entities[${i}].mode must be '2d' or '3d'`);
    }
  }
  topologicalSortEntities(scene.entities);

  if (scene.prefabs) {
    for (const [name, tpl] of Object.entries(scene.prefabs)) {
      try {
        validateTemplate(tpl);
      } catch (err) {
        throw new Error(`Invalid embedded prefab '${name}': ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
}

/** Serialize live engine state (entities, hierarchy, camera, lighting, optional prefabs) into a {@link SerializedScene}. */
export function serializeScene(engine: Hyperion, opts?: SerializeSceneOptions): SerializedScene {
  const handles = (opts?.entities ? [...opts.entities] : engine.getEntities()).filter((h) => h.alive);
  const includedIds = new Set(handles.map((h) => h.id));
  const internalHelpers = engine as unknown as {
    _getEntityData?: (id: number) => Record<string, unknown> | undefined;
    _getEntityRenderState?: (id: number) => EntityRenderStateEntry | undefined;
  };

  const serializedEntities: SerializedEntity[] = handles.map((h) => {
    const pos = h.getPosition();
    const vel = h.getVelocity();
    const scale = h.getScale();
    const rot2d = h.getRotation2D();
    const rotQuat = h.getRotation();
    const depth = h.getDepth();
    const visible = h.getVisible();
    const active = h.getActive();
    const transparent = h.getTransparent();
    const tint = h.getTint();
    const alpha = h.getAlpha();
    const pivot = h.getPivot();
    const skew = h.getSkew();
    const texHandle = h.getTexture();
    const mesh = h.getMesh();
    const prim = h.getPrimitive();

    const node: PrefabNode = {
      position: h.is2D ? [pos[0], pos[1]] : [pos[0], pos[1], pos[2]],
    };
    if (vel[0] !== 0 || vel[1] !== 0 || vel[2] !== 0) {
      node.velocity = h.is2D ? [vel[0], vel[1]] : [vel[0], vel[1], vel[2]];
    }
    if (scale[0] !== 1 || scale[1] !== 1 || scale[2] !== 1) {
      node.scale = h.is2D ? [scale[0], scale[1]] : [scale[0], scale[1], scale[2]];
    }
    if (h.is2D) {
      if (rot2d !== 0) node.rotation = rot2d;
    } else if (rotQuat[0] !== 0 || rotQuat[1] !== 0 || rotQuat[2] !== 0 || rotQuat[3] !== 1) {
      node.rotation = [rotQuat[0], rotQuat[1], rotQuat[2], rotQuat[3]];
    }
    if (h.is2D && depth !== 0) node.depth = depth;
    if (pivot[0] !== 0 || pivot[1] !== 0) node.pivot = [pivot[0], pivot[1]];
    if (skew[0] !== 0 || skew[1] !== 0) node.skew = [skew[0], skew[1]];
    if (!visible) node.visible = false;
    if (!active) node.active = false;
    if (transparent) node.transparent = true;
    if (alpha !== 1) node.alpha = alpha;
    if (tint[0] !== 1 || tint[1] !== 1 || tint[2] !== 1 || tint[3] !== 1) {
      node.tint = [tint[0], tint[1], tint[2], tint[3]];
    }
    if (Number(texHandle) !== 0) {
      const texKey = engine.assets.findKeyByHandle(texHandle);
      if (texKey) node.textureKey = texKey;
      else node.texture = texHandle;
    }
    if (mesh !== 0) node.mesh = mesh;
    if (prim !== 0) node.primitive = prim;

    const ext = internalHelpers._getEntityRenderState?.(h.id);
    if (ext) {
      if (ext.blendMode !== 0 && BLEND_MODE_NAMES[ext.blendMode]) {
        node.blendMode = BLEND_MODE_NAMES[ext.blendMode];
      }
      if (ext.alphaTest !== 0) node.alphaTest = ext.alphaTest;
      if (ext.clipRect) node.clipRect = { ...ext.clipRect };
      if (ext.stencil) {
        if (ext.stencil.mode === 'write') {
          node.stencilMask = { ref: ext.stencil.ref, writeColor: ext.stencil.writeColor };
        } else {
          node.stencilTest = { mode: ext.stencil.mode, ref: ext.stencil.ref };
        }
      }
      if (ext.alphaMask !== 0) node.alphaMask = ext.alphaMask as TextureHandle;
      if (ext.materialId !== 0) node.material = ext.materialId;
    }

    const rawData = internalHelpers._getEntityData?.(h.id);
    const data = sanitizeJsonData(rawData);
    const parentId = h.parentId;
    return {
      id: `e${h.id}`,
      mode: h.is2D ? '2d' : '3d',
      ...(parentId !== null && includedIds.has(parentId) ? { parentId: `e${parentId}` } : {}),
      node,
      ...(data ? { data } : {}),
    };
  });

  const sortedEntities = topologicalSortEntities(serializedEntities);

  let camera: SerializedCamera | undefined;
  if (opts?.includeCamera !== false) {
    camera = {
      mode: engine.cam.projectionMode,
      position: [engine.cam.x, engine.cam.y, engine.cam.z],
      rotation: engine.cam.rotation,
      zoom: engine.cam.zoomLevel,
      ...(engine.cam.projectionMode === 'perspective'
        ? { fov: engine.cam.fov, aspect: engine.cam.aspect, near: engine.cam.near, far: engine.cam.far }
        : {
            ...(engine.cam.hasCustomOrtho
              ? { width: engine.cam.width * engine.cam.zoomLevel, height: engine.cam.orthoHeight, near: engine.cam.near, far: engine.cam.far }
              : {}),
          }),
    };
  }

  let lighting: SerializedLighting | undefined;
  if (opts?.includeLighting !== false) {
    lighting = {
      backend: engine.lighting.backend,
      ambient: [...engine.lighting.ambient] as readonly [number, number, number, number],
      quality: engine.lighting.quality,
    };
  }

  let prefabs: Record<string, PrefabTemplate> | undefined;
  if (opts?.includePrefabs) {
    const names = engine.prefabs.list();
    if (names.length > 0) {
      prefabs = {};
      for (const n of names) {
        const tpl = engine.prefabs.get(n);
        if (tpl) prefabs[n] = tpl;
      }
    }
  }

  return {
    version: 1,
    ...(opts?.name ? { name: opts.name } : {}),
    ...(opts?.bundles?.length ? { bundles: [...opts.bundles] } : {}),
    ...(camera ? { camera } : {}),
    ...(lighting ? { lighting } : {}),
    ...(prefabs ? { prefabs } : {}),
    entities: sortedEntities,
    ...(opts?.data ? { data: sanitizeJsonData(opts.data) } : {}),
  };
}

/** Stringify a {@link SerializedScene} to JSON. */
export function serializeSceneJson(scene: SerializedScene, pretty = false): string {
  return JSON.stringify(scene, null, pretty ? 2 : undefined);
}

/** Parse and validate a JSON string into a {@link SerializedScene}. */
export function parseSceneJson(raw: string): SerializedScene {
  const parsed = JSON.parse(raw) as SerializedScene;
  validateSerializedScene(parsed);
  return parsed;
}

/**
 * Capture a {@link SerializedScene} augmented with a base64-encoded binary WASM
 * snapshot (for deterministic physics/ECS state persistence).
 */
export async function saveSceneWithSnapshot(
  engine: Hyperion,
  opts?: SerializeSceneOptions,
): Promise<SerializedScene> {
  const base = serializeScene(engine, opts);
  const snap = await engine.createSnapshot();
  return {
    ...base,
    snapshotBase64: bytesToBase64(serializeSnapshot(snap)),
  };
}

/**
 * Restore a scene saved with {@link saveSceneWithSnapshot}: loads bundles,
 * registers embedded prefabs, restores the full portable binary snapshot
 * (`"HYPS"` v1), and restores camera/lighting overrides.
 */
export async function restoreSceneSnapshot(
  engine: Hyperion,
  sceneOrJson: SerializedScene | string,
  opts?: DeserializeSceneOptions,
): Promise<EntityHandle[]> {
  const scene = typeof sceneOrJson === 'string' ? parseSceneJson(sceneOrJson) : sceneOrJson;
  validateSerializedScene(scene);
  if (!scene.snapshotBase64) {
    throw new Error('SerializedScene does not contain snapshotBase64');
  }

  if (opts?.loadBundles !== false && scene.bundles) {
    for (const b of scene.bundles) {
      await engine.assets.loadBundle(b);
    }
  }
  if (opts?.registerPrefabs !== false && scene.prefabs) {
    for (const [name, tpl] of Object.entries(scene.prefabs)) {
      if (!engine.prefabs.has(name)) {
        engine.prefabs.register(name, tpl);
      }
    }
  }

  const snap = deserializeSnapshot(base64ToBytes(scene.snapshotBase64));
  const ok = await engine.restoreSnapshot(snap);
  if (!ok) {
    throw new Error('Failed to restore binary scene snapshot');
  }

  if (opts?.restoreCamera !== false && scene.camera) {
    const c = scene.camera;
    if (c.mode === 'perspective' && c.fov !== undefined && c.aspect !== undefined) {
      engine.cam.setPerspective(c.fov, c.aspect, c.near, c.far);
    } else if (c.width !== undefined && c.height !== undefined) {
      engine.cam.setOrthographic(c.width, c.height, c.near, c.far);
    }
    engine.cam.zoom(c.zoom);
    engine.cam.setRotation(c.rotation);
    engine.cam.position(c.position[0], c.position[1], c.position[2]);
  }

  if (opts?.restoreLighting !== false && scene.lighting) {
    const l = scene.lighting;
    engine.lighting.setBackend(l.backend);
    engine.lighting.setAmbient([l.ambient[0], l.ambient[1], l.ambient[2]], l.ambient[3]);
    engine.lighting.setQuality(l.quality);
  }

  return engine.getEntities();
}

/**
 * Instantiate entities, prefabs, camera, and lighting from a {@link SerializedScene}
 * or JSON string into `engine`.
 */
export function deserializeScene(
  engine: Hyperion,
  sceneOrJson: SerializedScene | string,
  opts?: DeserializeSceneOptions,
): EntityHandle[] {
  const scene = typeof sceneOrJson === 'string' ? parseSceneJson(sceneOrJson) : sceneOrJson;
  validateSerializedScene(scene);

  if (opts?.registerPrefabs !== false && scene.prefabs) {
    for (const [name, tpl] of Object.entries(scene.prefabs)) {
      if (!engine.prefabs.has(name)) {
        engine.prefabs.register(name, tpl);
      }
    }
  }

  if (opts?.restoreCamera !== false && scene.camera) {
    const c = scene.camera;
    if (c.mode === 'perspective' && c.fov !== undefined && c.aspect !== undefined) {
      engine.cam.setPerspective(c.fov, c.aspect, c.near, c.far);
    } else if (c.width !== undefined && c.height !== undefined) {
      engine.cam.setOrthographic(c.width, c.height, c.near, c.far);
    }
    engine.cam.zoom(c.zoom);
    engine.cam.setRotation(c.rotation);
    engine.cam.position(c.position[0], c.position[1], c.position[2]);
  }

  if (opts?.restoreLighting !== false && scene.lighting) {
    const l = scene.lighting;
    engine.lighting.setBackend(l.backend);
    engine.lighting.setAmbient([l.ambient[0], l.ambient[1], l.ambient[2]], l.ambient[3]);
    engine.lighting.setQuality(l.quality);
  }

  const ordered = topologicalSortEntities(scene.entities);
  const idMap = new Map<string, EntityHandle>();
  const spawned: EntityHandle[] = [];
  const resolveTextureKey = (k: string): TextureHandle | undefined => {
    const v = engine.assets.get(k);
    return typeof v === 'number' ? (v as TextureHandle) : undefined;
  };

  for (const ent of ordered) {
    const handle = opts?.context
      ? opts.context.spawn({ mode: ent.mode })
      : engine.spawn({ mode: ent.mode });
    idMap.set(ent.id, handle);
    spawned.push(handle);
    applyPrefabNode(handle, ent.node, resolveTextureKey);
    if (ent.data) {
      for (const [k, v] of Object.entries(ent.data)) {
        handle.data(k, v);
      }
    }
    if (ent.parentId !== undefined) {
      const parent = idMap.get(ent.parentId);
      if (parent && parent.alive) {
        handle.parent(parent.id);
      }
    }
  }

  return spawned;
}
