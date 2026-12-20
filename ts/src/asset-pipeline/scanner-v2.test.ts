import { describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { encodePng } from './png-codec';
import { buildRgba8Ktx2 } from './ktx2-node';
import { scanAssets } from './scanner';
import { generateAssetManifestCode } from './codegen';

describe('Asset Pipeline 2.0: scanAssets & generateAssetManifestCode', () => {
  it('recursively scans textures, KTX2Variants, audio, fonts, prefabs, scenes, and data into bundles', () => {
    const root = mkdtempSync(join(tmpdir(), 'hyperion-scan-v2-'));
    try {
      mkdirSync(join(root, 'level1', 'music'), { recursive: true });
      mkdirSync(join(root, 'ui'), { recursive: true });
      mkdirSync(join(root, 'prefabs'), { recursive: true });
      mkdirSync(join(root, 'scenes'), { recursive: true });

      const png = encodePng({ width: 4, height: 4, data: new Uint8Array(4 * 4 * 4).fill(255) });
      const ktx = buildRgba8Ktx2(new Uint8Array(4 * 4 * 4).fill(255), 4, 4, { srgb: true });

      // KTX2 variant group + fallback PNG
      writeFileSync(join(root, 'level1', 'hero.png'), png);
      writeFileSync(join(root, 'level1', 'hero.bc7.ktx2'), ktx);
      writeFileSync(join(root, 'level1', 'hero.astc.ktx2'), ktx);
      writeFileSync(join(root, 'level1', 'hero.rgba8.ktx2'), ktx);

      // Plain texture
      writeFileSync(join(root, 'ui', 'btn.png'), png);

      // Audio (SFX + streaming music)
      writeFileSync(join(root, 'level1', 'jump.wav'), Buffer.alloc(16));
      writeFileSync(join(root, 'level1', 'music', 'theme.mp3'), Buffer.alloc(32));

      // MSDF font pair
      writeFileSync(join(root, 'ui', 'hud.png'), png);
      writeFileSync(
        join(root, 'ui', 'hud.json'),
        JSON.stringify({
          atlas: { type: 'msdf', distanceRange: 4, size: 32, width: 4, height: 4 },
          metrics: { lineHeight: 1.2, ascender: 0.9, descender: -0.3 },
          glyphs: [],
        }),
      );

      // Prefab, scene, and generic data
      writeFileSync(join(root, 'prefabs', 'crate.prefab.json'), JSON.stringify({ root: { scale: 1 } }));
      writeFileSync(join(root, 'scenes', 'intro.scene.json'), JSON.stringify({ version: 1, entities: [] }));
      writeFileSync(join(root, 'level1', 'config.json'), JSON.stringify({ speed: 5 }));
      writeFileSync(join(root, 'level1', 'custom.wgsl'), '// shader');

      const scanned = scanAssets(root, { publicDir: '/assets' });
      expect(scanned.ktx2Variants).toHaveLength(1);
      expect(scanned.ktx2Variants[0].variants).toMatchObject({
        bc7: '/assets/level1/hero.bc7.ktx2',
        astc: '/assets/level1/hero.astc.ktx2',
        rgba8: '/assets/level1/hero.rgba8.ktx2',
        fallback: '/assets/level1/hero.png',
      });
      expect(scanned.audio.find((a) => a.path.endsWith('jump.wav'))?.stream).toBe(false);
      expect(scanned.audio.find((a) => a.path.endsWith('theme.mp3'))?.stream).toBe(true);
      expect(scanned.fonts).toHaveLength(1);
      expect(scanned.fonts[0].jsonPath).toBe('/assets/ui/hud.json');
      expect(scanned.fonts[0].texturePath).toBe('/assets/ui/hud.png');
      expect(scanned.prefabs).toHaveLength(1);
      expect(scanned.scenes).toHaveLength(1);
      expect(scanned.data.length).toBeGreaterThanOrEqual(2);

      const code = generateAssetManifestCode(scanned);
      expect(code).toContain('export const Textures = {');
      expect(code).toContain('export const KTX2TextureVariants = {');
      expect(code).toContain('export const AudioAssets = {');
      expect(code).toContain('export const FontAssets = {');
      expect(code).toContain('export const PrefabAssets = {');
      expect(code).toContain('export const SceneAssets = {');
      expect(code).toContain('export const DataAssets = {');
      expect(code).toContain('export const AssetManifest = {');
      expect(code).toContain('export type BundleName =');
      expect(code).toContain('bc7: "/assets/level1/hero.bc7.ktx2"');
      expect(code).toContain('kind: "audioStream"');
      expect(code).toContain('kind: "font"');
      expect(code).toContain('kind: "ktx2"');
      expect(code).toContain('kind: "prefab"');
      expect(code).toContain('kind: "scene"');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
