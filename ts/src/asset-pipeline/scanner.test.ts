import { describe, it, expect, vi, beforeEach } from 'vitest';
import { scanTextures } from './scanner';
import type { KTX2HeaderInfo } from './ktx2-node';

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
    (readdirSync as any).mockReturnValue(['hero.png', 'readme.txt']);
    (readFileSync as any).mockReturnValue(png);

    const entries = scanTextures('/textures');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ name: 'Hero', width: 256, height: 128, compressed: false });
  });

  it('discovers .ktx2 files', async () => {
    const { readdirSync } = await import('node:fs');
    (readdirSync as any).mockReturnValue(['orc-body.ktx2']);
    const { parseKTX2Header } = await import('./ktx2-node');
    (parseKTX2Header as any).mockReturnValue({ width: 64, height: 64, compressed: true });

    const entries = scanTextures('/textures');
    expect(entries).toHaveLength(1);
    expect(entries[0].name).toBe('OrcBody');
    expect(entries[0].compressed).toBe(true);
  });

  it('converts kebab-case to PascalCase', async () => {
    const { readdirSync } = await import('node:fs');
    (readdirSync as any).mockReturnValue(['orc-body.png', 'my-cool-sword.jpg']);

    const entries = scanTextures('/textures');
    expect(entries.map(e => e.name)).toEqual(['OrcBody', 'MyCoolSword']);
  });

  it('converts snake_case to PascalCase', async () => {
    const { readdirSync } = await import('node:fs');
    (readdirSync as any).mockReturnValue(['orc_body.png']);

    const entries = scanTextures('/textures');
    expect(entries[0].name).toBe('OrcBody');
  });

  it('ignores non-texture files', async () => {
    const { readdirSync } = await import('node:fs');
    (readdirSync as any).mockReturnValue(['readme.md', 'data.json', '.DS_Store']);

    const entries = scanTextures('/textures');
    expect(entries).toHaveLength(0);
  });
});
