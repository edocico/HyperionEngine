import {
  BUILT_IN_BUSES,
  DEFAULT_SPATIAL_CONFIG,
  type AudioBusName,
  type AudioBusOptions,
  type AudioBusState,
  type AudioEffect,
  type CrossfadeOptions,
  type EntityAttachOptions,
  type EntityRef,
  type FadeCurve,
  type FadeOptions,
  type PlaybackEndedCallback,
  type PlaybackId,
  type PlaybackOptions,
  type SoundHandle,
  type SoundLoadOptions,
  type SoundPolicy,
  type SpatialConfig,
  type StreamLoadOptions,
  type VoiceStealPolicy,
} from './audio-types';
import { SoundRegistry, type MediaElementFactory } from './sound-registry';
import { PlaybackEngine, type EntityPositionResolver } from './playback-engine';
import {
  BiquadFilterEffect,
  ConvolverEffect,
  CustomNodeEffect,
  DynamicsCompressorEffect,
  type BiquadFilterOptions,
  type CompressorOptions,
  type ConvolverOptions,
  type CustomAudioNodePair,
  type CustomNodeEffectOptions,
} from './audio-dsp';
import {
  HyperionWorkletEffect,
  isAudioWorkletSupported,
  loadAudioWasmBytes,
  loadWorkletModule,
  registerHyperionWorklet,
  type WorkletDspOptions,
} from './audio-worklet';

export type AudioState = AudioContextState | 'interrupted' | 'uninitialized';

export interface AudioManagerOptions {
  /** Factory for creating AudioContext. Overridable for testing. */
  contextFactory?: () => AudioContext;
  /** Factory for creating HTMLAudioElement instances for streaming. Overridable for testing. */
  mediaElementFactory?: MediaElementFactory;
  /** Spatial audio configuration. */
  spatial?: Partial<SpatialConfig>;
  /** Event target for automatic first-gesture unlock when initialized in `'suspended'`/`'interrupted'` state. */
  unlockTarget?: EventTarget | null;
  /** Monotonic clock in seconds for cooldown tracking. Overridable for testing. */
  now?: () => number;
  /** Global voice limit (`null` = unlimited). Default: `64`. */
  maxVoices?: number | null;
  /** Global voice-stealing policy. Default: `'oldest'`. */
  stealPolicy?: VoiceStealPolicy;
}

const UNLOCK_EVENTS = ['pointerdown', 'keydown', 'touchstart', 'click'] as const;

interface PendingBusSpec {
  opts?: AudioBusOptions;
  volume?: number;
  muted?: boolean;
  solo?: boolean;
  maxVoices?: number | null;
  stealPolicy?: VoiceStealPolicy;
}

export class AudioManager {
  private ctx: AudioContext | null = null;
  private registry: SoundRegistry | null = null;
  private engine: PlaybackEngine | null = null;
  private readonly contextFactory: () => AudioContext;
  private readonly mediaElementFactory?: MediaElementFactory;
  private readonly nowFn?: () => number;
  private spatialConfig: SpatialConfig;
  private readonly unlockTarget: EventTarget | null;
  private userSuspended = false;
  private detachUnlock: (() => void) | null = null;
  private ctxStateListener: (() => void) | null = null;
  private readonly stateListeners = new Set<(state: AudioState) => void>();
  private entityPositionResolver: EntityPositionResolver | null = null;
  private lastSyncedListenerPos: [number, number, number] | null = null;
  private lastSyncedListenerRot: number | null = null;
  private _autoFollowCamera = true;
  private pendingListenerPos: [number, number, number] | null = null;
  private pendingListenerVel: [number, number, number] | null = null;
  private pendingListenerOrientation: [number, number, number, number, number, number] | null = null;
  private pendingListenerRotation: number | null = null;
  private pendingMasterVolume = 1;
  private pendingMuted = false;
  private pendingMaxVoices: number | null | undefined;
  private pendingStealPolicy: VoiceStealPolicy | undefined;
  private readonly pendingBuses = new Map<string, PendingBusSpec>();
  private readonly pendingPolicies = new Map<SoundHandle, SoundPolicy>();

  constructor(opts?: AudioManagerOptions) {
    this.contextFactory = opts?.contextFactory ?? (() => new AudioContext());
    this.mediaElementFactory = opts?.mediaElementFactory;
    this.nowFn = opts?.now;
    this.pendingMaxVoices = opts?.maxVoices;
    this.pendingStealPolicy = opts?.stealPolicy;
    this.spatialConfig = { ...DEFAULT_SPATIAL_CONFIG, ...opts?.spatial };
    this.unlockTarget =
      opts?.unlockTarget !== undefined
        ? opts.unlockTarget
        : typeof window !== 'undefined'
          ? window
          : null;
  }

  get isInitialized(): boolean {
    return this.ctx !== null;
  }

  /** Total active playbacks across all sounds and buses. */
  get activeCount(): number {
    return this.engine?.activeCount ?? 0;
  }

  /** Whether `AudioWorklet` APIs are available on the active context. */
  get workletSupported(): boolean {
    return this.ctx ? isAudioWorkletSupported(this.ctx) : false;
  }

  /** Whether `Hyperion.tick()` automatically syncs the listener pose to the camera. */
  get autoFollowCamera(): boolean {
    return this._autoFollowCamera;
  }

  /** Enable or disable automatic synchronization of the audio listener to the camera in `Hyperion.tick()`. */
  setAutoListenerFollow(enabled: boolean): void {
    this._autoFollowCamera = enabled;
  }

  /** Current WebAudio context state, or `'uninitialized'` before `init()`. */
  get state(): AudioState {
    return this.ctx ? (this.ctx.state as AudioState) : 'uninitialized';
  }

  /** Subscribe to audio context state transitions (`'uninitialized'`, `'suspended'`, `'running'`, `'interrupted'`, `'closed'`). */
  onStateChange(cb: (state: AudioState) => void): () => void {
    this.stateListeners.add(cb);
    return () => {
      this.stateListeners.delete(cb);
    };
  }

  private emitState(state: AudioState): void {
    for (const cb of [...this.stateListeners]) {
      try { cb(state); } catch { /* isolate callback failures */ }
    }
  }

  private needsGestureUnlock(state: AudioState): boolean {
    return state === 'suspended' || state === 'interrupted';
  }

  private clearUnlockListeners(): void {
    this.detachUnlock?.();
    this.detachUnlock = null;
  }

  private armFirstGestureUnlock(): void {
    if (this.detachUnlock || !this.unlockTarget || typeof this.unlockTarget.addEventListener !== 'function') {
      return;
    }
    const target = this.unlockTarget;
    const onGesture = (): void => {
      if (!this.ctx || this.userSuspended) return;
      if (!this.needsGestureUnlock(this.ctx.state as AudioState)) {
        this.engine?.retryBlockedStreams();
        this.clearUnlockListeners();
        return;
      }
      void this.ctx
        .resume()
        .then(() => {
          this.engine?.retryBlockedStreams();
          if (this.ctx?.state === 'running') {
            this.clearUnlockListeners();
            this.emitState('running');
          }
        })
        .catch(() => {});
    };
    const listenerOpts: AddEventListenerOptions = { capture: true, passive: true };
    for (const ev of UNLOCK_EVENTS) {
      target.addEventListener(ev, onGesture, listenerOpts);
    }
    this.detachUnlock = () => {
      for (const ev of UNLOCK_EVENTS) {
        target.removeEventListener(ev, onGesture, listenerOpts);
      }
    };
  }

  init(): void {
    if (this.ctx) return;
    this.ctx = this.contextFactory();
    this.registry = new SoundRegistry(
      (data) => this.ctx!.decodeAudioData(data),
      async (url) => {
        const resp = await fetch(url);
        if (!resp.ok) {
          throw new Error(`Failed to fetch audio ${url}: ${resp.status}`);
        }
        return resp.arrayBuffer();
      },
      this.mediaElementFactory,
    );
    this.engine = new PlaybackEngine(this.ctx, this.spatialConfig, {
      ...(this.nowFn ? { now: this.nowFn } : {}),
      ...(this.pendingMaxVoices !== undefined ? { maxVoices: this.pendingMaxVoices } : {}),
      ...(this.pendingStealPolicy !== undefined ? { stealPolicy: this.pendingStealPolicy } : {}),
    });

    // Apply buffered mixer buses & state
    for (const [name, spec] of this.pendingBuses) {
      if (!this.engine.mixer.hasBus(name)) {
        this.engine.mixer.createBus(name, spec.opts);
      }
      if (spec.volume !== undefined) this.engine.mixer.setBusVolume(name, spec.volume);
      if (spec.muted !== undefined) this.engine.mixer.setBusMuted(name, spec.muted);
      if (spec.solo !== undefined) this.engine.mixer.soloBus(name, spec.solo);
      if (spec.maxVoices !== undefined) {
        this.engine.mixer.setBusMaxVoices(name, spec.maxVoices, spec.stealPolicy);
      }
    }
    this.pendingBuses.clear();

    for (const [handle, policy] of this.pendingPolicies) {
      this.engine.setSoundPolicy(handle, policy);
    }
    this.pendingPolicies.clear();

    this.engine.setMasterVolume(this.pendingMasterVolume);
    if (this.pendingMuted) {
      this.engine.mute();
    }
    if (this.pendingListenerPos) {
      this.engine.setListenerPosition(
        this.pendingListenerPos[0],
        this.pendingListenerPos[1],
        this.pendingListenerPos[2],
      );
      this.pendingListenerPos = null;
    }
    if (this.pendingListenerVel) {
      this.engine.setListenerVelocity(
        this.pendingListenerVel[0],
        this.pendingListenerVel[1],
        this.pendingListenerVel[2],
      );
      this.pendingListenerVel = null;
    }
    if (this.pendingListenerOrientation) {
      const o = this.pendingListenerOrientation;
      this.engine.setListenerOrientation(o[0], o[1], o[2], o[3], o[4], o[5]);
      this.pendingListenerOrientation = null;
    } else if (this.pendingListenerRotation !== null) {
      this.engine.setListenerRotation(this.pendingListenerRotation);
      this.pendingListenerRotation = null;
    }

    if (typeof this.ctx.addEventListener === 'function') {
      const onState = (): void => {
        if (!this.ctx) return;
        const st = this.ctx.state as AudioState;
        this.emitState(st);
        if (st === 'running') {
          this.engine?.retryBlockedStreams();
          this.clearUnlockListeners();
        } else if (this.needsGestureUnlock(st) && !this.userSuspended) {
          this.armFirstGestureUnlock();
        }
      };
      this.ctx.addEventListener('statechange', onState);
      this.ctxStateListener = onState;
    }

    const currentState = this.ctx.state as AudioState;
    this.emitState(currentState);
    if (this.needsGestureUnlock(currentState)) {
      this.armFirstGestureUnlock();
    }
  }

  // ── Loading & Streaming ────────────────────────────────────────────────────

  async load(url: string, opts?: SoundLoadOptions): Promise<SoundHandle> {
    this.init();
    return this.registry!.load(url, opts);
  }

  async loadAll(
    urls: string[],
    opts?: { onProgress?: (loaded: number, total: number) => void; bus?: AudioBusName },
  ): Promise<SoundHandle[]> {
    this.init();
    return this.registry!.loadAll(urls, opts);
  }

  async loadStream(url: string, opts?: StreamLoadOptions): Promise<SoundHandle> {
    this.init();
    return this.registry!.loadStream(url, opts);
  }

  async playStream(
    url: string,
    opts?: PlaybackOptions & StreamLoadOptions,
  ): Promise<PlaybackId | null> {
    const handle = await this.loadStream(url, opts);
    return this.play(handle, opts);
  }

  isStream(handle: SoundHandle): boolean {
    return this.registry?.isStream(handle) ?? false;
  }

  getSoundDuration(handle: SoundHandle): number {
    return this.registry?.getDuration(handle) ?? 0;
  }

  unload(handle: SoundHandle): void {
    this.registry?.unload(handle);
    this.pendingPolicies.delete(handle);
    this.engine?.clearSoundPolicy(handle);
  }

  // ── Playback & Transport ───────────────────────────────────────────────────

  play(handle: SoundHandle, opts?: PlaybackOptions): PlaybackId | null {
    this.init();
    const entry = this.registry!.getEntry(handle);
    if (!entry) return null;
    const effectiveOpts: PlaybackOptions = opts?.bus
      ? opts
      : { ...opts, bus: entry.defaultBus };
    const resolver = this.entityPositionResolver ?? undefined;

    if (entry.kind === 'stream') {
      const slot = this.registry!.acquireStreamSlot(handle, this.ctx!);
      if (!slot) return null;
      return this.engine!.playStreamSlot(
        slot,
        handle,
        () => this.registry?.releaseStreamSlot(handle, slot),
        effectiveOpts,
        resolver,
      );
    }
    return this.engine!.playBuffered(entry.buffer, handle, effectiveOpts, resolver);
  }

  playOnEntity(
    handle: SoundHandle,
    entity: EntityRef,
    opts?: PlaybackOptions,
  ): PlaybackId | null {
    return this.play(handle, { ...opts, entity });
  }

  stop(id: PlaybackId): void {
    this.engine?.stop(id);
  }

  stopAll(): void {
    this.engine?.stopAll();
  }

  pause(id: PlaybackId): void {
    this.engine?.pause(id);
  }

  resumePlayback(id: PlaybackId): void {
    this.engine?.resume(id);
  }

  seek(id: PlaybackId, positionSec: number): void {
    this.engine?.seek(id, positionSec);
  }

  getPosition(id: PlaybackId): number {
    return this.engine?.getPosition(id) ?? 0;
  }

  getDuration(id: PlaybackId): number {
    return this.engine?.getDuration(id) ?? 0;
  }

  isPlaying(id: PlaybackId): boolean {
    return this.engine?.isPlaying(id) ?? false;
  }

  isPaused(id: PlaybackId): boolean {
    return this.engine?.isPaused(id) ?? false;
  }

  onEnded(id: PlaybackId, cb: PlaybackEndedCallback): () => void {
    return this.engine?.onEnded(id, cb) ?? (() => {});
  }

  setVolume(id: PlaybackId, volume: number): void {
    this.engine?.setVolume(id, volume);
  }

  setPitch(id: PlaybackId, pitch: number): void {
    this.engine?.setPitch(id, pitch);
  }

  fadeVolume(id: PlaybackId, targetVolume: number, durationSec: number, opts?: FadeOptions): void {
    this.engine?.fadeVolume(id, targetVolume, durationSec, opts);
  }

  fadeIn(id: PlaybackId, durationSec: number, targetVolume = 1, curve?: FadeCurve): void {
    this.engine?.fadeIn(id, durationSec, targetVolume, curve);
  }

  fadeOut(id: PlaybackId, durationSec: number, opts?: FadeOptions): void {
    this.engine?.fadeOut(id, durationSec, opts);
  }

  crossfade(
    fromId: PlaybackId,
    toHandle: SoundHandle,
    durationSec: number,
    opts?: CrossfadeOptions,
  ): PlaybackId | null {
    const curve = opts?.curve ?? 'smooth';
    const targetVol = opts?.volume ?? 1;
    const toId = this.play(toHandle, {
      ...opts,
      volume: targetVol,
      fadeIn: durationSec,
      fadeCurve: curve,
    });
    if (toId !== null) {
      this.engine?.fadeOut(fromId, durationSec, {
        curve,
        stopOnComplete: opts?.stopFrom ?? true,
      });
    }
    return toId;
  }

  crossfadePlaybacks(
    fromId: PlaybackId,
    toId: PlaybackId,
    durationSec: number,
    opts?: Pick<CrossfadeOptions, 'curve' | 'stopFrom' | 'volume'>,
  ): void {
    this.engine?.crossfadePlaybacks(fromId, toId, durationSec, opts);
  }

  getActiveCount(handle: SoundHandle): number {
    return this.engine?.getActiveCount(handle) ?? 0;
  }

  // ── Mixer & Buses ──────────────────────────────────────────────────────────

  createBus(name: AudioBusName, opts?: AudioBusOptions): void {
    if (this.engine) {
      this.engine.mixer.createBus(name, opts);
    } else {
      const existing = this.pendingBuses.get(name) ?? {};
      this.pendingBuses.set(name, { ...existing, opts });
    }
  }

  removeBus(name: AudioBusName): void {
    if (this.engine) {
      this.engine.mixer.removeBus(name);
    } else {
      this.pendingBuses.delete(name);
    }
  }

  hasBus(name: AudioBusName): boolean {
    if (this.engine) return this.engine.mixer.hasBus(name);
    return (BUILT_IN_BUSES as readonly string[]).includes(name) || this.pendingBuses.has(name);
  }

  listBuses(): string[] {
    if (this.engine) return this.engine.mixer.listBuses();
    return [...new Set([...BUILT_IN_BUSES, ...this.pendingBuses.keys()])];
  }

  getBusState(name: AudioBusName): AudioBusState | null {
    if (!this.engine) return null;
    return this.engine.mixer.getBusState(name, this.engine.getBusActiveCount(name, false));
  }

  setBusVolume(name: AudioBusName, volume: number): void {
    if (this.engine) {
      this.engine.mixer.setBusVolume(name, volume);
    } else {
      const spec = this.pendingBuses.get(name) ?? {};
      spec.volume = volume;
      this.pendingBuses.set(name, spec);
    }
  }

  getBusVolume(name: AudioBusName): number {
    if (this.engine) return this.engine.mixer.getBusVolume(name);
    const spec = this.pendingBuses.get(name);
    return spec?.volume ?? spec?.opts?.volume ?? 1;
  }

  fadeBus(name: AudioBusName, targetVolume: number, durationSec: number, curve?: FadeCurve): Promise<void> {
    if (this.engine) return this.engine.mixer.fadeBus(name, targetVolume, durationSec, curve);
    this.setBusVolume(name, targetVolume);
    return Promise.resolve();
  }

  muteBus(name: AudioBusName): void {
    this.setBusMuted(name, true);
  }

  unmuteBus(name: AudioBusName): void {
    this.setBusMuted(name, false);
  }

  setBusMuted(name: AudioBusName, muted: boolean): void {
    if (this.engine) {
      this.engine.mixer.setBusMuted(name, muted);
    } else {
      const spec = this.pendingBuses.get(name) ?? {};
      spec.muted = muted;
      this.pendingBuses.set(name, spec);
    }
  }

  isBusMuted(name: AudioBusName): boolean {
    if (this.engine) return this.engine.mixer.isBusMuted(name);
    const spec = this.pendingBuses.get(name);
    return spec?.muted ?? spec?.opts?.muted ?? false;
  }

  soloBus(name: AudioBusName, enabled: boolean): void {
    if (this.engine) {
      this.engine.mixer.soloBus(name, enabled);
    } else {
      const spec = this.pendingBuses.get(name) ?? {};
      spec.solo = enabled;
      this.pendingBuses.set(name, spec);
    }
  }

  isBusSolo(name: AudioBusName): boolean {
    if (this.engine) return this.engine.mixer.isBusSolo(name);
    return this.pendingBuses.get(name)?.solo ?? false;
  }

  pauseBus(name: AudioBusName): void {
    this.engine?.pauseBus(name);
  }

  resumeBus(name: AudioBusName): void {
    this.engine?.resumeBus(name);
  }

  stopBus(name: AudioBusName): void {
    this.engine?.stopBus(name);
  }

  getBusActiveCount(name: AudioBusName, recursive = true): number {
    return this.engine?.getBusActiveCount(name, recursive) ?? 0;
  }

  setBusMaxVoices(name: AudioBusName, maxVoices: number | null, stealPolicy?: VoiceStealPolicy): void {
    if (this.engine) {
      this.engine.mixer.setBusMaxVoices(name, maxVoices, stealPolicy);
    } else {
      const spec = this.pendingBuses.get(name) ?? {};
      spec.maxVoices = maxVoices;
      if (stealPolicy !== undefined) spec.stealPolicy = stealPolicy;
      this.pendingBuses.set(name, spec);
    }
  }

  // ── Polyphony & Cooldown ───────────────────────────────────────────────────

  setMaxVoices(maxVoices: number | null, stealPolicy?: VoiceStealPolicy): void {
    if (this.engine) {
      this.engine.setMaxVoices(maxVoices, stealPolicy);
    } else {
      this.pendingMaxVoices = maxVoices;
      if (stealPolicy !== undefined) this.pendingStealPolicy = stealPolicy;
    }
  }

  setSoundPolicy(handle: SoundHandle, policy: SoundPolicy): void {
    if (this.engine) {
      this.engine.setSoundPolicy(handle, policy);
    } else {
      this.pendingPolicies.set(handle, { ...policy });
    }
  }

  getSoundPolicy(handle: SoundHandle): SoundPolicy | undefined {
    if (this.engine) return this.engine.getSoundPolicy(handle);
    const p = this.pendingPolicies.get(handle);
    return p ? { ...p } : undefined;
  }

  clearSoundPolicy(handle: SoundHandle): void {
    this.pendingPolicies.delete(handle);
    this.engine?.clearSoundPolicy(handle);
  }

  // ── DSP & AudioWorklet ─────────────────────────────────────────────────────

  createFilter(opts?: BiquadFilterOptions): BiquadFilterEffect {
    this.init();
    return new BiquadFilterEffect(this.ctx!, opts);
  }

  createReverb(opts?: ConvolverOptions): ConvolverEffect {
    this.init();
    return new ConvolverEffect(this.ctx!, opts);
  }

  createCompressor(opts?: CompressorOptions): DynamicsCompressorEffect {
    this.init();
    return new DynamicsCompressorEffect(this.ctx!, opts);
  }

  createCustomEffect(node: CustomAudioNodePair, opts?: CustomNodeEffectOptions): CustomNodeEffect {
    this.init();
    return new CustomNodeEffect(this.ctx!, node, opts);
  }

  async loadImpulseResponse(url: string): Promise<AudioBuffer> {
    this.init();
    const resp = await fetch(url);
    if (!resp.ok) {
      throw new Error(`Failed to fetch impulse response ${url}: ${resp.status}`);
    }
    const data = await resp.arrayBuffer();
    return this.ctx!.decodeAudioData(data);
  }

  addBusFilter(bus: AudioBusName, opts?: BiquadFilterOptions): BiquadFilterEffect {
    const fx = this.createFilter(opts);
    this.engine!.mixer.addEffect(bus, fx);
    return fx;
  }

  addBusReverb(bus: AudioBusName, opts?: ConvolverOptions): ConvolverEffect {
    const fx = this.createReverb(opts);
    this.engine!.mixer.addEffect(bus, fx);
    return fx;
  }

  addBusCompressor(bus: AudioBusName, opts?: CompressorOptions): DynamicsCompressorEffect {
    const fx = this.createCompressor(opts);
    this.engine!.mixer.addEffect(bus, fx);
    return fx;
  }

  addBusEffect(bus: AudioBusName, effect: AudioEffect): AudioEffect {
    this.init();
    return this.engine!.mixer.addEffect(bus, effect);
  }

  removeBusEffect(bus: AudioBusName, effectOrId: AudioEffect | string): boolean {
    return this.engine?.mixer.removeEffect(bus, effectOrId) ?? false;
  }

  clearBusEffects(bus: AudioBusName): void {
    this.engine?.mixer.clearEffects(bus);
  }

  getBusEffects(bus: AudioBusName): readonly AudioEffect[] {
    return this.engine?.mixer.getEffects(bus) ?? [];
  }

  async loadWorkletModule(url: string): Promise<void> {
    this.init();
    await loadWorkletModule(this.ctx!, url);
  }

  createWorkletNode(name: string, opts?: AudioWorkletNodeOptions): AudioWorkletNode | null {
    this.init();
    if (!isAudioWorkletSupported(this.ctx!)) return null;
    return new AudioWorkletNode(this.ctx!, name, opts);
  }

  async createWorkletDsp(opts?: WorkletDspOptions): Promise<HyperionWorkletEffect | null> {
    this.init();
    const ok = await registerHyperionWorklet(this.ctx!);
    if (!ok || !this.ctx) return null;
    const wasmBytes = opts?.backend === 'js'
      ? null
      : (opts?.wasmBytes ?? await loadAudioWasmBytes());
    return new HyperionWorkletEffect(this.ctx, opts, wasmBytes);
  }

  // ── Spatial 2.0 ────────────────────────────────────────────────────────────

  setSoundPosition(id: PlaybackId, x: number, y: number, z = 0): void {
    this.engine?.setSoundPosition(id, x, y, z);
  }

  setSoundVelocity(id: PlaybackId, vx: number, vy: number, vz = 0): void {
    this.engine?.setSoundVelocity(id, vx, vy, vz);
  }

  setSoundOrientation(id: PlaybackId, x: number, y: number, z: number): void {
    this.engine?.setSoundOrientation(id, x, y, z);
  }

  /** Update spatial audio configuration (pan spread, rolloff, max distance, HRTF, Doppler, cones). */
  setSpatialConfig(partial: Partial<SpatialConfig>): void {
    this.spatialConfig = { ...this.spatialConfig, ...partial };
    this.engine?.setSpatialConfig(partial);
  }

  setListenerPosition(x: number, y: number, z?: number): void {
    this._autoFollowCamera = false;
    if (this.engine) {
      if (z === undefined) this.engine.setListenerPosition(x, y);
      else this.engine.setListenerPosition(x, y, z);
    } else {
      this.pendingListenerPos = [x, y, z ?? 0];
    }
  }

  setListenerVelocity(vx: number, vy: number, vz = 0): void {
    if (this.engine) {
      this.engine.setListenerVelocity(vx, vy, vz);
    } else {
      this.pendingListenerVel = [vx, vy, vz];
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
    this._autoFollowCamera = false;
    if (this.engine) {
      this.engine.setListenerOrientation(fx, fy, fz, ux, uy, uz);
    } else {
      this.pendingListenerOrientation = [fx, fy, fz, ux, uy, uz];
      this.pendingListenerRotation = null;
    }
  }

  setListenerRotation(radians: number): void {
    this._autoFollowCamera = false;
    if (this.engine) {
      this.engine.setListenerRotation(radians);
    } else {
      this.pendingListenerRotation = radians;
      this.pendingListenerOrientation = null;
    }
  }

  attachToEntity(id: PlaybackId, entity: EntityRef, opts?: EntityAttachOptions): void {
    this.engine?.attachToEntity(id, entity, opts);
  }

  detachFromEntity(id: PlaybackId): void {
    this.engine?.detachFromEntity(id);
  }

  // ── Internal Engine Hooks ──────────────────────────────────────────────────

  /** @internal Connect Hyperion entity world-position lookup (Mode A/B/C parity). */
  _setEntityPositionResolver(resolver: EntityPositionResolver | null): void {
    this.entityPositionResolver = resolver;
  }

  /** @internal Update listener position from camera auto-follow without disabling `autoFollowCamera`. */
  _syncListenerPosition(x: number, y: number, z = 0): void {
    if (!this._autoFollowCamera) return;
    this.engine?.setListenerPosition(x, y, z);
  }

  /** @internal Update listener position, derived velocity, and rotation from camera auto-follow. */
  _syncListenerPose(x: number, y: number, z: number, rotation: number, dt: number): void {
    if (!this._autoFollowCamera || !this.engine) return;
    if (this.lastSyncedListenerPos && Number.isFinite(dt) && dt > 1e-6) {
      const [px, py, pz] = this.lastSyncedListenerPos;
      this.engine.setListenerVelocity((x - px) / dt, (y - py) / dt, (z - pz) / dt);
    }
    this.lastSyncedListenerPos = [x, y, z];
    if (z === 0) this.engine.setListenerPosition(x, y);
    else this.engine.setListenerPosition(x, y, z);
    if (this.lastSyncedListenerRot !== rotation) {
      this.lastSyncedListenerRot = rotation;
      this.engine.setListenerRotation(rotation);
    }
  }

  /** @internal Tick attached entities, Doppler velocities, and stream loop bounds. */
  _updateSpatial(dt: number): void {
    this.engine?.updateSpatial(dt, this.entityPositionResolver);
  }

  /** @internal Stop or detach playbacks bound to a destroyed entity. */
  _forgetEntity(entityId: number): void {
    this.engine?.forgetEntity(entityId);
  }

  /** @internal Detach all entity-bound playbacks on `clear()` / `reset()`. */
  _clearEntityAttachments(): void {
    this.engine?.clearEntityAttachments();
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────────

  async suspend(): Promise<void> {
    this.userSuspended = true;
    if (!this.ctx || this.ctx.state !== 'running') return;
    await this.ctx.suspend();
    this.emitState(this.ctx.state as AudioState);
  }

  async resume(): Promise<void> {
    this.userSuspended = false;
    if (!this.ctx || this.ctx.state === 'closed') return;
    await this.ctx.resume();
    this.engine?.retryBlockedStreams();
    if (this.ctx.state === 'running') {
      this.clearUnlockListeners();
    }
    this.emitState(this.ctx.state as AudioState);
  }

  async destroy(): Promise<void> {
    this.clearUnlockListeners();
    this.userSuspended = false;
    this.pendingListenerPos = null;
    this.pendingListenerVel = null;
    this.pendingListenerOrientation = null;
    this.pendingListenerRotation = null;
    this.lastSyncedListenerPos = null;
    this.lastSyncedListenerRot = null;
    this.pendingMasterVolume = 1;
    this.pendingMuted = false;
    this.pendingBuses.clear();
    this.pendingPolicies.clear();
    if (!this.ctx) return;
    const ctx = this.ctx;
    if (this.ctxStateListener && typeof ctx.removeEventListener === 'function') {
      ctx.removeEventListener('statechange', this.ctxStateListener);
    }
    this.ctxStateListener = null;
    this.ctx = null;
    this.engine?.destroy();
    this.engine = null;
    this.registry?.destroy();
    this.registry = null;
    this.emitState('uninitialized');
    try { await ctx.close(); } catch { /* context may already be closed */ }
  }

  setMasterVolume(volume: number): void {
    const clamped = Math.max(0, Math.min(1, volume));
    if (this.engine) {
      this.engine.setMasterVolume(clamped);
    } else {
      this.pendingMasterVolume = clamped;
    }
  }

  mute(): void {
    if (this.engine) {
      this.engine.mute();
    } else {
      this.pendingMuted = true;
    }
  }

  unmute(): void {
    if (this.engine) {
      this.engine.unmute();
    } else {
      this.pendingMuted = false;
    }
  }
}
