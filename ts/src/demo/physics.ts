// ts/src/demo/physics.ts — Harness 'Physics' tab (10 checks, `?physics` pages only).
// Runs end-to-end against real Rapier2D WASM in Modes B, C and A (CPU-side),
// and against defect-injecting model engines in Vitest.
import type { Hyperion } from '../hyperion';
import type { EntityHandle } from '../entity-handle';
import type { RaycastHit } from '../physics-api';
import type { WasmFeatures } from '../wasm-loader';
import type { SystemViews } from '../system-views';
import type { RenderPass, FrameState } from '../render/render-pass';
import type { DemoSection, TestReporter } from './types';
import { harnessMode, type PreferredMode } from './preferred-mode';
import { fitView } from './probe-checks';
import { checkC6Physics } from './c6-physics-checks';

export const PHYSICS_CHECK_NAMES = [
  'Physics build loaded',
  'Sensor events',
  'Sensor exit before id release',
  'Contact force',
  'Raycast',
  'Region queries',
  'Character controller',
  'Empty world',
  'Physics debug lines',
  'Gravity and units',
] as const;

export interface Verdict {
  ok: boolean;
  detail: string;
}

// ── Pure Verdicts ───────────────────────────────────────────────────────────

export function buildVerdict(input: {
  features: WasmFeatures;
  requestedMode: PreferredMode;
  actualMode: string;
}): Verdict {
  const causes: string[] = [];
  if (!input.features.physics2d) {
    causes.push('features.physics2d is false');
  }
  if (input.requestedMode !== 'auto' && input.actualMode !== input.requestedMode) {
    causes.push(`requested mode ${input.requestedMode} but running mode ${input.actualMode}`);
  }
  const summary = `mode=${input.actualMode}, physics2d=${input.features.physics2d}, physicsDebug=${input.features.physicsDebug}`;
  return { ok: causes.length === 0, detail: causes.length === 0 ? summary : `${summary}; ${causes.join('; ')}` };
}

export function sensorVerdict(input: {
  negativeEvents: number;
  teleportEnterCount: number;
  teleportExitCount: number;
  teleportRemovedFlags: readonly boolean[];
  destroyExitCount: number;
  destroyRemoved: boolean | null;
  collisionStartCount: number;
  collisionEndCount: number;
  kinematicEnterCount: number;
  kinematicExitCount: number;
}): Verdict {
  const causes: string[] = [];
  if (input.negativeEvents !== 0) causes.push(`negative control fired ${input.negativeEvents} event(s)`);
  if (input.teleportEnterCount !== 3 || input.teleportExitCount !== 3) {
    causes.push(`teleport cycles: enter=${input.teleportEnterCount}/3, exit=${input.teleportExitCount}/3`);
  }
  if (input.teleportRemovedFlags.some((f) => f)) {
    causes.push(`teleport exit reported removed=true (${JSON.stringify(input.teleportRemovedFlags)})`);
  }
  if (input.destroyExitCount !== 1 || input.destroyRemoved !== true) {
    causes.push(`destroy exit: count=${input.destroyExitCount}/1, removed=${input.destroyRemoved}`);
  }
  if (input.collisionStartCount !== 4 || input.collisionEndCount !== 4) {
    causes.push(`collision API counts: start=${input.collisionStartCount}/4, end=${input.collisionEndCount}/4`);
  }
  if (input.kinematicEnterCount !== 1 || input.kinematicExitCount !== 1) {
    causes.push(`kinematic sensor crossing: enter=${input.kinematicEnterCount}/1, exit=${input.kinematicExitCount}/1`);
  }
  const detail = `teleport 3/3, destroy removed=${input.destroyRemoved}, kinematic ${input.kinematicEnterCount}/${input.kinematicExitCount}`;
  return { ok: causes.length === 0, detail: causes.length === 0 ? detail : `${detail}; ${causes.join('; ')}` };
}

export function releaseOrderVerdict(input: {
  destroyTargetId: number;
  destroyExitOtherId: number | null;
  destroyExitRemoved: boolean | null;
  coin1Id: number;
  coin2Id: number;
  coin1ExitRemoved: boolean | null;
  coin2TouchedBeforeMove: boolean;
  log: readonly string[];
}): Verdict {
  const causes: string[] = [];
  if (input.destroyExitOtherId !== input.destroyTargetId || input.destroyExitRemoved !== true) {
    causes.push(`initial destroy exit got other=${input.destroyExitOtherId} removed=${input.destroyExitRemoved} (want ${input.destroyTargetId}, true)`);
  }
  if (input.coin2Id === input.coin1Id) {
    causes.push(`reused coin id ${input.coin2Id} immediately`);
  }
  if (input.coin1ExitRemoved !== true) {
    causes.push(`collected coin1 exit removed=${input.coin1ExitRemoved} (want true)`);
  }
  if (input.coin2TouchedBeforeMove) {
    causes.push(`new coin2 (${input.coin2Id}) received spurious sensor event before contact`);
  }
  const exitIdx = input.log.indexOf(`exit:${input.coin1Id}:true`);
  const relIdx = input.log.indexOf(`released:${input.coin1Id}`);
  if (exitIdx < 0) causes.push(`missing sensor exit for coin1 (${input.coin1Id})`);
  if (relIdx < 0) causes.push(`missing entity:released for coin1 (${input.coin1Id})`);
  if (exitIdx >= 0 && relIdx >= 0 && exitIdx >= relIdx) {
    causes.push(`sensor exit (${exitIdx}) did not precede entity:released (${relIdx}) — reordered`);
  }
  const detail = `coin1=${input.coin1Id}, coin2=${input.coin2Id}, exitIdx=${exitIdx}, releaseIdx=${relIdx}`;
  return { ok: causes.length === 0, detail: causes.length === 0 ? detail : `${detail}; ${causes.join('; ')}` };
}

export function contactForceVerdict(input: {
  negativeCount: number;
  activeEvents: ReadonlyArray<{ force: number; dirX: number; dirY: number }>;
  afterTeleportCount: number;
}): Verdict {
  const causes: string[] = [];
  if (input.negativeCount !== 0) causes.push(`negative control saw ${input.negativeCount} contact force events`);
  if (input.activeEvents.length === 0) {
    causes.push('no contact force event received under applied downward force');
  } else {
    const first = input.activeEvents[0];
    if (!Number.isFinite(first.force) || first.force <= 0) {
      causes.push(`invalid force magnitude ${first.force}`);
    }
    const len = Math.hypot(first.dirX, first.dirY);
    const dot = len > 0 ? Math.abs(first.dirY) / len : Number.NaN;
    if (!Number.isFinite(len) || Math.abs(len - 1) > 0.01 || !Number.isFinite(dot) || dot <= 0.99) {
      causes.push(
        `force direction (${first.dirX.toFixed(3)}, ${first.dirY.toFixed(3)}) not unit vertical normal (|dir|=${len.toFixed(3)}, |dir·n|=${dot.toFixed(3)})`,
      );
    }
  }
  if (input.afterTeleportCount !== 0) {
    causes.push(`received ${input.afterTeleportCount} contact force event(s) after zero-velocity teleport away`);
  }
  const sample = input.activeEvents[0];
  const detail = sample
    ? `events=${input.activeEvents.length}, force=${sample.force.toFixed(2)}, dir=(${sample.dirX.toFixed(2)}, ${sample.dirY.toFixed(2)})`
    : 'events=0';
  return { ok: causes.length === 0, detail: causes.length === 0 ? detail : `${detail}; ${causes.join('; ')}` };
}

export function raycastVerdict(input: {
  excludedHit: RaycastHit | null;
  missHit: RaycastHit | null;
  wallId: number;
  expectedToi: number;
}): Verdict {
  const causes: string[] = [];
  if (!input.excludedHit) {
    causes.push('raycast with self-exclude returned null');
  } else {
    if (input.excludedHit.entityId !== input.wallId) {
      causes.push(`hit entity ${input.excludedHit.entityId} instead of wall ${input.wallId}`);
    }
    if (!Number.isFinite(input.excludedHit.toi) || Math.abs(input.excludedHit.toi - input.expectedToi) > 0.02) {
      causes.push(`toi=${input.excludedHit.toi} (want ${input.expectedToi})`);
    }
    if (
      !Number.isFinite(input.excludedHit.normalX) ||
      !Number.isFinite(input.excludedHit.normalY) ||
      Math.abs(input.excludedHit.normalX) > 0.02 ||
      Math.abs(input.excludedHit.normalY - -1) > 0.02
    ) {
      causes.push(`normal=(${input.excludedHit.normalX}, ${input.excludedHit.normalY}) (want (0, -1))`);
    }
  }
  if (input.missHit !== null) {
    causes.push(`miss raycast hit entity ${input.missHit.entityId}`);
  }
  const detail = input.excludedHit
    ? `hit=${input.excludedHit.entityId} toi=${input.excludedHit.toi.toFixed(3)} n=(${input.excludedHit.normalX.toFixed(2)},${input.excludedHit.normalY.toFixed(2)})`
    : 'hit=null';
  return { ok: causes.length === 0, detail: causes.length === 0 ? detail : `${detail}; ${causes.join('; ')}` };
}

const sameSet = (got: readonly number[], want: readonly number[]): boolean => {
  const a = [...got].sort((x, y) => x - y);
  const b = [...want].sort((x, y) => x - y);
  return a.length === b.length && a.every((v, i) => v === b[i]);
};

export function regionQueryVerdict(input: {
  defaultAabb: readonly number[];
  includeSensorsAabb: readonly number[];
  excludeAabb: readonly number[];
  groupsAabb: readonly number[];
  circleHit: readonly number[];
  emptyCircle: readonly number[];
  movedAabb: readonly number[];
  idA: number;
  idB: number;
  idS: number;
}): Verdict {
  const causes: string[] = [];
  if (!sameSet(input.defaultAabb, [input.idA, input.idB])) {
    causes.push(`default AABB got [${input.defaultAabb.join(',')}] (want [${input.idA},${input.idB}] excluding sensor ${input.idS})`);
  }
  if (!sameSet(input.includeSensorsAabb, [input.idA, input.idB, input.idS])) {
    causes.push(`includeSensors got [${input.includeSensorsAabb.join(',')}] (want [${input.idA},${input.idB},${input.idS}])`);
  }
  if (!sameSet(input.excludeAabb, [input.idB])) {
    causes.push(`exclude(${input.idA}) got [${input.excludeAabb.join(',')}] (want [${input.idB}])`);
  }
  if (!sameSet(input.groupsAabb, [input.idB])) {
    causes.push(`groups got [${input.groupsAabb.join(',')}] (want [${input.idB}])`);
  }
  if (!sameSet(input.circleHit, [input.idB])) {
    causes.push(`circle query got [${input.circleHit.join(',')}] (want [${input.idB}])`);
  }
  if (input.emptyCircle.length !== 0) {
    causes.push(`empty circle returned [${input.emptyCircle.join(',')}]`);
  }
  if (!sameSet(input.movedAabb, [input.idB])) {
    causes.push(`moved body still reported in old AABB [${input.movedAabb.join(',')}] (want [${input.idB}])`);
  }
  const detail = `default=${input.defaultAabb.length}, +sensors=${input.includeSensorsAabb.length}, exclude=${input.excludeAabb.length}, groups=${input.groupsAabb.length}, circle=${input.circleHit.length}`;
  return { ok: causes.length === 0, detail: causes.length === 0 ? detail : `${detail}; ${causes.join('; ')}` };
}

export function characterVerdict(input: {
  air: { grounded: boolean; sliding: boolean };
  floor: { grounded: boolean; sliding: boolean };
  wall: { grounded: boolean; sliding: boolean };
  plain: { grounded: boolean; sliding: boolean };
}): Verdict {
  const causes: string[] = [];
  if (input.air.grounded || input.air.sliding) {
    causes.push(`air state (${input.air.grounded}, ${input.air.sliding}), want (false, false)`);
  }
  // Note: Rapier 0.34 `handle_slopes` sets `is_sliding_down_slope = true` in its
  // unconstrained-slide `else` arm even on flat floors when `slide = true`, so
  // `floor` checks `grounded` while `wall` checks `(grounded=false, sliding=true)`.
  if (!input.floor.grounded) {
    causes.push(`floor state grounded=${input.floor.grounded}, want true (stale table?)`);
  }
  if (!input.wall.sliding || input.wall.grounded) {
    causes.push(`wall state (grounded=${input.wall.grounded}, sliding=${input.wall.sliding}), want (false, true)`);
  }
  if (input.plain.grounded || input.plain.sliding) {
    causes.push(`non-controller entity reported (${input.plain.grounded}, ${input.plain.sliding}), want (false, false)`);
  }
  const detail = `air=(${input.air.grounded},${input.air.sliding}) floor=(${input.floor.grounded},${input.floor.sliding}) wall=(${input.wall.grounded},${input.wall.sliding})`;
  return { ok: causes.length === 0, detail: causes.length === 0 ? detail : `${detail}; ${causes.join('; ')}` };
}

export function emptyWorldVerdict(input: {
  enterCount: number;
  exitBeforeRelease: boolean;
  remainingCount: number;
  finalEntityCount: number;
}): Verdict {
  const causes: string[] = [];
  if (input.enterCount !== 1) causes.push(`enterCount=${input.enterCount} (want 1)`);
  if (!input.exitBeforeRelease) causes.push('exit did not arrive before both entity releases');
  if (input.remainingCount !== 0) causes.push(`queryAABB on empty world returned ${input.remainingCount} entities`);
  if (input.finalEntityCount !== 0) causes.push(`final entityCount=${input.finalEntityCount} (want 0)`);
  const detail = `enter=${input.enterCount}, exitBeforeRelease=${input.exitBeforeRelease}, remaining=${input.remainingCount}`;
  return { ok: causes.length === 0, detail: causes.length === 0 ? detail : `${detail}; ${causes.join('; ')}` };
}

export function debugLinesVerdict(input: {
  offBeforeCount: number;
  onLines: Float32Array | null | undefined;
  expectedBounds: { minX: number; maxX: number; minY: number; maxY: number };
  offAfterCount: number;
}): Verdict {
  const causes: string[] = [];
  if (input.offBeforeCount !== 0) causes.push(`lines present before enable (${input.offBeforeCount})`);
  const lineCount = input.onLines ? Math.floor(input.onLines.length / 8) : 0;
  if (lineCount === 0 || !input.onLines) {
    causes.push('no debug lines emitted while enabled');
  } else {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < lineCount * 8; i += 8) {
      const ax = input.onLines[i];
      const ay = input.onLines[i + 1];
      const bx = input.onLines[i + 2];
      const by = input.onLines[i + 3];
      if (!Number.isFinite(ax) || !Number.isFinite(ay) || !Number.isFinite(bx) || !Number.isFinite(by)) {
        causes.push('non-finite debug line vertex');
        break;
      }
      minX = Math.min(minX, ax, bx);
      maxX = Math.max(maxX, ax, bx);
      minY = Math.min(minY, ay, by);
      maxY = Math.max(maxY, ay, by);
    }
    const tol = 0.05;
    const outerTol = 0.5;
    const b = input.expectedBounds;
    if (minX > b.minX + tol || maxX < b.maxX - tol || minY > b.minY + tol || maxY < b.maxY - tol) {
      causes.push(
        `bounds [${minX.toFixed(2)},${maxX.toFixed(2)}]x[${minY.toFixed(2)},${maxY.toFixed(2)}] ` +
        `did not reach collider extremes [${b.minX},${b.maxX}]x[${b.minY},${b.maxY}]`,
      );
    }
    if (minX < b.minX - outerTol || maxX > b.maxX + outerTol || minY < b.minY - outerTol || maxY > b.maxY + outerTol) {
      causes.push(
        `bounds [${minX.toFixed(2)},${maxX.toFixed(2)}]x[${minY.toFixed(2)},${maxY.toFixed(2)}] ` +
        `exceeded expected collider bounds [${b.minX - outerTol},${b.maxX + outerTol}]x[${b.minY - outerTol},${b.maxY + outerTol}]`,
      );
    }
  }
  if (input.offAfterCount !== 0) causes.push(`lines remained after disable (${input.offAfterCount})`);
  const detail = `offBefore=${input.offBeforeCount}, onLines=${lineCount}, offAfter=${input.offAfterCount}`;
  return { ok: causes.length === 0, detail: causes.length === 0 ? detail : `${detail}; ${causes.join('; ')}` };
}

export interface GravitySample {
  readonly tickCount: number;
  readonly x: number;
  readonly y: number;
}

function measureAccel(samples: readonly GravitySample[], dt: number): { ax: number; ay: number } | null {
  const dt2 = dt * dt;
  const axList: number[] = [];
  const ayList: number[] = [];
  for (let i = 0; i + 2 < samples.length; i++) {
    const s0 = samples[i];
    const s1 = samples[i + 1];
    const s2 = samples[i + 2];
    if (s1.tickCount === s0.tickCount + 1 && s2.tickCount === s1.tickCount + 1) {
      axList.push((s2.x - 2 * s1.x + s0.x) / dt2);
      ayList.push((s2.y - 2 * s1.y + s0.y) / dt2);
    }
  }
  if (axList.length === 0) return null;
  const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  return { ax: avg(axList), ay: avg(ayList) };
}

export function gravityVerdict(input: {
  dt: number;
  samplesBefore: readonly GravitySample[];
  samplesAfter: readonly GravitySample[];
  expectInitial: readonly [number, number];
  expectRuntime: readonly [number, number];
}): Verdict {
  const causes: string[] = [];
  const a0 = measureAccel(input.samplesBefore, input.dt);
  const a1 = measureAccel(input.samplesAfter, input.dt);
  const tol = 0.5;

  if (!a0) {
    causes.push('insufficient consecutive ticks to fit initial gravity');
  } else {
    const [ex, ey] = input.expectInitial;
    if (ey !== 0 && Math.sign(a0.ay) !== Math.sign(ey) && Math.abs(Math.abs(a0.ay) - Math.abs(ey)) < 2) {
      causes.push(`wrong sign on initial gravity: measured (${a0.ax.toFixed(2)}, ${a0.ay.toFixed(2)}), want (${ex}, ${ey})`);
    } else if (Math.abs(a0.ax - ex) > tol || Math.abs(a0.ay - ey) > tol) {
      causes.push(`create-time physicsConfig not applied: measured (${a0.ax.toFixed(2)}, ${a0.ay.toFixed(2)}), want (${ex}, ${ey})`);
    }
  }

  if (!a1) {
    causes.push('insufficient consecutive ticks to fit runtime gravity');
  } else {
    const [rx, ry] = input.expectRuntime;
    if (Math.abs(a1.ax - rx) > tol || Math.abs(a1.ay - ry) > tol) {
      causes.push(`runtime gravity not applied via setGravity: measured (${a1.ax.toFixed(2)}, ${a1.ay.toFixed(2)}), want (${rx}, ${ry})`);
    }
  }

  const s0 = a0 ? `(${a0.ax.toFixed(2)}, ${a0.ay.toFixed(2)})` : 'n/a';
  const s1 = a1 ? `(${a1.ax.toFixed(2)}, ${a1.ay.toFixed(2)})` : 'n/a';
  const detail = `initial g=${s0}, runtime g=${s1}`;
  return { ok: causes.length === 0, detail: causes.length === 0 ? detail : `${detail}; ${causes.join('; ')}` };
}

// ── End-to-End Check Runner ─────────────────────────────────────────────────

export interface CheckPhysicsOptions {
  requestedMode?: PreferredMode;
  advance?: () => Promise<void> | void;
  maxWaitMs?: number;
}

const DEFAULT_WAIT_MS = 3000;

function readEntityXy(views: SystemViews, id: number): [number, number] | null {
  for (let slot = 0; slot < views.entityCount; slot++) {
    if (views.entityIds[slot] === id) {
      return [views.transforms[slot * 16 + 12], views.transforms[slot * 16 + 13]];
    }
  }
  return null;
}

export async function checkPhysics(
  engine: Hyperion,
  reporter: TestReporter,
  entities: EntityHandle[],
  opts: CheckPhysicsOptions = {},
): Promise<void> {
  const requestedMode = opts.requestedMode ?? 'auto';
  const maxWaitMs = opts.maxWaitMs ?? DEFAULT_WAIT_MS;

  // ── 1. Physics build loaded ─────────────────────────────────────────────
  const bv = buildVerdict({
    features: engine.wasmFeatures,
    requestedMode,
    actualMode: engine.mode,
  });
  reporter.check(PHYSICS_CHECK_NAMES[0], bv.ok, bv.detail);
  if (!bv.ok) {
    for (let i = 1; i < PHYSICS_CHECK_NAMES.length; i++) {
      reporter.skip(PHYSICS_CHECK_NAMES[i], 'physics build not loaded');
    }
    return;
  }

  let postTickCount = 0;
  const countTickHook = () => { postTickCount++; };
  engine.addHook('postTick', countTickHook);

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

  const track = (h: EntityHandle, bucket: EntityHandle[]): EntityHandle => {
    bucket.push(h);
    entities.push(h);
    return h;
  };
  const destroyAll = (bucket: EntityHandle[]) => {
    for (const h of bucket) {
      if (h.alive) h.destroy();
    }
    bucket.length = 0;
  };

  // Observe entity:released events and latest SystemViews through public PluginContext.
  const releasedListeners = new Set<(id: number) => void>();
  let capturedDebugLines: Float32Array | null = null;
  let hasMainRenderer = false;
  const observerPluginName = 'physics-tab-observer';
  engine.unuse(observerPluginName);
  engine.use({
    name: observerPluginName,
    version: '1.0.0',
    install(ctx) {
      const onRelease = (id: unknown) => {
        if (typeof id === 'number') {
          for (const fn of releasedListeners) fn(id);
        }
      };
      ctx.events.on('entity:released', onRelease);

      const passName = 'physics-tab-debug-probe';
      if (ctx.rendering && ctx.gpu) {
        hasMainRenderer = true;
        const probePass: RenderPass = {
          name: passName,
          reads: [],
          writes: [],
          optional: false,
          setup() {},
          prepare(_device: GPUDevice, frame: FrameState) {
            capturedDebugLines = frame.physicsDebugLines ? new Float32Array(frame.physicsDebugLines) : null;
          },
          execute() {},
          resize() {},
          destroy() {},
        };
        ctx.rendering.addPass(probePass);
      }

      return () => {
        ctx.events.off('entity:released', onRelease);
        if (ctx.gpu) ctx.rendering?.removePass(passName);
      };
    },
  });

  const readDebugLineCount = (): number => {
    const arr = hasMainRenderer
      ? capturedDebugLines
      : (engine as unknown as { bridge?: { latestRenderState?: { physicsDebugLines?: Float32Array | null } | null } })
          .bridge?.latestRenderState?.physicsDebugLines;
    return arr ? Math.floor(arr.length / 8) : 0;
  };
  const readDebugLines = (): Float32Array | null => {
    const arr = hasMainRenderer
      ? capturedDebugLines
      : (engine as unknown as { bridge?: { latestRenderState?: { physicsDebugLines?: Float32Array | null } | null } })
          .bridge?.latestRenderState?.physicsDebugLines;
    return arr ? new Float32Array(arr) : null;
  };

  try {
    // ── 2. Sensor events ──────────────────────────────────────────────────
    {
      const scene: EntityHandle[] = [];
      let negCount = 0;
      let enterCount = 0;
      const exitRemoved: boolean[] = [];
      let colStart = 0;
      let colEnd = 0;

      fitView(engine, 0, 0, 12);
      const sensor = track(
        engine.spawn({ mode: '2d' }).position(0, 0).rigidBody('static').collider('box', { width: 4, height: 4, sensor: true }),
        scene,
      );
      const ball = track(
        engine.spawn({ mode: '2d' }).position(20, 0).rigidBody('dynamic').gravityScale(0).collider('circle', { radius: 0.5 }),
        scene,
      );
      const unsub = [
        engine.physics.onSensorEnter(sensor.id, () => { enterCount++; }),
        engine.physics.onSensorExit(sensor.id, (_other, removed) => { exitRemoved.push(removed); }),
        engine.physics.onCollisionStart((a, b, isSensor) => {
          if (isSensor && ((a === sensor.id && b === ball.id) || (b === sensor.id && a === ball.id))) colStart++;
        }),
        engine.physics.onCollisionEnd((a, b, isSensor) => {
          if (isSensor && ((a === sensor.id && b === ball.id) || (b === sensor.id && a === ball.id))) colEnd++;
        }),
      ];

      await waitTicks(3);
      negCount = enterCount + exitRemoved.length;

      for (let i = 0; i < 3; i++) {
        const beforeEnter = enterCount;
        ball.teleport(0, 0);
        await waitUntil(() => enterCount > beforeEnter, 20);
        const beforeExit = exitRemoved.length;
        ball.teleport(20, 0);
        await waitUntil(() => exitRemoved.length > beforeExit, 20);
      }

      const teleportEnterCount = enterCount;
      const teleportExitCount = exitRemoved.length;
      const teleportRemovedFlags = [...exitRemoved];

      // Destroy inside sensor
      const beforeDestroyEnter = enterCount;
      ball.teleport(0, 0);
      await waitUntil(() => enterCount > beforeDestroyEnter, 20);
      const beforeDestroyExit = exitRemoved.length;
      ball.destroy();
      await waitUntil(() => exitRemoved.length > beforeDestroyExit, 20);
      const destroyExitCount = exitRemoved.length - beforeDestroyExit;
      const destroyRemoved = destroyExitCount === 1 ? exitRemoved[exitRemoved.length - 1] : null;

      // Kinematic crossing fixed sensor (decision 4(i))
      let kinEnter = 0;
      let kinExit = 0;
      const kin = track(
        engine.spawn({ mode: '2d' }).position(-10, 0).rigidBody('kinematic').collider('circle', { radius: 0.5 }),
        scene,
      );
      unsub.push(
        engine.physics.onSensorEnter(sensor.id, (o) => { if (o === kin.id) kinEnter++; }),
        engine.physics.onSensorExit(sensor.id, (o) => { if (o === kin.id) kinExit++; }),
      );
      await waitTicks(2);
      kin.position(0, 0);
      await waitUntil(() => kinEnter >= 1, 20);
      kin.position(-10, 0);
      await waitUntil(() => kinExit >= 1, 20);

      for (const u of unsub) u();
      destroyAll(scene);
      await waitTicks(3);

      const v = sensorVerdict({
        negativeEvents: negCount,
        teleportEnterCount,
        teleportExitCount,
        teleportRemovedFlags,
        destroyExitCount,
        destroyRemoved,
        collisionStartCount: colStart,
        collisionEndCount: colEnd,
        kinematicEnterCount: kinEnter,
        kinematicExitCount: kinExit,
      });
      reporter.check(PHYSICS_CHECK_NAMES[1], v.ok, v.detail);
    }

    // ── 3. Sensor exit before id release ──────────────────────────────────
    {
      const scene: EntityHandle[] = [];
      const log: string[] = [];
      let destroyExitOtherId: number | null = null;
      let destroyExitRemoved: boolean | null = null;
      let coin1ExitRemoved: boolean | null = null;
      let coin2Id = -1;
      let coin2TouchedBeforeMove = false;

      const sensor = track(
        engine.spawn({ mode: '2d' }).position(0, 0).rigidBody('static').collider('box', { width: 4, height: 4, sensor: true }),
        scene,
      );
      const target = track(
        engine.spawn({ mode: '2d' }).position(0, 0).rigidBody('dynamic').gravityScale(0).collider('circle', { radius: 0.5 }),
        scene,
      );
      let targetEntered = false;
      let coin1Entered = false;
      let coin1Id = -1;

      const relHandler = (id: number) => {
        log.push(`released:${id}`);
      };
      releasedListeners.add(relHandler);
      const unsub = [
        engine.physics.onSensorEnter(sensor.id, (other) => {
          if (other === target.id) targetEntered = true;
          if (other === coin1Id) coin1Entered = true;
          if (other === coin2Id) coin2TouchedBeforeMove = true;
        }),
        engine.physics.onSensorExit(sensor.id, (other, removed) => {
          if (other === target.id) {
            destroyExitOtherId = other;
            destroyExitRemoved = removed;
          }
          if (other === coin1Id) {
            coin1ExitRemoved = removed;
          }
          if (other === coin2Id) coin2TouchedBeforeMove = true;
          log.push(`exit:${other}:${removed}`);
        }),
      ];

      await waitUntil(() => targetEntered, 20);
      target.destroy();
      await waitUntil(() => destroyExitOtherId !== null, 20);

      // Pickup-and-respawn in ONE JS turn
      const coin1 = track(
        engine.spawn({ mode: '2d' }).position(0, 0).rigidBody('dynamic').gravityScale(0).collider('circle', { radius: 0.5 }),
        scene,
      );
      coin1Id = coin1.id;
      await waitUntil(() => coin1Entered, 20);

      coin1.destroy();
      const coin2 = track(
        engine.spawn({ mode: '2d' }).position(30, 0).rigidBody('dynamic').gravityScale(0).collider('circle', { radius: 0.5 }),
        scene,
      );
      coin2Id = coin2.id;

      await waitUntil(() => log.includes(`exit:${coin1Id}:true`) && log.includes(`released:${coin1Id}`), 40);
      await waitTicks(2);

      releasedListeners.delete(relHandler);
      for (const u of unsub) u();
      destroyAll(scene);
      await waitTicks(3);

      const v = releaseOrderVerdict({
        destroyTargetId: target.id,
        destroyExitOtherId,
        destroyExitRemoved,
        coin1Id,
        coin2Id,
        coin1ExitRemoved,
        coin2TouchedBeforeMove,
        log,
      });
      reporter.check(PHYSICS_CHECK_NAMES[2], v.ok, v.detail);
    }

    // ── 4. Contact force ──────────────────────────────────────────────────
    {
      const scene: EntityHandle[] = [];
      const activeEvents: Array<{ force: number; dirX: number; dirY: number }> = [];
      let recordingActive = false;
      let afterTeleportCount = 0;
      let countingAfterTeleport = false;
      let negCount = 0;

      const floor = track(
        engine.spawn({ mode: '2d' }).position(0, -2).rigidBody('static').collider('box', { width: 20, height: 1 }),
        scene,
      );
      const box = track(
        engine.spawn({ mode: '2d' }).position(0, 5).rigidBody('dynamic').gravityScale(0)
          .collider('box', { width: 1, height: 1 }).colliderEvents(true, true),
        scene,
      );
      const unsub = engine.physics.onContactForce((a, b, force, dirX, dirY) => {
        if ((a !== box.id && b !== box.id) || (a !== floor.id && b !== floor.id)) return;
        if (countingAfterTeleport) afterTeleportCount++;
        else if (recordingActive) activeEvents.push({ force, dirX, dirY });
        else negCount++;
      });

      await waitTicks(3);
      recordingActive = true;
      box.teleport(0, -1.0);
      await waitTicks(1);
      box.applyForce(0, -50);
      await waitUntil(() => activeEvents.length > 0, 30);

      box.teleport(0, 5);
      await waitTicks(3);
      countingAfterTeleport = true;
      await waitTicks(4);

      unsub();
      destroyAll(scene);
      await waitTicks(3);

      const v = contactForceVerdict({ negativeCount: negCount, activeEvents, afterTeleportCount });
      reporter.check(PHYSICS_CHECK_NAMES[3], v.ok, v.detail);
    }

    // ── 5. Raycast ────────────────────────────────────────────────────────
    {
      const scene: EntityHandle[] = [];
      const selfBody = track(
        engine.spawn({ mode: '2d' }).position(0, 0).rigidBody('static').collider('box', { width: 1, height: 1 }),
        scene,
      );
      track(
        engine.spawn({ mode: '2d' }).position(0, 4).rigidBody('static').collider('box', { width: 2, height: 2, sensor: true }),
        scene,
      );
      const wall = track(
        engine.spawn({ mode: '2d' }).position(0, 10).rigidBody('static').collider('box', { width: 2, height: 2 }),
        scene,
      );
      await waitTicks(2);

      let excludedHit: RaycastHit | null = null;
      let missHit: RaycastHit | null = null;
      let queryError: string | null = null;
      try {
        excludedHit = await engine.physics.raycast(0, 0, 0, 1, 100, { exclude: selfBody.id });
        missHit = await engine.physics.raycast(50, 50, 1, 0, 10);
      } catch (err) {
        queryError = err instanceof Error ? err.message : String(err);
      }

      destroyAll(scene);
      await waitTicks(3);

      const v = queryError
        ? { ok: false, detail: `query rejected: ${queryError}` }
        : raycastVerdict({ excludedHit, missHit, wallId: wall.id, expectedToi: 9 });
      reporter.check(PHYSICS_CHECK_NAMES[4], v.ok, v.detail);
    }

    // ── 6. Region queries ─────────────────────────────────────────────────
    {
      const scene: EntityHandle[] = [];
      const bodyA = track(
        engine.spawn({ mode: '2d' }).position(0, 0).rigidBody('static')
          .collider('box', { width: 1, height: 1, groups: { membership: 0x0001, filter: 0x0001 } }),
        scene,
      );
      const bodyB = track(
        engine.spawn({ mode: '2d' }).position(2, 0).rigidBody('static')
          .collider('box', { width: 1, height: 1, groups: { membership: 0x0002, filter: 0x0002 } }),
        scene,
      );
      const sensorS = track(
        engine.spawn({ mode: '2d' }).position(1, 0).rigidBody('static')
          .collider('box', { width: 1, height: 1, sensor: true }),
        scene,
      );
      await waitTicks(2);

      let v: Verdict;
      try {
        const defaultAabb = await engine.physics.queryAABB(-1, -1, 3, 1);
        const includeSensorsAabb = await engine.physics.queryAABB(-1, -1, 3, 1, { includeSensors: true });
        const excludeAabb = await engine.physics.queryAABB(-1, -1, 3, 1, { exclude: bodyA.id });
        const groupsAabb = await engine.physics.queryAABB(-1, -1, 3, 1, {
          groups: { membership: 0x0002, filter: 0x0002 },
        });
        const circleHit = await engine.physics.queryCircle(2, 0, 0.4);
        const emptyCircle = await engine.physics.queryCircle(100, 100, 1);
        bodyA.teleport(50, 0);
        await waitTicks(2);
        const movedAabb = await engine.physics.queryAABB(-1, -1, 3, 1);
        v = regionQueryVerdict({
          defaultAabb,
          includeSensorsAabb,
          excludeAabb,
          groupsAabb,
          circleHit,
          emptyCircle,
          movedAabb,
          idA: bodyA.id,
          idB: bodyB.id,
          idS: sensorS.id,
        });
      } catch (err) {
        v = { ok: false, detail: `query rejected: ${err instanceof Error ? err.message : String(err)}` };
      }

      destroyAll(scene);
      await waitTicks(3);
      reporter.check(PHYSICS_CHECK_NAMES[5], v.ok, v.detail);
    }

    // ── 7. Character controller ───────────────────────────────────────────
    {
      const scene: EntityHandle[] = [];
      track(
        engine.spawn({ mode: '2d' }).position(0, -2.0).rigidBody('static').collider('box', { width: 20, height: 2 }),
        scene,
      );
      track(
        engine.spawn({ mode: '2d' }).position(101.5, 0).rigidBody('static').collider('box', { width: 1, height: 20 }),
        scene,
      );
      const cAir = track(
        engine.spawn({ mode: '2d' }).position(-30, 5).rigidBody('kinematic').collider('circle', { radius: 0.5 })
          .characterController().characterUp(0, 1),
        scene,
      );
      const cFloor = track(
        engine.spawn({ mode: '2d' }).position(0, 0).rigidBody('kinematic').collider('circle', { radius: 0.5 })
          .characterController().characterUp(0, 1),
        scene,
      );
      const cWall = track(
        engine.spawn({ mode: '2d' }).position(100.0, 0).rigidBody('kinematic').collider('circle', { radius: 0.5 })
          .characterController().characterUp(0, 1),
        scene,
      );
      const plain = track(
        engine.spawn({ mode: '2d' }).position(20, 0).rigidBody('static').collider('circle', { radius: 0.5 }),
        scene,
      );
      await waitTicks(2);

      cAir.moveCharacter(0, 0);
      cFloor.moveCharacter(0, -0.6);
      cWall.moveCharacter(1.0, -1.0);
      await waitTicks(2);
      cWall.moveCharacter(1.0, -1.0);
      await waitTicks(2);

      const v = characterVerdict({
        air: { grounded: engine.physics.isGrounded(cAir.id), sliding: engine.physics.isSlidingDownSlope(cAir.id) },
        floor: { grounded: engine.physics.isGrounded(cFloor.id), sliding: engine.physics.isSlidingDownSlope(cFloor.id) },
        wall: { grounded: engine.physics.isGrounded(cWall.id), sliding: engine.physics.isSlidingDownSlope(cWall.id) },
        plain: { grounded: engine.physics.isGrounded(plain.id), sliding: engine.physics.isSlidingDownSlope(plain.id) },
      });

      destroyAll(scene);
      await waitTicks(3);
      reporter.check(PHYSICS_CHECK_NAMES[6], v.ok, v.detail);
    }

    // ── 8. Empty world ────────────────────────────────────────────────────
    {
      const scene: EntityHandle[] = [];
      const orderLog: string[] = [];
      const s = track(
        engine.spawn({ mode: '2d' }).position(0, 0).rigidBody('static').collider('box', { width: 4, height: 4, sensor: true }),
        scene,
      );
      const b = track(
        engine.spawn({ mode: '2d' }).position(0, 0).rigidBody('dynamic').gravityScale(0).collider('circle', { radius: 0.5 }),
        scene,
      );
      let enterCount = 0;
      const rel = (id: number) => { if (id === s.id || id === b.id) orderLog.push(`rel:${id}`); };
      releasedListeners.add(rel);
      const u1 = engine.physics.onSensorEnter(s.id, () => { enterCount++; });
      const u2 = engine.physics.onSensorExit(s.id, () => { orderLog.push('exit'); });
      await waitUntil(() => enterCount >= 1, 20);

      destroyAll(scene);
      await waitUntil(() => orderLog.includes('exit') && orderLog.includes(`rel:${s.id}`) && orderLog.includes(`rel:${b.id}`), 40);
      const exitIdx = orderLog.indexOf('exit');
      const relIdx = Math.min(orderLog.indexOf(`rel:${s.id}`), orderLog.indexOf(`rel:${b.id}`));
      const remaining = await engine.physics.queryAABB(-100, -100, 100, 100, { includeSensors: true });
      await waitTicks(2);

      releasedListeners.delete(rel);
      u1();
      u2();

      const v = emptyWorldVerdict({
        enterCount,
        exitBeforeRelease: exitIdx >= 0 && relIdx >= 0 && exitIdx < relIdx,
        remainingCount: remaining.length,
        finalEntityCount: engine.stats.entityCount,
      });
      reporter.check(PHYSICS_CHECK_NAMES[7], v.ok, v.detail);
    }

    // ── 9. Physics debug lines ────────────────────────────────────────────
    if (!engine.wasmFeatures.physicsDebug) {
      reporter.skip(PHYSICS_CHECK_NAMES[8], 'requires physics-debug WASM variant (build:wasm:physics:dev)');
    } else {
      const scene: EntityHandle[] = [];
      engine.debug?.setPhysicsDebugRender(false);
      track(
        engine.spawn({ mode: '2d' }).position(0, 0).rigidBody('static').collider('box', { width: 4, height: 2 }),
        scene,
      );
      await waitTicks(2);
      const offBeforeCount = readDebugLineCount();

      engine.debug?.setPhysicsDebugRender(true);
      await waitUntil(() => readDebugLineCount() > 0, 20);
      const onLines = readDebugLines();

      engine.debug?.setPhysicsDebugRender(false);
      await waitUntil(() => readDebugLineCount() === 0, 20);
      const offAfterCount = readDebugLineCount();

      destroyAll(scene);
      await waitTicks(3);

      const v = debugLinesVerdict({
        offBeforeCount,
        onLines,
        expectedBounds: { minX: -2, maxX: 2, minY: -1, maxY: 1 },
        offAfterCount,
      });
      reporter.check(PHYSICS_CHECK_NAMES[8], v.ok, v.detail);
    }

    // ── 10. Gravity and units ─────────────────────────────────────────────
    {
      const scene: EntityHandle[] = [];
      const dt = 1 / 60;
      const samplesBefore: GravitySample[] = [];
      const samplesAfter: GravitySample[] = [];
      // Finite-difference 2nd derivative requires exact fixed-tick poses (alpha=1)
      // rather than interpolated sub-tick renders across live display refresh rates.
      const hadInterpolation = typeof engine.interpolation === 'boolean';
      const prevInterp = hadInterpolation ? engine.interpolation : false;
      if (hadInterpolation && prevInterp) {
        engine.interpolation = false;
      }

      const mover = track(
        engine.spawn({ mode: '2d' }).position(0, 0).rigidBody('dynamic').gravityScale(1).collider('circle', { radius: 0.5 }),
        scene,
      );

      let collecting: GravitySample[] | null = null;
      const sampleHook = (_dt: number, views?: SystemViews) => {
        if (!collecting || !views) return;
        const pos = readEntityXy(views, mover.id);
        if (!pos) return;
        const t = engine.stats.tickCount;
        if (collecting.length === 0 || collecting[collecting.length - 1].tickCount !== t) {
          collecting.push({ tickCount: t, x: pos[0], y: pos[1] });
        }
      };
      engine.addHook('postTick', sampleHook);

      try {
        await waitTicks(2);
        collecting = samplesBefore;
        await waitUntil(() => samplesBefore.length >= 10, 40);
        collecting = null;

        mover.teleport(0, 0);
        engine.physics.setGravity(8, 0);
        await waitTicks(3);
        collecting = samplesAfter;
        await waitUntil(() => samplesAfter.length >= 10, 40);
      } finally {
        collecting = null;
        engine.removeHook('postTick', sampleHook);
        engine.physics.setGravity(0, -20);
        if (hadInterpolation) {
          engine.interpolation = prevInterp;
        }
        destroyAll(scene);
        await waitTicks(3);
      }

      const v = gravityVerdict({
        dt,
        samplesBefore: samplesBefore.slice(2),
        samplesAfter: samplesAfter.slice(2),
        expectInitial: [0, -20],
        expectRuntime: [8, 0],
      });
      reporter.check(PHYSICS_CHECK_NAMES[9], v.ok, v.detail);
    }
  } finally {
    engine.cam.position(0, 0, 0);
    engine.cam.zoom(1);
    engine.removeHook('postTick', countTickHook);
    engine.unuse(observerPluginName);
  }
}

const sectionEntities: EntityHandle[] = [];

const section: DemoSection = {
  name: 'physics',
  label: 'Physics',

  async setup(engine: Hyperion, reporter: TestReporter) {
    const modeArg: PreferredMode = harnessMode(typeof location !== 'undefined' ? location.search : '');
    await checkPhysics(engine, reporter, sectionEntities, { requestedMode: modeArg });
    if (engine.wasmFeatures.physics2d && engine.wasmFeatures.physicsBackend !== 'lite') {
      await checkC6Physics(engine, reporter, sectionEntities);
    }
  },

  teardown(engine: Hyperion) {
    engine.cam.position(0, 0, 0);
    engine.cam.zoom(1);
    for (const h of sectionEntities) {
      if (h.alive) h.destroy();
    }
    sectionEntities.length = 0;
  },
};

export default section;
