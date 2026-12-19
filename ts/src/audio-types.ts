/** Opaque handle to a loaded sound. Returned by SoundRegistry.load() / loadStream(). */
export type SoundHandle = number & { readonly __brand: 'SoundHandle' };

/** Opaque handle to an active playback. Returned by PlaybackEngine.play(). */
export type PlaybackId = number & { readonly __brand: 'PlaybackId' };

/** Built-in hierarchical mixer buses. */
export type BuiltInBusName = 'master' | 'music' | 'sfx' | 'ui';

/** Bus name (built-in or custom). */
export type AudioBusName = BuiltInBusName | (string & {});

/** Built-in mixer bus list in creation order. */
export const BUILT_IN_BUSES = ['master', 'music', 'sfx', 'ui'] as const;

/** Automation ramp curve used for fades and crossfades. */
export type FadeCurve = 'linear' | 'exponential' | 'smooth';

/** Distance attenuation model for spatialized sounds. */
export type DistanceModel = 'hyperion' | 'inverse' | 'linear' | 'exponential';

/** Spatial panning algorithm (`stereo` uses StereoPannerNode; `hrtf`/`equalpower` use PannerNode). */
export type SpatialPanningMode = 'stereo' | 'hrtf' | 'equalpower';

/** Policy applied when a voice limit (global, per-bus, or per-sound) is reached. */
export type VoiceStealPolicy = 'oldest' | 'quietest' | 'lowest-priority' | 'reject';

/** Reason why a playback finished. */
export type PlaybackEndReason = 'ended' | 'stopped' | 'evicted';

/** Callback fired once when a playback ends, is stopped, or is evicted. */
export type PlaybackEndedCallback = (id: PlaybackId, reason: PlaybackEndReason) => void;

/** Entity ID or handle-like reference for spatial attachment. */
export type EntityRef = number | { readonly id: number };

/** Options for loading a decoded AudioBuffer sound. */
export interface SoundLoadOptions {
  /** Default mixer bus used when playing this sound. Default: `'sfx'`. */
  bus?: AudioBusName;
}

/** Options for loading a streaming HTMLAudioElement sound. */
export interface StreamLoadOptions {
  /** Default mixer bus used when playing this stream. Default: `'music'`. */
  bus?: AudioBusName;
  /** HTMLAudioElement preload attribute. Default: `'metadata'`. */
  preload?: 'none' | 'metadata' | 'auto';
  /**
   * CORS mode for the underlying `HTMLAudioElement`.
   * Defaults to `'anonymous'` for non-`blob:`/`data:` URLs (COEP compatibility).
   */
  crossOrigin?: string | null;
  /** Wait for the `loadedmetadata` event before resolving. Default: `false`. */
  waitForMetadata?: boolean;
}

/** Per-sound voice limiting and cooldown policy. */
export interface SoundPolicy {
  /** Max concurrent active instances of this sound (`null` = unlimited). */
  maxVoices?: number | null;
  /** Minimum interval in seconds between consecutive triggers of this sound. */
  cooldown?: number;
  /** Policy when `maxVoices` is exceeded. */
  stealPolicy?: VoiceStealPolicy;
  /** Default priority assigned to playbacks of this sound. */
  priority?: number;
}

/** Options for creating a custom mixer bus. */
export interface AudioBusOptions {
  /** Parent bus name. Default: `'master'`. */
  parent?: AudioBusName;
  /** Initial bus gain (`[0, 1]`). Default: `1`. */
  volume?: number;
  /** Initial mute state. Default: `false`. */
  muted?: boolean;
  /** Optional per-bus voice cap (`null` = unlimited). */
  maxVoices?: number | null;
  /** Voice-stealing policy when per-bus voice cap is reached. */
  stealPolicy?: VoiceStealPolicy;
}

/** Snapshot of a mixer bus state. */
export interface AudioBusState {
  readonly name: string;
  readonly parent: string | null;
  readonly volume: number;
  readonly effectiveVolume: number;
  readonly muted: boolean;
  readonly solo: boolean;
  readonly activeCount: number;
  readonly maxVoices: number | null;
  readonly stealPolicy: VoiceStealPolicy;
  readonly effectCount: number;
}

/** Options for fading a single playback volume. */
export interface FadeOptions {
  /** Ramp curve. Default: `'smooth'`. */
  curve?: FadeCurve;
  /** Stop the playback automatically once the fade completes. Default: `false`. */
  stopOnComplete?: boolean;
}

/** Options for attaching a playback to an entity. */
export interface EntityAttachOptions {
  offsetX?: number;
  offsetY?: number;
  offsetZ?: number;
  /** Stop the playback if the attached entity is destroyed. Default: `true`. */
  stopOnDestroy?: boolean;
}

/** Per-playback spatialization overrides. */
export interface PlaybackSpatialOptions {
  mode?: SpatialPanningMode;
  distanceModel?: DistanceModel;
  panSpread?: number;
  refDistance?: number;
  rolloff?: number;
  maxDistance?: number;
  coneInnerAngle?: number;
  coneOuterAngle?: number;
  coneOuterGain?: number;
  dopplerFactor?: number;
}

/** Common interface for DSP effects insertable onto a mixer bus or playback. */
export interface AudioEffect {
  readonly id: string;
  readonly kind: 'biquad' | 'convolver' | 'compressor' | 'worklet' | 'custom';
  readonly input: AudioNode;
  readonly output: AudioNode;
  readonly bypass: boolean;
  setBypass(bypass: boolean): void;
  destroy(): void;
}

/** Options for starting a sound playback. */
export interface PlaybackOptions {
  /** Volume multiplier (0 = silent, 1 = full). Default: 1. */
  volume?: number;
  /** Pitch multiplier (0.5 = half speed, 2 = double). Default: 1. */
  pitch?: number;
  /** Whether to loop the sound. Default: false. */
  loop?: boolean;
  /** Target mixer bus (defaults to sound's default bus, or `'master'` on raw `PlaybackEngine.play`). */
  bus?: AudioBusName;
  /** Start offset inside the buffer/stream in seconds. Default: `0`. */
  offset?: number;
  /** Absolute `AudioContext.currentTime` timestamp to start at. */
  when?: number;
  /** Relative delay in seconds from `AudioContext.currentTime` before starting. */
  delay?: number;
  /** Loop start point in seconds. */
  loopStart?: number;
  /** Loop end point in seconds. */
  loopEnd?: number;
  /** Fade-in duration in seconds. */
  fadeIn?: number;
  /** Fade-in curve. Default: `'smooth'`. */
  fadeCurve?: FadeCurve;
  /** Voice-stealing priority (higher wins). Default: `0`. */
  priority?: number;
  /** Initial world position (applied immediately before start to prevent clicks/pops). */
  position?: readonly [number, number] | readonly [number, number, number];
  /** Initial world velocity used for Doppler calculations. */
  velocity?: readonly [number, number] | readonly [number, number, number];
  /** Initial forward orientation vector (used with PannerNode directional cones). */
  orientation?: readonly [number, number, number];
  /** Per-playback spatial settings overriding global `SpatialConfig`. */
  spatial?: PlaybackSpatialOptions;
  /** Optional entity reference to track automatically every tick. */
  entity?: EntityRef;
  /** Local world-space offset added to the attached entity's position. */
  entityOffset?: readonly [number, number] | readonly [number, number, number];
  /** Whether destroying the attached entity stops this playback. Default: `true`. */
  stopOnEntityDestroy?: boolean;
  /** Optional per-playback DSP effects inserted between panner and bus. */
  effects?: readonly AudioEffect[];
  /** Callback fired once when the playback ends, stops, or is evicted. */
  onEnded?: PlaybackEndedCallback;
}

/** Options for crossfading from an active playback to a new sound. */
export interface CrossfadeOptions extends PlaybackOptions {
  /** Fade curve applied to both outgoing and incoming playbacks. Default: `'smooth'`. */
  curve?: FadeCurve;
  /** Automatically stop the outgoing playback after fade-out completes. Default: `true`. */
  stopFrom?: boolean;
}

/** Spatial audio configuration for distance attenuation, panning, cones, and Doppler. */
export interface SpatialConfig {
  /** World-unit distance at which pan reaches +/-1 (hard left/right). Default: 20. */
  panSpread: number;
  /** Distance rolloff factor for volume attenuation. Default: 10. */
  rolloff: number;
  /** Maximum audible distance. Sounds beyond this are silent. Default: 100. */
  maxDistance: number;
  /** Panning algorithm (`'stereo'`, `'hrtf'`, `'equalpower'`). Default: `'stereo'`. */
  mode?: SpatialPanningMode;
  /** Distance attenuation curve (`'hyperion'`, `'inverse'`, `'linear'`, `'exponential'`). Default: `'hyperion'`. */
  distanceModel?: DistanceModel;
  /** Reference distance where attenuation begins. Default: `1`. */
  refDistance?: number;
  /** Doppler shift multiplier (`0` disables Doppler). Default: `0`. */
  dopplerFactor?: number;
  /** Speed of sound in world units per second. Default: `343.3`. */
  speedOfSound?: number;
  /** Inner cone angle in degrees (full volume). Default: `360`. */
  coneInnerAngle?: number;
  /** Outer cone angle in degrees. Default: `360`. */
  coneOuterAngle?: number;
  /** Gain outside the outer cone (`[0, 1]`). Default: `0`. */
  coneOuterGain?: number;
}

/** Fully resolved spatial audio configuration including Audio 2.0 defaults. */
export interface ResolvedSpatialConfig {
  panSpread: number;
  rolloff: number;
  maxDistance: number;
  mode: SpatialPanningMode;
  distanceModel: DistanceModel;
  refDistance: number;
  dopplerFactor: number;
  speedOfSound: number;
  coneInnerAngle: number;
  coneOuterAngle: number;
  coneOuterGain: number;
}

export const DEFAULT_PLAYBACK_OPTIONS: { volume: number; pitch: number; loop: boolean } = {
  volume: 1,
  pitch: 1,
  loop: false,
};

export const DEFAULT_SPATIAL_CONFIG: SpatialConfig = {
  panSpread: 20,
  rolloff: 10,
  maxDistance: 100,
};

/** Resolve a partial `SpatialConfig` with all Audio 2.0 defaults. */
export function resolveFullSpatialConfig(
  base?: Partial<SpatialConfig>,
  override?: Partial<PlaybackSpatialOptions>,
): ResolvedSpatialConfig {
  return {
    panSpread: override?.panSpread ?? base?.panSpread ?? DEFAULT_SPATIAL_CONFIG.panSpread,
    rolloff: override?.rolloff ?? base?.rolloff ?? DEFAULT_SPATIAL_CONFIG.rolloff,
    maxDistance: override?.maxDistance ?? base?.maxDistance ?? DEFAULT_SPATIAL_CONFIG.maxDistance,
    mode: override?.mode ?? base?.mode ?? 'stereo',
    distanceModel: override?.distanceModel ?? base?.distanceModel ?? 'hyperion',
    refDistance: override?.refDistance ?? base?.refDistance ?? 1,
    dopplerFactor: override?.dopplerFactor ?? base?.dopplerFactor ?? 0,
    speedOfSound: base?.speedOfSound ?? 343.3,
    coneInnerAngle: override?.coneInnerAngle ?? base?.coneInnerAngle ?? 360,
    coneOuterAngle: override?.coneOuterAngle ?? base?.coneOuterAngle ?? 360,
    coneOuterGain: override?.coneOuterGain ?? base?.coneOuterGain ?? 0,
  };
}

/** Extract the numeric entity ID from an `EntityRef`. */
export function resolveEntityRefId(entity: EntityRef): number {
  return typeof entity === 'number' ? entity : entity.id;
}
