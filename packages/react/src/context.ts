import { createContext, useContext } from 'react';
import type { Hyperion, WebGpuUnavailableError } from 'hyperion-engine';

export type HyperionStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface HyperionContextValue {
  readonly engine: Hyperion | null;
  readonly status: HyperionStatus;
  readonly error: WebGpuUnavailableError | Error | null;
}

export const DEFAULT_HYPERION_CONTEXT: HyperionContextValue = {
  engine: null,
  status: 'idle',
  error: null,
};

export const HyperionContext = createContext<HyperionContextValue>(DEFAULT_HYPERION_CONTEXT);

export function useHyperionContext(): HyperionContextValue {
  return useContext(HyperionContext);
}
