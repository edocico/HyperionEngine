import type {
  AudioBusName,
  AudioEffect,
  CrossfadeOptions,
  DistanceModel,
  EntityAttachOptions,
  EntityRef,
  FadeCurve,
  FadeOptions,
  PlaybackEndReason,
  PlaybackEndedCallback,
  PlaybackId,
  PlaybackOptions,
  PlaybackSpatialOptions,
  ResolvedSpatialConfig,
  SoundHandle,
  SoundPolicy,
  SpatialConfig,
  VoiceStealPolicy,
} from './audio-types';
import {
  DEFAULT_PLAYBACK_OPTIONS,
  DEFAULT_SPATIAL_CONFIG,
  resolveEntityRefId,
  resolveFullSpatialConfig,
} from './audio-types';
import { AudioMixer, scheduleGainRamp } from './audio-mixer';
import type { StreamVoiceSlot } from './sound-registry';

const DEFAULT_MAX_VOICES = 64;
const STREAM_MIN_RATE = 0.0625;
const STREAM_MAX_RATE = 16;
const SPATIAL_TAU = 0.015;

export type EntityPositionResolver = (entityId: number) => readonly [number, number, number] | null;

function defaultNow(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now() / 1000;
  }
  return Date.now() / 1000;
}

function clampVolume(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

function clampPitch(p: number): number {
  if (!Number.isFinite(p)) return 1;
  return Math.max(0.01, p);
}

function clampStreamRate(p: number): number {
  if (!Number.isFinite(p)) return 1;
  return Math.max(STREAM_MIN_RATE, Math.min(STREAM_MAX_RATE, p));
}

function toVec3(
  pos: readonly [number, number] | readonly [number, number, number],
): [number, number, number] {
  return [
    Number.isFinite(pos[0]) ? pos[0] : 0,
    Number.isFinite(pos[1]) ? pos[1] : 0,
    pos.length > 2 && pos[2] !== undefined && Number.isFinite(pos[2]) ? pos[2] : 0,
  ];
}

function mapDistanceModel(model: DistanceModel): DistanceModelType {
  if (model === 'linear') return 'linear';
  if (model === 'exponential') return 'exponential';
  return 'inverse';
}

function setNodeParam(
  param: AudioParam | undefined,
  value: number,
  now: number,
  immediate: boolean,
): void {
  if (!param) return;
  if (immediate) {
    param.setValueAtTime?.(value, now);
    param.value = value;
  } else {
    param.setValueAtTime?.(param.value, now);
    if (typeof param.setTargetAtTime === 'function') {
      param.setTargetAtTime(value, now, SPATIAL_TAU);
    } else {
      param.value = value;
    }
  }
}

/**
 * Compute Doppler pitch ratio between a moving source and listener.
 * Approaches yield `> 1`, receding `< 1`, supersonic relative speeds are
 * safely clamped to `[-0.5c, +0.5c]` and the output ratio to `[0.25, 4.0]`.
 */
export function computeDopplerRatio(
  srcPos: readonly [number, number, number],
  srcVel: readonly [number, number, number],
  lstPos: readonly [number, number, number],
  lstVel: readonly [number, number, number],
  dopplerFactor: number,
  speedOfSound = 343.3,
): number {
  if (!Number.isFinite(dopplerFactor) || dopplerFactor <= 0) return 1;
  const c = Number.isFinite(speedOfSound) && speedOfSound > 0 ? speedOfSound : 343.3;
  const dx = srcPos[0] - lstPos[0];
  const dy = srcPos[1] - lstPos[1];
  const dz = srcPos[2] - lstPos[2];
  const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (dist < 1e-6) return 1;

  const invD = 1 / dist;
  const ux = dx * invD;
  const uy = dy * invD;
  const uz = dz * invD;

  // Radial velocities along the vector from listener to source.
  const vL = lstVel[0] * ux + lstVel[1] * uy + lstVel[2] * uz;
  const vS = srcVel[0] * ux + srcVel[1] * uy + srcVel[2] * uz;

  const limit = 0.5 * c;
  const dvL = Math.max(-limit, Math.min(limit, dopplerFactor * vL));
  const dvS = Math.max(-limit, Math.min(limit, dopplerFactor * vS));

  const denom = c + dvS;
  if (Math.abs(denom) < 1e-4) return 1;
  const ratio = (c + dvL) / denom;
  if (!Number.isFinite(ratio)) return 1;
  return Math.max(0.25, Math.min(4.0, ratio));
}

function computeDistanceAttenuation(
  distance: number,
  cfg: ResolvedSpatialConfig,
): number {
  const { distanceModel, refDistance, rolloff, maxDistance } = cfg;
  if (distanceModel === 'hyperion') {
    if (maxDistance <= 0 || distance >= maxDistance) return 0;
    const edgeFade = Math.max(0, 1 - distance / maxDistance);
    const rolloffAtten = rolloff > 0 ? 1 / (1 + distance / rolloff) : (distance === 0 ? 1 : 0);
    return rolloffAtten * edgeFade;
  }

  const ref = Math.max(1e-4, refDistance);
  if (distanceModel === 'linear') {
    const span = Math.max(1e-4, maxDistance - ref);
    const clampedD = Math.max(ref, Math.min(maxDistance, distance));
    return Math.max(0, 1 - (rolloff * (clampedD - ref)) / span);
  }

  if (distanceModel === 'exponential') {
    const d = Math.max(ref, distance);
    return Math.pow(d / ref, -Math.max(0, rolloff));
  }

  // 'inverse'
  const d = Math.max(ref, distance);
  const denom = ref + rolloff * (d - ref);
  return denom > 0 ? ref / denom : 0;
}

interface EntityAttachment {
  readonly entityId: number;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly offsetZ: number;
  readonly stopOnDestroy: boolean;
  prevPos: [number, number, number] | null;
}

interface ActivePlaybackBase {
  readonly id: PlaybackId;
  readonly soundHandle: SoundHandle | null;
  readonly bus: AudioBusName;
  readonly gain: GainNode;
  readonly stereoPanner: StereoPannerNode | null;
  readonly panner3d: PannerNode | null;
  readonly outputNode: AudioNode;
  readonly effects: readonly AudioEffect[];
  readonly startedSeq: number;
  readonly priority: number;
  readonly spatialOverride?: PlaybackSpatialOptions;
  baseVolume: number;
  basePitch: number;
  loop: boolean;
  loopStart: number;
  loopEnd: number;
  paused: boolean;
  position: [number, number, number] | null;
  velocity: [number, number, number];
  orientation: [number, number, number] | null;
  attachment: EntityAttachment | null;
  endedCallbacks: PlaybackEndedCallback[];
  fadeTimer: ReturnType<typeof setTimeout> | null;
  fadeToken: number;
  terminated: boolean;
}

interface ActiveBufferPlayback extends ActivePlaybackBase {
  readonly kind: 'buffer';
  readonly buffer: AudioBuffer;
  source: AudioBufferSourceNode | null;
  playAnchorCtxTime: number;
  playAnchorOffset: number;
  pausedAt: number;
}

interface ActiveStreamPlayback extends ActivePlaybackBase {
  readonly kind: 'stream';
  readonly slot: StreamVoiceSlot;
  readonly onRelease: () => void;
  pendingSeek: number | null;
  onElementEnded: () => void;
  onElementTimeUpdate: () => void;
  onElementLoadedMetadata: () => void;
  blockedByAutoplay: boolean;
}

type ActivePlayback = ActiveBufferPlayback | ActiveStreamPlayback;

export interface PlaybackEngineOptions {
  /** Monotonic clock in seconds (used for cooldowns). */
  now?: () => number;
  /** Global maximum concurrent voices (`null` = unlimited). Default: `64`. */
  maxVoices?: number | null;
  /** Default voice-stealing policy. Default: `'oldest'`. */
  stealPolicy?: VoiceStealPolicy;
}

export class PlaybackEngine {
  readonly mixer: AudioMixer;
  private readonly ctx: AudioContext;
  private readonly masterGain: GainNode;
  private readonly playbacks = new Map<PlaybackId, ActivePlayback>();
  private readonly soundPolicies = new Map<SoundHandle, SoundPolicy>();
  private readonly lastTriggerTime = new Map<SoundHandle, number>();
  private readonly nowFn: () => number;
  private nextId = 0;
  private nextSeq = 0;
  private _muted = false;
  private _preMuteVolume = 1;
  private _maxVoices: number | null;
  private _stealPolicy: VoiceStealPolicy;
  private listenerX = 0;
  private listenerY = 0;
  private listenerZ = 0;
  private listenerVel: [number, number, number] = [0, 0, 0];
  private listenerRight: [number, number, number] = [1, 0, 0];
  private spatialConfig: SpatialConfig = { ...DEFAULT_SPATIAL_CONFIG };

  constructor(ctx: AudioContext, spatial?: Partial<SpatialConfig>, opts?: PlaybackEngineOptions) {
    this.ctx = ctx;
    if (spatial) this.spatialConfig = { ...DEFAULT_SPATIAL_CONFIG, ...spatial };
    this.nowFn = opts?.now ?? defaultNow;
    this._maxVoices = opts?.maxVoices === undefined ? DEFAULT_MAX_VOICES : opts.maxVoices;
    this._stealPolicy = opts?.stealPolicy ?? 'oldest';
    this.mixer = new AudioMixer(ctx);
    this.masterGain = this.mixer.getMasterGain();
  }

  setMaxVoices(maxVoices: number | null, stealPolicy?: VoiceStealPolicy): void {
    if (maxVoices !== null && (!Number.isFinite(maxVoices) || maxVoices < 0)) {
      throw new RangeError(`maxVoices must be null or a finite number >= 0, got ${String(maxVoices)}`);
    }
    this._maxVoices = maxVoices === null ? null : Math.floor(maxVoices);
    if (stealPolicy !== undefined) {
      this._stealPolicy = stealPolicy;
    }
  }

  setSoundPolicy(handle: SoundHandle, policy: SoundPolicy): void {
    this.soundPolicies.set(handle, { ...policy });
  }

  getSoundPolicy(handle: SoundHandle): SoundPolicy | undefined {
    const p = this.soundPolicies.get(handle);
    return p ? { ...p } : undefined;
  }

  clearSoundPolicy(handle: SoundHandle): void {
    this.soundPolicies.delete(handle);
    this.lastTriggerTime.delete(handle);
  }

  setSpatialConfig(partial: Partial<SpatialConfig>): void {
    this.spatialConfig = { ...this.spatialConfig, ...partial };
    for (const [, p] of this.playbacks) {
      this.syncPannerConfig(p);
      if (p.position) this.applySpatial(p, false);
    }
  }

  /**
   * Play a decoded `AudioBuffer`. Preserves the original `PlaybackId` return type
   * for raw callers; use `playBuffered()` when sound-level policies may reject playback.
   */
  play(buffer: AudioBuffer, opts?: PlaybackOptions): PlaybackId {
    const id = this.playBuffered(buffer, null, opts);
    if (id === null) {
      throw new Error('Playback rejected by voice limit policy.');
    }
    return id;
  }

  playBuffered(
    buffer: AudioBuffer,
    soundHandle: SoundHandle | null,
    opts?: PlaybackOptions,
    resolveEntityPos?: EntityPositionResolver,
  ): PlaybackId | null {
    const o = { ...DEFAULT_PLAYBACK_OPTIONS, ...opts };
    const bus: AudioBusName = o.bus && this.mixer.hasBus(o.bus) ? o.bus : 'master';
    const policy = soundHandle !== null ? this.soundPolicies.get(soundHandle) : undefined;
    const priority = opts?.priority ?? policy?.priority ?? 0;

    if (!this.checkCooldownAndReserveVoice(soundHandle, bus, priority)) {
      return null;
    }

    const volume = clampVolume(o.volume);
    const pitch = clampPitch(o.pitch);
    const loopStart = o.loopStart !== undefined && Number.isFinite(o.loopStart) ? Math.max(0, o.loopStart) : 0;
    const loopEnd = o.loopEnd !== undefined && Number.isFinite(o.loopEnd) && o.loopEnd > loopStart ? o.loopEnd : 0;
    const duration = Number.isFinite(buffer.duration) ? buffer.duration : 0;
    const rawOffset = o.offset !== undefined && Number.isFinite(o.offset) ? Math.max(0, o.offset) : 0;
    const offset = duration > 0 ? Math.min(rawOffset, duration) : rawOffset;
    const hasCustomStart = o.when !== undefined || o.delay !== undefined || offset > 0;
    const startTime = o.when !== undefined && Number.isFinite(o.when)
      ? Math.max(this.ctx.currentTime, o.when)
      : this.ctx.currentTime + (o.delay !== undefined && Number.isFinite(o.delay) ? Math.max(0, o.delay) : 0);

    const id = this.nextId++ as PlaybackId;
    const source = this.ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = o.loop;
    if (loopStart > 0) source.loopStart = loopStart;
    if (loopEnd > 0) source.loopEnd = loopEnd;
    source.playbackRate.value = pitch;

    // Create playback gain BEFORE resolving lazy bus GainNodes so createGain()
    // call index 1 remains the first playback gain (preserving unit test contracts).
    const gain = this.ctx.createGain();
    const spatialCfg = resolveFullSpatialConfig(this.spatialConfig, opts?.spatial);
    const { stereoPanner, panner3d, node: spatialNode } = this.createSpatialNode(spatialCfg);

    const effects = opts?.effects ? [...opts.effects] : [];
    source.connect(gain);
    gain.connect(spatialNode);
    const outputNode = this.wirePlaybackEffects(spatialNode, effects);
    this.mixer.connectSourceToBus(outputNode, bus);

    const fadeIn = opts?.fadeIn !== undefined && Number.isFinite(opts.fadeIn) && opts.fadeIn > 0
      ? opts.fadeIn
      : 0;
    gain.gain.value = fadeIn > 0 ? 0 : volume;

    const initialPos = this.resolveInitialPosition(opts, resolveEntityPos);
    const initialVel: [number, number, number] = opts?.velocity ? toVec3(opts.velocity) : [0, 0, 0];
    const initialOrientation: [number, number, number] | null = opts?.orientation
      ? [opts.orientation[0], opts.orientation[1], opts.orientation[2]]
      : null;

    const playback: ActiveBufferPlayback = {
      kind: 'buffer',
      id,
      soundHandle,
      bus,
      buffer,
      source,
      gain,
      stereoPanner,
      panner3d,
      outputNode,
      effects,
      spatialOverride: opts?.spatial,
      startedSeq: this.nextSeq++,
      priority,
      baseVolume: volume,
      basePitch: pitch,
      loop: o.loop,
      loopStart,
      loopEnd,
      paused: false,
      pausedAt: offset,
      playAnchorCtxTime: startTime,
      playAnchorOffset: offset,
      position: initialPos,
      velocity: initialVel,
      orientation: initialOrientation,
      attachment: this.createInitialAttachment(opts, initialPos),
      endedCallbacks: opts?.onEnded ? [opts.onEnded] : [],
      fadeTimer: null,
      fadeToken: 0,
      terminated: false,
    };

    this.syncPannerConfig(playback);
    if (playback.orientation) {
      this.applyOrientation(playback, playback.orientation, true);
    }
    if (playback.position) {
      this.applySpatial(playback, true, fadeIn > 0);
    }

    if (fadeIn > 0) {
      const targetGain = playback.position ? this.computeSpatialGain(playback, volume) : volume;
      gain.gain.setValueAtTime?.(0, startTime);
      scheduleGainRamp(gain.gain, targetGain, fadeIn, startTime, opts?.fadeCurve ?? 'smooth');
    }

    source.onended = () => {
      if (playback.source !== source || playback.paused || playback.terminated) return;
      this.cleanup(id, 'ended');
    };

    this.playbacks.set(id, playback);
    if (soundHandle !== null) {
      this.lastTriggerTime.set(soundHandle, this.nowFn());
    }

    if (hasCustomStart) {
      source.start(startTime, offset);
    } else {
      source.start();
    }

    return id;
  }

  playStreamSlot(
    slot: StreamVoiceSlot,
    soundHandle: SoundHandle,
    onRelease: () => void,
    opts?: PlaybackOptions,
    resolveEntityPos?: EntityPositionResolver,
  ): PlaybackId | null {
    const o = { ...DEFAULT_PLAYBACK_OPTIONS, ...opts };
    const bus: AudioBusName = o.bus && this.mixer.hasBus(o.bus) ? o.bus : 'music';
    const policy = this.soundPolicies.get(soundHandle);
    const priority = opts?.priority ?? policy?.priority ?? 0;

    if (!this.checkCooldownAndReserveVoice(soundHandle, bus, priority)) {
      onRelease();
      return null;
    }

    const source = slot.source;
    if (!source) {
      onRelease();
      return null;
    }

    const id = this.nextId++ as PlaybackId;
    const volume = clampVolume(o.volume);
    const pitch = clampStreamRate(o.pitch);
    const loopStart = o.loopStart !== undefined && Number.isFinite(o.loopStart) ? Math.max(0, o.loopStart) : 0;
    const loopEnd = o.loopEnd !== undefined && Number.isFinite(o.loopEnd) && o.loopEnd > loopStart ? o.loopEnd : 0;
    const offset = o.offset !== undefined && Number.isFinite(o.offset) ? Math.max(0, o.offset) : 0;

    const gain = this.ctx.createGain();
    const spatialCfg = resolveFullSpatialConfig(this.spatialConfig, opts?.spatial);
    const { stereoPanner, panner3d, node: spatialNode } = this.createSpatialNode(spatialCfg);

    const effects = opts?.effects ? [...opts.effects] : [];
    source.connect(gain);
    gain.connect(spatialNode);
    const outputNode = this.wirePlaybackEffects(spatialNode, effects);
    this.mixer.connectSourceToBus(outputNode, bus);

    const fadeIn = opts?.fadeIn !== undefined && Number.isFinite(opts.fadeIn) && opts.fadeIn > 0
      ? opts.fadeIn
      : 0;
    gain.gain.value = fadeIn > 0 ? 0 : volume;

    const el = slot.element;
    el.loop = o.loop && loopStart === 0 && loopEnd === 0;
    try { el.playbackRate = pitch; } catch { /* ignore unsupported rate */ }

    const initialPos = this.resolveInitialPosition(opts, resolveEntityPos);
    const initialVel: [number, number, number] = opts?.velocity ? toVec3(opts.velocity) : [0, 0, 0];
    const initialOrientation: [number, number, number] | null = opts?.orientation
      ? [opts.orientation[0], opts.orientation[1], opts.orientation[2]]
      : null;

    const playback: ActiveStreamPlayback = {
      kind: 'stream',
      id,
      soundHandle,
      bus,
      slot,
      onRelease,
      gain,
      stereoPanner,
      panner3d,
      outputNode,
      effects,
      spatialOverride: opts?.spatial,
      startedSeq: this.nextSeq++,
      priority,
      baseVolume: volume,
      basePitch: pitch,
      loop: o.loop,
      loopStart,
      loopEnd,
      paused: false,
      pendingSeek: null,
      blockedByAutoplay: false,
      position: initialPos,
      velocity: initialVel,
      orientation: initialOrientation,
      attachment: this.createInitialAttachment(opts, initialPos),
      endedCallbacks: opts?.onEnded ? [opts.onEnded] : [],
      fadeTimer: null,
      fadeToken: 0,
      terminated: false,
      onElementEnded: () => {},
      onElementTimeUpdate: () => {},
      onElementLoadedMetadata: () => {},
    };

    this.syncPannerConfig(playback);
    if (playback.orientation) {
      this.applyOrientation(playback, playback.orientation, true);
    }
    if (playback.position) {
      this.applySpatial(playback, true, fadeIn > 0);
    }
    if (fadeIn > 0) {
      const targetGain = playback.position ? this.computeSpatialGain(playback, volume) : volume;
      gain.gain.setValueAtTime?.(0, this.ctx.currentTime);
      scheduleGainRamp(gain.gain, targetGain, fadeIn, this.ctx.currentTime, opts?.fadeCurve ?? 'smooth');
    }

    playback.onElementEnded = () => {
      if (playback.terminated || playback.paused) return;
      if (playback.loop) {
        try { el.currentTime = playback.loopStart; } catch { /* ignore */ }
        this.triggerStreamPlay(playback);
        return;
      }
      this.cleanup(id, 'ended');
    };
    playback.onElementTimeUpdate = () => {
      if (playback.terminated || playback.paused) return;
      this.enforceStreamLoopBounds(playback);
    };
    playback.onElementLoadedMetadata = () => {
      if (playback.terminated) return;
      if (playback.pendingSeek !== null) {
        const target = playback.pendingSeek;
        playback.pendingSeek = null;
        this.applyStreamSeek(playback, target);
      }
    };

    el.addEventListener('ended', playback.onElementEnded);
    el.addEventListener('timeupdate', playback.onElementTimeUpdate);
    el.addEventListener('loadedmetadata', playback.onElementLoadedMetadata);

    this.applyStreamSeek(playback, offset);
    this.playbacks.set(id, playback);
    this.lastTriggerTime.set(soundHandle, this.nowFn());
    this.triggerStreamPlay(playback);

    return id;
  }

  /** Enforce custom `loopStart`/`loopEnd` bounds on active streaming playbacks. */
  updateStreams(): void {
    for (const p of this.playbacks.values()) {
      if (p.kind === 'stream' && !p.paused && !p.terminated) {
        this.enforceStreamLoopBounds(p);
      }
    }
  }

  /** Retry starting any streaming playbacks that were blocked by autoplay policy. */
  retryBlockedStreams(): void {
    for (const p of this.playbacks.values()) {
      if (p.kind === 'stream' && p.blockedByAutoplay && !p.paused && !p.terminated) {
        this.triggerStreamPlay(p);
      }
    }
  }

  pause(id: PlaybackId): void {
    const p = this.playbacks.get(id);
    if (!p || p.paused || p.terminated) return;
    if (p.kind === 'buffer') {
      p.pausedAt = this.getPosition(id);
      p.paused = true;
      if (p.source) {
        const src = p.source;
        p.source = null;
        src.onended = null;
        try { src.stop(); } catch { /* already stopped */ }
        try { src.disconnect(); } catch { /* already disconnected */ }
      }
    } else {
      p.paused = true;
      p.blockedByAutoplay = false;
      try { p.slot.element.pause(); } catch { /* ignore */ }
    }
  }

  resume(id: PlaybackId): void {
    const p = this.playbacks.get(id);
    if (!p || !p.paused || p.terminated) return;
    p.paused = false;
    if (p.kind === 'buffer') {
      this.startBufferSourceAt(p, p.pausedAt, this.ctx.currentTime);
    } else {
      this.triggerStreamPlay(p);
    }
  }

  seek(id: PlaybackId, positionSec: number): void {
    const p = this.playbacks.get(id);
    if (!p || p.terminated) return;
    const dur = this.getDuration(id);
    const raw = Number.isFinite(positionSec) ? Math.max(0, positionSec) : 0;
    const clamped = dur > 0 ? Math.min(raw, dur) : raw;

    if (p.kind === 'buffer') {
      if (p.paused) {
        p.pausedAt = clamped;
        return;
      }
      if (p.source) {
        const old = p.source;
        p.source = null;
        old.onended = null;
        try { old.stop(); } catch { /* ignore */ }
        try { old.disconnect(); } catch { /* ignore */ }
      }
      this.startBufferSourceAt(p, clamped, this.ctx.currentTime);
    } else {
      this.applyStreamSeek(p, clamped);
    }
  }

  getPosition(id: PlaybackId): number {
    const p = this.playbacks.get(id);
    if (!p || p.terminated) return 0;
    if (p.kind === 'stream') {
      const t = p.slot.element.currentTime;
      return Number.isFinite(t) ? Math.max(0, t) : 0;
    }
    if (p.paused) return p.pausedAt;
    const elapsed = Math.max(0, this.ctx.currentTime - p.playAnchorCtxTime);
    const rawPos = p.playAnchorOffset + elapsed * p.basePitch;
    const duration = Number.isFinite(p.buffer.duration) ? p.buffer.duration : 0;
    if (p.loop && duration > 0) {
      const start = p.loopStart;
      const end = p.loopEnd > start ? Math.min(p.loopEnd, duration) : duration;
      const span = end - start;
      if (span > 0 && rawPos >= end) {
        return start + ((rawPos - start) % span);
      }
    }
    return duration > 0 ? Math.min(rawPos, duration) : rawPos;
  }

  getDuration(id: PlaybackId): number {
    const p = this.playbacks.get(id);
    if (!p) return 0;
    if (p.kind === 'buffer') {
      return Number.isFinite(p.buffer.duration) ? p.buffer.duration : 0;
    }
    const dur = p.slot.element.duration;
    return Number.isFinite(dur) ? dur : 0;
  }

  isPlaying(id: PlaybackId): boolean {
    const p = this.playbacks.get(id);
    return Boolean(p && !p.paused && !p.terminated);
  }

  isPaused(id: PlaybackId): boolean {
    const p = this.playbacks.get(id);
    return Boolean(p && p.paused && !p.terminated);
  }

  onEnded(id: PlaybackId, cb: PlaybackEndedCallback): () => void {
    const p = this.playbacks.get(id);
    if (!p || p.terminated) return () => {};
    p.endedCallbacks.push(cb);
    return () => {
      const idx = p.endedCallbacks.indexOf(cb);
      if (idx !== -1) p.endedCallbacks.splice(idx, 1);
    };
  }

  fadeVolume(id: PlaybackId, targetVolume: number, durationSec: number, opts?: FadeOptions): void {
    const p = this.playbacks.get(id);
    if (!p || p.terminated) return;
    this.cancelPlaybackFade(p);
    const clamped = clampVolume(targetVolume);
    p.baseVolume = clamped;
    const targetGain = p.position ? this.computeSpatialGain(p, clamped) : clamped;
    scheduleGainRamp(p.gain.gain, targetGain, durationSec, this.ctx.currentTime, opts?.curve ?? 'smooth');
    if (opts?.stopOnComplete) {
      if (!Number.isFinite(durationSec) || durationSec <= 0) {
        this.stop(id);
        return;
      }
      const token = ++p.fadeToken;
      p.fadeTimer = setTimeout(() => {
        if (p.fadeToken !== token || p.terminated) return;
        p.fadeTimer = null;
        this.stop(id);
      }, Math.max(0, Math.ceil(durationSec * 1000)));
    }
  }

  fadeIn(id: PlaybackId, durationSec: number, targetVolume = 1, curve: FadeCurve = 'smooth'): void {
    const p = this.playbacks.get(id);
    if (!p || p.terminated) return;
    p.gain.gain.value = 0;
    this.fadeVolume(id, targetVolume, durationSec, { curve });
  }

  fadeOut(id: PlaybackId, durationSec: number, opts?: FadeOptions): void {
    this.fadeVolume(id, 0, durationSec, {
      curve: opts?.curve ?? 'smooth',
      stopOnComplete: opts?.stopOnComplete ?? true,
    });
  }

  crossfadePlaybacks(
    fromId: PlaybackId,
    toId: PlaybackId,
    durationSec: number,
    opts?: Pick<CrossfadeOptions, 'curve' | 'stopFrom' | 'volume'>,
  ): void {
    const curve = opts?.curve ?? 'smooth';
    const stopFrom = opts?.stopFrom ?? true;
    const toTarget = opts?.volume !== undefined
      ? clampVolume(opts.volume)
      : (this.playbacks.get(toId)?.baseVolume ?? 1);
    this.fadeOut(fromId, durationSec, { curve, stopOnComplete: stopFrom });
    this.fadeIn(toId, durationSec, toTarget, curve);
  }

  stop(id: PlaybackId): void {
    const p = this.playbacks.get(id);
    if (!p || p.terminated) return;
    if (p.kind === 'buffer' && p.source) {
      p.source.onended = null;
      try { p.source.stop(); } catch { /* already stopped */ }
    } else if (p.kind === 'stream') {
      try { p.slot.element.pause(); } catch { /* ignore */ }
    }
    this.cleanup(id, 'stopped');
  }

  pauseBus(bus: AudioBusName): void {
    for (const p of this.playbacks.values()) {
      if (this.mixer.isDescendantOrSelf(p.bus, bus)) this.pause(p.id);
    }
  }

  resumeBus(bus: AudioBusName): void {
    for (const p of this.playbacks.values()) {
      if (this.mixer.isDescendantOrSelf(p.bus, bus)) this.resume(p.id);
    }
  }

  stopBus(bus: AudioBusName): void {
    for (const p of [...this.playbacks.values()]) {
      if (this.mixer.isDescendantOrSelf(p.bus, bus)) this.stop(p.id);
    }
  }

  getActiveCount(handle: SoundHandle): number {
    let count = 0;
    for (const p of this.playbacks.values()) {
      if (p.soundHandle === handle) count++;
    }
    return count;
  }

  getBusActiveCount(bus: AudioBusName, recursive = true): number {
    let count = 0;
    for (const p of this.playbacks.values()) {
      if (recursive ? this.mixer.isDescendantOrSelf(p.bus, bus) : p.bus === bus) {
        count++;
      }
    }
    return count;
  }

  setPitch(id: PlaybackId, pitch: number): void {
    const p = this.playbacks.get(id);
    if (!p || p.terminated) return;
    const clamped = p.kind === 'stream' ? clampStreamRate(pitch) : clampPitch(pitch);
    if (p.kind === 'buffer' && !p.paused) {
      const curPos = this.getPosition(id);
      p.playAnchorOffset = curPos;
      p.playAnchorCtxTime = this.ctx.currentTime;
    }
    p.basePitch = clamped;
    this.applyEffectivePitch(p);
  }

  setVolume(id: PlaybackId, volume: number): void {
    const p = this.playbacks.get(id);
    if (!p || p.terminated) return;
    this.cancelPlaybackFade(p);
    const clamped = clampVolume(volume);
    p.baseVolume = clamped;
    if (p.position) {
      this.applySpatial(p, false);
    } else {
      p.gain.gain.value = clamped;
    }
  }

  setListenerPosition(x: number, y: number, z = 0): void {
    this.listenerX = Number.isFinite(x) ? x : 0;
    this.listenerY = Number.isFinite(y) ? y : 0;
    this.listenerZ = Number.isFinite(z) ? z : 0;
    this.syncAudioListenerPosition();
    for (const [, p] of this.playbacks) {
      if (p.position) this.applySpatial(p, false);
    }
  }

  setListenerVelocity(vx: number, vy: number, vz = 0): void {
    this.listenerVel = [
      Number.isFinite(vx) ? vx : 0,
      Number.isFinite(vy) ? vy : 0,
      Number.isFinite(vz) ? vz : 0,
    ];
    for (const [, p] of this.playbacks) {
      if (p.position) this.applyEffectivePitch(p);
    }
  }

  setListenerOrientation(
    fx: number,
    fy: number,
    fz: number,
    ux: number,
    uy: number,
    uz: number,
  ): void {
    // right = normalize(forward x up)
    const rx = fy * uz - fz * uy;
    const ry = fz * ux - fx * uz;
    const rz = fx * uy - fy * ux;
    const len = Math.sqrt(rx * rx + ry * ry + rz * rz);
    if (len > 1e-6) {
      this.listenerRight = [rx / len, ry / len, rz / len];
    }

    const listener = this.ctx.listener as AudioListener & {
      setOrientation?: (fx: number, fy: number, fz: number, ux: number, uy: number, uz: number) => void;
    } | undefined;
    if (listener) {
      const now = this.ctx.currentTime;
      if (listener.forwardX && listener.forwardY && listener.forwardZ && listener.upX && listener.upY && listener.upZ) {
        setNodeParam(listener.forwardX, fx, now, true);
        setNodeParam(listener.forwardY, fy, now, true);
        setNodeParam(listener.forwardZ, fz, now, true);
        setNodeParam(listener.upX, ux, now, true);
        setNodeParam(listener.upY, uy, now, true);
        setNodeParam(listener.upZ, uz, now, true);
      } else if (typeof listener.setOrientation === 'function') {
        listener.setOrientation(fx, fy, fz, ux, uy, uz);
      }
    }

    for (const [, p] of this.playbacks) {
      if (p.position) this.applySpatial(p, false);
    }
  }

  /** Set 2D listener Z-rotation in radians, aligned to `Camera.rebuildView()`. */
  setListenerRotation(radians: number): void {
    const r = Number.isFinite(radians) ? radians : 0;
    this.setListenerOrientation(0, 0, -1, -Math.sin(r), Math.cos(r), 0);
  }

  setSoundPosition(id: PlaybackId, x: number, y: number, z = 0): void {
    const p = this.playbacks.get(id);
    if (!p || p.terminated) return;
    p.position = [
      Number.isFinite(x) ? x : 0,
      Number.isFinite(y) ? y : 0,
      Number.isFinite(z) ? z : 0,
    ];
    this.applySpatial(p, false);
  }

  setSoundVelocity(id: PlaybackId, vx: number, vy: number, vz = 0): void {
    const p = this.playbacks.get(id);
    if (!p || p.terminated) return;
    p.velocity = [
      Number.isFinite(vx) ? vx : 0,
      Number.isFinite(vy) ? vy : 0,
      Number.isFinite(vz) ? vz : 0,
    ];
    this.applyEffectivePitch(p);
  }

  setSoundOrientation(id: PlaybackId, x: number, y: number, z: number): void {
    const p = this.playbacks.get(id);
    if (!p || p.terminated) return;
    p.orientation = [
      Number.isFinite(x) ? x : 0,
      Number.isFinite(y) ? y : 0,
      Number.isFinite(z) ? z : 0,
    ];
    this.applyOrientation(p, p.orientation, false);
  }

  attachToEntity(id: PlaybackId, entity: EntityRef, opts?: EntityAttachOptions): void {
    const p = this.playbacks.get(id);
    if (!p || p.terminated) return;
    p.attachment = {
      entityId: resolveEntityRefId(entity),
      offsetX: opts?.offsetX ?? 0,
      offsetY: opts?.offsetY ?? 0,
      offsetZ: opts?.offsetZ ?? 0,
      stopOnDestroy: opts?.stopOnDestroy ?? true,
      prevPos: null,
    };
  }

  detachFromEntity(id: PlaybackId): void {
    const p = this.playbacks.get(id);
    if (!p) return;
    p.attachment = null;
  }

  /** Advance attached-entity spatial tracking, Doppler velocity derivation, and stream loop checks. */
  updateSpatial(dt: number, resolveEntityPos: EntityPositionResolver | null): void {
    if (resolveEntityPos) {
      const safeDt = Number.isFinite(dt) && dt > 1e-6 ? dt : 0;
      for (const p of [...this.playbacks.values()]) {
        const att = p.attachment;
        if (!att || p.terminated) continue;
        const pos = resolveEntityPos(att.entityId);
        if (!pos) continue;
        const wx = pos[0] + att.offsetX;
        const wy = pos[1] + att.offsetY;
        const wz = pos[2] + att.offsetZ;
        if (att.prevPos && safeDt > 0) {
          this.setSoundVelocity(
            p.id,
            (wx - att.prevPos[0]) / safeDt,
            (wy - att.prevPos[1]) / safeDt,
            (wz - att.prevPos[2]) / safeDt,
          );
        }
        att.prevPos = [wx, wy, wz];
        this.setSoundPosition(p.id, wx, wy, wz);
      }
    }
    this.updateStreams();
  }

  forgetEntity(entityId: number): void {
    for (const p of [...this.playbacks.values()]) {
      if (p.attachment?.entityId === entityId) {
        if (p.attachment.stopOnDestroy) {
          this.stop(p.id);
        } else {
          p.attachment = null;
        }
      }
    }
  }

  clearEntityAttachments(): void {
    for (const p of this.playbacks.values()) {
      p.attachment = null;
    }
  }

  get masterVolume(): number {
    return this.masterGain.gain.value;
  }

  get isMuted(): boolean {
    return this._muted;
  }

  setMasterVolume(volume: number): void {
    const clamped = clampVolume(volume);
    this.mixer.setBusVolume('master', clamped);
    if (!this._muted) {
      this._preMuteVolume = clamped;
    }
  }

  mute(): void {
    if (!this._muted) {
      this._preMuteVolume = this.mixer.getBusVolume('master');
    }
    this._muted = true;
    this.mixer.muteBus('master');
  }

  unmute(): void {
    this._muted = false;
    this.mixer.unmuteBus('master');
    this.mixer.setBusVolume('master', this._preMuteVolume);
  }

  stopAll(): void {
    for (const id of [...this.playbacks.keys()]) {
      this.stop(id);
    }
  }

  destroy(): void {
    this.stopAll();
    this.soundPolicies.clear();
    this.lastTriggerTime.clear();
    this.mixer.destroy();
  }

  get activeCount(): number {
    return this.playbacks.size;
  }

  private createSpatialNode(cfg: ResolvedSpatialConfig): {
    stereoPanner: StereoPannerNode | null;
    panner3d: PannerNode | null;
    node: AudioNode;
  } {
    if ((cfg.mode === 'hrtf' || cfg.mode === 'equalpower') && typeof this.ctx.createPanner === 'function') {
      const panner3d = this.ctx.createPanner();
      panner3d.panningModel = cfg.mode === 'hrtf' ? 'HRTF' : 'equalpower';
      panner3d.distanceModel = mapDistanceModel(cfg.distanceModel);
      panner3d.refDistance = cfg.refDistance;
      panner3d.maxDistance = cfg.maxDistance;
      panner3d.rolloffFactor = cfg.rolloff;
      panner3d.coneInnerAngle = cfg.coneInnerAngle;
      panner3d.coneOuterAngle = cfg.coneOuterAngle;
      panner3d.coneOuterGain = cfg.coneOuterGain;
      return { stereoPanner: null, panner3d, node: panner3d };
    }
    const stereoPanner = this.ctx.createStereoPanner();
    stereoPanner.pan.value = 0;
    return { stereoPanner, panner3d: null, node: stereoPanner };
  }

  private syncPannerConfig(p: ActivePlayback): void {
    if (!p.panner3d) return;
    const cfg = resolveFullSpatialConfig(this.spatialConfig, p.spatialOverride);
    p.panner3d.panningModel = cfg.mode === 'hrtf' ? 'HRTF' : 'equalpower';
    p.panner3d.distanceModel = mapDistanceModel(cfg.distanceModel);
    p.panner3d.refDistance = cfg.refDistance;
    p.panner3d.maxDistance = cfg.maxDistance;
    p.panner3d.rolloffFactor = cfg.rolloff;
    p.panner3d.coneInnerAngle = cfg.coneInnerAngle;
    p.panner3d.coneOuterAngle = cfg.coneOuterAngle;
    p.panner3d.coneOuterGain = cfg.coneOuterGain;
  }

  private resolveInitialPosition(
    opts: PlaybackOptions | undefined,
    resolveEntityPos?: EntityPositionResolver,
  ): [number, number, number] | null {
    if (opts?.position) return toVec3(opts.position);
    if (opts?.entity !== undefined && resolveEntityPos) {
      const id = resolveEntityRefId(opts.entity);
      const pos = resolveEntityPos(id);
      if (pos) {
        const off = opts.entityOffset ? toVec3(opts.entityOffset) : [0, 0, 0];
        return [pos[0] + off[0], pos[1] + off[1], pos[2] + off[2]];
      }
    }
    return null;
  }

  private createInitialAttachment(
    opts: PlaybackOptions | undefined,
    initialPos: [number, number, number] | null,
  ): EntityAttachment | null {
    if (opts?.entity === undefined) return null;
    const off = opts.entityOffset ? toVec3(opts.entityOffset) : [0, 0, 0];
    return {
      entityId: resolveEntityRefId(opts.entity),
      offsetX: off[0],
      offsetY: off[1],
      offsetZ: off[2],
      stopOnDestroy: opts.stopOnEntityDestroy ?? true,
      prevPos: initialPos ? [initialPos[0], initialPos[1], initialPos[2]] : null,
    };
  }

  private syncAudioListenerPosition(): void {
    const listener = this.ctx.listener as AudioListener & {
      setPosition?: (x: number, y: number, z: number) => void;
    } | undefined;
    if (!listener) return;
    const now = this.ctx.currentTime;
    if (listener.positionX && listener.positionY && listener.positionZ) {
      setNodeParam(listener.positionX, this.listenerX, now, true);
      setNodeParam(listener.positionY, this.listenerY, now, true);
      setNodeParam(listener.positionZ, this.listenerZ, now, true);
    } else if (typeof listener.setPosition === 'function') {
      listener.setPosition(this.listenerX, this.listenerY, this.listenerZ);
    }
  }

  private applyOrientation(
    p: ActivePlayback,
    orientation: readonly [number, number, number],
    immediate: boolean,
  ): void {
    if (!p.panner3d) return;
    const p3 = p.panner3d as PannerNode & {
      setOrientation?: (x: number, y: number, z: number) => void;
    };
    const now = this.ctx.currentTime;
    if (p3.orientationX && p3.orientationY && p3.orientationZ) {
      setNodeParam(p3.orientationX, orientation[0], now, immediate);
      setNodeParam(p3.orientationY, orientation[1], now, immediate);
      setNodeParam(p3.orientationZ, orientation[2], now, immediate);
    } else if (typeof p3.setOrientation === 'function') {
      p3.setOrientation(orientation[0], orientation[1], orientation[2]);
    }
  }

  private applyEffectivePitch(p: ActivePlayback): void {
    let ratio = 1;
    if (p.position) {
      const cfg = resolveFullSpatialConfig(this.spatialConfig, p.spatialOverride);
      if (cfg.dopplerFactor > 0) {
        ratio = computeDopplerRatio(
          p.position,
          p.velocity,
          [this.listenerX, this.listenerY, this.listenerZ],
          this.listenerVel,
          cfg.dopplerFactor,
          cfg.speedOfSound,
        );
      }
    }
    const effective = p.kind === 'stream'
      ? clampStreamRate(p.basePitch * ratio)
      : clampPitch(p.basePitch * ratio);
    if (p.kind === 'buffer' && p.source) {
      p.source.playbackRate.value = effective;
    } else if (p.kind === 'stream') {
      try { p.slot.element.playbackRate = effective; } catch { /* ignore */ }
    }
  }

  private startBufferSourceAt(p: ActiveBufferPlayback, offset: number, when: number): void {
    const src = this.ctx.createBufferSource();
    src.buffer = p.buffer;
    src.loop = p.loop;
    if (p.loopStart > 0) src.loopStart = p.loopStart;
    if (p.loopEnd > 0) src.loopEnd = p.loopEnd;
    src.playbackRate.value = p.basePitch;
    src.connect(p.gain);

    p.source = src;
    p.playAnchorCtxTime = when;
    p.playAnchorOffset = offset;
    this.applyEffectivePitch(p);
    src.onended = () => {
      if (p.source !== src || p.paused || p.terminated) return;
      this.cleanup(p.id, 'ended');
    };
    src.start(when, offset);
  }

  private wirePlaybackEffects(panner: AudioNode, effects: readonly AudioEffect[]): AudioNode {
    if (effects.length === 0) return panner;
    let cur = panner;
    for (const fx of effects) {
      cur.connect(fx.input);
      cur = fx.output;
    }
    return cur;
  }

  private applyStreamSeek(p: ActiveStreamPlayback, posSec: number): void {
    const el = p.slot.element;
    if (el.readyState === 0) {
      p.pendingSeek = posSec;
      return;
    }
    try { el.currentTime = posSec; } catch { p.pendingSeek = posSec; }
  }

  private enforceStreamLoopBounds(p: ActiveStreamPlayback): void {
    if (!p.loop || p.loopEnd <= p.loopStart) return;
    const el = p.slot.element;
    if (el.currentTime >= p.loopEnd) {
      try { el.currentTime = p.loopStart; } catch { /* ignore */ }
    }
  }

  private triggerStreamPlay(p: ActiveStreamPlayback): void {
    try {
      const maybePromise = p.slot.element.play();
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then(
          () => {
            p.blockedByAutoplay = false;
          },
          (err: unknown) => {
            if (p.terminated || p.paused) return;
            const name = err instanceof Error ? err.name : '';
            if (name === 'NotAllowedError') {
              p.blockedByAutoplay = true;
            }
          },
        );
      }
    } catch {
      p.blockedByAutoplay = true;
    }
  }

  private checkCooldownAndReserveVoice(
    soundHandle: SoundHandle | null,
    bus: AudioBusName,
    incomingPriority: number,
  ): boolean {
    if (soundHandle !== null) {
      const policy = this.soundPolicies.get(soundHandle);
      if (policy?.cooldown !== undefined && policy.cooldown > 0) {
        const last = this.lastTriggerTime.get(soundHandle);
        if (last !== undefined && this.nowFn() - last < policy.cooldown) {
          return false;
        }
      }
      if (policy?.maxVoices !== undefined && policy.maxVoices !== null) {
        const candidates = [...this.playbacks.values()].filter((p) => p.soundHandle === soundHandle);
        if (candidates.length >= policy.maxVoices) {
          const victim = this.pickVictim(candidates, policy.stealPolicy ?? 'oldest', incomingPriority);
          if (!victim) return false;
          this.evict(victim.id);
        }
      }
    }

    const busPolicy = this.mixer.getBusPolicy(bus);
    if (busPolicy && busPolicy.maxVoices !== null) {
      const candidates = [...this.playbacks.values()].filter((p) => p.bus === bus);
      if (candidates.length >= busPolicy.maxVoices) {
        const victim = this.pickVictim(candidates, busPolicy.stealPolicy, incomingPriority);
        if (!victim) return false;
        this.evict(victim.id);
      }
    }

    if (this._maxVoices !== null && this.playbacks.size >= this._maxVoices) {
      const candidates = [...this.playbacks.values()];
      const victim = this.pickVictim(candidates, this._stealPolicy, incomingPriority);
      if (!victim) return false;
      this.evict(victim.id);
    }

    return true;
  }

  private pickVictim(
    candidates: readonly ActivePlayback[],
    policy: VoiceStealPolicy,
    incomingPriority: number,
  ): ActivePlayback | null {
    if (policy === 'reject' || candidates.length === 0) return null;
    const eligible = candidates.filter((c) => c.priority <= incomingPriority);
    if (eligible.length === 0) return null;

    let best = eligible[0];
    for (let i = 1; i < eligible.length; i++) {
      const c = eligible[i];
      if (policy === 'oldest') {
        if (c.startedSeq < best.startedSeq) best = c;
      } else if (policy === 'quietest') {
        const cg = c.gain.gain.value;
        const bg = best.gain.gain.value;
        if (cg < bg || (cg === bg && c.startedSeq < best.startedSeq)) best = c;
      } else if (policy === 'lowest-priority') {
        if (c.priority < best.priority || (c.priority === best.priority && c.startedSeq < best.startedSeq)) {
          best = c;
        }
      }
    }
    return best;
  }

  private evict(id: PlaybackId): void {
    const p = this.playbacks.get(id);
    if (!p || p.terminated) return;
    if (p.kind === 'buffer' && p.source) {
      p.source.onended = null;
      try { p.source.stop(); } catch { /* ignore */ }
    } else if (p.kind === 'stream') {
      try { p.slot.element.pause(); } catch { /* ignore */ }
    }
    this.cleanup(id, 'evicted');
  }

  private computeSpatialGain(p: ActivePlayback, baseVolume: number): number {
    if (!p.position) return baseVolume;
    const cfg = resolveFullSpatialConfig(this.spatialConfig, p.spatialOverride);
    const dx = p.position[0] - this.listenerX;
    const dy = p.position[1] - this.listenerY;
    const dz = p.position[2] - this.listenerZ;
    const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
    return baseVolume * computeDistanceAttenuation(distance, cfg);
  }

  private applySpatial(p: ActivePlayback, immediate: boolean, skipGain = false): void {
    if (!p.position) return;
    const now = this.ctx.currentTime;
    const cfg = resolveFullSpatialConfig(this.spatialConfig, p.spatialOverride);

    if (p.panner3d) {
      const p3 = p.panner3d as PannerNode & {
        setPosition?: (x: number, y: number, z: number) => void;
      };
      if (p3.positionX && p3.positionY && p3.positionZ) {
        setNodeParam(p3.positionX, p.position[0], now, immediate);
        setNodeParam(p3.positionY, p.position[1], now, immediate);
        setNodeParam(p3.positionZ, p.position[2], now, immediate);
      } else if (typeof p3.setPosition === 'function') {
        p3.setPosition(p.position[0], p.position[1], p.position[2]);
      }
      if (!skipGain) {
        setNodeParam(p.gain.gain, p.baseVolume, now, immediate);
      }
    } else if (p.stereoPanner) {
      const dx = p.position[0] - this.listenerX;
      const dy = p.position[1] - this.listenerY;
      const dz = p.position[2] - this.listenerZ;
      const localX = dx * this.listenerRight[0] + dy * this.listenerRight[1] + dz * this.listenerRight[2];
      const newPan = cfg.panSpread > 0 ? Math.max(-1, Math.min(1, localX / cfg.panSpread)) : 0;
      setNodeParam(p.stereoPanner.pan, newPan, now, immediate);

      if (!skipGain) {
        const newGain = this.computeSpatialGain(p, p.baseVolume);
        setNodeParam(p.gain.gain, newGain, now, immediate);
      }
    }

    this.applyEffectivePitch(p);
  }

  private cancelPlaybackFade(p: ActivePlayback): void {
    p.fadeToken++;
    if (p.fadeTimer !== null) {
      clearTimeout(p.fadeTimer);
      p.fadeTimer = null;
    }
  }

  private cleanup(id: PlaybackId, reason: PlaybackEndReason): void {
    const p = this.playbacks.get(id);
    if (!p || p.terminated) return;
    p.terminated = true;
    this.cancelPlaybackFade(p);
    this.playbacks.delete(id);

    this.mixer.disconnectSourceFromBus(p.outputNode, p.bus);
    if (p.kind === 'buffer') {
      if (p.source) {
        p.source.onended = null;
        try { p.source.disconnect(); } catch { /* ignore */ }
        p.source = null;
      }
    } else {
      const el = p.slot.element;
      el.removeEventListener('ended', p.onElementEnded);
      el.removeEventListener('timeupdate', p.onElementTimeUpdate);
      el.removeEventListener('loadedmetadata', p.onElementLoadedMetadata);
      try { p.slot.source?.disconnect(); } catch { /* ignore */ }
      p.onRelease();
    }
    try { p.gain.disconnect(); } catch { /* ignore */ }
    try { p.stereoPanner?.disconnect(); } catch { /* ignore */ }
    try { p.panner3d?.disconnect(); } catch { /* ignore */ }
    for (const fx of p.effects) {
      try { fx.output.disconnect(); } catch { /* ignore */ }
    }

    const callbacks = p.endedCallbacks.splice(0, p.endedCallbacks.length);
    for (const cb of callbacks) {
      try { cb(id, reason); } catch { /* isolate callback failures */ }
    }
  }
}
