/// <reference types="@webgpu/types" preserve="true" />
/**
 * Modular DevTools, Profiler, Inspector & HMR 2.0 subpath (`hyperion-engine/debug`).
 */
export { ProfilerOverlay } from '../profiler';
export type { ProfilerConfig, ProfilerExtraStats } from '../profiler';
export { boundsVisualizerPlugin } from '../debug/bounds-visualizer';
export type { BoundsVisualizerOptions } from '../debug/bounds-visualizer';
export { physicsDebugPlugin } from '../debug/physics-debug';
export type { PhysicsDebugOptions } from '../debug/physics-debug';
export { debugCameraPlugin } from '../debug/debug-camera';
export type { DebugCameraOptions } from '../debug/debug-camera';
export { ecsInspectorPlugin, parseTLV, COMPONENT_NAMES } from '../debug/ecs-inspector';
export type { EcsInspectorOptions, ParsedComponent } from '../debug/ecs-inspector';
export { DebugLinePass, LineBatchPass } from '../render/passes/debug-line-pass';
export { createHotSystem } from '../hmr/hot-system';
export type { HotSystemConfig, HotSystemHandle, HotSystemEngineTarget, ViteHotModule } from '../hmr/hot-system';
export { fpsCounterPlugin } from '../plugins/fps-counter';
export { wasmUrl as coreDevWasmUrl } from '../wasm-asset-core-dev';

import { loadEngineGlue, type InitializedWasm } from '../wasm-loader';

/** Load and instantiate the optional `core-dev` WASM build (`dev-tools` TLV inspection). */
export function loadCoreDevWasm(): Promise<InitializedWasm> {
  return loadEngineGlue('core-dev');
}
