/**
 * Recyclable power-of-two `ArrayBuffer` pool for zero-churn Worker transfers (P6a).
 *
 * Buffers returned from `postMessage` transfer rings are bucketed by power-of-two
 * byte capacity and reused across frames without triggering GC allocation churn.
 */

export interface ArrayBufferPoolOptions {
  /** Minimum bucket byte size (rounded up to a power of two; default 256 B). */
  minBucketBytes?: number;
  /** Maximum pooled buffers retained per power-of-two bucket (default 8). */
  maxPerBucket?: number;
  /** Total byte cap across all buckets (default 64 MiB). */
  maxTotalBytes?: number;
}

export interface ArrayBufferPoolStats {
  readonly hits: number;
  readonly misses: number;
  readonly pooledBytes: number;
  readonly pooledCount: number;
}

function nextPowerOfTwo(n: number): number {
  let p = 1;
  while (p < n) p *= 2;
  return p;
}

/** Deduplicate transferable `ArrayBuffer` instances while skipping empty or detached buffers. */
export function collectUniqueTransferables(
  candidates: Iterable<ArrayBuffer | ArrayBufferView | null | undefined>,
): ArrayBuffer[] {
  const seen = new Set<ArrayBuffer>();
  const out: ArrayBuffer[] = [];
  for (const item of candidates) {
    if (!item) continue;
    const buf = item instanceof ArrayBuffer ? item : item.buffer;
    if (!(buf instanceof ArrayBuffer) || buf.byteLength === 0 || seen.has(buf)) continue;
    seen.add(buf);
    out.push(buf);
  }
  return out;
}

export class ArrayBufferPool {
  private readonly minBucketBytes: number;
  private readonly maxPerBucket: number;
  private readonly maxTotalBytes: number;
  private readonly buckets = new Map<number, ArrayBuffer[]>();
  private hits = 0;
  private misses = 0;
  private pooledBytes = 0;
  private pooledCount = 0;

  constructor(options: ArrayBufferPoolOptions = {}) {
    this.minBucketBytes = Math.max(16, nextPowerOfTwo(options.minBucketBytes ?? 256));
    this.maxPerBucket = Math.max(1, options.maxPerBucket ?? 8);
    this.maxTotalBytes = Math.max(this.minBucketBytes, options.maxTotalBytes ?? 64 * 1024 * 1024);
  }

  get stats(): ArrayBufferPoolStats {
    return {
      hits: this.hits,
      misses: this.misses,
      pooledBytes: this.pooledBytes,
      pooledCount: this.pooledCount,
    };
  }

  /** Acquire an `ArrayBuffer` with at least `minBytes` capacity (0 bytes returns a 0-byte buffer). */
  acquire(minBytes: number): ArrayBuffer {
    if (minBytes <= 0) return new ArrayBuffer(0);
    const bucketBytes = Math.max(this.minBucketBytes, nextPowerOfTwo(minBytes));
    const list = this.buckets.get(bucketBytes);
    while (list && list.length > 0) {
      const buf = list.pop()!;
      if (buf.byteLength === 0) {
        // Buffer was transferred elsewhere without calling release; subtract stale tracked bytes.
        this.pooledBytes -= bucketBytes;
        this.pooledCount--;
        continue;
      }
      this.pooledBytes -= buf.byteLength;
      this.pooledCount--;
      this.hits++;
      return buf;
    }
    this.misses++;
    return new ArrayBuffer(bucketBytes);
  }

  /** Acquire a `Float32Array` of exact logical `length` backed by a pooled `ArrayBuffer`. */
  acquireFloat32(length: number): Float32Array<ArrayBuffer> {
    if (length <= 0) return new Float32Array(0);
    return new Float32Array(this.acquire(length * 4), 0, length);
  }

  /** Acquire a `Uint32Array` of exact logical `length` backed by a pooled `ArrayBuffer`. */
  acquireUint32(length: number): Uint32Array<ArrayBuffer> {
    if (length <= 0) return new Uint32Array(0);
    return new Uint32Array(this.acquire(length * 4), 0, length);
  }

  /** Return a power-of-two `ArrayBuffer` to the pool. Returns false if rejected/ignored. */
  release(buffer: ArrayBuffer): boolean {
    if (!(buffer instanceof ArrayBuffer)) return false;
    const size = buffer.byteLength;
    if (size < this.minBucketBytes || (size & (size - 1)) !== 0) return false;
    if (this.pooledBytes + size > this.maxTotalBytes) return false;
    let list = this.buckets.get(size);
    if (!list) {
      list = [];
      this.buckets.set(size, list);
    }
    if (list.length >= this.maxPerBucket || list.includes(buffer)) return false;
    list.push(buffer);
    this.pooledBytes += size;
    this.pooledCount++;
    return true;
  }

  /** Release multiple buffers back into the pool, returning the count accepted. */
  releaseAll(buffers: Iterable<ArrayBuffer>): number {
    let accepted = 0;
    for (const buf of buffers) {
      if (this.release(buf)) accepted++;
    }
    return accepted;
  }

  clear(): void {
    this.buckets.clear();
    this.pooledBytes = 0;
    this.pooledCount = 0;
  }
}
