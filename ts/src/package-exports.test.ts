import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const TS_ROOT = fileURLToPath(new URL('..', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));

describe('P9 package contract, Node 24 pinning, and public API exports', () => {
  it('configures package.json exports, dist-lib entrypoints, @webgpu/types dependency, and scripts', () => {
    const pkg = JSON.parse(readFileSync(join(TS_ROOT, 'package.json'), 'utf8')) as {
      private?: boolean;
      license?: string;
      main?: string;
      module?: string;
      types?: string;
      files?: string[];
      engines?: Record<string, string>;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      scripts?: Record<string, string>;
      exports?: Record<string, unknown>;
    };

    expect(pkg.private).toBe(true);
    expect(pkg.license).toBe('MIT');
    expect(pkg.main).toBe('./dist-lib/index.js');
    expect(pkg.module).toBe('./dist-lib/index.js');
    expect(pkg.types).toBe('./dist-lib/types/index.d.ts');
    expect(pkg.files).toEqual(['dist-lib/']);
    expect(pkg.engines?.node).toBe('^24');

    expect(pkg.dependencies?.['@webgpu/types']).toBeDefined();
    expect(pkg.devDependencies?.['@webgpu/types']).toBeUndefined();

    expect(pkg.scripts?.['build:types']).toBe('tsc -p tsconfig.lib.json');
    expect(pkg.scripts?.['build:lib']).toBe('node ../scripts/build-lib.mjs && npm run build:types');
    expect(pkg.scripts?.['test:pack-smoke']).toBe('node ../scripts/smoke-package.mjs');

    expect(pkg.exports).toEqual({
      '.': {
        types: './dist-lib/types/index.d.ts',
        import: './dist-lib/index.js',
      },
      './asset-pipeline': {
        types: './dist-lib/types/asset-pipeline/index.d.ts',
        import: './dist-lib/asset-pipeline.js',
      },
      './wasm': './dist-lib/wasm/core.wasm',
      './wasm-dev': './dist-lib/wasm/core-dev.wasm',
      './wasm-audio': './dist-lib/wasm/audio.wasm',
      './wasm-physics': './dist-lib/wasm/physics.wasm',
      './wasm-physics-lite': './dist-lib/wasm/physics-lite.wasm',
    });
  });

  it('pins Node 24 across root .nvmrc, root .node-version, and ts/.nvmrc', () => {
    expect(readFileSync(join(REPO_ROOT, '.nvmrc'), 'utf8').trim()).toBe('24');
    expect(readFileSync(join(REPO_ROOT, '.node-version'), 'utf8').trim()).toBe('24');
    expect(readFileSync(join(TS_ROOT, '.nvmrc'), 'utf8').trim()).toBe('24');
  });

  it('exposes RenderPass, FrameState, ResourcePool types and @webgpu/types reference in src/index.ts', () => {
    const src = readFileSync(join(TS_ROOT, 'src/index.ts'), 'utf8');
    expect(src.startsWith('/// <reference types="@webgpu/types" preserve="true" />')).toBe(true);
    expect(src).toMatch(/export\s+type\s+\{[^}]*RenderPass[^}]*FrameState[^}]*\}\s+from\s+'\.\/render\/render-pass'/);
    expect(src).toMatch(/export\s+type\s+\{[^}]*ResourcePool[^}]*\}\s+from\s+'\.\/render\/resource-pool'/);
  });

  it('does not include src/vite-env.d.ts in tsconfig.lib.json so published .d.ts files never depend on vite/client', () => {
    const tsconfigLib = JSON.parse(readFileSync(join(TS_ROOT, 'tsconfig.lib.json'), 'utf8')) as {
      include?: string[];
    };
    expect(tsconfigLib.include ?? []).not.toContain('src/vite-env.d.ts');
  });
});
