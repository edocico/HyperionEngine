import { describe, expect, it, vi } from 'vitest';
import physicsSection, {
  PHYSICS_CHECK_NAMES,
  buildVerdict,
  sensorVerdict,
  releaseOrderVerdict,
  contactForceVerdict,
  raycastVerdict,
  regionQueryVerdict,
  characterVerdict,
  emptyWorldVerdict,
  debugLinesVerdict,
  gravityVerdict,
  checkPhysics,
  type GravitySample,
} from './physics';
import { createTestReporter } from './types';
import type { Hyperion } from '../hyperion';
import type { EntityHandle } from '../entity-handle';
import type { RaycastHit } from '../physics-api';
import type { PhysicsQueryOptions } from '../physics-wire';
import type { WasmFeatures } from '../wasm-loader';
import type { SystemViews } from '../system-views';

describe('Physics pure verdicts', () => {
  it('buildVerdict checks physics2d and requested mode unless auto', () => {
    expect(buildVerdict({
      features: { physics2d: true, devTools: false, physicsDebug: false },
      requestedMode: 'B',
      actualMode: 'B',
    }).ok).toBe(true);
    expect(buildVerdict({
      features: { physics2d: true, devTools: false, physicsDebug: false },
      requestedMode: 'auto',
      actualMode: 'A',
    }).ok).toBe(true);
    const noPhys = buildVerdict({
      features: { physics2d: false, devTools: false, physicsDebug: false },
      requestedMode: 'B',
      actualMode: 'B',
    });
    expect(noPhys.ok).toBe(false);
    expect(noPhys.detail).toMatch(/physics2d/i);
    const wrongMode = buildVerdict({
      features: { physics2d: true, devTools: false, physicsDebug: false },
      requestedMode: 'A',
      actualMode: 'B',
    });
    expect(wrongMode.ok).toBe(false);
    expect(wrongMode.detail).toMatch(/mode/i);
  });

  it('sensorVerdict requires exact counts, removed flags, and kinematic crossings', () => {
    const good = {
      negativeEvents: 0,
      teleportEnterCount: 3,
      teleportExitCount: 3,
      teleportRemovedFlags: [false, false, false],
      destroyExitCount: 1,
      destroyRemoved: true,
      collisionStartCount: 4,
      collisionEndCount: 4,
      kinematicEnterCount: 1,
      kinematicExitCount: 1,
    };
    expect(sensorVerdict(good).ok).toBe(true);
    expect(sensorVerdict({ ...good, negativeEvents: 1 }).ok).toBe(false);
    expect(sensorVerdict({ ...good, teleportRemovedFlags: [false, true, false] }).ok).toBe(false);
    expect(sensorVerdict({ ...good, destroyRemoved: false }).ok).toBe(false);
    expect(sensorVerdict({ ...good, kinematicEnterCount: 0 }).ok).toBe(false);
    expect(sensorVerdict({ ...good, collisionEndCount: 3 }).ok).toBe(false);
  });

  it('releaseOrderVerdict enforces collected coin exit with removed=true before entity:released and clean coin2', () => {
    const good = {
      destroyTargetId: 10,
      destroyExitOtherId: 10,
      destroyExitRemoved: true,
      coin1Id: 11,
      coin2Id: 12,
      coin1ExitRemoved: true,
      coin2TouchedBeforeMove: false,
      log: ['exit:11:true', 'released:11'],
    };
    expect(releaseOrderVerdict(good).ok).toBe(true);
    expect(releaseOrderVerdict({ ...good, destroyExitRemoved: false }).ok).toBe(false);
    expect(releaseOrderVerdict({ ...good, coin1ExitRemoved: false }).ok).toBe(false);
    expect(releaseOrderVerdict({ ...good, coin2TouchedBeforeMove: true }).ok).toBe(false);
    expect(releaseOrderVerdict({ ...good, log: ['released:11', 'exit:11:true'] }).ok).toBe(false);
  });

  it('contactForceVerdict requires negative control, positive aligned force, and zero after teleport', () => {
    const good = {
      negativeCount: 0,
      activeEvents: [{ force: 12.5, dirX: 0, dirY: 1 }],
      afterTeleportCount: 0,
    };
    expect(contactForceVerdict(good).ok).toBe(true);
    expect(contactForceVerdict({ ...good, negativeCount: 1 }).ok).toBe(false);
    expect(contactForceVerdict({ ...good, activeEvents: [{ force: 0, dirX: 0, dirY: 1 }] }).ok).toBe(false);
    expect(contactForceVerdict({ ...good, activeEvents: [{ force: Number.NaN, dirX: 0, dirY: 1 }] }).ok).toBe(false);
    expect(contactForceVerdict({ ...good, activeEvents: [{ force: 10, dirX: 1, dirY: 0 }] }).ok).toBe(false);
    expect(contactForceVerdict({ ...good, activeEvents: [{ force: 10, dirX: 1, dirY: 1 }] }).ok).toBe(false);
    expect(contactForceVerdict({ ...good, activeEvents: [{ force: 10, dirX: 0, dirY: 50 }] }).ok).toBe(false);
    expect(contactForceVerdict({ ...good, afterTeleportCount: 1 }).ok).toBe(false);
  });

  it('raycastVerdict checks hit toi/normal, miss null, and self-exclusion', () => {
    const good = {
      excludedHit: { entityId: 5, toi: 9, normalX: 0, normalY: -1 },
      missHit: null,
      wallId: 5,
      expectedToi: 9,
    };
    expect(raycastVerdict(good).ok).toBe(true);
    expect(raycastVerdict({ ...good, excludedHit: { entityId: 99, toi: 9, normalX: 0, normalY: -1 } }).ok).toBe(false);
    expect(raycastVerdict({ ...good, excludedHit: { entityId: 5, toi: 8.5, normalX: 0, normalY: -1 } }).ok).toBe(false);
    expect(raycastVerdict({ ...good, excludedHit: { entityId: 5, toi: 9, normalX: 1, normalY: 0 } }).ok).toBe(false);
    expect(raycastVerdict({ ...good, missHit: { entityId: 5, toi: 1, normalX: 0, normalY: -1 } }).ok).toBe(false);
  });

  it('regionQueryVerdict checks default sensor exclusion, includeSensors, exclude, groups, positive/empty circle, and moved', () => {
    const good = {
      defaultAabb: [1, 2],
      includeSensorsAabb: [1, 2, 3],
      excludeAabb: [2],
      groupsAabb: [2],
      circleHit: [2],
      emptyCircle: [],
      movedAabb: [2],
      idA: 1,
      idB: 2,
      idS: 3,
    };
    expect(regionQueryVerdict(good).ok).toBe(true);
    expect(regionQueryVerdict({ ...good, defaultAabb: [1, 2, 3] }).ok).toBe(false);
    expect(regionQueryVerdict({ ...good, includeSensorsAabb: [1, 2] }).ok).toBe(false);
    expect(regionQueryVerdict({ ...good, excludeAabb: [1, 2] }).ok).toBe(false);
    expect(regionQueryVerdict({ ...good, groupsAabb: [1, 2] }).ok).toBe(false);
    expect(regionQueryVerdict({ ...good, circleHit: [] }).ok).toBe(false);
    expect(regionQueryVerdict({ ...good, circleHit: [1, 2] }).ok).toBe(false);
    expect(regionQueryVerdict({ ...good, emptyCircle: [1] }).ok).toBe(false);
    expect(regionQueryVerdict({ ...good, movedAabb: [1, 2] }).ok).toBe(false);
  });

  it('characterVerdict validates air, floor, wall sliding, and non-controller entity', () => {
    const good = {
      air: { grounded: false, sliding: false },
      floor: { grounded: true, sliding: false },
      wall: { grounded: false, sliding: true },
      plain: { grounded: false, sliding: false },
    };
    expect(characterVerdict(good).ok).toBe(true);
    expect(characterVerdict({ ...good, air: { grounded: true, sliding: false } }).ok).toBe(false);
    expect(characterVerdict({ ...good, floor: { grounded: false, sliding: false } }).ok).toBe(false);
    expect(characterVerdict({ ...good, wall: { grounded: false, sliding: false } }).ok).toBe(false);
    expect(characterVerdict({ ...good, plain: { grounded: true, sliding: false } }).ok).toBe(false);
  });

  it('emptyWorldVerdict requires enter, exit before release, zero live entities', () => {
    expect(emptyWorldVerdict({ enterCount: 1, exitBeforeRelease: true, remainingCount: 0, finalEntityCount: 0 }).ok).toBe(true);
    expect(emptyWorldVerdict({ enterCount: 0, exitBeforeRelease: true, remainingCount: 0, finalEntityCount: 0 }).ok).toBe(false);
    expect(emptyWorldVerdict({ enterCount: 1, exitBeforeRelease: false, remainingCount: 0, finalEntityCount: 0 }).ok).toBe(false);
    expect(emptyWorldVerdict({ enterCount: 1, exitBeforeRelease: true, remainingCount: 1, finalEntityCount: 0 }).ok).toBe(false);
  });

  it('debugLinesVerdict checks off->0, on reaches extreme collider bounds, off->0', () => {
    const boxLines = new Float32Array([
      -2, -1, 2, -1, 1, 1, 1, 1,
      2, -1, 2, 1, 1, 1, 1, 1,
      2, 1, -2, 1, 1, 1, 1, 1,
      -2, 1, -2, -1, 1, 1, 1, 1,
    ]);
    const expectedBounds = { minX: -2, maxX: 2, minY: -1, maxY: 1 };
    expect(debugLinesVerdict({ offBeforeCount: 0, onLines: boxLines, expectedBounds, offAfterCount: 0 }).ok).toBe(true);
    expect(debugLinesVerdict({ offBeforeCount: 1, onLines: boxLines, expectedBounds, offAfterCount: 0 }).ok).toBe(false);
    expect(debugLinesVerdict({ offBeforeCount: 0, onLines: null, expectedBounds, offAfterCount: 0 }).ok).toBe(false);
    expect(debugLinesVerdict({ offBeforeCount: 0, onLines: new Float32Array([-1, -1, 1, 1, 1, 1, 1, 1]), expectedBounds, offAfterCount: 0 }).ok).toBe(false);
    expect(debugLinesVerdict({ offBeforeCount: 0, onLines: new Float32Array([-200, -100, 200, 100, 1, 1, 1, 1]), expectedBounds, offAfterCount: 0 }).ok).toBe(false);
    expect(debugLinesVerdict({ offBeforeCount: 0, onLines: boxLines, expectedBounds, offAfterCount: 1 }).ok).toBe(false);
  });

  it('gravityVerdict measures symplectic Euler second differences and names defect classes', () => {
    const dt = 1 / 60;
    const makeSamples = (gx: number, gy: number, startTick = 1, count = 8): GravitySample[] => {
      let x = 0; let y = 0; let vx = 0; let vy = 0;
      const out: GravitySample[] = [];
      for (let i = 0; i < count; i++) {
        out.push({ tickCount: startTick + i, x, y });
        vx += gx * dt;
        vy += gy * dt;
        x += vx * dt;
        y += vy * dt;
      }
      return out;
    };
    expect(gravityVerdict({
      dt,
      samplesBefore: makeSamples(0, -20, 1),
      samplesAfter: makeSamples(8, 0, 20),
      expectInitial: [0, -20],
      expectRuntime: [8, 0],
    }).ok).toBe(true);

    const wrongSign = gravityVerdict({
      dt,
      samplesBefore: makeSamples(0, 20, 1),
      samplesAfter: makeSamples(8, 0, 20),
      expectInitial: [0, -20],
      expectRuntime: [8, 0],
    });
    expect(wrongSign.ok).toBe(false);
    expect(wrongSign.detail).toMatch(/wrong sign/i);

    const configNotApplied = gravityVerdict({
      dt,
      samplesBefore: makeSamples(0, -9.81, 1),
      samplesAfter: makeSamples(8, 0, 20),
      expectInitial: [0, -20],
      expectRuntime: [8, 0],
    });
    expect(configNotApplied.ok).toBe(false);
    expect(configNotApplied.detail).toMatch(/config not applied/i);

    const runtimeNotApplied = gravityVerdict({
      dt,
      samplesBefore: makeSamples(0, -20, 1),
      samplesAfter: makeSamples(0, -20, 20),
      expectInitial: [0, -20],
      expectRuntime: [8, 0],
    });
    expect(runtimeNotApplied.ok).toBe(false);
    expect(runtimeNotApplied.detail).toMatch(/runtime gravity not applied/i);
  });
});

// ── Defect-injecting model engine for checkPhysics ──────────────────────────

type PhysicsDefect =
  | 'none'
  | 'lost'
  | 'duplicated'
  | 'misattributed'
  | 'reordered'
  | 'stale'
  | 'decodedWrongOrNaN'
  | 'timeout'
  | 'physicsAbsent'
  | 'wrongMode'
  | 'configNotApplied'
  | 'wrongGravitySign'
  | 'runtimeGravityNotApplied'
  | 'circleBroken';

interface ModelBody {
  id: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  kind: 'dynamic' | 'static' | 'kinematic';
  gravityScale: number;
  shape?: { kind: 'box' | 'circle'; hw: number; hh: number; r: number };
  sensor?: boolean;
  eventsCollision?: boolean;
  eventsForce?: boolean;
  groups?: { membership: number; filter: number };
  hasController?: boolean;
  up?: [number, number];
  grounded?: boolean;
  sliding?: boolean;
  pendingMove?: [number, number];
  destroyed?: boolean;
}

function createModelPhysicsEngine(defect: PhysicsDefect, opts: { physicsDebug?: boolean; mode?: string; requestedMode?: 'A' | 'B' | 'C' | 'auto' } = {}) {
  let nextId = 1;
  let tickCount = 0;
  let gx = 0;
  let gy = defect === 'configNotApplied' ? -9.81 : defect === 'wrongGravitySign' ? 20 : -20;
  let debugRenderEnabled = false;
  let forceApplied = false;
  let teleportedAfterForce = false;

  const bodies = new Map<number, ModelBody>();
  const postTickHooks = new Set<(dt: number, views?: SystemViews) => void>();
  const eventListeners = new Map<string, Set<(d: unknown) => void>>();

  const startCbs: Array<(a: number, b: number, s: boolean, r: boolean) => void> = [];
  const endCbs: Array<(a: number, b: number, s: boolean, r: boolean) => void> = [];
  const forceCbs: Array<(a: number, b: number, f: number, dx: number, dy: number) => void> = [];
  const sensorEnter = new Map<number, Array<(other: number, r: boolean) => void>>();
  const sensorExit = new Map<number, Array<(other: number, r: boolean) => void>>();

  const prevInside = new Map<string, boolean>();
  const pairKey = (a: number, b: number) => `${Math.min(a, b)}:${Math.max(a, b)}`;

  const overlaps = (a: ModelBody, b: ModelBody): boolean => {
    if (!a.shape || !b.shape) return false;
    const ar = a.shape.kind === 'circle' ? a.shape.r : Math.max(a.shape.hw, a.shape.hh);
    const br = b.shape.kind === 'circle' ? b.shape.r : Math.max(b.shape.hw, b.shape.hh);
    const ax = a.shape.kind === 'box' ? a.shape.hw : ar;
    const ay = a.shape.kind === 'box' ? a.shape.hh : ar;
    const bx = b.shape.kind === 'box' ? b.shape.hw : br;
    const by = b.shape.kind === 'box' ? b.shape.hh : br;
    return Math.abs(a.x - b.x) <= ax + bx && Math.abs(a.y - b.y) <= ay + by;
  };

  const emitCollision = (a: number, b: number, started: boolean, isSensor: boolean, removed: boolean) => {
    const emitOne = (ea: number, eb: number, rem: boolean) => {
      const cbs = started ? startCbs : endCbs;
      for (const cb of cbs) cb(ea, eb, isSensor, rem);
      if (isSensor) {
        const m = started ? sensorEnter : sensorExit;
        for (const cb of m.get(ea) ?? []) cb(eb, rem);
        for (const cb of m.get(eb) ?? []) cb(ea, rem);
      }
    };
    const targetB = defect === 'misattributed' && !started && removed ? 9999 : b;
    emitOne(a, targetB, removed);
    if (defect === 'duplicated' && started && isSensor) emitOne(a, targetB, removed);
  };

  const pendingReleases: number[] = [];

  const stepTick = () => {
    tickCount += 1;
    const dt = 1 / 60;

    // Integrate dynamic bodies
    for (const b of bodies.values()) {
      if (b.kind === 'dynamic' && b.gravityScale !== 0) {
        b.vx += gx * b.gravityScale * dt;
        b.vy += gy * b.gravityScale * dt;
        b.x += b.vx * dt;
        b.y += b.vy * dt;
      }
      if (b.hasController && b.pendingMove) {
        const [dx, dy] = b.pendingMove;
        b.pendingMove = undefined;
        b.x += dx;
        b.y += dy;
        b.grounded = false;
        b.sliding = false;
        const r = b.shape?.r ?? 0.5;
        for (const other of bodies.values()) {
          if (other.id === b.id || other.sensor || !other.shape) continue;
          const top = other.y + other.shape.hh + r;
          if (dy < 0 && other.shape.hw >= 5 && b.y <= top && Math.abs(b.x - other.x) <= other.shape.hw) {
            b.y = top;
            b.grounded = true;
          }
          const left = other.x - other.shape.hw - r;
          if (dx > 0 && dy < 0 && other.shape.hh >= 5 && b.x >= left && Math.abs(b.y - other.y) <= other.shape.hh) {
            b.x = left;
            b.sliding = true;
          }
        }
      }
    }

    // Collisions & sensors
    const list = [...bodies.values()];
    const nowInside = new Map<string, boolean>();
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i];
        const b = list[j];
        if (!overlaps(a, b)) continue;
        const isSensor = Boolean(a.sensor || b.sensor);
        const key = pairKey(a.id, b.id);
        nowInside.set(key, isSensor);
        if (!prevInside.has(key)) {
          if (defect !== 'lost') emitCollision(a.id, b.id, true, isSensor, false);
        }
        if ((a.eventsForce || b.eventsForce) && forceApplied && !teleportedAfterForce) {
          const val = defect === 'decodedWrongOrNaN' ? Number.NaN : 50;
          for (const cb of forceCbs) cb(a.id, b.id, val, 0, 1);
        }
      }
    }

    // Exits & removals
    const toEmitExit: Array<[number, number, boolean, boolean]> = [];
    for (const [key, wasSensor] of [...prevInside.entries()]) {
      if (!nowInside.has(key)) {
        const [sa, sb] = key.split(':').map(Number);
        const a = bodies.get(sa);
        const b = bodies.get(sb);
        const removed = !a || !b || Boolean(a.destroyed || b.destroyed);
        const isSensor = wasSensor || Boolean(a?.sensor || b?.sensor);
        toEmitExit.push([sa, sb, isSensor, removed]);
        prevInside.delete(key);
      }
    }

    if (defect === 'reordered') {
      for (const id of pendingReleases.splice(0)) {
        for (const fn of eventListeners.get('entity:released') ?? []) fn(id);
      }
      for (const [sa, sb, isSensor, rem] of toEmitExit) {
        emitCollision(sa, sb, false, isSensor, rem);
      }
    } else {
      for (const [sa, sb, isSensor, rem] of toEmitExit) {
        emitCollision(sa, sb, false, isSensor, rem);
      }
      for (const id of pendingReleases.splice(0)) {
        for (const fn of eventListeners.get('entity:released') ?? []) fn(id);
      }
    }

    for (const [k, s] of nowInside.entries()) prevInside.set(k, s);

    // Build SystemViews
    const live = [...bodies.values()];
    const entityIds = new Uint32Array(live.map((b) => b.id));
    const transforms = new Float32Array(live.length * 16);
    for (let i = 0; i < live.length; i++) {
      transforms[i * 16 + 12] = live[i].x;
      transforms[i * 16 + 13] = live[i].y;
    }
    const views: SystemViews = {
      entityCount: live.length,
      transforms,
      bounds: new Float32Array(live.length * 4),
      texIndices: new Uint32Array(live.length),
      renderMeta: new Uint32Array(live.length * 2),
      primParams: new Float32Array(live.length * 8),
      entityIds,
      slotOf: (extId) => entityIds.indexOf(extId),
    };
    for (const h of [...postTickHooks]) h(dt, views);
  };

  const makeHandle = (id: number): EntityHandle => {
    const body: ModelBody = { id, x: 0, y: 0, vx: 0, vy: 0, kind: 'static', gravityScale: 1 };
    bodies.set(id, body);
    const h: Record<string, unknown> = {
      id,
      get alive() { return bodies.has(id); },
      position(x: number, y: number) { body.x = x; body.y = y; return h; },
      scale() { return h; },
      depth() { return h; },
      rigidBody(kind: 'dynamic' | 'static' | 'kinematic') { body.kind = kind; return h; },
      gravityScale(s: number) { body.gravityScale = s; return h; },
      collider(shape: 'circle' | 'box', params: { radius?: number; width?: number; height?: number; sensor?: boolean; groups?: { membership: number; filter: number } }) {
        body.shape = shape === 'circle'
          ? { kind: 'circle', hw: params.radius ?? 0.5, hh: params.radius ?? 0.5, r: params.radius ?? 0.5 }
          : { kind: 'box', hw: (params.width ?? 1) / 2, hh: (params.height ?? 1) / 2, r: 0 };
        body.sensor = Boolean(params.sensor);
        body.groups = params.groups;
        return h;
      },
      colliderEvents(col = true, force = false) { body.eventsCollision = col; body.eventsForce = force; return h; },
      collisionGroups(membership: number, filter: number) { body.groups = { membership, filter }; return h; },
      applyForce(_fx: number, fy: number) { if (fy !== 0) { forceApplied = true; teleportedAfterForce = false; } return h; },
      teleport(x: number, y: number) {
        body.x = x; body.y = y; body.vx = 0; body.vy = 0;
        if (forceApplied) teleportedAfterForce = true;
        return h;
      },
      characterController() { body.hasController = true; body.grounded = false; body.sliding = false; return h; },
      characterUp(ux: number, uy: number) { body.up = [ux, uy]; return h; },
      moveCharacter(dx: number, dy: number) { body.pendingMove = [dx, dy]; return h; },
      destroy() {
        body.destroyed = true;
        bodies.delete(id);
        pendingReleases.push(id);
      },
    };
    return h as unknown as EntityHandle;
  };

  const features: WasmFeatures = {
    physics2d: defect !== 'physicsAbsent',
    devTools: false,
    physicsDebug: Boolean(opts.physicsDebug),
  };

  const queryFilterMatches = (b: ModelBody, options?: PhysicsQueryOptions) => {
    if (!b.shape) return false;
    if (!options?.includeSensors && b.sensor) return false;
    if (options?.exclude !== undefined && b.id === options.exclude) return false;
    if (options?.groups !== undefined) {
      const m = b.groups?.membership ?? 0xffff;
      const f = b.groups?.filter ?? 0xffff;
      if ((m & options.groups.filter) === 0 || (f & options.groups.membership) === 0) return false;
    }
    return true;
  };

  const debugLinesForBodies = (): Float32Array | null => {
    if (!opts.physicsDebug || !debugRenderEnabled) return null;
    const arr: number[] = [];
    for (const b of bodies.values()) {
      if (!b.shape) continue;
      const hx = b.shape.kind === 'circle' ? b.shape.r : b.shape.hw;
      const hy = b.shape.kind === 'circle' ? b.shape.r : b.shape.hh;
      arr.push(
        b.x - hx, b.y - hy, b.x + hx, b.y - hy, 1, 1, 1, 1,
        b.x + hx, b.y - hy, b.x + hx, b.y + hy, 1, 1, 1, 1,
        b.x + hx, b.y + hy, b.x - hx, b.y + hy, 1, 1, 1, 1,
        b.x - hx, b.y + hy, b.x - hx, b.y - hy, 1, 1, 1, 1,
      );
    }
    return arr.length ? new Float32Array(arr) : null;
  };

  const engine = {
    mode: opts.mode ?? 'B',
    wasmFeatures: features,
    get stats() {
      return {
        fps: 60,
        entityCount: bodies.size,
        mode: opts.mode ?? 'B',
        tickCount,
        overflowCount: 0,
        frameDt: 1 / 60,
        frameTimeAvg: 1 / 60,
        frameTimeMax: 1 / 60,
      };
    },
    cam: {
      viewProjection: new Float32Array([0.05, 0, 0, 0, 0, 0.1, 0, 0, 0, 0, -0.002, 0, 0, 0, 0, 1]),
      position: () => {},
      zoom: () => {},
    },
    spawn: () => makeHandle(nextId++),
    addHook: (phase: string, fn: (dt: number, views?: SystemViews) => void) => { if (phase === 'postTick') postTickHooks.add(fn); },
    removeHook: (phase: string, fn: (dt: number, views?: SystemViews) => void) => { if (phase === 'postTick') postTickHooks.delete(fn); },
    use: (plugin: { install: (ctx: unknown) => (() => void) | void }) => {
      plugin.install({
        events: {
          on: (ev: string, fn: (d: unknown) => void) => {
            const set = eventListeners.get(ev) ?? new Set();
            set.add(fn);
            eventListeners.set(ev, set);
          },
          off: (ev: string, fn: (d: unknown) => void) => eventListeners.get(ev)?.delete(fn),
        },
        rendering: null,
      });
    },
    unuse: () => {},
    bridge: {
      get latestRenderState() {
        return { physicsDebugLines: debugLinesForBodies() };
      },
    },
    debug: {
      setPhysicsDebugRender(enabled: boolean) {
        debugRenderEnabled = enabled;
      },
    },
    physics: {
      setGravity(newGx: number, newGy: number) {
        if (defect === 'runtimeGravityNotApplied') return;
        gx = newGx;
        gy = newGy;
      },
      onCollisionStart(cb: (a: number, b: number, s: boolean, r: boolean) => void) {
        startCbs.push(cb);
        return () => {};
      },
      onCollisionEnd(cb: (a: number, b: number, s: boolean, r: boolean) => void) {
        endCbs.push(cb);
        return () => {};
      },
      onContactForce(cb: (a: number, b: number, f: number, dx: number, dy: number) => void) {
        forceCbs.push(cb);
        return () => {};
      },
      onSensorEnter(id: number, cb: (other: number, r: boolean) => void) {
        const a = sensorEnter.get(id) ?? []; a.push(cb); sensorEnter.set(id, a);
        return () => {};
      },
      onSensorExit(id: number, cb: (other: number, r: boolean) => void) {
        const a = sensorExit.get(id) ?? []; a.push(cb); sensorExit.set(id, a);
        return () => {};
      },
      isGrounded(id: number) {
        if (defect === 'stale') return false;
        return Boolean(bodies.get(id)?.grounded);
      },
      isSlidingDownSlope(id: number) {
        return Boolean(bodies.get(id)?.sliding);
      },
      async raycast(ox: number, oy: number, dx: number, dy: number, maxToi: number, options?: PhysicsQueryOptions): Promise<RaycastHit | null> {
        let best: RaycastHit | null = null;
        for (const b of bodies.values()) {
          if (!queryFilterMatches(b, options) || !b.shape) continue;
          if (dx === 0 && dy > 0 && Math.abs(ox - b.x) <= b.shape.hw) {
            const bottom = b.y - b.shape.hh;
            if (bottom >= oy && bottom - oy <= maxToi && (!best || bottom - oy < best.toi)) {
              best = { entityId: b.id, toi: bottom - oy, normalX: 0, normalY: -1 };
            }
          }
        }
        return best;
      },
      async queryAABB(minX: number, minY: number, maxX: number, maxY: number, options?: PhysicsQueryOptions): Promise<number[]> {
        const out: number[] = [];
        for (const b of bodies.values()) {
          if (!queryFilterMatches(b, options) || !b.shape) continue;
          const hx = b.shape.kind === 'circle' ? b.shape.r : b.shape.hw;
          const hy = b.shape.kind === 'circle' ? b.shape.r : b.shape.hh;
          if (b.x + hx >= minX && b.x - hx <= maxX && b.y + hy >= minY && b.y - hy <= maxY) out.push(b.id);
        }
        return out.sort((a, b) => a - b);
      },
      async queryCircle(cx: number, cy: number, radius: number, options?: PhysicsQueryOptions): Promise<number[]> {
        if (defect === 'circleBroken') return [];
        return (await this.queryAABB(cx - radius, cy - radius, cx + radius, cy + radius, options));
      },
    },
  };

  return {
    engine: engine as unknown as Hyperion,
    requestedMode: opts.requestedMode ?? 'B',
    stepTick: defect === 'timeout' ? async () => {} : stepTick,
  };
}

describe('checkPhysics end-to-end on defect-injecting model engine', () => {
  it('clean model passes 9 checks and skips debug lines on release; passes all 10 on physicsDebug', async () => {
    const r1 = createTestReporter();
    const e1 = createModelPhysicsEngine('none');
    await checkPhysics(e1.engine, r1, [], {
      requestedMode: e1.requestedMode,
      advance: e1.stepTick,
      maxWaitMs: 50,
    });
    expect(r1.results().map((x) => [x.name, x.status])).toEqual([
      [PHYSICS_CHECK_NAMES[0], 'pass'],
      [PHYSICS_CHECK_NAMES[1], 'pass'],
      [PHYSICS_CHECK_NAMES[2], 'pass'],
      [PHYSICS_CHECK_NAMES[3], 'pass'],
      [PHYSICS_CHECK_NAMES[4], 'pass'],
      [PHYSICS_CHECK_NAMES[5], 'pass'],
      [PHYSICS_CHECK_NAMES[6], 'pass'],
      [PHYSICS_CHECK_NAMES[7], 'pass'],
      [PHYSICS_CHECK_NAMES[8], 'skip'],
      [PHYSICS_CHECK_NAMES[9], 'pass'],
    ]);

    const r2 = createTestReporter();
    const e2 = createModelPhysicsEngine('none', { physicsDebug: true });
    await checkPhysics(e2.engine, r2, [], {
      requestedMode: e2.requestedMode,
      advance: e2.stepTick,
      maxWaitMs: 50,
    });
    expect(r2.results().every((x) => x.status === 'pass')).toBe(true);
  });

  it('checkPhysics and section.teardown restore camera position (0, 0, 0) and zoom (1)', async () => {
    const r = createTestReporter();
    const model = createModelPhysicsEngine('none');
    const posSpy = vi.spyOn(model.engine.cam, 'position');
    const zoomSpy = vi.spyOn(model.engine.cam, 'zoom');
    await checkPhysics(model.engine, r, [], {
      requestedMode: model.requestedMode,
      advance: model.stepTick,
      maxWaitMs: 50,
    });
    expect(posSpy.mock.calls.at(-1)).toEqual([0, 0, 0]);
    expect(zoomSpy.mock.calls.at(-1)).toEqual([1]);

    posSpy.mockClear();
    zoomSpy.mockClear();
    physicsSection.teardown(model.engine);
    expect(posSpy.mock.calls.at(-1)).toEqual([0, 0, 0]);
    expect(zoomSpy.mock.calls.at(-1)).toEqual([1]);
  });

  it('every defect class fails the check that names it', async () => {
    const cases: Array<[PhysicsDefect, string, Record<string, unknown>?]> = [
      ['physicsAbsent', PHYSICS_CHECK_NAMES[0]],
      ['wrongMode', PHYSICS_CHECK_NAMES[0], { mode: 'C', requestedMode: 'B' }],
      ['lost', PHYSICS_CHECK_NAMES[1]],
      ['duplicated', PHYSICS_CHECK_NAMES[1]],
      ['misattributed', PHYSICS_CHECK_NAMES[2]],
      ['reordered', PHYSICS_CHECK_NAMES[2]],
      ['decodedWrongOrNaN', PHYSICS_CHECK_NAMES[3]],
      ['stale', PHYSICS_CHECK_NAMES[6]],
      ['timeout', PHYSICS_CHECK_NAMES[1]],
      ['configNotApplied', PHYSICS_CHECK_NAMES[9]],
      ['wrongGravitySign', PHYSICS_CHECK_NAMES[9]],
      ['runtimeGravityNotApplied', PHYSICS_CHECK_NAMES[9]],
      ['circleBroken', PHYSICS_CHECK_NAMES[5]],
    ];
    for (const [defect, expectedName, opts] of cases) {
      const reporter = createTestReporter();
      const model = createModelPhysicsEngine(defect, opts as { mode?: string; requestedMode?: 'A' | 'B' | 'C' | 'auto' });
      await checkPhysics(model.engine, reporter, [], {
        requestedMode: model.requestedMode,
        advance: model.stepTick,
        maxWaitMs: 30,
      });
      const failed = reporter.results().filter((x) => x.status === 'fail').map((x) => x.name);
      expect(failed, `defect=${defect}`).toContain(expectedName);
    }
  });
});
