/**
 * Modular Audio 2.0 & Rust/WASM AudioWorklet DSP subpath (`hyperion-engine/audio`).
 */
export { AudioManager } from '../audio-manager';
export type { AudioState, AudioManagerOptions } from '../audio-manager';
export { AudioMixer, scheduleGainRamp } from '../audio-mixer';
export { PlaybackEngine, computeDopplerRatio } from '../playback-engine';
export type { EntityPositionResolver, PlaybackEngineOptions } from '../playback-engine';
export { SoundRegistry } from '../sound-registry';
export type {
  AudioDecoder,
  AudioFetcher,
  MediaElementFactory,
  StreamVoiceSlot,
  SoundEntry,
  BufferSoundEntry,
  StreamSoundEntry,
} from '../sound-registry';
export {
  generateImpulseResponse,
  BiquadFilterEffect,
  ConvolverEffect,
  DynamicsCompressorEffect,
  CustomNodeEffect,
} from '../audio-dsp';
export type {
  ProceduralReverbOptions,
  BiquadFilterOptions,
  ConvolverOptions,
  CompressorOptions,
  CustomNodeEffectOptions,
  CustomAudioNodePair,
} from '../audio-dsp';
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
} from '../audio-worklet';
export type {
  WorkletBackendMode,
  ActiveWorkletBackend,
  SvfFilterMode,
  WorkletDspOptions,
  HyperionDspParams,
  HyperionDspSampleState,
  WorkletMeterData,
} from '../audio-worklet';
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
} from '../audio-types';
export {
  BUILT_IN_BUSES,
  DEFAULT_PLAYBACK_OPTIONS,
  DEFAULT_SPATIAL_CONFIG,
  resolveFullSpatialConfig,
  resolveEntityRefId,
} from '../audio-types';
export { wasmUrl as audioWasmUrl } from '../wasm-asset-audio';
