import type { PhysicsQueryResponse } from './physics-wire';

interface QueryEntry {
  resolve: (value: PhysicsQueryResponse) => void;
  reject: (reason: unknown) => void;
}

interface HashEntry {
  resolve: (value: bigint | null) => void;
}

interface LifecycleEntry<T = unknown> {
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

type CloseState =
  | { readonly kind: 'open' }
  | { readonly kind: 'destroyed' }
  | { readonly kind: 'failed'; readonly reason: string };

/**
 * Shared tracker for main-thread-to-worker request/reply lifecycles (queries and
 * state-hash reads), enforcing per-kind settlement on `destroy()` and worker `fail()` (P5):
 *
 * - Physics queries reject with `DOMException(..., 'AbortError')` on `destroy()`,
 *   or `new Error(failureReason)` on post-ready `fail()`.
 * - State-hash requests resolve with `null` on both `destroy()` and `fail()`.
 * - Late or duplicate replies for unknown/settled IDs are ignored.
 */
export class PendingRequests {
  private nextId = 1;
  private readonly queries = new Map<number, QueryEntry>();
  private readonly hashes = new Map<number, HashEntry>();
  private readonly lifecycles = new Map<number, LifecycleEntry<unknown>>();
  private state: CloseState = { kind: 'open' };

  get isClosed(): boolean {
    return this.state.kind !== 'open';
  }

  get pendingCount(): number {
    return this.queries.size + this.hashes.size + this.lifecycles.size;
  }

  private closedQueryRejection(closed: Exclude<CloseState, { kind: 'open' }>): Error {
    return closed.kind === 'destroyed'
      ? new DOMException('Engine destroyed', 'AbortError')
      : new Error(closed.reason);
  }

  addQuery(): { id: number; promise: Promise<PhysicsQueryResponse> } {
    const id = this.nextId++;
    if (this.state.kind !== 'open') {
      return { id, promise: Promise.reject(this.closedQueryRejection(this.state)) };
    }
    const promise = new Promise<PhysicsQueryResponse>((resolve, reject) => {
      this.queries.set(id, { resolve, reject });
    });
    return { id, promise };
  }

  addStateHash(): { id: number; promise: Promise<bigint | null> } {
    const id = this.nextId++;
    if (this.state.kind !== 'open') {
      return { id, promise: Promise.resolve(null) };
    }
    const promise = new Promise<bigint | null>((resolve) => {
      this.hashes.set(id, { resolve });
    });
    return { id, promise };
  }

  settleQuery(id: number, response: PhysicsQueryResponse): boolean {
    const entry = this.queries.get(id);
    if (!entry) return false;
    this.queries.delete(id);
    entry.resolve(response);
    return true;
  }

  settleStateHash(id: number, hash: bigint | null): boolean {
    const entry = this.hashes.get(id);
    if (!entry) return false;
    this.hashes.delete(id);
    entry.resolve(hash);
    return true;
  }

  addLifecycle<T>(): { id: number; promise: Promise<T> } {
    const id = this.nextId++;
    if (this.state.kind !== 'open') {
      return { id, promise: Promise.reject(this.closedQueryRejection(this.state)) };
    }
    const promise = new Promise<T>((resolve, reject) => {
      this.lifecycles.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
      });
    });
    return { id, promise };
  }

  settleLifecycle<T>(id: number, value: T): boolean {
    const entry = this.lifecycles.get(id);
    if (!entry) return false;
    this.lifecycles.delete(id);
    entry.resolve(value);
    return true;
  }

  failLifecycle(id: number, reason: string): boolean {
    const entry = this.lifecycles.get(id);
    if (!entry) return false;
    this.lifecycles.delete(id);
    entry.reject(new Error(reason));
    return true;
  }

  destroy(): void {
    if (this.state.kind !== 'open') return;
    this.state = { kind: 'destroyed' };
    this.settleAll({ kind: 'destroyed' });
  }

  fail(reason: string): void {
    if (this.state.kind !== 'open') return;
    this.state = { kind: 'failed', reason };
    this.settleAll({ kind: 'failed', reason });
  }

  private settleAll(closed: Exclude<CloseState, { kind: 'open' }>): void {
    const err = this.closedQueryRejection(closed);
    const pendingQueries = [...this.queries.values()];
    this.queries.clear();
    for (const q of pendingQueries) q.reject(err);

    const pendingHashes = [...this.hashes.values()];
    this.hashes.clear();
    for (const h of pendingHashes) h.resolve(null);

    const pendingLifecycles = [...this.lifecycles.values()];
    this.lifecycles.clear();
    for (const l of pendingLifecycles) l.reject(err);
  }
}
