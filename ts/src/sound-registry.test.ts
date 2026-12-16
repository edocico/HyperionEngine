import { describe, it, expect, vi } from 'vitest';
import { SoundRegistry } from './sound-registry';
import type { SoundHandle } from './audio-types';

function mockAudioBuffer(duration = 1, channels = 2, sampleRate = 44100): AudioBuffer {
  return {
    duration,
    numberOfChannels: channels,
    sampleRate,
    length: duration * sampleRate,
    getChannelData: vi.fn(() => new Float32Array(duration * sampleRate)),
    copyFromChannel: vi.fn(),
    copyToChannel: vi.fn(),
  } as unknown as AudioBuffer;
}

function mockDecoder(): (data: ArrayBuffer) => Promise<AudioBuffer> {
  return vi.fn(async () => mockAudioBuffer());
}

function mockFetcher(): (url: string) => Promise<ArrayBuffer> {
  return vi.fn(async () => new ArrayBuffer(1024));
}

describe('SoundRegistry', () => {
  it('load returns a SoundHandle', async () => {
    const reg = new SoundRegistry(mockDecoder(), mockFetcher());
    const handle = await reg.load('test.mp3');
    expect(typeof handle).toBe('number');
  });

  it('load calls fetch then decode', async () => {
    const decode = mockDecoder();
    const fetch = mockFetcher();
    const reg = new SoundRegistry(decode, fetch);
    await reg.load('sfx/click.ogg');
    expect(fetch).toHaveBeenCalledWith('sfx/click.ogg');
    expect(decode).toHaveBeenCalled();
  });

  it('getBuffer returns the decoded AudioBuffer', async () => {
    const buf = mockAudioBuffer(2);
    const decode = vi.fn(async () => buf);
    const reg = new SoundRegistry(decode, mockFetcher());
    const handle = await reg.load('test.mp3');
    expect(reg.getBuffer(handle)).toBe(buf);
  });

  it('getBuffer returns undefined for unknown handle', () => {
    const reg = new SoundRegistry(mockDecoder(), mockFetcher());
    expect(reg.getBuffer(999 as SoundHandle)).toBeUndefined();
  });

  it('assigns incrementing handles', async () => {
    const reg = new SoundRegistry(mockDecoder(), mockFetcher());
    const h1 = await reg.load('a.mp3');
    const h2 = await reg.load('b.mp3');
    expect(h2).toBe(h1 + 1);
  });

  it('deduplicates by URL', async () => {
    const decode = mockDecoder();
    const reg = new SoundRegistry(decode, mockFetcher());
    const h1 = await reg.load('same.mp3');
    const h2 = await reg.load('same.mp3');
    expect(h1).toBe(h2);
    expect(decode).toHaveBeenCalledTimes(1);
  });

  it('deduplicates concurrent load() calls for the same URL to a single fetch', async () => {
    let resolveFetch!: (buf: ArrayBuffer) => void;
    const fetch = vi.fn(() => new Promise<ArrayBuffer>((res) => { resolveFetch = res; }));
    const decode = mockDecoder();
    const reg = new SoundRegistry(decode, fetch);

    const p1 = reg.load('sfx.wav');
    const p2 = reg.load('sfx.wav');

    expect(fetch).toHaveBeenCalledTimes(1);

    resolveFetch(new ArrayBuffer(512));
    const [h1, h2] = await Promise.all([p1, p2]);
    expect(h1).toBe(h2);
    expect(decode).toHaveBeenCalledTimes(1);
  });

  it('clears in-flight tracking on failure so subsequent load() retries', async () => {
    const fetch = vi.fn()
      .mockRejectedValueOnce(new Error('network error'))
      .mockResolvedValueOnce(new ArrayBuffer(512));
    const reg = new SoundRegistry(mockDecoder(), fetch);

    await expect(reg.load('retry.wav')).rejects.toThrow('network error');
    const h = await reg.load('retry.wav');
    expect(typeof h).toBe('number');
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe('SoundRegistry batch loading', () => {
  it('loadAll returns handles in URL order', async () => {
    const reg = new SoundRegistry(mockDecoder(), mockFetcher());
    const handles = await reg.loadAll(['a.mp3', 'b.mp3', 'c.mp3']);
    expect(handles).toHaveLength(3);
    expect(handles[1]).toBe(handles[0] + 1);
    expect(handles[2]).toBe(handles[0] + 2);
  });

  it('loadAll fires onProgress after each sound', async () => {
    const reg = new SoundRegistry(mockDecoder(), mockFetcher());
    const progress: [number, number][] = [];
    await reg.loadAll(['a.mp3', 'b.mp3'], {
      onProgress: (loaded, total) => progress.push([loaded, total]),
    });
    expect(progress).toEqual([[1, 2], [2, 2]]);
  });

  it('loadAll with empty array returns empty', async () => {
    const reg = new SoundRegistry(mockDecoder(), mockFetcher());
    const handles = await reg.loadAll([]);
    expect(handles).toEqual([]);
  });

  it('loadAll starts all fetches in parallel and preserves URL order', async () => {
    const resolvers = new Map<string, (buf: ArrayBuffer) => void>();
    const fetch = vi.fn((url: string) => new Promise<ArrayBuffer>((res) => {
      resolvers.set(url, res);
    }));
    const bufA = mockAudioBuffer(1);
    const bufB = mockAudioBuffer(2);
    const decode = vi.fn(async (data: ArrayBuffer) => (data.byteLength === 1 ? bufA : bufB));
    const reg = new SoundRegistry(decode, fetch);

    const progress: [number, number][] = [];
    const allPromise = reg.loadAll(['a.wav', 'b.wav'], {
      onProgress: (loaded, total) => progress.push([loaded, total]),
    });

    // Both fetches must be initiated concurrently before either resolves
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledWith('a.wav');
    expect(fetch).toHaveBeenCalledWith('b.wav');

    // Resolve b.wav first, then a.wav
    resolvers.get('b.wav')!(new ArrayBuffer(2));
    await Promise.resolve();
    resolvers.get('a.wav')!(new ArrayBuffer(1));

    const handles = await allPromise;
    expect(handles).toHaveLength(2);
    expect(reg.getBuffer(handles[0])).toBe(bufA);
    expect(reg.getBuffer(handles[1])).toBe(bufB);
    expect(progress).toEqual([[1, 2], [2, 2]]);
  });
});

describe('SoundRegistry unload + destroy', () => {
  it('unload removes a sound by handle', async () => {
    const reg = new SoundRegistry(mockDecoder(), mockFetcher());
    const h = await reg.load('test.mp3');
    expect(reg.getBuffer(h)).toBeDefined();
    reg.unload(h);
    expect(reg.getBuffer(h)).toBeUndefined();
    expect(reg.count).toBe(0);
  });

  it('unload removes URL dedup mapping', async () => {
    const decode = mockDecoder();
    const reg = new SoundRegistry(decode, mockFetcher());
    const h1 = await reg.load('test.mp3');
    reg.unload(h1);
    const h2 = await reg.load('test.mp3');
    expect(decode).toHaveBeenCalledTimes(2);
    expect(h2).not.toBe(h1);
  });

  it('unload is no-op for unknown handle', () => {
    const reg = new SoundRegistry(mockDecoder(), mockFetcher());
    expect(() => reg.unload(999 as SoundHandle)).not.toThrow();
  });

  it('destroy clears all sounds', async () => {
    const reg = new SoundRegistry(mockDecoder(), mockFetcher());
    await reg.load('a.mp3');
    await reg.load('b.mp3');
    expect(reg.count).toBe(2);
    reg.destroy();
    expect(reg.count).toBe(0);
  });
});
