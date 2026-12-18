import { describe, it, expect } from 'vitest';
import { CameraAPI } from './camera-api';
import { Camera } from './camera';

describe('CameraAPI', () => {
  it('wraps Camera.setPosition', () => {
    const cam = new Camera();
    const api = new CameraAPI(cam);
    api.position(10, 20);
    const vp = cam.viewProjection;
    expect(vp).toBeTruthy();
  });

  it('zoom adjusts orthographic width/height', () => {
    const cam = new Camera();
    const api = new CameraAPI(cam);
    api.setOrthographic(800, 600);
    api.zoom(2.0);
    expect(api.zoomLevel).toBe(2.0);
  });

  it('zoom clamps to positive values', () => {
    const cam = new Camera();
    const api = new CameraAPI(cam);
    api.setOrthographic(800, 600);
    api.zoom(0);
    expect(api.zoomLevel).toBe(0.01);
    api.zoom(-5);
    expect(api.zoomLevel).toBe(0.01);
  });

  it('zoom preserves custom near and far planes in viewProjection', () => {
    const cam = new Camera();
    const api = new CameraAPI(cam);
    api.setOrthographic(800, 600, -50, 50);
    api.zoom(2);

    const vp = api.viewProjection;
    // Column-major orthographic: vp[10] = -1 / (far - near), vp[14] = -near / (far - near)
    expect(vp[0]).toBeCloseTo(2 / (800 / 2), 6);
    expect(vp[5]).toBeCloseTo(2 / (600 / 2), 6);
    expect(vp[10]).toBeCloseTo(-1 / 100, 6);
    expect(vp[14]).toBeCloseTo(50 / 100, 6);
  });

  it('exposes z, width, height, rotation, projectionMode, fov getters and rotate/setRotation (C4.4)', () => {
    const cam = new Camera();
    const api = new CameraAPI(cam, () => [800, 600]);
    api.setOrthographic(800, 600);
    api.position(10, 20, 5);
    api.zoom(2);
    api.setRotation(0.25);
    api.rotate(0.5);

    expect(api.x).toBe(10);
    expect(api.y).toBe(20);
    expect(api.z).toBe(5);
    expect(api.width).toBe(400);
    expect(api.height).toBe(300);
    expect(api.rotation).toBeCloseTo(0.75, 6);
    expect(api.projectionMode).toBe('orthographic');
  });

  it('zoomAtPoint keeps the world point under cursor pinned across zoom and uses default viewport size (C4.4)', () => {
    const cam = new Camera();
    const api = new CameraAPI(cam, () => [800, 600]);
    api.setOrthographic(800, 600);
    api.position(0, 0);

    const worldBefore = api.screenToWorld(600, 150);
    api.zoomAtPoint(2.5, 600, 150);
    const worldAfter = api.screenToWorld(600, 150);

    expect(api.zoomLevel).toBe(2.5);
    expect(worldAfter[0]).toBeCloseTo(worldBefore[0], 3);
    expect(worldAfter[1]).toBeCloseTo(worldBefore[1], 3);

    const backScreen = api.worldToScreen(worldAfter[0], worldAfter[1]);
    expect(backScreen[0]).toBeCloseTo(600, 2);
    expect(backScreen[1]).toBeCloseTo(150, 2);
  });

  it('supports perspective 2.5D mode, zoom FOV scaling, and updateAspect (C4.4)', () => {
    const cam = new Camera();
    const api = new CameraAPI(cam, () => [800, 600]);
    api.setPerspective(Math.PI / 3, 800 / 600, 0.1, 500);
    api.position(0, 0, 10);
    expect(api.projectionMode).toBe('perspective');
    expect(api.fov).toBeCloseTo(Math.PI / 3, 6);
    expect(api.aspect).toBeCloseTo(800 / 600, 6);

    const proj0Before = api.viewProjection[0];
    api.updateAspect(1600, 600);
    expect(api.aspect).toBeCloseTo(1600 / 600, 6);
    expect(api.viewProjection[0]).not.toBeCloseTo(proj0Before, 3);

    const vp5Before = api.viewProjection[5];
    api.zoom(2);
    expect(api.viewProjection[5]).toBeGreaterThan(vp5Before);
  });
});
