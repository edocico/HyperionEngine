import type { SoundHandle } from './audio-types';

export type AudioDecoder = (data: ArrayBuffer) => Promise<AudioBuffer>;
export type AudioFetcher = (url: string) => Promise<ArrayBuffer>;

export class SoundRegistry {
  private readonly decoder: AudioDecoder;
  private readonly fetcher: AudioFetcher;
  private readonly buffers = new Map<SoundHandle, AudioBuffer>();
  private readonly urlToHandle = new Map<string, SoundHandle>();
  private readonly handleToUrl = new Map<SoundHandle, string>();
  private readonly inFlight = new Map<string, Promise<SoundHandle>>();
  private nextHandle = 0;

  constructor(decoder: AudioDecoder, fetcher: AudioFetcher) {
    this.decoder = decoder;
    this.fetcher = fetcher;
  }

  async load(url: string): Promise<SoundHandle> {
    const existing = this.urlToHandle.get(url);
    if (existing !== undefined) return existing;

    const inflight = this.inFlight.get(url);
    if (inflight) return inflight;

    const promise = (async () => {
      const data = await this.fetcher(url);
      const buffer = await this.decoder(data);
      const handle = this.nextHandle++ as SoundHandle;
      this.buffers.set(handle, buffer);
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

  getBuffer(handle: SoundHandle): AudioBuffer | undefined {
    return this.buffers.get(handle);
  }

  unload(handle: SoundHandle): void {
    this.buffers.delete(handle);
    const url = this.handleToUrl.get(handle);
    if (url !== undefined) {
      this.urlToHandle.delete(url);
      this.handleToUrl.delete(handle);
    }
  }

  destroy(): void {
    this.buffers.clear();
    this.urlToHandle.clear();
    this.handleToUrl.clear();
    this.inFlight.clear();
  }

  async loadAll(
    urls: string[],
    opts?: { onProgress?: (loaded: number, total: number) => void },
  ): Promise<SoundHandle[]> {
    let loaded = 0;
    return Promise.all(
      urls.map(async (url) => {
        const handle = await this.load(url);
        loaded++;
        opts?.onProgress?.(loaded, urls.length);
        return handle;
      }),
    );
  }

  get count(): number {
    return this.buffers.size;
  }
}
