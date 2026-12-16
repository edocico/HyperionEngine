import {
  BasisTranscoder,
  type TranscodeMipResult,
  type TranscodeTarget,
} from './basis-transcoder';

interface WorkerMipPayload {
  level: number;
  width: number;
  height: number;
  format: GPUTextureFormat;
  buffer: ArrayBuffer;
}

type BasisWorkerResponse =
  | { type: 'transcode-result'; requestId: number; ok: true; mips: WorkerMipPayload[] }
  | { type: 'transcode-result'; requestId: number; ok: false; error: string };

interface PoolWorkerSlot {
  worker: Worker;
  busy: number;
}

interface PendingJob {
  resolve: (mips: TranscodeMipResult[]) => void;
  reject: (err: Error) => void;
  slotIndex: number;
}

/**
 * Bounded Web Worker pool for KTX2 Basis Universal transcoding with automatic
 * inline fallback in Workerless environments (Node SSR, Web Workers lacking nested Worker).
 */
export class BasisWorkerPool {
  private readonly maxWorkers: number;
  private readonly slots: PoolWorkerSlot[] = [];
  private readonly pending = new Map<number, PendingJob>();
  private nextRequestId = 1;
  private workerBroken = false;
  private destroyed = false;

  constructor(opts?: { maxWorkers?: number }) {
    const hw = typeof navigator !== 'undefined' && typeof navigator.hardwareConcurrency === 'number'
      ? navigator.hardwareConcurrency
      : 2;
    this.maxWorkers = Math.max(1, opts?.maxWorkers ?? Math.min(4, hw));
  }

  private ensureWorkerSlot(): number | null {
    if (this.workerBroken || typeof Worker === 'undefined') return null;

    if (this.slots.length < this.maxWorkers) {
      let idleIdx = -1;
      for (let i = 0; i < this.slots.length; i++) {
        if (this.slots[i].busy === 0) {
          idleIdx = i;
          break;
        }
      }
      if (idleIdx !== -1) return idleIdx;

      try {
        const worker = new Worker(new URL('./basis-worker.ts', import.meta.url), { type: 'module' });
        const slotIndex = this.slots.length;
        const slot: PoolWorkerSlot = { worker, busy: 0 };
        worker.onmessage = (ev: MessageEvent<BasisWorkerResponse>) => {
          const msg = ev.data;
          if (!msg || msg.type !== 'transcode-result') return;
          const job = this.pending.get(msg.requestId);
          if (!job) return;
          this.pending.delete(msg.requestId);
          slot.busy = Math.max(0, slot.busy - 1);
          if (msg.ok) {
            job.resolve(
              msg.mips.map((m) => ({
                level: m.level,
                width: m.width,
                height: m.height,
                format: m.format,
                data: new Uint8Array(m.buffer),
              })),
            );
          } else {
            job.reject(new Error(msg.error));
          }
        };
        worker.onerror = (ev: ErrorEvent) => {
          const message = ev.message || 'Basis worker execution error';
          for (const [reqId, job] of this.pending.entries()) {
            if (job.slotIndex === slotIndex) {
              this.pending.delete(reqId);
              job.reject(new Error(message));
            }
          }
          slot.busy = 0;
        };
        this.slots.push(slot);
        return slotIndex;
      } catch {
        this.workerBroken = true;
        return null;
      }
    }

    let bestIdx = 0;
    for (let i = 1; i < this.slots.length; i++) {
      if (this.slots[i].busy < this.slots[bestIdx].busy) bestIdx = i;
    }
    return bestIdx;
  }

  /**
   * Transcode every mip level of `fileData` into `target`.
   * Sends a cloned transferable buffer when dispatched to a Worker so caller
   * memory stays intact.
   */
  async transcodeAllMips(fileData: Uint8Array, target: TranscodeTarget): Promise<TranscodeMipResult[]> {
    if (this.destroyed) {
      throw new Error('BasisWorkerPool has been destroyed');
    }

    const slotIndex = this.ensureWorkerSlot();
    if (slotIndex === null) {
      const transcoder = await BasisTranscoder.getInstance();
      if (typeof transcoder.transcodeAllMips === 'function') {
        return transcoder.transcodeAllMips(fileData, target);
      }
      const single = transcoder.transcode(fileData, target);
      return [{ level: 0, ...single }];
    }

    const requestId = this.nextRequestId++;
    const slot = this.slots[slotIndex];
    const transferCopy = fileData.slice();
    return new Promise<TranscodeMipResult[]>((resolve, reject) => {
      slot.busy++;
      this.pending.set(requestId, { resolve, reject, slotIndex });
      slot.worker.postMessage(
        { type: 'transcode', requestId, fileBuffer: transferCopy.buffer, target },
        [transferCopy.buffer],
      );
    });
  }

  destroy(): void {
    this.destroyed = true;
    for (const job of this.pending.values()) {
      job.reject(new Error('BasisWorkerPool destroyed'));
    }
    this.pending.clear();
    for (const slot of this.slots) {
      slot.worker.terminate();
    }
    this.slots.length = 0;
  }
}
