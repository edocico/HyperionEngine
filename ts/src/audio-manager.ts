import type { SoundHandle, PlaybackId, PlaybackOptions, SpatialConfig } from './audio-types';
import { DEFAULT_SPATIAL_CONFIG } from './audio-types';
import { SoundRegistry } from './sound-registry';
import { PlaybackEngine } from './playback-engine';

export type AudioState = AudioContextState | 'uninitialized';

export interface AudioManagerOptions {
  /** Factory for creating AudioContext. Overridable for testing. */
  contextFactory?: () => AudioContext;
  /** Spatial audio configuration. */
  spatial?: Partial<SpatialConfig>;
  /** Event target for automatic first-gesture unlock when initialized in `'suspended'` state. */
  unlockTarget?: EventTarget | null;
}

const UNLOCK_EVENTS = ['pointerdown', 'keydown', 'touchstart'] as const;

export class AudioManager {
  private ctx: AudioContext | null = null;
  private registry: SoundRegistry | null = null;
  private engine: PlaybackEngine | null = null;
  private readonly contextFactory: () => AudioContext;
  private spatialConfig: SpatialConfig;
  private readonly unlockTarget: EventTarget | null;
  private userSuspended = false;
  private detachUnlock: (() => void) | null = null;
  private _autoFollowCamera = true;
  private pendingListenerPos: [number, number] | null = null;
  private pendingMasterVolume = 1;
  private pendingMuted = false;

  constructor(opts?: AudioManagerOptions) {
    this.contextFactory = opts?.contextFactory ?? (() => new AudioContext());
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

  /** Whether `Hyperion.tick()` automatically syncs the listener position to the camera. */
  get autoFollowCamera(): boolean {
    return this._autoFollowCamera;
  }

  /** Enable or disable automatic synchronization of the audio listener to the camera in `Hyperion.tick()`. */
  setAutoListenerFollow(enabled: boolean): void {
    this._autoFollowCamera = enabled;
  }

  /** Current WebAudio context state, or `'uninitialized'` before `init()`. */
  get state(): AudioState {
    return this.ctx ? this.ctx.state : 'uninitialized';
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
      if (this.ctx.state !== 'suspended') {
        this.clearUnlockListeners();
        return;
      }
      void this.ctx
        .resume()
        .then(() => {
          if (this.ctx?.state === 'running') {
            this.clearUnlockListeners();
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
    );
    this.engine = new PlaybackEngine(this.ctx, this.spatialConfig);
    this.engine.setMasterVolume(this.pendingMasterVolume);
    if (this.pendingMuted) {
      this.engine.mute();
    }
    if (this.pendingListenerPos) {
      this.engine.setListenerPosition(this.pendingListenerPos[0], this.pendingListenerPos[1]);
      this.pendingListenerPos = null;
    }
    if (this.ctx.state === 'suspended') {
      this.armFirstGestureUnlock();
    }
  }

  async load(url: string): Promise<SoundHandle> {
    this.init();
    return this.registry!.load(url);
  }

  async loadAll(
    urls: string[],
    opts?: { onProgress?: (loaded: number, total: number) => void },
  ): Promise<SoundHandle[]> {
    this.init();
    return this.registry!.loadAll(urls, opts);
  }

  play(handle: SoundHandle, opts?: PlaybackOptions): PlaybackId | null {
    this.init();
    const buffer = this.registry!.getBuffer(handle);
    if (!buffer) return null;
    return this.engine!.play(buffer, opts);
  }

  stop(id: PlaybackId): void {
    this.engine?.stop(id);
  }

  setVolume(id: PlaybackId, volume: number): void {
    this.engine?.setVolume(id, volume);
  }

  setPitch(id: PlaybackId, pitch: number): void {
    this.engine?.setPitch(id, pitch);
  }

  stopAll(): void {
    this.engine?.stopAll();
  }

  setSoundPosition(id: PlaybackId, x: number, y: number): void {
    this.engine?.setSoundPosition(id, x, y);
  }

  /** Update spatial audio configuration (pan spread, rolloff, max distance). */
  setSpatialConfig(partial: Partial<SpatialConfig>): void {
    this.spatialConfig = { ...this.spatialConfig, ...partial };
    this.engine?.setSpatialConfig(partial);
  }

  setListenerPosition(x: number, y: number): void {
    this._autoFollowCamera = false;
    if (this.engine) {
      this.engine.setListenerPosition(x, y);
    } else {
      this.pendingListenerPos = [x, y];
    }
  }

  /** @internal Update listener position from camera auto-follow without disabling `autoFollowCamera`. */
  _syncListenerPosition(x: number, y: number): void {
    if (!this._autoFollowCamera) return;
    this.engine?.setListenerPosition(x, y);
  }

  async suspend(): Promise<void> {
    this.userSuspended = true;
    if (!this.ctx || this.ctx.state !== 'running') return;
    await this.ctx.suspend();
  }

  async resume(): Promise<void> {
    this.userSuspended = false;
    if (!this.ctx || this.ctx.state === 'closed') return;
    await this.ctx.resume();
    if (this.ctx.state === 'running') {
      this.clearUnlockListeners();
    }
  }

  async destroy(): Promise<void> {
    this.clearUnlockListeners();
    this.userSuspended = false;
    this.pendingListenerPos = null;
    this.pendingMasterVolume = 1;
    this.pendingMuted = false;
    if (!this.ctx) return;
    const ctx = this.ctx;
    this.ctx = null;
    this.engine?.destroy();
    this.engine = null;
    this.registry?.destroy();
    this.registry = null;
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

  unload(handle: SoundHandle): void {
    this.registry?.unload(handle);
  }
}
