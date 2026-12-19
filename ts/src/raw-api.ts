import type { BackpressuredProducer } from './backpressure';
import type { ImmediateState } from './immediate-state';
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
import {
  applyColliderCommand,
  applyLightCommand,
  type ColliderOptions,
  type LightOptions,
} from './entity-handle';
import {
  BLEND_MODE_IDS,
  spawnIs2D,
  type BlendModeName,
  type ClipRect,
  type SpawnOptions,
  type StencilConfig,
  type TextureHandle,
} from './types';

/**
 * How RawAPI allocates and frees ids. `Hyperion` passes its id allocator, which
 * reuses freed ids under quarantine: a despawned id may later address another
 * entity, so a raw id must not be kept after `despawn()`.
 */
export interface RawIdHooks {
  allocate(): number;
  /**
   * Frees `id` for reuse. Returns false, and the despawn is not sent, when
   * there is nothing to free (a double despawn, an id never allocated). May
   * throw, e.g. for an id an EntityHandle owns.
   */
  release(id: number): boolean;
  /** Frees a subtree recursively, emitting `DespawnRecursive` and draining descendant quarantine. */
  releaseRecursive?: (id: number) => boolean;
  /** Notifies scene-graph parent/child maps when raw hierarchy links change. */
  onSetParent?: (id: number, parentId: number) => void;
  onSetBlendMode?: (id: number, mode: BlendModeName | number) => void;
  onSetAlphaTest?: (id: number, threshold: number) => void;
  onSetClipRect?: (id: number, rect: ClipRect | null) => void;
  onSetStencil?: (id: number, config: StencilConfig | null) => void;
  onSetAlphaMask?: (id: number, texHandle: number) => void;
  onSetMaterial?: (id: number, materialId: number) => void;
  onSetCustomPrimType?: (id: number, primType: number) => void;
  /** Optional ImmediateState shadow store for `*Immediate` / `clearImmediate` methods. */
  readonly immediateState?: ImmediateState;
  /** Whether commands may still address `id`. */
  isLive(id: number): boolean;
}

const BODY_TYPE_IDS: Record<ExtendedBodyType, number> = {
  dynamic: 0,
  static: 1,
  kinematic: 2,
  kinematicVelocity: 3,
};

/**
 * Low-level numeric ID interface for entity manipulation.
 * Operates directly on raw entity IDs without EntityHandle overhead.
 * Useful for bulk operations, ECS interop, or performance-critical paths
 * where handle allocation and leak detection are unnecessary.
 *
 * Commands addressed to an id that is not live (despawned, in quarantine,
 * never allocated) are dropped, with a one-time warning in dev builds.
 */
export class RawAPI {
  private readonly producer: BackpressuredProducer;
  private readonly ids: RawIdHooks;
  private warnedDropped = false;

  /**
   * @param ids - The id hooks, or a bare allocator (no liveness checks, no
   *   release: the behaviour before ids were reused).
   */
  constructor(producer: BackpressuredProducer, ids: RawIdHooks | (() => number)) {
    this.producer = producer;
    this.ids = typeof ids === 'function'
      ? { allocate: ids, release: () => true, isLive: () => true }
      : ids;
  }

  /** Spawn a Transform2D entity by default (Decision 1), or pass `{ mode: '3d' }`. */
  spawn(options?: SpawnOptions): number {
    const is2D = spawnIs2D(options);
    const id = this.ids.allocate();
    this.producer.spawnEntity(id, is2D);
    return id;
  }

  despawn(id: number): void {
    if (this.ids.release(id)) {
      this.ids.immediateState?.clear(id);
      this.producer.despawnEntity(id);
    }
  }

  despawnRecursive(id: number): void {
    if (this.ids.releaseRecursive) {
      this.ids.releaseRecursive(id);
      return;
    }
    if (this.ids.release(id)) {
      this.ids.immediateState?.clear(id);
      this.producer.despawnRecursive(id);
    }
  }

  // ── Transforms & Hierarchy ──────────────────────────────

  setPosition(id: number, x: number, y: number, z = 0): void {
    if (this.live(id)) this.producer.setPosition(id, x, y, z);
  }

  setPositionImmediate(id: number, x: number, y: number, z = 0): void {
    if (!this.live(id)) return;
    this.producer.setPosition(id, x, y, z);
    this.ids.immediateState?.set(id, x, y, z);
  }

  clearImmediate(id: number): void {
    if (this.live(id)) this.ids.immediateState?.clear(id);
  }

  setVelocity(id: number, vx: number, vy: number, vz = 0): void {
    if (this.live(id)) this.producer.setVelocity(id, vx, vy, vz);
  }

  setRotation(id: number, x: number, y: number, z: number, w: number): void {
    if (this.live(id)) this.producer.setRotation(id, x, y, z, w);
  }

  setRotation2D(id: number, angle: number): void {
    if (this.live(id)) this.producer.setRotation2D(id, angle);
  }

  setRotationImmediate(id: number, angleOrQx: number, qy?: number, qz?: number, qw?: number): void {
    if (!this.live(id)) return;
    if (qy === undefined) {
      this.producer.setRotation2D(id, angleOrQx);
      this.ids.immediateState?.setTransform(id, { rotZ: angleOrQx });
    } else {
      this.producer.setRotation(id, angleOrQx, qy, qz!, qw!);
      this.ids.immediateState?.setTransform(id, { rotation: [angleOrQx, qy, qz!, qw!] });
    }
  }

  setScale(id: number, sx: number, sy: number, sz = 1): void {
    if (this.live(id)) this.producer.setScale(id, sx, sy, sz);
  }

  setScaleImmediate(id: number, sx: number, sy: number, sz = 1): void {
    if (!this.live(id)) return;
    this.producer.setScale(id, sx, sy, sz);
    this.ids.immediateState?.setTransform(id, { scaleX: sx, scaleY: sy, scaleZ: sz });
  }

  setDepth(id: number, depth: number): void {
    if (this.live(id)) this.producer.setDepth(id, depth);
  }

  setAnchor(id: number, ax: number, ay: number): void {
    if (this.live(id)) this.producer.setAnchor(id, ax - 0.5, ay - 0.5);
  }

  setPivot(id: number, px: number, py: number): void {
    if (this.live(id)) this.producer.setAnchor(id, px, py);
  }

  setSkew(id: number, kx: number, ky: number): void {
    if (this.live(id)) this.producer.setSkew(id, kx, ky);
  }

  setParent(id: number, parentId: number): void {
    if (!this.live(id)) return;
    this.producer.setParent(id, parentId);
    this.ids.immediateState?.setParent(id, parentId);
    this.ids.onSetParent?.(id, parentId);
  }

  unparent(id: number, options?: { keepWorldTransform?: boolean }): void {
    if (!this.live(id)) return;
    if (options?.keepWorldTransform) {
      this.producer.unparentKeepWorld(id);
      this.ids.immediateState?.clear(id);
    } else {
      this.producer.setParent(id, 0xFFFFFFFF);
      this.ids.immediateState?.setParent(id, 0xFFFFFFFF);
    }
    this.ids.onSetParent?.(id, 0xFFFFFFFF);
  }

  // ── Appearance & Primitives ─────────────────────────────

  setTexture(id: number, handle: number): void {
    if (this.live(id)) this.producer.setTextureLayer(id, handle);
  }

  setMesh(id: number, handle: number): void {
    if (this.live(id)) this.producer.setMeshHandle(id, handle);
  }

  setVisible(id: number, visible: boolean): void {
    if (this.live(id)) this.producer.setVisible(id, visible);
  }

  setActive(id: number, active: boolean): void {
    if (this.live(id)) this.producer.setActive(id, active);
  }

  setAlpha(id: number, alpha: number): void {
    if (this.live(id)) this.producer.setAlpha(id, alpha);
  }

  setTransparent(id: number, transparent: boolean): void {
    if (this.live(id)) this.producer.setTransparent(id, transparent ? 1 : 0);
  }

  setPrimitive(id: number, primitive: number): void {
    if (this.live(id)) {
      this.producer.setRenderPrimitive(id, primitive);
      this.ids.onSetCustomPrimType?.(id, primitive);
    }
  }

  setBlendMode(id: number, mode: BlendModeName): void {
    if (!this.live(id)) return;
    const modeId = BLEND_MODE_IDS[mode] ?? 0;
    this.producer.setBlendMode(id, modeId);
    this.ids.onSetBlendMode?.(id, modeId);
  }

  setAlphaTest(id: number, threshold: number): void {
    if (!this.live(id)) return;
    this.producer.setAlphaTest(id, threshold);
    this.ids.onSetAlphaTest?.(id, threshold);
  }

  setClipRect(id: number, rect: ClipRect): void {
    if (this.live(id)) this.ids.onSetClipRect?.(id, rect);
  }

  clearClipRect(id: number): void {
    if (this.live(id)) this.ids.onSetClipRect?.(id, null);
  }

  setStencilMask(id: number, ref: number, opts?: { writeColor?: boolean }): void {
    if (this.live(id)) {
      this.ids.onSetStencil?.(id, { mode: 'write', ref, writeColor: opts?.writeColor ?? false });
    }
  }

  setStencilTest(id: number, mode: 'equal' | 'not-equal', ref: number): void {
    if (this.live(id)) {
      this.ids.onSetStencil?.(id, { mode, ref, writeColor: true });
    }
  }

  clearStencil(id: number): void {
    if (this.live(id)) this.ids.onSetStencil?.(id, null);
  }

  setAlphaMask(id: number, texHandle: TextureHandle | 0): void {
    if (this.live(id)) this.ids.onSetAlphaMask?.(id, texHandle);
  }

  setMaterial(id: number, materialId: number): void {
    if (this.live(id)) this.ids.onSetMaterial?.(id, materialId);
  }

  setPrimParams0(id: number, p0: number, p1: number, p2: number, p3: number): void {
    if (this.live(id)) this.producer.setPrimParams0(id, p0, p1, p2, p3);
  }

  setPrimParams1(id: number, p4: number, p5: number, p6: number, p7: number): void {
    if (this.live(id)) this.producer.setPrimParams1(id, p4, p5, p6, p7);
  }

  setUvRect(id: number, u0: number, v0: number, u1: number, v1: number): void {
    if (this.live(id)) this.producer.setPrimParams0(id, u0, v0, u1, v1);
  }

  setTint(id: number, r: number, g: number, b: number, a = 1): void {
    if (!this.live(id)) return;
    const wireA = (r === 0 && g === 0 && b === 0 && a === 0) ? -1 : a;
    this.producer.setPrimParams1(id, r, g, b, wireA);
  }

  // ── Lighting ────────────────────────────────────────────

  setLightFlags(id: number, lightType: number | null, blendMode: number | null, mask: number): void {
    if (this.live(id)) this.producer.setLightFlags(id, lightType, blendMode, mask);
  }

  setLight(id: number, options: LightOptions): void {
    if (this.live(id)) applyLightCommand(this.producer, id, options);
  }

  setCastsShadow(id: number, enabled = true): void {
    if (this.live(id)) this.producer.setLightingFlags(id, enabled, null);
  }

  setReceivesLight(id: number, enabled = true): void {
    if (this.live(id)) this.producer.setLightingFlags(id, null, enabled);
  }

  setLightLayers(id: number, mask: number): void {
    if (this.live(id)) this.producer.setLightFlags(id, null, null, mask);
  }

  // ── Physics 2D ──────────────────────────────────────────

  createRigidBody(id: number, type: ExtendedBodyType): void {
    if (this.live(id)) this.producer.createRigidBody(id, BODY_TYPE_IDS[type]);
  }

  setLinearVelocity(id: number, vx: number, vy: number): void {
    if (this.live(id)) this.producer.setLinearVelocity(id, vx, vy);
  }

  setAngularVelocity(id: number, av: number): void {
    if (this.live(id)) this.producer.setAngularVelocity(id, av);
  }

  setLockedAxes(id: number, axes: { x?: boolean; y?: boolean; rotation?: boolean }): void {
    if (!this.live(id)) return;
    const bits = (axes.x ? 1 : 0) | (axes.y ? 2 : 0) | (axes.rotation ? 4 : 0);
    this.producer.setLockedAxes(id, bits);
  }

  applyForceAtPoint(id: number, fx: number, fy: number, px: number, py: number): void {
    if (this.live(id)) this.producer.applyForceAtPoint(id, fx, fy, px, py);
  }

  applyImpulseAtPoint(id: number, ix: number, iy: number, px: number, py: number): void {
    if (this.live(id)) this.producer.applyImpulseAtPoint(id, ix, iy, px, py);
  }

  setAdditionalMassProperties(id: number, mass: number, comX = 0, comY = 0, inertia = 0): void {
    if (this.live(id)) this.producer.setAdditionalMassProperties(id, mass, comX, comY, inertia);
  }

  setBodyFlags(id: number, flagId: number, b0 = 0, val = 0): void {
    if (this.live(id)) this.producer.setBodyFlags(id, flagId, b0, val);
  }

  createColliderEx(id: number, config: ColliderExConfig): void {
    if (!this.live(id)) return;
    const kind = PHYSICS_SHAPE_KIND[config.shape] ?? 0;
    const flags =
      (config.append ? 1 : 0) |
      (config.standalone ? 2 : 0) |
      (config.oneWay ? 4 : 0) |
      (config.conveyor ? 8 : 0);
    const ev = (config.events?.collision ? 1 : 0) | (config.events?.contactForce ? 2 : 0);
    this.producer.createColliderEx(
      id,
      kind,
      flags,
      ev,
      config.sensor ?? false,
      config.p0 ?? 0,
      config.p1 ?? 0,
      config.aux ?? 0,
      config.extra,
    );
  }

  setColliderCombineRule(id: number, kind: 'friction' | 'restitution', value: number, rule: CombineRule, colliderIndex = 0): void {
    if (!this.live(id)) return;
    this.producer.setColliderMaterialEx(id, kind === 'friction' ? 0 : 1, COMBINE_RULE_IDS[rule], colliderIndex, value);
  }

  setOneWayPlatform(id: number, nx: number, ny: number, enabled = true, colliderIndex = 0): void {
    if (this.live(id)) this.producer.setColliderMaterialEx(id, 8, enabled ? 1 : 0, colliderIndex, nx, ny);
  }

  setConveyor(id: number, speed: number, colliderIndex = 0): void {
    if (this.live(id)) this.producer.setColliderMaterialEx(id, 9, 0, colliderIndex, speed);
  }

  setCollisionGroups32(id: number, membership: number, filter: number): void {
    if (this.live(id)) this.producer.setCollisionGroups32(id, membership, filter);
  }

  setSolverGroups32(id: number, membership: number, filter: number): void {
    if (this.live(id)) this.producer.setSolverGroups32(id, membership, filter);
  }

  createDistanceJoint(entityA: number, entityB: number, distance: number): JointHandle | null {
    if (!this.live(entityA) || !this.live(entityB)) return null;
    return this.producer.createJointEx(entityA, entityB, 5, distance);
  }

  createPinSlotJoint(entityA: number, entityB: number, axisAngleRad = 0): JointHandle | null {
    if (!this.live(entityA) || !this.live(entityB)) return null;
    return this.producer.createJointEx(entityA, entityB, 6, axisAngleRad);
  }

  setCharacterConfigEx(id: number, config: CharacterControllerExConfig): void {
    if (!this.live(id)) return;
    const flags =
      (config.applyImpulsesToDynamic ? 1 : 0) |
      (config.followMovingPlatform ? 2 : 0) |
      (config.offset !== undefined ? 4 : 0) |
      (config.offsetRelative ? 8 : 0) |
      (config.mass !== undefined ? 16 : 0);
    this.producer.setCharacterConfigEx(id, flags, config.offset ?? 0, config.mass ?? 1);
  }

  createCollider(id: number, shape: 'circle', opts: { radius: number } & ColliderOptions): void;
  createCollider(id: number, shape: 'box', opts: { width: number; height: number } & ColliderOptions): void;
  createCollider(id: number, shape: 'capsule', opts: { halfHeight: number; radius: number } & ColliderOptions): void;
  createCollider(id: number, shape: 'segment', opts: { ax: number; ay: number; bx: number; by: number } & ColliderOptions): void;
  createCollider(id: number, shape: string, opts: Record<string, any> & ColliderOptions): void {
    if (this.live(id)) applyColliderCommand(this.producer, id, shape, opts);
  }

  createSegmentCollider(id: number, ax: number, ay: number, bx: number, by: number): void {
    if (this.live(id)) this.producer.createSegmentCollider(id, ax, ay, bx, by);
  }

  setGravityScale(id: number, scale: number): void {
    if (this.live(id)) this.producer.setGravityScale(id, scale);
  }

  setLinearDamping(id: number, damping: number): void {
    if (this.live(id)) this.producer.setLinearDamping(id, damping);
  }

  applyForce(id: number, fx: number, fy: number): void {
    if (this.live(id)) this.producer.applyForce(id, fx, fy);
  }

  applyImpulse(id: number, ix: number, iy: number): void {
    if (this.live(id)) this.producer.applyImpulse(id, ix, iy);
  }

  applyTorque(id: number, torqueImpulse: number): void {
    if (this.live(id)) this.producer.applyTorque(id, torqueImpulse);
  }

  applyTorqueImpulse(id: number, torqueImpulse: number): void {
    if (this.live(id)) this.producer.applyTorqueImpulse(id, torqueImpulse);
  }

  addTorque(id: number, torque: number): void {
    if (this.live(id)) this.producer.addTorque(id, torque);
  }

  resetForces(id: number): void {
    if (this.live(id)) this.producer.resetForces(id);
  }

  createCharacterController(id: number): void {
    if (this.live(id)) this.producer.createCharacterController(id);
  }

  setCharacterConfig(id: number, config: CharacterControllerConfig): void {
    if (this.live(id)) this.producer.setCharacterConfig(id, config);
  }

  moveCharacter(id: number, dx: number, dy: number): void {
    if (this.live(id)) this.producer.moveCharacter(id, dx, dy);
  }

  createRevoluteJoint(
    entityA: number,
    entityB: number,
    opts?: { anchorAx?: number; anchorAy?: number },
  ): JointHandle | null {
    if (!this.live(entityA) || !this.live(entityB)) return null;
    return this.producer.createRevoluteJoint(entityA, entityB, opts?.anchorAx ?? 0, opts?.anchorAy ?? 0);
  }

  createPrismaticJoint(
    entityA: number,
    entityB: number,
    opts?: { axisX?: number; axisY?: number },
  ): JointHandle | null {
    if (!this.live(entityA) || !this.live(entityB)) return null;
    return this.producer.createPrismaticJoint(entityA, entityB, opts?.axisX ?? 1, opts?.axisY ?? 0);
  }

  createFixedJoint(entityA: number, entityB: number): JointHandle | null {
    if (!this.live(entityA) || !this.live(entityB)) return null;
    return this.producer.createFixedJoint(entityA, entityB);
  }

  createRopeJoint(entityA: number, entityB: number, maxDist: number): JointHandle | null {
    if (!this.live(entityA) || !this.live(entityB)) return null;
    return this.producer.createRopeJoint(entityA, entityB, maxDist);
  }

  createSpringJoint(entityA: number, entityB: number, restLength: number): JointHandle | null {
    if (!this.live(entityA) || !this.live(entityB)) return null;
    return this.producer.createSpringJoint(entityA, entityB, restLength);
  }

  private live(id: number): boolean {
    if (this.ids.isLive(id)) return true;
    if (!this.warnedDropped && typeof __DEV__ !== 'undefined' && __DEV__) {
      this.warnedDropped = true;
      console.warn(`[Hyperion] RawAPI: dropped a command for entity ${id}, which is not live (despawned or never spawned). Further drops are silent.`);
    }
    return false;
  }
}
