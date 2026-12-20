import { describe, expect, it } from 'vitest';
import { CameraController } from './index';

function createMockCamera(width = 10, height = 6) {
  return {
    x: 0,
    y: 0,
    z: 0,
    zoomLevel: 1,
    width,
    height,
    rotation: 0,
    position(x: number, y: number, z = this.z) {
      this.x = x; this.y = y; this.z = z;
    },
    zoom(level: number) {
      this.zoomLevel = level;
    },
    setRotation(rad: number) {
      this.rotation = rad;
    },
  };
}

describe('CameraController', () => {
  it('follows target with frame-rate-independent exponential damping', () => {
    const camA = createMockCamera();
    const ctrlA = new CameraController(camA, { dampingX: 8, dampingY: 8 });
    ctrlA.setTarget(10, 5);
    ctrlA.update(1 / 30);

    const camB = createMockCamera();
    const ctrlB = new CameraController(camB, { dampingX: 8, dampingY: 8 });
    ctrlB.setTarget(10, 5);
    ctrlB.update(1 / 60);
    ctrlB.update(1 / 60);

    expect(camA.x).toBeCloseTo(camB.x, 5);
    expect(camA.y).toBeCloseTo(camB.y, 5);
  });

  it('respects deadzone rect before scrolling', () => {
    const cam = createMockCamera();
    const ctrl = new CameraController(cam, {
      dampingX: 100,
      dampingY: 100,
      deadzone: { width: 4, height: 2 },
    });
    ctrl.setTarget(1.5, 0.8);
    ctrl.update(0.1);
    expect(cam.x).toBeCloseTo(0, 5);
    expect(cam.y).toBeCloseTo(0, 5);

    // Move outside deadzone (+3.0 exceeds halfWidth 2.0 by 1.0)
    ctrl.setTarget(3.0, 0.8);
    ctrl.update(0.5);
    expect(cam.x).toBeCloseTo(1.0, 3);
    expect(cam.y).toBeCloseTo(0, 5);
  });

  it('clamps to zoom-aware world bounds and centers when viewport exceeds bounds', () => {
    const cam = createMockCamera(10, 6);
    const ctrl = new CameraController(cam, {
      bounds: { minX: 0, maxX: 20, minY: 0, maxY: 12 },
    });
    ctrl.setTarget(0, 0);
    ctrl.snapToTarget();
    expect(cam.x).toBeCloseTo(5, 5);
    expect(cam.y).toBeCloseTo(3, 5);

    // When zoomed out so visible width (25) > bounds width (20), centers at x=10
    cam.width = 25;
    cam.height = 16;
    ctrl.snapToTarget();
    expect(cam.x).toBeCloseTo(10, 5);
    expect(cam.y).toBeCloseTo(6, 5);
  });

  it('applies quadratic trauma^2 screen shake and decays cleanly back to base rotation', () => {
    const cam = createMockCamera();
    const ctrl = new CameraController(cam, {
      shakeMaxOffsetX: 1.0,
      shakeMaxOffsetY: 1.0,
      shakeMaxAngle: 0.1,
      traumaDecay: 1.0,
    });
    ctrl.setTarget(0, 0);
    ctrl.snapToTarget();

    // Zero trauma = zero offset
    ctrl.update(1 / 60);
    expect(cam.x).toBe(0);
    expect(cam.y).toBe(0);
    expect(cam.rotation).toBe(0);

    // Compare peak offset amplitude ratio for trauma 0.5 vs 1.0 (quadratic -> ~0.25x)
    ctrl.setTrauma(1.0);
    let maxMagFull = 0;
    for (let i = 0; i < 20; i++) {
      ctrl.setTrauma(1.0);
      ctrl.update(1 / 60);
      maxMagFull = Math.max(maxMagFull, Math.hypot(cam.x, cam.y));
    }
    let maxMagHalf = 0;
    for (let i = 0; i < 20; i++) {
      ctrl.setTrauma(0.5);
      ctrl.update(1 / 60);
      maxMagHalf = Math.max(maxMagHalf, Math.hypot(cam.x, cam.y));
    }
    expect(maxMagFull).toBeGreaterThan(0.1);
    expect(maxMagHalf).toBeLessThan(maxMagFull * 0.45);

    // Full decay returns camera cleanly to 0
    ctrl.update(2.0);
    expect(ctrl.trauma).toBe(0);
    expect(cam.x).toBeCloseTo(0, 5);
    expect(cam.y).toBeCloseTo(0, 5);
    expect(cam.rotation).toBeCloseTo(0, 5);
  });
});
