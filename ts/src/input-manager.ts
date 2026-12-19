/**
 * Manages input state (keyboard, pointer, multi-touch/gestures, PointerLock,
 * drag lifecycle, scroll, cursor, and IME) with polling & callback APIs.
 *
 * Lives on the main thread; wraps DOM events into engine-friendly state.
 */

import { TextInputController } from './input-ime';
import { GamepadManager } from './gamepad';
import { ActionMap } from './action-map';

export type KeyCallback = (code: string) => void;
export type KeyEventCallback = (event: KeyEventRecord) => void;
export type ClickCallback = (button: number, x: number, y: number) => void;
export type PointerMoveCallback = (x: number, y: number) => void;
export type PointerButtonCallback = (button: number, x: number, y: number, pointer: ActivePointer) => void;
export type ScrollCallback = (deltaX: number, deltaY: number) => void;
export type ContextMenuCallback = (x: number, y: number, event: Event) => void;
export type DragCallback = (event: DragEventRecord) => void;
export type GestureCallback = (gesture: GestureState) => void;
export type PointerLockCallback = (locked: boolean) => void;
export type Unsubscribe = () => void;

export interface ModifierState {
  readonly shift: boolean;
  readonly ctrl: boolean;
  readonly alt: boolean;
  readonly meta: boolean;
}

export interface KeyEventRecord {
  readonly type: 'down' | 'up';
  readonly code: string;
  readonly key: string;
  readonly repeat: boolean;
  readonly modifiers: ModifierState;
}

export interface PointerEventInfo {
  pointerId?: number;
  pointerType?: string;
  buttons?: number;
  pressure?: number;
  tiltX?: number;
  tiltY?: number;
  twist?: number;
  width?: number;
  height?: number;
  isPrimary?: boolean;
  movementX?: number;
  movementY?: number;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
}

export interface ActivePointer {
  readonly pointerId: number;
  readonly pointerType: string;
  readonly button: number;
  readonly buttons: number;
  readonly x: number;
  readonly y: number;
  readonly deltaX: number;
  readonly deltaY: number;
  readonly pressure: number;
  readonly tiltX: number;
  readonly tiltY: number;
  readonly twist: number;
  readonly width: number;
  readonly height: number;
  readonly isPrimary: boolean;
}

export interface DragEventRecord {
  readonly button: number;
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly x: number;
  readonly y: number;
  readonly deltaX: number;
  readonly deltaY: number;
  readonly totalX: number;
  readonly totalY: number;
}

export interface GestureState {
  readonly active: boolean;
  readonly scaleDelta: number;
  readonly rotationDelta: number;
  readonly panX: number;
  readonly panY: number;
  readonly centerX: number;
  readonly centerY: number;
}

export interface AttachOptions {
  /** Focus an HTMLElement target immediately on attach. Defaults to false. */
  autoFocus?: boolean;
  /** Call preventDefault() on wheel events. Defaults to true. */
  preventWheelDefault?: boolean;
  /** Call preventDefault() on contextmenu events. Defaults to false (opt-in). */
  preventContextMenu?: boolean;
  /** CSS `touch-action` applied to an HTMLElement target while attached. Defaults to `'none'`. */
  touchAction?: string;
  /** Maximum pointer travel in CSS px between down and up to count as a click / start drag. Defaults to 6. */
  clickDragThresholdPx?: number;
  /** Maximum time in ms between two clicks to count as a double-click. Defaults to 300. */
  doubleClickThresholdMs?: number;
  /** Maximum distance in CSS px between two clicks to count as a double-click. Defaults to 8. */
  doubleClickMaxDistancePx?: number;
}

interface PendingDragState {
  readonly pointerId: number;
  readonly button: number;
  readonly startX: number;
  readonly startY: number;
  active: boolean;
}

interface TouchBaseline {
  centerX: number;
  centerY: number;
  distance: number;
  angle: number;
}

interface LastClickRecord {
  button: number;
  x: number;
  y: number;
  timeMs: number;
}

const DEFAULT_PRIMARY_POINTER_ID = 0;

function nowTimestamp(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function normalizeAngleDelta(delta: number): number {
  let d = delta;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return d;
}

export class InputManager {
  // Physical keyboard state & edge triggers
  private readonly keysDown = new Set<string>();
  private readonly keysJustPressed = new Set<string>();
  private readonly keysJustReleased = new Set<string>();

  // Logical keyboard state (`ke.key`) & edge triggers
  private readonly logicalKeysDown = new Set<string>();
  private readonly logicalKeysJustPressed = new Set<string>();
  private readonly logicalKeysJustReleased = new Set<string>();
  private readonly codeToLogicalKey = new Map<string, string>();
  private _lastKey = '';
  private _lastCode = '';

  // Modifiers
  private _shift = false;
  private _ctrl = false;
  private _alt = false;
  private _meta = false;

  // Pointer & button state
  private readonly buttonsDown = new Set<number>();
  private readonly buttonsJustPressed = new Set<number>();
  private readonly buttonsJustReleased = new Set<number>();
  private readonly pointerDownOrigin = new Map<number, [number, number]>();
  private readonly pointers = new Map<number, ActivePointer>();
  private readonly pendingDrags = new Map<number, PendingDragState>();
  private _pointerX = 0;
  private _pointerY = 0;
  private _pointerDeltaX = 0;
  private _pointerDeltaY = 0;
  private _hasPointerPos = false;
  private _scrollDeltaX = 0;
  private _scrollDeltaY = 0;
  private _pointerLocked = false;
  private _cursor = 'default';
  private lastClick: LastClickRecord | null = null;

  // Two-finger touch gesture state
  private touchBaseline: TouchBaseline | null = null;
  private _gesture: GestureState = {
    active: false,
    scaleDelta: 1,
    rotationDelta: 0,
    panX: 0,
    panY: 0,
    centerX: 0,
    centerY: 0,
  };

  // IME text input, Gamepad API, and priority ActionMap sub-controllers
  readonly textInput = new TextInputController();
  readonly gamepads = new GamepadManager();
  readonly actions = new ActionMap(this);

  // Callback registries: code -> Set<callback>. '*' is the wildcard key.
  private readonly keyCallbacks = new Map<string, Set<KeyCallback>>();
  private readonly keyUpCallbacks = new Map<string, Set<KeyCallback>>();
  private readonly keyEventCallbacks = new Set<KeyEventCallback>();
  private readonly clickCallbacks = new Set<ClickCallback>();
  private readonly doubleClickCallbacks = new Set<ClickCallback>();
  private readonly pointerMoveCallbacks = new Set<PointerMoveCallback>();
  private readonly pointerDownCallbacks = new Set<PointerButtonCallback>();
  private readonly pointerUpCallbacks = new Set<PointerButtonCallback>();
  private readonly scrollCallbacks = new Set<ScrollCallback>();
  private readonly contextMenuCallbacks = new Set<ContextMenuCallback>();
  private readonly dragStartCallbacks = new Set<DragCallback>();
  private readonly dragMoveCallbacks = new Set<DragCallback>();
  private readonly dragEndCallbacks = new Set<DragCallback>();
  private readonly gestureCallbacks = new Set<GestureCallback>();
  private readonly pointerLockCallbacks = new Set<PointerLockCallback>();

  // DOM attachment state
  private attachedTarget: EventTarget | null = null;
  private attachedWindow: EventTarget | null = null;
  private attachedDocument: EventTarget | null = null;
  private addedTabIndex = false;
  private savedTouchAction: string | null = null;
  private savedCursor: string | null = null;
  private preventWheelDefault = true;
  private preventContextMenu = false;
  private clickDragThresholdPx = 6;
  private doubleClickThresholdMs = 300;
  private doubleClickMaxDistancePx = 8;

  private readonly boundHandlers = {
    keydown: (e: Event) => this.onDomKeyDown(e),
    keyup: (e: Event) => this.onDomKeyUp(e),
    pointermove: (e: Event) => this.onDomPointerMove(e),
    pointerdown: (e: Event) => this.onDomPointerDown(e),
    pointerup: (e: Event) => this.onDomPointerUp(e),
    pointercancel: (e: Event) => this.onDomPointerCancel(e),
    pointerleave: () => this.clearHeldInputs(),
    blur: () => this.clearHeldInputs(),
    visibilitychange: () => this.onDomVisibilityChange(),
    wheel: (e: Event) => this.onDomWheel(e),
    contextmenu: (e: Event) => this.onDomContextMenu(e),
    pointerlockchange: () => this.onDomPointerLockChange(),
  };

  // ── Keyboard ──────────────────────────────────────────────────────

  /** Whether a physical keyboard key (`KeyboardEvent.code`) is currently held down. */
  isKeyDown(code: string): boolean {
    return this.keysDown.has(code);
  }

  /** Whether a physical keyboard key was pressed during the current frame. */
  isKeyJustPressed(code: string): boolean {
    return this.keysJustPressed.has(code);
  }

  /** Whether a physical keyboard key was released during the current frame. */
  isKeyJustReleased(code: string): boolean {
    return this.keysJustReleased.has(code);
  }

  /** Whether a logical key (`KeyboardEvent.key`) is currently held down. */
  isLogicalKeyDown(key: string): boolean {
    return this.logicalKeysDown.has(key);
  }

  /** Whether a logical key was pressed during the current frame. */
  isLogicalKeyJustPressed(key: string): boolean {
    return this.logicalKeysJustPressed.has(key);
  }

  /** Whether a logical key was released during the current frame. */
  isLogicalKeyJustReleased(key: string): boolean {
    return this.logicalKeysJustReleased.has(key);
  }

  get lastKey(): string {
    return this._lastKey;
  }

  get lastCode(): string {
    return this._lastCode;
  }

  // ── Modifiers ─────────────────────────────────────────────────────

  get modifiers(): ModifierState {
    return {
      shift: this._shift,
      ctrl: this._ctrl,
      alt: this._alt,
      meta: this._meta,
    };
  }

  get isShiftDown(): boolean {
    return this._shift;
  }

  get isCtrlDown(): boolean {
    return this._ctrl;
  }

  get isAltDown(): boolean {
    return this._alt;
  }

  get isMetaDown(): boolean {
    return this._meta;
  }

  /** Record a key press. Fires matching key callbacks. */
  handleKeyDown(code: string, key?: string, modOverride?: Partial<ModifierState>, repeat = false): void {
    const logical = key ?? code;
    this._lastCode = code;
    this._lastKey = logical;
    if (!this.keysDown.has(code)) {
      this.keysDown.add(code);
      this.keysJustPressed.add(code);
    }
    if (!this.logicalKeysDown.has(logical)) {
      this.logicalKeysDown.add(logical);
      this.logicalKeysJustPressed.add(logical);
    }
    this.codeToLogicalKey.set(code, logical);
    this.syncModifiers(modOverride);
    this.fireKeyCallbacks(this.keyCallbacks, code);
    if (this.keyEventCallbacks.size > 0) {
      const ev: KeyEventRecord = { type: 'down', code, key: logical, repeat, modifiers: this.modifiers };
      for (const fn of this.keyEventCallbacks) {
        fn(ev);
      }
    }
  }

  /** Record a key release. Fires matching keyUp callbacks. */
  handleKeyUp(code: string, key?: string, modOverride?: Partial<ModifierState>): void {
    const logical = key ?? this.codeToLogicalKey.get(code) ?? code;
    this.codeToLogicalKey.delete(code);
    if (this.keysDown.delete(code)) {
      this.keysJustReleased.add(code);
    }
    if (this.logicalKeysDown.delete(logical)) {
      this.logicalKeysJustReleased.add(logical);
    }
    this.syncModifiers(modOverride);
    this.fireKeyCallbacks(this.keyUpCallbacks, code);
    if (this.keyEventCallbacks.size > 0) {
      const ev: KeyEventRecord = { type: 'up', code, key: logical, repeat: false, modifiers: this.modifiers };
      for (const fn of this.keyEventCallbacks) {
        fn(ev);
      }
    }
  }

  // ── Pointer & Multi-Touch ─────────────────────────────────────────

  /** Current pointer X position (CSS pixels relative to target). */
  get pointerX(): number {
    return this._pointerX;
  }

  /** Current pointer Y position (CSS pixels relative to target). */
  get pointerY(): number {
    return this._pointerY;
  }

  /** Accumulated pointer X movement delta since last resetFrame(). */
  get pointerDeltaX(): number {
    return this._pointerDeltaX;
  }

  /** Accumulated pointer Y movement delta since last resetFrame(). */
  get pointerDeltaY(): number {
    return this._pointerDeltaY;
  }

  /** Active pointers keyed by `pointerId` (mouse/pen/touch). */
  get activePointers(): ReadonlyMap<number, ActivePointer> {
    return this.pointers;
  }

  get pointerCount(): number {
    return this.pointers.size;
  }

  getPointer(pointerId: number): ActivePointer | undefined {
    return this.pointers.get(pointerId);
  }

  get gesture(): GestureState {
    return this._gesture;
  }

  /** Whether a pointer button is currently held down (0=left, 1=middle, 2=right). */
  isPointerDown(button: number): boolean {
    return this.buttonsDown.has(button);
  }

  /** Whether a pointer button was pressed during the current frame. */
  isPointerJustPressed(button: number): boolean {
    return this.buttonsJustPressed.has(button);
  }

  /** Whether a pointer button was released during the current frame. */
  isPointerJustReleased(button: number): boolean {
    return this.buttonsJustReleased.has(button);
  }

  /** Record pointer movement. Fires pointerMove, dragMove, and 2-finger gesture callbacks. */
  handlePointerMove(x: number, y: number, info?: PointerEventInfo): void {
    const pointerId = info?.pointerId ?? DEFAULT_PRIMARY_POINTER_ID;
    const prevPtr = this.pointers.get(pointerId);
    const dx = this._pointerLocked && info?.movementX !== undefined
      ? info.movementX
      : prevPtr
        ? x - prevPtr.x
        : this._hasPointerPos
          ? x - this._pointerX
          : 0;
    const dy = this._pointerLocked && info?.movementY !== undefined
      ? info.movementY
      : prevPtr
        ? y - prevPtr.y
        : this._hasPointerPos
          ? y - this._pointerY
          : 0;

    if (info && (info.shiftKey !== undefined || info.ctrlKey !== undefined || info.altKey !== undefined || info.metaKey !== undefined)) {
      this.syncModifiers({
        shift: info.shiftKey,
        ctrl: info.ctrlKey,
        alt: info.altKey,
        meta: info.metaKey,
      });
    }

    const activePtr = this.buildActivePointer(pointerId, prevPtr?.button ?? -1, x, y, dx, dy, info, prevPtr);
    this.pointers.set(pointerId, activePtr);

    if (activePtr.isPrimary || pointerId === DEFAULT_PRIMARY_POINTER_ID || this.pointers.size === 1) {
      this._pointerX = x;
      this._pointerY = y;
      this._pointerDeltaX += dx;
      this._pointerDeltaY += dy;
      this._hasPointerPos = true;
    }

    // Update drag lifecycle for this pointer
    const drag = this.pendingDrags.get(pointerId);
    if (drag) {
      const totalX = x - drag.startX;
      const totalY = y - drag.startY;
      if (!drag.active && Math.hypot(totalX, totalY) > this.clickDragThresholdPx) {
        drag.active = true;
        const startEv: DragEventRecord = {
          button: drag.button,
          pointerId,
          startX: drag.startX,
          startY: drag.startY,
          x,
          y,
          deltaX: dx,
          deltaY: dy,
          totalX,
          totalY,
        };
        for (const fn of this.dragStartCallbacks) {
          fn(startEv);
        }
      } else if (drag.active) {
        const moveEv: DragEventRecord = {
          button: drag.button,
          pointerId,
          startX: drag.startX,
          startY: drag.startY,
          x,
          y,
          deltaX: dx,
          deltaY: dy,
          totalX,
          totalY,
        };
        for (const fn of this.dragMoveCallbacks) {
          fn(moveEv);
        }
      }
    }

    // Update 2-finger touch gesture recognizer
    this.updateGesture();

    for (const fn of this.pointerMoveCallbacks) {
      fn(x, y);
    }
  }

  /** Record a pointer button press. Fires pointerDown callbacks. */
  handlePointerDown(button: number, x: number, y: number, info?: PointerEventInfo): void {
    const pointerId = info?.pointerId ?? DEFAULT_PRIMARY_POINTER_ID;
    if (info && (info.shiftKey !== undefined || info.ctrlKey !== undefined || info.altKey !== undefined || info.metaKey !== undefined)) {
      this.syncModifiers({
        shift: info.shiftKey,
        ctrl: info.ctrlKey,
        alt: info.altKey,
        meta: info.metaKey,
      });
    }

    if (!this.buttonsDown.has(button)) {
      this.buttonsDown.add(button);
      this.buttonsJustPressed.add(button);
    }
    this.pointerDownOrigin.set(button, [x, y]);
    this.pendingDrags.set(pointerId, {
      pointerId,
      button,
      startX: x,
      startY: y,
      active: false,
    });

    const activePtr = this.buildActivePointer(pointerId, button, x, y, 0, 0, info, this.pointers.get(pointerId));
    this.pointers.set(pointerId, activePtr);
    this._pointerX = x;
    this._pointerY = y;
    this._hasPointerPos = true;

    this.updateGesture(true);

    for (const fn of this.pointerDownCallbacks) {
      fn(button, x, y, activePtr);
    }
  }

  /** Record a pointer button release. Fires pointerUp, dragEnd, click, and doubleClick callbacks. */
  handlePointerUp(button: number, x: number, y: number, info?: PointerEventInfo, timeMs = nowTimestamp()): void {
    const pointerId = info?.pointerId ?? DEFAULT_PRIMARY_POINTER_ID;
    if (info && (info.shiftKey !== undefined || info.ctrlKey !== undefined || info.altKey !== undefined || info.metaKey !== undefined)) {
      this.syncModifiers({
        shift: info.shiftKey,
        ctrl: info.ctrlKey,
        alt: info.altKey,
        meta: info.metaKey,
      });
    }

    if (this.buttonsDown.delete(button)) {
      this.buttonsJustReleased.add(button);
    }
    const origin = this.pointerDownOrigin.get(button);
    this.pointerDownOrigin.delete(button);
    this._pointerX = x;
    this._pointerY = y;
    this._hasPointerPos = true;

    const prevPtr = this.pointers.get(pointerId);
    const activePtr = this.buildActivePointer(pointerId, button, x, y, 0, 0, info, prevPtr);

    const drag = this.pendingDrags.get(pointerId);
    this.pendingDrags.delete(pointerId);
    if (drag?.active) {
      const endEv: DragEventRecord = {
        button: drag.button,
        pointerId,
        startX: drag.startX,
        startY: drag.startY,
        x,
        y,
        deltaX: 0,
        deltaY: 0,
        totalX: x - drag.startX,
        totalY: y - drag.startY,
      };
      for (const fn of this.dragEndCallbacks) {
        fn(endEv);
      }
    }

    if (activePtr.pointerType === 'touch') {
      this.pointers.delete(pointerId);
      this.updateGesture(true);
    } else {
      this.pointers.set(pointerId, activePtr);
    }

    for (const fn of this.pointerUpCallbacks) {
      fn(button, x, y, activePtr);
    }

    if (!origin) return;
    const [ox, oy] = origin;
    if (Math.hypot(x - ox, y - oy) > this.clickDragThresholdPx) return;
    for (const fn of this.clickCallbacks) {
      fn(button, x, y);
    }

    if (
      this.lastClick
      && this.lastClick.button === button
      && timeMs - this.lastClick.timeMs <= this.doubleClickThresholdMs
      && Math.hypot(x - this.lastClick.x, y - this.lastClick.y) <= this.doubleClickMaxDistancePx
    ) {
      this.lastClick = null;
      for (const fn of this.doubleClickCallbacks) {
        fn(button, x, y);
      }
    } else {
      this.lastClick = { button, x, y, timeMs };
    }
  }

  /** Remove a canceled touch/pointer without triggering click callbacks. */
  handlePointerCancel(pointerId: number): void {
    const drag = this.pendingDrags.get(pointerId);
    if (drag) {
      this.pendingDrags.delete(pointerId);
      this.buttonsDown.delete(drag.button);
      this.pointerDownOrigin.delete(drag.button);
      if (drag.active) {
        const ptr = this.pointers.get(pointerId);
        const x = ptr?.x ?? drag.startX;
        const y = ptr?.y ?? drag.startY;
        const endEv: DragEventRecord = {
          button: drag.button,
          pointerId,
          startX: drag.startX,
          startY: drag.startY,
          x,
          y,
          deltaX: 0,
          deltaY: 0,
          totalX: x - drag.startX,
          totalY: y - drag.startY,
        };
        for (const fn of this.dragEndCallbacks) {
          fn(endEv);
        }
      }
    }
    this.pointers.delete(pointerId);
    this.updateGesture(true);
  }

  // ── PointerLock & Cursor ──────────────────────────────────────────

  get isPointerLocked(): boolean {
    return this._pointerLocked;
  }

  requestPointerLock(): void {
    const target = this.attachedTarget as (HTMLElement & { requestPointerLock?: () => void }) | null;
    target?.requestPointerLock?.();
  }

  exitPointerLock(): void {
    if (typeof document !== 'undefined' && typeof document.exitPointerLock === 'function') {
      document.exitPointerLock();
    }
  }

  setCursor(cursor: string): void {
    this._cursor = cursor;
    if (typeof HTMLElement !== 'undefined' && this.attachedTarget instanceof HTMLElement) {
      this.attachedTarget.style.cursor = cursor;
    }
  }

  getCursor(): string {
    return this._cursor;
  }

  // ── Scroll ────────────────────────────────────────────────────────

  /** Accumulated horizontal scroll delta since last resetFrame(). */
  get scrollDeltaX(): number {
    return this._scrollDeltaX;
  }

  /** Accumulated vertical scroll delta since last resetFrame(). */
  get scrollDeltaY(): number {
    return this._scrollDeltaY;
  }

  /** Record a scroll event. Deltas accumulate until resetFrame(). Fires scroll callbacks. */
  handleScroll(deltaX: number, deltaY: number): void {
    this._scrollDeltaX += deltaX;
    this._scrollDeltaY += deltaY;
    for (const fn of this.scrollCallbacks) {
      fn(deltaX, deltaY);
    }
  }

  // ── Frame lifecycle ───────────────────────────────────────────────

  /** Poll connected gamepads and update ActionMap input buffering. Call once per frame at preTick. */
  pollFrame(nowMs?: number): void {
    this.gamepads.poll();
    this.actions.update(nowMs);
  }

  /** Reset per-frame accumulators and edge triggers. Call once per frame at frame end. */
  resetFrame(): void {
    this._scrollDeltaX = 0;
    this._scrollDeltaY = 0;
    this._pointerDeltaX = 0;
    this._pointerDeltaY = 0;
    this.keysJustPressed.clear();
    this.keysJustReleased.clear();
    this.logicalKeysJustPressed.clear();
    this.logicalKeysJustReleased.clear();
    this.buttonsJustPressed.clear();
    this.buttonsJustReleased.clear();
    this.gamepads.resetFrame();
    if (this._gesture.scaleDelta !== 1 || this._gesture.rotationDelta !== 0 || this._gesture.panX !== 0 || this._gesture.panY !== 0) {
      this._gesture = {
        ...this._gesture,
        scaleDelta: 1,
        rotationDelta: 0,
        panX: 0,
        panY: 0,
      };
    }
  }

  /** Clear all held keys, pointer buttons, active touches, and pending drags. */
  clearHeldInputs(): void {
    this.keysDown.clear();
    this.logicalKeysDown.clear();
    this.codeToLogicalKey.clear();
    this.buttonsDown.clear();
    this.pointerDownOrigin.clear();
    this.pendingDrags.clear();
    this.pointers.clear();
    this.touchBaseline = null;
    this._gesture = {
      active: false,
      scaleDelta: 1,
      rotationDelta: 0,
      panX: 0,
      panY: 0,
      centerX: 0,
      centerY: 0,
    };
    this._shift = false;
    this._ctrl = false;
    this._alt = false;
    this._meta = false;
    this._hasPointerPos = false;
  }

  // ── Callback registration ─────────────────────────────────────────

  /**
   * Register a callback for a specific key press (`code='*'` wildcard).
   * Returns an unsubscribe function.
   */
  onKey(code: string, fn: KeyCallback): Unsubscribe {
    return this.addCodeListener(this.keyCallbacks, code, fn);
  }

  /** Alias for `onKey`. */
  onKeyDown(code: string, fn: KeyCallback): Unsubscribe {
    return this.onKey(code, fn);
  }

  /** Register a callback for a specific key release (`code='*'` wildcard). */
  onKeyUp(code: string, fn: KeyCallback): Unsubscribe {
    return this.addCodeListener(this.keyUpCallbacks, code, fn);
  }

  /** Register a structured keyboard event callback carrying `code`, `key`, `repeat`, and modifiers. */
  onKeyEvent(fn: KeyEventCallback): Unsubscribe {
    this.keyEventCallbacks.add(fn);
    return () => {
      this.keyEventCallbacks.delete(fn);
    };
  }

  /** Register a callback for click events (pointerDown then pointerUp within drag threshold). */
  onClick(fn: ClickCallback): Unsubscribe {
    this.clickCallbacks.add(fn);
    return () => {
      this.clickCallbacks.delete(fn);
    };
  }

  /** Register a callback for double-click events. */
  onDoubleClick(fn: ClickCallback): Unsubscribe {
    this.doubleClickCallbacks.add(fn);
    return () => {
      this.doubleClickCallbacks.delete(fn);
    };
  }

  /** Register a callback for pointer move events. */
  onPointerMove(fn: PointerMoveCallback): Unsubscribe {
    this.pointerMoveCallbacks.add(fn);
    return () => {
      this.pointerMoveCallbacks.delete(fn);
    };
  }

  /** Register a callback for pointer down events. */
  onPointerDown(fn: PointerButtonCallback): Unsubscribe {
    this.pointerDownCallbacks.add(fn);
    return () => {
      this.pointerDownCallbacks.delete(fn);
    };
  }

  /** Register a callback for pointer up events. */
  onPointerUp(fn: PointerButtonCallback): Unsubscribe {
    this.pointerUpCallbacks.add(fn);
    return () => {
      this.pointerUpCallbacks.delete(fn);
    };
  }

  /** Register a callback for scroll events. */
  onScroll(fn: ScrollCallback): Unsubscribe {
    this.scrollCallbacks.add(fn);
    return () => {
      this.scrollCallbacks.delete(fn);
    };
  }

  /** Register a callback for contextmenu events. */
  onContextMenu(fn: ContextMenuCallback): Unsubscribe {
    this.contextMenuCallbacks.add(fn);
    return () => {
      this.contextMenuCallbacks.delete(fn);
    };
  }

  onDragStart(fn: DragCallback): Unsubscribe {
    this.dragStartCallbacks.add(fn);
    return () => {
      this.dragStartCallbacks.delete(fn);
    };
  }

  onDragMove(fn: DragCallback): Unsubscribe {
    this.dragMoveCallbacks.add(fn);
    return () => {
      this.dragMoveCallbacks.delete(fn);
    };
  }

  onDragEnd(fn: DragCallback): Unsubscribe {
    this.dragEndCallbacks.add(fn);
    return () => {
      this.dragEndCallbacks.delete(fn);
    };
  }

  onGesture(fn: GestureCallback): Unsubscribe {
    this.gestureCallbacks.add(fn);
    return () => {
      this.gestureCallbacks.delete(fn);
    };
  }

  onPointerLockChange(fn: PointerLockCallback): Unsubscribe {
    this.pointerLockCallbacks.add(fn);
    return () => {
      this.pointerLockCallbacks.delete(fn);
    };
  }

  /** Remove all registered callbacks. */
  removeAllListeners(): void {
    this.keyCallbacks.clear();
    this.keyUpCallbacks.clear();
    this.keyEventCallbacks.clear();
    this.clickCallbacks.clear();
    this.doubleClickCallbacks.clear();
    this.pointerMoveCallbacks.clear();
    this.pointerDownCallbacks.clear();
    this.pointerUpCallbacks.clear();
    this.scrollCallbacks.clear();
    this.contextMenuCallbacks.clear();
    this.dragStartCallbacks.clear();
    this.dragMoveCallbacks.clear();
    this.dragEndCallbacks.clear();
    this.gestureCallbacks.clear();
    this.pointerLockCallbacks.clear();
  }

  // ── DOM attachment ────────────────────────────────────────────────

  /**
   * Attach DOM event listeners to the given target (typically a canvas or document).
   * Only one target may be attached at a time; calling attach again detaches the previous.
   */
  attach(target: EventTarget, options?: AttachOptions): void {
    if (this.attachedTarget) {
      this.detach();
    }
    this.attachedTarget = target;
    this.preventWheelDefault = options?.preventWheelDefault ?? true;
    this.preventContextMenu = options?.preventContextMenu ?? false;
    this.clickDragThresholdPx = options?.clickDragThresholdPx ?? 6;
    this.doubleClickThresholdMs = options?.doubleClickThresholdMs ?? 300;
    this.doubleClickMaxDistancePx = options?.doubleClickMaxDistancePx ?? 8;
    const autoFocus = options?.autoFocus ?? false;
    const touchAction = options?.touchAction ?? 'none';

    if (typeof HTMLElement !== 'undefined' && target instanceof HTMLElement) {
      if (!target.hasAttribute('tabindex')) {
        target.setAttribute('tabindex', '0');
        this.addedTabIndex = true;
      }
      if (target.style) {
        this.savedTouchAction = target.style.touchAction;
        this.savedCursor = target.style.cursor;
        target.style.touchAction = touchAction;
      }
      if (autoFocus) {
        target.focus();
      }
    }

    this.textInput.attachTarget(target);

    target.addEventListener('keydown', this.boundHandlers.keydown);
    target.addEventListener('keyup', this.boundHandlers.keyup);
    target.addEventListener('pointermove', this.boundHandlers.pointermove);
    target.addEventListener('pointerdown', this.boundHandlers.pointerdown);
    target.addEventListener('pointerup', this.boundHandlers.pointerup);
    target.addEventListener('pointercancel', this.boundHandlers.pointercancel);
    target.addEventListener('pointerleave', this.boundHandlers.pointerleave);
    target.addEventListener('blur', this.boundHandlers.blur);
    target.addEventListener('contextmenu', this.boundHandlers.contextmenu);
    target.addEventListener('wheel', this.boundHandlers.wheel, {
      passive: !this.preventWheelDefault,
    });

    if (typeof window !== 'undefined' && window !== target) {
      this.attachedWindow = window;
      window.addEventListener('blur', this.boundHandlers.blur);
    }
    if (typeof document !== 'undefined') {
      this.attachedDocument = document;
      document.addEventListener('visibilitychange', this.boundHandlers.visibilitychange);
      document.addEventListener('pointerlockchange', this.boundHandlers.pointerlockchange);
    }
  }

  /** Remove all DOM event listeners from the attached target and restore modified attributes. */
  detach(): void {
    const target = this.attachedTarget;
    if (!target) return;
    target.removeEventListener('keydown', this.boundHandlers.keydown);
    target.removeEventListener('keyup', this.boundHandlers.keyup);
    target.removeEventListener('pointermove', this.boundHandlers.pointermove);
    target.removeEventListener('pointerdown', this.boundHandlers.pointerdown);
    target.removeEventListener('pointerup', this.boundHandlers.pointerup);
    target.removeEventListener('pointercancel', this.boundHandlers.pointercancel);
    target.removeEventListener('pointerleave', this.boundHandlers.pointerleave);
    target.removeEventListener('blur', this.boundHandlers.blur);
    target.removeEventListener('contextmenu', this.boundHandlers.contextmenu);
    target.removeEventListener('wheel', this.boundHandlers.wheel);

    if (this.attachedWindow) {
      this.attachedWindow.removeEventListener('blur', this.boundHandlers.blur);
      this.attachedWindow = null;
    }
    if (this.attachedDocument) {
      this.attachedDocument.removeEventListener('visibilitychange', this.boundHandlers.visibilitychange);
      this.attachedDocument.removeEventListener('pointerlockchange', this.boundHandlers.pointerlockchange);
      this.attachedDocument = null;
    }
    if (typeof HTMLElement !== 'undefined' && target instanceof HTMLElement) {
      if (this.addedTabIndex && typeof target.removeAttribute === 'function') {
        target.removeAttribute('tabindex');
      }
      if (target.style) {
        if (this.savedTouchAction !== null) {
          target.style.touchAction = this.savedTouchAction;
        }
        if (this.savedCursor !== null) {
          target.style.cursor = this.savedCursor;
        }
      }
    }

    this.textInput.attachTarget(null);
    this.addedTabIndex = false;
    this.savedTouchAction = null;
    this.savedCursor = null;
    this.preventWheelDefault = true;
    this.preventContextMenu = false;
    this.clickDragThresholdPx = 6;
    this.doubleClickThresholdMs = 300;
    this.doubleClickMaxDistancePx = 8;
    this._pointerLocked = false;
    this.attachedTarget = null;
    this.clearHeldInputs();
  }

  /** Detach from DOM, clear all state, and remove all callbacks. */
  destroy(): void {
    this.detach();
    this.clearHeldInputs();
    this.resetFrame();
    this._pointerX = 0;
    this._pointerY = 0;
    this._lastKey = '';
    this._lastCode = '';
    this.lastClick = null;
    this.textInput.destroy();
    this.gamepads.destroy();
    this.actions.destroy();
    this.removeAllListeners();
  }

  // ── Internal: DOM event handlers ──────────────────────────────────

  private onDomKeyDown(e: Event): void {
    const ke = e as KeyboardEvent;
    if (ke.repeat) return;
    this.handleKeyDown(ke.code, ke.key, {
      shift: ke.shiftKey,
      ctrl: ke.ctrlKey,
      alt: ke.altKey,
      meta: ke.metaKey,
    }, false);
  }

  private onDomKeyUp(e: Event): void {
    const ke = e as KeyboardEvent;
    this.handleKeyUp(ke.code, ke.key, {
      shift: ke.shiftKey,
      ctrl: ke.ctrlKey,
      alt: ke.altKey,
      meta: ke.metaKey,
    });
  }

  private extractPointerInfo(pe: PointerEvent): PointerEventInfo {
    return {
      pointerId: pe.pointerId,
      pointerType: pe.pointerType,
      buttons: pe.buttons,
      pressure: pe.pressure,
      tiltX: pe.tiltX,
      tiltY: pe.tiltY,
      twist: (pe as PointerEvent & { twist?: number }).twist,
      width: pe.width,
      height: pe.height,
      isPrimary: pe.isPrimary,
      movementX: pe.movementX,
      movementY: pe.movementY,
      shiftKey: pe.shiftKey,
      ctrlKey: pe.ctrlKey,
      altKey: pe.altKey,
      metaKey: pe.metaKey,
    };
  }

  private onDomPointerMove(e: Event): void {
    const pe = e as PointerEvent;
    this.handlePointerMove(pe.offsetX, pe.offsetY, this.extractPointerInfo(pe));
  }

  private onDomPointerDown(e: Event): void {
    const pe = e as PointerEvent;
    this.handlePointerDown(pe.button, pe.offsetX, pe.offsetY, this.extractPointerInfo(pe));
    if (typeof HTMLElement !== 'undefined' && this.attachedTarget instanceof HTMLElement) {
      this.attachedTarget.focus();
    }
  }

  private onDomPointerUp(e: Event): void {
    const pe = e as PointerEvent;
    this.handlePointerUp(pe.button, pe.offsetX, pe.offsetY, this.extractPointerInfo(pe));
  }

  private onDomPointerCancel(e: Event): void {
    const pe = e as PointerEvent;
    if (pe.pointerType === 'touch' && pe.pointerId !== undefined) {
      this.handlePointerCancel(pe.pointerId);
    } else {
      this.clearHeldInputs();
    }
  }

  private onDomVisibilityChange(): void {
    if (
      typeof document !== 'undefined' &&
      (document.visibilityState === 'hidden' || document.hidden === true)
    ) {
      this.clearHeldInputs();
    }
  }

  private onDomWheel(e: Event): void {
    const we = e as WheelEvent;
    if (this.preventWheelDefault && typeof we.preventDefault === 'function') {
      we.preventDefault();
    }
    const scale = we.deltaMode === 1 ? 16 : we.deltaMode === 2 ? 800 : 1;
    this.handleScroll(we.deltaX * scale, we.deltaY * scale);
  }

  private onDomContextMenu(e: Event): void {
    if (this.preventContextMenu && typeof e.preventDefault === 'function') {
      e.preventDefault();
    }
    const me = e as MouseEvent;
    const x = typeof me.offsetX === 'number' ? me.offsetX : this._pointerX;
    const y = typeof me.offsetY === 'number' ? me.offsetY : this._pointerY;
    for (const fn of this.contextMenuCallbacks) {
      fn(x, y, e);
    }
  }

  private onDomPointerLockChange(): void {
    const locked = typeof document !== 'undefined' && document.pointerLockElement === this.attachedTarget;
    if (locked === this._pointerLocked) return;
    this._pointerLocked = locked;
    for (const fn of this.pointerLockCallbacks) {
      fn(locked);
    }
  }

  // ── Internal helpers ──────────────────────────────────────────────

  private syncModifiers(override?: Partial<ModifierState>): void {
    this._shift = override?.shift ?? (this.keysDown.has('ShiftLeft') || this.keysDown.has('ShiftRight'));
    this._ctrl = override?.ctrl ?? (this.keysDown.has('ControlLeft') || this.keysDown.has('ControlRight'));
    this._alt = override?.alt ?? (this.keysDown.has('AltLeft') || this.keysDown.has('AltRight'));
    this._meta = override?.meta ?? (this.keysDown.has('MetaLeft') || this.keysDown.has('MetaRight'));
  }

  private buildActivePointer(
    pointerId: number,
    button: number,
    x: number,
    y: number,
    deltaX: number,
    deltaY: number,
    info?: PointerEventInfo,
    prev?: ActivePointer,
  ): ActivePointer {
    return {
      pointerId,
      pointerType: info?.pointerType ?? prev?.pointerType ?? 'mouse',
      button,
      buttons: info?.buttons ?? prev?.buttons ?? 0,
      x,
      y,
      deltaX,
      deltaY,
      pressure: info?.pressure ?? prev?.pressure ?? 0,
      tiltX: info?.tiltX ?? prev?.tiltX ?? 0,
      tiltY: info?.tiltY ?? prev?.tiltY ?? 0,
      twist: info?.twist ?? prev?.twist ?? 0,
      width: info?.width ?? prev?.width ?? 1,
      height: info?.height ?? prev?.height ?? 1,
      isPrimary: info?.isPrimary ?? prev?.isPrimary ?? (pointerId === DEFAULT_PRIMARY_POINTER_ID),
    };
  }

  private updateGesture(resetBaseline = false): void {
    const touches: ActivePointer[] = [];
    for (const p of this.pointers.values()) {
      if (p.pointerType === 'touch') {
        touches.push(p);
        if (touches.length === 2) break;
      }
    }
    if (touches.length < 2) {
      this.touchBaseline = null;
      if (this._gesture.active) {
        this._gesture = {
          active: false,
          scaleDelta: 1,
          rotationDelta: 0,
          panX: 0,
          panY: 0,
          centerX: 0,
          centerY: 0,
        };
      }
      return;
    }

    const [a, b] = touches;
    const centerX = (a.x + b.x) * 0.5;
    const centerY = (a.y + b.y) * 0.5;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const distance = Math.max(1e-4, Math.hypot(dx, dy));
    const angle = Math.atan2(dy, dx);

    if (resetBaseline || !this.touchBaseline) {
      this.touchBaseline = { centerX, centerY, distance, angle };
      this._gesture = {
        active: true,
        scaleDelta: 1,
        rotationDelta: 0,
        panX: 0,
        panY: 0,
        centerX,
        centerY,
      };
      return;
    }

    const scaleDelta = distance / this.touchBaseline.distance;
    const rotationDelta = normalizeAngleDelta(angle - this.touchBaseline.angle);
    const panX = centerX - this.touchBaseline.centerX;
    const panY = centerY - this.touchBaseline.centerY;

    this.touchBaseline = { centerX, centerY, distance, angle };
    this._gesture = {
      active: true,
      scaleDelta,
      rotationDelta,
      panX,
      panY,
      centerX,
      centerY,
    };

    for (const fn of this.gestureCallbacks) {
      fn(this._gesture);
    }
  }

  private addCodeListener(
    map: Map<string, Set<KeyCallback>>,
    code: string,
    fn: KeyCallback,
  ): Unsubscribe {
    let set = map.get(code);
    if (!set) {
      set = new Set();
      map.set(code, set);
    }
    set.add(fn);
    return () => {
      set!.delete(fn);
      if (set!.size === 0) {
        map.delete(code);
      }
    };
  }

  private fireKeyCallbacks(map: Map<string, Set<KeyCallback>>, code: string): void {
    const exact = map.get(code);
    if (exact) {
      for (const fn of exact) {
        fn(code);
      }
    }
    const wildcard = map.get('*');
    if (wildcard) {
      for (const fn of wildcard) {
        fn(code);
      }
    }
  }
}
