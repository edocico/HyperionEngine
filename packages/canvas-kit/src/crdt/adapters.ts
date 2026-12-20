import { structuredCloneNode, type CanvasNode } from './document';

export interface CrdtChangeEvent {
  readonly source: 'local' | 'remote';
  readonly upserted: readonly CanvasNode[];
  readonly deletedIds: readonly string[];
}

export interface CrdtAdapter {
  readonly clientId: string;
  getNode(id: string): CanvasNode | null;
  listNodes(): CanvasNode[];
  setNode(node: CanvasNode): void;
  deleteNode(id: string): boolean;
  encodeState(): Uint8Array;
  applyUpdate(update: Uint8Array): void;
  onChange(listener: (event: CrdtChangeEvent) => void): () => void;
  destroy(): void;
}

interface LwwEntry {
  readonly clock: number;
  readonly clientId: string;
  readonly node: CanvasNode | null; // null = tombstone
}

const enc = new TextEncoder();
const dec = new TextDecoder();

function winsOver(incoming: LwwEntry, existing: LwwEntry | undefined): boolean {
  if (!existing) return true;
  if (incoming.clock !== existing.clock) return incoming.clock > existing.clock;
  return incoming.clientId > existing.clientId;
}

/**
 * Zero-dependency LWW-Element-Map CRDT with Lamport clock and deterministic
 * clientId tie-break. Guarantees strong eventual consistency across arbitrary
 * message ordering and duplicate delivery.
 */
export class MemoryCrdtAdapter implements CrdtAdapter {
  readonly clientId: string;
  private clock = 0;
  private readonly entries = new Map<string, LwwEntry>();
  private readonly listeners = new Set<(event: CrdtChangeEvent) => void>();

  constructor(clientId: string) {
    this.clientId = clientId;
  }

  getNode(id: string): CanvasNode | null {
    const e = this.entries.get(id);
    return e?.node ? structuredCloneNode(e.node) : null;
  }

  listNodes(): CanvasNode[] {
    const out: CanvasNode[] = [];
    for (const e of this.entries.values()) {
      if (e.node) out.push(structuredCloneNode(e.node));
    }
    return out;
  }

  setNode(node: CanvasNode): void {
    this.clock += 1;
    const cloned = structuredCloneNode(node);
    this.entries.set(node.id, { clock: this.clock, clientId: this.clientId, node: cloned });
    this.emit({ source: 'local', upserted: [cloned], deletedIds: [] });
  }

  deleteNode(id: string): boolean {
    const existing = this.entries.get(id);
    if (existing && existing.node === null) return false;
    const hadLiveNode = Boolean(existing?.node);
    this.clock += 1;
    this.entries.set(id, { clock: this.clock, clientId: this.clientId, node: null });
    this.emit({ source: 'local', upserted: [], deletedIds: [id] });
    return hadLiveNode;
  }

  encodeState(): Uint8Array {
    const payload = Object.fromEntries(this.entries.entries());
    return enc.encode(JSON.stringify(payload));
  }

  encodeDeltaSince(lastClock: number): Uint8Array {
    const payload: Record<string, LwwEntry> = {};
    for (const [id, entry] of this.entries) {
      if (entry.clock > lastClock) payload[id] = entry;
    }
    return enc.encode(JSON.stringify(payload));
  }

  applyUpdate(update: Uint8Array): void {
    const raw = JSON.parse(dec.decode(update)) as Record<string, LwwEntry>;
    const upserted: CanvasNode[] = [];
    const deletedIds: string[] = [];

    for (const [id, incoming] of Object.entries(raw)) {
      if (incoming.clock > this.clock) this.clock = incoming.clock;
      const existing = this.entries.get(id);
      if (!winsOver(incoming, existing)) continue;
      const normalized: LwwEntry = {
        clock: incoming.clock,
        clientId: incoming.clientId,
        node: incoming.node ? structuredCloneNode(incoming.node) : null,
      };
      this.entries.set(id, normalized);
      if (normalized.node) upserted.push(normalized.node);
      else deletedIds.push(id);
    }

    if (upserted.length > 0 || deletedIds.length > 0) {
      this.emit({ source: 'remote', upserted, deletedIds });
    }
  }

  mergeFrom(other: MemoryCrdtAdapter): void {
    this.applyUpdate(other.encodeState());
  }

  onChange(listener: (event: CrdtChangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: CrdtChangeEvent): void {
    for (const cb of this.listeners) cb(event);
  }

  destroy(): void {
    this.listeners.clear();
  }
}

// ── Structural Yjs adapter (zero runtime dep on `yjs`) ──────────────

export interface YMapLike {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
  delete(key: string): void;
  keys(): IterableIterator<string>;
  entries(): IterableIterator<[string, unknown]>;
  observe(fn: (event: unknown, tx: { origin?: unknown }) => void): void;
  unobserve(fn: (event: unknown, tx: { origin?: unknown }) => void): void;
}

export interface YDocLike {
  readonly clientID: number;
  getMap(name: string): YMapLike;
  transact(fn: () => void, origin?: unknown): void;
  applyUpdate?(update: Uint8Array): void;
  encodeStateAsUpdate?(): Uint8Array;
}

export function createYjsAdapter(yDoc: YDocLike, mapName = 'hyperion-canvas'): CrdtAdapter {
  const localOrigin = Symbol('hyperion-canvas-local');
  const yMap = yDoc.getMap(mapName);
  const listeners = new Set<(event: CrdtChangeEvent) => void>();
  const lastKeys = new Set<string>(yMap.keys());

  const observer = (_event: unknown, tx: { origin?: unknown }): void => {
    if (tx?.origin === localOrigin) return;
    const upserted: CanvasNode[] = [];
    const currentKeys = new Set<string>();
    for (const [k, v] of yMap.entries()) {
      currentKeys.add(k);
      if (v && typeof v === 'object') upserted.push(structuredCloneNode(v as CanvasNode));
    }
    const deletedIds: string[] = [];
    for (const prev of lastKeys) {
      if (!currentKeys.has(prev)) deletedIds.push(prev);
    }
    lastKeys.clear();
    for (const k of currentKeys) lastKeys.add(k);
    for (const cb of listeners) cb({ source: 'remote', upserted, deletedIds });
  };
  yMap.observe(observer);

  return {
    clientId: `yjs-${yDoc.clientID}`,
    getNode(id) {
      const v = yMap.get(id);
      return v && typeof v === 'object' ? structuredCloneNode(v as CanvasNode) : null;
    },
    listNodes() {
      const out: CanvasNode[] = [];
      for (const [, v] of yMap.entries()) {
        if (v && typeof v === 'object') out.push(structuredCloneNode(v as CanvasNode));
      }
      return out;
    },
    setNode(node) {
      const cloned = structuredCloneNode(node);
      yDoc.transact(() => {
        yMap.set(node.id, cloned);
      }, localOrigin);
      lastKeys.add(node.id);
    },
    deleteNode(id) {
      if (yMap.get(id) === undefined) return false;
      yDoc.transact(() => {
        yMap.delete(id);
      }, localOrigin);
      lastKeys.delete(id);
      return true;
    },
    encodeState() {
      if (yDoc.encodeStateAsUpdate) return yDoc.encodeStateAsUpdate();
      return enc.encode(JSON.stringify(Object.fromEntries(yMap.entries())));
    },
    applyUpdate(update) {
      if (yDoc.applyUpdate) {
        yDoc.applyUpdate(update);
        return;
      }
      const parsed = JSON.parse(dec.decode(update)) as Record<string, CanvasNode>;
      yDoc.transact(() => {
        for (const [k, v] of Object.entries(parsed)) yMap.set(k, v);
      }, 'remote-sync');
    },
    onChange(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    destroy() {
      yMap.unobserve(observer);
      listeners.clear();
    },
  };
}

// ── Structural Loro-JS adapter (zero runtime dep on `loro-crdt`) ───

export interface LoroMapLike {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
  delete(key: string): void;
  entries(): Iterable<[string, unknown]>;
  toJSON(): Record<string, unknown>;
}

export interface LoroDocLike {
  readonly peerId?: string | number | bigint;
  getMap(name: string): LoroMapLike;
  commit(): void;
  export(opts: { mode: 'snapshot' | 'update' }): Uint8Array;
  import(bytes: Uint8Array): void;
  subscribe(listener: (event: unknown) => void): () => void;
}

export function createLoroAdapter(loroDoc: LoroDocLike, mapName = 'hyperion-canvas'): CrdtAdapter {
  const lMap = loroDoc.getMap(mapName);
  const listeners = new Set<(event: CrdtChangeEvent) => void>();
  let isLocalCommit = false;
  const lastKeys = new Set<string>(Object.keys(lMap.toJSON()));

  const unsub = loroDoc.subscribe(() => {
    if (isLocalCommit) return;
    const json = lMap.toJSON();
    const upserted: CanvasNode[] = [];
    const currentKeys = new Set<string>(Object.keys(json));
    for (const [k, v] of Object.entries(json)) {
      if (v && typeof v === 'object') upserted.push(structuredCloneNode(v as CanvasNode));
      void k;
    }
    const deletedIds: string[] = [];
    for (const prev of lastKeys) {
      if (!currentKeys.has(prev)) deletedIds.push(prev);
    }
    lastKeys.clear();
    for (const k of currentKeys) lastKeys.add(k);
    for (const cb of listeners) cb({ source: 'remote', upserted, deletedIds });
  });

  return {
    clientId: `loro-${String(loroDoc.peerId ?? 'peer')}`,
    getNode(id) {
      const v = lMap.get(id);
      return v && typeof v === 'object' ? structuredCloneNode(v as CanvasNode) : null;
    },
    listNodes() {
      const out: CanvasNode[] = [];
      for (const [, v] of lMap.entries()) {
        if (v && typeof v === 'object') out.push(structuredCloneNode(v as CanvasNode));
      }
      return out;
    },
    setNode(node) {
      isLocalCommit = true;
      try {
        lMap.set(node.id, structuredCloneNode(node));
        loroDoc.commit();
        lastKeys.add(node.id);
      } finally {
        isLocalCommit = false;
      }
    },
    deleteNode(id) {
      if (lMap.get(id) === undefined) return false;
      isLocalCommit = true;
      try {
        lMap.delete(id);
        loroDoc.commit();
        lastKeys.delete(id);
        return true;
      } finally {
        isLocalCommit = false;
      }
    },
    encodeState() {
      return loroDoc.export({ mode: 'update' });
    },
    applyUpdate(update) {
      loroDoc.import(update);
    },
    onChange(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    destroy() {
      unsub();
      listeners.clear();
    },
  };
}

// ── Multi-tab BroadcastChannel Transport ────────────────────────────

export interface BroadcastChannelLike {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (ev: { data: unknown }) => void): void;
  removeEventListener(type: 'message', listener: (ev: { data: unknown }) => void): void;
  close(): void;
}

export class BroadcastChannelTransport {
  private readonly channel: BroadcastChannelLike | null;
  private readonly adapter: CrdtAdapter;
  private readonly unsubChange: () => void;
  private readonly onMessage: (ev: { data: unknown }) => void;

  constructor(
    channelName: string,
    adapter: CrdtAdapter,
    channelFactory?: (name: string) => BroadcastChannelLike,
  ) {
    this.adapter = adapter;
    const factory = channelFactory
      ?? (typeof BroadcastChannel !== 'undefined'
        ? (name: string) => new BroadcastChannel(name) as unknown as BroadcastChannelLike
        : null);
    this.channel = factory ? factory(channelName) : null;

    this.onMessage = (ev) => {
      const msg = ev.data as { type?: string; sender?: string; payload?: number[] } | null;
      if (!msg || msg.sender === this.adapter.clientId) return;
      if (msg.type === 'crdt-update' && Array.isArray(msg.payload)) {
        this.adapter.applyUpdate(new Uint8Array(msg.payload));
      } else if (msg.type === 'crdt-sync-request') {
        this.broadcastState();
      }
    };
    this.channel?.addEventListener('message', this.onMessage);

    this.unsubChange = this.adapter.onChange((event) => {
      if (event.source === 'local') {
        this.broadcastState();
      }
    });

    this.channel?.postMessage({ type: 'crdt-sync-request', sender: this.adapter.clientId });
  }

  broadcastState(): void {
    if (!this.channel) return;
    const bytes = this.adapter.encodeState();
    this.channel.postMessage({
      type: 'crdt-update',
      sender: this.adapter.clientId,
      payload: Array.from(bytes),
    });
  }

  destroy(): void {
    this.unsubChange();
    this.channel?.removeEventListener('message', this.onMessage);
    this.channel?.close();
  }
}
