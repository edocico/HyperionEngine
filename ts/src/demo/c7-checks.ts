// ts/src/demo/c7-checks.ts — 5 live verification checks for Milestone C7:
// Input 2.0, Analytic Narrowphase Picking, SpatialGrid/Selection 2.0,
// Scene-Graph Pointer Bubbling, and GPU Color-ID Alpha-Aware Picking.
import type { Hyperion } from '../hyperion';
import type { EntityHandle } from '../entity-handle';
import type { TextureHandle } from '../types';
import type { TestReporter } from './types';
import { InputManager } from '../input-manager';

const activeHandles = new Set<EntityHandle>();
const activeTextures = new Set<TextureHandle>();

function trackEntity(e: EntityHandle): EntityHandle {
  activeHandles.add(e);
  return e;
}

function destroyEntity(e: EntityHandle): void {
  activeHandles.delete(e);
  try {
    e.destroy();
  } catch {
    // Entity may already be destroyed on early teardown.
  }
}

function unloadTrackedTexture(engine: Hyperion, handle: TextureHandle): void {
  activeTextures.delete(handle);
  try {
    engine.unloadTexture(handle);
  } catch {
    // Ignore double-unload during teardown.
  }
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function waitFrames(count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    await nextFrame();
  }
}

async function waitForEntities(engine: Hyperion, ids: readonly number[], maxFrames = 40): Promise<boolean> {
  for (let f = 0; f < maxFrames; f++) {
    const present = new Set(engine.picking.queryRect(-1e6, -1e6, 1e6, 1e6, { includeNonPickable: true }));
    if (ids.every((id) => present.has(id))) {
      await waitFrames(3);
      return true;
    }
    await nextFrame();
  }
  return false;
}

function worldToCss(engine: Hyperion, wx: number, wy: number): [number, number] {
  const canvas = document.querySelector('canvas');
  const [vw, vh] = engine.viewportSize;
  const cssW = canvas && canvas.clientWidth > 0 ? canvas.clientWidth : vw;
  const cssH = canvas && canvas.clientHeight > 0 ? canvas.clientHeight : vh;
  return engine.cam.worldToScreen(wx, wy, 0, cssW, cssH);
}

export function teardownC7Checks(engine: Hyperion): void {
  for (const e of Array.from(activeHandles)) {
    destroyEntity(e);
  }
  for (const t of Array.from(activeTextures)) {
    unloadTrackedTexture(engine, t);
  }
  engine.selection?.clear();
}

export async function runC7Checks(engine: Hyperion, reporter: TestReporter): Promise<void> {
  // ── 1. Input 2.0 edge triggers, modifiers, drag, gesture, IME & ActionMap ──
  {
    const label = 'C7: Input 2.0 edge triggers, modifiers, drag & ActionMap buffering';
    try {
      const inp = new InputManager();
      let dragStarts = 0;
      let dragMoves = 0;
      let dragEnds = 0;
      let imeCommit = '';
      inp.onDragStart(() => { dragStarts++; });
      inp.onDragMove(() => { dragMoves++; });
      inp.onDragEnd(() => { dragEnds++; });
      inp.textInput.onCompositionEnd((ev) => { imeCommit = ev.text; });

      // Configure ActionMap with modal priority consuming Jump over gameplay
      inp.actions.defineContext('gameplay', { priority: 10 });
      inp.actions.defineContext('modal', { priority: 50, consume: true, enabled: false });
      inp.actions.bindAction('gameplay', 'jump', [{ type: 'key', code: 'Space' }]);
      inp.actions.bindAction('modal', 'cancel', [{ type: 'key', code: 'Space' }]);

      inp.handleKeyDown('Space', ' ', { shift: true, ctrl: false, alt: false, meta: false });
      inp.pollFrame(100);

      const edgeDown = inp.isKeyJustPressed('Space') && inp.isLogicalKeyJustPressed(' ') && inp.modifiers.shift;
      const gameplayJump = inp.actions.isActionJustPressed('jump');
      const bufFirst = inp.actions.consumeBufferedAction('jump', 150, 180);
      const bufSecond = inp.actions.consumeBufferedAction('jump', 150, 180);

      inp.resetFrame();
      const edgeCleared = !inp.isKeyJustPressed('Space');
      inp.handleKeyUp('Space', ' ', { shift: false, ctrl: false, alt: false, meta: false });
      const edgeUp = inp.isKeyJustReleased('Space');
      inp.resetFrame();

      // Modal priority consume check
      inp.actions.setContextEnabled('modal', true);
      inp.handleKeyDown('Space', ' ');
      inp.pollFrame(200);
      const modalConsumed = inp.actions.isActionDown('cancel') && !inp.actions.isActionDown('jump');
      inp.handleKeyUp('Space', ' ');
      inp.resetFrame();

      // Drag lifecycle (first move past threshold starts drag, second emits dragMove)
      inp.handlePointerDown(0, 10, 10);
      inp.handlePointerMove(30, 10);
      inp.handlePointerMove(40, 10);
      inp.handlePointerUp(0, 40, 10);
      const dragOk = dragStarts === 1 && dragMoves >= 1 && dragEnds === 1;

      // Two-finger pinch gesture
      inp.handlePointerDown(0, 0, 0, { pointerId: 1, pointerType: 'touch' });
      inp.handlePointerDown(0, 100, 0, { pointerId: 2, pointerType: 'touch' });
      inp.handlePointerMove(200, 0, { pointerId: 2, pointerType: 'touch' });
      const g = inp.gesture;
      const gestureOk = g.active && g.scaleDelta > 1.5;
      inp.handlePointerUp(0, 200, 0, { pointerId: 2, pointerType: 'touch' });
      inp.handlePointerUp(0, 0, 0, { pointerId: 1, pointerType: 'touch' });

      // IME composition
      inp.textInput.simulateCompositionStart();
      inp.textInput.simulateCompositionUpdate('あ');
      inp.textInput.simulateCompositionEnd('漢');
      const imeOk = imeCommit === '漢';

      const ok = edgeDown && gameplayJump && bufFirst && !bufSecond && edgeCleared && edgeUp && modalConsumed && dragOk && gestureOk && imeOk;
      reporter.check(
        label,
        ok,
        `edge=${edgeDown}/${edgeCleared}/${edgeUp}, buf=${bufFirst}/${bufSecond}, modalConsume=${modalConsumed}, drag=${dragOk}, pinch=${g.scaleDelta.toFixed(2)}, ime=${imeOk}`,
      );
    } catch (err) {
      reporter.check(label, false, String(err));
    }
  }

  // ── 2. Analytic narrowphase picking ────────────────────────────────────────
  {
    const label = 'C7: Analytic narrowphase picking (OBB, Line, Bezier, RoundedRect, CircleArc)';
    const spawned: EntityHandle[] = [];
    try {
      const obb = trackEntity(
        engine.spawn().position(-6, 2, 0.5).rotation(Math.PI / 4).scale(4, 1, 1),
      );
      const rr = trackEntity(
        engine.spawn().position(-2, 2, 0.5).roundedRect(2, 2, { radii: 0.9, fill: [0.3, 0.7, 1, 1] }),
      );
      const ca = trackEntity(
        engine.spawn().position(2, 2, 0.5).sector(1, 0, Math.PI / 2, { innerRadius: 0.5, fill: [1, 0.7, 0.3, 1] }),
      );
      const ln = trackEntity(
        engine.spawn().position(-2, -2, 0.5).scale(2, 2, 1).line(-0.5, 0, 0.5, 0, 0.12),
      );
      const bz = trackEntity(
        engine.spawn().position(2, -2, 0.5).scale(2, 2, 1).bezier(0, 0, 0.5, 1, 1, 0, 0.12),
      );
      spawned.push(obb, rr, ca, ln, bz);

      const synced = await waitForEntities(engine, spawned.map((e) => e.id));
      const obbHit = engine.picking.hitTestWorld(-6 + 0.9, 2 + 0.9) === obb.id;
      const obbMiss = engine.picking.hitTestWorld(-6 - 0.9, 2 + 0.9) !== obb.id;
      const rrHit = engine.picking.hitTestWorld(-2, 2) === rr.id;
      const rrMiss = engine.picking.hitTestWorld(-1.05, 2.95) !== rr.id;
      const caHit = engine.picking.hitTestWorld(2.55, 2.55) === ca.id;
      const caHoleMiss = engine.picking.hitTestWorld(2.05, 2.05) !== ca.id;
      const caQuadMiss = engine.picking.hitTestWorld(1.45, 2.55) !== ca.id;
      const lnHit = engine.picking.hitTestWorld(-2, -2) === ln.id;
      const lnMiss = engine.picking.hitTestWorld(-2, -1.2) !== ln.id;
      const bzHit = engine.picking.hitTestWorld(2, -2) === bz.id;
      const bzMiss = engine.picking.hitTestWorld(2, -2.8) !== bz.id;

      const ok = synced && obbHit && obbMiss && rrHit && rrMiss && caHit && caHoleMiss && caQuadMiss && lnHit && lnMiss && bzHit && bzMiss;
      reporter.check(
        label,
        ok,
        `synced=${synced}, obb=${obbHit}/${obbMiss}, rr=${rrHit}/${rrMiss}, arc=${caHit}/${caHoleMiss}/${caQuadMiss}, line=${lnHit}/${lnMiss}, bez=${bzHit}/${bzMiss}`,
      );
    } catch (err) {
      reporter.check(label, false, String(err));
    } finally {
      for (const e of spawned) destroyEntity(e);
    }
  }

  // ── 3. SpatialGrid marquee & SelectionManager 2.0 ──────────────────────────
  {
    const label = 'C7: SpatialGrid marquee queryRect/queryCircle & SelectionManager 2.0';
    const spawned: EntityHandle[] = [];
    let unsubSel: (() => void) | undefined;
    let unsubBus: (() => void) | undefined;
    try {
      const e1 = trackEntity(engine.spawn().position(-2, 2, 0.5).scale(1, 1, 1));
      const e2 = trackEntity(engine.spawn().position(2, 2, 0.5).scale(1, 1, 1));
      const e3 = trackEntity(engine.spawn().position(6, -2, 0.5).scale(1, 1, 1));
      spawned.push(e1, e2, e3);

      const synced = await waitForEntities(engine, spawned.map((e) => e.id));
      const qIntersects = engine.picking.queryRect(-2.4, 1.6, 2.4, 2.4, { mode: 'intersects' });
      const qContains = engine.picking.queryRect(-3.0, 1.0, 3.0, 3.0, { mode: 'contains' });
      const [sx0, sy0] = worldToCss(engine, -3.0, 3.0);
      const [sx1, sy1] = worldToCss(engine, 3.0, 1.0);
      const qScreen = engine.picking.queryScreenRect(sx0, sy0, sx1, sy1);
      const qCircle = engine.picking.queryCircle(6, -2, 1.5);

      const rectOk = qIntersects.includes(e1.id) && qIntersects.includes(e2.id) && !qIntersects.includes(e3.id);
      const containsOk = qContains.includes(e1.id) && qContains.includes(e2.id) && !qContains.includes(e3.id);
      const screenOk = qScreen.includes(e1.id) && qScreen.includes(e2.id);
      const circleOk = qCircle.includes(e3.id) && !qCircle.includes(e1.id);

      let selOk = true;
      let boundsOk = true;
      let busEvents = 0;
      let mgrEvents = 0;
      const sel = engine.selection;
      const onBus = () => { busEvents++; };
      if (sel) {
        unsubSel = sel.onChange(() => { mgrEvents++; });
        engine.events.on('selection:changed', onBus);
        unsubBus = () => { engine.events.off('selection:changed', onBus); };
        sel.selectAll([e1.id, e2.id]);
        sel.setSelection([e2.id, e3.id]);
        const b = engine.getSelectionBounds();
        boundsOk = b !== null && b.count === 2 && b.maxX > b.minX && b.maxY > b.minY;
        sel.clear();
        selOk = mgrEvents === 3 && busEvents === 3;
      }

      const ok = synced && rectOk && containsOk && screenOk && circleOk && selOk && boundsOk;
      reporter.check(
        label,
        ok,
        `synced=${synced}, rect=${rectOk}, contains=${containsOk}, screen=${screenOk}, circle=${circleOk}, sel=${selOk}(${mgrEvents}/${busEvents}), bounds=${boundsOk}`,
      );
    } catch (err) {
      reporter.check(label, false, String(err));
    } finally {
      unsubSel?.();
      unsubBus?.();
      engine.selection?.clear();
      for (const e of spawned) destroyEntity(e);
    }
  }

  // ── 4. Scene-graph pointer bubbling, stopPropagation & filters ─────────────
  {
    const label = 'C7: Scene-graph pointer bubbling, stopPropagation & pickable/layer filters';
    const spawned: EntityHandle[] = [];
    const unsubs: Array<() => void> = [];
    try {
      const parent = trackEntity(engine.spawn().position(2, 2, 0.1).scale(2.4, 2.4, 1));
      const child = trackEntity(engine.spawn().parent(parent.id).position(0, 0, 0.4).scale(0.5, 0.5, 1));
      spawned.push(parent, child);

      const synced = await waitForEntities(engine, [parent.id, child.id]);

      // pickable & hitLayer filters
      engine.picking.setPickable(child.id, false);
      const nonPickableFallthrough = engine.picking.hitTestWorld(2, 2) === parent.id;
      engine.picking.setPickable(child.id, true);

      engine.picking.setHitLayer(child.id, 1 << 4);
      const layerMiss = engine.picking.hitTestWorld(2, 2, { layerMask: 1 }) === parent.id;
      const layerHit = engine.picking.hitTestWorld(2, 2, { layerMask: 1 << 4 }) === child.id;
      engine.picking.setHitLayer(child.id, 1);

      // Scene-graph pointer bubbling + stopPropagation + cursor
      const log: string[] = [];
      let stop = false;
      child.cursor('pointer');
      unsubs.push(
        parent.onPointer('click', () => { log.push('parent'); }),
        child.onPointer('pointerenter', () => { log.push('enter'); }),
        child.onPointer('pointerleave', () => { log.push('leave'); }),
        child.onPointer('click', (ev) => {
          log.push('child');
          if (stop) ev.stopPropagation();
        }),
      );

      const [cx, cy] = worldToCss(engine, 2, 2);
      engine.picking.dispatchPointer('move', cx, cy);
      const cursorOn = engine.input.getCursor() === 'pointer';
      engine.picking.dispatchPointer('down', cx, cy);
      engine.picking.dispatchPointer('up', cx, cy);
      const bubbleOk = log.join(',') === 'enter,child,parent';

      stop = true;
      log.length = 0;
      engine.picking.dispatchPointer('down', cx, cy);
      engine.picking.dispatchPointer('up', cx, cy);
      const stopOk = log.join(',') === 'child';

      engine.picking.dispatchPointer('move', 0, 0);
      const leaveOk = log.at(-1) === 'leave' && engine.input.getCursor() === 'default';

      const ok = synced && nonPickableFallthrough && layerMiss && layerHit && cursorOn && bubbleOk && stopOk && leaveOk;
      reporter.check(
        label,
        ok,
        `synced=${synced}, pickable=${nonPickableFallthrough}, layer=${layerMiss}/${layerHit}, cursor=${cursorOn}, bubble=${bubbleOk}, stop=${stopOk}, leave=${leaveOk}`,
      );
    } catch (err) {
      reporter.check(label, false, String(err));
    } finally {
      for (const u of unsubs) u();
      for (const e of spawned) destroyEntity(e);
    }
  }

  // ── 5. GPU Color-ID alpha-aware picking & gpuPickRect ──────────────────────
  {
    const label = 'C7: GPU Color-ID alpha-aware picking & gpuPickRect';
    const spawned: EntityHandle[] = [];
    let tex: TextureHandle | null = null;
    try {
      // 4x4 RGBA8: left 2 columns alpha=0 (transparent cutout), right 2 columns alpha=255 (opaque)
      const rgba = new Uint8Array(4 * 4 * 4);
      for (let y = 0; y < 4; y++) {
        for (let x = 2; x < 4; x++) {
          const o = (y * 4 + x) * 4;
          rgba[o] = 255;
          rgba[o + 1] = 64;
          rgba[o + 2] = 64;
          rgba[o + 3] = 255;
        }
      }
      tex = await engine.createDynamicTexture(4, 4, { filter: 'nearest' });
      activeTextures.add(tex);
      engine.updateTexture(tex, rgba);

      const backQuad = trackEntity(engine.spawn().position(2, 2, 0.1).scale(2, 2, 1));
      const frontCutout = trackEntity(engine.spawn().position(2, 2, 0.5).scale(2, 2, 1).texture(tex));
      spawned.push(backQuad, frontCutout);

      const synced = await waitForEntities(engine, [backQuad.id, frontCutout.id]);

      const [lx, ly] = worldToCss(engine, 1.5, 2.0);
      const [rx, ry] = worldToCss(engine, 2.5, 2.0);
      const [bx, by] = worldToCss(engine, 2.0, -2.0);
      const [x0, y0] = worldToCss(engine, 0.8, 3.2);
      const [x1, y1] = worldToCss(engine, 3.2, 0.8);

      const leftId = await engine.picking.gpuPick(lx, ly);
      const rightId = await engine.picking.gpuPick(rx, ry);
      const bgId = await engine.picking.gpuPick(bx, by);
      const rectIds = await engine.picking.gpuPickRect(x0, y0, x1, y1);

      const leftOk = leftId === backQuad.id;
      const rightOk = rightId === frontCutout.id;
      const bgOk = bgId === null;
      const rectOk = rectIds.includes(backQuad.id) && rectIds.includes(frontCutout.id);

      const ok = synced && leftOk && rightOk && bgOk && rectOk;
      reporter.check(
        label,
        ok,
        `synced=${synced}, left=${leftId} (want ${backQuad.id}), right=${rightId} (want ${frontCutout.id}), bg=${bgId}, rect=[${rectIds.join(',')}]`,
      );
    } catch (err) {
      reporter.check(label, false, String(err));
    } finally {
      for (const e of spawned) destroyEntity(e);
      if (tex !== null) unloadTrackedTexture(engine, tex);
    }
  }
}
