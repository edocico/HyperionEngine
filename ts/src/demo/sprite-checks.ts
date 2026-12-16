import type { Hyperion } from '../hyperion';
import type { EntityHandle } from '../entity-handle';
import type { TextureHandle } from '../types';
import type { TestReporter } from './types';
import { SCENE_CLEAR_LINEAR, srgbToLinear } from '../color';
import { encodePng, fillerUrl, pngDataUrl } from './lighting-sprite';
import { canvasExtent, fmt, fitView, frames, gpuErrorWitness, near, pixelCheck, reportTextureLoadFailure, type Rgba } from './probe-checks';

const SPRITE_SUB_CENTER: [number, number] = [0, 120];
const BACKGROUND = SCENE_CLEAR_LINEAR;
const TOL = 0.05;

export function makeQuadrantPng(): string {
  const w = 64;
  const h = 64;
  const px = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const right = x >= 32;
      const bottom = y >= 32;
      let rgba: [number, number, number, number];
      if (!right && !bottom) rgba = [255, 0, 0, 255];      // TL: Red
      else if (right && !bottom) rgba = [0, 255, 0, 255];  // TR: Green
      else if (!right && bottom) rgba = [0, 0, 255, 255];  // BL: Blue
      else rgba = [255, 255, 0, 255];                      // BR: Yellow
      px.set(rgba, (y * w + x) * 4);
    }
  }
  return pngDataUrl(encodePng(w, h, px));
}

export function makeSplitBwPng(): string {
  const w = 64;
  const h = 64;
  const px = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const v = x < 32 ? 0 : 255;
      px.set([v, v, v, 255], (y * w + x) * 4);
    }
  }
  return pngDataUrl(encodePng(w, h, px));
}

export function makeNonSquarePng(): string {
  const w = 64;
  const h = 32;
  const px = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const rgba: [number, number, number, number] = x < 32 ? [0, 255, 255, 255] : [255, 0, 255, 255];
      px.set(rgba, (y * w + x) * 4);
    }
  }
  return pngDataUrl(encodePng(w, h, px));
}

export function makeCheckerboardPng(): string {
  const w = 64;
  const h = 64;
  const px = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const c = ((x ^ y) & 1) === 0 ? 255 : 0;
      px.set([c, c, c, 255], (y * w + x) * 4);
    }
  }
  return pngDataUrl(encodePng(w, h, px));
}

export function makeWhitePng(): string {
  const w = 16;
  const h = 16;
  const px = new Uint8Array(w * h * 4);
  px.fill(255);
  return pngDataUrl(encodePng(w, h, px));
}

export function subRectVerdict(tlCenter: Rgba, tlEdge: Rgba, brCenter: Rgba, flipCenter: Rgba): { ok: boolean; detail: string } {
  const isRed = (p: Rgba) => p[0] > 0.85 && p[1] < 0.1 && p[2] < 0.1;
  const isYellow = (p: Rgba) => p[0] > 0.85 && p[1] > 0.85 && p[2] < 0.1;
  const ok = isRed(tlCenter) && isRed(tlEdge) && isYellow(brCenter) && isRed(flipCenter);
  return {
    ok,
    detail: `TL(${fmt(tlCenter.slice(0, 3))}) edge(${fmt(tlEdge.slice(0, 3))}), BR(${fmt(brCenter.slice(0, 3))}), flip(${fmt(flipCenter.slice(0, 3))})`,
  };
}

export async function runSpriteChecks(
  engine: Hyperion,
  reporter: TestReporter,
  restoreView: () => void,
): Promise<void> {
  const [cx, cy] = SPRITE_SUB_CENTER;
  const spawnList: EntityHandle[] = [];
  const loadedHandles: TextureHandle[] = [];
  const track = (h: EntityHandle): EntityHandle => {
    spawnList.push(h);
    return h;
  };
  const trackTex = (h: TextureHandle): TextureHandle => {
    loadedHandles.push(h);
    return h;
  };

  fitView(engine, cx, cy, 12);
  const witness = gpuErrorWitness(engine, 'sprite-checks-witness');

  try {
    // ── 1. Quad UV sub-rect & non-bleed ─────────────────────────────────
    let atlas: TextureHandle | null = null;
    try {
      atlas = trackTex(await engine.loadTexture(makeQuadrantPng(), { tier: 0, filter: 'linear' }));
    } catch (err) {
      reportTextureLoadFailure(reporter, 'Quad UV sub-rect (sprite sheet + no bleed)', 'quadrant PNG', err);
    }
    if (atlas !== null) {
      const tl = track(engine.spawn({ mode: '2d' }).position(cx - 5, cy).scale(2, 2).texture(atlas).uvRect(0, 0, 0.5, 0.5));
      const br = track(engine.spawn({ mode: '2d' }).position(cx, cy).scale(2, 2).texture(atlas).uvRect(0.5, 0.5, 1, 1));
      const fl = track(engine.spawn({ mode: '2d' }).position(cx + 5, cy).scale(2, 2).texture(atlas).uvRect(0.5, 0, 0, 0.5));
      await frames(4);
      await pixelCheck(reporter, 'Quad UV sub-rect (sprite sheet + no bleed)', engine, async (probe) => {
        const [tlC, tlEdge, brC, flC] = await probe('scene-hdr', [
          [cx - 5, cy],
          [cx - 5 + 0.92, cy - 0.92],
          [cx, cy],
          [cx + 5, cy],
        ]);
        return subRectVerdict(tlC, tlEdge, brC, flC);
      });
      tl.destroy();
      br.destroy();
      fl.destroy();
    }

    // ── 2. Nearest vs linear sampler + non-square preserveAspect ─────────
    let splitNearest: TextureHandle | null = null;
    let splitLinear: TextureHandle | null = null;
    let rectTex: TextureHandle | null = null;
    try {
      const splitUrl = makeSplitBwPng();
      splitNearest = trackTex(await engine.loadTexture(splitUrl, { tier: 0, filter: 'nearest' }));
      splitLinear = trackTex(await engine.loadTexture(splitUrl, { tier: 0, filter: 'linear' }));
      rectTex = trackTex(await engine.loadTexture(makeNonSquarePng(), { preserveAspect: true, filter: 'nearest' }));
    } catch (err) {
      reportTextureLoadFailure(reporter, 'Sampler nearest vs linear & non-square sub-rect', 'split/aspect PNG', err);
    }
    if (splitNearest !== null && splitLinear !== null && rectTex !== null) {
      const info = engine.getTextureInfo(rectTex);
      const qN = track(engine.spawn({ mode: '2d' }).position(cx - 4, cy).scale(6, 6).texture(splitNearest));
      const qL = track(engine.spawn({ mode: '2d' }).position(cx + 4, cy).scale(6, 6).texture(splitLinear));
      const qR = track(engine.spawn({ mode: '2d' }).position(cx, cy - 5).scale(4, 2).texture(rectTex));
      if (info) qR.uvRect(...info.uvRect);
      await frames(4);
      await pixelCheck(reporter, 'Sampler nearest vs linear & non-square sub-rect', engine, async (probe) => {
        // 6 world units spans 64 texels -> 1 texel = 6/64 = 0.09375 units.
        // 0.025 world units off center is ~0.27 texels from the u=0.5 black|white seam:
        // nearest keeps pure 0 / 1, linear blends to mid-gray.
        const [nLeft, nRight, lRight, rLeft, rRight] = await probe('scene-hdr', [
          [cx - 4 - 0.025, cy],
          [cx - 4 + 0.025, cy],
          [cx + 4 + 0.025, cy],
          [cx - 1, cy - 5],
          [cx + 1, cy - 5],
        ]);
        const nearestOk = nLeft[0] < 0.05 && nRight[0] > 0.95;
        const linearBlends = lRight[0] > 0.15 && lRight[0] < 0.9;
        const aspectInfoOk = info !== null && info.width === 64 && info.height === 32 &&
          near(info.uvRect[2], 1, 1e-4) && near(info.uvRect[3], 0.5, 1e-4);
        const aspectPixelsOk = rLeft[0] < 0.1 && rLeft[1] > 0.85 && rLeft[2] > 0.85 &&
          rRight[0] > 0.85 && rRight[1] < 0.1 && rRight[2] > 0.85;
        return {
          ok: nearestOk && linearBlends && aspectInfoOk && aspectPixelsOk,
          detail: `nearest(${nLeft[0].toFixed(2)}|${nRight[0].toFixed(2)}), linearR=${lRight[0].toFixed(2)}, aspect=${info?.width}x${info?.height} uv=${info?.uvRect.map((v) => v.toFixed(2)).join(',')}`,
        };
      });
      qN.destroy();
      qL.destroy();
      qR.destroy();
    }

    // ── 3. Quad tint & alpha (untextured, textured+alpha, explicit black) ─
    let whiteTex: TextureHandle | null = null;
    try {
      whiteTex = trackTex(await engine.loadTexture(makeWhitePng(), { tier: 0 }));
    } catch (err) {
      reportTextureLoadFailure(reporter, 'Quad tint & alpha (fade + black)', 'white PNG', err);
    }
    if (whiteTex !== null) {
      const qt = track(engine.spawn({ mode: '2d' }).position(cx - 5, cy).scale(3, 3).tint(0.8, 0.2, 0.4, 1));
      const qa = track(engine.spawn({ mode: '2d' }).position(cx, cy).scale(3, 3).texture(whiteTex).tint(0.5, 1, 0.5).alpha(0.5).transparent());
      const qb = track(engine.spawn({ mode: '2d' }).position(cx + 5, cy).scale(3, 3).tint(0, 0, 0, 1));
      await frames(4);
      await pixelCheck(reporter, 'Quad tint & alpha (fade + black)', engine, async (probe) => {
        const [pTint, pAlpha, pBlack] = await probe('scene-hdr', [[cx - 5, cy], [cx, cy], [cx + 5, cy]]);
        const tintOk =
          near(pTint[0], srgbToLinear(0.8), TOL)
          && near(pTint[1], srgbToLinear(0.2), TOL)
          && near(pTint[2], srgbToLinear(0.4), TOL);
        const wantAlphaR = BACKGROUND * 0.5 + srgbToLinear(0.5) * 0.5;
        const wantAlphaG = BACKGROUND * 0.5 + 1.0 * 0.5;
        const alphaOk = near(pAlpha[0], wantAlphaR, TOL) && near(pAlpha[1], wantAlphaG, TOL);
        const blackOk = pBlack[0] < 0.02 && pBlack[1] < 0.02 && pBlack[2] < 0.02;
        return {
          ok: tintOk && alphaOk && blackOk,
          detail: `tint(${fmt(pTint.slice(0, 3))}), alpha(${fmt(pAlpha.slice(0, 3))}), black(${fmt(pBlack.slice(0, 3))})`,
        };
      });
      qt.destroy();
      qa.destroy();
      qb.destroy();
    }

    // ── 4. Entity visibility (hide/show + picking) ──────────────────────
    const visQuad = track(engine.spawn({ mode: '2d' }).position(cx, cy).scale(4, 4));
    await frames(4);
    await pixelCheck(reporter, 'Entity visibility (hide/show + picking)', engine, async (probe) => {
      const canvas = document.querySelector('canvas');
      const [cw, ch] = canvas && canvas.clientWidth > 0 && canvas.clientHeight > 0
        ? [canvas.clientWidth, canvas.clientHeight]
        : canvasExtent(engine, canvas, 2);
      const px = cw * 0.5;
      const py = ch * 0.5;

      const [shown1] = await probe('scene-hdr', [[cx, cy]]);
      const pick1 = engine.picking.hitTest(px, py);

      visQuad.hide();
      await frames(4);
      const [hidden] = await probe('scene-hdr', [[cx, cy]]);
      const pickHidden = engine.picking.hitTest(px, py);

      visQuad.show();
      await frames(4);
      const [shown2] = await probe('scene-hdr', [[cx, cy]]);
      const pick2 = engine.picking.hitTest(px, py);

      const ok = shown1[0] > 0.9 && pick1 === visQuad.id &&
        near(hidden[0], BACKGROUND, 0.02) && pickHidden === null &&
        shown2[0] > 0.9 && pick2 === visQuad.id;
      return {
        ok,
        detail: `shown=${shown1[0].toFixed(2)} (pick ${pick1}), hidden=${hidden[0].toFixed(3)} (pick ${pickHidden}), reshown=${shown2[0].toFixed(2)} (pick ${pick2})`,
      };
    });
    visQuad.destroy();

    // ── 5. Gradient full RGB/RGBA stops ─────────────────────────────────
    const gRgb = track(engine.spawn({ mode: '2d' }).position(cx - 3, cy).scale(4, 4).gradient({
      type: 'linear',
      angle: 0,
      stops: [{ pos: 0, color: [0, 0, 1] }, { pos: 1, color: [0, 1, 0] }],
    }));
    const gRgba = track(engine.spawn({ mode: '2d' }).position(cx + 3, cy).scale(4, 4).transparent().gradient({
      type: 'linear',
      angle: 0,
      stops: [{ pos: 0, color: [1, 0, 0, 1] }, { pos: 1, color: [0, 1, 1, 0] }],
    }));
    await frames(4);
    await pixelCheck(reporter, 'Gradient full RGB/RGBA stops', engine, async (probe) => {
      const [leftRgb, rightRgb, leftRgba, rightRgba] = await probe('scene-hdr', [
        [cx - 3 - 1.6, cy],
        [cx - 3 + 1.6, cy],
        [cx + 3 - 1.6, cy],
        [cx + 3 + 1.6, cy],
      ]);
      const rgbOk = leftRgb[2] > 0.8 && leftRgb[1] < 0.2 && rightRgb[1] > 0.8 && rightRgb[2] < 0.2;
      const rgbaOk = leftRgba[0] > 0.8 && near(rightRgba[0], BACKGROUND, 0.08);
      return {
        ok: rgbOk && rgbaOk,
        detail: `rgb(${fmt(leftRgb.slice(0, 3))} -> ${fmt(rightRgb.slice(0, 3))}), rgba(${fmt(leftRgba.slice(0, 3))} -> ${fmt(rightRgba.slice(0, 3))})`,
      };
    });
    gRgb.destroy();
    gRgba.destroy();

    // ── 6. Texture unload, >256 cyclic freeList, compact & GPU mipmaps ───
    // Unload all earlier temp textures from tiers so cyclic count starts clean.
    while (loadedHandles.length > 0) {
      engine.unloadTexture(loadedHandles.pop()!);
    }
    engine.compact({ textures: true });
    const baseTiers = engine.debug?.textureTiers();
    const baseUsed = baseTiers ? baseTiers.tiers[0].layers + baseTiers.tiers[0].overflowLayers : 0;
    const baseAlloc = baseTiers ? Math.max(baseTiers.tiers[0].allocated, baseTiers.tiers[0].overflowAllocated) : 0;

    let cycleOk = true;
    let peakAlloc = 0;
    let peakUsed = 0;
    try {
      for (let i = 0; i < 260; i++) {
        const h = await engine.loadTexture(fillerUrl(4096 + i), 0);
        const tiers = engine.debug?.textureTiers();
        if (tiers) {
          peakAlloc = Math.max(peakAlloc, tiers.tiers[0].allocated, tiers.tiers[0].overflowAllocated);
          peakUsed = Math.max(peakUsed, tiers.tiers[0].layers + tiers.tiers[0].overflowLayers);
        }
        if (!engine.unloadTexture(h)) {
          cycleOk = false;
          break;
        }
      }
      engine.compact({ textures: true });
      const afterCompact = engine.debug?.textureTiers();
      const afterUsed = afterCompact ? afterCompact.tiers[0].layers + afterCompact.tiers[0].overflowLayers : -1;
      const afterAlloc = afterCompact ? Math.max(afterCompact.tiers[0].allocated, afterCompact.tiers[0].overflowAllocated) : -1;
      const compactOk = afterUsed === baseUsed && (baseUsed === 0 ? afterAlloc === 0 : afterAlloc <= baseAlloc);
      const allocOk = baseUsed === 0 ? peakAlloc <= 16 : peakUsed <= baseUsed + 1;

      const mipTex = await engine.loadTexture(makeCheckerboardPng(), { tier: 0, mipmaps: true });
      const mipInfo = engine.getTextureInfo(mipTex);
      // Small world size (~4 px) so bilinear LOD picks high mip averaging black+white -> ~0.5 gray.
      const mipQuad = track(engine.spawn({ mode: '2d' }).position(cx, cy).scale(0.08, 0.08).texture(mipTex));
      await frames(4);
      await pixelCheck(reporter, 'Texture lifecycle (>256 cyclic unload, compact, GPU mipmaps)', engine, async (probe) => {
        const [mipCenter] = await probe('scene-hdr', [[cx, cy]]);
        const mipAvgOk = mipCenter[0] > 0.25 && mipCenter[0] < 0.75;
        const errorsOk = (witness?.count ?? 0) === 0;
        const ok = cycleOk && allocOk && compactOk && (mipInfo?.mipCount ?? 1) > 1 && mipAvgOk && errorsOk;
        return {
          ok,
          detail: `260 cycles peakUsed=${peakUsed} (base ${baseUsed}), peakAlloc=${peakAlloc}, compactOk=${compactOk}, mips=${mipInfo?.mipCount}, minified=${mipCenter[0].toFixed(3)}, gpuErr=${witness?.count ?? 0}`,
        };
      });
      mipQuad.destroy();
      engine.unloadTexture(mipTex);
      engine.compact({ textures: true });
    } catch (err) {
      reportTextureLoadFailure(reporter, 'Texture lifecycle (>256 cyclic unload, compact, GPU mipmaps)', 'cycle PNG', err);
    }
  } finally {
    for (const h of spawnList) if (h.alive) h.destroy();
    for (const tex of loadedHandles) engine.unloadTexture(tex);
    engine.compact({ textures: true });
    witness?.stop();
    await frames(2);
    restoreView();
  }
}
