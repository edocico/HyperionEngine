import { Hyperion } from 'hyperion-engine';
import type { ActiveDemoController } from './canvas-demo';

export type AdaptiveTier = 'ULTRA' | 'HIGH' | 'BALANCED' | 'ECO';

const TIER_COHORTS: Record<AdaptiveTier, number> = {
  ULTRA: 8192,
  HIGH: 4096,
  BALANCED: 2048,
  ECO: 1024,
};

export interface SwarmDemoAPI {
  setTargetCount(count: number): void;
  getState(): {
    mode: string;
    transport: string;
    entityCount: number;
    targetCount: number;
    spawnedCount: number;
    overflowCount: number;
    tier: AdaptiveTier;
    predatorCount: number;
  };
}

export async function startSwarmDemo(
  canvas: HTMLCanvasElement,
  onStatus?: (msg: string) => void,
): Promise<ActiveDemoController & { api: SwarmDemoAPI }> {
  const MAX_BOIDS = 100_000;
  const PREDATOR_COUNT = 8;
  const SPAWN_BATCH = 5_000;
  const ARENA_HALF_W = 48;
  const ARENA_HALF_H = 27;

  const engine = await Hyperion.create({
    canvas,
    preferredMode: 'auto',
    renderMode: 'continuous',
    maxEntities: MAX_BOIDS,
    commandBufferSize: 4 * 1024 * 1024,
    backpressure: 'retry-queue',
  });

  engine.setClearColor(0.018, 0.028, 0.068, 1);
  engine.enablePostProcessing({ fxaa: false, tonemapping: 'none' });
  engine.cam.setOrthographic(ARENA_HALF_W * 2, ARENA_HALF_H * 2, -10, 100);
  engine.cam.position(0, 0, 0);

  // Zero-allocation SoA backing arrays for boid flocking
  const px = new Float32Array(MAX_BOIDS);
  const py = new Float32Array(MAX_BOIDS);
  const vx = new Float32Array(MAX_BOIDS);
  const vy = new Float32Array(MAX_BOIDS);
  const ids = new Int32Array(MAX_BOIDS);
  ids.fill(-1);

  const predIds = new Int32Array(PREDATOR_COUNT);
  const predX = new Float32Array(PREDATOR_COUNT);
  const predY = new Float32Array(PREDATOR_COUNT);
  const predVx = new Float32Array(PREDATOR_COUNT);
  const predVy = new Float32Array(PREDATOR_COUNT);

  for (let i = 0; i < PREDATOR_COUNT; i++) {
    const id = engine.raw.spawn({ mode: '2d' });
    const a = (i / PREDATOR_COUNT) * Math.PI * 2;
    predX[i] = Math.cos(a) * 18;
    predY[i] = Math.sin(a) * 11;
    predVx[i] = -Math.sin(a) * 9;
    predVy[i] = Math.cos(a) * 9;
    predIds[i] = id;
    engine.raw.setPosition(id, predX[i], predY[i]);
    engine.raw.setVelocity(id, predVx[i], predVy[i]);
    engine.raw.setScale(id, 1.15, 1.15);
    engine.raw.setDepth(id, 0.5);
    engine.raw.setTint(id, 1.0, 0.25, 0.45, 1.0);
    engine.raw.setReceivesLight(id, false);
  }

  let targetCount = MAX_BOIDS - PREDATOR_COUNT;
  let spawnedCount = 0;
  let cursor = 0;
  let cohesionWeight = 0.9;
  let predatorScale = 1.2;
  let pointerWorldX = 0;
  let pointerWorldY = 0;
  let pointerActive = false;
  let tier: AdaptiveTier = 'ULTRA';
  let emaFrameMs = 16.6;

  // Spatial-hash grid (zero per-frame alloc)
  const GRID_COLS = 24;
  const GRID_ROWS = 14;
  const CELL_COUNT = GRID_COLS * GRID_ROWS;
  const sumVx = new Float32Array(CELL_COUNT);
  const sumVy = new Float32Array(CELL_COUNT);
  const sumX = new Float32Array(CELL_COUNT);
  const sumY = new Float32Array(CELL_COUNT);
  const counts = new Int32Array(CELL_COUNT);

  const onPointerMove = (e: PointerEvent) => {
    const r = canvas.getBoundingClientRect();
    const w = engine.cam.screenToWorld(e.clientX - r.left, e.clientY - r.top, Math.max(1, r.width), Math.max(1, r.height));
    pointerWorldX = w[0];
    pointerWorldY = w[1];
    pointerActive = true;
  };
  const onPointerLeave = () => { pointerActive = false; };
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerleave', onPointerLeave);

  const spawnBatch = (limit: number) => {
    const toSpawn = Math.min(limit, targetCount - spawnedCount);
    for (let k = 0; k < toSpawn; k++) {
      const i = spawnedCount++;
      const angle = i * 2.3999632;
      const r = 3 + Math.sqrt(i / MAX_BOIDS) * 34;
      const x = Math.cos(angle) * r;
      const y = Math.sin(angle) * r * 0.6;
      const va = angle + Math.PI * 0.5;
      const speed = 7 + (i % 7) * 0.7;
      const ivx = Math.cos(va) * speed;
      const ivy = Math.sin(va) * speed;
      px[i] = x; py[i] = y; vx[i] = ivx; vy[i] = ivy;

      const id = engine.raw.spawn({ mode: '2d' });
      ids[i] = id;
      engine.raw.setPosition(id, x, y);
      engine.raw.setVelocity(id, ivx, ivy);
      engine.raw.setScale(id, 0.24, 0.24);
      engine.raw.setDepth(id, -0.5);
      // Vibrant cyan -> electric blue -> violet gradient
      const t = (i % 256) / 255;
      engine.raw.setTint(id, 0.12 + t * 0.58, 0.78 - t * 0.35, 1.0, 1.0);
      engine.raw.setReceivesLight(id, false);
    }
  };

  // Seed initial wave immediately so frame 1 is alive
  spawnBatch(SPAWN_BATCH);

  const setTargetCount = (raw: number) => {
    const next = Math.max(1000, Math.min(MAX_BOIDS - PREDATOR_COUNT, Math.floor(raw)));
    targetCount = next;
    while (spawnedCount > targetCount) {
      const i = --spawnedCount;
      if (ids[i] >= 0) {
        engine.raw.despawn(ids[i]);
        ids[i] = -1;
      }
    }
    cursor = cursor % Math.max(1, spawnedCount);
    onStatus?.(`Target swarm size: ${(next + PREDATOR_COUNT).toLocaleString()}`);
  };

  engine.addHook('preTick', (dt) => {
    // 1. Progressive non-blocking spawn (zero ring overflow)
    if (spawnedCount < targetCount) {
      spawnBatch(SPAWN_BATCH);
    }

    // 2. Adaptive quality controller driven by rolling EMA frame time
    const frameMs = Math.max(1, (engine.stats.frameTimeAvg || dt) * 1000);
    emaFrameMs = emaFrameMs * 0.9 + frameMs * 0.1;
    if (emaFrameMs > 28) tier = 'ECO';
    else if (emaFrameMs > 21) tier = 'BALANCED';
    else if (emaFrameMs > 17.5) tier = 'HIGH';
    else tier = 'ULTRA';

    // 3. Move apex predators in flowing Lissajous orbits
    const t = performance.now() * 0.001 * predatorScale;
    for (let p = 0; p < PREDATOR_COUNT; p++) {
      const ph = (p / PREDATOR_COUNT) * Math.PI * 2;
      const nx = Math.cos(t * 0.65 + ph) * 32;
      const ny = Math.sin(t * 0.95 + ph * 1.7) * 18;
      predVx[p] = (nx - predX[p]) / Math.max(dt, 0.016);
      predVy[p] = (ny - predY[p]) / Math.max(dt, 0.016);
      predX[p] = nx;
      predY[p] = ny;
      engine.raw.setVelocity(predIds[p], predVx[p], predVy[p]);
      engine.raw.setPosition(predIds[p], nx, ny);
    }

    if (spawnedCount === 0) return;

    // 4. Advance local shadow positions and populate coarse spatial hash
    sumVx.fill(0); sumVy.fill(0); sumX.fill(0); sumY.fill(0); counts.fill(0);
    const invW = GRID_COLS / (ARENA_HALF_W * 2);
    const invH = GRID_ROWS / (ARENA_HALF_H * 2);

    const cohort = Math.min(spawnedCount, TIER_COHORTS[tier]);
    for (let k = 0; k < cohort; k++) {
      const i = (cursor + k) % spawnedCount;
      const x = px[i] + vx[i] * dt * 8;
      const y = py[i] + vy[i] * dt * 8;
      const cx = Math.max(0, Math.min(GRID_COLS - 1, Math.floor((x + ARENA_HALF_W) * invW)));
      const cy = Math.max(0, Math.min(GRID_ROWS - 1, Math.floor((y + ARENA_HALF_H) * invH)));
      const cell = cy * GRID_COLS + cx;
      sumX[cell] += x;
      sumY[cell] += y;
      sumVx[cell] += vx[i];
      sumVy[cell] += vy[i];
      counts[cell] += 1;
    }

    // 5. Update rotating cohort velocities (WASM velocity_system integrates all 100K at 60Hz!)
    for (let k = 0; k < cohort; k++) {
      const i = (cursor + k) % spawnedCount;
      let x = px[i] + vx[i] * dt * 6;
      let y = py[i] + vy[i] * dt * 6;
      let cvx = vx[i];
      let cvy = vy[i];

      const cx = Math.max(0, Math.min(GRID_COLS - 1, Math.floor((x + ARENA_HALF_W) * invW)));
      const cy = Math.max(0, Math.min(GRID_ROWS - 1, Math.floor((y + ARENA_HALF_H) * invH)));
      const cell = cy * GRID_COLS + cx;
      const cnt = counts[cell];
      if (cnt > 1) {
        const avgVx = sumVx[cell] / cnt;
        const avgVy = sumVy[cell] / cnt;
        const avgX = sumX[cell] / cnt;
        const avgY = sumY[cell] / cnt;
        cvx += (avgVx - cvx) * 0.08 + (avgX - x) * 0.03 * cohesionWeight;
        cvy += (avgVy - cvy) * 0.08 + (avgY - y) * 0.03 * cohesionWeight;
      }

      // Predator evasion
      for (let p = 0; p < PREDATOR_COUNT; p++) {
        const dx = x - predX[p];
        const dy = y - predY[p];
        const d2 = dx * dx + dy * dy;
        if (d2 < 36 && d2 > 0.01) {
          const push = (1.6 * predatorScale) / d2;
          cvx += dx * push;
          cvy += dy * push;
        }
      }

      // Interactive pointer attractor
      if (pointerActive) {
        const dx = pointerWorldX - x;
        const dy = pointerWorldY - y;
        const d2 = dx * dx + dy * dy + 2;
        cvx += (dx / d2) * 14;
        cvy += (dy / d2) * 14;
      }

      // Soft arena wrap/containment
      if (x > ARENA_HALF_W - 2) { cvx -= 2.2; x = Math.min(x, ARENA_HALF_W); }
      else if (x < -ARENA_HALF_W + 2) { cvx += 2.2; x = Math.max(x, -ARENA_HALF_W); }
      if (y > ARENA_HALF_H - 2) { cvy -= 2.2; y = Math.min(y, ARENA_HALF_H); }
      else if (y < -ARENA_HALF_H + 2) { cvy += 2.2; y = Math.max(y, -ARENA_HALF_H); }

      const sp = Math.hypot(cvx, cvy);
      const maxSp = 15;
      const minSp = 4;
      if (sp > maxSp) {
        const s = maxSp / sp;
        cvx *= s; cvy *= s;
      } else if (sp < minSp && sp > 1e-4) {
        const s = minSp / sp;
        cvx *= s; cvy *= s;
      }

      px[i] = x;
      py[i] = y;
      vx[i] = cvx;
      vy[i] = cvy;
      engine.raw.setVelocity(ids[i], cvx, cvy);
      if (Math.abs(x) > ARENA_HALF_W || Math.abs(y) > ARENA_HALF_H) {
        engine.raw.setPosition(ids[i], Math.max(-ARENA_HALF_W, Math.min(ARENA_HALF_W, x)), Math.max(-ARENA_HALF_H, Math.min(ARENA_HALF_H, y)));
      }
    }
    cursor = (cursor + cohort) % spawnedCount;
  });

  // Wire UI presets & sliders
  document.querySelectorAll<HTMLButtonElement>('.swarm-preset').forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll('.swarm-preset').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      const count = Number(btn.dataset.count || 100000);
      setTargetCount(count - PREDATOR_COUNT);
    };
  });
  const cohEl = document.getElementById('slider-cohesion') as HTMLInputElement | null;
  if (cohEl) cohEl.oninput = () => { cohesionWeight = Number(cohEl.value); };
  const predEl = document.getElementById('slider-predator') as HTMLInputElement | null;
  if (predEl) predEl.oninput = () => { predatorScale = Number(predEl.value); };

  const api: SwarmDemoAPI = {
    setTargetCount: (c) => setTargetCount(c - PREDATOR_COUNT),
    getState() {
      return {
        mode: engine.mode,
        transport: engine.transport,
        entityCount: engine.stats.entityCount,
        targetCount: targetCount + PREDATOR_COUNT,
        spawnedCount: spawnedCount + PREDATOR_COUNT,
        overflowCount: engine.stats.overflowCount,
        tier,
        predatorCount: PREDATOR_COUNT,
      };
    },
  };

  engine.start();

  return {
    engine,
    api,
    getExtraInfo: () => ({ ...api.getState() }),
    destroy() {
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerleave', onPointerLeave);
      engine.destroy();
    },
  };
}
