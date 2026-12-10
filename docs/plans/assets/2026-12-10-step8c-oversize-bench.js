async () => {
  const FORMAT = 'hyperion-step8c-bench/1';
  const WIDTH = 1920;
  const HEIGHT = 1080;
  const AMBIENT = [0.06, 0.07, 0.12];
  const xL = -10 * (WIDTH / HEIGHT);

  const engine = window.__hyperion;
  if (!engine) throw new Error('window.__hyperion is missing: open dev harness with ?bench');
  if (!new URLSearchParams(location.search).has('bench')) {
    throw new Error('run step8c bench on a ?bench page');
  }
  const opts = window.__benchOpts ?? {};
  const task = opts.task;
  if (!['regress', 'offscreen', 'oversize', 'cost'].includes(task)) {
    throw new Error(`invalid task: ${JSON.stringify(task)}`);
  }
  if (engine.mode !== 'B' && engine.mode !== 'C') {
    throw new Error(`step8c bench requires Mode B or C, got ${engine.mode}`);
  }
  if (typeof engine.debug?.probe !== 'function') {
    throw new Error('engine.debug.probe is missing');
  }

  const frames = (n) => new Promise((resolve) => {
    const step = (left) => (left <= 0 ? resolve() : requestAnimationFrame(() => step(left - 1)));
    step(n);
  });

  // Clean previous bench entities if any
  for (const h of window.__step8cEntities ?? []) {
    try { h.destroy(); } catch {}
  }
  const entities = [];
  window.__step8cEntities = entities;
  const spawn = () => {
    const h = engine.spawn();
    entities.push(h);
    return h;
  };

  try {
    engine.resize(WIDTH, HEIGHT);
    engine.cam.position(0, 0, 0);
    engine.cam.zoom(1);
    engine.lighting.setBackend('lit');
    engine.lighting.setAmbient(AMBIENT, 1);
    engine.lighting.setQuality({ sdfOversize: 1.0, shadowSteps: 48 });
    await frames(10);

    // Check canvas / scene-hdr target size without touching swapchain (preserves profiler timings).
    const hdrProbe = await engine.debug.probe({ target: 'scene-hdr', world: [[0, 0]] });
    const adapterLog = null;

    if (task === 'regress') {
      engine.batch(() => {
        spawn().position(0, 0, -0.5).scale(50, 30, 1).receivesLight(true);
        spawn().position(-6, 2).scale(0.8, 5).castsShadow(true);
        spawn().position(5, -3).scale(6, 0.8).castsShadow(true);
        spawn().position(10, 5).scale(1.5, 1.5).castsShadow(true);
        spawn().position(-9, 0).light({ type: 'point', color: '#ffd9a0', energy: 1.2, range: 12, falloff: 1.2, shadowIntensity: 1 });
        spawn().position(12, -6).rotation(2.3).light({ type: 'spot', color: '#a0c8ff', energy: 1.4, range: 18, innerCone: 0.31, outerCone: 0.52, falloff: 1.0, shadowIntensity: 1 });
        spawn().rotation(-Math.PI / 6).light({ type: 'directional', color: '#fff2d8', energy: 0.9, range: 100, shadowIntensity: 1 });
        spawn().position(4, 4).light({ type: 'point', color: '#30a0ff', energy: 0.6, range: 8, falloff: 1, blend: 'mix' });
      });
      await frames(12);
      const pts = [];
      const halfW = 10 * (WIDTH / HEIGHT);
      const halfH = 10;
      for (let j = 0; j < 36; j++) {
        const y = halfH - ((j + 0.5) / 36) * (2 * halfH);
        for (let i = 0; i < 64; i++) {
          const x = -halfW + ((i + 0.5) / 64) * (2 * halfW);
          pts.push([x, y]);
        }
      }
      const res = await engine.debug.probe({ target: 'light-buffer', world: pts, layer: 0 });
      return {
        format: FORMAT,
        task,
        label: opts.label ?? null,
        mode: engine.mode,
        targetSize: res.targetSize,
        canvasSize: hdrProbe.targetSize,
        count: res.values.length,
        values: res.values,
      };
    }

    if (task === 'offscreen') {
      engine.batch(() => {
        spawn().position(0, 0, -0.5).scale(60, 30, 1).receivesLight(true);
        spawn().position(xL, 3).scale(0.8, 2).castsShadow(true);
        spawn().position(xL - 6, 5).light({ type: 'point', color: '#ffd98c', energy: 2, range: 20, falloff: 1, shadowIntensity: 1 });
      });
      await frames(10);
      const pts = [[xL + 1, 1], [xL + 1, 9], [xL + 2, 2]];
      const res = await engine.debug.probe({ target: 'light-buffer', world: pts, layer: 0 });
      return {
        format: FORMAT,
        task,
        label: opts.label ?? null,
        mode: engine.mode,
        targetSize: res.targetSize,
        canvasSize: hdrProbe.targetSize,
        xL,
        points: { qClear: pts[0], qRef: pts[1], qShadow: pts[2] },
        values: { qClear: res.values[0], qRef: res.values[1], qShadow: res.values[2] },
      };
    }

    if (task === 'oversize') {
      engine.batch(() => {
        spawn().position(0, 0, -0.5).scale(60, 30, 1).receivesLight(true);
        spawn().position(xL - 1.5, 0).scale(0.6, 2).castsShadow(true);
        spawn().rotation(0).light({ type: 'directional', color: '#ffe6b3', energy: 1, range: 100, shadowIntensity: 1 });
      });
      const sweep = [];
      for (const oversize of [1.0, 1.1, 1.2]) {
        engine.lighting.setQuality({ sdfOversize: oversize });
        await frames(10);
        const groups = engine.lighting.groups;
        const res = await engine.debug.probe({
          target: 'light-buffer',
          world: [[xL + 2, 0], [xL + 2, 5]],
          layer: 0,
        });
        sweep.push({
          sdfOversize: oversize,
          sdfSets: groups?.sdfSets.length ?? 0,
          occluders: groups?.occluderOrder.length ?? 0,
          shadowPt: res.values[0],
          openPt: res.values[1],
        });
      }
      return {
        format: FORMAT,
        task,
        label: opts.label ?? null,
        mode: engine.mode,
        canvasSize: hdrProbe.targetSize,
        sweep,
      };
    }

    // task === 'cost'
    if (engine.mode !== 'B' || !engine.gpuProfilingSupported) {
      throw new Error(`cost requires Mode B + timestamp-query (mode=${engine.mode}, supported=${engine.gpuProfilingSupported})`);
    }
    engine.batch(() => {
      spawn().position(0, 0, -0.5).scale(40, 24, 1).receivesLight(true);
      spawn().position(-12, -1).scale(0.6, 5).castsShadow(true);
      spawn().position(-2, -4).scale(0.6, 4).castsShadow(true);
      spawn().position(9, 5).scale(0.6, 4).castsShadow(true);
      spawn().position(13, -1).scale(1.5, 1.5).castsShadow(true);
      spawn().position(-13, -3).light({ type: 'point', color: '#ffd9a0', energy: 1.2, range: 5, shadowIntensity: 1 });
      spawn().position(5, -4).rotation(2.4).light({ type: 'spot', color: '#a0c8ff', energy: 1.2, range: 12, innerCone: 0.3, outerCone: 0.55, shadowIntensity: 1 });
      spawn().rotation(0).light({ type: 'directional', color: '#fff2d8', energy: 1, range: 100, shadowIntensity: 1 });
    });
    await frames(20);

    const blocks = opts.blocks ?? 6;
    const measureWindow = async (oversize) => {
      engine.lighting.setQuality({ sdfOversize: oversize });
      await frames(15);
      engine.disableGpuProfiling();
      engine.enableGpuProfiling();
      const deadline = performance.now() + 20000;
      let frameTiming = null;
      while (performance.now() < deadline) {
        await frames(4);
        frameTiming = engine.getGpuFrameTiming();
        if (frameTiming && frameTiming.sampleCount >= 120) break;
      }
      if (!frameTiming || frameTiming.sampleCount < 120) {
        throw new Error(`timed out collecting 120 GPU samples at oversize=${oversize}`);
      }
      const passes = Object.fromEntries(
        engine.getGpuTimings().map((p) => [p.name, { averageMs: p.averageMs, lastMs: p.lastMs, sampleCount: p.sampleCount }]),
      );
      return { oversize, frameMs: frameTiming.averageMs, sampleCount: frameTiming.sampleCount, passes };
    };

    const runPair = async (a, b) => {
      const seq = [a, b, b, a];
      const results = [];
      for (let k = 0; k < blocks; k++) {
        const w = [];
        for (const val of seq) w.push(await measureWindow(val));
        results.push(w);
      }
      return results;
    };

    const pair11 = await runPair(1.0, 1.1);
    const pair12 = await runPair(1.0, 1.2);
    return {
      format: FORMAT,
      task,
      label: opts.label ?? null,
      mode: engine.mode,
      blocks,
      canvasSize: hdrProbe.targetSize,
      pair11,
      pair12,
      adapterLog,
    };
  } finally {
    try { engine.disableGpuProfiling(); } catch {}
    engine.lighting.setQuality({ sdfOversize: 1.0, shadowSteps: 48 });
    engine.lighting.setBackend('off');
    for (const h of entities) {
      try { h.destroy(); } catch {}
    }
    window.__step8cEntities = [];
    await frames(4);
  }
}
