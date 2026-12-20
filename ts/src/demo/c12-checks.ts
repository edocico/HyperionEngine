// ts/src/demo/c12-checks.ts — 3 live GPU checks for Milestone C12:
// 1. Prefab 2.0 recursive hierarchy, nested prefab & component overrides
// 2. SceneManager lifecycle, additive scene, fade transition & JSON round-trip
// 3. Unified AssetManager manifest, bundles, progress & Abort/RefCount
import type { Hyperion } from '../hyperion';
import type { EntityHandle } from '../entity-handle';
import type { TextureHandle } from '../types';
import type { AssetProgressEvent } from '../assets';
import { createFadeTransition } from '../scene';
import { SCENE_CLEAR_LINEAR } from '../color';
import type { TestReporter } from './types';
import { fitView, fmt, frames, near, pixelCheck } from './probe-checks';

const BACKGROUND = SCENE_CLEAR_LINEAR;
const isClear = (p: number[]) => near(p[0], BACKGROUND, 0.02) && near(p[1], BACKGROUND, 0.02) && near(p[2], BACKGROUND, 0.02);
const isRed = (p: number[]) => p[0] > 0.7 && p[1] < 0.15 && p[2] < 0.15;
const isGreen = (p: number[]) => p[0] < 0.15 && p[1] > 0.7 && p[2] < 0.15;
const isBlue = (p: number[]) => p[0] < 0.15 && p[1] < 0.15 && p[2] > 0.7;
const isYellow = (p: number[]) => p[0] > 0.7 && p[1] > 0.7 && p[2] < 0.15;
const isCyan = (p: number[]) => p[0] < 0.15 && p[1] > 0.7 && p[2] > 0.7;

const trackedEntities: EntityHandle[] = [];

function makeCyanPngDataUrl(): string | null {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') return null;
  const c = document.createElement('canvas');
  c.width = 16;
  c.height = 16;
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  ctx.fillStyle = '#00ffff';
  ctx.fillRect(0, 0, 16, 16);
  return c.toDataURL('image/png');
}

export async function runC12Checks(engine: Hyperion, reporter: TestReporter): Promise<void> {
  // Keep camera aligned to Lifecycle's clear lower strip (y = -7).
  fitView(engine, 0, 0, 13.5);

  // ── 10. C12: Prefab 2.0 recursive hierarchy, nested prefab & overrides ──
  {
    const name = 'C12: Prefab 2.0 recursive hierarchy, nested prefab & component overrides';
    let inst: ReturnType<Hyperion['prefabs']['spawn']> | null = null;
    try {
      engine.prefabs.register('c12-muzzle', {
        mode: '2d',
        root: {
          scale: [1.4, 1.4],
          tint: [1, 1, 1],
          depth: 0.5,
          transparent: true,
          data: { role: 'muzzle', dmg: 5 },
        },
      });
      engine.prefabs.register('c12-turret', {
        mode: '2d',
        root: {
          scale: [1.4, 1.4],
          tint: [0, 0, 1],
          children: {
            muzzle: {
              prefab: 'c12-muzzle',
              position: [3, 0],
            },
          },
        },
      });
      engine.prefabs.register('c12-tank', {
        mode: '2d',
        root: {
          roundedRect: {
            width: 2,
            height: 2,
            options: { radii: 0.25, fill: [1, 0, 0, 1] },
          },
          children: {
            turret: {
              prefab: 'c12-turret',
              position: [3, 0],
            },
          },
        },
      });

      inst = engine.prefabs.spawn('c12-tank', {
        x: -6,
        y: -7,
        nodes: {
          'turret.muzzle': { tint: [0, 1, 0], data: { dmg: 25 } },
        },
      });
      const dmgOk = inst.child('turret.muzzle')?.data('dmg') === 25;
      const roleOk = inst.child('turret.muzzle')?.data('role') === 'muzzle';
      await frames(4);

      await pixelCheck(reporter, name, engine, async (probe) => {
        // Root at (-6, -7) is roundedRect scale (2,2), so turret local (+3,0) is world (-6 + 6 = 0, -7)?
        // Wait: EntityHandle.roundedRect sets scale(2, 2), so keep root unscaled or compute exact world pos!
        const [r0, t0, m0] = await probe('scene-hdr', [[-6, -7], [0, -7], [8.4, -7]]);
        // Move root to (2, -7) -> turret world x = 2 + 2*3 = 8, muzzle world x = 8 + 1.4*3 = 12.2
        inst!.moveTo(2, -7);
        await frames(4);
        const [r1, t1, oldR] = await probe('scene-hdr', [[2, -7], [8, -7], [-6, -7]]);
        inst!.destroyAll();
        await frames(4);
        const [gone] = await probe('scene-hdr', [[2, -7]]);

        const ok = dmgOk
          && roleOk
          && isRed(r0)
          && isBlue(t0)
          && isGreen(m0)
          && isRed(r1)
          && isBlue(t1)
          && isClear(oldR)
          && isClear(gone);
        return {
          ok,
          detail: `spawn[r=${fmt(r0)}, t=${fmt(t0)}, m=${fmt(m0)}] move[r=${fmt(r1)}, t=${fmt(t1)}, old=${fmt(oldR)}] destroy=${fmt(gone)} data=${dmgOk}/${roleOk}`,
        };
      });
    } catch (err) {
      reporter.check(name, false, err instanceof Error ? err.message : String(err));
    } finally {
      try { if (inst?.root.alive) inst.destroyAll(); } catch { /* ignore */ }
      engine.prefabs.unregister('c12-tank');
      engine.prefabs.unregister('c12-turret');
      engine.prefabs.unregister('c12-muzzle');
    }
  }

  // ── 11. C12: SceneManager lifecycle, additive, fade & JSON round-trip ───
  {
    const name = 'C12: SceneManager lifecycle, additive scene, fade transition & JSON round-trip';
    const restored: EntityHandle[] = [];
    try {
      engine.scenes.register('c12-scene-a', {
        setup(ctx) {
          ctx.spawn({ mode: '2d' }).position(-6, -7).scale(1.8, 1.8).tint(1, 0, 0, 1);
        },
      });
      engine.scenes.register('c12-scene-b', {
        setup(ctx) {
          ctx.spawn({ mode: '2d' }).position(6, -7).scale(1.8, 1.8).tint(0, 0, 1, 1);
        },
      });
      engine.scenes.register('c12-hud', {
        setup(ctx) {
          ctx.spawn({ mode: '2d' }).position(0, -7).scale(1.8, 1.8).tint(1, 1, 0, 1);
        },
      });

      await engine.scenes.load('c12-scene-a');
      await engine.scenes.pushAdditive('c12-hud', { pauseUnderlying: true });
      const pausedOk = engine.scenes.getState('c12-scene-a') === 'paused';
      await frames(4);

      const savedJson = engine.scenes.save('c12-scene-a');

      await pixelCheck(reporter, name, engine, async (probe) => {
        const [aBefore, hudBefore] = await probe('scene-hdr', [[-6, -7], [0, -7]]);
        await engine.scenes.unloadAdditive('c12-hud');
        const resumedOk = engine.scenes.getState('c12-scene-a') === 'active';

        await engine.scenes.transitionTo(
          'c12-scene-b',
          createFadeTransition({ durationMs: 30, steps: 2, color: [0, 0, 0] }),
        );
        await frames(4);
        const [aAfter, hudAfter, bAfter] = await probe('scene-hdr', [[-6, -7], [0, -7], [6, -7]]);

        const spawned = await engine.scenes.loadFromJson(savedJson);
        for (const h of spawned) {
          restored.push(h);
          trackedEntities.push(h);
        }
        await frames(4);
        const [aRestored] = await probe('scene-hdr', [[-6, -7]]);

        const ok = pausedOk
          && resumedOk
          && isRed(aBefore)
          && isYellow(hudBefore)
          && isClear(aAfter)
          && isClear(hudAfter)
          && isBlue(bAfter)
          && isRed(aRestored);
        return {
          ok,
          detail: `add[a=${fmt(aBefore)}, hud=${fmt(hudBefore)}] trans[a=${fmt(aAfter)}, b=${fmt(bAfter)}] json[a=${fmt(aRestored)}] pause=${pausedOk}/${resumedOk}`,
        };
      });
    } catch (err) {
      reporter.check(name, false, err instanceof Error ? err.message : String(err));
    } finally {
      for (const h of restored) {
        try { if (h.alive) h.destroy(); } catch { /* ignore */ }
      }
      await engine.scenes.unloadAdditive('c12-hud');
      await engine.scenes.unload('c12-scene-b');
      await engine.scenes.unload('c12-scene-a');
      engine.scenes.unregister('c12-scene-a');
      engine.scenes.unregister('c12-scene-b');
      engine.scenes.unregister('c12-hud');
    }
  }

  // ── 12. C12: Unified AssetManager manifest, bundles, progress & RefCount ─
  {
    const name = 'C12: Unified AssetManager manifest, bundles, progress & Abort/RefCount';
    let sprite: EntityHandle | null = null;
    try {
      const cyanUrl = makeCyanPngDataUrl();
      if (!cyanUrl) {
        reporter.skip(name, '2D canvas unavailable for synthetic PNG');
        return;
      }
      const cfgUrl = `data:application/json,${encodeURIComponent(JSON.stringify({ speed: 42 }))}`;
      const extraUrl = `data:application/json,${encodeURIComponent(JSON.stringify({ bonus: true }))}`;
      const prefabUrl = `data:application/json,${encodeURIComponent(JSON.stringify({ root: { scale: 2 } }))}`;

      engine.assets.init({
        bundles: [
          {
            name: 'c12-b1',
            assets: [
              { key: 'c12CyanTex', kind: 'texture', src: cyanUrl },
              { key: 'c12Cfg', kind: 'json', src: cfgUrl },
              { key: 'c12Badge', kind: 'prefab', src: prefabUrl, prefabName: 'c12-badge-prefab' },
            ],
          },
          {
            name: 'c12-b2',
            assets: [
              { key: 'c12CyanTex', kind: 'texture', src: cyanUrl },
              { key: 'c12Extra', kind: 'json', src: extraUrl },
            ],
          },
          {
            name: 'c12-abort',
            assets: [{ key: 'c12AbortCfg', kind: 'json', src: cfgUrl }],
          },
        ],
      });

      const progress: AssetProgressEvent[] = [];
      await engine.assets.loadBundle('c12-b1', { onProgress: (ev) => progress.push(ev) });

      let monotonic = progress.length >= 3;
      for (let i = 1; i < progress.length; i++) {
        if (progress[i].ratio < progress[i - 1].ratio) monotonic = false;
      }
      const lastEv = progress[progress.length - 1];
      const progressOk = monotonic && lastEv?.loaded === 3 && lastEv?.total === 3 && lastEv?.ratio === 1;

      const tex = engine.assets.get<TextureHandle>('c12CyanTex')!;
      const cfg = engine.assets.get<{ speed: number }>('c12Cfg');
      const prefabOk = engine.prefabs.has('c12-badge-prefab');

      sprite = engine.spawn({ mode: '2d' }).position(-4, -7).scale(2, 2).texture(tex);
      trackedEntities.push(sprite);
      await frames(6);

      // AbortController check
      const ac = new AbortController();
      ac.abort();
      let aborted = false;
      try {
        await engine.assets.loadBundle('c12-abort', { signal: ac.signal });
      } catch (err) {
        aborted = (err as Error)?.name === 'AbortError';
      }

      // Ref-counting across shared bundle
      await engine.assets.loadBundle('c12-b2');
      engine.assets.unloadBundle('c12-b1');
      const retainedAfterB1 = engine.assets.has('c12CyanTex');
      await pixelCheck(reporter, name, engine, async (probe) => {
        const [px] = await probe('scene-hdr', [[-4, -7]]);
        if (sprite?.alive) sprite.destroy();
        engine.assets.unloadBundle('c12-b2');
        const freedAfterB2 = !engine.assets.has('c12CyanTex');

        const ok = progressOk
          && cfg?.speed === 42
          && prefabOk
          && aborted
          && retainedAfterB1
          && freedAfterB2
          && isCyan(px);
        return {
          ok,
          detail: `px=${fmt(px)} prog=${progressOk}(${progress.length}) abort=${aborted} ref=${retainedAfterB1}/${freedAfterB2} prefab=${prefabOk}`,
        };
      });
    } catch (err) {
      reporter.check(name, false, err instanceof Error ? err.message : String(err));
    } finally {
      try { if (sprite?.alive) sprite.destroy(); } catch { /* ignore */ }
      try { engine.assets.unloadBundle('c12-b1'); } catch { /* ignore */ }
      try { engine.assets.unloadBundle('c12-b2'); } catch { /* ignore */ }
      try { engine.prefabs.unregister('c12-badge-prefab'); } catch { /* ignore */ }
    }
  }
}

export function teardownC12Checks(_engine: Hyperion): void {
  for (const h of trackedEntities) {
    try { if (h.alive) h.destroy(); } catch { /* ignore */ }
  }
  trackedEntities.length = 0;
}
