import { describe, it, expect, vi } from 'vitest';
import { WorkerSupervisor } from './supervisor';
import { HEARTBEAT_W1_OFFSET, HEARTBEAT_W2_OFFSET, OVERFLOW_COUNTER_OFFSET } from './ring-buffer';

function createMockSAB(): SharedArrayBuffer {
  return new SharedArrayBuffer(1024);
}

describe('WorkerSupervisor', () => {
  it('should detect heartbeat timeout after 3 missed checks', () => {
    const sab = createMockSAB();
    const onTimeout = vi.fn();
    const supervisor = new WorkerSupervisor(sab, { onTimeout, checkIntervalMs: 10 });

    // Heartbeat never incremented → should fire after 3 checks
    supervisor.check(); // miss 1
    supervisor.check(); // miss 2
    supervisor.check(); // miss 3 → timeout
    expect(onTimeout).toHaveBeenCalledTimes(1);
  });

  it('should reset miss count when heartbeat advances', () => {
    const sab = createMockSAB();
    const header = new Int32Array(sab);
    const onTimeout = vi.fn();
    const supervisor = new WorkerSupervisor(sab, { onTimeout, checkIntervalMs: 10 });

    supervisor.check(); // miss 1
    Atomics.add(header, HEARTBEAT_W1_OFFSET, 1); // Worker increments heartbeat
    supervisor.check(); // heartbeat advanced → reset
    supervisor.check(); // miss 1 again
    supervisor.check(); // miss 2
    expect(onTimeout).not.toHaveBeenCalled(); // only 2 misses, need 3
  });

  it('should read overflow counter', () => {
    const sab = createMockSAB();
    const header = new Int32Array(sab);
    Atomics.store(header, OVERFLOW_COUNTER_OFFSET, 42); // overflow counter
    const supervisor = new WorkerSupervisor(sab, {});
    expect(supervisor.overflowCount).toBe(42);
  });

  it('calls onEscalate after maxMissed beats with custom threshold', () => {
    const sab = createMockSAB();
    const onEscalate = vi.fn();
    const supervisor = new WorkerSupervisor(sab, {
      maxMissedBeats: 2,
      onTimeout: onEscalate,
    });

    // Simulate 2 missed beats without heartbeat increment
    supervisor.check();
    supervisor.check();

    expect(onEscalate).toHaveBeenCalledWith(1);
  });

  it('should stop checking after timeout until reset', () => {
    const sab = createMockSAB();
    const onTimeout = vi.fn();
    const supervisor = new WorkerSupervisor(sab, { onTimeout });

    supervisor.check(); // miss 1
    supervisor.check(); // miss 2
    supervisor.check(); // miss 3 → timeout fires
    expect(onTimeout).toHaveBeenCalledTimes(1);

    supervisor.check(); // should be no-op (timedOut = true)
    supervisor.check();
    supervisor.check();
    expect(onTimeout).toHaveBeenCalledTimes(1); // still 1, not 2

    supervisor.reset();
    supervisor.check(); // miss 1
    supervisor.check(); // miss 2
    supervisor.check(); // miss 3 → timeout fires again
    expect(onTimeout).toHaveBeenCalledTimes(2);
  });

  it('monitors Render Worker (W2) heartbeat only after enableRenderWorkerMonitoring()', () => {
    const sab = createMockSAB();
    const header = new Int32Array(sab);
    const onTimeout = vi.fn();
    const supervisor = new WorkerSupervisor(sab, { onTimeout, maxMissedBeats: 2 });

    // Before render worker is ready, slow GPU startup must NOT time out W2
    Atomics.add(header, HEARTBEAT_W1_OFFSET, 1);
    supervisor.check();
    Atomics.add(header, HEARTBEAT_W1_OFFSET, 1);
    supervisor.check();
    expect(onTimeout).not.toHaveBeenCalled();

    // Once enabled, advancing W2 avoids timeout; stalling fires onTimeout(2)
    supervisor.enableRenderWorkerMonitoring();
    Atomics.add(header, HEARTBEAT_W1_OFFSET, 1);
    Atomics.add(header, HEARTBEAT_W2_OFFSET, 1);
    supervisor.check();
    expect(onTimeout).not.toHaveBeenCalled();

    Atomics.add(header, HEARTBEAT_W1_OFFSET, 1);
    supervisor.check(); // W2 miss 1
    Atomics.add(header, HEARTBEAT_W1_OFFSET, 1);
    supervisor.check(); // W2 miss 2 -> timeout(2)
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(onTimeout).toHaveBeenCalledWith(2);
  });

  it('skips timeout and resets misses when w1Expected or w2Expected is false (R2)', () => {
    const sab = createMockSAB();
    const header = new Int32Array(sab);
    const onTimeout = vi.fn();
    const supervisor = new WorkerSupervisor(sab, { onTimeout, maxMissedBeats: 2 });
    supervisor.enableRenderWorkerMonitoring();

    // 1 miss on both, then both marked unexpected (idle / hidden tab) -> counters reset
    supervisor.check();
    supervisor.check({ w1Expected: false, w2Expected: false });
    supervisor.check({ w1Expected: false, w2Expected: false });
    expect(onTimeout).not.toHaveBeenCalled();

    // Re-enabling expectations requires full maxMissedBeats (2), not 1
    supervisor.check({ w1Expected: true, w2Expected: false });
    expect(onTimeout).not.toHaveBeenCalled();
    Atomics.add(header, HEARTBEAT_W1_OFFSET, 1);
    supervisor.check({ w1Expected: true, w2Expected: true }); // miss 1 for W2 only
    expect(onTimeout).not.toHaveBeenCalled();
    Atomics.add(header, HEARTBEAT_W1_OFFSET, 1);
    supervisor.check({ w1Expected: true, w2Expected: true }); // miss 2 for W2
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(onTimeout).toHaveBeenCalledWith(2);
  });
});
