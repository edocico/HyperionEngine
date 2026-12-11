/// <reference lib="webworker" />

/**
 * Engine Logic Worker shell: binds `self.postMessage` and `loadEngineGlue` to
 * `createEngineWorkerRuntime` (`engine-worker-runtime.ts`).
 */

import { loadEngineGlue } from './wasm-loader';
import {
  createEngineWorkerRuntime,
  type EngineWorkerInMessage,
} from './engine-worker-runtime';

const runtime = createEngineWorkerRuntime({
  post: (msg, transfer) => self.postMessage(msg, transfer ?? []),
  loadWasm: loadEngineGlue,
});

self.onmessage = (event: MessageEvent<EngineWorkerInMessage>) => {
  runtime.onMessage(event.data).catch((e) => {
    self.postMessage({ type: 'error', error: e instanceof Error ? e.message : String(e) });
  });
};
