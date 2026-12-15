/// <reference lib="webworker" />

/**
 * Render Worker (Mode A only).
 * Thin worker shell wiring `self` to `createRenderWorkerRuntime()`.
 */

import { acquireWebGpuDevice, createRenderer } from "./renderer";
import { createRenderWorkerRuntime, type RenderWorkerInMessage } from "./render-worker-runtime";

const runtime = createRenderWorkerRuntime({
  post: (msg, transfer) => self.postMessage(msg, transfer ?? []),
  acquireDevice: acquireWebGpuDevice,
  createRenderer,
});

self.onmessage = (event: MessageEvent<RenderWorkerInMessage>) => {
  void runtime.onMessage(event.data);
};
