declare module 'react' {
  export type ReactNode = unknown;
  export type CSSProperties = Record<string, string | number | undefined>;
  export type DependencyList = readonly unknown[];
  export type RefObject<T> = { current: T | null };
  export type MutableRefObject<T> = { current: T };
  export interface Context<T> {
    Provider: (props: { value: T; children?: ReactNode }) => ReactNode;
  }
  export function createContext<T>(defaultValue: T): Context<T>;
  export function useContext<T>(context: Context<T>): T;
  export function useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void];
  export function useEffect(effect: () => void | (() => void), deps?: DependencyList): void;
  export function useRef<T>(initial: T): MutableRefObject<T>;
  export function useMemo<T>(factory: () => T, deps: DependencyList): T;
  export function useSyncExternalStore<T>(
    subscribe: (onStoreChange: () => void) => () => void,
    getSnapshot: () => T,
    getServerSnapshot?: () => T,
  ): T;
  export function createElement(
    type: unknown,
    props?: Record<string, unknown> | null,
    ...children: ReactNode[]
  ): ReactNode;
}
