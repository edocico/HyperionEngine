import { describe, it, expect, vi } from 'vitest';
import { RawAPI } from './raw-api';
import type { BackpressuredProducer } from './backpressure';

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
    setVisible: vi.fn(() => true),
    writeCommand: vi.fn(() => true),
    flush: vi.fn(),
    pendingCount: 0,
    freeSpace: 1000,
  } as unknown as BackpressuredProducer;
}

describe('RawAPI', () => {
  it('spawn allocates a numeric ID and sends Transform2D command by default (Decision 1)', () => {
    const p = mockProducer();
    let nextId = 0;
    const raw = new RawAPI(p, () => nextId++);
    const id = raw.spawn();
    expect(id).toBe(0);
    expect(p.spawnEntity).toHaveBeenCalledWith(0, true);
  });

  it('spawn({ mode: "3d" }) spawns a 3D entity explicitly', () => {
    const p = mockProducer();
    const raw = new RawAPI(p, () => 4);
    raw.spawn({ mode: '3d' });
    expect(p.spawnEntity).toHaveBeenCalledWith(4, false);
  });

  it('spawn rejects an unknown mode before allocating an id', () => {
    const p = mockProducer();
    const allocate = vi.fn(() => 4);
    const raw = new RawAPI(p, allocate);
    expect(() => raw.spawn({ mode: '4d' as never })).toThrow(/mode/);
    expect(allocate).not.toHaveBeenCalled();
    expect(p.spawnEntity).not.toHaveBeenCalled();
  });

  it('z is optional: setPosition/setVelocity default 0, setScale sz 1', () => {
    const p = mockProducer();
    const raw = new RawAPI(p, () => 0);
    raw.setPosition(0, 1, 2);
    raw.setVelocity(0, 3, 4);
    raw.setScale(0, 2, 3);
    expect(p.setPosition).toHaveBeenCalledWith(0, 1, 2, 0);
    expect(p.setVelocity).toHaveBeenCalledWith(0, 3, 4, 0);
    expect(p.setScale).toHaveBeenCalledWith(0, 2, 3, 1);
  });

  it('despawn sends DespawnEntity command', () => {
    const p = mockProducer();
    const raw = new RawAPI(p, () => 5);
    raw.despawn(5);
    expect(p.despawnEntity).toHaveBeenCalledWith(5);
  });

  it('setPosition delegates to producer', () => {
    const p = mockProducer();
    const raw = new RawAPI(p, () => 0);
    raw.setPosition(0, 1, 2, 3);
    expect(p.setPosition).toHaveBeenCalledWith(0, 1, 2, 3);
  });

  it('setVelocity delegates to producer', () => {
    const p = mockProducer();
    const raw = new RawAPI(p, () => 0);
    raw.setVelocity(0, 4, 5, 6);
    expect(p.setVelocity).toHaveBeenCalledWith(0, 4, 5, 6);
  });
});

describe('RawAPI with id hooks (id reuse)', () => {
  function hooks(live: Set<number>) {
    let next = 0;
    return {
      allocate: vi.fn(() => { const id = next++; live.add(id); return id; }),
      release: vi.fn((id: number) => live.delete(id)),
      isLive: (id: number) => live.has(id),
    };
  }

  it('despawn sends the command only when the id was released', () => {
    const p = mockProducer();
    const live = new Set<number>();
    const raw = new RawAPI(p, hooks(live));
    const id = raw.spawn();
    raw.despawn(id);
    raw.despawn(id);
    raw.despawn(99);
    expect(p.despawnEntity).toHaveBeenCalledTimes(1);
    expect(p.despawnEntity).toHaveBeenCalledWith(id);
  });

  it('drops setters addressed to an id that is not live', () => {
    const p = mockProducer();
    const live = new Set<number>();
    const raw = new RawAPI(p, hooks(live));
    const id = raw.spawn();
    raw.setPosition(id, 1, 2, 3);
    raw.despawn(id);
    raw.setPosition(id, 4, 5, 6);
    raw.setVelocity(id, 1, 1, 1);
    raw.setParent(id, 0);
    expect(p.setPosition).toHaveBeenCalledTimes(1);
    expect(p.setVelocity).not.toHaveBeenCalled();
    expect(p.setParent).not.toHaveBeenCalled();
  });

  it('setVisible forwards to producer for live entities and drops for dead entities', () => {
    const p = mockProducer();
    const live = new Set<number>();
    const raw = new RawAPI(p, hooks(live));
    const id = raw.spawn();
    (raw as any).setVisible(id, false);
    expect((p as any).setVisible).toHaveBeenCalledWith(id, false);
    raw.despawn(id);
    (raw as any).setVisible(id, true);
    expect((p as any).setVisible).toHaveBeenCalledTimes(1);
  });

  it('setActive forwards to producer for live entities and drops for dead entities (C1.5)', () => {
    const p = mockProducer() as BackpressuredProducer & { setActive: ReturnType<typeof vi.fn> };
    (p as any).setActive = vi.fn(() => true);
    const live = new Set<number>();
    const raw = new RawAPI(p, hooks(live));
    const id = raw.spawn();
    (raw as unknown as { setActive(id: number, active: boolean): void }).setActive(id, false);
    expect(p.setActive).toHaveBeenCalledWith(id, false);
    raw.despawn(id);
    (raw as unknown as { setActive(id: number, active: boolean): void }).setActive(id, true);
    expect(p.setActive).toHaveBeenCalledTimes(1);
  });

  it('C2.5: full RawAPI parity methods forward when live and drop when not live', () => {
    const p = {
      ...mockProducer(),
      setRotation2D: vi.fn(() => true),
      setDepth: vi.fn(() => true),
      setAnchor: vi.fn(() => true),
      setSkew: vi.fn(() => true),
      setAlpha: vi.fn(() => true),
      setTransparent: vi.fn(() => true),
      setPrimParams0: vi.fn(() => true),
      setPrimParams1: vi.fn(() => true),
      unparentKeepWorld: vi.fn(() => true),
      despawnRecursive: vi.fn(() => true),
      setLightFlags: vi.fn(() => true),
      setLightingFlags: vi.fn(() => true),
      createRigidBody: vi.fn(() => true),
      createCollider: vi.fn(() => true),
      createSegmentCollider: vi.fn(() => true),
      setGravityScale: vi.fn(() => true),
      setLinearDamping: vi.fn(() => true),
      applyForce: vi.fn(() => true),
      applyImpulse: vi.fn(() => true),
      applyTorque: vi.fn(() => true),
      applyTorqueImpulse: vi.fn(() => true),
      addTorque: vi.fn(() => true),
      resetForces: vi.fn(() => true),
      createCharacterController: vi.fn(() => true),
      setCharacterConfig: vi.fn(() => true),
      moveCharacter: vi.fn(() => true),
      createRevoluteJoint: vi.fn((a: number, b: number) => ({ __brand: 'JointHandle' as const, _jointId: 1, _entityA: a + b })),
      createPrismaticJoint: vi.fn((a: number) => ({ __brand: 'JointHandle' as const, _jointId: 2, _entityA: a })),
      createFixedJoint: vi.fn((a: number) => ({ __brand: 'JointHandle' as const, _jointId: 3, _entityA: a })),
      createRopeJoint: vi.fn((a: number) => ({ __brand: 'JointHandle' as const, _jointId: 4, _entityA: a })),
      createSpringJoint: vi.fn((a: number) => ({ __brand: 'JointHandle' as const, _jointId: 5, _entityA: a })),
    } as unknown as BackpressuredProducer & Record<string, ReturnType<typeof vi.fn>>;

    const live = new Set<number>();
    const imm = {
      set: vi.fn(),
      setTransform: vi.fn(),
      clear: vi.fn(),
      setParent: vi.fn(),
    };
    let next = 0;
    const raw = new RawAPI(p, {
      allocate: () => { const id = next++; live.add(id); return id; },
      release: (id) => live.delete(id),
      isLive: (id) => live.has(id),
      immediateState: imm as any,
    });
    const a = raw.spawn();
    const b = raw.spawn();

    raw.setPositionImmediate(a, 1, 2);
    expect(p.setPosition).toHaveBeenLastCalledWith(a, 1, 2, 0);
    expect(imm.set).toHaveBeenCalledWith(a, 1, 2, 0);
    raw.clearImmediate(a);
    expect(imm.clear).toHaveBeenCalledWith(a);
    raw.setRotation2D(a, 0.5);
    expect(p.setRotation2D).toHaveBeenCalledWith(a, 0.5);
    raw.setRotationImmediate(a, 0.25);
    expect(imm.setTransform).toHaveBeenLastCalledWith(a, { rotZ: 0.25 });
    raw.setScaleImmediate(a, 2, 3);
    expect(imm.setTransform).toHaveBeenLastCalledWith(a, { scaleX: 2, scaleY: 3, scaleZ: 1 });
    raw.setDepth(a, 4);
    expect(p.setDepth).toHaveBeenCalledWith(a, 4);
    raw.setAnchor(a, 0.25, 0.75);
    expect(p.setAnchor).toHaveBeenLastCalledWith(a, -0.25, 0.25);
    raw.setPivot(a, 3, 4);
    expect(p.setAnchor).toHaveBeenLastCalledWith(a, 3, 4);
    raw.setSkew(a, 0.1, 0.2);
    expect(p.setSkew).toHaveBeenCalledWith(a, 0.1, 0.2);
    raw.setAlpha(a, 0.5);
    expect(p.setAlpha).toHaveBeenCalledWith(a, 0.5);
    raw.setTransparent(a, true);
    expect(p.setTransparent).toHaveBeenCalledWith(a, 1);
    raw.setPrimitive(a, 1);
    expect(p.setRenderPrimitive).toHaveBeenCalledWith(a, 1);
    raw.setPrimParams0(a, 1, 2, 3, 4);
    raw.setPrimParams1(a, 5, 6, 7, 8);
    raw.setUvRect(a, 0, 0, 0.5, 0.5);
    raw.setTint(a, 0, 0, 0, 0);
    expect(p.setPrimParams1).toHaveBeenLastCalledWith(a, 0, 0, 0, -1);

    raw.setLightFlags(a, 0, 1, 0b11);
    raw.setLight(a, { type: 'point', color: [1, 0.5, 0], energy: 2, range: 10 });
    raw.setCastsShadow(a, true);
    raw.setReceivesLight(a, true);
    raw.setLightLayers(a, 0b10);
    expect(p.setLightingFlags).toHaveBeenCalled();

    raw.createRigidBody(a, 'dynamic');
    raw.createCollider(a, 'circle', { radius: 1 });
    raw.createSegmentCollider(a, 0, 0, 1, 0);
    raw.setGravityScale(a, 0.5);
    raw.setLinearDamping(a, 0.2);
    raw.applyForce(a, 1, 2);
    raw.applyImpulse(a, 3, 4);
    raw.applyTorque(a, 5);
    raw.applyTorqueImpulse(a, 6);
    raw.addTorque(a, 7);
    raw.resetForces(a);
    raw.createCharacterController(a);
    raw.setCharacterConfig(a, { maxSlopeClimbAngle: 0.5 });
    raw.moveCharacter(a, 1, 0);
    expect(raw.createRevoluteJoint(a, b)).toBeTruthy();
    expect(raw.createPrismaticJoint(a, b)).toBeTruthy();
    expect(raw.createFixedJoint(a, b)).toBeTruthy();
    expect(raw.createRopeJoint(a, b, 5)).toBeTruthy();
    expect(raw.createSpringJoint(a, b, 2)).toBeTruthy();

    raw.unparent(a, { keepWorldTransform: true });
    expect(p.unparentKeepWorld).toHaveBeenCalledWith(a);
    raw.unparent(a);
    expect(p.setParent).toHaveBeenCalledWith(a, 0xFFFFFFFF);
    raw.despawnRecursive(a);
    expect(p.despawnRecursive).toHaveBeenCalledWith(a);

    // Dead IDs drop commands cleanly
    live.delete(b);
    const alphaSpy = p.setAlpha as unknown as ReturnType<typeof vi.fn>;
    const alphaBefore = alphaSpy.mock.calls.length;
    raw.setAlpha(b, 0.1);
    expect(alphaSpy.mock.calls.length).toBe(alphaBefore);
    expect(raw.createFixedJoint(a, b)).toBeNull();
  });
});
