// event-bus.ts — Typed pub/sub event bus for engine & inter-plugin communication (C4.5)

export interface HyperionEventMap {
  'entity:spawned': number;
  'entity:released': number;
  'resize': { readonly width: number; readonly height: number };
  'plugin:installed': { readonly name: string };
  'plugin:uninstalled': { readonly name: string };
  'selection:changed': {
    readonly added: readonly number[];
    readonly removed: readonly number[];
    readonly selected: readonly number[];
  };
  'worker:error': import('./resilience').WorkerErrorEvent;
  'worker:recovered': import('./resilience').WorkerRecoveredEvent;
  'mode:changed': { readonly from: string; readonly to: string; readonly reason: string };
  'device:lost': { readonly reason: string };
  'device:recovered': import('./resilience').DeviceRecoveredEvent;
  'scene:loading': { readonly name: string; readonly additive: boolean };
  'scene:loaded': { readonly name: string; readonly additive: boolean };
  'scene:unloaded': { readonly name: string; readonly additive: boolean };
  'scene:paused': { readonly name: string };
  'scene:resumed': { readonly name: string };
  'scene:transition': { readonly from: string | null; readonly to: string; readonly phase: 'start' | 'end' };
  [event: string]: unknown;
}

type Listener<T = unknown> = (data: T) => void;

export class EventBus<TMap extends Record<string, unknown> = HyperionEventMap> {
  private listeners = new Map<string, Array<Listener<unknown>>>();

  on<K extends keyof TMap & string>(event: K, fn: (data: TMap[K]) => void): void {
    const list = this.listeners.get(event);
    const cb = fn as Listener<unknown>;
    if (list) list.push(cb);
    else this.listeners.set(event, [cb]);
  }

  off<K extends keyof TMap & string>(event: K, fn: (data: TMap[K]) => void): void {
    const list = this.listeners.get(event);
    if (!list) return;
    const idx = list.indexOf(fn as Listener<unknown>);
    if (idx !== -1) list.splice(idx, 1);
  }

  once<K extends keyof TMap & string>(event: K, fn: (data: TMap[K]) => void): void {
    const wrapper = (data: TMap[K]) => {
      this.off(event, wrapper);
      fn(data);
    };
    this.on(event, wrapper);
  }

  emit<K extends keyof TMap & string>(event: K, data: TMap[K]): void {
    const list = this.listeners.get(event);
    if (!list) return;
    for (const fn of [...list]) fn(data);
  }

  destroy(): void {
    this.listeners.clear();
  }
}
