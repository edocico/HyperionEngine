/**
 * Priority-based Action Mapping with context consumption, virtual 1D/2D axes,
 * runtime rebinding, JSON export/import, and single-consume input buffering.
 */

import type { GamepadManager } from './gamepad';

export type InputBinding =
  | { readonly type: 'key'; readonly code: string }
  | { readonly type: 'logicalKey'; readonly key: string }
  | { readonly type: 'pointer'; readonly button: number }
  | { readonly type: 'gamepadButton'; readonly button: number; readonly padIndex?: number }
  | {
      readonly type: 'gamepadAxis';
      readonly axis: number;
      readonly direction: -1 | 1;
      readonly threshold?: number;
      readonly padIndex?: number;
    };

export interface Axis1DSpec {
  readonly positive: readonly InputBinding[];
  readonly negative: readonly InputBinding[];
  readonly analogAxis?: { readonly axis: number; readonly padIndex?: number; readonly invert?: boolean };
}

export interface Axis2DSpec {
  readonly left: readonly InputBinding[];
  readonly right: readonly InputBinding[];
  readonly up: readonly InputBinding[];
  readonly down: readonly InputBinding[];
  readonly stick?: { readonly stick: 'left' | 'right'; readonly padIndex?: number; readonly invertY?: boolean };
}

export interface ActionContextOptions {
  readonly priority?: number;
  readonly consume?: boolean;
  readonly enabled?: boolean;
}

export interface SerializedActionMap {
  readonly contexts: Record<string, {
    readonly priority: number;
    readonly consume: boolean;
    readonly enabled: boolean;
    readonly actions: Record<string, InputBinding[]>;
    readonly axes1D: Record<string, Axis1DSpec>;
    readonly axes2D: Record<string, Axis2DSpec>;
  }>;
}

export interface ActionInputSource {
  isKeyDown(code: string): boolean;
  isKeyJustPressed(code: string): boolean;
  isKeyJustReleased(code: string): boolean;
  isLogicalKeyDown(key: string): boolean;
  isLogicalKeyJustPressed(key: string): boolean;
  isLogicalKeyJustReleased(key: string): boolean;
  isPointerDown(button: number): boolean;
  isPointerJustPressed(button: number): boolean;
  isPointerJustReleased(button: number): boolean;
  readonly gamepads: GamepadManager;
}

interface ContextEntry {
  readonly name: string;
  priority: number;
  consume: boolean;
  enabled: boolean;
  readonly actions: Map<string, InputBinding[]>;
  readonly axes1D: Map<string, Axis1DSpec>;
  readonly axes2D: Map<string, Axis2DSpec>;
}

function bindingKey(b: InputBinding): string {
  switch (b.type) {
    case 'key':
      return `k:${b.code}`;
    case 'logicalKey':
      return `lk:${b.key}`;
    case 'pointer':
      return `p:${b.button}`;
    case 'gamepadButton':
      return `gb:${b.padIndex ?? '*'}:${b.button}`;
    case 'gamepadAxis':
      return `ga:${b.padIndex ?? '*'}:${b.axis}:${b.direction}`;
  }
}

function nowMsFallback(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export class ActionMap {
  private readonly source: ActionInputSource;
  private readonly contexts = new Map<string, ContextEntry>();
  private readonly contextStack: string[] = [];
  private readonly pressedAtMs = new Map<string, number>();
  private lastNowMs = 0;

  constructor(source: ActionInputSource) {
    this.source = source;
  }

  defineContext(name: string, opts: ActionContextOptions = {}): void {
    const existing = this.contexts.get(name);
    if (existing) {
      if (opts.priority !== undefined) existing.priority = opts.priority;
      if (opts.consume !== undefined) existing.consume = opts.consume;
      if (opts.enabled !== undefined) existing.enabled = opts.enabled;
      return;
    }
    this.contexts.set(name, {
      name,
      priority: opts.priority ?? 0,
      consume: opts.consume ?? false,
      enabled: opts.enabled ?? true,
      actions: new Map(),
      axes1D: new Map(),
      axes2D: new Map(),
    });
  }

  pushContext(name: string, priority?: number): void {
    if (!this.contexts.has(name)) {
      this.defineContext(name, { priority: priority ?? (this.contextStack.length + 1) * 10 });
    } else if (priority !== undefined) {
      this.contexts.get(name)!.priority = priority;
    }
    const idx = this.contextStack.indexOf(name);
    if (idx !== -1) this.contextStack.splice(idx, 1);
    this.contextStack.push(name);
    this.contexts.get(name)!.enabled = true;
  }

  popContext(name?: string): string | undefined {
    if (this.contextStack.length === 0) return undefined;
    if (name === undefined) {
      const top = this.contextStack.pop()!;
      const ctx = this.contexts.get(top);
      if (ctx) ctx.enabled = false;
      return top;
    }
    const idx = this.contextStack.indexOf(name);
    if (idx === -1) return undefined;
    this.contextStack.splice(idx, 1);
    const ctx = this.contexts.get(name);
    if (ctx) ctx.enabled = false;
    return name;
  }

  setContextEnabled(name: string, enabled: boolean): void {
    const ctx = this.contexts.get(name);
    if (ctx) ctx.enabled = enabled;
  }

  get activeContexts(): string[] {
    return this.orderedActiveContexts().map((c) => c.name);
  }

  bindAction(context: string, action: string, bindings: readonly InputBinding[]): void {
    const ctx = this.ensureContext(context);
    ctx.actions.set(action, [...bindings]);
  }

  rebindAction(context: string, action: string, bindings: readonly InputBinding[]): void {
    this.bindAction(context, action, bindings);
  }

  unbindAction(context: string, action: string): void {
    this.contexts.get(context)?.actions.delete(action);
  }

  bindAxis1D(context: string, name: string, spec: Axis1DSpec): void {
    const ctx = this.ensureContext(context);
    ctx.axes1D.set(name, {
      positive: [...spec.positive],
      negative: [...spec.negative],
      ...(spec.analogAxis ? { analogAxis: { ...spec.analogAxis } } : {}),
    });
  }

  bindAxis2D(context: string, name: string, spec: Axis2DSpec): void {
    const ctx = this.ensureContext(context);
    ctx.axes2D.set(name, {
      left: [...spec.left],
      right: [...spec.right],
      up: [...spec.up],
      down: [...spec.down],
      ...(spec.stick ? { stick: { ...spec.stick } } : {}),
    });
  }

  /** Record press timestamps for input buffering. Called automatically at preTick. */
  update(nowMs = nowMsFallback()): void {
    this.lastNowMs = nowMs;
    const seenActions = new Set<string>();
    const consumedBindings = new Set<string>();

    for (const ctx of this.orderedActiveContexts()) {
      for (const [action, bindings] of ctx.actions) {
        if (seenActions.has(action)) continue;
        let active = false;
        let justPressed = false;
        for (const b of bindings) {
          if (consumedBindings.has(bindingKey(b))) continue;
          if (this.evalBindingValue(b) > 0) active = true;
          if (this.evalBindingJustPressed(b)) justPressed = true;
        }
        if (justPressed) {
          this.pressedAtMs.set(action, nowMs);
        }
        if (ctx.consume && active) {
          seenActions.add(action);
          for (const b of bindings) {
            consumedBindings.add(bindingKey(b));
          }
        }
      }
    }
  }

  isActionDown(name: string): boolean {
    return this.resolveAction(name, 'down') > 0;
  }

  isActionJustPressed(name: string): boolean {
    return this.resolveAction(name, 'justPressed') > 0;
  }

  isActionJustReleased(name: string): boolean {
    return this.resolveAction(name, 'justReleased') > 0;
  }

  getActionValue(name: string): number {
    return this.resolveAction(name, 'value');
  }

  /** Whether `name` was pressed within the last `windowMs` milliseconds (without consuming). */
  isActionBuffered(name: string, windowMs: number, nowMs = this.lastNowMs || nowMsFallback()): boolean {
    const t = this.pressedAtMs.get(name);
    if (t === undefined) return false;
    return nowMs - t >= 0 && nowMs - t <= windowMs;
  }

  /** Returns `true` once if `name` is buffered within `windowMs`, clearing the buffered press. */
  consumeBufferedAction(name: string, windowMs: number, nowMs = this.lastNowMs || nowMsFallback()): boolean {
    if (!this.isActionBuffered(name, windowMs, nowMs)) return false;
    this.pressedAtMs.delete(name);
    return true;
  }

  getAxis(name: string): number {
    const consumedBindings = new Set<string>();
    for (const ctx of this.orderedActiveContexts()) {
      const spec = ctx.axes1D.get(name);
      if (spec) {
        let pos = 0;
        let neg = 0;
        for (const b of spec.positive) {
          if (!consumedBindings.has(bindingKey(b))) pos = Math.max(pos, this.evalBindingValue(b));
        }
        for (const b of spec.negative) {
          if (!consumedBindings.has(bindingKey(b))) neg = Math.max(neg, this.evalBindingValue(b));
        }
        let val = pos - neg;
        if (spec.analogAxis) {
          const raw = this.source.gamepads.getAxis(spec.analogAxis.padIndex ?? 0, spec.analogAxis.axis);
          const signed = spec.analogAxis.invert ? -raw : raw;
          if (Math.abs(signed) > Math.abs(val)) val = signed;
        }
        return Math.max(-1, Math.min(1, val));
      }
      if (ctx.consume) {
        this.markConsumed(ctx, consumedBindings);
      }
    }
    return 0;
  }

  getAxis2D(name: string): { x: number; y: number } {
    const consumedBindings = new Set<string>();
    for (const ctx of this.orderedActiveContexts()) {
      const spec = ctx.axes2D.get(name);
      if (spec) {
        const evalMax = (list: readonly InputBinding[]) => {
          let m = 0;
          for (const b of list) {
            if (!consumedBindings.has(bindingKey(b))) m = Math.max(m, this.evalBindingValue(b));
          }
          return m;
        };
        let x = evalMax(spec.right) - evalMax(spec.left);
        let y = evalMax(spec.up) - evalMax(spec.down);
        if (spec.stick) {
          const stick = this.source.gamepads.getStick(spec.stick.padIndex ?? 0, spec.stick.stick);
          const sy = spec.stick.invertY ? -stick.y : stick.y;
          if (Math.hypot(stick.x, sy) > Math.hypot(x, y)) {
            x = stick.x;
            y = sy;
          }
        }
        const len = Math.hypot(x, y);
        if (len > 1) {
          x /= len;
          y /= len;
        }
        return { x, y };
      }
      if (ctx.consume) {
        this.markConsumed(ctx, consumedBindings);
      }
    }
    return { x: 0, y: 0 };
  }

  exportBindings(): SerializedActionMap {
    const contexts: SerializedActionMap['contexts'] = {};
    for (const [name, ctx] of this.contexts) {
      const actions: Record<string, InputBinding[]> = {};
      for (const [a, b] of ctx.actions) actions[a] = b.map((x) => ({ ...x }));
      const axes1D: Record<string, Axis1DSpec> = {};
      for (const [a, s] of ctx.axes1D) axes1D[a] = { ...s, positive: [...s.positive], negative: [...s.negative] };
      const axes2D: Record<string, Axis2DSpec> = {};
      for (const [a, s] of ctx.axes2D) {
        axes2D[a] = {
          ...s,
          left: [...s.left],
          right: [...s.right],
          up: [...s.up],
          down: [...s.down],
        };
      }
      contexts[name] = {
        priority: ctx.priority,
        consume: ctx.consume,
        enabled: ctx.enabled,
        actions,
        axes1D,
        axes2D,
      };
    }
    return { contexts };
  }

  importBindings(data: SerializedActionMap): void {
    this.contexts.clear();
    this.contextStack.length = 0;
    for (const [name, raw] of Object.entries(data.contexts)) {
      this.defineContext(name, {
        priority: raw.priority,
        consume: raw.consume,
        enabled: raw.enabled,
      });
      for (const [action, bindings] of Object.entries(raw.actions)) {
        this.bindAction(name, action, bindings);
      }
      for (const [axis, spec] of Object.entries(raw.axes1D)) {
        this.bindAxis1D(name, axis, spec);
      }
      for (const [axis, spec] of Object.entries(raw.axes2D)) {
        this.bindAxis2D(name, axis, spec);
      }
    }
  }

  clearBuffers(): void {
    this.pressedAtMs.clear();
  }

  destroy(): void {
    this.contexts.clear();
    this.contextStack.length = 0;
    this.pressedAtMs.clear();
  }

  private ensureContext(name: string): ContextEntry {
    let ctx = this.contexts.get(name);
    if (!ctx) {
      this.defineContext(name, { priority: 0, consume: false, enabled: true });
      ctx = this.contexts.get(name)!;
    }
    return ctx;
  }

  private orderedActiveContexts(): ContextEntry[] {
    const active: ContextEntry[] = [];
    for (const ctx of this.contexts.values()) {
      if (ctx.enabled) active.push(ctx);
    }
    active.sort((a, b) => b.priority - a.priority);
    return active;
  }

  private markConsumed(ctx: ContextEntry, out: Set<string>): void {
    for (const bindings of ctx.actions.values()) {
      for (const b of bindings) {
        if (this.evalBindingValue(b) > 0) out.add(bindingKey(b));
      }
    }
  }

  private resolveAction(name: string, mode: 'down' | 'justPressed' | 'justReleased' | 'value'): number {
    const consumedBindings = new Set<string>();
    for (const ctx of this.orderedActiveContexts()) {
      const bindings = ctx.actions.get(name);
      if (bindings) {
        let best = 0;
        for (const b of bindings) {
          if (consumedBindings.has(bindingKey(b))) continue;
          const v = mode === 'justPressed'
            ? (this.evalBindingJustPressed(b) ? 1 : 0)
            : mode === 'justReleased'
              ? (this.evalBindingJustReleased(b) ? 1 : 0)
              : this.evalBindingValue(b);
          if (v > best) best = v;
        }
        if (best > 0) return best;
        if (ctx.consume) return 0;
      }
      if (ctx.consume) {
        this.markConsumed(ctx, consumedBindings);
      }
    }
    return 0;
  }

  private evalBindingValue(b: InputBinding): number {
    switch (b.type) {
      case 'key':
        return this.source.isKeyDown(b.code) ? 1 : 0;
      case 'logicalKey':
        return this.source.isLogicalKeyDown(b.key) ? 1 : 0;
      case 'pointer':
        return this.source.isPointerDown(b.button) ? 1 : 0;
      case 'gamepadButton': {
        if (b.padIndex !== undefined) {
          return this.source.gamepads.getButtonValue(b.padIndex, b.button);
        }
        let best = 0;
        for (const pad of this.source.gamepads.connectedPads) {
          best = Math.max(best, this.source.gamepads.getButtonValue(pad.index, b.button));
        }
        return best;
      }
      case 'gamepadAxis': {
        const thresh = b.threshold ?? 0.25;
        const evalPad = (padIdx: number) => {
          const v = this.source.gamepads.getAxis(padIdx, b.axis) * b.direction;
          return v >= thresh ? Math.min(1, v) : 0;
        };
        if (b.padIndex !== undefined) return evalPad(b.padIndex);
        let best = 0;
        for (const pad of this.source.gamepads.connectedPads) {
          best = Math.max(best, evalPad(pad.index));
        }
        return best;
      }
    }
  }

  private evalBindingJustPressed(b: InputBinding): boolean {
    switch (b.type) {
      case 'key':
        return this.source.isKeyJustPressed(b.code);
      case 'logicalKey':
        return this.source.isLogicalKeyJustPressed(b.key);
      case 'pointer':
        return this.source.isPointerJustPressed(b.button);
      case 'gamepadButton':
        if (b.padIndex !== undefined) {
          return this.source.gamepads.isButtonJustPressed(b.padIndex, b.button);
        }
        return this.source.gamepads.connectedPads.some((p) =>
          this.source.gamepads.isButtonJustPressed(p.index, b.button),
        );
      case 'gamepadAxis':
        return false;
    }
  }

  private evalBindingJustReleased(b: InputBinding): boolean {
    switch (b.type) {
      case 'key':
        return this.source.isKeyJustReleased(b.code);
      case 'logicalKey':
        return this.source.isLogicalKeyJustReleased(b.key);
      case 'pointer':
        return this.source.isPointerJustReleased(b.button);
      case 'gamepadButton':
        if (b.padIndex !== undefined) {
          return this.source.gamepads.isButtonJustReleased(b.padIndex, b.button);
        }
        return this.source.gamepads.connectedPads.some((p) =>
          this.source.gamepads.isButtonJustReleased(p.index, b.button),
        );
      case 'gamepadAxis':
        return false;
    }
  }
}
