// ts/src/demo/physics-flag.ts — `?physics` harness URL flag and overlay error formatter.
import { WasmBuildError } from '../wasm-loader';

export type PhysicsFlag = '2d' | null | { invalid: string };

/**
 * Parse `?physics` from `location.search`:
 * - absent -> `null` (core build, 10 tabs)
 * - `?physics` or `?physics=2d` (case-insensitive) -> `'2d'`
 * - any other value -> `{ invalid: value }`
 */
export function physicsFlag(search: string): PhysicsFlag {
  const params = new URLSearchParams(search);
  if (!params.has('physics')) return null;
  const raw = params.get('physics') ?? '';
  if (raw === '' || raw.toLowerCase() === '2d') return '2d';
  return { invalid: raw };
}

/**
 * Format a rejected `Hyperion.create()` error for the `#overlay` banner without
 * throwing or starting any tabs (P6).
 */
export function formatOverlayError(err: unknown): string {
  if (err instanceof WasmBuildError) {
    return (
      `${err.name} [${err.build} / ${err.reason}]: ${err.message}\n` +
      `Rebuild command: npm --prefix ts run ${err.npmScript}`
    );
  }
  const name = err instanceof Error ? err.name : 'Error';
  const message = err instanceof Error ? err.message : String(err);
  return `${name}: ${message}`;
}
