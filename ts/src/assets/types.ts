import type { KTX2Variants, LoadTextureOptions, TextureHandle } from '../types';
import type { SoundLoadOptions, StreamLoadOptions } from '../audio-types';
import type { FontAtlas } from '../text/font-atlas';

/** Supported asset categories in the unified {@link AssetManager}. */
export type AssetKind =
  | 'texture'
  | 'ktx2'
  | 'audio'
  | 'audioStream'
  | 'font'
  | 'json'
  | 'text'
  | 'binary'
  | 'prefab'
  | 'scene';

/** Fields shared by every asset descriptor entry. */
export interface AssetDescriptorBase {
  /** Unique canonical asset key (optional inside `addBundle` if passed via key map). */
  readonly key: string;
  /** Optional shorthand alias (or array of aliases) pointing to `key`. */
  readonly alias?: string | readonly string[];
  /** Optional grouping tags. */
  readonly tags?: readonly string[];
  /** Optional per-asset HTTP headers merged with global headers. */
  readonly headers?: Record<string, string>;
  /** Override Cache API usage for this asset (`false` bypasses cache). */
  readonly cache?: boolean;
  /** Override request timeout in milliseconds. */
  readonly timeoutMs?: number;
}

export interface TextureAssetDescriptor extends AssetDescriptorBase {
  readonly kind: 'texture';
  readonly src: string;
  readonly options?: LoadTextureOptions;
}

export interface Ktx2AssetDescriptor extends AssetDescriptorBase {
  readonly kind: 'ktx2';
  readonly src: string | KTX2Variants;
  readonly options?: LoadTextureOptions;
}

export interface AudioAssetDescriptor extends AssetDescriptorBase {
  readonly kind: 'audio';
  readonly src: string;
  readonly options?: SoundLoadOptions;
}

export interface AudioStreamAssetDescriptor extends AssetDescriptorBase {
  readonly kind: 'audioStream';
  readonly src: string;
  readonly options?: StreamLoadOptions;
}

export interface FontAssetDescriptor extends AssetDescriptorBase {
  readonly kind: 'font';
  readonly jsonUrl: string;
  readonly textureUrl: string;
  readonly textureOptions?: LoadTextureOptions;
}

export interface JsonAssetDescriptor extends AssetDescriptorBase {
  readonly kind: 'json';
  readonly src: string;
}

export interface TextAssetDescriptor extends AssetDescriptorBase {
  readonly kind: 'text';
  readonly src: string;
}

export interface BinaryAssetDescriptor extends AssetDescriptorBase {
  readonly kind: 'binary';
  readonly src: string;
}

export interface PrefabAssetDescriptor extends AssetDescriptorBase {
  readonly kind: 'prefab';
  readonly src: string;
  /** Name under which the loaded template is registered in `engine.prefabs`. Defaults to `key`. */
  readonly prefabName?: string;
}

export interface SceneAssetDescriptor extends AssetDescriptorBase {
  readonly kind: 'scene';
  readonly src: string;
}

/** Discriminated union describing any asset loadable by {@link AssetManager}. */
export type AssetDescriptor =
  | TextureAssetDescriptor
  | Ktx2AssetDescriptor
  | AudioAssetDescriptor
  | AudioStreamAssetDescriptor
  | FontAssetDescriptor
  | JsonAssetDescriptor
  | TextAssetDescriptor
  | BinaryAssetDescriptor
  | PrefabAssetDescriptor
  | SceneAssetDescriptor;

/** A named collection of assets loaded and unloaded together as one unit. */
export interface AssetBundleManifest {
  readonly name: string;
  readonly assets: readonly AssetDescriptor[];
}

/** Top-level manifest passed to `AssetManager.init()`. */
export interface AssetManifest {
  readonly basePath?: string;
  readonly bundles: readonly AssetBundleManifest[];
}

/** Retry policy for transient fetch failures. */
export interface RetryPolicy {
  /** Maximum number of retry attempts after the initial attempt. Default: `2`. */
  readonly maxRetries?: number;
  /** Initial backoff delay in milliseconds. Default: `150`. */
  readonly baseDelayMs?: number;
  /** Upper bound for exponential backoff in milliseconds. Default: `3000`. */
  readonly maxDelayMs?: number;
  /** Apply ±25% randomized jitter to backoff delays. Default: `true`. */
  readonly jitter?: boolean;
  /** HTTP status codes considered transient and retryable. */
  readonly retryOnStatuses?: readonly number[];
}

/** Dynamic or static HTTP header provider. */
export type HeadersProvider =
  | Record<string, string>
  | (() => Record<string, string> | Promise<Record<string, string>>);

/** Global options for {@link AssetManager} and {@link AssetFetchClient}. */
export interface AssetManagerOptions {
  /** Prefix prepended to relative asset URLs. */
  readonly basePath?: string;
  /** Maximum concurrent asset requests per bundle. Default: `6`. */
  readonly concurrency?: number;
  /** Per-request timeout in milliseconds (`0` disables timeout). Default: `30000`. */
  readonly timeoutMs?: number;
  /** Retry/backoff policy for network requests. */
  readonly retry?: RetryPolicy;
  /** Custom `fetch` implementation (for auth wrappers, testing, or offline bundles). */
  readonly fetch?: typeof fetch;
  /** Global static or async HTTP headers (e.g. `Authorization: Bearer ...`). */
  readonly headers?: HeadersProvider;
  /** Cache API bucket name to enable persistent offline caching (`null` disables). */
  readonly cacheName?: string | null;
  /** Optional CacheStorage override (pass `null` to force-disable Cache API). */
  readonly cacheStorage?: CacheStorage | null;
  /** Optional custom sleep function used during retry backoff (for deterministic tests). */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** Aggregated multi-type loading progress event. */
export interface AssetProgressEvent {
  readonly loaded: number;
  readonly total: number;
  readonly bytesLoaded: number;
  readonly bytesTotal: number;
  /** Monotonic completion ratio in `[0, 1]`. */
  readonly ratio: number;
  readonly currentKey: string;
  readonly bundle?: string;
}

/** Per-call options for `load()` and `loadBundle()`. */
export interface BundleLoadOptions {
  readonly onProgress?: (event: AssetProgressEvent) => void;
  readonly signal?: AbortSignal;
  readonly concurrency?: number;
  readonly headers?: Record<string, string>;
  readonly cache?: boolean;
  readonly timeoutMs?: number;
}

/** Value stored in the asset cache for a loaded `'font'` asset. */
export interface FontAssetResult {
  readonly name: string;
  readonly atlas: FontAtlas;
  readonly textureHandle: TextureHandle;
}

/** Create a standard `AbortError` across browsers and Node without requiring `DOMException`. */
export function createAbortError(message = 'The operation was aborted.'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function stripQueryAndHash(url: string): string {
  const q = url.indexOf('?');
  const h = url.indexOf('#');
  let end = url.length;
  if (q !== -1 && q < end) end = q;
  if (h !== -1 && h < end) end = h;
  return url.slice(0, end);
}

/**
 * Infer an {@link AssetDescriptor} from a URL/path string based on file extension.
 * Useful for shorthand manifest entries.
 */
export function inferAssetDescriptor(src: string, key = src): AssetDescriptor {
  const clean = stripQueryAndHash(src).toLowerCase();
  if (clean.endsWith('.ktx2')) {
    return { key, kind: 'ktx2', src };
  }
  if (
    clean.endsWith('.png')
    || clean.endsWith('.jpg')
    || clean.endsWith('.jpeg')
    || clean.endsWith('.webp')
    || clean.endsWith('.gif')
    || clean.endsWith('.avif')
  ) {
    return { key, kind: 'texture', src };
  }
  if (
    clean.endsWith('.wav')
    || clean.endsWith('.mp3')
    || clean.endsWith('.ogg')
    || clean.endsWith('.flac')
    || clean.endsWith('.m4a')
    || clean.endsWith('.opus')
  ) {
    return { key, kind: 'audio', src };
  }
  if (clean.endsWith('.prefab.json')) {
    return { key, kind: 'prefab', src };
  }
  if (clean.endsWith('.scene.json')) {
    return { key, kind: 'scene', src };
  }
  if (clean.endsWith('.json')) {
    return { key, kind: 'json', src };
  }
  if (
    clean.endsWith('.txt')
    || clean.endsWith('.wgsl')
    || clean.endsWith('.svg')
    || clean.endsWith('.xml')
    || clean.endsWith('.csv')
    || clean.endsWith('.md')
  ) {
    return { key, kind: 'text', src };
  }
  return { key, kind: 'binary', src };
}
