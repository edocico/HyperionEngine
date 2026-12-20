import { Hyperion } from 'hyperion-engine';
import {
  InfiniteViewportController,
  InfiniteGrid,
  MarqueeSelectionController,
  TransformGizmoController,
  createEngineTransformAdapter,
  CommandHistory,
  createTransformHistoryCommand,
  MemoryCrdtAdapter,
  BroadcastChannelTransport,
  CrdtBridge,
  exportSceneToSvg,
  exportSceneToPdf,
  exportCanvasToPng,
  type CanvasNode,
  type EntityTransformSnapshot,
} from '@hyperion/canvas-kit';

export interface ActiveDemoController {
  readonly engine: Hyperion;
  getExtraInfo(): Record<string, unknown>;
  destroy(): void;
}

export interface CanvasDemoAPI {
  toggleGridStyle(): 'lines' | 'dots';
  toggleSnap(): boolean;
  undo(): boolean;
  redo(): boolean;
  simulatePeerEdit(): { peerNodeCount: number; localNodeCount: number; converged: boolean };
  toggleStress10k(): number;
  selectByRect(x0: number, y0: number, x1: number, y1: number): number[];
  dragGizmoMove(dxWorld: number, dyWorld: number): { before: EntityTransformSnapshot[]; after: EntityTransformSnapshot[]; guides: number };
  exportSvg(): string;
  exportPdf(): Uint8Array;
  exportPng(): Promise<Uint8Array>;
  getState(): {
    mode: string;
    transport: string;
    entityCount: number;
    gridStyle: 'lines' | 'dots';
    snapEnabled: boolean;
    undoCount: number;
    redoCount: number;
    stressCount: number;
    nodeCount: number;
    selectedCount: number;
  };
}

const INITIAL_NODES: CanvasNode[] = [
  { id: 'shadow-main', kind: 'boxShadow', x: -3.2, y: 0.25, width: 6.2, height: 3.6, rotation: 0, scaleX: 1, scaleY: 1, depth: -0.25, opacity: 0.55, radius: 0.28, shadow: { blur: 0.6, color: [0, 0, 0, 0.55] } },
  { id: 'card-main', kind: 'roundedRect', x: -3.2, y: 0.5, width: 6.2, height: 3.6, rotation: 0, scaleX: 1, scaleY: 1, depth: 0.05, opacity: 1, fill: [0.11, 0.16, 0.27, 1], stroke: [0.28, 0.62, 1.0, 1], strokeWidth: 0.06, radius: 0.28 },
  { id: 'card-accent', kind: 'gradient', x: 3.6, y: 1.5, width: 4.8, height: 2.6, rotation: 0, scaleX: 1, scaleY: 1, depth: 0.08, opacity: 1, radius: 0.24, gradient: { type: 'linear', angle: 0.55, stops: [{ pos: 0, color: [0.96, 0.31, 0.58, 1] }, { pos: 1, color: [0.26, 0.56, 1.0, 1] }] } },
  { id: 'card-lower', kind: 'roundedRect', x: 3.6, y: -1.9, width: 4.8, height: 2.2, rotation: 0, scaleX: 1, scaleY: 1, depth: 0.06, opacity: 1, fill: [0.09, 0.21, 0.25, 1], stroke: [0.16, 0.82, 0.64, 1], strokeWidth: 0.05, radius: 0.24 },
  { id: 'badge-orb', kind: 'circle', x: -3.2, y: -2.4, width: 2.2, height: 2.2, rotation: 0, scaleX: 1, scaleY: 1, depth: 0.12, opacity: 1, fill: [0.22, 0.74, 0.97, 1], stroke: [0.9, 0.97, 1, 1], strokeWidth: 0.06 },
  { id: 'connector', kind: 'line', x: 0.55, y: 0.5, width: 2.4, height: 0.1, rotation: 0, scaleX: 1, scaleY: 1, depth: 0.02, opacity: 0.9, stroke: [0.65, 0.78, 0.98, 1], strokeWidth: 0.08 },
];

export async function startCanvasDemo(
  canvas: HTMLCanvasElement,
  onStatus?: (msg: string) => void,
): Promise<ActiveDemoController & { api: CanvasDemoAPI }> {
  const engine = await Hyperion.create({
    canvas,
    preferredMode: 'auto',
    renderMode: 'continuous',
    maxEntities: 20_000,
    commandBufferSize: 2 * 1024 * 1024,
    backpressure: 'retry-queue',
  });

  engine.setClearColor(0.032, 0.051, 0.102, 1);
  engine.enablePostProcessing({ fxaa: true, tonemapping: 'aces' });
  engine.enableOutlines({
    color: [0.22, 0.74, 0.97, 1.0],
    width: 2.5,
  });
  engine.cam.position(0, 0, 0);
  engine.cam.zoom(1.1);

  const grid = new InfiniteGrid(engine, {
    materialId: 101,
    style: 'lines',
    baseSpacing: 1,
    subdivisions: 5,
    showAxes: true,
    depth: -500,
  });

  const localAdapter = new MemoryCrdtAdapter(`local-${Math.random().toString(36).slice(2, 7)}`);
  const remotePeer = new MemoryCrdtAdapter('peer-ada');
  const transport = new BroadcastChannelTransport('hyperion-showcase-canvas-v1', localAdapter);
  const crdtBridge = new CrdtBridge(engine, localAdapter);

  for (const node of INITIAL_NODES) {
    crdtBridge.upsertLocal(node);
  }
  remotePeer.applyUpdate(localAdapter.encodeState());

  const excludeIds = new Set<number>([grid.entityId]);
  const viewport = new InfiniteViewportController(engine, {
    minZoom: 0.1,
    maxZoom: 24,
    inertia: true,
  });
  viewport.attach(canvas);

  const marqueeEl = document.getElementById('marquee-css');
  const marquee = new MarqueeSelectionController(engine, {
    renderOverlay: true,
    excludeIds,
    styleIndex: 1,
  });
  marquee.onMarqueeChange((rect) => {
    if (!marqueeEl) return;
    if (!rect) {
      marqueeEl.style.display = 'none';
      return;
    }
    const cr = canvas.getBoundingClientRect();
    marqueeEl.style.display = 'block';
    marqueeEl.style.left = `${cr.left + rect.x0}px`;
    marqueeEl.style.top = `${cr.top + rect.y0}px`;
    marqueeEl.style.width = `${rect.x1 - rect.x0}px`;
    marqueeEl.style.height = `${rect.y1 - rect.y0}px`;
  });

  const history = new CommandHistory({ maxDepth: 100 });
  const snapAdapter = createEngineTransformAdapter(engine, excludeIds);
  let snapEnabled = true;

  const applySnapshots = (snaps: readonly EntityTransformSnapshot[]) => {
    for (const s of snaps) {
      snapAdapter.write(s);
      const nodeId = crdtBridge.getNodeId(s.id);
      if (nodeId) {
        const cur = localAdapter.getNode(nodeId);
        if (cur) {
          localAdapter.setNode({ ...cur, x: s.x, y: s.y, scaleX: s.scaleX, scaleY: s.scaleY, rotation: s.rotation });
        }
      }
    }
    gizmo.syncOverlay();
  };

  const gizmo = new TransformGizmoController(snapAdapter, {
    overlayEngine: engine,
    excludeIds,
    gridStep: 0.5,
    snapToGrid: true,
    snapToObjects: true,
    detectSpacing: true,
    onTransformEnd: (before, after) => {
      history.push(createTransformHistoryCommand(before, after, applySnapshots, 'Gizmo Transform'));
      for (const s of after) {
        const nodeId = crdtBridge.getNodeId(s.id);
        if (nodeId) {
          const cur = localAdapter.getNode(nodeId);
          if (cur) {
            localAdapter.setNode({ ...cur, x: s.x, y: s.y, scaleX: s.scaleX, scaleY: s.scaleY, rotation: s.rotation });
          }
        }
      }
      onStatus?.(`Transformed ${after.length} element(s) · Undo=${history.undoCount}`);
    },
  });

  const gizmoIds = gizmo.getOverlayEntityIds();
  marquee.addExcludedIds(...gizmoIds);
  if (marquee.overlayEntityId !== null) excludeIds.add(marquee.overlayEntityId);
  for (const gid of gizmoIds) excludeIds.add(gid);

  // Pre-select the primary card so gizmo + JFA outline shine immediately on boot
  const mainEntityId = crdtBridge.getEntityId('card-main');
  if (mainEntityId !== null) {
    engine.selection?.select(mainEntityId, 1);
    gizmo.syncOverlay();
  }

  // Pointer routing: gizmo -> marquee (pan handled by viewport)
  let pointerMode: 'none' | 'gizmo' | 'marquee' = 'none';
  const toCanvasLocal = (e: PointerEvent): readonly [number, number] => {
    const r = canvas.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  };

  const onPointerDown = (e: PointerEvent) => {
    if (viewport.shouldStartPan(e)) return;
    const [sx, sy] = toCanvasLocal(e);
    const [wx, wy] = engine.cam.screenToWorld(sx, sy, Math.max(1, canvas.clientWidth), Math.max(1, canvas.clientHeight));
    const wpp = engine.cam.height / Math.max(1, canvas.clientHeight);
    if (gizmo.beginDrag(wx, wy, wpp)) {
      pointerMode = 'gizmo';
      return;
    }
    pointerMode = 'marquee';
    marquee.pointerDown(sx, sy, { shiftKey: e.shiftKey, altKey: e.altKey });
  };
  const onPointerMove = (e: PointerEvent) => {
    const [sx, sy] = toCanvasLocal(e);
    if (pointerMode === 'gizmo') {
      const [wx, wy] = engine.cam.screenToWorld(sx, sy, Math.max(1, canvas.clientWidth), Math.max(1, canvas.clientHeight));
      gizmo.updateDrag(wx, wy, { shiftKey: e.shiftKey, altKey: e.altKey });
    } else if (pointerMode === 'marquee') {
      marquee.pointerMove(sx, sy, { shiftKey: e.shiftKey, altKey: e.altKey });
    }
  };
  const onPointerUp = (e: PointerEvent) => {
    const [sx, sy] = toCanvasLocal(e);
    if (pointerMode === 'gizmo') {
      gizmo.endDrag();
    } else if (pointerMode === 'marquee') {
      marquee.pointerUp(sx, sy, { shiftKey: e.shiftKey, altKey: e.altKey });
      gizmo.syncOverlay();
    }
    pointerMode = 'none';
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) history.redo();
      else history.undo();
    }
  };

  canvas.addEventListener('pointerdown', onPointerDown);
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerUp);
  window.addEventListener('keydown', onKeyDown);

  engine.addHook('preTick', (dt) => {
    viewport.update(dt);
    grid.syncToCamera();
    gizmo.syncOverlay();
  });

  // Stress +10K culling elements (managed via RawAPI for zero overhead)
  const stressIds: number[] = [];
  const toggleStress10k = (): number => {
    if (stressIds.length > 0) {
      for (const id of stressIds) engine.raw.despawn(id);
      stressIds.length = 0;
      onStatus?.('Cleared +10K culling stress elements');
      return 0;
    }
    const count = 10_000;
    for (let i = 0; i < count; i++) {
      const id = engine.raw.spawn({ mode: '2d' });
      const ang = i * 2.3999632;
      const rad = 11 + Math.sqrt(i) * 0.42;
      engine.raw.setPosition(id, Math.cos(ang) * rad, Math.sin(ang) * rad);
      engine.raw.setScale(id, 0.35, 0.35);
      engine.raw.setDepth(id, -10);
      engine.raw.setTint(id, 0.15 + (i % 7) * 0.11, 0.38 + (i % 5) * 0.12, 0.92, 0.85);
      engine.raw.setReceivesLight(id, false);
      stressIds.push(id);
    }
    onStatus?.('Spawned +10,000 GPU-culled elements outside viewport ring');
    return stressIds.length;
  };

  let peerCounter = 0;
  const simulatePeerEdit = () => {
    peerCounter += 1;
    const nodeId = `peer-note-${peerCounter}`;
    const y = -2.2 + (peerCounter % 4) * 1.4;
    const x = 6.8;
    remotePeer.setNode({
      id: nodeId,
      kind: 'roundedRect',
      x,
      y,
      width: 2.2,
      height: 1.0,
      rotation: 0,
      scaleX: 1,
      scaleY: 1,
      depth: 0.15,
      opacity: 1,
      fill: [0.35, 0.14, 0.42, 1],
      stroke: [0.96, 0.35, 0.65, 1],
      strokeWidth: 0.05,
      radius: 0.16,
    });
    localAdapter.applyUpdate(remotePeer.encodeState());
    remotePeer.applyUpdate(localAdapter.encodeState());
    crdtBridge.updatePeerPresence({
      clientId: 'peer-ada',
      name: 'Ada (Remote)',
      color: [0.96, 0.35, 0.65, 1],
      selectedNodeIds: [nodeId],
      outlineStyleIndex: 2,
    });
    const localCount = localAdapter.listNodes().length;
    const peerCount = remotePeer.listNodes().length;
    const converged = localCount === peerCount;
    onStatus?.(`CRDT peer Ada added ${nodeId} · converged=${converged} (${localCount} nodes)`);
    return { peerNodeCount: peerCount, localNodeCount: localCount, converged };
  };

  const downloadBlob = (bytes: Uint8Array | string, mime: string, name: string) => {
    const blob = typeof bytes === 'string'
      ? new Blob([bytes], { type: mime })
      : new Blob([bytes as BlobPart], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const api: CanvasDemoAPI = {
    toggleGridStyle() {
      const next = grid.currentStyle === 'lines' ? 'dots' : 'lines';
      grid.setStyle(next);
      onStatus?.(`Grid style: ${next}`);
      return next;
    },
    toggleSnap() {
      snapEnabled = !snapEnabled;
      gizmo.setSnapOptions({ snapToGrid: snapEnabled, snapToObjects: snapEnabled, detectSpacing: snapEnabled });
      onStatus?.(`Snap & Smart Guides: ${snapEnabled ? 'On' : 'Off'}`);
      return snapEnabled;
    },
    undo() {
      const ok = history.undo();
      onStatus?.(ok ? `Undo applied (stack=${history.undoCount})` : 'Nothing to undo');
      return ok;
    },
    redo() {
      const ok = history.redo();
      onStatus?.(ok ? `Redo applied (stack=${history.redoCount})` : 'Nothing to redo');
      return ok;
    },
    simulatePeerEdit,
    toggleStress10k,
    selectByRect(x0, y0, x1, y1) {
      marquee.pointerDown(x0, y0);
      marquee.pointerMove(x1, y1);
      const ids = marquee.pointerUp(x1, y1);
      gizmo.syncOverlay();
      return ids;
    },
    dragGizmoMove(dxWorld, dyWorld) {
      const b = gizmo.getBounds();
      if (!b) return { before: [], after: [], guides: 0 };
      const before = snapAdapter.getSelectedIds().map((id) => snapAdapter.read(id)).filter((s): s is EntityTransformSnapshot => s !== null);
      gizmo.beginDrag(b.centerX, b.centerY, 0.02, 'move');
      gizmo.updateDrag(b.centerX + dxWorld, b.centerY + dyWorld);
      const guideCount = gizmo.guides.length;
      gizmo.endDrag();
      const after = snapAdapter.getSelectedIds().map((id) => snapAdapter.read(id)).filter((s): s is EntityTransformSnapshot => s !== null);
      return { before, after, guides: guideCount };
    },
    exportSvg() {
      const svg = exportSceneToSvg(localAdapter.listNodes(), { includeGrid: true, width: 1280, height: 720 });
      onStatus?.(`Exported SVG (${svg.length} chars)`);
      return svg;
    },
    exportPdf() {
      const pdf = exportSceneToPdf(localAdapter.listNodes());
      onStatus?.(`Exported PDF (${pdf.byteLength} bytes)`);
      return pdf;
    },
    async exportPng() {
      const png = await exportCanvasToPng(canvas, { engine, nodes: localAdapter.listNodes(), width: 640, height: 360 });
      onStatus?.(`Exported PNG (${png.byteLength} bytes)`);
      return png;
    },
    getState() {
      return {
        mode: engine.mode,
        transport: engine.transport,
        entityCount: engine.stats.entityCount,
        gridStyle: grid.currentStyle,
        snapEnabled,
        undoCount: history.undoCount,
        redoCount: history.redoCount,
        stressCount: stressIds.length,
        nodeCount: localAdapter.listNodes().length,
        selectedCount: engine.selection?.count ?? 0,
      };
    },
  };

  // Wire buttons
  const bind = (id: string, fn: () => void) => {
    const el = document.getElementById(id);
    if (el) el.onclick = fn;
  };
  bind('btn-grid-style', () => {
    const style = api.toggleGridStyle();
    const el = document.getElementById('btn-grid-style');
    if (el) el.textContent = `Grid: ${style === 'lines' ? 'Lines' : 'Dots'}`;
  });
  bind('btn-snap', () => {
    const on = api.toggleSnap();
    const el = document.getElementById('btn-snap');
    if (el) el.textContent = `Snap: ${on ? 'On' : 'Off'}`;
  });
  bind('btn-undo', () => { api.undo(); });
  bind('btn-redo', () => { api.redo(); });
  bind('btn-peer-sim', () => { api.simulatePeerEdit(); });
  bind('btn-stress-10k', () => {
    const c = api.toggleStress10k();
    const el = document.getElementById('btn-stress-10k');
    if (el) el.textContent = c > 0 ? 'Clear +10K' : '+10K Stress';
  });
  bind('btn-export-svg', () => { downloadBlob(api.exportSvg(), 'image/svg+xml', 'hyperion-canvas.svg'); });
  bind('btn-export-pdf', () => { downloadBlob(api.exportPdf(), 'application/pdf', 'hyperion-canvas.pdf'); });
  bind('btn-export-png', () => { void api.exportPng().then((b) => downloadBlob(b, 'image/png', 'hyperion-canvas.png')); });

  engine.start();

  return {
    engine,
    api,
    getExtraInfo: () => ({ ...api.getState() }),
    destroy() {
      canvas.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('keydown', onKeyDown);
      marquee.destroy();
      gizmo.destroy();
      viewport.destroy();
      crdtBridge.destroy();
      transport.destroy();
      localAdapter.destroy();
      remotePeer.destroy();
      grid.destroy();
      engine.destroy();
    },
  };
}
