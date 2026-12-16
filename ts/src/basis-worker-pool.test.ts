import { afterEach, describe, expect, it, vi } from 'vitest';
import { BasisWorkerPool } from './basis-worker-pool';
import { BasisTranscoder } from './basis-transcoder';

describe('C3.4: BasisWorkerPool', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('falls back to inline BasisTranscoder when Worker global is unavailable', async () => {
    vi.stubGlobal('Worker', undefined);
    const transcodeAllMipsSpy = vi.fn().mockReturnValue([
      { level: 0, width: 64, height: 64, data: new Uint8Array(64 * 64 * 4), format: 'rgba8unorm' as GPUTextureFormat },
      { level: 1, width: 32, height: 32, data: new Uint8Array(32 * 32 * 4), format: 'rgba8unorm' as GPUTextureFormat },
    ]);
    vi.spyOn(BasisTranscoder, 'getInstance').mockResolvedValue({
      transcodeAllMips: transcodeAllMipsSpy,
    } as unknown as BasisTranscoder);

    const pool = new BasisWorkerPool({ maxWorkers: 2 });
    const mips = await pool.transcodeAllMips(new Uint8Array([1, 2, 3]), 'rgba8');
    expect(mips).toHaveLength(2);
    expect(mips[0].width).toBe(64);
    expect(mips[1].width).toBe(32);
    expect(transcodeAllMipsSpy).toHaveBeenCalledTimes(1);
    pool.destroy();
  });

  it('dispatches transcode jobs to Worker threads when available and terminates cleanly', async () => {
    const created: Array<{
      onmessage: ((ev: MessageEvent) => void) | null;
      postMessage: ReturnType<typeof vi.fn>;
      terminate: ReturnType<typeof vi.fn>;
    }> = [];
    class FakeWorker {
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: ((ev: ErrorEvent) => void) | null = null;
      terminate = vi.fn();
      postMessage = vi.fn((msg: { requestId: number }) => {
        queueMicrotask(() => {
          const buf = new Uint8Array([9, 8, 7, 6]).buffer;
          this.onmessage?.({
            data: {
              type: 'transcode-result',
              requestId: msg.requestId,
              ok: true,
              mips: [{ level: 0, width: 16, height: 16, format: 'bc7-rgba-unorm', buffer: buf }],
            },
          } as MessageEvent);
        });
      });
      constructor() {
        created.push(this);
      }
    }
    vi.stubGlobal('Worker', FakeWorker as unknown as typeof Worker);

    const pool = new BasisWorkerPool({ maxWorkers: 2 });
    const res = await pool.transcodeAllMips(new Uint8Array(32), 'bc7');
    expect(created).toHaveLength(1);
    expect(res).toHaveLength(1);
    expect([...res[0].data]).toEqual([9, 8, 7, 6]);
    pool.destroy();
    expect(created[0].terminate).toHaveBeenCalledOnce();
  });
});
