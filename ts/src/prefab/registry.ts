import type { Hyperion } from '../hyperion';
import type { EntityHandle } from '../entity-handle';
import type { TextureHandle } from '../types';
import type { JointHandle } from '../physics-api';
import type {
  PrefabColliderSpec,
  PrefabJointSpec,
  PrefabNode,
  PrefabTemplate,
  SpawnOverrides,
} from './types';
import { MAX_PREFAB_DEPTH, mergePrefabNode, validateTemplate } from './types';
import { PrefabInstance } from './instance';
import { resolvePrimParams, type RenderPrimitiveType } from '../prim-params-schema';

/** Optional texture-key resolver used when a {@link PrefabNode} specifies `textureKey`. */
export type TextureKeyResolver = (key: string) => TextureHandle | undefined;

function applyCollider(handle: EntityHandle, spec: PrefabColliderSpec): void {
  if ('kind' in spec && spec.kind === 'ex') {
    handle.colliderEx(spec.config);
  } else {
    const {
      shape,
      frictionCombineRule,
      restitutionCombineRule,
      offset,
      contactForceThreshold,
      contactSkin,
      oneWayPlatform,
      conveyor,
      collisionGroups32,
      solverGroups32,
      colliderEvents,
      ...opts
    } = spec as Extract<PrefabColliderSpec, { shape: string }> & Record<string, unknown>;
    (handle.collider as unknown as (s: string, o: Record<string, unknown>) => EntityHandle)(shape, opts);
    if (frictionCombineRule) {
      handle.frictionCombineRule(
        frictionCombineRule.friction,
        frictionCombineRule.rule,
        frictionCombineRule.colliderIndex,
      );
    }
    if (restitutionCombineRule) {
      handle.restitutionCombineRule(
        restitutionCombineRule.restitution,
        restitutionCombineRule.rule,
        restitutionCombineRule.colliderIndex,
      );
    }
    if (offset) handle.colliderOffset(offset.x, offset.y, offset.rot, offset.colliderIndex);
    if (contactForceThreshold) {
      handle.contactForceThreshold(contactForceThreshold.threshold, contactForceThreshold.colliderIndex);
    }
    if (contactSkin) handle.contactSkin(contactSkin.skin, contactSkin.colliderIndex);
    if (oneWayPlatform) {
      handle.oneWayPlatform(
        oneWayPlatform.nx,
        oneWayPlatform.ny,
        oneWayPlatform.enabled,
        oneWayPlatform.colliderIndex,
      );
    }
    if (conveyor) handle.conveyor(conveyor.speed, conveyor.colliderIndex);
    if (collisionGroups32) handle.collisionGroups32(collisionGroups32.membership, collisionGroups32.filter);
    if (solverGroups32) handle.solverGroups32(solverGroups32.membership, solverGroups32.filter);
    if (colliderEvents) handle.colliderEvents(colliderEvents.collision, colliderEvents.contactForce);
    return;
  }

  if (spec.frictionCombineRule) {
    handle.frictionCombineRule(
      spec.frictionCombineRule.friction,
      spec.frictionCombineRule.rule,
      spec.frictionCombineRule.colliderIndex,
    );
  }
  if (spec.restitutionCombineRule) {
    handle.restitutionCombineRule(
      spec.restitutionCombineRule.restitution,
      spec.restitutionCombineRule.rule,
      spec.restitutionCombineRule.colliderIndex,
    );
  }
  if (spec.offset) handle.colliderOffset(spec.offset.x, spec.offset.y, spec.offset.rot, spec.offset.colliderIndex);
  if (spec.contactForceThreshold) {
    handle.contactForceThreshold(spec.contactForceThreshold.threshold, spec.contactForceThreshold.colliderIndex);
  }
  if (spec.contactSkin) handle.contactSkin(spec.contactSkin.skin, spec.contactSkin.colliderIndex);
  if (spec.oneWayPlatform) {
    handle.oneWayPlatform(
      spec.oneWayPlatform.nx,
      spec.oneWayPlatform.ny,
      spec.oneWayPlatform.enabled,
      spec.oneWayPlatform.colliderIndex,
    );
  }
  if (spec.conveyor) handle.conveyor(spec.conveyor.speed, spec.conveyor.colliderIndex);
  if (spec.collisionGroups32) handle.collisionGroups32(spec.collisionGroups32.membership, spec.collisionGroups32.filter);
  if (spec.solverGroups32) handle.solverGroups32(spec.solverGroups32.membership, spec.solverGroups32.filter);
  if (spec.colliderEvents) handle.colliderEvents(spec.colliderEvents.collision, spec.colliderEvents.contactForce);
}

/**
 * Apply all {@link PrefabNode} properties to an {@link EntityHandle}.
 * Shared between {@link PrefabRegistry} and `SceneSerializer` for zero duplication.
 *
 * Returns the z-component of `node.position` (or `0` when unset), used by
 * {@link PrefabInstance.moveTo} to preserve root z.
 */
export function applyPrefabNode(
  handle: EntityHandle,
  node: PrefabNode,
  resolveTextureKey?: TextureKeyResolver,
): number {
  let z = 0;

  // Transform & spatial
  if (node.position) {
    z = node.position[2] ?? 0;
    handle.position(node.position[0], node.position[1], z);
  }
  if (node.velocity) {
    handle.velocity(node.velocity[0], node.velocity[1], node.velocity[2] ?? 0);
  }
  if (node.scale !== undefined) {
    if (typeof node.scale === 'number') {
      // Uniform in the entity's own dimensions: a 2D entity has no sz.
      handle.scale(node.scale, node.scale, handle.is2D ? 1 : node.scale);
    } else {
      handle.scale(node.scale[0], node.scale[1], node.scale[2] ?? 1);
    }
  }
  if (node.rotation !== undefined) {
    if (typeof node.rotation === 'number') {
      const half = node.rotation / 2;
      handle.rotation(0, 0, Math.sin(half), Math.cos(half));
    } else {
      handle.rotation(node.rotation[0], node.rotation[1], node.rotation[2], node.rotation[3]);
    }
  }
  if (node.depth !== undefined) handle.depth(node.depth);
  if (node.pivot !== undefined) handle.pivot(node.pivot[0], node.pivot[1]);
  if (node.anchor !== undefined) handle.anchor(node.anchor[0], node.anchor[1]);
  if (node.skew !== undefined) handle.skew(node.skew[0], node.skew[1]);
  if (node.boundingRadius !== undefined) handle.boundingRadius(node.boundingRadius);

  // Rendering & composition
  const resolvedTex = node.texture ?? (node.textureKey ? resolveTextureKey?.(node.textureKey) : undefined);
  if (resolvedTex !== undefined) handle.texture(resolvedTex);
  if (node.mesh !== undefined) handle.mesh(node.mesh);
  if (node.mesh2D !== undefined) handle.mesh2D(node.mesh2D);
  if (node.visible !== undefined) handle.visible(node.visible);
  if (node.active !== undefined) handle.active(node.active);
  if (node.transparent === true) handle.transparent();
  else if (node.transparent === false) handle.opaque();
  if (node.uvRect !== undefined) {
    handle.uvRect(node.uvRect[0], node.uvRect[1], node.uvRect[2], node.uvRect[3]);
  }
  if (node.spriteFrame !== undefined) {
    handle.spriteFrame(
      node.spriteFrame.col,
      node.spriteFrame.row,
      node.spriteFrame.cols,
      node.spriteFrame.rows,
      node.spriteFrame.baseRect,
    );
  }
  if (node.tint !== undefined) {
    handle.tint(node.tint[0], node.tint[1], node.tint[2], node.tint[3]);
  }
  if (node.alpha !== undefined) handle.alpha(node.alpha);
  if (node.primitive !== undefined) {
    handle.primitive(node.primitive);
    if (node.primParams) {
      const floats = resolvePrimParams(node.primitive as RenderPrimitiveType, node.primParams);
      // Access the producer directly for setPrimParams0/setPrimParams1.
      // These are split into two ring buffer commands due to 16-byte payload limit.
      const p = (handle as unknown as { _producer?: {
        setPrimParams0: (id: number, a: number, b: number, c: number, d: number) => void;
        setPrimParams1: (id: number, a: number, b: number, c: number, d: number) => void;
      } })._producer;
      if (p) {
        p.setPrimParams0(handle.id, floats[0], floats[1], floats[2], floats[3]);
        p.setPrimParams1(handle.id, floats[4], floats[5], floats[6], floats[7]);
      }
    }
  }
  if (node.blendMode !== undefined) handle.blendMode(node.blendMode);
  if (node.alphaTest !== undefined) handle.alphaTest(node.alphaTest);
  if (node.clipRect !== undefined) handle.clipRect(node.clipRect);
  if (node.stencilMask !== undefined) {
    handle.stencilMask(node.stencilMask.ref, { writeColor: node.stencilMask.writeColor });
  }
  if (node.stencilTest !== undefined) handle.stencilTest(node.stencilTest.mode, node.stencilTest.ref);
  if (node.alphaMask !== undefined) handle.alphaMask(node.alphaMask);
  if (node.material !== undefined) handle.material(node.material);

  // Vector primitives (C5.1)
  if (node.line !== undefined) {
    handle.line(node.line.x0, node.line.y0, node.line.x1, node.line.y1, node.line.width, node.line.options);
  }
  if (node.gradient !== undefined) handle.gradient(node.gradient);
  if (node.gradient2 !== undefined) handle.gradient2(node.gradient2);
  if (node.boxShadow !== undefined) {
    const bs = node.boxShadow;
    handle.boxShadow(
      bs.rectW,
      bs.rectH,
      bs.cornerRadius,
      bs.blur,
      bs.color[0],
      bs.color[1],
      bs.color[2],
      bs.color[3],
      bs.spread !== undefined || bs.inset !== undefined
        ? { spread: bs.spread, inset: bs.inset }
        : undefined,
    );
  }
  if (node.bezier !== undefined) {
    const bz = node.bezier;
    handle.bezier(bz.p0[0], bz.p0[1], bz.p1[0], bz.p1[1], bz.p2[0], bz.p2[1], bz.width);
  }
  if (node.roundedRect !== undefined) {
    handle.roundedRect(node.roundedRect.width, node.roundedRect.height, node.roundedRect.options);
  }
  if (node.circle !== undefined) handle.circle(node.circle.radius, node.circle.options);
  if (node.ellipse !== undefined) handle.ellipse(node.ellipse.rx, node.ellipse.ry, node.ellipse.options);
  if (node.arc !== undefined) {
    handle.arc(node.arc.radius, node.arc.startAngle, node.arc.sweepAngle, node.arc.options);
  }
  if (node.sector !== undefined) {
    handle.sector(node.sector.radius, node.sector.startAngle, node.sector.sweepAngle, node.sector.options);
  }
  if (node.nineSlice !== undefined) handle.nineSlice(node.nineSlice);
  if (node.polyline !== undefined) handle.polyline(node.polyline);
  if (node.cubicBezier !== undefined) handle.cubicBezier(node.cubicBezier);
  if (node.polygon !== undefined) handle.polygon(node.polygon);
  if (node.svgPath !== undefined) handle.svgPath(node.svgPath);

  // Lighting (Phase 17 / C5.3)
  if (node.light !== undefined) handle.light(node.light);
  if (node.shadows !== undefined) handle.shadows(node.shadows);
  if (node.castsShadow !== undefined) handle.castsShadow(node.castsShadow);
  if (node.receivesLight !== undefined) handle.receivesLight(node.receivesLight);
  if (node.lightLayers !== undefined) handle.lightLayers(node.lightLayers);
  if (node.receiverLayers !== undefined) handle.receiverLayers(node.receiverLayers);
  if (node.occluderLayers !== undefined) handle.occluderLayers(node.occluderLayers);
  if (node.normalMap !== undefined) handle.normalMap(node.normalMap);
  if (node.emissiveMap !== undefined) handle.emissiveMap(node.emissiveMap.texture, node.emissiveMap.intensity);
  if (node.specular !== undefined) handle.specular(node.specular.intensity, node.specular.shininess);

  // Text (C5.2)
  if (node.text !== undefined) handle.text(node.text.content, node.text.options);

  // Physics (C6)
  if (node.rigidBody !== undefined) {
    if (typeof node.rigidBody === 'string') {
      handle.rigidBody(node.rigidBody);
    } else {
      const rb = node.rigidBody;
      handle.rigidBody(rb.type);
      if (rb.gravityScale !== undefined) handle.gravityScale(rb.gravityScale);
      if (rb.linearDamping !== undefined) handle.linearDamping(rb.linearDamping);
      if (rb.linearVelocity !== undefined) handle.linearVelocity(rb.linearVelocity[0], rb.linearVelocity[1]);
      if (rb.angularVelocity !== undefined) handle.angularVelocity(rb.angularVelocity);
      if (rb.lockedAxes !== undefined) handle.lockedAxes(rb.lockedAxes);
      if (rb.canSleep !== undefined) handle.canSleep(rb.canSleep);
      if (rb.enabled !== undefined) handle.bodyEnabled(rb.enabled);
      if (rb.dominanceGroup !== undefined) handle.dominanceGroup(rb.dominanceGroup);
      if (rb.softCcdPrediction !== undefined) handle.softCcdPrediction(rb.softCcdPrediction);
      if (rb.additionalMass !== undefined) {
        const am = rb.additionalMass;
        handle.additionalMassProperties(am.mass, am.comX, am.comY, am.inertia);
      }
    }
  }
  if (node.collider !== undefined) {
    if (Array.isArray(node.collider)) {
      for (const spec of node.collider) applyCollider(handle, spec);
    } else {
      applyCollider(handle, node.collider as PrefabColliderSpec);
    }
  }
  if (node.characterController !== undefined && node.characterController !== false) {
    handle.characterController();
    if (typeof node.characterController === 'object') {
      if (node.characterController.config) handle.characterConfig(node.characterController.config);
      if (node.characterController.configEx) handle.characterConfigEx(node.characterController.configEx);
      if (node.characterController.up) {
        handle.characterUp(node.characterController.up[0], node.characterController.up[1]);
      }
    }
  }

  // Picking & Interaction (C7.3)
  if (node.pickable !== undefined) handle.pickable(node.pickable);
  if (node.interactive !== undefined) handle.interactive(node.interactive);
  if (node.hitLayer !== undefined) handle.hitLayer(node.hitLayer);
  if (node.cursor !== undefined) handle.cursor(node.cursor);

  // Plugin data
  if (node.data) {
    for (const [key, value] of Object.entries(node.data)) {
      handle.data(key, value);
    }
  }

  return z;
}

function collectPrefabRefsFromNode(node: PrefabNode, out: Set<string>): void {
  if (node.prefab) out.add(node.prefab);
  if (node.children) {
    for (const child of Object.values(node.children)) {
      collectPrefabRefsFromNode(child, out);
    }
  }
}

function collectPrefabRefs(template: PrefabTemplate): Set<string> {
  const refs = new Set<string>();
  collectPrefabRefsFromNode(template.root, refs);
  if (template.children) {
    for (const child of Object.values(template.children)) {
      collectPrefabRefsFromNode(child, refs);
    }
  }
  return refs;
}

function extractNodeOverride(
  path: string,
  childKey: string,
  overrides?: SpawnOverrides,
): Partial<PrefabNode> | undefined {
  if (!overrides) return undefined;
  const fromNodes = overrides.nodes?.[path];
  const fromChildren = overrides.children?.[childKey] ?? overrides.children?.[path];
  if (!fromNodes && !fromChildren) return undefined;
  if (!fromNodes) return fromChildren;
  if (!fromChildren) return fromNodes;
  return mergePrefabNode(fromNodes as PrefabNode, fromChildren);
}

function extractSubOverridesForPath(prefix: string, overrides?: SpawnOverrides): SpawnOverrides | undefined {
  if (!overrides?.nodes) return undefined;
  const dotPrefix = `${prefix}.`;
  let nestedNodes: Record<string, Partial<PrefabNode>> | undefined;
  for (const [k, v] of Object.entries(overrides.nodes)) {
    if (k.startsWith(dotPrefix)) {
      if (!nestedNodes) nestedNodes = {};
      nestedNodes[k.slice(dotPrefix.length)] = v;
    }
  }
  if (!nestedNodes) return undefined;
  return { nodes: nestedNodes };
}

function createJoint(
  from: EntityHandle,
  to: EntityHandle,
  spec: PrefabJointSpec,
): JointHandle {
  switch (spec.kind) {
    case 'revolute':
      return from.revoluteJoint(to, { anchorAx: spec.anchorAx, anchorAy: spec.anchorAy });
    case 'prismatic':
      return from.prismaticJoint(to, { axisX: spec.axisX, axisY: spec.axisY });
    case 'fixed':
      return from.fixedJoint(to);
    case 'rope':
      return from.ropeJoint(to, spec.maxDist ?? 1);
    case 'spring':
      return from.springJoint(to, spec.restLength ?? 1);
    case 'distance':
      return from.distanceJoint(to, spec.distance ?? 1);
    case 'pinSlot':
      return from.pinSlotJoint(to, spec.axisAngleRad ?? 0);
  }
}

/**
 * Registry for Prefab 2.0 templates.
 *
 * Supports recursive child hierarchies, nested prefab references with cycle
 * detection, full C5/C6/C7 component authoring, joints, and deep spawn-time
 * overrides with atomic cleanup on failure.
 */
export class PrefabRegistry {
  private readonly engine: Hyperion;
  private readonly templates = new Map<string, PrefabTemplate>();

  constructor(engine: Hyperion) {
    this.engine = engine;
  }

  /** Register a named prefab template. Throws on duplicates, invalid schemas, or cycles. */
  register(name: string, template: PrefabTemplate): void {
    if (this.templates.has(name)) throw new Error(`Prefab '${name}' is already registered`);
    validateTemplate(template);
    this.templates.set(name, template);
    try {
      this.validateCycles(name);
    } catch (err) {
      this.templates.delete(name);
      throw err;
    }
  }

  /** Remove a registered prefab template by name. No-op if not found. */
  unregister(name: string): void {
    this.templates.delete(name);
  }

  /** Check if a prefab template is registered under the given name. */
  has(name: string): boolean {
    return this.templates.has(name);
  }

  /** Retrieve a registered prefab template by name, or `undefined` if missing. */
  get(name: string): PrefabTemplate | undefined {
    return this.templates.get(name);
  }

  /** List all registered prefab names in registration order. */
  list(): string[] {
    return [...this.templates.keys()];
  }

  /**
   * Detect circular `prefab` references among registered templates.
   * When `startName` is provided, checks the dependency graph reachable from it.
   */
  validateCycles(startName?: string): void {
    const visited = new Set<string>();
    const stack = new Set<string>();

    const visit = (name: string): void => {
      if (stack.has(name)) {
        const cycle = [...stack, name].join(' -> ');
        throw new Error(`Circular prefab reference detected: ${cycle}`);
      }
      if (visited.has(name)) return;
      const tpl = this.templates.get(name);
      if (!tpl) return;
      stack.add(name);
      for (const ref of collectPrefabRefs(tpl)) {
        visit(ref);
      }
      stack.delete(name);
      visited.add(name);
    };

    if (startName !== undefined) {
      visit(startName);
      return;
    }
    for (const name of this.templates.keys()) {
      visit(name);
    }
  }

  /**
   * Spawn an instance of a registered prefab.
   *
   * Supports recursive hierarchies, nested prefab references, joints, and
   * arbitrary root/node overrides. If spawning fails part-way, every entity
   * already spawned is destroyed before rethrowing.
   */
  spawn(name: string, overrides?: SpawnOverrides): PrefabInstance {
    return this.spawnInternal(name, overrides, new Set<string>(), 0);
  }

  private resolveTextureKey(key: string): TextureHandle | undefined {
    const assets = (this.engine as unknown as { assets?: { get: (k: string) => unknown } }).assets;
    if (!assets) return undefined;
    const val = assets.get(key);
    return typeof val === 'number' ? (val as TextureHandle) : undefined;
  }

  private spawnInternal(
    name: string,
    overrides: SpawnOverrides | undefined,
    visiting: Set<string>,
    depth: number,
  ): PrefabInstance {
    if (visiting.has(name)) {
      throw new Error(`Circular prefab reference detected: ${[...visiting, name].join(' -> ')}`);
    }
    if (depth > MAX_PREFAB_DEPTH) {
      throw new Error(`Prefab nesting exceeds maximum depth of ${MAX_PREFAB_DEPTH} at '${name}'`);
    }
    const template = this.templates.get(name);
    if (!template) throw new Error(`Prefab '${name}' is not registered`);

    const spawnOptions = { mode: template.mode };
    const children = new Map<string, EntityHandle>();
    const subInstances = new Map<string, PrefabInstance>();
    const joints: JointHandle[] = [];
    const createdHandles: EntityHandle[] = [];
    const texResolver: TextureKeyResolver = (k) => this.resolveTextureKey(k);

    visiting.add(name);
    let root: EntityHandle | null = null;
    try {
      const effectiveRoot = mergePrefabNode(template.root, overrides?.root);
      let rootZ = 0;

      if (effectiveRoot.prefab) {
        const sub = this.spawnInternal(
          effectiveRoot.prefab,
          effectiveRoot.prefabOverrides,
          visiting,
          depth + 1,
        );
        root = sub.root;
        subInstances.set('root', sub);
        for (const subName of sub.childNames) {
          const h = sub.child(subName);
          if (h) children.set(subName, h);
        }
        createdHandles.push(...sub.allEntities);
        rootZ = applyPrefabNode(root, effectiveRoot, texResolver);
      } else {
        root = this.engine.spawn(spawnOptions);
        createdHandles.push(root);
        rootZ = applyPrefabNode(root, effectiveRoot, texResolver);
      }

      if (overrides && (overrides.x !== undefined || overrides.y !== undefined || overrides.z !== undefined)) {
        const pos = effectiveRoot.position ?? template.root.position ?? [0, 0, 0];
        // moveTo() keeps this z: the override's, when it gave one.
        rootZ = overrides.z ?? rootZ;
        root.position(overrides.x ?? pos[0], overrides.y ?? pos[1], rootZ);
      }

      const spawnChildTree = (
        parentHandle: EntityHandle,
        record: Record<string, PrefabNode> | undefined,
        prefix: string,
        childDepth: number,
      ): void => {
        if (!record) return;
        if (childDepth > MAX_PREFAB_DEPTH) {
          throw new Error(`Prefab hierarchy exceeds maximum depth of ${MAX_PREFAB_DEPTH} at '${prefix}'`);
        }
        for (const [key, rawChild] of Object.entries(record)) {
          const fullPath = prefix ? `${prefix}.${key}` : key;
          const nodeOverride = extractNodeOverride(fullPath, key, overrides);
          const effectiveNode = mergePrefabNode(rawChild, nodeOverride);

          let childHandle: EntityHandle;
          if (rawChild.prefab) {
            const subOverrides: SpawnOverrides = {
              ...(rawChild.prefabOverrides ?? {}),
              ...(extractSubOverridesForPath(fullPath, overrides) ?? {}),
            };
            const sub = this.spawnInternal(rawChild.prefab, subOverrides, visiting, childDepth + 1);
            subInstances.set(fullPath, sub);
            createdHandles.push(...sub.allEntities);
            childHandle = sub.root;
            children.set(fullPath, childHandle);
            for (const subName of sub.childNames) {
              const desc = sub.child(subName);
              if (desc) children.set(`${fullPath}.${subName}`, desc);
            }
            applyPrefabNode(childHandle, effectiveNode, texResolver);
          } else {
            childHandle = this.engine.spawn(spawnOptions);
            createdHandles.push(childHandle);
            children.set(fullPath, childHandle);
            applyPrefabNode(childHandle, effectiveNode, texResolver);
          }

          childHandle.parent(parentHandle.id);

          if (rawChild.children) {
            spawnChildTree(childHandle, rawChild.children, fullPath, childDepth + 1);
          }
        }
      };

      spawnChildTree(root, template.root.children, '', depth + 1);
      spawnChildTree(root, template.children, '', depth + 1);

      if (template.joints && template.joints.length > 0) {
        const resolveNode = (path: string): EntityHandle | undefined =>
          path === 'root' ? root! : children.get(path);
        for (const spec of template.joints) {
          const from = resolveNode(spec.from);
          const to = resolveNode(spec.to);
          if (!from) {
            throw new Error(`Prefab '${name}' joint references unknown node '${spec.from}'`);
          }
          if (!to) {
            throw new Error(`Prefab '${name}' joint references unknown node '${spec.to}'`);
          }
          joints.push(createJoint(from, to, spec));
        }
      }

      return new PrefabInstance(name, root, children, rootZ, joints, subInstances);
    } catch (err) {
      // Undo everything spawned so far in reverse order so no slots leak.
      for (let i = createdHandles.length - 1; i >= 0; i--) {
        if (createdHandles[i].alive) createdHandles[i].destroy();
      }
      throw err;
    } finally {
      visiting.delete(name);
    }
  }
}
