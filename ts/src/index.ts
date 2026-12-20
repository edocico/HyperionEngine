/// <reference types="@webgpu/types" preserve="true" />

// ── Core Facade & Types ─────────────────────────────────────────────
export { Hyperion } from './hyperion';
export {
  WebGpuUnavailableError,
  tonemapModeToIndex,
  FIXED_TIMESTEP,
  serializeSnapshot,
  deserializeSnapshot,
} from './types';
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

// ── Capabilities, Resilience & WASM Loader ──────────────────────────
export {
  diagnoseCrossOriginIsolation,
  probeWebGpuInWorker,
  detectCompressedFormat,
  detectSizedBindingArrays,
} from './capabilities';
export type { CrossOriginDiagnostics, SizedBindingArraySupport } from './capabilities';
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
export type { BackpressureMode } from './backpressure';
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

// ── ECS, Camera, Input & Picking ────────────────────────────────────
export { EntityHandle, RenderPrimitiveType } from './entity-handle';
export type {
  GradientStop,
  GradientOptions,
  EntityHierarchyHooks,
  EntityReadbackContext,
  LightOptions,
  LightType,
  LightBlendMode,
} from './entity-handle';
export { RawAPI } from './raw-api';
export { CameraAPI } from './camera-api';
export { perspective, type ProjectionMode } from './camera';
export { CameraSyncRing } from './camera-sync-ring';
export { SelectionManager } from './selection';
export type { SelectionChangeEvent, SelectionChangeCallback, SelectionBounds } from './selection';
export { ImmediateState } from './immediate-state';
export type { ImmediateTransformOptions, ImmediateOverrideRecord } from './immediate-state';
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

// ── Textures, Atlases & Color ───────────────────────────────────────
export { withNearestFilter, packTextureIndex, unpackTextureIndex } from './texture-manager';
export { subRectUv, gridFrameUv, packShelfRects, tileGridLayout } from './sprite-atlas';
export type {
  UvRect,
  PixelRegion,
  AtlasItemInput,
  AtlasPlacement,
  AtlasPackResult,
  TileGridCell,
  TileGridLayout,
} from './sprite-atlas';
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
export { toSrgbFormat, toUnormFormat, isCompressedFormat, SCENE_HDR_FORMAT, JFA_FORMAT, SDF_SEED_FORMAT, SDF_FORMAT } from './render/formats';

// ── Rendering, Materials, Vectors & Particles ───────────────────────
export type { OutlineOptions } from './renderer';
export type { RenderPass, FrameState } from './render/render-pass';
export type { ResourcePool } from './render/resource-pool';
export type { BloomConfig } from './render/passes/bloom-pass';
export type { PassTiming, GpuFrameTiming } from './render/gpu-profiler';
export { MaterialRegistry, composeMaterialShader, composeCustomPrimitiveShader } from './render/material-registry';
export type { MaterialDescriptor } from './render/material-registry';
export { CustomPostProcessPass, composeCustomPostShader } from './render/passes/custom-post-pass';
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

// ── Text & MSDF ─────────────────────────────────────────────────────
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

// ── Plugins, Events & Prefabs ───────────────────────────────────────
export type { HyperionPlugin, PluginCleanup, PluginUninstallOptions } from './plugin';
export type { HookPhase, HookFn } from './game-loop';
export type { SystemViews } from './system-views';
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
} from './prefab/types';
export { MAX_PREFAB_DEPTH, validateTemplate, mergePrefabNode } from './prefab/types';
export { PrefabInstance } from './prefab/instance';
export { PrefabRegistry, applyPrefabNode } from './prefab/registry';
export type { TextureKeyResolver } from './prefab/registry';
export {
  AssetManager,
  Assets,
  AssetFetchClient,
  AssetHttpError,
  inferAssetDescriptor,
  createAbortError,
} from './assets';
export type {
  AssetHost,
  FetchBytesOptions,
  FetchBytesResult,
  AssetKind,
  AssetDescriptorBase,
  TextureAssetDescriptor,
  Ktx2AssetDescriptor,
  AudioAssetDescriptor,
  AudioStreamAssetDescriptor,
  FontAssetDescriptor,
  JsonAssetDescriptor,
  TextAssetDescriptor,
  BinaryAssetDescriptor,
  PrefabAssetDescriptor,
  SceneAssetDescriptor,
  AssetDescriptor,
  AssetBundleManifest,
  AssetManifest,
  RetryPolicy,
  HeadersProvider,
  AssetManagerOptions,
  AssetProgressEvent,
  BundleLoadOptions,
  FontAssetResult,
} from './assets';
export {
  SceneManager,
  instantTransition,
  createFadeTransition,
  createCrossfadeTransition,
  serializeScene,
  serializeSceneJson,
  parseSceneJson,
  validateSerializedScene,
  saveSceneWithSnapshot,
  restoreSceneSnapshot,
  deserializeScene,
  bytesToBase64,
  base64ToBytes,
} from './scene';
export type {
  FadeTransitionOptions,
  CrossfadeTransitionOptions,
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
} from './scene';
export { PRIM_PARAMS_SCHEMA, resolvePrimParams, packRgb24 } from './prim-params-schema';
export { fpsCounterPlugin } from './plugins/fps-counter';

// ── Modular Domain Re-Exports (also available via subpath imports) ──
export {
  AudioManager,
  AudioMixer,
  scheduleGainRamp,
  PlaybackEngine,
  computeDopplerRatio,
  SoundRegistry,
  generateImpulseResponse,
  BiquadFilterEffect,
  ConvolverEffect,
  DynamicsCompressorEffect,
  CustomNodeEffect,
  HYPERION_DSP_PROCESSOR_NAME,
  HYPERION_DSP_WORKLET_SOURCE,
  processHyperionDspSample,
  loadAudioWasmBytes,
  clearAudioWasmCache,
  isAudioWorkletSupported,
  registerHyperionWorklet,
  loadWorkletModule,
  HyperionWorkletEffect,
  BUILT_IN_BUSES,
  DEFAULT_PLAYBACK_OPTIONS,
  DEFAULT_SPATIAL_CONFIG,
  resolveFullSpatialConfig,
  resolveEntityRefId,
} from './subpaths/audio';
export type {
  AudioState,
  AudioManagerOptions,
  EntityPositionResolver,
  PlaybackEngineOptions,
  AudioDecoder,
  AudioFetcher,
  MediaElementFactory,
  StreamVoiceSlot,
  SoundEntry,
  BufferSoundEntry,
  StreamSoundEntry,
  ProceduralReverbOptions,
  BiquadFilterOptions,
  ConvolverOptions,
  CompressorOptions,
  CustomNodeEffectOptions,
  CustomAudioNodePair,
  WorkletBackendMode,
  ActiveWorkletBackend,
  SvfFilterMode,
  WorkletDspOptions,
  HyperionDspParams,
  HyperionDspSampleState,
  WorkletMeterData,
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
} from './subpaths/audio';
export {
  parseKTX2,
  isKTX2,
  VK_FORMAT,
  BasisTranscoder,
  BasisWorkerPool,
  KTX2StreamLoader,
  StreamingScheduler,
  DEFAULT_STREAMING_CONFIG,
} from './subpaths/basis';
export type {
  KTX2Container,
  TranscodeTarget,
  TranscodeResult,
  TranscodeMipResult,
  KTX2StreamHeader,
  KTX2LevelInfo,
  StreamingConfig,
  TextureStreamState,
} from './subpaths/basis';
export {
  ProfilerOverlay,
  boundsVisualizerPlugin,
  physicsDebugPlugin,
  debugCameraPlugin,
  ecsInspectorPlugin,
  parseTLV,
  COMPONENT_NAMES,
  DebugLinePass,
  LineBatchPass,
  createHotSystem,
} from './subpaths/debug';
export type {
  ProfilerConfig,
  ProfilerExtraStats,
  BoundsVisualizerOptions,
  PhysicsDebugOptions,
  DebugCameraOptions,
  EcsInspectorOptions,
  ParsedComponent,
  HotSystemConfig,
  HotSystemHandle,
  HotSystemEngineTarget,
  ViteHotModule,
} from './subpaths/debug';
export {
  CommandTapeRecorder,
  deserializeCommandTape,
  serializeCommandTapeJson,
  serializeCommandTapeBinary,
  deserializeCommandTapeBinary,
  ReplayPlayer,
  checkTapeCompatibility,
  serializeTapeBatch,
  SnapshotManager,
} from './subpaths/replay';
export type {
  CommandTape,
  TapeEntry,
  CommandTapeRecorderConfig,
  ReplayCallbacks,
  TapeMismatch,
  ReplayPlayerOptions,
  SnapshotEntry,
  SnapshotManagerConfig,
} from './subpaths/replay';
export {
  PhysicsAPI,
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
  EMPTY_PHYSICS_FRAME,
  DETAILED_CONTACT_RECORD_BYTES,
  BROKEN_JOINT_RECORD_BYTES,
  CHARACTER_DETAIL_RECORD_BYTES,
  PHYSICS_SHAPE_KIND,
} from './subpaths/physics';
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
  PhysicsFrame,
  PhysicsQueryOptions,
  PhysicsQueryRequest,
  PhysicsQueryResponse,
} from './subpaths/physics';
export { LightingAPI, DEFAULT_LIGHTING_QUALITY } from './subpaths/lighting';
export type { LightingBackend, LightingQuality } from './subpaths/lighting';
