import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PrefabRegistry } from './registry';
import type { Hyperion } from '../hyperion';
import type { TextureHandle } from '../types';
import type { EntityHandle } from '../entity-handle';
import type { BackpressuredProducer } from '../backpressure';
import type { PrefabTemplate } from './types';
import { RenderPrimitiveType } from '../prim-params-schema';

function mockProducer(): BackpressuredProducer {
  return {
    spawnEntity: vi.fn(() => true),
    despawnEntity: vi.fn(() => true),
    setPosition: vi.fn(() => true),
    setVelocity: vi.fn(() => true),
    setRotation: vi.fn(() => true),
    setScale: vi.fn(() => true),
    setTextureLayer: vi.fn(() => true),
    setMeshHandle: vi.fn(() => true),
    setRenderPrimitive: vi.fn(() => true),
    setParent: vi.fn(() => true),
    setPrimParams0: vi.fn(() => true),
    setPrimParams1: vi.fn(() => true),
    setListenerPosition: vi.fn(() => true),
    writeCommand: vi.fn(() => true),
    flush: vi.fn(),
    pendingCount: 0,
    freeSpace: 1000,
  } as unknown as BackpressuredProducer;
}

let nextId = 0;
const producer = mockProducer();

function mockHandle(): EntityHandle {
  const id = nextId++;
  const dataMap = new Map<string, unknown>();
  const handle = {
    id,
    alive: true,
    _producer: producer,
    position: vi.fn().mockReturnThis(),
    velocity: vi.fn().mockReturnThis(),
    rotation: vi.fn().mockReturnThis(),
    scale: vi.fn().mockReturnThis(),
    texture: vi.fn().mockReturnThis(),
    mesh: vi.fn().mockReturnThis(),
    visible: vi.fn().mockReturnThis(),
    uvRect: vi.fn().mockReturnThis(),
    tint: vi.fn().mockReturnThis(),
    alpha: vi.fn().mockReturnThis(),
    primitive: vi.fn().mockReturnThis(),
    parent: vi.fn().mockReturnThis(),
    unparent: vi.fn().mockReturnThis(),
    data: vi.fn((key: string, value?: unknown) => {
      if (value !== undefined) {
        dataMap.set(key, value);
        return handle;
      }
      return dataMap.get(key);
    }),
    destroy: vi.fn(),
    init: vi.fn(),
    positionImmediate: vi.fn().mockReturnThis(),
    clearImmediate: vi.fn().mockReturnThis(),
    line: vi.fn().mockReturnThis(),
    gradient: vi.fn().mockReturnThis(),
    boxShadow: vi.fn().mockReturnThis(),
    bezier: vi.fn().mockReturnThis(),
    active: vi.fn().mockReturnThis(),
    transparent: vi.fn().mockReturnThis(),
    opaque: vi.fn().mockReturnThis(),
    depth: vi.fn().mockReturnThis(),
    pivot: vi.fn().mockReturnThis(),
    anchor: vi.fn().mockReturnThis(),
    skew: vi.fn().mockReturnThis(),
    boundingRadius: vi.fn().mockReturnThis(),
    blendMode: vi.fn().mockReturnThis(),
    alphaTest: vi.fn().mockReturnThis(),
    clipRect: vi.fn().mockReturnThis(),
    stencilMask: vi.fn().mockReturnThis(),
    stencilTest: vi.fn().mockReturnThis(),
    alphaMask: vi.fn().mockReturnThis(),
    material: vi.fn().mockReturnThis(),
    spriteFrame: vi.fn().mockReturnThis(),
    mesh2D: vi.fn().mockReturnThis(),
    roundedRect: vi.fn().mockReturnThis(),
    circle: vi.fn().mockReturnThis(),
    ellipse: vi.fn().mockReturnThis(),
    arc: vi.fn().mockReturnThis(),
    sector: vi.fn().mockReturnThis(),
    nineSlice: vi.fn().mockReturnThis(),
    gradient2: vi.fn().mockReturnThis(),
    polyline: vi.fn().mockReturnThis(),
    cubicBezier: vi.fn().mockReturnThis(),
    polygon: vi.fn().mockReturnThis(),
    svgPath: vi.fn().mockReturnThis(),
    light: vi.fn().mockReturnThis(),
    shadows: vi.fn().mockReturnThis(),
    castsShadow: vi.fn().mockReturnThis(),
    receivesLight: vi.fn().mockReturnThis(),
    lightLayers: vi.fn().mockReturnThis(),
    receiverLayers: vi.fn().mockReturnThis(),
    occluderLayers: vi.fn().mockReturnThis(),
    normalMap: vi.fn().mockReturnThis(),
    emissiveMap: vi.fn().mockReturnThis(),
    specular: vi.fn().mockReturnThis(),
    text: vi.fn().mockReturnThis(),
    rigidBody: vi.fn().mockReturnThis(),
    gravityScale: vi.fn().mockReturnThis(),
    linearDamping: vi.fn().mockReturnThis(),
    linearVelocity: vi.fn().mockReturnThis(),
    angularVelocity: vi.fn().mockReturnThis(),
    lockedAxes: vi.fn().mockReturnThis(),
    canSleep: vi.fn().mockReturnThis(),
    bodyEnabled: vi.fn().mockReturnThis(),
    dominanceGroup: vi.fn().mockReturnThis(),
    softCcdPrediction: vi.fn().mockReturnThis(),
    additionalMassProperties: vi.fn().mockReturnThis(),
    collider: vi.fn().mockReturnThis(),
    colliderEx: vi.fn().mockReturnThis(),
    colliderEvents: vi.fn().mockReturnThis(),
    frictionCombineRule: vi.fn().mockReturnThis(),
    restitutionCombineRule: vi.fn().mockReturnThis(),
    colliderOffset: vi.fn().mockReturnThis(),
    contactForceThreshold: vi.fn().mockReturnThis(),
    contactSkin: vi.fn().mockReturnThis(),
    oneWayPlatform: vi.fn().mockReturnThis(),
    conveyor: vi.fn().mockReturnThis(),
    collisionGroups32: vi.fn().mockReturnThis(),
    solverGroups32: vi.fn().mockReturnThis(),
    characterController: vi.fn().mockReturnThis(),
    characterConfig: vi.fn().mockReturnThis(),
    characterConfigEx: vi.fn().mockReturnThis(),
    characterUp: vi.fn().mockReturnThis(),
    revoluteJoint: vi.fn(() => ({ id: 1 })),
    prismaticJoint: vi.fn(() => ({ id: 2 })),
    fixedJoint: vi.fn(() => ({ id: 3 })),
    ropeJoint: vi.fn(() => ({ id: 4 })),
    springJoint: vi.fn(() => ({ id: 5 })),
    distanceJoint: vi.fn(() => ({ id: 6 })),
    pinSlotJoint: vi.fn(() => ({ id: 7 })),
    pickable: vi.fn().mockReturnThis(),
    interactive: vi.fn().mockReturnThis(),
    hitLayer: vi.fn().mockReturnThis(),
    cursor: vi.fn().mockReturnThis(),
    [Symbol.dispose]: vi.fn(),
  } as unknown as EntityHandle;
  return handle;
}

function mockEngine(): Hyperion {
  return {
    spawn: vi.fn(() => mockHandle()),
  } as unknown as Hyperion;
}

describe('PrefabRegistry', () => {
  beforeEach(() => {
    nextId = 100;
    vi.clearAllMocks();
  });

  it('registers and checks existence', () => {
    const engine = mockEngine();
    const reg = new PrefabRegistry(engine);
    const t: PrefabTemplate = { root: {} };
    reg.register('bullet', t);
    expect(reg.has('bullet')).toBe(true);
    expect(reg.has('missile')).toBe(false);
  });

  it('lists registered names', () => {
    const engine = mockEngine();
    const reg = new PrefabRegistry(engine);
    reg.register('a', { root: {} });
    reg.register('b', { root: {} });
    expect(reg.list()).toEqual(['a', 'b']);
  });

  it('throws on duplicate registration', () => {
    const engine = mockEngine();
    const reg = new PrefabRegistry(engine);
    reg.register('x', { root: {} });
    expect(() => reg.register('x', { root: {} })).toThrow("Prefab 'x' is already registered");
  });

  it('unregisters a template', () => {
    const engine = mockEngine();
    const reg = new PrefabRegistry(engine);
    reg.register('tmp', { root: {} });
    expect(reg.has('tmp')).toBe(true);
    reg.unregister('tmp');
    expect(reg.has('tmp')).toBe(false);
  });

  it('spawns root-only prefab with position and velocity', () => {
    const handles: EntityHandle[] = [];
    const engine = {
      spawn: vi.fn(() => { const h = mockHandle(); handles.push(h); return h; }),
    } as unknown as Hyperion;
    const reg = new PrefabRegistry(engine);
    reg.register('ship', { root: { position: [1, 2, 3], velocity: [4, 5, 6] } });
    const inst = reg.spawn('ship');
    expect(engine.spawn).toHaveBeenCalledTimes(1);
    expect(inst.root).toBe(handles[0]);
    expect(handles[0].position).toHaveBeenCalledWith(1, 2, 3);
    expect(handles[0].velocity).toHaveBeenCalledWith(4, 5, 6);
  });

  it('applies node.visible when defined', () => {
    const handles: EntityHandle[] = [];
    const engine = {
      spawn: vi.fn(() => { const h = mockHandle(); handles.push(h); return h; }),
    } as unknown as Hyperion;
    const reg = new PrefabRegistry(engine);
    reg.register('ghost', { root: { visible: false } });
    reg.spawn('ghost');
    expect(handles[0].visible).toHaveBeenCalledWith(false);
  });

  it('applies node.uvRect, node.tint, and node.alpha when defined', () => {
    const handles: EntityHandle[] = [];
    const engine = {
      spawn: vi.fn(() => { const h = mockHandle(); handles.push(h); return h; }),
    } as unknown as Hyperion;
    const reg = new PrefabRegistry(engine);
    reg.register('sprite', {
      root: { uvRect: [0, 0, 0.5, 0.5], tint: [0.8, 0.9, 1], alpha: 0.6 },
    });
    reg.spawn('sprite');
    expect(handles[0].uvRect).toHaveBeenCalledWith(0, 0, 0.5, 0.5);
    expect(handles[0].tint).toHaveBeenCalledWith(0.8, 0.9, 1, undefined);
    expect(handles[0].alpha).toHaveBeenCalledWith(0.6);
  });

  it('spawns prefab with children attached to root', () => {
    const handles: EntityHandle[] = [];
    const engine = {
      spawn: vi.fn(() => { const h = mockHandle(); handles.push(h); return h; }),
    } as unknown as Hyperion;
    const reg = new PrefabRegistry(engine);
    reg.register('tank', {
      root: { position: [0, 0, 0] },
      children: { turret: { position: [0, 1, 0] } },
    });
    const inst = reg.spawn('tank');
    // 1 root + 1 child = 2 spawns
    expect(engine.spawn).toHaveBeenCalledTimes(2);
    const rootId = handles[0].id;
    // child was parented to root
    expect(handles[1].parent).toHaveBeenCalledWith(rootId);
    // child is accessible by name
    expect(inst.child('turret')).toBe(handles[1]);
  });

  it('applies spawn overrides to root position', () => {
    const handles: EntityHandle[] = [];
    const engine = {
      spawn: vi.fn(() => { const h = mockHandle(); handles.push(h); return h; }),
    } as unknown as Hyperion;
    const reg = new PrefabRegistry(engine);
    reg.register('dot', { root: { position: [10, 20, 30] } });
    reg.spawn('dot', { x: 99, y: 88, z: 77 });
    // The override position call happens after the template position call
    const positionCalls = (handles[0].position as ReturnType<typeof vi.fn>).mock.calls;
    // Last call should be the override
    const lastCall = positionCalls[positionCalls.length - 1];
    expect(lastCall).toEqual([99, 88, 77]);
  });

  it('spawn override x/y replaces root position x/y, preserves z', () => {
    const handles: EntityHandle[] = [];
    const engine = {
      spawn: vi.fn(() => { const h = mockHandle(); handles.push(h); return h; }),
    } as unknown as Hyperion;
    const reg = new PrefabRegistry(engine);
    reg.register('dot', { root: { position: [10, 20, 30] } });
    reg.spawn('dot', { x: 99, y: 88 });
    const positionCalls = (handles[0].position as ReturnType<typeof vi.fn>).mock.calls;
    const lastCall = positionCalls[positionCalls.length - 1];
    // x/y overridden, z preserved from template
    expect(lastCall).toEqual([99, 88, 30]);
  });

  it('applies uniform scale', () => {
    const handles: EntityHandle[] = [];
    const engine = {
      spawn: vi.fn(() => { const h = mockHandle(); handles.push(h); return h; }),
    } as unknown as Hyperion;
    const reg = new PrefabRegistry(engine);
    reg.register('big', { root: { scale: 3 } });
    reg.spawn('big');
    expect(handles[0].scale).toHaveBeenCalledWith(3, 3, 3);
  });

  it('applies 3-component scale', () => {
    const handles: EntityHandle[] = [];
    const engine = {
      spawn: vi.fn(() => { const h = mockHandle(); handles.push(h); return h; }),
    } as unknown as Hyperion;
    const reg = new PrefabRegistry(engine);
    reg.register('wide', { root: { scale: [2, 1, 0.5] } });
    reg.spawn('wide');
    expect(handles[0].scale).toHaveBeenCalledWith(2, 1, 0.5);
  });

  it('applies rotation as z-axis quaternion', () => {
    const handles: EntityHandle[] = [];
    const engine = {
      spawn: vi.fn(() => { const h = mockHandle(); handles.push(h); return h; }),
    } as unknown as Hyperion;
    const reg = new PrefabRegistry(engine);
    const angle = Math.PI / 2;
    reg.register('rotated', { root: { rotation: angle } });
    reg.spawn('rotated');
    const half = angle / 2;
    expect(handles[0].rotation).toHaveBeenCalledWith(0, 0, Math.sin(half), Math.cos(half));
  });

  it('applies texture, mesh, primitive', () => {
    const handles: EntityHandle[] = [];
    const engine = {
      spawn: vi.fn(() => { const h = mockHandle(); handles.push(h); return h; }),
    } as unknown as Hyperion;
    const reg = new PrefabRegistry(engine);
    reg.register('textured', { root: { texture: 42 as TextureHandle, mesh: 7, primitive: RenderPrimitiveType.Quad } });
    reg.spawn('textured');
    expect(handles[0].texture).toHaveBeenCalledWith(42);
    expect(handles[0].mesh).toHaveBeenCalledWith(7);
    expect(handles[0].primitive).toHaveBeenCalledWith(RenderPrimitiveType.Quad);
  });

  it('applies named primParams via PRIM_PARAMS_SCHEMA', () => {
    const handles: EntityHandle[] = [];
    const engine = {
      spawn: vi.fn(() => { const h = mockHandle(); handles.push(h); return h; }),
    } as unknown as Hyperion;
    const reg = new PrefabRegistry(engine);
    reg.register('shadow', {
      root: {
        primitive: RenderPrimitiveType.BoxShadow,
        primParams: { rectW: 48, rectH: 16, blur: 8, a: 0.5 },
      },
    });
    reg.spawn('shadow');
    expect(handles[0].primitive).toHaveBeenCalledWith(RenderPrimitiveType.BoxShadow);
    // resolvePrimParams for BoxShadow: rectW=0, rectH=1, cornerRadius=2, blur=3, r=4, g=5, b=6, a=7
    // So result should be [48, 16, 0, 8, 0, 0, 0, 0.5]
    expect(producer.setPrimParams0).toHaveBeenCalledWith(handles[0].id, 48, 16, 0, 8);
    expect(producer.setPrimParams1).toHaveBeenCalledWith(handles[0].id, 0, 0, 0, 0.5);
  });

  it('applies data map', () => {
    const handles: EntityHandle[] = [];
    const engine = {
      spawn: vi.fn(() => { const h = mockHandle(); handles.push(h); return h; }),
    } as unknown as Hyperion;
    const reg = new PrefabRegistry(engine);
    reg.register('tagged', { root: { data: { team: 'red', hp: 100 } } });
    reg.spawn('tagged');
    expect(handles[0].data).toHaveBeenCalledWith('team', 'red');
    expect(handles[0].data).toHaveBeenCalledWith('hp', 100);
  });

  it('throws on spawn of unregistered prefab', () => {
    const engine = mockEngine();
    const reg = new PrefabRegistry(engine);
    expect(() => reg.spawn('ghost')).toThrow("Prefab 'ghost' is not registered");
  });

  it('spawns recursive hierarchies and nested prefabs with dot-path access and deep overrides', () => {
    const handles: EntityHandle[] = [];
    const engine = {
      spawn: vi.fn(() => { const h = mockHandle(); handles.push(h); return h; }),
      assets: { get: vi.fn((k: string) => (k === 'hero' ? (77 as TextureHandle) : undefined)) },
    } as unknown as Hyperion;
    const reg = new PrefabRegistry(engine);

    reg.register('muzzle', {
      root: {
        tint: [1, 1, 1],
        data: { kind: 'muzzle', dmg: 10 },
      },
    });
    reg.register('tank', {
      root: {
        textureKey: 'hero',
        depth: 2,
        transparent: true,
        children: {
          turret: {
            position: [0, 1],
            children: {
              muzzle: {
                prefab: 'muzzle',
                position: [2, 0],
                data: { team: 'blue' },
              },
            },
          },
        },
      },
      joints: [{ from: 'root', to: 'turret', kind: 'revolute', anchorAx: 0, anchorAy: 1 }],
    });

    const inst = reg.spawn('tank', {
      x: 5,
      y: 6,
      root: { alpha: 0.8 },
      nodes: {
        'turret.muzzle': { tint: [1, 0, 0], data: { dmg: 50 } },
      },
    });

    const root = inst.root;
    const turret = inst.child('turret')!;
    const muzzle = inst.child('turret.muzzle')!;
    expect(root.texture).toHaveBeenCalledWith(77);
    expect(root.depth).toHaveBeenCalledWith(2);
    expect(root.transparent).toHaveBeenCalled();
    expect(root.alpha).toHaveBeenCalledWith(0.8);
    expect(root.position).toHaveBeenLastCalledWith(5, 6, 0);
    expect(turret.parent).toHaveBeenCalledWith(root.id);
    expect(muzzle.parent).toHaveBeenCalledWith(turret.id);
    expect(muzzle.position).toHaveBeenLastCalledWith(2, 0, 0);
    expect(muzzle.tint).toHaveBeenLastCalledWith(1, 0, 0, undefined);
    expect(muzzle.data).toHaveBeenCalledWith('kind', 'muzzle');
    expect(muzzle.data).toHaveBeenCalledWith('team', 'blue');
    expect(muzzle.data).toHaveBeenCalledWith('dmg', 50);
    expect(inst.subInstance('turret.muzzle')).toBeDefined();
    expect(inst.joints).toHaveLength(1);
    expect(root.revoluteJoint).toHaveBeenCalledWith(turret, { anchorAx: 0, anchorAy: 1 });
  });

  it('applies full C12.1 component coverage (physics, lighting, text, vector, picking)', () => {
    const handles: EntityHandle[] = [];
    const engine = {
      spawn: vi.fn(() => { const h = mockHandle(); handles.push(h); return h; }),
    } as unknown as Hyperion;
    const reg = new PrefabRegistry(engine);

    reg.register('rich', {
      root: {
        active: false,
        anchor: [0.5, 0],
        skew: [0.1, 0.2],
        boundingRadius: 12,
        blendMode: 'additive',
        alphaTest: 0.5,
        clipRect: { x: 1, y: 2, width: 30, height: 40 },
        stencilMask: { ref: 3, writeColor: false },
        material: 4,
        light: { type: 'spot', color: '#ffffff', energy: 2, range: 15 },
        shadows: 0.8,
        castsShadow: true,
        receivesLight: true,
        lightLayers: 0x03,
        receiverLayers: 0x01,
        occluderLayers: 0x02,
        normalMap: 9 as TextureHandle,
        emissiveMap: { texture: 10 as TextureHandle, intensity: 1.5 },
        specular: { intensity: 0.6, shininess: 48 },
        text: { content: 'Hi', options: { fontSize: 2 } },
        roundedRect: { width: 4, height: 2, options: { radii: 0.5 } },
        rigidBody: {
          type: 'dynamic',
          gravityScale: 0.5,
          linearDamping: 0.1,
          linearVelocity: [1, 2],
          angularVelocity: 0.3,
          lockedAxes: { rotation: true },
          canSleep: false,
          dominanceGroup: 2,
          additionalMass: { mass: 5, comX: 0, comY: 0, inertia: 1 },
        },
        collider: [
          { shape: 'box', width: 2, height: 2, friction: 0.4, events: { collision: true } },
          { kind: 'ex', config: { shape: 'circle', p0: 1 } },
        ],
        characterController: { config: { maxSlopeClimbAngle: 0.7 }, up: [0, 1] },
        pickable: true,
        interactive: true,
        hitLayer: 4,
        cursor: 'pointer',
      },
    });

    const inst = reg.spawn('rich');
    const h = inst.root;
    expect(h.active).toHaveBeenCalledWith(false);
    expect(h.anchor).toHaveBeenCalledWith(0.5, 0);
    expect(h.skew).toHaveBeenCalledWith(0.1, 0.2);
    expect(h.boundingRadius).toHaveBeenCalledWith(12);
    expect(h.blendMode).toHaveBeenCalledWith('additive');
    expect(h.alphaTest).toHaveBeenCalledWith(0.5);
    expect(h.clipRect).toHaveBeenCalledWith({ x: 1, y: 2, width: 30, height: 40 });
    expect(h.stencilMask).toHaveBeenCalledWith(3, { writeColor: false });
    expect(h.material).toHaveBeenCalledWith(4);
    expect(h.light).toHaveBeenCalled();
    expect(h.shadows).toHaveBeenCalledWith(0.8);
    expect(h.castsShadow).toHaveBeenCalledWith(true);
    expect(h.receivesLight).toHaveBeenCalledWith(true);
    expect(h.lightLayers).toHaveBeenCalledWith(0x03);
    expect(h.receiverLayers).toHaveBeenCalledWith(0x01);
    expect(h.occluderLayers).toHaveBeenCalledWith(0x02);
    expect(h.normalMap).toHaveBeenCalledWith(9);
    expect(h.emissiveMap).toHaveBeenCalledWith(10, 1.5);
    expect(h.specular).toHaveBeenCalledWith(0.6, 48);
    expect(h.text).toHaveBeenCalledWith('Hi', { fontSize: 2 });
    expect(h.roundedRect).toHaveBeenCalledWith(4, 2, { radii: 0.5 });
    expect(h.rigidBody).toHaveBeenCalledWith('dynamic');
    expect(h.gravityScale).toHaveBeenCalledWith(0.5);
    expect(h.linearDamping).toHaveBeenCalledWith(0.1);
    expect(h.linearVelocity).toHaveBeenCalledWith(1, 2);
    expect(h.angularVelocity).toHaveBeenCalledWith(0.3);
    expect(h.lockedAxes).toHaveBeenCalledWith({ rotation: true });
    expect(h.canSleep).toHaveBeenCalledWith(false);
    expect(h.dominanceGroup).toHaveBeenCalledWith(2);
    expect(h.additionalMassProperties).toHaveBeenCalledWith(5, 0, 0, 1);
    expect(h.collider).toHaveBeenCalledWith('box', { width: 2, height: 2, friction: 0.4, events: { collision: true } });
    expect(h.colliderEx).toHaveBeenCalledWith({ shape: 'circle', p0: 1 });
    expect(h.characterController).toHaveBeenCalled();
    expect(h.characterConfig).toHaveBeenCalledWith({ maxSlopeClimbAngle: 0.7 });
    expect(h.characterUp).toHaveBeenCalledWith(0, 1);
    expect(h.pickable).toHaveBeenCalledWith(true);
    expect(h.interactive).toHaveBeenCalledWith(true);
    expect(h.hitLayer).toHaveBeenCalledWith(4);
    expect(h.cursor).toHaveBeenCalledWith('pointer');
  });

  it('detects direct and indirect circular prefab references at register time', () => {
    const engine = mockEngine();
    const reg = new PrefabRegistry(engine);
    expect(() =>
      reg.register('self', { root: { children: { me: { prefab: 'self' } } } }),
    ).toThrow(/Circular prefab reference/i);

    reg.register('b', { root: { children: { back: { prefab: 'a' } } } });
    expect(() =>
      reg.register('a', { root: { children: { next: { prefab: 'b' } } } }),
    ).toThrow(/Circular prefab reference/i);
  });

  it('cleans up already-spawned entities if a nested prefab reference is missing', () => {
    const handles: EntityHandle[] = [];
    const engine = {
      spawn: vi.fn(() => { const h = mockHandle(); handles.push(h); return h; }),
    } as unknown as Hyperion;
    const reg = new PrefabRegistry(engine);
    reg.register('broken', {
      root: {
        children: {
          ok: {},
          missing: { prefab: 'does-not-exist' },
        },
      },
    });
    expect(() => reg.spawn('broken')).toThrow(/not registered/i);
    expect(handles).toHaveLength(2);
    expect(handles[1].destroy).toHaveBeenCalled();
    expect(handles[0].destroy).toHaveBeenCalled();
  });

  it('exposes get() and validateCycles() on PrefabRegistry', () => {
    const engine = mockEngine();
    const reg = new PrefabRegistry(engine);
    const tpl: PrefabTemplate = { root: { position: [1, 2] } };
    reg.register('p', tpl);
    expect(reg.get('p')).toBe(tpl);
    expect(reg.get('missing')).toBeUndefined();
    expect(() => reg.validateCycles('p')).not.toThrow();
    expect(() => reg.validateCycles()).not.toThrow();
  });
});
