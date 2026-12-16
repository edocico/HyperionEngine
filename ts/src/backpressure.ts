import { RingBufferProducer, CommandType, CMD_FLAG_BATCH_CONT } from './ring-buffer';
import type { JointHandle, CharacterControllerConfig } from './physics-api';
import {
  MAX_COMMAND_TYPE,
  ENGINE_LEVEL_COMMANDS,
  PHYSICS_ONLY_COMMANDS,
  NON_COALESCABLE_COMMANDS,
  PARTIAL_UPDATE_COMMANDS,
  ADDITIVE_UPDATE_COMMANDS,
} from './protocol.generated';

export { PHYSICS_ONLY_COMMANDS };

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

function readMoveDelta(payload: Uint8Array): [number, number] {
  const dv = new DataView(payload.buffer, payload.byteOffset, 8);
  return [dv.getFloat32(0, true), dv.getFloat32(4, true)];
}

/**
 * Sum two queued 8-byte `MoveCharacter` (`[dx: f32, dy: f32]`) payloads into a
 * fresh 8-byte buffer, matching Rust's step-by-step `f32` accumulation.
 */
function mergeAdditiveMovePayload(prev: Uint8Array, next: Uint8Array): Uint8Array {
  if (prev.byteLength < 8 || next.byteLength < 8) return Uint8Array.from(next);
  const [prevDx, prevDy] = readMoveDelta(prev);
  const [nextDx, nextDy] = readMoveDelta(next);
  const out = new Uint8Array(8);
  const dv = new DataView(out.buffer);
  dv.setFloat32(0, prevDx + nextDx, true);
  dv.setFloat32(4, prevDy + nextDy, true);
  return out;
}

/**
 * Compose two queued partial updates of the same (entity, command) into ONE
 * payload whose effect on the Rust handler equals applying `prev` then `next`.
 *
 * Wire formats (see the producers below and command_processor.rs):
 * - SetLightFlags (53), 4 bytes: [0] lightType, [1] blendMode — bit 7 set means
 *   "preserve"; [2..3] lightMask u16 LE, always a value (no preserve form).
 * - SetLightingFlags (54), 1 byte: bit0 castsShadow, bit1 receivesLight values;
 *   bit2 / bit3 mean "preserve castsShadow / receivesLight".
 *
 * Must return a fresh array: `prev` and `next` may be the caller's buffers.
 */
function mergePartialPayload(cmd: CommandType, prev: Uint8Array, next: Uint8Array): Uint8Array {
  const out = Uint8Array.from(next);
  // A field `next` preserves defers to `prev`'s field WHOLE, preserve marker
  // included: if `prev` also said "leave it alone", so must the merge — copying
  // only the value would turn that into an explicit write of whatever it held.
  if (cmd === CommandType.SetLightFlags) {
    if (next[0] & 0x80) out[0] = prev[0];
    if (next[1] & 0x80) out[1] = prev[1];
  } else {
    // SetLightingFlags: each flag is a (value, preserve) bit pair.
    const CASTS = 0b0101;
    const RECEIVES = 0b1010;
    if (next[0] & 0b0100) out[0] = (out[0] & ~CASTS) | (prev[0] & CASTS);
    if (next[0] & 0b1000) out[0] = (out[0] & ~RECEIVES) | (prev[0] & RECEIVES);
  }
  return out;
}

function asBytes(p: Float32Array | Uint8Array): Uint8Array {
  return new Uint8Array(p.buffer, p.byteOffset, p.byteLength);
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

/** `SetParent`'s payload value that means "remove the parent". */
const UNPARENT = 0xFFFFFFFF;

/** The parent id a SetParent payload carries (written as a u32 in a Float32Array). */
function parentOf(payload: Float32Array | Uint8Array | undefined): number {
  return payload ? new DataView(payload.buffer, payload.byteOffset, 4).getUint32(0, true) : UNPARENT;
}

export class PrioritizedCommandQueue {
  private critical: QueuedCommand[] = [];
  private overwrites = new Map<number, QueuedCommand>(); // key = entityId * 256 + cmd
  /** Committed atomic batches, drained contiguously with `CMD_FLAG_BATCH_CONT`. */
  private committedBatches: QueuedCommand[][] = [];
  private batchDepth = 0;
  private batchStarts: number[] = [];
  private activeBatch: QueuedCommand[] = [];
  private activeOverwriteIdx = new Map<number, number>();
  /**
   * Pending SetParent overwrites by the parent they point at, so despawning a
   * parent can drop them: otherwise one that waits out the id's quarantine
   * under backpressure lands on whichever entity reuses the id.
   */
  private readonly childrenOf = new Map<number, Set<number>>();
  private _coalescedCount = 0;
  private _purgedByDespawn = 0;

  get criticalCount(): number {
    let n = this.critical.length;
    for (let i = 0; i < this.committedBatches.length; i++) {
      n += this.committedBatches[i].length;
    }
    return n;
  }
  get overwriteCount(): number { return this.overwrites.size; }

  beginBatch(): void {
    this.batchStarts.push(this.activeBatch.length);
    this.batchDepth++;
  }

  endBatch(rollback = false): void {
    if (this.batchDepth === 0) return;
    this.batchDepth--;
    const startIdx = this.batchStarts.pop() ?? 0;
    if (rollback) {
      if (this.batchDepth === 0) {
        this.activeBatch.length = 0;
        this.activeOverwriteIdx.clear();
      } else {
        this.activeBatch.length = startIdx;
        // Rebuild intra-batch overwrite index up to `startIdx`
        this.activeOverwriteIdx.clear();
        for (let i = 0; i < startIdx; i++) {
          const item = this.activeBatch[i];
          if (!isNonCoalescable(item.cmd)) {
            this.activeOverwriteIdx.set(item.entityId * 256 + item.cmd, i);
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

  enqueue(cmd: CommandType, entityId: number, payload?: Float32Array | Uint8Array): void {
    if (cmd === CommandType.MoveCharacter && payload && payload.byteLength >= 8) {
      const [dx, dy] = readMoveDelta(asBytes(payload));
      if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
    }
    if (this.batchDepth > 0) {
      this.enqueueInActiveBatch(cmd, entityId, payload);
      return;
    }
    for (const older of SUPERSEDES[cmd] ?? []) {
      if (this.deleteOverwrite(entityId * 256 + older)) this._coalescedCount++;
    }
    if (isNonCoalescable(cmd)) {
      if (cmd === CommandType.DespawnEntity) {
        this.purgeEntity(entityId);
        this.purgeChildrenOf(entityId);
      }
      this.critical.push({ cmd, entityId, payload });
    } else {
      const key = entityId * 256 + cmd;
      const prev = this.overwrites.get(key);
      if (prev) {
        this._coalescedCount++;
        if (isPartialUpdate(cmd) && prev.payload && payload) {
          payload = mergePartialPayload(cmd, asBytes(prev.payload), asBytes(payload));
        } else if (isAdditiveUpdate(cmd) && prev.payload && payload) {
          payload = mergeAdditiveMovePayload(asBytes(prev.payload), asBytes(payload));
        }
        if (cmd === SET_PARENT) this.unindexParent(key, prev.payload);
      }
      // `set` on a live key keeps its FIRST position (the fairness under
      // backpressure): never delete it first, which would move it last.
      this.overwrites.set(key, { cmd, entityId, payload });
      if (cmd === SET_PARENT) this.indexParent(key, payload);
    }
  }

  private enqueueInActiveBatch(
    cmd: CommandType,
    entityId: number,
    payload?: Float32Array | Uint8Array,
  ): void {
    const startIdx = this.batchStarts[this.batchStarts.length - 1] ?? 0;
    const key = entityId * 256 + cmd;
    if (isNonCoalescable(cmd)) {
      // Do not allow an earlier standalone/batch overwrite on the outer batch to remain
      // after a critical lifecycle mutation inside the same atomic batch.
      if (cmd === CommandType.DespawnEntity) {
        for (const older of SUPERSEDES[cmd] ?? []) {
          this.activeOverwriteIdx.delete(entityId * 256 + older);
        }
      }
      for (const older of SUPERSEDES[cmd] ?? []) {
        this.activeOverwriteIdx.delete(entityId * 256 + older);
      }
      this.activeBatch.push({ cmd, entityId, payload });
      return;
    }
    const existingIdx = this.activeOverwriteIdx.get(key);
    if (existingIdx !== undefined && existingIdx >= startIdx) {
      const prev = this.activeBatch[existingIdx];
      this._coalescedCount++;
      let merged = payload;
      if (isPartialUpdate(cmd) && prev.payload && payload) {
        merged = mergePartialPayload(cmd, asBytes(prev.payload), asBytes(payload));
      } else if (isAdditiveUpdate(cmd) && prev.payload && payload) {
        merged = mergeAdditiveMovePayload(asBytes(prev.payload), asBytes(payload));
      }
      this.activeBatch[existingIdx] = { cmd, entityId, payload: merged };
      return;
    }
    const idx = this.activeBatch.length;
    this.activeBatch.push({ cmd, entityId, payload });
    this.activeOverwriteIdx.set(key, idx);
  }

  /** Deletes an overwrite, keeping the parent index in step. */
  private deleteOverwrite(key: number): boolean {
    const entry = this.overwrites.get(key);
    if (!entry) return false;
    if (entry.cmd === SET_PARENT) this.unindexParent(key, entry.payload);
    return this.overwrites.delete(key);
  }

  private unindexParent(key: number, payload: Float32Array | Uint8Array | undefined): void {
    const parent = parentOf(payload);
    const keys = this.childrenOf.get(parent);
    keys?.delete(key);
    if (keys?.size === 0) this.childrenOf.delete(parent);
  }

  private indexParent(key: number, payload: Float32Array | Uint8Array | undefined): void {
    const parent = parentOf(payload);
    if (parent === UNPARENT) return;
    let keys = this.childrenOf.get(parent);
    if (!keys) this.childrenOf.set(parent, (keys = new Set()));
    keys.add(key);
  }

  /** Drops every pending SetParent that points at `parentId`. */
  private purgeChildrenOf(parentId: number): void {
    const keys = this.childrenOf.get(parentId);
    if (!keys) return;
    for (const key of [...keys]) {
      if (this.deleteOverwrite(key)) this._purgedByDespawn++;
    }
    this.childrenOf.delete(parentId);
  }

  /**
   * Purge ALL pending overwrites for a given entity.
   * O(MAX_COMMAND_TYPE) per despawn — not O(map.size).
   */
  private purgeEntity(entityId: number): void {
    for (let cmdType = 0; cmdType < MAX_COMMAND_TYPE; cmdType++) {
      // Engine-level commands share the `entity_id = 0` sentinel with real
      // entity 0; despawning it must not take them down as collateral.
      if (entityId === 0 && ENGINE_LEVEL_COMMANDS.has(cmdType)) continue;
      if (this.deleteOverwrite(entityId * 256 + cmdType)) {
        this._purgedByDespawn++;
      }
    }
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
  ): FlushStats {
    const stats: FlushStats = {
      writtenCount: 0,
      coalescedCount: this._coalescedCount,
      purgedByDespawn: this._purgedByDespawn,
      droppedCount: 0,
    };
    this._coalescedCount = 0;
    this._purgedByDespawn = 0;

    // Critical first (never dropped even under 'drop' backpressure).
    let i = 0;
    for (; i < this.critical.length; i++) {
      const c = this.critical[i];
      if (!rb.tryWriteCommand(c.cmd, c.entityId, c.payload)) break;
      stats.writtenCount++;
      if (tap) {
        const bytes = c.payload
          ? new Uint8Array(c.payload.buffer, c.payload.byteOffset, c.payload.byteLength)
          : new Uint8Array(0);
        tap(c.cmd, c.entityId, bytes);
      }
      if (c.cmd === DESPAWN) onDespawnWritten?.(c.entityId);
    }
    this.critical.splice(0, i);

    // Do not attempt overwrites or batches if any standalone criticals remain unwritten.
    if (this.critical.length > 0) {
      if (mode === 'drop' && this.overwrites.size > 0) {
        stats.droppedCount = this.overwrites.size;
        this.overwrites.clear();
        this.childrenOf.clear();
      }
      return stats;
    }

    // Overwrites
    const toDelete: number[] = [];
    let overflowed = false;
    for (const [key, c] of this.overwrites) {
      if (!rb.tryWriteCommand(c.cmd, c.entityId, c.payload)) {
        overflowed = true;
        break;
      }
      stats.writtenCount++;
      toDelete.push(key);
      // The entry is in hand: unindex here rather than look it up again below
      // (deleteOverwrite), which costs a Map lookup per written command.
      if (c.cmd === SET_PARENT) this.unindexParent(key, c.payload);
      if (tap) {
        const bytes = c.payload
          ? new Uint8Array(c.payload.buffer, c.payload.byteOffset, c.payload.byteLength)
          : new Uint8Array(0);
        tap(c.cmd, c.entityId, bytes);
      }
    }
    if (overflowed && mode === 'drop') {
      stats.droppedCount = this.overwrites.size - toDelete.length;
      this.overwrites.clear();
      this.childrenOf.clear();
      return stats;
    }
    for (const key of toDelete) {
      this.overwrites.delete(key);
    }
    if (overflowed) {
      return stats;
    }

    // Atomic committed batches (commands 0..n-2 have CMD_FLAG_BATCH_CONT, n-1 has 0).
    let b = 0;
    while (b < this.committedBatches.length) {
      const batch = this.committedBatches[b];
      let j = 0;
      for (; j < batch.length; j++) {
        const c = batch[j];
        const flags = j < batch.length - 1 ? CMD_FLAG_BATCH_CONT : 0;
        if (!rb.tryWriteCommand(c.cmd, c.entityId, c.payload, flags)) break;
        stats.writtenCount++;
        if (tap) {
          const bytes = c.payload
            ? new Uint8Array(c.payload.buffer, c.payload.byteOffset, c.payload.byteLength)
            : new Uint8Array(0);
          if (flags !== 0) {
            tap(c.cmd, c.entityId, bytes, flags);
          } else {
            tap(c.cmd, c.entityId, bytes);
          }
        }
        if (c.cmd === DESPAWN) onDespawnWritten?.(c.entityId);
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
    this.critical.length = 0;
    this.overwrites.clear();
    this.committedBatches.length = 0;
    this.batchDepth = 0;
    this.batchStarts.length = 0;
    this.activeBatch.length = 0;
    this.activeOverwriteIdx.clear();
    this.childrenOf.clear();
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
  private readonly inner: RingBufferProducer;
  private readonly queue = new PrioritizedCommandQueue();
  private readonly mode: BackpressureMode;
  private readonly onOverflow?: (count: number) => void;
  private _totalDroppedCount = 0;
  private recordingTap: ((type: number, entityId: number, payload: Uint8Array, flags?: number) => void) | null = null;
  private despawnWritten: ((entityId: number) => void) | null = null;
  private referenceGuard: ((entityId: number) => boolean) | null = null;
  private absentPhysicsHook: (() => void) | null = null;
  /** True from a flush that left commands queued until one drains the queue (noteDeferral). */
  private deferring = false;

  constructor(inner: RingBufferProducer, options: BackpressuredProducerOptions = {}) {
    this.inner = inner;
    this.mode = options.mode ?? 'retry-queue';
    this.onOverflow = options.onOverflow;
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
    const stats = this.queue.drainTo(this.inner, this.recordingTap, this.despawnWritten, this.mode);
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
    this.queue.enqueue(cmd, entityId, payload);
    return true;
  }

  spawnEntity(entityId: number, is2D = false): boolean {
    return this.writeCommand(CommandType.SpawnEntity, entityId, new Uint8Array([is2D ? 1 : 0]));
  }

  despawnEntity(entityId: number): boolean {
    return this.writeCommand(CommandType.DespawnEntity, entityId);
  }

  setPosition(entityId: number, x: number, y: number, z: number): boolean {
    return this.writeCommand(CommandType.SetPosition, entityId, new Float32Array([x, y, z]));
  }

  setTextureLayer(entityId: number, packedIndex: number): boolean {
    const p = new Float32Array(1);
    new Uint32Array(p.buffer)[0] = packedIndex;
    return this.writeCommand(CommandType.SetTextureLayer, entityId, p);
  }

  setMeshHandle(entityId: number, handle: number): boolean {
    const p = new Float32Array(1);
    new Uint32Array(p.buffer)[0] = handle;
    return this.writeCommand(CommandType.SetMeshHandle, entityId, p);
  }

  setRenderPrimitive(entityId: number, primitive: number): boolean {
    const p = new Float32Array(1);
    new Uint32Array(p.buffer)[0] = primitive;
    return this.writeCommand(CommandType.SetRenderPrimitive, entityId, p);
  }

  setVelocity(entityId: number, vx: number, vy: number, vz: number): boolean {
    return this.writeCommand(CommandType.SetVelocity, entityId, new Float32Array([vx, vy, vz]));
  }

  setRotation(entityId: number, x: number, y: number, z: number, w: number): boolean {
    return this.writeCommand(CommandType.SetRotation, entityId, new Float32Array([x, y, z, w]));
  }

  setScale(entityId: number, sx: number, sy: number, sz: number): boolean {
    return this.writeCommand(CommandType.SetScale, entityId, new Float32Array([sx, sy, sz]));
  }

  setParent(entityId: number, parentId: number): boolean {
    if (parentId !== UNPARENT && this.referenceGuard && !this.referenceGuard(parentId)) return false;
    const p = new Float32Array(1);
    new Uint32Array(p.buffer)[0] = parentId;
    return this.writeCommand(CommandType.SetParent, entityId, p);
  }

  setPrimParams0(entityId: number, p0: number, p1: number, p2: number, p3: number): boolean {
    return this.writeCommand(CommandType.SetPrimParams0, entityId, new Float32Array([p0, p1, p2, p3]));
  }

  setPrimParams1(entityId: number, p4: number, p5: number, p6: number, p7: number): boolean {
    return this.writeCommand(CommandType.SetPrimParams1, entityId, new Float32Array([p4, p5, p6, p7]));
  }

  setListenerPosition(x: number, y: number, z: number): boolean {
    return this.writeCommand(
      CommandType.SetListenerPosition,
      0, // sentinel entity ID
      new Float32Array([x, y, z]),
    );
  }

  setRotation2D(entityId: number, angle: number): boolean {
    return this.writeCommand(CommandType.SetRotation2D, entityId, new Float32Array([angle]));
  }

  setTransparent(entityId: number, value: number): boolean {
    return this.writeCommand(CommandType.SetTransparent, entityId, new Uint8Array([value & 0xFF]));
  }

  setDepth(entityId: number, z: number): boolean {
    return this.writeCommand(CommandType.SetDepth, entityId, new Float32Array([z]));
  }

  setVisible(entityId: number, visible: boolean): boolean {
    return this.writeCommand(CommandType.SetVisible, entityId, new Uint8Array([visible ? 1 : 0]));
  }

  // ── Physics: body ──

  createRigidBody(entityId: number, bodyType: number): boolean {
    return this.writeCommand(CommandType.CreateRigidBody, entityId, new Uint8Array([bodyType & 0xFF]));
  }

  destroyRigidBody(entityId: number): boolean {
    return this.writeCommand(CommandType.DestroyRigidBody, entityId);
  }

  createCollider(entityId: number, shapeType: number, ...params: number[]): boolean {
    const buf = new ArrayBuffer(16);
    const u8 = new Uint8Array(buf);
    const dv = new DataView(buf);
    u8[0] = shapeType & 0xFF;
    for (let i = 0; i < Math.min(params.length, 3); i++) {
      dv.setFloat32(1 + i * 4, params[i], true);
    }
    return this.writeCommand(CommandType.CreateCollider, entityId, u8);
  }

  createSegmentCollider(entityId: number, ax: number, ay: number, bx: number, by: number): boolean {
    return this.writeCommand(CommandType.CreateSegmentCollider, entityId, new Float32Array([ax, ay, bx, by]));
  }

  destroyCollider(entityId: number): boolean {
    return this.writeCommand(CommandType.DestroyCollider, entityId);
  }

  setLinearDamping(entityId: number, damping: number): boolean {
    return this.writeCommand(CommandType.SetLinearDamping, entityId, new Float32Array([damping]));
  }

  setAngularDamping(entityId: number, damping: number): boolean {
    return this.writeCommand(CommandType.SetAngularDamping, entityId, new Float32Array([damping]));
  }

  setGravityScale(entityId: number, scale: number): boolean {
    return this.writeCommand(CommandType.SetGravityScale, entityId, new Float32Array([scale]));
  }

  setCCDEnabled(entityId: number, enabled: boolean): boolean {
    return this.writeCommand(CommandType.SetCCDEnabled, entityId, new Uint8Array([enabled ? 1 : 0]));
  }

  /** Apply a continuous force (persists across physics steps until {@link resetForces} is called). */
  applyForce(entityId: number, fx: number, fy: number): boolean {
    return this.writeCommand(CommandType.ApplyForce, entityId, new Float32Array([fx, fy]));
  }

  /** Apply an instantaneous linear impulse. */
  applyImpulse(entityId: number, ix: number, iy: number): boolean {
    return this.writeCommand(CommandType.ApplyImpulse, entityId, new Float32Array([ix, iy]));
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
    return this.writeCommand(CommandType.ApplyTorque, entityId, new Float32Array([torqueImpulse]));
  }

  /** Apply a continuous torque (`CommandType.AddTorque`, persists until {@link resetForces} is called). */
  addTorque(entityId: number, torque: number): boolean {
    return this.writeCommand(CommandType.AddTorque, entityId, new Float32Array([torque]));
  }

  /** Reset accumulated continuous forces and torques on this body (preserves linear and angular velocity). */
  resetForces(entityId: number): boolean {
    return this.writeCommand(CommandType.ResetForces, entityId);
  }

  // ── Physics: collider overrides ──

  setColliderSensor(entityId: number, sensor: boolean): boolean {
    return this.writeCommand(CommandType.SetColliderSensor, entityId, new Uint8Array([sensor ? 1 : 0]));
  }

  setColliderDensity(entityId: number, density: number): boolean {
    return this.writeCommand(CommandType.SetColliderDensity, entityId, new Float32Array([density]));
  }

  setColliderRestitution(entityId: number, restitution: number): boolean {
    return this.writeCommand(CommandType.SetColliderRestitution, entityId, new Float32Array([restitution]));
  }

  setColliderFriction(entityId: number, friction: number): boolean {
    return this.writeCommand(CommandType.SetColliderFriction, entityId, new Float32Array([friction]));
  }

  setCollisionGroups(entityId: number, membership: number, filter: number): boolean {
    const buf = new Uint8Array(4);
    const dv = new DataView(buf.buffer);
    dv.setUint16(0, membership & 0xFFFF, true);
    dv.setUint16(2, filter & 0xFFFF, true);
    return this.writeCommand(CommandType.SetCollisionGroups, entityId, buf);
  }

  // ── Physics: joints ──

  private _nextJointId = 1;

  createRevoluteJoint(entityA: number, entityB: number, anchorAx: number, anchorAy: number): JointHandle {
    const jointId = this._nextJointId++;
    const buf = new ArrayBuffer(16);
    const dv = new DataView(buf);
    dv.setUint32(0, jointId, true);
    dv.setUint32(4, entityB, true);
    dv.setFloat32(8, anchorAx, true);
    dv.setFloat32(12, anchorAy, true);
    this.writeCommand(CommandType.CreateRevoluteJoint, entityA, new Uint8Array(buf));
    return { __brand: 'JointHandle' as const, _jointId: jointId, _entityA: entityA };
  }

  createPrismaticJoint(entityA: number, entityB: number, axisX: number, axisY: number): JointHandle {
    const jointId = this._nextJointId++;
    const buf = new ArrayBuffer(16);
    const dv = new DataView(buf);
    dv.setUint32(0, jointId, true);
    dv.setUint32(4, entityB, true);
    dv.setFloat32(8, axisX, true);
    dv.setFloat32(12, axisY, true);
    this.writeCommand(CommandType.CreatePrismaticJoint, entityA, new Uint8Array(buf));
    return { __brand: 'JointHandle' as const, _jointId: jointId, _entityA: entityA };
  }

  createFixedJoint(entityA: number, entityB: number): JointHandle {
    const jointId = this._nextJointId++;
    const buf = new ArrayBuffer(8);
    const dv = new DataView(buf);
    dv.setUint32(0, jointId, true);
    dv.setUint32(4, entityB, true);
    this.writeCommand(CommandType.CreateFixedJoint, entityA, new Uint8Array(buf));
    return { __brand: 'JointHandle' as const, _jointId: jointId, _entityA: entityA };
  }

  createRopeJoint(entityA: number, entityB: number, maxDist: number): JointHandle {
    const jointId = this._nextJointId++;
    const buf = new ArrayBuffer(12);
    const dv = new DataView(buf);
    dv.setUint32(0, jointId, true);
    dv.setUint32(4, entityB, true);
    dv.setFloat32(8, maxDist, true);
    this.writeCommand(CommandType.CreateRopeJoint, entityA, new Uint8Array(buf));
    return { __brand: 'JointHandle' as const, _jointId: jointId, _entityA: entityA };
  }

  createSpringJoint(entityA: number, entityB: number, restLength: number): JointHandle {
    const jointId = this._nextJointId++;
    const buf = new ArrayBuffer(12);
    const dv = new DataView(buf);
    dv.setUint32(0, jointId, true);
    dv.setUint32(4, entityB, true);
    dv.setFloat32(8, restLength, true);
    this.writeCommand(CommandType.CreateSpringJoint, entityA, new Uint8Array(buf));
    return { __brand: 'JointHandle' as const, _jointId: jointId, _entityA: entityA };
  }

  removeJoint(joint: JointHandle): void {
    const buf = new ArrayBuffer(4);
    new DataView(buf).setUint32(0, joint._jointId, true);
    this.writeCommand(CommandType.RemoveJoint, joint._entityA, new Uint8Array(buf));
  }

  setJointMotor(joint: JointHandle, targetVel: number, maxForce: number): void {
    const buf = new ArrayBuffer(12);
    const dv = new DataView(buf);
    dv.setUint32(0, joint._jointId, true);
    dv.setFloat32(4, targetVel, true);
    dv.setFloat32(8, maxForce, true);
    this.writeCommand(CommandType.SetJointMotor, joint._entityA, new Uint8Array(buf));
  }

  setJointLimits(joint: JointHandle, min: number, max: number): void {
    const buf = new ArrayBuffer(12);
    const dv = new DataView(buf);
    dv.setUint32(0, joint._jointId, true);
    dv.setFloat32(4, min, true);
    dv.setFloat32(8, max, true);
    this.writeCommand(CommandType.SetJointLimits, joint._entityA, new Uint8Array(buf));
  }

  setSpringParams(joint: JointHandle, stiffness: number, damping: number): void {
    const buf = new ArrayBuffer(12);
    const dv = new DataView(buf);
    dv.setUint32(0, joint._jointId, true);
    dv.setFloat32(4, stiffness, true);
    dv.setFloat32(8, damping, true);
    this.writeCommand(CommandType.SetSpringParams, joint._entityA, new Uint8Array(buf));
  }

  setJointAnchorA(joint: JointHandle, ax: number, ay: number): void {
    const buf = new ArrayBuffer(12);
    const dv = new DataView(buf);
    dv.setUint32(0, joint._jointId, true);
    dv.setFloat32(4, ax, true);
    dv.setFloat32(8, ay, true);
    this.writeCommand(CommandType.SetJointAnchorA, joint._entityA, new Uint8Array(buf));
  }

  setJointAnchorB(joint: JointHandle, bx: number, by: number): void {
    const buf = new ArrayBuffer(12);
    const dv = new DataView(buf);
    dv.setUint32(0, joint._jointId, true);
    dv.setFloat32(4, bx, true);
    dv.setFloat32(8, by, true);
    this.writeCommand(CommandType.SetJointAnchorB, joint._entityA, new Uint8Array(buf));
  }

  // ── Physics: character controller ──

  createCharacterController(entityId: number): void {
    const buf = new Uint8Array(1);
    buf[0] = 0;
    this.writeCommand(CommandType.CreateCharacterController, entityId, buf);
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

    const buf = new Uint8Array(16);
    const dv = new DataView(buf.buffer);
    buf[0] = flags;
    dv.setFloat32(1, climbAngle, true);
    dv.setFloat32(5, slideAngle, true);
    dv.setUint16(9, autostep !== false ? Math.round(autostep.maxHeight * 100) : 0, true);
    dv.setUint16(11, autostep !== false ? Math.round(autostep.minWidth * 100) : 0, true);
    dv.setUint16(13, snap !== false ? Math.round(snap * 100) : 0, true);
    buf[15] = 0;

    this.writeCommand(CommandType.SetCharacterConfig, entityId, buf);
  }

  moveCharacter(entityId: number, dx: number, dy: number): void {
    const buf = new Float32Array([dx, dy]);
    this.writeCommand(CommandType.MoveCharacter, entityId, new Uint8Array(buf.buffer));
  }

  /**
   * Toggle physics debug rendering (Phase 16). Coalescable last-write-wins;
   * only effective on physics-debug WASM builds (no-op otherwise).
   */
  setPhysicsDebugRender(enabled: boolean): void {
    this.writeCommand(CommandType.SetPhysicsDebugRender, 0, new Uint8Array([enabled ? 1 : 0]));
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
    return this.writeCommand(CommandType.SetColliderEvents, entityId, new Uint8Array([mask]));
  }

  /**
   * Reposition a physics body. This is the only way to move a dynamic or
   * fixed body — `setPosition` alone is overwritten by the next physics step
   * for bodies Rapier owns.
   */
  teleportBody(entityId: number, x: number, y: number, rot = 0, zeroVelocity = true): boolean {
    const buf = new Uint8Array(13);
    const dv = new DataView(buf.buffer);
    dv.setFloat32(0, x, true);
    dv.setFloat32(4, y, true);
    dv.setFloat32(8, rot, true);
    buf[12] = zeroVelocity ? 0x01 : 0x00;
    return this.writeCommand(CommandType.TeleportBody, entityId, buf);
  }

  /**
   * Pin an explicit culling / hit-test radius, disabling the automatic
   * derivation from the world matrix. Pass a negative value to restore it.
   */
  setBoundingRadius(entityId: number, radius: number): boolean {
    return this.writeCommand(CommandType.SetBoundingRadius, entityId, new Float32Array([radius]));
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
    return this.writeCommand(CommandType.SetCharacterUp, entityId, new Float32Array([ux, uy]));
  }

  // ── Phase 17: 2D lighting ────────────────────────────────────

  /**
   * Describe a light: shape, blend mode and the 16 layers it illuminates.
   * Colour, range and cone angles travel through `setPrimParams0/1` instead —
   * they are ordinary f32 and fit the existing slots.
   *
   * Encoded by hand rather than as a Float32Array: `writeCommand`'s
   * Float32Array branch walks whole f32 slots and cannot express the
   * `u8 + u8 + u16` layout.
   */
  setLightFlags(
    entityId: number,
    lightType: number | null,
    blendMode: number | null,
    lightMask: number,
  ): boolean {
    const buf = new Uint8Array(4);
    const dv = new DataView(buf.buffer);
    // `lightType` uses 3 bits and `blendMode` 2, so bit 7 of each byte is free
    // to mean "preserve what is stored". That is how `lightLayers()` changes
    // only the mask without restating the light's shape.
    buf[0] = lightType === null ? 0x80 : lightType & 0b111;
    buf[1] = blendMode === null ? 0x80 : blendMode & 0b11;
    dv.setUint16(2, lightMask & 0xffff, true);
    return this.writeCommand(CommandType.SetLightFlags, entityId, buf);
  }

  /**
   * Per-entity lighting participation. Both default to off: an entity opts in
   * to casting shadows and to being lit, so unlit sprites skip the light
   * buffer lookup entirely.
   *
   * Pass `null` for either flag to leave it as it is. That is what makes
   * `EntityHandle.castsShadow()` and `.receivesLight()` independent — without
   * it, one command carrying both bits would have each call silently clear the
   * other. Encoded as preserve bits 2-3, so 0 still means "write both".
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
    return this.writeCommand(CommandType.SetLightingFlags, entityId, new Uint8Array([bits]));
  }

  /**
   * Global ambient light. Engine-level (`entity_id = 0` sentinel), like
   * `setPhysicsDebugRender`. It becomes the clear colour of the light
   * accumulation buffer, which is why global light costs nothing to render.
   */
  setAmbientLight(r: number, g: number, b: number, intensity = 1.0): boolean {
    return this.writeCommand(
      CommandType.SetAmbientLight,
      0,
      new Float32Array([r, g, b, intensity]),
    );
  }

  /** Select the lighting backend: 0=off, 1=lit, 2=gi. Engine-level. */
  setLightingBackend(backend: number): boolean {
    return this.writeCommand(
      CommandType.SetLightingBackend,
      0,
      new Uint8Array([backend & 0xff]),
    );
  }

  /** Set runtime physics gravity `(gx, gy)` in world units/s². Engine-level (`entity_id = 0`). */
  setGravity(gx: number, gy: number): boolean {
    return this.writeCommand(
      CommandType.SetGravity,
      0,
      new Float32Array([gx, gy]),
    );
  }
}
