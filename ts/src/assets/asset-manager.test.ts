import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AssetManager, Assets, type AssetHost } from './asset-manager';
import { inferAssetDescriptor, type AssetProgressEvent } from './types';
import type { SoundHandle } from '../audio-types';
import type { TextureHandle } from '../types';

function createMockHost() {
  let nextTex = 1;
  let nextSnd = 1;
  const prefabs = new Map<string, unknown>();
  const fonts = new Map<string, unknown>();
  const host: AssetHost = {
    loadTexture: vi.fn(async () => (nextTex++ as TextureHandle)),
    unloadTexture: vi.fn(() => true),
    selectKTX2Variant: vi.fn((v) => v.bc7 ?? v.rgba8 ?? v.fallback ?? null),
    loadAudio: vi.fn(async () => (nextSnd++ as SoundHandle)),
    loadAudioStream: vi.fn(async () => (nextSnd++ as SoundHandle)),
    unloadAudio: vi.fn(),
    registerFont: vi.fn((name, atlas, texHandle) => {
      fonts.set(name, { atlas, texHandle });
    }),
    registerPrefab: vi.fn((name, tpl) => {
      prefabs.set(name, tpl);
    }),
    unregisterPrefab: vi.fn((name) => {
      prefabs.delete(name);
    }),
    hasPrefab: vi.fn((name) => prefabs.has(name)),
  };
  return { host, prefabs, fonts };
}

function makeFakeFetch(routes: Record<string, string | Uint8Array>) {
  return vi.fn(async (url: string | URL | Request) => {
    const key = String(url);
    if (!(key in routes)) {
      return new Response('not found', { status: 404 });
    }
    const body = routes[key];
    return new Response(body as BodyInit, {
      status: 200,
      headers: {
        'content-type': key.endsWith('.json') ? 'application/json' : 'application/octet-stream',
      },
    });
  }) as unknown as typeof fetch;
}

describe('AssetManager / Assets', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('exports Assets as an alias of AssetManager and infers asset kinds cleanly', () => {
    expect(Assets).toBe(AssetManager);
    expect(inferAssetDescriptor('/a/hero.png?v=2#top').kind).toBe('texture');
    expect(inferAssetDescriptor('/a/hero.bc7.ktx2').kind).toBe('ktx2');
    expect(inferAssetDescriptor('/a/boom.ogg').kind).toBe('audio');
    expect(inferAssetDescriptor('/a/enemy.prefab.json').kind).toBe('prefab');
    expect(inferAssetDescriptor('/a/level1.scene.json').kind).toBe('scene');
    expect(inferAssetDescriptor('/a/data.json').kind).toBe('json');
    expect(inferAssetDescriptor('/a/shader.wgsl').kind).toBe('text');
    expect(inferAssetDescriptor('/a/raw.bin').kind).toBe('binary');
  });

  it('loads a multi-type manifest bundle with aliases and aggregated monotonic progress', async () => {
    const { host, prefabs, fonts } = createMockHost();
    const fontJson = JSON.stringify({
      atlas: { type: 'msdf', distanceRange: 4, size: 32, width: 256, height: 256 },
      metrics: { lineHeight: 1.2, ascender: 0.9, descender: -0.3 },
      glyphs: [],
    });
    const prefabJson = JSON.stringify({ root: { position: [1, 2], depth: 1 } });
    const sceneJson = JSON.stringify({ version: 1, name: 'lvl1', entities: [] });
    const fetchFn = makeFakeFetch({
      '/tex/hero.png': new Uint8Array([1, 2]),
      '/tex/sky.bc7.ktx2': new Uint8Array([3, 4]),
      '/audio/hit.wav': new Uint8Array([5, 6]),
      '/fonts/ui.png': new Uint8Array([7, 8]),
      '/data/cfg.json': JSON.stringify({ gravity: 9.8 }),
      '/data/readme.txt': 'hello hyperion',
      '/data/blob.bin': new Uint8Array([9, 8, 7]),
      '/fonts/ui.json': fontJson,
      '/prefabs/box.prefab.json': prefabJson,
      '/scenes/lvl1.scene.json': sceneJson,
    });

    const assets = new AssetManager(host, { fetch: fetchFn });
    assets.init({
      bundles: [
        {
          name: 'boot',
          assets: [
            { key: 'heroTex', kind: 'texture', src: '/tex/hero.png', alias: 'hero' },
            { key: 'skyKtx', kind: 'ktx2', src: { bc7: '/tex/sky.bc7.ktx2', fallback: '/tex/sky.png' } },
            { key: 'sfxHit', kind: 'audio', src: '/audio/hit.wav' },
            { key: 'bgm', kind: 'audioStream', src: '/audio/bgm.mp3' },
            { key: 'uiFont', kind: 'font', jsonUrl: '/fonts/ui.json', textureUrl: '/fonts/ui.png' },
            { key: 'cfg', kind: 'json', src: '/data/cfg.json' },
            { key: 'notes', kind: 'text', src: '/data/readme.txt' },
            { key: 'blob', kind: 'binary', src: '/data/blob.bin' },
            { key: 'boxPrefab', kind: 'prefab', src: '/prefabs/box.prefab.json', prefabName: 'box' },
            { key: 'lvl1Scene', kind: 'scene', src: '/scenes/lvl1.scene.json' },
          ],
        },
      ],
    });

    const progress: AssetProgressEvent[] = [];
    const loaded = await assets.loadBundle('boot', { onProgress: (ev) => progress.push(ev) });

    expect(Object.keys(loaded)).toHaveLength(10);
    expect(assets.get('hero')).toBe(assets.get('heroTex'));
    expect(assets.has('hero')).toBe(true);
    expect(assets.findKeyByHandle(assets.get<TextureHandle>('heroTex')!)).toBe('heroTex');
    expect(host.selectKTX2Variant).toHaveBeenCalled();
    expect(host.loadTexture).toHaveBeenCalledWith(expect.stringMatching(/^blob:/), undefined);
    expect(host.loadAudio).toHaveBeenCalledWith(expect.stringMatching(/^blob:/), undefined);
    expect(host.loadAudioStream).toHaveBeenCalledWith('/audio/bgm.mp3', undefined);
    expect(fonts.has('uiFont')).toBe(true);
    expect(prefabs.has('box')).toBe(true);
    expect(assets.get<{ gravity: number }>('cfg')).toEqual({ gravity: 9.8 });
    expect(assets.get<string>('notes')).toBe('hello hyperion');
    expect(Array.from(assets.get<Uint8Array>('blob')!)).toEqual([9, 8, 7]);
    expect(assets.get<{ name: string }>('lvl1Scene')?.name).toBe('lvl1');

    expect(progress.length).toBeGreaterThanOrEqual(10);
    for (let i = 1; i < progress.length; i++) {
      expect(progress[i].ratio).toBeGreaterThanOrEqual(progress[i - 1].ratio);
    }
    expect(progress[progress.length - 1].loaded).toBe(10);
    expect(progress[progress.length - 1].total).toBe(10);
    expect(progress[progress.length - 1].ratio).toBe(1);
    expect(progress[progress.length - 1].bundle).toBe('boot');
  });

  it('ref-counts shared assets across bundles and unloads only when count reaches 0', async () => {
    const { host } = createMockHost();
    const assets = new AssetManager(host, {
      fetch: makeFakeFetch({
        '/shared.png': new Uint8Array([1, 2, 3]),
        '/shared.json': '{"v":1}',
        '/onlyA.json': '{"a":1}',
        '/onlyB.json': '{"b":1}',
      }),
    });
    assets.addBundle('a', [
      { key: 'sharedTex', kind: 'texture', src: '/shared.png' },
      { key: 'sharedJson', kind: 'json', src: '/shared.json' },
      { key: 'onlyA', kind: 'json', src: '/onlyA.json' },
    ]);
    assets.addBundle('b', [
      { key: 'sharedTex', kind: 'texture', src: '/shared.png' },
      { key: 'sharedJson', kind: 'json', src: '/shared.json' },
      { key: 'onlyB', kind: 'json', src: '/onlyB.json' },
    ]);

    await assets.loadBundle('a');
    await assets.loadBundle('b');
    expect(host.loadTexture).toHaveBeenCalledTimes(1);

    assets.unloadBundle('a');
    expect(assets.has('onlyA')).toBe(false);
    expect(assets.has('sharedTex')).toBe(true);
    expect(assets.has('sharedJson')).toBe(true);
    expect(host.unloadTexture).not.toHaveBeenCalled();

    assets.unloadBundle('b');
    expect(assets.has('onlyB')).toBe(false);
    expect(assets.has('sharedTex')).toBe(false);
    expect(assets.has('sharedJson')).toBe(false);
    expect(host.unloadTexture).toHaveBeenCalledTimes(1);
  });

  it('deduplicates backgroundLoadBundle with loadBundle and rolls back on AbortSignal', async () => {
    const { host } = createMockHost();
    let release!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>((r) => { markStarted = r; });
    const fetchFn = vi.fn(async () => {
      markStarted();
      await new Promise<void>((r) => { release = r; });
      return new Response('{"ok":true}', { status: 200 });
    }) as unknown as typeof fetch;

    const assets = new AssetManager(host, { fetch: fetchFn });
    assets.addBundle('bg', [{ key: 'cfg', kind: 'json', src: '/cfg.json' }]);

    assets.backgroundLoadBundle('bg');
    const p = assets.loadBundle('bg');
    await started;
    release();
    const res = await p;
    expect(res.cfg).toEqual({ ok: true });
    expect(fetchFn).toHaveBeenCalledTimes(1);

    // Aborted bundle rejects cleanly and does not mark bundle loaded
    assets.addBundle('abortable', [{ key: 'tex', kind: 'texture', src: '/t.png' }]);
    const ac = new AbortController();
    ac.abort();
    await expect(assets.loadBundle('abortable', { signal: ac.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(assets.has('tex')).toBe(false);
    expect(assets.isBundleLoaded('abortable')).toBe(false);
  });
});
