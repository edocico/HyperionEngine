import { describe, it, expect, vi, beforeEach } from 'vitest';
import { scanTextures, toPascalCase } from './scanner';
import type { KTX2HeaderInfo } from './ktx2-node';

interface MockDirent {
  name: string;
  isFile: () => boolean;
  isDirectory: () => boolean;
}

function file(name: string): MockDirent {
  return { name, isFile: () => true, isDirectory: () => false };
}

function dir(name: string): MockDirent {
  return { name, isFile: () => false, isDirectory: () => true };
}

// Mock fs and path for deterministic tests
vi.mock('node:fs', () => ({
  readdirSync: vi.fn(() => []),
  readFileSync: vi.fn(() => Buffer.alloc(80)),
  statSync: vi.fn(() => ({ isFile: () => true })),
}));

vi.mock('node:path', () => ({
  join: vi.fn((...parts: string[]) => parts.join('/')),
  basename: vi.fn((p: string, ext?: string) => {
    const base = p.split('/').pop()!;
    return ext && base.endsWith(ext) ? base.slice(0, -ext.length) : base;
  }),
  extname: vi.fn((p: string) => {
    const m = p.match(/\.[^.]+$/);
    return m ? m[0] : '';
  }),
  relative: vi.fn((_from: string, to: string) => to),
}));

vi.mock('./ktx2-node', () => ({
  parseKTX2Header: vi.fn((): KTX2HeaderInfo | null => null),
}));

describe('toPascalCase', () => {
  it('handles digits at start, dots, and special characters as valid TS identifiers', () => {
    expect(toPascalCase('01-bg')).toBe('_01Bg');
    expect(toPascalCase('bg.v2')).toBe('BgV2');
    expect(toPascalCase('hero@2x')).toBe('Hero2x');
    expect(toPascalCase('---')).toBe('Asset');
  });
});

describe('scanTextures', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('discovers .png files and extracts real header dimensions without image-size', async () => {
    const { readdirSync, readFileSync } = await import('node:fs');
    const png = Buffer.alloc(24);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    png.writeUInt32BE(13, 8);
    png.write('IHDR', 12, 'ascii');
    png.writeUInt32BE(256, 16);
    png.writeUInt32BE(128, 20);
    (readdirSync as any).mockReturnValue([file('hero.png'), file('readme.txt')]);
    (readFileSync as any).mockReturnValue(png);

    const entries = scanTextures('/textures');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ name: 'Hero', width: 256, height: 128, compressed: false });
  });

  it('discovers .ktx2 files and respects parsed compressed flag', async () => {
    const { readdirSync } = await import('node:fs');
    (readdirSync as any).mockReturnValue([file('orc-body.ktx2'), file('uncompressed.ktx2')]);
    const { parseKTX2Header } = await import('./ktx2-node');
    (parseKTX2Header as any)
      .mockReturnValueOnce({ width: 64, height: 64, compressed: true })
      .mockReturnValueOnce({ width: 32, height: 32, compressed: false });

    const entries = scanTextures('/textures');
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ name: 'OrcBody', width: 64, height: 64, compressed: true });
    expect(entries[1]).toMatchObject({ name: 'Uncompressed', width: 32, height: 32, compressed: false });
  });

  it('discovers .gif files and extracts dimensions', async () => {
    const { readdirSync, readFileSync } = await import('node:fs');
    const gif = Buffer.alloc(10);
    gif.write('GIF89a', 0, 'ascii');
    gif.writeUInt16LE(48, 6);
    gif.writeUInt16LE(32, 8);
    (readdirSync as any).mockReturnValue([file('spark.gif')]);
    (readFileSync as any).mockReturnValue(gif);

    const entries = scanTextures('/textures');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      name: 'Spark',
      path: '/spark.gif',
      width: 48,
      height: 32,
      compressed: false,
    });
  });

  it('scans nested subdirectories recursively with deterministic order and URL paths', async () => {
    const { readdirSync } = await import('node:fs');
    (readdirSync as any).mockImplementation((p: string) => {
      if (p === '/abs/textures') return [file('hero.png'), dir('enemies')];
      if (p === '/abs/textures/enemies') return [file('orc.png'), dir('bosses')];
      if (p === '/abs/textures/enemies/bosses') return [file('dragon.webp')];
      return [];
    });

    const entries = scanTextures('/abs/textures', '/textures');
    expect(entries.map(e => ({ name: e.name, path: e.path }))).toEqual([
      { name: 'EnemiesBossesDragon', path: '/textures/enemies/bosses/dragon.webp' },
      { name: 'EnemiesOrc', path: '/textures/enemies/orc.png' },
      { name: 'Hero', path: '/textures/hero.png' },
    ]);
  });

  it('disambiguates colliding PascalCase identifiers deterministically', async () => {
    const { readdirSync } = await import('node:fs');
    (readdirSync as any).mockReturnValue([
      file('hero_idle.png'),
      file('hero-idle.png'),
      file('hero.idle.png'),
    ]);

    const entries = scanTextures('/textures');
    const names = entries.map(e => e.name);
    expect(new Set(names).size).toBe(3);
    for (const name of names) {
      expect(name).toMatch(/^[A-Za-z_$][A-Za-z0-9_$]*$/);
    }
    expect(names).toEqual(['HeroIdle', 'HeroIdle_2', 'HeroIdle_3']);
  });

  it('sanitizes digit-prefixed and dot-separated filenames into valid TS identifiers', async () => {
    const { readdirSync } = await import('node:fs');
    (readdirSync as any).mockReturnValue([file('01-bg.png'), file('bg.v2.png')]);

    const entries = scanTextures('/textures', '/textures');
    expect(entries.map(e => ({ name: e.name, path: e.path }))).toEqual([
      { name: '_01Bg', path: '/textures/01-bg.png' },
      { name: 'BgV2', path: '/textures/bg.v2.png' },
    ]);
  });

  it('converts kebab-case to PascalCase', async () => {
    const { readdirSync } = await import('node:fs');
    (readdirSync as any).mockReturnValue([file('orc-body.png'), file('my-cool-sword.jpg')]);

    const entries = scanTextures('/textures');
    expect(entries.map(e => e.name)).toEqual(['MyCoolSword', 'OrcBody']);
  });

  it('converts snake_case to PascalCase', async () => {
    const { readdirSync } = await import('node:fs');
    (readdirSync as any).mockReturnValue([file('orc_body.png')]);

    const entries = scanTextures('/textures');
    expect(entries[0].name).toBe('OrcBody');
  });

  it('ignores non-texture files', async () => {
    const { readdirSync } = await import('node:fs');
    (readdirSync as any).mockReturnValue([file('readme.md'), file('data.json'), file('.DS_Store')]);

    const entries = scanTextures('/textures');
    expect(entries).toHaveLength(0);
  });
});
