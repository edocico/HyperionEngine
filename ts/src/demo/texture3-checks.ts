import type { Hyperion } from '../hyperion';
import type { EntityHandle } from '../entity-handle';
import type { TextureHandle } from '../types';
import type { TestReporter } from './types';
import { SCENE_CLEAR_LINEAR } from '../color';
import { encodePng, pngDataUrl } from './lighting-sprite';
import { makeQuadrantPng } from './sprite-checks';
import { fmt, fitView, frames, gpuErrorWitness, near, pixelCheck, reportTextureLoadFailure, type Rgba } from './probe-checks';

const BACKGROUND = SCENE_CLEAR_LINEAR;

function solidRgbaBytes(w: number, h: number, r: number, g: number, b: number, a: number): Uint8Array {
  const px = new Uint8Array(w * h * 4);
  for (let i = 0; i < px.length; i += 4) {
    px[i] = r;
    px[i + 1] = g;
    px[i + 2] = b;
    px[i + 3] = a;
  }
  return px;
}

function makeLargeQuadrantPng(w: number, h: number): string {
  const px = new Uint8Array(w * h * 4);
  const hw = w >>> 1;
  const hh = h >>> 1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const right = x >= hw;
      const bottom = y >= hh;
      let r = 255;
      let g = 255;
      let b = 0;
      if (!right && !bottom) { r = 255; g = 0; b = 0; }
      else if (right && !bottom) { r = 0; g = 255; b = 0; }
      else if (!right && bottom) { r = 0; g = 0; b = 255; }
      const off = (y * w + x) * 4;
      px[off] = r;
      px[off + 1] = g;
      px[off + 2] = b;
      px[off + 3] = 255;
    }
  }
  return pngDataUrl(encodePng(w, h, px));
}

export async function runTexture3Checks(
  engine: Hyperion,
  reporter: TestReporter,
  restoreView: () => void,
): Promise<void> {
  const witness = gpuErrorWitness(engine);
  const trackedEntities: EntityHandle[] = [];
  const trackedHandles: TextureHandle[] = [];

  const trackEntity = (e: EntityHandle): EntityHandle => {
    trackedEntities.push(e);
    return e;
  };
  const trackTex = (h: TextureHandle): TextureHandle => {
    trackedHandles.push(h);
    return h;
  };
  const releaseAllTracked = () => {
    while (trackedEntities.length > 0) {
      const e = trackedEntities.pop()!;
      if (e.alive) e.destroy();
    }
    while (trackedHandles.length > 0) {
      engine.unloadTexture(trackedHandles.pop()!);
    }
  };

  const cx = 14;
  const cy = 22;
  fitView(engine, cx, cy, 8);

  try {
    // ── 1. sRGB/linear 50% alpha blend ─────────────────────────────────────
    {
      const bgBlack = trackEntity(
        engine.spawn({ mode: '2d' }).position(cx, cy).scale(6, 6).depth(2).tint(0, 0, 0, 1),
      );
      const halfWhite = trackEntity(
        engine.spawn({ mode: '2d' }).position(cx, cy).scale(4, 4).depth(1).transparent().alpha(0.5).tint(1, 1, 1, 1),
      );
      await frames(4);
      await pixelCheck(reporter, 'C3: sRGB/linear 50% blend', engine, async (probe) => {
        const [hdr] = await probe('scene-hdr', [[cx, cy]]);
        const [swap] = await probe('swapchain', [[cx, cy]]);
        // Linear 50% blend over black -> ~0.50 in HDR, ~0.735 in swapchain sRGB (not naive ~0.50)
        const hdrOk = near(hdr[0], 0.5, 0.06) && near(hdr[1], 0.5, 0.06);
        const swapOk = swap[0] > 0.65 && swap[0] < 0.82;
        return {
          ok: hdrOk && swapOk,
          detail: `hdr=${fmt(hdr.slice(0, 3))}, swap=${fmt(swap.slice(0, 3))} (expected hdr~0.50, swap~0.735)`,
        };
      });
      bgBlack.destroy();
      halfWhite.destroy();
      await frames(2);
    }

    // ── 2. Premultiplied alpha (no dark halo) ──────────────────────────────
    {
      trackEntity(
        engine.spawn({ mode: '2d' }).position(cx, cy).scale(6, 6).depth(2).tint(1, 1, 1, 1),
      );
      const dynTex = trackTex(await engine.createDynamicTexture(4, 4, { colorSpace: 'srgb', filter: 'nearest' }));
      engine.updateTexture(dynTex, solidRgbaBytes(4, 4, 255, 0, 0, 128));
      trackEntity(
        engine.spawn({ mode: '2d' }).position(cx, cy).scale(4, 4).depth(1).transparent().texture(dynTex),
      );
      await frames(4);
      await pixelCheck(reporter, 'C3: premultiplied alpha (no dark halo)', engine, async (probe) => {
        const [px] = await probe('scene-hdr', [[cx, cy]]);
        // Premultiplied straight (1,0,0) * a + white * (1-a) => (1.0, 0.5, 0.5)
        const ok = px[0] > 0.90 && px[1] > 0.40 && px[1] < 0.62 && px[2] > 0.40 && px[2] < 0.62;
        return { ok, detail: `hdr=${fmt(px.slice(0, 3))} (expected ~(1.0, 0.5, 0.5))` };
      });
      releaseAllTracked();
      await frames(2);
    }

    // ── 3. >512px auto-standalone lane (Tier 4) ────────────────────────────
    try {
      const hLarge = trackTex(await engine.loadTexture(makeLargeQuadrantPng(1024, 512)));
      const info = engine.getTextureInfo(hLarge);
      const q = trackEntity(engine.spawn({ mode: '2d' }).position(cx, cy).scale(8, 4).texture(hLarge));
      await frames(4);
      await pixelCheck(reporter, 'C3: >512px auto-standalone lane', engine, async (probe) => {
        const [tl, tr, bl, br] = await probe('scene-hdr', [
          [cx - 2, cy + 1],
          [cx + 2, cy + 1],
          [cx - 2, cy - 1],
          [cx + 2, cy - 1],
        ]);
        const tierOk = info?.tier === 4 && info.width === 1024 && info.height === 512;
        const vramOk = engine.memoryStats.gpuTextureBytes >= 1024 * 512 * 4;
        const colorsOk =
          tl[0] > 0.85 && tl[1] < 0.1
          && tr[1] > 0.85 && tr[0] < 0.1
          && bl[2] > 0.85 && bl[0] < 0.1
          && br[0] > 0.85 && br[1] > 0.85 && br[2] < 0.1;
        return {
          ok: Boolean(tierOk && vramOk && colorsOk),
          detail: `tier=${info?.tier}, size=${info?.width}x${info?.height}, vram=${engine.memoryStats.gpuTextureBytes}, TL=${fmt(tl.slice(0, 3))}, BR=${fmt(br.slice(0, 3))}`,
        };
      });
      q.destroy();
      releaseAllTracked();
      await frames(2);
    } catch (err) {
      reportTextureLoadFailure(reporter, 'C3: >512px auto-standalone lane', '1024x512 PNG', err);
    }

    // ── 4. Wrap repeat UV tiling ───────────────────────────────────────────
    try {
      const hRepeat = trackTex(
        await engine.loadTexture(makeQuadrantPng(), { addressModeU: 'repeat', addressModeV: 'repeat', filter: 'nearest' }),
      );
      const q = trackEntity(
        engine.spawn({ mode: '2d' }).position(cx, cy).scale(4, 4).texture(hRepeat).uvRect(0, 0, 2, 2),
      );
      await frames(4);
      await pixelCheck(reporter, 'C3: wrap repeat UV tiling', engine, async (probe) => {
        const [t0TL, t1TL, t0TR, t1TR] = await probe('scene-hdr', [
          [cx - 1.5, cy + 1.5],
          [cx + 0.5, cy + 1.5],
          [cx - 0.5, cy + 1.5],
          [cx + 1.5, cy + 1.5],
        ]);
        const isRed = (c: Rgba) => c[0] > 0.85 && c[1] < 0.1 && c[2] < 0.1;
        const isGreen = (c: Rgba) => c[1] > 0.85 && c[0] < 0.1 && c[2] < 0.1;
        const ok = isRed(t0TL) && isRed(t1TL) && isGreen(t0TR) && isGreen(t1TR);
        return {
          ok,
          detail: `tile0TL=${fmt(t0TL.slice(0, 3))}, tile1TL=${fmt(t1TL.slice(0, 3))}, tile0TR=${fmt(t0TR.slice(0, 3))}, tile1TR=${fmt(t1TR.slice(0, 3))}`,
        };
      });
      q.destroy();
      releaseAllTracked();
      await frames(2);
    } catch (err) {
      reportTextureLoadFailure(reporter, 'C3: wrap repeat UV tiling', 'quadrant PNG', err);
    }

    // ── 5. Dynamic texture live GPU update ─────────────────────────────────
    {
      const hDyn = trackTex(await engine.createDynamicTexture(4, 4, { colorSpace: 'srgb', filter: 'nearest' }));
      engine.updateTexture(hDyn, solidRgbaBytes(4, 4, 255, 0, 0, 255));
      const q = trackEntity(engine.spawn({ mode: '2d' }).position(cx, cy).scale(4, 4).texture(hDyn));
      await frames(4);
      let firstRed = false;
      await pixelCheck(reporter, 'C3: dynamic texture live update', engine, async (probe) => {
        const [p1] = await probe('scene-hdr', [[cx, cy]]);
        firstRed = p1[0] > 0.85 && p1[1] < 0.1 && p1[2] < 0.1;
        engine.updateTexture(hDyn, solidRgbaBytes(4, 4, 0, 255, 255, 255));
        await frames(4);
        const [p2] = await probe('scene-hdr', [[cx, cy]]);
        const thenCyan = p2[0] < 0.1 && p2[1] > 0.85 && p2[2] > 0.85;
        return {
          ok: firstRed && thenCyan,
          detail: `before=${fmt(p1.slice(0, 3))}, after=${fmt(p2.slice(0, 3))}`,
        };
      });
      q.destroy();
      releaseAllTracked();
      await frames(2);
    }

    // ── 6. Real KTX2 multi-mip on GPU (UASTC + RGBA8) ──────────────────────
    try {
      const hUastc = trackTex(await engine.loadTexture('/textures/c3-quadrant-uastc.ktx2', { filter: 'nearest' }));
      const hRgba = trackTex(await engine.loadTexture('/textures/c3-quadrant-rgba8-srgb.ktx2', { filter: 'nearest' }));
      const q1 = trackEntity(engine.spawn({ mode: '2d' }).position(cx - 2.5, cy).scale(4, 4).texture(hUastc));
      const q2 = trackEntity(engine.spawn({ mode: '2d' }).position(cx + 2.5, cy).scale(4, 4).texture(hRgba));
      await frames(4);
      await pixelCheck(reporter, 'C3: real KTX2 on GPU (UASTC + RGBA8)', engine, async (probe) => {
        const [uTL, uTR, uBL, uBR, rTL, rBR] = await probe('scene-hdr', [
          [cx - 3.5, cy + 1],
          [cx - 1.5, cy + 1],
          [cx - 3.5, cy - 1],
          [cx - 1.5, cy - 1],
          [cx + 1.5, cy + 1],
          [cx + 3.5, cy - 1],
        ]);
        const isRed = (c: Rgba) => c[0] > 0.8 && c[1] < 0.2 && c[2] < 0.2;
        const isGreen = (c: Rgba) => c[1] > 0.8 && c[0] < 0.2 && c[2] < 0.2;
        const isBlue = (c: Rgba) => c[2] > 0.8 && c[0] < 0.2 && c[1] < 0.2;
        const isYellow = (c: Rgba) => c[0] > 0.8 && c[1] > 0.8 && c[2] < 0.2;
        const uInfo = engine.getTextureInfo(hUastc);
        const ok =
          isRed(uTL) && isGreen(uTR) && isBlue(uBL) && isYellow(uBR)
          && isRed(rTL) && isYellow(rBR)
          && (uInfo?.mipCount ?? 0) >= 4;
        return {
          ok,
          detail: `uastcMips=${uInfo?.mipCount}, TL=${fmt(uTL.slice(0, 3))}, TR=${fmt(uTR.slice(0, 3))}, BL=${fmt(uBL.slice(0, 3))}, BR=${fmt(uBR.slice(0, 3))}`,
        };
      });
      q1.destroy();
      q2.destroy();
      releaseAllTracked();
      await frames(2);
    } catch (err) {
      reportTextureLoadFailure(reporter, 'C3: real KTX2 on GPU (UASTC + RGBA8)', 'c3-quadrant KTX2', err);
    }

    // ── 7. VRAM defragmentation + stale generation guard ───────────────────
    try {
      const solidPng = (r: number, g: number, b: number) =>
        pngDataUrl(encodePng(32, 32, solidRgbaBytes(32, 32, r, g, b, 255)));

      const redPng = solidPng(255, 0, 0);
      const greenPng = solidPng(0, 255, 0);
      const growthBucket = (n: number) => [16, 32, 64, 128, 256].find((s) => s >= n) ?? 256;
      const t0Before = engine.debug?.textureTiers()?.tiers[0];
      const baseUsed = t0Before ? Math.max(t0Before.layers, t0Before.overflowLayers) : 0;
      const numGreen = 2;
      const survTarget = growthBucket(baseUsed + numGreen + 1);
      const numRed = Math.max(15, survTarget - baseUsed + 2);
      const runTag = Math.random().toString(36).slice(2, 8);

      const batchHandles: TextureHandle[] = [];
      try {
        for (let i = 0; i < numRed; i++) {
          batchHandles.push(await engine.loadTexture(`${redPng}#c3defrag-${runTag}-${i}`, 0));
        }
        for (let i = 0; i < numGreen; i++) {
          batchHandles.push(await engine.loadTexture(`${greenPng}#c3defrag-${runTag}-g-${i}`, 0));
        }
        const t0Peak = engine.debug?.textureTiers()?.tiers[0];
        const peakAlloc = t0Peak ? Math.max(t0Peak.allocated, t0Peak.overflowAllocated) : 0;
        const staleHandle = batchHandles[0];
        const survivorHandle = batchHandles[numRed];
        for (let i = 0; i < numRed; i++) {
          engine.unloadTexture(batchHandles[i]);
        }
        engine.compact({ textures: true });

        const survivorQuad = trackEntity(engine.spawn({ mode: '2d' }).position(cx - 2.5, cy).scale(3, 3).texture(survivorHandle));
        const staleQuad = trackEntity(engine.spawn({ mode: '2d' }).position(cx + 2.5, cy).scale(3, 3).transparent().texture(staleHandle));
        await frames(4);
        await pixelCheck(reporter, 'C3: VRAM defrag + stale handle guard', engine, async (probe) => {
          const [survPx, stalePx] = await probe('scene-hdr', [[cx - 2.5, cy], [cx + 2.5, cy]]);
          const tier0 = engine.debug?.textureTiers()?.tiers[0];
          const afterAlloc = tier0 ? Math.max(tier0.allocated, tier0.overflowAllocated) : 0;
          const compacted = tier0 ? afterAlloc < peakAlloc && afterAlloc <= survTarget : true;
          const survOk = survPx[1] > 0.85 && survPx[0] < 0.1 && survPx[2] < 0.1;
          const staleOk = near(stalePx[0], BACKGROUND, 0.08) && near(stalePx[1], BACKGROUND, 0.08);
          const errorsOk = (witness?.count ?? 0) === 0;
          return {
            ok: compacted && survOk && staleOk && errorsOk,
            detail: `alloc=${afterAlloc}/${peakAlloc} (target<=${survTarget}), surv=${fmt(survPx.slice(0, 3))}, stale=${fmt(stalePx.slice(0, 3))}, gpuErr=${witness?.count ?? 0}`,
          };
        });
        survivorQuad.destroy();
        staleQuad.destroy();
      } finally {
        for (let i = numRed; i < batchHandles.length; i++) {
          engine.unloadTexture(batchHandles[i]);
        }
        engine.compact({ textures: true });
      }
    } catch (err) {
      reportTextureLoadFailure(reporter, 'C3: VRAM defrag + stale handle guard', 'defrag PNGs', err);
    }
  } finally {
    releaseAllTracked();
    witness?.stop();
    await frames(2);
    restoreView();
  }
}
