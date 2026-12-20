export interface ViewportBounds {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

export interface ViewportState {
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
}

export interface ViewportCameraLike {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly zoomLevel: number;
  readonly width: number;
  readonly height: number;
  position(x: number, y: number, z?: number): void;
  zoom(level: number): void;
  screenToWorld(sx: number, sy: number, canvasWidth?: number, canvasHeight?: number, targetZ?: number): [number, number, number];
  zoomAtPoint(newZoom: number, sx: number, sy: number, canvasWidth?: number, canvasHeight?: number, targetZ?: number): void;
}

export interface ViewportEngineLike {
  readonly viewportSize: readonly [number, number];
  readonly cam: ViewportCameraLike;
  requestRender?(): void;
  getSelectionBounds?(): (ViewportBounds & { readonly width: number; readonly height: number; readonly centerX: number; readonly centerY: number; readonly count: number }) | null;
}

export interface ViewportOptions {
  minZoom?: number;
  maxZoom?: number;
  zoomSpeed?: number;
  wheelMode?: 'zoom' | 'pan';
  inertia?: boolean;
  damping?: number;
  panWithSpace?: boolean;
  panWithAlt?: boolean;
  panWithMiddleButton?: boolean;
  initialX?: number;
  initialY?: number;
  initialZoom?: number;
  getCssSize?: () => readonly [number, number];
}

export type ViewportChangeListener = (state: ViewportState) => void;

export class InfiniteViewportController {
  private readonly engine: ViewportEngineLike;
  private readonly minZoom: number;
  private readonly maxZoom: number;
  private readonly zoomSpeed: number;
  private wheelMode: 'zoom' | 'pan';
  private readonly inertia: boolean;
  private readonly damping: number;
  private readonly panWithSpace: boolean;
  private readonly panWithAlt: boolean;
  private readonly panWithMiddleButton: boolean;
  private readonly initialX: number;
  private readonly initialY: number;
  private readonly initialZoom: number;
  private readonly getCssSize?: () => readonly [number, number];

  private readonly listeners = new Set<ViewportChangeListener>();
  private velX = 0;
  private velY = 0;
  private isPanning = false;
  private spaceHeld = false;
  private lastPointerX = 0;
  private lastPointerY = 0;
  private activePointerId: number | null = null;
  private attachedEl: HTMLElement | null = null;
  private detachFns: Array<() => void> = [];

  constructor(engine: ViewportEngineLike, options: ViewportOptions = {}) {
    this.engine = engine;
    this.minZoom = options.minZoom ?? 0.02;
    this.maxZoom = options.maxZoom ?? 64;
    this.zoomSpeed = options.zoomSpeed ?? 0.0018;
    this.wheelMode = options.wheelMode ?? 'zoom';
    this.inertia = options.inertia ?? true;
    this.damping = Math.max(0.5, options.damping ?? 10);
    this.panWithSpace = options.panWithSpace ?? true;
    this.panWithAlt = options.panWithAlt ?? true;
    this.panWithMiddleButton = options.panWithMiddleButton ?? true;
    this.initialX = options.initialX ?? 0;
    this.initialY = options.initialY ?? 0;
    this.initialZoom = options.initialZoom ?? 1;
    this.getCssSize = options.getCssSize;
  }

  get state(): ViewportState {
    return {
      x: this.engine.cam.x,
      y: this.engine.cam.y,
      zoom: this.engine.cam.zoomLevel,
    };
  }

  get panning(): boolean {
    return this.isPanning;
  }

  get spacePressed(): boolean {
    return this.spaceHeld;
  }

  setWheelMode(mode: 'zoom' | 'pan'): void {
    this.wheelMode = mode;
  }

  onChange(listener: ViewportChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitChange(): void {
    const snapshot = this.state;
    for (const cb of this.listeners) cb(snapshot);
  }

  private resolveCssSize(): readonly [number, number] {
    if (this.getCssSize) {
      const s = this.getCssSize();
      if (s[0] > 0 && s[1] > 0) return s;
    }
    if (this.attachedEl && this.attachedEl.clientWidth > 0 && this.attachedEl.clientHeight > 0) {
      return [this.attachedEl.clientWidth, this.attachedEl.clientHeight];
    }
    const [w, h] = this.engine.viewportSize;
    return [Math.max(1, w), Math.max(1, h)];
  }

  private clampZoom(level: number): number {
    if (!Number.isFinite(level)) return this.engine.cam.zoomLevel;
    return Math.max(this.minZoom, Math.min(this.maxZoom, level));
  }

  panByScreen(dxPx: number, dyPx: number): void {
    const [cw, ch] = this.resolveCssSize();
    const wxPerPx = this.engine.cam.width / cw;
    const wyPerPx = this.engine.cam.height / ch;
    this.engine.cam.position(
      this.engine.cam.x - dxPx * wxPerPx,
      this.engine.cam.y + dyPx * wyPerPx,
      this.engine.cam.z,
    );
    this.engine.requestRender?.();
    this.emitChange();
  }

  panByWorld(dxWorld: number, dyWorld: number): void {
    this.engine.cam.position(
      this.engine.cam.x + dxWorld,
      this.engine.cam.y + dyWorld,
      this.engine.cam.z,
    );
    this.engine.requestRender?.();
    this.emitChange();
  }

  zoomAtScreen(nextZoom: number, sx: number, sy: number): void {
    const [cw, ch] = this.resolveCssSize();
    const clamped = this.clampZoom(nextZoom);
    this.engine.cam.zoomAtPoint(clamped, sx, sy, cw, ch, 0);
    this.engine.requestRender?.();
    this.emitChange();
  }

  zoomByFactor(factor: number, sx?: number, sy?: number): void {
    const [cw, ch] = this.resolveCssSize();
    const ax = sx ?? cw * 0.5;
    const ay = sy ?? ch * 0.5;
    this.zoomAtScreen(this.engine.cam.zoomLevel * factor, ax, ay);
  }

  injectVelocity(vxWorld: number, vyWorld: number): void {
    this.velX = vxWorld;
    this.velY = vyWorld;
  }

  update(dt: number): boolean {
    if (!this.inertia || this.isPanning || dt <= 0) return false;
    const speed = Math.hypot(this.velX, this.velY);
    if (speed < 1e-3) {
      this.velX = 0;
      this.velY = 0;
      return false;
    }
    this.engine.cam.position(
      this.engine.cam.x + this.velX * dt,
      this.engine.cam.y + this.velY * dt,
      this.engine.cam.z,
    );
    const decay = Math.exp(-this.damping * dt);
    this.velX *= decay;
    this.velY *= decay;
    this.engine.requestRender?.();
    this.emitChange();
    return true;
  }

  fitBounds(bounds: ViewportBounds, paddingPx = 48): void {
    const bw = Math.max(1e-4, bounds.maxX - bounds.minX);
    const bh = Math.max(1e-4, bounds.maxY - bounds.minY);
    const cx = (bounds.minX + bounds.maxX) * 0.5;
    const cy = (bounds.minY + bounds.maxY) * 0.5;
    const [cw, ch] = this.resolveCssSize();
    const usableW = Math.max(16, cw - paddingPx * 2);
    const usableH = Math.max(16, ch - paddingPx * 2);
    const baseW = this.engine.cam.width * this.engine.cam.zoomLevel;
    const baseH = this.engine.cam.height * this.engine.cam.zoomLevel;
    const fitW = (baseW * (usableW / cw)) / bw;
    const fitH = (baseH * (usableH / ch)) / bh;
    const targetZoom = this.clampZoom(Math.min(fitW, fitH));
    this.velX = 0;
    this.velY = 0;
    this.engine.cam.position(cx, cy, this.engine.cam.z);
    this.engine.cam.zoom(targetZoom);
    this.engine.requestRender?.();
    this.emitChange();
  }

  zoomToSelection(paddingPx = 64): boolean {
    const b = this.engine.getSelectionBounds?.();
    if (!b || b.count === 0) return false;
    this.fitBounds(b, paddingPx);
    return true;
  }

  reset(): void {
    this.velX = 0;
    this.velY = 0;
    this.engine.cam.position(this.initialX, this.initialY, this.engine.cam.z);
    this.engine.cam.zoom(this.clampZoom(this.initialZoom));
    this.engine.requestRender?.();
    this.emitChange();
  }

  shouldStartPan(e: Pick<PointerEvent, 'button' | 'altKey'>): boolean {
    if (this.panWithMiddleButton && e.button === 1) return true;
    if (this.panWithAlt && e.altKey && e.button === 0) return true;
    if (this.panWithSpace && this.spaceHeld && e.button === 0) return true;
    return false;
  }

  attach(element: HTMLElement): void {
    this.detach();
    this.attachedEl = element;

    const toLocal = (e: PointerEvent | WheelEvent): readonly [number, number] => {
      const rect = element.getBoundingClientRect();
      return [e.clientX - rect.left, e.clientY - rect.top];
    };

    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.code === 'Space' && !isEditableTarget(e.target)) {
        this.spaceHeld = true;
      }
    };
    const onKeyUp = (e: KeyboardEvent): void => {
      if (e.code === 'Space') {
        this.spaceHeld = false;
      }
    };
    const onBlur = (): void => {
      this.spaceHeld = false;
      this.isPanning = false;
      this.activePointerId = null;
    };

    const onPointerDown = (e: PointerEvent): void => {
      if (!this.shouldStartPan(e)) return;
      this.isPanning = true;
      this.activePointerId = e.pointerId;
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;
      this.velX = 0;
      this.velY = 0;
      try { element.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      e.preventDefault();
    };

    const onPointerMove = (e: PointerEvent): void => {
      if (!this.isPanning || e.pointerId !== this.activePointerId) return;
      const dx = e.clientX - this.lastPointerX;
      const dy = e.clientY - this.lastPointerY;
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;
      if (dx === 0 && dy === 0) return;
      const [cw, ch] = this.resolveCssSize();
      const vx = (-dx * this.engine.cam.width) / cw;
      const vy = (dy * this.engine.cam.height) / ch;
      this.panByScreen(dx, dy);
      if (this.inertia) {
        this.velX = vx * 45;
        this.velY = vy * 45;
      }
    };

    const onPointerUp = (e: PointerEvent): void => {
      if (!this.isPanning || e.pointerId !== this.activePointerId) return;
      this.isPanning = false;
      this.activePointerId = null;
      try { element.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    };

    const onWheel = (e: WheelEvent): void => {
      e.preventDefault();
      const [lx, ly] = toLocal(e);
      if (this.wheelMode === 'zoom' || e.ctrlKey || e.metaKey) {
        const factor = Math.exp(-e.deltaY * this.zoomSpeed);
        this.zoomAtScreen(this.engine.cam.zoomLevel * factor, lx, ly);
      } else {
        this.panByScreen(-e.deltaX, -e.deltaY);
      }
    };

    const onAuxClick = (e: MouseEvent): void => {
      if (e.button === 1) e.preventDefault();
    };

    element.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    element.addEventListener('wheel', onWheel, { passive: false });
    element.addEventListener('auxclick', onAuxClick);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);

    this.detachFns = [
      () => element.removeEventListener('pointerdown', onPointerDown),
      () => window.removeEventListener('pointermove', onPointerMove),
      () => window.removeEventListener('pointerup', onPointerUp),
      () => element.removeEventListener('wheel', onWheel),
      () => element.removeEventListener('auxclick', onAuxClick),
      () => window.removeEventListener('keydown', onKeyDown),
      () => window.removeEventListener('keyup', onKeyUp),
      () => window.removeEventListener('blur', onBlur),
    ];
  }

  detach(): void {
    for (const fn of this.detachFns) fn();
    this.detachFns = [];
    this.attachedEl = null;
    this.isPanning = false;
    this.activePointerId = null;
  }

  destroy(): void {
    this.detach();
    this.listeners.clear();
  }
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as HTMLElement).tagName !== 'string') return false;
  const tag = (target as HTMLElement).tagName.toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (target as HTMLElement).isContentEditable === true;
}
