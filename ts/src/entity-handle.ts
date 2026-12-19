import type { BackpressuredProducer } from './backpressure';
import type { ImmediateState } from './immediate-state';
import type { GPURenderState } from './worker-bridge';
import type {
  TextureHandle,
  BlendModeName,
  ClipRect,
  StencilConfig,
  MeshData,
  MeshHandle,
  VectorCap,
  RoundedRectOptions,
  CircleArcOptions,
  NineSliceOptions,
  Gradient2Options,
  PolylineOptions,
  CubicBezierOptions,
  PolygonOptions,
  SvgPathOptions,
} from './types';
import { BLEND_MODE_IDS } from './types';
import { packAlphaPair, rasterizeGradientLut } from './vector/gradient-lut';
import { buildPolygonMesh } from './vector/triangulate';
import { buildPolylineMesh } from './vector/polyline';
import { flattenCubicBezier, buildSvgPathMesh } from './vector/svg-path';
import type { TextOptions } from './text/text-manager';
import type { TextSpan } from './text/text-layout';
import type { EntityPointerCallback, PointerEventType } from './picking-system';
import type { Unsubscribe } from './input-manager';
import {
  COMBINE_RULE_IDS,
  type CharacterControllerConfig,
  type CharacterControllerExConfig,
  type ColliderExConfig,
  type CombineRule,
  type ExtendedBodyType,
  type JointHandle,
} from './physics-api';
import { PHYSICS_SHAPE_KIND } from './physics-wire';
import { packRgb24 } from './prim-params-schema';
import { gridFrameUv, type UvRect } from './sprite-atlas';
import { srgbRgbToLinear } from './color';
import {
  RenderPrimitiveType,
  LIGHT_TYPE_IDS,
  LIGHT_BLEND_IDS,
  RENDER_META_PRIM_TYPE_MASK,
  RENDER_META0_MESH_MASK,
  RENDER_META0_ALPHA_SHIFT,
  RENDER_META0_ALPHA_MASK,
  RENDER_META_HIDDEN_BIT,
  RENDER_META_TRANSPARENT_BIT,
  type LightType,
  type LightBlendMode,
} from './protocol.generated';

/** Gradient stop color and normalized position along the gradient axis. */
export interface GradientStop {
  pos: number;
  color: readonly [number, number, number] | readonly [number, number, number, number];
}

/** Options object for {@link EntityHandle.gradient}. */
export interface GradientOptions {
  type: 'linear' | 'radial' | 'conic' | 0 | 1 | 2;
  angle?: number;
  stops: readonly [GradientStop, GradientStop];
}

const GRADIENT_TYPE_IDS: Record<string, number> = {
  linear: 0,
  radial: 1,
  conic: 2,
};

/** Optional collider properties, applicable at creation time or later. */
export interface ColliderOptions {
  /** Trigger volume: reports overlaps but does not resolve them. */
  sensor?: boolean;
  density?: number;
  friction?: number;
  restitution?: number;
  /** Collision layers: 16-bit membership + 16-bit filter. */
  groups?: { membership: number; filter: number };
  /** Rapier event reporting. Sensors default to `{ collision: true }`. */
  events?: { collision?: boolean; contactForce?: boolean };
}

export { RenderPrimitiveType, type LightType, type LightBlendMode };

/**
 * Light shape.
 * - `point`: lights a disc of radius `range` around its position.
 * - `spot`: a point light cut to a cone (`innerAngle`/`outerAngle`) around
 *   its axis.
 * - `directional`: a sun, infinitely far away. It lights every pixel of the
 *   layers in its mask, shining along its axis; its position is ignored. With
 *   `shadowIntensity` > 0 each caster throws a shadow along the axis, `range`
 *   world units long and fading out toward its end, with a fixed engine-wide
 *   penumbra. A caster casts only while it is on screen, so a shadow can
 *   appear at the edge the light comes from as the view pans. A shadowed sun
 *   marches every texel of the light buffer once per light group its layers
 *   reach.
 * - `global`: a uniform light over the layers in its mask, combined with
 *   `engine.lighting.setAmbient()` by its blend mode: added on top of it by
 *   default (a masked one is a per-layer ambient), while with blend `'mix'`
 *   it sets its layers to its `color` × `energy` (as half float, over a
 *   finite buffer: see {@link LightBlendMode} for a texel that is not),
 *   replacing the ambient and every `add` or `sub` light there. No position,
 *   no direction and no shadows in the lit backend: `shadowIntensity` is
 *   ignored (the renderer warns once in dev builds). Use `directional` for a
 *   sun.
 * - `sprite`: a cookie light (round step 8). It lights the square of side
 *   2·`range` around its position, turned with its axis (below), in the
 *   shape and colours of its cookie: the entity's texture. Await the handle
 *   before spawning, `const cookie = await engine.loadTexture(url);
 *   engine.spawn({ mode: '2d' }).texture(cookie).light({ type: 'sprite', … })`
 *   (`.texture()` and `.light()` in either order, in the same turn): the
 *   light lights nothing until its texture lands, so an `await` inside the
 *   chain leaves it dark for the frames the load takes. A texel lights
 *   `color` × `energy` × its rgb × its alpha (`add`, `sub`); a `mix` sprite
 *   light moves the buffer toward `color` × `energy` × rgb by that alpha. No
 *   falloff and no cone (`falloff`, `innerAngle` and `outerAngle` are
 *   ignored): bake a falloff into the cookie's alpha. The image lies on the
 *   square upright, as on a textured quad: its first row along the light's
 *   local +y edge, its first column along −x; a negative y-scale mirrors it
 *   top to bottom, a negative x-scale left to right, both a half turn. Use a
 *   square PNG or JPEG: it is stretched to its tier's square (64, 128, 256
 *   or 512 px), and a smaller image is upscaled and blurred. A KTX2 cookie is
 *   not resized: it must be square, exactly its tier's size and stored top
 *   row first (orientation 'rd': `KTXorientation` is not read); a smaller
 *   one fills only the corner at the light's local (−x, +y), a larger one
 *   fails to upload. Keep a
 *   transparent border of a few texels (the square's edge is not
 *   anti-aliased in the half-resolution light buffer), and give the cookie a
 *   soft alpha edge, a ramp of a few texels, where its edge matters: rgb and
 *   alpha are filtered apart, and Chrome decodes a PNG or JPEG premultiplied
 *   (`createImageBitmap`'s default there), so a fully transparent texel
 *   loses its colour (it is stored as transparent black, whatever the image
 *   holds). Across a hard alpha edge the light then fades faster than the
 *   alpha: an add or sub light's edge is thinner, and a mix light's is
 *   darkened, by up to a quarter of its target at the edge's middle. Texels
 *   hold straight alpha and are sampled bilinearly at full resolution only: a
 *   cookie with more texels across than its square spans in the light buffer
 *   (half the canvas) is undersampled, and fine detail shimmers as the light
 *   moves or turns. With
 *   `shadowIntensity` > 0 it casts shadows from its centre, like a point
 *   light of its range, whatever the cookie. Its culling radius is the
 *   square's half-diagonal, `range`·√2. An index that names no texture this
 *   renderer loaded lights nothing, and the renderer warns once in dev builds
 *   when a sprite light stays so for a second of lit frames with no texture
 *   load in flight: layer 0 (index 0, the default, and the layer every tier
 *   array reserves), a layer past the end of its array (discarded), and a
 *   layer its array allocated but never loaded (it holds zeroes: no light in
 *   an rgba8 or BC7 array, while ASTC decodes them to its error colour,
 *   opaque magenta or NaN, which the light then shows, with the warning). A
 *   layer loaded with another texture lights that one, without a warning:
 *   handles are valid only in the session that loaded them, and a tape or a
 *   snapshot recorded elsewhere names layers this page may hold differently.
 *   In Mode A textures load via the Render Worker Command Channel (`bridge.loadTexture`)
 *   and `RemoteTextureMirror` mirrors the worker's layer counts to the main thread.
 *
 * The axis of a spot, directional or sprite light is its local +x in world
 * space: a spot or a sun shines TOWARD it, and a sprite light's square turns
 * with it. `rotation(angle)` aims it. 0 shines right,
 * `rotation(-Math.PI / 2)` shines down the screen (the world is y-up), and
 * `rotation(Math.atan2(dy, dx))` shines along (dx, dy). A parent's rotation
 * and mirror compose into it (the world transform decides: a rig flipped
 * with `scale(-1, 1)` mirrors its lights with it), and a negative x-scale
 * mirrors it in its own frame (a spot or a sun then shines along its −x; a
 * sprite light's cookie is mirrored left to right, by a negative y-scale top
 * to bottom, and turned half a turn by both); the size of the scale is
 * ignored, because a light's extent is its range. An x-scale of 0 aims it
 * along world +x.
 */
/** Light shape (`LightType`) and blend mode (`LightBlendMode`) are generated in `protocol.generated.ts`. */

/**
 * How a light combines into the light buffer of its layers, which every frame
 * starts at the ambient light (`engine.lighting.setAmbient()`). With `c` the
 * light's `color` × `energy` (a sprite light's also × its cookie's rgb at the
 * pixel) and `w` its intensity at a pixel (the attenuation
 * (1 − d/range)^falloff × spot cone × shadow, from 0 to 1; the shadow alone
 * for a directional light, the cookie's alpha × shadow for a sprite light, 1
 * for a global light):
 * - `add` (the default): buffer + c·w.
 * - `sub`: buffer − c·w. Nothing clamps the buffer at 0: where `sub` lights
 *   take more than there is, it goes negative (a lit sprite shows 0 in those
 *   channels), and a `mix` light drawn later starts from that negative value.
 * - `mix`: buffer·(1 − w) + c·w, toward the light's colour by its intensity.
 *   Where `w` is 1 the buffer becomes exactly `c` (as half float) over a
 *   finite buffer: the light replaces the ambient and every `add` or `sub`
 *   light under it. A texel that already holds a NaN, or an infinity (an
 *   `add` light or a sum of lights past half-float range, 65504, on hardware
 *   that rounds to infinity), gives c + dst·0 = NaN: a mix does not clear it.
 *   `energy` scales the colour it moves toward, not how far it moves.
 *
 * The order (round step 7): every `add` and `sub` light first, then every
 * `mix` light; within each class back to front by world z (a root 2D light's
 * z is −{@link EntityHandle.depth}, so the larger depth first, and a child's
 * is its world z, its depth composed with its parents'; a root 3D light's is
 * its `position()` z, a child's its world z), then by external id, the higher
 * id last, so on top (the newest light only while ids are fresh, as for
 * transparent sprites). `add` and `sub` lights commute up to rounding in the
 * half-float buffer (a few steps where several overlap): the order decides
 * which `mix` light ends on top. It comes from the ECS state alone, never from
 * the GPU's culling, so a still scene lights the same from frame to frame.
 */
const F32_MAX = 3.4028234663852886e38;

/** Options for {@link EntityHandle.light}. */
export interface LightOptions {
  /** Default `'point'`. */
  type?: LightType;
  /** `'#rrggbb'`, `'#rgb'`, or `[r, g, b]` in 0-1. Default white. */
  color?: string | readonly [number, number, number];
  /** Multiplier applied to `color` on the way to the GPU. Default 1. */
  energy?: number;
  /**
   * World units. Default 100. Finite f32 (within ±3.4e38, though on `point`,
   * `spot` and `sprite` lights quads stop rasterizing past ~3e7 NDC on real
   * GPUs; keep practical world bounds well below that), except on a directional
   * light (which is clamped), and never NaN: `light()` does not check, a
   * value past the f32 range reaches the wire as ±inf (the `Float32Array` write:
   * 1e39 is finite in JS, not in f32), and Rust rejects a non-finite
   * `SetPrimParams0` whole, so the light loses its colour too and lights
   * nothing.
   * - `point`, `spot`: the light's radius, which is also its culling radius:
   *   a light whose z is more than `range` outside the camera's near-far span
   *   lights nothing (see {@link EntityHandle.light}). 0 or less: the light
   *   lights nothing and casts no shadow (no SDF flood).
   * - `sprite`: half the side of its square. Its culling radius is the
   *   square's half-diagonal, `range`·√2 (at most the largest f32): a sprite
   *   light whose z is more than that outside the near-far span lights
   *   nothing.
   * - `directional`: the length of its shadows, which fade out toward the end
   *   (0 or less casts none, `-Infinity` included; `Infinity` casts endless
   *   ones). Sent clamped to the finite f32 range, so any number but NaN
   *   reaches the GPU. It does not limit what the light lights: a sun covers
   *   the whole view and is never culled.
   * - `global`: unused (never culled either).
   */
  range?: number;
  /**
   * Spot inner cone half-angle in degrees, around the light's axis (its local
   * +x, see {@link LightType}). Default 30. Ignored by other types.
   */
  innerAngle?: number;
  /**
   * Spot outer cone half-angle in degrees, around the light's axis (its local
   * +x, see {@link LightType}). Default 45. Ignored by other types.
   */
  outerAngle?: number;
  /**
   * Attenuation exponent of a point or spot light: (1 − d/range)^falloff.
   * Default 1 (linear). Ignored by other types.
   */
  falloff?: number;
  /**
   * Shadow strength: 0 = none (default), 1 = fully opaque. Point, spot,
   * directional and sprite lights (a sprite light casts from its centre);
   * ignored on a global light in the lit backend (a dev warning, once). See
   * {@link EntityHandle.shadows}.
   */
  shadowIntensity?: number;
  /** Optional per-light penumbra source angle / fraction override (C5.3). */
  sourceAngle?: number;
  /** Optional per-light shadow hardness override (C5.3). */
  shadowHardness?: number;
  /**
   * How the light combines into its layers' light buffer, and when it is
   * drawn: see {@link LightBlendMode}. Default `'add'`.
   */
  blend?: LightBlendMode;
  /** The layers this light lights (see `lightLayers()`). Default `0xffff` (all). 0 lights nothing. */
  layers?: number;
}

/**
 * Accept `'#rgb'`, `'#rrggbb'` or an `[r, g, b]` triple in sRGB, and return
 * linear radiance components before multiplying by energy (C3.1).
 */
function normalizeColor(c: string | readonly [number, number, number]): [number, number, number] {
  if (typeof c !== 'string') return srgbRgbToLinear([c[0], c[1], c[2]]);
  let hex = c.startsWith('#') ? c.slice(1) : c;
  if (hex.length === 3) hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
  if (hex.length !== 6 || !/^[0-9a-fA-F]{6}$/.test(hex)) {
    throw new Error(`Invalid light color '${c}': expected '#rgb', '#rrggbb' or [r, g, b]`);
  }
  return srgbRgbToLinear([
    parseInt(hex.slice(0, 2), 16) / 255,
    parseInt(hex.slice(2, 4), 16) / 255,
    parseInt(hex.slice(4, 6), 16) / 255,
  ]);
}

/** primParams slots 4-6 as `light()` last wrote them. See `shadows()`. */
const DEFAULT_LIGHT_CONE: readonly [number, number, number] = [-1, -1, 1];

/**
 * Opaque handle to an entity, providing a fluent builder API.
 *
 * All setter methods delegate to BackpressuredProducer and return `this`
 * for chaining: `engine.spawn().position(1,2,3).velocity(4,5,6).texture(tex)`.
 *
 * After `destroy()`, all methods throw. `destroy()` is idempotent.
 * Implements `Disposable` for use with `using` declarations.
 *
 * A destroyed handle stays dead: it is never recycled, so a stale reference
 * can never alias a newer entity. `destroy()` hands the handle to its release
 * callback, which is how the engine frees the entity's slot.
 */
/** Hierarchy callbacks wired by {@link Hyperion} to keep the TS scene graph & ID quarantine in sync. */
export interface EntityHierarchyHooks {
  readonly onSetParent?: (id: number, parentId: number) => void;
  readonly onDestroyRecursive?: (rootHandle: EntityHandle) => void;
  readonly onSetBlendMode?: (id: number, mode: BlendModeName | number) => void;
  readonly onSetAlphaTest?: (id: number, threshold: number) => void;
  readonly onSetClipRect?: (id: number, rect: ClipRect | null) => void;
  readonly onSetStencil?: (id: number, config: StencilConfig | null) => void;
  readonly onSetAlphaMask?: (id: number, texHandle: number) => void;
  readonly onSetMaterial?: (id: number, materialId: number) => void;
  readonly onSetCustomPrimType?: (id: number, primType: number) => void;
  readonly onSetExtraParams?: (id: number, extraZ: number, extraW: number) => void;
  readonly onSetMeshHandle?: (id: number, meshHandle: number) => void;
  readonly onSetNormalMap?: (id: number, texHandle: number) => void;
  readonly onSetEmissiveMap?: (id: number, texHandle: number, intensity?: number) => void;
  readonly onSetSpecular?: (id: number, specularPacked: number) => void;
  readonly onSetReceiverLayers?: (id: number, mask: number | undefined) => void;
  readonly onSetOccluderLayers?: (id: number, mask: number | undefined) => void;
  readonly onSetLightShadowParams?: (id: number, sourceAngle: number, shadowHardness: number) => void;
  readonly onCreateMesh?: (data: MeshData) => MeshHandle | null;
  readonly onDestroyMesh?: (handle: number) => void;
  readonly onUploadGradientLut?: (bytes: Uint8Array, width: number, onAsyncReady?: (handle: TextureHandle) => void) => TextureHandle | null;
  readonly onReleaseOwnedTexture?: (handle: TextureHandle) => void;
  readonly onSetText?: (id: number, content: string | readonly TextSpan[], opts?: TextOptions) => void;
  readonly onDestroyText?: (id: number) => void;
  readonly onDataGet?: (id: number, key: string) => unknown;
  readonly onDataSet?: (id: number, key: string, value: unknown) => void;
  readonly onSetPickable?: (id: number, pickable: boolean) => void;
  readonly onSetInteractive?: (id: number, interactive: boolean) => void;
  readonly onSetHitLayer?: (id: number, mask: number) => void;
  readonly onSetCursor?: (id: number, cursor: string | undefined) => void;
  readonly onEntityPointer?: (id: number, type: PointerEventType, fn: EntityPointerCallback) => Unsubscribe;
}

/** Readback context wired by {@link Hyperion} so handles can inspect O(1) slots, scene graph links, and live GPU render state. */
export interface EntityReadbackContext {
  readonly slotOf: (id: number) => number;
  readonly getRenderState: () => GPURenderState | null;
  readonly getTickCount: () => number;
  readonly getParentId: (id: number) => number;
  readonly getChildren: (id: number) => number[];
}

function mat3ToQuaternion(
  m00: number, m01: number, m02: number,
  m10: number, m11: number, m12: number,
  m20: number, m21: number, m22: number,
): [number, number, number, number] {
  const trace = m00 + m11 + m22;
  if (trace > 0) {
    const s = Math.sqrt(trace + 1.0) * 2;
    return [(m21 - m12) / s, (m02 - m20) / s, (m10 - m01) / s, 0.25 * s];
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1.0 + m00 - m11 - m22) * 2;
    return [0.25 * s, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s];
  } else if (m11 > m22) {
    const s = Math.sqrt(1.0 + m11 - m00 - m22) * 2;
    return [(m01 + m10) / s, 0.25 * s, (m12 + m21) / s, (m02 - m20) / s];
  } else {
    const s = Math.sqrt(1.0 + m22 - m00 - m11) * 2;
    return [(m02 + m20) / s, (m12 + m21) / s, 0.25 * s, (m10 - m01) / s];
  }
}

export class EntityHandle implements Disposable {
  private readonly _id: number;
  private _alive = true;
  private _producer: BackpressuredProducer | null;
  private _immediateState: ImmediateState | null;
  private _onRelease: ((handle: EntityHandle) => void) | null;
  private _hierarchyHooks: EntityHierarchyHooks | null;
  private _readback: EntityReadbackContext | null;
  private _data: Map<string, unknown> | null = null;
  private _ownedMeshHandle = 0;
  private _ownedLutHandle: TextureHandle | null = null;
  private _lutGen = 0;
  /**
   * primParams slots 4-6 (innerCos, outerCos, falloff) as `light()` last wrote
   * them, so `shadows()` can change slot 7 without restating them.
   */
  private _lightCone: [number, number, number] = [...DEFAULT_LIGHT_CONE];
  private _tintR = 1;
  private _tintG = 1;
  private _tintB = 1;
  private _tintA = 1;
  private _posX = 0;
  private _posY = 0;
  private _posZ = 0;
  private _velX = 0;
  private _velY = 0;
  private _velZ = 0;
  private _rotX = 0;
  private _rotY = 0;
  private _rotZ = 0;
  private _rotW = 1;
  private _rot2DAngle = 0;
  private _scaleX = 1;
  private _scaleY = 1;
  private _scaleZ = 1;
  private _depthVal = 0;
  private _visibleVal = true;
  private _activeVal = true;
  private _transparentVal = false;
  private _alphaVal = 1;
  private _pivotX = 0;
  private _pivotY = 0;
  private _skewX = 0;
  private _skewY = 0;
  private _texHandle = 0 as TextureHandle;
  private _meshHandle = 0;
  private _primType = 0;
  private _shadowParentId = 0xFFFFFFFF;
  private _posWriteTick = -1;
  private _rotWriteTick = -1;
  private _scaleWriteTick = -1;
  private _depthWriteTick = -1;
  private _visWriteTick = -1;
  private _transWriteTick = -1;
  private _alphaWriteTick = -1;
  private _texWriteTick = -1;
  private _meshWriteTick = -1;
  private _primWriteTick = -1;
  private _tintWriteTick = -1;
  private readonly _is2D: boolean;
  private _warnedIgnored = false;

  /**
   * @param onRelease - Called once, by the first `destroy()`. The engine
   *   passes the callback that frees the entity's slot.
   * @param is2D - The entity is a Transform2D one (`spawn({ mode: '2d' })`).
   * @param hierarchyHooks - Internal callbacks wired by {@link Hyperion}.
   * @param readback - Internal O(1) slot & GPU render state reader wired by {@link Hyperion}.
   */
  constructor(
    id: number,
    producer: BackpressuredProducer,
    immediateState?: ImmediateState,
    onRelease?: (handle: EntityHandle) => void,
    is2D = true,
    hierarchyHooks?: EntityHierarchyHooks,
    readback?: EntityReadbackContext,
  ) {
    this._id = id;
    this._producer = producer;
    this._immediateState = immediateState ?? null;
    this._onRelease = onRelease ?? null;
    this._is2D = is2D;
    this._hierarchyHooks = hierarchyHooks ?? null;
    this._readback = readback ?? null;
  }

  /** The numeric entity ID this handle wraps. */
  get id(): number { return this._id; }

  /** Whether the entity is a Transform2D one: no z, rotation about Z only. */
  get is2D(): boolean { return this._is2D; }

  /** Whether the entity is still alive (not destroyed). */
  get alive(): boolean { return this._alive; }

  /** Throws if the handle has been destroyed. */
  private check(): void {
    if (!this._alive) throw new Error('EntityHandle has been destroyed');
  }

  /**
   * Throws if another entity this call refers to has been destroyed: its id
   * may already belong to a newer entity once reused.
   */
  private checkTarget(target: EntityHandle): void {
    if (!target.alive) throw new Error(`Target EntityHandle ${target.id} has been destroyed`);
  }

  /**
   * An argument the entity's archetype has no room for is ignored by the
   * engine: says so once per handle, in dev builds. Kept a warning, not an
   * error: generic code that passes z = 0 or a Z-only quaternion never
   * reaches it.
   */
  private ignored(what: string): void {
    if (this._warnedIgnored || typeof __DEV__ === 'undefined' || !__DEV__) return;
    this._warnedIgnored = true;
    const why = this._is2D
      ? 'a Transform2D entity has no z (its depth() is one), no sz or vz, and rotates about Z only'
      : 'a 3D entity takes its z from position()';
    console.warn(`[Hyperion] ${this._is2D ? '2D' : '3D'} entity ${this._id}: ${what} is ignored (${why}). Further ones on this entity are silent.`);
  }

  /** On a 2D entity, a 3D-only argument is ignored. */
  private ignoredOn2D(what: string): void {
    if (this._is2D) this.ignored(what);
  }

  /** Current dense GPU SoA slot index (`-1` if not yet uploaded or absent). */
  get slot(): number {
    this.check();
    return this._readback?.slotOf(this._id) ?? -1;
  }

  /** Latest 4x4 column-major world model matrix (identity before first upload). */
  get worldMatrix(): Float32Array {
    this.check();
    const live = this.liveSlot();
    if (!live) {
      return new Float32Array([
        1, 0, 0, 0,
        0, 1, 0, 0,
        0, 0, 1, 0,
        0, 0, 0, 1,
      ]);
    }
    const base = live.slot * 16;
    return live.state.transforms.slice(base, base + 16);
  }

  /** Current parent external entity ID, or `null` when root/unparented. */
  get parentId(): number | null {
    this.check();
    const p = this._readback ? this._readback.getParentId(this._id) : this._shadowParentId;
    return p === 0xFFFFFFFF ? null : p;
  }

  /** Direct child external entity IDs attached to this entity. */
  get children(): number[] {
    this.check();
    return this._readback ? this._readback.getChildren(this._id) : [];
  }

  private writeTick(): number {
    return this._readback ? this._readback.getTickCount() : 0;
  }

  private liveSlot(): { state: GPURenderState; slot: number } | null {
    if (!this._readback) return null;
    const state = this._readback.getRenderState();
    if (!state) return null;
    const slot = this._readback.slotOf(this._id);
    if (slot < 0 || slot >= state.entityCount) return null;
    return { state, slot };
  }

  private prefersLive(writtenAtTick: number): boolean {
    if (!this.liveSlot()) return false;
    return writtenAtTick < 0 || this._readback!.getTickCount() > writtenAtTick;
  }

  private hasParent(): boolean {
    return this.parentId !== null;
  }

  /** Set entity position (z defaults to 0; a 2D entity ignores it). Returns `this` for chaining. */
  position(): [number, number, number];
  position(x: number, y: number, z?: number): this;
  position(x?: number, y?: number, z = 0): this | [number, number, number] {
    if (x === undefined) return this.getPosition();
    this.check();
    if (z !== 0) this.ignoredOn2D('position z');
    this._posX = x;
    this._posY = y!;
    this._posZ = this._is2D ? 0 : z;
    this._posWriteTick = this.writeTick();
    this._producer!.setPosition(this._id, x, y!, z);
    return this;
  }

  /**
   * Set entity position with immediate visual feedback.
   *
   * Sends the position through the ring buffer (normal path) AND writes
   * a shadow override to ImmediateState, which patches the SoA transforms
   * buffer before GPU upload. This provides zero-latency visual response
   * even though the ring buffer has a 1-2 frame delay.
   *
   * Returns `this` for chaining.
   */
  positionImmediate(x: number, y: number, z = 0): this {
    this.check();
    if (z !== 0) this.ignoredOn2D('positionImmediate z');
    this._posX = x;
    this._posY = y;
    this._posZ = this._is2D ? 0 : z;
    this._posWriteTick = this.writeTick();
    this._producer!.setPosition(this._id, x, y, z);
    // A 2D entity's z is -depth with its parent's composed in: the shadow
    // leaves it to the engine's row (a later depth() then shows at once).
    this._immediateState?.set(this._id, x, y, this._is2D ? null : z);
    return this;
  }

  /**
   * Remove the immediate-mode shadow position override for this entity.
   * The entity will revert to the WASM-computed position on the next frame.
   * Returns `this` for chaining.
   */
  clearImmediate(): this {
    this.check();
    this._immediateState?.clear(this._id);
    return this;
  }

  /** Set entity velocity (vz defaults to 0; a 2D entity ignores it). Returns `this` for chaining. */
  velocity(): [number, number, number];
  velocity(vx: number, vy: number, vz?: number): this;
  velocity(vx?: number, vy?: number, vz = 0): this | [number, number, number] {
    if (vx === undefined) return this.getVelocity();
    this.check();
    if (vz !== 0) this.ignoredOn2D('velocity vz');
    this._velX = vx;
    this._velY = vy!;
    this._velZ = this._is2D ? 0 : vz;
    this._producer!.setVelocity(this._id, vx, vy!, vz);
    return this;
  }

  /**
   * Set entity rotation. Returns `this` for chaining.
   * - 1 arg: an angle in radians about Z (the screen normal). It REPLACES the
   *   whole rotation, on any entity.
   * - 4 args: a quaternion (x, y, z, w). A 2D entity keeps only its angle
   *   about Z (a tilt off that axis is ignored).
   *
   * On a physics body both forms reposition the body (momentum kept), like
   * `position()`, also in the frame that creates it. Rapier is 2D: it keeps
   * only the angle about Z, so a tilt from the quaternion form is dropped at
   * the next physics step.
   *
   * On a spot or directional light it aims the light, on a sprite light it
   * turns its square and its cookie (see {@link LightType}).
   */
  rotation(): [number, number, number, number];
  rotation(angleOrQx: number, qy?: number, qz?: number, qw?: number): this;
  rotation(
    angleOrQx?: number,
    qy?: number,
    qz?: number,
    qw?: number,
  ): this | [number, number, number, number] {
    if (angleOrQx === undefined) return this.getRotation();
    this.check();
    if (qy === undefined) {
      this._rot2DAngle = angleOrQx;
      const half = angleOrQx * 0.5;
      this._rotX = 0;
      this._rotY = 0;
      this._rotZ = Math.sin(half);
      this._rotW = Math.cos(half);
      this._rotWriteTick = this.writeTick();
      this._producer!.setRotation2D(this._id, angleOrQx);
    } else {
      if (Math.abs(angleOrQx) > 1e-6 || Math.abs(qy) > 1e-6) this.ignoredOn2D('a tilted quaternion');
      this._rotX = angleOrQx;
      this._rotY = qy;
      this._rotZ = qz!;
      this._rotW = qw!;
      this._rot2DAngle = 2 * Math.atan2(qz!, qw!);
      this._rotWriteTick = this.writeTick();
      this._producer!.setRotation(this._id, angleOrQx, qy, qz!, qw!);
    }
    return this;
  }

  /** Set entity rotation with immediate visual feedback. */
  rotationImmediate(angleOrQx: number, qy?: number, qz?: number, qw?: number): this {
    this.check();
    if (qy === undefined) {
      this._rot2DAngle = angleOrQx;
      const half = angleOrQx * 0.5;
      this._rotX = 0;
      this._rotY = 0;
      this._rotZ = Math.sin(half);
      this._rotW = Math.cos(half);
      this._rotWriteTick = this.writeTick();
      this._producer!.setRotation2D(this._id, angleOrQx);
      this._immediateState?.setTransform(this._id, { rotZ: angleOrQx });
    } else {
      if (Math.abs(angleOrQx) > 1e-6 || Math.abs(qy) > 1e-6) this.ignoredOn2D('a tilted quaternion');
      this._rotX = angleOrQx;
      this._rotY = qy;
      this._rotZ = qz!;
      this._rotW = qw!;
      this._rot2DAngle = 2 * Math.atan2(qz!, qw!);
      this._rotWriteTick = this.writeTick();
      this._producer!.setRotation(this._id, angleOrQx, qy, qz!, qw!);
      this._immediateState?.setTransform(this._id, { rotation: [angleOrQx, qy, qz!, qw!] });
    }
    return this;
  }

  /** Set entity scale with immediate visual feedback. */
  scaleImmediate(sx: number, sy: number, sz = 1): this {
    this.check();
    if (sz !== 1) this.ignoredOn2D('scale sz');
    this._scaleX = sx;
    this._scaleY = sy;
    this._scaleZ = this._is2D ? 1 : sz;
    this._scaleWriteTick = this.writeTick();
    this._producer!.setScale(this._id, sx, sy, sz);
    this._immediateState?.setTransform(this._id, {
      scaleX: sx,
      scaleY: sy,
      ...(this._is2D ? {} : { scaleZ: sz }),
    });
    return this;
  }

  /** Set entity scale (sz defaults to 1; a 2D entity ignores it). Returns `this` for chaining. */
  scale(): [number, number, number];
  scale(sx: number, sy: number, sz?: number): this;
  scale(sx?: number, sy?: number, sz = 1): this | [number, number, number] {
    if (sx === undefined) return this.getScale();
    this.check();
    if (sz !== 1) this.ignoredOn2D('scale sz');
    this._scaleX = sx;
    this._scaleY = sy!;
    this._scaleZ = this._is2D ? 1 : sz;
    this._scaleWriteTick = this.writeTick();
    this._producer!.setScale(this._id, sx, sy!, sz);
    return this;
  }

  /**
   * The z of a 2D entity (`spawn({ mode: '2d' })`), which has none of its own:
   * a distance into the screen, drawn at z = -depth, so a larger depth is
   * behind. With the default camera (near -1, far 1000) it is visible from -1
   * to 1000. A child's depth is relative to its parent's, like its position
   * (a physics body's pose is world: its depth too). It orders opaque sprites
   * through the depth test, and transparent ones by a GPU sort, back to front
   * by world z. At the SAME depth, two overlapping OPAQUE sprites are drawn in
   * no defined order; two transparent ones by id, the higher id in front (the
   * newest entity only while ids are fresh); an opaque one hides a transparent
   * one. Give sprites different depths to order them. On a 2D light it orders
   * the light list (round step 7): within a blend class the larger depth is
   * drawn first and the smaller one on top, the higher id at equal depths (see
   * {@link LightBlendMode}); a point, spot or sprite light whose world depth
   * (its own, composed with its parents' for a child) is outside −1 − range to
   * 1000 + range (the default camera; range·√2 for a sprite light) is culled
   * and lights nothing. On a 3D
   * entity, which takes its z from `position()`, it is ignored (a warning in
   * dev builds). Returns `this`.
   */
  depth(): number;
  depth(d: number): this;
  depth(d?: number): this | number {
    if (d === undefined) return this.getDepth();
    this.check();
    if (!this._is2D) this.ignored('depth()');
    if (this._is2D) {
      this._depthVal = d;
      this._depthWriteTick = this.writeTick();
    }
    this._producer!.setDepth(this._id, d);
    return this;
  }

  /**
   * Mark entity as transparent: alpha-blended, drawn after the opaque ones,
   * with no depth write, back to front by world z (at equal z the higher id
   * is in front). On a light it changes nothing on screen: every light is
   * drawn from one list, in the order of {@link LightBlendMode} (round step
   * 7). Returns `this`.
   */
  transparent(): this {
    this.check();
    this._transparentVal = true;
    this._transWriteTick = this.writeTick();
    this._producer!.setTransparent(this._id, 1);
    return this;
  }

  /** Mark entity as opaque (default: depth-write opaque pass bucketed by primitive type, drawn before transparents). Returns `this` for chaining. */
  opaque(): this {
    this.check();
    this._transparentVal = false;
    this._transWriteTick = this.writeTick();
    this._producer!.setTransparent(this._id, 0);
    return this;
  }

  /** Set entity active state (`FLAG_ACTIVE`). Inactive entities skip simulation systems cleanly. Returns `this`. */
  active(): boolean;
  active(flag: boolean): this;
  active(flag?: boolean): this | boolean {
    if (flag === undefined) return this.getActive();
    this.check();
    this._activeVal = flag;
    this._producer!.setActive(this._id, flag);
    return this;
  }

  /** Set per-entity visibility (`renderMeta` bit 7). Hidden entities skip draw, lighting/shadows, and picking. Returns `this` for chaining. */
  visible(): boolean;
  visible(flag: boolean): this;
  visible(flag?: boolean): this | boolean {
    if (flag === undefined) return this.getVisible();
    this.check();
    this._visibleVal = flag;
    this._visWriteTick = this.writeTick();
    this._producer!.setVisible(this._id, flag);
    return this;
  }

  /** Hide this entity (`visible(false)`). Returns `this` for chaining. */
  hide(): this {
    return this.visible(false);
  }

  /** Show this entity (`visible(true)`). Returns `this` for chaining. */
  show(): this {
    return this.visible(true);
  }

  /**
   * Set the entity's texture: a handle from `engine.loadTexture()`. A quad or
   * a bezier shows the image upright in its local frame (round step 8): its
   * first row along local +y, its first column along local −x; a line shows
   * it as a quad turned along start→end, its first row on the left of the
   * direction. An MSDF glyph takes its atlas rect instead (`atlasU0`…`atlasV1`,
   * see `PRIM_PARAMS_SCHEMA`). On a sprite light it is the cookie, the light's
   * shape: await the handle before the spawn chain, not inside it (see
   * {@link LightType}). Returns `this` for chaining.
   */
  texture(): TextureHandle;
  texture(handle: TextureHandle): this;
  texture(handle?: TextureHandle): this | TextureHandle {
    if (handle === undefined) return this.getTexture();
    this.check();
    this._texHandle = handle;
    this._texWriteTick = this.writeTick();
    this._producer!.setTextureLayer(this._id, handle);
    return this;
  }

  /** Set normalized texture UV sub-rectangle `[u0, v0, u1, v1]` for Quad sprites (top-left origin). Returns `this`. */
  uvRect(u0: number, v0: number, u1: number, v1: number): this {
    this.check();
    this._producer!.setPrimParams0(this._id, u0, v0, u1, v1);
    return this;
  }

  /** Select cell `(col, row)` in a `cols × rows` sprite sheet, optionally composed inside `baseRect`. Returns `this`. */
  spriteFrame(col: number, row: number, cols: number, rows: number, baseRect?: UvRect): this {
    const [u0, v0, u1, v1] = gridFrameUv(col, row, cols, rows, baseRect);
    return this.uvRect(u0, v0, u1, v1);
  }

  /** Set multiplicative Quad RGB tint (and optional alpha, otherwise preserving existing `alpha()`). Returns `this`. */
  tint(): [number, number, number, number];
  tint(r: number, g: number, b: number, a?: number): this;
  tint(r?: number, g?: number, b?: number, a?: number): this | [number, number, number, number] {
    if (r === undefined) return this.getTint();
    this.check();
    this._tintR = r;
    this._tintG = g!;
    this._tintB = b!;
    if (a !== undefined) this._tintA = a;
    this._tintWriteTick = this.writeTick();
    this.flushTint();
    return this;
  }

  /** Set entity opacity multiplier in `[0, 1]` (hierarchical, all primitives). Returns `this`. */
  alpha(): number;
  alpha(a: number): this;
  alpha(a?: number): this | number {
    if (a === undefined) return this.getAlpha();
    this.check();
    this._alphaVal = Math.max(0, Math.min(1, a));
    this._alphaWriteTick = this.writeTick();
    this._producer!.setAlpha(this._id, a);
    return this;
  }

  /** Set local rotation/scale pivot offset in entity-local units. Returns `this`. */
  pivot(): [number, number];
  pivot(px: number, py: number): this;
  pivot(px?: number, py?: number): this | [number, number] {
    if (px === undefined) return this.getPivot();
    this.check();
    this._pivotX = px;
    this._pivotY = py!;
    this._producer!.setAnchor(this._id, px, py!);
    return this;
  }

  /**
   * Set normalized `[0..1]` centered anchor (`(0.5, 0.5)` = entity center,
   * `(0, 0)` = bottom-left `(-0.5, -0.5)`). Returns `this`.
   */
  anchor(): [number, number];
  anchor(ax: number, ay: number): this;
  anchor(ax?: number, ay?: number): this | [number, number] {
    if (ax === undefined) return this.getAnchor();
    this.check();
    this._pivotX = ax - 0.5;
    this._pivotY = ay! - 0.5;
    this._producer!.setAnchor(this._id, ax - 0.5, ay! - 0.5);
    return this;
  }

  /** Set 2D skew angles `[kx, ky]` in radians (`tan(kx)`, `tan(ky)`). Returns `this`. */
  skew(): [number, number];
  skew(kx: number, ky: number): this;
  skew(kx?: number, ky?: number): this | [number, number] {
    if (kx === undefined) return this.getSkew();
    this.check();
    this._skewX = kx;
    this._skewY = ky!;
    this._producer!.setSkew(this._id, kx, ky!);
    return this;
  }

  private flushTint(): void {
    // [0, 0, 0, 0] in primParams means uninitialized (neutral white in quad.wgsl),
    // so encode explicit (0, 0, 0, 0) with sentinel a = -1 while keeping _tintA = 0.
    const a = (this._tintR === 0 && this._tintG === 0 && this._tintB === 0 && this._tintA === 0)
      ? -1
      : this._tintA;
    this._producer!.setPrimParams1(this._id, this._tintR, this._tintG, this._tintB, a);
  }

  /** Set entity mesh handle. Returns `this` for chaining. */
  mesh(): number;
  mesh(handle: number): this;
  mesh(handle?: number): this | number {
    if (handle === undefined) return this.getMesh();
    this.check();
    this._meshHandle = handle;
    this._meshWriteTick = this.writeTick();
    this._producer!.setMeshHandle(this._id, handle);
    return this;
  }

  /** Set entity render primitive. Returns `this` for chaining. */
  primitive(): number;
  primitive(value: number): this;
  primitive(value?: number): this | number {
    if (value === undefined) return this.getPrimitive();
    this.check();
    this._primType = value;
    this._primWriteTick = this.writeTick();
    if (value < 7) {
      this._releaseOwnedVectorResources();
      this._hierarchyHooks?.onSetMeshHandle?.(this._id, 0);
    }
    this._producer!.setRenderPrimitive(this._id, value);
    this._hierarchyHooks?.onSetCustomPrimType?.(this._id, value);
    return this;
  }

  /** Set per-entity blend mode in linear premultiplied HDR space (C4.1). Returns `this`. */
  blendMode(mode: BlendModeName): this {
    this.check();
    const modeId = BLEND_MODE_IDS[mode] ?? 0;
    if (modeId !== 0) {
      this._transparentVal = true;
      this._transWriteTick = this.writeTick();
    }
    this._producer!.setBlendMode(this._id, modeId);
    this._hierarchyHooks?.onSetBlendMode?.(this._id, modeId);
    return this;
  }

  /** Set opaque alpha-cutout threshold in `(0, 1]` (or `0` to disable, C4.1). Returns `this`. */
  alphaTest(threshold: number): this {
    this.check();
    this._producer!.setAlphaTest(this._id, threshold);
    this._hierarchyHooks?.onSetAlphaTest?.(this._id, threshold);
    return this;
  }

  /** Set hierarchical canvas-space scissor rectangle in pixels (C4.1). Returns `this`. */
  clipRect(rect: ClipRect): this {
    this.check();
    this._hierarchyHooks?.onSetClipRect?.(this._id, rect);
    return this;
  }

  /** Remove per-entity scissor rectangle (C4.1). Returns `this`. */
  clearClipRect(): this {
    this.check();
    this._hierarchyHooks?.onSetClipRect?.(this._id, null);
    return this;
  }

  /** Configure entity as a depth-stencil mask writer with reference value `ref` (C4.1). Returns `this`. */
  stencilMask(ref: number, opts?: { writeColor?: boolean }): this {
    this.check();
    this._hierarchyHooks?.onSetStencil?.(this._id, {
      mode: 'write',
      ref,
      writeColor: opts?.writeColor ?? false,
    });
    return this;
  }

  /** Configure entity to draw only where stencil passes `'equal'` or `'not-equal'` against `ref` (C4.1). Returns `this`. */
  stencilTest(mode: 'equal' | 'not-equal', ref: number): this {
    this.check();
    this._hierarchyHooks?.onSetStencil?.(this._id, {
      mode,
      ref,
      writeColor: true,
    });
    return this;
  }

  /** Clear depth-stencil override on this entity (C4.1). Returns `this`. */
  clearStencil(): this {
    this.check();
    this._hierarchyHooks?.onSetStencil?.(this._id, null);
    return this;
  }

  /** Sample a second texture's alpha channel as an opacity mask (`0` to clear, C4.1). Returns `this`. */
  alphaMask(texHandle: TextureHandle | 0): this {
    this.check();
    this._hierarchyHooks?.onSetAlphaMask?.(this._id, texHandle);
    return this;
  }

  /** Bind a registered declarative material ID (`0` for default material, C4.1/C4.5). Returns `this`. */
  material(materialId: number): this {
    this.check();
    this._hierarchyHooks?.onSetMaterial?.(this._id, materialId);
    return this;
  }

  /** Set parent entity for scene graph hierarchy. Returns `this` for chaining. */
  parent(): number | null;
  parent(parentId: number): this;
  parent(parentId?: number): this | number | null {
    if (parentId === undefined) return this.getParent();
    this.check();
    this._shadowParentId = parentId;
    this._producer!.setParent(this._id, parentId);
    this._immediateState?.setParent(this._id, parentId);
    this._hierarchyHooks?.onSetParent?.(this._id, parentId);
    return this;
  }

  /**
   * Remove this entity from its parent.
   * When `{ keepWorldTransform: true }` is passed, promotes current world pose into
   * local coordinates inside WASM before detaching. Returns `this` for chaining.
   */
  unparent(options?: { keepWorldTransform?: boolean }): this {
    this.check();
    this._shadowParentId = 0xFFFFFFFF;
    if (options?.keepWorldTransform) {
      this._posWriteTick = -1;
      this._rotWriteTick = -1;
      this._scaleWriteTick = -1;
      this._depthWriteTick = -1;
      this._producer!.unparentKeepWorld(this._id);
      this._immediateState?.clear(this._id);
    } else {
      this._producer!.setParent(this._id, 0xFFFFFFFF);
      this._immediateState?.setParent(this._id, 0xFFFFFFFF);
    }
    this._hierarchyHooks?.onSetParent?.(this._id, 0xFFFFFFFF);
    return this;
  }

  // ── State Readback Getters ──────────────────────────────────

  /** Local position `[x, y, z]` (for unparented entities, reflects live WASM state post-tick). */
  getPosition(): [number, number, number] {
    this.check();
    if (!this.hasParent() && this.prefersLive(this._posWriteTick)) {
      const live = this.liveSlot()!;
      const off = live.slot * 16;
      return [live.state.transforms[off + 12], live.state.transforms[off + 13], live.state.transforms[off + 14]];
    }
    return [this._posX, this._posY, this._posZ];
  }

  /** World position `[x, y, z]` read from the latest uploaded GPU transform (falls back to shadow pre-tick). */
  getWorldPosition(): [number, number, number] {
    this.check();
    const live = this.liveSlot();
    if (live) {
      const off = live.slot * 16;
      return [live.state.transforms[off + 12], live.state.transforms[off + 13], live.state.transforms[off + 14]];
    }
    return [this._posX, this._posY, this._posZ];
  }

  /** Configured linear velocity `[vx, vy, vz]`. */
  getVelocity(): [number, number, number] {
    this.check();
    return [this._velX, this._velY, this._velZ];
  }

  /** Orientation quaternion `[x, y, z, w]` (reflects live GPU transform for unparented entities post-tick). */
  getRotation(): [number, number, number, number] {
    this.check();
    if (!this.hasParent() && this.prefersLive(this._rotWriteTick)) {
      const live = this.liveSlot()!;
      const m = live.state.transforms;
      const off = live.slot * 16;
      const sx = Math.hypot(m[off + 0], m[off + 1], m[off + 2]) || 1;
      const sy = Math.hypot(m[off + 4], m[off + 5], m[off + 6]) || 1;
      const sz = Math.hypot(m[off + 8], m[off + 9], m[off + 10]) || 1;
      return mat3ToQuaternion(
        m[off + 0] / sx, m[off + 4] / sy, m[off + 8] / sz,
        m[off + 1] / sx, m[off + 5] / sy, m[off + 9] / sz,
        m[off + 2] / sx, m[off + 6] / sy, m[off + 10] / sz,
      );
    }
    return [this._rotX, this._rotY, this._rotZ, this._rotW];
  }

  /** Z-axis rotation angle in radians (`[-π, π]`). */
  getRotation2D(): number {
    this.check();
    if (!this.hasParent() && this.prefersLive(this._rotWriteTick)) {
      const live = this.liveSlot()!;
      const off = live.slot * 16;
      return Math.atan2(live.state.transforms[off + 1], live.state.transforms[off + 0]);
    }
    return this._rot2DAngle;
  }

  /** Scale `[sx, sy, sz]` (reflects live GPU transform for unparented entities post-tick). */
  getScale(): [number, number, number] {
    this.check();
    if (!this.hasParent() && this.prefersLive(this._scaleWriteTick)) {
      const live = this.liveSlot()!;
      const m = live.state.transforms;
      const off = live.slot * 16;
      return [
        Math.hypot(m[off + 0], m[off + 1], m[off + 2]),
        Math.hypot(m[off + 4], m[off + 5], m[off + 6]),
        Math.hypot(m[off + 8], m[off + 9], m[off + 10]),
      ];
    }
    return [this._scaleX, this._scaleY, this._scaleZ];
  }

  /** 2D draw depth (`-z` for unparented entities post-tick). */
  getDepth(): number {
    this.check();
    if (!this.hasParent() && this.prefersLive(this._depthWriteTick)) {
      const live = this.liveSlot()!;
      const d = -live.state.transforms[live.slot * 16 + 14];
      return d === 0 ? 0 : d;
    }
    return this._depthVal;
  }

  /** Visibility flag (reflects live `renderMeta` post-tick). */
  getVisible(): boolean {
    this.check();
    if (this.prefersLive(this._visWriteTick)) {
      const live = this.liveSlot()!;
      return (live.state.renderMeta[live.slot * 2 + 1] & RENDER_META_HIDDEN_BIT) === 0;
    }
    return this._visibleVal;
  }

  /** Active simulation flag. */
  getActive(): boolean {
    this.check();
    return this._activeVal;
  }

  /** Transparent pass flag (reflects live `renderMeta` post-tick). */
  getTransparent(): boolean {
    this.check();
    if (this.prefersLive(this._transWriteTick)) {
      const live = this.liveSlot()!;
      return (live.state.renderMeta[live.slot * 2 + 1] & RENDER_META_TRANSPARENT_BIT) !== 0;
    }
    return this._transparentVal;
  }

  /** Quad multiplicative tint `[r, g, b, a]`. */
  getTint(): [number, number, number, number] {
    this.check();
    if (this.prefersLive(this._tintWriteTick)) {
      const live = this.liveSlot()!;
      const base = live.slot * 8;
      const p = live.state.primParams;
      const r = p[base + 4], g = p[base + 5], b = p[base + 6], a = p[base + 7];
      if (r === 0 && g === 0 && b === 0 && a === 0) return [1, 1, 1, 1];
      return [r, g, b, Math.max(a, 0)];
    }
    return [this._tintR, this._tintG, this._tintB, this._tintA];
  }

  /** Effective entity opacity multiplier `[0, 1]` (reflects live `renderMeta[word0]` post-tick). */
  getAlpha(): number {
    this.check();
    if (this.prefersLive(this._alphaWriteTick)) {
      const live = this.liveSlot()!;
      const w0 = live.state.renderMeta[live.slot * 2];
      const inv = (w0 >>> RENDER_META0_ALPHA_SHIFT) & RENDER_META0_ALPHA_MASK;
      return (RENDER_META0_ALPHA_MASK - inv) / RENDER_META0_ALPHA_MASK;
    }
    return this._alphaVal;
  }

  /** Local pivot offset `[px, py]` in entity-local units. */
  getPivot(): [number, number] {
    this.check();
    return [this._pivotX, this._pivotY];
  }

  /** Normalized `[0..1]` centered anchor `[ax, ay]` (`pivot + 0.5`). */
  getAnchor(): [number, number] {
    this.check();
    return [this._pivotX + 0.5, this._pivotY + 0.5];
  }

  /** 2D skew angles `[kx, ky]` in radians. */
  getSkew(): [number, number] {
    this.check();
    return [this._skewX, this._skewY];
  }

  /** Bound texture handle (`texIndices[slot]` post-tick). */
  getTexture(): TextureHandle {
    this.check();
    if (this.prefersLive(this._texWriteTick)) {
      const live = this.liveSlot()!;
      return live.state.texIndices[live.slot] as TextureHandle;
    }
    return this._texHandle;
  }

  /** Bound mesh handle (`renderMeta[word0]` bits `0..15` post-tick). */
  getMesh(): number {
    this.check();
    if (this.prefersLive(this._meshWriteTick)) {
      const live = this.liveSlot()!;
      return live.state.renderMeta[live.slot * 2] & RENDER_META0_MESH_MASK;
    }
    return this._meshHandle;
  }

  /** Render primitive ID (`renderMeta[word1]` bits `0..6` post-tick). */
  getPrimitive(): number {
    this.check();
    if (this.prefersLive(this._primWriteTick)) {
      const live = this.liveSlot()!;
      return live.state.renderMeta[live.slot * 2 + 1] & RENDER_META_PRIM_TYPE_MASK;
    }
    return this._primType;
  }

  /** Parent entity ID or `null`. */
  getParent(): number | null {
    return this.parentId;
  }

  /** Copy of direct child entity IDs. */
  getChildren(): number[] {
    return this.children;
  }

  /**
   * Configure this entity as a line from (x0, y0) to (x1, y1), in the entity's
   * local units. `width` is in local units too — scaled by the entity and the
   * zoom like any primitive — unless `{ unit: 'px' }`: then it is texels of
   * the canvas backing store (`canvas.width`), the same at every zoom. With the
   * canvas sized at clientWidth × devicePixelRatio (as the harness does) those
   * are device pixels, and at devicePixelRatio 2 a 3 px line is 1.5 CSS pixels
   * wide: scale by `canvas.width / canvas.clientWidth` for a width in CSS
   * pixels. The culling radius follows the endpoints.
   * Returns `this` for chaining.
   */
  line(
    x0: number, y0: number, x1: number, y1: number, width: number,
    options?: {
      unit?: 'world' | 'px';
      color?: readonly [number, number, number] | readonly [number, number, number, number];
      cap?: VectorCap;
      dash?: readonly [number, number];
      dashOffset?: number;
    },
  ): this {
    this.check();
    this._releaseOwnedVectorResources();
    this._hierarchyHooks?.onSetCustomPrimType?.(this._id, 0);
    this._hierarchyHooks?.onSetMeshHandle?.(this._id, 0);
    const capId = options?.cap === 'round' ? 1 : options?.cap === 'square' ? 2 : 0;
    const flags = (options?.unit === 'px' ? 1 : 0) | (capId << 1);
    const dashLen = options?.dash?.[0] ?? 0;
    const gapLen = options?.dash?.[1] ?? 0;
    const tintPacked = options?.color ? packRgb24(options.color[0], options.color[1], options.color[2]) + 1 : 0;
    const dashOffset = options?.dashOffset ?? 0;
    this._producer!.setRenderPrimitive(this._id, RenderPrimitiveType.Line);
    this._producer!.setPrimParams0(this._id, x0, y0, x1, y1);
    this._producer!.setPrimParams1(this._id, width, dashLen, gapLen, flags);
    this._hierarchyHooks?.onSetExtraParams?.(this._id, tintPacked, dashOffset);
    if (options?.color?.[3] !== undefined && options.color[3] < 1) {
      this._producer!.setAlpha(this._id, options.color[3]);
      this.transparent();
    }
    if (capId !== 0 || dashLen > 0) {
      this.transparent();
    }
    return this;
  }

  /**
   * Configure this entity as a gradient (`linear`=0, `radial`=1, `conic`=2).
   * Accepts either `{ type, angle, stops: [stop0, stop1] }` or legacy
   * `(type, angle, params)` with 6 (`[s0Pos, r0, g0, b0, s1Pos, r1]`), 8
   * (`+ g1, b1`), or 10 (`[s0Pos, r0, g0, b0, a0, s1Pos, r1, g1, b1, a1]`) elements.
   */
  gradient(options: GradientOptions): this;
  gradient(type: number, angle: number, params: number[]): this;
  gradient(typeOrOptions: number | GradientOptions, angle = 0, params: number[] = []): this {
    this.check();
    let typeId: number;
    let gradAngle: number;
    let s0Pos = 0;
    let s1Pos = 1;
    let r0 = 0, g0 = 0, b0 = 0, a0 = 1;
    let r1 = 0, g1 = 0, b1 = 0, a1 = 1;

    if (typeof typeOrOptions === 'object') {
      typeId = typeof typeOrOptions.type === 'number'
        ? typeOrOptions.type
        : (GRADIENT_TYPE_IDS[typeOrOptions.type] ?? 0);
      gradAngle = typeOrOptions.angle ?? 0;
      const [st0, st1] = typeOrOptions.stops;
      s0Pos = st0.pos;
      [r0, g0, b0] = st0.color;
      a0 = st0.color[3] ?? 1;
      s1Pos = st1.pos;
      [r1, g1, b1] = st1.color;
      a1 = st1.color[3] ?? 1;
    } else {
      typeId = typeOrOptions;
      gradAngle = angle;
      if (params.length >= 10) {
        [s0Pos, r0, g0, b0, a0, s1Pos, r1, g1, b1, a1] = params;
      } else {
        s0Pos = params[0] ?? 0;
        r0 = params[1] ?? 0;
        g0 = params[2] ?? 0;
        b0 = params[3] ?? 0;
        s1Pos = params[4] ?? 0;
        r1 = params[5] ?? 0;
        g1 = params[6] ?? 0;
        b1 = params[7] ?? 0;
      }
    }

    this._releaseOwnedVectorResources();
    this._hierarchyHooks?.onSetCustomPrimType?.(this._id, 0);
    this._hierarchyHooks?.onSetMeshHandle?.(this._id, 0);
    this._producer!.setRenderPrimitive(this._id, RenderPrimitiveType.Gradient);
    this._producer!.setPrimParams0(this._id, typeId, gradAngle, s0Pos, s1Pos);
    this._producer!.setPrimParams1(this._id, packRgb24(r0, g0, b0), packRgb24(r1, g1, b1), a0, a1);
    return this;
  }

  /** Configure this entity as a box shadow. Returns `this` for chaining. */
  boxShadow(
    rectW: number, rectH: number, cornerRadius: number, blur: number,
    r: number, g: number, b: number, a: number,
    options?: { spread?: number; inset?: boolean },
  ): this {
    this.check();
    this._releaseOwnedVectorResources();
    this._hierarchyHooks?.onSetCustomPrimType?.(this._id, 0);
    this._hierarchyHooks?.onSetMeshHandle?.(this._id, 0);
    this._producer!.setRenderPrimitive(this._id, RenderPrimitiveType.BoxShadow);
    this._producer!.setPrimParams0(this._id, rectW, rectH, cornerRadius, blur);
    this._producer!.setPrimParams1(this._id, r, g, b, a);
    this._hierarchyHooks?.onSetExtraParams?.(this._id, options?.spread ?? 0, options?.inset ? 1 : 0);
    return this;
  }

  /** Configure this entity as a quadratic Bezier curve. Returns `this` for chaining. */
  bezier(p0x: number, p0y: number, p1x: number, p1y: number,
         p2x: number, p2y: number, width: number): this {
    this.check();
    this._releaseOwnedVectorResources();
    this._hierarchyHooks?.onSetCustomPrimType?.(this._id, 0);
    this._hierarchyHooks?.onSetMeshHandle?.(this._id, 0);
    this._producer!.setRenderPrimitive(this._id, RenderPrimitiveType.BezierPath);
    this._producer!.setPrimParams0(this._id, p0x, p0y, p1x, p1y);
    this._producer!.setPrimParams1(this._id, p2x, p2y, width, 0);
    return this;
  }

  // ── 2D Vector Primitives (C5.1) ──────────────────

  private _releaseOwnedVectorResources(): void {
    this._lutGen++;
    this._hierarchyHooks?.onDestroyText?.(this._id);
    if (this._ownedMeshHandle !== 0) {
      const mh = this._ownedMeshHandle;
      this._ownedMeshHandle = 0;
      this._hierarchyHooks?.onDestroyMesh?.(mh);
    }
    if (this._ownedLutHandle !== null) {
      const th = this._ownedLutHandle;
      this._ownedLutHandle = null;
      this._hierarchyHooks?.onReleaseOwnedTexture?.(th);
    }
  }

  private _applyOwnedMesh(mesh: MeshData): this {
    this._releaseOwnedVectorResources();
    const prim = RenderPrimitiveType.Mesh2D;
    this._primType = prim;
    this._primWriteTick = this.writeTick();
    this._producer!.setRenderPrimitive(this._id, prim);
    this._hierarchyHooks?.onSetCustomPrimType?.(this._id, prim);
    const created = this._hierarchyHooks?.onCreateMesh?.(mesh) ?? null;
    if (created) {
      this._ownedMeshHandle = created;
      this._hierarchyHooks?.onSetMeshHandle?.(this._id, created);
    } else {
      this._hierarchyHooks?.onSetMeshHandle?.(this._id, 0);
    }
    this.transparent();
    return this;
  }

  /** Configure this entity as an SDF rounded rectangle with per-corner radii and optional stroke (C5.1). */
  roundedRect(w: number, h: number, opts: RoundedRectOptions): this {
    this.check();
    this._releaseOwnedVectorResources();
    const r = opts.radii;
    const [rTL, rTR, rBR, rBL] = typeof r === 'number' ? [r, r, r, r] : r;
    const fill = opts.fill ?? [1, 1, 1, 1];
    const stroke = opts.stroke ?? [0, 0, 0, 0];
    const strokeW = opts.strokeWidth ?? 0;
    const prim = RenderPrimitiveType.RoundedRect;
    this._primType = prim;
    this._primWriteTick = this.writeTick();
    this._producer!.setRenderPrimitive(this._id, prim);
    this._hierarchyHooks?.onSetCustomPrimType?.(this._id, prim);
    this._hierarchyHooks?.onSetMeshHandle?.(this._id, 0);
    this._producer!.setPrimParams0(this._id, w, h, rTL, rTR);
    this._producer!.setPrimParams1(this._id, rBR, rBL, strokeW, packRgb24(fill[0], fill[1], fill[2]));
    this._hierarchyHooks?.onSetExtraParams?.(
      this._id,
      packRgb24(stroke[0], stroke[1], stroke[2]),
      packAlphaPair(fill[3], stroke[3]) + 1,
    );
    this.scale(w, h, this._scaleZ);
    this.transparent();
    return this;
  }

  private _applyCircleArc(rx: number, ry: number, modeId: 0 | 1 | 2, opts: CircleArcOptions = {}): this {
    this.check();
    this._releaseOwnedVectorResources();
    const safeRy = Math.max(1e-6, ry);
    const aspect = rx / safeRy;
    const outerNorm = 0.5;
    const innerNorm = opts.innerRadius !== undefined ? Math.max(0, (opts.innerRadius / Math.max(rx, safeRy)) * 0.5) : 0;
    const strokeW = opts.strokeWidth !== undefined ? Math.max(0, opts.strokeWidth / (2 * Math.max(rx, safeRy))) : 0;
    const fill = opts.fill ?? [1, 1, 1, 1];
    const stroke = opts.stroke ?? [0, 0, 0, 0];
    const startAngle = opts.startAngle ?? 0;
    const sweepAngle = opts.sweepAngle ?? Math.PI * 2;
    const prim = RenderPrimitiveType.CircleArc;
    this._primType = prim;
    this._primWriteTick = this.writeTick();
    this._producer!.setRenderPrimitive(this._id, prim);
    this._hierarchyHooks?.onSetCustomPrimType?.(this._id, prim);
    this._hierarchyHooks?.onSetMeshHandle?.(this._id, 0);
    this._producer!.setPrimParams0(this._id, outerNorm, innerNorm, startAngle, sweepAngle);
    this._producer!.setPrimParams1(
      this._id,
      strokeW,
      modeId,
      packRgb24(fill[0], fill[1], fill[2]),
      packRgb24(stroke[0], stroke[1], stroke[2]),
    );
    this._hierarchyHooks?.onSetExtraParams?.(this._id, packAlphaPair(fill[3], stroke[3]) + 1, aspect);
    this.scale(rx * 2, ry * 2, this._scaleZ);
    this.transparent();
    return this;
  }

  /** Configure this entity as an SDF circle or ring (C5.1). */
  circle(radius: number, opts?: CircleArcOptions): this {
    return this._applyCircleArc(radius, radius, 0, opts);
  }

  /** Configure this entity as an SDF ellipse (C5.1). */
  ellipse(rx: number, ry: number, opts?: CircleArcOptions): this {
    return this._applyCircleArc(rx, ry, 0, opts);
  }

  /** Configure this entity as an SDF stroked arc (C5.1). */
  arc(radius: number, startAngle: number, sweepAngle: number, opts?: CircleArcOptions): this {
    return this._applyCircleArc(radius, radius, 2, { ...opts, startAngle, sweepAngle });
  }

  /** Configure this entity as an SDF filled pie/sector (C5.1). */
  sector(radius: number, startAngle: number, sweepAngle: number, opts?: CircleArcOptions): this {
    return this._applyCircleArc(radius, radius, 1, { ...opts, startAngle, sweepAngle });
  }

  /** Configure this entity as a 9-slice textured panel (C5.1). */
  nineSlice(opts: NineSliceOptions): this {
    this.check();
    this._releaseOwnedVectorResources();
    const [srcL, srcR, srcT, srcB] = opts.insets;
    const [dstL, dstR, dstT, dstB] = opts.dstInsets ?? opts.insets;
    const prim = RenderPrimitiveType.NineSlice;
    this._primType = prim;
    this._primWriteTick = this.writeTick();
    this._producer!.setRenderPrimitive(this._id, prim);
    this._hierarchyHooks?.onSetCustomPrimType?.(this._id, prim);
    this._hierarchyHooks?.onSetMeshHandle?.(this._id, 0);
    this.texture(opts.texture);
    this._producer!.setPrimParams0(this._id, srcL, srcR, srcT, srcB);
    this._producer!.setPrimParams1(this._id, dstL, dstR, dstT, dstB);
    if (opts.tint) {
      this._hierarchyHooks?.onSetExtraParams?.(this._id, packRgb24(opts.tint[0], opts.tint[1], opts.tint[2]) + 1, opts.tint[3]);
    } else {
      this._hierarchyHooks?.onSetExtraParams?.(this._id, 0, 1);
    }
    return this;
  }

  /** Configure this entity as a multi-stop OkLab/linear LUT gradient with optional focal ellipse & SDF clip (C5.1). */
  gradient2(opts: Gradient2Options): this {
    this.check();
    this._releaseOwnedVectorResources();
    const typeId = opts.type === 'radial' ? 1 : opts.type === 'conic' ? 2 : 0;
    const clipId = opts.clipShape === 'rounded-rect' ? 1 : opts.clipShape === 'circle' ? 2 : 0;
    const lutWidth = Math.max(2, Math.floor(opts.lutWidth ?? 256));
    const lutBytes = rasterizeGradientLut(opts.stops, opts.interpolation ?? 'oklab', lutWidth, true);
    const prim = RenderPrimitiveType.Gradient2;
    this._primType = prim;
    this._primWriteTick = this.writeTick();
    this._producer!.setRenderPrimitive(this._id, prim);
    this._hierarchyHooks?.onSetCustomPrimType?.(this._id, prim);
    this._hierarchyHooks?.onSetMeshHandle?.(this._id, 0);
    this._producer!.setPrimParams0(
      this._id,
      typeId,
      opts.angle ?? 0,
      opts.focal?.[0] ?? 0.5,
      opts.focal?.[1] ?? 0.5,
    );
    this._producer!.setPrimParams1(
      this._id,
      opts.radius?.[0] ?? 0.5,
      opts.radius?.[1] ?? 0.5,
      clipId,
      opts.clipRadius ?? 0,
    );
    const first = opts.stops[0]?.color ?? [0, 0, 0, 1];
    const last = opts.stops[opts.stops.length - 1]?.color ?? first;
    this._hierarchyHooks?.onSetExtraParams?.(
      this._id,
      packRgb24(first[0], first[1], first[2]),
      packRgb24(last[0], last[1], last[2]),
    );
    const gen = this._lutGen;
    const syncHandle = this._hierarchyHooks?.onUploadGradientLut?.(lutBytes, lutWidth, (asyncHandle) => {
      if (!this._alive || this._lutGen !== gen) {
        this._hierarchyHooks?.onReleaseOwnedTexture?.(asyncHandle);
        return;
      }
      this._ownedLutHandle = asyncHandle;
      this.texture(asyncHandle);
    }) ?? null;
    if (syncHandle !== null) {
      this._ownedLutHandle = syncHandle;
      this.texture(syncHandle);
    }
    if (clipId !== 0 || opts.stops.some((s) => s.color[3] < 1)) {
      this.transparent();
    }
    return this;
  }

  /** Attach an externally managed `MeshHandle` to render as `Mesh2D` (type 11). Entity does not own the mesh. */
  mesh2D(handle: MeshHandle): this {
    this.check();
    this._releaseOwnedVectorResources();
    const prim = RenderPrimitiveType.Mesh2D;
    this._primType = prim;
    this._primWriteTick = this.writeTick();
    this._producer!.setRenderPrimitive(this._id, prim);
    this._hierarchyHooks?.onSetCustomPrimType?.(this._id, prim);
    this._hierarchyHooks?.onSetMeshHandle?.(this._id, handle);
    return this;
  }

  /** Build and attach an owned polyline Mesh2D with caps & joins (C5.1). */
  polyline(opts: PolylineOptions): this {
    this.check();
    const mesh = buildPolylineMesh(opts.points, {
      width: opts.width,
      color: opts.color,
      cap: opts.cap,
      join: opts.join,
      miterLimit: opts.miterLimit,
      closed: opts.closed,
    });
    return this._applyOwnedMesh(mesh);
  }

  /** Flatten and render an owned cubic Bézier curve as Mesh2D (C5.1). */
  cubicBezier(opts: CubicBezierOptions): this {
    this.check();
    const pts: Array<readonly [number, number]> = [opts.p0];
    flattenCubicBezier(opts.p0, opts.p1, opts.p2, opts.p3, opts.tolerance ?? 0.01, pts);
    const mesh = buildPolylineMesh(pts, {
      width: opts.width,
      color: opts.color,
      cap: opts.cap,
    });
    return this._applyOwnedMesh(mesh);
  }

  /** Triangulate and render an owned polygon with optional holes and stroke as Mesh2D (C5.1). */
  polygon(opts: PolygonOptions): this {
    this.check();
    const parts: MeshData[] = [];
    if (opts.fill && opts.fill[3] > 0) {
      parts.push(buildPolygonMesh(opts.outer, opts.holes ?? [], opts.fill));
    }
    if (opts.stroke && opts.stroke[3] > 0 && (opts.strokeWidth ?? 0) > 0) {
      parts.push(buildPolylineMesh(opts.outer, {
        width: opts.strokeWidth,
        color: opts.stroke,
        join: opts.join,
        closed: true,
      }));
      for (const hole of opts.holes ?? []) {
        parts.push(buildPolylineMesh(hole, {
          width: opts.strokeWidth,
          color: opts.stroke,
          join: opts.join,
          closed: true,
        }));
      }
    }
    if (parts.length === 0) {
      return this._applyOwnedMesh({ vertices: new Float32Array(0), indices: new Uint16Array(0) });
    }
    if (parts.length === 1) {
      return this._applyOwnedMesh(parts[0]);
    }
    let totalVerts = 0;
    let totalInds = 0;
    for (const p of parts) {
      totalVerts += p.vertices.length / 8;
      totalInds += p.indices.length;
    }
    const vertices = new Float32Array(totalVerts * 8);
    const indices = totalVerts > 65535 ? new Uint32Array(totalInds) : new Uint16Array(totalInds);
    let vOff = 0;
    let iOff = 0;
    for (const p of parts) {
      vertices.set(p.vertices, vOff * 8);
      for (let k = 0; k < p.indices.length; k++) {
        indices[iOff + k] = p.indices[k] + vOff;
      }
      vOff += p.vertices.length / 8;
      iOff += p.indices.length;
    }
    return this._applyOwnedMesh({ vertices, indices });
  }

  /** Attach or update managed MSDF/dynamic text rendered as pooled child glyph entities (C5.2). */
  text(content: string | readonly TextSpan[], opts?: TextOptions): this {
    this.check();
    this._hierarchyHooks?.onSetText?.(this._id, content, opts);
    return this;
  }

  /** Parse, triangulate/stroke, and render an owned SVG path string as Mesh2D (C5.1). */
  svgPath(opts: SvgPathOptions): this {
    this.check();
    const mesh = buildSvgPathMesh(opts);
    return this._applyOwnedMesh(mesh);
  }

  // ── Physics ──────────────────────────────────────

  /** Create a rigid body for this entity. Returns `this` for chaining. */
  rigidBody(type: ExtendedBodyType): this {
    this.check();
    const bodyTypeMap: Record<ExtendedBodyType, number> = {
      dynamic: 0,
      static: 1,
      kinematic: 2,
      kinematicVelocity: 3,
    };
    this._producer!.createRigidBody(this._id, bodyTypeMap[type]);
    return this;
  }

  // ── C6.2: Rapier2D 2.0 fluent body / collider / joint / character extensions ──

  linearVelocity(vx: number, vy: number): this {
    this.check();
    this._producer!.setLinearVelocity(this._id, vx, vy);
    return this;
  }

  angularVelocity(av: number): this {
    this.check();
    this._producer!.setAngularVelocity(this._id, av);
    return this;
  }

  lockedAxes(axes: { x?: boolean; y?: boolean; rotation?: boolean }): this {
    this.check();
    const bits = (axes.x ? 1 : 0) | (axes.y ? 2 : 0) | (axes.rotation ? 4 : 0);
    this._producer!.setLockedAxes(this._id, bits);
    return this;
  }

  applyForceAtPoint(fx: number, fy: number, px: number, py: number): this {
    this.check();
    this._producer!.applyForceAtPoint(this._id, fx, fy, px, py);
    return this;
  }

  applyImpulseAtPoint(ix: number, iy: number, px: number, py: number): this {
    this.check();
    this._producer!.applyImpulseAtPoint(this._id, ix, iy, px, py);
    return this;
  }

  additionalMassProperties(mass: number, comX = 0, comY = 0, inertia = 0): this {
    this.check();
    this._producer!.setAdditionalMassProperties(this._id, mass, comX, comY, inertia);
    return this;
  }

  canSleep(enabled: boolean): this {
    this.check();
    this._producer!.setBodyFlags(this._id, 0, enabled ? 1 : 0);
    return this;
  }

  sleep(): this {
    this.check();
    this._producer!.setBodyFlags(this._id, 1, 0);
    return this;
  }

  wakeUp(): this {
    this.check();
    this._producer!.setBodyFlags(this._id, 1, 1);
    return this;
  }

  bodyEnabled(enabled: boolean): this {
    this.check();
    this._producer!.setBodyFlags(this._id, 2, enabled ? 1 : 0);
    return this;
  }

  dominanceGroup(group: number): this {
    this.check();
    this._producer!.setBodyFlags(this._id, 3, group & 0xff);
    return this;
  }

  softCcdPrediction(distance: number): this {
    this.check();
    this._producer!.setBodyFlags(this._id, 4, 0, distance);
    return this;
  }

  bodyType(type: ExtendedBodyType): this {
    this.check();
    const map: Record<ExtendedBodyType, number> = {
      dynamic: 0,
      static: 1,
      kinematic: 2,
      kinematicVelocity: 3,
    };
    this._producer!.setBodyFlags(this._id, 5, map[type]);
    return this;
  }

  colliderEx(config: ColliderExConfig): this {
    this.check();
    const kind = PHYSICS_SHAPE_KIND[config.shape] ?? 0;
    const flags =
      (config.append ? 1 : 0) |
      (config.standalone ? 2 : 0) |
      (config.oneWay ? 4 : 0) |
      (config.conveyor ? 8 : 0);
    const ev = (config.events?.collision ? 1 : 0) | (config.events?.contactForce ? 2 : 0);
    this._producer!.createColliderEx(
      this._id,
      kind,
      flags,
      ev,
      config.sensor ?? false,
      config.p0 ?? 0,
      config.p1 ?? 0,
      config.aux ?? 0,
      config.extra,
    );
    return this;
  }

  frictionCombineRule(friction: number, rule: CombineRule, colliderIndex = 0): this {
    this.check();
    this._producer!.setColliderMaterialEx(this._id, 0, COMBINE_RULE_IDS[rule], colliderIndex, friction);
    return this;
  }

  restitutionCombineRule(restitution: number, rule: CombineRule, colliderIndex = 0): this {
    this.check();
    this._producer!.setColliderMaterialEx(this._id, 1, COMBINE_RULE_IDS[rule], colliderIndex, restitution);
    return this;
  }

  colliderOffset(x: number, y: number, rot = 0, colliderIndex = 0): this {
    this.check();
    this._producer!.setColliderMaterialEx(this._id, 4, 0, colliderIndex, x, y, rot);
    return this;
  }

  contactForceThreshold(threshold: number, colliderIndex = 0): this {
    this.check();
    this._producer!.setColliderMaterialEx(this._id, 5, 0, colliderIndex, threshold);
    return this;
  }

  contactSkin(skin: number, colliderIndex = 0): this {
    this.check();
    this._producer!.setColliderMaterialEx(this._id, 6, 0, colliderIndex, skin);
    return this;
  }

  oneWayPlatform(nx: number, ny: number, enabled = true, colliderIndex = 0): this {
    this.check();
    this._producer!.setColliderMaterialEx(this._id, 8, enabled ? 1 : 0, colliderIndex, nx, ny);
    return this;
  }

  conveyor(speed: number, colliderIndex = 0): this {
    this.check();
    this._producer!.setColliderMaterialEx(this._id, 9, 0, colliderIndex, speed);
    return this;
  }

  collisionGroups32(membership: number, filter: number): this {
    this.check();
    this._producer!.setCollisionGroups32(this._id, membership, filter);
    return this;
  }

  solverGroups32(membership: number, filter: number): this {
    this.check();
    this._producer!.setSolverGroups32(this._id, membership, filter);
    return this;
  }

  distanceJoint(target: EntityHandle | number, distance: number): JointHandle {
    this.check();
    const targetId = typeof target === 'number' ? target : target._id;
    return this._producer!.createJointEx(this._id, targetId, 5, distance);
  }

  pinSlotJoint(target: EntityHandle | number, axisAngleRad = 0): JointHandle {
    this.check();
    const targetId = typeof target === 'number' ? target : target._id;
    return this._producer!.createJointEx(this._id, targetId, 6, axisAngleRad);
  }

  characterConfigEx(config: CharacterControllerExConfig): this {
    this.check();
    const flags =
      (config.applyImpulsesToDynamic ? 1 : 0) |
      (config.followMovingPlatform ? 2 : 0) |
      (config.offset !== undefined ? 4 : 0) |
      (config.offsetRelative ? 8 : 0) |
      (config.mass !== undefined ? 16 : 0);
    this._producer!.setCharacterConfigEx(this._id, flags, config.offset ?? 0, config.mass ?? 1);
    return this;
  }

  /**
   * Create a collider for this entity. Returns `this` for chaining.
   *
   * Note the shape conventions differ: `box` takes FULL width/height, `capsule`
   * takes a HALF height plus a radius.
   *
   * The optional `opts` fields below (sensor, density, friction, restitution,
   * groups, events) are applied even when issued in the same batch as the
   * collider creation — they are staged onto the pending collider and consumed
   * when the Rapier collider is built.
   */
  collider(shape: 'circle', opts: { radius: number } & ColliderOptions): this;
  collider(shape: 'box', opts: { width: number; height: number } & ColliderOptions): this;
  collider(shape: 'capsule', opts: { halfHeight: number; radius: number } & ColliderOptions): this;
  collider(shape: 'segment', opts: { ax: number; ay: number; bx: number; by: number } & ColliderOptions): this;
  collider(shape: string, opts: Record<string, any> & ColliderOptions): this {
    this.check();
    applyColliderCommand(this._producer!, this._id, shape, opts);
    return this;
  }

  /**
   * Enable Rapier event reporting for this entity's collider.
   *
   * Colliders are created with events OFF for performance, so without this no
   * `onCollisionStart` / `onSensorEnter` / `onContactForce` callback can fire
   * for this entity.
   */
  colliderEvents(collision: boolean, contactForce = false): this {
    this.check();
    this._producer!.setColliderEvents(this._id, collision, contactForce);
    return this;
  }

  /**
   * Reposition this entity's physics body.
   *
   * `position()` alone is not enough for a body Rapier owns (dynamic or fixed):
   * the simulation writes its transform back every tick. Use this for respawns
   * and hard cuts; pass `zeroVelocity: false` to keep momentum.
   */
  teleport(x: number, y: number, rot = 0, zeroVelocity = true): this {
    this.check();
    this._producer!.teleportBody(this._id, x, y, rot, zeroVelocity);
    return this;
  }

  /**
   * Pin an explicit culling / hit-test radius.
   *
   * By default the radius is derived from the entity's world matrix each frame,
   * which is right for anything whose extents follow its scale. Pin it for
   * primitives whose visual size comes from `PrimitiveParams` instead (lines,
   * box shadows, bezier curves). Pass a negative value to go back to automatic.
   */
  boundingRadius(radius: number): this {
    this.check();
    this._producer!.setBoundingRadius(this._id, radius);
    return this;
  }

  /** Remove this entity's character controller, keeping the entity itself. */
  destroyCharacterController(): this {
    this.check();
    this._producer!.destroyCharacterController(this._id);
    return this;
  }

  /**
   * Override the character controller's "up" axis.
   *
   * Defaults to the opposite of gravity, which is what a platformer wants. Set
   * it explicitly for e.g. a top-down game with zero gravity.
   */
  characterUp(ux: number, uy: number): this {
    this.check();
    this._producer!.setCharacterUp(this._id, ux, uy);
    return this;
  }

  // ── Lighting (Phase 17) ──────────────────────────

  /**
   * Turn this entity into a 2D light.
   *
   * A light is an ordinary ECS entity, so it inherits position, hierarchy
   * (a torch parented to a character), spawn/despawn, frustum culling (for a
   * light, the cull's test, run on the CPU by the light list, round step 7),
   * snapshot and replay for free — which is why a point, spot or sprite
   * light's `range` also drives its culling radius (a sprite light's is
   * `range`·√2) rather than needing a separate call (global and directional
   * lights light the whole view and are never culled). Aim a spot or a sun,
   * and turn a sprite light, with `rotation()`. A sprite light takes its shape
   * from its texture, `.texture(cookie)` in the same turn as this call, either
   * order, with the handle awaited before the chain (`const cookie = await
   * engine.loadTexture(url)`), and lights nothing until it has one (see
   * {@link LightType}).
   *
   * Lights are drawn in one fixed order, described at {@link LightBlendMode}:
   * `add` and `sub` first, then `mix`, each back to front by world z, then by
   * id. A light's z orders and culls it, and never moves what it lights: a
   * root 2D light's z is −{@link EntityHandle.depth}, a child's its world z
   * (its depth composed with its parents'); a root 3D light's is the z of
   * `position()`, a child's its world z. Like any entity, a point, spot or
   * sprite light is culled, and lights nothing, when that world z is more than
   * its culling radius (`range`; `range`·√2 for a sprite light) outside the
   * camera's near-far span: with the default camera a 2D point or spot light's
   * world depth must stay within [−1 − range, 1000 + range], a 3D one's world
   * z within [−1000 − range, 1 + range]. Global and directional lights are
   * never culled.
   *
   * `color` and `energy` stay separate here on purpose. The GPU buffer gets
   * them premultiplied (that is what frees a `primParams` slot for
   * `shadowIntensity`), but the API keeps them apart because a 3D light will
   * need them apart, and because multiplying is lossy: once premultiplied you
   * cannot recover "which colour at what intensity" to show in an editor.
   */
  light(options: LightOptions): this {
    this.check();
    this._lightCone = applyLightCommand(this._producer!, this._id, options);
    if (options.sourceAngle !== undefined || options.shadowHardness !== undefined) {
      this._hierarchyHooks?.onSetLightShadowParams?.(
        this._id,
        options.sourceAngle ?? 0,
        options.shadowHardness ?? 0,
      );
    }
    return this;
  }

  /** Attach a tangent-space normal map texture handle for 2D lighting (C5.3). */
  normalMap(texHandle: TextureHandle | 0): this {
    this.check();
    this._hierarchyHooks?.onSetNormalMap?.(this._id, texHandle >>> 0);
    return this;
  }

  /** Attach an HDR emissive map texture handle and optional intensity multiplier (C5.3). */
  emissiveMap(texHandle: TextureHandle | 0, intensity = 1): this {
    this.check();
    this._hierarchyHooks?.onSetEmissiveMap?.(this._id, texHandle >>> 0, intensity);
    return this;
  }

  /** Set Blinn-Phong specular strength `[0..1]` and shininess `[1..255]` (C5.3). */
  specular(intensity: number, shininess = 32): this {
    this.check();
    const s = Math.min(255, Math.max(0, Math.round(intensity * 255)));
    const p = Math.min(255, Math.max(1, Math.round(shininess)));
    this._hierarchyHooks?.onSetSpecular?.(this._id, (s | (p << 8)) >>> 0);
    return this;
  }

  /** Override receiver light layer mask independently from occluder layers (C5.3). */
  receiverLayers(mask: number | undefined): this {
    this.check();
    this._hierarchyHooks?.onSetReceiverLayers?.(this._id, mask);
    return this;
  }

  /** Override shadow-caster occluder layer mask independently from receiver layers (C5.3). */
  occluderLayers(mask: number | undefined): this {
    this.check();
    this._hierarchyHooks?.onSetOccluderLayers?.(this._id, mask);
    return this;
  }

  /**
   * Shadow strength for this light: 0 casts none, 1 is fully opaque.
   *
   * Point, spot, directional and sprite lights (a sprite light casts from its
   * centre, like a point light of its range, whatever its cookie; a sun's
   * shadows are `range` world units long, see {@link LightType}). A shadowed
   * light that reads no SDF (range 0 or less; a sprite light without a
   * texture) casts no shadow and costs no shadow pass. A shadowed directional
   * light marches every texel of the light buffer once per light group its
   * layers reach. A global light never casts shadows in the lit backend: the
   * value is stored and ignored, and the renderer warns once in dev builds.
   * Use a directional light for a sun.
   *
   * Kept separate from `light()` because it is the one light parameter with a
   * real per-frame cost — `shadowIntensity > 0` is what switches on the sphere
   * march in the accumulation shader, so it is the knob you reach for.
   *
   * ⚠️ Unlike `lightLayers()`, this one is not stateless. `shadowIntensity` is
   * `primParams[7]` and `SetPrimParams1` writes four floats at once with no
   * spare bits to carry a preserve mask (`PrimitiveParams` are validated as
   * finite f32, so a bitfield smuggled into one would risk a NaN and be
   * rejected). So the cone and falloff are replayed from what `light()` last
   * put on this handle. Call it on the handle that configured the light — on a
   * fresh handle for an existing entity it replays defaults instead.
   */
  shadows(intensity: number): this {
    this.check();
    const [innerCos, outerCos, falloff] = this._lightCone;
    this._producer!.setPrimParams1(this._id, innerCos, outerCos, falloff, intensity);
    return this;
  }

  /**
   * Whether this entity is rasterised into the occluder seed, i.e. whether it
   * casts a shadow. Independent of `receivesLight()`. A light entity never
   * casts: a light's own shadows are {@link EntityHandle.shadows}.
   */
  castsShadow(enabled = true): this {
    this.check();
    this._producer!.setLightingFlags(this._id, enabled, null);
    return this;
  }

  /**
   * Whether this entity samples the light buffer. Off by default: an unlit
   * sprite skips the lookup entirely, which is the cheap path. Only quads and
   * gradients read the light buffer; on any other primitive the flag has no
   * effect.
   */
  receivesLight(enabled = true): this {
    this.check();
    this._producer!.setLightingFlags(this._id, null, enabled);
    return this;
  }

  /**
   * The light layers (16 bits) of this entity. One field, three roles:
   * - **light**: the layers it lights. Mask 0 lights nothing; `light()`
   *   defaults to 0xFFFF. Global and directional lights obey it too, so a
   *   masked global light is a per-layer ambient.
   * - **receiver** (`receivesLight()`): the ONE layer it belongs to, the lowest
   *   bit of the mask; mask 0 is layer 0. Extra bits are ignored (a warning,
   *   once). To light a receiver from several layers, put the bits on the
   *   lights instead: same image, no ambiguity about shadows.
   * - **occluder** (`castsShadow()`): the layers whose receivers it shadows.
   *   Mask 0 is every layer. It is absent from other layers' shadows.
   *
   * Layers that the same lights and casters reach share a light buffer, the
   * way Unity batches sorting layers (design 2026-09-26). Each distinct set of
   * casters costs a full SDF flood, about 1.8 ms at 1080p on an integrated
   * GPU, with no cap: `engine.lighting.groups` shows what splits them.
   *
   * The occluder's layers are keyed by RECEIVER layer, not by light (Godot's
   * `occluder_light_mask`); they agree when each light has one layer. A single
   * field cannot say "lit by layer A but shadowing for layer B", nor Godot's
   * "lit by L but not shadowed by L": use two lights for that.
   */
  lightLayers(mask: number): this {
    this.check();
    // null/null = preserve the stored shape and blend mode, change only the
    // mask. Stateless, so this works on any handle for the entity.
    this._producer!.setLightFlags(this._id, null, null, mask);
    return this;
  }

  /** Set gravity scale for this entity's rigid body. Returns `this` for chaining. */
  gravityScale(scale: number): this {
    this.check();
    this._producer!.setGravityScale(this._id, scale);
    return this;
  }

  /** Set linear damping for this entity's rigid body. Returns `this` for chaining. */
  linearDamping(damping: number): this {
    this.check();
    this._producer!.setLinearDamping(this._id, damping);
    return this;
  }

  /** Apply a continuous force (persists across physics steps until {@link resetForces} is called). Returns `this` for chaining. */
  applyForce(fx: number, fy: number): this {
    this.check();
    this._producer!.applyForce(this._id, fx, fy);
    return this;
  }

  /** Apply an instantaneous impulse. Returns `this` for chaining. */
  applyImpulse(ix: number, iy: number): this {
    this.check();
    this._producer!.applyImpulse(this._id, ix, iy);
    return this;
  }

  /** Apply an instantaneous angular (torque) impulse. Returns `this` for chaining. */
  applyTorqueImpulse(torqueImpulse: number): this {
    this.check();
    this._producer!.applyTorqueImpulse(this._id, torqueImpulse);
    return this;
  }

  /**
   * Apply an instantaneous angular (torque) impulse (`CommandType.ApplyTorque`).
   * Kept for compatibility; prefer {@link applyTorqueImpulse} for impulses or {@link addTorque} for continuous torque.
   * Returns `this` for chaining.
   */
  applyTorque(torqueImpulse: number): this {
    this.check();
    this._producer!.applyTorque(this._id, torqueImpulse);
    return this;
  }

  /** Apply a continuous torque (persists across physics steps until {@link resetForces} is called). Returns `this` for chaining. */
  addTorque(torque: number): this {
    this.check();
    this._producer!.addTorque(this._id, torque);
    return this;
  }

  /** Reset accumulated continuous forces and torques (does not clear linear or angular velocity). Returns `this` for chaining. */
  resetForces(): this {
    this.check();
    this._producer!.resetForces(this._id);
    return this;
  }

  // ── Joint API ───────────────────────────────────────

  /** Create a revolute (pin) joint. this=entityA, target=entityB. Returns JointHandle for motor/limits. */
  revoluteJoint(target: EntityHandle, opts?: { anchorAx?: number; anchorAy?: number }): JointHandle {
    this.check();
    this.checkTarget(target);
    return this._producer!.createRevoluteJoint(
      this._id, target.id, opts?.anchorAx ?? 0, opts?.anchorAy ?? 0,
    );
  }

  /** Create a prismatic (slider) joint. this=entityA, target=entityB. Returns JointHandle. */
  prismaticJoint(target: EntityHandle, opts?: { axisX?: number; axisY?: number }): JointHandle {
    this.check();
    this.checkTarget(target);
    return this._producer!.createPrismaticJoint(
      this._id, target.id, opts?.axisX ?? 1, opts?.axisY ?? 0,
    );
  }

  /** Create a fixed (weld) joint. this=entityA, target=entityB. Returns JointHandle. */
  fixedJoint(target: EntityHandle): JointHandle {
    this.check();
    this.checkTarget(target);
    return this._producer!.createFixedJoint(this._id, target.id);
  }

  /** Create a rope joint (max distance constraint). Returns JointHandle. */
  ropeJoint(target: EntityHandle, maxDist: number): JointHandle {
    this.check();
    this.checkTarget(target);
    return this._producer!.createRopeJoint(this._id, target.id, maxDist);
  }

  /** Create a spring joint (rest length constraint). Returns JointHandle. */
  springJoint(target: EntityHandle, restLength: number): JointHandle {
    this.check();
    this.checkTarget(target);
    return this._producer!.createSpringJoint(this._id, target.id, restLength);
  }

  // ── Character Controller API ─────────────────────────────────

  /** Mark this entity as character-controlled. Returns `this`. */
  characterController(): this {
    this.check();
    this._producer!.createCharacterController(this._id);
    return this;
  }

  /** Configure the character controller. Returns `this`. */
  characterConfig(config: CharacterControllerConfig): this {
    this.check();
    this._producer!.setCharacterConfig(this._id, config);
    return this;
  }

  /** Move the character by desired translation. Returns `this`. */
  moveCharacter(dx: number, dy: number): this {
    this.check();
    this._producer!.moveCharacter(this._id, dx, dy);
    return this;
  }

  /**
   * Get or set plugin data on this entity handle.
   * Data is stored per-key for the lifetime of the handle.
   *
   * @param key - Plugin-specific key (e.g., 'physics', 'ai').
   * @param value - If provided, sets the data and returns `this` for chaining.
   *                If omitted, returns the stored value or `undefined`.
   */
  data(key: string): unknown;
  data(key: string, value: unknown): this;
  data(key: string, value?: unknown): unknown | this {
    this.check();
    if (arguments.length === 1) {
      if (this._hierarchyHooks?.onDataGet) {
        return this._hierarchyHooks.onDataGet(this._id, key);
      }
      return this._data?.get(key);
    }
    if (this._hierarchyHooks?.onDataSet) {
      this._hierarchyHooks.onDataSet(this._id, key, value);
    } else {
      if (!this._data) this._data = new Map();
      this._data.set(key, value);
    }
    return this;
  }

  /**
   * Mark this handle dead during a parent's recursive despawn or world clear without
   * emitting an extra command or invoking `_onRelease`.
   * @internal
   */
  _markCascadeDestroyed(): void {
    if (!this._alive) return;
    this._releaseOwnedVectorResources();
    this._immediateState?.clear(this._id);
    this._alive = false;
    this._producer = null;
    this._immediateState = null;
    this._onRelease = null;
    this._hierarchyHooks = null;
    this._readback = null;
  }

  /** Destroy this entity and all of its descendants (`destroy({ recursive: true })`). */
  despawnRecursive(): void {
    this.destroy({ recursive: true });
  }

  /**
   * Destroy the entity: sends `DespawnEntity` (or `DespawnRecursive` when
   * `{ recursive: true }`) and marks the handle dead.
   * Idempotent — calling twice does not throw or send a second despawn.
   */
  destroy(options?: { recursive?: boolean }): void {
    if (!this._alive) return;
    if (options?.recursive) {
      const hook = this._hierarchyHooks?.onDestroyRecursive;
      if (hook) {
        this._releaseOwnedVectorResources();
        hook(this);
        return;
      }
      this._releaseOwnedVectorResources();
      this._immediateState?.clear(this._id);
      this._producer!.despawnRecursive(this._id);
      this._alive = false;
      this._producer = null;
      this._immediateState = null;
      this._hierarchyHooks = null;
      this._readback = null;
      const release = this._onRelease;
      this._onRelease = null;
      release?.(this);
      return;
    }
    this._releaseOwnedVectorResources();
    this._immediateState?.clear(this._id);
    this._producer!.despawnEntity(this._id);
    this._alive = false;
    this._producer = null;
    this._immediateState = null;
    this._hierarchyHooks = null;
    this._readback = null;
    const release = this._onRelease;
    this._onRelease = null;
    release?.(this);
  }

  /** Disposable protocol — same as `destroy()`. */
  [Symbol.dispose](): void {
    this.destroy();
  }

  // ── C7.3: Interaction & Picking metadata ─────────────────────────

  /** Control whether picking queries include this entity (default `true`). */
  pickable(enabled: boolean): this {
    this.check();
    this._hierarchyHooks?.onSetPickable?.(this._id, enabled);
    return this;
  }

  /** Enable or disable interactive pointer dispatching for this entity. */
  interactive(enabled = true): this {
    this.check();
    this._hierarchyHooks?.onSetInteractive?.(this._id, enabled);
    return this;
  }

  /** Set the 32-bit picking layer bitmask (default `1`). */
  hitLayer(mask: number): this {
    this.check();
    this._hierarchyHooks?.onSetHitLayer?.(this._id, mask);
    return this;
  }

  /** Set the CSS cursor displayed while hovering this interactive entity. */
  cursor(name: string | undefined): this {
    this.check();
    this._hierarchyHooks?.onSetCursor?.(this._id, name);
    return this;
  }

  /** Subscribe to a scene-graph pointer event on this entity (auto-marks it interactive). */
  onPointer(type: PointerEventType, fn: EntityPointerCallback): Unsubscribe {
    this.check();
    if (!this._hierarchyHooks?.onEntityPointer) {
      return () => {};
    }
    return this._hierarchyHooks.onEntityPointer(this._id, type, fn);
  }
}

/** Shared collider command builder used by {@link EntityHandle} and {@link RawAPI}. @internal */
export function applyColliderCommand(
  producer: BackpressuredProducer,
  id: number,
  shape: string,
  opts: Record<string, any> & ColliderOptions,
): void {
  if (shape === 'segment') {
    producer.createSegmentCollider(id, opts.ax, opts.ay, opts.bx, opts.by);
  } else {
    const shapeMap: Record<string, number> = { circle: 0, box: 1, capsule: 2 };
    const st = shapeMap[shape] ?? 0;
    let p0 = 0, p1 = 0, p2 = 0;
    switch (shape) {
      case 'circle': p0 = opts.radius; break;
      case 'box': p0 = opts.width; p1 = opts.height; break;
      case 'capsule': p0 = opts.halfHeight; p1 = opts.radius; break;
    }
    producer.createCollider(id, st, p0, p1, p2);
  }

  const o: ColliderOptions = opts;
  if (o.sensor !== undefined) producer.setColliderSensor(id, o.sensor);
  if (o.density !== undefined) producer.setColliderDensity(id, o.density);
  if (o.friction !== undefined) producer.setColliderFriction(id, o.friction);
  if (o.restitution !== undefined) producer.setColliderRestitution(id, o.restitution);
  if (o.groups !== undefined) producer.setCollisionGroups(id, o.groups.membership, o.groups.filter);
  const wantsEvents = o.events ?? (o.sensor === true ? { collision: true } : undefined);
  if (wantsEvents !== undefined) {
    producer.setColliderEvents(id, wantsEvents.collision ?? false, wantsEvents.contactForce ?? false);
  }
}

/** Shared light command builder used by {@link EntityHandle} and {@link RawAPI}. @internal */
export function applyLightCommand(
  producer: BackpressuredProducer,
  id: number,
  options: LightOptions,
): [number, number, number] {
  const [r, g, b] = normalizeColor(options.color ?? '#ffffff');
  const energy = options.energy ?? 1;
  const type = options.type ?? 'point';
  const range = type === 'directional'
    ? Math.max(-F32_MAX, Math.min(options.range ?? 100, F32_MAX))
    : options.range ?? 100;

  producer.setRenderPrimitive(id, RenderPrimitiveType.Light2D);
  producer.setLightFlags(
    id,
    LIGHT_TYPE_IDS[type],
    LIGHT_BLEND_IDS[options.blend ?? 'add'],
    options.layers ?? 0xffff,
  );
  producer.setPrimParams0(id, r * energy, g * energy, b * energy, range);
  const isSpot = type === 'spot';
  const innerCos = isSpot ? Math.cos(((options.innerAngle ?? 30) * Math.PI) / 180) : -1;
  const outerCos = isSpot ? Math.cos(((options.outerAngle ?? 45) * Math.PI) / 180) : -1;
  const falloff = options.falloff ?? 1;
  producer.setPrimParams1(id, innerCos, outerCos, falloff, options.shadowIntensity ?? 0);
  return [innerCos, outerCos, falloff];
}
