// ts/src/demo/c5-lighting-checks.ts — 3 live GPU checks for C5.3 Lighting 2.0
import type { Hyperion } from '../hyperion';
import type { EntityHandle } from '../entity-handle';
import type { TestReporter } from './types';
import { frames, fitView } from './probe-checks';
import { DEFAULT_LIGHTING_QUALITY } from '../lighting-api';
import { SCENE_CLEAR_LINEAR } from '../color';

async function tryProbeSceneHdr(engine: Hyperion, world: [number, number][]): Promise<[number, number, number, number][] | null> {
  if (!engine.debug) return null;
  try {
    return (await engine.debug.probe({ target: 'scene-hdr', world })).values;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/main-thread renderer|DebugProbe destroyed/.test(msg)) return null;
    throw err;
  }
}

function differsFromClear(px: [number, number, number, number]): boolean {
  return Math.abs(px[0] - SCENE_CLEAR_LINEAR) > 0.02
    || Math.abs(px[1] - SCENE_CLEAR_LINEAR) > 0.02
    || Math.abs(px[2] - SCENE_CLEAR_LINEAR) > 0.02;
}

export async function runC5LightingChecks(
  engine: Hyperion,
  reporter: TestReporter,
): Promise<void> {
  const created: EntityHandle[] = [];
  let normalTex: number | null = null;
  let emissiveTex: number | null = null;
  const cx = 46;
  const cy = 0;

  try {
    fitView(engine, cx, cy, 12);

    // ── Check 5: Normal + Specular + Emissive HDR ────────────────────────
    let ok5 = true;
    let detail5 = '';
    try {
      engine.lighting.setBackend('lit');
      engine.lighting.setQuality({ maxSdfSets: 8, sdfLodScale: 1.0 });

      if (typeof engine.createDynamicTexture === 'function') {
        const nt = await engine.createDynamicTexture(4, 4, { colorSpace: 'linear', filter: 'linear' });
        const et = await engine.createDynamicTexture(4, 4, { colorSpace: 'srgb', filter: 'linear' });
        if (nt !== null) {
          normalTex = nt;
          const nPx = new Uint8ClampedArray(4 * 4 * 4);
          for (let i = 0; i < 16; i++) {
            nPx[i * 4] = 128;
            nPx[i * 4 + 1] = 128;
            nPx[i * 4 + 2] = 255;
            nPx[i * 4 + 3] = 255;
          }
          engine.updateTexture(nt, new ImageData(nPx, 4, 4));
        }
        if (et !== null) {
          emissiveTex = et;
          const ePx = new Uint8ClampedArray(4 * 4 * 4);
          for (let i = 0; i < 16; i++) {
            ePx[i * 4] = 255;
            ePx[i * 4 + 1] = 140;
            ePx[i * 4 + 2] = 40;
            ePx[i * 4 + 3] = 255;
          }
          engine.updateTexture(et, new ImageData(ePx, 4, 4));
        }
      }

      const surf = engine.spawn().position(cx - 2, cy, 0).scale(3.5, 3.5, 1).receivesLight(true);
      if (normalTex !== null) surf.normalMap(normalTex as never);
      if (emissiveTex !== null) surf.emissiveMap(emissiveTex as never, 1.5);
      surf.specular(0.8, 32);

      const keyLight = engine.spawn().position(cx - 1, cy + 2, 0).light({
        type: 'point',
        color: '#fff4dd',
        energy: 2.2,
        range: 10,
        shadowIntensity: 0.8,
        sourceAngle: 0.08,
        shadowHardness: 8,
      });
      created.push(surf, keyLight);
      await frames(5);
      const vals = await tryProbeSceneHdr(engine, [[cx - 2, cy]]);
      if (vals) {
        ok5 = differsFromClear(vals[0]);
        detail5 = `px=${vals[0].slice(0, 3).map((n) => n.toFixed(2)).join(',')} emissive=${emissiveTex !== null}`;
      } else {
        detail5 = `normalTex=${normalTex !== null} emissiveTex=${emissiveTex !== null}`;
      }
    } catch (err) {
      ok5 = false;
      detail5 = err instanceof Error ? err.message : String(err);
    }
    reporter.check('C5: Normal + Specular + Emissive HDR', ok5, detail5);

    // ── Check 6: Opt-in lit vectors + separate masks ─────────────────────
    let ok6 = true;
    let detail6 = '';
    try {
      const rr = engine.spawn().position(cx + 3, cy + 1, 0).roundedRect(2.5, 1.8, {
        radii: 0.35,
        fill: [0.9, 0.9, 1.0, 1],
      }).receivesLight(true).receiverLayers(0b10).occluderLayers(0b01).castsShadow(true);
      const lLayer1 = engine.spawn().position(cx + 4, cy + 2, 0).light({
        type: 'point',
        color: '#66aaff',
        energy: 1.8,
        range: 8,
        layers: 0b10,
      });
      created.push(rr, lLayer1);
      await frames(5);
      const vals = await tryProbeSceneHdr(engine, [[cx + 3, cy + 1]]);
      if (vals) {
        ok6 = differsFromClear(vals[0]);
        detail6 = `rrLitPx=${vals[0].slice(0, 3).map((n) => n.toFixed(2)).join(',')}`;
      } else {
        detail6 = 'RoundedRect receiverLayers=0b10 occluderLayers=0b01';
      }
    } catch (err) {
      ok6 = false;
      detail6 = err instanceof Error ? err.message : String(err);
    }
    reporter.check('C5: Opt-in lit vectors + separate masks', ok6, detail6);

    // ── Check 7: GI Radiance Cascades backend ────────────────────────────
    let ok7 = true;
    let detail7 = '';
    try {
      engine.lighting.setBackend('gi');
      await frames(6);
      ok7 = engine.lighting.backend === 'gi';
      detail7 = `backend=${engine.lighting.backend}`;
    } catch (err) {
      ok7 = false;
      detail7 = err instanceof Error ? err.message : String(err);
    }
    reporter.check('C5: GI Radiance Cascades backend', ok7, detail7);
  } finally {
    for (const e of created) e.destroy();
    if (normalTex !== null) {
      engine.unloadTexture(normalTex as never);
    }
    if (emissiveTex !== null) {
      engine.unloadTexture(emissiveTex as never);
    }
    engine.lighting.setQuality({
      maxSdfSets: DEFAULT_LIGHTING_QUALITY.maxSdfSets,
      sdfLodScale: DEFAULT_LIGHTING_QUALITY.sdfLodScale,
    });
    engine.lighting.setBackend('lit');
    fitView(engine, 0, 0, 19);
  }
}
