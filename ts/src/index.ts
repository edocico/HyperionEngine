/// <reference types="@webgpu/types" preserve="true" />

export { Hyperion } from './hyperion';
export type {
  HyperionConfig,
  ResolvedConfig,
  HyperionStats,
  MemoryStats,
  CompactOptions,
  TextureHandle,
  TextureAddressMode,
  TextureColorSpace,
  DynamicTextureSource,
  TextureRegion,
  LoadTextureOptions,
  TextureInfo,
  TiledTexture,
  TiledTextureTile,
  StandaloneTexture,
  KTX2Variants,
  TonemapMode,
  PostProcessingOptions,
  OutlineStyleOptions,
  SpawnOptions,
  PhysicsConfigOptions,
  ResolvedPhysicsConfig,
  WebGpuUnavailableReason,
  RenderMode,
  LoopConfigUpdate,
  EntityIdReusePolicy,
  SnapshotTextureRecord,
  HyperionSnapshot,
  WorkerTransport,
  ActiveTransport,
} from './types';
export {
  diagnoseCrossOriginIsolation,
  probeWebGpuInWorker,
} from './capabilities';
export type { CrossOriginDiagnostics } from './capabilities';
export {
  GpuStateJournal,
  reconstructWorldFromShadow,
  cloneCanvasForFallback,
  classifyWorkerError,
} from './resilience';
export type {
  WorkerErrorKind,
  WorkerErrorEvent,
  WorkerRecoveredEvent,
  DeviceRecoveredEvent,
} from './resilience';
export {
  WebGpuUnavailableError,
  tonemapModeToIndex,
  FIXED_TIMESTEP,
  serializeSnapshot,
  deserializeSnapshot,
} from './types';
export type { BackpressureMode } from './backpressure';
export { withNearestFilter, packTextureIndex, unpackTextureIndex } from './texture-manager';
export {
  WasmBuildError,
  WorkerStartError,
  loadEngineGlue,
  featuresOf,
  PHYSICS_EXPORTS,
} from './wasm-loader';
export type {
  WasmBuild,
  WasmFeatures,
  WasmBuildErrorReason,
  InitializedWasm,
  WasmLoader,
} from './wasm-loader';
export type { HyperionPlugin } from './plugin';
export type { HookPhase, HookFn } from './game-loop';
export type { SystemViews } from './system-views';
export { EntityHandle } from './entity-handle';
export type { GradientStop, GradientOptions, EntityHierarchyHooks, EntityReadbackContext } from './entity-handle';
export { subRectUv, gridFrameUv, packShelfRects, tileGridLayout } from './sprite-atlas';
export type { UvRect, PixelRegion, AtlasItemInput, AtlasPlacement, AtlasPackResult, TileGridCell, TileGridLayout } from './sprite-atlas';
export { RawAPI } from './raw-api';
export { CameraAPI } from './camera-api';
export { perspective, type ProjectionMode } from './camera';
export { SelectionManager } from './selection';
export type { SelectionChangeEvent, SelectionChangeCallback, SelectionBounds } from './selection';
export type { OutlineOptions } from './renderer';
export { RenderPrimitiveType } from './entity-handle';
export { InputManager } from './input-manager';
export type {
  AttachOptions,
  KeyCallback,
  KeyEventCallback,
  KeyEventRecord,
  ClickCallback,
  ContextMenuCallback,
  PointerMoveCallback,
  PointerButtonCallback,
  PointerEventInfo,
  PointerLockCallback,
  ScrollCallback,
  DragCallback,
  DragEventRecord,
  GestureCallback,
  ModifierState,
  ActivePointer,
  GestureState,
  Unsubscribe,
} from './input-manager';
export { TextInputController } from './input-ime';
export type {
  TextInputUnsubscribe,
  TextInputEvent,
  CompositionUpdateEvent,
  BeforeInputEvent,
  TextInputOptions,
} from './input-ime';
export { GamepadManager, applyAxialDeadzone, applyRadialDeadzone } from './gamepad';
export type {
  GamepadUnsubscribe,
  GamepadButtonLike,
  GamepadHapticActuatorLike,
  GamepadLike,
  GamepadSnapshot,
  VibrateOptions,
  GamepadManagerOptions,
  GamepadEventCallback,
} from './gamepad';
export { ActionMap } from './action-map';
export type {
  InputBinding,
  Axis1DSpec,
  Axis2DSpec,
  ActionContextOptions,
  SerializedActionMap,
  ActionInputSource,
} from './action-map';
export { hitTestRay, hitTestEntityAnalytic, worldToEntityLocal } from './hit-tester';
export type { Ray, AnalyticHitOptions } from './hit-tester';
export { PickingSystem } from './picking-system';
export type {
  PickHit,
  PickOptions,
  PickQueryOptions,
  GpuPickOptions,
  EntityPointerEvent,
  EntityPointerCallback,
  PointerEventType,
} from './picking-system';
export { GpuPicker, alignBytesPerRow, decodePickReadback } from './render/gpu-picker';
export type { GpuPickRequest, GpuPickFrame } from './render/gpu-picker';
export { ImmediateState } from './immediate-state';
export type { ImmediateTransformOptions, ImmediateOverrideRecord } from './immediate-state';
export { CameraSyncRing } from './camera-sync-ring';
export type { FontAtlas, GlyphMetrics } from './text/font-atlas';
export { loadFontAtlas, parseFontAtlas, getKerning } from './text/font-atlas';
export { layoutText, layoutRichText, hitTestText, getSelectionRects } from './text/text-layout';
export type {
  LayoutGlyph,
  LayoutLine,
  SelectionRect,
  TextAlign,
  TextLayoutOptions,
  TextLayoutResult,
  TextSpan,
  TextVerticalAlign,
} from './text/text-layout';
export { DynamicGlyphAtlas, compute2dEdtSdf, isColorEmojiCodePoint } from './text/dynamic-glyph-atlas';
export type { DynamicGlyphAtlasOptions } from './text/dynamic-glyph-atlas';
export { TextManager, packMsdfEffects } from './text/text-manager';
export type { TextOptions, TextGlyphHost, GlyphEntityAdapter } from './text/text-manager';
export { AudioManager } from './audio-manager';
export type { AudioState, AudioManagerOptions } from './audio-manager';
export { AudioMixer, scheduleGainRamp } from './audio-mixer';
export { PlaybackEngine, computeDopplerRatio } from './playback-engine';
export type { EntityPositionResolver, PlaybackEngineOptions } from './playback-engine';
export { SoundRegistry } from './sound-registry';
export type {
  AudioDecoder,
  AudioFetcher,
  MediaElementFactory,
  StreamVoiceSlot,
  SoundEntry,
  BufferSoundEntry,
  StreamSoundEntry,
} from './sound-registry';
export {
  generateImpulseResponse,
  BiquadFilterEffect,
  ConvolverEffect,
  DynamicsCompressorEffect,
  CustomNodeEffect,
} from './audio-dsp';
export type {
  ProceduralReverbOptions,
  BiquadFilterOptions,
  ConvolverOptions,
  CompressorOptions,
  CustomNodeEffectOptions,
  CustomAudioNodePair,
} from './audio-dsp';
export {
  HYPERION_DSP_PROCESSOR_NAME,
  HYPERION_DSP_WORKLET_SOURCE,
  processHyperionDspSample,
  loadAudioWasmBytes,
  clearAudioWasmCache,
  isAudioWorkletSupported,
  registerHyperionWorklet,
  loadWorkletModule,
  HyperionWorkletEffect,
} from './audio-worklet';
export type {
  WorkletBackendMode,
  ActiveWorkletBackend,
  SvfFilterMode,
  WorkletDspOptions,
  HyperionDspParams,
  HyperionDspSampleState,
  WorkletMeterData,
} from './audio-worklet';
export type {
  SoundHandle,
  PlaybackId,
  BuiltInBusName,
  AudioBusName,
  FadeCurve,
  DistanceModel,
  SpatialPanningMode,
  VoiceStealPolicy,
  PlaybackEndReason,
  PlaybackEndedCallback,
  EntityRef,
  SoundLoadOptions,
  StreamLoadOptions,
  SoundPolicy,
  AudioBusOptions,
  AudioBusState,
  FadeOptions,
  EntityAttachOptions,
  PlaybackSpatialOptions,
  AudioEffect,
  PlaybackOptions,
  CrossfadeOptions,
  SpatialConfig,
  ResolvedSpatialConfig,
} from './audio-types';
export {
  BUILT_IN_BUSES,
  DEFAULT_PLAYBACK_OPTIONS,
  DEFAULT_SPATIAL_CONFIG,
  resolveFullSpatialConfig,
  resolveEntityRefId,
} from './audio-types';

// Plugin system v3 (C4.5)
export type { PluginCleanup, PluginUninstallOptions } from './plugin';
export { PluginContext } from './plugin-context';
export type {
  PluginSystemsAPI,
  PluginRenderingAPI,
  PluginGpuAPI,
  PluginStorageAPI,
  PluginEventAPI,
  PluginInputAPI,
  WorkerRenderingBridge,
} from './plugin-context';
export { EventBus, type HyperionEventMap } from './event-bus';
export { MaterialRegistry, composeMaterialShader, composeCustomPrimitiveShader } from './render/material-registry';
export type { MaterialDescriptor } from './render/material-registry';
export { CustomPostProcessPass, composeCustomPostShader } from './render/passes/custom-post-pass';
export type {
  BlendModeName,
  CanvasAlphaMode,
  ClipRect,
  StencilConfig,
  StencilMode,
  CameraViewport,
  RenderTargetHandle,
  RenderTargetOptions,
  MeshHandle,
  MeshData,
  VectorCap,
  VectorJoin,
  Gradient2Options,
  RoundedRectOptions,
  CircleArcOptions,
  NineSliceOptions,
  PolylineOptions,
  CubicBezierOptions,
  PolygonOptions,
  SvgPathOptions,
} from './types';

// 2D Vector Geometry & Mesh2D helpers (C5.1)
export {
  linearSrgbToOklab,
  oklabToLinearSrgb,
  srgbToOklab,
  packAlphaPair,
  rasterizeGradientLut,
} from './vector/gradient-lut';
export { triangulatePolygon, buildPolygonMesh } from './vector/triangulate';
export { buildPolylineMesh } from './vector/polyline';
export {
  flattenCubicBezier,
  flattenQuadraticBezier,
  parseSvgPath,
  buildSvgPathMesh,
} from './vector/svg-path';
export { MeshManager, MESH2D_VERTEX_STRIDE_FLOATS, MESH2D_VERTEX_STRIDE_BYTES } from './render/mesh-manager';

// Profiler
export { ProfilerOverlay } from './profiler';
export type { ProfilerConfig, ProfilerExtraStats } from './profiler';

// Rendering passes
export type { RenderPass, FrameState } from './render/render-pass';
export type { ResourcePool } from './render/resource-pool';
export type { BloomConfig } from './render/passes/bloom-pass';
export type { PassTiming, GpuFrameTiming } from './render/gpu-profiler';
export { SCENE_HDR_FORMAT, JFA_FORMAT, SDF_SEED_FORMAT, SDF_FORMAT } from './render/formats';

// GPU Particle System
export type {
  ParticleAttractor,
  ParticleBlendMode,
  ParticleBurst,
  ParticleColorStop,
  ParticleEmissionShape,
  ParticleEmitterConfig,
  ParticleFlipbookConfig,
  ParticleHandle,
  ParticleSizeStop,
  ParticleSpace,
  ParticleTurbulence,
} from './particle-types';
export { DEFAULT_PARTICLE_CONFIG, PARTICLE_STRIDE_BYTES, PARTICLE_STRIDE_FLOATS } from './particle-types';

// KTX2 / Compressed Textures
export { parseKTX2, isKTX2, VK_FORMAT } from './ktx2-parser';
export type { KTX2Container } from './ktx2-parser';
export { BasisTranscoder } from './basis-transcoder';
export type { TranscodeTarget, TranscodeResult, TranscodeMipResult } from './basis-transcoder';
export { BasisWorkerPool } from './basis-worker-pool';
export { KTX2StreamLoader } from './ktx2-stream-loader';
export type { KTX2StreamHeader, KTX2LevelInfo } from './ktx2-stream-loader';
export { StreamingScheduler, DEFAULT_STREAMING_CONFIG } from './texture-streaming';
export type { StreamingConfig, TextureStreamState } from './texture-streaming';
export { detectCompressedFormat, detectSizedBindingArrays } from './capabilities';
export type { SizedBindingArraySupport } from './capabilities';

// Prefabs
export type { PrefabTemplate, PrefabNode, SpawnOverrides } from './prefab/types';
export { PrefabInstance } from './prefab/instance';
export { PrefabRegistry } from './prefab/registry';
export { PRIM_PARAMS_SCHEMA, resolvePrimParams, packRgb24 } from './prim-params-schema';

// Example plugins
export { fpsCounterPlugin } from './plugins/fps-counter';

// Debug tools
export { boundsVisualizerPlugin } from './debug/bounds-visualizer';
export { physicsDebugPlugin } from './debug/physics-debug';
export type { PhysicsDebugOptions } from './debug/physics-debug';
export { ecsInspectorPlugin, parseTLV, COMPONENT_NAMES } from './debug/ecs-inspector';
export type { EcsInspectorOptions, ParsedComponent } from './debug/ecs-inspector';
export { DebugLinePass, LineBatchPass } from './render/passes/debug-line-pass';
export type { BoundsVisualizerOptions } from './debug/bounds-visualizer';

// Replay / Time-Travel (Phase 10c + C10.1)
export {
  CommandTapeRecorder,
  deserializeCommandTape,
  serializeCommandTapeJson,
  serializeCommandTapeBinary,
  deserializeCommandTapeBinary,
} from './replay/command-tape';
export type { CommandTape, TapeEntry, CommandTapeRecorderConfig } from './replay/command-tape';
export { ReplayPlayer, checkTapeCompatibility, serializeTapeBatch } from './replay/replay-player';
export type { ReplayCallbacks, TapeMismatch, ReplayPlayerOptions } from './replay/replay-player';
export { SnapshotManager } from './replay/snapshot-manager';
export type { SnapshotEntry, SnapshotManagerConfig } from './replay/snapshot-manager';

// HMR State Preservation (Phase 10c + C10.4)
export { createHotSystem } from './hmr/hot-system';
export type { HotSystemConfig, HotSystemHandle, HotSystemEngineTarget, ViteHotModule } from './hmr/hot-system';

// Physics API (Phase 15c + C6.2)
export { PhysicsAPI } from './physics-api';
export type {
  CollisionEvent,
  ContactForceEvent,
  DetailedContactEvent,
  BrokenJointEvent,
  CharacterDetail,
  BodyState,
  ShapeCastHit,
  PointProjection,
  DistanceResult,
  CombineRule,
  MotorModel,
  ExtendedBodyType,
  IntegrationParamsConfig,
  ColliderExConfig,
  CharacterControllerExConfig,
  RaycastHit,
  JointHandle,
  CharacterControllerConfig,
  PhysicsPort,
} from './physics-api';
export {
  drainCollisionEvents,
  drainContactForceEvents,
  drainDetailedContacts,
  drainBrokenJoints,
  drainCharacterDetails,
  DETAILED_FLAG_STARTED,
  DETAILED_FLAG_STOPPED,
  DETAILED_FLAG_SENSOR,
  DETAILED_FLAG_REMOVED,
  DETAILED_FLAG_FORCE,
  DETAILED_FLAG_TICK_DELIMITER,
  COMBINE_RULE_IDS,
  MOTOR_MODEL_IDS,
} from './physics-api';
export {
  EMPTY_PHYSICS_FRAME,
  DETAILED_CONTACT_RECORD_BYTES,
  BROKEN_JOINT_RECORD_BYTES,
  CHARACTER_DETAIL_RECORD_BYTES,
  PHYSICS_SHAPE_KIND,
} from './physics-wire';
export type { PhysicsFrame, PhysicsQueryOptions, PhysicsQueryRequest, PhysicsQueryResponse } from './physics-wire';

// 2D lighting (Phase 17)
export { LightingAPI, DEFAULT_LIGHTING_QUALITY } from './lighting-api';
export type { LightingBackend, LightingQuality } from './lighting-api';
export type { LightOptions, LightType, LightBlendMode } from './entity-handle';

// Color space & texture format helpers (C3.1)
export {
  srgbToLinear,
  linearToSrgb,
  srgbRgbToLinear,
  linearRgbToSrgb,
  premultiplyRgba8Srgb,
  premultiplyRgba8Linear,
  SCENE_CLEAR_SRGB,
  SCENE_CLEAR_LINEAR,
} from './color';
export { toSrgbFormat, toUnormFormat, isCompressedFormat } from './render/formats';
