import {
  PROTOCOL_VERSION,
  CommandType,
  PAYLOAD_SIZES,
  RING_HEADER_SIZE as HEADER_SIZE,
  RING_DEFAULT_CAPACITY,
  CMD_HEADER_SIZE,
  CMD_ALIGNMENT,
  CMD_FLAG_BATCH_CONT,
  PLUGIN_OPCODE_MIN,
  PLUGIN_OPCODE_MAX,
  alignedPayloadSize,
  alignedMessageSize,
  HEARTBEAT_W1_OFFSET,
  HEARTBEAT_W2_OFFSET,
  SUPERVISOR_FLAGS_OFFSET,
  OVERFLOW_COUNTER_OFFSET,
} from './protocol.generated';

const WRITE_HEAD_OFFSET = 0; // byte offset in i32 units = 0
const READ_HEAD_OFFSET = 1;  // byte offset 4 in i32 units = 1

/** True on little-endian platforms (~99.97% of devices). Enables TypedArray fast path. */
export const IS_LITTLE_ENDIAN =
  new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

export {
  PROTOCOL_VERSION,
  CommandType,
  PAYLOAD_SIZES,
  RING_DEFAULT_CAPACITY,
  CMD_HEADER_SIZE,
  CMD_ALIGNMENT,
  CMD_FLAG_BATCH_CONT,
  PLUGIN_OPCODE_MIN,
  PLUGIN_OPCODE_MAX,
  alignedPayloadSize,
  alignedMessageSize,
  HEARTBEAT_W1_OFFSET,
  HEARTBEAT_W2_OFFSET,
  SUPERVISOR_FLAGS_OFFSET,
  OVERFLOW_COUNTER_OFFSET,
};

export class RingBufferProducer {
  private readonly header: Int32Array;
  private readonly data: DataView;
  private readonly capacity: number;
  // Fast path views (same underlying buffer, offset by header)
  private readonly u8View: Uint8Array;
  private readonly u32View: Uint32Array;
  private readonly f32View: Float32Array;

  /** Scratch DataView for byte-by-byte float extraction at wrap boundaries. */
  private static readonly _scratch = new DataView(new ArrayBuffer(4));

  constructor(buffer: SharedArrayBuffer) {
    this.header = new Int32Array(buffer, 0, 8);
    this.capacity = buffer.byteLength - HEADER_SIZE;
    if (this.capacity % 4 !== 0) {
      throw new Error(`RingBufferProducer: capacity must be a multiple of 4, got ${this.capacity}`);
    }
    this.data = new DataView(buffer, HEADER_SIZE, this.capacity);
    this.u8View = new Uint8Array(buffer, HEADER_SIZE, this.capacity);
    this.u32View = new Uint32Array(buffer, HEADER_SIZE, this.capacity / 4);
    this.f32View = new Float32Array(buffer, HEADER_SIZE, this.capacity / 4);
  }

  /** Current ring write head offset in bytes `[0, capacity)`. */
  get writeHead(): number {
    return Atomics.load(this.header, WRITE_HEAD_OFFSET);
  }

  /** Ring buffer data capacity in bytes (excluding the 32-byte header). */
  get capacityBytes(): number {
    return this.capacity;
  }

  /** Cumulative overflow count recorded in the shared ring buffer header. */
  get overflowCounter(): number {
    return Atomics.load(this.header, OVERFLOW_COUNTER_OFFSET);
  }

  /** Atomically add `count` to the shared ring buffer overflow counter slot. */
  recordOverflow(count: number): void {
    if (count > 0) {
      Atomics.add(this.header, OVERFLOW_COUNTER_OFFSET, count);
    }
  }

  private setWriteHead(val: number): void {
    Atomics.store(this.header, WRITE_HEAD_OFFSET, val);
  }

  private get readHead(): number {
    return Atomics.load(this.header, READ_HEAD_OFFSET);
  }

  get freeSpace(): number {
    const w = this.writeHead;
    const r = this.readHead;
    if (w >= r) {
      return this.capacity - w + r - 1;
    }
    return r - w - 1;
  }

  /**
   * Writes one v2 8-byte aligned command, or nothing when it does not fit:
   * returns false and logs nothing (`BackpressuredProducer` queues and retries).
   */
  tryWriteCommand(
    cmd: CommandType | number,
    entityId: number,
    payload?: Float32Array | Uint8Array,
    flags = 0,
  ): boolean {
    const payloadSize = payload ? (payload.byteLength & 0xFFFF) : 0;
    const alignedPayload = (payloadSize + 3) & ~3;
    const msgSize = CMD_HEADER_SIZE + alignedPayload;

    if (this.freeSpace < msgSize) return false;

    let pos = this.writeHead;
    const cmdByte = cmd & 0xFF;
    const flagsByte = flags & 0xFF;
    const idVal = entityId >>> 0;

    // Write 8-byte aligned v2 header: [cmd:u8][flags:u8][payload_len:u16 LE][entity_id:u32 LE]
    const h0Pos = pos % this.capacity;
    if (IS_LITTLE_ENDIAN && (h0Pos & 3) === 0) {
      this.u32View[h0Pos >> 2] = (cmdByte | (flagsByte << 8) | (payloadSize << 16)) >>> 0;
    } else if (h0Pos + 4 <= this.capacity) {
      this.data.setUint32(h0Pos, (cmdByte | (flagsByte << 8) | (payloadSize << 16)) >>> 0, true);
    } else {
      this.u8View[h0Pos] = cmdByte;
      this.u8View[(h0Pos + 1) % this.capacity] = flagsByte;
      this.u8View[(h0Pos + 2) % this.capacity] = payloadSize & 0xFF;
      this.u8View[(h0Pos + 3) % this.capacity] = (payloadSize >> 8) & 0xFF;
    }
    pos += 4;

    const idPos = pos % this.capacity;
    if (IS_LITTLE_ENDIAN && (idPos & 3) === 0) {
      this.u32View[idPos >> 2] = idVal;
    } else if (idPos + 4 <= this.capacity) {
      this.data.setUint32(idPos, idVal, true);
    } else {
      this.u8View[idPos] = idVal & 0xFF;
      this.u8View[(idPos + 1) % this.capacity] = (idVal >> 8) & 0xFF;
      this.u8View[(idPos + 2) % this.capacity] = (idVal >> 16) & 0xFF;
      this.u8View[(idPos + 3) % this.capacity] = (idVal >> 24) & 0xFF;
    }
    pos += 4;

    // Write payload + explicit 4-byte zero padding
    if (payload && payloadSize > 0) {
      if (payload instanceof Uint8Array) {
        for (let i = 0; i < payloadSize; i++) {
          this.u8View[(pos + i) % this.capacity] = payload[i];
        }
        for (let i = payloadSize; i < alignedPayload; i++) {
          this.u8View[(pos + i) % this.capacity] = 0;
        }
      } else {
        const scratch = RingBufferProducer._scratch;
        if (IS_LITTLE_ENDIAN) {
          for (let i = 0; i < payload.length; i++) {
            const p = (pos + i * 4) % this.capacity;
            if ((p & 3) === 0) {
              this.f32View[p >> 2] = payload[i];
            } else if (p + 4 <= this.capacity) {
              this.data.setFloat32(p, payload[i], true);
            } else {
              scratch.setFloat32(0, payload[i], true);
              for (let b = 0; b < 4; b++) {
                this.u8View[(p + b) % this.capacity] = scratch.getUint8(b);
              }
            }
          }
        } else {
          for (let i = 0; i < payload.length; i++) {
            const p = (pos + i * 4) % this.capacity;
            if (p + 4 <= this.capacity) {
              this.data.setFloat32(p, payload[i], true);
            } else {
              scratch.setFloat32(0, payload[i], true);
              for (let b = 0; b < 4; b++) {
                this.u8View[(p + b) % this.capacity] = scratch.getUint8(b);
              }
            }
          }
        }
      }
      pos += alignedPayload;
    }

    // Commit write head
    this.setWriteHead(pos % this.capacity);
    return true;
  }

  /**
   * `tryWriteCommand` for a caller with no queue of its own: a command that
   * does not fit is lost, and this says so.
   */
  writeCommand(
    cmd: CommandType | number,
    entityId: number,
    payload?: Float32Array | Uint8Array,
    flags = 0,
  ): boolean {
    if (this.tryWriteCommand(cmd, entityId, payload, flags)) return true;
    console.warn(`[Hyperion] Ring buffer full: command ${cmd} for entity ${entityId} dropped (this producer has no backpressure queue)`);
    return false;
  }

  /** Write a plugin-reserved opcode (`64..127`) using v2 8-byte aligned framing. */
  writePluginCommand(
    opcode: number,
    entityId: number,
    payload?: Uint8Array,
    flags = 0,
  ): boolean {
    if (!Number.isInteger(opcode) || opcode < PLUGIN_OPCODE_MIN || opcode > PLUGIN_OPCODE_MAX) {
      throw new RangeError(`Plugin opcode must be in [${PLUGIN_OPCODE_MIN}, ${PLUGIN_OPCODE_MAX}], got ${opcode}`);
    }
    return this.writeCommand(opcode, entityId, payload, flags);
  }

  setPosition(entityId: number, x: number, y: number, z: number): boolean {
    const payload = new Float32Array([x, y, z]);
    return this.writeCommand(CommandType.SetPosition, entityId, payload);
  }

  spawnEntity(entityId: number, is2D = false): boolean {
    return this.writeCommand(CommandType.SpawnEntity, entityId, new Uint8Array([is2D ? 1 : 0]));
  }

  despawnEntity(entityId: number): boolean {
    return this.writeCommand(CommandType.DespawnEntity, entityId);
  }

  setTextureLayer(entityId: number, packedIndex: number): boolean {
    const payload = new Float32Array(1);
    // Write the u32 as raw bytes into a Float32Array (reinterpret, not convert)
    new Uint32Array(payload.buffer)[0] = packedIndex;
    return this.writeCommand(CommandType.SetTextureLayer, entityId, payload);
  }

  setMeshHandle(entityId: number, handle: number): boolean {
    const payload = new Float32Array(1);
    new Uint32Array(payload.buffer)[0] = handle;
    return this.writeCommand(CommandType.SetMeshHandle, entityId, payload);
  }

  setRenderPrimitive(entityId: number, primitive: number): boolean {
    const payload = new Float32Array(1);
    new Uint32Array(payload.buffer)[0] = primitive;
    return this.writeCommand(CommandType.SetRenderPrimitive, entityId, payload);
  }

  setPrimParams0(entityId: number, p0: number, p1: number, p2: number, p3: number): boolean {
    const payload = new Float32Array([p0, p1, p2, p3]);
    return this.writeCommand(CommandType.SetPrimParams0, entityId, payload);
  }

  setPrimParams1(entityId: number, p4: number, p5: number, p6: number, p7: number): boolean {
    const payload = new Float32Array([p4, p5, p6, p7]);
    return this.writeCommand(CommandType.SetPrimParams1, entityId, payload);
  }

  setRotation2D(entityId: number, angle: number): boolean {
    const payload = new Float32Array([angle]);
    return this.writeCommand(CommandType.SetRotation2D, entityId, payload);
  }

  setTransparent(entityId: number, value: number): boolean {
    return this.writeCommand(CommandType.SetTransparent, entityId, new Uint8Array([value & 0xFF]));
  }

  setDepth(entityId: number, z: number): boolean {
    const payload = new Float32Array([z]);
    return this.writeCommand(CommandType.SetDepth, entityId, payload);
  }

  setVisible(entityId: number, visible: boolean): boolean {
    return this.writeCommand(CommandType.SetVisible, entityId, new Uint8Array([visible ? 1 : 0]));
  }
}

export function createRingBuffer(capacity: number): SharedArrayBuffer | ArrayBuffer {
  const totalSize = HEADER_SIZE + capacity;
  if (typeof SharedArrayBuffer !== "undefined" && typeof crossOriginIsolated !== "undefined" && crossOriginIsolated) {
    return new SharedArrayBuffer(totalSize);
  }
  return new ArrayBuffer(totalSize);
}

/**
 * Extract unread bytes from a ring buffer SharedArrayBuffer up to `limit` (or the
 * current write head if omitted).
 *
 * Returns a contiguous Uint8Array of command bytes (handling wrap-around)
 * and advances the read head to that boundary. Pinning `limit` to the write
 * head recorded right after a frame's flush guarantees tick `k` consumes only
 * commands flushed before tick `k` (never later frames' commands), at the cost
 * that under worker lag the ring holds up to one extra frame of commands until
 * the subsequent tick catches up.
 *
 * Used by the Worker (and Mode C) to bridge SAB → engine_push_commands().
 */
export function extractUnread(
  sab: SharedArrayBuffer,
  limit?: number,
): {
  bytes: Uint8Array;
  capacity: number;
} {
  const header = new Int32Array(sab, 0, 8);
  const capacity = sab.byteLength - HEADER_SIZE;
  const writeHead = limit !== undefined ? limit : Atomics.load(header, WRITE_HEAD_OFFSET);
  const readHead = Atomics.load(header, READ_HEAD_OFFSET);

  if (writeHead === readHead) {
    return { bytes: new Uint8Array(0), capacity };
  }

  const data = new Uint8Array(sab, HEADER_SIZE, capacity);
  let bytes: Uint8Array;

  if (writeHead > readHead) {
    bytes = data.slice(readHead, writeHead);
  } else {
    // Wrap-around: readHead..end + 0..writeHead
    const part1 = data.slice(readHead);
    const part2 = data.slice(0, writeHead);
    bytes = new Uint8Array(part1.length + part2.length);
    bytes.set(part1);
    bytes.set(part2, part1.length);
  }

  // Advance read head
  Atomics.store(header, READ_HEAD_OFFSET, writeHead);

  return { bytes, capacity };
}
