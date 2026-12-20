export { SceneManager } from './scene-manager';
export {
  instantTransition,
  createFadeTransition,
  createCrossfadeTransition,
} from './transitions';
export type { FadeTransitionOptions, CrossfadeTransitionOptions } from './transitions';
export {
  serializeScene,
  serializeSceneJson,
  parseSceneJson,
  validateSerializedScene,
  saveSceneWithSnapshot,
  restoreSceneSnapshot,
  deserializeScene,
  bytesToBase64,
  base64ToBytes,
} from './serializer';
export type {
  SceneState,
  SceneContext,
  SceneDefinition,
  SceneLoadOptions,
  AdditiveSceneOptions,
  SceneTransition,
  SerializedCamera,
  SerializedLighting,
  SerializedEntity,
  SerializedScene,
  SerializeSceneOptions,
  DeserializeSceneOptions,
} from './types';
