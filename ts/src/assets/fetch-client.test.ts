import { describe, it, expect, vi } from 'vitest';
import { AssetFetchClient, AssetHttpError } from './fetch-client';

function makeResponse(body: Uint8Array | string, init?: ResponseInit): Response {
  return new Response(body as BodyInit, init);
}

describe('AssetFetchClient', () => {
  it('resolves relative URLs against basePath while leaving absolute, root, blob, and data URLs untouched', () => {
    const client = new AssetFetchClient({ basePath: '/assets/' });
    expect(client.resolveUrl('hero.png')).toBe('/assets/hero.png');
    expect(client.resolveUrl('./ui/btn.png')).toBe('/assets/ui/btn.png');
    expect(client.resolveUrl('/textures/sky.png')).toBe('/textures/sky.png');
    expect(client.resolveUrl('https://cdn.example.com/a.png')).toBe('https://cdn.example.com/a.png');
    expect(client.resolveUrl('http://localhost:8080/a.png')).toBe('http://localhost:8080/a.png');
    expect(client.resolveUrl('//cdn.example.com/a.png')).toBe('//cdn.example.com/a.png');
    expect(client.resolveUrl('blob:http://localhost/123')).toBe('blob:http://localhost/123');
    expect(client.resolveUrl('data:image/png;base64,abc')).toBe('data:image/png;base64,abc');
  });

  it('retries transient HTTP statuses with exponential backoff and merges static + async + per-request headers', async () => {
    let calls = 0;
    const seenHeaders: Array<Headers> = [];
    const sleeps: number[] = [];
    const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      calls++;
      seenHeaders.push(new Headers(init?.headers));
      if (calls < 3) {
        return makeResponse('busy', { status: 503 });
      }
      return makeResponse('ok-payload', {
        status: 200,
        headers: { 'content-type': 'text/plain' },
      });
    });

    const client = new AssetFetchClient({
      fetch: fetchFn as unknown as typeof fetch,
      headers: async () => ({ Authorization: 'Bearer token-123', 'X-Global': '1' }),
      retry: { maxRetries: 3, baseDelayMs: 10, maxDelayMs: 100, jitter: false },
      sleep: async (ms) => { sleeps.push(ms); },
    });

    const res = await client.fetchBytes('hello.txt', {
      headers: { 'X-Req': 'yes' },
    });

    expect(calls).toBe(3);
    expect(sleeps).toEqual([10, 20]);
    expect(new TextDecoder().decode(res.bytes)).toBe('ok-payload');
    expect(res.fromCache).toBe(false);
    expect(seenHeaders[0].get('Authorization')).toBe('Bearer token-123');
    expect(seenHeaders[0].get('X-Global')).toBe('1');
    expect(seenHeaders[0].get('X-Req')).toBe('yes');
  });

  it('does NOT retry non-retryable 404 responses', async () => {
    const fetchFn = vi.fn(async () => makeResponse('missing', { status: 404 }));
    const client = new AssetFetchClient({
      fetch: fetchFn as unknown as typeof fetch,
      retry: { maxRetries: 3, baseDelayMs: 1, maxDelayMs: 10, jitter: false },
      sleep: async () => {},
    });

    await expect(client.fetchBytes('missing.bin')).rejects.toBeInstanceOf(AssetHttpError);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('cancels immediately on AbortSignal without retrying', async () => {
    const controller = new AbortController();
    const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      return await new Promise<Response>((_resolve, reject) => {
        const onAbort = () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        };
        if (init?.signal?.aborted) onAbort();
        else init?.signal?.addEventListener('abort', onAbort, { once: true });
      });
    });

    const client = new AssetFetchClient({
      fetch: fetchFn as unknown as typeof fetch,
      retry: { maxRetries: 3, baseDelayMs: 10, maxDelayMs: 50, jitter: false },
    });

    const promise = client.fetchBytes('slow.bin', { signal: controller.signal });
    setTimeout(() => controller.abort(), 5);
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('enforces per-request timeoutMs and retries if attempts remain', async () => {
    let attempt = 0;
    const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      attempt++;
      if (attempt === 1) {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('timeout');
            err.name = 'AbortError';
            reject(err);
          }, { once: true });
        });
      }
      return makeResponse('recovered', { status: 200 });
    });

    const client = new AssetFetchClient({
      fetch: fetchFn as unknown as typeof fetch,
      timeoutMs: 15,
      retry: { maxRetries: 1, baseDelayMs: 1, maxDelayMs: 5, jitter: false },
      sleep: async () => {},
    });

    const res = await client.fetchBytes('flaky.txt');
    expect(attempt).toBe(2);
    expect(new TextDecoder().decode(res.bytes)).toBe('recovered');
  });

  it('supports Cache API hit/miss/evict/clear and safely no-ops when caches is unavailable (SSR)', async () => {
    const store = new Map<string, Response>();
    const fakeCache = {
      match: vi.fn(async (key: RequestInfo | URL) => {
        const hit = store.get(String(key));
        return hit ? hit.clone() : undefined;
      }),
      put: vi.fn(async (key: RequestInfo | URL, resp: Response) => {
        store.set(String(key), resp.clone());
      }),
      delete: vi.fn(async (key: RequestInfo | URL) => store.delete(String(key))),
    };
    const fakeCaches = {
      open: vi.fn(async () => fakeCache),
      delete: vi.fn(async () => {
        store.clear();
        return true;
      }),
    };

    const fetchFn = vi.fn(async () => makeResponse('cached-data', { status: 200, headers: { 'content-type': 'text/plain' } }));
    const client = new AssetFetchClient({
      fetch: fetchFn as unknown as typeof fetch,
      cacheName: 'hyperion-test-cache',
      cacheStorage: fakeCaches as unknown as CacheStorage,
    });

    const first = await client.fetchBytes('/a.txt');
    expect(first.fromCache).toBe(false);
    expect(fetchFn).toHaveBeenCalledTimes(1);

    const second = await client.fetchBytes('/a.txt');
    expect(second.fromCache).toBe(true);
    expect(new TextDecoder().decode(second.bytes)).toBe('cached-data');
    expect(fetchFn).toHaveBeenCalledTimes(1);

    expect(await client.evictCached('/a.txt')).toBe(true);
    expect(await client.clearCache()).toBe(true);

    // SSR: no cacheStorage & global caches undefined
    const ssrClient = new AssetFetchClient({
      fetch: fetchFn as unknown as typeof fetch,
      cacheName: 'hyperion-ssr',
      cacheStorage: null,
    });
    expect(ssrClient.hasCustomTransport()).toBe(true);
    expect(await ssrClient.clearCache()).toBe(false);
    expect(await ssrClient.evictCached('/a.txt')).toBe(false);
  });

  it('reports incremental byte progress when streaming response body', async () => {
    const chunks = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6, 7])];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of chunks) controller.enqueue(c);
        controller.close();
      },
    });
    const fetchFn = vi.fn(async () => new Response(stream, {
      status: 200,
      headers: { 'content-length': '7' },
    }));
    const client = new AssetFetchClient({ fetch: fetchFn as unknown as typeof fetch });
    const events: Array<[number, number]> = [];
    const res = await client.fetchBytes('/stream.bin', {
      onBytes: (loaded, total) => events.push([loaded, total]),
    });
    expect(Array.from(res.bytes)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(events).toEqual([
      [3, 7],
      [7, 7],
    ]);
  });
});
