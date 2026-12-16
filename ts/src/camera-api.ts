import { Camera } from './camera';

export class CameraAPI {
  private readonly cam: Camera;
  private _zoom = 1.0;
  private _width = 0;
  private _height = 0;
  private _near = -1;
  private _far = 1000;
  private _customOrtho = false;
  private _lastX = 0;
  private _lastY = 0;

  constructor(cam: Camera) {
    this.cam = cam;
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

  /** Current camera X position in world units. */
  get x(): number {
    return this._lastX;
  }

  /** Current camera Y position in world units. */
  get y(): number {
    return this._lastY;
  }

  position(x: number, y: number, z = 0): void {
    this._lastX = x;
    this._lastY = y;
    this.cam.setPosition(x, y, z);
  }

  setOrthographic(width: number, height: number, near = -1, far = 1000): void {
    this._width = width;
    this._height = height;
    this._near = near;
    this._far = far;
    this._customOrtho = true;
    this.applyProjection();
  }

  /** @internal Apply the default viewport projection without marking it as custom. */
  applyDefaultOrthographic(width: number, height: number): void {
    this._width = width;
    this._height = height;
    this._near = -1;
    this._far = 1000;
    this._customOrtho = false;
    this.applyProjection();
  }

  zoom(level: number): void {
    this._zoom = Math.max(0.01, level);
    this.applyProjection();
  }

  get viewProjection(): Float32Array {
    return this.cam.viewProjection;
  }

  private applyProjection(): void {
    if (this._width === 0 || this._height === 0) return;
    const w = this._width / this._zoom;
    const h = this._height / this._zoom;
    this.cam.setOrthographic(w, h, this._near, this._far);
  }
}
