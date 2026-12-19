import type { ResolvedPhysicsConfig } from '../types';
import type { WasmFeatures } from '../wasm-loader';

export interface TapeEntry {
  readonly tick: number;
  readonly timestamp: number;
  readonly type: number;
  readonly entityId: number;
  readonly payload: Uint8Array;
  readonly flags?: number;
}

export interface CommandTape {
  readonly version: 1 | 2;
  readonly tickRate: number;
  readonly entries: TapeEntry[];
  readonly startTick?: number;
  readonly initialSnapshot?: Uint8Array;
  readonly wasmFeatures?: WasmFeatures;
  readonly physicsConfig?: ResolvedPhysicsConfig;
}

export interface CommandTapeRecorderConfig {
  maxEntries?: number;
  tickRate?: number;
  startTick?: number;
  initialSnapshot?: Uint8Array;
  wasmFeatures?: WasmFeatures;
  physicsConfig?: ResolvedPhysicsConfig;
}

const HTAP_MAGIC_0 = 0x48; // 'H'
const HTAP_MAGIC_1 = 0x54; // 'T'
const HTAP_MAGIC_2 = 0x41; // 'A'
const HTAP_MAGIC_3 = 0x50; // 'P'
const HTAP_VERSION = 2;
const HTAP_HEADER_BYTES = 24;
const HTAP_FLAG_HAS_SNAPSHOT = 1 << 0;
const HTAP_FLAG_HAS_METADATA = 1 << 1;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function clonePhysicsConfig(cfg: ResolvedPhysicsConfig): ResolvedPhysicsConfig {
  return {
    unitsPerMeter: cfg.unitsPerMeter,
    gravity: { x: cfg.gravity.x, y: cfg.gravity.y },
  };
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + chunk)));
  }
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(b64, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function decodeByteField(raw: unknown): Uint8Array | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (raw instanceof Uint8Array) return raw.slice();
  if (typeof raw === 'string') return base64ToBytes(raw);
  if (Array.isArray(raw)) return Uint8Array.from(raw as number[]);
  if (typeof raw === 'object') {
    return Uint8Array.from(Object.values(raw as Record<string, number>));
  }
  return undefined;
}

export class CommandTapeRecorder {
  private buffer: TapeEntry[] = [];
  private readonly maxEntries: number;
  private readonly tickRate: number;
  private startTick?: number;
  private initialSnapshot?: Uint8Array;
  private readonly wasmFeatures?: WasmFeatures;
  private readonly physicsConfig?: ResolvedPhysicsConfig;
  private writeIdx = 0;
  private count = 0;

  constructor(config: CommandTapeRecorderConfig = {}) {
    this.maxEntries = config.maxEntries ?? 1_000_000;
    this.tickRate = config.tickRate ?? 1 / 60;
    if (config.startTick !== undefined) {
      this.startTick = Math.max(0, Math.floor(config.startTick));
    }
    if (config.initialSnapshot) {
      this.initialSnapshot = config.initialSnapshot.slice();
    }
    if (config.wasmFeatures) {
      this.wasmFeatures = { ...config.wasmFeatures };
    }
    if (config.physicsConfig) {
      this.physicsConfig = clonePhysicsConfig(config.physicsConfig);
    }
  }

  get entryCount(): number {
    return this.count;
  }

  setInitialSnapshot(snapshot: Uint8Array, startTick?: number): void {
    this.initialSnapshot = snapshot.slice();
    if (startTick !== undefined) {
      this.startTick = Math.max(0, Math.floor(startTick));
    }
  }

  record(entry: TapeEntry): void {
    if (this.maxEntries <= 0) return;
    if (this.buffer.length < this.maxEntries) {
      this.buffer.push(entry);
      this.count = this.buffer.length;
      this.writeIdx = this.count % this.maxEntries;
    } else {
      this.buffer[this.writeIdx] = entry;
      this.writeIdx = (this.writeIdx + 1) % this.maxEntries;
      this.count = this.maxEntries;
    }
  }

  clear(): void {
    this.buffer = [];
    this.writeIdx = 0;
    this.count = 0;
  }

  stop(): CommandTape {
    const start = this.count < this.maxEntries ? 0 : this.writeIdx;
    const entries: TapeEntry[] = [];
    for (let i = 0; i < this.count; i++) {
      entries.push(this.buffer[(start + i) % this.buffer.length]);
    }
    return {
      version: 2,
      tickRate: this.tickRate,
      entries,
      ...(this.startTick !== undefined ? { startTick: this.startTick } : {}),
      ...(this.initialSnapshot ? { initialSnapshot: this.initialSnapshot.slice() } : {}),
      ...(this.wasmFeatures ? { wasmFeatures: { ...this.wasmFeatures } } : {}),
      ...(this.physicsConfig ? { physicsConfig: clonePhysicsConfig(this.physicsConfig) } : {}),
    };
  }
}

/**
 * Serialize a `CommandTape` into compact JSON (base64 for `initialSnapshot`,
 * numeric arrays for entry payloads so legacy JSON consumers stay compatible).
 */
export function serializeCommandTapeJson(tape: CommandTape): string {
  const obj: Record<string, unknown> = {
    version: tape.version,
    tickRate: tape.tickRate,
    entries: tape.entries.map((e) => ({
      tick: e.tick,
      timestamp: e.timestamp,
      type: e.type,
      entityId: e.entityId >>> 0,
      payload: Array.from(e.payload),
      ...(e.flags ? { flags: e.flags & 0xFF } : {}),
    })),
  };
  if (tape.startTick !== undefined) obj.startTick = tape.startTick;
  if (tape.initialSnapshot) obj.initialSnapshot = bytesToBase64(tape.initialSnapshot);
  if (tape.wasmFeatures) obj.wasmFeatures = { ...tape.wasmFeatures };
  if (tape.physicsConfig) obj.physicsConfig = clonePhysicsConfig(tape.physicsConfig);
  return JSON.stringify(obj);
}

/**
 * Deserialize a recorded `CommandTape` from a JSON string or parsed object,
 * accepting both `version: 2` and legacy `version: 1` tapes cleanly.
 */
export function deserializeCommandTape(raw: string | unknown): CommandTape {
  const obj = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Record<string, unknown> | null;
  if (!obj || typeof obj !== 'object') {
    throw new Error('Invalid CommandTape: expected an object');
  }
  const version = obj.version;
  if (version !== 1 && version !== 2) {
    throw new Error(`Unsupported CommandTape version: ${String(version)}`);
  }
  if (typeof obj.tickRate !== 'number' || !Number.isFinite(obj.tickRate) || obj.tickRate <= 0) {
    throw new Error('Invalid CommandTape tickRate');
  }
  if (!Array.isArray(obj.entries)) {
    throw new Error('Invalid CommandTape entries array');
  }

  const entries: TapeEntry[] = obj.entries.map((item: unknown) => {
    const rec = item as Record<string, unknown>;
    const payload = decodeByteField(rec.payload) ?? new Uint8Array(0);
    return {
      tick: Number(rec.tick),
      timestamp: Number(rec.timestamp),
      type: Number(rec.type),
      entityId: Number(rec.entityId) >>> 0,
      payload,
      ...(typeof rec.flags === 'number' && rec.flags !== 0 ? { flags: rec.flags & 0xFF } : {}),
    };
  });

  const result: {
    version: 1 | 2;
    tickRate: number;
    entries: TapeEntry[];
    startTick?: number;
    initialSnapshot?: Uint8Array;
    wasmFeatures?: WasmFeatures;
    physicsConfig?: ResolvedPhysicsConfig;
  } = {
    version,
    tickRate: obj.tickRate,
    entries,
  };
  if (typeof obj.startTick === 'number' && Number.isFinite(obj.startTick) && obj.startTick >= 0) {
    result.startTick = Math.floor(obj.startTick);
  }
  const snapBytes = decodeByteField(obj.initialSnapshot);
  if (snapBytes) {
    result.initialSnapshot = snapBytes;
  }
  if (obj.wasmFeatures && typeof obj.wasmFeatures === 'object') {
    result.wasmFeatures = { ...(obj.wasmFeatures as WasmFeatures) };
  }
  if (obj.physicsConfig && typeof obj.physicsConfig === 'object') {
    result.physicsConfig = clonePhysicsConfig(obj.physicsConfig as ResolvedPhysicsConfig);
  }
  return result;
}

/**
 * Serialize a `CommandTape` into the compact binary `HTAP` v2 format:
 *
 * Header (24 B):
 *   [0..4]  magic 'HTAP' (0x48 0x54 0x41 0x50)
 *   [4..6]  u16 LE version (= 2)
 *   [6..8]  u16 LE flags (bit 0 = hasSnapshot, bit 1 = hasMetadata)
 *   [8..16] f64 LE tickRate
 *   [16..20] u32 LE startTick
 *   [20..24] u32 LE entryCount
 * Optional Snapshot: u32 LE byteLen + raw bytes
 * Optional Metadata: u32 LE byteLen + UTF-8 JSON `{ wasmFeatures?, physicsConfig? }`
 * Entries (repeated entryCount times):
 *   u32 LE tick, f64 LE timestamp, u8 type, u8 flags, u16 LE payloadLen, u32 LE entityId, payload bytes
 */
export function serializeCommandTapeBinary(tape: CommandTape): Uint8Array {
  const hasSnap = Boolean(tape.initialSnapshot && tape.initialSnapshot.byteLength > 0);
  const metaObj: Record<string, unknown> = {};
  if (tape.wasmFeatures) metaObj.wasmFeatures = { ...tape.wasmFeatures };
  if (tape.physicsConfig) metaObj.physicsConfig = clonePhysicsConfig(tape.physicsConfig);
  const hasMeta = Object.keys(metaObj).length > 0;
  const metaBytes = hasMeta ? textEncoder.encode(JSON.stringify(metaObj)) : null;

  let totalBytes = HTAP_HEADER_BYTES;
  if (hasSnap) totalBytes += 4 + tape.initialSnapshot!.byteLength;
  if (metaBytes) totalBytes += 4 + metaBytes.byteLength;
  for (const e of tape.entries) {
    totalBytes += 20 + e.payload.byteLength;
  }

  const out = new Uint8Array(totalBytes);
  const dv = new DataView(out.buffer);
  out[0] = HTAP_MAGIC_0;
  out[1] = HTAP_MAGIC_1;
  out[2] = HTAP_MAGIC_2;
  out[3] = HTAP_MAGIC_3;
  dv.setUint16(4, HTAP_VERSION, true);
  dv.setUint16(6, (hasSnap ? HTAP_FLAG_HAS_SNAPSHOT : 0) | (metaBytes ? HTAP_FLAG_HAS_METADATA : 0), true);
  dv.setFloat64(8, tape.tickRate, true);
  dv.setUint32(16, (tape.startTick ?? 0) >>> 0, true);
  dv.setUint32(20, tape.entries.length >>> 0, true);

  let cursor = HTAP_HEADER_BYTES;
  if (hasSnap) {
    const snap = tape.initialSnapshot!;
    dv.setUint32(cursor, snap.byteLength >>> 0, true);
    cursor += 4;
    out.set(snap, cursor);
    cursor += snap.byteLength;
  }
  if (metaBytes) {
    dv.setUint32(cursor, metaBytes.byteLength >>> 0, true);
    cursor += 4;
    out.set(metaBytes, cursor);
    cursor += metaBytes.byteLength;
  }
  for (const e of tape.entries) {
    dv.setUint32(cursor, e.tick >>> 0, true);
    dv.setFloat64(cursor + 4, e.timestamp, true);
    out[cursor + 12] = e.type & 0xFF;
    out[cursor + 13] = (e.flags ?? 0) & 0xFF;
    dv.setUint16(cursor + 14, e.payload.byteLength & 0xFFFF, true);
    dv.setUint32(cursor + 16, e.entityId >>> 0, true);
    cursor += 20;
    if (e.payload.byteLength > 0) {
      out.set(e.payload, cursor);
      cursor += e.payload.byteLength;
    }
  }
  return out;
}

/** Deserialize a binary `HTAP` v2 buffer produced by {@link serializeCommandTapeBinary}. */
export function deserializeCommandTapeBinary(bytes: Uint8Array): CommandTape {
  if (bytes.byteLength < HTAP_HEADER_BYTES) {
    throw new Error(`Invalid HTAP CommandTape: truncated header (${bytes.byteLength} bytes)`);
  }
  if (
    bytes[0] !== HTAP_MAGIC_0
    || bytes[1] !== HTAP_MAGIC_1
    || bytes[2] !== HTAP_MAGIC_2
    || bytes[3] !== HTAP_MAGIC_3
  ) {
    throw new Error('Invalid HTAP CommandTape: bad magic');
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = dv.getUint16(4, true);
  if (version !== 1 && version !== 2) {
    throw new Error(`Unsupported HTAP CommandTape version: ${version}`);
  }
  const flags = dv.getUint16(6, true);
  const tickRate = dv.getFloat64(8, true);
  if (!Number.isFinite(tickRate) || tickRate <= 0) {
    throw new Error('Invalid HTAP CommandTape tickRate');
  }
  const startTick = dv.getUint32(16, true);
  const entryCount = dv.getUint32(20, true);
  let cursor = HTAP_HEADER_BYTES;

  let initialSnapshot: Uint8Array | undefined;
  if ((flags & HTAP_FLAG_HAS_SNAPSHOT) !== 0) {
    if (cursor + 4 > bytes.byteLength) {
      throw new Error('Invalid HTAP CommandTape: truncated snapshot length');
    }
    const snapLen = dv.getUint32(cursor, true);
    cursor += 4;
    if (cursor + snapLen > bytes.byteLength) {
      throw new Error('Invalid HTAP CommandTape: truncated snapshot payload');
    }
    initialSnapshot = bytes.subarray(cursor, cursor + snapLen).slice();
    cursor += snapLen;
  }

  let wasmFeatures: WasmFeatures | undefined;
  let physicsConfig: ResolvedPhysicsConfig | undefined;
  if ((flags & HTAP_FLAG_HAS_METADATA) !== 0) {
    if (cursor + 4 > bytes.byteLength) {
      throw new Error('Invalid HTAP CommandTape: truncated metadata length');
    }
    const metaLen = dv.getUint32(cursor, true);
    cursor += 4;
    if (cursor + metaLen > bytes.byteLength) {
      throw new Error('Invalid HTAP CommandTape: truncated metadata payload');
    }
    const meta = JSON.parse(textDecoder.decode(bytes.subarray(cursor, cursor + metaLen))) as Record<string, unknown>;
    cursor += metaLen;
    if (meta.wasmFeatures && typeof meta.wasmFeatures === 'object') {
      wasmFeatures = { ...(meta.wasmFeatures as WasmFeatures) };
    }
    if (meta.physicsConfig && typeof meta.physicsConfig === 'object') {
      physicsConfig = clonePhysicsConfig(meta.physicsConfig as ResolvedPhysicsConfig);
    }
  }

  const entries: TapeEntry[] = [];
  for (let i = 0; i < entryCount; i++) {
    if (cursor + 20 > bytes.byteLength) {
      throw new Error(`Invalid HTAP CommandTape: truncated entry ${i}`);
    }
    const tick = dv.getUint32(cursor, true);
    const timestamp = dv.getFloat64(cursor + 4, true);
    const type = bytes[cursor + 12];
    const entryFlags = bytes[cursor + 13];
    const payloadLen = dv.getUint16(cursor + 14, true);
    const entityId = dv.getUint32(cursor + 16, true);
    cursor += 20;
    if (cursor + payloadLen > bytes.byteLength) {
      throw new Error(`Invalid HTAP CommandTape: truncated entry ${i} payload`);
    }
    const payload = payloadLen > 0
      ? bytes.subarray(cursor, cursor + payloadLen).slice()
      : new Uint8Array(0);
    cursor += payloadLen;
    entries.push({
      tick,
      timestamp,
      type,
      entityId,
      payload,
      ...(entryFlags !== 0 ? { flags: entryFlags } : {}),
    });
  }

  return {
    version,
    tickRate,
    entries,
    ...(startTick > 0 || initialSnapshot ? { startTick } : {}),
    ...(initialSnapshot ? { initialSnapshot } : {}),
    ...(wasmFeatures ? { wasmFeatures } : {}),
    ...(physicsConfig ? { physicsConfig } : {}),
  };
}
