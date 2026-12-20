declare module 'vue' {
  export type InjectionKey<T> = symbol & { readonly __brand?: T };
  export interface Ref<T = unknown> {
    value: T;
  }
  export interface ShallowRef<T = unknown> {
    value: T;
  }
  export type VNode = unknown;
  export type Slots = Record<string, ((props?: Record<string, unknown>) => VNode) | undefined>;
  export type PropType<T> = new (...args: unknown[]) => T;
  export function ref<T>(value: T): Ref<T>;
  export function shallowRef<T>(value: T): ShallowRef<T>;
  export function onMounted(fn: () => void | Promise<void>): void;
  export function onBeforeUnmount(fn: () => void): void;
  export function watch<T>(
    source: () => T,
    cb: (val: T, prev: T, onCleanup: (fn: () => void) => void) => void,
    options?: { immediate?: boolean },
  ): () => void;
  export function provide<T>(key: InjectionKey<T> | string | symbol, value: T): void;
  export function inject<T>(key: InjectionKey<T> | string | symbol, defaultValue?: T): T | undefined;
  export function h(type: unknown, props?: Record<string, unknown> | null, children?: unknown): VNode;
  export function defineComponent<P = Record<string, unknown>>(options: {
    name?: string;
    props?: Record<string, unknown>;
    emits?: readonly string[];
    setup(props: P, ctx: { emit: (ev: string, ...args: unknown[]) => void; slots: Slots; attrs: Record<string, unknown> }): () => VNode;
  }): unknown;
}
