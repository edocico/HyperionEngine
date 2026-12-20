/**
 * Deterministic in-memory asset generator for the C13 platformer vertical slice:
 * - Tileset PNG data URL (cave stone, mossy top, platform, backdrop pillars, animated lava/water)
 * - Hero Aseprite JSON + sprite sheet PNG data URL (idle, run, jump, fall, dash + frame events)
 * - Items TexturePacker JSON + sprite sheet PNG data URL (rotated gem, trimmed slime)
 * - Cape ribbon texture PNG data URL
 * - BMFont `.fnt` text + bitmap atlas PNG data URL
 * - Level 1 Tiled `.tmj` JSON (parallax backdrop, solid terrain, animated lava, objects)
 * - Level 2 LDtk `.ldtk` JSON (IntGrid, AutoLayer, Entities)
 * - Synthesized PCM WAV Blob URLs for SFX & ambient music buses
 */

function makeCanvas(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d')!;
  ctx.imageSmoothingEnabled = false;
  return [c, ctx];
}

export function createTilesetUrl(): string {
  // 4 cols x 2 rows of 16x16 tiles (64x32)
  const [c, ctx] = makeCanvas(64, 32);

  // Tile 0: dark stone brick
  ctx.fillStyle = '#2d3748';
  ctx.fillRect(0, 0, 16, 16);
  ctx.fillStyle = '#4a5568';
  ctx.fillRect(1, 1, 6, 6);
  ctx.fillRect(9, 1, 6, 6);
  ctx.fillRect(1, 9, 10, 6);
  ctx.fillStyle = '#1a202c';
  ctx.fillRect(0, 7, 16, 2);
  ctx.fillRect(7, 0, 2, 7);

  // Tile 1: mossy grass-top stone
  ctx.fillStyle = '#2d3748';
  ctx.fillRect(16, 0, 16, 16);
  ctx.fillStyle = '#4a5568';
  ctx.fillRect(17, 6, 6, 8);
  ctx.fillRect(25, 6, 6, 8);
  ctx.fillStyle = '#2f855a';
  ctx.fillRect(16, 0, 16, 5);
  ctx.fillStyle = '#68d391';
  ctx.fillRect(16, 0, 16, 2);
  ctx.fillRect(18, 2, 3, 2);
  ctx.fillRect(26, 2, 4, 2);

  // Tile 2: floating platform plank
  ctx.fillStyle = '#744210';
  ctx.fillRect(32, 0, 16, 7);
  ctx.fillStyle = '#d69e2e';
  ctx.fillRect(32, 0, 16, 2);
  ctx.fillStyle = '#4a2c0a';
  ctx.fillRect(32, 6, 16, 2);
  ctx.fillRect(39, 1, 2, 6);

  // Tile 3: backdrop cavern pillar
  ctx.fillStyle = '#182236';
  ctx.fillRect(48, 0, 16, 16);
  ctx.fillStyle = '#243452';
  ctx.fillRect(51, 0, 4, 16);
  ctx.fillRect(58, 0, 2, 16);

  // Tile 4: lava frame A
  ctx.fillStyle = '#c53030';
  ctx.fillRect(0, 16, 16, 16);
  ctx.fillStyle = '#f6ad55';
  ctx.fillRect(0, 16, 16, 4);
  ctx.fillStyle = '#fefcbf';
  ctx.fillRect(2, 17, 4, 2);
  ctx.fillRect(10, 18, 4, 2);

  // Tile 5: lava frame B
  ctx.fillStyle = '#b83227';
  ctx.fillRect(16, 16, 16, 16);
  ctx.fillStyle = '#ed8936';
  ctx.fillRect(16, 16, 16, 4);
  ctx.fillStyle = '#fefcbf';
  ctx.fillRect(22, 17, 5, 2);
  ctx.fillRect(17, 18, 3, 2);

  // Tile 6: glowing exit crystal block
  ctx.fillStyle = '#1e3a5f';
  ctx.fillRect(32, 16, 16, 16);
  ctx.fillStyle = '#38bdf8';
  ctx.fillRect(36, 18, 8, 12);
  ctx.fillStyle = '#e0f2fe';
  ctx.fillRect(38, 20, 4, 6);

  // Tile 7: distant parallax mountain ridge
  ctx.fillStyle = '#121a2d';
  ctx.beginPath();
  ctx.moveTo(48, 32);
  ctx.lineTo(56, 18);
  ctx.lineTo(64, 32);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = '#1d2b49';
  ctx.fillRect(55, 20, 2, 12);

  return c.toDataURL('image/png');
}

export function createHeroSheetAndAsepriteJson(): { url: string; asepriteJson: unknown } {
  // 8 frames x 16x16 (128x16)
  const [c, ctx] = makeCanvas(128, 16);
  const frameDefs = [
    { name: 'idle_0', legOffset: 0, visor: '#38bdf8', crouch: 0 },
    { name: 'idle_1', legOffset: 0, visor: '#7dd3fc', crouch: 1 },
    { name: 'run_0', legOffset: -2, visor: '#38bdf8', crouch: 0 },
    { name: 'run_1', legOffset: 2, visor: '#38bdf8', crouch: 1 },
    { name: 'jump_0', legOffset: -1, visor: '#bae6fd', crouch: 0 },
    { name: 'fall_0', legOffset: 1, visor: '#0ea5e9', crouch: 0 },
    { name: 'dash_0', legOffset: -3, visor: '#fef08a', crouch: 1 },
    { name: 'dash_1', legOffset: -2, visor: '#fde047', crouch: 0 },
  ];

  frameDefs.forEach((f, i) => {
    const ox = i * 16;
    const cy = f.crouch;
    // Boots / legs
    ctx.fillStyle = '#1e293b';
    ctx.fillRect(ox + 4 + f.legOffset, 12, 3, 4);
    ctx.fillRect(ox + 9 - f.legOffset, 12, 3, 4);
    // Body armor
    ctx.fillStyle = '#e2e8f0';
    ctx.fillRect(ox + 4, 6 + cy, 8, 7 - cy);
    ctx.fillStyle = '#0ea5e9';
    ctx.fillRect(ox + 5, 8 + cy, 6, 3);
    // Helmet
    ctx.fillStyle = '#f8fafc';
    ctx.fillRect(ox + 3, 1 + cy, 10, 6);
    // Visor
    ctx.fillStyle = f.visor;
    ctx.fillRect(ox + 6, 3 + cy, 6, 2);
  });

  const asepriteJson = {
    frames: frameDefs.map((f, i) => ({
      filename: f.name,
      frame: { x: i * 16, y: 0, w: 16, h: 16 },
      rotated: false,
      trimmed: false,
      spriteSourceSize: { x: 0, y: 0, w: 16, h: 16 },
      sourceSize: { w: 16, h: 16 },
      duration: f.name.startsWith('idle') ? 260 : f.name.startsWith('run') ? 100 : 80,
    })),
    meta: {
      image: 'hero.png',
      size: { w: 128, h: 16 },
      scale: '1',
      frameTags: [
        { name: 'idle', from: 0, to: 1, direction: 'pingpong' },
        { name: 'run', from: 2, to: 3, direction: 'loop' },
        { name: 'jump', from: 4, to: 4, direction: 'forward' },
        { name: 'fall', from: 5, to: 5, direction: 'forward' },
        { name: 'dash', from: 6, to: 7, direction: 'forward' },
      ],
    },
  };

  return { url: c.toDataURL('image/png'), asepriteJson };
}

export function createItemsSheetAndTexturePackerJson(): { url: string; tpJson: unknown } {
  // 64x32 sheet with a rotated gem (stored 16x10 on sheet, original 10x16) and trimmed slime (14x12)
  const [c, ctx] = makeCanvas(64, 32);

  // Rotated 90deg CW gold gem at (0,0) footprint 16x10
  ctx.fillStyle = '#d97706';
  ctx.fillRect(1, 2, 14, 6);
  ctx.fillStyle = '#fbbf24';
  ctx.fillRect(3, 1, 10, 8);
  ctx.fillStyle = '#fef3c7';
  ctx.fillRect(6, 2, 4, 3);

  // Slime frame 0 at (20, 0) 14x12
  ctx.fillStyle = '#7e22ce';
  ctx.fillRect(21, 3, 12, 9);
  ctx.fillStyle = '#c084fc';
  ctx.fillRect(22, 1, 10, 6);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(24, 5, 2, 2);
  ctx.fillRect(29, 5, 2, 2);

  // Torch frame at (40, 0) 12x16
  ctx.fillStyle = '#78350f';
  ctx.fillRect(45, 7, 2, 9);
  ctx.fillStyle = '#f97316';
  ctx.fillRect(43, 3, 6, 5);
  ctx.fillStyle = '#fef08a';
  ctx.fillRect(44, 4, 4, 3);

  const tpJson = {
    frames: {
      'gem.png': {
        frame: { x: 0, y: 0, w: 10, h: 16 },
        rotated: true,
        trimmed: false,
        spriteSourceSize: { x: 0, y: 0, w: 10, h: 16 },
        sourceSize: { w: 10, h: 16 },
        pivot: { x: 0.5, y: 0.5 },
      },
      'slime.png': {
        frame: { x: 20, y: 0, w: 14, h: 12 },
        rotated: false,
        trimmed: true,
        spriteSourceSize: { x: 1, y: 4, w: 14, h: 12 },
        sourceSize: { w: 16, h: 16 },
        pivot: { x: 0.5, y: 0.5 },
      },
      'torch.png': {
        frame: { x: 40, y: 0, w: 12, h: 16 },
        rotated: false,
        trimmed: false,
        spriteSourceSize: { x: 0, y: 0, w: 12, h: 16 },
        sourceSize: { w: 12, h: 16 },
        pivot: { x: 0.5, y: 0.5 },
      },
    },
    meta: {
      image: 'items.png',
      size: { w: 64, h: 32 },
      scale: '1',
    },
  };

  return { url: c.toDataURL('image/png'), tpJson };
}

export function createCapeTextureUrl(): string {
  const [c, ctx] = makeCanvas(32, 8);
  const grad = ctx.createLinearGradient(0, 0, 32, 0);
  grad.addColorStop(0, '#dc2626');
  grad.addColorStop(0.6, '#ef4444');
  grad.addColorStop(1, '#fbbf24');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 32, 8);
  return c.toDataURL('image/png');
}

export function createBitmapFontAssets(): { url: string; fntText: string } {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789:-/! ';
  const cellW = 12;
  const cellH = 16;
  const cols = 16;
  const rows = Math.ceil(chars.length / cols);
  const scaleW = 256;
  const scaleH = 64;
  const [c, ctx] = makeCanvas(scaleW, scaleH);
  ctx.clearRect(0, 0, scaleW, scaleH);
  ctx.font = 'bold 13px ui-monospace, monospace';
  ctx.textBaseline = 'top';
  ctx.fillStyle = '#fef08a';

  const lines: string[] = [
    'info face="HyperionPixel" size=14 bold=1 italic=0 unicode=1 smooth=0 aa=0 padding=0,0,0,0 spacing=1,1',
    `common lineHeight=16 base=13 scaleW=${scaleW} scaleH=${scaleH} pages=1 packed=0`,
    'page id=0 file="hud_font.png"',
    `chars count=${chars.length}`,
  ];

  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const cp = ch.codePointAt(0)!;
    const col = i % cols;
    const row = Math.floor(i / cols);
    const x = col * cellW;
    const y = row * cellH;
    if (ch !== ' ') {
      ctx.fillText(ch, x + 2, y + 1);
      lines.push(`char id=${cp} x=${x} y=${y} width=${cellW} height=${cellH} xoffset=0 yoffset=0 xadvance=10 page=0 chnl=15`);
    } else {
      lines.push(`char id=${cp} x=0 y=0 width=0 height=0 xoffset=0 yoffset=0 xadvance=6 page=0 chnl=15`);
    }
  }
  lines.push('kernings count=0');
  return { url: c.toDataURL('image/png'), fntText: lines.join('\n') };
}

export function createTiledLevel1Json(): unknown {
  const W = 40;
  const H = 14;
  const bg = new Array<number>(W * H).fill(0);
  const solid = new Array<number>(W * H).fill(0);
  const lava = new Array<number>(W * H).fill(0);

  // Parallax mountain ridges & cavern pillars
  for (let c = 0; c < W; c++) {
    if (c % 5 === 0) {
      for (let r = 2; r < H - 2; r++) bg[r * W + c] = 4; // pillar
    }
    if (c % 3 === 1) {
      bg[(H - 3) * W + c] = 8; // mountain ridge
    }
  }

  // Floor with small lava pit in middle
  for (let c = 0; c < W; c++) {
    solid[(H - 1) * W + c] = 1; // bedrock
    if (c >= 18 && c <= 21) {
      lava[(H - 2) * W + c] = 5; // animated lava tile
    } else {
      solid[(H - 2) * W + c] = 2; // mossy top
    }
  }
  // Left & right walls
  for (let r = 0; r < H; r++) {
    solid[r * W + 0] = 1;
    solid[r * W + (W - 1)] = 1;
  }
  // Platforms
  for (let c = 7; c <= 12; c++) solid[9 * W + c] = 3;
  for (let c = 15; c <= 23; c++) solid[7 * W + c] = 3;
  for (let c = 26; c <= 31; c++) solid[9 * W + c] = 3;
  for (let c = 32; c <= 37; c++) solid[6 * W + c] = 3;
  // Exit shrine marker block
  solid[5 * W + 36] = 7;

  return {
    width: W,
    height: H,
    tilewidth: 16,
    tileheight: 16,
    infinite: false,
    tilesets: [
      {
        firstgid: 1,
        name: 'cavern',
        tilecount: 8,
        columns: 4,
        tilewidth: 16,
        tileheight: 16,
        imagewidth: 64,
        imageheight: 32,
        tiles: [
          {
            id: 4,
            animation: [
              { tileid: 4, duration: 280 },
              { tileid: 5, duration: 280 },
            ],
          },
        ],
      },
    ],
    layers: [
      { type: 'tilelayer', name: 'parallax_bg', width: W, height: H, parallaxx: 0.45, parallaxy: 0.85, data: bg },
      { type: 'tilelayer', name: 'lava', width: W, height: H, data: lava },
      {
        type: 'tilelayer',
        name: 'ground',
        width: W,
        height: H,
        properties: [{ name: 'collidable', type: 'bool', value: true }],
        data: solid,
      },
      {
        type: 'objectgroup',
        name: 'entities',
        objects: [
          { id: 1, name: 'spawn', type: 'player', x: 48, y: 144, width: 16, height: 16 },
          { id: 2, name: 'gem_1', type: 'gem', x: 112, y: 160, width: 16, height: 16 },
          { id: 3, name: 'gem_2', type: 'gem', x: 152, y: 112, width: 16, height: 16 },
          { id: 4, name: 'gem_3', type: 'gem', x: 288, y: 80, width: 16, height: 16 },
          { id: 5, name: 'gem_4', type: 'gem', x: 448, y: 112, width: 16, height: 16 },
          { id: 6, name: 'gem_5', type: 'gem', x: 544, y: 64, width: 16, height: 16 },
          { id: 7, name: 'torch_1', type: 'torch', x: 80, y: 152, width: 12, height: 16 },
          { id: 8, name: 'torch_2', type: 'torch', x: 304, y: 88, width: 12, height: 16 },
          { id: 9, name: 'torch_3', type: 'torch', x: 512, y: 152, width: 12, height: 16 },
          { id: 10, name: 'slime_1', type: 'enemy', x: 224, y: 168, width: 16, height: 16 },
          { id: 11, name: 'guardian', type: 'guardian', x: 420, y: 152, width: 16, height: 16 },
        ],
      },
    ],
  };
}

export function createLDtkLevel2Json(): unknown {
  const W = 32;
  const H = 14;
  const intGrid = new Array<number>(W * H).fill(0);
  const tiles: Array<{ px: [number, number]; src: [number, number]; f: number; t: number }> = [];

  for (let c = 0; c < W; c++) {
    intGrid[(H - 1) * W + c] = 1;
    intGrid[(H - 2) * W + c] = 1;
    tiles.push({ px: [c * 16, (H - 1) * 16], src: [0, 0], f: 0, t: 0 });
    tiles.push({ px: [c * 16, (H - 2) * 16], src: [16, 0], f: 0, t: 1 });
  }
  for (let r = 0; r < H; r++) {
    intGrid[r * W + 0] = 1;
    intGrid[r * W + (W - 1)] = 1;
    tiles.push({ px: [0, r * 16], src: [0, 0], f: 0, t: 0 });
    tiles.push({ px: [(W - 1) * 16, r * 16], src: [0, 0], f: 0, t: 0 });
  }
  for (let c = 6; c <= 12; c++) {
    intGrid[9 * W + c] = 1;
    tiles.push({ px: [c * 16, 9 * 16], src: [32, 0], f: 0, t: 2 });
  }
  for (let c = 16; c <= 24; c++) {
    intGrid[6 * W + c] = 1;
    tiles.push({ px: [c * 16, 6 * 16], src: [32, 0], f: 0, t: 2 });
  }

  return {
    defs: {
      tilesets: [
        { uid: 1, identifier: 'Cavern', relPath: 'tiles.png', pxWid: 64, pxHei: 32, tileGridSize: 16, spacing: 0, padding: 0 },
      ],
      layers: [
        { uid: 1, identifier: 'Ground', parallaxFactorX: 0, parallaxFactorY: 0 },
      ],
    },
    levels: [
      {
        identifier: 'Level_2_LDtk',
        pxWid: W * 16,
        pxHei: H * 16,
        layerInstances: [
          {
            __identifier: 'Entities',
            __type: 'Entities',
            __gridSize: 16,
            __cWid: W,
            __cHei: H,
            entityInstances: [
              { __identifier: 'spawn', iid: 'p', px: [64, 160], width: 16, height: 16, fieldInstances: [] },
              { __identifier: 'gem', iid: 'g1', px: [144, 112], width: 16, height: 16, fieldInstances: [] },
              { __identifier: 'gem', iid: 'g2', px: [304, 64], width: 16, height: 16, fieldInstances: [] },
              { __identifier: 'torch', iid: 't1', px: [160, 140], width: 12, height: 16, fieldInstances: [] },
              { __identifier: 'torch', iid: 't2', px: [352, 92], width: 12, height: 16, fieldInstances: [] },
            ],
          },
          {
            __identifier: 'Ground',
            __type: 'IntGrid',
            __gridSize: 16,
            __cWid: W,
            __cHei: H,
            __tilesetDefUid: 1,
            intGridCsv: intGrid,
            autoLayerTiles: tiles,
          },
        ],
      },
    ],
  };
}

/** Synthesize a crisp 16-bit mono PCM WAV Blob URL in memory (zero external audio files). */
export function createSynthWavUrl(freqStart: number, freqEnd: number, durationSec: number, gain = 0.22): string {
  const sampleRate = 22050;
  const numSamples = Math.max(1, Math.floor(sampleRate * durationSec));
  const dataSize = numSamples * 2;
  const buf = new ArrayBuffer(44 + dataSize);
  const dv = new DataView(buf);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  dv.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, 1, true);
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * 2, true);
  dv.setUint16(32, 2, true);
  dv.setUint16(34, 16, true);
  writeStr(36, 'data');
  dv.setUint32(40, dataSize, true);

  let phase = 0;
  for (let i = 0; i < numSamples; i++) {
    const t = i / numSamples;
    const freq = freqStart + (freqEnd - freqStart) * t;
    phase += (2 * Math.PI * freq) / sampleRate;
    const env = Math.sin(Math.PI * Math.min(1, t * 8)) * (1 - t);
    const sample = Math.max(-1, Math.min(1, Math.sin(phase) * env * gain));
    dv.setInt16(44 + i * 2, Math.round(sample * 32767), true);
  }
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}
