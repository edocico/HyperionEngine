import { describe, it, expect, vi } from 'vitest';
import { CommandHistory, createTransformHistoryCommand } from './command-history';

describe('CommandHistory', () => {
  it('executes, undoes, redoes, and clears redo stack on new command', () => {
    let value = 0;
    const history = new CommandHistory({ maxDepth: 10 });
    const listener = vi.fn();
    const unsub = history.subscribe(listener);

    const add = (delta: number) => ({
      label: `add ${delta}`,
      execute: () => { value += delta; },
      undo: () => { value -= delta; },
    });

    history.execute(add(5));
    history.execute(add(3));
    expect(value).toBe(8);
    expect(history.canUndo).toBe(true);
    expect(history.canRedo).toBe(false);

    expect(history.undo()).toBe(true);
    expect(value).toBe(5);
    expect(history.canRedo).toBe(true);

    expect(history.redo()).toBe(true);
    expect(value).toBe(8);

    history.undo();
    history.execute(add(10));
    expect(value).toBe(15);
    expect(history.canRedo).toBe(false);

    unsub();
    expect(listener.mock.calls.length).toBeGreaterThanOrEqual(4);
  });

  it('coalesces rapid matching mergeKey commands and groups transactions atomically', () => {
    let value = 0;
    const history = new CommandHistory({ coalesceWindowMs: 500 });

    const makeSet = (next: number, ts: number) => {
      const prev = value;
      return {
        label: `set ${next}`,
        mergeKey: 'slider-x',
        timestamp: ts,
        execute: () => { value = next; },
        undo: () => { value = prev; },
      };
    };

    history.execute(makeSet(1, 1000));
    history.execute(makeSet(2, 1100));
    history.execute(makeSet(5, 1200));
    expect(value).toBe(5);
    expect(history.undoCount).toBe(1);
    history.undo();
    expect(value).toBe(0);

    history.beginTransaction('multi');
    history.execute({ label: 'a', execute: () => { value += 2; }, undo: () => { value -= 2; } });
    history.execute({ label: 'b', execute: () => { value *= 3; }, undo: () => { value /= 3; } });
    history.commitTransaction();
    expect(value).toBe(6);
    expect(history.undoCount).toBe(1);
    history.undo();
    expect(value).toBe(0);
  });

  it('pushes already-applied transform gestures cleanly', () => {
    const state = { x: 10 };
    const history = new CommandHistory();
    history.push(createTransformHistoryCommand(
      [{ id: 1, x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 }],
      [{ id: 1, x: 10, y: 0, scaleX: 1, scaleY: 1, rotation: 0 }],
      (snaps) => { state.x = snaps[0].x; },
    ));
    expect(state.x).toBe(10);
    history.undo();
    expect(state.x).toBe(0);
    history.redo();
    expect(state.x).toBe(10);
  });
});
