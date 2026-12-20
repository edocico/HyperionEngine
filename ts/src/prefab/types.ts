import type {
  BlendModeName,
  CircleArcOptions,
  ClipRect,
  CubicBezierOptions,
  Gradient2Options,
  MeshHandle,
  NineSliceOptions,
  PolygonOptions,
  PolylineOptions,
  RoundedRectOptions,
  SpawnOptions,
  SvgPathOptions,
  TextureHandle,
  VectorCap,
} from '../types';
import type { ColliderOptions, GradientOptions, LightOptions } from '../entity-handle';
import type {
  CharacterControllerConfig,
  CharacterControllerExConfig,
  ColliderExConfig,
  CombineRule,
  ExtendedBodyType,
} from '../physics-api';
import type { TextOptions } from '../text/text-manager';
import type { TextSpan } from '../text/text-layout';
import type { UvRect } from '../sprite-atlas';

/** Maximum nesting depth allowed for recursive prefab hierarchies and nested prefab references. */
export const MAX_PREFAB_DEPTH = 32;

/** Extended rigid-body configuration accepted on a {@link PrefabNode}. */
export interface PrefabRigidBodyObjectSpec {
  readonly type: ExtendedBodyType;
  readonly gravityScale?: number;
  readonly linearDamping?: number;
  readonly linearVelocity?: readonly [number, number];
  readonly angularVelocity?: number;
  readonly lockedAxes?: { readonly x?: boolean; readonly y?: boolean; readonly rotation?: boolean };
  readonly canSleep?: boolean;
  readonly enabled?: boolean;
  readonly dominanceGroup?: number;
  readonly softCcdPrediction?: number;
  readonly additionalMass?: {
    readonly mass: number;
    readonly comX?: number;
    readonly comY?: number;
    readonly inertia?: number;
  };
}

/** Rigid-body specification on a {@link PrefabNode}: shorthand type name or full object. */
export type PrefabRigidBodySpec = ExtendedBodyType | PrefabRigidBodyObjectSpec;

/** Shared extended collider modifiers applied after collider creation. */
export interface PrefabColliderModifiers {
  readonly frictionCombineRule?: { readonly friction: number; readonly rule: CombineRule; readonly colliderIndex?: number };
  readonly restitutionCombineRule?: { readonly restitution: number; readonly rule: CombineRule; readonly colliderIndex?: number };
  readonly offset?: { readonly x: number; readonly y: number; readonly rot?: number; readonly colliderIndex?: number };
  readonly contactForceThreshold?: { readonly threshold: number; readonly colliderIndex?: number };
  readonly contactSkin?: { readonly skin: number; readonly colliderIndex?: number };
  readonly oneWayPlatform?: { readonly nx: number; readonly ny: number; readonly enabled?: boolean; readonly colliderIndex?: number };
  readonly conveyor?: { readonly speed: number; readonly colliderIndex?: number };
  readonly collisionGroups32?: { readonly membership: number; readonly filter: number };
  readonly solverGroups32?: { readonly membership: number; readonly filter: number };
  readonly colliderEvents?: { readonly collision: boolean; readonly contactForce?: boolean };
}

/** Standard or extended collider specification on a {@link PrefabNode}. */
export type PrefabColliderSpec = (
  | ({ readonly shape: 'circle'; readonly radius: number } & ColliderOptions)
  | ({ readonly shape: 'box'; readonly width: number; readonly height: number } & ColliderOptions)
  | ({ readonly shape: 'capsule'; readonly halfHeight: number; readonly radius: number } & ColliderOptions)
  | ({ readonly shape: 'segment'; readonly ax: number; readonly ay: number; readonly bx: number; readonly by: number } & ColliderOptions)
  | { readonly kind: 'ex'; readonly config: ColliderExConfig }
) & PrefabColliderModifiers;

/** Joint specification connecting two named nodes inside a {@link PrefabTemplate}. */
export interface PrefabJointSpec {
  /** `'root'` or dot-path of a child node (e.g. `'turret'`, `'arm.lower'`). */
  readonly from: string;
  /** `'root'` or dot-path of a child node. */
  readonly to: string;
  readonly kind: 'revolute' | 'prismatic' | 'fixed' | 'rope' | 'spring' | 'distance' | 'pinSlot';
  readonly anchorAx?: number;
  readonly anchorAy?: number;
  readonly axisX?: number;
  readonly axisY?: number;
  readonly maxDist?: number;
  readonly restLength?: number;
  readonly distance?: number;
  readonly axisAngleRad?: number;
}

/** Line primitive spec on a {@link PrefabNode}. */
export interface PrefabLineSpec {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
  readonly width: number;
  readonly options?: {
    readonly unit?: 'world' | 'px';
    readonly color?: readonly [number, number, number] | readonly [number, number, number, number];
    readonly cap?: VectorCap;
    readonly dash?: readonly [number, number];
    readonly dashOffset?: number;
  };
}

/** Box shadow primitive spec on a {@link PrefabNode}. */
export interface PrefabBoxShadowSpec {
  readonly rectW: number;
  readonly rectH: number;
  readonly cornerRadius: number;
  readonly blur: number;
  readonly color: readonly [number, number, number, number];
  readonly spread?: number;
  readonly inset?: boolean;
}

/** Quadratic Bezier primitive spec on a {@link PrefabNode}. */
export interface PrefabBezierSpec {
  readonly p0: readonly [number, number];
  readonly p1: readonly [number, number];
  readonly p2: readonly [number, number];
  readonly width: number;
}

/** Character controller spec on a {@link PrefabNode}. */
export interface PrefabCharacterControllerSpec {
  readonly config?: CharacterControllerConfig;
  readonly configEx?: CharacterControllerExConfig;
  readonly up?: readonly [number, number];
}

/**
 * A single node in a Prefab 2.0 template.
 *
 * Supports recursive `children`, nested `prefab` references, transform/spatial
 * properties, rendering & composition flags, C5 vector primitives, lighting,
 * MSDF text, C6 Rapier2D physics, C7 picking/interaction metadata, and plugin data.
 */
export interface PrefabNode {
  /** Recursive named child nodes parented to this node. */
  children?: Record<string, PrefabNode>;
  /** Name of another registered prefab to instantiate at this node. */
  prefab?: string;
  /** Spawn overrides forwarded when instantiating a nested `prefab`. */
  prefabOverrides?: SpawnOverrides;

  // Transform & spatial
  /** z optional (0), as on `EntityHandle.position()`. */
  position?: readonly [number, number] | readonly [number, number, number];
  velocity?: readonly [number, number] | readonly [number, number, number];
  /** A number is uniform — (s, s, 1) on a 2D template; sz optional (1). */
  scale?: number | readonly [number, number] | readonly [number, number, number];
  /** Z-axis angle in radians, or quaternion `[qx, qy, qz, qw]`. */
  rotation?: number | readonly [number, number, number, number];
  depth?: number;
  pivot?: readonly [number, number];
  anchor?: readonly [number, number];
  skew?: readonly [number, number];
  boundingRadius?: number;

  // Rendering & composition
  visible?: boolean;
  active?: boolean;
  transparent?: boolean;
  texture?: TextureHandle;
  /** Optional asset key resolved via `engine.assets.get(textureKey)` when `texture` is omitted. */
  textureKey?: string;
  uvRect?: readonly [number, number, number, number];
  spriteFrame?: {
    readonly col: number;
    readonly row: number;
    readonly cols: number;
    readonly rows: number;
    readonly baseRect?: UvRect;
  };
  tint?: readonly [number, number, number] | readonly [number, number, number, number];
  alpha?: number;
  mesh?: number;
  mesh2D?: MeshHandle;
  primitive?: number;
  primParams?: Record<string, number>;
  blendMode?: BlendModeName;
  alphaTest?: number;
  clipRect?: ClipRect;
  stencilMask?: { readonly ref: number; readonly writeColor?: boolean };
  stencilTest?: { readonly mode: 'equal' | 'not-equal'; readonly ref: number };
  alphaMask?: TextureHandle | 0;
  material?: number;

  // Vector primitives (C5.1)
  line?: PrefabLineSpec;
  gradient?: GradientOptions;
  gradient2?: Gradient2Options;
  boxShadow?: PrefabBoxShadowSpec;
  bezier?: PrefabBezierSpec;
  roundedRect?: { readonly width: number; readonly height: number; readonly options: RoundedRectOptions };
  circle?: { readonly radius: number; readonly options?: CircleArcOptions };
  ellipse?: { readonly rx: number; readonly ry: number; readonly options?: CircleArcOptions };
  arc?: { readonly radius: number; readonly startAngle: number; readonly sweepAngle: number; readonly options?: CircleArcOptions };
  sector?: { readonly radius: number; readonly startAngle: number; readonly sweepAngle: number; readonly options?: CircleArcOptions };
  nineSlice?: NineSliceOptions;
  polyline?: PolylineOptions;
  cubicBezier?: CubicBezierOptions;
  polygon?: PolygonOptions;
  svgPath?: SvgPathOptions;

  // Lighting (Phase 17 / C5.3)
  light?: LightOptions;
  shadows?: number;
  castsShadow?: boolean;
  receivesLight?: boolean;
  lightLayers?: number;
  receiverLayers?: number;
  occluderLayers?: number;
  normalMap?: TextureHandle | 0;
  emissiveMap?: { readonly texture: TextureHandle | 0; readonly intensity?: number };
  specular?: { readonly intensity: number; readonly shininess?: number };

  // Text (C5.2)
  text?: { readonly content: string | readonly TextSpan[]; readonly options?: TextOptions };

  // Physics (C6)
  rigidBody?: PrefabRigidBodySpec;
  collider?: PrefabColliderSpec | readonly PrefabColliderSpec[];
  characterController?: boolean | PrefabCharacterControllerSpec;

  // Picking & Interaction (C7.3)
  pickable?: boolean;
  interactive?: boolean;
  hitLayer?: number;
  cursor?: string;

  // Metadata / plugin storage
  data?: Record<string, unknown>;
}

/**
 * A prefab template describing a root entity, optional named children
 * (flat or nested recursively under `root.children`), and optional joints.
 */
export interface PrefabTemplate {
  /** `'2d'` (default): the root and every child are Transform2D entities; pass `'3d'` for 3D entities. */
  mode?: SpawnOptions['mode'];
  root: PrefabNode;
  children?: Record<string, PrefabNode>;
  joints?: readonly PrefabJointSpec[];
}

/**
 * Overrides applied at spawn time.
 *
 * - `x`, `y`, `z`: convenience root position overrides (partial).
 * - `root`: arbitrary property overrides merged onto the root node.
 * - `nodes`: path-keyed overrides targeting descendants (e.g. `'turret'`, `'turret.muzzle'`).
 * - `children`: nested overrides merged onto direct/recursive children.
 */
export interface SpawnOverrides {
  x?: number;
  y?: number;
  z?: number;
  root?: Partial<PrefabNode>;
  nodes?: Record<string, Partial<PrefabNode>>;
  children?: Record<string, Partial<PrefabNode>>;
}

const VALID_BODY_TYPES = new Set<string>(['dynamic', 'static', 'kinematic', 'kinematicVelocity']);
const VALID_JOINT_KINDS = new Set<string>([
  'revolute',
  'prismatic',
  'fixed',
  'rope',
  'spring',
  'distance',
  'pinSlot',
]);
const VALID_COLLIDER_SHAPES = new Set<string>(['circle', 'box', 'capsule', 'segment']);

const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isVec2 = (v: unknown): boolean => Array.isArray(v) && v.length === 2;
const isVec23 = (v: unknown): boolean => Array.isArray(v) && (v.length === 2 || v.length === 3);
const isVec4 = (v: unknown): boolean => Array.isArray(v) && v.length === 4;

function assertAllFinite(arr: readonly unknown[], label: string): void {
  for (let i = 0; i < arr.length; i++) {
    if (!isFiniteNum(arr[i])) {
      throw new Error(`${label}[${i}] must be a finite number`);
    }
  }
}

function assertFiniteIfDefined(v: unknown, label: string): void {
  if (v !== undefined && !isFiniteNum(v)) {
    throw new Error(`${label} must be a finite number`);
  }
}

function assertValidChildName(name: string, path: string): void {
  if (name.length === 0 || name.includes('.') || name === 'root') {
    throw new Error(
      `Invalid child name '${name}' at ${path}: child names must be non-empty, cannot contain '.', and cannot be 'root'`,
    );
  }
}

/**
 * Validate a {@link PrefabTemplate}, throwing on structural, numeric, or depth errors.
 */
export function validateTemplate(template: PrefabTemplate): void {
  if (!template || !template.root) throw new Error('PrefabTemplate must have a root node');
  if (template.mode !== undefined && template.mode !== '2d' && template.mode !== '3d') {
    throw new Error(`PrefabTemplate mode must be '2d' or '3d', got '${String(template.mode)}'`);
  }
  validateNode(template.root, 'root', 0);

  if (template.children) {
    for (const [name, node] of Object.entries(template.children)) {
      assertValidChildName(name, 'children');
      if (template.root.children && Object.prototype.hasOwnProperty.call(template.root.children, name)) {
        throw new Error(`Duplicate colliding child key '${name}' defined in both root.children and children`);
      }
      validateNode(node, `children.${name}`, 1);
    }
  }

  if (template.joints !== undefined) {
    if (!Array.isArray(template.joints)) {
      throw new Error('PrefabTemplate.joints must be an array');
    }
    for (let i = 0; i < template.joints.length; i++) {
      validateJoint(template.joints[i], `joints[${i}]`);
    }
  }
}

function validateJoint(joint: PrefabJointSpec, path: string): void {
  if (!joint || typeof joint !== 'object') {
    throw new Error(`${path} must be an object`);
  }
  if (typeof joint.from !== 'string' || joint.from.length === 0) {
    throw new Error(`${path}.from must be a non-empty string`);
  }
  if (typeof joint.to !== 'string' || joint.to.length === 0) {
    throw new Error(`${path}.to must be a non-empty string`);
  }
  if (!VALID_JOINT_KINDS.has(joint.kind)) {
    throw new Error(`${path}.kind '${String(joint.kind)}' is not a valid joint kind`);
  }
  assertFiniteIfDefined(joint.anchorAx, `${path}.anchorAx`);
  assertFiniteIfDefined(joint.anchorAy, `${path}.anchorAy`);
  assertFiniteIfDefined(joint.axisX, `${path}.axisX`);
  assertFiniteIfDefined(joint.axisY, `${path}.axisY`);
  assertFiniteIfDefined(joint.maxDist, `${path}.maxDist`);
  assertFiniteIfDefined(joint.restLength, `${path}.restLength`);
  assertFiniteIfDefined(joint.distance, `${path}.distance`);
  assertFiniteIfDefined(joint.axisAngleRad, `${path}.axisAngleRad`);
}

function validateCollider(spec: PrefabColliderSpec, path: string): void {
  if (!spec || typeof spec !== 'object') {
    throw new Error(`${path} must be an object`);
  }
  if ('kind' in spec && spec.kind === 'ex') {
    if (!spec.config || typeof spec.config !== 'object') {
      throw new Error(`${path}.config must be an object`);
    }
    assertFiniteIfDefined(spec.config.p0, `${path}.config.p0`);
    assertFiniteIfDefined(spec.config.p1, `${path}.config.p1`);
    assertFiniteIfDefined(spec.config.aux, `${path}.config.aux`);
    return;
  }
  const std = spec as { shape?: string; radius?: number; width?: number; height?: number; halfHeight?: number; ax?: number; ay?: number; bx?: number; by?: number };
  if (!std.shape || !VALID_COLLIDER_SHAPES.has(std.shape)) {
    throw new Error(`${path}.shape must be 'circle', 'box', 'capsule', or 'segment'`);
  }
  if (std.shape === 'circle') {
    if (!isFiniteNum(std.radius) || std.radius <= 0) throw new Error(`${path}.radius must be a positive finite number`);
  } else if (std.shape === 'box') {
    if (!isFiniteNum(std.width) || std.width <= 0) throw new Error(`${path}.width must be a positive finite number`);
    if (!isFiniteNum(std.height) || std.height <= 0) throw new Error(`${path}.height must be a positive finite number`);
  } else if (std.shape === 'capsule') {
    if (!isFiniteNum(std.halfHeight) || std.halfHeight < 0) throw new Error(`${path}.halfHeight must be a non-negative finite number`);
    if (!isFiniteNum(std.radius) || std.radius <= 0) throw new Error(`${path}.radius must be a positive finite number`);
  } else if (std.shape === 'segment') {
    assertAllFinite([std.ax, std.ay, std.bx, std.by], `${path}.segment`);
  }
}

function validateNode(node: PrefabNode, path: string, depth: number): void {
  if (!node || typeof node !== 'object') {
    throw new Error(`${path} must be an object`);
  }
  if (depth > MAX_PREFAB_DEPTH) {
    throw new Error(`Prefab hierarchy exceeds maximum depth of ${MAX_PREFAB_DEPTH} at ${path}`);
  }

  if (node.prefab !== undefined && (typeof node.prefab !== 'string' || node.prefab.length === 0)) {
    throw new Error(`${path}.prefab must be a non-empty string`);
  }

  if (node.position !== undefined) {
    if (!isVec23(node.position)) throw new Error(`${path}.position must be [x, y] or [x, y, z]`);
    assertAllFinite(node.position, `${path}.position`);
  }
  if (node.velocity !== undefined) {
    if (!isVec23(node.velocity)) throw new Error(`${path}.velocity must be [vx, vy] or [vx, vy, vz]`);
    assertAllFinite(node.velocity, `${path}.velocity`);
  }
  if (node.scale !== undefined) {
    if (typeof node.scale === 'number') {
      if (!Number.isFinite(node.scale)) throw new Error(`${path}.scale must be a finite number`);
    } else if (isVec23(node.scale)) {
      assertAllFinite(node.scale, `${path}.scale`);
    } else {
      throw new Error(`${path}.scale must be a number, [sx, sy] or [sx, sy, sz]`);
    }
  }
  if (node.rotation !== undefined) {
    if (typeof node.rotation === 'number') {
      if (!Number.isFinite(node.rotation)) throw new Error(`${path}.rotation must be a finite number`);
    } else if (isVec4(node.rotation)) {
      assertAllFinite(node.rotation, `${path}.rotation`);
    } else {
      throw new Error(`${path}.rotation must be a number (radians) or quaternion [qx, qy, qz, qw]`);
    }
  }

  assertFiniteIfDefined(node.depth, `${path}.depth`);
  assertFiniteIfDefined(node.boundingRadius, `${path}.boundingRadius`);

  if (node.pivot !== undefined) {
    if (!isVec2(node.pivot)) throw new Error(`${path}.pivot must be [px, py]`);
    assertAllFinite(node.pivot, `${path}.pivot`);
  }
  if (node.anchor !== undefined) {
    if (!isVec2(node.anchor)) throw new Error(`${path}.anchor must be [ax, ay]`);
    assertAllFinite(node.anchor, `${path}.anchor`);
  }
  if (node.skew !== undefined) {
    if (!isVec2(node.skew)) throw new Error(`${path}.skew must be [kx, ky]`);
    assertAllFinite(node.skew, `${path}.skew`);
  }

  if (node.alpha !== undefined && (!isFiniteNum(node.alpha) || node.alpha < 0 || node.alpha > 1)) {
    throw new Error(`${path}.alpha must be a finite number in [0, 1]`);
  }
  if (node.alphaTest !== undefined && (!isFiniteNum(node.alphaTest) || node.alphaTest < 0 || node.alphaTest > 1)) {
    throw new Error(`${path}.alphaTest must be a finite number in [0, 1]`);
  }
  if (node.uvRect !== undefined) {
    if (!isVec4(node.uvRect)) throw new Error(`${path}.uvRect must be [u0, v0, u1, v1]`);
    assertAllFinite(node.uvRect, `${path}.uvRect`);
  }
  if (node.tint !== undefined) {
    if (!Array.isArray(node.tint) || (node.tint.length !== 3 && node.tint.length !== 4)) {
      throw new Error(`${path}.tint must be [r, g, b] or [r, g, b, a]`);
    }
    assertAllFinite(node.tint, `${path}.tint`);
  }
  if (node.shadows !== undefined && (!isFiniteNum(node.shadows) || node.shadows < 0)) {
    throw new Error(`${path}.shadows must be a non-negative finite number`);
  }

  if (node.light !== undefined) {
    assertFiniteIfDefined(node.light.energy, `${path}.light.energy`);
    assertFiniteIfDefined(node.light.range, `${path}.light.range`);
    assertFiniteIfDefined(node.light.innerAngle, `${path}.light.innerAngle`);
    assertFiniteIfDefined(node.light.outerAngle, `${path}.light.outerAngle`);
    assertFiniteIfDefined(node.light.falloff, `${path}.light.falloff`);
    assertFiniteIfDefined(node.light.shadowIntensity, `${path}.light.shadowIntensity`);
    assertFiniteIfDefined(node.light.sourceAngle, `${path}.light.sourceAngle`);
    assertFiniteIfDefined(node.light.shadowHardness, `${path}.light.shadowHardness`);
  }

  if (node.roundedRect !== undefined) {
    assertAllFinite([node.roundedRect.width, node.roundedRect.height], `${path}.roundedRect`);
  }
  if (node.circle !== undefined) {
    assertFiniteIfDefined(node.circle.radius, `${path}.circle.radius`);
  }
  if (node.ellipse !== undefined) {
    assertAllFinite([node.ellipse.rx, node.ellipse.ry], `${path}.ellipse`);
  }
  if (node.arc !== undefined) {
    assertAllFinite([node.arc.radius, node.arc.startAngle, node.arc.sweepAngle], `${path}.arc`);
  }
  if (node.sector !== undefined) {
    assertAllFinite([node.sector.radius, node.sector.startAngle, node.sector.sweepAngle], `${path}.sector`);
  }
  if (node.boxShadow !== undefined) {
    assertAllFinite(
      [node.boxShadow.rectW, node.boxShadow.rectH, node.boxShadow.cornerRadius, node.boxShadow.blur],
      `${path}.boxShadow`,
    );
    if (!isVec4(node.boxShadow.color)) throw new Error(`${path}.boxShadow.color must be [r, g, b, a]`);
    assertAllFinite(node.boxShadow.color, `${path}.boxShadow.color`);
  }
  if (node.line !== undefined) {
    assertAllFinite([node.line.x0, node.line.y0, node.line.x1, node.line.y1, node.line.width], `${path}.line`);
  }
  if (node.bezier !== undefined) {
    assertAllFinite(
      [node.bezier.p0[0], node.bezier.p0[1], node.bezier.p1[0], node.bezier.p1[1], node.bezier.p2[0], node.bezier.p2[1], node.bezier.width],
      `${path}.bezier`,
    );
  }

  if (node.rigidBody !== undefined) {
    const rbType = typeof node.rigidBody === 'string' ? node.rigidBody : node.rigidBody.type;
    if (!VALID_BODY_TYPES.has(rbType)) {
      throw new Error(`${path}.rigidBody.type '${String(rbType)}' is invalid`);
    }
    if (typeof node.rigidBody === 'object') {
      assertFiniteIfDefined(node.rigidBody.gravityScale, `${path}.rigidBody.gravityScale`);
      assertFiniteIfDefined(node.rigidBody.linearDamping, `${path}.rigidBody.linearDamping`);
      assertFiniteIfDefined(node.rigidBody.angularVelocity, `${path}.rigidBody.angularVelocity`);
      if (node.rigidBody.linearVelocity !== undefined) {
        if (!isVec2(node.rigidBody.linearVelocity)) throw new Error(`${path}.rigidBody.linearVelocity must be [vx, vy]`);
        assertAllFinite(node.rigidBody.linearVelocity, `${path}.rigidBody.linearVelocity`);
      }
    }
  }

  if (node.collider !== undefined) {
    if (Array.isArray(node.collider)) {
      for (let i = 0; i < node.collider.length; i++) {
        validateCollider(node.collider[i], `${path}.collider[${i}]`);
      }
    } else {
      validateCollider(node.collider as PrefabColliderSpec, `${path}.collider`);
    }
  }

  if (node.children !== undefined) {
    if (!node.children || typeof node.children !== 'object') {
      throw new Error(`${path}.children must be a record`);
    }
    for (const [name, child] of Object.entries(node.children)) {
      assertValidChildName(name, `${path}.children`);
      validateNode(child, `${path}.children.${name}`, depth + 1);
    }
  }
}

/** Merge a spawn-time override patch onto a base {@link PrefabNode} (shallow-merging `data` and `light`). */
export function mergePrefabNode(base: PrefabNode, override?: Partial<PrefabNode>): PrefabNode {
  if (!override) return base;
  const merged: PrefabNode = { ...base };
  for (const [key, val] of Object.entries(override)) {
    if (val === undefined || key === 'children' || key === 'prefab' || key === 'prefabOverrides') {
      continue;
    }
    if (key === 'data' && base.data && val && typeof val === 'object') {
      merged.data = { ...base.data, ...(val as Record<string, unknown>) };
    } else if (key === 'light' && base.light && val && typeof val === 'object') {
      merged.light = { ...base.light, ...(val as LightOptions) };
    } else {
      (merged as Record<string, unknown>)[key] = val;
    }
  }
  return merged;
}
