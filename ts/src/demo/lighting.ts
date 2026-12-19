// ts/src/demo/lighting.ts — Demo section: 2D lighting (Phase 17, backend 'lit')
import type { Hyperion } from '../hyperion';
import { DEFAULT_LIGHTING_QUALITY } from '../lighting-api';
import type { DemoSection, TestReporter } from './types';
import type { EntityHandle } from '../entity-handle';
import type { HookFn } from '../game-loop';
import { srgbToLinear } from '../color';
import { pixelCheck, fmt, fitView, frames, luminance } from './probe-checks';
import { checkDirectional } from './lighting-directional';
import { checkMix } from './lighting-mix';
import { checkSprite } from './lighting-sprite';
import { checkOversize } from './lighting-oversize';
import { runC5LightingChecks } from './c5-lighting-checks';

const entities: EntityHandle[] = [];
const hooks: HookFn[] = [];
let panel: HTMLElement | null = null;

/** The scene's right edge (the layer-1 sprite) in world units, plus a margin. */
const SCENE_HALF_WIDTH = 17.6;

/** The ambient light, intensity 1. */
const AMBIENT: [number, number, number] = [0.06, 0.07, 0.12];
/** The weak global light: with the ambient, the light buffer where no other light reaches. */
const GLOBAL_LIGHT = { color: [0.25, 0.2, 0.35] as [number, number, number], energy: 0.5 };

/**
 * A small DOM panel over the canvas: shadow strength of the moving lights,
 * and lighting on/off for an A/B comparison. Removed in teardown.
 */
function buildPanel(onShadow: (v: number) => void, onLit: (on: boolean) => void): HTMLElement {
  const el = document.createElement('div');
  el.style.cssText = 'position:fixed;left:16px;bottom:40px;z-index:10;padding:8px 12px;'
    + 'background:rgba(0,0,0,0.7);color:#ddd;font:12px monospace;border-radius:4px;display:grid;gap:6px';
  const shadowLabel = document.createElement('label');
  shadowLabel.textContent = 'shadow intensity ';
  const slider = document.createElement('input');
  slider.type = 'range';
  slider.min = '0';
  slider.max = '1';
  slider.step = '0.05';
  slider.value = '1';
  slider.addEventListener('input', () => onShadow(Number(slider.value)));
  shadowLabel.appendChild(slider);
  const litLabel = document.createElement('label');
  const lit = document.createElement('input');
  lit.type = 'checkbox';
  lit.checked = true;
  lit.addEventListener('change', () => onLit(lit.checked));
  litLabel.append(lit, ' lighting (backend lit)');
  el.append(shadowLabel, litLabel);
  document.body.appendChild(el);
  return el;
}

/**
 * Verifies that a Line occluder in the left half-plane (x < 0, screenUV.x < 0.5)
 * casts a shadow from a point light on the right (x > 0).
 */
async function checkLineOccluder(
  engine: Hyperion,
  reporter: TestReporter,
  floor: readonly [number, number, number],
  restoreView: () => void,
): Promise<void> {
  const [cx, cy] = [0, 400];
  const scene: EntityHandle[] = [];
  const keep = (h: EntityHandle): EntityHandle => {
    scene.push(h);
    entities.push(h);
    return h;
  };
  const floorGroup = (): number => (engine.lighting.groups?.layerToGroup[0] ?? 0) & 0xf;

  try {
    fitView(engine, cx, cy, SCENE_HALF_WIDTH);
    engine.batch(() => {
      keep(engine.spawn().position(cx, cy).depth(0.5).scale(200, 100, 1).receivesLight(true));
      // Vertical line occluder at x = -3 (screenUV.x < 0.5) and point light at x = 2.
      keep(engine.spawn().position(-3, cy, 0).line(0, -2.5, 0, 2.5, 0.5).castsShadow(true));
      keep(engine.spawn().position(2, cy, 0).light({
        type: 'point', color: [1, 0.85, 0.55], energy: 2, range: 18, falloff: 1, shadowIntensity: 1,
      }));
    });
    await frames(4);

    await pixelCheck(reporter, 'Line occluder left-half shadow', engine, async (probe) => {
      // (-7, cy) sits behind the line; (11, cy) is at the same distance (9) on the open side.
      const [shadow, open] = await probe('light-buffer', [[-7, cy], [11, cy]], floorGroup());
      const floorLum = luminance([floor[0], floor[1], floor[2], 1]);
      const shadowLum = luminance(shadow);
      const openLum = luminance(open);
      const allFinite = [shadow, open].every((px) => px.slice(0, 3).every(Number.isFinite));
      const gain = openLum - floorLum;
      const ok = allFinite && gain > 0.2 && shadowLum <= floorLum + 0.35 * gain;
      return {
        ok,
        detail: `shadow lum=${fmt([shadowLum])}, open lum=${fmt([openLum])}, floor lum=${fmt([floorLum])}`,
      };
    });
  } finally {
    for (const h of scene) h.destroy();
    await frames(4);
    restoreView();
  }
}

const section: DemoSection = {
  name: 'lighting',
  label: 'Lighting (point / spot / directional / global / sprite, add / mix, shadows, lit vs unlit)',

  async setup(engine: Hyperion, reporter: TestReporter) {
    const lighting = engine.lighting;

    // Frame the whole scene whatever the canvas aspect: the "Light layers"
    // check reads the groups of what is in view, and at a narrow aspect the
    // layer-1 sprite used to fall off screen and fail it. Zoom 1 at 16:9.
    fitView(engine, 0, 0, SCENE_HALF_WIDTH);

    // ── Scene ──────────────────────────────────────────────────────────
    // A white floor that receives light shows the light buffer itself: the
    // ambient where no light reaches, each light's falloff, the shadows.
    let point!: EntityHandle;
    let spot!: EntityHandle;
    let global!: EntityHandle;
    engine.batch(() => {
      entities.push(engine.spawn().position(0, 0).depth(0.5).scale(40, 18, 1).receivesLight(true));

      // Occluders: two walls. Unlit, so they read as solid shapes.
      entities.push(engine.spawn().position(-3, 2.5, 0).scale(0.8, 5, 1).castsShadow(true));
      entities.push(engine.spawn().position(4, -3, 0).scale(6, 0.8, 1).castsShadow(true));

      // Light layers: a tall sprite on layer 1 and a blue light for layer 1
      // only (the floor, layer 0, stays untouched by it). Between them, two
      // identical pillars placed symmetrically about the light: the upper one
      // shadows layer 0 only, the lower one both layers. So the sprite shows
      // ONE shadow band, below its middle; without masks there would be two.
      entities.push(engine.spawn().position(16, 4, 0).scale(2.5, 6, 1)
        .gradient(1, 0, [0, 0.9, 0.9, 0.9, 1, 0.5]).receivesLight(true).lightLayers(0b10));
      entities.push(engine.spawn().position(10, 4, 0)
        .light({ type: 'point', color: '#5577ff', energy: 2, range: 9, shadowIntensity: 1, layers: 0b10 }));
      entities.push(engine.spawn().position(12.5, 5, 0).scale(0.8, 0.8, 1).castsShadow(true).lightLayers(0b01));
      entities.push(engine.spawn().position(12.5, 3, 0).scale(0.8, 0.8, 1).castsShadow(true).lightLayers(0b11));

      // Lit vs unlit: the same gradient twice, inside the same light.
      entities.push(engine.spawn().position(-12, 3, 0).scale(4, 2.5, 1)
        .gradient(0, 0, [0, 1, 0.3, 0.1, 1, 0.2]).receivesLight(true));
      entities.push(engine.spawn().position(-12, -3, 0).scale(4, 2.5, 1)
        .gradient(0, 0, [0, 1, 0.3, 0.1, 1, 0.2]));

      point = engine.spawn().position(-7, 0, 0)
        .light({ type: 'point', color: '#ffcc88', energy: 1.4, range: 12, falloff: 1.2, shadowIntensity: 1 });
      // Layer 0 only: when its sweep crosses the layer-1 sprite, the sprite
      // stays dark — the light mask, on screen.
      spot = engine.spawn().position(12, -6, 0).rotation(2.3)
        .light({ type: 'spot', color: '#88bbff', energy: 1.6, range: 18, innerAngle: 18, outerAngle: 30, shadowIntensity: 1, layers: 0b01 });
      // A weak global light, placed off-screen on purpose: it must never be culled.
      global = engine.spawn().position(500, 500, 0)
        .light({ type: 'global', color: GLOBAL_LIGHT.color, energy: GLOBAL_LIGHT.energy });
      entities.push(point, spot, global);
    });

    // ── 1. Backend 'lit', read back from WASM ─────────────────────────
    lighting.setAmbient(AMBIENT, 1);
    lighting.setBackend('lit');
    reporter.pending('Backend lit');
    await frames(3);
    reporter.check('Backend lit', lighting.backend === 'lit', `engine reports '${lighting.backend}'`);

    // ── 2. Ambient round-trip ──────────────────────────────────────────
    const [ar, ag, ab, ai] = lighting.ambient;
    const ambientOk = Math.abs(ar - 0.06) < 1e-6 && Math.abs(ag - 0.07) < 1e-6 && Math.abs(ab - 0.12) < 1e-6 && ai === 1;
    reporter.check('Ambient', ambientOk, `[${[ar, ag, ab, ai].map((v) => v.toFixed(3)).join(', ')}]`);

    // ── 3. Quality ─────────────────────────────────────────────────────
    try {
      lighting.setQuality({ shadowSteps: 48 });
      reporter.check('Quality', true, 'shadowSteps 48 handed to the renderer on the next frame');
    } catch (err) {
      reporter.check('Quality', false, `threw: ${err instanceof Error ? err.message : String(err)}`);
    }

    // ── 4. Light layers ────────────────────────────────────────────────
    // Layer 0 (floor, gradients) and layer 1 (the sprite) differ in their
    // lights (the blue one, the spot) and their casters (the upper pillar
    // shadows layer 0 only): two light groups, two SDF sets.
    const groups = lighting.groups;
    reporter.check(
      'Light layers',
      groups !== null && groups.groups.length === 2 && groups.sdfSets.length === 2,
      groups ? `${groups.groups.length} groups, ${groups.sdfSets.length} SDF sets` : 'no frame yet',
    );

    // ── 5. On screen: what the GPU drew (before the lights start moving) ──
    // The light group of a light layer: 4 bits per layer in layerToGroup.
    const groupOf = (layer: number) => groups ? ((groups.layerToGroup[layer >> 3] >>> ((layer & 7) * 4)) & 0xf) : 0;
    await pixelCheck(reporter, 'Lit vs unlit', engine, async (probe) => {
      // The lit graph goes live a frame or two after setBackend, once the GPU
      // validated it: until then 'light-buffer' is not a target (and scene-hdr
      // is still unlit). Wait for it, within the probe's own timeout.
      for (let tries = 0; ; tries++) {
        try {
          await probe('light-buffer', [[-12, 3]], groupOf(0));
          break;
        } catch (err) {
          if (tries >= 30 || !/not in the live render graph/.test(String(err))) throw err;
          await frames(2);
        }
      }
      // The same gradient twice: the lit one must be the unlit one times the
      // light buffer where it stands (ForwardPass multiplies them). Both reads
      // are served by ONE frame: the lights move from the next one on.
      const [[lit, unlit], [light]] = await Promise.all([
        probe('scene-hdr', [[-12, 3], [-12, -3]]),
        probe('light-buffer', [[-12, 3]], groupOf(0)),
      ]);
      const want = [unlit[0] * light[0], unlit[1] * light[1]];
      const ok = [0, 1].every((c) => Math.abs(lit[c] - want[c]) <= 0.15 * Math.max(want[c], 0.02));
      return { ok, detail: `lit ${fmt(lit.slice(0, 2))}, unlit x light ${fmt(want)} (light ${fmt(light.slice(0, 3))})` };
    });
    await pixelCheck(reporter, 'Layer shadow on screen', engine, async (probe) => {
      // The layer-1 sprite under the blue light: the 0b11 pillar's shadow
      // band (y ~ 2) against the symmetric point the 0b01 pillar may not shade.
      const [shadow, open] = await probe('light-buffer', [[15, 2], [15, 6]], groupOf(1));
      return { ok: open[2] > 2 * shadow[2], detail: `blue: in the band ${fmt([shadow[2]])}, mirrored point ${fmt([open[2]])}` };
    });

    // ── 6. A directional light's shadow, on a sub-scene far from this one ──
    // (round step 6): the sun is never culled, so it must not light this scene
    // or its checks. The view comes back before the lights start moving.
    const floor = AMBIENT.map((c, i) => srgbToLinear(c) + srgbToLinear(GLOBAL_LIGHT.color[i]) * GLOBAL_LIGHT.energy) as [number, number, number];
    await checkDirectional(engine, reporter, entities, floor, () => fitView(engine, 0, 0, SCENE_HALF_WIDTH));

    // ── 7. The light list and the mix blend, on a sub-scene below this one ──
    // (round step 7): M turns global for a moment, and the view comes back
    // before the lights start moving.
    await checkMix(engine, reporter, entities, floor, () => fitView(engine, 0, 0, SCENE_HALF_WIDTH));

    // ── 8. The sprite light, on a sub-scene right of this one ──────────
    // (round step 8): the cookie, its tier's growth, the frustum edge, the
    // shadow. Skipped in Mode A, where no texture loads.
    await checkSprite(engine, reporter, entities, floor, () => fitView(engine, 0, 0, SCENE_HALF_WIDTH));

    // ── 9. SDF oversize & off-screen point exit, West sub-scene ─────────
    await checkOversize(engine, reporter, entities, floor, () => fitView(engine, 0, 0, SCENE_HALF_WIDTH));

    // ── 10. Line occluder in left half-plane (screenUV.x <= 0.5) ────────
    await checkLineOccluder(engine, reporter, floor, () => fitView(engine, 0, 0, SCENE_HALF_WIDTH));

    // ── 11. C5 Lighting 2.0 checks (normal/specular/emissive, masks, GI) ─
    await runC5LightingChecks(engine, reporter);
    fitView(engine, 0, 0, SCENE_HALF_WIDTH);

    // ── Motion: the point light circles, the spot sweeps ──────────────
    let t = 0;
    const animate: HookFn = (dt) => {
      t += dt;
      point.position(-7 + Math.cos(t * 0.6) * 4, Math.sin(t * 0.6) * 4, 0);
      spot.rotation(2.3 + Math.sin(t * 0.4) * 0.5);
    };
    engine.addHook('preTick', animate);
    hooks.push(animate);

    panel = buildPanel(
      (v) => { point.shadows(v); spot.shadows(v); },
      (on) => lighting.setBackend(on ? 'lit' : 'off'),
    );
  },

  teardown(engine: Hyperion) {
    for (const fn of hooks) engine.removeHook('preTick', fn);
    hooks.length = 0;
    panel?.remove();
    panel = null;
    engine.lighting.setBackend('off');
    engine.lighting.setQuality({ sdfOversize: DEFAULT_LIGHTING_QUALITY.sdfOversize });
    engine.cam.zoom(1);
    for (const e of entities) e.destroy();
    entities.length = 0;
  },
};

export default section;
