import { RingBufferProducer, CommandType, CMD_FLAG_BATCH_CONT } from './ring-buffer';
import type { JointHandle, CharacterControllerConfig } from './physics-api';
import {
  CORE_COMMAND_IDS,
  ENGINE_LEVEL_COMMANDS,
  PHYSICS_ONLY_COMMANDS,
  NON_COALESCABLE_COMMANDS,
  PARTIAL_UPDATE_COMMANDS,
  ADDITIVE_UPDATE_COMMANDS,
} from './protocol.generated';

export { PHYSICS_ONLY_COMMANDS };

export const DEFAULT_MAX_CRITICAL_QUEUE_SIZE = 262_144;
const CRITICAL_DESPAWN_HEADROOM = 1024;
const SLOT_PAYLOAD_STRIDE = 16;
const EMPTY_U8 = new Uint8Array(0);
const EMPTY_NUMS: readonly number[] = [];

export type BackpressureMode = 'retry-queue' | 'drop';

export interface QueuedCommand {
  cmd: CommandType;
  entityId: number;
  payload?: Float32Array | Uint8Array;
}

export interface FlushStats {
  /** Commands actually written to the ring buffer this flush. */
  writtenCount: number;
  /** Commands folded into a pending one with the same entity + command type (replaced, or merged for partial updates). */
  coalescedCount: number;
  /** Pending overwrites purged because the entity was despawned. */
  purgedByDespawn: number;
  /** Overwrite commands dropped in 'drop' backpressure mode when the ring buffer was full. */
  droppedCount: number;
}

export interface BackpressuredProducerOptions {
  mode?: BackpressureMode;
  onOverflow?: (count: number) => void;
  /** Maximum pending non-Despawn critical commands before rejecting new criticals (default 262_144). */
  readonly maxCriticalQueueSize?: number;
}

function isNonCoalescable(cmd: CommandType): boolean {
  return NON_COALESCABLE_COMMANDS.has(cmd);
}

function isPartialUpdate(cmd: CommandType): boolean {
  return PARTIAL_UPDATE_COMMANDS.has(cmd);
}

function isAdditiveUpdate(cmd: CommandType): boolean {
  return ADDITIVE_UPDATE_COMMANDS.has(cmd);
}

/**
 * Commands that write the same state as other command types, and so REPLACE
 * the pending ones of the same entity when enqueued. This is how the last call
 * wins where order matters, while the overwrite Map keeps each key's first
 * position (the fairness under backpressure). A rotation in one form replaces
 * a rotation in the other; a teleport (critical, so drained before every
 * overwrite) replaces a pending position and rotation, so position(p) then
 * teleport(t) ends at t instead of reaching WASM as [teleport, position].
 */
const SUPERSEDES: Partial<Record<number, readonly number[]>> = {
  [CommandType.SetRotation]: [CommandType.SetRotation2D],
  [CommandType.SetRotation2D]: [CommandType.SetRotation],
  [CommandType.TeleportBody]: [CommandType.SetPosition, CommandType.SetRotation, CommandType.SetRotation2D],
  [CommandType.CreateCollider]: [
    CommandType.SetColliderSensor,
    CommandType.SetColliderDensity,
    CommandType.SetColliderRestitution,
    CommandType.SetColliderFriction,
    CommandType.SetCollisionGroups,
    CommandType.SetColliderEvents,
  ],
  [CommandType.CreateSegmentCollider]: [
    CommandType.SetColliderSensor,
    CommandType.SetColliderDensity,
    CommandType.SetColliderRestitution,
    CommandType.SetColliderFriction,
    CommandType.SetCollisionGroups,
    CommandType.SetColliderEvents,
  ],
  [CommandType.DestroyCollider]: [
    CommandType.SetColliderSensor,
    CommandType.SetColliderDensity,
    CommandType.SetColliderRestitution,
    CommandType.SetColliderFriction,
    CommandType.SetCollisionGroups,
    CommandType.SetColliderEvents,
  ],
  [CommandType.CreateCharacterController]: [
    CommandType.MoveCharacter,
    CommandType.SetCharacterConfig,
    CommandType.SetCharacterUp,
  ],
  [CommandType.DestroyCharacterController]: [
    CommandType.MoveCharacter,
    CommandType.SetCharacterConfig,
    CommandType.SetCharacterUp,
  ],
};

// Hot-path command ids as module constants: under a per-file transform (vitest,
// isolatedModules) a `const enum` member imported from another module is not
// inlined, and each use is a property load; these run once per queued command.
const SET_PARENT: number = CommandType.SetParent;
const DESPAWN: number = CommandType.DespawnEntity;
const DESPAWN_RECURSIVE: number = CommandType.DespawnRecursive;

/** `SetParent`'s payload value that means "remove the parent". */
const UNPARENT = 0xFFFFFFFF;

interface SlabWriterRing {
  tryWriteSlab(
    cmd: number,
    entityId: number,
    bytes: Uint8Array | null,
    byteOffset: number,
    byteLength: number,
    flags?: number,
  ): boolean;
}

/**
 * Flat typed-array slot pool holding queued command records without per-command
 * JS object or payload buffer allocations. Payloads up to 16 B reside inline in
 * `slab`; larger custom/plugin payloads spill to `extraPayloads`.
 */
class CommandSlotPool {
  capacity = 0;
  cmdPool = new Uint8Array(0);
  idPool = new Uint32Array(0);
  lenPool = new Uint16Array(0);
  isF32Pool = new Uint8Array(0);
  slab = new Uint8Array(0);
  slabF32 = new Float32Array(0);
  slabDv = new DataView(new ArrayBuffer(0));
  extraPayloads: (Uint8Array | null)[] = [];
  private freeList = new Int32Array(0);
  private freeTop = 0;
  private readonly tmpDv8 = new DataView(new ArrayBuffer(8));
  private readonly tmpU8_8 = new Uint8Array(this.tmpDv8.buffer);

  constructor(initialCapacity = 1024) {
    this.grow(initialCapacity);
  }

  private grow(newCap: number): void {
    const oldCap = this.capacity;
    const nextCmd = new Uint8Array(newCap);
    const nextId = new Uint32Array(newCap);
    const nextLen = new Uint16Array(newCap);
    const nextIsF32 = new Uint8Array(newCap);
    const nextSlab = new Uint8Array(newCap * SLOT_PAYLOAD_STRIDE);
    const nextFree = new Int32Array(newCap);

    if (oldCap > 0) {
      nextCmd.set(this.cmdPool);
      nextId.set(this.idPool);
      nextLen.set(this.lenPool);
      nextIsF32.set(this.isF32Pool);
      nextSlab.set(this.slab);
    }
    this.extraPayloads.length = newCap;
    for (let i = oldCap; i < newCap; i++) {
      this.extraPayloads[i] = null;
    }

    this.cmdPool = nextCmd;
    this.idPool = nextId;
    this.lenPool = nextLen;
    this.isF32Pool = nextIsF32;
    this.slab = nextSlab;
    this.slabF32 = new Float32Array(nextSlab.buffer);
    this.slabDv = new DataView(nextSlab.buffer);
    if (this.freeTop > 0) {
      nextFree.set(this.freeList.subarray(0, this.freeTop));
    }
    this.freeList = nextFree;
    for (let i = newCap - 1; i >= oldCap; i--) {
      this.freeList[this.freeTop++] = i;
    }
    this.capacity = newCap;
  }

  alloc(cmd: number, entityId: number, payload?: Float32Array | Uint8Array): number {
    if (this.freeTop === 0) {
      this.grow(this.capacity * 2);
    }
    const slot = this.freeList[--this.freeTop];
    this.cmdPool[slot] = cmd & 0xFF;
    this.idPool[slot] = entityId >>> 0;
    this.writePayload(slot, payload);
    return slot;
  }

  writePayload(slot: number, payload?: Float32Array | Uint8Array): void {
    if (!payload || payload.byteLength === 0) {
      this.lenPool[slot] = 0;
      this.isF32Pool[slot] = payload instanceof Float32Array ? 1 : 0;
      this.extraPayloads[slot] = null;
      return;
    }
    const byteLen = payload.byteLength & 0xFFFF;
    this.lenPool[slot] = byteLen;
    const isF32 = payload instanceof Float32Array ? 1 : 0;
    this.isF32Pool[slot] = isF32;

    if (byteLen <= SLOT_PAYLOAD_STRIDE) {
      this.extraPayloads[slot] = null;
      if (isF32) {
        this.slabF32.set(payload as Float32Array, slot * 4);
      } else {
        this.slab.set(payload as Uint8Array, slot * SLOT_PAYLOAD_STRIDE);
      }
    } else {
      const src = isF32
        ? new Uint8Array(payload.buffer, payload.byteOffset, byteLen)
        : (payload as Uint8Array);
      let extra = this.extraPayloads[slot];
      if (!extra || extra.byteLength < byteLen) {
        extra = new Uint8Array(byteLen);
        this.extraPayloads[slot] = extra;
      }
      extra.set(src);
    }
  }

  free(slot: number): void {
    this.extraPayloads[slot] = null;
    this.freeList[this.freeTop++] = slot;
  }

  clearAll(): void {
    for (let i = 0; i < this.capacity; i++) {
      this.extraPayloads[i] = null;
    }
    this.freeTop = 0;
    for (let i = this.capacity - 1; i >= 0; i--) {
      this.freeList[this.freeTop++] = i;
    }
  }

  parentOfSlot(slot: number): number {
    if (this.lenPool[slot] < 4) return UNPARENT;
    return this.slabDv.getUint32(slot * SLOT_PAYLOAD_STRIDE, true);
  }

  readNextMoveDelta(payload: Float32Array | Uint8Array): [number, number] {
    if (payload instanceof Float32Array) {
      return [payload[0], payload[1]];
    }
    for (let i = 0; i < 8; i++) this.tmpU8_8[i] = payload[i];
    return [this.tmpDv8.getFloat32(0, true), this.tmpDv8.getFloat32(4, true)];
  }

  mergePartialInPlace(slot: number, cmd: CommandType, next: Float32Array | Uint8Array): void {
    const base = slot * SLOT_PAYLOAD_STRIDE;
    const prev0 = this.slab[base];
    const prev1 = this.slab[base + 1];
    this.writePayload(slot, next);
    if (cmd === CommandType.SetLightFlags) {
      if (this.slab[base] & 0x80) this.slab[base] = prev0;
      if (this.slab[base + 1] & 0x80) this.slab[base + 1] = prev1;
    } else {
      const CASTS = 0b0101;
      const RECEIVES = 0b1010;
      let cur = this.slab[base];
      if (cur & 0b0100) cur = (cur & ~CASTS) | (prev0 & CASTS);
      if (cur & 0b1000) cur = (cur & ~RECEIVES) | (prev0 & RECEIVES);
      this.slab[base] = cur;
    }
  }

  mergeAdditiveMoveInPlace(slot: number, next: Float32Array | Uint8Array): void {
    if (this.lenPool[slot] < 8 || next.byteLength < 8) {
      this.writePayload(slot, next);
      return;
    }
    const base = slot * SLOT_PAYLOAD_STRIDE;
    const prevDx = this.slabDv.getFloat32(base, true);
    const prevDy = this.slabDv.getFloat32(base + 4, true);
    const [nextDx, nextDy] = this.readNextMoveDelta(next);
    this.isF32Pool[slot] = next instanceof Float32Array ? 1 : 0;
    this.lenPool[slot] = 8;
    this.slabDv.setFloat32(base, prevDx + nextDx, true);
    this.slabDv.setFloat32(base + 4, prevDy + nextDy, true);
  }

  /** Build a detached typed array payload when writing to mock test sinks without `tryWriteSlab`. */
  buildMockPayload(slot: number): Float32Array | Uint8Array | undefined {
    const len = this.lenPool[slot];
    if (len === 0) return this.isF32Pool[slot] ? new Float32Array(0) : undefined;
    if (len <= SLOT_PAYLOAD_STRIDE) {
      const base = slot * SLOT_PAYLOAD_STRIDE;
      if (this.isF32Pool[slot]) {
        const out = new Float32Array(len >> 2);
        const srcDv = this.slabDv;
        for (let i = 0; i < out.length; i++) {
          out[i] = srcDv.getFloat32(base + i * 4, true);
        }
        return out;
      }
      return Uint8Array.from(this.slab.subarray(base, base + len));
    }
    const extra = this.extraPayloads[slot]!;
    if (this.isF32Pool[slot]) {
      const out = new Float32Array(len >> 2);
      const dv = new DataView(extra.buffer, extra.byteOffset, len);
      for (let i = 0; i < out.length; i++) out[i] = dv.getFloat32(i * 4, true);
      return out;
    }
    return Uint8Array.from(extra.subarray(0, len));
  }

  /** Copy slot payload bytes for `recordingTap` when active. */
  copyTapBytes(slot: number): Uint8Array {
    const len = this.lenPool[slot];
    if (len === 0) return EMPTY_U8;
    if (len <= SLOT_PAYLOAD_STRIDE) {
      const base = slot * SLOT_PAYLOAD_STRIDE;
      const copy = new Uint8Array(len);
      copy.set(this.slab.subarray(base, base + len));
      return copy;
    }
    const extra = this.extraPayloads[slot]!;
    const copy = new Uint8Array(len);
    copy.set(extra.subarray(0, len));
    return copy;
  }
}

export class PrioritizedCommandQueue {
  private readonly pool = new CommandSlotPool(1024);
  private readonly maxCriticalCap: number;
  private critRing = new Int32Array(256);
  private critHead = 0;
  private critCount = 0;
  private overwrites = new Map<number, number>(); // key = entityId * 256 + cmd -> slot index
  /** Committed atomic batches, drained contiguously with `CMD_FLAG_BATCH_CONT`. */
  private committedBatches: number[][] = [];
  private batchDepth = 0;
  private batchStarts: number[] = [];
  private activeBatch: number[] = [];
  private activeOverwriteIdx = new Map<number, number>();
  private readonly _deleteKeys: number[] = [];
  private readonly _purgeKeys: number[] = [];
  /**
   * Pending SetParent overwrites by the parent they point at, so despawning a
   * parent can drop them: otherwise one that waits out the id's quarantine
   * under backpressure lands on whichever entity reuses the id.
   */
  private readonly childrenOf = new Map<number, Set<number>>();
  private _coalescedCount = 0;
  private _purgedByDespawn = 0;

  constructor(maxCriticalQueueSize = DEFAULT_MAX_CRITICAL_QUEUE_SIZE) {
    this.maxCriticalCap = Number.isFinite(maxCriticalQueueSize) && maxCriticalQueueSize >= 0
      ? Math.floor(maxCriticalQueueSize)
      : DEFAULT_MAX_CRITICAL_QUEUE_SIZE;
  }

  get maxCriticalQueueSize(): number {
    return this.maxCriticalCap;
  }

  get criticalCount(): number {
    let n = this.critCount;
    for (let i = 0; i < this.committedBatches.length; i++) {
      n += this.committedBatches[i].length;
    }
    return n;
  }

  get overwriteCount(): number { return this.overwrites.size; }

  private pushCriticalSlot(slot: number): void {
    const cap = this.critRing.length;
    if (this.critCount === cap) {
      const next = new Int32Array(cap * 2);
      const firstLen = cap - this.critHead;
      next.set(this.critRing.subarray(this.critHead, cap), 0);
      if (this.critHead > 0) {
        next.set(this.critRing.subarray(0, this.critHead), firstLen);
      }
      this.critRing = next;
      this.critHead = 0;
    }
    const tail = (this.critHead + this.critCount) % this.critRing.length;
    this.critRing[tail] = slot;
    this.critCount++;
  }

  private criticalLimitFor(cmd: CommandType): number {
    return cmd === DESPAWN || cmd === DESPAWN_RECURSIVE
      ? this.maxCriticalCap + CRITICAL_DESPAWN_HEADROOM
      : this.maxCriticalCap;
  }

  beginBatch(): void {
    this.batchStarts.push(this.activeBatch.length);
    this.batchDepth++;
  }

  endBatch(rollback = false): void {
    if (this.batchDepth === 0) return;
    this.batchDepth--;
    const startIdx = this.batchStarts.pop() ?? 0;
    if (rollback) {
      for (let i = startIdx; i < this.activeBatch.length; i++) {
        this.pool.free(this.activeBatch[i]);
      }
      if (this.batchDepth === 0) {
        this.activeBatch.length = 0;
        this.activeOverwriteIdx.clear();
      } else {
        this.activeBatch.length = startIdx;
        // Rebuild intra-batch overwrite index up to `startIdx`
        this.activeOverwriteIdx.clear();
        for (let i = 0; i < startIdx; i++) {
          const slot = this.activeBatch[i];
          const c = this.pool.cmdPool[slot] as CommandType;
          if (!isNonCoalescable(c)) {
            this.activeOverwriteIdx.set(this.pool.idPool[slot] * 256 + c, i);
          }
        }
      }
      return;
    }
    if (this.batchDepth === 0 && this.activeBatch.length > 0) {
      this.committedBatches.push(this.activeBatch);
      this.activeBatch = [];
      this.activeOverwriteIdx.clear();
    }
  }

  enqueue(cmd: CommandType, entityId: number, payload?: Float32Array | Uint8Array): boolean {
    if (cmd === CommandType.MoveCharacter && payload && payload.byteLength >= 8) {
      const [dx, dy] = this.pool.readNextMoveDelta(payload);
      if (!Number.isFinite(dx) || !Number.isFinite(dy)) return true;
    }
    if (this.batchDepth > 0) {
      return this.enqueueInActiveBatch(cmd, entityId, payload);
    }
    if (isNonCoalescable(cmd)) {
      if (this.criticalCount >= this.criticalLimitFor(cmd)) {
        return false;
      }
      const sup = SUPERSEDES[cmd] ?? EMPTY_NUMS;
      for (let i = 0; i < sup.length; i++) {
        if (this.deleteOverwrite(entityId * 256 + sup[i])) this._coalescedCount++;
      }
      if (cmd === DESPAWN || cmd === DESPAWN_RECURSIVE) {
        this.purgeEntity(entityId);
        this.purgeChildrenOf(entityId);
      }
      const slot = this.pool.alloc(cmd, entityId, payload);
      this.pushCriticalSlot(slot);
      return true;
    }

    const sup = SUPERSEDES[cmd] ?? EMPTY_NUMS;
    for (let i = 0; i < sup.length; i++) {
      if (this.deleteOverwrite(entityId * 256 + sup[i])) this._coalescedCount++;
    }

    const key = entityId * 256 + cmd;
    const prevSlot = this.overwrites.get(key);
    if (prevSlot !== undefined) {
      this._coalescedCount++;
      if (isPartialUpdate(cmd) && this.pool.lenPool[prevSlot] > 0 && payload) {
        this.pool.mergePartialInPlace(prevSlot, cmd, payload);
      } else if (isAdditiveUpdate(cmd) && this.pool.lenPool[prevSlot] >= 8 && payload && payload.byteLength >= 8) {
        this.pool.mergeAdditiveMoveInPlace(prevSlot, payload);
      } else {
        if (cmd === SET_PARENT) this.unindexParentSlot(key, prevSlot);
        this.pool.writePayload(prevSlot, payload);
      }
      if (cmd === SET_PARENT) this.indexParentSlot(key, prevSlot);
      return true;
    }

    // `set` on a live key keeps its FIRST position (the fairness under
    // backpressure): never delete it first, which would move it last.
    const slot = this.pool.alloc(cmd, entityId, payload);
    this.overwrites.set(key, slot);
    if (cmd === SET_PARENT) this.indexParentSlot(key, slot);
    return true;
  }

  private enqueueInActiveBatch(
    cmd: CommandType,
    entityId: number,
    payload?: Float32Array | Uint8Array,
  ): boolean {
    const startIdx = this.batchStarts[this.batchStarts.length - 1] ?? 0;
    const key = entityId * 256 + cmd;
    if (isNonCoalescable(cmd)) {
      let pendingCritInBatch = 0;
      for (let i = 0; i < this.activeBatch.length; i++) {
        if (isNonCoalescable(this.pool.cmdPool[this.activeBatch[i]] as CommandType)) {
          pendingCritInBatch++;
        }
      }
      if (this.criticalCount + pendingCritInBatch >= this.criticalLimitFor(cmd)) {
        return false;
      }
      const sup = SUPERSEDES[cmd] ?? EMPTY_NUMS;
      for (let i = 0; i < sup.length; i++) {
        this.activeOverwriteIdx.delete(entityId * 256 + sup[i]);
      }
      const slot = this.pool.alloc(cmd, entityId, payload);
      this.activeBatch.push(slot);
      return true;
    }
    const existingIdx = this.activeOverwriteIdx.get(key);
    if (existingIdx !== undefined && existingIdx >= startIdx) {
      const prevSlot = this.activeBatch[existingIdx];
      this._coalescedCount++;
      if (isPartialUpdate(cmd) && this.pool.lenPool[prevSlot] > 0 && payload) {
        this.pool.mergePartialInPlace(prevSlot, cmd, payload);
      } else if (isAdditiveUpdate(cmd) && this.pool.lenPool[prevSlot] >= 8 && payload && payload.byteLength >= 8) {
        this.pool.mergeAdditiveMoveInPlace(prevSlot, payload);
      } else {
        this.pool.writePayload(prevSlot, payload);
      }
      return true;
    }
    const idx = this.activeBatch.length;
    const slot = this.pool.alloc(cmd, entityId, payload);
    this.activeBatch.push(slot);
    this.activeOverwriteIdx.set(key, idx);
    return true;
  }

  /** Deletes an overwrite, keeping the parent index in step. */
  private deleteOverwrite(key: number): boolean {
    const slot = this.overwrites.get(key);
    if (slot === undefined) return false;
    if (this.pool.cmdPool[slot] === SET_PARENT) this.unindexParentSlot(key, slot);
    this.overwrites.delete(key);
    this.pool.free(slot);
    return true;
  }

  private unindexParentSlot(key: number, slot: number): void {
    const parent = this.pool.parentOfSlot(slot);
    const keys = this.childrenOf.get(parent);
    keys?.delete(key);
    if (keys?.size === 0) this.childrenOf.delete(parent);
  }

  private indexParentSlot(key: number, slot: number): void {
    const parent = this.pool.parentOfSlot(slot);
    if (parent === UNPARENT) return;
    let keys = this.childrenOf.get(parent);
    if (!keys) this.childrenOf.set(parent, (keys = new Set()));
    keys.add(key);
  }

  /** Drops every pending SetParent that points at `parentId`. */
  private purgeChildrenOf(parentId: number): void {
    const keys = this.childrenOf.get(parentId);
    if (!keys) return;
    this._purgeKeys.length = 0;
    for (const key of keys) {
      this._purgeKeys.push(key);
    }
    for (let i = 0; i < this._purgeKeys.length; i++) {
      if (this.deleteOverwrite(this._purgeKeys[i])) this._purgedByDespawn++;
    }
    this._purgeKeys.length = 0;
    this.childrenOf.delete(parentId);
  }

  /**
   * Purge ALL pending overwrites for a given entity.
   * Uses `CORE_COMMAND_IDS` so plugin opcodes (`64..=127`) are untouched.
   */
  private purgeEntity(entityId: number): void {
    for (let i = 0; i < CORE_COMMAND_IDS.length; i++) {
      const cmdType = CORE_COMMAND_IDS[i];
      // Engine-level commands share the `entity_id = 0` sentinel with real
      // entity 0; despawning it must not take them down as collateral.
      if (entityId === 0 && ENGINE_LEVEL_COMMANDS.has(cmdType)) continue;
      if (this.deleteOverwrite(entityId * 256 + cmdType)) {
        this._purgedByDespawn++;
      }
    }
  }

  private writeSlotToRing(
    rb: RingBufferProducer,
    hasSlabWriter: boolean,
    slot: number,
    flags: number,
  ): boolean {
    const cmd = this.pool.cmdPool[slot];
    const entityId = this.pool.idPool[slot];
    if (hasSlabWriter) {
      const byteLen = this.pool.lenPool[slot];
      if (byteLen === 0) {
        return (rb as unknown as SlabWriterRing).tryWriteSlab(cmd, entityId, null, 0, 0, flags);
      }
      if (byteLen <= SLOT_PAYLOAD_STRIDE) {
        return (rb as unknown as SlabWriterRing).tryWriteSlab(
          cmd,
          entityId,
          this.pool.slab,
          slot * SLOT_PAYLOAD_STRIDE,
          byteLen,
          flags,
        );
      }
      return (rb as unknown as SlabWriterRing).tryWriteSlab(
        cmd,
        entityId,
        this.pool.extraPayloads[slot],
        0,
        byteLen,
        flags,
      );
    }
    return rb.tryWriteCommand(cmd, entityId, this.pool.buildMockPayload(slot), flags);
  }

  private freeAllOverwrites(): void {
    for (const slot of this.overwrites.values()) {
      this.pool.free(slot);
    }
    this.overwrites.clear();
    this.childrenOf.clear();
  }

  /**
   * Drain queued commands into the ring buffer.
   * Critical (lifecycle) commands are written first, then overwrites.
   * Map iteration order is the order of each key's FIRST write, kept on
   * overwrite: under backpressure the keys left over from one flush drain
   * ahead of the others at the next, so no entity starves. Where the order of
   * two command types matters (they write the same state), SUPERSEDES makes
   * the newer one replace the older instead.
   *
   * @param rb - Ring buffer producer to write into.
   * @param tap - Optional recording tap, called for each written command.
   * @param onDespawnWritten - Optional, called with the entity id of each
   *   DespawnEntity once it is WRITTEN (not when it was enqueued).
   * @returns FlushStats with coalescing metrics.
   */
  drainTo(
    rb: RingBufferProducer,
    tap?: ((type: number, entityId: number, payload: Uint8Array, flags?: number) => void) | null,
    onDespawnWritten?: ((entityId: number) => void) | null,
    mode: BackpressureMode = 'retry-queue',
    onDespawnRecursiveWritten?: ((entityId: number) => void) | null,
  ): FlushStats {
    const stats: FlushStats = {
      writtenCount: 0,
      coalescedCount: this._coalescedCount,
      purgedByDespawn: this._purgedByDespawn,
      droppedCount: 0,
    };
    this._coalescedCount = 0;
    this._purgedByDespawn = 0;

    const hasSlabWriter = typeof (rb as unknown as Partial<SlabWriterRing>).tryWriteSlab === 'function';

    // Critical first (never dropped even under 'drop' backpressure).
    let writtenCrit = 0;
    const critCap = this.critRing.length;
    for (; writtenCrit < this.critCount; writtenCrit++) {
      const slot = this.critRing[(this.critHead + writtenCrit) % critCap];
      if (!this.writeSlotToRing(rb, hasSlabWriter, slot, 0)) break;
      const cmd = this.pool.cmdPool[slot];
      const entityId = this.pool.idPool[slot];
      stats.writtenCount++;
      if (tap) {
        tap(cmd, entityId, this.pool.copyTapBytes(slot));
      }
      if (cmd === DESPAWN) onDespawnWritten?.(entityId);
      else if (cmd === DESPAWN_RECURSIVE) onDespawnRecursiveWritten?.(entityId);
      this.pool.free(slot);
    }
    if (writtenCrit > 0) {
      this.critHead = (this.critHead + writtenCrit) % critCap;
      this.critCount -= writtenCrit;
      if (this.critCount === 0) this.critHead = 0;
    }

    // Do not attempt overwrites or batches if any standalone criticals remain unwritten.
    if (this.critCount > 0) {
      if (mode === 'drop' && this.overwrites.size > 0) {
        stats.droppedCount = this.overwrites.size;
        this.freeAllOverwrites();
      }
      return stats;
    }

    // Overwrites
    this._deleteKeys.length = 0;
    let overflowed = false;
    for (const [key, slot] of this.overwrites) {
      if (!this.writeSlotToRing(rb, hasSlabWriter, slot, 0)) {
        overflowed = true;
        break;
      }
      const cmd = this.pool.cmdPool[slot];
      const entityId = this.pool.idPool[slot];
      stats.writtenCount++;
      this._deleteKeys.push(key);
      // The entry is in hand: unindex here rather than look it up again below.
      if (cmd === SET_PARENT) this.unindexParentSlot(key, slot);
      if (tap) {
        tap(cmd, entityId, this.pool.copyTapBytes(slot));
      }
      this.pool.free(slot);
    }
    if (overflowed && mode === 'drop') {
      stats.droppedCount = this.overwrites.size - this._deleteKeys.length;
      for (let i = 0; i < this._deleteKeys.length; i++) {
        this.overwrites.delete(this._deleteKeys[i]);
      }
      this._deleteKeys.length = 0;
      this.freeAllOverwrites();
      return stats;
    }
    for (let i = 0; i < this._deleteKeys.length; i++) {
      this.overwrites.delete(this._deleteKeys[i]);
    }
    this._deleteKeys.length = 0;
    if (overflowed) {
      return stats;
    }

    // Atomic committed batches (commands 0..n-2 have CMD_FLAG_BATCH_CONT, n-1 has 0).
    let b = 0;
    while (b < this.committedBatches.length) {
      const batch = this.committedBatches[b];
      let j = 0;
      for (; j < batch.length; j++) {
        const slot = batch[j];
        const flags = j < batch.length - 1 ? CMD_FLAG_BATCH_CONT : 0;
        if (!this.writeSlotToRing(rb, hasSlabWriter, slot, flags)) break;
        const cmd = this.pool.cmdPool[slot];
        const entityId = this.pool.idPool[slot];
        stats.writtenCount++;
        if (tap) {
          const bytes = this.pool.copyTapBytes(slot);
          if (flags !== 0) {
            tap(cmd, entityId, bytes, flags);
          } else {
            tap(cmd, entityId, bytes);
          }
        }
        if (cmd === DESPAWN) onDespawnWritten?.(entityId);
        else if (cmd === DESPAWN_RECURSIVE) onDespawnRecursiveWritten?.(entityId);
        this.pool.free(slot);
      }
      if (j < batch.length) {
        if (j > 0) {
          this.committedBatches[b] = batch.slice(j);
        }
        break;
      }
      b++;
    }
    if (b > 0) {
      this.committedBatches.splice(0, b);
    }

    return stats;
  }

  clear(): void {
    this.critHead = 0;
    this.critCount = 0;
    this.overwrites.clear();
    this.committedBatches.length = 0;
    this.batchDepth = 0;
    this.batchStarts.length = 0;
    this.activeBatch.length = 0;
    this.activeOverwriteIdx.clear();
    this._deleteKeys.length = 0;
    this._purgeKeys.length = 0;
    this.childrenOf.clear();
    this.pool.clearAll();
    this._coalescedCount = 0;
    this._purgedByDespawn = 0;
  }
}

/**
 * Wraps a RingBufferProducer with command coalescing.
 *
 * ALL commands are queued into a PrioritizedCommandQueue on writeCommand().
 * Lifecycle commands (Spawn/Despawn) go to an ordered critical queue.
 * Non-lifecycle commands use last-write-wins deduplication per (entityId, commandType),
 * except partial updates (53/54), whose payloads are merged field by field.
 * Call flush() once per frame to drain coalesced commands into the ring buffer.
 */
export class BackpressuredProducer {
  private inner: RingBufferProducer;
  private readonly queue: PrioritizedCommandQueue;
  private readonly mode: BackpressureMode;
  private readonly onOverflow?: (count: number) => void;
  private _totalDroppedCount = 0;
  private recordingTap: ((type: number, entityId: number, payload: Uint8Array, flags?: number) => void) | null = null;
  private despawnWritten: ((entityId: number) => void) | null = null;
  private despawnRecursiveWritten: ((entityId: number) => void) | null = null;
  private referenceGuard: ((entityId: number) => boolean) | null = null;
  private absentPhysicsHook: (() => void) | null = null;
  /** True from a flush that left commands queued until one drains the queue (noteDeferral). */
  private deferring = false;
  private warnedCriticalCap = false;

  // Pre-allocated zero-alloc scratch payload views (immediately copied by PrioritizedCommandQueue)
  private readonly _u8_1 = new Uint8Array(1);
  private readonly _u8_4 = new Uint8Array(4);
  private readonly _dv4 = new DataView(this._u8_4.buffer);
  private readonly _u8_8 = new Uint8Array(8);
  private readonly _dv8 = new DataView(this._u8_8.buffer);
  private readonly _u8_12 = new Uint8Array(12);
  private readonly _dv12 = new DataView(this._u8_12.buffer);
  private readonly _u8_13 = new Uint8Array(13);
  private readonly _dv13 = new DataView(this._u8_13.buffer);
  private readonly _u8_16 = new Uint8Array(16);
  private readonly _dv16 = new DataView(this._u8_16.buffer);
  private readonly _f32_1 = new Float32Array(1);
  private readonly _u32_1 = new Uint32Array(this._f32_1.buffer);
  private readonly _f32_2 = new Float32Array(2);
  private readonly _f32_3 = new Float32Array(3);
  private readonly _f32_4 = new Float32Array(4);

  constructor(inner: RingBufferProducer, options: BackpressuredProducerOptions = {}) {
    this.inner = inner;
    this.mode = options.mode ?? 'retry-queue';
    this.onOverflow = options.onOverflow;
    this.queue = new PrioritizedCommandQueue(options.maxCriticalQueueSize);
  }

  get maxCriticalQueueSize(): number {
    return this.queue.maxCriticalQueueSize;
  }

  /** Current backing `RingBufferProducer`. */
  get innerProducer(): RingBufferProducer {
    return this.inner;
  }

  /**
   * Rebind the underlying `RingBufferProducer` during transparent worker restart
   * or Mode A -> B -> C degradation (C9.2), keeping existing EntityHandles valid.
   */
  rebindInner(next: RingBufferProducer): void {
    this.inner = next;
    this.deferring = false;
  }

  setRecordingTap(tap: ((type: number, entityId: number, payload: Uint8Array, flags?: number) => void) | null): void {
    this.recordingTap = tap;
  }

  /**
   * Execute `fn` as an atomic batch: commands enqueued inside are transmitted
   * contiguously with `CMD_FLAG_BATCH_CONT` so Rust applies them together.
   * Nested `batch()` calls coalesce cleanly; thrown exceptions roll back the
   * unflushed batch scope.
   */
  batch(fn: () => void): void {
    this.queue.beginBatch();
    let failed = true;
    try {
      fn();
      failed = false;
    } finally {
      this.queue.endBatch(failed);
    }
  }

  /**
   * Called with the entity id of each DespawnEntity when a flush WRITES it to
   * the ring buffer — under backpressure that can be several frames after
   * `despawnEntity()`. The id allocator's quarantine starts here. Separate from
   * the recording tap, which the user can replace.
   */
  setDespawnWrittenListener(listener: ((entityId: number) => void) | null): void {
    this.despawnWritten = listener;
  }

  /**
   * Called with the root entity id of each DespawnRecursive when written to the
   * ring buffer so `Hyperion` can advance quarantine for all subtree descendants.
   */
  setDespawnRecursiveWrittenListener(listener: ((entityId: number) => void) | null): void {
    this.despawnRecursiveWritten = listener;
  }

  /**
   * Refuses a payload reference to an entity (SetParent's parent) for which
   * `guard` returns false: an id in quarantine, whose SetParent could otherwise
   * wait in the queue until the id belongs to another entity.
   */
  setReferenceGuard(guard: ((entityId: number) => boolean) | null): void {
    this.referenceGuard = guard;
  }

  /**
   * Called at `writeCommand` when a command in `PHYSICS_ONLY_COMMANDS` is
   * written on a build without `physics-2d` (P14).
   */
  setAbsentPhysicsHook(hook: (() => void) | null): void {
    this.absentPhysicsHook = hook;
  }

  get pendingCount(): number {
    return this.queue.criticalCount + this.queue.overwriteCount;
  }

  get totalDroppedCount(): number {
    return this._totalDroppedCount;
  }

  get overflowCount(): number {
    return this.pendingCount + this._totalDroppedCount;
  }

  get ringBufferCapacity(): number {
    return this.inner.capacityBytes;
  }

  get backpressureMode(): BackpressureMode {
    return this.mode;
  }

  get freeSpace(): number {
    return this.inner.freeSpace;
  }

  flush(): FlushStats {
    const stats = this.queue.drainTo(
      this.inner,
      this.recordingTap,
      this.despawnWritten,
      this.mode,
      this.despawnRecursiveWritten,
    );
    if (stats.droppedCount > 0) {
      this._totalDroppedCount += stats.droppedCount;
      this.inner.recordOverflow(stats.droppedCount);
    }
    const overflowed = stats.droppedCount + this.pendingCount;
    if (overflowed > 0) {
      if (stats.droppedCount === 0 && !this.deferring) {
        this.inner.recordOverflow(this.pendingCount);
      }
      this.onOverflow?.(overflowed);
    }
    if (this.queue.criticalCount < this.queue.maxCriticalQueueSize) {
      this.warnedCriticalCap = false;
    }
    this.noteDeferral();
    return stats;
  }

  /**
   * A full ring buffer loses nothing here: what did not fit stays queued for
   * the next flush. Says so once per episode, from the first flush that leaves
   * commands queued until one drains the queue, in dev builds only: under a
   * steady overload every frame would repeat it.
   */
  private noteDeferral(): void {
    const pending = this.pendingCount;
    if (pending === 0) {
      this.deferring = false;
      return;
    }
    if (this.deferring) return;
    this.deferring = true;
    if (typeof __DEV__ === 'undefined' || !__DEV__) return;
    console.warn(`[Hyperion] Ring buffer full: ${pending} commands deferred to the next flush (backpressure). Silent until the queue drains.`);
  }

  writeCommand(cmd: CommandType, entityId: number, payload?: Float32Array | Uint8Array): boolean {
    if (this.absentPhysicsHook && PHYSICS_ONLY_COMMANDS.has(cmd)) {
      this.absentPhysicsHook();
    }
    if (!this.queue.enqueue(cmd, entityId, payload)) {
      this._totalDroppedCount++;
      this.inner.recordOverflow(1);
      this.onOverflow?.(this._totalDroppedCount);
      if (!this.warnedCriticalCap) {
        this.warnedCriticalCap = true;
        if (typeof __DEV__ !== 'undefined' && __DEV__) {
          console.warn(`[Hyperion] Critical command queue cap reached (${this.queue.maxCriticalQueueSize}): dropping command ${cmd} for entity ${entityId}.`);
        }
      }
      return false;
    }
    return true;
  }

  spawnEntity(entityId: number, is2D = false): boolean {
    this._u8_1[0] = is2D ? 1 : 0;
    return this.writeCommand(CommandType.SpawnEntity, entityId, this._u8_1);
  }

  despawnEntity(entityId: number): boolean {
    return this.writeCommand(CommandType.DespawnEntity, entityId);
  }

  setPosition(entityId: number, x: number, y: number, z: number): boolean {
    this._f32_3[0] = x;
    this._f32_3[1] = y;
    this._f32_3[2] = z;
    return this.writeCommand(CommandType.SetPosition, entityId, this._f32_3);
  }

  setTextureLayer(entityId: number, packedIndex: number): boolean {
    this._u32_1[0] = packedIndex;
    return this.writeCommand(CommandType.SetTextureLayer, entityId, this._f32_1);
  }

  setMeshHandle(entityId: number, handle: number): boolean {
    this._u32_1[0] = handle;
    return this.writeCommand(CommandType.SetMeshHandle, entityId, this._f32_1);
  }

  setRenderPrimitive(entityId: number, primitive: number): boolean {
    this._u32_1[0] = primitive;
    return this.writeCommand(CommandType.SetRenderPrimitive, entityId, this._f32_1);
  }

  setVelocity(entityId: number, vx: number, vy: number, vz: number): boolean {
    this._f32_3[0] = vx;
    this._f32_3[1] = vy;
    this._f32_3[2] = vz;
    return this.writeCommand(CommandType.SetVelocity, entityId, this._f32_3);
  }

  setRotation(entityId: number, x: number, y: number, z: number, w: number): boolean {
    this._f32_4[0] = x;
    this._f32_4[1] = y;
    this._f32_4[2] = z;
    this._f32_4[3] = w;
    return this.writeCommand(CommandType.SetRotation, entityId, this._f32_4);
  }

  setScale(entityId: number, sx: number, sy: number, sz: number): boolean {
    this._f32_3[0] = sx;
    this._f32_3[1] = sy;
    this._f32_3[2] = sz;
    return this.writeCommand(CommandType.SetScale, entityId, this._f32_3);
  }

  setParent(entityId: number, parentId: number): boolean {
    if (parentId !== UNPARENT && this.referenceGuard && !this.referenceGuard(parentId)) return false;
    this._u32_1[0] = parentId;
    return this.writeCommand(CommandType.SetParent, entityId, this._f32_1);
  }

  setPrimParams0(entityId: number, p0: number, p1: number, p2: number, p3: number): boolean {
    this._f32_4[0] = p0;
    this._f32_4[1] = p1;
    this._f32_4[2] = p2;
    this._f32_4[3] = p3;
    return this.writeCommand(CommandType.SetPrimParams0, entityId, this._f32_4);
  }

  setPrimParams1(entityId: number, p4: number, p5: number, p6: number, p7: number): boolean {
    this._f32_4[0] = p4;
    this._f32_4[1] = p5;
    this._f32_4[2] = p6;
    this._f32_4[3] = p7;
    return this.writeCommand(CommandType.SetPrimParams1, entityId, this._f32_4);
  }

  setListenerPosition(x: number, y: number, z: number): boolean {
    this._f32_3[0] = x;
    this._f32_3[1] = y;
    this._f32_3[2] = z;
    return this.writeCommand(CommandType.SetListenerPosition, 0, this._f32_3);
  }

  setRotation2D(entityId: number, angle: number): boolean {
    this._f32_1[0] = angle;
    return this.writeCommand(CommandType.SetRotation2D, entityId, this._f32_1);
  }

  setTransparent(entityId: number, value: number): boolean {
    this._u8_1[0] = value & 0xFF;
    return this.writeCommand(CommandType.SetTransparent, entityId, this._u8_1);
  }

  setDepth(entityId: number, z: number): boolean {
    this._f32_1[0] = z;
    return this.writeCommand(CommandType.SetDepth, entityId, this._f32_1);
  }

  setVisible(entityId: number, visible: boolean): boolean {
    this._u8_1[0] = visible ? 1 : 0;
    return this.writeCommand(CommandType.SetVisible, entityId, this._u8_1);
  }

  setActive(entityId: number, active: boolean): boolean {
    this._u8_1[0] = active ? 1 : 0;
    return this.writeCommand(CommandType.SetActive, entityId, this._u8_1);
  }

  setAnchor(entityId: number, px: number, py: number): boolean {
    this._f32_2[0] = px;
    this._f32_2[1] = py;
    return this.writeCommand(CommandType.SetAnchor, entityId, this._f32_2);
  }

  setSkew(entityId: number, kx: number, ky: number): boolean {
    this._f32_2[0] = kx;
    this._f32_2[1] = ky;
    return this.writeCommand(CommandType.SetSkew, entityId, this._f32_2);
  }

  setAlpha(entityId: number, alpha: number): boolean {
    this._f32_1[0] = alpha;
    return this.writeCommand(CommandType.SetAlpha, entityId, this._f32_1);
  }

  despawnRecursive(entityId: number): boolean {
    return this.writeCommand(CommandType.DespawnRecursive, entityId);
  }

  unparentKeepWorld(entityId: number): boolean {
    return this.writeCommand(CommandType.UnparentKeepWorld, entityId);
  }

  setBlendMode(entityId: number, mode: number): boolean {
    this._u8_1[0] = mode & 0xFF;
    return this.writeCommand(CommandType.SetBlendMode, entityId, this._u8_1);
  }

  setAlphaTest(entityId: number, threshold: number): boolean {
    this._f32_1[0] = threshold;
    return this.writeCommand(CommandType.SetAlphaTest, entityId, this._f32_1);
  }

  // ── Physics: body ──

  createRigidBody(entityId: number, bodyType: number): boolean {
    this._u8_1[0] = bodyType & 0xFF;
    return this.writeCommand(CommandType.CreateRigidBody, entityId, this._u8_1);
  }

  destroyRigidBody(entityId: number): boolean {
    return this.writeCommand(CommandType.DestroyRigidBody, entityId);
  }

  createCollider(entityId: number, shapeType: number, ...params: number[]): boolean {
    this._u8_16.fill(0);
    this._u8_16[0] = shapeType & 0xFF;
    for (let i = 0; i < Math.min(params.length, 3); i++) {
      this._dv16.setFloat32(1 + i * 4, params[i], true);
    }
    return this.writeCommand(CommandType.CreateCollider, entityId, this._u8_16);
  }

  createSegmentCollider(entityId: number, ax: number, ay: number, bx: number, by: number): boolean {
    this._f32_4[0] = ax;
    this._f32_4[1] = ay;
    this._f32_4[2] = bx;
    this._f32_4[3] = by;
    return this.writeCommand(CommandType.CreateSegmentCollider, entityId, this._f32_4);
  }

  destroyCollider(entityId: number): boolean {
    return this.writeCommand(CommandType.DestroyCollider, entityId);
  }

  setLinearDamping(entityId: number, damping: number): boolean {
    this._f32_1[0] = damping;
    return this.writeCommand(CommandType.SetLinearDamping, entityId, this._f32_1);
  }

  setAngularDamping(entityId: number, damping: number): boolean {
    this._f32_1[0] = damping;
    return this.writeCommand(CommandType.SetAngularDamping, entityId, this._f32_1);
  }

  setGravityScale(entityId: number, scale: number): boolean {
    this._f32_1[0] = scale;
    return this.writeCommand(CommandType.SetGravityScale, entityId, this._f32_1);
  }

  setCCDEnabled(entityId: number, enabled: boolean): boolean {
    this._u8_1[0] = enabled ? 1 : 0;
    return this.writeCommand(CommandType.SetCCDEnabled, entityId, this._u8_1);
  }

  /** Apply a continuous force (persists across physics steps until {@link resetForces} is called). */
  applyForce(entityId: number, fx: number, fy: number): boolean {
    this._f32_2[0] = fx;
    this._f32_2[1] = fy;
    return this.writeCommand(CommandType.ApplyForce, entityId, this._f32_2);
  }

  /** Apply an instantaneous linear impulse. */
  applyImpulse(entityId: number, ix: number, iy: number): boolean {
    this._f32_2[0] = ix;
    this._f32_2[1] = iy;
    return this.writeCommand(CommandType.ApplyImpulse, entityId, this._f32_2);
  }

  /**
   * Apply an instantaneous angular (torque) impulse (`CommandType.ApplyTorque`).
   * Compatibility alias for {@link applyTorqueImpulse}; use {@link addTorque} for continuous torque.
   */
  applyTorque(entityId: number, torqueImpulse: number): boolean {
    return this.applyTorqueImpulse(entityId, torqueImpulse);
  }

  /** Apply an instantaneous angular (torque) impulse (`CommandType.ApplyTorque`). */
  applyTorqueImpulse(entityId: number, torqueImpulse: number): boolean {
    this._f32_1[0] = torqueImpulse;
    return this.writeCommand(CommandType.ApplyTorque, entityId, this._f32_1);
  }

  /** Apply a continuous torque (`CommandType.AddTorque`, persists until {@link resetForces} is called). */
  addTorque(entityId: number, torque: number): boolean {
    this._f32_1[0] = torque;
    return this.writeCommand(CommandType.AddTorque, entityId, this._f32_1);
  }

  /** Reset accumulated continuous forces and torques on this body (preserves linear and angular velocity). */
  resetForces(entityId: number): boolean {
    return this.writeCommand(CommandType.ResetForces, entityId);
  }

  // ── Physics: collider overrides ──

  setColliderSensor(entityId: number, sensor: boolean): boolean {
    this._u8_1[0] = sensor ? 1 : 0;
    return this.writeCommand(CommandType.SetColliderSensor, entityId, this._u8_1);
  }

  setColliderDensity(entityId: number, density: number): boolean {
    this._f32_1[0] = density;
    return this.writeCommand(CommandType.SetColliderDensity, entityId, this._f32_1);
  }

  setColliderRestitution(entityId: number, restitution: number): boolean {
    this._f32_1[0] = restitution;
    return this.writeCommand(CommandType.SetColliderRestitution, entityId, this._f32_1);
  }

  setColliderFriction(entityId: number, friction: number): boolean {
    this._f32_1[0] = friction;
    return this.writeCommand(CommandType.SetColliderFriction, entityId, this._f32_1);
  }

  setCollisionGroups(entityId: number, membership: number, filter: number): boolean {
    this._dv4.setUint16(0, membership & 0xFFFF, true);
    this._dv4.setUint16(2, filter & 0xFFFF, true);
    return this.writeCommand(CommandType.SetCollisionGroups, entityId, this._u8_4);
  }

  // ── Physics: joints ──

  private _nextJointId = 1;

  createRevoluteJoint(entityA: number, entityB: number, anchorAx: number, anchorAy: number): JointHandle {
    const jointId = this._nextJointId++;
    this._dv16.setUint32(0, jointId, true);
    this._dv16.setUint32(4, entityB, true);
    this._dv16.setFloat32(8, anchorAx, true);
    this._dv16.setFloat32(12, anchorAy, true);
    this.writeCommand(CommandType.CreateRevoluteJoint, entityA, this._u8_16);
    return { __brand: 'JointHandle' as const, _jointId: jointId, _entityA: entityA };
  }

  createPrismaticJoint(entityA: number, entityB: number, axisX: number, axisY: number): JointHandle {
    const jointId = this._nextJointId++;
    this._dv16.setUint32(0, jointId, true);
    this._dv16.setUint32(4, entityB, true);
    this._dv16.setFloat32(8, axisX, true);
    this._dv16.setFloat32(12, axisY, true);
    this.writeCommand(CommandType.CreatePrismaticJoint, entityA, this._u8_16);
    return { __brand: 'JointHandle' as const, _jointId: jointId, _entityA: entityA };
  }

  createFixedJoint(entityA: number, entityB: number): JointHandle {
    const jointId = this._nextJointId++;
    this._dv8.setUint32(0, jointId, true);
    this._dv8.setUint32(4, entityB, true);
    this.writeCommand(CommandType.CreateFixedJoint, entityA, this._u8_8);
    return { __brand: 'JointHandle' as const, _jointId: jointId, _entityA: entityA };
  }

  createRopeJoint(entityA: number, entityB: number, maxDist: number): JointHandle {
    const jointId = this._nextJointId++;
    this._dv12.setUint32(0, jointId, true);
    this._dv12.setUint32(4, entityB, true);
    this._dv12.setFloat32(8, maxDist, true);
    this.writeCommand(CommandType.CreateRopeJoint, entityA, this._u8_12);
    return { __brand: 'JointHandle' as const, _jointId: jointId, _entityA: entityA };
  }

  createSpringJoint(entityA: number, entityB: number, restLength: number): JointHandle {
    const jointId = this._nextJointId++;
    this._dv12.setUint32(0, jointId, true);
    this._dv12.setUint32(4, entityB, true);
    this._dv12.setFloat32(8, restLength, true);
    this.writeCommand(CommandType.CreateSpringJoint, entityA, this._u8_12);
    return { __brand: 'JointHandle' as const, _jointId: jointId, _entityA: entityA };
  }

  removeJoint(joint: JointHandle): void {
    this._dv4.setUint32(0, joint._jointId, true);
    this.writeCommand(CommandType.RemoveJoint, joint._entityA, this._u8_4);
  }

  setJointMotor(joint: JointHandle, targetVel: number, maxForce: number): void {
    this._dv12.setUint32(0, joint._jointId, true);
    this._dv12.setFloat32(4, targetVel, true);
    this._dv12.setFloat32(8, maxForce, true);
    this.writeCommand(CommandType.SetJointMotor, joint._entityA, this._u8_12);
  }

  setJointLimits(joint: JointHandle, min: number, max: number): void {
    this._dv12.setUint32(0, joint._jointId, true);
    this._dv12.setFloat32(4, min, true);
    this._dv12.setFloat32(8, max, true);
    this.writeCommand(CommandType.SetJointLimits, joint._entityA, this._u8_12);
  }

  setSpringParams(joint: JointHandle, stiffness: number, damping: number): void {
    this._dv12.setUint32(0, joint._jointId, true);
    this._dv12.setFloat32(4, stiffness, true);
    this._dv12.setFloat32(8, damping, true);
    this.writeCommand(CommandType.SetSpringParams, joint._entityA, this._u8_12);
  }

  setJointAnchorA(joint: JointHandle, ax: number, ay: number): void {
    this._dv12.setUint32(0, joint._jointId, true);
    this._dv12.setFloat32(4, ax, true);
    this._dv12.setFloat32(8, ay, true);
    this.writeCommand(CommandType.SetJointAnchorA, joint._entityA, this._u8_12);
  }

  setJointAnchorB(joint: JointHandle, bx: number, by: number): void {
    this._dv12.setUint32(0, joint._jointId, true);
    this._dv12.setFloat32(4, bx, true);
    this._dv12.setFloat32(8, by, true);
    this.writeCommand(CommandType.SetJointAnchorB, joint._entityA, this._u8_12);
  }

  // ── Physics: character controller ──

  createCharacterController(entityId: number): void {
    this._u8_1[0] = 0;
    this.writeCommand(CommandType.CreateCharacterController, entityId, this._u8_1);
  }

  setCharacterConfig(entityId: number, config: CharacterControllerConfig): void {
    const slide = config.slide ?? true;
    const climbAngle = config.maxSlopeClimbAngle ?? Math.PI / 4;
    const slideAngle = config.minSlopeSlideAngle ?? Math.PI / 4;
    const autostep = config.autostep === undefined ? false : config.autostep;
    const snap = config.snapToGround === undefined ? 0.2 : config.snapToGround;
    const snapRel = config.snapRelative ?? true;

    let flags = 0;
    if (slide) flags |= 0x01;
    if (autostep !== false) {
      flags |= 0x02;
      if (autostep.includeDynamic ?? true) flags |= 0x04;
      const rel = autostep.relative ? 1 : 0;
      flags |= (rel << 4) | (rel << 5);
    }
    if (snap !== false) flags |= 0x08;
    if (snapRel) flags |= 0x40;

    this._u8_16[0] = flags;
    this._dv16.setFloat32(1, climbAngle, true);
    this._dv16.setFloat32(5, slideAngle, true);
    this._dv16.setUint16(9, autostep !== false ? Math.round(autostep.maxHeight * 100) : 0, true);
    this._dv16.setUint16(11, autostep !== false ? Math.round(autostep.minWidth * 100) : 0, true);
    this._dv16.setUint16(13, snap !== false ? Math.round(snap * 100) : 0, true);
    this._u8_16[15] = 0;

    this.writeCommand(CommandType.SetCharacterConfig, entityId, this._u8_16);
  }

  moveCharacter(entityId: number, dx: number, dy: number): void {
    this._f32_2[0] = dx;
    this._f32_2[1] = dy;
    this._dv8.setFloat32(0, dx, true);
    this._dv8.setFloat32(4, dy, true);
    this.writeCommand(CommandType.MoveCharacter, entityId, this._u8_8);
  }

  /**
   * Toggle physics debug rendering (Phase 16). Coalescable last-write-wins;
   * only effective on physics-debug WASM builds (no-op otherwise).
   */
  setPhysicsDebugRender(enabled: boolean): void {
    this._u8_1[0] = enabled ? 1 : 0;
    this.writeCommand(CommandType.SetPhysicsDebugRender, 0, this._u8_1);
  }

  // ── Audit 2026-07 additions ──────────────────────────────────

  /**
   * Enable Rapier event reporting on this entity's collider.
   * Colliders are created with events OFF, so without this call no
   * `onCollisionStart` / `onContactForce` callback can ever fire.
   * Works before the collider exists (staged onto the pending collider).
   */
  setColliderEvents(entityId: number, collision: boolean, contactForce = false): boolean {
    const mask = (collision ? 0x01 : 0) | (contactForce ? 0x02 : 0);
    this._u8_1[0] = mask;
    return this.writeCommand(CommandType.SetColliderEvents, entityId, this._u8_1);
  }

  /**
   * Reposition a physics body. This is the only way to move a dynamic or
   * fixed body — `setPosition` alone is overwritten by the next physics step
   * for bodies Rapier owns.
   */
  teleportBody(entityId: number, x: number, y: number, rot = 0, zeroVelocity = true): boolean {
    this._dv13.setFloat32(0, x, true);
    this._dv13.setFloat32(4, y, true);
    this._dv13.setFloat32(8, rot, true);
    this._u8_13[12] = zeroVelocity ? 0x01 : 0x00;
    return this.writeCommand(CommandType.TeleportBody, entityId, this._u8_13);
  }

  /**
   * Pin an explicit culling / hit-test radius, disabling the automatic
   * derivation from the world matrix. Pass a negative value to restore it.
   */
  setBoundingRadius(entityId: number, radius: number): boolean {
    this._f32_1[0] = radius;
    return this.writeCommand(CommandType.SetBoundingRadius, entityId, this._f32_1);
  }

  /** Remove this entity's character controller without destroying the entity. */
  destroyCharacterController(entityId: number): boolean {
    return this.writeCommand(CommandType.DestroyCharacterController, entityId);
  }

  /**
   * Explicit "up" axis for the character controller. When unset the engine
   * derives it from gravity (`up = -normalize(gravity)`), falling back to
   * +Y when gravity is zero.
   */
  setCharacterUp(entityId: number, ux: number, uy: number): boolean {
    this._f32_2[0] = ux;
    this._f32_2[1] = uy;
    return this.writeCommand(CommandType.SetCharacterUp, entityId, this._f32_2);
  }

  // ── Phase 17: 2D lighting ────────────────────────────────────

  /**
   * Describe a light: shape, blend mode and the 16 layers it illuminates.
   * Colour, range and cone angles travel through `setPrimParams0/1` instead —
   * they are ordinary f32 and fit the existing slots.
   */
  setLightFlags(
    entityId: number,
    lightType: number | null,
    blendMode: number | null,
    lightMask: number,
  ): boolean {
    this._u8_4[0] = lightType === null ? 0x80 : lightType & 0b111;
    this._u8_4[1] = blendMode === null ? 0x80 : blendMode & 0b11;
    this._dv4.setUint16(2, lightMask & 0xffff, true);
    return this.writeCommand(CommandType.SetLightFlags, entityId, this._u8_4);
  }

  /**
   * Per-entity lighting participation. Both default to off: an entity opts in
   * to casting shadows and to being lit, so unlit sprites skip the light
   * buffer lookup entirely.
   */
  setLightingFlags(
    entityId: number,
    castsShadow: boolean | null,
    receivesLight: boolean | null,
  ): boolean {
    const bits =
      (castsShadow ? 0b0001 : 0) |
      (receivesLight ? 0b0010 : 0) |
      (castsShadow === null ? 0b0100 : 0) |
      (receivesLight === null ? 0b1000 : 0);
    this._u8_1[0] = bits;
    return this.writeCommand(CommandType.SetLightingFlags, entityId, this._u8_1);
  }

  /**
   * Global ambient light. Engine-level (`entity_id = 0` sentinel), like
   * `setPhysicsDebugRender`. It becomes the clear colour of the light
   * accumulation buffer, which is why global light costs nothing to render.
   */
  setAmbientLight(r: number, g: number, b: number, intensity = 1.0): boolean {
    this._f32_4[0] = r;
    this._f32_4[1] = g;
    this._f32_4[2] = b;
    this._f32_4[3] = intensity;
    return this.writeCommand(CommandType.SetAmbientLight, 0, this._f32_4);
  }

  /** Select the lighting backend: 0=off, 1=lit, 2=gi. Engine-level. */
  setLightingBackend(backend: number): boolean {
    this._u8_1[0] = backend & 0xff;
    return this.writeCommand(CommandType.SetLightingBackend, 0, this._u8_1);
  }

  /** Set runtime physics gravity `(gx, gy)` in world units/s². Engine-level (`entity_id = 0`). */
  setGravity(gx: number, gy: number): boolean {
    this._f32_2[0] = gx;
    this._f32_2[1] = gy;
    return this.writeCommand(CommandType.SetGravity, 0, this._f32_2);
  }

  // ── C6.2: Rapier2D 2.0 extended physics commands (134..=148) ────

  setLinearVelocity(entityId: number, vx: number, vy: number): boolean {
    this._f32_2[0] = vx;
    this._f32_2[1] = vy;
    return this.writeCommand(CommandType.SetLinearVelocity, entityId, this._f32_2);
  }

  setAngularVelocity(entityId: number, av: number): boolean {
    this._f32_1[0] = av;
    return this.writeCommand(CommandType.SetAngularVelocity, entityId, this._f32_1);
  }

  setLockedAxes(entityId: number, bits: number): boolean {
    this._u8_1[0] = bits & 0x07;
    return this.writeCommand(CommandType.SetLockedAxes, entityId, this._u8_1);
  }

  applyForceAtPoint(entityId: number, fx: number, fy: number, px: number, py: number): boolean {
    this._f32_4[0] = fx;
    this._f32_4[1] = fy;
    this._f32_4[2] = px;
    this._f32_4[3] = py;
    return this.writeCommand(CommandType.ApplyForceAtPoint, entityId, this._f32_4);
  }

  applyImpulseAtPoint(entityId: number, ix: number, iy: number, px: number, py: number): boolean {
    this._f32_4[0] = ix;
    this._f32_4[1] = iy;
    this._f32_4[2] = px;
    this._f32_4[3] = py;
    return this.writeCommand(CommandType.ApplyImpulseAtPoint, entityId, this._f32_4);
  }

  setAdditionalMassProperties(
    entityId: number,
    mass: number,
    comX: number,
    comY: number,
    inertia: number,
  ): boolean {
    this._f32_4[0] = mass;
    this._f32_4[1] = comX;
    this._f32_4[2] = comY;
    this._f32_4[3] = inertia;
    return this.writeCommand(CommandType.SetAdditionalMassProperties, entityId, this._f32_4);
  }

  setBodyFlags(entityId: number, flagId: number, b0 = 0, val = 0): boolean {
    this._u8_8[0] = flagId & 0xff;
    this._u8_8[1] = b0 & 0xff;
    this._u8_8[2] = 0;
    this._u8_8[3] = 0;
    this._dv8.setFloat32(4, val, true);
    return this.writeCommand(CommandType.SetBodyFlags, entityId, this._u8_8);
  }

  setIntegrationParams(paramId: number, f0: number, f1 = 0, f2 = 0): boolean {
    this._u8_16[0] = paramId & 0xff;
    this._u8_16[1] = 0;
    this._u8_16[2] = 0;
    this._u8_16[3] = 0;
    this._dv16.setFloat32(4, f0, true);
    this._dv16.setFloat32(8, f1, true);
    this._dv16.setFloat32(12, f2, true);
    return this.writeCommand(CommandType.SetIntegrationParams, 0, this._u8_16);
  }

  createColliderEx(
    entityId: number,
    shapeKind: number,
    flags: number,
    activeEvents: number,
    isSensor: boolean,
    p0: number,
    p1: number,
    aux = 0,
    extra?: Uint8Array,
  ): boolean {
    const extraLen = extra?.byteLength ?? 0;
    const payload = extraLen > 0 ? new Uint8Array(16 + extraLen) : this._u8_16;
    const dv = extraLen > 0 ? new DataView(payload.buffer, payload.byteOffset, 16) : this._dv16;
    payload[0] = shapeKind & 0xff;
    payload[1] = flags & 0xff;
    payload[2] = activeEvents & 0xff;
    payload[3] = isSensor ? 1 : 0;
    dv.setFloat32(4, p0, true);
    dv.setFloat32(8, p1, true);
    dv.setFloat32(12, aux, true);
    if (extra && extraLen > 0) {
      payload.set(extra, 16);
    }
    return this.writeCommand(CommandType.CreateColliderEx, entityId, payload);
  }

  setColliderMaterialEx(
    entityId: number,
    op: number,
    b1: number,
    colliderIndex = 0,
    f0 = 0,
    f1 = 0,
    f2 = 0,
  ): boolean {
    this._u8_16[0] = op & 0xff;
    this._u8_16[1] = b1 & 0xff;
    this._dv16.setUint16(2, colliderIndex & 0xffff, true);
    this._dv16.setFloat32(4, f0, true);
    this._dv16.setFloat32(8, f1, true);
    this._dv16.setFloat32(12, f2, true);
    return this.writeCommand(CommandType.SetColliderMaterialEx, entityId, this._u8_16);
  }

  setCollisionGroups32(entityId: number, membership: number, filter: number): boolean {
    this._dv8.setUint32(0, membership >>> 0, true);
    this._dv8.setUint32(4, filter >>> 0, true);
    return this.writeCommand(CommandType.SetCollisionGroups32, entityId, this._u8_8);
  }

  setSolverGroups32(entityId: number, membership: number, filter: number): boolean {
    this._dv8.setUint32(0, membership >>> 0, true);
    this._dv8.setUint32(4, filter >>> 0, true);
    return this.writeCommand(CommandType.SetSolverGroups32, entityId, this._u8_8);
  }

  createJointEx(
    entityA: number,
    entityB: number,
    kind: number,
    param0 = 0,
  ): JointHandle {
    const jointId = this._nextJointId++;
    this._dv16.setUint32(0, jointId, true);
    this._dv16.setUint32(4, entityB, true);
    this._u8_16[8] = kind & 0xff;
    this._u8_16[9] = 0;
    this._u8_16[10] = 0;
    this._u8_16[11] = 0;
    this._dv16.setFloat32(12, param0, true);
    this.writeCommand(CommandType.CreateJointEx, entityA, this._u8_16);
    return { __brand: 'JointHandle' as const, _jointId: jointId, _entityA: entityA };
  }

  setJointEx(
    joint: JointHandle,
    op: number,
    b1 = 0,
    b2 = 0,
    f0 = 0,
    f1 = 0,
  ): boolean {
    this._dv16.setUint32(0, joint._jointId, true);
    this._u8_16[4] = op & 0xff;
    this._u8_16[5] = b1 & 0xff;
    this._u8_16[6] = b2 & 0xff;
    this._u8_16[7] = 0;
    this._dv16.setFloat32(8, f0, true);
    this._dv16.setFloat32(12, f1, true);
    return this.writeCommand(CommandType.SetJointEx, joint._entityA, this._u8_16);
  }

  setCharacterConfigEx(
    entityId: number,
    flags: number,
    offset = 0,
    mass = 1,
  ): boolean {
    this._u8_16[0] = flags & 0xff;
    this._u8_16[1] = 0;
    this._u8_16[2] = 0;
    this._u8_16[3] = 0;
    this._dv16.setFloat32(4, offset, true);
    this._dv16.setFloat32(8, mass, true);
    this._dv16.setFloat32(12, 0, true);
    return this.writeCommand(CommandType.SetCharacterConfigEx, entityId, this._u8_16);
  }
}
