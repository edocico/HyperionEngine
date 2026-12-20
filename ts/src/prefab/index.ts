export type {
  PrefabTemplate,
  PrefabNode,
  PrefabRigidBodySpec,
  PrefabRigidBodyObjectSpec,
  PrefabColliderSpec,
  PrefabColliderModifiers,
  PrefabJointSpec,
  PrefabLineSpec,
  PrefabBoxShadowSpec,
  PrefabBezierSpec,
  PrefabCharacterControllerSpec,
  SpawnOverrides,
} from './types';
export { MAX_PREFAB_DEPTH, validateTemplate, mergePrefabNode } from './types';
export { PrefabInstance } from './instance';
export { PrefabRegistry, applyPrefabNode } from './registry';
export type { TextureKeyResolver } from './registry';
