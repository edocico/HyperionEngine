import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';
import type { KTX2Variants } from '../types';
import { parseImageDimensions } from './image-dimensions';
import { parseKTX2Header } from './ktx2-node';

const TEXTURE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.ktx2']);
const RASTER_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const AUDIO_EXTENSIONS = new Set(['.wav', '.mp3', '.ogg', '.flac', '.m4a', '.opus']);
const TEXT_DATA_EXTENSIONS = new Set(['.txt', '.wgsl', '.svg', '.xml', '.csv']);
const DEFAULT_STREAM_THRESHOLD_BYTES = 512 * 1024;

export interface TextureEntry {
  /** PascalCase constant name (e.g., "OrcBody") */
  name: string;
  /** URL path relative to public dir (e.g., "/textures/orc-body.png") */
  path: string;
  /** Pixel width */
  width: number;
  /** Pixel height */
  height: number;
  /** Whether this is a KTX2 compressed texture */
  compressed: boolean;
}

export interface ScannedTextureEntry extends TextureEntry {
  readonly bundle: string;
}

export interface KTX2VariantEntry {
  readonly name: string;
  readonly bundle: string;
  readonly width: number;
  readonly height: number;
  readonly variants: KTX2Variants;
}

export interface AudioAssetEntry {
  readonly name: string;
  readonly path: string;
  readonly bundle: string;
  readonly bytes: number;
  readonly stream: boolean;
}

export interface FontAssetEntry {
  readonly name: string;
  readonly jsonPath: string;
  readonly texturePath: string;
  readonly bundle: string;
}

export interface GenericAssetEntry {
  readonly name: string;
  readonly path: string;
  readonly bundle: string;
  readonly ext: string;
}

export interface ScannedAssets {
  readonly textures: ScannedTextureEntry[];
  readonly ktx2Variants: KTX2VariantEntry[];
  readonly audio: AudioAssetEntry[];
  readonly fonts: FontAssetEntry[];
  readonly prefabs: GenericAssetEntry[];
  readonly scenes: GenericAssetEntry[];
  readonly data: GenericAssetEntry[];
  readonly bundles: string[];
}

export interface ScanAssetsOptions {
  /** URL path prefix (default: root `/`). */
  readonly publicDir?: string;
  /** Byte threshold above which audio files default to `stream: true` (default: 512 KiB). */
  readonly streamThresholdBytes?: number;
  /** Custom function mapping a relative POSIX path to a bundle name. */
  readonly resolveBundle?: (relPath: string) => string;
}

/**
 * Convert a relative path/filename (without extension) to a valid PascalCase TypeScript identifier.
 * Splits on any non-alphanumeric run, prefixes `_` if starting with a digit, and falls back to `Asset` if empty.
 */
export function toPascalCase(name: string): string {
  const pascal = name
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join('');
  if (pascal.length === 0) return 'Asset';
  return /^[0-9]/.test(pascal) ? `_${pascal}` : pascal;
}

function getImageDimensions(filePath: string): { width: number; height: number } | null {
  try {
    const buf = readFileSync(filePath);
    return parseImageDimensions(buf);
  } catch {
    return null;
  }
}

function collectFiles(
  dir: string,
  relPrefix: string,
  out: Array<{ absPath: string; relPath: string }>,
  filter?: (ext: string) => boolean,
): void {
  const dirents = readdirSync(dir, { withFileTypes: true });
  const sorted = [...dirents].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  for (const dirent of sorted) {
    const absPath = join(dir, dirent.name);
    const relPath = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
    if (dirent.isDirectory()) {
      collectFiles(absPath, relPath, out, filter);
    } else if (dirent.isFile()) {
      const ext = extname(dirent.name).toLowerCase();
      if (!filter || filter(ext)) {
        out.push({ absPath, relPath });
      }
    }
  }
}

function allocateUniqueName(baseName: string, used: Set<string>): string {
  let candidate = baseName;
  if (used.has(candidate)) {
    let suffix = 2;
    while (used.has(`${baseName}_${suffix}`)) suffix++;
    candidate = `${baseName}_${suffix}`;
  }
  used.add(candidate);
  return candidate;
}

/**
 * Recursively scan a directory for texture files and extract metadata.
 * @param textureDir — Absolute path to the texture directory
 * @param publicDir — URL path prefix (default: root `/`)
 */
export function scanTextures(textureDir: string, publicDir?: string): TextureEntry[] {
  const files: Array<{ absPath: string; relPath: string }> = [];
  collectFiles(textureDir, '', files, (ext) => TEXTURE_EXTENSIONS.has(ext));

  const normalizedPrefix = publicDir
    ? publicDir.replace(/\\/g, '/').replace(/\/+$/, '')
    : '';

  const usedNames = new Set<string>();
  const entries: TextureEntry[] = [];

  for (const { absPath, relPath } of files) {
    const ext = extname(relPath).toLowerCase();
    const relWithoutExt = relPath.slice(0, -ext.length);
    const constantName = allocateUniqueName(toPascalCase(relWithoutExt), usedNames);

    let width = 0;
    let height = 0;
    let compressed = false;

    if (ext === '.ktx2') {
      try {
        const buf = readFileSync(absPath);
        const header = parseKTX2Header(buf);
        if (header) {
          width = header.width;
          height = header.height;
          compressed = header.compressed;
        }
      } catch {
        // Leave defaults if unreadable
      }
    } else {
      const dims = getImageDimensions(absPath);
      if (dims) {
        width = dims.width;
        height = dims.height;
      }
    }

    const urlPath = normalizedPrefix
      ? `${normalizedPrefix}/${relPath}`
      : `/${relPath}`;

    entries.push({ name: constantName, path: urlPath, width, height, compressed });
  }

  return entries;
}

function defaultBundleFromRelPath(relPath: string): string {
  const slash = relPath.indexOf('/');
  return slash === -1 ? 'default' : relPath.slice(0, slash);
}

function isMsdfFontJson(absPath: string): boolean {
  try {
    const parsed = JSON.parse(readFileSync(absPath, 'utf-8')) as Record<string, unknown>;
    return (
      typeof parsed === 'object'
      && parsed !== null
      && typeof parsed.atlas === 'object'
      && parsed.atlas !== null
      && typeof parsed.metrics === 'object'
      && parsed.metrics !== null
      && Array.isArray(parsed.glyphs)
    );
  } catch {
    return false;
  }
}

/**
 * Recursively scan a multi-asset directory for textures, grouped `KTX2Variants`,
 * audio (SFX + streaming music), MSDF font atlases, prefabs, scenes, and data files.
 */
export function scanAssets(assetDir: string, opts?: ScanAssetsOptions): ScannedAssets {
  const files: Array<{ absPath: string; relPath: string }> = [];
  collectFiles(assetDir, '', files);

  const prefix = opts?.publicDir
    ? opts.publicDir.replace(/\\/g, '/').replace(/\/+$/, '')
    : '';
  const streamThreshold = opts?.streamThresholdBytes ?? DEFAULT_STREAM_THRESHOLD_BYTES;
  const resolveBundle = opts?.resolveBundle ?? defaultBundleFromRelPath;

  const toUrl = (relPath: string): string => (prefix ? `${prefix}/${relPath}` : `/${relPath}`);
  const relByLower = new Map<string, { absPath: string; relPath: string }>();
  for (const f of files) relByLower.set(f.relPath.toLowerCase(), f);

  // 1. Group KTX2 variants by stem (e.g. `level1/hero.bc7.ktx2` -> stem `level1/hero`).
  const variantGroups = new Map<string, {
    baseRel: string;
    bundle: string;
    width: number;
    height: number;
    variants: KTX2Variants;
  }>();
  const consumedRels = new Set<string>();

  for (const f of files) {
    const lower = f.relPath.toLowerCase();
    if (!lower.endsWith('.ktx2')) continue;
    const match = f.relPath.match(/^(.*?)(?:\.(bc7|astc|etc2|rgba8))?\.ktx2$/i);
    if (!match) continue;
    const baseRel = match[1];
    const tag = match[2]?.toLowerCase() as 'bc7' | 'astc' | 'etc2' | 'rgba8' | undefined;
    const key = baseRel.toLowerCase();
    let group = variantGroups.get(key);
    if (!group) {
      group = {
        baseRel,
        bundle: resolveBundle(f.relPath),
        width: 0,
        height: 0,
        variants: {},
      };
      variantGroups.set(key, group);
    }
    try {
      const header = parseKTX2Header(readFileSync(f.absPath));
      if (header && group.width === 0) {
        group.width = header.width;
        group.height = header.height;
      }
    } catch {
      // ignore unreadable header
    }
    const url = toUrl(f.relPath);
    if (tag) group.variants[tag] = url;
    else if (!group.variants.fallback) group.variants.fallback = url;
    consumedRels.add(f.relPath);
  }

  // Pair sibling raster fallbacks onto each KTX2 variant group.
  for (const group of variantGroups.values()) {
    for (const ext of RASTER_EXTENSIONS) {
      const sibling = relByLower.get(`${group.baseRel}${ext}`.toLowerCase());
      if (sibling) {
        group.variants.fallback = toUrl(sibling.relPath);
        consumedRels.add(sibling.relPath);
        break;
      }
    }
  }

  const usedTex = new Set<string>();
  const usedKtx = new Set<string>();
  const usedAudio = new Set<string>();
  const usedFonts = new Set<string>();
  const usedPrefabs = new Set<string>();
  const usedScenes = new Set<string>();
  const usedData = new Set<string>();
  const bundleSet = new Set<string>();

  const ktx2Variants: KTX2VariantEntry[] = [];
  for (const group of [...variantGroups.values()].sort((a, b) => a.baseRel.localeCompare(b.baseRel))) {
    const name = allocateUniqueName(toPascalCase(group.baseRel), usedKtx);
    ktx2Variants.push({
      name,
      bundle: group.bundle,
      width: group.width,
      height: group.height,
      variants: group.variants,
    });
    bundleSet.add(group.bundle);
  }

  // 2. Pair MSDF font JSONs with sibling PNG/WebP/JPG texture.
  const fonts: FontAssetEntry[] = [];
  for (const f of files) {
    if (!f.relPath.toLowerCase().endsWith('.json')) continue;
    if (f.relPath.toLowerCase().endsWith('.prefab.json') || f.relPath.toLowerCase().endsWith('.scene.json')) continue;
    if (!isMsdfFontJson(f.absPath)) continue;
    const baseRel = f.relPath.slice(0, -'.json'.length);
    let texFile: { absPath: string; relPath: string } | undefined;
    for (const ext of RASTER_EXTENSIONS) {
      const candidate = relByLower.get(`${baseRel}${ext}`.toLowerCase());
      if (candidate) {
        texFile = candidate;
        break;
      }
    }
    if (!texFile) continue;
    const bundle = resolveBundle(f.relPath);
    const name = allocateUniqueName(toPascalCase(baseRel), usedFonts);
    fonts.push({ name, jsonPath: toUrl(f.relPath), texturePath: toUrl(texFile.relPath), bundle });
    consumedRels.add(f.relPath);
    consumedRels.add(texFile.relPath);
    bundleSet.add(bundle);
  }

  const textures: ScannedTextureEntry[] = [];
  const audio: AudioAssetEntry[] = [];
  const prefabs: GenericAssetEntry[] = [];
  const scenes: GenericAssetEntry[] = [];
  const data: GenericAssetEntry[] = [];

  for (const f of files) {
    if (consumedRels.has(f.relPath)) continue;
    const lower = f.relPath.toLowerCase();
    const ext = extname(f.relPath).toLowerCase();
    const bundle = resolveBundle(f.relPath);
    const segments = lower.split('/');

    if (RASTER_EXTENSIONS.has(ext)) {
      const dims = getImageDimensions(f.absPath);
      const name = allocateUniqueName(toPascalCase(f.relPath.slice(0, -ext.length)), usedTex);
      textures.push({
        name,
        path: toUrl(f.relPath),
        width: dims?.width ?? 0,
        height: dims?.height ?? 0,
        compressed: false,
        bundle,
      });
      bundleSet.add(bundle);
    } else if (AUDIO_EXTENSIONS.has(ext)) {
      let bytes = 0;
      try { bytes = statSync(f.absPath).size; } catch { bytes = 0; }
      const inMusicDir = segments.includes('music') || segments.includes('bgm') || segments.includes('streams');
      const stream = inMusicDir || bytes >= streamThreshold;
      const name = allocateUniqueName(toPascalCase(f.relPath.slice(0, -ext.length)), usedAudio);
      audio.push({ name, path: toUrl(f.relPath), bundle, bytes, stream });
      bundleSet.add(bundle);
    } else if (lower.endsWith('.prefab.json') || (ext === '.json' && segments.includes('prefabs'))) {
      const stem = lower.endsWith('.prefab.json')
        ? f.relPath.slice(0, -'.prefab.json'.length)
        : f.relPath.slice(0, -ext.length);
      const name = allocateUniqueName(toPascalCase(stem), usedPrefabs);
      prefabs.push({ name, path: toUrl(f.relPath), bundle, ext });
      bundleSet.add(bundle);
    } else if (lower.endsWith('.scene.json') || (ext === '.json' && segments.includes('scenes'))) {
      const stem = lower.endsWith('.scene.json')
        ? f.relPath.slice(0, -'.scene.json'.length)
        : f.relPath.slice(0, -ext.length);
      const name = allocateUniqueName(toPascalCase(stem), usedScenes);
      scenes.push({ name, path: toUrl(f.relPath), bundle, ext });
      bundleSet.add(bundle);
    } else if (ext === '.json' || TEXT_DATA_EXTENSIONS.has(ext)) {
      const name = allocateUniqueName(toPascalCase(f.relPath.slice(0, -ext.length)), usedData);
      data.push({ name, path: toUrl(f.relPath), bundle, ext });
      bundleSet.add(bundle);
    }
  }

  return {
    textures,
    ktx2Variants,
    audio,
    fonts,
    prefabs,
    scenes,
    data,
    bundles: [...bundleSet].sort((a, b) => a.localeCompare(b)),
  };
}
