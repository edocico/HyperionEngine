import type { HyperionConfig } from '../types';

export type PreferredMode = NonNullable<HyperionConfig['preferredMode']>;

/**
 * Execution mode for the verification harness, from `?mode=` (A, B, C or
 * auto). Defaults to Mode B explicitly (even though since P8a `auto` also
 * selects Mode B when WebGPU + SharedArrayBuffer are available) so `?mode=A`
 * or `?mode=auto` remain deliberate opt-ins in harness checks.
 */
export function harnessMode(search: string): PreferredMode {
  const value = new URLSearchParams(search).get('mode')?.toUpperCase();
  if (value === 'A' || value === 'B' || value === 'C') return value;
  if (value === 'AUTO') return 'auto';
  return 'B';
}
