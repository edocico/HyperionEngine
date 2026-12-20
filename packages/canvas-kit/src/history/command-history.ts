export interface HistoryCommand {
  readonly id?: string;
  readonly label: string;
  readonly mergeKey?: string;
  readonly timestamp?: number;
  execute(): void;
  undo(): void;
  merge?(next: HistoryCommand): boolean;
}

export interface CommandHistoryOptions {
  maxDepth?: number;
  coalesceWindowMs?: number;
}

export interface HistoryStateSnapshot {
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly undoCount: number;
  readonly redoCount: number;
  readonly undoLabel: string | null;
  readonly redoLabel: string | null;
}

export type HistoryChangeListener = (state: HistoryStateSnapshot) => void;

export interface TransformSnapshotLike {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly rotation: number;
}

interface ActiveTransaction {
  readonly label: string;
  readonly commands: HistoryCommand[];
}

export class CommandHistory {
  private readonly maxDepth: number;
  private readonly coalesceWindowMs: number;
  private readonly undoStack: HistoryCommand[] = [];
  private readonly redoStack: HistoryCommand[] = [];
  private readonly listeners = new Set<HistoryChangeListener>();
  private readonly transactions: ActiveTransaction[] = [];

  constructor(options: CommandHistoryOptions = {}) {
    this.maxDepth = Math.max(1, options.maxDepth ?? 200);
    this.coalesceWindowMs = Math.max(0, options.coalesceWindowMs ?? 350);
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  get undoCount(): number {
    return this.undoStack.length;
  }

  get redoCount(): number {
    return this.redoStack.length;
  }

  peekUndo(): HistoryCommand | null {
    return this.undoStack.length > 0 ? this.undoStack[this.undoStack.length - 1] : null;
  }

  peekRedo(): HistoryCommand | null {
    return this.redoStack.length > 0 ? this.redoStack[this.redoStack.length - 1] : null;
  }

  snapshot(): HistoryStateSnapshot {
    return {
      canUndo: this.canUndo,
      canRedo: this.canRedo,
      undoCount: this.undoCount,
      redoCount: this.redoCount,
      undoLabel: this.peekUndo()?.label ?? null,
      redoLabel: this.peekRedo()?.label ?? null,
    };
  }

  subscribe(listener: HistoryChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const snap = this.snapshot();
    for (const cb of this.listeners) cb(snap);
  }

  execute(cmd: HistoryCommand): void {
    cmd.execute();
    this.record(cmd);
  }

  push(cmd: HistoryCommand): void {
    this.record(cmd);
  }

  private record(cmd: HistoryCommand): void {
    const normalized: HistoryCommand = cmd.timestamp !== undefined
      ? cmd
      : { ...cmd, timestamp: Date.now() };

    if (this.transactions.length > 0) {
      this.transactions[this.transactions.length - 1].commands.push(normalized);
      return;
    }

    this.redoStack.length = 0;

    const top = this.peekUndo();
    if (
      top
      && normalized.mergeKey
      && top.mergeKey === normalized.mergeKey
      && normalized.timestamp !== undefined
      && top.timestamp !== undefined
      && (normalized.timestamp - top.timestamp) <= this.coalesceWindowMs
    ) {
      if (top.merge && top.merge(normalized)) {
        this.emit();
        return;
      }
      const coalesced: HistoryCommand = {
        label: normalized.label,
        mergeKey: normalized.mergeKey,
        timestamp: normalized.timestamp,
        execute: () => normalized.execute(),
        undo: () => top.undo(),
      };
      this.undoStack[this.undoStack.length - 1] = coalesced;
      this.emit();
      return;
    }

    this.undoStack.push(normalized);
    if (this.undoStack.length > this.maxDepth) {
      this.undoStack.shift();
    }
    this.emit();
  }

  undo(): boolean {
    const cmd = this.undoStack.pop();
    if (!cmd) return false;
    cmd.undo();
    this.redoStack.push(cmd);
    this.emit();
    return true;
  }

  redo(): boolean {
    const cmd = this.redoStack.pop();
    if (!cmd) return false;
    cmd.execute();
    this.undoStack.push(cmd);
    this.emit();
    return true;
  }

  beginTransaction(label: string): void {
    this.transactions.push({ label, commands: [] });
  }

  commitTransaction(): void {
    const tx = this.transactions.pop();
    if (!tx || tx.commands.length === 0) return;
    const batch = createBatchCommand(tx.label, tx.commands);
    if (this.transactions.length > 0) {
      this.transactions[this.transactions.length - 1].commands.push(batch);
    } else {
      this.record(batch);
    }
  }

  abortTransaction(): void {
    const tx = this.transactions.pop();
    if (!tx) return;
    for (let i = tx.commands.length - 1; i >= 0; i--) {
      tx.commands[i].undo();
    }
  }

  clear(): void {
    this.undoStack.length = 0;
    this.redoStack.length = 0;
    this.transactions.length = 0;
    this.emit();
  }
}

export function createBatchCommand(label: string, commands: readonly HistoryCommand[]): HistoryCommand {
  const list = [...commands];
  return {
    label,
    timestamp: Date.now(),
    execute() {
      for (let i = 0; i < list.length; i++) list[i].execute();
    },
    undo() {
      for (let i = list.length - 1; i >= 0; i--) list[i].undo();
    },
  };
}

export function createTransformHistoryCommand<T extends TransformSnapshotLike>(
  before: readonly T[],
  after: readonly T[],
  applySnapshots: (snapshots: readonly T[]) => void,
  label = 'Transform',
): HistoryCommand {
  const beforeCopy = before.map((s) => ({ ...s }));
  const afterCopy = after.map((s) => ({ ...s }));
  return {
    label,
    timestamp: Date.now(),
    execute: () => applySnapshots(afterCopy),
    undo: () => applySnapshots(beforeCopy),
  };
}
