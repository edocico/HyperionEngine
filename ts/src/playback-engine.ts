import type {
  AudioBusName,
  AudioEffect,
  CrossfadeOptions,
  FadeCurve,
  FadeOptions,
  PlaybackEndReason,
  PlaybackEndedCallback,
  PlaybackId,
  PlaybackOptions,
  SoundHandle,
  SoundPolicy,
  SpatialConfig,
  VoiceStealPolicy,
} from './audio-types';
import { DEFAULT_PLAYBACK_OPTIONS, DEFAULT_SPATIAL_CONFIG } from './audio-types';
import { AudioMixer, scheduleGainRamp } from './audio-mixer';
import type { StreamVoiceSlot } from './sound-registry';

const DEFAULT_MAX_VOICES = 64;
const STREAM_MIN_RATE = 0.0625;
const STREAM_MAX_RATE = 16;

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

interface ActivePlaybackBase {
  readonly id: PlaybackId;
  readonly soundHandle: SoundHandle | null;
  readonly bus: AudioBusName;
  readonly gain: GainNode;
  readonly panner: StereoPannerNode;
  readonly outputNode: AudioNode;
  readonly effects: readonly AudioEffect[];
  readonly startedSeq: number;
  readonly priority: number;
  baseVolume: number;
  basePitch: number;
  loop: boolean;
  loopStart: number;
  loopEnd: number;
  paused: boolean;
  position: [number, number] | null;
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
      if (p.position) this.applySpatial(p);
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
    const panner = this.ctx.createStereoPanner();
    panner.pan.value = 0;

    const effects = opts?.effects ? [...opts.effects] : [];
    source.connect(gain);
    gain.connect(panner);
    const outputNode = this.wirePlaybackEffects(panner, effects);
    this.mixer.connectSourceToBus(outputNode, bus);

    const fadeIn = opts?.fadeIn !== undefined && Number.isFinite(opts.fadeIn) && opts.fadeIn > 0
      ? opts.fadeIn
      : 0;
    gain.gain.value = fadeIn > 0 ? 0 : volume;
    if (fadeIn > 0) {
      scheduleGainRamp(gain.gain, volume, fadeIn, this.ctx.currentTime, opts?.fadeCurve ?? 'smooth');
    }

    const playback: ActiveBufferPlayback = {
      kind: 'buffer',
      id,
      soundHandle,
      bus,
      buffer,
      source,
      gain,
      panner,
      outputNode,
      effects,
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
      position: null,
      endedCallbacks: opts?.onEnded ? [opts.onEnded] : [],
      fadeTimer: null,
      fadeToken: 0,
      terminated: false,
    };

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
    const panner = this.ctx.createStereoPanner();
    panner.pan.value = 0;

    const effects = opts?.effects ? [...opts.effects] : [];
    source.connect(gain);
    gain.connect(panner);
    const outputNode = this.wirePlaybackEffects(panner, effects);
    this.mixer.connectSourceToBus(outputNode, bus);

    const fadeIn = opts?.fadeIn !== undefined && Number.isFinite(opts.fadeIn) && opts.fadeIn > 0
      ? opts.fadeIn
      : 0;
    gain.gain.value = fadeIn > 0 ? 0 : volume;
    if (fadeIn > 0) {
      scheduleGainRamp(gain.gain, volume, fadeIn, this.ctx.currentTime, opts?.fadeCurve ?? 'smooth');
    }

    const el = slot.element;
    el.loop = o.loop && loopStart === 0 && loopEnd === 0;
    try { el.playbackRate = pitch; } catch { /* ignore unsupported rate */ }

    const playback: ActiveStreamPlayback = {
      kind: 'stream',
      id,
      soundHandle,
      bus,
      slot,
      onRelease,
      gain,
      panner,
      outputNode,
      effects,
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
      position: null,
      endedCallbacks: opts?.onEnded ? [opts.onEnded] : [],
      fadeTimer: null,
      fadeToken: 0,
      terminated: false,
      onElementEnded: () => {},
      onElementTimeUpdate: () => {},
      onElementLoadedMetadata: () => {},
    };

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
      // Snapshot position before rate change so getPosition() stays continuous
      const curPos = this.getPosition(id);
      p.playAnchorOffset = curPos;
      p.playAnchorCtxTime = this.ctx.currentTime;
    }
    p.basePitch = clamped;
    if (p.kind === 'buffer' && p.source) {
      p.source.playbackRate.value = clamped;
    } else if (p.kind === 'stream') {
      try { p.slot.element.playbackRate = clamped; } catch { /* ignore */ }
    }
  }

  setVolume(id: PlaybackId, volume: number): void {
    const p = this.playbacks.get(id);
    if (!p || p.terminated) return;
    this.cancelPlaybackFade(p);
    const clamped = clampVolume(volume);
    p.baseVolume = clamped;
    if (p.position) {
      this.applySpatial(p);
    } else {
      p.gain.gain.value = clamped;
    }
  }

  setListenerPosition(x: number, y: number): void {
    this.listenerX = x;
    this.listenerY = y;
    for (const [, p] of this.playbacks) {
      if (p.position) this.applySpatial(p);
    }
  }

  setSoundPosition(id: PlaybackId, x: number, y: number): void {
    const p = this.playbacks.get(id);
    if (!p || p.terminated) return;
    p.position = [x, y];
    this.applySpatial(p);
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
    const [sx, sy] = p.position;
    const dx = sx - this.listenerX;
    const dy = sy - this.listenerY;
    const distance = Math.sqrt(dx * dx + dy * dy);
    const { rolloff, maxDistance } = this.spatialConfig;
    if (maxDistance <= 0 || distance >= maxDistance) return 0;
    const edgeFade = Math.max(0, 1 - distance / maxDistance);
    const rolloffAtten = rolloff > 0 ? 1 / (1 + distance / rolloff) : (distance === 0 ? 1 : 0);
    return baseVolume * rolloffAtten * edgeFade;
  }

  private applySpatial(p: ActivePlayback): void {
    if (!p.position) return;
    const [sx] = p.position;
    const dx = sx - this.listenerX;
    const now = this.ctx.currentTime;
    const TAU = 0.015; // 15ms time constant for smooth transitions

    const { panSpread } = this.spatialConfig;
    const newPan = panSpread > 0 ? Math.max(-1, Math.min(1, dx / panSpread)) : 0;
    p.panner.pan.setValueAtTime(p.panner.pan.value, now);
    p.panner.pan.setTargetAtTime(newPan, now, TAU);

    const newGain = this.computeSpatialGain(p, p.baseVolume);
    p.gain.gain.setValueAtTime(p.gain.gain.value, now);
    p.gain.gain.setTargetAtTime(newGain, now, TAU);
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
    try { p.panner.disconnect(); } catch { /* ignore */ }
    for (const fx of p.effects) {
      try { fx.output.disconnect(); } catch { /* ignore */ }
    }

    const callbacks = p.endedCallbacks.splice(0, p.endedCallbacks.length);
    for (const cb of callbacks) {
      try { cb(id, reason); } catch { /* isolate callback failures */ }
    }
  }
}
