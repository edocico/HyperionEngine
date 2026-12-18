// ts/src/demo/c4-checks.ts — 8 live GPU checks for Milestone C4
import type { Hyperion } from '../hyperion';
import type { EntityHandle } from '../entity-handle';
import type { RenderTargetHandle, TextureHandle } from '../types';
import { SCENE_CLEAR_LINEAR } from '../color';
import type { TestReporter } from './types';
import { pixelCheck, fmt, frames, canvasExtent, fitView } from './probe-checks';

const CX = 40;
const CY = 0;

function cleanupEntities(list: EntityHandle[]): void {
  while (list.length > 0) {
    list.pop()!.destroy();
  }
}

export async function runC4Checks(
  engine: Hyperion,
  reporter: TestReporter,
  canvas: HTMLCanvasElement | null,
): Promise<void> {
  const worldPerPx = (): number => {
    const [, ch] = canvasExtent(engine, canvas, 1);
    return 2 / engine.cam.viewProjection[5] / Math.max(1, ch);
  };

  try {
    fitView(engine, CX, CY, 8);
    await frames(3);

    // ── 1. Blend modes (additive, multiply, screen) ─────────────────────────
    await pixelCheck(reporter, 'C4: blend modes', engine, async (probe) => {
      const local: EntityHandle[] = [];
      try {
        fitView(engine, CX, CY, 8);
        engine.disableBloom?.();
        engine.disableOutlines?.();
        local.push(
          engine.spawn({ mode: '2d' }).position(CX, CY).depth(1).scale(10, 3).tint(0.5, 0.5, 0.9, 1),
          engine.spawn({ mode: '2d' }).position(CX - 2.5, CY).depth(0).scale(1.8, 1.8)
            .tint(0.8, 0.2, 0.0, 0.8).blendMode('additive'),
          engine.spawn({ mode: '2d' }).position(CX + 2.5, CY).depth(0).scale(1.8, 1.8)
            .tint(0.2, 0.9, 0.2, 1.0).blendMode('multiply'),
          engine.spawn({ mode: '2d' }).position(CX, CY).depth(0).scale(1.8, 1.8)
            .tint(0.8, 0.8, 0.2, 0.8).blendMode('screen'),
        );
        await frames(4);
        const [bg, addPx, mulPx, scrPx] = await probe('scene-hdr', [
          [CX, CY + 1.2],
          [CX - 2.5, CY],
          [CX + 2.5, CY],
          [CX, CY],
        ]);
        const addOk = addPx[0] > bg[0] + 0.3;
        const mulOk = mulPx[2] < bg[2] * 0.35;
        const scrOk = scrPx[0] > bg[0] + 0.2 && scrPx[0] < 0.95;
        return {
          ok: addOk && mulOk && scrOk,
          detail: `bg=${fmt(bg.slice(0, 3))}, add=${fmt(addPx.slice(0, 3))}, mul=${fmt(mulPx.slice(0, 3))}, scr=${fmt(scrPx.slice(0, 3))}`,
        };
      } finally {
        cleanupEntities(local);
        await frames(2);
      }
    });

    // ── 2. Alpha cutout (opaque ALPHA_CUTOUT_BIT) ───────────────────────────
    await pixelCheck(reporter, 'C4: alpha cutout (opaque)', engine, async (probe) => {
      const local: EntityHandle[] = [];
      let cutTex: TextureHandle = 0 as TextureHandle;
      try {
        fitView(engine, CX, CY, 8);
        cutTex = await engine.createDynamicTexture(2, 1, { filter: 'nearest' });
        engine.updateTexture(cutTex, new Uint8Array([255, 0, 0, 255, 255, 0, 0, 0]));
        local.push(
          engine.spawn({ mode: '2d' }).position(CX, CY).depth(1).scale(6, 3).tint(0.1, 0.2, 1.0, 1),
          engine.spawn({ mode: '2d' }).position(CX, CY).depth(0).scale(4, 2).texture(cutTex).alphaTest(0.5),
        );
        await frames(5);
        const [leftPx, rightPx] = await probe('scene-hdr', [
          [CX - 1, CY],
          [CX + 1, CY],
        ]);
        const ok = leftPx[0] > 0.7 && leftPx[2] < 0.2 && rightPx[2] > 0.7 && rightPx[0] < 0.2;
        return {
          ok,
          detail: `cut-opaque=${fmt(leftPx.slice(0, 3))}, discarded-bg=${fmt(rightPx.slice(0, 3))}`,
        };
      } finally {
        cleanupEntities(local);
        if (cutTex) engine.unloadTexture?.(cutTex);
        await frames(2);
      }
    });

    // ── 3. clipRect + stencilMask/stencilTest + alphaMask ───────────────────
    await pixelCheck(reporter, 'C4: clipRect + stencil + alphaMask', engine, async (probe) => {
      const local: EntityHandle[] = [];
      let maskTex: TextureHandle = 0 as TextureHandle;
      try {
        fitView(engine, CX, CY, 8);
        const [cw, ch] = canvasExtent(engine, canvas, 1);
        const halfW = Math.max(1, Math.floor(cw / 2));

        maskTex = await engine.createDynamicTexture(2, 1, { filter: 'nearest' });
        engine.updateTexture(maskTex, new Uint8Array([255, 255, 255, 255, 255, 255, 255, 0]));

        local.push(
          // Row y=-2: clipRect covers left half of canvas only
          engine.spawn({ mode: '2d' }).position(CX, CY - 2).depth(0).scale(6, 1.2)
            .tint(1, 0.1, 0.1, 1).clipRect({ x: 0, y: 0, width: halfW, height: ch }),
          // Row y=0: stencil writer on left + receiver spanning both sides
          engine.spawn({ mode: '2d' }).position(CX - 1.5, CY).depth(0.5).scale(1.8, 1.2).stencilMask(1),
          engine.spawn({ mode: '2d' }).position(CX, CY).depth(0).scale(6, 1.2)
            .tint(0.1, 1, 0.1, 1).stencilTest('equal', 1),
          // Row y=+2: alphaMask texture dims right half
          engine.spawn({ mode: '2d' }).position(CX, CY + 2).depth(0).scale(4, 1.2)
            .transparent().tint(0.1, 0.9, 1, 1).alphaMask(maskTex),
        );
        await frames(5);
        const [clipIn, clipOut, stIn, stOut, maskIn, maskOut] = await probe('scene-hdr', [
          [CX - 1.5, CY - 2],
          [CX + 1.5, CY - 2],
          [CX - 1.5, CY],
          [CX + 1.5, CY],
          [CX - 1.0, CY + 2],
          [CX + 1.0, CY + 2],
        ]);
        const clipOk = clipIn[0] > 0.7 && clipOut[0] < 0.15;
        const stencilOk = stIn[1] > 0.7 && stOut[1] < 0.15;
        const maskOk = maskIn[2] > 0.7 && maskOut[2] < 0.15;
        return {
          ok: clipOk && stencilOk && maskOk,
          detail: `clip=(${clipIn[0].toFixed(2)}/${clipOut[0].toFixed(2)}), stencil=(${stIn[1].toFixed(2)}/${stOut[1].toFixed(2)}), alphaMask=(${maskIn[2].toFixed(2)}/${maskOut[2].toFixed(2)})`,
        };
      } finally {
        cleanupEntities(local);
        if (maskTex) engine.unloadTexture?.(maskTex);
        await frames(2);
      }
    });

    // ── 4. RenderTarget (RTT) ───────────────────────────────────────────────
    await pixelCheck(reporter, 'C4: RenderTarget (RTT)', engine, async (probe) => {
      const local: EntityHandle[] = [];
      let rt: RenderTargetHandle | null = null;
      try {
        fitView(engine, CX, CY, 8);
        rt = await engine.createRenderTarget(128, 128, { clearColor: [0.05, 0.35, 0.85, 1] });
        local.push(engine.spawn({ mode: '2d' }).position(CX, CY).depth(0).scale(6, 4).texture(rt.texture));
        await frames(5);
        const [px] = await probe('scene-hdr', [[CX, CY]]);
        const ok = px[2] > 0.5 && px[0] < 0.2;
        return {
          ok,
          detail: `rttCenter=${fmt(px.slice(0, 3))}`,
        };
      } finally {
        cleanupEntities(local);
        rt?.destroy();
        await frames(2);
      }
    });

    // ── 5. Multi-viewport + clearColor ──────────────────────────────────────
    await pixelCheck(reporter, 'C4: multi-viewport + clearColor', engine, async (probe) => {
      const local: EntityHandle[] = [];
      try {
        fitView(engine, CX, CY, 8);
        const [cw, ch] = canvasExtent(engine, canvas, 1);
        const leftW = Math.max(1, Math.floor(cw / 2));
        const rightW = Math.max(1, cw - leftW);
        const halfWorldW = 1 / engine.cam.viewProjection[0];
        const halfWorldH = 1 / engine.cam.viewProjection[5];

        local.push(engine.spawn({ mode: '2d' }).position(CX, CY).depth(0).scale(3, 3).tint(1, 0.55, 0.1, 1));
        engine.setClearColor(0.05, 0.25, 0.05, 1);
        engine.setViewports([
          { x: 0, y: 0, width: leftW, height: ch },
          { x: leftW, y: 0, width: rightW, height: ch },
        ]);
        await frames(5);

        const [vpLeft, vpRight, vpBg] = await probe('scene-hdr', [
          [CX - halfWorldW * 0.5, CY],
          [CX + halfWorldW * 0.5, CY],
          [CX, CY + halfWorldH * 0.85],
        ]);
        const leftOk = vpLeft[0] > 0.7 && vpLeft[2] < 0.15;
        const rightOk = vpRight[0] > 0.7 && vpRight[2] < 0.15;
        const clearOk = vpBg[1] > 0.15 && vpBg[0] < 0.12;
        return {
          ok: leftOk && rightOk && clearOk,
          detail: `left=${fmt(vpLeft.slice(0, 3))}, right=${fmt(vpRight.slice(0, 3))}, clear=${fmt(vpBg.slice(0, 3))}`,
        };
      } finally {
        engine.clearViewports();
        engine.setClearColor(SCENE_CLEAR_LINEAR, SCENE_CLEAR_LINEAR, SCENE_CLEAR_LINEAR, 1);
        cleanupEntities(local);
        await frames(2);
      }
    });

    // ── 6. MSAA 4x + Bloom 2.0 ──────────────────────────────────────────────
    await pixelCheck(reporter, 'C4: MSAA 4x + Bloom 2.0', engine, async (probe) => {
      const local: EntityHandle[] = [];
      try {
        fitView(engine, CX, CY, 8);
        local.push(engine.spawn({ mode: '2d' }).position(CX, CY).depth(0).scale(1.5, 1.5).tint(1, 1, 1, 1));
        engine.disableBloom();
        await frames(4);
        const haloPt: [number, number] = [CX + 0.75 + 6 * worldPerPx(), CY];
        const [beforeHalo] = await probe('swapchain', [haloPt]);

        engine.setMsaa(4);
        engine.enableBloom({ threshold: 0.65, intensity: 0.6, levels: 5, softKnee: 0.5 });
        await frames(8);
        const [centerPx, afterHalo] = await probe('swapchain', [[CX, CY], haloPt]);
        const ok = centerPx[0] > 0.85 && afterHalo[0] > beforeHalo[0] + 0.01;
        return {
          ok,
          detail: `center=${fmt([centerPx[0]])}, halo=${fmt([beforeHalo[0]])}->${fmt([afterHalo[0]])}`,
        };
      } finally {
        engine.disableBloom();
        engine.setMsaa(1);
        cleanupEntities(local);
        await frames(3);
      }
    });

    // ── 7. Outline 2.0 alpha-aware + styles ─────────────────────────────────
    await pixelCheck(reporter, 'C4: Outline 2.0 alpha-aware + styles', engine, async (probe) => {
      const local: EntityHandle[] = [];
      let alphaSplitTex: TextureHandle = 0 as TextureHandle;
      try {
        fitView(engine, CX, CY, 8);
        alphaSplitTex = await engine.createDynamicTexture(4, 1, { filter: 'nearest' });
        engine.updateTexture(alphaSplitTex, new Uint8Array([
          255, 255, 255, 255,
          255, 255, 255, 255,
          255, 255, 255, 0,
          255, 255, 255, 0,
        ]));
        const q1 = engine.spawn({ mode: '2d' }).position(CX - 3, CY).depth(0).scale(2, 2).texture(alphaSplitTex);
        const q2 = engine.spawn({ mode: '2d' }).position(CX + 3, CY).depth(0).scale(2, 2).tint(0.9, 0.9, 0.9, 1);
        local.push(q1, q2);

        engine.selection?.clear();
        engine.selection?.select(q1.id, 1);
        engine.selection?.select(q2.id, 2);
        engine.enableOutlines({
          color: [1, 0, 0, 1],
          width: 4,
          styles: {
            1: { color: [0, 1, 0, 1], width: 4 },
            2: { color: [0, 0.5, 1, 1], width: 4 },
          },
        });
        await frames(8);
        const px2 = 2 * worldPerPx();
        const [q1LeftOut, q1RightEmpty, q2RightOut] = await probe('swapchain', [
          [CX - 3 - 1 - px2, CY],
          [CX - 3 + 1 + px2, CY],
          [CX + 3 + 1 + px2, CY],
        ]);
        const q1LeftOk = q1LeftOut[1] > 0.5 && q1LeftOut[0] < 0.35;
        const q1RightDiscardedOk = q1RightEmpty[1] < 0.25;
        const q2RightOk = q2RightOut[2] > 0.5 && q2RightOut[0] < 0.35;
        return {
          ok: q1LeftOk && q1RightDiscardedOk && q2RightOk,
          detail: `style1Left=${fmt(q1LeftOut.slice(0, 3))}, style1Alpha0Right=${fmt(q1RightEmpty.slice(0, 3))}, style2Right=${fmt(q2RightOut.slice(0, 3))}`,
        };
      } finally {
        engine.selection?.clear();
        try { engine.disableOutlines(); } catch { /* ignore */ }
        cleanupEntities(local);
        if (alphaSplitTex) engine.unloadTexture?.(alphaSplitTex);
        await frames(3);
      }
    });

    // ── 8. Material/Post-FX + WorkerPass plugin ─────────────────────────────
    await pixelCheck(reporter, 'C4: Material/Post-FX + WorkerPass plugin', engine, async (probe) => {
      const local: EntityHandle[] = [];
      const pluginName = 'c4-worker-pass-check';
      try {
        fitView(engine, CX, CY, 8);
        engine.use?.({
          name: pluginName,
          version: '1.0.0',
          install(ctx) {
            ctx.rendering?.registerWorkerPass('c4-smoke-overlay', 'hyperion:bounds-visualizer', {
              enabled: false,
              maxItems: 64,
            });
            ctx.rendering?.updateWorkerPass('c4-smoke-overlay', { enabled: false, maxItems: 32 });
          },
        });

        engine.registerMaterial(7, {
          uniforms: [0.1, 0.9, 0.3, 1],
          wgslFragment: 'fn material_fs(in: VertexOutput) -> vec4f { return vec4f(material.p0.rgb, 1.0); }',
        });
        engine.registerPrimitiveType(
          64,
          'fn custom_fs(in: VertexOutput) -> vec4f { return vec4f(0.95, 0.2, 0.85, 1.0); }',
        );
        local.push(
          engine.spawn({ mode: '2d' }).position(CX - 2.5, CY).depth(0).scale(2, 2).material(7),
          engine.spawn({ mode: '2d' }).position(CX + 2.5, CY).depth(0).scale(2, 2).primitive(64),
        );
        await frames(6);
        const [matPx, primPx] = await probe('scene-hdr', [
          [CX - 2.5, CY],
          [CX + 2.5, CY],
        ]);
        const matOk = matPx[1] > 0.7 && matPx[0] < 0.3;
        const primOk = primPx[0] > 0.7 && primPx[2] > 0.6 && primPx[1] < 0.4;

        engine.addPostProcessPass(
          'c4-gain',
          'fn post_fs(uv: vec2f, c: vec4f) -> vec4f { return vec4f(c.rgb * params.p0.rgb, c.a); }',
          [0.5, 0.5, 2.0, 1.0],
        );
        await frames(4);
        const [postPx] = await probe('scene-hdr', [[CX - 2.5, CY]]);
        const postOk = postPx[2] > postPx[1] && postPx[2] > 0.45;
        return {
          ok: matOk && primOk && postOk,
          detail: `mat=${fmt(matPx.slice(0, 3))}, prim64=${fmt(primPx.slice(0, 3))}, postFX=${fmt(postPx.slice(0, 3))}`,
        };
      } finally {
        try { engine.removePostProcessPass('c4-gain'); } catch { /* ignore */ }
        try { engine.unregisterMaterial(7); } catch { /* ignore */ }
        engine.unuse?.(pluginName);
        cleanupEntities(local);
        await frames(3);
      }
    });
  } finally {
    engine.cam.position(0, 0, 0);
    engine.cam.zoom(1);
    await frames(2);
  }
}
