import { writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { scanTextures, scanAssets, type ScanAssetsOptions } from './scanner';
import { generateAssetCode, generateAssetManifestCode } from './codegen';
import { packAtlasFromFiles, type PackAtlasFilesOptions } from './atlas-packer';
import { encodeKtx2Directory, type EncodeKtx2DirectoryOptions } from './ktx2-encoder';

export interface HyperionAtlasBuildConfig extends PackAtlasFilesOptions {
  readonly files: readonly string[];
  readonly outputPng: string;
}

export interface HyperionAssetsOptions {
  /** Legacy texture-only directory (relative to project root). */
  textureDir?: string;
  /** Pipeline 2.0 multi-asset root directory (relative to project root). */
  assetDir?: string;
  /** Output file for generated TypeScript (relative to project root). */
  outputFile: string;
  /** Enable file watching in dev server mode. Default: false. */
  watchMode?: boolean;
  /** Optional scanner options for `assetDir` mode. */
  scanOptions?: ScanAssetsOptions;
  /** Optional atlas packing builds executed prior to codegen in `assetDir` mode. */
  atlases?: readonly HyperionAtlasBuildConfig[];
  /** Optional KTX2 encoding step executed prior to codegen in `assetDir` mode. */
  ktx2?: EncodeKtx2DirectoryOptions & { readonly dir: string };
}

function normalizePublicPrefix(dir: string): string {
  const normalized = dir
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
  const stripped = normalized === 'public' ? '' : normalized.replace(/^public\//, '');
  return stripped ? `/${stripped}` : '';
}

function writeGenerated(outputFile: string, code: string): void {
  const absOutput = resolve(outputFile);
  const outDir = dirname(absOutput);
  if (!existsSync(outDir)) {
    mkdirSync(outDir, { recursive: true });
  }
  writeFileSync(absOutput, code, 'utf-8');
}

function generateTextureOnly(textureDir: string, outputFile: string): void {
  const absTextureDir = resolve(textureDir);
  const publicPrefix = normalizePublicPrefix(textureDir);
  const entries = existsSync(absTextureDir)
    ? scanTextures(absTextureDir, publicPrefix)
    : [];
  writeGenerated(outputFile, generateAssetCode(entries));
}

async function generateMultiAsset(options: HyperionAssetsOptions): Promise<void> {
  if (options.atlases) {
    for (const atlas of options.atlases) {
      packAtlasFromFiles(atlas.files, atlas.outputPng, atlas);
    }
  }
  if (options.ktx2) {
    await encodeKtx2Directory(options.ktx2.dir, options.ktx2);
  }
  const absAssetDir = resolve(options.assetDir!);
  const publicPrefix = options.scanOptions?.publicDir ?? normalizePublicPrefix(options.assetDir!);
  const scanned = existsSync(absAssetDir)
    ? scanAssets(absAssetDir, { ...options.scanOptions, publicDir: publicPrefix })
    : {
        textures: [],
        ktx2Variants: [],
        audio: [],
        fonts: [],
        prefabs: [],
        scenes: [],
        data: [],
        bundles: [],
      };
  writeGenerated(options.outputFile, generateAssetManifestCode(scanned));
}

/**
 * Vite plugin that scans a texture directory (v1) or multi-asset directory (Pipeline 2.0)
 * and generates typed TypeScript constants / `AssetManifest`.
 * Run at build time — zero runtime cost.
 */
export function hyperionAssets(options: HyperionAssetsOptions) {
  const isMulti = Boolean(options.assetDir);
  const targetDir = options.assetDir ?? options.textureDir ?? 'public/textures';

  return {
    name: 'hyperion-assets',

    buildStart() {
      if (isMulti) {
        return generateMultiAsset(options);
      }
      generateTextureOnly(targetDir, options.outputFile);
    },

    configureServer(server: { watcher: { add(path: string): void; on(event: string, cb: (path: string) => void): void } }) {
      if (!options.watchMode) return;

      const absDir = resolve(targetDir);
      const run = () => {
        if (isMulti) void generateMultiAsset(options);
        else generateTextureOnly(targetDir, options.outputFile);
      };

      server.watcher.add(absDir);
      server.watcher.on('change', (path: string) => {
        if (path.startsWith(absDir)) run();
      });
      server.watcher.on('add', (path: string) => {
        if (path.startsWith(absDir)) run();
      });
      server.watcher.on('unlink', (path: string) => {
        if (path.startsWith(absDir)) run();
      });
    },
  };
}

export interface HyperionViteOptions {
  /** Inject COOP (`same-origin`) and COEP (`require-corp`) headers in dev and preview servers. Default: `true`. */
  crossOriginIsolation?: boolean;
  /** Additional package names to exclude from Vite optimizeDeps pre-bundling. */
  exclude?: string[];
}

const COOP_COEP_HEADERS = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
} as const;

/**
 * Vite plugin configuring a downstream consumer app for `hyperion-engine`:
 * COOP/COEP headers for `SharedArrayBuffer`, ES-module Web Workers, and
 * `optimizeDeps.exclude` so Vite preserves WASM/Worker `import.meta.url` resolution.
 */
export function hyperionVite(options: HyperionViteOptions = {}) {
  const iso = options.crossOriginIsolation ?? true;
  const exclude = ['hyperion-engine', ...(options.exclude ?? [])];
  return {
    name: 'hyperion-vite',
    config(_config?: Record<string, unknown>, env?: { command?: string }) {
      return {
        ...(iso
          ? {
              server: { headers: { ...COOP_COEP_HEADERS } },
              preview: { headers: { ...COOP_COEP_HEADERS } },
            }
          : {}),
        define: {
          __DEV__: JSON.stringify(env?.command === 'serve'),
        },
        worker: { format: 'es' as const },
        optimizeDeps: { exclude },
      };
    },
  };
}
