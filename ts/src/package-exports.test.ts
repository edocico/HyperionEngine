import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const TS_ROOT = fileURLToPath(new URL('..', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));

function conditionalExport(name: string) {
  const file = name === '.' ? 'index.js' : `${name.slice(2)}.js`;
  const typesFile = name === '.' ? './dist-lib/types/index.d.ts' : `./dist-lib/types/subpaths/${name.slice(2)}.d.ts`;
  return {
    types: typesFile,
    browser: `./dist-lib/${file}`,
    node: `./dist-lib/node/${file}`,
    default: `./dist-lib/${file}`,
  };
}

describe('C11.3 public npm package contract, modular subpaths, conditional exports, and Node >=20 support', () => {
  it('configures public package.json metadata, conditional exports, @webgpu/types dependency, and scripts', () => {
    const pkg = JSON.parse(readFileSync(join(TS_ROOT, 'package.json'), 'utf8')) as {
      private?: boolean;
      license?: string;
      sideEffects?: boolean;
      repository?: { type?: string; url?: string; directory?: string };
      homepage?: string;
      bugs?: { url?: string };
      keywords?: string[];
      publishConfig?: { access?: string };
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

    expect(pkg.private).toBeUndefined();
    expect(pkg.license).toBe('MIT');
    expect(pkg.sideEffects).toBe(false);
    expect(pkg.repository?.type).toBe('git');
    expect(pkg.repository?.url).toContain('HyperionEngine');
    expect(pkg.repository?.directory).toBe('ts');
    expect(pkg.homepage).toContain('HyperionEngine');
    expect(pkg.bugs?.url).toContain('issues');
    expect(Array.isArray(pkg.keywords) && pkg.keywords.length >= 5).toBe(true);
    expect(pkg.publishConfig?.access).toBe('public');
    expect(pkg.main).toBe('./dist-lib/index.js');
    expect(pkg.module).toBe('./dist-lib/index.js');
    expect(pkg.types).toBe('./dist-lib/types/index.d.ts');
    expect(pkg.files).toEqual(['dist-lib/', 'README.md', 'LICENSE', 'CHANGELOG.md']);
    expect(pkg.engines?.node).toBe('>=20');

    expect(pkg.dependencies).toEqual({ '@webgpu/types': expect.any(String) });
    expect(pkg.devDependencies?.['@webgpu/types']).toBeUndefined();

    expect(pkg.scripts?.['build:types']).toBe('tsc -p tsconfig.lib.json');
    expect(pkg.scripts?.['build:lib']).toBe('node ../scripts/build-lib.mjs && npm run build:types');
    expect(pkg.scripts?.['test:pack-smoke']).toBe('node ../scripts/smoke-package.mjs');
    expect(pkg.scripts?.['docs:ts']).toBeDefined();
    expect(pkg.scripts?.['docs:rust']).toBeDefined();

    expect(pkg.exports).toEqual({
      '.': conditionalExport('.'),
      './physics': conditionalExport('./physics'),
      './physics-lite': conditionalExport('./physics-lite'),
      './basis': conditionalExport('./basis'),
      './lighting': conditionalExport('./lighting'),
      './audio': conditionalExport('./audio'),
      './replay': conditionalExport('./replay'),
      './debug': conditionalExport('./debug'),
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

  it('pins Node 24 as dev toolchain across root .nvmrc, root .node-version, and ts/.nvmrc', () => {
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

  it('enables declarationMap and includes src/subpaths/*.ts while excluding vite-env.d.ts in tsconfig.lib.json', () => {
    const tsconfigLib = JSON.parse(readFileSync(join(TS_ROOT, 'tsconfig.lib.json'), 'utf8')) as {
      compilerOptions?: { declarationMap?: boolean };
      include?: string[];
    };
    expect(tsconfigLib.compilerOptions?.declarationMap).toBe(true);
    expect(tsconfigLib.include ?? []).toContain('src/subpaths/*.ts');
    expect(tsconfigLib.include ?? []).not.toContain('src/vite-env.d.ts');
  });

  it('ships mirrored README.md, CHANGELOG.md, LICENSE and valid typedoc.json in ts/', () => {
    for (const file of ['README.md', 'CHANGELOG.md', 'LICENSE']) {
      const rootBuf = readFileSync(join(REPO_ROOT, file));
      const tsBuf = readFileSync(join(TS_ROOT, file));
      expect(tsBuf.equals(rootBuf), `ts/${file} must match root ${file} byte-for-byte`).toBe(true);
    }
    const typedoc = JSON.parse(readFileSync(join(TS_ROOT, 'typedoc.json'), 'utf8')) as {
      entryPoints?: string[];
      tsconfig?: string;
      out?: string;
    };
    expect(typedoc.tsconfig).toBe('tsconfig.lib.json');
    expect(typedoc.out).toBe('docs-api');
    expect(typedoc.entryPoints?.length).toBe(9);
  });
});
