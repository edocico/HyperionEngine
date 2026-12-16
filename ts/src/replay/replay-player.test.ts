import { describe, it, expect, vi } from 'vitest';
import { ReplayPlayer, checkTapeCompatibility } from './replay-player';
import type { CommandTape, TapeEntry } from './command-tape';

function entry(tick: number, type: number, entityId: number, payloadBytes?: number[]): TapeEntry {
  return {
    tick,
    timestamp: tick * 16.667,
    type,
    entityId,
    payload: new Uint8Array(payloadBytes ?? []),
  };
}

function makeTape(entries: TapeEntry[]): CommandTape {
  return { version: 1, tickRate: 1 / 60, entries };
}

describe('ReplayPlayer', () => {
  it('calls reset before replaying', () => {
    const reset = vi.fn();
    const update = vi.fn();
    const pushCommands = vi.fn();
    const tape = makeTape([entry(0, 1, 0, [0])]); // SpawnEntity payload: 1 byte (0=3D)
    const player = new ReplayPlayer(tape, { reset, update, pushCommands });
    player.replayAll();
    expect(reset).toHaveBeenCalledTimes(1);
    expect(reset.mock.invocationCallOrder[0]).toBeLessThan(
      update.mock.invocationCallOrder[0],
    );
  });

  it('groups entries by tick and calls update per tick', () => {
    const reset = vi.fn();
    const update = vi.fn();
    const pushCommands = vi.fn();
    const tape = makeTape([
      entry(0, 1, 0, [0]), // SpawnEntity with 1 byte payload (0=3D)
      entry(0, 3, 0, [0, 0, 128, 63, 0, 0, 0, 0, 0, 0, 0, 0]),
      entry(1, 3, 0, [0, 0, 0, 64, 0, 0, 0, 0, 0, 0, 0, 0]),
    ]);
    const player = new ReplayPlayer(tape, { reset, update, pushCommands });
    player.replayAll();
    expect(update).toHaveBeenCalledTimes(2);
    expect(pushCommands).toHaveBeenCalledTimes(2);
  });

  it('passes FIXED_DT to update', () => {
    const update = vi.fn();
    const tape = makeTape([entry(0, 1, 0, [0])]); // SpawnEntity payload
    const player = new ReplayPlayer(tape, { reset: vi.fn(), update, pushCommands: vi.fn() });
    player.replayAll();
    expect(update).toHaveBeenCalledWith(1 / 60);
  });

  it('serializes commands as binary v2 [type:u8][flags:u8][len:u16 LE][entityId:u32 LE][payload padded 4B]', () => {
    const pushCommands = vi.fn();
    const tape = makeTape([entry(0, 1, 42, [0])]); // SpawnEntity with 1 byte payload (0=3D)
    const player = new ReplayPlayer(tape, { reset: vi.fn(), update: vi.fn(), pushCommands });
    player.replayAll();
    const data: Uint8Array = pushCommands.mock.calls[0][0];
    expect(data.length).toBe(12); // 8B v2 header + 1B payload padded to 4B
    expect(data[0]).toBe(1); // CommandType.SpawnEntity
    const dv = new DataView(data.buffer, data.byteOffset);
    expect(dv.getUint16(2, true)).toBe(1);
    expect(dv.getUint32(4, true)).toBe(42);
    expect(data[8]).toBe(0); // 3D flag
  });

  it('handles empty tape without error', () => {
    const reset = vi.fn();
    const update = vi.fn();
    const tape = makeTape([]);
    const player = new ReplayPlayer(tape, { reset, update, pushCommands: vi.fn() });
    player.replayAll();
    expect(reset).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
  });

  it('handles tape spanning multiple ticks with gaps', () => {
    const update = vi.fn();
    const tape = makeTape([
      entry(0, 1, 0, [0]), // SpawnEntity with payload
      entry(5, 3, 0, new Array(12).fill(0)),
    ]);
    const player = new ReplayPlayer(tape, { reset: vi.fn(), update, pushCommands: vi.fn() });
    player.replayAll();
    expect(update).toHaveBeenCalledTimes(6);
  });

  it('checkTapeCompatibility detects wasmFeatures and physicsConfig mismatches and accepts legacy unstamped tapes (U4)', () => {
    const legacy = makeTape([]);
    expect(
      checkTapeCompatibility(legacy, {
        wasmFeatures: { physics2d: true, devTools: true, physicsDebug: false },
        physicsConfig: { unitsPerMeter: 1, gravity: { x: 0, y: -9.81 } },
      }),
    ).toEqual([]);

    const stamped: CommandTape = {
      version: 1,
      tickRate: 1 / 60,
      entries: [],
      wasmFeatures: { physics2d: true, devTools: true, physicsDebug: false },
      physicsConfig: { unitsPerMeter: 1, gravity: { x: 0, y: -9.81 } },
    };

    expect(
      checkTapeCompatibility(stamped, {
        wasmFeatures: { physics2d: true, devTools: true, physicsDebug: false },
        physicsConfig: { unitsPerMeter: 1, gravity: { x: 0, y: -9.81 } },
      }),
    ).toEqual([]);

    const mismatches = checkTapeCompatibility(stamped, {
      wasmFeatures: { physics2d: false, devTools: true, physicsDebug: true },
      physicsConfig: { unitsPerMeter: 100, gravity: { x: 0, y: -981 } },
    });
    expect(mismatches.map((m) => m.field)).toEqual([
      'wasmFeatures.physics2d',
      'wasmFeatures.physicsDebug',
      'physicsConfig.unitsPerMeter',
      'physicsConfig.gravity.y',
    ]);
  });

  it('ReplayPlayer notifies onMismatch or warns via console.warn when replaying against incompatible config (U4)', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const tape: CommandTape = {
        version: 1,
        tickRate: 1 / 60,
        entries: [entry(0, 1, 0, [0])],
        wasmFeatures: { physics2d: true, devTools: false, physicsDebug: false },
        physicsConfig: { unitsPerMeter: 1, gravity: { x: 0, y: -9.81 } },
      };

      const onMismatch = vi.fn();
      const player1 = new ReplayPlayer(
        tape,
        { reset: vi.fn(), update: vi.fn(), pushCommands: vi.fn() },
        {
          wasmFeatures: { physics2d: false, devTools: false, physicsDebug: false },
          onMismatch,
        },
      );
      player1.replayAll();
      expect(onMismatch).toHaveBeenCalledTimes(1);
      expect(onMismatch.mock.calls[0][0][0].field).toBe('wasmFeatures.physics2d');
      expect(warnSpy).not.toHaveBeenCalled();

      const player2 = new ReplayPlayer(
        tape,
        { reset: vi.fn(), update: vi.fn(), pushCommands: vi.fn() },
        {
          wasmFeatures: { physics2d: true, devTools: false, physicsDebug: false },
          physicsConfig: { unitsPerMeter: 100, gravity: { x: 0, y: -9.81 } },
        },
      );
      player2.replayAll();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0][0]).toContain('physicsConfig.unitsPerMeter');
    } finally {
      warnSpy.mockRestore();
    }
  });
});
