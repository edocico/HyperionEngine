import { describe, it, expect } from 'vitest';
import { ArrayBufferPool, collectUniqueTransferables } from './buffer-pool';

describe('ArrayBufferPool (P6a)', () => {
  it('rounds sizes to powers of two (>= minBucketBytes) and reuses released buffers with exact identity', () => {
    const pool = new ArrayBufferPool({ minBucketBytes: 256, maxPerBucket: 4, maxTotalBytes: 1024 * 1024 });

    const u32 = pool.acquireUint32(10); // 40 B -> bucket 256 B
    expect(u32.length).toBe(10);
    expect(u32.buffer.byteLength).toBe(256);
    expect(pool.stats.misses).toBe(1);
    expect(pool.stats.hits).toBe(0);

    const buf = u32.buffer as ArrayBuffer;
    expect(pool.release(buf)).toBe(true);
    expect(pool.stats.pooledCount).toBe(1);
    expect(pool.stats.pooledBytes).toBe(256);

    const f32 = pool.acquireFloat32(60); // 240 B -> same bucket 256 B
    expect(f32.length).toBe(60);
    expect(f32.buffer).toBe(buf);
    expect(pool.stats.hits).toBe(1);
    expect(pool.stats.pooledCount).toBe(0);
    expect(pool.stats.pooledBytes).toBe(0);
  });

  it('ignores detached, non-power-of-two, oversized, or duplicate releases', () => {
    const pool = new ArrayBufferPool({ minBucketBytes: 256, maxPerBucket: 2, maxTotalBytes: 512 });

    // Detached/empty buffer (simulated via 0-byte ArrayBuffer)
    expect(pool.release(new ArrayBuffer(0))).toBe(false);
    // Below minBucketBytes or non-power-of-two
    expect(pool.release(new ArrayBuffer(128))).toBe(false);
    expect(pool.release(new ArrayBuffer(300))).toBe(false);

    const a = pool.acquire(256);
    const b = pool.acquire(256);
    const c = pool.acquire(256);
    expect(pool.release(a)).toBe(true);
    // Duplicate release of same buffer rejected
    expect(pool.release(a)).toBe(false);
    expect(pool.release(b)).toBe(true);
    // Third buffer exceeds maxPerBucket (2) AND maxTotalBytes (512)
    expect(pool.release(c)).toBe(false);
    expect(pool.stats.pooledBytes).toBe(512);
    expect(pool.stats.pooledCount).toBe(2);

    pool.clear();
    expect(pool.stats.pooledBytes).toBe(0);
    expect(pool.stats.pooledCount).toBe(0);
  });

  it('skips detached buffers left in bucket on structuredClone/postMessage', () => {
    const pool = new ArrayBufferPool({ minBucketBytes: 256 });
    const a = pool.acquire(256);
    expect(pool.release(a)).toBe(true);

    // Detach via MessageChannel/structuredClone transfer in Node
    const cloned = structuredClone(a, { transfer: [a] });
    expect(a.byteLength).toBe(0);
    expect(cloned.byteLength).toBe(256);

    const b = pool.acquire(256);
    expect(b.byteLength).toBe(256);
    expect(b).not.toBe(a);
    expect(pool.stats.misses).toBe(2);
  });

  it('collectUniqueTransferables deduplicates buffers and omits empty/null entries', () => {
    const buf1 = new ArrayBuffer(64);
    const buf2 = new ArrayBuffer(128);
    const view1a = new Uint32Array(buf1, 0, 4);
    const view1b = new Float32Array(buf1, 16, 4);
    const empty = new ArrayBuffer(0);

    const out = collectUniqueTransferables([view1a, view1b, buf1, null, undefined, empty, buf2]);
    expect(out).toEqual([buf1, buf2]);
  });
});
