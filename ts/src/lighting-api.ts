/**
 * Engine-wide 2D lighting state (Phase 17).
 *
 * Individual lights are ECS entities — `engine.spawn().light({...})` — so they
 * get transforms, hierarchy, culling, snapshot and replay for free. What is
 * left over is genuinely global: which backend runs, the ambient term, and the
 * quality knobs. That is this class.
 *
 * Ambient and backend travel through the ring buffer as engine-level commands
 * (`entity_id = 0` sentinel, the same shape as the audio listener), so the
 * authoritative value lives in WASM and is read back rather than mirrored here.
 * That matters for replay: during a `ReplayPlayer` run the commands come off
 * the tape, and a TypeScript-side copy would be stale.
 */

import type { BackpressuredProducer } from './backpressure';
import type { EngineBridge } from './worker-bridge';
import { deriveLightGroups, type LightGroups } from './render/light-groups';

/** Which lighting implementation runs, or none at all. */
export type LightingBackend = 'off' | 'lit' | 'gi';

const BACKEND_IDS: Record<LightingBackend, number> = { off: 0, lit: 1, gi: 2 };
const BACKEND_NAMES: readonly LightingBackend[] = ['off', 'lit', 'gi'];

/**
 * Renderer-side quality settings.
 *
 * Unlike ambient and backend these never reach WASM: they size textures and
 * pick loop counts, which is entirely a rendering concern. `setQuality()`
 * stores them and the next `tick()` hands them to the renderer (in Mode A, by
 * message to the render worker); nothing is rebuilt. What each key does today
 * is written on the key: only `shadowSteps` changes anything.
 */
export interface LightingQuality {
  /**
   * Resolution of the light buffer and the SDF, as a fraction of the canvas in `(0, 1]`.
   * Default 0.5 — Unity ships the same default and documents it as "good
   * performance with almost no noticeable artifact in most situations".
   *
   * Honoured by the lit backend (`LightGroupsPass`, `LightAccumStage`,
   * `OccluderSeedStage` and `deriveLightGroups`).
   */
  bufferScale: number;
  /**
   * Padding around the SDF so occluders just off-screen still cast into view.
   *
   * ⚠️ 1.2 does NOT cost 20% more pixels. The margin applies on both sides of
   * both axes, so the rect is 1.4x per axis — **1.96x the pixels**. Godot ships
   * 1.2 by default; Hyperion defaults to 1.0 and asks you to measure the edge
   * artifact before paying for it.
   *
   * Honoured by the lit backend (`LightGroupsPass` allocates padded SDF targets
   * per frame with no graph rebuild); `light-buffer` remains at `halfResolution`.
   */
  sdfOversize: number;
  /**
   * Sphere-march step budget per shadow ray. Default 48: the literature's
   * 16-32 leaks light behind walls, from rays that graze a sprite's face and
   * spend their budget 1-2 texels at a time. Most rays end long before the
   * budget, so it costs little: 24 -> 48 was +2% of light-accum on the AMD
   * iGPU (2026-09-26). A directional light marches up to four times this
   * budget (round step 6): an axis-aligned sun over casters about 2 world
   * units or more along its rays (at 1080p and zoom 1) spends it along the
   * faces parallel to its rays. Casters longer than about 7 units along the
   * rays can still exhaust it: at `rotation(0)`, about 0.1 % of the step-6
   * bench scene's light buffer is off by more than a tenth of the sun
   * (docs/plans/assets/2026-09-30-step6/grid-x4-m2.json).
   *
   * Honoured by the lit backend, and read every frame (`FrameState.shadowSteps`
   * goes into the light-accumulation uniform): it applies from the next frame,
   * with no graph or pipeline rebuild.
   */
  shadowSteps: number;
  /**
   * Cascade count. Backend `gi` only. Default 6. `gi` is not implemented (it
   * runs unlit, with one warning), so this changes nothing yet.
   */
  cascades: number;
  /**
   * Forbid temporal reprojection, stochastic merge and multi-frame
   * amortisation. All three break frame-to-frame determinism, and all three
   * are exactly what one would reach for under performance pressure — hence a
   * flag rather than a convention. Default true. Like `cascades` it belongs to
   * the `gi` backend, so it changes nothing yet. The lit backend needs none of
   * the three, and no flag: on one device its light buffer is a function of
   * the frame's state, every light drawn in one fixed order (round step 7).
   */
  deterministic: boolean;
  /** C5.3: maximum distinct SDF sets before merging excess sets (default 8). */
  maxSdfSets?: number;
  /** C5.3: SDF resolution LOD scale in `(0, 1]` relative to `bufferScale` (default 1.0). */
  sdfLodScale?: number;
}

export const DEFAULT_LIGHTING_QUALITY: LightingQuality = {
  bufferScale: 0.5,
  sdfOversize: 1.0,
  shadowSteps: 48,
  cascades: 6,
  deterministic: true,
  maxSdfSets: 8,
  sdfLodScale: 1.0,
};

export class LightingAPI {
  private producer: BackpressuredProducer | null = null;
  private bridge: EngineBridge | null = null;
  private viewProjection: (() => Float32Array) | null = null;
  private textureLayersUsed: (() => ArrayLike<number> | undefined) | null = null;
  private canvasSize: (() => readonly [number, number] | undefined) | null = null;
  private _quality: LightingQuality = { ...DEFAULT_LIGHTING_QUALITY };
  private _qualityDirty = false;

  /**
   * @internal Wired by `Hyperion` at construction.
   * @param viewProjection the main-thread camera, for {@link groups}.
   * @param textureLayersUsed the renderer's texture counts (`textureLayerCounts`
   *   on the main thread or `RemoteTextureMirror` in Mode A), for {@link groups}.
   * @param canvasSize current `[canvasWidth, canvasHeight]` for quantized SDF oversize culling.
   */
  _init(
    producer: BackpressuredProducer,
    bridge: EngineBridge,
    viewProjection?: () => Float32Array,
    textureLayersUsed?: () => ArrayLike<number> | undefined,
    canvasSize?: () => readonly [number, number] | undefined,
  ): void {
    this.producer = producer;
    this.bridge = bridge;
    this.viewProjection = viewProjection ?? null;
    this.textureLayersUsed = textureLayersUsed ?? null;
    this.canvasSize = canvasSize ?? null;
  }

  /** @internal Rebind bridge reference during transparent worker recovery/degradation (C9.2). */
  _rebindBridge(bridge: EngineBridge): void {
    this.bridge = bridge;
  }

  /**
   * The light groups of the latest frame (light layers, design 2026-09-26):
   * which receiver layers share a light buffer, which of those share an SDF,
   * and the distinct mask values that split them. The renderer forms them
   * the same way every frame while the backend is `'lit'`.
   *
   * It also reports `shadowedGlobalLight`: a global light in view asks for
   * shadows, which the lit backend never casts from a global light (the
   * renderer warns once in dev builds).
   *
   * And `untexturedSpriteLight` (round step 8): a sprite light in the light
   * list has no texture the renderer loaded (layer 0 of its packed index,
   * or a layer at or past those its array has in use, from the main-thread
   * renderer's texture manager or `RemoteTextureMirror` in Mode A), so it
   * lights nothing until it has one. The flag is readable
   * in every build; only the warning is dev-only: the renderer warns once,
   * when a listed sprite light has stayed without a texture for a second of
   * lit frames with no texture load in flight (each light timed on its own,
   * so short stretches on different lights never add up). Await the texture
   * before spawning,
   * `const cookie = await engine.loadTexture(url)`.
   *
   * It carries the frame's light list too (round step 7): `lightOrder`, the
   * slots of the lights the cull keeps, in the order they are drawn, and
   * `lightIds`, their external ids (the order is described at
   * `LightBlendMode`).
   *
   * Every distinct SDF set costs a full SDF flood — about 1.8 ms at 1080p on
   * an integrated GPU — and there is no cap, so this is where to look when a
   * `lightLayers()` call made lighting slower. `null` before the first frame.
   * In Mode A `Hyperion` forwards the main thread's camera via `camera-update`
   * (`syncRenderWorkerState()`).
   */
  get groups(): LightGroups | null {
    const rs = this.bridge?.latestRenderState;
    if (!rs || !this.viewProjection) return null;
    const size = this.canvasSize?.();
    return deriveLightGroups({
      ...rs,
      cameraViewProjection: this.viewProjection(),
      textureLayersUsed: this.textureLayersUsed?.(),
      sdfOversize: this._quality.sdfOversize,
      bufferScale: this._quality.bufferScale,
      ...(size ? { canvasWidth: size[0], canvasHeight: size[1] } : {}),
    });
  }

  /**
   * Select the lighting backend.
   *
   * `'off'` is not a stub: with no live pass reading `light-buffer` the whole
   * chain is removed by the RenderGraph's dead-pass culling, so lighting that
   * is switched off costs nothing rather than costing a skipped branch.
   */
  setBackend(backend: LightingBackend): void {
    const id = BACKEND_IDS[backend];
    if (id === undefined) {
      throw new Error(`Unknown lighting backend '${backend}': expected 'off', 'lit' or 'gi'`);
    }
    this.producer?.setLightingBackend(id);
  }

  /**
   * Active backend, read back from the engine.
   *
   * Reads `'off'` until the first tick after `setBackend()` — the command has
   * to travel through the ring buffer first. That lag is the price of the
   * engine being the single source of truth, and it is what makes replay work.
   */
  get backend(): LightingBackend {
    const id = this.bridge?.latestRenderState?.lightingBackend ?? 0;
    return BACKEND_NAMES[id] ?? 'off';
  }

  /**
   * The engine's ambient light: the clear colour of every light group's light
   * buffer, the base every lit surface receives before the light entities
   * combine into it — an `add` light adds to it, a `sub` light takes from it,
   * a `mix` light moves it toward its own colour (`LightBlendMode`). Not a
   * `global` light, which is an entity drawn on top of it and limited to its
   * layers (a per-layer ambient). Unlike every other light in the scene it is
   * genuinely free: the clear happens anyway.
   *
   * @param color `'#rrggbb'`, `'#rgb'`, or `[r, g, b]` in 0-1.
   * @param intensity Multiplier applied on the GPU side. Default 1.
   */
  setAmbient(color: string | readonly [number, number, number], intensity = 1): void {
    const [r, g, b] = parseColor(color);
    if (!Number.isFinite(intensity)) {
      throw new Error(`Ambient intensity must be finite, got ${intensity}`);
    }
    this.producer?.setAmbientLight(r, g, b, intensity);
  }

  /** Ambient `[r, g, b, intensity]` as the engine currently holds it. */
  get ambient(): [number, number, number, number] {
    const rs = this.bridge?.latestRenderState;
    return [rs?.ambientR ?? 0, rs?.ambientG ?? 0, rs?.ambientB ?? 0, rs?.ambientIntensity ?? 1];
  }

  /**
   * Merge quality settings over the current ones.
   *
   * Nothing is rebuilt: the next `tick()` hands the merged settings to the
   * renderer (in Mode A, by message to the render worker), so a change shows
   * from the next frame the renderer draws. `bufferScale`, `shadowSteps`, and
   * `sdfOversize` are honoured by the lit backend; `cascades` and
   * `deterministic` belong to the `gi` backend. See {@link LightingQuality}.
   */
  setQuality(quality: Partial<LightingQuality>): void {
    for (const [key, value] of Object.entries(quality)) {
      if (typeof value === 'number' && !Number.isFinite(value)) {
        throw new Error(`Lighting quality '${key}' must be finite, got ${value}`);
      }
    }
    if (quality.bufferScale !== undefined && (quality.bufferScale <= 0 || quality.bufferScale > 1)) {
      throw new Error(`bufferScale must be in (0, 1], got ${quality.bufferScale}`);
    }
    if (quality.sdfOversize !== undefined && quality.sdfOversize < 1) {
      throw new Error(`sdfOversize must be >= 1 (1 = no padding), got ${quality.sdfOversize}`);
    }
    if (quality.shadowSteps !== undefined && quality.shadowSteps < 1) {
      throw new Error(`shadowSteps must be >= 1, got ${quality.shadowSteps}`);
    }
    if (quality.maxSdfSets !== undefined && quality.maxSdfSets < 1) {
      throw new Error(`maxSdfSets must be >= 1, got ${quality.maxSdfSets}`);
    }
    if (quality.sdfLodScale !== undefined && (quality.sdfLodScale <= 0 || quality.sdfLodScale > 1)) {
      throw new Error(`sdfLodScale must be in (0, 1], got ${quality.sdfLodScale}`);
    }
    this._quality = { ...this._quality, ...quality };
    this._qualityDirty = true;
  }

  /** Current quality settings. Returns a copy; mutate through `setQuality`. */
  get quality(): LightingQuality {
    return { ...this._quality };
  }

  /**
   * @internal True once `setQuality` ran, until the renderer consumes it. The
   * name is historical: consuming it rebuilds nothing, it hands the settings
   * to the renderer.
   */
  get _needsRebuild(): boolean {
    return this._qualityDirty;
  }

  /** @internal Called by the renderer after it has applied the settings. */
  _clearRebuildFlag(): void {
    this._qualityDirty = false;
  }
}

/**
 * `'#rgb'` / `'#rrggbb'` / `[r, g, b]` → linear 0-1 components.
 *
 * Deliberately no sRGB→linear conversion: `scene-hdr` is `rgba16float` and the
 * tonemap runs at the end of the chain, so these values are already the linear
 * radiance the accumulation buffer wants.
 */
function parseColor(c: string | readonly [number, number, number]): [number, number, number] {
  if (typeof c !== 'string') return [c[0], c[1], c[2]];
  let hex = c.startsWith('#') ? c.slice(1) : c;
  if (hex.length === 3) hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
  if (hex.length !== 6 || !/^[0-9a-fA-F]{6}$/.test(hex)) {
    throw new Error(`Invalid ambient color '${c}': expected '#rgb', '#rrggbb' or [r, g, b]`);
  }
  return [
    parseInt(hex.slice(0, 2), 16) / 255,
    parseInt(hex.slice(2, 4), 16) / 255,
    parseInt(hex.slice(4, 6), 16) / 255,
  ];
}
