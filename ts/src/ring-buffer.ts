const HEADER_SIZE = 32;
const WRITE_HEAD_OFFSET = 0; // byte offset in i32 units = 0
const READ_HEAD_OFFSET = 1;  // byte offset 4 in i32 units = 1

/** True on little-endian platforms (~99.97% of devices). Enables TypedArray fast path. */
export const IS_LITTLE_ENDIAN =
  new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

/** Header field offsets (i32 indices) for Worker Supervisor (Phase 4.5). */
export const HEARTBEAT_W1_OFFSET = 4;   // i32 index: byte 16 / 4 = 4
export const HEARTBEAT_W2_OFFSET = 5;   // i32 index: byte 20 / 4 = 5
export const SUPERVISOR_FLAGS_OFFSET = 6; // i32 index: byte 24 / 4 = 6
export const OVERFLOW_COUNTER_OFFSET = 7; // i32 index: byte 28 / 4 = 7

export const enum CommandType {
  Noop = 0,
  SpawnEntity = 1,
  DespawnEntity = 2,
  SetPosition = 3,
  SetRotation = 4,
  SetScale = 5,
  SetVelocity = 6,
  SetTextureLayer = 7,
  SetMeshHandle = 8,
  SetRenderPrimitive = 9,
  SetParent = 10,
  SetPrimParams0 = 11,
  SetPrimParams1 = 12,
  SetListenerPosition = 13,
  SetRotation2D = 14,
  SetTransparent = 15,
  SetDepth = 16,

  // Physics: body
  CreateRigidBody = 17,
  DestroyRigidBody = 18,
  CreateCollider = 19,
  DestroyCollider = 20,
  SetLinearDamping = 21,
  SetAngularDamping = 22,
  SetGravityScale = 23,
  SetCCDEnabled = 24,
  ApplyForce = 25,
  ApplyImpulse = 26,
  ApplyTorque = 27,

  // Physics: collider overrides
  SetColliderSensor = 28,
  SetColliderDensity = 29,
  SetColliderRestitution = 30,
  SetColliderFriction = 31,
  SetCollisionGroups = 32,

  // Physics: joints (handle-based, joint_id in every payload)
  CreateRevoluteJoint = 33,
  CreatePrismaticJoint = 34,
  CreateFixedJoint = 35,
  CreateRopeJoint = 36,
  RemoveJoint = 37,
  SetJointMotor = 38,
  SetJointLimits = 39,
  CreateSpringJoint = 40,
  SetSpringParams = 41,
  SetJointAnchorB = 42,
  SetJointAnchorA = 43,

  // Physics: character controller
  CreateCharacterController = 44,
  SetCharacterConfig = 45,
  MoveCharacter = 46,
  SetPhysicsDebugRender = 47,

  // Audit 2026-07: commands added to close unreachable behaviour
  /** Enable Rapier event reporting on a collider (bit0 = collision, bit1 = contact force). */
  SetColliderEvents = 48,
  /** Reposition a physics body — the only way to move a dynamic/fixed body. */
  TeleportBody = 49,
  /** Pin an explicit cull/pick radius. Negative restores automatic derivation. */
  SetBoundingRadius = 50,
  /** Remove a character controller without destroying the entity. */
  DestroyCharacterController = 51,
  /** Explicit "up" axis for the character controller. */
  SetCharacterUp = 52,

  // Phase 17: 2D lighting
  /** Light shape, blend mode and layer mask — renderMeta bits 11-31. */
  SetLightFlags = 53,
  /** Per-entity lighting participation — renderMeta bits 9-10. */
  SetLightingFlags = 54,
  /** Global ambient light. Engine-level: entity_id = 0 sentinel. */
  SetAmbientLight = 55,
  /** Active lighting backend (0=off, 1=lit, 2=gi). Engine-level: entity_id = 0. */
  SetLightingBackend = 56,
  /** Physics gravity at runtime (gx, gy). Engine-level: entity_id = 0. */
  SetGravity = 57,
  /** Per-entity visibility toggle (renderMeta bit 7). */
  SetVisible = 58,
}

/** Payload sizes in bytes for each command type (excluding type + entity_id). */
export const PAYLOAD_SIZES: Record<CommandType, number> = {
  [CommandType.Noop]: 0,
  [CommandType.SpawnEntity]: 1,   // u8: 0=3D, 1=2D
  [CommandType.DespawnEntity]: 0,
  [CommandType.SetPosition]: 12,
  [CommandType.SetRotation]: 16,
  [CommandType.SetScale]: 12,
  [CommandType.SetVelocity]: 12,
  [CommandType.SetTextureLayer]: 4,
  [CommandType.SetMeshHandle]: 4,
  [CommandType.SetRenderPrimitive]: 4,
  [CommandType.SetParent]: 4,
  [CommandType.SetPrimParams0]: 16,
  [CommandType.SetPrimParams1]: 16,
  [CommandType.SetListenerPosition]: 12,
  [CommandType.SetRotation2D]: 4,
  [CommandType.SetTransparent]: 1,
  [CommandType.SetDepth]: 4,

  // Physics: body
  [CommandType.CreateRigidBody]: 1,
  [CommandType.DestroyRigidBody]: 0,
  [CommandType.CreateCollider]: 16,
  [CommandType.DestroyCollider]: 0,
  [CommandType.SetLinearDamping]: 4,
  [CommandType.SetAngularDamping]: 4,
  [CommandType.SetGravityScale]: 4,
  [CommandType.SetCCDEnabled]: 1,
  [CommandType.ApplyForce]: 8,
  [CommandType.ApplyImpulse]: 8,
  [CommandType.ApplyTorque]: 4,

  // Physics: collider overrides
  [CommandType.SetColliderSensor]: 1,
  [CommandType.SetColliderDensity]: 4,
  [CommandType.SetColliderRestitution]: 4,
  [CommandType.SetColliderFriction]: 4,
  [CommandType.SetCollisionGroups]: 4,

  // Physics: joints (handle-based)
  [CommandType.CreateRevoluteJoint]: 16,
  [CommandType.CreatePrismaticJoint]: 16,
  [CommandType.CreateFixedJoint]: 8,
  [CommandType.CreateRopeJoint]: 12,
  [CommandType.RemoveJoint]: 4,
  [CommandType.SetJointMotor]: 12,
  [CommandType.SetJointLimits]: 12,
  [CommandType.CreateSpringJoint]: 12,
  [CommandType.SetSpringParams]: 12,
  [CommandType.SetJointAnchorB]: 12,
  [CommandType.SetJointAnchorA]: 12,

  // Physics: character controller
  [CommandType.CreateCharacterController]: 1,
  [CommandType.SetCharacterConfig]: 16,
  [CommandType.MoveCharacter]: 8,
  [CommandType.SetPhysicsDebugRender]: 1,

  // Audit 2026-07 additions
  [CommandType.SetColliderEvents]: 1,          // event bitmask (u8)
  [CommandType.TeleportBody]: 13,              // x + y + rot (3 × f32) + flags (u8)
  [CommandType.SetBoundingRadius]: 4,          // f32
  [CommandType.DestroyCharacterController]: 0,
  [CommandType.SetCharacterUp]: 8,             // ux + uy (2 × f32)

  // Phase 17: lighting. These must equal the Rust `payload_size()` arms
  // exactly — a mismatch raises no error on either side, it just mis-frames
  // every command that follows in the batch.
  [CommandType.SetLightFlags]: 4,              // type(u8) + blend(u8) + mask(u16)
  [CommandType.SetLightingFlags]: 1,           // flag bitmask (u8)
  [CommandType.SetAmbientLight]: 16,           // r + g + b + intensity (4 × f32)
  [CommandType.SetLightingBackend]: 1,         // backend id (u8)
  [CommandType.SetGravity]: 8,                 // gx + gy (2 × f32)
  [CommandType.SetVisible]: 1,                 // visible flag (u8: 0=hidden, !=0=visible)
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
   * Writes one command, or nothing when it does not fit: then it returns false
   * and logs nothing, because what a full buffer means is the caller's call.
   * `BackpressuredProducer`, which every bridge uses, keeps the command queued
   * for its next flush: for it a full buffer only defers the command.
   */
  tryWriteCommand(cmd: CommandType, entityId: number, payload?: Float32Array | Uint8Array): boolean {
    const payloadSize = PAYLOAD_SIZES[cmd];
    const msgSize = 1 + 4 + payloadSize;

    if (this.freeSpace < msgSize) return false;

    let pos = this.writeHead;

    // Write command type (1 byte)
    this.u8View[pos % this.capacity] = cmd;
    pos++;

    // Write entity ID (4 bytes, little-endian)
    const idPos = pos % this.capacity;
    if (IS_LITTLE_ENDIAN && (idPos & 3) === 0) {
      this.u32View[idPos >> 2] = entityId;
    } else if (idPos + 4 <= this.capacity) {
      this.data.setUint32(idPos, entityId, true);
    } else {
      // Field straddles wrap boundary — write byte-by-byte LE
      this.u8View[idPos % this.capacity]       =  entityId         & 0xFF;
      this.u8View[(idPos + 1) % this.capacity] = (entityId >>  8)  & 0xFF;
      this.u8View[(idPos + 2) % this.capacity] = (entityId >> 16)  & 0xFF;
      this.u8View[(idPos + 3) % this.capacity] = (entityId >> 24)  & 0xFF;
    }
    pos += 4;

    // Write payload
    if (payload && payloadSize > 0) {
      if (payload instanceof Uint8Array) {
        // Byte-level payload (e.g. SetTransparent: 1 byte)
        for (let i = 0; i < payloadSize; i++) {
          this.u8View[(pos + i) % this.capacity] = payload[i];
        }
      } else {
        // f32-level payload (standard path)
        const scratch = RingBufferProducer._scratch;
        if (IS_LITTLE_ENDIAN) {
          for (let i = 0; i < payload.length; i++) {
            const p = (pos + i * 4) % this.capacity;
            if ((p & 3) === 0) {
              this.f32View[p >> 2] = payload[i];
            } else if (p + 4 <= this.capacity) {
              this.data.setFloat32(p, payload[i], true);
            } else {
              // Float straddles wrap boundary — write byte-by-byte LE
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
              // Float straddles wrap boundary — write byte-by-byte LE
              scratch.setFloat32(0, payload[i], true);
              for (let b = 0; b < 4; b++) {
                this.u8View[(p + b) % this.capacity] = scratch.getUint8(b);
              }
            }
          }
        }
      }
      pos += payloadSize;
    }

    // Commit write head
    this.setWriteHead(pos % this.capacity);
    return true;
  }

  /**
   * `tryWriteCommand` for a caller with no queue of its own: a command that
   * does not fit is lost, and this says so.
   */
  writeCommand(cmd: CommandType, entityId: number, payload?: Float32Array | Uint8Array): boolean {
    if (this.tryWriteCommand(cmd, entityId, payload)) return true;
    console.warn(`[Hyperion] Ring buffer full: command ${cmd} for entity ${entityId} dropped (this producer has no backpressure queue)`);
    return false;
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
  if (typeof SharedArrayBuffer !== "undefined" && crossOriginIsolated) {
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
