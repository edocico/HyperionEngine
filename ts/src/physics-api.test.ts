import { describe, it, expect, vi } from 'vitest';
import {
  PhysicsAPI,
  drainCollisionEvents,
  drainContactForceEvents,
} from './physics-api';

describe('drainCollisionEvents', () => {
  it('returns empty for count 0', () => {
    const buf = new ArrayBuffer(0);
    expect(drainCollisionEvents(buf, 0, 0)).toEqual([]);
  });

  it('parses 12-byte events correctly', () => {
    const buf = new ArrayBuffer(24); // 2 events
    const dv = new DataView(buf);
    // Event 0: entityA=10, entityB=20, event_type=0 (started), is_sensor=0
    dv.setUint32(0, 10, true);
    dv.setUint32(4, 20, true);
    dv.setUint8(8, 0);
    dv.setUint8(9, 0);
    // Event 1: entityA=30, entityB=40, event_type=1 (stopped), is_sensor=1
    dv.setUint32(12, 30, true);
    dv.setUint32(16, 40, true);
    dv.setUint8(20, 1);
    dv.setUint8(21, 1);

    const events = drainCollisionEvents(buf, 0, 2);
    expect(events).toHaveLength(2);
    expect(events[0]).toEqual({ entityA: 10, entityB: 20, started: true, isSensor: false, removed: false });
    expect(events[1]).toEqual({ entityA: 30, entityB: 40, started: false, isSensor: true, removed: false });
  });

  it('reads byte 10 as removed: any non-zero value, byte 11 ignored', () => {
    const buf = new ArrayBuffer(36); // 3 events
    const dv = new DataView(buf);
    // [entityA, entityB, event_type, is_sensor, removed (byte 10), _pad (byte 11)]
    const rows = [
      [1, 2, 1, 0, 1, 0], // a removal
      [3, 4, 1, 1, 0, 0xff], // a separation whose pad byte is set: ignored
      [5, 6, 1, 1, 2, 0], // a per-side bit a later record may carry: still a removal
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
    const buf = new ArrayBuffer(20);
    const dv = new DataView(buf);
    dv.setUint32(0, 5, true);
    dv.setUint32(4, 6, true);
    dv.setFloat32(8, 123.5, true);
    dv.setFloat32(12, 0.707, true);
    dv.setFloat32(16, -0.707, true);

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
  it('raycast returns null when no WASM', () => {
    const api = new PhysicsAPI();
    expect(api.raycast(0, 0, 1, 0, 100)).toBeNull();
  });

  it('queryAABB returns empty when no WASM', () => {
    const api = new PhysicsAPI();
    expect(api.queryAABB(0, 0, 10, 10)).toEqual([]);
  });

  it('queryCircle returns empty when no WASM', () => {
    const api = new PhysicsAPI();
    expect(api.queryCircle(0, 0, 10)).toEqual([]);
  });

  it('onCollisionStart fires callback on dispatch', () => {
    const api = new PhysicsAPI();
    const cb = vi.fn();
    api.onCollisionStart(cb);

    const buf = new ArrayBuffer(12);
    const dv = new DataView(buf);
    dv.setUint32(0, 1, true);
    dv.setUint32(4, 2, true);
    dv.setUint8(8, 0); // started
    dv.setUint8(9, 0); // not sensor

    (api as any)._wasm = {
      memory: { buffer: buf },
      engine_collision_events_count: () => 1,
      engine_collision_events_ptr: () => 0,
      engine_contact_force_events_count: () => 0,
      engine_contact_force_events_ptr: () => 0,
    };

    api._dispatch();
    expect(cb).toHaveBeenCalledWith(1, 2, false, false);
  });

  it('onCollisionEnd fires callback on dispatch', () => {
    const api = new PhysicsAPI();
    const cb = vi.fn();
    api.onCollisionEnd(cb);

    const buf = new ArrayBuffer(12);
    const dv = new DataView(buf);
    dv.setUint32(0, 3, true);
    dv.setUint32(4, 4, true);
    dv.setUint8(8, 1); // stopped
    dv.setUint8(9, 0);

    (api as any)._wasm = {
      memory: { buffer: buf },
      engine_collision_events_count: () => 1,
      engine_collision_events_ptr: () => 0,
      engine_contact_force_events_count: () => 0,
      engine_contact_force_events_ptr: () => 0,
    };

    api._dispatch();
    expect(cb).toHaveBeenCalledWith(3, 4, false, false);
  });

  it('passes removed last to the end and sensor-exit callbacks', () => {
    const api = new PhysicsAPI();
    const end = vi.fn();
    const exit7 = vi.fn();
    const exit9 = vi.fn();
    api.onCollisionEnd(end);
    api.onSensorExit(7, exit7);
    api.onSensorExit(9, exit9);

    const buf = new ArrayBuffer(36); // 3 stopped events
    const dv = new DataView(buf);
    // [entityA, entityB, is_sensor, removed]
    const rows = [
      [3, 4, 0, 1], // a contact whose collider left the simulation
      [7, 9, 1, 1], // a sensor pair whose collider left (a collected pickup)
      [7, 8, 1, 0], // a sensor pair that separated
    ];
    rows.forEach(([a, b, sensor, removed], i) => {
      const off = i * 12;
      dv.setUint32(off, a, true);
      dv.setUint32(off + 4, b, true);
      dv.setUint8(off + 8, 1); // stopped
      dv.setUint8(off + 9, sensor);
      dv.setUint8(off + 10, removed);
    });

    (api as any)._wasm = {
      memory: { buffer: buf },
      engine_collision_events_count: () => 3,
      engine_collision_events_ptr: () => 0,
      engine_contact_force_events_count: () => 0,
      engine_contact_force_events_ptr: () => 0,
    };

    api._dispatch();
    expect(end.mock.calls).toEqual([[3, 4, false, true], [7, 9, true, true], [7, 8, true, false]]);
    expect(exit7.mock.calls).toEqual([[9, true], [8, false]]);
    expect(exit9.mock.calls).toEqual([[7, true]]);
  });

  it('onContactForce fires callback with direction', () => {
    const api = new PhysicsAPI();
    const cb = vi.fn();
    api.onContactForce(cb);

    const buf = new ArrayBuffer(20);
    const dv = new DataView(buf);
    dv.setUint32(0, 7, true);
    dv.setUint32(4, 8, true);
    dv.setFloat32(8, 50.0, true);
    dv.setFloat32(12, 1.0, true);
    dv.setFloat32(16, 0.0, true);

    (api as any)._wasm = {
      memory: { buffer: buf },
      engine_collision_events_count: () => 0,
      engine_collision_events_ptr: () => 0,
      engine_contact_force_events_count: () => 1,
      engine_contact_force_events_ptr: () => 0,
    };

    api._dispatch();
    expect(cb).toHaveBeenCalledWith(7, 8, 50.0, 1.0, 0.0);
  });

  it('unsubscribe removes callback', () => {
    const api = new PhysicsAPI();
    const cb = vi.fn();
    const unsub = api.onCollisionStart(cb);
    unsub();

    const buf = new ArrayBuffer(12);
    const dv = new DataView(buf);
    dv.setUint32(0, 1, true);
    dv.setUint32(4, 2, true);
    dv.setUint8(8, 0);
    dv.setUint8(9, 0);

    (api as any)._wasm = {
      memory: { buffer: buf },
      engine_collision_events_count: () => 1,
      engine_collision_events_ptr: () => 0,
      engine_contact_force_events_count: () => 0,
      engine_contact_force_events_ptr: () => 0,
    };

    api._dispatch();
    expect(cb).not.toHaveBeenCalled();
  });

  it('onSensorEnter filters by entity ID', () => {
    const api = new PhysicsAPI();
    const cb = vi.fn();
    api.onSensorEnter(1, cb);

    const buf = new ArrayBuffer(12);
    const dv = new DataView(buf);
    dv.setUint32(0, 1, true);  // entityA = our sensor
    dv.setUint32(4, 5, true);  // entityB
    dv.setUint8(8, 0); // started
    dv.setUint8(9, 1); // sensor

    (api as any)._wasm = {
      memory: { buffer: buf },
      engine_collision_events_count: () => 1,
      engine_collision_events_ptr: () => 0,
      engine_contact_force_events_count: () => 0,
      engine_contact_force_events_ptr: () => 0,
    };

    api._dispatch();
    expect(cb).toHaveBeenCalledWith(5, false); // other entity, then removed
  });

  it('onSensorEnter bidirectional check', () => {
    const api = new PhysicsAPI();
    const cb = vi.fn();
    api.onSensorEnter(5, cb); // listening on entity 5

    const buf = new ArrayBuffer(12);
    const dv = new DataView(buf);
    dv.setUint32(0, 1, true);  // entityA
    dv.setUint32(4, 5, true);  // entityB = our sensor
    dv.setUint8(8, 0);
    dv.setUint8(9, 1);

    (api as any)._wasm = {
      memory: { buffer: buf },
      engine_collision_events_count: () => 1,
      engine_collision_events_ptr: () => 0,
      engine_contact_force_events_count: () => 0,
      engine_contact_force_events_ptr: () => 0,
    };

    api._dispatch();
    expect(cb).toHaveBeenCalledWith(1, false); // other entity, then removed
  });

  it('destroy clears all callbacks', () => {
    const api = new PhysicsAPI();
    const cb = vi.fn();
    api.onCollisionStart(cb);
    api.onCollisionEnd(cb);
    api.onContactForce(cb as any);
    api.onSensorEnter(1, cb);
    api.onSensorExit(1, cb);

    api.destroy();

    api._dispatch();
    expect(cb).not.toHaveBeenCalled();
  });

  it('joint convenience methods delegate to producer', () => {
    const api = new PhysicsAPI();
    const mockProducer = {
      removeJoint: vi.fn(),
      setJointMotor: vi.fn(),
      setJointLimits: vi.fn(),
      setSpringParams: vi.fn(),
      setJointAnchorA: vi.fn(),
      setJointAnchorB: vi.fn(),
    };
    api._initProducer(mockProducer as any);
    const joint = { __brand: 'JointHandle' as const, _jointId: 7, _entityA: 10 };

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
  });

  it('joint convenience methods no-op without producer', () => {
    const api = new PhysicsAPI();
    const joint = { __brand: 'JointHandle' as const, _jointId: 1, _entityA: 1 };
    // Should not throw
    expect(() => api.removeJoint(joint)).not.toThrow();
    expect(() => api.setJointMotor(joint, 0, 0)).not.toThrow();
  });

  it('isGrounded returns false when WASM not loaded', () => {
    const api = new PhysicsAPI();
    expect(api.isGrounded(1)).toBe(false);
  });

  it('isSlidingDownSlope returns false when WASM not loaded', () => {
    const api = new PhysicsAPI();
    expect(api.isSlidingDownSlope(1)).toBe(false);
  });

  it('destroy clears producer', () => {
    const api = new PhysicsAPI();
    const mockProducer = { removeJoint: vi.fn() };
    api._initProducer(mockProducer as any);
    api.destroy();
    const joint = { __brand: 'JointHandle' as const, _jointId: 1, _entityA: 1 };
    api.removeJoint(joint); // should no-op, not throw
    expect(mockProducer.removeJoint).not.toHaveBeenCalled();
  });

  it('dispatch survives WASM call in callback', () => {
    const api = new PhysicsAPI();

    let dispatchedEntityA = -1;
    api.onCollisionStart((a, _b, _sensor) => {
      dispatchedEntityA = a;
    });

    const buf = new ArrayBuffer(12);
    const dv = new DataView(buf);
    dv.setUint32(0, 42, true);
    dv.setUint32(4, 43, true);
    dv.setUint8(8, 0);
    dv.setUint8(9, 0);

    (api as any)._wasm = {
      memory: { buffer: buf },
      engine_collision_events_count: () => 1,
      engine_collision_events_ptr: () => 0,
      engine_contact_force_events_count: () => 0,
      engine_contact_force_events_ptr: () => 0,
    };

    api._dispatch();
    expect(dispatchedEntityA).toBe(42);
  });
});

describe('PhysicsAPI entity forgetting', () => {
  it('_forgetEntity drops the sensor callbacks registered for that id', () => {
    const api = new PhysicsAPI();
    const enter = vi.fn();
    const exit = vi.fn();
    api.onSensorEnter(7, enter);
    api.onSensorExit(7, exit);
    api._forgetEntity(7);

    const buf = new ArrayBuffer(24);
    const dv = new DataView(buf);
    for (const [at, type] of [[0, 0], [12, 1]] as const) {
      dv.setUint32(at, 7, true);
      dv.setUint32(at + 4, 9, true);
      dv.setUint8(at + 8, type);
      dv.setUint8(at + 9, 1); // sensor
    }
    (api as any)._wasm = {
      memory: { buffer: buf },
      engine_collision_events_count: () => 2,
      engine_collision_events_ptr: () => 0,
      engine_contact_force_events_count: () => 0,
      engine_contact_force_events_ptr: () => 0,
    };
    api._dispatch();
    expect(enter).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  it('setGravity delegates (x, y) to the producer and is safe when detached', () => {
    const api = new PhysicsAPI();
    expect(() => api.setGravity(0, -9.81)).not.toThrow();

    const setGravity = vi.fn();
    api._initProducer({ setGravity } as any);
    api.setGravity(1.5, -20);
    expect(setGravity).toHaveBeenCalledExactlyOnceWith(1.5, -20);
  });
});
