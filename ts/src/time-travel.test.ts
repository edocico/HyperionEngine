import { describe, it, expect, vi } from 'vitest';
import {
  CommandTapeRecorder,
  deserializeCommandTape,
  serializeCommandTapeJson,
  serializeCommandTapeBinary,
  deserializeCommandTapeBinary,
  type CommandTape,
  type TapeEntry,
} from './replay/command-tape';
import { SnapshotManager } from './replay/snapshot-manager';
import { ReplayPlayer } from './replay/replay-player';
import { Hyperion } from './hyperion';
import { createDirectBridge, createWorkerBridge } from './worker-bridge';
import { CommandType } from './ring-buffer';

function makeEntry(tick: number, type: number, entityId: number, payload: number[] = [], flags?: number): TapeEntry {
  return {
    tick,
    timestamp: tick * 16.667,
    type,
    entityId,
    payload: new Uint8Array(payload),
    ...(flags ? { flags } : {}),
  };
}

describe('C10.1 CommandTapeRecorder lazy allocation & binary/JSON codecs', () => {
  it('allocates backing array lazily instead of preallocating 1_000_000 slots', () => {
    const rec = new CommandTapeRecorder();
    expect((rec as unknown as { buffer: unknown[] }).buffer.length).toBe(0);
    rec.record(makeEntry(0, CommandType.SpawnEntity, 1, [1]));
    expect((rec as unknown as { buffer: unknown[] }).buffer.length).toBe(1);
    rec.clear();
    expect((rec as unknown as { buffer: unknown[] }).buffer.length).toBe(0);
    expect(rec.entryCount).toBe(0);
  });

  it('evicts oldest entries cleanly in ring mode when hitting maxEntries', () => {
    const rec = new CommandTapeRecorder({ maxEntries: 3 });
    for (let i = 0; i < 6; i++) {
      rec.record(makeEntry(i, CommandType.SpawnEntity, i + 1, [1]));
    }
    const tape = rec.stop();
    expect(tape.entries.map((e) => e.tick)).toEqual([3, 4, 5]);
  });

  it('round-trips startTick, initialSnapshot, metadata, flags, and payloads via JSON and HTAP binary', () => {
    const initSnap = new Uint8Array([0x48, 0x53, 0x4e, 0x50, 5, 0, 1, 2, 3, 255]);
    const rec = new CommandTapeRecorder({
      tickRate: 1 / 60,
      startTick: 12,
      wasmFeatures: { physics2d: true, physicsBackend: '2d', devTools: false, physicsDebug: false },
      physicsConfig: { unitsPerMeter: 1, gravity: { x: 0, y: -9.81 } },
    });
    rec.setInitialSnapshot(initSnap, 12);
    rec.record(makeEntry(12, CommandType.SpawnEntity, 7, [1], 1));
    rec.record(makeEntry(15, CommandType.SetPosition, 7, [0, 0, 128, 63, 0, 0, 0, 64, 0, 0, 0, 0]));

    const tape = rec.stop();
    expect(tape.startTick).toBe(12);
    expect(tape.initialSnapshot).toEqual(initSnap);

    // JSON round-trip
    const json = serializeCommandTapeJson(tape);
    const fromJson = deserializeCommandTape(json);
    expect(fromJson.version).toBe(2);
    expect(fromJson.startTick).toBe(12);
    expect(fromJson.initialSnapshot).toEqual(initSnap);
    expect(fromJson.wasmFeatures).toEqual(tape.wasmFeatures);
    expect(fromJson.physicsConfig).toEqual(tape.physicsConfig);
    expect(fromJson.entries).toHaveLength(2);
    expect(fromJson.entries[0].flags).toBe(1);
    expect(fromJson.entries[1].payload).toEqual(tape.entries[1].payload);

    // Binary HTAP round-trip
    const bin = serializeCommandTapeBinary(tape);
    expect(String.fromCharCode(bin[0], bin[1], bin[2], bin[3])).toBe('HTAP');
    const fromBin = deserializeCommandTapeBinary(bin);
    expect(fromBin.version).toBe(2);
    expect(fromBin.tickRate).toBeCloseTo(1 / 60);
    expect(fromBin.startTick).toBe(12);
    expect(fromBin.initialSnapshot).toEqual(initSnap);
    expect(fromBin.wasmFeatures).toEqual(tape.wasmFeatures);
    expect(fromBin.physicsConfig).toEqual(tape.physicsConfig);
    expect(fromBin.entries).toHaveLength(2);
    expect(fromBin.entries[0].flags).toBe(1);
    expect(fromBin.entries[1].payload).toEqual(tape.entries[1].payload);

    // Corrupt magic & truncated binary rejected
    const badMagic = bin.slice();
    badMagic[0] = 0x00;
    expect(() => deserializeCommandTapeBinary(badMagic)).toThrow(/HTAP|magic/i);
    expect(() => deserializeCommandTapeBinary(bin.subarray(0, 10))).toThrow(/truncat|short|invalid/i);
  });
});

describe('C10.1 SnapshotManager async & ReplayPlayer 2.0', () => {
  it('supports lazy storage, onTickAsync, recordSnapshot, getAll, minTick, maxTick', async () => {
    const createAsync = vi.fn(async () => new Uint8Array([1, 2, 3]));
    const mgr = new SnapshotManager({
      intervalTicks: 5,
      maxSnapshots: 4,
      snapshotCreateAsync: createAsync,
    });
    expect(mgr.minTick).toBeNull();
    expect(mgr.maxTick).toBeNull();

    expect(await mgr.onTickAsync(4)).toBe(false);
    expect(await mgr.onTickAsync(5)).toBe(true);
    expect(await mgr.onTickAsync(10)).toBe(true);
    mgr.recordSnapshot(12, new Uint8Array([9, 8, 7]));

    expect(createAsync).toHaveBeenCalledTimes(2);
    expect(mgr.count).toBe(3);
    expect(mgr.minTick).toBe(5);
    expect(mgr.maxTick).toBe(12);
    expect(mgr.getAll().map((s) => s.tick)).toEqual([5, 10, 12]);
    expect(mgr.findNearest(11)?.tick).toBe(10);
  });

  it('seeks, steps forward/backward, and replays from tick using snapshots and initialSnapshot', async () => {
    const snap = new Uint8Array([42]);
    const tape: CommandTape = {
      version: 2,
      tickRate: 1 / 60,
      startTick: 10,
      initialSnapshot: snap,
      entries: [
        makeEntry(10, CommandType.SpawnEntity, 1, [1]),
        makeEntry(12, CommandType.SetPosition, 1, new Array(12).fill(0)),
        makeEntry(14, CommandType.SetPosition, 1, new Array(12).fill(1)),
      ],
    };

    const calls: string[] = [];
    const player = new ReplayPlayer(tape, {
      reset: () => { calls.push('reset'); },
      restoreSnapshot: (d) => { calls.push(`restore:${d[0]}`); },
      pushCommands: (b) => { calls.push(`push:${b.byteLength}`); },
      update: () => { calls.push('update'); },
    });

    expect(player.startTick).toBe(10);
    expect(player.endTick).toBe(14);

    await player.seek(12);
    expect(player.currentTick).toBe(12);
    expect(calls[0]).toBe('restore:42');

    calls.length = 0;
    await player.stepForward(2);
    expect(player.currentTick).toBe(14);
    expect(calls.filter((c) => c === 'update')).toHaveLength(2);

    calls.length = 0;
    await player.stepBackward(2);
    expect(player.currentTick).toBe(12);
    expect(calls[0]).toBe('restore:42');

    calls.length = 0;
    await player.replayFromTick(10, 13);
    expect(player.currentTick).toBe(13);
    expect(calls[0]).toBe('restore:42');
    expect(calls.filter((c) => c === 'update')).toHaveLength(4);
  });
});

describe('C10.1 Hyperion Time-Travel E2E (real WASM Mode C)', () => {
  it('fixes tick-stamping, captures mid-session initialSnapshot, seeks/steps, and round-trips HTAP', async () => {
    const bridge = await createDirectBridge();
    const canvas = { width: 128, height: 128, addEventListener: vi.fn(), removeEventListener: vi.fn() } as unknown as HTMLCanvasElement;
    const engine = Hyperion.fromParts(
      {
        canvas,
        maxEntities: 1024,
        commandBufferSize: 64 * 1024,
        backpressure: 'retry-queue',
        preferredMode: 'C',
        scatterThreshold: 0.3,
        physicsConfig: { unitsPerMeter: 1, gravity: { x: 0, y: -9.81 } },
        physics: false,
        headless: true,
        workerRecovery: true,
        maxWorkerRestarts: 1,
        snapshotCheckpointIntervalTicks: 60,
        deviceLostRecovery: true,
        maxDeviceRecoveryAttempts: 3,
      },
      bridge,
      null,
    );

    try {
      // Advance a few ticks with Entity A already alive before recording
      const entA = engine.spawn({ mode: '2d' }).position(1, 2);
      engine.step(1 / 60);
      engine.step(1 / 60);
      engine.step(1 / 60);
      const startTick = engine.stats.tickCount;
      expect(startTick).toBe(3);

      // Start mid-session recording with awaited initialSnapshot
      await engine.debug!.startRecordingAsync({ snapshotIntervalTicks: 2 });

      // Tick 3: move A to (10, 20)
      entA.position(10, 20);
      engine.step(1 / 60);
      // Tick 4: spawn B at (3, 4)
      const entB = engine.spawn({ mode: '2d' }).position(3, 4);
      engine.step(1 / 60);
      // Tick 5: move A to (30, 40)
      entA.position(30, 40);
      engine.step(1 / 60);
      // Tick 6: move B to (5, 6)
      entB.position(5, 6);
      engine.step(1 / 60);

      const tape = engine.debug!.stopRecording()!;
      expect(tape).not.toBeNull();
      expect(tape.startTick).toBe(startTick);
      expect(tape.initialSnapshot).toBeInstanceOf(Uint8Array);
      expect(tape.initialSnapshot!.byteLength).toBeGreaterThan(0);

      // Verify exact tick-stamping across ticks 3..6
      const ticks = tape.entries.map((e) => e.tick);
      expect(ticks[0]).toBe(3);
      expect(ticks[ticks.length - 1]).toBe(6);

      // Export & import binary HTAP
      const bin = engine.debug!.exportTapeBinary(tape);
      const imported = engine.debug!.importTape(bin);
      expect(imported.startTick).toBe(startTick);
      expect(imported.entries).toHaveLength(tape.entries.length);

      // Load and seek to tick 4 (entA at (10,20), entB spawned at (3,4))
      engine.debug!.loadTape(imported, { snapshotIntervalTicks: 2 });
      expect(engine.debug!.timeTravel.loaded).toBe(true);

      await engine.debug!.seek(4);
      expect(engine.debug!.timeTravel.currentTick).toBe(4);
      expect(engine.stats.entityCount).toBe(2);

      // Step forward 2 ticks -> tick 6
      await engine.debug!.stepForward(2);
      expect(engine.debug!.timeTravel.currentTick).toBe(6);
      expect(engine.stats.entityCount).toBe(2);

      // Verify entity A reached (30, 40)
      const slotA = engine.slotOf(entA.id);
      expect(slotA).toBeGreaterThanOrEqual(0);
      expect(bridge.latestRenderState!.transforms[slotA * 16 + 12]).toBeCloseTo(30, 3);
      expect(bridge.latestRenderState!.transforms[slotA * 16 + 13]).toBeCloseTo(40, 3);

      // Step backward 3 ticks -> tick 3 (before B was spawned, A at (10,20) after tick 3)
      await engine.debug!.stepBackward(3);
      expect(engine.debug!.timeTravel.currentTick).toBe(3);
      expect(engine.stats.entityCount).toBe(1);
      const slotA3 = engine.slotOf(entA.id);
      expect(bridge.latestRenderState!.transforms[slotA3 * 16 + 12]).toBeCloseTo(10, 3);
      expect(bridge.latestRenderState!.transforms[slotA3 * 16 + 13]).toBeCloseTo(20, 3);

      // replayFromTick(3, 6) reproduces final state
      await engine.debug!.replayFromTick(3, 6);
      expect(engine.debug!.timeTravel.currentTick).toBe(6);
      expect(engine.stats.entityCount).toBe(2);
      const slotA6 = engine.slotOf(entA.id);
      expect(bridge.latestRenderState!.transforms[slotA6 * 16 + 12]).toBeCloseTo(30, 3);
      expect(bridge.latestRenderState!.transforms[slotA6 * 16 + 13]).toBeCloseTo(40, 3);
    } finally {
      engine.destroy();
    }
  });

  it('wires createWorkerBridge replayCommands contract', () => {
    expect(typeof createWorkerBridge).toBe('function');
  });
});
