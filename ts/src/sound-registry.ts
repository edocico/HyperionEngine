import type {
  AudioBusName,
  SoundHandle,
  SoundLoadOptions,
  StreamLoadOptions,
} from './audio-types';

export type AudioDecoder = (data: ArrayBuffer) => Promise<AudioBuffer>;
export type AudioFetcher = (url: string) => Promise<ArrayBuffer>;
export type MediaElementFactory = (url: string) => HTMLAudioElement;

/** Reusable `HTMLAudioElement` + `MediaElementAudioSourceNode` voice slot. */
export interface StreamVoiceSlot {
  readonly element: HTMLAudioElement;
  source: MediaElementAudioSourceNode | null;
  inUse: boolean;
}

export interface BufferSoundEntry {
  readonly kind: 'buffer';
  readonly handle: SoundHandle;
  readonly url: string;
  readonly buffer: AudioBuffer;
  readonly defaultBus: AudioBusName;
}

export interface StreamSoundEntry {
  readonly kind: 'stream';
  readonly handle: SoundHandle;
  readonly url: string;
  readonly defaultBus: AudioBusName;
  readonly preload: 'none' | 'metadata' | 'auto';
  readonly crossOrigin: string | null;
  readonly pool: StreamVoiceSlot[];
}

export type SoundEntry = BufferSoundEntry | StreamSoundEntry;

function defaultMediaElementFactory(): HTMLAudioElement {
  if (typeof Audio !== 'undefined') {
    return new Audio();
  }
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    return document.createElement('audio');
  }
  throw new Error('HTMLAudioElement is not available in this environment.');
}

function defaultCrossOriginForUrl(url: string): string | null {
  if (url.startsWith('blob:') || url.startsWith('data:')) {
    return null;
  }
  return 'anonymous';
}

export class SoundRegistry {
  private readonly decoder: AudioDecoder;
  private readonly fetcher: AudioFetcher;
  private readonly mediaElementFactory: MediaElementFactory;
  private readonly entries = new Map<SoundHandle, SoundEntry>();
  private readonly urlToHandle = new Map<string, SoundHandle>();
  private readonly streamUrlToHandle = new Map<string, SoundHandle>();
  private readonly handleToUrl = new Map<SoundHandle, string>();
  private readonly inFlight = new Map<string, Promise<SoundHandle>>();
  private readonly streamInFlight = new Map<string, Promise<SoundHandle>>();
  private nextHandle = 0;

  constructor(
    decoder: AudioDecoder,
    fetcher: AudioFetcher,
    mediaElementFactory?: MediaElementFactory,
  ) {
    this.decoder = decoder;
    this.fetcher = fetcher;
    this.mediaElementFactory = mediaElementFactory ?? (() => defaultMediaElementFactory());
  }

  async load(url: string, opts?: SoundLoadOptions): Promise<SoundHandle> {
    const existing = this.urlToHandle.get(url);
    if (existing !== undefined) return existing;

    const inflight = this.inFlight.get(url);
    if (inflight) return inflight;

    const defaultBus: AudioBusName = opts?.bus ?? 'sfx';
    const promise = (async () => {
      const data = await this.fetcher(url);
      const buffer = await this.decoder(data);
      const handle = this.nextHandle++ as SoundHandle;
      this.entries.set(handle, {
        kind: 'buffer',
        handle,
        url,
        buffer,
        defaultBus,
      });
      this.urlToHandle.set(url, handle);
      this.handleToUrl.set(handle, url);
      return handle;
    })().finally(() => {
      if (this.inFlight.get(url) === promise) {
        this.inFlight.delete(url);
      }
    });

    this.inFlight.set(url, promise);
    return promise;
  }

  async loadStream(url: string, opts?: StreamLoadOptions): Promise<SoundHandle> {
    const existing = this.streamUrlToHandle.get(url);
    if (existing !== undefined) return existing;

    const inflight = this.streamInFlight.get(url);
    if (inflight) return inflight;

    const defaultBus: AudioBusName = opts?.bus ?? 'music';
    const preload = opts?.preload ?? 'metadata';
    const crossOrigin = opts?.crossOrigin !== undefined
      ? opts.crossOrigin
      : defaultCrossOriginForUrl(url);

    const promise = (async () => {
      const element = this.createConfiguredElement(url, preload, crossOrigin);
      if (opts?.waitForMetadata) {
        await new Promise<void>((resolve, reject) => {
          if (element.readyState >= 1) {
            resolve();
            return;
          }
          const onLoaded = (): void => {
            cleanup();
            resolve();
          };
          const onError = (): void => {
            cleanup();
            reject(new Error(`Failed to load audio stream metadata: ${url}`));
          };
          const cleanup = (): void => {
            element.removeEventListener('loadedmetadata', onLoaded);
            element.removeEventListener('error', onError);
          };
          element.addEventListener('loadedmetadata', onLoaded);
          element.addEventListener('error', onError);
        });
      }
      const handle = this.nextHandle++ as SoundHandle;
      this.entries.set(handle, {
        kind: 'stream',
        handle,
        url,
        defaultBus,
        preload,
        crossOrigin,
        pool: [{ element, source: null, inUse: false }],
      });
      this.streamUrlToHandle.set(url, handle);
      this.handleToUrl.set(handle, url);
      return handle;
    })().finally(() => {
      if (this.streamInFlight.get(url) === promise) {
        this.streamInFlight.delete(url);
      }
    });

    this.streamInFlight.set(url, promise);
    return promise;
  }

  acquireStreamSlot(handle: SoundHandle, ctx: AudioContext): StreamVoiceSlot | null {
    const entry = this.entries.get(handle);
    if (!entry || entry.kind !== 'stream') return null;
    let slot = entry.pool.find((s) => !s.inUse);
    if (!slot) {
      const element = this.createConfiguredElement(entry.url, entry.preload, entry.crossOrigin);
      slot = { element, source: null, inUse: false };
      entry.pool.push(slot);
    }
    if (!slot.source) {
      slot.source = ctx.createMediaElementSource(slot.element);
    }
    slot.inUse = true;
    return slot;
  }

  releaseStreamSlot(handle: SoundHandle, slot: StreamVoiceSlot): void {
    const entry = this.entries.get(handle);
    if (!entry || entry.kind !== 'stream') {
      slot.inUse = false;
      return;
    }
    slot.inUse = false;
  }

  getBuffer(handle: SoundHandle): AudioBuffer | undefined {
    const entry = this.entries.get(handle);
    return entry?.kind === 'buffer' ? entry.buffer : undefined;
  }

  getEntry(handle: SoundHandle): SoundEntry | undefined {
    return this.entries.get(handle);
  }

  isStream(handle: SoundHandle): boolean {
    return this.entries.get(handle)?.kind === 'stream';
  }

  getDuration(handle: SoundHandle): number {
    const entry = this.entries.get(handle);
    if (!entry) return 0;
    if (entry.kind === 'buffer') {
      return Number.isFinite(entry.buffer.duration) ? entry.buffer.duration : 0;
    }
    const dur = entry.pool[0]?.element.duration;
    return dur !== undefined && Number.isFinite(dur) ? dur : 0;
  }

  unload(handle: SoundHandle): void {
    const entry = this.entries.get(handle);
    if (entry) {
      if (entry.kind === 'stream') {
        this.disposeStreamEntry(entry);
        this.streamUrlToHandle.delete(entry.url);
      } else {
        this.urlToHandle.delete(entry.url);
      }
      this.entries.delete(handle);
    }
    this.handleToUrl.delete(handle);
  }

  destroy(): void {
    for (const entry of this.entries.values()) {
      if (entry.kind === 'stream') {
        this.disposeStreamEntry(entry);
      }
    }
    this.entries.clear();
    this.urlToHandle.clear();
    this.streamUrlToHandle.clear();
    this.handleToUrl.clear();
    this.inFlight.clear();
    this.streamInFlight.clear();
  }

  async loadAll(
    urls: string[],
    opts?: { onProgress?: (loaded: number, total: number) => void; bus?: AudioBusName },
  ): Promise<SoundHandle[]> {
    let loaded = 0;
    return Promise.all(
      urls.map(async (url) => {
        const handle = await this.load(url, opts?.bus ? { bus: opts.bus } : undefined);
        loaded++;
        opts?.onProgress?.(loaded, urls.length);
        return handle;
      }),
    );
  }

  get count(): number {
    return this.entries.size;
  }

  private createConfiguredElement(
    url: string,
    preload: 'none' | 'metadata' | 'auto',
    crossOrigin: string | null,
  ): HTMLAudioElement {
    const element = this.mediaElementFactory(url);
    element.preload = preload;
    if (crossOrigin !== null) {
      element.crossOrigin = crossOrigin;
    }
    element.src = url;
    return element;
  }

  private disposeStreamEntry(entry: StreamSoundEntry): void {
    for (const slot of entry.pool) {
      try { slot.element.pause(); } catch { /* ignore */ }
      try { slot.source?.disconnect(); } catch { /* ignore */ }
      slot.source = null;
      slot.inUse = false;
      try {
        slot.element.removeAttribute?.('src');
        slot.element.load?.();
      } catch { /* ignore */ }
    }
    entry.pool.length = 0;
  }
}
