// ts/src/demo/c10-checks.ts — Live verification checks for Milestone C10 (Time-Travel, ECS Inspector 100k, Profiler 2.0, HMR 2.0)
import { Hyperion } from '../hyperion';
import type { TestReporter } from './types';
import { ecsInspectorPlugin } from '../debug/ecs-inspector';
import { ProfilerOverlay } from '../profiler';
import { createHotSystem, type ViteHotModule } from '../hmr/hot-system';
import { SelectionManager } from '../selection';
import type { SystemViews } from '../system-views';
import type { PluginContext } from '../plugin-context';

let cleanupFns: Array<() => void> = [];

export function teardownC10Checks(): void {
  while (cleanupFns.length > 0) {
    try {
      cleanupFns.pop()!();
    } catch {
      // Ignore cleanup errors during tab teardown.
    }
  }
}

export async function runC10Checks(engine: Hyperion, reporter: TestReporter): Promise<void> {
  teardownC10Checks();

  // ── 1. C10: Time-Travel E2E (HTAP + seek/stepBack/stepFwd) ─────────
  try {
    // Run on an isolated headless Mode C instance so live demo entities in A/B/C stay untouched.
    const stubCanvas = document.createElement('canvas');
    stubCanvas.width = 128;
    stubCanvas.height = 128;
    const child = await Hyperion.create({
      canvas: stubCanvas,
      preferredMode: 'C',
      headless: true,
      maxEntities: 256,
    });
    try {
      const a = child.spawn({ mode: '2d' }).position(1, 2);
      child.step(1 / 60);
      child.step(1 / 60);
      const startTick = child.stats.tickCount;

      await child.debug!.startRecordingAsync({ snapshotIntervalTicks: 2 });
      a.position(10, 20);
      child.step(1 / 60);
      const b = child.spawn({ mode: '2d' }).position(3, 4);
      child.step(1 / 60);
      a.position(30, 40);
      child.step(1 / 60);
      b.position(5, 6);
      child.step(1 / 60);

      const tape = child.debug!.stopRecording();
      if (!tape || !tape.initialSnapshot) {
        throw new Error('Missing recorded tape or initialSnapshot');
      }
      const bin = child.debug!.exportTapeBinary(tape);
      const imported = child.debug!.importTape(bin);
      child.debug!.loadTape(imported, { snapshotIntervalTicks: 2 });

      await child.debug!.seek(startTick + 1);
      const countAt1 = child.stats.entityCount;
      await child.debug!.stepForward(3);
      const countAt4 = child.stats.entityCount;
      await child.debug!.stepBackward(2);
      const tickAfterBack = child.debug!.timeTravel.currentTick;

      // Also verify live engine exposes export/import binary helper cleanly
      const liveImported = engine.debug?.importTape(bin);
      const ok =
        bin[0] === 0x48 && bin[1] === 0x54 && bin[2] === 0x41 && bin[3] === 0x50
        && countAt1 === 2
        && countAt4 === 2
        && tickAfterBack === startTick + 2
        && liveImported !== undefined
        && liveImported.entries.length === tape.entries.length;

      reporter.check(
        'C10: Time-Travel E2E (HTAP + seek/stepBack/stepFwd)',
        ok,
        `HTAP=${bin.byteLength}B, startTick=${startTick}, count=${countAt1}/${countAt4}, rewoundTick=${tickAfterBack}, entries=${tape.entries.length}`,
      );
    } finally {
      child.destroy();
    }
  } catch (err) {
    reporter.check(
      'C10: Time-Travel E2E (HTAP + seek/stepBack/stepFwd)',
      false,
      `threw: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // ── 2. C10: ECS Inspector 100k virtualized + multi-select ──────────
  const inspHost = document.createElement('div');
  inspHost.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:360px;height:520px;overflow:hidden;';
  document.body.appendChild(inspHost);
  let inspCleanup: (() => void) | undefined;
  try {
    let keyCb: ((code: string) => void) | undefined;
    let postTickCb: ((dt: number, views?: SystemViews) => void) | undefined;
    const selection = new SelectionManager(100_000);
    const mockCtx = {
      engine: {
        input: {
          onKey: (code: string, fn: (c: string) => void) => {
            if (code === 'F9') keyCb = fn;
            return () => {};
          },
        },
        selection,
        debug: null,
      },
      systems: {
        addPreTick: () => {},
        removePreTick: () => {},
        addPostTick: (fn: (dt: number, v?: SystemViews) => void) => { postTickCb = fn; },
        removePostTick: () => {},
        addFrameEnd: () => {},
        removeFrameEnd: () => {},
      },
      events: { on: () => () => {}, off: () => {}, once: () => () => {}, emit: () => {} },
      rendering: null,
      gpu: null,
      storage: { createMap: () => new Map(), getMap: () => undefined, destroyAll: () => {} },
    } as unknown as PluginContext;

    const cleanup = ecsInspectorPlugin({ mount: inspHost, toggleKey: 'F9' }).install(mockCtx);
    inspCleanup = typeof cleanup === 'function' ? cleanup : undefined;
    keyCb?.('F9');

    const N = 100_000;
    const entityIds = new Uint32Array(N);
    for (let i = 0; i < N; i++) entityIds[i] = i + 1;
    const views: SystemViews = {
      entityCount: N,
      entityIds,
      transforms: new Float32Array(0),
      bounds: new Float32Array(0),
      renderMeta: new Uint32Array(0),
      texIndices: new Uint32Array(0),
      primParams: new Float32Array(0),
      slotOf: (id) => (id >= 1 && id <= N ? id - 1 : -1),
    };
    postTickCb?.(1 / 60, views);

    const renderedRows = Array.from(inspHost.querySelectorAll('div')).filter((d) =>
      /^Entity #\d+$/.test(d.textContent ?? ''),
    );
    const rowCountOk = renderedRows.length > 0 && renderedRows.length <= 40;

    // Exercise plain / Ctrl / Shift multi-select
    const r0 = renderedRows[0];
    const r2 = renderedRows[2];
    const r4 = renderedRows[4];
    r0?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const afterSingle = selection.count;
    r2?.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
    const afterCtrl = selection.count;
    r4?.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
    const afterShift = selection.count;

    // Filter #99995
    const input = inspHost.querySelector('input');
    let filterMatched = false;
    if (input) {
      input.value = '99995';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      postTickCb?.(1 / 60, views);
      filterMatched = Array.from(inspHost.querySelectorAll('div')).some(
        (d) => d.textContent === 'Entity #99995',
      );
    }

    const ok = rowCountOk && afterSingle === 1 && afterCtrl === 2 && afterShift >= 3 && filterMatched;
    reporter.check(
      'C10: ECS Inspector 100k virtualized + multi-select',
      ok,
      `domRows=${renderedRows.length}/100000, sel=${afterSingle}->${afterCtrl}->${afterShift}, filter99995=${filterMatched}`,
    );
  } catch (err) {
    reporter.check(
      'C10: ECS Inspector 100k virtualized + multi-select',
      false,
      `threw: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    try { inspCleanup?.(); } catch { /* noop */ }
    inspHost.remove();
  }

  // ── 3. C10: ProfilerOverlay 2.0 throttled + sparkline ──────────────
  const profHost = document.createElement('div');
  profHost.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:260px;height:200px;overflow:hidden;';
  document.body.appendChild(profHost);
  let profiler: ProfilerOverlay | null = null;
  try {
    profiler = new ProfilerOverlay({
      mount: profHost,
      updateIntervalMs: 5000,
      showSparkline: true,
    });
    const dummyCanvas = document.createElement('canvas');
    profiler.show(dummyCanvas);

    const extra = {
      memoryStats: engine.memoryStats,
      gpuFrameMs: 1.5,
      drawCalls: 4,
      simMs: 0.35,
    };
    const base = { ...engine.stats };
    profiler.update(base, extra, true);
    const pre = profHost.querySelector('pre');
    const firstText = pre?.textContent ?? '';
    // Immediate call within 5000ms throttle window should NOT rewrite DOM text
    profiler.update({ ...base, fps: 999 }, extra);
    const throttledText = pre?.textContent ?? '';
    // Feed 65 frames with force to fill the 60-sample sparkline ring
    for (let i = 0; i < 65; i++) {
      profiler.update({ ...base, fps: 60 + (i % 10), frameDt: 0.012 + (i % 4) * 0.002 }, extra, i === 64);
    }
    const finalText = pre?.textContent ?? '';
    const sparkline = profHost.querySelector('canvas');

    const ok =
      firstText.includes('WASM:')
      && firstText.includes('Draws: 4')
      && firstText.includes('Sim: 0.35ms')
      && throttledText === firstText
      && !throttledText.includes('FPS: 999')
      && sparkline !== null
      && finalText.includes('FPS: 64');

    reporter.check(
      'C10: ProfilerOverlay 2.0 throttled + sparkline',
      ok,
      `throttleKept=${throttledText === firstText}, sparkline=${sparkline !== null}, draws=4, sim=0.35ms`,
    );
  } catch (err) {
    reporter.check(
      'C10: ProfilerOverlay 2.0 throttled + sparkline',
      false,
      `threw: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    try { profiler?.destroy(); } catch { /* noop */ }
    profHost.remove();
  }

  // ── 4. C10: createHotSystem 2.0 multi-phase HMR zero-duplicates ────
  try {
    const hotData: Record<string, unknown> = {};
    let disposeCbs: Array<() => void> = [];
    let acceptCount = 0;
    const hot: ViteHotModule & { accept: () => void } = {
      data: hotData,
      dispose: (fn: () => void) => disposeCbs.push(fn),
      accept: () => { acceptCount += 1; },
    };

    const counts = { preTick: 0, postTick: 0, frameEnd: 0 };
    const trackedEngine = {
      addHook(phase: 'preTick' | 'postTick' | 'frameEnd', fn: (dt: number) => void, priority?: number) {
        counts[phase] += 1;
        engine.addHook(phase, fn, priority);
      },
      removeHook(phase: 'preTick' | 'postTick' | 'frameEnd', fn: (dt: number) => void) {
        counts[phase] -= 1;
        engine.removeHook(phase, fn);
      },
    };

    let lastHits = 0;
    let evolvedTag: string | undefined;
    for (let reload = 0; reload < 3; reload++) {
      disposeCbs = [];
      const handle = createHotSystem('c10-hmr-check', hot, {
        initialState: () => ({ hits: 0, schemaTag: reload === 0 ? undefined : 'v2' }),
        preTick: (s) => { s.hits += 1; },
        postTick: (s) => { s.hits += 10; },
        frameEnd: (s) => { s.hits += 100; },
      });
      const unreg = handle.register(trackedEngine);
      cleanupFns.push(unreg);
      handle.preTick?.(1 / 60);
      handle.postTick?.(1 / 60);
      handle.frameEnd?.(1 / 60);
      lastHits = handle.state.hits;
      evolvedTag = handle.state.schemaTag;
      for (const fn of disposeCbs) fn();
      // Remove unreg from cleanupFns since dispose already unregistered
      const idx = cleanupFns.indexOf(unreg);
      if (idx >= 0) cleanupFns.splice(idx, 1);
    }

    const zeroLeaks = counts.preTick === 0 && counts.postTick === 0 && counts.frameEnd === 0;
    const ok = zeroLeaks && lastHits === 333 && evolvedTag === 'v2' && acceptCount === 3;
    reporter.check(
      'C10: createHotSystem 2.0 multi-phase HMR zero-duplicates',
      ok,
      `hits=${lastHits}, schemaTag=${String(evolvedTag)}, accept=${acceptCount}, remaining=${counts.preTick}/${counts.postTick}/${counts.frameEnd}`,
    );
  } catch (err) {
    reporter.check(
      'C10: createHotSystem 2.0 multi-phase HMR zero-duplicates',
      false,
      `threw: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
