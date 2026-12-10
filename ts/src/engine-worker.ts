/// <reference lib="webworker" />

/**
 * Engine Logic Worker.
 * Loads the WASM module, extracts commands from the shared ring buffer,
 * and runs the engine tick loop. After each tick, exports SoA GPU data
 * (transforms, bounds, renderMeta, texIndices) as transferable ArrayBuffers.
 */

import { extractUnread, HEARTBEAT_W1_OFFSET } from "./ring-buffer";
import type { ResolvedPhysicsConfig } from "./types";
import {
  loadEngineGlue,
  featuresOf,
  WasmBuildError,
  type WasmBuild,
} from "./wasm-loader";
import { captureRenderState, type WasmEngine } from "./worker-render-state";

type PhysicsWasmEngine = WasmEngine & {
  engine_physics_configure?: (gravity_x: number, gravity_y: number, units_per_meter: number) => boolean;
};

let wasm: PhysicsWasmEngine | null = null;
let commandBuffer: SharedArrayBuffer | null = null;

interface InitMessage {
  type: "init";
  commandBuffer: SharedArrayBuffer;
  build?: WasmBuild;
  physicsConfig?: ResolvedPhysicsConfig;
}

interface StateHashMessage {
  type: "state-hash";
  requestId: number;
}

interface TickMessage {
  type: "tick";
  dt: number;
  /** The bridge's number for this tick, echoed in `tick-done` (TickSequencer). */
  seq?: number;
  /** Producer ring write head recorded right after this tick's flush. */
  head?: number;
}

type WorkerMessage = InitMessage | TickMessage | StateHashMessage;

self.onmessage = async (event: MessageEvent<WorkerMessage>) => {
  const msg = event.data;

  switch (msg.type) {
    case "init": {
      const build: WasmBuild = msg.build ?? "core";
      try {
        const { glue } = await loadEngineGlue(build);
        const features = featuresOf(glue);
        wasm = glue as unknown as PhysicsWasmEngine;
        commandBuffer = msg.commandBuffer;

        wasm.engine_init();
        if (features.physics2d && msg.physicsConfig) {
          const { gravity, unitsPerMeter } = msg.physicsConfig;
          wasm.engine_physics_configure?.(gravity.x, gravity.y, unitsPerMeter);
        }

        self.postMessage({ type: "ready", features });
      } catch (e) {
        if (e instanceof WasmBuildError) {
          self.postMessage({
            type: "error",
            error: e.message,
            stage: "wasm-load",
            build: e.build,
            specifier: e.specifier,
            npmScript: e.npmScript,
          });
        } else {
          self.postMessage({ type: "error", error: String(e) });
        }
      }
      break;
    }

    case "state-hash": {
      // Determinism harness (Phase 16): dev-tools builds only.
      const hash = wasm?.engine_state_hash?.() ?? null;
      self.postMessage({
        type: "state-hash-result",
        requestId: msg.requestId,
        // BigInt does not survive structured clone limits in all targets —
        // ship as string, parse bridge-side.
        hash: hash === null ? null : hash.toString(),
      });
      break;
    }

    case "tick": {
      if (!wasm || !commandBuffer) return;

      const { bytes } = extractUnread(commandBuffer, msg.head);
      if (bytes.length > 0) {
        wasm.engine_push_commands(bytes);
      }
      wasm.engine_update(msg.dt);

      // Increment heartbeat for supervisor monitoring
      const header = new Int32Array(commandBuffer, 0, 8);
      Atomics.add(header, HEARTBEAT_W1_OFFSET, 1);

      const tickCount = Number(wasm.engine_tick_count());
      // One message per tick, empty world included (its renderState carries
      // no arrays and transfers nothing): see worker-render-state.ts.
      const { renderState, transfer } = captureRenderState(wasm);
      self.postMessage(
        { type: "tick-done", dt: msg.dt, seq: msg.seq, tickCount, renderState },
        transfer
      );
      break;
    }
  }
};
