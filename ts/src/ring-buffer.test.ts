import { describe, it, expect, vi } from "vitest";
import { RingBufferProducer, CommandType, IS_LITTLE_ENDIAN, extractUnread, PAYLOAD_SIZES, createRingBuffer } from "./ring-buffer";

const HEADER_SIZE = 32;
const CAPACITY = 256;

function makeBuffer(): SharedArrayBuffer {
  return new SharedArrayBuffer(HEADER_SIZE + CAPACITY);
}

function readByte(sab: SharedArrayBuffer, dataOffset: number): number {
  return new Uint8Array(sab, HEADER_SIZE)[dataOffset];
}

function readU32LE(sab: SharedArrayBuffer, dataOffset: number): number {
  const view = new DataView(sab, HEADER_SIZE);
  return view.getUint32(dataOffset, true);
}

function readF32LE(sab: SharedArrayBuffer, dataOffset: number): number {
  const view = new DataView(sab, HEADER_SIZE);
  return view.getFloat32(dataOffset, true);
}

function getWriteHead(sab: SharedArrayBuffer): number {
  return Atomics.load(new Int32Array(sab, 0, 1), 0);
}

describe("RingBufferProducer", () => {
  it("starts with full free space", () => {
    const sab = makeBuffer();
    const rb = new RingBufferProducer(sab);
    expect(rb.freeSpace).toBe(CAPACITY - 1);
  });

  it("writes a spawn command (3D default)", () => {
    const sab = makeBuffer();
    const rb = new RingBufferProducer(sab);
    const ok = rb.spawnEntity(42);
    expect(ok).toBe(true);
    expect(readByte(sab, 0)).toBe(CommandType.SpawnEntity);
    expect(new DataView(sab, HEADER_SIZE).getUint16(2, true)).toBe(1);
    expect(readU32LE(sab, 4)).toBe(42);
    expect(readByte(sab, 8)).toBe(0); // 3D flag
    expect(getWriteHead(sab)).toBe(12); // 8B v2 header + 1B payload padded to 4B
  });

  it("writes a spawn command with 2D flag", () => {
    const sab = makeBuffer();
    const rb = new RingBufferProducer(sab);
    const ok = rb.spawnEntity(7, true);
    expect(ok).toBe(true);
    expect(readByte(sab, 0)).toBe(CommandType.SpawnEntity);
    expect(readU32LE(sab, 4)).toBe(7);
    expect(readByte(sab, 8)).toBe(1); // 2D flag
    expect(getWriteHead(sab)).toBe(12);
  });

  it("writes a position command with f32 payload", () => {
    const sab = makeBuffer();
    const rb = new RingBufferProducer(sab);
    const ok = rb.setPosition(7, 1.0, 2.0, 3.0);
    expect(ok).toBe(true);
    expect(readByte(sab, 0)).toBe(CommandType.SetPosition);
    expect(readU32LE(sab, 4)).toBe(7);
    expect(readF32LE(sab, 8)).toBeCloseTo(1.0);
    expect(readF32LE(sab, 12)).toBeCloseTo(2.0);
    expect(readF32LE(sab, 16)).toBeCloseTo(3.0);
    expect(getWriteHead(sab)).toBe(20);
  });

  it("returns false when buffer is full", () => {
    const smallSab = new SharedArrayBuffer(HEADER_SIZE + 8);
    const rb = new RingBufferProducer(smallSab);
    const ok = rb.setPosition(1, 0, 0, 0);
    expect(ok).toBe(false);
  });

  it("tryWriteCommand returns false on a full buffer and logs nothing: the caller decides", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const rb = new RingBufferProducer(new SharedArrayBuffer(HEADER_SIZE + 8));
      expect(rb.tryWriteCommand(CommandType.SetPosition, 1, new Float32Array([0, 0, 0]))).toBe(false);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("writeCommand says a command that does not fit is dropped: this producer has no queue", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const rb = new RingBufferProducer(new SharedArrayBuffer(HEADER_SIZE + 8));
      expect(rb.writeCommand(CommandType.SetPosition, 1, new Float32Array([0, 0, 0]))).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toMatch(/dropped/);
    } finally {
      warn.mockRestore();
    }
  });

  it("writes multiple commands sequentially", () => {
    const sab = makeBuffer();
    const rb = new RingBufferProducer(sab);
    rb.spawnEntity(1);     // 12 bytes (8 header + 4 padded)
    rb.spawnEntity(2);     // 12 bytes
    rb.despawnEntity(3);   // 8 bytes (no payload)
    expect(getWriteHead(sab)).toBe(32); // 12 + 12 + 8
  });

  it("writes SetTextureLayer command with u32 payload", () => {
    const sab = new SharedArrayBuffer(HEADER_SIZE + 128);
    const rb = new RingBufferProducer(sab);

    const packed = (2 << 16) | 10; // tier 2, layer 10
    const ok = rb.setTextureLayer(5, packed);
    expect(ok).toBe(true);

    // Message: 8 (header) + 4 (u32 payload) = 12 bytes
    const header = new Int32Array(sab, 0, 4);
    const writeHead = Atomics.load(header, 0);
    expect(writeHead).toBe(12);

    const data = new Uint8Array(sab, HEADER_SIZE, 128);
    expect(data[0]).toBe(7); // CommandType.SetTextureLayer
    expect(data[2] | (data[3] << 8)).toBe(4);

    // Verify entity ID = 5
    const entityId = data[4] | (data[5] << 8) | (data[6] << 16) | (data[7] << 24);
    expect(entityId).toBe(5);

    // Verify packed payload
    const payload = data[8] | (data[9] << 8) | (data[10] << 16) | (data[11] << 24);
    expect(payload).toBe(packed);
  });

  it("should use 32-byte header", () => {
    const sab = makeBuffer();
    // Verify the header region is 32 bytes
    expect(sab.byteLength).toBe(HEADER_SIZE + CAPACITY);
  });

  it("writes SetMeshHandle command with u32 payload", () => {
    const sab = makeBuffer();
    const rb = new RingBufferProducer(sab);
    const ok = rb.setMeshHandle(1, 42);
    expect(ok).toBe(true);

    expect(getWriteHead(sab)).toBe(12); // 8 header + 4 payload
    expect(readByte(sab, 0)).toBe(CommandType.SetMeshHandle);
    expect(readU32LE(sab, 4)).toBe(1); // entity ID
    expect(readU32LE(sab, 8)).toBe(42); // mesh handle
  });

  it("writes SetRenderPrimitive command with u32 payload", () => {
    const sab = makeBuffer();
    const rb = new RingBufferProducer(sab);
    const ok = rb.setRenderPrimitive(1, 2);
    expect(ok).toBe(true);

    expect(getWriteHead(sab)).toBe(12);
    expect(readByte(sab, 0)).toBe(CommandType.SetRenderPrimitive);
    expect(readU32LE(sab, 4)).toBe(1); // entity ID
    expect(readU32LE(sab, 8)).toBe(2); // render primitive
  });

  it("should detect little-endian platform", () => {
    expect(IS_LITTLE_ENDIAN).toBe(true); // Node.js is always LE
  });

  it("should produce identical bytes with TypedArray fast path", () => {
    const sab = makeBuffer();
    const rb = new RingBufferProducer(sab);

    // Write position command (uses f32 payload fast path)
    rb.setPosition(42, 1.5, 2.5, 3.5);

    const data = new Uint8Array(sab, HEADER_SIZE);
    expect(data[0]).toBe(CommandType.SetPosition); // cmd

    // entity_id = 42 in LE
    const entityId = data[4] | (data[5] << 8) | (data[6] << 16) | (data[7] << 24);
    expect(entityId).toBe(42);

    // f32 payload
    const view = new DataView(sab, HEADER_SIZE);
    expect(view.getFloat32(8, true)).toBeCloseTo(1.5);
    expect(view.getFloat32(12, true)).toBeCloseTo(2.5);
    expect(view.getFloat32(16, true)).toBeCloseTo(3.5);
  });

  it("writes correctly when entity_id straddles the wrap boundary", () => {
    const cap = 32; // small capacity
    const sab = new SharedArrayBuffer(HEADER_SIZE + cap);
    const header = new Int32Array(sab, 0, 8);
    // SpawnEntity v2 is 12 bytes. Place writeHead at cap-6 = 26 so entity_id at [30..32]+[0..2] straddles the wrap.
    Atomics.store(header, 0, cap - 6);
    Atomics.store(header, 1, cap - 6);

    const rb = new RingBufferProducer(sab);
    const ok = rb.spawnEntity(0xDEADBEEF);
    expect(ok).toBe(true);

    const { bytes } = extractUnread(sab);
    expect(bytes.length).toBe(12);
    expect(bytes[0]).toBe(CommandType.SpawnEntity);
    const id = (bytes[4] | (bytes[5] << 8) | (bytes[6] << 16) | (bytes[7] << 24)) >>> 0;
    expect(id).toBe(0xDEADBEEF);
    expect(bytes[8]).toBe(0); // 3D flag
  });

  it("writes correctly when f32 payload straddles the wrap boundary", () => {
    const cap = 64;
    const sab = new SharedArrayBuffer(HEADER_SIZE + cap);
    const header = new Int32Array(sab, 0, 8);
    // setPosition v2 is 20 bytes: header@54..61, payload starts @62 (straddles at 62,63,0,1...)
    Atomics.store(header, 0, cap - 10);
    Atomics.store(header, 1, cap - 10);

    const rb = new RingBufferProducer(sab);
    const ok = rb.setPosition(1, 1.5, 2.5, 3.5);
    expect(ok).toBe(true);

    const { bytes } = extractUnread(sab);
    expect(bytes.length).toBe(20);
    expect(bytes[0]).toBe(CommandType.SetPosition);

    const id = bytes[4] | (bytes[5] << 8) | (bytes[6] << 16) | (bytes[7] << 24);
    expect(id).toBe(1);

    const payloadBuf = new ArrayBuffer(12);
    new Uint8Array(payloadBuf).set(bytes.slice(8, 20));
    const view = new DataView(payloadBuf);
    expect(view.getFloat32(0, true)).toBeCloseTo(1.5);
    expect(view.getFloat32(4, true)).toBeCloseTo(2.5);
    expect(view.getFloat32(8, true)).toBeCloseTo(3.5);
  });

  it("throws when capacity is not a multiple of 4", () => {
    // capacity = 33 (not a multiple of 4)
    const sab = new SharedArrayBuffer(HEADER_SIZE + 33);
    expect(() => new RingBufferProducer(sab)).toThrow(
      "RingBufferProducer: capacity must be a multiple of 4, got 33"
    );
  });

  it('should write and read SetPrimParams0 command', () => {
    const sab = makeBuffer();
    const prod = new RingBufferProducer(sab);

    const ok = prod.setPrimParams0(42, 1.0, 2.0, 3.0, 4.0);
    expect(ok).toBe(true);

    const data = extractUnread(sab);
    expect(data.bytes.byteLength).toBe(8 + 16); // v2 header + 4xf32
    const view = new DataView(data.bytes.buffer, data.bytes.byteOffset);
    expect(view.getUint8(0)).toBe(11); // SetPrimParams0
    expect(view.getUint32(4, true)).toBe(42);
    expect(view.getFloat32(8, true)).toBeCloseTo(1.0);
    expect(view.getFloat32(12, true)).toBeCloseTo(2.0);
    expect(view.getFloat32(16, true)).toBeCloseTo(3.0);
    expect(view.getFloat32(20, true)).toBeCloseTo(4.0);
  });

  it('should write and read SetPrimParams1 command', () => {
    const sab = makeBuffer();
    const prod = new RingBufferProducer(sab);

    const ok = prod.setPrimParams1(42, 5.0, 6.0, 7.0, 8.0);
    expect(ok).toBe(true);

    const data = extractUnread(sab);
    const view = new DataView(data.bytes.buffer, data.bytes.byteOffset);
    expect(view.getUint8(0)).toBe(12); // SetPrimParams1
    expect(view.getUint32(4, true)).toBe(42);
    expect(view.getFloat32(8, true)).toBeCloseTo(5.0);
    expect(view.getFloat32(12, true)).toBeCloseTo(6.0);
    expect(view.getFloat32(16, true)).toBeCloseTo(7.0);
    expect(view.getFloat32(20, true)).toBeCloseTo(8.0);
  });

  it('writes and reads SetListenerPosition command', () => {
    const sab = new SharedArrayBuffer(32 + 256);
    const producer = new RingBufferProducer(sab);
    const result = producer.writeCommand(
      CommandType.SetListenerPosition,
      0,
      new Float32Array([1.5, 2.5, 3.5]),
    );
    expect(result).toBe(true);

    const data = extractUnread(sab);
    expect(data.bytes.byteLength).toBe(8 + 12); // v2 header + 3xf32
    const view = new DataView(data.bytes.buffer, data.bytes.byteOffset);
    expect(view.getUint8(0)).toBe(13); // SetListenerPosition
    expect(view.getUint32(4, true)).toBe(0); // sentinel entity ID
    expect(view.getFloat32(8, true)).toBeCloseTo(1.5);
    expect(view.getFloat32(12, true)).toBeCloseTo(2.5);
    expect(view.getFloat32(16, true)).toBeCloseTo(3.5);
  });
});

describe('physics CommandTypes', () => {
  it('should have matching payload sizes for all physics commands', () => {
    // Physics commands 17-41 must all exist and have payload <= 16
    const physicsCommands = [
      CommandType.CreateRigidBody, CommandType.DestroyRigidBody,
      CommandType.CreateCollider, CommandType.DestroyCollider,
      CommandType.SetLinearDamping, CommandType.SetAngularDamping,
      CommandType.SetGravityScale, CommandType.SetCCDEnabled,
      CommandType.ApplyForce, CommandType.ApplyImpulse, CommandType.ApplyTorque,
      CommandType.SetColliderSensor, CommandType.SetColliderDensity,
      CommandType.SetColliderRestitution, CommandType.SetColliderFriction,
      CommandType.SetCollisionGroups,
      CommandType.CreateRevoluteJoint, CommandType.CreatePrismaticJoint,
      CommandType.CreateFixedJoint, CommandType.CreateRopeJoint,
      CommandType.RemoveJoint, CommandType.SetJointMotor, CommandType.SetJointLimits,
      CommandType.CreateSpringJoint, CommandType.SetSpringParams,
      CommandType.SetJointAnchorB, CommandType.SetJointAnchorA,
    ];
    expect(physicsCommands).toHaveLength(27);
    for (const cmd of physicsCommands) {
      expect(cmd).toBeGreaterThanOrEqual(17);
      expect(cmd).toBeLessThanOrEqual(43);
      expect(PAYLOAD_SIZES[cmd]).toBeLessThanOrEqual(16);
    }
  });
});

// ── Audit 2026-07: protocol extension ──────────────────────────
//
// Commands 48-52 close behaviour that had no reachable command at all.
// These tests pin the wire contract that ring_buffer.rs mirrors.
describe('audit 2026-07 command types', () => {
  it('declares payload sizes for every new command', () => {
    expect(PAYLOAD_SIZES[CommandType.SetColliderEvents]).toBe(1);
    expect(PAYLOAD_SIZES[CommandType.TeleportBody]).toBe(13);
    expect(PAYLOAD_SIZES[CommandType.SetBoundingRadius]).toBe(4);
    expect(PAYLOAD_SIZES[CommandType.DestroyCharacterController]).toBe(0);
    expect(PAYLOAD_SIZES[CommandType.SetCharacterUp]).toBe(8);
  });

  // ⚠️ Both sweeps below are bounded by this constant, and `const enum` gives
  // no way to derive it (no reverse mapping, no Object.values). Re-point it at
  // the last member every time a CommandType is added, or the new command is
  // silently excluded from both checks. Declared once so there is one place to
  // change rather than two to forget.
  const LAST_COMMAND_TYPE = CommandType.AddTorque;

  it('keeps every payload within the 16-byte wire limit', () => {
    for (let t = 0; t <= LAST_COMMAND_TYPE; t++) {
      const size = PAYLOAD_SIZES[t as CommandType];
      expect(size, `command ${t}`).toBeLessThanOrEqual(16);
      expect(size, `command ${t}`).toBeGreaterThanOrEqual(0);
    }
  });

  it('has a payload size declared for every discriminant up to the last one', () => {
    // A missing entry would make writeCommand emit a malformed message and
    // desynchronise the whole stream from that byte onwards.
    for (let t = 0; t <= LAST_COMMAND_TYPE; t++) {
      expect(PAYLOAD_SIZES[t as CommandType], `command ${t}`).toBeTypeOf('number');
    }
  });
});

// ── Phase 17: 2D lighting protocol ─────────────────────────────
describe('phase 17 lighting command types', () => {
  it('declares the four discriminants at 53-56', () => {
    expect(CommandType.SetLightFlags).toBe(53);
    expect(CommandType.SetLightingFlags).toBe(54);
    expect(CommandType.SetAmbientLight).toBe(55);
    expect(CommandType.SetLightingBackend).toBe(56);
  });

  it('declares payload sizes matching the Rust payload_size() arms', () => {
    expect(PAYLOAD_SIZES[CommandType.SetLightFlags]).toBe(4);
    expect(PAYLOAD_SIZES[CommandType.SetLightingFlags]).toBe(1);
    expect(PAYLOAD_SIZES[CommandType.SetAmbientLight]).toBe(16);
    expect(PAYLOAD_SIZES[CommandType.SetLightingBackend]).toBe(1);
  });
});

// ── Step 8b: SetGravity (57) ───────────────────────────────────
describe('step 8b SetGravity command type', () => {
  it('declares SetGravity at 57 with an 8-byte payload and writes it on entity 0', () => {
    expect(CommandType.SetGravity).toBe(57);
    expect(PAYLOAD_SIZES[CommandType.SetGravity]).toBe(8);

    const sab = makeBuffer();
    const prod = new RingBufferProducer(sab);
    expect(prod.writeCommand(CommandType.SetGravity, 0, new Float32Array([1.5, -20]))).toBe(true);
    const { bytes } = extractUnread(sab);
    expect(bytes.length).toBe(16);
    expect(bytes[0]).toBe(CommandType.SetGravity);
    const dv = new DataView(bytes.buffer, bytes.byteOffset);
    expect(dv.getUint32(4, true)).toBe(0);
    expect(dv.getFloat32(8, true)).toBeCloseTo(1.5);
    expect(dv.getFloat32(12, true)).toBeCloseTo(-20);
  });

  it('declares CreateSegmentCollider at 59 with 16-byte payload (R6)', () => {
    expect(CommandType.CreateSegmentCollider).toBe(59);
    expect(PAYLOAD_SIZES[CommandType.CreateSegmentCollider]).toBe(16);
  });

  it('declares ResetForces at 60 (0 B) and AddTorque at 61 (4 B)', () => {
    expect(CommandType.ResetForces).toBe(60);
    expect(PAYLOAD_SIZES[CommandType.ResetForces]).toBe(0);
    expect(CommandType.AddTorque).toBe(61);
    expect(PAYLOAD_SIZES[CommandType.AddTorque]).toBe(4);
  });
});

// ── Step 8b Task 9: extractUnread(sab, limit) ──────────────────
describe('step 8b task 9 extractUnread(sab, limit)', () => {
  it('stops at limit when newer commands were flushed, and returns empty when limit === readHead', () => {
    const sab = new SharedArrayBuffer(HEADER_SIZE + 256);
    const prod = new RingBufferProducer(sab);

    expect(extractUnread(sab, 0).bytes.length).toBe(0);

    // Frame 1 flush: one SpawnEntity(10) -> 12 bytes
    expect(prod.spawnEntity(10)).toBe(true);
    const head1 = (prod as unknown as { writeHead: number }).writeHead;
    expect(head1).toBe(12);

    // Frame 2 flush happens before lagging worker processes tick 1: SpawnEntity(20) -> +12 bytes
    expect(prod.spawnEntity(20)).toBe(true);

    const frame1 = extractUnread(sab, head1);
    expect(frame1.bytes.length).toBe(12);
    expect(new DataView(frame1.bytes.buffer, frame1.bytes.byteOffset).getUint32(4, true)).toBe(10);

    // Calling again with limit === current readHead (head1) yields 0 bytes.
    expect(extractUnread(sab, head1).bytes.length).toBe(0);

    // Next extract reads Frame 2's 12 bytes cleanly.
    const frame2 = extractUnread(sab);
    expect(frame2.bytes.length).toBe(12);
    expect(new DataView(frame2.bytes.buffer, frame2.bytes.byteOffset).getUint32(4, true)).toBe(20);
  });

  it('extracts exact span across wrap-around, including limit === 0 and wrapping past 0', () => {
    // capacity = 120 (multiple of 4, 12, 8), SpawnEntity = 12 B, DespawnEntity = 8 B, SetGravity = 16 B
    const sab = new SharedArrayBuffer(HEADER_SIZE + 120);
    const prod = new RingBufferProducer(sab);

    // Advance readHead to 96 (8 * 12 = 96)
    for (let i = 0; i < 8; i++) expect(prod.spawnEntity(i)).toBe(true);
    expect(extractUnread(sab).bytes.length).toBe(96);

    // Case A: 2 * SpawnEntity = 24 bytes wraps writeHead cleanly to 0; then Frame 2 writes SetGravity (16 B).
    expect(prod.spawnEntity(101)).toBe(true);
    expect(prod.spawnEntity(102)).toBe(true);
    const limitZero = (prod as unknown as { writeHead: number }).writeHead;
    expect(limitZero).toBe(0);

    expect(prod.writeCommand(CommandType.SetGravity, 0, new Float32Array([0, -20]))).toBe(true);

    const wrapZero = extractUnread(sab, limitZero);
    expect(wrapZero.bytes.length).toBe(24);
    expect(new DataView(wrapZero.bytes.buffer, wrapZero.bytes.byteOffset).getUint32(4, true)).toBe(101);
    expect(new DataView(wrapZero.bytes.buffer, wrapZero.bytes.byteOffset + 12).getUint32(4, true)).toBe(102);

    const restA = extractUnread(sab);
    expect(restA.bytes.length).toBe(16);
    expect(restA.bytes[0]).toBe(CommandType.SetGravity);

    // Advance readHead from 16 to 96 via 10 * DespawnEntity (10 * 8 = 80 bytes)
    for (let i = 0; i < 10; i++) expect(prod.despawnEntity(i)).toBe(true);
    expect(extractUnread(sab).bytes.length).toBe(80);

    // Case B: readHead = 96; 3 * SpawnEntity = 36 bytes wraps past 0 to head 12; Frame 2 writes SetGravity (16 B -> 28).
    expect(prod.spawnEntity(201)).toBe(true);
    expect(prod.spawnEntity(202)).toBe(true);
    expect(prod.spawnEntity(203)).toBe(true);
    const limitTwelve = (prod as unknown as { writeHead: number }).writeHead;
    expect(limitTwelve).toBe(12);

    expect(prod.writeCommand(CommandType.SetGravity, 0, new Float32Array([8, 0]))).toBe(true);

    const wrapPast = extractUnread(sab, limitTwelve);
    expect(wrapPast.bytes.length).toBe(36);
    expect(new DataView(wrapPast.bytes.buffer, wrapPast.bytes.byteOffset + 24).getUint32(4, true)).toBe(203);

    const restB = extractUnread(sab);
    expect(restB.bytes.length).toBe(16);
    expect(restB.bytes[0]).toBe(CommandType.SetGravity);
  });
});

describe('P7 SetVisible (58) command type', () => {
  it('declares SetVisible at 58 with 1-byte payload and writes 0/1 flags', () => {
    expect(CommandType.SetVisible).toBe(58);
    expect(PAYLOAD_SIZES[CommandType.SetVisible]).toBe(1);

    const sab = makeBuffer();
    const prod = new RingBufferProducer(sab);
    expect(prod.setVisible(7, false)).toBe(true);
    expect(prod.setVisible(7, true)).toBe(true);
    const { bytes } = extractUnread(sab);
    expect(bytes.length).toBe(24); // 2 * 12 (8B header + 4B padded)
    expect(bytes[0]).toBe(CommandType.SetVisible);
    expect(bytes[8]).toBe(0);
    expect(bytes[12]).toBe(CommandType.SetVisible);
    expect(bytes[20]).toBe(1);
  });
});

describe('createRingBuffer', () => {
  it('falls back to ArrayBuffer when crossOriginIsolated is absent (Node / non-browser runtime)', () => {
    const hadOwn = Object.prototype.hasOwnProperty.call(globalThis, 'crossOriginIsolated');
    const prevDesc = Object.getOwnPropertyDescriptor(globalThis, 'crossOriginIsolated');
    Reflect.deleteProperty(globalThis, 'crossOriginIsolated');
    try {
      const buf = createRingBuffer(64);
      expect(buf).toBeInstanceOf(ArrayBuffer);
      expect(buf.byteLength).toBe(HEADER_SIZE + 64);
    } finally {
      if (hadOwn && prevDesc) {
        Object.defineProperty(globalThis, 'crossOriginIsolated', prevDesc);
      }
    }
  });
});

describe('Binary Protocol v2 framing and 2 MB default capacity (C1.3)', () => {
  it('exposes v2 protocol constants and writes 8-byte aligned records + plugin opcodes 64..127', async () => {
    const proto = await import('./protocol.generated') as Record<string, unknown>;
    expect(proto.PROTOCOL_VERSION).toBe(2);
    expect(proto.RING_DEFAULT_CAPACITY).toBe(2_097_152);
    expect(proto.CMD_HEADER_SIZE).toBe(8);
    expect(proto.CMD_FLAG_BATCH_CONT).toBe(0x01);
    expect(proto.PLUGIN_OPCODE_MIN).toBe(64);
    expect(proto.PLUGIN_OPCODE_MAX).toBe(127);

    const sab = makeBuffer();
    const prod = new RingBufferProducer(sab);
    expect(prod.spawnEntity(42, true)).toBe(true);
    expect(prod.writePluginCommand(70, 9, new Uint8Array([0xAA, 0xBB, 0xCC]), 0x01)).toBe(true);
    expect(() => prod.writePluginCommand(63, 1)).toThrow();
    expect(() => prod.writePluginCommand(128, 1)).toThrow();

    const { bytes } = extractUnread(sab);
    // SpawnEntity: 8 + 4(1B padded to 4B) = 12B; Plugin(3B padded to 4B): 8 + 4 = 12B => 24B
    expect(bytes.byteLength).toBe(24);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(bytes[0]).toBe(CommandType.SpawnEntity);
    expect(bytes[1]).toBe(0);
    expect(dv.getUint16(2, true)).toBe(1);
    expect(dv.getUint32(4, true)).toBe(42);
    expect(bytes[8]).toBe(1);

    expect(bytes[12]).toBe(70);
    expect(bytes[13]).toBe(0x01);
    expect(dv.getUint16(14, true)).toBe(3);
    expect(dv.getUint32(16, true)).toBe(9);
    expect(bytes[20]).toBe(0xAA);
    expect(bytes[21]).toBe(0xBB);
    expect(bytes[22]).toBe(0xCC);
    expect(bytes[23]).toBe(0);
  });

  it('RingBufferReader reuses scratch buffer across frames and works SSR-safe on plain ArrayBuffer (C1.4)', async () => {
    const { RingBufferReader } = await import('./ring-buffer') as {
      RingBufferReader: new (buf: SharedArrayBuffer | ArrayBuffer) => {
        extractUnread(limit?: number): { bytes: Uint8Array; capacity: number };
      };
    };
    const { WorkerSupervisor } = await import('./supervisor');

    // SSR / Node fallback: plain ArrayBuffer (no SharedArrayBuffer Atomics TypeError)
    const plain = new ArrayBuffer(HEADER_SIZE + 128);
    const prod = new RingBufferProducer(plain as unknown as SharedArrayBuffer);
    const reader = new RingBufferReader(plain);
    const sup = new WorkerSupervisor(plain as unknown as SharedArrayBuffer, {});

    expect(() => sup.check()).not.toThrow();

    prod.spawnEntity(1, true);
    const f1 = reader.extractUnread();
    expect(f1.bytes.byteLength).toBe(12);

    prod.spawnEntity(2, true);
    const f2 = reader.extractUnread();
    expect(f2.bytes.byteLength).toBe(12);
    expect(f2.bytes.buffer).toBe(f1.bytes.buffer); // scratch buffer reused across frames

    // Cross wrap-around still reuses the same scratch backing buffer
    for (let i = 3; i <= 10; i++) prod.spawnEntity(i, true);
    const f3 = reader.extractUnread();
    expect(f3.bytes.byteLength).toBe(96);
    prod.spawnEntity(11, true);
    prod.spawnEntity(12, true);
    const f4 = reader.extractUnread();
    expect(f4.bytes.byteLength).toBe(24);
    expect(f4.bytes.buffer).toBe(f3.bytes.buffer);
  });
});
