const HAS_SHARED_ARRAY_BUFFER = typeof SharedArrayBuffer !== 'undefined';

export const CAMERA_SYNC_SLOTS = 8;
/** Per slot layout in i32 words: [versionSeqlock, seq, vp[16]]. */
const SLOT_I32_STRIDE = 18;
/** Header in i32 words: [latestSeq, latestSlot, reserved, reserved]. */
const HEADER_I32_WORDS = 4;
const TOTAL_BYTE_LENGTH = (HEADER_I32_WORDS + CAMERA_SYNC_SLOTS * SLOT_I32_STRIDE) * 4;

/**
 * Lock-free 8-slot seqlock ring for zero-alloc, zero-`postMessage` Main -> Render
 * Worker camera `viewProjection` synchronization in Mode A (`C1-D5`).
 *
 * Falls back cleanly to plain `ArrayBuffer` reads/writes when `SharedArrayBuffer`
 * is unavailable (e.g. SSR/Node unit tests).
 */
export class CameraSyncRing {
  readonly buffer: SharedArrayBuffer | ArrayBuffer;
  private readonly shared: boolean;
  private readonly i32: Int32Array;
  private readonly f32: Float32Array;

  static byteLength(): number {
    return TOTAL_BYTE_LENGTH;
  }

  constructor(buffer?: SharedArrayBuffer | ArrayBuffer) {
    if (buffer) {
      if (buffer.byteLength < TOTAL_BYTE_LENGTH) {
        throw new Error(`CameraSyncRing: buffer must be >= ${TOTAL_BYTE_LENGTH} bytes, got ${buffer.byteLength}`);
      }
      this.buffer = buffer;
    } else {
      this.buffer = HAS_SHARED_ARRAY_BUFFER
        ? new SharedArrayBuffer(TOTAL_BYTE_LENGTH)
        : new ArrayBuffer(TOTAL_BYTE_LENGTH);
    }
    this.shared = HAS_SHARED_ARRAY_BUFFER && this.buffer instanceof SharedArrayBuffer;
    this.i32 = new Int32Array(this.buffer);
    this.f32 = new Float32Array(this.buffer);
    if (!buffer) {
      this.i32[0] = -1;
      this.i32[1] = -1;
    }
  }

  private loadI32(idx: number): number {
    return this.shared ? Atomics.load(this.i32, idx) : this.i32[idx];
  }

  private storeI32(idx: number, val: number): void {
    if (this.shared) Atomics.store(this.i32, idx, val);
    else this.i32[idx] = val;
  }

  private addI32(idx: number, delta: number): number {
    if (this.shared) return Atomics.add(this.i32, idx, delta);
    const prev = this.i32[idx];
    this.i32[idx] = (prev + delta) | 0;
    return prev;
  }

  /** Publish a camera `viewProjection` matrix tagged with ECS tick `seq`. Zero allocations. */
  write(seq: number, viewProjection: Float32Array): void {
    const slot = ((seq >>> 0) % CAMERA_SYNC_SLOTS);
    const base = HEADER_I32_WORDS + slot * SLOT_I32_STRIDE;

    // Odd seqlock version signals writer in progress
    const curVer = this.loadI32(base);
    this.storeI32(base, (curVer + 1) | 1);
    this.i32[base + 1] = seq | 0;
    const fBase = base + 2;
    for (let i = 0; i < 16; i++) {
      this.f32[fBase + i] = viewProjection[i];
    }
    // Even seqlock version signals committed snapshot
    this.storeI32(base, ((curVer + 2) & ~1) | 0);
    this.storeI32(1, slot);
    this.storeI32(0, seq | 0);
  }

  /** Attempt a tear-free read of the camera matrix matching `seq`. Returns true on hit. */
  readForSeq(seq: number, out: Float32Array): boolean {
    const slot = ((seq >>> 0) % CAMERA_SYNC_SLOTS);
    const base = HEADER_I32_WORDS + slot * SLOT_I32_STRIDE;
    for (let attempt = 0; attempt < 4; attempt++) {
      const v1 = this.loadI32(base);
      if ((v1 & 1) !== 0) continue;
      if (this.i32[base + 1] !== (seq | 0)) return false;
      const fBase = base + 2;
      for (let i = 0; i < 16; i++) {
        out[i] = this.f32[fBase + i];
      }
      const v2 = this.loadI32(base);
      if (v1 === v2 && this.i32[base + 1] === (seq | 0)) {
        return true;
      }
    }
    return false;
  }

  /** Read the most recently written consistent matrix into `out`. Returns its `seq` or `-1` if empty. */
  readLatest(out: Float32Array): number {
    for (let attempt = 0; attempt < 4; attempt++) {
      const slot = this.loadI32(1);
      if (slot < 0 || slot >= CAMERA_SYNC_SLOTS) return -1;
      const base = HEADER_I32_WORDS + slot * SLOT_I32_STRIDE;
      const v1 = this.loadI32(base);
      if (v1 === 0 || (v1 & 1) !== 0) continue;
      const seq = this.i32[base + 1];
      const fBase = base + 2;
      for (let i = 0; i < 16; i++) {
        out[i] = this.f32[fBase + i];
      }
      const v2 = this.loadI32(base);
      if (v1 === v2) {
        return seq;
      }
    }
    void this.addI32; // keep helper symmetrical if needed
    return -1;
  }
}
