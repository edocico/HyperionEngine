export interface HmrRendererSink {
  offerPiece(name: string, source: string): void;
  recompilePass(passName: string, source: string): void;
}

const hmrSinks = new Set<HmrRendererSink>();

/**
 * Register a live renderer's HMR callbacks and return an unsubscribe callback
 * called from `renderer.destroy()` so disposed renderers are never retained.
 */
export function registerHmrSink(sink: HmrRendererSink): () => void {
  hmrSinks.add(sink);
  return () => {
    hmrSinks.delete(sink);
  };
}

/** Dispatch a primitive WGSL piece update to all currently live renderers. */
export function dispatchHmrPiece(name: string, source: string): void {
  for (const sink of hmrSinks) {
    sink.offerPiece(name, source);
  }
}

/** Dispatch a pass WGSL update to all currently live renderers. */
export function dispatchHmrPass(passName: string, source: string): void {
  for (const sink of hmrSinks) {
    sink.recompilePass(passName, source);
  }
}

/** @internal Test helper to reset module-level HMR sink registrations. */
export function _resetHmrSinksForTest(): void {
  hmrSinks.clear();
}
