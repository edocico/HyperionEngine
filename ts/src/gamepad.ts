/**
 * Gamepad API wrapper with radial/axial deadzones, analog button values,
 * per-frame edge triggers, connect/disconnect callbacks, and dual-rumble haptics.
 */

export type GamepadUnsubscribe = () => void;

export interface GamepadButtonLike {
  readonly pressed: boolean;
  readonly touched?: boolean;
  readonly value: number;
}

export interface GamepadHapticActuatorLike {
  playEffect?(
    type: string,
    params: {
      startDelay?: number;
      duration?: number;
      weakMagnitude?: number;
      strongMagnitude?: number;
    },
  ): Promise<string | void>;
}

export interface GamepadLike {
  readonly index: number;
  readonly id: string;
  readonly connected: boolean;
  readonly mapping?: string;
  readonly buttons: ArrayLike<GamepadButtonLike>;
  readonly axes: ArrayLike<number>;
  readonly vibrationActuator?: GamepadHapticActuatorLike | null;
}

export interface GamepadSnapshot {
  readonly index: number;
  readonly id: string;
  readonly mapping: string;
  readonly connected: boolean;
  readonly axes: readonly number[];
  readonly buttons: readonly number[];
}

export interface VibrateOptions {
  readonly durationMs: number;
  readonly weakMagnitude?: number;
  readonly strongMagnitude?: number;
  readonly startDelayMs?: number;
}

export interface GamepadManagerOptions {
  /** Default radial/axial deadzone in `[0, 0.99]`. Defaults to `0.15`. */
  deadzone?: number;
  /** Injectable gamepad reader for headless testing. */
  getGamepads?: () => ArrayLike<GamepadLike | null>;
}

export type GamepadEventCallback = (pad: GamepadSnapshot) => void;

/** Rescaled smooth axial deadzone in `[-1, 1]`. */
export function applyAxialDeadzone(value: number, deadzone: number): number {
  const dz = Math.max(0, Math.min(0.99, deadzone));
  const abs = Math.abs(value);
  if (!Number.isFinite(abs) || abs <= dz) return 0;
  const scaled = (abs - dz) / (1 - dz);
  return Math.sign(value) * Math.min(1, scaled);
}

/** Rescaled smooth radial deadzone for a 2D stick `(x, y)` returning unit-circle-clamped output. */
export function applyRadialDeadzone(
  x: number,
  y: number,
  deadzone: number,
): { x: number; y: number } {
  const dz = Math.max(0, Math.min(0.99, deadzone));
  if (!Number.isFinite(x) || !Number.isFinite(y)) return { x: 0, y: 0 };
  const mag = Math.hypot(x, y);
  if (mag <= dz) return { x: 0, y: 0 };
  const scaledMag = Math.min(1, (mag - dz) / (1 - dz));
  const inv = scaledMag / mag;
  return { x: x * inv, y: y * inv };
}

interface PadState {
  id: string;
  mapping: string;
  down: Set<number>;
  justPressed: Set<number>;
  justReleased: Set<number>;
  buttonValues: number[];
  axes: number[];
  rawPad: GamepadLike;
}

export class GamepadManager {
  private defaultDeadzone: number;
  private readonly perPadDeadzone = new Map<number, number>();
  private readonly readGamepads: () => ArrayLike<GamepadLike | null>;
  private readonly pads = new Map<number, PadState>();
  private readonly connectListeners = new Set<GamepadEventCallback>();
  private readonly disconnectListeners = new Set<GamepadEventCallback>();

  constructor(options: GamepadManagerOptions = {}) {
    this.defaultDeadzone = Math.max(0, Math.min(0.99, options.deadzone ?? 0.15));
    this.readGamepads = options.getGamepads ?? (() => (
      typeof navigator !== 'undefined' && typeof navigator.getGamepads === 'function'
        ? navigator.getGamepads()
        : []
    ));
  }

  /** Set the global deadzone or a per-pad override when `padIndex` is provided. */
  setDeadzone(deadzone: number, padIndex?: number): void {
    const clamped = Math.max(0, Math.min(0.99, deadzone));
    if (padIndex !== undefined) {
      this.perPadDeadzone.set(padIndex, clamped);
    } else {
      this.defaultDeadzone = clamped;
    }
  }

  getDeadzone(padIndex?: number): number {
    if (padIndex !== undefined) {
      return this.perPadDeadzone.get(padIndex) ?? this.defaultDeadzone;
    }
    return this.defaultDeadzone;
  }

  /** Poll connected gamepads, update button edge triggers and deadzoned axes. */
  poll(): void {
    let rawList: ArrayLike<GamepadLike | null> = [];
    try {
      rawList = this.readGamepads() ?? [];
    } catch {
      return;
    }
    const seen = new Set<number>();

    for (let i = 0; i < rawList.length; i++) {
      const gp = rawList[i];
      if (!gp || !gp.connected) continue;
      seen.add(gp.index);

      let state = this.pads.get(gp.index);
      const isNew = !state;
      if (!state) {
        state = {
          id: gp.id,
          mapping: gp.mapping ?? '',
          down: new Set(),
          justPressed: new Set(),
          justReleased: new Set(),
          buttonValues: [],
          axes: [],
          rawPad: gp,
        };
        this.pads.set(gp.index, state);
      }
      state.id = gp.id;
      state.mapping = gp.mapping ?? '';
      state.rawPad = gp;

      const btnCount = gp.buttons.length;
      state.buttonValues.length = btnCount;
      for (let b = 0; b < btnCount; b++) {
        const btn = gp.buttons[b];
        const pressed = Boolean(btn?.pressed);
        const val = Number.isFinite(btn?.value) ? Math.max(0, Math.min(1, btn.value)) : (pressed ? 1 : 0);
        state.buttonValues[b] = val;
        const wasDown = state.down.has(b);
        if (pressed && !wasDown) {
          state.down.add(b);
          state.justPressed.add(b);
        } else if (!pressed && wasDown) {
          state.down.delete(b);
          state.justReleased.add(b);
        }
      }

      const dz = this.getDeadzone(gp.index);
      const axisCount = gp.axes.length;
      state.axes.length = axisCount;
      // Apply radial deadzone to standard stick pairs (0,1) and (2,3); axial to any extra axes.
      let a = 0;
      while (a + 1 < axisCount && a < 4) {
        const res = applyRadialDeadzone(gp.axes[a], gp.axes[a + 1], dz);
        state.axes[a] = res.x;
        state.axes[a + 1] = res.y;
        a += 2;
      }
      for (; a < axisCount; a++) {
        state.axes[a] = applyAxialDeadzone(gp.axes[a], dz);
      }

      if (isNew) {
        const snap = this.toSnapshot(gp.index, state);
        for (const fn of this.connectListeners) {
          fn(snap);
        }
      }
    }

    for (const [idx, state] of [...this.pads.entries()]) {
      if (!seen.has(idx)) {
        this.pads.delete(idx);
        const snap = this.toSnapshot(idx, state, false);
        for (const fn of this.disconnectListeners) {
          fn(snap);
        }
      }
    }
  }

  /** Clear per-frame button edge triggers. */
  resetFrame(): void {
    for (const state of this.pads.values()) {
      state.justPressed.clear();
      state.justReleased.clear();
    }
  }

  get connectedPads(): GamepadSnapshot[] {
    const out: GamepadSnapshot[] = [];
    for (const [idx, state] of this.pads) {
      out.push(this.toSnapshot(idx, state));
    }
    return out;
  }

  getPad(index: number): GamepadSnapshot | null {
    const state = this.pads.get(index);
    return state ? this.toSnapshot(index, state) : null;
  }

  isButtonDown(padIndex: number, button: number): boolean {
    return this.pads.get(padIndex)?.down.has(button) ?? false;
  }

  isButtonJustPressed(padIndex: number, button: number): boolean {
    return this.pads.get(padIndex)?.justPressed.has(button) ?? false;
  }

  isButtonJustReleased(padIndex: number, button: number): boolean {
    return this.pads.get(padIndex)?.justReleased.has(button) ?? false;
  }

  getButtonValue(padIndex: number, button: number): number {
    return this.pads.get(padIndex)?.buttonValues[button] ?? 0;
  }

  getAxis(padIndex: number, axis: number): number {
    return this.pads.get(padIndex)?.axes[axis] ?? 0;
  }

  getStick(padIndex: number, stick: 'left' | 'right'): { x: number; y: number } {
    const state = this.pads.get(padIndex);
    if (!state) return { x: 0, y: 0 };
    const base = stick === 'right' ? 2 : 0;
    return {
      x: state.axes[base] ?? 0,
      y: state.axes[base + 1] ?? 0,
    };
  }

  /** Trigger dual-rumble haptics on `padIndex` when supported by the browser/device. */
  async vibrate(padIndex: number, opts: VibrateOptions): Promise<boolean> {
    const state = this.pads.get(padIndex);
    const actuator = state?.rawPad.vibrationActuator;
    if (!actuator || typeof actuator.playEffect !== 'function') {
      return false;
    }
    try {
      await actuator.playEffect('dual-rumble', {
        startDelay: opts.startDelayMs ?? 0,
        duration: Math.max(0, opts.durationMs),
        weakMagnitude: Math.max(0, Math.min(1, opts.weakMagnitude ?? 0.5)),
        strongMagnitude: Math.max(0, Math.min(1, opts.strongMagnitude ?? 0.5)),
      });
      return true;
    } catch {
      return false;
    }
  }

  onConnect(fn: GamepadEventCallback): GamepadUnsubscribe {
    this.connectListeners.add(fn);
    return () => {
      this.connectListeners.delete(fn);
    };
  }

  onDisconnect(fn: GamepadEventCallback): GamepadUnsubscribe {
    this.disconnectListeners.add(fn);
    return () => {
      this.disconnectListeners.delete(fn);
    };
  }

  destroy(): void {
    this.pads.clear();
    this.perPadDeadzone.clear();
    this.connectListeners.clear();
    this.disconnectListeners.clear();
  }

  private toSnapshot(index: number, state: PadState, connected = true): GamepadSnapshot {
    return {
      index,
      id: state.id,
      mapping: state.mapping,
      connected,
      axes: state.axes.slice(),
      buttons: state.buttonValues.slice(),
    };
  }
}
