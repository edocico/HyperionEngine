import type { KTX2Variants, LoadTextureOptions, TextureHandle } from '../types';
import type { SoundHandle, SoundLoadOptions, StreamLoadOptions } from '../audio-types';
import { parseFontAtlas, type FontAtlas } from '../text/font-atlas';
import type { PrefabTemplate } from '../prefab/types';
import { AssetFetchClient } from './fetch-client';
import {
  createAbortError,
  type AssetDescriptor,
  type AssetKind,
  type AssetManifest,
  type AssetManagerOptions,
  type BundleLoadOptions,
  type FontAssetResult,
} from './types';

/** Host callbacks connecting {@link AssetManager} to a {@link Hyperion} instance (or test double). */
export interface AssetHost {
  loadTexture(url: string, opts?: LoadTextureOptions): Promise<TextureHandle>;
  unloadTexture(handle: TextureHandle): boolean;
  selectKTX2Variant(variants: KTX2Variants): string | null;
  loadAudio(url: string, opts?: SoundLoadOptions): Promise<SoundHandle>;
  loadAudioStream(url: string, opts?: StreamLoadOptions): Promise<SoundHandle>;
  unloadAudio(handle: SoundHandle): void;
  registerFont(name: string, atlas: FontAtlas, textureHandle: TextureHandle): void;
  registerPrefab(name: string, template: PrefabTemplate): void;
  unregisterPrefab(name: string): void;
  hasPrefab(name: string): boolean;
}

interface LoadedAssetEntry {
  readonly key: string;
  readonly kind: AssetKind;
  readonly value: unknown;
  refCount: number;
  readonly blobUrls: string[];
  readonly ownedTextureHandle?: TextureHandle;
  readonly ownedAudioHandle?: SoundHandle;
  readonly ownedPrefabName?: string;
}

interface BundleState {
  readonly name: string;
  readonly keys: string[];
  loaded: boolean;
  inFlight: Promise<Record<string, unknown>> | null;
}

function canCreateBlobUrl(): boolean {
  return (
    typeof Blob !== 'undefined'
    && typeof URL !== 'undefined'
    && typeof URL.createObjectURL === 'function'
  );
}

/**
 * Unified manifest-driven asset manager (`engine.assets` / `Assets`).
 *
 * Features:
 * - Multi-type loading (`texture`, `ktx2`, `audio`, `audioStream`, `font`,
 *   `json`, `text`, `binary`, `prefab`, `scene`)
 * - Bundle-based load/unload with shared-asset ref-counting
 * - Aggregated monotonic multi-type progress reporting
 * - `AbortController` cancellation with rollback of partial bundle loads
 * - Retry with exponential backoff + jitter, timeout, custom `fetch`/headers
 * - Optional SSR-safe Cache API persistence
 */
export class AssetManager {
  private readonly host: AssetHost;
  private readonly fetchClient: AssetFetchClient;
  private concurrency = 6;
  private readonly descriptors = new Map<string, AssetDescriptor>();
  private readonly aliases = new Map<string, string>();
  private readonly bundles = new Map<string, BundleState>();
  private readonly loaded = new Map<string, LoadedAssetEntry>();
  private readonly inFlightAssets = new Map<string, Promise<LoadedAssetEntry>>();
  private readonly handleToKey = new Map<number, string>();

  constructor(host: AssetHost, opts?: AssetManagerOptions) {
    this.host = host;
    this.fetchClient = new AssetFetchClient(opts);
    if (opts?.concurrency !== undefined) {
      this.concurrency = Math.max(1, Math.floor(opts.concurrency));
    }
  }

  /** Update global fetch, retry, timeout, concurrency, header, or cache configuration. */
  configure(opts: AssetManagerOptions): void {
    this.fetchClient.configure(opts);
    if (opts.concurrency !== undefined) {
      this.concurrency = Math.max(1, Math.floor(opts.concurrency));
    }
  }

  /** Initialize the manager from a typed {@link AssetManifest}. */
  init(manifest: AssetManifest): void {
    if (manifest.basePath !== undefined) {
      this.fetchClient.configure({ basePath: manifest.basePath });
    }
    for (const bundle of manifest.bundles) {
      this.addBundle(bundle.name, bundle.assets);
    }
  }

  /** Register a single asset descriptor (and its aliases). */
  add(descriptor: AssetDescriptor): void {
    this.descriptors.set(descriptor.key, descriptor);
    if (descriptor.alias) {
      const list = Array.isArray(descriptor.alias) ? descriptor.alias : [descriptor.alias];
      for (const a of list) {
        this.aliases.set(a, descriptor.key);
      }
    }
  }

  /** Register a named bundle of assets. */
  addBundle(name: string, assets: readonly AssetDescriptor[]): void {
    const keys: string[] = [];
    for (const desc of assets) {
      this.add(desc);
      if (!keys.includes(desc.key)) keys.push(desc.key);
    }
    const existing = this.bundles.get(name);
    if (existing) {
      for (const k of keys) {
        if (!existing.keys.includes(k)) existing.keys.push(k);
      }
      return;
    }
    this.bundles.set(name, { name, keys, loaded: false, inFlight: null });
  }

  /** Resolve a relative URL against configured `basePath`. */
  resolveUrl(src: string): string {
    return this.fetchClient.resolveUrl(src);
  }

  private resolveKey(keyOrAlias: string): string {
    return this.aliases.get(keyOrAlias) ?? keyOrAlias;
  }

  /** Check whether an asset (or alias) is currently loaded. */
  has(keyOrAlias: string): boolean {
    return this.loaded.has(this.resolveKey(keyOrAlias));
  }

  /** Check whether a named bundle is currently loaded. */
  isBundleLoaded(name: string): boolean {
    return this.bundles.get(name)?.loaded ?? false;
  }

  /** List registered bundle names. */
  listBundles(): string[] {
    return [...this.bundles.keys()];
  }

  /** Get a loaded asset value by key or alias (`undefined` if not loaded). */
  get<T = unknown>(keyOrAlias: string): T | undefined {
    const entry = this.loaded.get(this.resolveKey(keyOrAlias));
    return entry ? (entry.value as T) : undefined;
  }

  /** Reverse lookup from a loaded {@link TextureHandle} to its canonical asset key. */
  findKeyByHandle(handle: TextureHandle): string | undefined {
    return this.handleToKey.get(Number(handle) >>> 0);
  }

  /** Load one asset key/alias (or an array of keys) with ref-counting and deduplication. */
  async load<T = unknown>(keyOrAlias: string, opts?: BundleLoadOptions): Promise<T>;
  async load(keys: readonly string[], opts?: BundleLoadOptions): Promise<Record<string, unknown>>;
  async load<T = unknown>(
    keyOrKeys: string | readonly string[],
    opts?: BundleLoadOptions,
  ): Promise<T | Record<string, unknown>> {
    if (Array.isArray(keyOrKeys)) {
      const canonical = keyOrKeys.map((k) => this.resolveKey(k));
      return await this.loadKeys(canonical, undefined, opts);
    }
    const key = this.resolveKey(keyOrKeys as string);
    const out = await this.loadKeys([key], undefined, opts);
    return out[key] as T;
  }

  /** Load all assets in a named bundle with bounded concurrency, progress, and rollback on failure/abort. */
  async loadBundle<T extends Record<string, unknown> = Record<string, unknown>>(
    name: string,
    opts?: BundleLoadOptions,
  ): Promise<T> {
    if (opts?.signal?.aborted) throw createAbortError();
    const bundle = this.bundles.get(name);
    if (!bundle) throw new Error(`Asset bundle '${name}' is not registered`);

    if (bundle.loaded) {
      const out: Record<string, unknown> = {};
      for (const k of bundle.keys) {
        out[k] = this.loaded.get(k)?.value;
      }
      opts?.onProgress?.({
        loaded: bundle.keys.length,
        total: bundle.keys.length,
        bytesLoaded: 0,
        bytesTotal: 0,
        ratio: 1,
        currentKey: bundle.keys[bundle.keys.length - 1] ?? '',
        bundle: name,
      });
      return out as T;
    }

    if (bundle.inFlight) {
      return (await bundle.inFlight) as T;
    }

    const promise = this.loadKeys(bundle.keys, name, opts)
      .then((res) => {
        bundle.loaded = true;
        return res;
      })
      .finally(() => {
        if (bundle.inFlight === promise) {
          bundle.inFlight = null;
        }
      });

    bundle.inFlight = promise;
    return (await promise) as T;
  }

  /**
   * Preload a bundle in the background at reduced concurrency without throwing.
   * Calling `loadBundle(name)` while it runs shares the exact same in-flight promise.
   */
  backgroundLoadBundle(name: string, opts?: Omit<BundleLoadOptions, 'concurrency'>): void {
    const bundle = this.bundles.get(name);
    if (!bundle || bundle.loaded || bundle.inFlight) return;
    const bgConcurrency = Math.min(2, this.concurrency);
    void this.loadBundle(name, { ...opts, concurrency: bgConcurrency }).catch(() => {
      // Background preload errors are surfaced only if a caller later invokes loadBundle().
    });
  }

  /** Decrement refCounts for all assets in `name` and dispose any asset whose refCount reaches 0. */
  unloadBundle(name: string): boolean {
    const bundle = this.bundles.get(name);
    if (!bundle || !bundle.loaded) return false;
    bundle.loaded = false;
    for (const key of bundle.keys) {
      this.decrementRef(key);
    }
    return true;
  }

  /** Decrement refCount for a single asset key/alias and dispose it if unused. */
  unload(keyOrAlias: string): boolean {
    const key = this.resolveKey(keyOrAlias);
    return this.decrementRef(key);
  }

  /** Unload all bundles and dispose every loaded asset immediately. */
  unloadAll(): void {
    for (const bundle of this.bundles.values()) {
      bundle.loaded = false;
      bundle.inFlight = null;
    }
    for (const key of [...this.loaded.keys()]) {
      const entry = this.loaded.get(key);
      if (entry) {
        entry.refCount = 0;
        this.disposeEntry(entry);
      }
    }
    this.loaded.clear();
    this.handleToKey.clear();
  }

  /** Clear Cache API bucket if configured. */
  clearCache(): Promise<boolean> {
    return this.fetchClient.clearCache();
  }

  /** Tear down all loaded assets and pending references. */
  destroy(): void {
    this.unloadAll();
    this.inFlightAssets.clear();
  }

  private decrementRef(key: string): boolean {
    const entry = this.loaded.get(key);
    if (!entry) return false;
    entry.refCount--;
    if (entry.refCount <= 0) {
      this.loaded.delete(key);
      this.disposeEntry(entry);
      return true;
    }
    return false;
  }

  private disposeEntry(entry: LoadedAssetEntry): void {
    if (entry.ownedTextureHandle !== undefined) {
      this.handleToKey.delete(Number(entry.ownedTextureHandle) >>> 0);
      try {
        this.host.unloadTexture(entry.ownedTextureHandle);
      } catch {
        // Ignore host teardown errors when renderer is already gone.
      }
    }
    if (entry.ownedAudioHandle !== undefined) {
      try {
        this.host.unloadAudio(entry.ownedAudioHandle);
      } catch {
        // Ignore host teardown errors.
      }
    }
    if (entry.ownedPrefabName !== undefined) {
      try {
        this.host.unregisterPrefab(entry.ownedPrefabName);
      } catch {
        // Ignore if already unregistered.
      }
    }
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      for (const blobUrl of entry.blobUrls) {
        try {
          URL.revokeObjectURL(blobUrl);
        } catch {
          // Ignore revoke failures.
        }
      }
    }
  }

  private async loadKeys(
    keys: readonly string[],
    bundleName: string | undefined,
    opts?: BundleLoadOptions,
  ): Promise<Record<string, unknown>> {
    if (opts?.signal?.aborted) throw createAbortError();
    const total = keys.length;
    const results: Record<string, unknown> = {};
    if (total === 0) {
      opts?.onProgress?.({
        loaded: 0,
        total: 0,
        bytesLoaded: 0,
        bytesTotal: 0,
        ratio: 1,
        currentKey: '',
        ...(bundleName ? { bundle: bundleName } : {}),
      });
      return results;
    }

    const acquiredKeys: string[] = [];
    const bytesByKey = new Map<string, [number, number]>();
    let doneCount = 0;
    let lastRatio = 0;

    const emitProgress = (currentKey: string): void => {
      if (!opts?.onProgress) return;
      let bytesLoaded = 0;
      let bytesTotal = 0;
      for (const [bl, bt] of bytesByKey.values()) {
        bytesLoaded += bl;
        bytesTotal += bt;
      }
      const countRatio = doneCount / total;
      const ratio = doneCount === total ? 1 : Math.max(lastRatio, Math.min(0.9999, countRatio));
      lastRatio = ratio;
      opts.onProgress({
        loaded: doneCount,
        total,
        bytesLoaded,
        bytesTotal,
        ratio,
        currentKey,
        ...(bundleName ? { bundle: bundleName } : {}),
      });
    };

    const requestedConc = opts?.concurrency ?? this.concurrency;
    const workerCount = Math.min(total, Math.max(1, Math.floor(requestedConc)));
    let nextIdx = 0;
    const localAbort = new AbortController();
    const onExternalAbort = () => localAbort.abort();
    opts?.signal?.addEventListener('abort', onExternalAbort, { once: true });

    const runWorker = async (): Promise<void> => {
      while (nextIdx < total) {
        if (localAbort.signal.aborted) throw createAbortError();
        const key = keys[nextIdx++];
        const desc = this.descriptors.get(key);
        if (!desc) {
          throw new Error(`Asset '${key}' is not registered in AssetManager`);
        }

        const entry = await this.acquireAsset(desc, {
          ...opts,
          signal: localAbort.signal,
          onBytes: (bl, bt) => {
            bytesByKey.set(key, [bl, bt]);
            emitProgress(key);
          },
        });

        acquiredKeys.push(key);
        results[key] = entry.value;
        doneCount++;
        emitProgress(key);
      }
    };

    try {
      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
      return results;
    } catch (err) {
      localAbort.abort();
      for (const key of acquiredKeys) {
        this.decrementRef(key);
      }
      throw err;
    } finally {
      opts?.signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  private async acquireAsset(
    desc: AssetDescriptor,
    opts: BundleLoadOptions & { onBytes?: (loaded: number, total: number) => void },
  ): Promise<LoadedAssetEntry> {
    if (opts.signal?.aborted) throw createAbortError();
    const existing = this.loaded.get(desc.key);
    if (existing) {
      existing.refCount++;
      return existing;
    }

    const inFlight = this.inFlightAssets.get(desc.key);
    if (inFlight) {
      const entry = await inFlight;
      if (opts.signal?.aborted) throw createAbortError();
      entry.refCount++;
      return entry;
    }

    const promise = this.loadDescriptor(desc, opts)
      .then((entry) => {
        this.loaded.set(desc.key, entry);
        if (entry.ownedTextureHandle !== undefined) {
          this.handleToKey.set(Number(entry.ownedTextureHandle) >>> 0, desc.key);
        }
        return entry;
      })
      .finally(() => {
        if (this.inFlightAssets.get(desc.key) === promise) {
          this.inFlightAssets.delete(desc.key);
        }
      });

    this.inFlightAssets.set(desc.key, promise);
    const entry = await promise;
    if (opts.signal?.aborted) {
      this.decrementRef(desc.key);
      throw createAbortError();
    }
    return entry;
  }

  private async resolveBinaryUrl(
    src: string,
    desc: AssetDescriptor,
    opts: BundleLoadOptions & { onBytes?: (loaded: number, total: number) => void },
    blobUrls: string[],
  ): Promise<string> {
    const mergedHeaders = desc.headers || opts.headers
      ? { ...(desc.headers ?? {}), ...(opts.headers ?? {}) }
      : undefined;
    const cacheOverride = desc.cache ?? opts.cache;
    const useCustom = this.fetchClient.hasCustomTransport(mergedHeaders, cacheOverride) && canCreateBlobUrl();
    if (!useCustom || src.startsWith('data:') || src.startsWith('blob:')) {
      return this.fetchClient.resolveUrl(src);
    }
    const fetched = await this.fetchClient.fetchBytes(src, {
      signal: opts.signal,
      timeoutMs: desc.timeoutMs ?? opts.timeoutMs,
      headers: mergedHeaders,
      cache: cacheOverride,
      onBytes: opts.onBytes,
    });
    const copy = new Uint8Array(fetched.bytes.byteLength);
    copy.set(fetched.bytes);
    const blobUrl = URL.createObjectURL(new Blob([copy], { type: fetched.contentType }));
    blobUrls.push(blobUrl);
    return blobUrl;
  }

  private async loadDescriptor(
    desc: AssetDescriptor,
    opts: BundleLoadOptions & { onBytes?: (loaded: number, total: number) => void },
  ): Promise<LoadedAssetEntry> {
    const blobUrls: string[] = [];
    const fetchOpts = {
      signal: opts.signal,
      timeoutMs: desc.timeoutMs ?? opts.timeoutMs,
      headers: desc.headers || opts.headers
        ? { ...(desc.headers ?? {}), ...(opts.headers ?? {}) }
        : undefined,
      cache: desc.cache ?? opts.cache,
      onBytes: opts.onBytes,
    };

    try {
      switch (desc.kind) {
        case 'texture': {
          const url = await this.resolveBinaryUrl(desc.src, desc, opts, blobUrls);
          const handle = await this.host.loadTexture(url, desc.options);
          return {
            key: desc.key,
            kind: desc.kind,
            value: handle,
            refCount: 1,
            blobUrls,
            ownedTextureHandle: handle,
          };
        }
        case 'ktx2': {
          const chosen = typeof desc.src === 'string'
            ? desc.src
            : this.host.selectKTX2Variant(desc.src);
          if (!chosen) {
            throw new Error(`No compatible KTX2 variant found for asset '${desc.key}'`);
          }
          const url = await this.resolveBinaryUrl(chosen, desc, opts, blobUrls);
          const handle = await this.host.loadTexture(url, desc.options);
          return {
            key: desc.key,
            kind: desc.kind,
            value: handle,
            refCount: 1,
            blobUrls,
            ownedTextureHandle: handle,
          };
        }
        case 'audio': {
          const url = await this.resolveBinaryUrl(desc.src, desc, opts, blobUrls);
          const handle = await this.host.loadAudio(url, desc.options);
          return {
            key: desc.key,
            kind: desc.kind,
            value: handle,
            refCount: 1,
            blobUrls,
            ownedAudioHandle: handle,
          };
        }
        case 'audioStream': {
          const url = this.fetchClient.resolveUrl(desc.src);
          const handle = await this.host.loadAudioStream(url, desc.options);
          return {
            key: desc.key,
            kind: desc.kind,
            value: handle,
            refCount: 1,
            blobUrls,
            ownedAudioHandle: handle,
          };
        }
        case 'font': {
          const json = await this.fetchClient.fetchJson(desc.jsonUrl, fetchOpts);
          const atlas = parseFontAtlas(json);
          const texUrl = await this.resolveBinaryUrl(desc.textureUrl, desc, opts, blobUrls);
          const texHandle = await this.host.loadTexture(texUrl, {
            colorSpace: 'linear',
            filter: 'linear',
            ...(desc.textureOptions ?? {}),
          });
          this.host.registerFont(desc.key, atlas, texHandle);
          const value: FontAssetResult = { name: desc.key, atlas, textureHandle: texHandle };
          return {
            key: desc.key,
            kind: desc.kind,
            value,
            refCount: 1,
            blobUrls,
            ownedTextureHandle: texHandle,
          };
        }
        case 'json': {
          const value = await this.fetchClient.fetchJson(desc.src, fetchOpts);
          return { key: desc.key, kind: desc.kind, value, refCount: 1, blobUrls };
        }
        case 'text': {
          const value = await this.fetchClient.fetchText(desc.src, fetchOpts);
          return { key: desc.key, kind: desc.kind, value, refCount: 1, blobUrls };
        }
        case 'binary': {
          const res = await this.fetchClient.fetchBytes(desc.src, fetchOpts);
          return { key: desc.key, kind: desc.kind, value: res.bytes, refCount: 1, blobUrls };
        }
        case 'prefab': {
          const template = await this.fetchClient.fetchJson<PrefabTemplate>(desc.src, fetchOpts);
          const prefabName = desc.prefabName ?? desc.key;
          let ownedPrefabName: string | undefined;
          if (!this.host.hasPrefab(prefabName)) {
            this.host.registerPrefab(prefabName, template);
            ownedPrefabName = prefabName;
          }
          return {
            key: desc.key,
            kind: desc.kind,
            value: template,
            refCount: 1,
            blobUrls,
            ownedPrefabName,
          };
        }
        case 'scene': {
          const value = await this.fetchClient.fetchJson(desc.src, fetchOpts);
          return { key: desc.key, kind: desc.kind, value, refCount: 1, blobUrls };
        }
      }
    } catch (err) {
      if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        for (const blobUrl of blobUrls) {
          try { URL.revokeObjectURL(blobUrl); } catch { /* ignore */ }
        }
      }
      throw err;
    }
  }
}

/** Convenience alias matching the roadmap's `Assets` facade name. */
export { AssetManager as Assets };
