import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { encodePng } from './png-codec';
import { parseKTX2 } from '../ktx2-parser';
import {
  buildKtx2EncoderCommand,
  detectKtx2Encoder,
  encodeKtx2,
  encodeKtx2Directory,
} from './ktx2-encoder';

describe('ktx2-encoder', () => {
  it('encodes rgba8 target natively in pure TS with zero external CLI', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hyperion-ktx2-'));
    try {
      const inPath = join(dir, 'tile.png');
      const outPath = join(dir, 'tile.rgba8.ktx2');
      const rgba = new Uint8Array([
        255, 128, 64, 255,  0, 255, 128, 255,
        10, 20, 30, 255,    200, 100, 50, 128,
      ]);
      writeFileSync(inPath, encodePng({ width: 2, height: 2, data: rgba }));

      const res = await encodeKtx2(inPath, { target: 'rgba8', outputPath: outPath, srgb: true });
      expect(res.status).toBe('encoded');
      expect(res.outputPath).toBe(outPath);

      const buf = readFileSync(outPath);
      const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      const parsed = parseKTX2(ab);
      expect(parsed.pixelWidth).toBe(2);
      expect(parsed.pixelHeight).toBe(2);
      expect(parsed.isSRGB).toBe(true);
      expect(parsed.orientation).toBe('rd');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('builds toktx/basisu commands accurately and invokes injected execRunner', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hyperion-ktx2-cli-'));
    try {
      const inPath = join(dir, 'hero.png');
      const outPath = join(dir, 'hero.bc7.ktx2');
      writeFileSync(inPath, encodePng({ width: 4, height: 4, data: new Uint8Array(4 * 4 * 4).fill(255) }));

      const toktxCmd = buildKtx2EncoderCommand('toktx', inPath, outPath, 'uastc', { mipmaps: true, srgb: true });
      expect(toktxCmd.bin).toBe('toktx');
      expect(toktxCmd.args).toContain('--t2');
      expect(toktxCmd.args).toContain('uastc');
      expect(toktxCmd.args).toContain('--genmipmap');

      const basisCmd = buildKtx2EncoderCommand('basisu', inPath, outPath, 'etc1s', { mipmaps: false, srgb: false });
      expect(basisCmd.bin).toBe('basisu');
      expect(basisCmd.args).toContain('-ktx2');

      const execRunner = vi.fn(async () => ({ stdout: '', stderr: '' }));
      const detected = await detectKtx2Encoder({ execRunner });
      expect(detected).toBe('toktx');

      const enc = await encodeKtx2(inPath, {
        target: 'uastc',
        outputPath: outPath,
        execRunner,
      });
      expect(enc.status).toBe('encoded');
      expect(execRunner).toHaveBeenCalledWith('toktx', expect.arrayContaining(['--t2', outPath, inPath]));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('gracefully skips (or throws when strict: true) when no external encoder is installed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hyperion-ktx2-miss-'));
    try {
      const inPath = join(dir, 'prop.png');
      writeFileSync(inPath, encodePng({ width: 2, height: 2, data: new Uint8Array(2 * 2 * 4).fill(128) }));
      const missingRunner = vi.fn(async () => {
        const err = new Error('ENOENT') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      });

      const skipped = await encodeKtx2(inPath, { target: 'bc7', execRunner: missingRunner });
      expect(skipped.status).toBe('skipped-missing-encoder');

      await expect(
        encodeKtx2(inPath, { target: 'bc7', strict: true, execRunner: missingRunner }),
      ).rejects.toThrow(/encoder/i);

      const batch = await encodeKtx2Directory(dir, { targets: ['rgba8', 'bc7'], execRunner: missingRunner });
      expect(batch.some((r) => r.status === 'encoded')).toBe(true);
      expect(batch.some((r) => r.status === 'skipped-missing-encoder')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
