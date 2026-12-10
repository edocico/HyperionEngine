import { describe, it, expect, vi } from 'vitest';
import {
  PhysicsAPI,
  drainCollisionEvents,
  drainContactForceEvents,
} from './physics-api';
import { EMPTY_PHYSICS_FRAME, type PhysicsFrame } from './physics-wire';

function makeCollisionBuffer(
  rows: ReadonlyArray<readonly [entityA: number, entityB: number, type: number, isSensor: number, removed?: number]>,
): ArrayBuffer {
  const buf = new ArrayBuffer(rows.length * 12);
  const dv = new DataView(buf);
  rows.forEach(([a, b, type, sensor, removed = 0], i) => {
    const off = i * 12;
    dv.setUint32(off, a, true);
    dv.setUint32(off + 4, b, true);
    dv.setUint8(off + 8, type);
    dv.setUint8(off + 9, sensor);
    dv.setUint8(off + 10, removed);
  });
  return buf;
}

function makeForceBuffer(
  rows: ReadonlyArray<readonly [entityA: number, entityB: number, mag: number, dx: number, dy: number]>,
): ArrayBuffer {
  const buf = new ArrayBuffer(rows.length * 20);
  const dv = new DataView(buf);
  rows.forEach(([a, b, mag, dx, dy], i) => {
    const off = i * 20;
    dv.setUint32(off, a, true);
    dv.setUint32(off + 4, b, true);
    dv.setFloat32(off + 8, mag, true);
    dv.setFloat32(off + 12, dx, true);
    dv.setFloat32(off + 16, dy, true);
  });
  return buf;
}

function makeFrame(opts: {
  collisions?: ArrayBuffer;
  contactForces?: ArrayBuffer;
  characters?: readonly [number, number][];
}): PhysicsFrame {
  const charArr = new Uint32Array((opts.characters?.length ?? 0) * 2);
  opts.characters?.forEach(([id, bits], i) => {
    charArr[i * 2] = id;
    charArr[i * 2 + 1] = bits;
  });
  return {
    collisions: opts.collisions ?? new ArrayBuffer(0),
    contactForces: opts.contactForces ?? new ArrayBuffer(0),
    characters: charArr.buffer,
  };
}

describe('drainCollisionEvents', () => {
  it('returns empty for count 0', () => {
    const buf = new ArrayBuffer(0);
    expect(drainCollisionEvents(buf, 0, 0)).toEqual([]);
  });

  it('parses 12-byte events correctly', () => {
    const buf = makeCollisionBuffer([
      [10, 20, 0, 0],
      [30, 40, 1, 1],
    ]);

    const events = drainCollisionEvents(buf, 0, 2);
    expect(events).toHaveLength(2);
    expect(events[0]).toEqual({ entityA: 10, entityB: 20, started: true, isSensor: false, removed: false });
    expect(events[1]).toEqual({ entityA: 30, entityB: 40, started: false, isSensor: true, removed: false });
  });

  it('reads byte 10 as removed: any non-zero value, byte 11 ignored', () => {
    const buf = new ArrayBuffer(36); // 3 events
    const dv = new DataView(buf);
    const rows = [
      [1, 2, 1, 0, 1, 0],
      [3, 4, 1, 1, 0, 0xff],
      [5, 6, 1, 1, 2, 0],
    ];
    rows.forEach(([a, b, type, sensor, removed, pad], i) => {
      const off = i * 12;
      dv.setUint32(off, a, true);
      dv.setUint32(off + 4, b, true);
      dv.setUint8(off + 8, type);
      dv.setUint8(off + 9, sensor);
      dv.setUint8(off + 10, removed);
      dv.setUint8(off + 11, pad);
    });

    expect(drainCollisionEvents(buf, 0, 3)).toEqual([
      { entityA: 1, entityB: 2, started: false, isSensor: false, removed: true },
      { entityA: 3, entityB: 4, started: false, isSensor: true, removed: false },
      { entityA: 5, entityB: 6, started: false, isSensor: true, removed: true },
    ]);
  });
});

describe('drainContactForceEvents', () => {
  it('parses 20-byte events correctly', () => {
    const buf = makeForceBuffer([[5, 6, 123.5, 0.707, -0.707]]);

    const events = drainContactForceEvents(buf, 0, 1);
    expect(events).toHaveLength(1);
    expect(events[0].entityA).toBe(5);
    expect(events[0].entityB).toBe(6);
    expect(events[0].totalForceMagnitude).toBeCloseTo(123.5);
    expect(events[0].directionX).toBeCloseTo(0.707);
    expect(events[0].directionY).toBeCloseTo(-0.707);
  });
});

describe('PhysicsAPI', () => {
  it('queries return Promises that reject with build and physics: \'2d\' hint when physics is absent', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const api = new PhysicsAPI();
      api._initPort({ hasPhysics: false, build: 'core' });

      await expect(api.raycast(0, 0, 1, 0, 100)).rejects.toThrow(/core.*physics: '2d'/);
      await expect(api.queryAABB(0, 0, 10, 10)).rejects.toThrow(/core.*physics: '2d'/);
      await expect(api.queryCircle(0, 0, 10)).rejects.toThrow(/core.*physics: '2d'/);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('queries delegate through port with options when physics is loaded', async () => {
    const query = vi.fn(async (req: any) => {
      if (req.type === 'raycast') {
        return { ok: true as const, type: 'raycast' as const, hit: { entityId: 9, toi: 2.5, normalX: -1, normalY: 0 } };
      }
      if (req.type === 'aabb') {
        return { ok: true as const, type: 'aabb' as const, entities: [3, 4] };
      }
      return { ok: true as const, type: 'circle' as const, entities: [8] };
    });
    const api = new PhysicsAPI();
    api._initPort({ hasPhysics: true, build: 'physics', query });

    const opts = { includeSensors: true, groups: { membership: 1, filter: 2 }, exclude: 99 };
    await expect(api.raycast(1, 2, 0, -1, 50, opts)).resolves.toEqual({
      entityId: 9,
      toi: 2.5,
      normalX: -1,
      normalY: 0,
    });
    await expect(api.queryAABB(-1, -1, 5, 5, opts)).resolves.toEqual([3, 4]);
    await expect(api.queryCircle(2, 3, 10, opts)).resolves.toEqual([8]);

    expect(query).toHaveBeenNthCalledWith(1, {
      type: 'raycast', ox: 1, oy: 2, dx: 0, dy: -1, maxToi: 50, options: opts,
    });
    expect(query).toHaveBeenNthCalledWith(2, {
      type: 'aabb', minX: -1, minY: -1, maxX: 5, maxY: 5, options: opts,
    });
    expect(query).toHaveBeenNthCalledWith(3, {
      type: 'circle', cx: 2, cy: 3, radius: 10, options: opts,
    });
  });

  it('query rejections never throw synchronously even if port query returns error or throws', async () => {
    const api = new PhysicsAPI();
    api._initPort({
      hasPhysics: true,
      build: 'physics',
      query: async () => ({ ok: false, error: 'query failed in worker' }),
    });
    const p1 = api.raycast(0, 0, 1, 0, 10);
    await expect(p1).rejects.toThrow(/query failed in worker/);

    api._initPort({
      hasPhysics: true,
      build: 'physics',
      query: () => { throw new Error('sync boom'); },
    });
    let p2: Promise<number[]>;
    expect(() => { p2 = api.queryAABB(0, 0, 1, 1); }).not.toThrow();
    await expect(p2!).rejects.toThrow(/sync boom/);
  });

  it('onCollisionStart fires callback on _dispatchFrames', () => {
    const api = new PhysicsAPI();
    api._initPort({ hasPhysics: true, build: 'physics' });
    const cb = vi.fn();
    api.onCollisionStart(cb);

    api._dispatchFrames([makeFrame({ collisions: makeCollisionBuffer([[1, 2, 0, 0]]) })]);
    expect(cb).toHaveBeenCalledWith(1, 2, false, false);
  });

  it('onCollisionEnd fires callback on _dispatchFrames', () => {
    const api = new PhysicsAPI();
    api._initPort({ hasPhysics: true, build: 'physics' });
    const cb = vi.fn();
    api.onCollisionEnd(cb);

    api._dispatchFrames([makeFrame({ collisions: makeCollisionBuffer([[3, 4, 1, 0]]) })]);
    expect(cb).toHaveBeenCalledWith(3, 4, false, false);
  });

  it('passes removed last to the end and sensor-exit callbacks', () => {
    const api = new PhysicsAPI();
    api._initPort({ hasPhysics: true, build: 'physics' });
    const end = vi.fn();
    const exit7 = vi.fn();
    const exit9 = vi.fn();
    api.onCollisionEnd(end);
    api.onSensorExit(7, exit7);
    api.onSensorExit(9, exit9);

    const collisions = makeCollisionBuffer([
      [3, 4, 1, 0, 1],
      [7, 9, 1, 1, 1],
      [7, 8, 1, 1, 0],
    ]);

    api._dispatchFrames([makeFrame({ collisions })]);
    expect(end.mock.calls).toEqual([[3, 4, false, true], [7, 9, true, true], [7, 8, true, false]]);
    expect(exit7.mock.calls).toEqual([[9, true], [8, false]]);
    expect(exit9.mock.calls).toEqual([[7, true]]);
  });

  it('onContactForce fires callback with direction', () => {
    const api = new PhysicsAPI();
    api._initPort({ hasPhysics: true, build: 'physics' });
    const cb = vi.fn();
    api.onContactForce(cb);

    api._dispatchFrames([makeFrame({ contactForces: makeForceBuffer([[7, 8, 50.0, 1.0, 0.0]]) })]);
    expect(cb).toHaveBeenCalledWith(7, 8, 50.0, 1.0, 0.0);
  });

  it('unsubscribe removes callback', () => {
    const api = new PhysicsAPI();
    api._initPort({ hasPhysics: true, build: 'physics' });
    const cb = vi.fn();
    const unsub = api.onCollisionStart(cb);
    unsub();

    api._dispatchFrames([makeFrame({ collisions: makeCollisionBuffer([[1, 2, 0, 0]]) })]);
    expect(cb).not.toHaveBeenCalled();
  });

  it('onSensorEnter filters by entity ID and supports bidirectional lookup', () => {
    const api = new PhysicsAPI();
    api._initPort({ hasPhysics: true, build: 'physics' });
    const cb1 = vi.fn();
    const cb5 = vi.fn();
    api.onSensorEnter(1, cb1);
    api.onSensorEnter(5, cb5);

    api._dispatchFrames([makeFrame({ collisions: makeCollisionBuffer([[1, 5, 0, 1]]) })]);
    expect(cb1).toHaveBeenCalledWith(5, false);
    expect(cb5).toHaveBeenCalledWith(1, false);
  });

  it('a throwing callback does not stop the others and logs console.error once per streak without removal', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const api = new PhysicsAPI();
      api._initPort({ hasPhysics: true, build: 'physics' });
      let shouldThrow = true;
      const flaky = vi.fn(() => {
        if (shouldThrow) throw new Error('cb boom');
      });
      const second = vi.fn();
      const endCb = vi.fn();
      const forceCb = vi.fn();
      api.onCollisionStart(flaky);
      api.onCollisionStart(second);
      api.onCollisionEnd(endCb);
      api.onContactForce(forceCb);

      const frame = makeFrame({
        collisions: makeCollisionBuffer([[1, 2, 0, 0], [3, 4, 1, 0]]),
        contactForces: makeForceBuffer([[5, 6, 10, 0, 1]]),
      });

      // Frame 1: first throw of streak -> logs once, second/end/force still fire.
      api._dispatchFrames([frame]);
      expect(flaky).toHaveBeenCalledTimes(1);
      expect(second).toHaveBeenCalledTimes(1);
      expect(endCb).toHaveBeenCalledTimes(1);
      expect(forceCb).toHaveBeenCalledTimes(1);
      expect(errSpy).toHaveBeenCalledTimes(1);

      // Frame 2: second consecutive throw in the same streak -> no extra log, still retained.
      api._dispatchFrames([frame]);
      expect(flaky).toHaveBeenCalledTimes(2);
      expect(second).toHaveBeenCalledTimes(2);
      expect(errSpy).toHaveBeenCalledTimes(1);

      // Frame 3: succeeds -> streak resets.
      shouldThrow = false;
      api._dispatchFrames([frame]);
      expect(flaky).toHaveBeenCalledTimes(3);
      expect(errSpy).toHaveBeenCalledTimes(1);

      // Frame 4: throws again -> new streak logs once more.
      shouldThrow = true;
      api._dispatchFrames([frame]);
      expect(flaky).toHaveBeenCalledTimes(4);
      expect(errSpy).toHaveBeenCalledTimes(2);
    } finally {
      errSpy.mockRestore();
    }
  });

  it('destroy() inside a callback stops subsequent callbacks and remaining frames', () => {
    const api = new PhysicsAPI();
    api._initPort({ hasPhysics: true, build: 'physics' });
    const afterInSameEvent = vi.fn();
    const inSecondFrame = vi.fn();
    api.onCollisionStart(() => {
      api.destroy();
    });
    api.onCollisionStart(afterInSameEvent);
    api.onCollisionEnd(inSecondFrame);

    api._dispatchFrames([
      makeFrame({ collisions: makeCollisionBuffer([[1, 2, 0, 0]]) }),
      makeFrame({ collisions: makeCollisionBuffer([[3, 4, 1, 0]]) }),
    ]);

    expect(afterInSameEvent).not.toHaveBeenCalled();
    expect(inSecondFrame).not.toHaveBeenCalled();
  });

  it('dispatches cleanly from copied frame buffers even when a real WebAssembly.Memory grows inside a callback', () => {
    const mem = new WebAssembly.Memory({ initial: 1 });
    const dv = new DataView(mem.buffer);
    dv.setUint32(0, 42, true);
    dv.setUint32(4, 43, true);
    dv.setUint8(8, 0);
    dv.setUint8(9, 0);
    dv.setUint32(12, 44, true);
    dv.setUint32(16, 45, true);
    dv.setUint8(20, 0);
    dv.setUint8(21, 0);

    // Frame holds an isolated .slice() copy, simulating capturePhysicsFrame output.
    const copiedCollisions = mem.buffer.slice(0, 24);
    const api = new PhysicsAPI();
    api._initPort({ hasPhysics: true, build: 'physics' });

    const seen: number[] = [];
    api.onCollisionStart((a) => {
      seen.push(a);
      if (a === 42) {
        mem.grow(1); // Detaches mem.buffer; copied frame must stay intact.
      }
    });

    api._dispatchFrames([makeFrame({ collisions: copiedCollisions })]);
    expect(seen).toEqual([42, 44]);
  });

  it('updates character controller states before callbacks run in each frame and resets on empty frame', () => {
    const api = new PhysicsAPI();
    api._initPort({ hasPhysics: true, build: 'physics' });

    let groundedInCb = false;
    let slidingInCb = false;
    api.onCollisionStart(() => {
      groundedInCb = api.isGrounded(10);
      slidingInCb = api.isSlidingDownSlope(20);
    });

    const frame = makeFrame({
      collisions: makeCollisionBuffer([[10, 20, 0, 0]]),
      characters: [
        [5, 1],
        [10, 1],
        [20, 2],
        [30, 3],
      ],
    });
    api._dispatchFrames([frame]);

    expect(groundedInCb).toBe(true);
    expect(slidingInCb).toBe(true);
    expect(api.isGrounded(5)).toBe(true);
    expect(api.isSlidingDownSlope(5)).toBe(false);
    expect(api.isGrounded(30)).toBe(true);
    expect(api.isSlidingDownSlope(30)).toBe(true);
    expect(api.isGrounded(999)).toBe(false);

    api._dispatchFrames([EMPTY_PHYSICS_FRAME]);
    expect(api.isGrounded(10)).toBe(false);
    expect(api.isSlidingDownSlope(20)).toBe(false);
  });

  it('isGrounded, isSlidingDownSlope, callbacks and enableEvents warn only once when physics is absent', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const api = new PhysicsAPI();
      api._initPort({ hasPhysics: false, build: 'core' });

      expect(api.isGrounded(1)).toBe(false);
      expect(api.isSlidingDownSlope(1)).toBe(false);
      api.onCollisionStart(vi.fn());
      api.enableEvents(1, true, true);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toMatch(/core.*physics: '2d'/);
    } finally {
      warn.mockRestore();
    }
  });

  it('destroy clears all callbacks and producer', () => {
    const api = new PhysicsAPI();
    api._initPort({ hasPhysics: true, build: 'physics' });
    const cb = vi.fn();
    api.onCollisionStart(cb);
    api.onCollisionEnd(cb);
    api.onContactForce(cb as any);
    api.onSensorEnter(1, cb);
    api.onSensorExit(1, cb);

    const mockProducer = { removeJoint: vi.fn() };
    api._initProducer(mockProducer as any);
    api.destroy();

    api._dispatchFrames([makeFrame({ collisions: makeCollisionBuffer([[1, 2, 0, 1]]) })]);
    expect(cb).not.toHaveBeenCalled();

    const joint = { __brand: 'JointHandle' as const, _jointId: 1, _entityA: 1 };
    api.removeJoint(joint);
    expect(mockProducer.removeJoint).not.toHaveBeenCalled();
  });

  it('joint convenience methods delegate to producer and no-op without producer', () => {
    const api = new PhysicsAPI();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const joint = { __brand: 'JointHandle' as const, _jointId: 7, _entityA: 10 };
      expect(() => api.removeJoint(joint)).not.toThrow();
      expect(() => api.setJointMotor(joint, 0, 0)).not.toThrow();

      const mockProducer = {
        removeJoint: vi.fn(),
        setJointMotor: vi.fn(),
        setJointLimits: vi.fn(),
        setSpringParams: vi.fn(),
        setJointAnchorA: vi.fn(),
        setJointAnchorB: vi.fn(),
      };
      api._initPort({ hasPhysics: true, build: 'physics' });
      api._initProducer(mockProducer as any);

      api.removeJoint(joint);
      expect(mockProducer.removeJoint).toHaveBeenCalledWith(joint);

      api.setJointMotor(joint, 3.14, 100);
      expect(mockProducer.setJointMotor).toHaveBeenCalledWith(joint, 3.14, 100);

      api.setJointLimits(joint, -1, 1);
      expect(mockProducer.setJointLimits).toHaveBeenCalledWith(joint, -1, 1);

      api.setSpringParams(joint, 200, 10);
      expect(mockProducer.setSpringParams).toHaveBeenCalledWith(joint, 200, 10);

      api.setJointAnchorA(joint, 5, 6);
      expect(mockProducer.setJointAnchorA).toHaveBeenCalledWith(joint, 5, 6);

      api.setJointAnchorB(joint, 7, 8);
      expect(mockProducer.setJointAnchorB).toHaveBeenCalledWith(joint, 7, 8);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('PhysicsAPI entity forgetting', () => {
  it('_forgetEntity drops the sensor callbacks registered for that id', () => {
    const api = new PhysicsAPI();
    api._initPort({ hasPhysics: true, build: 'physics' });
    const enter = vi.fn();
    const exit = vi.fn();
    api.onSensorEnter(7, enter);
    api.onSensorExit(7, exit);
    api._forgetEntity(7);

    api._dispatchFrames([
      makeFrame({
        collisions: makeCollisionBuffer([
          [7, 9, 0, 1],
          [7, 9, 1, 1],
        ]),
      }),
    ]);
    expect(enter).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  it('setGravity delegates (x, y) to the producer and is safe when detached', () => {
    const api = new PhysicsAPI();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(() => api.setGravity(0, -9.81)).not.toThrow();

      const setGravity = vi.fn();
      api._initPort({ hasPhysics: true, build: 'physics' });
      api._initProducer({ setGravity } as any);
      api.setGravity(1.5, -20);
      expect(setGravity).toHaveBeenCalledExactlyOnceWith(1.5, -20);
    } finally {
      warn.mockRestore();
    }
  });
});
