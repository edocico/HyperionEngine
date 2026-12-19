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

const HAS_SHARED_ARRAY_BUFFER = typeof SharedArrayBuffer !== 'undefined';

function isSharedBacking(buffer: SharedArrayBuffer | ArrayBuffer): boolean {
  return HAS_SHARED_ARRAY_BUFFER && buffer instanceof SharedArrayBuffer;
}

function atomicLoad(view: Int32Array, index: number, shared: boolean): number {
  return shared ? Atomics.load(view, index) : view[index];
}

function atomicStore(view: Int32Array, index: number, value: number, shared: boolean): void {
  if (shared) {
    Atomics.store(view, index, value);
  } else {
    view[index] = value;
  }
}

function atomicAdd(view: Int32Array, index: number, delta: number, shared: boolean): number {
  if (shared) {
    return Atomics.add(view, index, delta);
  }
  const prev = view[index];
  view[index] = (prev + delta) | 0;
  return prev;
}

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
  private readonly shared: boolean;
  private readonly data: DataView;
  private readonly capacity: number;
  // Fast path views (same underlying buffer, offset by header)
  private readonly u8View: Uint8Array;
  private readonly u32View: Uint32Array;
  private readonly f32View: Float32Array;

  /** Scratch DataView for byte-by-byte float extraction at wrap boundaries. */
  private static readonly _scratch = new DataView(new ArrayBuffer(4));

  constructor(buffer: SharedArrayBuffer | ArrayBuffer) {
    this.shared = isSharedBacking(buffer);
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
    return atomicLoad(this.header, WRITE_HEAD_OFFSET, this.shared);
  }

  /** Ring buffer data capacity in bytes (excluding the 32-byte header). */
  get capacityBytes(): number {
    return this.capacity;
  }

  /** Cumulative overflow count recorded in the shared ring buffer header. */
  get overflowCounter(): number {
    return atomicLoad(this.header, OVERFLOW_COUNTER_OFFSET, this.shared);
  }

  /** Atomically add `count` to the shared ring buffer overflow counter slot. */
  recordOverflow(count: number): void {
    if (count > 0) {
      atomicAdd(this.header, OVERFLOW_COUNTER_OFFSET, count, this.shared);
    }
  }

  private setWriteHead(val: number): void {
    atomicStore(this.header, WRITE_HEAD_OFFSET, val, this.shared);
  }

  private get readHead(): number {
    return atomicLoad(this.header, READ_HEAD_OFFSET, this.shared);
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

  /**
   * Write a v2 command with a fixed header payload followed by variable trailing bytes (C6.2).
   * Used by `CreateColliderEx` and `CreateJointEx`.
   */
  writeCommandVariable(
    cmd: CommandType | number,
    entityId: number,
    fixedPayload: Uint8Array,
    extraBytes: Uint8Array,
    flags = 0,
  ): boolean {
    const combined = new Uint8Array(fixedPayload.byteLength + extraBytes.byteLength);
    combined.set(fixedPayload, 0);
    combined.set(extraBytes, fixedPayload.byteLength);
    return this.writeCommand(cmd, entityId, combined, flags);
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

  setActive(entityId: number, active: boolean): boolean {
    return this.writeCommand(CommandType.SetActive, entityId, new Uint8Array([active ? 1 : 0]));
  }

  setAnchor(entityId: number, px: number, py: number): boolean {
    return this.writeCommand(CommandType.SetAnchor, entityId, new Float32Array([px, py]));
  }

  setSkew(entityId: number, kx: number, ky: number): boolean {
    return this.writeCommand(CommandType.SetSkew, entityId, new Float32Array([kx, ky]));
  }

  setAlpha(entityId: number, alpha: number): boolean {
    return this.writeCommand(CommandType.SetAlpha, entityId, new Float32Array([alpha]));
  }

  despawnRecursive(entityId: number): boolean {
    return this.writeCommand(CommandType.DespawnRecursive, entityId);
  }

  unparentKeepWorld(entityId: number): boolean {
    return this.writeCommand(CommandType.UnparentKeepWorld, entityId);
  }

  setBlendMode(entityId: number, mode: number): boolean {
    return this.writeCommand(CommandType.SetBlendMode, entityId, new Uint8Array([mode & 0xFF]));
  }

  setAlphaTest(entityId: number, threshold: number): boolean {
    return this.writeCommand(CommandType.SetAlphaTest, entityId, new Float32Array([threshold]));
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
 * Stateful, zero-alloc consumer reader over a `SharedArrayBuffer` or fallback
 * `ArrayBuffer` ring buffer. Reuses a grow-only internal scratch `Uint8Array`
 * across ticks and supports SSR/Node runtimes without `SharedArrayBuffer`.
 */
export class RingBufferReader {
  private readonly header: Int32Array;
  private readonly shared: boolean;
  private readonly capacity: number;
  private readonly data: Uint8Array;
  private scratch: Uint8Array;

  constructor(buffer: SharedArrayBuffer | ArrayBuffer, initialScratchBytes = 4096) {
    this.shared = isSharedBacking(buffer);
    this.header = new Int32Array(buffer, 0, 8);
    this.capacity = buffer.byteLength - HEADER_SIZE;
    this.data = new Uint8Array(buffer, HEADER_SIZE, this.capacity);
    this.scratch = new Uint8Array(Math.max(256, initialScratchBytes));
  }

  extractUnread(limit?: number): { bytes: Uint8Array; capacity: number } {
    const writeHead =
      limit !== undefined ? limit : atomicLoad(this.header, WRITE_HEAD_OFFSET, this.shared);
    const readHead = atomicLoad(this.header, READ_HEAD_OFFSET, this.shared);

    if (writeHead === readHead) {
      return { bytes: this.scratch.subarray(0, 0), capacity: this.capacity };
    }

    const totalLen =
      writeHead > readHead ? writeHead - readHead : this.capacity - readHead + writeHead;

    if (totalLen > this.scratch.byteLength) {
      let nextCap = this.scratch.byteLength * 2;
      while (nextCap < totalLen) nextCap *= 2;
      this.scratch = new Uint8Array(nextCap);
    }

    if (writeHead > readHead) {
      this.scratch.set(this.data.subarray(readHead, writeHead), 0);
    } else {
      const part1Len = this.capacity - readHead;
      this.scratch.set(this.data.subarray(readHead), 0);
      if (writeHead > 0) {
        this.scratch.set(this.data.subarray(0, writeHead), part1Len);
      }
    }

    atomicStore(this.header, READ_HEAD_OFFSET, writeHead, this.shared);
    return { bytes: this.scratch.subarray(0, totalLen), capacity: this.capacity };
  }
}

/**
 * Extract unread bytes from a ring buffer (`SharedArrayBuffer` or `ArrayBuffer`)
 * up to `limit` (or the current write head if omitted).
 *
 * Prefer `RingBufferReader` on per-frame hot paths to avoid allocating a new
 * `Uint8Array` each tick.
 */
export function extractUnread(
  sab: SharedArrayBuffer | ArrayBuffer,
  limit?: number,
): {
  bytes: Uint8Array;
  capacity: number;
} {
  const shared = isSharedBacking(sab);
  const header = new Int32Array(sab, 0, 8);
  const capacity = sab.byteLength - HEADER_SIZE;
  const writeHead = limit !== undefined ? limit : atomicLoad(header, WRITE_HEAD_OFFSET, shared);
  const readHead = atomicLoad(header, READ_HEAD_OFFSET, shared);

  if (writeHead === readHead) {
    return { bytes: new Uint8Array(0), capacity };
  }

  const data = new Uint8Array(sab, HEADER_SIZE, capacity);
  let bytes: Uint8Array;

  if (writeHead > readHead) {
    bytes = data.slice(readHead, writeHead);
  } else {
    // Wrap-around: readHead..end + 0..writeHead
    const part1 = data.subarray(readHead);
    const part2 = data.subarray(0, writeHead);
    bytes = new Uint8Array(part1.length + part2.length);
    bytes.set(part1);
    bytes.set(part2, part1.length);
  }

  // Advance read head
  atomicStore(header, READ_HEAD_OFFSET, writeHead, shared);

  return { bytes, capacity };
}
