import {
  createAbortError,
  type AssetManagerOptions,
  type HeadersProvider,
  type RetryPolicy,
} from './types';

const DEFAULT_RETRY_STATUSES: readonly number[] = [408, 425, 429, 500, 502, 503, 504];

/** HTTP error thrown when a non-OK response is returned by {@link AssetFetchClient}. */
export class AssetHttpError extends Error {
  readonly status: number;
  readonly url: string;

  constructor(url: string, status: number, message?: string) {
    super(message ?? `Failed to fetch '${url}': HTTP ${status}`);
    this.name = 'AssetHttpError';
    this.status = status;
    this.url = url;
  }
}

export interface FetchBytesOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly retry?: RetryPolicy;
  readonly headers?: Record<string, string>;
  readonly cache?: boolean;
  readonly onBytes?: (loaded: number, total: number) => void;
}

export interface FetchBytesResult {
  readonly bytes: Uint8Array;
  readonly contentType: string;
  readonly fromCache: boolean;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(createAbortError());
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isAbsoluteOrSpecialUrl(url: string): boolean {
  return (
    url.startsWith('http://')
    || url.startsWith('https://')
    || url.startsWith('//')
    || url.startsWith('blob:')
    || url.startsWith('data:')
    || url.startsWith('/')
  );
}

/**
 * Resilient fetch client supporting basePath resolution, retry with exponential
 * backoff + jitter, per-request timeouts, `AbortController` cancellation,
 * custom `fetch`, static/async auth headers, and SSR-safe Cache API persistence.
 */
export class AssetFetchClient {
  private basePath = '';
  private fetchImpl?: typeof fetch;
  private headersProvider?: HeadersProvider;
  private timeoutMs = 30_000;
  private retry: Required<RetryPolicy> = {
    maxRetries: 2,
    baseDelayMs: 150,
    maxDelayMs: 3000,
    jitter: true,
    retryOnStatuses: DEFAULT_RETRY_STATUSES,
  };
  private cacheName: string | null = null;
  private cacheStorageOverride: CacheStorage | null | undefined = undefined;
  private sleepFn: (ms: number, signal?: AbortSignal) => Promise<void> = defaultSleep;

  constructor(opts?: AssetManagerOptions) {
    if (opts) this.configure(opts);
  }

  configure(opts: AssetManagerOptions): void {
    if (opts.basePath !== undefined) this.basePath = opts.basePath;
    if (opts.fetch !== undefined) this.fetchImpl = opts.fetch;
    if (opts.headers !== undefined) this.headersProvider = opts.headers;
    if (opts.timeoutMs !== undefined) this.timeoutMs = Math.max(0, opts.timeoutMs);
    if (opts.cacheName !== undefined) this.cacheName = opts.cacheName;
    if (opts.cacheStorage !== undefined) this.cacheStorageOverride = opts.cacheStorage;
    if (opts.sleep !== undefined) this.sleepFn = opts.sleep;
    if (opts.retry) {
      this.retry = {
        maxRetries: Math.max(0, opts.retry.maxRetries ?? this.retry.maxRetries),
        baseDelayMs: Math.max(0, opts.retry.baseDelayMs ?? this.retry.baseDelayMs),
        maxDelayMs: Math.max(0, opts.retry.maxDelayMs ?? this.retry.maxDelayMs),
        jitter: opts.retry.jitter ?? this.retry.jitter,
        retryOnStatuses: opts.retry.retryOnStatuses ?? this.retry.retryOnStatuses,
      };
    }
  }

  /** Resolve a relative asset path against `basePath`, leaving absolute/special URLs intact. */
  resolveUrl(src: string): string {
    if (!this.basePath || isAbsoluteOrSpecialUrl(src)) return src;
    const prefix = this.basePath.replace(/\/+$/, '');
    const clean = src.replace(/^\.\//, '').replace(/^\/+/, '');
    return prefix ? `${prefix}/${clean}` : clean;
  }

  /**
   * Returns `true` when requests should go through `AssetFetchClient` rather
   * than passing a raw URL directly to `loadTexture` / `loadAudio`.
   */
  hasCustomTransport(perRequestHeaders?: Record<string, string>, cacheOverride?: boolean): boolean {
    if (this.fetchImpl) return true;
    if (this.headersProvider) return true;
    if (perRequestHeaders && Object.keys(perRequestHeaders).length > 0) return true;
    if (cacheOverride !== false && this.cacheName) return true;
    return false;
  }

  private getCacheStorage(): CacheStorage | null {
    if (this.cacheStorageOverride !== undefined) return this.cacheStorageOverride;
    if (typeof globalThis !== 'undefined' && 'caches' in globalThis && globalThis.caches) {
      return globalThis.caches;
    }
    return null;
  }

  private async resolveHeaders(perRequest?: Record<string, string>): Promise<Record<string, string> | undefined> {
    const base = typeof this.headersProvider === 'function'
      ? await this.headersProvider()
      : this.headersProvider;
    if (!base && !perRequest) return undefined;
    return { ...(base ?? {}), ...(perRequest ?? {}) };
  }

  private getFetch(): typeof fetch {
    if (this.fetchImpl) return this.fetchImpl;
    if (typeof globalThis.fetch === 'function') return globalThis.fetch.bind(globalThis);
    throw new Error('fetch API is not available in this environment; pass AssetManagerOptions.fetch');
  }

  private computeDelay(attempt: number, policy: Required<RetryPolicy>): number {
    const raw = Math.min(policy.maxDelayMs, policy.baseDelayMs * Math.pow(2, attempt));
    if (!policy.jitter) return raw;
    const factor = 0.75 + Math.random() * 0.5;
    return Math.round(raw * factor);
  }

  private async readBody(
    response: Response,
    onBytes?: (loaded: number, total: number) => void,
  ): Promise<Uint8Array> {
    const contentLengthHeader = response.headers.get('content-length');
    const declaredTotal = contentLengthHeader ? Number(contentLengthHeader) : 0;
    const expectedTotal = Number.isFinite(declaredTotal) && declaredTotal > 0 ? declaredTotal : 0;

    if (onBytes && response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let received = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          chunks.push(value);
          received += value.byteLength;
          onBytes(received, Math.max(expectedTotal, received));
        }
      }
      const out = new Uint8Array(received);
      let offset = 0;
      for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return out;
    }

    const buf = new Uint8Array(await response.arrayBuffer());
    onBytes?.(buf.byteLength, Math.max(expectedTotal, buf.byteLength));
    return buf;
  }

  /** Fetch binary bytes with retry/backoff, timeout, abort cancellation, headers, and optional Cache API. */
  async fetchBytes(src: string, opts?: FetchBytesOptions): Promise<FetchBytesResult> {
    if (opts?.signal?.aborted) throw createAbortError();
    const url = this.resolveUrl(src);
    const useCache = opts?.cache !== false && Boolean(this.cacheName);
    const cacheStorage = useCache ? this.getCacheStorage() : null;

    if (cacheStorage && this.cacheName) {
      try {
        const cache = await cacheStorage.open(this.cacheName);
        const cached = await cache.match(url);
        if (cached) {
          const bytes = await this.readBody(cached, opts?.onBytes);
          return {
            bytes,
            contentType: cached.headers.get('content-type') ?? 'application/octet-stream',
            fromCache: true,
          };
        }
      } catch {
        // Cache API read failure should never block network fetches.
      }
    }

    const fetchFn = this.getFetch();
    const headers = await this.resolveHeaders(opts?.headers);
    const timeoutMs = opts?.timeoutMs !== undefined ? Math.max(0, opts.timeoutMs) : this.timeoutMs;
    const policy: Required<RetryPolicy> = opts?.retry
      ? {
          maxRetries: Math.max(0, opts.retry.maxRetries ?? this.retry.maxRetries),
          baseDelayMs: Math.max(0, opts.retry.baseDelayMs ?? this.retry.baseDelayMs),
          maxDelayMs: Math.max(0, opts.retry.maxDelayMs ?? this.retry.maxDelayMs),
          jitter: opts.retry.jitter ?? this.retry.jitter,
          retryOnStatuses: opts.retry.retryOnStatuses ?? this.retry.retryOnStatuses,
        }
      : this.retry;

    let lastError: unknown;
    for (let attempt = 0; attempt <= policy.maxRetries; attempt++) {
      if (opts?.signal?.aborted) throw createAbortError();

      const attemptController = new AbortController();
      let timedOut = false;
      const onCallerAbort = () => attemptController.abort();
      opts?.signal?.addEventListener('abort', onCallerAbort, { once: true });
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            attemptController.abort();
          }, timeoutMs)
        : undefined;

      try {
        const response = await fetchFn(url, {
          ...(headers ? { headers } : {}),
          signal: attemptController.signal,
        });

        if (!response.ok) {
          const httpErr = new AssetHttpError(url, response.status);
          const retryable = policy.retryOnStatuses.includes(response.status);
          if (!retryable || attempt >= policy.maxRetries) {
            throw httpErr;
          }
          lastError = httpErr;
        } else {
          const bytes = await this.readBody(response, opts?.onBytes);
          const contentType = response.headers.get('content-type') ?? 'application/octet-stream';

          if (cacheStorage && this.cacheName) {
            try {
              const cache = await cacheStorage.open(this.cacheName);
              const copy = new Uint8Array(bytes.byteLength);
              copy.set(bytes);
              await cache.put(
                url,
                new Response(copy, {
                  status: 200,
                  headers: { 'content-type': contentType },
                }),
              );
            } catch {
              // Ignore quota or opaque-cache errors.
            }
          }

          return { bytes, contentType, fromCache: false };
        }
      } catch (err) {
        if (opts?.signal?.aborted) throw createAbortError();
        if (err instanceof AssetHttpError && !policy.retryOnStatuses.includes(err.status)) {
          throw err;
        }
        lastError = timedOut
          ? new Error(`Request timed out after ${timeoutMs}ms: '${url}'`)
          : err;
        if (attempt >= policy.maxRetries) {
          throw lastError;
        }
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        opts?.signal?.removeEventListener('abort', onCallerAbort);
      }

      const delay = this.computeDelay(attempt, policy);
      await this.sleepFn(delay, opts?.signal);
    }

    throw lastError ?? new Error(`Failed to fetch '${url}'`);
  }

  /** Fetch and decode UTF-8 text. */
  async fetchText(src: string, opts?: FetchBytesOptions): Promise<string> {
    const res = await this.fetchBytes(src, opts);
    return new TextDecoder('utf-8').decode(res.bytes);
  }

  /** Fetch and parse JSON payload. */
  async fetchJson<T = unknown>(src: string, opts?: FetchBytesOptions): Promise<T> {
    const text = await this.fetchText(src, opts);
    return JSON.parse(text) as T;
  }

  /** Delete a single entry from Cache API storage. Returns `false` if cache is disabled/unavailable. */
  async evictCached(src: string): Promise<boolean> {
    const cacheStorage = this.getCacheStorage();
    if (!cacheStorage || !this.cacheName) return false;
    try {
      const cache = await cacheStorage.open(this.cacheName);
      return await cache.delete(this.resolveUrl(src));
    } catch {
      return false;
    }
  }

  /** Delete the entire Cache API bucket. Returns `false` if cache is disabled/unavailable. */
  async clearCache(): Promise<boolean> {
    const cacheStorage = this.getCacheStorage();
    if (!cacheStorage || !this.cacheName) return false;
    try {
      return await cacheStorage.delete(this.cacheName);
    } catch {
      return false;
    }
  }
}
