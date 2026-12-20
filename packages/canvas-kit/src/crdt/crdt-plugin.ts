import type { CircleArcOptions, GradientOptions, HyperionPlugin, RoundedRectOptions } from 'hyperion-engine';
import type { CrdtAdapter } from './adapters';
import type { CanvasNode, PeerPresence } from './document';

export interface CrdtEntityHandleLike {
  readonly id: number;
  readonly alive: boolean;
  position(x: number, y: number): CrdtEntityHandleLike;
  scale(sx: number, sy: number): CrdtEntityHandleLike;
  rotation(angle: number): CrdtEntityHandleLike;
  depth(d: number): CrdtEntityHandleLike;
  alpha(a: number): CrdtEntityHandleLike;
  tint(r: number, g: number, b: number, a?: number): CrdtEntityHandleLike;
  transparent(): CrdtEntityHandleLike;
  receivesLight(enabled: boolean): CrdtEntityHandleLike;
  roundedRect(w: number, h: number, opts: RoundedRectOptions): CrdtEntityHandleLike;
  circle(r: number, opts?: CircleArcOptions): CrdtEntityHandleLike;
  gradient(opts: GradientOptions): CrdtEntityHandleLike;
  boxShadow(w: number, h: number, radius: number, blur: number, r: number, g: number, b: number, a: number): CrdtEntityHandleLike;
  line(x1: number, y1: number, x2: number, y2: number, thickness: number): CrdtEntityHandleLike;
  destroy(): void;
}

export interface CrdtEngineLike {
  spawn(options?: { mode?: '2d' | '3d' }): CrdtEntityHandleLike;
  readonly selection: {
    select(id: number, styleIndex?: number): void;
    deselect(id: number): void;
  } | null;
  requestRender?(): void;
}

export class CrdtBridge {
  private readonly engine: CrdtEngineLike;
  private readonly adapter: CrdtAdapter;
  private readonly nodeToEntity = new Map<string, CrdtEntityHandleLike>();
  private readonly entityToNode = new Map<number, string>();
  private readonly peerSelections = new Map<string, number[]>();
  private readonly unsub: () => void;
  private isApplyingRemote = false;

  constructor(engine: CrdtEngineLike, adapter: CrdtAdapter) {
    this.engine = engine;
    this.adapter = adapter;

    for (const node of this.adapter.listNodes()) {
      this.applyNodeToEngine(node);
    }

    this.unsub = this.adapter.onChange((ev) => {
      if (ev.source !== 'remote') return;
      this.isApplyingRemote = true;
      try {
        for (const node of ev.upserted) this.applyNodeToEngine(node);
        for (const id of ev.deletedIds) this.removeEntityForNode(id);
        this.engine.requestRender?.();
      } finally {
        this.isApplyingRemote = false;
      }
    });
  }

  get applyingRemote(): boolean {
    return this.isApplyingRemote;
  }

  getEntityId(nodeId: string): number | null {
    return this.nodeToEntity.get(nodeId)?.id ?? null;
  }

  getNodeId(entityId: number): string | null {
    return this.entityToNode.get(entityId) ?? null;
  }

  upsertLocal(node: CanvasNode): number {
    this.adapter.setNode(node);
    const h = this.applyNodeToEngine(node);
    this.engine.requestRender?.();
    return h.id;
  }

  deleteLocal(nodeId: string): boolean {
    const removed = this.adapter.deleteNode(nodeId);
    this.removeEntityForNode(nodeId);
    this.engine.requestRender?.();
    return removed;
  }

  private applyNodeToEngine(node: CanvasNode): CrdtEntityHandleLike {
    let handle = this.nodeToEntity.get(node.id);
    if (!handle || !handle.alive) {
      handle = this.engine.spawn({ mode: '2d' });
      this.nodeToEntity.set(node.id, handle);
      this.entityToNode.set(handle.id, node.id);
    }

    handle
      .position(node.x, node.y)
      .rotation(node.rotation)
      .depth(node.depth)
      .alpha(node.opacity)
      .receivesLight(false);

    if (node.kind === 'roundedRect' || node.kind === 'rect') {
      handle.scale(node.scaleX, node.scaleY).roundedRect(node.width, node.height, {
        radii: node.kind === 'rect' ? 0 : (node.radius ?? 0.15),
        ...(node.fill ? { fill: [...node.fill] as [number, number, number, number] } : {}),
        ...(node.stroke ? { stroke: [...node.stroke] as [number, number, number, number], strokeWidth: node.strokeWidth ?? 0.04 } : {}),
      });
    } else if (node.kind === 'circle' || node.kind === 'ellipse') {
      handle.scale(node.scaleX, node.scaleY).circle(Math.max(0.05, node.width * 0.5), {
        ...(node.fill ? { fill: [...node.fill] as [number, number, number, number] } : {}),
        ...(node.stroke ? { stroke: [...node.stroke] as [number, number, number, number], strokeWidth: node.strokeWidth ?? 0.04 } : {}),
      });
    } else if (node.kind === 'gradient' && node.gradient && node.gradient.stops.length >= 2) {
      const s0 = node.gradient.stops[0];
      const s1 = node.gradient.stops[node.gradient.stops.length - 1];
      handle.scale(node.width * node.scaleX, node.height * node.scaleY).gradient({
        type: node.gradient.type,
        ...(node.gradient.angle !== undefined ? { angle: node.gradient.angle } : {}),
        stops: [
          { pos: s0.pos, color: [...s0.color] as [number, number, number, number] },
          { pos: s1.pos, color: [...s1.color] as [number, number, number, number] },
        ],
      });
    } else if (node.kind === 'boxShadow' && node.shadow) {
      handle
        .scale((node.width + node.shadow.blur * 4) * node.scaleX, (node.height + node.shadow.blur * 4) * node.scaleY)
        .boxShadow(
          node.width,
          node.height,
          node.radius ?? 0.2,
          node.shadow.blur,
          node.shadow.color[0],
          node.shadow.color[1],
          node.shadow.color[2],
          node.shadow.color[3],
        )
        .transparent();
    } else if (node.kind === 'line') {
      const hw = node.width * 0.5;
      handle.scale(node.scaleX, node.scaleY).line(-hw, 0, hw, 0, node.strokeWidth ?? 0.06);
      if (node.stroke) handle.tint(node.stroke[0], node.stroke[1], node.stroke[2], node.stroke[3]);
    } else {
      handle.scale(node.width * node.scaleX, node.height * node.scaleY);
      if (node.fill) handle.tint(node.fill[0], node.fill[1], node.fill[2], node.fill[3]);
    }
    if (node.opacity < 0.999) handle.transparent();
    return handle;
  }

  private removeEntityForNode(nodeId: string): void {
    const h = this.nodeToEntity.get(nodeId);
    if (!h) return;
    this.nodeToEntity.delete(nodeId);
    this.entityToNode.delete(h.id);
    if (h.alive) {
      try { h.destroy(); } catch { /* ignore */ }
    }
  }

  updatePeerPresence(presence: PeerPresence): void {
    const sel = this.engine.selection;
    if (!sel) return;
    const prev = this.peerSelections.get(presence.clientId) ?? [];
    for (const id of prev) sel.deselect(id);
    const nextIds: number[] = [];
    const style = Math.max(2, Math.min(15, Math.floor(presence.outlineStyleIndex || 2)));
    for (const nodeId of presence.selectedNodeIds) {
      const entityId = this.nodeToEntity.get(nodeId)?.id;
      if (entityId !== undefined) {
        sel.select(entityId, style);
        nextIds.push(entityId);
      }
    }
    this.peerSelections.set(presence.clientId, nextIds);
    this.engine.requestRender?.();
  }

  clearPeerPresence(clientId: string): void {
    const prev = this.peerSelections.get(clientId);
    if (!prev || !this.engine.selection) return;
    for (const id of prev) this.engine.selection.deselect(id);
    this.peerSelections.delete(clientId);
    this.engine.requestRender?.();
  }

  destroy(): void {
    this.unsub();
    for (const [peerId] of this.peerSelections) this.clearPeerPresence(peerId);
    for (const h of this.nodeToEntity.values()) {
      if (h.alive) {
        try { h.destroy(); } catch { /* ignore */ }
      }
    }
    this.nodeToEntity.clear();
    this.entityToNode.clear();
  }
}

export function createCrdtPlugin(adapter: CrdtAdapter, onReady?: (bridge: CrdtBridge) => void): HyperionPlugin {
  return {
    name: 'hyperion-canvas-crdt',
    version: '0.1.0',
    install(ctx) {
      const bridge = new CrdtBridge(ctx.engine as unknown as CrdtEngineLike, adapter);
      onReady?.(bridge);
      return () => {
        bridge.destroy();
      };
    },
  };
}
