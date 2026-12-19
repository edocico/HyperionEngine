import { afterEach, describe, expect, it } from 'vitest';
import type { EntityHandle } from './entity-handle';
import type { BrokenJointEvent, DetailedContactEvent } from './physics-api';
import { checkC6Physics, C6_PHYSICS_CHECK_NAMES } from './demo/c6-physics-checks';
import { createTestReporter } from './demo/types';
import {
  checkRealWasmFreshness,
  createHeadlessRealEngine,
  destroyTrackedEngines,
} from './real-wasm.fixture';
import type { SystemViews } from './system-views';

const phys2dStatus = checkRealWasmFreshness('physics');
const physLiteStatus = checkRealWasmFreshness('physics-lite');
const requireReal = process.env.HYPERION_REQUIRE_REAL_WASM === '1';

const run2d = phys2dStatus.ok;
const runLite = physLiteStatus.ok;

function encodeVec2Bytes(pairs: readonly [number, number][]): Uint8Array {
  const buf = new ArrayBuffer(pairs.length * 8);
  const view = new DataView(buf);
  for (let i = 0; i < pairs.length; i++) {
    view.setFloat32(i * 8, pairs[i][0], true);
    view.setFloat32(i * 8 + 4, pairs[i][1], true);
  }
  return new Uint8Array(buf);
}

describe('C6 real-WASM freshness gate', () => {
  if (requireReal) {
    it('enforces fresh physics and physics-lite WASM builds under HYPERION_REQUIRE_REAL_WASM=1', () => {
      expect(phys2dStatus.ok, phys2dStatus.reason).toBe(true);
      expect(physLiteStatus.ok, physLiteStatus.reason).toBe(true);
    });
  } else {
    it('reports freshness status', () => {
      expect(typeof phys2dStatus.ok).toBe('boolean');
      expect(typeof physLiteStatus.ok).toBe('boolean');
    });
  }
});

afterEach(() => {
  destroyTrackedEngines();
});

describe.skipIf(!run2d && !runLite).each([
  { backend: '2d' as const, enabled: run2d },
  { backend: 'lite' as const, enabled: runLite },
].filter((e) => e.enabled))('C6 shared physics 2.0 / lite contract ($backend)', ({ backend }) => {
  it.each(['C', 'B'] as const)(
    `reports physicsBackend='${backend}', extended queries, bodyState, lockedAxes, hooks and 32-bit groups in Mode %s`,
    async (mode) => {
      const { engine, advance } = await createHeadlessRealEngine({
        mode,
        physics: backend,
        physicsConfig: { gravity: { x: 0, y: -10 } },
      });

      expect(engine.wasmFeatures.physics2d).toBe(true);
      expect(engine.wasmFeatures.physicsBackend).toBe(backend);

      const pos = new Map<number, [number, number]>();
      const hook = (_dt: number, views?: SystemViews) => {
        if (!views) return;
        for (let slot = 0; slot < views.entityCount; slot++) {
          pos.set(views.entityIds[slot], [views.transforms[slot * 16 + 12], views.transforms[slot * 16 + 13]]);
        }
      };
      engine.addHook('postTick', hook);

      const detailed: DetailedContactEvent[] = [];
      let sawDelimiter = false;
      const unsubDet = engine.physics.onDetailedContact((e) => {
        if (e.isTickDelimiter) sawDelimiter = true;
        else if (e.started) detailed.push(e);
      });

      const stepN = async (n: number) => {
        for (let i = 0; i < n; i++) await advance();
      };

      // 1. Extended queries + body-type exclusions (0-tick fresh after spawn+step).
      const bFix = engine.spawn({ mode: '2d' }).position(10, 0).rigidBody('static').collider('box', { width: 2, height: 2 });
      const bDyn = engine
        .spawn({ mode: '2d' })
        .position(20, 0)
        .rigidBody('dynamic')
        .gravityScale(1) // locked Y must keep body at y=0 even under gravity (Rapier zeroes effective_inv_mass, not set_linvel)
        .lockedAxes({ y: true, rotation: true })
        .collider('box', { width: 2, height: 2 });
      const bKin = engine.spawn({ mode: '2d' }).position(30, 0).rigidBody('kinematic').collider('circle', { radius: 1 });
      await stepN(4);

      const dynPos = pos.get(bDyn.id);
      expect(dynPos).toBeDefined();
      expect(Math.abs(dynPos![1])).toBeLessThan(0.05);

      const st = await engine.physics.bodyState(bDyn.id);
      expect(st).not.toBeNull();
      expect(st!.enabled).toBe(true);
      expect(Number.isFinite(st!.mass)).toBe(true);

      const allHits = await engine.physics.raycastAll(0, 0, 1, 0, 50);
      expect(allHits.map((h) => h.entityId)).toEqual([bFix.id, bDyn.id, bKin.id]);

      const dynHits = await engine.physics.raycastAll(0, 0, 1, 0, 50, {
        excludeFixed: true,
        excludeKinematic: true,
      });
      expect(dynHits.map((h) => h.entityId)).toEqual([bDyn.id]);

      const cast = await engine.physics.castShape('circle', 0, 0, 0, 0.5, 0, 1, 0, 20);
      expect(cast?.entityId).toBe(bFix.id);

      const proj = await engine.physics.projectPoint(10, 0, { solid: true });
      expect(proj?.isInside).toBe(true);
      expect(proj?.distance).toBe(0);

      expect(await engine.physics.queryPoint(20, 0)).toEqual([bDyn.id]);

      const dOut = await engine.physics.distance(10, 3);
      expect(dOut?.distance).toBeCloseTo(2, 1);

      const dIn = await engine.physics.distance(10, 0);
      expect((dIn?.distance ?? 1) < 0).toBe(true);

      const ov = await engine.physics.overlapShape('box', 15, 0, 0, 14, 4);
      expect(ov.sort((a, b) => a - b)).toEqual([bFix.id, bDyn.id].sort((a, b) => a - b));

      // 2. One-way platform + conveyor + detailed contacts + 32-bit groups.
      engine
        .spawn({ mode: '2d' })
        .position(-30, 0)
        .rigidBody('static')
        .colliderEx({ shape: 'box', p0: 12, p1: 0.4, oneWay: true })
        .oneWayPlatform(0, 1, true, 0);
      const jumper = engine
        .spawn({ mode: '2d' })
        .position(-30, -1.5)
        .rigidBody('dynamic')
        .collider('circle', { radius: 0.4 });
      jumper.linearVelocity(0, 9);

      const conv = engine
        .spawn({ mode: '2d' })
        .position(70, 0)
        .rigidBody('static')
        .colliderEx({ shape: 'box', p0: 40, p1: 1, conveyor: true })
        .frictionCombineRule(1.0, 'average', 0)
        .conveyor(5.0, 0);
      const rider = engine
        .spawn({ mode: '2d' })
        .position(70, 1.2)
        .rigidBody('dynamic')
        .collider('box', { width: 1, height: 1 })
        .frictionCombineRule(1.0, 'average', 0);
      engine.physics.enableEvents(conv.id, true, true);
      engine.physics.enableEvents(rider.id, true, true);

      engine
        .spawn({ mode: '2d' })
        .position(-70, 0)
        .rigidBody('static')
        .collider('box', { width: 8, height: 1 })
        .collisionGroups32(1 << 20, 1 << 20);
      const ghost = engine
        .spawn({ mode: '2d' })
        .position(-70, 1.2)
        .rigidBody('dynamic')
        .gravityScale(0)
        .collider('circle', { radius: 0.5 })
        .collisionGroups32(1 << 21, 1 << 21);
      ghost.linearVelocity(0, -10);

      let maxJumpY = -Infinity;
      let finalJumpY = -Infinity;
      for (let i = 0; i < 120; i++) {
        await advance();
        const jp = pos.get(jumper.id);
        if (jp) {
          maxJumpY = Math.max(maxJumpY, jp[1]);
          finalJumpY = jp[1];
        }
      }

      expect(maxJumpY).toBeGreaterThan(1.2);
      expect(finalJumpY).toBeGreaterThan(0.2);
      expect((pos.get(rider.id)?.[0] ?? 70) - 70).toBeGreaterThan(0.4);
      expect(pos.get(ghost.id)?.[1] ?? 1).toBeLessThan(0);
      expect(sawDelimiter).toBe(true);
      expect(detailed.length).toBeGreaterThan(0);

      // 3. Character detail on both backends.
      const ch = engine
        .spawn({ mode: '2d' })
        .position(-100, 0)
        .rigidBody('kinematic')
        .collider('box', { width: 1, height: 1 })
        .characterController();
      ch.moveCharacter(0.5, 0);
      let maxCharDx = 0;
      for (let i = 0; i < 3; i++) {
        await advance();
        const cd = engine.physics.getCharacterDetail(ch.id);
        if (cd) maxCharDx = Math.max(maxCharDx, cd.dx);
      }
      expect(maxCharDx).toBeGreaterThan(0.1);

      unsubDet();
      engine.removeHook('postTick', hook);
    },
  );
});

describe.skipIf(!run2d)('C6 Rapier2D-only features (real physics WASM)', () => {
  it.each(['C', 'B'] as const)(
    'supports multi-collider ConvexPolygon, Distance/PinSlot breakable joints, and character dynamic impulses in Mode %s',
    async (mode) => {
      const { engine, advance } = await createHeadlessRealEngine({
        mode,
        physics: '2d',
        physicsConfig: { gravity: { x: 0, y: -50 } },
      });

      const stepN = async (n: number) => {
        for (let i = 0; i < n; i++) await advance();
      };

      // Multi-collider + ConvexPolygon append.
      const hull = engine.spawn({ mode: '2d' }).position(-30, 0).rigidBody('static');
      hull.colliderEx({ shape: 'box', p0: 2, p1: 2 });
      hull.colliderEx({
        shape: 'convexPolygon',
        append: true,
        extra: encodeVec2Bytes([
          [2, -1],
          [4, -1],
          [3, 1],
        ]),
      });
      await stepN(2);
      expect(await engine.physics.queryPoint(-27, 0)).toEqual([hull.id]);

      // Breakable DistanceJoint + PinSlotJoint.
      const broken: BrokenJointEvent[] = [];
      const unsubBreak = engine.physics.onJointBreak((e) => broken.push(e));
      const anchor = engine.spawn({ mode: '2d' }).position(0, 10).rigidBody('static').collider('circle', { radius: 0.5 });
      const weight = engine.spawn({ mode: '2d' }).position(0, 5).rigidBody('dynamic').collider('circle', { radius: 0.5 });
      const dj = anchor.distanceJoint(weight, 5.0);
      engine.physics.setJointContactsEnabled(dj, false);
      engine.physics.setJointBreakForce(dj, 0.01);

      const rail = engine.spawn({ mode: '2d' }).position(25, 10).rigidBody('static').collider('circle', { radius: 0.5 });
      const slider = engine.spawn({ mode: '2d' }).position(25, 10).rigidBody('dynamic').collider('circle', { radius: 0.5 });
      const ps = rail.pinSlotJoint(slider, 0);
      engine.physics.setJointMotorModel(ps, 'linX', 'forceBased');
      engine.physics.setJointMotorPosition(ps, 'linX', 2.0, 120.0, 10.0);

      await stepN(25);
      expect(broken.length).toBeGreaterThan(0);
      expect(broken[0].jointId).toBe(dj._jointId);
      expect(broken[0].impulse).toBeGreaterThan(0);
      unsubBreak();

      // Character 2.0 dynamic impulse push + getCharacterDetail.
      engine.physics.setGravity(0, 0);
      const ch = engine
        .spawn({ mode: '2d' })
        .position(60, 0)
        .rigidBody('kinematic')
        .collider('box', { width: 1, height: 1 })
        .characterController()
        .characterConfigEx({ applyImpulsesToDynamic: true, followMovingPlatform: true, mass: 50 });
      const crate = engine
        .spawn({ mode: '2d' })
        .position(61.05, 0)
        .rigidBody('dynamic')
        .gravityScale(0)
        .collider('box', { width: 1, height: 1 });
      await stepN(2);
      let totalCols = 0;
      for (let i = 0; i < 12; i++) {
        ch.moveCharacter(0.5, 0);
        await advance();
        const cd = engine.physics.getCharacterDetail(ch.id);
        if (cd) totalCols += cd.collisionCount;
      }
      const crateState = await engine.physics.bodyState(crate.id);
      expect(crateState!.vx).toBeGreaterThan(0);
      expect(totalCols).toBeGreaterThan(0);
    },
  );

  it.each(['C', 'A'] as const)('passes all 4 checkC6Physics checks end-to-end in Mode %s', async (mode) => {
    const { engine, advance } = await createHeadlessRealEngine({
      mode,
      physics: '2d',
      physicsConfig: { gravity: { x: 0, y: -20 } },
    });
    const reporter = createTestReporter();
    const entities: EntityHandle[] = [];
    await checkC6Physics(engine, reporter, entities, { advance, maxWaitMs: 5000 });
    const results = reporter.results();
    expect(results).toHaveLength(C6_PHYSICS_CHECK_NAMES.length);
    for (const r of results) {
      expect(r.status, `${r.name}: ${r.detail}`).toBe('pass');
    }
  });
});
