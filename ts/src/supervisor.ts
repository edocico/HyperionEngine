import {
  HEARTBEAT_W1_OFFSET,
  HEARTBEAT_W2_OFFSET,
  OVERFLOW_COUNTER_OFFSET,
} from './ring-buffer';

import type { WorkerErrorKind } from './resilience';

export interface SupervisorConfig {
  onTimeout?: (workerId: 1 | 2) => void;
  onError?: (workerId: 1 | 2, kind: WorkerErrorKind, message: string) => void;
  onModeChange?: (from: string, to: string, reason: string) => void;
  checkIntervalMs?: number;
  maxMissedBeats?: number;
  /** Monitor worker 2 (Render Worker) heartbeat in addition to worker 1 (ECS). */
  monitorRenderWorker?: boolean;
}

export interface SupervisorState {
  readonly monitorW2: boolean;
  readonly missedBeatsW1: number;
  readonly missedBeatsW2: number;
  readonly timedOutW1: boolean;
  readonly timedOutW2: boolean;
  readonly w1Restarts: number;
  readonly w2Restarts: number;
  readonly lastError: { readonly workerId: 1 | 2; readonly kind: WorkerErrorKind; readonly message: string } | null;
}

export interface SupervisorCheckOptions {
  /** Whether Worker 1 (ECS) had expected work since the last check (ticks sent or in flight). Default true. */
  readonly w1Expected?: boolean;
  /** Whether Worker 2 (Render) had expected RAF heartbeats (page visible). Default true. */
  readonly w2Expected?: boolean;
}

/**
 * Monitors Worker 1 (ECS) and optionally Worker 2 (Render, Mode A) heartbeats
 * over the SharedArrayBuffer header.
 */
const HAS_SHARED_ARRAY_BUFFER = typeof SharedArrayBuffer !== 'undefined';

function atomicLoad(view: Int32Array, index: number, shared: boolean): number {
  return shared ? Atomics.load(view, index) : view[index];
}

function atomicAdd(view: Int32Array, index: number, value: number, shared: boolean): number {
  if (shared) return Atomics.add(view, index, value);
  const prev = view[index];
  view[index] = (prev + value) | 0;
  return prev;
}

export class WorkerSupervisor {
  private header: Int32Array;
  private readonly shared: boolean;
  private lastHeartbeat: number = 0;
  private missedBeats: number = 0;
  private timedOut = false;
  private monitorW2: boolean;
  private lastHeartbeatW2: number = 0;
  private missedBeatsW2: number = 0;
  private timedOutW2 = false;
  private maxMissed: number;
  private onTimeout?: (workerId: 1 | 2) => void;
  private onError?: (workerId: 1 | 2, kind: WorkerErrorKind, message: string) => void;
  private w1Restarts = 0;
  private w2Restarts = 0;
  private lastError: { readonly workerId: 1 | 2; readonly kind: WorkerErrorKind; readonly message: string } | null = null;

  constructor(sab: SharedArrayBuffer | ArrayBuffer, config: SupervisorConfig) {
    this.shared = HAS_SHARED_ARRAY_BUFFER && sab instanceof SharedArrayBuffer;
    this.header = new Int32Array(sab, 0, 8); // 32-byte header = 8 i32 slots
    this.maxMissed = config.maxMissedBeats ?? 3;
    this.onTimeout = config.onTimeout;
    this.onError = config.onError;
    this.lastHeartbeat = atomicLoad(this.header, HEARTBEAT_W1_OFFSET, this.shared);
    this.monitorW2 = config.monitorRenderWorker === true;
    this.lastHeartbeatW2 = atomicLoad(this.header, HEARTBEAT_W2_OFFSET, this.shared);
  }

  /** Begin monitoring Render Worker (worker 2) once GPU startup has settled. */
  enableRenderWorkerMonitoring(): void {
    if (this.monitorW2) return;
    this.monitorW2 = true;
    this.timedOutW2 = false;
    this.missedBeatsW2 = 0;
    this.lastHeartbeatW2 = atomicLoad(this.header, HEARTBEAT_W2_OFFSET, this.shared);
  }

  /** Stop monitoring Render Worker (worker 2), e.g. after degrading A -> B. */
  disableRenderWorkerMonitoring(): void {
    this.monitorW2 = false;
    this.timedOutW2 = false;
    this.missedBeatsW2 = 0;
  }

  /** Record a runtime worker fault (`crash`, `timeout`, `wasm-trap`, `message-error`). */
  recordError(workerId: 1 | 2, kind: WorkerErrorKind, message: string): void {
    this.lastError = { workerId, kind, message };
    this.onError?.(workerId, kind, message);
  }

  /** Increment restart counter for the specified worker. */
  noteRestart(workerId: 1 | 2): void {
    if (workerId === 1) this.w1Restarts++;
    else this.w2Restarts++;
  }

  /** Current diagnostic snapshot of the supervisor state. */
  get state(): SupervisorState {
    return {
      monitorW2: this.monitorW2,
      missedBeatsW1: this.missedBeats,
      missedBeatsW2: this.missedBeatsW2,
      timedOutW1: this.timedOut,
      timedOutW2: this.timedOutW2,
      w1Restarts: this.w1Restarts,
      w2Restarts: this.w2Restarts,
      lastError: this.lastError,
    };
  }

  check(opts?: SupervisorCheckOptions): void {
    const w1Expected = opts?.w1Expected ?? true;
    const w2Expected = opts?.w2Expected ?? true;

    if (!this.timedOut) {
      const current = atomicLoad(this.header, HEARTBEAT_W1_OFFSET, this.shared);
      if (!w1Expected) {
        this.missedBeats = 0;
        this.lastHeartbeat = current;
      } else if (current === this.lastHeartbeat) {
        this.missedBeats++;
        if (this.missedBeats >= this.maxMissed) {
          this.timedOut = true;
          this.onTimeout?.(1);
        }
      } else {
        this.missedBeats = 0;
        this.lastHeartbeat = current;
      }
    }
    if (this.monitorW2 && !this.timedOutW2) {
      const currentW2 = atomicLoad(this.header, HEARTBEAT_W2_OFFSET, this.shared);
      if (!w2Expected) {
        this.missedBeatsW2 = 0;
        this.lastHeartbeatW2 = currentW2;
      } else if (currentW2 === this.lastHeartbeatW2) {
        this.missedBeatsW2++;
        if (this.missedBeatsW2 >= this.maxMissed) {
          this.timedOutW2 = true;
          this.onTimeout?.(2);
        }
      } else {
        this.missedBeatsW2 = 0;
        this.lastHeartbeatW2 = currentW2;
      }
    }
  }

  reset(): void {
    this.timedOut = false;
    this.missedBeats = 0;
    this.lastHeartbeat = atomicLoad(this.header, HEARTBEAT_W1_OFFSET, this.shared);
    this.timedOutW2 = false;
    this.missedBeatsW2 = 0;
    this.lastHeartbeatW2 = atomicLoad(this.header, HEARTBEAT_W2_OFFSET, this.shared);
  }

  get overflowCount(): number {
    return atomicLoad(this.header, OVERFLOW_COUNTER_OFFSET, this.shared);
  }

  incrementHeartbeat(workerIndex: number): void {
    const idx = workerIndex === 1 ? HEARTBEAT_W1_OFFSET : HEARTBEAT_W2_OFFSET;
    atomicAdd(this.header, idx, 1, this.shared);
  }
}
