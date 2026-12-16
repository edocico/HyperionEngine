import { describe, it, expect } from 'vitest';
import { CameraSyncRing } from './camera-sync-ring';

describe('CameraSyncRing (C1.5)', () => {
  it('writes and reads lock-free seqlock camera matrices by seq and latest on SAB', () => {
    const ring = new CameraSyncRing();
    const out = new Float32Array(16);

    const vp1 = new Float32Array(16);
    vp1[0] = 1.5; vp1[12] = 10;
    const vp2 = new Float32Array(16);
    vp2[0] = 2.5; vp2[12] = 20;

    ring.write(1, vp1);
    ring.write(2, vp2);

    expect(ring.readForSeq(1, out)).toBe(true);
    expect(out[0]).toBe(1.5);
    expect(out[12]).toBe(10);

    expect(ring.readForSeq(2, out)).toBe(true);
    expect(out[0]).toBe(2.5);
    expect(out[12]).toBe(20);

    expect(ring.readLatest(out)).toBe(2);
    expect(out[12]).toBe(20);
  });

  it('overwrites oldest of 8 slots on wrap-around and supports SSR plain ArrayBuffer', () => {
    const backing = new ArrayBuffer(CameraSyncRing.byteLength());
    const writer = new CameraSyncRing(backing);
    const reader = new CameraSyncRing(backing);
    const m = new Float32Array(16);
    const out = new Float32Array(16);

    for (let seq = 1; seq <= 10; seq++) {
      m[0] = seq * 10;
      writer.write(seq, m);
    }

    // Slots 1 and 2 have been overwritten by seq 9 and 10
    expect(reader.readForSeq(1, out)).toBe(false);
    expect(reader.readForSeq(10, out)).toBe(true);
    expect(out[0]).toBe(100);
    expect(reader.readLatest(out)).toBe(10);
    expect(out[0]).toBe(100);
  });
});
