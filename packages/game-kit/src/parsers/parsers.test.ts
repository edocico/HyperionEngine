import { describe, expect, it, vi } from 'vitest';
import { layoutText } from 'hyperion-engine';
import {
  computeFrameUv,
  computeTrimOffset,
  parseAseprite,
  parseTexturePacker,
  rotatedQuadUvCorners,
  parsePixiSpritesheet,
  parsePhaserAtlas,
  parseBMFont,
  bmfontToFontAtlas,
  layoutBitmapText,
  buildBitmapTextMesh,
  BitmapText,
} from './index';

describe('parsers/types helpers', () => {
  it('computeFrameUv maps pixel region with optional baseRect composition', () => {
    expect(computeFrameUv(32, 64, 32, 32, 128, 256)).toEqual([0.25, 0.25, 0.5, 0.375]);
    expect(computeFrameUv(0, 0, 64, 64, 128, 128, [0.5, 0.0, 1.0, 0.5])).toEqual([0.5, 0.0, 0.75, 0.25]);
  });

  it('computeTrimOffset produces Y-up pixel offset from untrimmed center to trimmed center', () => {
    const offset = computeTrimOffset({
      name: 'hero',
      frame: { x: 0, y: 0, w: 16, h: 20 },
      rotated: false,
      trimmed: true,
      spriteSourceSize: { x: 4, y: 2, w: 16, h: 20 },
      sourceSize: { w: 32, h: 32 },
      pivot: { x: 0.5, y: 0.5 },
      uvRect: [0, 0, 0.5, 0.5],
      durationMs: 100,
    });
    // Untrimmed center: (16, 16). Trimmed center: (12, 12). Top-down dy = -4 -> Y-up dy = +4.
    expect(offset).toEqual([ -4, 4 ]);
  });
});

describe('parseAseprite', () => {
  const aseArray = {
    frames: [
      {
        filename: 'hero 0.aseprite',
        frame: { x: 0, y: 0, w: 16, h: 16 },
        rotated: false,
        trimmed: true,
        spriteSourceSize: { x: 2, y: 4, w: 16, h: 16 },
        sourceSize: { w: 20, h: 24 },
        duration: 120,
      },
      {
        filename: 'hero 1.aseprite',
        frame: { x: 16, y: 0, w: 16, h: 16 },
        rotated: false,
        trimmed: false,
        spriteSourceSize: { x: 0, y: 0, w: 16, h: 16 },
        sourceSize: { w: 16, h: 16 },
        duration: 80,
      },
    ],
    meta: {
      image: 'hero.png',
      size: { w: 64, h: 32 },
      scale: '2',
      frameTags: [
        { name: 'idle', from: 0, to: 1, direction: 'pingpong', repeat: '3' },
        { name: 'run', from: 1, to: 1, direction: 'reverse' },
      ],
      layers: [{ name: 'body', opacity: 255, blendMode: 'normal' }],
      slices: [
        {
          name: 'panel',
          color: '#0000ffff',
          keys: [
            {
              frame: 0,
              bounds: { x: 0, y: 0, w: 16, h: 16 },
              center: { x: 4, y: 4, w: 8, h: 8 },
              pivot: { x: 8, y: 12 },
            },
          ],
        },
      ],
    },
  };

  it('parses array format including tags, repeat, layers, slices and baseRect', () => {
    const atlas = parseAseprite(aseArray, { baseRect: [0, 0, 0.5, 0.5] });
    expect(atlas.format).toBe('aseprite');
    expect(atlas.meta.size).toEqual({ w: 64, h: 32 });
    expect(atlas.meta.scale).toBe(2);
    expect(atlas.meta.image).toBe('hero.png');
    expect(atlas.frameList).toHaveLength(2);
    expect(atlas.frames.get('hero 0.aseprite')?.durationMs).toBe(120);
    expect(atlas.frames.get('hero 0.aseprite')?.uvRect).toEqual([0, 0, 0.125, 0.25]);
    expect(atlas.frames.get('hero 1.aseprite')?.uvRect).toEqual([0.125, 0, 0.25, 0.25]);
    expect(atlas.tags).toEqual([
      { name: 'idle', from: 0, to: 1, direction: 'pingpong', repeat: 3 },
      { name: 'run', from: 1, to: 1, direction: 'reverse', repeat: undefined },
    ]);
    expect(atlas.slices[0].keys[0].center).toEqual({ x: 4, y: 4, w: 8, h: 8 });
    expect(atlas.slices[0].keys[0].pivot).toEqual({ x: 8, y: 12 });
    expect(atlas.layers[0]).toEqual({ name: 'body', opacity: 255, blendMode: 'normal' });
  });

  it('parses hash format preserving frame order and pingpong_reverse direction', () => {
    const aseHash = {
      frames: {
        'slime_0': {
          frame: { x: 0, y: 0, w: 32, h: 32 },
          rotated: false,
          trimmed: false,
          spriteSourceSize: { x: 0, y: 0, w: 32, h: 32 },
          sourceSize: { w: 32, h: 32 },
          duration: 100,
        },
        'slime_1': {
          frame: { x: 32, y: 0, w: 32, h: 32 },
          rotated: false,
          trimmed: false,
          spriteSourceSize: { x: 0, y: 0, w: 32, h: 32 },
          sourceSize: { w: 32, h: 32 },
          duration: 150,
        },
      },
      meta: {
        size: { w: 64, h: 32 },
        scale: '1',
        frameTags: [{ name: 'bounce', from: 0, to: 1, direction: 'pingpong_reverse' }],
      },
    };
    const atlas = parseAseprite(aseHash);
    expect(atlas.frameList.map((f) => f.name)).toEqual(['slime_0', 'slime_1']);
    expect(atlas.tags[0].direction).toBe('pingpong_reverse');
  });

  it('throws on malformed Aseprite input', () => {
    expect(() => parseAseprite({ meta: { size: { w: 0, h: 0 } } })).toThrow(/aseprite/i);
  });
});

describe('parseTexturePacker', () => {
  it('handles rotated frames (swapped vs raw), trimmed rects and custom pivot', () => {
    const tp = {
      frames: {
        'gem.png': {
          frame: { x: 10, y: 20, w: 16, h: 32 },
          rotated: true,
          trimmed: true,
          spriteSourceSize: { x: 4, y: 0, w: 16, h: 32 },
          sourceSize: { w: 24, h: 32 },
          pivot: { x: 0.25, y: 0.75 },
        },
      },
      meta: {
        image: 'items.png',
        size: { w: 128, h: 128 },
        scale: '1',
      },
    };

    const swapped = parseTexturePacker(tp);
    const f = swapped.frames.get('gem.png')!;
    expect(f.rotated).toBe(true);
    expect(f.trimmed).toBe(true);
    expect(f.pivot).toEqual({ x: 0.25, y: 0.75 });
    // Swapped atlas footprint: w=32, h=16
    expect(f.uvRect).toEqual([10 / 128, 20 / 128, 42 / 128, 36 / 128]);
    const corners = rotatedQuadUvCorners(f);
    expect(corners.tl).toHaveLength(2);
    expect(corners.tr).toHaveLength(2);
    expect(corners.br).toHaveLength(2);
    expect(corners.bl).toHaveLength(2);

    const raw = parseTexturePacker(tp, { rotatedAtlasDimensions: 'raw' });
    expect(raw.frames.get('gem.png')!.uvRect).toEqual([10 / 128, 20 / 128, 26 / 128, 52 / 128]);
  });

  it('supports TexturePacker JSON Array format', () => {
    const tpArr = {
      frames: [
        {
          filename: 'coin_0',
          frame: { x: 0, y: 0, w: 16, h: 16 },
          rotated: false,
          trimmed: false,
          spriteSourceSize: { x: 0, y: 0, w: 16, h: 16 },
          sourceSize: { w: 16, h: 16 },
        },
      ],
      meta: { size: { w: 64, h: 64 } },
    };
    const atlas = parseTexturePacker(tpArr);
    expect(atlas.format).toBe('texturepacker');
    expect(atlas.frameList).toHaveLength(1);
    expect(atlas.frames.get('coin_0')?.uvRect).toEqual([0, 0, 0.25, 0.25]);
  });
});

describe('parsePixiSpritesheet & parsePhaserAtlas', () => {
  it('parses PixiJS spritesheet with animations and anchor', () => {
    const pixi = {
      frames: {
        'walk_0.png': {
          frame: { x: 0, y: 0, w: 32, h: 32 },
          rotated: false,
          trimmed: false,
          spriteSourceSize: { x: 0, y: 0, w: 32, h: 32 },
          sourceSize: { w: 32, h: 32 },
          anchor: { x: 0.5, y: 1.0 },
        },
        'walk_1.png': {
          frame: { x: 32, y: 0, w: 32, h: 32 },
          rotated: false,
          trimmed: false,
          spriteSourceSize: { x: 0, y: 0, w: 32, h: 32 },
          sourceSize: { w: 32, h: 32 },
        },
      },
      animations: {
        walk: ['walk_0.png', 'walk_1.png'],
      },
      meta: { image: 'hero.png', size: { w: 64, h: 32 }, scale: '1' },
    };

    const atlas = parsePixiSpritesheet(pixi);
    expect(atlas.format).toBe('pixi');
    expect(atlas.frames.get('walk_0.png')?.pivot).toEqual({ x: 0.5, y: 1.0 });
    expect(atlas.animations.get('walk')).toEqual(['walk_0.png', 'walk_1.png']);
  });

  it('parses Phaser 3 MultiAtlas across multiple textures', () => {
    const phaser = {
      textures: [
        {
          image: 'page0.png',
          size: { w: 128, h: 128 },
          scale: 1,
          frames: [
            {
              filename: 'hero',
              rotated: false,
              trimmed: false,
              sourceSize: { w: 32, h: 32 },
              spriteSourceSize: { x: 0, y: 0, w: 32, h: 32 },
              frame: { x: 0, y: 0, w: 32, h: 32 },
              anchor: { x: 0.5, y: 0.5 },
            },
          ],
        },
        {
          image: 'page1.png',
          size: { w: 256, h: 256 },
          scale: 1,
          frames: [
            {
              filename: 'boss',
              rotated: true,
              trimmed: false,
              sourceSize: { w: 64, h: 32 },
              spriteSourceSize: { x: 0, y: 0, w: 64, h: 32 },
              frame: { x: 0, y: 0, w: 64, h: 32 },
            },
          ],
        },
      ],
    };

    const parsed = parsePhaserAtlas(phaser);
    expect(parsed.atlases.size).toBe(2);
    expect(parsed.getFrame('hero')?.texture).toBe('page0.png');
    expect(parsed.getFrame('boss')?.texture).toBe('page1.png');
    expect(parsed.getFrame('boss')?.frame.rotated).toBe(true);
    // Swapped footprint: 32x64 inside 256x256
    expect(parsed.getFrame('boss')?.frame.uvRect).toEqual([0, 0, 32 / 256, 64 / 256]);
  });
});

describe('BMFont parser, FontAtlas conversion & BitmapText mesh', () => {
  const fntText = [
    'info face="Pixel Font" size=16 bold=0 italic=0 charset="" unicode=1 stretchH=100 smooth=0 aa=1 padding=0,0,0,0 spacing=1,1',
    'common lineHeight=18 base=14 scaleW=64 scaleH=64 pages=1 packed=0',
    'page id=0 file="pixel_0.png"',
    'chars count=3',
    'char id=65 x=0 y=0 width=8 height=12 xoffset=0 yoffset=2 xadvance=9 page=0 chnl=15',
    'char id=86 x=8 y=0 width=8 height=12 xoffset=0 yoffset=2 xadvance=9 page=0 chnl=15',
    'char id=32 x=0 y=0 width=0 height=0 xoffset=0 yoffset=0 xadvance=5 page=0 chnl=15',
    'kernings count=1',
    'kerning first=65 second=86 amount=-2',
  ].join('\n');

  it('parses AngelCode text .fnt including quoted spaces and kerning pairs', () => {
    const font = parseBMFont(fntText);
    expect(font.info.face).toBe('Pixel Font');
    expect(font.info.size).toBe(16);
    expect(font.common.lineHeight).toBe(18);
    expect(font.common.base).toBe(14);
    expect(font.pages[0].file).toBe('pixel_0.png');
    expect(font.chars.size).toBe(3);
    expect(font.chars.get(65)?.xadvance).toBe(9);
    expect(font.kernings).toEqual([{ first: 65, second: 86, amount: -2 }]);
  });

  it('parses JSON BMFont format identically', () => {
    const font = parseBMFont({
      info: { face: 'Mono', size: 16 },
      common: { lineHeight: 18, base: 14, scaleW: 64, scaleH: 64, pages: 1 },
      pages: ['mono.png'],
      chars: [
        { id: 65, x: 0, y: 0, width: 8, height: 12, xoffset: 0, yoffset: 2, xadvance: 9, page: 0 },
      ],
      kernings: [{ first: 65, second: 65, amount: -1 }],
    });
    expect(font.info.face).toBe('Mono');
    expect(font.pages[0].file).toBe('mono.png');
    expect(font.chars.get(65)?.width).toBe(8);
    expect(font.kernings[0].amount).toBe(-1);
  });

  it('converts to Hyperion FontAtlas usable directly with layoutText', () => {
    const font = parseBMFont(fntText);
    const atlas = bmfontToFontAtlas(font, { type: 'sdf', distanceRange: 4 });
    expect(atlas.atlas).toEqual({
      type: 'sdf',
      distanceRange: 4,
      size: 16,
      width: 64,
      height: 64,
    });
    expect(atlas.glyphMap.get(65)?.atlasBounds).toEqual({ left: 0, bottom: 0, right: 8, top: 12 });
    expect(atlas.kerningMap?.get('65:86')).toBe(-2 / 16);

    const laid = layoutText('AV', atlas, 16, 0, 0);
    expect(laid).toHaveLength(2);
    // 'A' advance = 9, kerning('A','V') = -2 => second glyph starts at x = 7
    expect(laid[1].x).toBeCloseTo(7, 4);
  });

  it('builds single-draw-call BitmapText Mesh2D with flipped v = 1 - imgV UVs and updates in-place', () => {
    const font = parseBMFont(fntText);
    const layout = layoutBitmapText(font, 'AV', { fontSize: 16, align: 'center' });
    expect(layout.glyphs).toHaveLength(2);
    expect(layout.width).toBeCloseTo(16, 4); // 9 + (-2) + 9 = 16

    const built = buildBitmapTextMesh(font, 'AV', { fontSize: 16, align: 'center' });
    expect(built.mesh.vertices.length).toBe(2 * 4 * 8);
    expect(built.mesh.indices.length).toBe(2 * 6);
    expect(built.boundingRadius).toBeGreaterThan(0);

    // First glyph 'A': image v0=0, v1=12/64 => Mesh2D top vertex v = 1 - v0 = 1, bottom v = 1 - v1
    const v = built.mesh.vertices;
    expect(v[3]).toBeCloseTo(1 - 0 / 64, 5); // top-left v
    expect(v[3 * 8 + 3]).toBeCloseTo(1 - 12 / 64, 5); // bottom-left v

    const mockEnt = {
      mesh2D: vi.fn().mockReturnThis(),
      texture: vi.fn().mockReturnThis(),
      boundingRadius: vi.fn().mockReturnThis(),
      transparent: vi.fn().mockReturnThis(),
      position: vi.fn().mockReturnThis(),
      depth: vi.fn().mockReturnThis(),
      destroy: vi.fn(),
    };
    const mockEngine = {
      createMesh: vi.fn().mockReturnValue(7),
      updateMesh: vi.fn().mockReturnValue(true),
      destroyMesh: vi.fn().mockReturnValue(true),
      spawn: vi.fn().mockReturnValue(mockEnt),
    };

    const txt = new BitmapText(mockEngine as never, font, 12 as never, 'AV', { fontSize: 16 });
    expect(mockEngine.createMesh).toHaveBeenCalledTimes(1);
    expect(mockEnt.mesh2D).toHaveBeenCalledWith(7);
    expect(mockEnt.boundingRadius).toHaveBeenCalled();
    expect(mockEnt.transparent).toHaveBeenCalled();

    txt.setText('A');
    expect(mockEngine.updateMesh).toHaveBeenCalledTimes(1);
    txt.destroy();
    expect(mockEngine.destroyMesh).toHaveBeenCalledWith(7);
    expect(mockEnt.destroy).toHaveBeenCalledTimes(1);
  });
});
