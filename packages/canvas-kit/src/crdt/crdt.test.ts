import { describe, it, expect, vi } from 'vitest';
import { MemoryCrdtAdapter, createYjsAdapter, createLoroAdapter, type YDocLike, type LoroDocLike } from './adapters';
import { CrdtBridge } from './crdt-plugin';
import type { CanvasNode } from './document';

function makeNode(id: string, x: number, y = 0): CanvasNode {
  return {
    id,
    kind: 'roundedRect',
    x,
    y,
    width: 2,
    height: 1.5,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    depth: 0,
    opacity: 1,
    fill: [0.2, 0.5, 1, 1],
    radius: 0.15,
  };
}

describe('CRDT Adapters & Bridge', () => {
  it('converges deterministically across concurrent MemoryCrdtAdapter updates and tombstones', () => {
    const peerA = new MemoryCrdtAdapter('peer-a');
    const peerB = new MemoryCrdtAdapter('peer-b');

    peerA.setNode(makeNode('n1', 1));
    peerB.setNode(makeNode('n1', 9));
    peerA.setNode(makeNode('n2', 4));
    peerB.deleteNode('n2');

    // Exchange updates in opposite orders
    const updA = peerA.encodeState();
    const updB = peerB.encodeState();
    peerA.applyUpdate(updB);
    peerB.applyUpdate(updA);

    expect(peerA.getNode('n1')).toEqual(peerB.getNode('n1'));
    // Same Lamport clock (1), 'peer-b' > 'peer-a' wins deterministically.
    expect(peerA.getNode('n1')?.x).toBe(9);
    // Deletion occurred at clock 2 vs creation at clock 2 -> peer-b wins tombstone.
    expect(peerA.getNode('n2')).toBeNull();
    expect(peerB.getNode('n2')).toBeNull();
  });

  it('integrates with structural Yjs and Loro adapters with origin loop protection', () => {
    // Minimal Y.Doc mock
    const yStore = new Map<string, unknown>();
    const yObservers: Array<(event: unknown, tx: { origin?: unknown }) => void> = [];
    const yMap = {
      get: (k: string) => yStore.get(k),
      set: (k: string, v: unknown) => { yStore.set(k, v); },
      delete: (k: string) => { yStore.delete(k); },
      keys: () => yStore.keys(),
      entries: () => yStore.entries(),
      observe: (cb: (event: unknown, tx: { origin?: unknown }) => void) => { yObservers.push(cb); },
      unobserve: vi.fn(),
    };
    const yDoc: YDocLike = {
      clientID: 123,
      getMap: () => yMap,
      transact: (fn, origin) => {
        fn();
        for (const cb of yObservers) cb({}, { origin });
      },
    };
    const yAdapter = createYjsAdapter(yDoc);
    const yRemote = vi.fn();
    yAdapter.onChange(yRemote);
    yAdapter.setNode(makeNode('y1', 3));
    expect(yRemote).not.toHaveBeenCalled(); // local origin filtered
    for (const cb of yObservers) cb({}, { origin: 'network' });
    expect(yRemote).toHaveBeenCalledTimes(1);
    expect(yAdapter.getNode('y1')?.x).toBe(3);

    // Minimal LoroDoc mock
    const lStore = new Map<string, unknown>();
    const lSubs: Array<(event: unknown) => void> = [];
    const lDoc: LoroDocLike = {
      peerId: '456',
      getMap: () => ({
        get: (k: string) => lStore.get(k),
        set: (k: string, v: unknown) => { lStore.set(k, v); },
        delete: (k: string) => { lStore.delete(k); },
        entries: () => Array.from(lStore.entries()),
        toJSON: () => Object.fromEntries(lStore.entries()),
      }),
      commit: () => {},
      export: () => new TextEncoder().encode(JSON.stringify(Object.fromEntries(lStore.entries()))),
      import: (bytes) => {
        const obj = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
        for (const [k, v] of Object.entries(obj)) lStore.set(k, v);
        for (const cb of lSubs) cb({});
      },
      subscribe: (cb) => { lSubs.push(cb); return () => {}; },
    };
    const lAdapter = createLoroAdapter(lDoc);
    lAdapter.setNode(makeNode('l1', 7));
    expect(lAdapter.getNode('l1')?.x).toBe(7);
    expect(lAdapter.encodeState().byteLength).toBeGreaterThan(0);
  });

  it('syncs CRDT changes into Hyperion entities and highlights remote peer selections', () => {
    const adapter = new MemoryCrdtAdapter('local');
    const spawned = new Map<number, { x: number; y: number; destroyed: boolean }>();
    let nextId = 1;
    const selectedStyles = new Map<number, number>();
    const engine = {
      spawn: () => {
        const id = nextId++;
        const rec = { x: 0, y: 0, destroyed: false };
        spawned.set(id, rec);
        const h = {
          id,
          alive: true,
          position(x: number, y: number) { rec.x = x; rec.y = y; return h; },
          scale() { return h; },
          rotation() { return h; },
          depth() { return h; },
          alpha() { return h; },
          tint() { return h; },
          transparent() { return h; },
          receivesLight() { return h; },
          roundedRect() { return h; },
          circle() { return h; },
          gradient() { return h; },
          boxShadow() { return h; },
          line() { return h; },
          destroy() { rec.destroyed = true; h.alive = false; },
        };
        return h;
      },
      selection: {
        select(id: number, style = 1) { selectedStyles.set(id, style); },
        deselect(id: number) { selectedStyles.delete(id); },
      },
      requestRender: vi.fn(),
    };

    const bridge = new CrdtBridge(engine as never, adapter);
    const node = makeNode('card-1', 2, 3);
    bridge.upsertLocal(node);
    const entityId = bridge.getEntityId('card-1')!;
    expect(spawned.get(entityId)?.x).toBe(2);

    bridge.updatePeerPresence({
      clientId: 'remote-1',
      name: 'Ada',
      color: [1, 0.3, 0.5, 1],
      selectedNodeIds: ['card-1'],
      outlineStyleIndex: 2,
    });
    expect(selectedStyles.get(entityId)).toBe(2);

    bridge.deleteLocal('card-1');
    expect(spawned.get(entityId)?.destroyed).toBe(true);
    bridge.destroy();
  });
});
