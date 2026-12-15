import {
  HEARTBEAT_W1_OFFSET,
  HEARTBEAT_W2_OFFSET,
  OVERFLOW_COUNTER_OFFSET,
} from './ring-buffer';

export interface SupervisorConfig {
  onTimeout?: (workerId: 1 | 2) => void;
  onModeChange?: (from: string, to: string, reason: string) => void;
  checkIntervalMs?: number;
  maxMissedBeats?: number;
  /** Monitor worker 2 (Render Worker) heartbeat in addition to worker 1 (ECS). */
  monitorRenderWorker?: boolean;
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
export class WorkerSupervisor {
  private header: Int32Array;
  private lastHeartbeat: number = 0;
  private missedBeats: number = 0;
  private timedOut = false;
  private monitorW2: boolean;
  private lastHeartbeatW2: number = 0;
  private missedBeatsW2: number = 0;
  private timedOutW2 = false;
  private maxMissed: number;
  private onTimeout?: (workerId: 1 | 2) => void;

  constructor(sab: SharedArrayBuffer, config: SupervisorConfig) {
    this.header = new Int32Array(sab, 0, 8); // 32-byte header = 8 i32 slots
    this.maxMissed = config.maxMissedBeats ?? 3;
    this.onTimeout = config.onTimeout;
    this.lastHeartbeat = Atomics.load(this.header, HEARTBEAT_W1_OFFSET);
    this.monitorW2 = config.monitorRenderWorker === true;
    this.lastHeartbeatW2 = Atomics.load(this.header, HEARTBEAT_W2_OFFSET);
  }

  /** Begin monitoring Render Worker (worker 2) once GPU startup has settled. */
  enableRenderWorkerMonitoring(): void {
    if (this.monitorW2) return;
    this.monitorW2 = true;
    this.timedOutW2 = false;
    this.missedBeatsW2 = 0;
    this.lastHeartbeatW2 = Atomics.load(this.header, HEARTBEAT_W2_OFFSET);
  }

  check(opts?: SupervisorCheckOptions): void {
    const w1Expected = opts?.w1Expected ?? true;
    const w2Expected = opts?.w2Expected ?? true;

    if (!this.timedOut) {
      const current = Atomics.load(this.header, HEARTBEAT_W1_OFFSET);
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
      const currentW2 = Atomics.load(this.header, HEARTBEAT_W2_OFFSET);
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
    this.lastHeartbeat = Atomics.load(this.header, HEARTBEAT_W1_OFFSET);
    this.timedOutW2 = false;
    this.missedBeatsW2 = 0;
    this.lastHeartbeatW2 = Atomics.load(this.header, HEARTBEAT_W2_OFFSET);
  }

  get overflowCount(): number {
    return Atomics.load(this.header, OVERFLOW_COUNTER_OFFSET);
  }

  incrementHeartbeat(workerIndex: number): void {
    const idx = workerIndex === 1 ? HEARTBEAT_W1_OFFSET : HEARTBEAT_W2_OFFSET;
    Atomics.add(this.header, idx, 1);
  }
}
