import { Camera, type ProjectionMode } from './camera';

export class CameraAPI {
  private readonly cam: Camera;
  private readonly getViewportSize?: () => readonly [number, number];
  private _zoom = 1.0;
  private _width = 0;
  private _height = 0;
  private _near = -1;
  private _far = 1000;
  private _customOrtho = false;
  private _projectionMode: ProjectionMode = 'orthographic';
  private _fov = Math.PI / 4;
  private _aspect = 1;
  private _lastX = 0;
  private _lastY = 0;
  private _lastZ = 0;
  private _rotation = 0;

  constructor(cam: Camera, getViewportSize?: () => readonly [number, number]) {
    this.cam = cam;
    this.getViewportSize = getViewportSize;
  }

  get zoomLevel(): number {
    return this._zoom;
  }

  get hasCustomOrtho(): boolean {
    return this._customOrtho;
  }

  get orthoHeight(): number {
    return this._height;
  }

  get near(): number {
    return this._near;
  }

  get far(): number {
    return this._far;
  }

  /** Visible world width after zoom (in orthographic mode, C4.4). */
  get width(): number {
    return this._width / this._zoom;
  }

  /** Visible world height after zoom (in orthographic mode, C4.4). */
  get height(): number {
    return this._height / this._zoom;
  }

  /** Current camera X position in world units. */
  get x(): number {
    return this._lastX;
  }

  /** Current camera Y position in world units. */
  get y(): number {
    return this._lastY;
  }

  /** Current camera Z position in world units (C4.4). */
  get z(): number {
    return this._lastZ;
  }

  /** Current camera Z rotation in radians (C4.4). */
  get rotation(): number {
    return this._rotation;
  }

  /** Active projection mode (`'orthographic'` | `'perspective'`, C4.4). */
  get projectionMode(): ProjectionMode {
    return this._projectionMode;
  }

  /** Base vertical field of view in radians when in perspective mode (C4.4). */
  get fov(): number {
    return this._fov;
  }

  /** Viewport aspect ratio (width / height) when in perspective mode (C4.4). */
  get aspect(): number {
    return this._aspect;
  }

  position(x: number, y: number, z = this._lastZ): void {
    this._lastX = x;
    this._lastY = y;
    this._lastZ = z;
    this.cam.setPosition(x, y, z);
  }

  /** Set absolute Z rotation in radians (C4.4). */
  setRotation(radians: number): void {
    this._rotation = Number.isFinite(radians) ? radians : 0;
    this.cam.setRotation(this._rotation);
  }

  /** Increment Z rotation by `deltaRadians` (C4.4). */
  rotate(deltaRadians: number): void {
    if (!Number.isFinite(deltaRadians)) return;
    this.setRotation(this._rotation + deltaRadians);
  }

  setOrthographic(width: number, height: number, near = -1, far = 1000): void {
    this._width = width;
    this._height = height;
    this._near = near;
    this._far = far;
    this._customOrtho = true;
    this._projectionMode = 'orthographic';
    this._aspect = height !== 0 ? width / height : 1;
    this.applyProjection();
  }

  /** Switch to a 2.5D perspective projection (C4.4). */
  setPerspective(fovYRad: number, aspect: number, near = 0.1, far = 1000): void {
    this._fov = Math.max(1e-3, Math.min(Math.PI - 1e-3, fovYRad));
    this._aspect = Number.isFinite(aspect) && aspect > 0 ? aspect : 1;
    this._near = near;
    this._far = far;
    this._projectionMode = 'perspective';
    this.applyProjection();
  }

  /** Update perspective aspect ratio after canvas resize (C4.4). */
  updateAspect(width: number, height: number): void {
    if (height <= 0 || width <= 0) return;
    this._aspect = width / height;
    if (this._projectionMode === 'perspective') {
      this.applyProjection();
    }
  }

  /** @internal Apply the default viewport projection without marking it as custom. */
  applyDefaultOrthographic(width: number, height: number): void {
    this._width = width;
    this._height = height;
    this._near = -1;
    this._far = 1000;
    this._customOrtho = false;
    this._projectionMode = 'orthographic';
    this._aspect = height !== 0 ? width / height : 1;
    this.applyProjection();
  }

  zoom(level: number): void {
    this._zoom = Math.max(0.01, level);
    this.applyProjection();
  }

  /** Unproject a screen pixel `(sx, sy)` onto world plane `z = targetZ` (C4.4). */
  screenToWorld(
    sx: number,
    sy: number,
    canvasWidth?: number,
    canvasHeight?: number,
    targetZ = 0,
  ): [number, number, number] {
    const [w, h] = this.resolveCanvasSize(canvasWidth, canvasHeight);
    return this.cam.screenToWorld(sx, sy, w, h, targetZ);
  }

  /** Project a world coordinate `(wx, wy, wz = 0)` to screen pixel coords (C4.4). */
  worldToScreen(
    wx: number,
    wy: number,
    wz = 0,
    canvasWidth?: number,
    canvasHeight?: number,
  ): [number, number] {
    const [w, h] = this.resolveCanvasSize(canvasWidth, canvasHeight);
    return this.cam.worldToScreen(wx, wy, wz, w, h);
  }

  /** Change zoom while keeping the world point under screen `(sx, sy)` stationary (C4.4). */
  zoomAtPoint(
    newZoom: number,
    sx: number,
    sy: number,
    canvasWidth?: number,
    canvasHeight?: number,
    targetZ = 0,
  ): void {
    const [w, h] = this.resolveCanvasSize(canvasWidth, canvasHeight);
    const before = this.cam.screenToWorld(sx, sy, w, h, targetZ);
    this.zoom(newZoom);
    const after = this.cam.screenToWorld(sx, sy, w, h, targetZ);
    this.position(
      this._lastX + (before[0] - after[0]),
      this._lastY + (before[1] - after[1]),
      this._lastZ,
    );
  }

  get viewProjection(): Float32Array {
    return this.cam.viewProjection;
  }

  private resolveCanvasSize(canvasWidth?: number, canvasHeight?: number): readonly [number, number] {
    if (canvasWidth !== undefined && canvasHeight !== undefined) {
      return [Math.max(1, canvasWidth), Math.max(1, canvasHeight)];
    }
    const vp = this.getViewportSize?.();
    if (vp && vp[0] > 0 && vp[1] > 0) return vp;
    return [Math.max(1, this._width), Math.max(1, this._height)];
  }

  private applyProjection(): void {
    if (this._projectionMode === 'perspective') {
      const effectiveFov = Math.min(Math.PI - 0.01, 2 * Math.atan(Math.tan(this._fov / 2) / this._zoom));
      this.cam.setPerspective(effectiveFov, this._aspect, this._near, this._far);
      return;
    }
    if (this._width === 0 || this._height === 0) return;
    const w = this._width / this._zoom;
    const h = this._height / this._zoom;
    this.cam.setOrthographic(w, h, this._near, this._far);
  }
}
