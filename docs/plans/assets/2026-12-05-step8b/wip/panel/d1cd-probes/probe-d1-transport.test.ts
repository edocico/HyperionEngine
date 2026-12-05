// Throwaway probe (step 8b panel, decision 1, correctness lens). Not for commit.
// Models the A/B event transports against the REAL EntityIdAllocator and
// TickSequencer: does the last Stopped naming a despawned id reach the
// callbacks before that id is released (and its sensor callbacks forgotten)?
import { describe, it, expect } from 'vitest';
import { EntityIdAllocator } from './entity-id-allocator';
import { TickSequencer } from './tick-sequencer';

type Strategy = 'fifo-sibling' | 'latest-wins' | 'separate-after' | 'fifo-after-advance' | 'inside-renderstate-modeA';

interface Trial { violations: number; lost: number; late: number }

function rng(seed: number) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}

/** One trial: ids 0 (sensor) and 1 overlap; the app frees 1 (and maybe 0) at frame fd. */
function trial(strategy: Strategy, seed: number, modeC: boolean): Trial {
  const r = rng(seed);
  const ids = new EntityIdAllocator(1); // ids 0..1: a released id is reused at once
  const ticks = new TickSequencer();
  const a = ids.allocate('handle'); // 0
  const b = ids.allocate('handle'); // 1
  expect([a, b]).toEqual([0, 1]);
  const FRAMES = 30;
  const fd = 2 + Math.floor(r() * 6);
  const both = r() < 0.5; // both entities despawned together: the world empties
  // Engine model: steps per update, tickCount after it.
  const steps: number[] = [0];
  const T: number[] = [0];
  for (let u = 1; u <= FRAMES; u++) { steps.push(r() < 0.5 ? 0 : 1 + Math.floor(r() * 2)); T.push(T[u - 1] + steps[u]); }
  let us = -1; // update emitting the Stopped
  for (let u = fd; u <= FRAMES; u++) if (steps[u] > 0) { us = u; break; }
  // FIFO arrivals of tick-done u (frame before whose RAF it is handled).
  const arrival: number[] = [0];
  for (let u = 1; u <= FRAMES; u++) {
    arrival.push(modeC ? u : Math.max(arrival[u - 1], u + 1 + Math.floor(r() * 3)));
  }
  // A payload posted right after tick-done u lands no later than tick-done u+1.
  const payloadArrival: number[] = [0];
  for (let u = 1; u <= FRAMES; u++) {
    const late = !modeC && r() < 0.3 ? 1 : 0;
    payloadArrival.push(Math.min(arrival[u] + late, u < FRAMES ? arrival[u + 1] : arrival[u] + late));
  }
  const worldEmpty = (u: number) => both && u >= fd;
  const payloadOf = (u: number) => (u === us ? ['stopped(0,1)'] : []);

  const queue: string[][] = [];
  let latest: string[] | null = null;
  let dispatched = false;
  let releasedAt: Record<number, number> = {};
  let late = 0;
  const deliver = (u: number) => {
    ticks.ack(u, T[u]);
    if (strategy === 'fifo-sibling' || strategy === 'fifo-after-advance') queue.push(payloadOf(u));
    else if (strategy === 'latest-wins') latest = payloadOf(u);
    else if (strategy === 'inside-renderstate-modeA') { if (!worldEmpty(u)) queue.push(payloadOf(u)); }
  };
  const deliverPayload = (u: number) => { if (strategy === 'separate-after') queue.push(payloadOf(u)); };
  const dispatch = (frame: number) => {
    const batches = strategy === 'latest-wins' ? (latest ? [latest] : []) : queue.splice(0);
    latest = null;
    for (const p of batches) if (p.length) {
      if (releasedAt[1] !== undefined || (both && releasedAt[0] !== undefined)) late++;
      dispatched = true;
    }
    void frame;
  };
  const advance = (frame: number) => {
    const p = ticks.processed;
    for (const id of ids.advance(p.seq, p.tickCount)) {
      releasedAt[id] = frame;
      if (!dispatched && us > 0) violationIds.push(id);
    }
  };
  const violationIds: number[] = [];
  for (let F = 1; F <= FRAMES; F++) {
    if (!modeC) {
      for (let u = 1; u <= FRAMES; u++) {
        if (arrival[u] === F) deliver(u);
        if (payloadArrival[u] === F) deliverPayload(u);
      }
    }
    // Hyperion.tick(F): the despawns are written in this tick's flush.
    if (F === fd) {
      ids.free(1); ids.written(1, ticks.nextSeq);
      if (both) { ids.free(0); ids.written(0, ticks.nextSeq); }
    }
    const seq = ticks.send();
    expect(seq).toBe(F);
    if (modeC) { deliver(F); deliverPayload(F); }
    if (strategy === 'fifo-after-advance') { advance(F); dispatch(F); }
    else { dispatch(F); advance(F); }
  }
  const lost = us > 0 && !dispatched ? 1 : 0;
  return { violations: violationIds.length, lost, late };
}

describe('probe: event transport vs the id quarantine', () => {
  const N = 4000;
  for (const modeC of [true, false]) {
    for (const s of ['fifo-sibling', 'latest-wins', 'separate-after', 'fifo-after-advance', 'inside-renderstate-modeA'] as Strategy[]) {
      it(`${modeC ? 'Mode C' : 'Mode A/B'} ${s}`, () => {
        let v = 0, lost = 0, late = 0, bad = 0;
        for (let i = 0; i < N; i++) { const t = trial(s, 1000 + i, modeC); v += t.violations; lost += t.lost; late += t.late; if (t.violations || t.lost || t.late) bad++; }
        console.log(`PROBE ${modeC ? 'C  ' : 'A/B'} ${s.padEnd(26)} bad-trials=${bad}/${N} ids-released-before-their-Stopped=${v} Stopped-lost=${lost} Stopped-fired-after-release=${late}`);
        if (s === 'fifo-sibling') expect(v + lost + late).toBe(0);
      });
    }
  }
});
