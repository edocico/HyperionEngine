import type { SpriteAnimator } from './sprite-animator';

export type ParamValue = number | boolean;

export type TransitionOp =
  | '=='
  | '!='
  | '>'
  | '>='
  | '<'
  | '<='
  | 'truthy'
  | 'falsy'
  | 'trigger';

export interface TransitionCondition {
  readonly param: string;
  readonly op: TransitionOp;
  readonly value?: ParamValue;
}

export interface AnimationTransition {
  /** Source state name, or `'*'` for wildcard any-state transitions. */
  readonly from: string;
  readonly to: string;
  readonly conditions: readonly TransitionCondition[];
  readonly priority?: number;
  readonly hasExitTime?: boolean;
  /** Normalized `[0..1]` exit time when `hasExitTime` is true. Default `1.0`. */
  readonly exitTime?: number;
  readonly restartClip?: boolean;
}

export interface AnimationStateDef {
  readonly name: string;
  readonly clip: string;
  readonly speed?: number;
  readonly onEnter?: (prevState: string | null) => void;
  readonly onExit?: (nextState: string) => void;
}

/**
 * Declarative finite state machine driving a {@link SpriteAnimator} via typed
 * numeric/boolean/trigger parameters, priorities, wildcards, and exit times.
 */
export class AnimationStateMachine {
  readonly animator: SpriteAnimator;
  private readonly states = new Map<string, AnimationStateDef>();
  private readonly transitions: AnimationTransition[] = [];
  private readonly params = new Map<string, ParamValue>();
  private _currentState: string | null = null;
  private dirtySort = false;

  constructor(animator: SpriteAnimator) {
    this.animator = animator;
  }

  get currentState(): string | null {
    return this._currentState;
  }

  addState(state: AnimationStateDef): this {
    this.states.set(state.name, state);
    return this;
  }

  addTransition(transition: AnimationTransition): this {
    this.transitions.push(transition);
    this.dirtySort = true;
    return this;
  }

  setInitialState(name: string): this {
    const def = this.states.get(name);
    if (!def) throw new Error(`AnimationStateMachine: unknown state '${name}'`);
    this._currentState = name;
    this.animator.play(def.clip, { restart: true, speed: def.speed ?? 1 });
    def.onEnter?.(null);
    return this;
  }

  forceState(name: string, restart = true): this {
    const def = this.states.get(name);
    if (!def) throw new Error(`AnimationStateMachine: unknown state '${name}'`);
    const prev = this._currentState;
    if (prev !== null && prev !== name) {
      this.states.get(prev)?.onExit?.(name);
    }
    this._currentState = name;
    this.animator.play(def.clip, { restart, speed: def.speed ?? 1 });
    def.onEnter?.(prev);
    return this;
  }

  setNumber(param: string, value: number): this {
    this.params.set(param, value);
    return this;
  }

  setBool(param: string, value: boolean): this {
    this.params.set(param, value);
    return this;
  }

  setTrigger(param: string): this {
    this.params.set(param, true);
    return this;
  }

  resetTrigger(param: string): this {
    this.params.set(param, false);
    return this;
  }

  getParam(param: string): ParamValue | undefined {
    return this.params.get(param);
  }

  update(dtSeconds: number): string {
    if (this.dirtySort) {
      this.transitions.sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
      this.dirtySort = false;
    }

    // Advance underlying sprite animation first so exitTime reflects elapsed dt.
    this.animator.update(dtSeconds);

    const cur = this._currentState;
    if (cur !== null) {
      for (let i = 0; i < this.transitions.length; i++) {
        const t = this.transitions[i];
        if (t.from !== cur && t.from !== '*') continue;
        if (t.to === cur && !t.restartClip) continue;
        if (t.hasExitTime) {
          const required = t.exitTime ?? 1;
          if (!this.animator.finished && this.animator.normalizedTime < required) {
            continue;
          }
        }
        if (this.matchesConditions(t.conditions)) {
          // Consume all trigger parameters on the taken transition.
          for (let c = 0; c < t.conditions.length; c++) {
            if (t.conditions[c].op === 'trigger') {
              this.params.set(t.conditions[c].param, false);
            }
          }
          this.forceState(t.to, t.restartClip ?? true);
          break;
        }
      }
    }

    return this._currentState ?? '';
  }

  private matchesConditions(conditions: readonly TransitionCondition[]): boolean {
    for (let i = 0; i < conditions.length; i++) {
      const cond = conditions[i];
      const v = this.params.get(cond.param);
      switch (cond.op) {
        case 'trigger':
        case 'truthy':
          if (!v) return false;
          break;
        case 'falsy':
          if (v) return false;
          break;
        case '==':
          if (v !== cond.value) return false;
          break;
        case '!=':
          if (v === cond.value) return false;
          break;
        case '>':
          if (typeof v !== 'number' || typeof cond.value !== 'number' || !(v > cond.value)) return false;
          break;
        case '>=':
          if (typeof v !== 'number' || typeof cond.value !== 'number' || !(v >= cond.value)) return false;
          break;
        case '<':
          if (typeof v !== 'number' || typeof cond.value !== 'number' || !(v < cond.value)) return false;
          break;
        case '<=':
          if (typeof v !== 'number' || typeof cond.value !== 'number' || !(v <= cond.value)) return false;
          break;
      }
    }
    return true;
  }
}
