import { writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { scanTextures } from './scanner';
import { generateAssetCode } from './codegen';

export interface HyperionAssetsOptions {
  /** Path to the texture directory (relative to project root). */
  textureDir: string;
  /** Output file for generated TypeScript (relative to project root). */
  outputFile: string;
  /** Enable file watching in dev server mode. Default: false. */
  watchMode?: boolean;
}

function normalizePublicPrefix(textureDir: string): string {
  const normalized = textureDir
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
  const stripped = normalized === 'public' ? '' : normalized.replace(/^public\//, '');
  return stripped ? `/${stripped}` : '';
}

function generate(textureDir: string, outputFile: string): void {
  const absTextureDir = resolve(textureDir);
  const absOutput = resolve(outputFile);

  const publicPrefix = normalizePublicPrefix(textureDir);
  const entries = existsSync(absTextureDir)
    ? scanTextures(absTextureDir, publicPrefix)
    : [];
  const code = generateAssetCode(entries);

  const outDir = dirname(absOutput);
  if (!existsSync(outDir)) {
    mkdirSync(outDir, { recursive: true });
  }
  writeFileSync(absOutput, code, 'utf-8');
}

/**
 * Vite plugin that scans a texture directory and generates typed TypeScript constants.
 * Run at build time -- zero runtime cost.
 */
export function hyperionAssets(options: HyperionAssetsOptions) {
  return {
    name: 'hyperion-assets',

    buildStart() {
      generate(options.textureDir, options.outputFile);
    },

    configureServer(server: { watcher: { add(path: string): void; on(event: string, cb: (path: string) => void): void } }) {
      if (!options.watchMode) return;

      const absTextureDir = resolve(options.textureDir);
      server.watcher.add(absTextureDir);
      server.watcher.on('change', (path: string) => {
        if (path.startsWith(absTextureDir)) {
          generate(options.textureDir, options.outputFile);
        }
      });
      server.watcher.on('add', (path: string) => {
        if (path.startsWith(absTextureDir)) {
          generate(options.textureDir, options.outputFile);
        }
      });
      server.watcher.on('unlink', (path: string) => {
        if (path.startsWith(absTextureDir)) {
          generate(options.textureDir, options.outputFile);
        }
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
