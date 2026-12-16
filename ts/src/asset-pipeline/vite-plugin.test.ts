import { describe, it, expect, vi, beforeEach } from 'vitest';
import { hyperionAssets } from './vite-plugin';

vi.mock('./scanner', () => ({
  scanTextures: vi.fn(() => [
    { name: 'Hero', path: '/textures/hero.png', width: 128, height: 128, compressed: false },
  ]),
}));

vi.mock('./codegen', () => ({
  generateAssetCode: vi.fn(() => '// generated'),
}));

vi.mock('node:fs', () => ({
  readdirSync: vi.fn(() => []),
  readFileSync: vi.fn(() => Buffer.alloc(0)),
  writeFileSync: vi.fn(),
  existsSync: vi.fn(() => true),
  mkdirSync: vi.fn(),
}));

describe('hyperionAssets', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns a Vite plugin object with correct name', () => {
    const plugin = hyperionAssets({ textureDir: 'public/textures', outputFile: 'src/gen/assets.ts' });
    expect(plugin.name).toBe('hyperion-assets');
  });

  it('has buildStart hook', () => {
    const plugin = hyperionAssets({ textureDir: 'public/textures', outputFile: 'src/gen/assets.ts' });
    expect(typeof plugin.buildStart).toBe('function');
  });

  it('writes generated file on buildStart', async () => {
    const { writeFileSync, mkdirSync, existsSync } = await import('node:fs');
    (existsSync as any).mockReturnValue(false);

    const plugin = hyperionAssets({ textureDir: 'public/textures', outputFile: 'src/gen/assets.ts' });
    (plugin.buildStart as Function).call({});

    expect(mkdirSync).toHaveBeenCalled();
    expect(writeFileSync).toHaveBeenCalled();
  });

  it('normalizes ./public/ and Windows backslash separators for URL prefix', async () => {
    const { existsSync } = await import('node:fs');
    const { scanTextures } = await import('./scanner');
    (existsSync as any).mockReturnValue(true);

    const p1 = hyperionAssets({ textureDir: './public/textures', outputFile: 'src/gen/assets.ts' });
    (p1.buildStart as Function).call({});
    expect(scanTextures).toHaveBeenLastCalledWith(expect.any(String), '/textures');

    const p2 = hyperionAssets({ textureDir: '.\\public\\sprites\\ui', outputFile: 'src/gen/assets.ts' });
    (p2.buildStart as Function).call({});
    expect(scanTextures).toHaveBeenLastCalledWith(expect.any(String), '/sprites/ui');
  });

  it('does not scan or throw ENOENT when textureDir does not exist', async () => {
    const { existsSync } = await import('node:fs');
    const { scanTextures } = await import('./scanner');
    (existsSync as any).mockReturnValue(false);
    (scanTextures as any).mockImplementation(() => {
      throw new Error('ENOENT: no such file or directory');
    });

    const plugin = hyperionAssets({ textureDir: 'public/missing', outputFile: 'src/gen/assets.ts' });
    expect(() => (plugin.buildStart as Function).call({})).not.toThrow();
    expect(scanTextures).not.toHaveBeenCalled();
  });

  it('has configureServer hook for watch mode', () => {
    const plugin = hyperionAssets({
      textureDir: 'public/textures',
      outputFile: 'src/gen/assets.ts',
      watchMode: true,
    });
    expect(typeof plugin.configureServer).toBe('function');
  });

  it('hyperionVite configures COOP/COEP headers, es workers, define.__DEV__, and hyperion-engine optimizeDeps exclusion', async () => {
    const mod = await import('./vite-plugin');
    const hyperionVite = (mod as Record<string, unknown>).hyperionVite as
      | ((opts?: { crossOriginIsolation?: boolean; exclude?: string[] }) => {
          name: string;
          config?: (config?: Record<string, unknown>, env?: { command?: string }) => Record<string, unknown>;
        })
      | undefined;
    expect(typeof hyperionVite).toBe('function');

    const plugin = hyperionVite!();
    expect(plugin.name).toBe('hyperion-vite');
    const cfg = plugin.config!() as {
      server: { headers: Record<string, string> };
      preview: { headers: Record<string, string> };
      define: { __DEV__: string };
      worker: { format: string };
      optimizeDeps: { exclude: string[] };
    };
    expect(cfg.server.headers).toEqual({
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    });
    expect(cfg.preview.headers).toEqual(cfg.server.headers);
    expect(cfg.define.__DEV__).toBe('false');
    expect(cfg.worker.format).toBe('es');
    expect(cfg.optimizeDeps.exclude).toContain('hyperion-engine');

    const serveCfg = plugin.config!({}, { command: 'serve' }) as { define: { __DEV__: string } };
    expect(serveCfg.define.__DEV__).toBe('true');

    const buildCfg = plugin.config!({}, { command: 'build' }) as { define: { __DEV__: string } };
    expect(buildCfg.define.__DEV__).toBe('false');

    const custom = hyperionVite!({ crossOriginIsolation: false, exclude: ['extra-pkg'] }).config!() as {
      server?: unknown;
      preview?: unknown;
      define: { __DEV__: string };
      optimizeDeps: { exclude: string[] };
    };
    expect(custom.server).toBeUndefined();
    expect(custom.preview).toBeUndefined();
    expect(custom.define.__DEV__).toBe('false');
    expect(custom.optimizeDeps.exclude).toEqual(['hyperion-engine', 'extra-pkg']);
  });
});
