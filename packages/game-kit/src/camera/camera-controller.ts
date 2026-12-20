/** Structural camera interface compatible with Hyperion `CameraAPI`. */
export interface CameraLike {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly zoomLevel: number;
  readonly width: number;
  readonly height: number;
  readonly rotation: number;
  position(x: number, y: number, z?: number): void;
  zoom(level: number): void;
  setRotation(radians: number): void;
}

export interface CameraDeadzone {
  readonly width: number;
  readonly height: number;
  readonly offsetX?: number;
  readonly offsetY?: number;
}

export interface CameraBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
}

export interface CameraControllerOptions {
  /** Exponential damping coefficient on X (`1 - exp(-dampingX * dt)`). Default `8`. */
  readonly dampingX?: number;
  /** Exponential damping coefficient on Y (`1 - exp(-dampingY * dt)`). Default `8`. */
  readonly dampingY?: number;
  /** Exponential damping coefficient for smooth zoom changes. Default `6`. */
  readonly zoomDamping?: number;
  readonly deadzone?: CameraDeadzone | null;
  readonly bounds?: CameraBounds | null;
  readonly lookaheadFactor?: number;
  readonly maxLookaheadX?: number;
  readonly maxLookaheadY?: number;
  readonly baseRotation?: number;
  readonly shakeMaxOffsetX?: number;
  readonly shakeMaxOffsetY?: number;
  readonly shakeMaxAngle?: number;
  readonly shakeFrequency?: number;
  /** Trauma decay rate per second (linear). Default `1.8`. */
  readonly traumaDecay?: number;
}

/** Deterministic smooth 1D value noise in `[-1, 1]` for jitter-free trauma shake. */
function hash1D(n: number): number {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453123;
  return (s - Math.floor(s)) * 2 - 1;
}

function valueNoise1D(x: number): number {
  const i = Math.floor(x);
  const f = x - i;
  const u = f * f * (3 - 2 * f);
  return hash1D(i) * (1 - u) + hash1D(i + 1) * u;
}

/**
 * 2D camera controller providing frame-rate-independent damped follow,
 * deadzone, velocity lookahead, zoom-aware world bounds clamping, smooth zoom,
 * and quadratic `trauma²` continuous-noise screen shake.
 */
export class CameraController {
  readonly camera: CameraLike;
  dampingX: number;
  dampingY: number;
  zoomDamping: number;
  deadzone: CameraDeadzone | null;
  bounds: CameraBounds | null;
  lookaheadFactor: number;
  maxLookaheadX: number;
  maxLookaheadY: number;
  baseRotation: number;
  shakeMaxOffsetX: number;
  shakeMaxOffsetY: number;
  shakeMaxAngle: number;
  shakeFrequency: number;
  traumaDecay: number;

  private focusX: number;
  private focusY: number;
  private targetX: number;
  private targetY: number;
  private targetVx = 0;
  private targetVy = 0;
  private targetZoom: number;
  private _trauma = 0;
  private shakeTime = 0;

  constructor(camera: CameraLike, opts: CameraControllerOptions = {}) {
    this.camera = camera;
    this.focusX = camera.x;
    this.focusY = camera.y;
    this.targetX = camera.x;
    this.targetY = camera.y;
    this.targetZoom = camera.zoomLevel;

    this.dampingX = opts.dampingX ?? 8;
    this.dampingY = opts.dampingY ?? 8;
    this.zoomDamping = opts.zoomDamping ?? 6;
    this.deadzone = opts.deadzone ?? null;
    this.bounds = opts.bounds ?? null;
    this.lookaheadFactor = opts.lookaheadFactor ?? 0;
    this.maxLookaheadX = opts.maxLookaheadX ?? 4;
    this.maxLookaheadY = opts.maxLookaheadY ?? 2;
    this.baseRotation = opts.baseRotation ?? camera.rotation;
    this.shakeMaxOffsetX = opts.shakeMaxOffsetX ?? 0.6;
    this.shakeMaxOffsetY = opts.shakeMaxOffsetY ?? 0.6;
    this.shakeMaxAngle = opts.shakeMaxAngle ?? 0.04;
    this.shakeFrequency = opts.shakeFrequency ?? 24;
    this.traumaDecay = opts.traumaDecay ?? 1.8;
  }

  get trauma(): number {
    return this._trauma;
  }

  setTarget(x: number, y: number, vx = 0, vy = 0): void {
    this.targetX = x;
    this.targetY = y;
    this.targetVx = vx;
    this.targetVy = vy;
  }

  setTargetZoom(zoom: number): void {
    this.targetZoom = Math.max(0.01, zoom);
  }

  addTrauma(amount: number): void {
    this._trauma = Math.max(0, Math.min(1, this._trauma + amount));
  }

  setTrauma(value: number): void {
    this._trauma = Math.max(0, Math.min(1, value));
  }

  /** Immediately snap the camera focus to the target (respecting deadzone & bounds). */
  snapToTarget(): void {
    this.focusX = this.computeDesiredX();
    this.focusY = this.computeDesiredY();
    this.camera.zoom(this.targetZoom);
    const clamped = this.clampToBounds(this.focusX, this.focusY);
    this.focusX = clamped[0];
    this.focusY = clamped[1];
    this.camera.position(this.focusX, this.focusY);
    this.camera.setRotation(this.baseRotation);
  }

  update(dtSeconds: number): void {
    const dt = Math.max(0, dtSeconds);

    // Smooth zoom first so bounds clamping uses current visible dimensions
    if (Math.abs(this.camera.zoomLevel - this.targetZoom) > 1e-4) {
      const az = 1 - Math.exp(-this.zoomDamping * dt);
      this.camera.zoom(this.camera.zoomLevel + (this.targetZoom - this.camera.zoomLevel) * az);
    }

    const desiredX = this.computeDesiredX();
    const desiredY = this.computeDesiredY();

    const ax = 1 - Math.exp(-this.dampingX * dt);
    const ay = 1 - Math.exp(-this.dampingY * dt);
    this.focusX += (desiredX - this.focusX) * ax;
    this.focusY += (desiredY - this.focusY) * ay;

    const [clampedX, clampedY] = this.clampToBounds(this.focusX, this.focusY);
    this.focusX = clampedX;
    this.focusY = clampedY;

    // Quadratic trauma^2 screen shake with continuous 1D value noise.
    // Decay before sampling so expiration snaps cleanly to zero on the same frame.
    let offX = 0;
    let offY = 0;
    let rot = this.baseRotation;
    if (this._trauma > 0) {
      this._trauma = Math.max(0, this._trauma - this.traumaDecay * dt);
      if (this._trauma > 0) {
        this.shakeTime += dt * this.shakeFrequency;
        const shake = this._trauma * this._trauma;
        offX = valueNoise1D(this.shakeTime + 11.3) * this.shakeMaxOffsetX * shake;
        offY = valueNoise1D(this.shakeTime + 47.9) * this.shakeMaxOffsetY * shake;
        rot = this.baseRotation + valueNoise1D(this.shakeTime + 93.1) * this.shakeMaxAngle * shake;
      }
    }

    this.camera.position(this.focusX + offX, this.focusY + offY);
    this.camera.setRotation(rot);
  }

  private computeDesiredX(): number {
    const lookX = Math.max(-this.maxLookaheadX, Math.min(this.maxLookaheadX, this.targetVx * this.lookaheadFactor));
    const tx = this.targetX + lookX;
    if (!this.deadzone) return tx;
    const hw = this.deadzone.width * 0.5;
    const center = this.focusX + (this.deadzone.offsetX ?? 0);
    if (tx > center + hw) return this.focusX + (tx - (center + hw));
    if (tx < center - hw) return this.focusX + (tx - (center - hw));
    return this.focusX;
  }

  private computeDesiredY(): number {
    const lookY = Math.max(-this.maxLookaheadY, Math.min(this.maxLookaheadY, this.targetVy * this.lookaheadFactor));
    const ty = this.targetY + lookY;
    if (!this.deadzone) return ty;
    const hh = this.deadzone.height * 0.5;
    const center = this.focusY + (this.deadzone.offsetY ?? 0);
    if (ty > center + hh) return this.focusY + (ty - (center + hh));
    if (ty < center - hh) return this.focusY + (ty - (center - hh));
    return this.focusY;
  }

  private clampToBounds(x: number, y: number): [number, number] {
    if (!this.bounds) return [x, y];
    const halfW = this.camera.width * 0.5;
    const halfH = this.camera.height * 0.5;
    const minX = this.bounds.minX + halfW;
    const maxX = this.bounds.maxX - halfW;
    const minY = this.bounds.minY + halfH;
    const maxY = this.bounds.maxY - halfH;
    const cx = minX > maxX ? (this.bounds.minX + this.bounds.maxX) * 0.5 : Math.max(minX, Math.min(maxX, x));
    const cy = minY > maxY ? (this.bounds.minY + this.bounds.maxY) * 0.5 : Math.max(minY, Math.min(maxY, y));
    return [cx, cy];
  }
}
