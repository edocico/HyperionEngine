import { describe, it, expect } from 'vitest';
import { parseTLV, COMPONENT_NAMES } from './tlv-parser';

describe('TLV Parser', () => {
  it('parses a single Position component', () => {
    const buf = new Uint8Array(15);
    buf[0] = 1; // Position
    buf[1] = 12; buf[2] = 0; // len=12 LE
    const dv = new DataView(buf.buffer);
    dv.setFloat32(3, 5.0, true);
    dv.setFloat32(7, 10.0, true);
    dv.setFloat32(11, 15.0, true);
    const components = parseTLV(buf);
    expect(components).toHaveLength(1);
    expect(components[0].type).toBe(1);
    expect(components[0].name).toBe('Position');
    expect(components[0].values).toEqual({ x: 5, y: 10, z: 15 });
  });

  it('parses Active marker (zero-length data)', () => {
    const buf = new Uint8Array(3);
    buf[0] = 11; buf[1] = 0; buf[2] = 0;
    const components = parseTLV(buf);
    expect(components).toHaveLength(1);
    expect(components[0].name).toBe('Active');
  });

  it('parses multiple components sequentially', () => {
    const buf = new Uint8Array(18);
    buf[0] = 1; buf[1] = 12; buf[2] = 0;
    const dv = new DataView(buf.buffer);
    dv.setFloat32(3, 1.0, true);
    dv.setFloat32(7, 2.0, true);
    dv.setFloat32(11, 3.0, true);
    buf[15] = 11; buf[16] = 0; buf[17] = 0;
    const components = parseTLV(buf);
    expect(components).toHaveLength(2);
  });

  it('COMPONENT_NAMES covers all types 1-22', () => {
    for (let i = 1; i <= 22; i++) {
      expect(COMPONENT_NAMES[i]).toBeDefined();
    }
  });

  it('parses TLV types 16..=22 (Transform2D, Depth, Transparent, OverflowChildren, LightFlags, Hidden, BoundsOverride)', () => {
    const parts: number[] = [];
    const pushEntry = (type: number, bytes: number[]) => {
      parts.push(type, bytes.length & 0xff, (bytes.length >> 8) & 0xff, ...bytes);
    };
    const f32 = (v: number) => {
      const b = new ArrayBuffer(4);
      new DataView(b).setFloat32(0, v, true);
      return [...new Uint8Array(b)];
    };
    const u32 = (v: number) => [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff];

    // 16: Transform2D (20 B)
    pushEntry(16, [...f32(10), ...f32(20), ...f32(0.5), ...f32(2), ...f32(3)]);
    // 17: Depth (4 B)
    pushEntry(17, f32(3.5));
    // 18: Transparent (1 B)
    pushEntry(18, [1]);
    // 19: OverflowChildren (count=2, [33, 34])
    pushEntry(19, [...u32(2), ...u32(33), ...u32(34)]);
    // 20: LightFlags (4 B)
    pushEntry(20, u32(0x12345600));
    // 21: Hidden (1 B)
    pushEntry(21, [1]);
    // 22: BoundsOverride (0 B)
    pushEntry(22, []);

    const parsed = parseTLV(new Uint8Array(parts));
    expect(parsed).toHaveLength(7);
    expect(parsed[0]).toEqual({
      type: 16,
      name: 'Transform2D',
      values: { x: 10, y: 20, rot: 0.5, sx: 2, sy: 3 },
    });
    expect(parsed[1]).toEqual({ type: 17, name: 'Depth', values: { depth: 3.5 } });
    expect(parsed[2]).toEqual({ type: 18, name: 'Transparent', values: { transparent: true } });
    expect(parsed[3]).toEqual({
      type: 19,
      name: 'OverflowChildren',
      values: { count: 2, childIds: [33, 34] },
    });
    expect(parsed[4]).toEqual({ type: 20, name: 'LightFlags', values: { bits: 0x12345600 } });
    expect(parsed[5]).toEqual({ type: 21, name: 'Hidden', values: { hidden: true } });
    expect(parsed[6]).toEqual({ type: 22, name: 'BoundsOverride', values: {} });
  });

  it('returns raw fallback without throwing RangeError on short/truncated payloads', () => {
    const shortPos = new Uint8Array([1, 4, 0, 1, 2, 3, 4]);
    const shortT2d = new Uint8Array([16, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const shortLF = new Uint8Array([20, 2, 0, 1, 2]);
    const shortKids = new Uint8Array([15, 5, 0, 5, 1, 0, 0, 0]); // claims 5 children, only 1 u32 present
    const shortOv = new Uint8Array([19, 8, 0, 5, 0, 0, 0, 1, 0, 0, 0]); // claims 5 overflow, only 1 u32

    for (const buf of [shortPos, shortT2d, shortLF, shortKids, shortOv]) {
      expect(() => parseTLV(buf)).not.toThrow();
      const res = parseTLV(buf);
      expect(res).toHaveLength(1);
      expect(res[0].values).toHaveProperty('raw');
    }
  });
});
