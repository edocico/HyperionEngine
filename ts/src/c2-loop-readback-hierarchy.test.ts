import { describe, it, expect, afterEach } from 'vitest';
import {
  createHeadlessRealEngine,
  destroyTrackedEngines,
  evaluateRealWasmGate,
} from './real-wasm.fixture';
import type { SystemViews } from './system-views';

const gateStatus = evaluateRealWasmGate();
const runRealTests = gateStatus.shouldRun;

afterEach(() => {
  destroyTrackedEngines();
});

describe.runIf(runRealTests)('C2 end-to-end real-WASM integration (Loop, Snapshot HSNP v5, Hierarchy, Readback, 2D Default & RawAPI)', () => {
  it('interpolates >60 Hz (120 Hz), supports timeScale, variable-dt, and on-demand rendering', async () => {
    const { engine } = await createHeadlessRealEngine({ mode: 'C' });
    engine.stop();
    expect(engine.running).toBe(false);
    expect(engine.paused).toBe(false);
    engine.start();
    engine.pause();
    expect(engine.paused).toBe(true);
    engine.stop();

    const e = engine.spawn();
    expect(e.is2D).toBe(true); // Decision 1 default
    e.position(0, 0).velocity(60, 0);

    // Tick 1: prev=0, curr=1, alpha=0 -> rendered x=0; Tick 2: prev=1, curr=2, alpha=0 -> rendered x=1
    engine.step(1 / 60);
    engine.step(1 / 60);
    expect(e.getWorldPosition()[0]).toBeCloseTo(1, 4);

    // Advance half a 60 Hz step (1/120 s): alpha ~= 0.5 interpolates halfway between prev=1 and curr=2 -> 1.5
    engine.step(1 / 120);
    expect(engine.interpolationAlpha).toBeGreaterThan(0.4);
    expect(engine.interpolationAlpha).toBeLessThan(0.6);
    expect(e.getWorldPosition()[0]).toBeCloseTo(1.5, 3);

    // Step another 1/120 s: tick 3 completes (prev=2, curr=3, alpha=0 -> rendered x=2)
    engine.step(1 / 120);
    expect(e.getWorldPosition()[0]).toBeCloseTo(2, 4);

    // Variable dt (fixedTimestep = 0) + timeScale = 0.5 advances directly from curr=3 by 60*(1/120)=0.5 -> 3.5
    engine.fixedTimestep = 0;
    engine.timeScale = 0.5;
    engine.step(1 / 60);
    expect(e.getWorldPosition()[0]).toBeCloseTo(3.5, 3);

    // on-demand mode transitions cleanly
    engine.renderMode = 'on-demand';
    expect(engine.renderMode).toBe('on-demand');
    engine.requestRender();
  });

  it('propagates hierarchy visible/alpha, computes 2D pivot+skew matrices, unparents keeping world transform, and despawns subtree', async () => {
    const { engine } = await createHeadlessRealEngine({ mode: 'C' });
    engine.stop();

    const parent = engine.spawn();
    const child = engine.spawn();
    const grand = engine.spawn();

    parent.position(10, 20).depth(2).alpha(0.5).visible(true);
    child.parent(parent.id).position(5, -3).depth(1).alpha(0.5).skew(Math.atan(1), 0);
    grand.parent(child.id).position(2, 4).alpha(0.8);

    engine.stepTicks(1);

    // Effective alpha multiplicative cascade (0.5 * 0.5 = 0.25) & (0.25 * 0.8 = 0.2)
    expect(parent.getAlpha()).toBeCloseTo(0.5, 2);
    expect(child.getAlpha()).toBeCloseTo(0.25, 2);
    expect(grand.getAlpha()).toBeCloseTo(0.2, 2);
    expect(child.getTransparent()).toBe(true); // automatic transparent bit when eff_alpha < 1

    // 2D skew(atan(1), 0) adds tan(kx)=1 shear into col 1 row 0 of worldMatrix
    const cMat = child.worldMatrix;
    expect(cMat[4]).toBeCloseTo(1, 3); // col 1 x = tan(kx) = 1
    expect(cMat[12]).toBeCloseTo(15, 3);
    expect(cMat[13]).toBeCloseTo(17, 3);

    // Hiding parent hides entire subtree without erasing child's local visible flag
    parent.visible(false);
    engine.stepTicks(1);
    expect(parent.getVisible()).toBe(false);
    expect(child.getVisible()).toBe(false);
    expect(grand.getVisible()).toBe(false);

    parent.visible(true);
    engine.stepTicks(1);
    expect(child.getVisible()).toBe(true);
    expect(grand.getVisible()).toBe(true);

    // unparent({ keepWorldTransform: true }) preserves child world coordinates
    const worldBefore = child.getWorldPosition();
    child.unparent({ keepWorldTransform: true });
    engine.stepTicks(1);
    expect(child.parentId).toBeNull();
    expect(child.getPosition()[0]).toBeCloseTo(worldBefore[0], 3);
    expect(child.getPosition()[1]).toBeCloseTo(worldBefore[1], 3);

    // Re-parent child -> parent, then despawnRecursive destroys all 3 entities + handles
    child.parent(parent.id);
    engine.stepTicks(1);
    expect(engine.stats.entityCount).toBe(3);

    parent.despawnRecursive();
    expect(parent.alive).toBe(false);
    expect(child.alive).toBe(false);
    expect(grand.alive).toBe(false);
    expect(engine.stats.entityCount).toBe(0);

    engine.stepTicks(2);
    expect(engine.slotOf(parent.id)).toBe(-1);
    expect(engine.slotOf(child.id)).toBe(-1);
    expect(engine.slotOf(grand.id)).toBe(-1);
  });

  it('snapshots/restores HSNP v5 identically, computes deterministic state hash, tracks O(1) slotOf & getEntity, and runs RawAPI parity', async () => {
    const { engine } = await createHeadlessRealEngine({ mode: 'C' });
    engine.stop();

    const p = engine.spawn().position(3, 4).alpha(0.5);
    const c = engine.spawn({ mode: '3d' });
    expect(c.is2D).toBe(false);
    c.parent(p.id).position(1, 2, 7).skew(0.25, 0).pivot(0.5, 0.5);

    const rawId = engine.raw.spawn(); // default 2D
    engine.raw.setPosition(rawId, -5, 6);
    engine.raw.setAlpha(rawId, 0.75);

    let hookSlot = -1;
    engine.addHook('postTick', (_dt, views?: SystemViews) => {
      hookSlot = views?.slotOf(c.id) ?? -1;
    });
    engine.stepTicks(1);

    expect(hookSlot).toBe(engine.slotOf(c.id));
    expect(hookSlot).toBeGreaterThanOrEqual(0);
    expect(engine.getEntity(c.id)).toBe(c);
    expect(engine.getEntity(rawId)).toBeNull(); // raw ID never wraps into EntityHandle

    const hashBefore = await engine.getStateHash();
    expect(hashBefore).not.toBeNull();
    const snap = await engine.createSnapshot();

    // Mutate world then clear() + restoreSnapshot()
    await engine.clear();
    expect(engine.stats.entityCount).toBe(0);
    expect(p.alive).toBe(false);

    const ok = await engine.restoreSnapshot(snap);
    expect(ok).toBe(true);

    const hashAfter = await engine.getStateHash();
    expect(hashAfter).toBe(hashBefore);

    // Lazy handle materialization after restore
    const restoredParent = engine.getEntity(p.id);
    expect(restoredParent).not.toBeNull();
    expect(restoredParent!.getPosition()[0]).toBeCloseTo(3, 3);
    expect(restoredParent!.getAlpha()).toBeCloseTo(0.5, 2);

    // reset() wipes entities & restores default timing
    engine.timeScale = 2.0;
    await engine.reset();
    expect(engine.stats.entityCount).toBe(0);
    expect(engine.timeScale).toBe(1);
  });
});
