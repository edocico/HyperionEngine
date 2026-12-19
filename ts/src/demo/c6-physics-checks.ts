// ts/src/demo/c6-physics-checks.ts — 4 live Milestone C6 physics checks (`?physics` harness).
// Kept outside `PHYSICS_CHECK_NAMES` / `checkPhysics` so existing 10-check mock/L2 tests stay exact.
import type { Hyperion } from '../hyperion';
import type { EntityHandle } from '../entity-handle';
import type { BrokenJointEvent, DetailedContactEvent } from '../physics-api';
import type { SystemViews } from '../system-views';
import type { TestReporter } from './types';

export const C6_PHYSICS_CHECK_NAMES = [
  'C6: Multi-collider, ConvexPolygon & one-way/conveyor hooks',
  'C6: Breakable joint, Distance/PinSlot & detailed contacts',
  'C6: Extended spatial queries (raycastAll/castShape/projectPoint/distance)',
  'C6: Character 2.0 impulses, bodyState & 32-bit groups',
] as const;

export interface CheckC6PhysicsOptions {
  advance?: () => Promise<void> | void;
  maxWaitMs?: number;
}

const DEFAULT_WAIT_MS = 6000;

function readEntityXy(views: SystemViews, id: number): [number, number] | null {
  for (let slot = 0; slot < views.entityCount; slot++) {
    if (views.entityIds[slot] === id) {
      return [views.transforms[slot * 16 + 12], views.transforms[slot * 16 + 13]];
    }
  }
  return null;
}

function encodeVec2Bytes(pairs: readonly [number, number][]): Uint8Array {
  const buf = new ArrayBuffer(pairs.length * 8);
  const view = new DataView(buf);
  for (let i = 0; i < pairs.length; i++) {
    view.setFloat32(i * 8, pairs[i][0], true);
    view.setFloat32(i * 8 + 4, pairs[i][1], true);
  }
  return new Uint8Array(buf);
}

export async function checkC6Physics(
  engine: Hyperion,
  reporter: TestReporter,
  entities: EntityHandle[],
  opts: CheckC6PhysicsOptions = {},
): Promise<void> {
  if (!engine.wasmFeatures.physics2d) {
    for (const name of C6_PHYSICS_CHECK_NAMES) {
      reporter.skip(name, 'physics build not loaded');
    }
    return;
  }

  const maxWaitMs = opts.maxWaitMs ?? DEFAULT_WAIT_MS;
  let postTickCount = 0;
  const countTickHook = () => {
    postTickCount++;
  };
  engine.addHook('postTick', countTickHook);

  const track = (h: EntityHandle, local: EntityHandle[]): EntityHandle => {
    entities.push(h);
    local.push(h);
    return h;
  };

  const destroyAll = (local: EntityHandle[]) => {
    for (const h of local) {
      if (h.alive) h.destroy();
    }
    local.length = 0;
  };

  const waitUntil = async (predicate: () => boolean, maxTicks = 120): Promise<boolean> => {
    if (predicate()) return true;
    const startTick = engine.stats.tickCount;
    const startPost = postTickCount;
    if (opts.advance) {
      for (let i = 0; i < maxTicks; i++) {
        await opts.advance();
        if (predicate()) return true;
      }
      return predicate();
    }
    const deadline = performance.now() + maxWaitMs;
    while (
      !predicate()
      && performance.now() < deadline
      && engine.stats.tickCount - startTick < maxTicks
      && postTickCount - startPost < maxTicks * 2
    ) {
      await new Promise((r) => setTimeout(r, 16));
    }
    return predicate();
  };

  const waitTicks = async (n: number): Promise<void> => {
    if (opts.advance) {
      for (let i = 0; i < n; i++) {
        await opts.advance();
      }
      return;
    }
    const startStat = engine.stats.tickCount;
    const startPost = postTickCount;
    await waitUntil(
      () =>
        engine.stats.tickCount - startStat >= n
        || (engine.stats.entityCount === 0 && postTickCount - startPost >= n),
      Math.max(n * 2, 10),
    );
    if (engine.stats.entityCount === 0) {
      await engine.physics.queryAABB(0, 0, 0, 0).catch(() => {});
    }
  };

  try {
    // ── C6 Check 1: Multi-collider, ConvexPolygon & one-way/conveyor hooks ─
    {
      const scene: EntityHandle[] = [];
      const positions = new Map<number, [number, number]>();
      let maxOneWayY = -Infinity;
      let jumperId = -1;
      const trackPos = (_dt: number, views?: SystemViews) => {
        if (!views) return;
        for (const h of scene) {
          const p = readEntityXy(views, h.id);
          if (p) {
            positions.set(h.id, p);
            if (h.id === jumperId) {
              maxOneWayY = Math.max(maxOneWayY, p[1]);
            }
          }
        }
      };
      engine.addHook('postTick', trackPos);
      engine.physics.setGravity(0, -10);

      let finalOneWayY = -Infinity;
      let conveyorX = 0;
      let compoundHits: number[] = [];

      try {
        // Multi-collider + ConvexPolygon triangle wing (offset right at x=+3).
        const hull = track(
          engine.spawn({ mode: '2d' }).position(-40, 0).rigidBody('static'),
          scene,
        );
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

        // One-way platform (normal +Y): dynamic ball starts below with upward velocity.
        track(
          engine
            .spawn({ mode: '2d' })
            .position(0, 0)
            .rigidBody('static')
            .colliderEx({ shape: 'box', p0: 10, p1: 0.4, oneWay: true })
            .oneWayPlatform(0, 1, true, 0),
          scene,
        );
        const jumper = track(
          engine.spawn({ mode: '2d' }).position(0, -1.5).rigidBody('dynamic').collider('circle', { radius: 0.4 }),
          scene,
        );
        jumperId = jumper.id;
        jumper.linearVelocity(0, 9);

        // Conveyor belt (+X speed 5.0) at x=+40.
        track(
          engine
            .spawn({ mode: '2d' })
            .position(40, 0)
            .rigidBody('static')
            .colliderEx({ shape: 'box', p0: 40, p1: 1, conveyor: true })
            .frictionCombineRule(1.0, 'average', 0)
            .conveyor(5.0, 0),
          scene,
        );
        const rider = track(
          engine
            .spawn({ mode: '2d' })
            .position(40, 1.2)
            .rigidBody('dynamic')
            .collider('box', { width: 1, height: 1 })
            .frictionCombineRule(1.0, 'average', 0),
          scene,
        );

        await waitTicks(2);
        compoundHits = await engine.physics.queryPoint(-37, 0);

        await waitUntil(
          () => {
            const jy = positions.get(jumper.id)?.[1];
            const rx = positions.get(rider.id)?.[0];
            return (
              maxOneWayY > 1.2
              && jy !== undefined
              && jy < 1.2
              && jy > 0.2
              && rx !== undefined
              && rx - 40 > 0.4
            );
          },
          200,
        );
        await waitTicks(15);
        finalOneWayY = positions.get(jumper.id)?.[1] ?? -Infinity;
        conveyorX = (positions.get(rider.id)?.[0] ?? 40) - 40;
      } finally {
        engine.removeHook('postTick', trackPos);
        engine.physics.setGravity(0, -20);
        destroyAll(scene);
        await waitTicks(3);
      }

      const causes: string[] = [];
      if (compoundHits.length !== 1) causes.push(`convexPolygon append queryPoint hit=${compoundHits.length} (want 1)`);
      if (maxOneWayY <= 1.2) causes.push(`ball did not pass UP through one-way platform (maxY=${maxOneWayY.toFixed(2)})`);
      if (finalOneWayY <= 0.2 || finalOneWayY >= 1.5) {
        causes.push(`ball did not settle on TOP of one-way platform (finalY=${finalOneWayY.toFixed(2)})`);
      }
      if (conveyorX <= 0.4) causes.push(`conveyor did not push box in +X (dx=${conveyorX.toFixed(2)})`);
      const detail = `convexHit=${compoundHits.length}, oneWay max=${maxOneWayY.toFixed(2)} final=${finalOneWayY.toFixed(2)}, convDx=${conveyorX.toFixed(2)}`;
      reporter.check(C6_PHYSICS_CHECK_NAMES[0], causes.length === 0, causes.length === 0 ? detail : `${detail}; ${causes.join('; ')}`);
    }

    // ── C6 Check 2: Breakable joint, Distance/PinSlot & detailed contacts ──
    {
      const scene: EntityHandle[] = [];
      const broken: BrokenJointEvent[] = [];
      const detailed: DetailedContactEvent[] = [];
      let sawDelimiter = false;
      const unsubBreak = engine.physics.onJointBreak((e) => {
        broken.push(e);
      });
      const unsubDet = engine.physics.onDetailedContact((e) => {
        if (e.isTickDelimiter) {
          sawDelimiter = true;
        } else if (e.started) {
          detailed.push(e);
        }
      });

      engine.physics.setGravity(0, -50);
      let distJointId = -1;
      let pinSlotCreated = false;
      try {
        const anchor = track(
          engine.spawn({ mode: '2d' }).position(0, 10).rigidBody('static').collider('circle', { radius: 0.5 }),
          scene,
        );
        const weight = track(
          engine.spawn({ mode: '2d' }).position(0, 5).rigidBody('dynamic').collider('circle', { radius: 0.5 }),
          scene,
        );
        const dj = anchor.distanceJoint(weight, 5.0);
        distJointId = dj._jointId;
        engine.physics.setJointContactsEnabled(dj, false);
        engine.physics.setJointBreakForce(dj, 0.01);

        const rail = track(
          engine.spawn({ mode: '2d' }).position(25, 10).rigidBody('static').collider('circle', { radius: 0.5 }),
          scene,
        );
        const slider = track(
          engine.spawn({ mode: '2d' }).position(25, 10).rigidBody('dynamic').collider('circle', { radius: 0.5 }),
          scene,
        );
        const ps = rail.pinSlotJoint(slider, 0);
        pinSlotCreated = ps._jointId > 0;
        engine.physics.setJointMotorModel(ps, 'linX', 'forceBased');
        engine.physics.setJointMotorPosition(ps, 'linX', 2.0, 120.0, 10.0);

        const floor = track(
          engine.spawn({ mode: '2d' }).position(-25, 0).rigidBody('static').collider('box', { width: 10, height: 1 }),
          scene,
        );
        const ball = track(
          engine.spawn({ mode: '2d' }).position(-25, 1.5).rigidBody('dynamic').collider('circle', { radius: 0.5 }),
          scene,
        );
        engine.physics.enableEvents(floor.id, true, true);
        engine.physics.enableEvents(ball.id, true, true);

        await waitUntil(() => broken.length > 0 && detailed.length > 0 && sawDelimiter, 50);
      } finally {
        unsubBreak();
        unsubDet();
        engine.physics.setGravity(0, -20);
        destroyAll(scene);
        await waitTicks(3);
      }

      const causes: string[] = [];
      const b0 = broken[0];
      if (!b0 || b0.jointId !== distJointId || !Number.isFinite(b0.impulse) || b0.impulse <= 0) {
        causes.push(`expected break for joint ${distJointId}, got ${JSON.stringify(b0)}`);
      }
      if (!pinSlotCreated) causes.push('pinSlotJoint did not allocate valid handle');
      const d0 = detailed[0];
      if (!d0 || !sawDelimiter) {
        causes.push(`detailed contacts=${detailed.length}, sawDelimiter=${sawDelimiter}`);
      } else if (!Number.isFinite(d0.pointX) || !Number.isFinite(d0.pointY) || Math.abs(d0.pointY) > 3.0) {
        causes.push(`unexpected detailed contact world point (${d0.pointX}, ${d0.pointY})`);
      }
      const detail = `broken=${broken.length}(j=${b0?.jointId ?? 'n/a'},imp=${b0?.impulse.toFixed(2) ?? 'n/a'}), pinSlot=${pinSlotCreated}, detailed=${detailed.length}, delim=${sawDelimiter}`;
      reporter.check(C6_PHYSICS_CHECK_NAMES[1], causes.length === 0, causes.length === 0 ? detail : `${detail}; ${causes.join('; ')}`);
    }

    // ── C6 Check 3: Extended spatial queries ──────────────────────────────
    {
      const scene: EntityHandle[] = [];
      engine.physics.setGravity(0, 0);
      let allIds: number[] = [];
      let dynOnlyIds: number[] = [];
      let castHitId: number | null = null;
      let projInside = false;
      let projDist = NaN;
      let qPointIds: number[] = [];
      let distOut = NaN;
      let distIn = NaN;
      let ovIds: number[] = [];

      try {
        const bFix = track(
          engine.spawn({ mode: '2d' }).position(10, 0).rigidBody('static').collider('box', { width: 2, height: 2 }),
          scene,
        );
        const bDyn = track(
          engine.spawn({ mode: '2d' }).position(20, 0).rigidBody('dynamic').gravityScale(0).collider('box', { width: 2, height: 2 }),
          scene,
        );
        const bKin = track(
          engine.spawn({ mode: '2d' }).position(30, 0).rigidBody('kinematic').collider('circle', { radius: 1 }),
          scene,
        );
        await waitTicks(2);

        const allHits = await engine.physics.raycastAll(0, 0, 1, 0, 50);
        allIds = allHits.map((h) => h.entityId);

        const dynHits = await engine.physics.raycastAll(0, 0, 1, 0, 50, {
          excludeFixed: true,
          excludeKinematic: true,
        });
        dynOnlyIds = dynHits.map((h) => h.entityId);

        const cast = await engine.physics.castShape('circle', 0, 0, 0, 0.5, 0, 1, 0, 20);
        castHitId = cast?.entityId ?? null;

        const proj = await engine.physics.projectPoint(10, 0, { solid: true });
        projInside = Boolean(proj?.isInside);
        projDist = proj?.distance ?? NaN;

        qPointIds = await engine.physics.queryPoint(20, 0);
        const dOut = await engine.physics.distance(10, 3);
        const dIn = await engine.physics.distance(10, 0);
        distOut = dOut?.distance ?? NaN;
        distIn = dIn?.distance ?? NaN;

        ovIds = await engine.physics.overlapShape('box', 15, 0, 0, 14, 4);

        const causes: string[] = [];
        if (allIds.length !== 3 || allIds[0] !== bFix.id || allIds[1] !== bDyn.id || allIds[2] !== bKin.id) {
          causes.push(`raycastAll=[${allIds.join(',')}] want [${bFix.id},${bDyn.id},${bKin.id}]`);
        }
        if (dynOnlyIds.length !== 1 || dynOnlyIds[0] !== bDyn.id) {
          causes.push(`raycastAll(dyn)=[${dynOnlyIds.join(',')}] want [${bDyn.id}]`);
        }
        if (castHitId !== bFix.id) causes.push(`castShape=${castHitId} want ${bFix.id}`);
        if (!projInside || projDist !== 0) causes.push(`projectPoint inside=${projInside} dist=${projDist}`);
        if (qPointIds.length !== 1 || qPointIds[0] !== bDyn.id) {
          causes.push(`queryPoint=[${qPointIds.join(',')}] want [${bDyn.id}]`);
        }
        if (!Number.isFinite(distOut) || Math.abs(distOut - 2) > 0.05) causes.push(`distance(out)=${distOut} want ~2`);
        if (!Number.isFinite(distIn) || distIn >= 0) causes.push(`distance(in)=${distIn} want <0`);
        if (ovIds.length !== 2 || !ovIds.includes(bFix.id) || !ovIds.includes(bDyn.id)) {
          causes.push(`overlapShape=[${ovIds.join(',')}] want [${bFix.id},${bDyn.id}]`);
        }

        const detail = `all=${allIds.length}, dyn=${dynOnlyIds.length}, cast=${castHitId}, dOut=${distOut.toFixed(2)}, ov=${ovIds.length}`;
        reporter.check(C6_PHYSICS_CHECK_NAMES[2], causes.length === 0, causes.length === 0 ? detail : `${detail}; ${causes.join('; ')}`);
      } finally {
        engine.physics.setGravity(0, -20);
        destroyAll(scene);
        await waitTicks(3);
      }
    }

    // ── C6 Check 4: Character 2.0 impulses, bodyState & 32-bit groups ──────
    {
      const scene: EntityHandle[] = [];
      let finalBoxX = 0;
      let charDetailCols = 0;
      let charDetailDx = 0;
      let boxStateVx = NaN;
      let disjointBallY = 0;
      const trackPos = new Map<number, [number, number]>();
      const samplePos = (_dt: number, views?: SystemViews) => {
        if (!views) return;
        for (const h of scene) {
          const p = readEntityXy(views, h.id);
          if (p) trackPos.set(h.id, p);
        }
      };
      engine.addHook('postTick', samplePos);
      engine.physics.setGravity(0, 0);

      try {
        const ch = track(
          engine
            .spawn({ mode: '2d' })
            .position(0, 0)
            .rigidBody('kinematic')
            .collider('box', { width: 1, height: 1 })
            .characterController()
            .characterConfigEx({ applyImpulsesToDynamic: true, followMovingPlatform: true, mass: 50 }),
          scene,
        );
        const crate = track(
          engine.spawn({ mode: '2d' }).position(1.05, 0).rigidBody('dynamic').gravityScale(0).collider('box', { width: 1, height: 1 }),
          scene,
        );

        // Disjoint 32-bit collision groups (>16-bit mask bits 20 vs 21).
        track(
          engine
            .spawn({ mode: '2d' })
            .position(60, 0)
            .rigidBody('static')
            .collider('box', { width: 8, height: 1 })
            .collisionGroups32(1 << 20, 1 << 20),
          scene,
        );
        const ghostBall = track(
          engine
            .spawn({ mode: '2d' })
            .position(60, 1.2)
            .rigidBody('dynamic')
            .gravityScale(0)
            .collider('circle', { radius: 0.5 })
            .collisionGroups32(1 << 21, 1 << 21),
          scene,
        );
        ghostBall.linearVelocity(0, -10);

        await waitTicks(2);
        for (let i = 0; i < 12; i++) {
          ch.moveCharacter(0.5, 0);
          await waitTicks(1);
          const cd = engine.physics.getCharacterDetail(ch.id);
          if (cd) {
            charDetailCols += cd.collisionCount;
            charDetailDx = cd.dx;
          }
        }
        const st = await engine.physics.bodyState(crate.id);
        boxStateVx = st?.vx ?? NaN;
        finalBoxX = trackPos.get(crate.id)?.[0] ?? 0;
        await waitUntil(() => (trackPos.get(ghostBall.id)?.[1] ?? 1) < -0.2, 30);
        disjointBallY = trackPos.get(ghostBall.id)?.[1] ?? 0;
      } finally {
        engine.removeHook('postTick', samplePos);
        engine.physics.setGravity(0, -20);
        destroyAll(scene);
        await waitTicks(3);
      }

      const causes: string[] = [];
      if (finalBoxX <= 1.2) causes.push(`dynamic crate was not pushed by character impulses (boxX=${finalBoxX.toFixed(2)})`);
      if (charDetailCols <= 0 || !Number.isFinite(charDetailDx)) {
        causes.push(`character detail missing collision (cols=${charDetailCols}, dx=${charDetailDx})`);
      }
      if (!Number.isFinite(boxStateVx) || boxStateVx <= 0) {
        causes.push(`bodyState(crate).vx=${boxStateVx} (want >0)`);
      }
      if (disjointBallY >= 0) {
        causes.push(`32-bit disjoint groups collided (ghostBallY=${disjointBallY.toFixed(2)})`);
      }
      const detail = `boxX=${finalBoxX.toFixed(2)}, vx=${boxStateVx.toFixed(2)}, cols=${charDetailCols}, ghostY=${disjointBallY.toFixed(2)}`;
      reporter.check(C6_PHYSICS_CHECK_NAMES[3], causes.length === 0, causes.length === 0 ? detail : `${detail}; ${causes.join('; ')}`);
    }
  } finally {
    engine.removeHook('postTick', countTickHook);
  }
}
